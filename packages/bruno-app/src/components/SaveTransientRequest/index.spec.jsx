import '@testing-library/jest-dom';
import React from 'react';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mockCloseTabs = jest.fn();
const mockMountCollection = jest.fn();
const mockOpenMultipleCollections = jest.fn();
const mockSchemaValidate = jest.fn();
const mockIpcInvoke = jest.fn();
const mockToastError = jest.fn();
const mockToastSuccess = jest.fn();
const mockUuid = jest.fn(() => 'open-task-uid');
const mockTransformRequestToSaveToFilesystem = jest.fn();
const mockHasRequestFileModeRawProvenance = jest.fn();

jest.mock('components/Modal', () => ({ children, hideClose, handleCancel, canClose }) => (
  <div>
    {!hideClose && (
      <button
        type="button"
        data-testid="modal-close-button"
        onClick={() => canClose?.({ type: 'icon' }) !== false && handleCancel?.({ type: 'icon' })}
      >
        Close
      </button>
    )}
    {children}
  </div>
));

jest.mock('components/SearchInput', () => ({ searchText, setSearchText }) => (
  <input aria-label="Search" value={searchText} onChange={(event) => setSearchText(event.target.value)} />
));
jest.mock('components/PathDisplay/index', () => () => null);
jest.mock('components/Help', () => ({ children }) => <>{children}</>);
jest.mock('./StyledWrapper', () => ({ children }) => <div>{children}</div>);
jest.mock('./FolderBreadcrumbs', () => ({ collectionName }) => <span>{collectionName}</span>);
jest.mock('./CollectionListItem', () => ({ collectionName, onSelect, isSelected }) => (
  <button type="button" aria-pressed={isSelected} onClick={onSelect}>{collectionName}</button>
));
jest.mock('ui/Button', () => ({ children, icon, color, variant, rounded, ...props }) => (
  <button {...props}>{icon}{children}</button>
));

const mockFolderTree = {
  currentFolders: [],
  breadcrumbs: [],
  selectedFolderUid: null,
  navigateIntoFolder: jest.fn(),
  navigateToRoot: jest.fn(),
  navigateToBreadcrumb: jest.fn(),
  getCurrentParentFolder: jest.fn(() => null),
  getCurrentSelectedFolder: jest.fn(() => null),
  reset: jest.fn(),
  isAtRoot: true
};
jest.mock('hooks/useCollectionFolderTree', () => () => mockFolderTree);

jest.mock('providers/ReduxStore/slices/app', () => {
  const actionCreator = (type) => Object.assign(
    (payload) => ({ type, payload }),
    { type, match: (action) => action.type === type }
  );
  return {
    insertTaskIntoQueue: actionCreator('app/insertTaskIntoQueue'),
    removeAllTasksFromQueue: actionCreator('app/removeAllTasksFromQueue'),
    removeTaskFromQueue: actionCreator('app/removeTaskFromQueue')
  };
});
jest.mock('providers/ReduxStore/slices/collections', () => {
  const actionCreator = (type) => Object.assign(
    (payload) => ({ type, payload }),
    { type, match: (action) => action.type === type }
  );
  return {
    collectionAddFileEvent: actionCreator('collections/collectionAddFileEvent'),
    collectionChangeFileEvent: actionCreator('collections/collectionChangeFileEvent'),
    collectionLoadedFromTree: actionCreator('collections/collectionLoadedFromTree'),
    removeSaveTransientRequestModal: actionCreator('collections/removeSaveTransientRequestModal'),
    restoreDuplicatedRequest: actionCreator('collections/restoreDuplicatedRequest'),
    restoreTransientRequest: actionCreator('collections/restoreTransientRequest'),
    updateCollectionMountStatus: actionCreator('collections/updateCollectionMountStatus')
  };
});
jest.mock('providers/ReduxStore/slices/collections/actions', () => ({
  newFolder: jest.fn(() => () => Promise.resolve()),
  closeTabs: (...args) => mockCloseTabs(...args),
  mountCollection: (...args) => mockMountCollection(...args),
  openMultipleCollections: (...args) => mockOpenMultipleCollections(...args),
  createCollection: jest.fn(() => () => Promise.resolve()),
  browseDirectory: jest.fn(() => () => Promise.resolve()),
  isFileModePreparationPending: jest.fn(() => false)
}));

