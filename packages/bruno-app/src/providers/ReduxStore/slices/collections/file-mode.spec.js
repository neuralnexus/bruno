import reducer, {
  createCollection,
  toggleCollectionFileMode,
  updateFileContent,
  applyFileModeContent,
  collectionChangeFileEvent,
  collectionLoadedFromTree,
  saveRequest
} from 'providers/ReduxStore/slices/collections';

const COLLECTION_UID = 'col-1';
const ITEM_UID = 'req-1';

const makeRequest = (overrides = {}) => ({
  url: 'https://example.com/userinfo',
  method: 'GET',
  params: [],
  headers: [],
  auth: { mode: 'none' },
  body: { mode: 'none' },
  script: {},
  vars: {},
  assertions: [],
  tests: '',
  docs: '',
  ...overrides
});

const makeInitialState = ({ fileMode = false, item = {} } = {}) => ({
  collections: [
    {
      uid: COLLECTION_UID,
      pathname: '/coll',
      fileMode,
      items: [
        {
          uid: ITEM_UID,
          name: 'user_info',
          filename: 'user_info.bru',
          pathname: '/coll/user_info.bru',
          type: 'http-request',
          seq: 1,
          raw: 'meta {\n  name: user_info\n}',
          draft: null,
          request: makeRequest(),
          ...item
        }
      ]
    }
  ],
  collectionSortOrder: 'default',
  activeWorkspaceUid: null
});

describe('createCollection', () => {
  test('initializes fileMode to false', () => {
    const state = reducer(
      { collections: [] },
      createCollection({ uid: COLLECTION_UID, pathname: '/coll', items: [], brunoConfig: {} })
    );

    expect(state.collections).toHaveLength(1);
    expect(state.collections[0].fileMode).toBe(false);
  });
});

describe('toggleCollectionFileMode', () => {
  test('toggles fileMode on and off', () => {
    let state = makeInitialState();

    state = reducer(state, toggleCollectionFileMode({ collectionUid: COLLECTION_UID, fileMode: true }));
    expect(state.collections[0].fileMode).toBe(true);

    state = reducer(state, toggleCollectionFileMode({ collectionUid: COLLECTION_UID, fileMode: false }));
    expect(state.collections[0].fileMode).toBe(false);
  });

  test('applies an explicit desired mode idempotently', () => {
    let state = reducer(
      makeInitialState(),
      toggleCollectionFileMode({ collectionUid: COLLECTION_UID, fileMode: true })
    );
    state = reducer(state, toggleCollectionFileMode({ collectionUid: COLLECTION_UID, fileMode: true }));

    expect(state.collections[0].fileMode).toBe(true);
  });

  test('does nothing for an unknown collection', () => {
    const initialState = makeInitialState();
    const state = reducer(initialState, toggleCollectionFileMode({ collectionUid: 'unknown', fileMode: true }));

    expect(state.collections[0].fileMode).toBe(false);
  });
});

