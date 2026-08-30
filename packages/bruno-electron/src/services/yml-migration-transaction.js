const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');
const { syncDirectory } = require('../utils/directory-sync');

// Pure filesystem transaction shared by app and IPC collection flows.

const MANIFEST_VERSION = 1;
const MANIFEST_PREFIX = 'manifest-';
const TRANSACTION_PREFIX = 'migration-';
const INTENT_SUFFIX = '.intent.json';
const INTENT_VERSION = 1;
const SIMULATED_CRASH_CODE = 'BRUNO_YML_SIMULATED_CRASH';
const CREATED_IN_PROCESS = Symbol('created-in-process');
const recoveryDeferralStorage = new AsyncLocalStorage();
const activeRecoveryDeferrals = new Map();
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
// Conversion retains outputs until publication, so cap both individual payloads
// and the total live set independently of UI-side collection warnings.
const DEFAULT_MIGRATION_SIZE_LIMITS = Object.freeze({
  maxSourceFileBytes: 5 * 1024 * 1024,
  maxTotalSourceBytes: 20 * 1024 * 1024,
  maxOutputFileBytes: 10 * 1024 * 1024,
  maxTotalOutputBytes: 40 * 1024 * 1024,
  maxInventoryEntries: 100000,
  maxInventoryDepth: 64
});

// Manifest versions are immutable files. Recovery rolls initialized/staged/
// published/prepared transactions back, while ready-to-commit is a durable
// forward point written only after the remapped snapshot has persisted.

const normalizeForComparison = (pathname) => (
  process.platform === 'win32' ? pathname.toLowerCase() : pathname
);

const recoveryDeferralKey = (collectionPathname) => normalizeForComparison(path.resolve(collectionPathname));

const recoveryIsDeferredFor = (collectionPathname, transactionId) => {
  const deferral = recoveryDeferralStorage.getStore();
  return Boolean(
    deferral
    && deferral.active
    && deferral.transactionId === transactionId
    && recoveryDeferralKey(deferral.collectionPathname) === recoveryDeferralKey(collectionPathname)
    && activeRecoveryDeferrals.get(recoveryDeferralKey(collectionPathname)) === deferral
  );
};

const sha256 = (content) => crypto.createHash('sha256').update(content).digest('hex');

const lstatOrNull = async (pathname) => {
  try {
    return await fs.promises.lstat(pathname, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
};

const statsType = (stats) => {
  if (stats.isFile()) return 'file';
  if (stats.isDirectory()) return 'directory';
  if (stats.isSymbolicLink()) return 'symlink';
  return 'other';
};

const identityFromStats = (stats) => ({
  type: statsType(stats),
  dev: stats.dev.toString(),
  ino: stats.ino.toString(),
  size: stats.size.toString(),
  mode: stats.mode.toString(),
  mtimeNs: (stats.mtimeNs ?? BigInt(Math.trunc(Number(stats.mtimeMs) * 1e6))).toString(),
  birthtimeNs: (stats.birthtimeNs ?? BigInt(Math.trunc(Number(stats.birthtimeMs) * 1e6))).toString()
});

const identitiesMatch = (left, right) => Boolean(
  left
  && right
  && left.type === right.type
  && left.dev === right.dev
  && left.ino === right.ino
  && (!left.birthtimeNs || !right.birthtimeNs || left.birthtimeNs === right.birthtimeNs)
  && (
    left.type === 'directory'
    || (left.size === right.size && left.mtimeNs === right.mtimeNs)
  )
);

const entryIdentitiesMatch = (left, right) => {
  if (
    !left
    || !right
    || left.type !== right.type
    || left.dev !== right.dev
    || left.ino !== right.ino
  ) return false;
  if (left.ino !== '0') return true;
  if (left.birthtimeNs && right.birthtimeNs) return left.birthtimeNs === right.birthtimeNs;
  return left.size === right.size && left.mtimeNs === right.mtimeNs;
};

const assertHandleOwnsPath = async (handle, pathname, expectedIdentity = null) => {
  const handleStats = await handle.stat({ bigint: true });
  assertExpectedType(pathname, handleStats, 'file');
  const pathStats = await fs.promises.lstat(pathname, { bigint: true });
  assertExpectedType(pathname, pathStats, 'file');
  const handleIdentity = identityFromStats(handleStats);
  const pathIdentity = identityFromStats(pathStats);
  if (expectedIdentity && !identitiesMatch(handleIdentity, expectedIdentity)) {
    const error = new Error(`Migration-owned file changed through its open handle: ${pathname}`);
    error.code = 'ESTALE';
    throw error;
  }
  if (!entryIdentitiesMatch(handleIdentity, pathIdentity)) {
    const error = new Error(`Migration path no longer names the opened file: ${pathname}`);
    error.code = 'ESTALE';
    throw error;
  }
  return { handleIdentity, pathIdentity };
};

const resolveSizeLimits = (overrides = {}) => {
  const limits = { ...DEFAULT_MIGRATION_SIZE_LIMITS, ...overrides };
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`Invalid YML migration size limit: ${name}`);
    }
  }
  return limits;
};

const assertFileSizeWithinLimit = (pathname, size, limit, kind) => {
  const bytes = typeof size === 'bigint' ? size : BigInt(size);
  if (bytes > BigInt(limit)) {
    throw new Error(`${kind} exceeds the ${limit}-byte migration limit: ${pathname}`);
  }
  return Number(bytes);
};

const assertAggregateSizeWithinLimit = (total, limit, kind) => {
  if (total > limit) {
    throw new Error(`${kind} exceed the ${limit}-byte aggregate migration limit`);
  }
};

const migrationInventoryLimitError = (message) => {
  const error = new Error(message);
  error.code = 'YML_MIGRATION_INVENTORY_LIMIT';
  return error;
};

const relativePathDepth = (relativePath) => (
  relativePath === '.' ? 0 : relativePath.split(/[\\/]/).filter(Boolean).length
);

const readHandleBounded = async (handle, pathname, maxBytes, checkCancelled = () => {}) => {
  const chunks = [];
  let totalBytes = 0;
  while (true) {
    checkCancelled();
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1 - totalBytes));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, totalBytes);
    checkCancelled();
    if (bytesRead === 0) break;
    totalBytes += bytesRead;
    if (totalBytes > maxBytes) {
      throw new Error(`Migration file exceeds the ${maxBytes}-byte read limit: ${pathname}`);
    }
    chunks.push(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
  }
  return Buffer.concat(chunks, totalBytes);
};

const assertExpectedType = (pathname, stats, type) => {
  if (stats.isSymbolicLink()) {
    throw new Error(`Migration does not allow symbolic links or junctions: ${pathname}`);
  }
  if ((type === 'file' && !stats.isFile()) || (type === 'directory' && !stats.isDirectory())) {
    throw new Error(`Migration expected a ${type}: ${pathname}`);
  }
};

const assertIdentity = async (pathname, expectedIdentity, type = expectedIdentity?.type) => {
  const stats = await lstatOrNull(pathname);
  if (!stats) {
    const error = new Error(`Migration path disappeared: ${pathname}`);
    error.code = 'ENOENT';
    throw error;
  }
  assertExpectedType(pathname, stats, type);
  const identity = identityFromStats(stats);
  if (!identitiesMatch(identity, expectedIdentity)) {
    throw new Error(`Migration path changed after validation: ${pathname}`);
  }
  return identity;
};

const pinCollectionRoot = async (collectionPathname) => {
  const resolvedPath = path.resolve(collectionPathname);
  const stats = await fs.promises.lstat(resolvedPath, { bigint: true });
  assertExpectedType(resolvedPath, stats, 'directory');
  return {
    collectionPathname: resolvedPath,
    rootIdentity: identityFromStats(stats)
  };
};

const toRelativePath = (rootPath, pathname) => {
  const relativePath = path.relative(rootPath, pathname);
  if (!relativePath || path.isAbsolute(relativePath) || relativePath.split(path.sep).includes('..')) {
    throw new Error(`Migration path is outside its transaction root: ${pathname}`);
  }
  return relativePath;
};

const resolveRelativePath = (rootPath, relativePath) => {
  if (
    typeof relativePath !== 'string'
    || !relativePath
    || path.isAbsolute(relativePath)
    || relativePath.split(/[\\/]/).includes('..')
  ) {
    throw new Error('Migration manifest contains an invalid relative path');
  }
  const resolvedPath = path.resolve(rootPath, relativePath);
  if (path.relative(rootPath, resolvedPath).split(path.sep).includes('..')) {
    throw new Error('Migration manifest path escapes its root');
  }
  return resolvedPath;
};

const inspectCollectionTree = async (
  collectionPathname,
  expectedRootIdentity = null,
  sizeLimitOverrides = {},
  {
    checkCancelled = () => {},
    faultInjector = null
  } = {}
) => {
  const injectFault = async (point, details = {}) => {
    if (faultInjector) await faultInjector(point, details);
  };
  const sizeLimits = resolveSizeLimits(sizeLimitOverrides);
  checkCancelled();
  const { collectionPathname: resolvedPath, rootIdentity } = await pinCollectionRoot(collectionPathname);
  checkCancelled();
  if (expectedRootIdentity && !identitiesMatch(rootIdentity, expectedRootIdentity)) {
    throw new Error('Collection root changed while preparing migration');
  }

  const directories = [];
  const files = new Map();
  let entriesCount = 0;
  let maxDepth = 0;

  const visit = async (entryPath, relativePath, depth) => {
    checkCancelled();
    await injectFault('before-inventory-entry', {
      pathname: entryPath,
      relativePath,
      depth,
      entriesCount
    });
    checkCancelled();
    if (depth > sizeLimits.maxInventoryDepth) {
      throw migrationInventoryLimitError(
        `Migration inventory exceeds the maximum depth of ${sizeLimits.maxInventoryDepth}: ${entryPath}`
      );
    }
    entriesCount++;
    if (entriesCount > sizeLimits.maxInventoryEntries) {
      throw migrationInventoryLimitError(
        `Migration inventory exceeds the ${sizeLimits.maxInventoryEntries}-entry limit`
      );
    }
    maxDepth = Math.max(maxDepth, depth);

    const stats = await fs.promises.lstat(entryPath, { bigint: true });
    checkCancelled();
    if (stats.isSymbolicLink()) {
      throw new Error(`Migration does not allow symbolic links or junctions: ${entryPath}`);
    }
    if (stats.isDirectory()) {
      directories.push({ relativePath, identity: identityFromStats(stats) });
      const entries = [];
      const directory = await fs.promises.opendir(entryPath);
      for await (const entry of directory) {
        checkCancelled();
        if (entries.length >= sizeLimits.maxInventoryEntries - entriesCount) {
          throw migrationInventoryLimitError(
            `Migration inventory exceeds the ${sizeLimits.maxInventoryEntries}-entry limit`
          );
        }
        entries.push(entry.name);
      }
      entries.sort((left, right) => left.localeCompare(right));
      for (const entry of entries) {
        checkCancelled();
        const childRelativePath = relativePath === '.' ? entry : path.join(relativePath, entry);
        await visit(path.join(entryPath, entry), childRelativePath, depth + 1);
      }
    } else if (stats.isFile()) {
      const extension = path.extname(entryPath);
      if (extension.toLowerCase() === '.bru' && extension !== '.bru') {
        const error = new Error(`Migration requires lowercase .bru source extensions: ${entryPath}`);
        error.code = 'YML_MIGRATION_UNSUPPORTED_EXTENSION_CASE';
        throw error;
      }
      files.set(relativePath, {
        pathname: entryPath,
        relativePath,
        identity: identityFromStats(stats),
        sha256: null,
        backupRelativePath: null,
        backupIdentity: null,
        backupSha256: null
      });
    } else if (path.extname(entryPath).toLowerCase() === '.bru') {
      throw new Error(`Migration source is not a regular file: ${entryPath}`);
    }
    await injectFault('after-inventory-entry', {
      pathname: entryPath,
      relativePath,
      depth,
      entriesCount
    });
    checkCancelled();
  };

  await visit(resolvedPath, '.', 0);
  checkCancelled();
  await assertIdentity(resolvedPath, rootIdentity, 'directory');

  const openCollectionRecord = files.get('opencollection.yml');
  if (openCollectionRecord) {
    throw new Error('Collection is already in YML format');
  }

  const configSource = files.get('bruno.json');
  if (!configSource) {
    throw new Error(`No collection configuration found at: ${resolvedPath}`);
  }

  const bruSources = [...files.values()]
    .filter(({ pathname }) => path.extname(pathname) === '.bru')
    .sort((left, right) => left.relativePath.localeCompare(right.relativePath));

  const sources = [...bruSources, configSource];
  let totalSourceBytes = 0;
  for (const source of sources) {
    checkCancelled();
    totalSourceBytes += assertFileSizeWithinLimit(
      source.pathname,
      BigInt(source.identity.size),
      sizeLimits.maxSourceFileBytes,
      'Migration source file'
    );
    assertAggregateSizeWithinLimit(
      totalSourceBytes,
      sizeLimits.maxTotalSourceBytes,
      'Migration source files'
    );
  }

  return {
    collectionPathname: resolvedPath,
    rootIdentity,
    directories,
    configSource,
    bruSources,
    sources,
    totalSourceBytes,
    sizeLimits,
    inventory: { entriesCount, maxDepth }
  };
};

