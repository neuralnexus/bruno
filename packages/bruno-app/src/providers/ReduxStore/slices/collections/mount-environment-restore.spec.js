const path = require('path');
const os = require('os');
const { describe, it, expect } = require('@jest/globals');
const { configureStore } = require('@reduxjs/toolkit');

jest.mock('@usebruno/schema', () => ({
  collectionSchema: { validate: () => Promise.resolve() },
  environmentSchema: { validate: () => Promise.resolve() },
  itemSchema: { validate: () => Promise.resolve() }
}));

jest.mock('react-hot-toast', () => ({
  success: jest.fn(),
  error: jest.fn()
}));

const collectionsReducer = require('providers/ReduxStore/slices/collections').default;
const {
  invalidateCollectionMount,
  mountCollection
} = require('providers/ReduxStore/slices/collections/actions');

const WORKSPACE_PATH = path.join(os.homedir(), 'Documents', 'Bruno', 'workspace');
const COLLECTION_PATH = path.join(WORKSPACE_PATH, 'collections', 'YamlBased');
const ENV_PATH = path.join(COLLECTION_PATH, 'environments', 'local.yml');
const ENV_UID = 'env-local-uid';
const TRANSIENT_DIR = path.join(os.tmpdir(), 'bruno-transient');

describe('mountCollection skipTabRestore behavior', () => {
  it('skips tab restore but still restores the saved collection environment after mount', async () => {
    const store = configureStore({
      reducer: {
        app: (state = { preferences: { cache: { file: { enabled: false } } } }) => state,
        collections: collectionsReducer
      },
      preloadedState: {
        app: { preferences: { cache: { file: { enabled: false } } } },
        collections: {
          collectionSortOrder: 'default',
          collections: [{
            uid: 'col-yamlbased',
            pathname: COLLECTION_PATH,
            mountStatus: 'unmounted',
            environments: [{ uid: ENV_UID, name: 'local', pathname: ENV_PATH }],
            activeEnvironmentUid: null,
            collapsed: false,
            items: []
          }],
          tempDirectories: {}
        }
      }
    });

    window.ipcRenderer = {
      invoke: jest.fn((channel) => {
        if (channel === 'renderer:mount-collection') {
          return Promise.resolve(TRANSIENT_DIR);
        }

        if (channel === 'renderer:snapshot:get-collection') {
          return Promise.resolve({ environmentPath: ENV_PATH, selectedEnvironment: 'local' });
        }

        if (channel === 'renderer:snapshot:get-tabs') {
          return Promise.resolve({ tabs: [{ uid: 'tab-1' }], activeTab: { accessor: 'uid', value: 'tab-1' } });
        }

        return Promise.resolve(null);
      })
    };

    await store.dispatch(mountCollection({
      collectionUid: 'col-yamlbased',
      collectionPathname: COLLECTION_PATH,
      brunoConfig: {},
      skipTabRestore: true,
      workspacePathname: WORKSPACE_PATH
    }));

    expect(store.getState().collections.collections[0]).toMatchObject({
      mountStatus: 'mounted',
      activeEnvironmentUid: ENV_UID
    });
    expect(window.ipcRenderer.invoke).toHaveBeenCalledWith(
      'renderer:snapshot:get-collection',
      COLLECTION_PATH,
      WORKSPACE_PATH
    );
    expect(window.ipcRenderer.invoke).not.toHaveBeenCalledWith(
      'renderer:snapshot:get-tabs',
      expect.anything(),
      expect.anything()
    );
  });

  it('restores tabs and the saved collection environment when skipTabRestore is false', async () => {
    const store = configureStore({
      reducer: {
        app: (state = { preferences: { cache: { file: { enabled: false } } } }) => state,
        collections: collectionsReducer
      },
      preloadedState: {
        app: { preferences: { cache: { file: { enabled: false } } } },
        collections: {
          collectionSortOrder: 'default',
          collections: [{
            uid: 'col-yamlbased',
            pathname: COLLECTION_PATH,
            mountStatus: 'unmounted',
            environments: [{ uid: ENV_UID, name: 'local', pathname: ENV_PATH }],
            activeEnvironmentUid: null,
            collapsed: false,
            items: []
          }],
          tempDirectories: {}
        }
      }
    });

    window.ipcRenderer = {
      invoke: jest.fn((channel) => {
        if (channel === 'renderer:mount-collection') {
          return Promise.resolve(TRANSIENT_DIR);
        }

        if (channel === 'renderer:snapshot:get-collection') {
          return Promise.resolve({ environmentPath: ENV_PATH, selectedEnvironment: 'local' });
        }

        if (channel === 'renderer:snapshot:get-tabs') {
          return Promise.resolve({
            tabs: [{ type: 'http-request', accessor: 'uid', uid: 'tab-1', permanent: true }],
            activeTab: { accessor: 'uid', value: 'tab-1' }
          });
        }

        return Promise.resolve(null);
      })
    };

    await store.dispatch(mountCollection({
      collectionUid: 'col-yamlbased',
      collectionPathname: COLLECTION_PATH,
      brunoConfig: {},
      skipTabRestore: false,
      workspacePathname: WORKSPACE_PATH
    }));

    expect(store.getState().collections.collections[0]).toMatchObject({
      mountStatus: 'mounted',
      activeEnvironmentUid: ENV_UID
    });
    expect(window.ipcRenderer.invoke).toHaveBeenCalledWith(
      'renderer:snapshot:get-tabs',
      COLLECTION_PATH,
      WORKSPACE_PATH
    );
    expect(window.ipcRenderer.invoke).toHaveBeenCalledWith(
      'renderer:snapshot:get-collection',
      COLLECTION_PATH,
      WORKSPACE_PATH
    );
  });

  it('shares an in-flight mount and does not replace its transient directory', async () => {
    const store = configureStore({
      reducer: {
        app: (state = { preferences: { cache: { file: { enabled: false } } } }) => state,
        collections: collectionsReducer
      },
      preloadedState: {
        app: { preferences: { cache: { file: { enabled: false } } } },
        collections: {
          collectionSortOrder: 'default',
          collections: [{
            uid: 'col-yamlbased',
            pathname: COLLECTION_PATH,
            mountStatus: 'unmounted',
            environments: [],
            items: []
          }],
          tempDirectories: {}
        }
      }
    });
    let resolveMount;
    window.ipcRenderer = {
      invoke: jest.fn((channel) => {
        if (channel === 'renderer:mount-collection') {
          return new Promise((resolve) => {
            resolveMount = resolve;
          });
        }
        return Promise.resolve(null);
      })
    };
    const args = {
      collectionUid: 'col-yamlbased',
      collectionPathname: COLLECTION_PATH,
      brunoConfig: {},
      skipTabRestore: true
    };

    const firstMount = store.dispatch(mountCollection(args));
    const secondMount = store.dispatch(mountCollection(args));
    resolveMount(TRANSIENT_DIR);

    await Promise.all([firstMount, secondMount]);
    expect(window.ipcRenderer.invoke.mock.calls.filter(([channel]) => channel === 'renderer:mount-collection')).toHaveLength(1);
    expect(store.getState().collections.tempDirectories['col-yamlbased']).toBe(TRANSIENT_DIR);
  });

  it('settles and aborts a superseded mount without overwriting its newer generation owner', async () => {
    const store = configureStore({
      reducer: {
        app: (state = { preferences: { cache: { file: { enabled: false } } } }) => state,
        collections: collectionsReducer
      },
      preloadedState: {
        app: { preferences: { cache: { file: { enabled: false } } } },
        collections: {
          collections: [{
            uid: 'col-superseded',
            pathname: COLLECTION_PATH,
            mountStatus: 'unmounted',
            environments: [],
            items: []
          }],
          tempDirectories: {}
        }
      }
    });
    let resolveMount;
    window.ipcRenderer = {
      invoke: jest.fn((channel) => {
        if (channel === 'renderer:mount-collection') {
          return new Promise((resolve) => { resolveMount = resolve; });
        }
        return Promise.resolve(null);
      })
    };

    const mounting = store.dispatch(mountCollection({
      collectionUid: 'col-superseded',
      collectionPathname: COLLECTION_PATH,
      brunoConfig: {},
      skipTabRestore: true
    }));
    const mountingExpectation = expect(mounting).rejects.toThrow('Collection mount was superseded');
    await store.dispatch(invalidateCollectionMount('col-superseded'));
    resolveMount(TRANSIENT_DIR);

    await mountingExpectation;
    expect(window.ipcRenderer.invoke).toHaveBeenCalledWith('renderer:abort-collection-mount', {
      backend: 'v1',
      collectionUid: 'col-superseded',
      collectionPathname: COLLECTION_PATH,
      generation: 2
    });
    expect(store.getState().collections).toMatchObject({
      mountGenerations: { 'col-superseded': 2 },
      collections: [expect.objectContaining({
        mountStatus: 'unmounted',
        mountGeneration: 2,
        mountBackendGeneration: 3
      })]
    });
  });

  it('settles a main-owned teardown without sending a competing abort', async () => {
    const store = configureStore({
      reducer: {
        app: (state = { preferences: { cache: { file: { enabled: false } } } }) => state,
        collections: collectionsReducer
      },
      preloadedState: {
        app: { preferences: { cache: { file: { enabled: false } } } },
        collections: {
          collections: [{
            uid: 'col-main-teardown',
            pathname: COLLECTION_PATH,
            mountStatus: 'mounted',
            mountGeneration: 4,
            mountBackend: 'v1',
            mountBackendGeneration: 2,
            environments: [],
            items: []
          }],
          mountGenerations: { 'col-main-teardown': 4 },
          tempDirectories: { 'col-main-teardown': TRANSIENT_DIR }
        }
      }
    });
    window.ipcRenderer = { invoke: jest.fn(() => Promise.resolve(null)) };

    await store.dispatch(invalidateCollectionMount('col-main-teardown', { backendTeardownStarted: true }));

    expect(window.ipcRenderer.invoke).not.toHaveBeenCalledWith(
      'renderer:abort-collection-mount',
      expect.anything()
    );
    expect(store.getState().collections.collections[0]).toMatchObject({
      mountStatus: 'unmounted',
      mountGeneration: 5,
      mountBackend: 'v1',
      mountBackendGeneration: 3
    });
  });

  it('waits for superseded cleanup before assigning a newer mount owner', async () => {
    const store = configureStore({
      reducer: {
        app: (state = { preferences: { cache: { file: { enabled: false } } } }) => state,
        collections: collectionsReducer
      },
      preloadedState: {
        app: { preferences: { cache: { file: { enabled: false } } } },
        collections: {
          collections: [{
            uid: 'col-remount',
            pathname: COLLECTION_PATH,
            mountStatus: 'unmounted',
            environments: [],
            items: []
          }],
          tempDirectories: {}
        }
      }
    });
    const mountResolvers = [];
    let signalSecondMount;
    const secondMountStarted = new Promise((resolve) => { signalSecondMount = resolve; });
    window.ipcRenderer = {
      invoke: jest.fn((channel) => {
        if (channel === 'renderer:mount-collection') {
          return new Promise((resolve) => {
            mountResolvers.push(resolve);
            if (mountResolvers.length === 2) signalSecondMount();
          });
        }
        return Promise.resolve(null);
      })
    };
    const args = {
      collectionUid: 'col-remount',
      collectionPathname: COLLECTION_PATH,
      brunoConfig: {},
      skipTabRestore: true
    };

    const firstMount = store.dispatch(mountCollection(args));
    const firstMountExpectation = expect(firstMount).rejects.toThrow('Collection mount was superseded');
    store.dispatch(invalidateCollectionMount('col-remount'));
    const secondMount = store.dispatch(mountCollection(args));
    expect(window.ipcRenderer.invoke.mock.calls.filter(([channel]) => channel === 'renderer:mount-collection')).toHaveLength(1);

    mountResolvers[0](`${TRANSIENT_DIR}-old`);
    await firstMountExpectation;
    await secondMountStarted;
    expect(store.getState().collections.collections[0]).toMatchObject({
      mountStatus: 'mounting',
      mountGeneration: 3
    });

    mountResolvers[1](`${TRANSIENT_DIR}-new`);
    await expect(secondMount).resolves.toBe(`${TRANSIENT_DIR}-new`);
    expect(store.getState().collections.collections[0]).toMatchObject({
      mountStatus: 'mounted',
      mountGeneration: 3,
      mountBackendGeneration: 4
    });
    expect(window.ipcRenderer.invoke).toHaveBeenCalledWith('renderer:abort-collection-mount', {
      backend: 'v1',
      collectionUid: 'col-remount',
      collectionPathname: COLLECTION_PATH,
      generation: 2
    });
  });
});
