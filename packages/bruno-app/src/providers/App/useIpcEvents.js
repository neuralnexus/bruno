import { useEffect } from 'react';
import {
  updateCookies,
  updatePreferences,
  setGitVersion,
  setIsOpeningCollection
} from 'providers/ReduxStore/slices/app';
import {
  updateServerStatus,
  addRequestLogEntries,
  syncRunningMockServers
} from 'providers/ReduxStore/slices/mock-server/index';
import { isMockServerLogListening } from 'utils/mock-server/mock-server-log-subscription';
import { syncMockServersFromWorkspaceStore } from 'utils/mock-server/mock-server-instances';
import {
  addTab,
  cancelTabHydration,
  startTabHydration
} from 'providers/ReduxStore/slices/tabs';
import {
  brunoConfigUpdateEvent,
  collectionAddDirectoryEvent,
  collectionAddFileEvent,
  collectionChangeFileEvent,
  collectionRenamedEvent,
  collectionUnlinkDirectoryEvent,
  collectionUnlinkEnvFileEvent,
  collectionUnlinkFileEvent,
  processEnvUpdateEvent,
  workspaceEnvUpdateEvent,
  requestCancelled,
  runFolderEvent,
  runRequestEvent,
  scriptEnvironmentUpdateEvent,
  runtimeVariablesUpdateEvent,
  streamDataReceived,
  setDotEnvVariables
} from 'providers/ReduxStore/slices/collections';
import { collectionAddEnvFileEvent, openCollectionEvent, hydrateCollectionWithUiStateSnapshot, persistActiveEnvironment, collectionVariablesUpdateEvent, forgetCollectionMountBackendGeneration, invalidateCollectionMount, mountCollection, openMultipleCollections } from 'providers/ReduxStore/slices/collections/actions';
import {
  workspaceOpenedEvent,
  workspaceConfigUpdatedEvent,
  hydrateSnapshotForOpenedCollection,
  restoreActiveWorkspaceFromSnapshot
} from 'providers/ReduxStore/slices/workspaces/actions';
import { getWorkspaceSwitchGeneration } from 'providers/ReduxStore/workspace-switch-generation';
import { workspaceDotEnvUpdateEvent, setWorkspaceDotEnvVariables } from 'providers/ReduxStore/slices/workspaces';
import toast from 'react-hot-toast';
import { useDispatch, useStore } from 'react-redux';
import { isElectron } from 'utils/common/platform';
import { globalEnvironmentsUpdateEvent, updateGlobalEnvironments, _clearScriptGlobalEnvBaseline } from 'providers/ReduxStore/slices/global-environments';
import { collectionAddOauth2CredentialsByUrl, collectionClearOauth2CredentialsByCredentialsId, updateCollectionLoadingState, collectionLoadedFromTree, updateCollectionMountStatus, removeTransientDirectory } from 'providers/ReduxStore/slices/collections/index';
import { migrationProgressEvent } from 'providers/ReduxStore/slices/collection-migration';
import { addLog } from 'providers/ReduxStore/slices/logs';
import { loadNotifications } from 'providers/ReduxStore/slices/notifications';
import { updateSystemResources } from 'providers/ReduxStore/slices/performance';
import { apiSpecAddFileEvent, apiSpecChangeFileEvent } from 'providers/ReduxStore/slices/apiSpec';
import { normalizePath } from 'utils/common/path';

const normalizeWorkspacePathname = (pathname) => (
  !pathname || pathname === 'default' ? 'default' : normalizePath(pathname)
);

const getActiveWorkspace = (state) => state.workspaces?.workspaces?.find(
  (workspace) => workspace.uid === state.workspaces?.activeWorkspaceUid
);

const createActiveWorkspaceContext = (state, switchGeneration) => {
  const workspace = getActiveWorkspace(state);
  if (!workspace) return null;

  return {
    workspaceUid: workspace.uid,
    workspacePathname: workspace.pathname || null,
    switchGeneration
  };
};

