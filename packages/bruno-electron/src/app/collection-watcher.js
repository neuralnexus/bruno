const _ = require('lodash');
const fs = require('fs');
const path = require('path');
const chokidar = require('chokidar');
const {
  hasRequestExtension,
  isWSLPath,
  normalizeAndResolvePath,
  sizeInMB,
  getCollectionFormat
} = require('../utils/filesystem');
const {
  parseEnvironment,
  parseRequest,
  parseRequestViaWorker,
  parseCollection,
  parseFolder
} = require('@usebruno/filestore');

const { uuid } = require('../utils/common');
const { parseValueByDataType } = require('@usebruno/common/utils');
const { getRequestUid, deleteRequestUidsUnderPath } = require('../cache/requestUids');
const { decryptStringSafe } = require('../utils/encryption');
const { setBrunoConfig, getBrunoConfig } = require('../store/bruno-config');
const EnvironmentSecretsStore = require('../store/env-secrets');
const snapshotManager = require('../services/snapshot');
const { parseFileMeta, hydrateRequestWithUuid } = require('../utils/collection');
const { parseLargeRequestWithRedaction } = require('../utils/parse');
const { transformBrunoConfigAfterRead } = require('../utils/transformBrunoConfig');
const dotEnvWatcher = require('./dotenv-watcher');
const { removeTransientDirectory } = require('../services/transient-storage');
const { WatcherGeneration } = require('../services/watcher-generation');

const MAX_FILE_SIZE = 2.5 * 1024 * 1024;

const environmentSecretsStore = new EnvironmentSecretsStore();

const isGenerationActive = (generation) => !generation || generation.isActive();
const sendIfActive = (generation, win, channel, ...args) => {
  if (!isGenerationActive(generation)) return;
  win.webContents.send(channel, ...args);
};

// registered collections stage parsed data into the git-lite snapshot (no-op otherwise)
const fileIndexByCollection = new Map();
const stageToCache = (collectionPath, pathname, data, generation) => {
  if (!isGenerationActive(generation)) return;
  const index = fileIndexByCollection.get(collectionPath);
  if (!index) return;
  try {
    index.stageParsed(collectionPath, pathname, data);
  } catch (err) {
    console.error('[collection-watcher] cache stage failed for', pathname, err);
  }
};
const unstageFromCache = (collectionPath, pathname, generation) => {
  if (!isGenerationActive(generation)) return;
  const index = fileIndexByCollection.get(collectionPath);
  if (!index) return;
  try {
    index.unstagePath(collectionPath, pathname);
  } catch (err) {
    console.error('[collection-watcher] cache unstage failed for', pathname, err);
  }
};
const unstageSubtreeFromCache = (collectionPath, pathname, generation) => {
  if (!isGenerationActive(generation)) return;
  const index = fileIndexByCollection.get(collectionPath);
  if (!index) return;
  try {
    index.unstageSubtree(collectionPath, pathname);
  } catch (err) {
    console.error('[collection-watcher] cache subtree unstage failed for', pathname, err);
  }
};

const isBrunoConfigFile = (pathname, collectionPath) => {
  const dirname = path.dirname(pathname);
  const basename = path.basename(pathname);

  return path.normalize(dirname) === path.normalize(collectionPath) && basename === 'bruno.json';
};

const isEnvironmentsFolder = (pathname, collectionPath) => {
  const dirname = path.dirname(pathname);
  const envDirectory = path.join(collectionPath, 'environments');

  return path.normalize(dirname) === path.normalize(envDirectory);
};

const isFolderRootFile = (pathname, collectionPath) => {
  const basename = path.basename(pathname);
  const format = getCollectionFormat(collectionPath);

  if (format === 'yml') {
    return basename === 'folder.yml';
  } else if (format === 'bru') {
    return basename === 'folder.bru';
  }

  return false;
};

const isCollectionRootFile = (pathname, collectionPath) => {
  const dirname = path.dirname(pathname);
  const basename = path.basename(pathname);

  // return if we are not at the root of the collection
  if (path.normalize(dirname) !== path.normalize(collectionPath)) {
    return false;
  }

  return basename === 'collection.bru' || basename === 'opencollection.yml';
};

const envHasSecrets = (environment = {}) => {
  const secrets = _.filter(environment.variables, (v) => v.secret);

  return secrets && secrets.length > 0;
};

const hydrateCollectionRootWithUuid = (collectionRoot) => {
  const params = _.get(collectionRoot, 'request.params', []);
  const headers = _.get(collectionRoot, 'request.headers', []);
  const requestVars = _.get(collectionRoot, 'request.vars.req', []);
  const responseVars = _.get(collectionRoot, 'request.vars.res', []);

  params.forEach((param) => (param.uid = uuid()));
  headers.forEach((header) => (header.uid = uuid()));
  requestVars.forEach((variable) => (variable.uid = uuid()));
  responseVars.forEach((variable) => (variable.uid = uuid()));

  return collectionRoot;
};

const addEnvironmentFile = async (win, pathname, collectionUid, collectionPath, generation) => {
  if (!isGenerationActive(generation)) return;
  try {
    const basename = path.basename(pathname);
    const file = {
      meta: {
        collectionUid,
        pathname,
        name: basename
      }
    };

    const format = getCollectionFormat(collectionPath);
    const content = fs.readFileSync(pathname, 'utf8');

    file.data = await parseEnvironment(content, { format });
    if (!isGenerationActive(generation)) return;
    stageToCache(collectionPath, pathname, file.data, generation);

    // Extract name by removing the extension
    const ext = path.extname(basename);
    file.data.name = basename.substring(0, basename.length - ext.length);
    file.data.uid = getRequestUid(pathname);

    _.each(_.get(file, 'data.variables', []), (variable) => (variable.uid = uuid()));

    // hydrate environment variables with secrets
    if (envHasSecrets(file.data)) {
      const envSecrets = environmentSecretsStore.getEnvSecrets(collectionPath, file.data);
      _.each(envSecrets, (secret) => {
        const variable = _.find(file.data.variables, (v) => v.name === secret.name && v.secret);
        if (variable && secret.value) {
          const decryptionResult = decryptStringSafe(secret.value);
          variable.value = parseValueByDataType(decryptionResult.value, variable.dataType);
        }
      });
    }

    sendIfActive(generation, win, 'main:collection-tree-updated', 'addEnvironmentFile', file);
  } catch (err) {
    console.error('Error processing environment file: ', err);
  }
};

