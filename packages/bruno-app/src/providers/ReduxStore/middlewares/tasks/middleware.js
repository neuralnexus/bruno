import get from 'lodash/get';
import each from 'lodash/each';
import filter from 'lodash/filter';
import { createListenerMiddleware } from '@reduxjs/toolkit';
import { insertTaskIntoQueue, removeAllTasksFromQueue, removeTaskFromQueue } from 'providers/ReduxStore/slices/app';
import { addTab, makeTabPermanent } from 'providers/ReduxStore/slices/tabs';
import { setActiveWorkspace } from 'providers/ReduxStore/slices/workspaces';
import {
  collectionAddFileEvent,
  collectionChangeFileEvent,
  collectionLoadedFromTree,
  restoreDuplicatedRequest,
  restoreTransientRequest,
  updateCollectionMountStatus
} from 'providers/ReduxStore/slices/collections';
import { findCollectionByUid, findItemInCollectionByPathname, getDefaultRequestPaneTab, findItemInCollectionByItemUid } from 'utils/collections/index';
import {
  areFileSystemPathsEqual,
  areMountGenerationsEqual,
  areOptionalFileSystemPathsEqual,
  armOpenRequestTaskTimeout,
  armTaskLifecycle,
  cancelTask,
  getCollectionMountGeneration,
  getTaskLifecycleId,
  registerTaskLifecycle,
  settleTaskLifecycle,
  taskTerminalStatus,
  taskTypes
} from './utils';

const taskMiddleware = createListenerMiddleware();
export const OPEN_REQUEST_TASK_ACK_TIMEOUT = 10000;

const hasOwn = (value, property) => Object.prototype.hasOwnProperty.call(value, property);
const isWorkspaceScopedTask = (task) => {
  const hasWorkspacePath = hasOwn(task, 'workspacePathname') || hasOwn(task, 'workspacePath');
  const workspacePathname = hasOwn(task, 'workspacePathname')
    ? task.workspacePathname
    : task.workspacePath;

  const hasConsistentWorkspacePaths = !hasOwn(task, 'workspacePathname')
    || !hasOwn(task, 'workspacePath')
    || areOptionalFileSystemPathsEqual(task.workspacePathname, task.workspacePath);
  const hasValidMountGeneration = typeof task?.mountGeneration === 'string'
    || (typeof task?.mountGeneration === 'number' && Number.isFinite(task.mountGeneration));

  return typeof task?.workspaceUid === 'string'
    && task.workspaceUid.length > 0
    && hasWorkspacePath
    && (workspacePathname === null || typeof workspacePathname === 'string')
    && typeof task.collectionPathname === 'string'
    && task.collectionPathname.length > 0
    && hasConsistentWorkspacePaths
    && hasValidMountGeneration;
};

const getActiveWorkspace = (state) => state.workspaces?.workspaces?.find(
  (workspace) => workspace.uid === state.workspaces.activeWorkspaceUid
);

const isTaskInActiveWorkspace = (task, state, collection) => {
  if (!isWorkspaceScopedTask(task)) return false;

  const activeWorkspace = getActiveWorkspace(state);
  if (!activeWorkspace || task.workspaceUid !== state.workspaces.activeWorkspaceUid) return false;

  const taskWorkspacePathname = hasOwn(task, 'workspacePathname')
    ? task.workspacePathname
    : task.workspacePath;
  if (!areOptionalFileSystemPathsEqual(taskWorkspacePathname, activeWorkspace.pathname)) return false;
  const collectionBelongsToWorkspace = activeWorkspace.scratchCollectionUid === collection?.uid
    || activeWorkspace.collections?.some((candidate) => (
      areFileSystemPathsEqual(candidate.path, collection?.pathname)
    ));
  if (!collectionBelongsToWorkspace) return false;

  if (collection?.pathname
    && !areFileSystemPathsEqual(task.collectionPathname, collection.pathname)) {
    return false;
  }

  return true;
};

const isTaskInCurrentMount = (task, state, collection, eventMountGeneration) => {
  if (!isWorkspaceScopedTask(task)) return false;
  if (!areMountGenerationsEqual(task.mountGeneration, getCollectionMountGeneration(state, collection))) return false;
  if (eventMountGeneration !== undefined
    && !areMountGenerationsEqual(eventMountGeneration, task.mountGeneration)) return false;
  return true;
};

const getCurrentQueuedTask = (state, taskUid) => {
  const queue = state.app.taskQueue;
  for (let index = queue.length - 1; index >= 0; index -= 1) {
    if (queue[index].uid === taskUid) return queue[index];
  }
  return null;
};

