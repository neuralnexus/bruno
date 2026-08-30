const _ = require('lodash');
const fs = require('fs');
const path = require('path');
const chokidar = require('chokidar');
const yaml = require('js-yaml');
const { generateUidBasedOnHash, uuid } = require('../utils/common');
const { getWorkspaceUid, normalizeWorkspaceConfig } = require('../utils/workspace-config');
const { parseEnvironment } = require('@usebruno/filestore');
const { parseValueByDataType } = require('@usebruno/common/utils');
const EnvironmentSecretsStore = require('../store/env-secrets');
const { decryptStringSafe } = require('../utils/encryption');
const dotEnvWatcher = require('./dotenv-watcher');
const { getWorkspaceStorePath, invalidateWorkspaceStoreCache } = require('./mock-server/mock-response-store');
const { WatcherGeneration } = require('../services/watcher-generation');

const environmentSecretsStore = new EnvironmentSecretsStore();

const DEFAULT_WORKSPACE_NAME = 'My Workspace';
const MOCK_STORE_DEBOUNCE_MS = 150;
const WATCHER_SETUP_DELAY_MS = 100;

const isGenerationActive = (generation) => !generation || generation.isActive();
const sendIfActive = (generation, win, channel, ...args) => {
  if (!isGenerationActive(generation)) return;
  win.webContents.send(channel, ...args);
};

class WorkspaceWatcherGeneration {
  constructor(workspacePath, workspaceUid) {
    this.workspacePath = workspacePath;
    this.workspaceUid = workspaceUid;
    this.generation = new WatcherGeneration({
      watcher: null,
      watchPath: workspacePath,
      handlerErrorLabel: 'workspace-watcher',
      closeFailureMessage: `Failed to close workspace watcher generation for ${workspacePath}`
    });
    this.handles = new Set();
    this.setupTimer = null;
    this.setupPromise = Promise.resolve();
    this.finishSetup = null;
    this.closePromise = null;
  }

  isActive() {
    return this.generation.isActive();
  }

  stopAccepting() {
    this.generation.stopAccepting();
    this.cancelSetup();
  }

  track(handler) {
    return this.generation.track(handler);
  }

  handler(handler) {
    return this.generation.handler(handler);
  }

  scheduleSetup(handler) {
    this.setupPromise = new Promise((resolve) => {
      this.finishSetup = resolve;
      this.setupTimer = setTimeout(() => {
        this.setupTimer = null;
        this.track(handler).then(resolve, resolve);
      }, WATCHER_SETUP_DELAY_MS);
    }).finally(() => {
      this.finishSetup = null;
    });
  }

  cancelSetup() {
    if (this.setupTimer) {
      clearTimeout(this.setupTimer);
      this.setupTimer = null;
      this.finishSetup?.();
    }
  }

  async drain() {
    await this.setupPromise;
    await this.generation.drain();
  }
}

const envHasSecrets = (environment) => {
  const secrets = _.filter(environment.variables, (v) => v.secret === true);
  return secrets && secrets.length > 0;
};

const handleWorkspaceFileChange = (win, workspacePath, generation) => {
  if (!isGenerationActive(generation)) return;
  try {
    const workspaceFilePath = path.join(workspacePath, 'workspace.yml');

    if (!fs.existsSync(workspaceFilePath)) {
      return;
    }

    const yamlContent = fs.readFileSync(workspaceFilePath, 'utf8');
    const rawConfig = yaml.load(yamlContent);
    const workspaceConfig = normalizeWorkspaceConfig(rawConfig);

    const type = workspaceConfig.info?.type || workspaceConfig.type;
    if (type !== 'workspace') {
      return;
    }

    const workspaceUid = getWorkspaceUid(workspacePath);
    const isDefault = workspaceUid === 'default';

    sendIfActive(generation, win, 'main:workspace-config-updated', workspacePath, workspaceUid, {
      ...workspaceConfig,
      name: isDefault ? DEFAULT_WORKSPACE_NAME : workspaceConfig.name,
      type: isDefault ? 'default' : workspaceConfig.type
    });
  } catch (error) {
    console.error('Error handling workspace file change:', error);
  }
};

