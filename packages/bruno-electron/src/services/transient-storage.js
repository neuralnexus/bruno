const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { createHmac, randomBytes, randomUUID, timingSafeEqual } = require('node:crypto');
const { app } = require('electron');

const OWNER_FILENAME = '.owner.json';
const OWNER_METADATA_VERSION = 1;
const MAX_OWNER_METADATA_BYTES = 16 * 1024;
const MAX_VERIFIER_REQUEST_BYTES = 24 * 1024;
const SESSION_ID = randomUUID();
const SESSION_TOKEN = randomBytes(32).toString('hex');
const SESSION_VERIFICATION_TIMEOUT_MS = 1000;
const OWNER_CREATION_GRACE_MS = 5000;
const MAX_FS_ATTEMPTS = 5;
const RETRY_BASE_DELAY_MS = 20;
const RETRY_MAX_DELAY_MS = 250;
const BASE_CHANGED_ERROR_CODE = 'ERR_TRANSIENT_STORAGE_BASE_CHANGED';
const ENTRY_CHANGED_ERROR_CODE = 'ERR_TRANSIENT_STORAGE_ENTRY_CHANGED';
const RETRYABLE_FS_ERROR_CODES = new Set(['EACCES', 'EBUSY', 'EMFILE', 'ENFILE', 'ENOTEMPTY', 'EPERM']);
let sessionVerifier;
let sessionVerifierAddress;
let sessionVerifierStartup;
let deferredCleanupTimer;
let staleCleanupPromise;
let transientStorageStopping = false;
const verifierSockets = new Set();
const sessionRoots = new Map();
const sessionOwnerBindings = new Map();
const rootCleanupOperations = new WeakMap();

// PID liveness alone is unsafe after PID reuse. Every root has a distinct owner
// ID, and its verifier challenge is bound to that root's path and filesystem ID.

const getTransientDirectoryBase = () => path.join(app.getPath('userData'), 'tmp', 'transient');

const normalizePath = (value) => process.platform === 'win32' ? value.toLowerCase() : value;

const sameCanonicalPath = (left, right) => normalizePath(left) === normalizePath(right);

const createIntegrityError = (message, code, cause) => {
  const error = new Error(message);
  error.code = code;
  if (cause) error.cause = cause;
  return error;
};

const isBaseIntegrityError = (error) => Boolean(
  error && (error.code === BASE_CHANGED_ERROR_CODE
    || (error instanceof AggregateError && error.errors.some(isBaseIntegrityError)))
);

const withCleanupContext = (error, entryPath, quarantinePath) => {
  if (error && typeof error === 'object') {
    error.entryPath = entryPath;
    if (quarantinePath) error.quarantinePath = quarantinePath;
  }
  return error;
};

