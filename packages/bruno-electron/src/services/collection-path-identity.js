const fs = require('node:fs');
const path = require('node:path');
const { assertCollectionSession } = require('./collection-session-registry');

const MAX_COLLECTION_FILE_BYTES = 100 * 1024 * 1024;
const FILE_READ_CHUNK_BYTES = 64 * 1024;

const normalizeAbsolutePath = (pathname) => path.normalize(path.resolve(pathname));

const normalizeForComparison = (pathname) => {
  const normalized = normalizeAbsolutePath(pathname);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
};

const samePath = (left, right) => normalizeForComparison(left) === normalizeForComparison(right);

const entryType = (stats) => {
  if (stats.isFile()) return 'file';
  if (stats.isDirectory()) return 'directory';
  if (stats.isSymbolicLink()) return 'symlink';
  return 'other';
};

const identityFromStats = (stats) => {
  if (typeof stats.dev !== 'bigint' || typeof stats.ino !== 'bigint') {
    throw new Error('Filesystem identity must use bigint values');
  }
  return {
    dev: stats.dev,
    ino: stats.ino,
    type: entryType(stats),
    size: stats.size,
    mtimeNs: stats.mtimeNs ?? BigInt(Math.trunc(Number(stats.mtimeMs) * 1e6)),
    ctimeNs: stats.ctimeNs
      ?? (stats.ctimeMs === undefined ? null : BigInt(Math.trunc(Number(stats.ctimeMs) * 1e6)))
  };
};

const sameEntryIdentity = (left, right) => Boolean(
  left
  && right
  && left.dev === right.dev
  && left.ino === right.ino
  && left.type === right.type
);

const sameFileIdentity = (left, right) => Boolean(
  sameEntryIdentity(left, right)
  && left.size === right.size
  && left.mtimeNs === right.mtimeNs
  && left.ctimeNs === right.ctimeNs
);

