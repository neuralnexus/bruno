import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import useOpenAPISync from './hooks/useOpenAPISync';
import OpenAPISyncTab from './index';
import {
  WORKSPACE_B,
  createOpenAPISyncTestStore,
  createWrapper,
  makeCollection,
  switchWorkspace
} from './test-utils';

let mockSettingsProps;
let mockDisconnectProps;

jest.mock('./hooks/useOpenAPISync', () => jest.fn());
jest.mock('./StyledWrapper', () => ({ children, ...props }) => <div {...props}>{children}</div>);
jest.mock('ui/ResponsiveTabs', () => () => null);
jest.mock('./ConnectSpecForm', () => () => null);
jest.mock('./SpecStatusSection', () => () => null);
jest.mock('./CollectionStatusSection', () => () => null);
jest.mock('./OverviewSection', () => () => null);
jest.mock('./OpenAPISyncHeader', () => ({ onOpenSettings, onOpenDisconnect }) => (
  <div>
    <button onClick={onOpenSettings}>Open settings</button>
    <button onClick={onOpenDisconnect}>Open disconnect</button>
  </div>
));
jest.mock('./ConnectionSettingsModal', () => (props) => {
  mockSettingsProps = props;
  return <div data-testid="settings-modal">Settings</div>;
});
jest.mock('./DisconnectSyncModal', () => (props) => {
  mockDisconnectProps = props;
  return <div data-testid="disconnect-modal">Disconnect</div>;
});

const hookValue = () => ({
  sourceUrl: 'https://example.com/openapi.json',
  setSourceUrl: jest.fn(),
  isLoading: false,
  error: null,
  setError: jest.fn(),
  fileNotFound: false,
  specDrift: null,
  collectionDrift: null,
  remoteDrift: null,
  isDriftLoading: false,
  storedSpec: null,
  checkForUpdates: jest.fn(),
  handleConnect: jest.fn(),
  handleDisconnect: jest.fn(),
  handleSaveSettings: jest.fn(),
  openEndpointInTab: jest.fn(),
  reloadDrift: jest.fn()
});

describe('OpenAPISyncTab scope-bound modals', () => {
  beforeEach(() => {
    mockSettingsProps = null;
    mockDisconnectProps = null;
    useOpenAPISync.mockReturnValue(hookValue());
  });

  it('closes settings on scope change and ignores its stale close callback', () => {
    const store = createOpenAPISyncTestStore();
    const Wrapper = createWrapper(store);
    render(<OpenAPISyncTab collection={makeCollection()} />, { wrapper: Wrapper });

    fireEvent.click(screen.getByRole('button', { name: 'Open settings' }));
    expect(screen.getByTestId('settings-modal')).toBeInTheDocument();
    const staleClose = mockSettingsProps.onClose;

    act(() => store.dispatch(switchWorkspace(WORKSPACE_B)));
    expect(screen.queryByTestId('settings-modal')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Open settings' }));
    expect(screen.getByTestId('settings-modal')).toBeInTheDocument();
    act(() => staleClose());
    expect(screen.getByTestId('settings-modal')).toBeInTheDocument();
  });

  it('closes disconnect on scope change and prevents stale confirmation', () => {
    const value = hookValue();
    useOpenAPISync.mockReturnValue(value);
    const store = createOpenAPISyncTestStore();
    const Wrapper = createWrapper(store);
    render(<OpenAPISyncTab collection={makeCollection()} />, { wrapper: Wrapper });

    fireEvent.click(screen.getByRole('button', { name: 'Open disconnect' }));
    expect(screen.getByTestId('disconnect-modal')).toBeInTheDocument();
    const staleConfirm = mockDisconnectProps.onConfirm;

    act(() => store.dispatch(switchWorkspace(WORKSPACE_B)));
    expect(screen.queryByTestId('disconnect-modal')).not.toBeInTheDocument();
    act(() => staleConfirm());

    expect(value.handleDisconnect).not.toHaveBeenCalled();
  });
});
