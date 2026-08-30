const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const yaml = require('js-yaml');

const mockHandlers = new Map();
const mockHandle = jest.fn((channel, handler) => mockHandlers.set(channel, handler));
const mockOn = jest.fn();
const mockSend = jest.fn();
let mockUserDataPath;

jest.mock('electron', () => ({
  app: { getPath: jest.fn(() => mockUserDataPath) },
  dialog: {},
  ipcMain: {
    emit: jest.fn(),
    handle: (...args) => mockHandle(...args),
    on: (...args) => mockOn(...args)
  }
}));
jest.mock('electron-is-dev', () => false);

let mockLastOpenedWorkspacePaths = [];
let mockLastOpenedWorkspaceError = null;
jest.mock('../store/last-opened-workspaces', () => class MockLastOpenedWorkspaces {
  getAll() {
    if (mockLastOpenedWorkspaceError) throw mockLastOpenedWorkspaceError;
    return [...mockLastOpenedWorkspacePaths];
  }

  add(workspacePath) {
    if (!mockLastOpenedWorkspacePaths.includes(workspacePath)) {
      mockLastOpenedWorkspacePaths.unshift(workspacePath);
    }
  }

  remove(workspacePath) {
    mockLastOpenedWorkspacePaths = mockLastOpenedWorkspacePaths.filter((item) => item !== workspacePath);
  }
});

let mockDefaultWorkspacePath = null;
jest.mock('../store/default-workspace', () => ({
  defaultWorkspaceManager: {
    ensureDefaultWorkspaceExists: jest.fn(async () => null),
    getDefaultWorkspacePath: jest.fn(() => mockDefaultWorkspacePath),
    getDefaultWorkspaceUid: jest.fn(() => 'default')
  }
}));

jest.mock('../store/workspace-environments', () => ({
  globalEnvironmentsManager: {}
}));
jest.mock('../store/global-environments', () => ({
  globalEnvironmentsStore: { removeActiveGlobalEnvironmentUidForWorkspace: jest.fn() }
}));
jest.mock('../utils/workspace-startup', () => ({
  resolveLastOpenedWorkspacePaths: jest.fn(() => ({ validWorkspaces: [] }))
}));

const mockGetCollectionConfigFile = jest.fn(async () => ({ name: 'Collection' }));
jest.mock('../app/collections', () => ({
  getCollectionConfigFile: (...args) => mockGetCollectionConfigFile(...args)
}));

const mockGetCollectionWorkspaces = jest.fn(() => []);
const mockWorkspaceCapability = Object.freeze({ workspace: 'selected' });
const mockHasCollectionWorkspace = jest.fn(() => false);
const mockRegisterCollectionWorkspace = jest.fn(() => mockWorkspaceCapability);
const mockResolveCollectionWorkspaceCapability = jest.fn(() => mockWorkspaceCapability);
const mockUnregisterCollectionWorkspace = jest.fn(() => true);
jest.mock('../store/process-env', () => ({
  getCollectionWorkspaces: (...args) => mockGetCollectionWorkspaces(...args),
  hasCollectionWorkspace: (...args) => mockHasCollectionWorkspace(...args),
  registerCollectionWorkspace: (...args) => mockRegisterCollectionWorkspace(...args),
  resolveCollectionWorkspaceCapability: (...args) => mockResolveCollectionWorkspaceCapability(...args),
  unregisterCollectionWorkspace: (...args) => mockUnregisterCollectionWorkspace(...args)
}));

let mockSession = null;
let mockTeardownSequence = 0;
const mockCompletedTeardownTokens = new Set();
const mockAllowCollectionRemount = jest.fn((collectionPath, collectionUid, teardownToken) => {
  if (!mockSession || mockSession.state !== 'detached') throw new Error('Session is not detached');
  if (!mockCompletedTeardownTokens.has(teardownToken)) throw new Error('Completed teardown token is required');
  mockSession = { ...mockSession, state: 'authorized' };
});
const mockAuthorizeCollectionSession = jest.fn((collectionPath, collectionUid) => {
  mockSession = { collectionPath, collectionUid, state: 'authorized' };
  return { collectionUid, state: 'authorized' };
});
const mockBeginCollectionTeardown = jest.fn((collectionPath, collectionUid, retry = false) => {
  const allowed = retry
    ? ['cleanup-failed', 'detached']
    : ['authorized', 'mounting', 'mounted'];
  if (!mockSession
    || mockSession.collectionPath !== collectionPath
    || mockSession.collectionUid !== collectionUid
    || !allowed.includes(mockSession.state)) {
    throw new Error('Collection session cannot be acquired');
  }
  mockSession = { ...mockSession, state: 'unmounting' };
  return Object.freeze({ sequence: ++mockTeardownSequence });
});
const mockCompleteCollectionTeardown = jest.fn((teardownToken) => {
  mockCompletedTeardownTokens.add(teardownToken);
  mockSession = { ...mockSession, state: 'detached' };
});
const mockFailCollectionTeardown = jest.fn(() => {
  mockSession = { ...mockSession, state: 'cleanup-failed' };
});
const mockGetCollectionSession = jest.fn(() => (
  mockSession ? { collectionUid: mockSession.collectionUid, state: mockSession.state } : null
));
const mockUnregisterCollectionSession = jest.fn(() => {
  mockSession = null;
});
const mockWaitForCollectionOperations = jest.fn(async () => {});
jest.mock('../services/collection-session-registry', () => ({
  allowCollectionRemount: (...args) => mockAllowCollectionRemount(...args),
  authorizeCollectionSession: (...args) => mockAuthorizeCollectionSession(...args),
  beginCollectionTeardown: (...args) => mockBeginCollectionTeardown(...args),
  completeCollectionTeardown: (...args) => mockCompleteCollectionTeardown(...args),
  failCollectionTeardown: (...args) => mockFailCollectionTeardown(...args),
  getCollectionSession: (...args) => mockGetCollectionSession(...args),
  unregisterCollectionSession: (...args) => mockUnregisterCollectionSession(...args),
  waitForCollectionOperations: (...args) => mockWaitForCollectionOperations(...args)
}));

const mockUnmount = jest.fn(async () => false);
const mockClearCollectionIndex = jest.fn();
jest.mock('./mount', () => ({
  clearCollectionIndex: (...args) => mockClearCollectionIndex(...args),
  unmount: (...args) => mockUnmount(...args)
}));

const mockRemoveCollectionWatcher = jest.fn(async () => {});
jest.mock('../app/collection-watcher', () => ({
  removeWatcher: (...args) => mockRemoveCollectionWatcher(...args)
}));

const mockClearBrunoConfig = jest.fn();
jest.mock('../store/bruno-config', () => ({
  clearBrunoConfig: (...args) => mockClearBrunoConfig(...args)
}));
const mockClearRequestUids = jest.fn();
jest.mock('../cache/requestUids', () => ({
  clearRequestUidsForCollection: (...args) => mockClearRequestUids(...args)
}));

const registerWorkspaceIpc = require('./workspace');
const { generateCollectionUid } = require('../utils/common');
const {
  generateYamlContent,
  getWorkspaceConfigRevision,
  getWorkspaceUid,
  readWorkspaceConfig,
  updateWorkspaceDocs
} = require('../utils/workspace-config');
const {
  MANIFEST_VERSION,
  WorkspaceReferenceJournal
} = require('../services/workspace-reference-journal');

const mainWindow = {
  webContents: { send: (...args) => mockSend(...args) }
};

const writeWorkspaceConfigFile = (workspacePath, collections) => {
  fs.mkdirSync(workspacePath, { recursive: true });
  fs.writeFileSync(path.join(workspacePath, 'workspace.yml'), yaml.dump({
    opencollection: '1.0.0',
    info: { name: path.basename(workspacePath), type: 'workspace' },
    collections,
    specs: [],
    docs: ''
  }), 'utf8');
};

const getHandler = (channel, workspaceWatcher = null) => {
  registerWorkspaceIpc(mainWindow, workspaceWatcher);
  return mockHandlers.get(channel);
};

const setMountedSession = (collectionPath) => {
  mockSession = {
    collectionPath,
    collectionUid: generateCollectionUid(collectionPath),
    state: 'mounted'
  };
};

