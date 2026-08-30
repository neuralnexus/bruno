/*
 * CodeEditor view-state persistence.
 *
 * Request content remains in Redux. Only CodeMirror view state is stored here so
 * folds, cursor, selection, history, and scroll survive tab switches.
 */

export const STORAGE_PREFIX = 'persisted::';
export const DEFAULT_PERSISTENCE_SCOPE = 'global';
export const STORAGE_SEGMENT = 'codeeditor';
const STORAGE_MIGRATION_KEY = 'bruno::codeeditor-persistence-version';
const STORAGE_VERSION = '2';

export const getScopedStorageKey = (scope, key) => {
  const resolvedScope = scope || DEFAULT_PERSISTENCE_SCOPE;
  return `${STORAGE_PREFIX}${resolvedScope}::${STORAGE_SEGMENT}::${key}`;
};

export const getDocKey = (props) => {
  if (props.docKey) return props.docKey;
  const id = props.item?.uid || props.collection?.uid || 'default';
  const mode = props.mode || 'default';
  const readOnly = props.readOnly ? 'ro' : 'rw';
  return `${id}:${mode}:${readOnly}`;
};

export const readPersistedEditorState = ({ scope, key }) => {
  try {
    const raw = localStorage.getItem(getScopedStorageKey(scope, key));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
};

export const writePersistedEditorState = ({ scope, key, state }) => {
  try {
    const storageKey = getScopedStorageKey(scope, key);
    if (state === null || state === undefined) {
      localStorage.removeItem(storageKey);
    } else {
      localStorage.setItem(storageKey, JSON.stringify(state));
    }
  } catch {
    // Editor state is optional and localStorage may be unavailable or full.
  }
};

export const initializeCodeEditorPersistence = () => {
  try {
    if (localStorage.getItem(STORAGE_MIGRATION_KEY) === STORAGE_VERSION) return;

    const segment = `::${STORAGE_SEGMENT}::`;
    Object.keys(localStorage)
      .filter((key) => key.startsWith(STORAGE_PREFIX) && key.includes(segment))
      .forEach((key) => localStorage.removeItem(key));
    localStorage.setItem(STORAGE_MIGRATION_KEY, STORAGE_VERSION);
  } catch {
    // Persistence is optional and localStorage may be unavailable.
  }
};

export const captureViewState = (editor) => {
  if (!editor) return null;
  const folds = editor
    .getAllMarks()
    .filter((m) => m.__isFold)
    .map((m) => m.find())
    .filter(Boolean)
    .map((range) => range.from);
  return {
    folds,
    scrollY: editor.getScrollInfo().top
  };
};

export const captureEditorState = (editor) => {
  if (!editor) return null;
  const doc = editor.getDoc();
  return {
    contentLength: doc.getValue().length,
    cursor: doc.getCursor(),
    selections: doc.listSelections(),
    history: doc.getHistory(),
    ...captureViewState(editor)
  };
};

export const applyEditorState = (editor, state, currentContent) => {
  if (!editor || !state) return;
  const doc = editor.getDoc();
  const contentMatches = state.contentLength === (currentContent || '').length;

  if (contentMatches) {
    if (state.history) {
      try { doc.setHistory(state.history); } catch {}
    }
    if (state.cursor) {
      try { doc.setCursor(state.cursor); } catch {}
    }
    if (state.selections && state.selections.length) {
      try { doc.setSelections(state.selections); } catch {}
    }
  }

  if (state.folds && state.folds.length) {
    const sorted = [...state.folds].sort(
      (a, b) => b.line - a.line || b.ch - a.ch
    );
    editor.operation(() => {
      sorted.forEach((from) => {
        try {
          editor.foldCode(from, null, 'fold');
        } catch {}
      });
    });
  }
  if (state.scrollY !== null && state.scrollY !== undefined) {
    try { editor.scrollTo(null, state.scrollY); } catch {}
  }
};