describe('updateFileContent', () => {
  test('creates a draft from the item and sets draft.raw', () => {
    const state = reducer(
      makeInitialState(),
      updateFileContent({
        collectionUid: COLLECTION_UID,
        itemUid: ITEM_UID,
        content: 'meta {\n  name: user_info_edited\n}'
      })
    );

    const item = state.collections[0].items[0];
    expect(item.draft).not.toBeNull();
    expect(item.draft.raw).toBe('meta {\n  name: user_info_edited\n}');
    // the draft preserves the structured request of the item
    expect(item.draft.request).toEqual(item.request);
    // the item itself is untouched
    expect(item.raw).toBe('meta {\n  name: user_info\n}');
  });

  test('updates raw on an existing draft without recreating it', () => {
    let state = reducer(
      makeInitialState(),
      updateFileContent({ collectionUid: COLLECTION_UID, itemUid: ITEM_UID, content: 'edit one' })
    );
    const firstDraft = state.collections[0].items[0].draft;

    state = reducer(
      state,
      updateFileContent({ collectionUid: COLLECTION_UID, itemUid: ITEM_UID, content: 'edit two' })
    );

    const item = state.collections[0].items[0];
    expect(item.draft.raw).toBe('edit two');
    expect(item.draft.request).toEqual(firstDraft.request);
  });

  test('marks bootstrap raw as user-authored after a File Mode edit', () => {
    const state = reducer(
      makeInitialState({ item: { rawIsTransientBootstrap: true } }),
      updateFileContent({ collectionUid: COLLECTION_UID, itemUid: ITEM_UID, content: 'edited raw' })
    );

    expect(state.collections[0].items[0].rawIsTransientBootstrap).toBe(true);
    expect(state.collections[0].items[0].draft.rawIsTransientBootstrap).toBeUndefined();
    expect(state.collections[0].items[0].draft._fileModeRawProvenance).toBe('user');
  });

  test('records which structured state produced materialized raw', () => {
    const state = reducer(
      makeInitialState({ item: { rawIsTransientBootstrap: true } }),
      updateFileContent({
        collectionUid: COLLECTION_UID,
        itemUid: ITEM_UID,
        content: 'materialized raw',
        structuredFingerprint: 'fingerprint-1'
      })
    );

    expect(state.collections[0].items[0].draft).toMatchObject({
      raw: 'materialized raw',
      rawStructuredFingerprint: 'fingerprint-1'
    });
  });

  test('clears detached duplicate metadata when raw content is replaced', () => {
    const state = reducer(
      makeInitialState({
        item: {
          _duplicateRawMetadataDetached: true,
          draft: {
            uid: ITEM_UID,
            type: 'http-request',
            name: 'user_info copy',
            seq: 2,
            pathname: '/coll/user_info.bru',
            request: makeRequest(),
            raw: 'source raw',
            _duplicateRawMetadataDetached: true
          }
        }
      }),
      updateFileContent({ collectionUid: COLLECTION_UID, itemUid: ITEM_UID, content: 'replacement raw' })
    );

    const item = state.collections[0].items[0];
    expect(item._duplicateRawMetadataDetached).toBeUndefined();
    expect(item.draft._duplicateRawMetadataDetached).toBeUndefined();
  });

  test('does nothing for an unknown item', () => {
    const state = reducer(
      makeInitialState(),
      updateFileContent({ collectionUid: COLLECTION_UID, itemUid: 'unknown', content: 'edited' })
    );

    expect(state.collections[0].items[0].draft).toBeNull();
  });
});

describe('applyFileModeContent', () => {
  it('updates structured draft state without discarding authoritative raw', () => {
    const state = makeInitialState({
      fileMode: true,
      item: {
        draft: {
          uid: ITEM_UID,
          type: 'http-request',
          name: 'Request',
          pathname: '/coll/request.bru',
          request: makeRequest(),
          raw: 'edited raw'
        }
      }
    });

    const next = reducer(state, applyFileModeContent({
      collectionUid: COLLECTION_UID,
      itemUid: ITEM_UID,
      parsedItem: { request: makeRequest({ url: 'https://example.com/from-raw' }) },
      structuredFingerprint: 'fingerprint'
    }));
    const item = next.collections[0].items[0];

    expect(item.draft.request.url).toBe('https://example.com/from-raw');
    expect(item.draft.raw).toBe('edited raw');
    expect(item.draft.rawStructuredFingerprint).toBe('fingerprint');
  });

  it('replaces omitted persisted fields instead of retaining stale values', () => {
    const state = makeInitialState({
      fileMode: true,
      item: {
        description: 'old description',
        settings: { timeout: 1000 },
        tags: ['old'],
        examples: [{ name: 'old' }],
        app: { enabled: true, code: 'old' },
        draft: {
          uid: ITEM_UID,
          type: 'http-request',
          name: 'Request',
          pathname: '/coll/request.bru',
          description: 'old description',
          settings: { timeout: 1000 },
          tags: ['old'],
          examples: [{ name: 'old' }],
          app: { enabled: true, code: 'old' },
          request: makeRequest(),
          raw: 'edited raw'
        }
      }
    });

    const next = reducer(state, applyFileModeContent({
      collectionUid: COLLECTION_UID,
      itemUid: ITEM_UID,
      parsedItem: {
        type: 'http-request',
        name: 'Request',
        seq: 1,
        request: makeRequest({ url: 'https://example.com/from-raw' })
      },
      structuredFingerprint: 'fingerprint'
    }));
    const draft = next.collections[0].items[0].draft;

    expect(draft).not.toHaveProperty('description');
    expect(draft).not.toHaveProperty('settings');
    expect(draft).not.toHaveProperty('tags');
    expect(draft).not.toHaveProperty('examples');
    expect(draft).not.toHaveProperty('app');
  });

  it('keeps duplicate display metadata when parsing metadata-detached source raw', () => {
    const state = makeInitialState({
      fileMode: true,
      item: {
        isTransient: true,
        isTransientDuplicate: true,
        _duplicateRawMetadataDetached: true,
        draft: {
          uid: ITEM_UID,
          type: 'http-request',
          name: 'user_info copy',
          seq: 4,
          pathname: '/coll/user_info.bru',
          request: makeRequest(),
          raw: 'source raw',
          _duplicateRawMetadataDetached: true
        }
      }
    });

    const next = reducer(state, applyFileModeContent({
      collectionUid: COLLECTION_UID,
      itemUid: ITEM_UID,
      parsedItem: {
        type: 'http-request',
        name: 'user_info',
        seq: 1,
        request: makeRequest({ url: 'https://example.com/from-raw' })
      },
      structuredFingerprint: 'source-fingerprint',
      structuredContentFingerprint: 'content-fingerprint'
    }));
    const draft = next.collections[0].items[0].draft;

    expect(draft).toMatchObject({
      name: 'user_info copy',
      seq: 4,
      raw: 'source raw',
      _duplicateRawMetadataDetached: true,
      request: { url: 'https://example.com/from-raw' }
    });
  });
});