jest.mock('utils/collections', () => {
  const flatten = (items = []) => items.flatMap((item) => [item, ...(item.items ? flatten(item.items) : [])]);
  return {
    transformRequestToSaveToFilesystem: (...args) => mockTransformRequestToSaveToFilesystem(...args),
    findCollectionByUid: (collections, uid) => collections.find((collection) => collection.uid === uid),
    findItemInCollection: (collection, uid) => flatten(collection?.items).find((item) => item.uid === uid),
    findItemInCollectionByPathname: (collection, pathname) => flatten(collection?.items).find((item) => item.pathname === pathname),
    areItemsLoading: (collection) => Boolean(collection?.isLoading),
    isItemAFolder: (item) => item?.type === 'folder',
    isItemARequest: (item) => item?.type?.endsWith('-request'),
    hasRequestFileModeRawProvenance: (...args) => mockHasRequestFileModeRawProvenance(...args),
    needsRequestFileModeMaterialization: () => false
  };
});
jest.mock('utils/common', () => ({ uuid: () => mockUuid() }));

jest.mock('@usebruno/schema', () => ({
  itemSchema: { validate: (...args) => mockSchemaValidate(...args) }
}));

jest.mock('react-hot-toast', () => ({
  __esModule: true,
  default: { error: (...args) => mockToastError(...args), success: (...args) => mockToastSuccess(...args) }
}));

import SaveTransientRequest from './index';
import { OPEN_REQUEST_TASK_ACK_TIMEOUT } from 'providers/ReduxStore/middlewares/tasks/middleware';
import {
  settleTaskLifecycle,
  taskTerminalStatus
} from 'providers/ReduxStore/middlewares/tasks/utils';

const createDeferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
};

const makeItem = () => ({
  uid: 'request-1',
  pathname: '/tmp/transient/request-1.yml',
  name: 'Draft request',
  type: 'http-request',
  seq: 1,
  request: { url: 'https://example.com' },
  settings: {},
  examples: []
});

const makeCollection = (item = makeItem()) => ({
  uid: 'source-collection',
  name: 'Source',
  pathname: '/source',
  mountStatus: 'mounted',
  format: 'yml',
  items: [item]
});

const makeState = ({ scratch = false, sourceFormat = 'yml', itemOverrides = {} } = {}) => {
  const item = { ...makeItem(), ...itemOverrides };
  const collection = makeCollection(item);
  collection.format = sourceFormat;
  return {
    item,
    collection,
    state: {
      app: {
        preferences: { general: { defaultLocation: '' } },
        taskQueue: [],
        armedTaskUids: [],
        armedTaskTimeouts: []
      },
      collections: {
        collections: [collection],
        tempDirectories: { [collection.uid]: '/tmp/source-mount' }
      },
      workspaces: {
        activeWorkspaceUid: 'workspace-a',
        workspaces: [{
          uid: 'workspace-a',
          pathname: '/workspace-a',
          type: 'collection',
          scratchCollectionUid: scratch ? collection.uid : 'scratch-collection',
          collections: scratch
            ? [{ name: 'Target', path: '/target' }]
            : [{ name: collection.name, path: collection.pathname }]
        }]
      }
    }
  };
};

const reducer = (state, action) => {
  if (action.type === 'app/insertTaskIntoQueue') {
    return { ...state, app: { ...state.app, taskQueue: [...state.app.taskQueue, action.payload] } };
  }
  if (action.type === 'app/removeTaskFromQueue') {
    return {
      ...state,
      app: { ...state.app, taskQueue: state.app.taskQueue.filter((task) => task.uid !== action.payload.taskUid) }
    };
  }
  if (action.type === 'tasks/cancelTask') {
    return {
      ...state,
      app: { ...state.app, taskQueue: state.app.taskQueue.filter((task) => task.uid !== action.payload.taskUid) }
    };
  }
  if (action.type === 'tasks/armOpenRequestTaskTimeout') {
    return {
      ...state,
      app: {
        ...state.app,
        armedTaskUids: [...state.app.armedTaskUids, action.payload.taskUid],
        armedTaskTimeouts: [...state.app.armedTaskTimeouts, action.payload.acknowledgementTimeoutMs]
      }
    };
  }
  if (action.type === 'test/addCollection') {
    return {
      ...state,
      collections: {
        ...state.collections,
        collections: [...state.collections.collections, action.payload]
      }
    };
  }
  if (action.type === 'test/collectionMounted') {
    return {
      ...state,
      collections: {
        ...state.collections,
        collections: state.collections.collections.map((collection) => collection.uid === action.payload.uid
          ? { ...collection, mountStatus: 'mounted' }
          : collection),
        tempDirectories: {
          ...state.collections.tempDirectories,
          [action.payload.uid]: action.payload.tempDirectory
        }
      }
    };
  }
  return state;
};

