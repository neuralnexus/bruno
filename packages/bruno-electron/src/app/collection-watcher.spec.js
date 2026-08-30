jest.mock('chokidar', () => {
  const { EventEmitter } = require('node:events');
  const watchers = [];
  return {
    watch: jest.fn(() => {
      const watcher = new EventEmitter();
      watcher.close = jest.fn().mockResolvedValue(undefined);
      watcher.add = jest.fn();
      watcher.unwatch = jest.fn();
      watchers.push(watcher);
      return watcher;
    }),
    __watchers: watchers
  };
});
jest.mock('@usebruno/filestore', () => {
  const actual = jest.requireActual('@usebruno/filestore');
  return {
    ...actual,
    parseEnvironment: jest.fn(actual.parseEnvironment)
  };
});
jest.mock('./dotenv-watcher', () => ({
  addCollectionWatcher: jest.fn(),
  removeCollectionWatcher: jest.fn(),
  closeAll: jest.fn()
}));
jest.mock('../services/transient-storage', () => ({
  removeTransientDirectory: jest.fn((pathname) => require('node:fs').promises.rm(pathname, {
    recursive: true,
    force: true,
    maxRetries: 3,
    retryDelay: 50
  }))
}));

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const chokidar = require('chokidar');
const { parseEnvironment } = require('@usebruno/filestore');
const dotEnvWatcher = require('./dotenv-watcher');
const { removeTransientDirectory } = require('../services/transient-storage');
const { CollectionWatcher } = require('./collection-watcher');

