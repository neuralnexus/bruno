import { createSlice } from '@reduxjs/toolkit';
import { normalizePath } from 'utils/common/path';
import { getActiveWorkspaceContext } from 'utils/network';

const initialState = {
  // Maps are keyed by workspaceUid + collectionUid so reused collection UIDs cannot leak state across workspaces.
  // Lightweight indicator state for the toolbar status badge — fed by
  // background polling. Full drift data lives in `drift` (this slice).
  collectionUpdates: {},
  // Whether App level OpenAPI polling is enabled
  pollingEnabled: true,
  // Last poll timestamp
  lastPollTime: {},
  pollSessionTokens: {},
  // Map of collectionUid -> { activeTab, expandedSections, expandedRows }
  tabUiState: {},
  // Map of collectionUid -> { title, version, endpointCount }
  storedSpecMeta: {},
  // Map of collectionUid -> full parsed OpenAPI spec object
  storedSpec: {},
  // Map of collectionUid -> { specDrift, collectionDrift, remoteDrift, fetching, lastChecked }
  drift: {}
};

export const openapiSyncSlice = createSlice({
  name: 'openapiSync',
  initialState,
  reducers: {
    setCollectionUpdate: (state, action) => {
      const { scopeKey, hasUpdates, error } = action.payload;
      if (!scopeKey) return;
      state.collectionUpdates[scopeKey] = {
        hasUpdates,
        error,
        lastChecked: Date.now()
      };
    },
    clearCollectionUpdate: (state, action) => {
      const { scopeKey } = action.payload;
      if (!scopeKey) return;
      delete state.collectionUpdates[scopeKey];
    },
    clearCollectionState: (state, action) => {
      const { scopeKey } = action.payload;
      if (!scopeKey) return;
      delete state.collectionUpdates[scopeKey];
      delete state.tabUiState[scopeKey];
      delete state.storedSpecMeta[scopeKey];
      delete state.storedSpec[scopeKey];
      delete state.drift[scopeKey];
    },
    setDrift: (state, action) => {
      const { scopeKey, patch } = action.payload;
      if (!scopeKey) return;
      state.drift[scopeKey] = { ...state.drift[scopeKey], ...patch };
    },
    clearDrift: (state, action) => {
      const { scopeKey } = action.payload;
      if (!scopeKey) return;
      delete state.drift[scopeKey];
    },
    clearOpenApiSyncTabState: (state, action) => {
      const { scopeKey } = action.payload;
      if (!scopeKey) return;
      delete state.drift[scopeKey];
      delete state.storedSpec[scopeKey];
      delete state.tabUiState[scopeKey];
    },
    setStoredSpec: (state, action) => {
      const { scopeKey, spec } = action.payload;
      if (!scopeKey) return;
      if (spec === null || spec === undefined) {
        delete state.storedSpec[scopeKey];
      } else {
        state.storedSpec[scopeKey] = spec;
      }
    },
    setStoredSpecMeta: (state, action) => {
      const { scopeKey, title, version, endpointCount } = action.payload;
      if (!scopeKey) return;
      state.storedSpecMeta[scopeKey] = { title, version, endpointCount };
    },
    setPollingEnabled: (state, action) => {
      state.pollingEnabled = action.payload;
    },
    setLastPollTime: (state, action) => {
      const { workspaceUid, timestamp } = action.payload;
      state.lastPollTime ||= {};
      if (workspaceUid) state.lastPollTime[workspaceUid] = timestamp;
    },
    startOpenAPIPollSession: (state, action) => {
      const { workspaceUid, token } = action.payload;
      state.pollSessionTokens ||= {};
      if (workspaceUid && token) state.pollSessionTokens[workspaceUid] = token;
    },
    stopOpenAPIPollSession: (state, action) => {
      const { workspaceUid, token } = action.payload;
      if (workspaceUid && state.pollSessionTokens?.[workspaceUid] === token) {
        delete state.pollSessionTokens[workspaceUid];
      }
    },
    // UI state reducers
    setTabUiState: (state, action) => {
      const { scopeKey, ...uiState } = action.payload;
      if (!scopeKey) return;
      if (!state.tabUiState[scopeKey]) {
        state.tabUiState[scopeKey] = {};
      }
      Object.assign(state.tabUiState[scopeKey], uiState);
    },
    toggleSectionExpanded: (state, action) => {
      const { scopeKey, sectionKey } = action.payload;
      if (!scopeKey) return;
      if (!state.tabUiState[scopeKey]) {
        state.tabUiState[scopeKey] = {};
      }
      if (!state.tabUiState[scopeKey].expandedSections) {
        state.tabUiState[scopeKey].expandedSections = {};
      }
      const current = state.tabUiState[scopeKey].expandedSections[sectionKey];
      state.tabUiState[scopeKey].expandedSections[sectionKey] = !current;
    },
    setSectionExpanded: (state, action) => {
      const { scopeKey, sectionKey, expanded } = action.payload;
      if (!scopeKey) return;
      if (!state.tabUiState[scopeKey]) {
        state.tabUiState[scopeKey] = {};
      }
      if (!state.tabUiState[scopeKey].expandedSections) {
        state.tabUiState[scopeKey].expandedSections = {};
      }
      state.tabUiState[scopeKey].expandedSections[sectionKey] = expanded;
    },
    toggleRowExpanded: (state, action) => {
      const { scopeKey, rowKey } = action.payload;
      if (!scopeKey) return;
      if (!state.tabUiState[scopeKey]) {
        state.tabUiState[scopeKey] = {};
      }
      if (!state.tabUiState[scopeKey].expandedRows) {
        state.tabUiState[scopeKey].expandedRows = {};
      }
      const current = state.tabUiState[scopeKey].expandedRows[rowKey];
      state.tabUiState[scopeKey].expandedRows[rowKey] = !current;
    },
    setReviewDecision: (state, action) => {
      const { scopeKey, endpointId, decision } = action.payload;
      if (!scopeKey) return;
      if (!state.tabUiState[scopeKey]) {
        state.tabUiState[scopeKey] = {};
      }
      if (!state.tabUiState[scopeKey].reviewDecisions) {
        state.tabUiState[scopeKey].reviewDecisions = {};
      }
      state.tabUiState[scopeKey].reviewDecisions[endpointId] = decision;
    },
    setReviewDecisions: (state, action) => {
      const { scopeKey, decisions } = action.payload;
      if (!scopeKey) return;
      if (!state.tabUiState[scopeKey]) {
        state.tabUiState[scopeKey] = {};
      }
      // Merge into existing decisions instead of replacing, so decisions
      // for other change types (e.g., specChanges) are preserved
      state.tabUiState[scopeKey].reviewDecisions = {
        ...state.tabUiState[scopeKey].reviewDecisions,
        ...decisions
      };
    }
  }
});

