jest.mock('nanoid', () => {
  let counter = 0;
  return { customAlphabet: () => () => `task-test-uid-${counter += 1}` };
});

import { configureStore } from '@reduxjs/toolkit';
import appReducer, { insertTaskIntoQueue, removeTaskFromQueue } from 'providers/ReduxStore/slices/app';
import collectionsReducer, {
  collectionAddFileEvent,
  collectionChangeFileEvent,
  collectionLoadedFromTree,
  updateCollectionMountStatus
} from 'providers/ReduxStore/slices/collections';
import tabsReducer from 'providers/ReduxStore/slices/tabs';
import workspacesReducer, { setActiveWorkspace } from 'providers/ReduxStore/slices/workspaces';
import { findItemInCollection } from 'utils/collections';
import taskMiddleware from './middleware';
import {
  armOpenRequestTaskTimeout,
  cancelTask,
  createTaskLifecycle,
  isTaskLifecyclePending,
  taskTerminalStatus,
  waitForTaskCompletion
} from './utils';

const COLLECTION_UID = 'collection';
const SOURCE_UID = 'source';
const DUPLICATE_PATH = '/tmp/bruno-transient/duplicate.yml';

const makeStore = ({
  classifyAsTransient = true,
  taskOverrides = {},
  collectionOverrides = {},
  workspaceOverrides = {}
} = {}) => configureStore({
  reducer: {
    app: appReducer,
    collections: collectionsReducer,
    tabs: tabsReducer,
    workspaces: workspacesReducer
  },
  middleware: (getDefaultMiddleware) => getDefaultMiddleware().concat(taskMiddleware.middleware),
  preloadedState: {
    app: {
      taskQueue: [{
        uid: 'task',
        type: 'OPEN_REQUEST',
        collectionUid: COLLECTION_UID,
        collectionPathname: '/collection',
        workspaceUid: 'workspace-a',
        workspacePathname: '/workspace-a',
        mountGeneration: classifyAsTransient ? '/tmp/bruno-transient' : `${COLLECTION_UID}:/collection`,
        itemPathname: DUPLICATE_PATH,
        preview: false,
        replacePreview: false,
        duplicateRequest: {
          sourceTabUid: SOURCE_UID,
          logicalParentUid: 'folder',
          logicalSourceItemUid: SOURCE_UID,
          hasFileModeDraft: true,
          draftSnapshot: {
            uid: 'snapshot',
            type: 'http-request',
            name: 'Source copy',
            seq: 2,
            request: { url: 'https://example.com/draft' },
            examples: [],
            raw: '# exact raw\n',
            rawStructuredContentFingerprint: 'source-content-fingerprint',
            _duplicateRawMetadataDetached: true
          }
        },
        ...taskOverrides
      }]
    },
    collections: {
      collections: [{
        uid: COLLECTION_UID,
        pathname: '/collection',
        mountStatus: 'mounted',
        items: [{
          uid: 'folder',
          type: 'folder',
          items: [{ uid: SOURCE_UID, type: 'http-request', pathname: '/collection/source.yml', request: {} }]
        }],
        ...collectionOverrides
      }],
      tempDirectories: classifyAsTransient ? { [COLLECTION_UID]: '/tmp/bruno-transient' } : {}
    },
    tabs: {
      tabs: [{
        uid: SOURCE_UID,
        collectionUid: COLLECTION_UID,
        type: 'http-request',
        pathname: '/collection/source.yml',
        preview: true
      }],
      activeTabUid: SOURCE_UID,
      recentlyClosedTabs: []
    },
    workspaces: {
      activeWorkspaceUid: 'workspace-a',
      workspaces: [
        {
          uid: 'workspace-a',
          pathname: '/workspace-a',
          collections: [{ name: 'Collection', path: '/collection' }],
          ...workspaceOverrides
        },
        { uid: 'workspace-b', pathname: '/workspace-b', collections: [] }
      ]
    }
  }
});