describe('collectionChangeFileEvent — raw content', () => {
  const makeFileEvent = ({ raw, request = makeRequest(), seq = 1 } = {}) => ({
    file: {
      meta: {
        collectionUid: COLLECTION_UID,
        pathname: '/coll/user_info.bru',
        name: 'user_info.bru'
      },
      data: {
        uid: ITEM_UID,
        name: 'user_info',
        type: 'http-request',
        seq,
        raw,
        request
      }
    }
  });

  test('updates item.raw from the file event', () => {
    const newRaw = 'meta {\n  name: user_info_v2\n}';
    const state = reducer(
      makeInitialState(),
      collectionChangeFileEvent(
        makeFileEvent({ raw: newRaw, request: makeRequest({ url: 'https://example.com/v2' }) })
      )
    );

    const item = state.collections[0].items[0];
    expect(item.raw).toBe(newRaw);
    expect(item.request.url).toBe('https://example.com/v2');
  });

  test('updates item.raw on a seq-only change', () => {
    const newRaw = 'meta {\n  name: user_info\n  seq: 2\n}';
    const state = reducer(
      makeInitialState(),
      collectionChangeFileEvent(makeFileEvent({ raw: newRaw, seq: 2 }))
    );

    const item = state.collections[0].items[0];
    expect(item.seq).toBe(2);
    expect(item.raw).toBe(newRaw);
  });

  test('patches only sequence metadata while preserving an authoritative raw draft', () => {
    let state = reducer(
      makeInitialState({ fileMode: true }),
      updateFileContent({
        collectionUid: COLLECTION_UID,
        itemUid: ITEM_UID,
        content: 'authored raw with comments',
        structuredFingerprint: 'raw-baseline'
      })
    );
    state = reducer(
      state,
      collectionChangeFileEvent(makeFileEvent({
        raw: 'disk raw with seq 2',
        seq: 2,
        request: makeRequest()
      }))
    );

    const item = state.collections[0].items[0];
    expect(item.seq).toBe(2);
    expect(item.raw).toBe('disk raw with seq 2');
    expect(item.draft.seq).toBe(2);
    expect(item.draft.raw).toBe('authored raw with comments');
    expect(item.draft.request.url).toBe('https://example.com/userinfo');
    expect(item.draft._fileModeRawProvenance).toBe('user');
  });

  test('preserves an authoritative standalone app raw draft on a sequence-only update', () => {
    let state = reducer(
      makeInitialState({
        fileMode: true,
        item: { type: 'app', request: undefined, app: { code: '<h1>app</h1>' } }
      }),
      updateFileContent({
        collectionUid: COLLECTION_UID,
        itemUid: ITEM_UID,
        content: 'authored app raw',
        structuredFingerprint: 'app-baseline'
      })
    );

    state = reducer(state, collectionChangeFileEvent({
      file: {
        meta: {
          collectionUid: COLLECTION_UID,
          pathname: '/coll/user_info.bru',
          name: 'user_info.bru'
        },
        data: {
          uid: ITEM_UID,
          name: 'user_info',
          type: 'app',
          seq: 2,
          raw: 'disk app raw with seq 2',
          app: { code: '<h1>app</h1>' }
        }
      }
    }));

    const item = state.collections[0].items[0];
    expect(item.seq).toBe(2);
    expect(item.draft.seq).toBe(2);
    expect(item.draft.raw).toBe('authored app raw');
    expect(item.draft.app.code).toBe('<h1>app</h1>');
  });

  test('clears the draft when draft.raw matches the file content (file-mode save round-trip)', () => {
    let state = makeInitialState({ fileMode: true });
    const editedRaw = 'meta {\n  name: user_info\n}\n\nget {\n  url: https://example.com/edited\n}';

    state = reducer(
      state,
      updateFileContent({ collectionUid: COLLECTION_UID, itemUid: ITEM_UID, content: editedRaw })
    );
    expect(state.collections[0].items[0].draft).not.toBeNull();

    // the file watcher reports the saved file back with the same raw content
    state = reducer(
      state,
      collectionChangeFileEvent(
        makeFileEvent({ raw: editedRaw, request: makeRequest({ url: 'https://example.com/edited' }) })
      )
    );

    const item = state.collections[0].items[0];
    expect(item.draft).toBeNull();
    expect(item.raw).toBe(editedRaw);
  });

  test('preserves a draft whose raw content differs from the file content', () => {
    let state = makeInitialState({ fileMode: true });

    state = reducer(
      state,
      updateFileContent({ collectionUid: COLLECTION_UID, itemUid: ITEM_UID, content: 'unsaved edit' })
    );

    // a change arrives from disk that matches neither the draft structure nor its raw content
    state = reducer(
      state,
      collectionChangeFileEvent(
        makeFileEvent({
          raw: 'meta {\n  name: user_info_v3\n}',
          request: makeRequest({ url: 'https://example.com/v3' })
        })
      )
    );

    const item = state.collections[0].items[0];
    expect(item.raw).toBe('meta {\n  name: user_info_v3\n}');
    expect(item.draft).not.toBeNull();
    expect(item.draft.raw).toBe('unsaved edit');
  });

  test('does not clear a genuine draft when raw is undefined on both the draft and the file event', () => {
    // Simulate a structured-edit draft on an item that has no raw content,
    // and a file change whose data also carries no raw. The undefined === undefined
    // match must not wipe the user's unsaved edits.
    let state = makeInitialState({ item: { raw: undefined } });

    state.collections[0].items[0].draft = {
      uid: ITEM_UID,
      name: 'user_info',
      type: 'http-request',
      seq: 1,
      request: makeRequest({ url: 'https://example.com/locally-edited' })
    };

    state = reducer(
      state,
      collectionChangeFileEvent({
        file: {
          meta: {
            collectionUid: COLLECTION_UID,
            pathname: '/coll/user_info.bru',
            name: 'user_info.bru'
          },
          data: {
            uid: ITEM_UID,
            name: 'user_info',
            type: 'http-request',
            seq: 1,
            request: makeRequest({ url: 'https://example.com/disk-change' })
          }
        }
      })
    );

    const item = state.collections[0].items[0];
    expect(item.draft).not.toBeNull();
    expect(item.draft.request.url).toBe('https://example.com/locally-edited');
  });

  test('removes persisted fields omitted by a full watcher replacement', () => {
    const state = reducer(
      makeInitialState({
        item: {
          description: 'old description',
          settings: { timeout: 1000 },
          tags: ['old'],
          examples: [{ name: 'old' }],
          app: { enabled: true, code: 'old' }
        }
      }),
      collectionChangeFileEvent(makeFileEvent({
        raw: 'replacement raw',
        request: makeRequest({ url: 'https://example.com/replacement' })
      }))
    );
    const item = state.collections[0].items[0];

    expect(item).not.toHaveProperty('description');
    expect(item).not.toHaveProperty('settings');
    expect(item).not.toHaveProperty('tags');
    expect(item).not.toHaveProperty('examples');
    expect(item).not.toHaveProperty('app');
  });
});

