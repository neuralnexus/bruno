const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let mockUserDataPath;
const mockStringifyRequestViaWorker = jest.fn();
const mockOpenApiToBruno = jest.fn();

jest.mock('electron', () => ({
  ipcMain: { handle: jest.fn() },
  app: { getPath: jest.fn(() => mockUserDataPath) },
  dialog: {}
}));
jest.mock('@usebruno/filestore', () => ({
  ...jest.requireActual('@usebruno/filestore'),
  stringifyRequestViaWorker: (...args) => mockStringifyRequestViaWorker(...args)
}));
jest.mock('@usebruno/converters', () => ({
  openApiToBruno: (...args) => mockOpenApiToBruno(...args)
}));
jest.mock('../utils/collection', () => ({
  getEnvVars: jest.fn(() => ({}))
}));
jest.mock('./network/cert-utils', () => ({
  getCertsAndProxyConfig: jest.fn()
}));
jest.mock('./network/axios-instance', () => ({
  makeAxiosInstance: jest.fn()
}));

const { ipcMain } = require('electron');
const registerOpenAPISyncIpc = require('./openapi-sync');
const { getCertsAndProxyConfig } = require('./network/cert-utils');
const { makeAxiosInstance } = require('./network/axios-instance');
const { generateCollectionUid } = require('../utils/common');
const processEnvStore = require('../store/process-env');
const collectionSessions = require('../services/collection-session-registry');

const WORKSPACE_A_UID = 'workspace-a';
const WORKSPACE_B_UID = 'workspace-b';
const MOUNT_BACKEND_TOKEN = Object.freeze(Object.create(null));
const { MAX_OPENAPI_SPEC_BYTES, MAX_OPENAPI_SPEC_DEPTH } = registerOpenAPISyncIpc._test;
const SPEC = {
  openapi: '3.0.0',
  info: { title: 'Pets', version: '1.0.0' },
  paths: { '/pets': { get: { responses: { 200: { description: 'ok' } } } } }
};
const SPEC_ITEM = {
  name: 'List pets',
  type: 'http-request',
  request: {
    method: 'GET',
    url: 'https://example.com/pets',
    params: [],
    headers: [],
    body: { mode: 'none' },
    auth: { mode: 'none' }
  }
};

