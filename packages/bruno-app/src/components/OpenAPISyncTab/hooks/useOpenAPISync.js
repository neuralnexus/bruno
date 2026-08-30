import { useState, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useDispatch, useSelector, useStore } from 'react-redux';
import toast from 'react-hot-toast';
import { addTab, focusTab } from 'providers/ReduxStore/slices/tabs';
import { closeTabs } from 'providers/ReduxStore/slices/collections/actions';
import { getDefaultRequestPaneTab } from 'utils/collections';
import {
  clearCollectionState,
  setCollectionUpdate,
  setStoredSpec,
  setStoredSpecMeta,
  setDrift,
  selectOpenAPISyncScopeKey
} from 'providers/ReduxStore/slices/openapi-sync';
import { fetchAndValidateApiSpecFromUrl } from 'utils/importers/common';
import { isHttpUrl } from 'utils/url/index';
import { flattenItems } from 'utils/collections/index';
import { formatIpcError } from 'utils/common/error';
import { countEndpoints } from '../utils';
import { getActiveWorkspaceContext } from 'utils/network';
import { normalizePath } from 'utils/common/path';
import useScopeGeneration from './useScopeGeneration/index';

const useOpenAPISync = (collection) => {
  const dispatch = useDispatch();
  const store = useStore();
  const openApiSyncConfig = collection?.brunoConfig?.openapi?.[0];
  const configuredSourceUrl = openApiSyncConfig?.sourceUrl || '';
  const scopeKey = useSelector((state) => selectOpenAPISyncScopeKey(state, collection.uid));

  // Core state
  const [sourceUrl, setSourceUrl] = useState(openApiSyncConfig?.sourceUrl || '');
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState(null);
  const [fileNotFound, setFileNotFound] = useState(false);
  const [isDriftLoading, setIsDriftLoading] = useState(false);

  const scopeIdentity = `${scopeKey || ''}::${normalizePath(collection.pathname || '')}`;
  const { captureScopeGeneration, isScopeGenerationCurrent } = useScopeGeneration(scopeIdentity);
  const checkGenerationRef = useRef(0);
  const mutationGenerationRef = useRef(0);
  const driftGenerationRef = useRef(0);
  const isCheckLoadingRef = useRef(false);
  const isDriftLoadingRef = useRef(false);
  const specDriftRef = useRef({ scopeIdentity: null, value: null });

  useLayoutEffect(() => {
    checkGenerationRef.current += 1;
    mutationGenerationRef.current += 1;
    driftGenerationRef.current += 1;
    isCheckLoadingRef.current = false;
    isDriftLoadingRef.current = false;
    setIsLoading(false);
    setIsDriftLoading(false);
    setError(null);
    setFileNotFound(false);

    return () => {
      checkGenerationRef.current += 1;
      mutationGenerationRef.current += 1;
      driftGenerationRef.current += 1;
      isDriftLoadingRef.current = false;
      if (isCheckLoadingRef.current && scopeKey) {
        dispatch(setDrift({ scopeKey, patch: { fetching: false } }));
      }
      isCheckLoadingRef.current = false;
    };
  }, [dispatch, scopeIdentity, scopeKey]);

  useLayoutEffect(() => {
    checkGenerationRef.current += 1;
    driftGenerationRef.current += 1;
    isDriftLoadingRef.current = false;
    setIsDriftLoading(false);
    if (isCheckLoadingRef.current) {
      isCheckLoadingRef.current = false;
      setIsLoading(false);
      if (scopeKey) dispatch(setDrift({ scopeKey, patch: { fetching: false } }));
    }
    setSourceUrl(configuredSourceUrl);
  }, [configuredSourceUrl, dispatch, scopeIdentity, scopeKey]);

  const captureOperationScope = () => {
    const scopeGeneration = captureScopeGeneration();
    if (scopeGeneration === null) return null;

    let workspaceContext;
    try {
      workspaceContext = getActiveWorkspaceContext(store.getState());
    } catch (_error) {
      return null;
    }

    return {
      scopeGeneration,
      workspaceContext,
      scopeKey,
      collectionUid: collection.uid,
      collectionPathname: collection.pathname
    };
  };
  const isOperationScopeCurrent = (operation) => {
    if (!operation || !isScopeGenerationCurrent(operation.scopeGeneration)) return false;
    const state = store.getState();
    let workspaceContext;
    try {
      workspaceContext = getActiveWorkspaceContext(state);
    } catch (_error) {
      return false;
    }
    const currentCollection = state.collections?.collections?.find(
      (candidate) => candidate.uid === operation.collectionUid
    );
    const activeWorkspace = state.workspaces?.workspaces?.find(
      (candidate) => candidate.uid === workspaceContext.workspaceUid
    );
    const collectionBelongsToWorkspace = Boolean(currentCollection && (
      activeWorkspace?.scratchCollectionUid === currentCollection.uid
      || activeWorkspace?.collections?.some((candidate) => candidate.path
        && normalizePath(candidate.path) === normalizePath(currentCollection.pathname))
    ));
    const workspacePathMatches = normalizePath(workspaceContext.workspacePathname || '')
      === normalizePath(operation.workspaceContext.workspacePathname || '');
    const collectionPathMatches = normalizePath(currentCollection?.pathname || '')
      === normalizePath(operation.collectionPathname || '');
    return selectOpenAPISyncScopeKey(state, operation.collectionUid) === operation.scopeKey
      && workspaceContext.workspaceUid === operation.workspaceContext.workspaceUid
      && workspacePathMatches
      && collectionPathMatches
      && collectionBelongsToWorkspace;
  };
  const beginOperation = (generationRef) => {
    const operation = captureOperationScope();
    if (!operation || !isOperationScopeCurrent(operation)) return null;
    return { ...operation, operationGeneration: ++generationRef.current };
  };
  const isOperationCurrent = (operation, generationRef) => (
    operation?.operationGeneration === generationRef.current
    && isOperationScopeCurrent(operation)
  );

  const drift = useSelector((state) => state.openapiSync?.drift?.[scopeKey] || null);
  const specDrift = drift?.specDrift || null;
  const collectionDrift = drift?.collectionDrift || null;
  const remoteDrift = drift?.remoteDrift || null;
  const storedSpec = useSelector((state) => state.openapiSync?.storedSpec?.[scopeKey] || null);

  const updateDrift = (patch) => dispatch(setDrift({ scopeKey, patch }));

  const isConfigured = !!configuredSourceUrl;

  const updateStoredSpec = (spec) => {
    dispatch(setStoredSpec({ scopeKey, spec }));
    dispatch(setStoredSpecMeta({
      scopeKey,
      title: spec?.info?.title || null,
      version: spec?.info?.version || null,
      endpointCount: spec ? countEndpoints(spec) : null
    }));
  };

  // Flatten collection items including nested items in folders
  const allHttpItems = useMemo(() => {
    return flattenItems(collection?.items || []).filter(
      (item) => item.type === 'http-request' && !item.isTransient
    );
  }, [collection?.items]);

  const httpItemCount = useMemo(() => {
    return String(allHttpItems.filter((item) => !item.partial && !item.loading).length);
  }, [allHttpItems]);

  // Map endpoint drift id (METHOD:path) → collection item uid
  const endpointUidMap = useMemo(() => {
    const normalize = (url) => (url || '')
      .replace(/\{\{[^}]+\}\}/g, '')
      .replace(/^https?:\/\/[^/]+/, '')
      .replace(/\?.*$/, '')
      .replace(/{([^}]+)}/g, ':$1')
      .replace(/\/+/g, '/')
      .replace(/\/$/, '');
    const map = {};
    allHttpItems.forEach((item) => {
      if (item.request?.method && item.request?.url) {
        const key = `${item.request.method.toUpperCase()}:${normalize(item.request.url)}`;
        map[key] = item.uid;
      }
    });
    return map;
  }, [allHttpItems]);

  // Open an endpoint in a tab (focus existing or add new), same as sidebar click
  const openEndpointInTab = (endpointId) => {
    const itemUid = endpointUidMap[endpointId];
    if (!itemUid) return;
    const tabs = store.getState().tabs?.tabs || [];
    const existingTab = tabs.find((t) => t.uid === itemUid);
    if (existingTab) {
      dispatch(focusTab({ uid: itemUid }));
    } else {
      const item = allHttpItems.find((i) => i.uid === itemUid);
      dispatch(addTab({
        uid: itemUid,
        collectionUid: collection.uid,
        requestPaneTab: item ? getDefaultRequestPaneTab(item) : undefined,
        type: item?.type ?? 'request'
      }));
    }
  };

  const loadCollectionDrift = async ({ clear = false } = {}) => {
    if (isDriftLoadingRef.current && !clear) return;
    const operation = beginOperation(driftGenerationRef);
    if (!operation) return;
    isDriftLoadingRef.current = true;
    if (clear) updateDrift({ collectionDrift: null });
    setIsDriftLoading(true);
    try {
      const { ipcRenderer } = window;
      const result = await ipcRenderer.invoke('renderer:get-collection-drift', {
        collectionUid: operation.collectionUid,
        collectionPath: operation.collectionPathname,
        workspaceContext: operation.workspaceContext
      });
      if (!isOperationCurrent(operation, driftGenerationRef)) return;

      if (!result.error) {
        updateDrift({ collectionDrift: result, itemCountAtLastFetch: httpItemCount });
      }
    } catch (err) {
      if (!isOperationCurrent(operation, driftGenerationRef)) return;
      console.error('Error loading collection drift:', err);
    } finally {
      if (isOperationCurrent(operation, driftGenerationRef)) {
        isDriftLoadingRef.current = false;
        setIsDriftLoading(false);
      }
    }
  };

  const checkForUpdates = async ({ sourceUrlOverride } = {}) => {
    const operation = beginOperation(checkGenerationRef);
    if (!operation) return;
    driftGenerationRef.current += 1;
    isDriftLoadingRef.current = false;
    setIsDriftLoading(false);
    const effectiveUrl = (sourceUrlOverride ?? sourceUrl).trim();
    if (!effectiveUrl) {
      isCheckLoadingRef.current = false;
      updateDrift({ fetching: false });
      setIsLoading(false);
      setError('Please enter a URL or select a file');
      return;
    }

    isCheckLoadingRef.current = true;
    setIsLoading(true);
    setError(null);
    setFileNotFound(false);
    updateDrift({ fetching: true });

    try {
      const { ipcRenderer } = window;
      const result = await ipcRenderer.invoke('renderer:compare-openapi-specs', {
        collectionUid: operation.collectionUid,
        collectionPath: operation.collectionPathname,
        sourceUrl: effectiveUrl,
        environmentContext: {
          activeEnvironmentUid: collection.activeEnvironmentUid,
          environments: collection.environments,
          runtimeVariables: collection.runtimeVariables,
          globalEnvironmentVariables: collection.globalEnvironmentVariables
        },
        workspaceContext: operation.workspaceContext
      });
      if (!isOperationCurrent(operation, checkGenerationRef)) return;

      if (result.errorCode === 'SOURCE_FILE_NOT_FOUND') {
        setFileNotFound(true);
        setError(result.error);
        return;
      }

      updateDrift({ specDrift: result, lastChecked: Date.now() });
      updateStoredSpec(result.storedSpec || null);

      // Update Redux store so toolbar status stays in sync
      dispatch(setCollectionUpdate({
        scopeKey,
        hasUpdates: result.isValid !== false && result.hasChanges,
        error: result.isValid === false ? result.error : null
      }));

      // Fetch remote drift (remote spec vs collection) for collection-centric categorization
      if (result.newSpec) {
        const remoteComparison = await ipcRenderer.invoke('renderer:get-collection-drift', {
          collectionUid: operation.collectionUid,
          collectionPath: operation.collectionPathname,
          compareSpec: result.newSpec,
          workspaceContext: operation.workspaceContext
        });
        if (!isOperationCurrent(operation, checkGenerationRef)) return;
        if (remoteComparison.error) {
          console.error('Error computing remote drift:', remoteComparison.error);
          setError(remoteComparison.error);
        } else {
          updateDrift({ remoteDrift: remoteComparison });
        }
      }

      // Refresh collection drift (stored spec vs collection) — skip if no stored spec
      if (!result.storedSpecMissing) {
        await loadCollectionDrift({ clear: true });
        if (!isOperationCurrent(operation, checkGenerationRef)) return;
      }
    } catch (err) {
      if (!isOperationCurrent(operation, checkGenerationRef)) return;
      console.error('Error checking for updates:', err);
      setError(formatIpcError(err) || 'Failed to check for updates');
      dispatch(setCollectionUpdate({
        scopeKey,
        hasUpdates: false,
        error: formatIpcError(err) || 'Failed to check for updates'
      }));
    } finally {
      if (isOperationCurrent(operation, checkGenerationRef)) {
        isCheckLoadingRef.current = false;
        updateDrift({ fetching: false });
        setIsLoading(false);
      }
    }
  };

  useEffect(() => {
    if (isConfigured) {
      checkForUpdates({ sourceUrlOverride: configuredSourceUrl });
    }
  }, [configuredSourceUrl, isConfigured, scopeIdentity]);

  // Reload drift when the collection's HTTP item count differs from what was recorded at the last fetch.
  useEffect(() => {
    if (!isConfigured) return;
    const cachedCount = drift?.itemCountAtLastFetch;
    if (cachedCount !== undefined && cachedCount !== httpItemCount && !drift?.fetching) {
      loadCollectionDrift();
    }
  }, [httpItemCount, isConfigured]);

  const handleConnect = async () => {
    const operation = beginOperation(mutationGenerationRef);
    if (!operation) return;
    const trimmedUrl = sourceUrl.trim();
    if (!trimmedUrl) {
      setIsLoading(false);
      setError('Please enter a URL or select a file');
      return;
    }

    setIsLoading(true);
    setError(null);
    setFileNotFound(false);

    try {
      // Validate it's a valid OpenAPI spec before proceeding (URL only; files are validated at picker)
      if (isHttpUrl(trimmedUrl)) {
        try {
          const { specType } = await fetchAndValidateApiSpecFromUrl({ url: trimmedUrl });
          if (!isOperationCurrent(operation, mutationGenerationRef)) return;
          if (specType !== 'openapi') {
            setError('The URL does not point to a valid OpenAPI 3.x specification');
            return;
          }
        } catch {
          if (!isOperationCurrent(operation, mutationGenerationRef)) return;
          setError('The URL does not point to a valid OpenAPI 3.x specification');
          return;
        }
      }

      const { ipcRenderer } = window;

      // Validate the spec first
      const result = await ipcRenderer.invoke('renderer:compare-openapi-specs', {
        collectionUid: operation.collectionUid,
        collectionPath: operation.collectionPathname,
        sourceUrl: trimmedUrl,
        environmentContext: {
          activeEnvironmentUid: collection.activeEnvironmentUid,
          environments: collection.environments,
          runtimeVariables: collection.runtimeVariables,
          globalEnvironmentVariables: collection.globalEnvironmentVariables
        },
        workspaceContext: operation.workspaceContext
      });
      if (!isOperationCurrent(operation, mutationGenerationRef)) return;

      if (result.isValid === false) {
        updateDrift({ specDrift: result });
        setError(result.error);
        return;
      }

      // Save sync config (no spec file yet — deferred to first sync unless collection already matches)
      await ipcRenderer.invoke('renderer:update-openapi-sync-config', {
        collectionUid: operation.collectionUid,
        collectionPath: operation.collectionPathname,
        config: {
          sourceUrl: trimmedUrl,
          groupBy: 'tags',
          autoCheck: true,
          autoCheckInterval: 5
        },
        workspaceContext: operation.workspaceContext
      });
      if (!isOperationCurrent(operation, mutationGenerationRef)) return;

      // Check if collection already matches the spec
      if (result.newSpec) {
        const initialDrift = await ipcRenderer.invoke('renderer:get-collection-drift', {
          collectionUid: operation.collectionUid,
          collectionPath: operation.collectionPathname,
          compareSpec: result.newSpec,
          workspaceContext: operation.workspaceContext
        });
        if (!isOperationCurrent(operation, mutationGenerationRef)) return;

        const isInSync = !initialDrift.error
          && (!initialDrift.missing || initialDrift.missing.length === 0)
          && (!initialDrift.modified || initialDrift.modified.length === 0)
          && (!initialDrift.localOnly || initialDrift.localOnly.length === 0);

        if (isInSync) {
          // Collection matches — save spec file silently to complete setup
          await ipcRenderer.invoke('renderer:save-openapi-spec', {
            collectionUid: operation.collectionUid,
            collectionPath: operation.collectionPathname,
            specContent: result.newSpecContent || JSON.stringify(result.newSpec, null, 2),
            workspaceContext: operation.workspaceContext
          });
          if (!isOperationCurrent(operation, mutationGenerationRef)) return;
        }
      }

      toast.success('OpenAPI sync connected');
    } catch (err) {
      if (!isOperationCurrent(operation, mutationGenerationRef)) return;
      console.error('Error connecting OpenAPI sync:', err);
      setError(formatIpcError(err) || 'Failed to connect');
    } finally {
      if (isOperationCurrent(operation, mutationGenerationRef)) setIsLoading(false);
    }
  };

  const handleDisconnect = async () => {
    const operation = beginOperation(mutationGenerationRef);
    if (!operation) return;
    try {
      const { ipcRenderer } = window;
      await ipcRenderer.invoke('renderer:remove-openapi-sync-config', {
        collectionUid: operation.collectionUid,
        collectionPath: operation.collectionPathname,
        deleteSpecFile: true,
        workspaceContext: operation.workspaceContext
      });
      if (!isOperationCurrent(operation, mutationGenerationRef)) return;
      checkGenerationRef.current += 1;
      driftGenerationRef.current += 1;
      isCheckLoadingRef.current = false;
      isDriftLoadingRef.current = false;
      setIsLoading(false);
      setIsDriftLoading(false);
      setSourceUrl('');

      // Clear Redux state for this collection
      dispatch(clearCollectionState({ scopeKey }));

      // Close the openapi-spec tab if open (spec file no longer exists)
      const tabs = store.getState().tabs?.tabs || [];
      const specTab = tabs.find((t) => t.collectionUid === collection.uid && t.type === 'openapi-spec');
      if (specTab) {
        dispatch(closeTabs({ tabUids: [specTab.uid] }));
      }

      toast.success('OpenAPI sync disconnected');
    } catch (err) {
      if (!isOperationCurrent(operation, mutationGenerationRef)) return;
      console.error('Error disconnecting sync:', err);
      toast.error('Failed to disconnect sync');
    }
  };

  useLayoutEffect(() => {
    specDriftRef.current = { scopeIdentity, value: specDrift };
  }, [scopeIdentity, specDrift]);

  // Reload both drifts — passed to useEndpointActions so it can refresh after actions.
  // Uses specDriftRef to avoid stale closure over specDrift state.
  const reloadDrift = async () => {
    const operation = captureOperationScope();
    if (!isOperationScopeCurrent(operation)) return;
    await loadCollectionDrift({ clear: true });
    if (!isOperationScopeCurrent(operation)) return;
    // Refresh remoteDrift if we have a remote spec cached from the last check
    const currentSpecDrift = specDriftRef.current.scopeIdentity === scopeIdentity
      ? specDriftRef.current.value
      : null;
    if (currentSpecDrift?.newSpec) {
      try {
        const { ipcRenderer } = window;
        const remoteComparison = await ipcRenderer.invoke('renderer:get-collection-drift', {
          collectionUid: operation.collectionUid,
          collectionPath: operation.collectionPathname,
          compareSpec: currentSpecDrift.newSpec,
          workspaceContext: operation.workspaceContext
        });
        if (!isOperationScopeCurrent(operation)) return;
        if (!remoteComparison.error) {
          updateDrift({ remoteDrift: remoteComparison });
        }
      } catch (err) {
        if (!isOperationScopeCurrent(operation)) return;
        console.error('Error reloading remote drift:', err);
      }
    }
  };

  // Save connection settings from the modal
  const handleSaveSettings = async ({ sourceUrl: newUrl, autoCheck, autoCheckInterval }) => {
    const operation = beginOperation(mutationGenerationRef);
    if (!operation) return;
    const sourceUrlChanged = newUrl !== openApiSyncConfig?.sourceUrl;

    // Validate the spec before saving if source URL changed (URL only; files are validated at picker)
    // Kept outside try-catch so validation errors propagate to the caller and the modal stays open
    if (sourceUrlChanged && isHttpUrl(newUrl)) {
      let specType;
      try {
        ({ specType } = await fetchAndValidateApiSpecFromUrl({ url: newUrl }));
        if (!isOperationCurrent(operation, mutationGenerationRef)) return;
      } catch {
        if (!isOperationCurrent(operation, mutationGenerationRef)) return;
        toast.error('The URL does not point to a valid OpenAPI 3.x specification');
        throw new Error('Invalid OpenAPI specification');
      }
      if (specType !== 'openapi') {
        toast.error('The URL does not point to a valid OpenAPI 3.x specification');
        throw new Error('Invalid OpenAPI specification');
      }
    }

    try {
      const { ipcRenderer } = window;

      await ipcRenderer.invoke('renderer:update-openapi-sync-config', {
        collectionUid: operation.collectionUid,
        collectionPath: operation.collectionPathname,
        config: {
          sourceUrl: newUrl,
          autoCheck,
          autoCheckInterval
        },
        workspaceContext: operation.workspaceContext
      });
      if (!isOperationCurrent(operation, mutationGenerationRef)) return;
      setSourceUrl(newUrl);
      setFileNotFound(false);
      toast.success('Settings saved');
      // Re-check with new settings — pass newUrl directly to avoid stale closure
      await checkForUpdates({ sourceUrlOverride: newUrl });
      if (!isOperationCurrent(operation, mutationGenerationRef)) return;
    } catch (err) {
      if (!isOperationCurrent(operation, mutationGenerationRef)) return;
      console.error('Error saving settings:', err);
      toast.error('Failed to save settings');
    }
  };

  return {
    // State
    sourceUrl, setSourceUrl,
    isLoading,
    error, setError,
    fileNotFound,
    specDrift,
    collectionDrift,
    remoteDrift,
    isDriftLoading,
    storedSpec,

    // Handlers
    checkForUpdates,
    handleConnect,
    handleDisconnect,
    handleSaveSettings,
    openEndpointInTab,
    reloadDrift
  };
};

export default useOpenAPISync;
