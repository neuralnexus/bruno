import path, { areFileSystemPathsEqual, getFileSystemPathKey, normalizePath } from 'utils/common/path';
import {
  createWorkspace,
  removeWorkspace,
  setActiveWorkspace,
  updateWorkspace,
  removeCollectionFromWorkspace,
  updateWorkspaceLoadingState,
  setWorkspaceScratchCollection
} from '../workspaces';
import {
  createCollection,
  openMultipleCollections,
  openScratchCollectionEvent,
  mountCollection,
  hydrateCollectionWithUiStateSnapshot,
  closeTabs,
  removeCollection as removeCollectionAction
} from '../collections/actions';
import { removeCollection, addTransientDirectory, updateCollectionMountStatus, expandCollection, sortCollections } from '../collections';
import { sanitizeName } from 'utils/common/regex';
import { clearCollectionState, getOpenAPISyncScopeKey } from '../openapi-sync';
import { updateGlobalEnvironments } from '../global-environments';
import { addTab, restoreTabs } from '../tabs';
import {
  setSnapshotReady,
  startSnapshotHydrationSession,
  markSnapshotCollectionHydrated,
  clearSnapshotHydrationSession
} from '../app';
import { openConsole, closeConsole, setActiveTab as setActiveDevToolsTab, TAB_IDENFIERS as DEVTOOL_TABS } from '../logs';
import { hydrateMockServerInstances } from 'utils/mock-server/mock-server-instances';
import { hydrateTabs, getActiveTabFromSnapshot, hydrateSnapshotLookups, getCollectionSnapshotFromLookups, WORKSPACE_TAB_UID_SUFFIX_BY_TYPE } from 'utils/snapshot';
import toast from 'react-hot-toast';
import { closeAiSidebar } from '../chat';
import { flattenItems } from 'utils/collections';
import {
  advanceWorkspaceSwitchGeneration,
  getWorkspaceSwitchGeneration
} from 'providers/ReduxStore/workspace-switch-generation';

const { ipcRenderer } = window;
let snapshotHydrationTimer = null;
let startupWorkspaceRestorePending = true;
const SNAPSHOT_HYDRATION_LONG_STOP_GUARD_MS = 5 * 60 * 1000;

const COLLECTION_SORT_ORDER_BY_WORKSPACE_SORTING = {
  default: 'default',
  alphabetical: 'alphabetical',
  reverseAlphabetical: 'reverseAlphabetical'
};

const normalizeCollectionSortOrder = (sorting) => {
  return COLLECTION_SORT_ORDER_BY_WORKSPACE_SORTING[sorting] || 'default';
};

const clearSnapshotHydrationTimeout = () => {
  if (snapshotHydrationTimer) {
    clearTimeout(snapshotHydrationTimer);
    snapshotHydrationTimer = null;
  }
};

const workspaceContainsCollection = (workspace, collectionPathname) => {
  return Boolean(
    getFileSystemPathKey(collectionPathname)
    && workspace?.collections?.some(
      (workspaceCollection) => areFileSystemPathsEqual(workspaceCollection.path, collectionPathname)
    )
  );
};

const transformCollection = async (collection, type) => {
  switch (type) {
    case 'bruno': {
      const { processBrunoCollection } = await import('utils/importers/bruno-collection');
      return processBrunoCollection(collection);
    }
    case 'postman': {
      const { postmanToBruno } = await import('utils/importers/postman-collection');
      return postmanToBruno(collection);
    }
    case 'insomnia': {
      const { convertInsomniaToBruno } = await import('utils/importers/insomnia-collection');
      return convertInsomniaToBruno(collection);
    }
    case 'openapi': {
      const { convertOpenapiToBruno } = await import('utils/importers/openapi-collection');
      return convertOpenapiToBruno(collection);
    }
    case 'opencollection': {
      const { processOpenCollection } = await import('utils/importers/opencollection');
      return processOpenCollection(collection);
    }
    case 'wsdl': {
      const { wsdlToBruno } = await import('@usebruno/converters');
      return wsdlToBruno(collection);
    }
    default:
      throw new Error(`Unsupported collection type: ${type}`);
  }
};

/**
 * Creates a temporary workspace in Redux without touching the filesystem.
 * The workspace is only persisted to disk when the user confirms the name.
 */
export const createWorkspaceWithUniqueName = (location) => {
  return async (dispatch) => {
    const { uuid: generateUuid } = await import('utils/common');
    const tempUid = generateUuid();
    const name = await ipcRenderer?.invoke('renderer:find-unique-folder-name', 'Untitled Workspace', location) || 'Untitled Workspace';

    dispatch(createWorkspace({
      uid: tempUid,
      name,
      pathname: null,
      collections: [],
      isCreating: true,
      creationLocation: location
    }));

    dispatch(updateWorkspace({ uid: tempUid, isNewlyCreated: true }));
    await dispatch(switchWorkspace(tempUid));

    return { workspaceUid: tempUid };
  };
};

/**
 * Confirms creation of a temporary workspace by persisting it to the filesystem.
 */
export const confirmWorkspaceCreation = (tempWorkspaceUid, workspaceName) => {
  return async (dispatch, getState) => {
    const tempWorkspace = getState().workspaces.workspaces.find((w) => w.uid === tempWorkspaceUid);
    if (!tempWorkspace) {
      throw new Error('Temporary workspace not found');
    }

    const location = tempWorkspace.creationLocation;
    if (!location) {
      throw new Error('Workspace creation location not found');
    }

    const baseFolderName = sanitizeName(workspaceName);
    const folderName = await ipcRenderer?.invoke('renderer:find-unique-folder-name', baseFolderName, location) || baseFolderName;

    const result = await ipcRenderer.invoke(
      'renderer:create-workspace',
      workspaceName,
      folderName,
      location
    );

    const { workspaceUid: realUid, workspacePath, workspaceConfig } = result;

    // Clean up the temp workspace's scratch collection after IPC succeeds
    // (doing it before would leave a broken state if the IPC call fails)
    if (tempWorkspace.scratchCollectionUid) {
      await dispatch(removeCollectionAction(tempWorkspace.scratchCollectionUid));
    }

    // Remove the temporary workspace
    dispatch(removeWorkspace(tempWorkspaceUid));

    // Ensure the real workspace exists in Redux (the workspace-opened event may or may not have fired yet)
    const existing = getState().workspaces.workspaces.find((w) => w.uid === realUid);
    if (!existing) {
      dispatch(createWorkspace({
        uid: realUid,
        pathname: workspacePath,
        ...workspaceConfig
      }));
    }

    dispatch(updateWorkspace({ uid: realUid, name: workspaceName }));

    await dispatch(switchWorkspace(realUid));

    return result;
  };
};

/**
 * Cancels creation of a temporary workspace, removing it from Redux.
 * Only switches to default workspace if the temp workspace was the active one.
 */
export const cancelWorkspaceCreation = (tempWorkspaceUid) => {
  return async (dispatch, getState) => {
    const tempWorkspace = getState().workspaces.workspaces.find((w) => w.uid === tempWorkspaceUid);
    if (!tempWorkspace) return;

    // Clean up the scratch collection if one was mounted
    if (tempWorkspace.scratchCollectionUid) {
      await dispatch(removeCollectionAction(tempWorkspace.scratchCollectionUid));
    }

    const wasActive = getState().workspaces.activeWorkspaceUid === tempWorkspaceUid;
    dispatch(removeWorkspace(tempWorkspaceUid));

    // Only switch to default if the cancelled workspace was the active one
    if (wasActive) {
      const defaultWorkspace = getState().workspaces.workspaces.find((w) => w.type === 'default');
      if (defaultWorkspace) {
        await dispatch(switchWorkspace(defaultWorkspace.uid));
      }
    }
  };
};