describe('collectionLoadedFromTree raw fidelity', () => {
  it('preserves authored raw on a sequence-only tree update', () => {
    let state = reducer(
      makeInitialState(),
      updateFileContent({
        collectionUid: COLLECTION_UID,
        itemUid: ITEM_UID,
        content: 'authored raw',
        structuredFingerprint: 'baseline'
      })
    );
    const diskItem = {
      ...state.collections[0].items[0],
      draft: undefined,
      seq: 2,
      raw: 'disk seq 2'
    };

    state = reducer(state, collectionLoadedFromTree({
      collectionUid: COLLECTION_UID,
      tree: { items: [diskItem] }
    }));

    const item = state.collections[0].items[0];
    expect(item.seq).toBe(2);
    expect(item.raw).toBe('disk seq 2');
    expect(item.draft.raw).toBe('authored raw');
    expect(item.draft.seq).toBe(2);
  });
});

describe('saveRequest replacement semantics', () => {
  it('clears persisted fields omitted from the saved draft', () => {
    const state = makeInitialState({
      item: {
        description: 'old description',
        settings: { timeout: 1000 },
        tags: ['old'],
        examples: [{ name: 'old' }],
        app: { enabled: true, code: 'old' },
        draft: {
          uid: ITEM_UID,
          type: 'http-request',
          name: 'user_info',
          seq: 1,
          request: makeRequest({ url: 'https://example.com/saved' })
        }
      }
    });

    const next = reducer(state, saveRequest({ collectionUid: COLLECTION_UID, itemUid: ITEM_UID }));
    const item = next.collections[0].items[0];

    expect(item.request.url).toBe('https://example.com/saved');
    expect(item).not.toHaveProperty('description');
    expect(item).not.toHaveProperty('settings');
    expect(item).not.toHaveProperty('tags');
    expect(item).not.toHaveProperty('examples');
    expect(item).not.toHaveProperty('app');
    expect(item.draft).toBeNull();
  });

  it('clears detached duplicate metadata after a successful structured save', () => {
    const state = makeInitialState({
      item: {
        _duplicateRawMetadataDetached: true,
        draft: {
          uid: ITEM_UID,
          type: 'http-request',
          name: 'user_info copy',
          seq: 2,
          request: makeRequest(),
          _duplicateRawMetadataDetached: true
        }
      }
    });

    const next = reducer(state, saveRequest({ collectionUid: COLLECTION_UID, itemUid: ITEM_UID }));

    expect(next.collections[0].items[0]._duplicateRawMetadataDetached).toBeUndefined();
  });
});

