const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { syncDirectorySync } = require('../utils/directory-sync');

const MAX_TRANSACTION_ENTRIES = 10000;
const MAX_TRANSACTION_BYTES = 256 * 1024 * 1024;

const normalizeForComparison = (pathname) => {
  const normalized = path.normalize(path.resolve(pathname));
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
};

const samePath = (left, right) => normalizeForComparison(left) === normalizeForComparison(right);

const isStrictlyInside = (rootPath, candidatePath) => {
  const relative = path.relative(path.resolve(rootPath), path.resolve(candidatePath));
  return Boolean(relative)
    && relative !== '..'
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative);
};

const pathExists = (pathname) => {
  try {
    fs.lstatSync(pathname);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
};

const entryType = (stats) => {
  if (stats.isFile()) return 'file';
  if (stats.isDirectory()) return 'directory';
  return 'other';
};

const identityFromStats = (stats) => ({
  birthtimeNs: stats.birthtimeNs,
  dev: stats.dev,
  ino: stats.ino,
  mtimeNs: stats.mtimeNs,
  mode: stats.mode,
  size: stats.size,
  type: entryType(stats)
});

const hasUsableFileId = (identity) => identity.dev > 0n && identity.ino > 0n;

const sameIdentity = (left, right) => {
  if (!left || !right || left.type !== right.type) return false;
  const sameFileId = hasUsableFileId(left) && hasUsableFileId(right)
    ? left.dev === right.dev && left.ino === right.ino
    : left.birthtimeNs === right.birthtimeNs && left.mode === right.mode;
  if (!sameFileId) return false;
  return left.type !== 'file'
    || (left.mode === right.mode && left.mtimeNs === right.mtimeNs && left.size === right.size);
};

const unsafePathError = (message) => {
  const error = new Error(message);
  error.code = 'UNSAFE_FILE_PATH';
  return error;
};

const readEntry = (pathname, expectedType = null) => {
  const stats = fs.lstatSync(pathname, { bigint: true });
  if (stats.isSymbolicLink()) {
    throw unsafePathError(`Symbolic links or junctions are not allowed: ${pathname}`);
  }
  const identity = identityFromStats(stats);
  if (expectedType && identity.type !== expectedType) {
    throw unsafePathError(`Expected ${pathname} to be a ${expectedType}`);
  }
  if (identity.type === 'other') {
    throw unsafePathError(`Unsupported filesystem entry: ${pathname}`);
  }
  return { identity, stats };
};

const assertEntry = (pathname, expectedIdentity, expectedType = expectedIdentity.type) => {
  const current = readEntry(pathname, expectedType);
  if (!sameIdentity(current.identity, expectedIdentity)) {
    throw unsafePathError(`Path changed after it was authorized: ${pathname}`);
  }
  return current;
};

const pinDirectory = (pathname) => {
  const logicalPath = path.resolve(pathname);
  const { identity } = readEntry(logicalPath, 'directory');
  const realPath = fs.realpathSync.native(logicalPath);
  return { identity, logicalPath, realPath };
};

const assertPinnedDirectory = (directory) => {
  assertEntry(directory.logicalPath, directory.identity, 'directory');
  const realPath = fs.realpathSync.native(directory.logicalPath);
  if (!samePath(realPath, directory.realPath)) {
    throw unsafePathError(`Directory changed after it was authorized: ${directory.logicalPath}`);
  }
};

const inspectContainedPath = (root, candidatePath, { expectedLeafType = 'file', allowMissing = false } = {}) => {
  const targetPath = path.resolve(candidatePath);
  if (!isStrictlyInside(root.logicalPath, targetPath)) {
    throw unsafePathError(`Path must be inside ${root.logicalPath}: ${candidatePath}`);
  }

  assertPinnedDirectory(root);
  const segments = path.relative(root.logicalPath, targetPath).split(path.sep);
  const entries = [];
  let currentPath = root.logicalPath;
  for (let index = 0; index < segments.length; index += 1) {
    currentPath = path.join(currentPath, segments[index]);
    const isLeaf = index === segments.length - 1;
    let entry;
    try {
      entry = readEntry(currentPath, isLeaf ? expectedLeafType : 'directory');
    } catch (error) {
      if (allowMissing && error.code === 'ENOENT') {
        return { entries, exists: false, targetPath };
      }
      throw error;
    }

    const realPath = fs.realpathSync.native(currentPath);
    if (!isStrictlyInside(root.realPath, realPath)) {
      throw unsafePathError(`Path resolves outside ${root.logicalPath}: ${candidatePath}`);
    }
    entries.push({
      identity: entry.identity,
      logicalPath: currentPath,
      realPath
    });
  }

  return {
    entries,
    exists: true,
    targetPath,
    target: entries[entries.length - 1]
  };
};

const readFileDescriptorBounded = (descriptor, pathname, maxBytes) => {
  const initialStats = fs.fstatSync(descriptor, { bigint: true });
  const initialIdentity = identityFromStats(initialStats);
  if (initialIdentity.type !== 'file') {
    throw unsafePathError(`Expected ${pathname} to be a regular file`);
  }
  if (initialStats.size > BigInt(maxBytes)) {
    const error = new Error(`OpenAPI spec exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MB limit`);
    error.code = 'SPEC_TOO_LARGE';
    throw error;
  }

  const size = Number(initialStats.size);
  const content = Buffer.alloc(size);
  let position = 0;
  while (position < size) {
    const bytesRead = fs.readSync(descriptor, content, position, size - position, position);
    if (bytesRead <= 0) throw unsafePathError(`File changed while it was being read: ${pathname}`);
    position += bytesRead;
  }
  if (fs.readSync(descriptor, Buffer.allocUnsafe(1), 0, 1, size) !== 0) {
    throw unsafePathError(`File changed while it was being read: ${pathname}`);
  }
  if (!sameIdentity(initialIdentity, identityFromStats(fs.fstatSync(descriptor, { bigint: true })))) {
    throw unsafePathError(`File changed while it was being read: ${pathname}`);
  }
  return { content, identity: initialIdentity };
};

const readFileSyncBounded = (pathname, maxBytes, encoding = 'utf8') => {
  const resolvedPath = path.resolve(pathname);
  const descriptor = fs.openSync(
    resolvedPath,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0)
  );
  try {
    const { content, identity } = readFileDescriptorBounded(descriptor, resolvedPath, maxBytes);
    const pathEntry = readEntry(resolvedPath, 'file');
    if (!sameIdentity(identity, pathEntry.identity)) {
      throw unsafePathError(`File changed while it was being read: ${resolvedPath}`);
    }
    return encoding ? content.toString(encoding) : content;
  } finally {
    fs.closeSync(descriptor);
  }
};

