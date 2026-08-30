const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');
const { app, ipcMain } = require('electron');
const Yup = require('yup');
const { isDirectory } = require('../utils/filesystem');
const { generateCollectionUid } = require('../utils/common');
const { transformBrunoConfigAfterRead } = require('../utils/transformBrunoConfig');
const { parseCollection } = require('@usebruno/filestore');
const snapshotManager = require('../services/snapshot');
const {
  authorizeCollectionSession,
  getCollectionSession,
  unregisterCollectionSession
} = require('../services/collection-session-registry');
const {
  getCollectionWorkspace,
  getCollectionWorkspaces,
  registerCollectionWorkspace,
  selectCollectionWorkspace,
  unregisterCollectionWorkspace
} = require('../store/process-env');
const { getWorkspaceUid } = require('../utils/workspace-config');
const { recoverInterruptedYmlMigration } = require('../services/yml-migration-transaction');
const {
  assertPinnedCollectionRoot,
  assertPinnedEntry,
  identityFromStats,
  lstatOrNull,
  normalizeForComparison,
  pinCollectionRoot,
  pinEntry,
  readPinnedFile,
  sameEntryIdentity,
  samePath
} = require('../services/collection-path-identity');

const MAX_COLLECTION_TREE_ENTRIES = 10000;
const MAX_COLLECTION_TREE_DEPTH = 100;

// Track scratch collection paths (temp directories for workspace scratch requests)
const scratchCollectionPaths = new Set();

// Register a scratch collection path
const registerScratchCollectionPath = (scratchPath) => {
  scratchCollectionPaths.add(path.normalize(scratchPath));
};

const unregisterScratchCollectionPath = (scratchPath) => {
  scratchCollectionPaths.delete(path.normalize(scratchPath));
};

const isScratchCollectionPath = (scratchPath) => {
  const normalizedPath = path.normalize(scratchPath);
  return [...scratchCollectionPaths].some((registeredPath) => path.relative(registeredPath, normalizedPath) === '');
};

// todo: bruno.json config schema validation errors must be propagated to the UI
const configSchema = Yup.object({
  name: Yup.string().max(256, 'name must be 256 characters or less').required('name is required'),
  type: Yup.string().oneOf(['collection']).required('type is required'),
  version: Yup.string().notRequired(),
  // Collection-level presets (defaults shared with the collection)
  presets: Yup.object({
    requestType: Yup.string().notRequired(),
    requestUrl: Yup.string().notRequired(),
    defaultEnvironment: Yup.string().notRequired()
  }).notRequired(),
  // For YAML format collections (opencollection)
  opencollection: Yup.string().notRequired(),
  // OpenAPI sync configuration (array, one entry per synced spec)
  openapi: Yup.array().of(
    Yup.object({
      sourceUrl: Yup.string().notRequired(),
      lastSyncDate: Yup.string().notRequired(),
      specHash: Yup.string().notRequired(),
      groupBy: Yup.string().oneOf(['tags', 'path']).notRequired(),
      autoCheck: Yup.boolean().notRequired(),
      autoCheckInterval: Yup.number().notRequired()
    })
  ).notRequired()
});

const validateSchema = async (config) => {
  try {
    await configSchema.validate(config);
  } catch (err) {
    return Promise.reject(new Error('bruno.json format is invalid in ' + config?.name));
  }
};

