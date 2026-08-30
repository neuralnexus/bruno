const _ = require('lodash');
const fs = require('fs');
const fsExtra = require('fs-extra');
const path = require('path');
const crypto = require('crypto');
const { ipcMain, app } = require('electron');
const {
  parseRequest,
  stringifyRequestViaWorker,
  parseCollection,
  stringifyCollection,
  stringifyFolder
} = require('@usebruno/filestore');
const { openApiToBruno } = require('@usebruno/converters');
const { writeFile, sanitizeName, getCollectionFormat, posixifyPath } = require('../utils/filesystem');

const RESERVED_FOLDER_NAMES = ['node_modules', '.git', 'environments', 'mocks'];
const { getEnvVars } = require('../utils/collection');
const { resolveRequestProcessEnv } = require('./network/workspace-context');
const { getCollectionWorkspace, resolveCollectionWorkspaceCapability } = require('../store/process-env');
const {
  acquireCollectionOperation,
  assertCollectionSession,
  getVerifiedCollectionPath,
  reassertCollectionOperation,
  releaseCollectionOperation
} = require('../services/collection-session-registry');
const { getCertsAndProxyConfig } = require('./network/cert-utils');
const { makeAxiosInstance } = require('./network/axios-instance');
const jsyaml = require('js-yaml');
const {
  createAtomicFileTransaction,
  isStrictlyInside,
  readContainedFileSyncBounded
} = require('../services/atomic-file-transaction');

const MAX_OPENAPI_SPEC_BYTES = 25 * 1024 * 1024;
const MAX_OPENAPI_SPEC_DEPTH = 100;
const MAX_OPENAPI_SPEC_NODES = 250000;
const MAX_OPENAPI_METADATA_BYTES = 1024 * 1024;
const MAX_OPENAPI_COLLECTION_FILE_BYTES = 50 * 1024 * 1024;

const specLimitError = (message, code = 'SPEC_TOO_LARGE') => {
  const error = new Error(message);
  error.code = code;
  return error;
};

const assertSpecContentSize = (content) => {
  if (typeof content !== 'string') throw new Error('OpenAPI spec content must be a string');
  if (Buffer.byteLength(content, 'utf8') > MAX_OPENAPI_SPEC_BYTES) {
    throw specLimitError(`OpenAPI spec exceeds the ${MAX_OPENAPI_SPEC_BYTES / (1024 * 1024)} MB limit`);
  }
};

const assertSpecComplexity = (spec) => {
  let nodes = 0;
  const ancestors = new Set();

  const visit = (value, depth) => {
    nodes += 1;
    if (nodes > MAX_OPENAPI_SPEC_NODES) {
      throw specLimitError(`OpenAPI spec exceeds the ${MAX_OPENAPI_SPEC_NODES}-node complexity limit`, 'SPEC_TOO_COMPLEX');
    }
    if (depth > MAX_OPENAPI_SPEC_DEPTH) {
      throw specLimitError(`OpenAPI spec exceeds the maximum depth of ${MAX_OPENAPI_SPEC_DEPTH}`, 'SPEC_TOO_COMPLEX');
    }
    if (!value || typeof value !== 'object') return;
    if (ancestors.has(value)) {
      throw specLimitError('OpenAPI spec contains cyclic references', 'SPEC_TOO_COMPLEX');
    }

    ancestors.add(value);
    for (const key of Object.keys(value)) {
      nodes += 1;
      if (nodes > MAX_OPENAPI_SPEC_NODES) {
        throw specLimitError(`OpenAPI spec exceeds the ${MAX_OPENAPI_SPEC_NODES}-node complexity limit`, 'SPEC_TOO_COMPLEX');
      }
      visit(value[key], depth + 1);
    }
    ancestors.delete(value);
  };

  visit(spec, 0);
  return spec;
};

/**
 * Detect if a string content is YAML (not JSON).
 * Attempts JSON.parse first for a definitive check rather than relying on heuristics.
 */
const isYamlContent = (content) => {
  if (!content || typeof content !== 'string') return false;
  assertSpecContentSize(content);
  try {
    JSON.parse(content);
    return false; // Valid JSON — not YAML
  } catch {
    // Not JSON — verify it's actually parseable as YAML and produces an object
    let result;
    try {
      result = jsyaml.load(content);
    } catch {
      return false;
    }
    assertSpecComplexity(result);
    return result && typeof result === 'object';
  }
};

/**
 * Pretty-print JSON content for readable diffs. YAML content is returned as-is.
 */
const prettyPrintSpec = (content) => {
  if (!content) return '';
  try {
    const parsed = JSON.parse(content);
    return JSON.stringify(parsed, null, 2);
  } catch {
    return content;
  }
};

/**
 * Generate an MD5 hash of a parsed OpenAPI spec for quick change detection.
 */
const generateSpecHash = (spec) => {
  if (!spec) return null;
  assertSpecComplexity(spec);
  return crypto.createHash('md5').update(JSON.stringify(spec)).digest('hex');
};

/**
 * Validate that a target path is inside the collection directory.
 * Prevents path traversal attacks via ../../ in user-supplied paths.
 */
const isPathInsideCollection = (targetPath, collectionPath) => {
  const resolvedTarget = path.resolve(targetPath);
  const resolvedCollection = path.resolve(collectionPath);
  return resolvedTarget === resolvedCollection || isStrictlyInside(resolvedCollection, resolvedTarget);
};

/**
 * Validate that a URL uses http or https scheme only.
 */
const isValidHttpUrl = (urlString) => {
  try {
    const url = new URL(urlString);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
};

const isLocalFilePath = (str) => !isValidHttpUrl(str) && typeof str === 'string' && str.length > 0;

const resolveSourceUrl = (collectionPath, sourceUrl) => {
  if (!sourceUrl || isValidHttpUrl(sourceUrl)) return sourceUrl;
  return path.resolve(collectionPath, sourceUrl);
};

const authorizeOpenAPIScope = ({ collectionUid, collectionPath, workspaceContext }) => {
  if (workspaceContext === undefined || workspaceContext === null) {
    throw new Error('Workspace context is required for OpenAPI sync');
  }

  assertCollectionSession(collectionPath, collectionUid, ['mounted']);
  const verifiedCollectionPath = getVerifiedCollectionPath(collectionUid);
  const { workspaceCapability, processEnvVars } = resolveRequestProcessEnv(collectionUid, workspaceContext);
  if (getCollectionWorkspace(collectionUid) !== workspaceCapability) {
    throw new Error('OpenAPI sync workspace scope is no longer current');
  }

  return {
    collectionPath: verifiedCollectionPath,
    collectionUid,
    processEnvVars,
    workspaceCapability
  };
};

const assertOpenAPIScopeCurrent = (scope) => {
  try {
    if (scope.operationToken) {
      reassertCollectionOperation(scope.operationToken);
    } else {
      assertCollectionSession(scope.collectionPath, scope.collectionUid, ['mounted']);
    }
    resolveCollectionWorkspaceCapability(scope.collectionUid, scope.workspaceCapability);
    if (getCollectionWorkspace(scope.collectionUid) !== scope.workspaceCapability) {
      throw new Error('OpenAPI sync workspace scope is no longer current');
    }
  } catch (error) {
    error.openapiSyncScopeInvalid = true;
    throw error;
  }
};

const isOpenAPICriticalError = (error) => Boolean(error?.openapiSyncScopeInvalid)
  || ['SPEC_TOO_LARGE', 'SPEC_TOO_COMPLEX', 'UNSAFE_FILE_PATH', 'UNAUTHORIZED_LOCAL_SPEC'].includes(error?.code);

const withAuthorizedOpenAPIRead = async (args, callback) => {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('OpenAPI sync arguments are required');
  }
  const scope = authorizeOpenAPIScope(args);
  scope.assertCurrent = () => assertOpenAPIScopeCurrent(scope);
  const result = await callback(scope);
  scope.assertCurrent();
  return result;
};

const withAuthorizedOpenAPIMutation = async (args, callback) => {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('OpenAPI sync arguments are required');
  }
  const authorization = authorizeOpenAPIScope(args);
  const operationToken = acquireCollectionOperation(
    authorization.collectionPath,
    authorization.collectionUid,
    ['mounted']
  );
  const scope = {
    ...authorization,
    operationToken
  };
  scope.assertCurrent = () => assertOpenAPIScopeCurrent(scope);
  scope.transaction = createOpenAPIFileTransaction(scope.collectionPath, scope.assertCurrent);

  try {
    scope.assertCurrent();
    const result = await callback(scope);
    scope.assertCurrent();
    scope.transaction.commit();
    return result;
  } catch (error) {
    scope.transaction.abort();
    throw error;
  } finally {
    await releaseCollectionOperation(operationToken);
  }
};

const writeFileForOpenAPIScope = async (scope, pathname, content) => {
  if (scope?.transaction) {
    scope.transaction.stageWrite(pathname, content);
  } else {
    await writeFile(pathname, content);
  }
};

const unlinkForOpenAPIScope = (scope, pathname) => {
  if (scope?.transaction) {
    scope.transaction.stageDelete(pathname);
  } else {
    fs.unlinkSync(pathname);
  }
};

/**
 * Get the directory where OpenAPI spec files are stored in AppData.
 */
const getSpecsDir = () => path.join(app.getPath('userData'), 'specs');

const createOpenAPIFileTransaction = (collectionPath, assertCurrent = () => {}) => createAtomicFileTransaction({
  assertCurrent,
  roots: [
    { path: collectionPath, stagingParent: collectionPath },
    {
      path: getSpecsDir(),
      stagingParent: app.getPath('userData'),
      allowCreate: true,
      directoryMode: 0o700
    }
  ]
});

/**
 * Load the spec metadata file from AppData.
 * Returns an object mapping collectionPath → array of { filename, sourceUrl } entries.
 */
const loadSpecMetadata = () => {
  const metadataPath = path.join(getSpecsDir(), 'metadata.json');
  try {
    if (fs.existsSync(metadataPath)) {
      return JSON.parse(readContainedFileSyncBounded(
        getSpecsDir(),
        metadataPath,
        MAX_OPENAPI_METADATA_BYTES
      ));
    }
  } catch (error) {
    if (error.code === 'UNSAFE_FILE_PATH' || error.code === 'SPEC_TOO_LARGE') throw error;
    // ignore parse errors, return empty
  }
  return {};
};

/**
 * Save the spec metadata file to AppData.
 */
const saveSpecMetadata = (metadata, scope = null) => {
  const specsDir = getSpecsDir();
  const metadataPath = path.join(specsDir, 'metadata.json');
  const serialized = JSON.stringify(metadata, null, 2);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_OPENAPI_METADATA_BYTES) {
    throw new Error('OpenAPI spec metadata exceeds the 1 MB limit');
  }
  if (scope?.transaction) {
    scope.transaction.stageWrite(metadataPath, serialized);
    return;
  }
  fsExtra.ensureDirSync(specsDir);
  const tmpPath = metadataPath + '.tmp';
  fs.writeFileSync(tmpPath, serialized, 'utf8');
  fs.renameSync(tmpPath, metadataPath);
};

/**
 * Get all spec entries for a collection.
 */
