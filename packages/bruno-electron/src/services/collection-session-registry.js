const fs = require('node:fs');
const path = require('node:path');
const { generateCollectionUid } = require('../utils/common');

const sessions = new Map();
const canonicalOwners = new Map();
const physicalOwners = new Map();
const operationDetails = new WeakMap();
const collectionOperationDetails = new WeakMap();

const normalizeLogicalPath = (pathname) => {
  if (typeof pathname !== 'string' || pathname.length === 0) {
    throw new Error('Collection path is required');
  }
  return path.resolve(pathname);
};

const normalizeForComparison = (pathname) => {
  const normalized = path.normalize(pathname);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
};

const readDirectoryIdentity = (logicalPath) => {
  const realPath = fs.realpathSync.native(logicalPath);
  const stats = fs.statSync(realPath, { bigint: true });
  if (!stats.isDirectory()) throw new Error('Collection target is not a directory');
  return {
    logicalPath,
    realPath,
    dev: stats.dev,
    ino: stats.ino
  };
};

const isUsablePhysicalIdentityValue = (value) => (
  (typeof value === 'bigint' && value > 0n)
  || (typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
);

const physicalIdentityKey = ({ dev, ino }) => (
  isUsablePhysicalIdentityValue(dev) && isUsablePhysicalIdentityValue(ino)
    ? `${dev.toString()}:${ino.toString()}`
    : null
);

const identityKeys = (identity) => ({
  canonical: normalizeForComparison(identity.realPath),
  physical: physicalIdentityKey(identity)
});

const sameIdentity = (left, right) => Boolean(
  left
  && right
  && normalizeForComparison(left.logicalPath) === normalizeForComparison(right.logicalPath)
  && normalizeForComparison(left.realPath) === normalizeForComparison(right.realPath)
  && physicalIdentityKey(left) === physicalIdentityKey(right)
);

const publicSession = (session) => Object.freeze({
  collectionUid: session.collectionUid,
  state: session.state
});

const assertOwnerAvailable = (owners, key, session) => {
  const owner = owners.get(key);
  if (owner && owner !== session) {
    throw new Error('Collection target is already registered under another identity');
  }
};

const claimIdentity = (session) => {
  const keys = identityKeys(session.identity);
  assertOwnerAvailable(canonicalOwners, keys.canonical, session);
  if (keys.physical !== null) assertOwnerAvailable(physicalOwners, keys.physical, session);
  canonicalOwners.set(keys.canonical, session);
  if (keys.physical !== null) physicalOwners.set(keys.physical, session);
  session.identityKeys = keys;
};

const releaseIdentity = (session) => {
  if (canonicalOwners.get(session.identityKeys.canonical) === session) {
    canonicalOwners.delete(session.identityKeys.canonical);
  }
  if (session.identityKeys.physical !== null
    && physicalOwners.get(session.identityKeys.physical) === session) {
    physicalOwners.delete(session.identityKeys.physical);
  }
};

const readAndAssertIdentity = (pathname, collectionUid) => {
  const session = sessions.get(collectionUid);
  if (!session) throw new Error('Collection is not registered in this app session');

  const logicalPath = normalizeLogicalPath(pathname);
  const identity = readDirectoryIdentity(logicalPath);
  if (!sameIdentity(session.identity, identity)) {
    throw new Error('Collection target changed after it was registered');
  }
  return session;
};

const assertState = (session, allowedStates) => {
  if (allowedStates && !allowedStates.includes(session.state)) {
    throw new Error(`Collection is not ready for this operation (${session.state})`);
  }
};

const isOpaqueToken = (token) => (
  token !== null && ['object', 'function', 'symbol'].includes(typeof token)
);

const createReleasePromise = () => {
  let resolve;
  const promise = new Promise((release) => {
    resolve = release;
  });
  return { promise, resolve };
};

const operationSnapshot = (details) => Object.freeze({
  collectionUid: details.session.collectionUid,
  generation: details.generation,
  state: details.session.state
});

const activeGenerationOperations = (session, generation) => (
  [...session.activeOperations].filter((details) => details.generation === generation)
);

const backendTokensForState = (session) => {
  if (session.state === 'mounting') {
    return new Set(session.pendingBackendToken === null ? [] : [session.pendingBackendToken]);
  }
  if (session.state === 'cleanup-failed') {
    return new Set(session.cleanupBackendTokens);
  }
  return new Set(session.backendToken === null ? [] : [session.backendToken]);
};

const assertNoActiveGenerationOperations = (details) => {
  if (activeGenerationOperations(details.session, details.generation).length > 0) {
    throw new Error('Collection operations must finish before the lifecycle transition can complete');
  }
};

const createOperation = (session, type, details = {}) => {
  const token = Object.freeze({
    ...(type === 'mount' ? {
      reload: Boolean(details.reload),
      backendSwitch: Boolean(details.backendSwitch)
    } : {})
  });
  operationDetails.set(token, {
    session,
    type,
    generation: session.generation,
    ...details
  });
  session.operationToken = token;
  return token;
};

const getOperation = (token, type) => {
  const details = token && (typeof token === 'object' || typeof token === 'function')
    ? operationDetails.get(token)
    : null;
  if (!details || details.type !== type || sessions.get(details.session.collectionUid) !== details.session) {
    throw new Error(`Invalid collection ${type} token`);
  }
  return details;
};

const isCurrentOperation = (details, token) => details.session.operationToken === token;

const acquireCollectionOperation = (pathname, collectionUid, allowedStates = ['mounted']) => {
  if (!Array.isArray(allowedStates) || allowedStates.length === 0) {
    throw new Error('Collection operation states must be a non-empty array');
  }

  const session = readAndAssertIdentity(pathname, collectionUid);
  if (!session.acceptingOperations) {
    if (['unmounting', 'cleanup-failed', 'detached'].includes(session.state)) {
      throw new Error('Collection teardown is already in progress');
    }
    throw new Error('Collection mount transition is already in progress');
  }
  assertState(session, allowedStates);

  const released = createReleasePromise();
  const details = {
    allowedStates: [...allowedStates],
    generation: session.generation,
    identity: session.identity,
    released: false,
    releasedPromise: released.promise,
    release: released.resolve,
    session
  };
  const token = Object.freeze(Object.create(null));
  collectionOperationDetails.set(token, details);
  session.activeOperations.add(details);
  return token;
};

const assertCollectionOperation = (token, allowedStates = null) => {
  const details = token && (typeof token === 'object' || typeof token === 'function')
    ? collectionOperationDetails.get(token)
    : null;
  if (!details || details.released) {
    throw new Error('Collection operation token is no longer active');
  }

  const { session } = details;
  if (sessions.get(session.collectionUid) !== session || session.generation !== details.generation) {
    throw new Error('Collection operation belongs to a stale collection generation');
  }
  readAndAssertIdentity(details.identity.logicalPath, session.collectionUid);
  assertState(session, allowedStates || [...details.allowedStates, 'mounting', 'unmounting']);
  return operationSnapshot(details);
};

const reassertCollectionOperation = assertCollectionOperation;

const releaseCollectionOperation = async (token) => {
  const details = token && (typeof token === 'object' || typeof token === 'function')
    ? collectionOperationDetails.get(token)
    : null;
  if (!details || details.released) return;

  details.released = true;
  details.session.activeOperations.delete(details);
  details.release();
};

const waitForCollectionOperations = async (token) => {
  const details = token && (typeof token === 'object' || typeof token === 'function')
    ? operationDetails.get(token)
    : null;
  if (!details || !['mount', 'teardown'].includes(details.type)) {
    throw new Error('Invalid collection lifecycle token');
  }
  if (sessions.get(details.session.collectionUid) !== details.session || !isCurrentOperation(details, token)) {
    throw new Error('Collection lifecycle operation was superseded');
  }

  const active = activeGenerationOperations(details.session, details.generation);
  await Promise.all(active.map((operation) => operation.releasedPromise));

  if (sessions.get(details.session.collectionUid) !== details.session || !isCurrentOperation(details, token)) {
    throw new Error('Collection lifecycle operation was superseded');
  }
};

const authorizeCollectionSession = (pathname, collectionUid) => {
  const logicalPath = normalizeLogicalPath(pathname);
  if (generateCollectionUid(logicalPath) !== collectionUid) {
    throw new Error('Collection identity does not match its path');
  }
  const identity = readDirectoryIdentity(logicalPath);

  const existing = sessions.get(collectionUid);
  if (existing) {
    if (!sameIdentity(existing.identity, identity)) {
      throw new Error('Collection identity collides with another registered target');
    }
    assertState(existing, ['authorized', 'mounting', 'mounted']);
    return publicSession(existing);
  }

  const session = {
    acceptingOperations: true,
    activeOperations: new Set(),
    collectionUid,
    cleanupBackendTokens: new Set(),
    generation: 1,
    identity,
    identityKeys: null,
    operationToken: null,
    backendToken: null,
    pendingBackendToken: null,
    state: 'authorized'
  };
  claimIdentity(session);
  sessions.set(collectionUid, session);
  return publicSession(session);
};

const assertCollectionSession = (pathname, collectionUid, allowedStates = null) => {
  const session = readAndAssertIdentity(pathname, collectionUid);
  assertState(session, allowedStates);
  return publicSession(session);
};

const beginCollectionMount = (pathname, collectionUid, backendToken) => {
  if (!isOpaqueToken(backendToken)) {
    throw new Error('Collection mount backend token must be opaque');
  }

  const session = readAndAssertIdentity(pathname, collectionUid);
  assertState(session, ['authorized', 'mounted']);

  const reload = session.state === 'mounted' && session.backendToken === backendToken;
  const backendSwitch = session.state === 'mounted' && !reload;
  const token = createOperation(session, 'mount', {
    backendToken,
    backendSwitch,
    reload
  });

  if (!reload) {
    session.acceptingOperations = false;
    session.pendingBackendToken = backendToken;
    session.state = 'mounting';
  }
  return token;
};

const completeCollectionMount = (token) => {
  const details = getOperation(token, 'mount');
  const { session } = details;
  if (!isCurrentOperation(details, token)) {
    throw new Error(`Collection ${details.reload ? 'reload' : 'mount'} was superseded`);
  }

  if (details.reload) {
    assertState(session, ['mounted']);
  } else {
    assertState(session, ['mounting']);
    assertNoActiveGenerationOperations(details);
  }
  readAndAssertIdentity(session.identity.logicalPath, session.collectionUid);

  if (!details.reload) {
    session.generation += 1;
    session.backendToken = details.backendToken;
    session.pendingBackendToken = null;
    session.cleanupBackendTokens.clear();
    session.state = 'mounted';
    session.acceptingOperations = true;
  }
  session.operationToken = null;
  return session.generation;
};

const failCollectionMount = (token, cleanupFailed = false) => {
  const details = getOperation(token, 'mount');
  const { session } = details;
  if (!isCurrentOperation(details, token)) return;

  if (details.reload) {
    if (cleanupFailed) {
      session.cleanupBackendTokens = backendTokensForState(session);
      session.acceptingOperations = false;
      session.state = 'cleanup-failed';
    }
    session.operationToken = null;
    return;
  }
  if (session.state !== 'mounting') return;

  if (cleanupFailed) {
    session.cleanupBackendTokens = new Set([
      ...backendTokensForState(session),
      ...(session.backendToken === null ? [] : [session.backendToken])
    ]);
  } else {
    session.cleanupBackendTokens.clear();
    session.pendingBackendToken = null;
    session.backendToken = null;
  }
  session.state = cleanupFailed ? 'cleanup-failed' : 'authorized';
  session.acceptingOperations = !cleanupFailed;
  session.operationToken = null;
};

const beginCollectionTeardown = (pathname, collectionUid, retry = false, options = {}) => {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Collection teardown options must be an object');
  }
  const { backendToken = null, generation = null } = options;
  if (backendToken !== null && backendToken !== undefined && !isOpaqueToken(backendToken)) {
    throw new Error('Collection teardown backend token must be opaque');
  }
  if (generation !== null && generation !== undefined && (!Number.isSafeInteger(generation) || generation < 1)) {
    throw new Error('Collection teardown generation must be a positive safe integer');
  }

  const session = readAndAssertIdentity(pathname, collectionUid);
  const allowedStates = retry
    ? ['cleanup-failed', 'detached']
    : ['authorized', 'mounting', 'mounted'];
  assertState(session, allowedStates);

  if (generation !== null && generation !== undefined && generation !== session.generation) {
    return null;
  }
  const backendTokens = backendTokensForState(session);
  if (backendToken !== null && backendToken !== undefined && !backendTokens.has(backendToken)) {
    return null;
  }

  session.acceptingOperations = false;
  session.state = 'unmounting';
  return createOperation(session, 'teardown', { backendTokens });
};