const isCollectionOpenContextCurrent = (state, context, switchGeneration) => {
  const activeWorkspace = getActiveWorkspace(state);
  return Boolean(
    activeWorkspace
    && context
    && activeWorkspace.uid === context.workspaceUid
    && normalizeWorkspacePathname(activeWorkspace.pathname) === normalizeWorkspacePathname(context.workspacePathname)
    && switchGeneration === context.switchGeneration
  );
};

const workspaceRegistrationMismatch = () => new Error(
  'Collection open workspace context does not match a registered workspace'
);

export const resolveCollectionOpenContext = (
  state,
  collectionPathname,
  options = {},
  currentSwitchGeneration,
  explicitOpenContext = null
) => {
  const activeWorkspace = getActiveWorkspace(state);
  if (!activeWorkspace) return null;

  const rawWorkspaceUid = options?.workspaceUid;
  const rawWorkspacePathname = options?.workspacePathname ?? options?.workspacePath;
  const hasWorkspaceUid = rawWorkspaceUid !== undefined && rawWorkspaceUid !== null;
  const hasWorkspacePathname = rawWorkspacePathname !== undefined && rawWorkspacePathname !== null;
  const hasSwitchGeneration = options?.switchGeneration !== undefined && options?.switchGeneration !== null;

  if (
    (hasWorkspaceUid && (typeof rawWorkspaceUid !== 'string' || !rawWorkspaceUid))
    || (hasWorkspacePathname && (typeof rawWorkspacePathname !== 'string' || !rawWorkspacePathname))
  ) {
    throw workspaceRegistrationMismatch();
  }
  if (hasSwitchGeneration && !Number.isSafeInteger(options.switchGeneration)) {
    throw new Error('Collection open switch generation is invalid');
  }

  let originatingWorkspace = null;
  if (hasWorkspaceUid) {
    originatingWorkspace = state.workspaces?.workspaces?.find(
      (workspace) => workspace.uid === rawWorkspaceUid
    );
    if (!originatingWorkspace) throw workspaceRegistrationMismatch();
  }

  if (hasWorkspacePathname) {
    const normalizedEventPathname = normalizeWorkspacePathname(rawWorkspacePathname);
    const workspacesByPathname = state.workspaces?.workspaces?.filter((workspace) => (
      rawWorkspacePathname === 'default'
        ? workspace.uid === 'default' || workspace.type === 'default'
        : normalizeWorkspacePathname(workspace.pathname) === normalizedEventPathname
    )) || [];

    if (workspacesByPathname.length !== 1) throw workspaceRegistrationMismatch();
    if (originatingWorkspace && originatingWorkspace.uid !== workspacesByPathname[0].uid) {
      throw workspaceRegistrationMismatch();
    }
    originatingWorkspace = workspacesByPathname[0];
  }

  if (hasSwitchGeneration && options.switchGeneration !== currentSwitchGeneration) {
    return null;
  }

  if (originatingWorkspace) {
    if (originatingWorkspace.uid !== activeWorkspace.uid) return null;
    return createActiveWorkspaceContext(state, currentSwitchGeneration);
  }

  const normalizedCollectionPathname = normalizePath(collectionPathname);
  const belongsToActiveWorkspace = Boolean(
    normalizedCollectionPathname
    && activeWorkspace.collections?.some(
      (collection) => normalizePath(collection.path) === normalizedCollectionPathname
    )
  );
  const isDefaultWorkspace = activeWorkspace.uid === 'default' || activeWorkspace.type === 'default';
  const isCurrentExplicitOpen = isCollectionOpenContextCurrent(
    state,
    explicitOpenContext,
    currentSwitchGeneration
  );

  if (!isDefaultWorkspace && !belongsToActiveWorkspace && !isCurrentExplicitOpen) {
    return null;
  }

  return createActiveWorkspaceContext(state, currentSwitchGeneration);
};

const STALE_COLLECTION_OPEN = Symbol('stale-collection-open');

