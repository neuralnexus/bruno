const path = require('path');
const fs = require('fs-extra');
const fsPromises = require('fs/promises');
const { dialog } = require('electron');
const isValidPathname = require('is-valid-path');
const os = require('os');
const { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } = require('crypto');
const { syncDirectory } = require('./directory-sync');
const collectionMoveCoordinator = require('../services/collection-move-coordinator');

const MAX_FINAL_COMPONENT_UTF8_BYTES = 255;
const MAX_FINAL_COMPONENT_UTF16_UNITS = 255;
const WINDOWS_RESERVED_DEVICE_NAME = /^(?:CON|PRN|AUX|NUL|CLOCK\$|CONIN\$|CONOUT\$|CONERR\$|COM[0-9¹²³]|LPT[0-9¹²³])(?: *\..*)?$/i;
const MOVE_RENAME_RETRY_CODES = new Set(['EACCES', 'EBUSY', 'EPERM']);
const MOVE_CLEANUP_RETRY_CODES = new Set([...MOVE_RENAME_RETRY_CODES, 'ENOTEMPTY']);
const MOVE_RENAME_MAX_ATTEMPTS = 5;
const MOVE_CLEANUP_MAX_ATTEMPTS = 5;
const MOVE_PROOF_PREFIX = '.bruno-move-proof-';
const MOVE_LOCK_CHALLENGE = 'ownership-challenge.json';
const MOVE_JOURNAL_VERSION = 4;
const MOVE_JOURNAL_STATES = new Set([
  'prepared',
  'rename-pending',
  'source-verified',
  'copy-complete',
  'publish-pending',
  'published',
  'detach-pending',
  'detached',
  'tombstone-remove-pending',
  'tombstone-removed',
  'renamed'
]);
const MOVE_DETACHED_STATES = new Set(['detached', 'tombstone-remove-pending', 'tombstone-removed']);
const MOVE_TOMBSTONE_REMOVAL_STATES = new Set(['tombstone-remove-pending', 'tombstone-removed']);
const MOVE_DESTINATION_IDENTITY_REQUIRED_STATES = new Set([
  'published',
  'detach-pending',
  'detached',
  'tombstone-remove-pending',
  'tombstone-removed',
  'renamed'
]);
const MOVE_SNAPSHOT_REQUIRED_STATES = new Set([
  'source-verified',
  'copy-complete',
  'publish-pending',
  'published',
  'detach-pending',
  'detached',
  'tombstone-remove-pending',
  'tombstone-removed'
]);

const DEFAULT_GITIGNORE = [
  '# Secrets',
  '.env*',
  '',
  '# Dependencies',
  'node_modules',
  '',
  '# OS files',
  '.DS_Store',
  'Thumbs.db'
].join('\n');

const exists = async (p) => {
  try {
    await fsPromises.access(p);
    return true;
  } catch (_) {
    return false;
  }
};

const isSymbolicLink = (filepath) => {
  try {
    return fs.existsSync(filepath) && fs.lstatSync(filepath).isSymbolicLink();
  } catch (_) {
    return false;
  }
};

const isFile = (filepath) => {
  try {
    return fs.existsSync(filepath) && fs.lstatSync(filepath).isFile();
  } catch (_) {
    return false;
  }
};

const isDirectory = (dirPath) => {
  try {
    return fs.existsSync(dirPath) && fs.lstatSync(dirPath).isDirectory();
  } catch (_) {
    return false;
  }
};

const isValidCollectionDirectory = (dirPath) => {
  if (!isDirectory(dirPath)) {
    return false;
  }
  const brunoJsonPath = path.join(dirPath, 'bruno.json');
  const opencollectionYmlPath = path.join(dirPath, 'opencollection.yml');
  return fs.existsSync(brunoJsonPath) || fs.existsSync(opencollectionYmlPath);
};

const hasSubDirectories = (dir) => {
  const files = fs.readdirSync(dir);
  return files.some((file) => fs.statSync(path.join(dir, file)).isDirectory());
};

const normalizeAndResolvePath = (pathname) => {
  if (isWSLPath(pathname)) {
    return normalizeWSLPath(pathname);
  }

  if (isSymbolicLink(pathname)) {
    const absPath = path.dirname(pathname);
    const targetPath = path.resolve(absPath, fs.readlinkSync(pathname));
    if (isFile(targetPath) || isDirectory(targetPath)) {
      return path.resolve(targetPath);
    }
    console.error(`Cannot resolve link target "${pathname}" (${targetPath}).`);
    return '';
  }
  return path.resolve(pathname);
};