export const {
  setCollectionUpdate,
  clearCollectionUpdate,
  clearCollectionState,
  setPollingEnabled,
  setTabUiState,
  toggleSectionExpanded,
  setSectionExpanded,
  toggleRowExpanded,
  setLastPollTime,
  setReviewDecision,
  setReviewDecisions,
  setStoredSpec,
  setStoredSpecMeta,
  setDrift,
  clearDrift,
  clearOpenApiSyncTabState,
  startOpenAPIPollSession,
  stopOpenAPIPollSession
} = openapiSyncSlice.actions;

export const getOpenAPISyncScopeKey = (workspaceUid, collectionUid) => (
  workspaceUid && collectionUid ? `${workspaceUid}::${collectionUid}` : null
);

export const selectOpenAPISyncScopeKey = (state, collectionUid) => (
  getOpenAPISyncScopeKey(state.workspaces?.activeWorkspaceUid, collectionUid)
);

const captureOpenAPISyncScope = (state, collection, pollSessionToken = null) => {
  const workspaceContext = getActiveWorkspaceContext(state);
  const workspace = state.workspaces?.workspaces?.find(
    (candidate) => candidate.uid === workspaceContext.workspaceUid
  );
  const collectionBelongsToWorkspace = workspace?.scratchCollectionUid === collection.uid
    || workspace?.collections?.some((candidate) => candidate.path
      && normalizePath(candidate.path) === normalizePath(collection.pathname));
  if (!collectionBelongsToWorkspace) {
    throw new Error('OpenAPI sync collection does not belong to the active workspace');
  }
  return {
    workspaceContext,
    workspaceUid: workspaceContext.workspaceUid,
    collectionUid: collection.uid,
    collectionPathname: collection.pathname,
    scopeKey: getOpenAPISyncScopeKey(workspaceContext.workspaceUid, collection.uid),
    pollSessionToken
  };
};

const isOpenAPISyncScopeCurrent = (state, scope) => {
  let workspaceContext;
  try {
    workspaceContext = getActiveWorkspaceContext(state);
  } catch (_error) {
    return false;
  }
  const collection = state.collections?.collections?.find((candidate) => candidate.uid === scope.collectionUid);
  const activeWorkspace = state.workspaces?.workspaces?.find(
    (candidate) => candidate.uid === workspaceContext.workspaceUid
  );
  const collectionBelongsToWorkspace = Boolean(collection && (
    activeWorkspace?.scratchCollectionUid === collection.uid
    || activeWorkspace?.collections?.some((candidate) => candidate.path
      && normalizePath(candidate.path) === normalizePath(collection.pathname))
  ));
  return workspaceContext.workspaceUid === scope.workspaceUid
    && normalizePath(workspaceContext.workspacePathname || '') === normalizePath(scope.workspaceContext.workspacePathname || '')
    && normalizePath(collection?.pathname || '') === normalizePath(scope.collectionPathname || '')
    && collectionBelongsToWorkspace
    && (!scope.pollSessionToken
      || state.openapiSync?.pollSessionTokens?.[scope.workspaceUid] === scope.pollSessionToken);
};