export const createWorkspaceAction = (workspaceName, workspaceFolderName, workspaceLocation) => {
  return async (dispatch) => {
    try {
      const result = await ipcRenderer.invoke('renderer:create-workspace',
        workspaceName,
        workspaceFolderName,
        workspaceLocation);

      const { workspaceConfig, workspaceUid, workspacePath } = result;

      dispatch(createWorkspace({
        uid: workspaceUid,
        name: workspaceName,
        pathname: workspacePath,
        ...workspaceConfig
      }));

      await dispatch(switchWorkspace(workspaceUid));

      return result;
    } catch (error) {
      throw error;
    }
  };
};

export const openWorkspace = () => {
  return async (dispatch) => {
    try {
      const workspacePath = await ipcRenderer.invoke('renderer:browse-directory');
      if (workspacePath) {
        const result = await ipcRenderer.invoke('renderer:open-workspace', workspacePath);
        const { workspaceConfig, workspaceUid } = result;

        dispatch(createWorkspace({
          uid: workspaceUid,
          pathname: workspacePath,
          ...workspaceConfig
        }));

        await dispatch(switchWorkspace(workspaceUid));

        return result;
      }
    } catch (error) {
      throw error;
    }
  };
};

export const openWorkspaceDialog = () => {
  return async (dispatch) => {
    try {
      const result = await ipcRenderer.invoke('renderer:open-workspace-dialog');
      if (result) {
        const { workspaceConfig, workspaceUid } = result;

        dispatch(createWorkspace({
          uid: workspaceUid,
          pathname: result.workspacePath,
          ...workspaceConfig
        }));

        await dispatch(switchWorkspace(workspaceUid));

        return result;
      } else {
        return null;
      }
    } catch (error) {
      throw error;
    }
  };
};

export const connectCollectionToGit = ({ workspaceUid, collectionPath, remoteUrl }) => {
  return async (dispatch, getState) => {
    try {
      const workspace = getState().workspaces.workspaces.find((w) => w.uid === workspaceUid);
      if (!workspace) {
        throw new Error('Workspace not found');
      }

      await ipcRenderer.invoke(
        'renderer:connect-collection-to-git',
        workspace.pathname,
        collectionPath,
        remoteUrl
      );

      return true;
    } catch (error) {
      toast.error(error.message || 'Failed to connect Git remote');
      throw error;
    }
  };
};

export const disconnectCollectionFromGit = ({ workspaceUid, collectionPath }) => {
  return async (dispatch, getState) => {
    try {
      const workspace = getState().workspaces.workspaces.find((w) => w.uid === workspaceUid);
      if (!workspace) {
        throw new Error('Workspace not found');
      }

      await ipcRenderer.invoke(
        'renderer:disconnect-collection-from-git',
        workspace.pathname,
        collectionPath
      );

      return true;
    } catch (error) {
      toast.error(error.message || 'Failed to remove Git remote');
      throw error;
    }
  };
};

export const removeCollectionFromWorkspaceAction = (workspaceUid, collectionPath, options = {}) => {
  return async (dispatch, getState) => {
    try {
      const { deleteFiles = false } = options;
      const workspacesState = getState().workspaces;
      const collectionsState = getState().collections;
      const workspace = workspacesState.workspaces.find((w) => w.uid === workspaceUid);

      if (!workspace) {
        throw new Error('Workspace not found');
      }

      const collectionPathKey = getFileSystemPathKey(collectionPath);
      const workspaceMembershipsAtStart = new Set(
        workspacesState.workspaces
          .filter((item) => workspaceContainsCollection(item, collectionPath))
          .map((item) => item.uid)
      );

      const collection = collectionsState.collections.find(
        (candidate) => areFileSystemPathsEqual(candidate.pathname, collectionPath)
      );
      const workspaceCollection = collection
        ? workspace.collections?.find((candidate) => areFileSystemPathsEqual(candidate.path, collectionPath))
        : null;

      if (collection && workspaceCollection) {
        const openTabUids = getState().tabs.tabs
          .filter((tab) => tab.collectionUid === collection.uid)
          .map((tab) => tab.uid);
        const transientItemUids = flattenItems(collection.items)
          .filter((item) => item.isTransient)
          .map((item) => item.uid);
        await dispatch(closeTabs({
          tabUids: [...new Set([...openTabUids, ...transientItemUids])],
          recordRecentlyClosed: false,
          force: true
        }));

        const currentCollection = getState().collections.collections.find((item) => item.uid === collection.uid);
        if (currentCollection && flattenItems(currentCollection.items).some((item) => item.isTransient)) {
          throw new Error('Failed to clean up transient requests before removing the collection');
        }
      }

      await ipcRenderer.invoke('renderer:remove-collection-from-workspace',
        workspaceUid,
        workspace.pathname,
        collectionPath,
        { deleteFiles });

      const stateAfterRemoval = getState();
      const activeWorkspace = stateAfterRemoval.workspaces.workspaces.find(
        (item) => item.uid === stateAfterRemoval.workspaces.activeWorkspaceUid
      );
      const collectionIsSharedWithActiveWorkspace = activeWorkspace?.uid !== workspaceUid
        && (
          workspaceContainsCollection(activeWorkspace, collectionPath)
          || workspaceMembershipsAtStart.has(activeWorkspace.uid)
        );

      if (collection && workspaceCollection && !collectionIsSharedWithActiveWorkspace) {
        dispatch(removeCollection({ collectionUid: collection.uid }));
        dispatch(clearCollectionState({ scopeKey: getOpenAPISyncScopeKey(workspaceUid, collection.uid) }));
      }

      dispatch(removeCollectionFromWorkspace({
        workspaceUid,
        collectionLocation: collectionPath
      }));

      if (collection && collectionIsSharedWithActiveWorkspace) {
        const activeWorkspaceUid = activeWorkspace.uid;
        const activeWorkspacePathname = activeWorkspace.pathname || 'default';
        const remountSwitchGeneration = getWorkspaceSwitchGeneration();
        const isRemountCurrent = () => {
          const latestState = getState();
          const latestActiveWorkspace = latestState.workspaces.workspaces.find(
            (item) => item.uid === latestState.workspaces.activeWorkspaceUid
          );
          const currentCollection = latestState.collections.collections.find(
            (item) => item.uid === collection.uid
          );
          return remountSwitchGeneration === getWorkspaceSwitchGeneration()
            && latestActiveWorkspace?.uid === activeWorkspaceUid
            && (
              workspaceContainsCollection(latestActiveWorkspace, collectionPath)
              || workspaceMembershipsAtStart.has(latestActiveWorkspace.uid)
            )
            && Boolean(currentCollection);
        };

        dispatch(updateCollectionMountStatus({ collectionUid: collection.uid, mountStatus: 'unmounted' }));

        try {
          const selectionResult = await ipcRenderer.invoke(
            'renderer:set-collection-workspace',
            collection.uid,
            activeWorkspacePathname
          );
          if (!isRemountCurrent()) return true;

          if (selectionResult?.requiresOpen === true) {
            const openResult = await dispatch(openMultipleCollections([collectionPath], {
              workspacePath: activeWorkspace.pathname || null,
              workspaceUid: activeWorkspaceUid,
              switchGeneration: remountSwitchGeneration,
              dontSendDisplayErrors: true,
              silent: true
            }));
            if (!isRemountCurrent()) return true;
            const wasOpened = openResult?.opened?.some(
              (openedPath) => getFileSystemPathKey(openedPath) === collectionPathKey
            );
            if (!wasOpened) throw new Error('Shared collection could not be reopened in the active workspace');
          } else if (selectionResult?.selected !== true) {
            throw new Error('Collection workspace selection returned an invalid result');
          }

          const latestState = getState();
          const latestActiveWorkspace = latestState.workspaces.workspaces.find(
            (item) => item.uid === latestState.workspaces.activeWorkspaceUid
          );
          const currentCollection = latestState.collections.collections.find(
            (item) => item.uid === collection.uid
          );

          if (isRemountCurrent()) {
            await dispatch(mountCollection({
              collectionUid: collection.uid,
              collectionPathname: currentCollection.pathname,
              brunoConfig: currentCollection.brunoConfig,
              skipTabRestore: true,
              workspacePathname: latestActiveWorkspace.pathname || null
            }));
          }
        } catch (error) {
          console.error('Failed to remount shared collection in the active workspace:', error);
        }
      }

      return true;
    } catch (error) {
      throw error;
    }
  };
};

