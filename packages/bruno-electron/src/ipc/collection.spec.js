const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const yaml = require('js-yaml');
const AdmZip = require('adm-zip');
const crc32 = require('buffer-crc32');

const mockHandlers = new Map();
const mockHandle = jest.fn((channel, handler) => mockHandlers.set(channel, handler));
const mockOn = jest.fn();
const mockEmit = jest.fn();
const mockSend = jest.fn();
const mockParseRequestViaWorker = jest.fn();
let mockUserDataPath = os.tmpdir();
const mockRemoveTransientDirectory = jest.fn();

jest.mock('electron', () => ({
  app: {
    getPath: jest.fn(() => mockUserDataPath),
    getVersion: jest.fn(() => '2.0.0')
  },
  dialog: {
    showOpenDialog: jest.fn(),
    showSaveDialog: jest.fn()
  },
  ipcMain: {
    emit: (...args) => mockEmit(...args),
    handle: (...args) => mockHandle(...args),
    on: (...args) => mockOn(...args)
  },
  safeStorage: {
    decryptString: jest.fn(),
    encryptString: jest.fn(),
    isEncryptionAvailable: jest.fn(() => false)
  },
  shell: { showItemInFolder: jest.fn() }
}));

jest.mock('@usebruno/filestore', () => {
  const actual = jest.requireActual('@usebruno/filestore');
  return {
    ...actual,
    parseRequestViaWorker: (...args) => mockParseRequestViaWorker(...args),
    stringifyRequestViaWorker: async (...args) => actual.stringifyRequest(...args)
  };
});

jest.mock('../store/cookies', () => ({ cookiesStore: {} }));
jest.mock('../store/env-secrets', () => class MockEnvironmentSecretsStore {
  storeEnvSecrets() {}
  renameEnvironment() {}
  deleteEnvironment() {}
});
jest.mock('../store/collection-security', () => class MockCollectionSecurityStore {
  setSecurityConfigForCollection() {}
  getSecurityConfigForCollection() { return {}; }
});
jest.mock('../store/last-opened-collections', () => class MockLastOpenedCollections {
  add() {}
  remove() {}
});
jest.mock('../services/snapshot', () => ({
  saveSnapshot: jest.fn(async () => true),
  update: jest.fn(async () => true)
}));

const mockRecoverInterruptedYmlMigration = jest.fn(async () => ({ recovered: false }));
jest.mock('../services/yml-migration-transaction', () => ({
  recoverInterruptedYmlMigration: (...args) => mockRecoverInterruptedYmlMigration(...args)
}));

const mockMountManagerUnmount = jest.fn(async () => false);
jest.mock('./mount', () => ({
  unmount: (...args) => mockMountManagerUnmount(...args)
}));

const mockWatcherPaths = new Set();
const mockTempDirectoryMap = {};
const mockAddWatcher = jest.fn((window, collectionPath) => mockWatcherPaths.add(collectionPath));
const mockRemoveWatcher = jest.fn(async (collectionPath) => {
  mockWatcherPaths.delete(collectionPath);
  delete mockTempDirectoryMap[collectionPath];
  return true;
});
const mockWatcher = {
  addTempDirectoryWatcher: jest.fn(async () => true),
  addWatcher: (...args) => mockAddWatcher(...args),
  hasWatcher: (collectionPath) => mockWatcherPaths.has(collectionPath),
  removeWatcher: (...args) => mockRemoveWatcher(...args),
  tempDirectoryMap: mockTempDirectoryMap,
  unlinkItemPathInWatcher: jest.fn()
};
jest.mock('../app/collection-watcher', () => ({
  addTempDirectoryWatcher: (...args) => mockWatcher.addTempDirectoryWatcher(...args),
  addWatcher: (...args) => mockWatcher.addWatcher(...args),
  getAllWatcherPaths: () => [...mockWatcherPaths],
  hasWatcher: (...args) => mockWatcher.hasWatcher(...args),
  removeWatcher: (...args) => mockWatcher.removeWatcher(...args),
  tempDirectoryMap: mockTempDirectoryMap,
  unlinkItemPathInWatcher: (...args) => mockWatcher.unlinkItemPathInWatcher(...args)
}));

let mockLastTransientPath = null;
jest.mock('../services/transient-storage', () => {
  const nodeFs = require('node:fs');
  const nodePath = require('node:path');
  return {
    createTransientDirectory: (prefix) => {
      const base = nodePath.join(mockUserDataPath, 'tmp', 'transient');
      nodeFs.mkdirSync(base, { recursive: true });
      mockLastTransientPath = nodeFs.mkdtempSync(nodePath.join(base, prefix));
      return mockLastTransientPath;
    },
    getTransientDirectoryBase: () => nodePath.join(mockUserDataPath, 'tmp', 'transient'),
    removeTransientDirectory: (...args) => mockRemoveTransientDirectory(...args)
  };
});

jest.mock('../ipc/network/ws-event-handlers', () => ({ getWsClient: () => null }));
jest.mock('../utils/constants', () => ({
  REQUEST_TYPES: ['http-request', 'graphql-request', 'grpc-request', 'ws-request']
}));
jest.mock('../store/default-workspace', () => ({
  defaultWorkspaceManager: {
    getDefaultWorkspacePath: jest.fn(() => null),
    getDefaultWorkspaceUid: jest.fn(() => 'default')
  }
}));

const registerCollectionsIpc = require('./collection');
const {
  acquireCollectionOperation,
  authorizeCollectionSession,
  beginCollectionMount,
  beginCollectionTeardown,
  completeCollectionMount,
  completeCollectionTeardown,
  getCollectionSession,
  reassertCollectionOperation,
  releaseCollectionOperation,
  resetCollectionSessions
} = require('../services/collection-session-registry');
const {
  getCollectionWorkspaces,
  registerCollectionWorkspace,
  resetProcessEnvStore,
  selectCollectionWorkspace,
  unregisterCollectionWorkspace
} = require('../store/process-env');
const { generateCollectionUid } = require('../utils/common');
const { getWorkspaceUid, readWorkspaceConfig } = require('../utils/workspace-config');
const { WorkspaceConfigCoordinator } = require('../services/workspace-config-coordinator');
const { parseRequest, stringifyCollection, stringifyRequest } = require('@usebruno/filestore');
const { DEFAULT_HTTP_ITEM_SETTINGS } = require('@usebruno/common');

const REQUEST_BRU = `meta {
  name: ping
  type: http
  seq: 1
}

get {
  url: http://localhost:3000/ping
}
`;

const UPDATED_REQUEST_BRU = REQUEST_BRU.replace('name: ping', 'name: pong');
const mainWindow = {
  destroy: jest.fn(),
  webContents: { send: (...args) => mockSend(...args) }
};
const legacyBackend = Object.freeze({});

const getHandler = (channel) => {
  const handler = mockHandlers.get(channel);
  if (!handler) throw new Error(`Handler was not registered: ${channel}`);
  return handler;
};

const writeCollection = (collectionPath) => {
  fs.mkdirSync(collectionPath, { recursive: true });
  fs.writeFileSync(path.join(collectionPath, 'bruno.json'), JSON.stringify({
    version: '1',
    name: 'Collection',
    type: 'collection'
  }));
  fs.writeFileSync(path.join(collectionPath, 'ping.bru'), REQUEST_BRU);
};

const addUnicodePathExtra = (zip, rawName, unicodeName) => {
  const entry = zip.getEntry(rawName);
  const unicodeNameBuffer = Buffer.from(unicodeName, 'utf8');
  const data = Buffer.alloc(5 + unicodeNameBuffer.length);
  data[0] = 1;
  data.writeUInt32LE(crc32.unsigned(entry.rawEntryName), 1);
  unicodeNameBuffer.copy(data, 5);
  const field = Buffer.alloc(4 + data.length);
  field.writeUInt16LE(0x7075, 0);
  field.writeUInt16LE(data.length, 2);
  data.copy(field, 4);
  entry.extra = Buffer.concat([entry.extra, field]);
};

const writeZipCollection = (zipFilePath, name = 'ZIP Collection') => {
  const zip = new AdmZip();
  zip.addFile('bruno.json', Buffer.from(JSON.stringify({ name, type: 'collection', version: '1' })));
  zip.addFile('ping.bru', Buffer.from(REQUEST_BRU));
  zip.writeZip(zipFilePath);
};

const mountCollection = (collectionPath) => {
  const collectionUid = generateCollectionUid(collectionPath);
  authorizeCollectionSession(collectionPath, collectionUid);
  const mount = beginCollectionMount(collectionPath, collectionUid, legacyBackend);
  completeCollectionMount(mount);
  mockWatcherPaths.add(collectionPath);
  return collectionUid;
};

const mountLegacyCollection = async (collectionPath) => {
  const collectionUid = generateCollectionUid(collectionPath);
  authorizeCollectionSession(collectionPath, collectionUid);
  await getHandler('renderer:mount-collection')(null, {
    brunoConfig: {},
    collectionPathname: collectionPath,
    collectionUid
  });
  return collectionUid;
};

const getMountGeneration = async (collectionPath, collectionUid) => {
  const operation = acquireCollectionOperation(collectionPath, collectionUid);
  try {
    return reassertCollectionOperation(operation).generation;
  } finally {
    await releaseCollectionOperation(operation);
  }
};

const writeWorkspace = (workspacePath, collections) => {
  fs.mkdirSync(workspacePath, { recursive: true });
  fs.writeFileSync(path.join(workspacePath, 'workspace.yml'), yaml.dump({
    opencollection: '1.0.0',
    info: { name: 'Workspace', type: 'workspace' },
    collections,
    specs: [],
    docs: ''
  }));
};

const chooseZipImport = async (
  zipFilePath,
  collectionLocation,
  workspaceContext = { workspaceUid: 'default', switchGeneration: 1 }
) => {
  const { dialog } = require('electron');
  dialog.showOpenDialog
    .mockResolvedValueOnce({ canceled: false, filePaths: [zipFilePath] })
    .mockResolvedValueOnce({ canceled: false, filePaths: [collectionLocation] });
  return getHandler('renderer:is-bruno-collection-zip')(null, workspaceContext);
};

const inspectZipFromChooser = async (
  zipFilePath,
  workspaceContext = { workspaceUid: 'default', switchGeneration: 1 }
) => {
  require('electron').dialog.showOpenDialog
    .mockResolvedValueOnce({ canceled: false, filePaths: [zipFilePath] });
  return getHandler('renderer:is-bruno-collection-zip')(null, workspaceContext);
};

const importChosenZip = async (
  zipFilePath,
  collectionLocation,
  workspaceContext = { workspaceUid: 'default', switchGeneration: 1 }
) => {
  const preflight = await chooseZipImport(zipFilePath, collectionLocation, workspaceContext);
  if (!preflight.isBrunoZip || !preflight.importGrant) throw new Error('ZIP preflight did not issue a grant');
  return getHandler('renderer:import-collection-zip')(
    null,
    preflight.zipFilePath,
    preflight.collectionLocation,
    { ...workspaceContext, importGrant: preflight.importGrant }
  );
};

const createTransientItem = (type, format, index) => {
  const name = `${type} bootstrap`;
  const item = {
    uid: `${'b'.repeat(20)}${index}`,
    type,
    name,
    filename: `${type}.${format}`,
    seq: index + 1,
    tags: []
  };
  if (type === 'app') {
    return { ...item, settings: {}, app: { code: '' } };
  }

  item.examples = [];
  item.request = {
    url: type === 'ws-request'
      ? 'ws://example.invalid'
      : type === 'grpc-request'
        ? 'grpc://example.invalid'
        : 'https://example.invalid',
    headers: [],
    auth: { mode: 'inherit' },
    vars: { req: [], res: [] },
    script: { req: null, res: null },
    assertions: [],
    tests: null,
    docs: null
  };

  if (type === 'grpc-request') {
    item.request.method = '';
    item.request.methodType = '';
    item.request.protoPath = null;
    item.request.body = { mode: 'grpc', grpc: [{ name: 'message 1', content: '{}' }] };
    item.settings = {};
  } else if (type === 'ws-request') {
    item.request.body = { mode: 'ws', ws: [{ name: 'message 1', type: 'json', content: '' }] };
    item.settings = { timeout: 0, keepAliveInterval: 0 };
  } else {
    item.request.method = type === 'graphql-request' ? 'POST' : 'GET';
    item.request.params = [];
    item.request.body = type === 'graphql-request'
      ? { mode: 'graphql', graphql: { query: '', variables: '' } }
      : {
          mode: 'none',
          json: null,
          text: null,
          xml: null,
          sparql: null,
          multipartForm: [],
          formUrlEncoded: [],
          file: []
        };
    item.settings = JSON.parse(JSON.stringify(DEFAULT_HTTP_ITEM_SETTINGS));
  }
  return item;
};