const ensureTransientDirectoryBase = () => {
  const ensureChildDirectory = (directory, realParent, label) => {
    try {
      fs.mkdirSync(directory, { mode: 0o700 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const stats = fs.lstatSync(directory);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error(`${label} must be a regular directory`);
    }
    if (process.platform !== 'win32') fs.chmodSync(directory, 0o700);
    const realDirectory = fs.realpathSync.native(directory);
    if (!sameCanonicalPath(path.dirname(realDirectory), realParent)) {
      throw new Error(`${label} resolves outside its expected parent`);
    }
    return realDirectory;
  };

  const userData = app.getPath('userData');
  fs.mkdirSync(userData, { recursive: true, mode: 0o700 });
  const realUserData = fs.realpathSync.native(userData);
  const tmp = path.join(userData, 'tmp');
  const realTmp = ensureChildDirectory(tmp, realUserData, 'Transient storage parent');
  const base = path.join(tmp, 'transient');
  ensureChildDirectory(base, realTmp, 'Transient storage base');
  return base;
};

const identityFromStats = (stats) => ({
  dev: stats.dev,
  ino: stats.ino,
  type: stats.mode & 0o170000n
});

const snapshotFromStats = (stats) => ({
  identity: identityFromStats(stats),
  size: stats.size,
  mtime: stats.mtimeNs ?? stats.mtimeMs,
  ctime: stats.ctimeNs ?? stats.ctimeMs
});

const readEntrySnapshot = (pathname) => {
  const stats = fs.lstatSync(pathname, { bigint: true });
  return { stats, identity: identityFromStats(stats) };
};

const readEntryIdentity = (pathname) => readEntrySnapshot(pathname).identity;

const sameEntryIdentity = (left, right) => Boolean(
  left && right && left.dev === right.dev && left.ino === right.ino && left.type === right.type
);

const sameFileSnapshot = (left, right) => Boolean(
  left && right
  && sameEntryIdentity(left.identity, right.identity)
  && left.size === right.size
  && left.mtime === right.mtime
  && left.ctime === right.ctime
);

const assertEntryIdentity = (pathname, expectedIdentity) => {
  const current = readEntryIdentity(pathname);
  if (!sameEntryIdentity(current, expectedIdentity)) {
    throw createIntegrityError('Transient storage entry changed during cleanup', ENTRY_CHANGED_ERROR_CODE);
  }
  return current;
};

const readBaseIdentity = (base) => ({
  ...readEntryIdentity(base),
  realPath: fs.realpathSync.native(base)
});

const assertBaseIdentity = (base, expected) => {
  let current;
  try {
    current = readBaseIdentity(base);
  } catch (error) {
    throw createIntegrityError('Transient storage base became unavailable during cleanup', BASE_CHANGED_ERROR_CODE, error);
  }
  if (!sameEntryIdentity(current, expected) || !sameCanonicalPath(current.realPath, expected.realPath)) {
    throw createIntegrityError('Transient storage base changed during cleanup', BASE_CHANGED_ERROR_CODE);
  }
  return current;
};

const readCanonicalEntrySnapshot = (entryPath, expectedIdentity) => {
  const canonicalPath = fs.realpathSync.native(entryPath);
  const snapshot = readEntrySnapshot(entryPath);
  if (!sameEntryIdentity(snapshot.identity, expectedIdentity)) {
    throw createIntegrityError('Transient storage entry changed during inspection', ENTRY_CHANGED_ERROR_CODE);
  }
  return { ...snapshot, canonicalPath };
};

const getRetryDelay = (retryIndex) => {
  const exponentialDelay = RETRY_BASE_DELAY_MS * (2 ** retryIndex);
  const jitter = Math.floor(Math.random() * RETRY_BASE_DELAY_MS);
  return Math.min(RETRY_MAX_DELAY_MS, exponentialDelay + jitter);
};

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const syncDelayBuffer = new Int32Array(new SharedArrayBuffer(4));
const delaySync = (milliseconds) => Atomics.wait(syncDelayBuffer, 0, 0, milliseconds);

const shouldRetryFsError = (error) => RETRYABLE_FS_ERROR_CODES.has(error?.code);

const reestablishRenamedEntryIdentity = (base, baseIdentity, source, destination, expectedIdentity) => {
  assertBaseIdentity(base, baseIdentity);
  const destinationSnapshot = readEntrySnapshot(destination);
  if (destinationSnapshot.identity.type !== expectedIdentity.type) {
    throw createIntegrityError('Transient storage entry type changed during quarantine', ENTRY_CHANGED_ERROR_CODE);
  }
  try {
    readEntryIdentity(source);
    throw createIntegrityError('Transient storage rename left both paths occupied', ENTRY_CHANGED_ERROR_CODE);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  assertBaseIdentity(base, baseIdentity);
  return destinationSnapshot.identity;
};

const renameEntryWithRetry = async (base, baseIdentity, source, destination, expectedIdentity) => {
  let renameCompleted = false;
  for (let attempt = 0; attempt < MAX_FS_ATTEMPTS; attempt += 1) {
    assertBaseIdentity(base, baseIdentity);
    if (!renameCompleted) {
      try {
        assertEntryIdentity(source, expectedIdentity);
      } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw error;
      }
    }

    try {
      if (!renameCompleted) {
        await fs.promises.rename(source, destination);
        renameCompleted = true;
      }
      return reestablishRenamedEntryIdentity(base, baseIdentity, source, destination, expectedIdentity);
    } catch (error) {
      if (!renameCompleted && error.code === 'ENOENT') {
        assertBaseIdentity(base, baseIdentity);
        try {
          assertEntryIdentity(source, expectedIdentity);
        } catch (identityError) {
          if (identityError.code === 'ENOENT') {
            try {
              readEntryIdentity(destination);
            } catch (destinationError) {
              if (destinationError.code === 'ENOENT') return null;
              throw destinationError;
            }
            throw createIntegrityError(
              'Transient storage rename outcome is uncertain',
              ENTRY_CHANGED_ERROR_CODE,
              error
            );
          }
          throw identityError;
        }
      }
      if (!shouldRetryFsError(error) || attempt === MAX_FS_ATTEMPTS - 1) throw error;
      await delay(getRetryDelay(attempt));
    }
  }
  return null;
};

const renameEntryWithRetrySync = (base, baseIdentity, source, destination, expectedIdentity) => {
  let renameCompleted = false;
  for (let attempt = 0; attempt < MAX_FS_ATTEMPTS; attempt += 1) {
    assertBaseIdentity(base, baseIdentity);
    if (!renameCompleted) {
      try {
        assertEntryIdentity(source, expectedIdentity);
      } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw error;
      }
    }

    try {
      if (!renameCompleted) {
        fs.renameSync(source, destination);
        renameCompleted = true;
      }
      return reestablishRenamedEntryIdentity(base, baseIdentity, source, destination, expectedIdentity);
    } catch (error) {
      if (!renameCompleted && error.code === 'ENOENT') {
        assertBaseIdentity(base, baseIdentity);
        try {
          assertEntryIdentity(source, expectedIdentity);
        } catch (identityError) {
          if (identityError.code === 'ENOENT') {
            try {
              readEntryIdentity(destination);
            } catch (destinationError) {
              if (destinationError.code === 'ENOENT') return null;
              throw destinationError;
            }
            throw createIntegrityError(
              'Transient storage rename outcome is uncertain',
              ENTRY_CHANGED_ERROR_CODE,
              error
            );
          }
          throw identityError;
        }
      }
      if (!shouldRetryFsError(error) || attempt === MAX_FS_ATTEMPTS - 1) throw error;
      delaySync(getRetryDelay(attempt));
    }
  }
  return null;
};

const removeOwnedEntryTree = async (base, baseIdentity, entryPath, expectedIdentity) => {
  const assertRoot = () => {
    assertBaseIdentity(base, baseIdentity);
    return assertEntryIdentity(entryPath, expectedIdentity);
  };
  const removeDirectoryContents = async (directoryPath, directoryIdentity) => {
    assertRoot();
    assertEntryIdentity(directoryPath, directoryIdentity);
    const names = (await fs.promises.readdir(directoryPath)).sort();
    if (directoryPath === entryPath) {
      names.sort((left, right) => Number(left === OWNER_FILENAME) - Number(right === OWNER_FILENAME));
    }
    for (const name of names) {
      const childPath = path.join(directoryPath, name);
      const childSnapshot = readEntrySnapshot(childPath);
      if (childSnapshot.stats.isDirectory() && !childSnapshot.stats.isSymbolicLink()) {
        await removeDirectoryContents(childPath, childSnapshot.identity);
        assertRoot();
        assertEntryIdentity(directoryPath, directoryIdentity);
        assertEntryIdentity(childPath, childSnapshot.identity);
        await fs.promises.rmdir(childPath);
      } else {
        assertRoot();
        assertEntryIdentity(directoryPath, directoryIdentity);
        assertEntryIdentity(childPath, childSnapshot.identity);
        await fs.promises.unlink(childPath);
      }
    }
  };

  const rootSnapshot = readEntrySnapshot(entryPath);
  if (!sameEntryIdentity(rootSnapshot.identity, expectedIdentity)) {
    throw createIntegrityError('Transient storage entry changed during cleanup', ENTRY_CHANGED_ERROR_CODE);
  }
  if (rootSnapshot.stats.isDirectory() && !rootSnapshot.stats.isSymbolicLink()) {
    await removeDirectoryContents(entryPath, expectedIdentity);
    assertRoot();
    await fs.promises.rmdir(entryPath);
  } else {
    assertRoot();
    await fs.promises.unlink(entryPath);
  }
};

const removeOwnedEntryTreeSync = (base, baseIdentity, entryPath, expectedIdentity) => {
  const assertRoot = () => {
    assertBaseIdentity(base, baseIdentity);
    return assertEntryIdentity(entryPath, expectedIdentity);
  };
  const removeDirectoryContents = (directoryPath, directoryIdentity) => {
    assertRoot();
    assertEntryIdentity(directoryPath, directoryIdentity);
    const names = fs.readdirSync(directoryPath).sort();
    if (directoryPath === entryPath) {
      names.sort((left, right) => Number(left === OWNER_FILENAME) - Number(right === OWNER_FILENAME));
    }
    for (const name of names) {
      const childPath = path.join(directoryPath, name);
      const childSnapshot = readEntrySnapshot(childPath);
      if (childSnapshot.stats.isDirectory() && !childSnapshot.stats.isSymbolicLink()) {
        removeDirectoryContents(childPath, childSnapshot.identity);
        assertRoot();
        assertEntryIdentity(directoryPath, directoryIdentity);
        assertEntryIdentity(childPath, childSnapshot.identity);
        fs.rmdirSync(childPath);
      } else {
        assertRoot();
        assertEntryIdentity(directoryPath, directoryIdentity);
        assertEntryIdentity(childPath, childSnapshot.identity);
        fs.unlinkSync(childPath);
      }
    }
  };

  const rootSnapshot = readEntrySnapshot(entryPath);
  if (!sameEntryIdentity(rootSnapshot.identity, expectedIdentity)) {
    throw createIntegrityError('Transient storage entry changed during cleanup', ENTRY_CHANGED_ERROR_CODE);
  }
  if (rootSnapshot.stats.isDirectory() && !rootSnapshot.stats.isSymbolicLink()) {
    removeDirectoryContents(entryPath, expectedIdentity);
    assertRoot();
    fs.rmdirSync(entryPath);
  } else {
    assertRoot();
    fs.unlinkSync(entryPath);
  }
};

const removeEntryWithRetry = async (base, baseIdentity, entryPath, expectedIdentity) => {
  for (let attempt = 0; attempt < MAX_FS_ATTEMPTS; attempt += 1) {
    try {
      await removeOwnedEntryTree(base, baseIdentity, entryPath, expectedIdentity);
      return;
    } catch (error) {
      if (error.code === 'ENOENT') {
        assertBaseIdentity(base, baseIdentity);
        try {
          assertEntryIdentity(entryPath, expectedIdentity);
        } catch (identityError) {
          if (identityError.code === 'ENOENT') return;
          throw identityError;
        }
      }
      if (!shouldRetryFsError(error) || attempt === MAX_FS_ATTEMPTS - 1) throw error;
      await delay(getRetryDelay(attempt));
    }
  }
};

const removeEntryWithRetrySync = (base, baseIdentity, entryPath, expectedIdentity) => {
  for (let attempt = 0; attempt < MAX_FS_ATTEMPTS; attempt += 1) {
    try {
      removeOwnedEntryTreeSync(base, baseIdentity, entryPath, expectedIdentity);
      return;
    } catch (error) {
      if (error.code === 'ENOENT') {
        assertBaseIdentity(base, baseIdentity);
        try {
          assertEntryIdentity(entryPath, expectedIdentity);
        } catch (identityError) {
          if (identityError.code === 'ENOENT') return;
          throw identityError;
        }
      }
      if (!shouldRetryFsError(error) || attempt === MAX_FS_ATTEMPTS - 1) throw error;
      delaySync(getRetryDelay(attempt));
    }
  }
};

const registerTrackedRoot = (rootPath, record) => {
  record.currentPath = rootPath;
  sessionRoots.set(rootPath, record);
  if (record.canonicalPath) sessionOwnerBindings.set(record.ownerId, record);
};

const registerOwnerBinding = (record) => {
  if (record.canonicalPath) sessionOwnerBindings.set(record.ownerId, record);
};

const rekeyTrackedRoot = (record, source, destination, identity) => {
  if (!record || record.currentPath !== source || sessionRoots.get(source) !== record) return;
  sessionRoots.delete(source);
  sessionRoots.set(destination, record);
  record.currentPath = destination;
  record.identity = identity;
  record.canonicalPath = fs.realpathSync.native(destination);
};

const completeTrackedRemoval = (record, removedPath) => {
  if (!record || record.currentPath !== removedPath || sessionRoots.get(removedPath) !== record) return;
  sessionRoots.delete(removedPath);
  if (sessionOwnerBindings.get(record.ownerId) === record) sessionOwnerBindings.delete(record.ownerId);
};

const restoreQuarantinedEntry = async (
  base,
  baseIdentity,
  originalPath,
  quarantinePath,
  expectedIdentity,
  trackedRecord
) => {
  assertBaseIdentity(base, baseIdentity);
  try {
    assertEntryIdentity(quarantinePath, expectedIdentity);
  } catch (error) {
    if (error.code === 'ENOENT') {
      completeTrackedRemoval(trackedRecord, quarantinePath);
      return false;
    }
    throw error;
  }

  try {
    readEntryIdentity(originalPath);
    const error = new Error('Cannot restore a transient root because its original path is occupied');
    error.code = 'EEXIST';
    throw error;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const restoredIdentity = await renameEntryWithRetry(
    base,
    baseIdentity,
    quarantinePath,
    originalPath,
    expectedIdentity
  );
  if (!restoredIdentity) {
    completeTrackedRemoval(trackedRecord, quarantinePath);
    return false;
  }
  rekeyTrackedRoot(trackedRecord, quarantinePath, originalPath, restoredIdentity);
  try {
    assertEntryIdentity(originalPath, restoredIdentity);
  } catch (error) {
    if (error.code === 'ENOENT') {
      completeTrackedRemoval(trackedRecord, originalPath);
      return false;
    }
    throw error;
  }
  return true;
};

const runQuarantineAndRemoveEntry = async (
  base,
  baseIdentity,
  entryPath,
  expectedIdentity,
  { restoreOnFailure, trackedRecord }
) => {
  assertBaseIdentity(base, baseIdentity);
  try {
    assertEntryIdentity(entryPath, expectedIdentity);
  } catch (error) {
    if (error.code === 'ENOENT') {
      completeTrackedRemoval(trackedRecord, entryPath);
      return;
    }
    throw error;
  }

  const quarantinePath = path.join(base, `.cleanup-${randomUUID()}`);
  let quarantineIdentity;
  try {
    quarantineIdentity = await renameEntryWithRetry(
      base,
      baseIdentity,
      entryPath,
      quarantinePath,
      expectedIdentity
    );
  } catch (error) {
    throw withCleanupContext(error, entryPath);
  }
  if (!quarantineIdentity) {
    completeTrackedRemoval(trackedRecord, entryPath);
    return;
  }
  rekeyTrackedRoot(trackedRecord, entryPath, quarantinePath, quarantineIdentity);

  try {
    assertEntryIdentity(quarantinePath, quarantineIdentity);
  } catch (error) {
    if (error.code === 'ENOENT') {
      completeTrackedRemoval(trackedRecord, quarantinePath);
      return;
    }
    throw withCleanupContext(error, entryPath, quarantinePath);
  }

  try {
    await removeEntryWithRetry(base, baseIdentity, quarantinePath, quarantineIdentity);
    completeTrackedRemoval(trackedRecord, quarantinePath);
  } catch (removalError) {
    if (isBaseIntegrityError(removalError)
      || removalError.code === ENTRY_CHANGED_ERROR_CODE
      || !restoreOnFailure) {
      throw withCleanupContext(removalError, entryPath, quarantinePath);
    }

    try {
      const restored = await restoreQuarantinedEntry(
        base,
        baseIdentity,
        entryPath,
        quarantinePath,
        quarantineIdentity,
        trackedRecord
      );
      if (!restored) return;
    } catch (restoreError) {
      const aggregate = new AggregateError(
        [removalError, restoreError],
        `Transient root remains quarantined at ${quarantinePath}`
      );
      throw withCleanupContext(aggregate, entryPath, quarantinePath);
    }
    throw withCleanupContext(removalError, entryPath);
  }
};

const quarantineAndRemoveEntry = (
  base,
  baseIdentity,
  entryPath,
  expectedIdentity,
  options = {}
) => {
  const trackedRecord = options.trackedRecord ?? sessionRoots.get(entryPath);
  const existingOperation = trackedRecord && rootCleanupOperations.get(trackedRecord);
  if (existingOperation) return existingOperation;

  const operation = runQuarantineAndRemoveEntry(base, baseIdentity, entryPath, expectedIdentity, {
    restoreOnFailure: options.restoreOnFailure ?? false,
    trackedRecord
  });
  if (trackedRecord) {
    rootCleanupOperations.set(trackedRecord, operation);
    const clearOperation = () => {
      if (rootCleanupOperations.get(trackedRecord) === operation) {
        rootCleanupOperations.delete(trackedRecord);
      }
    };
    operation.then(clearOperation, clearOperation);
  }
  return operation;
};

const quarantineAndRemoveEntrySync = (
  base,
  baseIdentity,
  entryPath,
  expectedIdentity,
  trackedRecord
) => {
  assertBaseIdentity(base, baseIdentity);
  try {
    assertEntryIdentity(entryPath, expectedIdentity);
  } catch (error) {
    if (error.code === 'ENOENT') {
      completeTrackedRemoval(trackedRecord, entryPath);
      return;
    }
    throw error;
  }

  const quarantinePath = path.join(base, `.cleanup-${randomUUID()}`);
  const quarantineIdentity = renameEntryWithRetrySync(
    base,
    baseIdentity,
    entryPath,
    quarantinePath,
    expectedIdentity
  );
  if (!quarantineIdentity) {
    completeTrackedRemoval(trackedRecord, entryPath);
    return;
  }
  rekeyTrackedRoot(trackedRecord, entryPath, quarantinePath, quarantineIdentity);

  try {
    assertEntryIdentity(quarantinePath, quarantineIdentity);
    removeEntryWithRetrySync(base, baseIdentity, quarantinePath, quarantineIdentity);
    completeTrackedRemoval(trackedRecord, quarantinePath);
  } catch (error) {
    throw withCleanupContext(error, entryPath, quarantinePath);
  }
};

const isOwnerMetadataShapeValid = (owner) => Boolean(
  owner
  && typeof owner === 'object'
  && !Array.isArray(owner)
  && owner.version === OWNER_METADATA_VERSION
  && typeof owner.sessionId === 'string'
  && owner.sessionId.length > 0
  && owner.sessionId.length <= 128
  && typeof owner.ownerId === 'string'
  && owner.ownerId.length > 0
  && owner.ownerId.length <= 128
  && Number.isSafeInteger(owner.pid)
  && owner.pid > 0
  && Number.isInteger(owner.verifierPort)
  && owner.verifierPort >= 1
  && owner.verifierPort <= 65535
  && typeof owner.verifierToken === 'string'
  && /^[a-f0-9]{64}$/.test(owner.verifierToken)
  && typeof owner.rootPath === 'string'
  && owner.rootPath.length > 0
  && owner.rootPath.length <= 8192
  && path.isAbsolute(owner.rootPath)
  && typeof owner.rootDev === 'string'
  && /^(0|[1-9][0-9]*)$/.test(owner.rootDev)
  && owner.rootDev.length <= 64
  && typeof owner.rootIno === 'string'
  && /^(0|[1-9][0-9]*)$/.test(owner.rootIno)
  && owner.rootIno.length <= 64
);

const ownerMatchesRoot = (owner, canonicalPath, identity) => Boolean(
  isOwnerMetadataShapeValid(owner)
  && sameCanonicalPath(owner.rootPath, canonicalPath)
  && owner.rootDev === identity.dev.toString()
  && owner.rootIno === identity.ino.toString()
);

const ownerMatchesRecord = (owner, record) => Boolean(
  record
  && owner.sessionId === SESSION_ID
  && owner.ownerId === record.ownerId
  && owner.verifierToken === SESSION_TOKEN
  && owner.rootPath === record.canonicalPath
  && owner.rootDev === record.identity.dev.toString()
  && owner.rootIno === record.identity.ino.toString()
);

const readBoundedFileHandle = async (handle) => {
  const buffer = Buffer.alloc(MAX_OWNER_METADATA_BYTES + 1);
  let totalBytesRead = 0;
  while (totalBytesRead < buffer.length) {
    const { bytesRead } = await handle.read(
      buffer,
      totalBytesRead,
      buffer.length - totalBytesRead,
      totalBytesRead
    );
    if (bytesRead === 0) break;
    totalBytesRead += bytesRead;
  }
  if (totalBytesRead > MAX_OWNER_METADATA_BYTES) {
    return { oversized: true };
  }
  return { contents: buffer.subarray(0, totalBytesRead).toString('utf8'), oversized: false };
};

const readOwnerMetadata = async (entryPath, expectedRootIdentity) => {
  const ownerPath = path.join(entryPath, OWNER_FILENAME);
  assertEntryIdentity(entryPath, expectedRootIdentity);

  let pathStats;
  try {
    pathStats = await fs.promises.lstat(ownerPath, { bigint: true });
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) {
      return { owner: null, state: 'absent' };
    }
    throw error;
  }
  const pathSnapshot = snapshotFromStats(pathStats);
  if (pathStats.isSymbolicLink() || !pathStats.isFile() || pathStats.size > BigInt(MAX_OWNER_METADATA_BYTES)) {
    return { owner: null, state: 'invalid', pathSnapshot };
  }

  const noFollow = fs.constants.O_NOFOLLOW || 0;
  const nonBlock = fs.constants.O_NONBLOCK || 0;
  const handle = await fs.promises.open(ownerPath, fs.constants.O_RDONLY | noFollow | nonBlock);
  let contents;
  try {
    const handleStatsBefore = await handle.stat({ bigint: true });
    const handleSnapshotBefore = snapshotFromStats(handleStatsBefore);
    if (!handleStatsBefore.isFile() || !sameFileSnapshot(pathSnapshot, handleSnapshotBefore)) {
      throw createIntegrityError('Transient owner metadata changed while opening it', ENTRY_CHANGED_ERROR_CODE);
    }
    assertEntryIdentity(entryPath, expectedRootIdentity);

    const readResult = await readBoundedFileHandle(handle);
    if (readResult.oversized) {
      return { owner: null, state: 'invalid', pathSnapshot };
    }
    contents = readResult.contents;

    const handleStatsAfter = await handle.stat({ bigint: true });
    if (!sameFileSnapshot(handleSnapshotBefore, snapshotFromStats(handleStatsAfter))) {
      throw createIntegrityError('Transient owner metadata changed while reading it', ENTRY_CHANGED_ERROR_CODE);
    }
  } finally {
    await handle.close();
  }

  const pathStatsAfter = fs.lstatSync(ownerPath, { bigint: true });
  if (!sameFileSnapshot(pathSnapshot, snapshotFromStats(pathStatsAfter))) {
    throw createIntegrityError('Transient owner metadata path changed while reading it', ENTRY_CHANGED_ERROR_CODE);
  }
  assertEntryIdentity(entryPath, expectedRootIdentity);

  try {
    return { owner: JSON.parse(contents), state: 'present', pathSnapshot };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return { owner: null, state: 'invalid', pathSnapshot };
  }
};

const isOwnerReadCurrent = (entryPath, ownerRead) => {
  const ownerPath = path.join(entryPath, OWNER_FILENAME);
  try {
    const currentStats = fs.lstatSync(ownerPath, { bigint: true });
    if (ownerRead.state === 'absent') return false;
    return sameFileSnapshot(ownerRead.pathSnapshot, snapshotFromStats(currentStats));
  } catch (error) {
    return ownerRead.state === 'absent' && ['ENOENT', 'ENOTDIR'].includes(error.code);
  }
};

const isTrackedRecordLive = (record) => {
  if (!record || sessionRoots.get(record.currentPath) !== record || !record.canonicalPath) return false;
  try {
    const current = readEntryIdentity(record.currentPath);
    const canonicalPath = fs.realpathSync.native(record.currentPath);
    return sameEntryIdentity(current, record.identity)
      && sameCanonicalPath(canonicalPath, record.canonicalPath);
  } catch (_) {
    return false;
  }
};

const isVerifierChallengeValid = (challenge) => Boolean(
  challenge
  && typeof challenge === 'object'
  && !Array.isArray(challenge)
  && challenge.sessionId === SESSION_ID
  && typeof challenge.ownerId === 'string'
  && typeof challenge.rootPath === 'string'
  && typeof challenge.rootDev === 'string'
  && typeof challenge.rootIno === 'string'
  && typeof challenge.nonce === 'string'
  && /^[a-f0-9]{64}$/.test(challenge.nonce)
);

const startSessionVerifier = () => {
  if (sessionVerifierAddress) return Promise.resolve(sessionVerifierAddress);
  if (sessionVerifierStartup) return sessionVerifierStartup;
  transientStorageStopping = false;

  const verifier = net.createServer((socket) => {
    verifierSockets.add(socket);
    socket.once('close', () => verifierSockets.delete(socket));
    let requestText = '';
    let handled = false;
    socket.setEncoding('utf8');
    socket.setTimeout(SESSION_VERIFICATION_TIMEOUT_MS, () => socket.destroy());
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      if (handled) return;
      requestText += chunk;
      if (Buffer.byteLength(requestText) > MAX_VERIFIER_REQUEST_BYTES) {
        handled = true;
        socket.destroy();
        return;
      }
      const newlineIndex = requestText.indexOf('\n');
      if (newlineIndex < 0) return;
      handled = true;
      if (newlineIndex !== requestText.length - 1) {
        socket.destroy();
        return;
      }

      const challengeText = requestText.slice(0, -1);
      let challenge;
      try {
        challenge = JSON.parse(challengeText);
      } catch (_) {
        socket.destroy();
        return;
      }
      if (!isVerifierChallengeValid(challenge)) {
        socket.destroy();
        return;
      }

      const record = sessionOwnerBindings.get(challenge.ownerId);
      if (!record
        || challenge.rootPath !== record.canonicalPath
        || challenge.rootDev !== record.identity.dev.toString()
        || challenge.rootIno !== record.identity.ino.toString()
        || !isTrackedRecordLive(record)) {
        socket.destroy();
        return;
      }
      socket.end(createHmac('sha256', SESSION_TOKEN).update(challengeText).digest('hex'));
    });
  });
  sessionVerifier = verifier;
  sessionVerifierStartup = new Promise((resolve, reject) => {
    const handleStartupError = (error) => {
      if (sessionVerifier === verifier) {
        sessionVerifier = null;
        sessionVerifierStartup = null;
      }
      reject(error);
    };
    verifier.once('error', handleStartupError);
    verifier.listen(0, '127.0.0.1', () => {
      verifier.removeListener('error', handleStartupError);
      verifier.on('error', (error) => console.error('Transient storage verifier failed:', error));
      verifier.unref();
      const address = verifier.address();
      if (!address || typeof address === 'string') {
        handleStartupError(new Error('Transient storage verifier did not acquire a TCP port'));
        return;
      }
      sessionVerifierAddress = address;
      resolve(address);
    });
  });
  return sessionVerifierStartup;
};

