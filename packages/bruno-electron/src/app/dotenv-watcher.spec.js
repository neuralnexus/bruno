jest.mock('chokidar', () => {
  const { EventEmitter } = require('node:events');
  const watchers = [];
  return {
    watch: jest.fn(() => {
      const watcher = new EventEmitter();
      watcher.close = jest.fn().mockResolvedValue(undefined);
      watchers.push(watcher);
      return watcher;
    }),
    __watchers: watchers
  };
});
jest.mock('@usebruno/filestore', () => ({
  parseDotEnv: jest.fn(() => ({ TOKEN: 'secret' }))
}));
jest.mock('../store/process-env', () => ({
  setDotEnvVars: jest.fn(),
  clearDotEnvVars: jest.fn(),
  setWorkspaceDotEnvVars: jest.fn(),
  clearWorkspaceDotEnvVars: jest.fn()
}));

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const chokidar = require('chokidar');
const {
  setDotEnvVars,
  clearDotEnvVars,
  clearWorkspaceDotEnvVars
} = require('../store/process-env');
const { DotEnvWatcher } = require('./dotenv-watcher');

describe('DotEnvWatcher lifecycle', () => {
  const directories = [];

  const createDirectory = (prefix) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    directories.push(directory);
    return directory;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    chokidar.__watchers.length = 0;
  });

  afterEach(() => {
    while (directories.length > 0) {
      fs.rmSync(directories.pop(), { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  it('stops accepting queued events before closing and suppresses stale commits and sends', async () => {
    const manager = new DotEnvWatcher();
    const collectionPath = createDirectory('bruno-dotenv-watcher-');
    const dotenvPath = path.join(collectionPath, '.env');
    fs.writeFileSync(dotenvPath, 'TOKEN=secret');
    const win = {
      isDestroyed: jest.fn(() => false),
      webContents: { send: jest.fn() }
    };

    manager.addCollectionWatcher(win, collectionPath, 'collection-uid');
    const rawWatcher = chokidar.__watchers[0];
    rawWatcher.emit('add', dotenvPath);

    await manager.removeCollectionWatcher(collectionPath, 'collection-uid');

    expect(setDotEnvVars).not.toHaveBeenCalled();
    expect(win.webContents.send).not.toHaveBeenCalled();
    expect(clearDotEnvVars).toHaveBeenCalledWith('collection-uid');
    expect(rawWatcher.close).toHaveBeenCalledTimes(1);
  });

  it('retains a failed collection handle and clears variables only after a successful retry', async () => {
    const manager = new DotEnvWatcher();
    const collectionPath = createDirectory('bruno-dotenv-watcher-');
    const dotenvPath = path.join(collectionPath, '.env');
    fs.writeFileSync(dotenvPath, 'TOKEN=secret');
    const win = {
      isDestroyed: jest.fn(() => false),
      webContents: { send: jest.fn() }
    };

    manager.addCollectionWatcher(win, collectionPath, 'collection-uid');
    const rawWatcher = chokidar.__watchers[0];
    rawWatcher.close
      .mockRejectedValueOnce(new Error('close failed'))
      .mockResolvedValue(undefined);

    await expect(manager.removeCollectionWatcher(collectionPath, 'collection-uid'))
      .rejects.toThrow('Failed to close collection dotenv watchers');

    expect(manager.hasCollectionWatcher(collectionPath)).toBe(true);
    expect(clearDotEnvVars).not.toHaveBeenCalled();
    rawWatcher.emit('add', dotenvPath);
    await Promise.resolve();
    expect(setDotEnvVars).not.toHaveBeenCalled();
    expect(win.webContents.send).not.toHaveBeenCalled();

    await manager.removeCollectionWatcher(collectionPath, 'collection-uid');

    expect(rawWatcher.close).toHaveBeenCalledTimes(2);
    expect(manager.hasCollectionWatcher(collectionPath)).toBe(false);
    expect(clearDotEnvVars).toHaveBeenCalledWith('collection-uid');
  });

  it('aggregates closeAll failures, retains both handles, and retries them', async () => {
    const manager = new DotEnvWatcher();
    const collectionPath = createDirectory('bruno-dotenv-collection-');
    const workspacePath = createDirectory('bruno-dotenv-workspace-');
    const win = {
      isDestroyed: jest.fn(() => false),
      webContents: { send: jest.fn() }
    };

    manager.addCollectionWatcher(win, collectionPath, 'collection-uid');
    manager.addWorkspaceWatcher(win, workspacePath, 'workspace-uid');
    const [collectionWatcher, workspaceWatcher] = chokidar.__watchers;
    collectionWatcher.close
      .mockRejectedValueOnce(new Error('collection close failed'))
      .mockResolvedValue(undefined);
    workspaceWatcher.close
      .mockRejectedValueOnce(new Error('workspace close failed'))
      .mockResolvedValue(undefined);

    await expect(manager.closeAll()).rejects.toThrow('Failed to close all dotenv watchers');

    expect(manager.hasCollectionWatcher(collectionPath)).toBe(true);
    expect(manager.hasWorkspaceWatcher(workspacePath)).toBe(true);
    expect(clearDotEnvVars).not.toHaveBeenCalled();
    expect(clearWorkspaceDotEnvVars).not.toHaveBeenCalled();

    await manager.closeAll();

    expect(collectionWatcher.close).toHaveBeenCalledTimes(2);
    expect(workspaceWatcher.close).toHaveBeenCalledTimes(2);
    expect(manager.hasCollectionWatcher(collectionPath)).toBe(false);
    expect(manager.hasWorkspaceWatcher(workspacePath)).toBe(false);
    expect(clearDotEnvVars).toHaveBeenCalledWith('collection-uid');
    expect(clearWorkspaceDotEnvVars).toHaveBeenCalledWith(workspacePath);
  });
});
