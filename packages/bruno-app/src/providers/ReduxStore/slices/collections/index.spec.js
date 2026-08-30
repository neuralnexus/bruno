import { collectionsSlice } from './index';
import { getTreePathFromCollectionToItem } from 'utils/collections';
import os from 'node:os';
import nodePath from 'node:path';

const {
  setRequestVars,
  setFolderVars,
  setCollectionVars,
  updateFile,
  wsResponseReceived,
  restoreDuplicatedRequest,
  collectionAddFileEvent,
  collectionLoadedFromTree
} = collectionsSlice.actions;
const reducer = collectionsSlice.reducer;

const makeStateWith = (item) => ({
  collections: [
    {
      uid: 'col1',
      items: [item]
    }
  ]
});

const inputVars = [
  { uid: 'v1', name: 'numeric', value: 42, enabled: true, dataType: 'number' },
  { uid: 'v2', name: 'explicit_string', value: 'hi', enabled: true, dataType: 'string' },
  { uid: 'v3', name: 'plain', value: 'hello', enabled: true }
];

const assertGuardedVars = (vars) => {
  expect(vars).toHaveLength(3);
  expect(vars[0]).toMatchObject({ name: 'numeric', value: 42, dataType: 'number' });
  expect(vars[1]).toMatchObject({ name: 'explicit_string', value: 'hi' });
  expect(vars[1].dataType).toBeUndefined();
  expect(vars[2]).toMatchObject({ name: 'plain', value: 'hello' });
  expect(vars[2].dataType).toBeUndefined();
};

describe('setRequestVars — strips dataType: \'string\' (implicit default)', () => {
  it('drops a stray string-dataType on request vars and preserves typed datatypes', () => {
    const item = {
      uid: 'item1',
      type: 'http-request',
      request: { vars: { req: [], res: [] } }
    };

    const next = reducer(
      makeStateWith(item),
      setRequestVars({ collectionUid: 'col1', itemUid: 'item1', vars: inputVars, type: 'request' })
    );

    assertGuardedVars(next.collections[0].items[0].draft.request.vars.req);
  });
});

describe('setFolderVars — strips dataType: \'string\' (implicit default)', () => {
  it('drops a stray string-dataType on folder vars and preserves typed datatypes', () => {
    const folder = {
      uid: 'folder1',
      type: 'folder',
      root: { request: { vars: { req: [], res: [] } } }
    };

    const next = reducer(
      makeStateWith(folder),
      setFolderVars({ collectionUid: 'col1', folderUid: 'folder1', vars: inputVars, type: 'request' })
    );

    assertGuardedVars(next.collections[0].items[0].draft.request.vars.req);
  });
});

describe('setCollectionVars — strips dataType: \'string\' (implicit default)', () => {
  it('drops a stray string-dataType on collection vars and preserves typed datatypes', () => {
    const state = {
      collections: [
        {
          uid: 'col1',
          items: [],
          root: { request: { vars: { req: [], res: [] } } }
        }
      ]
    };

    const next = reducer(
      state,
      setCollectionVars({ collectionUid: 'col1', vars: inputVars, type: 'request' })
    );

    assertGuardedVars(next.collections[0].draft.root.request.vars.req);
  });
});

describe('updateFile — does not steal selection on non-selection edits', () => {
  it('editing the description of a non-selected file leaves the selected file selected', () => {
    const item = {
      uid: 'item1',
      type: 'http-request',
      request: {
        body: {
          file: [
            { uid: 'f1', filePath: '/tmp/readme.pdf', contentType: 'application/pdf', selected: true, description: '' },
            { uid: 'f2', filePath: '/tmp/plain.bin', contentType: 'application/octet-stream', selected: false, description: '' }
          ]
        }
      }
    };

    const next = reducer(
      makeStateWith(item),
      updateFile({
        collectionUid: 'col1',
        itemUid: 'item1',
        param: {
          uid: 'f2',
          filePath: '/tmp/plain.bin',
          contentType: 'application/octet-stream',
          description: 'a plain file',
          selected: false
        }
      })
    );

    const files = next.collections[0].items[0].draft.request.body.file;
    const f1 = files.find((p) => p.uid === 'f1');
    const f2 = files.find((p) => p.uid === 'f2');

    expect(f1.selected).toBe(true);
    expect(f2.selected).toBe(false);
    expect(f2.description).toBe('a plain file');
  });
});