const createTransientDirectory = (prefix) => {
  if (!sessionVerifierAddress) {
    throw new Error('Transient storage has not been initialized');
  }
  const base = ensureTransientDirectoryBase();
  const baseIdentity = readBaseIdentity(base);
  const transientRoot = fs.mkdtempSync(path.join(base, prefix));
  let record;

  try {
    const rootSnapshot = readEntrySnapshot(transientRoot);
    if (!rootSnapshot.stats.isDirectory()) {
      throw new Error('New transient root is not a directory');
    }
    record = {
      canonicalPath: null,
      identity: rootSnapshot.identity,
      ownerId: randomUUID(),
      originalPath: transientRoot
    };
    registerTrackedRoot(transientRoot, record);

    const canonicalRoot = readCanonicalEntrySnapshot(transientRoot, record.identity).canonicalPath;
    if (!sameCanonicalPath(path.dirname(canonicalRoot), baseIdentity.realPath)) {
      throw new Error('New transient root resolves outside the transient storage base');
    }
    record.canonicalPath = canonicalRoot;
    registerOwnerBinding(record);

    fs.writeFileSync(
      path.join(transientRoot, OWNER_FILENAME),
      JSON.stringify({
        version: OWNER_METADATA_VERSION,
        sessionId: SESSION_ID,
        ownerId: record.ownerId,
        verifierPort: sessionVerifierAddress.port,
        verifierToken: SESSION_TOKEN,
        rootPath: record.canonicalPath,
        rootDev: record.identity.dev.toString(),
        rootIno: record.identity.ino.toString(),
        pid: process.pid
      }),
      { encoding: 'utf8', flag: 'wx', mode: 0o600 }
    );
    assertEntryIdentity(transientRoot, record.identity);
    return transientRoot;
  } catch (creationError) {
    if (record) {
      try {
        quarantineAndRemoveEntrySync(base, baseIdentity, transientRoot, record.identity, record);
      } catch (cleanupError) {
        throw new AggregateError(
          [creationError, cleanupError],
          'Failed to initialize and safely remove a transient root'
        );
      }
    }
    throw creationError;
  }
};