const settleTaskLifecycleMiddleware = () => (next) => (action) => {
  const result = next(action);
  if (action.type === 'tasks/armOpenRequestTaskTimeout') {
    settleTaskLifecycle(action.payload, taskTerminalStatus.ACKNOWLEDGED);
  } else if (action.type === 'tasks/cancelTask') {
    settleTaskLifecycle(
      action.payload,
      action.payload.status === taskTerminalStatus.INVALIDATED
        ? taskTerminalStatus.INVALIDATED
        : taskTerminalStatus.CANCELLED,
      action.payload.reason
    );
  }
  return result;
};

const renderRequest = ({ scratch = false, duplicate = false, sourceFormat = 'yml', itemOverrides = {} } = {}) => {
  const fixture = makeState({ scratch, sourceFormat, itemOverrides });
  const store = configureStore({
    reducer,
    preloadedState: fixture.state,
    middleware: (getDefaultMiddleware) => getDefaultMiddleware().concat(settleTaskLifecycleMiddleware)
  });
  const onClose = jest.fn();
  const request = (
    <SaveTransientRequest
      item={fixture.item}
      collection={fixture.collection}
      isOpen
      onClose={onClose}
    />
  );
  render(
    <Provider store={store}>
      {request}
      {duplicate ? request : null}
    </Provider>
  );
  return { ...fixture, store, onClose };
};

beforeEach(() => {
  mockTransformRequestToSaveToFilesystem.mockReset();
  mockTransformRequestToSaveToFilesystem.mockImplementation((item) => {
    const transformedItem = { ...(item.draft || item) };
    delete transformedItem.draft;
    delete transformedItem.raw;
    return transformedItem;
  });
  mockHasRequestFileModeRawProvenance.mockReset();
  mockHasRequestFileModeRawProvenance.mockReturnValue(false);
  mockSchemaValidate.mockResolvedValue(undefined);
  mockCloseTabs.mockImplementation(() => () => Promise.resolve());
  mockMountCollection.mockImplementation(({ collectionUid }) => (dispatch) => {
    dispatch({
      type: 'test/collectionMounted',
      payload: { uid: collectionUid, tempDirectory: `/tmp/${collectionUid}-mount` }
    });
    return Promise.resolve(`/tmp/${collectionUid}-mount`);
  });
  mockOpenMultipleCollections.mockImplementation((paths) => () => Promise.resolve({ opened: paths, failed: [], invalid: [] }));
  mockIpcInvoke.mockImplementation((channel, payload) => {
    if (channel === 'renderer:validate-transient-save-target') {
      return Promise.resolve({
        saveToken: 'save-token',
        targetPathname: `${payload.targetDirname}/${payload.targetFilename}`
      });
    }
    if (channel === 'renderer:save-transient-request') {
      return Promise.resolve({ newPathname: `${payload.targetDirname}/${payload.targetFilename}` });
    }
    return Promise.resolve({});
  });
  window.ipcRenderer = { invoke: mockIpcInvoke };
  mockToastError.mockReset();
  mockToastSuccess.mockReset();
});

