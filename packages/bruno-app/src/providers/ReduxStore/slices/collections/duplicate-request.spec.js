jest.mock('nanoid', () => {
  let counter = 0;
  return { customAlphabet: () => () => `${'a'.repeat(18)}${String(counter += 1).padStart(3, '0')}` };
});

import os from 'node:os';
import nodePath from 'node:path';
import cloneDeep from 'lodash/cloneDeep';
import { cancelFileModePreparation, cloneItem, closeTabs, duplicateRequestAsTransient, invalidateCollectionMount, materializeRequestForFileMode, newHttpRequest, saveFile, saveMultipleRequests, saveRequest, toggleFileMode, waitForFileModePreparation } from './actions';
import {
  getRequestFileModeContentFingerprint,
  getRequestFileModeFingerprint,
  hasCurrentRequestFileModeRaw,
  needsRequestFileModeMaterialization,
  refreshUidsInItem,
  transformRequestToSaveToFilesystem
} from 'utils/collections';
import {
  armTaskLifecycle,
  settleTaskLifecycle,
  taskTerminalStatus
} from 'providers/ReduxStore/middlewares/tasks/utils';

const COLLECTION_UID = 'collection-uid';
const ITEM_UID = 'request-uid';
const TEMP_DIRECTORY = nodePath.join(os.tmpdir(), 'bruno-transient');
const SECRET = 'top-secret-request-value';

const makeSourceItem = (type) => {
  if (type === 'app') {
    return {
      uid: ITEM_UID,
      type: 'app',
      name: 'Source App',
      filename: 'source.yml',
      pathname: '/collection/source.yml',
      seq: 1,
      tags: [],
      raw: `# ${SECRET}`,
      settings: {},
      app: { code: `<h1>${SECRET}</h1>` }
    };
  }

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
      pathname: '/collection',
      mountStatus: 'mounted',
      format: 'yml',
      items: [makeSourceItem(type)]
    }],
    tempDirectories: { [COLLECTION_UID]: TEMP_DIRECTORY }
  },
  app: { taskQueue: [] },
  workspaces: {
    activeWorkspaceUid: 'workspace-a',
    workspaces: [{ uid: 'workspace-a', pathname: '/workspace-a', collections: [{ path: '/collection' }] }]
  }
});

const deepFreeze = (value) => {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  Object.values(value).forEach(deepFreeze);
  return value;
};

const createValidParsedItem = (item) => refreshUidsInItem(cloneDeep(item));

const mockSuccessfulMaterialization = (...rawValues) => {
  let serializedItem;
  let rawIndex = 0;
  window.ipcRenderer.invoke.mockImplementation(async (channel, item) => {
    if (channel === 'renderer:stringify-request') {
      serializedItem = cloneDeep(item);
      const raw = rawValues[rawIndex] ?? rawValues[rawValues.length - 1] ?? 'materialized raw';
      rawIndex += 1;
      return raw;
    }
    if (channel === 'renderer:convert-to-json') {
      return createValidParsedItem(serializedItem);
    }
    return undefined;
  });
};