const changeEnvironmentFile = async (win, pathname, collectionUid, collectionPath, generation) => {
  if (!isGenerationActive(generation)) return;
  try {
    const basename = path.basename(pathname);
    const file = {
      meta: {
        collectionUid,
        pathname,
        name: basename
      }
    };

    const format = getCollectionFormat(collectionPath);
    const content = fs.readFileSync(pathname, 'utf8');

    file.data = await parseEnvironment(content, { format });
    if (!isGenerationActive(generation)) return;
    stageToCache(collectionPath, pathname, file.data, generation);

    // Extract name by removing the extension
    const ext = path.extname(basename);
    file.data.name = basename.substring(0, basename.length - ext.length);
    file.data.uid = getRequestUid(pathname);
    _.each(_.get(file, 'data.variables', []), (variable) => (variable.uid = uuid()));

    // hydrate environment variables with secrets
    if (envHasSecrets(file.data)) {
      const envSecrets = environmentSecretsStore.getEnvSecrets(collectionPath, file.data);
      _.each(envSecrets, (secret) => {
        const variable = _.find(file.data.variables, (v) => v.name === secret.name && v.secret);
        if (variable && secret.value) {
          const decryptionResult = decryptStringSafe(secret.value);
          variable.value = parseValueByDataType(decryptionResult.value, variable.dataType);
        }
      });
    }

    // we are reusing the addEnvironmentFile event itself
    // this is because the uid of the pathname remains the same
    // and the collection tree will be able to update the existing environment
    sendIfActive(generation, win, 'main:collection-tree-updated', 'addEnvironmentFile', file);
  } catch (err) {
    console.error(err);
  }
};

const unlinkEnvironmentFile = async (win, pathname, collectionUid, generation) => {
  if (!isGenerationActive(generation)) return;
  try {
    const file = {
      meta: {
        collectionUid,
        pathname,
        name: path.basename(pathname)
      },
      data: {
        uid: getRequestUid(pathname),
        name: path.basename(pathname).substring(0, path.basename(pathname).length - 4)
      }
    };

    sendIfActive(generation, win, 'main:collection-tree-updated', 'unlinkEnvironmentFile', file);
  } catch (err) {
    console.error(err);
  }
};

const add = async (win, pathname, collectionUid, collectionPath, useWorkerThread, watcher, generation) => {
  if (!isGenerationActive(generation)) return;
  console.log(`watcher add: ${pathname}`);

  if (isBrunoConfigFile(pathname, collectionPath)) {
    try {
      const content = fs.readFileSync(pathname, 'utf8');
      let brunoConfig = JSON.parse(content);
      stageToCache(collectionPath, pathname, brunoConfig, generation);

      // Transform the config to add exists metadata for protobuf files and import paths
      brunoConfig = await transformBrunoConfigAfterRead(brunoConfig, collectionPath);
      if (!isGenerationActive(generation)) return;

      setBrunoConfig(collectionUid, brunoConfig);

      const payload = {
        collectionUid,
        brunoConfig: brunoConfig
      };

      sendIfActive(generation, win, 'main:bruno-config-update', payload);
    } catch (err) {
      console.error(err);
    }
  }

  if (isEnvironmentsFolder(pathname, collectionPath)) {
    return addEnvironmentFile(win, pathname, collectionUid, collectionPath, generation);
  }

  if (isCollectionRootFile(pathname, collectionPath)) {
    const format = getCollectionFormat(collectionPath);
    const file = {
      meta: {
        collectionUid,
        pathname,
        name: path.basename(pathname),
        collectionRoot: true
      }
    };

    try {
      const content = fs.readFileSync(pathname, 'utf8');
      const parsed = await parseCollection(content, { format });
      if (!isGenerationActive(generation)) return;

      let collectionRoot, brunoConfig;
      if (format === 'yml') {
        collectionRoot = parsed.collectionRoot;
        brunoConfig = parsed.brunoConfig;
      } else {
        collectionRoot = parsed;
        brunoConfig = undefined;
      }

      file.data = collectionRoot;
      // cache the full parse result (collectionRoot + brunoConfig for yml)
      stageToCache(collectionPath, pathname, parsed, generation);

      hydrateCollectionRootWithUuid(file.data);
      sendIfActive(generation, win, 'main:collection-tree-updated', 'addFile', file);

      // in yml format, opencollection.yml also contains the bruno config
      if (format === 'yml') {
        // Transform the config to add exists metadata for protobuf files and import paths
        brunoConfig = await transformBrunoConfigAfterRead(brunoConfig, collectionPath);
        if (!isGenerationActive(generation)) return;

        setBrunoConfig(collectionUid, brunoConfig);

        const payload = {
          collectionUid,
          brunoConfig: brunoConfig
        };

        sendIfActive(generation, win, 'main:bruno-config-update', payload);
      }
    } catch (err) {
      console.error(err);
    }

    return;
  }

  if (isFolderRootFile(pathname, collectionPath)) {
    const file = {
      meta: {
        collectionUid,
        pathname,
        name: path.basename(pathname),
        folderRoot: true
      }
    };

    try {
      const format = getCollectionFormat(collectionPath);
      const content = fs.readFileSync(pathname, 'utf8');
      file.data = await parseFolder(content, { format });
      if (!isGenerationActive(generation)) return;
      stageToCache(collectionPath, pathname, file.data, generation);

      hydrateCollectionRootWithUuid(file.data);
      sendIfActive(generation, win, 'main:collection-tree-updated', 'addFile', file);
      return;
    } catch (err) {
      console.error(err);
      return;
    }
  }

  const format = getCollectionFormat(collectionPath);
  if (hasRequestExtension(pathname, format)) {
    watcher.addFileToProcessing(collectionUid, pathname, generation);

    const file = {
      meta: {
        collectionUid,
        pathname,
        name: path.basename(pathname)
      }
    };

    const fileStats = fs.statSync(pathname);
    const content = fs.readFileSync(pathname, 'utf8');

    // If worker thread is not used, we can directly parse the file
    if (!useWorkerThread) {
      try {
        file.data = await parseRequest(content, { format });
        if (!isGenerationActive(generation)) return;
        stageToCache(collectionPath, pathname, file.data, generation);
        file.partial = false;
        file.loading = false;
        file.size = sizeInMB(fileStats?.size);
        file.data.raw = content;
        hydrateRequestWithUuid(file.data, pathname);
        sendIfActive(generation, win, 'main:collection-tree-updated', 'addFile', file);
      } catch (error) {
        if (!isGenerationActive(generation)) return;
        file.data = {
          name: path.basename(pathname),
          type: 'http-request'
        };
        file.error = {
          message: error?.message
        };
        file.partial = true;
        file.loading = false;
        file.size = sizeInMB(fileStats?.size);
        file.data.raw = content;
        hydrateRequestWithUuid(file.data, pathname);
        sendIfActive(generation, win, 'main:collection-tree-updated', 'addFile', file);
      } finally {
        watcher.markFileAsProcessed(win, collectionUid, pathname, generation);
      }
      return;
    }

    try {
      // we need to send a partial file info to the UI
      // so that the UI can display the file in the collection tree
      file.data = {
        name: path.basename(pathname),
        type: 'http-request'
      };

      const metaJson = parseFileMeta(content, format);
      file.data = metaJson;
      file.partial = true;
      file.loading = false;
      file.size = sizeInMB(fileStats?.size);
      hydrateRequestWithUuid(file.data, pathname);
      sendIfActive(generation, win, 'main:collection-tree-updated', 'addFile', file);

      if (fileStats.size < MAX_FILE_SIZE) {
        // This is to update the loading indicator in the UI
        file.data = metaJson;
        file.partial = false;
        file.loading = true;
        hydrateRequestWithUuid(file.data, pathname);
        sendIfActive(generation, win, 'main:collection-tree-updated', 'addFile', file);

        // This is to update the file info in the UI
        file.data = await parseRequestViaWorker(content, {
          format,
          filename: pathname
        });
        if (!isGenerationActive(generation)) return;
        stageToCache(collectionPath, pathname, file.data, generation);
        file.partial = false;
        file.loading = false;
        file.data.raw = content;
        hydrateRequestWithUuid(file.data, pathname);
        sendIfActive(generation, win, 'main:collection-tree-updated', 'addFile', file);
      }
    } catch (error) {
      if (!isGenerationActive(generation)) return;
      file.data = {
        name: path.basename(pathname),
        type: 'http-request'
      };
      file.error = {
        message: error?.message
      };
      file.partial = true;
      file.loading = false;
      file.size = sizeInMB(fileStats?.size);
      file.data.raw = content;
      hydrateRequestWithUuid(file.data, pathname);
      sendIfActive(generation, win, 'main:collection-tree-updated', 'addFile', file);
    } finally {
      watcher.markFileAsProcessed(win, collectionUid, pathname, generation);
    }
  }
};

