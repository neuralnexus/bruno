const fs = require('fs');
const path = require('path');
const chokidar = require('chokidar');
const { parseDotEnv } = require('@usebruno/filestore');
const { setDotEnvVars, clearDotEnvVars, setWorkspaceDotEnvVars, clearWorkspaceDotEnvVars } = require('../store/process-env');
const { WatcherGeneration } = require('../services/watcher-generation');

const isDotEnvFile = (filename) => {
  return filename === '.env' || filename.startsWith('.env.');
};

const parseVariablesToArray = (envObject) => {
  return Object.entries(envObject).map(([name, value]) => ({
    name,
    value,
    enabled: true,
    secret: false
  }));
};

const DEFAULT_WATCHER_OPTIONS = {
  ignoreInitial: false,
  persistent: true,
  ignorePermissionErrors: true,
  depth: 0
};

const createFileHandler = (win, options, generation) => (pathname) => {
  if (!generation.isActive()) return;
  const { type, uid, uidKey, pathKey, basePath, setEnvVars } = options;
  const filename = path.basename(pathname);

  if (!isDotEnvFile(filename)) {
    return;
  }

  try {
    const content = fs.readFileSync(pathname, 'utf8');
    const jsonData = parseDotEnv(content);
    if (!generation.isActive()) return;

    if (filename === '.env') {
      setEnvVars(jsonData);
    }

    const variables = parseVariablesToArray(jsonData);

    if (generation.isActive() && !win.isDestroyed()) {
      const payload = {
        type,
        [uidKey]: uid,
        filename,
        variables,
        exists: true,
        processEnvVariables: { ...jsonData }
      };
      if (pathKey) {
        payload[pathKey] = basePath;
      }
      win.webContents.send('main:dotenv-file-update', payload);
    }
  } catch (err) {
    console.error(`Error processing dotenv file ${pathname}:`, err);
  }
};

const createUnlinkHandler = (win, options, generation) => (pathname) => {
  if (!generation.isActive()) return;
  const { type, uid, uidKey, pathKey, basePath, clearEnvVars } = options;
  const filename = path.basename(pathname);

  if (!isDotEnvFile(filename)) {
    return;
  }

  if (filename === '.env') {
    clearEnvVars();
  }

  if (generation.isActive() && !win.isDestroyed()) {
    const payload = {
      type,
      [uidKey]: uid,
      filename,
      variables: [],
      exists: false,
      processEnvVariables: {}
    };
    if (pathKey) {
      payload[pathKey] = basePath;
    }
    win.webContents.send('main:dotenv-file-update', payload);
  }
};

class DotEnvWatcher {
  constructor() {
    this.collectionWatchers = new Map();
    this.workspaceWatchers = new Map();
    this.watcherGenerations = {
      collection: new Map(),
      workspace: new Map()
    };
    this.generationByWatcher = new Map();
    this.cleanupPromises = {
      collection: new Map(),
      workspace: new Map()
    };
    this.closeAllPromise = null;
  }

  getWatcherMap(type) {
    return type === 'collection' ? this.collectionWatchers : this.workspaceWatchers;
  }

  registerWatcherGeneration(type, watchPath, watcher, metadata = {}) {
    const existing = this.generationByWatcher.get(watcher);
    if (existing) return existing;

    const generation = new WatcherGeneration({
      watcher,
      watchPath,
      metadata: { ...metadata, type },
      handlerErrorLabel: 'dotenv-watcher',
      closeFailureMessage: `Failed to close dotenv watcher for ${watchPath}`
    });
    let generations = this.watcherGenerations[type].get(watchPath);
    if (!generations) {
      generations = new Set();
      this.watcherGenerations[type].set(watchPath, generations);
    }
    generations.add(generation);
    this.generationByWatcher.set(watcher, generation);
    return generation;
  }

  forgetWatcherGeneration(generation) {
    const type = generation.metadata.type;
    const generations = this.watcherGenerations[type].get(generation.watchPath);
    generations?.delete(generation);
    if (generations?.size === 0) {
      this.watcherGenerations[type].delete(generation.watchPath);
    }
    if (this.generationByWatcher.get(generation.watcher) === generation) {
      this.generationByWatcher.delete(generation.watcher);
    }
  }

  getWatcherGenerations(type, watchPath) {
    const watcher = this.getWatcherMap(type).get(watchPath);
    if (watcher) this.registerWatcherGeneration(type, watchPath, watcher);
    return [...(this.watcherGenerations[type].get(watchPath) || [])];
  }