const loadWorkspaceCollectionsForSwitch = async (dispatch, getState, workspace, switchGeneration, isCurrent) => {
  const openCollectionsFunction = (collectionPaths, workspacePath, silent = false) => {
    return dispatch(openMultipleCollections(collectionPaths, {
      workspacePath,
      workspaceUid: workspace.uid,
      switchGeneration,
      dontSendDisplayErrors: true,
      ...(silent ? { silent: true } : {})
    }));
  };

  let updatedWorkspace = null;
  const openedCollectionPaths = [];
  const unopenedCollectionPaths = new Set();

  try {
    await dispatch(loadWorkspaceCollections(workspace.uid, true, isCurrent));
    if (!isCurrent()) return { updatedWorkspace, openedCollectionPaths };

    updatedWorkspace = getState().workspaces.workspaces.find((w) => w.uid === workspace.uid);

    if (updatedWorkspace?.collections?.length > 0) {
      const alreadyOpenCollectionsByPath = new Map(
        getState().collections.collections
          .filter((collection) => collection.pathname)
          .map((collection) => [getFileSystemPathKey(collection.pathname), collection])
      );

      const workspaceCollectionPaths = updatedWorkspace.collections
        .filter((wc) => !wc.notFoundLocally)
        .map((wc) => wc.path)
        .filter(Boolean);

      const uniqueWorkspaceCollectionPaths = [...new Map(
        workspaceCollectionPaths.map((collectionPath) => [getFileSystemPathKey(collectionPath), collectionPath])
      ).values()];
      const newCollectionPaths = uniqueWorkspaceCollectionPaths.filter(
        (collectionPath) => !alreadyOpenCollectionsByPath.has(getFileSystemPathKey(collectionPath))
      );
      const alreadyOpenCollectionPaths = uniqueWorkspaceCollectionPaths.filter(
        (collectionPath) => alreadyOpenCollectionsByPath.has(getFileSystemPathKey(collectionPath))
      );

      const recordOpenResult = (openResult, requestedPaths) => {
        const openedPaths = Array.isArray(openResult?.opened) ? openResult.opened : requestedPaths;
        openedCollectionPaths.push(...openedPaths);

        if (Array.isArray(openResult?.failed) && openResult.failed.length > 0) {
          console.warn('Some workspace collections failed to open during switch:', openResult.failed);
          openResult.failed.forEach((failure) => unopenedCollectionPaths.add(getFileSystemPathKey(failure.path)));
        }

        if (Array.isArray(openResult?.invalid) && openResult.invalid.length > 0) {
          console.warn('Some workspace collection paths were invalid during switch:', openResult.invalid);
          openResult.invalid.forEach((invalidPath) => unopenedCollectionPaths.add(getFileSystemPathKey(invalidPath)));
        }
        return openedPaths;
      };

      if (newCollectionPaths.length > 0) {
        const openResult = await openCollectionsFunction(newCollectionPaths, updatedWorkspace.pathname);
        if (!isCurrent()) return { updatedWorkspace, openedCollectionPaths };
        recordOpenResult(openResult, newCollectionPaths);
      }

      if (alreadyOpenCollectionPaths.length > 0) {
        const collectionPathsRequiringOpen = [];

        for (const collectionPath of alreadyOpenCollectionPaths) {
          if (!isCurrent()) return { updatedWorkspace, openedCollectionPaths };

          const latestWorkspace = getState().workspaces.workspaces.find((item) => item.uid === workspace.uid);
          const collection = getState().collections.collections.find(
            (item) => areFileSystemPathsEqual(item.pathname, collectionPath)
          );
          if (!collection || !workspaceContainsCollection(latestWorkspace, collectionPath)) {
            unopenedCollectionPaths.add(getFileSystemPathKey(collectionPath));
            continue;
          }

          const selectionResult = await ipcRenderer.invoke(
            'renderer:set-collection-workspace',
            collection.uid,
            latestWorkspace.pathname || 'default'
          );
          if (!isCurrent()) return { updatedWorkspace, openedCollectionPaths };

          if (selectionResult?.selected === true) {
            openedCollectionPaths.push(collectionPath);
          } else if (selectionResult?.requiresOpen === true) {
            collectionPathsRequiringOpen.push(collectionPath);
          } else {
            throw new Error('Collection workspace selection returned an invalid result');
          }
        }

        if (collectionPathsRequiringOpen.length > 0) {
          const openResult = await openCollectionsFunction(
            collectionPathsRequiringOpen,
            updatedWorkspace.pathname,
            true
          );
          if (!isCurrent()) return { updatedWorkspace, openedCollectionPaths };
          const validatedCollectionPaths = recordOpenResult(openResult, collectionPathsRequiringOpen);

          for (const collectionPath of validatedCollectionPaths) {
            if (!isCurrent()) return { updatedWorkspace, openedCollectionPaths };

            const latestWorkspace = getState().workspaces.workspaces.find((item) => item.uid === workspace.uid);
            const collection = getState().collections.collections.find(
              (item) => areFileSystemPathsEqual(item.pathname, collectionPath)
            );
            if (!collection || !workspaceContainsCollection(latestWorkspace, collectionPath)) {
              unopenedCollectionPaths.add(getFileSystemPathKey(collectionPath));
              continue;
            }

            await dispatch(mountCollection({
              collectionUid: collection.uid,
              collectionPathname: collection.pathname,
              brunoConfig: collection.brunoConfig,
              skipTabRestore: true,
              workspacePathname: latestWorkspace.pathname || null
            }));
            if (!isCurrent()) return { updatedWorkspace, openedCollectionPaths };
          }
        }
      }
    }

    const unopenableCollections = await dispatch(loadUnopenableWorkspaceCollections(workspace.uid, isCurrent));
    if (!isCurrent()) return { updatedWorkspace, openedCollectionPaths };

    unopenableCollections
      .filter((collection) => collection?.path)
      .forEach((collection) => unopenedCollectionPaths.add(getFileSystemPathKey(collection.path)));

    if (unopenedCollectionPaths.size > 0) {
      const unopenedCount = unopenedCollectionPaths.size;
      toast.error(`Failed to open ${unopenedCount} collection${unopenedCount === 1 ? '' : 's'}`);
    }

    // Load API specs for this workspace
    await dispatch(loadWorkspaceApiSpecs(workspace.uid, isCurrent));
    if (!isCurrent()) return { updatedWorkspace, openedCollectionPaths };

    return {
      updatedWorkspace,
      openedCollectionPaths
    };
  } catch (error) {
    if (isCurrent()) {
      console.error('Failed to load workspace collections:', error);
    }

    return {
      updatedWorkspace,
      openedCollectionPaths
    };
  }
};

const maybeCompleteSnapshotHydrationSession = (dispatch, getState) => {
  const state = getState();
  const snapshotHydration = state.app.snapshotHydration;

  if (!snapshotHydration?.workspaceUid) {
    return false;
  }

  if (state.workspaces.activeWorkspaceUid !== snapshotHydration.workspaceUid) {
    clearSnapshotHydrationTimeout();
    dispatch(clearSnapshotHydrationSession());
    return false;
  }

  if (snapshotHydration.pendingCollectionPathnames.length > 0) {
    return false;
  }

  clearSnapshotHydrationTimeout();
  dispatch(setSnapshotReady(true));
  dispatch(clearSnapshotHydrationSession());
  return true;
};