const isSameTaskLifecycle = (left, right) => {
  const leftLifecycleId = getTaskLifecycleId(left);
  const rightLifecycleId = getTaskLifecycleId(right);
  return leftLifecycleId || rightLifecycleId
    ? leftLifecycleId === rightLifecycleId
    : left === right;
};

const isCurrentQueuedTask = (task, state) => (
  isSameTaskLifecycle(task, getCurrentQueuedTask(state, task.uid))
);

const terminateTask = (task, listenerApi, status, reason) => {
  const isCurrent = isCurrentQueuedTask(task, listenerApi.getState());
  settleTaskLifecycle(task, status, reason);
  if (isCurrent) {
    listenerApi.dispatch(removeTaskFromQueue({ taskUid: task.uid }));
  }
};

const acknowledgeTask = (task, listenerApi) => {
  terminateTask(task, listenerApi, taskTerminalStatus.ACKNOWLEDGED);
};

const invalidateTask = (task, listenerApi, reason) => {
  terminateTask(task, listenerApi, taskTerminalStatus.INVALIDATED, reason);
};

const openQueuedRequests = (collectionUid, listenerApi, eventMountGeneration) => {
  const initialState = listenerApi.getState();
  const openRequestTasks = filter(initialState.app.taskQueue, { type: taskTypes.OPEN_REQUEST })
    .filter((task) => isCurrentQueuedTask(task, initialState));
  each(openRequestTasks, (task) => {
    if (collectionUid !== task.collectionUid) return;

    let state = listenerApi.getState();
    let collection = findCollectionByUid(state.collections.collections, collectionUid);
    if (!isTaskInActiveWorkspace(task, state, collection)
      || !isTaskInCurrentMount(task, state, collection, eventMountGeneration)) {
      invalidateTask(task, listenerApi, 'task scope changed');
      return;
    }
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

    state = listenerApi.getState();
    collection = findCollectionByUid(state.collections.collections, collectionUid);
    item = collection ? findItemInCollectionByPathname(collection, task.itemPathname) : null;
    if (!item
      || !isTaskInActiveWorkspace(task, state, collection)
      || !isTaskInCurrentMount(task, state, collection, eventMountGeneration)) {
      invalidateTask(task, listenerApi, 'task scope changed');
      return;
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
    acknowledgeTask(task, listenerApi);
  });
};

taskMiddleware.startListening({
  actionCreator: insertTaskIntoQueue,
  effect: (action, listenerApi) => {
    const task = action.payload;
    if (![taskTypes.OPEN_REQUEST, taskTypes.OPEN_EXAMPLE].includes(task?.type)) return;
    const replacedTasks = listenerApi.getOriginalState().app.taskQueue.filter(
      (queuedTask) => queuedTask.uid === task.uid
        && [taskTypes.OPEN_REQUEST, taskTypes.OPEN_EXAMPLE].includes(queuedTask.type)
    );
    registerTaskLifecycle(task);
    replacedTasks.forEach((replacedTask) => {
      settleTaskLifecycle(replacedTask, taskTerminalStatus.REPLACED, 'task uid was replaced');
    });
    if (!isWorkspaceScopedTask(task)) {
      terminateTask(task, listenerApi, taskTerminalStatus.CANCELLED, 'task scope is invalid');
    }
  }
});

taskMiddleware.startListening({
  actionCreator: armOpenRequestTaskTimeout,
  effect: (action, listenerApi) => {
    const state = listenerApi.getState();
    const lifecycleId = action.payload?.lifecycleId;
    const task = lifecycleId
      ? state.app.taskQueue.find((queuedTask) => getTaskLifecycleId(queuedTask) === lifecycleId)
      : getCurrentQueuedTask(state, action.payload?.taskUid);
    if (!task) return;
    if (![taskTypes.OPEN_REQUEST, taskTypes.OPEN_EXAMPLE].includes(task.type) || !isWorkspaceScopedTask(task)) {
      terminateTask(task, listenerApi, taskTerminalStatus.CANCELLED, 'task scope is invalid');
      return;
    }
    if (!isCurrentQueuedTask(task, state)) return;

    const timeoutMs = Math.min(
      Math.max(
        0,
        Number.isFinite(action.payload?.acknowledgementTimeoutMs)
          ? action.payload.acknowledgementTimeoutMs
          : Number.isFinite(task.acknowledgementTimeoutMs)
            ? task.acknowledgementTimeoutMs
            : OPEN_REQUEST_TASK_ACK_TIMEOUT
      ),
      OPEN_REQUEST_TASK_ACK_TIMEOUT
    );
    armTaskLifecycle(
      task,
      timeoutMs,
      () => terminateTask(task, listenerApi, taskTerminalStatus.TIMED_OUT, 'acknowledgement timed out')
    );
  }
});

taskMiddleware.startListening({
  actionCreator: cancelTask,
  effect: (action, listenerApi) => {
    const state = listenerApi.getState();
    const lifecycleId = action.payload?.lifecycleId;
    const task = lifecycleId
      ? state.app.taskQueue.find((queuedTask) => getTaskLifecycleId(queuedTask) === lifecycleId)
      : getCurrentQueuedTask(state, action.payload?.taskUid);
    const status = action.payload?.status === taskTerminalStatus.INVALIDATED
      ? taskTerminalStatus.INVALIDATED
      : taskTerminalStatus.CANCELLED;

    if (!task) {
      settleTaskLifecycle(action.payload, status, action.payload?.reason);
      return;
    }
    if (!isCurrentQueuedTask(task, state)) {
      settleTaskLifecycle(task, status, action.payload?.reason);
      return;
    }
    terminateTask(task, listenerApi, status, action.payload?.reason);
  }
});

taskMiddleware.startListening({
  actionCreator: removeTaskFromQueue,
  effect: (action, listenerApi) => {
    listenerApi.getOriginalState().app.taskQueue
      .filter((task) => task.uid === action.payload?.taskUid)
      .forEach((task) => {
        settleTaskLifecycle(task, taskTerminalStatus.REMOVED, 'task was removed from the queue');
      });
  }
});

taskMiddleware.startListening({
  actionCreator: removeAllTasksFromQueue,
  effect: (_action, listenerApi) => {
    listenerApi.getOriginalState().app.taskQueue.forEach((task) => {
      settleTaskLifecycle(task, taskTerminalStatus.REMOVED, 'all tasks were removed from the queue');
    });
  }
});

taskMiddleware.startListening({
  actionCreator: setActiveWorkspace,
  effect: (_action, listenerApi) => {
    const state = listenerApi.getState();
    state.app.taskQueue.filter((task) => (
      task.type === taskTypes.OPEN_REQUEST || task.type === taskTypes.OPEN_EXAMPLE
    )).filter((task) => isCurrentQueuedTask(task, state)).forEach((task) => {
      const collection = findCollectionByUid(state.collections.collections, task.collectionUid);
      if (!isTaskInActiveWorkspace(task, state, collection)) {
        invalidateTask(task, listenerApi, 'workspace changed');
      }
    });
  }
});

taskMiddleware.startListening({
  actionCreator: updateCollectionMountStatus,
  effect: (action, listenerApi) => {
    if (action.payload?.mountStatus === 'mounted') {
      openQueuedRequests(action.payload.collectionUid, listenerApi, action.payload.mountGeneration);
      return;
    }
    if (action.payload?.mountStatus !== 'unmounted') return;

    listenerApi.getState().app.taskQueue.filter((task) => (
      task.collectionUid === action.payload.collectionUid
      && (task.type === taskTypes.OPEN_REQUEST || task.type === taskTypes.OPEN_EXAMPLE)
    )).filter((task) => isCurrentQueuedTask(task, listenerApi.getState()))
      .forEach((task) => invalidateTask(task, listenerApi, 'collection mount was invalidated'));
  }
});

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
    const mountGeneration = get(action, 'payload.file.meta.mountGeneration');
    openQueuedRequests(collectionUid, listenerApi, mountGeneration);
  }
});

