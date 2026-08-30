import { collectionSchema, environmentSchema, itemSchema } from '@usebruno/schema';
import { parseQueryParams, extractPromptVariables, getDataTypeFromValue } from '@usebruno/common/utils';
import { DEFAULT_HTTP_ITEM_SETTINGS } from '@usebruno/common';
import { REQUEST_TYPES, DEFAULT_COLLECTION_FORMAT } from 'utils/common/constants';
import cloneDeep from 'lodash/cloneDeep';
import filter from 'lodash/filter';
import find from 'lodash/find';
import get from 'lodash/get';
import set from 'lodash/set';
import trim from 'lodash/trim';
import path, { areFileSystemPathsEqual, normalizePath, isPathExternalToBasePath } from 'utils/common/path';
import { insertTaskIntoQueue } from 'providers/ReduxStore/slices/app';
import {
  armOpenRequestTaskTimeout,
  cancelTask,
  createTaskLifecycle,
  getCollectionTaskScope,
  isCollectionTaskScopeCurrent,
  isTaskLifecyclePending,
  requireTaskAcknowledgement,
  waitForTaskCompletion
} from 'providers/ReduxStore/middlewares/tasks/utils';
import toast from 'react-hot-toast';
import IpcErrorModal from 'components/Errors/IpcErrorModal/index';
import SaveFileErrorModal from 'components/Errors/SaveFileErrorModal/index';
import {
  findCollectionByUid,
  findEnvironmentInCollection,
  findItemInCollection,
  findParentItemInCollection,
  isItemAFolder,
  refreshUidsInItem,
  isItemARequest,
  getAllVariables,
  hasStructuredRequestChanges,
  hasCurrentRequestFileModeRaw,
  hasRequestFileModeRawProvenance,
  getRequestFileModeContentFingerprint,
  getRequestFileModeFingerprint,
  needsRequestFileModeMaterialization,
  replaceRequestFileModeStructuredFields,
  transformRequestToSaveToFilesystem,
  transformCollectionRootToSave,
  flattenItems,
  isScratchCollection,
  areRequestFileModeRoundTripItemsEquivalent
} from 'utils/collections';
import { uuid, waitForNextTick } from 'utils/common';
import {
  cancelNetworkRequest,
  closeWsConnection,
  connectWS,
  sendCollectionOauth2Request as _sendCollectionOauth2Request,
  sendGrpcRequest,
  sendNetworkRequest,
  sendWsRequest,
  getActiveWorkspaceContext,
  getActiveWsConnectionContext
} from 'utils/network/index';
import { callIpc } from 'utils/common/ipc';
import brunoClipboard from 'utils/bruno-clipboard';

import {
  collectionAddEnvFileEvent as _collectionAddEnvFileEvent,
  createCollection as _createCollection,
  removeCollection as _removeCollection,
  selectEnvironment as _selectEnvironment,
  applyDefaultEnvironment as _applyDefaultEnvironment,
  sortCollections as _sortCollections,
  updateCollectionMountStatus,
  moveCollection,
  deleteItem as _deleteItemFromState,
  brunoConfigUpdateEvent as _brunoConfigUpdateEvent,
  workspaceEnvUpdateEvent,
  requestCancelled,
  resetRunResults,
  responseReceived,
  updateLastAction,
  setCollectionSecurityConfig,
  updateCollectionVersion as _updateCollectionVersion,
  collectionAddOauth2CredentialsByUrl,
  collectionClearOauth2CredentialsByUrlAndCredentialsId,
  initRunRequestEvent,
  updateRunnerConfiguration as _updateRunnerConfiguration,
  updateActiveConnections,
  saveRequest as _saveRequest,
  saveEnvironment as _saveEnvironment,
  updateEnvironmentColor as _updateEnvironmentColor,
  saveCollectionDraft,
  saveFolderDraft,
  addVar,
  updateVar,
  addFolderVar,
  updateFolderVar,
  addCollectionVar,
  updateCollectionVar,
  scriptUpdateCollectionVars,
  setScriptCollVarBaseline,
  _clearScriptCollectionBaselines,
  addTransientDirectory,
  removeTransientDirectory,
  addSaveTransientRequestModal,
  updatePathParam,
  toggleCollectionFileMode as _toggleCollectionFileMode,
  updateFileContent as _updateFileContent,
  applyFileModeContent as _applyFileModeContent,
  toggleCollection,
  updateSettingsSelectedTab
} from './index';

import { each } from 'lodash';
import {
  addTab,
  cancelTabHydration,
  closeTabs as _closeTabs,
  focusTab,
  reopenLastClosedTab,
  restoreTabs,
  startTabHydration
} from 'providers/ReduxStore/slices/tabs';
import {
  clearOpenApiSyncTabState,
  getOpenAPISyncScopeKey
} from 'providers/ReduxStore/slices/openapi-sync';
import { removeCollectionFromWorkspace } from 'providers/ReduxStore/slices/workspaces';
import { resolveRequestFilename } from 'utils/common/platform';
import { interpolateUrl, parsePathParams, splitOnFirst } from 'utils/url/index';
import {
  getGlobalEnvironmentVariables,
  findCollectionByPathname,
  getReorderedItemsInTargetDirectory,
  getReorderedItemsInSourceDirectory,
  calculateDraggedItemNewPathname,
  transformFolderRootToSave,
  getTreePathFromCollectionToItem,
  mergeHeaders,
  isPathOrDescendant
} from 'utils/collections/index';
import { sanitizeName } from 'utils/common/regex';
import { applyScriptEnvVars, getScriptModifiedKeys, writesCollidingSecrets, resolveSecretNameCollision, DUPLICATE_SECRET_NAMES_ERROR } from 'utils/environments';
import { getInvalidVariableNames, invalidVariableNamesError } from 'utils/common/variables';
import { safeParseJSON, safeStringifyJSON } from 'utils/common/index';
import { resolveInheritedAuth } from 'utils/auth';
import { migrationStarted, migrationCancelRequested, migrationEnded } from 'providers/ReduxStore/slices/collection-migration';
import { flushSnapshotNow } from 'providers/ReduxStore/middlewares/snapshot/middleware';
import { saveGlobalEnvironment, _clearScriptGlobalEnvBaseline } from 'providers/ReduxStore/slices/global-environments';
import { getTabToFocusForCurrentWorkspace } from 'providers/ReduxStore/slices/workspaces/getTabToFocusForCurrentWorkspace';
import { getWorkspaceSwitchGeneration } from 'providers/ReduxStore/workspace-switch-generation';
import { clearPersistedScope } from 'hooks/usePersistedState/PersistedScopeProvider';
import {
  getCollectionEnvironmentPath,
  findCollectionEnvironmentFromSnapshot,
  hydrateCollectionTabs,
  hydrateSnapshotLookups,
  serializeActiveTab,
  serializeTab
} from 'utils/snapshot';

// generate a unique names
const generateUniqueName = (originalName, existingItems, isFolder) => {
  // Extract base name by removing any existing " (number)" suffix
  const baseName = originalName.replace(/\s*\(\d+\)$/, '');
  const baseFilename = sanitizeName(baseName);

  // Get normalized filenames for items of the same type
  const existingFilenames = existingItems
    .filter((item) => isFolder ? item.type === 'folder' : item.type !== 'folder')
    .map((item) => {
      let filename = trim(item.filename);
      // For requests, remove file extension (.bru, .yml, .yaml)
      return isFolder ? filename : filename.replace(/\.(bru|yml|yaml)$/, '');
    });

  // Check if base name conflicts with existing items
  if (!existingFilenames.includes(baseFilename)) {
    return { newName: baseName, newFilename: baseFilename };
  }

  // Find highest counter among conflicting names
  const counters = existingFilenames
    .filter((filename) => filename === baseFilename || filename.startsWith(`${baseFilename} (`))
    .map((filename) => {
      if (filename === baseFilename) return 0;
      const match = filename.match(/\((\d+)\)$/);
      return match ? parseInt(match[1], 10) : 0;
    });

  const nextCounter = Math.max(0, ...counters) + 1;
  return {
    newName: `${baseName} (${nextCounter})`,
    newFilename: `${baseFilename} (${nextCounter})`
  };
};

const generateDuplicateRequestName = (sourceName, existingNames) => {
  const baseName = `${trim(sourceName) || 'Untitled Request'} copy`;
  const normalizedNames = new Set(existingNames.map((name) => trim(name).toLowerCase()));
  let candidate = baseName;
  let counter = 1;

  while (normalizedNames.has(candidate.toLowerCase())) {
    candidate = `${baseName} (${counter})`;
    counter += 1;
  }

  return candidate;
};

// The backing file only bootstraps a watcher item. The full request is restored
// in memory so an interrupted app session cannot orphan copied secrets.
const createDuplicateRequestBootstrap = ({ type, filename, seq }) => {
  const bootstrapUrl = type === 'ws-request'
    ? 'ws://example.invalid'
    : type === 'grpc-request'
      ? 'grpc://example.invalid'
      : 'https://example.invalid';
  const item = {
    uid: uuid(),
    type,
    name: 'Temporary request',
    filename,
    seq,
    tags: [],
    examples: [],
    request: {
      url: bootstrapUrl,
      headers: [],
      auth: { mode: 'inherit' },
      vars: { req: [], res: [] },
      script: { req: null, res: null },
      assertions: [],
      tests: null,
      docs: null
    }
  };

  if (type === 'grpc-request') {
    item.request.method = '';
    item.request.methodType = '';
    item.request.protoPath = null;
    item.request.body = {
      mode: 'grpc',
      grpc: [{ name: 'message 1', content: '{}' }]
    };
    item.settings = {};
    return item;
  }

  if (type === 'ws-request') {
    item.request.body = {
      mode: 'ws',
      ws: [{ uid: uuid(), name: 'message 1', type: 'json', content: '' }]
    };
    item.settings = { timeout: 0, keepAliveInterval: 0 };
    return item;
  }

  item.request.method = type === 'graphql-request' ? 'POST' : 'GET';
  item.request.params = [];
  item.request.body = type === 'graphql-request'
    ? { mode: 'graphql', graphql: { query: '', variables: '' } }
    : {
        mode: 'none',
        json: null,
        text: null,
        xml: null,
        sparql: null,
        multipartForm: [],
        formUrlEncoded: [],
        file: []
      };
  item.settings = cloneDeep(DEFAULT_HTTP_ITEM_SETTINGS);
  return item;
};

const deleteTransientRequestBootstrap = async (ipcRenderer, fullPathname, transientRoot) => {
  const cleanupResult = await ipcRenderer.invoke(
    'renderer:delete-transient-requests',
    [fullPathname],
    transientRoot
  );
  if (cleanupResult?.errors?.length) {
    throw new Error(cleanupResult.errors.map((result) => result.error).join(', '));
  }
  const unsafeSkips = cleanupResult?.skipped?.filter((result) => result.reason !== 'File does not exist') || [];
  if (unsafeSkips.length > 0) {
    throw new Error(unsafeSkips.map((result) => result.reason).join(', '));
  }
};

const createRequestFileAndQueueOpen = async ({
  dispatch,
  getState,
  collection,
  fullPathname,
  item,
  preview = true,
  replacePreview = true
}) => {
  const { ipcRenderer } = window;
  const taskUid = uuid();
  const state = getState();
  const taskScope = getCollectionTaskScope(state, collection);
  const taskLifecycle = createTaskLifecycle(taskUid);
  const transientRoot = isScratchCollection(collection, state.workspaces?.workspaces || [])
    ? collection.pathname
    : item.isTransient
      ? state.collections.tempDirectories?.[collection.uid]
      : null;

  dispatch(insertTaskIntoQueue({
    uid: taskUid,
    taskLifecycleId: taskLifecycle.lifecycleId,
    type: 'OPEN_REQUEST',
    collectionUid: collection.uid,
    ...taskScope,
    itemPathname: fullPathname,
    preview,
    replacePreview,
    ...(transientRoot ? { transientRequest: { draftSnapshot: cloneDeep(item) } } : {})
  }));

  let result;
  try {
    result = await ipcRenderer.invoke('renderer:new-request', fullPathname, item);
    if (isTaskLifecyclePending(taskLifecycle)) {
      dispatch(armOpenRequestTaskTimeout({ taskUid, lifecycleId: taskLifecycle.lifecycleId }));
    }
    if (transientRoot) {
      requireTaskAcknowledgement(
        await waitForTaskCompletion(taskLifecycle),
        'The transient request could not be opened'
      );
    }
    return result;
  } catch (error) {
    if (isTaskLifecyclePending(taskLifecycle)) {
      dispatch(cancelTask({
        taskUid,
        lifecycleId: taskLifecycle.lifecycleId,
        reason: 'request write failed'
      }));
    }
    if (transientRoot) {
      const latestState = getState();
      const latestCollection = findCollectionByUid(latestState.collections.collections, collection.uid);
      const openedItem = latestCollection
        ? flattenItems(latestCollection.items).find((candidate) => candidate.pathname === fullPathname)
        : null;
      const openedTab = latestState.tabs?.tabs?.find((tab) => tab.pathname === fullPathname);
      let bootstrapDeleted = false;
      try {
        await deleteTransientRequestBootstrap(ipcRenderer, fullPathname, transientRoot);
        bootstrapDeleted = true;
      } catch (cleanupError) {
        console.error('Failed to clean up transient request:', cleanupError);
      }
      if (bootstrapDeleted && openedItem) {
        dispatch(_deleteItemFromState({ itemUid: openedItem.uid, collectionUid: collection.uid }));
      }
      if (bootstrapDeleted && openedTab) {
        dispatch(_closeTabs({ tabUids: [openedTab.uid], recordRecentlyClosed: false, force: true }));
      }
    }
    throw error;
  }
};

const collectionMountPromises = new Map();
const collectionMountGenerations = new Map();
const collectionMountBackendGenerations = new Map();
export const forgetCollectionMountBackendGeneration = (collectionUid) => {
  collectionMountBackendGenerations.delete(collectionUid);
};
const pendingRequestSaves = new Set();
const pendingFileModePreparations = new Map();
let nextFileModeTransitionToken = 0;
const getRequestSaveKey = (collectionUid, itemUid) => `${collectionUid}:${itemUid}`;

const cancelPendingFileModePreparation = (collectionUid) => {
  const preparation = pendingFileModePreparations.get(collectionUid);
  if (preparation) preparation.cancelled = true;
  return preparation?.done || Promise.resolve();
};

const waitForPendingFileModePreparations = async (collectionUid) => {
  while (pendingFileModePreparations.has(collectionUid)) {
    await pendingFileModePreparations.get(collectionUid).done;
  }
};

export const invalidateCollectionMount = (collectionUid, { backendTeardownStarted = false } = {}) => (dispatch, getState) => {
  const state = getState?.();
  const collection = findCollectionByUid(state?.collections?.collections || [], collectionUid);
  const knownGeneration = collectionMountGenerations.get(collectionUid)
    ?? (Number.isSafeInteger(collection?.mountGeneration) ? collection.mountGeneration : 0);
  const invalidatedGeneration = knownGeneration + 1;
  collectionMountGenerations.set(collectionUid, invalidatedGeneration);
  const pendingMount = collectionMountPromises.get(collectionUid);
  if (pendingMount) pendingMount.invalidated = true;
  cancelPendingFileModePreparation(collectionUid);

  const collectionPathname = collection?.pathname || pendingMount?.collectionPathname;
  const mountedOwner = collection?.mountBackend && Number.isSafeInteger(collection?.mountBackendGeneration)
    ? { backend: collection.mountBackend, backendGeneration: collection.mountBackendGeneration }
    : null;
  let externallySettledOwner = null;
  if (backendTeardownStarted && pendingMount) {
    externallySettledOwner = {
      backend: pendingMount.backend,
      backendGeneration: pendingMount.backendGeneration + (pendingMount.backendMounted ? 1 : 0)
    };
  } else if (backendTeardownStarted && mountedOwner) {
    externallySettledOwner = {
      backend: mountedOwner.backend,
      backendGeneration: mountedOwner.backendGeneration + 1
    };
  }

  if (externallySettledOwner) {
    collectionMountBackendGenerations.set(collectionUid, externallySettledOwner.backendGeneration);
  }
  dispatch(updateCollectionMountStatus({
    collectionUid,
    mountStatus: 'unmounted',
    mountGeneration: invalidatedGeneration,
    ...(externallySettledOwner ? {
      mountBackend: externallySettledOwner.backend,
      mountBackendGeneration: externallySettledOwner.backendGeneration
    } : {}),
    replaceMountOwner: true
  }));

  if (backendTeardownStarted) return Promise.resolve();

  const abortOwner = pendingMount?.backendMounted
    ? pendingMount
    : mountedOwner;
  if (abortOwner && collectionPathname) {
    abortOwner.abortRequested = true;
    return callIpc('renderer:abort-collection-mount', {
      backend: abortOwner.backend,
      collectionUid,
      collectionPathname,
      generation: abortOwner.backendGeneration
    }).then(() => {
      const settledBackendGeneration = abortOwner.backendGeneration + 1;
      collectionMountBackendGenerations.set(collectionUid, settledBackendGeneration);
      dispatch(updateCollectionMountStatus({
        collectionUid,
        mountGeneration: invalidatedGeneration,
        mountBackend: abortOwner.backend,
        mountBackendGeneration: settledBackendGeneration
      }));
    }).catch(() => {});
  }
  return Promise.resolve();
};

export const renameCollection = (newName, collectionUid) => (dispatch, getState) => {
  const state = getState();
  const collection = findCollectionByUid(state.collections.collections, collectionUid);

  return new Promise((resolve, reject) => {
    if (!collection) {
      return reject(new Error('Collection not found'));
    }
    const { ipcRenderer } = window;
    ipcRenderer.invoke('renderer:rename-collection', newName, collection.pathname).then(resolve).catch(reject);
  });
};

const isFileModeSupportedItem = (item) => Boolean(item && (isItemARequest(item) || item.type === 'app'));

const parseAndValidateFileModeContent = async ({ item, content, format }) => {
  const parsedItem = await window.ipcRenderer.invoke('renderer:convert-to-json', item, content, format);
  if (!parsedItem || typeof parsedItem !== 'object' || Array.isArray(parsedItem)) {
    throw new Error('Invalid request content');
  }

  const parsedItemToValidate = cloneDeep(parsedItem);
  delete parsedItemToValidate.isTransient;
  await itemSchema.validate(parsedItemToValidate);
  if (parsedItemToValidate.type !== item.type || !isFileModeSupportedItem(parsedItemToValidate)) {
    throw new Error('File Mode content type does not match the open item');
  }
  return parsedItem;
};

export const saveRequest = (itemUid, collectionUid, silent = false) => (dispatch, getState) => {
  const state = getState();
  const collection = findCollectionByUid(state.collections.collections, collectionUid);
  const tempDirectory = state.collections.tempDirectories?.[collectionUid];
  return new Promise((resolve, reject) => {
    if (!collection) {
      return reject(new Error('Collection not found'));
    }
    if (isFileModePreparationPending(collectionUid)) {
      return reject(new Error('Wait for File Mode to finish preparing before saving'));
    }

    const collectionCopy = cloneDeep(collection);
    const item = findItemInCollection(collectionCopy, itemUid);
    if (!item) {
      return reject(new Error('Not able to locate item'));
    }
    if (hasCurrentRequestFileModeRaw(item)) {
      const raw = item.draft?.raw ?? item.raw;
      dispatch(saveFile(raw, itemUid, collectionUid, silent)).then(resolve).catch(reject);
      return;
    }

    const isTransient = item.isTransient || (tempDirectory && item.pathname.startsWith(tempDirectory));
    if (isTransient) {
      dispatch(addSaveTransientRequestModal({ item, collection }));
      return reject();
    }

    const itemToSave = transformRequestToSaveToFilesystem(item);
    const { ipcRenderer } = window;
    const saveKey = getRequestSaveKey(collectionUid, itemUid);
    if (pendingRequestSaves.has(saveKey)) {
      return reject(new Error('Request save is already in progress'));
    }
    pendingRequestSaves.add(saveKey);

    itemSchema
      .validate(itemToSave)
      .then(() => ipcRenderer.invoke('renderer:save-request', item.pathname, itemToSave, collection.format))
      .then(() => {
        if (!silent) {
          toast.success('Request saved successfully');
        }
        dispatch(
          _saveRequest({
            itemUid,
            collectionUid
          })
        );
      })
      .then(resolve)
      .catch((err) => {
        toast.error(err.message || 'Failed to save request!');
        reject(err);
      })
      .finally(() => pendingRequestSaves.delete(saveKey));
  });
};

