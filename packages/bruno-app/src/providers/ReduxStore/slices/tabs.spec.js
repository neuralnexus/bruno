import reducer, {
  addTab,
  closeTabs,
  focusTab,
  makeTabPermanent,
  reorderTabs,
  restoreTabs,
  startTabHydration
} from 'providers/ReduxStore/slices/tabs';

const COLLECTION_UID = 'col-1';
const MOCK_SERVER_UID = 'mock-server-1';

const makeCollection = () => ({
  uid: COLLECTION_UID,
  pathname: '/workspace/collections/demo',
  format: 'yml'
});

describe('tabs mock-server dedup', () => {
  it('addTab focuses existing mock-server tab for the same mockServerUid', () => {
    let state = reducer(undefined, addTab({
      uid: MOCK_SERVER_UID,
      collectionUid: COLLECTION_UID,
      mockServerUid: MOCK_SERVER_UID,
      tabName: 'Dog API',
      type: 'mock-server'
    }));

    state = reducer(state, addTab({
      uid: 'other-uid',
      collectionUid: COLLECTION_UID,
      mockServerUid: MOCK_SERVER_UID,
      tabName: 'Dog API',
      type: 'mock-server'
    }));

    expect(state.tabs).toHaveLength(1);
    expect(state.tabs[0].uid).toBe(MOCK_SERVER_UID);
    expect(state.activeTabUid).toBe(MOCK_SERVER_UID);
  });

  it('addTab focuses legacy mock-server-dashboard tab and migrates type to mock-server', () => {
    const legacyState = {
      tabs: [{
        uid: MOCK_SERVER_UID,
        collectionUid: COLLECTION_UID,
        mockServerUid: MOCK_SERVER_UID,
        type: 'mock-server-dashboard',
        tabName: 'Dog API'
      }],
      activeTabUid: null,
      recentlyClosedTabs: []
    };

    const state = reducer(legacyState, addTab({
      uid: 'new-uid',
      collectionUid: COLLECTION_UID,
      mockServerUid: MOCK_SERVER_UID,
      tabName: 'Dog API',
      type: 'mock-server'
    }));

    expect(state.tabs).toHaveLength(1);
    expect(state.tabs[0].type).toBe('mock-server');
    expect(state.activeTabUid).toBe(MOCK_SERVER_UID);
  });

  it('addTab focuses legacy mocker tab and migrates type to mock-server', () => {
    const legacyState = {
      tabs: [{
        uid: MOCK_SERVER_UID,
        collectionUid: COLLECTION_UID,
        mockServerUid: MOCK_SERVER_UID,
        type: 'mocker',
        tabName: 'Dog API'
      }],
      activeTabUid: null,
      recentlyClosedTabs: []
    };

    const state = reducer(legacyState, addTab({
      uid: 'new-uid',
      collectionUid: COLLECTION_UID,
      mockServerUid: MOCK_SERVER_UID,
      tabName: 'Dog API',
      type: 'mock-server'
    }));

    expect(state.tabs).toHaveLength(1);
    expect(state.tabs[0].type).toBe('mock-server');
    expect(state.activeTabUid).toBe(MOCK_SERVER_UID);
  });

  it('restoreTabs skips duplicate mock-server snapshots for the same mockServerUid', () => {
    const collection = makeCollection();
    const snapshotTabs = [
      { type: 'mock-server', mockServerUid: MOCK_SERVER_UID, name: 'Dog API', permanent: true },
      { type: 'mock-server', mockServerUid: MOCK_SERVER_UID, name: 'Dog API copy', permanent: true }
    ];

    const state = reducer(undefined, restoreTabs({
      collection,
      tabs: snapshotTabs,
      activeTab: { accessor: 'type::mockServerUid', value: MOCK_SERVER_UID }
    }));

    expect(state.tabs).toHaveLength(1);
    expect(state.tabs[0].mockServerUid).toBe(MOCK_SERVER_UID);
    expect(state.activeTabUid).toBe(MOCK_SERVER_UID);
  });
});

describe('tabs preview replacement', () => {
  it('keeps an existing preview tab when replacement is disabled', () => {
    let state = reducer(undefined, addTab({
      uid: 'preview-request',
      collectionUid: COLLECTION_UID,
      type: 'http-request',
      preview: true
    }));

    state = reducer(state, addTab({
      uid: 'duplicate-request',
      collectionUid: COLLECTION_UID,
      type: 'http-request',
      preview: false,
      replacePreview: false,
      isTransient: true
    }));

    expect(state.tabs.map((tab) => tab.uid)).toEqual(['preview-request', 'duplicate-request']);
    expect(state.tabs[0].preview).toBe(false);
    expect(state.activeTabUid).toBe('duplicate-request');
  });
});

