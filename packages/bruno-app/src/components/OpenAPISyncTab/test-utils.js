import React, { StrictMode } from 'react';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import openapiSyncReducer from 'providers/ReduxStore/slices/openapi-sync';

export const COLLECTION_UID = 'collection-1';
export const COLLECTION_PATH = '/collections/petstore';
export const WORKSPACE_A = 'workspace-a';
export const WORKSPACE_B = 'workspace-b';

export const makeCollection = (sourceUrl = 'https://example.com/openapi-a.json') => ({
  uid: COLLECTION_UID,
  pathname: COLLECTION_PATH,
  items: [],
  environments: [],
  runtimeVariables: {},
  globalEnvironmentVariables: {},
  brunoConfig: sourceUrl === null ? {} : {
    openapi: [{ sourceUrl, autoCheck: true, autoCheckInterval: 5 }]
  }
});

const initialWorkspaces = {
  activeWorkspaceUid: WORKSPACE_A,
  workspaces: [
    { uid: WORKSPACE_A, pathname: '/workspaces/a', collections: [{ path: COLLECTION_PATH }] },
    { uid: WORKSPACE_B, pathname: '/workspaces/b', collections: [{ path: COLLECTION_PATH }] }
  ]
};

const workspacesReducer = (state = initialWorkspaces, action) => {
  if (action.type === 'openapi-sync-test/switch-workspace') {
    return { ...state, activeWorkspaceUid: action.payload };
  }
  return state;
};

const collectionsReducer = (state = { collections: [makeCollection()] }) => state;
const tabsReducer = (state = { tabs: [] }) => state;

export const switchWorkspace = (workspaceUid) => ({
  type: 'openapi-sync-test/switch-workspace',
  payload: workspaceUid
});

export const createOpenAPISyncTestStore = () => configureStore({
  reducer: {
    openapiSync: openapiSyncReducer,
    workspaces: workspacesReducer,
    collections: collectionsReducer,
    tabs: tabsReducer
  }
});

export const createWrapper = (store, { strict = false } = {}) => {
  const Wrapper = ({ children }) => {
    const content = <Provider store={store}>{children}</Provider>;
    return strict ? <StrictMode>{content}</StrictMode> : content;
  };
  return Wrapper;
};

export const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
};