const readPinnedFile = async (
  source,
  maxBytes = DEFAULT_MIGRATION_SIZE_LIMITS.maxSourceFileBytes,
  checkCancelled = () => {}
) => {
  checkCancelled();
  assertFileSizeWithinLimit(source.pathname, BigInt(source.identity.size), maxBytes, 'Migration source file');
  await assertIdentity(source.pathname, source.identity, 'file');
  checkCancelled();
  const handle = await fs.promises.open(source.pathname, 'r');
  try {
    const openedStats = await handle.stat({ bigint: true });
    assertFileSizeWithinLimit(source.pathname, openedStats.size, maxBytes, 'Migration source file');
    const openedIdentity = identityFromStats(openedStats);
    if (!identitiesMatch(openedIdentity, source.identity)) {
      throw new Error(`Migration source changed before it could be read: ${source.pathname}`);
    }
    const content = await readHandleBounded(handle, source.pathname, maxBytes, checkCancelled);
    const finalIdentity = identityFromStats(await handle.stat({ bigint: true }));
    if (!identitiesMatch(finalIdentity, source.identity)) {
      throw new Error(`Migration source changed while it was being read: ${source.pathname}`);
    }
    await assertIdentity(source.pathname, source.identity, 'file');
    checkCancelled();
    source.sha256 = sha256(content);
    return content;
  } finally {
    await handle.close();
  }
};

const assertPinnedFileContent = async (
  source,
  maxBytes = DEFAULT_MIGRATION_SIZE_LIMITS.maxSourceFileBytes,
  checkCancelled = () => {}
) => {
  const expectedDigest = source.sha256;
  const content = await readPinnedFile(source, maxBytes, checkCancelled);
  const digest = sha256(content);
  if (expectedDigest && digest !== expectedDigest) {
    throw new Error(`Migration source content changed after validation: ${source.pathname}`);
  }
  source.sha256 = digest;
  return content;
};

const directoryPathForRecord = (collectionPathname, record) => (
  record.relativePath === '.' ? collectionPathname : resolveRelativePath(collectionPathname, record.relativePath)
);

const assertPinnedInspection = async (
  inspection,
  { verifySourceContent = false, checkCancelled = () => {} } = {}
) => {
  checkCancelled();
  await assertIdentity(inspection.collectionPathname, inspection.rootIdentity, 'directory');
  for (const directory of inspection.directories) {
    checkCancelled();
    await assertIdentity(directoryPathForRecord(inspection.collectionPathname, directory), directory.identity, 'directory');
  }
  for (const source of inspection.sources) {
    checkCancelled();
    if (verifySourceContent) {
      await assertPinnedFileContent(source, inspection.sizeLimits.maxSourceFileBytes, checkCancelled);
    } else {
      await assertIdentity(source.pathname, source.identity, 'file');
    }
  }
};

const writeExclusiveFile = async (pathname, content, mode = 0o600) => {
  const handle = await fs.promises.open(pathname, 'wx', mode);
  try {
    await handle.writeFile(content);
    await handle.sync();
  } finally {
    await handle.close();
  }
  const stats = await fs.promises.lstat(pathname, { bigint: true });
  assertExpectedType(pathname, stats, 'file');
  return identityFromStats(stats);
};

const transactionKey = (collectionPathname) => sha256(normalizeForComparison(path.resolve(collectionPathname)));

const getTransactionPath = (backupRootDir, collectionPathname) => (
  path.join(path.resolve(backupRootDir), `${TRANSACTION_PREFIX}${transactionKey(collectionPathname)}`)
);

const getIntentPath = (transactionPath) => `${transactionPath}${INTENT_SUFFIX}`;

const ensureBackupRoot = async (backupRootDir) => {
  const resolvedPath = path.resolve(backupRootDir);
  await fs.promises.mkdir(resolvedPath, { recursive: true, mode: 0o700 });
  const stats = await fs.promises.lstat(resolvedPath, { bigint: true });
  assertExpectedType(resolvedPath, stats, 'directory');
  return resolvedPath;
};

const ensurePrivateDirectory = async (
  rootPath,
  directoryPath,
  injectFault = async () => {},
  faultDetails = {}
) => {
  const relativePath = path.relative(rootPath, directoryPath);
  if (path.isAbsolute(relativePath) || relativePath.split(path.sep).includes('..')) {
    throw new Error(`Private migration directory escapes its root: ${directoryPath}`);
  }
  let currentPath = rootPath;
  for (const segment of relativePath ? relativePath.split(path.sep) : []) {
    const parentPath = currentPath;
    currentPath = path.join(currentPath, segment);
    let stats = await lstatOrNull(currentPath);
    if (!stats) {
      await injectFault('before-mkdir', { ...faultDetails, pathname: currentPath });
      await fs.promises.mkdir(currentPath, { mode: 0o700 });
      await syncDirectory(parentPath);
      stats = await fs.promises.lstat(currentPath, { bigint: true });
      await injectFault('after-mkdir', { ...faultDetails, pathname: currentPath });
    }
    assertExpectedType(currentPath, stats, 'directory');
  }
  return currentPath;
};

const manifestFilename = (sequence) => `${MANIFEST_PREFIX}${String(sequence).padStart(8, '0')}.json`;

const publishAtomicFile = async ({
  finalPath,
  content,
  mode = 0o600,
  temporaryName,
  injectFault = async () => {},
  faultDetails = {},
  onPublished = () => {}
}) => {
  const parentPath = path.dirname(finalPath);
  const temporaryPath = path.join(parentPath, temporaryName);
  let temporaryIdentity;
  try {
    await injectFault('before-write', { ...faultDetails, pathname: temporaryPath });
    temporaryIdentity = await writeExclusiveFile(temporaryPath, content, mode);
    await injectFault('after-write', { ...faultDetails, pathname: temporaryPath });
    if (await lstatOrNull(finalPath)) {
      const error = new Error(`Migration metadata already exists: ${finalPath}`);
      error.code = 'EEXIST';
      throw error;
    }
    await injectFault('before-rename', {
      ...faultDetails,
      sourcePath: temporaryPath,
      targetPath: finalPath
    });
    await assertIdentity(temporaryPath, temporaryIdentity, 'file');
    await fs.promises.rename(temporaryPath, finalPath);
    await syncDirectory(parentPath);
    const finalIdentity = identityFromStats(await fs.promises.lstat(finalPath, { bigint: true }));
    onPublished(finalIdentity);
    await injectFault('after-rename', {
      ...faultDetails,
      sourcePath: temporaryPath,
      targetPath: finalPath
    });
    return finalIdentity;
  } catch (error) {
    if (error.code !== SIMULATED_CRASH_CODE && temporaryIdentity) {
      try {
        const temporaryStats = await lstatOrNull(temporaryPath);
        if (temporaryStats && identitiesMatch(identityFromStats(temporaryStats), temporaryIdentity)) {
          await fs.promises.unlink(temporaryPath);
          await syncDirectory(parentPath);
        }
      } catch (_) {}
    }
    throw error;
  }
};

const persistManifest = async (transactionPath, manifest, injectFault = async () => {}) => {
  await assertIdentity(transactionPath, manifest.transactionIdentity, 'directory');
  const sequence = (manifest.sequence || 0) + 1;
  const nextManifest = { ...manifest, sequence };
  const manifestPath = path.join(transactionPath, manifestFilename(sequence));
  const serializedManifest = `${JSON.stringify(nextManifest, null, 2)}\n`;
  if (Buffer.byteLength(serializedManifest, 'utf8') > MAX_MANIFEST_BYTES) {
    throw new Error(`YML migration manifest exceeds the ${MAX_MANIFEST_BYTES}-byte limit`);
  }
  await publishAtomicFile({
    finalPath: manifestPath,
    content: serializedManifest,
    temporaryName: `.manifest-${String(sequence).padStart(8, '0')}-${manifest.transactionId}-${crypto.randomBytes(4).toString('hex')}.tmp`,
    injectFault,
    faultDetails: { operation: 'manifest', sequence, phase: manifest.phase },
    onPublished: () => Object.assign(manifest, nextManifest)
  });
};

const readVerifiedFile = async (
  pathname,
  expectedIdentity = null,
  maxBytes = DEFAULT_MIGRATION_SIZE_LIMITS.maxTotalOutputBytes,
  checkCancelled = () => {}
) => {
  checkCancelled();
  const stats = await lstatOrNull(pathname);
  if (!stats) return null;
  assertExpectedType(pathname, stats, 'file');
  assertFileSizeWithinLimit(pathname, stats.size, maxBytes, 'Migration metadata file');
  const identity = identityFromStats(stats);
  if (expectedIdentity && !identitiesMatch(identity, expectedIdentity)) {
    throw new Error(`Migration-owned file changed: ${pathname}`);
  }
  const handle = await fs.promises.open(pathname, 'r');
  try {
    const openedStats = await handle.stat({ bigint: true });
    assertFileSizeWithinLimit(pathname, openedStats.size, maxBytes, 'Migration metadata file');
    const openedIdentity = identityFromStats(openedStats);
    if (!identitiesMatch(openedIdentity, identity)) {
      throw new Error(`Migration-owned file changed before it could be read: ${pathname}`);
    }
    const content = await readHandleBounded(handle, pathname, maxBytes, checkCancelled);
    const finalIdentity = identityFromStats(await handle.stat({ bigint: true }));
    if (!identitiesMatch(finalIdentity, identity)) {
      throw new Error(`Migration-owned file changed while it was being read: ${pathname}`);
    }
    await assertIdentity(pathname, identity, 'file');
    return { content, identity };
  } finally {
    await handle.close();
  }
};

const readLatestManifest = async (transactionPath) => {
  const entries = await fs.promises.readdir(transactionPath);
  const manifestNames = entries
    .filter((name) => new RegExp(`^${MANIFEST_PREFIX}\\d{8}\\.json$`).test(name))
    .sort()
    .reverse();

  for (const name of manifestNames) {
    const manifestPath = path.join(transactionPath, name);
    try {
      const stats = await fs.promises.lstat(manifestPath, { bigint: true });
      assertExpectedType(manifestPath, stats, 'file');
      const manifestFile = await readVerifiedFile(manifestPath, identityFromStats(stats), MAX_MANIFEST_BYTES);
      if (!manifestFile) continue;
      const manifest = JSON.parse(manifestFile.content.toString('utf8'));
      if (manifest.version !== MANIFEST_VERSION) {
        throw new Error(`Unsupported YML migration manifest version in ${manifestPath}`);
      }
      const expectedSequence = Number(name.slice(MANIFEST_PREFIX.length, -'.json'.length));
      if (manifest.sequence !== expectedSequence) {
        throw new Error(`YML migration manifest sequence does not match its filename: ${manifestPath}`);
      }
      return manifest;
    } catch (error) {
      // Immutable manifests are atomically renamed only after their contents are
      // durable. A missing newest entry can be raced by cleanup; every other error
      // means the latest recovery state is unavailable and must fail closed.
      if (error.code === 'ENOENT') continue;
      throw new Error(`Failed to read latest YML migration manifest: ${manifestPath}`, { cause: error });
    }
  }
  throw new Error(`No valid YML migration manifest found in ${transactionPath}`);
};

const createDurableIntent = async ({
  transactionPath,
  collectionPathname,
  rootIdentity,
  transactionId,
  stageName,
  injectFault,
  onDurable = () => {}
}) => {
  const intentPath = getIntentPath(transactionPath);
  const intent = {
    version: INTENT_VERSION,
    state: 'active',
    transactionId,
    transactionName: path.basename(transactionPath),
    collectionPathname,
    rootIdentity,
    stageName,
    transactionIdentity: null
  };
  let intentRecord;
  const identity = await publishAtomicFile({
    finalPath: intentPath,
    content: `${JSON.stringify(intent, null, 2)}\n`,
    temporaryName: `.${path.basename(transactionPath)}-intent-${transactionId}.tmp`,
    injectFault,
    faultDetails: { operation: 'intent', phase: 'initialize' },
    onPublished: (publishedIdentity) => {
      intentRecord = { intent, intentPath, identity: publishedIdentity };
      onDurable(intentRecord);
    }
  });
  return intentRecord || { intent, intentPath, identity };
};

const readDurableIntent = async (transactionPath) => {
  const intentPath = getIntentPath(transactionPath);
  const stats = await lstatOrNull(intentPath);
  if (!stats) return null;
  assertExpectedType(intentPath, stats, 'file');
  const file = await readVerifiedFile(intentPath, identityFromStats(stats), MAX_MANIFEST_BYTES);
  if (!file) return null;
  let intent;
  try {
    intent = JSON.parse(file.content.toString('utf8'));
  } catch (error) {
    throw new Error(`Invalid YML migration intent: ${intentPath}`, { cause: error });
  }
  return { intent, intentPath, identity: file.identity };
};

