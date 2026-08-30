const mockAppHandlers = {};
const mockApp = {
  commandLine: { appendSwitch: jest.fn() },
  exit: jest.fn(),
  focus: jest.fn(),
  getPath: jest.fn(() => '/tmp'),
  on: jest.fn((event, handler) => {
    mockAppHandlers[event] = handler;
  }),
  quit: jest.fn(),
  releaseSingleInstanceLock: jest.fn(),
  removeAsDefaultProtocolClient: jest.fn(),
  requestSingleInstanceLock: jest.fn(() => true),
  setAsDefaultProtocolClient: jest.fn(),
  setPath: jest.fn()
};
const mockIpcHandlers = new Map();
const mockIpcMain = {
  emit: jest.fn(),
  handle: jest.fn((channel, handler) => mockIpcHandlers.set(channel, handler)),
  on: jest.fn(),
  removeHandler: jest.fn((channel) => mockIpcHandlers.delete(channel))
};
const mockCollectionWatcher = { closeAllWatchers: jest.fn() };
const mockWorkspaceWatcher = { closeAllWatchers: jest.fn() };
const mockApiSpecWatcher = { closeAllWatchers: jest.fn() };
const mockCookiesStore = {
  initializeCookies: jest.fn(),
  saveCookieJar: jest.fn()
};
const mockSystemMonitor = { stop: jest.fn() };
const mockTerminalManager = { cleanup: jest.fn(), killAll: jest.fn() };

jest.mock('electron-is-dev', () => false);
jest.mock('electron', () => ({
  BrowserWindow: jest.fn(),
  Menu: {
    buildFromTemplate: jest.fn(() => ({})),
    setApplicationMenu: jest.fn()
  },
  app: mockApp,
  globalShortcut: { register: jest.fn(), unregisterAll: jest.fn() },
  ipcMain: mockIpcMain,
  nativeTheme: {},
  session: { defaultSession: {} },
  shell: { openExternal: jest.fn() }
}));
jest.mock('electron-util', () => ({ setContentSecurityPolicy: jest.fn() }));
jest.mock('@usebruno/common', () => ({ percentageToZoomLevel: jest.fn((value) => value) }));
jest.mock('./store/shell-env-state', () => ({
  initializeShellEnv: jest.fn(),
  waitForShellEnv: jest.fn(() => Promise.resolve())
}));
jest.mock('./app/menu-template', () => []);
jest.mock('./app/collections', () => ({ openCollection: jest.fn() }));
jest.mock('./ipc/network', () => jest.fn());
jest.mock('./ipc/collection', () => jest.fn());
jest.mock('./ipc/yml-migration', () => ({ registerYmlMigrationIpc: jest.fn() }));
jest.mock('./ipc/filesystem', () => jest.fn());
jest.mock('./ipc/preferences', () => jest.fn());
jest.mock('./ipc/snapshot', () => jest.fn());
jest.mock('./ipc/system-monitor', () => jest.fn());
jest.mock('./ipc/workspace', () => jest.fn());
jest.mock('./ipc/apiSpec', () => jest.fn());
jest.mock('./ipc/git', () => jest.fn());
jest.mock('./ipc/openapi-sync', () => jest.fn());
jest.mock('./ipc/mock-server', () => jest.fn());
jest.mock('./ipc/ai', () => jest.fn());
jest.mock('./ipc/ai/autocomplete', () => jest.fn());
jest.mock('./ipc/mount', () => ({ registerMountIpc: jest.fn(), shutdown: jest.fn() }));
jest.mock('./ipc/sqlite', () => ({ registerSqliteIpc: jest.fn(), shutdown: jest.fn() }));
jest.mock('./app/collection-watcher', () => mockCollectionWatcher);
jest.mock('./app/workspace-watcher', () => jest.fn(() => mockWorkspaceWatcher));
jest.mock('./app/apiSpecsWatcher', () => jest.fn(() => mockApiSpecWatcher));
jest.mock('./utils/window', () => ({
  loadWindowState: jest.fn(),
  saveBounds: jest.fn(),
  saveMaximized: jest.fn()
}));
jest.mock('./store/preferences', () => ({
  preferencesUtil: { getZoomPercentage: jest.fn(() => 100) },
  getPreferences: jest.fn(() => ({})),
  savePreferences: jest.fn()
}));
jest.mock('./store/workspace-environments', () => ({ globalEnvironmentsManager: {} }));
jest.mock('./ipc/notifications', () => jest.fn());
jest.mock('./ipc/global-environments', () => jest.fn());
jest.mock('./ipc/terminal', () => jest.fn(() => mockTerminalManager));
jest.mock('./utils/common', () => ({
  safeParseJSON: jest.fn((value) => value),
  safeStringifyJSON: jest.fn((value) => value)
}));
jest.mock('./utils/cookies', () => ({ getDomainsWithCookies: jest.fn() }));
jest.mock('./store/cookies', () => ({ cookiesStore: mockCookiesStore }));
jest.mock('./app/system-monitor', () => jest.fn(() => mockSystemMonitor));
jest.mock('./utils/arch', () => ({ getIsRunningInRosetta: jest.fn() }));
jest.mock('./utils/deeplink', () => ({
  getAppProtocolUrlFromArgv: jest.fn(),
  handleAppProtocolUrl: jest.fn()
}));
jest.mock('./services/transient-storage', () => ({
  cleanupCurrentSessionTransientStorage: jest.fn(),
  cleanupStaleTransientStorage: jest.fn(),
  stopTransientStorageVerifier: jest.fn()
}));

const {
  createBeforeQuitHandler,
  installForceQuitHandler,
  routeForceQuitMenuThroughApp,
  runOrderlyShutdown
} = require('./index');