const isProcessAlive = (pid) => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
};

const verifySessionOwner = (owner) => {
  if (!isOwnerMetadataShapeValid(owner)) return Promise.resolve('stale');
  if (owner.pid === process.pid) {
    const record = sessionOwnerBindings.get(owner.ownerId);
    return Promise.resolve(owner.verifierPort === sessionVerifierAddress?.port
      && ownerMatchesRecord(owner, record)
      && isTrackedRecordLive(record) ? 'live' : 'stale');
  }
  if (!isProcessAlive(owner.pid)) return Promise.resolve('stale');

  return new Promise((resolve) => {
    const challenge = {
      sessionId: owner.sessionId,
      ownerId: owner.ownerId,
      rootPath: owner.rootPath,
      rootDev: owner.rootDev,
      rootIno: owner.rootIno,
      nonce: randomBytes(32).toString('hex')
    };
    const challengeText = JSON.stringify(challenge);
    const expectedResponse = createHmac('sha256', owner.verifierToken).update(challengeText).digest();
    let response = '';
    let settled = false;
    let timeout = null;
    const socket = net.createConnection({ host: '127.0.0.1', port: owner.verifierPort });
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.destroy();
      resolve(result);
    };
    timeout = setTimeout(() => finish('unknown'), SESSION_VERIFICATION_TIMEOUT_MS);
    timeout.unref?.();
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.end(`${challengeText}\n`));
    socket.on('data', (chunk) => {
      response += chunk;
      if (response.length > 64) finish('stale');
    });
    socket.on('end', () => {
      if (!/^[a-f0-9]{64}$/.test(response)) return finish('stale');
      const actualResponse = Buffer.from(response, 'hex');
      finish(timingSafeEqual(actualResponse, expectedResponse) ? 'live' : 'stale');
    });
    socket.on('error', (error) => finish(error.code === 'ECONNREFUSED' ? 'stale' : 'unknown'));
    socket.on('close', () => finish('unknown'));
  });
};