const validateIntent = (intent, transactionPath, collectionPathname, rootIdentity) => {
  if (intent.version !== INTENT_VERSION) throw new Error('Unsupported YML migration intent version');
  if (normalizeForComparison(path.resolve(intent.collectionPathname)) !== normalizeForComparison(collectionPathname)) {
    throw new Error('YML migration intent belongs to a different collection');
  }
  if (!identitiesMatch(intent.rootIdentity, rootIdentity)) {
    throw new Error('Collection root identity does not match the interrupted migration intent');
  }
  if (intent.transactionName !== path.basename(transactionPath)) {
    throw new Error('YML migration intent contains an invalid transaction directory');
  }
  if (typeof intent.transactionId !== 'string' || !/^[a-f0-9]{32}$/.test(intent.transactionId)) {
    throw new Error('YML migration intent contains an invalid transaction ID');
  }
  if (
    intent.stageName !== `.bruno-yml-stage-${intent.transactionId}`
    || path.basename(intent.stageName) !== intent.stageName
  ) {
    throw new Error('YML migration intent contains an invalid staging directory');
  }
  if (!['active', 'committed', 'rolled-back', 'discarded'].includes(intent.state || 'active')) {
    throw new Error('YML migration intent contains an invalid state');
  }
  if ((intent.state || 'active') !== 'active' && !intent.transactionIdentity) {
    throw new Error('Final YML migration intent is missing its transaction identity');
  }
  if ((intent.state || 'active') !== 'active') {
    if (
      !intent.stage
      || intent.stage.name !== intent.stageName
      || path.basename(intent.stage.name) !== intent.stage.name
    ) {
      throw new Error('Final YML migration intent contains invalid staging cleanup metadata');
    }
    if (
      intent.rollbackStage
      && (
        intent.rollbackStage.name !== `.bruno-yml-rollback-${intent.transactionId}`
        || path.basename(intent.rollbackStage.name) !== intent.rollbackStage.name
      )
    ) {
      throw new Error('Final YML migration intent contains invalid rollback cleanup metadata');
    }
  }
};

const persistFinalIntent = async (intentRecord, state, manifest) => {
  if (!intentRecord) return;
  const nextIntent = {
    ...intentRecord.intent,
    state,
    transactionIdentity: manifest.transactionIdentity,
    stage: manifest.stage,
    rollbackStage: manifest.rollbackStage
  };
  const temporaryPath = path.join(
    path.dirname(intentRecord.intentPath),
    `.${path.basename(intentRecord.intentPath)}-${crypto.randomBytes(4).toString('hex')}.tmp`
  );
  let temporaryIdentity;
  try {
    temporaryIdentity = await writeExclusiveFile(temporaryPath, `${JSON.stringify(nextIntent, null, 2)}\n`);
    await assertIdentity(intentRecord.intentPath, intentRecord.identity, 'file');
    await assertIdentity(temporaryPath, temporaryIdentity, 'file');
    await fs.promises.rename(temporaryPath, intentRecord.intentPath);
    await syncDirectory(path.dirname(intentRecord.intentPath));
    intentRecord.intent = nextIntent;
    intentRecord.identity = identityFromStats(
      await fs.promises.lstat(intentRecord.intentPath, { bigint: true })
    );
  } catch (error) {
    if (temporaryIdentity) {
      const stats = await lstatOrNull(temporaryPath).catch(() => null);
      if (stats && identitiesMatch(identityFromStats(stats), temporaryIdentity)) {
        await fs.promises.unlink(temporaryPath).catch(() => {});
      }
    }
    throw error;
  }
};

const removeOwnedFile = async (pathname, expectedIdentity) => {
  const stats = await lstatOrNull(pathname);
  if (!stats) return;
  assertExpectedType(pathname, stats, 'file');
  if (!expectedIdentity || !identitiesMatch(identityFromStats(stats), expectedIdentity)) {
    throw new Error(`Migration-owned file changed: ${pathname}`);
  }
  await fs.promises.unlink(pathname);
  await syncDirectory(path.dirname(pathname));
};

const removeIntentUpdateTemps = async (intentPath) => {
  const directoryPath = path.dirname(intentPath);
  const prefix = `.${path.basename(intentPath)}-`;
  const names = (await fs.promises.readdir(directoryPath)).filter((name) => (
    name.startsWith(prefix) && /^[a-f0-9]{8}\.tmp$/.test(name.slice(prefix.length))
  ));
  for (const name of names) {
    const pathname = path.join(directoryPath, name);
    const stats = await fs.promises.lstat(pathname, { bigint: true });
    assertExpectedType(pathname, stats, 'file');
    await removeOwnedFile(pathname, identityFromStats(stats));
  }
};

const validateManifest = async (manifest, transactionPath, collectionPathname, rootIdentity) => {
  if (manifest.version !== MANIFEST_VERSION) throw new Error('Unsupported YML migration manifest version');
  if (!['initialized', 'staged', 'published', 'prepared', 'ready-to-commit', 'rolling-back'].includes(manifest.phase)) {
    throw new Error('YML migration manifest contains an invalid phase');
  }
  if (normalizeForComparison(path.resolve(manifest.collectionPathname)) !== normalizeForComparison(collectionPathname)) {
    throw new Error('YML migration manifest belongs to a different collection');
  }
  if (!identitiesMatch(manifest.rootIdentity, rootIdentity)) {
    throw new Error('Collection root identity does not match the interrupted migration');
  }
  if (typeof manifest.transactionId !== 'string' || !/^[a-f0-9]{32}$/.test(manifest.transactionId)) {
    throw new Error('YML migration manifest contains an invalid transaction ID');
  }
  if (
    !manifest.stage
    || manifest.stage.name !== `.bruno-yml-stage-${manifest.transactionId}`
    || path.basename(manifest.stage.name) !== manifest.stage.name
  ) {
    throw new Error('YML migration manifest contains an invalid staging directory');
  }
  if (
    manifest.rollbackStage
    && (
      manifest.rollbackStage.name !== `.bruno-yml-rollback-${manifest.transactionId}`
      || path.basename(manifest.rollbackStage.name) !== manifest.rollbackStage.name
    )
  ) {
    throw new Error('YML migration manifest contains an invalid rollback directory');
  }
  await assertIdentity(transactionPath, manifest.transactionIdentity, 'directory');

  if (!Array.isArray(manifest.directories) || !Array.isArray(manifest.sources) || !Array.isArray(manifest.targets)) {
    throw new Error('YML migration manifest contains invalid file records');
  }
  if (manifest.sourceRemovalVersion !== undefined && manifest.sourceRemovalVersion !== 1) {
    throw new Error('YML migration manifest contains an unsupported source-removal version');
  }
  if (manifest.legacyAuthority !== undefined) {
    const authority = manifest.legacyAuthority;
    if (
      !authority
      || authority.version !== 1
      || authority.relativePath !== 'bruno.json'
      || !Number.isSafeInteger(authority.sourceIndex)
      || authority.sourceIndex < 0
      || authority.sourceIndex >= manifest.sources.length
      || manifest.sources[authority.sourceIndex]?.relativePath !== authority.relativePath
      || !['pending', 'intent', 'quarantined'].includes(authority.state)
      || (authority.state === 'quarantined'
        && manifest.sources[authority.sourceIndex]?.removal?.state !== 'moved')
      || (manifest.phase === 'ready-to-commit' && authority.state !== 'quarantined')
    ) {
      throw new Error('YML migration manifest contains invalid legacy-authority state');
    }
  }
  manifest.sizeLimits = resolveSizeLimits(manifest.sizeLimits);
  if (!manifest.inventory) {
    const recordedPaths = [
      ...manifest.directories.map((record) => record.relativePath),
      ...manifest.sources.map((record) => record.relativePath),
      ...manifest.targets.map((record) => record.relativePath)
    ];
    manifest.inventory = {
      entriesCount: manifest.directories.length + manifest.sources.length,
      maxDepth: recordedPaths.reduce((maximum, relativePath) => (
        Math.max(maximum, relativePathDepth(relativePath))
      ), 0)
    };
  }
  if (
    !manifest.inventory
    || !Number.isSafeInteger(manifest.inventory.entriesCount)
    || manifest.inventory.entriesCount < manifest.directories.length + manifest.sources.length
    || manifest.inventory.entriesCount > manifest.sizeLimits.maxInventoryEntries
    || !Number.isSafeInteger(manifest.inventory.maxDepth)
    || manifest.inventory.maxDepth < 0
    || manifest.inventory.maxDepth > manifest.sizeLimits.maxInventoryDepth
  ) {
    throw new Error('YML migration manifest contains invalid inventory bounds');
  }

  for (const directory of manifest.directories) {
    resolveRelativePath(collectionPathname, directory.relativePath === '.' ? 'placeholder' : directory.relativePath);
    if (relativePathDepth(directory.relativePath) > manifest.sizeLimits.maxInventoryDepth) {
      throw new Error('YML migration manifest directory exceeds its inventory depth limit');
    }
  }
  let totalSourceBytes = 0;
  for (let index = 0; index < manifest.sources.length; index++) {
    const source = manifest.sources[index];
    resolveRelativePath(collectionPathname, source.relativePath);
    if (relativePathDepth(source.relativePath) > manifest.sizeLimits.maxInventoryDepth) {
      throw new Error('YML migration manifest source exceeds its inventory depth limit');
    }
    totalSourceBytes += assertFileSizeWithinLimit(
      source.relativePath,
      BigInt(source.identity.size),
      manifest.sizeLimits.maxSourceFileBytes,
      'Migration manifest source file'
    );
    assertAggregateSizeWithinLimit(
      totalSourceBytes,
      manifest.sizeLimits.maxTotalSourceBytes,
      'Migration manifest source files'
    );
    if (source.sha256 && !/^[a-f0-9]{64}$/.test(source.sha256)) {
      throw new Error('YML migration manifest contains an invalid source digest');
    }
    if (source.backupRelativePath) resolveRelativePath(transactionPath, source.backupRelativePath);
    if (source.backupIdentity) {
      assertFileSizeWithinLimit(
        source.relativePath,
        BigInt(source.backupIdentity.size),
        manifest.sizeLimits.maxSourceFileBytes,
        'Migration manifest backup file'
      );
    }
    if (source.removal) validateSourceRemovalRecord(manifest, source, index);
    if (source.restoreTarget) {
      if (source.restoreTarget.relativePath !== source.relativePath) {
        throw new Error('YML migration manifest contains an invalid restored source path');
      }
      if (source.restoreTarget.mode === undefined) {
        source.restoreTarget.mode = Number(BigInt(source.identity.mode) & 0o777n);
      }
      if (
        !Number.isInteger(source.restoreTarget.mode)
        || source.restoreTarget.mode < 0
        || source.restoreTarget.mode > 0o777
      ) {
        throw new Error('YML migration manifest contains an invalid restored source mode');
      }
      validatePublicationRecord(manifest, source.restoreTarget);
      publicationTemporaryPath(manifest, source.restoreTarget);
    }
  }
  let totalOutputBytes = 0;
  for (const target of manifest.targets) {
    resolveRelativePath(collectionPathname, target.relativePath);
    if (relativePathDepth(target.relativePath) > manifest.sizeLimits.maxInventoryDepth) {
      throw new Error('YML migration manifest target exceeds its inventory depth limit');
    }
    const targetSize = BigInt((target.stagedIdentity || target.identity).size);
    totalOutputBytes += assertFileSizeWithinLimit(
      target.relativePath,
      targetSize,
      manifest.sizeLimits.maxOutputFileBytes,
      'Migration manifest output file'
    );
    assertAggregateSizeWithinLimit(
      totalOutputBytes,
      manifest.sizeLimits.maxTotalOutputBytes,
      'Migration manifest output files'
    );
    if (!/^[a-f0-9]{64}$/.test(target.sha256)) {
      throw new Error('YML migration manifest contains an invalid output digest');
    }
    validatePublicationRecord(manifest, target);
    publicationTemporaryPath(manifest, target);
  }
  if (manifest.snapshot?.relativePath) {
    resolveRelativePath(transactionPath, manifest.snapshot.relativePath);
    assertFileSizeWithinLimit(
      manifest.snapshot.relativePath,
      BigInt(manifest.snapshot.identity.size),
      MAX_MANIFEST_BYTES,
      'YML migration snapshot backup'
    );
  }
};

const pathDigest = async (pathname, expectedIdentity = null, checkCancelled = () => {}) => {
  const file = await readVerifiedFile(
    pathname,
    expectedIdentity,
    DEFAULT_MIGRATION_SIZE_LIMITS.maxTotalOutputBytes,
    checkCancelled
  );
  return file ? sha256(file.content) : null;
};

