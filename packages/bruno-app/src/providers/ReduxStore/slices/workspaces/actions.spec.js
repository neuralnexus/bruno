jest.mock('@usebruno/schema', () => ({
  collectionSchema: { validate: () => Promise.resolve() },
  environmentSchema: { validate: () => Promise.resolve() },
  itemSchema: { validate: () => Promise.resolve() }
}));

jest.mock('react-hot-toast', () => ({
  success: jest.fn(),
  error: jest.fn()
}));

jest.mock('../collections/actions', () => ({
  createCollection: jest.fn(() => () => Promise.resolve()),
  openMultipleCollections: jest.fn(() => () => Promise.resolve({ opened: [], failed: [], invalid: [] })),
  openScratchCollectionEvent: jest.fn(() => () => Promise.resolve()),
  mountCollection: jest.fn(() => () => Promise.resolve()),
  hydrateCollectionWithUiStateSnapshot: jest.fn(() => () => Promise.resolve()),
  invalidateCollectionMount: jest.fn(() => () => undefined),
  closeTabs: jest.fn(() => () => Promise.resolve()),
  removeCollection: jest.fn(() => () => Promise.resolve())
}));

jest.mock('utils/mock-server/mock-server-instances', () => ({
  hydrateMockServerInstances: jest.fn(() => () => Promise.resolve([]))
}));

import os from 'os';
import path from 'path';
import { TextEncoder } from 'util';
import { configureStore } from '@reduxjs/toolkit';
import workspacesReducer, { updateWorkspace } from './index';
import collectionsReducer from '../collections';
import chatReducer, { openAiSidebar } from '../chat';
import appReducer from '../app';
import tabsReducer from '../tabs';
import globalEnvironmentsReducer from '../global-environments';

global.TextEncoder ||= TextEncoder;

const WS_A = 'workspace-a';
const WS_B = 'workspace-b';
const SCRATCH_A = 'scratch-a';
const SCRATCH_B = 'scratch-b';

const makeScratchCollection = (uid) => ({
  uid,
  pathname: path.join(os.tmpdir(), uid),
  name: 'Scratch',
  items: [],
  brunoConfig: { version: '1', name: 'Scratch', type: 'collection' },
  mountStatus: 'mounted'
});

const makeWorkspace = (uid, scratchUid, pathname = null, collections = []) => ({
  uid,
  name: uid,
  pathname,
  collections,
  scratchCollectionUid: scratchUid
});

const makeCollection = (uid, pathname) => ({
  uid,
  pathname,
  name: uid,
  items: [],
  brunoConfig: { version: '1', name: uid, type: 'collection' },
  mountStatus: 'mounted'
});

const mockIpcInvoke = (channel) => {
  if (channel === 'renderer:snapshot:get') {
    return Promise.resolve(null);
  }
  if (channel === 'renderer:get-global-environments') {
    return Promise.resolve({ globalEnvironments: [], activeGlobalEnvironmentUid: null });
  }
  if (channel === 'renderer:load-workspace-apispecs') {
    return Promise.resolve([]);
  }
  return Promise.resolve(null);
};

const createStore = ({
  activeWorkspaceUid = WS_A,
  workspaces = [makeWorkspace(WS_A, SCRATCH_A), makeWorkspace(WS_B, SCRATCH_B)],
  collections = []
} = {}) => {
  const preloadedState = {
    workspaces: {
      activeWorkspaceUid,
      workspaces
    },
    collections: {
      collections: [makeScratchCollection(SCRATCH_A), makeScratchCollection(SCRATCH_B), ...collections],
      collectionSortOrder: 'default',
      activeConnections: [],
      tempDirectories: {},
      saveTransientRequestModals: []
    },
    chat: { isOpen: false, chats: {} },
    app: {
      snapshotReady: true,
      snapshotHydration: {
        workspaceUid: null,
        pendingCollectionPathnames: [],
        activeCollectionPathname: null,
        startedAt: null
      },
      preferences: { cache: { file: { enabled: false } } }
    },
    tabs: { tabs: [], activeTabUid: null, recentlyClosedTabs: [] },
    globalEnvironments: {
      globalEnvironments: [],
      activeGlobalEnvironmentUid: null,
      globalEnvironmentDraft: null,
      _scriptGlobalEnvBaseline: null
    },
    apiSpec: { apiSpecs: [] }
  };

  return configureStore({
    reducer: {
      workspaces: workspacesReducer,
      collections: collectionsReducer,
      chat: chatReducer,
      app: appReducer,
      tabs: tabsReducer,
      globalEnvironments: globalEnvironmentsReducer,
      apiSpec: (state = { apiSpecs: [] }) => state
    },
    preloadedState
  });
};