describe('wsResponseReceived — disconnecting', () => {
  it('sets response status to DISCONNECTING', () => {
    const item = {
      uid: 'item1',
      type: 'ws-request',
      request: { url: 'ws://localhost:9', body: { ws: [] } },
      response: {
        status: 'CONNECTED',
        statusText: 'CONNECTED',
        responses: []
      },
      requestSent: { timestamp: Date.now() }
    };

    const next = reducer(
      makeStateWith(item),
      wsResponseReceived({
        itemUid: 'item1',
        collectionUid: 'col1',
        eventType: 'disconnecting',
        eventData: {}
      })
    );

    expect(next.collections[0].items[0].response).toMatchObject({
      status: 'DISCONNECTING',
      statusText: 'DISCONNECTING'
    });
  });
});

describe('restoreDuplicatedRequest', () => {
  it('keeps transient storage separate while restoring its draft and logical folder', () => {
    const transientPath = nodePath.join(os.tmpdir(), 'transient', 'duplicate.yml');
    const state = {
      collections: [{
        uid: 'col1',
        items: [
          {
            uid: 'outer',
            type: 'folder',
            items: [{
              uid: 'inner',
              type: 'folder',
              items: [{ uid: 'source', type: 'http-request', request: {} }]
            }]
          },
          {
            uid: 'duplicate',
            type: 'http-request',
            name: 'Request copy',
            filename: 'duplicate.yml',
            pathname: transientPath,
            seq: 2,
            isTransient: true,
            rawIsTransientBootstrap: true,
            request: { url: '' }
          }
        ]
      }]
    };
    const action = restoreDuplicatedRequest({
      collectionUid: 'col1',
      itemPathname: transientPath,
      logicalParentUid: 'inner',
      logicalSourceItemUid: 'source',
      hasFileModeDraft: true,
      draftSnapshot: {
        uid: 'snapshot',
        type: 'http-request',
        name: 'Request copy',
        filename: 'source.yml',
        pathname: '/collection/source.yml',
        seq: 1,
        request: { url: 'https://example.com/draft' },
        examples: [{ uid: 'example', itemUid: 'snapshot' }],
        raw: '# exact draft\n',
        rawStructuredContentFingerprint: 'source-content-fingerprint',
        _duplicateRawMetadataDetached: true,
        rawIsTransientBootstrap: true
      }
    });

    const next = reducer(state, action);
    const collection = next.collections[0];
    const duplicate = collection.items[1];

    expect(collection.items).toHaveLength(2);
    expect(duplicate).toMatchObject({
      pathname: transientPath,
      isTransient: true,
      isTransientDuplicate: true,
      logicalParentUid: 'inner',
      logicalSourceItemUid: 'source',
      hasFileModeDraft: true,
      request: { url: 'https://example.com/draft' },
      raw: '# exact draft\n',
      rawStructuredContentFingerprint: 'source-content-fingerprint',
      _duplicateRawMetadataDetached: true,
      examples: [{ uid: 'example', itemUid: 'duplicate' }],
      draft: {
        uid: 'duplicate',
        filename: 'duplicate.yml',
        pathname: transientPath,
        isTransient: true,
        request: { url: 'https://example.com/draft' },
        examples: [{ uid: 'example', itemUid: 'duplicate' }],
        raw: '# exact draft\n',
        _duplicateRawMetadataDetached: true
      }
    });
    expect(getTreePathFromCollectionToItem(collection, duplicate).map((item) => item.uid)).toEqual([
      'outer',
      'inner',
      'duplicate'
    ]);
    expect(duplicate.rawIsTransientBootstrap).toBeUndefined();
    expect(duplicate.draft.rawIsTransientBootstrap).toBeUndefined();

    const repeated = reducer(next, action);
    expect(repeated.collections[0].items.filter((item) => item.uid === 'duplicate')).toHaveLength(1);
  });

  it('marks stale raw for materialization when the copied draft has structured edits', () => {
    const transientPath = nodePath.join(os.tmpdir(), 'transient', 'duplicate.yml');
    const state = {
      collections: [{
        uid: 'col1',
        items: [{
          uid: 'duplicate',
          type: 'http-request',
          name: 'Temporary request',
          filename: 'duplicate.yml',
          pathname: transientPath,
          seq: 1,
          isTransient: true,
          request: { url: 'https://example.invalid' }
        }]
      }]
    };

    const next = reducer(state, restoreDuplicatedRequest({
      collectionUid: 'col1',
      itemPathname: transientPath,
      logicalParentUid: null,
      logicalSourceItemUid: 'source',
      hasFileModeDraft: false,
      draftSnapshot: {
        uid: 'snapshot',
        type: 'http-request',
        name: 'Request copy',
        seq: 1,
        request: { url: 'https://example.com/structured-edit' },
        examples: [],
        raw: 'url: https://example.com/stale\n'
      }
    }));

    const duplicate = next.collections[0].items[0];
    expect(duplicate.rawIsTransientBootstrap).toBe(true);
    expect(duplicate.draft.rawIsTransientBootstrap).toBe(true);
  });
});

