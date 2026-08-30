const { configureStore } = require('@reduxjs/toolkit');

jest.mock('@usebruno/schema', () => ({
  collectionSchema: { validate: () => Promise.resolve() },
  environmentSchema: { validate: () => Promise.resolve() },
  itemSchema: { validate: () => Promise.resolve() }
}));

jest.mock('react-hot-toast', () => {
  const toast = jest.fn();
  toast.success = jest.fn();
  toast.error = jest.fn();
  toast.custom = jest.fn();
  return toast;
});

let mockWorkspaceSwitchGeneration = 0;
jest.mock('providers/ReduxStore/workspace-switch-generation', () => ({
  getWorkspaceSwitchGeneration: () => mockWorkspaceSwitchGeneration
}));

window.ipcRenderer = { invoke: jest.fn() };

const collectionsModule = require('providers/ReduxStore/slices/collections');
const collectionsReducer = collectionsModule.default;
const { createCollection } = collectionsModule;
const tabsModule = require('providers/ReduxStore/slices/tabs');
const tabsReducer = tabsModule.default;
const { addTab, closeTabs, focusTab } = tabsModule;
const workspacesModule = require('providers/ReduxStore/slices/workspaces');
const workspacesReducer = workspacesModule.default;
const { setActiveWorkspace } = workspacesModule;
const collectionMigrationReducer = require('providers/ReduxStore/slices/collection-migration').default;
const collectionsActions = require('providers/ReduxStore/slices/collections/actions');

const WORKSPACE_A_UID = 'workspace-a';
const WORKSPACE_B_UID = 'workspace-b';
const WORKSPACE_A_PATH = '/tmp/bruno/workspace-a';
const WORKSPACE_B_PATH = '/tmp/bruno/workspace-b';
const SCRATCH_A_UID = 'scratch-a';
const SCRATCH_B_UID = 'scratch-b';
const OVERVIEW_A_UID = `${SCRATCH_A_UID}-overview`;
const OVERVIEW_B_UID = `${SCRATCH_B_UID}-overview`;
const COLLECTION_UID = 'collection-api';
const COLLECTION_PATH = `${WORKSPACE_A_PATH}/api`;
const REQUEST_A_UID = 'request-a';
const REQUEST_B_UID = 'request-b';
const REQUEST_A_PATH = `${COLLECTION_PATH}/a.bru`;
const REQUEST_B_PATH = `${COLLECTION_PATH}/b.bru`;
const TRANSIENT_DIRECTORY = '/tmp/bruno/transient-api';

const makeDeferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
};

const makeScratchCollection = (uid) => ({
  uid,
  name: 'Scratch',
  pathname: `/tmp/bruno/${uid}`,
  brunoConfig: { version: '1', name: 'Scratch', type: 'collection' },
  format: 'bru',
  mountStatus: 'mounted',
  collapsed: false,
  environments: [],
  items: []
});

const makeCollection = () => ({
  uid: COLLECTION_UID,
  name: 'API',
  pathname: COLLECTION_PATH,
  brunoConfig: { version: '1', name: 'API', type: 'collection' },
  format: 'bru',
  mountStatus: 'mounted',
  collapsed: false,
  environments: [],
  activeEnvironmentUid: null,
  items: [
    { uid: REQUEST_A_UID, name: 'A', type: 'http-request', pathname: REQUEST_A_PATH },
    { uid: REQUEST_B_UID, name: 'B', type: 'http-request', pathname: REQUEST_B_PATH }
  ]
});

const makeRequestTab = (uid, pathname) => ({
  uid,
  collectionUid: COLLECTION_UID,
  type: 'http-request',
  pathname,
  preview: false,
  requestPaneTab: 'params',
  responsePaneTab: 'response'
});

const makeWorkspace = (uid, pathname, scratchCollectionUid, collections = []) => ({
  uid,
  name: uid,
  pathname,
  scratchCollectionUid,
  collections
});

