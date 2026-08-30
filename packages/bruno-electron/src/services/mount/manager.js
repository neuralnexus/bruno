const fs = require('node:fs');
const path = require('node:path');
const { JobType, getPool, destroyPool } = require('../pool');
const { FileIndex } = require('./file-index');
const { buildTree } = require('./tree-builder');
const { defaultClassify, uidForSeed } = require('../../utils/mount');
const { getWsClient } = require('../../ipc/network/ws-event-handlers');
const { createTransientDirectory, removeTransientDirectory } = require('../transient-storage');

// cold start only — collection-watcher handles live changes and writes through to the cache

let _envSecretsStore = null;
const getEnvSecretsStore = () => {
  if (!_envSecretsStore) {
    const EnvironmentSecretsStore = require('../../store/env-secrets');
    _envSecretsStore = new EnvironmentSecretsStore();
  }
  return _envSecretsStore;
};

const envHasSecrets = (env) => Array.isArray(env?.variables) && env.variables.some((v) => v.secret);

const hydrateEnvironments = (collectionPath, environments) => {
  if (!Array.isArray(environments)) return;
  const { decryptStringSafe } = require('../../utils/encryption');
  for (const env of environments) {
    if (!Array.isArray(env.variables)) continue;
    env.variables.forEach((variable, i) => {
      variable.uid = uidForSeed(`${env.uid}#var#${i}#${variable.name || ''}`);
    });
    if (!envHasSecrets(env)) continue;
    try {
      const envSecrets = getEnvSecretsStore().getEnvSecrets(collectionPath, env);
      for (const secret of envSecrets || []) {
        const variable = env.variables.find((v) => v.name === secret.name && v.secret);
        if (variable && secret.value) {
          const decrypted = decryptStringSafe(secret.value);
          variable.value = decrypted.value;
        }
      }
    } catch (err) {
      console.error('[mount] env secret hydration failed', err);
    }
  }
};

const sendTree = async (collectionUid, collectionPath, tree, emit, isCurrent) => {
  if (!isCurrent()) throw new Error('Collection mount was cancelled');
  if (tree.brunoConfig) {
    try {
      const { transformBrunoConfigAfterRead } = require('../../utils/transformBrunoConfig');
      const { setBrunoConfig } = require('../../store/bruno-config');
      const transformed = await transformBrunoConfigAfterRead(tree.brunoConfig, collectionPath);
      if (!isCurrent()) throw new Error('Collection mount was cancelled');
      tree.brunoConfig = transformed;
      setBrunoConfig(collectionUid, transformed);
      emit.config(transformed);
    } catch (err) {
      console.error(`[mount:${collectionUid}] brunoConfig transform failed:`, err);
    }
  }
  if (!isCurrent()) throw new Error('Collection mount was cancelled');
  hydrateEnvironments(collectionPath, tree.environments);
  emit.tree(tree);
};

const normalizeForComparison = (pathname) => (
  process.platform === 'win32' ? pathname.toLowerCase() : pathname
);

const cleanupRequiredError = (message) => {
  const error = new Error(message);
  error.cleanupFailed = true;
  return error;
};

class MountManager {
  #index = null;
  #mounts = new Map();
  #backendToken = Object.freeze(Object.create(null));

  get backendToken() {
    return this.#backendToken;
  }

