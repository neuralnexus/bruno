import { useEffect, useRef, useState } from 'react';
import { useSelector, useStore } from 'react-redux';
import toast from 'react-hot-toast';
import { buildClientSchema, buildSchema, validateSchema } from 'graphql';
import { fetchGqlSchema, getActiveWorkspaceContext } from 'utils/network';
import { simpleHash, safeParseJSON } from 'utils/common';
import {
  getCollectionTaskScope,
  isCollectionTaskScopeCurrent
} from 'providers/ReduxStore/middlewares/tasks/utils';
import { getWorkspaceSwitchGeneration } from 'providers/ReduxStore/workspace-switch-generation';
import { getFileSystemPathKey } from 'utils/common/path';

const buildAndValidateSchema = (data) => {
  let schema;
  if (typeof data === 'object') {
    schema = buildClientSchema(data);
  } else {
    schema = buildSchema(data);
  }

  // Validate the schema to catch issues like empty object types
  // The GraphQL spec requires object types to have at least one field
  const validationErrors = validateSchema(schema);
  if (validationErrors.length > 0) {
    const errorMessages = validationErrors.map((e) => e.message).join('; ');
    console.warn('GraphQL schema has validation issues:', errorMessages);
  }

  return { schema, validationErrors };
};

const schemaHashPrefix = 'bruno.graphqlSchema';

const hashCachePart = (value) => simpleHash(JSON.stringify(value ?? null));
const getCachePathPart = (value) => (
  typeof value === 'string' ? getFileSystemPathKey(value) || value : value
);

const buildSchemaCacheKey = (endpoint, collection, collectionScope) => [
  schemaHashPrefix,
  hashCachePart(collectionScope.workspaceUid),
  hashCachePart(getCachePathPart(collectionScope.workspacePathname)),
  hashCachePart(collection.uid),
  hashCachePart(getCachePathPart(collectionScope.collectionPathname)),
  hashCachePart(getCachePathPart(collectionScope.mountGeneration)),
  hashCachePart(endpoint || '')
].join('.');

export const getGraphqlSchemaCacheKey = (state, endpoint, collection) => (
  buildSchemaCacheKey(endpoint, collection, getCollectionTaskScope(state, collection))
);

const readCachedSchema = (localStorageKey) => {
  if (!localStorageKey) return null;

  try {
    const saved = localStorage.getItem(localStorageKey);
    if (!saved) return null;
    const parsedData = safeParseJSON(saved);
    return buildAndValidateSchema(parsedData).schema;
  } catch (error) {
    localStorage.removeItem(localStorageKey);
    console.warn('Failed to load cached GraphQL schema:', error.message);
    return null;
  }
};