const readContainedFileSyncBounded = (rootPath, pathname, maxBytes, encoding = 'utf8') => {
  const root = pinDirectory(rootPath);
  const inspected = inspectContainedPath(root, pathname);
  const descriptor = fs.openSync(
    inspected.targetPath,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0)
  );
  try {
    const { content, identity } = readFileDescriptorBounded(descriptor, inspected.targetPath, maxBytes);
    assertPinnedDirectory(root);
    for (const entry of inspected.entries) {
      assertEntry(entry.logicalPath, entry.identity, entry.identity.type);
      if (!samePath(fs.realpathSync.native(entry.logicalPath), entry.realPath)) {
        throw unsafePathError(`Path changed while it was being read: ${entry.logicalPath}`);
      }
    }
    if (!sameIdentity(identity, inspected.target.identity)) {
      throw unsafePathError(`File changed while it was being read: ${inspected.targetPath}`);
    }
    return encoding ? content.toString(encoding) : content;
  } finally {
    fs.closeSync(descriptor);
  }
};

const writeDescriptor = (descriptor, content) => {
  let position = 0;
  while (position < content.length) {
    const written = fs.writeSync(descriptor, content, position, content.length - position, position);
    if (written <= 0) throw new Error('File write made no progress');
    position += written;
  }
  fs.ftruncateSync(descriptor, content.length);
  fs.fsyncSync(descriptor);
};