export const saveFile = (content, itemUid, collectionUid, silent = false) => async (dispatch, getState) => {
  await waitForPendingFileModePreparations(collectionUid);
  const state = getState();
  const collection = findCollectionByUid(state.collections.collections, collectionUid);
  const tempDirectory = state.collections.tempDirectories?.[collectionUid];

  if (!collection) {
    throw new Error('Collection not found');
  }

  const collectionCopy = cloneDeep(collection);
  const item = findItemInCollection(collectionCopy, itemUid);

  // Item is not used to save the bru file
  // This is to validate if the bru content is associated with a valid item
  if (!item) {
    throw new Error('Not able to locate item');
  }
  if (pendingRequestSaves.has(getRequestSaveKey(collectionUid, itemUid))) {
    throw new Error('Request save is already in progress');
  }
  if (needsRequestFileModeMaterialization(item)) {
    throw new Error('Wait for File Mode to finish preparing before saving');
  }
  if (typeof item.draft?.raw === 'string'
    && (hasCurrentRequestFileModeRaw(item)
      || hasRequestFileModeRawProvenance(item)
      || item.draft.fileModeRawParsed
      || item.hasFileModeDraft)) {
    content = item.draft.raw;
  }

  const isTransient = item.isTransient || (tempDirectory && item.pathname.startsWith(tempDirectory));
  if (isTransient) {
    if (!silent) {
      dispatch(addSaveTransientRequestModal({ item, collection }));
    }
    throw new Error('Cannot save transient request');
  }

  const { ipcRenderer } = window;
  const saveKey = getRequestSaveKey(collectionUid, itemUid);
  pendingRequestSaves.add(saveKey);
  try {
    try {
      if (isFileModeSupportedItem(item)) {
        await parseAndValidateFileModeContent({
          item,
          content,
          format: collection.format || DEFAULT_COLLECTION_FORMAT
        });
      }
    } catch (err) {
      if (!silent) {
        toast.custom(<SaveFileErrorModal error={err.message} />);
      }
      throw err;
    }

    try {
      await ipcRenderer.invoke('renderer:save-file', item.pathname, content);
      if (!silent) {
        toast.success('File saved successfully!');
      }
    } catch (err) {
      if (!silent) {
        toast.error('Failed to save file!');
      }
      throw err;
    }
  } finally {
    pendingRequestSaves.delete(saveKey);
  }
};

export const saveMultipleRequests = (items) => async (dispatch, getState) => {
  const collectionUids = [...new Set(items.map((item) => item.collectionUid).filter(Boolean))];
  const pendingPreparations = collectionUids
    .filter((collectionUid) => pendingFileModePreparations.has(collectionUid))
    .map(waitForPendingFileModePreparations);
  if (pendingPreparations.length > 0) await Promise.all(pendingPreparations);

  const state = getState();
  const { collections } = state.collections;
  const latestItems = items.map((item) => {
    const collection = findCollectionByUid(collections, item.collectionUid);
    const latestItem = collection ? findItemInCollection(collection, item.uid) : null;
    return latestItem ? { ...latestItem, collectionUid: item.collectionUid } : item;
  });

  if (latestItems.some((item) => item.isTransient)) {
    return Promise.reject(new Error('Transient requests must be saved individually'));
  }

  const itemsToSave = [];
  const rawItemsToSave = [];
  const structuredSaveKeys = [];
  each(latestItems, (item) => {
    const collection = findCollectionByUid(collections, item.collectionUid);
    if (collection) {
      if (hasCurrentRequestFileModeRaw(item)) {
        rawItemsToSave.push(item);
        return;
      }
      const itemToSave = transformRequestToSaveToFilesystem(item);
      const itemIsValid = itemSchema.validateSync(itemToSave);
      if (itemIsValid) {
        structuredSaveKeys.push(getRequestSaveKey(item.collectionUid, item.uid));
        itemsToSave.push({
          item: itemToSave,
          pathname: item.pathname,
          format: collection.format
        });
      }
    }
  });

  const { ipcRenderer } = window;
  if (structuredSaveKeys.some((saveKey) => pendingRequestSaves.has(saveKey))) {
    throw new Error('A request save is already in progress');
  }
  structuredSaveKeys.forEach((saveKey) => pendingRequestSaves.add(saveKey));

  try {
    // Defer invocation so synchronous dispatch/IPC failures become settled results
    // and cannot bypass the lock cleanup below.
    const rawSavePromises = rawItemsToSave.map((item) => Promise.resolve().then(() => (
      dispatch(saveFile(item.draft?.raw ?? item.raw, item.uid, item.collectionUid, true))
    )));
    const structuredSave = itemsToSave.length > 0
      ? Promise.resolve().then(() => ipcRenderer.invoke('renderer:save-multiple-requests', itemsToSave))
      : Promise.resolve();
    const results = await Promise.allSettled([structuredSave, ...rawSavePromises]);
    const failedSave = results.find((result) => result.status === 'rejected');
    if (failedSave) {
      toast.error('Failed to save requests!');
      throw failedSave.reason;
    }
  } finally {
    structuredSaveKeys.forEach((saveKey) => pendingRequestSaves.delete(saveKey));
  }
};

export const saveCollectionRoot = (collectionUid) => (dispatch, getState) => {
  const state = getState();
  const collection = findCollectionByUid(state.collections.collections, collectionUid);

  return new Promise((resolve, reject) => {
    if (!collection) {
      return reject(new Error('Collection not found'));
    }

    const collectionCopy = cloneDeep(collection);

    // Transform collection root (uses draft if exists)
    const collectionRootToSave = transformCollectionRootToSave(collectionCopy);
    const { ipcRenderer } = window;

    ipcRenderer
      .invoke('renderer:save-collection-root', collectionCopy.pathname, collectionRootToSave, collectionCopy.brunoConfig)
      .then(() => {
        toast.success('Collection Settings saved successfully');
        dispatch(saveCollectionDraft({ collectionUid }));
      })
      .then(resolve)
      .catch((err) => {
        toast.error('Failed to save collection settings!');
        reject(err);
      });
  });
};

export const saveCollectionVersion = (collectionUid, version) => (dispatch, getState) => {
  const state = getState();
  const collection = findCollectionByUid(state.collections.collections, collectionUid);

  return new Promise((resolve, reject) => {
    if (!collection) {
      return reject(new Error('Collection not found'));
    }

    const updatedVersion = typeof version === 'string' ? version.trim() : '';

    const brunoConfigToSave = { ...(collection.brunoConfig || {}) };
    if (updatedVersion) {
      brunoConfigToSave.version = updatedVersion;
    } else {
      delete brunoConfigToSave.version;
    }

    const { ipcRenderer } = window;

    ipcRenderer
      .invoke('renderer:update-bruno-config', brunoConfigToSave, collection.pathname, collection.root)
      .then(() => {
        dispatch(_updateCollectionVersion({ collectionUid, version: updatedVersion }));
        toast.success('Collection version updated');
      })
      .then(resolve)
      .catch((err) => {
        toast.error('Failed to update collection version');
        reject(err);
      });
  });
};

export const saveFolderRoot = (collectionUid, folderUid, silent = false) => (dispatch, getState) => {
  const state = getState();
  const collection = findCollectionByUid(state.collections.collections, collectionUid);
  const folder = findItemInCollection(collection, folderUid);

  return new Promise((resolve, reject) => {
    if (!collection) {
      return reject(new Error('Collection not found'));
    }

    if (!folder) {
      return reject(new Error('Folder not found'));
    }

    const { ipcRenderer } = window;

    // Use draft if it exists, otherwise use root
    const folderRootToSave = transformFolderRootToSave(folder);

    const folderData = {
      name: folder.name,
      folderPathname: folder.pathname,
      collectionPathname: collection.pathname,
      root: folderRootToSave
    };

    ipcRenderer
      .invoke('renderer:save-folder-root', folderData)
      .then(() => {
        if (!silent) {
          toast.success('Folder Settings saved successfully');
        }
        // If there was a draft, save it to root and clear the draft
        if (folder.draft) {
          dispatch(saveFolderDraft({ collectionUid, folderUid }));
        }
      })
      .then(resolve)
      .catch((err) => {
        toast.error('Failed to save folder settings!');
        reject(err);
      });
  });
};

export const saveMultipleCollections = (collectionDrafts) => (dispatch, getState) => {
  const state = getState();
  const { collections } = state.collections;

  return new Promise((resolve, reject) => {
    const savePromises = [];

    each(collectionDrafts, (collectionDraft) => {
      const collection = findCollectionByUid(collections, collectionDraft.collectionUid);
      if (collection) {
        const collectionCopy = cloneDeep(collection);
        const collectionRootToSave = transformCollectionRootToSave(collectionCopy);
        const { ipcRenderer } = window;

        const collectionSavePromises = [
          ipcRenderer.invoke('renderer:save-collection-root', collectionCopy.pathname, collectionRootToSave, collectionCopy.brunoConfig)
        ];

        if (collectionCopy.draft?.brunoConfig) {
          collectionSavePromises.push(ipcRenderer.invoke('renderer:update-bruno-config', collectionCopy.draft.brunoConfig, collectionCopy.pathname, collectionCopy.root));
        }

        savePromises.push(
          Promise.all(collectionSavePromises).then(() => {
            dispatch(saveCollectionDraft({ collectionUid: collectionDraft.collectionUid }));
          })
        );
      }
    });

    Promise.all(savePromises)
      .then(() => resolve())
      .catch((err) => {
        toast.error('Failed to save collection settings!');
        reject(err);
      });
  });
};

export const saveMultipleFolders = (folderDrafts) => (dispatch, getState) => {
  const state = getState();
  const { collections } = state.collections;

  return new Promise((resolve, reject) => {
    const savePromises = [];

    each(folderDrafts, (folderDraft) => {
      const collection = findCollectionByUid(collections, folderDraft.collectionUid);
      const folder = collection ? findItemInCollection(collection, folderDraft.folderUid) : null;

      if (collection && folder) {
        const folderRootToSave = transformFolderRootToSave(folder);
        const folderData = {
          name: folder.name,
          folderPathname: folder.pathname,
          collectionPathname: collection.pathname,
          root: folderRootToSave
        };

        const { ipcRenderer } = window;
        const savePromise = ipcRenderer
          .invoke('renderer:save-folder-root', folderData)
          .then(() => {
            if (folder.draft) {
              dispatch(saveFolderDraft({ collectionUid: folderDraft.collectionUid, folderUid: folderDraft.folderUid }));
            }
          });

        savePromises.push(savePromise);
      }
    });

    Promise.all(savePromises)
      .then(resolve)
      .catch((err) => {
        toast.error('Failed to save folder settings!');
        reject(err);
      });
  });
};

export const sendCollectionOauth2Request = (collectionUid, itemUid) => (dispatch, getState) => {
  const state = getState();
  const { globalEnvironments, activeGlobalEnvironmentUid } = state.globalEnvironments;
  const collection = findCollectionByUid(state.collections.collections, collectionUid);

  return new Promise((resolve, reject) => {
    if (!collection) {
      return reject(new Error('Collection not found'));
    }

    let collectionCopy = cloneDeep(collection);

    // add selected global env variables to the collection object
    const globalEnvironmentVariables = getGlobalEnvironmentVariables({
      globalEnvironments,
      activeGlobalEnvironmentUid
    });
    collectionCopy.globalEnvironmentVariables = globalEnvironmentVariables;

    const environment = findEnvironmentInCollection(collectionCopy, collection.activeEnvironmentUid);

    _sendCollectionOauth2Request(collectionCopy, environment, collectionCopy.runtimeVariables)
      .then((response) => {
        if (response?.data?.error) {
          toast.error(response?.data?.error);
        } else {
          toast.success('Request made successfully');
        }
        return response;
      })
      .then(resolve)
      .catch((err) => {
        toast.error(err.message);
      });
  });
};

export const wsConnectOnly = (item, collectionUid) => (dispatch, getState) => {
  const state = getState();
  const { globalEnvironments, activeGlobalEnvironmentUid } = state.globalEnvironments;
  const collection = findCollectionByUid(state.collections.collections, collectionUid);

  return new Promise(async (resolve, reject) => {
    if (!collection) {
      return reject(new Error('Collection not found'));
    }
    let workspaceContext;
    try {
      workspaceContext = getActiveWsConnectionContext(state, collection);
    } catch (error) {
      return reject(error);
    }

    let collectionCopy = cloneDeep(collection);

    const itemCopy = cloneDeep(item);

    const requestUid = uuid();
    itemCopy.requestUid = requestUid;

    const globalEnvironmentVariables = getGlobalEnvironmentVariables({
      globalEnvironments,
      activeGlobalEnvironmentUid
    });
    collectionCopy.globalEnvironmentVariables = globalEnvironmentVariables;

    const environment = findEnvironmentInCollection(collectionCopy, collectionCopy.activeEnvironmentUid);

    // WS connect does not run user scripts — no baseline to clear.

    connectWS(itemCopy, collectionCopy, environment, collectionCopy.runtimeVariables, { connectOnly: true }, workspaceContext)
      .then(resolve)
      .catch((err) => {
        toast.error(err.message);
      });
  });
};

/**
 * Extract prompt variables from a request, collection, and environment variables.
 * Tries to respect the hierarchy of the variables and avoid unnecessary prompts as much as possible
 *
 * @param {*} item
 * @param {*} collection
 * @returns {Promise<Object>} A promise that resolves with the prompt variables or null if no prompt variables are found
 */
const extractPromptVariablesForRequest = async (item, collection) => {
  return new Promise(async (resolve, reject) => {
    // Ensure window contains promptForVariables function
    if (typeof window === 'undefined' || typeof window.promptForVariables !== 'function') {
      console.error('Failed to initialize prompt variables: window.promptForVariables is not available. '
        + 'This may indicate an initialization issue with the app environment.');
      return resolve(null);
    }

    const prompts = [];
    const request = item.draft?.request ?? item.request ?? {};
    const allVariables = getAllVariables(collection, item);
    const clientCertConfig = get(collection, 'brunoConfig.clientCertificates.certs', []);
    const requestTreePath = getTreePathFromCollectionToItem(collection, item);
    // Get active headers from collection, folders, and request by priority order
    const headers = mergeHeaders(collection, request, requestTreePath);
    // Get request auth or inherited auth
    const resolvedAuthRequest = resolveInheritedAuth(item, collection);

    for (let clientCert of clientCertConfig) {
      const domain = interpolateUrl({ url: clientCert?.domain, variables: allVariables });

      if (domain) {
        const hostRegex = '^(https:\\/\\/|grpc:\\/\\/|grpcs:\\/\\/)?' + domain.replaceAll('.', '\\.').replaceAll('*', '.*');
        const requestUrl = interpolateUrl({ url: request.url, variables: allVariables });
        if (requestUrl.match(hostRegex)) {
          prompts.push(...extractPromptVariables(clientCert));
        }
      }
    }

    // Attempt to extract unique prompt variables from anywhere in the request and environment variables.
    prompts.push(...extractPromptVariables(allVariables));
    prompts.push(...extractPromptVariables(request.body?.[request.body.mode]));
    prompts.push(...extractPromptVariables(headers));
    prompts.push(...extractPromptVariables(request.params));
    prompts.push(...extractPromptVariables(resolvedAuthRequest.auth));
    prompts.push(...extractPromptVariables(request.url));

    // Remove duplicates
    const uniquePrompts = Array.from(new Set(prompts));

    // If no prompt variables are found, return null
    if (!uniquePrompts?.length) {
      return resolve(null);
    }

    try {
      // Prompt user for values if any prompt variables are found
      const userValues = await window.promptForVariables(uniquePrompts);
      const promptVariables = {};
      // Populate runtimeVariables with user input for prompt variables
      for (const prompt of uniquePrompts) {
        promptVariables[`?${prompt}`] = userValues[prompt] ?? '';
      }

      return resolve(promptVariables);
    } catch (error) {
      return reject(error);
    }
  });
};

export const sendRequest = (item, collectionUid) => (dispatch, getState) => {
  const state = getState();
  const { globalEnvironments, activeGlobalEnvironmentUid } = state.globalEnvironments;
  const collection = findCollectionByUid(state.collections.collections, collectionUid);
  const itemUid = item?.uid;

  return new Promise(async (resolve, reject) => {
    if (!collection) {
      return reject(new Error('Collection not found'));
    }
    let workspaceContext;
    try {
      workspaceContext = item.type === 'ws-request'
        ? getActiveWsConnectionContext(state, collection)
        : getActiveWorkspaceContext(state);
    } catch (error) {
      return reject(error);
    }

    if (item.response?.stream?.running && item.cancelTokenUid) {
      await dispatch(cancelRequest(item.cancelTokenUid, item, collection));
    }

    let collectionCopy = cloneDeep(collection);

    const itemCopy = cloneDeep(item);

    // add selected global env variables to the collection object
    const globalEnvironmentVariables = getGlobalEnvironmentVariables({
      globalEnvironments,
      activeGlobalEnvironmentUid
    });
    collectionCopy.globalEnvironmentVariables = globalEnvironmentVariables;

    const requestUid = uuid();
    itemCopy.requestUid = requestUid;

    try {
      const promptVariables = await extractPromptVariablesForRequest(itemCopy, collectionCopy);
      collectionCopy.promptVariables = promptVariables ?? {};
    } catch (error) {
      if (error === 'cancelled') {
        return resolve(); // Resolve without error if user cancels prompt
      }
      return reject(error);
    }

    dispatch(clearScriptVariableBaselines(collectionUid));

    await dispatch(
      initRunRequestEvent({
        requestUid,
        itemUid,
        collectionUid
      })
    );

    const environment = findEnvironmentInCollection(collectionCopy, collectionCopy.activeEnvironmentUid);
    const isGrpcRequest = itemCopy.type === 'grpc-request';
    const isWsRequest = itemCopy.type === 'ws-request';
    if (isGrpcRequest) {
      sendGrpcRequest(itemCopy, collectionCopy, environment, collectionCopy.runtimeVariables, workspaceContext)
        .then(resolve)
        .catch((err) => {
          toast.error(err.message);
        });
    } else if (isWsRequest) {
      const wsMessages = itemCopy.draft?.request?.body?.ws || itemCopy.request?.body?.ws || [];
      const wsSelectedMessageIndex = Math.max(0, wsMessages.findIndex((msg) => msg.selected));
      sendWsRequest(itemCopy, collectionCopy, environment, collectionCopy.runtimeVariables, wsSelectedMessageIndex, workspaceContext)
        .then(resolve)
        .catch((err) => {
          toast.error(err.message);
        });
    } else {
      sendNetworkRequest(itemCopy, collectionCopy, environment, collectionCopy.runtimeVariables, workspaceContext)
        .then((response) => {
          const { requestSent, ...responseData } = response;
          // Ensure any timestamps in the response are converted to numbers
          const serializedResponse = {
            ...responseData,
            timeline: responseData.timeline?.map((entry) => ({
              ...entry,
              timestamp: entry.timestamp instanceof Date ? entry.timestamp.getTime() : entry.timestamp
            }))
          };

          return dispatch(
            responseReceived({
              itemUid,
              collectionUid,
              response: serializedResponse,
              requestSent
            })
          );
        })
        .then(resolve)
        .catch((err) => {
          const request = itemCopy.draft?.request || itemCopy.request;
          const requestSent = request ? { url: request.url, method: request.method } : undefined;

          if (err && err.message === 'Error invoking remote method \'send-http-request\': Error: Request cancelled') {
            dispatch(
              responseReceived({
                itemUid,
                collectionUid,
                response: null,
                requestSent
              })
            );
            return;
          }

          const errorResponse = {
            status: 'Error',
            isError: true,
            error: err.message ?? 'Something went wrong',
            size: 0,
            duration: 0
          };

          dispatch(
            responseReceived({
              itemUid,
              collectionUid,
              response: errorResponse,
              requestSent
            })
          );
        });
    }
  });
};