const createMigrationStore = ({ activeTabUid = REQUEST_B_UID } = {}) => configureStore({
  reducer: {
    app: (state = {}) => state,
    collections: collectionsReducer,
    tabs: tabsReducer,
    workspaces: workspacesReducer,
    collectionMigration: collectionMigrationReducer,
    logs: (state = {}) => state,
    globalEnvironments: (state = {}) => state
  },
  preloadedState: {
    app: {
      snapshotReady: true,
      snapshotHydration: { pendingCollectionPathnames: [] },
      preferences: { cache: { file: { enabled: false } } }
    },
    collections: {
      collections: [
        makeScratchCollection(SCRATCH_A_UID),
        makeScratchCollection(SCRATCH_B_UID),
        makeCollection()
      ],
      collectionSortOrder: 'default',
      tempDirectories: {},
      activeConnections: [],
      saveTransientRequestModals: []
    },
    tabs: {
      tabs: [
        { uid: OVERVIEW_A_UID, collectionUid: SCRATCH_A_UID, type: 'workspaceOverview' },
        { uid: OVERVIEW_B_UID, collectionUid: SCRATCH_B_UID, type: 'workspaceOverview' },
        makeRequestTab(REQUEST_A_UID, REQUEST_A_PATH),
        makeRequestTab(REQUEST_B_UID, REQUEST_B_PATH)
      ],
      activeTabUid,
      recentlyClosedTabs: [],
      revision: 0,
      focusRevision: 0,
      tabRevisions: {},
      hydrationSessions: {}
    },
    workspaces: {
      activeWorkspaceUid: WORKSPACE_A_UID,
      workspaces: [
        makeWorkspace(
          WORKSPACE_A_UID,
          WORKSPACE_A_PATH,
          SCRATCH_A_UID,
          [{ uid: COLLECTION_UID, name: 'API', path: COLLECTION_PATH }]
        ),
        makeWorkspace(WORKSPACE_B_UID, WORKSPACE_B_PATH, SCRATCH_B_UID)
      ]
    },
    collectionMigration: {
      collectionUid: COLLECTION_UID,
      collectionPathname: COLLECTION_PATH,
      collectionName: 'API',
      status: 'confirming',
      phase: null,
      current: 0,
      total: 0
    },
    logs: { isConsoleOpen: false, activeTab: 'terminal' },
    globalEnvironments: { activeGlobalEnvironmentUid: null }
  }
});

const installIpcMock = ({ onMigrate, onGetCollectionSnapshot } = {}) => {
  const savedSnapshots = [];
  let persistedSnapshot = null;
  window.ipcRenderer.invoke.mockImplementation((channel, ...args) => {
    if (channel === 'renderer:snapshot:get') return Promise.resolve(persistedSnapshot);
    if (channel === 'renderer:snapshot:save') {
      persistedSnapshot = args[0];
      savedSnapshots.push(args[0]);
      return Promise.resolve(true);
    }
    if (channel === 'renderer:migrate-collection-to-yml') return onMigrate();
    if (channel === 'renderer:mount-collection') return Promise.resolve(TRANSIENT_DIRECTORY);
    if (channel === 'renderer:snapshot:get-collection') {
      return onGetCollectionSnapshot ? onGetCollectionSnapshot() : Promise.resolve(null);
    }
    return Promise.resolve(null);
  });
  return savedSnapshots;
};

const reopenRolledBackCollection = (store) => {
  store.dispatch(createCollection(makeCollection()));
};