describe('switchWorkspace', () => {
  let switchWorkspace;

  beforeAll(async () => {
    window.ipcRenderer = { invoke: jest.fn(mockIpcInvoke) };
    ({ switchWorkspace } = await import('./actions'));
  });

  it('closes the AI sidebar when switching workspaces', async () => {
    const store = createStore();
    store.dispatch(openAiSidebar());
    expect(store.getState().chat.isOpen).toBe(true);

    await store.dispatch(switchWorkspace(WS_B));

    expect(store.getState().chat.isOpen).toBe(false);
    expect(store.getState().workspaces.activeWorkspaceUid).toBe(WS_B);
  });

  it('does not apply an older switch after a newer workspace becomes active', async () => {
    let resolveWorkspaceAEnvironments;
    let markWorkspaceAEnvironmentRequestStarted;
    const workspaceAEnvironmentRequestStarted = new Promise((resolve) => {
      markWorkspaceAEnvironmentRequestStarted = resolve;
    });

    window.ipcRenderer.invoke = jest.fn((channel, payload) => {
      if (channel === 'renderer:snapshot:get') return Promise.resolve(null);
      if (channel === 'renderer:get-global-environments' && payload.workspaceUid === WS_A) {
        markWorkspaceAEnvironmentRequestStarted();
        return new Promise((resolve) => {
          resolveWorkspaceAEnvironments = resolve;
        });
      }
      if (channel === 'renderer:get-global-environments' && payload.workspaceUid === WS_B) {
        return Promise.resolve({
          globalEnvironments: [{ uid: 'env-b', name: 'B' }],
          activeGlobalEnvironmentUid: 'env-b'
        });
      }
      return Promise.resolve(null);
    });

    const store = createStore({ activeWorkspaceUid: WS_B });
    const switchToA = store.dispatch(switchWorkspace(WS_A));
    await workspaceAEnvironmentRequestStarted;

    await store.dispatch(switchWorkspace(WS_B));
    resolveWorkspaceAEnvironments({
      globalEnvironments: [{ uid: 'env-a', name: 'A' }],
      activeGlobalEnvironmentUid: 'env-a'
    });
    await switchToA;

    expect(store.getState().workspaces.activeWorkspaceUid).toBe(WS_B);
    expect(store.getState().globalEnvironments.globalEnvironments).toEqual([{ uid: 'env-b', name: 'B' }]);
    expect(store.getState().globalEnvironments.activeGlobalEnvironmentUid).toBe('env-b');
    expect(store.getState().app.snapshotReady).toBe(true);
  });
});

