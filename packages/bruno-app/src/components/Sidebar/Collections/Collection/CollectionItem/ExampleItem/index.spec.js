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
import ExampleItem from './index';

let mockMenuItems;

jest.mock('react-redux', () => ({
  useDispatch: jest.fn(),
  useSelector: jest.fn(),
  useStore: jest.fn()
}));
jest.mock('providers/ReduxStore/slices/tabs', () => ({
  addTab: jest.fn((payload) => ({ type: 'test/add-tab', payload })),
  makeTabPermanent: jest.fn((payload) => ({ type: 'test/make-permanent', payload }))
}));
jest.mock('providers/ReduxStore/slices/collections', () => ({
  cloneResponseExample: jest.fn((payload) => ({ type: 'test/clone-example', payload })),
  updateResponseExample: jest.fn((payload) => ({ type: 'test/update-example', payload }))
}));
jest.mock('providers/ReduxStore/slices/collections/actions', () => ({
  saveRequest: jest.fn(() => ({ type: 'test/save-request' }))
}));
jest.mock('providers/ReduxStore/slices/app', () => ({
  insertTaskIntoQueue: jest.fn((payload) => ({ type: 'test/queue-task', payload }))
}));
jest.mock('utils/common', () => ({ uuid: jest.fn(() => 'cloned-example') }));
jest.mock('components/Sidebar/SidebarAccordionContext', () => ({
  useSidebarAccordion: () => ({ dropdownContainerRef: { current: null } })
}));
jest.mock('ui/MenuDropdown', () => {
  const React = require('react');
  return React.forwardRef(({ items, children }, ref) => {
    mockMenuItems = items;
    return <div ref={ref}>{children}</div>;
  });
});
jest.mock('ui/ActionIcon', () => ({ children }) => children);
jest.mock('components/Modal', () => () => null);
jest.mock('./DeleteResponseExampleModal', () => () => null);
jest.mock('../GenerateCodeItem', () => () => null);
jest.mock('components/Icons/ExampleIcon', () => () => null);
jest.mock('./StyledWrapper', () => {
  const React = require('react');
  return React.forwardRef(({ children }, ref) => <div ref={ref}>{children}</div>);
});

const collection = {
  uid: 'collection',
  pathname: '/collections/demo',
  mountGeneration: 11
};

const makeState = (activeWorkspaceUid) => ({
  tabs: { activeTabUid: null },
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

describe('ExampleItem clone task scope', () => {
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
      <ExampleItem
        collection={collection}
        item={{ uid: 'request', pathname: '/collections/demo/request.bru', depth: 0, examples: [] }}
        example={{ uid: 'example', name: 'Example' }}
      />
    );

    let cloneExample;
    act(() => {
      cloneExample = mockMenuItems.find((menuItem) => menuItem.id === 'clone').onClick();
    });
    expect(saveRequest).toHaveBeenCalledWith('request', collection.uid, true);
    expect(insertTaskIntoQueue).toHaveBeenCalledTimes(1);
    expect(insertTaskIntoQueue.mock.invocationCallOrder[0]).toBeLessThan(saveRequest.mock.invocationCallOrder[0]);

    state = makeState('workspace-b');
    await act(async () => {
      save.resolve();
      await cloneExample;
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
      <ExampleItem
        collection={collection}
        item={{ uid: 'request', pathname: '/collections/demo/request.bru', depth: 0, examples: [] }}
        example={{ uid: 'example', name: 'Example' }}
      />
    );

    await act(async () => mockMenuItems.find((menuItem) => menuItem.id === 'clone').onClick());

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
      <ExampleItem
        collection={collection}
        item={{ uid: 'request', pathname: '/collections/demo/request.bru', depth: 0, examples: [] }}
        example={{ uid: 'example', name: 'Example' }}
      />
    );

    await act(async () => {
      await expect(mockMenuItems.find((menuItem) => menuItem.id === 'clone').onClick()).rejects.toBe(writeError);
    });

    expect(insertTaskIntoQueue.mock.invocationCallOrder[0]).toBeLessThan(saveRequest.mock.invocationCallOrder[0]);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: cancelTask.type }));
    expect(dispatch.mock.calls.some(([action]) => action.type === armOpenRequestTaskTimeout.type)).toBe(false);
  });
});