const removeOwnedDirectory = async (pathname, expectedIdentity = null) => {
  const stats = await lstatOrNull(pathname);
  if (!stats) return;
  assertExpectedType(pathname, stats, 'directory');
  if (!expectedIdentity) {
    throw new Error(`Migration-owned directory identity was not recorded: ${pathname}`);
  }
  if (expectedIdentity && !identitiesMatch(identityFromStats(stats), expectedIdentity)) {
    throw new Error(`Migration-owned directory changed: ${pathname}`);
  }
  await fs.promises.rm(pathname, {
    recursive: true,
    force: false,
    maxRetries: 3,
    retryDelay: 50
  });
  await syncDirectory(path.dirname(pathname));
};

const assertManifestTreePinned = async (manifest, checkCancelled = () => {}) => {
  checkCancelled();
  await assertIdentity(manifest.collectionPathname, manifest.rootIdentity, 'directory');
  for (const directory of manifest.directories || []) {
    checkCancelled();
    const directoryPath = directory.relativePath === '.'
      ? manifest.collectionPathname
      : resolveRelativePath(manifest.collectionPathname, directory.relativePath);
    await assertIdentity(directoryPath, directory.identity, 'directory');
  }
};

const restoreFileMode = async (sourcePath, mode) => {
  if (process.platform === 'win32') return;
  await fs.promises.chmod(sourcePath, mode);
};

const restoreSourceMode = async (sourcePath, source) => {
  const originalMode = Number(BigInt(source.identity.mode) & 0o777n);
  await restoreFileMode(sourcePath, originalMode);
};

const hardLinkIsUnsupported = (error) => (
  ['EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM'].includes(error.code)
);

const writeAll = async (handle, buffer, length) => {
  let offset = 0;
  while (offset < length) {
    const { bytesWritten } = await handle.write(buffer, offset, length - offset, null);
    if (bytesWritten === 0) throw new Error('Migration copy made no forward progress');
    offset += bytesWritten;
  }
};

const copyBetweenOpenHandles = async ({
  sourceHandle,
  sourcePath,
  sourceIdentity,
  targetHandle,
  targetPath,
  maxBytes,
  expectedSha256,
  checkCancelled = () => {}
}) => {
  const expectedBytes = assertFileSizeWithinLimit(
    sourcePath,
    BigInt(sourceIdentity.size),
    maxBytes,
    'Migration copy source'
  );
  const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(expectedBytes, 1)));
  const hash = crypto.createHash('sha256');
  let copiedBytes = 0;
  await targetHandle.truncate(0);
  while (true) {
    checkCancelled();
    const { bytesRead } = await sourceHandle.read(buffer, 0, buffer.length, copiedBytes);
    checkCancelled();
    if (bytesRead === 0) break;
    if (copiedBytes + bytesRead > maxBytes) {
      throw new Error(`Migration copy exceeds the ${maxBytes}-byte limit: ${sourcePath}`);
    }
    let written = 0;
    while (written < bytesRead) {
      const result = await targetHandle.write(
        buffer,
        written,
        bytesRead - written,
        copiedBytes + written
      );
      if (result.bytesWritten === 0) throw new Error('Migration copy made no forward progress');
      written += result.bytesWritten;
    }
    hash.update(buffer.subarray(0, bytesRead));
    copiedBytes += bytesRead;
  }
  if (copiedBytes !== expectedBytes) throw new Error(`Migration copy source size changed: ${sourcePath}`);
  if (hash.digest('hex') !== expectedSha256) {
    throw new Error(`Migration copy source content changed: ${sourcePath}`);
  }
  const finalSourceIdentity = identityFromStats(await sourceHandle.stat({ bigint: true }));
  if (!identitiesMatch(finalSourceIdentity, sourceIdentity)) {
    throw new Error(`Migration copy source changed while being read: ${sourcePath}`);
  }
  await targetHandle.sync();
  const targetStats = await targetHandle.stat({ bigint: true });
  if (targetStats.size !== BigInt(expectedBytes)) {
    throw new Error(`Migration copy target size changed: ${targetPath}`);
  }
};

const copyForExclusiveRename = async ({
  sourcePath,
  sourceIdentity,
  temporaryPath,
  mode,
  publication,
  manifest,
  transactionPath,
  maxBytes,
  expectedSha256,
  injectFault,
  details,
  checkCancelled = () => {}
}) => {
  const targetHandle = await fs.promises.open(temporaryPath, 'wx', mode);
  let sourceHandle;
  try {
    publication.temporaryEntryIdentity = identityFromStats(await targetHandle.stat({ bigint: true }));
    publication.state = 'copying';
    await persistManifest(transactionPath, manifest, injectFault);
    await injectFault('before-copy', { ...details, sourcePath, targetPath: temporaryPath });

    sourceHandle = await fs.promises.open(sourcePath, 'r');
    const openedSourceIdentity = identityFromStats(await sourceHandle.stat({ bigint: true }));
    if (!identitiesMatch(openedSourceIdentity, sourceIdentity)) {
      throw new Error(`Migration copy source changed: ${sourcePath}`);
    }
    const expectedBytes = assertFileSizeWithinLimit(
      sourcePath,
      BigInt(sourceIdentity.size),
      maxBytes,
      'Migration copy source'
    );
    const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(expectedBytes, 1)));
    let copiedBytes = 0;
    while (true) {
      checkCancelled();
      const { bytesRead } = await sourceHandle.read(buffer, 0, buffer.length, null);
      checkCancelled();
      if (bytesRead === 0) break;
      copiedBytes += bytesRead;
      if (copiedBytes > maxBytes) {
        throw new Error(`Migration copy exceeds the ${maxBytes}-byte limit: ${sourcePath}`);
      }
      await writeAll(targetHandle, buffer, bytesRead);
    }
    if (copiedBytes !== expectedBytes) throw new Error(`Migration copy source size changed: ${sourcePath}`);
    const finalSourceIdentity = identityFromStats(await sourceHandle.stat({ bigint: true }));
    if (!identitiesMatch(finalSourceIdentity, sourceIdentity)) {
      throw new Error(`Migration copy source changed while being read: ${sourcePath}`);
    }
    await targetHandle.sync();
    publication.temporaryIdentity = identityFromStats(await targetHandle.stat({ bigint: true }));
  } finally {
    await sourceHandle?.close();
    await targetHandle.close();
  }

  await syncDirectory(path.dirname(temporaryPath));
  if ((await pathDigest(temporaryPath, publication.temporaryIdentity)) !== expectedSha256) {
    throw new Error(`Migration copy failed verification: ${temporaryPath}`);
  }
  publication.state = 'copy-ready';
  await persistManifest(transactionPath, manifest, injectFault);
  await injectFault('after-copy', { ...details, sourcePath, targetPath: temporaryPath });
};

const publishFileNoReplace = async ({
  manifest,
  transactionPath,
  target,
  sourcePath,
  sourceIdentity,
  targetPath,
  mode,
  maxBytes,
  injectFault = async () => {},
  details = {},
  checkCancelled = () => {}
}) => {
  checkCancelled();
  target.stagedIdentity = target.stagedIdentity || sourceIdentity;
  target.publication = { method: 'link', state: 'intent' };
  await persistManifest(transactionPath, manifest, injectFault);

  await injectFault('before-link', { ...details, sourcePath, targetPath });
  try {
    await fs.promises.link(sourcePath, targetPath);
  } catch (error) {
    if (!hardLinkIsUnsupported(error)) throw error;
    target.publication = null;
  }
  if (target.publication) {
    const identity = identityFromStats(await fs.promises.lstat(targetPath, { bigint: true }));
    if (!identitiesMatch(identity, sourceIdentity)) {
      throw new Error(`Published migration target has the wrong identity: ${targetPath}`);
    }
    await syncDirectory(path.dirname(targetPath));
    target.identity = identity;
    target.publication.state = 'complete';
    target[CREATED_IN_PROCESS] = true;
    await persistManifest(transactionPath, manifest, injectFault);
    await injectFault('after-link', { ...details, sourcePath, targetPath });
    return;
  }

  const targetDirectory = path.dirname(targetPath);
  const temporaryName = `.bruno-yml-copy-${manifest.transactionId}-${String(details.index ?? 0).padStart(8, '0')}.tmp`;
  const temporaryPath = path.join(targetDirectory, temporaryName);
  target.publication = {
    method: 'copy-rename',
    state: 'copy-intent',
    temporaryName,
    temporaryEntryIdentity: null,
    temporaryIdentity: null,
    reservationIdentity: null
  };
  await persistManifest(transactionPath, manifest, injectFault);
  await copyForExclusiveRename({
    sourcePath,
    sourceIdentity,
    temporaryPath,
    mode,
    publication: target.publication,
    manifest,
    transactionPath,
    maxBytes,
    expectedSha256: target.sha256,
    injectFault,
    details,
    checkCancelled
  });

  target.publication.state = 'reservation-intent';
  await persistManifest(transactionPath, manifest, injectFault);
  await injectFault('before-write', { ...details, operation: 'target-reservation', pathname: targetPath });
  const reservationHandle = await fs.promises.open(targetPath, 'wx+', mode);
  target[CREATED_IN_PROCESS] = true;
  try {
    await reservationHandle.sync();
    target.publication.reservationIdentity = identityFromStats(await reservationHandle.stat({ bigint: true }));
    await syncDirectory(targetDirectory);
    target.publication.state = 'reserved';
    await persistManifest(transactionPath, manifest, injectFault);
    await injectFault('after-write', { ...details, operation: 'target-reservation', pathname: targetPath });
    await assertHandleOwnsPath(reservationHandle, targetPath, target.publication.reservationIdentity);

    const publicationHandle = await fs.promises.open(temporaryPath, 'r');
    try {
      const openedTemporaryIdentity = identityFromStats(await publicationHandle.stat({ bigint: true }));
      if (!identitiesMatch(openedTemporaryIdentity, target.publication.temporaryIdentity)) {
        throw new Error(`Migration copy staging file changed before publication: ${temporaryPath}`);
      }
      await assertIdentity(temporaryPath, openedTemporaryIdentity, 'file');
      target.publication.state = 'publishing';
      await persistManifest(transactionPath, manifest, injectFault);

      // Pathname rename cannot conditionally replace an exact reservation on all
      // supported filesystems. Keep the reservation open and write through that
      // handle instead, so a racing replacement is never touched.
      await assertHandleOwnsPath(reservationHandle, targetPath, target.publication.reservationIdentity);
      await injectFault('before-rename', { ...details, sourcePath: temporaryPath, targetPath });
      await injectFault('before-reservation-publish', { ...details, sourcePath: temporaryPath, targetPath });
      await copyBetweenOpenHandles({
        sourceHandle: publicationHandle,
        sourcePath: temporaryPath,
        sourceIdentity: openedTemporaryIdentity,
        targetHandle: reservationHandle,
        targetPath,
        maxBytes,
        expectedSha256: target.sha256,
        checkCancelled
      });
    } finally {
      await publicationHandle.close();
    }

    const { pathIdentity: publishedIdentity } = await assertHandleOwnsPath(
      reservationHandle,
      targetPath
    );
    const publishedFile = await readVerifiedFile(targetPath, publishedIdentity, maxBytes, checkCancelled);
    if (!publishedFile || sha256(publishedFile.content) !== target.sha256) {
      throw new Error(`Copied migration target failed publication verification: ${targetPath}`);
    }
    target.identity = publishedIdentity;
    target.publication.state = 'complete';
    target[CREATED_IN_PROCESS] = true;
    await persistManifest(transactionPath, manifest, injectFault);
    await assertHandleOwnsPath(reservationHandle, targetPath);
    await injectFault('after-reservation-publish', { ...details, sourcePath: temporaryPath, targetPath });
  } finally {
    await reservationHandle.close();
  }
  await removePublicationTemporary(manifest, target);
  await injectFault('after-rename', { ...details, sourcePath: temporaryPath, targetPath });
};

const ensureRollbackStage = async (manifest, transactionPath, injectFault = async () => {}) => {
  if (!manifest.rollbackStage) {
    manifest.rollbackStage = {
      name: `.bruno-yml-rollback-${manifest.transactionId}`,
      identity: null
    };
  }
  if (manifest.phase !== 'rolling-back') {
    manifest.phase = 'rolling-back';
    await persistManifest(transactionPath, manifest, injectFault);
  }

  const stagePath = path.join(manifest.collectionPathname, manifest.rollbackStage.name);
  let stats = await lstatOrNull(stagePath);
  if (!stats) {
    if (manifest.rollbackStage.identity) return stagePath;
    await injectFault('before-mkdir', { operation: 'rollback-staging', pathname: stagePath });
    await fs.promises.mkdir(stagePath, { mode: 0o700 });
    await syncDirectory(manifest.collectionPathname);
    stats = await fs.promises.lstat(stagePath, { bigint: true });
    await injectFault('after-mkdir', { operation: 'rollback-staging', pathname: stagePath });
  } else if (!manifest.rollbackStage.identity) {
    assertExpectedType(stagePath, stats, 'directory');
    if ((await fs.promises.readdir(stagePath)).length > 0) {
      throw new Error('YML migration rollback staging directory was populated before its identity was durable');
    }
  }
  assertExpectedType(stagePath, stats, 'directory');
  const identity = identityFromStats(stats);
  if (manifest.rollbackStage.identity && !identitiesMatch(identity, manifest.rollbackStage.identity)) {
    throw new Error('YML migration rollback staging directory changed');
  }
  if (!manifest.rollbackStage.identity) {
    manifest.rollbackStage.identity = identity;
    await persistManifest(transactionPath, manifest, injectFault);
  }
  return stagePath;
};

