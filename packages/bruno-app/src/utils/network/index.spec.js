const {
  ensureWsConnection,
  fetchGqlSchema,
  getActiveWorkspaceContext,
  getActiveWsConnectionContext,
  queueWsMessage,
  sendNetworkRequest,
  startGrpcRequest,
  startWsConnection
} = require('./index');
const { advanceWorkspaceSwitchGeneration } = require('providers/ReduxStore/workspace-switch-generation');

const collection = {
  uid: 'shared-collection',
  pathname: '/collections/shared',
  mountGeneration: 1,
  items: []
};
const environment = { uid: 'environment' };
const runtimeVariables = { runtime: 'value' };
const item = {
  uid: 'request',
  type: 'http-request',
  request: { url: 'https://example.com' },
  settings: { timeout: 1000 }
};
const wsItem = {
  ...item,
  uid: 'ws-request',
  type: 'ws-request',
  request: { url: 'wss://example.com', body: { mode: 'ws', ws: [] } },
  settings: { timeout: 1000, keepAliveInterval: 0 }
};

const workspaces = [
  {
    uid: 'workspace-a',
    pathname: '/workspaces/a',
    collections: [{ path: collection.pathname }],
    workspaceCapability: { canonicalPath: '/private/workspaces/a' }
  },
  {
    uid: 'workspace-b',
    pathname: '/workspaces/b',
    collections: [{ path: collection.pathname }],
    canonicalPath: '/private/workspaces/b'
  }
];

const workspaceState = (activeWorkspaceUid) => ({
  collections: {
    collections: [collection],
    mountGenerations: { [collection.uid]: collection.mountGeneration }
  },
  workspaces: {
    activeWorkspaceUid,
    workspaces
  }
});