export const cancelRequest = (cancelTokenUid, item, collection) => (dispatch) => {
  return cancelNetworkRequest(cancelTokenUid)
    .then(() => {
      dispatch(
        requestCancelled({
          itemUid: item.uid,
          collectionUid: collection.uid
        })
      );
    })
    .catch((err) => console.log(err));
};

export const cancelRunnerExecution = (cancelTokenUid) => (dispatch) => {
  cancelNetworkRequest(cancelTokenUid).catch((err) => console.log(err));
};

export const runCollectionFolder
  = (collectionUid, folderUid, recursive, delay, tags, selectedRequestUids) => (dispatch, getState) => {
    const state = getState();
    const { globalEnvironments, activeGlobalEnvironmentUid } = state.globalEnvironments;
    const collection = findCollectionByUid(state.collections.collections, collectionUid);

    return new Promise((resolve, reject) => {
      if (!collection) {
        return reject(new Error('Collection not found'));
      }

      let collectionCopy = cloneDeep(collection);

      // add selected global env variables to the collection object
      const globalEnvironmentVariables = getGlobalEnvironmentVariables({
        globalEnvironments,
        activeGlobalEnvironmentUid
      });
      collectionCopy.globalEnvironmentVariables = globalEnvironmentVariables;

      const folder = findItemInCollection(collectionCopy, folderUid);

      if (folderUid && !folder) {
        return reject(new Error('Folder not found'));
      }

      const environment = findEnvironmentInCollection(collectionCopy, collection.activeEnvironmentUid);

      dispatch(
        resetRunResults({
          collectionUid: collection.uid
        })
      );

      const { ipcRenderer } = window;
      const workspaceContext = getActiveWorkspaceContext(getState());
      ipcRenderer
        .invoke(
          'renderer:run-collection-folder',
          folder,
          collectionCopy,
          environment,
          collectionCopy.runtimeVariables,
          recursive,
          delay,
          tags,
          selectedRequestUids,
          workspaceContext
        )
        .then(resolve)
        .catch((err) => {
          toast.error(get(err, 'error.message') || 'Something went wrong!');
          reject(err);
        });
    });
  };

export const newFolder = (folderName, directoryName, collectionUid, itemUid) => (dispatch, getState) => {
  const state = getState();
  const collection = findCollectionByUid(state.collections.collections, collectionUid);
  const parentItem = itemUid ? findItemInCollection(collection, itemUid) : collection;
  const items = filter(parentItem.items, (i) => !i.isTransient && (isItemAFolder(i) || isItemARequest(i)));

  return new Promise((resolve, reject) => {
    if (!collection) {
      return reject(new Error('Collection not found'));
    }

    if (!itemUid) {
      const folderWithSameNameExists = find(
        collection.items,
        (i) => i.type === 'folder' && trim(i.filename) === trim(directoryName)
      );
      if (!folderWithSameNameExists) {
        const fullName = path.join(collection.pathname, directoryName);
        const { ipcRenderer } = window;

        const folderData = {
          meta: {
            name: folderName,
            seq: items?.length + 1
          },
          request: {
            auth: {
              mode: 'inherit'
            }
          }
        };

        ipcRenderer
          .invoke('renderer:new-folder', { pathname: fullName, folderData, format: collection.format })
          .then(resolve)
          .catch((error) => {
            toast.error('Failed to create a new folder!');
            reject(error);
          });
      } else {
        return reject(new Error('Duplicate folder names under same parent folder are not allowed'));
      }
    } else {
      const currentItem = findItemInCollection(collection, itemUid);
      if (currentItem) {
        const folderWithSameNameExists = find(
          currentItem.items,
          (i) => i.type === 'folder' && trim(i.filename) === trim(directoryName)
        );
        if (!folderWithSameNameExists) {
          const fullName = path.join(currentItem.pathname, directoryName);
          const { ipcRenderer } = window;

          const folderData = {
            meta: {
              name: folderName,
              seq: items?.length + 1
            },
            request: {
              auth: {
                mode: 'inherit'
              }
            }
          };

          ipcRenderer
            .invoke('renderer:new-folder', { pathname: fullName, folderData, format: collection.format })
            .then(resolve)
            .catch((error) => {
              toast.error('Failed to create a new folder!');
              reject(error);
            });
        } else {
          return reject(new Error('Duplicate folder names under same parent folder are not allowed'));
        }
      } else {
        return reject(new Error('unable to find parent folder'));
      }
    }
  });
};

export const renameItem
  = ({ newName, newFilename, itemUid, collectionUid }) =>
    (dispatch, getState) => {
      const state = getState();
      const collection = findCollectionByUid(state.collections.collections, collectionUid);

      return new Promise((resolve, reject) => {
        if (!collection) {
          return reject(new Error('Collection not found'));
        }

        const collectionCopy = cloneDeep(collection);
        const item = findItemInCollection(collectionCopy, itemUid);
        if (!item) {
          return reject(new Error('Unable to locate item'));
        }

        const { ipcRenderer } = window;

        const renameName = async () => {
          return ipcRenderer.invoke('renderer:rename-item-name', { itemPath: item.pathname, newName, collectionPathname: collection.pathname }).catch((err) => {
            toast.error('Failed to rename the item name');
            console.error(err);
            throw new Error('Failed to rename the item name');
          });
        };

        const renameFile = async () => {
          const dirname = path.dirname(item.pathname);
          let newPath = '';
          if (item.type === 'folder') {
            newPath = path.join(dirname, trim(newFilename));
          } else {
            const filename = resolveRequestFilename(newFilename, collection.format);
            newPath = path.join(dirname, filename);
          }

          return ipcRenderer
            .invoke('renderer:rename-item-filename', { oldPath: item.pathname, newPath, newName, newFilename, collectionPathname: collection.pathname })
            .catch((err) => {
              console.error(err);
              throw new Error('Duplicate request names are not allowed under the same folder');
            });
        };

        let renameOperation = null;
        if (newName) renameOperation = renameName;
        if (newFilename) renameOperation = renameFile;

        if (!renameOperation) {
          resolve();
        }

        renameOperation()
          .then(() => {
            toast.success('Item renamed successfully');
            resolve();
          })
          .catch((err) => reject(err));
      });
    };

export const cloneItem = (newName, newFilename, itemUid, collectionUid) => (dispatch, getState) => {
  const state = getState();
  const collection = findCollectionByUid(state.collections.collections, collectionUid);

  return new Promise((resolve, reject) => {
    if (!collection) {
      throw new Error('Collection not found');
    }
    const collectionCopy = cloneDeep(collection);
    const item = findItemInCollection(collectionCopy, itemUid);
    if (!item) {
      throw new Error('Unable to locate item');
    }
    if (item.isTransient) {
      return reject(new Error('Transient requests must be saved before they can be cloned'));
    }

    if (isItemAFolder(item)) {
      const parentFolder = findParentItemInCollection(collection, item.uid) || collection;

      const folderWithSameNameExists = find(
        parentFolder.items,
        (i) => i.type === 'folder' && trim(i?.filename) === trim(newFilename)
      );

      if (folderWithSameNameExists) {
        return reject(new Error('Duplicate folder names under same parent folder are not allowed'));
      }

      set(item, 'name', newName);
      set(item, 'filename', newFilename);
      set(item, 'root.meta.name', newName);
      set(item, 'root.meta.seq', parentFolder.items.filter((i) => !i.isTransient).length + 1);

      const collectionPath = path.join(parentFolder.pathname, newFilename);

      const { ipcRenderer } = window;
      ipcRenderer.invoke('renderer:clone-folder', item, collectionPath, collection.pathname).then(resolve).catch(reject);
      return;
    }

    const parentItem = findParentItemInCollection(collectionCopy, itemUid);
    const filename = resolveRequestFilename(newFilename, collection.format);
    const itemToSave = refreshUidsInItem(transformRequestToSaveToFilesystem(item));
    set(itemToSave, 'name', trim(newName));
    set(itemToSave, 'filename', trim(filename));
    if (!parentItem) {
      const reqWithSameNameExists = find(
        collection.items,
        (i) => i.type !== 'folder' && trim(i.filename) === trim(filename)
      );
      if (!reqWithSameNameExists) {
        const fullPathname = path.join(collection.pathname, filename);
        const requestItems = filter(collection.items, (i) => !i.isTransient && i.type !== 'folder');
        itemToSave.seq = requestItems ? requestItems.length + 1 : 1;

        itemSchema
          .validate(itemToSave)
          .then(() => createRequestFileAndQueueOpen({
            dispatch,
            getState,
            collection,
            fullPathname,
            item: itemToSave
          }))
          .then(resolve)
          .catch(reject);
      } else {
        return reject(new Error('Duplicate request names are not allowed under the same folder'));
      }
    } else {
      const reqWithSameNameExists = find(
        parentItem.items,
        (i) => i.type !== 'folder' && trim(i.filename) === trim(filename)
      );
      if (!reqWithSameNameExists) {
        const dirname = path.dirname(item.pathname);
        const fullName = path.join(dirname, filename);
        const requestItems = filter(parentItem.items, (i) => !i.isTransient && i.type !== 'folder');
        itemToSave.seq = requestItems ? requestItems.length + 1 : 1;

        itemSchema
          .validate(itemToSave)
          .then(() => createRequestFileAndQueueOpen({
            dispatch,
            getState,
            collection,
            fullPathname: fullName,
            item: itemToSave
          }))
          .then(resolve)
          .catch(reject);
      } else {
        return reject(new Error('Duplicate request names are not allowed under the same folder'));
      }
    }
  });
};

export const duplicateRequestAsTransient = (itemUid, collectionUid) => async (dispatch, getState) => {
  const state = getState();
  const collection = findCollectionByUid(state.collections.collections, collectionUid);
  if (!collection) {
    throw new Error('Collection not found');
  }

  const tempDirectory = state.collections.tempDirectories?.[collectionUid];
  if (!tempDirectory) {
    throw new Error('Temporary directory is not initialized for this collection');
  }

  const sourceItem = findItemInCollection(collection, itemUid);
  if (!sourceItem || !isItemARequest(sourceItem)) {
    throw new Error('Request not found');
  }
  if (sourceItem.loading || sourceItem.partial) {
    throw new Error('Wait for the request to finish loading before duplicating it');
  }

  const { ipcRenderer } = window;
  const allRequests = flattenItems(collection.items).filter(isItemARequest);
  const transientRequests = allRequests.filter((item) => item.isTransient);
  const pendingDuplicateNames = state.app.taskQueue
    .filter((task) => task.type === 'OPEN_REQUEST' && task.collectionUid === collectionUid && task.duplicateRequest)
    .map((task) => task.duplicateRequest.name);
  const duplicateName = generateDuplicateRequestName(
    sourceItem.draft?.name || sourceItem.name,
    [...allRequests.map((item) => item.draft?.name || item.name), ...pendingDuplicateNames]
  );
  const taskUid = uuid();
  const transientFilename = taskUid;
  const collectionFormat = collection.format || DEFAULT_COLLECTION_FORMAT;
  if (!['bru', 'yml'].includes(collectionFormat)) {
    throw new Error(`Unsupported collection format: ${collectionFormat}`);
  }
  const filename = resolveRequestFilename(transientFilename, collectionFormat);
  const fullPathname = path.join(tempDirectory, filename);
  const parentItem = findParentItemInCollection(collection, sourceItem.uid);
  const logicalParentUid = parentItem?.isTransient ? null : parentItem?.uid || null;

  const activeSource = sourceItem.draft || sourceItem;
  const draftSnapshot = refreshUidsInItem(cloneDeep({
    uid: activeSource.uid,
    type: activeSource.type,
    name: activeSource.name,
    description: activeSource.description,
    seq: activeSource.seq,
    tags: activeSource.tags,
    request: activeSource.request,
    settings: activeSource.settings,
    examples: activeSource.examples,
    app: activeSource.app,
    raw: activeSource.raw,
    rawStructuredFingerprint: activeSource.rawStructuredFingerprint,
    rawStructuredContentFingerprint: activeSource.rawStructuredContentFingerprint,
    fileModeRawParsed: activeSource.fileModeRawParsed,
    _fileModeRawProvenance: activeSource._fileModeRawProvenance
  }));
  draftSnapshot.name = duplicateName;
  draftSnapshot.seq = transientRequests.length + 1;
  draftSnapshot.raw = typeof activeSource.raw === 'string' ? activeSource.raw : '';
  const sourceHasStructuredChanges = hasStructuredRequestChanges(sourceItem);
  const hasRawProvenance = hasRequestFileModeRawProvenance(sourceItem);
  const hasFileModeDraft = Boolean(
    typeof activeSource.raw === 'string'
    && !activeSource.rawIsTransientBootstrap
    && (collection.fileMode
      || hasRawProvenance
      || hasCurrentRequestFileModeRaw(sourceItem)
      || !sourceHasStructuredChanges)
  );
  if (hasFileModeDraft) {
    draftSnapshot._fileModeRawProvenance = activeSource._fileModeRawProvenance || 'preserved';
    draftSnapshot._duplicateRawMetadataDetached = true;
    const sourceRawContentFingerprint = activeSource.rawStructuredContentFingerprint
      ?? sourceItem.rawStructuredContentFingerprint
      ?? (!sourceHasStructuredChanges ? getRequestFileModeContentFingerprint(sourceItem) : null);
    if (sourceRawContentFingerprint) {
      draftSnapshot.rawStructuredContentFingerprint = sourceRawContentFingerprint;
    }
    if (!sourceHasStructuredChanges) {
      draftSnapshot.rawStructuredFingerprint ||= getRequestFileModeFingerprint(sourceItem);
    }
  }

  const bootstrap = createDuplicateRequestBootstrap({
    type: sourceItem.type,
    filename: transientFilename,
    seq: draftSnapshot.seq
  });
  await itemSchema.validate(bootstrap);
  const taskScope = getCollectionTaskScope(state, collection);
  const taskLifecycle = createTaskLifecycle(taskUid);

  dispatch(
    insertTaskIntoQueue({
      uid: taskUid,
      taskLifecycleId: taskLifecycle.lifecycleId,
      type: 'OPEN_REQUEST',
      collectionUid,
      ...taskScope,
      itemPathname: fullPathname,
      preview: false,
      replacePreview: false,
      duplicateRequest: {
        name: duplicateName,
        sourceTabUid: itemUid,
        logicalParentUid,
        logicalSourceItemUid: sourceItem.logicalSourceItemUid || sourceItem.uid,
        hasFileModeDraft,
        draftSnapshot
      }
    })
  );

  try {
    await ipcRenderer.invoke('renderer:new-request', fullPathname, bootstrap);
    if (isTaskLifecyclePending(taskLifecycle)) {
      dispatch(armOpenRequestTaskTimeout({ taskUid, lifecycleId: taskLifecycle.lifecycleId }));
    }
    requireTaskAcknowledgement(
      await waitForTaskCompletion(taskLifecycle),
      'The duplicated request could not be opened'
    );
  } catch (err) {
    if (isTaskLifecyclePending(taskLifecycle)) {
      dispatch(cancelTask({
        taskUid,
        lifecycleId: taskLifecycle.lifecycleId,
        reason: 'duplicate write failed'
      }));
    }
    const latestState = getState();
    const latestCollection = findCollectionByUid(latestState.collections.collections, collectionUid);
    const openedItem = latestCollection
      ? flattenItems(latestCollection.items).find((item) => item.pathname === fullPathname)
      : null;
    const openedTab = latestState.tabs?.tabs?.find((tab) => tab.pathname === fullPathname);
    if (openedTab) {
      await dispatch(closeTabs({ tabUids: [openedTab.uid], recordRecentlyClosed: false })).catch((cleanupError) => {
        console.error('Failed to close duplicated transient request tab:', cleanupError);
      });
    }
    let bootstrapDeleted = false;
    try {
      await deleteTransientRequestBootstrap(ipcRenderer, fullPathname, tempDirectory);
      bootstrapDeleted = true;
    } catch (cleanupError) {
      console.error('Failed to clean up duplicated transient request:', cleanupError);
    }
    if (bootstrapDeleted && openedItem) {
      dispatch(_deleteItemFromState({ itemUid: openedItem.uid, collectionUid }));
    }
    if (bootstrapDeleted && openedTab) {
      dispatch(_closeTabs({ tabUids: [openedTab.uid], recordRecentlyClosed: false, force: true }));
    }
    throw err;
  }
};

export const isFileModePreparationPending = (collectionUid) => pendingFileModePreparations.has(collectionUid);
export const waitForFileModePreparation = waitForPendingFileModePreparations;

export const cancelFileModePreparation = (collectionUid) => () => {
  return cancelPendingFileModePreparation(collectionUid);
};

const createFileModePreparation = (desiredMode) => {
  let finish;
  const done = new Promise((resolve) => {
    finish = resolve;
  });
  return {
    token: nextFileModeTransitionToken += 1,
    desiredMode,
    cancelled: false,
    done,
    finish
  };
};

const isCurrentFileModePreparation = (collectionUid, preparation) => (
  pendingFileModePreparations.get(collectionUid) === preparation && !preparation.cancelled
);

const hasFileModeRawToParse = (item) => {
  const activeItem = item?.draft || item;
  return Boolean(
    item?.draft
    && (isItemARequest(item) || item.type === 'app')
    && typeof activeItem.raw === 'string'
    && !activeItem.rawIsTransientBootstrap
    && !activeItem.fileModeRawParsed
    && (item.hasFileModeDraft
      || activeItem.hasFileModeDraft
      || hasRequestFileModeRawProvenance(item)
      || activeItem.raw !== item.raw
      || hasCurrentRequestFileModeRaw(item))
  );
};

export const parseRequestFromFileMode = ({ collectionUid, itemUid, isCancelled }) => async (dispatch, getState) => {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (isCancelled?.()) return;
    const collection = findCollectionByUid(getState().collections.collections, collectionUid);
    const item = collection ? findItemInCollection(collection, itemUid) : null;
    if (!collection || !item || !hasFileModeRawToParse(item)) return;

    const activeItem = item.draft || item;
    const hadDraft = Boolean(item.draft);
    const raw = activeItem.raw;
    const format = collection.format || DEFAULT_COLLECTION_FORMAT;
    const parsedItem = await parseAndValidateFileModeContent({ item, content: raw, format });
    if (isCancelled?.()) return;

    const latestCollection = findCollectionByUid(getState().collections.collections, collectionUid);
    const latestItem = latestCollection ? findItemInCollection(latestCollection, itemUid) : null;
    const latestActiveItem = latestItem?.draft || latestItem;
    if (!latestCollection || !latestItem) return;
    if (hadDraft && !latestItem.draft) {
      throw new Error('Request was saved while File Mode was being parsed');
    }
    if (pendingRequestSaves.has(getRequestSaveKey(collectionUid, itemUid))) {
      throw new Error('Request save is already in progress');
    }
    if ((latestCollection.format || DEFAULT_COLLECTION_FORMAT) !== format || latestActiveItem.raw !== raw) {
      continue;
    }

    const parsedDraft = replaceRequestFileModeStructuredFields(latestActiveItem, parsedItem);
    Object.assign(parsedDraft, {
      uid: latestItem.uid,
      pathname: latestItem.pathname,
      raw
    });
    const candidate = cloneDeep({ ...latestItem, draft: parsedDraft });
    const structuredFingerprint = getRequestFileModeFingerprint(candidate);
    const structuredContentFingerprint = getRequestFileModeContentFingerprint(candidate);
    if (!structuredFingerprint) throw new Error('File Mode content could not be parsed');
    dispatch(_applyFileModeContent({
      collectionUid,
      itemUid,
      parsedItem,
      structuredFingerprint,
      structuredContentFingerprint
    }));
    return raw;
  }
  throw new Error('File Mode content changed while it was being parsed');
};

