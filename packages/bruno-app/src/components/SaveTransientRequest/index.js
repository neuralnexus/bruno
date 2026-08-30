import React, { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import { useSelector, useDispatch, useStore } from 'react-redux';
import Modal from 'components/Modal';
import SearchInput from 'components/SearchInput';
import Button from 'ui/Button';
import { IconFolder, IconChevronRight, IconCheck, IconX, IconEye, IconEyeOff, IconEdit, IconArrowBackUp } from '@tabler/icons';
import PathDisplay from 'components/PathDisplay/index';
import Help from 'components/Help';
import filter from 'lodash/filter';
import toast from 'react-hot-toast';
import StyledWrapper from './StyledWrapper';
import CollectionListItem from './CollectionListItem';
import FolderBreadcrumbs from './FolderBreadcrumbs';
import useCollectionFolderTree from 'hooks/useCollectionFolderTree';
import { removeSaveTransientRequestModal } from 'providers/ReduxStore/slices/collections';
import { insertTaskIntoQueue } from 'providers/ReduxStore/slices/app';
import { OPEN_REQUEST_TASK_ACK_TIMEOUT } from 'providers/ReduxStore/middlewares/tasks/middleware';
import {
  areFileSystemPathsEqual,
  areOptionalFileSystemPathsEqual,
  armOpenRequestTaskTimeout,
  cancelTask,
  createTaskLifecycle,
  getCollectionTaskScope,
  isTaskLifecyclePending
} from 'providers/ReduxStore/middlewares/tasks/utils';
import { newFolder, closeTabs, mountCollection, openMultipleCollections, createCollection, browseDirectory, isFileModePreparationPending } from 'providers/ReduxStore/slices/collections/actions';
import { sanitizeName, validateName, validateNameError } from 'utils/common/regex';
import { resolveRequestFilename } from 'utils/common/platform';
import path, { normalizePath } from 'utils/common/path';
import {
  transformRequestToSaveToFilesystem,
  findCollectionByUid,
  findItemInCollection,
  findItemInCollectionByPathname,
  areItemsLoading,
  isItemAFolder,
  isItemARequest,
  hasRequestFileModeRawProvenance,
  needsRequestFileModeMaterialization
} from 'utils/collections';
import { DEFAULT_COLLECTION_FORMAT } from 'utils/common/constants';
import { itemSchema } from '@usebruno/schema';
import { uuid } from 'utils/common';
import get from 'lodash/get';

const pendingTransientSaves = new Set();
const COLLECTION_OPEN_TIMEOUT = 10000;
const RAW_FIDELITY_ERROR = 'File Mode content cannot be saved because structured changes would be lost. Reopen File Mode and try again.';

const findCollectionByPath = (collections, pathname) => collections.find(
  (candidate) => normalizePath(candidate.pathname) === normalizePath(pathname)
);

const getActiveWorkspace = (state) => state.workspaces.workspaces.find(
  (workspace) => workspace.uid === state.workspaces.activeWorkspaceUid
);

const waitForCollectionInStore = (store, collectionPathname, workspaceUid) => new Promise((resolve, reject) => {
  let settled = false;
  const cleanup = { timeout: null, unsubscribe: () => {} };

  const finish = (callback, value) => {
    if (settled) return;
    settled = true;
    clearTimeout(cleanup.timeout);
    cleanup.unsubscribe();
    callback(value);
  };

  const check = () => {
    const state = store.getState();
    if (state.workspaces.activeWorkspaceUid !== workspaceUid) {
      finish(reject, new Error('The active workspace changed while opening the collection'));
      return;
    }

    const reduxCollection = findCollectionByPath(state.collections.collections, collectionPathname);
    if (reduxCollection) {
      finish(resolve, reduxCollection);
    }
  };

  cleanup.unsubscribe = store.subscribe(check);
  cleanup.timeout = setTimeout(
    () => finish(reject, new Error('The collection did not open in time')),
    COLLECTION_OPEN_TIMEOUT
  );
  check();
});

const SaveTransientRequest = ({ item: itemProp, collection: collectionProp, isOpen = false, onClose, closeAfterSave = false }) => {
  const dispatch = useDispatch();
  const store = useStore();

  const latestCollection = useSelector((state) =>
    collectionProp ? findCollectionByUid(state.collections.collections, collectionProp.uid) : null
  );
  const latestItem = latestCollection && itemProp ? findItemInCollection(latestCollection, itemProp.uid) : itemProp;

  const item = itemProp;
  const collection = collectionProp;

  const { workspaces, activeWorkspaceUid } = useSelector((state) => state.workspaces);
  const activeWorkspace = workspaces.find((w) => w.uid === activeWorkspaceUid);
  const allCollections = useSelector((state) => state.collections.collections);
  const isScratchCollection = activeWorkspace?.scratchCollectionUid === collection?.uid;
  const preferences = useSelector((state) => state.app.preferences);
  const isDefaultWorkspace = activeWorkspace?.type === 'default';
  const defaultCollectionLocation = isDefaultWorkspace
    ? get(preferences, 'general.defaultLocation', '')
    : (activeWorkspace?.pathname ? path.join(activeWorkspace.pathname, 'collections') : '');

  const availableCollections = useMemo(() => {
    if (!isScratchCollection || !activeWorkspace) return [];

    return (activeWorkspace.collections || []).map((wc) => {
      const fullCollection = allCollections.find((c) => normalizePath(c.pathname) === normalizePath(wc.path));
      // Use stable deterministic UID based on path to avoid duplicate Redux entries
      const stableUid = wc.path ? `pending-${wc.path.replace(/[^a-zA-Z0-9]/g, '-')}` : uuid();
      return fullCollection || { ...wc, uid: stableUid, mountStatus: 'unmounted' };
    }).filter((c) => !workspaces.some((w) => w.scratchCollectionUid === c.uid));
  }, [isScratchCollection, activeWorkspace, allCollections, workspaces]);

  const handleClose = () => {
    if (onClose) {
      onClose();
      return;
    }
    dispatch(removeSaveTransientRequestModal({ itemUid: item.uid }));
  };
  const [requestName, setRequestName] = useState(item?.name || '');
  const [searchText, setSearchText] = useState('');
  const [showNewFolderInput, setShowNewFolderInput] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [newFolderDirectoryName, setNewFolderDirectoryName] = useState('');
  const [showFilesystemName, setShowFilesystemName] = useState(false);
  const [isEditingFolderFilename, setIsEditingFolderFilename] = useState(false);
  const [pendingFolderNavigation, setPendingFolderNavigation] = useState(null);
  const [isSaving, setIsSaving] = useState(false);
  const isSavingRef = useRef(false);
  const collectionSelectionRef = useRef(0);

  // State for new collection creation
  const [newCollection, setNewCollection] = useState({ show: false, name: '', location: '', format: DEFAULT_COLLECTION_FORMAT });

  const [selectedTargetCollectionPath, setSelectedTargetCollectionPath] = useState(null);
  const [pendingTargetCollectionPath, setPendingTargetCollectionPath] = useState(null);
  const [isSelectingCollection, setIsSelectingCollection] = useState(isScratchCollection);
  const folderTreeCollectionUid = selectedTargetCollectionPath
    ? availableCollections.find((c) => normalizePath(c.path || c.pathname) === normalizePath(selectedTargetCollectionPath))?.uid
    : collection?.uid;

  const selectedTargetCollection = selectedTargetCollectionPath
    ? availableCollections.find((c) => normalizePath(c.path || c.pathname) === normalizePath(selectedTargetCollectionPath))
    : null;

  useEffect(() => {
    const isMounted = selectedTargetCollection?.mountStatus === 'mounted';
    const isFullyLoaded = isMounted && !areItemsLoading(selectedTargetCollection);
    if (selectedTargetCollectionPath && isFullyLoaded) {
      setIsSelectingCollection(false);
    }
  }, [selectedTargetCollectionPath, selectedTargetCollection]);

  const {
    currentFolders,
    breadcrumbs,
    selectedFolderUid,
    navigateIntoFolder,
    navigateToRoot,
    navigateToBreadcrumb,
    getCurrentParentFolder,
    getCurrentSelectedFolder,
    reset,
    isAtRoot
  } = useCollectionFolderTree(folderTreeCollectionUid);

  const resetForm = useCallback(() => {
    setRequestName(item?.name || '');
    setSearchText('');
    reset();
    setShowNewFolderInput(false);
    setNewFolderName('');
    setNewFolderDirectoryName('');
    setShowFilesystemName(false);
    setIsEditingFolderFilename(false);
    setPendingFolderNavigation(null);
    collectionSelectionRef.current += 1;
    setSelectedTargetCollectionPath(null);
    setPendingTargetCollectionPath(null);
    setIsSelectingCollection(isScratchCollection);
    // Reset new collection state
    setNewCollection({ show: false, name: '', location: '', format: DEFAULT_COLLECTION_FORMAT });
  }, [item?.name, isScratchCollection, reset]);

  useEffect(() => {
    if (isOpen && item) {
      resetForm();
    }
  }, [isOpen, item, resetForm]);

  useEffect(() => {
    if (pendingFolderNavigation) {
      const newFolder = currentFolders.find((f) => f.filename === pendingFolderNavigation);
      if (newFolder) {
        navigateIntoFolder(newFolder.uid);
        setPendingFolderNavigation(null);
      }
    }
  }, [currentFolders, pendingFolderNavigation, navigateIntoFolder]);

  const filteredFolders = useMemo(() => {
    if (!searchText.trim()) {
      return currentFolders;
    }
    const searchLower = searchText.toLowerCase();
    return filter(currentFolders, (folder) => folder.name.toLowerCase().includes(searchLower));
  }, [currentFolders, searchText]);

  const handleCancel = () => {
    if (isSavingRef.current) return false;
    resetForm();
    handleClose();
    return true;
  };

  const handleSelectCollection = useCallback(async (selectedCollection) => {
    const collectionPath = selectedCollection.path || selectedCollection.pathname;
    const selectionWorkspace = getActiveWorkspace(store.getState());
    if (!collectionPath || !selectionWorkspace) return;

    const selectionId = collectionSelectionRef.current + 1;
    collectionSelectionRef.current = selectionId;
    setPendingTargetCollectionPath(collectionPath);
    setSelectedTargetCollectionPath(null);
    reset();

    try {
      let reduxCollection = findCollectionByPath(store.getState().collections.collections, collectionPath);
      if (!reduxCollection) {
        const openResult = await dispatch(openMultipleCollections([collectionPath], {
          workspacePath: selectionWorkspace.pathname,
          silent: true
        }));
        const wasOpened = openResult?.opened?.some(
          (openedPathname) => normalizePath(openedPathname) === normalizePath(collectionPath)
        );
        if (!wasOpened) {
          throw new Error('The collection could not be opened');
        }
        reduxCollection = await waitForCollectionInStore(store, collectionPath, selectionWorkspace.uid);
      }

      if (collectionSelectionRef.current !== selectionId) return;
      if (store.getState().workspaces.activeWorkspaceUid !== selectionWorkspace.uid) {
        throw new Error('The active workspace changed while opening the collection');
      }

      await dispatch(mountCollection({
        collectionUid: reduxCollection.uid,
        collectionPathname: reduxCollection.pathname,
        brunoConfig: reduxCollection.brunoConfig,
        workspacePathname: selectionWorkspace.pathname || null
      }));

      if (collectionSelectionRef.current !== selectionId) return;
      const state = store.getState();
      const mountedCollection = findCollectionByPath(state.collections.collections, collectionPath);
      if (state.workspaces.activeWorkspaceUid !== selectionWorkspace.uid
        || !mountedCollection
        || mountedCollection.mountStatus !== 'mounted') {
        throw new Error('The collection was not mounted in the active workspace');
      }

      setSelectedTargetCollectionPath(mountedCollection.pathname);
      if (!areItemsLoading(mountedCollection)) {
        setIsSelectingCollection(false);
      }
    } catch (error) {
      if (collectionSelectionRef.current === selectionId) {
        setSelectedTargetCollectionPath(null);
        toast.error(error?.message || 'Failed to open collection');
      }
    } finally {
      if (collectionSelectionRef.current === selectionId) {
        setPendingTargetCollectionPath(null);
      }
    }
  }, [dispatch, reset, store]);

  const handleConfirm = async () => {
    const saveKey = item && collection ? `${collection.uid}:${item.uid}` : null;
    if (isSavingRef.current || !saveKey || pendingTransientSaves.has(saveKey) || !latestItem) {
      return;
    }

    let targetCollection;
    let saveWorkspace;
    let openTaskUid;
    let openTaskLifecycle;
    let saveCompleted = false;
    isSavingRef.current = true;
    pendingTransientSaves.add(saveKey);
    setIsSaving(true);

    try {
      const initialState = store.getState();
      saveWorkspace = getActiveWorkspace(initialState);
      const targetReference = selectedTargetCollection || latestCollection || collection;
      targetCollection = findCollectionByUid(initialState.collections.collections, targetReference?.uid)
        || findCollectionByPath(initialState.collections.collections, targetReference?.pathname);
      if (!saveWorkspace || !targetCollection || targetCollection.mountStatus !== 'mounted') {
        throw new Error('The target collection is not mounted in the active workspace');
      }

      if (isFileModePreparationPending(collection.uid)
        || (latestCollection?.fileMode && needsRequestFileModeMaterialization(latestItem))) {
        toast.error('Wait for File Mode to finish preparing before saving');
        return;
      }

      const { ipcRenderer } = window;

      const selectedFolder = getCurrentSelectedFolder();
      const targetDirname = selectedFolder ? selectedFolder.pathname : targetCollection.pathname;

      const trimmedName = requestName.trim();
      if (!trimmedName || trimmedName.length === 0) {
        toast.error('Request name is required');
        return;
      }

      if (!validateName(trimmedName)) {
        toast.error(validateNameError(trimmedName));
        return;
      }

      const sanitizedFilename = sanitizeName(trimmedName);
      const hasRawProvenance = hasRequestFileModeRawProvenance(latestItem);
      const rawContent = (latestItem.draft || latestItem).raw;
      const targetItems = selectedFolder?.items || targetCollection.items || [];
      const persistedSequences = filter(
        targetItems,
        (targetItem) => !targetItem.isTransient
          && (isItemAFolder(targetItem) || isItemARequest(targetItem) || targetItem.type === 'app')
      ).map((targetItem) => Number(targetItem.seq) || 0);
      const targetSequence = Math.max(0, ...persistedSequences) + 1;
      const itemToSave = latestItem.draft
        ? {
            ...latestItem,
            draft: {
              ...latestItem.draft,
              name: sanitizedFilename,
              seq: targetSequence
            }
          }
        : { ...latestItem, name: sanitizedFilename, seq: targetSequence };

      let transformedItem;
      try {
        // This also proves authored raw differs only in patchable name/sequence metadata.
        transformedItem = transformRequestToSaveToFilesystem(itemToSave);
      } catch (error) {
        if (hasRawProvenance) {
          toast.error(RAW_FIDELITY_ERROR);
          return;
        }
        throw error;
      }
      await itemSchema.validate(transformedItem);

      const targetFormat = targetCollection.format || DEFAULT_COLLECTION_FORMAT;
      const sourceFormat = collection.format || DEFAULT_COLLECTION_FORMAT;
      if (hasRawProvenance && sourceFormat !== targetFormat) {
        toast.error('File Mode content must be saved to a collection with the same format');
        return;
      }
      const targetFilename = resolveRequestFilename(sanitizedFilename, targetFormat);
      const targetPathname = path.join(targetDirname, targetFilename);
      if (findItemInCollectionByPathname(targetCollection, targetPathname)) {
        toast.error('A request with this filename already exists in the selected folder');
        return;
      }
      const validatedTarget = await ipcRenderer.invoke('renderer:validate-transient-save-target', {
        targetDirname,
        targetFilename,
        workspacePath: saveWorkspace.pathname || null,
        workspaceUid: saveWorkspace.uid
      });
      if (typeof validatedTarget?.saveToken !== 'string'
        || typeof validatedTarget?.targetPathname !== 'string'
        || !areFileSystemPathsEqual(validatedTarget.targetPathname, targetPathname)) {
        throw new Error('Save target changed during validation');
      }

      const preflightState = store.getState();
      const preflightWorkspace = getActiveWorkspace(preflightState);
      const authorizedTargetCollection = findCollectionByUid(preflightState.collections.collections, targetCollection.uid);
      if (!preflightWorkspace
        || preflightWorkspace.uid !== saveWorkspace.uid
        || !areOptionalFileSystemPathsEqual(preflightWorkspace.pathname, saveWorkspace.pathname)
        || !authorizedTargetCollection
        || !areFileSystemPathsEqual(authorizedTargetCollection.pathname, targetCollection.pathname)
        || authorizedTargetCollection.mountStatus !== 'mounted') {
        throw new Error('The save target changed during validation');
      }
      targetCollection = authorizedTargetCollection;

      if (!closeAfterSave) {
        openTaskUid = uuid();
        const taskScope = getCollectionTaskScope(preflightState, targetCollection);
        openTaskLifecycle = createTaskLifecycle(openTaskUid);
        dispatch(
          insertTaskIntoQueue({
            uid: openTaskUid,
            taskLifecycleId: openTaskLifecycle.lifecycleId,
            type: 'OPEN_REQUEST',
            collectionUid: targetCollection.uid,
            ...taskScope,
            itemPathname: targetPathname,
            preview: false
          })
        );
      }

      await ipcRenderer.invoke('renderer:save-transient-request', {
        saveToken: validatedTarget.saveToken,
        sourcePathname: item.pathname,
        targetDirname,
        targetFilename,
        request: transformedItem,
        sourceFormat,
        workspacePath: saveWorkspace.pathname || null,
        workspaceUid: saveWorkspace.uid,
        ...(hasRawProvenance ? { rawContent } : {})
      });
      saveCompleted = true;
      if (openTaskLifecycle && isTaskLifecyclePending(openTaskLifecycle)) {
        dispatch(armOpenRequestTaskTimeout({
          taskUid: openTaskUid,
          lifecycleId: openTaskLifecycle.lifecycleId,
          acknowledgementTimeoutMs: OPEN_REQUEST_TASK_ACK_TIMEOUT
        }));
      }

      await dispatch(closeTabs({ tabUids: [item.uid] }));

      toast.success('Request saved successfully');
      handleClose();
    } catch (error) {
      if (openTaskLifecycle && !saveCompleted && isTaskLifecyclePending(openTaskLifecycle)) {
        dispatch(cancelTask({
          taskUid: openTaskUid,
          lifecycleId: openTaskLifecycle.lifecycleId,
          reason: 'transient save failed'
        }));
      }
      toast.error('Failed to save request');
      console.error('Failed to save transient request', error);
    } finally {
      isSavingRef.current = false;
      pendingTransientSaves.delete(saveKey);
      setIsSaving(false);
    }
  };

  const handleShowNewFolder = () => {
    setShowNewFolderInput(true);
    setNewFolderName('');
    setNewFolderDirectoryName('');
    setShowFilesystemName(false);
    setIsEditingFolderFilename(false);
  };

  const handleCancelNewFolder = () => {
    setShowNewFolderInput(false);
    setNewFolderName('');
    setNewFolderDirectoryName('');
    setShowFilesystemName(false);
    setIsEditingFolderFilename(false);
  };

  const handleNewFolderNameChange = (value) => {
    setNewFolderName(value);
    if (!isEditingFolderFilename) {
      setNewFolderDirectoryName(sanitizeName(value));
    }
  };

  const handleCreateNewFolder = async () => {
    const trimmedFolderName = newFolderName.trim();

    if (!trimmedFolderName) {
      toast.error('Folder name is required');
      return;
    }

    if (!validateName(trimmedFolderName)) {
      toast.error(validateNameError(trimmedFolderName));
      return;
    }

    const directoryName = newFolderDirectoryName.trim() || sanitizeName(trimmedFolderName);
    const parentFolder = getCurrentParentFolder();
    const targetCollectionUid = selectedTargetCollection?.uid || collection?.uid;

    try {
      await dispatch(newFolder(trimmedFolderName, directoryName, targetCollectionUid, parentFolder?.uid));
      toast.success('New folder created!');

      setPendingFolderNavigation(directoryName);
      handleCancelNewFolder();
    } catch (err) {
      const errorMessage = err?.message || 'An error occurred while adding the folder';
      toast.error(errorMessage);
    }
  };

  // New Collection handlers
  const handleShowNewCollection = () => {
    setNewCollection({ show: true, name: '', location: defaultCollectionLocation, format: DEFAULT_COLLECTION_FORMAT });
  };

  const handleCancelNewCollection = () => {
    setNewCollection({ show: false, name: '', location: '', format: DEFAULT_COLLECTION_FORMAT });
  };

  const handleBrowseCollectionLocation = () => {
    dispatch(browseDirectory())
      .then((dirPath) => {
        if (typeof dirPath === 'string') {
          setNewCollection((prev) => ({ ...prev, location: dirPath }));
        }
      })
      .catch(() => {});
  };

  const handleCreateNewCollection = async () => {
    const trimmedName = newCollection.name.trim();
    if (!trimmedName) {
      toast.error('Collection name is required');
      return;
    }
    if (!validateName(trimmedName)) {
      toast.error(validateNameError(trimmedName));
      return;
    }
    if (!newCollection.location) {
      toast.error('Location is required');
      return;
    }
    try {
      await dispatch(createCollection(trimmedName, sanitizeName(trimmedName), newCollection.location, { format: newCollection.format, source: 'save-transient-request', entryPoint: 'save-transient-request' }));
      toast.success('Collection created!');
      handleCancelNewCollection();
    } catch (err) {
      toast.error(err?.message || 'An error occurred while creating the collection');
    }
  };

  const handleFolderClick = (folderUid) => {
    navigateIntoFolder(folderUid);
    setSearchText('');
  };

  const handleBreadcrumbNavigate = useCallback((index) => {
    navigateToBreadcrumb(index);
    setSearchText('');
  }, [navigateToBreadcrumb]);

  if (!isOpen) {
    return null;
  }

  const showNewFolderFooterButton = !showNewFolderInput && !isSelectingCollection && (filteredFolders.length > 0 && !searchText.trim());

  return (
    <StyledWrapper>
      <Modal
        size="sm"
        title={isSelectingCollection ? 'Select Collection' : 'Save Request'}
        handleCancel={handleCancel}
        canClose={() => !isSavingRef.current}
        handleConfirm={handleConfirm}
        confirmText="Save"
        cancelText="Cancel"
        hideFooter={true}
        hideClose={isSaving}
        disableEscapeKey={isSaving}
        disableCloseOnOutsideClick={isSaving}
        dataTestId="save-transient-request-modal"
      >
        <div className="save-request-form">
          <div className="form-section">
            <label htmlFor="request-name" className="form-label">
              Request name
            </label>
            <input
              id="request-name"
              data-testid="save-transient-request-name"
              type="text"
              className="form-input textbox"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck="false"
              value={requestName}
              onChange={(e) => setRequestName(e.target.value)}
              autoFocus={!isSelectingCollection}
              onFocus={(e) => e.target.select()}
            />
          </div>

          <div className="collections-section">
            <div className="collections-label">
              {isSelectingCollection ? 'Select a collection to save to' : 'Save to Collections'}
            </div>

            {isScratchCollection && (
              <div className="collection-name">
                <span
                  className={isSelectingCollection ? '' : 'collection-name-breadcrumb'}
                  onClick={!isSelectingCollection ? () => {
                    setIsSelectingCollection(true);
                    setSelectedTargetCollectionPath(null);
                    reset();
                  } : undefined}
                >
                  Collections
                </span>
                {!isSelectingCollection && (
                  <>
                    <IconChevronRight size={16} strokeWidth={1.5} className="collection-name-chevron" />
                    <FolderBreadcrumbs
                      collectionName={(selectedTargetCollection || collection).name}
                      breadcrumbs={breadcrumbs}
                      isAtRoot={isAtRoot}
                      onNavigateToRoot={navigateToRoot}
                      onNavigateToBreadcrumb={handleBreadcrumbNavigate}
                    />
                  </>
                )}
              </div>
            )}

            {isSelectingCollection ? (
              <div className="collection-list">
                {availableCollections.length > 0 || newCollection.show ? (
                  <ul className="collection-list-items">
                    {availableCollections.map((coll) => {
                      const collPath = coll.path || coll.pathname;
                      return (
                        <CollectionListItem
                          key={collPath}
                          collectionUid={coll.uid}
                          collectionPath={collPath}
                          collectionName={coll.name}
                          isSelected={normalizePath(selectedTargetCollectionPath || pendingTargetCollectionPath || '') === normalizePath(collPath)}
                          onSelect={() => handleSelectCollection(coll)}
                        />
                      );
                    })}
                    {newCollection.show && (
                      <li className="new-collection-item">
                        <div className="new-collection-field">
                          <label className="new-collection-label">
                            Collection name
                          </label>
                          <input
                            ref={(node) => node?.focus()}
                            type="text"
                            className="new-collection-input"
                            placeholder="Enter collection name"
                            value={newCollection.name}
                            onChange={(e) => setNewCollection((prev) => ({ ...prev, name: e.target.value }))}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                e.stopPropagation();
                                handleCreateNewCollection();
                              } else if (e.key === 'Escape') {
                                e.stopPropagation();
                                handleCancelNewCollection();
                              }
                            }}
                          />
                        </div>

                        <div className="new-collection-field">
                          <label className="new-collection-label flex items-center">
                            Location
                            <Help width={250} placement="top">
                              <p>
                                Bruno stores your collections on your computer's filesystem.
                              </p>
                              <p className="mt-2">
                                Choose the location where you want to store this collection.
                              </p>
                            </Help>
                          </label>
                          <div className="new-collection-location-row">
                            <input
                              type="text"
                              className="new-collection-input cursor-pointer"
                              placeholder="Select location"
                              value={newCollection.location}
                              readOnly
                              onClick={handleBrowseCollectionLocation}
                            />
                            <Button
                              type="button"
                              variant="outline"
                              color="secondary"
                              size="sm"
                              rounded="sm"
                              onClick={handleBrowseCollectionLocation}
                            >
                              Browse
                            </Button>
                          </div>
                        </div>

                        <div className="new-collection-field">
                          <label className="new-collection-label flex items-center">
                            File Format
                            <Help width={300} placement="top">
                              <p>
                                Choose the file format for storing requests in this collection.
                              </p>
                              <p className="mt-2">
                                <strong>OpenCollection (YAML):</strong> Industry-standard YAML format (.yml files)
                              </p>
                              <p className="mt-1">
                                <strong>BRU:</strong> Bruno's native file format (.bru files)
                              </p>
                            </Help>
                          </label>
                          <select
                            className="new-collection-select"
                            value={newCollection.format}
                            onChange={(e) => setNewCollection((prev) => ({ ...prev, format: e.target.value }))}
                          >
                            <option value="yml">OpenCollection (YAML)</option>
                            <option value="bru">BRU Format (.bru)</option>
                          </select>
                        </div>

                        <div className="new-collection-actions-footer">
                          <Button
                            type="button"
                            color="secondary"
                            variant="ghost"
                            size="sm"
                            onClick={handleCancelNewCollection}
                          >
                            Cancel
                          </Button>
                          <Button
                            type="button"
                            color="primary"
                            size="sm"
                            onClick={handleCreateNewCollection}
                          >
                            Create
                          </Button>
                        </div>
                      </li>
                    )}
                  </ul>
                ) : (
                  <div className="collection-empty-state">
                    <p>No Collections Yet</p>
                    <p className="collection-empty-state-subtitle">Collections help you organize your requests. Create your first one to save this request.</p>
                    <Button
                      type="button"
                      color="primary"
                      variant="outline"
                      icon={<IconFolder size={16} strokeWidth={1.5} />}
                      onClick={handleShowNewCollection}
                      className="mt-4"
                    >
                      New collection
                    </Button>
                  </div>
                )}
              </div>
            ) : (
              <>
                {!isScratchCollection && (selectedTargetCollection || collection) && (
                  <div className="collection-name">
                    <FolderBreadcrumbs
                      collectionName={(selectedTargetCollection || collection).name}
                      breadcrumbs={breadcrumbs}
                      isAtRoot={isAtRoot}
                      onNavigateToRoot={navigateToRoot}
                      onNavigateToBreadcrumb={handleBreadcrumbNavigate}
                    />
                  </div>
                )}

                <div className="search-container">
                  <SearchInput
                    searchText={searchText}
                    setSearchText={setSearchText}
                    placeholder="Search for folder"
                    autoFocus={false}
                  />
                </div>

                <div className="folder-list">
                  {filteredFolders.length > 0 || showNewFolderInput ? (
                    <ul className="folder-list-items">
                      {filteredFolders.map((folder) => (
                        <li
                          key={folder.uid}
                          className={`folder-item ${selectedFolderUid === folder.uid ? 'selected' : ''}`}
                          onClick={() => handleFolderClick(folder.uid)}
                        >
                          <div className="folder-item-content">
                            <IconFolder size={16} strokeWidth={1.5} />
                            <span className="folder-item-name">{folder.name}</span>
                          </div>
                          <IconChevronRight size={16} strokeWidth={1.5} />
                        </li>
                      ))}
                      {showNewFolderInput && (
                        <li className="new-folder-item">
                          <div className="new-folder-header">
                            <IconFolder size={16} strokeWidth={1.5} />
                            <label className="new-folder-header-label">
                              {showFilesystemName ? 'New Folder name (in bruno)' : 'New Folder name'}
                            </label>
                          </div>
                          <div className="new-folder-input-row">
                            <input
                              ref={(node) => node?.focus()}
                              type="text"
                              className="new-folder-input"
                              placeholder="Untitled new folder"
                              value={newFolderName}
                              onChange={(e) => handleNewFolderNameChange(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  handleCreateNewFolder();
                                } else if (e.key === 'Escape') {
                                  e.stopPropagation();
                                  handleCancelNewFolder();
                                }
                              }}
                            />
                            <div className="new-folder-actions">
                              <button
                                type="button"
                                className="new-folder-action-btn"
                                onClick={handleCancelNewFolder}
                                title="Cancel"
                              >
                                <IconX size={16} strokeWidth={1.5} />
                              </button>
                              <button
                                type="button"
                                className="new-folder-action-btn"
                                onClick={handleCreateNewFolder}
                                title="Create folder"
                              >
                                <IconCheck size={16} strokeWidth={1.5} />
                              </button>
                            </div>
                          </div>

                          {showFilesystemName && (
                            <div className="new-folder-filesystem-wrapper">
                              <div className="flex items-center justify-between">
                                <label className="new-folder-filesystem-label flex items-center font-medium">
                                  Folder Name <small className="font-normal text-muted ml-1">(on filesystem)</small>
                                  <Help width={300} placement="top">
                                    <p>
                                      You can choose to save the folder as a different name on your file system versus what is displayed in the app.
                                    </p>
                                  </Help>
                                </label>
                                {isEditingFolderFilename ? (
                                  <IconArrowBackUp
                                    className="cursor-pointer opacity-50 hover:opacity-80"
                                    size={16}
                                    strokeWidth={1.5}
                                    onClick={() => setIsEditingFolderFilename(false)}
                                  />
                                ) : (
                                  <IconEdit
                                    className="cursor-pointer opacity-50 hover:opacity-80"
                                    size={16}
                                    strokeWidth={1.5}
                                    onClick={() => setIsEditingFolderFilename(true)}
                                  />
                                )}
                              </div>
                              {isEditingFolderFilename ? (
                                <div className="relative flex flex-row gap-1 items-center justify-between">
                                  <input
                                    type="text"
                                    className="block textbox mt-2 w-full"
                                    placeholder="Folder Name"
                                    value={newFolderDirectoryName}
                                    autoComplete="off"
                                    autoCorrect="off"
                                    autoCapitalize="off"
                                    spellCheck="false"
                                    onChange={(e) => setNewFolderDirectoryName(e.target.value)}
                                    onKeyDown={(e) => {
                                      if (e.key === 'Enter') {
                                        e.preventDefault();
                                        e.stopPropagation();
                                        handleCreateNewFolder();
                                      } else if (e.key === 'Escape') {
                                        e.stopPropagation();
                                        handleCancelNewFolder();
                                      }
                                    }}
                                  />
                                </div>
                              ) : (
                                <div className="relative flex flex-row gap-1 items-center justify-between">
                                  <PathDisplay
                                    iconType="folder"
                                    baseName={newFolderDirectoryName}
                                  />
                                </div>
                              )}
                            </div>
                          )}

                          <button
                            type="button"
                            className="new-folder-toggle-filesystem-btn"
                            onClick={() => {
                              setShowFilesystemName(!showFilesystemName);
                              setNewFolderDirectoryName(sanitizeName(newFolderName));
                              setIsEditingFolderFilename(false);
                            }}
                          >
                            {showFilesystemName ? (
                              <>
                                <IconEyeOff size={16} strokeWidth={1.5} />
                                <span>Hide filesystem name</span>
                              </>
                            ) : (
                              <>
                                <IconEye size={16} strokeWidth={1.5} />
                                <span>Show filesystem name</span>
                              </>
                            )}
                          </button>
                        </li>
                      )}
                    </ul>
                  ) : (
                    <div className="folder-empty-state">
                      <div className="flex flex-col items-center">
                        <span>
                          {searchText.trim() ? 'No folders found' : 'No folders available' }
                        </span>
                        <Button
                          type="button"
                          color="primary"
                          variant="ghost"
                          icon={<IconFolder size={16} strokeWidth={1.5} />}
                          onClick={handleShowNewFolder}
                        >
                          New Folder
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </div>

        <div className="custom-modal-footer">
          <div className="footer-left">
            {showNewFolderFooterButton && (
              <Button
                type="button"
                color="primary"
                variant="ghost"
                icon={<IconFolder size={16} strokeWidth={1.5} />}
                onClick={handleShowNewFolder}
              >
                New Folder
              </Button>
            )}
            {isSelectingCollection && !newCollection.show && availableCollections.length > 0 && (
              <Button
                type="button"
                color="primary"
                variant="ghost"
                icon={<IconFolder size={16} strokeWidth={1.5} />}
                onClick={handleShowNewCollection}
              >
                New collection
              </Button>
            )}
          </div>
          <div className="footer-right">
            <Button type="button" color="secondary" variant="ghost" onClick={handleCancel} disabled={isSaving}>
              Cancel
            </Button>
            {!isSelectingCollection && (
              <Button type="button" color="primary" onClick={handleConfirm} disabled={isSaving} data-testid="save-transient-request-submit">
                Save
              </Button>
            )}
          </div>
        </div>
      </Modal>
    </StyledWrapper>
  );
};

export default SaveTransientRequest;