const addDirectory = async (win, pathname, collectionUid, collectionPath, generation) => {
  if (!isGenerationActive(generation)) return;
  const envDirectory = path.join(collectionPath, 'environments');

  if (path.normalize(pathname) === path.normalize(envDirectory)) {
    return;
  }

  let name = path.basename(pathname);
  let seq;

  const format = getCollectionFormat(collectionPath);
  const folderFilePath = path.join(pathname, `folder.${format}`);

  try {
    if (fs.existsSync(folderFilePath)) {
      const folderFileContent = fs.readFileSync(folderFilePath, 'utf8');
      const folderData = await parseFolder(folderFileContent, { format });
      if (!isGenerationActive(generation)) return;
      name = folderData?.meta?.name || name;
      seq = folderData?.meta?.seq;
    }
  } catch (error) {
    console.error(`Error occured while parsing folder.${format} file`);
    console.error(error);
  }
  if (!isGenerationActive(generation)) return;

  const directory = {
    meta: {
      collectionUid,
      pathname,
      name,
      seq,
      uid: getRequestUid(pathname)
    }
  };

  sendIfActive(generation, win, 'main:collection-tree-updated', 'addDir', directory);
};

const change = async (win, pathname, collectionUid, collectionPath, generation) => {
  if (!isGenerationActive(generation)) return;
  if (isBrunoConfigFile(pathname, collectionPath)) {
    try {
      const content = fs.readFileSync(pathname, 'utf8');
      let brunoConfig = JSON.parse(content);
      stageToCache(collectionPath, pathname, brunoConfig, generation);

      // Transform the config to add file existence checks for protobuf files and import paths
      brunoConfig = await transformBrunoConfigAfterRead(brunoConfig, collectionPath);
      if (!isGenerationActive(generation)) return;

      setBrunoConfig(collectionUid, brunoConfig);

      const payload = {
        collectionUid,
        brunoConfig: brunoConfig
      };

      sendIfActive(generation, win, 'main:bruno-config-update', payload);
    } catch (err) {
      console.error(err);
    }

    return;
  }

  if (isEnvironmentsFolder(pathname, collectionPath)) {
    return changeEnvironmentFile(win, pathname, collectionUid, collectionPath, generation);
  }

  if (isCollectionRootFile(pathname, collectionPath)) {
    const file = {
      meta: {
        collectionUid,
        pathname,
        name: path.basename(pathname),
        collectionRoot: true
      }
    };

    try {
      const content = fs.readFileSync(pathname, 'utf8');
      const format = getCollectionFormat(collectionPath);
      const parsed = await parseCollection(content, { format });
      if (!isGenerationActive(generation)) return;

      let collectionRoot, brunoConfig;
      if (format === 'yml') {
        collectionRoot = parsed.collectionRoot;
        brunoConfig = parsed.brunoConfig;
      } else {
        collectionRoot = parsed;
        brunoConfig = undefined;
      }

      file.data = collectionRoot;
      // cache the full parse result (collectionRoot + brunoConfig for yml)
      stageToCache(collectionPath, pathname, parsed, generation);

      hydrateCollectionRootWithUuid(file.data);
      sendIfActive(generation, win, 'main:collection-tree-updated', 'change', file);

      // in yml format, opencollection.yml also contains the bruno config
      if (format === 'yml') {
        // Transform the config to add exists metadata for protobuf files and import paths
        brunoConfig = await transformBrunoConfigAfterRead(brunoConfig, collectionPath);
        if (!isGenerationActive(generation)) return;

        setBrunoConfig(collectionUid, brunoConfig);

        const payload = {
          collectionUid,
          brunoConfig: brunoConfig
        };

        sendIfActive(generation, win, 'main:bruno-config-update', payload);
      }
    } catch (err) {
      console.error(err);
    }

    return;
  }

  if (isFolderRootFile(pathname, collectionPath)) {
    const file = {
      meta: {
        collectionUid,
        pathname,
        name: path.basename(pathname),
        folderRoot: true
      }
    };

    try {
      const format = getCollectionFormat(collectionPath);
      const content = fs.readFileSync(pathname, 'utf8');
      file.data = await parseFolder(content, { format });
      if (!isGenerationActive(generation)) return;
      stageToCache(collectionPath, pathname, file.data, generation);

      hydrateCollectionRootWithUuid(file.data);
      sendIfActive(generation, win, 'main:collection-tree-updated', 'change', file);
      return;
    } catch (err) {
      console.error(err);
      return;
    }
  }

  const format = getCollectionFormat(collectionPath);
  if (hasRequestExtension(pathname, format)) {
    const file = {
      meta: {
        collectionUid,
        pathname,
        name: path.basename(pathname)
      }
    };

    let content;
    let fileStats;
    try {
      content = fs.readFileSync(pathname, 'utf8');
      fileStats = fs.statSync(pathname);

      if (fileStats.size >= MAX_FILE_SIZE && format === 'bru') {
        // redacted parse — do not write the redacted data through to the cache
        file.data = await parseLargeRequestWithRedaction(content, 'bru');
      } else {
        file.data = await parseRequest(content, { format });
        if (!isGenerationActive(generation)) return;
        stageToCache(collectionPath, pathname, file.data, generation);
      }
      if (!isGenerationActive(generation)) return;

      file.data.raw = content;
      file.size = sizeInMB(fileStats?.size);
      hydrateRequestWithUuid(file.data, pathname);
      sendIfActive(generation, win, 'main:collection-tree-updated', 'change', file);
    } catch (err) {
      if (!isGenerationActive(generation)) return;
      file.data = {
        name: path.basename(pathname),
        type: 'http-request'
      };
      file.error = {
        message: err?.message
      };
      file.partial = true;
      file.loading = false;
      file.size = sizeInMB(fileStats?.size ?? 0);
      file.data.raw = content ?? '';
      hydrateRequestWithUuid(file.data, pathname);
      sendIfActive(generation, win, 'main:collection-tree-updated', 'change', file);
    }
  }
};