export const materializeRequestForFileMode = ({ collectionUid, itemUid, isCancelled }) => async (dispatch, getState) => {
  const mountGeneration = collectionMountGenerations.get(collectionUid) || 0;
  const wasCancelled = () => (
    isCancelled?.()
    || (collectionMountGenerations.get(collectionUid) || 0) !== mountGeneration
  );

  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (wasCancelled()) return null;
    if (pendingRequestSaves.has(getRequestSaveKey(collectionUid, itemUid))) {
      throw new Error('Request save is already in progress');
    }
    const collection = findCollectionByUid(getState().collections.collections, collectionUid);
    const item = collection ? findItemInCollection(collection, itemUid) : null;
    if (!collection || !item) throw new Error('Request not found');
    if (!needsRequestFileModeMaterialization(item)) return;

    const request = transformRequestToSaveToFilesystem(item);
    const fingerprint = getRequestFileModeFingerprint(item);
    const contentFingerprint = getRequestFileModeContentFingerprint(item);
    if (!fingerprint) throw new Error('Request could not be converted to File Mode');
    const format = collection.format || DEFAULT_COLLECTION_FORMAT;
    const activeItem = item.draft || item;
    const hadDraft = Boolean(item.draft);
    const rawBeforeMaterialization = activeItem.raw;
    if (hasRequestFileModeRawProvenance(item) && !activeItem.rawIsTransientBootstrap) {
      throw new Error('Structured changes cannot replace authored File Mode content without losing raw formatting');
    }
    const raw = await window.ipcRenderer.invoke('renderer:stringify-request', request, format);

    if (wasCancelled()) return null;
    const parsedRoundTrip = await parseAndValidateFileModeContent({ item, content: raw, format });
    if (wasCancelled()) return null;
    if (!areRequestFileModeRoundTripItemsEquivalent(request, parsedRoundTrip, format)) {
      throw new Error('Request could not round-trip through File Mode without changing its structure');
    }
    if (pendingRequestSaves.has(getRequestSaveKey(collectionUid, itemUid))) {
      throw new Error('Request save is already in progress');
    }

    const latestCollection = findCollectionByUid(getState().collections.collections, collectionUid);
    const latestItem = latestCollection ? findItemInCollection(latestCollection, itemUid) : null;
    if (!latestCollection || !latestItem) return null;
    if (hadDraft && !latestItem.draft) {
      throw new Error('Request was saved while File Mode was being prepared');
    }
    if ((latestCollection.format || DEFAULT_COLLECTION_FORMAT) !== format
      || getRequestFileModeFingerprint(latestItem) !== fingerprint) {
      continue;
    }

    const latestActiveItem = latestItem.draft || latestItem;
    if (latestActiveItem.raw !== rawBeforeMaterialization && !latestActiveItem.rawIsTransientBootstrap) {
      dispatch(_updateFileContent({
        content: latestActiveItem.raw,
        itemUid,
        collectionUid,
        structuredFingerprint: fingerprint,
        structuredContentFingerprint: contentFingerprint,
        rawProvenance: latestActiveItem._fileModeRawProvenance || 'user'
      }));
      return fingerprint;
    }

    dispatch(_updateFileContent({
      content: raw,
      itemUid,
      collectionUid,
      structuredFingerprint: fingerprint,
      structuredContentFingerprint: contentFingerprint,
      rawMatchesStructured: true,
      rawProvenance: null
    }));
    return fingerprint;
  }

  throw new Error('Request changed while File Mode was being prepared');
};

export const toggleFileMode = ({ collectionUid, itemUid, desiredMode }) => async (dispatch, getState) => {
  if (typeof desiredMode !== 'boolean') {
    throw new Error('File Mode transition requires an explicit desired mode');
  }

  const previousPreparation = pendingFileModePreparations.get(collectionUid);
  if (previousPreparation?.desiredMode === desiredMode && !previousPreparation.cancelled) {
    return previousPreparation.done;
  }

  const preparation = createFileModePreparation(desiredMode);
  if (previousPreparation) previousPreparation.cancelled = true;
  pendingFileModePreparations.set(collectionUid, preparation);

  const isCurrent = () => isCurrentFileModePreparation(collectionUid, preparation);
  try {
    if (previousPreparation) await previousPreparation.done;
    if (!isCurrent()) return;

    let collection = findCollectionByUid(getState().collections.collections, collectionUid);
    if (!collection || collection.fileMode === desiredMode) return;

    const collectionItems = flattenItems(collection.items);
    if (!desiredMode
      && collectionItems.some((item) => pendingRequestSaves.has(getRequestSaveKey(collectionUid, item.uid)))) {
      toast.error('Wait for request saves to finish before leaving File Mode');
      return;
    }

    if (!desiredMode) {
      const parsedRawByItem = new Map();
      for (let round = 0; round < 3; round += 1) {
        if (!isCurrent()) return;
        collection = findCollectionByUid(getState().collections.collections, collectionUid);
        if (!collection?.fileMode) return;
        const itemsToParse = flattenItems(collection.items).filter((item) => {
          const raw = (item.draft || item).raw;
          return hasFileModeRawToParse(item) && parsedRawByItem.get(item.uid) !== raw;
        });
        if (itemsToParse.length === 0) break;

        for (const item of itemsToParse) {
          if (!isCurrent()) return;
          const parsedRaw = await dispatch(parseRequestFromFileMode({
            collectionUid,
            itemUid: item.uid,
            isCancelled: () => !isCurrent()
          }));
          if (typeof parsedRaw === 'string') parsedRawByItem.set(item.uid, parsedRaw);
        }
      }

      collection = findCollectionByUid(getState().collections.collections, collectionUid);
      const hasUnparsedRaw = flattenItems(collection?.items || []).some((item) => {
        const raw = (item.draft || item).raw;
        return hasFileModeRawToParse(item) && parsedRawByItem.get(item.uid) !== raw;
      });
      if (hasUnparsedRaw) {
        throw new Error('File Mode content changed while it was being parsed');
      }
    } else {
      // Fingerprints avoid rematerializing an item while Redux applies the raw
      // update synchronously, while the transition token prevents stale commits.
      const preparedFingerprints = new Map();
      for (let round = 0; round < 3; round += 1) {
        if (!isCurrent()) return;
        collection = findCollectionByUid(getState().collections.collections, collectionUid);
        if (!collection) return;
        const itemsToMaterialize = flattenItems(collection.items)
          .filter((item) => needsRequestFileModeMaterialization(item)
            && preparedFingerprints.get(item.uid) !== getRequestFileModeFingerprint(item))
          .sort((left, right) => Number(right.uid === itemUid) - Number(left.uid === itemUid));
        if (itemsToMaterialize.length === 0) break;

        for (const item of itemsToMaterialize) {
          if (!isCurrent()) return;
          const fingerprint = await dispatch(materializeRequestForFileMode({
            collectionUid,
            itemUid: item.uid,
            isCancelled: () => !isCurrent()
          }));
          if (fingerprint) preparedFingerprints.set(item.uid, fingerprint);
        }
      }

      collection = findCollectionByUid(getState().collections.collections, collectionUid);
      if (flattenItems(collection?.items || []).some((item) => needsRequestFileModeMaterialization(item)
        && preparedFingerprints.get(item.uid) !== getRequestFileModeFingerprint(item))) {
        throw new Error('Requests changed while File Mode was being prepared');
      }
    }

    collection = findCollectionByUid(getState().collections.collections, collectionUid);
    if (isCurrent() && collection && collection.fileMode !== desiredMode) {
      dispatch(_toggleCollectionFileMode({
        collectionUid,
        fileMode: desiredMode,
        transitionToken: preparation.token
      }));
    }
  } catch {
    if (isCurrent()) {
      toast.error(desiredMode
        ? 'Request could not be opened in File Mode'
        : 'Invalid request content - fix it before leaving File Mode');
    }
  } finally {
    preparation.finish();
    if (pendingFileModePreparations.get(collectionUid) === preparation) {
      pendingFileModePreparations.delete(collectionUid);
    }
  }
};

export const pasteItem = (targetCollectionUid, targetItemUid = null) => (dispatch, getState) => {
  const state = getState();

  const clipboardResult = brunoClipboard.read();

  if (!clipboardResult.hasData) {
    return Promise.reject(new Error('No item in clipboard'));
  }

  const targetCollection = findCollectionByUid(state.collections.collections, targetCollectionUid);

  if (!targetCollection) {
    return Promise.reject(new Error('Target collection not found'));
  }

  return new Promise(async (resolve, reject) => {
    try {
      for (const clipboardItem of clipboardResult.items) {
        const copiedItem = cloneDeep(clipboardItem);

        const targetCollectionCopy = cloneDeep(targetCollection);
        let targetItem = null;
        let targetParentPathname = targetCollection.pathname;

        // If targetItemUid is provided, we're pasting into a folder
        if (targetItemUid) {
          targetItem = findItemInCollection(targetCollectionCopy, targetItemUid);
          if (!targetItem) {
            return reject(new Error('Target folder not found'));
          }
          if (!isItemAFolder(targetItem)) {
            return reject(new Error('Target must be a folder or collection'));
          }
          targetParentPathname = targetItem.pathname;
        }

        const existingItems = targetItem ? targetItem.items : targetCollection.items;
        const persistedExistingItems = existingItems.filter((item) => !item.isTransient);

        // Handle folder pasting
        if (isItemAFolder(copiedItem)) {
          // Generate unique name for folder
          const { newName, newFilename } = generateUniqueName(copiedItem.name, persistedExistingItems, true);

          set(copiedItem, 'name', newName);
          set(copiedItem, 'filename', newFilename);
          set(copiedItem, 'root.meta.name', newName);
          set(copiedItem, 'root.meta.seq', persistedExistingItems.length + 1);

          const fullPathname = path.join(targetParentPathname, newFilename);
          const { ipcRenderer } = window;

          await ipcRenderer.invoke('renderer:clone-folder', copiedItem, fullPathname, targetCollection.pathname);
        } else {
          // Handle request pasting
          // Generate unique name for request
          const { newName, newFilename } = generateUniqueName(copiedItem.name, persistedExistingItems, false);

          const filename = resolveRequestFilename(newFilename, targetCollection.format);
          const itemToSave = refreshUidsInItem(transformRequestToSaveToFilesystem(copiedItem));
          set(itemToSave, 'name', trim(newName));
          set(itemToSave, 'filename', trim(filename));

          const fullPathname = path.join(targetParentPathname, filename);
          const requestItems = filter(persistedExistingItems, (i) => i.type !== 'folder');
          itemToSave.seq = requestItems ? requestItems.length + 1 : 1;

          await itemSchema.validate(itemToSave);
          await createRequestFileAndQueueOpen({
            dispatch,
            getState,
            collection: targetCollection,
            fullPathname,
            item: itemToSave
          });
        }
      }

      resolve();
    } catch (error) {
      reject(error);
    }
  });
};

export const deleteItem = (itemUid, collectionUid) => (dispatch, getState) => {
  const state = getState();
  const collection = findCollectionByUid(state.collections.collections, collectionUid);

  return new Promise((resolve, reject) => {
    if (!collection) {
      return reject(new Error('Collection not found'));
    }

    const item = findItemInCollection(collection, itemUid);
    if (item) {
      const parentDirectoryItem = findParentItemInCollection(collection, itemUid) || collection;
      const { ipcRenderer } = window;

      ipcRenderer
        .invoke('renderer:delete-item', item.pathname, item.type, collection.pathname)
        .then(async () => {
          // Reorder items in parent directory after deletion
          if (parentDirectoryItem.items) {
            const requestAndFolderTypes = [...REQUEST_TYPES, 'folder'];
            const directoryItemsWithOnlyRequestAndFolders = parentDirectoryItem.items.filter((i) => requestAndFolderTypes.includes(i.type));
            const directoryItemsWithoutDeletedItem = directoryItemsWithOnlyRequestAndFolders.filter((i) => i.uid !== itemUid);
            const reorderedSourceItems = getReorderedItemsInSourceDirectory({
              items: directoryItemsWithoutDeletedItem
            });
            if (reorderedSourceItems?.length) {
              await dispatch(updateItemsSequences({ itemsToResequence: reorderedSourceItems, collectionUid }));
            }
          }
          resolve();
        })
        .catch((error) => reject(error));
    } else {
      return reject(new Error('Unable to locate item'));
    }
  });
};

export const sortCollections = (payload) => (dispatch) => {
  dispatch(_sortCollections(payload));
};

export const moveItem
  = ({ targetDirname, sourcePathname }) =>
    (dispatch, getState) => {
      return new Promise((resolve, reject) => {
        const { ipcRenderer } = window;

        ipcRenderer.invoke('renderer:move-item', { targetDirname, sourcePathname }).then(resolve).catch(reject);
      });
    };

export const handleCollectionItemDrop
  = ({ targetItem, draggedItem, dropType, collectionUid }) =>
    (dispatch, getState) => {
      const state = getState();
      const collection = findCollectionByUid(state.collections.collections, collectionUid);
      // if its withincollection set the source to current collection,
      // if its cross collection set the source to the source collection
      const sourceCollectionUid = draggedItem.sourceCollectionUid;
      const isCrossCollectionMove = sourceCollectionUid && collectionUid !== sourceCollectionUid;
      const sourceCollection = isCrossCollectionMove ? findCollectionByUid(state.collections.collections, sourceCollectionUid) : collection;
      const { uid: draggedItemUid, pathname: draggedItemPathname } = draggedItem;
      const { uid: targetItemUid, pathname: targetItemPathname } = targetItem;
      const targetItemDirectory = findParentItemInCollection(collection, targetItemUid) || collection;
      const targetItemDirectoryItems = cloneDeep(targetItemDirectory.items);
      const draggedItemDirectory = findParentItemInCollection(sourceCollection, draggedItemUid) || sourceCollection;
      const draggedItemDirectoryItems = cloneDeep(draggedItemDirectory.items);

      const sourceFormat = sourceCollection?.format || 'bru';
      const targetFormat = collection?.format || 'bru';
      const isCrossFormatMove = isCrossCollectionMove && sourceFormat !== targetFormat;

      const handleMoveToNewLocation = async ({
        draggedItem,
        draggedItemDirectoryItems,
        targetItem,
        targetItemDirectoryItems,
        newPathname,
        dropType
      }) => {
        const { uid: targetItemUid } = targetItem;
        const { pathname: draggedItemPathname, uid: draggedItemUid } = draggedItem;

        const newDirname = path.dirname(newPathname);

        if (isCrossFormatMove && isItemARequest(draggedItem)) {
          const { ipcRenderer } = window;
          const result = await ipcRenderer.invoke('renderer:move-item-cross-format', {
            targetDirname: newDirname,
            sourcePathname: draggedItemPathname,
            sourceFormat,
            targetFormat
          });
          newPathname = result.newPathname;
        } else {
          await dispatch(moveItem({
            targetDirname: newDirname,
            sourcePathname: draggedItemPathname
          }));
        }

        // Update sequences in the source directory
        if (draggedItemDirectoryItems?.length) {
          // reorder items in the source directory
          const draggedItemDirectoryItemsWithoutDraggedItem = draggedItemDirectoryItems.filter((i) => i.uid !== draggedItemUid);
          const reorderedSourceItems = getReorderedItemsInSourceDirectory({
            items: draggedItemDirectoryItemsWithoutDraggedItem
          });
          if (reorderedSourceItems?.length) {
            await dispatch(updateItemsSequences({ itemsToResequence: reorderedSourceItems, collectionUid: sourceCollectionUid || collectionUid }));
          }
        }

        // Update sequences in the target directory (if dropping above/below)
        if (dropType === 'above' || dropType === 'below') {
          const targetItemSequence = targetItemDirectoryItems.find((i) => i.uid === targetItemUid)?.seq;

          const draggedItemWithNewPathAndSequence = {
            ...draggedItem,
            pathname: newPathname,
            seq: targetItemSequence
          };

          // draggedItem is added to the targetItem's directory
          const reorderedTargetItems = getReorderedItemsInTargetDirectory({
            items: [...targetItemDirectoryItems, draggedItemWithNewPathAndSequence],
            targetItemUid,
            draggedItemUid,
            dropType
          });

          if (reorderedTargetItems?.length) {
            await dispatch(updateItemsSequences({ itemsToResequence: reorderedTargetItems, collectionUid }));
          }
        }
      };

      const handleReorderInSameLocation = async ({ draggedItem, targetItem, targetItemDirectoryItems, dropType }) => {
        const { uid: targetItemUid } = targetItem;
        const { uid: draggedItemUid } = draggedItem;

        // reorder items in the targetItem's directory
        const reorderedItems = getReorderedItemsInTargetDirectory({
          items: targetItemDirectoryItems,
          targetItemUid,
          draggedItemUid,
          dropType
        });

        if (reorderedItems?.length) {
          await dispatch(updateItemsSequences({ itemsToResequence: reorderedItems, collectionUid }));
        }
      };

      return new Promise(async (resolve, reject) => {
        try {
          const newPathname = calculateDraggedItemNewPathname({
            draggedItem,
            targetItem,
            dropType,
            collectionPathname: collection.pathname
          });
          if (!newPathname) return;
          if (isPathOrDescendant(targetItemPathname, draggedItemPathname)) return;

          if (isCrossFormatMove && isItemAFolder(draggedItem)) {
            toast.error('Moving folders between collections with different formats is not supported');
            return;
          }

          // Discard operation if dragging a root item to the collection name (same location)
          const isTargetTheCollection = targetItemPathname === collection.pathname;
          const isDraggedItemAtRoot = draggedItemDirectory === sourceCollection;
          if (isTargetTheCollection && isDraggedItemAtRoot && !isCrossCollectionMove) {
            return;
          }

          if (newPathname !== draggedItemPathname) {
            await handleMoveToNewLocation({
              targetItem,
              targetItemDirectoryItems,
              draggedItem,
              draggedItemDirectoryItems,
              newPathname,
              dropType
            });
          } else {
            await handleReorderInSameLocation({ draggedItem, targetItemDirectoryItems, targetItem, dropType });
          }

          if (isCrossCollectionMove) {
            dispatch(closeTabs({ tabUids: [draggedItemUid] }));
          }

          resolve();
        } catch (error) {
          console.error(error);
          toast.error(error?.message);
          reject(error);
        }
      });
    };

export const updateItemsSequences
  = ({ itemsToResequence, collectionUid }) =>
    (dispatch, getState) => {
      return new Promise((resolve, reject) => {
        const state = getState();
        const collection = findCollectionByUid(state.collections.collections, collectionUid);

        if (!collection) {
          return reject(new Error('Collection not found'));
        }

        const { ipcRenderer } = window;

        ipcRenderer.invoke('renderer:resequence-items', itemsToResequence, collection.pathname).then(resolve).catch(reject);
      });
    };