// v2 tree push also acts as a signal for queued OPEN_REQUEST tasks.
taskMiddleware.startListening({
  actionCreator: collectionLoadedFromTree,
  effect: (action, listenerApi) => {
    const collectionUid = get(action, 'payload.collectionUid');
    const mountGeneration = get(action, 'payload.mountGeneration');
    openQueuedRequests(collectionUid, listenerApi, mountGeneration);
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
    const collectionUid = get(action, 'payload.file.meta.collectionUid');
    const eventMountGeneration = get(action, 'payload.file.meta.mountGeneration');

    const initialState = listenerApi.getState();
    const openExampleTasks = filter(initialState.app.taskQueue, { type: taskTypes.OPEN_EXAMPLE })
      .filter((task) => isCurrentQueuedTask(task, initialState));
    each(openExampleTasks, (task) => {
      if (collectionUid === task.collectionUid) {
        const state = listenerApi.getState();
        const collection = findCollectionByUid(state.collections.collections, collectionUid);
        if (!isTaskInActiveWorkspace(task, state, collection)
          || !isTaskInCurrentMount(task, state, collection, eventMountGeneration)) {
          invalidateTask(task, listenerApi, 'task scope changed');
          return;
        }

        if (collection.mountStatus === 'mounted' && !collection.isLoading) {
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

        acknowledgeTask(task, listenerApi);
      }
    });
  }
});

export default taskMiddleware;