export const runCollectionOpenActions = async ({
  context,
  dispatch,
  getState,
  getSwitchGeneration,
  openAction,
  hydrateAction
}) => {
  const startedTabHydrations = [];
  const isCurrent = () => isCollectionOpenContextCurrent(
    getState(),
    context,
    getSwitchGeneration()
  );
  const assertCurrent = () => {
    if (!isCurrent()) throw STALE_COLLECTION_OPEN;
  };
  const guardedGetState = () => {
    assertCurrent();
    return getState();
  };
  // Execute nested thunks against scoped dispatch/getState functions so an await
  // cannot make the open continue against a newer active workspace.
  const guardedDispatch = (action) => {
    assertCurrent();
    if (typeof action === 'function') {
      return action(guardedDispatch, guardedGetState);
    }
    if (action?.type === startTabHydration.type) {
      startedTabHydrations.push(action.payload);
    }
    return dispatch(action);
  };

  try {
    let openError = null;
    try {
      await guardedDispatch(openAction);
    } catch (error) {
      openError = error;
    }

    if (isCurrent()) {
      try {
        await guardedDispatch(hydrateAction);
      } catch (error) {
        if (!openError) openError = error;
      }
    }

    if (openError) throw openError;
    return isCurrent();
  } catch (error) {
    if (error !== STALE_COLLECTION_OPEN) throw error;
    return false;
  } finally {
    if (!isCurrent()) {
      startedTabHydrations.forEach((payload) => dispatch(cancelTabHydration(payload)));
    }
  }
};

const resolveCollectionFromRecoveryPayload = (state, payload = {}) => {
  const collection = state.collections?.collections?.find(
    (item) => item.uid === payload.collectionUid
  );
  if (!collection) return null;

  if (
    payload.collectionPathname
    && normalizePath(payload.collectionPathname) !== normalizePath(collection.pathname)
  ) {
    return null;
  }

  return collection;
};

export const resolveCollectionRecoveryContext = (state, payload = {}) => {
  const activeWorkspaceUid = state.workspaces?.activeWorkspaceUid;
  const activeWorkspace = state.workspaces?.workspaces?.find((workspace) => workspace.uid === activeWorkspaceUid);
  if (!activeWorkspace) return null;

  const collection = resolveCollectionFromRecoveryPayload(state, payload);
  if (!collection) return null;

  const normalizedCollectionPathname = normalizePath(collection.pathname);
  const belongsToActiveWorkspace = activeWorkspace.scratchCollectionUid === collection.uid
    || activeWorkspace.collections?.some(
      (workspaceCollection) => normalizePath(workspaceCollection.path) === normalizedCollectionPathname
    );
  if (!belongsToActiveWorkspace) return null;

  if (
    payload.workspacePathname
    && normalizeWorkspacePathname(payload.workspacePathname) !== normalizeWorkspacePathname(activeWorkspace.pathname)
  ) {
    const payloadWorkspace = state.workspaces?.workspaces?.find(
      (workspace) => normalizeWorkspacePathname(workspace.pathname) === normalizeWorkspacePathname(payload.workspacePathname)
    );
    const isSharedWithPayloadWorkspace = payloadWorkspace?.scratchCollectionUid === collection.uid
      || payloadWorkspace?.collections?.some(
        (workspaceCollection) => normalizePath(workspaceCollection.path) === normalizedCollectionPathname
      );
    if (!isSharedWithPayloadWorkspace) return null;
  }

  return {
    collection,
    workspace: activeWorkspace,
    workspacePathname: activeWorkspace.pathname || null
  };
};

export const isCollectionMountEventCurrent = (state, payload = {}, backend = null) => {
  const collection = resolveCollectionFromRecoveryPayload(state, payload);
  if (!collection || !['mounting', 'mounted'].includes(collection.mountStatus)) return false;
  return !backend || collection.mountBackend === backend;
};

