/**
 * Stores process.env variables under collection and workspace scope.
 *
 * Priority (highest to lowest): collection .env > workspace .env > OS process.env.
 * Workspace authority is represented by an immutable capability instead of a
 * renderer-controlled path string. Capabilities are valid only in this module
 * instance; a copied or deserialized record is intentionally not accepted.
 */
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_WORKSPACE_UID = 'default';

const dotEnvVars = new Map();
const workspaceDotEnvVars = new Map();
const collectionWorkspaceMemberships = new Map();
const selectedCollectionWorkspaces = new Map();

const workspaceCapabilitiesByLogicalPath = new Map();
const workspaceCapabilitiesByCanonicalPath = new Map();
const workspaceCapabilitiesByPhysicalIdentity = new Map();
const workspaceCapabilitiesByUid = new Map();
const workspaceCapabilityDetails = new WeakMap();

const normalizeForComparison = (pathname) => {
  const normalized = path.normalize(pathname);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
};

const normalizeWorkspacePath = (workspacePath) => {
  if (typeof workspacePath !== 'string' || workspacePath.length === 0) {
    throw new Error('Workspace path is required');
  }
  return path.normalize(path.resolve(workspacePath));
};

const logicalPathKey = (workspacePath) => normalizeForComparison(workspacePath);
const isUsablePhysicalIdentityValue = (value) => (
  (typeof value === 'bigint' && value > 0n)
  || (typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
);
const physicalIdentityKey = ({ dev, ino }) => (
  isUsablePhysicalIdentityValue(dev) && isUsablePhysicalIdentityValue(ino)
    ? `${dev.toString()}:${ino.toString()}`
    : null
);

const readWorkspacePathIdentity = (workspacePath) => {
  const normalizedPath = normalizeWorkspacePath(workspacePath);
  const realPath = path.normalize(fs.realpathSync.native(normalizedPath));
  const stats = fs.statSync(realPath, { bigint: true });
  if (!stats.isDirectory()) throw new Error('Workspace target is not a directory');

  return {
    workspacePath: normalizedPath,
    canonicalPath: normalizeForComparison(realPath),
    dev: stats.dev ?? null,
    ino: stats.ino ?? null
  };
};

const samePathIdentity = (capability, identity) => Boolean(
  capability.type === 'path'
  && capability.canonicalPath === identity.canonicalPath
  && physicalIdentityKey(capability) === physicalIdentityKey(identity)
);

const workspaceTargetChangedError = (cause) => {
  const error = new Error('Workspace target changed after it was registered');
  error.cause = cause;
  return error;
};

const createCapabilityRecord = ({ type, workspaceUid = null, identity = null }) => {
  const details = {
    type,
    workspaceUid,
    primaryLogicalPath: identity?.workspacePath || null
  };
  const capability = Object.freeze({
    type,
    get workspaceUid() {
      return details.workspaceUid;
    },
    get isDefault() {
      return details.workspaceUid === DEFAULT_WORKSPACE_UID;
    },
    workspacePath: identity?.workspacePath || null,
    canonicalPath: identity?.canonicalPath || null,
    dev: identity?.dev ?? null,
    ino: identity?.ino ?? null
  });

  workspaceCapabilityDetails.set(capability, details);
  return capability;
};

const assertWorkspaceUid = (workspaceUid) => {
  if (typeof workspaceUid !== 'string' || workspaceUid.length === 0) {
    throw new Error('Workspace UID is required when no workspace path exists');
  }
};

const parseWorkspaceReference = (workspaceReference) => {
  if (typeof workspaceReference === 'string') {
    if (workspaceReference === DEFAULT_WORKSPACE_UID) {
      return { type: 'uid', workspaceUid: DEFAULT_WORKSPACE_UID };
    }
    return { type: 'path', workspacePath: workspaceReference, workspaceUid: null };
  }

  if (!workspaceReference || typeof workspaceReference !== 'object') {
    throw new Error('Workspace capability, path, or identity is required');
  }

  if (['type', 'canonicalPath', 'dev', 'ino'].some((key) => Object.hasOwn(workspaceReference, key))) {
    throw new Error('Verified workspace capability is required');
  }

  const { workspacePath, workspaceUid } = workspaceReference;
  if (workspacePath === DEFAULT_WORKSPACE_UID) {
    if (workspaceUid && workspaceUid !== DEFAULT_WORKSPACE_UID) {
      throw new Error('Default workspace path token does not match its UID');
    }
    return { type: 'uid', workspaceUid: DEFAULT_WORKSPACE_UID };
  }
  if (workspacePath !== undefined && workspacePath !== null) {
    return { type: 'path', workspacePath, workspaceUid: workspaceUid || null };
  }

  assertWorkspaceUid(workspaceUid);
  return { type: 'uid', workspaceUid };
};

const assertCapabilityUid = (capability, workspaceUid) => {
  if (!workspaceUid) return;
  const details = workspaceCapabilityDetails.get(capability);
  if (details?.workspaceUid !== workspaceUid) {
    throw new Error('Workspace UID does not match the registered workspace capability');
  }
  if (workspaceCapabilitiesByUid.get(workspaceUid) !== capability) {
    throw new Error('Workspace UID is already registered to another identity');
  }
};

const enrichPathCapabilityUid = (capability, workspaceUid) => {
  if (!workspaceUid) return capability;

  const details = workspaceCapabilityDetails.get(capability);
  if (!details || details.type !== 'path') {
    throw new Error('Invalid workspace capability');
  }
  if (details.workspaceUid) {
    assertCapabilityUid(capability, workspaceUid);
    return capability;
  }

  const uidOwner = workspaceCapabilitiesByUid.get(workspaceUid);
  if (uidOwner && uidOwner !== capability) {
    throw new Error('Workspace UID is already registered to another identity');
  }

  details.workspaceUid = workspaceUid;
  workspaceCapabilitiesByUid.set(workspaceUid, capability);
  return capability;
};

const assertPathCapabilityCurrent = (capability, workspacePath = capability.workspacePath) => {
  const details = workspaceCapabilityDetails.get(capability);
  if (!details || details.type !== 'path') {
    throw new Error('Invalid workspace capability');
  }

  let identity;
  try {
    identity = readWorkspacePathIdentity(workspacePath);
  } catch (error) {
    throw workspaceTargetChangedError(error);
  }

  const logicalKey = logicalPathKey(identity.workspacePath);
  const physicalKey = physicalIdentityKey(identity);
  if (!samePathIdentity(capability, identity)
    || workspaceCapabilitiesByLogicalPath.get(logicalKey) !== capability
    || workspaceCapabilitiesByCanonicalPath.get(identity.canonicalPath) !== capability
    || (physicalKey !== null
      && workspaceCapabilitiesByPhysicalIdentity.get(physicalKey) !== capability)) {
    throw workspaceTargetChangedError();
  }
  if (details.workspaceUid
    && workspaceCapabilitiesByUid.get(details.workspaceUid) !== capability) {
    throw workspaceTargetChangedError();
  }
  return capability;
};

const assertVerifiedWorkspaceCapability = (capability) => {
  const details = capability && typeof capability === 'object'
    ? workspaceCapabilityDetails.get(capability)
    : null;
  if (!details) throw new Error('Verified workspace capability is required');

  if (details.type === 'path') {
    return assertPathCapabilityCurrent(capability, details.primaryLogicalPath);
  }
  if (workspaceCapabilitiesByUid.get(details.workspaceUid) !== capability) {
    throw new Error('Workspace capability is no longer registered');
  }
  return capability;
};

const getOrCreateUidCapability = (workspaceUid) => {
  assertWorkspaceUid(workspaceUid);
  const existing = workspaceCapabilitiesByUid.get(workspaceUid);
  if (existing) return assertVerifiedWorkspaceCapability(existing);

  const capability = createCapabilityRecord({ type: 'uid', workspaceUid });
  workspaceCapabilitiesByUid.set(workspaceUid, capability);
  return capability;
};

const getOrCreatePathCapability = (workspacePath, workspaceUid) => {
  if (workspaceUid) assertWorkspaceUid(workspaceUid);
  const normalizedPath = normalizeWorkspacePath(workspacePath);
  const logicalKey = logicalPathKey(normalizedPath);
  const existingForLogicalPath = workspaceCapabilitiesByLogicalPath.get(logicalKey);
  if (existingForLogicalPath) {
    assertPathCapabilityCurrent(existingForLogicalPath, normalizedPath);
    return enrichPathCapabilityUid(existingForLogicalPath, workspaceUid);
  }

  const identity = readWorkspacePathIdentity(normalizedPath);
  const canonicalOwner = workspaceCapabilitiesByCanonicalPath.get(identity.canonicalPath);
  const physicalKey = physicalIdentityKey(identity);
  const physicalOwner = physicalKey === null
    ? null
    : workspaceCapabilitiesByPhysicalIdentity.get(physicalKey);
  if (canonicalOwner && physicalOwner && canonicalOwner !== physicalOwner) {
    throw new Error('Workspace target collides with registered workspace identities');
  }

  const existingForTarget = canonicalOwner || physicalOwner;
  if (existingForTarget) {
    if (!samePathIdentity(existingForTarget, identity)) {
      throw workspaceTargetChangedError();
    }
    throw new Error('Workspace target is already registered through another path');
  }

  if (workspaceUid && workspaceCapabilitiesByUid.has(workspaceUid)) {
    throw new Error('Workspace UID is already registered to another identity');
  }

  const capability = createCapabilityRecord({ type: 'path', workspaceUid, identity });
  workspaceCapabilitiesByLogicalPath.set(logicalKey, capability);
  workspaceCapabilitiesByCanonicalPath.set(identity.canonicalPath, capability);
  if (physicalKey !== null) workspaceCapabilitiesByPhysicalIdentity.set(physicalKey, capability);
  if (workspaceUid) workspaceCapabilitiesByUid.set(workspaceUid, capability);
  return capability;
};

const createWorkspaceCapability = (workspaceReference) => {
  if (workspaceReference && typeof workspaceReference === 'object'
    && workspaceCapabilityDetails.has(workspaceReference)) {
    return assertVerifiedWorkspaceCapability(workspaceReference);
  }

  const reference = parseWorkspaceReference(workspaceReference);
  return reference.type === 'path'
    ? getOrCreatePathCapability(reference.workspacePath, reference.workspaceUid)
    : getOrCreateUidCapability(reference.workspaceUid);
};

const getExistingWorkspaceCapability = (workspaceReference) => {
  if (workspaceReference && typeof workspaceReference === 'object'
    && workspaceCapabilityDetails.has(workspaceReference)) {
    return assertVerifiedWorkspaceCapability(workspaceReference);
  }

  const reference = parseWorkspaceReference(workspaceReference);
  if (reference.type === 'uid') {
    const capability = workspaceCapabilitiesByUid.get(reference.workspaceUid);
    return capability ? assertVerifiedWorkspaceCapability(capability) : null;
  }

  const normalizedPath = normalizeWorkspacePath(reference.workspacePath);
  const capability = workspaceCapabilitiesByLogicalPath.get(logicalPathKey(normalizedPath));
  if (!capability) return null;
  assertPathCapabilityCurrent(capability, normalizedPath);
  assertCapabilityUid(capability, reference.workspaceUid);
  return capability;
};

const assertCollectionUid = (collectionUid) => {
  if (typeof collectionUid !== 'string' || collectionUid.length === 0) {
    throw new Error('Collection UID is required');
  }
};

const getMemberships = (collectionUid) => collectionWorkspaceMemberships.get(collectionUid);

const registerCollectionWorkspace = (collectionUid, workspaceReference) => {
  assertCollectionUid(collectionUid);
  const capability = createWorkspaceCapability(workspaceReference);
  let memberships = getMemberships(collectionUid);
  if (!memberships) {
    memberships = new Set();
    collectionWorkspaceMemberships.set(collectionUid, memberships);
  }
  memberships.add(capability);
  return capability;
};

const selectCollectionWorkspace = (collectionUid, workspaceReference) => {
  assertCollectionUid(collectionUid);
  const capability = getExistingWorkspaceCapability(workspaceReference);
  if (!capability || !getMemberships(collectionUid)?.has(capability)) {
    throw new Error('Collection is not registered to this workspace');
  }
  selectedCollectionWorkspaces.set(collectionUid, capability);
  return capability;
};

const unregisterCollectionWorkspace = (collectionUid, workspaceReference) => {
  assertCollectionUid(collectionUid);
  const capability = getExistingWorkspaceCapability(workspaceReference);
  const memberships = getMemberships(collectionUid);
  if (!capability || !memberships?.has(capability)) return false;

  memberships.delete(capability);
  if (selectedCollectionWorkspaces.get(collectionUid) === capability) {
    selectedCollectionWorkspaces.delete(collectionUid);
  }
  if (memberships.size === 0) collectionWorkspaceMemberships.delete(collectionUid);
  return true;
};

const resolveCollectionWorkspaceCapability = (collectionUid, workspaceReference) => {
  assertCollectionUid(collectionUid);
  const capability = getExistingWorkspaceCapability(workspaceReference);
  if (!capability || !getMemberships(collectionUid)?.has(capability)) {
    throw new Error('Collection is not registered to this workspace');
  }
  return capability;
};

const getCollectionWorkspace = (collectionUid) => {
  const capability = selectedCollectionWorkspaces.get(collectionUid);
  return capability ? assertVerifiedWorkspaceCapability(capability) : undefined;
};

const getCollectionWorkspaces = (collectionUid) => {
  const memberships = getMemberships(collectionUid);
  if (!memberships) return [];
  return [...memberships].map(assertVerifiedWorkspaceCapability);
};

const hasCollectionWorkspace = (collectionUid, workspaceReference) => {
  const capability = getExistingWorkspaceCapability(workspaceReference);
  return Boolean(capability && getMemberships(collectionUid)?.has(capability));
};

const mergeProcessEnvVars = (collectionUid, workspaceCapability) => ({
  ...process.env,
  ...(workspaceCapability ? workspaceDotEnvVars.get(workspaceCapability) : null),
  ...dotEnvVars.get(collectionUid)
});

/**
 * Resolves one request against an authenticated workspace context. Network
 * handlers should capture a capability at their IPC boundary and pass it here;
 * renderer-supplied records and collection-global last-writer state are rejected.
 */
const resolveProcessEnvVars = (collectionUid, workspaceCapability) => {
  assertCollectionUid(collectionUid);
  const capability = assertVerifiedWorkspaceCapability(workspaceCapability);
  if (!getMemberships(collectionUid)?.has(capability)) {
    throw new Error('Collection is not registered to this workspace');
  }
  return mergeProcessEnvVars(collectionUid, capability);
};

const setDotEnvVars = (collectionUid, envVars) => {
  assertCollectionUid(collectionUid);
  dotEnvVars.set(collectionUid, envVars);
};

const clearDotEnvVars = (collectionUid) => {
  dotEnvVars.delete(collectionUid);
};

const setWorkspaceDotEnvVars = (workspaceReference, envVars) => {
  const capability = createWorkspaceCapability(workspaceReference);
  workspaceDotEnvVars.set(capability, envVars);
  return capability;
};

const clearWorkspaceDotEnvVars = (workspaceReference) => {
  const capability = getExistingWorkspaceCapability(workspaceReference);
  return capability ? workspaceDotEnvVars.delete(capability) : false;
};

const clearCollectionWorkspace = (collectionUid) => {
  selectedCollectionWorkspaces.delete(collectionUid);
  collectionWorkspaceMemberships.delete(collectionUid);
};

const resetProcessEnvStore = () => {
  dotEnvVars.clear();
  workspaceDotEnvVars.clear();
  collectionWorkspaceMemberships.clear();
  selectedCollectionWorkspaces.clear();
  workspaceCapabilitiesByLogicalPath.clear();
  workspaceCapabilitiesByCanonicalPath.clear();
  workspaceCapabilitiesByPhysicalIdentity.clear();
  workspaceCapabilitiesByUid.clear();
};

/**
 * Workspace authority invariants:
 * - Path-backed workspaces are identified by their validated logical, canonical,
 *   and physical identity; pathless workspaces use one explicit UID identity.
 * - Request execution resolves current collection membership and process env
 *   through an in-process capability. Capabilities never cross IPC.
 * - Selection and membership teardown are explicit so one collection can safely
 *   participate in more than one workspace.
 */
module.exports = {
  DEFAULT_WORKSPACE_UID,
  createWorkspaceCapability,
  resolveCollectionWorkspaceCapability,
  resolveProcessEnvVars,
  getCollectionWorkspace,
  getCollectionWorkspaces,
  hasCollectionWorkspace,
  registerCollectionWorkspace,
  selectCollectionWorkspace,
  unregisterCollectionWorkspace,
  setDotEnvVars,
  clearDotEnvVars,
  setWorkspaceDotEnvVars,
  clearWorkspaceDotEnvVars,
  clearCollectionWorkspace,
  resetProcessEnvStore
};
