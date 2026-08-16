jest.mock('nanoid', () => {
  let counter = 0;
  return { customAlphabet: () => () => `test-uid-${counter += 1}` };
});

const { describe, it, expect } = require('@jest/globals');
import {
  mergeHeaders,
  transformRequestToSaveToFilesystem,
  getCollectionItemCounts,
  refreshUidsInItem,
  hasRequestChanges,
  hasStructuredRequestChanges,
  findParentItemInCollection
} from './index';

describe('mergeHeaders', () => {
  it('should include headers from collection, folder and request (with correct precedence)', () => {
    const collection = {
      root: {
        request: {
          headers: [
            { name: 'X-Collection', value: 'c', enabled: true }
          ]
        }
      }
    };

    const folder = {
      type: 'folder',
      root: {
        request: {
          headers: [
            { name: 'X-Folder', value: 'f', enabled: true }
          ]
        }
      }
    };

    const request = {
      headers: [
        { name: 'X-Request', value: 'r', enabled: true }
      ]
    };

    const headers = mergeHeaders(collection, request, [folder]);
    const names = headers.map((h) => h.name);
    expect(names).toEqual(expect.arrayContaining(['X-Collection', 'X-Folder', 'X-Request']));
  });
});

describe('transformRequestToSaveToFilesystem', () => {
  it('preserves header and param annotations', () => {
    const item = {
      uid: 'requestuid123456789012',
      type: 'http-request',
      name: 'Annotated Request',
      seq: 1,
      settings: {},
      tags: [],
      examples: [],
      request: {
        method: 'GET',
        url: 'https://example.com',
        params: [
          {
            uid: 'paramuid1234567890123',
            name: 'q',
            value: '1',
            description: '',
            annotations: [{ name: 'param-note', value: 'keep me' }],
            type: 'query',
            enabled: true
          }
        ],
        headers: [
          {
            uid: 'headeruid123456789012',
            name: 'X-Test',
            value: '1',
            description: '',
            annotations: [{ name: 'header-note', value: 'keep me' }],
            enabled: true
          }
        ],
        auth: { mode: 'none' },
        body: { mode: 'none' },
        script: { req: '', res: '' },
        vars: { req: [], res: [] },
        assertions: [],
        tests: '',
        docs: ''
      }
    };

    const transformed = transformRequestToSaveToFilesystem(item);

    expect(transformed.request.params[0].annotations).toEqual([{ name: 'param-note', value: 'keep me' }]);
    expect(transformed.request.headers[0].annotations).toEqual([{ name: 'header-note', value: 'keep me' }]);
  });
});

describe('refreshUidsInItem', () => {
  it('refreshes variables and example-owned identifiers', () => {
    const item = {
      uid: 'source',
      request: {
        headers: [],
        params: [],
        vars: {
          req: [{ uid: 'request-var' }],
          res: [{ uid: 'response-var' }]
        },
        body: { multipartForm: [], formUrlEncoded: [], file: [], ws: [] },
        assertions: []
      },
      examples: [{
        uid: 'example',
        itemUid: 'source',
        request: {
          headers: [{ uid: 'example-header' }],
          params: [],
          vars: { req: [], res: [] },
          body: { multipartForm: [], formUrlEncoded: [], file: [], ws: [] },
          assertions: []
        },
        response: { headers: [{ uid: 'response-header' }] }
      }]
    };

    const refreshed = refreshUidsInItem(item);

    expect(refreshed.uid).not.toBe('source');
    expect(refreshed.request.vars.req[0].uid).not.toBe('request-var');
    expect(refreshed.request.vars.res[0].uid).not.toBe('response-var');
    expect(refreshed.examples[0].uid).not.toBe('example');
    expect(refreshed.examples[0].itemUid).toBe(refreshed.uid);
    expect(refreshed.examples[0].request.headers[0].uid).not.toBe('example-header');
    expect(refreshed.examples[0].response.headers[0].uid).not.toBe('response-header');
  });
});

describe('hasRequestChanges', () => {
  it('keeps a duplicated transient request unsaved even before further edits', () => {
    expect(hasRequestChanges({ isTransientDuplicate: true, draft: null })).toBe(true);
  });
});

