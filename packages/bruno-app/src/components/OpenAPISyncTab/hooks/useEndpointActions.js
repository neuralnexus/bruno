import { useLayoutEffect, useRef, useState } from 'react';
import { useSelector, useStore } from 'react-redux';
import toast from 'react-hot-toast';
import { selectOpenAPISyncScopeKey } from 'providers/ReduxStore/slices/openapi-sync';
import { normalizePath } from 'utils/common/path';
import { getActiveWorkspaceContext } from 'utils/network';
import useScopeGeneration from './useScopeGeneration/index';

const useEndpointActions = (collection, collectionDrift, reloadDrift) => {
  const store = useStore();
  const scopeKey = useSelector((state) => selectOpenAPISyncScopeKey(state, collection.uid));
  const [pendingAction, setPendingActionState] = useState(null);
  const scopeIdentity = `${scopeKey || ''}::${normalizePath(collection.pathname || '')}`;
  const { captureScopeGeneration, isScopeGenerationCurrent } = useScopeGeneration(scopeIdentity);
  const actionGenerationRef = useRef(0);

  useLayoutEffect(() => {
    actionGenerationRef.current += 1;
    setPendingActionState(null);
    return () => {
      actionGenerationRef.current += 1;
    };
  }, [scopeIdentity]);

  const captureOperation = () => {
    const scopeGeneration = captureScopeGeneration();
    if (scopeGeneration === null) return null;
    let workspaceContext;
    try {
      workspaceContext = getActiveWorkspaceContext(store.getState());
    } catch (_error) {
      return null;
    }
    return {
      scopeGeneration,
      scopeKey,
      collectionUid: collection.uid,
      collectionPathname: collection.pathname,
      workspaceContext
    };
  };
  const isOperationCurrent = (operation) => {
    if (!operation || !isScopeGenerationCurrent(operation.scopeGeneration)) return false;
    const state = store.getState();
    let workspaceContext;
    try {
      workspaceContext = getActiveWorkspaceContext(state);
    } catch (_error) {
      return false;
    }
    const activeWorkspace = state.workspaces?.workspaces?.find(
      (candidate) => candidate.uid === workspaceContext.workspaceUid
    );
    const currentCollection = state.collections?.collections?.find(
      (candidate) => candidate.uid === operation.collectionUid
        && normalizePath(candidate.pathname) === normalizePath(operation.collectionPathname)
    );
    const collectionBelongsToWorkspace = Boolean(currentCollection && (
      activeWorkspace?.scratchCollectionUid === currentCollection.uid
      || activeWorkspace?.collections?.some((candidate) => candidate.path
        && normalizePath(candidate.path) === normalizePath(currentCollection.pathname))
    ));
    return selectOpenAPISyncScopeKey(state, operation.collectionUid) === operation.scopeKey
      && workspaceContext.workspaceUid === operation.workspaceContext.workspaceUid
      && normalizePath(workspaceContext.workspacePathname || '')
      === normalizePath(operation.workspaceContext.workspacePathname || '')
      && collectionBelongsToWorkspace;
  };
  const isActionCurrent = (operation) => (
    operation?.operationGeneration === actionGenerationRef.current
    && isOperationCurrent(operation)
  );
  const queuePendingAction = (action) => {
    const scope = captureOperation();
    if (!isOperationCurrent(scope)) return;
    setPendingActionState({ ...action, scope });
  };
  const setPendingAction = (action) => {
    if (action !== null || !pendingAction || isOperationCurrent(pendingAction.scope)) {
      setPendingActionState(action);
    }
  };

  // Action execution helper — runs IPC call(s), shows toast, reloads drift
  const executeEndpointAction = async (ipcCalls, successMsg, errorMsg, operation) => {
    if (!isActionCurrent(operation)) return;
    try {
      const { ipcRenderer } = window;
      const invoke = ([channel, params]) => ipcRenderer.invoke(channel, {
        ...params,
        collectionUid: operation.collectionUid,
        collectionPath: operation.collectionPathname,
        workspaceContext: operation.workspaceContext
      });
      if (Array.isArray(ipcCalls[0])) {
        await Promise.all(ipcCalls.map(invoke));
      } else {
        await invoke(ipcCalls);
      }
      if (!isActionCurrent(operation)) return;
      toast.success(successMsg);
      await reloadDrift();
      if (!isActionCurrent(operation)) return;
    } catch (err) {
      if (!isActionCurrent(operation)) return;
      console.error(`Error: ${errorMsg}`, err);
      toast.error(errorMsg);
    }
  };

  // Confirmation handlers — show modal before executing
  const handleResetEndpoint = (endpoint) => {
    queuePendingAction({
      type: 'reset-endpoint',
      title: 'Reset Endpoint',
      message: `Are you sure you want to reset "${endpoint.method} ${endpoint.path}" to match the spec? Your local changes will be lost.`,
      endpoint
    });
  };

  const handleResetAllModified = () => {
    if (!collectionDrift?.modified?.length) return;
    queuePendingAction({
      type: 'reset-all-modified',
      title: 'Reset All Modified',
      message: `Are you sure you want to reset ${collectionDrift.modified.length} modified endpoint(s) to match the spec? Your local changes will be lost.`
    });
  };

  const handleDeleteEndpoint = (endpoint) => {
    queuePendingAction({
      type: 'delete-endpoint',
      title: 'Delete Endpoint',
      message: `Are you sure you want to delete "${endpoint.method} ${endpoint.path}"? This action cannot be undone.`,
      endpoint
    });
  };

  const handleDeleteAllLocalOnly = () => {
    if (!collectionDrift?.localOnly?.length) return;
    queuePendingAction({
      type: 'delete-all-local',
      title: 'Delete All Local Endpoints',
      message: `Are you sure you want to delete ${collectionDrift.localOnly.length} local-only endpoint(s)? This action cannot be undone.`
    });
  };

  const handleRevertAllChanges = () => {
    const modifiedCount = collectionDrift?.modified?.length || 0;
    const missingCount = collectionDrift?.missing?.length || 0;
    const localOnlyCount = collectionDrift?.localOnly?.length || 0;

    queuePendingAction({
      type: 'revert-all',
      title: 'Revert All Changes',
      message: `Are you sure you want to revert all changes? This will reset ${modifiedCount} modified, restore ${missingCount} missing, and delete ${localOnlyCount} local-only endpoint(s).`
    });
  };

  const handleAddMissingEndpoint = (endpoint) => {
    queuePendingAction({
      type: 'restore-endpoint',
      title: 'Restore Endpoint',
      message: `Are you sure you want to restore "${endpoint.method} ${endpoint.path}" to your collection?`,
      endpoint
    });
  };

  const handleAddAllMissing = () => {
    if (!collectionDrift?.missing?.length) return;
    queuePendingAction({
      type: 'restore-all-missing',
      title: 'Restore All Missing',
      message: `Are you sure you want to restore ${collectionDrift.missing.length} missing endpoint(s) to your collection?`
    });
  };

  // Execute confirmed action
  const confirmPendingAction = async () => {
    if (!pendingAction) return;
    if (!isOperationCurrent(pendingAction.scope)) {
      if (isScopeGenerationCurrent(pendingAction.scope?.scopeGeneration)) {
        setPendingActionState(null);
      }
      return;
    }
    const operation = {
      ...pendingAction.scope,
      operationGeneration: ++actionGenerationRef.current
    };
    if (!isOperationCurrent(operation)) {
      setPendingActionState(null);
      return;
    }

    const { type, endpoint } = pendingAction;
    setPendingActionState(null);

    switch (type) {
      case 'reset-endpoint':
        return executeEndpointAction(
          ['renderer:reset-endpoints-to-spec', { collectionPath: collection.pathname, endpoints: [endpoint] }],
          `Reset ${endpoint.method} ${endpoint.path} to spec`,
          'Failed to reset endpoint',
          operation
        );
      case 'reset-all-modified':
        return executeEndpointAction(
          ['renderer:reset-endpoints-to-spec', { collectionPath: collection.pathname, endpoints: collectionDrift.modified }],
          `Reset ${collectionDrift.modified.length} endpoints to spec`,
          'Failed to reset endpoints',
          operation
        );
      case 'delete-endpoint':
        return executeEndpointAction(
          ['renderer:delete-endpoints', { collectionPath: collection.pathname, collectionUid: collection.uid, endpoints: [endpoint] }],
          `Deleted ${endpoint.method} ${endpoint.path}`,
          'Failed to delete endpoint',
          operation
        );
      case 'delete-all-local':
        return executeEndpointAction(
          ['renderer:delete-endpoints', { collectionPath: collection.pathname, collectionUid: collection.uid, endpoints: collectionDrift.localOnly }],
          `Deleted ${collectionDrift.localOnly.length} local-only endpoints`,
          'Failed to delete endpoints',
          operation
        );
      case 'revert-all': {
        const calls = [];
        if (collectionDrift?.modified?.length > 0) {
          calls.push(['renderer:reset-endpoints-to-spec', { collectionPath: collection.pathname, endpoints: collectionDrift.modified }]);
        }
        if (collectionDrift?.missing?.length > 0) {
          calls.push(['renderer:add-missing-endpoints', { collectionPath: collection.pathname, endpoints: collectionDrift.missing }]);
        }
        if (collectionDrift?.localOnly?.length > 0) {
          calls.push(['renderer:delete-endpoints', { collectionPath: collection.pathname, collectionUid: collection.uid, endpoints: collectionDrift.localOnly }]);
        }
        return executeEndpointAction(calls, 'All changes discarded successfully', 'Failed to discard changes', operation);
      }
      case 'restore-endpoint':
        return executeEndpointAction(
          ['renderer:add-missing-endpoints', { collectionPath: collection.pathname, endpoints: [endpoint] }],
          `Added ${endpoint.method} ${endpoint.path} to collection`,
          'Failed to add endpoint',
          operation
        );
      case 'restore-all-missing':
        return executeEndpointAction(
          ['renderer:add-missing-endpoints', { collectionPath: collection.pathname, endpoints: collectionDrift.missing }],
          `Added ${collectionDrift.missing.length} endpoints to collection`,
          'Failed to add endpoints',
          operation
        );
    }
  };

  return {
    pendingAction, setPendingAction,
    confirmPendingAction,
    handleResetEndpoint,
    handleResetAllModified,
    handleDeleteEndpoint,
    handleDeleteAllLocalOnly,
    handleRevertAllChanges,
    handleAddMissingEndpoint,
    handleAddAllMissing
  };
};

export default useEndpointActions;
