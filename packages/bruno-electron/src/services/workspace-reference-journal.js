const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const yaml = require('js-yaml');
const { syncDirectorySync } = require('../utils/directory-sync');

const JOURNAL_VERSION = 1;
const MANIFEST_VERSION = 1;
const MANIFEST_PHASES = new Set(['prepared', 'quarantined', 'config-committed', 'deleting', 'conflict']);
const DELETION_RECORD_PHASES = new Set(['allocating', ...MANIFEST_PHASES]);
const OPERATION_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const FILESYSTEM_ID_PATTERN = /^\d{1,20}$/;

const normalizeForComparison = (pathname) => {
  if (process.platform !== 'win32') return pathname;
  const withoutNamespace = pathname
    .replace(/^\\\\\?\\UNC\\/i, '\\\\')
    .replace(/^\\\\\?\\/i, '');
  return withoutNamespace.toLowerCase();
};

const normalizeAbsolutePath = (pathname, label = 'Path') => {
  if (typeof pathname !== 'string' || pathname.length === 0) {
    throw new Error(`${label} is required`);
  }
  return path.normalize(path.resolve(pathname));
};

const pathKey = (pathname) => normalizeForComparison(normalizeAbsolutePath(pathname));
const stableKey = (value) => createHash('sha256').update(value).digest('hex');
const workspaceRecordKey = (workspacePath) => stableKey(pathKey(workspacePath));
const collectionRecordKey = (collectionPath) => stableKey(pathKey(collectionPath));
const hashContentRevision = (content) => createHash('sha256').update(content).digest('hex');