  async closeWatcherGeneration(generation) {
    await generation.close();
    this.forgetWatcherGeneration(generation);
    const watchers = this.getWatcherMap(generation.metadata.type);
    if (watchers.get(generation.watchPath) === generation.watcher) {
      watchers.delete(generation.watchPath);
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

  retireWatcher(type, watchPath, watcher) {
    const generation = this.registerWatcherGeneration(type, watchPath, watcher);
    generation.stopAccepting();
    const close = this.closeWatcherGeneration(generation);
    close.catch((error) => {
      console.error(`Failed to replace ${type} dotenv watcher for ${watchPath}:`, error);
    });
  }

  hasActiveGeneration(type, watchPath) {
    return [...(this.watcherGenerations[type].get(watchPath) || [])]
      .some((generation) => generation.isActive());
  }

  removeWatcher(type, watchPath, clearEnvVars) {
    const pendingCleanup = this.cleanupPromises[type].get(watchPath);
    if (pendingCleanup) return pendingCleanup;

    const generations = this.getWatcherGenerations(type, watchPath);
    generations.forEach((generation) => generation.stopAccepting());
    const clearCallbacks = new Set(
      generations.map((generation) => generation.metadata.clearEnvVars).filter(Boolean)
    );
    if (clearCallbacks.size === 0 && clearEnvVars) clearCallbacks.add(clearEnvVars);

    const cleanup = (async () => {
      await this.closeWatcherGenerations(
        generations,
        `Failed to close ${type} dotenv watchers for ${watchPath}`
      );
      if (!this.hasActiveGeneration(type, watchPath)) {
        for (const clear of clearCallbacks) clear();
      }
    })();
    const trackedCleanup = cleanup.finally(() => {
      if (this.cleanupPromises[type].get(watchPath) === trackedCleanup) {
        this.cleanupPromises[type].delete(watchPath);
      }
    });
    this.cleanupPromises[type].set(watchPath, trackedCleanup);
    return trackedCleanup;
  }

  addCollectionWatcher(win, collectionPath, collectionUid) {
    const existingWatcher = this.collectionWatchers.get(collectionPath);
    if (existingWatcher) this.retireWatcher('collection', collectionPath, existingWatcher);

    const watcher = chokidar.watch(collectionPath, {
      ...DEFAULT_WATCHER_OPTIONS,
      disableGlobbing: true,
      awaitWriteFinish: {
        stabilityThreshold: 80,
        pollInterval: 100
      }
    });

    const handlerOptions = {
      type: 'collection',
      uid: collectionUid,
      uidKey: 'collectionUid',
      basePath: collectionPath,
      setEnvVars: (data) => setDotEnvVars(collectionUid, data),
      clearEnvVars: () => clearDotEnvVars(collectionUid)
    };
    const generation = this.registerWatcherGeneration('collection', collectionPath, watcher, handlerOptions);
    this.collectionWatchers.set(collectionPath, watcher);

    const handleFile = generation.handler(createFileHandler(win, handlerOptions, generation));
    const handleUnlink = generation.handler(createUnlinkHandler(win, handlerOptions, generation));

    watcher.on('add', handleFile);
    watcher.on('change', handleFile);
    watcher.on('unlink', handleUnlink);
    watcher.on('error', generation.handler((err) => {
      console.error(`Collection watcher error for ${collectionPath}:`, err);
    }));
  }

  removeCollectionWatcher(collectionPath, collectionUid) {
    const clearEnvVars = collectionUid ? () => clearDotEnvVars(collectionUid) : undefined;
    return this.removeWatcher('collection', collectionPath, clearEnvVars);
  }

  hasCollectionWatcher(collectionPath) {
    return this.collectionWatchers.has(collectionPath);
  }

  addWorkspaceWatcher(win, workspacePath, workspaceUid) {
    const existingWatcher = this.workspaceWatchers.get(workspacePath);
    if (existingWatcher) this.retireWatcher('workspace', workspacePath, existingWatcher);

    const watcher = chokidar.watch(workspacePath, {
      ...DEFAULT_WATCHER_OPTIONS,
      disableGlobbing: true,
      awaitWriteFinish: {
        stabilityThreshold: 80,
        pollInterval: 250
      }
    });

    const handlerOptions = {
      type: 'workspace',
      uid: workspaceUid,
      uidKey: 'workspaceUid',
      pathKey: 'workspacePath',
      basePath: workspacePath,
      setEnvVars: (data) => setWorkspaceDotEnvVars(workspacePath, data),
      clearEnvVars: () => clearWorkspaceDotEnvVars(workspacePath)
    };
    const generation = this.registerWatcherGeneration('workspace', workspacePath, watcher, handlerOptions);
    this.workspaceWatchers.set(workspacePath, watcher);

    const handleFile = generation.handler(createFileHandler(win, handlerOptions, generation));
    const handleUnlink = generation.handler(createUnlinkHandler(win, handlerOptions, generation));

    watcher.on('add', handleFile);
    watcher.on('change', handleFile);
    watcher.on('unlink', handleUnlink);
    watcher.on('error', generation.handler((err) => {
      console.error(`Workspace watcher error for ${workspacePath}:`, err);
    }));
  }

  removeWorkspaceWatcher(workspacePath) {
    const cleanup = this.removeWatcher('workspace', workspacePath, () => clearWorkspaceDotEnvVars(workspacePath));
    cleanup.catch((error) => {
      console.error(`Failed to remove workspace dotenv watcher for ${workspacePath}:`, error);
    });
    return cleanup;
  }

  hasWorkspaceWatcher(workspacePath) {
    return this.workspaceWatchers.has(workspacePath);
  }

  closeAll() {
    if (this.closeAllPromise) return this.closeAllPromise;

    const attempt = (async () => {
      const collectionPaths = new Set([
        ...this.collectionWatchers.keys(),
        ...this.watcherGenerations.collection.keys()
      ]);
      const workspacePaths = new Set([
        ...this.workspaceWatchers.keys(),
        ...this.watcherGenerations.workspace.keys()
      ]);
      const results = await Promise.allSettled([
        ...[...collectionPaths].map((watchPath) => this.removeWatcher('collection', watchPath)),
        ...[...workspacePaths].map((watchPath) => this.removeWatcher('workspace', watchPath)),
        ...this.cleanupPromises.collection.values(),
        ...this.cleanupPromises.workspace.values()
      ]);
      const errors = results
        .filter((result) => result.status === 'rejected')
        .map((result) => result.reason);
      if (this.generationByWatcher.size > 0
        || this.collectionWatchers.size > 0
        || this.workspaceWatchers.size > 0) {
        errors.push(new Error('Dotenv watcher handles remain after closeAll'));
      }
      if (errors.length > 0) {
        throw new AggregateError(errors, 'Failed to close all dotenv watchers');
      }
    })();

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

const dotEnvWatcher = new DotEnvWatcher();

module.exports = dotEnvWatcher;
module.exports.DotEnvWatcher = DotEnvWatcher;
