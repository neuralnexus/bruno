const reducer = require('./openapi-sync').default;
const {
  checkCollectionForUpdates,
  getOpenAPISyncScopeKey,
  setCollectionUpdate
} = require('./openapi-sync');

const collection = {
  uid: 'shared-collection',
  pathname: '/collections/shared',
  activeEnvironmentUid: null,
  environments: [],
  runtimeVariables: {},
  globalEnvironmentVariables: {},
  brunoConfig: {
    openapi: [{
      sourceUrl: 'https://example.com/openapi.json',
      specHash: 'stored-hash'
    }]
  }
};

const workspaces = [
  { uid: 'workspace-a', pathname: '/workspaces/a', collections: [{ path: collection.pathname }] },
  { uid: 'workspace-b', pathname: '/workspaces/b', collections: [{ path: collection.pathname }] }
];

const makeState = (activeWorkspaceUid) => ({
  workspaces: {
    activeWorkspaceUid,
    workspaces
  },
  collections: { collections: [collection] },
  openapiSync: { pollSessionTokens: {} }
});

describe('OpenAPI update workspace context', () => {
  beforeEach(() => {
    window.ipcRenderer = {
      invoke: jest.fn().mockResolvedValue({ hasUpdates: false })
    };
  });

  it.each([
    ['workspace-a', '/workspaces/a'],
    ['workspace-b', '/workspaces/b']
  ])('passes active shared workspace %s to background checks', async (workspaceUid, workspacePathname) => {
    const dispatch = jest.fn();
    await checkCollectionForUpdates(collection)(dispatch, () => makeState(workspaceUid));

    expect(window.ipcRenderer.invoke).toHaveBeenCalledWith(
      'renderer:check-openapi-updates',
      expect.objectContaining({
        collectionUid: collection.uid,
        workspaceContext: { workspaceUid, workspacePathname }
      })
    );
  });

  it('reports omitted active context without invoking the network IPC', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    const dispatch = jest.fn();

    await expect(checkCollectionForUpdates(collection)(dispatch, () => makeState(null))).resolves.toBeNull();

    expect(window.ipcRenderer.invoke).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it('does not dispatch a result after the workspace changes while IPC is pending', async () => {
    let resolveCheck;
    window.ipcRenderer.invoke.mockReturnValue(new Promise((resolve) => { resolveCheck = resolve; }));
    let activeWorkspaceUid = 'workspace-a';
    const dispatch = jest.fn();
    const request = checkCollectionForUpdates(collection)(dispatch, () => makeState(activeWorkspaceUid));

    activeWorkspaceUid = 'workspace-b';
    resolveCheck({ hasUpdates: true });
    await request;

    expect(dispatch).not.toHaveBeenCalled();
  });

  it('stores lastChecked independently for the same collection UID in two workspaces', () => {
    const workspaceAScope = getOpenAPISyncScopeKey('workspace-a', collection.uid);
    const workspaceBScope = getOpenAPISyncScopeKey('workspace-b', collection.uid);
    let state = reducer(undefined, setCollectionUpdate({ scopeKey: workspaceAScope, hasUpdates: true }));
    state = reducer(state, setCollectionUpdate({ scopeKey: workspaceBScope, hasUpdates: false }));

    expect(state.collectionUpdates[workspaceAScope]).toMatchObject({ hasUpdates: true });
    expect(state.collectionUpdates[workspaceBScope]).toMatchObject({ hasUpdates: false });
  });
});
