import { useCallback, useLayoutEffect, useRef } from 'react';

const useScopeGeneration = (scopeIdentity) => {
  const scopeRef = useRef({ generation: 0, identity: null, active: false });

  useLayoutEffect(() => {
    const generation = scopeRef.current.generation + 1;
    scopeRef.current = { generation, identity: scopeIdentity, active: true };

    return () => {
      const current = scopeRef.current;
      if (current.generation === generation && current.identity === scopeIdentity) {
        // Advancing instead of clearing prevents StrictMode replay from reusing a token.
        scopeRef.current = { generation: generation + 1, identity: null, active: false };
      }
    };
  }, [scopeIdentity]);

  const captureScopeGeneration = useCallback(() => {
    const current = scopeRef.current;
    return current.active && current.identity === scopeIdentity ? current.generation : null;
  }, [scopeIdentity]);

  const isScopeGenerationCurrent = useCallback((generation) => {
    const current = scopeRef.current;
    return generation !== null
      && current.active
      && current.identity === scopeIdentity
      && current.generation === generation;
  }, [scopeIdentity]);

  return { captureScopeGeneration, isScopeGenerationCurrent };
};

export default useScopeGeneration;