function validateSourceRemovalRecord(manifest, source, index) {
  const removal = source.removal;
  const expectedName = `.removed-${String(index).padStart(8, '0')}`;
  if (
    !removal
    || removal.name !== expectedName
    || path.basename(removal.name) !== removal.name
    || !['intent', 'moved'].includes(removal.state)
    || (removal.state === 'moved' && !removal.identity)
    || (removal.state === 'moved' && !/^[a-f0-9]{64}$/.test(removal.sha256 || ''))
    || (removal.state === 'moved' && (!Number.isInteger(removal.mode) || removal.mode < 0 || removal.mode > 0o777))
  ) {
    throw new Error('YML migration manifest contains invalid source-removal state');
  }
  return path.join(manifest.collectionPathname, manifest.stage.name, removal.name);
}

const movePinnedSourceToStage = async ({
  manifest,
  transactionPath,
  source,
  index,
  maxBytes,
  injectFault,
  checkCancelled
}) => {
  const sourcePath = resolveRelativePath(manifest.collectionPathname, source.relativePath);
  const removalPath = validateSourceRemovalRecord(manifest, source, index);
  if (await lstatOrNull(removalPath)) {
    throw new Error(`Migration source-removal staging path already exists: ${removalPath}`);
  }

  const sourceHandle = await fs.promises.open(sourcePath, 'r');
  try {
    const openedIdentity = identityFromStats(await sourceHandle.stat({ bigint: true }));
    if (!identitiesMatch(openedIdentity, source.identity)) {
      throw new Error(`Migration source changed before removal: ${sourcePath}`);
    }
    await injectFault('before-source-remove', { index, sourcePath, removalPath });
    checkCancelled();

    const contentBeforeMove = await readHandleBounded(sourceHandle, sourcePath, maxBytes, checkCancelled);
    const stableIdentity = identityFromStats(await sourceHandle.stat({ bigint: true }));
    if (!identitiesMatch(stableIdentity, source.identity) || sha256(contentBeforeMove) !== source.sha256) {
      throw new Error(`Migration source changed before removal: ${sourcePath}`);
    }
    await assertHandleOwnsPath(sourceHandle, sourcePath, source.identity);

    // The post-check hook exercises the only meaningful rename race. The rename
    // may move a racing entry, but the open handle below proves which entry moved
    // before the transaction accepts deletion.
    await injectFault('before-source-move', { index, sourcePath, removalPath });
    await fs.promises.rename(sourcePath, removalPath);
    await syncDirectory(path.dirname(sourcePath));
    if (path.dirname(sourcePath) !== path.dirname(removalPath)) {
      await syncDirectory(path.dirname(removalPath));
    }
    await injectFault('after-source-move', { index, sourcePath, removalPath });
    checkCancelled();

    const { handleIdentity, pathIdentity } = await assertHandleOwnsPath(sourceHandle, removalPath);
    const movedContent = await readHandleBounded(sourceHandle, removalPath, maxBytes, checkCancelled);
    const finalIdentity = identityFromStats(await sourceHandle.stat({ bigint: true }));
    if (
      !identitiesMatch(finalIdentity, handleIdentity)
      || !entryIdentitiesMatch(finalIdentity, pathIdentity)
      || sha256(movedContent) !== source.sha256
    ) {
      throw new Error(`Migration source changed at removal: ${sourcePath}`);
    }

    source.removal.state = 'moved';
    source.removal.identity = pathIdentity;
    source.removal.sha256 = source.sha256;
    source.removal.mode = Number(BigInt(pathIdentity.mode) & 0o777n);
    await persistManifest(transactionPath, manifest, injectFault);
    await assertHandleOwnsPath(sourceHandle, removalPath);
  } finally {
    await sourceHandle.close();
  }
};

const readStableFileRecord = async (pathname, maxBytes) => {
  const stats = await lstatOrNull(pathname);
  if (!stats) return null;
  assertExpectedType(pathname, stats, 'file');
  const identity = identityFromStats(stats);
  const file = await readVerifiedFile(pathname, identity, maxBytes);
  if (!file) return null;
  return {
    pathname,
    identity: file.identity,
    sha256: sha256(file.content),
    mode: Number(BigInt(file.identity.mode) & 0o777n)
  };
};

const restoreSource = async ({ manifest, transactionPath, source, index, injectFault }) => {
  const sourcePath = resolveRelativePath(manifest.collectionPathname, source.relativePath);
  const maxBytes = manifest.sizeLimits?.maxSourceFileBytes
    || DEFAULT_MIGRATION_SIZE_LIMITS.maxSourceFileBytes;

  if (source.restoreTarget) {
    await reconcileTargetPublication(manifest, transactionPath, source.restoreTarget);
    const restored = await readStableFileRecord(sourcePath, maxBytes);
    if (
      restored
      && source.restoreTarget.identity
      && identitiesMatch(restored.identity, source.restoreTarget.identity)
      && restored.sha256 === source.restoreTarget.sha256
    ) {
      await removePublicationTemporary(manifest, source.restoreTarget);
      await restoreFileMode(sourcePath, source.restoreTarget.mode);
      return;
    }
    await removePublicationTemporary(manifest, source.restoreTarget);
  }

  const removalPath = source.removal
    ? validateSourceRemovalRecord(manifest, source, index)
    : null;
  const removed = removalPath ? await readStableFileRecord(removalPath, maxBytes) : null;
  const current = await readStableFileRecord(sourcePath, maxBytes);
  if (current) {
    if (current.sha256 === source.sha256) {
      if (identitiesMatch(current.identity, source.identity)) await restoreSourceMode(sourcePath, source);
      return;
    }
    if (removed && current.sha256 === removed.sha256) return;
    throw new Error(`Cannot restore migration source over an unknown file: ${sourcePath}`);
  }

  let restoreFrom = removed;
  if (!restoreFrom) {
    if (!source.backupRelativePath || !source.backupIdentity || !source.backupSha256) {
      throw new Error(`Migration backup is unavailable for ${sourcePath}`);
    }
    const backupPath = resolveRelativePath(transactionPath, source.backupRelativePath);
    const backupDigest = await pathDigest(backupPath, source.backupIdentity);
    if (backupDigest !== source.backupSha256 || backupDigest !== source.sha256) {
      throw new Error(`Migration backup verification failed for ${sourcePath}`);
    }
    restoreFrom = {
      pathname: backupPath,
      identity: source.backupIdentity,
      sha256: source.sha256,
      mode: Number(BigInt(source.identity.mode) & 0o777n)
    };
  }

  source.restoreTarget = {
    relativePath: source.relativePath,
    stagedIdentity: restoreFrom.identity,
    identity: null,
    sha256: restoreFrom.sha256,
    mode: restoreFrom.mode,
    publication: null
  };
  await publishFileNoReplace({
    manifest,
    transactionPath,
    target: source.restoreTarget,
    sourcePath: restoreFrom.pathname,
    sourceIdentity: restoreFrom.identity,
    targetPath: sourcePath,
    mode: restoreFrom.mode,
    maxBytes,
    injectFault,
    details: { operation: 'source-restore', index }
  });
  const restoredDigest = await pathDigest(sourcePath);
  if (restoredDigest !== restoreFrom.sha256) {
    throw new Error(`Restored migration source failed verification: ${sourcePath}`);
  }
  await restoreFileMode(sourcePath, restoreFrom.mode);
  await syncDirectory(path.dirname(sourcePath));
};

function validatePublicationRecord(manifest, target) {
  const publication = target.publication;
  if (!publication) return;
  const states = publication.method === 'link'
    ? ['intent', 'complete']
    : ['copy-intent', 'copying', 'copy-ready', 'reservation-intent', 'reserved', 'publishing', 'complete'];
  if (!['link', 'copy-rename'].includes(publication.method) || !states.includes(publication.state)) {
    throw new Error('YML migration manifest contains invalid publication state');
  }
  if (!target.stagedIdentity || (publication.state === 'complete' && !target.identity)) {
    throw new Error('YML migration manifest publication identity is incomplete');
  }
  if (publication.method === 'copy-rename') publicationTemporaryPath(manifest, target);
}

function publicationTemporaryPath(manifest, target) {
  if (target.publication?.method !== 'copy-rename') return null;
  const expectedName = new RegExp(`^\\.bruno-yml-copy-${manifest.transactionId}-\\d{8}\\.tmp$`);
  if (
    typeof target.publication.temporaryName !== 'string'
    || !expectedName.test(target.publication.temporaryName)
    || path.basename(target.publication.temporaryName) !== target.publication.temporaryName
  ) {
    throw new Error('YML migration manifest contains an invalid copy staging file');
  }
  const targetPath = resolveRelativePath(manifest.collectionPathname, target.relativePath);
  return path.join(path.dirname(targetPath), target.publication.temporaryName);
}

async function removePublicationTemporary(manifest, target) {
  const temporaryPath = publicationTemporaryPath(manifest, target);
  if (!temporaryPath) return;
  const stats = await lstatOrNull(temporaryPath);
  if (!stats) return;
  assertExpectedType(temporaryPath, stats, 'file');
  const actualIdentity = identityFromStats(stats);
  const expectedIdentity = target.publication.temporaryIdentity;
  const expectedEntryIdentity = target.publication.temporaryEntryIdentity;
  if (
    !(expectedIdentity && identitiesMatch(actualIdentity, expectedIdentity))
    && !(expectedEntryIdentity && entryIdentitiesMatch(actualIdentity, expectedEntryIdentity))
  ) {
    throw new Error(`Migration copy staging file changed: ${temporaryPath}`);
  }
  await fs.promises.unlink(temporaryPath);
  await syncDirectory(path.dirname(temporaryPath));
}

async function reconcileTargetPublication(manifest, transactionPath, target) {
  const publication = target.publication;
  if (!publication || publication.state === 'complete') return;
  if (publication.method === 'copy-rename') {
    const temporaryPath = publicationTemporaryPath(manifest, target);
    const temporaryStats = await lstatOrNull(temporaryPath);
    if (temporaryStats) {
      assertExpectedType(temporaryPath, temporaryStats, 'file');
      const temporaryIdentity = identityFromStats(temporaryStats);
      if (!publication.temporaryEntryIdentity && publication.state === 'copy-intent') {
        publication.temporaryEntryIdentity = temporaryIdentity;
        await persistManifest(transactionPath, manifest);
      } else if (
        !(publication.temporaryIdentity && identitiesMatch(temporaryIdentity, publication.temporaryIdentity))
        && !(publication.temporaryEntryIdentity
          && entryIdentitiesMatch(temporaryIdentity, publication.temporaryEntryIdentity))
      ) {
        throw new Error(`Migration copy staging file changed: ${temporaryPath}`);
      }
    }
  }
  const targetPath = resolveRelativePath(manifest.collectionPathname, target.relativePath);
  const stats = await lstatOrNull(targetPath);
  if (!stats) return;
  assertExpectedType(targetPath, stats, 'file');
  const identity = identityFromStats(stats);

  if (
    publication.method === 'link'
    && identitiesMatch(identity, target.stagedIdentity || target.identity)
    && (await pathDigest(targetPath, identity)) === target.sha256
  ) {
    target.identity = identity;
    publication.state = 'complete';
    await persistManifest(transactionPath, manifest);
    return;
  }

  if (
    publication.method === 'copy-rename'
    && publication.temporaryIdentity
    && identitiesMatch(identity, publication.temporaryIdentity)
    && (await pathDigest(targetPath, identity)) === target.sha256
  ) {
    target.identity = identity;
    publication.state = 'complete';
    await persistManifest(transactionPath, manifest);
    return;
  }

  if (
    publication.method === 'copy-rename'
    && publication.reservationIdentity
    && entryIdentitiesMatch(identity, publication.reservationIdentity)
  ) {
    if (
      publication.state === 'publishing'
      && (await pathDigest(targetPath, identity)) === target.sha256
    ) {
      target.identity = identity;
      publication.state = 'complete';
      await persistManifest(transactionPath, manifest);
      return;
    }
    await fs.promises.unlink(targetPath);
    await syncDirectory(path.dirname(targetPath));
    return;
  }

  if (
    publication.method === 'copy-rename'
    && publication.state === 'reservation-intent'
    && target[CREATED_IN_PROCESS] === true
    && identity.size === '0'
    && await lstatOrNull(publicationTemporaryPath(manifest, target))
  ) {
    publication.reservationIdentity = identity;
    publication.state = 'reserved';
    await persistManifest(transactionPath, manifest);
    await fs.promises.unlink(targetPath);
    await syncDirectory(path.dirname(targetPath));
    return;
  }

  // Creation and all subsequent writes are bound to an exclusive entry. Any
  // other pathname entry belongs to a racing writer and must be preserved.
  if (['intent', 'copy-intent', 'copying', 'copy-ready', 'reservation-intent', 'reserved', 'publishing'].includes(publication.state)) {
    target[CREATED_IN_PROCESS] = false;
    return;
  }
  throw new Error(`Migration target identity is unavailable after publication: ${targetPath}`);
}

