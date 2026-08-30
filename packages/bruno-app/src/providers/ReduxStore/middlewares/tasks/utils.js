import { createAction } from '@reduxjs/toolkit';
import { areFileSystemPathsEqual, getFileSystemPathKey } from 'utils/common/path';

export const taskTypes = {
  OPEN_REQUEST: 'OPEN_REQUEST',
  OPEN_EXAMPLE: 'OPEN_EXAMPLE'
};

export const armOpenRequestTaskTimeout = createAction('tasks/armOpenRequestTaskTimeout');
export const cancelTask = createAction('tasks/cancelTask');

export const taskTerminalStatus = Object.freeze({
  ACKNOWLEDGED: 'acknowledged',
  TIMED_OUT: 'timed-out',
  CANCELLED: 'cancelled',
  INVALIDATED: 'invalidated',
  REPLACED: 'replaced',
  REMOVED: 'removed'
});

let nextTaskLifecycleId = 0;
const taskLifecycles = new Map();
const unmanagedTaskLifecycleIds = new WeakMap();

const createTaskLifecycleRecord = (taskUid, lifecycleId) => {
  let resolveCompletion;
  const completion = new Promise((resolve) => {
    resolveCompletion = resolve;
  });
  const record = {
    taskUid,
    lifecycleId,
    completion,
    resolveCompletion,
    armed: false,
    timer: null
  };
  taskLifecycles.set(lifecycleId, record);
  return record;
};

export const createTaskLifecycle = (taskUid) => {
  const lifecycleId = `${taskUid}:${nextTaskLifecycleId += 1}`;
  const record = createTaskLifecycleRecord(taskUid, lifecycleId);
  return Object.freeze({ taskUid, lifecycleId, completion: record.completion });
};

export const getTaskLifecycleId = (taskOrLifecycle) => {
  if (!taskOrLifecycle || typeof taskOrLifecycle !== 'object') return null;
  return taskOrLifecycle.lifecycleId
    || taskOrLifecycle.taskLifecycleId
    || unmanagedTaskLifecycleIds.get(taskOrLifecycle)
    || null;
};

export const registerTaskLifecycle = (task) => {
  let lifecycleId = getTaskLifecycleId(task);
  if (!lifecycleId) {
    lifecycleId = `${task.uid}:unmanaged:${nextTaskLifecycleId += 1}`;
    unmanagedTaskLifecycleIds.set(task, lifecycleId);
  }
  if (!taskLifecycles.has(lifecycleId)) {
    createTaskLifecycleRecord(task.uid, lifecycleId);
  }
  return lifecycleId;
};

export const isTaskLifecyclePending = (taskOrLifecycle) => {
  const lifecycleId = getTaskLifecycleId(taskOrLifecycle);
  return Boolean(lifecycleId && taskLifecycles.has(lifecycleId));
};

export const settleTaskLifecycle = (taskOrLifecycle, status, reason) => {
  const lifecycleId = getTaskLifecycleId(taskOrLifecycle);
  const record = lifecycleId ? taskLifecycles.get(lifecycleId) : null;
  if (!record) return null;

  if (record.timer !== null) {
    clearTimeout(record.timer);
  }
  taskLifecycles.delete(lifecycleId);
  const result = Object.freeze({
    taskUid: record.taskUid,
    lifecycleId,
    status,
    ...(reason ? { reason } : {})
  });
  record.resolveCompletion(result);
  return result;
};

export const armTaskLifecycle = (taskOrLifecycle, timeoutMs, onTimeout) => {
  const lifecycleId = getTaskLifecycleId(taskOrLifecycle);
  const record = lifecycleId ? taskLifecycles.get(lifecycleId) : null;
  if (!record || record.armed) return false;

  record.armed = true;
  record.timer = setTimeout(() => {
    if (taskLifecycles.get(lifecycleId) !== record) return;
    record.timer = null;
    onTimeout();
  }, timeoutMs);
  return true;
};

export const waitForTaskCompletion = (lifecycle) => lifecycle.completion;

export class TaskNotAcknowledgedError extends Error {
  constructor(result, message = `Task ${result.taskUid} was not acknowledged (${result.status})`) {
    super(message);
    this.name = 'TaskNotAcknowledgedError';
    this.result = result;
  }
}

