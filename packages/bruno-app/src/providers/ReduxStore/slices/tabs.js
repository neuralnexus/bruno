import { createSlice } from '@reduxjs/toolkit';
import filter from 'lodash/filter';
import find from 'lodash/find';
import last from 'lodash/last';
import { uuid } from 'utils/common';
import { isActiveTab as checkIsActiveTab, deserializeTab } from 'utils/snapshot';
import { cancelTabHydration, startTabHydration } from './tabs/hydration';

// todo: errors should be tracked in each slice and displayed as toasts

const MAX_RECENTLY_CLOSED_TABS = 50;

export const NON_CLOSABLE_TAB_TYPES = ['workspaceOverview', 'workspaceEnvironments'];

const NON_REPLACEABLE_TAB_TYPES = [
  'variables',
  'collection-runner',
  'environment-settings',
  'global-environment-settings',
  'preferences',
  'workspaceOverview',
  'workspaceEnvironments',
  'openapi-sync',
  'openapi-spec',
  'changelog',
  'mock-server'
];

const ensureTabUid = (tab) => {
  if (!tab.uid) {
    tab.uid = uuid();
  }
  return tab.uid;
};

const initialState = {
  tabs: [],
  activeTabUid: null,
  recentlyClosedTabs: [], // LIFO stack of closed tabs, grouped by collection
  revision: 0,
  focusRevision: 0,
  tabRevisions: {},
  hydrationSessions: {}
};

const ensureRevisionState = (state) => {
  if (!Number.isInteger(state.revision)) state.revision = 0;
  if (!Number.isInteger(state.focusRevision)) state.focusRevision = 0;
  if (!state.tabRevisions) state.tabRevisions = {};
  if (!state.hydrationSessions) state.hydrationSessions = {};
};

const getTabRevisionKey = (tab) => `${tab.collectionUid || ''}::${tab.uid || ''}`;

const markTabRevision = (state, tab) => {
  if (!tab?.uid) return;
  ensureRevisionState(state);
  state.revision += 1;
  state.tabRevisions[getTabRevisionKey(tab)] = state.revision;
};

const markFocusRevision = (state) => {
  ensureRevisionState(state);
  state.revision += 1;
  state.focusRevision = state.revision;
};

const normalizeMockTabType = (type) => (
  type === 'mock-server-dashboard' || type === 'mocker' ? 'mock-server' : type
);

const findMockServerTab = (tabs, mockServerUid) => find(tabs, (tab) => (
  normalizeMockTabType(tab.type) === 'mock-server' && tab.mockServerUid === mockServerUid
));

const tabTypeAlreadyExists = (tabs, collectionUid, type) => {
  return find(tabs, (tab) => tab.collectionUid === collectionUid && tab.type === type);
};

const findTabByPathname = (tabs, { collectionUid, pathname, type, exampleName, exampleIndex }) => {
  if (!pathname || !collectionUid || !type) {
    return null;
  }

  return find(tabs, (tab) => {
    if (tab.collectionUid !== collectionUid) {
      return false;
    }

    if (tab.pathname !== pathname || tab.type !== type) {
      return false;
    }

    if (type === 'response-example') {
      if (typeof exampleIndex === 'number' && exampleIndex >= 0 && typeof tab.exampleIndex === 'number' && tab.exampleIndex >= 0) {
        return tab.exampleIndex === exampleIndex;
      }

      return tab.exampleName === exampleName;
    }

    return true;
  });
};

