const _ = require('lodash');
const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const { createHash, randomUUID } = require('node:crypto');
const { isDeepStrictEqual, promisify } = require('node:util');
const archiver = require('archiver');
const crc32 = require('buffer-crc32');
const yauzl = require('yauzl');
const { ipcMain, shell, dialog, app } = require('electron');
const {
  parseRequest,
  stringifyRequest: stringifyRequestRaw,
  parseRequestViaWorker,
  stringifyRequestViaWorker: stringifyRequestViaWorkerRaw,
  parseCollection,
  stringifyCollection,
  parseFolder,
  stringifyFolder,
  stringifyEnvironment,
  parseEnvironment,
  DEFAULT_COLLECTION_FORMAT,
  patchRequestMetadata
} = require('@usebruno/filestore');
const { utils, DEFAULT_HTTP_ITEM_SETTINGS } = require('@usebruno/common');
const { itemSchema } = require('@usebruno/schema');
const brunoConverters = require('@usebruno/converters');
const { postmanToBruno } = brunoConverters;
const { cookiesStore } = require('../store/cookies');
const { parseLargeRequestWithRedaction } = require('../utils/parse');
const { getWsClient } = require('../ipc/network/ws-event-handlers');
const { transformProxyConfig } = require('@usebruno/requests');

const {
  DEFAULT_GITIGNORE,
  writeFile,
  hasBruExtension,
  isDirectory,
  createDirectory,
  sanitizeName,
  hasRequestExtension,
  getCollectionFormat,
  validateName,
  isWindowsReservedDeviceName,
  sizeInMB,
  moveCollectionDirectory,
  generateUniqueName,
  isValidDotEnvFilename,
  isBrunoConfigFile,
  isBruEnvironmentConfig,
  isCollectionRootBruFile,
  scanForBrunoFiles,
  withFileLock
} = require('../utils/filesystem');
const {
  getCollectionConfigFile,
  openCollection,
  recoverCollectionBeforeRead,
  registerScratchCollectionPath,
  unregisterScratchCollectionPath,
  isScratchCollectionPath
} = require('../app/collections');
const { generateCollectionUid, stringifyJson, safeStringifyJSON, safeParseJSON } = require('../utils/common');
const { createTransientDirectory, getTransientDirectoryBase, removeTransientDirectory } = require('../services/transient-storage');
const { isValidNpmPackageName, runNpmInstall } = require('../utils/install-packages');
const { waitForShellEnv } = require('../store/shell-env-state');
const {
  moveRequestUid,
  moveRequestUidsUnderPath,
  deleteRequestUidsUnderPath,
  syncExampleUidsCache
} = require('../cache/requestUids');
const { deleteCookiesForDomain, getDomainsWithCookies, addCookieForDomain, modifyCookieForDomain, parseCookieString, createCookieString, deleteCookie } = require('../utils/cookies');
const EnvironmentSecretsStore = require('../store/env-secrets');
const CollectionSecurityStore = require('../store/collection-security');
const snapshotManager = require('../services/snapshot');
const {
  acquireCollectionOperation,
  assertCollectionSession,
  allowCollectionRemount,
  authorizeCollectionSession,
  beginCollectionMount,
  beginCollectionTeardown,
  completeCollectionMount,
  completeCollectionTeardown,
  failCollectionMount,
  failCollectionTeardown,
  getCollectionSession,
  getVerifiedCollectionPath,
  reassertCollectionOperation,
  releaseCollectionOperation,
  unregisterCollectionSession,
  waitForCollectionOperations
} = require('../services/collection-session-registry');
const interpolateVars = require('./network/interpolate-vars');
const { interpolateString } = require('./network/interpolate-string');
const { getEnvVars, getTreePathFromCollectionToItem, mergeVars, parseBruFileMeta, hydrateRequestWithUuid, transformRequestToSaveToFilesystem } = require('../utils/collection');
const {
  createWorkspaceCapability,
  getCollectionWorkspace,
  getCollectionWorkspaces,
  registerCollectionWorkspace,
  resolveCollectionWorkspaceCapability,
  selectCollectionWorkspace,
  unregisterCollectionWorkspace
} = require('../store/process-env');
const { resolveRequestProcessEnv } = require('./network/workspace-context');
const { setBrunoConfig } = require('../store/bruno-config');
const { getOAuth2TokenUsingAuthorizationCode, getOAuth2TokenUsingClientCredentials, getOAuth2TokenUsingPasswordCredentials, getOAuth2TokenUsingImplicitGrant, refreshOauth2Token } = require('../utils/oauth2');
const { getCertsAndProxyConfig } = require('./network/cert-utils');
const collectionWatcher = require('../app/collection-watcher');
const { transformBrunoConfigBeforeSave, transformBrunoConfigAfterRead } = require('../utils/transformBrunoConfig');
const { REQUEST_TYPES } = require('../utils/constants');
const { cancelOAuth2AuthorizationRequest, isOauth2AuthorizationRequestInProgress } = require('../utils/oauth2-protocol-handler');
const { findUniqueFolderName } = require('../app/collection-import');
const { saveSpecAndUpdateMetadata, cleanupSpecFilesForCollection } = require('./openapi-sync');
const {
  validateWorkspacePath,
  normalizeCollectionEntry,
  addCollectionToWorkspace,
  removeCollectionFromWorkspace,
  getWorkspaceUid,
  normalizeWorkspaceConfig,
  generateYamlContent,
  writeWorkspaceFileAtomic,
  withWorkspaceConfigTransaction
} = require('../utils/workspace-config');
const { withLock, getWorkspaceLockKey } = require('../utils/workspace-lock');
const environmentSecretsStore = new EnvironmentSecretsStore();
const collectionSecurityStore = new CollectionSecurityStore();

// size and file count limits to determine whether the bru files in the collection should be loaded asynchronously or not.
const MAX_COLLECTION_SIZE_IN_MB = 20;
const MAX_SINGLE_FILE_SIZE_IN_COLLECTION_IN_MB = 5;
const MAX_COLLECTION_FILES_COUNT = 2000;
const MAX_TRANSIENT_REQUEST_BYTES = 50 * 1024 * 1024;
const MAX_TRANSIENT_BOOTSTRAP_PAYLOAD_BYTES = 1024 * 1024;
const MAX_TRACKED_TRANSIENT_ITEMS = 1000;
const MAX_TRANSIENT_SAVE_TOKENS = 1000;
const TRANSIENT_SAVE_TOKEN_TTL_MS = 5 * 60 * 1000;
const FILE_READ_CHUNK_BYTES = 64 * 1024;
const MAX_ZIP_ARCHIVE_BYTES = 250 * 1024 * 1024;
const MAX_ZIP_ENTRY_BYTES = 100 * 1024 * 1024;
const MAX_ZIP_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 10000;
const MAX_ZIP_METADATA_BYTES = 16 * 1024 * 1024;
const MAX_ZIP_PATH_BYTES = 4096;
const MAX_ZIP_SEGMENT_BYTES = 255;
const MAX_ZIP_COMPRESSION_RATIO = 1000;
const MAX_ZIP_IMPORT_GRANTS = 1000;
const ZIP_IMPORT_GRANT_TTL_MS = 5 * 60 * 1000;
const MAX_IMPORT_PAYLOAD_BYTES = 50 * 1024 * 1024;
const MAX_IMPORT_COLLECTIONS = 100;
const MAX_IMPORT_ITEMS = 10000;
const MAX_IMPORT_DEPTH = 100;
const MAX_COLLECTION_FILE_BYTES = 100 * 1024 * 1024;
const MAX_COLLECTION_TREE_BYTES = 1024 * 1024 * 1024;
const MAX_COLLECTION_TREE_ENTRIES = 10000;
const MAX_OPEN_COLLECTIONS = 1000;
const MAX_INSTALL_PACKAGES = 100;
const REQUEST_ITEM_TYPES = new Set(['http-request', 'graphql-request', 'grpc-request', 'ws-request']);
const TRANSIENT_ITEM_TYPES = new Set([...REQUEST_ITEM_TYPES, 'app']);
const transientRequestPaths = new Map();
const transientSaveTokens = new Map();
const collectionEventContexts = new Map();
const collectionMountAuthorities = new Map();
const legacyWatcherBackendToken = Object.freeze(Object.create(null));
const closeFileDescriptor = promisify(fs.close);
const fstatFileDescriptor = promisify(fs.fstat);
const openFileDescriptor = promisify(fs.open);
let transientRequestReservations = 0;

const forgetCollectionPrivateContext = (collectionUid) => {
  collectionEventContexts.delete(collectionUid);
  collectionMountAuthorities.delete(collectionUid);
};

// Transient files only wake the collection watcher. Keep request data in Redux so
// renderer-supplied credentials can never be written to the scratch directory.
const createTransientRequestBootstrap = ({ uid, type, name, filename, seq }) => {
  if (type === 'app') {
    return { uid, type, name, filename, seq, tags: [], settings: {}, app: { code: '' } };
  }

  const url = type === 'ws-request'
    ? 'ws://example.invalid'
    : type === 'grpc-request'
      ? 'grpc://example.invalid'
      : 'https://example.invalid';
  const item = {
    uid,
    type,
    name,
    filename,
    seq,
    tags: [],
    examples: [],
    request: {
      url,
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
    item.request.body = { mode: 'grpc', grpc: [{ name: 'message 1', content: '{}' }] };
    item.settings = {};
    return item;
  }

  if (type === 'ws-request') {
    item.request.body = {
      mode: 'ws',
      ws: [{ uid: randomUUID(), name: 'message 1', type: 'json', content: '' }]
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
  item.settings = _.cloneDeep(DEFAULT_HTTP_ITEM_SETTINGS);
  return item;
};

const normalizeParsedRequestForSchema = (request) => {
  const normalized = _.cloneDeep(request);
  const validationUid = '000000000000000000000';
  const ensureUid = (item) => {
    if (item && (typeof item.uid !== 'string' || !/^[a-zA-Z0-9]{21}$/.test(item.uid))) {
      item.uid = validationUid;
    }
  };

  ensureUid(normalized);
  [
    'request.params',
    'request.headers',
    'request.vars.req',
    'request.vars.res',
    'request.assertions',
    'request.body.formUrlEncoded',
    'request.body.multipartForm',
    'request.body.file',
    'request.body.ws'
  ].forEach((itemPath) => _.get(normalized, itemPath, []).forEach(ensureUid));
  _.get(normalized, 'examples', []).forEach((example) => {
    ensureUid(example);
    example.itemUid = normalized.uid;
    [
      'request.params',
      'request.headers',
      'response.headers',
      'request.body.formUrlEncoded',
      'request.body.multipartForm',
      'request.body.file'
    ].forEach((itemPath) => _.get(example, itemPath, []).forEach(ensureUid));
  });
  if (normalized?.request && normalized.request.url === undefined) {
    normalized.request.url = '';
  }
  if (normalized?.type === 'app') {
    delete normalized.request;
    normalized.settings = normalized.settings || {};
    normalized.app = { code: normalized.app?.code ?? '' };
  }
  if (['http-request', 'graphql-request', 'grpc-request'].includes(normalized?.type)
    && (normalized.settings === null || normalized.settings === undefined)) {
    normalized.settings = {};
  }
  if (normalized?.type === 'ws-request') {
    delete normalized.request?.method;
    delete normalized.request?.params;
  }
  return normalized;
};

const ROOT_RUNTIME_ITEM_KEYS = new Set([
  'collectionUid',
  'filename',
  'isTransient',
  'itemUid',
  'loading',
  'partial',
  'pathname',
  'selected',
  'size',
  'uid'
]);
const NESTED_RUNTIME_ITEM_KEYS = new Set(['itemUid', 'uid']);
const RUNTIME_UID_OBJECT_PATHS = new Set([
  'examples.*',
  'examples.*.request.body.file.*',
  'examples.*.request.body.formUrlEncoded.*',
  'examples.*.request.body.multipartForm.*',
  'examples.*.request.headers.*',
  'examples.*.request.params.*',
  'examples.*.response.headers.*',
  'request.assertions.*',
  'request.body.file.*',
  'request.body.formUrlEncoded.*',
  'request.body.multipartForm.*',
  'request.body.ws.*',
  'request.headers.*',
  'request.params.*',
  'request.vars.req.*',
  'request.vars.res.*'
]);

const projectPersistedItemSemantics = (value, isRoot = true, semanticPath = []) => {
  if (Array.isArray(value)) {
    return value.map((entry) => projectPersistedItemSemantics(entry, false, [...semanticPath, '*']));
  }
  if (!value || typeof value !== 'object') return value;
  if (Object.prototype.toString.call(value) !== '[object Object]') return value;

  const result = Object.create(null);
  const stripRuntimeUid = RUNTIME_UID_OBJECT_PATHS.has(semanticPath.join('.'));
  for (const key of Object.keys(value).sort()) {
    if ((stripRuntimeUid && NESTED_RUNTIME_ITEM_KEYS.has(key))
      || (isRoot && ROOT_RUNTIME_ITEM_KEYS.has(key))) continue;
    result[key] = projectPersistedItemSemantics(value[key], false, [...semanticPath, key]);
  }
  return result;
};

// Filestore writers materialize these values when legacy items omit settings.
const YML_HTTP_SETTINGS_SERIALIZER_DEFAULTS = Object.freeze({
  encodeUrl: true,
  followRedirects: true,
  forwardAuthorizationHeader: true,
  maxRedirects: 5,
  timeout: 0
});
const YML_WS_SETTINGS_SERIALIZER_DEFAULTS = Object.freeze({
  keepAliveInterval: 0,
  timeout: 0
});

const normalizeMultipartDefaults = (body) => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  if (Object.hasOwn(body, 'multipartForm') && body.multipartForm === null) {
    body.multipartForm = [];
  }
  if (!Array.isArray(body.multipartForm)) return body;

  for (const entry of body.multipartForm) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (entry.name === null || entry.name === undefined) entry.name = '';
    if (entry.type === 'file' && (entry.value === null || entry.value === undefined || entry.value === '')) {
      entry.value = [];
    } else if (entry.type !== 'file' && (entry.value === null || entry.value === undefined)) {
      entry.value = '';
    }
    if (entry.contentType === null || entry.contentType === undefined || entry.contentType === '') {
      delete entry.contentType;
    }
    if (entry.description === null || entry.description === undefined || entry.description === '') {
      delete entry.description;
    }
  }
  return body;
};

const normalizeRequestForSerialization = (request) => {
  const normalized = _.cloneDeep(request);
  if (normalized?.request) {
    normalized.request.body = normalizeMultipartDefaults(normalized.request.body);
  }
  for (const example of Array.isArray(normalized?.examples) ? normalized.examples : []) {
    if (example?.request) example.request.body = normalizeMultipartDefaults(example.request.body);
  }
  return normalized;
};

const stringifyRequest = (request, options) => (
  stringifyRequestRaw(normalizeRequestForSerialization(request), options)
);

const stringifyRequestViaWorker = (request, options) => (
  stringifyRequestViaWorkerRaw(normalizeRequestForSerialization(request), options)
);

const getMissingSettingsSerializerDefaults = (type, format) => {
  if (format === 'yml' && ['http-request', 'graphql-request'].includes(type)) {
    return YML_HTTP_SETTINGS_SERIALIZER_DEFAULTS;
  }
  if (format === 'yml' && type === 'ws-request') return YML_WS_SETTINGS_SERIALIZER_DEFAULTS;
  return {};
};

const normalizePersistedItemSemantics = (item, format) => {
  const normalized = _.cloneDeep(item);
  if (normalized.type !== 'app' && normalized.app === undefined) normalized.app = null;
  if (normalized.type === 'app') {
    normalized.settings ||= {};
    normalized.app = { ...(normalized.app || {}), code: normalized.app?.code ?? '' };
  }
  if (TRANSIENT_ITEM_TYPES.has(normalized.type)
    && (normalized.settings === null || normalized.settings === undefined)) {
    normalized.settings = _.cloneDeep(getMissingSettingsSerializerDefaults(normalized.type, format));
  }
  if (normalized.request) {
    normalized.request.body = normalizeMultipartDefaults(normalized.request.body);
    if (normalized.request.docs === null) normalized.request.docs = '';
    if (normalized.request.tests === null) normalized.request.tests = '';
    for (const key of ['script', 'vars']) {
      if (!normalized.request[key] || typeof normalized.request[key] !== 'object') continue;
      for (const [entryKey, entryValue] of Object.entries(normalized.request[key])) {
        if (entryValue === null || (Array.isArray(entryValue) && entryValue.length === 0)) {
          delete normalized.request[key][entryKey];
        }
      }
    }
    for (const variables of [normalized.request.vars?.req, normalized.request.vars?.res]) {
      if (!Array.isArray(variables)) continue;
      for (const variable of variables) {
        if (!variable?.dataType || !Array.isArray(variable.annotations)) continue;
        variable.annotations = variable.annotations.filter((annotation) => (
          annotation?.name !== variable.dataType
          || (annotation.value !== undefined && annotation.value !== null)
        ));
        if (variable.annotations.length === 0) delete variable.annotations;
      }
    }
  }
  for (const example of Array.isArray(normalized.examples) ? normalized.examples : []) {
    if (example?.request) example.request.body = normalizeMultipartDefaults(example.request.body);
  }
  return normalized;
};

const assertFiniteSemanticNumbers = (value) => {
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new Error('Serialized item contains a non-finite number');
  }
  if (Array.isArray(value)) {
    for (const entry of value) assertFiniteSemanticNumbers(entry);
  } else if (value && typeof value === 'object') {
    for (const entry of Object.values(value)) assertFiniteSemanticNumbers(entry);
  }
};

const isPlainSemanticObject = (value) => (
  Boolean(value)
  && typeof value === 'object'
  && !Array.isArray(value)
  && Object.prototype.toString.call(value) === '[object Object]'
);

const OMITTABLE_SERIALIZER_DEFAULT_PATHS = new Set(['settings.keepAliveInterval']);

const isOmittableExpectedSemanticValue = (value, semanticPath = []) => {
  if (value === null || value === undefined || value === '') return true;
  if (typeof value === 'number'
    && value === 0
    && !Object.is(value, -0)
    && OMITTABLE_SERIALIZER_DEFAULT_PATHS.has(semanticPath.join('.'))) return true;
  if (Array.isArray(value)) return value.length === 0;
  if (isPlainSemanticObject(value)) {
    return Object.entries(value).every(([key, entry]) => (
      isOmittableExpectedSemanticValue(entry, [...semanticPath, key])
    ));
  }
  return false;
};

// The renderer item is the persisted contract. Filestore parsers may add
// defaults, while serializers may omit empty bootstrap fields; every other
// expected field must retain its type and value. Arrays are never subsets.
const expectedSemanticSubsetMatches = (expected, parsed, semanticPath = []) => {
  if (isOmittableExpectedSemanticValue(expected, semanticPath)
    && isOmittableExpectedSemanticValue(parsed, semanticPath)) return true;

  if (Array.isArray(expected)) {
    if (!Array.isArray(parsed)) return parsed === undefined && expected.length === 0;
    return expected.length === parsed.length
      && expected.every((entry, index) => (
        expectedSemanticSubsetMatches(entry, parsed[index], [...semanticPath, '*'])
      ));
  }

  if (isPlainSemanticObject(expected)) {
    if (!isPlainSemanticObject(parsed)) {
      return parsed === undefined && isOmittableExpectedSemanticValue(expected, semanticPath);
    }
    return Object.keys(expected).every((key) => {
      const childPath = [...semanticPath, key];
      if (!Object.hasOwn(parsed, key)) return isOmittableExpectedSemanticValue(expected[key], childPath);
      return expectedSemanticSubsetMatches(expected[key], parsed[key], childPath);
    });
  }

  if (parsed === undefined && isOmittableExpectedSemanticValue(expected, semanticPath)) return true;
  return isDeepStrictEqual(expected, parsed);
};

const assertSerializedItemSemantics = (expected, parsed, format) => {
  const expectedSemantics = projectPersistedItemSemantics(normalizePersistedItemSemantics(expected, format));
  const parsedSemantics = projectPersistedItemSemantics(normalizePersistedItemSemantics(parsed, format));
  assertFiniteSemanticNumbers(expectedSemantics);
  assertFiniteSemanticNumbers(parsedSemantics);
  if (!expectedSemanticSubsetMatches(expectedSemantics, parsedSemantics)) {
    throw new Error('Serialized item changed typed semantic data');
  }
};

const getTransientRequestPathKey = (filePath) => {
  let normalizedPath;
  try {
    normalizedPath = fs.realpathSync.native(filePath);
  } catch {
    normalizedPath = path.resolve(filePath);
  }
  return process.platform === 'win32' ? normalizedPath.toLowerCase() : normalizedPath;
};

const getTransientRequestLexicalKey = (filePath) => {
  const normalizedPath = path.resolve(filePath);
  return process.platform === 'win32' ? normalizedPath.toLowerCase() : normalizedPath;
};

const findTrackedTransientRequest = (filePath) => {
  const canonicalKey = getTransientRequestPathKey(filePath);
  const canonicalMatch = transientRequestPaths.get(canonicalKey);
  if (canonicalMatch) return { key: canonicalKey, request: canonicalMatch };

  const lexicalKey = getTransientRequestLexicalKey(filePath);
  for (const [key, request] of transientRequestPaths.entries()) {
    if (request.lexicalPath === lexicalKey) return { key, request };
  }
  return null;
};

const forgetTrackedTransientRoot = (transientRoot) => {
  if (!transientRoot) return;
  const normalizedRoot = path.normalize(transientRoot);
  for (const [key, request] of transientRequestPaths.entries()) {
    if (path.relative(request.lexicalRoot, normalizedRoot) === '') {
      transientRequestPaths.delete(key);
    }
  }
};

const isPathInside = (rootPath, candidatePath) => {
  const relativePath = path.relative(rootPath, candidatePath);
  return relativePath === ''
    || (!relativePath.startsWith(`..${path.sep}`) && relativePath !== '..' && !path.isAbsolute(relativePath));
};

// Check if a path is within the transient directory
const isTransientPath = (filePath) => {
  const transientBase = getTransientDirectoryBase();
  try {
    const realTransientBase = fs.realpathSync.native(transientBase);
    const realCandidate = fs.existsSync(filePath)
      ? fs.realpathSync.native(filePath)
      : path.join(fs.realpathSync.native(path.dirname(filePath)), path.basename(filePath));
    return isPathInside(realTransientBase, realCandidate);
  } catch {
    const normalizeForComparison = (candidate) => {
      const normalized = path.resolve(candidate);
      return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    };
    const normalizedFilePath = normalizeForComparison(filePath);
    const normalizedTransientBase = normalizeForComparison(transientBase);
    return normalizedFilePath.startsWith(normalizedTransientBase + path.sep)
      || normalizedFilePath === normalizedTransientBase;
  }
};

const getTransientRootPath = (candidatePath) => {
  if (!isTransientPath(candidatePath)) return null;
  const relativePath = path.relative(getTransientDirectoryBase(), path.normalize(candidatePath));
  const rootName = relativePath.split(path.sep)[0];
  return rootName ? path.join(getTransientDirectoryBase(), rootName) : null;
};

const unlinkFileWithRetry = async (filePath, { retries = 3, retryDelay = 50 } = {}) => {
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      await fs.promises.unlink(filePath);
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      if (!['EACCES', 'EBUSY', 'EPERM'].includes(error.code) || attempt === retries) throw error;
      await new Promise((resolve) => setTimeout(resolve, retryDelay * (attempt + 1)));
    }
  }
  return false;
};

const removeDirectoryWithRetry = async (directoryPath, { recursive = false, retries = 3, retryDelay = 50 } = {}) => {
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      if (recursive) {
        await fs.promises.rm(directoryPath, { recursive: true, force: false });
      } else {
        await fs.promises.rmdir(directoryPath);
      }
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      if (!['EACCES', 'EBUSY', 'ENOTEMPTY', 'EPERM'].includes(error.code) || attempt === retries) throw error;
      await new Promise((resolve) => setTimeout(resolve, retryDelay * (attempt + 1)));
    }
  }
  return false;
};

const RENAME_RETRY_CODES = new Set(['EACCES', 'EBUSY', 'EPERM']);
const OPTIONAL_BACKUP_LINK_ERRORS = new Set([
  'EACCES',
  'EINVAL',
  'ENOSYS',
  'ENOTSUP',
  'EOPNOTSUPP',
  'EPERM',
  'EXDEV'
]);
const renameEntryWithRetry = async (
  sourcePath,
  destinationPath,
  { expectedIdentity = null, expectedDestinationIdentity = null, retries = 4, retryDelay = 10 } = {}
) => {
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (expectedIdentity) await assertEntryIdentity(sourcePath, expectedIdentity, expectedIdentity.type);
    if (expectedDestinationIdentity) {
      await assertEntryIdentity(destinationPath, expectedDestinationIdentity, expectedDestinationIdentity.type);
    }
    try {
      await fs.promises.rename(sourcePath, destinationPath);
      if (expectedIdentity) await assertEntryIdentity(destinationPath, expectedIdentity, expectedIdentity.type);
      return;
    } catch (error) {
      if (expectedIdentity && !pathEntryExists(sourcePath) && pathEntryExists(destinationPath)) {
        const destinationIdentity = await readEntryIdentity(destinationPath, expectedIdentity.type);
        if (sameEntryIdentity(destinationIdentity, expectedIdentity)) return;
      }
      if (!RENAME_RETRY_CODES.has(error.code) || attempt === retries) throw error;
      await new Promise((resolve) => setTimeout(resolve, retryDelay * (2 ** attempt)));
    }
  }
};

const linkFileWithRetry = async (sourcePath, destinationPath, expectedIdentity, { retries = 4, retryDelay = 10 } = {}) => {
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    await assertEntryIdentity(sourcePath, expectedIdentity, 'file');
    try {
      await fs.promises.link(sourcePath, destinationPath);
      await assertEntryIdentity(destinationPath, expectedIdentity, 'file');
      return;
    } catch (error) {
      if (pathEntryExists(destinationPath)) {
        const destinationIdentity = await readEntryIdentity(destinationPath, 'file');
        if (sameEntryIdentity(destinationIdentity, expectedIdentity)) return;
      }
      if (!RENAME_RETRY_CODES.has(error.code) || attempt === retries) throw error;
      await new Promise((resolve) => setTimeout(resolve, retryDelay * (2 ** attempt)));
    }
  }
};

const pathEntryExists = (filePath) => {
  try {
    fs.lstatSync(filePath);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
};

const publishFileReplacingDestination = async (stagingPath, destinationPath) => {
  const stagingIdentity = await readEntryIdentity(stagingPath, 'file');
  let backupPath = null;
  let backupIdentity = null;
  if (pathEntryExists(destinationPath)) {
    backupIdentity = await readEntryIdentity(destinationPath, 'file');
    backupPath = path.join(
      path.dirname(destinationPath),
      `.${path.basename(destinationPath)}.${randomUUID()}.backup`
    );
    try {
      await linkFileWithRetry(destinationPath, backupPath, backupIdentity);
    } catch (error) {
      if (!OPTIONAL_BACKUP_LINK_ERRORS.has(error.code) || pathEntryExists(backupPath)) throw error;
      backupPath = null;
    }
  }

  try {
    await renameEntryWithRetry(stagingPath, destinationPath, {
      expectedIdentity: stagingIdentity,
      expectedDestinationIdentity: backupIdentity
    });
  } catch (error) {
    if (backupPath) {
      try {
        await assertEntryIdentity(backupPath, backupIdentity, 'file');
        await unlinkFileWithRetry(backupPath);
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          `ZIP export failed and left a backup at ${backupPath}`
        );
      }
    }
    throw error;
  }

  if (backupPath) {
    try {
      await assertEntryIdentity(backupPath, backupIdentity, 'file');
      await unlinkFileWithRetry(backupPath);
    } catch (cleanupError) {
      console.warn(`ZIP export succeeded but could not remove backup ${backupPath}:`, cleanupError);
    }
  }
  await assertEntryIdentity(destinationPath, stagingIdentity, 'file');
};

const normalizePathForComparison = (pathname) => {
  const normalized = path.normalize(path.resolve(pathname));
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
};

const samePath = (left, right) => (
  normalizePathForComparison(left) === normalizePathForComparison(right)
);

const entryType = (stats) => {
  if (stats.isFile()) return 'file';
  if (stats.isDirectory()) return 'directory';
  if (stats.isSymbolicLink()) return 'symlink';
  return 'other';
};

const identityFromBigIntStats = (stats) => ({
  dev: stats.dev,
  ino: stats.ino,
  type: entryType(stats)
});

const sameEntryIdentity = (left, right) => Boolean(
  left
  && right
  && left.dev === right.dev
  && left.ino === right.ino
  && left.type === right.type
);

const sameOpenFileSnapshot = (initialStats, finalStats) => (
  sameEntryIdentity(identityFromBigIntStats(initialStats), identityFromBigIntStats(finalStats))
  && initialStats.size === finalStats.size
  && initialStats.mtimeNs === finalStats.mtimeNs
  && initialStats.ctimeNs === finalStats.ctimeNs
);

const readEntryIdentity = async (pathname, expectedType = null) => {
  const stats = await fs.promises.lstat(pathname, { bigint: true });
  const type = entryType(stats);
  if (type === 'symlink') throw new Error(`Symbolic links or junctions are not allowed: ${pathname}`);
  if (expectedType && type !== expectedType) {
    throw new Error(`Expected ${pathname} to be a ${expectedType}`);
  }
  return identityFromBigIntStats(stats);
};

const assertEntryIdentity = async (pathname, expectedIdentity, expectedType = expectedIdentity?.type) => {
  const currentIdentity = await readEntryIdentity(pathname, expectedType);
  if (!sameEntryIdentity(currentIdentity, expectedIdentity)) {
    throw new Error(`Path changed after it was authorized: ${pathname}`);
  }
  return currentIdentity;
};

const readFileSyncBounded = (pathname, maxBytes = MAX_COLLECTION_FILE_BYTES, encoding = 'utf8') => {
  const descriptor = fs.openSync(
    pathname,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0)
  );
  try {
    const initialStats = fs.fstatSync(descriptor, { bigint: true });
    if (!initialStats.isFile() || initialStats.isSymbolicLink()) {
      throw new Error(`Expected ${pathname} to be a regular file`);
    }
    if (initialStats.size > BigInt(maxBytes)) {
      throw new Error(`File exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MB limit`);
    }
    const pathStats = fs.lstatSync(pathname, { bigint: true });
    if (!pathStats.isFile()
      || pathStats.isSymbolicLink()
      || !sameOpenFileSnapshot(initialStats, pathStats)) {
      throw new Error(`File changed before it could be read: ${pathname}`);
    }

    const size = Number(initialStats.size);
    const content = Buffer.alloc(size);
    let position = 0;
    while (position < size) {
      const bytesRead = fs.readSync(descriptor, content, position, size - position, position);
      if (bytesRead <= 0) throw new Error(`File changed while it was being read: ${pathname}`);
      position += bytesRead;
    }
    if (fs.readSync(descriptor, Buffer.allocUnsafe(1), 0, 1, size) !== 0) {
      throw new Error(`File changed while it was being read: ${pathname}`);
    }

    const finalStats = fs.fstatSync(descriptor, { bigint: true });
    const finalPathStats = fs.lstatSync(pathname, { bigint: true });
    if (!sameOpenFileSnapshot(initialStats, finalStats)
      || !sameOpenFileSnapshot(initialStats, finalPathStats)) {
      throw new Error(`File changed while it was being read: ${pathname}`);
    }
    return encoding ? content.toString(encoding) : content;
  } finally {
    fs.closeSync(descriptor);
  }
};

const zipPathKey = (entryName) => entryName.normalize('NFKC').toLowerCase();

const validateZipPathSegment = (segment, rawName) => {
  const encodedLength = Buffer.byteLength(segment, 'utf8');
  if (encodedLength === 0 || encodedLength > MAX_ZIP_SEGMENT_BYTES) {
    throw new Error(`ZIP entry has an overlong encoded path segment: ${rawName}`);
  }
  if (segment === '.' || segment === '..' || /[\u0000-\u001f]/.test(segment)) {
    throw new Error(`ZIP entry has an unsafe path: ${rawName}`);
  }
  if (segment.includes(':')) throw new Error(`ZIP entry contains an NTFS alternate data stream: ${rawName}`);
  if (/[. ]$/.test(segment)) throw new Error(`ZIP entry has a trailing dot or space: ${rawName}`);
  if (isWindowsReservedDeviceName(segment)) throw new Error(`ZIP entry uses a reserved Windows device name: ${rawName}`);
};

const readZipFileSnapshot = async (zipFilePath) => {
  const stats = await fs.promises.lstat(zipFilePath, { bigint: true });
  if (!stats.isFile() || stats.isSymbolicLink()) {
    throw new Error(`Expected ${zipFilePath} to be a regular ZIP file`);
  }
  return Object.freeze({
    identity: identityFromBigIntStats(stats),
    size: stats.size,
    mtimeNs: stats.mtimeNs,
    ctimeNs: stats.ctimeNs
  });
};

const assertZipFileSnapshot = async (zipFilePath, expected) => {
  const current = await readZipFileSnapshot(zipFilePath);
  if (!sameEntryIdentity(current.identity, expected.identity)
    || current.size !== expected.size
    || current.mtimeNs !== expected.mtimeNs
    || current.ctimeNs !== expected.ctimeNs) {
    throw new Error('ZIP file changed while it was being processed');
  }
};

const openLazyZip = async (zipFilePath, expectedSnapshot) => {
  const descriptor = await openFileDescriptor(
    zipFilePath,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0)
  );
  let transferred = false;
  try {
    const stats = await fstatFileDescriptor(descriptor, { bigint: true });
    if (!stats.isFile()
      || !sameEntryIdentity(identityFromBigIntStats(stats), expectedSnapshot.identity)
      || stats.size !== expectedSnapshot.size
      || stats.mtimeNs !== expectedSnapshot.mtimeNs
      || stats.ctimeNs !== expectedSnapshot.ctimeNs) {
      throw new Error('ZIP file changed before it could be opened');
    }
    const zipFile = await new Promise((resolve, reject) => {
      yauzl.fromFd(descriptor, {
        autoClose: false,
        lazyEntries: true,
        strictFileNames: false,
        validateEntrySizes: true
      }, (error, openedZip) => error ? reject(error) : resolve(openedZip));
    });
    transferred = true;
    return zipFile;
  } finally {
    if (!transferred) {
      await closeFileDescriptor(descriptor).catch((error) => {
        if (error.code !== 'EBADF') throw error;
      });
    }
  }
};

const forEachZipEntry = async (zipFilePath, expectedSnapshot, callback) => {
  const zipFile = await openLazyZip(zipFilePath, expectedSnapshot);
  try {
    if (!Number.isSafeInteger(zipFile.entryCount) || zipFile.entryCount < 0) {
      throw new Error('ZIP archive has an invalid entry count');
    }
    if (zipFile.entryCount > MAX_ZIP_ENTRIES) {
      throw new Error(`ZIP archive contains more than ${MAX_ZIP_ENTRIES} entries`);
    }

    await new Promise((resolve, reject) => {
      let settled = false;
      let index = 0;
      const cleanup = () => {
        zipFile.removeListener('entry', onEntry);
        zipFile.removeListener('end', onEnd);
        zipFile.removeListener('error', onError);
      };
      const settle = (handler, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        handler(value);
      };
      const onError = (error) => settle(reject, error);
      const onEnd = () => settle(resolve);
      const onEntry = (entry) => {
        Promise.resolve()
          .then(() => callback(entry, index++, zipFile))
          .then(() => {
            if (!settled) {
              try {
                zipFile.readEntry();
              } catch (error) {
                onError(error);
              }
            }
          }, onError);
      };
      zipFile.on('entry', onEntry);
      zipFile.once('end', onEnd);
      zipFile.once('error', onError);
      try {
        zipFile.readEntry();
      } catch (error) {
        onError(error);
      }
    });
  } finally {
    zipFile.on('error', () => {});
    zipFile.close();
  }
};

const getZipEntryDescriptor = (entry) => Object.freeze({
  compressedSize: entry.compressedSize,
  compressionMethod: entry.compressionMethod,
  crc32: entry.crc32,
  externalFileAttributes: entry.externalFileAttributes >>> 0,
  fileName: entry.fileName,
  generalPurposeBitFlag: entry.generalPurposeBitFlag,
  relativeOffsetOfLocalHeader: entry.relativeOffsetOfLocalHeader,
  uncompressedSize: entry.uncompressedSize
});