const useGraphqlSchema = (endpoint, environment, request, collection) => {
  const { ipcRenderer } = window;
  const store = useStore();
  const localStorageKey = useSelector((state) => {
    try {
      return getGraphqlSchemaCacheKey(state, endpoint, collection);
    } catch (_error) {
      return null;
    }
  });
  const scopeRef = useRef({
    identity: localStorageKey,
    generation: 0,
    pending: false,
    switchGeneration: null
  });
  if (scopeRef.current.identity !== localStorageKey) {
    scopeRef.current = {
      identity: localStorageKey,
      generation: scopeRef.current.generation + 1,
      pending: false,
      switchGeneration: null
    };
  }
  const [error, setError] = useState(null);
  const [isLoading, setIsLoading] = useState(false);
  const [schemaSource, setSchemaSource] = useState('');
  const [schema, setSchema] = useState(() => readCachedSchema(localStorageKey));

  useEffect(() => {
    if (scopeRef.current.identity !== localStorageKey) {
      scopeRef.current = {
        identity: localStorageKey,
        generation: scopeRef.current.generation + 1,
        pending: false,
        switchGeneration: null
      };
    }
    const scope = scopeRef.current;
    setSchema(readCachedSchema(localStorageKey));
    setSchemaSource('');
    setError(null);
    setIsLoading(false);

    return () => {
      if (scopeRef.current.identity === scope.identity) {
        scopeRef.current = {
          identity: null,
          generation: scopeRef.current.generation + 1,
          pending: false,
          switchGeneration: null
        };
      }
    };
  }, [localStorageKey]);

  const captureOperationScope = () => {
    const state = store.getState();
    const workspaceContext = getActiveWorkspaceContext(state);
    const collectionScope = getCollectionTaskScope(state, collection);
    const cacheKey = buildSchemaCacheKey(endpoint, collection, collectionScope);
    const current = scopeRef.current;
    const switchGeneration = getWorkspaceSwitchGeneration();
    if (!cacheKey || current.identity !== cacheKey) {
      throw new Error('GraphQL schema scope changed before loading started');
    }
    if (current.pending && current.switchGeneration === switchGeneration) return null;

    const operation = {
      cacheKey,
      collectionScope,
      collectionUid: collection.uid,
      generation: current.generation + 1,
      switchGeneration,
      workspaceContext
    };
    scopeRef.current = {
      identity: cacheKey,
      generation: operation.generation,
      pending: true,
      switchGeneration
    };
    return operation;
  };

  const isOperationCurrent = (operation) => {
    const current = scopeRef.current;
    if (current.identity !== operation.cacheKey
      || current.generation !== operation.generation
      || current.switchGeneration !== operation.switchGeneration
      || operation.switchGeneration !== getWorkspaceSwitchGeneration()) {
      return false;
    }

    const state = store.getState();
    const currentCollection = state.collections?.collections?.find(
      (candidate) => candidate.uid === operation.collectionUid
    );
    return Boolean(
      currentCollection
      && isCollectionTaskScopeCurrent(state, currentCollection, operation.collectionScope)
    );
  };

  const loadSchemaFromIntrospection = async (operation) => {
    const response = await fetchGqlSchema(
      endpoint,
      environment,
      request,
      collection,
      operation.workspaceContext
    );
    if (!isOperationCurrent(operation)) return null;
    if (!response) {
      throw new Error('Introspection query failed');
    }
    if (response.status !== 200) {
      throw new Error(response.statusText);
    }
    const data = response.data?.data;
    if (!data) {
      throw new Error('No data returned from introspection query');
    }
    return { data, source: 'introspection' };
  };

  const loadSchemaFromFile = async (operation) => {
    const schemaContent = await ipcRenderer.invoke('renderer:load-gql-schema-file');
    if (!isOperationCurrent(operation) || !schemaContent) return null;
    return { data: schemaContent?.data || schemaContent, source: 'file' };
  };

  const loadSchema = async (requestedSource) => {
    let operation;
    try {
      operation = captureOperationScope();
    } catch (scopeError) {
      setError(scopeError);
      return;
    }
    if (!operation) return;

    setIsLoading(true);
    setError(null);

    try {
      let loaded;
      if (requestedSource === 'file') {
        loaded = await loadSchemaFromFile(operation);
      } else {
        // fallback to introspection if source is unknown
        loaded = await loadSchemaFromIntrospection(operation);
      }
      if (loaded && isOperationCurrent(operation)) {
        const { schema: loadedSchema, validationErrors } = buildAndValidateSchema(loaded.data);
        if (!isOperationCurrent(operation)) return;
        setSchema(loadedSchema);
        setSchemaSource(loaded.source);
        localStorage.setItem(operation.cacheKey, JSON.stringify(loaded.data));

        if (validationErrors.length > 0) {
          const errorMessages = validationErrors.map((e) => e.message).join('; ');
          toast(`Schema validation issues: ${errorMessages}`, {
            icon: '⚠️',
            duration: 5000
          });
        } else {
          toast.success('GraphQL Schema loaded successfully');
        }
      }
    } catch (err) {
      if (!isOperationCurrent(operation)) return;
      setError(err);
      console.error(err);
      toast.error(`Error occurred while loading GraphQL Schema: ${err.message}`);
    } finally {
      if (isOperationCurrent(operation)) {
        scopeRef.current = { ...scopeRef.current, pending: false };
        setIsLoading(false);
      }
    }
  };

  return {
    isLoading,
    schema,
    schemaSource,
    loadSchema,
    error
  };
};

export default useGraphqlSchema;