describe('tab lifecycle cleanup', () => {
  it('does not retain tabs closed for a destructive collection lifecycle operation', () => {
    let state = reducer(undefined, addTab({
      uid: 'request',
      collectionUid: COLLECTION_UID,
      type: 'http-request',
      pathname: '/collection/request.bru'
    }));

    state = reducer(state, closeTabs({ tabUids: ['request'], recordRecentlyClosed: false }));

    expect(state.tabs).toHaveLength(0);
    expect(state.recentlyClosedTabs).toHaveLength(0);
  });

  it('force-closes workspace tabs when their scratch collection is removed', () => {
    const state = {
      tabs: [
        { uid: 'overview', collectionUid: COLLECTION_UID, type: 'workspaceOverview' },
        { uid: 'environments', collectionUid: COLLECTION_UID, type: 'workspaceEnvironments' }
      ],
      activeTabUid: 'overview',
      recentlyClosedTabs: []
    };

    const next = reducer(state, closeTabs({
      tabUids: ['overview', 'environments'],
      recordRecentlyClosed: false,
      force: true
    }));

    expect(next.tabs).toHaveLength(0);
    expect(next.activeTabUid).toBeNull();
    expect(next.recentlyClosedTabs).toHaveLength(0);
  });
});

describe('tab snapshot restore', () => {
  it('preserves an open transient tab that is intentionally absent from the snapshot', () => {
    const existingState = {
      tabs: [{
        uid: 'duplicate-request',
        collectionUid: COLLECTION_UID,
        type: 'http-request',
        pathname: '/tmp/transient/duplicate.yml',
        isTransient: true
      }],
      activeTabUid: 'duplicate-request',
      recentlyClosedTabs: []
    };

    const state = reducer(existingState, restoreTabs({
      collection: makeCollection(),
      tabs: [{
        type: 'http-request',
        accessor: 'pathname',
        pathname: '/workspace/collections/demo/saved.yml',
        permanent: true
      }],
      activeTab: { accessor: 'pathname', value: '/workspace/collections/demo/saved.yml' }
    }));

    expect(state.tabs.map((tab) => tab.uid)).toEqual([
      'duplicate-request',
      '/workspace/collections/demo/saved.yml'
    ]);
    expect(state.activeTabUid).toBe('duplicate-request');
  });

  it('merges tabs opened after snapshot hydration started', () => {
    let state = reducer(undefined, addTab({
      uid: 'old-request',
      collectionUid: COLLECTION_UID,
      type: 'http-request',
      pathname: '/workspace/collections/demo/old.yml',
      preview: false
    }));

    state = reducer(state, startTabHydration({
      collectionUid: COLLECTION_UID,
      token: 'hydration-1'
    }));
    state = reducer(state, addTab({
      uid: 'new-request',
      collectionUid: COLLECTION_UID,
      type: 'http-request',
      pathname: '/workspace/collections/demo/new.yml',
      preview: false
    }));

    state = reducer(state, restoreTabs({
      collection: makeCollection(),
      tabs: [{
        type: 'http-request',
        accessor: 'pathname',
        pathname: '/workspace/collections/demo/saved.yml',
        permanent: true
      }],
      activeTab: { accessor: 'pathname', value: '/workspace/collections/demo/saved.yml' },
      hydrationToken: 'hydration-1'
    }));

    expect(state.tabs.map((tab) => tab.uid)).toEqual([
      'new-request',
      '/workspace/collections/demo/saved.yml'
    ]);
    expect(state.activeTabUid).toBe('new-request');
    expect(state.hydrationSessions[COLLECTION_UID]).toBeUndefined();
  });

  it('keeps a close tombstone so hydration cannot resurrect a tab closed while loading', () => {
    const savedRequestUid = '/workspace/collections/demo/saved.yml';
    let state = reducer(undefined, addTab({
      uid: savedRequestUid,
      collectionUid: COLLECTION_UID,
      type: 'http-request',
      pathname: '/workspace/collections/demo/saved.yml',
      preview: false
    }));
    state = reducer(state, startTabHydration({ collectionUid: COLLECTION_UID, token: 'hydration-close' }));
    state = reducer(state, closeTabs({ tabUids: [savedRequestUid] }));
    const closeRevision = state.tabRevisions[`${COLLECTION_UID}::${savedRequestUid}`];

    state = reducer(state, restoreTabs({
      collection: makeCollection(),
      tabs: [{
        type: 'http-request',
        accessor: 'pathname',
        pathname: '/workspace/collections/demo/saved.yml',
        permanent: true
      }],
      activeTab: { accessor: 'pathname', value: savedRequestUid },
      hydrationToken: 'hydration-close'
    }));

    expect(state.tabs.some((tab) => tab.uid === savedRequestUid)).toBe(false);
    expect(state.tabRevisions[`${COLLECTION_UID}::${savedRequestUid}`]).toBe(closeRevision);
  });

  it('preserves a focus change made while snapshot hydration is pending', () => {
    const requestAUid = '/workspace/collections/demo/a.yml';
    const requestBUid = '/workspace/collections/demo/b.yml';
    let state = reducer(undefined, addTab({
      uid: requestAUid,
      collectionUid: COLLECTION_UID,
      type: 'http-request',
      pathname: '/workspace/collections/demo/a.yml',
      preview: false
    }));
    state = reducer(state, addTab({
      uid: requestBUid,
      collectionUid: COLLECTION_UID,
      type: 'http-request',
      pathname: '/workspace/collections/demo/b.yml',
      preview: false
    }));
    state = reducer(state, focusTab({ uid: requestAUid }));
    state = reducer(state, startTabHydration({ collectionUid: COLLECTION_UID, token: 'hydration-focus' }));
    state = reducer(state, focusTab({ uid: requestBUid }));

    state = reducer(state, restoreTabs({
      collection: makeCollection(),
      tabs: [
        { type: 'http-request', accessor: 'pathname', pathname: requestAUid, permanent: true },
        { type: 'http-request', accessor: 'pathname', pathname: requestBUid, permanent: true }
      ],
      activeTab: { accessor: 'pathname', value: requestAUid },
      hydrationToken: 'hydration-focus'
    }));

    expect(state.activeTabUid).toBe(requestBUid);
  });

  it('preserves a tab made permanent while snapshot hydration is pending', () => {
    const requestUid = '/workspace/collections/demo/preview.yml';
    let state = reducer(undefined, addTab({
      uid: requestUid,
      collectionUid: COLLECTION_UID,
      type: 'http-request',
      pathname: requestUid,
      preview: true
    }));
    state = reducer(state, startTabHydration({ collectionUid: COLLECTION_UID, token: 'hydration-permanent' }));
    const hydrationRevision = state.hydrationSessions[COLLECTION_UID].revision;

    state = reducer(state, makeTabPermanent({ uid: requestUid }));
    expect(state.tabRevisions[`${COLLECTION_UID}::${requestUid}`]).toBeGreaterThan(hydrationRevision);

    state = reducer(state, restoreTabs({
      collection: makeCollection(),
      tabs: [{ type: 'http-request', accessor: 'pathname', pathname: requestUid, permanent: false }],
      activeTab: { accessor: 'pathname', value: requestUid },
      hydrationToken: 'hydration-permanent'
    }));

    expect(state.tabs).toHaveLength(1);
    expect(state.tabs[0].preview).toBe(false);
  });

  it('preserves user tab order while snapshot hydration is pending', () => {
    const requestUids = ['a', 'b', 'c'].map((name) => `/workspace/collections/demo/${name}.yml`);
    let state = requestUids.reduce((currentState, uid) => reducer(currentState, addTab({
      uid,
      collectionUid: COLLECTION_UID,
      type: 'http-request',
      pathname: uid,
      preview: false,
      replacePreview: false
    })), undefined);
    state = reducer(state, startTabHydration({ collectionUid: COLLECTION_UID, token: 'hydration-reorder' }));
    const hydrationRevision = state.hydrationSessions[COLLECTION_UID].revision;

    state = reducer(state, reorderTabs({ sourceUid: requestUids[0], targetUid: requestUids[2] }));
    expect(state.tabs.map((tab) => tab.uid)).toEqual([requestUids[1], requestUids[2], requestUids[0]]);
    state.tabs.forEach((tab) => {
      expect(state.tabRevisions[`${COLLECTION_UID}::${tab.uid}`]).toBeGreaterThan(hydrationRevision);
    });

    state = reducer(state, restoreTabs({
      collection: makeCollection(),
      tabs: requestUids.map((pathname) => ({
        type: 'http-request',
        accessor: 'pathname',
        pathname,
        permanent: true
      })),
      activeTab: { accessor: 'pathname', value: requestUids[0] },
      hydrationToken: 'hydration-reorder'
    }));

    expect(state.tabs.map((tab) => tab.uid)).toEqual([requestUids[1], requestUids[2], requestUids[0]]);
  });

  it('does not record hydration commits as user tab mutations', () => {
    const requestUid = '/workspace/collections/demo/hydrated.yml';
    let state = reducer(undefined, startTabHydration({
      collectionUid: COLLECTION_UID,
      token: 'hydration-commit'
    }));
    const hydrationRevision = state.revision;

    state = reducer(state, restoreTabs({
      collection: makeCollection(),
      tabs: [{ type: 'http-request', accessor: 'pathname', pathname: requestUid, permanent: true }],
      activeTab: { accessor: 'pathname', value: requestUid },
      hydrationToken: 'hydration-commit'
    }));

    expect(state.revision).toBe(hydrationRevision);
    expect(state.tabRevisions[`${COLLECTION_UID}::${requestUid}`]).toBeUndefined();
  });

  it('ignores a restore whose hydration token was superseded', () => {
    let state = reducer(undefined, addTab({
      uid: 'current-request',
      collectionUid: COLLECTION_UID,
      type: 'http-request',
      pathname: '/workspace/collections/demo/current.yml',
      preview: false
    }));
    state = reducer(state, startTabHydration({ collectionUid: COLLECTION_UID, token: 'old' }));
    state = reducer(state, startTabHydration({ collectionUid: COLLECTION_UID, token: 'current' }));

    const next = reducer(state, restoreTabs({
      collection: makeCollection(),
      tabs: [],
      activeTab: null,
      hydrationToken: 'old'
    }));

    expect(next.tabs.map((tab) => tab.uid)).toEqual(['current-request']);
    expect(next.hydrationSessions[COLLECTION_UID].token).toBe('current');
  });
});