const readPinnedCollectionConfig = async (root) => {
  const ocYmlPath = path.join(root.logicalPath, 'opencollection.yml');
  const brunoJsonPath = path.join(root.logicalPath, 'bruno.json');
  const ymlStats = await lstatOrNull(ocYmlPath);
  const configPath = ymlStats ? ocYmlPath : brunoJsonPath;
  if (!ymlStats && !await lstatOrNull(brunoJsonPath)) {
    throw new Error('The collection is not valid (neither bruno.json nor opencollection.yml found)');
  }
  const configEntry = await pinEntry(root, configPath, 'file');
  const content = await readPinnedFile(root, configEntry);

  if (ymlStats) {
    try {
      const { brunoConfig } = parseCollection(content, { format: 'yml' });
      await validateSchema(brunoConfig);
      return { brunoConfig, configEntry };
    } catch (err) {
      throw new Error(`Unable to parse opencollection.yml: ${err.message}`);
    }
  }

  let brunoConfig;
  try {
    brunoConfig = JSON.parse(content);
  } catch (err) {
    throw new Error(`Unable to parse json in bruno.json in ${brunoJsonPath}`);
  }
  await validateSchema(brunoConfig);
  return { brunoConfig, configEntry };
};

const getCollectionConfigFile = async (pathname) => {
  const root = await pinCollectionRoot(pathname);
  return (await readPinnedCollectionConfig(root)).brunoConfig;
};

const forEachDirectoryEntry = async (directoryPathname, callback) => {
  const directory = await fs.promises.opendir(directoryPathname);
  for await (const entry of directory) await callback(entry);
};

const getPinnedCollectionStats = async (root) => {
  let sizeInBytes = 0n;
  let filesCount = 0;
  let entriesCount = 0;

  const scan = async (directoryPathname, depth = 0) => {
    if (depth > MAX_COLLECTION_TREE_DEPTH) throw new Error('Collection exceeds the maximum nesting depth');
    await assertPinnedCollectionRoot(root);
    await forEachDirectoryEntry(directoryPathname, async ({ name }) => {
      entriesCount += 1;
      if (entriesCount > MAX_COLLECTION_TREE_ENTRIES) {
        throw new Error(`Collection entry count exceeds ${MAX_COLLECTION_TREE_ENTRIES}`);
      }
      if (['node_modules', '.git'].includes(name)) return;
      const entryPathname = path.join(directoryPathname, name);
      const stats = await fs.promises.lstat(entryPathname, { bigint: true });
      const identity = identityFromStats(stats);
      if (identity.type === 'symlink') return;
      if (identity.type === 'directory') {
        const directory = await pinEntry(root, entryPathname, 'directory');
        await scan(directory.logicalPath, depth + 1);
      } else if (identity.type === 'file' && ['.bru', '.yml'].includes(path.extname(name).toLowerCase())) {
        const file = await pinEntry(root, entryPathname, 'file');
        await assertPinnedEntry(root, file);
        sizeInBytes += file.identity.size;
        filesCount += 1;
      }
    });
  };

  await scan(root.logicalPath);
  await assertPinnedCollectionRoot(root);
  return {
    size: Number(sizeInBytes) / (1024 * 1024),
    filesCount
  };
};

const recoverCollectionBeforeRead = async (win, collectionPathname) => {
  const backupRootDir = path.join(app.getPath('userData'), 'tmp', 'yml-migration');
  return recoverInterruptedYmlMigration({
    collectionPathname,
    backupRootDir,
    restoreSnapshot: async (snapshot) => {
      const persisted = await snapshotManager.saveSnapshot(snapshot);
      if (persisted === false) throw new Error('Failed to restore the pre-migration snapshot');
      return true;
    },
    reportError: (message) => win?.webContents.send('main:display-error', { message })
  });
};