export const tabsSlice = createSlice({
  name: 'tabs',
  initialState,
  reducers: {
    addTab: (state, action) => {
      const {
        uid,
        collectionUid,
        type,
        requestPaneTab,
        preview,
        replacePreview = true,
        exampleUid,
        itemUid,
        pathname,
        exampleName,
        exampleIndex,
        isTransient,
        mockServerUid,
        tabName,
        responseName,
        openInEditMode
      } = action.payload;

      const existingTab = find(state.tabs, (tab) => tab.uid === uid);
      if (existingTab) {
        state.activeTabUid = ensureTabUid(existingTab);
        markFocusRevision(state);
        return;
      }

      const existingPathnameTab = findTabByPathname(state.tabs, { collectionUid, pathname, type, exampleName, exampleIndex });
      if (existingPathnameTab) {
        state.activeTabUid = ensureTabUid(existingPathnameTab);
        markFocusRevision(state);
        return;
      }

      if (NON_REPLACEABLE_TAB_TYPES.includes(type)) {
        let existingTab = null;

        if (type === 'mock-server' && mockServerUid) {
          existingTab = findMockServerTab(state.tabs, mockServerUid);
          if (existingTab && existingTab.type !== 'mock-server') {
            existingTab.type = 'mock-server';
          }
        } else {
          existingTab = tabTypeAlreadyExists(state.tabs, collectionUid, type);
        }

        if (existingTab) {
          state.activeTabUid = ensureTabUid(existingTab);
          markFocusRevision(state);
          return;
        }
      }

      // Determine the default requestPaneTab based on request type
      let defaultRequestPaneTab = 'params';
      if (type === 'grpc-request' || type === 'ws-request') {
        defaultRequestPaneTab = 'body';
      } else if (type === 'graphql-request') {
        defaultRequestPaneTab = 'query';
      }

      const lastTab = state.tabs[state.tabs.length - 1];
      if (!replacePreview && lastTab?.preview && lastTab.collectionUid === collectionUid) {
        lastTab.preview = false;
        markTabRevision(state, lastTab);
      }
      if (replacePreview && state.tabs.length > 0 && lastTab.preview && lastTab.collectionUid === collectionUid) {
        markTabRevision(state, lastTab);
        state.tabs[state.tabs.length - 1] = {
          uid,
          collectionUid,
          type: type || 'request',
          pathname: pathname || null,
          requestPaneWidth: null,
          requestPaneHeight: null,
          requestPaneCollapsed: false,
          responsePaneCollapsed: false,
          requestPaneWidthBeforeCollapse: null,
          requestPaneHeightBeforeCollapse: null,
          requestPaneTab: requestPaneTab || defaultRequestPaneTab,
          responsePaneTab: 'response',
          responseFormat: null,
          responseViewTab: null,
          scriptPaneTab: null,
          preview: preview !== undefined
            ? preview
            : !NON_REPLACEABLE_TAB_TYPES.includes(type),
          ...(uid ? { folderUid: uid } : {}),
          ...(exampleUid ? { exampleUid } : {}),
          ...(itemUid ? { itemUid } : {}),
          ...(exampleName ? { exampleName } : {}),
          ...(typeof exampleIndex === 'number' ? { exampleIndex } : {}),
          ...(isTransient ? { isTransient: true } : {}),
          ...(mockServerUid ? { mockServerUid } : {}),
          ...(tabName ? { tabName } : {}),
          ...(responseName ? { responseName } : {}),
          ...(openInEditMode ? { openInEditMode: true } : {})
        };

        markTabRevision(state, state.tabs[state.tabs.length - 1]);
        state.activeTabUid = uid;
        markFocusRevision(state);
        return;
      }

      state.tabs.push({
        uid,
        collectionUid,
        type: type || 'request',
        pathname: pathname || null,
        requestPaneWidth: null,
        requestPaneHeight: null,
        requestPaneCollapsed: false,
        responsePaneCollapsed: false,
        requestPaneWidthBeforeCollapse: null,
        requestPaneHeightBeforeCollapse: null,
        requestPaneTab: requestPaneTab || defaultRequestPaneTab,
        responsePaneTab: 'response',
        responseFormat: null,
        responseViewTab: null,
        responseFilter: null,
        responseFilterExpanded: false,
        gqlDocsOpen: false,
        tableColumnWidths: {},
        scriptPaneTab: null,
        docsEditing: false,
        ...(uid ? { folderUid: uid } : {}),
        preview: preview !== undefined
          ? preview
          : !NON_REPLACEABLE_TAB_TYPES.includes(type),
        ...(exampleUid ? { exampleUid } : {}),
        ...(itemUid ? { itemUid } : {}),
        ...(exampleName ? { exampleName } : {}),
        ...(typeof exampleIndex === 'number' ? { exampleIndex } : {}),
        ...(isTransient ? { isTransient: true } : {}),
        ...(mockServerUid ? { mockServerUid } : {}),
        ...(tabName ? { tabName } : {}),
        ...(responseName ? { responseName } : {}),
        ...(openInEditMode ? { openInEditMode: true } : {})
      });
      markTabRevision(state, state.tabs[state.tabs.length - 1]);
      state.activeTabUid = uid;
      markFocusRevision(state);
    },
    focusTab: (state, action) => {
      const { uid } = action.payload;
      const tabExists = state.tabs.some((t) => t.uid === uid);
      if (tabExists) {
        state.activeTabUid = uid;
        markFocusRevision(state);
      }
    },
    switchTab: (state, action) => {
      if (!state.tabs || !state.tabs.length) {
        state.activeTabUid = null;
        return;
      }

      const direction = action.payload.direction;

      const activeTabIndex = state.tabs.findIndex((t) => t.uid === state.activeTabUid);

      let toBeActivatedTabIndex = 0;

      if (direction == 'pageup') {
        toBeActivatedTabIndex = (activeTabIndex - 1 + state.tabs.length) % state.tabs.length;
      } else if (direction == 'pagedown') {
        toBeActivatedTabIndex = (activeTabIndex + 1) % state.tabs.length;
      }

      state.activeTabUid = state.tabs[toBeActivatedTabIndex].uid;
      markFocusRevision(state);
    },
    updateRequestPaneTabWidth: (state, action) => {
      const tab = find(state.tabs, (t) => t.uid === action.payload.uid);

      if (tab) {
        tab.requestPaneWidth = action.payload.requestPaneWidth;
        markTabRevision(state, tab);
      }
    },
    updateRequestPaneTabHeight: (state, action) => {
      const tab = find(state.tabs, (t) => t.uid === action.payload.uid);

      if (tab) {
        tab.requestPaneHeight = action.payload.requestPaneHeight;
        markTabRevision(state, tab);
      }
    },
    updateApiSpecTabLeftPaneWidth: (state, action) => {
      const tab = find(state.tabs, (t) => t.uid === action.payload.uid);

      if (tab) {
        tab.apiSpecLeftPaneWidth = action.payload.apiSpecLeftPaneWidth;
        markTabRevision(state, tab);
      }
    },
    updateRequestPaneTab: (state, action) => {
      const tab = find(state.tabs, (t) => t.uid === action.payload.uid);

      if (tab) {
        tab.requestPaneTab = action.payload.requestPaneTab;
        markTabRevision(state, tab);
      }
    },
    updateResponsePaneTab: (state, action) => {
      const tab = find(state.tabs, (t) => t.uid === action.payload.uid);

      if (tab) {
        tab.responsePaneTab = action.payload.responsePaneTab;
        markTabRevision(state, tab);
      }
    },
    updateTabMeta: (state, action) => {
      const { uid, tabName, responseName } = action.payload;
      const tab = find(state.tabs, (t) => t.uid === uid);

      if (!tab) {
        return;
      }

      if (tabName !== undefined) {
        tab.tabName = tabName;
      }

      if (responseName !== undefined) {
        tab.responseName = responseName;
      }
      markTabRevision(state, tab);
    },
    updateResponseFormat: (state, action) => {
      const tab = find(state.tabs, (t) => t.uid === action.payload.uid);

      if (tab) {
        tab.responseFormat = action.payload.responseFormat;
        markTabRevision(state, tab);
      }
    },
    updateResponseViewTab: (state, action) => {
      const tab = find(state.tabs, (t) => t.uid === action.payload.uid);

      if (tab) {
        tab.responseViewTab = action.payload.responseViewTab;
        markTabRevision(state, tab);
      }
    },
    updateResponseFilter: (state, action) => {
      const tab = find(state.tabs, (t) => t.uid === action.payload.uid);

      if (tab) {
        tab.responseFilter = action.payload.responseFilter;
        markTabRevision(state, tab);
      }
    },
    updateResponseFilterExpanded: (state, action) => {
      const tab = find(state.tabs, (t) => t.uid === action.payload.uid);

      if (tab) {
        tab.responseFilterExpanded = action.payload.responseFilterExpanded;
        markTabRevision(state, tab);
      }
    },
    updateDocsEditing: (state, action) => {
      const tab = find(state.tabs, (t) => t.uid === action.payload.uid);

      if (tab) {
        tab.docsEditing = action.payload.docsEditing;
        markTabRevision(state, tab);
      }
    },
    updateGqlDocsOpen: (state, action) => {
      const tab = find(state.tabs, (t) => t.uid === action.payload.uid);

      if (tab) {
        tab.gqlDocsOpen = action.payload.gqlDocsOpen;
        markTabRevision(state, tab);
      }
    },
    updateTableColumnWidths: (state, action) => {
      const tab = find(state.tabs, (t) => t.uid === action.payload.uid);

      if (tab) {
        if (!tab.tableColumnWidths) {
          tab.tableColumnWidths = {};
        }
        tab.tableColumnWidths[action.payload.tableId] = action.payload.widths;
        markTabRevision(state, tab);
      }
    },
    updateScriptPaneTab: (state, action) => {
      const tab = find(state.tabs, (t) => t.uid === action.payload.uid);

      if (tab) {
        tab.scriptPaneTab = action.payload.scriptPaneTab;
        markTabRevision(state, tab);
      }
    },
    setFocusErrorLine: (state, action) => {
      const tab = find(state.tabs, (t) => t.uid === action.payload.uid);

      if (tab) {
        tab.focusErrorLine = {
          scriptPhase: action.payload.scriptPhase,
          line: action.payload.line,
          requestedAt: action.payload.requestedAt
        };
      }
    },
    clearFocusErrorLine: (state, action) => {
      const tab = find(state.tabs, (t) => t.uid === action.payload.uid);

      if (tab) {
        tab.focusErrorLine = null;
      }
    },
    updateQueryBuilderOpen: (state, action) => {
      const tab = find(state.tabs, (t) => t.uid === action.payload.uid);

      if (tab) {
        tab.queryBuilderOpen = action.payload.queryBuilderOpen;
        markTabRevision(state, tab);
      }
    },
    updateQueryBuilderWidth: (state, action) => {
      const tab = find(state.tabs, (t) => t.uid === action.payload.uid);

      if (tab) {
        tab.queryBuilderWidth = action.payload.queryBuilderWidth;
        markTabRevision(state, tab);
      }
    },
    updateVariablesPaneOpen: (state, action) => {
      const tab = find(state.tabs, (t) => t.uid === action.payload.uid);

      if (tab) {
        tab.variablesPaneOpen = action.payload.variablesPaneOpen;
        markTabRevision(state, tab);
      }
    },
    updateVariablesPaneHeight: (state, action) => {
      const tab = find(state.tabs, (t) => t.uid === action.payload.uid);

      if (tab) {
        tab.variablesPaneHeight = action.payload.variablesPaneHeight;
        markTabRevision(state, tab);
      }
    },
    closeTabs: (state, action) => {
      const activeTab = find(state.tabs, (t) => t.uid === state.activeTabUid);
      const activeTabUidBeforeClose = state.activeTabUid;
      const tabUids = action.payload.tabUids || [];
      const recordRecentlyClosed = action.payload.recordRecentlyClosed !== false;
      const force = action.payload.force === true;

      // Push closed tabs onto the recently closed stack (LIFO)
      // Exclude transient requests — they have no persisted file and can't be reopened
      const closedTabs = state.tabs.filter((t) =>
        tabUids.includes(t.uid) && (force || !NON_CLOSABLE_TAB_TYPES.includes(t.type)) && !t.isTransient
      );
      if (recordRecentlyClosed && closedTabs.length > 0) {
        state.recentlyClosedTabs.push(...closedTabs);
        // Trim to max size
        if (state.recentlyClosedTabs.length > MAX_RECENTLY_CLOSED_TABS) {
          state.recentlyClosedTabs = state.recentlyClosedTabs.slice(-MAX_RECENTLY_CLOSED_TABS);
        }
      }

      state.tabs
        .filter((t) => tabUids.includes(t.uid) && (force || !NON_CLOSABLE_TAB_TYPES.includes(t.type)))
        .forEach((tab) => markTabRevision(state, tab));

      state.tabs = filter(state.tabs, (t) =>
        !tabUids.includes(t.uid) || (!force && NON_CLOSABLE_TAB_TYPES.includes(t.type))
      );

      if (activeTab && state.tabs.length) {
        const { collectionUid } = activeTab;
        const activeTabStillExists = find(state.tabs, (t) => t.uid === state.activeTabUid);

        // if the active tab no longer exists, set the active tab to the last tab in the list
        // this implies that the active tab was closed
        if (!activeTabStillExists) {
          // load sibling tabs of the current collection
          const siblingTabs = filter(state.tabs, (t) => t.collectionUid === collectionUid);

          // if there are sibling tabs, set the active tab to the last sibling tab
          // otherwise, set the active tab to the last tab in the list
          if (siblingTabs && siblingTabs.length) {
            state.activeTabUid = last(siblingTabs).uid;
          } else {
            const overviewTab = find(state.tabs, (t) => t.type === 'workspaceOverview');
            state.activeTabUid = overviewTab ? overviewTab.uid : last(state.tabs).uid;
          }
        }
      }

      if (!state.tabs || !state.tabs.length) {
        state.activeTabUid = null;
      }
      if (state.activeTabUid !== activeTabUidBeforeClose) {
        markFocusRevision(state);
      }
    },
    makeTabPermanent: (state, action) => {
      const { uid } = action.payload;
      const tab = find(state.tabs, (t) => t.uid === uid);
      if (tab) {
        tab.preview = false;
        markTabRevision(state, tab);
      } else {
        console.error('Tab not found!');
      }
    },
    // One-shot "just created" flag for response-example tabs — cleared after ResponseExample mounts.
    clearOpenInEditMode: (state, action) => {
      const tab = find(state.tabs, (t) => t.uid === action.payload.uid);
      if (tab) {
        delete tab.openInEditMode;
      }
    },
    collapseRequestPane: (state, action) => {
      const tab = find(state.tabs, (t) => t.uid === action.payload.uid);
      if (tab) {
        tab.requestPaneCollapsed = true;
        tab.responsePaneCollapsed = false;
        tab.requestPaneWidthBeforeCollapse = tab.requestPaneWidth;
        tab.requestPaneHeightBeforeCollapse = tab.requestPaneHeight;
        markTabRevision(state, tab);
      }
    },
    collapseResponsePane: (state, action) => {
      const tab = find(state.tabs, (t) => t.uid === action.payload.uid);
      if (tab) {
        tab.responsePaneCollapsed = true;
        tab.requestPaneCollapsed = false;
        markTabRevision(state, tab);
      }
    },
    expandRequestPane: (state, action) => {
      const tab = find(state.tabs, (t) => t.uid === action.payload.uid);
      if (tab) {
        tab.requestPaneCollapsed = false;
        if (tab.requestPaneWidthBeforeCollapse != null) {
          tab.requestPaneWidth = tab.requestPaneWidthBeforeCollapse;
        }
        if (tab.requestPaneHeightBeforeCollapse != null) {
          tab.requestPaneHeight = tab.requestPaneHeightBeforeCollapse;
        }
        tab.requestPaneWidthBeforeCollapse = null;
        tab.requestPaneHeightBeforeCollapse = null;
        markTabRevision(state, tab);
      }
    },
    expandResponsePane: (state, action) => {
      const tab = find(state.tabs, (t) => t.uid === action.payload.uid);
      if (tab) {
        tab.responsePaneCollapsed = false;
        markTabRevision(state, tab);
      }
    },
    reorderTabs: (state, action) => {
      const { direction, sourceUid, targetUid } = action.payload;
      const tabs = state.tabs;

      let sourceIdx, targetIdx;
      if (direction) {
        sourceIdx = tabs.findIndex((t) => t.uid === state.activeTabUid);
        if (sourceIdx < 0) {
          return;
        }
        targetIdx = sourceIdx + (direction === -1 ? -1 : 1);
      } else {
        sourceIdx = tabs.findIndex((t) => t.uid === sourceUid);
        targetIdx = tabs.findIndex((t) => t.uid === targetUid);
      }

      const sourceBoundary = sourceIdx < 0;
      const targetBoundary = targetIdx < 0 || targetIdx >= tabs.length;
      if (sourceBoundary || sourceIdx === targetIdx || targetBoundary) {
        return;
      }

      const sourceCollectionUid = tabs[sourceIdx].collectionUid;
      const targetCollectionUid = tabs[targetIdx].collectionUid;
      const [moved] = tabs.splice(sourceIdx, 1);
      tabs.splice(targetIdx, 0, moved);

      state.tabs = tabs;
      tabs
        .filter((tab) => tab.collectionUid === sourceCollectionUid || tab.collectionUid === targetCollectionUid)
        .forEach((tab) => markTabRevision(state, tab));
    },
    syncTabUid: (state, action) => {
      const { oldUid, newUid } = action.payload;
      const tab = find(state.tabs, (t) => t.uid === oldUid);
      if (tab) {
        markTabRevision(state, tab);
        tab.uid = newUid;
        markTabRevision(state, tab);
        if (tab.type === 'folder-settings') {
          tab.folderUid = newUid;
        }
        if (state.activeTabUid === oldUid) {
          state.activeTabUid = newUid;
          markFocusRevision(state);
        }
      }
    },
    restoreTabs: (state, action) => {
      const { collection, tabs: snapshotTabs, activeTab, hydrationToken = null } = action.payload;
      const collectionUid = collection.uid;
      ensureRevisionState(state);

      const hydrationSession = hydrationToken
        ? state.hydrationSessions[collectionUid]
        : null;
      if (hydrationToken && hydrationSession?.token !== hydrationToken) {
        return;
      }

      const wasMutatedAfterHydrationStarted = (tab) => Boolean(
        hydrationSession
        && (state.tabRevisions[getTabRevisionKey(tab)] || 0) > hydrationSession.revision
      );
      const focusWasMutatedAfterHydrationStarted = Boolean(
        hydrationSession && state.focusRevision > hydrationSession.focusRevision
      );

      const existingActiveTab = state.tabs.find((t) => t.uid === state.activeTabUid);
      const activeTabWasInCollection = existingActiveTab?.collectionUid === collectionUid;
      const activeTabWasPreserved = activeTabWasInCollection
        && (existingActiveTab.isTransient || wasMutatedAfterHydrationStarted(existingActiveTab));
      const preserveActiveFocus = focusWasMutatedAfterHydrationStarted || activeTabWasPreserved;

      state.tabs = state.tabs.filter((t) => (
        t.collectionUid !== collectionUid
        || t.isTransient
        || wasMutatedAfterHydrationStarted(t)
      ));

      if (activeTabWasInCollection && !preserveActiveFocus) {
        state.activeTabUid = null;
      }

      // Drop request tabs remapped by bru↔yml migrate that no longer match collection format
      const staleExt = collection.format === 'yml' ? /\.bru$/i : /\.ya?ml$/i;

      (snapshotTabs || []).forEach((snapshotTab) => {
        if (typeof snapshotTab.pathname === 'string' && staleExt.test(snapshotTab.pathname)) {
          return;
        }

        const tab = deserializeTab(snapshotTab, collection);
        ensureTabUid(tab);

        if (wasMutatedAfterHydrationStarted(tab)) {
          return;
        }

        const existingTab = find(state.tabs, (candidate) => (
          candidate.collectionUid === collectionUid && candidate.uid === tab.uid
        )) || findTabByPathname(state.tabs, tab) || (
          tab.type !== 'mock-server' && NON_REPLACEABLE_TAB_TYPES.includes(tab.type)
            ? tabTypeAlreadyExists(state.tabs, collectionUid, tab.type)
            : null
        );
        if (existingTab) {
          if (!preserveActiveFocus && checkIsActiveTab(tab, activeTab, collection)) {
            state.activeTabUid = ensureTabUid(existingTab);
          }
          return;
        }

        if (normalizeMockTabType(tab.type) === 'mock-server' && tab.mockServerUid) {
          const existingTab = findMockServerTab(state.tabs, tab.mockServerUid);
          if (existingTab) {
            if (!preserveActiveFocus && checkIsActiveTab(tab, activeTab, collection)) {
              state.activeTabUid = ensureTabUid(existingTab);
            }
            return;
          }
          tab.type = 'mock-server';
        }

        state.tabs.push(tab);

        if (!preserveActiveFocus && checkIsActiveTab(tab, activeTab, collection)) {
          state.activeTabUid = tab.uid;
        }
      });

      if (hydrationToken && state.hydrationSessions[collectionUid]?.token === hydrationToken) {
        delete state.hydrationSessions[collectionUid];
      }

      if (!state.activeTabUid && !preserveActiveFocus) {
        state.activeTabUid = state.tabs.find((t) => t.collectionUid === collectionUid)?.uid || null;
      }
    },
    updateTabState: (state, action) => {
      const { uid, tabState } = action.payload;
      const tab = find(state.tabs, (t) => t.uid === uid);
      if (tab) {
        tab.tabState = { ...tab.tabState, ...tabState };
        markTabRevision(state, tab);
      }
    },
    setTabAppPreview: (state, action) => {
      const { uid, appPreview } = action.payload;
      const tab = find(state.tabs, (t) => t.uid === uid);
      if (tab) {
        tab.appPreview = appPreview;
        markTabRevision(state, tab);
      }
    },
    reopenLastClosedTab: (state, action) => {
      const collectionUid = action.payload?.collectionUid;
      // Find the last closed tab for this collection (LIFO). If no collectionUid is
      // available, reopen the latest closed tab globally.
      const index = collectionUid
        ? state.recentlyClosedTabs.findLastIndex((t) => t.collectionUid === collectionUid)
        : state.recentlyClosedTabs.length - 1;
      if (index === -1) return;

      const [tab] = state.recentlyClosedTabs.splice(index, 1);

      // Don't reopen if a tab with this uid already exists
      const alreadyOpen = state.tabs.some((t) => t.uid === tab.uid);
      if (alreadyOpen) return;

      state.tabs.push(tab);
      markTabRevision(state, tab);
      state.activeTabUid = tab.uid;
      markFocusRevision(state);
    }
  },
  extraReducers: (builder) => {
    builder
      .addCase(startTabHydration, (state, action) => {
        const { collectionUid, token } = action.payload || {};
        if (!collectionUid || !token) return;

        ensureRevisionState(state);
        state.hydrationSessions[collectionUid] = {
          token,
          revision: state.revision,
          focusRevision: state.focusRevision
        };
      })
      .addCase(cancelTabHydration, (state, action) => {
        const { collectionUid, token } = action.payload || {};
        if (!collectionUid || !token) return;

        ensureRevisionState(state);
        if (state.hydrationSessions[collectionUid]?.token === token) {
          delete state.hydrationSessions[collectionUid];
        }
      });
  }
});

export const {
  addTab,
  focusTab,
  switchTab,
  updateRequestPaneTabWidth,
  updateRequestPaneTabHeight,
  updateApiSpecTabLeftPaneWidth,
  updateRequestPaneTab,
  updateResponsePaneTab,
  updateTabMeta,
  updateResponseFormat,
  updateResponseViewTab,
  updateResponseFilter,
  updateResponseFilterExpanded,
  updateDocsEditing,
  updateGqlDocsOpen,
  updateTableColumnWidths,
  updateScriptPaneTab,
  setFocusErrorLine,
  clearFocusErrorLine,
  closeTabs,
  makeTabPermanent,
  clearOpenInEditMode,
  collapseRequestPane,
  collapseResponsePane,
  expandRequestPane,
  expandResponsePane,
  reorderTabs,
  syncTabUid,
  restoreTabs,
  updateTabState,
  setTabAppPreview,
  reopenLastClosedTab,
  updateQueryBuilderOpen,
  updateQueryBuilderWidth,
  updateVariablesPaneOpen,
  updateVariablesPaneHeight
} = tabsSlice.actions;

export { cancelTabHydration, startTabHydration };

export default tabsSlice.reducer;
