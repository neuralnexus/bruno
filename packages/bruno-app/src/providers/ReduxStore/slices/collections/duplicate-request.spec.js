jest.mock('nanoid', () => {
  let counter = 0;
  return { customAlphabet: () => () => `${'a'.repeat(18)}${String(counter += 1).padStart(3, '0')}` };
});

import os from 'node:os';
import nodePath from 'node:path';
import { cloneItem, closeTabs, duplicateRequestAsTransient, saveMultipleRequests } from './actions';

const COLLECTION_UID = 'collection-uid';
const ITEM_UID = 'request-uid';
const TEMP_DIRECTORY = nodePath.join(os.tmpdir(), 'bruno-transient');
const SECRET = 'top-secret-request-value';

const makeSourceItem = (type) => {
  const request = {
    url: `https://example.com/${SECRET}`,
    headers: [{ uid: 'source-header', name: 'Authorization', value: SECRET, enabled: true }],
    auth: { mode: 'bearer', bearer: { token: SECRET } },
    vars: { req: [{ uid: 'source-var', name: 'secret', value: SECRET, enabled: true }], res: [] },
    script: { req: `console.log('${SECRET}')`, res: null },
    assertions: [],
    tests: null,
    docs: null
  };

  if (type === 'grpc-request') {
    Object.assign(request, {
      method: '/tenant.Service/Lookup',
      methodType: 'unary',
      protoPath: null,
      body: { mode: 'grpc', grpc: [{ name: 'message 1', content: `{ "secret": "${SECRET}" }` }] }
    });
  } else if (type === 'ws-request') {
    request.body = {
      mode: 'ws',
      ws: [{ uid: 'source-message', name: 'message 1', type: 'json', content: SECRET }]
    };
  } else {
    Object.assign(request, {
      method: type === 'graphql-request' ? 'POST' : 'GET',
      params: [],
      body: type === 'graphql-request'
        ? { mode: 'graphql', graphql: { query: SECRET, variables: '{}' } }
        : {
            mode: 'json',
            json: `{\n\t"secret": "${SECRET}"\n}`,
            text: null,
            xml: null,
            sparql: null,
            multipartForm: [],
            formUrlEncoded: [],
            file: []
          }
    });
  }

  return {
    uid: ITEM_UID,
    type,
    name: 'Source Request',
    filename: 'source.yml',
    pathname: '/collection/source.yml',
    seq: 1,
    tags: [],
    examples: [],
    raw: `# ${SECRET}`,
    request,
    settings: {}
  };
};

const makeState = (type) => ({
  collections: {
    collections: [{
      uid: COLLECTION_UID,
      format: 'yml',
      items: [makeSourceItem(type)]
    }],
    tempDirectories: { [COLLECTION_UID]: TEMP_DIRECTORY }
  },
  app: { taskQueue: [] }
});

const deepFreeze = (value) => {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  Object.values(value).forEach(deepFreeze);
  return value;
};

