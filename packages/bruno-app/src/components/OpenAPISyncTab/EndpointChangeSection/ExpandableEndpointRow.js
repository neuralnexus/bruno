import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useDispatch, useSelector, useStore } from 'react-redux';
import {
  IconChevronRight,
  IconChevronDown,
  IconCheck,
  IconX,
  IconLoader2
} from '@tabler/icons';
import { selectOpenAPISyncScopeKey, toggleRowExpanded } from 'providers/ReduxStore/slices/openapi-sync';
import MethodBadge from 'ui/MethodBadge';
import { formatIpcError } from 'utils/common/error';
import StatusBadge from 'ui/StatusBadge';
import Help from 'components/Help';
import EndpointVisualDiff from './EndpointVisualDiff';
import { normalizePath } from 'utils/common/path';
import { getActiveWorkspaceContext } from 'utils/network';
import useScopeGeneration from '../hooks/useScopeGeneration/index';

// Expandable row - can be used with or without decision buttons
const ExpandableEndpointRow = ({ endpoint, decision, onDecisionChange, collectionPath, newSpec, showDecisions = true, decisionLabels, diffLeftLabel, diffRightLabel, swapDiffSides, collectionUid, actions, preserveValues = true }) => {
  const dispatch = useDispatch();
  const store = useStore();
  const scopeKey = useSelector((state) => selectOpenAPISyncScopeKey(state, collectionUid));
  const rowKey = endpoint.id || `${endpoint.method}-${endpoint.path}`;
  const isExpanded = useSelector((state) => {
    return state.openapiSync?.tabUiState?.[scopeKey]?.expandedRows?.[rowKey] || false;
  });
  const [isLoading, setIsLoading] = useState(false);
  const [diffData, setDiffData] = useState(null);
  const [error, setError] = useState(null);

  const scopeIdentity = `${scopeKey || ''}::${normalizePath(collectionPath || '')}::${rowKey}`;
  const { captureScopeGeneration, isScopeGenerationCurrent } = useScopeGeneration(scopeIdentity);
  const requestGenerationRef = useRef(0);

  useLayoutEffect(() => {
    requestGenerationRef.current += 1;
    setIsLoading(false);
    setDiffData(null);
    setError(null);
    return () => {
      requestGenerationRef.current += 1;
    };
  }, [scopeIdentity]);

  const loadDiffData = useCallback(async () => {
    const scopeGeneration = captureScopeGeneration();
    if (scopeGeneration === null) return;
    let workspaceContext;
    try {
      workspaceContext = getActiveWorkspaceContext(store.getState());
    } catch (_error) {
      return;
    }
    const requestGeneration = ++requestGenerationRef.current;
    const isRequestCurrent = () => requestGeneration === requestGenerationRef.current
      && isScopeGenerationCurrent(scopeGeneration);
    setIsLoading(true);
    setError(null);

    try {
      const { ipcRenderer } = window;
      const result = await ipcRenderer.invoke('renderer:get-endpoint-diff-data', {
        collectionUid,
        collectionPath,
        endpointId: endpoint.id,
        newSpec,
        preserveValues,
        workspaceContext
      });

      if (!isRequestCurrent()) return;
      if (result.error) {
        setError(result.error);
      } else {
        setDiffData(result);
      }
    } catch (err) {
      if (!isRequestCurrent()) return;
      setError(formatIpcError(err) || 'Failed to load diff data');
    } finally {
      if (isRequestCurrent()) setIsLoading(false);
    }
  }, [captureScopeGeneration, collectionPath, collectionUid, endpoint.id, isScopeGenerationCurrent, newSpec, preserveValues, store]);

  useLayoutEffect(() => {
    if (!isExpanded) {
      requestGenerationRef.current += 1;
      setDiffData(null);
      setError(null);
      setIsLoading(false);
    }
  }, [collectionPath, endpoint.id, isExpanded, newSpec, preserveValues, scopeKey]);

  useEffect(() => {
    if (isExpanded) {
      loadDiffData();
    }
  }, [isExpanded, loadDiffData]);

  const handleToggle = () => {
    if (collectionUid) {
      dispatch(toggleRowExpanded({ scopeKey, rowKey }));
    }
  };

  return (
    <div className={`endpoint-review-row ${showDecisions ? `decision-${decision}` : ''}`}>
      <div
        className="review-row-header"
        role="button"
        tabIndex={0}
        aria-expanded={isExpanded}
        onClick={handleToggle}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault(); handleToggle();
          }
        }}
      >
        <span className="expand-toggle">
          {isExpanded ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
        </span>
        <MethodBadge method={endpoint.method} />
        <span className="endpoint-path">{endpoint.path}</span>
        {endpoint.summary && <span className="endpoint-name">{endpoint.summary}</span>}
        {endpoint.name && !endpoint.summary && <span className="endpoint-name">{endpoint.name}</span>}
        {endpoint.conflict && (
          <StatusBadge
            status="danger"
            rightSection={(
              <Help icon="info" size={11} placement="top" width={250}>
                This endpoint was modified in both the spec and your collection. Choose which version to keep.
              </Help>
            )}
          >
            Conflict
          </StatusBadge>
        )}

        {actions && <div className="endpoint-actions" onClick={(e) => e.stopPropagation()}>{actions}</div>}

        {showDecisions && onDecisionChange && (
          <div className="decision-buttons" onClick={(e) => e.stopPropagation()}>
            <button
              className={`decision-btn keep ${decision === 'keep-mine' ? 'selected' : ''}`}
              onClick={() => onDecisionChange('keep-mine')}
              title="Keep your local version"
            >
              <IconX size={12} /> {decisionLabels?.keep || 'Keep Mine'}
            </button>
            <button
              className={`decision-btn accept ${decision === 'accept-incoming' ? 'selected' : ''}`}
              onClick={() => onDecisionChange('accept-incoming')}
              title="Accept the spec version"
            >
              <IconCheck size={12} /> {decisionLabels?.accept || 'Accept Spec'}
            </button>
          </div>
        )}
      </div>

      {isExpanded && (
        <div className="review-row-diff">
          {/* Spinner only on the initial load. A re-fetch (e.g. toggling Preserve)
              keeps the previous diff visible and swaps it in place, so the row
              never blanks/flickers. */}
          {isLoading && !diffData && !error && (
            <div className="diff-loading">
              <IconLoader2 size={16} className="spinning" />
              <span>Loading diff...</span>
            </div>
          )}
          {error && !diffData && (
            <div className="diff-error">
              Error: {error}
            </div>
          )}
          {diffData && !error && (
            <EndpointVisualDiff
              oldData={diffData.oldData}
              newData={diffData.newData}
              leftLabel={diffLeftLabel || 'Current (in collection)'}
              rightLabel={diffRightLabel || 'Expected (from spec)'}
              swapSides={swapDiffSides}
            />
          )}
        </div>
      )}
    </div>
  );
};

export default ExpandableEndpointRow;