const lstatOrNull = async (pathname) => {
  try {
    return await fs.promises.lstat(pathname, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
};

const assertExpectedType = (pathname, identity, expectedType) => {
  if (identity.type === 'symlink') {
    throw new Error(`Symbolic links or junctions are not allowed: ${pathname}`);
  }
  if (identity.type !== expectedType) {
    throw new Error(`Expected ${pathname} to be a ${expectedType}`);
  }
};

const isPathInside = (rootPath, candidatePath) => {
  const relative = path.relative(rootPath, candidatePath);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
};

const pinCollectionRoot = async (collectionPathname) => {
  if (typeof collectionPathname !== 'string' || collectionPathname.length === 0) {
    throw new Error('Collection path is required');
  }
  const logicalPath = normalizeAbsolutePath(collectionPathname);
  const identity = identityFromStats(await fs.promises.lstat(logicalPath, { bigint: true }));
  assertExpectedType(logicalPath, identity, 'directory');
  const realPath = path.normalize(await fs.promises.realpath(logicalPath));
  const realIdentity = identityFromStats(await fs.promises.stat(realPath, { bigint: true }));
  if (!sameEntryIdentity(identity, realIdentity) || realIdentity.type !== 'directory') {
    throw new Error('Collection root changed while it was being authorized');
  }
  return Object.freeze({ logicalPath, realPath, identity });
};

const assertPinnedCollectionRoot = async (
  root,
  collectionUid = null,
  allowedStates = ['authorized', 'mounting', 'mounted']
) => {
  if (collectionUid) assertCollectionSession(root.logicalPath, collectionUid, allowedStates);
  const identity = identityFromStats(await fs.promises.lstat(root.logicalPath, { bigint: true }));
  assertExpectedType(root.logicalPath, identity, 'directory');
  if (!sameEntryIdentity(identity, root.identity)) {
    throw new Error('Collection root changed after it was authorized');
  }
  const realPath = path.normalize(await fs.promises.realpath(root.logicalPath));
  if (!samePath(realPath, root.realPath)) {
    throw new Error('Collection root changed after it was authorized');
  }
  const realIdentity = identityFromStats(await fs.promises.stat(realPath, { bigint: true }));
  if (realIdentity.type !== 'directory' || !sameEntryIdentity(realIdentity, root.identity)) {
    throw new Error('Collection root changed after it was authorized');
  }
};

const assertDirectoryComponents = async (root, directoryPathname) => {
  const relative = path.relative(root.logicalPath, directoryPathname);
  let currentPath = root.logicalPath;
  for (const segment of relative ? relative.split(path.sep) : []) {
    currentPath = path.join(currentPath, segment);
    const identity = identityFromStats(await fs.promises.lstat(currentPath, { bigint: true }));
    assertExpectedType(currentPath, identity, 'directory');
  }
};

const pinEntry = async (root, entryPathname, expectedType = null) => {
  const logicalPath = normalizeAbsolutePath(entryPathname);
  if (!isPathInside(root.logicalPath, logicalPath) || samePath(root.logicalPath, logicalPath)) {
    throw new Error(`Path is outside its pinned root: ${entryPathname}`);
  }
  await assertPinnedCollectionRoot(root);
  await assertDirectoryComponents(root, path.dirname(logicalPath));

  const identity = identityFromStats(await fs.promises.lstat(logicalPath, { bigint: true }));
  if (identity.type === 'symlink') {
    throw new Error(`Symbolic links or junctions are not allowed: ${logicalPath}`);
  }
  if (expectedType) assertExpectedType(logicalPath, identity, expectedType);

  const realPath = path.normalize(await fs.promises.realpath(logicalPath));
  if (!isPathInside(root.realPath, realPath) || samePath(root.realPath, realPath)) {
    throw new Error(`Path resolves outside its pinned root: ${logicalPath}`);
  }
  const realIdentity = identityFromStats(await fs.promises.stat(realPath, { bigint: true }));
  if (!sameEntryIdentity(identity, realIdentity)) {
    throw new Error(`Path changed while it was being authorized: ${logicalPath}`);
  }
  return Object.freeze({ logicalPath, realPath, identity });
};

const pinNewEntry = async (root, entryPathname) => {
  const logicalPath = normalizeAbsolutePath(entryPathname);
  if (!isPathInside(root.logicalPath, logicalPath) || samePath(root.logicalPath, logicalPath)) {
    throw new Error(`Path is outside its pinned root: ${entryPathname}`);
  }
  await assertPinnedCollectionRoot(root);
  const parentPath = path.dirname(logicalPath);
  await assertDirectoryComponents(root, parentPath);
  const parentIdentity = identityFromStats(await fs.promises.lstat(parentPath, { bigint: true }));
  assertExpectedType(parentPath, parentIdentity, 'directory');
  const realParentPath = path.normalize(await fs.promises.realpath(parentPath));
  if (!isPathInside(root.realPath, realParentPath)) {
    throw new Error(`Path resolves outside its pinned root: ${logicalPath}`);
  }
  const realParentIdentity = identityFromStats(await fs.promises.stat(realParentPath, { bigint: true }));
  if (!sameEntryIdentity(parentIdentity, realParentIdentity)) {
    throw new Error(`Path changed while it was being authorized: ${parentPath}`);
  }
  return Object.freeze({
    logicalPath,
    parentIdentity,
    parentPath,
    realParentPath,
    realPath: path.join(realParentPath, path.basename(logicalPath))
  });
};

const assertPinnedParent = async (root, entry) => {
  await assertPinnedCollectionRoot(root);
  const identity = identityFromStats(await fs.promises.lstat(entry.parentPath, { bigint: true }));
  if (identity.type !== 'directory' || !sameEntryIdentity(identity, entry.parentIdentity)) {
    throw new Error(`Parent changed after it was pinned: ${entry.parentPath}`);
  }
  if (!samePath(await fs.promises.realpath(entry.parentPath), entry.realParentPath)) {
    throw new Error(`Parent changed after it was pinned: ${entry.parentPath}`);
  }
};

const assertPinnedEntry = async (root, entry) => {
  await assertPinnedCollectionRoot(root);
  const identity = identityFromStats(await fs.promises.lstat(entry.logicalPath, { bigint: true }));
  if (identity.type === 'symlink') {
    throw new Error(`Symbolic links or junctions are not allowed: ${entry.logicalPath}`);
  }
  const matches = entry.identity.type === 'file'
    ? sameFileIdentity(identity, entry.identity)
    : sameEntryIdentity(identity, entry.identity);
  if (!matches) throw new Error(`Path changed after it was pinned: ${entry.logicalPath}`);
  const realPath = path.normalize(await fs.promises.realpath(entry.logicalPath));
  if (!samePath(realPath, entry.realPath)) {
    throw new Error(`Path changed after it was pinned: ${entry.logicalPath}`);
  }
};

const readPinnedFile = async (root, entry, maxBytes = MAX_COLLECTION_FILE_BYTES) => {
  await assertPinnedEntry(root, entry);
  const handle = await fs.promises.open(
    entry.logicalPath,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0)
  );
  try {
    const openedIdentity = identityFromStats(await handle.stat({ bigint: true }));
    if (openedIdentity.type !== 'file' || !sameFileIdentity(openedIdentity, entry.identity)) {
      throw new Error(`File changed before it could be read: ${entry.logicalPath}`);
    }
    if (openedIdentity.size > BigInt(maxBytes)) {
      throw new Error(`Collection file exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MB limit`);
    }
    const size = Number(openedIdentity.size);
    const content = Buffer.alloc(size);
    let position = 0;
    while (position < size) {
      const { bytesRead } = await handle.read(
        content,
        position,
        Math.min(FILE_READ_CHUNK_BYTES, size - position),
        position
      );
      if (bytesRead <= 0) throw new Error(`File changed while it was being read: ${entry.logicalPath}`);
      position += bytesRead;
    }
    const probe = Buffer.allocUnsafe(1);
    if ((await handle.read(probe, 0, 1, size)).bytesRead !== 0) {
      throw new Error(`File changed while it was being read: ${entry.logicalPath}`);
    }
    const finalIdentity = identityFromStats(await handle.stat({ bigint: true }));
    if (!sameFileIdentity(finalIdentity, entry.identity)) {
      throw new Error(`File changed while it was being read: ${entry.logicalPath}`);
    }
    await assertPinnedEntry(root, entry);
    return content.toString('utf8');
  } finally {
    await handle.close();
  }
};

module.exports = {
  assertPinnedCollectionRoot,
  assertPinnedEntry,
  assertPinnedParent,
  identityFromStats,
  isPathInside,
  lstatOrNull,
  normalizeAbsolutePath,
  normalizeForComparison,
  pinCollectionRoot,
  pinEntry,
  pinNewEntry,
  readPinnedFile,
  sameEntryIdentity,
  sameFileIdentity,
  samePath
};