describe('SaveTransientRequest', () => {
  test('keeps the module-wide lock across duplicate modal instances', async () => {
    const saveDeferred = createDeferred();
    mockIpcInvoke.mockImplementation((channel, payload) => {
      if (channel === 'renderer:validate-transient-save-target') {
        return Promise.resolve({
          saveToken: 'save-token',
          targetPathname: `${payload.targetDirname}/${payload.targetFilename}`
        });
      }
      if (channel === 'renderer:save-transient-request') return saveDeferred.promise;
      return Promise.resolve({});
    });
    renderRequest({ duplicate: true });

    const submitButtons = screen.getAllByTestId('save-transient-request-submit');
    fireEvent.click(submitButtons[0]);
    fireEvent.click(submitButtons[1]);

    await waitFor(() => expect(mockIpcInvoke).toHaveBeenCalledWith(
      'renderer:save-transient-request',
      expect.any(Object)
    ));
    expect(mockIpcInvoke.mock.calls.filter(([channel]) => channel === 'renderer:save-transient-request')).toHaveLength(1);

    await act(async () => saveDeferred.resolve({ newPathname: '/source/Draft request.yml' }));
    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledTimes(1));
  });

  test('queues the scoped open task only after target preflight succeeds', async () => {
    const preflight = createDeferred();
    const save = createDeferred();
    mockIpcInvoke.mockImplementation((channel, payload) => {
      if (channel === 'renderer:validate-transient-save-target') return preflight.promise;
      if (channel === 'renderer:save-transient-request') return save.promise;
      return Promise.resolve({});
    });
    const { store } = renderRequest();

    fireEvent.click(screen.getByTestId('save-transient-request-submit'));
    await waitFor(() => expect(mockIpcInvoke).toHaveBeenCalledWith('renderer:validate-transient-save-target', {
      targetDirname: '/source',
      targetFilename: 'Draft request.yml',
      workspacePath: '/workspace-a',
      workspaceUid: 'workspace-a'
    }));
    expect(store.getState().app.taskQueue).toHaveLength(0);
    expect(mockIpcInvoke.mock.calls.some(([channel]) => channel === 'renderer:save-transient-request')).toBe(false);

    await act(async () => preflight.resolve({
      saveToken: 'one-shot-save-token',
      targetPathname: '/source/Draft request.yml'
    }));
    await waitFor(() => expect(store.getState().app.taskQueue).toHaveLength(1));
    expect(store.getState().app.taskQueue[0]).toMatchObject({
      type: 'OPEN_REQUEST',
      collectionUid: 'source-collection',
      collectionPathname: '/source',
      workspaceUid: 'workspace-a',
      workspacePathname: '/workspace-a',
      mountGeneration: '/tmp/source-mount'
    });
    await waitFor(() => expect(mockIpcInvoke).toHaveBeenCalledWith(
      'renderer:save-transient-request',
      expect.objectContaining({
        saveToken: 'one-shot-save-token',
        workspacePath: '/workspace-a',
        workspaceUid: 'workspace-a'
      })
    ));
    expect(mockIpcInvoke.mock.calls.filter(([channel]) => channel === 'renderer:save-transient-request')).toHaveLength(1);
    expect(store.getState().app.armedTaskUids).toEqual([]);

    await act(async () => save.resolve({}));
    await waitFor(() => expect(store.getState().app.armedTaskUids).toEqual(['open-task-uid']));
    expect(store.getState().app.armedTaskTimeouts).toEqual([OPEN_REQUEST_TASK_ACK_TIMEOUT]);
  });

  test('rolls back the queued task when save IPC rejects', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockIpcInvoke.mockImplementation((channel, payload) => {
      if (channel === 'renderer:validate-transient-save-target') {
        return Promise.resolve({
          saveToken: 'save-token',
          targetPathname: `${payload.targetDirname}/${payload.targetFilename}`
        });
      }
      if (channel === 'renderer:save-transient-request') return Promise.reject(new Error('disk error'));
      return Promise.resolve({});
    });
    const { store, onClose } = renderRequest();

    fireEvent.click(screen.getByTestId('save-transient-request-submit'));

    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith('Failed to save request'));
    expect(store.getState().app.taskQueue).toHaveLength(0);
    expect(mockCloseTabs).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  test('preserves detached duplicate raw while sending target metadata separately', async () => {
    const rawContent = '# preserved comment\nmeta:\n  name: Original tokens\n  seq: 41\n';
    mockHasRequestFileModeRawProvenance.mockReturnValue(true);
    renderRequest({
      itemOverrides: {
        isTransient: true,
        _duplicateRawMetadataDetached: true,
        hasFileModeDraft: true,
        draft: {
          ...makeItem(),
          isTransient: true,
          raw: rawContent,
          _duplicateRawMetadataDetached: true,
          rawStructuredContentFingerprint: 'source-content-fingerprint'
        }
      }
    });

    fireEvent.click(screen.getByTestId('save-transient-request-submit'));

    await waitFor(() => expect(mockIpcInvoke).toHaveBeenCalledWith(
      'renderer:save-transient-request',
      expect.objectContaining({
        rawContent,
        request: expect.objectContaining({
          name: 'Draft request',
          seq: 1
        }),
        saveToken: 'save-token',
        workspacePath: '/workspace-a',
        workspaceUid: 'workspace-a'
      })
    ));
    expect(mockTransformRequestToSaveToFilesystem).toHaveBeenCalledWith(expect.objectContaining({
      draft: expect.objectContaining({
        name: 'Draft request',
        seq: 1
      })
    }));
    expect(mockIpcInvoke.mock.calls.some(([channel]) => channel === 'renderer:convert-to-json')).toBe(false);
  });

  test('does not send raw content without authored raw provenance', async () => {
    renderRequest({
      itemOverrides: {
        isTransient: true,
        draft: { ...makeItem(), isTransient: true, raw: 'generated raw content' }
      }
    });

    fireEvent.click(screen.getByTestId('save-transient-request-submit'));

    await waitFor(() => expect(mockIpcInvoke).toHaveBeenCalledWith(
      'renderer:save-transient-request',
      expect.not.objectContaining({ rawContent: expect.anything() })
    ));
  });

  test('fails before preflight when authored raw fidelity cannot be proven', async () => {
    mockHasRequestFileModeRawProvenance.mockReturnValue(true);
    mockTransformRequestToSaveToFilesystem.mockImplementation(() => {
      throw new Error('Authored File Mode content cannot be saved without losing structured changes');
    });
    const { store } = renderRequest({
      itemOverrides: {
        isTransient: true,
        hasFileModeDraft: true,
        draft: { ...makeItem(), isTransient: true, raw: 'authored raw content' }
      }
    });

    fireEvent.click(screen.getByTestId('save-transient-request-submit'));

    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith(
      'File Mode content cannot be saved because structured changes would be lost. Reopen File Mode and try again.'
    ));
    expect(mockIpcInvoke).not.toHaveBeenCalled();
    expect(store.getState().app.taskQueue).toHaveLength(0);
    expect(mockCloseTabs).not.toHaveBeenCalled();
  });

  test('rejects BRU authoritative raw Save As to YML before inactive body content can be dropped', async () => {
    const openDeferred = createDeferred();
    mockOpenMultipleCollections.mockImplementation(() => () => openDeferred.promise);
    mockHasRequestFileModeRawProvenance.mockReturnValue(true);
    const raw = 'body:json {\n  {}\n}\n\nbody:xml {\n  <retain-me />\n}\n';
    const { store } = renderRequest({
      scratch: true,
      sourceFormat: 'bru',
      itemOverrides: {
        pathname: '/tmp/transient/request-1.bru',
        isTransient: true,
        hasFileModeDraft: true,
        draft: {
          ...makeItem(),
          pathname: '/tmp/transient/request-1.bru',
          isTransient: true,
          raw,
          request: {
            url: 'https://example.com',
            body: { mode: 'json', json: '{}', xml: '<retain-me />' }
          }
        }
      }
    });

    fireEvent.click(screen.getByRole('button', { name: 'Target' }));
    const targetCollection = {
      uid: 'yml-target',
      name: 'Target',
      pathname: '/target',
      mountStatus: 'unmounted',
      format: 'yml',
      brunoConfig: { name: 'Target' },
      items: []
    };
    act(() => store.dispatch({ type: 'test/addCollection', payload: targetCollection }));
    await act(async () => openDeferred.resolve({ opened: ['/target'], failed: [], invalid: [] }));
    await waitFor(() => expect(screen.getByTestId('save-transient-request-submit')).toBeInTheDocument());

    fireEvent.click(screen.getByTestId('save-transient-request-submit'));

    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith(
      'File Mode content must be saved to a collection with the same format'
    ));
    expect(mockIpcInvoke).not.toHaveBeenCalled();
    expect(mockCloseTabs).not.toHaveBeenCalled();
  });

  test('opens an absent workspace collection before mounting its real Redux UID', async () => {
    const openDeferred = createDeferred();
    mockOpenMultipleCollections.mockImplementation(() => () => openDeferred.promise);
    const { store } = renderRequest({ scratch: true });

    fireEvent.click(screen.getByRole('button', { name: 'Target' }));

    expect(mockOpenMultipleCollections).toHaveBeenCalledWith(['/target'], {
      workspacePath: '/workspace-a',
      silent: true
    });
    expect(mockMountCollection).not.toHaveBeenCalled();

    const targetCollection = {
      uid: 'real-target-uid',
      name: 'Target',
      pathname: '/target',
      mountStatus: 'unmounted',
      format: 'yml',
      brunoConfig: { name: 'Target' },
      items: []
    };
    act(() => store.dispatch({ type: 'test/addCollection', payload: targetCollection }));
    await act(async () => openDeferred.resolve({ opened: ['/target'], failed: [], invalid: [] }));

    await waitFor(() => expect(mockMountCollection).toHaveBeenCalledWith(expect.objectContaining({
      collectionUid: 'real-target-uid',
      collectionPathname: '/target',
      workspacePathname: '/workspace-a'
    })));
    await waitFor(() => expect(screen.getByTestId('save-transient-request-submit')).toBeInTheDocument());
    expect(mockMountCollection.mock.calls[0][0].collectionUid).not.toMatch(/^pending-/);
  });
});