const parseGlobalEnvironmentFile = async (pathname, workspacePath, workspaceUid) => {
  const basename = path.basename(pathname);
  const environmentName = basename.slice(0, -'.yml'.length);

  const file = {
    meta: {
      workspaceUid,
      pathname,
      name: basename
    }
  };

  const content = fs.readFileSync(pathname, 'utf8');
  file.data = await parseEnvironment(content, { format: 'yml' });
  file.data.name = environmentName;
  file.data.uid = generateUidBasedOnHash(pathname);

  _.each(_.get(file, 'data.variables', []), (variable) => {
    if (!variable.uid) {
      variable.uid = uuid();
    }
  });

  if (envHasSecrets(file.data)) {
    const envSecrets = environmentSecretsStore.getEnvSecrets(workspacePath, file.data);
    _.each(envSecrets, (secret) => {
      const variable = _.find(file.data.variables, (v) => v.name === secret.name && v.secret);
      if (variable && secret.value) {
        const decryptionResult = decryptStringSafe(secret.value);
        variable.value = parseValueByDataType(decryptionResult.value, variable.dataType);
      }
    });
  }

  return file;
};

const handleGlobalEnvironmentFileAdd = async (win, pathname, workspacePath, workspaceUid, generation) => {
  if (!isGenerationActive(generation)) return;
  try {
    const file = await parseGlobalEnvironmentFile(pathname, workspacePath, workspaceUid);
    sendIfActive(generation, win, 'main:workspace-environment-added', workspaceUid, file);
  } catch (error) {
    console.error('Error handling global environment file add:', error);
  }
};

const handleGlobalEnvironmentFileChange = async (win, pathname, workspacePath, workspaceUid, generation) => {
  if (!isGenerationActive(generation)) return;
  try {
    const file = await parseGlobalEnvironmentFile(pathname, workspacePath, workspaceUid);
    sendIfActive(generation, win, 'main:workspace-environment-changed', workspaceUid, file);
  } catch (error) {
    console.error('Error handling global environment file change:', error);
  }
};

const handleGlobalEnvironmentFileUnlink = async (win, pathname, workspaceUid, generation) => {
  if (!isGenerationActive(generation)) return;
  try {
    const environmentUid = generateUidBasedOnHash(pathname);
    sendIfActive(generation, win, 'main:workspace-environment-deleted', workspaceUid, environmentUid);
  } catch (error) {
    console.error('Error handling global environment file unlink:', error);
  }
};

const handleMockServerStoreUpdated = (win, workspacePath, workspaceUid, generation) => {
  if (!isGenerationActive(generation) || win.isDestroyed()) {
    return;
  }

  invalidateWorkspaceStoreCache(workspacePath);
  sendIfActive(generation, win, 'main:mock-server-store-updated', workspacePath, workspaceUid);
};

class WorkspaceWatcher {
  constructor() {
    this.watchers = {};
    this.environmentWatchers = {};
    this.mockStoreWatchers = {};
    this.mockStoreDebounceTimers = {};
    this.generations = new Map();
    this.handleStates = new Map();
    this.cleanupPromises = new Map();
    this.closeAllPromise = null;
  }

  _registerGeneration(workspacePath, workspaceUid) {
    const generation = new WorkspaceWatcherGeneration(workspacePath, workspaceUid);
    let generations = this.generations.get(workspacePath);
    if (!generations) {
      generations = new Set();
      this.generations.set(workspacePath, generations);
    }
    generations.add(generation);
    return generation;
  }

  _forgetGeneration(generation) {
    const generations = this.generations.get(generation.workspacePath);
    generations?.delete(generation);
    if (generations?.size === 0) this.generations.delete(generation.workspacePath);
  }

  _registerHandle(generation, watcher, bucket) {
    const state = {
      bucket,
      closePromise: null,
      generation,
      watcher
    };
    generation.handles.add(state);
    this.handleStates.set(watcher, state);
    this[bucket][generation.workspacePath] = watcher;
    return state;
  }

  _closeHandle(state) {
    if (state.closePromise) return state.closePromise;

    let closeResult;
    try {
      closeResult = state.watcher?.close();
    } catch (error) {
      closeResult = Promise.reject(error);
    }
    const attempt = Promise.resolve(closeResult).then(() => {
      state.generation.handles.delete(state);
      this.handleStates.delete(state.watcher);
      if (this[state.bucket][state.generation.workspacePath] === state.watcher) {
        delete this[state.bucket][state.generation.workspacePath];
      }
    });
    state.closePromise = attempt;
    attempt.catch(() => {
      if (state.closePromise === attempt) state.closePromise = null;
    });
    return attempt;
  }

