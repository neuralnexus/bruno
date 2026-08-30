/**
 * we maintain a cache of request uids to ensure that we
 * preserve the same uid for a request even when the request
 * moves to a different location
 *
 * In the past, we used to generate unique ids based on the
 * pathname of the request, but we faced problems when implementing
 * functionality where the user can move the request to a different
 * location. In that case, the uid would change, and we would
 * lose the request's draft state if the user has made some changes
 */

const path = require('node:path');
const requestUids = new Map();
const exampleUids = new Map();
const { uuid } = require('../utils/common');

const getRequestUid = (pathname) => {
  let uid = requestUids.get(pathname);

  if (!uid) {
    uid = uuid();
    requestUids.set(pathname, uid);
  }

  return uid;
};

const moveRequestUid = (oldPathname, newPathname) => {
  const uid = requestUids.get(oldPathname);

  if (uid) {
    requestUids.delete(oldPathname);
    requestUids.set(newPathname, uid);
  }
};

const normalizeForComparison = (pathname) => {
  const normalized = path.normalize(pathname);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
};

const isSameOrDescendantPath = (candidate, root) => {
  const normalizedCandidate = normalizeForComparison(candidate);
  const normalizedRoot = normalizeForComparison(root);
  return normalizedCandidate === normalizedRoot || normalizedCandidate.startsWith(normalizedRoot + path.sep);
};

const getExampleOwner = (exampleKey, requestPaths) => {
  const normalizedExampleKey = normalizeForComparison(exampleKey);
  return requestPaths.find((requestPath) => {
    const normalizedRequestPath = normalizeForComparison(requestPath);
    const prefix = `${normalizedRequestPath}-`;
    return normalizedExampleKey.startsWith(prefix) && /^\d+$/.test(normalizedExampleKey.slice(prefix.length));
  });
};

const moveRequestUidsUnderPath = (oldPathname, newPathname) => {
  const oldRoot = path.normalize(oldPathname);
  const newRoot = path.normalize(newPathname);
  const movedPaths = [];

  for (const [key, uid] of Array.from(requestUids.entries())) {
    const normalizedKey = path.normalize(key);
    if (isSameOrDescendantPath(normalizedKey, oldRoot)) {
      const newKey = path.join(newRoot, path.relative(oldRoot, normalizedKey));
      movedPaths.push({ oldKey: key, newKey });
      requestUids.delete(key);
      requestUids.set(newKey, uid);
    }
  }

  for (const [key, uid] of Array.from(exampleUids.entries())) {
    const owner = getExampleOwner(key, movedPaths.map(({ oldKey }) => oldKey));
    if (!owner) continue;
    const movedOwner = movedPaths.find(({ oldKey }) => oldKey === owner);
    exampleUids.delete(key);
    exampleUids.set(movedOwner.newKey + path.normalize(key).slice(path.normalize(owner).length), uid);
  }
};

const deleteRequestUidsUnderPath = (pathname, { caseSensitive = false } = {}) => {
  const root = path.normalize(pathname);
  const deletedRequestPaths = [];

  for (const key of requestUids.keys()) {
    const normalizedKey = path.normalize(key);
    const isMatch = caseSensitive
      ? normalizedKey === root || normalizedKey.startsWith(root + path.sep)
      : isSameOrDescendantPath(normalizedKey, root);
    if (isMatch) {
      deletedRequestPaths.push(key);
      requestUids.delete(key);
    }
  }

  for (const key of exampleUids.keys()) {
    if (getExampleOwner(key, deletedRequestPaths)) {
      exampleUids.delete(key);
    }
  }
};

/**
 * Purges every cached uid (request + example) that lives under a collection's
 * root path. Called on collection removal so a later re add at the same path
 * (same deterministic collectionUid) starts from a clean slate instead of
 * inheriting uids tied to files that may no longer exist or mean something else.
 */
const clearRequestUidsForCollection = (collectionPath) => {
  const root = path.resolve(collectionPath);
  const comparisonRoot = normalizeForComparison(root);
  const prefix = comparisonRoot.endsWith(path.sep) ? comparisonRoot : comparisonRoot + path.sep;

  for (const key of requestUids.keys()) {
    const comparisonKey = normalizeForComparison(key);
    if (comparisonKey === comparisonRoot || comparisonKey.startsWith(prefix)) {
      requestUids.delete(key);
    }
  }

  for (const key of exampleUids.keys()) {
    const comparisonKey = normalizeForComparison(key);
    if (comparisonKey === comparisonRoot || comparisonKey.startsWith(prefix)) {
      exampleUids.delete(key);
    }
  }
};

const getExampleUid = (pathname, index) => {
  let uid = exampleUids.get(`${pathname}-${index}`);

  if (!uid) {
    uid = uuid();
    exampleUids.set(`${pathname}-${index}`, uid);
  }

  return uid;
};

/**
 * Syncs the example UID cache with the current state of examples being saved.
 * This ensures the cache stays consistent when examples are added, deleted, or reordered.
 *
 * @param {string} pathname - The file path of the request
 * @param {Array} examples - The examples array being saved (each with a uid property)
 */
const syncExampleUidsCache = (pathname, examples = []) => {
  // Clear all existing cache entries for this pathname
  for (const key of exampleUids.keys()) {
    if (key.startsWith(`${pathname}-`)) {
      exampleUids.delete(key);
    }
  }

  // Rebuild cache with current example UIDs at their new indices
  examples.forEach((example, index) => {
    if (example.uid) {
      exampleUids.set(`${pathname}-${index}`, example.uid);
    }
  });
};

module.exports = {
  getRequestUid,
  moveRequestUid,
  moveRequestUidsUnderPath,
  deleteRequestUidsUnderPath,
  getExampleUid,
  syncExampleUidsCache,
  clearRequestUidsForCollection
};