const createDurableCrashState = ({
  workspacePath,
  workspaceUid,
  collectionPath,
  renameRoot = false,
  commitConfig = false,
  startDeletion = false
}) => {
  const operationId = randomUUID();
  const collectionUid = generateCollectionUid(collectionPath);
  const originalContent = fs.readFileSync(path.join(workspacePath, 'workspace.yml'), 'utf8');
  const originalConfig = yaml.load(originalContent);
  const persistedEntry = originalConfig.collections[0];
  const updatedContent = generateYamlContent({ ...originalConfig, collections: [] });
  const rootStats = fs.lstatSync(collectionPath, { bigint: true });
  const parentPath = path.dirname(collectionPath);
  const parentStats = fs.lstatSync(parentPath, { bigint: true });
  const marker = {
    name: `.bruno-delete-marker-${operationId}`,
    content: `crash-proof-${operationId}`
  };
  marker.digest = createHash('sha256').update(marker.content).digest('hex');
  fs.writeFileSync(path.join(collectionPath, marker.name), marker.content);

  const quarantinePath = path.join(parentPath, `.bruno-delete-${operationId}`);
  const manifest = {
    version: MANIFEST_VERSION,
    operationId,
    phase: 'prepared',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    manifestPath: `${quarantinePath}.json`,
    workspace: { uid: workspaceUid, path: workspacePath },
    config: {
      beforeRevision: getWorkspaceConfigRevision(originalContent),
      afterRevision: getWorkspaceConfigRevision(updatedContent)
    },
    collection: {
      uid: collectionUid,
      persistedEntry
    },
    root: {
      originalPath: collectionPath,
      quarantinePath,
      identity: {
        dev: rootStats.dev.toString(),
        ino: rootStats.ino.toString(),
        parentPath,
        parentDev: parentStats.dev.toString(),
        parentIno: parentStats.ino.toString()
      },
      marker: { name: marker.name, digest: marker.digest }
    }
  };
  const journal = new WorkspaceReferenceJournal({
    storagePath: path.join(mockUserDataPath, 'workspace-reference-journal.json')
  });
  journal.initializeKnownWorkspaces([workspacePath]);
  journal.beginDeletion(manifest);
  journal.persistDeletion(manifest);

  if (renameRoot) {
    fs.renameSync(collectionPath, quarantinePath);
    const quarantineStats = fs.lstatSync(quarantinePath, { bigint: true });
    manifest.root.quarantineIdentity = {
      dev: quarantineStats.dev.toString(),
      ino: quarantineStats.ino.toString(),
      birthtimeNs: quarantineStats.birthtimeNs.toString()
    };
    manifest.phase = 'quarantined';
    manifest.updatedAt = new Date().toISOString();
    journal.persistDeletion(manifest);
  }
  if (commitConfig) {
    fs.writeFileSync(path.join(workspacePath, 'workspace.yml'), updatedContent);
  }
  if (startDeletion) {
    if (!renameRoot || !commitConfig) throw new Error('Deletion crash state requires quarantine and config commit');
    manifest.phase = 'deleting';
    manifest.updatedAt = new Date().toISOString();
    journal.persistDeletion(manifest);
  }
  return { manifest, quarantinePath };
};

const getLifecycleEvents = () => mockSend.mock.calls.filter(([channel]) => (
  channel === 'main:collection-mount-invalidated'
  || channel === 'main:collection-watcher-recovery-required'
  || channel === 'main:collection-watcher-recovery-failed'
));