const unlink = (win, pathname, collectionUid, collectionPath, generation) => {
  if (!isGenerationActive(generation)) return;
  try {
    if (!fs.existsSync(collectionPath)) {
      return;
    }
    if (fs.existsSync(pathname)) {
      try {
        // A case-only rename leaves the old spelling resolvable on case-insensitive
        // filesystems. Process that unlink, but ignore genuinely stale events.
        if (path.basename(fs.realpathSync.native(pathname)) === path.basename(pathname)) {
          return;
        }
      } catch {
        return;
      }
    }
    console.log(`watcher unlink: ${pathname}`);
    // drop the file from the snapshot regardless of type (request/env/config/folder root)
    unstageFromCache(collectionPath, pathname, generation);

    if (isEnvironmentsFolder(pathname, collectionPath)) {
      return unlinkEnvironmentFile(win, pathname, collectionUid, generation);
    }

    let format;
    try {
      format = getCollectionFormat(collectionPath);
    } catch (error) {
      console.error(`Error getting collection format for: ${collectionPath}`, error);
      return;
    }
    if (hasRequestExtension(pathname, format)) {
      const basename = path.basename(pathname);
      const dirname = path.dirname(pathname);

      if (basename === 'opencollection.yml' && path.normalize(dirname) === path.normalize(collectionPath)) {
        return;
      }

      const file = {
        meta: {
          collectionUid,
          pathname,
          name: basename
        }
      };
      sendIfActive(generation, win, 'main:collection-tree-updated', 'unlink', file);
      if (isGenerationActive(generation)) deleteRequestUidsUnderPath(pathname, { caseSensitive: true });
    }
  } catch (err) {
    console.error(`Error processing unlink event for: ${pathname}`, err);
  }
};

const unlinkDir = async (win, pathname, collectionUid, collectionPath, generation) => {
  if (!isGenerationActive(generation)) return;
  try {
    if (!fs.existsSync(collectionPath)) {
      return;
    }
    if (fs.existsSync(pathname)) {
      try {
        if (path.basename(fs.realpathSync.native(pathname)) === path.basename(pathname)) {
          return;
        }
      } catch {
        return;
      }
    }
    const envDirectory = path.join(collectionPath, 'environments');

    if (path.normalize(pathname) === path.normalize(envDirectory)) {
      return;
    }

    let format;
    try {
      format = getCollectionFormat(collectionPath);
    } catch (error) {
      console.error(`Error getting collection format for: ${collectionPath}`, error);
      return;
    }
    const folderFilePath = path.join(pathname, `folder.${format}`);

    let name = path.basename(pathname);

    if (fs.existsSync(folderFilePath)) {
      const folderFileContent = fs.readFileSync(folderFilePath, 'utf8');
      const folderData = await parseFolder(folderFileContent, { format });
      if (!isGenerationActive(generation)) return;
      name = folderData?.meta?.name || name;
    }

    const directory = {
      meta: {
        collectionUid,
        pathname,
        name
      }
    };
    unstageSubtreeFromCache(collectionPath, pathname, generation);
    sendIfActive(generation, win, 'main:collection-tree-updated', 'unlinkDir', directory);
    if (isGenerationActive(generation)) deleteRequestUidsUnderPath(pathname, { caseSensitive: true });
  } catch (err) {
    console.error(`Error processing unlinkDir event for: ${pathname}`, err);
  }
};