describe('request workspace context', () => {
  beforeEach(() => {
    window.ipcRenderer = {
      invoke: jest.fn().mockResolvedValue({
        success: true,
        data: {},
        headers: {},
        status: 200,
        statusText: 'OK',
        timeline: []
      })
    };
  });

  it.each([
    ['workspace-a', '/workspaces/a'],
    ['workspace-b', '/workspaces/b']
  ])('builds only the active shared workspace %s reference', (workspaceUid, workspacePathname) => {
    expect(getActiveWorkspaceContext(workspaceState(workspaceUid))).toEqual({
      workspaceUid,
      workspacePathname
    });
  });

  it.each(['default', 'scratch-workspace'])('preserves a UID-only %s context', (workspaceUid) => {
    expect(getActiveWorkspaceContext({
      workspaces: {
        activeWorkspaceUid: workspaceUid,
        workspaces: [{ uid: workspaceUid }]
      }
    })).toEqual({ workspaceUid });
  });

  it('passes current A/B context in the positional request IPC forms', async () => {
    const workspaceAContext = getActiveWorkspaceContext(workspaceState('workspace-a'));
    await sendNetworkRequest(item, collection, environment, runtimeVariables, workspaceAContext);

    expect(window.ipcRenderer.invoke).toHaveBeenLastCalledWith(
      'send-http-request',
      item,
      collection,
      environment,
      runtimeVariables,
      { workspaceUid: 'workspace-a', workspacePathname: '/workspaces/a' }
    );

    const workspaceBContext = getActiveWorkspaceContext(workspaceState('workspace-b'));
    await fetchGqlSchema('https://example.com/graphql', environment, item, collection, workspaceBContext);

    expect(window.ipcRenderer.invoke).toHaveBeenLastCalledWith(
      'fetch-gql-schema',
      'https://example.com/graphql',
      environment,
      item,
      collection,
      { workspaceUid: 'workspace-b', workspacePathname: '/workspaces/b' }
    );
  });

  it('adds workspaceContext to the gRPC payload', async () => {
    await startGrpcRequest(
      item,
      collection,
      environment,
      runtimeVariables,
      getActiveWorkspaceContext(workspaceState('workspace-a'))
    );

    expect(window.ipcRenderer.invoke).toHaveBeenLastCalledWith(
      'grpc:start-connection',
      expect.objectContaining({
        workspaceContext: {
          workspaceUid: 'workspace-a',
          workspacePathname: '/workspaces/a'
        }
      })
    );
  });

  it('adds verified workspace and collection session context to WebSocket start and queue payloads', async () => {
    const context = getActiveWsConnectionContext(workspaceState('workspace-a'), collection);
    await startWsConnection(wsItem, collection, environment, runtimeVariables, { connectOnly: true }, context);
    await queueWsMessage(wsItem, collection, environment, runtimeVariables, 0, context);

    const wsCalls = window.ipcRenderer.invoke.mock.calls.filter(([channel]) => (
      channel === 'renderer:ws:start-connection' || channel === 'renderer:ws:queue-message'
    ));
    expect(wsCalls).toHaveLength(2);
    for (const [, payload] of wsCalls) {
      expect(payload.workspaceContext).toEqual(expect.objectContaining({
        workspaceUid: 'workspace-a',
        workspacePathname: '/workspaces/a',
        switchGeneration: expect.any(Number),
        collectionUid: collection.uid,
        collectionPathname: collection.pathname,
        mountGeneration: 1
      }));
    }
  });

  it('does not reuse a shared request UID across workspaces', async () => {
    let status = 'disconnected';
    window.ipcRenderer.invoke = jest.fn((channel) => {
      if (channel === 'renderer:ws:connection-status') return Promise.resolve({ success: true, status });
      if (channel === 'renderer:ws:start-connection') {
        status = 'connected';
        return Promise.resolve({ success: true });
      }
      if (channel === 'renderer:ws:close-connection') {
        status = 'disconnected';
        return Promise.resolve({ success: true });
      }
      return Promise.resolve({ success: true });
    });

    const workspaceAContext = getActiveWsConnectionContext(workspaceState('workspace-a'), collection);
    await ensureWsConnection(wsItem, collection, environment, runtimeVariables, workspaceAContext);

    advanceWorkspaceSwitchGeneration();
    const workspaceBContext = getActiveWsConnectionContext(workspaceState('workspace-b'), collection);
    await ensureWsConnection(wsItem, collection, environment, runtimeVariables, workspaceBContext);

    const starts = window.ipcRenderer.invoke.mock.calls.filter(
      ([channel]) => channel === 'renderer:ws:start-connection'
    );
    expect(starts).toHaveLength(2);
    expect(starts[0][1].workspaceContext.workspaceUid).toBe('workspace-a');
    expect(starts[1][1].workspaceContext.workspaceUid).toBe('workspace-b');
    expect(window.ipcRenderer.invoke).toHaveBeenCalledWith('renderer:ws:close-connection', wsItem.uid);
  });

  it('closes and rejects a connection that becomes stale while connect is pending', async () => {
    const pendingItem = { ...wsItem, uid: 'pending-ws-request' };
    let resolveStart;
    let markStartCalled;
    const startCalled = new Promise((resolve) => { markStartCalled = resolve; });
    window.ipcRenderer.invoke = jest.fn((channel) => {
      if (channel === 'renderer:ws:connection-status') {
        return Promise.resolve({ success: true, status: 'disconnected' });
      }
      if (channel === 'renderer:ws:start-connection') {
        markStartCalled();
        return new Promise((resolve) => { resolveStart = resolve; });
      }
      if (channel === 'renderer:ws:close-connection') return Promise.resolve({ success: true });
      return Promise.resolve({ success: true });
    });

    const context = getActiveWsConnectionContext(workspaceState('workspace-a'), collection);
    const connecting = ensureWsConnection(pendingItem, collection, environment, runtimeVariables, context);
    await startCalled;
    advanceWorkspaceSwitchGeneration();
    resolveStart({ success: true });

    await expect(connecting).rejects.toThrow('became stale');
    expect(window.ipcRenderer.invoke).toHaveBeenCalledWith(
      'renderer:ws:close-connection',
      pendingItem.uid
    );
  });

  it('rejects a stale message context without queueing into the next workspace socket', async () => {
    const staleItem = { ...wsItem, uid: 'stale-message-request' };
    let status = 'disconnected';
    window.ipcRenderer.invoke = jest.fn((channel) => {
      if (channel === 'renderer:ws:connection-status') return Promise.resolve({ success: true, status });
      if (channel === 'renderer:ws:start-connection') {
        status = 'connected';
        return Promise.resolve({ success: true });
      }
      if (channel === 'renderer:ws:close-connection') {
        status = 'disconnected';
        return Promise.resolve({ success: true });
      }
      return Promise.resolve({ success: true });
    });
    const context = getActiveWsConnectionContext(workspaceState('workspace-a'), collection);
    await ensureWsConnection(staleItem, collection, environment, runtimeVariables, context);
    advanceWorkspaceSwitchGeneration();

    await expect(queueWsMessage(staleItem, collection, environment, runtimeVariables, 0, context))
      .rejects.toThrow('became stale');
    expect(window.ipcRenderer.invoke.mock.calls.some(
      ([channel]) => channel === 'renderer:ws:queue-message'
    )).toBe(false);
    expect(window.ipcRenderer.invoke).toHaveBeenCalledWith('renderer:ws:close-connection', staleItem.uid);
  });

  it.each([
    ['omitted', null, 'Active workspace context is required'],
    ['malformed', { workspaceUid: 'workspace-a', workspacePathname: null }, 'Active workspace context is invalid']
  ])('rejects a %s explicit context without invoking IPC', async (_name, workspaceContext, message) => {
    await expect(fetchGqlSchema('https://example.com/graphql', environment, item, collection, workspaceContext))
      .rejects.toThrow(message);
    expect(window.ipcRenderer.invoke).not.toHaveBeenCalled();
  });
});