const writeJsonAtomicSync = (filePath, value) => {
  const parentPath = path.dirname(filePath);
  fs.mkdirSync(parentPath, { recursive: true, mode: 0o700 });
  const tempPath = path.join(parentPath, `.${path.basename(filePath)}.${randomUUID()}.tmp`);
  let descriptor;
  let tempExists = false;

  try {
    descriptor = fs.openSync(tempPath, 'wx', 0o600);
    tempExists = true;
    fs.writeFileSync(descriptor, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(tempPath, filePath);
    tempExists = false;
    syncDirectorySync(parentPath);
  } finally {
    if (descriptor !== undefined) {
      try {
        fs.closeSync(descriptor);
      } catch (_) {}
    }
    if (tempExists) {
      try {
        fs.unlinkSync(tempPath);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }
};

const createEmptyState = () => ({
  version: JOURNAL_VERSION,
  coverage: {
    initialized: false,
    unknown: []
  },
  workspaces: {},
  collectionOwners: {},
  deletions: {}
});

const parseWorkspaceRecord = (workspacePath, content) => {
  const normalizedWorkspacePath = normalizeAbsolutePath(workspacePath, 'Workspace path');
  const config = yaml.load(content);
  if (!config || typeof config !== 'object') {
    throw new Error('Invalid workspace: workspace.yml is malformed');
  }
  const type = config.info?.type || config.type;
  if (type !== 'workspace') {
    throw new Error('Invalid workspace: not a bruno workspace');
  }
  const collections = config.collections === null || config.collections === undefined ? [] : config.collections;
  if (!Array.isArray(collections)) {
    throw new Error('Workspace collections must be an array');
  }

  const references = collections.map((entry, index) => {
    if (!entry || typeof entry !== 'object'
      || typeof entry.name !== 'string' || entry.name.trim() === ''
      || typeof entry.path !== 'string' || entry.path.trim() === '') {
      throw new Error(`Workspace collection reference ${index} is invalid`);
    }
    const resolvedPath = path.isAbsolute(entry.path)
      ? path.normalize(entry.path)
      : path.resolve(normalizedWorkspacePath, entry.path);
    return {
      entry: JSON.parse(JSON.stringify(entry)),
      resolvedPath,
      pathKey: pathKey(resolvedPath)
    };
  });

  return {
    workspacePath: normalizedWorkspacePath,
    pathKey: pathKey(normalizedWorkspacePath),
    revision: hashContentRevision(content),
    references,
    observedAt: new Date().toISOString()
  };
};

const validateManifest = (manifest) => {
  if (!manifest || typeof manifest !== 'object'
    || manifest.version !== MANIFEST_VERSION
    || typeof manifest.operationId !== 'string' || !OPERATION_ID_PATTERN.test(manifest.operationId)
    || !MANIFEST_PHASES.has(manifest.phase)
    || !manifest.workspace || !manifest.config || !manifest.root
    || typeof manifest.manifestPath !== 'string'
    || typeof manifest.workspace.path !== 'string'
    || typeof manifest.root.originalPath !== 'string'
    || typeof manifest.root.quarantinePath !== 'string'
    || typeof manifest.root.identity?.parentPath !== 'string') {
    throw new Error('Malformed workspace deletion manifest');
  }

  if (!path.isAbsolute(manifest.root.originalPath)
    || !path.isAbsolute(manifest.root.quarantinePath)
    || !path.isAbsolute(manifest.manifestPath)
    || !path.isAbsolute(manifest.workspace.path)
    || !path.isAbsolute(manifest.root.identity?.parentPath)) {
    throw new Error('Workspace deletion paths must be absolute');
  }

  const originalPath = normalizeAbsolutePath(manifest.root.originalPath, 'Collection path');
  const quarantinePath = normalizeAbsolutePath(manifest.root.quarantinePath, 'Collection quarantine path');
  const manifestPath = normalizeAbsolutePath(manifest.manifestPath, 'Collection deletion manifest path');
  const expectedParent = path.dirname(originalPath);
  const quarantineIdentity = manifest.root.quarantineIdentity;
  const quarantineIdentityRequired = ['quarantined', 'config-committed', 'deleting'].includes(manifest.phase);
  const persistedEntry = manifest.collection?.persistedEntry;
  const persistedEntryPath = persistedEntry?.path;
  const persistedEntryValid = persistedEntry
    && typeof persistedEntry === 'object'
    && !Array.isArray(persistedEntry)
    && typeof persistedEntry.name === 'string'
    && persistedEntry.name.trim().length > 0
    && typeof persistedEntryPath === 'string'
    && persistedEntryPath.trim().length > 0;
  let persistedCollectionPath = null;
  if (persistedEntryValid) {
    persistedCollectionPath = path.isAbsolute(persistedEntryPath)
      ? path.normalize(persistedEntryPath)
      : path.resolve(manifest.workspace.path, persistedEntryPath);
  }
  const quarantineIdentityMalformed = quarantineIdentity !== undefined
    && (!quarantineIdentity
      || !['dev', 'ino', 'birthtimeNs'].every((key) => FILESYSTEM_ID_PATTERN.test(quarantineIdentity[key] || '')));
  if (path.dirname(quarantinePath) !== expectedParent || path.dirname(manifestPath) !== expectedParent) {
    throw new Error('Workspace deletion paths do not share the collection parent');
  }
  if (path.basename(quarantinePath) !== `.bruno-delete-${manifest.operationId}`
    || path.basename(manifestPath) !== `.bruno-delete-${manifest.operationId}.json`) {
    throw new Error('Workspace deletion paths do not match the operation ID');
  }
  if (manifest.root.marker?.name !== `.bruno-delete-marker-${manifest.operationId}`
    || !/^[a-f0-9]{64}$/.test(manifest.root.marker?.digest || '')
    || !/^[a-f0-9]{64}$/.test(manifest.config.beforeRevision || '')
    || !/^[a-f0-9]{64}$/.test(manifest.config.afterRevision || '')
    || !manifest.root.identity
    || !['dev', 'ino', 'parentDev', 'parentIno'].every((key) => FILESYSTEM_ID_PATTERN.test(manifest.root.identity[key] || ''))
    || (quarantineIdentityRequired && !quarantineIdentity)
    || quarantineIdentityMalformed
    || pathKey(manifest.root.identity.parentPath) !== pathKey(expectedParent)
    || typeof manifest.workspace.path !== 'string'
    || typeof manifest.workspace.uid !== 'string' || manifest.workspace.uid.length === 0
    || typeof manifest.collection?.uid !== 'string' || manifest.collection.uid.length === 0
    || !persistedEntryValid
    || !persistedCollectionPath
    || pathKey(persistedCollectionPath) !== pathKey(originalPath)) {
    throw new Error('Workspace deletion proof is malformed');
  }
  return manifest;
};

const validateWorkspaceRecord = (key, workspace) => {
  if (!workspace || typeof workspace !== 'object'
    || typeof workspace.workspacePath !== 'string'
    || typeof workspace.pathKey !== 'string'
    || (workspace.revision !== null && !/^[a-f0-9]{64}$/.test(workspace.revision))
    || (workspace.observedAt !== null && typeof workspace.observedAt !== 'string')
    || !Array.isArray(workspace.references)) {
    throw new Error('Malformed workspace reference journal workspace record');
  }

  const normalizedWorkspacePath = normalizeAbsolutePath(workspace.workspacePath, 'Workspace path');
  if (key !== workspaceRecordKey(normalizedWorkspacePath)
    || workspace.pathKey !== pathKey(normalizedWorkspacePath)) {
    throw new Error('Workspace reference journal workspace ownership changed');
  }

  for (const reference of workspace.references) {
    if (!reference || typeof reference !== 'object'
      || !reference.entry || typeof reference.entry !== 'object'
      || typeof reference.entry.path !== 'string' || reference.entry.path.length === 0
      || typeof reference.resolvedPath !== 'string'
      || typeof reference.pathKey !== 'string') {
      throw new Error('Malformed workspace reference journal collection reference');
    }
    const resolvedPath = path.isAbsolute(reference.entry.path)
      ? path.normalize(reference.entry.path)
      : path.resolve(normalizedWorkspacePath, reference.entry.path);
    if (pathKey(reference.resolvedPath) !== pathKey(resolvedPath)
      || reference.pathKey !== pathKey(resolvedPath)) {
      throw new Error('Workspace reference journal collection ownership changed');
    }
  }
  return workspace;
};

const validateDeletionRecord = (operationId, record) => {
  if (!record || typeof record !== 'object'
    || !DELETION_RECORD_PHASES.has(record.phase)
    || typeof record.manifestPath !== 'string') {
    throw new Error('Malformed workspace deletion journal record');
  }
  const manifest = validateManifest(record.manifest);
  if (manifest.operationId !== operationId
    || pathKey(record.manifestPath) !== pathKey(manifest.manifestPath)) {
    throw new Error('Workspace deletion journal ownership changed');
  }
  return record;
};

const validateLoadedState = (state) => {
  if (!state || typeof state !== 'object' || state.version !== JOURNAL_VERSION) {
    throw new Error('Unsupported workspace reference journal');
  }
  if (!state.coverage || typeof state.coverage !== 'object'
    || typeof state.coverage.initialized !== 'boolean'
    || !Array.isArray(state.coverage.unknown)
    || !state.coverage.unknown.every((item) => (
      item && typeof item.key === 'string' && typeof item.message === 'string'
    ))
    || !state.workspaces || typeof state.workspaces !== 'object' || Array.isArray(state.workspaces)
    || !state.collectionOwners || typeof state.collectionOwners !== 'object' || Array.isArray(state.collectionOwners)
    || !state.deletions || typeof state.deletions !== 'object' || Array.isArray(state.deletions)) {
    throw new Error('Malformed workspace reference journal');
  }

  const expectedOwners = {};
  for (const [key, workspace] of Object.entries(state.workspaces)) {
    validateWorkspaceRecord(key, workspace);
    for (const reference of workspace.references) {
      const collectionKey = stableKey(reference.pathKey);
      if (!expectedOwners[collectionKey]) expectedOwners[collectionKey] = [];
      expectedOwners[collectionKey].push(key);
    }
  }
  if (!isDeepStrictEqual(state.collectionOwners, expectedOwners)) {
    throw new Error('Malformed workspace reference journal collection index');
  }
  for (const [operationId, record] of Object.entries(state.deletions)) {
    validateDeletionRecord(operationId, record);
  }
  return state;
};

const readValidatedManifestSync = (filePath, operationId) => {
  const stats = fs.lstatSync(filePath, { bigint: true });
  if (!stats.isFile() || stats.isSymbolicLink()) {
    throw new Error('Workspace deletion manifest was replaced');
  }
  const manifest = validateManifest(JSON.parse(fs.readFileSync(filePath, 'utf8')));
  const finalStats = fs.lstatSync(filePath, { bigint: true });
  if (stats.dev !== finalStats.dev || stats.ino !== finalStats.ino
    || manifest.operationId !== operationId
    || pathKey(manifest.manifestPath) !== pathKey(filePath)) {
    throw new Error('Workspace deletion manifest ownership changed');
  }
  return manifest;
};

const assertManifestPathAvailableOrOwned = (filePath, operationId) => {
  try {
    readValidatedManifestSync(filePath, operationId);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
};

const unlinkDurableSync = (filePath, operationId) => {
  try {
    readValidatedManifestSync(filePath, operationId);
    fs.unlinkSync(filePath);
    syncDirectorySync(path.dirname(filePath));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
};

class WorkspaceReferenceJournal {
  constructor({ storagePath }) {
    this.storagePath = normalizeAbsolutePath(storagePath, 'Workspace reference journal path');
    this.state = createEmptyState();
    this.loadError = null;
    this.runtimeError = null;

    try {
      const stats = fs.lstatSync(this.storagePath);
      if (!stats.isFile() || stats.isSymbolicLink()) {
        throw new Error('Workspace reference journal is not a regular file');
      }
      this.state = validateLoadedState(JSON.parse(fs.readFileSync(this.storagePath, 'utf8')));
    } catch (error) {
      if (error.code !== 'ENOENT') this.loadError = error;
    }
  }

  #persist() {
    if (this.loadError) {
      throw new Error(`Workspace reference journal is unavailable: ${this.loadError.message}`, { cause: this.loadError });
    }
    try {
      writeJsonAtomicSync(this.storagePath, this.state);
      this.runtimeError = null;
    } catch (error) {
      this.runtimeError = error;
      throw error;
    }
  }

  #setUnknown(key, message) {
    const existing = this.state.coverage.unknown.find((item) => item.key === key);
    if (existing) existing.message = message;
    else this.state.coverage.unknown.push({ key, message });
  }

  #clearUnknown(key) {
    this.state.coverage.unknown = this.state.coverage.unknown.filter((item) => item.key !== key);
  }

  #rebuildCollectionOwners() {
    const owners = {};
    for (const [workspaceKey, workspace] of Object.entries(this.state.workspaces)) {
      for (const reference of workspace.references || []) {
        const key = stableKey(reference.pathKey);
        if (!owners[key]) owners[key] = [];
        owners[key].push(workspaceKey);
      }
    }
    this.state.collectionOwners = owners;
  }

  #recordWorkspace(workspacePath, content) {
    const record = parseWorkspaceRecord(workspacePath, content);
    const key = workspaceRecordKey(record.workspacePath);
    this.state.workspaces[key] = record;
    this.#clearUnknown(`workspace:${key}`);
    return record;
  }

  initializeKnownWorkspaces(workspacePaths) {
    if (this.loadError) return this.getCoverage();
    if (!Array.isArray(workspacePaths)) {
      this.#setUnknown('migration', 'Persisted workspace coverage is unavailable');
      this.state.coverage.initialized = true;
      this.#persist();
      return this.getCoverage();
    }

    this.state.coverage.unknown = this.state.coverage.unknown.filter(
      (item) => !item.key.startsWith('migration-path:')
    );

    const allPaths = [
      ...Object.values(this.state.workspaces).map((workspace) => workspace.workspacePath),
      ...workspacePaths
    ];
    const seen = new Set();
    for (const [index, candidate] of allPaths.entries()) {
      let normalizedPath;
      let key;
      try {
        normalizedPath = normalizeAbsolutePath(candidate, 'Workspace path');
        key = workspaceRecordKey(normalizedPath);
      } catch (error) {
        this.#setUnknown(`migration-path:${index}`, error.message);
        continue;
      }
      if (seen.has(key)) continue;
      seen.add(key);

      try {
        const content = fs.readFileSync(path.join(normalizedPath, 'workspace.yml'), 'utf8');
        this.#recordWorkspace(normalizedPath, content);
      } catch (error) {
        if (!this.state.workspaces[key]) {
          this.state.workspaces[key] = {
            workspacePath: normalizedPath,
            pathKey: pathKey(normalizedPath),
            revision: null,
            references: [],
            observedAt: null
          };
        }
        this.#setUnknown(`workspace:${key}`, `Unable to read known workspace ${normalizedPath}: ${error.message}`);
      }
    }

    this.#clearUnknown('migration');
    this.state.coverage.initialized = true;
    this.#rebuildCollectionOwners();
    this.#persist();
    return this.getCoverage();
  }

  observeWorkspaceFile(workspacePath, content) {
    if (this.loadError) return false;
    let key;
    try {
      key = workspaceRecordKey(workspacePath);
      const current = this.state.workspaces[key];
      const revision = hashContentRevision(content);
      if (current?.revision === revision && current.pathKey === pathKey(workspacePath)) {
        const hadCoverageError = this.state.coverage.unknown.some((item) => item.key === `workspace:${key}`);
        this.#clearUnknown(`workspace:${key}`);
        if (hadCoverageError) this.#persist();
        return true;
      }
      this.#recordWorkspace(workspacePath, content);
      this.#rebuildCollectionOwners();
      this.#persist();
      return true;
    } catch (error) {
      if (key) {
        this.#setUnknown(`workspace:${key}`, `Unable to index workspace ${workspacePath}: ${error.message}`);
        this.#rebuildCollectionOwners();
        this.#persist();
      }
      throw error;
    }
  }

  markCoverageUnknown(key, message) {
    this.#setUnknown(key, message);
    if (!this.loadError) this.#persist();
  }

  setMigrationCoverageErrors(errors) {
    if (!Array.isArray(errors) || !errors.every((error) => error instanceof Error)) {
      throw new Error('Migration coverage errors must be an array of errors');
    }
    this.state.coverage.unknown = this.state.coverage.unknown.filter(
      (item) => !item.key.startsWith('migration:')
    );
    errors.forEach((error, index) => this.#setUnknown(`migration:${index}`, error.message));
    if (!this.loadError) this.#persist();
  }

  getCoverage() {
    const errors = [
      ...(this.loadError ? [this.loadError] : []),
      ...(this.runtimeError ? [this.runtimeError] : []),
      ...this.state.coverage.unknown.map((item) => new Error(item.message))
    ];
    return {
      complete: this.state.coverage.initialized && errors.length === 0,
      errors,
      workspacePaths: Object.values(this.state.workspaces).map((workspace) => workspace.workspacePath)
    };
  }

  getReferences(collectionPath) {
    const key = collectionRecordKey(collectionPath);
    return (this.state.collectionOwners[key] || []).flatMap((workspaceKey) => {
      const workspace = this.state.workspaces[workspaceKey];
      if (!workspace) return [];
      return (workspace.references || [])
        .filter((reference) => reference.pathKey === pathKey(collectionPath))
        .map((reference) => ({
          workspacePath: workspace.workspacePath,
          workspaceRevision: workspace.revision,
          collection: JSON.parse(JSON.stringify(reference.entry)),
          persistedPath: reference.resolvedPath
        }));
    });
  }

  beginDeletion(manifest) {
    validateManifest(manifest);
    if (Object.hasOwn(this.state.deletions, manifest.operationId)) {
      throw new Error('Workspace deletion operation already exists');
    }
    this.state.deletions[manifest.operationId] = {
      phase: 'allocating',
      manifestPath: manifest.manifestPath,
      manifest: JSON.parse(JSON.stringify(manifest))
    };
    this.#persist();
  }

  persistDeletion(manifest) {
    validateManifest(manifest);
    const record = this.state.deletions[manifest.operationId];
    if (!record || pathKey(record.manifestPath) !== pathKey(manifest.manifestPath)) {
      throw new Error('Unknown workspace deletion operation');
    }
    validateDeletionRecord(manifest.operationId, record);
    assertManifestPathAvailableOrOwned(manifest.manifestPath, manifest.operationId);
    writeJsonAtomicSync(manifest.manifestPath, manifest);
    record.phase = manifest.phase;
    record.manifest = JSON.parse(JSON.stringify(manifest));
    this.#persist();
  }

  readDeletion(operationId) {
    if (!Object.hasOwn(this.state.deletions, operationId)) return null;
    const record = validateDeletionRecord(operationId, this.state.deletions[operationId]);
    let manifest = validateManifest(record.manifest);
    let manifestMissing = false;
    try {
      manifest = readValidatedManifestSync(record.manifestPath, operationId);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      manifestMissing = true;
    }
    return {
      ...JSON.parse(JSON.stringify(manifest)),
      manifestMissing,
      centralPhase: record.phase
    };
  }

  getPendingDeletionIds() {
    return Object.keys(this.state.deletions);
  }

  markDeletionConflict(operationId, message) {
    if (!Object.hasOwn(this.state.deletions, operationId)) return;
    const record = validateDeletionRecord(operationId, this.state.deletions[operationId]);
    const manifest = {
      ...record.manifest,
      phase: 'conflict',
      error: message,
      updatedAt: new Date().toISOString()
    };
    let sidecarOwned = false;
    let sidecarMissing = false;
    try {
      readValidatedManifestSync(record.manifestPath, operationId);
      sidecarOwned = true;
    } catch (error) {
      sidecarMissing = error.code === 'ENOENT';
    }
    try {
      if (sidecarOwned || sidecarMissing) writeJsonAtomicSync(record.manifestPath, manifest);
    } finally {
      record.phase = 'conflict';
      record.manifest = manifest;
      this.#persist();
    }
  }

  completeDeletion(operationId) {
    if (!Object.hasOwn(this.state.deletions, operationId)) return;
    const record = validateDeletionRecord(operationId, this.state.deletions[operationId]);
    unlinkDurableSync(record.manifestPath, operationId);
    delete this.state.deletions[operationId];
    try {
      this.#persist();
    } catch (error) {
      this.state.deletions[operationId] = record;
      throw error;
    }
  }
}

module.exports = {
  MANIFEST_VERSION,
  WorkspaceReferenceJournal,
  hashContentRevision,
  normalizeAbsolutePath,
  pathKey,
  writeJsonAtomicSync
};