  _clearMockStoreDebounce(workspacePath, generation) {
    const scheduled = this.mockStoreDebounceTimers[workspacePath];
    if (scheduled && (!generation || scheduled.generation === generation)) {
      clearTimeout(scheduled.timer);
      delete this.mockStoreDebounceTimers[workspacePath];
    }
  }

  async _closeGeneration(generation) {
    generation.stopAccepting();
    this._clearMockStoreDebounce(generation.workspacePath, generation);
    if (generation.closePromise) return generation.closePromise;

    const attempt = (async () => {
      const results = await Promise.allSettled([
        ...[...generation.handles].map((state) => this._closeHandle(state)),
        generation.drain()
      ]);
      const errors = results
        .filter((result) => result.status === 'rejected')
        .map((result) => result.reason);
      if (generation.handles.size > 0 && errors.length === 0) {
        errors.push(new Error(`Workspace watcher handles remain for ${generation.workspacePath}`));
      }
      if (errors.length > 0) {
        throw new AggregateError(errors, `Failed to close workspace watcher generation for ${generation.workspacePath}`);
      }
      this._forgetGeneration(generation);
    })();
    generation.closePromise = attempt;
    attempt.catch(() => {
      if (generation.closePromise === attempt) generation.closePromise = null;
    });
    return attempt;
  }

  async _closeGenerations(generations, message) {
    generations.forEach((generation) => {
      generation.stopAccepting();
      this._clearMockStoreDebounce(generation.workspacePath, generation);
    });
    const results = await Promise.allSettled(
      generations.map((generation) => this._closeGeneration(generation))
    );
    const errors = results
      .filter((result) => result.status === 'rejected')
      .map((result) => result.reason);
    if (errors.length > 0) throw new AggregateError(errors, message);
  }

  _getGenerations(workspacePath) {
    let generations = this.generations.get(workspacePath);
    const untrackedHandles = [
      ['watchers', this.watchers[workspacePath]],
      ['environmentWatchers', this.environmentWatchers[workspacePath]],
      ['mockStoreWatchers', this.mockStoreWatchers[workspacePath]]
    ].filter(([, watcher]) => watcher && !this.handleStates.has(watcher));
    if (untrackedHandles.length > 0) {
      let generation = [...(generations || [])].find((candidate) => candidate.isActive());
      if (!generation) {
        generation = this._registerGeneration(workspacePath, getWorkspaceUid(workspacePath));
        generations = this.generations.get(workspacePath);
      }
      for (const [bucket, watcher] of untrackedHandles) {
        this._registerHandle(generation, watcher, bucket);
      }
    }
    return [...(generations || [])];
  }

  _retireGeneration(generation) {
    generation.stopAccepting();
    this._closeGeneration(generation).catch((error) => {
      console.error(`Failed to replace workspace watcher for ${generation.workspacePath}:`, error);
    });
  }

  _scheduleMockStoreEmit(win, workspacePath, workspaceUid, generation) {
    this._clearMockStoreDebounce(workspacePath);
    if (!generation.isActive()) return;
    const timer = setTimeout(() => {
      const scheduled = this.mockStoreDebounceTimers[workspacePath];
      if (scheduled?.timer === timer) delete this.mockStoreDebounceTimers[workspacePath];
      generation.track(() => handleMockServerStoreUpdated(win, workspacePath, workspaceUid, generation));
    }, MOCK_STORE_DEBOUNCE_MS);
    this.mockStoreDebounceTimers[workspacePath] = { generation, timer };
  }

  async _closeCurrentHandle(bucket, workspacePath, generation) {
    const watcher = this[bucket][workspacePath];
    const state = this.handleStates.get(watcher);
    if (state?.generation === generation) await this._closeHandle(state);
  }