describe('duplicateRequestAsTransient', () => {
  beforeEach(() => {
    window.ipcRenderer = { invoke: jest.fn().mockResolvedValue(undefined) };
  });

  afterEach(() => {
    jest.useRealTimers();
    delete window.ipcRenderer;
  });

  it.each(['http-request', 'graphql-request', 'grpc-request', 'ws-request'])(
    'writes a secret-free bootstrap for %s',
    async (type) => {
      const state = deepFreeze(makeState(type));
      const sourceBefore = JSON.stringify(state.collections.collections[0].items[0]);
      const dispatch = jest.fn();

      await duplicateRequestAsTransient(ITEM_UID, COLLECTION_UID)(dispatch, () => state);

      const [channel, pathname, bootstrap] = window.ipcRenderer.invoke.mock.calls[0];
      expect(channel).toBe('renderer:new-request');
      expect(nodePath.basename(pathname)).toMatch(/^a{18}\d{3}\.yml$/);
      expect(bootstrap).toMatchObject({ type, name: 'Temporary request' });
      expect(JSON.stringify(bootstrap)).not.toContain(SECRET);
      const queuedAction = dispatch.mock.calls[0][0];
      expect(queuedAction).toMatchObject({
        type: 'app/insertTaskIntoQueue',
        payload: {
          itemPathname: pathname,
          preview: false,
          replacePreview: false,
          duplicateRequest: {
            sourceTabUid: ITEM_UID,
            logicalParentUid: null,
            logicalSourceItemUid: ITEM_UID,
            hasFileModeDraft: true
          }
        }
      });
      const snapshot = queuedAction.payload.duplicateRequest.draftSnapshot;
      expect(JSON.stringify(snapshot)).toContain(SECRET);
      expect(snapshot.request.url).toBe(state.collections.collections[0].items[0].request.url);
      expect(snapshot.request.headers[0]).toMatchObject({ name: 'Authorization', value: SECRET, enabled: true });
      if (type === 'graphql-request') {
        expect(snapshot.request.body.graphql).toEqual({ query: SECRET, variables: '{}' });
      } else if (type === 'grpc-request') {
        expect(snapshot.request).toMatchObject({
          method: '/tenant.Service/Lookup',
          methodType: 'unary',
          body: { grpc: [{ name: 'message 1', content: `{ "secret": "${SECRET}" }` }] }
        });
      } else if (type === 'ws-request') {
        expect(snapshot.request.body.ws[0]).toMatchObject({ name: 'message 1', type: 'json', content: SECRET });
      }
      expect(JSON.stringify(state.collections.collections[0].items[0])).toBe(sourceBefore);
      if (type === 'http-request') {
        expect(queuedAction.payload.duplicateRequest.draftSnapshot.request.body.json).toContain('\t');
      }
    }
  );

  it('removes the queued task and backing file when creation fails', async () => {
    const state = makeState('http-request');
    const dispatch = jest.fn();
    const creationError = new Error('disk full');
    window.ipcRenderer.invoke.mockImplementation((channel) => {
      if (channel === 'renderer:new-request') return Promise.reject(creationError);
      return Promise.resolve({ deleted: [] });
    });

    await expect(
      duplicateRequestAsTransient(ITEM_UID, COLLECTION_UID)(dispatch, () => state)
    ).rejects.toThrow('disk full');

    const queuedTask = dispatch.mock.calls[0][0].payload;
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: 'app/removeTaskFromQueue',
      payload: { taskUid: queuedTask.uid }
    }));
    expect(window.ipcRenderer.invoke).toHaveBeenLastCalledWith(
      'renderer:delete-transient-requests',
      [queuedTask.itemPathname],
      TEMP_DIRECTORY
    );
    expect(dispatch.mock.calls.some(([action]) => action.type === 'tabs/makeTabPermanent')).toBe(false);
  });

  it('rolls back the queued task and backing file when the watcher never acknowledges it', async () => {
    jest.useFakeTimers();
    const state = makeState('http-request');
    const dispatch = jest.fn((action) => {
      if (action.type === 'app/insertTaskIntoQueue') state.app.taskQueue.push(action.payload);
      if (action.type === 'app/removeTaskFromQueue') {
        state.app.taskQueue = state.app.taskQueue.filter((task) => task.uid !== action.payload.taskUid);
      }
      return action;
    });
    window.ipcRenderer.invoke.mockImplementation((channel) => {
      if (channel === 'renderer:delete-transient-requests') return Promise.resolve({ deleted: [], errors: [] });
      return Promise.resolve(undefined);
    });

    const duplicatePromise = duplicateRequestAsTransient(ITEM_UID, COLLECTION_UID)(dispatch, () => state);
    const rejection = expect(duplicatePromise).rejects.toThrow('could not be opened');
    await jest.advanceTimersByTimeAsync(10001);
    await rejection;

    expect(state.app.taskQueue).toHaveLength(0);
    expect(window.ipcRenderer.invoke).toHaveBeenLastCalledWith(
      'renderer:delete-transient-requests',
      [expect.stringMatching(/\.yml$/)],
      TEMP_DIRECTORY
    );
  });

  it('does not roll back a duplicate acknowledged at the timeout boundary', async () => {
    jest.useFakeTimers();
    const state = makeState('http-request');
    state.tabs = { tabs: [] };
    const dispatch = jest.fn((action) => {
      if (action.type === 'app/insertTaskIntoQueue') state.app.taskQueue.push(action.payload);
      return action;
    });
    window.ipcRenderer.invoke.mockResolvedValue(undefined);

    const duplicatePromise = duplicateRequestAsTransient(ITEM_UID, COLLECTION_UID)(dispatch, () => state);
    await jest.advanceTimersByTimeAsync(9990);
    const task = state.app.taskQueue[0];
    state.collections.collections[0].items.push({
      uid: 'duplicate',
      type: 'http-request',
      pathname: task.itemPathname,
      isTransient: true,
      isTransientDuplicate: true,
      request: {}
    });
    state.tabs.tabs.push({ uid: 'duplicate', pathname: task.itemPathname });
    state.app.taskQueue = [];
    await jest.advanceTimersByTimeAsync(20);

    await expect(duplicatePromise).resolves.toBeUndefined();
    expect(window.ipcRenderer.invoke).not.toHaveBeenCalledWith(
      'renderer:delete-transient-requests',
      expect.anything(),
      expect.anything()
    );
  });

  it('reserves names from pending duplicates in the same collection only', async () => {
    const state = makeState('http-request');
    state.app.taskQueue = [
      {
        uid: 'pending-same-collection',
        type: 'OPEN_REQUEST',
        collectionUid: COLLECTION_UID,
        duplicateRequest: { name: 'Source Request copy' }
      },
      {
        uid: 'pending-other-collection',
        type: 'OPEN_REQUEST',
        collectionUid: 'other-collection',
        duplicateRequest: { name: 'Source Request copy (1)' }
      }
    ];
    const dispatch = jest.fn();

    await duplicateRequestAsTransient(ITEM_UID, COLLECTION_UID)(dispatch, () => state);

    expect(dispatch.mock.calls[0][0].payload.duplicateRequest.name).toBe('Source Request copy (1)');
  });

  it('keeps the original source identity and file-mode authority when duplicating a duplicate', async () => {
    const state = makeState('http-request');
    const source = state.collections.collections[0].items[0];
    source.isTransient = true;
    source.isTransientDuplicate = true;
    source.logicalSourceItemUid = 'original-source';
    state.collections.collections[0].fileMode = true;
    const dispatch = jest.fn();

    await duplicateRequestAsTransient(ITEM_UID, COLLECTION_UID)(dispatch, () => state);

    expect(dispatch.mock.calls[0][0].payload.duplicateRequest).toMatchObject({
      logicalSourceItemUid: 'original-source',
      hasFileModeDraft: true
    });
  });

  it('preserves raw authority when duplicating an unchanged raw duplicate from structured mode', async () => {
    const state = makeState('http-request');
    const source = state.collections.collections[0].items[0];
    source.isTransient = true;
    source.isTransientDuplicate = true;
    source.hasFileModeDraft = true;
    source.draft = { ...source };
    state.collections.collections[0].fileMode = false;
    const dispatch = jest.fn();

    await duplicateRequestAsTransient(ITEM_UID, COLLECTION_UID)(dispatch, () => state);

    expect(dispatch.mock.calls[0][0].payload.duplicateRequest.hasFileModeDraft).toBe(true);
  });

  it('does not preserve stale raw authority after structured edits to a duplicate', async () => {
    const state = makeState('http-request');
    const source = state.collections.collections[0].items[0];
    source.isTransient = true;
    source.isTransientDuplicate = true;
    source.hasFileModeDraft = true;
    source.draft = {
      ...source,
      request: { ...source.request, url: 'https://example.com/structured-edit' }
    };
    state.collections.collections[0].fileMode = false;
    const dispatch = jest.fn();

    await duplicateRequestAsTransient(ITEM_UID, COLLECTION_UID)(dispatch, () => state);

    expect(dispatch.mock.calls[0][0].payload.duplicateRequest.hasFileModeDraft).toBe(false);
  });

  it('preserves a raw-only draft after switching back to structured mode', async () => {
    const state = makeState('http-request');
    const source = state.collections.collections[0].items[0];
    source.draft = { ...source, raw: '# unsaved raw-only edit' };
    state.collections.collections[0].fileMode = false;
    const dispatch = jest.fn();

    await duplicateRequestAsTransient(ITEM_UID, COLLECTION_UID)(dispatch, () => state);

    expect(dispatch.mock.calls[0][0].payload.duplicateRequest.hasFileModeDraft).toBe(true);
  });

  it('does not treat an ordinary transient bootstrap as authoritative raw content', async () => {
    const state = makeState('http-request');
    const source = state.collections.collections[0].items[0];
    source.isTransient = true;
    source.rawIsTransientBootstrap = true;
    source.draft = { ...source, rawIsTransientBootstrap: true };
    const dispatch = jest.fn();

    await duplicateRequestAsTransient(ITEM_UID, COLLECTION_UID)(dispatch, () => state);

    expect(dispatch.mock.calls[0][0].payload.duplicateRequest.hasFileModeDraft).toBe(false);
  });

  it('creates a valid secret-free BRU bootstrap for BRU collections', async () => {
    const state = makeState('http-request');
    state.collections.collections[0].format = 'bru';
    const dispatch = jest.fn();

    await duplicateRequestAsTransient(ITEM_UID, COLLECTION_UID)(dispatch, () => state);

    const [channel, pathname, bootstrap] = window.ipcRenderer.invoke.mock.calls[0];
    expect(channel).toBe('renderer:new-request');
    expect(pathname).toMatch(/\.bru$/);
    expect(bootstrap).toMatchObject({ type: 'http-request', name: 'Temporary request' });
    expect(JSON.stringify(bootstrap)).not.toContain(SECRET);
  });

  it('rejects unsupported collection formats before invoking IPC', async () => {
    const state = makeState('http-request');
    state.collections.collections[0].format = '../metadata.json';

    await expect(
      duplicateRequestAsTransient(ITEM_UID, COLLECTION_UID)(jest.fn(), () => state)
    ).rejects.toThrow('Unsupported collection format');
    expect(window.ipcRenderer.invoke).not.toHaveBeenCalled();
  });

  it('rejects duplication while the source request is only partially loaded', async () => {
    const state = makeState('http-request');
    state.collections.collections[0].items[0].partial = true;

    await expect(
      duplicateRequestAsTransient(ITEM_UID, COLLECTION_UID)(jest.fn(), () => state)
    ).rejects.toThrow('finish loading');
    expect(window.ipcRenderer.invoke).not.toHaveBeenCalled();
  });

  it('rejects transient requests from bulk save', async () => {
    const state = makeState('http-request');
    const transientItem = { ...state.collections.collections[0].items[0], isTransient: true };

    await expect(saveMultipleRequests([transientItem])(jest.fn(), () => state)).rejects.toThrow(
      'Transient requests must be saved individually'
    );
    expect(window.ipcRenderer.invoke).not.toHaveBeenCalled();
  });

  it('rejects cloning a transient request through the action', async () => {
    const state = makeState('http-request');
    state.collections.collections[0].items[0].isTransient = true;

    await expect(
      cloneItem('copy', 'copy', ITEM_UID, COLLECTION_UID)(jest.fn(), () => state)
    ).rejects.toThrow('must be saved before they can be cloned');
    expect(window.ipcRenderer.invoke).not.toHaveBeenCalled();
  });

  it('deletes transient state using the item actual directory after tabs close', async () => {
    const state = makeState('http-request');
    const item = state.collections.collections[0].items[0];
    item.isTransient = true;
    item.pathname = nodePath.join(TEMP_DIRECTORY, 'old', 'duplicate.yml');
    state.collections.tempDirectories[COLLECTION_UID] = nodePath.join(TEMP_DIRECTORY, 'new');
    state.tabs = {
      tabs: [{ uid: ITEM_UID, collectionUid: COLLECTION_UID, type: 'http-request' }],
      activeTabUid: ITEM_UID
    };
    const dispatch = jest.fn((action) => action);
    window.ipcRenderer.invoke.mockResolvedValue({ deleted: [item.pathname], errors: [] });

    await closeTabs({ tabUids: [ITEM_UID] })(dispatch, () => state);

    expect(window.ipcRenderer.invoke).toHaveBeenCalledWith(
      'renderer:delete-transient-requests',
      [item.pathname],
      nodePath.dirname(item.pathname)
    );
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: 'collections/deleteItem',
      payload: { itemUid: ITEM_UID, collectionUid: COLLECTION_UID }
    }));
  });

  it('keeps transient state tracked when backing file deletion fails', async () => {
    const state = makeState('http-request');
    const item = state.collections.collections[0].items[0];
    item.isTransient = true;
    item.pathname = nodePath.join(TEMP_DIRECTORY, 'duplicate.yml');
    state.tabs = {
      tabs: [{ uid: ITEM_UID, collectionUid: COLLECTION_UID, type: 'http-request' }],
      activeTabUid: ITEM_UID
    };
    const dispatch = jest.fn((action) => action);
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    window.ipcRenderer.invoke.mockResolvedValue({
      deleted: [],
      skipped: [],
      errors: [{ path: item.pathname, error: 'permission denied' }]
    });

    await closeTabs({ tabUids: [ITEM_UID] })(dispatch, () => state);

    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({
      type: 'collections/deleteItem'
    }));
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: 'tabs/addTab',
      payload: expect.objectContaining({ uid: ITEM_UID, isTransient: true })
    }));
    consoleError.mockRestore();
  });

  it('removes transient state when its backing file is already absent', async () => {
    const state = makeState('http-request');
    const item = state.collections.collections[0].items[0];
    item.isTransient = true;
    item.pathname = nodePath.join(TEMP_DIRECTORY, 'duplicate.yml');
    state.tabs = {
      tabs: [{ uid: ITEM_UID, collectionUid: COLLECTION_UID, type: 'http-request' }],
      activeTabUid: ITEM_UID
    };
    const dispatch = jest.fn((action) => action);
    window.ipcRenderer.invoke.mockResolvedValue({
      deleted: [],
      skipped: [{ path: item.pathname, reason: 'File does not exist' }],
      errors: []
    });

    await closeTabs({ tabUids: [ITEM_UID] })(dispatch, () => state);

    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: 'collections/deleteItem',
      payload: { itemUid: ITEM_UID, collectionUid: COLLECTION_UID }
    }));
  });
});