export const newHttpRequest = (params) => (dispatch, getState) => {
  const {
    requestName,
    filename,
    requestType,
    requestUrl,
    requestMethod,
    collectionUid,
    itemUid,
    headers,
    body,
    auth,
    settings,
    isTransient = false
  } = params;

  return new Promise((resolve, reject) => {
    const state = getState();
    const collection = findCollectionByUid(state.collections.collections, collectionUid);
    if (!collection) {
      return reject(new Error('Collection not found'));
    }

    // Get temp directory if isTransient is true
    const tempDirectory = isTransient ? state.collections.tempDirectories?.[collectionUid] : null;

    const parts = splitOnFirst(requestUrl, '?');
    const queryParams = parseQueryParams(parts[1]);
    each(queryParams, (urlParam) => {
      urlParam.enabled = true;
      urlParam.type = 'query';
    });

    const pathParams = parsePathParams(requestUrl);
    each(pathParams, (pathParm) => {
      pathParams.enabled = true;
      pathParm.type = 'path';
    });

    const params = [...queryParams, ...pathParams];

    const item = {
      uid: uuid(),
      type: requestType,
      name: requestName,
      filename,
      isTransient: isTransient,
      request: {
        method: requestMethod,
        url: requestUrl,
        headers: headers ?? [],
        params,
        body: body ?? {
          mode: 'none',
          json: null,
          text: null,
          xml: null,
          sparql: null,
          multipartForm: [],
          formUrlEncoded: [],
          file: []
        },
        vars: {
          req: [],
          res: []
        },
        assertions: [],
        auth: auth ?? {
          mode: 'inherit'
        }
      },
      settings: settings ?? cloneDeep(DEFAULT_HTTP_ITEM_SETTINGS)
    };

    // itemUid is null when we are creating a new request at the root level
    // For transient requests, itemUid is always null
    const resolvedFilename = resolveRequestFilename(filename, collection.format);

    if (isTransient) {
      // Transient requests are always created in temp directory
      // Check for duplicates only among other transient requests
      const allItems = flattenItems(collection.items);
      const transientRequests = filter(
        allItems,
        (i) => isItemARequest(i) && i.pathname && i.pathname.startsWith(tempDirectory)
      );
      const reqWithSameNameExists = find(transientRequests, (i) => trim(i.filename) === trim(resolvedFilename));
      const items = filter(collection.items, (i) => !i.isTransient && (isItemAFolder(i) || isItemARequest(i)));
      item.seq = items.length + 1;

      if (!reqWithSameNameExists) {
        const fullName = path.join(tempDirectory, resolvedFilename);
        createRequestFileAndQueueOpen({
          dispatch,
          getState,
          collection,
          fullPathname: fullName,
          item,
          preview: false
        })
          .then(resolve)
          .catch(reject);
      } else {
        return reject(new Error('Duplicate request names are not allowed under the same folder'));
      }
    } else if (!itemUid) {
      // Regular request at root level
      const reqWithSameNameExists = find(
        collection.items,
        (i) => i.type !== 'folder' && trim(i.filename) === trim(resolvedFilename)
      );
      const items = filter(collection.items, (i) => !i.isTransient && (isItemAFolder(i) || isItemARequest(i)));
      item.seq = items.length + 1;

      if (!reqWithSameNameExists) {
        const fullName = path.join(collection.pathname, resolvedFilename);
        createRequestFileAndQueueOpen({ dispatch, getState, collection, fullPathname: fullName, item })
          .then(resolve)
          .catch(reject);
      } else {
        return reject(new Error('Duplicate request names are not allowed under the same folder'));
      }
    } else {
      const currentItem = findItemInCollection(collection, itemUid);
      if (currentItem) {
        const reqWithSameNameExists = find(
          currentItem.items,
          (i) => i.type !== 'folder' && trim(i.filename) === trim(resolvedFilename)
        );
        const items = filter(currentItem.items, (i) => !i.isTransient && (isItemAFolder(i) || isItemARequest(i)));
        item.seq = items.length + 1;
        if (!reqWithSameNameExists) {
          const fullName = path.join(currentItem.pathname, resolvedFilename);
          createRequestFileAndQueueOpen({ dispatch, getState, collection, fullPathname: fullName, item })
            .then(resolve)
            .catch(reject);
        } else {
          return reject(new Error('Duplicate request names are not allowed under the same folder'));
        }
      }
    }
  });
};

export const newGrpcRequest = (params) => (dispatch, getState) => {
  const { requestName, filename, requestUrl, collectionUid, body, auth, headers, itemUid, isTransient = false } = params;

  return new Promise((resolve, reject) => {
    const state = getState();
    const collection = findCollectionByUid(state.collections.collections, collectionUid);
    if (!collection) {
      return reject(new Error('Collection not found'));
    }

    // Get temp directory if isTransient is true
    const tempDirectory = isTransient ? state.collections.tempDirectories?.[collectionUid] : null;

    // do we need to handle query, path params for grpc requests?
    // skipping for now

    const item = {
      uid: uuid(),
      name: requestName,
      filename,
      type: 'grpc-request',
      isTransient: isTransient,
      request: {
        url: requestUrl,
        headers: headers ?? [],
        body: body ?? {
          mode: 'grpc',
          grpc: [
            {
              name: 'message 1',
              content: '{}'
            }
          ]
        },
        auth: auth ?? {
          mode: 'inherit'
        },
        vars: {
          req: [],
          res: []
        },
        script: {
          req: null,
          res: null
        },
        assertions: [],
        tests: null
      }
    };

    // itemUid is null when we are creating a new request at the root level
    // For transient requests, itemUid is always null
    const resolvedFilename = resolveRequestFilename(filename, collection.format);

    if (isTransient) {
      // Transient requests are always created in temp directory
      // Check for duplicates only among other transient requests
      const allItems = flattenItems(collection.items);
      const transientRequests = filter(
        allItems,
        (i) => isItemARequest(i) && i.pathname && i.pathname.startsWith(tempDirectory)
      );
      const reqWithSameNameExists = find(transientRequests, (i) => trim(i.filename) === trim(resolvedFilename));

      if (reqWithSameNameExists) {
        return reject(new Error('Duplicate request names are not allowed under the same folder'));
      }

      const items = filter(collection.items, (i) => !i.isTransient && (isItemAFolder(i) || isItemARequest(i)));
      item.seq = items.length + 1;
      const fullName = path.join(tempDirectory, resolvedFilename);
      createRequestFileAndQueueOpen({
        dispatch,
        getState,
        collection,
        fullPathname: fullName,
        item,
        preview: false
      })
        .then(resolve)
        .catch(reject);
    } else {
      // Regular request (can be at root or in a folder)
      const parentItem = itemUid ? findItemInCollection(collection, itemUid) : collection;

      if (!parentItem) {
        return reject(new Error('Parent item not found'));
      }

      const reqWithSameNameExists = find(
        parentItem.items,
        (i) => i.type !== 'folder' && trim(i.filename) === trim(resolvedFilename)
      );

      if (reqWithSameNameExists) {
        return reject(new Error('Duplicate request names are not allowed under the same folder'));
      }

      const items = filter(parentItem.items, (i) => !i.isTransient && (isItemAFolder(i) || isItemARequest(i)));
      item.seq = items.length + 1;
      const fullName = path.join(parentItem.pathname, resolvedFilename);
      createRequestFileAndQueueOpen({ dispatch, getState, collection, fullPathname: fullName, item })
        .then(resolve)
        .catch(reject);
    }
  });
};

export const newWsRequest = (params) => (dispatch, getState) => {
  const { requestName, filename, requestUrl, collectionUid, body, auth, headers, itemUid, isTransient = false } = params;

  return new Promise((resolve, reject) => {
    const state = getState();
    const collection = findCollectionByUid(state.collections.collections, collectionUid);
    if (!collection) {
      return reject(new Error('Collection not found'));
    }

    // Get temp directory if isTransient is true
    const tempDirectory = isTransient ? state.collections.tempDirectories?.[collectionUid] : null;

    const item = {
      uid: uuid(),
      name: requestName,
      filename,
      type: 'ws-request',
      isTransient: isTransient,
      request: {
        url: requestUrl,
        headers: headers ?? [],
        body: body ?? {
          mode: 'ws',
          ws: [
            {
              uid: uuid(),
              name: 'message 1',
              type: 'json',
              content: ''
            }
          ]
        },
        auth: auth ?? {
          mode: 'inherit'
        },
        vars: {
          req: [],
          res: []
        },
        script: {
          req: null,
          res: null
        },
        assertions: [],
        tests: null
      }
    };

    // itemUid is null when we are creating a new request at the root level
    // For transient requests, itemUid is always null
    const resolvedFilename = resolveRequestFilename(filename, collection.format);

    if (isTransient) {
      // Transient requests are always created in temp directory
      // Check for duplicates only among other transient requests
      const allItems = flattenItems(collection.items);
      const transientRequests = filter(
        allItems,
        (i) => isItemARequest(i) && i.pathname && i.pathname.startsWith(tempDirectory)
      );
      const reqWithSameNameExists = find(transientRequests, (i) => trim(i.filename) === trim(resolvedFilename));

      if (reqWithSameNameExists) {
        return reject(new Error('Duplicate request names are not allowed under the same folder'));
      }

      const items = filter(collection.items, (i) => !i.isTransient && (isItemAFolder(i) || isItemARequest(i)));
      item.seq = items.length + 1;
      const fullName = path.join(tempDirectory, resolvedFilename);
      createRequestFileAndQueueOpen({
        dispatch,
        getState,
        collection,
        fullPathname: fullName,
        item,
        preview: false
      })
        .then(resolve)
        .catch(reject);
    } else {
      // Regular request (can be at root or in a folder)
      const parentItem = itemUid ? findItemInCollection(collection, itemUid) : collection;

      if (!parentItem) {
        return reject(new Error('Parent item not found'));
      }

      const reqWithSameNameExists = find(
        parentItem.items,
        (i) => i.type !== 'folder' && trim(i.filename) === trim(resolvedFilename)
      );

      if (reqWithSameNameExists) {
        return reject(new Error('Duplicate request names are not allowed under the same folder'));
      }

      const items = filter(parentItem.items, (i) => !i.isTransient && (isItemAFolder(i) || isItemARequest(i)));
      item.seq = items.length + 1;
      const fullName = path.join(parentItem.pathname, resolvedFilename);
      createRequestFileAndQueueOpen({ dispatch, getState, collection, fullPathname: fullName, item })
        .then(resolve)
        .catch(reject);
    }
  });
};