describe('collections that fail to open on workspace switch', () => {
  let switchWorkspace;
  let toast;
  let openMultipleCollections;

  const WS_B_PATH = path.join(os.tmpdir(), 'ws-b');
  const HEALTHY_COLL = path.join(os.tmpdir(), 'healthy-coll');
  const MISSING_COLL = path.join(os.tmpdir(), 'missing-coll');
  const EMPTY_COLL = path.join(os.tmpdir(), 'empty-coll');
  const BROKEN_COLL = path.join(os.tmpdir(), 'broken-coll');

  let workspaceCollections;
  let unopenableCollections;
  let openResult;

  beforeAll(async () => {
    ({ default: toast } = await import('react-hot-toast'));
    ({ openMultipleCollections } = await import('../collections/actions'));
    ({ switchWorkspace } = await import('./actions'));
  });

  beforeEach(() => {
    toast.error.mockClear();
    openMultipleCollections.mockClear();

    workspaceCollections = [{ name: 'Healthy', path: HEALTHY_COLL }];
    unopenableCollections = [];
    openResult = { opened: [HEALTHY_COLL], failed: [], invalid: [] };

    openMultipleCollections.mockImplementation(() => () => Promise.resolve(openResult));

    // actions.js captures `const { ipcRenderer } = window` at import time, so mutate
    // the existing object's `invoke` rather than reassigning window.ipcRenderer.
    window.ipcRenderer.invoke = jest.fn((channel) => {
      if (channel === 'renderer:load-workspace-collections') {
        return Promise.resolve(workspaceCollections);
      }
      if (channel === 'renderer:load-unopenable-workspace-collections') {
        return Promise.resolve(unopenableCollections);
      }
      return mockIpcInvoke(channel);
    });
  });

  const switchToWorkspaceB = async () => {
    const store = createStore();
    store.dispatch(updateWorkspace({ uid: WS_B, pathname: WS_B_PATH }));
    await store.dispatch(switchWorkspace(WS_B));
    return store;
  };

  it('does not notify when every collection opens', async () => {
    await switchToWorkspaceB();

    expect(toast.error).not.toHaveBeenCalled();
  });

  it('suppresses the per-collection errors from main so the aggregate toast is the only notification', async () => {
    await switchToWorkspaceB();

    expect(openMultipleCollections).toHaveBeenCalledWith(
      [HEALTHY_COLL],
      {
        workspacePath: WS_B_PATH,
        workspaceUid: WS_B,
        switchGeneration: expect.any(Number),
        dontSendDisplayErrors: true
      }
    );
  });

  it('notifies about entries that the workspace config could not resolve', async () => {
    unopenableCollections = [
      { name: 'Missing', path: MISSING_COLL },
      { name: 'Empty', path: EMPTY_COLL }
    ];

    await switchToWorkspaceB();

    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith('Failed to open 2 collections');
  });

  it('uses the singular form for a single failure', async () => {
    unopenableCollections = [{ name: 'Missing', path: MISSING_COLL }];

    await switchToWorkspaceB();

    expect(toast.error).toHaveBeenCalledWith('Failed to open 1 collection');
  });

  it('notifies when a resolvable collection fails to open at runtime', async () => {
    workspaceCollections = [{ name: 'Broken', path: BROKEN_COLL }];
    openResult = { opened: [], failed: [{ path: BROKEN_COLL, error: 'boom' }], invalid: [] };

    await switchToWorkspaceB();

    expect(toast.error).toHaveBeenCalledWith('Failed to open 1 collection');
  });

  it('counts a collection once when both the config and the open attempt report it', async () => {
    workspaceCollections = [{ name: 'Broken', path: BROKEN_COLL }];
    unopenableCollections = [{ name: 'Broken', path: BROKEN_COLL }];
    openResult = { opened: [], failed: [{ path: BROKEN_COLL, error: 'boom' }], invalid: [] };

    await switchToWorkspaceB();

    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith('Failed to open 1 collection');
  });

  it('notifies when every collection in the workspace is unresolvable', async () => {
    workspaceCollections = [];
    unopenableCollections = [
      { name: 'Missing', path: MISSING_COLL },
      { name: 'Empty', path: EMPTY_COLL }
    ];

    await switchToWorkspaceB();

    expect(openMultipleCollections).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith('Failed to open 2 collections');
  });
});

describe('scratch mount workspace correlation', () => {
  it('awaits generation-aware main-process cleanup when the mount becomes stale', async () => {
    const scratchPath = path.join(os.tmpdir(), 'stale-scratch');
    let resolveScratchMount;
    let resolveCleanup;
    let markCleanupStarted;
    const cleanupStarted = new Promise((resolve) => { markCleanupStarted = resolve; });
    let current = true;
    window.ipcRenderer ||= {};
    window.ipcRenderer.invoke = jest.fn((channel) => {
      if (channel === 'renderer:mount-workspace-scratch') {
        return new Promise((resolve) => { resolveScratchMount = resolve; });
      }
      if (channel === 'renderer:abort-collection-mount') {
        markCleanupStarted();
        return new Promise((resolve) => { resolveCleanup = resolve; });
      }
      return Promise.resolve(null);
    });
    const { mountScratchCollection } = await import('./actions');
    const store = createStore({
      activeWorkspaceUid: WS_A,
      workspaces: [makeWorkspace(WS_A, null, path.join(os.tmpdir(), 'workspace-a'))]
    });

    let settled = false;
    const mounting = store.dispatch(mountScratchCollection(WS_A, () => current, 42));
    mounting.then(() => { settled = true; }, () => { settled = true; });
    current = false;
    resolveScratchMount(scratchPath);
    const firstSettlement = await Promise.race([
      cleanupStarted.then(() => 'cleanup'),
      mounting.then(() => 'mount')
    ]);
    expect(firstSettlement).toBe('cleanup');

    expect(window.ipcRenderer.invoke).toHaveBeenCalledWith(
      'renderer:abort-collection-mount',
      expect.objectContaining({
        backend: 'v1',
        collectionPathname: scratchPath,
        generation: 2
      })
    );
    expect(settled).toBe(false);

    resolveCleanup();
    await expect(mounting).resolves.toBeNull();
    expect(settled).toBe(true);
  });
});