describe('migrateCollectionToYml rollback tabs', () => {
  beforeEach(() => {
    mockWorkspaceSwitchGeneration = 0;
    window.ipcRenderer.invoke.mockReset();
  });

  it('restores the exact pre-migration tabs after migration failure without persisting an empty tab snapshot', async () => {
    const store = createMigrationStore();
    const migrationError = new Error('conversion failed');
    const savedSnapshots = installIpcMock({
      onMigrate: () => {
        reopenRolledBackCollection(store);
        return Promise.reject(migrationError);
      }
    });

    await expect(store.dispatch(collectionsActions.migrateCollectionToYml(COLLECTION_UID)))
      .rejects.toThrow('conversion failed');

    const collectionTabUids = store.getState().tabs.tabs
      .filter((tab) => tab.collectionUid === COLLECTION_UID)
      .map((tab) => tab.uid);
    expect(collectionTabUids).toEqual([REQUEST_A_UID, REQUEST_B_UID]);

    expect(savedSnapshots).toHaveLength(2);
    savedSnapshots.forEach((snapshot) => {
      const savedCollection = snapshot.collections.find((entry) => (
        entry.pathname === COLLECTION_PATH && entry.workspacePathname === WORKSPACE_A_PATH
      ));
      expect(savedCollection.tabs.map((tab) => tab.pathname)).toEqual([REQUEST_A_PATH, REQUEST_B_PATH]);
    });
  });

  it('restores the previously active tab rather than focusing the last restored tab', async () => {
    const store = createMigrationStore({ activeTabUid: REQUEST_A_UID });
    installIpcMock({
      onMigrate: () => {
        reopenRolledBackCollection(store);
        return Promise.reject(new Error('conversion failed'));
      }
    });

    await expect(store.dispatch(collectionsActions.migrateCollectionToYml(COLLECTION_UID)))
      .rejects.toThrow('conversion failed');

    expect(store.getState().tabs.activeTabUid).toBe(REQUEST_A_UID);
  });

  it('does not remount or restore rollback tabs after the active workspace changes', async () => {
    const store = createMigrationStore();
    const migrationStarted = makeDeferred();
    const migrationResult = makeDeferred();
    installIpcMock({
      onMigrate: () => {
        migrationStarted.resolve();
        return migrationResult.promise;
      }
    });

    const migration = store.dispatch(collectionsActions.migrateCollectionToYml(COLLECTION_UID));
    const migrationRejection = expect(migration).rejects.toThrow('conversion failed');
    await migrationStarted.promise;

    mockWorkspaceSwitchGeneration += 1;
    store.dispatch(setActiveWorkspace(WORKSPACE_B_UID));
    store.dispatch(focusTab({ uid: OVERVIEW_B_UID }));
    migrationResult.reject(new Error('conversion failed'));
    await migrationRejection;

    expect(store.getState().tabs.tabs.some((tab) => tab.collectionUid === COLLECTION_UID)).toBe(false);
    expect(store.getState().tabs.activeTabUid).toBe(OVERVIEW_B_UID);
    expect(window.ipcRenderer.invoke).not.toHaveBeenCalledWith(
      'renderer:mount-collection',
      expect.anything()
    );
  });

  it('honors a user-close revision recorded while rollback remount is pending', async () => {
    const store = createMigrationStore();
    const snapshotReadStarted = makeDeferred();
    const snapshotResult = makeDeferred();
    installIpcMock({
      onMigrate: () => {
        reopenRolledBackCollection(store);
        return Promise.reject(new Error('conversion failed'));
      },
      onGetCollectionSnapshot: () => {
        snapshotReadStarted.resolve();
        return snapshotResult.promise;
      }
    });

    const migration = store.dispatch(collectionsActions.migrateCollectionToYml(COLLECTION_UID));
    const migrationRejection = expect(migration).rejects.toThrow('conversion failed');
    await snapshotReadStarted.promise;

    const hydrationRevision = store.getState().tabs.hydrationSessions[COLLECTION_UID].revision;
    store.dispatch(addTab({
      ...makeRequestTab(REQUEST_A_UID, REQUEST_A_PATH),
      replacePreview: false
    }));
    store.dispatch(closeTabs({ tabUids: [REQUEST_A_UID] }));
    expect(store.getState().tabs.tabRevisions[`${COLLECTION_UID}::${REQUEST_A_UID}`])
      .toBeGreaterThan(hydrationRevision);

    snapshotResult.resolve(null);
    await migrationRejection;

    const collectionTabUids = store.getState().tabs.tabs
      .filter((tab) => tab.collectionUid === COLLECTION_UID)
      .map((tab) => tab.uid);
    expect(collectionTabUids).toEqual([REQUEST_B_UID]);
  });
});