const scheduleSnapshotHydrationTimeout = (dispatch, getState, workspaceUid) => {
  clearSnapshotHydrationTimeout();

  snapshotHydrationTimer = setTimeout(() => {
    const state = getState();
    const session = state.app.snapshotHydration;

    if (!session?.workspaceUid || session.workspaceUid !== workspaceUid) {
      return;
    }

    const pendingCount = session.pendingCollectionPathnames.length;
    if (pendingCount > 0) {
      console.warn(
        `Snapshot hydration timeout for workspace ${workspaceUid}. `
        + `Proceeding with ${pendingCount} collection(s) still pending.`
      );
    }

    dispatch(setSnapshotReady(true));
    dispatch(clearSnapshotHydrationSession());
    clearSnapshotHydrationTimeout();
  }, SNAPSHOT_HYDRATION_LONG_STOP_GUARD_MS);
};

export const hydrateSnapshotForOpenedCollection = (collectionPathname) => {
  return async (dispatch, getState) => {
    if (!collectionPathname) {
      return;
    }

    const state = getState();
    const snapshotHydration = state.app.snapshotHydration;
    const switchGeneration = getWorkspaceSwitchGeneration();

    if (!snapshotHydration?.workspaceUid) {
      return;
    }

    const hydrationStartedAt = snapshotHydration.startedAt;
    const isCurrent = () => {
      const currentState = getState();
      return switchGeneration === getWorkspaceSwitchGeneration()
        && currentState.workspaces.activeWorkspaceUid === snapshotHydration.workspaceUid
        && currentState.app.snapshotHydration?.workspaceUid === snapshotHydration.workspaceUid
        && currentState.app.snapshotHydration?.startedAt === hydrationStartedAt;
    };

    if (!isCurrent()) {
      clearSnapshotHydrationTimeout();
      dispatch(clearSnapshotHydrationSession());
      return;
    }

    const collectionPathKey = getFileSystemPathKey(collectionPathname);
    const isPendingHydration = snapshotHydration.pendingCollectionPathnames.some(
      (pathname) => getFileSystemPathKey(pathname) === collectionPathKey
    );

    if (!isPendingHydration) {
      return;
    }

    const collection = state.collections.collections.find(
      (candidate) => candidate.pathname && areFileSystemPathsEqual(candidate.pathname, collectionPathname)
    );

    if (!collection) {
      return;
    }

    const activeWorkspace = state.workspaces.workspaces.find((w) => w.uid === snapshotHydration.workspaceUid);
    const activeWorkspacePathname = activeWorkspace?.pathname || null;

    await hydrateTabs([collection], dispatch, restoreTabs, null, activeWorkspacePathname, isCurrent);
    if (!isCurrent()) return;

    if (
      snapshotHydration.activeCollectionPathname
      && areFileSystemPathsEqual(snapshotHydration.activeCollectionPathname, collectionPathname)
    ) {
      dispatch(expandCollection(collection.uid));

      const needsMount = collection.mountStatus !== 'mounted' && collection.mountStatus !== 'mounting';
      if (needsMount) {
        await dispatch(mountCollection({
          collectionUid: collection.uid,
          collectionPathname: collection.pathname,
          brunoConfig: collection.brunoConfig,
          skipTabRestore: true,
          workspacePathname: activeWorkspacePathname
        })).catch((err) => {
          if (isCurrent()) console.error('Failed to mount active collection:', err);
        });
        if (!isCurrent()) return;
      }

      const activeTab = await getActiveTabFromSnapshot(
        collection.pathname,
        collection,
        null,
        activeWorkspacePathname,
        isCurrent
      );
      if (!isCurrent()) return;
      if (activeTab) {
        dispatch(addTab(activeTab));
      }
    }

    dispatch(markSnapshotCollectionHydrated({ pathname: collection.pathname }));
    maybeCompleteSnapshotHydrationSession(dispatch, getState);
  };
};

export const loadWorkspaceApiSpecs = (workspaceUid, isCurrent = () => true) => {
  return async (dispatch, getState) => {
    try {
      if (!isCurrent()) return;
      const workspace = getState().workspaces.workspaces.find((w) => w.uid === workspaceUid);
      if (!workspace || !workspace.pathname) {
        return;
      }

      const apiSpecs = await ipcRenderer.invoke('renderer:load-workspace-apispecs', workspace.pathname);
      if (!isCurrent()) return;

      dispatch(updateWorkspace({
        uid: workspaceUid,
        apiSpecs: apiSpecs
      }));

      const allApiSpecs = getState().apiSpec.apiSpecs;
      // Compare by normalized path so a spec already loaded under a native (Windows)
      // path isn't treated as "not open" and needlessly re-opened.
      const alreadyOpenApiSpecs = allApiSpecs.map((a) => normalizePath(a.pathname));

      for (const apiSpec of apiSpecs) {
        if (!isCurrent()) return;
        if (apiSpec.path && !alreadyOpenApiSpecs.includes(normalizePath(apiSpec.path))) {
          try {
            await ipcRenderer.invoke('renderer:open-api-spec-file', apiSpec.path, workspace.pathname);
            if (!isCurrent()) return;
          } catch (error) {
            if (isCurrent()) {
              console.error('Error opening API spec:', error);
            }
          }
        }
      }
    } catch (error) {
      if (isCurrent()) {
        console.error('Error loading workspace API specs:', error);
      }
    }
  };
};