const deleteCreatedTarget = async (manifest, transactionPath, target) => {
  await reconcileTargetPublication(manifest, transactionPath, target);
  const targetPath = resolveRelativePath(manifest.collectionPathname, target.relativePath);
  const stats = await lstatOrNull(targetPath);
  if (stats) {
    assertExpectedType(targetPath, stats, 'file');
    const identity = identityFromStats(stats);
    if (!target.identity || !identitiesMatch(identity, target.identity) || (await pathDigest(targetPath, target.identity)) !== target.sha256) {
      if (target[CREATED_IN_PROCESS] !== false) {
        throw new Error(`Refusing to delete a changed migration target: ${targetPath}`);
      }
    } else {
      await fs.promises.unlink(targetPath);
      await syncDirectory(path.dirname(targetPath));
    }
  }
  await removePublicationTemporary(manifest, target);
};

const restoreSnapshot = async (manifest, transactionPath, restoreSnapshotCallback) => {
  if (!manifest.snapshot) return;
  if (typeof restoreSnapshotCallback !== 'function') {
    throw new Error('Snapshot recovery hook is required for the interrupted YML migration');
  }
  const snapshotPath = resolveRelativePath(transactionPath, manifest.snapshot.relativePath);
  const digest = await pathDigest(snapshotPath, manifest.snapshot.identity);
  if (digest !== manifest.snapshot.sha256) throw new Error('YML migration snapshot backup failed verification');
  const snapshotFile = await readVerifiedFile(snapshotPath, manifest.snapshot.identity);
  const snapshot = JSON.parse(snapshotFile.content.toString('utf8'));
  const restored = await restoreSnapshotCallback(snapshot);
  if (restored === false) throw new Error('Failed to restore the pre-migration snapshot');
};

const cleanupTransaction = async (
  manifest,
  transactionPath,
  intentRecord = null,
  terminalState = null
) => {
  // Publish the terminal outcome outside the directory before deleting any of
  // its manifests. Recovery can then finish a partially completed recursive rm.
  if (intentRecord && terminalState && (intentRecord.intent.state || 'active') === 'active') {
    await persistFinalIntent(intentRecord, terminalState, manifest);
  }
  if (manifest.stage) {
    await removeOwnedDirectory(
      path.join(manifest.collectionPathname, manifest.stage.name),
      manifest.stage.identity
    );
  }
  if (manifest.rollbackStage) {
    await removeOwnedDirectory(
      path.join(manifest.collectionPathname, manifest.rollbackStage.name),
      manifest.rollbackStage.identity
    );
  }
  await removeOwnedDirectory(transactionPath, manifest.transactionIdentity);
  if (intentRecord) {
    await removeOwnedFile(intentRecord.intentPath, intentRecord.identity);
    await removeIntentUpdateTemps(intentRecord.intentPath);
  }
};

const rollbackManifest = async ({
  manifest,
  transactionPath,
  intentRecord = null,
  restoreSnapshotCallback,
  reportError = () => {},
  injectFault = async () => {}
}) => {
  if (manifest.snapshot && typeof restoreSnapshotCallback !== 'function') {
    throw new Error('Snapshot recovery hook is required before disk rollback can start');
  }

  const errors = [];
  let rollbackStagePath;
  try {
    await assertManifestTreePinned(manifest);
    rollbackStagePath = await ensureRollbackStage(manifest, transactionPath, injectFault);
  } catch (error) {
    if (error.code === SIMULATED_CRASH_CODE) throw error;
    errors.push(error);
  }

  if (rollbackStagePath) {
    for (let index = 0; index < (manifest.sources || []).length; index++) {
      const source = manifest.sources[index];
      if (!source.backupRelativePath) continue;
      try {
        await restoreSource({ manifest, transactionPath, source, index, injectFault });
      } catch (error) {
        if (error.code === SIMULATED_CRASH_CODE) throw error;
        errors.push(error);
        try {
          await reportError(`${source.relativePath} could not be restored; its verified backup remains at ${transactionPath}`);
        } catch (reportingError) {
          errors.push(reportingError);
        }
      }
    }

    for (const target of [...(manifest.targets || [])].reverse()) {
      try {
        await deleteCreatedTarget(manifest, transactionPath, target);
      } catch (error) {
        errors.push(error);
        try {
          await reportError(`${target.relativePath} could not be rolled back; recovery data remains at ${transactionPath}`);
        } catch (reportingError) {
          errors.push(reportingError);
        }
      }
    }
  }

  try {
    await restoreSnapshot(manifest, transactionPath, restoreSnapshotCallback);
  } catch (error) {
    errors.push(error);
    try {
      await reportError(`The pre-migration UI snapshot could not be restored; recovery data remains at ${transactionPath}`);
    } catch (reportingError) {
      errors.push(reportingError);
    }
  }

  let cleanupPending = false;
  if (errors.length === 0) {
    try {
      await cleanupTransaction(manifest, transactionPath, intentRecord, 'rolled-back');
    } catch (error) {
      cleanupPending = true;
      try {
        await reportError(`YML migration rollback data cleanup is pending at ${transactionPath}: ${error.message}`);
      } catch (_) {}
    }
  }

  if (errors.length > 0) {
    const error = new AggregateError(errors, 'YML migration rollback was incomplete');
    error.migrationRecoveryRequired = true;
    throw error;
  }
  return { cleanupPending };
};

const validateCreatedTargets = async (manifest, checkCancelled = () => {}) => {
  for (const target of manifest.targets || []) {
    checkCancelled();
    if (target.publication && target.publication.state !== 'complete') return false;
    const targetPath = resolveRelativePath(manifest.collectionPathname, target.relativePath);
    const stats = await lstatOrNull(targetPath);
    if (!stats || stats.isSymbolicLink() || !stats.isFile()) return false;
    if (!identitiesMatch(identityFromStats(stats), target.identity)) return false;
    if ((await pathDigest(targetPath, target.identity, checkCancelled)) !== target.sha256) return false;
  }
  return true;
};

const hasLegacySourceOrLink = async (
  directoryPath,
  collectionPathname,
  {
    checkCancelled = () => {},
    sizeLimits = DEFAULT_MIGRATION_SIZE_LIMITS,
    state = { entriesCount: 1 },
    depth = 0,
    ignoredRootEntries = new Set(),
    ignoredLegacyRelativePaths = new Set()
  } = {}
) => {
  checkCancelled();
  if (depth > sizeLimits.maxInventoryDepth) {
    throw migrationInventoryLimitError(
      `Migration validation exceeds the maximum depth of ${sizeLimits.maxInventoryDepth}: ${directoryPath}`
    );
  }
  const directory = await fs.promises.opendir(directoryPath);
  for await (const directoryEntry of directory) {
    checkCancelled();
    const entry = directoryEntry.name;
    if (depth === 0 && ignoredRootEntries.has(entry)) continue;
    if (depth + 1 > sizeLimits.maxInventoryDepth) {
      throw migrationInventoryLimitError(
        `Migration validation exceeds the maximum depth of ${sizeLimits.maxInventoryDepth}: ${path.join(directoryPath, entry)}`
      );
    }
    state.entriesCount++;
    if (state.entriesCount > sizeLimits.maxInventoryEntries) {
      throw migrationInventoryLimitError(
        `Migration validation exceeds the ${sizeLimits.maxInventoryEntries}-entry limit`
      );
    }
    const entryPath = path.join(directoryPath, entry);
    const stats = await fs.promises.lstat(entryPath, { bigint: true });
    if (stats.isSymbolicLink()) return true;
    if (stats.isDirectory()) {
      if (await hasLegacySourceOrLink(entryPath, collectionPathname, {
        checkCancelled,
        sizeLimits,
        state,
        depth: depth + 1,
        ignoredRootEntries,
        ignoredLegacyRelativePaths
      })) return true;
    } else if (
      stats.isFile()
      && (
        (directoryPath === collectionPathname && entry === 'bruno.json')
        || path.extname(entry).toLowerCase() === '.bru'
      )
      && !ignoredLegacyRelativePaths.has(normalizeForComparison(path.relative(collectionPathname, entryPath)))
    ) {
      return true;
    }
  }
  return false;
};

const validateReadyToCommit = async (manifest, checkCancelled = () => {}) => {
  if (manifest.legacyAuthority && manifest.legacyAuthority.state !== 'quarantined') return false;
  await assertManifestTreePinned(manifest, checkCancelled);
  for (let index = 0; index < (manifest.sources || []).length; index++) {
    checkCancelled();
    const source = manifest.sources[index];
    const sourcePath = resolveRelativePath(manifest.collectionPathname, source.relativePath);
    if (await lstatOrNull(sourcePath)) return false;
    if (manifest.sourceRemovalVersion === 1) {
      if (!source.removal || source.removal.state !== 'moved') return false;
      const removalPath = validateSourceRemovalRecord(manifest, source, index);
      const removalStats = await lstatOrNull(removalPath);
      if (!removalStats) {
        // Retain the old ready-manifest recovery rule only for manifests written
        // before the explicit legacy-authority record was introduced.
        if (manifest.legacyAuthority || manifest.phase !== 'ready-to-commit') return false;
      } else {
        if (!identitiesMatch(identityFromStats(removalStats), source.removal.identity)) return false;
        if ((await pathDigest(removalPath, source.removal.identity, checkCancelled)) !== source.removal.sha256) return false;
      }
    }
  }
  if (await hasLegacySourceOrLink(manifest.collectionPathname, manifest.collectionPathname, {
    checkCancelled,
    sizeLimits: manifest.sizeLimits,
    ignoredRootEntries: new Set([
      manifest.stage.name,
      ...(manifest.rollbackStage ? [manifest.rollbackStage.name] : [])
    ])
  })) return false;
  return validateCreatedTargets(manifest, checkCancelled);
};

const reportSafeCleanupFailure = async (reportError, message, error) => {
  try {
    await reportError(`${message}: ${error.message}`);
  } catch (_) {}
};

const discardIntentOnly = async (intentRecord, reportError) => {
  try {
    await removeOwnedFile(intentRecord.intentPath, intentRecord.identity);
    await removeIntentUpdateTemps(intentRecord.intentPath);
    return { recovered: true, outcome: 'discarded-intent' };
  } catch (error) {
    await reportSafeCleanupFailure(reportError, 'Safe YML migration intent cleanup is pending', error);
    return { recovered: true, outcome: 'discarded-intent', cleanupPending: true };
  }
};

const discardOrphanIntentTemps = async (backupRootDir, transactionPath, reportError) => {
  const prefix = `.${path.basename(transactionPath)}-intent-`;
  const updatePrefix = `.${path.basename(getIntentPath(transactionPath))}-`;
  const names = (await fs.promises.readdir(backupRootDir)).filter((name) => (
    (name.startsWith(prefix) && /^[a-f0-9]{32}\.tmp$/.test(name.slice(prefix.length)))
    || (name.startsWith(updatePrefix) && /^[a-f0-9]{8}\.tmp$/.test(name.slice(updatePrefix.length)))
  ));
  if (names.length === 0) return { recovered: false };
  try {
    for (const name of names) {
      const pathname = path.join(backupRootDir, name);
      const stats = await fs.promises.lstat(pathname, { bigint: true });
      assertExpectedType(pathname, stats, 'file');
      await removeOwnedFile(pathname, identityFromStats(stats));
    }
    return { recovered: true, outcome: 'discarded-intent-temp' };
  } catch (error) {
    await reportSafeCleanupFailure(reportError, 'Safe YML migration intent-temp cleanup is pending', error);
    return { recovered: true, outcome: 'discarded-intent-temp', cleanupPending: true };
  }
};