describe('workspace collection removal safety', () => {
  let root;
  let workspacePath;
  let collectionPath;
  let workspaceUid;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bruno-workspace-removal-'));
    mockUserDataPath = path.join(root, 'user-data');
    fs.mkdirSync(mockUserDataPath);
    workspacePath = path.join(root, 'workspace');
    collectionPath = path.join(root, 'collection');
    fs.mkdirSync(workspacePath);
    workspaceUid = getWorkspaceUid(workspacePath);

    mockHandlers.clear();
    mockHandle.mockClear();
    mockOn.mockClear();
    mockSend.mockClear();
    mockLastOpenedWorkspacePaths = [];
    mockLastOpenedWorkspaceError = null;
    mockDefaultWorkspacePath = null;
    mockSession = null;
    mockTeardownSequence = 0;
    mockCompletedTeardownTokens.clear();
    mockAllowCollectionRemount.mockClear();
    mockAuthorizeCollectionSession.mockClear();
    mockBeginCollectionTeardown.mockClear();
    mockCompleteCollectionTeardown.mockClear();
    mockFailCollectionTeardown.mockClear();
    mockGetCollectionSession.mockClear();
    mockUnregisterCollectionSession.mockClear();
    mockWaitForCollectionOperations.mockReset().mockResolvedValue(undefined);
    mockGetCollectionWorkspaces.mockReset().mockReturnValue([]);
    mockHasCollectionWorkspace.mockReset().mockReturnValue(false);
    mockRegisterCollectionWorkspace.mockReset().mockReturnValue(mockWorkspaceCapability);
    mockResolveCollectionWorkspaceCapability.mockReset().mockReturnValue(mockWorkspaceCapability);
    mockUnregisterCollectionWorkspace.mockReset().mockReturnValue(true);
    mockUnmount.mockReset().mockResolvedValue(false);
    mockClearCollectionIndex.mockClear();
    mockRemoveCollectionWatcher.mockReset().mockResolvedValue(undefined);
    mockGetCollectionConfigFile.mockReset().mockResolvedValue({ name: 'Collection' });
    mockClearBrunoConfig.mockClear();
    mockClearRequestUids.mockClear();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
  });

  test('removes a persisted missing collection without a collection session or collection filesystem access', async () => {
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Missing', path: collectionPath }]);
    const lstat = jest.spyOn(fs.promises, 'lstat');
    const handler = getHandler('renderer:remove-collection-from-workspace');

    await expect(handler(null, workspaceUid, workspacePath, collectionPath)).resolves.toBe(true);

    expect(readWorkspaceConfig(workspacePath).collections).toEqual([]);
    expect(mockBeginCollectionTeardown).not.toHaveBeenCalled();
    expect(mockWaitForCollectionOperations).not.toHaveBeenCalled();
    expect(lstat).not.toHaveBeenCalledWith(collectionPath, expect.anything());
    expect(getLifecycleEvents()).toEqual([]);
  });

  test('rejects a path that is not the exact persisted workspace entry without emitting lifecycle events', async () => {
    const persistedPath = path.join(root, 'persisted-collection');
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Persisted', path: persistedPath }]);
    const handler = getHandler('renderer:remove-collection-from-workspace');

    await expect(handler(null, workspaceUid, workspacePath, collectionPath)).rejects.toThrow(
      'not registered in the selected workspace'
    );

    expect(readWorkspaceConfig(workspacePath).collections).toHaveLength(1);
    expect(mockBeginCollectionTeardown).not.toHaveBeenCalled();
    expect(getLifecycleEvents()).toEqual([]);
  });

  test('validates collection removal options before touching workspace state', async () => {
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    const handler = getHandler('renderer:remove-collection-from-workspace');

    await expect(handler(null, workspaceUid, workspacePath, collectionPath, {
      deleteFiles: 'true'
    })).rejects.toThrow('deleteFiles option must be a boolean');

    expect(readWorkspaceConfig(workspacePath).collections).toHaveLength(1);
    expect(mockBeginCollectionTeardown).not.toHaveBeenCalled();
  });

  test('binds an open collection added through a workspace-relative path to the selected workspace', async () => {
    fs.mkdirSync(collectionPath);
    writeWorkspaceConfigFile(workspacePath, []);
    setMountedSession(collectionPath);
    const handler = getHandler('renderer:add-collection-to-workspace');

    await expect(handler(null, workspacePath, {
      name: 'Collection',
      path: path.relative(workspacePath, collectionPath)
    })).resolves.toEqual(expect.any(Array));

    expect(mockRegisterCollectionWorkspace).toHaveBeenCalledWith(generateCollectionUid(collectionPath), {
      workspaceUid,
      workspacePath
    });
  });

  test('rejects filesystem deletion when an unopened known workspace has a persisted shared reference', async () => {
    const otherWorkspacePath = path.join(root, 'other-workspace');
    fs.mkdirSync(collectionPath);
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    writeWorkspaceConfigFile(otherWorkspacePath, [{ name: 'Shared', path: collectionPath }]);
    mockLastOpenedWorkspacePaths = [workspacePath, otherWorkspacePath];
    setMountedSession(collectionPath);
    const handler = getHandler('renderer:remove-collection-from-workspace');

    await expect(handler(
      null,
      workspaceUid,
      workspacePath,
      collectionPath,
      { deleteFiles: true }
    )).rejects.toThrow('still used by another workspace');

    expect(fs.existsSync(collectionPath)).toBe(true);
    expect(readWorkspaceConfig(workspacePath).collections).toHaveLength(1);
    expect(mockBeginCollectionTeardown).not.toHaveBeenCalled();
    expect(mockGetCollectionWorkspaces).toHaveReturnedWith([]);
    expect(getLifecycleEvents()).toEqual([]);
  });

  test('rejects filesystem deletion when another workspace references a nested collection', async () => {
    const nestedCollectionPath = path.join(collectionPath, 'nested-collection');
    const otherWorkspacePath = path.join(root, 'other-workspace');
    fs.mkdirSync(nestedCollectionPath, { recursive: true });
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    writeWorkspaceConfigFile(otherWorkspacePath, [{ name: 'Nested', path: nestedCollectionPath }]);
    mockLastOpenedWorkspacePaths = [workspacePath, otherWorkspacePath];
    setMountedSession(collectionPath);
    const handler = getHandler('renderer:remove-collection-from-workspace');

    await expect(handler(
      null,
      workspaceUid,
      workspacePath,
      collectionPath,
      { deleteFiles: true }
    )).rejects.toThrow('still used by another workspace');

    expect(fs.existsSync(collectionPath)).toBe(true);
    expect(fs.existsSync(nestedCollectionPath)).toBe(true);
    expect(readWorkspaceConfig(workspacePath).collections).toHaveLength(1);
    expect(mockBeginCollectionTeardown).not.toHaveBeenCalled();
  });

  test('retains closed workspace ownership coverage across restart', async () => {
    const otherWorkspacePath = path.join(root, 'closed-workspace');
    fs.mkdirSync(collectionPath);
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    writeWorkspaceConfigFile(otherWorkspacePath, [{ name: 'Shared', path: collectionPath }]);

    registerWorkspaceIpc(mainWindow, null);
    const openWorkspace = mockHandlers.get('renderer:open-workspace');
    const closeWorkspace = mockHandlers.get('renderer:close-workspace');
    await openWorkspace(null, workspacePath);
    await openWorkspace(null, otherWorkspacePath);
    await closeWorkspace(null, workspacePath);
    await closeWorkspace(null, otherWorkspacePath);
    expect(mockLastOpenedWorkspacePaths).toEqual([]);

    // A fresh IPC registration loads only the durable index; both workspaces are closed.
    registerWorkspaceIpc(mainWindow, null);
    setMountedSession(collectionPath);
    const removeCollection = mockHandlers.get('renderer:remove-collection-from-workspace');
    await expect(removeCollection(
      null,
      workspaceUid,
      workspacePath,
      collectionPath,
      { deleteFiles: true }
    )).rejects.toThrow('still used by another workspace');

    expect(fs.existsSync(collectionPath)).toBe(true);
    expect(readWorkspaceConfig(workspacePath).collections).toHaveLength(1);
    expect(mockBeginCollectionTeardown).not.toHaveBeenCalled();
  });

  test('never authorizes a renderer-configured collection path for physical deletion', async () => {
    fs.mkdirSync(collectionPath);
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Renderer path', path: collectionPath }]);
    const handler = getHandler('renderer:remove-collection-from-workspace');

    await expect(handler(
      null,
      workspaceUid,
      workspacePath,
      collectionPath,
      { deleteFiles: true }
    )).rejects.toThrow('pre-existing authorized collection session');

    expect(mockAuthorizeCollectionSession).not.toHaveBeenCalled();
    expect(mockBeginCollectionTeardown).not.toHaveBeenCalled();
    expect(fs.existsSync(collectionPath)).toBe(true);
  });

  test('requires the trusted collection session to be pre-bound to the selected workspace', async () => {
    fs.mkdirSync(collectionPath);
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Renderer path', path: collectionPath }]);
    setMountedSession(collectionPath);
    mockResolveCollectionWorkspaceCapability.mockImplementationOnce(() => {
      throw new Error('Collection is not registered to this workspace');
    });
    const handler = getHandler('renderer:remove-collection-from-workspace');

    await expect(handler(
      null,
      workspaceUid,
      workspacePath,
      collectionPath,
      { deleteFiles: true }
    )).rejects.toThrow('not registered to this workspace');

    expect(mockRegisterCollectionWorkspace).not.toHaveBeenCalled();
    expect(mockBeginCollectionTeardown).not.toHaveBeenCalled();
    expect(fs.existsSync(collectionPath)).toBe(true);
  });

  test('rejects physical deletion when the collection contains the selected workspace', async () => {
    fs.mkdirSync(collectionPath);
    workspacePath = path.join(collectionPath, 'nested-workspace');
    workspaceUid = getWorkspaceUid(workspacePath);
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    setMountedSession(collectionPath);
    const handler = getHandler('renderer:remove-collection-from-workspace');

    await expect(handler(
      null,
      workspaceUid,
      workspacePath,
      collectionPath,
      { deleteFiles: true }
    )).rejects.toThrow('contains the selected workspace');

    expect(fs.existsSync(collectionPath)).toBe(true);
    expect(readWorkspaceConfig(workspacePath).collections).toHaveLength(1);
    expect(mockBeginCollectionTeardown).not.toHaveBeenCalled();
  });

  test('rejects physical deletion when the collection contains Bruno application state', async () => {
    collectionPath = path.join(root, 'application-state-parent');
    mockUserDataPath = path.join(collectionPath, 'user-data');
    fs.mkdirSync(mockUserDataPath, { recursive: true });
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    setMountedSession(collectionPath);
    const handler = getHandler('renderer:remove-collection-from-workspace');

    await expect(handler(
      null,
      workspaceUid,
      workspacePath,
      collectionPath,
      { deleteFiles: true }
    )).rejects.toThrow('contains Bruno application state');

    expect(fs.existsSync(collectionPath)).toBe(true);
    expect(readWorkspaceConfig(workspacePath).collections).toHaveLength(1);
    expect(mockBeginCollectionTeardown).not.toHaveBeenCalled();
  });

  test('rejects physical deletion when the collection contains another known workspace', async () => {
    const nestedWorkspacePath = path.join(collectionPath, 'nested-workspace');
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    writeWorkspaceConfigFile(nestedWorkspacePath, []);
    mockLastOpenedWorkspacePaths = [workspacePath, nestedWorkspacePath];
    setMountedSession(collectionPath);
    const handler = getHandler('renderer:remove-collection-from-workspace');

    await expect(handler(
      null,
      workspaceUid,
      workspacePath,
      collectionPath,
      { deleteFiles: true }
    )).rejects.toThrow('contains a known workspace');

    expect(fs.existsSync(nestedWorkspacePath)).toBe(true);
    expect(readWorkspaceConfig(workspacePath).collections).toHaveLength(1);
    expect(mockBeginCollectionTeardown).not.toHaveBeenCalled();
  });

  test('fails closed when any known workspace config cannot be covered', async () => {
    const unavailableWorkspacePath = path.join(root, 'unavailable-workspace');
    fs.mkdirSync(collectionPath);
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    mockLastOpenedWorkspacePaths = [workspacePath, unavailableWorkspacePath];
    setMountedSession(collectionPath);
    const handler = getHandler('renderer:remove-collection-from-workspace');

    await expect(handler(
      null,
      workspaceUid,
      workspacePath,
      collectionPath,
      { deleteFiles: true }
    )).rejects.toThrow('reference coverage is unknown');

    expect(fs.existsSync(collectionPath)).toBe(true);
    expect(readWorkspaceConfig(workspacePath).collections).toHaveLength(1);
    expect(mockBeginCollectionTeardown).not.toHaveBeenCalled();
    expect(getLifecycleEvents()).toEqual([]);
  });

  test('retains a migration coverage error when the first journal write fails transiently', async () => {
    fs.mkdirSync(collectionPath);
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    mockLastOpenedWorkspaceError = new Error('last-opened store unavailable');
    const journalPath = path.join(mockUserDataPath, 'workspace-reference-journal.json');
    const originalRename = fs.renameSync.bind(fs);
    let injectFailure = true;
    jest.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
      if (injectFailure && destination === journalPath) {
        injectFailure = false;
        const error = new Error('journal temporarily unavailable');
        error.code = 'EIO';
        throw error;
      }
      return originalRename(source, destination);
    });
    setMountedSession(collectionPath);
    const handler = getHandler('renderer:remove-collection-from-workspace');
    mockLastOpenedWorkspaceError = null;

    await expect(handler(
      null,
      workspaceUid,
      workspacePath,
      collectionPath,
      { deleteFiles: true }
    )).rejects.toThrow('reference coverage is unknown');

    expect(fs.existsSync(collectionPath)).toBe(true);
    expect(readWorkspaceConfig(workspacePath).collections).toHaveLength(1);
    expect(mockBeginCollectionTeardown).not.toHaveBeenCalled();
  });

  test('uses persisted remaining references for session disposal and the full workspace identity', async () => {
    const otherWorkspacePath = path.join(root, 'other-workspace');
    fs.mkdirSync(collectionPath);
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    writeWorkspaceConfigFile(otherWorkspacePath, [{ name: 'Shared', path: collectionPath }]);
    mockLastOpenedWorkspacePaths = [workspacePath, otherWorkspacePath];
    setMountedSession(collectionPath);
    const collectionUid = generateCollectionUid(collectionPath);
    const handler = getHandler('renderer:remove-collection-from-workspace');

    await expect(handler(null, workspaceUid, workspacePath, collectionPath)).resolves.toBe(true);

    expect(mockRegisterCollectionWorkspace).toHaveBeenCalledWith(collectionUid, {
      workspaceUid,
      workspacePath
    });
    expect(mockUnregisterCollectionWorkspace).toHaveBeenCalledWith(collectionUid, mockWorkspaceCapability);
    expect(mockClearCollectionIndex).not.toHaveBeenCalled();
    expect(mockUnregisterCollectionSession).not.toHaveBeenCalled();
    expect(mockAllowCollectionRemount).toHaveBeenCalledWith(
      collectionPath,
      collectionUid,
      mockCompleteCollectionTeardown.mock.calls[0][0]
    );
    expect(readWorkspaceConfig(workspacePath).collections).toEqual([]);
    expect(getLifecycleEvents().map(([channel]) => channel)).toEqual([
      'main:collection-watcher-recovery-required'
    ]);
  });

  test('acquires teardown and drains active operation leases before cleanup or lifecycle events', async () => {
    fs.mkdirSync(collectionPath);
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    setMountedSession(collectionPath);
    let releaseOperations;
    const operationsDrained = new Promise((resolve) => {
      releaseOperations = resolve;
    });
    mockWaitForCollectionOperations.mockReturnValueOnce(operationsDrained);
    const handler = getHandler('renderer:remove-collection-from-workspace');

    const removal = handler(null, workspaceUid, workspacePath, collectionPath);
    while (mockWaitForCollectionOperations.mock.calls.length === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }

    const teardownToken = mockBeginCollectionTeardown.mock.results[0].value;
    expect(mockWaitForCollectionOperations).toHaveBeenCalledWith(teardownToken);
    expect(mockBeginCollectionTeardown.mock.invocationCallOrder[0])
      .toBeLessThan(mockWaitForCollectionOperations.mock.invocationCallOrder[0]);
    expect(mockUnmount).not.toHaveBeenCalled();
    expect(mockRemoveCollectionWatcher).not.toHaveBeenCalled();
    expect(getLifecycleEvents()).toEqual([]);
    expect(readWorkspaceConfig(workspacePath).collections).toHaveLength(1);

    releaseOperations();
    await expect(removal).resolves.toBe(true);
    expect(mockWaitForCollectionOperations.mock.invocationCallOrder[0])
      .toBeLessThan(mockUnmount.mock.invocationCallOrder[0]);
    expect(mockCompleteCollectionTeardown).toHaveBeenCalledWith(teardownToken);
  });

  test('honors a null teardown token without draining, cleaning, or changing metadata', async () => {
    fs.mkdirSync(collectionPath);
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    setMountedSession(collectionPath);
    mockBeginCollectionTeardown.mockReturnValueOnce(null);
    const handler = getHandler('renderer:remove-collection-from-workspace');

    await expect(handler(null, workspaceUid, workspacePath, collectionPath)).rejects.toThrow(
      'teardown ownership no longer matches'
    );

    expect(mockWaitForCollectionOperations).not.toHaveBeenCalled();
    expect(mockUnmount).not.toHaveBeenCalled();
    expect(mockRemoveCollectionWatcher).not.toHaveBeenCalled();
    expect(mockCompleteCollectionTeardown).not.toHaveBeenCalled();
    expect(mockFailCollectionTeardown).not.toHaveBeenCalled();
    expect(readWorkspaceConfig(workspacePath).collections).toHaveLength(1);
    expect(getLifecycleEvents()).toEqual([]);
  });

  test('fails closed when watcher teardown remains locked and emits only a correlated acquired-session failure', async () => {
    fs.mkdirSync(collectionPath);
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    setMountedSession(collectionPath);
    mockRemoveCollectionWatcher.mockRejectedValue(new Error('watcher locked'));
    const handler = getHandler('renderer:remove-collection-from-workspace');

    await expect(handler(null, workspaceUid, workspacePath, collectionPath)).rejects.toThrow(
      'Failed to safely detach'
    );

    expect(mockBeginCollectionTeardown).toHaveBeenCalledTimes(1);
    expect(mockWaitForCollectionOperations).toHaveBeenCalledWith(
      mockBeginCollectionTeardown.mock.results[0].value
    );
    expect(mockRemoveCollectionWatcher).toHaveBeenCalledTimes(2);
    expect(mockFailCollectionTeardown).toHaveBeenCalledWith(
      mockBeginCollectionTeardown.mock.results[0].value
    );
    expect(mockUnregisterCollectionWorkspace).toHaveBeenCalledWith(
      generateCollectionUid(collectionPath),
      mockWorkspaceCapability
    );
    expect(readWorkspaceConfig(workspacePath).collections).toHaveLength(1);
    expect(fs.existsSync(collectionPath)).toBe(true);
    const events = getLifecycleEvents();
    expect(events).toHaveLength(1);
    expect(events[0][0]).toBe('main:collection-watcher-recovery-failed');
    expect(events[0][1]).toEqual(expect.objectContaining({
      collectionUid: generateCollectionUid(collectionPath),
      collectionPathname: collectionPath,
      workspaceUid,
      removalId: expect.any(String),
      phase: 'teardown'
    }));
  });

  test('rolls back a collection rename failure before touching workspace config', async () => {
    fs.mkdirSync(collectionPath);
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    setMountedSession(collectionPath);
    const originalRename = fs.promises.rename.bind(fs.promises);
    jest.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
      if (source === collectionPath && path.basename(destination).startsWith('.bruno-delete-')) {
        const error = new Error('rename denied');
        error.code = 'EACCES';
        throw error;
      }
      return originalRename(source, destination);
    });
    const handler = getHandler('renderer:remove-collection-from-workspace');

    await expect(handler(
      null,
      workspaceUid,
      workspacePath,
      collectionPath,
      { deleteFiles: true }
    )).rejects.toThrow('rename denied');

    expect(fs.existsSync(collectionPath)).toBe(true);
    expect(readWorkspaceConfig(workspacePath).collections).toHaveLength(1);
    expect(mockAllowCollectionRemount).toHaveBeenCalledTimes(1);
    const events = getLifecycleEvents();
    expect(events.map(([channel]) => channel)).toEqual([
      'main:collection-watcher-recovery-required',
      'main:collection-watcher-recovery-failed'
    ]);
    expect(events[0][1].removalId).toBe(events[1][1].removalId);
  });

  test('retries transient Windows quarantine locks before committing workspace config', async () => {
    fs.mkdirSync(collectionPath);
    fs.writeFileSync(path.join(collectionPath, 'keep.txt'), 'keep');
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    setMountedSession(collectionPath);
    const originalRename = fs.promises.rename.bind(fs.promises);
    let quarantineAttempts = 0;
    jest.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
      if (source === collectionPath && path.basename(destination).startsWith('.bruno-delete-')) {
        quarantineAttempts++;
        if (quarantineAttempts < 3) {
          const error = new Error('root is temporarily locked');
          error.code = quarantineAttempts === 1 ? 'EPERM' : 'EBUSY';
          throw error;
        }
      }
      return originalRename(source, destination);
    });
    const handler = getHandler('renderer:remove-collection-from-workspace');

    await expect(handler(
      null,
      workspaceUid,
      workspacePath,
      collectionPath,
      { deleteFiles: true }
    )).resolves.toBe(true);

    expect(quarantineAttempts).toBe(3);
    expect(fs.existsSync(collectionPath)).toBe(false);
    expect(readWorkspaceConfig(workspacePath).collections).toEqual([]);
  });

  test('restores the exact config and collection identity when the config commit fails', async () => {
    fs.mkdirSync(collectionPath);
    fs.writeFileSync(path.join(collectionPath, 'keep.txt'), 'keep');
    const persistedEntry = { name: 'Collection', path: collectionPath, remote: 'https://example.test/repo.git' };
    writeWorkspaceConfigFile(workspacePath, [persistedEntry]);
    setMountedSession(collectionPath);
    const originalRename = fs.promises.rename.bind(fs.promises);
    let injected = false;
    jest.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
      if (!injected && path.basename(destination) === 'workspace.yml') {
        injected = true;
        const error = new Error('config replace failed');
        error.code = 'EIO';
        throw error;
      }
      return originalRename(source, destination);
    });
    const handler = getHandler('renderer:remove-collection-from-workspace');

    await expect(handler(
      null,
      workspaceUid,
      workspacePath,
      collectionPath,
      { deleteFiles: true }
    )).rejects.toThrow('config replace failed');

    expect(fs.readFileSync(path.join(collectionPath, 'keep.txt'), 'utf8')).toBe('keep');
    expect(readWorkspaceConfig(workspacePath).collections).toEqual([persistedEntry]);
    expect(mockAllowCollectionRemount).toHaveBeenCalledTimes(1);
  });

  test('repeats config rollback until the restored revision is durably synced', async () => {
    fs.mkdirSync(collectionPath);
    fs.writeFileSync(path.join(collectionPath, 'keep.txt'), 'keep');
    const persistedEntry = { name: 'Collection', path: collectionPath };
    writeWorkspaceConfigFile(workspacePath, [persistedEntry]);
    setMountedSession(collectionPath);
    const originalOpen = fs.promises.open.bind(fs.promises);
    let directorySyncAttempts = 0;
    jest.spyOn(fs.promises, 'open').mockImplementation(async (pathname, flags, mode) => {
      const handle = await originalOpen(pathname, flags, mode);
      if (pathname !== workspacePath) return handle;
      return {
        sync: async () => {
          directorySyncAttempts++;
          if (directorySyncAttempts <= 2) {
            const error = new Error('workspace directory sync failed');
            error.code = 'EIO';
            throw error;
          }
          return handle.sync();
        },
        close: handle.close.bind(handle)
      };
    });
    const handler = getHandler('renderer:remove-collection-from-workspace');

    await expect(handler(
      null,
      workspaceUid,
      workspacePath,
      collectionPath,
      { deleteFiles: true }
    )).rejects.toThrow('workspace directory sync failed');

    expect(directorySyncAttempts).toBe(3);
    expect(fs.readFileSync(path.join(collectionPath, 'keep.txt'), 'utf8')).toBe('keep');
    expect(readWorkspaceConfig(workspacePath).collections).toEqual([persistedEntry]);
    expect(mockAllowCollectionRemount).toHaveBeenCalledTimes(1);
  });

  test('holds the workspace lock through rollback before a concurrent config update commits', async () => {
    fs.mkdirSync(collectionPath);
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    setMountedSession(collectionPath);
    const originalRename = fs.promises.rename.bind(fs.promises);
    let releaseQuarantine;
    let quarantineStarted;
    const quarantineReached = new Promise((resolve) => {
      quarantineStarted = resolve;
    });
    const quarantineHeld = new Promise((resolve) => {
      releaseQuarantine = resolve;
    });
    let configFailureInjected = false;
    jest.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
      if (source === collectionPath && path.basename(destination).startsWith('.bruno-delete-')) {
        quarantineStarted();
        await quarantineHeld;
      }
      if (!configFailureInjected && path.basename(destination) === 'workspace.yml') {
        configFailureInjected = true;
        const error = new Error('config commit failed');
        error.code = 'EIO';
        throw error;
      }
      return originalRename(source, destination);
    });
    const handler = getHandler('renderer:remove-collection-from-workspace');

    const removal = handler(null, workspaceUid, workspacePath, collectionPath, { deleteFiles: true });
    await quarantineReached;
    let concurrentSettled = false;
    const concurrentUpdate = updateWorkspaceDocs(workspacePath, 'concurrent edit').then(() => {
      concurrentSettled = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(concurrentSettled).toBe(false);

    releaseQuarantine();
    await expect(removal).rejects.toThrow('config commit failed');
    await concurrentUpdate;

    const config = readWorkspaceConfig(workspacePath);
    expect(config.docs).toBe('concurrent edit');
    expect(config.collections).toHaveLength(1);
    expect(fs.existsSync(collectionPath)).toBe(true);
  });

  test('uses marker content proof when rename changes the reported directory inode', async () => {
    fs.mkdirSync(collectionPath);
    fs.writeFileSync(path.join(collectionPath, 'keep.txt'), 'keep');
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    setMountedSession(collectionPath);
    const originalRename = fs.promises.rename.bind(fs.promises);
    const originalLstat = fs.promises.lstat.bind(fs.promises);
    let quarantinePath;
    jest.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
      if (source === collectionPath && path.basename(destination).startsWith('.bruno-delete-')) {
        quarantinePath = destination;
      }
      return originalRename(source, destination);
    });
    jest.spyOn(fs.promises, 'lstat').mockImplementation(async (pathname, options) => {
      const stats = await originalLstat(pathname, options);
      if (pathname !== quarantinePath) return stats;
      return new Proxy(stats, {
        get(target, property) {
          if (property === 'ino') return target.ino + 1n;
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        }
      });
    });
    const handler = getHandler('renderer:remove-collection-from-workspace');

    await expect(handler(
      null,
      workspaceUid,
      workspacePath,
      collectionPath,
      { deleteFiles: true }
    )).resolves.toBe(true);

    expect(fs.existsSync(collectionPath)).toBe(false);
    expect(fs.existsSync(quarantinePath)).toBe(false);
    expect(readWorkspaceConfig(workspacePath).collections).toEqual([]);
  });

  test('retries deletion after a partial recursive removal deletes the operation marker', async () => {
    fs.mkdirSync(collectionPath);
    fs.writeFileSync(path.join(collectionPath, 'locked.txt'), 'locked');
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    setMountedSession(collectionPath);
    const originalUnlink = fs.promises.unlink.bind(fs.promises);
    let injected = false;
    let lockedFileAttempts = 0;
    jest.spyOn(fs.promises, 'unlink').mockImplementation(async (pathname) => {
      if (path.basename(pathname) === 'locked.txt') lockedFileAttempts++;
      if (!injected && path.basename(pathname) === 'locked.txt') {
        injected = true;
        const quarantinePath = path.dirname(pathname);
        const markerName = fs.readdirSync(quarantinePath).find((name) => name.startsWith('.bruno-delete-marker-'));
        fs.unlinkSync(path.join(quarantinePath, markerName));
        const error = new Error('locked child');
        error.code = 'EBUSY';
        throw error;
      }
      return originalUnlink(pathname);
    });
    const handler = getHandler('renderer:remove-collection-from-workspace');

    await expect(handler(
      null,
      workspaceUid,
      workspacePath,
      collectionPath,
      { deleteFiles: true }
    )).resolves.toBe(true);

    expect(lockedFileAttempts).toBe(2);
    expect(fs.existsSync(collectionPath)).toBe(false);
    expect(readWorkspaceConfig(workspacePath).collections).toEqual([]);
  });

  test('retries Windows locks on a nested tree entry without abandoning the quarantine', async () => {
    const nestedPath = path.join(collectionPath, 'nested');
    fs.mkdirSync(nestedPath, { recursive: true });
    fs.writeFileSync(path.join(nestedPath, 'locked.txt'), 'locked');
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    setMountedSession(collectionPath);
    const originalUnlink = fs.promises.unlink.bind(fs.promises);
    let lockedAttempts = 0;
    jest.spyOn(fs.promises, 'unlink').mockImplementation(async (pathname) => {
      if (path.basename(pathname) === 'locked.txt' && ++lockedAttempts < 3) {
        const error = new Error('nested file is locked');
        error.code = lockedAttempts === 1 ? 'EPERM' : 'EBUSY';
        throw error;
      }
      return originalUnlink(pathname);
    });
    const handler = getHandler('renderer:remove-collection-from-workspace');

    await expect(handler(
      null,
      workspaceUid,
      workspacePath,
      collectionPath,
      { deleteFiles: true }
    )).resolves.toBe(true);

    expect(lockedAttempts).toBe(3);
    expect(fs.existsSync(collectionPath)).toBe(false);
  });

  test('retries transient contention while revalidating quarantine ownership', async () => {
    const nestedPath = path.join(collectionPath, 'nested');
    fs.mkdirSync(nestedPath, { recursive: true });
    fs.writeFileSync(path.join(nestedPath, 'locked.txt'), 'locked');
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    setMountedSession(collectionPath);
    const originalRename = fs.promises.rename.bind(fs.promises);
    const originalUnlink = fs.promises.unlink.bind(fs.promises);
    const originalLstat = fs.promises.lstat.bind(fs.promises);
    let quarantinePath;
    let removalContentionInjected = false;
    let proofContentionInjected = false;
    let unlinkAttempts = 0;
    jest.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
      if (source === collectionPath && path.basename(destination).startsWith('.bruno-delete-')) {
        quarantinePath = destination;
      }
      return originalRename(source, destination);
    });
    jest.spyOn(fs.promises, 'unlink').mockImplementation(async (pathname) => {
      if (path.basename(pathname) === 'locked.txt') {
        unlinkAttempts++;
        if (!removalContentionInjected) {
          removalContentionInjected = true;
          const error = new Error('nested file is temporarily locked');
          error.code = 'EPERM';
          throw error;
        }
      }
      return originalUnlink(pathname);
    });
    jest.spyOn(fs.promises, 'lstat').mockImplementation(async (pathname, options) => {
      if (removalContentionInjected
        && !proofContentionInjected
        && pathname === quarantinePath
        && options?.bigint) {
        proofContentionInjected = true;
        const error = new Error('quarantine proof is temporarily busy');
        error.code = 'EBUSY';
        throw error;
      }
      return originalLstat(pathname, options);
    });
    const handler = getHandler('renderer:remove-collection-from-workspace');

    await expect(handler(
      null,
      workspaceUid,
      workspacePath,
      collectionPath,
      { deleteFiles: true }
    )).resolves.toBe(true);

    expect(proofContentionInjected).toBe(true);
    expect(unlinkAttempts).toBe(2);
    expect(fs.existsSync(collectionPath)).toBe(false);
  });

  test('resumes proof-preserving deletion after cleanup is interrupted', async () => {
    fs.mkdirSync(collectionPath);
    fs.writeFileSync(path.join(collectionPath, 'a-deleted-first.txt'), 'first');
    fs.writeFileSync(path.join(collectionPath, 'z-interrupted.txt'), 'second');
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    setMountedSession(collectionPath);
    const originalUnlink = fs.promises.unlink.bind(fs.promises);
    let interrupted = false;
    const unlink = jest.spyOn(fs.promises, 'unlink').mockImplementation(async (pathname) => {
      if (!interrupted && path.basename(pathname) === 'z-interrupted.txt') {
        interrupted = true;
        const error = new Error('cleanup interrupted');
        error.code = 'EIO';
        throw error;
      }
      return originalUnlink(pathname);
    });
    const handler = getHandler('renderer:remove-collection-from-workspace');

    let rejection;
    try {
      await handler(null, workspaceUid, workspacePath, collectionPath, { deleteFiles: true });
    } catch (error) {
      rejection = error;
    }
    expect(rejection).toEqual(expect.objectContaining({
      code: 'WORKSPACE_DELETION_RECOVERY_REQUIRED',
      retryable: true,
      recoveryId: expect.any(String)
    }));
    const quarantinePath = path.join(root, `.bruno-delete-${rejection.recoveryId}`);
    expect(fs.existsSync(path.join(quarantinePath, 'a-deleted-first.txt'))).toBe(false);
    expect(fs.readFileSync(path.join(quarantinePath, 'z-interrupted.txt'), 'utf8')).toBe('second');
    expect(fs.readdirSync(quarantinePath)).toContainEqual(expect.stringMatching(/^\.bruno-delete-marker-/));

    unlink.mockRestore();
    const retry = mockHandlers.get('renderer:retry-workspace-deletion');
    await expect(retry(null, rejection.recoveryId)).resolves.toEqual(expect.objectContaining({ success: true }));
    expect(fs.existsSync(quarantinePath)).toBe(false);
  });

  test('restores collection files when a workspace reference appears after config commit', async () => {
    const otherWorkspacePath = path.join(root, 'other-workspace');
    fs.mkdirSync(collectionPath);
    fs.writeFileSync(path.join(collectionPath, 'keep.txt'), 'keep');
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    writeWorkspaceConfigFile(otherWorkspacePath, []);
    mockLastOpenedWorkspacePaths = [workspacePath, otherWorkspacePath];
    setMountedSession(collectionPath);
    const workspaceWatcher = {
      removeWatcher: jest.fn(async () => {}),
      addWatcher: jest.fn(async () => {
        writeWorkspaceConfigFile(otherWorkspacePath, [{ name: 'Shared', path: collectionPath }]);
      })
    };
    const handler = getHandler('renderer:remove-collection-from-workspace', workspaceWatcher);

    await expect(handler(
      null,
      workspaceUid,
      workspacePath,
      collectionPath,
      { deleteFiles: true }
    )).rejects.toThrow('gained a workspace reference');

    expect(fs.readFileSync(path.join(collectionPath, 'keep.txt'), 'utf8')).toBe('keep');
    expect(readWorkspaceConfig(workspacePath).collections).toEqual([]);
    expect(readWorkspaceConfig(otherWorkspacePath).collections).toHaveLength(1);
    expect(mockAllowCollectionRemount).toHaveBeenCalledTimes(1);
    const getPending = mockHandlers.get('renderer:get-pending-workspace-deletions');
    await expect(getPending()).resolves.toEqual([]);
  });

  test('recovers a crash after the prepared manifest but before quarantine rename', async () => {
    fs.mkdirSync(collectionPath);
    fs.writeFileSync(path.join(collectionPath, 'keep.txt'), 'keep');
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    const { manifest } = createDurableCrashState({ workspacePath, workspaceUid, collectionPath });

    registerWorkspaceIpc(mainWindow, null);
    const getPending = mockHandlers.get('renderer:get-pending-workspace-deletions');
    await expect(getPending()).resolves.toEqual([]);

    expect(fs.readFileSync(path.join(collectionPath, 'keep.txt'), 'utf8')).toBe('keep');
    expect(fs.existsSync(path.join(collectionPath, manifest.root.marker.name))).toBe(false);
    expect(fs.existsSync(manifest.manifestPath)).toBe(false);
    expect(readWorkspaceConfig(workspacePath).collections).toHaveLength(1);
  });

  test('rolls back a crash after quarantine rename but before config commit', async () => {
    fs.mkdirSync(collectionPath);
    fs.writeFileSync(path.join(collectionPath, 'keep.txt'), 'keep');
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    const { manifest, quarantinePath } = createDurableCrashState({
      workspacePath,
      workspaceUid,
      collectionPath,
      renameRoot: true
    });
    await updateWorkspaceDocs(workspacePath, 'edited before recovery');

    registerWorkspaceIpc(mainWindow, null);
    const getPending = mockHandlers.get('renderer:get-pending-workspace-deletions');
    await expect(getPending()).resolves.toEqual([]);

    expect(fs.readFileSync(path.join(collectionPath, 'keep.txt'), 'utf8')).toBe('keep');
    expect(fs.existsSync(quarantinePath)).toBe(false);
    expect(fs.existsSync(manifest.manifestPath)).toBe(false);
    expect(readWorkspaceConfig(workspacePath).collections).toHaveLength(1);
    expect(readWorkspaceConfig(workspacePath).docs).toBe('edited before recovery');
  });

  test('completes forward after restart when a crash follows config commit', async () => {
    fs.mkdirSync(collectionPath);
    fs.writeFileSync(path.join(collectionPath, 'keep.txt'), 'keep');
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    const { manifest, quarantinePath } = createDurableCrashState({
      workspacePath,
      workspaceUid,
      collectionPath,
      renameRoot: true,
      commitConfig: true
    });

    registerWorkspaceIpc(mainWindow, null);
    const getPending = mockHandlers.get('renderer:get-pending-workspace-deletions');
    await expect(getPending()).resolves.toEqual([]);

    expect(fs.existsSync(collectionPath)).toBe(false);
    expect(fs.existsSync(quarantinePath)).toBe(false);
    expect(fs.existsSync(manifest.manifestPath)).toBe(false);
    expect(readWorkspaceConfig(workspacePath).collections).toEqual([]);
  });

  test('completes a restarted partial deletion after the operation marker was removed', async () => {
    fs.mkdirSync(collectionPath);
    fs.writeFileSync(path.join(collectionPath, 'keep.txt'), 'keep');
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    const { manifest, quarantinePath } = createDurableCrashState({
      workspacePath,
      workspaceUid,
      collectionPath,
      renameRoot: true,
      commitConfig: true,
      startDeletion: true
    });
    fs.unlinkSync(path.join(quarantinePath, manifest.root.marker.name));

    registerWorkspaceIpc(mainWindow, null);
    const getPending = mockHandlers.get('renderer:get-pending-workspace-deletions');
    await expect(getPending()).resolves.toEqual([]);

    expect(fs.existsSync(collectionPath)).toBe(false);
    expect(fs.existsSync(quarantinePath)).toBe(false);
    expect(fs.existsSync(manifest.manifestPath)).toBe(false);
    expect(readWorkspaceConfig(workspacePath).collections).toEqual([]);
  });

  test('retains quarantined files after restart when another workspace gained a reference', async () => {
    const otherWorkspacePath = path.join(root, 'other-workspace');
    fs.mkdirSync(collectionPath);
    fs.writeFileSync(path.join(collectionPath, 'keep.txt'), 'keep');
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    writeWorkspaceConfigFile(otherWorkspacePath, []);
    const { manifest, quarantinePath } = createDurableCrashState({
      workspacePath,
      workspaceUid,
      collectionPath,
      renameRoot: true,
      commitConfig: true
    });
    writeWorkspaceConfigFile(otherWorkspacePath, [{ name: 'Shared', path: collectionPath }]);
    mockLastOpenedWorkspacePaths = [workspacePath, otherWorkspacePath];

    registerWorkspaceIpc(mainWindow, null);
    const getPending = mockHandlers.get('renderer:get-pending-workspace-deletions');
    await expect(getPending()).resolves.toEqual([]);

    expect(fs.readFileSync(path.join(collectionPath, 'keep.txt'), 'utf8')).toBe('keep');
    expect(fs.existsSync(quarantinePath)).toBe(false);
    expect(fs.existsSync(manifest.manifestPath)).toBe(false);
    expect(readWorkspaceConfig(workspacePath).collections).toEqual([]);
    expect(readWorkspaceConfig(otherWorkspacePath).collections).toHaveLength(1);
  });

  test('retains quarantined files when a canonical-path reference appears under an aliased parent', async () => {
    const realContainerPath = path.join(root, 'real-container');
    const aliasedContainerPath = path.join(root, 'aliased-container');
    const nestedParentPath = path.join(realContainerPath, 'nested');
    const otherWorkspacePath = path.join(root, 'other-workspace');
    fs.mkdirSync(nestedParentPath, { recursive: true });
    fs.symlinkSync(realContainerPath, aliasedContainerPath, process.platform === 'win32' ? 'junction' : 'dir');
    collectionPath = path.join(aliasedContainerPath, 'nested', 'collection');
    fs.mkdirSync(collectionPath);
    fs.writeFileSync(path.join(collectionPath, 'keep.txt'), 'keep');
    const canonicalCollectionPath = fs.realpathSync(collectionPath);
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    writeWorkspaceConfigFile(otherWorkspacePath, []);
    const { manifest, quarantinePath } = createDurableCrashState({
      workspacePath,
      workspaceUid,
      collectionPath,
      renameRoot: true,
      commitConfig: true
    });
    writeWorkspaceConfigFile(otherWorkspacePath, [{ name: 'Shared', path: canonicalCollectionPath }]);
    mockLastOpenedWorkspacePaths = [workspacePath, otherWorkspacePath];

    registerWorkspaceIpc(mainWindow, null);
    const getPending = mockHandlers.get('renderer:get-pending-workspace-deletions');
    await expect(getPending()).resolves.toEqual([]);

    expect(fs.readFileSync(path.join(collectionPath, 'keep.txt'), 'utf8')).toBe('keep');
    expect(fs.existsSync(quarantinePath)).toBe(false);
    expect(fs.existsSync(manifest.manifestPath)).toBe(false);
    expect(readWorkspaceConfig(otherWorkspacePath).collections).toHaveLength(1);
  });

  test('retains quarantined files when a reference appears through a now-broken directory link', async () => {
    const otherWorkspacePath = path.join(root, 'other-workspace');
    const linkedCollectionPath = path.join(root, 'linked-collection');
    fs.mkdirSync(collectionPath);
    fs.writeFileSync(path.join(collectionPath, 'keep.txt'), 'keep');
    fs.symlinkSync(collectionPath, linkedCollectionPath, process.platform === 'win32' ? 'junction' : 'dir');
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    writeWorkspaceConfigFile(otherWorkspacePath, []);
    const { manifest, quarantinePath } = createDurableCrashState({
      workspacePath,
      workspaceUid,
      collectionPath,
      renameRoot: true,
      commitConfig: true
    });
    writeWorkspaceConfigFile(otherWorkspacePath, [{ name: 'Shared', path: linkedCollectionPath }]);
    mockLastOpenedWorkspacePaths = [workspacePath, otherWorkspacePath];

    registerWorkspaceIpc(mainWindow, null);
    const getPending = mockHandlers.get('renderer:get-pending-workspace-deletions');
    await expect(getPending()).resolves.toEqual([]);

    expect(fs.readFileSync(path.join(collectionPath, 'keep.txt'), 'utf8')).toBe('keep');
    expect(fs.existsSync(quarantinePath)).toBe(false);
    expect(fs.existsSync(manifest.manifestPath)).toBe(false);
    expect(readWorkspaceConfig(otherWorkspacePath).collections).toHaveLength(1);
  });

  test('rejects with a retry token and retains a durable tombstone after bounded deletion failure', async () => {
    fs.mkdirSync(collectionPath);
    fs.writeFileSync(path.join(collectionPath, 'keep.txt'), 'keep');
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    setMountedSession(collectionPath);
    const originalUnlink = fs.promises.unlink.bind(fs.promises);
    let lockedAttempts = 0;
    const unlink = jest.spyOn(fs.promises, 'unlink').mockImplementation(async (pathname) => {
      if (path.basename(pathname) === 'keep.txt') {
        lockedAttempts++;
        const error = new Error('tombstone busy');
        error.code = 'EBUSY';
        throw error;
      }
      return originalUnlink(pathname);
    });
    const workspaceWatcher = {
      removeWatcher: jest.fn(async () => {}),
      addWatcher: jest.fn(async () => {})
    };
    const handler = getHandler('renderer:remove-collection-from-workspace', workspaceWatcher);

    let rejection;
    try {
      await handler(null, workspaceUid, workspacePath, collectionPath, { deleteFiles: true });
    } catch (error) {
      rejection = error;
    }

    expect(rejection).toEqual(expect.objectContaining({
      code: 'WORKSPACE_DELETION_RECOVERY_REQUIRED',
      committed: true,
      retryable: true,
      recoveryId: expect.any(String)
    }));
    expect(rejection.message).toContain(rejection.recoveryId);
    expect(workspaceWatcher.removeWatcher).toHaveBeenCalledWith(workspacePath);
    expect(workspaceWatcher.addWatcher).toHaveBeenCalledWith(mainWindow, workspacePath);
    expect(lockedAttempts).toBe(4);
    expect(fs.existsSync(collectionPath)).toBe(false);
    expect(readWorkspaceConfig(workspacePath).collections).toEqual([]);
    expect(mockSend).not.toHaveBeenCalledWith(
      'main:workspace-config-updated',
      expect.anything(),
      expect.anything(),
      expect.anything()
    );

    const getPending = mockHandlers.get('renderer:get-pending-workspace-deletions');
    await expect(getPending()).resolves.toEqual([
      expect.objectContaining({
        recoveryId: rejection.recoveryId,
        phase: 'config-committed',
        retryable: true,
        collectionPath
      })
    ]);
    const tombstonePath = path.join(root, `.bruno-delete-${rejection.recoveryId}`);
    expect(fs.existsSync(tombstonePath)).toBe(true);
    expect(fs.existsSync(`${tombstonePath}.json`)).toBe(true);

    await updateWorkspaceDocs(workspacePath, 'edited while deletion was pending');
    unlink.mockRestore();
    const retry = mockHandlers.get('renderer:retry-workspace-deletion');
    await expect(retry(null, rejection.recoveryId)).resolves.toEqual({
      success: true,
      recovered: true,
      recoveryId: rejection.recoveryId
    });
    expect(mockSend).toHaveBeenCalledWith(
      'main:workspace-config-updated',
      workspacePath,
      workspaceUid,
      expect.objectContaining({ collections: [] })
    );
    expect(fs.existsSync(tombstonePath)).toBe(false);
    expect(fs.existsSync(`${tombstonePath}.json`)).toBe(false);
    expect(readWorkspaceConfig(workspacePath).docs).toBe('edited while deletion was pending');
  });

  test('retains retryable recovery state when the tombstone parent cannot be synced after deletion', async () => {
    fs.mkdirSync(collectionPath);
    fs.writeFileSync(path.join(collectionPath, 'keep.txt'), 'keep');
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    setMountedSession(collectionPath);
    const originalRename = fs.promises.rename.bind(fs.promises);
    const originalOpenSync = fs.openSync.bind(fs);
    let tombstonePath;
    let syncFailureInjected = false;
    jest.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
      if (source === collectionPath && path.basename(destination).startsWith('.bruno-delete-')) {
        tombstonePath = destination;
      }
      return originalRename(source, destination);
    });
    jest.spyOn(fs, 'openSync').mockImplementation((pathname, flags, mode) => {
      if (!syncFailureInjected
        && tombstonePath
        && pathname === root
        && !fs.existsSync(tombstonePath)) {
        syncFailureInjected = true;
        const error = new Error('parent fsync failed');
        error.code = 'EIO';
        throw error;
      }
      return originalOpenSync(pathname, flags, mode);
    });
    const handler = getHandler('renderer:remove-collection-from-workspace');

    let rejection;
    try {
      await handler(null, workspaceUid, workspacePath, collectionPath, { deleteFiles: true });
    } catch (error) {
      rejection = error;
    }

    expect(syncFailureInjected).toBe(true);
    expect(rejection).toEqual(expect.objectContaining({
      code: 'WORKSPACE_DELETION_RECOVERY_REQUIRED',
      committed: true,
      retryable: true,
      recoveryId: expect.any(String)
    }));
    expect(fs.existsSync(tombstonePath)).toBe(false);
    expect(fs.existsSync(`${tombstonePath}.json`)).toBe(true);

    const retry = mockHandlers.get('renderer:retry-workspace-deletion');
    await expect(retry(null, rejection.recoveryId)).resolves.toEqual({
      success: true,
      recovered: true,
      recoveryId: rejection.recoveryId
    });
    expect(fs.existsSync(`${tombstonePath}.json`)).toBe(false);
  });

  test('reports rollback failure and leaves a verified tombstone instead of overwriting the original path', async () => {
    fs.mkdirSync(collectionPath);
    fs.writeFileSync(path.join(collectionPath, 'keep.txt'), 'keep');
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    setMountedSession(collectionPath);
    mockAllowCollectionRemount.mockImplementationOnce(() => {
      throw new Error('Collection target changed before remount');
    });
    const originalRename = fs.promises.rename.bind(fs.promises);
    let configFailureInjected = false;
    let tombstonePath;
    jest.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
      if (source === collectionPath && path.basename(destination).startsWith('.bruno-delete-')) {
        tombstonePath = destination;
        return originalRename(source, destination);
      }
      if (!configFailureInjected && path.basename(destination) === 'workspace.yml') {
        configFailureInjected = true;
        const error = new Error('config commit failed');
        error.code = 'EIO';
        throw error;
      }
      if (source === tombstonePath && destination === collectionPath) {
        const error = new Error('rollback rename failed');
        error.code = 'EACCES';
        throw error;
      }
      return originalRename(source, destination);
    });
    const handler = getHandler('renderer:remove-collection-from-workspace');

    await expect(handler(
      null,
      workspaceUid,
      workspacePath,
      collectionPath,
      { deleteFiles: true }
    )).rejects.toThrow('could not be fully rolled back');

    expect(readWorkspaceConfig(workspacePath).collections).toHaveLength(1);
    expect(fs.existsSync(collectionPath)).toBe(false);
    expect(fs.readFileSync(path.join(tombstonePath, 'keep.txt'), 'utf8')).toBe('keep');
    const events = getLifecycleEvents();
    expect(events.map(([channel]) => channel)).toEqual([
      'main:collection-mount-invalidated',
      'main:collection-watcher-recovery-failed'
    ]);
    expect(events[0][1].rollbackFailed).toBe(true);
  });

  test('does not delete a replacement installed at the tombstone path', async () => {
    fs.mkdirSync(collectionPath);
    fs.writeFileSync(path.join(collectionPath, 'original.txt'), 'original');
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    setMountedSession(collectionPath);
    const originalRename = fs.promises.rename.bind(fs.promises);
    const originalUnlink = fs.promises.unlink.bind(fs.promises);
    const originalLstat = fs.promises.lstat.bind(fs.promises);
    const originalStats = fs.lstatSync(collectionPath, { bigint: true });
    let heldOriginalPath;
    let tombstonePath;
    jest.spyOn(fs.promises, 'lstat').mockImplementation(async (pathname, options) => {
      const stats = await originalLstat(pathname, options);
      if (!heldOriginalPath || pathname !== tombstonePath) return stats;
      return new Proxy(stats, {
        get(target, property) {
          if (property === 'dev') return originalStats.dev;
          if (property === 'ino') return originalStats.ino;
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        }
      });
    });
    jest.spyOn(fs.promises, 'unlink').mockImplementation(async (pathname) => {
      if (!heldOriginalPath && path.basename(pathname) === 'original.txt') {
        tombstonePath = path.dirname(pathname);
        heldOriginalPath = `${tombstonePath}-held`;
        await originalRename(tombstonePath, heldOriginalPath);
        await fs.promises.mkdir(tombstonePath);
        await fs.promises.writeFile(path.join(tombstonePath, 'replacement.txt'), 'replacement');
        const error = new Error('path replaced');
        error.code = 'EBUSY';
        throw error;
      }
      return originalUnlink(pathname);
    });
    const handler = getHandler('renderer:remove-collection-from-workspace');

    let rejection;
    try {
      await handler(null, workspaceUid, workspacePath, collectionPath, { deleteFiles: true });
    } catch (error) {
      rejection = error;
    }

    expect(rejection).toEqual(expect.objectContaining({
      code: 'WORKSPACE_DELETION_RECOVERY_REQUIRED',
      committed: true,
      retryable: false,
      recoveryId: expect.any(String)
    }));
    expect(tombstonePath).toBe(path.join(root, `.bruno-delete-${rejection.recoveryId}`));
    expect(fs.readFileSync(path.join(tombstonePath, 'replacement.txt'), 'utf8')).toBe('replacement');
    expect(fs.readFileSync(path.join(heldOriginalPath, 'original.txt'), 'utf8')).toBe('original');
    expect(readWorkspaceConfig(workspacePath).collections).toEqual([]);
    const getPending = mockHandlers.get('renderer:get-pending-workspace-deletions');
    await expect(getPending()).resolves.toEqual([
      expect.objectContaining({
        recoveryId: rejection.recoveryId,
        phase: 'conflict',
        retryable: false
      })
    ]);
  });

  test('fails closed when a nested deletion parent is swapped for a reparse target', async () => {
    const nestedPath = path.join(collectionPath, 'nested');
    const externalPath = path.join(root, 'external-protected-tree');
    fs.mkdirSync(nestedPath, { recursive: true });
    fs.mkdirSync(externalPath);
    fs.writeFileSync(path.join(nestedPath, 'owned.txt'), 'owned');
    fs.writeFileSync(path.join(externalPath, 'protected.txt'), 'protected');
    writeWorkspaceConfigFile(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    setMountedSession(collectionPath);
    const originalRmdir = fs.promises.rmdir.bind(fs.promises);
    let heldNestedPath;
    jest.spyOn(fs.promises, 'rmdir').mockImplementation(async (pathname) => {
      if (!heldNestedPath && path.basename(pathname) === 'nested') {
        heldNestedPath = `${pathname}-held`;
        fs.renameSync(pathname, heldNestedPath);
        fs.symlinkSync(externalPath, pathname, process.platform === 'win32' ? 'junction' : 'dir');
        const error = new Error('nested parent swapped');
        error.code = 'EBUSY';
        throw error;
      }
      return originalRmdir(pathname);
    });
    const handler = getHandler('renderer:remove-collection-from-workspace');

    let rejection;
    try {
      await handler(null, workspaceUid, workspacePath, collectionPath, { deleteFiles: true });
    } catch (error) {
      rejection = error;
    }

    expect(rejection).toBeInstanceOf(Error);
    expect(rejection.code).toBe('WORKSPACE_DELETION_RECOVERY_REQUIRED');
    expect(rejection.committed).toBe(true);
    expect(rejection.recoveryId).toEqual(expect.any(String));
    expect(rejection.retryable).toBe(false);
    expect(rejection.cause).toBeInstanceOf(Error);
    expect(rejection.cause.code).toBe('WORKSPACE_DELETION_INTEGRITY_ERROR');
    expect(rejection.cause.message).toContain('Collection deletion child changed');
    expect(fs.readFileSync(path.join(externalPath, 'protected.txt'), 'utf8')).toBe('protected');
    expect(fs.lstatSync(path.join(path.dirname(heldNestedPath), 'nested')).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(heldNestedPath)).toBe(true);
    const getPending = mockHandlers.get('renderer:get-pending-workspace-deletions');
    await expect(getPending()).resolves.toEqual([
      expect.objectContaining({
        recoveryId: rejection.recoveryId,
        phase: 'conflict',
        retryable: false
      })
    ]);
  });

  test('awaits workspace watcher removal before closing a workspace', async () => {
    let releaseWatcher;
    const watcherClosed = new Promise((resolve) => {
      releaseWatcher = resolve;
    });
    const workspaceWatcher = {
      removeWatcher: jest.fn(() => watcherClosed)
    };
    const handler = getHandler('renderer:close-workspace', workspaceWatcher);
    let settled = false;

    const closing = handler(null, workspacePath).then((result) => {
      settled = true;
      return result;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    releaseWatcher();
    await expect(closing).resolves.toEqual({ success: true });
    expect(workspaceWatcher.removeWatcher).toHaveBeenCalledWith(workspacePath);
  });
});
