import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useDispatch, useSelector, useStore } from 'react-redux';
import find from 'lodash/find';
import { IconLoader2, IconCloud } from '@tabler/icons';
import fastJsonFormat from 'fast-json-format';
import SpecViewer from 'components/ApiSpecPanel/SpecViewer';
import StyledWrapper from 'components/ApiSpecPanel/StyledWrapper';
import { updateApiSpecTabLeftPaneWidth } from 'providers/ReduxStore/slices/tabs';
import { getActiveWorkspaceContext } from 'utils/network';
import { normalizePath } from 'utils/common/path';
import { selectOpenAPISyncScopeKey } from 'providers/ReduxStore/slices/openapi-sync';

/**
 * Pretty-print JSON content for readable display. YAML content is returned as-is.
 */
const prettyPrintSpec = (content) => {
  if (!content) return content;
  if (content.trimStart()[0] !== '{') return content;
  try {
    return fastJsonFormat(content);
  } catch {
    return content;
  }
};

const OpenAPISpecTab = ({ collection, tabUid }) => {
  const dispatch = useDispatch();
  const store = useStore();
  const scopeKey = useSelector((state) => selectOpenAPISyncScopeKey(state, collection.uid));
  const loadRequestIdRef = useRef(0);
  const leftPaneWidth = useSelector((state) => {
    const tab = find(state.tabs.tabs, (t) => t.uid === tabUid);
    return tab?.apiSpecLeftPaneWidth ?? null;
  });
  const handleLeftPaneWidthChange = useCallback(
    (w) => dispatch(updateApiSpecTabLeftPaneWidth({ uid: tabUid, apiSpecLeftPaneWidth: w })),
    [dispatch, tabUid]
  );

  const [specContent, setSpecContent] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState(null);
  const [isRemote, setIsRemote] = useState(false);

  const openApiSyncConfig = collection?.brunoConfig?.openapi?.[0];
  const sourceUrl = openApiSyncConfig?.sourceUrl;

  // Latest env context for loadSpec's remote-fetch fallback. Kept out of
  // loadSpec's deps so toggling a variable doesn't refire the spec load.
  const envContextRef = useRef({});
  envContextRef.current = {
    activeEnvironmentUid: collection?.activeEnvironmentUid,
    environments: collection?.environments,
    runtimeVariables: collection?.runtimeVariables,
    globalEnvironmentVariables: collection?.globalEnvironmentVariables
  };

  const loadSpec = useCallback(async () => {
    const requestId = ++loadRequestIdRef.current;
    let workspaceContext;
    try {
      workspaceContext = getActiveWorkspaceContext(store.getState());
    } catch (error) {
      setError(error.message);
      setIsLoading(false);
      return;
    }
    const isCurrent = () => {
      const state = store.getState();
      let currentWorkspaceContext;
      try {
        currentWorkspaceContext = getActiveWorkspaceContext(state);
      } catch (_error) {
        return false;
      }
      const currentCollection = state.collections?.collections?.find((candidate) => candidate.uid === collection.uid);
      const activeWorkspace = state.workspaces?.workspaces?.find(
        (candidate) => candidate.uid === currentWorkspaceContext.workspaceUid
      );
      const collectionBelongsToWorkspace = Boolean(currentCollection && (
        activeWorkspace?.scratchCollectionUid === currentCollection.uid
        || activeWorkspace?.collections?.some((candidate) => candidate.path
          && normalizePath(candidate.path) === normalizePath(currentCollection.pathname))
      ));
      const workspacePathMatches = normalizePath(currentWorkspaceContext.workspacePathname || '')
        === normalizePath(workspaceContext.workspacePathname || '');
      return requestId === loadRequestIdRef.current
        && selectOpenAPISyncScopeKey(state, collection.uid) === scopeKey
        && currentWorkspaceContext.workspaceUid === workspaceContext.workspaceUid
        && workspacePathMatches
        && normalizePath(currentCollection?.pathname || '') === normalizePath(collection.pathname || '')
        && collectionBelongsToWorkspace;
    };
    setIsLoading(true);
    setError(null);
    setIsRemote(false);
    try {
      const { ipcRenderer } = window;
      const result = await ipcRenderer.invoke('renderer:read-openapi-spec', {
        collectionUid: collection.uid,
        collectionPath: collection.pathname,
        workspaceContext
      });
      if (!isCurrent()) return;
      if (result.error) {
        // Local file not found — fall back to fetching from remote URL
        if (sourceUrl) {
          const fetchResult = await ipcRenderer.invoke('renderer:fetch-openapi-spec', {
            collectionUid: collection.uid,
            collectionPath: collection.pathname,
            sourceUrl,
            environmentContext: envContextRef.current,
            workspaceContext
          });
          if (!isCurrent()) return;
          if (fetchResult.content) {
            setSpecContent(prettyPrintSpec(fetchResult.content));
            setIsRemote(true);
            return;
          }
        }
        setError(result.error);
      } else {
        setSpecContent(prettyPrintSpec(result.content));
      }
    } catch (err) {
      if (isCurrent()) setError(err.message || 'Failed to read spec file');
    } finally {
      if (isCurrent()) setIsLoading(false);
    }
  }, [collection?.pathname, collection?.uid, scopeKey, sourceUrl, store]);

  useEffect(() => {
    if (collection?.pathname) {
      loadSpec();
    }
    return () => { loadRequestIdRef.current += 1; };
  }, [loadSpec]);

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-full gap-2 opacity-50">
        <IconLoader2 size={20} className="animate-spin" />
        <span>Loading spec...</span>
      </div>
    );
  }

  if (error || !specContent) {
    return (
      <div className="flex items-center justify-center h-full opacity-50">
        <span>{error || 'No spec file found. Sync your collection first.'}</span>
      </div>
    );
  }

  return (
    <StyledWrapper className="flex flex-col flex-grow relative">
      {isRemote && (
        <div className="flex items-center gap-1.5 px-3 py-1.5 text-xs opacity-60" style={{ borderBottom: '1px solid var(--color-border)' }}>
          <IconCloud size={14} />
          <span>Showing spec file from {sourceUrl}.</span>
        </div>
      )}
      <SpecViewer
        content={specContent}
        readOnly
        leftPaneWidth={leftPaneWidth}
        onLeftPaneWidthChange={handleLeftPaneWidthChange}
      />
    </StyledWrapper>
  );
};

export default OpenAPISpecTab;