describe('hasStructuredRequestChanges', () => {
  const item = {
    uid: 'duplicate',
    type: 'http-request',
    name: 'Request copy',
    seq: 1,
    tags: [],
    settings: {},
    examples: [],
    request: {
      method: 'GET',
      url: 'https://example.com',
      params: [],
      headers: [],
      auth: { mode: 'none' },
      body: { mode: 'none' },
      script: {},
      vars: {},
      assertions: [],
      tests: '',
      docs: ''
    },
    raw: 'original raw',
    isTransientDuplicate: true
  };

  it('ignores raw-only draft changes and transient metadata', () => {
    const duplicate = {
      ...item,
      draft: { ...item, raw: 'edited raw' }
    };

    expect(hasStructuredRequestChanges(duplicate)).toBe(false);
  });

  it('detects semantic edits made after duplication', () => {
    const duplicate = {
      ...item,
      draft: { ...item, request: { ...item.request, url: 'https://example.com/edited' } }
    };

    expect(hasStructuredRequestChanges(duplicate)).toBe(true);
  });

  it('ignores rehydrated example and nested request uids', () => {
    const example = {
      uid: 'example-original',
      itemUid: item.uid,
      name: 'Example',
      request: { headers: [{ uid: 'header-original', name: 'x-test', value: '1', enabled: true }] },
      response: { headers: [{ uid: 'response-header-original', name: 'content-type', value: 'text/plain' }] }
    };
    const duplicate = {
      ...item,
      examples: [example],
      draft: {
        ...item,
        examples: [{
          ...example,
          uid: 'example-rehydrated',
          itemUid: 'rehydrated-item',
          request: { headers: [{ ...example.request.headers[0], uid: 'header-rehydrated' }] },
          response: { headers: [{ ...example.response.headers[0], uid: 'response-header-rehydrated' }] }
        }]
      }
    };

    expect(hasStructuredRequestChanges(duplicate)).toBe(false);
  });
});

describe('findParentItemInCollection', () => {
  it('uses the source request current parent instead of a stale logical folder uid', () => {
    const duplicate = {
      uid: 'duplicate',
      type: 'http-request',
      logicalParentUid: 'old-folder',
      logicalSourceItemUid: 'source'
    };
    const collection = {
      items: [
        { uid: 'old-folder', type: 'folder', items: [] },
        {
          uid: 'new-folder',
          type: 'folder',
          items: [{ uid: 'source', type: 'http-request' }]
        },
        duplicate
      ]
    };

    expect(findParentItemInCollection(collection, duplicate.uid)?.uid).toBe('new-folder');
  });

  it('treats a source moved to the collection root as root-level', () => {
    const duplicate = {
      uid: 'duplicate',
      type: 'http-request',
      logicalParentUid: 'old-folder',
      logicalSourceItemUid: 'source'
    };
    const collection = {
      items: [
        { uid: 'old-folder', type: 'folder', items: [] },
        { uid: 'source', type: 'http-request' },
        duplicate
      ]
    };

    expect(findParentItemInCollection(collection, duplicate.uid)).toBeNull();
  });
});

describe('getCollectionItemCounts', () => {
  it('counts folders and requests recursively at every depth', () => {
    const items = [
      {
        type: 'folder',
        name: 'Zoo',
        items: [
          { type: 'http-request', name: 'Lion', request: {} },
          { type: 'graphql-request', name: 'Bear', request: {} }
        ]
      },
      {
        type: 'folder',
        name: 'Aviary',
        items: [
          {
            type: 'folder',
            name: 'Nest',
            items: [{ type: 'http-request', name: 'Egg', request: {} }]
          }
        ]
      },
      { type: 'http-request', name: 'RootReq', request: {} }
    ];

    // Folders: Zoo, Aviary, Nest -> 3. Requests: Lion, Bear, Egg, RootReq -> 4.
    expect(getCollectionItemCounts(items)).toEqual({ folderCount: 3, requestCount: 4 });
  });

  it('counts every request transport type', () => {
    const items = [
      { type: 'http-request', request: {} },
      { type: 'graphql-request', request: {} },
      { type: 'grpc-request', request: {} },
      { type: 'ws-request', request: {} }
    ];

    expect(getCollectionItemCounts(items)).toEqual({ folderCount: 0, requestCount: 4 });
  });

  it('returns zero counts for empty or missing items', () => {
    expect(getCollectionItemCounts([])).toEqual({ folderCount: 0, requestCount: 0 });
    expect(getCollectionItemCounts(undefined)).toEqual({ folderCount: 0, requestCount: 0 });
  });
});