const getSpecEntriesForCollection = (collectionPath) => {
  return loadSpecMetadata()[collectionPath] || [];
};

/**
 * Get the spec entry for a specific sourceUrl within a collection.
 */
const getSpecEntryForUrl = (collectionPath) => {
  return getSpecEntriesForCollection(collectionPath)[0] || null;
};

/**
 * Parse a spec string (JSON or YAML) into an object.
 */
const parseSpec = (content) => {
  assertSpecContentSize(content);
  let spec;
  try {
    spec = JSON.parse(content);
  } catch {
    spec = jsyaml.load(content);
  }
  return assertSpecComplexity(spec);
};

const getStoredSpecPath = (entry) => {
  const filename = entry?.filename;
  if (typeof filename !== 'string'
    || filename.length === 0
    || path.basename(filename) !== filename
    || !/^[a-zA-Z0-9._-]+$/.test(filename)) {
    const error = new Error('Stored OpenAPI spec metadata contains an unsafe filename');
    error.code = 'UNSAFE_FILE_PATH';
    throw error;
  }
  return path.join(getSpecsDir(), filename);
};

const readStoredSpecContent = (entry) => readContainedFileSyncBounded(
  getSpecsDir(),
  getStoredSpecPath(entry),
  MAX_OPENAPI_SPEC_BYTES
);

const resolveAuthorizedLocalSpecPath = (collectionPath, sourceUrl) => {
  const resolvedPath = path.resolve(collectionPath, sourceUrl);
  if (!isStrictlyInside(collectionPath, resolvedPath)) {
    const error = new Error('Local OpenAPI specs must be stored inside the authorized collection');
    error.code = 'UNAUTHORIZED_LOCAL_SPEC';
    throw error;
  }
  return resolvedPath;
};

const readLocalSpecContent = (collectionPath, sourceUrl) => {
  const resolvedPath = resolveAuthorizedLocalSpecPath(collectionPath, sourceUrl);
  if (!fs.existsSync(resolvedPath)) {
    return { error: `Spec file not found at: ${sourceUrl}`, errorCode: 'SOURCE_FILE_NOT_FOUND' };
  }
  return {
    content: readContainedFileSyncBounded(
      collectionPath,
      resolvedPath,
      MAX_OPENAPI_SPEC_BYTES
    )
  };
};

const readRemoteSpecContent = async (response) => {
  const rawLength = typeof response.headers?.get === 'function'
    ? response.headers.get('content-length')
    : response.headers?.['content-length'];
  if (rawLength !== undefined && rawLength !== null && rawLength !== '') {
    const declaredLength = Number(rawLength);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_OPENAPI_SPEC_BYTES) {
      response.data?.destroy?.();
      throw specLimitError(`OpenAPI spec exceeds the ${MAX_OPENAPI_SPEC_BYTES / (1024 * 1024)} MB limit`);
    }
  }

  if (typeof response.data === 'string' || Buffer.isBuffer(response.data)) {
    const content = Buffer.isBuffer(response.data) ? response.data.toString('utf8') : response.data;
    assertSpecContentSize(content);
    return content;
  }
  if (!response.data || typeof response.data[Symbol.asyncIterator] !== 'function') {
    throw new Error('OpenAPI source returned an unsupported response body');
  }

  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of response.data) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buffer.length;
    if (totalBytes > MAX_OPENAPI_SPEC_BYTES) {
      response.data.destroy?.();
      throw specLimitError(`OpenAPI spec exceeds the ${MAX_OPENAPI_SPEC_BYTES / (1024 * 1024)} MB limit`);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, totalBytes).toString('utf8');
};

/**
 * Validate that a parsed spec object is a valid OpenAPI 3.x document.
 * Swagger 2.0 is not supported — the converter only handles OpenAPI 3.x.
 */
const isValidOpenApiSpec = (spec) => {
  if (!spec || typeof spec !== 'object') return false;
  if (spec.swagger) return false;
  if (spec.openapi && typeof spec.openapi === 'string' && spec.openapi.startsWith('3.')) {
    return spec.paths && typeof spec.paths === 'object';
  }
  return false;
};

/**
 * Fetch OpenAPI spec content from a remote URL or local file path.
 * Handles proxy/cert resolution for remote URLs.
 * Returns { content, spec } on success, or { error, errorCode? } on failure.
 */
const fetchSpecFromSource = async ({ collectionUid, collectionPath, sourceUrl, environmentContext = {}, processEnvVars }) => {
  const { activeEnvironmentUid, environments = [], runtimeVariables = {}, globalEnvironmentVariables = {} } = environmentContext;

  if (!isValidHttpUrl(sourceUrl) && !isLocalFilePath(sourceUrl)) {
    return { error: 'Invalid source: only http/https URLs and local file paths are allowed' };
  }

  let content;

  if (isLocalFilePath(sourceUrl)) {
    const localResult = readLocalSpecContent(collectionPath, sourceUrl);
    if (localResult.error) return localResult;
    content = localResult.content;
  } else {
    const cacheBustUrl = sourceUrl.includes('?')
      ? `${sourceUrl}&_=${Date.now()}`
      : `${sourceUrl}?_=${Date.now()}`;

    const environment = _.find(environments, (e) => e.uid === activeEnvironmentUid);
    const envVars = getEnvVars(environment);
    const { proxyMode, proxyConfig, httpsAgentRequestFields, interpolationOptions } = await getCertsAndProxyConfig({
      collectionUid,
      collection: { promptVariables: {} },
      request: {},
      envVars,
      runtimeVariables,
      processEnvVars,
      collectionPath,
      globalEnvironmentVariables
    });
    const axiosInstance = makeAxiosInstance({ proxyMode, proxyConfig, httpsAgentRequestFields, interpolationOptions });

    try {
      const response = await axiosInstance.get(cacheBustUrl, {
        headers: {
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          'Pragma': 'no-cache'
        },
        timeout: 30000,
        responseType: 'stream',
        maxContentLength: MAX_OPENAPI_SPEC_BYTES,
        maxBodyLength: MAX_OPENAPI_SPEC_BYTES,
        transformResponse: [(data) => data]
      });
      content = await readRemoteSpecContent(response);
    } catch (fetchErr) {
      if (fetchErr.code === 'SPEC_TOO_LARGE') {
        return { error: fetchErr.message, errorCode: fetchErr.code };
      }
      if (fetchErr.response) {
        return { error: `Failed to fetch spec: ${fetchErr.response.status} ${fetchErr.response.statusText}` };
      }
      const reason = fetchErr.code || fetchErr.cause?.code || fetchErr.name || 'unknown';
      return { error: `Could not reach ${sourceUrl} (${reason})` };
    }
  }

  const spec = parseSpec(content);
  return { content, spec };
};

/**
 * Normalize a Bruno request URL down to a comparable path.
 * Strips template variables ({{baseUrl}}), protocol/host, query params,
 * converts {param} to :param, collapses slashes, removes trailing slash.
 */
const normalizeUrlPath = (urlStr) => {
  if (!urlStr) return '';
  return urlStr
    .replace(/\{\{[^}]+\}\}/g, '')
    .replace(/^https?:\/\/[^/]+/, '')
    .replace(/\?.*$/, '')
    .replace(/{([^}]+)}/g, ':$1')
    .replace(/\/+/g, '/')
    .replace(/\/$/, '');
};

/**
 * Load bruno config from disk. Returns { format, brunoConfig, collectionRoot }.
 * collectionRoot is only set for yml format collections.
 */
const loadBrunoConfig = (collectionPath) => {
  const format = getCollectionFormat(collectionPath);
  let brunoConfig;
  let collectionRoot;

  if (format === 'yml') {
    const configFilePath = path.join(collectionPath, 'opencollection.yml');
    if (!fs.existsSync(configFilePath)) {
      throw new Error('opencollection.yml not found');
    }
    const content = readContainedFileSyncBounded(
      collectionPath,
      configFilePath,
      MAX_OPENAPI_COLLECTION_FILE_BYTES
    );
    const parsed = parseCollection(content, { format });
    brunoConfig = parsed.brunoConfig;
    collectionRoot = parsed.collectionRoot;
  } else {
    const brunoJsonPath = path.join(collectionPath, 'bruno.json');
    if (!fs.existsSync(brunoJsonPath)) {
      throw new Error('bruno.json not found');
    }
    brunoConfig = JSON.parse(readContainedFileSyncBounded(
      collectionPath,
      brunoJsonPath,
      MAX_OPENAPI_COLLECTION_FILE_BYTES
    ));
  }

  // Resolve relative openapi sourceUrls to absolute so all callers get consistent paths
  if (Array.isArray(brunoConfig?.openapi)) {
    brunoConfig.openapi = brunoConfig.openapi.map((entry) => ({
      ...entry,
      sourceUrl: resolveSourceUrl(collectionPath, entry.sourceUrl)
    }));
  }

  return { format, brunoConfig, collectionRoot };
};

/**
 * Save bruno config to disk (bruno.json or opencollection.yml).
 */
const saveBrunoConfig = async (collectionPath, format, brunoConfig, collectionRoot, scope = null) => {
  // Convert absolute openapi sourceUrls back to collection-relative for git-shareability
  const configToSave = { ...brunoConfig };
  if (Array.isArray(configToSave?.openapi)) {
    configToSave.openapi = configToSave.openapi.map((entry) => ({
      ...entry,
      sourceUrl: (entry.sourceUrl && !isValidHttpUrl(entry.sourceUrl))
        ? posixifyPath(path.relative(collectionPath, entry.sourceUrl))
        : entry.sourceUrl
    }));
  }

  if (format === 'yml') {
    const content = await stringifyCollection(collectionRoot, configToSave, { format });
    await writeFileForOpenAPIScope(scope, path.join(collectionPath, 'opencollection.yml'), content);
  } else {
    const brunoJsonPath = path.join(collectionPath, 'bruno.json');
    await writeFileForOpenAPIScope(scope, brunoJsonPath, JSON.stringify(configToSave, null, 2));
  }
};

/**
 * Find a spec item in a Bruno collection tree by HTTP method and path.
 * Returns { item, folderName } or null.
 */
const findItemInCollection = (items, method, targetPath, currentFolderName = null) => {
  const normalizedTarget = normalizeUrlPath(targetPath);
  for (const item of items) {
    if (item.type === 'folder' && item.items) {
      const found = findItemInCollection(item.items, method, targetPath, item.name);
      if (found) return found;
    }
    if (item.request?.method?.toLowerCase() === method.toLowerCase()) {
      if (normalizeUrlPath(item.request.url) === normalizedTarget) {
        return { item, folderName: currentFolderName };
      }
    }
  }
  return null;
};

/**
 * Find an existing request file on disk by HTTP method and normalized path.
 * Scans .bru/.yml files in the collection directory recursively.
 * Returns { filePath, request, content, fileFormat } or null.
 */