  async mount({
    win,
    collectionPath,
    collectionUid,
    brunoConfig,
    emit,
    workspacePathname = null,
    reload = false
  }) {
    collectionPath = path.resolve(collectionPath);
    const existing = this.#mounts.get(collectionUid);

    if (reload) {
      if (!existing) {
        const error = new Error('Mounted collection resources are unavailable');
        error.backendResourcesUnavailable = true;
        throw error;
      }
      if (existing.cleanupFailed) {
        throw cleanupRequiredError('Previous collection mount cleanup must succeed before remounting');
      }
      if (existing.cancelled || existing.phase !== 'mounted') {
        throw new Error('Collection mount is not ready to reload');
      }
      if (normalizeForComparison(existing.collectionPath) !== normalizeForComparison(collectionPath)) {
        throw new Error('Collection reload path does not match its mounted resources');
      }
      existing.win = win;
      existing.emit = emit;
      if (brunoConfig !== undefined) existing.brunoConfig = brunoConfig;
      if (workspacePathname !== null) existing.workspacePathname = workspacePathname;
      existing.state = this.#getIndex().entries(existing.collectionPath);
      await this.#emitTree(collectionUid, existing);
      return existing.tempDirectoryPath;
    }

    if (existing) {
      if (existing.cleanupFailed) {
        throw cleanupRequiredError('Previous collection mount cleanup must succeed before remounting');
      }
      throw cleanupRequiredError('Collection already has backend resources; reload must be explicit');
    }

    let finishMount;
    const entry = {
      cancelled: false,
      cleanupAttempt: null,
      cleanupFailed: false,
      mounting: true,
      finished: new Promise((resolve) => {
        finishMount = resolve;
      }),
      phase: 'mounting',
      resources: {
        root: false,
        watcher: false
      },
      state: new Map(),
      collectionPath,
      tempDirectoryPath: null,
      brunoConfig,
      workspacePathname,
      win,
      emit
    };
    this.#mounts.set(collectionUid, entry);
    const assertCurrentMount = () => {
      if (entry.cancelled || this.#mounts.get(collectionUid) !== entry) {
        throw new Error('Collection mount was cancelled');
      }
    };

    let loadingStarted = false;
    try {
      entry.tempDirectoryPath = createTransientDirectory('bruno-');
      entry.resources.root = true;
      fs.writeFileSync(
        path.join(entry.tempDirectoryPath, 'metadata.json'),
        JSON.stringify({ collectionPath })
      );

      loadingStarted = true;
      entry.emit.loading(true);
      entry.state = this.#getIndex().entries(collectionPath);
      await this.#reconcile(entry);
      assertCurrentMount();
      await this.#emitTree(collectionUid, entry);
      assertCurrentMount();

      // skip the startup walk (already done) and stage live edits into the cache
      const collectionWatcher = require('../../app/collection-watcher');
      entry.resources.watcher = true;
      collectionWatcher.addWatcher(entry.win, collectionPath, collectionUid, brunoConfig, false, false, {
        ignoreInitial: true,
        fileIndex: this.#getIndex(),
        workspacePathname: entry.workspacePathname
      });
      assertCurrentMount();
      await collectionWatcher.addTempDirectoryWatcher(
        entry.win,
        entry.tempDirectoryPath,
        collectionUid,
        collectionPath
      );
      assertCurrentMount();
      entry.phase = 'mounted';
    } catch (err) {
      const mountError = err instanceof Error && Object.isExtensible(err)
        ? err
        : new Error(err?.message || String(err), { cause: err });
      entry.cancelled = true;
      entry.phase = 'unmounting';
      try {
        await this.#cleanupEntry(collectionUid, entry);
      } catch (cleanupError) {
        mountError.cleanupFailed = true;
        mountError.cleanupError = cleanupError;
      }
      throw mountError;
    } finally {
      entry.mounting = false;
      finishMount();
      if (loadingStarted) {
        try {
          entry.emit.loading(false);
        } catch (error) {
          console.error(`[mount:${collectionUid}] loading state emit failed:`, error);
        }
      }
    }
    return entry.tempDirectoryPath;
  }

  async unmount(collectionUid) {
    try {
      getWsClient()?.closeForCollection(collectionUid);
    } catch (_) {}

    const entry = this.#mounts.get(collectionUid);
    if (!entry) return false;
    entry.cancelled = true;
    entry.phase = 'unmounting';
    const wasMounting = entry.mounting;
    let cleanupError;
    try {
      await this.#cleanupEntry(collectionUid, entry, true);
    } catch (error) {
      cleanupError = error;
    }
    if (wasMounting) {
      await entry.finished;
    }
    if (cleanupError) throw cleanupError;
    return true;
  }

