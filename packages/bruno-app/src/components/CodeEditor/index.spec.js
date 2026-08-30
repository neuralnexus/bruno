import React from 'react';
import { render, act } from '@testing-library/react';
import { Provider } from 'react-redux';
import CodeEditor from './index';
import { getScopedStorageKey } from 'providers/App/CodeEditorPersistence';
import { ThemeProvider } from 'styled-components';
import store from 'providers/ReduxStore';
import lightTheme from 'themes/light/light';

const mockSetupAiAutocomplete = jest.fn(() => jest.fn());

jest.mock('utils/codemirror/aiGhostText', () => ({
  setupAiAutocomplete: (...args) => mockSetupAiAutocomplete(...args)
}));

jest.mock('codemirror', () => {
  const codemirror = require('test-utils/mocks/codemirror');
  return codemirror;
});

jest.mock('providers/ReduxStore', () => ({
  __esModule: true,
  default: {
    dispatch: jest.fn(),
    getState: jest.fn(() => ({ app: { preferences: {} }, tabs: { tabs: [] } })),
    subscribe: jest.fn()
  }
}));

const MOCK_THEME = lightTheme;

const setupEditorState = (editor, { value, cursorPosition }) => {
  editor._currentValue = value;
  editor.getCursor.mockReturnValue({ line: 0, ch: cursorPosition });
  editor.getRange.mockImplementation((from, to) => {
    if (from.line === 0 && from.ch === 0 && to.line === 0 && to.ch === cursorPosition) {
      return value;
    }
    return editor._currentValue.slice(from.ch, to.ch);
  });

  editor.state = {
    completionActive: null
  };
};

const setupEditorWithRef = () => {
  const ref = React.createRef();
  const { rerender } = render(
    <ThemeProvider theme={MOCK_THEME}>
      <CodeEditor ref={ref} />
    </ThemeProvider>
  );
  return { ref, rerender };
};

describe('CodeEditor', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.resetModules();
    localStorage.clear();
    store.getState.mockReturnValue({ app: { preferences: {} }, tabs: { tabs: [] } });
  });

  it('purges persisted editor history for transient requests', () => {
    const item = { uid: 'transient-request', isTransient: true, request: {} };
    const storageKey = getScopedStorageKey('', 'transient-request:default:rw');
    localStorage.setItem(storageKey, JSON.stringify({ history: { done: ['secret'] } }));

    render(
      <Provider store={store}>
        <ThemeProvider theme={MOCK_THEME}>
          <CodeEditor item={item} />
        </ThemeProvider>
      </Provider>
    );

    expect(localStorage.getItem(storageKey)).toBeNull();
  });

  it('keeps AI autocomplete disabled for transient request scripts', () => {
    store.getState.mockReturnValue({
      app: { preferences: { ai: { enabled: true, autocomplete: { enabled: true } } } },
      tabs: { tabs: [] }
    });

    render(
      <Provider store={store}>
        <ThemeProvider theme={MOCK_THEME}>
          <CodeEditor
            item={{ uid: 'transient-request', isTransient: true, request: {} }}
            scriptType="pre-request"
          />
        </ThemeProvider>
      </Provider>
    );

    expect(mockSetupAiAutocomplete).toHaveBeenCalled();
    const options = mockSetupAiAutocomplete.mock.calls[0][1];
    expect(options.isEnabled()).toBe(false);
  });
});
