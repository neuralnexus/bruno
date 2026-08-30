const mockHandle = jest.fn();
const mockSend = jest.fn();
const mockWindow = {
  isDestroyed: jest.fn(() => false),
  webContents: { send: (...args) => mockSend(...args) }
};
const mockBackendToken = Object.freeze(Object.create(null));
const mockManagerMount = jest.fn();
const mockManagerUnmount = jest.fn();
const mockManagerShutdown = jest.fn();
const mockManagerGetCacheSize = jest.fn();
const mockManagerClearCache = jest.fn();
const mockManagerClearCollectionIndex = jest.fn();
const mockManagerInstance = {
  backendToken: mockBackendToken,
  mount: (...args) => mockManagerMount(...args),
  unmount: (...args) => mockManagerUnmount(...args),
  shutdown: (...args) => mockManagerShutdown(...args),
  getCacheSize: (...args) => mockManagerGetCacheSize(...args),
  clearCache: (...args) => mockManagerClearCache(...args),
  clearCollectionIndex: (...args) => mockManagerClearCollectionIndex(...args)
};

jest.mock('electron', () => ({
  ipcMain: { handle: (...args) => mockHandle(...args) },
  BrowserWindow: { fromWebContents: jest.fn(() => mockWindow) }
}));

jest.mock('../services/mount', () => ({
  MountManager: jest.fn().mockImplementation(() => mockManagerInstance)
}));

const mockBeginCollectionMount = jest.fn();
const mockCompleteCollectionMount = jest.fn();
const mockFailCollectionMount = jest.fn();
const mockWaitForCollectionOperations = jest.fn();
jest.mock('../services/collection-session-registry', () => ({
  beginCollectionMount: (...args) => mockBeginCollectionMount(...args),
  completeCollectionMount: (...args) => mockCompleteCollectionMount(...args),
  failCollectionMount: (...args) => mockFailCollectionMount(...args),
  waitForCollectionOperations: (...args) => mockWaitForCollectionOperations(...args)
}));

const mockRemoveWatcher = jest.fn();
jest.mock('../app/collection-watcher', () => ({
  removeWatcher: (...args) => mockRemoveWatcher(...args)
}));

const { registerMountIpc, unmount, shutdown, clearCollectionIndex } = require('./mount');

const collection = {
  collectionUid: 'col-1',
  collectionPathname: '/collections/one',
  brunoConfig: { name: 'One' },
  workspacePathname: '/workspaces/main'
};

const getMountHandler = () => {
  registerMountIpc();
  const registration = mockHandle.mock.calls.find(([channel]) => channel === 'renderer:mount-collection-v2');
  return registration[1];
};

