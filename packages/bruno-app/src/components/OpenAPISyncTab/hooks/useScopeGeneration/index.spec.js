import React, { StrictMode } from 'react';
import { renderHook } from '@testing-library/react';
import useScopeGeneration from './index';

const StrictWrapper = ({ children }) => <StrictMode>{children}</StrictMode>;

describe('useScopeGeneration', () => {
  it('invalidates old tokens across StrictMode replay and repeated scope identities', () => {
    const { result, rerender } = renderHook(
      ({ scope }) => useScopeGeneration(scope),
      {
        initialProps: { scope: 'workspace-a::collection' },
        wrapper: StrictWrapper
      }
    );
    const firstGeneration = result.current.captureScopeGeneration();
    const isFirstGenerationCurrent = result.current.isScopeGenerationCurrent;

    expect(firstGeneration).not.toBeNull();
    expect(isFirstGenerationCurrent(firstGeneration)).toBe(true);

    rerender({ scope: 'workspace-b::collection' });
    expect(isFirstGenerationCurrent(firstGeneration)).toBe(false);

    rerender({ scope: 'workspace-a::collection' });
    const currentGeneration = result.current.captureScopeGeneration();
    expect(isFirstGenerationCurrent(firstGeneration)).toBe(false);
    expect(currentGeneration).toBeGreaterThan(firstGeneration);
  });
});