// Lightweight thunk for polling — only checks hash, no deep comparison
export const checkCollectionForUpdates = (collection, pollSessionToken = null) => async (dispatch, getState) => {
  if (!collection?.brunoConfig?.openapi?.[0]?.sourceUrl) {
    return null;
  }

  let scope;
  try {
    const { ipcRenderer } = window;
    const syncConfig = collection.brunoConfig.openapi[0];
    scope = captureOpenAPISyncScope(getState(), collection, pollSessionToken);
    const result = await ipcRenderer.invoke('renderer:check-openapi-updates', {
      collectionUid: collection.uid,
      collectionPath: collection.pathname,
      sourceUrl: syncConfig.sourceUrl,
      storedSpecHash: syncConfig.specHash || null,
      environmentContext: {
        activeEnvironmentUid: collection.activeEnvironmentUid,
        environments: collection.environments,
        runtimeVariables: collection.runtimeVariables,
        globalEnvironmentVariables: collection.globalEnvironmentVariables
      },
      workspaceContext: scope.workspaceContext
    });
    if (!isOpenAPISyncScopeCurrent(getState(), scope)) return null;

    dispatch(setCollectionUpdate({
      scopeKey: scope.scopeKey,
      hasUpdates: result.hasUpdates || false,
      error: result.error || null
    }));

    return result;
  } catch (error) {
    if (!scope || !isOpenAPISyncScopeCurrent(getState(), scope)) return null;
    console.error('[OpenAPI Sync] Error checking for updates:', error);
    dispatch(setCollectionUpdate({
      scopeKey: scope.scopeKey,
      hasUpdates: false,
      error: error.message
    }));
    return null;
  }
};

// Thunk to check active workspace collections for updates (respects per-collection autoCheck and autoCheckInterval)
export const checkActiveWorkspaceCollectionsForUpdates = (pollSessionToken = null) => async (dispatch, getState) => {
  const state = getState();
  const collections = state.collections?.collections || [];
  const { workspaces, activeWorkspaceUid } = state.workspaces;
  const activeWorkspace = workspaces.find((w) => w.uid === activeWorkspaceUid);
  if (!activeWorkspace) return;
  const workspaceContext = getActiveWorkspaceContext(state);
  const isCurrentPoll = () => {
    let currentContext;
    try {
      currentContext = getActiveWorkspaceContext(getState());
    } catch (_error) {
      return false;
    }
    return currentContext.workspaceUid === workspaceContext.workspaceUid
      && normalizePath(currentContext.workspacePathname || '') === normalizePath(workspaceContext.workspacePathname || '')
      && (!pollSessionToken
        || getState().openapiSync?.pollSessionTokens?.[activeWorkspaceUid] === pollSessionToken);
  };
  const now = Date.now();

  // Filter to active workspace collections that have OpenAPI sync configured and auto-check enabled
  const syncableCollections = collections.filter((c) => {
    if (!activeWorkspace?.collections?.some((wc) => normalizePath(wc.path) === normalizePath(c.pathname))) {
      return false;
    }
    const syncConfig = c.brunoConfig?.openapi?.[0];
    if (!syncConfig?.sourceUrl) return false;
    if (syncConfig.autoCheck === false) return false;
    return true;
  });

  for (const collection of syncableCollections) {
    const syncConfig = collection.brunoConfig.openapi[0];
    const intervalMs = (syncConfig.autoCheckInterval || 5) * 60 * 1000;
    const scopeKey = getOpenAPISyncScopeKey(activeWorkspaceUid, collection.uid);
    const lastChecked = state.openapiSync?.collectionUpdates?.[scopeKey]?.lastChecked || 0;

    // Only check if enough time has elapsed since last check for this collection
    if (now - lastChecked >= intervalMs) {
      await dispatch(checkCollectionForUpdates(collection, pollSessionToken));
      if (!isCurrentPoll()) return;
    }
  }

  if (isCurrentPoll()) {
    dispatch(setLastPollTime({ workspaceUid: activeWorkspaceUid, timestamp: Date.now() }));
  }
};

export default openapiSyncSlice.reducer;