  async shutdown() {
    const errors = [];
    const unmountResults = await Promise.allSettled(
      Array.from(this.#mounts.keys()).map((uid) => this.unmount(uid))
    );
    errors.push(...unmountResults
      .filter((result) => result.status === 'rejected')
      .map((result) => result.reason));

    try {
      await destroyPool();
    } catch (error) {
      errors.push(error);
    }

    if (this.#index) {
      try {
        await this.#index.close();
        this.#index = null;
      } catch (error) {
        errors.push(error);
      }
    }

    if (errors.length > 0) {
      throw new AggregateError(errors, 'Failed to shut down collection mount manager');
    }
  }

  getCacheSize() {
    try {
      return fs.statSync(this.#getIndex().dbPath).size;
    } catch (err) {
      if (err && err.code === 'ENOENT') return 0;
      throw err;
    }
  }

  clearCache() {
    this.#getIndex().clear();
  }

  clearCollectionIndex(collectionPath) {
    this.#getIndex().clearCollection(path.resolve(collectionPath));
  }

  #cleanupEntry(collectionUid, entry, retry = false) {
    const previousAttempt = entry.cleanupAttempt;
    if (previousAttempt && (!previousAttempt.settled || !previousAttempt.failed || !retry)) {
      return previousAttempt.promise;
    }

    const attempt = {
      failed: false,
      promise: null,
      settled: false
    };
    attempt.promise = (async () => {
      const errors = [];
      if (entry.resources.watcher) {
        try {
          const collectionWatcher = require('../../app/collection-watcher');
          await collectionWatcher.removeWatcher(entry.collectionPath, entry.win, collectionUid);
          entry.resources.watcher = false;
        } catch (error) {
          errors.push(error);
        }
      }
      if (entry.resources.root) {
        try {
          await removeTransientDirectory(entry.tempDirectoryPath);
          entry.resources.root = false;
        } catch (error) {
          errors.push(error);
        }
      }

      if (errors.length > 0) {
        entry.cleanupFailed = true;
        entry.phase = 'cleanup-failed';
        throw errors.length === 1
          ? errors[0]
          : new AggregateError(errors, `Failed to clean up collection mount ${collectionUid}`);
      }

      entry.cleanupFailed = false;
      entry.phase = 'detached';
      if (this.#mounts.get(collectionUid) === entry) {
        this.#mounts.delete(collectionUid);
      }
    })().catch((error) => {
      attempt.failed = true;
      throw error;
    }).finally(() => {
      attempt.settled = true;
    });
    entry.cleanupAttempt = attempt;
    return attempt.promise;
  }

  async #reconcile(entry) {
    const denylist = entry.brunoConfig?.ignore || [];
    const { added, updated, removed } = await this.#getIndex().status(entry.collectionPath, { denylist });

    const toParse = [];
    for (const e of [...added, ...updated]) {
      const cls = defaultClassify(e.relativePath);
      if (!cls) continue;
      toParse.push({ relativePath: e.relativePath, format: cls.format, type: cls.type });
    }

    const parsed = new Map();
    if (toParse.length > 0) {
      const pool = getPool();
      await Promise.allSettled(
        toParse.map(async (e) => {
          try {
            const result = await pool.run(JobType.ParseFile, {
              collectionPath: entry.collectionPath,
              relativePath: e.relativePath,
              format: e.format,
              type: e.type
            });
            parsed.set(e.relativePath, result);
          } catch (err) {
            parsed.set(e.relativePath, {
              relativePath: e.relativePath,
              error: { message: err.message, stack: err.stack }
            });
          }
        })
      );
    }

    this.#getIndex().transaction(() => {
      for (const e of toParse) {
        const result = parsed.get(e.relativePath);
        if (!result) continue;
        if (result.error) {
          entry.state.set(e.relativePath, { data: result.data, error: result.error, raw: result.raw });
          continue;
        }
        entry.state.set(e.relativePath, { data: result.data, raw: result.raw });
        this.#getIndex().stage(entry.collectionPath, {
          op: 'add',
          relativePath: e.relativePath,
          mtime: result.mtime,
          hash: result.hash,
          data: result.data,
          raw: result.raw
        });
      }
      for (const e of removed) {
        entry.state.delete(e.relativePath);
        this.#getIndex().stage(entry.collectionPath, { op: 'remove', relativePath: e.relativePath });
      }
    });
  }

  async #emitTree(collectionUid, entry) {
    const { getRequestUid, getExampleUid } = require('../../cache/requestUids');
    const tree = buildTree(entry.collectionPath, entry.state, {
      uidFor: getRequestUid,
      exampleUidFor: getExampleUid
    });
    await sendTree(collectionUid, entry.collectionPath, tree, entry.emit, () => (
      !entry.cancelled
      && ['mounting', 'mounted'].includes(entry.phase)
      && this.#mounts.get(collectionUid) === entry
    ));
  }

  #getIndex() {
    if (!this.#index) this.#index = new FileIndex({});
    return this.#index;
  }
}

module.exports = { MountManager };