const entryAgeIsWithinGrace = (stats) => {
  const newestTimestamp = stats.birthtimeMs > stats.ctimeMs ? stats.birthtimeMs : stats.ctimeMs;
  const age = BigInt(Math.trunc(Date.now())) - newestTimestamp;
  return age < BigInt(OWNER_CREATION_GRACE_MS);
};

const scheduleDeferredCleanup = () => {
  if (deferredCleanupTimer || transientStorageStopping) return;
  deferredCleanupTimer = setTimeout(() => {
    deferredCleanupTimer = null;
    cleanupStaleTransientStorage().catch((error) => {
      console.error('Deferred transient storage cleanup failed:', error);
    });
  }, OWNER_CREATION_GRACE_MS);
  deferredCleanupTimer.unref?.();
};

const reportEntryFailure = (failures, entryPath, phase, error) => {
  const failure = {
    entryPath,
    phase,
    quarantinePath: error?.quarantinePath || null,
    error
  };
  failures.push(failure);
  console.warn(`Failed to ${phase} transient storage entry ${entryPath}:`, error);
};

const runStaleTransientStorageCleanup = async () => {
  const base = ensureTransientDirectoryBase();
  const baseIdentity = readBaseIdentity(base);
  await startSessionVerifier();
  assertBaseIdentity(base, baseIdentity);
  const entries = await fs.promises.readdir(base, { withFileTypes: true });
  const ownerChecks = new Map();
  const failures = [];

  for (const entry of entries) {
    const entryPath = path.join(base, entry.name);
    let initialSnapshot;
    try {
      assertBaseIdentity(base, baseIdentity);
      const stats = await fs.promises.lstat(entryPath, { bigint: true });
      initialSnapshot = { stats, identity: identityFromStats(stats) };
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      if (isBaseIntegrityError(error)) throw error;
      reportEntryFailure(failures, entryPath, 'inspect', error);
      scheduleDeferredCleanup();
      continue;
    }

    let canonicalPath;
    let ownerRead = { owner: null, state: 'absent' };
    let ownerReadUncertain = false;
    if (initialSnapshot.stats.isDirectory()) {
      try {
        canonicalPath = readCanonicalEntrySnapshot(entryPath, initialSnapshot.identity).canonicalPath;
        ownerRead = await readOwnerMetadata(entryPath, initialSnapshot.identity);
      } catch (error) {
        if (error.code === 'ENOENT') {
          completeTrackedRemoval(sessionRoots.get(entryPath), entryPath);
          continue;
        }
        if (isBaseIntegrityError(error)) throw error;
        if (error.code === ENTRY_CHANGED_ERROR_CODE) {
          scheduleDeferredCleanup();
          continue;
        }
        ownerReadUncertain = true;
      }
    }

    const owner = ownerRead.owner;
    const ownerIsBound = canonicalPath
      && ownerMatchesRoot(owner, canonicalPath, initialSnapshot.identity);
    const ownerKey = ownerIsBound
      ? JSON.stringify([
          owner.pid,
          owner.sessionId,
          owner.ownerId,
          owner.verifierPort,
          owner.verifierToken,
          owner.rootPath,
          owner.rootDev,
          owner.rootIno
        ])
      : null;
    if (ownerKey && !ownerChecks.has(ownerKey)) {
      ownerChecks.set(ownerKey, verifySessionOwner(owner));
    }
    const ownerStatus = ownerReadUncertain
      ? 'unknown'
      : (ownerKey ? await ownerChecks.get(ownerKey) : 'stale');

    let latestSnapshot;
    try {
      assertBaseIdentity(base, baseIdentity);
      latestSnapshot = readEntrySnapshot(entryPath);
      if (!sameEntryIdentity(latestSnapshot.identity, initialSnapshot.identity)) {
        scheduleDeferredCleanup();
        continue;
      }
      if (initialSnapshot.stats.isDirectory()) {
        const canonicalRecheck = readCanonicalEntrySnapshot(entryPath, initialSnapshot.identity);
        if (!sameCanonicalPath(canonicalRecheck.canonicalPath, canonicalPath)
          || (!ownerReadUncertain && !isOwnerReadCurrent(entryPath, ownerRead))) {
          scheduleDeferredCleanup();
          continue;
        }
        latestSnapshot = readEntrySnapshot(entryPath);
        if (!sameEntryIdentity(latestSnapshot.identity, initialSnapshot.identity)) {
          scheduleDeferredCleanup();
          continue;
        }
      }
    } catch (error) {
      if (error.code === 'ENOENT') {
        completeTrackedRemoval(sessionRoots.get(entryPath), entryPath);
        continue;
      }
      if (isBaseIntegrityError(error)) throw error;
      if (error.code === ENTRY_CHANGED_ERROR_CODE) {
        scheduleDeferredCleanup();
        continue;
      }
      reportEntryFailure(failures, entryPath, 'recheck', error);
      scheduleDeferredCleanup();
      continue;
    }

    const mayStillBeWritingOwner = !owner && entryAgeIsWithinGrace(latestSnapshot.stats);
    const shouldRecheckOwner = mayStillBeWritingOwner
      || ownerStatus === 'unknown'
      || (ownerStatus === 'live' && owner?.pid !== process.pid);
    if (shouldRecheckOwner) scheduleDeferredCleanup();

    if (ownerStatus === 'stale' && !mayStillBeWritingOwner) {
      try {
        await quarantineAndRemoveEntry(
          base,
          baseIdentity,
          entryPath,
          latestSnapshot.identity,
          { trackedRecord: sessionRoots.get(entryPath) }
        );
      } catch (error) {
        if (isBaseIntegrityError(error)) throw error;
        reportEntryFailure(failures, entryPath, 'clean up', error);
        scheduleDeferredCleanup();
      }
    }
  }
  return { failures };
};

