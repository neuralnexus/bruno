jest.mock('electron', () => ({
  app: { getPath: jest.fn(() => require('node:os').tmpdir()) }
}));

const mockFileIndexStatus = jest.fn(async () => ({ added: [], updated: [], removed: [] }));
const mockFileIndexEntries = jest.fn(() => new Map());
const mockAddWatcher = jest.fn();
const mockAddTempDirectoryWatcher = jest.fn();
const mockRemoveWatcher = jest.fn();
const mockCreateTransientDirectory = jest.fn();
const mockRemoveTransientDirectory = jest.fn();
const mockTransientDirectories = [];
const mockCollectionDirectories = [];

jest.mock('./file-index', () => ({
  FileIndex: jest.fn().mockImplementation(() => ({
    entries: (...args) => mockFileIndexEntries(...args),
    status: (...args) => mockFileIndexStatus(...args),
    stage: jest.fn(),
    transaction: (fn) => fn(),
    clear: jest.fn(),
    clearCollection: jest.fn(),
    close: jest.fn()
  }))
}));
jest.mock('../pool', () => ({
  JobType: {},
  getPool: jest.fn(),
  destroyPool: jest.fn(async () => {})
}));

const mockCloseForCollection = jest.fn();
jest.mock('../../ipc/network/ws-event-handlers', () => ({
  getWsClient: () => ({ closeForCollection: mockCloseForCollection })
}));

jest.mock('../../app/collection-watcher', () => ({
  addWatcher: (...args) => mockAddWatcher(...args),
  addTempDirectoryWatcher: (...args) => mockAddTempDirectoryWatcher(...args),
  removeWatcher: (...args) => mockRemoveWatcher(...args)
}));

jest.mock('../transient-storage', () => ({
  createTransientDirectory: (...args) => mockCreateTransientDirectory(...args),
  removeTransientDirectory: (...args) => mockRemoveTransientDirectory(...args)
}));

jest.mock('../../cache/requestUids', () => ({
  getRequestUid: (collectionPath, relativePath) => `${collectionPath}:${relativePath}`,
  getExampleUid: (requestPath, index) => `${requestPath}:example:${index}`
}));

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { destroyPool } = require('../pool');
const { FileIndex } = require('./file-index');
const { MountManager } = require('./manager');

const createCollectionPath = (prefix = 'bruno-mount-') => {
  const collectionPath = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  mockCollectionDirectories.push(collectionPath);
  return collectionPath;
};

const createMountArgs = (collectionPath, overrides = {}) => ({
  win: {},
  collectionPath,
  collectionUid: 'col-1',
  brunoConfig: {},
  emit: { tree: jest.fn(), loading: jest.fn(), config: jest.fn() },
  ...overrides
});

const mountCollection = async (manager, overrides = {}) => {
  const collectionPath = overrides.collectionPath || createCollectionPath();
  const args = createMountArgs(collectionPath, overrides);
  const tempDirectoryPath = await manager.mount(args);
  return { ...args, tempDirectoryPath };
};