const zipEntryMatchesDescriptor = (entry, descriptor) => (
  entry.fileName === descriptor.fileName
  && entry.compressedSize === descriptor.compressedSize
  && entry.compressionMethod === descriptor.compressionMethod
  && entry.crc32 === descriptor.crc32
  && (entry.externalFileAttributes >>> 0) === descriptor.externalFileAttributes
  && entry.generalPurposeBitFlag === descriptor.generalPurposeBitFlag
  && entry.relativeOffsetOfLocalHeader === descriptor.relativeOffsetOfLocalHeader
  && entry.uncompressedSize === descriptor.uncompressedSize
);

const inspectCollectionZip = async (zipFilePath) => {
  if (typeof zipFilePath !== 'string' || !path.isAbsolute(zipFilePath)) {
    throw new Error('ZIP file path must be absolute');
  }
  const zipSnapshot = await readZipFileSnapshot(zipFilePath);
  if (zipSnapshot.size > BigInt(MAX_ZIP_ARCHIVE_BYTES)) {
    throw new Error('ZIP archive exceeds the 250 MB limit');
  }

  let totalSize = 0;
  let metadataSize = 0;
  const entryTypes = new Map();
  const fileSizes = new Map();
  const pathSpellings = new Map();
  const entries = [];
  await forEachZipEntry(zipFilePath, zipSnapshot, async (entry) => {
    metadataSize += 46 + entry.fileNameLength + entry.extraFieldLength + entry.fileCommentLength;
    if (metadataSize > MAX_ZIP_METADATA_BYTES) {
      throw new Error('ZIP archive metadata exceeds the 16 MB limit');
    }

    const rawName = entry.fileName;
    if (typeof rawName !== 'string'
      || !rawName
      || rawName.includes('\0')
      || Buffer.byteLength(rawName, 'utf8') > MAX_ZIP_PATH_BYTES) {
      throw new Error('ZIP archive contains an invalid entry name');
    }
    const normalizedName = rawName.replace(/\\/g, '/');
    if (normalizedName.startsWith('/') || /^[a-zA-Z]:/.test(normalizedName)) {
      throw new Error(`ZIP entry escapes the archive root: ${rawName}`);
    }
    const segments = normalizedName.split('/');
    if (segments[segments.length - 1] === '') segments.pop();
    if (!segments.length || segments.some((segment) => !segment)) {
      throw new Error(`ZIP entry has an unsafe path: ${rawName}`);
    }
    if (segments.length > MAX_IMPORT_DEPTH) {
      throw new Error(`ZIP entry exceeds the maximum nesting depth: ${rawName}`);
    }
    for (const segment of segments) validateZipPathSegment(segment, rawName);

    const normalizedEntryName = segments.join('/');
    if (Buffer.byteLength(normalizedEntryName, 'utf8') > MAX_ZIP_PATH_BYTES) {
      throw new Error(`ZIP entry has an overlong encoded path: ${rawName}`);
    }
    const entryKey = zipPathKey(normalizedEntryName);
    if (entryTypes.has(entryKey)) throw new Error(`ZIP archive contains a duplicate entry: ${rawName}`);
    for (let index = 1; index <= segments.length; index += 1) {
      const entryPrefix = segments.slice(0, index).join('/');
      const prefixKey = zipPathKey(entryPrefix);
      const existingSpelling = pathSpellings.get(prefixKey);
      if (existingSpelling && existingSpelling !== entryPrefix) {
        throw new Error(`ZIP archive contains case-colliding entries: ${rawName}`);
      }
      pathSpellings.set(prefixKey, entryPrefix);
      if (pathSpellings.size > MAX_ZIP_ENTRIES) {
        throw new Error(`ZIP archive materializes more than ${MAX_ZIP_ENTRIES} filesystem entries`);
      }
    }

    if (entry.isEncrypted()) throw new Error(`Encrypted ZIP entries are not supported: ${rawName}`);
    if (![0, 8].includes(entry.compressionMethod)) {
      throw new Error(`ZIP entry uses an unsupported compression method: ${rawName}`);
    }

    const unixMode = (entry.externalFileAttributes >>> 16) & 0xffff;
    const unixType = unixMode & 0o170000;
    if (unixType === 0o120000 || (unixType && ![0o040000, 0o100000].includes(unixType))) {
      throw new Error(`ZIP archive contains an unsupported link or special entry: ${rawName}`);
    }
    const isDirectory = rawName.endsWith('/');
    const hasDosDirectoryAttribute = Boolean(entry.externalFileAttributes & 0x10);
    if ((unixType === 0o040000 && !isDirectory)
      || (unixType === 0o100000 && isDirectory)
      || (hasDosDirectoryAttribute && !isDirectory)) {
      throw new Error(`ZIP entry type is inconsistent: ${rawName}`);
    }

    const entrySize = entry.uncompressedSize;
    if (!Number.isSafeInteger(entrySize) || entrySize < 0 || entrySize > MAX_ZIP_ENTRY_BYTES) {
      throw new Error(`ZIP entry exceeds the 100 MB limit: ${rawName}`);
    }
    if (!Number.isSafeInteger(entry.compressedSize) || entry.compressedSize < 0) {
      throw new Error(`ZIP entry has an invalid compressed size: ${rawName}`);
    }
    if (isDirectory && (entrySize !== 0 || entry.compressedSize !== 0)) {
      throw new Error(`ZIP directory entry contains data: ${rawName}`);
    }
    if (!isDirectory && entrySize > 0
      && (entry.compressedSize === 0 || entrySize / entry.compressedSize > MAX_ZIP_COMPRESSION_RATIO)) {
      throw new Error(`ZIP entry exceeds the maximum compression ratio: ${rawName}`);
    }
    totalSize += entrySize;
    if (totalSize > MAX_ZIP_UNCOMPRESSED_BYTES) {
      throw new Error('ZIP archive expands beyond the 1 GB limit');
    }

    entryTypes.set(entryKey, isDirectory ? 'directory' : 'file');
    if (!isDirectory) fileSizes.set(entryKey, entrySize);
    entries.push(Object.freeze({
      ...getZipEntryDescriptor(entry),
      isDirectory,
      normalizedName: normalizedEntryName,
      segments: Object.freeze(segments)
    }));
  });

  for (const entry of entries) {
    const { normalizedName: entryName, segments } = entry;
    for (let index = 1; index < segments.length; index += 1) {
      const parentName = segments.slice(0, index).join('/');
      const parentKey = zipPathKey(parentName);
      if (entryTypes.get(parentKey) === 'file') {
        throw new Error(`ZIP entry is nested beneath a file: ${entryName}`);
      }
    }
  }

  await assertZipFileSnapshot(zipFilePath, zipSnapshot);
  const treeEntries = [...pathSpellings.entries()].map(([key, name]) => Object.freeze({
    key,
    name,
    size: fileSizes.get(key) ?? null,
    type: entryTypes.get(key) || 'directory'
  }));
  return Object.freeze({
    entries: Object.freeze(entries),
    names: Object.freeze(entries.map((entry) => entry.normalizedName)),
    snapshot: zipSnapshot,
    treeEntries: Object.freeze(treeEntries)
  });
};

const openZipEntryStream = (zipFile, entry) => new Promise((resolve, reject) => {
  zipFile.openReadStream(entry, (error, stream) => error ? reject(error) : resolve(stream));
});

const writeMaterializedZipFile = async (zipFile, entry, descriptor, extractionRoot, targetPath, state) => {
  const target = await pinNewCollectionEntry(extractionRoot, targetPath);
  let createdIdentity = null;
  let fileHandle = null;
  let readStream = null;
  try {
    await assertPinnedCollectionRoot(extractionRoot);
    await assertPinnedParent(target);
    fileHandle = await fs.promises.open(
      target.realPath,
      fs.constants.O_WRONLY
      | fs.constants.O_CREAT
      | fs.constants.O_EXCL
      | (fs.constants.O_NOFOLLOW || 0)
      | (fs.constants.O_NONBLOCK || 0),
      0o600
    );
    createdIdentity = identityFromBigIntStats(await fileHandle.stat({ bigint: true }));
    if (createdIdentity.type !== 'file') throw new Error(`ZIP target is not a regular file: ${descriptor.fileName}`);
    await assertPinnedCollectionRoot(extractionRoot);
    await assertPinnedParent(target);

    readStream = await openZipEntryStream(zipFile, entry);
    let position = 0;
    let checksum = null;
    for await (const chunk of readStream) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      position += buffer.length;
      state.bytes += buffer.length;
      if (position > descriptor.uncompressedSize || position > MAX_ZIP_ENTRY_BYTES) {
        throw new Error(`ZIP entry exceeds its declared size: ${descriptor.fileName}`);
      }
      if (state.bytes > MAX_ZIP_UNCOMPRESSED_BYTES) {
        throw new Error('ZIP archive expands beyond the 1 GB limit');
      }
      checksum = crc32(buffer, checksum);
      let written = 0;
      while (written < buffer.length) {
        const result = await fileHandle.write(buffer, written, buffer.length - written, position - buffer.length + written);
        if (result.bytesWritten <= 0) throw new Error(`ZIP extraction made no write progress: ${descriptor.fileName}`);
        written += result.bytesWritten;
      }
    }
    if (position !== descriptor.uncompressedSize) {
      throw new Error(`ZIP entry size changed while it was extracted: ${descriptor.fileName}`);
    }
    const actualCrc32 = checksum ? checksum.readUInt32BE(0) : 0;
    if (actualCrc32 !== descriptor.crc32) {
      throw new Error(`ZIP entry failed its CRC check: ${descriptor.fileName}`);
    }
    await fileHandle.truncate(position);
    await fileHandle.sync();
    await fileHandle.close();
    fileHandle = null;
    await assertPinnedCollectionRoot(extractionRoot);
    await assertPinnedParent(target);
    await assertEntryIdentity(target.realPath, createdIdentity, 'file');
  } catch (error) {
    readStream?.destroy();
    await fileHandle?.close().catch(() => {});
    if (createdIdentity) {
      try {
        await assertPinnedCollectionRoot(extractionRoot);
        await assertPinnedParent(target);
        await assertEntryIdentity(target.realPath, createdIdentity, 'file');
        await unlinkFileWithRetry(target.realPath);
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], `ZIP extraction failed and could not safely clean ${targetPath}`);
      }
    }
    throw error;
  }
};

const verifyMaterializedZipTree = async (extractionRoot, inspection) => {
  const expectedEntries = new Map(inspection.treeEntries.map((entry) => [entry.key, entry]));
  const seen = new Set();
  const visit = async (directoryPath, relativePath = '', depth = 0) => {
    if (depth > MAX_IMPORT_DEPTH) throw new Error('ZIP collection exceeds the maximum nesting depth');
    await assertPinnedCollectionRoot(extractionRoot);
    await forEachDirectoryEntry(directoryPath, async ({ name }) => {
      const relativeEntryPath = relativePath ? `${relativePath}/${name}` : name;
      const key = zipPathKey(relativeEntryPath);
      const expected = expectedEntries.get(key);
      if (!expected || expected.name !== relativeEntryPath || seen.has(key)) {
        throw new Error(`ZIP extraction produced an unexpected path: ${relativeEntryPath}`);
      }
      seen.add(key);
      const pathname = path.join(directoryPath, name);
      const pinned = await pinExistingCollectionEntry(extractionRoot, pathname, expected.type);
      if (expected.type === 'directory') {
        await visit(pathname, relativeEntryPath, depth + 1);
      } else {
        const stats = await fs.promises.lstat(pathname, { bigint: true });
        if (!sameEntryIdentity(identityFromBigIntStats(stats), pinned.identity)
          || stats.size !== BigInt(expected.size)) {
          throw new Error(`ZIP extraction changed file contents: ${relativeEntryPath}`);
        }
        await assertPinnedCollectionEntry(pinned);
      }
    });
  };
  await visit(extractionRoot.logicalPath);
  if (seen.size !== expectedEntries.size) throw new Error('ZIP extraction omitted archive entries');
  await assertPinnedCollectionRoot(extractionRoot);
};

const materializeCollectionZip = async (zipFilePath, extractionRoot, inspection) => {
  // Re-read through yauzl so validation and extraction share Unicode-path decoding.
  await assertZipFileSnapshot(zipFilePath, inspection.snapshot);
  const state = { bytes: 0, entries: 0 };
  await forEachZipEntry(zipFilePath, inspection.snapshot, async (entry, index, zipFile) => {
    const descriptor = inspection.entries[index];
    if (!descriptor || !zipEntryMatchesDescriptor(entry, descriptor)) {
      throw new Error('ZIP archive changed between validation and extraction');
    }
    state.entries += 1;
    if (descriptor.isDirectory) {
      await ensurePinnedDirectoryPath(
        extractionRoot,
        path.join(extractionRoot.logicalPath, ...descriptor.segments)
      );
      return;
    }
    const parentSegments = descriptor.segments.slice(0, -1);
    if (parentSegments.length) {
      await ensurePinnedDirectoryPath(
        extractionRoot,
        path.join(extractionRoot.logicalPath, ...parentSegments)
      );
    }
    await writeMaterializedZipFile(
      zipFile,
      entry,
      descriptor,
      extractionRoot,
      path.join(extractionRoot.logicalPath, ...descriptor.segments),
      state
    );
  });
  if (state.entries !== inspection.entries.length) {
    throw new Error('ZIP archive entry count changed between validation and extraction');
  }
  await assertZipFileSnapshot(zipFilePath, inspection.snapshot);
  await verifyMaterializedZipTree(extractionRoot, inspection);
};

const pinCollectionRoot = async (collectionPath, collectionUid = null, allowedStates = ['mounted']) => {
  if (collectionUid) assertCollectionSession(collectionPath, collectionUid, allowedStates);
  const logicalPath = path.resolve(collectionPath);
  const identity = await readEntryIdentity(logicalPath, 'directory');
  const realPath = await fs.promises.realpath(logicalPath);
  const stats = await fs.promises.stat(realPath, { bigint: true });
  if (!stats.isDirectory() || !sameEntryIdentity(identityFromBigIntStats(stats), identity)) {
    throw new Error('Collection root changed while it was being authorized');
  }
  return {
    logicalPath,
    realPath,
    identity
  };
};

const assertPinnedCollectionRoot = async (root, collectionUid, allowedStates = ['mounted']) => {
  if (collectionUid) assertCollectionSession(root.logicalPath, collectionUid, allowedStates);
  await assertEntryIdentity(root.logicalPath, root.identity, 'directory');
  const currentRealPath = await fs.promises.realpath(root.logicalPath);
  if (!samePath(currentRealPath, root.realPath)) {
    throw new Error('Collection root changed after the operation started');
  }
  const stats = await fs.promises.stat(currentRealPath, { bigint: true });
  if (!stats.isDirectory() || !sameEntryIdentity(identityFromBigIntStats(stats), root.identity)) {
    throw new Error('Collection root changed after the operation started');
  }
};

const getStrictRelativePath = (rootPath, candidatePath) => {
  const relativePath = path.relative(path.resolve(rootPath), path.resolve(candidatePath));
  if (!relativePath
    || relativePath === '..'
    || relativePath.startsWith(`..${path.sep}`)
    || path.isAbsolute(relativePath)) {
    throw new Error(`Path must be a strict descendant of the collection: ${candidatePath}`);
  }
  return relativePath;
};

const assertNoLinkedComponents = async (rootPath, candidatePath, { allowMissingLeaf = false } = {}) => {
  const relativePath = getStrictRelativePath(rootPath, candidatePath);
  const segments = relativePath.split(path.sep);
  let currentPath = path.resolve(rootPath);
  for (let index = 0; index < segments.length; index += 1) {
    currentPath = path.join(currentPath, segments[index]);
    try {
      const stats = await fs.promises.lstat(currentPath, { bigint: true });
      if (stats.isSymbolicLink()) {
        throw new Error(`Symbolic links or junctions are not allowed: ${currentPath}`);
      }
    } catch (error) {
      if (allowMissingLeaf && index === segments.length - 1 && error.code === 'ENOENT') return;
      throw error;
    }
  }
};

const pinExistingCollectionEntry = async (root, candidatePath, expectedType = null) => {
  const resolvedPath = path.resolve(candidatePath);
  await assertNoLinkedComponents(root.logicalPath, resolvedPath);
  const parentPath = path.dirname(resolvedPath);
  const parentIdentity = await readEntryIdentity(parentPath, 'directory');
  const realParentPath = await fs.promises.realpath(parentPath);
  const realPath = await fs.promises.realpath(resolvedPath);
  if (!isPathInside(root.realPath, realParentPath) || !isPathInside(root.realPath, realPath)) {
    throw new Error('Path resolves outside its collection');
  }
  return {
    logicalPath: resolvedPath,
    identity: await readEntryIdentity(resolvedPath, expectedType),
    parentIdentity,
    parentPath,
    realParentPath,
    realPath
  };
};

const pinNewCollectionEntry = async (root, candidatePath) => {
  const resolvedPath = path.resolve(candidatePath);
  await assertNoLinkedComponents(root.logicalPath, resolvedPath, { allowMissingLeaf: true });
  const parentPath = path.dirname(resolvedPath);
  const parentIdentity = await readEntryIdentity(parentPath, 'directory');
  const realParentPath = await fs.promises.realpath(parentPath);
  if (!isPathInside(root.realPath, realParentPath)) {
    throw new Error('Path resolves outside its collection');
  }
  try {
    await fs.promises.lstat(resolvedPath, { bigint: true });
    throw new Error(`Path already exists: ${candidatePath}`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return {
    logicalPath: resolvedPath,
    parentIdentity,
    parentPath,
    realParentPath,
    realPath: path.join(realParentPath, path.basename(resolvedPath))
  };
};

const assertPinnedParent = async (entry) => {
  await assertEntryIdentity(entry.parentPath, entry.parentIdentity, 'directory');
  const currentRealParent = await fs.promises.realpath(entry.parentPath);
  if (!samePath(currentRealParent, entry.realParentPath)) {
    throw new Error('Target directory changed after it was authorized');
  }
};

const assertPinnedCollectionEntry = async (entry) => {
  await assertPinnedParent(entry);
  await assertEntryIdentity(entry.logicalPath, entry.identity, entry.identity.type);
  const currentRealPath = await fs.promises.realpath(entry.logicalPath);
  if (!samePath(currentRealPath, entry.realPath)) {
    throw new Error('Target changed after it was authorized');
  }
};

const ensurePinnedDirectoryPath = async (root, directoryPath) => {
  if (samePath(root.logicalPath, directoryPath)) {
    await assertPinnedCollectionRoot(root);
    return;
  }
  const relativePath = getStrictRelativePath(root.logicalPath, directoryPath);
  let currentPath = root.logicalPath;
  for (const segment of relativePath.split(path.sep)) {
    currentPath = path.join(currentPath, segment);
    if (pathEntryExists(currentPath)) {
      await pinExistingCollectionEntry(root, currentPath, 'directory');
      continue;
    }
    const target = await pinNewCollectionEntry(root, currentPath);
    await assertPinnedCollectionRoot(root);
    await assertPinnedParent(target);
    await fs.promises.mkdir(target.realPath);
    const identity = await readEntryIdentity(target.realPath, 'directory');
    await assertPinnedCollectionRoot(root);
    await assertPinnedParent(target);
    await assertEntryIdentity(target.realPath, identity, 'directory');
  }
};

const findCollectionPathByItemPath = (filePath) => {
  const normalizedFilePath = path.normalize(filePath);

  if (isTransientPath(normalizedFilePath)) {
    const transientBase = getTransientDirectoryBase();
    const transientDirName = path.relative(transientBase, normalizedFilePath).split(path.sep)[0];
    if (!transientDirName) return null;

    const transientDirPath = path.join(transientBase, transientDirName);
    const metadataPath = path.join(transientDirPath, 'metadata.json');
    try {
      const metadataContent = readFileSyncBounded(metadataPath, MAX_TRANSIENT_BOOTSTRAP_PAYLOAD_BYTES);
      const metadata = JSON.parse(metadataContent);

      if (metadata.type === 'scratch') {
        return transientDirPath;
      }

      if (metadata.collectionPath) {
        return metadata.collectionPath;
      }
    } catch (error) {
      return null;
    }
    return null;
  }

  const allCollectionPaths = collectionWatcher.getAllWatcherPaths();
  const sortedPaths = allCollectionPaths.sort((a, b) => b.length - a.length);

  for (const collectionPath of sortedPaths) {
    const normalizedCollectionPath = path.normalize(collectionPath);
    if (isPathInside(normalizedCollectionPath, normalizedFilePath)) {
      return collectionPath;
    }
  }

  return null;
};

const createMountedCollectionOperation = async (candidatePath, { collectionPathname = null } = {}) => {
  const collectionPath = collectionPathname || findCollectionPathByItemPath(candidatePath);
  if (!collectionPath) throw new Error(`Path: ${candidatePath} should be inside a collection`);
  if (collectionPathname) {
    const discoveredPath = findCollectionPathByItemPath(candidatePath);
    if (!discoveredPath || !samePath(discoveredPath, collectionPathname)) {
      throw new Error('Item does not belong to the supplied collection');
    }
  }
  const collectionUid = generateCollectionUid(path.resolve(collectionPath));
  const operationToken = acquireCollectionOperation(collectionPath, collectionUid);
  try {
    reassertCollectionOperation(operationToken);
    return {
      collectionPath,
      collectionUid,
      operationToken,
      root: await pinCollectionRoot(collectionPath, collectionUid, ['mounted', 'mounting', 'unmounting'])
    };
  } catch (error) {
    await releaseCollectionOperation(operationToken);
    throw error;
  }
};

const withMountedCollectionOperation = async (candidatePath, options, callback) => {
  const operation = await createMountedCollectionOperation(candidatePath, options);
  try {
    return await callback(operation);
  } finally {
    await releaseCollectionOperation(operation.operationToken);
  }
};

const withMountedCollectionOperations = async (collectionPaths, callback) => {
  const uniquePaths = [...new Map(collectionPaths.map((collectionPath) => (
    [normalizePathForComparison(path.resolve(collectionPath)), path.resolve(collectionPath)]
  ))).values()].sort((left, right) => normalizePathForComparison(left).localeCompare(normalizePathForComparison(right)));
  const operations = [];
  try {
    for (const collectionPath of uniquePaths) {
      operations.push(await createMountedCollectionOperation(collectionPath, { collectionPathname: collectionPath }));
    }
    return await callback(new Map(operations.map((operation) => (
      [normalizePathForComparison(path.resolve(operation.collectionPath)), operation]
    ))));
  } finally {
    for (const operation of operations.reverse()) {
      await releaseCollectionOperation(operation.operationToken);
    }
  }
};

const assertCollectionMutationCommit = async (operation) => {
  reassertCollectionOperation(operation.operationToken);
  await assertPinnedCollectionRoot(
    operation.root,
    operation.collectionUid,
    ['mounted', 'mounting', 'unmounting']
  );
};

const openFlags = ({ exclusive = false } = {}) => (
  fs.constants.O_RDWR
  | (exclusive ? fs.constants.O_CREAT | fs.constants.O_EXCL : 0)
  | (fs.constants.O_NOFOLLOW || 0)
  | (fs.constants.O_NONBLOCK || 0)
);

const readOpenFileHandleBounded = async (fileHandle, initialStats, {
  maxBytes = MAX_COLLECTION_FILE_BYTES,
  changedMessage = 'File changed while it was being read',
  oversizedMessage = `Collection file exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MB limit`
} = {}) => {
  if (initialStats.size > BigInt(maxBytes)) throw new Error(oversizedMessage);
  const size = Number(initialStats.size);
  const content = Buffer.alloc(size);
  let position = 0;
  while (position < size) {
    const { bytesRead } = await fileHandle.read(
      content,
      position,
      Math.min(FILE_READ_CHUNK_BYTES, size - position),
      position
    );
    if (bytesRead <= 0) throw new Error(changedMessage);
    position += bytesRead;
  }
  const probe = Buffer.allocUnsafe(1);
  if ((await fileHandle.read(probe, 0, 1, size)).bytesRead !== 0) throw new Error(changedMessage);
  return content;
};

const writeFileHandleContent = async (fileHandle, content) => {
  const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await fileHandle.write(buffer, offset, buffer.length - offset, offset);
    if (bytesWritten <= 0) throw new Error('File write made no progress');
    offset += bytesWritten;
  }
  await fileHandle.truncate(buffer.length);
  await fileHandle.sync();
};

const writeAuthorizedExistingFile = async (filePath, content, operation, pinnedEntry = null) => {
  const entry = pinnedEntry || await pinExistingCollectionEntry(operation.root, filePath, 'file');
  await assertCollectionMutationCommit(operation);
  await assertPinnedCollectionEntry(entry);

  const fileHandle = await fs.promises.open(entry.logicalPath, openFlags());
  let failure;
  try {
    const initialStats = await fileHandle.stat({ bigint: true });
    const openedIdentity = identityFromBigIntStats(initialStats);
    if (openedIdentity.type !== 'file' || !sameEntryIdentity(openedIdentity, entry.identity)) {
      throw new Error('Target changed before it could be written');
    }
    const originalContent = await readOpenFileHandleBounded(fileHandle, initialStats, {
      changedMessage: 'Target changed while its original content was being read'
    });
    if (!sameOpenFileSnapshot(initialStats, await fileHandle.stat({ bigint: true }))) {
      throw new Error('Target changed while its original content was being read');
    }
    await assertCollectionMutationCommit(operation);
    await assertPinnedCollectionEntry(entry);
    try {
      await writeFileHandleContent(fileHandle, content);
      await assertCollectionMutationCommit(operation);
      await assertPinnedCollectionEntry(entry);
    } catch (error) {
      try {
        await writeFileHandleContent(fileHandle, originalContent);
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], `Writing ${entry.logicalPath} failed and its original content could not be restored`);
      }
      throw error;
    }
  } catch (error) {
    failure = error;
  }
  try {
    await fileHandle.close();
  } catch (error) {
    failure = failure
      ? new AggregateError([failure, error], `Writing ${entry.logicalPath} failed and the file handle could not be closed`)
      : error;
  }
  if (failure) throw failure;
};

const writeAuthorizedNewFile = async (
  filePath,
  content,
  operation,
  pinnedEntry = null,
  assertAdditionalCommit = null
) => {
  const entry = pinnedEntry || await pinNewCollectionEntry(operation.root, filePath);
  let fileHandle;
  let createdIdentity;
  const assertCommit = async () => {
    await assertCollectionMutationCommit(operation);
    if (assertAdditionalCommit) await assertAdditionalCommit();
  };
  try {
    await assertCommit();
    await assertPinnedParent(entry);
    fileHandle = await fs.promises.open(entry.realPath, openFlags({ exclusive: true }), 0o600);
    createdIdentity = identityFromBigIntStats(await fileHandle.stat({ bigint: true }));
    if (createdIdentity.type !== 'file') throw new Error('Created target is not a regular file');
    await assertCommit();
    await assertPinnedParent(entry);
    await writeFileHandleContent(fileHandle, content);
    await fileHandle.close();
    fileHandle = null;
    await assertCommit();
    await assertPinnedParent(entry);
    await assertEntryIdentity(entry.realPath, createdIdentity, 'file');
    return createdIdentity;
  } catch (error) {
    if (fileHandle) await fileHandle.close().catch(() => {});
    if (createdIdentity) {
      try {
        await assertEntryIdentity(entry.realPath, createdIdentity, 'file');
        await unlinkFileWithRetry(entry.realPath);
      } catch (cleanupError) {
        if (cleanupError.code !== 'ENOENT') {
          throw new AggregateError([error, cleanupError], `Failed to clean up incomplete file ${entry.realPath}`);
        }
      }
    }
    throw error;
  }
};

const writeNewFile = async (filePath, content) => {
  let fileHandle;
  let createdIdentity;
  try {
    fileHandle = await fs.promises.open(filePath, openFlags({ exclusive: true }), 0o600);
    createdIdentity = identityFromBigIntStats(await fileHandle.stat({ bigint: true }));
    if (createdIdentity.type !== 'file') throw new Error('Created target is not a regular file');
    await writeFileHandleContent(fileHandle, content);
    await fileHandle.close();
    fileHandle = null;
    await assertEntryIdentity(filePath, createdIdentity, 'file');
    return createdIdentity;
  } catch (error) {
    if (fileHandle) {
      await fileHandle.close().catch(() => {});
    }
    if (createdIdentity) {
      try {
        await assertEntryIdentity(filePath, createdIdentity, 'file');
        await unlinkFileWithRetry(filePath);
      } catch (cleanupError) {
        throw new Error(`Failed to clean up incomplete file ${filePath}: ${cleanupError.message}`, { cause: error });
      }
    }
    throw error;
  }
};

const writePinnedNewFile = async (root, filePath, content) => {
  const target = await pinNewCollectionEntry(root, filePath);
  await assertPinnedCollectionRoot(root);
  await assertPinnedParent(target);
  const identity = await writeNewFile(target.realPath, content);
  await assertPinnedCollectionRoot(root);
  await assertPinnedParent(target);
  await assertEntryIdentity(target.realPath, identity, 'file');
  return { identity, path: target.realPath };
};

const forEachDirectoryEntry = async (directoryPath, callback) => {
  const directory = await fs.promises.opendir(directoryPath);
  for await (const entry of directory) await callback(entry);
};

const readDirectoryNamesBounded = async (
  directoryPath,
  maxEntries = MAX_COLLECTION_TREE_ENTRIES,
  errorMessage = `Collection entry count exceeds ${MAX_COLLECTION_TREE_ENTRIES}`
) => {
  const names = [];
  await forEachDirectoryEntry(directoryPath, async ({ name }) => {
    if (names.length >= maxEntries) throw new Error(errorMessage);
    names.push(name);
  });
  return names;
};

const directoryHasEntries = async (directoryPath) => {
  const directory = await fs.promises.opendir(directoryPath);
  try {
    return await directory.read() !== null;
  } finally {
    await directory.close();
  }
};

const listPinnedRequestFiles = async (
  root,
  format,
  currentPath = root.logicalPath,
  state = { bytes: 0, entries: 0 },
  depth = 0
) => {
  if (depth > MAX_IMPORT_DEPTH) throw new Error('Collection exceeds the maximum nesting depth');
  const directory = samePath(currentPath, root.logicalPath)
    ? root
    : await pinExistingCollectionEntry(root, currentPath, 'directory');
  if (directory === root) await assertPinnedCollectionRoot(root);
  else await assertPinnedCollectionEntry(directory);
  const requestFiles = [];
  await forEachDirectoryEntry(currentPath, async ({ name }) => {
    state.entries += 1;
    if (state.entries > MAX_COLLECTION_TREE_ENTRIES) {
      throw new Error(`Collection entry count exceeds ${MAX_COLLECTION_TREE_ENTRIES}`);
    }
    const entryPath = path.join(currentPath, name);
    const entry = await pinExistingCollectionEntry(root, entryPath);
    if (entry.identity.type === 'directory') {
      requestFiles.push(...await listPinnedRequestFiles(root, format, entryPath, state, depth + 1));
    } else if (entry.identity.type === 'file' && path.extname(name).toLowerCase() === `.${format}`) {
      const stats = await fs.promises.lstat(entryPath, { bigint: true });
      if (!sameEntryIdentity(identityFromBigIntStats(stats), entry.identity)) {
        throw new Error(`Collection file changed while it was being listed: ${entryPath}`);
      }
      state.bytes += Number(stats.size);
      if (state.bytes > MAX_COLLECTION_TREE_BYTES) throw new Error('Collection contents exceed the 1 GB limit');
      requestFiles.push(entryPath);
    }
  });
  if (directory === root) await assertPinnedCollectionRoot(root);
  else await assertPinnedCollectionEntry(directory);
  return requestFiles;
};

const getPinnedCollectionStats = async (root) => {
  let bytes = 0;
  let filesCount = 0;
  let maxFileBytes = 0;
  let scannedEntries = 0;
  const scan = async (directoryPath, depth = 0) => {
    if (depth > MAX_IMPORT_DEPTH) throw new Error('Collection exceeds the maximum nesting depth');
    const directory = samePath(directoryPath, root.logicalPath)
      ? root
      : await pinExistingCollectionEntry(root, directoryPath, 'directory');
    if (directory === root) await assertPinnedCollectionRoot(root);
    else await assertPinnedCollectionEntry(directory);
    await forEachDirectoryEntry(directoryPath, async ({ name }) => {
      scannedEntries += 1;
      if (scannedEntries > MAX_COLLECTION_TREE_ENTRIES) {
        throw new Error(`Collection entry count exceeds ${MAX_COLLECTION_TREE_ENTRIES}`);
      }
      if (['node_modules', '.git'].includes(name)) return;
      const entryPath = path.join(directoryPath, name);
      const entry = await pinExistingCollectionEntry(root, entryPath);
      if (entry.identity.type === 'directory') {
        await scan(entryPath, depth + 1);
      } else if (entry.identity.type === 'file' && ['.bru', '.yml'].includes(path.extname(name).toLowerCase())) {
        const stats = await fs.promises.lstat(entryPath, { bigint: true });
        if (!sameEntryIdentity(identityFromBigIntStats(stats), entry.identity)) {
          throw new Error(`Collection file changed while stats were being calculated: ${entryPath}`);
        }
        const fileBytes = Number(stats.size);
        bytes += fileBytes;
        if (bytes > MAX_COLLECTION_TREE_BYTES) throw new Error('Collection contents exceed the 1 GB limit');
        maxFileBytes = Math.max(maxFileBytes, fileBytes);
        filesCount += 1;
      }
    });
    if (directory === root) await assertPinnedCollectionRoot(root);
    else await assertPinnedCollectionEntry(directory);
  };
  await assertPinnedCollectionRoot(root);
  await scan(root.logicalPath);
  await assertPinnedCollectionRoot(root);
  return {
    filesCount,
    maxFileSize: sizeInMB(maxFileBytes),
    size: sizeInMB(bytes)
  };
};

const envHasSecrets = (environment = {}) => {
  const secrets = _.filter(environment.variables, (v) => v.secret);

  return secrets && secrets.length > 0;
};

const validatePathIsInsideCollection = (filePath, {
  collectionPathname = null,
  strictDescendant = false,
  rejectStorageRoots = false
} = {}) => {
  const collectionPath = findCollectionPathByItemPath(filePath);
  if (!collectionPath) {
    throw new Error(`Path: ${filePath} should be inside a collection`);
  }
  if (collectionPathname && !samePath(collectionPath, collectionPathname)) {
    throw new Error('Path belongs to a different collection');
  }

  const resolvedCollectionPath = path.resolve(collectionPath);
  const resolvedFilePath = path.resolve(filePath);
  const relativePath = path.relative(resolvedCollectionPath, resolvedFilePath);
  if (relativePath === '..'
    || relativePath.startsWith(`..${path.sep}`)
    || path.isAbsolute(relativePath)) {
    throw new Error(`Path: ${filePath} should be inside a collection`);
  }
  if (strictDescendant && !relativePath) {
    throw new Error('Collection roots cannot be used as item paths');
  }

  if (rejectStorageRoots) {
    const transientRoot = getTransientRootPath(resolvedFilePath);
    if (!relativePath || (transientRoot && samePath(transientRoot, resolvedFilePath))) {
      throw new Error('Collection and transient roots cannot be deleted as items');
    }
  }
  return collectionPath;
};

const validateSerializedItemContent = async (content, format, expectedType = null, expectedItem = null) => {
  if (typeof content !== 'string') throw new Error('File Mode content must be a string');
  let parsed;
  try {
    parsed = await parseRequestViaWorker(content, { format });
    await itemSchema.validate(normalizeParsedRequestForSchema(parsed));
  } catch (error) {
    throw new Error('File Mode content is not a valid Bruno item', { cause: error });
  }
  if (!TRANSIENT_ITEM_TYPES.has(parsed.type)) {
    throw new Error(`Unsupported File Mode item type: ${parsed.type}`);
  }
  if (expectedType && parsed.type !== expectedType) {
    throw new Error('File Mode content type does not match the existing item');
  }
  if (expectedItem) assertSerializedItemSemantics(expectedItem, parsed, format);
  return parsed;
};