export const switchWorkspace = (workspaceUid) => {
  return async (dispatch, getState) => {
    const switchGeneration = advanceWorkspaceSwitchGeneration();
    const isCurrent = () => (
      switchGeneration === getWorkspaceSwitchGeneration()
      && getState().workspaces.activeWorkspaceUid === workspaceUid
    );

    dispatch(closeAiSidebar());
    clearSnapshotHydrationTimeout();
    dispatch(setSnapshotReady(false));
    dispatch(clearSnapshotHydrationSession());
    try {
      dispatch(setActiveWorkspace(workspaceUid));
      if (!isCurrent()) return;

      const workspace = getState().workspaces.workspaces.find((w) => w.uid === workspaceUid);
      if (!workspace) {
        return;
      }

      const fullSnapshot = await ipcRenderer.invoke('renderer:snapshot:get').catch(() => null);
      if (!isCurrent()) return;
      const snapshotLookups = hydrateSnapshotLookups(fullSnapshot || {});
      const workspaceSnapshot = workspace.pathname
        ? snapshotLookups.workspacesByPath[normalizePath(workspace.pathname)] || null
        : null;
      const snapshotCollectionSortOrder = normalizeCollectionSortOrder(workspaceSnapshot?.sorting);
      dispatch(sortCollections({ order: snapshotCollectionSortOrder }));

      // Load global environments
      const envResult = await ipcRenderer.invoke('renderer:get-global-environments', {
        workspaceUid,
        workspacePath: workspace.pathname
      }).catch(() => null);
      if (!isCurrent()) return;

      dispatch(updateGlobalEnvironments({
        globalEnvironments: envResult?.globalEnvironments || [],
        activeGlobalEnvironmentUid: envResult?.activeGlobalEnvironmentUid || null
      }));

      // Mount scratch collection and load workspace collections
      const scratchCollection = await dispatch(mountScratchCollection(workspaceUid, isCurrent, switchGeneration));
      if (!isCurrent()) return;
      const { updatedWorkspace, openedCollectionPaths } = await loadWorkspaceCollectionsForSwitch(
        dispatch,
        getState,
        workspace,
        switchGeneration,
        isCurrent
      );
      if (!isCurrent()) return;

      if (workspace.pathname) {
        await dispatch(hydrateMockServerInstances(workspace.pathname, workspaceUid));
        if (!isCurrent()) return;
      }

      const latestWorkspace = updatedWorkspace || getState().workspaces.workspaces.find((w) => w.uid === workspaceUid);
      const workspaceCollectionPaths = [...new Map(
        (latestWorkspace?.collections || [])
          .map((workspaceCollection) => workspaceCollection.path)
          .filter(Boolean)
          .map((collectionPath) => [getFileSystemPathKey(collectionPath), collectionPath])
      ).values()];
      const workspaceCollectionPathSet = new Set(
        workspaceCollectionPaths.map((collectionPath) => getFileSystemPathKey(collectionPath))
      );

      // Hydrate tabs for workspace collections currently present in Redux
      const collections = getState().collections.collections.filter(
        (c) => c.pathname
          && c.uid !== scratchCollection?.uid
          && workspaceCollectionPathSet.has(getFileSystemPathKey(c.pathname))
      );
      await hydrateTabs(
        collections,
        dispatch,
        restoreTabs,
        snapshotLookups,
        workspace.pathname || null,
        isCurrent
      );
      if (!isCurrent()) return;

      // Restore each collection's workspace-scoped selected environment, so the same
      // collection open under two workspaces restores its own environment per workspace.
      for (const collection of collections) {
        if (!isCurrent()) return;
        const collectionSnapshotState = getCollectionSnapshotFromLookups(
          collection.pathname,
          snapshotLookups,
          workspace.pathname || null
        );
        await dispatch(hydrateCollectionWithUiStateSnapshot(
          collectionSnapshotState
            ? { pathname: collection.pathname, ...collectionSnapshotState, hasSnapshotEntry: true }
            : { pathname: collection.pathname, hasSnapshotEntry: false }
        ));
        if (!isCurrent()) return;
      }

      let requestedWorkspaceTabType = null;

      // Add workspace tabs
      if (scratchCollection?.uid) {
        dispatch(addTab({ uid: `${scratchCollection.uid}-overview`, collectionUid: scratchCollection.uid, type: 'workspaceOverview' }));
        dispatch(addTab({ uid: `${scratchCollection.uid}-environments`, collectionUid: scratchCollection.uid, type: 'workspaceEnvironments' }));

        requestedWorkspaceTabType = workspaceSnapshot?.activeWorkspaceTabType;
        const requestedWorkspaceTabSuffix = WORKSPACE_TAB_UID_SUFFIX_BY_TYPE[requestedWorkspaceTabType];
        if (requestedWorkspaceTabSuffix) {
          const requestedWorkspaceTabUid = `${scratchCollection.uid}-${requestedWorkspaceTabSuffix}`;
          dispatch(addTab({
            uid: requestedWorkspaceTabUid,
            collectionUid: scratchCollection.uid,
            type: requestedWorkspaceTabType
          }));
        }
      }

      // Restore active collection from snapshot using lastActiveCollectionPathname
      const lastActiveCollectionPathname = workspaceSnapshot?.lastActiveCollectionPathname || null;
      const activeCollection = lastActiveCollectionPathname
        ? getState().collections.collections.find(
            (candidate) => areFileSystemPathsEqual(candidate.pathname, lastActiveCollectionPathname)
          )
        : null;

      if (activeCollection) {
        dispatch(expandCollection(activeCollection.uid));

        const needsMount = activeCollection.mountStatus !== 'mounted' && activeCollection.mountStatus !== 'mounting';
        if (needsMount) {
          await dispatch(mountCollection({
            collectionUid: activeCollection.uid,
            collectionPathname: activeCollection.pathname,
            brunoConfig: activeCollection.brunoConfig,
            skipTabRestore: true,
            workspacePathname: workspace.pathname || null
          })).catch((err) => {
            if (isCurrent()) console.error('Failed to mount active collection:', err);
          });
          if (!isCurrent()) return;
        }

        // Focus the active tab from the collection's tab snapshot
        const activeTab = await getActiveTabFromSnapshot(
          activeCollection.pathname,
          activeCollection,
          snapshotLookups,
          workspace.pathname || null,
          isCurrent
        );
        if (!isCurrent()) return;

        if (activeTab) {
          dispatch(addTab(activeTab));
        } else if (scratchCollection?.uid && !requestedWorkspaceTabType) {
          dispatch(addTab({ uid: `${scratchCollection.uid}-overview`, collectionUid: scratchCollection.uid, type: 'workspaceOverview' }));
        }
      } else if (scratchCollection?.uid && !requestedWorkspaceTabType) {
        // No active collection, focus the workspace overview tab
        dispatch(addTab({ uid: `${scratchCollection.uid}-overview`, collectionUid: scratchCollection.uid, type: 'workspaceOverview' }));
      }

      const openWorkspaceCollectionPaths = new Set(
        getState().collections.collections
          .filter((c) => c.pathname && workspaceCollectionPathSet.has(getFileSystemPathKey(c.pathname)))
          .map((c) => getFileSystemPathKey(c.pathname))
      );

      const expectedHydrationCollectionPathnames = Array.isArray(openedCollectionPaths) && openedCollectionPaths.length > 0
        ? openedCollectionPaths
        : [];

      const pendingCollectionPathnames = expectedHydrationCollectionPathnames
        .filter((collectionPath) => !openWorkspaceCollectionPaths.has(getFileSystemPathKey(collectionPath)));

      dispatch(startSnapshotHydrationSession({
        workspaceUid,
        pendingCollectionPathnames,
        activeCollectionPathname: lastActiveCollectionPathname || null
      }));

      const completed = maybeCompleteSnapshotHydrationSession(dispatch, getState);
      if (!completed && pendingCollectionPathnames.length > 0) {
        scheduleSnapshotHydrationTimeout(dispatch, getState, workspaceUid);
      }
    } catch (error) {
      if (isCurrent()) {
        console.error('Failed to switch workspace:', error);
      }
    } finally {
      if (!isCurrent()) return;
      const state = getState();
      const hasHydrationSession = Boolean(state.app.snapshotHydration?.workspaceUid);
      if (!state.app.snapshotReady && !hasHydrationSession) {
        dispatch(setSnapshotReady(true));
      }
    }
  };
};

export const loadWorkspaceCollections = (workspaceUid, force = false, isCurrent = () => true) => {
  return async (dispatch, getState) => {
    try {
      if (!isCurrent()) return [];
      const workspace = getState().workspaces.workspaces.find((w) => w.uid === workspaceUid);
      if (!workspace) {
        throw new Error('Workspace not found');
      }

      const hasProcessedCollections = workspace.collections
        && workspace.collections.length > 0
        && workspace.collections.some((c) => c.path && path.isAbsolute(c.path));

      if (!force && hasProcessedCollections) {
        return workspace.collections;
      }

      dispatch(updateWorkspaceLoadingState({ workspaceUid, loadingState: 'loading' }));

      let collections = [];

      if (workspace.pathname) {
        const rawCollections = await ipcRenderer.invoke('renderer:load-workspace-collections', workspace.pathname);
        if (!isCurrent()) return [];

        collections = rawCollections.map((collection) => {
          return {
            ...collection
          };
        });
      }

      dispatch(updateWorkspace({
        uid: workspaceUid,
        collections
      }));

      dispatch(updateWorkspaceLoadingState({ workspaceUid, loadingState: 'loaded' }));

      return collections;
    } catch (error) {
      if (isCurrent()) {
        dispatch(updateWorkspaceLoadingState({ workspaceUid, loadingState: 'error' }));
      }
      throw error;
    }
  };
};

