import React from 'react';
import { act, render } from '@testing-library/react';
import { useDispatch, useStore } from 'react-redux';
import { saveRequest } from 'providers/ReduxStore/slices/collections/actions';
import { insertTaskIntoQueue } from 'providers/ReduxStore/slices/app';
import {
  armOpenRequestTaskTimeout,
  cancelTask,
  settleTaskLifecycle,
  taskTerminalStatus
} from 'providers/ReduxStore/middlewares/tasks/utils';
import ResponseBookmark from './index';

let mockCreateExampleModalProps;

jest.mock('react-redux', () => ({
  useDispatch: jest.fn(),
  useStore: jest.fn()
}));
jest.mock('providers/ReduxStore/slices/collections', () => ({
  addResponseExample: jest.fn((payload) => ({ type: 'test/add-response-example', payload }))
}));
jest.mock('providers/ReduxStore/slices/collections/actions', () => ({
  saveRequest: jest.fn(() => ({ type: 'test/save-request' }))
}));
jest.mock('providers/ReduxStore/slices/app', () => ({
  insertTaskIntoQueue: jest.fn((payload) => ({ type: 'test/queue-task', payload }))
}));
jest.mock('utils/common', () => ({
  formatResponse: jest.fn(() => 'response body'),
  uuid: jest.fn(() => 'new-example')
}));
jest.mock('components/ResponseExample/CreateExampleModal', () => (props) => {
  mockCreateExampleModalProps = props;
  return null;
});
jest.mock('react-hot-toast', () => ({
  error: jest.fn(),
  success: jest.fn()
}));

const collection = {
  uid: 'collection',
  pathname: '/collections/demo',
  mountGeneration: 7
};

const makeState = (activeWorkspaceUid) => ({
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

describe('ResponseBookmark task scope', () => {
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
    useStore.mockReturnValue({ getState: () => state });

    render(
      <ResponseBookmark
        collection={collection}
        item={{
          uid: 'request',
          type: 'http-request',
          examples: [],
          response: { status: 200, headers: {}, data: 'ok' }
        }}
        responseSize={2}
      >
        <button>Bookmark</button>
      </ResponseBookmark>
    );

    let saveExample;
    act(() => {
      saveExample = mockCreateExampleModalProps.onSave('Saved response');
    });
    expect(saveRequest).toHaveBeenCalledWith('request', collection.uid, true);
    expect(insertTaskIntoQueue).toHaveBeenCalledTimes(1);
    expect(insertTaskIntoQueue.mock.invocationCallOrder[0]).toBeLessThan(saveRequest.mock.invocationCallOrder[0]);

    state = makeState('workspace-b');
    await act(async () => {
      save.resolve();
      await saveExample;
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
    useStore.mockReturnValue({ getState: () => state });
    render(
      <ResponseBookmark
        collection={collection}
        item={{
          uid: 'request',
          type: 'http-request',
          examples: [],
          response: { status: 200, headers: {}, data: 'ok' }
        }}
        responseSize={2}
      >
        <button>Bookmark</button>
      </ResponseBookmark>
    );

    await act(async () => mockCreateExampleModalProps.onSave('Saved response'));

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
    useStore.mockReturnValue({ getState: () => state });
    render(
      <ResponseBookmark
        collection={collection}
        item={{
          uid: 'request',
          type: 'http-request',
          examples: [],
          response: { status: 200, headers: {}, data: 'ok' }
        }}
        responseSize={2}
      >
        <button>Bookmark</button>
      </ResponseBookmark>
    );

    await act(async () => {
      await expect(mockCreateExampleModalProps.onSave('Saved response')).rejects.toBe(writeError);
    });

    expect(insertTaskIntoQueue.mock.invocationCallOrder[0]).toBeLessThan(saveRequest.mock.invocationCallOrder[0]);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: cancelTask.type }));
    expect(dispatch.mock.calls.some(([action]) => action.type === armOpenRequestTaskTimeout.type)).toBe(false);
  });
});
