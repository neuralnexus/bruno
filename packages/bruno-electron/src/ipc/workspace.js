const fs = require('fs');
const path = require('path');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const fsExtra = require('fs-extra');
const archiver = require('archiver');
const extractZip = require('extract-zip');
const { app, ipcMain, dialog } = require('electron');
const isDev = require('electron-is-dev');
const { createDirectory, sanitizeName, writeFile, DEFAULT_GITIGNORE } = require('../utils/filesystem');
const yaml = require('js-yaml');
const LastOpenedWorkspaces = require('../store/last-opened-workspaces');
const { defaultWorkspaceManager } = require('../store/default-workspace');
const { globalEnvironmentsManager } = require('../store/workspace-environments');
const { globalEnvironmentsStore } = require('../store/global-environments');
const { resolveLastOpenedWorkspacePaths } = require('../utils/workspace-startup');
const { syncDirectorySync } = require('../utils/directory-sync');
const { getCollectionConfigFile } = require('../app/collections');
const {
  getCollectionWorkspaces,
  hasCollectionWorkspace,
  registerCollectionWorkspace,
  resolveCollectionWorkspaceCapability,
  unregisterCollectionWorkspace
} = require('../store/process-env');
const {
  allowCollectionRemount,
  beginCollectionTeardown,
  completeCollectionTeardown,
  failCollectionTeardown,
  getCollectionSession,
  unregisterCollectionSession,
  waitForCollectionOperations
} = require('../services/collection-session-registry');
const {
  MANIFEST_VERSION,
  WorkspaceReferenceJournal,
  normalizeAbsolutePath,
  pathKey: getPathKey
} = require('../services/workspace-reference-journal');
const { WorkspaceConfigCoordinator } = require('../services/workspace-config-coordinator');

const {
  createWorkspaceConfig,
  generateYamlContent,
  getWorkspaceConfigRevision,
  readWorkspaceConfig,
  validateWorkspaceConfig,
  resolveAndFilterWorkspaceCollections,
  normalizeCollectionEntry,
  validateWorkspacePath,
  validateWorkspaceDirectory,
  getWorkspaceUid
} = require('../utils/workspace-config');

const DEFAULT_WORKSPACE_NAME = 'My Workspace';
const COLLECTION_DELETE_MAX_ATTEMPTS = 4;
const COLLECTION_DELETE_RETRY_CODES = new Set(['EACCES', 'EBUSY', 'EMFILE', 'ENFILE', 'ENOTEMPTY', 'EPERM']);
const COLLECTION_MARKER_PREFIX = '.bruno-delete-marker-';
const COLLECTION_DELETE_INTEGRITY_ERROR_CODE = 'WORKSPACE_DELETION_INTEGRITY_ERROR';

const collectionDeletionIntegrityError = (message) => {
  const error = new Error(message);
  error.code = COLLECTION_DELETE_INTEGRITY_ERROR_CODE;
  return error;
};

const isCollectionDeletionIntegrityError = (error) => Boolean(
  error
  && (error.code === COLLECTION_DELETE_INTEGRITY_ERROR_CODE
    || (error instanceof AggregateError && error.errors.some(isCollectionDeletionIntegrityError)))
);

const isSameOrDescendantPath = (candidatePath, rootPath) => {
  const candidateKey = getPathKey(candidatePath);
  const rootKey = getPathKey(rootPath);
  const rootPrefix = rootKey.endsWith(path.sep) ? rootKey : `${rootKey}${path.sep}`;
  return candidateKey === rootKey || candidateKey.startsWith(rootPrefix);
};

const getWorkspaceIdentity = (workspaceUid, workspacePath) => ({
  workspaceUid,
  workspacePath: workspacePath || null
});

const resolvePersistedCollectionPath = (workspacePath, collection) => {
  if (!collection || typeof collection.path !== 'string' || collection.path.length === 0) return null;
  return path.isAbsolute(collection.path)
    ? path.normalize(collection.path)
    : path.resolve(workspacePath, collection.path);
};

const findExactPersistedCollectionEntry = (workspacePath, workspaceConfig, collectionPath) => {
  if (!Array.isArray(workspaceConfig.collections)) {
    throw new Error('Workspace collection reference coverage is unknown');
  }

  const collectionKey = getPathKey(collectionPath);
  const matches = workspaceConfig.collections.filter((collection) => {
    const persistedPath = resolvePersistedCollectionPath(workspacePath, collection);
    return persistedPath && getPathKey(persistedPath) === collectionKey;
  });

  if (matches.length === 0) {
    throw new Error('Collection was not registered in the selected workspace');
  }
  if (matches.length !== 1) {
    throw new Error('Workspace contains ambiguous collection entries');
  }
  return matches[0];
};

const assertBigIntIdentity = (stats, label) => {
  if (typeof stats.dev !== 'bigint' || typeof stats.ino !== 'bigint') {
    throw new Error(`${label} filesystem identity must use bigint values`);
  }
};

const readCollectionTargetIdentity = async (collectionPath) => {
  const stats = await fs.promises.stat(collectionPath, { bigint: true });
  if (!stats.isDirectory()) throw new Error('Collection target is not a directory');
  assertBigIntIdentity(stats, 'Collection target');
  return { dev: stats.dev, ino: stats.ino };
};

const readCollectionRootIdentity = async (collectionPath) => {
  const stats = await fs.promises.lstat(collectionPath, { bigint: true });
  if (stats.isSymbolicLink()) {
    throw new Error('Collection root must not be a symbolic link');
  }
  if (!stats.isDirectory()) {
    throw new Error('Collection root is not a directory');
  }
  assertBigIntIdentity(stats, 'Collection root');

  const parentPath = path.dirname(collectionPath);
  const parentStats = await fs.promises.lstat(parentPath, { bigint: true });
  if (!parentStats.isDirectory() || parentStats.isSymbolicLink()) {
    throw new Error('Collection parent must be a non-symlink directory');
  }
  assertBigIntIdentity(parentStats, 'Collection parent');
  if (stats.dev !== parentStats.dev) {
    throw new Error('Collection root cannot be quarantined atomically on the same volume');
  }

  return {
    dev: stats.dev,
    ino: stats.ino,
    parentPath,
    parentDev: parentStats.dev,
    parentIno: parentStats.ino
  };
};

const sameIdentity = (stats, identity) => Boolean(
  stats
  && identity
  && typeof stats.dev === 'bigint'
  && typeof stats.ino === 'bigint'
  && stats.dev === identity.dev
  && stats.ino === identity.ino
);