const DEFAULT_APP_STARTER = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>App</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; padding: 1rem; }
    button { padding: 6px 10px; cursor: pointer; }
    pre { background: #f6f7f9; padding: 8px; border-radius: 4px; overflow: auto; }
    body.dark { color: #e0e0e0; }
    body.dark pre { background: #1f2123; }
  </style>
</head>
<body>
  <h2>Hello from a Bruno app</h2>
  <p>This app can list request in the collection.</p>
  <button id="refresh">List requests</button>
  <pre id="out">click "List requests"</pre>
  <script>
    const out = document.getElementById('out');
    document.getElementById('refresh').addEventListener('click', async () => {
      const requests = await bru.ctx.listRequests();
      out.textContent = requests.map(r => \`\${r.method || r.type}  \${r.name}\`).join('\\n') || '(no requests)';
    });
  </script>
</body>
</html>
`;

export const newApp = (params) => (dispatch, getState) => {
  const { appName, filename, collectionUid, itemUid } = params;

  return new Promise((resolve, reject) => {
    const state = getState();
    const collection = findCollectionByUid(state.collections.collections, collectionUid);
    if (!collection) {
      return reject(new Error('Collection not found'));
    }

    const item = {
      uid: uuid(),
      type: 'app',
      name: appName,
      filename,
      app: { code: DEFAULT_APP_STARTER },
      settings: {}
    };

    const resolvedFilename = resolveRequestFilename(filename, collection.format);

    const selectedItem = itemUid ? findItemInCollection(collection, itemUid) : null;
    let parent = collection;
    if (selectedItem) {
      parent = isItemAFolder(selectedItem)
        ? selectedItem
        : (findParentItemInCollection(collection, selectedItem.uid) || collection);
    }
    const parentPath = parent.pathname;
    const siblings = parent.items || [];

    const dupe = find(
      siblings,
      (i) => i.type !== 'folder' && trim(i.filename) === trim(resolvedFilename)
    );
    if (dupe) {
      return reject(new Error('An item with this name already exists in this folder'));
    }

    const orderableSiblings = filter(
      siblings,
      (i) => !i.isTransient && (isItemAFolder(i) || isItemARequest(i) || i.type === 'app')
    );
    item.seq = orderableSiblings.length + 1;

    const fullName = path.join(parentPath, resolvedFilename);

    createRequestFileAndQueueOpen({ dispatch, getState, collection, fullPathname: fullName, item })
      .then(resolve)
      .catch(reject);
  });
};

export const loadGrpcMethodsFromReflection = (item, collectionUid, url) => async (dispatch, getState) => {
  const state = getState();
  const collection = findCollectionByUid(state.collections.collections, collectionUid);
  const { globalEnvironments, activeGlobalEnvironmentUid } = state.globalEnvironments;

  return new Promise(async (resolve, reject) => {
    if (!collection) {
      return reject(new Error('Collection not found'));
    }

    const itemCopy = cloneDeep(item);
    const requestItem = itemCopy.draft ? itemCopy.draft : itemCopy;
    requestItem.request.url = url;
    const collectionCopy = cloneDeep(collection);
    const globalEnvironmentVariables = getGlobalEnvironmentVariables({
      globalEnvironments,
      activeGlobalEnvironmentUid
    });
    collectionCopy.globalEnvironmentVariables = globalEnvironmentVariables;
    const environment = findEnvironmentInCollection(collectionCopy, collectionCopy.activeEnvironmentUid);
    const runtimeVariables = collectionCopy.runtimeVariables;

    try {
      const promptVariables = await extractPromptVariablesForRequest(itemCopy, collectionCopy);
      if (promptVariables) {
        collectionCopy.promptVariables = promptVariables;
      }
    } catch (error) {
      if (error === 'cancelled') {
        return resolve(); // Resolve without error if user cancels prompt
      }
      return reject(error);
    }

    const { ipcRenderer } = window;
    let workspaceContext;
    try {
      workspaceContext = getActiveWorkspaceContext(getState());
    } catch (error) {
      return reject(error);
    }
    ipcRenderer
      .invoke('grpc:load-methods-reflection', {
        request: requestItem,
        collection: collectionCopy,
        environment,
        runtimeVariables,
        workspaceContext
      })
      .then(resolve)
      .catch(reject);
  });
};

export const generateGrpcurlCommand = (item, collectionUid) => async (dispatch, getState) => {
  const state = getState();
  const collection = findCollectionByUid(state.collections.collections, collectionUid);
  const { globalEnvironments, activeGlobalEnvironmentUid } = state.globalEnvironments;

  return new Promise((resolve, reject) => {
    if (!collection) {
      return reject(new Error('Collection not found'));
    }

    const itemCopy = cloneDeep(item);
    const collectionCopy = cloneDeep(collection);

    const globalEnvironmentVariables = getGlobalEnvironmentVariables({
      globalEnvironments,
      activeGlobalEnvironmentUid
    });
    collectionCopy.globalEnvironmentVariables = globalEnvironmentVariables;
    const environment = findEnvironmentInCollection(collectionCopy, collectionCopy.activeEnvironmentUid);
    const runtimeVariables = collectionCopy.runtimeVariables;

    const { ipcRenderer } = window;
    const workspaceContext = getActiveWorkspaceContext(getState());
    ipcRenderer
      .invoke('grpc:generate-grpcurl', {
        request: itemCopy,
        collection: collectionCopy,
        environment,
        runtimeVariables,
        workspaceContext
      })
      .then(resolve)
      .catch(reject);
  });
};

export const addEnvironment = (name, collectionUid) => (dispatch, getState) => {
  return new Promise((resolve, reject) => {
    const state = getState();
    const collection = findCollectionByUid(state.collections.collections, collectionUid);
    if (!collection) {
      return reject(new Error('Collection not found'));
    }

    const { ipcRenderer } = window;
    ipcRenderer
      .invoke('renderer:create-environment', collection.pathname, name)
      .then(
        dispatch(
          updateLastAction({
            collectionUid,
            lastAction: {
              type: 'ADD_ENVIRONMENT',
              payload: name
            }
          })
        )
      )
      .then(resolve)
      .catch(reject);
  });
};

export const importEnvironment = ({ name, variables, color, collectionUid }) => (dispatch, getState) => {
  return new Promise((resolve, reject) => {
    const state = getState();
    const collection = findCollectionByUid(state.collections.collections, collectionUid);
    if (!collection) {
      return reject(new Error('Collection not found'));
    }

    const sanitizedName = sanitizeName(name);

    const { ipcRenderer } = window;
    ipcRenderer
      .invoke('renderer:create-environment', collection.pathname, sanitizedName, variables, color)
      .then(
        dispatch(
          updateLastAction({
            collectionUid,
            lastAction: {
              type: 'ADD_ENVIRONMENT',
              payload: sanitizedName
            }
          })
        )
      )
      .then(resolve)
      .catch(reject);
  });
};

export const copyEnvironment = (name, baseEnvUid, collectionUid) => (dispatch, getState) => {
  return new Promise((resolve, reject) => {
    const state = getState();
    const collection = findCollectionByUid(state.collections.collections, collectionUid);
    if (!collection) {
      return reject(new Error('Collection not found'));
    }

    const baseEnv = findEnvironmentInCollection(collection, baseEnvUid);
    if (!collection) {
      return reject(new Error('Environment not found'));
    }

    const sanitizedName = sanitizeName(name);

    const { ipcRenderer } = window;

    const variablesToCopy = baseEnv.variables || [];

    ipcRenderer
      .invoke('renderer:create-environment', collection.pathname, sanitizedName, variablesToCopy)
      .then(
        dispatch(
          updateLastAction({
            collectionUid,
            lastAction: {
              type: 'ADD_ENVIRONMENT',
              payload: sanitizedName
            }
          })
        )
      )
      .then(resolve)
      .catch(reject);
  });
};

export const renameEnvironment = (newName, environmentUid, collectionUid) => (dispatch, getState) => {
  return new Promise((resolve, reject) => {
    const state = getState();
    const collection = findCollectionByUid(state.collections.collections, collectionUid);
    if (!collection) {
      return reject(new Error('Collection not found'));
    }

    const collectionCopy = cloneDeep(collection);
    const environment = findEnvironmentInCollection(collectionCopy, environmentUid);
    if (!environment) {
      return reject(new Error('Environment not found'));
    }

    const sanitizedName = sanitizeName(newName);
    const oldName = environment.name;
    environment.name = sanitizedName;

    const { ipcRenderer } = window;
    environmentSchema
      .validate(environment)
      .then(() => ipcRenderer.invoke('renderer:rename-environment', collection.pathname, oldName, sanitizedName))
      .then(resolve)
      .catch(reject);
  });
};

export const deleteEnvironment = (environmentUid, collectionUid) => (dispatch, getState) => {
  return new Promise((resolve, reject) => {
    const state = getState();
    const collection = findCollectionByUid(state.collections.collections, collectionUid);
    if (!collection) {
      return reject(new Error('Collection not found'));
    }

    const collectionCopy = cloneDeep(collection);

    const environment = findEnvironmentInCollection(collectionCopy, environmentUid);
    if (!environment) {
      return reject(new Error('Environment not found'));
    }

    const { ipcRenderer } = window;
    ipcRenderer
      .invoke('renderer:delete-environment', collection.pathname, environment.name)
      .then(resolve)
      .catch(reject);
  });
};

export const saveEnvironment = (variables, environmentUid, collectionUid) => (dispatch, getState) => {
  return new Promise((resolve, reject) => {
    const state = getState();
    const collection = findCollectionByUid(state.collections.collections, collectionUid);
    if (!collection) {
      return reject(new Error('Collection not found'));
    }

    const collectionCopy = cloneDeep(collection);
    const environment = findEnvironmentInCollection(collectionCopy, environmentUid);
    if (!environment) {
      return reject(new Error('Environment not found'));
    }

    // Guarded here rather than only in the editor panes, because cmd+S, autosave and the
    // save-all-drafts hotkey reach this thunk directly and `environmentSchema` accepts any name.
    const invalidNames = getInvalidVariableNames(variables);
    if (invalidNames.length > 0) {
      return reject(new Error(invalidVariableNamesError(invalidNames)));
    }

    if (writesCollidingSecrets(variables, environment.variables)) {
      return reject(new Error(DUPLICATE_SECRET_NAMES_ERROR));
    }

    environment.variables = variables;

    const { ipcRenderer } = window;
    const envForValidation = cloneDeep(environment);

    environmentSchema
      .validate(environment)
      .then(() => ipcRenderer.invoke('renderer:save-environment', collection.pathname, envForValidation))
      .then(() => {
        dispatch(_saveEnvironment({ variables, environmentUid, collectionUid }));
      })
      .then(resolve)
      .catch(reject);
  });
};

export const updateEnvironmentColor = (environmentUid, color, collectionUid) => (dispatch, getState) => {
  return new Promise((resolve, reject) => {
    const state = getState();
    const collection = findCollectionByUid(state.collections.collections, collectionUid);
    if (!collection) {
      return reject(new Error('Collection not found'));
    }

    const collectionCopy = cloneDeep(collection);
    const environment = findEnvironmentInCollection(collectionCopy, environmentUid);
    if (!environment) {
      return reject(new Error('Environment not found'));
    }

    environment.color = color;
    const { ipcRenderer } = window;
    ipcRenderer.invoke('renderer:update-environment-color', collection.pathname, environment.name, color)
      .then(() => {
        dispatch(_updateEnvironmentColor({ environmentUid, color, collectionUid }));
        resolve();
      })
      .catch(reject);
  });
};

/**
 * Update a variable value directly in the file without affecting draft state
 * @param {string} pathname - File path
 * @param {Object} variable - Variable object with uid, name, value, type, enabled
 * @param {string} scopeType - Type of scope ('request', 'folder', 'collection')
 * @param {string} collectionUid - Collection UID
 * @param {string} itemUid - Item/Folder UID (for request/folder)
 */
const updateVariableInFile = (pathname, variable, scopeType, collectionUid, itemUid) => (dispatch, getState) => {
  return new Promise((resolve, reject) => {
    const { ipcRenderer } = window;

    const state = getState();
    const collection = findCollectionByUid(state.collections.collections, collectionUid);
    if (!collection) {
      return reject(new Error('Collection not found'));
    }

    const collectionCopy = cloneDeep(collection);

    ipcRenderer
      .invoke('renderer:update-variable-in-file', pathname, variable, scopeType, collectionCopy.root, collectionCopy.format)
      .then(() => {
        // Update Redux state to reflect the change
        if (scopeType === 'request') {
          dispatch({
            type: 'collections/updateRequestVarValue',
            payload: { collectionUid, itemUid, variable }
          });
        } else if (scopeType === 'folder') {
          dispatch({
            type: 'collections/updateFolderVarValue',
            payload: { collectionUid, folderUid: itemUid, variable }
          });
        } else if (scopeType === 'collection') {
          dispatch({
            type: 'collections/updateCollectionVarValue',
            payload: { collectionUid, variable }
          });
        }

        resolve();
      })
      .catch(reject);
  });
};

/**
 * Helper: Execute update action with toast notification
 * @param {Function} action - The action to dispatch
 * @param {string} successMessage - Success toast message
 * @returns {Promise}
 */
const executeVariableUpdate = (dispatch, action, successMessage) => {
  return dispatch(action)
    .then(() => {
      toast.success(successMessage);
    });
};

/**
 * Update a variable value in its detected scope (inline editing)
 * @param {string} variableName - Name of the variable to update
 * @param {string} newValue - New value for the variable
 * @param {Object} scopeInfo - Scope information from getVariableScope()
 * @param {string} collectionUid - Collection UID
 */
export const updateVariableInScope = (variableName, newValue, scopeInfo, collectionUid) => (dispatch, getState) => {
  return new Promise((resolve, reject) => {
    if (!scopeInfo || !variableName) {
      return reject(new Error('Invalid scope information or variable name'));
    }

    const state = getState();
    const collection = findCollectionByUid(state.collections.collections, collectionUid);

    try {
      const { type, data } = scopeInfo;

      // Handle read-only variables early. These reject with the message the user should see — the
      // caller surfaces every rejection from here, so toasting as well would double up.
      if (type === 'process.env') {
        return reject(new Error('Process environment variables cannot be edited'));
      }

      if (type === 'runtime' || (collection && collection.runtimeVariables && collection.runtimeVariables[variableName])) {
        return reject(new Error('Runtime variables are set by scripts and cannot be edited'));
      }

      // Validate collection for non-global scopes
      if (type !== 'global' && !collection) {
        return reject(new Error('Collection not found'));
      }

      switch (type) {
        case 'environment': {
          const { environment, variable } = data;

          if (!variable) {
            return reject(new Error('Variable not found'));
          }

          const updatedVariables = environment.variables.map((v) => {
            if (v.uid === variable.uid) {
              return { ...v, value: newValue };
            }
            return v;
          });

          const resolvedVariables = resolveSecretNameCollision(updatedVariables, variable);

          return dispatch(saveEnvironment(resolvedVariables, environment.uid, collectionUid))
            .then(() => {
              toast.success(`Variable "${variableName}" updated`);
            })
            .then(resolve)
            .catch(reject);
        }

        case 'collection': {
          const { variable } = data;

          if (variable) {
            // Update existing variable in draft
            dispatch(updateCollectionVar({
              collectionUid,
              type: 'request',
              var: { ...variable, value: newValue }
            }));
          } else {
            // Create new variable in draft with actual values
            dispatch(addCollectionVar({
              collectionUid,
              type: 'request',
              var: { name: variableName, value: newValue, enabled: true }
            }));
          }

          // Save collection root to persist the changes
          return dispatch(saveCollectionRoot(collectionUid))
            .then(resolve)
            .catch(reject);
        }

        case 'folder': {
          const { folder, variable } = data;

          if (variable) {
            // Update existing variable in draft
            dispatch(updateFolderVar({
              collectionUid,
              folderUid: folder.uid,
              type: 'request',
              var: { ...variable, value: newValue }
            }));
          } else {
            // Create new variable in draft with actual values
            dispatch(addFolderVar({
              collectionUid,
              folderUid: folder.uid,
              type: 'request',
              var: { name: variableName, value: newValue, enabled: true }
            }));
          }

          // Save folder root to persist the changes
          return dispatch(saveFolderRoot(collectionUid, folder.uid))
            .then(resolve)
            .catch(reject);
        }

        case 'request': {
          const { item, variable } = data;

          if (variable) {
            // Update existing variable in draft
            dispatch(updateVar({
              collectionUid,
              itemUid: item.uid,
              type: 'request',
              var: { ...variable, value: newValue }
            }));
          } else {
            // Create new variable in draft with actual values
            dispatch(addVar({
              collectionUid,
              itemUid: item.uid,
              type: 'request',
              var: { name: variableName, value: newValue, local: false, enabled: true }
            }));
          }

          // Save request to persist the changes
          return dispatch(saveRequest(item.uid, collectionUid, true))
            .then(resolve)
            .catch(reject);
        }

        case 'global': {
          const globalEnvironments = state.globalEnvironments?.globalEnvironments || [];
          const activeGlobalEnvUid = state.globalEnvironments?.activeGlobalEnvironmentUid;

          if (!activeGlobalEnvUid) {
            return reject(new Error('No active global environment'));
          }

          const environment = globalEnvironments.find((env) => env.uid === activeGlobalEnvUid);

          if (!environment) {
            return reject(new Error('Global environment not found'));
          }

          const variable = environment.variables.find((v) => v.name === variableName && v.enabled);

          if (!variable) {
            return reject(new Error('Variable not found'));
          }

          const updatedVariables = environment.variables.map((v) => {
            if (v.uid === variable.uid) {
              return { ...v, value: newValue };
            }
            return v;
          });

          const resolvedVariables = resolveSecretNameCollision(updatedVariables, variable);

          return dispatch(saveGlobalEnvironment({
            variables: resolvedVariables,
            environmentUid: activeGlobalEnvUid
          }))
            .then(() => {
              toast.success(`Variable "${variableName}" updated`);
            })
            .then(resolve)
            .catch(reject);
        }
        case 'pathParam': {
          const { item } = data;
          const params = item.draft ? get(item, 'draft.request.params', []) : get(item, 'request.params', []);
          const pathParam = params.find((p) => p.type === 'path' && p.name === variableName);

          if (pathParam) {
            const updatedParam = { ...pathParam, value: newValue };
            dispatch(updatePathParam({
              pathParam: updatedParam,
              itemUid: item.uid,
              collectionUid: collection.uid
            }));
          }
          return dispatch(saveRequest(item.uid, collection.uid, true))
            .then(resolve)
            .catch(reject);
        }
        default:
          return reject(new Error(`Unknown scope type: ${type}`));
      }
    } catch (error) {
      toast.error(`Failed to update variable: ${error.message}`);
      reject(error);
    }
  });
};

// Clears all three script-driven baselines for a given collection:
//   collection-scope env baseline, collection-scope coll-vars baseline, and the
//   workspace-scope global-env baseline. Call at the start of any request kickoff
//   path so a stale baseline from a previous send can't leak into draft merging.
export const clearScriptVariableBaselines = (collectionUid) => (dispatch) => {
  dispatch(_clearScriptCollectionBaselines({ collectionUid }));
  dispatch(_clearScriptGlobalEnvBaseline());
};

export const persistActiveEnvironment = (collectionUid) => (dispatch, getState) => {
  const state = getState();
  const collection = findCollectionByUid(state.collections.collections, collectionUid);
  if (!collection) return;

  const environment = findEnvironmentInCollection(collection, collection.activeEnvironmentUid);
  if (!environment) return;

  if (collection._scriptEnvBaseline) {
    // Baseline exists — a draft was flushed earlier in this request cycle.
    // Write to disk silently (without dispatching _saveEnvironment) to avoid
    // racing with file-watcher callbacks.
    const envCopy = { ...environment };
    const { ipcRenderer } = window;
    environmentSchema
      .validate(envCopy)
      .then(() => ipcRenderer.invoke('renderer:save-environment', collection.pathname, envCopy))
      .catch((err) => console.error('Failed to persist environment during script execution:', err));
    return;
  }

  dispatch(saveEnvironment(environment.variables, environment.uid, collectionUid))
    .catch((err) => console.error('Failed to persist environment during script execution:', err));
};

export const collectionVariablesUpdateEvent = ({ collectionVariables, collectionUid }) => (dispatch, getState) => {
  if (!collectionVariables || !collectionUid) return;

  const state = getState();
  const collection = findCollectionByUid(state.collections.collections, collectionUid);
  if (!collection) return;

  const savedVars = get(collection, 'root.request.vars.req', []);
  const draftVars = collection.draft?.root
    ? get(collection, 'draft.root.request.vars.req', null)
    : null;

  let baseline = collection._scriptCollVarBaseline || null;

  if (!baseline && draftVars) {
    baseline = {};
    savedVars.forEach((v) => {
      if (v.enabled) baseline[v.name] = v.value;
    });
    dispatch(setScriptCollVarBaseline({ collectionUid, baseline }));
  }

  let vars = cloneDeep(draftVars || savedVars);

  vars = applyScriptEnvVars(vars, collectionVariables, baseline);

  // Re-infer dataType only for vars the script actually modified; baseline-mode no-op writes
  // must NOT overwrite a user's in-progress draft type change.
  const modifiedKeys = getScriptModifiedKeys(collectionVariables, baseline);
  modifiedKeys.forEach((name) => {
    const existing = vars.find((v) => v.name === name);
    if (!existing) return;
    const inferred = getDataTypeFromValue(collectionVariables[name]);
    if (inferred === 'string') {
      delete existing.dataType;
    } else {
      existing.dataType = inferred;
    }
  });

  dispatch(scriptUpdateCollectionVars({ collectionUid, vars }));

  // Save from root (not draft) so draft headers/auth/scripts are not persisted to disk.
  const fresh = findCollectionByUid(getState().collections.collections, collectionUid);
  if (fresh) {
    const collectionRootToSave = transformCollectionRootToSave({ root: fresh.root });
    const { ipcRenderer } = window;
    ipcRenderer.invoke('renderer:save-collection-root', fresh.pathname, collectionRootToSave, fresh.brunoConfig)
      .catch((err) => console.error('Failed to persist collection variables:', err));
  }
};

export const selectEnvironment = (environmentUid, collectionUid) => (dispatch, getState) => {
  return new Promise((resolve, reject) => {
    const state = getState();
    const collection = findCollectionByUid(state.collections.collections, collectionUid);
    const activeWorkspace = state.workspaces.workspaces.find((w) => w.uid === state.workspaces.activeWorkspaceUid);
    if (!collection) {
      return reject(new Error('Collection not found'));
    }

    const collectionCopy = cloneDeep(collection);

    const environment = environmentUid ? findEnvironmentInCollection(collectionCopy, environmentUid) : null;

    if (environmentUid && !environment) {
      return reject(new Error('Environment not found'));
    }

    const { ipcRenderer } = window;
    ipcRenderer.invoke('renderer:update-ui-state-snapshot', {
      type: 'COLLECTION_ENVIRONMENT',
      data: {
        collectionPath: collection?.pathname,
        workspacePathname: activeWorkspace?.pathname || null,
        environmentPath: getCollectionEnvironmentPath(collection, environment),
        selectedEnvironment: environment?.name || ''
      }
    });

    dispatch(clearScriptVariableBaselines(collectionUid));

    dispatch(_selectEnvironment({ environmentUid, collectionUid }));
    resolve();
  });
};

export const removeCollection = (collectionUid) => (dispatch, getState) => {
  return new Promise((resolve, reject) => {
    const state = getState();
    const collection = findCollectionByUid(state.collections.collections, collectionUid);
    if (!collection) {
      return reject(new Error('Collection not found'));
    }
    const { ipcRenderer } = window;

    // Get active workspace to determine which workspace we're removing from
    const { workspaces } = state;
    const activeWorkspace = workspaces.workspaces.find((w) => w.uid === workspaces.activeWorkspaceUid);

    let workspaceId = 'default';
    if (activeWorkspace) {
      if (activeWorkspace.pathname) {
        workspaceId = activeWorkspace.pathname;
      } else {
        workspaceId = activeWorkspace.uid;
      }
    }

    const openTabUids = state.tabs.tabs
      .filter((tab) => tab.collectionUid === collectionUid)
      .map((tab) => tab.uid);
    const transientItemUids = flattenItems(collection.items)
      .filter((item) => item.isTransient)
      .map((item) => item.uid);
    const tabUids = [...new Set([...openTabUids, ...transientItemUids])];

    Promise.resolve(dispatch(closeTabs({ tabUids, recordRecentlyClosed: false, force: true })))
      .then(() => {
        const currentCollection = findCollectionByUid(getState().collections.collections, collectionUid);
        if (currentCollection && flattenItems(currentCollection.items).some((item) => item.isTransient)) {
          throw new Error('Failed to clean up transient requests before removing the collection');
        }
        return ipcRenderer.invoke('renderer:remove-collection', collection.pathname, collectionUid, workspaceId);
      })
      .then(() => {
        // Check if the collection still exists in other workspaces
        return ipcRenderer.invoke('renderer:get-collection-workspaces', collection.pathname);
      })
      .then(async (remainingWorkspaces) => {
        dispatch(updateCollectionMountStatus({ collectionUid, mountStatus: 'unmounted' }));
        dispatch(removeTransientDirectory({ collectionUid }));

        // Remove collection from workspace in Redux state
        if (activeWorkspace) {
          dispatch(removeCollectionFromWorkspace({
            workspaceUid: activeWorkspace.uid,
            collectionLocation: collection.pathname
          }));
        }

        dispatch(ensureActiveTabInCurrentWorkspace());

        // Only remove from Redux if no workspaces remain
        if (!remainingWorkspaces || remainingWorkspaces.length === 0) {
          forgetCollectionMountBackendGeneration(collectionUid);
          return waitForNextTick().then(() => {
            dispatch(_removeCollection({
              collectionUid: collectionUid
            }));
          });
        } else {
          // Collection still exists in other workspaces
        }
      })
      .then(resolve)
      .catch(reject);
  });
};

// Move an external collection into the workspace's collections directory
export const moveCollectionToWorkspace = (collectionUid) => (dispatch, getState) => {
  return new Promise((resolve, reject) => {
    const state = getState();
    const collection = findCollectionByUid(state.collections.collections, collectionUid);
    if (!collection) {
      return reject(new Error('Collection not found'));
    }
    if (flattenItems(collection.items).some((item) => item.isTransient)) {
      return reject(new Error('Save or discard transient request tabs before moving the collection'));
    }

    const { workspaces } = state;
    const activeWorkspace = workspaces.workspaces.find((w) => w.uid === workspaces.activeWorkspaceUid);

    if (!activeWorkspace || !activeWorkspace.pathname) {
      return reject(new Error('No active workspace found'));
    }

    if (!isPathExternalToBasePath(activeWorkspace.pathname, collection.pathname)) {
      return reject(new Error('Collection is already inside the workspace'));
    }

    const { ipcRenderer } = window;
    ipcRenderer
      .invoke('renderer:move-collection-to-workspace', {
        workspacePath: activeWorkspace.pathname,
        collectionPath: collection.pathname,
        collectionUid,
        collectionName: collection.name
      })
      .then(async (result) => {
        const tabUids = getState().tabs.tabs
          .filter((tab) => tab.collectionUid === collectionUid)
          .map((tab) => tab.uid);
        await dispatch(closeTabs({ tabUids, recordRecentlyClosed: false, force: true }));
        forgetCollectionMountBackendGeneration(collectionUid);
        dispatch(removeCollectionFromWorkspace({
          workspaceUid: activeWorkspace.uid,
          collectionLocation: collection.pathname
        }));
        await waitForNextTick();
        dispatch(_removeCollection({ collectionUid }));

        if (result?.newPath) {
          const openResult = await dispatch(openMultipleCollections([result.newPath], { workspacePath: activeWorkspace.pathname }));
          const reopened = (openResult?.opened || []).some(
            (openedPath) => areFileSystemPathsEqual(openedPath, result.newPath)
          );
          if (!reopened) {
            throw new Error('Collection was moved into the workspace but could not be re-opened. Reload the workspace to access it.');
          }
        }
        dispatch(ensureActiveTabInCurrentWorkspace());
      })
      .then(resolve)
      .catch(reject);
  });
};

export const browseDirectory = () => (dispatch, getState) => {
  const { ipcRenderer } = window;

  return new Promise((resolve, reject) => {
    ipcRenderer.invoke('renderer:browse-directory').then(resolve).catch(reject);
  });
};

export const browseDirectories = () => (dispatch, getState) => {
  const { ipcRenderer } = window;

  return new Promise((resolve, reject) => {
    ipcRenderer.invoke('renderer:browse-directories').then(resolve).catch(reject);
  });
};

export const browseFiles = (filters, properties) => (_dispatch, _getState) => {
  const { ipcRenderer } = window;

  return new Promise((resolve, reject) => {
    ipcRenderer.invoke('renderer:browse-files', filters, properties).then(resolve).catch(reject);
  });
};

export const exportCollectionToPostman = (location, fileName, content, overwrite = false) => (_dispatch, _getState) => {
  const { ipcRenderer } = window;

  return new Promise((resolve, reject) => {
    ipcRenderer
      .invoke('renderer:export-collection-postman', location, fileName, content, overwrite)
      .then(resolve)
      .catch(reject);
  });
};

export const saveCollectionSettings = (collectionUid, brunoConfig = null, silent = false) => (dispatch, getState) => {
  const state = getState();
  const collection = findCollectionByUid(state.collections.collections, collectionUid);

  return new Promise((resolve, reject) => {
    if (!collection) {
      return reject(new Error('Collection not found'));
    }

    const collectionCopy = cloneDeep(collection);

    // Transform collection root (uses draft if exists)
    const collectionRootToSave = transformCollectionRootToSave(collectionCopy);
    const { ipcRenderer } = window;

    const savePromises = [];

    // Save collection.bru file
    savePromises.push(ipcRenderer.invoke('renderer:save-collection-root', collectionCopy.pathname, collectionRootToSave, collectionCopy.brunoConfig));

    // Save bruno.json if brunoConfig is provided or if there's a brunoConfig draft
    const brunoConfigToSave = brunoConfig || (collectionCopy.draft && collectionCopy.draft.brunoConfig);
    if (brunoConfigToSave) {
      savePromises.push(ipcRenderer.invoke('renderer:update-bruno-config', brunoConfigToSave, collectionCopy.pathname, collectionCopy.root));
    }

    Promise.all(savePromises)
      .then(() => {
        if (!silent) {
          toast.success('Collection Settings saved successfully');
        }
        dispatch(saveCollectionDraft({ collectionUid }));
      })
      .then(resolve)
      .catch((err) => {
        toast.error('Failed to save collection settings!');
        reject(err);
      });
  });
};

export const updateBrunoConfig = (brunoConfig, collectionUid) => (dispatch, getState) => {
  const state = getState();

  const collection = findCollectionByUid(state.collections.collections, collectionUid);

  return new Promise((resolve, reject) => {
    if (!collection) {
      return reject(new Error('Collection not found'));
    }

    const { ipcRenderer } = window;
    ipcRenderer
      .invoke('renderer:update-bruno-config', brunoConfig, collection.pathname, collection.root)
      .then(resolve)
      .catch(reject);
  });
};

export const ignoreFolder = (itemUid, collectionUid) => (dispatch, getState) => {
  const state = getState();
  const collection = findCollectionByUid(state.collections.collections, collectionUid);

  return new Promise((resolve, reject) => {
    if (!collection) {
      return reject(new Error('Collection not found'));
    }

    const item = findItemInCollection(collection, itemUid);
    if (!item) {
      return reject(new Error('Unable to locate item'));
    }

    const { ipcRenderer } = window;
    ipcRenderer
      .invoke('renderer:ignore-folder', collectionUid, collection.pathname, collection.root, collection.brunoConfig || {}, item.pathname)
      .then((updatedBrunoConfig) => {
        dispatch(_brunoConfigUpdateEvent({ collectionUid, brunoConfig: updatedBrunoConfig }));
        dispatch(_deleteItemFromState({ itemUid, collectionUid }));
        resolve();
      })
      .catch(reject);
  });
};

/**
 * Opens a scratch collection and creates it in Redux state.
 * This is a simplified version of openCollectionEvent for scratch collections,
 * without workspace management, toasts, or sidebar toggles.
 *
 * @param {string} uid - The unique identifier for the scratch collection
 * @param {string} pathname - The filesystem path to the scratch collection
 * @param {Object} brunoConfig - The Bruno configuration object for the collection
 * @returns {Promise} Resolves when the collection is created, rejects on error
 */
export const openScratchCollectionEvent = (uid, pathname, brunoConfig) => (dispatch, getState) => {
  const { ipcRenderer } = window;

  return new Promise((resolve, reject) => {
    const state = getState();
    const existingCollection = state.collections.collections.find(
      (candidate) => areFileSystemPathsEqual(candidate.pathname, pathname)
    );

    if (existingCollection) {
      resolve();
      return;
    }

    const collection = {
      version: '1',
      uid,
      name: brunoConfig.name,
      pathname,
      items: [],
      runtimeVariables: {},
      brunoConfig
    };

    ipcRenderer
      .invoke('renderer:get-collection-security-config', pathname)
      .then((securityConfig) => {
        collectionSchema
          .validate(collection)
          .then(() => dispatch(_createCollection({ ...collection, securityConfig })))
          .then(resolve)
          .catch(reject);
      })
      .catch(reject);
  });
};

export const openCollectionEvent = (uid, pathname, brunoConfig, options = {}) => (dispatch, getState) => {
  const { ipcRenderer } = window;

  return new Promise((resolve, reject) => {
    const state = getState();
    const activeWorkspace = state.workspaces.workspaces.find((w) => w.uid === state.workspaces.activeWorkspaceUid);
    const workspaceProcessEnvVariables = activeWorkspace?.processEnvVariables || {};

    const existingCollection = state.collections.collections.find(
      (candidate) => areFileSystemPathsEqual(candidate.pathname, pathname)
    );

    const isAlreadyInWorkspace = activeWorkspace?.collections?.some(
      (candidate) => areFileSystemPathsEqual(candidate.path, pathname)
    );

    if (existingCollection && isAlreadyInWorkspace) {
      if (!options.silent) {
        toast.success('Collection is already opened');
      }
      resolve();
      return;
    }

    if (existingCollection) {
      if (activeWorkspace) {
        const workspaceCollection = {
          name: brunoConfig.name,
          path: pathname
        };

        ipcRenderer
          .invoke('renderer:add-collection-to-workspace', activeWorkspace.pathname, workspaceCollection)
          .then(() => {
            if (!options.silent) {
              toast.success('Collection added to workspace');
            }
          })
          .catch((err) => {
            console.error('Failed to add collection to workspace', err);
            toast.error('Failed to add collection to workspace');
          });
      }

      dispatch(workspaceEnvUpdateEvent({ processEnvVariables: workspaceProcessEnvVariables }));

      const workspacePathname = activeWorkspace?.pathname || null;

      ipcRenderer.invoke('renderer:snapshot:get')
        .then((snapshot) => hydrateSnapshotLookups(snapshot || {}))
        .then((snapshotLookups) => hydrateCollectionTabs(
          existingCollection,
          dispatch,
          restoreTabs,
          snapshotLookups,
          workspacePathname,
          true
        ))
        .catch(() => null)
        .finally(resolve);
      return;
    }

    const collection = {
      version: '1',
      uid: uid,
      name: brunoConfig.name,
      pathname: pathname,
      items: [],
      runtimeVariables: {},
      workspaceProcessEnvVariables,
      brunoConfig: brunoConfig
    };

    ipcRenderer.invoke('renderer:get-collection-security-config', pathname).then((securityConfig) => {
      collectionSchema
        .validate(collection)
        .then(() => dispatch(_createCollection({ ...collection, securityConfig })))
        .then(() => {
          const currentState = getState();

          const currentWorkspace = currentState.workspaces.workspaces.find(
            (w) => w.uid === currentState.workspaces.activeWorkspaceUid
          );

          if (currentWorkspace) {
            ipcRenderer.invoke('renderer:set-collection-workspace', uid, currentWorkspace.pathname || 'default').catch(() => {});

            const alreadyInWorkspace = currentWorkspace.collections?.some(
              (candidate) => areFileSystemPathsEqual(candidate.path, pathname)
            );

            if (!alreadyInWorkspace) {
              const workspaceCollection = {
                name: brunoConfig.name,
                path: pathname
              };

              ipcRenderer
                .invoke('renderer:add-collection-to-workspace', currentWorkspace.pathname, workspaceCollection)
                .catch((err) => {
                  console.error('Failed to add collection to workspace', err);
                  toast.error('Failed to add collection to workspace');
                });
            }
          }

          resolve();
        })
        .catch(reject);
    });
  });
};

export const createCollection = (collectionName, collectionFolderName, collectionLocation, options = {}) => (dispatch, getState) => {
  const { ipcRenderer } = window;

  if (!options.workspaceId) {
    const { workspaces } = getState();
    const activeWorkspace = workspaces.workspaces.find((w) => w.uid === workspaces.activeWorkspaceUid);

    if (activeWorkspace && activeWorkspace.pathname) {
      options.workspaceId = activeWorkspace.pathname;
    } else {
      options.workspaceId = 'default';
    }
  }

  return new Promise((resolve, reject) => {
    ipcRenderer
      .invoke('renderer:create-collection', collectionName, collectionFolderName, collectionLocation, options)
      .then(resolve)
      .catch(reject);
  });
};
export const cloneCollection = (collectionName, collectionFolderName, collectionLocation, previousPath) => () => {
  const { ipcRenderer } = window;

  return ipcRenderer.invoke(
    'renderer:clone-collection',
    collectionName,
    collectionFolderName,
    collectionLocation,
    previousPath
  );
};
export const openMultipleCollections = (collectionPaths, options = {}) => () => {
  return new Promise((resolve, reject) => {
    const { ipcRenderer } = window;

    ipcRenderer.invoke('renderer:open-multiple-collections', collectionPaths, options)
      .then(resolve)
      .catch((err) => {
        reject();
      });
  });
};

export const collectionAddEnvFileEvent = (payload) => (dispatch, getState) => {
  const { data: environment, meta } = payload;

  return new Promise((resolve, reject) => {
    const state = getState();
    const collection = findCollectionByUid(state.collections.collections, meta.collectionUid);
    const activeWorkspace = state.workspaces.workspaces.find((w) => w.uid === state.workspaces.activeWorkspaceUid);
    const shouldPersistSelectionFromLastAction = collection?.lastAction?.type === 'ADD_ENVIRONMENT'
      && collection?.lastAction?.payload === environment?.name;
    if (!collection) {
      return reject(new Error('Collection not found'));
    }

    environmentSchema
      .validate(environment)
      .then(() => {
        const environmentWithPath = {
          ...environment,
          pathname: meta?.pathname || environment?.pathname
        };

        return environmentWithPath;
      })
      .then((environmentWithPath) =>
        dispatch(
          _collectionAddEnvFileEvent({
            environment: environmentWithPath,
            collectionUid: meta.collectionUid
          })
        )
      )
      .then(() => {
        if (!shouldPersistSelectionFromLastAction) {
          return;
        }

        const { ipcRenderer } = window;
        ipcRenderer.invoke('renderer:update-ui-state-snapshot', {
          type: 'COLLECTION_ENVIRONMENT',
          data: {
            collectionPath: collection?.pathname,
            workspacePathname: activeWorkspace?.pathname || null,
            environmentPath: getCollectionEnvironmentPath(collection, environment, environment?.pathname),
            selectedEnvironment: environment?.name || ''
          }
        });
      })
      .then(resolve)
      .catch(reject);
  });
};

export const importCollection = (collection, collectionLocation, options = {}) => (dispatch, getState) => {
  return new Promise(async (resolve, reject) => {
    const { ipcRenderer } = window;

    try {
      const state = getState();
      const activeWorkspace = state.workspaces.workspaces.find((w) => w.uid === state.workspaces.activeWorkspaceUid);
      const isMultiple = Array.isArray(collection);

      const result = await ipcRenderer.invoke('renderer:import-collection', collection, collectionLocation, {
        format: options.format || DEFAULT_COLLECTION_FORMAT,
        rawOpenAPISpec: options.rawOpenAPISpec
      });
      const importedPaths = result.success.items;

      if (importedPaths.length > 0 && activeWorkspace && activeWorkspace.pathname && activeWorkspace.type !== 'default') {
        for (const importedItem of importedPaths) {
          const workspaceCollection = {
            name: importedItem.name,
            path: importedItem.path
          };
          await ipcRenderer.invoke('renderer:add-collection-to-workspace', activeWorkspace.pathname, workspaceCollection);
        }
      }

      resolve(isMultiple ? importedPaths : importedPaths[0]);
    } catch (error) {
      reject(error);
    }
  });
};

export const importCollectionFromZip = (zipFilePath, collectionLocation) => async (dispatch, getState) => {
  const { ipcRenderer } = window;
  const state = getState();
  const activeWorkspace = state.workspaces.workspaces.find((w) => w.uid === state.workspaces.activeWorkspaceUid);

  const collectionPath = await ipcRenderer.invoke('renderer:import-collection-zip', zipFilePath, collectionLocation);

  if (activeWorkspace && activeWorkspace.pathname && activeWorkspace.type !== 'default') {
    const collectionName = path.basename(collectionPath);
    await ipcRenderer.invoke('renderer:add-collection-to-workspace', activeWorkspace.pathname, {
      name: collectionName,
      path: collectionPath
    });
  }

  return collectionPath;
};

/**
 * Updates Redux collection order and persists it to the active workspace's workspace.yml.
 */
export const moveCollectionAndPersist
  = ({ draggedItem, targetItem }) =>
    (dispatch, getState) => {
      const state = getState();
      const activeWorkspace = state.workspaces.workspaces.find(
        (w) => w.uid === state.workspaces.activeWorkspaceUid
      );
      if (!activeWorkspace?.pathname || !activeWorkspace.collections?.length) {
        return Promise.resolve();
      }

      const workspacePathSet = new Set(
        activeWorkspace.collections.map((wc) => normalizePath(wc.path))
      );
      const collectionsInWorkspace = state.collections.collections
        .filter((c) => workspacePathSet.has(normalizePath(c.pathname)));
      if (collectionsInWorkspace.length === 0) {
        return Promise.resolve();
      }

      const reordered = collectionsInWorkspace.filter((i) => i.uid !== draggedItem.uid);
      const targetIndex = reordered.findIndex((i) => i.uid === targetItem.uid);
      reordered.splice(targetIndex, 0, draggedItem);
      const collectionPaths = reordered.map((c) => c.pathname);

      return window.ipcRenderer
        .invoke('renderer:reorder-workspace-collections', activeWorkspace.pathname, collectionPaths)
        .then(() => {
          dispatch(moveCollection({ draggedItem, targetItem }));
        })
        .catch((err) => {
          console.error('Failed to reorder workspace collections', err);
          return Promise.reject(err);
        });
    };

export const saveCollectionSecurityConfig = (collectionUid, securityConfig) => (dispatch, getState) => {
  return new Promise((resolve, reject) => {
    const { ipcRenderer } = window;
    const state = getState();
    const collection = findCollectionByUid(state.collections.collections, collectionUid);

    ipcRenderer
      .invoke('renderer:save-collection-security-config', collection?.pathname, securityConfig)
      .then(async () => {
        await dispatch(setCollectionSecurityConfig({ collectionUid, securityConfig }));
        resolve();
      })
      .catch(reject);
  });
};

export const hydrateCollectionWithUiStateSnapshot = (payload) => (dispatch, getState) => {
  const collectionSnapshotData = payload;
  return new Promise((resolve, reject) => {
    const state = getState();
    try {
      if (!collectionSnapshotData) {
        resolve();
        return;
      }
      const { pathname } = collectionSnapshotData;
      const collection = findCollectionByPathname(state.collections.collections, pathname);
      const collectionCopy = cloneDeep(collection);
      const collectionUid = collectionCopy?.uid;

      // update selected environment
      // Precedence:
      //   1. The environment saved in the ui-state-snapshot always wins.
      //   2. The collection's configured default environment (brunoConfig.presets.defaultEnvironment)
      //      is applied ONLY the first time a collection is opened/imported.
      const environment = findCollectionEnvironmentFromSnapshot(collectionCopy, collectionSnapshotData);

      if (environment) {
        dispatch(_selectEnvironment({ environmentUid: environment?.uid, collectionUid }));
      } else if (collectionSnapshotData?.hasSnapshotEntry === false) {
        const defaultEnvironmentName = collectionCopy?.brunoConfig?.presets?.defaultEnvironment;
        if (defaultEnvironmentName && collectionUid) {
          // Apply the default now if its environment file is already loaded; otherwise mark
          // it pending so it's applied as soon as the file arrives (collectionAddEnvFileEvent).
          dispatch(_applyDefaultEnvironment({ collectionUid, defaultEnvironmentName }));
        }
      }

      // todo: add any other redux state that you want to save

      resolve();
    } catch (error) {
      reject(error);
    }
  });
};

const captureOauth2RequestScope = (state, collection) => {
  const workspaceContext = getActiveWorkspaceContext(state);
  const collectionScope = getCollectionTaskScope(state, collection);
  const switchGeneration = getWorkspaceSwitchGeneration();
  return {
    workspaceContext,
    switchGeneration,
    collectionUid: collection.uid,
    collectionScope,
    ipcScope: {
      workspaceUid: workspaceContext.workspaceUid,
      workspacePathname: workspaceContext.workspacePathname || null,
      switchGeneration,
      collectionUid: collection.uid,
      collectionPathname: collectionScope.collectionPathname,
      mountGeneration: collectionScope.mountGeneration
    }
  };
};

const isOauth2RequestScopeCurrent = (state, scope) => {
  if (getWorkspaceSwitchGeneration() !== scope.switchGeneration) return false;
  const collection = findCollectionByUid(state.collections?.collections, scope.collectionUid);
  return Boolean(collection && isCollectionTaskScopeCurrent(state, collection, scope.collectionScope));
};

export const OAUTH2_REQUEST_DISCARDED = Object.freeze({ discarded: true });

const requestOauth2Credentials = async (channel, payload, dispatch, getState) => {
  const { request, collection, itemUid, folderUid } = payload;
  const state = getState();
  const scope = captureOauth2RequestScope(state, collection);
  const { globalEnvironments, activeGlobalEnvironmentUid } = state.globalEnvironments;
  const globalEnvironmentVariables = getGlobalEnvironmentVariables({ globalEnvironments, activeGlobalEnvironmentUid });
  const requestWithGlobalEnvironment = { ...request, globalEnvironmentVariables };

  try {
    const response = await window.ipcRenderer.invoke(channel, {
      itemUid,
      request: requestWithGlobalEnvironment,
      collection,
      workspaceContext: scope.workspaceContext,
      requestScope: scope.ipcScope
    });
    if (!isOauth2RequestScopeCurrent(getState(), scope)) return OAUTH2_REQUEST_DISCARDED;

    const { credentials, url, collectionUid, credentialsId, debugInfo } = response || {};
    if (collectionUid !== scope.collectionUid) {
      throw new Error('OAuth2 response does not match the active collection session');
    }
    dispatch(
      collectionAddOauth2CredentialsByUrl({
        credentials,
        url,
        collectionUid,
        credentialsId,
        debugInfo: safeParseJSON(safeStringifyJSON(debugInfo)),
        folderUid: folderUid || null,
        itemUid: !folderUid ? itemUid : null
      })
    );
    return credentials;
  } catch (error) {
    if (!isOauth2RequestScopeCurrent(getState(), scope)) return OAUTH2_REQUEST_DISCARDED;
    throw error;
  }
};

export const fetchOauth2Credentials = (payload) => async (dispatch, getState) => (
  requestOauth2Credentials('renderer:fetch-oauth2-credentials', payload, dispatch, getState)
);

export const refreshOauth2Credentials = (payload) => async (dispatch, getState) => (
  requestOauth2Credentials('renderer:refresh-oauth2-credentials', payload, dispatch, getState)
);

export const clearOauth2Cache = (payload) => async (dispatch, getState) => {
  const { collectionUid, url, credentialsId } = payload;
  return new Promise((resolve, reject) => {
    window.ipcRenderer
      .invoke('clear-oauth2-cache', collectionUid)
      .then(() => {
        dispatch(
          collectionClearOauth2CredentialsByUrlAndCredentialsId({
            url,
            collectionUid,
            credentialsId
          })
        );
        resolve();
      })
      .catch(reject);
  });
};

export const isOauth2AuthorizationRequestInProgress = () => async () => {
  return new Promise((resolve, reject) => {
    window.ipcRenderer
      .invoke('renderer:is-oauth2-authorization-request-in-progress')
      .then(resolve)
      .catch(reject);
  });
};

export const cancelOauth2AuthorizationRequest = () => async () => {
  return new Promise((resolve, reject) => {
    window.ipcRenderer
      .invoke('renderer:cancel-oauth2-authorization-request')
      .then(resolve)
      .catch(reject);
  });
};

// todo: could be removed
export const loadRequestViaWorker
  = ({ collectionUid, pathname }) =>
    (dispatch, getState) => {
      return new Promise(async (resolve, reject) => {
        const { ipcRenderer } = window;
        ipcRenderer.invoke('renderer:load-request-via-worker', { collectionUid, pathname }).then(resolve).catch(reject);
      });
    };

// todo: could be removed
export const loadRequest
  = ({ collectionUid, pathname }) =>
    (dispatch, getState) => {
      return new Promise(async (resolve, reject) => {
        const { ipcRenderer } = window;
        ipcRenderer.invoke('renderer:load-request', { collectionUid, pathname }).then(resolve).catch(reject);
      });
    };

export const loadLargeRequest
  = ({ collectionUid, pathname }) =>
    (dispatch, getState) => {
      return new Promise(async (resolve, reject) => {
        const { ipcRenderer } = window;
        ipcRenderer.invoke('renderer:load-large-request', { collectionUid, pathname }).then(resolve).catch(reject);
      });
    };

export const mountCollection
  = ({ collectionUid, collectionPathname, brunoConfig, skipTabRestore = false, workspacePathname = null }) =>
    (dispatch, getState) => {
      const existingCollection = findCollectionByUid(getState().collections.collections, collectionUid);
      const existingTempDirectory = getState().collections.tempDirectories?.[collectionUid];
      if (existingCollection?.mountStatus === 'mounted' && existingTempDirectory) {
        return Promise.resolve(existingTempDirectory);
      }

      const pendingMount = collectionMountPromises.get(collectionUid);
      if (pendingMount) {
        if (pendingMount.invalidated) {
          return pendingMount.promise
            .catch(() => null)
            .then(() => dispatch(mountCollection({
              collectionUid,
              collectionPathname,
              brunoConfig,
              skipTabRestore,
              workspacePathname
            })));
        }
        return pendingMount.promise;
      }

      const knownGeneration = collectionMountGenerations.get(collectionUid)
        ?? (Number.isSafeInteger(existingCollection?.mountGeneration) ? existingCollection.mountGeneration : 0);
      const mountGeneration = knownGeneration + 1;
      collectionMountGenerations.set(collectionUid, mountGeneration);
      const knownBackendGeneration = collectionMountBackendGenerations.get(collectionUid)
        ?? (Number.isSafeInteger(existingCollection?.mountBackendGeneration)
          ? existingCollection.mountBackendGeneration
          : 1);
      const backendGeneration = knownBackendGeneration + 1;
      const mountWorkspaceUid = getState().workspaces?.activeWorkspaceUid || null;
      const fileCacheEnabled = getState().app?.preferences?.cache?.file?.enabled;
      const backend = fileCacheEnabled ? 'v2' : 'v1';
      const mountOwner = {
        backend,
        backendGeneration,
        backendMounted: false,
        mountGeneration,
        collectionPathname,
        abortRequested: false,
        invalidated: false,
        promise: null
      };
      const isCurrentMount = () => (
        (collectionMountGenerations.get(collectionUid) || 0) === mountGeneration
        && (getState().workspaces?.activeWorkspaceUid || null) === mountWorkspaceUid
      );
      dispatch(updateCollectionMountStatus({
        collectionUid,
        mountStatus: 'mounting',
        mountGeneration,
        mountBackend: backend,
        replaceMountOwner: true
      }));
      const channel = fileCacheEnabled ? 'renderer:mount-collection-v2' : 'renderer:mount-collection';
      const mountPromise = callIpc(channel, {
        collectionUid,
        collectionPathname,
        brunoConfig,
        workspacePathname,
        generation: backendGeneration
      })
        .then(async (transientDirPath) => {
          mountOwner.backendMounted = true;
          collectionMountBackendGenerations.set(collectionUid, backendGeneration);
          if (!isCurrentMount()) throw new Error('Collection mount was superseded');
          dispatch(updateCollectionMountStatus({
            collectionUid,
            mountStatus: 'mounted',
            mountGeneration,
            mountBackend: backend,
            mountBackendGeneration: backendGeneration
          }));
          dispatch(addTransientDirectory({ collectionUid, pathname: transientDirPath }));

          const collection = getState().collections.collections.find((c) => c.uid === collectionUid);
          if (collection?.pathname) {
            if (!skipTabRestore) {
              await hydrateCollectionTabs(collection, dispatch, restoreTabs, null, workspacePathname, false, isCurrentMount);
              if (!isCurrentMount()) throw new Error('Collection mount was superseded');
            }

            const collectionSnapshotState = await window.ipcRenderer
              .invoke('renderer:snapshot:get-collection', collection.pathname, workspacePathname)
              .catch(() => null);
            if (!isCurrentMount()) throw new Error('Collection mount was superseded');
            await dispatch(hydrateCollectionWithUiStateSnapshot(
              collectionSnapshotState
                ? { pathname: collection.pathname, ...collectionSnapshotState, hasSnapshotEntry: true }
                : { pathname: collection.pathname, hasSnapshotEntry: false }
            ));
            if (!isCurrentMount()) throw new Error('Collection mount was superseded');
          }

          return transientDirPath;
        })
        .catch(async (error) => {
          if (mountOwner.backendMounted && !mountOwner.abortRequested) {
            mountOwner.abortRequested = true;
            await callIpc('renderer:abort-collection-mount', {
              backend,
              collectionUid,
              collectionPathname,
              generation: backendGeneration
            }).catch(() => {});
            collectionMountBackendGenerations.set(collectionUid, backendGeneration + 1);
          }
          const currentMountGeneration = collectionMountGenerations.get(collectionUid) || mountGeneration;
          dispatch(updateCollectionMountStatus({
            collectionUid,
            ...(currentMountGeneration === mountGeneration ? { mountStatus: 'unmounted' } : {}),
            mountGeneration: currentMountGeneration,
            mountBackend: backend,
            ...(mountOwner.backendMounted ? { mountBackendGeneration: backendGeneration + 1 } : {})
          }));
          throw error;
        })
        .finally(() => {
          if (collectionMountPromises.get(collectionUid) === mountOwner) {
            collectionMountPromises.delete(collectionUid);
          }
        });

      mountOwner.promise = mountPromise;
      collectionMountPromises.set(collectionUid, mountOwner);
      return mountPromise;
    };

export const showInFolder = (collectionPath) => () => {
  return new Promise((resolve, reject) => {
    const { ipcRenderer } = window;
    ipcRenderer.invoke('renderer:show-in-folder', collectionPath).then(resolve).catch(reject);
  });
};

export const updateRunnerConfiguration
  = (collectionUid, selectedRequestItems, requestItemsOrder, delay) => (dispatch) => {
    dispatch(
      _updateRunnerConfiguration({
        collectionUid,
        selectedRequestItems,
        requestItemsOrder,
        delay
      })
    );
  };

export const updateActiveConnectionsInStore = (activeConnectionIds) => (dispatch, getState) => {
  dispatch(updateActiveConnections(activeConnectionIds));
};

export const openCollectionSettings
  = (collectionUid, tabName = 'overview') =>
    (dispatch, getState) => {
      const state = getState();
      const collection = findCollectionByUid(state.collections.collections, collectionUid);

      return new Promise((resolve, reject) => {
        if (!collection) {
          return reject(new Error('Collection not found'));
        }

        dispatch(updateSettingsSelectedTab({
          collectionUid: collection.uid,
          tab: tabName
        }));

        dispatch(addTab({
          uid: collection.uid,
          collectionUid: collection.uid,
          type: 'collection-settings'
        }));

        resolve();
      });
    };

export const saveDotEnvVariables = (collectionUid, variables, filename = '.env') => (dispatch, getState) => {
  const { ipcRenderer } = window;
  return new Promise((resolve, reject) => {
    const state = getState();
    const collection = findCollectionByUid(state.collections.collections, collectionUid);

    if (!collection) {
      return reject(new Error('Collection not found'));
    }

    ipcRenderer
      .invoke('renderer:save-dotenv-variables', collection.pathname, variables, filename)
      .then(resolve)
      .catch(reject);
  });
};

export const saveDotEnvRaw = (collectionUid, content, filename = '.env') => (dispatch, getState) => {
  const { ipcRenderer } = window;
  return new Promise((resolve, reject) => {
    const state = getState();
    const collection = findCollectionByUid(state.collections.collections, collectionUid);

    if (!collection) {
      return reject(new Error('Collection not found'));
    }

    ipcRenderer
      .invoke('renderer:save-dotenv-raw', collection.pathname, content, filename)
      .then(resolve)
      .catch(reject);
  });
};

export const createDotEnvFile = (collectionUid, filename = '.env') => (dispatch, getState) => {
  const { ipcRenderer } = window;
  return new Promise((resolve, reject) => {
    const state = getState();
    const collection = findCollectionByUid(state.collections.collections, collectionUid);

    if (!collection) {
      return reject(new Error('Collection not found'));
    }

    ipcRenderer
      .invoke('renderer:create-dotenv-file', collection.pathname, filename)
      .then(resolve)
      .catch(reject);
  });
};

export const deleteDotEnvFile = (collectionUid, filename = '.env') => (dispatch, getState) => {
  const { ipcRenderer } = window;
  return new Promise((resolve, reject) => {
    const state = getState();
    const collection = findCollectionByUid(state.collections.collections, collectionUid);

    if (!collection) {
      return reject(new Error('Collection not found'));
    }

    ipcRenderer
      .invoke('renderer:delete-dotenv-file', collection.pathname, filename)
      .then(resolve)
      .catch(reject);
  });
};

export const cloneGitRepository = (data) => (dispatch, getState) => {
  const { ipcRenderer } = window;
  return new Promise((resolve, reject) => {
    ipcRenderer
      .invoke('renderer:clone-git-repository', data)
      .then((res) => {
        console.log('clone done', res);
      })
      .then(resolve)
      .catch((err) => {
        toast.custom(<IpcErrorModal error={err?.message} />);
        reject();
      });
  });
};

export const scanForBrunoFiles = (dir) => (dispatch, getState) => {
  const { ipcRenderer } = window;
  return new Promise((resolve, reject) => {
    ipcRenderer
      .invoke('renderer:scan-for-bruno-files', dir)
      .then(resolve)
      .catch((err) => {
        reject();
      });
  });
};

/**
 * If the current active tab belongs to another workspace, focus a tab in the current workspace.
 */
export const ensureActiveTabInCurrentWorkspace = () => (dispatch, getState) => {
  const state = getState();
  const result = getTabToFocusForCurrentWorkspace(state);
  if (!result) {
    return; // Already in workspace, no active workspace, or unfixable (no workspace tabs and no scratch).
  }
  if (result.addOverviewFirst && result.scratchCollectionUid) {
    dispatch(addTab({
      uid: result.uid,
      collectionUid: result.scratchCollectionUid,
      type: 'workspaceOverview'
    }));
  }
  dispatch(focusTab({ uid: result.uid }));
};

/**
 * Close tabs and delete any transient request files from the filesystem.
 * This thunk wraps the closeTabs reducer to handle transient file cleanup automatically.
 * Also drops openapi-sync redux state (drift, storedSpec, tabUiState) for any
 * openapi-sync tab that's about to close — collected BEFORE the close so we can
 * still read the closing tabs' collectionUids from state.
 */
export const closeTabs = ({ tabUids, recordRecentlyClosed = true, force = false }) => async (dispatch, getState) => {
  const { ipcRenderer } = window;
  const state = getState();
  const collections = state.collections.collections;
  // Find transient items and group by their actual temp directory before closing tabs.
  // The collection's current temp-directory mapping can change after a remount.
  const transientByTempDir = {};
  const transientItemsToDelete = [];
  const transientWsConnectionsToClose = [];
  each(tabUids, (tabUid) => {
    const closingTab = state.tabs?.tabs?.find((tab) => tab.uid === tabUid);
    for (const collection of collections) {
      const item = findItemInCollection(collection, tabUid);
      if (item?.isTransient && item.pathname) {
        transientItemsToDelete.push({
          itemUid: item.uid,
          collectionUid: collection.uid,
          pathname: item.pathname,
          tab: closingTab
        });
        if (item.type === 'ws-request') {
          transientWsConnectionsToClose.push(item.uid);
        }
        const tempDir = path.dirname(item.pathname);
        if (tempDir) {
          if (!transientByTempDir[tempDir]) {
            transientByTempDir[tempDir] = [];
          }
          transientByTempDir[tempDir].push(item.pathname);
        }
        break;
      }
    }
  });

  await Promise.allSettled(transientWsConnectionsToClose.map((itemUid) => closeWsConnection(itemUid)));

  const closingOpenApiSyncCollectionUids = (state.tabs?.tabs || [])
    .filter((t) => tabUids.includes(t.uid) && t.type === 'openapi-sync' && t.collectionUid)
    .map((t) => t.collectionUid);
  const closingOpenApiSyncScopes = closingOpenApiSyncCollectionUids.map((collectionUid) => (
    getOpenAPISyncScopeKey(state.workspaces?.activeWorkspaceUid, collectionUid)
  ));

  // Close the tabs first
  await dispatch(_closeTabs({ tabUids, recordRecentlyClosed, force }));

  // Clear persisted scope AFTER unmount — otherwise useTrackScroll's cleanup flush
  // would rewrite scroll position to localStorage right after we cleared it.
  each(tabUids, (tabUid) => clearPersistedScope(tabUid));

  // After close, the reducer may have set active tab to one from another workspace. Ensure it belongs to this workspace: prefer any open in-workspace tab, then workspace overview if none.
  // Dispatch is synchronous; state is already updated by _closeTabs above.
  await dispatch(ensureActiveTabInCurrentWorkspace());

  // Drop openapi-sync per-collection state (drift, storedSpec, tabUiState) for any closed openapi-sync tabs.
  for (const scopeKey of closingOpenApiSyncScopes) {
    dispatch(clearOpenApiSyncTabState({ scopeKey }));
  }

  // Delete transient files after tabs are closed
  const cleanedTransientPathnames = new Set();
  const transientCleanupBatchSize = 200;
  for (const [tempDir, filePaths] of Object.entries(transientByTempDir)) {
    for (let index = 0; index < filePaths.length; index += transientCleanupBatchSize) {
      const batch = filePaths.slice(index, index + transientCleanupBatchSize);
      try {
        const results = await ipcRenderer.invoke('renderer:delete-transient-requests', batch, tempDir);
        for (const deletedPathname of results?.deleted || []) {
          cleanedTransientPathnames.add(deletedPathname);
        }
        for (const skippedFile of results?.skipped || []) {
          if (skippedFile.reason === 'File does not exist') {
            cleanedTransientPathnames.add(skippedFile.path);
          }
        }
        if (results?.errors?.length > 0) {
          console.error('Errors deleting transient files:', results.errors);
        }
      } catch (err) {
        console.error('Failed to delete transient request files:', err);
      }
    }
  }

  let failedTransientCleanupCount = 0;
  for (const transientItem of transientItemsToDelete) {
    if (cleanedTransientPathnames.has(transientItem.pathname)) {
      dispatch(_deleteItemFromState({
        itemUid: transientItem.itemUid,
        collectionUid: transientItem.collectionUid
      }));
    } else {
      failedTransientCleanupCount += 1;
      if (transientItem.tab) {
        dispatch(addTab({
          ...transientItem.tab,
          preview: false,
          replacePreview: false,
          isTransient: true
        }));
      }
    }
  }
  if (failedTransientCleanupCount > 0) {
    toast.error('Some transient requests could not be closed because their temporary files are still in use');
  }
};

/**
 * Reopen last closed tab from the tabs slice stack and ensure active tab/workspace consistency.
 */
export const reopenClosedTab = ({ collectionUid } = {}) => async (dispatch) => {
  dispatch(reopenLastClosedTab({ collectionUid }));
  await dispatch(ensureActiveTabInCurrentWorkspace());
};

const waitForCollectionInStore = (
  getState,
  collectionUid,
  { timeoutMs = 15000, intervalMs = 50, isCurrent = () => true } = {}
) => {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const check = () => {
      if (!isCurrent()) {
        return resolve(null);
      }
      const collection = findCollectionByUid(getState().collections.collections, collectionUid);
      if (collection) {
        return resolve(collection);
      }
      if (Date.now() - startedAt >= timeoutMs) {
        return reject(new Error('Collection did not reopen after migration'));
      }
      setTimeout(check, intervalMs);
    };
    check();
  });
};

let collectionMigrationOperationGeneration = 0;

export const migrateCollectionToYml = (collectionUid) => async (dispatch, getState) => {
  const { ipcRenderer } = window;
  const state = getState();

  if (state.collectionMigration.status === 'migrating' || state.collectionMigration.status === 'cancelling') {
    return;
  }

  const collection = findCollectionByUid(state.collections.collections, collectionUid);
  if (!collection) {
    throw new Error('Collection not found');
  }
  if (flattenItems(collection.items).some((item) => item.isTransient)) {
    throw new Error('Save or discard transient request tabs before migrating the collection');
  }
  const collectionPathname = collection.pathname;
  const { workspaces } = state;
  const activeWorkspace = workspaces.workspaces.find((w) => w.uid === workspaces.activeWorkspaceUid);
  const workspaceUid = activeWorkspace?.uid || workspaces.activeWorkspaceUid || null;
  const workspacePathname = activeWorkspace?.pathname || null;
  const workspaceGeneration = getWorkspaceSwitchGeneration();
  const operationGeneration = ++collectionMigrationOperationGeneration;
  const hydrationToken = `yml-migration-${operationGeneration}`;
  const collectionTabs = state.tabs.tabs.filter((tab) => tab.collectionUid === collectionUid);
  const activeCollectionTab = collectionTabs.find((tab) => tab.uid === state.tabs.activeTabUid);
  const rollbackTabs = {
    tabs: collectionTabs.map((tab) => serializeTab(tab, collection)),
    activeTab: serializeActiveTab(activeCollectionTab, collection)
  };
  const isOperationCurrent = () => operationGeneration === collectionMigrationOperationGeneration;
  const isWorkspaceCurrent = () => {
    const latestWorkspaces = getState().workspaces;
    const latestActiveWorkspace = latestWorkspaces.workspaces.find(
      (workspace) => workspace.uid === latestWorkspaces.activeWorkspaceUid
    );
    return getWorkspaceSwitchGeneration() === workspaceGeneration
      && (latestActiveWorkspace?.uid || latestWorkspaces.activeWorkspaceUid || null) === workspaceUid
      && (latestActiveWorkspace?.pathname || null) === workspacePathname;
  };
  const isCurrent = () => isOperationCurrent() && isWorkspaceCurrent();

  // The collection re-opens through the normal main:collection-opened flow, but that event
  // arrives before this thunk regains control and openCollectionEvent awaits nested IPC —
  // so poll for the collection to land in the store, then mount it (nothing else mounts a
  // freshly opened collection outside boot hydration and sidebar clicks).
  const remountReopenedCollection = async () => {
    if (!isCurrent()) return null;
    const reopenedCollection = await waitForCollectionInStore(getState, collectionUid, { isCurrent });
    if (!reopenedCollection || !isCurrent()) return null;
    await dispatch(mountCollection({
      collectionUid,
      collectionPathname: reopenedCollection.pathname,
      brunoConfig: reopenedCollection.brunoConfig,
      skipTabRestore: true,
      workspacePathname
    }));
    if (!isCurrent()) return null;
    return findCollectionByUid(getState().collections.collections, collectionUid);
  };

  dispatch(migrationStarted());
  let hydrationStarted = false;

  try {
    // Persist the populated workspace-scoped entry before closing anything. Main remaps this
    // snapshot on success and restores it on rollback, so an empty intermediate state can
    // never become the only durable copy of the user's tabs.
    await flushSnapshotNow(getState);
    if (!isCurrent()) return;

    const tabUids = getState().tabs.tabs
      .filter((tab) => tab.collectionUid === collectionUid)
      .map((tab) => tab.uid);
    try {
      await dispatch(closeTabs({ tabUids, recordRecentlyClosed: false, force: true }));
    } finally {
      // Begin revision tracking after the forced close so its tombstones do not suppress
      // rollback, while later user opens/closes and focus changes still win.
      dispatch(startTabHydration({ collectionUid, token: hydrationToken }));
      hydrationStarted = true;
    }
    if (!isCurrent()) return;

    // Drop the collection from the store only — not from the workspace file — so it
    // disappears from the ui during migration and comes back on reopen.
    dispatch(_removeCollection({ collectionUid }));
    // Closing tabs scheduled a debounced save. Flush after removal to clear that timer;
    // snapshot serialization now falls back to the populated entry persisted above.
    await flushSnapshotNow(getState);
    if (!isCurrent()) return;

    await ipcRenderer.invoke('renderer:migrate-collection-to-yml', collectionPathname, collectionUid);
    if (!isCurrent()) return;

    const remountedCollection = await remountReopenedCollection();
    if (!remountedCollection || !isCurrent()) return;
    // Freshly created collections start collapsed; expand it back like before migration
    const migratedCollection = findCollectionByUid(getState().collections.collections, collectionUid);
    if (migratedCollection?.collapsed) {
      dispatch(toggleCollection(collectionUid));
    }
    dispatch(updateSettingsSelectedTab({ collectionUid, tab: 'overview' }));
    dispatch(addTab({
      uid: collectionUid,
      collectionUid,
      type: 'collection-settings'
    }));
    toast.success('Collection migrated to YML format successfully');
  } catch (err) {
    if (isCurrent()) {
      const wasCancelled = getState().collectionMigration.status === 'cancelling'
        || /migration cancelled/i.test(err?.message || '');
      if (wasCancelled) {
        toast('Migration cancelled');
      } else {
        toast.error(`Migration failed: ${err?.message || 'Unknown error'}`);
      }

      // Main restored the disk and re-opened the original collection. Remount before
      // restoring the captured tabs so pathname-based identities resolve against the
      // rolled-back tree. The hydration token preserves later user closes/focus changes.
      try {
        const remountedCollection = await remountReopenedCollection();
        if (remountedCollection && hydrationStarted && isCurrent()) {
          dispatch(restoreTabs({
            collection: remountedCollection,
            tabs: rollbackTabs.tabs,
            activeTab: rollbackTabs.activeTab,
            hydrationToken
          }));
        }
      } catch (reopenError) {
        if (isCurrent()) {
          toast.error('Collection could not be reopened automatically. Please reopen it manually.');
        }
      }
    }
    throw err;
  } finally {
    if (hydrationStarted) {
      dispatch(cancelTabHydration({ collectionUid, token: hydrationToken }));
    }
    if (isOperationCurrent()) {
      dispatch(migrationEnded());
    }
  }
};

export const cancelMigrateCollectionToYml = (collectionUid) => (dispatch) => {
  const { ipcRenderer } = window;
  dispatch(migrationCancelRequested());
  return ipcRenderer.invoke('renderer:cancel-migrate-collection-to-yml', collectionUid);
};