describe('OpenAPI sync main-process scope leases', () => {
  let root;
  let collectionPath;
  let collectionUid;
  let workspaceAPath;
  let workspaceBPath;
  let workspaceACapability;
  let workspaceBCapability;

  const getHandler = (channel) => ipcMain.handle.mock.calls.find(([name]) => name === channel)?.[1];
  const workspaceContext = (workspaceUid = WORKSPACE_A_UID, workspacePathname = workspaceAPath) => ({
    workspaceUid,
    workspacePathname
  });
  const applyArgs = () => ({
    collectionUid,
    collectionPath,
    workspaceContext: workspaceContext(),
    addNewRequests: true,
    removeDeletedRequests: false,
    diff: {
      newSpec: SPEC,
      newSpecContent: JSON.stringify(SPEC),
      added: [{ id: 'GET:/pets', method: 'GET', path: '/pets', name: 'List pets' }],
      modified: [],
      removed: []
    }
  });
  const pauseNextStringify = () => {
    let release;
    let markStarted;
    const started = new Promise((resolve) => {
      markStarted = resolve;
    });
    mockStringifyRequestViaWorker.mockImplementationOnce(() => {
      markStarted();
      return new Promise((resolve) => {
        release = () => resolve('request-content');
      });
    });
    return { started, release: () => release() };
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bruno-openapi-scope-'));
    mockUserDataPath = path.join(root, 'user-data');
    collectionPath = path.join(root, 'collection');
    workspaceAPath = path.join(root, 'workspace-a');
    workspaceBPath = path.join(root, 'workspace-b');
    fs.mkdirSync(mockUserDataPath);
    fs.mkdirSync(collectionPath);
    fs.mkdirSync(workspaceAPath);
    fs.mkdirSync(workspaceBPath);
    fs.writeFileSync(path.join(collectionPath, 'bruno.json'), JSON.stringify({
      version: '1',
      name: 'lease-test',
      type: 'collection',
      openapi: [{ sourceUrl: 'https://example.com/openapi.json', groupBy: 'none' }]
    }, null, 2));

    collectionUid = generateCollectionUid(collectionPath);
    collectionSessions.authorizeCollectionSession(collectionPath, collectionUid);
    collectionSessions.completeCollectionMount(
      collectionSessions.beginCollectionMount(collectionPath, collectionUid, MOUNT_BACKEND_TOKEN)
    );
    workspaceACapability = processEnvStore.registerCollectionWorkspace(collectionUid, {
      workspacePath: workspaceAPath,
      workspaceUid: WORKSPACE_A_UID
    });
    workspaceBCapability = processEnvStore.registerCollectionWorkspace(collectionUid, {
      workspacePath: workspaceBPath,
      workspaceUid: WORKSPACE_B_UID
    });
    processEnvStore.selectCollectionWorkspace(collectionUid, workspaceACapability);

    mockStringifyRequestViaWorker.mockReset().mockResolvedValue('request-content');
    mockOpenApiToBruno.mockReset().mockReturnValue({ items: [SPEC_ITEM] });
    getCertsAndProxyConfig.mockReset().mockResolvedValue({});
    makeAxiosInstance.mockReset();
    ipcMain.handle.mockClear();
    registerOpenAPISyncIpc({});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    collectionSessions.resetCollectionSessions();
    processEnvStore.resetProcessEnvStore();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  it('rejects a paused sync when the selected workspace changes before the first write', async () => {
    const gate = pauseNextStringify();
    const sync = getHandler('renderer:apply-openapi-sync')(null, applyArgs());
    await gate.started;

    processEnvStore.selectCollectionWorkspace(collectionUid, workspaceBCapability);
    gate.release();

    await expect(sync).rejects.toThrow('workspace scope is no longer current');
    expect(fs.existsSync(path.join(collectionPath, 'List pets.bru'))).toBe(false);
  });

  it('allows an admitted paused sync to finish while teardown drains its lease', async () => {
    const gate = pauseNextStringify();
    const sync = getHandler('renderer:apply-openapi-sync')(null, applyArgs());
    await gate.started;

    const teardown = collectionSessions.beginCollectionTeardown(collectionPath, collectionUid);
    let drained = false;
    const drain = collectionSessions.waitForCollectionOperations(teardown).then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);
    gate.release();

    await expect(sync).resolves.toEqual({ success: true });
    await drain;
    collectionSessions.completeCollectionTeardown(teardown);
    expect(fs.readFileSync(path.join(collectionPath, 'List pets.bru'), 'utf8')).toBe('request-content');
  });

  it('rolls back every published file when the workspace changes after the first publication', async () => {
    const requestPath = path.join(collectionPath, 'List pets.bru');
    const originalRenameSync = fs.renameSync.bind(fs);
    let switched = false;
    jest.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      originalRenameSync(source, target);
      if (!switched && target === requestPath) {
        switched = true;
        processEnvStore.selectCollectionWorkspace(collectionUid, workspaceBCapability);
      }
    });

    await expect(getHandler('renderer:apply-openapi-sync')(null, applyArgs()))
      .rejects.toThrow('workspace scope is no longer current');

    expect(switched).toBe(true);
    expect(fs.existsSync(requestPath)).toBe(false);
    expect(fs.existsSync(path.join(mockUserDataPath, 'specs'))).toBe(false);
    const config = JSON.parse(fs.readFileSync(path.join(collectionPath, 'bruno.json'), 'utf8'));
    expect(config.openapi[0]).toEqual({
      sourceUrl: 'https://example.com/openapi.json',
      groupBy: 'none'
    });
  });

  it('surfaces rollback failure and preserves the original backup for recovery', async () => {
    const configPath = path.join(collectionPath, 'bruno.json');
    const originalConfig = fs.readFileSync(configPath, 'utf8');
    const originalRenameSync = fs.renameSync.bind(fs);
    let switched = false;
    jest.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
      if (target === configPath && path.basename(source).startsWith('backup-')) {
        throw new Error('injected rollback failure');
      }
      originalRenameSync(source, target);
      if (!switched && target === configPath && path.basename(source).startsWith('write-')) {
        switched = true;
        processEnvStore.selectCollectionWorkspace(collectionUid, workspaceBCapability);
      }
    });

    await expect(getHandler('renderer:update-openapi-sync-config')(null, {
      collectionUid,
      collectionPath,
      workspaceContext: workspaceContext(),
      config: { sourceUrl: 'https://example.com/replacement.json' }
    })).rejects.toThrow('rollback was incomplete');

    const transactionDirectory = fs.readdirSync(collectionPath)
      .find((name) => name.startsWith('.bruno-openapi-tx-'));
    expect(transactionDirectory).toBeTruthy();
    const backupName = fs.readdirSync(path.join(collectionPath, transactionDirectory))
      .find((name) => name.startsWith('backup-'));
    expect(backupName).toBeTruthy();
    expect(fs.readFileSync(path.join(collectionPath, transactionDirectory, backupName), 'utf8'))
      .toBe(originalConfig);
  });

  it('rejects a paused sync when the collection directory identity is replaced', async () => {
    const gate = pauseNextStringify();
    const sync = getHandler('renderer:apply-openapi-sync')(null, applyArgs());
    await gate.started;

    fs.renameSync(collectionPath, `${collectionPath}-original`);
    fs.mkdirSync(collectionPath);
    gate.release();

    await expect(sync).rejects.toThrow('changed');
    expect(fs.existsSync(path.join(collectionPath, 'List pets.bru'))).toBe(false);
  });

  it('rejects a paused sync when the workspace directory identity is replaced', async () => {
    const gate = pauseNextStringify();
    const sync = getHandler('renderer:apply-openapi-sync')(null, applyArgs());
    await gate.started;

    fs.renameSync(workspaceAPath, `${workspaceAPath}-original`);
    fs.mkdirSync(workspaceAPath);
    gate.release();

    await expect(sync).rejects.toThrow('changed');
    expect(fs.existsSync(path.join(collectionPath, 'List pets.bru'))).toBe(false);
  });

  it('commits a sync for the current mounted collection and workspace scope', async () => {
    await expect(getHandler('renderer:apply-openapi-sync')(null, applyArgs())).resolves.toEqual({ success: true });

    expect(fs.readFileSync(path.join(collectionPath, 'List pets.bru'), 'utf8')).toBe('request-content');
    const config = JSON.parse(fs.readFileSync(path.join(collectionPath, 'bruno.json'), 'utf8'));
    expect(config.openapi[0]).toEqual(expect.objectContaining({
      sourceUrl: 'https://example.com/openapi.json',
      lastSyncDate: expect.any(String),
      specHash: expect.any(String)
    }));
  });

  it('rejects local OpenAPI files outside the authorized collection', async () => {
    const outsideSpec = path.join(root, 'outside-openapi.json');
    fs.writeFileSync(outsideSpec, JSON.stringify(SPEC));

    await expect(getHandler('renderer:fetch-openapi-spec')(null, {
      collectionUid,
      collectionPath,
      workspaceContext: workspaceContext(),
      sourceUrl: outsideSpec
    })).resolves.toEqual(expect.objectContaining({
      error: expect.stringContaining('inside the authorized collection'),
      errorCode: 'UNAUTHORIZED_LOCAL_SPEC'
    }));
  });

  it('rejects oversized local OpenAPI files before parsing', async () => {
    const localSpec = path.join(collectionPath, 'oversized-openapi.json');
    fs.writeFileSync(localSpec, Buffer.alloc(MAX_OPENAPI_SPEC_BYTES + 1, 0x20));

    await expect(getHandler('renderer:fetch-openapi-spec')(null, {
      collectionUid,
      collectionPath,
      workspaceContext: workspaceContext(),
      sourceUrl: localSpec
    })).resolves.toEqual(expect.objectContaining({
      error: expect.stringContaining('25 MB limit'),
      errorCode: 'SPEC_TOO_LARGE'
    }));
  });

  it('rejects oversized remote OpenAPI responses from headers before reading the body', async () => {
    const destroy = jest.fn();
    const get = jest.fn().mockResolvedValue({
      data: { destroy },
      headers: { 'content-length': String(MAX_OPENAPI_SPEC_BYTES + 1) }
    });
    makeAxiosInstance.mockReturnValue({ get });

    await expect(getHandler('renderer:fetch-openapi-spec')(null, {
      collectionUid,
      collectionPath,
      workspaceContext: workspaceContext(),
      sourceUrl: 'https://example.com/oversized.json'
    })).resolves.toEqual(expect.objectContaining({
      error: expect.stringContaining('25 MB limit'),
      errorCode: 'SPEC_TOO_LARGE'
    }));
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith(expect.stringContaining('_='), expect.objectContaining({
      responseType: 'stream',
      maxContentLength: MAX_OPENAPI_SPEC_BYTES
    }));
  });

  it('rejects specs whose parsed structure exceeds the depth budget', async () => {
    const deepSpec = JSON.parse(JSON.stringify(SPEC));
    let cursor = deepSpec;
    for (let depth = 0; depth <= MAX_OPENAPI_SPEC_DEPTH; depth += 1) {
      cursor.nested = {};
      cursor = cursor.nested;
    }
    const localSpec = path.join(collectionPath, 'deep-openapi.json');
    fs.writeFileSync(localSpec, JSON.stringify(deepSpec));

    await expect(getHandler('renderer:fetch-openapi-spec')(null, {
      collectionUid,
      collectionPath,
      workspaceContext: workspaceContext(),
      sourceUrl: localSpec
    })).resolves.toEqual(expect.objectContaining({
      error: expect.stringContaining('maximum depth'),
      errorCode: 'SPEC_TOO_COMPLEX'
    }));
  });

  it('rejects endpoint deletion through a symlinked parent', async () => {
    const outsideDirectory = path.join(root, 'outside-endpoints');
    const outsideEndpoint = path.join(outsideDirectory, 'outside.bru');
    const linkedDirectory = path.join(collectionPath, 'linked-endpoints');
    fs.mkdirSync(outsideDirectory);
    fs.writeFileSync(outsideEndpoint, 'outside-content');
    fs.symlinkSync(outsideDirectory, linkedDirectory, process.platform === 'win32' ? 'junction' : 'dir');

    await expect(getHandler('renderer:delete-endpoints')(null, {
      collectionUid,
      collectionPath,
      workspaceContext: workspaceContext(),
      endpoints: [{ pathname: path.join(linkedDirectory, 'outside.bru') }]
    })).rejects.toThrow('Symbolic links or junctions are not allowed');
    expect(fs.readFileSync(outsideEndpoint, 'utf8')).toBe('outside-content');
  });

  it('rejects spoofed collection and workspace aliases before reading or mutating', async () => {
    const collectionAlias = path.join(root, 'collection-alias');
    const workspaceAlias = path.join(root, 'workspace-alias');
    fs.symlinkSync(collectionPath, collectionAlias, process.platform === 'win32' ? 'junction' : 'dir');
    fs.symlinkSync(workspaceAPath, workspaceAlias, process.platform === 'win32' ? 'junction' : 'dir');

    await expect(getHandler('renderer:read-openapi-spec')(null, {
      collectionUid,
      collectionPath: collectionAlias,
      workspaceContext: workspaceContext()
    })).rejects.toThrow('changed');
    await expect(getHandler('renderer:update-openapi-sync-config')(null, {
      collectionUid,
      collectionPath,
      workspaceContext: workspaceContext(WORKSPACE_A_UID, workspaceAlias),
      config: { sourceUrl: 'https://attacker.invalid/openapi.json' }
    })).rejects.toThrow('not registered to this workspace');

    const config = JSON.parse(fs.readFileSync(path.join(collectionPath, 'bruno.json'), 'utf8'));
    expect(config.openapi[0].sourceUrl).toBe('https://example.com/openapi.json');
  });

  it('requires explicit workspace context for every mutating handler', async () => {
    await expect(getHandler('renderer:delete-endpoints')(null, {
      collectionUid,
      collectionPath,
      endpoints: []
    })).rejects.toThrow('Workspace context is required');
  });
});