const readPinnedFile = async (entry, maxBytes = MAX_COLLECTION_FILE_BYTES) => {
  await assertPinnedCollectionEntry(entry);
  const handle = await fs.promises.open(
    entry.logicalPath,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0)
  );
  try {
    const initialStats = await handle.stat({ bigint: true });
    const identity = identityFromBigIntStats(initialStats);
    if (identity.type !== 'file' || !sameEntryIdentity(identity, entry.identity)) {
      throw new Error('File changed before it could be read');
    }
    if (initialStats.size > BigInt(maxBytes)) {
      throw new Error(`Collection file exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MB limit`);
    }
    const content = await readOpenFileHandleBounded(handle, initialStats, {
      maxBytes,
      changedMessage: 'File changed while it was being read'
    });
    const finalStats = await handle.stat({ bigint: true });
    if (!sameOpenFileSnapshot(initialStats, finalStats)) {
      throw new Error('File changed while it was being read');
    }
    await assertPinnedCollectionEntry(entry);
    return content.toString('utf8');
  } finally {
    await handle.close();
  }
};

const digestVerifiedFile = async (pathname, expectedIdentity = null) => {
  const handle = await fs.promises.open(
    pathname,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0)
  );
  try {
    const initialStats = await handle.stat({ bigint: true });
    const initialIdentity = identityFromBigIntStats(initialStats);
    if (initialIdentity.type !== 'file'
      || (expectedIdentity && !sameEntryIdentity(initialIdentity, expectedIdentity))) {
      throw new Error(`File changed before content verification: ${pathname}`);
    }
    if (initialStats.size > BigInt(MAX_COLLECTION_FILE_BYTES)) {
      throw new Error('Collection file exceeds the 100 MB limit');
    }

    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let position = 0;
    const size = Number(initialStats.size);
    while (position < size) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - position), position);
      if (bytesRead <= 0) throw new Error(`File changed while content was being verified: ${pathname}`);
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    const finalStats = await handle.stat({ bigint: true });
    if (!sameOpenFileSnapshot(initialStats, finalStats)) {
      throw new Error(`File changed while content was being verified: ${pathname}`);
    }
    return Object.freeze({ digest: hash.digest('hex'), size });
  } finally {
    await handle.close();
  }
};

const createRenameProof = async (entry) => {
  if (entry.identity.type === 'file') {
    return Object.freeze({
      type: 'file',
      ...(await digestVerifiedFile(entry.logicalPath, entry.identity))
    });
  }
  if (entry.identity.type !== 'directory') throw new Error('Only files and folders can be renamed');

  const markerName = `.bruno-rename-${randomUUID()}.tmp`;
  const markerPath = path.join(entry.realPath, markerName);
  const markerValue = randomUUID();
  await writeNewFile(markerPath, markerValue);
  return Object.freeze({ markerName, markerValue, type: 'directory' });
};

const assertRenameProof = async (pathname, proof) => {
  const identity = await readEntryIdentity(pathname, proof.type);
  if (identity.type !== proof.type) throw new Error(`Renamed entry type changed: ${pathname}`);
  if (proof.type === 'file') {
    const current = await digestVerifiedFile(pathname);
    if (current.size !== proof.size || current.digest !== proof.digest) {
      throw new Error(`Renamed file content changed: ${pathname}`);
    }
    return;
  }

  const markerPath = path.join(pathname, proof.markerName);
  const markerIdentity = await readEntryIdentity(markerPath, 'file');
  const markerEntry = {
    identity: markerIdentity,
    logicalPath: markerPath,
    parentIdentity: await readEntryIdentity(pathname, 'directory'),
    parentPath: pathname,
    realParentPath: await fs.promises.realpath(pathname),
    realPath: await fs.promises.realpath(markerPath)
  };
  if (await readPinnedFile(markerEntry) !== proof.markerValue) {
    throw new Error(`Renamed folder operation marker changed: ${pathname}`);
  }
};

const cleanupRenameProof = async (pathname, proof) => {
  if (proof.type !== 'directory') return;
  const markerPath = path.join(pathname, proof.markerName);
  await assertRenameProof(pathname, proof);
  await unlinkFileWithRetry(markerPath);
};

const isCaseOnlyRename = (sourcePath, targetPath) => {
  const normalizedSource = path.normalize(path.resolve(sourcePath));
  const normalizedTarget = path.normalize(path.resolve(targetPath));
  return normalizedSource !== normalizedTarget
    && normalizedSource.normalize('NFKC').toLowerCase() === normalizedTarget.normalize('NFKC').toLowerCase();
};

const createRenameIntermediatePath = async (operation, sourcePath) => {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const candidate = path.join(path.dirname(sourcePath), `.bruno-case-rename-${randomUUID()}.tmp`);
    if (!pathEntryExists(candidate)) {
      await pinNewCollectionEntry(operation.root, candidate);
      return candidate;
    }
  }
  throw new Error('Unable to allocate a verified case-only rename path');
};

const collectTreeContentIdentity = async (
  rootPath,
  { maxEntries = MAX_COLLECTION_TREE_ENTRIES } = {}
) => {
  const records = [];
  const state = { bytes: 0, entries: 0 };
  const visit = async (pathname, relativePath, depth = 0) => {
    if (depth > MAX_IMPORT_DEPTH) throw new Error('Collection move exceeds the maximum nesting depth');
    const identity = await readEntryIdentity(pathname);
    state.entries += 1;
    if (state.entries > maxEntries) {
      throw new Error(`Collection entry count exceeds ${maxEntries}`);
    }
    if (identity.type === 'directory') {
      records.push(['directory', relativePath]);
      await forEachDirectoryEntry(pathname, async ({ name }) => {
        await visit(path.join(pathname, name), relativePath ? `${relativePath}/${name}` : name, depth + 1);
      });
      await assertEntryIdentity(pathname, identity, 'directory');
      return;
    }
    if (identity.type !== 'file') throw new Error(`Collection move contains a special entry: ${pathname}`);
    const contentIdentity = await digestVerifiedFile(pathname, identity);
    state.bytes += contentIdentity.size;
    if (state.bytes > MAX_COLLECTION_TREE_BYTES) throw new Error('Collection move exceeds the 1 GB limit');
    records.push(['file', relativePath, contentIdentity.size, contentIdentity.digest]);
  };
  await visit(rootPath, '');
  return records.sort((left, right) => left[1].localeCompare(right[1]) || left[0].localeCompare(right[0]));
};

const copyVerifiedFile = async (
  sourcePath,
  targetPath,
  expectedIdentity,
  maxBytes = MAX_COLLECTION_FILE_BYTES,
  expectedSnapshot = null
) => {
  const sourceHandle = await fs.promises.open(
    sourcePath,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0)
  );
  let targetHandle;
  try {
    const sourceStats = await sourceHandle.stat({ bigint: true });
    const sourceIdentity = identityFromBigIntStats(sourceStats);
    if (sourceIdentity.type !== 'file' || !sameEntryIdentity(sourceIdentity, expectedIdentity)) {
      throw new Error(`Move source changed before copy: ${sourcePath}`);
    }
    if (expectedSnapshot
      && (sourceStats.size !== expectedSnapshot.size
        || sourceStats.mtimeNs !== expectedSnapshot.mtimeNs
        || sourceStats.ctimeNs !== expectedSnapshot.ctimeNs)) {
      throw new Error(`Move source changed before copy: ${sourcePath}`);
    }
    if (sourceStats.size > BigInt(maxBytes)) {
      throw new Error(`File exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MB limit`);
    }
    targetHandle = await fs.promises.open(
      targetPath,
      fs.constants.O_WRONLY
      | fs.constants.O_CREAT
      | fs.constants.O_EXCL
      | (fs.constants.O_NOFOLLOW || 0)
      | (fs.constants.O_NONBLOCK || 0),
      0o600
    );
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let position = 0;
    const size = Number(sourceStats.size);
    while (position < size) {
      const { bytesRead } = await sourceHandle.read(buffer, 0, Math.min(buffer.length, size - position), position);
      if (bytesRead <= 0) throw new Error(`Move source changed during copy: ${sourcePath}`);
      let written = 0;
      while (written < bytesRead) {
        const result = await targetHandle.write(buffer, written, bytesRead - written, position + written);
        if (result.bytesWritten <= 0) throw new Error(`Move destination write made no progress: ${targetPath}`);
        written += result.bytesWritten;
      }
      position += bytesRead;
    }
    await targetHandle.truncate(size);
    await targetHandle.sync();
    const finalSourceStats = await sourceHandle.stat({ bigint: true });
    if (!sameOpenFileSnapshot(sourceStats, finalSourceStats)) {
      throw new Error(`Move source changed during copy: ${sourcePath}`);
    }
  } finally {
    await targetHandle?.close();
    await sourceHandle.close();
  }
  if (expectedSnapshot) await assertZipFileSnapshot(sourcePath, expectedSnapshot);
  else await assertEntryIdentity(sourcePath, expectedIdentity, 'file');
};

const removeControlledMoveEntry = async (pathname, expectedType) => {
  if (!pathEntryExists(pathname)) return;
  await readEntryIdentity(pathname, expectedType);
  if (expectedType === 'directory') await removeDirectoryWithRetry(pathname, { recursive: true });
  else await unlinkFileWithRetry(pathname);
};

const moveCollectionEntryAcrossDevices = async ({
  sourceOperation,
  targetOperation,
  sourceEntry,
  targetEntry,
  targetPathname,
  renameProof
}) => {
  if (sourceEntry.identity.type === 'directory') {
    await assertCollectionMutationCommit(sourceOperation);
    if (targetOperation !== sourceOperation) await assertCollectionMutationCommit(targetOperation);
    await assertPinnedCollectionEntry(sourceEntry);
    await assertPinnedParent(targetEntry);
    await assertRenameProof(sourceEntry.logicalPath, renameProof);
    await moveCollectionDirectory(sourceEntry.logicalPath, targetPathname);
    await assertRenameProof(targetPathname, renameProof);
    await cleanupRenameProof(targetPathname, renameProof);
    return;
  }
  if (sourceEntry.identity.type !== 'file') throw new Error('Only files and folders can be moved');

  const id = randomUUID();
  const stagingPath = path.join(path.dirname(targetPathname), `.bruno-move-${id}.staging`);
  const tombstonePath = path.join(path.dirname(sourceEntry.logicalPath), `.bruno-move-${id}.source`);
  const stagingEntry = await pinNewCollectionEntry(targetOperation.root, stagingPath);
  const tombstoneEntry = await pinNewCollectionEntry(sourceOperation.root, tombstonePath);
  let targetPublished = false;
  let sourceDetached = false;
  try {
    await assertPinnedParent(stagingEntry);
    await copyVerifiedFile(sourceEntry.logicalPath, stagingPath, sourceEntry.identity);
    await assertRenameProof(sourceEntry.logicalPath, renameProof);
    await assertRenameProof(stagingPath, renameProof);

    await assertCollectionMutationCommit(sourceOperation);
    if (targetOperation !== sourceOperation) await assertCollectionMutationCommit(targetOperation);
    await assertPinnedCollectionEntry(sourceEntry);
    await assertPinnedParent(targetEntry);
    await renameEntryWithRetry(stagingPath, targetPathname);
    targetPublished = true;
    await assertRenameProof(targetPathname, renameProof);

    await assertPinnedParent(tombstoneEntry);
    await assertRenameProof(sourceEntry.logicalPath, renameProof);
    await renameEntryWithRetry(sourceEntry.logicalPath, tombstonePath);
    sourceDetached = true;
    await assertRenameProof(tombstonePath, renameProof);

    await removeControlledMoveEntry(tombstonePath, sourceEntry.identity.type);
    sourceDetached = false;
    await cleanupRenameProof(targetPathname, renameProof);
    return;
  } catch (error) {
    const rollbackErrors = [];
    try {
      if (sourceDetached && pathEntryExists(tombstonePath)) {
        await assertRenameProof(tombstonePath, renameProof);
        await renameEntryWithRetry(tombstonePath, sourceEntry.logicalPath);
        sourceDetached = false;
        await assertRenameProof(sourceEntry.logicalPath, renameProof);
      }
      if (targetPublished && pathEntryExists(targetPathname) && pathEntryExists(sourceEntry.logicalPath)) {
        await assertRenameProof(targetPathname, renameProof);
        await removeControlledMoveEntry(targetPathname, sourceEntry.identity.type);
        targetPublished = false;
      }
      await removeControlledMoveEntry(stagingPath, sourceEntry.identity.type);
      if (pathEntryExists(sourceEntry.logicalPath)) await cleanupRenameProof(sourceEntry.logicalPath, renameProof);
    } catch (rollbackError) {
      rollbackErrors.push(rollbackError);
    }
    throw rollbackErrors.length
      ? new AggregateError([error, ...rollbackErrors], 'Cross-volume file move failed and rollback was incomplete')
      : error;
  }
};

const readPinnedWorkspaceConfig = async (workspaceRoot) => {
  const workspaceFile = await pinExistingCollectionEntry(
    workspaceRoot,
    path.join(workspaceRoot.logicalPath, 'workspace.yml'),
    'file'
  );
  const config = yaml.load(await readPinnedFile(workspaceFile));
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('Invalid workspace: workspace.yml is malformed');
  }
  return normalizeWorkspaceConfig(config);
};

const readPinnedCollectionConfig = async (root) => {
  const ymlPath = path.join(root.logicalPath, 'opencollection.yml');
  const jsonPath = path.join(root.logicalPath, 'bruno.json');
  const configPath = pathEntryExists(ymlPath) ? ymlPath : jsonPath;
  const configEntry = await pinExistingCollectionEntry(root, configPath, 'file');
  const config = await getCollectionConfigFile(root.logicalPath);
  await assertPinnedCollectionEntry(configEntry);
  return config;
};

const resolvePersistentRequestTarget = async (operation, targetDirname, targetFilename) => {
  if (typeof targetDirname !== 'string' || typeof targetFilename !== 'string') {
    throw new Error('Invalid request save target');
  }
  if (isTransientPath(targetDirname)) {
    throw new Error('Transient requests must be saved to a persistent collection');
  }
  validatePathIsInsideCollection(targetDirname, { collectionPathname: operation.collectionPath });
  const targetDirectory = await pinExistingCollectionEntry(operation.root, targetDirname, 'directory');

  if (targetFilename !== path.basename(targetFilename)
    || targetFilename.includes('/')
    || targetFilename.includes('\\')) {
    throw new Error('Target filename must not contain path segments');
  }
  const filenameWithoutExt = targetFilename.replace(/\.(bru|yml)$/, '');
  if (!validateName(filenameWithoutExt)) throw new Error('Target filename is invalid');
  const targetFormat = getCollectionFormat(operation.collectionPath);
  const finalFilename = `${filenameWithoutExt}.${targetFormat}`;
  const logicalTargetPathname = path.join(targetDirname, finalFilename);
  validatePathIsInsideCollection(logicalTargetPathname, {
    collectionPathname: operation.collectionPath,
    strictDescendant: true
  });
  const targetEntry = await pinNewCollectionEntry(operation.root, logicalTargetPathname);

  return {
    finalFilename,
    logicalTargetPathname,
    targetDirectory,
    targetEntry,
    targetFormat,
    targetPathname: targetEntry.realPath
  };
};

const isRegisteredTransientRoot = (transientRoot) => {
  if (!transientRoot) return false;
  if (isScratchCollectionPath(transientRoot)) return true;
  return Object.values(collectionWatcher.tempDirectoryMap || {}).some(
    (registeredPath) => path.relative(path.normalize(registeredPath), path.normalize(transientRoot)) === ''
  );
};

const normalizeWorkspaceReference = (context = {}, { required = false } = {}) => {
  if (typeof context === 'string') {
    context = context === 'default'
      ? { workspaceUid: 'default' }
      : { workspacePath: context };
  }
  if (context?.workspacePathname && context?.workspacePath
    && !samePath(context.workspacePathname, context.workspacePath)) {
    throw new Error('Workspace path references do not match');
  }
  const workspacePath = context?.workspacePathname ?? context?.workspacePath ?? context?.workspaceId ?? null;
  let workspaceUid = context?.workspaceUid ?? null;
  if (workspacePath === 'default') {
    if (workspaceUid && workspaceUid !== 'default') {
      throw new Error('Default workspace path does not match its UID');
    }
    workspaceUid = 'default';
  }
  if (workspacePath && workspacePath !== 'default') {
    const resolvedWorkspacePath = path.resolve(workspacePath);
    return {
      workspacePath: resolvedWorkspacePath,
      workspaceUid: workspaceUid || getWorkspaceUid(resolvedWorkspacePath)
    };
  }
  if (workspaceUid) return { workspaceUid };
  if (required) throw new Error('Workspace context is required');
  return null;
};

const normalizeSwitchGeneration = (switchGeneration) => {
  if (switchGeneration === undefined || switchGeneration === null) return null;
  if (!Number.isSafeInteger(switchGeneration) || switchGeneration < 0) {
    throw new Error('Workspace switch generation must be a non-negative safe integer');
  }
  return switchGeneration;
};

const getWorkspaceEventContext = (workspaceReference, capability = null, switchGeneration = null) => {
  return {
    workspacePathname: capability?.workspacePath || workspaceReference?.workspacePath || null,
    workspaceUid: capability?.workspaceUid || workspaceReference?.workspaceUid || null,
    switchGeneration: normalizeSwitchGeneration(switchGeneration)
  };
};

const assertCollectionIsPersistedInWorkspace = async (workspacePath, collectionPath) => {
  validateWorkspacePath(workspacePath);
  const workspaceRoot = await pinCollectionRoot(workspacePath);
  const workspaceConfig = await readPinnedWorkspaceConfig(workspaceRoot);
  const candidates = (workspaceConfig.collections || []).filter((entry) => {
    if (!entry?.path || typeof entry.path !== 'string') return false;
    const absolutePath = path.isAbsolute(entry.path)
      ? path.resolve(entry.path)
      : path.resolve(workspacePath, entry.path);
    return samePath(absolutePath, collectionPath);
  });
  if (candidates.length !== 1) {
    throw new Error(candidates.length === 0
      ? 'Collection is not registered in the selected workspace configuration'
      : 'Collection has duplicate entries in the selected workspace configuration');
  }

  const [workspaceCollectionPath] = candidates.map((entry) => (
    path.isAbsolute(entry.path) ? path.resolve(entry.path) : path.resolve(workspacePath, entry.path)
  ));
  const expectedRoot = await pinCollectionRoot(collectionPath);
  const configuredRoot = await pinCollectionRoot(workspaceCollectionPath);
  if (!samePath(expectedRoot.realPath, configuredRoot.realPath)
    || !sameEntryIdentity(expectedRoot.identity, configuredRoot.identity)) {
    throw new Error('Workspace collection entry resolves to a different filesystem identity');
  }
};

const assertWorkspaceReferenceIdentity = (workspaceReference) => {
  if (!workspaceReference.workspacePath) return workspaceReference;
  const resolvedWorkspacePath = path.resolve(workspaceReference.workspacePath);
  validateWorkspacePath(resolvedWorkspacePath);
  const actualWorkspaceUid = getWorkspaceUid(resolvedWorkspacePath);
  if (workspaceReference.workspaceUid && workspaceReference.workspaceUid !== actualWorkspaceUid) {
    throw new Error('Workspace UID does not match the authoritative workspace path');
  }
  return {
    ...workspaceReference,
    workspacePath: resolvedWorkspacePath,
    workspaceUid: actualWorkspaceUid
  };
};

const assertWorkspaceReferenceAuthority = async (collectionUid, collectionPath, workspaceReference) => {
  const verifiedCollectionPath = collectionPath || getVerifiedCollectionPath(collectionUid);
  if (workspaceReference.workspacePath) {
    const authoritativeReference = assertWorkspaceReferenceIdentity(workspaceReference);
    if (isScratchCollectionPath(verifiedCollectionPath)) {
      return resolveCollectionWorkspaceCapability(collectionUid, authoritativeReference);
    }
    await assertCollectionIsPersistedInWorkspace(authoritativeReference.workspacePath, verifiedCollectionPath);
    return null;
  }
  if (isScratchCollectionPath(verifiedCollectionPath)) {
    return resolveCollectionWorkspaceCapability(collectionUid, workspaceReference);
  }
  if (workspaceReference.workspaceUid === 'default') return null;
  throw new Error('Persistent named workspaces require an authoritative workspace path');
};

const registerVerifiedCollectionWorkspace = async (collectionUid, collectionPath, workspaceContext) => {
  const workspaceReference = normalizeWorkspaceReference(workspaceContext, { required: true });
  await assertWorkspaceReferenceAuthority(collectionUid, collectionPath, workspaceReference);
  const capability = registerCollectionWorkspace(collectionUid, workspaceReference);
  selectCollectionWorkspace(collectionUid, capability);
  return { capability, workspaceReference };
};

const resolveCollectionWorkspace = async (collectionUid, workspaceContext = null) => {
  if (workspaceContext) {
    const workspaceReference = normalizeWorkspaceReference(workspaceContext, { required: true });
    await assertWorkspaceReferenceAuthority(collectionUid, null, workspaceReference);
    const capability = resolveCollectionWorkspaceCapability(collectionUid, workspaceReference);
    return { capability, workspaceReference };
  }
  const capability = getCollectionWorkspace(collectionUid);
  if (!capability) throw new Error('Workspace context has not been explicitly selected');
  const workspaceReference = capability.workspacePath
    ? { workspacePath: capability.workspacePath, workspaceUid: capability.workspaceUid || undefined }
    : { workspaceUid: capability.workspaceUid };
  await assertWorkspaceReferenceAuthority(collectionUid, null, workspaceReference);
  return {
    capability,
    workspaceReference
  };
};

const pruneTransientSaveTokens = () => {
  const now = Date.now();
  for (const [token, record] of transientSaveTokens.entries()) {
    if (record.expiresAt <= now) transientSaveTokens.delete(token);
  }
};

const issueTransientSaveToken = ({ operation, target, workspaceCapability }) => {
  pruneTransientSaveTokens();
  if (transientSaveTokens.size >= MAX_TRANSIENT_SAVE_TOKENS) {
    throw new Error('Too many transient save validations are pending');
  }
  const operationSnapshot = reassertCollectionOperation(operation.operationToken);
  const token = randomUUID();
  transientSaveTokens.set(token, Object.freeze({
    collectionPath: operation.collectionPath,
    collectionUid: operation.collectionUid,
    directoryIdentity: target.targetDirectory.identity,
    directoryPath: target.targetDirectory.logicalPath,
    expiresAt: Date.now() + TRANSIENT_SAVE_TOKEN_TTL_MS,
    filename: target.finalFilename,
    generation: operationSnapshot.generation,
    logicalTargetPathname: target.logicalTargetPathname,
    targetFormat: target.targetFormat,
    workspaceCapability
  }));
  return token;
};

const consumeTransientSaveToken = async ({ token, operation, targetDirname, targetFilename, workspaceCapability }) => {
  if (typeof token !== 'string' || !token) throw new Error('Transient save validation token is required');
  pruneTransientSaveTokens();
  const record = transientSaveTokens.get(token);
  if (!record) throw new Error('Transient save validation token is invalid or has already been used');
  transientSaveTokens.delete(token);

  const operationSnapshot = reassertCollectionOperation(operation.operationToken);
  const filenameWithoutExt = targetFilename.replace(/\.(bru|yml)$/, '');
  const normalizedFilename = `${filenameWithoutExt}.${record.targetFormat}`;
  if (record.collectionUid !== operation.collectionUid
    || !samePath(record.collectionPath, operation.collectionPath)
    || record.generation !== operationSnapshot.generation
    || !samePath(record.directoryPath, targetDirname)
    || record.filename !== normalizedFilename
    || record.workspaceCapability !== workspaceCapability) {
    throw new Error('Transient save validation token does not match the current target');
  }

  const currentDirectoryIdentity = await readEntryIdentity(record.directoryPath, 'directory');
  if (!sameEntryIdentity(currentDirectoryIdentity, record.directoryIdentity)) {
    throw new Error('Transient save target directory changed after validation');
  }
  return record;
};

const resolveEnvironmentFilePath = (collectionPathname, environmentName, format) => {
  validatePathIsInsideCollection(collectionPathname);

  const envDirPath = path.join(collectionPathname, 'environments');
  const envFilePath = path.join(envDirPath, `${environmentName}.${format}`);

  if (path.dirname(path.resolve(envFilePath)) !== path.resolve(envDirPath)) {
    throw new Error(`environment: ${environmentName} is not a valid environment name`);
  }

  return envFilePath;
};