const readIdentityIfPresent = async (pathname) => {
  try {
    return await fs.promises.lstat(pathname, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
};

const assertIdentityAtPath = async (pathname, identity, label) => {
  const stats = await readIdentityIfPresent(pathname);
  if (!stats || !sameIdentity(stats, identity) || !stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error(`${label} changed during collection removal`);
  }
  return stats;
};

const assertCollectionParentIdentity = async (identity) => {
  const stats = await fs.promises.lstat(identity.parentPath, { bigint: true });
  if (!stats.isDirectory()
    || stats.isSymbolicLink()
    || stats.dev !== identity.parentDev
    || stats.ino !== identity.parentIno) {
    throw collectionDeletionIntegrityError('Collection parent changed during collection removal');
  }
};

const serializeIdentity = (identity) => ({
  dev: identity.dev.toString(),
  ino: identity.ino.toString(),
  parentPath: identity.parentPath,
  parentDev: identity.parentDev.toString(),
  parentIno: identity.parentIno.toString()
});

const deserializeIdentity = (identity) => ({
  dev: BigInt(identity.dev),
  ino: BigInt(identity.ino),
  parentPath: identity.parentPath,
  parentDev: BigInt(identity.parentDev),
  parentIno: BigInt(identity.parentIno)
});

const serializePathIdentity = (identity) => ({
  dev: identity.dev.toString(),
  ino: identity.ino.toString(),
  birthtimeNs: identity.birthtimeNs.toString()
});

const deserializePathIdentity = (identity) => ({
  dev: BigInt(identity.dev),
  ino: BigInt(identity.ino),
  birthtimeNs: BigInt(identity.birthtimeNs)
});

const samePathIdentity = (stats, identity) => Boolean(
  sameIdentity(stats, identity)
  && typeof stats.birthtimeNs === 'bigint'
  && stats.birthtimeNs === identity.birthtimeNs
);

const createCollectionOperationMarker = (operationId) => {
  const content = `${JSON.stringify({
    version: 1,
    operationId,
    nonce: randomBytes(32).toString('hex')
  })}\n`;
  return {
    name: `${COLLECTION_MARKER_PREFIX}${operationId}`,
    digest: createHash('sha256').update(content).digest('hex'),
    content
  };
};

const readAndVerifyOperationMarker = async (rootPath, marker) => {
  if (!marker || typeof marker.name !== 'string' || typeof marker.digest !== 'string') {
    throw new Error('Collection deletion marker metadata is invalid');
  }
  const markerPath = path.join(rootPath, marker.name);
  const markerStats = await fs.promises.lstat(markerPath, { bigint: true });
  if (!markerStats.isFile() || markerStats.isSymbolicLink()) {
    throw new Error('Collection deletion marker was replaced');
  }
  assertBigIntIdentity(markerStats, 'Collection deletion marker');
  if (markerStats.size > 4096n) {
    throw new Error('Collection deletion marker is unexpectedly large');
  }
  const content = await fs.promises.readFile(markerPath);
  const finalStats = await fs.promises.lstat(markerPath, { bigint: true });
  if (!sameIdentity(finalStats, markerStats)
    || createHash('sha256').update(content).digest('hex') !== marker.digest) {
    throw new Error('Collection deletion marker content changed');
  }
  return markerPath;
};

const writeCollectionOperationMarker = async (collectionPath, identity, marker) => {
  await assertIdentityAtPath(collectionPath, identity, 'Collection root');
  const markerPath = path.join(collectionPath, marker.name);
  let handle;
  try {
    handle = await fs.promises.open(markerPath, 'wx', 0o600);
    await handle.writeFile(marker.content, 'utf8');
    await handle.sync();
  } finally {
    await handle?.close();
  }
  await readAndVerifyOperationMarker(collectionPath, marker);
  syncDirectorySync(collectionPath);
};

const inspectCollectionProofAtPath = async (
  pathname,
  identity,
  marker,
  { allowMissingMarker = false, quarantineIdentity = null, requireMarker = false } = {}
) => {
  const stats = await readIdentityIfPresent(pathname);
  if (!stats) return null;
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error('Collection deletion root was replaced');
  }
  assertBigIntIdentity(stats, 'Collection deletion root');
  const matchesOriginalIdentity = sameIdentity(stats, identity);
  const matchesQuarantineIdentity = samePathIdentity(stats, quarantineIdentity);
  if (quarantineIdentity && !matchesQuarantineIdentity) {
    throw new Error('Collection deletion root was replaced');
  }
  if (!matchesOriginalIdentity && !matchesQuarantineIdentity && stats.dev !== identity.dev) {
    throw new Error('Collection deletion root moved to another filesystem');
  }
  if (requireMarker || (!matchesOriginalIdentity && !matchesQuarantineIdentity)) {
    try {
      await readAndVerifyOperationMarker(pathname, marker);
    } catch (error) {
      if (!allowMissingMarker || !matchesQuarantineIdentity || error.code !== 'ENOENT') throw error;
    }
  }
  const finalStats = await readIdentityIfPresent(pathname);
  if (!finalStats || !samePathIdentity(finalStats, {
    dev: stats.dev,
    ino: stats.ino,
    birthtimeNs: stats.birthtimeNs
  })) {
    throw new Error('Collection deletion root changed while its ownership proof was checked');
  }
  return finalStats;
};

const assertCollectionProofAtPath = async (pathname, identity, marker, label, options = {}) => {
  const stats = await inspectCollectionProofAtPath(pathname, identity, marker, options);
  if (!stats) throw new Error(`${label} changed during collection removal`);
  return stats;
};

const wait = (delay) => new Promise((resolve) => setTimeout(resolve, delay));

const withCollectionDeleteRetry = async (operation, beforeAttempt = async () => {}) => {
  let lastError;
  for (let attempt = 1; attempt <= COLLECTION_DELETE_MAX_ATTEMPTS; attempt++) {
    try {
      await beforeAttempt();
      return await operation();
    } catch (error) {
      lastError = error;
      if (!COLLECTION_DELETE_RETRY_CODES.has(error.code) || attempt === COLLECTION_DELETE_MAX_ATTEMPTS) {
        throw error;
      }
      await wait(10 * (2 ** (attempt - 1)));
    }
  }
  throw lastError;
};

const removeCollectionOperationMarker = async (rootPath, marker) => {
  const markerPath = path.join(rootPath, marker.name);
  try {
    await readAndVerifyOperationMarker(rootPath, marker);
    await withCollectionDeleteRetry(() => fs.promises.unlink(markerPath));
    syncDirectorySync(rootPath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
};

const quarantineCollectionRoot = async (collectionPath, quarantinePath, identity, marker) => {
  await withCollectionDeleteRetry(
    () => fs.promises.rename(collectionPath, quarantinePath),
    async () => {
      await assertCollectionParentIdentity(identity);
      await assertIdentityAtPath(collectionPath, identity, 'Collection root');
      if (await readIdentityIfPresent(quarantinePath)) {
        throw new Error('Collection quarantine path became occupied');
      }
    }
  );
  syncDirectorySync(identity.parentPath);
  const stats = await assertCollectionProofAtPath(
    quarantinePath,
    identity,
    marker,
    'Collection quarantine',
    { requireMarker: true }
  );
  if (await readIdentityIfPresent(collectionPath)) {
    throw new Error('Collection path was replaced while its root was quarantined');
  }
  return stats;
};

const restoreQuarantinedCollectionRoot = async (
  collectionPath,
  quarantinePath,
  identity,
  marker,
  quarantineIdentity = null
) => {
  const quarantinedStats = await inspectCollectionProofAtPath(
    quarantinePath,
    identity,
    marker,
    { quarantineIdentity, requireMarker: true }
  );
  if (!quarantinedStats) {
    await assertCollectionProofAtPath(collectionPath, identity, marker, 'Collection root');
    return false;
  }
  if (await readIdentityIfPresent(collectionPath)) {
    throw new Error('Collection path was replaced before rollback');
  }
  await withCollectionDeleteRetry(
    () => fs.promises.rename(quarantinePath, collectionPath),
    async () => {
      await assertCollectionParentIdentity(identity);
      await assertCollectionProofAtPath(
        quarantinePath,
        identity,
        marker,
        'Collection quarantine',
        { quarantineIdentity, requireMarker: true }
      );
      if (await readIdentityIfPresent(collectionPath)) {
        throw new Error('Collection path was replaced before rollback');
      }
    }
  );
  syncDirectorySync(identity.parentPath);
  await assertCollectionProofAtPath(collectionPath, identity, marker, 'Restored collection root');
  return true;
};

const entryPathIdentity = (stats) => ({
  dev: stats.dev,
  ino: stats.ino,
  birthtimeNs: stats.birthtimeNs
});

const assertOwnedDeletionDirectory = async (pathname, expectedIdentity, label) => {
  const stats = await readIdentityIfPresent(pathname);
  if (!stats
    || !stats.isDirectory()
    || stats.isSymbolicLink()
    || !samePathIdentity(stats, expectedIdentity)) {
    throw collectionDeletionIntegrityError(`${label} changed during collection deletion`);
  }
  return stats;
};

const deleteQuarantinedCollectionTree = async (
  quarantinePath,
  identity,
  marker,
  quarantineIdentity
) => {
  const assertRootOwned = () => assertCollectionProofAtPath(
    quarantinePath,
    identity,
    marker,
    'Collection quarantine',
    { allowMissingMarker: true, quarantineIdentity, requireMarker: true }
  );

  const removeDirectoryContents = async (directoryPath, directoryIdentity, isRoot = false) => {
    await assertRootOwned();
    await assertOwnedDeletionDirectory(directoryPath, directoryIdentity, 'Collection deletion directory');
    const names = await fs.promises.readdir(directoryPath);
    names.sort((left, right) => left.localeCompare(right));
    for (const name of names) {
      if (isRoot && name === marker.name) continue;
      const entryPath = path.join(directoryPath, name);
      const stats = await fs.promises.lstat(entryPath, { bigint: true });
      const expectedIdentity = entryPathIdentity(stats);
      if (stats.isDirectory() && !stats.isSymbolicLink()) {
        await removeDirectoryContents(entryPath, expectedIdentity);
        await withCollectionDeleteRetry(
          () => fs.promises.rmdir(entryPath),
          async () => {
            await assertRootOwned();
            await assertOwnedDeletionDirectory(directoryPath, directoryIdentity, 'Collection deletion parent');
            await assertOwnedDeletionDirectory(entryPath, expectedIdentity, 'Collection deletion child');
          }
        );
      } else {
        await withCollectionDeleteRetry(
          () => fs.promises.unlink(entryPath),
          async () => {
            await assertRootOwned();
            await assertOwnedDeletionDirectory(directoryPath, directoryIdentity, 'Collection deletion parent');
            const current = await fs.promises.lstat(entryPath, { bigint: true });
            if (!samePathIdentity(current, expectedIdentity)) {
              throw collectionDeletionIntegrityError('Collection deletion entry was replaced');
            }
          }
        );
      }
      syncDirectorySync(directoryPath);
    }
  };

  await removeDirectoryContents(quarantinePath, quarantineIdentity, true);
  const markerPath = path.join(quarantinePath, marker.name);
  try {
    await withCollectionDeleteRetry(
      () => fs.promises.unlink(markerPath),
      async () => {
        await assertRootOwned();
        await readAndVerifyOperationMarker(quarantinePath, marker);
      }
    );
    syncDirectorySync(quarantinePath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await assertRootOwned();
  }

  await withCollectionDeleteRetry(
    () => fs.promises.rmdir(quarantinePath),
    async () => {
      await assertCollectionParentIdentity(identity);
      await assertRootOwned();
      const remaining = await fs.promises.readdir(quarantinePath);
      if (remaining.length > 0) {
        throw collectionDeletionIntegrityError('Collection quarantine was repopulated during deletion');
      }
    }
  );
};

const deleteQuarantinedCollection = async (quarantinePath, identity, marker, quarantineIdentity = null) => {
  if (!quarantineIdentity) {
    throw new Error('Collection quarantine identity is required for deletion');
  }
  await deleteQuarantinedCollectionTree(quarantinePath, identity, marker, quarantineIdentity);
  if (await readIdentityIfPresent(quarantinePath)) {
    throw new Error('Collection quarantine still exists after deletion');
  }
  try {
    syncDirectorySync(identity.parentPath);
  } catch (error) {
    error.collectionQuarantineRemoved = true;
    throw error;
  }
};

const scanPersistedCollectionReferences = async ({
  workspacePaths,
  collectionPath,
  collectionIdentity = null,
  includeDescendants = false,
  canonicalCollectionPath = collectionPath,
  readConfig = readWorkspaceConfig
}) => {
  const references = [];
  const errors = [];
  const collectionKey = getPathKey(collectionPath);
  const seenWorkspacePaths = new Set();

  for (const workspacePath of workspacePaths) {
    let workspaceKey;
    try {
      workspaceKey = getPathKey(workspacePath);
    } catch (error) {
      errors.push(error);
      continue;
    }
    if (seenWorkspacePaths.has(workspaceKey)) continue;
    seenWorkspacePaths.add(workspaceKey);

    let workspaceConfig;
    try {
      workspaceConfig = readConfig(workspacePath);
      validateWorkspaceConfig(workspaceConfig);
      if (!Array.isArray(workspaceConfig.collections)) {
        throw new Error('Workspace collections must be an array');
      }
    } catch (error) {
      errors.push(new Error(`Unable to verify collection references in workspace ${workspacePath}: ${error.message}`, { cause: error }));
      continue;
    }

    for (const [index, collection] of workspaceConfig.collections.entries()) {
      const persistedPath = resolvePersistedCollectionPath(workspacePath, collection);
      if (!persistedPath) {
        errors.push(new Error(`Unable to verify collection reference ${index} in workspace ${workspacePath}`));
        continue;
      }

      if (getPathKey(persistedPath) === collectionKey) {
        references.push({ workspacePath, collection, persistedPath });
        continue;
      }
      if (includeDescendants && isSameOrDescendantPath(persistedPath, collectionPath)) {
        references.push({ workspacePath, collection, persistedPath });
        continue;
      }
      if (includeDescendants && isSameOrDescendantPath(persistedPath, canonicalCollectionPath)) {
        references.push({ workspacePath, collection, persistedPath });
        continue;
      }
      if (!collectionIdentity) continue;

      try {
        if (includeDescendants) {
          const persistedStats = await fs.promises.lstat(persistedPath);
          if (persistedStats.isSymbolicLink()) {
            const linkTarget = await fs.promises.readlink(persistedPath);
            const resolvedLinkTarget = path.isAbsolute(linkTarget)
              ? path.normalize(linkTarget)
              : path.resolve(path.dirname(persistedPath), linkTarget);
            if (isSameOrDescendantPath(resolvedLinkTarget, collectionPath)
              || isSameOrDescendantPath(resolvedLinkTarget, canonicalCollectionPath)) {
              references.push({ workspacePath, collection, persistedPath });
              continue;
            }
          }
          const canonicalPath = await fs.promises.realpath(persistedPath);
          if (isSameOrDescendantPath(canonicalPath, canonicalCollectionPath)) {
            references.push({ workspacePath, collection, persistedPath });
            continue;
          }
        }
        const stats = await fs.promises.stat(persistedPath, { bigint: true });
        assertBigIntIdentity(stats, 'Persisted collection reference');
        if (stats.isDirectory() && sameIdentity(stats, collectionIdentity)) {
          references.push({ workspacePath, collection, persistedPath });
        }
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') {
          errors.push(new Error(`Unable to verify collection reference ${persistedPath}: ${error.message}`, { cause: error }));
        }
      }
    }
  }

  return {
    complete: errors.length === 0,
    errors,
    references
  };
};

const createCoverageError = (coverage) => new AggregateError(
  coverage.errors,
  'Cannot delete collection because workspace reference coverage is unknown'
);

const prepareWorkspaceConfigForClient = (workspaceConfig, workspacePath, isDefault) => {
  const config = {
    ...workspaceConfig,
    collections: resolveAndFilterWorkspaceCollections(workspacePath, workspaceConfig.collections)
  };

  if (isDefault) {
    return {
      ...config,
      name: DEFAULT_WORKSPACE_NAME,
      type: 'default'
    };
  }
  return config;
};

const registerWorkspaceIpc = (
  mainWindow,
  workspaceWatcher,
  workspaceConfigCoordinator = new WorkspaceConfigCoordinator()
) => {
  const readWorkspaceConfig = (...args) => workspaceConfigCoordinator.readWorkspaceConfig(...args);
  const withWorkspaceConfigTransaction = (...args) => (
    workspaceConfigCoordinator.withWorkspaceConfigTransaction(...args)
  );
  const writeWorkspaceConfig = (...args) => workspaceConfigCoordinator.writeWorkspaceConfig(...args);
  const updateWorkspaceName = (...args) => workspaceConfigCoordinator.updateWorkspaceName(...args);
  const updateWorkspaceDocs = (...args) => workspaceConfigCoordinator.updateWorkspaceDocs(...args);
  const addCollectionToWorkspace = (...args) => workspaceConfigCoordinator.addCollectionToWorkspace(...args);
  const setCollectionGitRemote = (...args) => workspaceConfigCoordinator.setCollectionGitRemote(...args);
  const clearCollectionGitRemote = (...args) => workspaceConfigCoordinator.clearCollectionGitRemote(...args);
  const reorderWorkspaceCollections = (...args) => workspaceConfigCoordinator.reorderWorkspaceCollections(...args);
  const getWorkspaceCollections = (...args) => workspaceConfigCoordinator.getWorkspaceCollections(...args);
  const getUnopenableWorkspaceCollections = (...args) => (
    workspaceConfigCoordinator.getUnopenableWorkspaceCollections(...args)
  );
  const lastOpenedWorkspaces = new LastOpenedWorkspaces();
  const workspaceJournal = new WorkspaceReferenceJournal({
    storagePath: path.join(app.getPath('userData'), 'workspace-reference-journal.json')
  });
  const unregisterJournalObserver = workspaceConfigCoordinator.registerObserver((workspacePath, content) => (
    workspaceJournal.observeWorkspaceFile(workspacePath, content)
  ));

  const persistedWorkspacePaths = [];
  const migrationErrors = [];
  try {
    const lastOpened = lastOpenedWorkspaces.getAll();
    if (!Array.isArray(lastOpened)) throw new Error('Last-opened workspace coverage is unavailable');
    persistedWorkspacePaths.push(...lastOpened);
  } catch (error) {
    migrationErrors.push(error);
  }
  try {
    const defaultWorkspacePath = defaultWorkspaceManager.getDefaultWorkspacePath();
    if (defaultWorkspacePath) persistedWorkspacePaths.push(defaultWorkspacePath);
  } catch (error) {
    migrationErrors.push(error);
  }
  try {
    workspaceJournal.setMigrationCoverageErrors(migrationErrors);
  } catch (journalError) {
    migrationErrors.push(journalError);
  }
  try {
    workspaceJournal.initializeKnownWorkspaces(persistedWorkspacePaths);
  } catch (error) {
    migrationErrors.push(error);
  }

  const rememberWorkspacePath = (workspacePath) => {
    if (typeof workspacePath === 'string' && workspacePath.length > 0) {
      const content = fs.readFileSync(path.join(workspacePath, 'workspace.yml'), 'utf8');
      workspaceJournal.observeWorkspaceFile(workspacePath, content);
    }
  };

  ipcMain.handle('renderer:create-workspace',
    async (event, workspaceName, workspaceFolderName, workspaceLocation) => {
      try {
        workspaceFolderName = sanitizeName(workspaceFolderName);
        const dirPath = path.join(workspaceLocation, workspaceFolderName);

        if (fs.existsSync(dirPath)) {
          const files = fs.readdirSync(dirPath);
          if (files.length > 0) {
            throw new Error(`workspace: ${dirPath} already exists and is not empty`);
          }
        }

        validateWorkspaceDirectory(dirPath);

        if (!fs.existsSync(dirPath)) {
          await createDirectory(dirPath);
        }

        await createDirectory(path.join(dirPath, 'collections'));

        const workspaceUid = getWorkspaceUid(dirPath);
        const isDefault = workspaceUid === 'default';
        const workspaceConfig = createWorkspaceConfig(workspaceName);

        await writeWorkspaceConfig(dirPath, workspaceConfig);
        await writeFile(path.join(dirPath, '.gitignore'), DEFAULT_GITIGNORE);

        rememberWorkspacePath(dirPath);
        lastOpenedWorkspaces.add(dirPath);

        const configForClient = prepareWorkspaceConfigForClient(workspaceConfig, dirPath, isDefault);

        mainWindow.webContents.send('main:workspace-opened', dirPath, workspaceUid, configForClient);

        if (workspaceWatcher) {
          workspaceWatcher.addWatcher(mainWindow, dirPath);
        }

        return {
          workspaceConfig: configForClient,
          workspaceUid,
          workspacePath: dirPath
        };
      } catch (error) {
        throw error;
      }
    });

  ipcMain.handle('renderer:open-workspace', async (event, workspacePath) => {
    try {
      validateWorkspacePath(workspacePath);

      const workspaceConfig = readWorkspaceConfig(workspacePath);
      validateWorkspaceConfig(workspaceConfig);

      const workspaceUid = getWorkspaceUid(workspacePath);
      const isDefault = workspaceUid === 'default';
      const configForClient = prepareWorkspaceConfigForClient(workspaceConfig, workspacePath, isDefault);

      rememberWorkspacePath(workspacePath);
      lastOpenedWorkspaces.add(workspacePath);

      mainWindow.webContents.send('main:workspace-opened', workspacePath, workspaceUid, configForClient);

      if (workspaceWatcher) {
        workspaceWatcher.addWatcher(mainWindow, workspacePath);
      }

      return {
        workspaceConfig: configForClient,
        workspaceUid,
        workspacePath
      };
    } catch (error) {
      throw error;
    }
  });

  ipcMain.handle('renderer:open-workspace-dialog', async (event) => {
    try {
      const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
        properties: ['openDirectory'],
        title: 'Open Workspace',
        buttonLabel: 'Open Workspace'
      });

      if (canceled || filePaths.length === 0) {
        return null;
      }

      const workspacePath = filePaths[0];
      validateWorkspacePath(workspacePath);

      const workspaceConfig = readWorkspaceConfig(workspacePath);
      validateWorkspaceConfig(workspaceConfig);

      const workspaceUid = getWorkspaceUid(workspacePath);
      const isDefault = workspaceUid === 'default';
      const configForClient = prepareWorkspaceConfigForClient(workspaceConfig, workspacePath, isDefault);

      rememberWorkspacePath(workspacePath);
      lastOpenedWorkspaces.add(workspacePath);

      mainWindow.webContents.send('main:workspace-opened', workspacePath, workspaceUid, configForClient);

      if (workspaceWatcher) {
        workspaceWatcher.addWatcher(mainWindow, workspacePath);
      }

      return {
        workspaceConfig: configForClient,
        workspaceUid,
        workspacePath
      };
    } catch (error) {
      throw error;
    }
  });

  ipcMain.handle('renderer:load-workspace-collections', async (event, workspacePath) => {
    try {
      if (!workspacePath) {
        throw new Error('Workspace path is undefined');
      }

      validateWorkspacePath(workspacePath);
      return getWorkspaceCollections(workspacePath);
    } catch (error) {
      throw error;
    }
  });

  ipcMain.handle('renderer:load-unopenable-workspace-collections', async (event, workspacePath) => {
    try {
      if (!workspacePath) {
        throw new Error('Workspace path is undefined');
      }

      validateWorkspacePath(workspacePath);
      return getUnopenableWorkspaceCollections(workspacePath);
    } catch (error) {
      throw error;
    }
  });

  ipcMain.handle('renderer:reorder-workspace-collections', async (event, workspacePath, collectionPaths) => {
    try {
      if (!workspacePath) {
        throw new Error('Workspace path is undefined');
      }
      validateWorkspacePath(workspacePath);
      await reorderWorkspaceCollections(workspacePath, collectionPaths);
    } catch (error) {
      throw error;
    }
  });

  ipcMain.handle('renderer:load-workspace-apispecs', async (event, workspacePath) => {
    try {
      if (!workspacePath) {
        throw new Error('Workspace path is undefined');
      }

      const workspaceFilePath = path.join(workspacePath, 'workspace.yml');

      if (!fs.existsSync(workspaceFilePath)) {
        throw new Error('Invalid workspace: workspace.yml not found');
      }

      const yamlContent = fs.readFileSync(workspaceFilePath, 'utf8');
      const workspaceConfig = yaml.load(yamlContent);

      if (!workspaceConfig || typeof workspaceConfig !== 'object') {
        return [];
      }

      const specs = Array.isArray(workspaceConfig.specs) ? workspaceConfig.specs : [];

      const resolvedSpecs = specs
        .map((spec) => {
          if (spec.path && !path.isAbsolute(spec.path)) {
            return {
              ...spec,
              path: path.join(workspacePath, spec.path)
            };
          }
          return spec;
        })
        .filter((spec) => spec.path && fs.existsSync(spec.path));

      return resolvedSpecs;
    } catch (error) {
      throw error;
    }
  });

  ipcMain.handle('renderer:get-last-opened-workspaces', async () => {
    try {
      const { validWorkspaces } = resolveLastOpenedWorkspacePaths(lastOpenedWorkspaces, {
        validateConfig: true
      });

      return validWorkspaces;
    } catch (error) {
      throw error;
    }
  });

  ipcMain.handle('renderer:rename-workspace', async (event, workspacePath, newName) => {
    try {
      await updateWorkspaceName(workspacePath, newName);
      return { success: true };
    } catch (error) {
      throw error;
    }
  });

  ipcMain.handle('renderer:close-workspace', async (event, workspacePath) => {
    try {
      lastOpenedWorkspaces.remove(workspacePath);
      globalEnvironmentsStore.removeActiveGlobalEnvironmentUidForWorkspace(workspacePath);

      if (workspaceWatcher) {
        await workspaceWatcher.removeWatcher(workspacePath);
      }

      return { success: true };
    } catch (error) {
      throw error;
    }
  });

  ipcMain.handle('renderer:export-workspace', async (event, workspacePath, workspaceName) => {
    try {
      if (!workspacePath || !fs.existsSync(workspacePath)) {
        throw new Error('Workspace path does not exist');
      }

      const defaultFileName = `${sanitizeName(workspaceName)}.zip`;
      const { filePath, canceled } = await dialog.showSaveDialog(mainWindow, {
        title: 'Export Workspace',
        defaultPath: defaultFileName,
        filters: [{ name: 'Zip Files', extensions: ['zip'] }]
      });

      if (canceled || !filePath) {
        return { success: false, canceled: true };
      }

      const ignoredDirectories = ['node_modules', '.git'];

      await new Promise((resolve, reject) => {
        const output = fs.createWriteStream(filePath);
        const archive = archiver('zip', { zlib: { level: 9 } });

        output.on('close', () => {
          resolve();
        });

        archive.on('error', (err) => {
          reject(err);
        });

        archive.pipe(output);

        const addDirectoryToArchive = (dirPath, archivePath) => {
          const entries = fs.readdirSync(dirPath, { withFileTypes: true });

          for (const entry of entries) {
            const fullPath = path.join(dirPath, entry.name);
            const entryArchivePath = archivePath ? path.join(archivePath, entry.name) : entry.name;

            if (entry.isDirectory()) {
              if (!ignoredDirectories.includes(entry.name)) {
                addDirectoryToArchive(fullPath, entryArchivePath);
              }
            } else {
              archive.file(fullPath, { name: entryArchivePath });
            }
          }
        };

        addDirectoryToArchive(workspacePath, '');
        archive.finalize();
      });

      return { success: true, filePath };
    } catch (error) {
      throw error;
    }
  });

  ipcMain.handle('renderer:import-workspace', async (event, zipFilePath, extractLocation) => {
    try {
      if (!zipFilePath || !fs.existsSync(zipFilePath)) {
        throw new Error('Zip file does not exist');
      }

      if (!extractLocation || !fs.existsSync(extractLocation)) {
        throw new Error('Extract location does not exist');
      }

      const tempDir = path.join(extractLocation, `_bruno_temp_${Date.now()}`);
      await fsExtra.ensureDir(tempDir);

      try {
        await extractZip(zipFilePath, { dir: tempDir });

        const extractedItems = fs.readdirSync(tempDir);
        let workspaceDir = tempDir;

        if (extractedItems.length === 1) {
          const singleItem = path.join(tempDir, extractedItems[0]);
          if (fs.statSync(singleItem).isDirectory()) {
            workspaceDir = singleItem;
          }
        }

        const workspaceYmlPath = path.join(workspaceDir, 'workspace.yml');
        if (!fs.existsSync(workspaceYmlPath)) {
          throw new Error('Invalid workspace: workspace.yml not found in the zip file');
        }

        const workspaceConfig = yaml.load(fs.readFileSync(workspaceYmlPath, 'utf8'));
        const workspaceName = workspaceConfig.info.name || 'Imported Workspace';
        const sanitizedName = sanitizeName(workspaceName);

        let finalWorkspacePath = path.join(extractLocation, sanitizedName);
        let counter = 1;
        while (fs.existsSync(finalWorkspacePath)) {
          finalWorkspacePath = path.join(extractLocation, `${sanitizedName} (${counter})`);
          counter++;
        }

        if (workspaceDir !== tempDir) {
          await fsExtra.move(workspaceDir, finalWorkspacePath);
          await fsExtra.remove(tempDir);
        } else {
          await fsExtra.move(tempDir, finalWorkspacePath);
        }

        validateWorkspacePath(finalWorkspacePath);

        const finalConfig = readWorkspaceConfig(finalWorkspacePath);
        validateWorkspaceConfig(finalConfig);

        const workspaceUid = getWorkspaceUid(finalWorkspacePath);
        const isDefault = workspaceUid === 'default';
        const configForClient = prepareWorkspaceConfigForClient(finalConfig, finalWorkspacePath, isDefault);

        rememberWorkspacePath(finalWorkspacePath);
        lastOpenedWorkspaces.add(finalWorkspacePath);

        mainWindow.webContents.send('main:workspace-opened', finalWorkspacePath, workspaceUid, configForClient);

        if (workspaceWatcher) {
          workspaceWatcher.addWatcher(mainWindow, finalWorkspacePath);
        }

        return {
          success: true,
          workspaceConfig: configForClient,
          workspaceUid,
          workspacePath: finalWorkspacePath
        };
      } catch (error) {
        await fsExtra.remove(tempDir).catch(() => {});
        throw error;
      }
    } catch (error) {
      throw error;
    }
  });

  ipcMain.handle('renderer:save-workspace-docs', async (event, workspacePath, docs) => {
    try {
      return await updateWorkspaceDocs(workspacePath, docs);
    } catch (error) {
      throw error;
    }
  });

  ipcMain.handle('renderer:load-workspace-environments', async (event, workspacePath) => {
    try {
      const result = await globalEnvironmentsManager.getGlobalEnvironments(workspacePath);
      return result.globalEnvironments;
    } catch (error) {
      throw error;
    }
  });

  ipcMain.handle('renderer:create-workspace-environment', async (event, workspacePath, environmentName) => {
    try {
      return await globalEnvironmentsManager.createGlobalEnvironment(workspacePath, {
        name: environmentName,
        variables: []
      });
    } catch (error) {
      throw error;
    }
  });

  ipcMain.handle('renderer:delete-workspace-environment', async (event, workspacePath, environmentUid) => {
    try {
      return await globalEnvironmentsManager.deleteGlobalEnvironment(workspacePath, { environmentUid });
    } catch (error) {
      throw error;
    }
  });

  ipcMain.handle('renderer:import-workspace-environment', async (event, workspacePath, environmentData) => {
    try {
      return await globalEnvironmentsManager.createGlobalEnvironment(workspacePath, {
        name: environmentData.name || 'Imported Environment',
        variables: environmentData.variables || []
      });
    } catch (error) {
      throw error;
    }
  });

  ipcMain.handle('renderer:update-workspace-environment', async (event, workspacePath, environmentUid, environmentData) => {
    try {
      return await globalEnvironmentsManager.saveGlobalEnvironment(workspacePath, {
        environmentUid,
        variables: environmentData.variables || []
      });
    } catch (error) {
      throw error;
    }
  });

  ipcMain.handle('renderer:rename-workspace-environment', async (event, workspacePath, environmentUid, newName) => {
    try {
      return await globalEnvironmentsManager.renameGlobalEnvironment(workspacePath, {
        environmentUid,
        name: newName
      });
    } catch (error) {
      throw error;
    }
  });

  ipcMain.handle('renderer:copy-workspace-environment', async (event, workspacePath, environmentUid, newName) => {
    try {
      const result = await globalEnvironmentsManager.getGlobalEnvironments(workspacePath);
      const sourceEnv = result.globalEnvironments.find((env) => env.uid === environmentUid);

      if (!sourceEnv) {
        throw new Error('Source environment not found');
      }

      // Create new environment with copied variables
      return await globalEnvironmentsManager.createGlobalEnvironment(workspacePath, {
        name: newName,
        variables: sourceEnv.variables || []
      });
    } catch (error) {
      throw error;
    }
  });

  ipcMain.handle('renderer:add-collection-to-workspace', async (event, workspacePath, collection) => {
    try {
      const normalizedCollection = normalizeCollectionEntry(workspacePath, collection);
      const updatedCollections = await addCollectionToWorkspace(workspacePath, normalizedCollection);
      const workspaceUid = getWorkspaceUid(workspacePath);
      rememberWorkspacePath(workspacePath);
      if (normalizedCollection.path) {
        const collectionPath = resolvePersistedCollectionPath(workspacePath, normalizedCollection);
        const collectionUid = require('../utils/common').generateCollectionUid(collectionPath);
        if (getCollectionSession(collectionUid)) {
          registerCollectionWorkspace(collectionUid, getWorkspaceIdentity(workspaceUid, workspacePath));
        }
      }

      const workspaceConfig = readWorkspaceConfig(workspacePath);
      const isDefault = workspaceUid === 'default';
      const configForClient = prepareWorkspaceConfigForClient(workspaceConfig, workspacePath, isDefault);
      mainWindow.webContents.send('main:workspace-config-updated', workspacePath, workspaceUid, configForClient);

      return updatedCollections;
    } catch (error) {
      throw error;
    }
  });

  ipcMain.handle('renderer:ensure-collections-folder', async (event, workspacePath) => {
    try {
      const collectionsPath = path.join(workspacePath, 'collections');
      if (!fs.existsSync(collectionsPath)) {
        await createDirectory(collectionsPath);
      }
      return collectionsPath;
    } catch (error) {
      throw error;
    }
  });

  ipcMain.handle('renderer:start-workspace-watcher', async (event, workspacePath) => {
    try {
      if (workspaceWatcher) {
        workspaceWatcher.addWatcher(mainWindow, workspacePath);
      }
      return true;
    } catch (error) {
      throw error;
    }
  });

  const getKnownWorkspaceCoveragePaths = (collectionUid, selectedWorkspacePath) => {
    const workspacePaths = [selectedWorkspacePath];
    const errors = [];

    try {
      const lastOpened = lastOpenedWorkspaces.getAll();
      if (!Array.isArray(lastOpened)) {
        errors.push(new Error('Last-opened workspace coverage is unavailable'));
      } else {
        for (const knownPath of lastOpened) {
          if (typeof knownPath !== 'string' || knownPath.length === 0) {
            errors.push(new Error('Last-opened workspace coverage contains an invalid path'));
          } else {
            workspacePaths.push(knownPath);
          }
        }
      }
    } catch (error) {
      errors.push(new Error(`Unable to read last-opened workspace coverage: ${error.message}`, { cause: error }));
    }

    let defaultWorkspacePath = null;
    try {
      defaultWorkspacePath = defaultWorkspaceManager.getDefaultWorkspacePath();
      if (defaultWorkspacePath) {
        workspacePaths.push(defaultWorkspacePath);
      }
    } catch (error) {
      errors.push(new Error(`Unable to read default workspace coverage: ${error.message}`, { cause: error }));
    }

    try {
      for (const capability of getCollectionWorkspaces(collectionUid)) {
        if (capability.workspacePath && capability.workspacePath !== 'default') {
          workspacePaths.push(capability.workspacePath);
        } else if (capability.workspaceUid === 'default' && defaultWorkspacePath) {
          workspacePaths.push(defaultWorkspacePath);
        } else {
          errors.push(new Error(`Workspace path coverage is unavailable for ${capability.workspaceUid || 'an unknown workspace'}`));
        }
      }
    } catch (error) {
      errors.push(new Error(`Unable to verify registered workspace coverage: ${error.message}`, { cause: error }));
    }

    try {
      workspaceJournal.initializeKnownWorkspaces(workspacePaths);
    } catch (error) {
      errors.push(new Error(`Unable to update durable workspace coverage: ${error.message}`, { cause: error }));
    }
    const durableCoverage = workspaceJournal.getCoverage();
    return {
      errors: [...errors, ...durableCoverage.errors],
      workspacePaths: durableCoverage.workspacePaths
    };
  };

  const getPersistedReferenceCoverage = async (
    collectionUid,
    workspacePath,
    collectionPath,
    collectionIdentity = null,
    protectDescendants = false,
    canonicalCollectionPath = collectionPath
  ) => {
    const knownCoverage = getKnownWorkspaceCoveragePaths(collectionUid, workspacePath);
    if (protectDescendants) {
      for (const knownWorkspacePath of knownCoverage.workspacePaths) {
        if (isSameOrDescendantPath(knownWorkspacePath, collectionPath)) {
          throw new Error('Cannot delete a collection that contains a known workspace');
        }
        let canonicalWorkspacePath;
        try {
          canonicalWorkspacePath = await fs.promises.realpath(knownWorkspacePath);
        } catch (error) {
          knownCoverage.errors.push(new Error(
            `Unable to verify known workspace identity ${knownWorkspacePath}: ${error.message}`,
            { cause: error }
          ));
          continue;
        }
        if (isSameOrDescendantPath(canonicalWorkspacePath, canonicalCollectionPath)) {
          throw new Error('Cannot delete a collection that contains a known workspace');
        }
      }
    }
    const persistedCoverage = await scanPersistedCollectionReferences({
      workspacePaths: knownCoverage.workspacePaths,
      collectionPath,
      collectionIdentity,
      includeDescendants: protectDescendants,
      canonicalCollectionPath,
      readConfig: readWorkspaceConfig
    });
    const errors = [...knownCoverage.errors, ...persistedCoverage.errors];
    return {
      complete: errors.length === 0,
      errors,
      references: persistedCoverage.references
    };
  };

  const broadcastWorkspaceConfig = (workspacePath, config) => {
    const workspaceUid = getWorkspaceUid(workspacePath);
    const isDefault = workspaceUid === 'default';
    const configForClient = prepareWorkspaceConfigForClient(config, workspacePath, isDefault);
    mainWindow.webContents.send('main:workspace-config-updated', workspacePath, workspaceUid, configForClient);
  };

  const persistManifestPhase = (manifest, phase, extra = {}) => {
    const nextManifest = {
      ...manifest,
      ...extra,
      phase,
      updatedAt: new Date().toISOString()
    };
    workspaceJournal.persistDeletion(nextManifest);
    Object.assign(manifest, nextManifest);
    return manifest;
  };

  const pendingDeletionForRenderer = (manifest, error = manifest.error || null) => ({
    recoveryId: manifest.operationId,
    phase: manifest.phase,
    retryable: ['config-committed', 'deleting'].includes(manifest.phase),
    workspaceUid: manifest.workspace.uid,
    workspacePath: manifest.workspace.path,
    collectionUid: manifest.collection.uid,
    collectionPath: manifest.root.originalPath,
    error
  });

  const recoveryRequiredError = (pending, cause) => {
    const error = new Error(
      `Collection removal committed; deletion recovery ${pending.recoveryId} is required: ${cause.message}`,
      { cause }
    );
    error.code = 'WORKSPACE_DELETION_RECOVERY_REQUIRED';
    error.committed = true;
    error.recoveryId = pending.recoveryId;
    error.retryable = pending.retryable;
    return error;
  };

  const markDeletionConflict = (manifest, error) => {
    try {
      workspaceJournal.markDeletionConflict(manifest.operationId, error.message);
    } catch (journalError) {
      return new AggregateError([error, journalError], 'Workspace deletion recovery is conflicted and could not be recorded');
    }
    return error;
  };

  const activeDeletionRecoveries = new Map();
  const recoverPendingDeletionOnce = async (operationId) => {
    let loaded;
    try {
      loaded = workspaceJournal.readDeletion(operationId);
    } catch (error) {
      const fallback = workspaceJournal.state?.deletions?.[operationId]?.manifest;
      if (fallback) markDeletionConflict(fallback, error);
      return fallback ? pendingDeletionForRenderer({ ...fallback, phase: 'conflict' }, error.message) : null;
    }
    if (!loaded) return null;

    const { manifestMissing, centralPhase, ...manifest } = loaded;
    let identity;
    let quarantineIdentity = null;
    try {
      identity = deserializeIdentity(manifest.root.identity);
      if (manifest.root.quarantineIdentity) {
        quarantineIdentity = deserializePathIdentity(manifest.root.quarantineIdentity);
      }
    } catch (error) {
      markDeletionConflict(manifest, error);
      return pendingDeletionForRenderer({ ...manifest, phase: 'conflict' }, error.message);
    }

    let shouldDelete = false;
    let recoveredResult = null;
    try {
      await withWorkspaceConfigTransaction(manifest.workspace.path, async ({ initialSnapshot }) => {
        const deletionMayHaveStarted = ['config-committed', 'deleting'].includes(manifest.phase)
          || ['config-committed', 'deleting'].includes(centralPhase);
        const originalStats = await inspectCollectionProofAtPath(
          manifest.root.originalPath,
          identity,
          manifest.root.marker
        );
        const quarantineStats = await inspectCollectionProofAtPath(
          manifest.root.quarantinePath,
          identity,
          manifest.root.marker,
          { allowMissingMarker: deletionMayHaveStarted, quarantineIdentity, requireMarker: true }
        );
        if (quarantineStats && !quarantineIdentity) {
          quarantineIdentity = {
            dev: quarantineStats.dev,
            ino: quarantineStats.ino,
            birthtimeNs: quarantineStats.birthtimeNs
          };
          manifest.root = {
            ...manifest.root,
            quarantineIdentity: serializePathIdentity(quarantineIdentity)
          };
        }

        let configState;
        if (initialSnapshot.revision === manifest.config.beforeRevision) {
          configState = 'before';
        } else if (initialSnapshot.revision === manifest.config.afterRevision) {
          configState = 'after';
        } else {
          if (!Array.isArray(initialSnapshot.config.collections)) {
            throw new Error('Workspace collection references are malformed during deletion recovery');
          }
          let invalidReference = false;
          const matchingReferences = initialSnapshot.config.collections.filter((collection) => {
            const persistedPath = resolvePersistedCollectionPath(manifest.workspace.path, collection);
            if (!persistedPath) {
              invalidReference = true;
              return false;
            }
            return getPathKey(persistedPath) === getPathKey(manifest.root.originalPath);
          });
          if (matchingReferences.length > 1) {
            throw new Error('Workspace contains ambiguous collection entries during deletion recovery');
          }
          if (matchingReferences.length === 0 && invalidReference) {
            throw new Error('Workspace collection reference coverage is unknown during deletion recovery');
          }
          configState = matchingReferences.length === 1 ? 'before' : 'after';
        }

        if (configState === 'before') {
          if (originalStats && quarantineStats) {
            throw new Error('Both collection and quarantine paths exist during deletion recovery');
          }
          if (quarantineStats) {
            await restoreQuarantinedCollectionRoot(
              manifest.root.originalPath,
              manifest.root.quarantinePath,
              identity,
              manifest.root.marker,
              quarantineIdentity
            );
          } else if (!originalStats) {
            throw new Error('Collection root is missing before the workspace config was committed');
          }
          await removeCollectionOperationMarker(manifest.root.originalPath, manifest.root.marker);
          workspaceJournal.completeDeletion(operationId);
          recoveredResult = { success: true, recovered: true, rolledBack: true, recoveryId: operationId };
          return;
        }
        if (originalStats) {
          if (quarantineStats) {
            throw new Error('Both collection and quarantine paths exist after the workspace config was committed');
          }
          await removeCollectionOperationMarker(manifest.root.originalPath, manifest.root.marker);
          workspaceJournal.completeDeletion(operationId);
          recoveredResult = {
            success: true,
            recovered: true,
            filesRetained: true,
            recoveryId: operationId
          };
          return;
        }
        if (!quarantineStats) {
          workspaceJournal.completeDeletion(operationId);
          recoveredResult = { success: true, recovered: true, recoveryId: operationId };
          return;
        }

        let coverage = null;
        let retainFilesReason = null;
        try {
          await assertCollectionParentIdentity(identity);
          const canonicalParentPath = await fs.promises.realpath(identity.parentPath);
          const canonicalCollectionPath = path.join(
            canonicalParentPath,
            path.basename(manifest.root.originalPath)
          );
          coverage = await getPersistedReferenceCoverage(
            manifest.collection.uid,
            manifest.workspace.path,
            manifest.root.originalPath,
            identity,
            true,
            canonicalCollectionPath
          );
          if (!coverage.complete) retainFilesReason = createCoverageError(coverage);
          else if (coverage.references.length > 0) {
            retainFilesReason = new Error('Collection gained a workspace reference during deletion recovery');
          }
        } catch (error) {
          retainFilesReason = error;
        }
        if (retainFilesReason) {
          await restoreQuarantinedCollectionRoot(
            manifest.root.originalPath,
            manifest.root.quarantinePath,
            identity,
            manifest.root.marker,
            quarantineIdentity
          );
          await removeCollectionOperationMarker(manifest.root.originalPath, manifest.root.marker);
          workspaceJournal.completeDeletion(operationId);
          recoveredResult = {
            success: true,
            recovered: true,
            filesRetained: true,
            recoveryId: operationId,
            reason: retainFilesReason.message
          };
          return;
        }

        if (manifestMissing || centralPhase !== 'config-committed' || manifest.phase !== 'config-committed') {
          persistManifestPhase(manifest, 'config-committed', { error: null });
        }
        shouldDelete = true;
      });
    } catch (error) {
      const conflict = markDeletionConflict(manifest, error);
      return pendingDeletionForRenderer({ ...manifest, phase: 'conflict' }, conflict.message);
    }

    if (!shouldDelete) return recoveredResult;
    try {
      persistManifestPhase(manifest, 'deleting', { error: null });
      await deleteQuarantinedCollection(
        manifest.root.quarantinePath,
        identity,
        manifest.root.marker,
        quarantineIdentity
      );
      workspaceJournal.completeDeletion(operationId);
      return { success: true, recovered: true, recoveryId: operationId };
    } catch (error) {
      let proof;
      try {
        proof = await inspectCollectionProofAtPath(
          manifest.root.quarantinePath,
          identity,
          manifest.root.marker,
          { allowMissingMarker: true, quarantineIdentity, requireMarker: true }
        );
      } catch (proofError) {
        error = markDeletionConflict(
          manifest,
          new AggregateError([error, proofError], 'Collection tombstone proof was lost')
        );
        return pendingDeletionForRenderer({ ...manifest, phase: 'conflict' }, error.message);
      }
      if (!proof && !error.collectionQuarantineRemoved) {
        error = markDeletionConflict(manifest, error);
        return pendingDeletionForRenderer({ ...manifest, phase: 'conflict' }, error.message);
      }
      try {
        persistManifestPhase(manifest, 'config-committed', { error: error.message });
      } catch (journalError) {
        error = new AggregateError([error, journalError], 'Deletion retry failed and its state could not be updated');
      }
      return pendingDeletionForRenderer(manifest, error.message);
    }
  };

  const recoverPendingDeletion = (operationId) => {
    const activeRecovery = activeDeletionRecoveries.get(operationId);
    if (activeRecovery) return activeRecovery;
    const recovery = recoverPendingDeletionOnce(operationId).finally(() => {
      activeDeletionRecoveries.delete(operationId);
    });
    activeDeletionRecoveries.set(operationId, recovery);
    return recovery;
  };

  const recoverPendingDeletions = async () => {
    const results = [];
    for (const operationId of workspaceJournal.getPendingDeletionIds()) {
      results.push(await recoverPendingDeletion(operationId));
    }
    return results.filter(Boolean);
  };

  const startupRecoveryPromise = recoverPendingDeletions().catch((error) => {
    migrationErrors.push(error);
    return [];
  });

  const listPendingDeletions = () => (
    workspaceJournal.getPendingDeletionIds().map((operationId) => {
      try {
        return pendingDeletionForRenderer(workspaceJournal.readDeletion(operationId));
      } catch (error) {
        const manifest = workspaceJournal.state.deletions[operationId].manifest;
        return pendingDeletionForRenderer({ ...manifest, phase: 'conflict' }, error.message);
      }
    })
  );

  ipcMain.handle('renderer:get-pending-workspace-deletions', async () => {
    await startupRecoveryPromise;
    return listPendingDeletions();
  });

  ipcMain.handle('renderer:retry-workspace-deletion', async (event, operationId) => {
    await startupRecoveryPromise;
    if (typeof operationId !== 'string' || operationId.length === 0) {
      throw new Error('Workspace deletion recovery ID is required');
    }
    let pending = null;
    try {
      pending = workspaceJournal.readDeletion(operationId);
    } catch (_) {}
    const result = await recoverPendingDeletion(operationId);
    if (!result) throw new Error('Workspace deletion recovery was not found');
    if (result.success && !result.rolledBack && pending) {
      broadcastWorkspaceConfig(pending.workspace.path, readWorkspaceConfig(pending.workspace.path));
    }
    return result;
  });

  ipcMain.handle('renderer:remove-collection-from-workspace', async (event, workspaceUid, workspacePath, collectionPath, options = {}) => {
    await startupRecoveryPromise;
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new Error('Collection removal options must be an object');
    }
    if (options.deleteFiles !== undefined && typeof options.deleteFiles !== 'boolean') {
      throw new Error('Collection removal deleteFiles option must be a boolean');
    }
    const deleteFiles = options.deleteFiles ?? false;
    workspacePath = normalizeAbsolutePath(workspacePath, 'Workspace path');
    const logicalCollectionPath = normalizeAbsolutePath(collectionPath, 'Collection path');
    const { generateCollectionUid } = require('../utils/common');
    const collectionUid = generateCollectionUid(logicalCollectionPath);

    for (const operationId of workspaceJournal.getPendingDeletionIds()) {
      const pending = workspaceJournal.readDeletion(operationId);
      if (getPathKey(pending.root.originalPath) === getPathKey(logicalCollectionPath)) {
        if (!deleteFiles
          || getPathKey(pending.workspace.path) !== getPathKey(workspacePath)
          || pending.workspace.uid !== workspaceUid) {
          throw new Error('Collection deletion recovery does not match the selected workspace');
        }
        const recovery = await recoverPendingDeletion(operationId);
        if (recovery?.success && !recovery.rolledBack) return true;
        if (recovery?.rolledBack) {
          throw new Error('The interrupted collection deletion was rolled back; retry the removal');
        }
        throw recoveryRequiredError(recovery, new Error('A previous deletion is still pending'));
      }
    }

    let collectionIdentity = null;
    let canonicalCollectionPath = null;
    let correctWorkspaceUid = null;
    let persistedCollection = null;
    let originalWorkspaceConfig = null;
    let originalWorkspaceFileContent = null;
    let originalWorkspaceRevision = null;
    let updatedWorkspaceConfig = null;
    let updatedWorkspaceContent = null;
    let updatedWorkspaceRevision = null;
    let quarantinePath = null;
    let quarantineIdentity = null;
    let manifest = null;
    let marker = null;
    let configAttempted = false;
    let configCommitted = false;
    let detached = false;
    let lifecycle = null;
    let lifecycleOutcomeSent = false;
    let completedTeardownToken = null;
    let workspaceCapability = null;
    let workspaceCapabilityAdded = false;
    let postCommitCoverage = null;
    let workspaceWatcherPaused = false;

    const lifecyclePayload = (extra = {}) => ({
      collectionUid,
      collectionPathname: logicalCollectionPath,
      workspacePathname: workspacePath,
      workspaceUid: correctWorkspaceUid,
      removalId: lifecycle?.removalId,
      ...extra
    });
    const sendLifecycle = (channel, extra = {}) => {
      mainWindow.webContents.send(channel, lifecyclePayload(extra));
    };
    const sendFinalInvalidation = (extra = {}) => {
      if (!lifecycle || lifecycleOutcomeSent) return;
      sendLifecycle('main:collection-mount-invalidated', { final: true, ...extra });
      lifecycleOutcomeSent = true;
    };
    const sendRecoveryRequired = async (extra = {}) => {
      if (!lifecycle || lifecycleOutcomeSent) return false;
      const brunoConfig = await getCollectionConfigFile(logicalCollectionPath);
      sendLifecycle('main:collection-watcher-recovery-required', { brunoConfig, ...extra });
      lifecycleOutcomeSent = true;
      return true;
    };
    const sendFailure = (error, phase) => {
      if (!lifecycle) return;
      sendLifecycle('main:collection-watcher-recovery-failed', {
        phase,
        error: error.message
      });
    };

    const drainCollectionSession = async () => {
      const acquiredState = getCollectionSession(collectionUid)?.state;
      const retry = ['cleanup-failed', 'detached'].includes(acquiredState);
      const teardown = beginCollectionTeardown(logicalCollectionPath, collectionUid, retry);
      if (teardown === null) return null;

      lifecycle = {
        acquiredState,
        removalId: randomUUID()
      };
      const cleanupCollectionMount = async () => {
        const managerUnmounted = await require('./mount').unmount(collectionUid);
        if (!managerUnmounted) {
          const collectionWatcher = require('../app/collection-watcher');
          await collectionWatcher.removeWatcher(logicalCollectionPath, mainWindow, collectionUid);
        }
      };

      try {
        await waitForCollectionOperations(teardown);
        try {
          await cleanupCollectionMount();
        } catch (cleanupError) {
          try {
            await cleanupCollectionMount();
          } catch (retryError) {
            throw new AggregateError(
              [cleanupError, retryError],
              'Failed to safely detach collection from workspace'
            );
          }
        }
        completeCollectionTeardown(teardown);
        completedTeardownToken = teardown;
        detached = true;
        return teardown;
      } catch (error) {
        failCollectionTeardown(teardown);
        throw error;
      }
    };

    let transactionFailure = null;
    let watcherResumeError = null;
    try {
      await withWorkspaceConfigTransaction(workspacePath, async (transaction) => {
        const { initialSnapshot } = transaction;
        validateWorkspacePath(workspacePath);
        originalWorkspaceConfig = initialSnapshot.config;
        originalWorkspaceFileContent = initialSnapshot.content;
        originalWorkspaceRevision = initialSnapshot.revision;
        validateWorkspaceConfig(originalWorkspaceConfig);
        correctWorkspaceUid = getWorkspaceUid(workspacePath);
        if (typeof workspaceUid !== 'string' || workspaceUid !== correctWorkspaceUid) {
          throw new Error('Workspace UID does not match the selected workspace path');
        }

        persistedCollection = findExactPersistedCollectionEntry(
          workspacePath,
          originalWorkspaceConfig,
          logicalCollectionPath
        );
        const workspaceIdentity = getWorkspaceIdentity(correctWorkspaceUid, workspacePath);
        const sessionAtStart = getCollectionSession(collectionUid);
        updatedWorkspaceConfig = {
          ...originalWorkspaceConfig,
          collections: originalWorkspaceConfig.collections.filter((entry) => entry !== persistedCollection)
        };
        updatedWorkspaceContent = generateYamlContent(updatedWorkspaceConfig);
        updatedWorkspaceRevision = getWorkspaceConfigRevision(updatedWorkspaceContent);

        try {
          if (deleteFiles) {
            if (!sessionAtStart) {
              throw new Error('Collection deletion requires a pre-existing authorized collection session');
            }
            if (isSameOrDescendantPath(workspacePath, logicalCollectionPath)) {
              throw new Error('Cannot delete a collection that contains the selected workspace');
            }
            if (isSameOrDescendantPath(workspaceJournal.storagePath, logicalCollectionPath)) {
              throw new Error('Cannot delete a collection that contains Bruno application state');
            }
            workspaceCapability = resolveCollectionWorkspaceCapability(collectionUid, workspaceIdentity);
            collectionIdentity = await readCollectionRootIdentity(logicalCollectionPath);
            canonicalCollectionPath = await fs.promises.realpath(logicalCollectionPath);
            const canonicalWorkspacePath = await fs.promises.realpath(workspacePath);
            const canonicalJournalDirectory = await fs.promises.realpath(path.dirname(workspaceJournal.storagePath));
            if (isSameOrDescendantPath(canonicalWorkspacePath, canonicalCollectionPath)) {
              throw new Error('Cannot delete a collection that contains the selected workspace');
            }
            if (isSameOrDescendantPath(canonicalJournalDirectory, canonicalCollectionPath)) {
              throw new Error('Cannot delete a collection that contains Bruno application state');
            }
            const coverage = await getPersistedReferenceCoverage(
              collectionUid,
              workspacePath,
              logicalCollectionPath,
              collectionIdentity,
              true,
              canonicalCollectionPath
            );
            if (!coverage.complete) throw createCoverageError(coverage);
            if (coverage.references.length !== 1
              || getPathKey(coverage.references[0].workspacePath) !== getPathKey(workspacePath)
              || !isDeepStrictEqual(coverage.references[0].collection, persistedCollection)) {
              throw new Error('Cannot delete a collection that is still used by another workspace');
            }
          } else if (sessionAtStart) {
            collectionIdentity = await readCollectionTargetIdentity(logicalCollectionPath).catch(() => null);
            if (hasCollectionWorkspace(collectionUid, workspaceIdentity)) {
              workspaceCapability = resolveCollectionWorkspaceCapability(collectionUid, workspaceIdentity);
            } else {
              workspaceCapability = registerCollectionWorkspace(collectionUid, workspaceIdentity);
              workspaceCapabilityAdded = true;
            }
          }

          if (sessionAtStart) {
            const teardown = await drainCollectionSession();
            if (teardown === null) {
              throw new Error('Collection teardown ownership no longer matches the active session');
            }
          }

          transaction.assertRevision(originalWorkspaceRevision);
          if (deleteFiles) {
            await assertIdentityAtPath(logicalCollectionPath, collectionIdentity, 'Collection root');
            const coverage = await getPersistedReferenceCoverage(
              collectionUid,
              workspacePath,
              logicalCollectionPath,
              collectionIdentity,
              true,
              canonicalCollectionPath
            );
            if (!coverage.complete) throw createCoverageError(coverage);
            if (coverage.references.length !== 1
              || getPathKey(coverage.references[0].workspacePath) !== getPathKey(workspacePath)
              || !isDeepStrictEqual(coverage.references[0].collection, persistedCollection)) {
              throw new Error('Cannot delete a collection that is still used by another workspace');
            }

            await assertCollectionParentIdentity(collectionIdentity);
            const operationId = lifecycle.removalId;
            quarantinePath = path.join(collectionIdentity.parentPath, `.bruno-delete-${operationId}`);
            const manifestPath = `${quarantinePath}.json`;
            if (await readIdentityIfPresent(quarantinePath) || await readIdentityIfPresent(manifestPath)) {
              throw new Error('Collection deletion operation path already exists');
            }
            marker = createCollectionOperationMarker(operationId);
            manifest = {
              version: MANIFEST_VERSION,
              operationId,
              phase: 'prepared',
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              manifestPath,
              workspace: {
                uid: correctWorkspaceUid,
                path: normalizeAbsolutePath(workspacePath, 'Workspace path')
              },
              config: {
                beforeRevision: originalWorkspaceRevision,
                afterRevision: updatedWorkspaceRevision
              },
              collection: {
                uid: collectionUid,
                persistedEntry: JSON.parse(JSON.stringify(persistedCollection))
              },
              root: {
                originalPath: logicalCollectionPath,
                quarantinePath,
                identity: serializeIdentity(collectionIdentity),
                marker: { name: marker.name, digest: marker.digest }
              }
            };

            workspaceJournal.beginDeletion(manifest);
            await writeCollectionOperationMarker(logicalCollectionPath, collectionIdentity, marker);
            workspaceJournal.persistDeletion(manifest);
            await assertCollectionParentIdentity(collectionIdentity);
            const quarantineStats = await quarantineCollectionRoot(
              logicalCollectionPath,
              quarantinePath,
              collectionIdentity,
              manifest.root.marker
            );
            quarantineIdentity = {
              dev: quarantineStats.dev,
              ino: quarantineStats.ino,
              birthtimeNs: quarantineStats.birthtimeNs
            };
            manifest.root = {
              ...manifest.root,
              quarantineIdentity: serializePathIdentity(quarantineIdentity)
            };
            persistManifestPhase(manifest, 'quarantined');
          }

          if (workspaceWatcher) {
            workspaceWatcherPaused = true;
            await workspaceWatcher.removeWatcher(workspacePath);
          }
          configAttempted = true;
          await transaction.writeContent(updatedWorkspaceContent, originalWorkspaceRevision);
          postCommitCoverage = await getPersistedReferenceCoverage(
            collectionUid,
            workspacePath,
            logicalCollectionPath,
            collectionIdentity,
            deleteFiles,
            canonicalCollectionPath || logicalCollectionPath
          );
          if (!deleteFiles && !collectionIdentity) {
            postCommitCoverage = {
              ...postCommitCoverage,
              complete: false,
              errors: [
                ...postCommitCoverage.errors,
                new Error('Physical collection reference coverage is unavailable without an acquired filesystem identity')
              ]
            };
          }
          if (deleteFiles) {
            if (!postCommitCoverage.complete) throw createCoverageError(postCommitCoverage);
            if (postCommitCoverage.references.length > 0) {
              throw new Error('Cannot delete a collection that is still used by another workspace');
            }
            persistManifestPhase(manifest, 'config-committed', { error: null });
          }
          configCommitted = true;
        } catch (operationError) {
          const rollbackErrors = [];
          let canRestoreCollection = true;
          if (configAttempted && !configCommitted) {
            let currentSnapshot;
            try {
              currentSnapshot = transaction.readSnapshot();
            } catch (error) {
              rollbackErrors.push(error);
              canRestoreCollection = false;
            }

            if (currentSnapshot?.revision === updatedWorkspaceRevision) {
              try {
                await transaction.writeContent(originalWorkspaceFileContent, updatedWorkspaceRevision);
              } catch (error) {
                try {
                  const rollbackSnapshot = transaction.readSnapshot();
                  if (rollbackSnapshot.revision !== originalWorkspaceRevision) {
                    rollbackErrors.push(error);
                    canRestoreCollection = false;
                  } else if (error.workspaceConfigDurabilityPending) {
                    try {
                      await transaction.writeContent(originalWorkspaceFileContent, originalWorkspaceRevision);
                    } catch (retryError) {
                      rollbackErrors.push(error, retryError);
                      canRestoreCollection = false;
                    }
                  }
                } catch (readError) {
                  rollbackErrors.push(error, readError);
                  canRestoreCollection = false;
                }
              }
            } else if (currentSnapshot && currentSnapshot.revision !== originalWorkspaceRevision) {
              rollbackErrors.push(new Error('Workspace configuration changed; refusing to overwrite it during rollback'));
              canRestoreCollection = false;
            }
          }

          if (deleteFiles && manifest && collectionIdentity) {
            if (canRestoreCollection) {
              try {
                await restoreQuarantinedCollectionRoot(
                  logicalCollectionPath,
                  quarantinePath,
                  collectionIdentity,
                  manifest.root.marker,
                  quarantineIdentity
                );
                await removeCollectionOperationMarker(logicalCollectionPath, manifest.root.marker);
                workspaceJournal.completeDeletion(manifest.operationId);
              } catch (error) {
                rollbackErrors.push(error);
              }
            } else {
              rollbackErrors.push(markDeletionConflict(
                manifest,
                new Error('Collection quarantine retained because workspace config rollback was unsafe')
              ));
            }
          }

          if (detached) {
            try {
              allowCollectionRemount(logicalCollectionPath, collectionUid, completedTeardownToken);
              await sendRecoveryRequired({ rollback: true });
            } catch (error) {
              rollbackErrors.push(error);
              try {
                sendFinalInvalidation({ rollbackFailed: true });
              } catch (eventError) {
                rollbackErrors.push(eventError);
              }
            }
          }

          if (workspaceCapabilityAdded && workspaceCapability) {
            try {
              unregisterCollectionWorkspace(collectionUid, workspaceCapability);
              workspaceCapability = null;
              workspaceCapabilityAdded = false;
            } catch (error) {
              rollbackErrors.push(error);
            }
          }

          const finalError = rollbackErrors.length > 0
            ? new AggregateError(
              [operationError, ...rollbackErrors],
              'Collection removal failed and could not be fully rolled back'
            )
            : operationError;
          try {
            sendFailure(finalError, configAttempted ? 'precommit' : 'teardown');
          } catch (eventError) {
            if (finalError instanceof AggregateError) finalError.errors.push(eventError);
          }
          throw finalError;
        }
      });
    } catch (error) {
      transactionFailure = error;
    }

    if (workspaceWatcherPaused) {
      try {
        await workspaceWatcher.addWatcher(mainWindow, workspacePath);
      } catch (error) {
        if (transactionFailure || !configCommitted) {
          transactionFailure = transactionFailure
            ? new AggregateError([transactionFailure, error], 'Collection removal failed and the workspace watcher could not be restored')
            : error;
        } else {
          watcherResumeError = error;
        }
      }
    }
    if (transactionFailure) throw transactionFailure;

    const postCommitErrors = watcherResumeError ? [watcherResumeError] : [];
    let deletionRecovery = null;
    if (deleteFiles) {
      let retainFilesReason = null;
      try {
        postCommitCoverage = await getPersistedReferenceCoverage(
          collectionUid,
          workspacePath,
          logicalCollectionPath,
          collectionIdentity,
          true,
          canonicalCollectionPath
        );
        if (!postCommitCoverage.complete) retainFilesReason = createCoverageError(postCommitCoverage);
        else if (postCommitCoverage.references.length > 0) {
          retainFilesReason = new Error('Collection gained a workspace reference before deletion completed');
        }
      } catch (error) {
        retainFilesReason = error;
        postCommitCoverage = {
          complete: false,
          errors: [error],
          references: []
        };
      }

      if (retainFilesReason) {
        try {
          await restoreQuarantinedCollectionRoot(
            logicalCollectionPath,
            quarantinePath,
            collectionIdentity,
            manifest.root.marker,
            quarantineIdentity
          );
          await removeCollectionOperationMarker(logicalCollectionPath, manifest.root.marker);
          workspaceJournal.completeDeletion(manifest.operationId);
        } catch (restoreError) {
          const conflict = markDeletionConflict(
            manifest,
            new AggregateError([retainFilesReason, restoreError], 'Collection files could not be retained safely')
          );
          deletionRecovery = pendingDeletionForRenderer({ ...manifest, phase: 'conflict' }, conflict.message);
          postCommitErrors.push(conflict);
        }
        postCommitErrors.push(retainFilesReason);
      } else {
        let tombstoneDeleted = false;
        try {
          persistManifestPhase(manifest, 'deleting', { error: null });
          await deleteQuarantinedCollection(
            quarantinePath,
            collectionIdentity,
            manifest.root.marker,
            quarantineIdentity
          );
          tombstoneDeleted = true;
          workspaceJournal.completeDeletion(manifest.operationId);
        } catch (error) {
          if (isCollectionDeletionIntegrityError(error)) {
            error = markDeletionConflict(manifest, error);
            deletionRecovery = pendingDeletionForRenderer({ ...manifest, phase: 'conflict' }, error.message);
          } else {
            let proof;
            try {
              proof = await inspectCollectionProofAtPath(
                quarantinePath,
                collectionIdentity,
                manifest.root.marker,
                { allowMissingMarker: true, quarantineIdentity, requireMarker: true }
              );
            } catch (proofError) {
              error = markDeletionConflict(manifest, new AggregateError([error, proofError], 'Collection tombstone proof was lost'));
              deletionRecovery = pendingDeletionForRenderer({ ...manifest, phase: 'conflict' }, error.message);
            }
            if (!deletionRecovery) {
              const tombstoneOwned = proof || tombstoneDeleted || error.collectionQuarantineRemoved;
              if (!tombstoneOwned) {
                error = markDeletionConflict(manifest, error);
                deletionRecovery = pendingDeletionForRenderer({ ...manifest, phase: 'conflict' }, error.message);
              } else {
                try {
                  persistManifestPhase(manifest, 'config-committed', { error: error.message });
                  deletionRecovery = pendingDeletionForRenderer(manifest, error.message);
                } catch (journalError) {
                  error = new AggregateError(
                    [error, journalError],
                    'Collection deletion failed and its recovery state could not be updated'
                  );
                  deletionRecovery = pendingDeletionForRenderer(manifest, error.message);
                }
              }
            }
          }
          postCommitErrors.push(error);
        }
      }
    }

    if (workspaceCapability) {
      try {
        unregisterCollectionWorkspace(collectionUid, workspaceCapability);
      } catch (error) {
        postCommitErrors.push(error);
      }
    }

    const hasAuthoritativeRemainingReferences = postCommitCoverage.complete
      && postCommitCoverage.references.length > 0;
    const canDisposeGlobally = postCommitCoverage.complete
      && postCommitCoverage.references.length === 0;
    if (canDisposeGlobally) {
      try {
        require('./mount').clearCollectionIndex(logicalCollectionPath);
        require('../store/bruno-config').clearBrunoConfig(collectionUid);
        require('../cache/requestUids').clearRequestUidsForCollection(logicalCollectionPath);
        if (getCollectionSession(collectionUid)) {
          unregisterCollectionSession(logicalCollectionPath, collectionUid);
        }
      } catch (error) {
        postCommitErrors.push(error);
      }
    } else if (detached) {
      try {
        allowCollectionRemount(logicalCollectionPath, collectionUid, completedTeardownToken);
        await sendRecoveryRequired({
          referenceCoverageUnknown: !postCommitCoverage.complete,
          shared: hasAuthoritativeRemainingReferences
        });
      } catch (error) {
        postCommitErrors.push(error);
      }
    }

    if (!deletionRecovery) {
      try {
        const isDefault = correctWorkspaceUid === 'default';
        const configForClient = prepareWorkspaceConfigForClient(
          readWorkspaceConfig(workspacePath),
          workspacePath,
          isDefault
        );
        mainWindow.webContents.send(
          'main:workspace-config-updated',
          workspacePath,
          correctWorkspaceUid,
          configForClient
        );
      } catch (error) {
        postCommitErrors.push(error);
      }
    }

    try {
      sendFinalInvalidation(deletionRecovery ? {
        deletionState: deletionRecovery.phase,
        recoveryRequired: true
      } : {});
    } catch (error) {
      postCommitErrors.push(error);
    }

    if (postCommitErrors.length > 0) {
      const postCommitError = postCommitErrors.length === 1
        ? postCommitErrors[0]
        : new AggregateError(postCommitErrors, 'Collection removal committed with recovery work remaining');
      try {
        sendFailure(postCommitError, deletionRecovery ? 'delete-tombstone' : 'postcommit');
      } catch (_) {}
      if (deletionRecovery) throw recoveryRequiredError(deletionRecovery, postCommitError);
      throw postCommitError;
    }

    return true;
  });

  ipcMain.handle('renderer:connect-collection-to-git', async (event, workspacePath, collectionPath, remoteUrl) => {
    try {
      if (typeof remoteUrl !== 'string' || remoteUrl.trim() === '') {
        throw new Error('A Git remote URL is required');
      }

      const trimmedUrl = remoteUrl.trim();
      if (!/^(https?:\/\/|git@|ssh:\/\/|git:\/\/).+/.test(trimmedUrl)) {
        throw new Error('Invalid Git remote URL');
      }

      const updatedConfig = await setCollectionGitRemote(workspacePath, collectionPath, trimmedUrl);
      broadcastWorkspaceConfig(workspacePath, updatedConfig);
      return true;
    } catch (error) {
      throw error;
    }
  });

  ipcMain.handle('renderer:disconnect-collection-from-git', async (event, workspacePath, collectionPath) => {
    try {
      const updatedConfig = await clearCollectionGitRemote(workspacePath, collectionPath);
      broadcastWorkspaceConfig(workspacePath, updatedConfig);
      return true;
    } catch (error) {
      throw error;
    }
  });

  ipcMain.handle('renderer:get-collection-workspaces', async (event, collectionPath) => {
    try {
      const workspacePaths = lastOpenedWorkspaces.getAll();
      const workspacesWithCollection = [];

      for (const workspacePath of workspacePaths) {
        try {
          const workspaceYmlPath = path.join(workspacePath, 'workspace.yml');
          if (fs.existsSync(workspaceYmlPath)) {
            const workspaceConfig = yaml.load(fs.readFileSync(workspaceYmlPath, 'utf8')) || {};
            const collections = workspaceConfig.collections || [];

            const hasCollection = collections.some((c) => {
              const resolvedPath = path.isAbsolute(c.path)
                ? c.path
                : path.resolve(workspacePath, c.path);
              return resolvedPath === collectionPath;
            });

            if (hasCollection) {
              workspacesWithCollection.push(workspacePath);
            }
          }
        } catch (error) {
          console.warn('Failed to check workspace collection:', error.message);
        }
      }

      return workspacesWithCollection;
    } catch (error) {
      return [];
    }
  });

  ipcMain.handle('renderer:get-default-workspace', async (event) => {
    try {
      const result = await defaultWorkspaceManager.ensureDefaultWorkspaceExists();
      if (!result) {
        return null;
      }

      const { workspacePath, workspaceUid } = result;
      rememberWorkspacePath(workspacePath);
      const workspaceConfig = readWorkspaceConfig(workspacePath);
      const configForClient = prepareWorkspaceConfigForClient(workspaceConfig, workspacePath, true);

      return {
        workspaceConfig: configForClient,
        workspaceUid,
        workspacePath
      };
    } catch (error) {
      console.error('Error getting default workspace:', error);
      return null;
    }
  });

  // Guard to prevent main:renderer-ready from running multiple times (only needed in dev mode due to strict mode)
  let rendererReadyProcessed = false;

  ipcMain.on('main:renderer-ready', async (win) => {
    if (isDev && rendererReadyProcessed) {
      return;
    }
    rendererReadyProcessed = true;

    try {
      await startupRecoveryPromise;
      let defaultWorkspacePath = null;

      const defaultResult = await defaultWorkspaceManager.ensureDefaultWorkspaceExists();
      if (defaultResult) {
        const { workspacePath, workspaceUid } = defaultResult;
        defaultWorkspacePath = workspacePath;
        rememberWorkspacePath(workspacePath);
        const workspaceConfig = readWorkspaceConfig(workspacePath);
        const configForClient = prepareWorkspaceConfigForClient(workspaceConfig, workspacePath, true);

        win.webContents.send('main:workspace-opened', workspacePath, workspaceUid, configForClient);

        if (workspaceWatcher) {
          workspaceWatcher.addWatcher(win, workspacePath);
        }
      }

      const { validWorkspaces } = resolveLastOpenedWorkspacePaths(lastOpenedWorkspaces, {
        defaultWorkspacePath
      });

      for (const workspacePath of validWorkspaces) {
        try {
          rememberWorkspacePath(workspacePath);
          const workspaceConfig = readWorkspaceConfig(workspacePath);
          const workspaceUid = getWorkspaceUid(workspacePath);
          const isDefault = workspaceUid === 'default';
          const configForClient = prepareWorkspaceConfigForClient(workspaceConfig, workspacePath, isDefault);

          win.webContents.send('main:workspace-opened', workspacePath, workspaceUid, configForClient);

          if (workspaceWatcher) {
            workspaceWatcher.addWatcher(win, workspacePath);
          }
        } catch (error) {
          console.error(`Error loading workspace ${workspacePath}:`, error);
          lastOpenedWorkspaces.remove(workspacePath);
        }
      }
    } catch (error) {
      console.error('Error initializing workspaces:', error);
    }

    win.webContents.send('main:workspaces-ready');
    ipcMain.emit('main:workspaces-ready', win);
  });

  return unregisterJournalObserver;
};

module.exports = registerWorkspaceIpc;