describe('shared collection workspace correlation', () => {
  const WS_A_PATH = path.join(os.tmpdir(), 'ws-a');
  const WS_B_PATH = path.join(os.tmpdir(), 'ws-b');
  const SHARED_COLLECTION_PATH = path.join(os.tmpdir(), 'shared-collection');
  const SHARED_COLLECTION_UID = 'shared-collection';

  let switchWorkspace;
  let removeCollectionFromWorkspaceAction;
  let openMultipleCollections;
  let mountCollection;
  let invalidateCollectionMount;

  beforeAll(async () => {
    ({ openMultipleCollections, mountCollection, invalidateCollectionMount } = await import('../collections/actions'));
    ({ switchWorkspace, removeCollectionFromWorkspaceAction } = await import('./actions'));
  });

  beforeEach(() => {
    openMultipleCollections.mockReset().mockImplementation(
      (collectionPaths) => () => Promise.resolve({ opened: collectionPaths, failed: [], invalid: [] })
    );
    mountCollection.mockReset().mockImplementation(() => () => Promise.resolve());
    invalidateCollectionMount.mockClear();
  });

  const createSharedStore = (activeWorkspaceUid = WS_A) => createStore({
    activeWorkspaceUid,
    workspaces: [
      makeWorkspace(WS_A, SCRATCH_A, WS_A_PATH, [{ name: 'Shared', path: SHARED_COLLECTION_PATH }]),
      makeWorkspace(WS_B, SCRATCH_B, WS_B_PATH, [{ name: 'Shared', path: SHARED_COLLECTION_PATH }])
    ],
    collections: [makeCollection(SHARED_COLLECTION_UID, SHARED_COLLECTION_PATH)]
  });

  const installSharedSwitchIpc = (selectWorkspace = () => Promise.resolve({ selected: true })) => {
    window.ipcRenderer.invoke = jest.fn((channel, ...args) => {
      if (channel === 'renderer:snapshot:get') return Promise.resolve(null);
      if (channel === 'renderer:get-global-environments') {
        return Promise.resolve({ globalEnvironments: [], activeGlobalEnvironmentUid: null });
      }
      if (channel === 'renderer:load-workspace-collections') {
        return Promise.resolve([{ name: 'Shared', path: SHARED_COLLECTION_PATH }]);
      }
      if (channel === 'renderer:load-unopenable-workspace-collections') return Promise.resolve([]);
      if (channel === 'renderer:load-workspace-apispecs') return Promise.resolve([]);
      if (channel === 'renderer:set-collection-workspace') return selectWorkspace(...args);
      return Promise.resolve(null);
    });
  };

  it('keeps a mounted collection selected without reopening it', async () => {
    installSharedSwitchIpc();

    const store = createSharedStore();
    await store.dispatch(switchWorkspace(WS_B));

    expect(window.ipcRenderer.invoke).toHaveBeenCalledWith(
      'renderer:set-collection-workspace',
      SHARED_COLLECTION_UID,
      WS_B_PATH
    );
    expect(openMultipleCollections).not.toHaveBeenCalled();
    expect(mountCollection).not.toHaveBeenCalled();
  });

  it('routes a detached collection through verified open and remount without exception logging', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    const consoleWarn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    installSharedSwitchIpc(() => Promise.resolve({ requiresOpen: true }));

    const store = createSharedStore();
    await store.dispatch(switchWorkspace(WS_B));

    expect(openMultipleCollections).toHaveBeenCalledWith(
      [SHARED_COLLECTION_PATH],
      {
        workspacePath: WS_B_PATH,
        workspaceUid: WS_B,
        switchGeneration: expect.any(Number),
        dontSendDisplayErrors: true,
        silent: true
      }
    );
    expect(window.ipcRenderer.invoke.mock.calls.filter(
      ([channel]) => channel === 'renderer:set-collection-workspace'
    )).toEqual([['renderer:set-collection-workspace', SHARED_COLLECTION_UID, WS_B_PATH]]);
    expect(mountCollection).toHaveBeenCalledWith(expect.objectContaining({
      collectionUid: SHARED_COLLECTION_UID,
      collectionPathname: SHARED_COLLECTION_PATH,
      workspacePathname: WS_B_PATH,
      skipTabRestore: true
    }));
    expect(consoleError).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
    consoleError.mockRestore();
    consoleWarn.mockRestore();
  });

  it('does not treat an unknown collection rejection as a request to open', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    installSharedSwitchIpc(() => Promise.reject(new Error('Collection is not registered in this app session')));

    const store = createSharedStore();
    await store.dispatch(switchWorkspace(WS_B));

    expect(openMultipleCollections).not.toHaveBeenCalled();
    expect(mountCollection).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledWith(
      'Failed to load workspace collections:',
      expect.objectContaining({ message: 'Collection is not registered in this app session' })
    );
    consoleError.mockRestore();
  });

  it('does not remount a detached collection after its workspace switch becomes stale', async () => {
    let resolveWorkspaceBOpen;
    let markWorkspaceBOpenStarted;
    const workspaceBOpenStarted = new Promise((resolve) => { markWorkspaceBOpenStarted = resolve; });
    openMultipleCollections.mockImplementation((collectionPaths, options) => () => {
      if (options.workspaceUid !== WS_B) {
        return Promise.resolve({ opened: collectionPaths, failed: [], invalid: [] });
      }
      markWorkspaceBOpenStarted();
      return new Promise((resolve) => { resolveWorkspaceBOpen = resolve; });
    });
    installSharedSwitchIpc((collectionUid, workspacePathname) => Promise.resolve(
      workspacePathname === WS_B_PATH ? { requiresOpen: true } : { selected: true }
    ));

    const store = createSharedStore();
    const switchToB = store.dispatch(switchWorkspace(WS_B));
    await workspaceBOpenStarted;
    await store.dispatch(switchWorkspace(WS_A));
    resolveWorkspaceBOpen({ opened: [SHARED_COLLECTION_PATH], failed: [], invalid: [] });
    await switchToB;

    expect(store.getState().workspaces.activeWorkspaceUid).toBe(WS_A);
    expect(mountCollection).not.toHaveBeenCalled();
  });

  it('verified-opens a shared collection before remounting after removal cleanup', async () => {
    window.ipcRenderer.invoke = jest.fn((channel) => {
      if (channel === 'renderer:remove-collection-from-workspace') return Promise.resolve(true);
      if (channel === 'renderer:set-collection-workspace') return Promise.resolve({ requiresOpen: true });
      return Promise.resolve(null);
    });

    const store = createSharedStore(WS_B);
    await store.dispatch(removeCollectionFromWorkspaceAction(WS_A, SHARED_COLLECTION_PATH));

    expect(openMultipleCollections).toHaveBeenCalledWith(
      [SHARED_COLLECTION_PATH],
      {
        workspacePath: WS_B_PATH,
        workspaceUid: WS_B,
        switchGeneration: expect.any(Number),
        dontSendDisplayErrors: true,
        silent: true
      }
    );
    expect(mountCollection).toHaveBeenCalledWith(expect.objectContaining({
      collectionUid: SHARED_COLLECTION_UID,
      workspacePathname: WS_B_PATH,
      skipTabRestore: true
    }));
  });

  it('removes and remounts shared Windows collection aliases as one identity', async () => {
    const windowsCollectionPath = 'C:\\Users\\Alice\\Collections\\Shared';
    const deviceCollectionPath = '\\\\?\\C:\\Users\\Alice\\Collections\\Shared\\';
    const slashCollectionPath = 'c:/users/alice/collections/shared';
    const store = createStore({
      activeWorkspaceUid: WS_B,
      workspaces: [
        makeWorkspace(WS_A, SCRATCH_A, WS_A_PATH, [{ name: 'Shared', path: deviceCollectionPath }]),
        makeWorkspace(WS_B, SCRATCH_B, WS_B_PATH, [{ name: 'Shared', path: slashCollectionPath }])
      ],
      collections: [makeCollection(SHARED_COLLECTION_UID, windowsCollectionPath)]
    });
    window.ipcRenderer.invoke = jest.fn((channel) => {
      if (channel === 'renderer:remove-collection-from-workspace') return Promise.resolve(true);
      if (channel === 'renderer:set-collection-workspace') return Promise.resolve({ selected: true });
      return Promise.resolve(null);
    });

    await store.dispatch(removeCollectionFromWorkspaceAction(WS_A, slashCollectionPath));

    expect(store.getState().workspaces.workspaces.find((workspace) => workspace.uid === WS_A).collections).toEqual([]);
    expect(store.getState().collections.collections).toEqual(expect.arrayContaining([
      expect.objectContaining({ uid: SHARED_COLLECTION_UID, pathname: windowsCollectionPath })
    ]));
    expect(mountCollection).toHaveBeenCalledWith(expect.objectContaining({
      collectionUid: SHARED_COLLECTION_UID,
      collectionPathname: windowsCollectionPath,
      workspacePathname: WS_B_PATH
    }));
    expect(openMultipleCollections).not.toHaveBeenCalled();
  });

  it('keeps and remounts a shared collection during an A-to-B removal race', async () => {
    let resolveRemoval;
    let markRemovalStarted;
    let selectionAttempts = 0;
    const removalStarted = new Promise((resolve) => {
      markRemovalStarted = resolve;
    });

    window.ipcRenderer.invoke = jest.fn((channel, ...args) => {
      if (channel === 'renderer:remove-collection-from-workspace') {
        markRemovalStarted();
        return new Promise((resolve) => {
          resolveRemoval = resolve;
        });
      }
      if (channel === 'renderer:snapshot:get') return Promise.resolve(null);
      if (channel === 'renderer:get-global-environments') {
        return Promise.resolve({ globalEnvironments: [], activeGlobalEnvironmentUid: null });
      }
      if (channel === 'renderer:load-workspace-collections') {
        return Promise.resolve([{ name: 'Shared', path: SHARED_COLLECTION_PATH }]);
      }
      if (channel === 'renderer:load-unopenable-workspace-collections') return Promise.resolve([]);
      if (channel === 'renderer:load-workspace-apispecs') return Promise.resolve([]);
      if (channel === 'renderer:set-collection-workspace') {
        selectionAttempts += 1;
        return Promise.resolve(selectionAttempts === 1 ? { requiresOpen: true } : { selected: true });
      }
      return Promise.resolve(null);
    });

    const store = createSharedStore();
    const removal = store.dispatch(removeCollectionFromWorkspaceAction(WS_A, SHARED_COLLECTION_PATH));
    await removalStarted;
    await store.dispatch(switchWorkspace(WS_B));
    resolveRemoval(true);
    await removal;

    const state = store.getState();
    expect(state.collections.collections.some((collection) => collection.uid === SHARED_COLLECTION_UID)).toBe(true);
    expect(state.workspaces.workspaces.find((workspace) => workspace.uid === WS_A).collections).toEqual([]);
    expect(state.workspaces.workspaces.find((workspace) => workspace.uid === WS_B).collections).toEqual([
      { name: 'Shared', path: SHARED_COLLECTION_PATH }
    ]);
    expect(window.ipcRenderer.invoke).toHaveBeenCalledWith(
      'renderer:set-collection-workspace',
      SHARED_COLLECTION_UID,
      WS_B_PATH
    );
    expect(openMultipleCollections).toHaveBeenCalledWith(
      [SHARED_COLLECTION_PATH],
      expect.objectContaining({
        workspacePath: WS_B_PATH,
        workspaceUid: WS_B,
        dontSendDisplayErrors: true,
        silent: true
      })
    );
    expect(mountCollection).toHaveBeenCalledWith(expect.objectContaining({
      collectionUid: SHARED_COLLECTION_UID,
      workspacePathname: WS_B_PATH,
      skipTabRestore: true
    }));
    expect(invalidateCollectionMount).not.toHaveBeenCalled();
  });
});
