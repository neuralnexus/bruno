import React, { StrictMode } from 'react';
import { render, screen } from '@testing-library/react';
import {
  initializeCodeEditorPersistence,
  getScopedStorageKey
} from './index';

describe('initializeCodeEditorPersistence', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('purges before StrictMode descendants render without gating their first render', () => {
    const editorKey = getScopedStorageKey('transient-request', 'request:javascript:rw');
    const unrelatedKey = 'persisted::workspace::sidebar-width';
    localStorage.setItem(editorKey, JSON.stringify({ history: { done: ['secret'] } }));
    localStorage.setItem(unrelatedKey, '320');
    const observedEditorStates = [];

    const Probe = () => {
      observedEditorStates.push(localStorage.getItem(editorKey));
      return <div>Ready</div>;
    };

    initializeCodeEditorPersistence();
    render(
      <StrictMode>
        <Probe />
      </StrictMode>
    );

    expect(screen.getByText('Ready')).toBeInTheDocument();
    expect(observedEditorStates.length).toBeGreaterThan(0);
    expect(observedEditorStates.every((state) => state === null)).toBe(true);
    expect(localStorage.getItem(unrelatedKey)).toBe('320');
  });

  it('does not purge current editor state after the migration has completed', () => {
    initializeCodeEditorPersistence();

    const currentEditorKey = getScopedStorageKey('saved-request', 'request:javascript:rw');
    localStorage.setItem(currentEditorKey, JSON.stringify({ cursor: { line: 1, ch: 2 } }));

    initializeCodeEditorPersistence();

    expect(localStorage.getItem(currentEditorKey)).not.toBeNull();
  });
});