const makeTaskDispatch = (state, { arm = 'acknowledge', trackQueue = false } = {}) => jest.fn((action) => {
  if (action.type === 'app/insertTaskIntoQueue' && trackQueue) {
    state.app.taskQueue.push(action.payload);
  }
  if (action.type === 'tasks/armOpenRequestTaskTimeout') {
    if (arm === 'acknowledge') {
      settleTaskLifecycle(action.payload, taskTerminalStatus.ACKNOWLEDGED);
    } else if (arm === 'timeout') {
      armTaskLifecycle(action.payload, 10000, () => {
        settleTaskLifecycle(action.payload, taskTerminalStatus.TIMED_OUT, 'acknowledgement timed out');
        if (trackQueue) {
          state.app.taskQueue = state.app.taskQueue.filter((task) => task.uid !== action.payload.taskUid);
        }
      });
    } else if (Object.values(taskTerminalStatus).includes(arm)) {
      settleTaskLifecycle(action.payload, arm, `task ended as ${arm}`);
      if (trackQueue) {
        state.app.taskQueue = state.app.taskQueue.filter((task) => task.uid !== action.payload.taskUid);
      }
    }
  }
  if (action.type === 'tasks/cancelTask') {
    settleTaskLifecycle(action.payload, taskTerminalStatus.CANCELLED, action.payload.reason);
    if (trackQueue) {
      state.app.taskQueue = state.app.taskQueue.filter((task) => task.uid !== action.payload.taskUid);
    }
  }
  return action;
});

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
      const dispatch = makeTaskDispatch(state);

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
      expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
        type: 'tasks/armOpenRequestTaskTimeout',
        payload: expect.objectContaining({ taskUid: queuedAction.payload.uid })
      }));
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
    const dispatch = makeTaskDispatch(state);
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
      type: 'tasks/cancelTask',
      payload: expect.objectContaining({ taskUid: queuedTask.uid })
    }));
    expect(dispatch.mock.calls.some(([action]) => action.type === 'tasks/armOpenRequestTaskTimeout')).toBe(false);
    expect(window.ipcRenderer.invoke).toHaveBeenLastCalledWith(
      'renderer:delete-transient-requests',
      [queuedTask.itemPathname],
      TEMP_DIRECTORY
    );
    expect(dispatch.mock.calls.some(([action]) => action.type === 'tabs/makeTabPermanent')).toBe(false);
  });

  it('does not arm or expire the task while renderer:new-request takes longer than ten seconds', async () => {
    jest.useFakeTimers();
    const state = makeState('http-request');
    state.tabs = { tabs: [] };
    let commitWrite;
    const write = new Promise((resolve) => {
      commitWrite = resolve;
    });
    const dispatch = makeTaskDispatch(state, { arm: 'none', trackQueue: true });
    window.ipcRenderer.invoke.mockImplementation((channel) => {
      if (channel === 'renderer:new-request') return write;
      return Promise.resolve({ deleted: [], errors: [] });
    });

    const duplicatePromise = duplicateRequestAsTransient(ITEM_UID, COLLECTION_UID)(dispatch, () => state);
    await jest.advanceTimersByTimeAsync(0);
    expect(window.ipcRenderer.invoke).toHaveBeenCalledWith(
      'renderer:new-request',
      expect.any(String),
      expect.any(Object)
    );

    await jest.advanceTimersByTimeAsync(10001);
    expect(state.app.taskQueue).toHaveLength(1);
    expect(dispatch.mock.calls.some(([action]) => action.type === 'tasks/armOpenRequestTaskTimeout')).toBe(false);

    const task = state.app.taskQueue[0];
    commitWrite();
    await jest.advanceTimersByTimeAsync(0);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: 'tasks/armOpenRequestTaskTimeout',
      payload: expect.objectContaining({ taskUid: task.uid })
    }));

    state.collections.collections[0].items.push({
      uid: 'duplicate',
      type: 'http-request',
      pathname: task.itemPathname,
      isTransient: true,
      isTransientDuplicate: true,
      request: {}
    });
    state.tabs.tabs.push({ uid: 'duplicate', pathname: task.itemPathname });
    settleTaskLifecycle(
      { lifecycleId: task.taskLifecycleId },
      taskTerminalStatus.ACKNOWLEDGED
    );
    state.app.taskQueue = [];

    await expect(duplicatePromise).resolves.toBeUndefined();
  });

  it('rolls back the queued task and backing file when the watcher never acknowledges it', async () => {
    jest.useFakeTimers();
    const state = makeState('http-request');
    const dispatch = makeTaskDispatch(state, { arm: 'timeout', trackQueue: true });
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

  it.each([
    taskTerminalStatus.INVALIDATED,
    taskTerminalStatus.REPLACED,
    taskTerminalStatus.REMOVED,
    taskTerminalStatus.CANCELLED
  ])('rolls back the bootstrap when task completion is %s', async (terminalStatus) => {
    const state = makeState('http-request');
    state.tabs = { tabs: [] };
    const dispatch = makeTaskDispatch(state, { arm: terminalStatus, trackQueue: true });
    window.ipcRenderer.invoke.mockImplementation((channel) => {
      if (channel === 'renderer:delete-transient-requests') {
        return Promise.resolve({ deleted: [], errors: [] });
      }
      return Promise.resolve(undefined);
    });

    await expect(
      duplicateRequestAsTransient(ITEM_UID, COLLECTION_UID)(dispatch, () => state)
    ).rejects.toMatchObject({
      name: 'TaskNotAcknowledgedError',
      result: expect.objectContaining({ status: terminalStatus })
    });

    expect(state.app.taskQueue).toHaveLength(0);
    expect(window.ipcRenderer.invoke).toHaveBeenLastCalledWith(
      'renderer:delete-transient-requests',
      [expect.stringMatching(/\.yml$/)],
      TEMP_DIRECTORY
    );
  });

  it.each([
    taskTerminalStatus.TIMED_OUT,
    taskTerminalStatus.INVALIDATED,
    taskTerminalStatus.REPLACED,
    taskTerminalStatus.REMOVED,
    taskTerminalStatus.CANCELLED
  ])('rolls back an ordinary transient request when task completion is %s', async (terminalStatus) => {
    const state = makeState('http-request');
    const dispatch = makeTaskDispatch(state, { arm: terminalStatus, trackQueue: true });

    await expect(newHttpRequest({
      requestName: 'Transient request',
      filename: 'transient-request',
      requestType: 'http-request',
      requestUrl: 'https://example.com',
      requestMethod: 'GET',
      collectionUid: COLLECTION_UID,
      isTransient: true
    })(dispatch, () => state)).rejects.toMatchObject({
      name: 'TaskNotAcknowledgedError',
      result: expect.objectContaining({ status: terminalStatus })
    });

    expect(state.app.taskQueue).toHaveLength(0);
    expect(window.ipcRenderer.invoke).toHaveBeenLastCalledWith(
      'renderer:delete-transient-requests',
      [expect.stringMatching(/transient-request\.yml$/)],
      TEMP_DIRECTORY
    );
  });

  it('rolls back an opened duplicate when its terminal result is not acknowledgement', async () => {
    const state = makeState('http-request');
    state.tabs = { tabs: [] };
    const dispatch = jest.fn((action) => {
      if (typeof action === 'function') return Promise.resolve();
      if (action.type === 'app/insertTaskIntoQueue') {
        state.app.taskQueue.push(action.payload);
      }
      if (action.type === 'tasks/armOpenRequestTaskTimeout') {
        const task = state.app.taskQueue[0];
        state.collections.collections[0].items.push({
          uid: 'opened-duplicate',
          type: 'http-request',
          pathname: task.itemPathname,
          isTransient: true,
          isTransientDuplicate: true,
          request: {}
        });
        state.tabs.tabs.push({ uid: 'opened-duplicate', pathname: task.itemPathname, isTransient: true });
        settleTaskLifecycle(action.payload, taskTerminalStatus.REMOVED, 'task was removed');
        state.app.taskQueue = [];
      }
      return action;
    });
    window.ipcRenderer.invoke.mockImplementation((channel, paths) => {
      if (channel === 'renderer:delete-transient-requests') {
        return Promise.resolve({ deleted: paths, errors: [] });
      }
      return Promise.resolve(undefined);
    });

    await expect(
      duplicateRequestAsTransient(ITEM_UID, COLLECTION_UID)(dispatch, () => state)
    ).rejects.toMatchObject({
      name: 'TaskNotAcknowledgedError',
      result: expect.objectContaining({ status: taskTerminalStatus.REMOVED })
    });

    const queuedTask = dispatch.mock.calls.find(([action]) => action?.type === 'app/insertTaskIntoQueue')[0].payload;
    expect(window.ipcRenderer.invoke).toHaveBeenLastCalledWith(
      'renderer:delete-transient-requests',
      [queuedTask.itemPathname],
      TEMP_DIRECTORY
    );
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: 'tabs/closeTabs',
      payload: expect.objectContaining({ tabUids: ['opened-duplicate'], force: true })
    }));
  });

  it('does not roll back a duplicate acknowledged at the timeout boundary', async () => {
    jest.useFakeTimers();
    const state = makeState('http-request');
    state.tabs = { tabs: [] };
    const dispatch = makeTaskDispatch(state, { arm: 'timeout', trackQueue: true });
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
    settleTaskLifecycle(
      { lifecycleId: task.taskLifecycleId },
      taskTerminalStatus.ACKNOWLEDGED
    );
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
    const dispatch = makeTaskDispatch(state);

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
    const dispatch = makeTaskDispatch(state);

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
    const dispatch = makeTaskDispatch(state);

    await duplicateRequestAsTransient(ITEM_UID, COLLECTION_UID)(dispatch, () => state);

    expect(dispatch.mock.calls[0][0].payload.duplicateRequest.hasFileModeDraft).toBe(true);
  });

  it('preserves raw provenance independently after structured edits to a duplicate', async () => {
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
    const dispatch = makeTaskDispatch(state);

    await duplicateRequestAsTransient(ITEM_UID, COLLECTION_UID)(dispatch, () => state);

    expect(dispatch.mock.calls[0][0].payload.duplicateRequest.hasFileModeDraft).toBe(true);
  });

  it('preserves a raw-only draft after switching back to structured mode', async () => {
    const state = makeState('http-request');
    const source = state.collections.collections[0].items[0];
    source.draft = { ...source, raw: '# unsaved raw-only edit' };
    state.collections.collections[0].fileMode = false;
    const dispatch = makeTaskDispatch(state);

    await duplicateRequestAsTransient(ITEM_UID, COLLECTION_UID)(dispatch, () => state);

    expect(dispatch.mock.calls[0][0].payload.duplicateRequest.hasFileModeDraft).toBe(true);
  });

  it('does not treat an ordinary transient bootstrap as authoritative raw content', async () => {
    const state = makeState('http-request');
    const source = state.collections.collections[0].items[0];
    source.isTransient = true;
    source.rawIsTransientBootstrap = true;
    source.draft = { ...source, rawIsTransientBootstrap: true };
    const dispatch = makeTaskDispatch(state);

    await duplicateRequestAsTransient(ITEM_UID, COLLECTION_UID)(dispatch, () => state);

    expect(dispatch.mock.calls[0][0].payload.duplicateRequest.hasFileModeDraft).toBe(false);
  });

  it('creates a valid secret-free BRU bootstrap for BRU collections', async () => {
    const state = makeState('http-request');
    state.collections.collections[0].format = 'bru';
    const dispatch = makeTaskDispatch(state);

    await duplicateRequestAsTransient(ITEM_UID, COLLECTION_UID)(dispatch, () => state);

    const [channel, pathname, bootstrap] = window.ipcRenderer.invoke.mock.calls[0];
    expect(channel).toBe('renderer:new-request');
    expect(pathname).toMatch(/\.bru$/);
    expect(bootstrap).toMatchObject({ type: 'http-request', name: 'Temporary request' });
    expect(JSON.stringify(bootstrap)).not.toContain(SECRET);
  });

  it.each([
    ['bru', 'valid', 'meta {\n  name: Source Request\n  seq: 7\n}\n\nget {\n  url: https://example.com\n}\n'],
    ['bru', 'invalid', 'meta {\n  name: Source Request\n  seq: 7\n\n# unterminated authored BRU\n'],
    ['yml', 'valid', '# authored YAML\nmeta:\n  name: Source Request\n  seq: 7\nhttp:\n  url: https://example.com\n'],
    ['yml', 'invalid', '# authored YAML\nmeta:\n  name: Source Request\n  seq: [unterminated\n']
  ])('keeps %s %s authored raw byte-exact with detached duplicate metadata', async (format, _validity, raw) => {
    const state = makeState('http-request');
    const source = state.collections.collections[0].items[0];
    source.seq = 7;
    source.raw = raw;
    source.draft = {
      ...cloneDeep(source),
      raw,
      _fileModeRawProvenance: 'user'
    };
    state.collections.collections[0].format = format;
    const dispatch = makeTaskDispatch(state);

    await duplicateRequestAsTransient(ITEM_UID, COLLECTION_UID)(dispatch, () => state);

    const snapshot = dispatch.mock.calls[0][0].payload.duplicateRequest.draftSnapshot;
    expect(snapshot.raw).toBe(raw);
    expect(snapshot.name).toBe('Source Request copy');
    expect(snapshot.seq).toBe(1);
    expect(snapshot._duplicateRawMetadataDetached).toBe(true);
    expect(snapshot.rawStructuredContentFingerprint).toBe(getRequestFileModeContentFingerprint(source));

    const duplicate = {
      ...cloneDeep(snapshot),
      isTransient: true,
      isTransientDuplicate: true,
      draft: cloneDeep(snapshot)
    };
    expect(hasCurrentRequestFileModeRaw(duplicate)).toBe(true);
    expect(needsRequestFileModeMaterialization(duplicate)).toBe(false);

    duplicate.draft.request = {
      ...duplicate.draft.request,
      url: 'https://example.com/structured-edit'
    };
    expect(hasCurrentRequestFileModeRaw(duplicate)).toBe(false);
    expect(needsRequestFileModeMaterialization(duplicate)).toBe(true);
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

  it('materializes structured changes before entering File Mode', async () => {
    const state = makeState('http-request');
    const item = state.collections.collections[0].items[0];
    item.draft = {
      ...item,
      request: { ...item.request, url: 'https://example.com/structured-edit' }
    };
    mockSuccessfulMaterialization('materialized raw');
    const dispatch = jest.fn((action) => (
      typeof action === 'function' ? action(dispatch, () => state) : action
    ));

    await toggleFileMode({ collectionUid: COLLECTION_UID, itemUid: ITEM_UID, desiredMode: true })(dispatch, () => state);

    expect(window.ipcRenderer.invoke).toHaveBeenCalledWith(
      'renderer:stringify-request',
      expect.objectContaining({ request: expect.objectContaining({ url: 'https://example.com/structured-edit' }) }),
      'yml'
    );
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: 'collections/updateFileContent',
      payload: expect.objectContaining({
        collectionUid: COLLECTION_UID,
        itemUid: ITEM_UID,
        content: 'materialized raw',
        structuredFingerprint: expect.any(String)
      })
    }));
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: 'collections/toggleCollectionFileMode',
      payload: expect.objectContaining({
        collectionUid: COLLECTION_UID,
        fileMode: true,
        transitionToken: expect.any(Number)
      })
    }));
  });

  it('requires callers to provide the desired File Mode state explicitly', async () => {
    const state = makeState('http-request');

    await expect(
      toggleFileMode({ collectionUid: COLLECTION_UID, itemUid: ITEM_UID })(jest.fn(), () => state)
    ).rejects.toThrow('explicit desired mode');
  });

  it('keeps structured mode active when raw materialization fails', async () => {
    const state = makeState('http-request');
    state.collections.collections[0].items[0].rawIsTransientBootstrap = true;
    window.ipcRenderer.invoke.mockRejectedValue(new Error('serialization failed'));
    const dispatchedActions = [];
    const dispatch = jest.fn((action) => {
      if (typeof action === 'function') return action(dispatch, () => state);
      dispatchedActions.push(action);
      return action;
    });

    await toggleFileMode({ collectionUid: COLLECTION_UID, itemUid: ITEM_UID, desiredMode: true })(dispatch, () => state);

    expect(dispatchedActions.some((action) => action.type === 'collections/toggleCollectionFileMode')).toBe(false);
  });

  it('marks materialized raw current only after a parse/stringify round-trip', async () => {
    const state = makeState('http-request');
    const item = state.collections.collections[0].items[0];
    item.draft = { ...item, request: { ...item.request, url: 'https://example.com/edit' } };
    mockSuccessfulMaterialization('round-tripped raw');
    const dispatchedActions = [];
    const dispatch = jest.fn((action) => {
      if (typeof action === 'function') return action(dispatch, () => state);
      dispatchedActions.push(action);
      return action;
    });

    await toggleFileMode({
      collectionUid: COLLECTION_UID,
      itemUid: ITEM_UID,
      desiredMode: true
    })(dispatch, () => state);

    expect(window.ipcRenderer.invoke.mock.calls.map(([channel]) => channel)).toEqual([
      'renderer:stringify-request',
      'renderer:convert-to-json'
    ]);
    expect(dispatchedActions).toContainEqual(expect.objectContaining({
      type: 'collections/updateFileContent',
      payload: expect.objectContaining({
        content: 'round-tripped raw',
        rawMatchesStructured: true
      })
    }));
  });

  it('accepts modeled defaults added by the YAML serializer round trip', async () => {
    const state = makeState('http-request');
    const item = state.collections.collections[0].items[0];
    item.draft = { ...item, request: { ...item.request, url: 'https://example.com/edit' } };
    let serializedItem;
    window.ipcRenderer.invoke.mockImplementation(async (channel, request) => {
      if (channel === 'renderer:stringify-request') {
        serializedItem = cloneDeep(request);
        return 'round-tripped defaults';
      }
      if (channel === 'renderer:convert-to-json') {
        return createValidParsedItem({
          ...serializedItem,
          description: null,
          settings: {
            encodeUrl: true,
            timeout: 0,
            followRedirects: true,
            maxRedirects: 5,
            forwardAuthorizationHeader: true
          },
          request: {
            ...serializedItem.request,
            script: { req: serializedItem.request.script?.req || null, res: null },
            tests: null,
            docs: null
          }
        });
      }
      return undefined;
    });
    const dispatchedActions = [];
    const dispatch = jest.fn((action) => {
      if (typeof action === 'function') return action(dispatch, () => state);
      dispatchedActions.push(action);
      return action;
    });

    await toggleFileMode({
      collectionUid: COLLECTION_UID,
      itemUid: ITEM_UID,
      desiredMode: true
    })(dispatch, () => state);

    expect(dispatchedActions).toContainEqual(expect.objectContaining({
      type: 'collections/updateFileContent',
      payload: expect.objectContaining({ content: 'round-tripped defaults', rawMatchesStructured: true })
    }));
  });

  it('does not mark lossy serialized content as matching structured state', async () => {
    const state = makeState('http-request');
    const item = state.collections.collections[0].items[0];
    item.draft = { ...item, request: { ...item.request, url: 'https://example.com/edit' } };
    let serializedItem;
    window.ipcRenderer.invoke.mockImplementation(async (channel, request) => {
      if (channel === 'renderer:stringify-request') {
        serializedItem = cloneDeep(request);
        return 'lossy raw';
      }
      if (channel === 'renderer:convert-to-json') {
        const parsed = createValidParsedItem(serializedItem);
        parsed.request.url = 'https://example.com/lost-during-round-trip';
        return parsed;
      }
      return undefined;
    });
    const dispatchedActions = [];
    const dispatch = jest.fn((action) => {
      if (typeof action === 'function') return action(dispatch, () => state);
      dispatchedActions.push(action);
      return action;
    });

    await toggleFileMode({
      collectionUid: COLLECTION_UID,
      itemUid: ITEM_UID,
      desiredMode: true
    })(dispatch, () => state);

    expect(dispatchedActions.some((action) => action.type === 'collections/updateFileContent')).toBe(false);
    expect(dispatchedActions.some((action) => action.type === 'collections/toggleCollectionFileMode')).toBe(false);
  });

  it('does not overwrite authored raw after subsequent structured edits', async () => {
    const state = makeState('http-request');
    const item = state.collections.collections[0].items[0];
    item.draft = {
      ...item,
      raw: 'authored raw with comments',
      _fileModeRawProvenance: 'user'
    };
    item.draft.rawStructuredFingerprint = getRequestFileModeFingerprint(item);
    item.draft.rawStructuredContentFingerprint = getRequestFileModeContentFingerprint(item);
    item.draft.request = { ...item.draft.request, url: 'https://example.com/structured-edit' };
    const dispatchedActions = [];
    const dispatch = jest.fn((action) => {
      if (typeof action === 'function') return action(dispatch, () => state);
      dispatchedActions.push(action);
      return action;
    });

    await toggleFileMode({
      collectionUid: COLLECTION_UID,
      itemUid: ITEM_UID,
      desiredMode: true
    })(dispatch, () => state);

    expect(window.ipcRenderer.invoke).not.toHaveBeenCalled();
    expect(dispatchedActions.some((action) => action.type === 'collections/updateFileContent')).toBe(false);
    expect(dispatchedActions.some((action) => action.type === 'collections/toggleCollectionFileMode')).toBe(false);
  });

  it('retries materialization when structured state changes during serialization', async () => {
    const state = makeState('http-request');
    const item = state.collections.collections[0].items[0];
    item.draft = {
      ...item,
      request: { ...item.request, url: 'https://example.com/first-edit' }
    };
    let resolveFirstMaterialization;
    let serializedItem;
    let stringifyCount = 0;
    window.ipcRenderer.invoke.mockImplementation((channel, request) => {
      if (channel === 'renderer:stringify-request') {
        serializedItem = cloneDeep(request);
        stringifyCount += 1;
        if (stringifyCount === 1) {
          return new Promise((resolve) => {
            resolveFirstMaterialization = resolve;
          });
        }
        return Promise.resolve('latest materialized raw');
      }
      if (channel === 'renderer:convert-to-json') {
        return Promise.resolve(createValidParsedItem(serializedItem));
      }
      return Promise.resolve();
    });
    const dispatch = jest.fn((action) => (
      typeof action === 'function' ? action(dispatch, () => state) : action
    ));

    const togglePromise = toggleFileMode({ collectionUid: COLLECTION_UID, itemUid: ITEM_UID, desiredMode: true })(dispatch, () => state);
    await Promise.resolve();
    item.draft.request = { ...item.draft.request, url: 'https://example.com/latest-edit' };
    resolveFirstMaterialization('stale materialized raw');
    await togglePromise;

    const stringifyCalls = window.ipcRenderer.invoke.mock.calls.filter(([channel]) => channel === 'renderer:stringify-request');
    expect(stringifyCalls).toHaveLength(2);
    expect(stringifyCalls[1][1]).toMatchObject({
      request: { url: 'https://example.com/latest-edit' }
    });
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: 'collections/updateFileContent',
      payload: expect.objectContaining({ content: 'latest materialized raw' })
    }));
  });

  it('does not overwrite a newer raw edit that arrives during materialization', async () => {
    const state = makeState('http-request');
    const item = state.collections.collections[0].items[0];
    item.draft = {
      ...item,
      request: { ...item.request, url: 'https://example.com/structured-edit' }
    };
    let resolveMaterialization;
    let serializedItem;
    window.ipcRenderer.invoke.mockImplementation((channel, request) => {
      if (channel === 'renderer:stringify-request') {
        serializedItem = cloneDeep(request);
        return new Promise((resolve) => {
          resolveMaterialization = resolve;
        });
      }
      if (channel === 'renderer:convert-to-json') {
        return Promise.resolve(createValidParsedItem(serializedItem));
      }
      return Promise.resolve();
    });
    const dispatchedActions = [];
    const dispatch = jest.fn((action) => {
      if (typeof action === 'function') return action(dispatch, () => state);
      dispatchedActions.push(action);
      return action;
    });

    const togglePromise = toggleFileMode({ collectionUid: COLLECTION_UID, itemUid: ITEM_UID, desiredMode: true })(dispatch, () => state);
    await Promise.resolve();
    item.draft.raw = 'newer user-authored raw';
    resolveMaterialization('stale materialized raw');
    await togglePromise;

    expect(dispatchedActions).toContainEqual(expect.objectContaining({
      type: 'collections/updateFileContent',
      payload: expect.objectContaining({ content: 'newer user-authored raw' })
    }));
    expect(dispatchedActions).not.toContainEqual(expect.objectContaining({
      type: 'collections/updateFileContent',
      payload: expect.objectContaining({ content: 'stale materialized raw' })
    }));
    expect(dispatchedActions.some((action) => action.type === 'collections/toggleCollectionFileMode')).toBe(true);
  });

  it('materializes dirty inactive requests before enabling collection File Mode', async () => {
    const state = makeState('http-request');
    const activeItem = state.collections.collections[0].items[0];
    activeItem.draft = {
      ...activeItem,
      request: { ...activeItem.request, url: 'https://example.com/active-edit' }
    };
    const inactiveItem = {
      ...makeSourceItem('http-request'),
      uid: 'inactive-request',
      pathname: '/collection/inactive.yml',
      draft: {
        ...makeSourceItem('http-request'),
        uid: 'inactive-request',
        request: { ...activeItem.request, url: 'https://example.com/inactive-edit' }
      }
    };
    state.collections.collections[0].items.push(inactiveItem);
    mockSuccessfulMaterialization('active raw', 'inactive raw');
    const dispatchedActions = [];
    const dispatch = jest.fn((action) => {
      if (typeof action === 'function') return action(dispatch, () => state);
      dispatchedActions.push(action);
      return action;
    });

    await toggleFileMode({ collectionUid: COLLECTION_UID, itemUid: ITEM_UID, desiredMode: true })(dispatch, () => state);

    expect(window.ipcRenderer.invoke.mock.calls.filter(([channel]) => channel === 'renderer:stringify-request')).toHaveLength(2);
    expect(dispatchedActions.filter((action) => action.type === 'collections/updateFileContent'))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ payload: expect.objectContaining({ itemUid: ITEM_UID }) }),
        expect.objectContaining({ payload: expect.objectContaining({ itemUid: 'inactive-request' }) })
      ]));
    expect(dispatchedActions.some((action) => action.type === 'collections/toggleCollectionFileMode')).toBe(true);
  });

  it('cancels an in-flight File Mode preparation without committing raw or changing mode', async () => {
    const state = makeState('http-request');
    const item = state.collections.collections[0].items[0];
    item.draft = { ...item, request: { ...item.request, url: 'https://example.com/edit' } };
    let finishMaterialization;
    window.ipcRenderer.invoke.mockImplementation((channel) => {
      if (channel === 'renderer:stringify-request') {
        return new Promise((resolve) => {
          finishMaterialization = resolve;
        });
      }
      return Promise.resolve();
    });
    const dispatchedActions = [];
    const dispatch = jest.fn((action) => {
      if (typeof action === 'function') return action(dispatch, () => state);
      dispatchedActions.push(action);
      return action;
    });

    const togglePromise = toggleFileMode({ collectionUid: COLLECTION_UID, itemUid: ITEM_UID, desiredMode: true })(dispatch, () => state);
    await Promise.resolve();
    let cancellationSettled = false;
    const cancellation = dispatch(cancelFileModePreparation(COLLECTION_UID)).then(() => {
      cancellationSettled = true;
    });
    await Promise.resolve();
    expect(cancellationSettled).toBe(false);
    finishMaterialization('cancelled raw');
    await Promise.all([togglePromise, cancellation]);

    expect(cancellationSettled).toBe(true);
    expect(dispatchedActions.some((action) => action.type === 'collections/updateFileContent')).toBe(false);
    expect(dispatchedActions.some((action) => action.type === 'collections/toggleCollectionFileMode')).toBe(false);
  });

  it('serializes transitions and keeps cancellation pending until the active work finishes', async () => {
    const state = makeState('http-request');
    const item = state.collections.collections[0].items[0];
    item.draft = { ...item, request: { ...item.request, url: 'https://example.com/edit' } };
    let finishMaterialization;
    window.ipcRenderer.invoke.mockImplementation((channel) => {
      if (channel === 'renderer:stringify-request') {
        return new Promise((resolve) => {
          finishMaterialization = resolve;
        });
      }
      return Promise.resolve();
    });
    const dispatchedActions = [];
    const dispatch = jest.fn((action) => {
      if (typeof action === 'function') return action(dispatch, () => state);
      dispatchedActions.push(action);
      return action;
    });

    const enter = dispatch(toggleFileMode({
      collectionUid: COLLECTION_UID,
      itemUid: ITEM_UID,
      desiredMode: true
    }));
    await Promise.resolve();
    const exit = dispatch(toggleFileMode({
      collectionUid: COLLECTION_UID,
      itemUid: ITEM_UID,
      desiredMode: false
    }));
    let preparationSettled = false;
    waitForFileModePreparation(COLLECTION_UID).then(() => {
      preparationSettled = true;
    });

    await Promise.resolve();
    expect(preparationSettled).toBe(false);
    finishMaterialization('cancelled raw');
    await Promise.all([enter, exit]);
    expect(preparationSettled).toBe(true);
    expect(dispatchedActions.some((action) => action.type === 'collections/toggleCollectionFileMode')).toBe(false);
  });

  it('cancels File Mode work when its collection mount is invalidated', async () => {
    const state = makeState('http-request');
    const item = state.collections.collections[0].items[0];
    item.draft = { ...item, request: { ...item.request, url: 'https://example.com/edit' } };
    let finishMaterialization;
    window.ipcRenderer.invoke.mockImplementation((channel) => {
      if (channel === 'renderer:stringify-request') {
        return new Promise((resolve) => {
          finishMaterialization = resolve;
        });
      }
      return Promise.resolve();
    });
    const dispatchedActions = [];
    const dispatch = jest.fn((action) => {
      if (typeof action === 'function') return action(dispatch, () => state);
      dispatchedActions.push(action);
      return action;
    });

    const transition = dispatch(toggleFileMode({
      collectionUid: COLLECTION_UID,
      itemUid: ITEM_UID,
      desiredMode: true
    }));
    await Promise.resolve();
    dispatch(invalidateCollectionMount(COLLECTION_UID));
    finishMaterialization('invalidated raw');
    await transition;

    expect(dispatchedActions.some((action) => action.type === 'collections/updateFileContent')).toBe(false);
    expect(dispatchedActions.some((action) => action.type === 'collections/toggleCollectionFileMode')).toBe(false);
  });

  it('cancels direct item materialization when its collection mount is invalidated', async () => {
    const state = makeState('http-request');
    const item = state.collections.collections[0].items[0];
    item.draft = { ...item, request: { ...item.request, url: 'https://example.com/edit' } };
    let finishMaterialization;
    window.ipcRenderer.invoke.mockImplementation((channel) => {
      if (channel === 'renderer:stringify-request') {
        return new Promise((resolve) => {
          finishMaterialization = resolve;
        });
      }
      return Promise.resolve();
    });
    const dispatchedActions = [];
    const dispatch = jest.fn((action) => {
      if (typeof action === 'function') return action(dispatch, () => state);
      dispatchedActions.push(action);
      return action;
    });

    const materialization = dispatch(materializeRequestForFileMode({
      collectionUid: COLLECTION_UID,
      itemUid: ITEM_UID
    }));
    dispatch(invalidateCollectionMount(COLLECTION_UID));
    finishMaterialization('invalidated raw');

    await expect(materialization).resolves.toBeNull();
    expect(dispatchedActions.some((action) => action.type === 'collections/updateFileContent')).toBe(false);
  });

  it('parses authoritative raw before leaving File Mode', async () => {
    const state = makeState('http-request');
    const collection = state.collections.collections[0];
    collection.fileMode = true;
    const item = collection.items[0];
    item.draft = { ...item, raw: 'edited raw', _fileModeRawProvenance: 'user' };
    item.draft.rawStructuredFingerprint = getRequestFileModeFingerprint(item);
    window.ipcRenderer.invoke.mockResolvedValue(createValidParsedItem({
      uid: item.uid,
      type: 'http-request',
      name: item.name,
      seq: item.seq,
      request: { ...item.request, url: 'https://example.com/from-raw' }
    }));
    const dispatchedActions = [];
    const dispatch = jest.fn((action) => {
      if (typeof action === 'function') return action(dispatch, () => state);
      dispatchedActions.push(action);
      return action;
    });

    await toggleFileMode({ collectionUid: COLLECTION_UID, itemUid: ITEM_UID, desiredMode: false })(dispatch, () => state);

    expect(window.ipcRenderer.invoke).toHaveBeenCalledWith(
      'renderer:convert-to-json',
      expect.any(Object),
      'edited raw',
      'yml'
    );
    expect(dispatchedActions).toContainEqual(expect.objectContaining({
      type: 'collections/applyFileModeContent',
      payload: expect.objectContaining({ itemUid: ITEM_UID })
    }));
    expect(dispatchedActions.some((action) => action.type === 'collections/toggleCollectionFileMode')).toBe(true);
  });

  it('stops after three attempts when structured edits never settle', async () => {
    const state = makeState('http-request');
    const item = state.collections.collections[0].items[0];
    item.draft = { ...item, request: { ...item.request, url: 'https://example.com/edit-0' } };
    let edit = 0;
    let serializedItem;
    window.ipcRenderer.invoke.mockImplementation(async (channel, request) => {
      if (channel === 'renderer:stringify-request') {
        serializedItem = cloneDeep(request);
        edit += 1;
        item.draft.request = { ...item.draft.request, url: `https://example.com/edit-${edit}` };
        return `raw ${edit}`;
      }
      if (channel === 'renderer:convert-to-json') {
        return createValidParsedItem(serializedItem);
      }
      return undefined;
    });
    const dispatchedActions = [];
    const dispatch = jest.fn((action) => {
      if (typeof action === 'function') return action(dispatch, () => state);
      dispatchedActions.push(action);
      return action;
    });

    await toggleFileMode({ collectionUid: COLLECTION_UID, itemUid: ITEM_UID, desiredMode: true })(dispatch, () => state);

    expect(window.ipcRenderer.invoke.mock.calls.filter(([channel]) => channel === 'renderer:stringify-request')).toHaveLength(3);
    expect(dispatchedActions.some((action) => action.type === 'collections/toggleCollectionFileMode')).toBe(false);
  });

  it('does not recreate a draft cleared by a concurrent save', async () => {
    const state = makeState('http-request');
    const item = state.collections.collections[0].items[0];
    item.draft = { ...item, request: { ...item.request, url: 'https://example.com/edit' } };
    let finishMaterialization;
    window.ipcRenderer.invoke.mockImplementation((channel) => {
      if (channel === 'renderer:stringify-request') {
        return new Promise((resolve) => {
          finishMaterialization = resolve;
        });
      }
      return Promise.resolve();
    });
    const dispatchedActions = [];
    const dispatch = jest.fn((action) => {
      if (typeof action === 'function') return action(dispatch, () => state);
      dispatchedActions.push(action);
      return action;
    });

    const togglePromise = toggleFileMode({ collectionUid: COLLECTION_UID, itemUid: ITEM_UID, desiredMode: true })(dispatch, () => state);
    await Promise.resolve();
    item.draft = null;
    finishMaterialization('stale raw');
    await togglePromise;

    expect(dispatchedActions.some((action) => action.type === 'collections/updateFileContent')).toBe(false);
  });

  it('blocks structured saves and defers raw saves while File Mode preparation is pending', async () => {
    const state = makeState('http-request');
    const item = state.collections.collections[0].items[0];
    item.draft = { ...item, request: { ...item.request, url: 'https://example.com/edit' } };
    let finishMaterialization;
    window.ipcRenderer.invoke.mockImplementation((channel) => {
      if (channel === 'renderer:stringify-request') {
        return new Promise((resolve) => {
          finishMaterialization = resolve;
        });
      }
      return Promise.resolve();
    });
    const dispatch = jest.fn((action) => (
      typeof action === 'function' ? action(dispatch, () => state) : action
    ));

    const togglePromise = toggleFileMode({ collectionUid: COLLECTION_UID, itemUid: ITEM_UID, desiredMode: true })(dispatch, () => state);
    await Promise.resolve();

    await expect(saveRequest(ITEM_UID, COLLECTION_UID)(dispatch, () => state)).rejects.toThrow('finish preparing');
    let rawSaveSettled = false;
    const rawSave = saveFile('raw', ITEM_UID, COLLECTION_UID)(dispatch, () => state)
      .finally(() => {
        rawSaveSettled = true;
      });
    const rawSaveResult = rawSave.catch((error) => error);
    await Promise.resolve();
    expect(rawSaveSettled).toBe(false);

    dispatch(cancelFileModePreparation(COLLECTION_UID));
    finishMaterialization('cancelled raw');
    await togglePromise;
    expect((await rawSaveResult).message).toContain('finish preparing');
  });

  it.each(['http-request', 'graphql-request', 'grpc-request', 'ws-request', 'app'])(
    'parses and validates %s File Mode content before saving',
    async (type) => {
      const state = makeState(type);
      const item = state.collections.collections[0].items[0];
      const parsedItem = createValidParsedItem(transformRequestToSaveToFilesystem(item));
      window.ipcRenderer.invoke.mockImplementation(async (channel) => {
        if (channel === 'renderer:convert-to-json') return parsedItem;
        return undefined;
      });

      await saveFile('valid raw', item.uid, COLLECTION_UID)(jest.fn(), () => state);

      expect(window.ipcRenderer.invoke).toHaveBeenCalledWith(
        'renderer:convert-to-json',
        expect.any(Object),
        'valid raw',
        'yml'
      );
      expect(window.ipcRenderer.invoke).toHaveBeenCalledWith(
        'renderer:save-file',
        item.pathname,
        'valid raw'
      );
    }
  );

  it.each(['http-request', 'graphql-request', 'grpc-request', 'ws-request', 'app'])(
    'rejects invalid %s File Mode content before writing',
    async (type) => {
      const state = makeState(type);
      const item = state.collections.collections[0].items[0];
      const invalidParsedItem = createValidParsedItem(transformRequestToSaveToFilesystem(item));
      delete invalidParsedItem.name;
      window.ipcRenderer.invoke.mockImplementation(async (channel) => {
        if (channel === 'renderer:convert-to-json') return invalidParsedItem;
        return undefined;
      });

      await expect(saveFile('invalid raw', item.uid, COLLECTION_UID)(jest.fn(), () => state))
        .rejects.toThrow('name is required');
      expect(window.ipcRenderer.invoke.mock.calls.some(([channel]) => channel === 'renderer:save-file')).toBe(false);
    }
  );

  it('rejects transient requests from bulk save', async () => {
    const state = makeState('http-request');
    const transientItem = { ...state.collections.collections[0].items[0], isTransient: true };

    await expect(saveMultipleRequests([transientItem])(jest.fn(), () => state)).rejects.toThrow(
      'Transient requests must be saved individually'
    );
    expect(window.ipcRenderer.invoke).not.toHaveBeenCalled();
  });

  it('uses authoritative raw content for bulk saves after leaving File Mode', async () => {
    const state = makeState('http-request');
    const item = state.collections.collections[0].items[0];
    item.collectionUid = COLLECTION_UID;
    item.draft = { ...item, raw: 'authoritative raw edit' };
    item.draft.rawStructuredFingerprint = getRequestFileModeFingerprint(item);
    window.ipcRenderer.invoke.mockImplementation(async (channel) => {
      if (channel === 'renderer:convert-to-json') {
        const parsed = cloneDeep(transformRequestToSaveToFilesystem(item));
        return refreshUidsInItem(parsed);
      }
      return undefined;
    });
    const dispatch = jest.fn((action) => (
      typeof action === 'function' ? action(dispatch, () => state) : action
    ));

    await saveMultipleRequests([item])(dispatch, () => state);

    expect(window.ipcRenderer.invoke).toHaveBeenCalledWith(
      'renderer:save-file',
      item.pathname,
      'authoritative raw edit'
    );
    expect(window.ipcRenderer.invoke.mock.calls.some(([channel]) => channel === 'renderer:save-multiple-requests')).toBe(false);
  });

  it('holds structured bulk-save locks until every raw and structured save settles', async () => {
    const state = makeState('http-request');
    const structuredItem = createValidParsedItem(state.collections.collections[0].items[0]);
    structuredItem.uid = 's'.repeat(21);
    structuredItem.pathname = '/collection/structured.yml';
    structuredItem.collectionUid = COLLECTION_UID;
    const rawItem = createValidParsedItem(state.collections.collections[0].items[0]);
    rawItem.uid = 'r'.repeat(21);
    rawItem.pathname = '/collection/raw.yml';
    rawItem.collectionUid = COLLECTION_UID;
    rawItem.draft = { ...rawItem, raw: 'invalid authored raw' };
    rawItem.draft.rawStructuredFingerprint = getRequestFileModeFingerprint(rawItem);
    state.collections.collections[0].items = [structuredItem, rawItem];

    let finishStructuredSave;
    window.ipcRenderer.invoke.mockImplementation((channel) => {
      if (channel === 'renderer:save-multiple-requests') {
        return new Promise((resolve) => {
          finishStructuredSave = resolve;
        });
      }
      if (channel === 'renderer:convert-to-json') {
        return Promise.reject(new Error('invalid raw'));
      }
      return Promise.resolve();
    });
    const dispatch = jest.fn((action) => (
      typeof action === 'function' ? action(dispatch, () => state) : action
    ));

    const bulkSave = saveMultipleRequests([structuredItem, rawItem])(dispatch, () => state);
    await Promise.resolve();
    await expect(saveRequest(structuredItem.uid, COLLECTION_UID)(dispatch, () => state))
      .rejects.toThrow('already in progress');

    finishStructuredSave();
    await expect(bulkSave).rejects.toThrow('invalid raw');
  });

  it('releases structured bulk-save locks after a synchronous IPC failure', async () => {
    const state = makeState('http-request');
    const structuredItem = createValidParsedItem(state.collections.collections[0].items[0]);
    structuredItem.uid = 's'.repeat(21);
    structuredItem.pathname = '/collection/structured.yml';
    structuredItem.collectionUid = COLLECTION_UID;
    state.collections.collections[0].items = [structuredItem];
    window.ipcRenderer.invoke
      .mockImplementationOnce(() => {
        throw new Error('synchronous IPC failure');
      })
      .mockResolvedValueOnce(undefined);
    const dispatch = jest.fn((action) => (
      typeof action === 'function' ? action(dispatch, () => state) : action
    ));

    await expect(saveMultipleRequests([structuredItem])(dispatch, () => state))
      .rejects.toThrow('synchronous IPC failure');
    await expect(saveMultipleRequests([structuredItem])(dispatch, () => state))
      .resolves.toBeUndefined();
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