describe('mount IPC lifecycle', () => {
  beforeEach(() => {
    mockHandle.mockReset();
    mockSend.mockReset();
    mockWindow.isDestroyed.mockReset().mockReturnValue(false);
    mockManagerMount.mockReset().mockResolvedValue('/tmp/transient-root');
    mockManagerUnmount.mockReset().mockResolvedValue(true);
    mockManagerShutdown.mockReset().mockResolvedValue(undefined);
    mockManagerGetCacheSize.mockReset().mockReturnValue(10);
    mockManagerClearCache.mockReset();
    mockManagerClearCollectionIndex.mockReset();
    mockBeginCollectionMount.mockReset().mockReturnValue(Object.freeze({
      reload: false,
      backendSwitch: false
    }));
    mockCompleteCollectionMount.mockReset();
    mockFailCollectionMount.mockReset();
    mockWaitForCollectionOperations.mockReset().mockResolvedValue(undefined);
    mockRemoveWatcher.mockReset().mockResolvedValue(undefined);
  });

  it('binds v2 mounts to the manager backend capability', async () => {
    const handler = getMountHandler();

    await expect(handler({ sender: {} }, collection)).resolves.toBe('/tmp/transient-root');

    expect(mockBeginCollectionMount).toHaveBeenCalledWith(
      collection.collectionPathname,
      collection.collectionUid,
      mockBackendToken
    );
    expect(mockManagerMount).toHaveBeenCalledWith(expect.objectContaining({
      collectionPath: collection.collectionPathname,
      collectionUid: collection.collectionUid,
      workspacePathname: collection.workspacePathname,
      reload: false
    }));
    expect(mockWaitForCollectionOperations).toHaveBeenCalledWith(
      mockBeginCollectionMount.mock.results[0].value
    );
    expect(mockCompleteCollectionMount).toHaveBeenCalledWith(
      mockBeginCollectionMount.mock.results[0].value
    );
    expect(mockFailCollectionMount).not.toHaveBeenCalled();
  });

  it('honors same-backend reload without cleaning or replacing resources', async () => {
    const mountToken = Object.freeze({ reload: true, backendSwitch: false });
    mockBeginCollectionMount.mockReturnValue(mountToken);
    mockManagerMount.mockResolvedValue('/tmp/existing-root');
    const handler = getMountHandler();

    await expect(handler({ sender: {} }, collection)).resolves.toBe('/tmp/existing-root');

    expect(mockManagerMount).toHaveBeenCalledWith(expect.objectContaining({ reload: true }));
    expect(mockWaitForCollectionOperations).not.toHaveBeenCalled();
    expect(mockRemoveWatcher).not.toHaveBeenCalled();
    expect(mockManagerUnmount).not.toHaveBeenCalled();
    expect(mockCompleteCollectionMount).toHaveBeenCalledWith(mountToken);
  });

  it('cleans the prior backend before allocating resources for a backend switch', async () => {
    mockBeginCollectionMount.mockReturnValue(Object.freeze({ reload: false, backendSwitch: true }));
    const handler = getMountHandler();

    await handler({ sender: {} }, collection);

    expect(mockRemoveWatcher).toHaveBeenCalledWith(
      collection.collectionPathname,
      mockWindow,
      collection.collectionUid
    );
    expect(mockRemoveWatcher.mock.invocationCallOrder[0])
      .toBeLessThan(mockManagerMount.mock.invocationCallOrder[0]);
    expect(mockWaitForCollectionOperations.mock.invocationCallOrder[0])
      .toBeLessThan(mockRemoveWatcher.mock.invocationCallOrder[0]);
  });

  it('does not touch either backend when a mount generation is superseded while draining', async () => {
    const mountToken = Object.freeze({ reload: false, backendSwitch: true });
    mockBeginCollectionMount.mockReturnValue(mountToken);
    mockWaitForCollectionOperations.mockRejectedValue(new Error('mount superseded'));
    const handler = getMountHandler();

    await expect(handler({ sender: {} }, collection)).rejects.toThrow('mount superseded');

    expect(mockRemoveWatcher).not.toHaveBeenCalled();
    expect(mockManagerMount).not.toHaveBeenCalled();
    expect(mockFailCollectionMount).toHaveBeenCalledWith(mountToken, false);
  });

  it('marks a failed prior-backend cleanup as retryable and does not mount v2', async () => {
    const mountToken = Object.freeze({ reload: false, backendSwitch: true });
    mockBeginCollectionMount.mockReturnValue(mountToken);
    mockRemoveWatcher.mockRejectedValue(new Error('legacy watcher locked'));
    const handler = getMountHandler();

    await expect(handler({ sender: {} }, collection)).rejects.toThrow('legacy watcher locked');

    expect(mockManagerMount).not.toHaveBeenCalled();
    expect(mockFailCollectionMount).toHaveBeenCalledWith(mountToken, true);
  });

  it('marks missing reload resources as retryable without creating cleanup work in IPC', async () => {
    const mountToken = Object.freeze({ reload: true, backendSwitch: false });
    const error = new Error('Mounted collection resources are unavailable');
    error.backendResourcesUnavailable = true;
    mockBeginCollectionMount.mockReturnValue(mountToken);
    mockManagerMount.mockRejectedValue(error);
    const handler = getMountHandler();

    await expect(handler({ sender: {} }, collection)).rejects.toThrow('unavailable');

    expect(mockManagerUnmount).not.toHaveBeenCalled();
    expect(mockFailCollectionMount).toHaveBeenCalledWith(mountToken, true);
  });

  it('preserves manager cleanup-failure status from setup fault injection', async () => {
    const mountToken = Object.freeze({ reload: false, backendSwitch: false });
    const error = new Error('temp watcher setup failed');
    error.cleanupFailed = true;
    mockBeginCollectionMount.mockReturnValue(mountToken);
    mockManagerMount.mockRejectedValue(error);
    const handler = getMountHandler();

    await expect(handler({ sender: {} }, collection)).rejects.toThrow('temp watcher setup failed');

    expect(mockFailCollectionMount).toHaveBeenCalledWith(mountToken, true);
  });

  it('rolls back manager resources if registry completion fails', async () => {
    const mountToken = Object.freeze({ reload: false, backendSwitch: false });
    mockBeginCollectionMount.mockReturnValue(mountToken);
    mockCompleteCollectionMount.mockImplementation(() => {
      throw new Error('mount superseded');
    });
    const handler = getMountHandler();

    await expect(handler({ sender: {} }, collection)).rejects.toThrow('mount superseded');

    expect(mockManagerUnmount).toHaveBeenCalledWith(collection.collectionUid);
    expect(mockFailCollectionMount).toHaveBeenCalledWith(mountToken, false);
  });

  it('does not tear down shared backend resources when a reload token is superseded', async () => {
    const mountToken = Object.freeze({ reload: true, backendSwitch: false });
    mockBeginCollectionMount.mockReturnValue(mountToken);
    mockCompleteCollectionMount.mockImplementation(() => {
      throw new Error('reload superseded');
    });
    const handler = getMountHandler();

    await expect(handler({ sender: {} }, collection)).rejects.toThrow('reload superseded');

    expect(mockManagerUnmount).not.toHaveBeenCalled();
    expect(mockFailCollectionMount).toHaveBeenCalledWith(mountToken, false);
  });

  it('keeps rollback resources retryable when registry completion and cleanup both fail', async () => {
    const mountToken = Object.freeze({ reload: false, backendSwitch: false });
    mockBeginCollectionMount.mockReturnValue(mountToken);
    mockCompleteCollectionMount.mockImplementation(() => {
      throw new Error('mount superseded');
    });
    mockManagerUnmount.mockRejectedValue(new Error('root locked'));
    const handler = getMountHandler();

    await expect(handler({ sender: {} }, collection)).rejects.toThrow('mount superseded');

    expect(mockFailCollectionMount).toHaveBeenCalledWith(mountToken, true);
  });

  it('keeps the existing module-level integration wrappers intact', async () => {
    await unmount('col-1');
    await shutdown();
    clearCollectionIndex('/collections/one');

    expect(mockManagerUnmount).toHaveBeenCalledWith('col-1');
    expect(mockManagerShutdown).toHaveBeenCalledTimes(1);
    expect(mockManagerClearCollectionIndex).toHaveBeenCalledWith('/collections/one');
  });
});
