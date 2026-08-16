import get from 'lodash/get';
import each from 'lodash/each';
import filter from 'lodash/filter';
import { createListenerMiddleware } from '@reduxjs/toolkit';
import { removeTaskFromQueue } from 'providers/ReduxStore/slices/app';
import { addTab, makeTabPermanent } from 'providers/ReduxStore/slices/tabs';
import {
  collectionAddFileEvent,
  collectionChangeFileEvent,
  collectionLoadedFromTree,
  restoreDuplicatedRequest,
  restoreTransientRequest
} from 'providers/ReduxStore/slices/collections';
import { findCollectionByUid, findItemInCollectionByPathname, getDefaultRequestPaneTab, findItemInCollectionByItemUid } from 'utils/collections/index';
import { taskTypes } from './utils';

const taskMiddleware = createListenerMiddleware();

const openQueuedRequests = (collectionUid, listenerApi) => {
  const openRequestTasks = filter(listenerApi.getState().app.taskQueue, { type: taskTypes.OPEN_REQUEST });
  each(openRequestTasks, (task) => {
    if (collectionUid !== task.collectionUid) return;

    let state = listenerApi.getState();
    let collection = findCollectionByUid(state.collections.collections, collectionUid);
    if (!collection || collection.mountStatus !== 'mounted') return;
    if (collection.isLoading && !task.duplicateRequest && !task.transientRequest) return;

    let item = findItemInCollectionByPathname(collection, task.itemPathname);
    if (!item) return;

    if (task.transientRequest) {
      listenerApi.dispatch(
        restoreTransientRequest({
          collectionUid,
          itemPathname: task.itemPathname,
          draftSnapshot: task.transientRequest.draftSnapshot
        })
      );

      state = listenerApi.getState();
      collection = findCollectionByUid(state.collections.collections, collectionUid);
      item = collection ? findItemInCollectionByPathname(collection, task.itemPathname) : null;
      if (!item?.isTransient) return;
    }

    if (task.duplicateRequest) {
      listenerApi.dispatch(
        restoreDuplicatedRequest({
          collectionUid,
          itemPathname: task.itemPathname,
          logicalParentUid: task.duplicateRequest.logicalParentUid,
          logicalSourceItemUid: task.duplicateRequest.logicalSourceItemUid,
          hasFileModeDraft: task.duplicateRequest.hasFileModeDraft,
          draftSnapshot: task.duplicateRequest.draftSnapshot
        })
      );

      state = listenerApi.getState();
      collection = findCollectionByUid(state.collections.collections, collectionUid);
      item = collection ? findItemInCollectionByPathname(collection, task.itemPathname) : null;
      if (!item?.isTransientDuplicate) return;

      const sourceTabExists = state.tabs.tabs.some((tab) => tab.uid === task.duplicateRequest.sourceTabUid);
      if (sourceTabExists) {
        listenerApi.dispatch(makeTabPermanent({ uid: task.duplicateRequest.sourceTabUid }));
      }
    }

    listenerApi.dispatch(
      addTab({
        uid: item.uid,
        collectionUid: collection.uid,
        type: item.type,
        pathname: item.pathname,
        requestPaneTab: getDefaultRequestPaneTab(item),
        preview: task?.preview ?? true,
        replacePreview: task?.replacePreview ?? true,
        ...(item.isTransient ? { isTransient: true } : {})
      })
    );
    listenerApi.dispatch(removeTaskFromQueue({ taskUid: task.uid }));
  });
};

/*
 * When a new request is created in the app, a task to open the request is added to the queue.
 * We wait for the File IO to complete, after which the "collectionAddFileEvent" gets dispatched.
 * This middleware listens for the event and checks if there is a task in the queue that matches
 * the collectionUid and itemPathname. If there is a match, we open the request and remove the task
 * from the queue.
 */
taskMiddleware.startListening({
  actionCreator: collectionAddFileEvent,
  effect: (action, listenerApi) => {
    const collectionUid = get(action, 'payload.file.meta.collectionUid');
    openQueuedRequests(collectionUid, listenerApi);
  }
});

// v2 tree push also acts as a signal for queued OPEN_REQUEST tasks.
taskMiddleware.startListening({
  actionCreator: collectionLoadedFromTree,
  effect: (action, listenerApi) => {
    const collectionUid = get(action, 'payload.collectionUid');
    openQueuedRequests(collectionUid, listenerApi);
  }
});

/*
 * When an example is created or cloned, a task to open the example is added to the queue.
 * We wait for the File IO to complete, after which the "collectionChangeFileEvent" gets dispatched.
 * This middleware listens for the event and checks if there is a task in the queue that matches
 * the collectionUid, itemPathname, and exampleIndex. If there is a match, we open the example
 * tab and remove the task from the queue.
 */
taskMiddleware.startListening({
  actionCreator: collectionChangeFileEvent,
  effect: (action, listenerApi) => {
    const state = listenerApi.getState();
    const collectionUid = get(action, 'payload.file.meta.collectionUid');

    const openExampleTasks = filter(state.app.taskQueue, { type: taskTypes.OPEN_EXAMPLE });
    each(openExampleTasks, (task) => {
      if (collectionUid === task.collectionUid) {
        const collection = findCollectionByUid(state.collections.collections, collectionUid);
        if (collection && collection.mountStatus === 'mounted' && !collection.isLoading) {
          const item = findItemInCollectionByItemUid(collection, task.itemUid);
          if (item && item.examples && item.examples.length > task.exampleIndex) {
            const example = item.examples[task.exampleIndex];
            if (example) {
              listenerApi.dispatch(addTab({
                uid: example.uid,
                collectionUid: collection.uid,
                type: 'response-example',
                itemUid: item.uid,
                pathname: item.pathname,
                exampleName: example.name,
                exampleIndex: task.exampleIndex,
                openInEditMode: !!task.openInEditMode
              }));
            }
          }
        }

        listenerApi.dispatch(removeTaskFromQueue({
          taskUid: task.uid
        }));
      }
    });
  }
});

export default taskMiddleware;