export const requireTaskAcknowledgement = (result, message) => {
  if (result.status !== taskTerminalStatus.ACKNOWLEDGED) {
    throw new TaskNotAcknowledgedError(result, message);
  }
  return result;
};

const WINDOWS_DRIVE_PATH = /^[a-zA-Z]:[\\/]/;
const WINDOWS_UNC_PATH = /^(?:\\\\|\/\/)[^\\/?]+[\\/][^\\/]+(?:[\\/]|$)/;
const WINDOWS_DEVICE_PATH = /^(?:\\\\\?\\|\/\/\?\/)(?:UNC[\\/]|[a-zA-Z]:[\\/])/i;

const getPathFlavor = (pathname) => (
  WINDOWS_DRIVE_PATH.test(pathname)
  || WINDOWS_UNC_PATH.test(pathname)
  || WINDOWS_DEVICE_PATH.test(pathname)
    ? 'windows'
    : 'posix'
);

const canonicalizePath = (pathname) => {
  if (typeof pathname !== 'string') return null;
  const flavor = getPathFlavor(pathname);
  const value = getFileSystemPathKey(pathname);
  const absolute = flavor === 'windows'
    ? /^(?:[a-z]:\/|\/\/[^/]+\/[^/]+(?:\/|$))/i.test(value)
    : value.startsWith('/');
  return { absolute, flavor, value };
};

export { areFileSystemPathsEqual };

export const areOptionalFileSystemPathsEqual = (left, right) => {
  const normalizedLeft = left || null;
  const normalizedRight = right || null;
  if (normalizedLeft === null || normalizedRight === null) return normalizedLeft === normalizedRight;
  return areFileSystemPathsEqual(normalizedLeft, normalizedRight);
};

export const areMountGenerationsEqual = (left, right) => {
  if (left === right) return true;
  if (typeof left !== 'string' || typeof right !== 'string') return false;

  const canonicalLeft = canonicalizePath(left);
  const canonicalRight = canonicalizePath(right);
  return canonicalLeft.absolute
    && canonicalRight.absolute
    && canonicalLeft.flavor === canonicalRight.flavor
    && canonicalLeft.value === canonicalRight.value;
};

export const getCollectionMountGeneration = (state, collection) => {
  if (!collection) return null;

  return collection.mountGeneration
    ?? state.collections?.mountGenerations?.[collection.uid]
    ?? state.collections?.tempDirectories?.[collection.uid]
    ?? collection.importedAt
    ?? `${collection.uid}:${canonicalizePath(collection.pathname)?.value || ''}`;
};

export const getCollectionTaskScope = (state, collection) => {
  const workspace = state.workspaces?.workspaces?.find(
    (candidate) => candidate.uid === state.workspaces.activeWorkspaceUid
  );
  const mountedCollection = state.collections?.collections?.find(
    (candidate) => candidate.uid === collection?.uid
  );
  const collectionBelongsToWorkspace = Boolean(mountedCollection && (
    workspace?.scratchCollectionUid === mountedCollection.uid
    || workspace?.collections?.some((candidate) => candidate.path && (
      areFileSystemPathsEqual(candidate.path, mountedCollection.pathname)
    ))
  ));

  if (!workspace
    || !mountedCollection
    || !collectionBelongsToWorkspace
    || !areFileSystemPathsEqual(mountedCollection.pathname, collection.pathname)) {
    throw new Error('The active workspace or collection changed before the task was queued');
  }

  return {
    workspaceUid: workspace.uid,
    workspacePathname: workspace.pathname || null,
    collectionPathname: mountedCollection.pathname,
    mountGeneration: getCollectionMountGeneration(state, mountedCollection)
  };
};

export const isCollectionTaskScopeCurrent = (state, collection, taskScope) => {
  try {
    const currentScope = getCollectionTaskScope(state, collection);
    return currentScope.workspaceUid === taskScope?.workspaceUid
      && areOptionalFileSystemPathsEqual(currentScope.workspacePathname, taskScope.workspacePathname)
      && areFileSystemPathsEqual(currentScope.collectionPathname, taskScope.collectionPathname)
      && areMountGenerationsEqual(currentScope.mountGeneration, taskScope.mountGeneration);
  } catch {
    return false;
  }
};