  _addMockStoreWatcher(win, workspacePath, workspaceUid, generation) {
    if (!generation.isActive()) return;
    const mocksDir = path.join(workspacePath, 'mocks');
    const mockStorePath = getWorkspaceStorePath(workspacePath);

    if (!fs.existsSync(mocksDir)) {
      const dirWatcher = chokidar.watch(mocksDir, {
        ignoreInitial: false,
        persistent: true,
        ignorePermissionErrors: true,
        depth: 0
      });

      this._registerHandle(generation, dirWatcher, 'mockStoreWatchers');
      dirWatcher.on('addDir', generation.handler(async () => {
        await this._closeCurrentHandle('mockStoreWatchers', workspacePath, generation);
        if (generation.isActive()) this._addMockStoreWatcher(win, workspacePath, workspaceUid, generation);
      }));
      dirWatcher.on('error', generation.handler((error) => {
        console.error(`Mock store directory watcher error for ${workspacePath}:`, error);
      }));
      return;
    }

    const mockWatcher = chokidar.watch(mockStorePath, {
      ignoreInitial: true,
      persistent: true,
      ignorePermissionErrors: true,
      awaitWriteFinish: {
        stabilityThreshold: 100,
        pollInterval: 10
      }
    });

    this._registerHandle(generation, mockWatcher, 'mockStoreWatchers');
    const emit = generation.handler(() => this._scheduleMockStoreEmit(win, workspacePath, workspaceUid, generation));
    mockWatcher.on('add', emit);
    mockWatcher.on('change', emit);
    mockWatcher.on('unlink', emit);
    mockWatcher.on('error', generation.handler((error) => {
      console.error(`Mock store watcher error for ${workspacePath}:`, error);
    }));
  }

  _addEnvironmentWatcher(win, workspacePath, environmentsDir, workspaceUid, generation) {
    if (!generation.isActive()) return;
    if (fs.existsSync(environmentsDir)) {
      const envWatcher = chokidar.watch(path.join(environmentsDir, '*.yml'), {
        ignoreInitial: true,
        persistent: true,
        ignorePermissionErrors: true,
        awaitWriteFinish: {
          stabilityThreshold: 100,
          pollInterval: 10
        }
      });
      this._registerHandle(generation, envWatcher, 'environmentWatchers');
      envWatcher.on('add', generation.handler((pathname) => (
        handleGlobalEnvironmentFileAdd(win, pathname, workspacePath, workspaceUid, generation)
      )));
      envWatcher.on('change', generation.handler((pathname) => (
        handleGlobalEnvironmentFileChange(win, pathname, workspacePath, workspaceUid, generation)
      )));
      envWatcher.on('unlink', generation.handler((pathname) => (
        handleGlobalEnvironmentFileUnlink(win, pathname, workspaceUid, generation)
      )));
      envWatcher.on('error', generation.handler((error) => {
        console.error(`Workspace environment watcher error for ${workspacePath}:`, error);
      }));
      return;
    }

    const dirWatcher = chokidar.watch(environmentsDir, {
      ignoreInitial: false,
      persistent: true,
      ignorePermissionErrors: true,
      depth: 0
    });
    this._registerHandle(generation, dirWatcher, 'environmentWatchers');
    dirWatcher.on('addDir', generation.handler(async () => {
      await this._closeCurrentHandle('environmentWatchers', workspacePath, generation);
      if (generation.isActive()) {
        this._addEnvironmentWatcher(win, workspacePath, environmentsDir, workspaceUid, generation);
      }
    }));
    dirWatcher.on('error', generation.handler((error) => {
      console.error(`Workspace environment directory watcher error for ${workspacePath}:`, error);
    }));
  }

  _installGeneration(win, workspacePath, workspaceUid, generation) {
    if (!generation.isActive()) return;
    if (win.isDestroyed()) {
      generation.stopAccepting();
      this._forgetGeneration(generation);
      return;
    }
    const workspaceFilePath = path.join(workspacePath, 'workspace.yml');
    const environmentsDir = path.join(workspacePath, 'environments');
    const watcher = chokidar.watch(workspaceFilePath, {
      ignoreInitial: true,
      persistent: true,
      ignorePermissionErrors: true,
      awaitWriteFinish: {
        stabilityThreshold: 80,
        pollInterval: 10
      }
    });
    this._registerHandle(generation, watcher, 'watchers');
    watcher.on('change', generation.handler(() => handleWorkspaceFileChange(win, workspacePath, generation)));
    watcher.on('error', generation.handler((error) => {
      console.error(`Workspace watcher error for ${workspacePath}:`, error);
    }));

    dotEnvWatcher.addWorkspaceWatcher(win, workspacePath, workspaceUid);
    this._addMockStoreWatcher(win, workspacePath, workspaceUid, generation);
    this._addEnvironmentWatcher(win, workspacePath, environmentsDir, workspaceUid, generation);
  }