const createAtomicFileTransaction = ({ roots, assertCurrent }) => {
  if (!Array.isArray(roots) || roots.length === 0) throw new Error('Transaction roots are required');
  if (typeof assertCurrent !== 'function') throw new Error('Transaction authority check is required');

  const configuredRoots = roots.map((root) => ({
    allowCreate: Boolean(root.allowCreate),
    directoryMode: root.directoryMode || 0o777,
    logicalPath: path.resolve(root.path),
    stagingParent: path.resolve(root.stagingParent || root.path)
  }));
  const operations = new Map();
  let totalBytes = 0;
  let completed = false;

  const classifyTarget = (pathname) => {
    if (typeof pathname !== 'string' || pathname.length === 0) {
      throw unsafePathError('Transaction target path is required');
    }
    const targetPath = path.resolve(pathname);
    const matchingRoots = configuredRoots
      .filter((root) => isStrictlyInside(root.logicalPath, targetPath))
      .sort((left, right) => right.logicalPath.length - left.logicalPath.length);
    if (matchingRoots.length === 0) {
      throw unsafePathError(`Transaction target is outside its authorized roots: ${pathname}`);
    }
    return { root: matchingRoots[0], targetPath };
  };

  const setOperation = (pathname, operation) => {
    if (completed) throw new Error('File transaction is already complete');
    const { root, targetPath } = classifyTarget(pathname);
    const key = normalizeForComparison(targetPath);
    const prior = operations.get(key);
    if (prior?.content) totalBytes -= prior.content.length;
    if (operation.content) totalBytes += operation.content.length;
    if (!prior && operations.size >= MAX_TRANSACTION_ENTRIES) {
      throw new Error(`File transaction exceeds the ${MAX_TRANSACTION_ENTRIES}-entry limit`);
    }
    if (totalBytes > MAX_TRANSACTION_BYTES) {
      throw new Error(`File transaction exceeds the ${Math.floor(MAX_TRANSACTION_BYTES / (1024 * 1024))} MB limit`);
    }
    operations.set(key, { ...operation, root, targetPath });
  };

  const stageWrite = (pathname, content) => {
    const buffer = Buffer.isBuffer(content) ? Buffer.from(content) : Buffer.from(String(content), 'utf8');
    setOperation(pathname, { content: buffer, type: 'write' });
  };

  const stageDelete = (pathname) => setOperation(pathname, { type: 'delete' });

  const commit = () => {
    if (completed) throw new Error('File transaction is already complete');
    const pending = [...operations.values()];
    const rootStates = new Map();
    const published = [];
    const createdDirectories = [];
    const stageEntries = [];
    let failure;

    const getRootState = (root) => {
      const key = normalizeForComparison(root.logicalPath);
      if (rootStates.has(key)) return rootStates.get(key);

      const stagingParent = pinDirectory(root.stagingParent);
      let pinnedRoot = null;
      if (pathExists(root.logicalPath)) {
        pinnedRoot = pinDirectory(root.logicalPath);
        if (!samePath(root.logicalPath, root.stagingParent)
          && !isStrictlyInside(stagingParent.realPath, pinnedRoot.realPath)) {
          throw unsafePathError(`Transaction root resolves outside its staging parent: ${root.logicalPath}`);
        }
      } else {
        if (!root.allowCreate || !isStrictlyInside(stagingParent.logicalPath, root.logicalPath)) {
          throw unsafePathError(`Transaction root does not exist: ${root.logicalPath}`);
        }
        const relative = path.relative(stagingParent.logicalPath, root.logicalPath);
        if (relative.split(path.sep).length !== 1) {
          throw unsafePathError(`Missing transaction root must be a direct child: ${root.logicalPath}`);
        }
      }

      const stagePath = path.join(
        stagingParent.logicalPath,
        `.bruno-openapi-tx-${crypto.randomUUID()}`
      );
      assertCurrent();
      assertPinnedDirectory(stagingParent);
      fs.mkdirSync(stagePath, { mode: 0o700 });
      const stageDirectory = pinDirectory(stagePath);
      syncDirectorySync(stagingParent.logicalPath);
      const state = { config: root, pinnedRoot, stageDirectory, stagingParent };
      rootStates.set(key, state);
      return state;
    };

    const assertRootState = (state) => {
      assertPinnedDirectory(state.stagingParent);
      assertPinnedDirectory(state.stageDirectory);
      if (state.pinnedRoot) assertPinnedDirectory(state.pinnedRoot);
    };

    const removeKnownEntry = (entry) => {
      if (!entry || !pathExists(entry.logicalPath)) return;
      assertEntry(entry.logicalPath, entry.identity, 'file');
      fs.unlinkSync(entry.logicalPath);
    };

    const cleanupStages = () => {
      const errors = [];
      for (const entry of stageEntries) {
        try {
          removeKnownEntry(entry);
        } catch (error) {
          errors.push(error);
        }
      }
      for (const state of [...rootStates.values()].reverse()) {
        try {
          assertPinnedDirectory(state.stageDirectory);
          const names = fs.readdirSync(state.stageDirectory.logicalPath);
          if (names.length > 0) {
            throw unsafePathError(`Transaction staging directory contains unexpected entries: ${state.stageDirectory.logicalPath}`);
          }
          fs.rmdirSync(state.stageDirectory.logicalPath);
          syncDirectorySync(state.stagingParent.logicalPath);
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) throw new AggregateError(errors, 'File transaction staging cleanup failed');
    };

    const inspectOperation = (operation, index) => {
      const state = getRootState(operation.root);
      assertRootState(state);
      const inspected = state.pinnedRoot
        ? inspectContainedPath(state.pinnedRoot, operation.targetPath, { allowMissing: true })
        : { entries: [], exists: false, targetPath: operation.targetPath };
      const record = {
        ...operation,
        before: inspected.exists ? inspected.target : null,
        beforeEntries: inspected.entries,
        index,
        rootState: state
      };

      if (operation.type === 'write') {
        const stagePath = path.join(state.stageDirectory.logicalPath, `write-${index}`);
        const descriptor = fs.openSync(
          stagePath,
          fs.constants.O_WRONLY
          | fs.constants.O_CREAT
          | fs.constants.O_EXCL
          | (fs.constants.O_NOFOLLOW || 0),
          record.before ? Number(record.before.identity.mode & 0o777n) : 0o600
        );
        try {
          writeDescriptor(descriptor, operation.content);
        } finally {
          fs.closeSync(descriptor);
        }
        const stageIdentity = readEntry(stagePath, 'file').identity;
        record.stage = { identity: stageIdentity, logicalPath: stagePath };
        stageEntries.push(record.stage);
      }
      return record;
    };

    const createDirectory = (state, directoryPath) => {
      assertCurrent();
      assertPinnedDirectory(state.stagingParent);
      if (state.pinnedRoot) assertPinnedDirectory(state.pinnedRoot);
      fs.mkdirSync(directoryPath, { mode: state.config.directoryMode });
      const pinned = pinDirectory(directoryPath);
      createdDirectories.push(pinned);
      syncDirectorySync(path.dirname(directoryPath));
      assertCurrent();
      return pinned;
    };

    const ensureTargetParent = (record) => {
      const state = record.rootState;
      assertRootState(state);
      if (!state.pinnedRoot) {
        if (pathExists(state.config.logicalPath)) {
          throw unsafePathError(`Transaction root appeared after authorization: ${state.config.logicalPath}`);
        }
        state.pinnedRoot = createDirectory(state, state.config.logicalPath);
      }

      const parentPath = path.dirname(record.targetPath);
      const relative = path.relative(state.pinnedRoot.logicalPath, parentPath);
      let currentPath = state.pinnedRoot.logicalPath;
      for (const segment of relative ? relative.split(path.sep) : []) {
        currentPath = path.join(currentPath, segment);
        if (!pathExists(currentPath)) {
          createDirectory(state, currentPath);
        } else {
          const pinned = pinDirectory(currentPath);
          if (!isStrictlyInside(state.pinnedRoot.realPath, pinned.realPath)) {
            throw unsafePathError(`Target directory resolves outside its transaction root: ${currentPath}`);
          }
        }
      }
      assertPinnedDirectory(state.pinnedRoot);
    };

    const assertBeforeState = (record) => {
      for (const entry of record.beforeEntries) {
        assertEntry(entry.logicalPath, entry.identity, entry.identity.type);
        if (!samePath(fs.realpathSync.native(entry.logicalPath), entry.realPath)) {
          throw unsafePathError(`Transaction target changed after authorization: ${entry.logicalPath}`);
        }
      }
      if (!record.before && pathExists(record.targetPath)) {
        throw unsafePathError(`Transaction target appeared after authorization: ${record.targetPath}`);
      }
    };

    const publish = (record) => {
      assertCurrent();
      if (record.type === 'delete' && !record.before) return;
      ensureTargetParent(record);
      assertCurrent();
      assertBeforeState(record);
      const parentPath = path.dirname(record.targetPath);

      if (record.type === 'delete') {
        const backupPath = path.join(record.rootState.stageDirectory.logicalPath, `backup-${record.index}`);
        assertCurrent();
        fs.renameSync(record.targetPath, backupPath);
        record.backup = { identity: record.before.identity, logicalPath: backupPath };
        stageEntries.push(record.backup);
        record.published = true;
        published.push(record);
        assertEntry(backupPath, record.before.identity, 'file');
      } else {
        if (record.before) {
          const backupPath = path.join(record.rootState.stageDirectory.logicalPath, `backup-${record.index}`);
          fs.linkSync(record.targetPath, backupPath);
          record.backup = { identity: record.before.identity, logicalPath: backupPath };
          stageEntries.push(record.backup);
          assertEntry(backupPath, record.before.identity, 'file');
        }
        assertCurrent();
        fs.renameSync(record.stage.logicalPath, record.targetPath);
        stageEntries.splice(stageEntries.indexOf(record.stage), 1);
        record.publishedIdentity = record.stage.identity;
        record.published = true;
        published.push(record);
        assertEntry(record.targetPath, record.publishedIdentity, 'file');
      }

      syncDirectorySync(parentPath);
      assertCurrent();
    };

    const rollback = () => {
      const errors = [];
      for (const record of [...published].reverse()) {
        try {
          assertPinnedDirectory(record.rootState.pinnedRoot);
          if (record.type === 'delete') {
            assertEntry(record.backup.logicalPath, record.before.identity, 'file');
            if (pathExists(record.targetPath)) {
              throw unsafePathError(`Deleted target was recreated during rollback: ${record.targetPath}`);
            }
            fs.renameSync(record.backup.logicalPath, record.targetPath);
            stageEntries.splice(stageEntries.indexOf(record.backup), 1);
            assertEntry(record.targetPath, record.before.identity, 'file');
          } else if (record.before) {
            assertEntry(record.targetPath, record.publishedIdentity, 'file');
            assertEntry(record.backup.logicalPath, record.before.identity, 'file');
            fs.renameSync(record.backup.logicalPath, record.targetPath);
            stageEntries.splice(stageEntries.indexOf(record.backup), 1);
            assertEntry(record.targetPath, record.before.identity, 'file');
          } else {
            assertEntry(record.targetPath, record.publishedIdentity, 'file');
            fs.unlinkSync(record.targetPath);
          }
          syncDirectorySync(path.dirname(record.targetPath));
        } catch (error) {
          errors.push(error);
        }
      }

      for (const directory of [...createdDirectories].reverse()) {
        try {
          if (!pathExists(directory.logicalPath)) continue;
          assertPinnedDirectory(directory);
          fs.rmdirSync(directory.logicalPath);
          syncDirectorySync(path.dirname(directory.logicalPath));
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) throw new AggregateError(errors, 'File transaction rollback was incomplete');
    };

    try {
      assertCurrent();
      const records = pending.map(inspectOperation);
      for (const state of rootStates.values()) {
        assertRootState(state);
        syncDirectorySync(state.stageDirectory.logicalPath);
      }
      assertCurrent();
      for (const record of records) publish(record);
      assertCurrent();
    } catch (error) {
      failure = error;
      let rollbackIncomplete = false;
      try {
        rollback();
      } catch (rollbackError) {
        rollbackIncomplete = true;
        failure = new AggregateError([error, rollbackError], 'File transaction failed and rollback was incomplete');
      }
      if (rollbackIncomplete) {
        completed = true;
        throw failure;
      }
    }

    try {
      cleanupStages();
    } catch (cleanupError) {
      if (failure) {
        failure = new AggregateError([failure, cleanupError], 'File transaction failed and staging cleanup was incomplete');
      } else {
        console.error('[atomic-file-transaction] Commit succeeded but staging cleanup failed:', cleanupError);
      }
    }
    completed = true;
    if (failure) throw failure;
  };

  const abort = () => {
    completed = true;
    operations.clear();
    totalBytes = 0;
  };

  return { abort, commit, stageDelete, stageWrite };
};

module.exports = {
  createAtomicFileTransaction,
  isStrictlyInside,
  readContainedFileSyncBounded,
  readFileSyncBounded
};