const onWatcherSetupComplete = (win, watchPath, collectionUid, watcher, workspacePathname = null, generation) => {
  if (!isGenerationActive(generation)) return;
  // Mark discovery as complete
  watcher.completeCollectionDiscovery(win, collectionUid, generation);

  const collectionSnapshotState = snapshotManager.getCollection(watchPath, workspacePathname);

  // Always send at least the pathname (even when there's no snapshot entry) so the
  // renderer can fall back to the collection's configured default environment.
  // hasSnapshotEntry lets the renderer apply the default only on the first open/import
  // (no entry yet); once the user has made any environment choice an entry exists.
  const hydratePayload = collectionSnapshotState
    ? {
        pathname: watchPath,
        workspacePathname: workspacePathname || '',
        environmentPath: collectionSnapshotState?.environment?.collection || '',
        selectedEnvironment: collectionSnapshotState?.selectedEnvironment || '',
        hasSnapshotEntry: true
      }
    : {
        pathname: watchPath,
        workspacePathname: workspacePathname || '',
        hasSnapshotEntry: false
      };

  sendIfActive(generation, win, 'main:hydrate-app-with-ui-state-snapshot', hydratePayload);
};

class CollectionWatcher {
  constructor() {
    this.watchers = {};
    this.loadingStates = {};
    this.tempDirectoryMap = {};
    this.tempWatcherReadyPromises = {};
    this.tempWatcherReadyRejectors = {};
    this.tempWatchersClosing = new Set();
    // A failed close retains its handle and mapping so the next teardown can retry;
    // concurrent callers share one cleanup and cannot overwrite those handles.
    this.watcherCleanupPromises = new Map();
    this.watcherGenerations = new Map();
    this.generationByWatcher = new Map();
    this.closeAllPromise = null;
  }

  registerWatcherGeneration(watchPath, watcher, metadata = {}) {
    const existing = this.generationByWatcher.get(watcher);
    if (existing) return existing;

    const generation = new WatcherGeneration({
      watcher,
      watchPath,
      metadata,
      handlerErrorLabel: 'collection-watcher'
    });
    let generations = this.watcherGenerations.get(watchPath);
    if (!generations) {
      generations = new Set();
      this.watcherGenerations.set(watchPath, generations);
    }
    generations.add(generation);
    this.generationByWatcher.set(watcher, generation);
    return generation;
  }

  forgetWatcherGeneration(generation) {
    const generations = this.watcherGenerations.get(generation.watchPath);
    generations?.delete(generation);
    if (generations?.size === 0) this.watcherGenerations.delete(generation.watchPath);
    if (this.generationByWatcher.get(generation.watcher) === generation) {
      this.generationByWatcher.delete(generation.watcher);
    }
  }

  getWatcherGenerations(watchPath) {
    const watcher = this.watchers[watchPath];
    if (watcher) this.registerWatcherGeneration(watchPath, watcher);
    return [...(this.watcherGenerations.get(watchPath) || [])];
  }

  async closeWatcherGeneration(generation) {
    await generation.close();
    this.forgetWatcherGeneration(generation);
    if (this.watchers[generation.watchPath] === generation.watcher) {
      delete this.watchers[generation.watchPath];
    }
  }

  async closeWatcherGenerations(generations, message) {
    generations.forEach((generation) => generation.stopAccepting());
    const results = await Promise.allSettled(
      generations.map((generation) => this.closeWatcherGeneration(generation))
    );
    const errors = results
      .filter((result) => result.status === 'rejected')
      .map((result) => result.reason);
    if (errors.length > 0) throw new AggregateError(errors, message);
  }

  retireWatcher(watchPath, watcher) {
    const generation = this.registerWatcherGeneration(watchPath, watcher);
    generation.stopAccepting();
    const close = this.closeWatcherGeneration(generation);
    close.catch((error) => {
      console.error(`Failed to replace watcher for ${watchPath}:`, error);
    });
    return close;
  }

  hasActiveGenerationForCollection(collectionUid) {
    for (const generation of this.generationByWatcher.values()) {
      if (generation.metadata.collectionUid === collectionUid && generation.isActive()) return true;
    }
    return false;
  }

  hasActiveGenerationAtPath(watchPath) {
    return [...(this.watcherGenerations.get(watchPath) || [])]
      .some((generation) => generation.isActive());
  }

  hasTrackedWatcherHandles() {
    return this.generationByWatcher.size > 0 || Object.values(this.watchers).some(Boolean);
  }

  // Initialize loading state tracking for a collection
  initializeLoadingState(collectionUid) {
    if (!this.loadingStates[collectionUid]) {
      this.loadingStates[collectionUid] = {
        isDiscovering: false, // Initial discovery phase
        isProcessing: false, // Processing discovered files
        pendingFiles: new Set() // Files that need processing
      };
    }
  }

  startCollectionDiscovery(win, collectionUid, generation) {
    if (!isGenerationActive(generation)) return;
    this.initializeLoadingState(collectionUid);
    const state = this.loadingStates[collectionUid];

    state.isDiscovering = true;
    state.pendingFiles.clear();

    sendIfActive(generation, win, 'main:collection-loading-state-updated', {
      collectionUid,
      isLoading: true
    });
  }

  addFileToProcessing(collectionUid, filepath, generation) {
    if (!isGenerationActive(generation)) return;
    this.initializeLoadingState(collectionUid);
    const state = this.loadingStates[collectionUid];
    state.pendingFiles.add(filepath);
  }

  markFileAsProcessed(win, collectionUid, filepath, generation) {
    if (!isGenerationActive(generation)) return;
    if (!this.loadingStates[collectionUid]) return;

    const state = this.loadingStates[collectionUid];
    state.pendingFiles.delete(filepath);

    // If discovery is complete and no pending files, mark as not loading
    if (!state.isDiscovering && state.pendingFiles.size === 0 && state.isProcessing) {
      state.isProcessing = false;
      sendIfActive(generation, win, 'main:collection-loading-state-updated', {
        collectionUid,
        isLoading: false
      });
    }
  }