function isWSLPath(pathname) {
  // Preserve UNC handling while ensuring extended Windows device paths use
  // the native Windows move path rather than the WSL special case.
  const normalized = pathname.replace(/\//g, '\\');
  if (/^\\\\\?\\/.test(normalized)) return false;
  return pathname.startsWith('\\\\')
    || pathname.startsWith('//')
    || pathname.startsWith('/wsl.localhost/')
    || pathname.startsWith('\\wsl.localhost');
}

function normalizeWSLPath(pathname) {
  // Replace the WSL path prefix and convert forward slashes to backslashes
  // This is done to achieve WSL paths (linux style) to Windows UNC equivalent (Universal Naming Conversion)
  return pathname.replace(/^\/wsl.localhost/, '\\\\wsl.localhost').replace(/\//g, '\\');
}

const writeFile = async (pathname, content, isBinary = false) => {
  try {
    await safeWriteFile(pathname, content, {
      encoding: !isBinary ? 'utf-8' : null
    });
  } catch (err) {
    console.error(`Error writing file at ${pathname}:`, err);
    return Promise.reject(err);
  }
};

// Per-path async mutex for file writes. Callers that perform read-modify-write
// against the same file from multiple async chains (e.g. two scripted variable
// writes racing on the same environment file) wrap the whole critical section in
// withFileLock(absPath, ...) so the second writer reads the post-first-write state.
// Without this, `fs.readFileSync` outside the lock can capture pre-A state while
// A is still flushing, and B then overwrites A. Lock entries are cleaned up once
// the queue for a path drains.
const _pathLocks = new Map();
const withFileLock = async (pathname, fn) => {
  // Canonicalize so callers passing `/foo/./bar.env` and `/foo/bar.env` (or
  // trailing slashes / `..` segments) share a single lock. Does NOT normalize
  // symlinks or filesystem case-insensitivity — callers passing semantically
  // equivalent but different strings beyond that get separate locks.
  const key = path.resolve(pathname);
  const prior = _pathLocks.get(key) || Promise.resolve();
  // Errors from a prior writer must not block subsequent writers; the next caller
  // gets its own try/catch.
  const next = prior.catch(() => {}).then(() => fn());
  _pathLocks.set(key, next);
  try {
    return await next;
  } finally {
    if (_pathLocks.get(key) === next) {
      _pathLocks.delete(key);
    }
  }
};

const hasJsonExtension = (filename) => {
  if (!filename || typeof filename !== 'string') return false;
  return ['json'].some((ext) => filename.toLowerCase().endsWith(`.${ext}`));
};

const hasBruExtension = (filename) => {
  if (!filename || typeof filename !== 'string') return false;
  return ['bru'].some((ext) => filename.toLowerCase().endsWith(`.${ext}`));
};

const hasRequestExtension = (filename, format = null) => {
  if (!filename || typeof filename !== 'string') return false;

  if (format) {
    const ext = format === 'yml' ? 'yml' : 'bru';
    return filename.toLowerCase().endsWith(`.${ext}`);
  }

  return ['bru', 'yml'].some((ext) => filename.toLowerCase().endsWith(`.${ext}`));
};

const createDirectory = async (dir) => {
  if (!dir) {
    throw new Error(`directory: path is null`);
  }

  if (fs.existsSync(dir)) {
    throw new Error(`directory: ${dir} already exists`);
  }

  return fs.mkdirSync(dir);
};

const browseDirectory = async (win) => {
  const { filePaths } = await dialog.showOpenDialog(win, {
    properties: ['openDirectory', 'createDirectory']
  });

  if (!filePaths || !filePaths[0]) {
    return false;
  }

  const resolvedPath = path.resolve(filePaths[0]);
  return isDirectory(resolvedPath) ? resolvedPath : false;
};

const browseDirectories = async (win) => {
  const { filePaths } = await dialog.showOpenDialog(win, {
    properties: ['openDirectory', 'createDirectory', 'multiSelections']
  });

  if (!filePaths || !filePaths.length) {
    return [];
  }

  const resolvedPaths = filePaths.map((filePath) => path.resolve(filePath)).filter((resolvedPath) => isDirectory(resolvedPath));
  return [...new Set(resolvedPaths)];
};

const browseFiles = async (win, filters = [], properties = []) => {
  const { filePaths } = await dialog.showOpenDialog(win, {
    properties: ['openFile', ...properties],
    filters
  });

  if (!filePaths) {
    return [];
  }

  return filePaths.map((filePath) => path.resolve(filePath)).filter((filePath) => isFile(filePath));
};

const chooseFileToSave = async (win, preferredFileName = '') => {
  const { filePath } = await dialog.showSaveDialog(win, {
    defaultPath: preferredFileName
  });

  return filePath;
};

const searchForFiles = (dir, extension) => {
  let results = [];
  const files = fs.readdirSync(dir);
  for (const file of files) {
    const filePath = path.join(dir, file);
    const stat = fs.statSync(filePath);
    if (stat.isDirectory()) {
      results = results.concat(searchForFiles(filePath, extension));
    } else if (path.extname(file) === extension) {
      results.push(filePath);
    }
  }
  return results;
};

// Search for request files based on collection filetype by reading config
const searchForRequestFiles = (dir, collectionPath = null) => {
  const format = getCollectionFormat(collectionPath || dir);
  if (format === 'yml') {
    return searchForFiles(dir, '.yml');
  } else if (format === 'bru') {
    return searchForFiles(dir, '.bru');
  } else {
    throw new Error(`Invalid format: ${format}`);
  }
};

const sanitizeName = (name) => {
  const invalidCharacters = /[<>:"/\\|?*\x00-\x1F]/g;
  name = name
    .replace(invalidCharacters, '-') // replace invalid characters with hyphens
    .replace(/^[\s\-]+/, '') // remove leading spaces and hyphens
    .replace(/[.\s]+$/, ''); // remove trailing dots and spaces
  return name;
};

const isWindowsOS = () => {
  return os.platform() === 'win32';
};

/**
 * Generate a unique name by adding a "copy" suffix if needed
 *
 * @param {string} baseName - The base name
 * @param {Function} checkExists - Function that takes a name and returns true if it exists
 * @returns {string} - A unique name
 */
const generateUniqueName = (baseName, checkExists) => {
  if (!checkExists(baseName)) {
    return baseName;
  }

  let counter = 1;
  let uniqueName = `${baseName} copy`;

  while (checkExists(uniqueName)) {
    counter++;
    uniqueName = `${baseName} copy ${counter}`;
  }
  return uniqueName;
};

const getCollectionFormat = (collectionPath) => {
  const ocYmlPath = path.join(collectionPath, 'opencollection.yml');
  if (fs.existsSync(ocYmlPath)) {
    return 'yml';
  }

  const brunoJsonPath = path.join(collectionPath, 'bruno.json');
  if (fs.existsSync(brunoJsonPath)) {
    return 'bru';
  }

  throw new Error(`No collection configuration found at: ${collectionPath}`);
};

const isWithinFinalComponentLimits = (name) => name.length <= MAX_FINAL_COMPONENT_UTF16_UNITS
  && Buffer.byteLength(name, 'utf8') <= MAX_FINAL_COMPONENT_UTF8_BYTES
  && Buffer.from(name, 'utf8').toString('utf8') === name;

const isWindowsReservedDeviceName = (name) => (
  typeof name === 'string' && WINDOWS_RESERVED_DEVICE_NAME.test(name)
);

const validateName = (name) => {
  if (!name || typeof name !== 'string') return false;

  const firstCharacter = /^[^\s\-<>:"/\\|?*\x00-\x1F]/; // no space, hyphen and `invalidCharacters`
  const middleCharacters = /^[^<>:"/\\|?*\x00-\x1F]*$/; // no `invalidCharacters`
  const lastCharacter = /[^.\s<>:"/\\|?*\x00-\x1F]$/; // no dot, space and `invalidCharacters`
  if (!isWithinFinalComponentLimits(name)) return false;

  // Windows reserves these device prefixes even when a suffix such as `.json` is present.
  if (isWindowsReservedDeviceName(name)) return false;

  return (
    firstCharacter.test(name)
    && middleCharacters.test(name)
    && lastCharacter.test(name)
  );
};

const safeToRename = (oldPath, newPath) => {
  try {
    // If the new path doesn't exist, it's safe to rename
    if (!fs.existsSync(newPath)) {
      return true;
    }

    const oldStat = fs.statSync(oldPath);
    const newStat = fs.statSync(newPath);

    if (isWindowsOS()) {
      // Windows-specific comparison:
      // Check if both files have the same birth time, size (Since, Win FAT-32 doesn't use inodes)

      return oldStat.birthtimeMs === newStat.birthtimeMs && oldStat.size === newStat.size;
    }
    // Unix/Linux/MacOS: Check inode to see if they are the same file
    return oldStat.ino === newStat.ino;
  } catch (error) {
    console.error(`Error checking file rename safety for ${oldPath} and ${newPath}:`, error);
    return false;
  }
};

const getCollectionStats = async (directoryPath) => {
  let size = 0;
  let filesCount = 0;
  let maxFileSize = 0;

  async function calculateStats(directory) {
    const entries = await fsPromises.readdir(directory, { withFileTypes: true });

    const tasks = entries.map(async (entry) => {
      const fullPath = path.join(directory, entry.name);

      if (entry.isDirectory()) {
        if (['node_modules', '.git'].includes(entry.name)) {
          return;
        }

        await calculateStats(fullPath);
      }

      if (path.extname(fullPath) === '.bru') {
        const stats = await fsPromises.stat(fullPath);
        size += stats?.size;
        if (maxFileSize < stats?.size) {
          maxFileSize = stats?.size;
        }
        filesCount += 1;
      }
    });

    await Promise.all(tasks);
  }

  await calculateStats(directoryPath);

  size = sizeInMB(size);
  maxFileSize = sizeInMB(maxFileSize);

  return { size, filesCount, maxFileSize };
};

const sizeInMB = (size) => {
  return size / (1024 * 1024);
};

const getSafePathToWrite = (filePath) => {
  const dir = path.dirname(filePath);
  const ext = path.extname(filePath);
  let base = path.basename(filePath, ext);
  if (!isWithinFinalComponentLimits(base + ext)) {
    base = sanitizeName(base);
    const suffix = isWithinFinalComponentLimits(ext) ? ext : '';
    const value = suffix ? base : base + ext;
    let truncated = '';
    for (const character of value) {
      if (!isWithinFinalComponentLimits(truncated + character + suffix)) break;
      truncated += character;
    }
    return path.join(dir, truncated + suffix);
  }
  return path.join(dir, base + ext);
};

async function safeWriteFile(filePath, data, options) {
  const safePath = getSafePathToWrite(filePath);

  try {
    const fsExtra = require('fs-extra');
    fsExtra.outputFileSync(safePath, data, options);
  } catch (err) {
    console.error(`Error writing file at ${safePath}:`, err);
    return Promise.reject(err);
  }
}

function safeWriteFileSync(filePath, data) {
  const safePath = getSafePathToWrite(filePath);
  fs.writeFileSync(safePath, data);
}

// Recursively copies a source <file/directory> to a destination <directory>.
const copyPath = async (source, destination) => {
  const targetPath = path.join(destination, path.basename(source));

  const targetPathExists = await fsPromises.lstat(targetPath).then(() => true).catch((error) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  if (targetPathExists) {
    throw new Error(`Cannot copy, ${path.basename(source)} already exists in ${path.basename(destination)}`);
  }

  const copy = async (source, destination) => {
    const stat = await fsPromises.lstat(source);
    if (stat.isSymbolicLink()) {
      throw new Error(`Cannot copy symbolic link: ${source}`);
    }
    if (stat.isDirectory()) {
      await fsPromises.mkdir(destination);
      const entries = await fsPromises.readdir(source);
      for (const entry of entries) {
        const srcPath = path.join(source, entry);
        const destPath = path.join(destination, entry);
        await copy(srcPath, destPath);
      }
    } else {
      await fsPromises.copyFile(source, destination, fs.constants.COPYFILE_EXCL);
    }
  };

  await copy(source, targetPath);
};

// Recursively removes a source <file/directory>.
const removePath = async (source) => {
  const stat = await fsPromises.lstat(source);
  if (stat.isDirectory()) {
    const entries = await fsPromises.readdir(source);
    for (const entry of entries) {
      const entryPath = path.join(source, entry);
      await removePath(entryPath);
    }
    await fsPromises.rmdir(source);
  } else {
    await fsPromises.unlink(source);
  }
};

const waitForMoveRetry = (delay) => new Promise((resolve) => setTimeout(resolve, delay));

const withMoveCleanupRetry = async (operation, beforeAttempt = async () => {}) => {
  for (let attempt = 1; attempt <= MOVE_CLEANUP_MAX_ATTEMPTS; attempt++) {
    try {
      await beforeAttempt();
      return await operation();
    } catch (error) {
      if (!MOVE_CLEANUP_RETRY_CODES.has(error.code) || attempt === MOVE_CLEANUP_MAX_ATTEMPTS) {
        throw error;
      }
      await waitForMoveRetry(10 * (2 ** (attempt - 1)));
    }
  }
};

const createMoveError = (code, message, cause) => {
  const error = new Error(message, cause ? { cause } : undefined);
  error.code = code;
  return error;
};

const lstatIfExists = async (pathname) => {
  try {
    return await fsPromises.lstat(pathname);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
};

const lstatBigIntIfExists = async (pathname) => {
  try {
    return await fsPromises.lstat(pathname, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
};

const syncDirectories = async (directories) => {
  for (const directoryPath of [...new Set(directories.map((directory) => path.resolve(directory)))]) {
    await syncDirectory(directoryPath);
  }
};

const syncFile = async (filePath) => {
  let handle;
  let failure;
  let restoreMode = null;
  try {
    // FlushFileBuffers requires a write-capable handle on Windows. This path is
    // always an owned staged copy, so the source file and its permissions are
    // never opened for writing or changed.
    if (isWindowsOS()) {
      const stats = await fsPromises.lstat(filePath);
      const mode = stats.mode & 0o777;
      if ((mode & 0o200) === 0) {
        restoreMode = mode;
        await fsPromises.chmod(filePath, mode | 0o200);
      }
    }
    handle = await fsPromises.open(filePath, isWindowsOS() ? 'r+' : 'r');
    await handle.sync();
  } catch (error) {
    failure = error;
  }

  if (handle) {
    try {
      await handle.close();
    } catch (error) {
      failure = failure || error;
    }
  }

  if (restoreMode !== null) {
    try {
      await fsPromises.chmod(filePath, restoreMode);
    } catch (error) {
      failure = failure || error;
    }
  }

  if (failure) throw failure;
};

const syncPathTree = async (pathname) => {
  const stats = await fsPromises.lstat(pathname);
  if (stats.isSymbolicLink()) return;
  if (stats.isFile()) {
    await syncFile(pathname);
    return;
  }
  if (!stats.isDirectory()) {
    throw createMoveError('ENOTSUP', `Collection contains an unsupported filesystem entry: ${pathname}`);
  }

  const entries = (await fsPromises.readdir(pathname)).sort();
  for (const entry of entries) {
    await syncPathTree(path.join(pathname, entry));
  }
  await syncDirectory(pathname);
};

const hashFile = (filePath) => new Promise((resolve, reject) => {
  const hash = createHash('sha256');
  const stream = fs.createReadStream(filePath);
  stream.on('error', reject);
  stream.on('data', (chunk) => hash.update(chunk));
  stream.on('end', () => resolve(hash.digest('hex')));
});

const getStatIdentity = (stats) => {
  if (typeof stats.dev !== 'bigint' || typeof stats.ino !== 'bigint' || typeof stats.birthtimeNs !== 'bigint') {
    throw new TypeError('Filesystem identity requires bigint stats');
  }
  return {
    dev: stats.dev.toString(),
    ino: stats.ino.toString(),
    birthtimeNs: stats.birthtimeNs.toString()
  };
};

const statIdentityMatches = (stats, identity) => {
  if (!stats || !identity || typeof stats.dev !== 'bigint' || typeof stats.ino !== 'bigint' || typeof stats.birthtimeNs !== 'bigint') {
    return false;
  }

  let expectedDev;
  let expectedIno;
  let expectedBirthtimeNs;
  try {
    expectedDev = BigInt(identity.dev);
    expectedIno = BigInt(identity.ino);
    expectedBirthtimeNs = BigInt(identity.birthtimeNs);
  } catch (_) {
    return false;
  }

  if (expectedIno !== 0n || stats.ino !== 0n) {
    return stats.dev === expectedDev && stats.ino === expectedIno && stats.birthtimeNs === expectedBirthtimeNs;
  }
  return stats.dev === expectedDev && stats.birthtimeNs === expectedBirthtimeNs;
};

const assertSourceIdentity = (stats, identity, source) => {
  if (!statIdentityMatches(stats, identity)) {
    throw createMoveError('ESTALE', `Collection source changed during the move: ${source}`);
  }
};

const getSnapshotEntryContent = (entry) => {
  if (entry.type === 'file') return ['file', entry.path, entry.mode, entry.size, entry.digest];
  if (entry.type === 'link') return ['link', entry.path, entry.target];
  return ['directory', entry.path, entry.mode];
};

const snapshotEntryContentMatches = (actual, expected) => JSON.stringify(getSnapshotEntryContent(actual))
  === JSON.stringify(getSnapshotEntryContent(expected));

const getDirectorySnapshot = async (
  rootPath,
  { includeIdentity = true, ignoredRootEntries = [] } = {}
) => {
  const entries = [];
  let totalBytes = 0n;
  const ignoredRootEntryNames = new Set(ignoredRootEntries);

  const assertEntryStable = async (currentPath, beforeStats) => {
    const afterStats = await fsPromises.lstat(currentPath, { bigint: true });
    const identity = getStatIdentity(beforeStats);
    if (!statIdentityMatches(afterStats, identity)
      || afterStats.size !== beforeStats.size
      || afterStats.mtimeNs !== beforeStats.mtimeNs
      || afterStats.ctimeNs !== beforeStats.ctimeNs) {
      throw createMoveError('ESTALE', `Collection entry changed while it was being read: ${currentPath}`);
    }
  };

  const visit = async (currentPath, relativePath) => {
    const stats = await fsPromises.lstat(currentPath, { bigint: true });
    const identity = includeIdentity ? getStatIdentity(stats) : undefined;
    if (stats.isSymbolicLink()) {
      const target = await fsPromises.readlink(currentPath);
      await assertEntryStable(currentPath, stats);
      entries.push({ type: 'link', path: relativePath, target, ...(identity ? { identity } : {}) });
      return;
    }
    if (stats.isFile()) {
      const digest = await hashFile(currentPath);
      await assertEntryStable(currentPath, stats);
      entries.push({
        type: 'file',
        path: relativePath,
        mode: Number(stats.mode & 0o777n),
        size: stats.size.toString(),
        digest,
        ...(identity ? { identity } : {})
      });
      totalBytes += stats.size;
      return;
    }
    if (!stats.isDirectory()) {
      throw createMoveError('ENOTSUP', `Collection contains an unsupported filesystem entry: ${currentPath}`);
    }

    entries.push({
      type: 'directory',
      path: relativePath,
      mode: Number(stats.mode & 0o777n),
      ...(identity ? { identity } : {})
    });
    const childNames = (await fsPromises.readdir(currentPath)).sort();
    for (const childName of childNames) {
      if (relativePath === '' && ignoredRootEntryNames.has(childName)) continue;
      const childRelativePath = relativePath ? `${relativePath}/${childName}` : childName;
      await visit(path.join(currentPath, childName), childRelativePath);
    }
    await assertEntryStable(currentPath, stats);
  };

  await visit(rootPath, '');
  const hash = createHash('sha256');
  for (const entry of entries) hash.update(`${JSON.stringify(getSnapshotEntryContent(entry))}\n`);
  return {
    digest: hash.digest('hex'),
    entriesCount: entries.length,
    totalBytes: totalBytes.toString(),
    entries
  };
};

const snapshotsMatch = (left, right) => Boolean(
  left
  && right
  && left.digest === right.digest
  && left.entriesCount === right.entriesCount
  && left.totalBytes === right.totalBytes
);

const withSnapshotRootMode = (snapshot, mode) => {
  const entries = snapshot.entries.map((entry) => entry.path === '' ? { ...entry, mode } : entry);
  const hash = createHash('sha256');
  for (const entry of entries) hash.update(`${JSON.stringify(getSnapshotEntryContent(entry))}\n`);
  return { ...snapshot, digest: hash.digest('hex'), entries };
};

const verifyDirectorySnapshot = async (directoryPath, expectedSnapshot, ignoredRootEntries = []) => {
  const actualSnapshot = await getDirectorySnapshot(directoryPath, {
    includeIdentity: false,
    ignoredRootEntries
  });
  if (!snapshotsMatch(actualSnapshot, expectedSnapshot)) {
    throw createMoveError('EIO', `Collection copy verification failed for ${directoryPath}`);
  }
  return actualSnapshot;
};

const verifyCompleteSourceSnapshot = async (source, expectedSnapshot, ignoredRootEntries = []) => {
  const actualSnapshot = await getDirectorySnapshot(source, { ignoredRootEntries });
  if (!snapshotsMatch(actualSnapshot, expectedSnapshot)) {
    throw createMoveError('ESTALE', `Collection source changed during the move: ${source}`);
  }

  const expectedEntries = new Map(expectedSnapshot.entries.map((entry) => [entry.path, entry]));
  for (const actualEntry of actualSnapshot.entries) {
    const expectedEntry = expectedEntries.get(actualEntry.path);
    if (!expectedEntry
      || !snapshotEntryContentMatches(actualEntry, expectedEntry)
      || !statIdentityMatches({
        dev: BigInt(actualEntry.identity.dev),
        ino: BigInt(actualEntry.identity.ino),
        birthtimeNs: BigInt(actualEntry.identity.birthtimeNs)
      }, expectedEntry.identity)) {
      throw createMoveError('ESTALE', `Collection source changed during the move: ${source}`);
    }
  }
};

const verifySourceSubsetSnapshot = async (source, expectedSnapshot, ignoredRootEntries = []) => {
  const actualSnapshot = await getDirectorySnapshot(source, { ignoredRootEntries });
  const expectedEntries = new Map(expectedSnapshot.entries.map((entry) => [entry.path, entry]));
  for (const actualEntry of actualSnapshot.entries) {
    const expectedEntry = expectedEntries.get(actualEntry.path);
    if (!expectedEntry
      || !snapshotEntryContentMatches(actualEntry, expectedEntry)
      || !statIdentityMatches({
        dev: BigInt(actualEntry.identity.dev),
        ino: BigInt(actualEntry.identity.ino),
        birthtimeNs: BigInt(actualEntry.identity.birthtimeNs)
      }, expectedEntry.identity)) {
      throw createMoveError('ESTALE', `Collection source contains changed data after deletion began: ${source}`);
    }
  }
};

const isWindowsStyleMovePath = (pathname) => /^(?:[a-z]:[\\/]|[\\/]{2})/i.test(pathname);

const stripWindowsDevicePathPrefix = (pathname) => {
  const normalized = pathname.replace(/\//g, '\\');
  if (/^\\\\\?\\UNC\\/i.test(normalized)) return `\\\\${normalized.slice(8)}`;
  if (/^\\\\\?\\[a-z]:(?:\\|$)/i.test(normalized)) return normalized.slice(4);
  return normalized;
};

const getMovePathKey = (pathname) => {
  if (isWindowsOS() && isWindowsStyleMovePath(pathname)) {
    return path.win32.resolve(stripWindowsDevicePathPrefix(pathname)).toLowerCase();
  }
  const resolvedPath = path.resolve(pathname);
  return isWindowsOS() ? resolvedPath.toLowerCase() : resolvedPath;
};

const getMoveLockPath = (destination) => {
  const destinationKey = getMovePathKey(destination);
  const digest = createHash('sha256').update(destinationKey).digest('hex').slice(0, 32);
  return path.join(path.dirname(destination), `.bruno-move-${digest}.lock`);
};

const signMoveCapabilityValue = (capability, purpose, value) => createHmac('sha256', capability.secret)
  .update(purpose)
  .update('\0')
  .update(value)
  .digest('hex');

const capabilitySignaturesEqual = (actual, expected) => {
  if (typeof actual !== 'string' || !/^[a-f0-9]{64}$/.test(actual)) return false;
  return timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'));
};

const createMoveLockCapability = (lockPath) => {
  const capability = {
    key: getMovePathKey(lockPath),
    secret: randomBytes(32),
    challenge: randomBytes(32).toString('hex')
  };
  capability.response = signMoveCapabilityValue(capability, 'lock', `${capability.key}\0${capability.challenge}`);
  return capability;
};

const writeMoveLockChallenge = async (lockPath, capability) => {
  const challengePath = path.join(lockPath, MOVE_LOCK_CHALLENGE);
  const content = `${JSON.stringify({
    version: 1,
    challenge: capability.challenge,
    response: capability.response
  })}\n`;
  let handle;
  try {
    handle = await fsPromises.open(challengePath, 'wx', 0o600);
    await handle.writeFile(content, { encoding: 'utf8' });
    await handle.sync();
  } finally {
    await handle?.close();
  }
  await syncDirectory(lockPath);
};

const readAndVerifyMoveLockChallenge = async (lockPath, capability) => {
  if (!capability || capability.key !== getMovePathKey(lockPath)) {
    throw createMoveError('EACCES', `Collection move lock has no process ownership capability: ${lockPath}`);
  }

  const challengePath = path.join(lockPath, MOVE_LOCK_CHALLENGE);
  const beforeStats = await fsPromises.lstat(challengePath, { bigint: true });
  if (!beforeStats.isFile() || beforeStats.isSymbolicLink() || beforeStats.size > 4096n) {
    throw createMoveError('ESTALE', `Collection move lock challenge was replaced: ${challengePath}`);
  }
  const content = await fsPromises.readFile(challengePath, 'utf8');
  const afterStats = await fsPromises.lstat(challengePath, { bigint: true });
  let challenge;
  try {
    challenge = JSON.parse(content);
  } catch (error) {
    throw createMoveError('EACCES', `Invalid collection move lock challenge: ${challengePath}`, error);
  }
  const expectedResponse = signMoveCapabilityValue(
    capability,
    'lock',
    `${capability.key}\0${capability.challenge}`
  );
  if (!statIdentityMatches(afterStats, getStatIdentity(beforeStats))
    || afterStats.size !== beforeStats.size
    || challenge.version !== 1
    || challenge.challenge !== capability.challenge
    || !capabilitySignaturesEqual(challenge.response, expectedResponse)) {
    throw createMoveError('EACCES', `Collection move lock ownership challenge failed: ${lockPath}`);
  }
};

const authenticateMoveJournal = (journalEntry, capability) => signMoveCapabilityValue(
  capability,
  'journal',
  JSON.stringify(journalEntry)
);

const appendMoveJournal = async (lockPath, manifest, capability = null) => {
  const sequence = manifest.sequence + 1;
  const journalPath = path.join(lockPath, `journal-${String(sequence).padStart(6, '0')}.json`);
  const journalEntry = { ...manifest, sequence };
  delete journalEntry.authentication;
  await assertPrivateMoveLock(lockPath, manifest.lockIdentity, capability);
  if (isWindowsOS()) {
    journalEntry.authentication = authenticateMoveJournal(journalEntry, capability);
  }
  let handle;
  let recordComplete = false;
  let failure;

  try {
    handle = await fsPromises.open(journalPath, 'wx', 0o600);
    await handle.writeFile(`${JSON.stringify(journalEntry)}\n`, { encoding: 'utf8' });
    await handle.sync();
    await handle.close();
    handle = null;
    await syncDirectory(lockPath);
    await assertPrivateMoveLock(lockPath, manifest.lockIdentity, capability);
    recordComplete = true;
    manifest.sequence = sequence;
  } catch (error) {
    failure = error;
  }

  const cleanupErrors = [];
  if (handle) {
    try {
      await handle.close();
    } catch (error) {
      cleanupErrors.push(error);
    }
  }
  if (!recordComplete) {
    try {
      await fsPromises.unlink(journalPath);
    } catch (error) {
      if (error.code !== 'ENOENT') cleanupErrors.push(error);
    }
  }

  if (failure && cleanupErrors.length > 0) {
    throw new AggregateError([failure, ...cleanupErrors], `Move journal write failed at ${journalPath}`);
  }
  if (failure) throw failure;
  if (cleanupErrors.length > 0) {
    throw new AggregateError(cleanupErrors, `Move journal cleanup failed at ${journalPath}`);
  }
};

const readLatestMoveJournal = async (lockPath, capability = null) => {
  const entries = await fsPromises.readdir(lockPath, { withFileTypes: true });
  const journals = entries
    .filter((entry) => entry.isFile() && /^journal-\d{6}\.json$/.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .reverse();

  for (const journal of journals) {
    try {
      const content = await fsPromises.readFile(path.join(lockPath, journal), 'utf8');
      const journalEntry = JSON.parse(content);
      if (isWindowsOS()) {
        const unsignedEntry = { ...journalEntry };
        delete unsignedEntry.authentication;
        const expectedAuthentication = authenticateMoveJournal(unsignedEntry, capability);
        if (!capabilitySignaturesEqual(journalEntry.authentication, expectedAuthentication)) {
          throw createMoveError('EACCES', `Collection move journal authentication failed: ${lockPath}`);
        }
      }
      return journalEntry;
    } catch (error) {
      // Records are immutable; a torn final record can be ignored in favor of
      // the previous fully flushed state.
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  throw createMoveError('EBUSY', `Collection move lock has no recoverable journal: ${lockPath}`);
};

const isValidStatIdentity = (identity) => Boolean(
  identity
  && typeof identity.dev === 'string'
  && /^\d+$/.test(identity.dev)
  && typeof identity.ino === 'string'
  && /^\d+$/.test(identity.ino)
  && typeof identity.birthtimeNs === 'string'
  && /^-?\d+$/.test(identity.birthtimeNs)
);

const statIdentitiesEqual = (left, right) => Boolean(
  left
  && right
  && left.dev === right.dev
  && left.ino === right.ino
  && left.birthtimeNs === right.birthtimeNs
);

const isValidMoveOwnershipProof = (proof, operationId) => Boolean(
  proof
  && typeof proof === 'object'
  && proof.name === `${MOVE_PROOF_PREFIX}${operationId}`
  && path.basename(proof.name) === proof.name
  && typeof proof.content === 'string'
  && Buffer.byteLength(proof.content, 'utf8') <= 4096
  && typeof proof.digest === 'string'
  && /^[a-f0-9]{64}$/.test(proof.digest)
  && createHash('sha256').update(proof.content).digest('hex') === proof.digest
);

const createMoveOwnershipProof = (operationId) => {
  const content = `${JSON.stringify({
    version: 1,
    operationId,
    nonce: randomBytes(32).toString('hex')
  })}\n`;
  return {
    name: `${MOVE_PROOF_PREFIX}${operationId}`,
    content,
    digest: createHash('sha256').update(content).digest('hex')
  };
};

const readAndVerifyMoveOwnershipProof = async (rootPath, proof) => {
  const rootStats = await fsPromises.lstat(rootPath, { bigint: true });
  if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) {
    throw createMoveError('ESTALE', `Collection move ownership root was replaced: ${rootPath}`);
  }

  const proofPath = path.join(rootPath, proof.name);
  const beforeStats = await fsPromises.lstat(proofPath, { bigint: true });
  if (!beforeStats.isFile() || beforeStats.isSymbolicLink() || beforeStats.size > 4096n) {
    throw createMoveError('ESTALE', `Collection move ownership proof was replaced: ${proofPath}`);
  }
  const content = await fsPromises.readFile(proofPath);
  const afterStats = await fsPromises.lstat(proofPath, { bigint: true });
  const finalRootStats = await fsPromises.lstat(rootPath, { bigint: true });
  if (!statIdentityMatches(afterStats, getStatIdentity(beforeStats))
    || afterStats.size !== beforeStats.size
    || afterStats.mtimeNs !== beforeStats.mtimeNs
    || !statIdentityMatches(finalRootStats, getStatIdentity(rootStats))
    || createHash('sha256').update(content).digest('hex') !== proof.digest) {
    throw createMoveError('ESTALE', `Collection move ownership proof changed: ${proofPath}`);
  }
  return rootStats;
};

const moveOwnershipProofExists = async (rootPath, proof) => {
  try {
    await readAndVerifyMoveOwnershipProof(rootPath, proof);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
};

const writeMoveOwnershipProof = async (rootPath, proof, expectedRootIdentity = null) => {
  if (expectedRootIdentity) {
    const rootStats = await fsPromises.lstat(rootPath, { bigint: true });
    assertSourceIdentity(rootStats, expectedRootIdentity, rootPath);
  }
  const proofPath = path.join(rootPath, proof.name);
  let handle;
  try {
    handle = await fsPromises.open(proofPath, 'wx', 0o600);
    await handle.writeFile(proof.content, { encoding: 'utf8' });
    await handle.sync();
  } finally {
    await handle?.close();
  }
  await syncDirectory(rootPath);
  await readAndVerifyMoveOwnershipProof(rootPath, proof);
};

const removeMoveOwnershipProof = async (rootPath, proof) => {
  const proofPath = path.join(rootPath, proof.name);
  try {
    await readAndVerifyMoveOwnershipProof(rootPath, proof);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return;
    throw error;
  }
  await withMoveCleanupRetry(() => fsPromises.unlink(proofPath));
  await syncDirectory(rootPath);
};

const isValidSnapshotPath = (relativePath) => {
  if (relativePath === '') return true;
  if (typeof relativePath !== 'string' || relativePath.includes('\0') || path.posix.isAbsolute(relativePath)) return false;
  return relativePath.split('/').every((part) => part && part !== '.' && part !== '..');
};

const isValidSnapshot = (snapshot) => {
  if (!snapshot
    || typeof snapshot.digest !== 'string'
    || !/^[a-f0-9]{64}$/.test(snapshot.digest)
    || !Number.isSafeInteger(snapshot.entriesCount)
    || snapshot.entriesCount < 1
    || typeof snapshot.totalBytes !== 'string'
    || !/^\d+$/.test(snapshot.totalBytes)
    || !Array.isArray(snapshot.entries)
    || snapshot.entries.length !== snapshot.entriesCount) {
    return false;
  }

  const seenPaths = new Set();
  let totalBytes = 0n;
  const hash = createHash('sha256');
  for (const entry of snapshot.entries) {
    if (!entry
      || typeof entry !== 'object'
      || !['directory', 'file', 'link'].includes(entry.type)
      || !isValidSnapshotPath(entry.path)
      || seenPaths.has(entry.path)
      || !isValidStatIdentity(entry.identity)) {
      return false;
    }
    seenPaths.add(entry.path);

    if (entry.type === 'file') {
      if (!Number.isInteger(entry.mode)
        || entry.mode < 0
        || entry.mode > 0o777
        || typeof entry.size !== 'string'
        || !/^\d+$/.test(entry.size)
        || typeof entry.digest !== 'string'
        || !/^[a-f0-9]{64}$/.test(entry.digest)) {
        return false;
      }
      totalBytes += BigInt(entry.size);
    } else if (entry.type === 'directory') {
      if (!Number.isInteger(entry.mode) || entry.mode < 0 || entry.mode > 0o777) return false;
    } else if (typeof entry.target !== 'string') {
      return false;
    }
    hash.update(`${JSON.stringify(getSnapshotEntryContent(entry))}\n`);
  }

  const root = snapshot.entries.find((entry) => entry.path === '');
  return Boolean(
    root
    && root.type === 'directory'
    && totalBytes.toString() === snapshot.totalBytes
    && hash.digest('hex') === snapshot.digest
  );
};

const validateMoveManifest = (manifest, source, destination, lockPath) => {
  const expectedStagePath = path.join(lockPath, `stage-${manifest && manifest.operationId}`);
  const expectedTombstonePath = path.join(
    path.dirname(source),
    `.bruno-move-tombstone-${manifest && manifest.operationId}`
  );
  let valid = manifest
    && typeof manifest === 'object'
    && manifest.version === MOVE_JOURNAL_VERSION
    && typeof manifest.operationId === 'string'
    && /^[a-f0-9-]{36}$/i.test(manifest.operationId)
    && Number.isSafeInteger(manifest.sequence)
    && manifest.sequence > 0
    && MOVE_JOURNAL_STATES.has(manifest.state)
    && typeof manifest.source === 'string'
    && typeof manifest.destination === 'string'
    && typeof manifest.stagePath === 'string'
    && typeof manifest.tombstonePath === 'string'
    && getMovePathKey(manifest.source) === getMovePathKey(source)
    && getMovePathKey(manifest.destination) === getMovePathKey(destination)
    && getMovePathKey(manifest.stagePath) === getMovePathKey(expectedStagePath)
    && getMovePathKey(manifest.tombstonePath) === getMovePathKey(expectedTombstonePath)
    && manifest.owner
    && Number.isSafeInteger(manifest.owner.pid)
    && manifest.owner.pid > 0
    && typeof manifest.owner.hostname === 'string'
    && manifest.owner.hostname.length > 0
    && isValidStatIdentity(manifest.sourceIdentity)
    && isValidStatIdentity(manifest.lockIdentity)
    && isValidStatIdentity(manifest.stageIdentity)
    && isValidMoveOwnershipProof(manifest.ownershipProof, manifest.operationId)
    && (!manifest.destinationIdentity || isValidStatIdentity(manifest.destinationIdentity))
    && (!manifest.tombstoneIdentity || isValidStatIdentity(manifest.tombstoneIdentity))
    && Number.isInteger(manifest.tombstoneMode)
    && manifest.tombstoneMode >= 0
    && manifest.tombstoneMode <= 0o777
    && (!MOVE_DESTINATION_IDENTITY_REQUIRED_STATES.has(manifest.state) || isValidStatIdentity(manifest.destinationIdentity))
    && (!MOVE_DETACHED_STATES.has(manifest.state) || isValidStatIdentity(manifest.tombstoneIdentity))
    && (MOVE_SNAPSHOT_REQUIRED_STATES.has(manifest.state)
      ? isValidSnapshot(manifest.snapshot)
      : (!manifest.snapshot || isValidSnapshot(manifest.snapshot)));

  if (valid && manifest.snapshot) {
    const rootEntry = manifest.snapshot.entries.find((entry) => entry.path === '');
    valid = statIdentitiesEqual(rootEntry.identity, manifest.sourceIdentity);
  }

  if (!valid) {
    throw createMoveError('EINVAL', `Invalid collection move journal at ${lockPath}`);
  }
};

async function assertPrivateMoveLock(lockPath, expectedIdentity = null, capability = null) {
  const stats = await fsPromises.lstat(lockPath, { bigint: true });
  const initialIdentity = getStatIdentity(stats);
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw createMoveError('EINVAL', `Invalid collection move lock: ${lockPath}`);
  }
  if (expectedIdentity && !statIdentityMatches(stats, expectedIdentity)) {
    throw createMoveError('ESTALE', `Collection move lock was replaced: ${lockPath}`);
  }
  if (isWindowsOS()) {
    await readAndVerifyMoveLockChallenge(lockPath, capability);
  } else if (typeof process.getuid === 'function') {
    if (stats.uid !== BigInt(process.getuid()) || (stats.mode & 0o077n) !== 0n) {
      throw createMoveError('EACCES', `Collection move lock is not private: ${lockPath}`);
    }
  }
  const finalStats = await fsPromises.lstat(lockPath, { bigint: true });
  if (!statIdentityMatches(finalStats, expectedIdentity || initialIdentity)) {
    throw createMoveError('ESTALE', `Collection move lock changed during ownership verification: ${lockPath}`);
  }
  return finalStats;
}

const isMoveOwnerActive = (manifest) => {
  if (collectionMoveCoordinator.hasOperation(manifest.operationId)) return true;
  if (manifest.owner.hostname !== os.hostname()) return true;
  if (manifest.owner.pid === process.pid) return false;

  try {
    process.kill(manifest.owner.pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

const removeMoveLock = async (lockPath, expectedIdentity = null, capability = null) => {
  await withMoveCleanupRetry(
    () => fs.remove(lockPath),
    async () => {
      await assertPrivateMoveLock(lockPath, expectedIdentity, capability);
      if (!expectedIdentity) return;
      const stats = await lstatBigIntIfExists(lockPath);
      if (!stats) return;
      if (!stats.isDirectory()
        || stats.isSymbolicLink()
        || !statIdentityMatches(stats, expectedIdentity)) {
        throw createMoveError('ESTALE', `Collection move lock was replaced: ${lockPath}`);
      }
    }
  );
  await syncDirectory(path.dirname(lockPath));
  collectionMoveCoordinator.removeLockCapability(getMovePathKey(lockPath));
};

const destinationExistsError = (destination) => createMoveError(
  'EEXIST',
  `Cannot move collection because the destination already exists: ${destination}`
);

const renameForMove = async (source, destination) => {
  for (let attempt = 1; attempt <= MOVE_RENAME_MAX_ATTEMPTS; attempt++) {
    if (await lstatIfExists(destination)) throw destinationExistsError(destination);
    try {
      await fsPromises.rename(source, destination);
      return;
    } catch (error) {
      if (!MOVE_RENAME_RETRY_CODES.has(error.code) || attempt === MOVE_RENAME_MAX_ATTEMPTS) {
        throw error;
      }
      await waitForMoveRetry(10 * (2 ** (attempt - 1)));
    }
  }
};

const cleanupMoveBeforeSourceDetach = async (
  lockPath,
  originalError,
  expectedLockIdentity = null,
  capability = null
) => {
  try {
    await removeMoveLock(lockPath, expectedLockIdentity, capability);
  } catch (cleanupError) {
    throw new AggregateError(
      [originalError, cleanupError],
      `Collection move failed before source detachment; staging remains at ${lockPath}`
    );
  }
  throw originalError;
};

const moveRecoveryError = (error, lockPath) => {
  const wrapped = new Error(`Collection move requires recovery using the journal at ${lockPath}`, { cause: error });
  wrapped.code = error.code;
  wrapped.recoveryJournalPath = lockPath;
  return wrapped;
};

const assertMoveDestinationOwned = async (destination, manifest, destinationStats = null) => {
  const stats = destinationStats || await lstatBigIntIfExists(destination);
  if (!stats || !stats.isDirectory() || stats.isSymbolicLink()) {
    throw createMoveError('ESTALE', `Collection move destination was replaced: ${destination}`);
  }
  if (manifest.destinationIdentity && statIdentityMatches(stats, manifest.destinationIdentity)) {
    return stats;
  }
  try {
    return await readAndVerifyMoveOwnershipProof(destination, manifest.ownershipProof);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  }
  throw createMoveError(
    'ESTALE',
    `Collection move destination has no durable ownership proof: ${destination}`
  );
};

const rollbackPublishedCopy = async (destination, payloadPath, manifest) => {
  if (await lstatIfExists(payloadPath)) {
    throw createMoveError('EEXIST', `Cannot roll back collection move because staging is occupied: ${payloadPath}`);
  }
  await assertMoveDestinationOwned(destination, manifest);
  if (!await moveOwnershipProofExists(destination, manifest.ownershipProof)) {
    await writeMoveOwnershipProof(destination, manifest.ownershipProof);
    await assertMoveDestinationOwned(destination, manifest);
  }
  await verifyDirectorySnapshot(destination, manifest.snapshot, [manifest.ownershipProof.name]);
  await fsPromises.rename(destination, payloadPath);
  await syncDirectories([path.dirname(destination), path.dirname(payloadPath)]);
  await readAndVerifyMoveOwnershipProof(payloadPath, manifest.ownershipProof);
};

const verifyOwnedMoveTombstone = async (
  manifest,
  { allowPartial = false, requireProof = false, allowOriginalMode = false } = {}
) => {
  const tombstoneStats = await lstatBigIntIfExists(manifest.tombstonePath);
  if (!tombstoneStats
    || !tombstoneStats.isDirectory()
    || tombstoneStats.isSymbolicLink()
    || !statIdentityMatches(tombstoneStats, manifest.tombstoneIdentity || manifest.sourceIdentity)) {
    throw createMoveError('ESTALE', `Collection move tombstone was replaced: ${manifest.tombstonePath}`);
  }
  if (requireProof) {
    await readAndVerifyMoveOwnershipProof(manifest.tombstonePath, manifest.ownershipProof);
  }
  const actualMode = Number(tombstoneStats.mode & 0o777n);
  const originalRoot = manifest.snapshot.entries.find((entry) => entry.path === '');
  if (actualMode !== manifest.tombstoneMode && (!allowOriginalMode || actualMode !== originalRoot.mode)) {
    throw createMoveError('EACCES', `Collection move tombstone is not private: ${manifest.tombstonePath}`);
  }
  const expectedSnapshot = withSnapshotRootMode(manifest.snapshot, actualMode);
  if (allowPartial) {
    await verifySourceSubsetSnapshot(
      manifest.tombstonePath,
      expectedSnapshot,
      [manifest.ownershipProof.name]
    );
  } else {
    await verifyCompleteSourceSnapshot(
      manifest.tombstonePath,
      expectedSnapshot,
      [manifest.ownershipProof.name]
    );
  }
  return tombstoneStats;
};

const makeMoveTombstonePrivate = async (manifest) => {
  if (!isWindowsOS()) await fsPromises.chmod(manifest.tombstonePath, manifest.tombstoneMode);
  await syncDirectory(manifest.tombstonePath);
  await syncDirectory(path.dirname(manifest.tombstonePath));
  return verifyOwnedMoveTombstone(manifest, { requireProof: true });
};

const removeOwnedMoveTombstone = async (manifest) => {
  await withMoveCleanupRetry(
    () => fs.remove(manifest.tombstonePath),
    async () => {
      if (await lstatBigIntIfExists(manifest.tombstonePath)) {
        await verifyOwnedMoveTombstone(manifest, { allowPartial: true });
      }
    }
  );
};

const executeCollectionMove = async (
  source,
  destination,
  lockPath,
  sourceStats,
  operationId,
  capability = null
) => {
  const destinationParent = path.dirname(destination);
  const sourceParent = path.dirname(source);
  const stagePath = path.join(lockPath, `stage-${operationId}`);
  const payloadPath = path.join(stagePath, 'payload');
  const tombstonePath = path.join(sourceParent, `.bruno-move-tombstone-${operationId}`);
  const lockIdentity = getStatIdentity(await fsPromises.lstat(lockPath, { bigint: true }));
  let stageStats;
  try {
    await fsPromises.mkdir(stagePath, { mode: 0o700 });
    stageStats = await fsPromises.lstat(stagePath, { bigint: true });
    if (!stageStats.isDirectory() || stageStats.isSymbolicLink()) {
      throw createMoveError('EINVAL', `Invalid collection move stage: ${stagePath}`);
    }
    if (!isWindowsOS()) await assertPrivateMoveLock(stagePath);
  } catch (error) {
    await cleanupMoveBeforeSourceDetach(lockPath, error, lockIdentity, capability);
  }

  const manifest = {
    version: MOVE_JOURNAL_VERSION,
    operationId,
    sequence: 0,
    state: 'prepared',
    source,
    destination,
    stagePath,
    tombstonePath,
    sourceIdentity: getStatIdentity(sourceStats),
    lockIdentity,
    stageIdentity: getStatIdentity(stageStats),
    destinationIdentity: null,
    tombstoneIdentity: null,
    tombstoneMode: isWindowsOS() ? Number(sourceStats.mode & 0o777n) : 0o700,
    ownershipProof: createMoveOwnershipProof(operationId),
    snapshot: null,
    owner: {
      pid: process.pid,
      hostname: os.hostname()
    }
  };
  let directRenameCompleted = false;
  let published = false;
  let sourceDetached = false;
  let tombstoneRemovalStarted = false;

  try {
    await appendMoveJournal(lockPath, manifest, capability);
    await syncDirectory(destinationParent);

    const needsWindowsCopy = isWindowsOS() && !isWSLPath(source) && hasSubDirectories(source);
    if (!needsWindowsCopy) {
      try {
        await writeMoveOwnershipProof(source, manifest.ownershipProof, manifest.sourceIdentity);
        manifest.state = 'rename-pending';
        await appendMoveJournal(lockPath, manifest, capability);
        await renameForMove(source, destination);
        directRenameCompleted = true;
      } catch (error) {
        const canUseCopyFallback = error.code === 'EXDEV'
          || (isWindowsOS() && !isWSLPath(source) && MOVE_RENAME_RETRY_CODES.has(error.code));
        if (!canUseCopyFallback) throw error;
      }

      if (directRenameCompleted) {
        await syncDirectories([sourceParent, destinationParent]);
        const destinationStats = await readAndVerifyMoveOwnershipProof(destination, manifest.ownershipProof);
        manifest.destinationIdentity = getStatIdentity(destinationStats);
        manifest.state = 'renamed';
        await appendMoveJournal(lockPath, manifest, capability);
        await removeMoveOwnershipProof(destination, manifest.ownershipProof);
        await removeMoveLock(lockPath, manifest.lockIdentity, capability);
        return;
      }

      await removeMoveOwnershipProof(source, manifest.ownershipProof);
    }

    const sourceSnapshot = await getDirectorySnapshot(source);
    assertSourceIdentity(await fsPromises.lstat(source, { bigint: true }), manifest.sourceIdentity, source);
    const rootEntry = sourceSnapshot.entries.find((entry) => entry.path === '');
    if (!rootEntry || !statIdentityMatches({
      dev: BigInt(rootEntry.identity.dev),
      ino: BigInt(rootEntry.identity.ino),
      birthtimeNs: BigInt(rootEntry.identity.birthtimeNs)
    }, manifest.sourceIdentity)) {
      throw createMoveError('ESTALE', `Collection source changed during the move: ${source}`);
    }
    await verifyCompleteSourceSnapshot(source, sourceSnapshot);
    manifest.snapshot = sourceSnapshot;
    manifest.state = 'source-verified';
    await appendMoveJournal(lockPath, manifest, capability);

    await fs.copy(source, payloadPath, {
      overwrite: false,
      errorOnExist: true,
      preserveTimestamps: true
    });

    await syncPathTree(payloadPath);
    await syncDirectory(stagePath);
    await verifyDirectorySnapshot(payloadPath, sourceSnapshot);
    await verifyCompleteSourceSnapshot(source, sourceSnapshot);
    await writeMoveOwnershipProof(payloadPath, manifest.ownershipProof);
    manifest.state = 'copy-complete';
    await appendMoveJournal(lockPath, manifest, capability);

    manifest.state = 'publish-pending';
    await appendMoveJournal(lockPath, manifest, capability);
    await renameForMove(payloadPath, destination);
    published = true;
    await syncDirectories([stagePath, destinationParent]);

    const publishedStats = await readAndVerifyMoveOwnershipProof(destination, manifest.ownershipProof);
    await verifyDirectorySnapshot(destination, sourceSnapshot, [manifest.ownershipProof.name]);
    const finalPublishedStats = await readAndVerifyMoveOwnershipProof(destination, manifest.ownershipProof);
    if (!statIdentityMatches(finalPublishedStats, getStatIdentity(publishedStats))) {
      throw createMoveError('ESTALE', `Collection move destination changed during publication: ${destination}`);
    }
    manifest.destinationIdentity = getStatIdentity(publishedStats);
    manifest.state = 'published';
    await appendMoveJournal(lockPath, manifest, capability);
    await verifyCompleteSourceSnapshot(source, sourceSnapshot);
    await assertMoveDestinationOwned(destination, manifest);
    await verifyDirectorySnapshot(destination, sourceSnapshot, [manifest.ownershipProof.name]);

    if (await lstatIfExists(tombstonePath)) {
      throw createMoveError('EEXIST', `Collection move tombstone already exists: ${tombstonePath}`);
    }
    await writeMoveOwnershipProof(source, manifest.ownershipProof, manifest.sourceIdentity);
    await verifyCompleteSourceSnapshot(source, sourceSnapshot, [manifest.ownershipProof.name]);
    manifest.state = 'detach-pending';
    await appendMoveJournal(lockPath, manifest, capability);
    await assertMoveDestinationOwned(destination, manifest);
    await verifyDirectorySnapshot(destination, sourceSnapshot, [manifest.ownershipProof.name]);

    await renameForMove(source, tombstonePath);
    sourceDetached = true;
    await syncDirectory(sourceParent);
    const tombstoneStats = await readAndVerifyMoveOwnershipProof(tombstonePath, manifest.ownershipProof);
    assertSourceIdentity(tombstoneStats, manifest.sourceIdentity, tombstonePath);
    await verifyCompleteSourceSnapshot(tombstonePath, sourceSnapshot, [manifest.ownershipProof.name]);
    await makeMoveTombstonePrivate(manifest);
    manifest.tombstoneIdentity = getStatIdentity(tombstoneStats);
    manifest.state = 'detached';
    await appendMoveJournal(lockPath, manifest, capability);

    await removeMoveOwnershipProof(destination, manifest.ownershipProof);
    await assertMoveDestinationOwned(destination, manifest);
    await verifyDirectorySnapshot(destination, sourceSnapshot);
    await verifyOwnedMoveTombstone(manifest, { requireProof: true });
    manifest.state = 'tombstone-remove-pending';
    await appendMoveJournal(lockPath, manifest, capability);

    tombstoneRemovalStarted = true;
    await removeOwnedMoveTombstone(manifest);
    await syncDirectory(sourceParent);
    manifest.state = 'tombstone-removed';
    await appendMoveJournal(lockPath, manifest, capability);
    await removeMoveLock(lockPath, manifest.lockIdentity, capability);
  } catch (error) {
    if (directRenameCompleted || sourceDetached || tombstoneRemovalStarted) {
      throw moveRecoveryError(error, lockPath);
    }

    const sourceAfterFailure = await lstatBigIntIfExists(source);
    const destinationAfterFailure = await lstatBigIntIfExists(destination);
    const tombstoneAfterFailure = await lstatBigIntIfExists(tombstonePath);
    if (!sourceAfterFailure
      && destinationAfterFailure
      && await moveOwnershipProofExists(destination, manifest.ownershipProof)) {
      throw moveRecoveryError(error, lockPath);
    }
    if (tombstoneAfterFailure
      && statIdentityMatches(tombstoneAfterFailure, manifest.sourceIdentity)
      && await moveOwnershipProofExists(tombstonePath, manifest.ownershipProof)) {
      throw moveRecoveryError(error, lockPath);
    }
    if (published && (!sourceAfterFailure || !statIdentityMatches(sourceAfterFailure, manifest.sourceIdentity))) {
      throw moveRecoveryError(error, lockPath);
    }

    if (published) {
      try {
        await rollbackPublishedCopy(destination, payloadPath, manifest);
        published = false;
      } catch (rollbackError) {
        throw moveRecoveryError(new AggregateError([error, rollbackError], 'Collection move rollback failed'), lockPath);
      }
    }
    try {
      if (sourceAfterFailure && statIdentityMatches(sourceAfterFailure, manifest.sourceIdentity)) {
        await removeMoveOwnershipProof(source, manifest.ownershipProof);
      }
    } catch (proofCleanupError) {
      throw moveRecoveryError(new AggregateError([error, proofCleanupError], 'Collection move proof cleanup failed'), lockPath);
    }
    await cleanupMoveBeforeSourceDetach(lockPath, error, manifest.lockIdentity, capability);
  }
};

const recoverCollectionMove = async (source, destination, lockPath) => {
  const capability = collectionMoveCoordinator.getLockCapability(getMovePathKey(lockPath));
  await assertPrivateMoveLock(lockPath, null, capability);
  const manifest = await readLatestMoveJournal(lockPath, capability);
  validateMoveManifest(manifest, source, destination, lockPath);
  await assertPrivateMoveLock(lockPath, manifest.lockIdentity, capability);
  if (isMoveOwnerActive(manifest)) {
    throw createMoveError('EBUSY', `A collection move to ${destination} is already in progress`);
  }

  const stageStats = await lstatBigIntIfExists(manifest.stagePath);
  if (!stageStats
    || !stageStats.isDirectory()
    || stageStats.isSymbolicLink()
    || !statIdentityMatches(stageStats, manifest.stageIdentity)) {
    throw createMoveError('ESTALE', `Collection move stage was replaced: ${manifest.stagePath}`);
  }

  const payloadPath = path.join(manifest.stagePath, 'payload');
  const sourceParent = path.dirname(source);
  const destinationParent = path.dirname(destination);

  if (!manifest.snapshot) {
    const sourceStats = await lstatBigIntIfExists(source);
    const destinationStats = await lstatBigIntIfExists(destination);
    if (destinationStats) {
      try {
        const ownedDestinationStats = await assertMoveDestinationOwned(destination, manifest, destinationStats);
        await syncDirectories([sourceParent, destinationParent]);
        if (!manifest.destinationIdentity) {
          manifest.destinationIdentity = getStatIdentity(ownedDestinationStats);
          manifest.state = 'renamed';
          await appendMoveJournal(lockPath, manifest, capability);
        }
        await removeMoveOwnershipProof(destination, manifest.ownershipProof);
        await removeMoveLock(lockPath, manifest.lockIdentity, capability);
        return 'completed';
      } catch (error) {
        if (!sourceStats || !statIdentityMatches(sourceStats, manifest.sourceIdentity)) throw error;
      }
    }
    if (sourceStats) {
      assertSourceIdentity(sourceStats, manifest.sourceIdentity, source);
      await removeMoveOwnershipProof(source, manifest.ownershipProof);
      await removeMoveLock(lockPath, manifest.lockIdentity, capability);
      return 'retry';
    }
    throw createMoveError('EIO', `Collection move journal at ${lockPath} cannot be recovered safely`);
  }

  const verifyLiveSource = async (ignoredRootEntries = []) => {
    const sourceStats = await lstatBigIntIfExists(source);
    if (!sourceStats) throw createMoveError('ESTALE', `Collection source is missing during recovery: ${source}`);
    assertSourceIdentity(sourceStats, manifest.sourceIdentity, source);
    await verifyCompleteSourceSnapshot(source, manifest.snapshot, ignoredRootEntries);
    return sourceStats;
  };
  const abortUncommittedMove = async (error) => {
    const sourceStats = await lstatBigIntIfExists(source);
    if (!sourceStats || !statIdentityMatches(sourceStats, manifest.sourceIdentity)) {
      throw moveRecoveryError(error, lockPath);
    }
    try {
      if (await lstatIfExists(destination)) await rollbackPublishedCopy(destination, payloadPath, manifest);
      await removeMoveOwnershipProof(source, manifest.ownershipProof);
      await removeMoveLock(lockPath, manifest.lockIdentity, capability);
    } catch (cleanupError) {
      throw moveRecoveryError(new AggregateError([error, cleanupError], 'Collection move abort cleanup failed'), lockPath);
    }
    throw error;
  };

  let tombstoneStats = await lstatBigIntIfExists(manifest.tombstonePath);
  let sourceDetached = Boolean(tombstoneStats);
  const removalWasJournaled = MOVE_TOMBSTONE_REMOVAL_STATES.has(manifest.state);
  if (tombstoneStats) {
    try {
      tombstoneStats = await verifyOwnedMoveTombstone(manifest, {
        allowPartial: removalWasJournaled,
        requireProof: !removalWasJournaled,
        allowOriginalMode: !MOVE_DETACHED_STATES.has(manifest.state)
      });
    } catch (error) {
      throw moveRecoveryError(error, lockPath);
    }
  } else if (manifest.state === 'detached') {
    throw createMoveError('EIO', `Collection move tombstone is missing before removal was committed: ${manifest.tombstonePath}`);
  } else if (MOVE_DETACHED_STATES.has(manifest.state)) {
    sourceDetached = true;
  }

  let destinationVerified = false;
  let destinationStats = await lstatBigIntIfExists(destination);
  let payloadStats = await lstatBigIntIfExists(payloadPath);
  if (destinationStats) {
    try {
      const ownedDestinationStats = await assertMoveDestinationOwned(destination, manifest, destinationStats);
      await verifyDirectorySnapshot(destination, manifest.snapshot, [manifest.ownershipProof.name]);
      if (!manifest.destinationIdentity) {
        const finalDestinationStats = await readAndVerifyMoveOwnershipProof(destination, manifest.ownershipProof);
        if (!statIdentityMatches(finalDestinationStats, getStatIdentity(ownedDestinationStats))) {
          throw createMoveError('ESTALE', `Collection move destination changed during recovery: ${destination}`);
        }
        manifest.destinationIdentity = getStatIdentity(ownedDestinationStats);
        if (!sourceDetached) manifest.state = 'published';
        await appendMoveJournal(lockPath, manifest, capability);
      }
      destinationVerified = true;
    } catch (error) {
      if (!sourceDetached) await abortUncommittedMove(error);
      throw moveRecoveryError(error, lockPath);
    }
  } else if (payloadStats) {
    try {
      await syncPathTree(payloadPath);
      await syncDirectory(path.dirname(payloadPath));
      await readAndVerifyMoveOwnershipProof(payloadPath, manifest.ownershipProof);
      await verifyDirectorySnapshot(payloadPath, manifest.snapshot, [manifest.ownershipProof.name]);
    } catch (error) {
      if (!sourceDetached) {
        try {
          await verifyLiveSource();
        } catch (sourceError) {
          await abortUncommittedMove(sourceError);
        }
        await removeMoveLock(lockPath, manifest.lockIdentity, capability);
        return 'retry';
      }
      throw moveRecoveryError(error, lockPath);
    }

    if (!sourceDetached) {
      try {
        await verifyLiveSource();
      } catch (error) {
        await abortUncommittedMove(error);
      }
      manifest.state = 'copy-complete';
      await appendMoveJournal(lockPath, manifest, capability);
      manifest.state = 'publish-pending';
      await appendMoveJournal(lockPath, manifest, capability);
    }
    await renameForMove(payloadPath, destination);
    await syncDirectories([path.dirname(payloadPath), destinationParent]);
    const publishedStats = await readAndVerifyMoveOwnershipProof(destination, manifest.ownershipProof);
    await verifyDirectorySnapshot(destination, manifest.snapshot, [manifest.ownershipProof.name]);
    const finalPublishedStats = await readAndVerifyMoveOwnershipProof(destination, manifest.ownershipProof);
    if (!statIdentityMatches(finalPublishedStats, getStatIdentity(publishedStats))) {
      throw createMoveError('ESTALE', `Collection move destination changed during recovery: ${destination}`);
    }
    manifest.destinationIdentity = getStatIdentity(publishedStats);
    if (!sourceDetached) manifest.state = 'published';
    await appendMoveJournal(lockPath, manifest, capability);
    destinationStats = publishedStats;
    payloadStats = null;
    destinationVerified = true;
  } else {
    if (sourceDetached || manifest.state === 'published' || manifest.state === 'detach-pending') {
      throw createMoveError('EIO', `Committed collection destination is missing; recovery journal retained at ${lockPath}`);
    }
    await verifyLiveSource();
    await removeMoveLock(lockPath, manifest.lockIdentity, capability);
    return 'retry';
  }

  if (!destinationVerified) {
    throw createMoveError('EIO', `Collection destination could not be verified; recovery journal retained at ${lockPath}`);
  }

  if (!sourceDetached) {
    try {
      await verifyLiveSource();
      if (manifest.state !== 'published') {
        manifest.state = 'published';
        await appendMoveJournal(lockPath, manifest, capability);
      }
      if (await lstatIfExists(manifest.tombstonePath)) {
        throw createMoveError('EEXIST', `Collection move tombstone already exists: ${manifest.tombstonePath}`);
      }
      if (!await moveOwnershipProofExists(source, manifest.ownershipProof)) {
        await writeMoveOwnershipProof(source, manifest.ownershipProof, manifest.sourceIdentity);
      }
      await verifyLiveSource([manifest.ownershipProof.name]);
      manifest.state = 'detach-pending';
      await appendMoveJournal(lockPath, manifest, capability);
      await assertMoveDestinationOwned(destination, manifest, destinationStats);
      await verifyDirectorySnapshot(destination, manifest.snapshot, [manifest.ownershipProof.name]);
      await renameForMove(source, manifest.tombstonePath);
      sourceDetached = true;
      await syncDirectory(sourceParent);
      tombstoneStats = await readAndVerifyMoveOwnershipProof(manifest.tombstonePath, manifest.ownershipProof);
      assertSourceIdentity(tombstoneStats, manifest.sourceIdentity, manifest.tombstonePath);
      await verifyCompleteSourceSnapshot(
        manifest.tombstonePath,
        manifest.snapshot,
        [manifest.ownershipProof.name]
      );
      await makeMoveTombstonePrivate(manifest);
      manifest.tombstoneIdentity = getStatIdentity(tombstoneStats);
      manifest.state = 'detached';
      await appendMoveJournal(lockPath, manifest, capability);
    } catch (error) {
      const detachedStats = await lstatBigIntIfExists(manifest.tombstonePath);
      if (detachedStats && statIdentityMatches(detachedStats, manifest.sourceIdentity)) {
        throw moveRecoveryError(error, lockPath);
      }
      await abortUncommittedMove(error);
    }
  } else if (tombstoneStats && !manifest.tombstoneIdentity) {
    tombstoneStats = await makeMoveTombstonePrivate(manifest);
    manifest.tombstoneIdentity = getStatIdentity(tombstoneStats);
    manifest.state = 'detached';
    await appendMoveJournal(lockPath, manifest, capability);
  }

  await removeMoveOwnershipProof(destination, manifest.ownershipProof);
  await assertMoveDestinationOwned(destination, manifest);
  await verifyDirectorySnapshot(destination, manifest.snapshot);

  tombstoneStats = await lstatBigIntIfExists(manifest.tombstonePath);
  if (tombstoneStats) {
    try {
      if (!MOVE_TOMBSTONE_REMOVAL_STATES.has(manifest.state)) {
        await verifyOwnedMoveTombstone(manifest, { requireProof: true });
        manifest.state = 'tombstone-remove-pending';
        await appendMoveJournal(lockPath, manifest, capability);
      } else {
        await verifyOwnedMoveTombstone(manifest, { allowPartial: true });
      }
      await removeOwnedMoveTombstone(manifest);
      await syncDirectory(sourceParent);
    } catch (error) {
      throw moveRecoveryError(error, lockPath);
    }
  } else if (!MOVE_TOMBSTONE_REMOVAL_STATES.has(manifest.state)) {
    throw createMoveError('EIO', `Collection move tombstone disappeared before removal was committed: ${manifest.tombstonePath}`);
  }

  manifest.state = 'tombstone-removed';
  await appendMoveJournal(lockPath, manifest, capability);
  await removeMoveLock(lockPath, manifest.lockIdentity, capability);
  return 'completed';
};

const isSameOrChildMovePath = (parentPath, candidatePath) => {
  const parentKey = getMovePathKey(parentPath);
  const candidateKey = getMovePathKey(candidatePath);
  if (parentKey === candidateKey) return true;
  const pathApi = isWindowsOS()
    && (isWindowsStyleMovePath(parentPath) || isWindowsStyleMovePath(candidatePath))
    ? path.win32
    : path;
  const relativePath = pathApi.relative(parentKey, candidateKey);
  return Boolean(
    relativePath
    && relativePath !== '..'
    && !relativePath.startsWith(`..${pathApi.sep}`)
    && !pathApi.isAbsolute(relativePath)
  );
};

const validateCollectionMovePaths = (source, destination) => {
  if (!source || typeof source !== 'string' || !destination || typeof destination !== 'string') {
    throw createMoveError('EINVAL', 'Collection source and destination paths are required');
  }

  const sourcePath = path.resolve(source);
  const destinationPath = path.resolve(destination);
  const sourceName = path.basename(sourcePath);
  const destinationName = path.basename(destinationPath);
  if (!validateName(sourceName)) {
    throw createMoveError('EINVAL', `Invalid collection source name: ${sourceName}`);
  }
  if (!validateName(destinationName)) {
    throw createMoveError('EINVAL', `Invalid collection destination name: ${destinationName}`);
  }
  if (getMovePathKey(sourcePath) === getMovePathKey(destinationPath)) {
    throw createMoveError('EINVAL', 'Collection source and destination must be different');
  }

  if (isSameOrChildMovePath(sourcePath, destinationPath)) {
    throw createMoveError('EINVAL', 'Collection destination cannot be inside the source directory');
  }
  return { sourcePath, destinationPath };
};

const createPrivateMoveLock = async (lockPath) => {
  await fsPromises.mkdir(lockPath, { mode: 0o700 });
  const lockStats = await fsPromises.lstat(lockPath, { bigint: true });
  const lockIdentity = getStatIdentity(lockStats);
  let capability = null;
  try {
    if (isWindowsOS()) {
      capability = createMoveLockCapability(lockPath);
      collectionMoveCoordinator.setLockCapability(getMovePathKey(lockPath), capability);
      await writeMoveLockChallenge(lockPath, capability);
    }
    await assertPrivateMoveLock(lockPath, lockIdentity, capability);
    return capability;
  } catch (error) {
    collectionMoveCoordinator.removeLockCapability(getMovePathKey(lockPath));
    try {
      const currentStats = await lstatBigIntIfExists(lockPath);
      if (currentStats && statIdentityMatches(currentStats, lockIdentity)) {
        const entries = await fsPromises.readdir(lockPath);
        if (entries.some((entry) => entry !== MOVE_LOCK_CHALLENGE)) {
          throw createMoveError('ESTALE', `New collection move lock was modified: ${lockPath}`);
        }
        if (entries.includes(MOVE_LOCK_CHALLENGE)) {
          await fsPromises.unlink(path.join(lockPath, MOVE_LOCK_CHALLENGE));
        }
        await fsPromises.rmdir(lockPath);
        await syncDirectory(path.dirname(lockPath));
      }
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], `Collection move lock creation failed at ${lockPath}`);
    }
    throw error;
  }
};

/**
 * Move a collection directory without exposing an unverified fallback copy.
 * The return value remains Promise<void>; interrupted journaled moves are resumed
 * when this utility is called again with the same source and destination.
 */
const moveCollectionDirectory = async (source, destination) => {
  const { sourcePath, destinationPath } = validateCollectionMovePaths(source, destination);
  const destinationKey = getMovePathKey(destinationPath);
  if (!collectionMoveCoordinator.acquireDestination(destinationKey)) {
    throw createMoveError('EBUSY', `A collection move to ${destinationPath} is already in progress`);
  }

  let operationId;
  try {
    const destinationParent = path.dirname(destinationPath);
    await fsPromises.mkdir(destinationParent, { recursive: true });
    const lockPath = getMoveLockPath(destinationPath);
    let lockCreated = false;
    let executionStarted = false;
    let capability = null;

    try {
      capability = await createPrivateMoveLock(lockPath);
      lockCreated = true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const recoveryResult = await recoverCollectionMove(sourcePath, destinationPath, lockPath);
      if (recoveryResult === 'completed') return;
      capability = await createPrivateMoveLock(lockPath);
      lockCreated = true;
    }

    try {
      await assertPrivateMoveLock(lockPath, null, capability);
      if (await lstatIfExists(destinationPath)) throw destinationExistsError(destinationPath);
      const sourceStats = await fsPromises.lstat(sourcePath, { bigint: true });
      if (!sourceStats.isDirectory() || sourceStats.isSymbolicLink()) {
        throw createMoveError('EINVAL', `Collection source is not a directory: ${sourcePath}`);
      }
      const sourceRealPath = await fsPromises.realpath(sourcePath);
      const destinationParentRealPath = await fsPromises.realpath(destinationParent);
      const destinationRealPath = path.join(destinationParentRealPath, path.basename(destinationPath));
      if (isSameOrChildMovePath(sourceRealPath, destinationRealPath)) {
        throw createMoveError('EINVAL', 'Collection destination cannot resolve inside the source directory');
      }

      operationId = randomUUID();
      collectionMoveCoordinator.addOperation(operationId);
      executionStarted = true;
      await executeCollectionMove(
        sourcePath,
        destinationPath,
        lockPath,
        sourceStats,
        operationId,
        capability
      );
    } catch (error) {
      if (lockCreated && !executionStarted && !error.recoveryJournalPath) {
        await cleanupMoveBeforeSourceDetach(lockPath, error, null, capability);
      }
      throw error;
    }
  } finally {
    if (operationId) collectionMoveCoordinator.removeOperation(operationId);
    collectionMoveCoordinator.releaseDestination(destinationKey);
  }
};

/**
 * Checks if a file is larger than a given threshold.
 * @param {string} filePath - The path to the file.
 * @param {number} threshold - The threshold in bytes. Default is 10MB.
 * @returns {boolean} True if the file is larger than the threshold, false otherwise.
 */
const isLargeFile = (filePath, threshold = 10 * 1024 * 1024) => {
  if (!isFile(filePath)) {
    throw new Error(`File ${filePath} is not a file`);
  }

  const size = fs.statSync(filePath).size;

  return size > threshold;
};

const isDotEnvFile = (pathname, collectionPath) => {
  const dirname = path.dirname(pathname);
  const basename = path.basename(pathname);

  return path.normalize(dirname) === path.normalize(collectionPath) && basename === '.env';
};

const isValidDotEnvFilename = (filename) => {
  if (!filename || typeof filename !== 'string') return false;
  const basename = path.basename(filename);
  if (basename !== filename) return false;
  return basename === '.env' || (basename.startsWith('.env.') && /^\.env\.[a-zA-Z0-9._-]+$/.test(basename));
};

const isBrunoConfigFile = (pathname, collectionPath) => {
  const dirname = path.dirname(pathname);
  const basename = path.basename(pathname);

  return path.normalize(dirname) === path.normalize(collectionPath) && basename === 'bruno.json';
};

const isBruEnvironmentConfig = (pathname, collectionPath) => {
  const dirname = path.dirname(pathname);
  const envDirectory = path.join(collectionPath, 'environments');
  const basename = path.basename(pathname);

  return path.normalize(dirname) === path.normalize(envDirectory) && hasBruExtension(basename);
};

const isCollectionRootBruFile = (pathname, collectionPath) => {
  const dirname = path.dirname(pathname);
  const basename = path.basename(pathname);

  return path.normalize(dirname) === path.normalize(collectionPath) && basename === 'collection.bru';
};

const scanForBrunoFiles = async (dir) => {
  const brunoFolders = [];

  const scanDir = (currentDir) => {
    const files = fs.readdirSync(currentDir);

    if (files && files.length) {
      files.forEach((file) => {
        const fullPath = path.join(currentDir, file);
        const stat = fs.statSync(fullPath);

        if (stat.isDirectory()) {
          if (['node_modules', '.git'].includes(file)) {
            return;
          }
          scanDir(fullPath);
        } else if ((file === 'bruno.json' || file === 'opencollection.yml') && !brunoFolders.includes(currentDir)) {
          brunoFolders.push(currentDir);
        }
      });
    }
  };

  scanDir(dir);
  return brunoFolders;
};

const posixifyPath = (p) => (p ? p.replace(/\\/g, '/') : p);

module.exports = {
  DEFAULT_GITIGNORE,
  posixifyPath,
  isValidPathname,
  exists,
  isSymbolicLink,
  isFile,
  isDirectory,
  isValidCollectionDirectory,
  normalizeAndResolvePath,
  isWSLPath,
  normalizeWSLPath,
  writeFile,
  withFileLock,
  hasJsonExtension,
  hasBruExtension,
  hasRequestExtension,
  createDirectory,
  browseDirectory,
  browseDirectories,
  browseFiles,
  chooseFileToSave,
  searchForFiles,
  searchForRequestFiles,
  sanitizeName,
  isWindowsOS,
  safeToRename,
  validateName,
  isWindowsReservedDeviceName,
  hasSubDirectories,
  getCollectionStats,
  sizeInMB,
  safeWriteFile,
  safeWriteFileSync,
  copyPath,
  removePath,
  getMovePathKey,
  getMoveLockPath,
  moveCollectionDirectory,
  isLargeFile,
  generateUniqueName,
  getCollectionFormat,
  isDotEnvFile,
  isValidDotEnvFilename,
  isBrunoConfigFile,
  isBruEnvironmentConfig,
  isCollectionRootBruFile,
  scanForBrunoFiles
};
