import { useEffect, useMemo, useRef } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import {
  checkActiveWorkspaceCollectionsForUpdates,
  startOpenAPIPollSession,
  stopOpenAPIPollSession
} from 'providers/ReduxStore/slices/openapi-sync';
import { normalizePath } from 'utils/common/path';
import { uuid } from 'utils/common';

const POLL_INTERVAL = 5 * 60 * 1000; // 5 minutes

const useOpenAPISyncPolling = () => {
  const dispatch = useDispatch();

  const pollingEnabled = useSelector((state) => state.openapiSync?.pollingEnabled ?? true);
  const collections = useSelector((state) => state.collections?.collections || []);
  const { workspaces, activeWorkspaceUid } = useSelector((state) => state.workspaces);
  const activeWorkspace = workspaces.find((w) => w.uid === activeWorkspaceUid);
  const intervalRef = useRef(null);

  // Filter to only active workspace collections
  const activeWorkspaceCollections = useMemo(() => {
    if (!activeWorkspace) return [];
    return collections.filter((c) =>
      activeWorkspace.collections?.some((wc) => normalizePath(wc.path) === normalizePath(c.pathname))
    );
  }, [activeWorkspace, collections]);

  // Derive a stable boolean so polling doesn't restart on every collection mutation
  const hasSyncableCollections = useMemo(
    () => activeWorkspaceCollections.some((c) => {
      const syncConfig = c.brunoConfig?.openapi?.[0];
      return syncConfig?.sourceUrl && syncConfig.autoCheck !== false;
    }),
    [activeWorkspaceCollections]
  );

  useEffect(() => {
    if (!pollingEnabled || !hasSyncableCollections) {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
      return;
    }

    const pollSessionToken = uuid();
    dispatch(startOpenAPIPollSession({ workspaceUid: activeWorkspaceUid, token: pollSessionToken }));

    // Initial check after a short delay (to let the app initialize)
    const initialTimeout = setTimeout(() => {
      dispatch(checkActiveWorkspaceCollectionsForUpdates(pollSessionToken));
    }, 10000); // 10 seconds after app starts

    // Set up polling interval
    intervalRef.current = setInterval(() => {
      dispatch(checkActiveWorkspaceCollectionsForUpdates(pollSessionToken));
    }, POLL_INTERVAL);

    return () => {
      clearTimeout(initialTimeout);
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
      dispatch(stopOpenAPIPollSession({ workspaceUid: activeWorkspaceUid, token: pollSessionToken }));
    };
  }, [activeWorkspaceUid, dispatch, pollingEnabled, hasSyncableCollections]);

  return null;
};

export default useOpenAPISyncPolling;
