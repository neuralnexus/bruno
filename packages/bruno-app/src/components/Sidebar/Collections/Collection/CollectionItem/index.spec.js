import React from 'react';
import { act, render } from '@testing-library/react';
import { useDispatch, useSelector, useStore } from 'react-redux';
import { saveRequest } from 'providers/ReduxStore/slices/collections/actions';
import { insertTaskIntoQueue } from 'providers/ReduxStore/slices/app';
import {
  armOpenRequestTaskTimeout,
  cancelTask,
  settleTaskLifecycle,
  taskTerminalStatus
} from 'providers/ReduxStore/middlewares/tasks/utils';
import CollectionItem from './index';

let mockCreateExampleModalProps;

jest.mock('react-redux', () => ({
  useDispatch: jest.fn(),
  useSelector: jest.fn(),
  useStore: jest.fn()
}));
jest.mock('react-dnd', () => ({
  useDrag: () => [{ isDragging: false }, jest.fn(), jest.fn()],
  useDrop: () => [{ isOver: false, canDrop: false }, jest.fn()]
}));
jest.mock('react-dnd-html5-backend', () => ({ getEmptyImage: jest.fn() }));
jest.mock('providers/ReduxStore/slices/tabs', () => ({
  addTab: jest.fn((payload) => ({ type: 'test/add-tab', payload })),
  focusTab: jest.fn((payload) => ({ type: 'test/focus-tab', payload })),
  makeTabPermanent: jest.fn((payload) => ({ type: 'test/make-permanent', payload }))
}));
jest.mock('providers/ReduxStore/slices/collections/actions', () => ({
  handleCollectionItemDrop: jest.fn(),
  pasteItem: jest.fn(),
  saveRequest: jest.fn(() => ({ type: 'test/save-request' })),
  sendRequest: jest.fn(),
  showInFolder: jest.fn()
}));
jest.mock('providers/ReduxStore/slices/collections', () => ({
  addResponseExample: jest.fn((payload) => ({ type: 'test/add-response-example', payload })),
  toggleCollectionItem: jest.fn((payload) => ({ type: 'test/toggle-item', payload }))
}));
jest.mock('providers/ReduxStore/slices/app', () => ({
  copyRequest: jest.fn((payload) => ({ type: 'test/copy-request', payload })),
  insertTaskIntoQueue: jest.fn((payload) => ({ type: 'test/queue-task', payload })),
  setFocusedSidebarPath: jest.fn((payload) => ({ type: 'test/focus-sidebar', payload }))
}));
jest.mock('src/selectors/tab', () => ({
  getTabUidForItem: () => () => null,
  isTabForItemActive: () => () => false,
  isTabForItemPresent: () => () => false
}), { virtual: true });
jest.mock('utils/tabs', () => ({
  isItemAFolder: (item) => item.type === 'folder',
  isItemARequest: (item) => item.type?.endsWith('-request'),
  scrollToTheActiveTab: jest.fn()
}));
jest.mock('utils/collections/search', () => ({
  doesFolderHaveItemsMatchSearchText: jest.fn(() => true),
  doesRequestMatchSearchText: jest.fn(() => true)
}));
jest.mock('utils/collections/index', () => ({
  canCollectionItemBeDropped: jest.fn(() => false),
  determineCollectionItemDrop: jest.fn(() => null),
  findParentItemInCollection: jest.fn(() => null),
  getDefaultRequestPaneTab: jest.fn(() => 'params'),
  getInitialExampleName: jest.fn(() => 'Example 1')
}));
jest.mock('utils/collections/emptyStateRequest', () => ({ createEmptyStateMenuItems: () => [] }));
jest.mock('utils/common', () => ({
  sortByNameThenSequence: (items) => items,
  uuid: jest.fn(() => 'created-example')
}));
jest.mock('utils/beta-features', () => ({
  BETA_FEATURES: { MOCK_SERVER: 'mock-server' },
  useBetaFeature: () => false
}));
jest.mock('components/Sidebar/SidebarAccordionContext', () => ({
  useSidebarAccordion: () => ({ dropdownContainerRef: { current: null } })
}));
jest.mock('hooks/useKeybinding', () => jest.fn());
jest.mock('components/ResponseExample/CreateExampleModal', () => (props) => {
  mockCreateExampleModalProps = props;
  return null;
});
jest.mock('ui/MenuDropdown', () => ({ children }) => children);
jest.mock('ui/ActionIcon', () => ({ children }) => children);
jest.mock('./StyledWrapper', () => ({ children }) => <div>{children}</div>);
jest.mock('./CollectionItemIcon', () => () => null);
jest.mock('./ExampleItem', () => () => null);
jest.mock('components/Sidebar/NewRequest', () => () => null);
jest.mock('components/Sidebar/NewFolder', () => () => null);
jest.mock('components/Sidebar/NewApp', () => () => null);
jest.mock('./RenameCollectionItem', () => () => null);
jest.mock('./CloneCollectionItem', () => () => null);
jest.mock('./DeleteCollectionItem', () => () => null);
jest.mock('./IgnoreCollectionItem', () => () => null);
jest.mock('./RunCollectionItem', () => () => null);
jest.mock('./GenerateCodeItem', () => () => null);
jest.mock('./CollectionItemInfo/index', () => () => null);
jest.mock('components/ResponsePane/NetworkError/index', () => () => null);
jest.mock('utils/terminal', () => ({ openDevtoolsAndSwitchToTerminal: jest.fn() }));
jest.mock('react-hot-toast', () => ({
  custom: jest.fn(),
  error: jest.fn(),
  success: jest.fn()
}));