export const loadUnopenableWorkspaceCollections = (workspaceUid, isCurrent = () => true) => {
  return async (dispatch, getState) => {
    if (!isCurrent()) return [];
    const workspace = getState().workspaces.workspaces.find((w) => w.uid === workspaceUid);
    if (!workspace?.pathname) {
      return [];
    }

    const unopenableCollections = await ipcRenderer
      .invoke('renderer:load-unopenable-workspace-collections', workspace.pathname)
      .catch((error) => {
        if (isCurrent()) {
          console.warn('Failed to identify which workspace collections cannot be opened', error);
        }
        return [];
      });

    if (!isCurrent()) return [];

    dispatch(updateWorkspace({ uid: workspaceUid, unopenableCollections }));

    return unopenableCollections;
  };
};

export const removeWorkspaceAction = (workspaceUid) => {
  return (dispatch) => {
    dispatch(removeWorkspace(workspaceUid));
  };
};

export const loadLastOpenedWorkspaces = () => {
  return async (dispatch, getState) => {
    try {
      const workspaces = await ipcRenderer.invoke('renderer:get-last-opened-workspaces');
      const currentWorkspaces = getState().workspaces.workspaces;
      const validWorkspaceUids = new Set(workspaces.map((w) => w.uid));

      for (const currentWorkspace of currentWorkspaces) {
        if (currentWorkspace.type !== 'default' && !validWorkspaceUids.has(currentWorkspace.uid)) {
          dispatch(removeWorkspace(currentWorkspace.uid));
        }
      }

      for (const workspace of workspaces) {
        const existingWorkspace = currentWorkspaces.find((w) => w.uid === workspace.uid);

        if (!existingWorkspace) {
          dispatch(createWorkspace(workspace));

          if (workspace.pathname) {
            try {
              await ipcRenderer.invoke('renderer:start-workspace-watcher', workspace.pathname);
            } catch (error) {
            }
          }
        }
      }

      return workspaces;
    } catch (error) {
      throw error;
    }
  };
};

export const restoreActiveWorkspaceFromSnapshot = () => {
  return async (dispatch, getState) => {
    startupWorkspaceRestorePending = false;

    try {
      const snapshot = await ipcRenderer.invoke('renderer:snapshot:get');
      const activeWorkspacePath = snapshot?.activeWorkspacePath;
      const { workspaces } = getState().workspaces;

      if (activeWorkspacePath) {
        const normalizedActiveWorkspacePath = normalizePath(activeWorkspacePath);
        const matchingWorkspace = workspaces.find(
          (workspace) => normalizePath(workspace.pathname || '') === normalizedActiveWorkspacePath
        );

        if (matchingWorkspace) {
          await dispatch(switchWorkspace(matchingWorkspace.uid));
          return;
        }
      }

      const defaultWorkspace = workspaces.find((workspace) => workspace.type === 'default');
      if (defaultWorkspace) {
        await dispatch(switchWorkspace(defaultWorkspace.uid));
      }
    } catch (err) {
      const defaultWorkspace = getState().workspaces.workspaces.find((workspace) => workspace.type === 'default');
      if (defaultWorkspace) {
        await dispatch(switchWorkspace(defaultWorkspace.uid));
      }
    }
  };
};

export const workspaceOpenedEvent = (workspacePath, workspaceUid, workspaceConfig) => {
  return async (dispatch, getState) => {
    const deferSwitchToStartupRestore = startupWorkspaceRestorePending;
    dispatch(createWorkspace({
      uid: workspaceUid,
      pathname: workspacePath,
      ...workspaceConfig
    }));

    let snapshot = null;
    try {
      await dispatch(loadWorkspaceCollections(workspaceUid));
    } catch (error) {
    }

    try {
      snapshot = await ipcRenderer.invoke('renderer:snapshot:get');
      const currentState = getState();

      if (!currentState.app.snapshotReady && snapshot?.extras?.devTools) {
        const { open } = snapshot.extras.devTools;
        if (open) {
          dispatch(openConsole());
        } else {
          dispatch(closeConsole());
        }
        const { activeTab = 'terminal' } = snapshot.extras.devTools;
        dispatch(setActiveDevToolsTab(activeTab));
      }
    } catch (err) {
    }

    if (deferSwitchToStartupRestore) {
      return;
    }

    const state = getState();
    const activeWorkspaceUid = state.workspaces.activeWorkspaceUid;
    let shouldSwitch = false;

    try {
      const activeWorkspacePath = snapshot?.activeWorkspacePath;
      const normalizedWorkspacePath = normalizePath(workspacePath || '');

      if (activeWorkspacePath) {
        const normalizedActiveWorkspacePath = normalizePath(activeWorkspacePath);
        shouldSwitch = normalizedWorkspacePath === normalizedActiveWorkspacePath;
      } else {
        shouldSwitch = !activeWorkspaceUid || workspaceConfig.type === 'default';
      }
    } catch (err) {
      shouldSwitch = !activeWorkspaceUid || workspaceConfig.type === 'default';
    }

    if (shouldSwitch) {
      await dispatch(switchWorkspace(workspaceUid));
    }
  };
};

export const workspaceConfigUpdatedEvent = (workspacePath, workspaceUid, workspaceConfig) => {
  return async (dispatch, getState) => {
    const switchGeneration = getWorkspaceSwitchGeneration();

    if (!workspaceConfig) {
      return;
    }

    const { collections, apiSpecs, ...configWithoutCollections } = workspaceConfig;

    dispatch(updateWorkspace({
      uid: workspaceUid,
      ...configWithoutCollections
    }));

    const activeWorkspaceUid = getState().workspaces.activeWorkspaceUid;
    if (activeWorkspaceUid === workspaceUid) {
      try {
        await dispatch(loadWorkspaceCollections(workspaceUid, true));
        await dispatch(loadUnopenableWorkspaceCollections(workspaceUid));

        const workspace = getState().workspaces.workspaces.find((w) => w.uid === workspaceUid);
        const openCollections = getState().collections.collections.map((c) => getFileSystemPathKey(c.pathname));

        if (workspace?.collections?.length > 0) {
          const newCollectionPaths = workspace.collections
            .filter((workspaceCollection) => !workspaceCollection.notFoundLocally)
            .map((workspaceCollection) => workspaceCollection.path)
            .filter((collectionPath) => collectionPath && !openCollections.includes(getFileSystemPathKey(collectionPath)));

          // Deduplicate paths to prevent "collection already opened" toast
          const uniqueNewCollectionPaths = [...new Map(
            newCollectionPaths.map((p) => [getFileSystemPathKey(p), p])
          ).values()];

          if (uniqueNewCollectionPaths.length > 0) {
            try {
              await dispatch(openMultipleCollections(uniqueNewCollectionPaths, {
                workspacePath: workspace.pathname,
                workspaceUid,
                switchGeneration
              }));
            } catch (error) {
            }
          }
        }

        // Load API specs when workspace config is updated
        await dispatch(loadWorkspaceApiSpecs(workspaceUid));
      } catch (error) {
      }
    }
  };
};

export const saveWorkspaceDocs = (workspaceUid, docs) => {
  return async (dispatch, getState) => {
    try {
      const workspace = getState().workspaces.workspaces.find((w) => w.uid === workspaceUid);
      if (!workspace) {
        throw new Error('Workspace not found');
      }

      if (!workspace.pathname) {
        throw new Error('Workspace path not found');
      }

      await ipcRenderer.invoke('renderer:save-workspace-docs', workspace.pathname, docs || '');

      dispatch(updateWorkspace({
        uid: workspaceUid,
        docs: docs
      }));

      return docs;
    } catch (error) {
      throw error;
    }
  };
};