  addWatcher(win, workspacePath) {
    const workspaceUid = getWorkspaceUid(workspacePath);
    for (const generation of this._getGenerations(workspacePath)) this._retireGeneration(generation);

    const generation = this._registerGeneration(workspacePath, workspaceUid);
    generation.scheduleSetup(() => {
      try {
        this._installGeneration(win, workspacePath, workspaceUid, generation);
      } catch (error) {
        generation.stopAccepting();
        Promise.allSettled([
          this._closeGeneration(generation),
          Promise.resolve().then(() => dotEnvWatcher.removeWorkspaceWatcher(workspacePath))
        ]).then((results) => {
          const cleanupErrors = results
            .filter((result) => result.status === 'rejected')
            .map((result) => result.reason);
          if (cleanupErrors.length > 0) {
            console.error(
              `Failed to clean up workspace watcher setup for ${workspacePath}:`,
              new AggregateError(cleanupErrors)
            );
          }
        });
        throw error;
      }
    });
    return generation.setupPromise;
  }

  removeWatcher(workspacePath) {
    const pendingCleanup = this.cleanupPromises.get(workspacePath);
    if (pendingCleanup) return pendingCleanup;

    const generations = this._getGenerations(workspacePath);
    generations.forEach((generation) => generation.stopAccepting());
    this._clearMockStoreDebounce(workspacePath);
    let dotEnvClose;
    try {
      dotEnvClose = Promise.resolve(dotEnvWatcher.removeWorkspaceWatcher(workspacePath));
    } catch (error) {
      dotEnvClose = Promise.reject(error);
    }
    const cleanup = (async () => {
      const results = await Promise.allSettled([
        this._closeGenerations(generations, `Failed to close workspace watchers for ${workspacePath}`),
        dotEnvClose
      ]);
      const errors = results
        .filter((result) => result.status === 'rejected')
        .map((result) => result.reason);
      if (errors.length > 0) {
        throw new AggregateError(errors, `Failed to remove workspace watcher for ${workspacePath}`);
      }
    })();
    const trackedCleanup = cleanup.finally(() => {
      if (this.cleanupPromises.get(workspacePath) === trackedCleanup) {
        this.cleanupPromises.delete(workspacePath);
      }
    });
    this.cleanupPromises.set(workspacePath, trackedCleanup);
    return trackedCleanup;
  }

  hasWatcher(workspacePath) {
    const watcher = this.watchers[workspacePath];
    const state = this.handleStates.get(watcher);
    return Boolean(watcher && (!state || state.generation.isActive()));
  }

  closeAllWatchers() {
    if (this.closeAllPromise) return this.closeAllPromise;

    const attempt = (async () => {
      const workspacePaths = new Set([
        ...this.generations.keys(),
        ...Object.keys(this.watchers),
        ...Object.keys(this.environmentWatchers),
        ...Object.keys(this.mockStoreWatchers)
      ]);
      const generations = [...workspacePaths].flatMap((workspacePath) => this._getGenerations(workspacePath));
      generations.forEach((generation) => generation.stopAccepting());
      for (const workspacePath of Object.keys(this.mockStoreDebounceTimers)) {
        this._clearMockStoreDebounce(workspacePath);
      }

      let dotEnvClose;
      try {
        dotEnvClose = Promise.resolve(dotEnvWatcher.closeAll());
      } catch (error) {
        dotEnvClose = Promise.reject(error);
      }
      const results = await Promise.allSettled([
        ...this.cleanupPromises.values(),
        ...generations.map((generation) => this._closeGeneration(generation)),
        dotEnvClose
      ]);
      const errors = results
        .filter((result) => result.status === 'rejected')
        .map((result) => result.reason);
      if (this.handleStates.size > 0
        || this.generations.size > 0
        || Object.values(this.watchers).some(Boolean)
        || Object.values(this.environmentWatchers).some(Boolean)
        || Object.values(this.mockStoreWatchers).some(Boolean)) {
        errors.push(new Error('Workspace watcher handles remain after closeAll'));
      }
      if (errors.length > 0) {
        throw new AggregateError(errors, 'Failed to close all workspace watchers');
      }
      this.watchers = {};
      this.environmentWatchers = {};
      this.mockStoreWatchers = {};
      this.mockStoreDebounceTimers = {};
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

module.exports = WorkspaceWatcher;
