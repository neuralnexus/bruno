import filter from 'lodash/filter';
import each from 'lodash/each';
import {
  findEnvironmentInCollection,
  flattenItems,
  hasRequestChanges,
  isItemARequest
} from 'utils/collections';

export const isRequestOrAppItem = (item) => isItemARequest(item) || item?.type === 'app';

export const collectCollectionDrafts = (collection) => {
  if (!collection) return [];

  const drafts = [];
  if (collection.draft) {
    drafts.push({
      type: 'collection',
      name: collection.name,
      collectionUid: collection.uid
    });
  }

  if (collection.environmentsDraft) {
    const { environmentUid, variables } = collection.environmentsDraft;
    const environment = findEnvironmentInCollection(collection, environmentUid);
    if (environment && variables) {
      drafts.push({
        type: 'collection-environment',
        name: environment.name,
        environmentUid,
        variables,
        collectionUid: collection.uid
      });
    }
  }

  const items = flattenItems(collection.items);
  each(filter(items, (item) => item.type === 'folder' && item.draft), (folder) => {
    drafts.push({
      type: 'folder',
      name: folder.name,
      folderUid: folder.uid,
      collectionUid: collection.uid
    });
  });

  // Every transient request must be saved or discarded before migration, even
  // when it has not been edited after creation.
  each(filter(items, (item) => (
    isRequestOrAppItem(item) && (item.isTransient || hasRequestChanges(item))
  )), (item) => {
    drafts.push({ ...item, collectionUid: collection.uid });
  });

  return drafts;
};