const registerRendererEventHandlers = (mainWindow, watcher, workspaceConfigCoordinator = null) => {
  const addCollectionToWorkspaceObserved = workspaceConfigCoordinator
    ? (...args) => workspaceConfigCoordinator.addCollectionToWorkspace(...args)
    : addCollectionToWorkspace;
  const removeCollectionFromWorkspaceObserved = workspaceConfigCoordinator
    ? (...args) => workspaceConfigCoordinator.removeCollectionFromWorkspace(...args)
    : removeCollectionFromWorkspace;
  const writeWorkspaceFileAtomicObserved = workspaceConfigCoordinator
    ? (...args) => workspaceConfigCoordinator.writeWorkspaceFileAtomic(...args)
    : writeWorkspaceFileAtomic;
  const withWorkspaceConfigTransactionObserved = workspaceConfigCoordinator
    ? (...args) => workspaceConfigCoordinator.withWorkspaceConfigTransaction(...args)
    : withWorkspaceConfigTransaction;
  const zipImportGrants = new Map();

  const pruneZipImportGrants = () => {
    const now = Date.now();
    for (const [grant, record] of zipImportGrants.entries()) {
      if (record.expiresAt <= now) zipImportGrants.delete(grant);
    }
  };

  const resolveZipImportWorkspaceAuthority = (context) => {
    const workspaceReference = normalizeWorkspaceReference(context, { required: true });
    const authoritativeReference = assertWorkspaceReferenceIdentity(workspaceReference);
    if (!authoritativeReference.workspacePath && authoritativeReference.workspaceUid !== 'default') {
      throw new Error('ZIP imports into named workspaces require an authoritative workspace path');
    }
    return {
      workspaceCapability: createWorkspaceCapability(authoritativeReference),
      workspaceReference: Object.freeze(authoritativeReference)
    };
  };

  const assertZipImportWorkspaceAuthority = (record) => {
    if (createWorkspaceCapability(record.workspaceCapability) !== record.workspaceCapability) {
      throw new Error('ZIP import workspace capability changed after the grant was issued');
    }
  };

  const issueZipImportGrant = ({
    archivePath,
    archiveSnapshot,
    destinationRoot,
    switchGeneration,
    workspaceCapability,
    workspaceReference
  }) => {
    pruneZipImportGrants();
    if (zipImportGrants.size >= MAX_ZIP_IMPORT_GRANTS) {
      throw new Error('Too many ZIP import grants are pending');
    }
    const importGrant = randomUUID();
    zipImportGrants.set(importGrant, Object.freeze({
      archivePath,
      archiveSnapshot,
      destinationRoot: Object.freeze({ ...destinationRoot }),
      expiresAt: Date.now() + ZIP_IMPORT_GRANT_TTL_MS,
      switchGeneration,
      workspaceCapability,
      workspaceReference
    }));
    return importGrant;
  };

  const parseZipImportInvocation = (archivePathOrRequest, destinationPath, options) => {
    if (archivePathOrRequest && typeof archivePathOrRequest === 'object' && !Array.isArray(archivePathOrRequest)) {
      return {
        archivePath: archivePathOrRequest.zipFilePath ?? archivePathOrRequest.archivePath ?? null,
        destinationPath: archivePathOrRequest.collectionLocation
          ?? archivePathOrRequest.destinationParent
          ?? null,
        importGrant: archivePathOrRequest.importGrant,
        workspaceContext: archivePathOrRequest
      };
    }
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      return {
        archivePath: archivePathOrRequest,
        destinationPath,
        importGrant: null,
        workspaceContext: {}
      };
    }
    return {
      archivePath: archivePathOrRequest,
      destinationPath,
      importGrant: options.importGrant,
      workspaceContext: options
    };
  };

  const consumeZipImportGrant = async (invocation) => {
    if (typeof invocation.importGrant !== 'string' || !invocation.importGrant) {
      throw new Error('A valid ZIP import grant is required');
    }
    const record = zipImportGrants.get(invocation.importGrant);
    if (!record) throw new Error('ZIP import grant is invalid or has already been used');
    zipImportGrants.delete(invocation.importGrant);
    pruneZipImportGrants();

    if (record.expiresAt <= Date.now()) throw new Error('ZIP import grant has expired');
    if (invocation.archivePath !== null
      && (typeof invocation.archivePath !== 'string'
        || !samePath(invocation.archivePath, record.archivePath))) {
      throw new Error('ZIP import grant does not match the selected archive');
    }
    if (invocation.destinationPath !== null
      && (typeof invocation.destinationPath !== 'string'
        || !samePath(invocation.destinationPath, record.destinationRoot.logicalPath))) {
      throw new Error('ZIP import grant does not match the selected destination parent');
    }

    const { workspaceCapability } = resolveZipImportWorkspaceAuthority(invocation.workspaceContext);
    const switchGeneration = normalizeSwitchGeneration(invocation.workspaceContext.switchGeneration);
    if (workspaceCapability !== record.workspaceCapability
      || switchGeneration !== record.switchGeneration) {
      throw new Error('ZIP import grant does not match the current workspace');
    }

    assertZipImportWorkspaceAuthority(record);
    await assertZipFileSnapshot(record.archivePath, record.archiveSnapshot);
    try {
      await assertPinnedCollectionRoot(record.destinationRoot);
    } catch (error) {
      throw new Error('ZIP import destination parent changed after the grant was issued', { cause: error });
    }
    return record;
  };

  const invalidateRendererMount = (
    channel,
    collectionPath,
    collectionUid,
    workspacePathname,
    workspaceUid = null,
    switchGeneration = null
  ) => {
    mainWindow?.webContents.send(channel, {
      collectionUid,
      collectionPathname: collectionPath,
      workspacePathname,
      workspaceUid,
      switchGeneration: normalizeSwitchGeneration(switchGeneration)
    });
  };

  const teardownCollectionMount = async (collectionPath, collectionUid, {
    backendToken = null,
    generation = null,
    retry = false,
    workspacePathname,
    workspaceUid = null,
    switchGeneration = collectionEventContexts.get(collectionUid)?.switchGeneration ?? null,
    mountBackend = 'any'
  } = {}) => {
    const teardown = beginCollectionTeardown(collectionPath, collectionUid, retry, {
      backendToken,
      generation
    });
    if (!teardown) return null;
    try {
      await waitForCollectionOperations(teardown);
      if (!retry) {
        invalidateRendererMount(
          'main:collection-mount-invalidated',
          collectionPath,
          collectionUid,
          workspacePathname,
          workspaceUid,
          switchGeneration
        );
      }
      const managerUnmounted = mountBackend === 'v1'
        ? false
        : await require('./mount').unmount(collectionUid);
      if (mountBackend === 'v2' && !managerUnmounted) {
        const error = new Error('Mounted v2 collection resources are unavailable');
        error.cleanupFailed = true;
        throw error;
      }
      if (mountBackend !== 'v2' && !managerUnmounted && watcher && mainWindow) {
        await watcher.removeWatcher(collectionPath, mainWindow, collectionUid);
      }
      completeCollectionTeardown(teardown);
      collectionMountAuthorities.delete(collectionUid);
      return teardown;
    } catch (error) {
      failCollectionTeardown(teardown);
      throw error;
    } finally {
      getWsClient()?.closeForCollection(collectionUid);
    }
  };

  const requestCollectionWatcherRecovery = async ({
    collectionPath,
    collectionUid,
    workspacePathname,
    workspaceUid = null,
    switchGeneration = collectionEventContexts.get(collectionUid)?.switchGeneration ?? null
  }) => {
    let completedTeardown;
    try {
      completedTeardown = await teardownCollectionMount(collectionPath, collectionUid, {
        retry: true,
        workspacePathname,
        workspaceUid,
        switchGeneration
      });
      if (!completedTeardown) throw new Error('Collection teardown authorization is stale');
    } catch (error) {
      invalidateRendererMount(
        'main:collection-watcher-recovery-failed',
        collectionPath,
        collectionUid,
        workspacePathname,
        workspaceUid,
        switchGeneration
      );
      throw error;
    }
    if (!watcher || !mainWindow || !pathEntryExists(collectionPath)) {
      throw new Error('Collection watcher recovery resources are unavailable');
    }
    allowCollectionRemount(collectionPath, collectionUid, completedTeardown);
    await recoverCollectionBeforeRead(mainWindow, collectionPath);
    const recoveryRoot = await pinCollectionRoot(collectionPath, collectionUid, ['authorized']);
    const recoveryConfig = await readPinnedCollectionConfig(recoveryRoot);
    const workspaceReference = normalizeWorkspaceReference({ workspacePathname, workspaceUid });
    if (workspaceReference) {
      await assertWorkspaceReferenceAuthority(collectionUid, collectionPath, workspaceReference);
      const capability = resolveCollectionWorkspaceCapability(collectionUid, workspaceReference);
      selectCollectionWorkspace(collectionUid, capability);
    }
    mainWindow.webContents.send('main:collection-watcher-recovery-required', {
      collectionUid,
      collectionPathname: collectionPath,
      brunoConfig: recoveryConfig,
      workspacePathname,
      workspaceUid,
      switchGeneration: normalizeSwitchGeneration(switchGeneration)
    });
  };

  const emitCollectionOpened = (collectionPath, collectionUid, brunoConfig, options = {}) => {
    const eventOptions = {
      silent: Boolean(options.silent),
      workspacePathname: options.workspacePathname || null,
      workspaceUid: options.workspaceUid || null,
      switchGeneration: normalizeSwitchGeneration(options.switchGeneration)
    };
    collectionEventContexts.set(collectionUid, Object.freeze({
      workspacePathname: eventOptions.workspacePathname,
      workspaceUid: eventOptions.workspaceUid,
      switchGeneration: eventOptions.switchGeneration
    }));
    mainWindow.webContents.send(
      'main:collection-opened',
      collectionPath,
      collectionUid,
      brunoConfig,
      eventOptions
    );
    ipcMain.emit(
      'main:collection-opened',
      mainWindow,
      collectionPath,
      collectionUid,
      brunoConfig,
      eventOptions
    );
  };

  const openAuthorizedCollection = async (collectionPathname, options = {}) => {
    const collectionPath = path.resolve(collectionPathname);
    const switchGeneration = normalizeSwitchGeneration(options.switchGeneration);
    const workspaceReference = normalizeWorkspaceReference({
      workspacePath: options.workspacePath,
      workspacePathname: options.workspacePathname,
      workspaceUid: options.workspaceUid
    });
    const result = await openCollection(mainWindow, watcher, collectionPath, {
      dontSendDisplayErrors: Boolean(options.dontSendDisplayErrors),
      silent: Boolean(options.silent),
      switchGeneration,
      workspacePath: workspaceReference?.workspacePath ?? null,
      workspaceUid: workspaceReference?.workspaceUid ?? null
    });
    if (result.opened) {
      collectionEventContexts.set(result.uid, Object.freeze({
        workspacePathname: workspaceReference?.workspacePath || null,
        workspaceUid: workspaceReference?.workspaceUid || null,
        switchGeneration
      }));
    }
    return result;
  };

  const getWorkspaceCollectionAbsolutePath = (workspacePath, collection) => {
    if (!collection?.path) return null;
    return path.resolve(workspacePath, collection.path);
  };

  const addCollectionToWorkspaceTracked = async (workspacePath, collectionEntry, collectionPath) => {
    try {
      return await addCollectionToWorkspaceObserved(workspacePath, collectionEntry);
    } catch (error) {
      let matches;
      try {
        const workspaceRoot = await pinCollectionRoot(workspacePath);
        const workspaceConfig = await readPinnedWorkspaceConfig(workspaceRoot);
        matches = (workspaceConfig.collections || []).filter((entry) => {
          const absolutePath = getWorkspaceCollectionAbsolutePath(workspacePath, entry);
          return absolutePath && samePath(absolutePath, collectionPath);
        }).length;
      } catch (verificationError) {
        const failure = new AggregateError(
          [error, verificationError],
          'Workspace collection entry write failed and its commit state is unknown'
        );
        failure.workspaceEntryCommitUnknown = true;
        throw failure;
      }
      if (matches === 0) throw error;
      const failure = matches === 1
        ? error
        : new AggregateError(
          [error, new Error('workspace.yml contains duplicate entries for the new collection')],
          'Workspace collection entry write failed with an ambiguous committed state'
        );
      failure.workspaceEntryCommitted = true;
      throw failure;
    }
  };

  const addNewCollectionToWorkspace = async (workspacePath, collectionEntry, collectionPath) => (
    withWorkspaceConfigTransactionObserved(workspacePath, async ({ initialSnapshot, readSnapshot, writeContent }) => {
      const collections = Array.isArray(initialSnapshot.config.collections)
        ? initialSnapshot.config.collections
        : [];
      const matches = collections.filter((entry) => {
        const absolutePath = getWorkspaceCollectionAbsolutePath(workspacePath, entry);
        return absolutePath && samePath(absolutePath, collectionPath);
      });
      if (matches.length > 0) {
        throw new Error(matches.length === 1
          ? 'The workspace already contains an entry for the new collection'
          : 'The workspace contains duplicate entries for the new collection');
      }

      const normalizedEntry = normalizeCollectionEntry(workspacePath, collectionEntry);
      const content = generateYamlContent({
        ...initialSnapshot.config,
        collections: [...collections, normalizedEntry]
      });
      const rollbackRecord = {
        collectionPath,
        committedRevision: null,
        entry: normalizedEntry,
        originalContent: initialSnapshot.content,
        workspacePath
      };

      try {
        const committed = await writeContent(content, initialSnapshot.revision);
        rollbackRecord.committedRevision = committed.revision;
        return rollbackRecord;
      } catch (error) {
        try {
          const currentSnapshot = readSnapshot();
          if (currentSnapshot.content === content) {
            rollbackRecord.committedRevision = currentSnapshot.revision;
            error.workspaceEntryRollbackRecord = rollbackRecord;
          } else if (currentSnapshot.revision !== initialSnapshot.revision) {
            error.workspaceEntryCommitUnknown = true;
          }
        } catch (verificationError) {
          const failure = new AggregateError(
            [error, verificationError],
            'Workspace collection entry write failed and its commit state is unknown'
          );
          failure.workspaceEntryCommitUnknown = true;
          throw failure;
        }
        throw error;
      }
    })
  );

  const rollbackNewCollectionWorkspaceEntry = async (record) => (
    withWorkspaceConfigTransactionObserved(record.workspacePath, async ({ initialSnapshot, writeConfig, writeContent }) => {
      const collections = Array.isArray(initialSnapshot.config.collections)
        ? initialSnapshot.config.collections
        : [];
      const matchingIndexes = collections
        .map((entry, index) => {
          const absolutePath = getWorkspaceCollectionAbsolutePath(record.workspacePath, entry);
          return absolutePath && samePath(absolutePath, record.collectionPath) ? index : -1;
        })
        .filter((index) => index !== -1);
      if (matchingIndexes.length !== 1) {
        throw new Error(matchingIndexes.length === 0
          ? 'Created workspace entry disappeared before rollback'
          : 'Created workspace entry became ambiguous before rollback');
      }

      if (initialSnapshot.revision === record.committedRevision) {
        await writeContent(record.originalContent, initialSnapshot.revision);
        return;
      }

      const matchingIndex = matchingIndexes[0];
      if (!isDeepStrictEqual(collections[matchingIndex], record.entry)) {
        throw new Error('Created workspace entry changed before rollback');
      }
      await writeConfig({
        ...initialSnapshot.config,
        collections: collections.filter((entry, index) => index !== matchingIndex)
      }, initialSnapshot.revision);
    })
  );

  const replaceWorkspaceCollectionEntry = (workspacePath, config, oldPath, newPath, collectionName) => {
    const collections = Array.isArray(config.collections) ? config.collections : [];
    const matchingIndexes = collections
      .map((collection, index) => {
        const absolutePath = getWorkspaceCollectionAbsolutePath(workspacePath, collection);
        return absolutePath && samePath(absolutePath, oldPath) ? index : -1;
      })
      .filter((index) => index !== -1);
    if (matchingIndexes.length !== 1) {
      throw new Error(
        matchingIndexes.length === 0
          ? 'The collection workspace entry is stale or missing'
          : 'The workspace contains duplicate entries for the collection'
      );
    }
    const oldIndex = matchingIndexes[0];
    if (collections.some((collection, index) => {
      const absolutePath = getWorkspaceCollectionAbsolutePath(workspacePath, collection);
      return index !== oldIndex && absolutePath && samePath(absolutePath, newPath);
    })) {
      throw new Error('The workspace already contains an entry for the move destination');
    }
    const existingEntry = collections[oldIndex];
    const replacement = normalizeCollectionEntry(workspacePath, {
      ...existingEntry,
      name: collectionName || existingEntry.name,
      path: newPath
    });
    const updatedCollections = [...collections];
    updatedCollections[oldIndex] = replacement;
    return {
      ...config,
      collections: updatedCollections
    };
  };

  const getMoveSurvivingPath = async (sourcePath, destinationPath) => {
    const [sourceStats, destinationStats] = await Promise.all([
      fs.promises.lstat(sourcePath).catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error)),
      fs.promises.lstat(destinationPath).catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error))
    ]);
    if (sourceStats?.isDirectory() && !destinationStats) return sourcePath;
    if (destinationStats?.isDirectory() && !sourceStats) return destinationPath;
    if (!sourceStats && !destinationStats) return null;
    throw new Error('Collection move recovery is ambiguous because both source and destination exist');
  };

  const annotateMoveFailure = (error, survivingPath, message) => {
    const failure = error instanceof Error ? error : new Error(String(error));
    failure.survivingPath = survivingPath;
    if (message) failure.message = `${message}: ${failure.message}`;
    if (survivingPath) failure.message = `${failure.message} (surviving path: ${survivingPath})`;
    return failure;
  };

  // create collection
  ipcMain.handle(
    'renderer:create-collection',
    async (event, collectionName, collectionFolderName, collectionLocation, options = {}) => {
      let dirPath;
      let uid;
      let createdDirectory = false;
      let workspaceCapability = null;
      let workspaceEntryRollbackRecord = null;
      let workspaceEntryCommitUnknown = false;
      let workspaceReference = null;
      let authorizedRoot = null;
      const createdFiles = [];
      try {
        const switchGeneration = normalizeSwitchGeneration(options.switchGeneration);
        const format = options.format || DEFAULT_COLLECTION_FORMAT;
        collectionFolderName = sanitizeName(collectionFolderName);
        dirPath = path.resolve(collectionLocation, collectionFolderName);
        if (fs.existsSync(dirPath) && await directoryHasEntries(dirPath)) {
          throw new Error(`collection: ${dirPath} already exists and is not empty`);
        }

        if (!validateName(path.basename(dirPath))) {
          throw new Error(`collection: invalid pathname - ${dirPath}`);
        }

        if (!fs.existsSync(dirPath)) {
          await createDirectory(dirPath);
          createdDirectory = true;
        }

        uid = generateCollectionUid(dirPath);
        authorizeCollectionSession(dirPath, uid);
        authorizedRoot = await pinCollectionRoot(dirPath, uid, ['authorized']);
        let brunoConfig = {
          version: '1',
          name: collectionName,
          type: 'collection',
          ignore: ['node_modules', '.git']
        };

        if (format === 'yml') {
          const collectionRoot = {
            meta: {
              name: collectionName
            }
          };
          brunoConfig = {
            opencollection: '1.0.0',
            name: collectionName,
            type: 'collection',
            ignore: ['node_modules', '.git']
          };
          const content = stringifyCollection(collectionRoot, brunoConfig, { format });
          const configPath = path.join(dirPath, 'opencollection.yml');
          createdFiles.push(await writePinnedNewFile(authorizedRoot, configPath, content));
        } else if (format === 'bru') {
          const content = await stringifyJson(brunoConfig);
          const configPath = path.join(dirPath, 'bruno.json');
          createdFiles.push(await writePinnedNewFile(authorizedRoot, configPath, content));
        } else {
          throw new Error(`Invalid format: ${format}`);
        }

        const gitignorePath = path.join(dirPath, '.gitignore');
        createdFiles.push(await writePinnedNewFile(authorizedRoot, gitignorePath, DEFAULT_GITIGNORE));

        await recoverCollectionBeforeRead(mainWindow, dirPath);

        workspaceReference = normalizeWorkspaceReference({
          workspaceId: options.workspaceId,
          workspacePath: options.workspacePath,
          workspaceUid: options.workspaceUid
        });
        if (workspaceReference?.workspacePath) {
          workspaceReference = assertWorkspaceReferenceIdentity(workspaceReference);
          try {
            workspaceEntryRollbackRecord = await addNewCollectionToWorkspace(
              workspaceReference.workspacePath,
              {
                name: collectionName,
                path: dirPath
              },
              dirPath
            );
          } catch (error) {
            workspaceEntryRollbackRecord = error.workspaceEntryRollbackRecord || null;
            workspaceEntryCommitUnknown = Boolean(error.workspaceEntryCommitUnknown);
            throw error;
          }
        }
        if (workspaceReference) {
          const registered = await registerVerifiedCollectionWorkspace(uid, dirPath, workspaceReference);
          workspaceCapability = registered.capability;
        }

        let persistedConfig = await readPinnedCollectionConfig(authorizedRoot);
        persistedConfig = await transformBrunoConfigAfterRead(persistedConfig, dirPath);

        const { size, filesCount } = await getPinnedCollectionStats(authorizedRoot);
        persistedConfig.size = size;
        persistedConfig.filesCount = filesCount;

        emitCollectionOpened(dirPath, uid, persistedConfig, {
          ...getWorkspaceEventContext(workspaceReference, workspaceCapability, switchGeneration)
        });
      } catch (error) {
        const rollbackErrors = [];
        let preserveCollection = false;
        if (workspaceEntryCommitUnknown) preserveCollection = true;
        if (workspaceCapability && uid) {
          try {
            unregisterCollectionWorkspace(uid, workspaceCapability);
          } catch (rollbackError) {
            preserveCollection = true;
            rollbackErrors.push(rollbackError);
          }
        }
        if (workspaceEntryRollbackRecord) {
          try {
            await rollbackNewCollectionWorkspaceEntry(workspaceEntryRollbackRecord);
          } catch (rollbackError) {
            preserveCollection = true;
            rollbackErrors.push(rollbackError);
          }
        }
        if (uid && getCollectionSession(uid)) {
          try {
            unregisterCollectionSession(dirPath, uid);
            forgetCollectionPrivateContext(uid);
          } catch (rollbackError) {
            preserveCollection = true;
            rollbackErrors.push(rollbackError);
          }
        }
        if (!preserveCollection) {
          for (const file of createdFiles.reverse()) {
            try {
              await assertEntryIdentity(file.path, file.identity, 'file');
              await unlinkFileWithRetry(file.path);
            } catch (rollbackError) {
              if (rollbackError.code !== 'ENOENT') rollbackErrors.push(rollbackError);
            }
          }
          if (createdDirectory && dirPath) {
            try {
              await removeDirectoryWithRetry(dirPath);
            } catch (rollbackError) {
              rollbackErrors.push(rollbackError);
            }
          }
        }
        if (rollbackErrors.length) {
          const rollbackFailure = new AggregateError(
            [error, ...rollbackErrors],
            'Collection creation failed and rollback was incomplete'
          );
          throw annotateMoveFailure(rollbackFailure, pathEntryExists(dirPath) ? dirPath : null);
        }
        throw error;
      }
    }
  );
  // clone collection
  ipcMain.handle(
    'renderer:clone-collection',
    async (event, collectionName, collectionFolderName, collectionLocation, previousPath, options = {}) => {
      collectionFolderName = sanitizeName(collectionFolderName);
      const dirPath = path.resolve(collectionLocation, collectionFolderName);
      if (fs.existsSync(dirPath)) {
        throw new Error(`collection: ${dirPath} already exists`);
      }

      if (!validateName(path.basename(dirPath))) {
        throw new Error(`collection: invalid pathname - ${dirPath}`);
      }

      const sourcePath = path.resolve(previousPath);
      const sourceUid = generateCollectionUid(sourcePath);
      const switchGeneration = normalizeSwitchGeneration(
        options.switchGeneration ?? collectionEventContexts.get(sourceUid)?.switchGeneration
      );
      let uid;
      let destinationAuthorized = false;
      let workspaceCapability = null;
      let workspaceEntryAdded = false;
      let workspaceReference = null;
      let destinationRoot = null;
      try {
        await withMountedCollectionOperation(sourcePath, { collectionPathname: sourcePath }, async (operation) => {
          await recoverCollectionBeforeRead(mainWindow, sourcePath);
          await assertCollectionMutationCommit(operation);
          const format = getCollectionFormat(sourcePath);
          await createDirectory(dirPath);
          uid = generateCollectionUid(dirPath);
          authorizeCollectionSession(dirPath, uid);
          destinationAuthorized = true;
          destinationRoot = await pinCollectionRoot(dirPath, uid, ['authorized']);
          let brunoConfig;

          if (format === 'yml') {
            const configFilePath = path.join(sourcePath, 'opencollection.yml');
            const configEntry = await pinExistingCollectionEntry(operation.root, configFilePath, 'file');
            const { brunoConfig: parsedBrunoConfig, collectionRoot } = parseCollection(
              await readPinnedFile(configEntry),
              { format }
            );
            brunoConfig = parsedBrunoConfig;
            brunoConfig.name = collectionName;
            await writePinnedNewFile(
              destinationRoot,
              path.join(dirPath, 'opencollection.yml'),
              stringifyCollection(collectionRoot, brunoConfig, { format })
            );
          } else if (format === 'bru') {
            const configFilePath = path.join(sourcePath, 'bruno.json');
            const configEntry = await pinExistingCollectionEntry(operation.root, configFilePath, 'file');
            brunoConfig = JSON.parse(await readPinnedFile(configEntry));
            brunoConfig.name = collectionName;
            await writePinnedNewFile(
              destinationRoot,
              path.join(dirPath, 'bruno.json'),
              await stringifyJson(brunoConfig)
            );
          } else {
            throw new Error(`Invalid collection format: ${format}`);
          }

          for (const sourceFilePath of await listPinnedRequestFiles(operation.root, format)) {
            const relativePath = path.relative(sourcePath, sourceFilePath);
            const isRootConfigFile = ['opencollection.yml', 'bruno.json'].includes(path.basename(sourceFilePath))
              && samePath(path.dirname(sourceFilePath), sourcePath);
            if (isRootConfigFile) continue;
            const sourceEntry = await pinExistingCollectionEntry(operation.root, sourceFilePath, 'file');
            const newFilePath = path.join(dirPath, relativePath);
            await ensurePinnedDirectoryPath(destinationRoot, path.dirname(newFilePath));
            await writePinnedNewFile(destinationRoot, newFilePath, await readPinnedFile(sourceEntry));
          }

          const sourceCapability = getCollectionWorkspace(sourceUid);
          if (sourceCapability) {
            workspaceReference = sourceCapability.workspacePath
              ? { workspacePath: sourceCapability.workspacePath, workspaceUid: sourceCapability.workspaceUid || undefined }
              : { workspaceUid: sourceCapability.workspaceUid };
            if (workspaceReference.workspacePath) {
              try {
                await addCollectionToWorkspaceTracked(
                  workspaceReference.workspacePath,
                  normalizeCollectionEntry(workspaceReference.workspacePath, {
                    name: collectionName,
                    path: dirPath
                  }),
                  dirPath
                );
                workspaceEntryAdded = true;
              } catch (error) {
                workspaceEntryAdded = Boolean(error.workspaceEntryCommitted || error.workspaceEntryCommitUnknown);
                throw error;
              }
            }
            const registered = await registerVerifiedCollectionWorkspace(uid, dirPath, workspaceReference);
            workspaceCapability = registered.capability;
          }

          await recoverCollectionBeforeRead(mainWindow, dirPath);
          const { size, filesCount } = await getPinnedCollectionStats(destinationRoot);
          brunoConfig.size = size;
          brunoConfig.filesCount = filesCount;
          emitCollectionOpened(dirPath, uid, brunoConfig, {
            ...getWorkspaceEventContext(workspaceReference, workspaceCapability, switchGeneration)
          });
        });
      } catch (error) {
        const rollbackErrors = [];
        let preserveCollection = false;
        if (workspaceCapability && uid) {
          try {
            unregisterCollectionWorkspace(uid, workspaceCapability);
          } catch (rollbackError) {
            preserveCollection = true;
            rollbackErrors.push(rollbackError);
          }
        }
        if (workspaceEntryAdded && workspaceReference?.workspacePath) {
          try {
            const result = await removeCollectionFromWorkspaceObserved(workspaceReference.workspacePath, dirPath);
            if (!result.removedCollection) throw new Error('Clone workspace entry disappeared before rollback');
          } catch (rollbackError) {
            preserveCollection = true;
            rollbackErrors.push(rollbackError);
          }
        }
        if (destinationAuthorized) {
          try {
            unregisterCollectionSession(dirPath, uid);
            forgetCollectionPrivateContext(uid);
          } catch (rollbackError) {
            preserveCollection = true;
            rollbackErrors.push(rollbackError);
          }
        }
        if (!preserveCollection) {
          try {
            await removeDirectoryWithRetry(dirPath, { recursive: true });
          } catch (rollbackError) {
            if (rollbackError.code !== 'ENOENT') rollbackErrors.push(rollbackError);
          }
        }
        if (rollbackErrors.length) {
          const rollbackFailure = new AggregateError(
            [error, ...rollbackErrors],
            'Collection clone failed and rollback was incomplete'
          );
          throw annotateMoveFailure(rollbackFailure, pathEntryExists(dirPath) ? dirPath : null);
        }
        throw error;
      }
    }
  );

  // move an external collection into the workspace's directory
  ipcMain.handle(
    'renderer:move-collection-to-workspace',
    async (event, { workspacePath, collectionPath, collectionUid, collectionName, switchGeneration = null }) => {
      if (!workspacePath || !collectionPath || !collectionUid) {
        throw new Error('Workspace path, collection path, and collection UID are required');
      }
      const resolvedWorkspacePath = path.resolve(workspacePath);
      const normalizedSwitchGeneration = normalizeSwitchGeneration(switchGeneration);
      const sourcePath = path.resolve(collectionPath);
      assertCollectionSession(sourcePath, collectionUid, ['mounted']);
      const sourceRoot = await pinCollectionRoot(sourcePath, collectionUid);
      await assertWorkspaceReferenceAuthority(collectionUid, sourcePath, {
        workspacePath: resolvedWorkspacePath,
        workspaceUid: getWorkspaceUid(resolvedWorkspacePath)
      });
      const workspaceCapability = resolveCollectionWorkspaceCapability(collectionUid, {
        workspacePath: resolvedWorkspacePath
      });
      const workspaceUid = workspaceCapability.workspaceUid || getWorkspaceUid(resolvedWorkspacePath);

      return withLock(getWorkspaceLockKey(resolvedWorkspacePath), async () => {
        validateWorkspacePath(resolvedWorkspacePath);
        const workspaceRoot = await pinCollectionRoot(resolvedWorkspacePath);
        const collectionsDir = path.join(resolvedWorkspacePath, 'collections');
        await assertNoLinkedComponents(workspaceRoot.logicalPath, collectionsDir, { allowMissingLeaf: true });
        if (pathEntryExists(collectionsDir)) {
          await pinExistingCollectionEntry(workspaceRoot, collectionsDir, 'directory');
        }

        let folderName = sanitizeName(path.basename(sourcePath));
        if (!validateName(folderName)) throw new Error('Collection move destination has an invalid name');
        let suffix = 1;
        while (pathEntryExists(path.join(collectionsDir, folderName))) {
          folderName = sanitizeName(`${path.basename(sourcePath)}-${suffix++}`);
          if (!validateName(folderName)) throw new Error('Unable to create a valid collection move destination');
        }
        const newPath = path.join(collectionsDir, folderName);
        if (samePath(sourcePath, newPath)) throw new Error('Collection is already inside the workspace');

        const workspaceConfig = await readPinnedWorkspaceConfig(workspaceRoot);
        const updatedWorkspaceConfig = replaceWorkspaceCollectionEntry(
          resolvedWorkspacePath,
          workspaceConfig,
          sourcePath,
          newPath,
          collectionName
        );
        let watcherStopped = false;
        let requestUidsMoved = false;
        let configCommitted = false;
        let commitWarning = null;
        let createdCollectionsDirectoryIdentity = null;

        try {
          await assertPinnedCollectionRoot(sourceRoot, collectionUid);
          await teardownCollectionMount(sourcePath, collectionUid, {
            workspacePathname: resolvedWorkspacePath,
            workspaceUid,
            switchGeneration: normalizedSwitchGeneration
          });
          watcherStopped = true;
          assertCollectionSession(sourcePath, collectionUid, ['detached']);

          if (!pathEntryExists(collectionsDir)) {
            const collectionsTarget = await pinNewCollectionEntry(workspaceRoot, collectionsDir);
            await assertPinnedCollectionRoot(workspaceRoot);
            await assertPinnedParent(collectionsTarget);
            await fs.promises.mkdir(collectionsTarget.realPath);
            createdCollectionsDirectoryIdentity = await readEntryIdentity(collectionsTarget.realPath, 'directory');
          }
          await pinExistingCollectionEntry(workspaceRoot, collectionsDir, 'directory');

          try {
            await moveCollectionDirectory(sourcePath, newPath);
          } catch (error) {
            if (!error.recoveryJournalPath) throw error;
            try {
              await moveCollectionDirectory(sourcePath, newPath);
            } catch (recoveryError) {
              throw new AggregateError([error, recoveryError], 'Collection directory move and journal recovery failed');
            }
          }
          moveRequestUidsUnderPath(sourcePath, newPath);
          requestUidsMoved = true;

          try {
            await writeWorkspaceFileAtomicObserved(resolvedWorkspacePath, generateYamlContent(updatedWorkspaceConfig));
            configCommitted = true;
          } catch (error) {
            const currentWorkspaceRoot = await pinCollectionRoot(resolvedWorkspacePath);
            const currentConfig = await readPinnedWorkspaceConfig(currentWorkspaceRoot);
            const oldMatches = (currentConfig.collections || []).filter((collection) => {
              const absolutePath = getWorkspaceCollectionAbsolutePath(resolvedWorkspacePath, collection);
              return absolutePath && samePath(absolutePath, sourcePath);
            }).length;
            const newMatches = (currentConfig.collections || []).filter((collection) => {
              const absolutePath = getWorkspaceCollectionAbsolutePath(resolvedWorkspacePath, collection);
              return absolutePath && samePath(absolutePath, newPath);
            }).length;
            if (oldMatches === 0 && newMatches === 1) {
              configCommitted = true;
              commitWarning = error;
            } else if (oldMatches !== 1 || newMatches !== 0) {
              throw new AggregateError(
                [error, new Error('workspace.yml has an ambiguous collection entry after the failed replacement')],
                'Collection move workspace update requires recovery'
              );
            } else {
              throw error;
            }
          }
        } catch (error) {
          const rollbackErrors = [];
          let survivingPath;
          try {
            survivingPath = await getMoveSurvivingPath(sourcePath, newPath);
            if (!configCommitted && survivingPath && samePath(survivingPath, newPath)) {
              await moveCollectionDirectory(newPath, sourcePath);
              survivingPath = sourcePath;
            }
          } catch (rollbackError) {
            rollbackErrors.push(rollbackError);
            try {
              survivingPath = await getMoveSurvivingPath(sourcePath, newPath);
            } catch (pathError) {
              rollbackErrors.push(pathError);
            }
          }

          if (!configCommitted && requestUidsMoved && survivingPath && samePath(survivingPath, sourcePath)) {
            try {
              moveRequestUidsUnderPath(newPath, sourcePath);
            } catch (rollbackError) {
              rollbackErrors.push(rollbackError);
            }
          }

          if (!configCommitted && watcherStopped && survivingPath && samePath(survivingPath, sourcePath)) {
            try {
              await requestCollectionWatcherRecovery({
                collectionPath: sourcePath,
                collectionUid,
                workspacePathname: resolvedWorkspacePath,
                workspaceUid,
                switchGeneration: normalizedSwitchGeneration
              });
            } catch (recoveryError) {
              rollbackErrors.push(recoveryError);
              try {
                unregisterCollectionSession(sourcePath, collectionUid);
                forgetCollectionPrivateContext(collectionUid);
              } catch (cleanupError) {
                rollbackErrors.push(cleanupError);
              }
            }
          } else if (!configCommitted && watcherStopped) {
            try {
              unregisterCollectionSession(sourcePath, collectionUid);
              forgetCollectionPrivateContext(collectionUid);
            } catch (cleanupError) {
              rollbackErrors.push(cleanupError);
            }
          }

          if (!configCommitted && createdCollectionsDirectoryIdentity && pathEntryExists(collectionsDir)) {
            try {
              await assertEntryIdentity(collectionsDir, createdCollectionsDirectoryIdentity, 'directory');
              await removeDirectoryWithRetry(collectionsDir);
            } catch (cleanupError) {
              rollbackErrors.push(cleanupError);
            }
          }

          const failure = rollbackErrors.length
            ? new AggregateError([error, ...rollbackErrors], 'Collection move failed and rollback was incomplete')
            : error;
          throw annotateMoveFailure(failure, survivingPath || null);
        }

        const cleanupErrors = [];
        try {
          unregisterCollectionWorkspace(collectionUid, workspaceCapability);
        } catch (error) {
          cleanupErrors.push(error);
        }
        try {
          unregisterCollectionSession(sourcePath, collectionUid);
          forgetCollectionPrivateContext(collectionUid);
        } catch (error) {
          cleanupErrors.push(error);
        }

        try {
          const LastOpenedCollections = require('../store/last-opened-collections');
          const lastOpenedCollections = new LastOpenedCollections();
          lastOpenedCollections.remove(sourcePath);
          lastOpenedCollections.add(newPath);
        } catch (error) {
          cleanupErrors.push(error);
        }

        const result = {
          committed: true,
          newPath,
          newUid: generateCollectionUid(newPath),
          folderName,
          survivingPath: newPath,
          workspacePathname: resolvedWorkspacePath,
          workspaceUid,
          switchGeneration: normalizedSwitchGeneration
        };
        if (commitWarning || cleanupErrors.length) {
          result.warnings = [commitWarning, ...cleanupErrors]
            .filter(Boolean)
            .map((error) => error.message || String(error));
        }
        return result;
      });
    }
  );

  // rename collection
  ipcMain.handle('renderer:rename-collection', async (event, newName, collectionPathname) => {
    try {
      if (typeof newName !== 'string' || !newName.trim()) throw new Error('Collection name is required');
      await withMountedCollectionOperation(collectionPathname, { collectionPathname }, async (operation) => {
        const format = getCollectionFormat(collectionPathname);
        if (format === 'yml') {
          const configFilePath = path.join(collectionPathname, 'opencollection.yml');
          const configEntry = await pinExistingCollectionEntry(operation.root, configFilePath, 'file');
          const content = await readPinnedFile(configEntry);
          const { brunoConfig, collectionRoot } = parseCollection(content, { format: 'yml' });
          brunoConfig.name = newName;
          const newContent = stringifyCollection(collectionRoot, brunoConfig, { format: 'yml' });
          await writeAuthorizedExistingFile(configFilePath, newContent, operation, configEntry);
        } else if (format === 'bru') {
          const configFilePath = path.join(collectionPathname, 'bruno.json');
          const configEntry = await pinExistingCollectionEntry(operation.root, configFilePath, 'file');
          const brunoConfig = JSON.parse(await readPinnedFile(configEntry));
          brunoConfig.name = newName;
          await writeAuthorizedExistingFile(
            configFilePath,
            await stringifyJson(brunoConfig),
            operation,
            configEntry
          );
        } else {
          throw new Error(`Invalid format: ${format}`);
        }
      });

      mainWindow.webContents.send('main:collection-renamed', {
        collectionPathname,
        newName
      });
    } catch (error) {
      return Promise.reject(error);
    }
  });

  ipcMain.handle('renderer:save-folder-root', async (event, folder) => {
    try {
      const { name: folderName, root: folderRoot = {}, folderPathname, collectionPathname } = folder;

      if (isTransientPath(folderPathname)) {
        throw new Error('Transient folder roots cannot be persisted');
      }
      validatePathIsInsideCollection(folderPathname, { collectionPathname, strictDescendant: true });
      await withMountedCollectionOperation(folderPathname, { collectionPathname }, async (operation) => {
        const format = getCollectionFormat(collectionPathname);
        const folderEntry = await pinExistingCollectionEntry(operation.root, folderPathname, 'directory');
        const logicalFolderFilePath = path.join(folderPathname, `folder.${format}`);
        if (!folderRoot.meta) folderRoot.meta = { name: folderName };
        const content = await stringifyFolder(folderRoot, { format });
        await assertPinnedCollectionEntry(folderEntry);
        if (pathEntryExists(logicalFolderFilePath)) {
          await writeAuthorizedExistingFile(logicalFolderFilePath, content, operation);
        } else {
          await writeAuthorizedNewFile(logicalFolderFilePath, content, operation);
        }
      });
    } catch (error) {
      return Promise.reject(error);
    }
  });

  // save collection root
  ipcMain.handle('renderer:save-collection-root', async (event, collectionPathname, collectionRoot, brunoConfig) => {
    try {
      if (isTransientPath(collectionPathname)) {
        throw new Error('Transient collection roots cannot be persisted');
      }
      validatePathIsInsideCollection(collectionPathname, { collectionPathname });
      await withMountedCollectionOperation(collectionPathname, { collectionPathname }, async (operation) => {
        const format = getCollectionFormat(collectionPathname);
        const filename = format === 'yml' ? 'opencollection.yml' : 'collection.bru';
        const content = await stringifyCollection(collectionRoot, brunoConfig, { format });
        const logicalFilePath = path.join(collectionPathname, filename);
        if (pathEntryExists(logicalFilePath)) {
          const entry = await pinExistingCollectionEntry(operation.root, logicalFilePath, 'file');
          const existing = await readPinnedFile(entry);
          if (content === existing) return;
          await writeAuthorizedExistingFile(logicalFilePath, content, operation, entry);
        } else {
          await writeAuthorizedNewFile(logicalFilePath, content, operation);
        }
      });
    } catch (error) {
      console.error('Error in save-collection-root:', error);
      return Promise.reject(error);
    }
  });

  // new request
  ipcMain.handle('renderer:new-request', async (event, pathname, request) => {
    let reservedTransientSlot = false;
    try {
      const collectionPath = findCollectionPathByItemPath(pathname);
      if (!collectionPath) {
        throw new Error('Collection not found for the given pathname');
      }
      const isTransientRequest = isTransientPath(pathname);
      const requestItem = _.omit(request, ['isTransient']);
      await itemSchema.validate(requestItem);
      if (!TRANSIENT_ITEM_TYPES.has(requestItem.type)) {
        throw new Error('Unsupported item type');
      }
      if (isTransientRequest) {
        let serializedRequest;
        try {
          serializedRequest = JSON.stringify(requestItem);
        } catch {
          throw new Error('Invalid transient request');
        }
        if (Buffer.byteLength(serializedRequest, 'utf8') > MAX_TRANSIENT_BOOTSTRAP_PAYLOAD_BYTES) {
          throw new Error('Transient request bootstrap exceeds the 1 MB limit');
        }
        if (transientRequestPaths.size + transientRequestReservations >= MAX_TRACKED_TRANSIENT_ITEMS) {
          throw new Error('Too many transient items are open');
        }
        transientRequestReservations += 1;
        reservedTransientSlot = true;
      }
      await withMountedCollectionOperation(collectionPath, { collectionPathname: collectionPath }, async (operation) => {
        const format = getCollectionFormat(collectionPath);
        const requestToPersist = isTransientRequest
          ? createTransientRequestBootstrap(requestItem)
          : requestItem;
        const baseFilename = requestItem?.filename?.replace(new RegExp(`\\.${format}$`), '');
        if (!validateName(baseFilename)) {
          throw new Error(`${requestItem.filename} is not a valid filename`);
        }
        if (!hasRequestExtension(pathname, format)) {
          throw new Error(`Request path must use the .${format} extension`);
        }
        if (!isTransientRequest) {
          validatePathIsInsideCollection(pathname, {
            collectionPathname: collectionPath,
            strictDescendant: true
          });
        }

        const content = await stringifyRequestViaWorker(requestToPersist, { format });
        await validateSerializedItemContent(content, format, requestToPersist.type, requestToPersist);
        if (isTransientRequest && Buffer.byteLength(content, 'utf8') > MAX_TRANSIENT_REQUEST_BYTES) {
          throw new Error('Transient request exceeds the 50 MB limit');
        }

        if (!isTransientRequest) {
          await writeAuthorizedNewFile(pathname, content, operation);
          return;
        }

        const authorizationRoot = getTransientRootPath(pathname);
        if (!authorizationRoot || !isRegisteredTransientRoot(authorizationRoot)) {
          throw new Error('Request target is not in registered storage');
        }
        const rootIdentity = await readEntryIdentity(authorizationRoot, 'directory');
        const realAuthorizationRoot = await fs.promises.realpath(authorizationRoot);
        const targetDirname = path.dirname(pathname);
        await assertNoLinkedComponents(authorizationRoot, pathname, { allowMissingLeaf: true });
        const parentIdentity = await readEntryIdentity(targetDirname, 'directory');
        const realTargetDirname = await fs.promises.realpath(targetDirname);
        if (!isPathInside(realAuthorizationRoot, realTargetDirname)) {
          throw new Error('Request target resolves outside its transient root');
        }
        const targetPathname = path.join(realTargetDirname, path.basename(pathname));
        if (pathEntryExists(targetPathname)) throw new Error(`path: ${pathname} already exists`);

        await assertCollectionMutationCommit(operation);
        await assertEntryIdentity(authorizationRoot, rootIdentity, 'directory');
        await assertEntryIdentity(targetDirname, parentIdentity, 'directory');
        if (!samePath(await fs.promises.realpath(authorizationRoot), realAuthorizationRoot)
          || !samePath(await fs.promises.realpath(targetDirname), realTargetDirname)) {
          throw new Error('Transient request target changed while the item was being prepared');
        }
        await writeNewFile(targetPathname, content);
        const leafIdentity = await readEntryIdentity(targetPathname, 'file');
        transientRequestPaths.set(getTransientRequestPathKey(targetPathname), {
          leafIdentity,
          lexicalPath: getTransientRequestLexicalKey(pathname),
          lexicalRoot: path.normalize(authorizationRoot),
          parentIdentity,
          realParent: realTargetDirname,
          realRoot: realAuthorizationRoot,
          rootIdentity
        });
      });
    } catch (error) {
      return Promise.reject(error);
    } finally {
      if (reservedTransientSlot) transientRequestReservations -= 1;
    }
  });

  // save request
  ipcMain.handle('renderer:save-request', async (event, pathname, request, format) => {
    try {
      if (isTransientPath(pathname)) {
        throw new Error('Transient requests must be saved with Save As');
      }
      validatePathIsInsideCollection(pathname, { strictDescendant: true });
      await withMountedCollectionOperation(pathname, {}, async (operation) => {
        const actualFormat = getCollectionFormat(operation.collectionPath);
        if (format && format !== actualFormat) throw new Error('Request format does not match its collection');
        await itemSchema.validate(normalizeParsedRequestForSchema(request));
        if (!TRANSIENT_ITEM_TYPES.has(request.type)) throw new Error('Unsupported request item type');
        const entry = await pinExistingCollectionEntry(operation.root, pathname, 'file');
        const content = await stringifyRequestViaWorker(request, { format: actualFormat });
        await validateSerializedItemContent(content, actualFormat, request.type, request);
        await writeAuthorizedExistingFile(pathname, content, operation, entry);
      });
      // Sync example UIDs cache to maintain consistency when examples are added/deleted/reordered
      syncExampleUidsCache(pathname, request.examples);
    } catch (error) {
      return Promise.reject(error);
    }
  });

  ipcMain.handle('renderer:validate-transient-save-target', async (event, payload = {}) => {
    const { targetDirname, targetFilename, workspacePath, workspacePathname, workspaceUid } = payload;
    const collectionPath = validatePathIsInsideCollection(targetDirname);
    return withMountedCollectionOperation(collectionPath, { collectionPathname: collectionPath }, async (operation) => {
      const target = await resolvePersistentRequestTarget(operation, targetDirname, targetFilename);
      const { capability } = await resolveCollectionWorkspace(operation.collectionUid, (
        workspacePath || workspacePathname || workspaceUid
          ? { workspacePath, workspacePathname, workspaceUid }
          : null
      ));
      const saveToken = issueTransientSaveToken({
        operation,
        target,
        workspaceCapability: capability
      });
      return {
        saveToken,
        targetPathname: target.logicalTargetPathname
      };
    });
  });

  ipcMain.handle('renderer:save-transient-request', async (event, payload) => {
    try {
      const {
        saveToken,
        sourcePathname,
        targetDirname,
        targetFilename,
        request,
        sourceFormat,
        rawContent,
        workspacePath,
        workspacePathname,
        workspaceUid
      } = payload || {};
      if (typeof sourcePathname !== 'string'
        || typeof targetDirname !== 'string'
        || typeof targetFilename !== 'string'
        || (sourceFormat !== undefined && sourceFormat !== null && typeof sourceFormat !== 'string')
        || (rawContent !== undefined && rawContent !== null && typeof rawContent !== 'string')
        || !request
        || typeof request !== 'object'
        || Array.isArray(request)) {
        throw new Error('Invalid transient save request');
      }
      let serializedRequest;
      try {
        serializedRequest = JSON.stringify(request);
      } catch {
        throw new Error('Invalid transient save request');
      }
      if (Buffer.byteLength(serializedRequest, 'utf8') > MAX_TRANSIENT_REQUEST_BYTES) {
        throw new Error('Transient request data exceeds the 50 MB limit');
      }
      await itemSchema.validate(request);
      if (!TRANSIENT_ITEM_TYPES.has(request.type)) {
        throw new Error('Unsupported transient item type');
      }
      if (typeof rawContent === 'string' && Buffer.byteLength(rawContent, 'utf8') > MAX_TRANSIENT_REQUEST_BYTES) {
        throw new Error('Transient request content exceeds the 50 MB limit');
      }
      const actualSourceFormat = sourceFormat || 'yml';
      if (!['bru', 'yml'].includes(actualSourceFormat)) {
        throw new Error(`Unsupported source format: ${actualSourceFormat}`);
      }
      if (!hasRequestExtension(sourcePathname, actualSourceFormat)) {
        throw new Error(`Source path is not a ${actualSourceFormat} request file`);
      }

      pruneTransientSaveTokens();
      const pendingToken = transientSaveTokens.get(saveToken);
      if (!pendingToken) throw new Error('Transient save validation token is invalid or has already been used');

      return await withMountedCollectionOperation(
        pendingToken.collectionPath,
        { collectionPathname: pendingToken.collectionPath },
        async (operation) => {
          const workspaceContext = workspacePath || workspacePathname || workspaceUid
            ? { workspacePath, workspacePathname, workspaceUid }
            : null;
          const { capability } = await resolveCollectionWorkspace(operation.collectionUid, workspaceContext);
          const tokenRecord = await consumeTransientSaveToken({
            token: saveToken,
            operation,
            targetDirname,
            targetFilename,
            workspaceCapability: capability
          });
          const target = await resolvePersistentRequestTarget(operation, targetDirname, targetFilename);
          if (!samePath(target.logicalTargetPathname, tokenRecord.logicalTargetPathname)
            || !sameEntryIdentity(target.targetDirectory.identity, tokenRecord.directoryIdentity)) {
            throw new Error('Transient save target changed after validation');
          }

          const sourceTransientRoot = getTransientRootPath(sourcePathname);
          const trackedSourceEntry = findTrackedTransientRequest(sourcePathname);
          const trackedSource = trackedSourceEntry?.request;
          if (!sourceTransientRoot
            || !isRegisteredTransientRoot(sourceTransientRoot)
            || !findCollectionPathByItemPath(sourcePathname)
            || !trackedSource
            || path.relative(trackedSource.lexicalRoot, sourceTransientRoot) !== '') {
            throw new Error('Source request must be inside Bruno transient storage');
          }

          await assertEntryIdentity(sourceTransientRoot, trackedSource.rootIdentity, 'directory');
          await assertEntryIdentity(path.dirname(sourcePathname), trackedSource.parentIdentity, 'directory');
          await assertEntryIdentity(sourcePathname, trackedSource.leafIdentity, 'file');
          const realTransientRoot = await fs.promises.realpath(sourceTransientRoot);
          const realTransientBase = await fs.promises.realpath(getTransientDirectoryBase());
          const realSourcePathname = await fs.promises.realpath(sourcePathname);
          if (!samePath(trackedSource.realRoot, realTransientRoot)
            || !samePath(trackedSource.realParent, path.dirname(realSourcePathname))
            || !isPathInside(realTransientBase, realTransientRoot)
            || !isPathInside(realTransientRoot, realSourcePathname)) {
            throw new Error('Source request resolves outside Bruno transient storage');
          }

          const sourceFile = await fs.promises.open(
            sourcePathname,
            fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0)
          );
          let sourceContent;
          try {
            const sourceStats = await sourceFile.stat({ bigint: true });
            const openedIdentity = identityFromBigIntStats(sourceStats);
            if (!sameEntryIdentity(openedIdentity, trackedSource.leafIdentity)
              || sourceStats.size > BigInt(MAX_TRANSIENT_REQUEST_BYTES)) {
              throw new Error('Transient source changed or exceeds the 50 MB limit');
            }
            sourceContent = (await readOpenFileHandleBounded(sourceFile, sourceStats, {
              maxBytes: MAX_TRANSIENT_REQUEST_BYTES,
              changedMessage: 'Transient source changed while it was being read',
              oversizedMessage: 'Transient source request exceeds the 50 MB limit'
            })).toString('utf8');
            const finalStats = await sourceFile.stat({ bigint: true });
            if (!sameOpenFileSnapshot(sourceStats, finalStats)) {
              throw new Error('Transient source changed while it was being read');
            }
          } finally {
            await sourceFile.close();
          }
          await assertEntryIdentity(sourceTransientRoot, trackedSource.rootIdentity, 'directory');
          await assertEntryIdentity(path.dirname(sourcePathname), trackedSource.parentIdentity, 'directory');
          await assertEntryIdentity(sourcePathname, trackedSource.leafIdentity, 'file');
          if (Buffer.byteLength(sourceContent, 'utf8') > MAX_TRANSIENT_REQUEST_BYTES) {
            throw new Error('Transient source request exceeds the 50 MB limit');
          }
          const parsedSourceRequest = await validateSerializedItemContent(sourceContent, actualSourceFormat);

          const needsConversion = actualSourceFormat !== target.targetFormat;
          let finalContent;
          const examplesToSync = Array.isArray(request.examples) ? request.examples : [];
          if (needsConversion) {
            if (typeof rawContent === 'string') {
              throw new Error('File Mode content cannot be converted without losing format-specific data');
            }
            finalContent = stringifyRequest(request, { format: target.targetFormat });
          } else if (typeof rawContent === 'string') {
            if (!validateName(request.name) || !Number.isSafeInteger(request.seq) || request.seq < 1) {
              throw new Error('Invalid request metadata');
            }
            try {
              finalContent = patchRequestMetadata(rawContent, {
                name: request.name,
                seq: request.seq
              }, { format: target.targetFormat });
            } catch (error) {
              throw new Error('Transient request contains invalid raw content', { cause: error });
            }
          } else {
            finalContent = await stringifyRequestViaWorker(request, { format: target.targetFormat });
          }

          if (Buffer.byteLength(finalContent, 'utf8') > MAX_TRANSIENT_REQUEST_BYTES) {
            throw new Error('Saved request content exceeds the 50 MB limit');
          }
          const parsedFinalContent = await validateSerializedItemContent(
            finalContent,
            target.targetFormat,
            request.type,
            request
          );
          if (parsedSourceRequest.type !== request.type
            || parsedFinalContent.name !== request.name
            || parsedFinalContent.seq !== request.seq) {
            throw new Error('Saved request metadata did not round-trip safely');
          }

          await writeAuthorizedNewFile(
            target.logicalTargetPathname,
            finalContent,
            operation,
            target.targetEntry,
            async () => {
              const { capability: currentCapability } = await resolveCollectionWorkspace(
                operation.collectionUid,
                workspaceContext
              );
              if (currentCapability !== capability) {
                throw new Error('Transient save workspace context changed after validation');
              }
            }
          );
          syncExampleUidsCache(target.logicalTargetPathname, examplesToSync);
          return { newPathname: target.logicalTargetPathname };
        }
      );
    } catch (error) {
      return Promise.reject(error);
    }
  });

  // save multiple requests
  ipcMain.handle('renderer:save-multiple-requests', async (event, requestsToSave) => {
    try {
      if (!Array.isArray(requestsToSave)) throw new Error('Requests to save must be an array');
      if (requestsToSave.length > 1000) throw new Error('Too many requests to save at once');
      const collectionPaths = [];
      const targetPaths = new Set();
      for (const requestToSave of requestsToSave) {
        const pathname = requestToSave?.pathname;
        if (typeof pathname !== 'string') throw new Error('Request pathname is required');
        if (isTransientPath(pathname)) {
          throw new Error('Transient requests must be saved with Save As');
        }

        const collectionPath = validatePathIsInsideCollection(pathname, { strictDescendant: true });
        const targetKey = normalizePathForComparison(pathname);
        if (targetPaths.has(targetKey)) throw new Error(`Duplicate request save target: ${pathname}`);
        targetPaths.add(targetKey);
        collectionPaths.push(collectionPath);
      }

      await withMountedCollectionOperations(collectionPaths, async (operations) => {
        const changes = [];
        for (const requestToSave of requestsToSave) {
          const request = requestToSave.item;
          const pathname = requestToSave.pathname;
          const collectionPath = validatePathIsInsideCollection(pathname, { strictDescendant: true });
          const operation = operations.get(normalizePathForComparison(collectionPath));
          const actualFormat = getCollectionFormat(operation.collectionPath);
          if (requestToSave.format && requestToSave.format !== actualFormat) {
            throw new Error('Request format does not match its collection');
          }
          await itemSchema.validate(normalizeParsedRequestForSchema(request));
          if (!TRANSIENT_ITEM_TYPES.has(request.type)) throw new Error('Unsupported request item type');
          const entry = await pinExistingCollectionEntry(operation.root, pathname, 'file');
          const content = await stringifyRequestViaWorker(request, { format: actualFormat });
          await validateSerializedItemContent(content, actualFormat, request.type, request);
          changes.push({
            content,
            entry,
            operation,
            originalContent: await readPinnedFile(entry),
            pathname
          });
        }

        const committed = [];
        try {
          for (const change of changes) {
            await writeAuthorizedExistingFile(
              change.pathname,
              change.content,
              change.operation,
              change.entry
            );
            committed.push(change);
          }
        } catch (error) {
          const rollbackErrors = [];
          for (const change of committed.reverse()) {
            try {
              await writeAuthorizedExistingFile(
                change.pathname,
                change.originalContent,
                change.operation,
                change.entry
              );
            } catch (rollbackError) {
              rollbackErrors.push(rollbackError);
            }
          }
          if (rollbackErrors.length) {
            throw new AggregateError([error, ...rollbackErrors], 'Saving requests failed and rollback was incomplete');
          }
          throw error;
        }
      });
    } catch (error) {
      return Promise.reject(error);
    }
  });

  ipcMain.handle('renderer:save-file', async (event, pathname, content) => {
    try {
      if (isTransientPath(pathname)) {
        throw new Error('Transient requests must be saved with Save As');
      }

      validatePathIsInsideCollection(pathname, { strictDescendant: true });
      await withMountedCollectionOperation(pathname, {}, async (operation) => {
        const format = getCollectionFormat(operation.collectionPath);
        if (!hasRequestExtension(pathname, format)) {
          throw new Error(`File Mode is not supported for ${path.basename(pathname)}`);
        }
        const entry = await pinExistingCollectionEntry(operation.root, pathname, 'file');
        const existingContent = await readPinnedFile(entry);
        const existingItem = await validateSerializedItemContent(existingContent, format);
        await validateSerializedItemContent(content, format, existingItem.type);
        await writeAuthorizedExistingFile(pathname, content, operation, entry);
      });
    } catch (error) {
      return Promise.reject(error);
    }
  });

  // Helper: Parse file content based on scope type
  const parseFileByType = async (fileContent, scopeType, format) => {
    switch (scopeType) {
      case 'request':
        return await parseRequestViaWorker(fileContent, { format });
      case 'folder':
        return parseFolder(fileContent, { format });
      case 'collection':
        return parseCollection(fileContent, { format });
      default:
        throw new Error(`Invalid scope type: ${scopeType}`);
    }
  };

  const stringifyByType = async (data, scopeType, collectionRoot, format) => {
    switch (scopeType) {
      case 'request':
        return await stringifyRequestViaWorker(data, { format });
      case 'folder':
        return stringifyFolder(data, { format });
      case 'collection':
        return stringifyCollection(collectionRoot, data, { format });
      default:
        throw new Error(`Invalid scope type: ${scopeType}`);
    }
  };

  // Helper: Update or create variable in array
  const updateOrCreateVariable = (variables, variable) => {
    const existingVar = variables.find((v) => v.name === variable.name);

    if (existingVar) {
      // Update existing variable
      return variables.map((v) => (v.name === variable.name ? variable : v));
    }

    // Create new variable
    return [...variables, variable];
  };

  // update variable in request/folder/collection file
  ipcMain.handle('renderer:update-variable-in-file', async (event, pathname, variable, scopeType, collectionRoot, format) => {
    try {
      if (isTransientPath(pathname)) {
        throw new Error('Transient files cannot be updated in place');
      }
      if (Buffer.byteLength(JSON.stringify(variable), 'utf8') > MAX_TRANSIENT_REQUEST_BYTES) {
        throw new Error('Variable payload is too large');
      }
      validatePathIsInsideCollection(pathname, { strictDescendant: true });
      await withMountedCollectionOperation(pathname, {}, async (operation) => {
        const entry = await pinExistingCollectionEntry(operation.root, pathname, 'file');
        const actualFormat = getCollectionFormat(operation.collectionPath);
        if (format && format !== actualFormat) throw new Error('File format does not match its collection');
        const parsedData = await parseFileByType(await readPinnedFile(entry), scopeType, actualFormat);
        const varsPath = 'request.vars.req';
        const variables = _.get(parsedData, varsPath, []);
        _.set(parsedData, varsPath, updateOrCreateVariable(variables, variable));
        const content = await stringifyByType(parsedData, scopeType, collectionRoot, actualFormat);
        if (scopeType === 'request') {
          await validateSerializedItemContent(content, actualFormat, parsedData.type, parsedData);
        }
        await writeAuthorizedExistingFile(pathname, content, operation, entry);
      });
    } catch (error) {
      return Promise.reject(error);
    }
  });

  // create environment
  ipcMain.handle('renderer:create-environment', async (event, collectionPathname, name, variables, color) => {
    try {
      validatePathIsInsideCollection(collectionPathname);
      await withMountedCollectionOperation(collectionPathname, { collectionPathname }, async (operation) => {
        const envDirPath = path.join(collectionPathname, 'environments');
        let createdDirectoryIdentity = null;
        if (!pathEntryExists(envDirPath)) {
          const directoryTarget = await pinNewCollectionEntry(operation.root, envDirPath);
          await assertCollectionMutationCommit(operation);
          await assertPinnedParent(directoryTarget);
          await fs.promises.mkdir(directoryTarget.realPath);
          createdDirectoryIdentity = await readEntryIdentity(directoryTarget.realPath, 'directory');
        }
        const envDirectory = await pinExistingCollectionEntry(operation.root, envDirPath, 'directory');
        try {
          const format = getCollectionFormat(collectionPathname);
          const existingEnvNames = (await readDirectoryNamesBounded(envDirectory.realPath))
            .filter((file) => file.endsWith(`.${format}`))
            .map((file) => path.basename(file, `.${format}`));
          const sanitizedName = sanitizeName(name);
          if (!validateName(sanitizedName)) throw new Error('Environment name is invalid');
          const uniqueName = generateUniqueName(sanitizedName, (candidate) => existingEnvNames.includes(candidate));
          const envFilePath = path.join(envDirPath, `${uniqueName}.${format}`);
          const environment = { name: uniqueName, variables: variables || [], color };
          const content = await stringifyEnvironment(environment, { format });
          const createdIdentity = await writeAuthorizedNewFile(envFilePath, content, operation);
          try {
            if (envHasSecrets(environment)) {
              environmentSecretsStore.storeEnvSecrets(collectionPathname, environment);
            }
          } catch (error) {
            try {
              await assertEntryIdentity(envFilePath, createdIdentity, 'file');
              await unlinkFileWithRetry(envFilePath);
            } catch (rollbackError) {
              throw new AggregateError([error, rollbackError], 'Environment creation failed and file rollback was incomplete');
            }
            throw error;
          }
        } catch (error) {
          if (createdDirectoryIdentity) {
            try {
              await assertEntryIdentity(envDirPath, createdDirectoryIdentity, 'directory');
              if (!await directoryHasEntries(envDirPath)) await removeDirectoryWithRetry(envDirPath);
            } catch (rollbackError) {
              throw new AggregateError([error, rollbackError], 'Environment creation failed and directory rollback was incomplete');
            }
          }
          throw error;
        }
      });
    } catch (error) {
      return Promise.reject(error);
    }
  });

  // save environment
  ipcMain.handle('renderer:save-environment', async (event, collectionPathname, environment) => {
    try {
      validatePathIsInsideCollection(collectionPathname);
      await withMountedCollectionOperation(collectionPathname, { collectionPathname }, async (operation) => {
        const format = getCollectionFormat(collectionPathname);
        const envFilePath = resolveEnvironmentFilePath(collectionPathname, environment.name, format);
        await withFileLock(envFilePath, async () => {
          const entry = await pinExistingCollectionEntry(operation.root, envFilePath, 'file');
          const content = await stringifyEnvironment(environment, { format });
          const existingContent = await readPinnedFile(entry);
          if (content === existingContent) return;
          await writeAuthorizedExistingFile(envFilePath, content, operation, entry);
          try {
            if (envHasSecrets(environment)) {
              environmentSecretsStore.storeEnvSecrets(collectionPathname, environment);
            }
          } catch (error) {
            try {
              await writeAuthorizedExistingFile(envFilePath, existingContent, operation, entry);
            } catch (rollbackError) {
              throw new AggregateError([error, rollbackError], 'Environment save failed and file rollback was incomplete');
            }
            throw error;
          }
        });
      });
    } catch (error) {
      return Promise.reject(error);
    }
  });

  // rename environment
  ipcMain.handle('renderer:rename-environment', async (event, collectionPathname, environmentName, newName) => {
    try {
      validatePathIsInsideCollection(collectionPathname);
      await withMountedCollectionOperation(collectionPathname, { collectionPathname }, async (operation) => {
        const format = getCollectionFormat(collectionPathname);
        const envFilePath = resolveEnvironmentFilePath(collectionPathname, environmentName, format);
        const newEnvFilePath = resolveEnvironmentFilePath(collectionPathname, newName, format);
        const sourceEntry = await pinExistingCollectionEntry(operation.root, envFilePath, 'file');
        const caseOnlyRename = isCaseOnlyRename(envFilePath, newEnvFilePath);
        let targetEntry = null;
        if (caseOnlyRename && pathEntryExists(newEnvFilePath)) {
          const existingTarget = await pinExistingCollectionEntry(operation.root, newEnvFilePath, 'file');
          if (!sameEntryIdentity(existingTarget.identity, sourceEntry.identity)) {
            throw new Error(`path: ${newEnvFilePath} already exists`);
          }
        } else if (!caseOnlyRename) {
          targetEntry = await pinNewCollectionEntry(operation.root, newEnvFilePath);
        }
        const intermediatePath = caseOnlyRename
          ? await createRenameIntermediatePath(operation, envFilePath)
          : null;
        const renameProof = await createRenameProof(sourceEntry);
        await assertCollectionMutationCommit(operation);
        await assertPinnedCollectionEntry(sourceEntry);
        if (targetEntry) await assertPinnedParent(targetEntry);
        let currentPath = envFilePath;
        try {
          if (intermediatePath) {
            await renameEntryWithRetry(envFilePath, intermediatePath);
            currentPath = intermediatePath;
            await assertRenameProof(intermediatePath, renameProof);
          }
          await renameEntryWithRetry(currentPath, newEnvFilePath);
          currentPath = newEnvFilePath;
          await assertRenameProof(newEnvFilePath, renameProof);
          moveRequestUid(envFilePath, newEnvFilePath);
          environmentSecretsStore.renameEnvironment(collectionPathname, environmentName, newName);
        } catch (error) {
          try {
            if (currentPath !== envFilePath && pathEntryExists(currentPath)) {
              await assertRenameProof(currentPath, renameProof);
              if (caseOnlyRename && currentPath === newEnvFilePath) {
                await renameEntryWithRetry(currentPath, intermediatePath);
                currentPath = intermediatePath;
                await assertRenameProof(currentPath, renameProof);
              }
              await renameEntryWithRetry(currentPath, envFilePath);
              await assertRenameProof(envFilePath, renameProof);
              moveRequestUid(newEnvFilePath, envFilePath);
            }
          } catch (rollbackError) {
            throw new AggregateError([error, rollbackError], `Environment rename failed and rollback left data at ${newEnvFilePath}`);
          }
          throw error;
        }
      });
    } catch (error) {
      return Promise.reject(error);
    }
  });

  // delete environment
  ipcMain.handle('renderer:delete-environment', async (event, collectionPathname, environmentName) => {
    try {
      validatePathIsInsideCollection(collectionPathname);
      await withMountedCollectionOperation(collectionPathname, { collectionPathname }, async (operation) => {
        const format = getCollectionFormat(collectionPathname);
        const envFilePath = resolveEnvironmentFilePath(collectionPathname, environmentName, format);
        const entry = await pinExistingCollectionEntry(operation.root, envFilePath, 'file');
        const content = await readPinnedFile(entry);
        await assertCollectionMutationCommit(operation);
        await assertPinnedCollectionEntry(entry);
        await unlinkFileWithRetry(envFilePath);
        try {
          environmentSecretsStore.deleteEnvironment(collectionPathname, environmentName);
        } catch (error) {
          try {
            await writeAuthorizedNewFile(envFilePath, content, operation);
          } catch (rollbackError) {
            throw new AggregateError([error, rollbackError], 'Environment deletion failed and file rollback was incomplete');
          }
          throw error;
        }
      });
    } catch (error) {
      return Promise.reject(error);
    }
  });

  // Save .env file variables for collection
  ipcMain.handle('renderer:save-dotenv-variables', async (event, collectionPathname, variables, filename = '.env') => {
    try {
      if (!isValidDotEnvFilename(filename)) {
        throw new Error('Invalid .env filename');
      }

      validatePathIsInsideCollection(collectionPathname);

      const dotEnvPath = path.join(collectionPathname, filename);
      const content = utils.jsonToDotenv(variables);
      await withMountedCollectionOperation(collectionPathname, { collectionPathname }, async (operation) => {
        if (pathEntryExists(dotEnvPath)) {
          const entry = await pinExistingCollectionEntry(operation.root, dotEnvPath, 'file');
          await writeAuthorizedExistingFile(dotEnvPath, content, operation, entry);
        } else {
          await writeAuthorizedNewFile(dotEnvPath, content, operation);
        }
      });

      return { success: true };
    } catch (error) {
      console.error('Error saving .env file:', error);
      return Promise.reject(error);
    }
  });

  // Save .env file raw content for collection
  ipcMain.handle('renderer:save-dotenv-raw', async (event, collectionPathname, content, filename = '.env') => {
    try {
      if (!isValidDotEnvFilename(filename)) {
        throw new Error('Invalid .env filename');
      }

      validatePathIsInsideCollection(collectionPathname);

      const dotEnvPath = path.join(collectionPathname, filename);
      await withMountedCollectionOperation(collectionPathname, { collectionPathname }, async (operation) => {
        if (pathEntryExists(dotEnvPath)) {
          const entry = await pinExistingCollectionEntry(operation.root, dotEnvPath, 'file');
          await writeAuthorizedExistingFile(dotEnvPath, content, operation, entry);
        } else {
          await writeAuthorizedNewFile(dotEnvPath, content, operation);
        }
      });
      return { success: true };
    } catch (error) {
      console.error('Error saving .env file:', error);
      return Promise.reject(error);
    }
  });

  // Create .env file for collection
  ipcMain.handle('renderer:create-dotenv-file', async (event, collectionPathname, filename = '.env') => {
    try {
      if (!isValidDotEnvFilename(filename)) {
        throw new Error('Invalid .env filename');
      }

      validatePathIsInsideCollection(collectionPathname);

      const dotEnvPath = path.join(collectionPathname, filename);
      await withMountedCollectionOperation(collectionPathname, { collectionPathname }, async (operation) => {
        await writeAuthorizedNewFile(dotEnvPath, '', operation);
      });

      return { success: true, filename };
    } catch (error) {
      console.error('Error creating .env file:', error);
      return Promise.reject(error);
    }
  });

  // Delete .env file for collection
  ipcMain.handle('renderer:delete-dotenv-file', async (event, collectionPathname, filename = '.env') => {
    try {
      if (!isValidDotEnvFilename(filename)) {
        throw new Error('Invalid .env filename');
      }

      validatePathIsInsideCollection(collectionPathname);

      const dotEnvPath = path.join(collectionPathname, filename);
      await withMountedCollectionOperation(collectionPathname, { collectionPathname }, async (operation) => {
        const entry = await pinExistingCollectionEntry(operation.root, dotEnvPath, 'file');
        await assertCollectionMutationCommit(operation);
        await assertPinnedCollectionEntry(entry);
        await unlinkFileWithRetry(dotEnvPath);
      });

      return { success: true };
    } catch (error) {
      console.error('Error deleting .env file:', error);
      return Promise.reject(error);
    }
  });

  // update environment color
  ipcMain.handle('renderer:update-environment-color', async (event, collectionPathname, environmentName, color) => {
    try {
      validatePathIsInsideCollection(collectionPathname);
      await withMountedCollectionOperation(collectionPathname, { collectionPathname }, async (operation) => {
        const format = getCollectionFormat(collectionPathname);
        const envFilePath = resolveEnvironmentFilePath(collectionPathname, environmentName, format);
        await withFileLock(envFilePath, async () => {
          const entry = await pinExistingCollectionEntry(operation.root, envFilePath, 'file');
          const environment = parseEnvironment(await readPinnedFile(entry), { format });
          environment.color = color;
          const updatedContent = await stringifyEnvironment(environment, { format });
          await writeAuthorizedExistingFile(envFilePath, updatedContent, operation, entry);
        });
      });
    } catch (error) {
      return Promise.reject(error);
    }
  });

  // Generic environment export handler
  ipcMain.handle('renderer:export-environment', async (event, { environments, environmentType, filePath, exportFormat = 'folder' }) => {
    try {
      if (!filePath || typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
        throw new Error('Export path must be an absolute directory path');
      }
      if (!fs.existsSync(filePath) || !isDirectory(filePath)) {
        throw new Error(`Export path: ${filePath} is not an existing directory`);
      }
      if (environmentType !== 'collection' && environmentType !== 'global') {
        throw new Error(`Unsupported environment type: ${environmentType}`);
      }

      const { app } = require('electron');
      const appVersion = app?.getVersion() || '2.0.0';

      // For single environments and folder exports, include info in each environment
      const environmentWithInfo = (environment) => ({
        name: environment.name,
        variables: environment.variables,
        color: environment.color ?? undefined,
        info: {
          type: 'bruno-environment',
          exportedAt: new Date().toISOString(),
          exportedUsing: `Bruno/v${appVersion}`
        }
      });

      if (exportFormat === 'folder') {
        // separate environment json files in folder
        const baseFolderName = `bruno-${environmentType}-environments`;
        const uniqueFolderName = generateUniqueName(baseFolderName, (name) => fs.existsSync(path.join(filePath, name)));
        const exportPath = path.join(filePath, uniqueFolderName);

        fs.mkdirSync(exportPath, { recursive: true });

        for (const environment of environments) {
          const baseFileName = environment.name ? `${environment.name.replace(/[^a-zA-Z0-9-_]/g, '_')}` : 'environment';
          const uniqueFileName = generateUniqueName(baseFileName, (name) => fs.existsSync(path.join(exportPath, `${name}.json`)));
          const fullPath = path.join(exportPath, `${uniqueFileName}.json`);

          const cleanEnv = environmentWithInfo(environment);
          const jsonContent = JSON.stringify(cleanEnv, null, 2);
          await fs.promises.writeFile(fullPath, jsonContent, 'utf8');
        }
      } else if (exportFormat === 'single-file') {
        // all environments in a single file with top-level info and environments array
        const baseFileName = `bruno-${environmentType}-environments`;
        const uniqueFileName = generateUniqueName(baseFileName, (name) => fs.existsSync(path.join(filePath, `${name}.json`)));
        const fullPath = path.join(filePath, `${uniqueFileName}.json`);

        const exportData = {
          info: {
            type: 'bruno-environment',
            exportedAt: new Date().toISOString(),
            exportedUsing: `Bruno/v${appVersion}`
          },
          environments
        };

        const jsonContent = JSON.stringify(exportData, null, 2);
        await fs.promises.writeFile(fullPath, jsonContent, 'utf8');
      } else if (exportFormat === 'single-object') {
        // single environment json file
        if (environments.length !== 1) {
          throw new Error('Single object export requires exactly one environment');
        }

        const environment = environments[0];
        const baseFileName = environment.name ? `${environment.name.replace(/[^a-zA-Z0-9-_]/g, '_')}` : 'environment';
        const uniqueFileName = generateUniqueName(baseFileName, (name) => fs.existsSync(path.join(filePath, `${name}.json`)));
        const fullPath = path.join(filePath, `${uniqueFileName}.json`);
        const jsonContent = JSON.stringify(environmentWithInfo(environment), null, 2);
        await fs.promises.writeFile(fullPath, jsonContent, 'utf8');
      } else {
        throw new Error(`Unsupported export format: ${exportFormat}`);
      }
    } catch (error) {
      return Promise.reject(error);
    }
  });

  // rename item
  ipcMain.handle('renderer:rename-item-name', async (event, { itemPath, newName, collectionPathname }) => {
    try {
      if (isTransientPath(itemPath)) {
        throw new Error('Transient items cannot be renamed in place');
      }
      if (typeof newName !== 'string' || !newName.trim()) throw new Error('Item name is required');
      validatePathIsInsideCollection(itemPath, { collectionPathname, strictDescendant: true });
      await withMountedCollectionOperation(itemPath, { collectionPathname }, async (operation) => {
        const format = getCollectionFormat(collectionPathname);
        const itemEntry = await pinExistingCollectionEntry(operation.root, itemPath);
        if (itemEntry.identity.type === 'directory') {
          const folderFilePath = path.join(itemPath, `folder.${format}`);
          let folderFileJsonContent;
          if (pathEntryExists(folderFilePath)) {
            const folderEntry = await pinExistingCollectionEntry(operation.root, folderFilePath, 'file');
            folderFileJsonContent = await parseFolder(await readPinnedFile(folderEntry), { format });
            folderFileJsonContent.meta = folderFileJsonContent.meta || {};
            folderFileJsonContent.meta.name = newName;
            await assertPinnedCollectionEntry(itemEntry);
            await writeAuthorizedExistingFile(
              folderFilePath,
              await stringifyFolder(folderFileJsonContent, { format }),
              operation,
              folderEntry
            );
          } else {
            folderFileJsonContent = { meta: { name: newName } };
            await assertPinnedCollectionEntry(itemEntry);
            await writeAuthorizedNewFile(
              folderFilePath,
              await stringifyFolder(folderFileJsonContent, { format }),
              operation
            );
          }
          return;
        }
        if (itemEntry.identity.type !== 'file' || !hasRequestExtension(itemPath, format)) {
          throw new Error(`path: ${itemPath} is not a valid request file`);
        }
        const jsonData = await validateSerializedItemContent(await readPinnedFile(itemEntry), format);
        jsonData.name = newName;
        const content = stringifyRequest(jsonData, { format });
        await validateSerializedItemContent(content, format, jsonData.type, jsonData);
        await writeAuthorizedExistingFile(itemPath, content, operation, itemEntry);
      });
    } catch (error) {
      return Promise.reject(error);
    }
  });

  // rename item
  ipcMain.handle('renderer:rename-item-filename', async (event, { oldPath, newPath, newName, newFilename, collectionPathname }) => {
    try {
      if (isTransientPath(oldPath) || isTransientPath(newPath)) {
        throw new Error('Transient items cannot be renamed in place');
      }
      validatePathIsInsideCollection(oldPath, { collectionPathname, strictDescendant: true });
      validatePathIsInsideCollection(newPath, { collectionPathname, strictDescendant: true });
      if (path.basename(newPath) !== newFilename || !validateName(newFilename)) {
        throw new Error(`path: ${newFilename} is not a valid filename`);
      }

      return await withMountedCollectionOperation(oldPath, { collectionPathname }, async (operation) => {
        const format = getCollectionFormat(collectionPathname);
        const sourceEntry = await pinExistingCollectionEntry(operation.root, oldPath);
        let sameLogicalTarget = samePath(oldPath, newPath);
        let targetEntry = null;
        if (!sameLogicalTarget && pathEntryExists(newPath)) {
          const existingTarget = await pinExistingCollectionEntry(operation.root, newPath);
          sameLogicalTarget = sameEntryIdentity(existingTarget.identity, sourceEntry.identity);
          if (!sameLogicalTarget) throw new Error(`path: ${newPath} already exists`);
        }
        if (!sameLogicalTarget) targetEntry = await pinNewCollectionEntry(operation.root, newPath);

        if (sourceEntry.identity.type === 'directory') {
          let folderData = { meta: { name: newName } };
          const oldFolderFile = path.join(oldPath, `folder.${format}`);
          if (pathEntryExists(oldFolderFile)) {
            const folderEntry = await pinExistingCollectionEntry(operation.root, oldFolderFile, 'file');
            folderData = await parseFolder(await readPinnedFile(folderEntry), { format });
            folderData.meta = folderData.meta || {};
            folderData.meta.name = newName;
          }
          const folderContent = await stringifyFolder(folderData, { format });

          await assertCollectionMutationCommit(operation);
          await assertPinnedCollectionEntry(sourceEntry);
          if (targetEntry) await assertPinnedParent(targetEntry);
          const renameProof = await createRenameProof(sourceEntry);
          const intermediatePath = isCaseOnlyRename(oldPath, newPath)
            ? await createRenameIntermediatePath(operation, oldPath)
            : null;
          let currentPath = oldPath;
          let movedAcrossDevices = false;
          try {
            if (intermediatePath) {
              await renameEntryWithRetry(oldPath, intermediatePath);
              currentPath = intermediatePath;
              await assertRenameProof(currentPath, renameProof);
            }
            try {
              await renameEntryWithRetry(currentPath, newPath);
              currentPath = newPath;
              await assertRenameProof(newPath, renameProof);
            } catch (renameError) {
              if (intermediatePath
                || !targetEntry
                || (renameError.code !== 'EXDEV' && !RENAME_RETRY_CODES.has(renameError.code))) {
                throw renameError;
              }
              await moveCollectionEntryAcrossDevices({
                sourceOperation: operation,
                targetOperation: operation,
                sourceEntry,
                targetEntry,
                targetPathname: newPath,
                renameProof
              });
              currentPath = newPath;
              movedAcrossDevices = true;
            }
            const newFolderFile = path.join(newPath, `folder.${format}`);
            if (pathEntryExists(newFolderFile)) {
              await writeAuthorizedExistingFile(newFolderFile, folderContent, operation);
            } else {
              await writeAuthorizedNewFile(newFolderFile, folderContent, operation);
            }
            moveRequestUidsUnderPath(oldPath, newPath);
            if (!movedAcrossDevices) await cleanupRenameProof(newPath, renameProof);
          } catch (error) {
            try {
              if (movedAcrossDevices && pathEntryExists(newPath) && !pathEntryExists(oldPath)) {
                await moveCollectionDirectory(newPath, oldPath);
                currentPath = oldPath;
              } else if (currentPath !== oldPath && pathEntryExists(currentPath)) {
                await assertRenameProof(currentPath, renameProof);
                if (intermediatePath && currentPath === newPath) {
                  await renameEntryWithRetry(currentPath, intermediatePath);
                  currentPath = intermediatePath;
                  await assertRenameProof(currentPath, renameProof);
                }
                await renameEntryWithRetry(currentPath, oldPath);
                currentPath = oldPath;
                await assertRenameProof(oldPath, renameProof);
              }
              const markerPath = path.join(oldPath, renameProof.markerName);
              if (pathEntryExists(oldPath) && pathEntryExists(markerPath)) {
                await cleanupRenameProof(oldPath, renameProof);
              }
            } catch (rollbackError) {
              throw new AggregateError([error, rollbackError], `Folder rename failed and rollback left data at ${newPath}`);
            }
            throw error;
          }
          return newPath;
        }

        if (sourceEntry.identity.type !== 'file' || !hasRequestExtension(oldPath, format)) {
          throw new Error(`path: ${oldPath} is not a valid request file`);
        }
        if (!hasRequestExtension(newPath, format)) {
          throw new Error(`path: ${newPath} must use the .${format} extension`);
        }
        const jsonData = await validateSerializedItemContent(await readPinnedFile(sourceEntry), format);
        jsonData.name = newName;
        const content = stringifyRequest(jsonData, { format });
        await validateSerializedItemContent(content, format, jsonData.type, jsonData);

        if (sameLogicalTarget) {
          let currentPath = oldPath;
          const renameProof = await createRenameProof(sourceEntry);
          const intermediatePath = isCaseOnlyRename(oldPath, newPath)
            ? await createRenameIntermediatePath(operation, oldPath)
            : null;
          try {
            if (path.resolve(oldPath) !== path.resolve(newPath)) {
              await assertCollectionMutationCommit(operation);
              await assertPinnedCollectionEntry(sourceEntry);
              if (intermediatePath) {
                await renameEntryWithRetry(oldPath, intermediatePath);
                currentPath = intermediatePath;
                await assertRenameProof(currentPath, renameProof);
              }
              await renameEntryWithRetry(currentPath, newPath);
              currentPath = newPath;
              await assertRenameProof(newPath, renameProof);
            }
            const renamedEntry = await pinExistingCollectionEntry(operation.root, newPath, 'file');
            await assertRenameProof(newPath, renameProof);
            await writeAuthorizedExistingFile(newPath, content, operation, renamedEntry);
          } catch (error) {
            if (currentPath !== oldPath) {
              try {
                await assertRenameProof(currentPath, renameProof);
                if (intermediatePath && currentPath === newPath) {
                  await renameEntryWithRetry(currentPath, intermediatePath);
                  currentPath = intermediatePath;
                  await assertRenameProof(currentPath, renameProof);
                }
                await renameEntryWithRetry(currentPath, oldPath);
                currentPath = oldPath;
                await assertRenameProof(oldPath, renameProof);
              } catch (rollbackError) {
                throw new AggregateError([error, rollbackError], `Request rename failed and rollback left data at ${newPath}`);
              }
            }
            throw error;
          }
        } else {
          const createdIdentity = await writeAuthorizedNewFile(newPath, content, operation, targetEntry);
          try {
            await assertCollectionMutationCommit(operation);
            await assertPinnedCollectionEntry(sourceEntry);
            await unlinkFileWithRetry(oldPath);
          } catch (error) {
            try {
              await assertEntryIdentity(newPath, createdIdentity, 'file');
              await unlinkFileWithRetry(newPath);
            } catch (rollbackError) {
              throw new AggregateError([error, rollbackError], `Request rename failed and rollback left data at ${newPath}`);
            }
            throw error;
          }
        }
        moveRequestUidsUnderPath(oldPath, newPath);
        return newPath;
      });
    } catch (error) {
      return Promise.reject(error);
    }
  });

  // new folder
  ipcMain.handle('renderer:new-folder', async (event, { pathname, folderData, format }) => {
    const resolvedFolderName = sanitizeName(path.basename(pathname));
    pathname = path.join(path.dirname(pathname), resolvedFolderName);
    try {
      if (isTransientPath(pathname)) {
        throw new Error('Folders cannot be created in transient storage');
      }
      validatePathIsInsideCollection(pathname, { strictDescendant: true });
      await withMountedCollectionOperation(pathname, {}, async (operation) => {
        const actualFormat = getCollectionFormat(operation.collectionPath);
        if (format && format !== actualFormat) throw new Error('Folder format does not match its collection');
        const targetEntry = await pinNewCollectionEntry(operation.root, pathname);
        const content = await stringifyFolder(folderData, { format: actualFormat });
        await assertCollectionMutationCommit(operation);
        await assertPinnedParent(targetEntry);
        await fs.promises.mkdir(targetEntry.realPath);
        const directoryIdentity = await readEntryIdentity(targetEntry.realPath, 'directory');
        try {
          await assertCollectionMutationCommit(operation);
          await assertPinnedParent(targetEntry);
          await assertEntryIdentity(targetEntry.realPath, directoryIdentity, 'directory');
          await writeAuthorizedNewFile(
            path.join(pathname, `folder.${actualFormat}`),
            content,
            operation
          );
        } catch (error) {
          try {
            await assertEntryIdentity(targetEntry.realPath, directoryIdentity, 'directory');
            await removeDirectoryWithRetry(targetEntry.realPath, { recursive: true });
          } catch (rollbackError) {
            throw new AggregateError([error, rollbackError], `Folder creation failed and rollback left data at ${pathname}`);
          }
          throw error;
        }
      });
    } catch (error) {
      return Promise.reject(error);
    }
  });

  // delete file/folder
  ipcMain.handle('renderer:delete-item', async (event, pathname, type, collectionPathname) => {
    try {
      if (isTransientPath(pathname)) throw new Error('Transient items must use transient cleanup');
      validatePathIsInsideCollection(pathname, {
        collectionPathname,
        strictDescendant: true,
        rejectStorageRoots: true
      });
      const expectedType = type === 'folder' ? 'directory' : 'file';
      if (type !== 'folder' && !TRANSIENT_ITEM_TYPES.has(type)) {
        throw new Error(`Unsupported item type for delete: ${type}`);
      }
      await withMountedCollectionOperation(pathname, { collectionPathname }, async (operation) => {
        const entry = await pinExistingCollectionEntry(operation.root, pathname, expectedType);
        await assertCollectionMutationCommit(operation);
        await assertPinnedCollectionEntry(entry);
        if (type === 'folder') {
          await removeDirectoryWithRetry(entry.logicalPath, { recursive: true });
        } else {
          await unlinkFileWithRetry(entry.logicalPath);
        }
        deleteRequestUidsUnderPath(pathname);
      });
    } catch (error) {
      return Promise.reject(error);
    }
  });

  // Delete tracked transient request files after validating their registered
  // root, canonical parent, extension, and collection ownership.
  // tempDirectory: the collection's temp directory path to validate files belong to this collection
  ipcMain.handle('renderer:delete-transient-requests', async (event, filePaths, tempDirectory) => {
    if (!Array.isArray(filePaths)
      || filePaths.length > 200
      || filePaths.some((filePath) => typeof filePath !== 'string' || !path.isAbsolute(filePath))) {
      throw new Error('Invalid transient request cleanup paths');
    }
    const results = { deleted: [], skipped: [], errors: [] };

    // Restrict each cleanup call to one live collection or scratch transient root.
    const normalizedTempDir = tempDirectory ? path.normalize(tempDirectory) : null;
    const transientRoot = normalizedTempDir ? getTransientRootPath(normalizedTempDir) : null;
    if (!normalizedTempDir
      || !transientRoot
      || !isRegisteredTransientRoot(transientRoot)
      || !isPathInside(transientRoot, normalizedTempDir)) {
      return { deleted: [], skipped: filePaths.map((p) => ({ path: p, reason: 'Invalid temp directory' })), errors: [] };
    }
    let realTransientRoot;
    if (fs.existsSync(transientRoot)) {
      const realTransientBase = fs.realpathSync(getTransientDirectoryBase());
      realTransientRoot = fs.realpathSync(transientRoot);
      if (!isPathInside(realTransientBase, realTransientRoot)) {
        return { deleted: [], skipped: filePaths.map((p) => ({ path: p, reason: 'Invalid temp directory' })), errors: [] };
      }
    }
    if (!fs.existsSync(normalizedTempDir)) {
      return {
        deleted: [],
        skipped: filePaths.map((filePath) => {
          const normalizedPath = path.normalize(filePath);
          const candidateRoot = getTransientRootPath(normalizedPath);
          const trackedEntry = findTrackedTransientRequest(filePath);
          const pathKey = trackedEntry?.key;
          const trackedRequest = trackedEntry?.request;
          if (candidateRoot
            && path.relative(transientRoot, candidateRoot) === ''
            && isPathInside(normalizedTempDir, normalizedPath)
            && trackedRequest
            && path.relative(trackedRequest.lexicalRoot, candidateRoot) === '') {
            transientRequestPaths.delete(pathKey);
            return { path: filePath, reason: 'File does not exist' };
          }
          return { path: filePath, reason: 'Not a tracked transient request' };
        }),
        errors: []
      };
    }

    realTransientRoot = realTransientRoot || fs.realpathSync(transientRoot);
    const realTempDir = fs.realpathSync(normalizedTempDir);
    if (!isPathInside(realTransientRoot, realTempDir)) {
      return { deleted: [], skipped: filePaths.map((p) => ({ path: p, reason: 'Invalid temp directory' })), errors: [] };
    }

    for (const filePath of filePaths) {
      try {
        // Safety check: only delete files within the collection's temp directory
        const normalizedPath = path.normalize(filePath);
        const candidateRoot = getTransientRootPath(normalizedPath);
        const trackedEntry = findTrackedTransientRequest(normalizedPath);
        const trackedPathKey = trackedEntry?.key;
        const trackedRequest = trackedEntry?.request;
        if (path.relative(getTransientRootPath(normalizedPath) || '', transientRoot) !== ''
          || !isPathInside(normalizedTempDir, normalizedPath)
          || !hasRequestExtension(normalizedPath)
          || !findCollectionPathByItemPath(normalizedPath)
          || !trackedRequest
          || path.relative(trackedRequest.lexicalRoot, candidateRoot) !== ''
          || path.relative(trackedRequest.realRoot, realTransientRoot) !== '') {
          results.skipped.push({ path: filePath, reason: 'Not in collection temp directory' });
          continue;
        }

        // Check if file exists before trying to delete
        if (!fs.existsSync(filePath)) {
          transientRequestPaths.delete(trackedPathKey);
          results.skipped.push({ path: filePath, reason: 'File does not exist' });
          continue;
        }

        const parentPath = path.dirname(normalizedPath);
        const realParentPath = fs.realpathSync(parentPath);
        if (!isPathInside(realTransientRoot, realParentPath)
          || !samePath(realParentPath, trackedRequest.realParent)) {
          results.skipped.push({ path: filePath, reason: 'Path resolves outside transient storage' });
          continue;
        }

        // Portable Node has no unlinkat. Recheck the tracked bigint root, parent,
        // and leaf identities immediately before unlinking the pathname.
        await assertEntryIdentity(transientRoot, trackedRequest.rootIdentity, 'directory');
        await assertEntryIdentity(parentPath, trackedRequest.parentIdentity, 'directory');
        await assertEntryIdentity(normalizedPath, trackedRequest.leafIdentity, 'file');
        if (!samePath(await fs.promises.realpath(transientRoot), trackedRequest.realRoot)
          || !samePath(await fs.promises.realpath(parentPath), trackedRequest.realParent)) {
          throw new Error('Transient request path changed before deletion');
        }
        const deleted = await unlinkFileWithRetry(normalizedPath);
        if (deleted) {
          transientRequestPaths.delete(trackedPathKey);
          deleteRequestUidsUnderPath(filePath);
          results.deleted.push(filePath);
        } else {
          transientRequestPaths.delete(trackedPathKey);
          results.skipped.push({ path: filePath, reason: 'File does not exist' });
        }
      } catch (error) {
        results.errors.push({ path: filePath, error: error.message });
      }
    }

    return results;
  });

  ipcMain.handle('renderer:open-multiple-collections', async (e, collectionPaths, options = {}) => {
    if (!watcher || !mainWindow) return { opened: [], failed: [], invalid: [] };
    if (!Array.isArray(collectionPaths)) throw new Error('Collection paths must be an array');
    if (collectionPaths.length > MAX_OPEN_COLLECTIONS) {
      throw new Error(`No more than ${MAX_OPEN_COLLECTIONS} collections can be opened at once`);
    }
    const result = { opened: [], failed: [], invalid: [] };
    const seen = new Set();
    for (const requestedPath of collectionPaths) {
      if (typeof requestedPath !== 'string' || !requestedPath) {
        result.invalid.push(requestedPath);
        continue;
      }
      const collectionPath = path.resolve(requestedPath);
      const key = normalizePathForComparison(collectionPath);
      if (seen.has(key)) continue;
      seen.add(key);
      const openResult = await openAuthorizedCollection(collectionPath, options);
      if (openResult.opened) {
        result.opened.push(openResult.path);
      } else if (openResult.error) {
        result.failed.push({ path: collectionPath, error: openResult.error });
      } else {
        result.invalid.push(collectionPath);
      }
    }
    return result;
  });

  ipcMain.handle('renderer:set-collection-workspace', async (event, collectionUid, workspacePath) => {
    const session = getCollectionSession(collectionUid);
    if (!session) throw new Error('Collection is not registered in this app session');

    const workspaceReference = normalizeWorkspaceReference(workspacePath, { required: true });
    const memberships = getCollectionWorkspaces(collectionUid);
    if (['unmounting', 'cleanup-failed', 'detached'].includes(session.state)) {
      assertWorkspaceReferenceIdentity(workspaceReference);
      return { requiresOpen: true };
    }

    const collectionPath = getVerifiedCollectionPath(collectionUid);
    const existingScratchCapability = await assertWorkspaceReferenceAuthority(
      collectionUid,
      collectionPath,
      workspaceReference
    );
    const capability = existingScratchCapability || memberships.find((membership) => {
      if (!workspaceReference.workspacePath) {
        return !membership.workspacePath && membership.workspaceUid === workspaceReference.workspaceUid;
      }
      return membership.workspacePath
        && samePath(membership.workspacePath, workspaceReference.workspacePath)
        && membership.workspaceUid === workspaceReference.workspaceUid;
    });
    if (!capability) return { requiresOpen: true };

    selectCollectionWorkspace(collectionUid, capability);
    return { selected: true };
  });

  ipcMain.handle('renderer:remove-collection', async (event, collectionPath, collectionUid, workspacePath) => {
    assertCollectionSession(collectionPath, collectionUid, ['mounted']);
    const workspaceReference = normalizeWorkspaceReference(workspacePath, { required: true });
    await assertWorkspaceReferenceAuthority(collectionUid, collectionPath, workspaceReference);
    const workspaceCapability = resolveCollectionWorkspaceCapability(collectionUid, workspaceReference);
    const isScratchCollection = isScratchCollectionPath(collectionPath);
    const transientRoot = watcher?.tempDirectoryMap?.[collectionPath]
      || (isScratchCollection ? collectionPath : null);
    try {
      await teardownCollectionMount(collectionPath, collectionUid, {
        workspacePathname: workspaceCapability.workspacePath,
        workspaceUid: workspaceCapability.workspaceUid
      });
    } catch (error) {
      try {
        await requestCollectionWatcherRecovery({
          collectionPath,
          collectionUid,
          workspacePathname: workspaceCapability.workspacePath,
          workspaceUid: workspaceCapability.workspaceUid
        });
      } catch (recoveryError) {
        throw new AggregateError([error, recoveryError], 'Collection removal teardown and recovery both failed');
      }
      throw error;
    }
    forgetTrackedTransientRoot(transientRoot);
    if (isScratchCollection) {
      assertCollectionSession(collectionPath, collectionUid, ['detached']);
      try {
        await removeTransientDirectory(collectionPath);
      } catch (error) {
        if (pathEntryExists(collectionPath)) {
          try {
            await requestCollectionWatcherRecovery({
              collectionPath,
              collectionUid,
              workspacePathname: workspaceCapability.workspacePath,
              workspaceUid: workspaceCapability.workspaceUid
            });
          } catch (recoveryError) {
            throw new AggregateError([error, recoveryError], 'Scratch removal and watcher recovery both failed');
          }
        } else {
          unregisterCollectionWorkspace(collectionUid, workspaceCapability);
          unregisterCollectionSession(collectionPath, collectionUid);
          forgetCollectionPrivateContext(collectionUid);
        }
        throw error;
      }
    }

    if (!isScratchCollection && workspaceCapability.workspacePath) {
      try {
        const result = await removeCollectionFromWorkspaceObserved(workspaceCapability.workspacePath, collectionPath);
        if (!result.removedCollection) {
          throw new Error('Collection was not registered in the selected workspace configuration');
        }
      } catch (error) {
        try {
          await requestCollectionWatcherRecovery({
            collectionPath,
            collectionUid,
            workspacePathname: workspaceCapability.workspacePath,
            workspaceUid: workspaceCapability.workspaceUid
          });
        } catch (recoveryError) {
          throw new AggregateError([error, recoveryError], 'Workspace update and collection recovery both failed');
        }
        throw error;
      }
    }

    unregisterScratchCollectionPath(collectionPath);
    if (!unregisterCollectionWorkspace(collectionUid, workspaceCapability)) {
      const membershipError = new Error('Collection workspace membership disappeared during removal');
      const survivingCapabilities = getCollectionWorkspaces(collectionUid);
      if (survivingCapabilities.length > 0 && pathEntryExists(collectionPath)) {
        const recoveryCapability = survivingCapabilities[0];
        selectCollectionWorkspace(collectionUid, recoveryCapability);
        try {
          await requestCollectionWatcherRecovery({
            collectionPath,
            collectionUid,
            workspacePathname: recoveryCapability.workspacePath,
            workspaceUid: recoveryCapability.workspaceUid
          });
        } catch (recoveryError) {
          throw new AggregateError([membershipError, recoveryError], 'Collection membership removal and remount recovery both failed');
        }
      } else {
        unregisterCollectionSession(collectionPath, collectionUid);
        forgetCollectionPrivateContext(collectionUid);
      }
      throw membershipError;
    }
    const remainingCapabilities = getCollectionWorkspaces(collectionUid);
    if (remainingCapabilities.length === 0 || isScratchCollection) {
      unregisterCollectionSession(collectionPath, collectionUid);
      forgetCollectionPrivateContext(collectionUid);
    } else {
      const recoveryCapability = remainingCapabilities[0];
      selectCollectionWorkspace(collectionUid, recoveryCapability);
      try {
        await requestCollectionWatcherRecovery({
          collectionPath,
          collectionUid,
          workspacePathname: recoveryCapability.workspacePath,
          workspaceUid: recoveryCapability.workspaceUid
        });
      } catch (error) {
        const cleanupErrors = [];
        for (const capability of remainingCapabilities) {
          try {
            unregisterCollectionWorkspace(collectionUid, capability);
          } catch (cleanupError) {
            cleanupErrors.push(cleanupError);
          }
        }
        try {
          if (getCollectionSession(collectionUid)?.state === 'detached') {
            unregisterCollectionSession(collectionPath, collectionUid);
            forgetCollectionPrivateContext(collectionUid);
          }
        } catch (cleanupError) {
          cleanupErrors.push(cleanupError);
        }
        throw cleanupErrors.length
          ? new AggregateError([error, ...cleanupErrors], 'Collection membership was removed but remount recovery cleanup failed')
          : error;
      }
    }

    // Clean up AppData spec files for this collection
    try {
      cleanupSpecFilesForCollection(collectionPath);
    } catch (error) {
      console.error('Error cleaning up spec files for removed collection:', error);
    }
  });

  ipcMain.handle('renderer:import-collection', async (_event, collection, collectionLocation, options = {}) => {
    const format = options.format || DEFAULT_COLLECTION_FORMAT;
    const rawOpenAPISpec = options.rawOpenAPISpec;
    const switchGeneration = normalizeSwitchGeneration(options.switchGeneration);
    if (!['bru', 'yml'].includes(format)) throw new Error(`Invalid format: ${format}`);
    const collections = Array.isArray(collection) ? collection : [collection];
    if (collections.length > MAX_IMPORT_COLLECTIONS) {
      throw new Error(`No more than ${MAX_IMPORT_COLLECTIONS} collections can be imported at once`);
    }
    let serializedImport;
    try {
      serializedImport = JSON.stringify(collections);
    } catch {
      throw new Error('Collection import payload is not serializable');
    }
    if (Buffer.byteLength(serializedImport, 'utf8') > MAX_IMPORT_PAYLOAD_BYTES) {
      throw new Error('Collection import payload exceeds the 50 MB limit');
    }
    if (rawOpenAPISpec !== undefined) {
      let serializedSpec;
      try {
        serializedSpec = typeof rawOpenAPISpec === 'string'
          ? rawOpenAPISpec
          : JSON.stringify(rawOpenAPISpec);
      } catch {
        throw new Error('OpenAPI import payload is not serializable');
      }
      if (typeof serializedSpec !== 'string') throw new Error('OpenAPI import payload is invalid');
      if (Buffer.byteLength(serializedSpec, 'utf8') > MAX_IMPORT_PAYLOAD_BYTES) {
        throw new Error('OpenAPI import payload exceeds the 50 MB limit');
      }
    }
    if (typeof collectionLocation !== 'string'
      || !path.isAbsolute(collectionLocation)
      || !pathEntryExists(collectionLocation)) {
      throw new Error('Collection import location must be an existing absolute directory');
    }
    const collectionLocationRoot = await pinCollectionRoot(collectionLocation);
    let completedImports = 0;
    let failedImports = 0;
    const successfulImports = [];
    const failedImportItems = [];

    for (const sourceCollection of collections) {
      const coll = _.cloneDeep(sourceCollection);
      let collectionPath;
      let uid;
      let importRoot = null;
      let publishedIdentity = null;
      let destinationStarted = false;
      let workspaceCapability = null;
      try {
        if (!coll || typeof coll !== 'object' || Array.isArray(coll)) {
          throw new Error('Imported collection must be an object');
        }
        mainWindow.webContents.send('main:collection-import-started', coll.uid, { switchGeneration });

        if (coll.items !== undefined && !Array.isArray(coll.items)) {
          throw new Error('Imported collection items must be an array');
        }
        if (coll.environments !== undefined && !Array.isArray(coll.environments)) {
          throw new Error('Imported collection environments must be an array');
        }
        let importItemCount = (coll.environments || []).length;
        if (importItemCount > MAX_IMPORT_ITEMS) {
          throw new Error(`Collection import contains more than ${MAX_IMPORT_ITEMS} items`);
        }
        const pendingItems = (coll.items || []).map((item) => ({ depth: 1, item }));
        while (pendingItems.length) {
          const { depth, item } = pendingItems.pop();
          if (!item || typeof item !== 'object' || Array.isArray(item)) {
            throw new Error('Imported collection contains an invalid item');
          }
          if (depth > MAX_IMPORT_DEPTH) throw new Error(`Collection import exceeds ${MAX_IMPORT_DEPTH} folder levels`);
          importItemCount++;
          if (importItemCount > MAX_IMPORT_ITEMS) {
            throw new Error(`Collection import contains more than ${MAX_IMPORT_ITEMS} items`);
          }
          if (item.type === 'folder') {
            if (item.items !== undefined && !Array.isArray(item.items)) {
              throw new Error('Imported folder items must be an array');
            }
            for (const child of item.items || []) pendingItems.push({ depth: depth + 1, item: child });
          }
        }

        if (typeof coll.name !== 'string' || !coll.name.trim()) throw new Error('Imported collection name is required');
        let collectionName = sanitizeName(coll.name);
        if (!validateName(collectionName)) throw new Error('Imported collection name is invalid');
        collectionPath = path.join(collectionLocationRoot.logicalPath, collectionName);

        // Auto-rename if collection already exists
        if (pathEntryExists(collectionPath)) {
          const uniqueName = await findUniqueFolderName(coll.name, collectionLocationRoot.logicalPath);
          collectionName = sanitizeName(uniqueName);
          if (!validateName(collectionName)) throw new Error('Unique collection name is invalid');
          collectionPath = path.join(collectionLocationRoot.logicalPath, collectionName);
          coll.name = uniqueName;
        }
        getStrictRelativePath(collectionLocationRoot.logicalPath, collectionPath);

        const collectionTarget = await pinNewCollectionEntry(collectionLocationRoot, collectionPath);
        await assertPinnedCollectionRoot(collectionLocationRoot);
        await assertPinnedParent(collectionTarget);
        destinationStarted = true;
        await fs.promises.mkdir(collectionTarget.realPath);
        publishedIdentity = await readEntryIdentity(collectionTarget.realPath, 'directory');
        await assertPinnedCollectionRoot(collectionLocationRoot);
        await assertPinnedParent(collectionTarget);
        await assertEntryIdentity(collectionTarget.realPath, publishedIdentity, 'directory');

        uid = generateCollectionUid(collectionPath);
        authorizeCollectionSession(collectionPath, uid);
        importRoot = await pinCollectionRoot(collectionPath, uid, ['authorized']);

        const getFilenameWithFormat = (item, format) => {
          if (item?.filename) {
            const ext = path.extname(item.filename);
            if (ext === '.bru' || ext === '.yml') {
              return item.filename.replace(ext, `.${format}`);
            }
            return item.filename;
          }
          return `${item.name}.${format}`;
        };

        const createImportDirectory = async (directoryPath) => {
          const target = await pinNewCollectionEntry(importRoot, directoryPath);
          await assertPinnedCollectionRoot(importRoot);
          await assertPinnedParent(target);
          await fs.promises.mkdir(target.realPath);
          const identity = await readEntryIdentity(target.realPath, 'directory');
          await assertPinnedCollectionRoot(importRoot);
          await assertPinnedParent(target);
          await assertEntryIdentity(target.realPath, identity, 'directory');
        };

        const parseCollectionItems = async (items = [], currentPath) => {
          for (const item of items) {
            if (REQUEST_ITEM_TYPES.has(item.type)) {
              const sanitizedFilename = sanitizeName(getFilenameWithFormat(item, format));
              if (!validateName(sanitizedFilename)) throw new Error('Imported request filename is invalid');
              await itemSchema.validate(normalizeParsedRequestForSchema(item));
              const content = await stringifyRequestViaWorker(item, { format });
              await validateSerializedItemContent(content, format, item.type, item);
              const filePath = path.join(currentPath, sanitizedFilename);
              await writePinnedNewFile(importRoot, filePath, content);
            } else if (item.type === 'folder') {
              const sanitizedFolderName = sanitizeName(item?.filename || item?.name);
              if (!validateName(sanitizedFolderName)) throw new Error('Imported folder name is invalid');
              const folderPath = path.join(currentPath, sanitizedFolderName);
              await createImportDirectory(folderPath);

              if (item?.root?.meta?.name) {
                const folderFilePath = path.join(folderPath, `folder.${format}`);
                const folderRoot = _.cloneDeep(item.root);
                folderRoot.meta.seq = item.seq;
                const folderContent = await stringifyFolder(folderRoot, { format });
                await writePinnedNewFile(importRoot, folderFilePath, folderContent);
              }

              if (item.items && item.items.length) {
                await parseCollectionItems(item.items, folderPath);
              }
            } else if (item.type === 'js') {
              const sanitizedFilename = sanitizeName(item?.filename || `${item.name}.js`);
              if (!validateName(sanitizedFilename) || typeof item.fileContent !== 'string') {
                throw new Error('Imported script file is invalid');
              }
              const filePath = path.join(currentPath, sanitizedFilename);
              await writePinnedNewFile(importRoot, filePath, item.fileContent);
            } else {
              throw new Error(`Unsupported imported item type: ${item.type}`);
            }
          }
        };

        const parseEnvironments = async (environments = [], collectionPath) => {
          const envDirPath = path.join(collectionPath, 'environments');
          await createImportDirectory(envDirPath);

          for (const env of environments) {
            if (!env || typeof env !== 'object' || Array.isArray(env) || typeof env.name !== 'string') {
              throw new Error('Imported environment is invalid');
            }
            const content = await stringifyEnvironment(env, { format });
            const sanitizedEnvFilename = sanitizeName(`${env.name}.${format}`);
            if (!validateName(sanitizedEnvFilename)) throw new Error('Imported environment filename is invalid');
            const filePath = path.join(envDirPath, sanitizedEnvFilename);
            await writePinnedNewFile(importRoot, filePath, content);
          }
        };

        const getBrunoJsonConfig = (collection) => {
          let brunoConfig = _.cloneDeep(collection.brunoConfig);

          if (!brunoConfig) {
            brunoConfig = {
              name: collection.name,
              type: 'collection',
              ignore: ['node_modules', '.git']
            };
          }
          if (typeof brunoConfig !== 'object' || Array.isArray(brunoConfig)) {
            throw new Error('Imported collection config must be an object');
          }
          if (brunoConfig.proxy) {
            brunoConfig.proxy = transformProxyConfig(brunoConfig.proxy);
          }
          return brunoConfig;
        };
        const brunoConfig = getBrunoJsonConfig(coll);

        // Convert absolute local file paths to collection-relative (git-shareable)
        if (Array.isArray(brunoConfig.openapi)) {
          for (const entry of brunoConfig.openapi) {
            if (entry.sourceUrl && path.isAbsolute(entry.sourceUrl)) {
              entry.sourceUrl = path.relative(collectionPath, entry.sourceUrl);
            }
          }
        }

        if (format === 'yml') {
          brunoConfig.opencollection = '1.0.0';
          const collectionContent = await stringifyCollection(coll.root, brunoConfig, { format });
          await writePinnedNewFile(importRoot, path.join(collectionPath, 'opencollection.yml'), collectionContent);
        } else if (format === 'bru') {
          const bruJsonConfig = { ...brunoConfig, version: '1' };
          if (brunoConfig.version) {
            bruJsonConfig.collectionVersion = brunoConfig.version;
          }
          const stringifiedBrunoConfig = await stringifyJson(bruJsonConfig);
          await writePinnedNewFile(importRoot, path.join(collectionPath, 'bruno.json'), stringifiedBrunoConfig);

          const collectionContent = await stringifyCollection(coll.root, brunoConfig, { format });
          await writePinnedNewFile(importRoot, path.join(collectionPath, 'collection.bru'), collectionContent);
        }

        await parseCollectionItems(coll.items, collectionPath);
        await parseEnvironments(coll.environments, collectionPath);

        // Save OpenAPI spec file for sync support
        if (rawOpenAPISpec && brunoConfig.openapi?.length) {
          const specContent = typeof rawOpenAPISpec === 'string'
            ? rawOpenAPISpec
            : JSON.stringify(rawOpenAPISpec, null, 2);
          await saveSpecAndUpdateMetadata({ collectionPath, specContent });
        }

        const workspaceReference = normalizeWorkspaceReference(options);
        if (workspaceReference) {
          const registered = await registerVerifiedCollectionWorkspace(uid, collectionPath, workspaceReference);
          workspaceCapability = registered.capability;
        }

        await recoverCollectionBeforeRead(mainWindow, collectionPath);
        const { size, filesCount } = await getPinnedCollectionStats(importRoot);
        brunoConfig.size = size;
        brunoConfig.filesCount = filesCount;

        mainWindow.webContents.send('main:collection-import-ended', coll.uid, { switchGeneration });
        emitCollectionOpened(collectionPath, uid, brunoConfig, {
          ...getWorkspaceEventContext(
            workspaceReference,
            workspaceCapability,
            switchGeneration
          )
        });

        successfulImports.push({
          path: collectionPath,
          name: coll.name
        });
        // Increment completed imports
        completedImports++;
      } catch (error) {
        const cleanupErrors = [];
        let preserveCollection = false;
        if (workspaceCapability && uid) {
          try {
            unregisterCollectionWorkspace(uid, workspaceCapability);
          } catch (cleanupError) {
            preserveCollection = true;
            cleanupErrors.push(cleanupError);
          }
        }
        if (uid && getCollectionSession(uid)) {
          try {
            unregisterCollectionSession(collectionPath, uid);
            forgetCollectionPrivateContext(uid);
          } catch (cleanupError) {
            preserveCollection = true;
            cleanupErrors.push(cleanupError);
          }
        }
        if (collectionPath) {
          try {
            cleanupSpecFilesForCollection(collectionPath);
          } catch (cleanupError) {
            cleanupErrors.push(cleanupError);
          }
        }
        if (destinationStarted && collectionPath && pathEntryExists(collectionPath)) {
          if (!publishedIdentity) {
            preserveCollection = true;
            cleanupErrors.push(new Error('Incomplete import destination could not be safely identified for cleanup'));
          } else if (!preserveCollection) {
            try {
              await assertEntryIdentity(collectionPath, publishedIdentity, 'directory');
              await removeDirectoryWithRetry(collectionPath, { recursive: true });
            } catch (cleanupError) {
              cleanupErrors.push(cleanupError);
            }
          }
        }
        let failure = error;
        if (cleanupErrors.length) {
          failure = annotateMoveFailure(
            new AggregateError([error, ...cleanupErrors], 'Collection import failed and rollback was incomplete'),
            collectionPath && pathEntryExists(collectionPath) ? collectionPath : null
          );
        }
        try {
          mainWindow.webContents.send('main:collection-import-failed', coll?.uid, {
            message: `Error ${failure.message}`,
            switchGeneration
          });
        } catch (notificationError) {
          console.error('Failed to report collection import failure:', notificationError);
        }
        failedImportItems.push({
          error: failure.message,
          name: coll?.name || null,
          path: collectionPath || null,
          survivingPath: failure.survivingPath || null
        });
        console.error(`Failed to import collection: ${coll?.name || 'unknown'}, Error: ${failure.message}`);

        // Increment failed imports
        failedImports++;

        // Continue with next collection instead of breaking
        continue;
      }
    }

    // Send final status when all collections have been processed (either succeeded or failed)
    if ((completedImports + failedImports) === collections.length) {
      mainWindow.webContents.send('main:all-collections-import-ended', {
        message: `Import completed. ${completedImports} collections imported successfully, ${failedImports} failed.`,
        status: {
          total: collections.length,
          succeeded: completedImports,
          failed: failedImports
        },
        switchGeneration
      });
    }

    return {
      success: {
        count: completedImports,
        items: successfulImports
      },
      failed: {
        count: failedImports,
        items: failedImportItems
      }
    };
  });

  ipcMain.handle('renderer:clone-folder', async (event, itemFolder, collectionPath, collectionPathname) => {
    try {
      if (isTransientPath(collectionPath)) {
        throw new Error('Folders cannot be cloned into transient storage');
      }
      validatePathIsInsideCollection(collectionPath, { collectionPathname, strictDescendant: true });
      await withMountedCollectionOperation(collectionPath, { collectionPathname }, async (operation) => {
        const format = getCollectionFormat(collectionPathname);
        const createdEntries = [];
        const createFolder = async (folderPath) => {
          const target = await pinNewCollectionEntry(operation.root, folderPath);
          await assertCollectionMutationCommit(operation);
          await assertPinnedParent(target);
          await fs.promises.mkdir(target.realPath);
          const identity = await readEntryIdentity(target.realPath, 'directory');
          createdEntries.push({ path: target.realPath, identity, type: 'directory' });
        };
        const createFile = async (filePath, content) => {
          const identity = await writeAuthorizedNewFile(filePath, content, operation);
          createdEntries.push({ path: filePath, identity, type: 'file' });
        };
        const createItems = async (items = [], currentPath) => {
          for (const item of items) {
            if (REQUEST_TYPES.includes(item.type) || item.type === 'app') {
              const baseName = path.parse(item.filename || '').name;
              if (!validateName(baseName)) throw new Error('Cloned request filename is invalid');
              const newFilename = `${baseName}.${format}`;
              const content = await stringifyRequestViaWorker(item, { format });
              await validateSerializedItemContent(content, format, item.type, item);
              await createFile(path.join(currentPath, newFilename), content);
            } else if (item.type === 'folder') {
              if (item.filename !== path.basename(item.filename || '') || !validateName(item.filename)) {
                throw new Error('Cloned folder filename is invalid');
              }
              const folderPath = path.join(currentPath, item.filename);
              await createFolder(folderPath);
              if (item.root) {
                const folderRoot = _.cloneDeep(item.root);
                folderRoot.meta = folderRoot.meta || {};
                folderRoot.meta.name = item.name || folderRoot.meta.name || item.filename;
                await createFile(
                  path.join(folderPath, `folder.${format}`),
                  await stringifyFolder(folderRoot, { format })
                );
              }
              await createItems(item.items || [], folderPath);
            } else {
              throw new Error(`Unsupported cloned item type: ${item.type}`);
            }
          }
        };

        try {
          await createFolder(collectionPath);
          if (itemFolder.root) {
            await createFile(
              path.join(collectionPath, `folder.${format}`),
              await stringifyFolder(itemFolder.root, { format })
            );
          }
          await createItems(itemFolder.items || [], collectionPath);
        } catch (error) {
          const rollbackErrors = [];
          for (const entry of createdEntries.reverse()) {
            try {
              await assertEntryIdentity(entry.path, entry.identity, entry.type);
              if (entry.type === 'directory') await removeDirectoryWithRetry(entry.path);
              else await unlinkFileWithRetry(entry.path);
            } catch (rollbackError) {
              if (rollbackError.code !== 'ENOENT') rollbackErrors.push(rollbackError);
            }
          }
          if (rollbackErrors.length) {
            throw new AggregateError([error, ...rollbackErrors], `Folder clone failed and rollback left data at ${collectionPath}`);
          }
          throw error;
        }
      });
    } catch (error) {
      return Promise.reject(error);
    }
  });

  ipcMain.handle('renderer:resequence-items', async (event, itemsToResequence, collectionPathname) => {
    try {
      if (!Array.isArray(itemsToResequence)) throw new Error('Items to resequence must be an array');
      await withMountedCollectionOperation(collectionPathname, { collectionPathname }, async (operation) => {
        const format = getCollectionFormat(collectionPathname);
        const changes = [];
        const changePaths = new Set();
        for (const item of itemsToResequence) {
          if (!Number.isSafeInteger(item?.seq) || item.seq < 1) throw new Error('Item sequence is invalid');
          if (isTransientPath(item.pathname)) {
            throw new Error('Transient items cannot be resequenced on disk');
          }
          validatePathIsInsideCollection(item.pathname, {
            collectionPathname,
            strictDescendant: true
          });

          if (item.type === 'folder') {
            const folderEntry = await pinExistingCollectionEntry(operation.root, item.pathname, 'directory');
            const folderRootPath = path.join(item.pathname, `folder.${format}`);
            let folderJsonData = {
              meta: { name: path.basename(item.pathname), seq: item.seq }
            };
            if (pathEntryExists(folderRootPath)) {
              const rootEntry = await pinExistingCollectionEntry(operation.root, folderRootPath, 'file');
              const originalContent = await readPinnedFile(rootEntry);
              folderJsonData = await parseFolder(originalContent, { format });
              folderJsonData.meta = folderJsonData.meta || { name: path.basename(item.pathname) };
              if (folderJsonData.meta.seq === item.seq) continue;
              folderJsonData.meta.seq = item.seq;
              await assertPinnedCollectionEntry(folderEntry);
              changes.push({
                content: await stringifyFolder(folderJsonData, { format }),
                entry: rootEntry,
                originalContent,
                pathname: folderRootPath,
                type: 'existing'
              });
            } else {
              await assertPinnedCollectionEntry(folderEntry);
              changes.push({
                content: await stringifyFolder(folderJsonData, { format }),
                entry: await pinNewCollectionEntry(operation.root, folderRootPath),
                pathname: folderRootPath,
                type: 'new'
              });
            }
          } else if (REQUEST_TYPES.includes(item.type)) {
            const entry = await pinExistingCollectionEntry(operation.root, item.pathname, 'file');
            const itemToSave = transformRequestToSaveToFilesystem(item);
            await itemSchema.validate(normalizeParsedRequestForSchema(itemToSave));
            const content = await stringifyRequestViaWorker(itemToSave, { format });
            await validateSerializedItemContent(content, format, item.type, itemToSave);
            changes.push({
              content,
              entry,
              originalContent: await readPinnedFile(entry),
              pathname: item.pathname,
              type: 'existing'
            });
          } else if (item.type === 'app') {
            const entry = await pinExistingCollectionEntry(operation.root, item.pathname, 'file');
            const originalContent = await readPinnedFile(entry);
            const appJson = await validateSerializedItemContent(originalContent, format, 'app');
            if (appJson.seq === item.seq) continue;
            appJson.seq = item.seq;
            const newContent = stringifyRequest(appJson, { format });
            await validateSerializedItemContent(newContent, format, 'app', appJson);
            changes.push({
              content: newContent,
              entry,
              originalContent,
              pathname: item.pathname,
              type: 'existing'
            });
          } else {
            throw new Error(`Unsupported item type for resequence: ${item.type}`);
          }

          const change = changes[changes.length - 1];
          if (change) {
            const key = normalizePathForComparison(path.resolve(change.pathname));
            if (changePaths.has(key)) throw new Error(`Duplicate resequence target: ${change.pathname}`);
            changePaths.add(key);
          }
        }

        const committed = [];
        try {
          for (const change of changes) {
            if (change.type === 'new') {
              change.identity = await writeAuthorizedNewFile(
                change.pathname,
                change.content,
                operation,
                change.entry
              );
            } else {
              await writeAuthorizedExistingFile(
                change.pathname,
                change.content,
                operation,
                change.entry
              );
            }
            committed.push(change);
          }
        } catch (error) {
          const rollbackErrors = [];
          for (const change of committed.reverse()) {
            try {
              if (change.type === 'new') {
                await assertEntryIdentity(change.pathname, change.identity, 'file');
                await unlinkFileWithRetry(change.pathname);
              } else {
                await writeAuthorizedExistingFile(
                  change.pathname,
                  change.originalContent,
                  operation,
                  change.entry
                );
              }
            } catch (rollbackError) {
              rollbackErrors.push(rollbackError);
            }
          }
          if (rollbackErrors.length) {
            throw new AggregateError([error, ...rollbackErrors], 'Resequence failed and rollback was incomplete');
          }
          throw error;
        }
      });
      return true;
    } catch (error) {
      console.error('Error in resequence-items:', error);
      return Promise.reject(error);
    }
  });

  const moveCollectionEntryByRename = async (sourcePathname, targetDirname, expectedType = null) => {
    if (isTransientPath(sourcePathname) || isTransientPath(targetDirname)) {
      throw new Error('Transient items cannot be moved');
    }
    const sourceCollectionPath = validatePathIsInsideCollection(sourcePathname, { strictDescendant: true });
    const targetCollectionPath = validatePathIsInsideCollection(targetDirname);
    return withMountedCollectionOperations([sourceCollectionPath, targetCollectionPath], async (operations) => {
      const sourceOperation = operations.get(normalizePathForComparison(path.resolve(sourceCollectionPath)));
      const targetOperation = operations.get(normalizePathForComparison(path.resolve(targetCollectionPath)));
      const sourceEntry = await pinExistingCollectionEntry(sourceOperation.root, sourcePathname, expectedType);
      const targetDirectory = await pinExistingCollectionEntry(targetOperation.root, targetDirname, 'directory');
      if (sourceEntry.identity.type === 'directory' && isPathInside(sourceEntry.realPath, targetDirectory.realPath)) {
        throw new Error('A folder cannot be moved into itself');
      }
      const targetPathname = path.join(targetDirname, path.basename(sourcePathname));
      const targetEntry = await pinNewCollectionEntry(targetOperation.root, targetPathname);
      await assertCollectionMutationCommit(sourceOperation);
      if (targetOperation !== sourceOperation) await assertCollectionMutationCommit(targetOperation);
      await assertPinnedCollectionEntry(sourceEntry);
      await assertPinnedCollectionEntry(targetDirectory);
      await assertPinnedParent(targetEntry);
      const renameProof = await createRenameProof(sourceEntry);
      try {
        await renameEntryWithRetry(sourceEntry.logicalPath, targetEntry.realPath);
      } catch (error) {
        if (error.code === 'EXDEV' || RENAME_RETRY_CODES.has(error.code)) {
          await moveCollectionEntryAcrossDevices({
            sourceOperation,
            targetOperation,
            sourceEntry,
            targetEntry,
            targetPathname,
            renameProof
          });
          moveRequestUidsUnderPath(sourcePathname, targetPathname);
          return targetPathname;
        }
        await cleanupRenameProof(sourceEntry.logicalPath, renameProof);
        throw error;
      }
      try {
        await assertRenameProof(targetEntry.realPath, renameProof);
        moveRequestUidsUnderPath(sourcePathname, targetPathname);
        await cleanupRenameProof(targetEntry.realPath, renameProof);
      } catch (error) {
        try {
          await assertRenameProof(targetEntry.realPath, renameProof);
          await assertPinnedParent(sourceEntry);
          await renameEntryWithRetry(targetEntry.realPath, sourceEntry.logicalPath);
          await assertRenameProof(sourceEntry.logicalPath, renameProof);
          await cleanupRenameProof(sourceEntry.logicalPath, renameProof);
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], `Item move failed and rollback left data at ${targetPathname}`);
        }
        throw error;
      }
      return targetPathname;
    });
  };

  ipcMain.handle('renderer:move-item', async (event, { targetDirname, sourcePathname }) => {
    try {
      return await moveCollectionEntryByRename(sourcePathname, targetDirname);
    } catch (error) {
      return Promise.reject(error);
    }
  });

  ipcMain.handle('renderer:move-item-cross-format', async (event, { targetDirname, sourcePathname, sourceFormat, targetFormat }) => {
    try {
      if (isTransientPath(sourcePathname) || isTransientPath(targetDirname)) {
        throw new Error('Transient items cannot be moved');
      }
      const sourceCollectionPath = validatePathIsInsideCollection(sourcePathname, { strictDescendant: true });
      const targetCollectionPath = validatePathIsInsideCollection(targetDirname);
      const newPathname = await withMountedCollectionOperations(
        [sourceCollectionPath, targetCollectionPath],
        async (operations) => {
          const sourceOperation = operations.get(normalizePathForComparison(path.resolve(sourceCollectionPath)));
          const targetOperation = operations.get(normalizePathForComparison(path.resolve(targetCollectionPath)));
          const actualSourceFormat = getCollectionFormat(sourceCollectionPath);
          const actualTargetFormat = getCollectionFormat(targetCollectionPath);
          if (sourceFormat !== actualSourceFormat || targetFormat !== actualTargetFormat) {
            throw new Error('Move formats do not match their collections');
          }
          const sourceEntry = await pinExistingCollectionEntry(sourceOperation.root, sourcePathname, 'file');
          const targetDirectory = await pinExistingCollectionEntry(targetOperation.root, targetDirname, 'directory');
          const filenameWithoutExt = path.basename(sourcePathname).replace(/\.(bru|yml|yaml)$/, '');
          if (!validateName(filenameWithoutExt)) throw new Error('Move filename is invalid');
          const targetFilename = `${filenameWithoutExt}.${actualTargetFormat}`;
          const targetPathname = path.join(targetDirname, targetFilename);
          const targetEntry = await pinNewCollectionEntry(targetOperation.root, targetPathname);
          const sourceContent = await readPinnedFile(sourceEntry);
          const parsedRequest = await validateSerializedItemContent(sourceContent, actualSourceFormat);
          const finalContent = stringifyRequest(parsedRequest, { format: actualTargetFormat });
          await validateSerializedItemContent(finalContent, actualTargetFormat, parsedRequest.type, parsedRequest);
          await assertPinnedCollectionEntry(targetDirectory);
          const targetIdentity = await writeAuthorizedNewFile(
            targetPathname,
            finalContent,
            targetOperation,
            targetEntry
          );
          try {
            await assertCollectionMutationCommit(sourceOperation);
            if (targetOperation !== sourceOperation) await assertCollectionMutationCommit(targetOperation);
            await assertPinnedCollectionEntry(sourceEntry);
            await assertEntryIdentity(targetPathname, targetIdentity, 'file');
            await unlinkFileWithRetry(sourceEntry.logicalPath);
            moveRequestUidsUnderPath(sourcePathname, targetPathname);
          } catch (error) {
            const rollbackErrors = [];
            if (!pathEntryExists(sourcePathname)) {
              try {
                await writeAuthorizedNewFile(sourcePathname, sourceContent, sourceOperation);
              } catch (rollbackError) {
                rollbackErrors.push(rollbackError);
              }
            }
            try {
              await assertEntryIdentity(targetPathname, targetIdentity, 'file');
              await unlinkFileWithRetry(targetPathname);
            } catch (rollbackError) {
              rollbackErrors.push(rollbackError);
            }
            if (rollbackErrors.length) {
              throw new AggregateError([error, ...rollbackErrors], `Cross-format move failed and rollback left data at ${targetPathname}`);
            }
            throw error;
          }
          return targetPathname;
        }
      );
      return { newPathname };
    } catch (error) {
      return Promise.reject(error);
    }
  });

  ipcMain.handle('renderer:move-folder-item', async (event, folderPath, destinationPath) => {
    try {
      return await moveCollectionEntryByRename(folderPath, destinationPath, 'directory');
    } catch (error) {
      return Promise.reject(error);
    }
  });

  const writeBrunoConfig = async (brunoConfig, collectionPath, collectionRoot, operation) => {
    const transformedBrunoConfig = transformBrunoConfigBeforeSave(_.cloneDeep(brunoConfig));
    const format = getCollectionFormat(collectionPath);

    if (format === 'bru') {
      const brunoConfigPath = path.join(collectionPath, 'bruno.json');
      const configEntry = await pinExistingCollectionEntry(operation.root, brunoConfigPath, 'file');
      const content = await stringifyJson(transformedBrunoConfig);
      await writeAuthorizedExistingFile(brunoConfigPath, content, operation, configEntry);
    } else if (format === 'yml') {
      // opencollection.yml holds both config AND the collection root. If the caller
      // didn't supply a root (e.g. a config-only update before the tree finished
      // loading), recover it from disk so request defaults/docs/scripts aren't wiped.
      let rootToWrite = collectionRoot;
      const ocYmlPath = path.join(collectionPath, 'opencollection.yml');
      const configEntry = await pinExistingCollectionEntry(operation.root, ocYmlPath, 'file');
      if (!rootToWrite) {
        rootToWrite = parseCollection(await readPinnedFile(configEntry), { format }).collectionRoot;
      }
      const content = await stringifyCollection(rootToWrite, transformedBrunoConfig, { format });
      await writeAuthorizedExistingFile(ocYmlPath, content, operation, configEntry);
    } else {
      throw new Error(`Invalid collection format: ${format}`);
    }
  };

  ipcMain.handle('renderer:update-bruno-config', async (event, brunoConfig, collectionPath, collectionRoot) => {
    try {
      validatePathIsInsideCollection(collectionPath);
      await withMountedCollectionOperation(collectionPath, { collectionPathname: collectionPath }, async (operation) => {
        await writeBrunoConfig(brunoConfig, collectionPath, collectionRoot, operation);
      });
    } catch (error) {
      return Promise.reject(error);
    }
  });

  ipcMain.handle('renderer:ignore-folder', async (event, collectionUid, collectionPath, collectionRoot, brunoConfig, folderPath) => {
    try {
      validatePathIsInsideCollection(folderPath, { collectionPathname: collectionPath, strictDescendant: true });
      const relativePath = path.relative(collectionPath, folderPath).replace(/\\/g, '/');
      const existingIgnores = brunoConfig?.ignore || [];
      const updatedBrunoConfig = {
        ...brunoConfig,
        ignore: [...new Set([...existingIgnores, relativePath])]
      };

      await withMountedCollectionOperation(collectionPath, { collectionPathname: collectionPath }, async (operation) => {
        if (operation.collectionUid !== collectionUid) throw new Error('Collection UID does not match its path');
        await pinExistingCollectionEntry(operation.root, folderPath, 'directory');
        await writeBrunoConfig(updatedBrunoConfig, collectionPath, collectionRoot, operation);
      });
      setBrunoConfig(collectionUid, updatedBrunoConfig);
      collectionWatcher.unlinkItemPathInWatcher(folderPath);

      return updatedBrunoConfig;
    } catch (error) {
      return Promise.reject(error);
    }
  });

  ipcMain.handle('renderer:open-devtools', async () => {
    mainWindow.webContents.openDevTools();
  });

  ipcMain.handle('renderer:load-gql-schema-file', async () => {
    try {
      const { filePaths } = await dialog.showOpenDialog(mainWindow, {
        properties: ['openFile']
      });
      if (filePaths.length === 0) {
        return;
      }

      const jsonData = readFileSyncBounded(filePaths[0], MAX_IMPORT_PAYLOAD_BYTES);
      return safeParseJSON(jsonData);
    } catch (err) {
      return Promise.reject(new Error('Failed to load GraphQL schema file'));
    }
  });

  const updateCookiesAndNotify = async () => {
    const domainsWithCookies = await getDomainsWithCookies();
    mainWindow.webContents.send(
      'main:cookies-update',
      safeParseJSON(safeStringifyJSON(domainsWithCookies))
    );
    cookiesStore.saveCookieJar();
  };

  // Delete all cookies for a domain
  ipcMain.handle('renderer:delete-cookies-for-domain', async (event, domain) => {
    try {
      await deleteCookiesForDomain(domain);
      await updateCookiesAndNotify();
    } catch (error) {
      return Promise.reject(error);
    }
  });

  ipcMain.handle('renderer:delete-cookie', async (event, domain, path, cookieKey) => {
    try {
      await deleteCookie(domain, path, cookieKey);
      await updateCookiesAndNotify();
    } catch (error) {
      return Promise.reject(error);
    }
  });

  ipcMain.handle('renderer:stringify-request', async (event, request, format = 'bru') => {
    try {
      if (!['bru', 'yml'].includes(format) || !request || typeof request !== 'object' || Array.isArray(request)) {
        throw new Error('Invalid request data');
      }
      const serializedRequest = JSON.stringify(request);
      if (Buffer.byteLength(serializedRequest, 'utf8') > MAX_TRANSIENT_REQUEST_BYTES) {
        throw new Error('Request data exceeds the 50 MB limit');
      }
      await itemSchema.validate(request);
      if (!TRANSIENT_ITEM_TYPES.has(request.type)) {
        throw new Error('Unsupported request type');
      }
      const content = await stringifyRequestViaWorker(request, { format });
      if (Buffer.byteLength(content, 'utf8') > MAX_TRANSIENT_REQUEST_BYTES) {
        throw new Error('Request content exceeds the 50 MB limit');
      }
      await validateSerializedItemContent(content, format, request.type, request);
      return content;
    } catch {
      return Promise.reject(new Error('Request could not be converted to File Mode'));
    }
  });

  ipcMain.handle('renderer:convert-to-json', async (event, item, content, format = 'bru') => {
    try {
      const jsonContent = await parseRequestViaWorker(content, { format });
      const json = hydrateRequestWithUuid(jsonContent, item?.pathname);
      return json;
    } catch (error) {
      return Promise.reject(new Error('Invalid request content'));
    }
  });

  // add cookie
  ipcMain.handle('renderer:add-cookie', async (event, domain, cookie) => {
    try {
      await addCookieForDomain(domain, cookie);
      await updateCookiesAndNotify();
    } catch (error) {
      return Promise.reject(error);
    }
  });

  // modify cookie
  ipcMain.handle('renderer:modify-cookie', async (event, domain, oldCookie, cookie) => {
    try {
      await modifyCookieForDomain(domain, oldCookie, cookie);
      await updateCookiesAndNotify();
    } catch (error) {
      return Promise.reject(error);
    }
  });

  ipcMain.handle('renderer:get-parsed-cookie', async (event, cookieStr) => {
    try {
      return parseCookieString(cookieStr);
    } catch (error) {
      return Promise.reject(error);
    }
  });

  ipcMain.handle('renderer:create-cookie-string', async (event, cookie) => {
    try {
      return createCookieString(cookie);
    } catch (error) {
      return Promise.reject(error);
    }
  });

  ipcMain.handle('renderer:save-collection-security-config', async (event, collectionPath, securityConfig) => {
    try {
      collectionSecurityStore.setSecurityConfigForCollection(collectionPath, {
        jsSandboxMode: securityConfig.jsSandboxMode
      });
    } catch (error) {
      return Promise.reject(error);
    }
  });

  ipcMain.handle('renderer:get-collection-security-config', async (event, collectionPath) => {
    try {
      return collectionSecurityStore.getSecurityConfigForCollection(collectionPath);
    } catch (error) {
      return Promise.reject(error);
    }
  });

  ipcMain.handle('renderer:update-ui-state-snapshot', async (event, { type, data }) => {
    try {
      await snapshotManager.update({ type, data });
    } catch (error) {
      throw new Error(error.message);
    }
  });

  ipcMain.handle('renderer:fetch-oauth2-credentials', async (event, { itemUid, request, collection, workspaceContext }) => {
    try {
      if (request.oauth2) {
        let requestCopy = _.cloneDeep(request);
        const { uid: collectionUid, pathname: collectionPath, runtimeVariables, environments = [], activeEnvironmentUid } = collection;
        const environment = _.find(environments, (e) => e.uid === activeEnvironmentUid);
        const envVars = getEnvVars(environment);
        const { processEnvVars } = resolveRequestProcessEnv(collectionUid, workspaceContext);
        const partialItem = { uid: itemUid };
        const requestTreePath = getTreePathFromCollectionToItem(collection, partialItem);
        mergeVars(collection, requestCopy, requestTreePath);
        const globalEnvironmentVariables = collection.globalEnvironmentVariables;
        const promptVariables = collection.promptVariables;
        interpolateVars(requestCopy, envVars, runtimeVariables, processEnvVars);
        const { oauth2: { grantType, accessTokenUrl, refreshTokenUrl }, collectionVariables, folderVariables, requestVariables } = requestCopy || {};

        // For OAuth2 token requests, use accessTokenUrl for cert/proxy config instead of main request URL
        let certsAndProxyConfigForTokenUrl = null;
        let certsAndProxyConfigForRefreshUrl = null;

        if (accessTokenUrl && grantType !== 'implicit') {
          const interpolatedTokenUrl = interpolateString(accessTokenUrl, {
            globalEnvironmentVariables,
            collectionVariables,
            envVars,
            folderVariables,
            requestVariables,
            runtimeVariables,
            processEnvVars,
            promptVariables
          });
          let tokenRequestForConfig = { ...requestCopy, url: interpolatedTokenUrl };
          certsAndProxyConfigForTokenUrl = await getCertsAndProxyConfig({
            collectionUid,
            collection,
            request: tokenRequestForConfig,
            envVars,
            runtimeVariables,
            processEnvVars,
            collectionPath,
            globalEnvironmentVariables
          });
        }

        // For refresh token requests, use refreshTokenUrl if available, otherwise accessTokenUrl
        const tokenUrlForRefresh = refreshTokenUrl || accessTokenUrl;
        if (tokenUrlForRefresh && grantType !== 'implicit') {
          const interpolatedRefreshUrl = interpolateString(tokenUrlForRefresh, {
            globalEnvironmentVariables,
            collectionVariables,
            envVars,
            folderVariables,
            requestVariables,
            runtimeVariables,
            processEnvVars,
            promptVariables
          });
          let refreshRequestForConfig = { ...requestCopy, url: interpolatedRefreshUrl };
          certsAndProxyConfigForRefreshUrl = await getCertsAndProxyConfig({
            collectionUid,
            collection,
            request: refreshRequestForConfig,
            envVars,
            runtimeVariables,
            processEnvVars,
            collectionPath,
            globalEnvironmentVariables
          });
        }

        const handleOAuth2Response = (response) => {
          if (response.error && !response.debugInfo) {
            throw new Error(response.error);
          }
          return response;
        };

        switch (grantType) {
          case 'authorization_code':
            interpolateVars(requestCopy, envVars, runtimeVariables, processEnvVars);
            return await getOAuth2TokenUsingAuthorizationCode({
              request: requestCopy,
              collectionUid,
              forceFetch: true,
              certsAndProxyConfigForTokenUrl,
              certsAndProxyConfigForRefreshUrl
            }).then(handleOAuth2Response);

          case 'client_credentials':
            interpolateVars(requestCopy, envVars, runtimeVariables, processEnvVars);
            return await getOAuth2TokenUsingClientCredentials({
              request: requestCopy,
              collectionUid,
              forceFetch: true,
              certsAndProxyConfigForTokenUrl,
              certsAndProxyConfigForRefreshUrl
            }).then(handleOAuth2Response);

          case 'password':
            interpolateVars(requestCopy, envVars, runtimeVariables, processEnvVars);
            return await getOAuth2TokenUsingPasswordCredentials({
              request: requestCopy,
              collectionUid,
              forceFetch: true,
              certsAndProxyConfigForTokenUrl,
              certsAndProxyConfigForRefreshUrl
            }).then(handleOAuth2Response);

          case 'implicit':
            interpolateVars(requestCopy, envVars, runtimeVariables, processEnvVars);
            return await getOAuth2TokenUsingImplicitGrant({
              request: requestCopy,
              collectionUid,
              forceFetch: true
            }).then(handleOAuth2Response);

          default:
            return {
              error: `Unsupported grant type: ${grantType}`,
              credentials: null,
              url: null,
              collectionUid,
              credentialsId: null
            };
        }
      }
    } catch (error) {
      return Promise.reject(error);
    }
  });

  ipcMain.handle('renderer:refresh-oauth2-credentials', async (event, { itemUid, request, collection, workspaceContext }) => {
    try {
      if (request.oauth2) {
        let requestCopy = _.cloneDeep(request);
        const { uid: collectionUid, pathname: collectionPath, runtimeVariables, environments = [], activeEnvironmentUid } = collection;
        const environment = _.find(environments, (e) => e.uid === activeEnvironmentUid);
        const envVars = getEnvVars(environment);
        const { processEnvVars } = resolveRequestProcessEnv(collectionUid, workspaceContext);
        const partialItem = { uid: itemUid };
        const requestTreePath = getTreePathFromCollectionToItem(collection, partialItem);
        mergeVars(collection, requestCopy, requestTreePath);
        interpolateVars(requestCopy, envVars, runtimeVariables, processEnvVars);
        const globalEnvironmentVariables = collection.globalEnvironmentVariables;

        const certsAndProxyConfig = await getCertsAndProxyConfig({
          collectionUid,
          collection,
          request: requestCopy,
          envVars,
          runtimeVariables,
          processEnvVars,
          collectionPath,
          globalEnvironmentVariables
        });

        let { credentials, url, credentialsId, debugInfo } = await refreshOauth2Token({ requestCopy, collectionUid, certsAndProxyConfig });
        return { credentials, url, collectionUid, credentialsId, debugInfo };
      }
    } catch (error) {
      return Promise.reject(error);
    }
  });

  ipcMain.handle('renderer:cancel-oauth2-authorization-request', async () => {
    try {
      const cancelled = cancelOAuth2AuthorizationRequest();
      return { success: true, cancelled };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ipcMain.handle('renderer:is-oauth2-authorization-request-in-progress', () => {
    return isOauth2AuthorizationRequestInProgress();
  });

  // todo: could be removed
  ipcMain.handle('renderer:load-request-via-worker', async (event, { collectionUid, pathname }) => {
    let fileStats;
    try {
      fileStats = fs.statSync(pathname);
      if (hasBruExtension(pathname)) {
        const file = {
          meta: {
            collectionUid,
            pathname,
            name: path.basename(pathname)
          }
        };
        let bruContent = readFileSyncBounded(pathname);
        const metaJson = parseBruFileMeta(bruContent);
        file.data = metaJson;
        file.loading = true;
        file.partial = true;
        file.size = sizeInMB(fileStats?.size);
        hydrateRequestWithUuid(file.data, pathname);
        mainWindow.webContents.send('main:collection-tree-updated', 'addFile', file);
        file.data = await parseRequestViaWorker(bruContent, { format: 'bru' });
        file.partial = false;
        file.loading = true;
        file.size = sizeInMB(fileStats?.size);
        hydrateRequestWithUuid(file.data, pathname);
        mainWindow.webContents.send('main:collection-tree-updated', 'addFile', file);
      }
    } catch (error) {
      if (hasBruExtension(pathname)) {
        const file = {
          meta: {
            collectionUid,
            pathname,
            name: path.basename(pathname)
          }
        };
        let bruContent = readFileSyncBounded(pathname);
        const metaJson = parseBruFileMeta(bruContent);
        file.data = metaJson;
        file.partial = true;
        file.loading = false;
        file.size = sizeInMB(fileStats?.size);
        hydrateRequestWithUuid(file.data, pathname);
        mainWindow.webContents.send('main:collection-tree-updated', 'addFile', file);
      }
      return Promise.reject(error);
    }
  });

  // todo: could be removed
  ipcMain.handle('renderer:load-request', async (event, { collectionUid, pathname }) => {
    let fileStats;
    try {
      fileStats = fs.statSync(pathname);
      if (hasRequestExtension(pathname)) {
        const file = {
          meta: {
            collectionUid,
            pathname,
            name: path.basename(pathname)
          }
        };
        let bruContent = readFileSyncBounded(pathname);
        const metaJson = parseBruFileMeta(bruContent);
        file.data = metaJson;
        file.loading = true;
        file.partial = true;
        file.size = sizeInMB(fileStats?.size);
        hydrateRequestWithUuid(file.data, pathname);
        mainWindow.webContents.send('main:collection-tree-updated', 'addFile', file);
        file.data = parseRequest(bruContent);
        file.partial = false;
        file.loading = true;
        file.size = sizeInMB(fileStats?.size);
        hydrateRequestWithUuid(file.data, pathname);
        mainWindow.webContents.send('main:collection-tree-updated', 'addFile', file);
      }
    } catch (error) {
      if (hasRequestExtension(pathname)) {
        const file = {
          meta: {
            collectionUid,
            pathname,
            name: path.basename(pathname)
          }
        };
        let bruContent = readFileSyncBounded(pathname);
        const metaJson = parseBruFileMeta(bruContent);
        file.data = metaJson;
        file.partial = true;
        file.loading = false;
        file.size = sizeInMB(fileStats?.size);
        hydrateRequestWithUuid(file.data, pathname);
        mainWindow.webContents.send('main:collection-tree-updated', 'addFile', file);
      }
      return Promise.reject(error);
    }
  });

  ipcMain.handle('renderer:load-large-request', async (event, { collectionUid, pathname }) => {
    let fileStats;
    if (!hasBruExtension(pathname)) {
      return;
    }

    const file = {
      meta: {
        collectionUid,
        pathname,
        name: path.basename(pathname)
      }
    };

    try {
      fileStats = fs.statSync(pathname);

      const bruContent = readFileSyncBounded(pathname);
      const metaJson = parseBruFileMeta(bruContent);

      file.data = metaJson;
      file.partial = false;
      file.loading = true;
      file.size = sizeInMB(fileStats?.size);
      hydrateRequestWithUuid(file.data, pathname);
      await mainWindow.webContents.send('main:collection-tree-updated', 'addFile', file);

      try {
        const parsedData = await parseLargeRequestWithRedaction(bruContent, 'bru');

        file.data = parsedData;
        file.loading = false;
        file.partial = false;
        file.size = sizeInMB(fileStats?.size);
        hydrateRequestWithUuid(file.data, pathname);
        await mainWindow.webContents.send('main:collection-tree-updated', 'addFile', file);
      } catch (parseError) {
        file.data = metaJson;
        file.partial = true;
        file.loading = false;
        file.size = sizeInMB(fileStats?.size);
        hydrateRequestWithUuid(file.data, pathname);
        await mainWindow.webContents.send('main:collection-tree-updated', 'addFile', file);
        throw parseError;
      }
    } catch (error) {
      return Promise.reject(error);
    }
  });

  ipcMain.handle('renderer:mount-collection', async (event, {
    collectionUid,
    collectionPathname,
    brunoConfig,
    workspacePathname,
    switchGeneration = collectionEventContexts.get(collectionUid)?.switchGeneration ?? null
  }) => {
    const normalizedSwitchGeneration = normalizeSwitchGeneration(switchGeneration);
    const session = getCollectionSession(collectionUid);
    if (!session || session.state !== 'mounted') {
      await recoverCollectionBeforeRead(mainWindow, collectionPathname);
    }
    const collectionRoot = await pinCollectionRoot(
      collectionPathname,
      collectionUid,
      ['authorized', 'mounted']
    );
    let workspaceCapability = null;
    if (workspacePathname) {
      const workspaceReference = normalizeWorkspaceReference({ workspacePath: workspacePathname }, { required: true });
      await assertWorkspaceReferenceAuthority(collectionUid, collectionPathname, workspaceReference);
      workspaceCapability = resolveCollectionWorkspaceCapability(collectionUid, {
        workspacePath: workspacePathname
      });
      selectCollectionWorkspace(collectionUid, workspaceCapability);
    }
    const workspaceUid = workspaceCapability?.workspaceUid || null;
    collectionEventContexts.set(collectionUid, Object.freeze({
      workspacePathname: workspacePathname || null,
      workspaceUid,
      switchGeneration: normalizedSwitchGeneration
    }));
    const mount = beginCollectionMount(collectionPathname, collectionUid, legacyWatcherBackendToken);
    if (mount.reload) {
      try {
        const existingTempDirectory = watcher.tempDirectoryMap?.[collectionPathname];
        if (!watcher.hasWatcher(collectionPathname) || !existingTempDirectory) {
          const error = new Error('Mounted collection resources are unavailable');
          error.cleanupFailed = true;
          throw error;
        }
        const mountedGeneration = completeCollectionMount(mount);
        collectionMountAuthorities.set(collectionUid, Object.freeze({ backend: 'v1', generation: mountedGeneration }));
        return existingTempDirectory;
      } catch (error) {
        failCollectionMount(mount, Boolean(error?.cleanupFailed));
        throw error;
      }
    }
    let tempDirectoryPath = null;
    let watcherMounted = false;
    try {
      await waitForCollectionOperations(mount);
      if (mount.backendSwitch) {
        const managerUnmounted = await require('./mount').unmount(collectionUid);
        if (!managerUnmounted) {
          const error = new Error('Previous collection mount backend resources are unavailable');
          error.cleanupFailed = true;
          throw error;
        }
      }
      tempDirectoryPath = createTransientDirectory('bruno-');
      const metadata = {
        collectionPath: collectionPathname
      };
      await writeNewFile(path.join(tempDirectoryPath, 'metadata.json'), JSON.stringify(metadata));
      const {
        size,
        filesCount,
        maxFileSize
      } = await getPinnedCollectionStats(collectionRoot);

      const shouldLoadCollectionAsync
        = (size > MAX_COLLECTION_SIZE_IN_MB)
          || (filesCount > MAX_COLLECTION_FILES_COUNT)
          || (maxFileSize > MAX_SINGLE_FILE_SIZE_IN_COLLECTION_IN_MB);

      watcherMounted = true;
      watcher.addWatcher(mainWindow, collectionPathname, collectionUid, brunoConfig, false, shouldLoadCollectionAsync, {
        workspacePathname: workspacePathname || null,
        workspaceUid
      });

      // Add watcher for transient directory
      await watcher.addTempDirectoryWatcher(mainWindow, tempDirectoryPath, collectionUid, collectionPathname);
      const mountedGeneration = completeCollectionMount(mount);
      collectionMountAuthorities.set(collectionUid, Object.freeze({ backend: 'v1', generation: mountedGeneration }));

      return tempDirectoryPath;
    } catch (error) {
      let cleanupFailed = Boolean(error?.cleanupFailed);
      if (watcherMounted) {
        try {
          await watcher.removeWatcher(collectionPathname, mainWindow, collectionUid);
        } catch (_) {
          cleanupFailed = true;
        }
      }
      if (tempDirectoryPath) {
        try {
          await removeTransientDirectory(tempDirectoryPath);
        } catch (_) {
          cleanupFailed = true;
        }
      }
      failCollectionMount(mount, cleanupFailed);
      throw error;
    }
  });

  ipcMain.handle('renderer:abort-collection-mount', async (event, {
    backend,
    collectionUid,
    collectionPathname,
    generation
  }) => {
    if (!['v1', 'v2'].includes(backend) || !Number.isSafeInteger(generation) || generation < 1) return;
    const session = getCollectionSession(collectionUid);
    if (!session || ['authorized', 'detached'].includes(session.state)) return;
    const v1Authority = collectionMountAuthorities.get(collectionUid);
    const expectedBackend = v1Authority?.generation === generation ? 'v1' : 'v2';
    if (backend !== expectedBackend) return;
    try {
      const completedTeardown = await teardownCollectionMount(collectionPathname, collectionUid, {
        retry: session.state === 'cleanup-failed',
        backendToken: backend === 'v1' ? legacyWatcherBackendToken : null,
        generation,
        mountBackend: backend
      });
      if (!completedTeardown) return;
      allowCollectionRemount(collectionPathname, collectionUid, completedTeardown);
    } catch (error) {
      const eventContext = collectionEventContexts.get(collectionUid);
      mainWindow.webContents.send('main:collection-watcher-recovery-failed', {
        collectionUid,
        collectionPathname,
        workspacePathname: eventContext?.workspacePathname || null,
        workspaceUid: eventContext?.workspaceUid || null,
        switchGeneration: eventContext?.switchGeneration ?? null
      });
      throw error;
    }
  });

  ipcMain.handle('renderer:mount-workspace-scratch', async (event, {
    workspaceUid,
    workspacePath,
    switchGeneration
  }) => {
    let tempDirectoryPath;
    let scratchCollectionUid;
    let scratchRegistered = false;
    let workspaceCapability = null;
    let mount = null;
    let watcherMounted = false;
    try {
      tempDirectoryPath = createTransientDirectory('bruno-scratch-');
      registerScratchCollectionPath(tempDirectoryPath);
      scratchRegistered = true;
      scratchCollectionUid = generateCollectionUid(tempDirectoryPath);
      authorizeCollectionSession(tempDirectoryPath, scratchCollectionUid);
      let workspaceReference = normalizeWorkspaceReference({ workspacePath, workspaceUid });
      if (workspaceReference) {
        workspaceReference = assertWorkspaceReferenceIdentity(workspaceReference);
        workspaceCapability = registerCollectionWorkspace(scratchCollectionUid, workspaceReference);
        selectCollectionWorkspace(scratchCollectionUid, workspaceCapability);
      }
      collectionEventContexts.set(scratchCollectionUid, Object.freeze({
        workspacePathname: workspaceCapability?.workspacePath || null,
        workspaceUid: workspaceCapability?.workspaceUid || workspaceUid || null,
        switchGeneration: normalizeSwitchGeneration(switchGeneration)
      }));

      const collectionRoot = {
        meta: {
          name: 'Scratch'
        }
      };

      const brunoConfig = {
        opencollection: '1.0.0',
        name: 'Scratch',
        type: 'collection',
        ignore: ['node_modules', '.git']
      };

      const content = stringifyCollection(collectionRoot, brunoConfig, { format: 'yml' });
      await writeNewFile(path.join(tempDirectoryPath, 'opencollection.yml'), content);

      const metadata = {
        workspaceUid,
        workspacePath,
        type: 'scratch'
      };
      await writeNewFile(path.join(tempDirectoryPath, 'metadata.json'), JSON.stringify(metadata));

      mount = beginCollectionMount(tempDirectoryPath, scratchCollectionUid, legacyWatcherBackendToken);
      await waitForCollectionOperations(mount);
      watcherMounted = true;
      watcher.addWatcher(mainWindow, tempDirectoryPath, scratchCollectionUid, brunoConfig, false, false, {
        workspacePathname: workspaceCapability?.workspacePath || null,
        workspaceUid: workspaceCapability?.workspaceUid || workspaceUid || null,
        switchGeneration: normalizeSwitchGeneration(switchGeneration)
      });
      const mountedGeneration = completeCollectionMount(mount);
      collectionMountAuthorities.set(scratchCollectionUid, Object.freeze({ backend: 'v1', generation: mountedGeneration }));

      return tempDirectoryPath;
    } catch (error) {
      const rollbackErrors = [];
      if (watcherMounted) {
        try {
          await watcher.removeWatcher(tempDirectoryPath, mainWindow, scratchCollectionUid);
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
      if (mount) {
        try {
          if (getCollectionSession(scratchCollectionUid)?.state === 'mounting') {
            failCollectionMount(mount, rollbackErrors.length > 0);
          }
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
      if (workspaceCapability && scratchCollectionUid) {
        try {
          unregisterCollectionWorkspace(scratchCollectionUid, workspaceCapability);
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
      if (tempDirectoryPath) {
        if (scratchRegistered) unregisterScratchCollectionPath(tempDirectoryPath);
        if (scratchCollectionUid) {
          try {
            unregisterCollectionSession(tempDirectoryPath, scratchCollectionUid);
            forgetCollectionPrivateContext(scratchCollectionUid);
          } catch (rollbackError) {
            rollbackErrors.push(rollbackError);
          }
        }
        try {
          await removeTransientDirectory(tempDirectoryPath);
        } catch (rollbackError) {
          rollbackErrors.push(rollbackError);
        }
      }
      if (rollbackErrors.length) {
        throw new AggregateError([error, ...rollbackErrors], 'Scratch collection mount failed and rollback was incomplete');
      }
      throw error;
    }
  });

  ipcMain.handle('renderer:add-collection-watcher', async (event, { collectionPath, collectionUid, brunoConfig }) => {
    if (!watcher || !mainWindow) {
      throw new Error('Watcher or mainWindow not available');
    }

    const session = getCollectionSession(collectionUid);
    if (!session || session.state !== 'mounted') {
      await recoverCollectionBeforeRead(mainWindow, collectionPath);
    }
    const collectionRoot = await pinCollectionRoot(
      collectionPath,
      collectionUid,
      ['authorized', 'mounted']
    );
    const mount = beginCollectionMount(collectionPath, collectionUid, legacyWatcherBackendToken);
    if (mount.reload) {
      try {
        if (!watcher.hasWatcher(collectionPath)) {
          const error = new Error('Mounted collection watcher is unavailable');
          error.cleanupFailed = true;
          throw error;
        }
        const mountedGeneration = completeCollectionMount(mount);
        collectionMountAuthorities.set(collectionUid, Object.freeze({ backend: 'v1', generation: mountedGeneration }));
        return { success: true };
      } catch (error) {
        failCollectionMount(mount, Boolean(error?.cleanupFailed));
        throw error;
      }
    }
    let watcherMounted = false;
    try {
      await waitForCollectionOperations(mount);
      if (mount.backendSwitch) {
        const managerUnmounted = await require('./mount').unmount(collectionUid);
        if (!managerUnmounted) {
          const error = new Error('Previous collection mount backend resources are unavailable');
          error.cleanupFailed = true;
          throw error;
        }
      }
      const { size, filesCount, maxFileSize } = await getPinnedCollectionStats(collectionRoot);

      const shouldLoadCollectionAsync
        = (size > MAX_COLLECTION_SIZE_IN_MB)
          || (filesCount > MAX_COLLECTION_FILES_COUNT)
          || (maxFileSize > MAX_SINGLE_FILE_SIZE_IN_COLLECTION_IN_MB);

      watcherMounted = true;
      watcher.addWatcher(
        mainWindow,
        collectionPath,
        collectionUid,
        brunoConfig,
        false,
        shouldLoadCollectionAsync,
        collectionEventContexts.get(collectionUid) || {}
      );
      const mountedGeneration = completeCollectionMount(mount);
      collectionMountAuthorities.set(collectionUid, Object.freeze({ backend: 'v1', generation: mountedGeneration }));

      return { success: true };
    } catch (error) {
      let cleanupFailed = Boolean(error?.cleanupFailed);
      if (watcherMounted) {
        try {
          await watcher.removeWatcher(collectionPath, mainWindow, collectionUid);
        } catch (_) {
          cleanupFailed = true;
        }
      }
      failCollectionMount(mount, cleanupFailed);
      console.error('Error adding collection watcher:', error);
      throw error;
    }
  });

  ipcMain.handle('renderer:show-in-folder', async (event, filePath) => {
    try {
      if (!filePath) {
        throw new Error('File path is required');
      }
      shell.showItemInFolder(filePath);
    } catch (error) {
      console.error('Error in show-in-folder: ', error);
      throw error;
    }
  });

  // Implement the Postman to Bruno conversion handler
  ipcMain.handle('renderer:convert-postman-to-bruno', async (event, postmanCollection, options = {}) => {
    try {
      // Convert Postman collection to Bruno format
      // Returns { collection, issues } where issues tracks items that were skipped or degraded
      const result = await postmanToBruno(postmanCollection, {
        useWorkers: true,
        // preserve scripts without any pm.* -> bru.* translation
        preserveScripts: !!options.preserveScripts
      });

      return result;
    } catch (error) {
      console.error('Error converting Postman to Bruno:', error);
      return Promise.reject(error);
    }
  });

  ipcMain.handle('renderer:install-postman-packages', async (_event, collectionPathname, packages) => {
    if (typeof collectionPathname !== 'string' || !collectionPathname) {
      throw new Error('collectionPathname is required');
    }
    if (!Array.isArray(packages) || packages.length === 0) {
      throw new Error('packages must be a non-empty array');
    }
    if (packages.length > MAX_INSTALL_PACKAGES) {
      throw new Error(`No more than ${MAX_INSTALL_PACKAGES} packages can be installed at once`);
    }
    validatePathIsInsideCollection(collectionPathname);

    const invalid = packages.filter((p) => !isValidNpmPackageName(p));
    if (invalid.length > 0) {
      throw new Error(`Invalid package name(s): ${invalid.join(', ')}`);
    }

    return withMountedCollectionOperation(
      collectionPathname,
      { collectionPathname },
      async (operation) => {
        await waitForShellEnv();
        await assertCollectionMutationCommit(operation);
        return runNpmInstall({ collectionPath: collectionPathname, packages });
      }
    );
  });

  ipcMain.handle('renderer:get-collection-json', async (_event, collectionPath, workspaceContext = null) => {
    if (typeof collectionPath !== 'string' || !path.isAbsolute(collectionPath)) {
      throw new Error('Collection path must be absolute');
    }
    const requestedPath = path.resolve(collectionPath);
    const collectionUid = generateCollectionUid(requestedPath);
    const verifiedPath = getVerifiedCollectionPath(collectionUid);
    if (!samePath(requestedPath, verifiedPath)) {
      throw new Error('Collection path does not match its registered session');
    }
    const { capability: workspaceCapability } = await resolveCollectionWorkspace(
      collectionUid,
      workspaceContext
    );
    const operationToken = acquireCollectionOperation(verifiedPath, collectionUid, ['authorized', 'mounted']);
    try {
      const root = await pinCollectionRoot(
        verifiedPath,
        collectionUid,
        ['authorized', 'mounted', 'mounting', 'unmounting']
      );
      let name = '';
      const variables = {};
      const bruJsons = [];
      const traversalState = { bytes: 0n, entries: 0 };

      const traverse = async (currentPath, depth = 0) => {
        if (depth > MAX_IMPORT_DEPTH) throw new Error('Collection exceeds the maximum nesting depth');
        const directory = samePath(currentPath, root.logicalPath)
          ? root
          : await pinExistingCollectionEntry(root, currentPath, 'directory');
        if (directory === root) await assertPinnedCollectionRoot(root, collectionUid, ['authorized', 'mounted', 'mounting', 'unmounting']);
        else await assertPinnedCollectionEntry(directory);

        const childDirectories = [];
        const files = [];
        await forEachDirectoryEntry(currentPath, async ({ name: entryName }) => {
          traversalState.entries += 1;
          if (traversalState.entries > MAX_COLLECTION_TREE_ENTRIES) {
            throw new Error(`Collection entry count exceeds ${MAX_COLLECTION_TREE_ENTRIES}`);
          }
          const filePath = path.join(currentPath, entryName);
          const entry = await pinExistingCollectionEntry(root, filePath);
          if (entry.identity.type === 'directory') {
            if (!['.git', 'node_modules'].includes(entryName)) childDirectories.push({ entry, filePath });
            return;
          }
          if (entry.identity.type !== 'file') {
            throw new Error(`Collection contains an unsupported filesystem entry: ${filePath}`);
          }
          const stats = await fs.promises.lstat(filePath, { bigint: true });
          if (!sameEntryIdentity(identityFromBigIntStats(stats), entry.identity)) {
            throw new Error(`Collection file changed while it was being listed: ${filePath}`);
          }
          traversalState.bytes += stats.size;
          if (traversalState.bytes > BigInt(MAX_COLLECTION_TREE_BYTES)) {
            throw new Error('Collection contents exceed the 1 GB limit');
          }
          files.push({ entry, filePath, name: entryName });
        });

        if (directory === root) await assertPinnedCollectionRoot(root, collectionUid, ['authorized', 'mounted', 'mounting', 'unmounting']);
        else await assertPinnedCollectionEntry(directory);
        for (const child of childDirectories) {
          await assertPinnedCollectionEntry(child.entry);
          await traverse(child.filePath, depth + 1);
        }

        const currentDirectoryRequests = [];
        for (const { entry, filePath, name: entryName } of files) {
          if (isBrunoConfigFile(filePath, verifiedPath)) {
            const content = await readPinnedFile(entry);
            try {
              name = JSON.parse(content)?.name || name;
            } catch (error) {
              console.error(error);
            }
          }

          if (isBruEnvironmentConfig(filePath, verifiedPath)) {
            const content = await readPinnedFile(entry);
            try {
              const data = await parseEnvironment(content, { format: 'bru' });
              variables.envVariables = {
                ...(variables.envVariables || {}),
                [path.basename(filePath)]: data.variables
              };
            } catch (error) {
              console.error(error);
            }
            continue;
          }

          if (isCollectionRootBruFile(filePath, verifiedPath)) {
            const content = await readPinnedFile(entry);
            try {
              await parseCollection(content, { format: 'bru' });
            } catch (error) {
              console.error(error);
            }
            continue;
          }
          if (path.extname(filePath) === '.bru' && entryName !== 'folder.bru') {
            currentDirectoryRequests.push(parseRequest(await readPinnedFile(entry), { format: 'bru' }));
          }
        }
        bruJsons.push(...currentDirectoryRequests);
      };

      await traverse(verifiedPath);
      reassertCollectionOperation(operationToken);
      resolveCollectionWorkspaceCapability(collectionUid, workspaceCapability);
      await assertPinnedCollectionRoot(root, collectionUid, ['authorized', 'mounted', 'mounting', 'unmounting']);
      return { name, files: bruJsons, ...variables };
    } finally {
      await releaseCollectionOperation(operationToken);
    }
  });

  ipcMain.handle('renderer:export-collection-zip', async (event, collectionPath, collectionName) => {
    let tempFilePath = null;
    try {
      if (typeof collectionPath !== 'string') throw new Error('Collection path is required');
      validatePathIsInsideCollection(collectionPath);

      const defaultFileName = `${sanitizeName(collectionName)}.zip`;
      const { filePath, canceled } = await dialog.showSaveDialog(mainWindow, {
        title: 'Export Collection as ZIP',
        defaultPath: defaultFileName,
        filters: [{ name: 'Zip Files', extensions: ['zip'] }]
      });

      if (canceled || !filePath) {
        return { success: false, canceled: true };
      }
      if (!path.isAbsolute(filePath)) throw new Error('ZIP export path must be absolute');

      const ignoredDirectories = ['node_modules', '.git'];
      tempFilePath = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${randomUUID()}.tmp`);
      const excludedOutputPaths = new Set([
        zipPathKey(path.normalize(path.resolve(filePath))),
        zipPathKey(path.normalize(path.resolve(tempFilePath)))
      ]);

      await withMountedCollectionOperation(collectionPath, { collectionPathname: collectionPath }, async (operation) => {
        const output = fs.createWriteStream(tempFilePath, { flags: 'wx', mode: 0o600 });
        const archive = archiver('zip', { zlib: { level: 9 } });
        let archivedBytes = 0;
        let archivedEntries = 0;
        let scannedEntries = 0;
        const archiveEntryKeys = new Set();
        const completion = new Promise((resolve, reject) => {
          output.on('close', resolve);
          output.on('error', reject);
          archive.on('error', reject);
        });
        archive.pipe(output);

        const appendPinnedFile = async (pinnedEntry, entryArchivePath) => {
          const handle = await fs.promises.open(
            pinnedEntry.logicalPath,
            fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0)
          );
          try {
            const initialStats = await handle.stat({ bigint: true });
            const openedIdentity = identityFromBigIntStats(initialStats);
            if (openedIdentity.type !== 'file' || !sameEntryIdentity(openedIdentity, pinnedEntry.identity)) {
              throw new Error(`ZIP export source changed before it was opened: ${pinnedEntry.logicalPath}`);
            }
            if (initialStats.size > BigInt(MAX_ZIP_ENTRY_BYTES)) {
              throw new Error(`ZIP export file exceeds the 100 MB limit: ${pinnedEntry.logicalPath}`);
            }
            archivedEntries += 1;
            archivedBytes += Number(initialStats.size);
            if (archivedEntries > MAX_ZIP_ENTRIES) {
              throw new Error(`ZIP export contains more than ${MAX_ZIP_ENTRIES} entries`);
            }
            if (archivedBytes > MAX_ZIP_UNCOMPRESSED_BYTES) {
              throw new Error('ZIP export expands beyond the 1 GB limit');
            }

            const stream = handle.createReadStream({ autoClose: false });
            await new Promise((resolve, reject) => {
              const listeners = {};
              const cleanup = () => {
                archive.off('entry', listeners.onEntry);
                archive.off('error', listeners.onError);
                stream.off('error', listeners.onError);
              };
              listeners.onError = (error) => {
                cleanup();
                reject(error);
              };
              listeners.onEntry = (entry) => {
                if (entry.name !== entryArchivePath) return;
                cleanup();
                resolve();
              };
              archive.on('entry', listeners.onEntry);
              archive.on('error', listeners.onError);
              stream.on('error', listeners.onError);
              archive.append(stream, { name: entryArchivePath });
            });

            const finalStats = await handle.stat({ bigint: true });
            if (!sameOpenFileSnapshot(initialStats, finalStats)) {
              throw new Error(`ZIP export source changed while it was streamed: ${pinnedEntry.logicalPath}`);
            }
            await assertPinnedCollectionEntry(pinnedEntry);
          } finally {
            await handle.close();
          }
        };

        const addDirectoryToArchive = async (dirPath, archivePath, depth = 0) => {
          if (depth > MAX_IMPORT_DEPTH) throw new Error('Collection exceeds the maximum nesting depth');
          const directory = samePath(dirPath, operation.root.logicalPath)
            ? operation.root
            : await pinExistingCollectionEntry(operation.root, dirPath, 'directory');
          if (directory === operation.root) {
            await assertPinnedCollectionRoot(
              operation.root,
              operation.collectionUid,
              ['mounted', 'mounting', 'unmounting']
            );
          } else await assertPinnedCollectionEntry(directory);

          await forEachDirectoryEntry(dirPath, async (entry) => {
            scannedEntries += 1;
            if (scannedEntries > MAX_COLLECTION_TREE_ENTRIES) {
              throw new Error(`Collection entry count exceeds ${MAX_COLLECTION_TREE_ENTRIES}`);
            }
            if (entry.isDirectory() && ignoredDirectories.includes(entry.name)) return;
            const fullPath = path.join(dirPath, entry.name);
            if (excludedOutputPaths.has(zipPathKey(path.normalize(path.resolve(fullPath))))) return;
            const pinnedEntry = await pinExistingCollectionEntry(operation.root, fullPath);
            const entryArchivePath = archivePath ? path.posix.join(archivePath, entry.name) : entry.name;
            if (entryArchivePath.includes('\\')
              || Buffer.byteLength(entryArchivePath, 'utf8') > MAX_ZIP_PATH_BYTES) {
              throw new Error(`Collection entry cannot be represented safely in a ZIP archive: ${entryArchivePath}`);
            }
            const entrySegments = entryArchivePath.split('/');
            for (const segment of entrySegments) validateZipPathSegment(segment, entryArchivePath);
            const entryKey = zipPathKey(entryArchivePath);
            if (archiveEntryKeys.has(entryKey)) {
              throw new Error(`Collection contains ZIP-colliding entries: ${entryArchivePath}`);
            }
            archiveEntryKeys.add(entryKey);

            if (pinnedEntry.identity.type === 'directory') {
              await addDirectoryToArchive(fullPath, entryArchivePath, depth + 1);
            } else if (pinnedEntry.identity.type === 'file') {
              await appendPinnedFile(pinnedEntry, entryArchivePath);
            } else {
              throw new Error(`Unsupported collection entry for ZIP export: ${fullPath}`);
            }
          });
          if (directory === operation.root) {
            await assertPinnedCollectionRoot(
              operation.root,
              operation.collectionUid,
              ['mounted', 'mounting', 'unmounting']
            );
          } else await assertPinnedCollectionEntry(directory);
        };

        try {
          await addDirectoryToArchive(collectionPath, '');
          await archive.finalize();
          await completion;
          await assertCollectionMutationCommit(operation);
        } catch (error) {
          archive.abort();
          output.destroy();
          if (!output.closed) {
            await new Promise((resolve) => output.once('close', resolve));
          }
          await completion.catch(() => {});
          throw error;
        }

        const tempHandle = await fs.promises.open(
          tempFilePath,
          fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0)
        );
        try {
          await tempHandle.sync();
        } finally {
          await tempHandle.close();
        }
        await assertCollectionMutationCommit(operation);
        await publishFileReplacingDestination(tempFilePath, filePath);
        tempFilePath = null;
      });

      return { success: true, filePath };
    } catch (error) {
      if (tempFilePath && pathEntryExists(tempFilePath)) {
        try {
          await unlinkFileWithRetry(tempFilePath);
        } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], `ZIP export failed and left temporary data at ${tempFilePath}`);
        }
      }
      throw error;
    }
  });

  ipcMain.handle('renderer:export-collection-postman', async (event, dirPath, fileName, content, overwrite = false) => {
    try {
      if (!dirPath || !fs.existsSync(dirPath)) {
        throw new Error('Export location does not exist');
      }

      // ensure the resolved path is inside the export directory
      const resolvedDir = path.resolve(dirPath);
      const filePath = path.resolve(resolvedDir, fileName);
      if (!filePath.startsWith(resolvedDir + path.sep) && filePath !== resolvedDir) {
        throw new Error('Invalid file name');
      }

      if (!overwrite && fs.existsSync(filePath)) {
        throw new Error(`path: ${filePath} already exists`);
      }

      await writeFile(filePath, content);

      return { success: true, filePath };
    } catch (error) {
      return Promise.reject(error);
    }
  });

  ipcMain.handle('renderer:is-bruno-collection-zip', async (event, request = {}) => {
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      throw new Error('ZIP import preflight does not accept renderer-supplied archive paths');
    }
    const switchGeneration = normalizeSwitchGeneration(request.switchGeneration);
    const archiveSelection = await dialog.showOpenDialog(mainWindow, {
      title: 'Select a Bruno Collection ZIP',
      properties: ['openFile'],
      filters: [{ name: 'Zip Files', extensions: ['zip'] }]
    });
    if (archiveSelection.canceled || archiveSelection.filePaths?.length === 0) {
      return { canceled: true, isBrunoZip: false };
    }
    if (archiveSelection.filePaths?.length !== 1 || !path.isAbsolute(archiveSelection.filePaths[0])) {
      throw new Error('ZIP import chooser must select exactly one absolute archive path');
    }

    const archivePath = path.normalize(path.resolve(archiveSelection.filePaths[0]));
    let inspection;
    try {
      inspection = await inspectCollectionZip(archivePath);
    } catch {
      return { canceled: false, isBrunoZip: false };
    }
    const isBrunoZip = inspection.names.some(
      (name) =>
        name === 'bruno.json'
        || name === 'opencollection.yml'
        || /^[^/]+\/bruno\.json$/.test(name)
        || /^[^/]+\/opencollection\.yml$/.test(name)
    );
    if (!isBrunoZip) return { canceled: false, isBrunoZip: false };

    const destinationSelection = await dialog.showOpenDialog(mainWindow, {
      title: 'Select a Collection Import Location',
      properties: ['openDirectory', 'createDirectory']
    });
    if (destinationSelection.canceled || destinationSelection.filePaths?.length === 0) {
      return { canceled: true, isBrunoZip: true };
    }
    if (destinationSelection.filePaths?.length !== 1
      || !path.isAbsolute(destinationSelection.filePaths[0])) {
      throw new Error('ZIP import chooser must select exactly one absolute destination parent');
    }

    const destinationRoot = await pinCollectionRoot(destinationSelection.filePaths[0]);
    const { workspaceCapability, workspaceReference } = resolveZipImportWorkspaceAuthority(request);
    await assertZipFileSnapshot(archivePath, inspection.snapshot);
    await assertPinnedCollectionRoot(destinationRoot);
    const importGrant = issueZipImportGrant({
      archivePath,
      archiveSnapshot: inspection.snapshot,
      destinationRoot,
      switchGeneration,
      workspaceCapability,
      workspaceReference
    });
    return {
      canceled: false,
      collectionLocation: destinationRoot.logicalPath,
      importGrant,
      isBrunoZip: true,
      zipFilePath: archivePath
    };
  });

  ipcMain.handle('renderer:import-collection-zip', async (
    event,
    archivePathOrRequest,
    destinationPath,
    options = {}
  ) => {
    let tempDir;
    let finalCollectionPath;
    let uid;
    let authorized = false;
    let publishedIdentity = null;
    let destinationStarted = false;
    try {
      const grant = await consumeZipImportGrant(
        parseZipImportInvocation(archivePathOrRequest, destinationPath, options)
      );
      const zipFilePath = grant.archivePath;
      const collectionLocationRoot = grant.destinationRoot;
      const sourceZipIdentity = grant.archiveSnapshot.identity;

      // Keep extraction under the app-owned transient base; publication handles a cross-volume move.
      tempDir = createTransientDirectory('.bruno-zip-import-');
      const tempRoot = await pinCollectionRoot(tempDir);
      const stagedZipPath = path.join(tempDir, 'archive.zip');
      const extractionDir = path.join(tempDir, 'content');
      const stagedZipTarget = await pinNewCollectionEntry(tempRoot, stagedZipPath);
      await assertPinnedCollectionRoot(tempRoot);
      await assertPinnedParent(stagedZipTarget);
      await copyVerifiedFile(
        zipFilePath,
        stagedZipTarget.realPath,
        sourceZipIdentity,
        MAX_ZIP_ARCHIVE_BYTES,
        grant.archiveSnapshot
      );
      await assertZipFileSnapshot(zipFilePath, grant.archiveSnapshot);
      await assertPinnedCollectionRoot(tempRoot);
      await assertPinnedParent(stagedZipTarget);
      await pinExistingCollectionEntry(tempRoot, stagedZipPath, 'file');
      const inspection = await inspectCollectionZip(stagedZipPath);
      const extractionTarget = await pinNewCollectionEntry(tempRoot, extractionDir);
      await assertPinnedCollectionRoot(tempRoot);
      await assertPinnedParent(extractionTarget);
      await fs.promises.mkdir(extractionTarget.realPath, { mode: 0o700 });
      const extractionRoot = await pinCollectionRoot(extractionDir);
      await materializeCollectionZip(stagedZipPath, extractionRoot, inspection);

      const extractedItems = await readDirectoryNamesBounded(
        extractionDir,
        MAX_ZIP_ENTRIES,
        `ZIP extraction contains more than ${MAX_ZIP_ENTRIES} entries`
      );
      let collectionDir = extractionDir;
      let collectionDirRoot = extractionRoot;

      if (extractedItems.length === 1) {
        const singleItem = path.join(extractionDir, extractedItems[0]);
        const singleItemEntry = await pinExistingCollectionEntry(extractionRoot, singleItem);
        if (singleItemEntry.identity.type === 'directory') {
          collectionDir = singleItem;
          collectionDirRoot = await pinCollectionRoot(singleItem);
        }
      }

      const brunoJsonPath = path.join(collectionDir, 'bruno.json');
      const openCollectionYmlPath = path.join(collectionDir, 'opencollection.yml');

      if (!pathEntryExists(brunoJsonPath) && !pathEntryExists(openCollectionYmlPath)) {
        throw new Error('Invalid collection: Neither bruno.json nor opencollection.yml found in the ZIP file');
      }

      let collectionName = 'Imported Collection';
      let brunoConfig = { name: collectionName, version: '1', type: 'collection', ignore: ['node_modules', '.git'] };
      let configRelativePath;
      let configDigest;
      if (pathEntryExists(openCollectionYmlPath)) {
        const configEntry = await pinExistingCollectionEntry(collectionDirRoot, openCollectionYmlPath, 'file');
        const configContent = await readPinnedFile(configEntry, MAX_TRANSIENT_REQUEST_BYTES);
        const parsed = await parseCollection(
          configContent,
          { format: 'yml' }
        );
        if (!parsed.brunoConfig || typeof parsed.brunoConfig !== 'object' || Array.isArray(parsed.brunoConfig)) {
          throw new Error('Invalid collection: opencollection.yml has no collection config');
        }
        brunoConfig = parsed.brunoConfig;
        configRelativePath = path.relative(collectionDir, openCollectionYmlPath);
        configDigest = createHash('sha256').update(configContent).digest('hex');
      } else if (pathEntryExists(brunoJsonPath)) {
        const configEntry = await pinExistingCollectionEntry(collectionDirRoot, brunoJsonPath, 'file');
        const configContent = await readPinnedFile(configEntry, MAX_TRANSIENT_REQUEST_BYTES);
        brunoConfig = JSON.parse(configContent);
        if (!brunoConfig || typeof brunoConfig !== 'object' || Array.isArray(brunoConfig)) {
          throw new Error('Invalid collection: bruno.json must contain an object');
        }
        configRelativePath = path.relative(collectionDir, brunoJsonPath);
        configDigest = createHash('sha256').update(configContent).digest('hex');
      }
      if (brunoConfig.type !== 'collection'
        || typeof brunoConfig.name !== 'string'
        || !brunoConfig.name.trim()) {
        throw new Error('Invalid collection: collection config must contain a name and type collection');
      }
      if (typeof brunoConfig.name === 'string' && brunoConfig.name.trim()) collectionName = brunoConfig.name;

      let sanitizedName = sanitizeName(collectionName);
      if (!sanitizedName) {
        sanitizedName = `untitled-${Date.now()}`;
      }
      if (!validateName(sanitizedName)) {
        throw new Error('Imported collection name is invalid');
      }
      finalCollectionPath = path.join(collectionLocationRoot.logicalPath, sanitizedName);
      let counter = 1;
      while (pathEntryExists(finalCollectionPath)) {
        if (counter > MAX_ZIP_ENTRIES) throw new Error('Unable to allocate a unique ZIP import destination');
        finalCollectionPath = path.join(collectionLocationRoot.logicalPath, `${sanitizedName} (${counter})`);
        counter++;
      }

      const destination = await pinNewCollectionEntry(collectionLocationRoot, finalCollectionPath);
      await assertPinnedCollectionRoot(collectionLocationRoot);
      await assertPinnedParent(destination);
      await assertPinnedCollectionRoot(collectionDirRoot);
      const publicationProof = await createRenameProof({
        identity: await readEntryIdentity(collectionDir, 'directory'),
        logicalPath: collectionDir,
        realPath: await fs.promises.realpath(collectionDir)
      });
      const publicationManifest = await collectTreeContentIdentity(collectionDir, {
        maxEntries: MAX_ZIP_ENTRIES + 2
      });
      await assertPinnedCollectionRoot(collectionDirRoot);
      const stagedConfigIdentity = await digestVerifiedFile(path.join(collectionDir, configRelativePath));
      if (stagedConfigIdentity.digest !== configDigest) {
        throw new Error('ZIP collection config changed after it was validated');
      }
      await assertPinnedCollectionRoot(collectionDirRoot);
      await assertPinnedCollectionRoot(collectionLocationRoot);
      await assertPinnedParent(destination);
      assertZipImportWorkspaceAuthority(grant);
      destinationStarted = true;
      await moveCollectionDirectory(collectionDir, destination.realPath);
      publishedIdentity = await readEntryIdentity(destination.realPath, 'directory');
      await assertRenameProof(destination.realPath, publicationProof);
      const publishedManifest = await collectTreeContentIdentity(destination.realPath, {
        maxEntries: MAX_ZIP_ENTRIES + 2
      });
      if (!isDeepStrictEqual(publicationManifest, publishedManifest)) {
        throw new Error('ZIP publication changed the verified collection contents');
      }
      const publishedConfigIdentity = await digestVerifiedFile(path.join(destination.realPath, configRelativePath));
      if (publishedConfigIdentity.digest !== configDigest) {
        throw new Error('ZIP collection config changed during publication');
      }
      await cleanupRenameProof(destination.realPath, publicationProof);
      await assertPinnedCollectionRoot(collectionLocationRoot);
      await assertPinnedParent(destination);
      await assertEntryIdentity(destination.realPath, publishedIdentity, 'directory');
      try {
        await removeTransientDirectory(tempDir);
      } catch (cleanupError) {
        console.warn(`ZIP import succeeded but could not remove staging data at ${tempDir}:`, cleanupError);
      }
      tempDir = null;

      uid = generateCollectionUid(finalCollectionPath);
      authorizeCollectionSession(finalCollectionPath, uid);
      authorized = true;
      const importedRoot = await pinCollectionRoot(finalCollectionPath, uid, ['authorized']);
      await recoverCollectionBeforeRead(mainWindow, finalCollectionPath);
      brunoConfig = await transformBrunoConfigAfterRead(brunoConfig, finalCollectionPath);
      const { size, filesCount } = await getPinnedCollectionStats(importedRoot);
      brunoConfig.size = size;
      brunoConfig.filesCount = filesCount;

      assertZipImportWorkspaceAuthority(grant);
      await assertPinnedCollectionRoot(collectionLocationRoot);
      emitCollectionOpened(finalCollectionPath, uid, brunoConfig, {
        switchGeneration: grant.switchGeneration
      });

      return finalCollectionPath;
    } catch (error) {
      const cleanupErrors = [];
      let preservePublishedCollection = false;
      if (authorized) {
        try {
          unregisterCollectionSession(finalCollectionPath, uid);
          forgetCollectionPrivateContext(uid);
        } catch (cleanupError) {
          preservePublishedCollection = true;
          cleanupErrors.push(cleanupError);
        }
      }
      if (destinationStarted && finalCollectionPath && pathEntryExists(finalCollectionPath)) {
        if (!publishedIdentity) {
          preservePublishedCollection = true;
          cleanupErrors.push(new Error('Incomplete ZIP import destination could not be safely identified for cleanup'));
        } else if (!preservePublishedCollection) {
          try {
            await assertEntryIdentity(finalCollectionPath, publishedIdentity, 'directory');
            await removeDirectoryWithRetry(finalCollectionPath, { recursive: true });
          } catch (cleanupError) {
            cleanupErrors.push(cleanupError);
          }
        }
      }
      if (tempDir && pathEntryExists(tempDir)) {
        try {
          await removeTransientDirectory(tempDir);
        } catch (cleanupError) {
          cleanupErrors.push(cleanupError);
        }
      }
      if (cleanupErrors.length) {
        const cleanupFailure = new AggregateError(
          [error, ...cleanupErrors],
          'Collection ZIP import failed and rollback was incomplete'
        );
        throw annotateMoveFailure(
          cleanupFailure,
          finalCollectionPath && pathEntryExists(finalCollectionPath) ? finalCollectionPath : null
        );
      }
      throw error;
    }
  });
};

const registerMainEventHandlers = (mainWindow) => {
  const triggerOpenCollection = () => {
    if (mainWindow) {
      mainWindow.webContents.send('main:open-collection');
    }
  };

  ipcMain.on('renderer:open-collection', triggerOpenCollection);
  ipcMain.on('menu:open-collection', triggerOpenCollection);

  ipcMain.on('main:open-docs', () => {
    const docsURL = 'https://docs.usebruno.com';
    shell.openExternal(docsURL);
  });

  ipcMain.on('main:collection-opened', (win, pathname, uid, brunoConfig, options = {}) => {
    if (win !== mainWindow) return;
    try {
      authorizeCollectionSession(pathname, uid);
      collectionEventContexts.set(uid, Object.freeze({
        workspacePathname: options.workspacePathname || null,
        workspaceUid: options.workspaceUid || null,
        switchGeneration: normalizeSwitchGeneration(options.switchGeneration)
      }));
      app.addRecentDocument(pathname);
    } catch (error) {
      console.error('Failed to register opened collection:', error);
      win?.webContents.send('main:display-error', { message: error.message });
    }
  });

  ipcMain.handle('renderer:scan-for-bruno-files', async (event, dir) => {
    try {
      const collectionPaths = await scanForBrunoFiles(dir);

      const scanResults = await Promise.all(
        collectionPaths.map(async (pathname) => {
          try {
            const brunoConfig = await getCollectionConfigFile(pathname);

            return {
              pathname,
              name: brunoConfig.name
            };
          } catch (error) {
            console.warn(`Skipping invalid Bruno collection at ${pathname}: ${error.message}`);
            return { pathname, skipped: true };
          }
        })
      );

      return {
        items: scanResults.filter((result) => !result.skipped),
        skippedItems: scanResults.filter((result) => result.skipped).map(({ pathname }) => pathname)
      };
    } catch (error) {
      throw new Error(error.message);
    }
  });

  // The app listen for this event and allows the user to save unsaved requests before closing the app
  ipcMain.on('main:start-quit-flow', () => {
    mainWindow.webContents.send('main:start-quit-flow');
  });

  ipcMain.handle('main:complete-quit-flow', () => {
    mainWindow.destroy();
  });

  ipcMain.handle('main:force-quit', () => {
    process.exit();
  });
};

const registerCollectionsIpc = (mainWindow, watcher, workspaceConfigCoordinator = null) => {
  registerRendererEventHandlers(mainWindow, watcher, workspaceConfigCoordinator);
  registerMainEventHandlers(mainWindow, watcher);
};

module.exports = registerCollectionsIpc;