  completeCollectionDiscovery(win, collectionUid, generation) {
    if (!isGenerationActive(generation)) return;
    if (!this.loadingStates[collectionUid]) return;

    const state = this.loadingStates[collectionUid];
    state.isDiscovering = false;

    // If there are pending files, start processing phase
    if (state.pendingFiles.size > 0) {
      state.isProcessing = true;
    } else {
      // No pending files, collection is fully loaded
      sendIfActive(generation, win, 'main:collection-loading-state-updated', {
        collectionUid,
        isLoading: false
      });
    }
  }

  cleanupLoadingState(collectionUid) {
    delete this.loadingStates[collectionUid];
  }

  addWatcher(win, watchPath, collectionUid, brunoConfig, forcePolling = false, useWorkerThread, options = {}) {
    const existingWatcher = this.watchers[watchPath];
    if (existingWatcher) {
      this.retireWatcher(watchPath, existingWatcher);
    }

    // v2 already loaded the tree from cache; skip startup scan and stage live edits
    const { ignoreInitial = false, fileIndex = null, workspacePathname = null } = options;
    if (fileIndex) {
      fileIndexByCollection.set(watchPath, fileIndex);
    }

    // Always ignore node_modules and .git, regardless of user config
    // This prevents infinite loops with symlinked directories (e.g., npm workspaces)
    const defaultIgnores = ['node_modules', '.git'];

    const watcher = chokidar.watch(watchPath, {
      ignoreInitial,
      usePolling: isWSLPath(watchPath) || forcePolling ? true : false,
      ignored: (filepath) => {
        const normalizedPath = normalizeAndResolvePath(filepath);
        const relativePath = path.relative(watchPath, normalizedPath);
        const basename = path.basename(filepath);

        // Ignore .env files - handled by dotenv-watcher
        if (basename === '.env' || basename.startsWith('.env.')) {
          return true;
        }

        // Check if any path segment matches a default ignore pattern (handles symlinks)
        const pathSegments = relativePath.split(path.sep);
        if (pathSegments.some((segment) => defaultIgnores.includes(segment))) {
          return true;
        }

        // mocks/ at the collection root holds mock-server data; a nested folder
        // that happens to be named "mocks" elsewhere in the collection stays watched
        if (pathSegments[0] === 'mocks') {
          return true;
        }

        const userIgnores = getBrunoConfig(collectionUid)?.ignore || [];
        const ignores = [...new Set([...defaultIgnores, ...userIgnores])];
        const normalizedRelativePath = relativePath.split(path.sep).join('/');

        return ignores.some((ignorePattern) => {
          const normalizedIgnorePattern = ignorePattern.replace(/\\/g, '/');
          if (!normalizedIgnorePattern) {
            return false;
          }
          return normalizedRelativePath === normalizedIgnorePattern || normalizedRelativePath.startsWith(`${normalizedIgnorePattern}/`);
        });
      },
      persistent: true,
      ignorePermissionErrors: true,
      awaitWriteFinish: {
        stabilityThreshold: 80,
        pollInterval: 10
      },
      depth: 20,
      disableGlobbing: true
    });
    const generation = this.registerWatcherGeneration(watchPath, watcher, { collectionUid });
    this.watchers[watchPath] = watcher;

    this.initializeLoadingState(collectionUid);
    this.startCollectionDiscovery(win, collectionUid, generation);

    let startedNewWatcher = false;
    watcher
      .on('ready', generation.handler(() => (
        onWatcherSetupComplete(win, watchPath, collectionUid, this, workspacePathname, generation)
      )))
      .on('add', generation.handler((pathname) => (
        add(win, pathname, collectionUid, watchPath, useWorkerThread, this, generation)
      )))
      .on('addDir', generation.handler((pathname) => (
        addDirectory(win, pathname, collectionUid, watchPath, generation)
      )))
      .on('change', generation.handler((pathname) => (
        change(win, pathname, collectionUid, watchPath, generation)
      )))
      .on('unlink', generation.handler((pathname) => (
        unlink(win, pathname, collectionUid, watchPath, generation)
      )))
      .on('unlinkDir', generation.handler((pathname) => (
        unlinkDir(win, pathname, collectionUid, watchPath, generation)
      )))
      .on('error', generation.handler((error) => {
        // `EMFILE` is an error code thrown when to many files are watched at the same time see: https://github.com/usebruno/bruno/issues/627
        // `ENOSPC` stands for "Error No space" but is also thrown if the file watcher limit is reached.
        // To prevent loops `!forcePolling` is checked.
        if ((error.code === 'ENOSPC' || error.code === 'EMFILE') && !startedNewWatcher && !forcePolling) {
          // This callback is called for every file the watcher is trying to watch. To prevent a spam of messages and
          // Multiple watcher being started `startedNewWatcher` is set to prevent this.
          startedNewWatcher = true;
          generation.stopAccepting();
          console.error(
            `\nCould not start watcher for ${watchPath}:`,
            'ENOSPC: System limit for number of file watchers reached!',
            'Trying again with polling, this will be slower!\n',
            'Update your system config to allow more concurrently watched files with:',
            '"echo fs.inotify.max_user_watches=524288 | sudo tee -a /etc/sysctl.conf && sudo sysctl -p"'
          );
          this.closeWatcherGeneration(generation).then(() => {
            if (!this.watchers[watchPath]) {
              this.addWatcher(win, watchPath, collectionUid, brunoConfig, true, useWorkerThread, options);
            }
          }).catch((closeError) => {
            console.error(`Failed to restart watcher for ${watchPath}:`, closeError);
          });
        } else {
          console.error(`An error occurred in the watcher for: ${watchPath}`, error);
        }
      }));

    dotEnvWatcher.addCollectionWatcher(win, watchPath, collectionUid);
  }

  hasWatcher(watchPath) {
    return this.watchers[watchPath];
  }

