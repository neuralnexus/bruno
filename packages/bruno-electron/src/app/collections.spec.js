const mockEmit = jest.fn();
const mockSnapshotSave = jest.fn(async () => true);
const mockRecoverInterruptedYmlMigration = jest.fn(async () => ({ recovered: false }));
const mockTransformBrunoConfigAfterRead = jest.fn(async (config) => config);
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

jest.mock('../utils/transformBrunoConfig', () => ({
  transformBrunoConfigAfterRead: (...args) => mockTransformBrunoConfigAfterRead(...args)
}));

jest.mock('../utils/workspace-config', () => ({
  getWorkspaceUid: jest.fn(() => 'workspace-uid')
}));

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const yaml = require('js-yaml');
const { generateCollectionUid } = require('../utils/common');
const {
  getCollectionSession,
  resetCollectionSessions
} = require('../services/collection-session-registry');
const {
  getCollectionWorkspaces,
  resetProcessEnvStore
} = require('../store/process-env');
const { openCollection } = require('./collections');

describe('ordinary collection open authorization', () => {
  let testRoot;
  let win;
  let watcher;

  const createCollection = (name = 'collection', configName = 'Collection') => {
    const collectionPath = path.join(testRoot, name);
    fs.mkdirSync(collectionPath);
    fs.writeFileSync(path.join(collectionPath, 'bruno.json'), JSON.stringify({
      name: configName,
      type: 'collection'
    }));
    fs.writeFileSync(path.join(collectionPath, 'request.bru'), 'meta {\n  type: http\n}\n');
    return collectionPath;
  };

  const openedRendererCalls = () => win.webContents.send.mock.calls.filter(
    ([channel]) => channel === 'main:collection-opened'
  );

  beforeEach(() => {
    resetCollectionSessions();
    resetProcessEnvStore();
    jest.clearAllMocks();
    mockRecoverInterruptedYmlMigration.mockResolvedValue({ recovered: false });
    mockTransformBrunoConfigAfterRead.mockImplementation(async (config) => config);
    mockSnapshotSave.mockResolvedValue(true);
    testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bruno-ordinary-open-'));
    mockUserDataPath = testRoot;
    win = { webContents: { send: jest.fn() } };
    watcher = { hasWatcher: jest.fn(() => false) };
  });

  afterEach(() => {
    resetCollectionSessions();
    resetProcessEnvStore();
    fs.rmSync(testRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  it('recovers with snapshot persistence before reading the collection config', async () => {
    const collectionPath = createCollection('recovering', 'Before recovery');
    const restoredSnapshot = { version: '0.0.1', collections: [], workspaces: [], extras: { devTools: { open: false } } };
    mockRecoverInterruptedYmlMigration.mockImplementationOnce(async (options) => {
      expect(options.collectionPathname).toBe(collectionPath);
      await options.restoreSnapshot(restoredSnapshot);
      fs.writeFileSync(path.join(collectionPath, 'bruno.json'), JSON.stringify({
        name: 'After recovery',
        type: 'collection'
      }));
      return { recovered: true, outcome: 'rolled-back' };
    });

    const result = await openCollection(win, watcher, collectionPath);

    expect(result.opened).toBe(true);
    expect(mockSnapshotSave).toHaveBeenCalledWith(restoredSnapshot);
    expect(openedRendererCalls()[0][3].name).toBe('After recovery');
    expect(openedRendererCalls()[0][4]).toEqual({
      silent: false,
      workspacePathname: null,
      workspaceUid: null,
      switchGeneration: null
    });
  });

  it('rejects symlink or junction collection roots without retaining a session', async () => {
    const targetPath = createCollection('target');
    const linkedPath = path.join(testRoot, 'linked');
    fs.symlinkSync(targetPath, linkedPath, process.platform === 'win32' ? 'junction' : 'dir');
    const uid = generateCollectionUid(linkedPath);

    const result = await openCollection(win, watcher, linkedPath, { dontSendDisplayErrors: true });

    expect(result.opened).toBe(false);
    expect(result.error).toMatch(/symbolic links|junctions/i);
    expect(getCollectionSession(uid)).toBeNull();
    expect(openedRendererCalls()).toHaveLength(0);
  });

  it('rejects a symlinked config and unregisters the newly created session', async () => {
    const collectionPath = path.join(testRoot, 'linked-config');
    const externalConfig = path.join(testRoot, 'external.json');
    fs.mkdirSync(collectionPath);
    fs.writeFileSync(externalConfig, JSON.stringify({ name: 'External', type: 'collection' }));
    fs.symlinkSync(externalConfig, path.join(collectionPath, 'bruno.json'), 'file');
    const uid = generateCollectionUid(collectionPath);

    const result = await openCollection(win, watcher, collectionPath, { dontSendDisplayErrors: true });

    expect(result.opened).toBe(false);
    expect(result.error).toMatch(/symbolic links|junctions/i);
    expect(getCollectionSession(uid)).toBeNull();
    expect(openedRendererCalls()).toHaveLength(0);
  });

  it('reasserts the registered root after reads and before emitting', async () => {
    const collectionPath = createCollection('replaceable');
    const originalPath = path.join(testRoot, 'original-root');
    const uid = generateCollectionUid(collectionPath);
    watcher.hasWatcher.mockImplementationOnce(() => {
      fs.renameSync(collectionPath, originalPath);
      fs.mkdirSync(collectionPath);
      fs.writeFileSync(path.join(collectionPath, 'bruno.json'), JSON.stringify({
        name: 'Replacement',
        type: 'collection'
      }));
      return false;
    });

    const result = await openCollection(win, watcher, collectionPath, { dontSendDisplayErrors: true });

    expect(result.opened).toBe(false);
    expect(result.error).toMatch(/changed/i);
    expect(openedRendererCalls()).toHaveLength(0);
    expect(mockEmit).not.toHaveBeenCalledWith('main:collection-opened', expect.anything());
    expect(getCollectionSession(uid)).toBeNull();
  });

  it('rejects config replacement after stats are read and before emitting', async () => {
    const collectionPath = createCollection('replaceable-config');
    const configPath = path.join(collectionPath, 'bruno.json');
    const replacementPath = path.join(collectionPath, '.replacement.json');
    const uid = generateCollectionUid(collectionPath);
    watcher.hasWatcher.mockImplementationOnce(() => {
      fs.writeFileSync(replacementPath, JSON.stringify({ name: 'Replacement', type: 'collection' }));
      fs.renameSync(replacementPath, configPath);
      return false;
    });

    const result = await openCollection(win, watcher, collectionPath, { dontSendDisplayErrors: true });

    expect(result.opened).toBe(false);
    expect(result.error).toMatch(/changed/i);
    expect(openedRendererCalls()).toHaveLength(0);
    expect(getCollectionSession(uid)).toBeNull();
  });

  it('reads a pinned config in bounded descriptor chunks and stops on concurrent growth', async () => {
    const collectionPath = createCollection('growing-config');
    const configPath = path.join(collectionPath, 'bruno.json');
    const uid = generateCollectionUid(collectionPath);
    const realOpen = fs.promises.open.bind(fs.promises);
    let grew = false;
    let maxReadLength = 0;
    let readCalls = 0;
    jest.spyOn(fs.promises, 'open').mockImplementation(async (pathname, flags, mode) => {
      const handle = await realOpen(pathname, flags, mode);
      if (path.resolve(pathname) !== path.resolve(configPath)) return handle;
      return {
        close: handle.close.bind(handle),
        read: async (buffer, offset, length, position) => {
          readCalls += 1;
          maxReadLength = Math.max(maxReadLength, length);
          const result = await handle.read(buffer, offset, length, position);
          if (!grew) {
            grew = true;
            fs.appendFileSync(configPath, 'x'.repeat(128 * 1024));
          }
          return result;
        },
        stat: handle.stat.bind(handle)
      };
    });

    const result = await openCollection(win, watcher, collectionPath, { dontSendDisplayErrors: true });

    expect(result.opened).toBe(false);
    expect(result.error).toMatch(/changed while it was being read/i);
    expect(grew).toBe(true);
    expect(maxReadLength).toBeLessThanOrEqual(64 * 1024);
    expect(readCalls).toBe(2);
    expect(getCollectionSession(uid)).toBeNull();
    expect(openedRendererCalls()).toHaveLength(0);
  });

  it.each([
    ['missing', []],
    ['duplicated', ['../workspace-collection', '../workspace-collection']]
  ])('rejects a collection that is %s in authoritative workspace.yml', async (_, configuredPaths) => {
    const collectionPath = createCollection('workspace-collection');
    const workspacePath = path.join(testRoot, 'workspace');
    fs.mkdirSync(workspacePath);
    fs.writeFileSync(path.join(workspacePath, 'workspace.yml'), yaml.dump({
      info: { name: 'Workspace', type: 'workspace' },
      collections: configuredPaths.map((configuredPath, index) => ({ name: `Collection ${index}`, path: configuredPath }))
    }));
    const uid = generateCollectionUid(collectionPath);

    const result = await openCollection(win, watcher, collectionPath, {
      workspacePath,
      workspaceUid: 'workspace-uid',
      switchGeneration: 9,
      dontSendDisplayErrors: true
    });

    expect(result.opened).toBe(false);
    expect(result.error).toMatch(/not registered|duplicate/i);
    expect(getCollectionSession(uid)).toBeNull();
    expect(getCollectionWorkspaces(uid)).toEqual([]);
    expect(openedRendererCalls()).toHaveLength(0);
  });

  it('propagates the originating workspace and switch generation to both events', async () => {
    const collectionPath = createCollection('workspace-collection');
    const workspacePath = path.join(testRoot, 'workspace');
    fs.mkdirSync(workspacePath);
    fs.writeFileSync(path.join(workspacePath, 'workspace.yml'), yaml.dump({
      info: { name: 'Workspace', type: 'workspace' },
      collections: [{ name: 'Collection', path: '../workspace-collection' }]
    }));

    const result = await openCollection(win, watcher, collectionPath, {
      workspacePath,
      workspaceUid: 'workspace-uid',
      switchGeneration: 41,
      silent: true
    });

    const eventOptions = {
      silent: true,
      workspacePathname: workspacePath,
      workspaceUid: 'workspace-uid',
      switchGeneration: 41
    };
    expect(result.opened).toBe(true);
    expect(openedRendererCalls()[0][4]).toEqual(eventOptions);
    expect(mockEmit).toHaveBeenCalledWith(
      'main:collection-opened',
      win,
      collectionPath,
      result.uid,
      expect.objectContaining({ name: 'Collection' }),
      eventOptions
    );
  });

  it('registers the pathless default workspace through the shared open primitive', async () => {
    const collectionPath = createCollection('default-workspace-collection');
    const result = await openCollection(win, watcher, collectionPath, {
      workspaceUid: 'default',
      switchGeneration: 42
    });

    expect(result.opened).toBe(true);
    expect(getCollectionWorkspaces(result.uid)).toEqual([
      expect.objectContaining({ workspacePath: null, workspaceUid: 'default' })
    ]);
    expect(openedRendererCalls()[0][4]).toEqual({
      silent: false,
      workspacePathname: null,
      workspaceUid: 'default',
      switchGeneration: 42
    });
  });
});