const completeCollectionTeardown = (token) => {
  const details = getOperation(token, 'teardown');
  const { session } = details;
  if (!isCurrentOperation(details, token) || session.state !== 'unmounting') {
    throw new Error('Collection teardown was superseded');
  }
  assertNoActiveGenerationOperations(details);
  session.backendToken = null;
  session.pendingBackendToken = null;
  session.cleanupBackendTokens.clear();
  session.generation += 1;
  session.state = 'detached';
  session.operationToken = null;
  details.completedGeneration = session.generation;
  return session.generation;
};

const allowCollectionRemount = (pathname, collectionUid, teardownToken) => {
  const session = readAndAssertIdentity(pathname, collectionUid);
  assertState(session, ['detached']);
  const details = getOperation(teardownToken, 'teardown');
  if (details.session !== session || details.completedGeneration !== session.generation) {
    throw new Error('Collection teardown token belongs to a stale generation');
  }
  session.state = 'authorized';
  session.acceptingOperations = true;
};

const failCollectionTeardown = (token) => {
  const details = getOperation(token, 'teardown');
  const { session } = details;
  if (isCurrentOperation(details, token) && session.state === 'unmounting') {
    session.cleanupBackendTokens = new Set([
      ...details.backendTokens,
      ...(session.backendToken === null ? [] : [session.backendToken]),
      ...(session.pendingBackendToken === null ? [] : [session.pendingBackendToken])
    ]);
    session.acceptingOperations = false;
    session.state = 'cleanup-failed';
    session.operationToken = null;
  }
};

