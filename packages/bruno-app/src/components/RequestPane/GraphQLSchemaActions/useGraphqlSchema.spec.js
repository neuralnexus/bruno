import React from 'react';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { act, renderHook, waitFor } from '@testing-library/react';
import { buildSchema, getIntrospectionQuery, graphqlSync } from 'graphql';
import toast from 'react-hot-toast';
import { fetchGqlSchema } from 'utils/network';
import { advanceWorkspaceSwitchGeneration } from 'providers/ReduxStore/workspace-switch-generation';
import useGraphqlSchema, { getGraphqlSchemaCacheKey } from './useGraphqlSchema';

jest.mock('react-hot-toast', () => ({
  __esModule: true,
  default: {
    error: jest.fn(),
    success: jest.fn()
  }
}));

jest.mock('utils/network', () => ({
  ...jest.requireActual('utils/network'),
  fetchGqlSchema: jest.fn()
}));

const endpoint = 'https://example.com/graphql';
const collection = {
  uid: 'shared-collection',
  pathname: '/collections/shared',
  mountGeneration: 1,
  items: []
};
const request = { uid: 'graphql-request', type: 'graphql-request' };
const environment = { uid: 'environment' };
const workspaces = [
  {
    uid: 'workspace-a',
    pathname: '/workspaces/a',
    collections: [{ path: collection.pathname }]
  },
  {
    uid: 'workspace-b',
    pathname: '/workspaces/b',
    collections: [{ path: collection.pathname }]
  }
];

const makeState = (activeWorkspaceUid, mountGeneration = 1) => {
  const mountedCollection = { ...collection, mountGeneration };
  return {
    collections: {
      collections: [mountedCollection],
      mountGenerations: { [collection.uid]: mountGeneration }
    },
    workspaces: { activeWorkspaceUid, workspaces }
  };
};

const createStore = (initialState) => configureStore({
  reducer: (state = initialState, action) => (
    action.type === 'test/replace-state' ? action.payload : state
  ),
  preloadedState: initialState
});

const switchStoreWorkspace = (store, workspaceUid, mountGeneration = 1) => {
  advanceWorkspaceSwitchGeneration();
  store.dispatch({
    type: 'test/replace-state',
    payload: makeState(workspaceUid, mountGeneration)
  });
};

const introspectionFor = (fieldName) => graphqlSync({
  schema: buildSchema(`type Query { ${fieldName}: String }`),
  source: getIntrospectionQuery()
}).data;

const schemaResponse = (fieldName) => ({
  status: 200,
  statusText: 'OK',
  data: { data: introspectionFor(fieldName) }
});

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
};

const renderSchemaHook = (store) => renderHook(
  () => useGraphqlSchema(endpoint, environment, request, collection),
  {
    wrapper: ({ children }) => (
      <React.StrictMode>
        <Provider store={store}>{children}</Provider>
      </React.StrictMode>
    )
  }
);

describe('useGraphqlSchema workspace and collection session scope', () => {
  beforeEach(() => {
    localStorage.clear();
    fetchGqlSchema.mockReset();
  });

  it('separates cache keys by workspace and collection mount session', () => {
    const workspaceAKey = getGraphqlSchemaCacheKey(makeState('workspace-a'), endpoint, collection);
    const workspaceBKey = getGraphqlSchemaCacheKey(makeState('workspace-b'), endpoint, collection);
    const remountedWorkspaceBKey = getGraphqlSchemaCacheKey(makeState('workspace-b', 2), endpoint, collection);

    expect(workspaceAKey).not.toBe(workspaceBKey);
    expect(workspaceBKey).not.toBe(remountedWorkspaceBKey);
  });

  it('keeps schemas for a shared endpoint separated across workspaces', async () => {
    const store = createStore(makeState('workspace-a'));
    const workspaceAKey = getGraphqlSchemaCacheKey(store.getState(), endpoint, collection);
    fetchGqlSchema.mockResolvedValueOnce(schemaResponse('workspaceA'));
    const { result } = renderSchemaHook(store);

    await act(async () => {
      await result.current.loadSchema('introspection');
    });
    expect(result.current.schema.getQueryType().getFields()).toHaveProperty('workspaceA');

    act(() => switchStoreWorkspace(store, 'workspace-b'));
    await waitFor(() => expect(result.current.schema).toBeNull());
    const workspaceBKey = getGraphqlSchemaCacheKey(store.getState(), endpoint, collection);
    fetchGqlSchema.mockResolvedValueOnce(schemaResponse('workspaceB'));

    await act(async () => {
      await result.current.loadSchema('introspection');
    });

    expect(result.current.schema.getQueryType().getFields()).toHaveProperty('workspaceB');
    expect(workspaceAKey).not.toBe(workspaceBKey);
    expect(localStorage.getItem(workspaceAKey)).toBeTruthy();
    expect(localStorage.getItem(workspaceBKey)).toBeTruthy();
  });

  it('allows the new scope to introspect while the old workspace request is pending', async () => {
    const store = createStore(makeState('workspace-a'));
    const staleCacheKey = getGraphqlSchemaCacheKey(store.getState(), endpoint, collection);
    const pendingA = deferred();
    fetchGqlSchema
      .mockImplementationOnce(() => pendingA.promise)
      .mockResolvedValueOnce(schemaResponse('workspaceB'));
    const { result } = renderSchemaHook(store);
    let staleLoad;

    await act(async () => {
      staleLoad = result.current.loadSchema('introspection');
      await Promise.resolve();
    });
    expect(fetchGqlSchema).toHaveBeenCalledTimes(1);

    act(() => switchStoreWorkspace(store, 'workspace-b'));
    await waitFor(() => expect(result.current.isLoading).toBe(false));
    const currentCacheKey = getGraphqlSchemaCacheKey(store.getState(), endpoint, collection);

    await act(async () => {
      await result.current.loadSchema('introspection');
    });
    expect(fetchGqlSchema).toHaveBeenCalledTimes(2);

    await act(async () => {
      pendingA.resolve(schemaResponse('workspaceA'));
      await staleLoad;
    });

    expect(result.current.schema.getQueryType().getFields()).toHaveProperty('workspaceB');
    expect(localStorage.getItem(staleCacheKey)).toBeNull();
    expect(localStorage.getItem(currentCacheKey)).toBeTruthy();
    expect(toast.success).toHaveBeenCalledTimes(1);
  });

  it('discards a stale introspection rejection after switching workspaces', async () => {
    const store = createStore(makeState('workspace-a'));
    const pendingA = deferred();
    fetchGqlSchema.mockImplementationOnce(() => pendingA.promise);
    const { result } = renderSchemaHook(store);
    let staleLoad;

    await act(async () => {
      staleLoad = result.current.loadSchema('introspection');
      await Promise.resolve();
    });
    act(() => switchStoreWorkspace(store, 'workspace-b'));
    await waitFor(() => expect(result.current.error).toBeNull());

    await act(async () => {
      pendingA.reject(new Error('stale introspection failure'));
      await staleLoad;
    });

    expect(result.current.error).toBeNull();
    expect(result.current.schema).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
  });
});