const findRequestFileOnDisk = (dirPath, method, urlPath, collectionPath = dirPath) => {
  if (!fs.existsSync(dirPath)) return null;
  const files = fs.readdirSync(dirPath);
  for (const file of files) {
    const filePath = path.join(dirPath, file);
    const stats = fs.lstatSync(filePath);
    if (stats.isSymbolicLink()) continue;
    if (stats.isDirectory() && !RESERVED_FOLDER_NAMES.includes(file)) {
      const found = findRequestFileOnDisk(filePath, method, urlPath, collectionPath);
      if (found) return found;
    } else if (file.endsWith('.bru') || file.endsWith('.yml') || file.endsWith('.yaml')) {
      if (file.startsWith('folder.') || file.startsWith('collection.')) continue;
      try {
        const content = readContainedFileSyncBounded(
          collectionPath,
          filePath,
          MAX_OPENAPI_COLLECTION_FILE_BYTES
        );
        const fileFormat = file.endsWith('.yml') || file.endsWith('.yaml') ? 'yml' : 'bru';
        const request = parseRequest(content, { format: fileFormat });
        if (request?.request) {
          const reqMethod = request.request.method?.toUpperCase();
          const reqPath = normalizeUrlPath(request.request.url);
          if (reqMethod === method && reqPath === urlPath) {
            return { filePath, request, content, fileFormat };
          }
        }
      } catch (err) {
        if (isOpenAPICriticalError(err)) throw err;
        // Skip files that can't be parsed
      }
    }
  }
  return null;
};

/**
 * Save an OpenAPI spec file to AppData specs directory.
 * - Detects format (JSON/YAML) from the content and uses the correct file extension.
 * - Reuses an existing UUID filename if one exists for this sourceUrl, otherwise creates a new one.
 * - Updates metadata.json with the filename → sourceUrl mapping.
 *
 * @param {Object} params
 * @param {string} params.collectionPath - Path to the collection directory.
 * @param {string} params.content - The spec content string to save (JSON or YAML).
 * @param {string} params.sourceUrl - The source URL identifying which spec entry to update.
 */
const saveOpenApiSpecFile = async ({ collectionPath, content, sourceUrl, scope = null }) => {
  const specsDir = getSpecsDir();
  parseSpec(content);
  if (!scope?.transaction) fsExtra.ensureDirSync(specsDir);

  const resolvedUrl = resolveSourceUrl(collectionPath, sourceUrl);
  const meta = loadSpecMetadata();
  const existingEntry = (meta[collectionPath] || [])[0];

  let filename;
  if (existingEntry) {
    // Reuse existing UUID filename
    filename = existingEntry.filename;
  } else {
    // Generate a new UUID filename based on content type
    const ext = isYamlContent(content) ? 'yaml' : 'json';
    filename = `${crypto.randomUUID()}.${ext}`;
  }

  // Always replace with a single entry (one spec per collection for now)
  meta[collectionPath] = [{ filename, sourceUrl: resolvedUrl }];
  saveSpecMetadata(meta, scope);

  await writeFileForOpenAPIScope(scope, path.join(specsDir, filename), content);
};

/**
 * Save an OpenAPI spec file and update sync metadata (lastSyncDate, specHash) in brunoConfig.
 * Shared by both the IPC handler (connect flow) and the import flow.
 */
const saveSpecAndUpdateMetadata = async ({ collectionPath, specContent, scope = null }) => {
  if (!scope) {
    const transaction = createOpenAPIFileTransaction(collectionPath);
    const transactionScope = { assertCurrent: () => {}, transaction };
    try {
      const result = await saveSpecAndUpdateMetadata({
        collectionPath,
        specContent,
        scope: transactionScope
      });
      transaction.commit();
      return result;
    } catch (error) {
      transaction.abort();
      throw error;
    }
  }

  const { format, brunoConfig, collectionRoot } = loadBrunoConfig(collectionPath);
  const sourceUrl = brunoConfig?.openapi?.[0]?.sourceUrl;

  await saveOpenApiSpecFile({ collectionPath, content: specContent, sourceUrl, scope });

  const parsedSpec = parseSpec(specContent);
  const specHash = generateSpecHash(parsedSpec);
  const lastSyncDate = new Date().toISOString();
  if (brunoConfig.openapi?.[0]) {
    brunoConfig.openapi[0] = { ...brunoConfig.openapi[0], lastSyncDate, specHash };
  };

  await saveBrunoConfig(collectionPath, format, brunoConfig, collectionRoot, scope);
};

/**
 * Clean up stored spec files and metadata for a collection (called when a collection is removed).
 */
const cleanupSpecFilesForCollection = (collectionPath) => {
  const meta = loadSpecMetadata();
  const entries = meta[collectionPath] || [];
  if (entries.length === 0) return;
  const transaction = createOpenAPIFileTransaction(collectionPath);
  const scope = { assertCurrent: () => {}, transaction };
  for (const entry of entries) {
    const specPath = getStoredSpecPath(entry);
    if (fs.existsSync(specPath)) unlinkForOpenAPIScope(scope, specPath);
  }
  delete meta[collectionPath];
  saveSpecMetadata(meta, scope);
  try {
    transaction.commit();
  } catch (error) {
    transaction.abort();
    throw error;
  }
};

/**
 * Replace {{var}} tokens in a JSON string with placeholder strings so the
 * result can be passed to JSON.parse without syntax errors.
 *
 * A token is emitted with a position-tagged sentinel so unmasking is
 * unambiguous and never disturbs surrounding JSON syntax:
 *   - inside a string value -> bare   `<prefix>_S_<idx>` (stays in the string)
 *   - as a bare JSON value   -> quoted `"<prefix>_V_<idx>"` (valid JSON value)
 * The S/V tag lets unmask strip exactly the quotes it added for V tokens while
 * leaving the surrounding string delimiters of S tokens intact. The sentinel is
 * wrapped in a Unicode private-use delimiter (U+E000) that cannot realistically
 * appear in a request body, so it never collides with real text and survives
 * JSON.parse/stringify unescaped. Sentinels are transient — they only exist
 * between mask and unmask, never on disk.
 *
 * Returns { masked, vars } where vars is the ordered list of original tokens.
 */
