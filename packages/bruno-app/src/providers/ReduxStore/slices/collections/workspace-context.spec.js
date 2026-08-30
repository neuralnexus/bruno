jest.mock('@usebruno/schema', () => ({
  collectionSchema: { validate: () => Promise.resolve() },
  environmentSchema: { validate: () => Promise.resolve() },
  itemSchema: { validate: () => Promise.resolve() }
}));

jest.mock('react-hot-toast', () => ({
  __esModule: true,
  default: {
    custom: jest.fn(),
    error: jest.fn(),
    success: jest.fn()
  }
}));

const {
  OAUTH2_REQUEST_DISCARDED,
  fetchOauth2Credentials,
  generateGrpcurlCommand,
  loadGrpcMethodsFromReflection,
  refreshOauth2Credentials,
  runCollectionFolder
} = require('./actions');
const { advanceWorkspaceSwitchGeneration } = require('providers/ReduxStore/workspace-switch-generation');

const collection = {
  uid: 'shared-collection',
  pathname: '/collections/shared',
  activeEnvironmentUid: null,
  environments: [],
  runtimeVariables: {},
  brunoConfig: {},
  items: [],
  mountGeneration: 1
};

const grpcItem = {
  uid: 'grpc-request',
  type: 'grpc-request',
  request: {
    url: 'localhost:50051',
    auth: { mode: 'none' },
    body: {},
    headers: [],
    params: []
  }
};

const workspaces = [
  { uid: 'workspace-a', pathname: '/workspaces/a', collections: [{ path: collection.pathname }] },
  { uid: 'workspace-b', pathname: '/workspaces/b', collections: [{ path: collection.pathname }] }
];

const makeState = (activeWorkspaceUid, currentCollection = collection) => ({
  collections: { collections: [currentCollection], mountGenerations: { [collection.uid]: currentCollection.mountGeneration } },
  globalEnvironments: {
    activeGlobalEnvironmentUid: null,
    globalEnvironments: []
  },
  workspaces: {
    activeWorkspaceUid,
    workspaces
  }
});

