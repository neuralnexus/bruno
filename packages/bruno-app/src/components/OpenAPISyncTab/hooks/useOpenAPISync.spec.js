import { act, renderHook } from '@testing-library/react';
import useOpenAPISync from './useOpenAPISync';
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
jest.mock('utils/importers/common', () => ({
  fetchAndValidateApiSpecFromUrl: jest.fn()
}));
jest.mock('providers/ReduxStore/slices/tabs', () => ({
  addTab: (payload) => ({ type: 'tabs/add', payload }),
  focusTab: (payload) => ({ type: 'tabs/focus', payload })
}));
jest.mock('providers/ReduxStore/slices/collections/actions', () => ({
  closeTabs: (payload) => ({ type: 'tabs/close', payload })
}));

const comparison = (version) => ({
  isValid: true,
  hasChanges: true,
  storedSpecMissing: true,
  storedSpec: null,
  newVersion: version,
  added: [],
  modified: [],
  removed: []
});

describe('useOpenAPISync scope and request generations', () => {
  beforeEach(() => {
    window.ipcRenderer = { invoke: jest.fn() };
  });

  it('keeps the newest source check when old and new URLs overlap', async () => {
    const oldCheck = deferred();
    const newCheck = deferred();
    window.ipcRenderer.invoke.mockImplementation((channel, args) => {
      if (channel !== 'renderer:compare-openapi-specs') return Promise.resolve({});
      return args.sourceUrl.includes('new') ? newCheck.promise : oldCheck.promise;
    });
    const store = createOpenAPISyncTestStore();
    const { result } = renderHook(() => useOpenAPISync(makeCollection()), {
      wrapper: createWrapper(store)
    });

    let newestRequest;
    act(() => {
      newestRequest = result.current.checkForUpdates({
        sourceUrlOverride: 'https://example.com/openapi-new.json'
      });
    });
    await act(async () => {
      newCheck.resolve(comparison('new'));
      await newestRequest;
    });

    await act(async () => {
      oldCheck.resolve(comparison('old'));
      await oldCheck.promise;
    });

    const scopeState = store.getState().openapiSync.drift[`${WORKSPACE_A}::${COLLECTION_UID}`];
    expect(scopeState.specDrift.newVersion).toBe('new');
    expect(scopeState.fetching).toBe(false);
    expect(result.current.isLoading).toBe(false);
  });

  it('invalidates a pending check and clears local loading when the scope changes', async () => {
    const oldCheck = deferred();
    window.ipcRenderer.invoke.mockReturnValue(oldCheck.promise);
    const store = createOpenAPISyncTestStore();
    const { result } = renderHook(() => useOpenAPISync(makeCollection(null)), {
      wrapper: createWrapper(store)
    });

    act(() => {
      result.current.checkForUpdates({ sourceUrlOverride: 'https://example.com/old.json' });
    });
    expect(result.current.isLoading).toBe(true);

    act(() => store.dispatch(switchWorkspace(WORKSPACE_B)));
    expect(result.current.isLoading).toBe(false);

    await act(async () => {
      oldCheck.resolve(comparison('old'));
      await oldCheck.promise;
    });

    expect(store.getState().openapiSync.drift[`${WORKSPACE_B}::${COLLECTION_UID}`]).toBeUndefined();
    expect(result.current.isLoading).toBe(false);
  });

  it('synchronizes sourceUrl and rechecks when the configured scope changes', () => {
    const pending = new Promise(() => {});
    window.ipcRenderer.invoke.mockReturnValue(pending);
    const store = createOpenAPISyncTestStore();
    const { result, rerender } = renderHook(
      ({ collection }) => useOpenAPISync(collection),
      {
        initialProps: { collection: makeCollection('https://example.com/openapi-a.json') },
        wrapper: createWrapper(store)
      }
    );

    rerender({ collection: makeCollection('https://example.com/openapi-b.json') });
    expect(result.current.sourceUrl).toBe('https://example.com/openapi-b.json');

    window.ipcRenderer.invoke.mockClear();
    act(() => store.dispatch(switchWorkspace(WORKSPACE_B)));

    expect(window.ipcRenderer.invoke).toHaveBeenCalledWith(
      'renderer:compare-openapi-specs',
      expect.objectContaining({
        sourceUrl: 'https://example.com/openapi-b.json',
        workspaceContext: expect.objectContaining({ workspaceUid: WORKSPACE_B })
      })
    );
  });

  it('remains active after StrictMode replays scope effects', async () => {
    window.ipcRenderer.invoke.mockResolvedValue(comparison('strict'));
    const store = createOpenAPISyncTestStore();
    const { result } = renderHook(() => useOpenAPISync(makeCollection(null)), {
      wrapper: createWrapper(store, { strict: true })
    });

    await act(async () => {
      await result.current.checkForUpdates({ sourceUrlOverride: 'https://example.com/strict.json' });
    });

    expect(window.ipcRenderer.invoke).toHaveBeenCalledWith(
      'renderer:compare-openapi-specs',
      expect.objectContaining({ sourceUrl: 'https://example.com/strict.json' })
    );
    expect(store.getState().openapiSync.drift[`${WORKSPACE_A}::${COLLECTION_UID}`].specDrift.newVersion)
      .toBe('strict');
  });
});