function cleanupStaleTransientStorage() {
  if (staleCleanupPromise) return staleCleanupPromise;
  const cleanup = runStaleTransientStorageCleanup();
  staleCleanupPromise = cleanup;
  cleanup.then(
    () => {
      if (staleCleanupPromise === cleanup) staleCleanupPromise = null;
    },
    () => {
      if (staleCleanupPromise === cleanup) staleCleanupPromise = null;
    }
  );
  return cleanup;
}

const stopTransientStorageVerifier = async () => {
  transientStorageStopping = true;
  if (deferredCleanupTimer) {
    clearTimeout(deferredCleanupTimer);
    deferredCleanupTimer = null;
  }
  if (staleCleanupPromise) await staleCleanupPromise.catch(() => {});
  if (deferredCleanupTimer) {
    clearTimeout(deferredCleanupTimer);
    deferredCleanupTimer = null;
  }

  const verifier = sessionVerifier;
  sessionVerifier = null;
  sessionVerifierAddress = null;
  sessionVerifierStartup = null;
  for (const socket of verifierSockets) socket.destroy();
  verifierSockets.clear();
  if (verifier) {
    await new Promise((resolve) => {
      try {
        verifier.close(() => resolve());
      } catch (_) {
        resolve();
      }
    });
  }
  transientStorageStopping = false;
};