describe('collection request IPC workspace context', () => {
  let activeWorkspaceUid;
  let currentCollection;
  let dispatch;
  let getState;

  beforeEach(() => {
    activeWorkspaceUid = 'workspace-a';
    currentCollection = collection;
    dispatch = jest.fn((action) => action);
    getState = jest.fn(() => makeState(activeWorkspaceUid, currentCollection));
    window.ipcRenderer = {
      invoke: jest.fn((channel) => {
        if (channel === 'renderer:fetch-oauth2-credentials' || channel === 'renderer:refresh-oauth2-credentials') {
          return Promise.resolve({
            collectionUid: collection.uid,
            credentials: { access_token: 'token' },
            credentialsId: 'credentials',
            url: 'https://example.com/token'
          });
        }
        return Promise.resolve({ success: true });
      })
    };
  });

  it('passes the current A/B context as the final runner argument for a shared collection', async () => {
    await runCollectionFolder(collection.uid, null, true, 0, null, [])(dispatch, getState);
    activeWorkspaceUid = 'workspace-b';
    await runCollectionFolder(collection.uid, null, true, 0, null, [])(dispatch, getState);

    const runnerCalls = window.ipcRenderer.invoke.mock.calls.filter(
      ([channel]) => channel === 'renderer:run-collection-folder'
    );
    expect(runnerCalls[0][9]).toEqual({
      workspaceUid: 'workspace-a',
      workspacePathname: '/workspaces/a'
    });
    expect(runnerCalls[1][9]).toEqual({
      workspaceUid: 'workspace-b',
      workspacePathname: '/workspaces/b'
    });
  });

  it('adds workspaceContext to gRPC reflection and grpcurl payloads', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    await loadGrpcMethodsFromReflection(grpcItem, collection.uid, 'localhost:50051')(dispatch, getState);
    await generateGrpcurlCommand(grpcItem, collection.uid)(dispatch, getState);
    consoleError.mockRestore();

    for (const channel of ['grpc:load-methods-reflection', 'grpc:generate-grpcurl']) {
      const call = window.ipcRenderer.invoke.mock.calls.find(([calledChannel]) => calledChannel === channel);
      expect(call[1].workspaceContext).toEqual({
        workspaceUid: 'workspace-a',
        workspacePathname: '/workspaces/a'
      });
    }
  });

  it('adds workspaceContext to OAuth2 fetch and refresh payloads', async () => {
    const request = {};
    const payload = { request, collection, itemUid: 'request' };

    await fetchOauth2Credentials(payload)(dispatch, getState);
    activeWorkspaceUid = 'workspace-b';
    await refreshOauth2Credentials(payload)(dispatch, getState);

    const fetchCall = window.ipcRenderer.invoke.mock.calls.find(
      ([channel]) => channel === 'renderer:fetch-oauth2-credentials'
    );
    const refreshCall = window.ipcRenderer.invoke.mock.calls.find(
      ([channel]) => channel === 'renderer:refresh-oauth2-credentials'
    );
    expect(fetchCall[1].workspaceContext).toEqual({
      workspaceUid: 'workspace-a',
      workspacePathname: '/workspaces/a'
    });
    expect(refreshCall[1].workspaceContext).toEqual({
      workspaceUid: 'workspace-b',
      workspacePathname: '/workspaces/b'
    });
    expect(fetchCall[1].requestScope).toEqual({
      workspaceUid: 'workspace-a',
      workspacePathname: '/workspaces/a',
      switchGeneration: expect.any(Number),
      collectionUid: collection.uid,
      collectionPathname: collection.pathname,
      mountGeneration: 1
    });
    expect(refreshCall[1].requestScope).toEqual(expect.objectContaining({
      workspaceUid: 'workspace-b',
      collectionUid: collection.uid,
      mountGeneration: 1
    }));
  });

  it.each([
    ['fetch', fetchOauth2Credentials, 'renderer:fetch-oauth2-credentials'],
    ['refresh', refreshOauth2Credentials, 'renderer:refresh-oauth2-credentials']
  ])('discards a pending OAuth2 %s response after a workspace switch', async (_name, thunk, channel) => {
    let resolveIpc;
    window.ipcRenderer.invoke = jest.fn(() => new Promise((resolve) => { resolveIpc = resolve; }));
    const operation = thunk({ request: {}, collection, itemUid: 'request' })(dispatch, getState);

    activeWorkspaceUid = 'workspace-b';
    advanceWorkspaceSwitchGeneration();
    resolveIpc({
      collectionUid: collection.uid,
      credentials: { access_token: 'stale-token' },
      credentialsId: 'credentials',
      url: 'https://example.com/token',
      debugInfo: { data: [{ stale: true }] }
    });

    await expect(operation).resolves.toBe(OAUTH2_REQUEST_DISCARDED);
    expect(window.ipcRenderer.invoke).toHaveBeenCalledWith(channel, expect.any(Object));
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('discards a pending OAuth2 response after the collection session changes', async () => {
    let resolveIpc;
    window.ipcRenderer.invoke = jest.fn(() => new Promise((resolve) => { resolveIpc = resolve; }));
    const operation = fetchOauth2Credentials({ request: {}, collection, itemUid: 'request' })(dispatch, getState);

    currentCollection = { ...collection, mountGeneration: 2 };
    resolveIpc({
      collectionUid: collection.uid,
      credentials: { access_token: 'stale-token' },
      credentialsId: 'credentials',
      url: 'https://example.com/token'
    });

    await expect(operation).resolves.toBe(OAUTH2_REQUEST_DISCARDED);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('discards a stale OAuth2 rejection instead of surfacing it in the next workspace', async () => {
    let rejectIpc;
    window.ipcRenderer.invoke = jest.fn(() => new Promise((_resolve, reject) => { rejectIpc = reject; }));
    const operation = refreshOauth2Credentials({ request: {}, collection, itemUid: 'request' })(dispatch, getState);

    activeWorkspaceUid = 'workspace-b';
    advanceWorkspaceSwitchGeneration();
    rejectIpc(new Error('stale authorization failure'));

    await expect(operation).resolves.toBe(OAUTH2_REQUEST_DISCARDED);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('rejects before invoking a request IPC when active context is omitted', async () => {
    activeWorkspaceUid = null;

    await expect(generateGrpcurlCommand(grpcItem, collection.uid)(dispatch, getState))
      .rejects.toThrow('Active workspace context is required');
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(loadGrpcMethodsFromReflection(grpcItem, collection.uid, 'localhost:50051')(dispatch, getState))
      .rejects.toThrow('Active workspace context is required');
    consoleError.mockRestore();
    expect(window.ipcRenderer.invoke).not.toHaveBeenCalled();
  });
});