const makeBootstrapFile = ({ data = {}, meta = {}, ...fileState } = {}) => ({
  meta: {
    collectionUid: COLLECTION_UID,
    pathname: DUPLICATE_PATH,
    name: 'duplicate.yml',
    ...meta
  },
  data: {
    uid: 'duplicate',
    type: 'http-request',
    name: 'Temporary request',
    seq: 2,
    tags: [],
    request: { url: '' },
    settings: {},
    examples: [],
    raw: '',
    ...data
  },
  ...fileState
});

const addBootstrap = (store, overrides) => store.dispatch(collectionAddFileEvent({
  file: makeBootstrapFile(overrides)
}));

const queueLifecycleTask = (store, overrides = {}) => {
  const uid = overrides.uid || 'lifecycle-task';
  const lifecycle = createTaskLifecycle(uid);
  store.dispatch(insertTaskIntoQueue({
    uid,
    type: 'OPEN_REQUEST',
    collectionUid: COLLECTION_UID,
    collectionPathname: '/collection',
    workspaceUid: 'workspace-a',
    workspacePathname: '/workspace-a',
    mountGeneration: '/tmp/bruno-transient',
    itemPathname: '/collection/lifecycle.yml',
    ...overrides,
    taskLifecycleId: lifecycle.lifecycleId
  }));
  return lifecycle;
};

const changeBootstrap = (store, overrides) => store.dispatch(collectionChangeFileEvent({
  file: makeBootstrapFile(overrides)
}));

const pushBootstrapTree = (store, overrides) => {
  const file = makeBootstrapFile(overrides);
  return store.dispatch(collectionLoadedFromTree({
    collectionUid: COLLECTION_UID,
    mountGeneration: '/tmp/bruno-transient',
    tree: {
      items: [
        {
          uid: 'folder',
          type: 'folder',
          items: [{ uid: SOURCE_UID, type: 'http-request', pathname: '/collection/source.yml', request: {} }]
        },
        {
          ...file.data,
          filename: file.meta.name,
          pathname: file.meta.pathname,
          partial: file.partial,
          loading: file.loading,
          size: file.size,
          error: file.error
        }
      ],
      environments: []
    }
  }));
};

const queueOrdinaryTransient = (store) => {
  store.dispatch(removeTaskFromQueue({ taskUid: 'task' }));
  store.dispatch(insertTaskIntoQueue({
    uid: 'transient-task',
    type: 'OPEN_REQUEST',
    collectionUid: COLLECTION_UID,
    collectionPathname: '/collection',
    workspaceUid: 'workspace-a',
    workspacePathname: '/workspace-a',
    mountGeneration: '/tmp/bruno-transient',
    itemPathname: DUPLICATE_PATH,
    preview: false,
    transientRequest: {
      draftSnapshot: {
        uid: 'snapshot',
        type: 'http-request',
        name: 'Untitled 1',
        seq: 2,
        request: { url: 'https://preset.example' },
        examples: [],
        raw: '# ordinary restored raw\n'
      }
    }
  }));
};

const exerciseTransientWatcherRaces = (store, expected) => {
  for (let iteration = 0; iteration < 20; iteration += 1) {
    const overrides = {
      data: {
        name: 'Temporary request',
        request: { url: `https://bootstrap.invalid/${iteration}` },
        raw: `secret-free bootstrap ${iteration}`
      },
      partial: iteration % 2 === 0,
      loading: false,
      size: iteration,
      error: { iteration }
    };
    const events = [addBootstrap, changeBootstrap, pushBootstrapTree];
    const offset = iteration % events.length;
    const orderedEvents = [...events.slice(offset), ...events.slice(0, offset)];

    orderedEvents.forEach((event) => {
      event(store, overrides);
      const item = findItemInCollection(store.getState().collections.collections[0], 'duplicate');
      expect(item).toMatchObject({
        name: expected.name,
        request: { url: expected.url },
        raw: expected.raw,
        draft: {
          name: expected.name,
          request: { url: expected.url },
          raw: expected.raw
        },
        filename: 'duplicate.yml',
        pathname: DUPLICATE_PATH,
        partial: overrides.partial,
        loading: false,
        size: iteration,
        error: { iteration },
        isTransient: true
      });
    });
  }
};

