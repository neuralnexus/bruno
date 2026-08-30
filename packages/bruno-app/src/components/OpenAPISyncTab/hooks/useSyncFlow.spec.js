import { act, renderHook } from '@testing-library/react';
import toast from 'react-hot-toast';
import useSyncFlow from './useSyncFlow';
import {
  COLLECTION_UID,
  WORKSPACE_A,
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

describe('useSyncFlow scope and operation generations', () => {
  beforeEach(() => {
    window.ipcRenderer = { invoke: jest.fn() };
  });

  it('clears stale loading on scope change without letting the old sync affect a new sync', async () => {
    const oldSync = deferred();
    const newSync = deferred();
    window.ipcRenderer.invoke
      .mockImplementationOnce(() => oldSync.promise)
      .mockImplementationOnce(() => newSync.promise);
    const setError = jest.fn();
    const checkForUpdates = jest.fn().mockResolvedValue(undefined);
    const store = createOpenAPISyncTestStore();
    const remoteDrift = { missing: [], modified: [], localOnly: [] };
    const { result } = renderHook(() => useSyncFlow({
      collection: makeCollection(),
      specDrift: { added: [], modified: [], removed: [] },
      remoteDrift,
      collectionDrift: { modified: [], localOnly: [] },
      setError,
      checkForUpdates
    }), { wrapper: createWrapper(store, { strict: true }) });

    act(() => result.current.handleSyncNow());
    expect(result.current.showConfirmModal).toBe(true);

    act(() => result.current.handleApplySync({ endpointDecisions: {} }));
    expect(result.current.isSyncing).toBe(true);
    expect(window.ipcRenderer.invoke).toHaveBeenNthCalledWith(
      1,
      'renderer:apply-openapi-sync',
      expect.objectContaining({
        collectionUid: COLLECTION_UID,
        workspaceContext: expect.objectContaining({ workspaceUid: WORKSPACE_A })
      })
    );

    act(() => store.dispatch(switchWorkspace(WORKSPACE_B)));
    expect(result.current.showConfirmModal).toBe(false);
    expect(result.current.isSyncing).toBe(false);

    act(() => result.current.handleApplySync({ endpointDecisions: {} }));
    expect(result.current.isSyncing).toBe(true);
    expect(window.ipcRenderer.invoke).toHaveBeenNthCalledWith(
      2,
      'renderer:apply-openapi-sync',
      expect.objectContaining({
        collectionUid: COLLECTION_UID,
        workspaceContext: expect.objectContaining({ workspaceUid: WORKSPACE_B })
      })
    );

    await act(async () => {
      oldSync.resolve({});
      await oldSync.promise;
      await Promise.resolve();
    });

    expect(result.current.isSyncing).toBe(true);
    expect(checkForUpdates).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();

    await act(async () => {
      newSync.resolve({});
      await newSync.promise;
      await Promise.resolve();
    });

    expect(result.current.isSyncing).toBe(false);
    expect(checkForUpdates).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledTimes(1);
  });
});