const unregisterCollectionSession = (pathname, collectionUid) => {
  const session = sessions.get(collectionUid);
  if (!session) return;
  const logicalPath = normalizeLogicalPath(pathname);
  if (normalizeForComparison(session.identity.logicalPath) !== normalizeForComparison(logicalPath)) {
    throw new Error('Cannot unregister a collection through a different path');
  }
  if (session.activeOperations.size > 0) {
    throw new Error('Cannot unregister a collection with active operations');
  }
  releaseIdentity(session);
  sessions.delete(collectionUid);
};

const getCollectionSession = (collectionUid) => {
  const session = sessions.get(collectionUid);
  return session ? publicSession(session) : null;
};

const getVerifiedCollectionPath = (collectionUid) => {
  const session = sessions.get(collectionUid);
  if (!session) throw new Error('Collection is not registered in this app session');
  readAndAssertIdentity(session.identity.logicalPath, collectionUid);
  assertState(session, ['authorized', 'mounting', 'mounted']);
  return session.identity.logicalPath;
};

const resetCollectionSessions = () => {
  for (const session of sessions.values()) {
    for (const details of session.activeOperations) {
      details.released = true;
      details.release();
    }
    session.activeOperations.clear();
  }
  sessions.clear();
  canonicalOwners.clear();
  physicalOwners.clear();
};

module.exports = {
  acquireCollectionOperation,
  assertCollectionOperation,
  assertCollectionSession,
  allowCollectionRemount,
  authorizeCollectionSession,
  beginCollectionMount,
  beginCollectionTeardown,
  completeCollectionMount,
  completeCollectionTeardown,
  failCollectionMount,
  failCollectionTeardown,
  getCollectionSession,
  getVerifiedCollectionPath,
  reassertCollectionOperation,
  releaseCollectionOperation,
  resetCollectionSessions,
  unregisterCollectionSession,
  waitForCollectionOperations
};
