import '@testing-library/jest-dom';
import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import FileEditor from './index';

const mockDispatch = jest.fn();
const mockMaterialize = jest.fn();
const mockSaveFile = jest.fn();
const mockToggleFileMode = jest.fn();
let mockNeedsMaterialization = true;

jest.mock('react-redux', () => ({
  useDispatch: () => mockDispatch,
  useSelector: (selector) => selector({ app: { preferences: {} } })
}));

jest.mock('providers/Theme', () => ({
  useTheme: () => ({
    displayedTheme: 'light',
    theme: { draftColor: 'orange', requestTabs: { icon: { color: 'gray' } } }
  })
}));

jest.mock('hooks/usePersistedState', () => ({
  usePersistedState: () => [0, jest.fn()]
}));

jest.mock('utils/collections', () => ({
  getRequestFileModeFingerprint: () => 'structured-fingerprint',
  needsRequestFileModeMaterialization: () => mockNeedsMaterialization
}));

jest.mock('providers/ReduxStore/slices/collections/actions', () => ({
  materializeRequestForFileMode: (payload) => ({ kind: 'materialize', payload }),
  saveFile: (...args) => ({ kind: 'save', args }),
  toggleFileMode: (payload) => ({ kind: 'toggle', payload })
}));

jest.mock('./CodeEditor/index', () => ({
  __esModule: true,
  default: ({ onSave }) => <button data-testid="editor-save" onClick={onSave}>Save</button>
}));

jest.mock('react-hot-toast', () => ({ error: jest.fn() }));

const item = {
  uid: 'request',
  type: 'http-request',
  raw: 'saved raw',
  draft: { raw: 'draft raw' }
};
const collection = { uid: 'collection', fileMode: true };

beforeEach(() => {
  jest.clearAllMocks();
  mockNeedsMaterialization = true;
  mockDispatch.mockImplementation((action) => {
    if (action.kind === 'materialize') return mockMaterialize(action.payload);
    if (action.kind === 'save') return mockSaveFile(...action.args);
    if (action.kind === 'toggle') return mockToggleFileMode(action.payload);
    return action;
  });
});

describe('FileEditor materialization recovery', () => {
  it('offers a retry after materialization fails', async () => {
    mockMaterialize
      .mockRejectedValueOnce(new Error('failed'))
      .mockResolvedValueOnce('fingerprint');

    render(<FileEditor item={item} collection={collection} />);

    expect(await screen.findByTestId('file-mode-materialization-error')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('file-mode-materialization-retry'));

    await waitFor(() => expect(mockMaterialize).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('file-mode-materializing')).toBeInTheDocument();
  });

  it('exits through an explicit desired-mode transition after materialization fails', async () => {
    mockMaterialize.mockRejectedValue(new Error('failed'));
    mockToggleFileMode.mockResolvedValue();

    render(<FileEditor item={item} collection={collection} />);
    fireEvent.click(await screen.findByTestId('file-mode-materialization-exit'));

    expect(mockToggleFileMode).toHaveBeenCalledWith({
      collectionUid: 'collection',
      itemUid: 'request',
      desiredMode: false
    });
  });

  it('handles save-keybinding rejections returned by the editor save callback', () => {
    mockNeedsMaterialization = false;
    const rejection = { catch: jest.fn() };
    mockSaveFile.mockReturnValue(rejection);

    render(<FileEditor item={item} collection={collection} />);
    expect(screen.getByTestId('file-mode-editor')).toBeInTheDocument();
    expect(screen.getByTestId('file-mode-save')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('editor-save'));

    expect(rejection.catch).toHaveBeenCalledWith(expect.any(Function));
  });
});
