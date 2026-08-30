import { collectCollectionDrafts, isRequestOrAppItem } from './utils';

describe('collectCollectionDrafts', () => {
  it('requires resolution for an untouched transient request', () => {
    const request = {
      uid: 'transient-request',
      type: 'http-request',
      name: 'Untitled',
      isTransient: true,
      request: {},
      draft: null
    };

    expect(collectCollectionDrafts({
      uid: 'collection',
      items: [request],
      environments: []
    })).toEqual([{ ...request, collectionUid: 'collection' }]);
  });

  it('ignores an unchanged persisted request', () => {
    expect(collectCollectionDrafts({
      uid: 'collection',
      items: [{ uid: 'saved', type: 'http-request', request: {}, draft: null }],
      environments: []
    })).toEqual([]);
  });

  it('enumerates a standalone app draft', () => {
    const app = {
      uid: 'app-draft',
      type: 'app',
      name: 'Dashboard',
      app: { code: '<h1>saved</h1>' },
      draft: {
        uid: 'app-draft',
        type: 'app',
        name: 'Dashboard',
        app: { code: '<h1>edited</h1>' }
      }
    };

    expect(collectCollectionDrafts({
      uid: 'collection',
      items: [app],
      environments: []
    })).toEqual([{ ...app, collectionUid: 'collection' }]);
    expect(isRequestOrAppItem(app)).toBe(true);
  });
});
