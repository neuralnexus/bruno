import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { toggleRowExpanded } from 'providers/ReduxStore/slices/openapi-sync';
import ExpandableEndpointRow from './ExpandableEndpointRow';
import {
  COLLECTION_UID,
  WORKSPACE_A,
  WORKSPACE_B,
  createOpenAPISyncTestStore,
  createWrapper,
  deferred,
  switchWorkspace
} from '../test-utils';

jest.mock('ui/MethodBadge', () => ({ method }) => <span>{method}</span>);
jest.mock('ui/StatusBadge', () => ({ children }) => <span>{children}</span>);
jest.mock('components/Help', () => ({ children }) => <span>{children}</span>);
jest.mock('./EndpointVisualDiff', () => ({ newData }) => (
  <div data-testid="endpoint-diff">{newData?.label}</div>
));

const endpoint = { id: 'GET:/pets', method: 'GET', path: '/pets' };

const prepareExpandedStore = () => {
  const store = createOpenAPISyncTestStore();
  store.dispatch(toggleRowExpanded({
    scopeKey: `${WORKSPACE_A}::${COLLECTION_UID}`,
    rowKey: endpoint.id
  }));
  store.dispatch(toggleRowExpanded({
    scopeKey: `${WORKSPACE_B}::${COLLECTION_UID}`,
    rowKey: endpoint.id
  }));
  return store;
};

const renderRow = (store) => {
  const Wrapper = createWrapper(store);
  return render(
    <ExpandableEndpointRow
      endpoint={endpoint}
      collectionPath="/collections/petstore"
      collectionUid={COLLECTION_UID}
      newSpec={{ openapi: '3.0.0' }}
      showDecisions={false}
    />,
    { wrapper: Wrapper }
  );
};

describe('ExpandableEndpointRow scope generations', () => {
  beforeEach(() => {
    window.ipcRenderer = { invoke: jest.fn() };
  });

  it('clears loaded data and errors whenever the scope is invalidated', async () => {
    const first = deferred();
    const second = deferred();
    const third = deferred();
    window.ipcRenderer.invoke
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise)
      .mockImplementationOnce(() => third.promise);
    const store = prepareExpandedStore();
    renderRow(store);

    await act(async () => {
      first.resolve({ oldData: {}, newData: { label: 'workspace-a data' } });
      await first.promise;
    });
    expect(screen.getByTestId('endpoint-diff')).toHaveTextContent('workspace-a data');

    act(() => store.dispatch(switchWorkspace(WORKSPACE_B)));
    expect(screen.queryByText('workspace-a data')).not.toBeInTheDocument();
    expect(screen.getByText('Loading diff...')).toBeInTheDocument();

    await act(async () => {
      second.resolve({ error: 'workspace-b error' });
      await second.promise;
    });
    expect(screen.getByText('Error: workspace-b error')).toBeInTheDocument();

    act(() => store.dispatch(switchWorkspace(WORKSPACE_A)));
    expect(screen.queryByText('Error: workspace-b error')).not.toBeInTheDocument();
    expect(screen.getByText('Loading diff...')).toBeInTheDocument();

    await act(async () => {
      third.resolve({ oldData: {}, newData: { label: 'workspace-a fresh' } });
      await third.promise;
    });
    expect(screen.getByTestId('endpoint-diff')).toHaveTextContent('workspace-a fresh');
  });

  it('keeps a new scope loading when an older pending diff completes', async () => {
    const oldDiff = deferred();
    const newDiff = deferred();
    window.ipcRenderer.invoke
      .mockImplementationOnce(() => oldDiff.promise)
      .mockImplementationOnce(() => newDiff.promise);
    const store = prepareExpandedStore();
    renderRow(store);

    expect(screen.getByText('Loading diff...')).toBeInTheDocument();
    act(() => store.dispatch(switchWorkspace(WORKSPACE_B)));

    await act(async () => {
      oldDiff.resolve({ oldData: {}, newData: { label: 'stale data' } });
      await oldDiff.promise;
    });

    expect(screen.queryByText('stale data')).not.toBeInTheDocument();
    expect(screen.getByText('Loading diff...')).toBeInTheDocument();

    await act(async () => {
      newDiff.resolve({ oldData: {}, newData: { label: 'current data' } });
      await newDiff.promise;
    });
    expect(screen.getByTestId('endpoint-diff')).toHaveTextContent('current data');
  });
});
