import '@testing-library/jest-dom';
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import CollectionHeader from './index';

const mockDispatch = jest.fn();
const mockToggleFileMode = jest.fn((payload) => ({ type: 'toggle-file-mode', payload }));
let mockState;

jest.mock('react-redux', () => ({
  useDispatch: () => mockDispatch,
  useSelector: (selector) => selector(mockState)
}));

jest.mock('providers/ReduxStore/slices/collections/actions', () => ({
  showInFolder: jest.fn(),
  toggleFileMode: (payload) => mockToggleFileMode(payload)
}));

jest.mock('providers/ReduxStore/slices/workspaces/actions', () => ({
  switchWorkspace: jest.fn(),
  renameWorkspaceAction: jest.fn(),
  exportWorkspaceAction: jest.fn(),
  confirmWorkspaceCreation: jest.fn(),
  cancelWorkspaceCreation: jest.fn()
}));

jest.mock('providers/ReduxStore/slices/workspaces', () => ({ updateWorkspace: jest.fn() }));
jest.mock('providers/ReduxStore/slices/tabs', () => ({
  addTab: jest.fn(),
  focusTab: jest.fn(),
  setTabAppPreview: jest.fn()
}));
jest.mock('providers/ReduxStore/slices/chat', () => ({ toggleAiSidebar: jest.fn() }));
jest.mock('providers/ReduxStore/slices/collection-migration', () => ({ showMigrateToYmlModal: jest.fn() }));
jest.mock('utils/beta-features', () => ({
  BETA_FEATURES: { MOCK_SERVER: 'mock-server' },
  useBetaFeature: () => false
}));
jest.mock('utils/mock-server/mock-server-instances', () => ({
  getMockServerInstances: () => [],
  openMockServerDashboard: jest.fn()
}));
jest.mock('providers/Theme', () => ({
  useTheme: () => ({ theme: { border: { border1: '#ddd', radius: { base: 4 } } } })
}));

jest.mock('components/Dropdown', () => ({ children }) => <div>{children}</div>);
jest.mock('ui/MenuDropdown', () => ({ children }) => <div>{children}</div>);
jest.mock('components/ToolHint', () => ({ children }) => <>{children}</>);
jest.mock('ui/ActionIcon', () => ({ children, ...props }) => <button {...props}>{children}</button>);
jest.mock('components/Environments/EnvironmentSelector', () => () => null);
jest.mock('components/SecuritySettings/JsSandboxMode', () => () => null);
jest.mock('components/Sidebar/CloseWorkspace', () => () => null);
jest.mock('components/WorkspaceSidebar/CreateWorkspace', () => () => null);
jest.mock('components/MockServer/CreateMockServerModal', () => () => null);
jest.mock('components/Icons/IconSparkles', () => () => null);
jest.mock('components/Icons/OpenAPISync', () => () => null);
jest.mock('./StyledWrapper', () => ({ children }) => <div>{children}</div>);

const request = {
  uid: 'request',
  type: 'http-request',
  name: 'Request',
  app: { enabled: true },
  request: { method: 'GET' }
};

const createCollection = (fileMode) => ({
  uid: 'collection',
  name: 'Collection',
  pathname: '/collection',
  mountStatus: 'mounted',
  format: 'yml',
  fileMode,
  items: [request]
});

beforeEach(() => {
  jest.clearAllMocks();
  const collection = createCollection(false);
  mockState = {
    workspaces: {
      activeWorkspaceUid: 'workspace',
      workspaces: [{ uid: 'workspace', name: 'Workspace', collections: [{ path: collection.pathname }] }]
    },
    collections: { collections: [collection] },
    tabs: {
      activeTabUid: request.uid,
      tabs: [{ uid: request.uid, collectionUid: collection.uid, appPreview: false }]
    },
    app: { preferences: {} },
    chat: { isOpen: false },
    openapiSync: { collectionUpdates: {} }
  };
});

it('dispatches explicit desired modes from the File and Request controls', () => {
  const collection = mockState.collections.collections[0];
  const { rerender } = render(<CollectionHeader collection={collection} isScratchCollection={false} />);

  fireEvent.click(screen.getByTestId('view-mode-file'));
  expect(mockToggleFileMode).toHaveBeenLastCalledWith({
    collectionUid: collection.uid,
    itemUid: request.uid,
    desiredMode: true
  });

  const fileModeCollection = createCollection(true);
  mockState.collections.collections = [fileModeCollection];
  rerender(<CollectionHeader collection={fileModeCollection} isScratchCollection={false} />);
  fireEvent.click(screen.getByTestId('view-mode-request'));

  expect(mockToggleFileMode).toHaveBeenLastCalledWith({
    collectionUid: fileModeCollection.uid,
    itemUid: request.uid,
    desiredMode: false
  });
});