describe('collection IPC lifecycle and data safety', () => {
  let root;
  let collectionPath;
  let requestPath;
  let workspaceConfigCoordinator;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bruno-collection-ipc-'));
    mockUserDataPath = path.join(root, 'user-data');
    collectionPath = path.join(root, 'collection');
    requestPath = path.join(collectionPath, 'ping.bru');
    writeCollection(collectionPath);

    resetCollectionSessions();
    resetProcessEnvStore();
    mockHandlers.clear();
    mockWatcherPaths.clear();
    for (const key of Object.keys(mockTempDirectoryMap)) delete mockTempDirectoryMap[key];
    mockHandle.mockClear();
    mockOn.mockClear();
    mockEmit.mockClear();
    require('electron').dialog.showOpenDialog.mockReset();
    require('electron').dialog.showSaveDialog.mockReset();
    mockSend.mockReset();
    mockAddWatcher.mockReset().mockImplementation((window, pathname) => mockWatcherPaths.add(pathname));
    mockRemoveWatcher.mockReset().mockImplementation(async (pathname) => {
      mockWatcherPaths.delete(pathname);
      delete mockTempDirectoryMap[pathname];
      return true;
    });
    mockMountManagerUnmount.mockReset().mockResolvedValue(false);
    mockRecoverInterruptedYmlMigration.mockReset().mockResolvedValue({ recovered: false });
    mockParseRequestViaWorker.mockReset().mockImplementation((...args) => parseRequest(...args));
    mockRemoveTransientDirectory.mockReset().mockImplementation(
      async (transientPath) => fs.promises.rm(transientPath, { recursive: true })
    );
    mockLastTransientPath = null;
    workspaceConfigCoordinator = new WorkspaceConfigCoordinator();
    registerCollectionsIpc(mainWindow, mockWatcher, workspaceConfigCoordinator);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    workspaceConfigCoordinator.close();
    resetCollectionSessions();
    resetProcessEnvStore();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
  });

  test('restores the original request when the final sync fails', async () => {
    mountCollection(collectionPath);
    const realOpen = fs.promises.open.bind(fs.promises);
    let injected = false;
    jest.spyOn(fs.promises, 'open').mockImplementation(async (pathname, flags, mode) => {
      const handle = await realOpen(pathname, flags, mode);
      if (path.resolve(pathname) !== path.resolve(requestPath) || (flags & fs.constants.O_RDWR) !== fs.constants.O_RDWR) {
        return handle;
      }
      return {
        close: handle.close.bind(handle),
        read: handle.read.bind(handle),
        readFile: handle.readFile.bind(handle),
        stat: handle.stat.bind(handle),
        truncate: handle.truncate.bind(handle),
        write: handle.write.bind(handle),
        sync: async () => {
          if (!injected) {
            injected = true;
            throw new Error('injected sync failure');
          }
          return handle.sync();
        }
      };
    });

    await expect(getHandler('renderer:save-file')(null, requestPath, UPDATED_REQUEST_BRU))
      .rejects.toThrow('injected sync failure');
    expect(fs.readFileSync(requestPath, 'utf8')).toBe(REQUEST_BRU);
  });

  test('parses and validates File Mode content before opening the target for writing', async () => {
    mountCollection(collectionPath);
    const realOpen = fs.promises.open.bind(fs.promises);
    const writableOpens = [];
    jest.spyOn(fs.promises, 'open').mockImplementation(async (pathname, flags, mode) => {
      if ((flags & fs.constants.O_RDWR) === fs.constants.O_RDWR) writableOpens.push(pathname);
      return realOpen(pathname, flags, mode);
    });

    await expect(getHandler('renderer:save-file')(null, requestPath, 'not a Bruno request'))
      .rejects.toThrow('not a valid Bruno item');
    expect(writableOpens).toEqual([]);
    expect(fs.readFileSync(requestPath, 'utf8')).toBe(REQUEST_BRU);
  });

  test('rolls back earlier files when a multi-request save fails', async () => {
    mountCollection(collectionPath);
    const secondPath = path.join(collectionPath, 'second.bru');
    const secondContent = REQUEST_BRU.replace('name: ping', 'name: second').replace('seq: 1', 'seq: 2');
    fs.writeFileSync(secondPath, secondContent);
    const realOpen = fs.promises.open.bind(fs.promises);
    let injected = false;
    jest.spyOn(fs.promises, 'open').mockImplementation(async (pathname, flags, mode) => {
      const handle = await realOpen(pathname, flags, mode);
      if (path.resolve(pathname) !== path.resolve(secondPath) || (flags & fs.constants.O_RDWR) !== fs.constants.O_RDWR) {
        return handle;
      }
      return {
        close: handle.close.bind(handle),
        read: handle.read.bind(handle),
        readFile: handle.readFile.bind(handle),
        stat: handle.stat.bind(handle),
        truncate: handle.truncate.bind(handle),
        write: handle.write.bind(handle),
        sync: async () => {
          if (!injected) {
            injected = true;
            throw new Error('injected second save failure');
          }
          return handle.sync();
        }
      };
    });

    await expect(getHandler('renderer:save-multiple-requests')(null, [
      { pathname: requestPath, item: parseRequest(UPDATED_REQUEST_BRU, { format: 'bru' }), format: 'bru' },
      {
        pathname: secondPath,
        item: parseRequest(secondContent.replace('name: second', 'name: changed'), { format: 'bru' }),
        format: 'bru'
      }
    ])).rejects.toThrow('injected second save failure');
    expect(fs.readFileSync(requestPath, 'utf8')).toBe(REQUEST_BRU);
    expect(fs.readFileSync(secondPath, 'utf8')).toBe(secondContent);
  });

  test('drains an in-flight write before watcher teardown starts', async () => {
    const collectionUid = await mountLegacyCollection(collectionPath);
    const generation = await getMountGeneration(collectionPath, collectionUid);
    const realOpen = fs.promises.open.bind(fs.promises);
    let releaseWrite;
    let signalWriteStarted;
    const writeStarted = new Promise((resolve) => { signalWriteStarted = resolve; });
    const writeGate = new Promise((resolve) => { releaseWrite = resolve; });
    let blocked = false;
    jest.spyOn(fs.promises, 'open').mockImplementation(async (pathname, flags, mode) => {
      const handle = await realOpen(pathname, flags, mode);
      if (path.resolve(pathname) !== path.resolve(requestPath) || (flags & fs.constants.O_RDWR) !== fs.constants.O_RDWR) {
        return handle;
      }
      return {
        close: handle.close.bind(handle),
        read: handle.read.bind(handle),
        readFile: handle.readFile.bind(handle),
        stat: handle.stat.bind(handle),
        sync: handle.sync.bind(handle),
        truncate: handle.truncate.bind(handle),
        write: async (...args) => {
          if (!blocked) {
            blocked = true;
            signalWriteStarted();
            await writeGate;
          }
          return handle.write(...args);
        }
      };
    });

    const save = getHandler('renderer:save-file')(null, requestPath, UPDATED_REQUEST_BRU);
    await writeStarted;
    const abort = getHandler('renderer:abort-collection-mount')(null, {
      backend: 'v1',
      collectionUid,
      collectionPathname: collectionPath,
      generation
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockRemoveWatcher).not.toHaveBeenCalled();
    await expect(getHandler('renderer:save-file')(null, requestPath, UPDATED_REQUEST_BRU))
      .rejects.toThrow('teardown is already in progress');

    releaseWrite();
    await expect(save).resolves.toBeUndefined();
    await expect(abort).resolves.toBeUndefined();
    expect(mockRemoveWatcher).toHaveBeenCalledWith(collectionPath, mainWindow, collectionUid);
    expect(getCollectionSession(collectionUid)).toEqual({ collectionUid, state: 'authorized' });
  });

  test('moves teardown to a recoverable state when renderer invalidation fails', async () => {
    const collectionUid = await mountLegacyCollection(collectionPath);
    const generation = await getMountGeneration(collectionPath, collectionUid);
    mockSend.mockImplementation((channel) => {
      if (channel === 'main:collection-mount-invalidated') {
        throw new Error('injected invalidation failure');
      }
    });

    await expect(getHandler('renderer:abort-collection-mount')(null, {
      backend: 'v1',
      collectionUid,
      collectionPathname: collectionPath,
      generation
    })).rejects.toThrow('injected invalidation failure');
    expect(getCollectionSession(collectionUid)).toEqual({ collectionUid, state: 'cleanup-failed' });
    expect(mockWatcherPaths.has(collectionPath)).toBe(true);

    mockSend.mockReset();
    await expect(getHandler('renderer:abort-collection-mount')(null, {
      backend: 'v1',
      collectionUid,
      collectionPathname: collectionPath,
      generation
    })).resolves.toBeUndefined();
    expect(getCollectionSession(collectionUid)).toEqual({ collectionUid, state: 'authorized' });
    expect(mockWatcherPaths.has(collectionPath)).toBe(false);
  });

  test('ignores a legacy abort that does not own the active mount backend', async () => {
    const collectionUid = mountCollection(collectionPath);
    const generation = await getMountGeneration(collectionPath, collectionUid);

    await expect(getHandler('renderer:abort-collection-mount')(null, {
      backend: 'v1',
      collectionUid,
      collectionPathname: collectionPath,
      generation
    })).resolves.toBeUndefined();

    expect(mockRemoveWatcher).not.toHaveBeenCalled();
    expect(getCollectionSession(collectionUid)).toEqual({ collectionUid, state: 'mounted' });
  });

  test('ignores a stale generation abort after a newer v1 mount', async () => {
    const collectionUid = await mountLegacyCollection(collectionPath);
    const generation = await getMountGeneration(collectionPath, collectionUid);

    await expect(getHandler('renderer:abort-collection-mount')(null, {
      backend: 'v1',
      collectionUid,
      collectionPathname: collectionPath,
      generation: generation - 1
    })).resolves.toBeUndefined();

    expect(mockRemoveWatcher).not.toHaveBeenCalled();
    expect(getCollectionSession(collectionUid)).toEqual({ collectionUid, state: 'mounted' });
  });

  test('uses generation-scoped v2 cleanup without touching the v1 watcher', async () => {
    const collectionUid = mountCollection(collectionPath);
    const generation = await getMountGeneration(collectionPath, collectionUid);
    mockMountManagerUnmount.mockResolvedValue(true);

    await expect(getHandler('renderer:abort-collection-mount')(null, {
      backend: 'v2',
      collectionUid,
      collectionPathname: collectionPath,
      generation
    })).resolves.toBeUndefined();

    expect(mockMountManagerUnmount).toHaveBeenCalledWith(collectionUid);
    expect(mockRemoveWatcher).not.toHaveBeenCalled();
    expect(getCollectionSession(collectionUid)).toEqual({ collectionUid, state: 'authorized' });
  });

  test('ignores a stale generation abort for a v2 mount', async () => {
    const collectionUid = mountCollection(collectionPath);
    const generation = await getMountGeneration(collectionPath, collectionUid);

    await expect(getHandler('renderer:abort-collection-mount')(null, {
      backend: 'v2',
      collectionUid,
      collectionPathname: collectionPath,
      generation: generation - 1
    })).resolves.toBeUndefined();

    expect(mockMountManagerUnmount).not.toHaveBeenCalled();
    expect(mockRemoveWatcher).not.toHaveBeenCalled();
    expect(getCollectionSession(collectionUid)).toEqual({ collectionUid, state: 'mounted' });
  });

  test('drains admitted writes before allocating a legacy replacement backend', async () => {
    const collectionUid = mountCollection(collectionPath);
    mockMountManagerUnmount.mockResolvedValue(true);
    const realOpen = fs.promises.open.bind(fs.promises);
    let releaseWrite;
    let signalWriteStarted;
    const writeStarted = new Promise((resolve) => { signalWriteStarted = resolve; });
    const writeGate = new Promise((resolve) => { releaseWrite = resolve; });
    let blocked = false;
    jest.spyOn(fs.promises, 'open').mockImplementation(async (pathname, flags, mode) => {
      if (!blocked
        && path.resolve(pathname) === path.resolve(requestPath)
        && (flags & fs.constants.O_RDWR) === fs.constants.O_RDWR) {
        blocked = true;
        signalWriteStarted();
        await writeGate;
      }
      return realOpen(pathname, flags, mode);
    });

    const save = getHandler('renderer:save-file')(null, requestPath, UPDATED_REQUEST_BRU);
    await writeStarted;
    const remount = getHandler('renderer:mount-collection')(null, {
      brunoConfig: {},
      collectionPathname: collectionPath,
      collectionUid
    });
    await new Promise((resolve) => setImmediate(resolve));

    expect(mockMountManagerUnmount).not.toHaveBeenCalled();
    expect(mockAddWatcher).not.toHaveBeenCalled();
    releaseWrite();
    await expect(save).resolves.toBeUndefined();
    await expect(remount).resolves.toEqual(expect.any(String));
    expect(mockMountManagerUnmount).toHaveBeenCalledWith(collectionUid);
    expect(mockAddWatcher).toHaveBeenCalled();
  });

  test('rolls back earlier resequence writes when a later file fails', async () => {
    mountCollection(collectionPath);
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const firstFolder = path.join(collectionPath, 'first');
    const secondFolder = path.join(collectionPath, 'second');
    fs.mkdirSync(firstFolder);
    fs.mkdirSync(secondFolder);
    const firstRoot = path.join(firstFolder, 'folder.bru');
    const secondRoot = path.join(secondFolder, 'folder.bru');
    const firstContent = 'meta {\n  name: first\n  seq: 1\n}\n';
    const secondContent = 'meta {\n  name: second\n  seq: 2\n}\n';
    fs.writeFileSync(firstRoot, firstContent);
    fs.writeFileSync(secondRoot, secondContent);
    const realOpen = fs.promises.open.bind(fs.promises);
    let injected = false;
    jest.spyOn(fs.promises, 'open').mockImplementation(async (pathname, flags, mode) => {
      const handle = await realOpen(pathname, flags, mode);
      if (path.resolve(pathname) !== path.resolve(secondRoot) || (flags & fs.constants.O_RDWR) !== fs.constants.O_RDWR) {
        return handle;
      }
      return {
        close: handle.close.bind(handle),
        read: handle.read.bind(handle),
        readFile: handle.readFile.bind(handle),
        stat: handle.stat.bind(handle),
        truncate: handle.truncate.bind(handle),
        write: handle.write.bind(handle),
        sync: async () => {
          if (!injected) {
            injected = true;
            throw new Error('injected second resequence failure');
          }
          return handle.sync();
        }
      };
    });

    await expect(getHandler('renderer:resequence-items')(null, [
      { pathname: firstFolder, seq: 2, type: 'folder' },
      { pathname: secondFolder, seq: 1, type: 'folder' }
    ], collectionPath)).rejects.toThrow('injected second resequence failure');
    expect(fs.readFileSync(firstRoot, 'utf8')).toBe(firstContent);
    expect(fs.readFileSync(secondRoot, 'utf8')).toBe(secondContent);
  });

  test('rejects collection-root deletion before touching the filesystem', async () => {
    mountCollection(collectionPath);
    const rm = jest.spyOn(fs.promises, 'rm');

    await expect(getHandler('renderer:delete-item')(null, collectionPath, 'folder', collectionPath))
      .rejects.toThrow('Collection roots cannot be used as item paths');
    expect(rm).not.toHaveBeenCalled();
    expect(fs.existsSync(collectionPath)).toBe(true);
  });

  test('retries transient file and recursive directory cleanup after EACCES', async () => {
    mountCollection(collectionPath);
    const transientRoot = path.join(mockUserDataPath, 'tmp', 'transient', 'eacces-root');
    fs.mkdirSync(transientRoot, { recursive: true });
    fs.writeFileSync(path.join(transientRoot, 'metadata.json'), JSON.stringify({ collectionPath }));
    mockTempDirectoryMap[collectionPath] = transientRoot;
    const transientPath = path.join(transientRoot, 'draft.bru');
    await getHandler('renderer:new-request')(null, transientPath, {
      ...parseRequest(REQUEST_BRU, { format: 'bru' }),
      filename: 'draft.bru',
      uid: '123456789012345678904'
    });
    const folderPath = path.join(collectionPath, 'folder');
    fs.mkdirSync(folderPath);
    fs.writeFileSync(path.join(folderPath, 'folder.bru'), 'meta {\n  name: folder\n  seq: 1\n}\n');
    const realUnlink = fs.promises.unlink.bind(fs.promises);
    const realRm = fs.promises.rm.bind(fs.promises);
    let unlinkDenied = false;
    let directoryDenied = false;
    jest.spyOn(fs.promises, 'unlink').mockImplementation(async (pathname) => {
      if (!unlinkDenied && path.resolve(pathname) === path.resolve(transientPath)) {
        unlinkDenied = true;
        const error = new Error('injected EACCES');
        error.code = 'EACCES';
        throw error;
      }
      return realUnlink(pathname);
    });
    jest.spyOn(fs.promises, 'rm').mockImplementation(async (pathname, options) => {
      if (!directoryDenied && path.resolve(pathname) === path.resolve(folderPath)) {
        directoryDenied = true;
        const error = new Error('injected EACCES');
        error.code = 'EACCES';
        throw error;
      }
      return realRm(pathname, options);
    });

    await expect(getHandler('renderer:delete-transient-requests')(null, [transientPath], transientRoot))
      .resolves.toEqual({ deleted: [transientPath], errors: [], skipped: [] });
    await expect(getHandler('renderer:delete-item')(null, folderPath, 'folder', collectionPath))
      .resolves.toBeUndefined();
    expect(unlinkDenied).toBe(true);
    expect(directoryDenied).toBe(true);
    expect(fs.existsSync(transientPath)).toBe(false);
    expect(fs.existsSync(folderPath)).toBe(false);
  });

  test('round-trips every transient bootstrap through BRU and YML serializers', async () => {
    const types = ['http-request', 'graphql-request', 'grpc-request', 'ws-request', 'app'];
    for (const format of ['bru', 'yml']) {
      const formatCollectionPath = path.join(root, `bootstrap-${format}`);
      if (format === 'bru') {
        writeCollection(formatCollectionPath);
      } else {
        fs.mkdirSync(formatCollectionPath);
        fs.writeFileSync(path.join(formatCollectionPath, 'opencollection.yml'), stringifyCollection(
          { meta: { name: 'Bootstrap YML' } },
          { name: 'Bootstrap YML', opencollection: '1.0.0', type: 'collection' },
          { format }
        ));
      }
      mountCollection(formatCollectionPath);
      const transientRoot = path.join(mockUserDataPath, 'tmp', 'transient', `bootstrap-${format}`);
      fs.mkdirSync(transientRoot, { recursive: true });
      fs.writeFileSync(path.join(transientRoot, 'metadata.json'), JSON.stringify({
        collectionPath: formatCollectionPath
      }));
      mockTempDirectoryMap[formatCollectionPath] = transientRoot;

      for (const [index, type] of types.entries()) {
        const item = createTransientItem(type, format, index);
        const itemPath = path.join(transientRoot, item.filename);
        await expect(getHandler('renderer:new-request')(null, itemPath, item)).resolves.toBeUndefined();
        const persisted = parseRequest(fs.readFileSync(itemPath, 'utf8'), { format });
        expect(persisted).toMatchObject({ name: item.name, seq: item.seq, type });
        if (type === 'app') {
          expect(persisted.app).toBeDefined();
        } else {
          expect(persisted.request).toMatchObject({ url: item.request.url });
          expect(persisted.request.body.mode).toBe(item.request.body.mode);
        }
        if (type === 'grpc-request') {
          expect(persisted.request.body.grpc).toEqual([{ name: 'message 1', content: '{}' }]);
        }
        if (type === 'ws-request') {
          expect(persisted.request.body.ws[0]).toMatchObject({ name: 'message 1', type: 'json' });
        }
      }
    }
  });

  test('rejects non-finite, negative-zero, and object-changing serialization', async () => {
    mountCollection(collectionPath);
    const negativeZero = parseRequest(REQUEST_BRU, { format: 'bru' });
    negativeZero.settings.timeout = -0;
    await expect(getHandler('renderer:save-request')(null, requestPath, negativeZero, 'bru'))
      .rejects.toThrow('changed typed semantic data');

    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const nonFinite = parseRequest(REQUEST_BRU, { format: 'bru' });
      nonFinite.settings.timeout = value;
      await expect(getHandler('renderer:save-request')(null, requestPath, nonFinite, 'bru'))
        .rejects.toThrow('non-finite number');
    }

    const objectChanging = parseRequest(REQUEST_BRU, { format: 'bru' });
    objectChanging.request.vars.req = [{
      annotations: [{ name: 'object' }],
      dataType: 'object',
      enabled: true,
      local: false,
      name: 'structured',
      value: new Date('2026-08-22T12:00:00.000Z')
    }];
    await expect(getHandler('renderer:save-request')(null, requestPath, objectChanging, 'bru'))
      .rejects.toThrow('changed typed semantic data');

    const arrayChanging = parseRequest(REQUEST_BRU, { format: 'bru' });
    arrayChanging.request.vars.req = [{
      enabled: true,
      local: false,
      name: 'structured',
      value: [1, { nested: true }]
    }];
    await expect(getHandler('renderer:save-request')(null, requestPath, arrayChanging, 'bru'))
      .rejects.toThrow('changed typed semantic data');

    const descriptionChanging = parseRequest(REQUEST_BRU, { format: 'bru' });
    descriptionChanging.description = 'meaningful request description';
    mockParseRequestViaWorker.mockImplementationOnce((content, options) => {
      const parsed = parseRequest(content, options);
      delete parsed.description;
      return parsed;
    });
    await expect(getHandler('renderer:save-request')(null, requestPath, descriptionChanging, 'bru'))
      .rejects.toThrow('Request descriptions cannot be serialized to BRU');

    const rawChanging = parseRequest(REQUEST_BRU, { format: 'bru' });
    rawChanging.fileContent = 'meaningful raw source';
    await expect(getHandler('renderer:save-request')(null, requestPath, rawChanging, 'bru'))
      .rejects.toThrow('changed typed semantic data');
    expect(fs.readFileSync(requestPath, 'utf8')).toBe(REQUEST_BRU);
  });

  test('preserves semantic uid keys inside typed variable objects', async () => {
    mountCollection(collectionPath);
    const structured = parseRequest(REQUEST_BRU, { format: 'bru' });
    structured.request.vars.req = [{
      annotations: [{ name: 'object' }],
      dataType: 'object',
      enabled: true,
      local: false,
      name: 'structured',
      uid: 'v'.repeat(21),
      value: { nested: true, uid: 'semantic-value' }
    }];

    await expect(getHandler('renderer:save-request')(null, requestPath, structured, 'bru'))
      .resolves.toBeUndefined();

    const persisted = parseRequest(fs.readFileSync(requestPath, 'utf8'), { format: 'bru' });
    expect(persisted.request.vars.req[0].value).toEqual({ nested: true, uid: 'semantic-value' });
  });

  test('applies typed semantic validation to YML requests', async () => {
    const ymlCollectionPath = path.join(root, 'yml-collection');
    const ymlRequestPath = path.join(ymlCollectionPath, 'ping.yml');
    fs.mkdirSync(ymlCollectionPath);
    fs.writeFileSync(path.join(ymlCollectionPath, 'opencollection.yml'), stringifyCollection(
      { meta: { name: 'YML Collection' } },
      { name: 'YML Collection', opencollection: '1.0.0', type: 'collection' },
      { format: 'yml' }
    ));
    const baseRequest = parseRequest(REQUEST_BRU, { format: 'bru' });
    fs.writeFileSync(ymlRequestPath, stringifyRequest(baseRequest, { format: 'yml' }));
    mountCollection(ymlCollectionPath);

    const negativeZero = parseRequest(fs.readFileSync(ymlRequestPath, 'utf8'), { format: 'yml' });
    negativeZero.settings.timeout = -0;
    await expect(getHandler('renderer:save-request')(null, ymlRequestPath, negativeZero, 'yml'))
      .rejects.toThrow('changed typed semantic data');

    const structured = parseRequest(fs.readFileSync(ymlRequestPath, 'utf8'), { format: 'yml' });
    structured.request.vars.req = [{
      annotations: [{ name: 'object' }],
      dataType: 'object',
      enabled: true,
      local: false,
      name: 'structured',
      uid: 'y'.repeat(21),
      value: { nested: true, uid: 'semantic-yml-value' }
    }];
    await expect(getHandler('renderer:save-request')(null, ymlRequestPath, structured, 'yml'))
      .resolves.toBeUndefined();
    expect(parseRequest(fs.readFileSync(ymlRequestPath, 'utf8'), { format: 'yml' }).request.vars.req[0].value)
      .toEqual({ nested: true, uid: 'semantic-yml-value' });
  });

  test('treats missing legacy settings as format-specific serializer defaults', async () => {
    mountCollection(collectionPath);
    const legacyBruRequest = parseRequest(REQUEST_BRU, { format: 'bru' });
    legacyBruRequest.settings = null;
    await expect(getHandler('renderer:save-request')(null, requestPath, legacyBruRequest, 'bru'))
      .resolves.toBeUndefined();

    const ymlCollectionPath = path.join(root, 'legacy-settings-yml');
    const httpPath = path.join(ymlCollectionPath, 'http.yml');
    const graphqlPath = path.join(ymlCollectionPath, 'graphql.yml');
    fs.mkdirSync(ymlCollectionPath);
    fs.writeFileSync(path.join(ymlCollectionPath, 'opencollection.yml'), stringifyCollection(
      { meta: { name: 'Legacy Settings' } },
      { name: 'Legacy Settings', opencollection: '1.0.0', type: 'collection' },
      { format: 'yml' }
    ));
    const httpRequest = parseRequest(REQUEST_BRU, { format: 'bru' });
    httpRequest.settings = null;
    fs.writeFileSync(httpPath, stringifyRequest(httpRequest, { format: 'yml' }));
    const graphqlRequest = createTransientItem('graphql-request', 'yml', 8);
    graphqlRequest.settings = null;
    fs.writeFileSync(graphqlPath, stringifyRequest(graphqlRequest, { format: 'yml' }));
    mountCollection(ymlCollectionPath);

    await expect(getHandler('renderer:save-request')(null, httpPath, httpRequest, 'yml'))
      .resolves.toBeUndefined();
    await expect(getHandler('renderer:save-request')(null, graphqlPath, graphqlRequest, 'yml'))
      .resolves.toBeUndefined();
  });

  test('canonicalizes multipart null defaults without weakening typed body checks', async () => {
    mountCollection(collectionPath);
    const request = parseRequest(REQUEST_BRU, { format: 'bru' });
    request.request.body = {
      mode: 'multipartForm',
      multipartForm: [
        { enabled: true, name: null, type: 'text', value: null },
        { contentType: null, enabled: true, name: 'upload', type: 'file', value: null }
      ]
    };

    await expect(getHandler('renderer:save-request')(null, requestPath, request, 'bru'))
      .resolves.toBeUndefined();
    const persisted = parseRequest(fs.readFileSync(requestPath, 'utf8'), { format: 'bru' });
    expect(persisted.request.body.multipartForm).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: '', type: 'text', value: '' }),
      expect.objectContaining({ name: 'upload', type: 'file', value: [] })
    ]));
  });

  test('preserves non-empty inactive bodies when the same-format serializer supports them', async () => {
    mountCollection(collectionPath);
    const request = parseRequest(REQUEST_BRU, { format: 'bru' });
    request.request.body = {
      mode: 'text',
      text: 'active body',
      json: '{"stale":true}',
      xml: '<stale />',
      sparql: 'SELECT * WHERE { ?subject ?predicate ?object }',
      formUrlEncoded: [{ name: 'stale', value: 'value' }]
    };

    await expect(getHandler('renderer:save-request')(null, requestPath, request, 'bru'))
      .resolves.toBeUndefined();
    const persisted = parseRequest(fs.readFileSync(requestPath, 'utf8'), { format: 'bru' });
    expect(persisted.request.body).toMatchObject({
      json: '{"stale":true}',
      text: 'active body',
      xml: '<stale />'
    });

    mockParseRequestViaWorker.mockImplementationOnce((content, options) => {
      const parsed = parseRequest(content, options);
      parsed.request.body.text = 'changed active body';
      return parsed;
    });
    await expect(getHandler('renderer:save-request')(null, requestPath, request, 'bru'))
      .rejects.toThrow('changed typed semantic data');
  });

  test('rejects structured cross-format serialization that drops a non-empty inactive body', async () => {
    const request = parseRequest(REQUEST_BRU, { format: 'bru' });
    request.request.body = {
      mode: 'text',
      text: 'active body',
      json: '{"must":"survive"}',
      xml: null,
      sparql: null,
      multipartForm: [],
      formUrlEncoded: [],
      file: []
    };

    await expect(getHandler('renderer:stringify-request')(null, request, 'yml'))
      .rejects.toThrow('Request could not be converted to File Mode');
  });

  test('rejects oversized collection files before reading their contents', async () => {
    mountCollection(collectionPath);
    const environmentDirectory = path.join(collectionPath, 'environments');
    const environmentPath = path.join(environmentDirectory, 'Huge.bru');
    fs.mkdirSync(environmentDirectory);
    const descriptor = fs.openSync(environmentPath, 'w');
    try {
      fs.ftruncateSync(descriptor, (100 * 1024 * 1024) + 1);
    } finally {
      fs.closeSync(descriptor);
    }

    await expect(getHandler('renderer:save-environment')(null, collectionPath, {
      name: 'Huge',
      variables: []
    })).rejects.toThrow('Collection file exceeds the 100 MB limit');
  });

  test('streams and bounds a wide collection tree while opening', async () => {
    const realOpendir = fs.promises.opendir.bind(fs.promises);
    const realLstat = fs.promises.lstat.bind(fs.promises);
    let yieldedEntries = 0;
    let hostileEntryStats = 0;
    jest.spyOn(fs.promises, 'opendir').mockImplementation(async (pathname, options) => {
      if (path.resolve(pathname) === path.resolve(collectionPath)) {
        return {
          async* [Symbol.asyncIterator]() {
            for (let index = 0; index < 10001; index += 1) {
              yieldedEntries += 1;
              yield {
                name: `hostile-entry-${index}.link`,
                isDirectory: () => false,
                isFile: () => false,
                isSymbolicLink: () => true
              };
            }
          }
        };
      }
      return realOpendir(pathname, options);
    });
    jest.spyOn(fs.promises, 'lstat').mockImplementation(async (pathname, options) => {
      if (path.dirname(pathname) === collectionPath && path.basename(pathname).startsWith('hostile-entry-')) {
        hostileEntryStats += 1;
        return {
          dev: 1n,
          ino: BigInt(hostileEntryStats),
          isDirectory: () => false,
          isFile: () => false,
          isSymbolicLink: () => true,
          mtimeMs: 0,
          mtimeNs: 0n,
          size: 0n
        };
      }
      return realLstat(pathname, options);
    });

    const result = await getHandler('renderer:open-multiple-collections')(null, [collectionPath], {
      dontSendDisplayErrors: true
    });

    expect(result.opened).toEqual([]);
    expect(result.failed).toEqual([
      expect.objectContaining({ error: 'Collection entry count exceeds 10000', path: collectionPath })
    ]);
    expect(yieldedEntries).toBe(10001);
    expect(hostileEntryStats).toBe(10000);
  });

  test('bounds collection depth before opening the next directory', async () => {
    let currentPath = collectionPath;
    for (let depth = 0; depth <= 100; depth += 1) {
      currentPath = path.join(currentPath, `d${depth}`);
      fs.mkdirSync(currentPath);
    }

    const result = await getHandler('renderer:open-multiple-collections')(null, [collectionPath], {
      dontSendDisplayErrors: true
    });

    expect(result.opened).toEqual([]);
    expect(result.failed).toEqual([
      expect.objectContaining({ error: 'Collection exceeds the maximum nesting depth', path: collectionPath })
    ]);
  });

  test('requires registered collection and workspace authority and never reads .env', async () => {
    const arbitraryPath = path.join(root, 'arbitrary-collection');
    writeCollection(arbitraryPath);
    fs.writeFileSync(path.join(arbitraryPath, '.env'), 'ARBITRARY_SECRET=must-not-leak\n');
    const openedPaths = [];
    const realOpen = fs.promises.open.bind(fs.promises);
    jest.spyOn(fs.promises, 'open').mockImplementation(async (pathname, ...args) => {
      openedPaths.push(path.resolve(pathname));
      return realOpen(pathname, ...args);
    });

    await expect(getHandler('renderer:get-collection-json')(null, arbitraryPath))
      .rejects.toThrow('not registered');

    const collectionUid = mountCollection(collectionPath);
    const capability = registerCollectionWorkspace(collectionUid, { workspaceUid: 'default' });
    selectCollectionWorkspace(collectionUid, capability);
    const dotenvPath = path.join(collectionPath, '.env');
    fs.writeFileSync(dotenvPath, 'COLLECTION_SECRET=must-not-leak\n');
    const result = await getHandler('renderer:get-collection-json')(null, collectionPath);

    expect(result.files).toHaveLength(1);
    expect(result.processEnvVariables).toBeUndefined();
    expect(openedPaths).not.toContain(path.resolve(path.join(arbitraryPath, '.env')));
    expect(openedPaths).not.toContain(path.resolve(dotenvPath));
  });

  test('rejects symlinked collection JSON entries', async () => {
    const collectionUid = mountCollection(collectionPath);
    const capability = registerCollectionWorkspace(collectionUid, { workspaceUid: 'default' });
    selectCollectionWorkspace(collectionUid, capability);
    const outsidePath = path.join(root, 'outside.bru');
    fs.writeFileSync(outsidePath, REQUEST_BRU.replace('name: ping', 'name: outside'));
    fs.symlinkSync(outsidePath, path.join(collectionPath, 'linked.bru'));

    await expect(getHandler('renderer:get-collection-json')(null, collectionPath))
      .rejects.toThrow(/Symbolic links|junctions/);
  });

  test('rejects replacement of a collection file after its descriptor is opened', async () => {
    const collectionUid = mountCollection(collectionPath);
    const capability = registerCollectionWorkspace(collectionUid, { workspaceUid: 'default' });
    selectCollectionWorkspace(collectionUid, capability);
    const parkedRequestPath = `${requestPath}.parked`;
    const realOpen = fs.promises.open.bind(fs.promises);
    let replaced = false;
    jest.spyOn(fs.promises, 'open').mockImplementation(async (pathname, flags, mode) => {
      const handle = await realOpen(pathname, flags, mode);
      if (!replaced
        && path.resolve(pathname) === path.resolve(requestPath)
        && (flags & fs.constants.O_RDONLY) === fs.constants.O_RDONLY) {
        replaced = true;
        fs.renameSync(requestPath, parkedRequestPath);
        fs.writeFileSync(requestPath, REQUEST_BRU.replace('name: ping', 'name: replacement'));
      }
      return handle;
    });

    await expect(getHandler('renderer:get-collection-json')(null, collectionPath))
      .rejects.toThrow(/changed/i);
    expect(replaced).toBe(true);
  });

  test('stops a pinned collection read when the opened file grows concurrently', async () => {
    const collectionUid = mountCollection(collectionPath);
    const capability = registerCollectionWorkspace(collectionUid, { workspaceUid: 'default' });
    selectCollectionWorkspace(collectionUid, capability);
    const realOpen = fs.promises.open.bind(fs.promises);
    let grew = false;
    let maxReadLength = 0;
    let requestReadCalls = 0;
    jest.spyOn(fs.promises, 'open').mockImplementation(async (pathname, flags, mode) => {
      const handle = await realOpen(pathname, flags, mode);
      if (path.resolve(pathname) !== path.resolve(requestPath)) return handle;
      return {
        close: handle.close.bind(handle),
        read: async (buffer, offset, length, position) => {
          requestReadCalls += 1;
          maxReadLength = Math.max(maxReadLength, length);
          const result = await handle.read(buffer, offset, length, position);
          if (!grew) {
            grew = true;
            fs.appendFileSync(requestPath, 'x'.repeat(128 * 1024));
          }
          return result;
        },
        stat: handle.stat.bind(handle)
      };
    });

    await expect(getHandler('renderer:get-collection-json')(null, collectionPath))
      .rejects.toThrow(/changed while it was being read/i);
    expect(grew).toBe(true);
    expect(maxReadLength).toBeLessThanOrEqual(64 * 1024);
    expect(requestReadCalls).toBe(2);
  });

  test('binds a one-shot transient Save As token to the target directory identity', async () => {
    const collectionUid = mountCollection(collectionPath);
    const capability = registerCollectionWorkspace(collectionUid, { workspaceUid: 'default' });
    selectCollectionWorkspace(collectionUid, capability);
    const targetDirectory = path.join(collectionPath, 'saved');
    fs.mkdirSync(targetDirectory);

    const transientRoot = path.join(mockUserDataPath, 'tmp', 'transient', 'draft-root');
    fs.mkdirSync(transientRoot, { recursive: true });
    fs.writeFileSync(path.join(transientRoot, 'metadata.json'), JSON.stringify({ collectionPath }));
    mockTempDirectoryMap[collectionPath] = transientRoot;
    const sourcePathname = path.join(transientRoot, 'draft.bru');
    const request = {
      ...parseRequest(REQUEST_BRU, { format: 'bru' }),
      filename: 'draft.bru',
      uid: '123456789012345678901'
    };
    await getHandler('renderer:new-request')(null, sourcePathname, request);

    const validation = await getHandler('renderer:validate-transient-save-target')(null, {
      targetDirname: targetDirectory,
      targetFilename: 'saved.bru',
      workspaceUid: 'default'
    });
    fs.renameSync(targetDirectory, `${targetDirectory}-old`);
    fs.mkdirSync(targetDirectory);

    const payload = {
      request,
      saveToken: validation.saveToken,
      sourceFormat: 'bru',
      sourcePathname,
      targetDirname: targetDirectory,
      targetFilename: 'saved.bru',
      workspaceUid: 'default'
    };
    await expect(getHandler('renderer:save-transient-request')(null, payload))
      .rejects.toThrow('target directory changed');
    await expect(getHandler('renderer:save-transient-request')(null, payload))
      .rejects.toThrow('invalid or has already been used');
    expect(fs.existsSync(path.join(targetDirectory, 'saved.bru'))).toBe(false);
  });

  test('reasserts transient Save As workspace authority through commit', async () => {
    const collectionUid = mountCollection(collectionPath);
    const capability = registerCollectionWorkspace(collectionUid, { workspaceUid: 'default' });
    selectCollectionWorkspace(collectionUid, capability);
    const targetDirectory = path.join(collectionPath, 'saved');
    fs.mkdirSync(targetDirectory);

    const transientRoot = path.join(mockUserDataPath, 'tmp', 'transient', 'workspace-draft-root');
    fs.mkdirSync(transientRoot, { recursive: true });
    fs.writeFileSync(path.join(transientRoot, 'metadata.json'), JSON.stringify({ collectionPath }));
    mockTempDirectoryMap[collectionPath] = transientRoot;
    const sourcePathname = path.join(transientRoot, 'draft.bru');
    const request = {
      ...parseRequest(REQUEST_BRU, { format: 'bru' }),
      filename: 'draft.bru',
      uid: '123456789012345678902'
    };
    await getHandler('renderer:new-request')(null, sourcePathname, request);
    const validation = await getHandler('renderer:validate-transient-save-target')(null, {
      targetDirname: targetDirectory,
      targetFilename: 'saved.bru',
      workspaceUid: 'default'
    });

    const realOpen = fs.promises.open.bind(fs.promises);
    let workspaceRevoked = false;
    jest.spyOn(fs.promises, 'open').mockImplementation(async (pathname, flags, mode) => {
      const handle = await realOpen(pathname, flags, mode);
      if (!workspaceRevoked
        && (flags & fs.constants.O_EXCL) === fs.constants.O_EXCL) {
        workspaceRevoked = true;
        unregisterCollectionWorkspace(collectionUid, capability);
      }
      return handle;
    });

    const payload = {
      request,
      saveToken: validation.saveToken,
      sourceFormat: 'bru',
      sourcePathname,
      targetDirname: targetDirectory,
      targetFilename: 'saved.bru',
      workspaceUid: 'default'
    };
    await expect(getHandler('renderer:save-transient-request')(null, payload))
      .rejects.toThrow('Collection is not registered to this workspace');
    await expect(getHandler('renderer:save-transient-request')(null, payload))
      .rejects.toThrow('invalid or has already been used');
    expect(fs.existsSync(path.join(targetDirectory, 'saved.bru'))).toBe(false);
  });

  test('rejects UID-only authority for persistent named workspaces', async () => {
    const collectionUid = mountCollection(collectionPath);
    const capability = registerCollectionWorkspace(collectionUid, { workspaceUid: 'named-workspace' });
    selectCollectionWorkspace(collectionUid, capability);
    const targetDirectory = path.join(collectionPath, 'saved');
    fs.mkdirSync(targetDirectory);

    await expect(getHandler('renderer:validate-transient-save-target')(null, {
      targetDirname: targetDirectory,
      targetFilename: 'saved.bru',
      workspaceUid: 'named-workspace'
    })).rejects.toThrow('require an authoritative workspace path');
  });

  test('rechecks exact workspace.yml membership for persistent named workspaces', async () => {
    const collectionUid = mountCollection(collectionPath);
    const workspacePath = path.join(root, 'unrelated-workspace');
    writeWorkspace(workspacePath, []);
    const workspaceUid = getWorkspaceUid(workspacePath);
    const capability = registerCollectionWorkspace(collectionUid, { workspacePath, workspaceUid });
    selectCollectionWorkspace(collectionUid, capability);
    const targetDirectory = path.join(collectionPath, 'saved');
    fs.mkdirSync(targetDirectory);

    await expect(getHandler('renderer:validate-transient-save-target')(null, {
      targetDirname: targetDirectory,
      targetFilename: 'saved.bru',
      workspacePath,
      workspaceUid
    })).rejects.toThrow('not registered in the selected workspace configuration');
  });

  test('rolls transient Save As back when named workspace membership is revoked during commit', async () => {
    const collectionUid = mountCollection(collectionPath);
    const workspacePath = path.join(root, 'named-workspace');
    writeWorkspace(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    const workspaceUid = getWorkspaceUid(workspacePath);
    const capability = registerCollectionWorkspace(collectionUid, { workspacePath, workspaceUid });
    selectCollectionWorkspace(collectionUid, capability);
    const targetDirectory = path.join(collectionPath, 'saved');
    fs.mkdirSync(targetDirectory);
    const transientRoot = path.join(mockUserDataPath, 'tmp', 'transient', 'named-workspace-draft');
    fs.mkdirSync(transientRoot, { recursive: true });
    fs.writeFileSync(path.join(transientRoot, 'metadata.json'), JSON.stringify({ collectionPath }));
    mockTempDirectoryMap[collectionPath] = transientRoot;
    const sourcePathname = path.join(transientRoot, 'draft.bru');
    const request = {
      ...parseRequest(REQUEST_BRU, { format: 'bru' }),
      filename: 'draft.bru',
      uid: '123456789012345678903'
    };
    await getHandler('renderer:new-request')(null, sourcePathname, request);
    const validation = await getHandler('renderer:validate-transient-save-target')(null, {
      targetDirname: targetDirectory,
      targetFilename: 'saved.bru',
      workspacePath,
      workspaceUid
    });
    const realOpen = fs.promises.open.bind(fs.promises);
    let membershipRevoked = false;
    jest.spyOn(fs.promises, 'open').mockImplementation(async (pathname, flags, mode) => {
      const handle = await realOpen(pathname, flags, mode);
      if (!membershipRevoked && path.basename(pathname) === 'saved.bru' && (flags & fs.constants.O_EXCL)) {
        membershipRevoked = true;
        writeWorkspace(workspacePath, []);
      }
      return handle;
    });

    await expect(getHandler('renderer:save-transient-request')(null, {
      request,
      saveToken: validation.saveToken,
      sourceFormat: 'bru',
      sourcePathname,
      targetDirname: targetDirectory,
      targetFilename: 'saved.bru',
      workspacePath,
      workspaceUid
    })).rejects.toThrow('not registered in the selected workspace configuration');
    expect(membershipRevoked).toBe(true);
    expect(fs.existsSync(path.join(targetDirectory, 'saved.bru'))).toBe(false);
  });

  test('allows UID-only authority for a verified scratch collection', async () => {
    const scratchPath = await getHandler('renderer:mount-workspace-scratch')(null, {
      switchGeneration: 31,
      workspaceUid: 'scratch-workspace'
    });
    const scratchUid = generateCollectionUid(scratchPath);

    expect(getCollectionSession(scratchUid)).toEqual({ collectionUid: scratchUid, state: 'mounted' });
    expect(getCollectionWorkspaces(scratchUid)).toEqual([
      expect.objectContaining({ workspacePath: null, workspaceUid: 'scratch-workspace' })
    ]);
    expect(mockAddWatcher).toHaveBeenCalledWith(
      mainWindow,
      scratchPath,
      scratchUid,
      expect.any(Object),
      false,
      false,
      expect.objectContaining({ switchGeneration: 31, workspaceUid: 'scratch-workspace' })
    );
  });

  test('selects an existing workspace capability for a mounted collection', async () => {
    const workspacePath = path.join(root, 'mounted-workspace');
    writeWorkspace(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    const workspaceUid = getWorkspaceUid(workspacePath);
    const collectionUid = mountCollection(collectionPath);
    registerCollectionWorkspace(collectionUid, { workspacePath, workspaceUid });

    await expect(getHandler('renderer:set-collection-workspace')(null, collectionUid, workspacePath))
      .resolves.toEqual({ selected: true });
  });

  test('requires a verified open instead of registering a mounted collection workspace', async () => {
    const workspacePath = path.join(root, 'unregistered-mounted-workspace');
    writeWorkspace(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    const collectionUid = mountCollection(collectionPath);

    await expect(getHandler('renderer:set-collection-workspace')(null, collectionUid, workspacePath))
      .resolves.toEqual({ requiresOpen: true });
    expect(getCollectionWorkspaces(collectionUid)).toEqual([]);
  });

  test('requires a verified open while a known collection session is detached', async () => {
    const workspacePath = path.join(root, 'detached-workspace');
    writeWorkspace(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    const workspaceUid = getWorkspaceUid(workspacePath);
    const collectionUid = mountCollection(collectionPath);
    registerCollectionWorkspace(collectionUid, { workspacePath, workspaceUid });
    const teardown = beginCollectionTeardown(collectionPath, collectionUid);
    completeCollectionTeardown(teardown);

    expect(getCollectionSession(collectionUid)).toEqual({ collectionUid, state: 'detached' });
    await expect(getHandler('renderer:set-collection-workspace')(null, collectionUid, workspacePath))
      .resolves.toEqual({ requiresOpen: true });
  });

  test('requires a verified open while collection cleanup is in progress', async () => {
    const workspacePath = path.join(root, 'cleanup-workspace');
    writeWorkspace(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    const workspaceUid = getWorkspaceUid(workspacePath);
    const collectionUid = mountCollection(collectionPath);
    registerCollectionWorkspace(collectionUid, { workspacePath, workspaceUid });
    const teardown = beginCollectionTeardown(collectionPath, collectionUid);

    expect(getCollectionSession(collectionUid)).toEqual({ collectionUid, state: 'unmounting' });
    await expect(getHandler('renderer:set-collection-workspace')(null, collectionUid, workspacePath))
      .resolves.toEqual({ requiresOpen: true });
    completeCollectionTeardown(teardown);
  });

  test('rejects unknown and filesystem-mismatched collection identities', async () => {
    const workspacePath = path.join(root, 'identity-workspace');
    writeWorkspace(workspacePath, [{ name: 'Collection', path: collectionPath }]);

    await expect(getHandler('renderer:set-collection-workspace')(null, 'unknown-collection', workspacePath))
      .rejects.toThrow('Collection is not registered in this app session');

    const collectionUid = mountCollection(collectionPath);
    const workspaceUid = getWorkspaceUid(workspacePath);
    registerCollectionWorkspace(collectionUid, { workspacePath, workspaceUid });
    fs.renameSync(collectionPath, `${collectionPath}-original`);
    writeCollection(collectionPath);

    await expect(getHandler('renderer:set-collection-workspace')(null, collectionUid, workspacePath))
      .rejects.toThrow('Collection target changed after it was registered');
  });

  test('allows a named-workspace scratch without adding it to workspace.yml', async () => {
    const workspacePath = path.join(root, 'scratch-named-workspace');
    writeWorkspace(workspacePath, []);
    const workspaceUid = getWorkspaceUid(workspacePath);
    const scratchPath = await getHandler('renderer:mount-workspace-scratch')(null, {
      workspacePath,
      workspaceUid
    });
    const scratchUid = generateCollectionUid(scratchPath);

    await expect(getHandler('renderer:set-collection-workspace')(null, scratchUid, workspacePath))
      .resolves.toEqual({ selected: true });
    expect(readWorkspaceConfig(workspacePath).collections).toEqual([]);
    expect(getCollectionWorkspaces(scratchUid)).toEqual([
      expect.objectContaining({ workspacePath, workspaceUid })
    ]);
  });

  test('rejects named scratch authority with a mismatched UID or missing capability', async () => {
    const workspacePath = path.join(root, 'scratch-authority-workspace');
    writeWorkspace(workspacePath, []);
    await expect(getHandler('renderer:mount-workspace-scratch')(null, {
      workspacePath,
      workspaceUid: 'wrong-workspace-uid'
    })).rejects.toThrow('UID does not match the authoritative workspace path');
    expect(fs.existsSync(mockLastTransientPath)).toBe(false);
    expect(getCollectionSession(generateCollectionUid(mockLastTransientPath))).toBeNull();

    const workspaceUid = getWorkspaceUid(workspacePath);
    const scratchPath = await getHandler('renderer:mount-workspace-scratch')(null, {
      workspacePath,
      workspaceUid
    });
    const scratchUid = generateCollectionUid(scratchPath);
    const [capability] = getCollectionWorkspaces(scratchUid);
    unregisterCollectionWorkspace(scratchUid, capability);

    await expect(getHandler('renderer:set-collection-workspace')(null, scratchUid, workspacePath))
      .rejects.toThrow('Collection is not registered to this workspace');
    expect(readWorkspaceConfig(workspacePath).collections).toEqual([]);
  });

  test('restores the source path and exact workspace entry when move config replacement fails', async () => {
    const workspacePath = path.join(root, 'workspace');
    writeWorkspace(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    const collectionUid = mountCollection(collectionPath);
    const workspaceUid = getWorkspaceUid(workspacePath);
    const capability = registerCollectionWorkspace(collectionUid, { workspacePath, workspaceUid });
    selectCollectionWorkspace(collectionUid, capability);
    const realRename = fs.promises.rename.bind(fs.promises);
    jest.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
      if (path.resolve(destination) === path.resolve(workspacePath, 'workspace.yml')) {
        const error = new Error('injected workspace replacement failure');
        error.code = 'EIO';
        throw error;
      }
      return realRename(source, destination);
    });

    await expect(getHandler('renderer:move-collection-to-workspace')(null, {
      collectionName: 'Collection',
      collectionPath,
      collectionUid,
      workspacePath
    })).rejects.toThrow('injected workspace replacement failure');

    expect(fs.existsSync(collectionPath)).toBe(true);
    expect(fs.existsSync(path.join(workspacePath, 'collections', path.basename(collectionPath)))).toBe(false);
    expect(fs.existsSync(path.join(workspacePath, 'collections'))).toBe(false);
    const config = readWorkspaceConfig(workspacePath);
    expect(config.collections).toHaveLength(1);
    expect(path.resolve(workspacePath, config.collections[0].path)).toBe(path.resolve(collectionPath));
    expect(getCollectionSession(collectionUid)).toEqual({ collectionUid, state: 'authorized' });
  });

  test('returns a structured committed result for a workspace move', async () => {
    const workspacePath = path.join(root, 'workspace-success');
    writeWorkspace(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    const collectionUid = mountCollection(collectionPath);
    const workspaceUid = getWorkspaceUid(workspacePath);
    const capability = registerCollectionWorkspace(collectionUid, { workspacePath, workspaceUid });
    selectCollectionWorkspace(collectionUid, capability);

    const result = await getHandler('renderer:move-collection-to-workspace')(null, {
      collectionName: 'Collection',
      collectionPath,
      collectionUid,
      workspacePath
    });
    const movedPath = path.join(workspacePath, 'collections', path.basename(collectionPath));

    expect(result).toMatchObject({
      committed: true,
      newPath: movedPath,
      survivingPath: movedPath,
      workspacePathname: workspacePath,
      workspaceUid
    });
    expect(fs.existsSync(collectionPath)).toBe(false);
    expect(fs.existsSync(path.join(movedPath, 'ping.bru'))).toBe(true);
    expect(path.resolve(workspacePath, readWorkspaceConfig(workspacePath).collections[0].path))
      .toBe(path.resolve(movedPath));
    expect(getCollectionSession(collectionUid)).toBeNull();
  });

  test('rolls scratch creation back when the first watcher mount fails', async () => {
    mockAddWatcher.mockImplementationOnce(() => {
      throw new Error('injected watcher mount failure');
    });

    await expect(getHandler('renderer:mount-workspace-scratch')(null, {
      workspacePath: 'default',
      workspaceUid: 'default'
    })).rejects.toThrow('injected watcher mount failure');

    const scratchUid = generateCollectionUid(mockLastTransientPath);
    expect(fs.existsSync(mockLastTransientPath)).toBe(false);
    expect(getCollectionSession(scratchUid)).toBeNull();
    expect(getCollectionWorkspaces(scratchUid)).toEqual([]);
    expect(mockRemoveWatcher).toHaveBeenCalledWith(mockLastTransientPath, mainWindow, scratchUid);
  });

  test('recovers before opening and emits the originating workspace context', async () => {
    const workspacePath = path.join(root, 'workspace-open');
    writeWorkspace(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    const result = await getHandler('renderer:open-multiple-collections')(null, [collectionPath], {
      switchGeneration: 17,
      workspacePath
    });

    expect(result.opened).toEqual([collectionPath]);
    expect(mockRecoverInterruptedYmlMigration).toHaveBeenCalledWith(expect.objectContaining({
      collectionPathname: collectionPath
    }));
    expect(mockSend).toHaveBeenCalledWith(
      'main:collection-opened',
      collectionPath,
      generateCollectionUid(collectionPath),
      expect.objectContaining({ name: 'Collection' }),
      expect.objectContaining({
        switchGeneration: 17,
        workspacePathname: workspacePath,
        workspaceUid: getWorkspaceUid(workspacePath)
      })
    );
  });

  test('authorizes a created collection before its config and stats are exposed', async () => {
    await getHandler('renderer:create-collection')(
      null,
      'Created',
      'created',
      root,
      { format: 'bru', switchGeneration: 18, workspaceId: 'default' }
    );
    const createdPath = path.join(root, 'created');
    const createdUid = generateCollectionUid(createdPath);

    expect(fs.existsSync(path.join(createdPath, 'bruno.json'))).toBe(true);
    expect(getCollectionSession(createdUid)).toEqual({ collectionUid: createdUid, state: 'authorized' });
    expect(getCollectionWorkspaces(createdUid)).toHaveLength(1);
    expect(mockSend).toHaveBeenCalledWith(
      'main:collection-opened',
      createdPath,
      createdUid,
      expect.objectContaining({ name: 'Created' }),
      expect.objectContaining({ switchGeneration: 18, workspaceUid: 'default' })
    );
  });

  test('adds a named-workspace collection before registration and event emission', async () => {
    const workspacePath = path.join(root, 'named-create-workspace');
    writeWorkspace(workspacePath, []);
    const workspaceUid = getWorkspaceUid(workspacePath);
    const createdPath = path.join(root, 'named-created');
    let entryAtEmission = null;
    mockSend.mockImplementation((channel, emittedPath) => {
      if (channel !== 'main:collection-opened' || emittedPath !== createdPath) return;
      entryAtEmission = readWorkspaceConfig(workspacePath).collections.find((entry) => (
        path.resolve(workspacePath, entry.path) === createdPath
      ));
    });

    await expect(getHandler('renderer:create-collection')(
      null,
      'Named Created',
      'named-created',
      root,
      { format: 'bru', workspacePath, workspaceUid }
    )).resolves.toBeUndefined();

    const createdUid = generateCollectionUid(createdPath);
    expect(entryAtEmission).toMatchObject({ name: 'Named Created' });
    expect(getCollectionSession(createdUid)).toEqual({ collectionUid: createdUid, state: 'authorized' });
    expect(getCollectionWorkspaces(createdUid)).toEqual([
      expect.objectContaining({ workspacePath, workspaceUid })
    ]);
  });

  test('restores named-workspace config, session, and directory when creation fails', async () => {
    const workspacePath = path.join(root, 'create-rollback-workspace');
    writeWorkspace(workspacePath, [{ name: 'Existing', path: collectionPath }]);
    const originalWorkspaceContent = fs.readFileSync(path.join(workspacePath, 'workspace.yml'), 'utf8');
    const createdPath = path.join(root, 'rolled-back-created');
    const createdUid = generateCollectionUid(createdPath);
    mockSend.mockImplementation((channel) => {
      if (channel === 'main:collection-opened') throw new Error('injected collection event failure');
    });

    await expect(getHandler('renderer:create-collection')(
      null,
      'Rolled Back',
      'rolled-back-created',
      root,
      { format: 'bru', workspacePath, workspaceUid: getWorkspaceUid(workspacePath) }
    )).rejects.toThrow('injected collection event failure');

    expect(fs.readFileSync(path.join(workspacePath, 'workspace.yml'), 'utf8')).toBe(originalWorkspaceContent);
    expect(fs.existsSync(createdPath)).toBe(false);
    expect(getCollectionSession(createdUid)).toBeNull();
    expect(getCollectionWorkspaces(createdUid)).toEqual([]);
  });

  test('does not replace a pre-existing workspace entry during collection creation', async () => {
    const workspacePath = path.join(root, 'create-no-replace-workspace');
    const createdPath = path.join(root, 'already-configured');
    writeWorkspace(workspacePath, [{ name: 'Original Entry', path: createdPath }]);
    const originalWorkspaceContent = fs.readFileSync(path.join(workspacePath, 'workspace.yml'), 'utf8');

    await expect(getHandler('renderer:create-collection')(
      null,
      'Replacement',
      'already-configured',
      root,
      { format: 'bru', workspacePath, workspaceUid: getWorkspaceUid(workspacePath) }
    )).rejects.toThrow('already contains an entry for the new collection');

    expect(fs.readFileSync(path.join(workspacePath, 'workspace.yml'), 'utf8')).toBe(originalWorkspaceContent);
    expect(fs.existsSync(createdPath)).toBe(false);
    expect(getCollectionSession(generateCollectionUid(createdPath))).toBeNull();
    expect(mockSend).not.toHaveBeenCalledWith(
      'main:collection-opened',
      createdPath,
      expect.anything(),
      expect.anything(),
      expect.anything()
    );
  });

  test('clones through pinned source reads and carries the selected workspace UID', async () => {
    const sourceUid = mountCollection(collectionPath);
    const capability = registerCollectionWorkspace(sourceUid, { workspaceUid: 'default' });
    selectCollectionWorkspace(sourceUid, capability);

    await getHandler('renderer:clone-collection')(
      null,
      'Clone',
      'clone',
      root,
      collectionPath,
      { switchGeneration: 19 }
    );
    const clonePath = path.join(root, 'clone');
    const cloneUid = generateCollectionUid(clonePath);

    expect(fs.readFileSync(path.join(clonePath, 'ping.bru'), 'utf8')).toBe(REQUEST_BRU);
    expect(getCollectionSession(cloneUid)).toEqual({ collectionUid: cloneUid, state: 'authorized' });
    expect(getCollectionWorkspaces(cloneUid)).toHaveLength(1);
    expect(mockSend).toHaveBeenCalledWith(
      'main:collection-opened',
      clonePath,
      cloneUid,
      expect.objectContaining({ name: 'Clone' }),
      expect.objectContaining({ switchGeneration: 19, workspaceUid: 'default' })
    );
  });

  test('preserves created and cloned collections when workspace-entry rollback fails', async () => {
    const createWorkspacePath = path.join(root, 'create-workspace');
    const cloneWorkspacePath = path.join(root, 'clone-workspace');
    writeWorkspace(createWorkspacePath, []);
    writeWorkspace(cloneWorkspacePath, [{ name: 'Collection', path: collectionPath }]);

    const sourceUid = mountCollection(collectionPath);
    const sourceCapability = registerCollectionWorkspace(sourceUid, {
      workspacePath: cloneWorkspacePath,
      workspaceUid: getWorkspaceUid(cloneWorkspacePath)
    });
    selectCollectionWorkspace(sourceUid, sourceCapability);

    const replacements = new Map();
    const realRename = fs.promises.rename.bind(fs.promises);
    jest.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
      const destinationPath = path.resolve(destination);
      const isWorkspaceFile = destinationPath === path.resolve(createWorkspacePath, 'workspace.yml')
        || destinationPath === path.resolve(cloneWorkspacePath, 'workspace.yml');
      if (isWorkspaceFile) {
        const replacement = (replacements.get(destinationPath) || 0) + 1;
        replacements.set(destinationPath, replacement);
        if (replacement === 2) throw new Error('injected workspace rollback failure');
      }
      return realRename(source, destination);
    });
    mockSend.mockImplementation(() => {
      throw new Error('injected collection-open event failure');
    });

    const createdPath = path.join(root, 'created-with-entry');
    await expect(getHandler('renderer:create-collection')(
      null,
      'Created',
      'created-with-entry',
      root,
      { format: 'bru', workspacePath: createWorkspacePath }
    )).rejects.toMatchObject({ survivingPath: createdPath });

    const clonePath = path.join(root, 'clone-with-entry');
    await expect(getHandler('renderer:clone-collection')(
      null,
      'Clone',
      'clone-with-entry',
      root,
      collectionPath
    )).rejects.toMatchObject({ survivingPath: clonePath });

    expect(fs.existsSync(path.join(createdPath, 'bruno.json'))).toBe(true);
    expect(fs.existsSync(path.join(clonePath, 'bruno.json'))).toBe(true);
    expect(readWorkspaceConfig(createWorkspacePath).collections).toHaveLength(1);
    expect(readWorkspaceConfig(cloneWorkspacePath).collections).toHaveLength(2);
    expect(getCollectionSession(generateCollectionUid(createdPath))).toBeNull();
    expect(getCollectionSession(generateCollectionUid(clonePath))).toBeNull();
  });

  test('renames an environment through a temporary path and accepts a changed destination inode', async () => {
    mountCollection(collectionPath);
    const environmentDirectory = path.join(collectionPath, 'environments');
    const sourcePath = path.join(environmentDirectory, 'Dev.bru');
    const destinationPath = path.join(environmentDirectory, 'dev.bru');
    fs.mkdirSync(environmentDirectory);
    fs.writeFileSync(sourcePath, 'vars {\n  base: http://localhost\n}\n');
    const realRename = fs.promises.rename.bind(fs.promises);
    const realLstat = fs.promises.lstat.bind(fs.promises);
    const renamePaths = [];
    let destinationRenamed = false;
    jest.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
      renamePaths.push([source, destination]);
      const result = await realRename(source, destination);
      if (path.resolve(destination) === path.resolve(destinationPath)) destinationRenamed = true;
      return result;
    });
    jest.spyOn(fs.promises, 'lstat').mockImplementation(async (pathname, options) => {
      const stats = await realLstat(pathname, options);
      if (!destinationRenamed || path.resolve(pathname) !== path.resolve(destinationPath) || typeof stats.ino !== 'bigint') {
        return stats;
      }
      return new Proxy(stats, {
        get(target, property) {
          if (property === 'ino') return target.ino + 1n;
          const value = Reflect.get(target, property);
          return typeof value === 'function' ? value.bind(target) : value;
        }
      });
    });

    await expect(getHandler('renderer:rename-environment')(
      null,
      collectionPath,
      'Dev',
      'dev'
    )).resolves.toBeUndefined();

    expect(renamePaths).toHaveLength(2);
    expect(path.basename(renamePaths[0][1])).toMatch(/^\.bruno-case-rename-.*\.tmp$/);
    expect(path.resolve(renamePaths[1][0])).toBe(path.resolve(renamePaths[0][1]));
    expect(path.resolve(renamePaths[1][1])).toBe(path.resolve(destinationPath));
    expect(fs.readFileSync(destinationPath, 'utf8')).toContain('base: http://localhost');
    expect(fs.readdirSync(environmentDirectory)).toContain('dev.bru');
    expect(fs.readdirSync(environmentDirectory)).not.toContain('Dev.bru');
  });

  test.each(['EBUSY', 'EPERM'])(
    'retries a nested folder rename after a transient Windows-style %s lock',
    async (errorCode) => {
      mountCollection(collectionPath);
      const sourcePath = path.join(collectionPath, 'locked-folder');
      const destinationPath = path.join(collectionPath, 'renamed-folder');
      fs.mkdirSync(sourcePath);
      fs.writeFileSync(path.join(sourcePath, 'folder.bru'), 'meta {\n  name: Locked Folder\n  seq: 1\n}\n');
      fs.writeFileSync(path.join(sourcePath, 'nested.bru'), REQUEST_BRU);
      const realRename = fs.promises.rename.bind(fs.promises);
      let lockInjected = false;
      jest.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
        if (!lockInjected
          && path.resolve(source) === path.resolve(sourcePath)
          && path.resolve(destination) === path.resolve(destinationPath)) {
          lockInjected = true;
          const error = new Error(`injected ${errorCode}`);
          error.code = errorCode;
          throw error;
        }
        return realRename(source, destination);
      });

      await expect(getHandler('renderer:rename-item-filename')(null, {
        oldPath: sourcePath,
        newPath: destinationPath,
        newName: 'Renamed Folder',
        newFilename: 'renamed-folder',
        collectionPathname: collectionPath
      })).resolves.toBe(destinationPath);

      expect(lockInjected).toBe(true);
      expect(fs.existsSync(sourcePath)).toBe(false);
      expect(fs.readFileSync(path.join(destinationPath, 'nested.bru'), 'utf8')).toBe(REQUEST_BRU);
    }
  );

  test('uses the verified fallback when a nested folder rename hits EXDEV', async () => {
    mountCollection(collectionPath);
    const sourcePath = path.join(collectionPath, 'cross-device-folder');
    const destinationPath = path.join(collectionPath, 'cross-device-renamed');
    fs.mkdirSync(sourcePath);
    fs.writeFileSync(path.join(sourcePath, 'folder.bru'), 'meta {\n  name: Cross Device\n  seq: 1\n}\n');
    fs.writeFileSync(path.join(sourcePath, 'nested.bru'), REQUEST_BRU);
    const realRename = fs.promises.rename.bind(fs.promises);
    let exdevInjected = false;
    jest.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
      if (!exdevInjected
        && path.resolve(source) === path.resolve(sourcePath)
        && path.resolve(destination) === path.resolve(destinationPath)) {
        exdevInjected = true;
        const error = new Error('injected EXDEV');
        error.code = 'EXDEV';
        throw error;
      }
      return realRename(source, destination);
    });

    await expect(getHandler('renderer:rename-item-filename')(null, {
      oldPath: sourcePath,
      newPath: destinationPath,
      newName: 'Cross Device Renamed',
      newFilename: 'cross-device-renamed',
      collectionPathname: collectionPath
    })).resolves.toBe(destinationPath);

    expect(exdevInjected).toBe(true);
    expect(fs.existsSync(sourcePath)).toBe(false);
    expect(fs.readFileSync(path.join(destinationPath, 'nested.bru'), 'utf8')).toBe(REQUEST_BRU);
    expect(fs.readdirSync(destinationPath).some((name) => name.startsWith('.bruno-rename-'))).toBe(false);
  });

  test('completes a verified EXDEV file move and removes temporary artifacts', async () => {
    mountCollection(collectionPath);
    const destinationDirectory = path.join(collectionPath, 'moved');
    const destinationPath = path.join(destinationDirectory, path.basename(requestPath));
    fs.mkdirSync(destinationDirectory);
    const realRename = fs.promises.rename.bind(fs.promises);
    let injected = false;
    jest.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
      if (!injected
        && path.basename(source) === path.basename(requestPath)
        && path.basename(destination) === path.basename(requestPath)) {
        injected = true;
        const error = new Error('injected EXDEV');
        error.code = 'EXDEV';
        throw error;
      }
      return realRename(source, destination);
    });

    await expect(getHandler('renderer:move-item')(null, {
      sourcePathname: requestPath,
      targetDirname: destinationDirectory
    })).resolves.toBe(destinationPath);

    expect(injected).toBe(true);
    expect(fs.existsSync(requestPath)).toBe(false);
    expect(fs.readFileSync(destinationPath, 'utf8')).toBe(REQUEST_BRU);
    expect([
      ...fs.readdirSync(collectionPath),
      ...fs.readdirSync(destinationDirectory)
    ].filter((name) => name.startsWith('.bruno-move-'))).toEqual([]);
  });

  test('completes a durable EXDEV folder move with verified nested content', async () => {
    mountCollection(collectionPath);
    const folderPath = path.join(collectionPath, 'folder');
    const destinationDirectory = path.join(collectionPath, 'moved-folders');
    const destinationPath = path.join(destinationDirectory, 'folder');
    fs.mkdirSync(folderPath);
    fs.mkdirSync(destinationDirectory);
    fs.writeFileSync(path.join(folderPath, 'folder.bru'), 'meta {\n  name: folder\n  seq: 1\n}\n');
    fs.writeFileSync(path.join(folderPath, 'nested.bru'), REQUEST_BRU);
    const realRename = fs.promises.rename.bind(fs.promises);
    let injected = false;
    jest.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
      if (!injected && path.basename(source) === 'folder' && path.basename(destination) === 'folder') {
        injected = true;
        const error = new Error('injected EXDEV');
        error.code = 'EXDEV';
        throw error;
      }
      return realRename(source, destination);
    });

    await expect(getHandler('renderer:move-folder-item')(null, folderPath, destinationDirectory))
      .resolves.toBe(destinationPath);

    expect(injected).toBe(true);
    expect(fs.existsSync(folderPath)).toBe(false);
    expect(fs.readFileSync(path.join(destinationPath, 'nested.bru'), 'utf8')).toBe(REQUEST_BRU);
    expect([
      ...fs.readdirSync(collectionPath),
      ...fs.readdirSync(destinationDirectory)
    ].filter((name) => name.startsWith('.bruno-move-'))).toEqual([]);
    expect(fs.readdirSync(destinationPath).some((name) => name.startsWith('.bruno-rename-'))).toBe(false);
  });

  test('rolls a verified EXDEV file move back when source detachment fails', async () => {
    mountCollection(collectionPath);
    const destinationDirectory = path.join(collectionPath, 'failed-move');
    const destinationPath = path.join(destinationDirectory, path.basename(requestPath));
    fs.mkdirSync(destinationDirectory);
    const realRename = fs.promises.rename.bind(fs.promises);
    let exdevInjected = false;
    jest.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
      if (!exdevInjected
        && path.basename(source) === path.basename(requestPath)
        && path.basename(destination) === path.basename(requestPath)) {
        exdevInjected = true;
        const error = new Error('injected EXDEV');
        error.code = 'EXDEV';
        throw error;
      }
      if (path.basename(destination).startsWith('.bruno-move-') && path.basename(destination).endsWith('.source')) {
        throw new Error('injected source detach failure');
      }
      return realRename(source, destination);
    });

    await expect(getHandler('renderer:move-item')(null, {
      sourcePathname: requestPath,
      targetDirname: destinationDirectory
    })).rejects.toThrow('injected source detach failure');

    expect(fs.readFileSync(requestPath, 'utf8')).toBe(REQUEST_BRU);
    expect(fs.existsSync(destinationPath)).toBe(false);
    expect([
      ...fs.readdirSync(collectionPath),
      ...fs.readdirSync(destinationDirectory)
    ].filter((name) => name.startsWith('.bruno-move-'))).toEqual([]);
  });

  test('rejects renderer-spoofed ZIP paths and burns a mismatched grant', async () => {
    const importLocation = path.join(root, 'grant-spoof-imports');
    const spoofLocation = path.join(root, 'spoof-imports');
    const zipPath = path.join(root, 'grant-spoof.zip');
    const spoofZipPath = path.join(root, 'private-spoof.zip');
    fs.mkdirSync(importLocation);
    fs.mkdirSync(spoofLocation);
    writeZipCollection(zipPath, 'Granted Collection');
    writeZipCollection(spoofZipPath, 'Private Collection');

    const archiveLstatCalls = [];
    const realLstat = fs.promises.lstat.bind(fs.promises);
    jest.spyOn(fs.promises, 'lstat').mockImplementation(async (pathname, ...args) => {
      if ([zipPath, spoofZipPath].some((candidate) => path.resolve(candidate) === path.resolve(pathname))) {
        archiveLstatCalls.push(path.resolve(pathname));
      }
      return realLstat(pathname, ...args);
    });

    await expect(getHandler('renderer:is-bruno-collection-zip')(null, spoofZipPath))
      .rejects.toThrow('does not accept renderer-supplied archive paths');
    await expect(getHandler('renderer:import-collection-zip')(null, spoofZipPath, spoofLocation))
      .rejects.toThrow('valid ZIP import grant');
    expect(archiveLstatCalls).toEqual([]);

    const preflight = await chooseZipImport(zipPath, importLocation);
    await expect(getHandler('renderer:import-collection-zip')(
      null,
      spoofZipPath,
      spoofLocation,
      {
        importGrant: preflight.importGrant,
        switchGeneration: 1,
        workspaceUid: 'default'
      }
    )).rejects.toThrow(/does not match the selected (archive|destination)/);
    await expect(getHandler('renderer:import-collection-zip')(
      null,
      preflight.zipFilePath,
      preflight.collectionLocation,
      {
        importGrant: preflight.importGrant,
        switchGeneration: 1,
        workspaceUid: 'default'
      }
    )).rejects.toThrow('already been used');
    expect(fs.readdirSync(importLocation)).toEqual([]);
    expect(fs.readdirSync(spoofLocation)).toEqual([]);
  });

  test('consumes a ZIP import grant exactly once after a successful import', async () => {
    const importLocation = path.join(root, 'grant-replay-imports');
    const zipPath = path.join(root, 'grant-replay.zip');
    fs.mkdirSync(importLocation);
    writeZipCollection(zipPath, 'One Shot');
    const workspaceContext = { workspaceUid: 'default', switchGeneration: 2 };
    const preflight = await chooseZipImport(zipPath, importLocation, workspaceContext);
    const invokeImport = () => getHandler('renderer:import-collection-zip')(
      null,
      preflight.zipFilePath,
      preflight.collectionLocation,
      { ...workspaceContext, importGrant: preflight.importGrant }
    );

    await expect(invokeImport()).resolves.toBe(path.join(importLocation, 'One Shot'));
    await expect(invokeImport()).rejects.toThrow('already been used');
    expect(fs.readdirSync(importLocation)).toEqual(['One Shot']);
  });

  test('rejects archive and destination replacement after ZIP import preflight', async () => {
    const archiveImportLocation = path.join(root, 'archive-replacement-imports');
    const destinationImportLocation = path.join(root, 'destination-replacement-imports');
    const archivePath = path.join(root, 'replace-archive.zip');
    const destinationArchivePath = path.join(root, 'replace-destination.zip');
    fs.mkdirSync(archiveImportLocation);
    fs.mkdirSync(destinationImportLocation);
    writeZipCollection(archivePath, 'Archive Replacement');
    writeZipCollection(destinationArchivePath, 'Destination Replacement');

    const archiveGrant = await chooseZipImport(archivePath, archiveImportLocation, {
      workspaceUid: 'default',
      switchGeneration: 3
    });
    fs.renameSync(archivePath, `${archivePath}.selected`);
    writeZipCollection(archivePath, 'Spoofed Archive');
    await expect(getHandler('renderer:import-collection-zip')(null, {
      importGrant: archiveGrant.importGrant,
      switchGeneration: 3,
      workspaceUid: 'default'
    })).rejects.toThrow(/ZIP file changed/);
    expect(fs.readdirSync(archiveImportLocation)).toEqual([]);

    const destinationGrant = await chooseZipImport(destinationArchivePath, destinationImportLocation, {
      workspaceUid: 'default',
      switchGeneration: 4
    });
    fs.renameSync(destinationImportLocation, `${destinationImportLocation}.selected`);
    fs.mkdirSync(destinationImportLocation);
    await expect(getHandler('renderer:import-collection-zip')(null, {
      importGrant: destinationGrant.importGrant,
      switchGeneration: 4,
      workspaceUid: 'default'
    })).rejects.toThrow('destination parent changed');
    expect(fs.readdirSync(destinationImportLocation)).toEqual([]);
  });

  test('rejects an expired ZIP import grant before reading or publishing', async () => {
    const importLocation = path.join(root, 'expired-grant-imports');
    const zipPath = path.join(root, 'expired-grant.zip');
    fs.mkdirSync(importLocation);
    writeZipCollection(zipPath, 'Expired Grant');
    const now = jest.spyOn(Date, 'now').mockReturnValue(10_000);
    const preflight = await chooseZipImport(zipPath, importLocation, {
      workspaceUid: 'default',
      switchGeneration: 5
    });
    now.mockReturnValue(10_000 + (5 * 60 * 1000) + 1);

    await expect(getHandler('renderer:import-collection-zip')(null, {
      importGrant: preflight.importGrant,
      switchGeneration: 5,
      workspaceUid: 'default'
    })).rejects.toThrow('has expired');
    expect(fs.readdirSync(importLocation)).toEqual([]);
  });

  test('rejects a ZIP import grant after the workspace capability switches', async () => {
    const importLocation = path.join(root, 'workspace-switch-imports');
    const zipPath = path.join(root, 'workspace-switch.zip');
    const firstWorkspace = path.join(root, 'first-import-workspace');
    const secondWorkspace = path.join(root, 'second-import-workspace');
    fs.mkdirSync(importLocation);
    writeZipCollection(zipPath, 'Workspace Bound');
    writeWorkspace(firstWorkspace, []);
    writeWorkspace(secondWorkspace, []);
    const firstContext = {
      switchGeneration: 6,
      workspacePath: firstWorkspace,
      workspaceUid: getWorkspaceUid(firstWorkspace)
    };
    const secondContext = {
      switchGeneration: 7,
      workspacePath: secondWorkspace,
      workspaceUid: getWorkspaceUid(secondWorkspace)
    };
    const preflight = await chooseZipImport(zipPath, importLocation, firstContext);

    await expect(getHandler('renderer:import-collection-zip')(null, {
      importGrant: preflight.importGrant,
      ...secondContext
    })).rejects.toThrow('does not match the current workspace');
    await expect(getHandler('renderer:import-collection-zip')(null, {
      importGrant: preflight.importGrant,
      ...firstContext
    })).rejects.toThrow('already been used');
    expect(fs.readdirSync(importLocation)).toEqual([]);
  });

  test('validates ZIP config before publishing and imports a wrapped collection', async () => {
    const importLocation = path.join(root, 'zip-imports');
    fs.mkdirSync(importLocation);
    const malformedZipPath = path.join(root, 'malformed.zip');
    const malformedZip = new AdmZip();
    malformedZip.addFile('bruno.json', Buffer.from('{'));
    malformedZip.writeZip(malformedZipPath);

    const malformedPreflight = await chooseZipImport(malformedZipPath, importLocation);
    await expect(getHandler('renderer:import-collection-zip')(
      null,
      malformedPreflight.zipFilePath,
      malformedPreflight.collectionLocation,
      {
        importGrant: malformedPreflight.importGrant,
        switchGeneration: 1,
        workspaceUid: 'default'
      }
    )).rejects.toThrow();
    expect(fs.readdirSync(importLocation)).toEqual([]);

    const validZipPath = path.join(root, 'valid.zip');
    const validZip = new AdmZip();
    validZip.addFile('wrapped/bruno.json', Buffer.from(JSON.stringify({
      version: '1',
      name: 'ZIP Collection',
      type: 'collection'
    })));
    validZip.addFile('wrapped/ping.bru', Buffer.from(REQUEST_BRU));
    validZip.writeZip(validZipPath);

    const realRename = fs.promises.rename.bind(fs.promises);
    let publicationDevices = null;
    const renameSpy = jest.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
      if (path.basename(destination) === 'ZIP Collection') {
        publicationDevices = {
          destination: (await fs.promises.lstat(path.dirname(destination))).dev,
          source: (await fs.promises.lstat(source)).dev
        };
      }
      return realRename(source, destination);
    });
    const importedPath = await importChosenZip(
      validZipPath,
      importLocation,
      { workspaceUid: 'default', switchGeneration: 23 }
    );
    expect(importedPath).toBe(path.join(importLocation, 'ZIP Collection'));
    expect(fs.readFileSync(path.join(importedPath, 'ping.bru'), 'utf8')).toBe(REQUEST_BRU);
    expect(getCollectionSession(generateCollectionUid(importedPath)))
      .toEqual({ collectionUid: generateCollectionUid(importedPath), state: 'authorized' });
    const publication = renameSpy.mock.calls.find(([, destination]) => path.basename(destination) === path.basename(importedPath));
    expect(publication).toBeDefined();
    expect(publication[0].split(path.sep).some((segment) => segment.startsWith('.bruno-zip-import-'))).toBe(true);
    expect(publicationDevices).not.toBeNull();
    expect(publicationDevices.source).toBe(publicationDevices.destination);
    expect(mockSend).toHaveBeenCalledWith(
      'main:collection-opened',
      importedPath,
      generateCollectionUid(importedPath),
      expect.objectContaining({ name: 'ZIP Collection' }),
      expect.objectContaining({ switchGeneration: 23 })
    );
  });

  test('rejects wholesale replacement of the materialized ZIP tree before publication', async () => {
    const importLocation = path.join(root, 'replacement-guard-imports');
    fs.mkdirSync(importLocation);
    const zipPath = path.join(root, 'replacement-guard.zip');
    const zip = new AdmZip();
    zip.addFile('bruno.json', Buffer.from(JSON.stringify({ name: 'Pinned ZIP', type: 'collection', version: '1' })));
    zip.addFile('ping.bru', Buffer.from(REQUEST_BRU));
    zip.writeZip(zipPath);
    const realRealpath = fs.promises.realpath.bind(fs.promises);
    let replacementInjected = false;
    jest.spyOn(fs.promises, 'realpath').mockImplementation(async (pathname) => {
      if (!replacementInjected
        && mockLastTransientPath
        && path.resolve(pathname) === path.resolve(importLocation)
        && fs.existsSync(path.join(mockLastTransientPath, 'content', 'ping.bru'))) {
        replacementInjected = true;
        const contentPath = path.join(mockLastTransientPath, 'content');
        fs.renameSync(contentPath, `${contentPath}-original`);
        fs.mkdirSync(contentPath);
        fs.writeFileSync(path.join(contentPath, 'bruno.json'), JSON.stringify({
          name: 'Replacement ZIP',
          type: 'collection',
          version: '1'
        }));
      }
      return realRealpath(pathname);
    });

    await expect(importChosenZip(zipPath, importLocation))
      .rejects.toThrow(/changed/i);
    expect(replacementInjected).toBe(true);
    expect(fs.readdirSync(importLocation)).toEqual([]);
    expect(mockSend).not.toHaveBeenCalledWith(
      'main:collection-opened',
      expect.stringContaining('Replacement ZIP'),
      expect.anything(),
      expect.anything(),
      expect.anything()
    );
  });

  test('falls back to a verified destination-volume copy when ZIP publication hits EXDEV', async () => {
    const importLocation = path.join(root, 'atomic-zip-imports');
    fs.mkdirSync(importLocation);
    const zipPath = path.join(root, 'atomic.zip');
    const zip = new AdmZip();
    zip.addFile('bruno.json', Buffer.from(JSON.stringify({
      name: 'Atomic Import',
      type: 'collection',
      version: '1'
    })));
    zip.addFile('ping.bru', Buffer.from(REQUEST_BRU));
    zip.writeZip(zipPath);
    const realRename = fs.promises.rename.bind(fs.promises);
    let exdevInjected = false;
    jest.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
      if (!exdevInjected && path.basename(destination) === 'Atomic Import') {
        exdevInjected = true;
        const error = new Error('injected non-atomic publication');
        error.code = 'EXDEV';
        throw error;
      }
      return realRename(source, destination);
    });

    const importedPath = await importChosenZip(zipPath, importLocation);
    expect(exdevInjected).toBe(true);
    expect(importedPath).toBe(path.join(importLocation, 'Atomic Import'));
    expect(fs.readFileSync(path.join(importedPath, 'ping.bru'), 'utf8')).toBe(REQUEST_BRU);
    expect(fs.readdirSync(importLocation).filter((name) => name.startsWith('.bruno-move-'))).toEqual([]);
  });

  test('publishes ZIP exports atomically from an authorized collection', async () => {
    mountCollection(collectionPath);
    const exportPath = path.join(root, 'collection.zip');
    require('electron').dialog.showSaveDialog.mockResolvedValueOnce({
      canceled: false,
      filePath: exportPath
    });

    await expect(getHandler('renderer:export-collection-zip')(null, collectionPath, 'Collection'))
      .resolves.toEqual({ success: true, filePath: exportPath });
    const entryNames = new AdmZip(exportPath).getEntries().map((entry) => entry.entryName);
    expect(entryNames).toEqual(expect.arrayContaining(['bruno.json', 'ping.bru']));
    expect(fs.readdirSync(root).some((name) => name.includes('.tmp'))).toBe(false);
  });

  test('does not turn a published ZIP import into a failure when staging cleanup fails', async () => {
    const importLocation = path.join(root, 'cleanup-independent-imports');
    fs.mkdirSync(importLocation);
    const zipPath = path.join(root, 'cleanup-independent.zip');
    const zip = new AdmZip();
    zip.addFile('bruno.json', Buffer.from(JSON.stringify({ name: 'Cleanup Independent', type: 'collection', version: '1' })));
    zip.addFile('ping.bru', Buffer.from(REQUEST_BRU));
    zip.writeZip(zipPath);
    mockRemoveTransientDirectory.mockRejectedValueOnce(new Error('injected staging cleanup failure'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const importedPath = await importChosenZip(zipPath, importLocation);
    expect(importedPath).toBe(path.join(importLocation, 'Cleanup Independent'));
    expect(fs.readFileSync(path.join(importedPath, 'ping.bru'), 'utf8')).toBe(REQUEST_BRU);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('could not remove staging data'),
      expect.objectContaining({ message: 'injected staging cleanup failure' })
    );
  });

  test('rejects portable-unsafe and case-colliding ZIP entry names', async () => {
    const unsafeNames = [
      'CON/request.bru',
      'CLOCK$/request.bru',
      'CONIN$/request.bru',
      'CONOUT$/request.bru',
      'CONERR$/request.bru',
      'COM0/request.bru',
      'LPT0/request.bru',
      'COM\u00b9.bru',
      'LPT\u00b2.txt',
      'AUX .bru',
      'folder/request.bru.',
      'folder/request.bru ',
      'folder/request.bru:stream',
      `${'\u00e9'.repeat(128)}.bru`,
      `${Array.from({ length: 17 }, () => 'a'.repeat(250)).join('/')}.bru`
    ];

    for (const [index, unsafeName] of unsafeNames.entries()) {
      const zipPath = path.join(root, `unsafe-${index}.zip`);
      const zip = new AdmZip();
      zip.addFile('bruno.json', Buffer.from(JSON.stringify({ name: 'Unsafe', type: 'collection', version: '1' })));
      zip.addFile(unsafeName, Buffer.from(REQUEST_BRU));
      zip.writeZip(zipPath);

      await expect(inspectZipFromChooser(zipPath))
        .resolves.toEqual(expect.objectContaining({ isBrunoZip: false }));
    }

    const collisionPath = path.join(root, 'case-collision.zip');
    const collisionZip = new AdmZip();
    collisionZip.addFile('bruno.json', Buffer.from(JSON.stringify({ name: 'Collision', type: 'collection', version: '1' })));
    collisionZip.addFile('Folder/first.bru', Buffer.from(REQUEST_BRU));
    collisionZip.addFile('folder/second.bru', Buffer.from(REQUEST_BRU));
    collisionZip.writeZip(collisionPath);
    await expect(inspectZipFromChooser(collisionPath))
      .resolves.toEqual(expect.objectContaining({ isBrunoZip: false }));
  });

  test('rejects imported collection names that are Windows device aliases', async () => {
    const importLocation = path.join(root, 'reserved-name-imports');
    fs.mkdirSync(importLocation);
    for (const [index, name] of ['CLOCK$', 'CONERR$', 'COM¹'].entries()) {
      const zipPath = path.join(root, `reserved-name-${index}.zip`);
      const zip = new AdmZip();
      zip.addFile('bruno.json', Buffer.from(JSON.stringify({ name, type: 'collection', version: '1' })));
      zip.writeZip(zipPath);

      await expect(importChosenZip(zipPath, importLocation))
        .rejects.toThrow('Imported collection name is invalid');
    }
    expect(fs.readdirSync(importLocation)).toEqual([]);
  });

  test('validates the Unicode path representation used during ZIP extraction', async () => {
    const unsafePath = path.join(root, 'unicode-extra-unsafe.zip');
    const unsafeZip = new AdmZip();
    unsafeZip.addFile('bruno.json', Buffer.from(JSON.stringify({ name: 'Unsafe Unicode', type: 'collection', version: '1' })));
    unsafeZip.addFile('safe-name.bru', Buffer.from(REQUEST_BRU));
    addUnicodePathExtra(unsafeZip, 'safe-name.bru', 'COM\u00b9.bru');
    unsafeZip.writeZip(unsafePath);
    await expect(inspectZipFromChooser(unsafePath))
      .resolves.toEqual(expect.objectContaining({ isBrunoZip: false }));

    const importLocation = path.join(root, 'unicode-extra-imports');
    fs.mkdirSync(importLocation);
    const safePath = path.join(root, 'unicode-extra-safe.zip');
    const safeZip = new AdmZip();
    safeZip.addFile('bruno.json', Buffer.from(JSON.stringify({ name: 'Unicode Extra', type: 'collection', version: '1' })));
    safeZip.addFile('legacy-name.bru', Buffer.from(REQUEST_BRU));
    addUnicodePathExtra(safeZip, 'legacy-name.bru', 'renamed-by-extra.bru');
    safeZip.writeZip(safePath);

    const importedPath = await importChosenZip(safePath, importLocation);
    expect(fs.existsSync(path.join(importedPath, 'renamed-by-extra.bru'))).toBe(true);
    expect(fs.existsSync(path.join(importedPath, 'legacy-name.bru'))).toBe(false);
  });

  test('rejects an oversized ZIP entry count before reading central-directory entries', async () => {
    const zipPath = path.join(root, 'oversized-entry-count.zip');
    const zip = new AdmZip();
    zip.addFile('bruno.json', Buffer.from(JSON.stringify({ name: 'Count Limit', type: 'collection', version: '1' })));
    zip.writeZip(zipPath);
    const archive = fs.readFileSync(zipPath);
    const endOfCentralDirectory = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    expect(endOfCentralDirectory).toBeGreaterThanOrEqual(0);
    archive.writeUInt16LE(10001, endOfCentralDirectory + 8);
    archive.writeUInt16LE(10001, endOfCentralDirectory + 10);
    fs.writeFileSync(zipPath, archive);

    const importLocation = path.join(root, 'entry-count-imports');
    fs.mkdirSync(importLocation);
    const preflight = await inspectZipFromChooser(zipPath);
    expect(preflight).toEqual(expect.objectContaining({ isBrunoZip: false }));
    expect(fs.readdirSync(importLocation)).toEqual([]);
  });

  test('exports from verified descriptors and excludes an output inside the collection', async () => {
    mountCollection(collectionPath);
    const exportPath = path.join(collectionPath, 'collection-export.zip');
    fs.writeFileSync(exportPath, 'previous export');
    require('electron').dialog.showSaveDialog.mockResolvedValueOnce({
      canceled: false,
      filePath: exportPath
    });
    const createReadStreamSpy = jest.spyOn(fs, 'createReadStream');

    await expect(getHandler('renderer:export-collection-zip')(null, collectionPath, 'Collection'))
      .resolves.toEqual({ success: true, filePath: exportPath });

    expect(createReadStreamSpy).not.toHaveBeenCalled();
    const entryNames = new AdmZip(exportPath).getEntries().map((entry) => entry.entryName).sort();
    expect(entryNames).toEqual(['bruno.json', 'ping.bru']);
    expect(fs.readdirSync(collectionPath).some((entry) => entry.startsWith('.collection-export.zip.'))).toBe(false);
  });

  test('keeps ZIP export success independent from old-backup cleanup', async () => {
    mountCollection(collectionPath);
    const exportPath = path.join(root, 'replace-existing.zip');
    fs.writeFileSync(exportPath, 'previous export');
    require('electron').dialog.showSaveDialog.mockResolvedValueOnce({
      canceled: false,
      filePath: exportPath
    });
    const realRename = fs.promises.rename.bind(fs.promises);
    const realUnlink = fs.promises.unlink.bind(fs.promises);
    let oldDestinationPresentAtCommit = false;
    jest.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
      if (path.resolve(destination) === path.resolve(exportPath)
        && path.basename(source).endsWith('.tmp')) {
        oldDestinationPresentAtCommit = fs.readFileSync(exportPath, 'utf8') === 'previous export';
      }
      return realRename(source, destination);
    });
    jest.spyOn(fs.promises, 'unlink').mockImplementation(async (pathname) => {
      if (path.basename(pathname).endsWith('.backup')) {
        const error = new Error('injected backup cleanup failure');
        error.code = 'EIO';
        throw error;
      }
      return realUnlink(pathname);
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(getHandler('renderer:export-collection-zip')(null, collectionPath, 'Collection'))
      .resolves.toEqual({ success: true, filePath: exportPath });
    expect(oldDestinationPresentAtCommit).toBe(true);
    expect(new AdmZip(exportPath).getEntries().map((entry) => entry.entryName))
      .toEqual(expect.arrayContaining(['bruno.json', 'ping.bru']));
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('could not remove backup'),
      expect.objectContaining({ message: 'injected backup cleanup failure' })
    );
  });

  test('atomically replaces an existing ZIP when its filesystem does not support backup links', async () => {
    mountCollection(collectionPath);
    const exportPath = path.join(root, 'unsupported-backup-link.zip');
    fs.writeFileSync(exportPath, 'previous export');
    require('electron').dialog.showSaveDialog.mockResolvedValueOnce({
      canceled: false,
      filePath: exportPath
    });
    jest.spyOn(fs.promises, 'link').mockRejectedValueOnce(Object.assign(
      new Error('injected unsupported hard link'),
      { code: 'ENOTSUP' }
    ));

    await expect(getHandler('renderer:export-collection-zip')(null, collectionPath, 'Collection'))
      .resolves.toEqual({ success: true, filePath: exportPath });
    expect(new AdmZip(exportPath).getEntries().map((entry) => entry.entryName))
      .toEqual(expect.arrayContaining(['bruno.json', 'ping.bru']));
  });

  test('retries a Windows-style lock while rolling back a partially written converter import', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const importLocation = path.join(root, 'converter-imports');
    fs.mkdirSync(importLocation);
    const secondPath = path.join(importLocation, 'Imported', 'second.bru');
    const firstRequest = { ...parseRequest(REQUEST_BRU, { format: 'bru' }), filename: 'first.bru' };
    const secondRequest = {
      ...parseRequest(REQUEST_BRU.replace('name: ping', 'name: second'), { format: 'bru' }),
      filename: 'second.bru'
    };
    const realOpen = fs.promises.open.bind(fs.promises);
    const realRm = fs.promises.rm.bind(fs.promises);
    let injected = false;
    let cleanupLockInjected = false;
    jest.spyOn(fs.promises, 'open').mockImplementation(async (pathname, flags, mode) => {
      const handle = await realOpen(pathname, flags, mode);
      if (path.basename(pathname) !== path.basename(secondPath) || (flags & fs.constants.O_EXCL) !== fs.constants.O_EXCL) {
        return handle;
      }
      return {
        close: handle.close.bind(handle),
        stat: handle.stat.bind(handle),
        truncate: handle.truncate.bind(handle),
        write: handle.write.bind(handle),
        sync: async () => {
          if (!injected) {
            injected = true;
            throw new Error('injected converter import failure');
          }
          return handle.sync();
        }
      };
    });
    jest.spyOn(fs.promises, 'rm').mockImplementation(async (pathname, options) => {
      if (!cleanupLockInjected && path.resolve(pathname) === path.resolve(importLocation, 'Imported')) {
        cleanupLockInjected = true;
        throw Object.assign(new Error('injected EBUSY cleanup lock'), { code: 'EBUSY' });
      }
      return realRm(pathname, options);
    });

    const result = await getHandler('renderer:import-collection')(null, {
      brunoConfig: { name: 'Imported', type: 'collection' },
      environments: [],
      items: [firstRequest, secondRequest],
      name: 'Imported',
      root: { meta: { name: 'Imported' } },
      uid: 'imported'
    }, importLocation, { format: 'bru', switchGeneration: 29 });

    expect(result.failed.count).toBe(1);
    expect(result.failed.items[0].error).toContain('injected converter import failure');
    expect(cleanupLockInjected).toBe(true);
    expect(fs.readdirSync(importLocation)).toEqual([]);
    expect(mockSend).toHaveBeenCalledWith(
      'main:collection-import-started',
      'imported',
      { switchGeneration: 29 }
    );
    expect(mockSend).toHaveBeenCalledWith(
      'main:collection-import-failed',
      'imported',
      expect.objectContaining({ switchGeneration: 29 })
    );
    expect(mockSend).toHaveBeenCalledWith(
      'main:all-collections-import-ended',
      expect.objectContaining({ switchGeneration: 29 })
    );
  });
});