export const createCollectionInWorkspace = (collectionName, collectionFolderName, collectionLocation, workspaceUid) => {
  return async (dispatch, getState) => {
    const currentWorkspace = getState().workspaces.workspaces.find((w) => w.uid === workspaceUid);
    if (!currentWorkspace) {
      throw new Error('Workspace not found');
    }

    const projectCollectionLocation = path.join(currentWorkspace.pathname, 'collections');

    return await dispatch(createCollection(collectionName, collectionFolderName, projectCollectionLocation, {
      workspaceId: currentWorkspace.pathname
    }));
  };
};

const handleWorkspaceAction = async (action, workspaceUid, ...args) => {
  try {
    await action(workspaceUid, ...args);
    return true;
  } catch (error) {
    const actionName = action.name.replace('renderer:', '').replace('-', ' ');
    toast.error(error.message || `Failed to ${actionName} workspace`);
    throw error;
  }
};

export const renameWorkspaceAction = (workspaceUid, newName) => {
  return async (dispatch, getState) => {
    try {
      const { workspaces } = getState().workspaces;
      const workspace = workspaces.find((w) => w.uid === workspaceUid);

      if (!workspace) {
        throw new Error('Workspace not found');
      }

      await handleWorkspaceAction((...args) => ipcRenderer.invoke('renderer:rename-workspace', ...args),
        workspace.pathname,
        newName);

      dispatch(updateWorkspace({
        uid: workspaceUid,
        name: newName
      }));
    } catch (error) {
      throw error;
    }
  };
};

export const closeWorkspaceAction = (workspaceUid) => {
  return async (dispatch, getState) => {
    try {
      const { workspaces } = getState().workspaces;
      const workspace = workspaces.find((w) => w.uid === workspaceUid);

      if (!workspace) {
        throw new Error('Workspace not found');
      }

      await ipcRenderer.invoke('renderer:close-workspace', workspace.pathname);

      if (workspace.scratchCollectionUid) {
        await dispatch(removeCollectionAction(workspace.scratchCollectionUid));
      }

      const wasActive = getState().workspaces.activeWorkspaceUid === workspaceUid;
      dispatch(removeWorkspace(workspaceUid));

      if (wasActive) {
        const defaultWorkspace = getState().workspaces.workspaces.find((w) => w.type === 'default');
        if (defaultWorkspace) {
          await dispatch(switchWorkspace(defaultWorkspace.uid));
        }
      }
    } catch (error) {
      toast.error(error.message || 'Failed to close workspace');
      throw error;
    }
  };
};

export const importCollectionInWorkspace = (collection, workspaceUid, collectionLocation, type) => {
  return async (dispatch, getState) => {
    const currentWorkspace = getState().workspaces.workspaces.find((w) => w.uid === workspaceUid);

    if (!currentWorkspace) {
      throw new Error('Workspace not found');
    }

    const location = collectionLocation || path.join(currentWorkspace.pathname, 'collections');
    const transformedCollection = await transformCollection(collection, type);
    const collectionPath = await ipcRenderer.invoke('renderer:import-collection', transformedCollection, location);

    const workspaceCollection = {
      name: transformedCollection.name,
      path: collectionPath
    };

    await ipcRenderer.invoke('renderer:add-collection-to-workspace', currentWorkspace.pathname, workspaceCollection);

    return collectionPath;
  };
};

export const loadWorkspaceEnvironments = (workspaceUid) => {
  return async (dispatch, getState) => {
    try {
      const workspace = getState().workspaces.workspaces.find((w) => w.uid === workspaceUid);
      if (!workspace) {
        throw new Error('Workspace not found');
      }

      const environments = await ipcRenderer.invoke('renderer:load-workspace-environments', workspace.pathname);

      dispatch(updateWorkspace({
        uid: workspaceUid,
        environments: environments
      }));

      return environments;
    } catch (error) {
      throw error;
    }
  };
};

export const createWorkspaceEnvironment = (workspaceUid, environmentName) => {
  return async (dispatch, getState) => {
    try {
      const workspace = getState().workspaces.workspaces.find((w) => w.uid === workspaceUid);
      if (!workspace) {
        throw new Error('Workspace not found');
      }

      const environment = await ipcRenderer.invoke('renderer:create-workspace-environment', workspace.pathname, environmentName);

      await dispatch(loadWorkspaceEnvironments(workspaceUid));

      return environment;
    } catch (error) {
      throw error;
    }
  };
};

export const deleteWorkspaceEnvironment = (workspaceUid, environmentUid) => {
  return async (dispatch, getState) => {
    try {
      const workspace = getState().workspaces.workspaces.find((w) => w.uid === workspaceUid);
      if (!workspace) {
        throw new Error('Workspace not found');
      }

      await ipcRenderer.invoke('renderer:delete-workspace-environment', workspace.pathname, environmentUid);

      await dispatch(loadWorkspaceEnvironments(workspaceUid));

      return true;
    } catch (error) {
      throw error;
    }
  };
};

export const importWorkspaceEnvironment = (workspaceUid, environmentData) => {
  return async (dispatch, getState) => {
    try {
      const workspace = getState().workspaces.workspaces.find((w) => w.uid === workspaceUid);
      if (!workspace) {
        throw new Error('Workspace not found');
      }

      const environment = await ipcRenderer.invoke('renderer:import-workspace-environment', workspace.pathname, environmentData);

      await dispatch(loadWorkspaceEnvironments(workspaceUid));

      return environment;
    } catch (error) {
      throw error;
    }
  };
};

export const updateWorkspaceEnvironment = (workspaceUid, environmentUid, environmentData) => {
  return async (dispatch, getState) => {
    try {
      const workspace = getState().workspaces.workspaces.find((w) => w.uid === workspaceUid);
      if (!workspace) {
        throw new Error('Workspace not found');
      }

      await ipcRenderer.invoke('renderer:update-workspace-environment', workspace.pathname, environmentUid, environmentData);

      await dispatch(loadWorkspaceEnvironments(workspaceUid));

      return true;
    } catch (error) {
      throw error;
    }
  };
};

export const renameWorkspaceEnvironment = (workspaceUid, environmentUid, newName) => {
  return async (dispatch, getState) => {
    try {
      const workspace = getState().workspaces.workspaces.find((w) => w.uid === workspaceUid);
      if (!workspace) {
        throw new Error('Workspace not found');
      }

      await ipcRenderer.invoke('renderer:rename-workspace-environment', workspace.pathname, environmentUid, newName);

      await dispatch(loadWorkspaceEnvironments(workspaceUid));

      return true;
    } catch (error) {
      throw error;
    }
  };
};

export const copyWorkspaceEnvironment = (workspaceUid, environmentUid, newName) => {
  return async (dispatch, getState) => {
    try {
      const workspace = getState().workspaces.workspaces.find((w) => w.uid === workspaceUid);
      if (!workspace) {
        throw new Error('Workspace not found');
      }

      const newEnvironment = await ipcRenderer.invoke('renderer:copy-workspace-environment', workspace.pathname, environmentUid, newName);

      await dispatch(loadWorkspaceEnvironments(workspaceUid));

      return newEnvironment;
    } catch (error) {
      throw error;
    }
  };
};

export const exportWorkspaceAction = (workspaceUid) => {
  return async (dispatch, getState) => {
    try {
      const { workspaces } = getState().workspaces;
      const workspace = workspaces.find((w) => w.uid === workspaceUid);

      if (!workspace) {
        throw new Error('Workspace not found');
      }

      if (!workspace.pathname) {
        throw new Error('Workspace path not found');
      }

      const result = await ipcRenderer.invoke('renderer:export-workspace', workspace.pathname, workspace.name);

      if (result.canceled) {
        return { canceled: true };
      }

      return result;
    } catch (error) {
      throw error;
    }
  };
};