const discardPreManifestTransaction = async ({
  transactionPath,
  transactionIdentity,
  intentRecord,
  collectionPathname,
  reportError
}) => {
  const entries = await fs.promises.readdir(transactionPath);
  const transactionId = intentRecord?.intent.transactionId;
  const temporaryManifestPattern = transactionId
    ? new RegExp(`^\\.manifest-\\d{8}-${transactionId}-[a-f0-9]{8}\\.tmp$`)
    : /^\.manifest-\d{8}-[a-f0-9]{32}-[a-f0-9]{8}\.tmp$/;
  for (const name of entries) {
    if (!temporaryManifestPattern.test(name)) {
      throw new Error(`Unrecognized pre-manifest YML migration artifact: ${path.join(transactionPath, name)}`);
    }
    const artifactPath = path.join(transactionPath, name);
    const stats = await fs.promises.lstat(artifactPath, { bigint: true });
    assertExpectedType(artifactPath, stats, 'file');
  }

  if (intentRecord) {
    const stagePath = path.join(collectionPathname, intentRecord.intent.stageName);
    const stageStats = await lstatOrNull(stagePath);
    if (stageStats) {
      assertExpectedType(stagePath, stageStats, 'directory');
      if ((await fs.promises.readdir(stagePath)).length > 0) {
        throw new Error(`Unrecognized files in pre-manifest YML migration staging directory: ${stagePath}`);
      }
      intentRecord.stagePath = stagePath;
      intentRecord.stageIdentity = identityFromStats(stageStats);
    }
  }

  try {
    if (intentRecord?.stagePath) {
      await removeOwnedDirectory(intentRecord.stagePath, intentRecord.stageIdentity);
    }
    await removeOwnedDirectory(transactionPath, transactionIdentity);
    if (intentRecord) await removeOwnedFile(intentRecord.intentPath, intentRecord.identity);
    return { recovered: true, outcome: 'discarded-pre-manifest' };
  } catch (error) {
    await reportSafeCleanupFailure(reportError, 'Safe pre-manifest YML migration cleanup is pending', error);
    return { recovered: true, outcome: 'discarded-pre-manifest', cleanupPending: true };
  }
};

const reconcilePendingStage = async (manifest) => {
  if (manifest.stage.identity) return;
  if (manifest.phase !== 'initialized') {
    throw new Error('YML migration staging identity is missing after initialization');
  }
  const stagePath = path.join(manifest.collectionPathname, manifest.stage.name);
  const stats = await lstatOrNull(stagePath);
  if (!stats) return;
  assertExpectedType(stagePath, stats, 'directory');
  if ((await fs.promises.readdir(stagePath)).length > 0) {
    throw new Error('YML migration staging directory was populated before its identity was durable');
  }
  manifest.stage.identity = identityFromStats(stats);
};

const recoverInterruptedYmlMigration = async ({
  collectionPathname,
  backupRootDir,
  restoreSnapshot: restoreSnapshotCallback,
  reportError = () => {}
}) => {
  const { collectionPathname: resolvedPath, rootIdentity } = await pinCollectionRoot(collectionPathname);
  const resolvedBackupRoot = path.resolve(backupRootDir);
  const backupRootStats = await lstatOrNull(resolvedBackupRoot);
  if (!backupRootStats) return { recovered: false };
  assertExpectedType(resolvedBackupRoot, backupRootStats, 'directory');

  const transactionPath = getTransactionPath(resolvedBackupRoot, resolvedPath);
  const transactionStats = await lstatOrNull(transactionPath);
  const intentStats = await lstatOrNull(getIntentPath(transactionPath));
  if (!transactionStats) {
    if (!intentStats) return discardOrphanIntentTemps(resolvedBackupRoot, transactionPath, reportError);
    assertExpectedType(getIntentPath(transactionPath), intentStats, 'file');
    return discardIntentOnly({
      intentPath: getIntentPath(transactionPath),
      identity: identityFromStats(intentStats)
    }, reportError);
  }
  assertExpectedType(transactionPath, transactionStats, 'directory');

  try {
    const intentRecord = await readDurableIntent(transactionPath);
    if (intentRecord) validateIntent(intentRecord.intent, transactionPath, resolvedPath, rootIdentity);

    const intentState = intentRecord?.intent.state || 'active';
    if (intentRecord && intentState !== 'active') {
      const transactionIdentity = identityFromStats(transactionStats);
      if (!identitiesMatch(transactionIdentity, intentRecord.intent.transactionIdentity)) {
        throw new Error('Final YML migration intent transaction identity changed');
      }
      const outcome = intentState === 'discarded' ? 'discarded-initialized' : intentState;
      try {
        await removeOwnedDirectory(
          path.join(resolvedPath, intentRecord.intent.stage.name),
          intentRecord.intent.stage.identity
        );
        if (intentRecord.intent.rollbackStage) {
          await removeOwnedDirectory(
            path.join(resolvedPath, intentRecord.intent.rollbackStage.name),
            intentRecord.intent.rollbackStage.identity
          );
        }
        await removeOwnedDirectory(transactionPath, intentRecord.intent.transactionIdentity);
        await removeOwnedFile(intentRecord.intentPath, intentRecord.identity);
        await removeIntentUpdateTemps(intentRecord.intentPath);
        return { recovered: true, outcome };
      } catch (error) {
        await reportSafeCleanupFailure(reportError, 'Final YML migration cleanup is pending', error);
        return { recovered: true, outcome, cleanupPending: true };
      }
    }

    const entries = await fs.promises.readdir(transactionPath);
    const manifestNames = entries.filter((name) => new RegExp(`^${MANIFEST_PREFIX}\\d{8}\\.json$`).test(name));
    if (manifestNames.length === 0) {
      return await discardPreManifestTransaction({
        transactionPath,
        transactionIdentity: identityFromStats(transactionStats),
        intentRecord,
        collectionPathname: resolvedPath,
        reportError
      });
    }

    const manifest = await readLatestManifest(transactionPath);
    await validateManifest(manifest, transactionPath, resolvedPath, rootIdentity);
    if (intentRecord && (
      intentRecord.intent.transactionId !== manifest.transactionId
      || intentRecord.intent.stageName !== manifest.stage.name
    )) {
      throw new Error('YML migration intent does not match the latest manifest');
    }
    await reconcilePendingStage(manifest);

    const activeDeferral = activeRecoveryDeferrals.get(recoveryDeferralKey(resolvedPath));
    if (activeDeferral?.transactionId === manifest.transactionId) {
      if (!recoveryIsDeferredFor(resolvedPath, manifest.transactionId)) {
        throw new Error('YML migration recovery is unavailable while collection reopen is in progress');
      }
      if (manifest.phase !== 'ready-to-commit') {
        throw new Error('Migration-owned reopen found a transaction that is not ready to commit');
      }
      if (!await validateReadyToCommit(manifest)) throw new Error('YML migration files changed before collection reopen');
      return { recovered: false, outcome: 'deferred' };
    }

    if (manifest.phase === 'initialized') {
      if (
        manifest.targets.length > 0
        || manifest.snapshot
        || manifest.sources.some((source) => source.backupRelativePath)
      ) {
        throw new Error('Initialized YML migration manifest contains post-initialization state');
      }
      try {
        await cleanupTransaction(manifest, transactionPath, intentRecord, 'discarded');
        return { recovered: true, outcome: 'discarded-initialized' };
      } catch (error) {
        await reportSafeCleanupFailure(reportError, 'Safe initialized YML migration cleanup is pending', error);
        return { recovered: true, outcome: 'discarded-initialized', cleanupPending: true };
      }
    }

    if (manifest.phase === 'ready-to-commit' && await validateReadyToCommit(manifest)) {
      try {
        await cleanupTransaction(manifest, transactionPath, intentRecord, 'committed');
      } catch (error) {
        await reportSafeCleanupFailure(reportError, 'Committed YML migration cleanup is pending', error);
        return { recovered: true, outcome: 'committed', cleanupPending: true };
      }
      return { recovered: true, outcome: 'committed' };
    }

    const { cleanupPending } = await rollbackManifest({
      manifest,
      transactionPath,
      intentRecord,
      restoreSnapshotCallback,
      reportError
    });
    return {
      recovered: true,
      outcome: 'rolled-back',
      ...(cleanupPending ? { cleanupPending: true } : {})
    };
  } catch (error) {
    if (error.migrationDiskStateSafe !== true) error.migrationRecoveryRequired = true;
    throw error;
  }
};

const createTransactionController = ({
  manifest,
  transactionPath,
  intentRecord,
  restoreSnapshotCallback,
  reportError,
  injectFault,
  checkCancelled
}) => {
  let finished = false;
  return {
    get phase() {
      return manifest.phase;
    },
    async markReadyToCommit() {
      checkCancelled();
      if (finished) throw new Error('YML migration transaction is already finished');
      if (manifest.phase !== 'prepared') throw new Error(`Cannot commit YML migration from ${manifest.phase}`);
      await injectFault('before-ready-to-commit');
      if (!await validateReadyToCommit(manifest, checkCancelled)) throw new Error('YML migration files changed before commit');
      await injectFault('after-ready-validation');
      if (!await validateReadyToCommit(manifest, checkCancelled)) throw new Error('YML migration files changed before commit');
      checkCancelled();
      manifest.phase = 'ready-to-commit';
      await persistManifest(transactionPath, manifest, injectFault);
      await injectFault('after-ready-to-commit');
    },
    async runWithRecoveryDeferred(callback) {
      if (finished) throw new Error('YML migration transaction is already finished');
      if (manifest.phase !== 'ready-to-commit') throw new Error('YML migration is not ready for collection reopen');
      if (typeof callback !== 'function') throw new Error('YML migration reopen callback is required');
      const key = recoveryDeferralKey(manifest.collectionPathname);
      if (activeRecoveryDeferrals.has(key)) throw new Error('YML migration collection reopen is already in progress');
      const deferral = {
        active: true,
        collectionPathname: manifest.collectionPathname,
        transactionId: manifest.transactionId
      };
      activeRecoveryDeferrals.set(key, deferral);
      try {
        return await recoveryDeferralStorage.run(deferral, callback);
      } finally {
        deferral.active = false;
        if (activeRecoveryDeferrals.get(key) === deferral) activeRecoveryDeferrals.delete(key);
      }
    },
    async rollback() {
      if (finished) return;
      await rollbackManifest({
        manifest,
        transactionPath,
        intentRecord,
        restoreSnapshotCallback,
        reportError,
        injectFault
      });
      finished = true;
    },
    async commit() {
      if (finished) return { cleanupPending: false };
      if (manifest.phase !== 'ready-to-commit') throw new Error('YML migration is not ready to commit');
      checkCancelled();
      await injectFault('before-commit-validation');
      if (!await validateReadyToCommit(manifest, checkCancelled)) throw new Error('YML migration files changed before cleanup');
      await injectFault('after-commit-validation');
      await injectFault('before-commit-cleanup');
      if (!await validateReadyToCommit(manifest, checkCancelled)) throw new Error('YML migration files changed before cleanup');
      finished = true;
      try {
        await cleanupTransaction(manifest, transactionPath, intentRecord, 'committed');
        return { cleanupPending: false };
      } catch (error) {
        // ready-to-commit is a durable forward-recovery point. Failing to remove
        // recovery data must not turn a successfully reopened collection into a
        // renderer-visible migration failure.
        console.error('Failed to clean committed YML migration recovery data:', error);
        return { cleanupPending: true };
      }
    }
  };
};