  removeWatcher(watchPath, win, collectionUid) {
    const pendingCleanup = this.watcherCleanupPromises.get(watchPath);
    if (pendingCleanup) return pendingCleanup;

    const tempDirectoryPath = this.tempDirectoryMap[watchPath];
    const collectionGenerations = this.getWatcherGenerations(watchPath);
    const tempGenerations = tempDirectoryPath ? this.getWatcherGenerations(tempDirectoryPath) : [];
    [...collectionGenerations, ...tempGenerations].forEach((generation) => generation.stopAccepting());

    let dotEnvClose;
    try {
      dotEnvClose = Promise.resolve(dotEnvWatcher.removeCollectionWatcher(watchPath, collectionUid));
    } catch (error) {
      dotEnvClose = Promise.reject(error);
    }

    if (tempDirectoryPath) {
      this.tempWatchersClosing.add(tempDirectoryPath);
      this.tempWatcherReadyRejectors[tempDirectoryPath]?.(
        new Error(`Transient watcher closed before it was ready: ${tempDirectoryPath}`)
      );
    }

    const cleanupPromise = (async () => {
      const results = await Promise.allSettled([
        this.closeWatcherGenerations(collectionGenerations, `Failed to close collection watchers for ${watchPath}`),
        this.closeWatcherGenerations(tempGenerations, `Failed to close transient watchers for ${watchPath}`),
        dotEnvClose
      ]);
      const errors = results
        .filter((result) => result.status === 'rejected')
        .map((result) => result.reason);
      if (errors.length > 0) {
        throw new AggregateError(errors, `Failed to close watchers for ${watchPath}`);
      }

      if (!this.hasActiveGenerationAtPath(watchPath)) fileIndexByCollection.delete(watchPath);
      if (collectionUid && !this.hasActiveGenerationForCollection(collectionUid)) {
        this.cleanupLoadingState(collectionUid);
      }

      if (tempDirectoryPath && !this.hasActiveGenerationAtPath(tempDirectoryPath)) {
        delete this.tempWatcherReadyPromises[tempDirectoryPath];
        delete this.tempWatcherReadyRejectors[tempDirectoryPath];
        await removeTransientDirectory(tempDirectoryPath);
        if (this.tempDirectoryMap[watchPath] === tempDirectoryPath) {
          delete this.tempDirectoryMap[watchPath];
        }
      }
    })().finally(() => {
      if (tempDirectoryPath) this.tempWatchersClosing.delete(tempDirectoryPath);
    });

    const trackedCleanup = cleanupPromise.finally(() => {
      if (this.watcherCleanupPromises.get(watchPath) === trackedCleanup) {
        this.watcherCleanupPromises.delete(watchPath);
      }
    });
    this.watcherCleanupPromises.set(watchPath, trackedCleanup);
    return trackedCleanup;
  }

  getWatcherByItemPath(itemPath) {
    const paths = Object.keys(this.watchers);

    const watcherPath = paths?.find((collectionPath) => {
      const absCollectionPath = path.resolve(collectionPath);
      const absItemPath = path.resolve(itemPath);
      const watcher = this.watchers[collectionPath];
      const generation = this.generationByWatcher.get(watcher);

      return (!generation || generation.isActive()) && absItemPath.startsWith(absCollectionPath);
    });

    return watcherPath ? this.watchers[watcherPath] : null;
  }

  unlinkItemPathInWatcher(itemPath) {
    const watcher = this.getWatcherByItemPath(itemPath);
    if (watcher) {
      watcher.unwatch(itemPath);
    }
  }

  addItemPathInWatcher(itemPath) {
    const watcher = this.getWatcherByItemPath(itemPath);
    if (watcher && !watcher?.has?.(itemPath)) {
      watcher?.add?.(itemPath);
    }
  }

  // Helper function to get collection path from temp directory metadata
  getCollectionPathFromTempDirectory(tempDirectoryPath) {
    const metadataPath = path.join(tempDirectoryPath, 'metadata.json');
    try {
      const metadataContent = fs.readFileSync(metadataPath, 'utf8');
      const metadata = JSON.parse(metadataContent);
      return metadata.collectionPath;
    } catch (error) {
      console.error(`Error reading metadata from temp directory ${tempDirectoryPath}:`, error);
      return null;
    }
  }

