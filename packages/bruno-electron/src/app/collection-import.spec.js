const mockEmit = jest.fn();
const mockSnapshotSave = jest.fn(async () => true);
const mockRecoverInterruptedYmlMigration = jest.fn(async () => ({ recovered: false }));
const mockStringifyCollection = jest.fn(async () => 'meta {\n  name: Imported\n}\n');
const mockStringifyRequest = jest.fn(async () => 'meta {\n  name: Request\n  type: http\n}\n');
const mockStringifyEnvironment = jest.fn(async () => 'vars {\n  TOKEN: value\n}\n');
const mockStringifyFolder = jest.fn(async () => 'meta {\n  name: Folder\n}\n');
let mockUserDataPath;

jest.mock('electron', () => ({
  app: {
    getPath: jest.fn(() => mockUserDataPath)
  },
  dialog: {},
  ipcMain: {
    emit: (...args) => mockEmit(...args)
  }
}));

jest.mock('../services/snapshot', () => ({
  saveSnapshot: (...args) => mockSnapshotSave(...args)
}));

jest.mock('../services/yml-migration-transaction', () => ({
  recoverInterruptedYmlMigration: (...args) => mockRecoverInterruptedYmlMigration(...args)
}));

jest.mock('../utils/workspace-config', () => ({
  getWorkspaceUid: jest.fn(() => 'workspace-uid')
}));

jest.mock('@usebruno/filestore', () => {
  const actual = jest.requireActual('@usebruno/filestore');
  return {
    ...actual,
    stringifyCollection: (...args) => mockStringifyCollection(...args),
    stringifyRequestViaWorker: (...args) => mockStringifyRequest(...args),
    stringifyEnvironment: (...args) => mockStringifyEnvironment(...args),
    stringifyFolder: (...args) => mockStringifyFolder(...args)
  };
});

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { generateCollectionUid } = require('../utils/common');
const {
  getCollectionSession,
  resetCollectionSessions
} = require('../services/collection-session-registry');
const { resetProcessEnvStore } = require('../store/process-env');
const { importCollection } = require('./collection-import');

describe('durable collection import', () => {
  let testRoot;
  let collectionLocation;
  let win;

  const importedCollection = () => ({
    name: 'Imported',
    root: { meta: { name: 'Imported' } },
    items: [{ type: 'http-request', name: 'Request' }],
    environments: [{ name: 'Local', variables: [] }]
  });

  beforeEach(() => {
    resetCollectionSessions();
    resetProcessEnvStore();
    jest.clearAllMocks();
    mockSnapshotSave.mockResolvedValue(true);
    mockRecoverInterruptedYmlMigration.mockResolvedValue({ recovered: false });
    mockStringifyCollection.mockResolvedValue('meta {\n  name: Imported\n}\n');
    mockStringifyRequest.mockResolvedValue('meta {\n  name: Request\n  type: http\n}\n');
    mockStringifyEnvironment.mockResolvedValue('vars {\n  TOKEN: value\n}\n');
    mockStringifyFolder.mockResolvedValue('meta {\n  name: Folder\n}\n');
    testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bruno-durable-import-'));
    collectionLocation = path.join(testRoot, 'collections');
    fs.mkdirSync(collectionLocation);
    mockUserDataPath = testRoot;
    win = { webContents: { send: jest.fn() } };
  });

  afterEach(() => {
    jest.restoreAllMocks();
    resetCollectionSessions();
    resetProcessEnvStore();
    fs.rmSync(testRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  it('fsyncs the complete tree before recovery, authorization, and both open events', async () => {
    const collectionPath = path.join(collectionLocation, 'Imported');
    const uid = generateCollectionUid(collectionPath);
    const syncedPaths = new Set();
    const actualOpen = fs.promises.open.bind(fs.promises);
    jest.spyOn(fs.promises, 'open').mockImplementation(async (pathname, ...args) => {
      const handle = await actualOpen(pathname, ...args);
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        syncedPaths.add(path.normalize(String(pathname)));
        expect(getCollectionSession(uid)).toBeNull();
        return sync();
      };
      return handle;
    });
    mockRecoverInterruptedYmlMigration.mockImplementationOnce(async () => {
      const realCollectionPath = fs.realpathSync(collectionPath);
      for (const relativePath of ['opencollection.yml', 'Request.yml', path.join('environments', 'Local.yml')]) {
        expect(syncedPaths).toContain(path.join(realCollectionPath, relativePath));
      }
      expect(getCollectionSession(uid)).toBeNull();
      return { recovered: false };
    });
    win.webContents.send.mockImplementation((channel) => {
      if (channel !== 'main:collection-opened') return;
      expect(getCollectionSession(uid)).toEqual({ collectionUid: uid, state: 'authorized' });
      expect(fs.existsSync(path.join(collectionPath, 'Request.yml'))).toBe(true);
      expect(fs.existsSync(path.join(collectionPath, 'environments', 'Local.yml'))).toBe(true);
    });

    const result = await importCollection(importedCollection(), collectionLocation, win);

    const eventOptions = {
      silent: false,
      workspacePathname: null,
      workspaceUid: null,
      switchGeneration: null
    };
    expect(result.collectionPath).toBe(collectionPath);
    expect(win.webContents.send).toHaveBeenCalledWith(
      'main:collection-opened',
      collectionPath,
      uid,
      expect.objectContaining({ filesCount: 3 }),
      eventOptions
    );
    expect(mockEmit).toHaveBeenCalledWith(
      'main:collection-opened',
      win,
      collectionPath,
      uid,
      expect.any(Object),
      eventOptions
    );
  });

  it('removes the incomplete root when a later serializer fails', async () => {
    const collectionPath = path.join(collectionLocation, 'Imported');
    const uid = generateCollectionUid(collectionPath);
    mockStringifyRequest.mockRejectedValueOnce(new Error('request serialization failed'));

    await expect(importCollection(importedCollection(), collectionLocation, win))
      .rejects.toThrow('request serialization failed');

    expect(fs.existsSync(collectionPath)).toBe(false);
    expect(getCollectionSession(uid)).toBeNull();
    expect(win.webContents.send).not.toHaveBeenCalledWith('main:collection-opened', expect.anything());
    expect(mockEmit).not.toHaveBeenCalled();
  });

  it('unregisters and rolls back when renderer publication fails after authorization', async () => {
    const collectionPath = path.join(collectionLocation, 'Imported');
    const uid = generateCollectionUid(collectionPath);
    win.webContents.send.mockImplementation((channel) => {
      if (channel === 'main:collection-opened') throw new Error('renderer unavailable');
    });

    await expect(importCollection(importedCollection(), collectionLocation, win))
      .rejects.toThrow('renderer unavailable');

    expect(getCollectionSession(uid)).toBeNull();
    expect(fs.existsSync(collectionPath)).toBe(false);
    expect(mockEmit).not.toHaveBeenCalled();
  });

  it('rolls back without authorization when interrupted migration recovery fails', async () => {
    const collectionPath = path.join(collectionLocation, 'Imported');
    const uid = generateCollectionUid(collectionPath);
    mockRecoverInterruptedYmlMigration.mockRejectedValueOnce(new Error('migration recovery required'));

    await expect(importCollection(importedCollection(), collectionLocation, win))
      .rejects.toThrow('migration recovery required');

    expect(getCollectionSession(uid)).toBeNull();
    expect(fs.existsSync(collectionPath)).toBe(false);
    expect(win.webContents.send).not.toHaveBeenCalledWith('main:collection-opened', expect.anything());
  });
});