const item = {
  uid: 'request',
  name: 'Request',
  pathname: '/collections/demo/request.bru',
  type: 'http-request',
  depth: 0,
  items: [],
  examples: []
};
const collection = {
  uid: 'collection',
  pathname: '/collections/demo',
  mountGeneration: 13,
  items: [item]
};

const makeState = (activeWorkspaceUid) => ({
  app: {
    clipboard: { hasCopiedItems: false },
    isDragging: false,
    preferences: {}
  },
  tabs: { activeTabUid: null, tabs: [] },
  workspaces: {
    activeWorkspaceUid,
    workspaces: [
      { uid: 'workspace-a', pathname: '/workspaces/a', collections: [{ path: collection.pathname }] },
      { uid: 'workspace-b', pathname: '/workspaces/b', collections: [{ path: collection.pathname }] }
    ]
  },
  collections: { collections: [collection] }
});

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
};

describe('CollectionItem create-example task scope', () => {
  it('queues before save and cancels after the workspace changes during save', async () => {
    let state = makeState('workspace-a');
    const save = deferred();
    const dispatch = jest.fn((action) => {
      if (action.type === cancelTask.type) {
        settleTaskLifecycle(action.payload, taskTerminalStatus.INVALIDATED, action.payload.reason);
      }
      return action.type === 'test/save-request' ? save.promise : action;
    });
    useDispatch.mockReturnValue(dispatch);
    useSelector.mockImplementation((selector) => selector(state));
    useStore.mockReturnValue({ getState: () => state });

    render(
      <CollectionItem
        item={item}
        collectionUid={collection.uid}
        collectionPathname={collection.pathname}
      />
    );

    let createExample;
    act(() => {
      createExample = mockCreateExampleModalProps.onSave('Created example');
    });
    expect(saveRequest).toHaveBeenCalledWith(item.uid, collection.uid, true);
    expect(insertTaskIntoQueue).toHaveBeenCalledTimes(1);
    expect(insertTaskIntoQueue.mock.invocationCallOrder[0]).toBeLessThan(saveRequest.mock.invocationCallOrder[0]);

    state = makeState('workspace-b');
    await act(async () => {
      save.resolve();
      await createExample;
    });

    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      type: cancelTask.type,
      payload: expect.objectContaining({ status: taskTerminalStatus.INVALIDATED })
    }));
    expect(dispatch.mock.calls.some(([action]) => action.type === armOpenRequestTaskTimeout.type)).toBe(false);
  });

  it('does not arm when a synchronous watcher event acknowledges during save', async () => {
    const state = makeState('workspace-a');
    const dispatch = jest.fn((action) => {
      if (action.type === 'test/save-request') {
        const queuedTask = insertTaskIntoQueue.mock.calls[0][0];
        settleTaskLifecycle(
          { lifecycleId: queuedTask.taskLifecycleId },
          taskTerminalStatus.ACKNOWLEDGED
        );
        return Promise.resolve();
      }
      return action;
    });
    useDispatch.mockReturnValue(dispatch);
    useSelector.mockImplementation((selector) => selector(state));
    useStore.mockReturnValue({ getState: () => state });
    render(
      <CollectionItem
        item={item}
        collectionUid={collection.uid}
        collectionPathname={collection.pathname}
      />
    );

    await act(async () => mockCreateExampleModalProps.onSave('Created example'));

    expect(insertTaskIntoQueue.mock.invocationCallOrder[0]).toBeLessThan(saveRequest.mock.invocationCallOrder[0]);
    expect(dispatch.mock.calls.some(([action]) => action.type === armOpenRequestTaskTimeout.type)).toBe(false);
    expect(dispatch.mock.calls.some(([action]) => action.type === cancelTask.type)).toBe(false);
  });

  it('cancels the queued task when save fails', async () => {
    const state = makeState('workspace-a');
    const writeError = new Error('save failed');
    const dispatch = jest.fn((action) => {
      if (action.type === cancelTask.type) {
        settleTaskLifecycle(action.payload, taskTerminalStatus.CANCELLED, action.payload.reason);
      }
      return action.type === 'test/save-request' ? Promise.reject(writeError) : action;
    });
    useDispatch.mockReturnValue(dispatch);
    useSelector.mockImplementation((selector) => selector(state));
    useStore.mockReturnValue({ getState: () => state });
    render(
      <CollectionItem
        item={item}
        collectionUid={collection.uid}
        collectionPathname={collection.pathname}
      />
    );

    await act(async () => {
      await expect(mockCreateExampleModalProps.onSave('Created example')).rejects.toBe(writeError);
    });

    expect(insertTaskIntoQueue.mock.invocationCallOrder[0]).toBeLessThan(saveRequest.mock.invocationCallOrder[0]);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: cancelTask.type }));
    expect(dispatch.mock.calls.some(([action]) => action.type === armOpenRequestTaskTimeout.type)).toBe(false);
  });
});
