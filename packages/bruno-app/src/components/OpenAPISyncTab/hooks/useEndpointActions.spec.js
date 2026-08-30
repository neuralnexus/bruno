import { act, renderHook } from '@testing-library/react';
import toast from 'react-hot-toast';
import useEndpointActions from './useEndpointActions';
import {
  WORKSPACE_B,
  createOpenAPISyncTestStore,
  createWrapper,
  deferred,
  makeCollection,
  switchWorkspace
} from '../test-utils';

jest.mock('react-hot-toast', () => ({
  success: jest.fn(),
  error: jest.fn()
}));

const endpoint = { id: 'GET:/pets', method: 'GET', path: '/pets' };

describe('useEndpointActions scope generations', () => {
  beforeEach(() => {
    window.ipcRenderer = { invoke: jest.fn() };
  });

  it('closes pending actions on scope change and ignores an old completion', async () => {
    const action = deferred();
    window.ipcRenderer.invoke.mockReturnValue(action.promise);
    const reloadDrift = jest.fn();
    const store = createOpenAPISyncTestStore();
    const { result } = renderHook(
      () => useEndpointActions(makeCollection(), { modified: [endpoint] }, reloadDrift),
      { wrapper: createWrapper(store, { strict: true }) }
    );

    act(() => result.current.handleResetEndpoint(endpoint));
    expect(result.current.pendingAction?.type).toBe('reset-endpoint');

    let oldAction;
    act(() => {
      oldAction = result.current.confirmPendingAction();
    });

    act(() => store.dispatch(switchWorkspace(WORKSPACE_B)));
    expect(result.current.pendingAction).toBeNull();

    act(() => result.current.handleResetEndpoint(endpoint));
    expect(result.current.pendingAction?.type).toBe('reset-endpoint');

    await act(async () => {
      action.resolve({});
      await oldAction;
    });

    expect(result.current.pendingAction?.type).toBe('reset-endpoint');
    expect(reloadDrift).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('can execute an action after StrictMode effect replay', async () => {
    window.ipcRenderer.invoke.mockResolvedValue({});
    const reloadDrift = jest.fn().mockResolvedValue(undefined);
    const store = createOpenAPISyncTestStore();
    const { result } = renderHook(
      () => useEndpointActions(makeCollection(), { modified: [endpoint] }, reloadDrift),
      { wrapper: createWrapper(store, { strict: true }) }
    );

    act(() => result.current.handleResetEndpoint(endpoint));
    await act(async () => {
      await result.current.confirmPendingAction();
    });

    expect(window.ipcRenderer.invoke).toHaveBeenCalledWith(
      'renderer:reset-endpoints-to-spec',
      expect.objectContaining({ endpoints: [endpoint] })
    );
    expect(reloadDrift).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledTimes(1);
  });
});