// U+E000 (private use area) delimiter — effectively un-typeable in a real body.
const SENTINEL = String.fromCharCode(0xe000);
const maskJsonInterpolations = (str, prefix = 'BRUNO_VAR') => {
  const vars = [];
  let out = '';
  let inString = false;
  let i = 0;
  while (i < str.length) {
    const ch = str[i];
    if (ch === '"') {
      // Count preceding backslashes: an even count means this quote is not
      // escaped (handles string values ending in a literal backslash, e.g. "C:\\").
      let backslashes = 0;
      let j = i - 1;
      while (j >= 0 && str[j] === '\\') {
        backslashes++; j--;
      }
      if (backslashes % 2 === 0) inString = !inString;
      out += ch;
      i++;
      continue;
    }
    if (ch === '{' && str[i + 1] === '{') {
      const end = str.indexOf('}}', i + 2);
      if (end !== -1) {
        const token = str.slice(i, end + 2);
        const idx = vars.length;
        vars.push(token);
        out += inString
          ? `${SENTINEL}${prefix}_S_${idx}${SENTINEL}`
          : `"${SENTINEL}${prefix}_V_${idx}${SENTINEL}"`;
        i = end + 2;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return { masked: out, vars };
};

/**
 * Replace placeholders injected by maskJsonInterpolations back with the
 * original {{var}} tokens.
 *
 * Value-position (V) sentinels are matched WITH the quotes mask added and
 * restored to a bare {{var}}. In-string (S) sentinels are matched bare so the
 * string's own delimiters are left untouched. The S/V tag prevents the unmask
 * from ever consuming a real JSON string quote.
 */
const unmaskJsonInterpolations = (str, vars, prefix = 'BRUNO_VAR') => {
  const restore = (n, m) => (vars[Number(n)] !== undefined ? vars[Number(n)] : m);
  return str
    .replace(new RegExp(`"${SENTINEL}${prefix}_V_(\\d+)${SENTINEL}"`, 'g'), (m, n) => restore(n, m))
    .replace(new RegExp(`${SENTINEL}${prefix}_S_(\\d+)${SENTINEL}`, 'g'), (m, n) => restore(n, m));
};

// ---------------------------------------------------------------------------
// JSON value merge helpers
// ---------------------------------------------------------------------------

/** Returns true if v is a plain (non-null, non-array) object. */
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Recursively merge a user JSON value with a spec JSON value.
 *
 * Rules (when preserveValues=true):
 *   - Object: walk spec keys; keep user value when present, use spec default otherwise.
 *             Keys present in user but absent in spec are dropped.
 *   - Array:  if user array is empty, return spec template.
 *             Otherwise re-shape each user element against the first spec element as template.
 *   - Scalar: keep user value unless it is undefined.
 *
 * When preserveValues=false the spec value is returned as-is.
 */
const mergeJsonValues = (userVal, specVal, preserveValues = true) => {
  if (!preserveValues) return specVal;
  if (isPlainObject(specVal) && isPlainObject(userVal)) {
    const out = {};
    for (const key of Object.keys(specVal)) {
      out[key] = key in userVal
        ? mergeJsonValues(userVal[key], specVal[key], preserveValues)
        : specVal[key];
    }
    return out;
  }
  if (Array.isArray(specVal) && Array.isArray(userVal)) {
    if (userVal.length === 0) return specVal;
    const template = specVal.length > 0 ? specVal[0] : undefined;
    if (template === undefined) return userVal;
    return userVal.map((el) => mergeJsonValues(el, template, preserveValues));
  }
  return userVal === undefined ? specVal : userVal;
};

/**
 * Merge a user request body (mode=json) with a spec request body.
 *
 * Uses disjoint mask prefixes (BRU_U / BRU_S) so user and spec {{var}}
 * tokens never collide.  Falls back to the verbatim user body when the user
 * JSON is unparseable (e.g. contains a work-in-progress template).
 */
const mergeJsonBody = (userBody, specBody, preserveValues = true) => {
  if (!preserveValues) return specBody;
  if (!userBody?.json || !specBody?.json) return specBody;
  try {
    const u = maskJsonInterpolations(userBody.json, 'BRU_U');
    const s = maskJsonInterpolations(specBody.json, 'BRU_S');
    const merged = mergeJsonValues(JSON.parse(u.masked), JSON.parse(s.masked), preserveValues);
    let json = JSON.stringify(merged, null, 2);
    json = unmaskJsonInterpolations(json, u.vars, 'BRU_U');
    json = unmaskJsonInterpolations(json, s.vars, 'BRU_S');
    return { ...specBody, mode: 'json', json };
  } catch (e) {
    console.warn('[openapi-sync] mergeJsonBody fallback to verbatim user body:', e.message);
    return { ...userBody };
  }
};

/**
 * Merge a spec-defined list of {name,value,enabled,...} entries with the user's
 * entries. Spec defines membership (add new, drop removed). For matched names
 * the user's `value` and `enabled` win. Duplicate names pair positionally.
 */
const mergeFieldListPreserving = (specItems, existingItems, preserveValues = true) => {
  const spec = specItems || [];
  if (!preserveValues) return spec;
  const existing = existingItems || [];
  const cursorByName = {};
  return spec.map((specEntry) => {
    const matches = existing.filter((e) => e.name === specEntry.name);
    const cursor = cursorByName[specEntry.name] || 0;
    const picked = matches[cursor];
    if (!picked) return specEntry;
    cursorByName[specEntry.name] = cursor + 1;
    return { ...specEntry, value: picked.value, enabled: picked.enabled ?? specEntry.enabled };
  });
};

/**
 * Merge auth field-by-field for the active mode, mirroring the JSON-body merge:
 *   - same mode -> additive merge: take the spec's field set as the base, then
 *     let the user's values win on shared fields AND keep the user's own fields
 *     (so spec-introduced auth fields appear, user values + credentials survive).
 *   - different mode -> spec wins (the mode change is surfaced by detection).
 *   - none/inherit -> nothing to preserve, keep spec.
 *
 * Deliberate deviation from the body merge: we do NOT delete user fields that the
 * spec lacks. The OpenAPI securityScheme is sparse and does not express user
 * credentials (clientId/secret/token/username/password/PKCE/etc.), so removing
 * "spec-dropped" auth fields would wipe real user data. Field removals therefore
 * only take effect when preserve is OFF (full spec overwrite).
 */
const mergeAuth = (userAuth, specAuth, preserveValues = true) => {
  if (!preserveValues) return specAuth;
  const userMode = userAuth?.mode || 'none';
  const specMode = specAuth?.mode || 'none';
  if (userMode !== specMode) return specAuth;
  if (specMode === 'none' || specMode === 'inherit') return specAuth;
  const userSub = userAuth?.[specMode];
  if (userSub == null) return specAuth; // null or undefined -> nothing to preserve, keep spec
  const specSub = specAuth?.[specMode] || {};
  // spec fields as base + user fields/values on top (user wins on overlap).
  // New object so the merged result never aliases the caller's stored request.
  return { ...specAuth, [specMode]: { ...specSub, ...userSub } };
};

/**
 * Merge a request body: same mode -> field-level merge per mode; different mode
 * -> spec wins. Raw text modes keep the user's body verbatim.
 */
const mergeBody = (userBody, specBody, preserveValues = true) => {
  if (!preserveValues || !userBody || !specBody) return specBody;
  const specMode = specBody.mode || 'none';
  const userMode = userBody.mode || 'none';
  if (specMode !== userMode) return specBody;
  if (specMode === 'json') return mergeJsonBody(userBody, specBody, preserveValues);
  if (specMode === 'formUrlEncoded') {
    return { ...specBody, formUrlEncoded: mergeFieldListPreserving(specBody.formUrlEncoded, userBody.formUrlEncoded, preserveValues) };
  }
  if (specMode === 'multipartForm') {
    return { ...specBody, multipartForm: mergeFieldListPreserving(specBody.multipartForm, userBody.multipartForm, preserveValues) };
  }
  // graphql stores a nested { query, variables } object — keep the user's, but
  // fall back to the spec's when the user body has none, and clone so the merged
  // result never aliases the caller's stored request.
  if (specMode === 'graphql') return { ...userBody, graphql: { ...(userBody.graphql || specBody.graphql) } };
  // other raw modes (xml / text / sparql) hold a string payload — shallow copy is safe
  return { ...userBody };
};

/**
 * Merge spec params/headers with existing user values.
 * Matches by name + value to correctly handle enum-expanded params (multiple entries with same name).
 * Only preserves the user's enabled state; values come from the spec.
 */
const mergeWithUserValues = (specItems, existingItems) => {
  return (specItems || []).map((specItem) => {
    const existing = (existingItems || []).find(
      (e) => e.name === specItem.name && e.value === specItem.value
    );
    return existing ? { ...specItem, enabled: existing.enabled } : specItem;
  });
};

/**
 * Merge a spec item into an existing request, preserving collection-specific data
 * (tests, scripts, assertions) and user values for matching params/headers.
 *
 * fullReset: true = spec replaces entire request section (reset mode)
 *            false = only override url/body/auth from spec (sync mode)
 */
const mergeSpecIntoRequest = (existingRequest, specItem, { fullReset = false, preserveValues = true } = {}) => {
  if (fullReset) {
    const mergedParams = mergeWithUserValues(specItem.request.params, existingRequest.request?.params);
    const mergedHeaders = mergeWithUserValues(specItem.request.headers, existingRequest.request?.headers);
    return {
      ...existingRequest,
      request: {
        ...existingRequest.request,
        url: specItem.request.url,
        method: specItem.request.method,
        body: specItem.request.body,
        auth: specItem.request.auth,
        docs: specItem.request.docs,
        params: mergedParams || [],
        headers: mergedHeaders || []
      }
    };
  }

  // Sync mode: reconcile structure to the spec while preserving the user's values.
  return {
    ...existingRequest,
    request: {
      ...existingRequest.request,
      url: specItem.request.url, // Option A: URL always follows the spec
      body: mergeBody(existingRequest.request?.body, specItem.request.body, preserveValues),
      auth: mergeAuth(existingRequest.request?.auth, specItem.request.auth, preserveValues),
      params: mergeFieldListPreserving(specItem.request.params, existingRequest.request?.params, preserveValues),
      headers: mergeFieldListPreserving(specItem.request.headers, existingRequest.request?.headers, preserveValues)
    }
  };
};

/**
 * Ensure a tag-based folder exists in the collection directory.
 * Creates the folder and its folder.bru/folder.yml file if missing.
 * Returns the resolved target folder path (falls back to collectionPath on reserved/traversal names).
 */
const ensureTagFolder = async (collectionPath, folderName, format, scope = null) => {
  const safeFolderName = sanitizeName(folderName);
  if (RESERVED_FOLDER_NAMES.some((r) => r.toLowerCase() === safeFolderName.toLowerCase())) {
    console.warn(`[OpenAPI Sync] Tag "${folderName}" sanitizes to reserved folder name "${safeFolderName}", placing requests in collection root`);
    return collectionPath;
  }
  const targetFolder = path.join(collectionPath, safeFolderName);
  if (!isPathInsideCollection(targetFolder, collectionPath)) {
    console.error(`[OpenAPI Sync] Path traversal blocked in folder name: ${folderName}`);
    return collectionPath;
  }
  if (!fs.existsSync(targetFolder)) {
    const folderBruPath = path.join(targetFolder, `folder.${format}`);
    const folderContent = await stringifyFolder({ meta: { name: safeFolderName } }, { format });
    await writeFileForOpenAPIScope(scope, folderBruPath, folderContent);
  }
  return targetFolder;
};

/**
 * Flatten a Bruno collection's items into a Map keyed by endpoint ID (METHOD:normalizedPath).
 * Each value includes the original item plus the parent folderName.
 */
const buildSpecItemsMap = (collectionItems) => {
  const map = new Map();
  const flatten = (items, parentFolder = null) => {
    for (const item of items) {
      if (item.type === 'folder' && item.items) {
        flatten(item.items, item.name);
      } else if (item.request) {
        const method = item.request.method?.toUpperCase() || 'GET';
        const urlPath = normalizeUrlPath(item.request.url);
        const id = `${method}:${urlPath}`;
        map.set(id, { ...item, folderName: parentFolder });
      }
    }
  };
  flatten(collectionItems);
  return map;
};

/**
 * Recursively extracts all key paths from a parsed JSON value (dot-notation).
 * Used to compare JSON body structure/schema without comparing values.
 */
const extractJsonKeys = (obj, prefix = '') => {
  const keys = [];
  if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
    for (const key of Object.keys(obj)) {
      const fullKey = prefix ? `${prefix}.${key}` : key;
      keys.push(fullKey);
      keys.push(...extractJsonKeys(obj[key], fullKey));
    }
  } else if (Array.isArray(obj) && obj.length > 0) {
    // Only inspect first element (spec arrays always have one template item)
    keys.push(...extractJsonKeys(obj[0], `${prefix}[]`));
  }
  return keys;
};

/**
 * Compare two Bruno-format requests field-by-field.
 * Returns { hasDiff, changes } where changes is an array of human-readable strings.
 */
const compareRequestFields = (specRequest, actualRequest) => {
  // Compare parameters by name:type pairs (catches query<->path type changes)
  const specParamKeys = (specRequest.params || []).map((p) => `${p.name}:${p.type || 'query'}`).sort();
  const actualParamKeys = (actualRequest.params || []).map((p) => `${p.name}:${p.type || 'query'}`).sort();

  // Compare headers (by name)
  const specHeaderNames = (specRequest.headers || []).map((h) => h.name).sort();
  const actualHeaderNames = (actualRequest.headers || []).map((h) => h.name).sort();

  // Check for differences
  const paramsDiff = JSON.stringify(specParamKeys) !== JSON.stringify(actualParamKeys);
  const headersDiff = JSON.stringify(specHeaderNames) !== JSON.stringify(actualHeaderNames);

  // Check body mode difference
  const specBodyMode = specRequest.body?.mode || 'none';
  const actualBodyMode = actualRequest.body?.mode || 'none';
  const bodyDiff = specBodyMode !== actualBodyMode;

  // Check auth mode difference
  const specAuthMode = specRequest.auth?.mode || 'none';
  const actualAuthMode = actualRequest.auth?.mode || 'none';
  const authDiff = specAuthMode !== actualAuthMode;

  // Check form field names when body modes match and mode is form-based
  let formFieldsDiff = false;
  let specFormFieldNames = [];
  let actualFormFieldNames = [];
  if (!bodyDiff && (specBodyMode === 'formUrlEncoded' || specBodyMode === 'multipartForm')) {
    if (specBodyMode === 'multipartForm') {
      specFormFieldNames = (specRequest.body?.multipartForm || []).map((f) => `${f.name}:${f.type || 'text'}`).sort();
      actualFormFieldNames = (actualRequest.body?.multipartForm || []).map((f) => `${f.name}:${f.type || 'text'}`).sort();
    } else {
      specFormFieldNames = (specRequest.body?.formUrlEncoded || []).map((f) => f.name).sort();
      actualFormFieldNames = (actualRequest.body?.formUrlEncoded || []).map((f) => f.name).sort();
    }
    formFieldsDiff = JSON.stringify(specFormFieldNames) !== JSON.stringify(actualFormFieldNames);
  }

  // Check JSON body structure when both sides use json mode
  let jsonBodyDiff = false;
  if (!bodyDiff && specBodyMode === 'json') {
    try {
      const specJson = specRequest.body?.json ? JSON.parse(specRequest.body.json) : null;
      const actualJson = actualRequest.body?.json ? JSON.parse(actualRequest.body.json) : null;
      if (specJson !== null && actualJson !== null) {
        const specKeys = extractJsonKeys(specJson).sort();
        const actualKeys = extractJsonKeys(actualJson).sort();
        jsonBodyDiff = JSON.stringify(specKeys) !== JSON.stringify(actualKeys);
      } else if ((specJson === null) !== (actualJson === null)) {
        jsonBodyDiff = true;
      }
    } catch (e) {
      // Malformed JSON — skip structural comparison
    }
  }

  const hasDiff = paramsDiff || headersDiff || bodyDiff || authDiff || formFieldsDiff || jsonBodyDiff;

  const changes = [];
  if (hasDiff) {
    if (paramsDiff) {
      const addedParams = actualParamKeys.filter((p) => !specParamKeys.includes(p));
      const removedParams = specParamKeys.filter((p) => !actualParamKeys.includes(p));
      if (addedParams.length) changes.push(`+${addedParams.length} params`);
      if (removedParams.length) changes.push(`-${removedParams.length} params`);
    }
    if (headersDiff) {
      const addedHeaders = actualHeaderNames.filter((h) => !specHeaderNames.includes(h));
      const removedHeaders = specHeaderNames.filter((h) => !actualHeaderNames.includes(h));
      if (addedHeaders.length) changes.push(`+${addedHeaders.length} headers`);
      if (removedHeaders.length) changes.push(`-${removedHeaders.length} headers`);
    }
    if (bodyDiff) changes.push(`body: ${actualBodyMode}`);
    if (authDiff) changes.push(`auth: ${actualAuthMode}`);
    if (formFieldsDiff) {
      const addedFields = actualFormFieldNames.filter((f) => !specFormFieldNames.includes(f));
      const removedFields = specFormFieldNames.filter((f) => !actualFormFieldNames.includes(f));
      if (addedFields.length) changes.push(`+${addedFields.length} form fields`);
      if (removedFields.length) changes.push(`-${removedFields.length} form fields`);
    }
    if (jsonBodyDiff) changes.push('body schema');
  }

  return { hasDiff, changes };
};

/**
 * Load the stored spec for a collection and convert it to Bruno collection format.
 * Throws if no stored spec file exists.
 */
const loadStoredSpecCollection = (collectionPath, brunoConfig) => {
  const sourceUrl = brunoConfig?.openapi?.[0]?.sourceUrl;
  const specEntry = sourceUrl ? getSpecEntryForUrl(collectionPath) : null;
  const specPath = specEntry ? getStoredSpecPath(specEntry) : null;

  if (!specPath || !fs.existsSync(specPath)) {
    throw new Error('No stored spec file found. Please sync with remote spec first.');
  }

  const specRaw = readStoredSpecContent(specEntry);
  const storedSpec = parseSpec(specRaw);
  const groupBy = brunoConfig?.openapi?.[0]?.groupBy || 'tags';
  return openApiToBruno(storedSpec, { groupBy });
};

const registerOpenAPISyncIpc = (mainWindow) => {
  const registerOpenAPIRead = (channel, handler) => {
    ipcMain.handle(channel, (event, args) => withAuthorizedOpenAPIRead(args, (scope) => (
      handler(event, { ...args, collectionPath: scope.collectionPath }, scope)
    )));
  };
  const registerOpenAPIMutation = (channel, handler) => {
    ipcMain.handle(channel, (event, args) => withAuthorizedOpenAPIMutation(args, (scope) => (
      handler(event, { ...args, collectionPath: scope.collectionPath }, scope)
    )));
  };

  registerOpenAPIRead('renderer:check-openapi-updates', async (event, {
    collectionUid, collectionPath, sourceUrl, storedSpecHash, environmentContext
  }, { processEnvVars }) => {
    try {
      const result = await fetchSpecFromSource({ collectionUid, collectionPath, sourceUrl, environmentContext, processEnvVars });
      if (result.error) {
        return { hasUpdates: false, error: result.error, errorCode: result.errorCode };
      }
      const remoteSpecHash = generateSpecHash(result.spec);
      return { hasUpdates: storedSpecHash !== remoteSpecHash, remoteSpecHash };
    } catch (error) {
      console.error('[OpenAPI Sync] Lightweight check error:', error.message);
      return { hasUpdates: false, error: error.message, errorCode: error.code };
    }
  });

  registerOpenAPIRead('renderer:compare-openapi-specs', async (event, {
    collectionUid, collectionPath, sourceUrl, environmentContext
  }, { processEnvVars }) => {
    try {
      // Compare two OpenAPI specs by converting both to Bruno format and using field-level comparison.
      // This ensures specDrift uses the same comparison sensitivity as collectionDrift/remoteDrift.
      const compareSpecs = (oldSpec, newSpec, groupBy) => {
        // Convert both specs to Bruno collection format
        const oldBruno = oldSpec ? openApiToBruno(oldSpec, { groupBy }) : { items: [] };
        const newBruno = newSpec ? openApiToBruno(newSpec, { groupBy }) : { items: [] };

        // Build endpoint maps keyed by METHOD:normalizedPath
        const oldItems = buildSpecItemsMap(oldBruno.items || []);
        const newItems = buildSpecItemsMap(newBruno.items || []);

        const added = [];
        const removed = [];
        const modified = [];
        const unchanged = [];

        for (const [id, newItem] of newItems) {
          const colonIndex = id.indexOf(':');
          const method = id.substring(0, colonIndex);
          const urlPath = id.substring(colonIndex + 1);

          if (!oldItems.has(id)) {
            added.push({ id, method, path: urlPath, name: newItem.name });
          } else {
            const oldItem = oldItems.get(id);
            const { hasDiff, changes } = compareRequestFields(oldItem.request, newItem.request);
            if (hasDiff) {
              modified.push({ id, method, path: urlPath, name: newItem.name, changes: changes.join(', ') });
            } else {
              unchanged.push({ id, method, path: urlPath, name: newItem.name });
            }
          }
        }

        for (const [id] of oldItems) {
          if (!newItems.has(id)) {
            const colonIndex = id.indexOf(':');
            const method = id.substring(0, colonIndex);
            const urlPath = id.substring(colonIndex + 1);
            const oldItem = oldItems.get(id);
            removed.push({ id, method, path: urlPath, name: oldItem.name });
          }
        }

        // Compare metadata (title, version, description)
        const oldTitle = oldSpec?.info?.title || null;
        const newTitle = newSpec?.info?.title || null;
        const titleChanged = oldTitle !== newTitle;

        const oldVersion = oldSpec?.info?.version || null;
        const newVersion = newSpec?.info?.version || null;
        const versionChanged = oldVersion !== newVersion;

        const oldDescription = oldSpec?.info?.description || null;
        const newDescription = newSpec?.info?.description || null;
        const descriptionChanged = oldDescription !== newDescription;

        const metadataChanged = titleChanged || versionChanged || descriptionChanged;

        return {
          added,
          removed,
          modified,
          unchanged,
          // Metadata changes
          titleChanged,
          storedTitle: oldTitle,
          newTitle,
          versionChanged,
          storedVersion: oldVersion,
          newVersion,
          descriptionChanged,
          storedDescription: oldDescription,
          newDescription,
          metadataChanged,
          hasChanges: added.length > 0 || removed.length > 0 || modified.length > 0 || metadataChanged
        };
      };

      const specEntry = getSpecEntryForUrl(collectionPath);
      const storedSpecPath = specEntry ? getStoredSpecPath(specEntry) : null;

      let storedSpec = null;
      let storedContent = '';
      const storedSpecMissing = !storedSpecPath || !fs.existsSync(storedSpecPath);
      if (!storedSpecMissing) {
        storedContent = readStoredSpecContent(specEntry);
        storedSpec = parseSpec(storedContent);
      }

      const fetchResult = await fetchSpecFromSource({ collectionUid, collectionPath, sourceUrl, environmentContext, processEnvVars });
      if (fetchResult.error) {
        return {
          isValid: false,
          error: fetchResult.error,
          errorCode: fetchResult.errorCode,
          storedSpec,
          storedSpecMissing
        };
      }

      const newSpecContent = fetchResult.content;
      const newSpec = fetchResult.spec;

      if (!isValidOpenApiSpec(newSpec)) {
        const error = newSpec?.swagger
          ? 'Swagger 2.0 is not supported. Please convert your spec to OpenAPI 3.x.'
          : 'The source does not contain a valid OpenAPI 3.x specification';
        return {
          isValid: false,
          error,
          added: [],
          removed: [],
          unchanged: [],
          hasChanges: false
        };
      }

      // Check for title/name changes
      const storedTitle = storedSpec?.info?.title || null;
      const newTitle = newSpec?.info?.title || null;
      const titleChanged = storedSpec && storedTitle && newTitle && storedTitle !== newTitle;

      // Generate hashes for quick change detection
      const storedSpecHash = generateSpecHash(storedSpec);
      const remoteSpecHash = generateSpecHash(newSpec);
      const hasRemoteChanges = storedSpecHash !== remoteSpecHash;

      // Read groupBy from brunoConfig for consistent spec conversion
      let groupBy = 'tags';
      try {
        const { brunoConfig } = loadBrunoConfig(collectionPath);
        groupBy = brunoConfig?.openapi?.[0]?.groupBy || 'tags';
      } catch (e) {
        // Default to 'tags' if brunoConfig is not available
      }

      const diff = compareSpecs(storedSpec, newSpec, groupBy);

      // Detect remote spec format and determine correct filename
      const remoteIsYaml = isYamlContent(newSpecContent);
      const correctSpecFilename = remoteIsYaml ? 'openapi.yaml' : 'openapi.json';

      // Generate unified diff for text diff view
      const { createTwoFilesPatch } = require('diff');
      const prettyStored = prettyPrintSpec(storedContent);
      const prettyNew = prettyPrintSpec(newSpecContent);
      const totalLines = Math.max(
        prettyStored.split('\n').length,
        prettyNew.split('\n').length
      );
      const unifiedDiff = createTwoFilesPatch(
        correctSpecFilename, correctSpecFilename,
        prettyStored, prettyNew,
        'Current Spec', 'New Spec',
        { context: totalLines }
      );

      return {
        ...diff,
        isValid: true,
        storedSpec,
        newSpec,
        newSpecContent,
        specFilename: correctSpecFilename,
        // Hash comparison for quick change detection
        hasRemoteChanges,
        storedSpecHash,
        remoteSpecHash,
        storedSpecMissing,
        // Metadata
        titleChanged,
        storedTitle,
        newTitle,
        // Text diff
        unifiedDiff
      };
    } catch (error) {
      console.error('Error comparing OpenAPI specs:', error);
      throw error;
    }
  });

  // Collection Drift Detection - compare stored spec (converted to bru) vs actual .bru files
  registerOpenAPIRead('renderer:get-collection-drift', async (event, { collectionPath, compareSpec }) => {
    try {
      let brunoConfig;
      try {
        ({ brunoConfig } = loadBrunoConfig(collectionPath));
      } catch (err) {
        return { error: err.message };
      }

      // Load spec to compare against — use compareSpec if provided, otherwise read stored spec from disk
      let specToCompare;
      const groupBy = brunoConfig?.openapi?.[0]?.groupBy || 'tags';

      if (compareSpec) {
        specToCompare = assertSpecComplexity(compareSpec);
      } else {
        const driftSourceUrl = brunoConfig?.openapi?.[0]?.sourceUrl;
        const driftSpecEntry = driftSourceUrl ? getSpecEntryForUrl(collectionPath) : null;
        const storedSpecPath = driftSpecEntry ? getStoredSpecPath(driftSpecEntry) : null;

        if (!storedSpecPath || !fs.existsSync(storedSpecPath)) {
          return {
            error: null,
            noStoredSpec: true,
            inSync: [],
            modified: [],
            localOnly: [],
            missing: [],
            specEndpointCount: 0,
            collectionEndpointCount: 0
          };
        }

        const storedContent = readStoredSpecContent(driftSpecEntry);
        specToCompare = parseSpec(storedContent);
      }

      // Convert spec to Bruno collection format
      const specAsCollection = openApiToBruno(specToCompare, { groupBy });

      // Build map of expected items by endpoint ID (method:path)
      const specItems = buildSpecItemsMap(specAsCollection.items || []);

      // Scan and parse collection endpoints from disk
      const scanCollectionFiles = (dirPath, relativePath = '') => {
        const files = [];
        if (!fs.existsSync(dirPath)) return files;
        const entries = fs.readdirSync(dirPath);
        for (const entry of entries) {
          const fullPath = path.join(dirPath, entry);
          const relPath = relativePath ? path.join(relativePath, entry) : entry;
          if (RESERVED_FOLDER_NAMES.includes(entry)) continue;
          const stats = fs.lstatSync(fullPath);
          if (stats.isSymbolicLink()) continue;
          if (stats.isDirectory()) {
            files.push(...scanCollectionFiles(fullPath, relPath));
          } else if ((entry.endsWith('.bru') || entry.endsWith('.yml') || entry.endsWith('.yaml'))
            && !entry.startsWith('folder.') && !entry.startsWith('collection.') && !entry.startsWith('opencollection.')) {
            files.push({ fullPath, relativePath: relPath });
          }
        }
        return files;
      };

      const collectionFiles = scanCollectionFiles(collectionPath);
      const collectionEndpoints = [];
      for (const { fullPath, relativePath } of collectionFiles) {
        try {
          const content = readContainedFileSyncBounded(
            collectionPath,
            fullPath,
            MAX_OPENAPI_COLLECTION_FILE_BYTES
          );
          const fileFormat = fullPath.endsWith('.yml') || fullPath.endsWith('.yaml') ? 'yml' : 'bru';
          const parsed = parseRequest(content, { format: fileFormat });
          if (!parsed?.request) continue;
          collectionEndpoints.push({
            fullPath,
            relativePath,
            request: parsed.request,
            name: parsed.meta?.name || parsed.name || path.basename(fullPath)
          });
        } catch (err) {
          console.error(`[Collection Drift] Error parsing ${fullPath}:`, err.message);
        }
      }

      // Compare each collection endpoint against spec
      const result = {
        inSync: [],
        modified: [],
        localOnly: [],
        missing: []
      };

      const foundEndpointIds = new Set();

      for (const { fullPath, relativePath, request: actualRequest, name: itemName } of collectionEndpoints) {
        const method = actualRequest.method?.toUpperCase() || 'GET';
        const urlPath = normalizeUrlPath(actualRequest.url);
        const id = `${method}:${urlPath}`;

        foundEndpointIds.add(id);

        const specItem = specItems.get(id);
        if (!specItem) {
          // Endpoint exists in collection but not in spec
          result.localOnly.push({
            id,
            method,
            path: urlPath,
            filePath: relativePath,
            pathname: fullPath,
            name: itemName
          });
        } else {
          // Compare key fields to detect drift
          const { hasDiff, changes } = compareRequestFields(specItem.request, actualRequest);

          if (hasDiff) {
            result.modified.push({
              id,
              method,
              path: urlPath,
              filePath: relativePath,
              pathname: fullPath,
              name: itemName,
              changes: changes.join(', '),
              actualRequest: { request: actualRequest },
              specItem
            });
          } else {
            result.inSync.push({
              id,
              method,
              path: urlPath,
              filePath: relativePath,
              pathname: fullPath,
              name: itemName
            });
          }
        }
      }

      // Find endpoints in spec but missing from collection
      for (const [id, specItem] of specItems) {
        if (!foundEndpointIds.has(id)) {
          // Split only on first colon to preserve :param in paths
          const colonIndex = id.indexOf(':');
          const method = id.substring(0, colonIndex);
          const urlPath = id.substring(colonIndex + 1);
          result.missing.push({
            id,
            method,
            path: urlPath,
            name: specItem.name || specItem.request?.url || id
          });
        }
      }

      return {
        error: null,
        noStoredSpec: false,
        ...result,
        specEndpointCount: specItems.size,
        collectionEndpointCount: collectionEndpoints.length
      };
    } catch (error) {
      console.error('Error getting collection drift:', error);
      throw error;
    }
  });

  // Get endpoint diff data for visual comparison (spec vs collection)
  registerOpenAPIRead('renderer:get-endpoint-diff-data', async (event, { collectionPath, endpointId, newSpec, preserveValues = true }) => {
    try {
      let brunoConfig;
      try {
        ({ brunoConfig } = loadBrunoConfig(collectionPath));
      } catch (err) {
        return { error: err.message };
      }

      // Parse endpoint ID (format: "METHOD:path")
      const [method, ...pathParts] = endpointId.split(':');
      const endpointPath = pathParts.join(':'); // Rejoin in case path contains ':'

      // Get spec to use (new spec if provided, otherwise stored spec)
      let specToUse = newSpec ? assertSpecComplexity(newSpec) : newSpec;
      if (!specToUse) {
        const diffSourceUrl = brunoConfig?.openapi?.[0]?.sourceUrl;
        const diffSpecEntry = diffSourceUrl ? getSpecEntryForUrl(collectionPath) : null;
        const storedSpecPath = diffSpecEntry ? getStoredSpecPath(diffSpecEntry) : null;
        if (storedSpecPath && fs.existsSync(storedSpecPath)) {
          const content = readStoredSpecContent(diffSpecEntry);
          specToUse = parseSpec(content);
        }
      }

      if (!specToUse) {
        return { error: 'No spec available' };
      }

      // Convert spec to Bruno collection format
      const groupBy = brunoConfig?.openapi?.[0]?.groupBy || 'tags';
      const specAsCollection = openApiToBruno(specToUse, { groupBy });

      // Find the spec item for this endpoint
      const specItem = findItemInCollection(specAsCollection.items || [], method, endpointPath)?.item || null;

      // Find the actual collection file for this endpoint
      const actualFile = findRequestFileOnDisk(collectionPath, method.toUpperCase(), endpointPath);
      const actualRequest = actualFile?.request || null;

      // Transform to visual diff format (matching what VisualDiffViewer rendering components expect)
      // Components like VisualDiffUrlBar, VisualDiffParams, etc. read from data.request.*
      const transformToVisualFormat = (item) => {
        if (!item) return null;
        const req = item.request || item;
        // Strip query string from URL - params are shown in the separate Parameters section
        const urlWithoutQuery = (req.url || '').split('?')[0];

        // Normalize params/headers to only include fields relevant for comparison.
        // Different sources (openApiToBruno vs parseRequest) include different metadata
        // fields (uid, description) which cause false positives in isEqual comparisons.
        const normalizeParams = (params) => (params || []).map((p) => ({
          name: p.name,
          value: p.value,
          enabled: p.enabled !== false,
          type: p.type
        }));
        const normalizeHeaders = (headers) => (headers || []).map((h) => ({
          name: h.name,
          value: h.value,
          enabled: h.enabled !== false
        }));

        return {
          name: item.name || item.meta?.name,
          type: item.type,
          request: {
            method: req.method,
            url: urlWithoutQuery,
            params: normalizeParams(req.params),
            headers: normalizeHeaders(req.headers),
            body: req.body || {},
            auth: req.auth || {},
            vars: item.vars || req.vars || {},
            assertions: item.assertions || req.assertions || [],
            script: item.script || req.script || {},
            tests: item.tests || req.tests || '',
            docs: item.docs || req.docs || ''
          }
        };
      };

      // EXPECTED column = what sync will actually produce. For an endpoint that
      // already exists in the collection, that's the merged result (user values +
      // structural changes), not the raw spec. New endpoints (no actualRequest)
      // have nothing to preserve, so show the spec as-is.
      // NOTE: actualRequest is the full parsed item (has a .request property),
      // matching the shape that mergeSpecIntoRequest expects as its first argument.
      let specItemForDisplay = specItem;
      if (specItem && actualRequest) {
        const merged = mergeSpecIntoRequest(actualRequest, specItem, { preserveValues });
        specItemForDisplay = { ...specItem, request: merged.request };
      }

      return {
        error: null,
        // oldData = current collection state, newData = expected from sync
        oldData: transformToVisualFormat(actualRequest),
        newData: transformToVisualFormat(specItemForDisplay)
      };
    } catch (error) {
      console.error('Error getting endpoint diff data:', error);
      return { error: error.message };
    }
  });

  // Sync modes: 'spec-only' | 'reset' | 'sync' (default)
  registerOpenAPIMutation('renderer:apply-openapi-sync', async (event, { collectionPath, addNewRequests, removeDeletedRequests, diff, localOnlyToRemove = [], driftedToReset = [], mode = 'sync', endpointDecisions = {}, preserveValues = true }, scope) => {
    try {
      if (!diff || typeof diff !== 'object' || Array.isArray(diff)) {
        throw new Error('OpenAPI sync diff is required');
      }
      if (diff.newSpec) assertSpecComplexity(diff.newSpec);
      if (diff.newSpecContent) parseSpec(diff.newSpecContent);
      const { format, brunoConfig, collectionRoot } = loadBrunoConfig(collectionPath);
      const sourceUrl = brunoConfig?.openapi?.[0]?.sourceUrl;

      // Mode: spec-only - Just save the spec, don't touch collection
      if (mode === 'spec-only') {
        if (diff.newSpec && typeof diff.newSpec === 'object') {
          const specContent = diff.newSpecContent || JSON.stringify(diff.newSpec, null, 2);
          await saveOpenApiSpecFile({ collectionPath, content: specContent, sourceUrl, scope });
        }

        // Update sync metadata
        if (brunoConfig.openapi?.[0]) {
          brunoConfig.openapi[0] = {
            ...brunoConfig.openapi[0],
            lastSyncDate: new Date().toISOString(),
            specHash: generateSpecHash(diff.newSpec)
          };
        }

        await saveBrunoConfig(collectionPath, format, brunoConfig, collectionRoot, scope);

        return { success: true, mode: 'spec-only' };
      }

      // Mode: reset - Save spec and reset all endpoints to spec (preserve tests/scripts)
      if (mode === 'reset' && diff.newSpec) {
        const groupBy = brunoConfig?.openapi?.[0]?.groupBy || 'tags';
        const newCollection = openApiToBruno(diff.newSpec, { groupBy });

        // Build map of spec items by endpoint ID
        const specItemsMap = buildSpecItemsMap(newCollection.items || []);

        // Find and update existing .bru files
        const findAndResetRequest = async (dirPath) => {
          if (!fs.existsSync(dirPath)) return;

          const files = fs.readdirSync(dirPath);
          for (const file of files) {
            const filePath = path.join(dirPath, file);
            const stats = fs.lstatSync(filePath);
            if (stats.isSymbolicLink()) continue;

            if (stats.isDirectory() && !RESERVED_FOLDER_NAMES.includes(file)) {
              await findAndResetRequest(filePath);
            } else if ((file.endsWith('.bru') || file.endsWith('.yml') || file.endsWith('.yaml'))
              && !file.startsWith('folder.') && !file.startsWith('collection.')) {
              try {
                const content = readContainedFileSyncBounded(
                  collectionPath,
                  filePath,
                  MAX_OPENAPI_COLLECTION_FILE_BYTES
                );
                const fileFormat = file.endsWith('.yml') || file.endsWith('.yaml') ? 'yml' : 'bru';
                const existingRequest = parseRequest(content, { format: fileFormat });

                if (existingRequest?.request) {
                  const method = existingRequest.request.method?.toUpperCase() || 'GET';
                  const urlPath = normalizeUrlPath(existingRequest.request.url);
                  const id = `${method}:${urlPath}`;

                  const specItem = specItemsMap.get(id);
                  if (specItem) {
                    const mergedRequest = mergeSpecIntoRequest(existingRequest, specItem, { fullReset: true });
                    const newContent = await stringifyRequestViaWorker(mergedRequest, { format: fileFormat });
                    await writeFileForOpenAPIScope(scope, filePath, newContent);

                    // Mark as processed
                    specItemsMap.delete(id);
                  }
                }
              } catch (err) {
                if (isOpenAPICriticalError(err)) throw err;
                console.error(`Error resetting file ${filePath}:`, err);
              }
            }
          }
        };

        await findAndResetRequest(collectionPath);

        // Create missing endpoints from spec
        for (const [, specItem] of specItemsMap) {
          let targetFolder = collectionPath;
          if (specItem.folderName && groupBy === 'tags') {
            targetFolder = await ensureTagFolder(collectionPath, specItem.folderName, format, scope);
          }

          const requestContent = await stringifyRequestViaWorker(specItem, { format });
          const sanitizedFilename = `${sanitizeName(specItem.name || path.basename(specItem.filename || '', `.${format}`))}.${format}`;
          await writeFileForOpenAPIScope(scope, path.join(targetFolder, sanitizedFilename), requestContent);
        }

        // Save spec in original format
        const specContent = diff.newSpecContent || JSON.stringify(diff.newSpec, null, 2);
        await saveOpenApiSpecFile({ collectionPath, content: specContent, sourceUrl, scope });

        // Update sync metadata
        if (brunoConfig.openapi?.[0]) {
          brunoConfig.openapi[0] = {
            ...brunoConfig.openapi[0],
            lastSyncDate: new Date().toISOString(),
            specHash: generateSpecHash(diff.newSpec)
          };
        }

        await saveBrunoConfig(collectionPath, format, brunoConfig, collectionRoot, scope);

        return { success: true, mode: 'reset' };
      }

      // Mode: sync (default) — compute shared values once
      const groupBy = brunoConfig?.openapi?.[0]?.groupBy || 'tags';
      let newCollection;
      if (diff.newSpec) {
        try {
          newCollection = openApiToBruno(diff.newSpec, { groupBy });
        } catch (err) {
          console.error('[OpenAPI Sync] Error converting spec:', err);
        }
      }

      // Remove endpoints before adding new ones to avoid filename collisions
      // (e.g., when a path is renamed but the summary stays the same, both generate the same filename)
      if (removeDeletedRequests && diff.removed?.length > 0) {
        const findAndRemoveRequest = (dirPath) => {
          if (!fs.existsSync(dirPath)) return;

          const files = fs.readdirSync(dirPath);
          for (const file of files) {
            const filePath = path.join(dirPath, file);
            const stats = fs.lstatSync(filePath);
            if (stats.isSymbolicLink()) continue;

            if (stats.isDirectory() && !RESERVED_FOLDER_NAMES.includes(file)) {
              findAndRemoveRequest(filePath);
            } else if ((file.endsWith('.bru') || file.endsWith('.yml') || file.endsWith('.yaml'))
              && !file.startsWith('folder.') && !file.startsWith('collection.')) {
              try {
                const content = readContainedFileSyncBounded(
                  collectionPath,
                  filePath,
                  MAX_OPENAPI_COLLECTION_FILE_BYTES
                );
                const request = parseRequest(content, { format: file.endsWith('.yml') || file.endsWith('.yaml') ? 'yml' : 'bru' });

                if (request?.request) {
                  const method = request.request.method?.toUpperCase();
                  const url = normalizeUrlPath(request.request.url);

                  if (!isPathInsideCollection(filePath, collectionPath)) {
                    console.error(`[OpenAPI Sync] Path traversal blocked: ${filePath}`);
                  } else {
                    for (const removed of diff.removed) {
                      const removedPath = normalizeUrlPath(removed.path);
                      if (method === removed.method.toUpperCase() && url === removedPath) {
                        unlinkForOpenAPIScope(scope, filePath);
                        break;
                      }
                    }
                  }
                }
              } catch (err) {
                if (isOpenAPICriticalError(err)) throw err;
                console.error(`Error parsing file ${filePath}:`, err);
              }
            }
          }
        };

        findAndRemoveRequest(collectionPath);
      }

      // Remove local-only endpoints (endpoints in collection but not in spec)
      // Verify file content before deleting — the file may have been modified by the user
      // between the drift scan and sync execution, making the pre-computed filePath stale.
      if (localOnlyToRemove?.length > 0) {
        for (const endpoint of localOnlyToRemove) {
          if (endpoint.filePath) {
            const fullPath = path.resolve(collectionPath, endpoint.filePath);
            if (!isPathInsideCollection(fullPath, collectionPath)) {
              console.error(`[OpenAPI Sync] Path traversal blocked in localOnlyToRemove: ${endpoint.filePath}`);
              continue;
            }
            if (fs.existsSync(fullPath)) {
              try {
                const fileFormat = fullPath.endsWith('.yml') || fullPath.endsWith('.yaml') ? 'yml' : 'bru';
                const content = readContainedFileSyncBounded(
                  collectionPath,
                  fullPath,
                  MAX_OPENAPI_COLLECTION_FILE_BYTES
                );
                const parsed = parseRequest(content, { format: fileFormat });
                if (parsed?.request) {
                  const fileMethod = parsed.request.method?.toUpperCase();
                  const fileUrlPath = normalizeUrlPath(parsed.request.url);
                  if (fileMethod === endpoint.method && fileUrlPath === endpoint.path) {
                    unlinkForOpenAPIScope(scope, fullPath);
                  }
                }
              } catch (err) {
                if (isOpenAPICriticalError(err)) throw err;
                console.error(`[OpenAPI Sync] Error verifying file before removal ${endpoint.filePath}:`, err);
              }
            }
          }
        }
      }

      if (addNewRequests && diff.added?.length > 0 && newCollection) {
        for (const endpoint of diff.added) {
          const normalizedPath = normalizeUrlPath(endpoint.path);
          const result = findItemInCollection(newCollection.items, endpoint.method, endpoint.path);
          const newItem = result?.item;

          if (newItem) {
            // Check if endpoint already exists in collection (prevents overwriting user customizations)
            const existingFile = findRequestFileOnDisk(collectionPath, endpoint.method.toUpperCase(), normalizedPath);

            if (existingFile) {
              const mergedRequest = mergeSpecIntoRequest(existingFile.request, newItem, { preserveValues });
              const content = await stringifyRequestViaWorker(mergedRequest, { format: existingFile.fileFormat });
              await writeFileForOpenAPIScope(scope, existingFile.filePath, content);
            } else {
              // Truly new — create file in the appropriate folder
              let targetFolder = collectionPath;
              if (result.folderName && groupBy === 'tags') {
                targetFolder = await ensureTagFolder(collectionPath, result.folderName, format, scope);
              }

              const requestContent = await stringifyRequestViaWorker(newItem, { format });
              const sanitizedFilename = `${sanitizeName(newItem.name || path.basename(newItem.filename || '', `.${format}`))}.${format}`;
              await writeFileForOpenAPIScope(scope, path.join(targetFolder, sanitizedFilename), requestContent);
            }
          }
        }
      }

      // Handle modified endpoints with conflict resolutions
      // endpointDecisions: { endpointId: 'keep-mine' | 'accept-incoming' }
      // Only apply changes for endpoints marked as 'accept-incoming' or not in decisions (default: apply)
      if (diff.modified?.length > 0 && newCollection) {
        for (const endpoint of diff.modified) {
          // Check if user chose to keep their version
          const endpointId = endpoint.id || `${endpoint.method.toUpperCase()}:${normalizeUrlPath(endpoint.path)}`;
          const decision = endpointDecisions[endpointId];
          if (decision === 'keep-mine') {
            continue;
          }

          // Apply incoming changes for this endpoint
          const normalizedPath = normalizeUrlPath(endpoint.path);
          const result = findItemInCollection(newCollection.items, endpoint.method, endpoint.path);
          const newItem = result?.item;
          const existingFile = findRequestFileOnDisk(collectionPath, endpoint.method.toUpperCase(), normalizedPath);

          if (newItem && existingFile) {
            const mergedRequest = mergeSpecIntoRequest(existingFile.request, newItem, { preserveValues });
            const content = await stringifyRequestViaWorker(mergedRequest, { format: existingFile.fileFormat });
            await writeFileForOpenAPIScope(scope, existingFile.filePath, content);
          }
        }
      }

      // Handle drifted endpoints to reset (collection differs from stored spec)
      // These are endpoints where user chose 'accept-incoming' to reset to spec
      if (driftedToReset?.length > 0) {
        // Reuse newCollection if available, otherwise fall back to stored spec
        let driftCollection = newCollection;
        if (!driftCollection) {
          const applySpecEntry = getSpecEntryForUrl(collectionPath);
          const storedSpecPath = applySpecEntry ? getStoredSpecPath(applySpecEntry) : null;
          if (storedSpecPath && fs.existsSync(storedSpecPath)) {
            try {
              driftCollection = openApiToBruno(parseSpec(readStoredSpecContent(applySpecEntry)), { groupBy });
            } catch (err) {
              console.error('[OpenAPI Sync] Error converting stored spec for drift reset:', err);
            }
          }
        }

        if (driftCollection) {
          const specItemsMap = buildSpecItemsMap(driftCollection.items || []);

          for (const endpoint of driftedToReset) {
            const specItem = specItemsMap.get(endpoint.id);
            if (!specItem) {
              continue;
            }

            if (endpoint.filePath) {
              const fullPath = path.resolve(collectionPath, endpoint.filePath);
              if (!isPathInsideCollection(fullPath, collectionPath)) {
                console.error(`[OpenAPI Sync] Path traversal blocked in driftedToReset: ${endpoint.filePath}`);
                continue;
              }
              if (fs.existsSync(fullPath)) {
                try {
                  const fileFormat = fullPath.endsWith('.yml') || fullPath.endsWith('.yaml') ? 'yml' : 'bru';
                  const existingContent = readContainedFileSyncBounded(
                    collectionPath,
                    fullPath,
                    MAX_OPENAPI_COLLECTION_FILE_BYTES
                  );
                  const existingRequest = parseRequest(existingContent, { format: fileFormat });
                  const mergedRequest = mergeSpecIntoRequest(existingRequest, specItem, { fullReset: true });
                  const content = await stringifyRequestViaWorker(mergedRequest, { format: fileFormat });
                  await writeFileForOpenAPIScope(scope, fullPath, content);
                } catch (err) {
                  if (isOpenAPICriticalError(err)) throw err;
                  console.error(`[OpenAPI Sync] Error resetting drifted endpoint ${endpoint.id}:`, err);
                }
              }
            }
          }
        }
      }

      // Save spec only if we have a valid spec
      if (diff.newSpec && typeof diff.newSpec === 'object') {
        const specContent = diff.newSpecContent || JSON.stringify(diff.newSpec, null, 2);
        await saveOpenApiSpecFile({ collectionPath, content: specContent, sourceUrl, scope });
      }

      if (brunoConfig.openapi?.[0]) {
        const updated = {
          ...brunoConfig.openapi[0],
          lastSyncDate: new Date().toISOString()
        };
        // Only update specHash when we have a valid newSpec, otherwise preserve existing hash
        if (diff.newSpec) {
          updated.specHash = generateSpecHash(diff.newSpec);
        }
        brunoConfig.openapi[0] = updated;
      }

      await saveBrunoConfig(collectionPath, format, brunoConfig, collectionRoot, scope);

      return { success: true };
    } catch (error) {
      console.error('Error applying OpenAPI sync:', error);
      throw error;
    }
  });

  // Update OpenAPI sync configuration (e.g., source URL)
  registerOpenAPIMutation('renderer:update-openapi-sync-config', async (event, { collectionPath, config }, scope) => {
    try {
      const { format, brunoConfig, collectionRoot } = loadBrunoConfig(collectionPath);

      // Merge new config into existing entry (allowlist keys only)
      const allowedKeys = ['sourceUrl', 'groupBy', 'lastSyncDate', 'specHash', 'autoCheck', 'autoCheckInterval'];
      const sanitizedConfig = {};
      for (const key of allowedKeys) {
        if (key in config) {
          sanitizedConfig[key] = config[key];
        }
      }

      // sourceUrl is required — it identifies which entry to create/update
      if (!sanitizedConfig.sourceUrl) {
        throw new Error('sourceUrl is required to update openapi sync config');
      }

      // Validate sourceUrl — reject protocol-based non-http(s) URLs (e.g. ftp://, file://)
      if (sanitizedConfig.sourceUrl.includes('://') && !isValidHttpUrl(sanitizedConfig.sourceUrl)) {
        throw new Error('Invalid URL: only http and https URLs are allowed');
      }

      if (!isValidHttpUrl(sanitizedConfig.sourceUrl)) {
        const localResult = readLocalSpecContent(collectionPath, sanitizedConfig.sourceUrl);
        if (localResult.error) {
          const error = new Error(localResult.error);
          error.code = localResult.errorCode;
          throw error;
        }
        const localSpec = parseSpec(localResult.content);
        if (!isValidOpenApiSpec(localSpec)) {
          throw new Error('The local source does not contain a valid OpenAPI 3.x specification');
        }
      }

      // Resolve to absolute for consistent internal handling (saveBrunoConfig converts back to relative)
      sanitizedConfig.sourceUrl = resolveSourceUrl(collectionPath, sanitizedConfig.sourceUrl);

      // Update or create the single openapi entry
      const existingEntry = brunoConfig.openapi?.[0];
      if (existingEntry) {
        brunoConfig.openapi = [{ ...existingEntry, ...sanitizedConfig }];
      } else {
        if (!('autoCheck' in sanitizedConfig)) sanitizedConfig.autoCheck = true;
        if (!('autoCheckInterval' in sanitizedConfig)) sanitizedConfig.autoCheckInterval = 5;
        brunoConfig.openapi = [sanitizedConfig];
      }

      // Save updated config
      await saveBrunoConfig(collectionPath, format, brunoConfig, collectionRoot, scope);

      return { success: true };
    } catch (error) {
      console.error('Error updating OpenAPI sync config:', error);
      throw error;
    }
  });

  // Save OpenAPI spec file and update sync metadata (used by both connect and import flows)
  registerOpenAPIMutation('renderer:save-openapi-spec', async (event, { collectionPath, specContent }, scope) => {
    try {
      await saveSpecAndUpdateMetadata({ collectionPath, specContent, scope });
      return { success: true };
    } catch (error) {
      console.error('Error saving OpenAPI spec file:', error);
      throw error;
    }
  });

  // Fetch OpenAPI spec content from a remote URL or local file path
  registerOpenAPIRead('renderer:fetch-openapi-spec', async (event, {
    collectionUid, collectionPath, sourceUrl, environmentContext
  }, { processEnvVars }) => {
    try {
      const result = await fetchSpecFromSource({ collectionUid, collectionPath, sourceUrl, environmentContext, processEnvVars });
      if (result.error) return { error: result.error, errorCode: result.errorCode };
      if (!isValidOpenApiSpec(result.spec)) {
        const error = result.spec?.swagger
          ? 'Swagger 2.0 is not supported. Please convert your spec to OpenAPI 3.x.'
          : 'The source does not contain a valid OpenAPI 3.x specification';
        return { error };
      }
      return { content: result.content };
    } catch (error) {
      return { error: error.message || 'Failed to fetch spec', errorCode: error.code };
    }
  });

  // Read stored OpenAPI spec file from AppData
  registerOpenAPIRead('renderer:read-openapi-spec', async (event, { collectionPath }) => {
    try {
      const entry = getSpecEntryForUrl(collectionPath);
      if (!entry) return { error: 'Spec file not found' };
      const specPath = getStoredSpecPath(entry);
      if (!fs.existsSync(specPath)) return { error: 'Spec file not found' };
      return { content: readStoredSpecContent(entry) };
    } catch (error) {
      return { error: error.message || 'Failed to read spec file' };
    }
  });

  // Remove OpenAPI sync configuration (disconnect sync)
  registerOpenAPIMutation('renderer:remove-openapi-sync-config', async (event, { collectionPath, deleteSpecFile = false }, scope) => {
    try {
      const { format, brunoConfig, collectionRoot } = loadBrunoConfig(collectionPath);

      // Remove openapi config
      delete brunoConfig.openapi;
      await saveBrunoConfig(collectionPath, format, brunoConfig, collectionRoot, scope);

      // Remove spec file and metadata for this collection
      const meta = loadSpecMetadata();
      const entry = (meta[collectionPath] || [])[0];
      if (entry && deleteSpecFile) {
        const specPath = getStoredSpecPath(entry);
        if (fs.existsSync(specPath)) unlinkForOpenAPIScope(scope, specPath);
      }
      delete meta[collectionPath];
      saveSpecMetadata(meta, scope);

      return { success: true };
    } catch (error) {
      console.error('Error removing OpenAPI sync config:', error);
      throw error;
    }
  });

  // Add missing endpoints to collection (from stored spec)
  registerOpenAPIMutation('renderer:add-missing-endpoints', async (event, { collectionPath, endpoints }, scope) => {
    try {
      const { format, brunoConfig } = loadBrunoConfig(collectionPath);
      const groupBy = brunoConfig?.openapi?.[0]?.groupBy || 'tags';
      const specCollection = loadStoredSpecCollection(collectionPath, brunoConfig);

      let addedCount = 0;
      for (const endpoint of endpoints) {
        const result = findItemInCollection(specCollection.items, endpoint.method, endpoint.path);

        if (result) {
          const { item: specItem, folderName } = result;
          let targetFolder = collectionPath;

          // Use folder name from spec collection structure
          if (folderName && groupBy === 'tags') {
            targetFolder = await ensureTagFolder(collectionPath, folderName, format, scope);
          }

          const requestContent = await stringifyRequestViaWorker(specItem, { format });
          const sanitizedFilename = `${sanitizeName(specItem.name || path.basename(specItem.filename || '', `.${format}`))}.${format}`;
          await writeFileForOpenAPIScope(scope, path.join(targetFolder, sanitizedFilename), requestContent);
          addedCount++;
        }
      }

      return { success: true, addedCount };
    } catch (error) {
      console.error('Error adding missing endpoints:', error);
      throw error;
    }
  });

  // Reset modified endpoints to match the spec
  registerOpenAPIMutation('renderer:reset-endpoints-to-spec', async (event, { collectionPath, endpoints }, scope) => {
    try {
      const { brunoConfig } = loadBrunoConfig(collectionPath);
      const specCollection = loadStoredSpecCollection(collectionPath, brunoConfig);

      let resetCount = 0;
      for (const endpoint of endpoints) {
        // Find the spec version of this endpoint
        const specItem = findItemInCollection(specCollection.items, endpoint.method, endpoint.path)?.item;

        if (specItem && endpoint.pathname) {
          if (!isPathInsideCollection(endpoint.pathname, collectionPath)) {
            console.error(`[OpenAPI Sync] Path traversal blocked in reset-endpoints: ${endpoint.pathname}`);
            continue;
          }

          try {
            const fileFormat = endpoint.pathname.endsWith('.yml') || endpoint.pathname.endsWith('.yaml') ? 'yml' : 'bru';
            const existingContent = readContainedFileSyncBounded(
              collectionPath,
              endpoint.pathname,
              MAX_OPENAPI_COLLECTION_FILE_BYTES
            );
            const existingRequest = parseRequest(existingContent, { format: fileFormat });
            const mergedRequest = mergeSpecIntoRequest(existingRequest, specItem, { fullReset: true });
            const requestContent = await stringifyRequestViaWorker(mergedRequest, { format: fileFormat });
            await writeFileForOpenAPIScope(scope, endpoint.pathname, requestContent);
            resetCount++;
          } catch (err) {
            if (isOpenAPICriticalError(err)) throw err;
            console.error(`[OpenAPI Sync] Error resetting endpoint ${endpoint.pathname}:`, err);
          }
        }
      }

      return { success: true, resetCount };
    } catch (error) {
      console.error('Error resetting endpoints to spec:', error);
      throw error;
    }
  });

  // Delete endpoints from collection
  registerOpenAPIMutation('renderer:delete-endpoints', async (event, { collectionPath, endpoints }, scope) => {
    try {
      let deletedCount = 0;

      for (const endpoint of endpoints) {
        if (endpoint.pathname && fs.existsSync(endpoint.pathname)) {
          if (!isPathInsideCollection(endpoint.pathname, collectionPath)) {
            console.error(`[OpenAPI Sync] Path traversal blocked in delete-endpoints: ${endpoint.pathname}`);
            continue;
          }
          unlinkForOpenAPIScope(scope, endpoint.pathname);
          deletedCount++;
        }
      }

      return { success: true, deletedCount };
    } catch (error) {
      console.error('Error deleting endpoints:', error);
      throw error;
    }
  });
};

module.exports = registerOpenAPISyncIpc;
module.exports.saveSpecAndUpdateMetadata = saveSpecAndUpdateMetadata;
module.exports.cleanupSpecFilesForCollection = cleanupSpecFilesForCollection;

/* istanbul ignore next */
if (process.env.NODE_ENV === 'test') {
  module.exports._test = {
    maskJsonInterpolations,
    unmaskJsonInterpolations,
    mergeJsonValues,
    mergeJsonBody,
    mergeFieldListPreserving,
    mergeAuth,
    mergeBody,
    mergeSpecIntoRequest,
    compareRequestFields,
    MAX_OPENAPI_SPEC_BYTES,
    MAX_OPENAPI_SPEC_DEPTH,
    MAX_OPENAPI_SPEC_NODES
  };
}