const buildCollectionOpenedOptions = (options = {}) => {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Collection open options must be an object');
  }
  if (
    options.workspacePathname !== undefined
    && options.workspacePathname !== null
    && (options.workspacePath === undefined || options.workspacePath === null)
  ) {
    throw new Error('Workspace-driven collection opens must use workspacePath');
  }
  let workspacePath = null;
  if (options.workspacePath !== undefined && options.workspacePath !== null) {
    if (typeof options.workspacePath !== 'string' || !options.workspacePath || !path.isAbsolute(options.workspacePath)) {
      throw new Error('Workspace path must be an absolute path');
    }
    workspacePath = path.normalize(path.resolve(options.workspacePath));
  }
  const workspaceUid = options.workspaceUid ?? null;
  const switchGeneration = options.switchGeneration ?? null;

  if (workspacePath) {
    if (typeof workspaceUid !== 'string' || !workspaceUid) {
      throw new Error('Workspace UID is required for a workspace collection open');
    }
    if (!Number.isSafeInteger(switchGeneration) || switchGeneration < 0) {
      throw new Error('Workspace switch generation is required for a workspace collection open');
    }
  } else {
    if (workspaceUid !== null && workspaceUid !== 'default') {
      throw new Error('A pathless collection open can only target the default workspace');
    }
    if (switchGeneration !== null && workspaceUid !== 'default') {
      throw new Error('Workspace switch generation requires workspace authority');
    }
  }

  return Object.freeze({
    silent: Boolean(options.silent),
    workspacePathname: workspacePath,
    workspaceUid,
    switchGeneration
  });
};

const pinWorkspaceAuthority = async (collectionRoot, eventOptions) => {
  if (!eventOptions.workspacePathname) return null;
  const workspaceRoot = await pinCollectionRoot(eventOptions.workspacePathname);
  if (getWorkspaceUid(workspaceRoot.logicalPath) !== eventOptions.workspaceUid) {
    throw new Error('Workspace UID does not match the authoritative workspace path');
  }
  const workspaceFile = await pinEntry(
    workspaceRoot,
    path.join(workspaceRoot.logicalPath, 'workspace.yml'),
    'file'
  );
  let workspaceConfig;
  try {
    workspaceConfig = yaml.load(await readPinnedFile(workspaceRoot, workspaceFile));
  } catch (error) {
    throw new Error(`Unable to read authoritative workspace.yml: ${error.message}`);
  }
  if (!workspaceConfig || typeof workspaceConfig !== 'object' || Array.isArray(workspaceConfig)) {
    throw new Error('Invalid workspace: workspace.yml is malformed');
  }

  let matches = 0;
  for (const entry of Array.isArray(workspaceConfig.collections) ? workspaceConfig.collections : []) {
    if (typeof entry?.path !== 'string' || !entry.path) continue;
    const candidatePath = path.isAbsolute(entry.path)
      ? path.normalize(path.resolve(entry.path))
      : path.normalize(path.resolve(workspaceRoot.logicalPath, entry.path));
    const candidateStats = await lstatOrNull(candidatePath);
    if (!candidateStats) continue;
    const candidateIdentity = identityFromStats(candidateStats);
    if (candidateIdentity.type === 'symlink') {
      const candidateRealPath = path.normalize(await fs.promises.realpath(candidatePath));
      if (samePath(candidateRealPath, collectionRoot.realPath)) {
        throw new Error(`Symbolic links or junctions are not allowed: ${candidatePath}`);
      }
      continue;
    }
    if (candidateIdentity.type !== 'directory') continue;
    const candidateRoot = await pinCollectionRoot(candidatePath);
    if (samePath(candidateRoot.realPath, collectionRoot.realPath)
      && sameEntryIdentity(candidateRoot.identity, collectionRoot.identity)) {
      matches += 1;
    }
  }
  if (matches !== 1) {
    throw new Error(matches === 0
      ? 'Collection is not registered in the selected workspace configuration'
      : 'Collection has duplicate entries in the selected workspace configuration');
  }
  await assertPinnedCollectionRoot(collectionRoot);
  await assertPinnedCollectionRoot(workspaceRoot);
  await assertPinnedEntry(workspaceRoot, workspaceFile);
  return Object.freeze({ workspaceRoot, workspaceFile });
};

const assertWorkspaceAuthority = async (authority) => {
  if (!authority) return;
  await assertPinnedCollectionRoot(authority.workspaceRoot);
  await assertPinnedEntry(authority.workspaceRoot, authority.workspaceFile);
};