describe('transient tree hydration', () => {
  it('adds temp files directly at the collection root and preserves them across tree pushes', () => {
    const transientDirectory = nodePath.join(os.tmpdir(), 'transient');
    const transientPath = nodePath.join(transientDirectory, 'duplicate.yml');
    const state = {
      collections: [{
        uid: 'col1',
        pathname: '/collection',
        items: [{ uid: 'saved', type: 'http-request', pathname: '/collection/saved.yml', request: {} }]
      }],
      tempDirectories: { col1: transientDirectory }
    };

    const withTransient = reducer(state, collectionAddFileEvent({
      file: {
        meta: { collectionUid: 'col1', pathname: transientPath, name: 'duplicate.yml' },
        data: {
          uid: 'duplicate',
          type: 'http-request',
          name: 'Temporary request',
          seq: 1,
          tags: [],
          request: {},
          settings: {},
          examples: [],
          raw: ''
        }
      }
    }));

    expect(withTransient.collections[0].items.map((item) => item.uid)).toEqual(['saved', 'duplicate']);
    expect(withTransient.collections[0].items[1]).toMatchObject({
      pathname: transientPath,
      isTransient: true
    });

    const afterTreePush = reducer(withTransient, collectionLoadedFromTree({
      collectionUid: 'col1',
      tree: {
        items: [{ uid: 'saved', type: 'http-request', pathname: '/collection/saved.yml', request: {} }],
        environments: []
      }
    }));

    expect(afterTreePush.collections[0].items.map((item) => item.uid)).toEqual(['saved', 'duplicate']);
  });

  it('does not classify a watcher item from a prefix-sibling directory as transient', () => {
    const transientDirectory = nodePath.join(os.tmpdir(), 'bruno-transient');
    const transientPath = nodePath.join(transientDirectory, 'request.yml');
    const siblingPath = nodePath.join(`${transientDirectory}-copy`, 'request.yml');
    const state = {
      collections: [{ uid: 'col1', pathname: '/collection', items: [] }],
      tempDirectories: { col1: transientDirectory }
    };

    const next = reducer(state, collectionLoadedFromTree({
      collectionUid: 'col1',
      tree: {
        items: [
          { uid: 'transient', type: 'http-request', pathname: transientPath, request: {} },
          { uid: 'sibling', type: 'http-request', pathname: siblingPath, request: {} }
        ],
        environments: []
      }
    }));

    expect(next.collections[0].items.find((item) => item.uid === 'transient').isTransient).toBe(true);
    expect(next.collections[0].items.find((item) => item.uid === 'sibling').isTransient).toBeUndefined();
  });
});
