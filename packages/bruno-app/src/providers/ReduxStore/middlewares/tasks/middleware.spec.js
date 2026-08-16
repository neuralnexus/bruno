jest.mock('nanoid', () => {
  let counter = 0;
  return { customAlphabet: () => () => `task-test-uid-${counter += 1}` };
});

import { configureStore } from '@reduxjs/toolkit';
import appReducer, { insertTaskIntoQueue, removeTaskFromQueue } from 'providers/ReduxStore/slices/app';
import collectionsReducer, { collectionAddFileEvent } from 'providers/ReduxStore/slices/collections';
import tabsReducer from 'providers/ReduxStore/slices/tabs';
import { findItemInCollection } from 'utils/collections';
import taskMiddleware from './middleware';

const COLLECTION_UID = 'collection';
const SOURCE_UID = 'source';
const DUPLICATE_PATH = '/tmp/bruno-transient/duplicate.yml';

const makeStore = ({ classifyAsTransient = true } = {}) => configureStore({
  reducer: {
    app: appReducer,
    collections: collectionsReducer,
    tabs: tabsReducer
  },
  middleware: (getDefaultMiddleware) => getDefaultMiddleware().concat(taskMiddleware.middleware),
  preloadedState: {
    app: {
      taskQueue: [{
        uid: 'task',
        type: 'OPEN_REQUEST',
        collectionUid: COLLECTION_UID,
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
            raw: '# exact raw\n'
          }
        }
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
        }]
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
    }
  }
});

const addBootstrap = (store) => store.dispatch(collectionAddFileEvent({
  file: {
    meta: {
      collectionUid: COLLECTION_UID,
      pathname: DUPLICATE_PATH,
      name: 'duplicate.yml'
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
      raw: ''
    }
  }
}));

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
    store.dispatch(removeTaskFromQueue({ taskUid: 'task' }));
    store.dispatch(insertTaskIntoQueue({
      uid: 'transient-task',
      type: 'OPEN_REQUEST',
      collectionUid: COLLECTION_UID,
      itemPathname: DUPLICATE_PATH,
      preview: false,
      transientRequest: {
        draftSnapshot: {
          uid: 'snapshot',
          type: 'http-request',
          name: 'Untitled 1',
          seq: 2,
          request: { url: 'https://preset.example' },
          examples: []
        }
      }
    }));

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
});