const rollbackCollectionWorkspace = async (collectionUid, registration) => {
  if (!registration) return;
  const errors = [];
  if (registration.previousCapability && registration.previousCapability !== registration.capability) {
    try {
      selectCollectionWorkspace(collectionUid, registration.previousCapability);
    } catch (error) {
      errors.push(error);
    }
  }
  if (registration.addedMembership) {
    try {
      unregisterCollectionWorkspace(collectionUid, registration.capability);
    } catch (error) {
      errors.push(error);
    }
  } else if (!registration.previousCapability && registration.selectedCapability) {
    try {
      unregisterCollectionWorkspace(collectionUid, registration.capability);
      registerCollectionWorkspace(collectionUid, registration.capability);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, 'Collection workspace authorization rollback failed');
};

const prepareCollectionWorkspace = async (collectionUid, collectionRoot, eventOptions) => {
  if (!eventOptions.workspacePathname && !eventOptions.workspaceUid) return null;
  const authority = eventOptions.workspacePathname
    ? await pinWorkspaceAuthority(collectionRoot, eventOptions)
    : null;
  const previousCapability = getCollectionWorkspace(collectionUid) || null;
  const membershipsBefore = getCollectionWorkspaces(collectionUid);
  let capability;
  let registration;
  try {
    await assertPinnedCollectionRoot(collectionRoot, collectionUid);
    await assertWorkspaceAuthority(authority);
    capability = registerCollectionWorkspace(collectionUid, eventOptions.workspacePathname
      ? {
          workspacePath: eventOptions.workspacePathname,
          workspaceUid: eventOptions.workspaceUid
        }
      : { workspaceUid: eventOptions.workspaceUid });
    registration = {
      authority,
      capability,
      previousCapability,
      addedMembership: !membershipsBefore.includes(capability),
      selectedCapability: false
    };
    selectCollectionWorkspace(collectionUid, capability);
    registration.selectedCapability = previousCapability !== capability;
    return registration;
  } catch (error) {
    if (capability) {
      registration ||= {
        authority,
        capability,
        previousCapability,
        addedMembership: !membershipsBefore.includes(capability),
        selectedCapability: false
      };
      try {
        await rollbackCollectionWorkspace(collectionUid, registration);
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'Workspace authorization failed and rollback was incomplete');
      }
    }
    throw error;
  }
};

const assertCollectionOpenAuthority = async (
  root,
  collectionUid,
  workspaceRegistration = null,
  pinnedEntries = []
) => {
  await assertPinnedCollectionRoot(root, collectionUid);
  await assertWorkspaceAuthority(workspaceRegistration?.authority);
  for (const entry of pinnedEntries) await assertPinnedEntry(root, entry);
};

const emitCollectionOpened = async (
  win,
  collectionPathname,
  collectionUid,
  brunoConfig,
  eventOptions,
  root,
  workspaceRegistration = null,
  pinnedEntries = []
) => {
  await assertCollectionOpenAuthority(root, collectionUid, workspaceRegistration, pinnedEntries);
  win.webContents.send('main:collection-opened', collectionPathname, collectionUid, brunoConfig, eventOptions);
  await assertCollectionOpenAuthority(root, collectionUid, workspaceRegistration, pinnedEntries);
  ipcMain.emit('main:collection-opened', win, collectionPathname, collectionUid, brunoConfig, eventOptions);
};

