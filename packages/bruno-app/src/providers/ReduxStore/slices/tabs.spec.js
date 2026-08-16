import reducer, { addTab, closeTabs, restoreTabs } from 'providers/ReduxStore/slices/tabs';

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
});