const createEvent = () => ({ preventDefault: jest.fn() });

const createOperations = (order, overrides = {}) => {
  const asynchronous = (name) => jest.fn(async () => {
    order.push(name);
  });
  const synchronous = (name) => jest.fn(() => {
    order.push(name);
  });
  return {
    closeWatchers: asynchronous('watchers'),
    shutdownMount: asynchronous('mount'),
    cleanupRoots: asynchronous('roots'),
    stopVerifier: asynchronous('verifier'),
    shutdownSqlite: synchronous('sqlite'),
    disposeWorkspaceConfig: synchronous('workspace-config'),
    releaseSingleInstanceLock: synchronous('release-lock'),
    saveCookies: synchronous('cookies'),
    stopSystemMonitor: synchronous('monitor'),
    killTerminals: synchronous('terminals'),
    ...overrides
  };
};

describe('before-quit shutdown', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('runs orderly cleanup in sequence and exits with code zero', async () => {
    const order = [];
    const operations = createOperations(order);
    const electronApp = { exit: jest.fn() };
    const logError = jest.fn();
    const handler = createBeforeQuitHandler({
      electronApp,
      cleanup: () => runOrderlyShutdown(operations, { timeoutMs: 1000 }),
      logError
    });
    const event = createEvent();

    await handler(event);

    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(order).toEqual([
      'watchers',
      'mount',
      'roots',
      'verifier',
      'sqlite',
      'workspace-config',
      'release-lock',
      'cookies',
      'monitor',
      'terminals'
    ]);
    expect(logError).not.toHaveBeenCalled();
    expect(electronApp.exit).toHaveBeenCalledWith(0);
  });

  it('propagates rejected watcher cleanup, skips dependent roots, and exits with code one', async () => {
    const order = [];
    const closeError = new Error('watcher close failed');
    const operations = createOperations(order, {
      closeWatchers: jest.fn(async () => {
        order.push('watchers');
        throw closeError;
      })
    });
    const electronApp = { exit: jest.fn() };
    const logError = jest.fn();
    const handler = createBeforeQuitHandler({
      electronApp,
      cleanup: () => runOrderlyShutdown(operations, { timeoutMs: 1000 }),
      logError
    });

    await handler(createEvent());

    expect(operations.shutdownMount).not.toHaveBeenCalled();
    expect(operations.cleanupRoots).not.toHaveBeenCalled();
    expect(operations.stopVerifier).not.toHaveBeenCalled();
    expect(logError).toHaveBeenCalledWith('Orderly shutdown failed:', expect.any(AggregateError));
    expect(logError.mock.calls[0][1].errors).toContain(closeError);
    expect(electronApp.exit).toHaveBeenCalledWith(1);
  });

  it('bounds timed-out watcher cleanup, skips dependent cleanup, and exits with code one', async () => {
    jest.useFakeTimers();
    const operations = createOperations([], {
      closeWatchers: jest.fn(() => new Promise(() => {}))
    });
    const electronApp = { exit: jest.fn() };
    const logError = jest.fn();
    const handler = createBeforeQuitHandler({
      electronApp,
      cleanup: () => runOrderlyShutdown(operations, { timeoutMs: 50 }),
      logError
    });

    const shutdown = handler(createEvent());
    await Promise.resolve();
    jest.advanceTimersByTime(50);
    await shutdown;

    expect(operations.shutdownMount).not.toHaveBeenCalled();
    expect(operations.cleanupRoots).not.toHaveBeenCalled();
    expect(operations.stopVerifier).not.toHaveBeenCalled();
    expect(logError.mock.calls[0][1].errors[0]).toMatchObject({ code: 'ERR_SHUTDOWN_TIMEOUT' });
    expect(electronApp.exit).toHaveBeenCalledWith(1);
    jest.useRealTimers();
  });

  it('routes force quit through before-quit cleanup instead of exiting directly', async () => {
    const cleanup = jest.fn(async () => []);
    const event = createEvent();
    const electronApp = {
      exit: jest.fn(),
      quit: jest.fn()
    };
    const beforeQuit = createBeforeQuitHandler({ electronApp, cleanup, logError: jest.fn() });
    electronApp.quit.mockImplementation(() => beforeQuit(event));
    const handlers = new Map([['main:force-quit', jest.fn(() => {
      throw new Error('unsafe handler should be replaced');
    })]]);
    const ipc = {
      handle: jest.fn((channel, handler) => handlers.set(channel, handler)),
      removeHandler: jest.fn((channel) => handlers.delete(channel))
    };

    installForceQuitHandler(ipc, electronApp);
    await handlers.get('main:force-quit')();

    expect(ipc.removeHandler).toHaveBeenCalledWith('main:force-quit');
    expect(electronApp.quit).toHaveBeenCalledTimes(1);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(electronApp.exit).toHaveBeenCalledWith(0);
  });

  it('routes the Force Quit menu action through before-quit cleanup', async () => {
    const cleanup = jest.fn(async () => []);
    const event = createEvent();
    const unsafeClick = jest.fn();
    const electronApp = {
      exit: jest.fn(),
      quit: jest.fn()
    };
    const beforeQuit = createBeforeQuitHandler({ electronApp, cleanup, logError: jest.fn() });
    electronApp.quit.mockImplementation(() => beforeQuit(event));
    const template = [{
      label: 'Collection',
      submenu: [{ label: 'Force Quit', click: unsafeClick }]
    }];

    const safeTemplate = routeForceQuitMenuThroughApp(template, electronApp);
    await safeTemplate[0].submenu[0].click();

    expect(unsafeClick).not.toHaveBeenCalled();
    expect(electronApp.quit).toHaveBeenCalledTimes(1);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(electronApp.exit).toHaveBeenCalledWith(0);
  });
});