const createMigrationDiskTransaction = async ({
  inspection,
  outputs,
  backupRootDir,
  preMigrationSnapshot = null,
  restoreSnapshot: restoreSnapshotCallback,
  checkCancelled = () => {},
  emitProgress = () => {},
  faultInjector = null,
  reportError = () => {}
}) => {
  const injectFault = async (point, details = {}) => {
    if (faultInjector) await faultInjector(point, details);
  };

  const sizeLimits = resolveSizeLimits(inspection.sizeLimits);
  checkCancelled();
  await injectFault('before-transaction-inventory-validation', { inventory: inspection.inventory });
  if (
    !inspection.inventory
    || !Number.isSafeInteger(inspection.inventory.entriesCount)
    || inspection.inventory.entriesCount > sizeLimits.maxInventoryEntries
    || !Number.isSafeInteger(inspection.inventory.maxDepth)
    || inspection.inventory.maxDepth > sizeLimits.maxInventoryDepth
  ) {
    throw migrationInventoryLimitError('Migration inspection exceeds its configured inventory limits');
  }
  if (outputs.length > sizeLimits.maxInventoryEntries) {
    throw migrationInventoryLimitError(
      `Migration output inventory exceeds the ${sizeLimits.maxInventoryEntries}-entry limit`
    );
  }
  let totalOutputBytes = 0;
  for (const output of outputs) {
    checkCancelled();
    if (!Buffer.isBuffer(output.content) && typeof output.content !== 'string') {
      throw new Error(`Migration output is not text or a buffer: ${output.pathname}`);
    }
    const byteLength = Buffer.isBuffer(output.content)
      ? output.content.byteLength
      : Buffer.byteLength(output.content, 'utf8');
    assertFileSizeWithinLimit(
      output.pathname,
      BigInt(byteLength),
      sizeLimits.maxOutputFileBytes,
      'Migration output file'
    );
    totalOutputBytes += byteLength;
    assertAggregateSizeWithinLimit(
      totalOutputBytes,
      sizeLimits.maxTotalOutputBytes,
      'Migration output files'
    );
  }

  checkCancelled();
  const backupRoot = await ensureBackupRoot(backupRootDir);
  const transactionPath = getTransactionPath(backupRoot, inspection.collectionPathname);
  const transactionId = crypto.randomBytes(16).toString('hex');
  const stageName = `.bruno-yml-stage-${transactionId}`;
  let intentRecord;
  let manifest;
  let controller;
  try {
    intentRecord = await createDurableIntent({
      transactionPath,
      collectionPathname: inspection.collectionPathname,
      rootIdentity: inspection.rootIdentity,
      transactionId,
      stageName,
      injectFault,
      onDurable: (record) => {
        intentRecord = record;
      }
    });
    await injectFault('before-mkdir', { operation: 'transaction', pathname: transactionPath });
    await fs.promises.mkdir(transactionPath, { mode: 0o700 });
    await syncDirectory(backupRoot);
    const transactionStats = await fs.promises.lstat(transactionPath, { bigint: true });
    await injectFault('after-mkdir', { operation: 'transaction', pathname: transactionPath });
    manifest = {
      version: MANIFEST_VERSION,
      sequence: 0,
      phase: 'initialized',
      transactionId,
      collectionPathname: inspection.collectionPathname,
      rootIdentity: inspection.rootIdentity,
      transactionIdentity: identityFromStats(transactionStats),
      sizeLimits,
      inventory: inspection.inventory,
      sourceRemovalVersion: 1,
      legacyAuthority: {
        version: 1,
        relativePath: inspection.configSource.relativePath,
        sourceIndex: inspection.sources.length - 1,
        state: 'pending'
      },
      directories: inspection.directories,
      sources: inspection.sources.map((source) => ({
        relativePath: source.relativePath,
        identity: source.identity,
        sha256: source.sha256,
        backupRelativePath: null,
        backupIdentity: null,
        backupSha256: null,
        removal: null
      })),
      targets: [],
      stage: { name: stageName, identity: null },
      rollbackStage: null,
      snapshot: null
    };
    await persistManifest(transactionPath, manifest, injectFault);

    controller = createTransactionController({
      manifest,
      transactionPath,
      intentRecord,
      restoreSnapshotCallback,
      reportError,
      injectFault,
      checkCancelled
    });

    const targetKeys = new Set();
    for (const output of outputs) {
      checkCancelled();
      const relativePath = toRelativePath(inspection.collectionPathname, output.pathname);
      if (relativePathDepth(relativePath) > sizeLimits.maxInventoryDepth) {
        throw migrationInventoryLimitError(`Migration target exceeds the maximum inventory depth: ${output.pathname}`);
      }
      const key = normalizeForComparison(relativePath);
      if (targetKeys.has(key)) throw new Error(`Migration has duplicate target path: ${output.pathname}`);
      targetKeys.add(key);
      if (await lstatOrNull(output.pathname)) {
        throw new Error(`Migration aborted because target already exists: ${output.pathname}`);
      }
    }

    const stagePath = path.join(inspection.collectionPathname, stageName);
    await injectFault('before-mkdir', { operation: 'staging', pathname: stagePath });
    await fs.promises.mkdir(stagePath, { mode: 0o700 });
    await syncDirectory(inspection.collectionPathname);
    const stageStats = await fs.promises.lstat(stagePath, { bigint: true });
    await injectFault('after-mkdir', { operation: 'staging', pathname: stagePath });
    assertExpectedType(stagePath, stageStats, 'directory');
    manifest.stage.identity = identityFromStats(stageStats);
    await persistManifest(transactionPath, manifest, injectFault);

    for (let index = 0; index < outputs.length; index++) {
      checkCancelled();
      const output = outputs[index];
      const content = Buffer.isBuffer(output.content) ? output.content : Buffer.from(output.content, 'utf8');
      const stagedName = `${String(index).padStart(8, '0')}.yml`;
      const stagedPath = path.join(stagePath, stagedName);
      await injectFault('before-write', { operation: 'staged-output', index, pathname: stagedPath });
      const identity = await writeExclusiveFile(
        stagedPath,
        content,
        Number.isInteger(output.mode) ? output.mode : 0o600
      );
      await injectFault('after-write', { operation: 'staged-output', index, pathname: stagedPath });
      const target = {
        relativePath: toRelativePath(inspection.collectionPathname, output.pathname),
        stagedName,
        stagedIdentity: identity,
        identity: null,
        sha256: sha256(content),
        publication: null
      };
      target[CREATED_IN_PROCESS] = false;
      manifest.targets.push(target);
    }
    await syncDirectory(stagePath);
    manifest.phase = 'staged';
    await persistManifest(transactionPath, manifest, injectFault);
    await injectFault('after-staging');

    await assertPinnedInspection(inspection, { verifySourceContent: true, checkCancelled });
    for (let index = 0; index < manifest.targets.length; index++) {
      checkCancelled();
      const target = manifest.targets[index];
      const targetPath = resolveRelativePath(inspection.collectionPathname, target.relativePath);
      const stagedPath = path.join(stagePath, target.stagedName);
      await injectFault('before-target-publish', { index, targetPath });
      await assertIdentity(path.dirname(targetPath), inspection.directories.find((directory) => (
        normalizeForComparison(directoryPathForRecord(inspection.collectionPathname, directory))
        === normalizeForComparison(path.dirname(targetPath))
      ))?.identity, 'directory');
      await publishFileNoReplace({
        manifest,
        transactionPath,
        target,
        sourcePath: stagedPath,
        sourceIdentity: target.stagedIdentity,
        targetPath,
        mode: Number.isInteger(outputs[index].mode) ? outputs[index].mode : 0o600,
        maxBytes: sizeLimits.maxOutputFileBytes,
        injectFault,
        details: { operation: 'target-publish', index },
        checkCancelled
      });
      emitProgress('writing', index + 1, manifest.targets.length);
      await injectFault('after-target-publish', { index, targetPath });
    }

    manifest.phase = 'published';
    await persistManifest(transactionPath, manifest, injectFault);
    for (let index = 0; index < manifest.targets.length; index++) {
      checkCancelled();
      const target = manifest.targets[index];
      const stagedPath = path.join(stagePath, target.stagedName);
      await injectFault('before-stage-output-cleanup', { index, pathname: stagedPath });
      await removeOwnedFile(stagedPath, target.stagedIdentity);
      await injectFault('after-stage-output-cleanup', { index, pathname: stagedPath });
    }

    const backupDirectory = path.join(transactionPath, 'backup');
    await ensurePrivateDirectory(
      transactionPath,
      backupDirectory,
      injectFault,
      { operation: 'backup-directory' }
    );
    for (let index = 0; index < inspection.sources.length; index++) {
      checkCancelled();
      const source = inspection.sources[index];
      const content = await assertPinnedFileContent(source, sizeLimits.maxSourceFileBytes, checkCancelled);
      const backupRelativePath = path.join('backup', source.relativePath);
      const backupPath = resolveRelativePath(transactionPath, backupRelativePath);
      await ensurePrivateDirectory(
        transactionPath,
        path.dirname(backupPath),
        injectFault,
        { operation: 'backup-directory', index }
      );
      await injectFault('before-write', { operation: 'source-backup', index, pathname: backupPath });
      const backupIdentity = await writeExclusiveFile(backupPath, content);
      await syncDirectory(path.dirname(backupPath));
      const manifestSource = manifest.sources[index];
      manifestSource.sha256 = source.sha256;
      manifestSource.backupRelativePath = backupRelativePath;
      manifestSource.backupIdentity = backupIdentity;
      manifestSource.backupSha256 = sha256(content);
      await injectFault('after-write', { operation: 'source-backup', index, pathname: backupPath });
      await injectFault('after-source-backup', { index, sourcePath: source.pathname });
    }
    await syncDirectory(backupDirectory);

    if (preMigrationSnapshot !== null && preMigrationSnapshot !== undefined) {
      const serializedSnapshot = `${JSON.stringify(preMigrationSnapshot)}\n`;
      const snapshotBytes = Buffer.byteLength(serializedSnapshot, 'utf8');
      if (snapshotBytes > MAX_MANIFEST_BYTES) {
        throw new Error(`Pre-migration snapshot exceeds the ${MAX_MANIFEST_BYTES}-byte limit`);
      }
      const snapshotContent = Buffer.from(serializedSnapshot, 'utf8');
      const snapshotRelativePath = 'pre-migration-snapshot.json';
      const snapshotPath = path.join(transactionPath, snapshotRelativePath);
      await injectFault('before-write', { operation: 'snapshot-backup', pathname: snapshotPath });
      manifest.snapshot = {
        relativePath: snapshotRelativePath,
        identity: await writeExclusiveFile(snapshotPath, snapshotContent),
        sha256: sha256(snapshotContent)
      };
      await injectFault('after-write', { operation: 'snapshot-backup', pathname: snapshotPath });
    }

    manifest.phase = 'prepared';
    await persistManifest(transactionPath, manifest, injectFault);
    await injectFault('after-transaction-prepared');
    if (!await validateCreatedTargets(manifest, checkCancelled)) throw new Error('YML migration targets changed before source removal');

    const quarantineSource = async (index) => {
      checkCancelled();
      const source = inspection.sources[index];
      await assertIdentity(inspection.collectionPathname, inspection.rootIdentity, 'directory');
      for (const directory of inspection.directories) {
        checkCancelled();
        await assertIdentity(
          directoryPathForRecord(inspection.collectionPathname, directory),
          directory.identity,
          'directory'
        );
      }
      await assertPinnedFileContent(source, sizeLimits.maxSourceFileBytes, checkCancelled);
      const manifestSource = manifest.sources[index];
      manifestSource.removal = {
        name: `.removed-${String(index).padStart(8, '0')}`,
        state: 'intent',
        identity: null,
        sha256: null,
        mode: null
      };
      await persistManifest(transactionPath, manifest, injectFault);
      await movePinnedSourceToStage({
        manifest,
        transactionPath,
        source: manifestSource,
        index,
        maxBytes: sizeLimits.maxSourceFileBytes,
        injectFault,
        checkCancelled
      });
      emitProgress('finalizing', index + 1, inspection.sources.length);
      await injectFault('after-source-remove', { index, sourcePath: source.pathname });
    };

    const authorityIndex = manifest.legacyAuthority.sourceIndex;
    // Keep bruno.json authoritative while known sources are drained. Its final
    // rename is the linearization point: scans after it catch writers that raced
    // the boundary, while writes started later belong to the new YML namespace.
    for (let index = 0; index < inspection.sources.length; index++) {
      if (index === authorityIndex) continue;
      await quarantineSource(index);
    }

    const ignoredRootEntries = new Set([manifest.stage.name]);
    const ignoredLegacyRelativePaths = new Set([
      normalizeForComparison(manifest.legacyAuthority.relativePath)
    ]);
    const assertLegacyNamespaceDrained = async () => {
      if (await hasLegacySourceOrLink(manifest.collectionPathname, manifest.collectionPathname, {
        checkCancelled,
        sizeLimits: manifest.sizeLimits,
        ignoredRootEntries,
        ignoredLegacyRelativePaths
      })) {
        throw new Error('YML migration found a legacy source created during finalization');
      }
    };

    await injectFault('before-legacy-namespace-validation');
    await assertLegacyNamespaceDrained();
    await injectFault('after-legacy-namespace-validation');
    await assertLegacyNamespaceDrained();
    manifest.legacyAuthority.state = 'intent';
    await persistManifest(transactionPath, manifest, injectFault);
    await injectFault('before-legacy-authority-quarantine');
    await assertLegacyNamespaceDrained();
    await quarantineSource(authorityIndex);
    manifest.legacyAuthority.state = 'quarantined';
    await persistManifest(transactionPath, manifest, injectFault);
    await injectFault('after-legacy-authority-quarantine');
    checkCancelled();
    if (!await validateReadyToCommit(manifest, checkCancelled)) throw new Error('YML migration files changed during source removal');
    checkCancelled();

    return controller;
  } catch (error) {
    if (error.code === SIMULATED_CRASH_CODE || !intentRecord) throw error;
    try {
      if (controller) {
        await controller.rollback();
      } else {
        await recoverInterruptedYmlMigration({
          collectionPathname: inspection.collectionPathname,
          backupRootDir: backupRoot,
          restoreSnapshot: restoreSnapshotCallback,
          reportError
        });
      }
    } catch (rollbackError) {
      if (rollbackError.code === SIMULATED_CRASH_CODE) throw rollbackError;
      const aggregateError = new AggregateError(
        [error, rollbackError],
        `YML migration failed and rollback was incomplete: ${error.message}`
      );
      aggregateError.migrationRecoveryRequired = true;
      throw aggregateError;
    }
    throw error;
  }
};

module.exports = {
  DEFAULT_MIGRATION_SIZE_LIMITS,
  SIMULATED_CRASH_CODE,
  assertPinnedInspection,
  createMigrationDiskTransaction,
  identitiesMatch,
  inspectCollectionTree,
  pinCollectionRoot,
  readPinnedFile,
  recoverInterruptedYmlMigration
};
