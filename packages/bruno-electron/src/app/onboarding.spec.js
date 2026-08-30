const mockListeners = new Map();
const mockImportCollection = jest.fn();
const mockFindUniqueFolderName = jest.fn(async () => 'Sample API Collection');
const mockEmitCollectionOpened = jest.fn(async () => {});
const mockPinCollectionRoot = jest.fn(async () => ({ root: true }));
const mockRollbackCollectionWorkspace = jest.fn(async () => {});
const mockGetCollectionSession = jest.fn(() => ({ collectionUid: 'sample-uid', state: 'authorized' }));
const mockUnregisterCollectionSession = jest.fn();
const mockHasLaunchedBefore = jest.fn(() => false);
const mockMarkAsLaunched = jest.fn(async () => {});
const mockSavePreferences = jest.fn(async () => {});
let mockAppPath;
let mockDefaultLocation;
let mockPreferences;

jest.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: jest.fn(() => mockAppPath),
    getVersion: jest.fn(() => '2.0.0')
  },
  ipcMain: {
    on: jest.fn((channel, listener) => mockListeners.set(channel, listener))
  }
}));

jest.mock('../store/preferences', () => ({
  preferencesUtil: {
    hasLaunchedBefore: (...args) => mockHasLaunchedBefore(...args),
    markAsLaunched: (...args) => mockMarkAsLaunched(...args)
  },
  getPreferences: jest.fn(() => mockPreferences),
  savePreferences: (...args) => mockSavePreferences(...args)
}));

jest.mock('./collection-import', () => ({
  importCollection: (...args) => mockImportCollection(...args),
  findUniqueFolderName: (...args) => mockFindUniqueFolderName(...args)
}));

jest.mock('../utils/default-location', () => ({
  resolveDefaultLocation: jest.fn(() => mockDefaultLocation)
}));

jest.mock('./collections', () => ({
  emitCollectionOpened: (...args) => mockEmitCollectionOpened(...args),
  pinCollectionRoot: (...args) => mockPinCollectionRoot(...args),
  rollbackCollectionWorkspace: (...args) => mockRollbackCollectionWorkspace(...args)
}));

jest.mock('../services/collection-session-registry', () => ({
  getCollectionSession: (...args) => mockGetCollectionSession(...args),
  unregisterCollectionSession: (...args) => mockUnregisterCollectionSession(...args)
}));

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const onboardUser = require('./onboarding');

describe('onboarding collection publication', () => {
  let testRoot;
  let mainWindow;
  let previousDisableSampleImport;
  const root = Object.freeze({ logicalPath: '/sample', identity: Object.freeze({ dev: 1n, ino: 2n }) });
  const eventOptions = Object.freeze({
    silent: false,
    workspacePathname: null,
    workspaceUid: 'default',
    switchGeneration: null
  });

  beforeEach(() => {
    jest.clearAllMocks();
    previousDisableSampleImport = process.env.DISABLE_SAMPLE_COLLECTION_IMPORT;
    testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bruno-onboarding-'));
    mockAppPath = testRoot;
    mockDefaultLocation = path.join(testRoot, 'collections');
    fs.mkdirSync(path.join(testRoot, 'resources', 'data'), { recursive: true });
    fs.mkdirSync(mockDefaultLocation);
    fs.writeFileSync(
      path.join(testRoot, 'resources', 'data', 'sample-collection.json'),
      JSON.stringify({ name: 'Bundled Sample', root: {}, items: [], environments: [] })
    );
    mockPreferences = { onboarding: {} };
    mainWindow = { webContents: { send: jest.fn() } };
    mockImportCollection.mockResolvedValue({
      collectionPath: path.join(mockDefaultLocation, 'Sample API Collection'),
      uid: 'sample-uid',
      brunoConfig: { name: 'Sample API Collection', type: 'collection' },
      root,
      eventOptions,
      workspaceRegistration: null
    });
    mockEmitCollectionOpened.mockResolvedValue(undefined);
    mockGetCollectionSession.mockReturnValue({ collectionUid: 'sample-uid', state: 'authorized' });
    delete process.env.DISABLE_SAMPLE_COLLECTION_IMPORT;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (previousDisableSampleImport === undefined) delete process.env.DISABLE_SAMPLE_COLLECTION_IMPORT;
    else process.env.DISABLE_SAMPLE_COLLECTION_IMPORT = previousDisableSampleImport;
    fs.rmSync(testRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  it('retains the imported authorization and emits an explicit default origin', async () => {
    await onboardUser(mainWindow, { getAll: () => [] });

    expect(mockImportCollection).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Sample API Collection' }),
      mockDefaultLocation,
      mainWindow,
      'Sample API Collection',
      undefined,
      { skipOpenEvent: true, workspaceUid: 'default' }
    );

    await mockListeners.get('main:workspaces-ready')(mainWindow);

    expect(mockEmitCollectionOpened).toHaveBeenCalledWith(
      mainWindow,
      path.join(mockDefaultLocation, 'Sample API Collection'),
      'sample-uid',
      { name: 'Sample API Collection', type: 'collection' },
      eventOptions,
      root,
      null
    );
    expect(mockPinCollectionRoot).not.toHaveBeenCalled();
    expect(mockUnregisterCollectionSession).not.toHaveBeenCalled();
  });

  it('unregisters the retained session if the deferred identity assertion fails', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockEmitCollectionOpened.mockRejectedValueOnce(new Error('Collection root changed'));
    await onboardUser(mainWindow, { getAll: () => [] });

    await mockListeners.get('main:workspaces-ready')(mainWindow);

    expect(mockUnregisterCollectionSession).toHaveBeenCalledWith(
      path.join(mockDefaultLocation, 'Sample API Collection'),
      'sample-uid'
    );
    expect(consoleError).toHaveBeenCalledWith(
      'Failed to emit the onboarding sample collection:',
      expect.objectContaining({ message: 'Collection root changed' })
    );
  });
});