describe('CollectionWatcher lifecycle', () => {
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

  it('drains an in-flight handler and suppresses stale renderer and cache commits', async () => {
    const manager = new CollectionWatcher();
    const collectionPath = createDirectory('bruno-collection-watcher-');
    const environmentDirectory = path.join(collectionPath, 'environments');
    const environmentPath = path.join(environmentDirectory, 'local.bru');
    fs.mkdirSync(environmentDirectory);
    fs.writeFileSync(path.join(collectionPath, 'bruno.json'), '{}');
    fs.writeFileSync(environmentPath, 'vars {}');

    let resolveParse;
    let signalParseStarted;
    const parseStarted = new Promise((resolve) => {
      signalParseStarted = resolve;
    });
    parseEnvironment.mockImplementationOnce(() => {
      signalParseStarted();
      return new Promise((resolve) => {
        resolveParse = resolve;
      });
    });
    const fileIndex = {
      stageParsed: jest.fn(),
      unstagePath: jest.fn(),
      unstageSubtree: jest.fn()
    };
    const win = { webContents: { send: jest.fn() } };

    manager.addWatcher(win, collectionPath, 'collection-uid', {}, false, false, { fileIndex });
    const rawWatcher = chokidar.__watchers[0];
    win.webContents.send.mockClear();
    rawWatcher.emit('add', environmentPath);
    await parseStarted;

    const cleanup = manager.removeWatcher(collectionPath, win, 'collection-uid');
    const settled = jest.fn();
    cleanup.then(settled, settled);
    await Promise.resolve();

    expect(rawWatcher.close).toHaveBeenCalledTimes(1);
    expect(settled).not.toHaveBeenCalled();

    resolveParse({ variables: [] });
    await cleanup;

    expect(fileIndex.stageParsed).not.toHaveBeenCalled();
    expect(win.webContents.send).not.toHaveBeenCalled();
  });

  it('retains failed handles and transient storage until every watcher closes, then retries', async () => {
    const watcher = new CollectionWatcher();
    const collectionPath = createDirectory('bruno-collection-watcher-');
    const tempDirectoryPath = createDirectory('bruno-transient-watcher-');
    const collectionClose = jest.fn()
      .mockRejectedValueOnce(new Error('collection close failed'))
      .mockResolvedValue(undefined);
    const transientClose = jest.fn().mockResolvedValue(undefined);
    watcher.watchers[collectionPath] = { close: collectionClose };
    watcher.watchers[tempDirectoryPath] = { close: transientClose };
    watcher.tempDirectoryMap[collectionPath] = tempDirectoryPath;

    await expect(watcher.removeWatcher(collectionPath, null, 'collection-uid'))
      .rejects.toThrow('Failed to close watchers');

    expect(collectionClose).toHaveBeenCalledTimes(1);
    expect(transientClose).toHaveBeenCalledTimes(1);
    expect(removeTransientDirectory).not.toHaveBeenCalled();
    expect(fs.existsSync(tempDirectoryPath)).toBe(true);
    expect(watcher.watchers[collectionPath]).toBeDefined();
    expect(watcher.watchers[tempDirectoryPath]).toBeUndefined();
    expect(watcher.tempDirectoryMap[collectionPath]).toBe(tempDirectoryPath);

    await watcher.removeWatcher(collectionPath, null, 'collection-uid');

    expect(collectionClose).toHaveBeenCalledTimes(2);
    expect(transientClose).toHaveBeenCalledTimes(1);
    expect(removeTransientDirectory).toHaveBeenCalledWith(tempDirectoryPath);
    expect(fs.existsSync(tempDirectoryPath)).toBe(false);
    expect(watcher.tempDirectoryMap[collectionPath]).toBeUndefined();
  });

  it('aggregates independent close failures and retries each failed handle', async () => {
    const watcher = new CollectionWatcher();
    const collectionPath = createDirectory('bruno-collection-watcher-');
    const tempDirectoryPath = createDirectory('bruno-transient-watcher-');
    const collectionClose = jest.fn()
      .mockRejectedValueOnce(new Error('collection close failed'))
      .mockResolvedValue(undefined);
    const transientClose = jest.fn()
      .mockRejectedValueOnce(new Error('transient close failed'))
      .mockResolvedValue(undefined);
    watcher.watchers[collectionPath] = { close: collectionClose };
    watcher.watchers[tempDirectoryPath] = { close: transientClose };
    watcher.tempDirectoryMap[collectionPath] = tempDirectoryPath;
    dotEnvWatcher.removeCollectionWatcher
      .mockRejectedValueOnce(new Error('dotenv close failed'))
      .mockResolvedValue(undefined);

    let cleanupError;
    try {
      await watcher.removeWatcher(collectionPath, null, 'collection-uid');
    } catch (error) {
      cleanupError = error;
    }

    expect(cleanupError).toBeInstanceOf(AggregateError);
    expect(cleanupError.errors).toHaveLength(3);
    expect(collectionClose).toHaveBeenCalledTimes(1);
    expect(transientClose).toHaveBeenCalledTimes(1);
    expect(removeTransientDirectory).not.toHaveBeenCalled();

    await watcher.removeWatcher(collectionPath, null, 'collection-uid');

    expect(collectionClose).toHaveBeenCalledTimes(2);
    expect(transientClose).toHaveBeenCalledTimes(2);
    expect(dotEnvWatcher.removeCollectionWatcher).toHaveBeenCalledTimes(2);
    expect(removeTransientDirectory).toHaveBeenCalledTimes(1);
  });

  it('retains the transient mapping and retries root removal without reclosing handles', async () => {
    const watcher = new CollectionWatcher();
    const collectionPath = createDirectory('bruno-collection-watcher-');
    const tempDirectoryPath = createDirectory('bruno-transient-watcher-');
    const collectionClose = jest.fn().mockResolvedValue(undefined);
    const transientClose = jest.fn().mockResolvedValue(undefined);
    watcher.watchers[collectionPath] = { close: collectionClose };
    watcher.watchers[tempDirectoryPath] = { close: transientClose };
    watcher.tempDirectoryMap[collectionPath] = tempDirectoryPath;
    removeTransientDirectory.mockRejectedValueOnce(new Error('root removal failed'));

    await expect(watcher.removeWatcher(collectionPath, null, 'collection-uid'))
      .rejects.toThrow('root removal failed');

    expect(watcher.tempDirectoryMap[collectionPath]).toBe(tempDirectoryPath);
    expect(collectionClose).toHaveBeenCalledTimes(1);
    expect(transientClose).toHaveBeenCalledTimes(1);

    await watcher.removeWatcher(collectionPath, null, 'collection-uid');

    expect(collectionClose).toHaveBeenCalledTimes(1);
    expect(transientClose).toHaveBeenCalledTimes(1);
    expect(removeTransientDirectory).toHaveBeenCalledTimes(2);
    expect(watcher.tempDirectoryMap[collectionPath]).toBeUndefined();
  });

  it('shares one teardown between concurrent callers', async () => {
    const watcher = new CollectionWatcher();
    const collectionPath = path.join(os.tmpdir(), 'collection-concurrent');
    let finishClose;
    const close = jest.fn().mockReturnValue(new Promise((resolve) => {
      finishClose = resolve;
    }));
    watcher.watchers[collectionPath] = { close };

    const firstCleanup = watcher.removeWatcher(collectionPath, null, 'collection-uid');
    const secondCleanup = watcher.removeWatcher(collectionPath, null, 'collection-uid');

    expect(secondCleanup).toBe(firstCleanup);
    expect(close).toHaveBeenCalledTimes(1);
    finishClose();
    await Promise.all([firstCleanup, secondCleanup]);
  });

  it('makes closeAll reject while a failed handle remains and removes roots only after retry', async () => {
    const watcher = new CollectionWatcher();
    const collectionPath = createDirectory('bruno-collection-watcher-');
    const tempDirectoryPath = createDirectory('bruno-transient-watcher-');
    const collectionClose = jest.fn()
      .mockRejectedValueOnce(new Error('close failed'))
      .mockResolvedValue(undefined);
    const transientClose = jest.fn().mockResolvedValue(undefined);
    watcher.watchers[collectionPath] = { close: collectionClose };
    watcher.watchers[tempDirectoryPath] = { close: transientClose };
    watcher.tempDirectoryMap[collectionPath] = tempDirectoryPath;

    await expect(watcher.closeAllWatchers()).rejects.toThrow('Failed to close all collection watchers');

    expect(watcher.getAllWatcherPaths()).toContain(collectionPath);
    expect(watcher.getAllWatcherPaths()).not.toContain(tempDirectoryPath);
    expect(removeTransientDirectory).not.toHaveBeenCalled();
    expect(fs.existsSync(tempDirectoryPath)).toBe(true);

    await watcher.closeAllWatchers();

    expect(collectionClose).toHaveBeenCalledTimes(2);
    expect(transientClose).toHaveBeenCalledTimes(1);
    expect(removeTransientDirectory).toHaveBeenCalledWith(tempDirectoryPath);
    expect(watcher.getAllWatcherPaths()).toEqual([]);
  });

  it('propagates dotenv closeAll failures and keeps transient roots for a later retry', async () => {
    const watcher = new CollectionWatcher();
    const collectionPath = createDirectory('bruno-collection-watcher-');
    const tempDirectoryPath = createDirectory('bruno-transient-watcher-');
    const collectionClose = jest.fn().mockResolvedValue(undefined);
    const transientClose = jest.fn().mockResolvedValue(undefined);
    watcher.watchers[collectionPath] = { close: collectionClose };
    watcher.watchers[tempDirectoryPath] = { close: transientClose };
    watcher.tempDirectoryMap[collectionPath] = tempDirectoryPath;
    dotEnvWatcher.closeAll
      .mockRejectedValueOnce(new Error('dotenv closeAll failed'))
      .mockResolvedValue(undefined);

    await expect(watcher.closeAllWatchers()).rejects.toThrow('Failed to close all collection watchers');

    expect(collectionClose).toHaveBeenCalledTimes(1);
    expect(transientClose).toHaveBeenCalledTimes(1);
    expect(removeTransientDirectory).not.toHaveBeenCalled();
    expect(watcher.tempDirectoryMap[collectionPath]).toBe(tempDirectoryPath);

    await watcher.closeAllWatchers();

    expect(collectionClose).toHaveBeenCalledTimes(1);
    expect(transientClose).toHaveBeenCalledTimes(1);
    expect(dotEnvWatcher.closeAll).toHaveBeenCalledTimes(2);
    expect(removeTransientDirectory).toHaveBeenCalledWith(tempDirectoryPath);
  });
});