const assertTrackedRootIsInsideBase = (base, transientRoot) => {
  const relativePath = path.relative(base, transientRoot);
  if (!relativePath
    || relativePath.startsWith('..')
    || path.isAbsolute(relativePath)
    || relativePath.includes(path.sep)) {
    throw new Error('Tracked transient root is outside the storage base');
  }
};

const cleanupCurrentSessionTransientStorage = async () => {
  if (sessionRoots.size === 0) return;
  const base = ensureTransientDirectoryBase();
  const baseIdentity = readBaseIdentity(base);
  const errors = [];
  for (const [transientRoot, record] of [...sessionRoots]) {
    if (sessionRoots.get(transientRoot) !== record) continue;
    try {
      assertTrackedRootIsInsideBase(base, transientRoot);
      await quarantineAndRemoveEntry(base, baseIdentity, transientRoot, record.identity, {
        restoreOnFailure: true,
        trackedRecord: record
      });
    } catch (error) {
      if (error.code === 'ENOENT') {
        completeTrackedRemoval(record, transientRoot);
      } else {
        errors.push(error);
      }
    }
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, 'Failed to remove current transient storage roots');
  }
};

const removeTransientDirectory = async (transientRoot) => {
  let targetPath = transientRoot;
  let record = sessionRoots.get(targetPath);
  if (!record) {
    record = [...sessionRoots.values()].find((candidate) => candidate.originalPath === transientRoot);
    if (record) targetPath = record.currentPath;
  }
  if (!record) {
    try {
      fs.lstatSync(transientRoot);
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    throw new Error('Transient root is not owned by the current app session');
  }
  const base = ensureTransientDirectoryBase();
  assertTrackedRootIsInsideBase(base, targetPath);
  await quarantineAndRemoveEntry(base, readBaseIdentity(base), targetPath, record.identity, {
    restoreOnFailure: true,
    trackedRecord: record
  });
};

module.exports = {
  cleanupStaleTransientStorage,
  cleanupCurrentSessionTransientStorage,
  createTransientDirectory,
  getTransientDirectoryBase,
  removeTransientDirectory,
  stopTransientStorageVerifier
};