describe('collectionChangeFileEvent — failed parse', () => {
  const makeFailedFileEvent = ({ raw = 'meta {\n  name: user_info', message = 'unexpected token' } = {}) => ({
    file: {
      meta: {
        collectionUid: COLLECTION_UID,
        pathname: '/coll/user_info.bru',
        name: 'user_info.bru'
      },
      data: {
        uid: ITEM_UID,
        name: 'user_info',
        type: 'http-request',
        raw
      },
      partial: true,
      loading: false,
      size: 0,
      error: { message }
    }
  });

  const makeSuccessFileEvent = ({ raw, request = makeRequest(), seq = 1 } = {}) => ({
    file: {
      meta: {
        collectionUid: COLLECTION_UID,
        pathname: '/coll/user_info.bru',
        name: 'user_info.bru'
      },
      data: {
        uid: ITEM_UID,
        name: 'user_info',
        type: 'http-request',
        seq,
        raw,
        request
      },
      size: 0.001
    }
  });

  test('flags the item as not-loaded and keeps the raw content', () => {
    const state = reducer(makeInitialState(), collectionChangeFileEvent(makeFailedFileEvent()));

    const item = state.collections[0].items[0];
    expect(item.partial).toBe(true);
    expect(item.loading).toBe(false);
    expect(item.error).toEqual({ message: 'unexpected token' });
    expect(item.raw).toBe('meta {\n  name: user_info');
  });

  test('does not wipe a user draft on a failed parse', () => {
    let state = makeInitialState({ fileMode: true });
    state = reducer(
      state,
      updateFileContent({ collectionUid: COLLECTION_UID, itemUid: ITEM_UID, content: 'unsaved edit' })
    );

    state = reducer(state, collectionChangeFileEvent(makeFailedFileEvent()));

    const item = state.collections[0].items[0];
    expect(item.draft).not.toBeNull();
    expect(item.draft.raw).toBe('unsaved edit');
  });

  test('clears the not-loaded flags when a subsequent valid save arrives', () => {
    let state = reducer(makeInitialState(), collectionChangeFileEvent(makeFailedFileEvent()));
    expect(state.collections[0].items[0].partial).toBe(true);

    const fixedRaw = 'meta {\n  name: user_info\n}';
    state = reducer(
      state,
      collectionChangeFileEvent(makeSuccessFileEvent({ raw: fixedRaw, request: makeRequest({ url: 'https://example.com/fixed' }) }))
    );

    const item = state.collections[0].items[0];
    expect(item.partial).toBeFalsy();
    expect(item.error).toBeFalsy();
    expect(item.raw).toBe(fixedRaw);
    expect(item.request.url).toBe('https://example.com/fixed');
  });

  test('recovers an item that mounted with an empty request (corrupted from the start)', () => {
    const state0 = makeInitialState({ item: { request: {}, partial: true, error: { message: 'bad' }, loading: false } });

    const fixedRaw = 'meta {\n  name: user_info\n}\n\nget {\n  url: https://example.com/recovered\n}';
    const state = reducer(
      state0,
      collectionChangeFileEvent(
        makeSuccessFileEvent({ raw: fixedRaw, request: makeRequest({ url: 'https://example.com/recovered' }) })
      )
    );

    const item = state.collections[0].items[0];
    expect(item.partial).toBeFalsy();
    expect(item.error).toBeFalsy();
    expect(item.request.url).toBe('https://example.com/recovered');
    expect(item.raw).toBe(fixedRaw);
  });
});
