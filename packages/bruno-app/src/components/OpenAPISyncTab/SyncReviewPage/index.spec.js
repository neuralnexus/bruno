import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import SyncReviewPage from './index';
import {
  WORKSPACE_B,
  createOpenAPISyncTestStore,
  createWrapper,
  switchWorkspace
} from '../test-utils';

let mockConfirmationProps;

jest.mock('ui/Button', () => ({ children, loading, ...props }) => (
  <button {...props} data-loading={loading || undefined}>{children}</button>
));
jest.mock('ui/StatusBadge', () => ({ children }) => <span>{children}</span>);
jest.mock('components/Help', () => ({ children }) => <span>{children}</span>);
jest.mock('../EndpointChangeSection', () => () => null);
jest.mock('../EndpointChangeSection/ExpandableEndpointRow', () => () => null);
jest.mock('../ConfirmSyncModal', () => (props) => {
  mockConfirmationProps = props;
  return <div data-testid="confirm-sync-modal">Confirm</div>;
});
jest.mock('../SpecDiffModal', () => () => <div data-testid="spec-diff-modal">Diff</div>);

const endpoint = { id: 'GET:/pets', method: 'GET', path: '/pets' };
const props = (onApplySync = jest.fn()) => ({
  specDrift: {
    added: [endpoint],
    modified: [],
    removed: [],
    unifiedDiff: 'diff'
  },
  remoteDrift: {
    missing: [endpoint],
    modified: [],
    localOnly: []
  },
  collectionDrift: { modified: [], missing: [], localOnly: [] },
  collectionPath: '/collections/petstore',
  collectionUid: 'collection-1',
  newSpec: {},
  isSyncing: false,
  isLoading: false,
  onApplySync
});

describe('SyncReviewPage scope-bound confirmation', () => {
  beforeEach(() => {
    mockConfirmationProps = null;
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('closes confirmation on scope change and ignores callbacks from the old modal', () => {
    const onApplySync = jest.fn();
    const store = createOpenAPISyncTestStore();
    const Wrapper = createWrapper(store);
    render(<SyncReviewPage {...props(onApplySync)} />, { wrapper: Wrapper });

    fireEvent.click(screen.getByRole('button', { name: /Sync Collection/ }));
    expect(screen.getByTestId('confirm-sync-modal')).toBeInTheDocument();
    const staleCancel = mockConfirmationProps.onCancel;
    const staleSync = mockConfirmationProps.onSync;

    act(() => store.dispatch(switchWorkspace(WORKSPACE_B)));
    expect(screen.queryByTestId('confirm-sync-modal')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Sync Collection/ }));
    expect(screen.getByTestId('confirm-sync-modal')).toBeInTheDocument();
    act(() => staleCancel());
    act(() => staleSync());

    expect(screen.getByTestId('confirm-sync-modal')).toBeInTheDocument();
    expect(onApplySync).not.toHaveBeenCalled();
  });

  it('does not open a delayed spec diff after the scope changes', () => {
    jest.useFakeTimers();
    const store = createOpenAPISyncTestStore();
    const Wrapper = createWrapper(store);
    render(<SyncReviewPage {...props()} />, { wrapper: Wrapper });

    fireEvent.click(screen.getByRole('button', { name: /View Spec Diff/ }));
    act(() => store.dispatch(switchWorkspace(WORKSPACE_B)));
    act(() => jest.runOnlyPendingTimers());

    expect(screen.queryByTestId('spec-diff-modal')).not.toBeInTheDocument();
  });
});