  // Add watcher for transient directory
  // The tempDirectoryPath is stored in this.tempDirectoryMap[collectionPath] so removeWatcher can clean it up
  addTempDirectoryWatcher(win, tempDirectoryPath, collectionUid, collectionPath) {
    if (this.tempWatcherReadyPromises[tempDirectoryPath]) {
      return this.tempWatcherReadyPromises[tempDirectoryPath];
    }

    // Store the mapping from collectionPath to tempDirectoryPath for cleanup in removeWatcher
    this.tempDirectoryMap[collectionPath] = tempDirectoryPath;

    // Ignore metadata.json file
    const ignored = (filepath) => {
      const basename = path.basename(filepath);
      return basename === 'metadata.json';
    };

    const watcher = chokidar.watch(tempDirectoryPath, {
      ignoreInitial: true, // Don't process existing files
      usePolling: isWSLPath(tempDirectoryPath) ? true : false,
      ignored,
      persistent: true,
      ignorePermissionErrors: true,
      awaitWriteFinish: {
        stabilityThreshold: 80,
        pollInterval: 10
      },
      depth: 1, // Only watch the temp directory itself, not subdirectories
      disableGlobbing: true
    });
    const generation = this.registerWatcherGeneration(tempDirectoryPath, watcher, {
      collectionUid,
      collectionPath,
      transient: true
    });
    this.watchers[tempDirectoryPath] = watcher;

    // Wrapper function to handle temp directory files
    const addTempFile = async (pathname) => {
      if (!isGenerationActive(generation)) return;
      // Skip metadata.json
      if (path.basename(pathname) === 'metadata.json') {
        return;
      }

      // Get the actual collection path from metadata
      const actualCollectionPath = this.getCollectionPathFromTempDirectory(tempDirectoryPath);
      if (!actualCollectionPath) {
        console.error(`Could not determine collection path for temp directory: ${tempDirectoryPath}`);
        return;
      }

      // Use the collection format from the actual collection
      const format = getCollectionFormat(actualCollectionPath);

      // Only process request files
      if (hasRequestExtension(pathname, format)) {
        // Call the regular add function with the actual collection path
        // This will hydrate and send the file to the renderer
        await add(win, pathname, collectionUid, actualCollectionPath, false, this, generation);
      }
    };
    const unlinkTempFile = async (pathname) => {
      if (!isGenerationActive(generation)) return;
      // Skip metadata.json
      if (path.basename(pathname) === 'metadata.json') {
        return;
      }

      // Get the actual collection path from metadata
      const actualCollectionPath = this.getCollectionPathFromTempDirectory(tempDirectoryPath);
      if (!actualCollectionPath) {
        console.error(`Could not determine collection path for temp directory: ${tempDirectoryPath}`);
        return;
      }

      // Use the collection format from the actual collection
      const format = getCollectionFormat(actualCollectionPath);

      // Only process request files
      if (hasRequestExtension(pathname, format)) {
        // Call the regular unlink function with the actual collection path
        await unlink(win, pathname, collectionUid, actualCollectionPath, generation);
      }
    };

    watcher
      .on('add', generation.handler(addTempFile))
      .on('unlink', generation.handler(unlinkTempFile));

    let rejectReady;
    const readyPromise = new Promise((resolve, reject) => {
      rejectReady = reject;
      let ready = false;
      watcher.once('ready', generation.handler(() => {
        ready = true;
        delete this.tempWatcherReadyRejectors[tempDirectoryPath];
        resolve();
      }));
      watcher.on('error', generation.handler((error) => {
        console.error(`An error occurred in the temp directory watcher for: ${tempDirectoryPath}`, error);
        if (!ready) {
          reject(error);
        }
      }));
    }).catch(async (error) => {
      if (this.tempWatchersClosing.has(tempDirectoryPath)) {
        throw error;
      }
      try {
        await this.closeWatcherGeneration(generation);
      } catch (closeError) {
        throw new AggregateError([error, closeError], `Failed to close transient watcher for ${tempDirectoryPath}`);
      }
      delete this.tempWatcherReadyPromises[tempDirectoryPath];
      delete this.tempWatcherReadyRejectors[tempDirectoryPath];
      if (this.tempDirectoryMap[collectionPath] === tempDirectoryPath
        && !this.tempWatchersClosing.has(tempDirectoryPath)) {
        await this.removeWatcher(collectionPath, win, collectionUid);
      }
      throw error;
    });

    this.tempWatcherReadyRejectors[tempDirectoryPath] = rejectReady;
    this.tempWatcherReadyPromises[tempDirectoryPath] = readyPromise;
    return readyPromise;
  }

  getAllWatcherPaths() {
    return [...new Set([
      ...Object.entries(this.watchers)
        .filter(([, watcher]) => Boolean(watcher))
        .map(([watchPath]) => watchPath),
      ...this.watcherGenerations.keys()
    ])];
  }

  closeAllWatchers() {
    if (this.closeAllPromise) return this.closeAllPromise;

    let closingTransientPaths = [];
    const attempt = (async () => {
      const transientEntries = Object.entries(this.tempDirectoryMap);
      closingTransientPaths = transientEntries.map(([, tempDirectoryPath]) => tempDirectoryPath);
      for (const [, tempDirectoryPath] of transientEntries) {
        this.tempWatchersClosing.add(tempDirectoryPath);
      }
      for (const [tempDirectoryPath, rejectReady] of Object.entries(this.tempWatcherReadyRejectors)) {
        rejectReady(new Error(`Transient watcher closed before it was ready: ${tempDirectoryPath}`));
      }

      for (const [watchPath, watcher] of Object.entries(this.watchers)) {
        if (watcher) this.registerWatcherGeneration(watchPath, watcher);
      }
      const generations = [...this.generationByWatcher.values()];
      generations.forEach((generation) => generation.stopAccepting());

      let dotEnvClose;
      try {
        dotEnvClose = Promise.resolve(dotEnvWatcher.closeAll());
      } catch (error) {
        dotEnvClose = Promise.reject(error);
      }
      const closeResults = await Promise.allSettled([
        ...this.watcherCleanupPromises.values(),
        ...generations.map((generation) => this.closeWatcherGeneration(generation)),
        dotEnvClose
      ]);
      const errors = closeResults
        .filter((result) => result.status === 'rejected')
        .map((result) => result.reason);

      if (this.hasTrackedWatcherHandles()) {
        errors.push(new Error(`Watcher handles remain: ${this.getAllWatcherPaths().join(', ')}`));
      }
      if (errors.length > 0) {
        throw new AggregateError(errors, 'Failed to close all collection watchers');
      }

      this.watchers = {};
      fileIndexByCollection.clear();
      this.loadingStates = {};
      this.tempWatcherReadyPromises = {};
      this.tempWatcherReadyRejectors = {};

      const rootResults = await Promise.allSettled(
        transientEntries.map(async ([collectionPath, tempDirectoryPath]) => {
          await removeTransientDirectory(tempDirectoryPath);
          if (this.tempDirectoryMap[collectionPath] === tempDirectoryPath) {
            delete this.tempDirectoryMap[collectionPath];
          }
        })
      );
      const rootErrors = rootResults
        .filter((result) => result.status === 'rejected')
        .map((result) => result.reason);
      if (rootErrors.length > 0) {
        throw new AggregateError(rootErrors, 'Failed to remove transient watcher roots');
      }
    })().finally(() => {
      for (const tempDirectoryPath of closingTransientPaths) {
        this.tempWatchersClosing.delete(tempDirectoryPath);
      }
    });

    this.closeAllPromise = attempt;
    attempt.then(
      () => {
        if (this.closeAllPromise === attempt) this.closeAllPromise = null;
      },
      () => {
        if (this.closeAllPromise === attempt) this.closeAllPromise = null;
      }
    );
    return attempt;
  }
}

const collectionWatcher = new CollectionWatcher();

module.exports = collectionWatcher;
module.exports.CollectionWatcher = CollectionWatcher;