export const importWorkspaceAction = (zipFilePath, extractLocation) => {
  return async (dispatch) => {
    try {
      const result = await ipcRenderer.invoke('renderer:import-workspace', zipFilePath, extractLocation);

      if (result.success) {
        dispatch(createWorkspace({
          uid: result.workspaceUid,
          pathname: result.workspacePath,
          ...result.workspaceConfig
        }));

        await dispatch(switchWorkspace(result.workspaceUid));
      }

      return result;
    } catch (error) {
      throw error;
    }
  };
};

export const saveWorkspaceDotEnvVariables = (workspaceUid, variables, filename = '.env') => (dispatch, getState) => {
  return new Promise((resolve, reject) => {
    const state = getState();
    const workspace = state.workspaces.workspaces.find((w) => w.uid === workspaceUid);

    if (!workspace) {
      return reject(new Error('Workspace not found'));
    }

    if (!workspace.pathname) {
      return reject(new Error('Workspace path not found'));
    }

    ipcRenderer
      .invoke('renderer:save-workspace-dotenv-variables', { workspacePath: workspace.pathname, variables, filename })
      .then(resolve)
      .catch(reject);
  });
};

export const saveWorkspaceDotEnvRaw = (workspaceUid, content, filename = '.env') => (dispatch, getState) => {
  return new Promise((resolve, reject) => {
    const state = getState();
    const workspace = state.workspaces.workspaces.find((w) => w.uid === workspaceUid);

    if (!workspace) {
      return reject(new Error('Workspace not found'));
    }

    if (!workspace.pathname) {
      return reject(new Error('Workspace path not found'));
    }

    ipcRenderer
      .invoke('renderer:save-workspace-dotenv-raw', { workspacePath: workspace.pathname, content, filename })
      .then(resolve)
      .catch(reject);
  });
};

export const createWorkspaceDotEnvFile = (workspaceUid, filename = '.env') => (dispatch, getState) => {
  return new Promise((resolve, reject) => {
    const state = getState();
    const workspace = state.workspaces.workspaces.find((w) => w.uid === workspaceUid);

    if (!workspace) {
      return reject(new Error('Workspace not found'));
    }

    if (!workspace.pathname) {
      return reject(new Error('Workspace path not found'));
    }

    ipcRenderer
      .invoke('renderer:create-workspace-dotenv-file', { workspacePath: workspace.pathname, filename })
      .then(resolve)
      .catch(reject);
  });
};

export const deleteWorkspaceDotEnvFile = (workspaceUid, filename = '.env') => (dispatch, getState) => {
  return new Promise((resolve, reject) => {
    const state = getState();
    const workspace = state.workspaces.workspaces.find((w) => w.uid === workspaceUid);

    if (!workspace) {
      return reject(new Error('Workspace not found'));
    }

    if (!workspace.pathname) {
      return reject(new Error('Workspace path not found'));
    }

    ipcRenderer
      .invoke('renderer:delete-workspace-dotenv-file', { workspacePath: workspace.pathname, filename })
      .then(resolve)
      .catch(reject);
  });
};

// Scratch Collection Actions

/**
 * Get the scratch collection for a workspace
 */
export const getScratchCollection = (workspaceUid) => {
  return (dispatch, getState) => {
    const state = getState();
    const workspace = state.workspaces.workspaces.find((w) => w.uid === workspaceUid);
    if (!workspace?.scratchCollectionUid) {
      return null;
    }
    return state.collections.collections.find((c) => c.uid === workspace.scratchCollectionUid);
  };
};

/**
 * Mount scratch collection for a workspace
 */
export const mountScratchCollection = (workspaceUid, isCurrent = () => true, mountGeneration = Date.now()) => {
  return async (dispatch, getState) => {
    if (!isCurrent()) return null;
    const state = getState();
    const workspace = state.workspaces.workspaces.find((w) => w.uid === workspaceUid);

    if (!workspace) {
      return null;
    }

    if (workspace.scratchCollectionUid) {
      const existingCollection = state.collections.collections.find(
        (c) => c.uid === workspace.scratchCollectionUid
      );
      if (existingCollection) {
        return existingCollection;
      }
    }

    let tempDirectoryPath = null;
    let scratchCollectionUid = null;
    let cleanupRequested = false;
    const scratchMountAuthority = { backend: 'v1', generation: 2 };
    const cleanupScratchMount = async () => {
      if (cleanupRequested || !scratchCollectionUid || !tempDirectoryPath) return;
      cleanupRequested = true;
      await ipcRenderer.invoke('renderer:abort-collection-mount', {
        backend: scratchMountAuthority.backend,
        collectionUid: scratchCollectionUid,
        collectionPathname: tempDirectoryPath,
        generation: scratchMountAuthority.generation
      }).catch(() => {});
    };

    try {
      tempDirectoryPath = await ipcRenderer.invoke('renderer:mount-workspace-scratch', {
        workspaceUid,
        workspacePath: workspace.pathname || 'default',
        switchGeneration: mountGeneration
      });

      const { generateCollectionUid } = await import('utils/common');
      scratchCollectionUid = generateCollectionUid(tempDirectoryPath);
      if (!isCurrent()) {
        await cleanupScratchMount();
        return null;
      }

      const brunoConfig = {
        opencollection: '1.0.0',
        name: 'Scratch',
        type: 'collection',
        ignore: ['node_modules', '.git']
      };

      const fileCacheEnabled = state.app?.preferences?.cache?.file?.enabled;
      if (fileCacheEnabled) {
        await ipcRenderer.invoke('renderer:mount-collection-v2', {
          collectionUid: scratchCollectionUid,
          collectionPathname: tempDirectoryPath,
          brunoConfig,
          generation: 3
        });
        scratchMountAuthority.backend = 'v2';
        scratchMountAuthority.generation = 3;
        if (!isCurrent()) {
          await cleanupScratchMount();
          return null;
        }
      } else {
        await ipcRenderer.invoke('renderer:add-collection-watcher', {
          collectionPath: tempDirectoryPath,
          collectionUid: scratchCollectionUid,
          brunoConfig,
          generation: 2
        });
        if (!isCurrent()) {
          await cleanupScratchMount();
          return null;
        }
      }

      // Map scratch collection to workspace so getProcessEnvVars can resolve workspace .env values
      if (workspace.pathname) {
        await ipcRenderer.invoke('renderer:set-collection-workspace', scratchCollectionUid, workspace.pathname);
        if (!isCurrent()) {
          await cleanupScratchMount();
          return null;
        }
      }

      await dispatch(openScratchCollectionEvent(scratchCollectionUid, tempDirectoryPath, brunoConfig));
      if (!isCurrent()) {
        dispatch(removeCollection({ collectionUid: scratchCollectionUid }));
        await cleanupScratchMount();
        return null;
      }

      dispatch(setWorkspaceScratchCollection({
        workspaceUid,
        scratchCollectionUid,
        scratchTempDirectory: tempDirectoryPath
      }));

      dispatch(addTransientDirectory({
        collectionUid: scratchCollectionUid,
        pathname: tempDirectoryPath
      }));

      dispatch(updateCollectionMountStatus({
        collectionUid: scratchCollectionUid,
        mountStatus: 'mounted',
        mountGeneration,
        mountBackend: scratchMountAuthority.backend,
        mountBackendGeneration: scratchMountAuthority.generation,
        replaceMountOwner: true
      }));

      return { uid: scratchCollectionUid, pathname: tempDirectoryPath };
    } catch (error) {
      await cleanupScratchMount();
      if (isCurrent()) {
        console.error('Error mounting scratch collection:', error);
      }
      if (isCurrent() && workspace.scratchCollectionUid) {
        dispatch(updateCollectionMountStatus({ collectionUid: workspace.scratchCollectionUid, mountStatus: 'unmounted' }));
      }
      return null;
    }
  };
};