const useIpcEvents = () => {
  const dispatch = useDispatch();
  const store = useStore();

  useEffect(() => {
    if (!isElectron()) {
      return () => {};
    }

    const { ipcRenderer } = window;

    // Context-free picker events need the origin captured before main-process IO.
    let collectionOpenDialogVisible = Boolean(store.getState().app?.isOpeningCollection);
    let explicitCollectionOpenContext = collectionOpenDialogVisible
      ? createActiveWorkspaceContext(store.getState(), getWorkspaceSwitchGeneration())
      : null;
    const removeCollectionOpenContextSubscription = store.subscribe(() => {
      const state = store.getState();
      const isVisible = Boolean(state.app?.isOpeningCollection);
      if (isVisible && (!collectionOpenDialogVisible || !explicitCollectionOpenContext)) {
        explicitCollectionOpenContext = createActiveWorkspaceContext(
          state,
          getWorkspaceSwitchGeneration()
        );
      } else if (!isVisible) {
        explicitCollectionOpenContext = null;
      }
      collectionOpenDialogVisible = isVisible;
    });

    const _collectionTreeUpdated = (type, val) => {
      if (window.__IS_DEV__) {
        console.log(type);
        console.log(val);
      }
      if (type === 'addDir') {
        dispatch(
          collectionAddDirectoryEvent({
            dir: val
          })
        );
      }
      if (type === 'addFile') {
        dispatch(
          collectionAddFileEvent({
            file: val
          })
        );
      }
      if (type === 'change') {
        dispatch(
          collectionChangeFileEvent({
            file: val
          })
        );
      }
      if (type === 'unlink') {
        setTimeout(() => {
          dispatch(
            collectionUnlinkFileEvent({
              file: val
            })
          );
        }, 100);
      }
      if (type === 'unlinkDir') {
        dispatch(
          collectionUnlinkDirectoryEvent({
            directory: val
          })
        );
      }
      if (type === 'addEnvironmentFile') {
        dispatch(collectionAddEnvFileEvent(val));
      }
      if (type === 'unlinkEnvironmentFile') {
        dispatch(collectionUnlinkEnvFileEvent(val));
      }
    };

    const _apiSpecTreeUpdated = (type, val) => {
      if (window.__IS_DEV__) {
        console.log('API Spec update:', type);
        console.log(val);
      }
      if (type === 'addFile') {
        dispatch(apiSpecAddFileEvent({ data: val }));
      }
      if (type === 'changeFile') {
        dispatch(apiSpecChangeFileEvent({ data: val }));
      }
    };
    ipcRenderer.invoke('renderer:ready');

    const removeCollectionTreeUpdateListener = ipcRenderer.on('main:collection-tree-updated', _collectionTreeUpdated);

    const removeApiSpecTreeUpdateListener = ipcRenderer.on('main:apispec-tree-updated', _apiSpecTreeUpdated);

    const removeCollectionMigrationProgressListener = ipcRenderer.on(
      'main:collection-migration-progress',
      (progress) => {
        dispatch(migrationProgressEvent(progress));
      }
    );

    const removeOpenCollectionListener = ipcRenderer.on('main:collection-opened', (pathname, uid, brunoConfig, options) => {
      let context;
      try {
        context = resolveCollectionOpenContext(
          store.getState(),
          pathname,
          options,
          getWorkspaceSwitchGeneration(),
          explicitCollectionOpenContext
        );
      } catch (error) {
        console.error('Failed to correlate opened collection with a workspace:', error);
        toast.error(error.message || 'An error occurred while opening the collection');
        return;
      }

      if (!context) return;

      runCollectionOpenActions({
        context,
        dispatch,
        getState: store.getState,
        getSwitchGeneration: getWorkspaceSwitchGeneration,
        openAction: openCollectionEvent(uid, pathname, brunoConfig, options),
        hydrateAction: hydrateSnapshotForOpenedCollection(pathname)
      }).catch((error) => {
        console.error('Failed to open collection:', error);
        toast.error(error.message || 'An error occurred while opening the collection');
      });
    });

    const removeOpenWorkspaceListener = ipcRenderer.on('main:workspace-opened', (workspacePath, workspaceUid, workspaceConfig) => {
      dispatch(workspaceOpenedEvent(workspacePath, workspaceUid, workspaceConfig));
    });

    const removeOpenCollectionModalListener = ipcRenderer.on('main:open-collection', () => {
      dispatch(setIsOpeningCollection(true));
    });

    const removeWorkspacesReadyListener = ipcRenderer.on('main:workspaces-ready', () => {
      dispatch(restoreActiveWorkspaceFromSnapshot());
    });

    const removeWorkspaceConfigUpdatedListener = ipcRenderer.on('main:workspace-config-updated', (workspacePath, workspaceUid, workspaceConfig) => {
      dispatch(workspaceConfigUpdatedEvent(workspacePath, workspaceUid, workspaceConfig));
    });

    const removeWorkspaceEnvironmentAddedListener = ipcRenderer.on('main:workspace-environment-added', (workspaceUid, file) => {
      const state = store.getState();
      const activeWorkspaceUid = state.workspaces?.activeWorkspaceUid;
      if (activeWorkspaceUid === workspaceUid) {
        const workspace = state.workspaces?.workspaces?.find((w) => w.uid === workspaceUid);
        if (workspace) {
          ipcRenderer.invoke('renderer:get-global-environments', {
            workspaceUid,
            workspacePath: workspace.pathname
          }).then((result) => {
            dispatch(updateGlobalEnvironments(result));
          }).catch((error) => {
            console.error('Error refreshing global environments:', error);
          });
        }
      }
    });

    const removeWorkspaceEnvironmentChangedListener = ipcRenderer.on('main:workspace-environment-changed', (workspaceUid, file) => {
      const state = store.getState();
      const activeWorkspaceUid = state.workspaces?.activeWorkspaceUid;
      if (activeWorkspaceUid === workspaceUid) {
        const workspace = state.workspaces?.workspaces?.find((w) => w.uid === workspaceUid);
        if (workspace) {
          ipcRenderer.invoke('renderer:get-global-environments', {
            workspaceUid,
            workspacePath: workspace.pathname
          }).then((result) => {
            dispatch(updateGlobalEnvironments(result));
          }).catch((error) => {
            console.error('Error refreshing global environments:', error);
          });
        }
      }
    });

    const removeWorkspaceEnvironmentDeletedListener = ipcRenderer.on('main:workspace-environment-deleted', (workspaceUid, environmentUid) => {
      const state = store.getState();
      const activeWorkspaceUid = state.workspaces?.activeWorkspaceUid;
      if (activeWorkspaceUid === workspaceUid) {
        const workspace = state.workspaces?.workspaces?.find((w) => w.uid === workspaceUid);
        if (workspace) {
          ipcRenderer.invoke('renderer:get-global-environments', {
            workspaceUid,
            workspacePath: workspace.pathname
          }).then((result) => {
            dispatch(updateGlobalEnvironments(result));
          }).catch((error) => {
            console.error('Error refreshing global environments:', error);
          });
        }
      }
    });

    const removeDisplayErrorListener = ipcRenderer.on('main:display-error', (error) => {
      if (typeof error === 'string') {
        return toast.error(error || 'Something went wrong!');
      }
      if (typeof error === 'object') {
        return toast.error(error.message || 'Something went wrong!');
      }
    });

    const removeRuntimeVariablesUpdateListener = ipcRenderer.on('main:runtime-variables-update', (val) => {
      dispatch(runtimeVariablesUpdateEvent(val));
    });

    const removeScriptEnvUpdateListener = ipcRenderer.on('main:script-environment-update', (val) => {
      dispatch(scriptEnvironmentUpdateEvent(val));
      if (val.collectionUid) {
        dispatch(persistActiveEnvironment(val.collectionUid));
      }
    });

    const removeGlobalEnvironmentVariablesUpdateListener = ipcRenderer.on('main:global-environment-variables-update', (val) => {
      dispatch(globalEnvironmentsUpdateEvent(val));
    });

    const removeCollectionVariablesUpdateListener = ipcRenderer.on('main:collection-variables-update', (val) => {
      dispatch(collectionVariablesUpdateEvent(val));
    });

    const removeCollectionRenamedListener = ipcRenderer.on('main:collection-renamed', (val) => {
      dispatch(collectionRenamedEvent(val));
    });

    const removeRunFolderEventListener = ipcRenderer.on('main:run-folder-event', (val) => {
      // Folder runs reuse the workspace baseline across N requests; clear it
      // per request so request N's global-env update doesn't diff against
      // request N-1's pre-flush snapshot.
      if (val.type === 'testrun-started' || val.type === 'request-queued') {
        dispatch(_clearScriptGlobalEnvBaseline());
      }
      dispatch(runFolderEvent(val));
    });

    const removeRunRequestEventListener = ipcRenderer.on('main:run-request-event', (val) => {
      dispatch(runRequestEvent(val));
    });

    const removeProcessEnvUpdatesListener = ipcRenderer.on('main:process-env-update', (val) => {
      dispatch(processEnvUpdateEvent(val));
    });

    const removeWorkspaceDotEnvUpdatesListener = ipcRenderer.on('main:workspace-dotenv-update', (val) => {
      dispatch(workspaceDotEnvUpdateEvent(val));
      dispatch(workspaceEnvUpdateEvent({ processEnvVariables: val.processEnvVariables }));
    });

    const removeDotEnvFileUpdateListener = ipcRenderer.on('main:dotenv-file-update', (val) => {
      const { type, collectionUid, workspaceUid, filename, variables, exists, processEnvVariables } = val;

      if (type === 'collection' && collectionUid) {
        dispatch(setDotEnvVariables({
          collectionUid,
          variables,
          exists,
          filename
        }));
        if (filename === '.env') {
          dispatch(processEnvUpdateEvent({ collectionUid, processEnvVariables }));
        }
      } else if (type === 'workspace' && workspaceUid) {
        dispatch(setWorkspaceDotEnvVariables({
          workspaceUid,
          variables,
          exists,
          filename
        }));
        if (filename === '.env') {
          dispatch(workspaceDotEnvUpdateEvent(val));
          dispatch(workspaceEnvUpdateEvent({ processEnvVariables }));
        }
      }
    });

    const removeConsoleLogListener = ipcRenderer.on('main:console-log', (val) => {
      console[val.type](...val.args);
      dispatch(addLog({
        type: val.type,
        args: val.args,
        timestamp: new Date().toISOString()
      }));
    });

    const removeSystemResourcesListener = ipcRenderer.on('main:filesync-system-resources', (resourceData) => {
      dispatch(updateSystemResources(resourceData));
    });

    const removeConfigUpdatesListener = ipcRenderer.on('main:bruno-config-update', (val) =>
      dispatch(brunoConfigUpdateEvent(val))
    );

    const removeShowPreferencesListener = ipcRenderer.on('main:open-preferences', () => {
      const state = store.getState();
      const activeWorkspaceUid = state.workspaces?.activeWorkspaceUid;
      const workspaces = state.workspaces?.workspaces;
      const tabs = state.tabs?.tabs;
      const activeTabUid = state.tabs?.activeTabUid;
      const activeTab = tabs?.find((t) => t.uid === activeTabUid);

      const activeWorkspace = workspaces?.find((w) => w.uid === activeWorkspaceUid);
      const collectionUid = activeTab?.collectionUid || activeWorkspace?.scratchCollectionUid;

      dispatch(
        addTab({
          type: 'preferences',
          uid: collectionUid ? `${collectionUid}-preferences` : 'preferences',
          collectionUid
        })
      );
    });

    const removePreferencesUpdatesListener = ipcRenderer.on('main:load-preferences', (val) => {
      dispatch(updatePreferences(val));
    });

    const removeCookieUpdateListener = ipcRenderer.on('main:cookies-update', (val) => {
      dispatch(updateCookies(val));
    });

    const removeGlobalEnvironmentsUpdatesListener = ipcRenderer.on('main:load-global-environments', (val) => {
      dispatch(updateGlobalEnvironments(val));
    });

    const removeSnapshotHydrationListener = ipcRenderer.on('main:hydrate-app-with-ui-state-snapshot', (val) => {
      dispatch(hydrateCollectionWithUiStateSnapshot(val));
    });

    const removeCollectionOauth2CredentialsUpdatesListener = ipcRenderer.on('main:credentials-update', (val) => {
      const payload = {
        ...val,
        itemUid: val.itemUid || null,
        folderUid: val.folderUid || null,
        credentialsId: val.credentialsId || 'credentials'
      };
      dispatch(collectionAddOauth2CredentialsByUrl(payload));
    });

    const removeCollectionOauth2CredentialsClearListener = ipcRenderer.on('main:credentials-clear', (val) => {
      dispatch(collectionClearOauth2CredentialsByCredentialsId(val));
    });

    const removeHttpStreamNewDataListener = ipcRenderer.on('main:http-stream-new-data', (val) => {
      dispatch(streamDataReceived(val));
    });

    const removeHttpStreamEndListener = ipcRenderer.on('main:http-stream-end', (val) => {
      dispatch(requestCancelled(val));
    });

    const removeCollectionLoadingStateListener = ipcRenderer.on('main:collection-loading-state-updated', (val) => {
      dispatch(updateCollectionLoadingState(val));
    });

    const gitVersionListener = ipcRenderer.on('main:git-version', (val) => {
      dispatch(setGitVersion(val));
    });

    // Mock server events
    const removeMockServerStatusListener = ipcRenderer.on('main:mock-server-status-changed', (val) => {
      dispatch(updateServerStatus(val));
    });

    const removeMockServerRequestLogListener = ipcRenderer.on('main:mock-server-request-log-batch', (val) => {
      if (!isMockServerLogListening(val?.mockServerUid)) {
        return;
      }

      dispatch(addRequestLogEntries(val));
    });

    const removeMockServerStoreUpdatedListener = ipcRenderer.on('main:mock-server-store-updated', (workspacePath, workspaceUid) => {
      const state = store.getState();
      if (state.workspaces.activeWorkspaceUid !== workspaceUid) {
        return;
      }

      dispatch(syncMockServersFromWorkspaceStore(workspacePath, workspaceUid));
    });

    const removeLoadNotificationsListener = ipcRenderer.on('main:load-notifications', (notifications) => {
      dispatch(loadNotifications(notifications));
    });
    dispatch(syncRunningMockServers());

    const removeCollectionTreeLoadedListener = ipcRenderer.on('main:collection-tree-loaded', (payload) => {
      if (!isCollectionMountEventCurrent(store.getState(), payload, 'v2')) return;
      dispatch(collectionLoadedFromTree(payload));
    });

    const invalidateCollectionMountState = async (payload) => {
      const collection = resolveCollectionFromRecoveryPayload(store.getState(), payload);
      if (!collection) return null;

      const mountInvalidation = collection.mountStatus === 'unmounted'
        ? null
        : dispatch(invalidateCollectionMount(payload.collectionUid, { backendTeardownStarted: true }));
      dispatch(updateCollectionMountStatus({ collectionUid: payload.collectionUid, mountStatus: 'unmounted' }));
      dispatch(removeTransientDirectory({ collectionUid: payload.collectionUid }));
      await Promise.resolve(mountInvalidation);
      if (payload.final) {
        forgetCollectionMountBackendGeneration(payload.collectionUid);
      }
      return collection;
    };

    const removeCollectionMountInvalidatedListener = ipcRenderer.on('main:collection-mount-invalidated', async (payload) => {
      await invalidateCollectionMountState(payload);
    });

    const removeCollectionWatcherRecoveryListener = ipcRenderer.on('main:collection-watcher-recovery-required', async (payload) => {
      const invalidatedCollection = await invalidateCollectionMountState(payload);
      if (!invalidatedCollection) return;

      const context = resolveCollectionRecoveryContext(store.getState(), payload);
      if (!context) return;
      const recoverySwitchGeneration = getWorkspaceSwitchGeneration();
      const getCurrentContext = () => {
        if (getWorkspaceSwitchGeneration() !== recoverySwitchGeneration) return null;
        const latestContext = resolveCollectionRecoveryContext(store.getState(), payload);
        return latestContext?.workspace.uid === context.workspace.uid ? latestContext : null;
      };

      try {
        const selectionResult = await ipcRenderer.invoke(
          'renderer:set-collection-workspace',
          payload.collectionUid,
          context.workspace.pathname || 'default'
        );
        if (!getCurrentContext()) return;

        if (selectionResult?.requiresOpen === true) {
          const openResult = await dispatch(openMultipleCollections([context.collection.pathname], {
            workspacePath: context.workspace.pathname || null,
            workspaceUid: context.workspace.uid,
            switchGeneration: recoverySwitchGeneration,
            dontSendDisplayErrors: true,
            silent: true
          }));
          if (!getCurrentContext()) return;
          const wasOpened = openResult?.opened?.some(
            (openedPathname) => normalizePath(openedPathname) === normalizePath(context.collection.pathname)
          );
          if (!wasOpened) throw new Error('Collection could not be reopened for watcher recovery');
        } else if (selectionResult?.selected !== true) {
          throw new Error('Collection workspace selection returned an invalid result');
        }

        const latestContext = getCurrentContext();
        if (!latestContext) return;

        await dispatch(mountCollection({
          ...payload,
          workspacePathname: latestContext.workspacePathname,
          skipTabRestore: true
        }));
      } catch (error) {
        if (getCurrentContext()) {
          toast.error('Collection watcher could not be restored. Reopen the collection to continue editing.');
        }
      }
    });

    const removeCollectionWatcherRecoveryFailedListener = ipcRenderer.on('main:collection-watcher-recovery-failed', async (payload) => {
      const invalidatedCollection = await invalidateCollectionMountState(payload);
      if (!invalidatedCollection) return;
      if (!resolveCollectionRecoveryContext(store.getState(), payload)) return;

      toast.error('Collection cleanup could not finish safely. Restart Bruno before editing this collection.');
    });

    const removeCollectionLoadingStateV2Listener = ipcRenderer.on('main:collection-loading-state-updated-v2', (val) => {
      if (!isCollectionMountEventCurrent(store.getState(), val, 'v2')) return;
      dispatch(updateCollectionLoadingState(val));
    });

    const removeBrunoConfigUpdateV2Listener = ipcRenderer.on('main:bruno-config-update-v2', (val) => {
      if (!isCollectionMountEventCurrent(store.getState(), val, 'v2')) return;
      dispatch(brunoConfigUpdateEvent(val));
    });

    return () => {
      removeCollectionOpenContextSubscription();
      removeCollectionTreeLoadedListener();
      removeCollectionMountInvalidatedListener();
      removeCollectionWatcherRecoveryListener();
      removeCollectionWatcherRecoveryFailedListener();
      removeCollectionLoadingStateV2Listener();
      removeBrunoConfigUpdateV2Listener();
      removeCollectionTreeUpdateListener();
      removeApiSpecTreeUpdateListener();
      removeOpenCollectionListener();
      removeCollectionMigrationProgressListener();
      removeOpenWorkspaceListener();
      removeOpenCollectionModalListener();
      removeWorkspacesReadyListener();
      removeWorkspaceConfigUpdatedListener();
      removeWorkspaceEnvironmentAddedListener();
      removeWorkspaceEnvironmentChangedListener();
      removeWorkspaceEnvironmentDeletedListener();
      removeDisplayErrorListener();
      removeScriptEnvUpdateListener();
      removeGlobalEnvironmentVariablesUpdateListener();
      removeCollectionRenamedListener();
      removeRunFolderEventListener();
      removeRunRequestEventListener();
      removeProcessEnvUpdatesListener();
      removeWorkspaceDotEnvUpdatesListener();
      removeDotEnvFileUpdateListener();
      removeConsoleLogListener();
      removeConfigUpdatesListener();
      removeShowPreferencesListener();
      removePreferencesUpdatesListener();
      removeCookieUpdateListener();
      removeGlobalEnvironmentsUpdatesListener();
      removeSnapshotHydrationListener();
      removeCollectionOauth2CredentialsUpdatesListener();
      removeCollectionOauth2CredentialsClearListener();
      removeHttpStreamNewDataListener();
      removeHttpStreamEndListener();
      removeCollectionLoadingStateListener();
      removeCollectionVariablesUpdateListener();
      removeRuntimeVariablesUpdateListener();
      removeSystemResourcesListener();
      gitVersionListener();
      removeMockServerStatusListener();
      removeMockServerRequestLogListener();
      removeMockServerStoreUpdatedListener();
      removeLoadNotificationsListener();
    };
  }, [isElectron]);
};

export default useIpcEvents;