describe('duplicate request task handling', () => {
  test('restores the duplicate before opening it and acknowledges the task', () => {
    const store = makeStore();

    addBootstrap(store);

    const state = store.getState();
    const duplicate = state.collections.collections[0].items.find((item) => item.uid === 'duplicate');
    expect(duplicate).toMatchObject({
      name: 'Source copy',
      isTransientDuplicate: true,
      logicalParentUid: 'folder',
      logicalSourceItemUid: SOURCE_UID,
      request: { url: 'https://example.com/draft' },
      raw: '# exact raw\n'
    });
    expect(state.tabs.tabs.find((tab) => tab.uid === SOURCE_UID)?.preview).toBe(false);
    expect(state.tabs.tabs.find((tab) => tab.uid === 'duplicate')).toMatchObject({
      pathname: DUPLICATE_PATH,
      preview: false,
      isTransient: true
    });
    expect(state.app.taskQueue).toHaveLength(0);
  });

  test('does not acknowledge a duplicate when the watcher item was not classified as transient', () => {
    const store = makeStore({ classifyAsTransient: false });

    addBootstrap(store);

    const state = store.getState();
    expect(state.tabs.tabs.some((tab) => tab.uid === 'duplicate')).toBe(false);
    expect(state.app.taskQueue).toHaveLength(1);
    const duplicate = findItemInCollection(state.collections.collections[0], 'duplicate');
    expect(duplicate.isTransient).toBeUndefined();
    expect(duplicate.isTransientDuplicate).toBeUndefined();
  });

  test('restores ordinary transient request data after the safe bootstrap is observed', () => {
    const store = makeStore();
    queueOrdinaryTransient(store);

    addBootstrap(store);

    const state = store.getState();
    const transient = state.collections.collections[0].items.find((item) => item.uid === 'duplicate');
    expect(transient).toMatchObject({
      name: 'Untitled 1',
      request: { url: 'https://preset.example' },
      draft: { request: { url: 'https://preset.example' } },
      isTransient: true
    });
    expect(transient.isTransientDuplicate).toBeUndefined();
    expect(state.tabs.tabs.find((tab) => tab.uid === 'duplicate')).toMatchObject({
      pathname: DUPLICATE_PATH,
      preview: false,
      isTransient: true
    });
    expect(state.app.taskQueue).toHaveLength(0);
  });

  test('preserves a restored duplicate through 20 repeated out-of-order add/change/tree events', () => {
    const store = makeStore();
    addBootstrap(store);

    exerciseTransientWatcherRaces(store, {
      name: 'Source copy',
      url: 'https://example.com/draft',
      raw: '# exact raw\n'
    });

    const duplicate = findItemInCollection(store.getState().collections.collections[0], 'duplicate');
    expect(duplicate).toMatchObject({
      isTransientDuplicate: true,
      _duplicateRawMetadataDetached: true,
      draft: { _duplicateRawMetadataDetached: true }
    });
  });

  test('preserves an ordinary restored transient draft through 20 repeated out-of-order events', () => {
    const store = makeStore();
    queueOrdinaryTransient(store);
    addBootstrap(store);

    exerciseTransientWatcherRaces(store, {
      name: 'Untitled 1',
      url: 'https://preset.example',
      raw: '# ordinary restored raw\n'
    });

    const transient = findItemInCollection(store.getState().collections.collections[0], 'duplicate');
    expect(transient.isTransientDuplicate).toBeUndefined();
  });

  test('acknowledges without focusing a request after its workspace becomes stale', () => {
    const store = makeStore({
      taskOverrides: {
        workspaceUid: 'workspace-a',
        workspacePathname: '/workspace-a',
        collectionPathname: '/collection',
        mountGeneration: '/tmp/bruno-transient'
      }
    });

    store.dispatch(setActiveWorkspace('workspace-b'));
    addBootstrap(store);

    const state = store.getState();
    expect(state.tabs.tabs.some((tab) => tab.uid === 'duplicate')).toBe(false);
    expect(state.tabs.activeTabUid).toBe(SOURCE_UID);
    expect(state.app.taskQueue).toHaveLength(0);
  });

  test('does not focus a request from a superseded collection mount', () => {
    const store = makeStore({
      taskOverrides: { mountGeneration: 'mount-1' },
      collectionOverrides: { mountGeneration: 'mount-2' }
    });

    addBootstrap(store);

    const state = store.getState();
    expect(state.tabs.tabs.some((tab) => tab.uid === 'duplicate')).toBe(false);
    expect(state.app.taskQueue).toHaveLength(0);
  });

  test('opens a task through Windows workspace, collection, and mount path aliases', () => {
    const store = makeStore({
      taskOverrides: {
        workspacePathname: 'c:/users/alice/workspace/.',
        collectionPathname: 'c:/users/alice/workspace/collections/demo/.',
        mountGeneration: 'c:/users/alice/appdata/local/temp/bruno-mount/.'
      },
      collectionOverrides: {
        pathname: 'C:\\Users\\Alice\\Workspace\\Collections\\Demo',
        mountGeneration: 'C:\\Users\\Alice\\AppData\\Local\\Temp\\Bruno-Mount'
      },
      workspaceOverrides: {
        pathname: 'C:\\Users\\Alice\\Workspace',
        collections: [{ path: 'C:\\Users\\Alice\\Workspace\\Collections\\Demo\\' }]
      }
    });

    addBootstrap(store, {
      meta: { mountGeneration: 'C:\\USERS\\ALICE\\APPDATA\\LOCAL\\TEMP\\BRUNO-MOUNT\\.' }
    });

    expect(store.getState().tabs.tabs.some((tab) => tab.uid === 'duplicate')).toBe(true);
    expect(store.getState().app.taskQueue).toHaveLength(0);
  });

  test('opens a request after its tree arrives while the collection is still mounting', () => {
    const store = makeStore({ collectionOverrides: { mountStatus: 'mounting' } });

    addBootstrap(store);
    expect(store.getState().app.taskQueue).toHaveLength(1);

    store.dispatch(updateCollectionMountStatus({
      collectionUid: COLLECTION_UID,
      mountStatus: 'mounted',
      mountGeneration: '/tmp/bruno-transient'
    }));

    expect(store.getState().tabs.tabs.some((tab) => tab.uid === 'duplicate')).toBe(true);
    expect(store.getState().app.taskQueue).toHaveLength(0);
  });

  test('does not start an acknowledgement timeout when a task is inserted', async () => {
    jest.useFakeTimers();
    try {
      const store = makeStore();
      store.dispatch(removeTaskFromQueue({ taskUid: 'task' }));
      store.dispatch(insertTaskIntoQueue({
        uid: 'unarmed-task',
        type: 'OPEN_REQUEST',
        collectionUid: COLLECTION_UID,
        collectionPathname: '/collection',
        workspaceUid: 'workspace-a',
        workspacePathname: '/workspace-a',
        mountGeneration: '/tmp/bruno-transient',
        itemPathname: '/collection/unarmed.yml'
      }));

      await jest.advanceTimersByTimeAsync(20000);
      expect(store.getState().app.taskQueue).toEqual([
        expect.objectContaining({ uid: 'unarmed-task' })
      ]);
      store.dispatch(removeTaskFromQueue({ taskUid: 'unarmed-task' }));
    } finally {
      jest.useRealTimers();
    }
  });

  test('fails closed when an open request task has no explicit workspace and mount scope', () => {
    const store = makeStore();
    store.dispatch(insertTaskIntoQueue({
      uid: 'unscoped-task',
      type: 'OPEN_REQUEST',
      collectionUid: COLLECTION_UID,
      itemPathname: '/collection/unscoped.yml'
    }));

    expect(store.getState().app.taskQueue.some((task) => task.uid === 'unscoped-task')).toBe(false);
  });

  test('expires an unacknowledged task only after it is armed', async () => {
    jest.useFakeTimers();
    try {
      const store = makeStore();
      store.dispatch(removeTaskFromQueue({ taskUid: 'task' }));
      store.dispatch(insertTaskIntoQueue({
        uid: 'armed-task',
        type: 'OPEN_REQUEST',
        collectionUid: COLLECTION_UID,
        collectionPathname: '/collection',
        workspaceUid: 'workspace-a',
        workspacePathname: '/workspace-a',
        mountGeneration: '/tmp/bruno-transient',
        itemPathname: '/collection/armed.yml'
      }));

      store.dispatch(armOpenRequestTaskTimeout({ taskUid: 'armed-task', acknowledgementTimeoutMs: 50 }));
      await jest.advanceTimersByTimeAsync(49);
      expect(store.getState().app.taskQueue).toEqual([
        expect.objectContaining({ uid: 'armed-task' })
      ]);
      await jest.advanceTimersByTimeAsync(1);
      expect(store.getState().app.taskQueue).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });

  test('does not reset an armed task deadline', async () => {
    jest.useFakeTimers();
    try {
      const store = makeStore();
      store.dispatch(removeTaskFromQueue({ taskUid: 'task' }));
      store.dispatch(insertTaskIntoQueue({
        uid: 'one-shot-arm-task',
        type: 'OPEN_REQUEST',
        collectionUid: COLLECTION_UID,
        collectionPathname: '/collection',
        workspaceUid: 'workspace-a',
        workspacePathname: '/workspace-a',
        mountGeneration: '/tmp/bruno-transient',
        itemPathname: '/collection/one-shot.yml'
      }));

      store.dispatch(armOpenRequestTaskTimeout({ taskUid: 'one-shot-arm-task', acknowledgementTimeoutMs: 50 }));
      await jest.advanceTimersByTimeAsync(40);
      store.dispatch(armOpenRequestTaskTimeout({ taskUid: 'one-shot-arm-task', acknowledgementTimeoutMs: 50 }));
      await jest.advanceTimersByTimeAsync(10);

      expect(store.getState().app.taskQueue).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });

  test('opens a request when its write commits after more than ten seconds', async () => {
    jest.useFakeTimers();
    try {
      const store = makeStore();
      const task = store.getState().app.taskQueue[0];
      store.dispatch(removeTaskFromQueue({ taskUid: task.uid }));
      store.dispatch(insertTaskIntoQueue({ ...task }));

      await jest.advanceTimersByTimeAsync(10001);
      expect(store.getState().app.taskQueue).toHaveLength(1);

      store.dispatch(armOpenRequestTaskTimeout({ taskUid: task.uid }));
      addBootstrap(store);

      expect(store.getState().tabs.tabs.some((tab) => tab.uid === 'duplicate')).toBe(true);
      expect(store.getState().app.taskQueue).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });

  test('does not recreate a task acknowledged before timeout arming', async () => {
    jest.useFakeTimers();
    try {
      const store = makeStore();
      store.dispatch(removeTaskFromQueue({ taskUid: 'task' }));
      store.dispatch(insertTaskIntoQueue({
        uid: 'early-ack-task',
        type: 'OPEN_REQUEST',
        collectionUid: COLLECTION_UID,
        collectionPathname: '/collection',
        workspaceUid: 'workspace-a',
        workspacePathname: '/workspace-a',
        mountGeneration: '/tmp/bruno-transient',
        itemPathname: '/collection/early.yml'
      }));
      store.dispatch(removeTaskFromQueue({ taskUid: 'early-ack-task' }));
      store.dispatch(armOpenRequestTaskTimeout({ taskUid: 'early-ack-task', acknowledgementTimeoutMs: 50 }));

      await jest.advanceTimersByTimeAsync(50);
      expect(store.getState().app.taskQueue).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('task lifecycle terminal results', () => {
  test('acknowledges a synchronous example watcher event dispatched during save before arming', async () => {
    const exampleItem = {
      uid: SOURCE_UID,
      type: 'http-request',
      pathname: '/collection/source.yml',
      request: {},
      examples: [{ uid: 'synchronous-example', name: 'Synchronous example' }]
    };
    const store = makeStore({ collectionOverrides: { items: [exampleItem] } });
    store.dispatch(removeTaskFromQueue({ taskUid: 'task' }));
    const lifecycle = queueLifecycleTask(store, {
      uid: 'synchronous-example',
      type: 'OPEN_EXAMPLE',
      itemUid: SOURCE_UID,
      exampleIndex: 0
    });

    const saveRequest = async () => {
      store.dispatch(collectionChangeFileEvent({
        file: {
          meta: { collectionUid: COLLECTION_UID, pathname: exampleItem.pathname },
          data: exampleItem
        }
      }));
    };
    await saveRequest();
    if (isTaskLifecyclePending(lifecycle)) {
      store.dispatch(armOpenRequestTaskTimeout({
        taskUid: lifecycle.taskUid,
        lifecycleId: lifecycle.lifecycleId
      }));
    }

    await expect(waitForTaskCompletion(lifecycle)).resolves.toMatchObject({
      status: taskTerminalStatus.ACKNOWLEDGED
    });
    expect(store.getState().tabs.tabs.some((tab) => tab.uid === 'synchronous-example')).toBe(true);
    expect(store.getState().app.taskQueue).toHaveLength(0);
  });

  test('accepts an acknowledgement event before the timeout is armed', async () => {
    const store = makeStore();
    const queuedTask = store.getState().app.taskQueue[0];
    store.dispatch(removeTaskFromQueue({ taskUid: queuedTask.uid }));
    const lifecycle = queueLifecycleTask(store, { ...queuedTask, uid: 'event-before-arm' });

    addBootstrap(store);

    await expect(waitForTaskCompletion(lifecycle)).resolves.toMatchObject({
      status: taskTerminalStatus.ACKNOWLEDGED
    });
    expect(isTaskLifecyclePending(lifecycle)).toBe(false);
  });

  test('does not time out while a save takes longer than ten seconds', async () => {
    jest.useFakeTimers();
    try {
      const store = makeStore();
      const queuedTask = store.getState().app.taskQueue[0];
      store.dispatch(removeTaskFromQueue({ taskUid: queuedTask.uid }));
      const lifecycle = queueLifecycleTask(store, { ...queuedTask, uid: 'slow-save-task' });

      await jest.advanceTimersByTimeAsync(10001);
      expect(isTaskLifecyclePending(lifecycle)).toBe(true);
      expect(store.getState().app.taskQueue.some((task) => task.uid === lifecycle.taskUid)).toBe(true);

      store.dispatch(armOpenRequestTaskTimeout({
        taskUid: lifecycle.taskUid,
        lifecycleId: lifecycle.lifecycleId
      }));
      addBootstrap(store);

      await expect(waitForTaskCompletion(lifecycle)).resolves.toMatchObject({
        status: taskTerminalStatus.ACKNOWLEDGED
      });
    } finally {
      jest.useRealTimers();
    }
  });

  test('returns timed-out after an armed acknowledgement deadline', async () => {
    jest.useFakeTimers();
    try {
      const store = makeStore();
      store.dispatch(removeTaskFromQueue({ taskUid: 'task' }));
      const lifecycle = queueLifecycleTask(store, { uid: 'timeout-result-task' });
      store.dispatch(armOpenRequestTaskTimeout({
        taskUid: lifecycle.taskUid,
        lifecycleId: lifecycle.lifecycleId,
        acknowledgementTimeoutMs: 50
      }));

      await jest.advanceTimersByTimeAsync(50);

      await expect(waitForTaskCompletion(lifecycle)).resolves.toMatchObject({
        status: taskTerminalStatus.TIMED_OUT
      });
      expect(isTaskLifecyclePending(lifecycle)).toBe(false);
      expect(store.getState().app.taskQueue).toHaveLength(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test('returns invalidated on a workspace switch', async () => {
    const store = makeStore();
    store.dispatch(removeTaskFromQueue({ taskUid: 'task' }));
    const lifecycle = queueLifecycleTask(store, { uid: 'workspace-switch-task' });

    store.dispatch(setActiveWorkspace('workspace-b'));

    await expect(waitForTaskCompletion(lifecycle)).resolves.toMatchObject({
      status: taskTerminalStatus.INVALIDATED,
      reason: 'workspace changed'
    });
  });

  test('returns invalidated when its collection mount is invalidated', async () => {
    const store = makeStore();
    store.dispatch(removeTaskFromQueue({ taskUid: 'task' }));
    const lifecycle = queueLifecycleTask(store, { uid: 'mount-invalidation-task' });

    store.dispatch(updateCollectionMountStatus({
      collectionUid: COLLECTION_UID,
      mountStatus: 'unmounted'
    }));

    await expect(waitForTaskCompletion(lifecycle)).resolves.toMatchObject({
      status: taskTerminalStatus.INVALIDATED,
      reason: 'collection mount was invalidated'
    });
  });

  test('returns cancelled when a producer write fails', async () => {
    const store = makeStore();
    store.dispatch(removeTaskFromQueue({ taskUid: 'task' }));
    const lifecycle = queueLifecycleTask(store, { uid: 'failed-write-task' });

    store.dispatch(cancelTask({
      taskUid: lifecycle.taskUid,
      lifecycleId: lifecycle.lifecycleId,
      reason: 'request write failed'
    }));

    await expect(waitForTaskCompletion(lifecycle)).resolves.toMatchObject({
      status: taskTerminalStatus.CANCELLED,
      reason: 'request write failed'
    });
    expect(store.getState().app.taskQueue).toHaveLength(0);
  });

  test('replaces a duplicate task without allowing the old timer to remove the replacement', async () => {
    jest.useFakeTimers();
    try {
      const store = makeStore();
      store.dispatch(removeTaskFromQueue({ taskUid: 'task' }));
      const first = queueLifecycleTask(store, { uid: 'replacement-task' });
      store.dispatch(armOpenRequestTaskTimeout({
        taskUid: first.taskUid,
        lifecycleId: first.lifecycleId,
        acknowledgementTimeoutMs: 50
      }));
      const replacement = queueLifecycleTask(store, { uid: 'replacement-task' });

      await expect(waitForTaskCompletion(first)).resolves.toMatchObject({
        status: taskTerminalStatus.REPLACED
      });
      await jest.advanceTimersByTimeAsync(50);
      expect(isTaskLifecyclePending(replacement)).toBe(true);
      expect(store.getState().app.taskQueue).toEqual([
        expect.objectContaining({
          uid: replacement.taskUid,
          taskLifecycleId: replacement.lifecycleId
        })
      ]);

      store.dispatch(cancelTask({
        taskUid: replacement.taskUid,
        lifecycleId: replacement.lifecycleId,
        reason: 'test cleanup'
      }));
      await expect(waitForTaskCompletion(replacement)).resolves.toMatchObject({
        status: taskTerminalStatus.CANCELLED
      });
    } finally {
      jest.useRealTimers();
    }
  });

  test('returns removed for generic queue removal instead of acknowledgement', async () => {
    const store = makeStore();
    store.dispatch(removeTaskFromQueue({ taskUid: 'task' }));
    const lifecycle = queueLifecycleTask(store, { uid: 'generic-removal-task' });

    store.dispatch(removeTaskFromQueue({ taskUid: lifecycle.taskUid }));

    await expect(waitForTaskCompletion(lifecycle)).resolves.toMatchObject({
      status: taskTerminalStatus.REMOVED
    });
  });
});

describe('response example task handling', () => {
  const exampleItem = {
    uid: SOURCE_UID,
    type: 'http-request',
    pathname: '/collection/source.yml',
    request: {},
    examples: [{ uid: 'example', name: 'Example' }]
  };
  const changeExample = (store, mountGeneration) => store.dispatch(collectionChangeFileEvent({
    file: {
      meta: {
        collectionUid: COLLECTION_UID,
        pathname: exampleItem.pathname,
        ...(mountGeneration ? { mountGeneration } : {})
      },
      data: exampleItem
    }
  }));

  test('fails closed when an open example task has no explicit scope', () => {
    const store = makeStore();

    store.dispatch(insertTaskIntoQueue({
      uid: 'unscoped-example',
      type: 'OPEN_EXAMPLE',
      collectionUid: COLLECTION_UID,
      itemUid: SOURCE_UID,
      exampleIndex: 0
    }));

    expect(store.getState().app.taskQueue.some((task) => task.uid === 'unscoped-example')).toBe(false);
  });

  test('expires an example task when the post-save watcher acknowledgement never arrives', async () => {
    jest.useFakeTimers();
    try {
      const store = makeStore();
      store.dispatch(removeTaskFromQueue({ taskUid: 'task' }));
      store.dispatch(insertTaskIntoQueue({
        uid: 'lost-example',
        type: 'OPEN_EXAMPLE',
        collectionUid: COLLECTION_UID,
        collectionPathname: '/collection',
        workspaceUid: 'workspace-a',
        workspacePathname: '/workspace-a',
        mountGeneration: '/tmp/bruno-transient',
        itemUid: SOURCE_UID,
        exampleIndex: 0,
        acknowledgementTimeoutMs: 50
      }));

      expect(store.getState().app.taskQueue).toEqual([
        expect.objectContaining({ uid: 'lost-example' })
      ]);
      store.dispatch(armOpenRequestTaskTimeout({ taskUid: 'lost-example' }));
      await jest.advanceTimersByTimeAsync(50);
      expect(store.getState().app.taskQueue).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });

  test('opens an example only once for its current workspace and mount', () => {
    const store = makeStore({
      taskOverrides: {
        type: 'OPEN_EXAMPLE',
        itemUid: SOURCE_UID,
        exampleIndex: 0,
        duplicateRequest: undefined
      },
      collectionOverrides: { items: [exampleItem] }
    });

    changeExample(store);
    changeExample(store);

    expect(store.getState().tabs.tabs.filter((tab) => tab.uid === 'example')).toEqual([expect.objectContaining({
      collectionUid: COLLECTION_UID,
      type: 'response-example',
      itemUid: SOURCE_UID
    })]);
    expect(store.getState().app.taskQueue).toHaveLength(0);
  });

  test('acknowledges without opening an example from a superseded mount', () => {
    const store = makeStore({
      taskOverrides: {
        type: 'OPEN_EXAMPLE',
        itemUid: SOURCE_UID,
        exampleIndex: 0,
        mountGeneration: 'mount-1',
        duplicateRequest: undefined
      },
      collectionOverrides: {
        mountGeneration: 'mount-2',
        items: [exampleItem]
      }
    });

    changeExample(store, 'mount-2');

    expect(store.getState().tabs.tabs.some((tab) => tab.uid === 'example')).toBe(false);
    expect(store.getState().app.taskQueue).toHaveLength(0);
  });
});