describe('MountManager lifecycle', () => {
  beforeEach(() => {
    mockCloseForCollection.mockReset();
    mockRemoveWatcher.mockReset().mockResolvedValue(undefined);
    mockFileIndexStatus.mockReset().mockResolvedValue({ added: [], updated: [], removed: [] });
    mockFileIndexEntries.mockReset().mockReturnValue(new Map());
    mockAddWatcher.mockReset();
    mockAddTempDirectoryWatcher.mockReset().mockResolvedValue(undefined);
    destroyPool.mockReset().mockResolvedValue(undefined);
    mockCreateTransientDirectory.mockReset().mockImplementation((prefix) => {
      const pathname = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
      mockTransientDirectories.push(pathname);
      return pathname;
    });
    mockRemoveTransientDirectory.mockReset().mockImplementation((pathname) => fs.promises.rm(pathname, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 50
    }));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    for (const pathname of mockTransientDirectories.splice(0)) {
      fs.rmSync(pathname, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
    for (const pathname of mockCollectionDirectories.splice(0)) {
      fs.rmSync(pathname, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  });

  it('exposes a stable opaque backend capability per manager', () => {
    const first = new MountManager();
    const second = new MountManager();

    expect(Object.isFrozen(first.backendToken)).toBe(true);
    expect(first.backendToken).toBe(first.backendToken);
    expect(first.backendToken).not.toBe(second.backendToken);
    expect(Object.keys(first.backendToken)).toEqual([]);
  });

  it('closes websocket connections even when the collection was never v2-mounted', async () => {
    const manager = new MountManager();

    await expect(manager.unmount('col-1')).resolves.toBe(false);

    expect(mockCloseForCollection).toHaveBeenCalledWith('col-1');
    expect(mockRemoveWatcher).not.toHaveBeenCalled();
  });

  it('cleans the watcher and root when unmounting a mounted collection', async () => {
    const manager = new MountManager();
    const { collectionPath, tempDirectoryPath, win } = await mountCollection(manager);

    await expect(manager.unmount('col-1')).resolves.toBe(true);

    expect(mockCloseForCollection).toHaveBeenCalledWith('col-1');
    expect(mockRemoveWatcher).toHaveBeenCalledWith(collectionPath, win, 'col-1');
    expect(mockRemoveTransientDirectory).toHaveBeenCalledWith(tempDirectoryPath);
    await expect(manager.unmount('col-1')).resolves.toBe(false);
  });

  it('still removes resources if closeForCollection throws', async () => {
    mockCloseForCollection.mockImplementation(() => {
      throw new Error('ws down');
    });
    const manager = new MountManager();
    const { collectionPath, tempDirectoryPath, win } = await mountCollection(manager);

    await expect(manager.unmount('col-1')).resolves.toBe(true);

    expect(mockRemoveWatcher).toHaveBeenCalledWith(collectionPath, win, 'col-1');
    expect(mockRemoveTransientDirectory).toHaveBeenCalledWith(tempDirectoryPath);
  });

  it('waits for watcher cleanup before unmount resolves', async () => {
    let finishCleanup;
    mockRemoveWatcher.mockReturnValue(new Promise((resolve) => {
      finishCleanup = resolve;
    }));
    const manager = new MountManager();
    await mountCollection(manager);
    let unmounted = false;

    const unmountPromise = manager.unmount('col-1').then(() => {
      unmounted = true;
    });
    await Promise.resolve();

    expect(unmounted).toBe(false);
    expect(mockRemoveTransientDirectory).not.toHaveBeenCalled();
    finishCleanup();
    await unmountPromise;
    expect(unmounted).toBe(true);
  });

  it('does not install watchers after an in-flight mount is unmounted', async () => {
    let finishStatus;
    mockFileIndexStatus.mockReturnValueOnce(new Promise((resolve) => {
      finishStatus = resolve;
    }));
    const manager = new MountManager();
    const collectionPath = createCollectionPath('bruno-mount-cancel-');
    const mountPromise = manager.mount(createMountArgs(collectionPath));
    await Promise.resolve();

    const unmountPromise = manager.unmount('col-1');
    finishStatus({ added: [], updated: [], removed: [] });

    await expect(mountPromise).rejects.toThrow('cancelled');
    await expect(unmountPromise).resolves.toBe(true);
    expect(mockAddWatcher).not.toHaveBeenCalled();
    expect(mockRemoveTransientDirectory).toHaveBeenCalledTimes(1);
  });

  it('reuses the existing root only for an explicit reload', async () => {
    const manager = new MountManager();
    const mounted = await mountCollection(manager);
    const reloadEmit = { tree: jest.fn(), loading: jest.fn(), config: jest.fn() };

    const reloadedPath = await manager.mount(createMountArgs(mounted.collectionPath, {
      reload: true,
      emit: reloadEmit,
      win: { reloaded: true }
    }));

    expect(reloadedPath).toBe(mounted.tempDirectoryPath);
    expect(mockCreateTransientDirectory).toHaveBeenCalledTimes(1);
    expect(mockAddWatcher).toHaveBeenCalledTimes(1);
    expect(mockAddTempDirectoryWatcher).toHaveBeenCalledTimes(1);
    expect(reloadEmit.tree).toHaveBeenCalledTimes(1);
  });

  it('does not create a root when reload resources are unavailable', async () => {
    const manager = new MountManager();
    const collectionPath = createCollectionPath();

    await expect(manager.mount(createMountArgs(collectionPath, { reload: true })))
      .rejects.toMatchObject({
        message: 'Mounted collection resources are unavailable',
        backendResourcesUnavailable: true
      });
    expect(mockCreateTransientDirectory).not.toHaveBeenCalled();
  });

  it('rejects an implicit duplicate allocation instead of creating another root', async () => {
    const manager = new MountManager();
    const mounted = await mountCollection(manager);

    await expect(manager.mount(createMountArgs(mounted.collectionPath))).rejects.toThrow('reload must be explicit');
    expect(mockCreateTransientDirectory).toHaveBeenCalledTimes(1);
  });

  it('rejects a reload through a different logical path', async () => {
    const manager = new MountManager();
    await mountCollection(manager);
    const otherPath = createCollectionPath('bruno-mount-other-');

    await expect(manager.mount(createMountArgs(otherPath, { reload: true }))).rejects.toThrow('does not match');
    expect(mockCreateTransientDirectory).toHaveBeenCalledTimes(1);
  });

  it('cleans a root when metadata creation fails', async () => {
    const actualWriteFileSync = fs.writeFileSync;
    jest.spyOn(fs, 'writeFileSync').mockImplementation((filename, ...args) => {
      if (path.basename(filename) === 'metadata.json') throw new Error('metadata write failed');
      return actualWriteFileSync(filename, ...args);
    });
    const manager = new MountManager();
    const collectionPath = createCollectionPath();

    await expect(manager.mount(createMountArgs(collectionPath))).rejects.toThrow('metadata write failed');

    expect(mockCreateTransientDirectory).toHaveBeenCalledTimes(1);
    expect(mockRemoveTransientDirectory).toHaveBeenCalledTimes(1);
    expect(mockRemoveWatcher).not.toHaveBeenCalled();
    await expect(manager.unmount('col-1')).resolves.toBe(false);
  });

  it('retains a metadata-failure root when cleanup fails and retries it later', async () => {
    jest.spyOn(fs, 'writeFileSync').mockImplementation(() => {
      throw new Error('metadata write failed');
    });
    mockRemoveTransientDirectory.mockRejectedValueOnce(new Error('root locked'));
    const manager = new MountManager();
    const collectionPath = createCollectionPath();

    await expect(manager.mount(createMountArgs(collectionPath))).rejects.toMatchObject({
      message: 'metadata write failed',
      cleanupFailed: true
    });
    await expect(manager.mount(createMountArgs(collectionPath))).rejects.toThrow('cleanup');
    await expect(manager.unmount('col-1')).resolves.toBe(true);

    expect(mockRemoveWatcher).not.toHaveBeenCalled();
    expect(mockRemoveTransientDirectory).toHaveBeenCalledTimes(2);
  });

  it('does not retain an entry when root allocation itself fails', async () => {
    mockCreateTransientDirectory.mockImplementationOnce(() => {
      throw new Error('allocation failed');
    });
    const manager = new MountManager();
    const collectionPath = createCollectionPath();

    await expect(manager.mount(createMountArgs(collectionPath))).rejects.toThrow('allocation failed');
    await expect(manager.unmount('col-1')).resolves.toBe(false);
    await expect(manager.mount(createMountArgs(collectionPath))).resolves.toEqual(expect.any(String));
  });

  it('cleans partially installed watcher resources after synchronous setup failure', async () => {
    mockAddWatcher.mockImplementationOnce(() => {
      throw new Error('watcher setup failed');
    });
    const manager = new MountManager();
    const collectionPath = createCollectionPath();

    await expect(manager.mount(createMountArgs(collectionPath))).rejects.toThrow('watcher setup failed');

    expect(mockRemoveWatcher).toHaveBeenCalledTimes(1);
    expect(mockRemoveTransientDirectory).toHaveBeenCalledTimes(1);
    await expect(manager.unmount('col-1')).resolves.toBe(false);
  });

  it('keeps every failed mount resource retryable after setup fault injection', async () => {
    mockAddTempDirectoryWatcher.mockRejectedValueOnce(new Error('temp watcher failed'));
    mockRemoveWatcher
      .mockRejectedValueOnce(new Error('watcher locked'))
      .mockResolvedValue(undefined);
    mockRemoveTransientDirectory.mockRejectedValueOnce(new Error('root locked'));
    const manager = new MountManager();
    const collectionPath = createCollectionPath();

    await expect(manager.mount(createMountArgs(collectionPath))).rejects.toMatchObject({
      message: 'temp watcher failed',
      cleanupFailed: true
    });
    await expect(manager.mount(createMountArgs(collectionPath))).rejects.toThrow('cleanup');
    await expect(manager.unmount('col-1')).resolves.toBe(true);

    expect(mockRemoveWatcher).toHaveBeenCalledTimes(2);
    expect(mockRemoveTransientDirectory).toHaveBeenCalledTimes(2);
    await expect(manager.unmount('col-1')).resolves.toBe(false);
  });

  it('retries only root cleanup after watcher cleanup already succeeded', async () => {
    const manager = new MountManager();
    await mountCollection(manager);
    mockRemoveTransientDirectory.mockRejectedValueOnce(new Error('root locked'));

    await expect(manager.unmount('col-1')).rejects.toThrow('root locked');
    await expect(manager.mount(createMountArgs(mockCollectionDirectories[0]))).rejects.toThrow('cleanup');
    await expect(manager.unmount('col-1')).resolves.toBe(true);

    expect(mockRemoveWatcher).toHaveBeenCalledTimes(1);
    expect(mockRemoveTransientDirectory).toHaveBeenCalledTimes(2);
  });

  it('retries only watcher cleanup after root cleanup already succeeded', async () => {
    const manager = new MountManager();
    await mountCollection(manager);
    mockRemoveWatcher
      .mockRejectedValueOnce(new Error('watcher locked'))
      .mockResolvedValue(undefined);

    await expect(manager.unmount('col-1')).rejects.toThrow('watcher locked');
    await expect(manager.unmount('col-1')).resolves.toBe(true);

    expect(mockRemoveWatcher).toHaveBeenCalledTimes(2);
    expect(mockRemoveTransientDirectory).toHaveBeenCalledTimes(1);
  });

  it('aggregates shutdown unmount and pool failures and leaves failed mounts retryable', async () => {
    const manager = new MountManager();
    await mountCollection(manager, { collectionUid: 'col-1' });
    await mountCollection(manager, { collectionUid: 'col-2' });
    const index = FileIndex.mock.results.at(-1).value;
    mockRemoveWatcher.mockRejectedValue(new Error('watcher shutdown failed'));
    destroyPool.mockRejectedValueOnce(new Error('pool shutdown failed'));

    let shutdownError;
    try {
      await manager.shutdown();
    } catch (error) {
      shutdownError = error;
    }

    expect(shutdownError).toBeInstanceOf(AggregateError);
    expect(shutdownError.errors).toHaveLength(3);
    expect(mockRemoveWatcher).toHaveBeenCalledTimes(2);
    expect(mockRemoveTransientDirectory).toHaveBeenCalledTimes(2);
    expect(destroyPool).toHaveBeenCalledTimes(1);
    expect(index.close).toHaveBeenCalledTimes(1);

    mockRemoveWatcher.mockResolvedValue(undefined);
    await expect(manager.shutdown()).resolves.toBeUndefined();

    expect(mockRemoveWatcher).toHaveBeenCalledTimes(4);
    expect(mockRemoveTransientDirectory).toHaveBeenCalledTimes(2);
    expect(destroyPool).toHaveBeenCalledTimes(2);
    expect(index.close).toHaveBeenCalledTimes(1);
  });
});