const openCollection = async (win, watcher, collectionPath, options = {}) => {
  let normalizedPath = collectionPath;
  let uid;
  let createdSession = false;
  let workspaceRegistration = null;
  try {
    if (typeof collectionPath !== 'string' || !collectionPath) throw new Error('Collection path is required');
    normalizedPath = path.normalize(path.resolve(collectionPath));
    const eventOptions = buildCollectionOpenedOptions(options);
    uid = generateCollectionUid(normalizedPath);

    await recoverCollectionBeforeRead(win, normalizedPath);

    const existingSession = getCollectionSession(uid);
    authorizeCollectionSession(normalizedPath, uid);
    createdSession = !existingSession;
    const root = await pinCollectionRoot(normalizedPath);
    await assertPinnedCollectionRoot(root, uid);
    workspaceRegistration = await prepareCollectionWorkspace(uid, root, eventOptions);

    const configRead = await readPinnedCollectionConfig(root);
    let brunoConfig = configRead.brunoConfig;

    // Always ensure node_modules and .git are ignored, regardless of user config
    const defaultIgnores = ['node_modules', '.git'];
    const userIgnores = brunoConfig.ignore || [];
    brunoConfig.ignore = [...new Set([...defaultIgnores, ...userIgnores])];

    brunoConfig = await transformBrunoConfigAfterRead(brunoConfig, normalizedPath);

    const { size, filesCount } = await getPinnedCollectionStats(root);
    brunoConfig.size = size;
    brunoConfig.filesCount = filesCount;

    const alreadyOpen = Boolean(watcher?.hasWatcher(normalizedPath));
    await assertPinnedEntry(root, configRead.configEntry);
    await emitCollectionOpened(
      win,
      normalizedPath,
      uid,
      brunoConfig,
      eventOptions,
      root,
      workspaceRegistration,
      [configRead.configEntry]
    );
    return {
      path: normalizedPath,
      opened: true,
      alreadyOpen,
      uid
    };
  } catch (err) {
    const cleanupErrors = [];
    if (workspaceRegistration && uid) {
      try {
        await rollbackCollectionWorkspace(uid, workspaceRegistration);
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
    }
    if (createdSession && uid) {
      try {
        unregisterCollectionSession(normalizedPath, uid);
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
    }
    const failure = cleanupErrors.length
      ? new AggregateError([err, ...cleanupErrors], 'Collection open failed and authorization rollback was incomplete')
      : err;
    if (!options.dontSendDisplayErrors) {
      try {
        win.webContents.send('main:display-error', {
          message: failure.message || 'An error occurred while opening the local collection'
        });
      } catch (_) {
        // The open result still carries the original failure when the renderer is unavailable.
      }
    }
    return {
      path: normalizedPath,
      opened: false,
      error: failure.message || 'An error occurred while opening the local collection'
    };
  }
};

const openCollectionsByPathname = async (win, watcher, collectionPaths, options = {}) => {
  const seenPaths = new Set();
  const result = {
    opened: [],
    failed: [],
    invalid: []
  };

  for (const collectionPath of collectionPaths) {
    if (typeof collectionPath !== 'string' || !collectionPath) {
      result.invalid.push(collectionPath);
      continue;
    }
    const resolvedPath = path.normalize(path.resolve(collectionPath));

    const comparisonPath = normalizeForComparison(resolvedPath);
    if (seenPaths.has(comparisonPath)) {
      continue;
    }
    seenPaths.add(comparisonPath);

    if (isDirectory(resolvedPath)) {
      const openResult = await openCollection(win, watcher, resolvedPath, options);
      if (openResult?.opened) {
        result.opened.push(openResult.path);
      } else {
        result.failed.push({
          path: resolvedPath,
          error: openResult?.error || 'Failed to open collection'
        });
      }
    } else {
      console.error(`Cannot open unknown folder: "${resolvedPath}"`);
      result.invalid.push(resolvedPath);
    }
  }

  return result;
};

module.exports = {
  assertPinnedCollectionRoot,
  buildCollectionOpenedOptions,
  emitCollectionOpened,
  getCollectionConfigFile,
  getPinnedCollectionStats,
  openCollection,
  openCollectionsByPathname,
  pinCollectionRoot,
  prepareCollectionWorkspace,
  recoverCollectionBeforeRead,
  registerScratchCollectionPath,
  rollbackCollectionWorkspace,
  unregisterScratchCollectionPath,
  isScratchCollectionPath
};
