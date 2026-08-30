const path = require('node:path');
const _ = require('lodash');
const { isDeepStrictEqual } = require('node:util');
const { ipcMain, app } = require('electron');
const {
  parseCollection,
  stringifyCollection,
  parseRequestViaWorker,
  stringifyRequestViaWorker,
  parseFolderViaWorker,
  stringifyFolderViaWorker,
  parseEnvironmentViaWorker,
  stringifyEnvironmentViaWorker
} = require('@usebruno/filestore');
const { getCollectionStats } = require('../utils/filesystem');
const { openCollection } = require('../app/collections');
const snapshotManager = require('../services/snapshot');
const { unmount, clearCollectionIndex } = require('./mount');
const { clearBrunoConfig } = require('../store/bruno-config');
const { clearRequestUidsForCollection } = require('../cache/requestUids');
const {
  allowCollectionRemount,
  assertCollectionSession,
  beginCollectionTeardown,
  completeCollectionTeardown,
  failCollectionTeardown,
  waitForCollectionOperations
} = require('../services/collection-session-registry');
const {
  createMigrationDiskTransaction,
  inspectCollectionTree,
  readPinnedFile,
  recoverInterruptedYmlMigration
} = require('../services/yml-migration-transaction');

const MIGRATION_CANCELLED_MESSAGE = 'Migration cancelled';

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
  'request.vars.res.*',
  'variables.*'
]);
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
const OMITTABLE_SERIALIZER_DEFAULT_PATHS = new Set(['settings.keepAliveInterval']);

const projectPersistedSemantics = (value, isRoot = true, semanticPath = []) => {
  if (Array.isArray(value)) {
    return value.map((entry) => projectPersistedSemantics(entry, false, [...semanticPath, '*']));
  }
  if (!value || typeof value !== 'object') return value;
  if (Object.prototype.toString.call(value) !== '[object Object]') return value;

  const result = Object.create(null);
  const stripRuntimeUid = RUNTIME_UID_OBJECT_PATHS.has(semanticPath.join('.'));
  for (const key of Object.keys(value).sort()) {
    if ((stripRuntimeUid && NESTED_RUNTIME_ITEM_KEYS.has(key))
      || (isRoot && ROOT_RUNTIME_ITEM_KEYS.has(key))) continue;
    result[key] = projectPersistedSemantics(value[key], false, [...semanticPath, key]);
  }
  return result;
};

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

const getMissingSettingsSerializerDefaults = (type) => {
  if (['http-request', 'graphql-request'].includes(type)) {
    return YML_HTTP_SETTINGS_SERIALIZER_DEFAULTS;
  }
  if (type === 'ws-request') return YML_WS_SETTINGS_SERIALIZER_DEFAULTS;
  return {};
};

const normalizePersistedSemantics = (value) => {
  const normalized = _.cloneDeep(value);
  if (normalized?.type && normalized.type !== 'app' && normalized.app === undefined) normalized.app = null;
  if (normalized?.type === 'app') {
    normalized.settings ||= {};
    normalized.app = { ...(normalized.app || {}), code: normalized.app?.code ?? '' };
  }
  if (normalized?.type && (normalized.settings === null || normalized.settings === undefined)) {
    normalized.settings = _.cloneDeep(getMissingSettingsSerializerDefaults(normalized.type));
  }
  if (normalized?.request) {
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
  for (const example of Array.isArray(normalized?.examples) ? normalized.examples : []) {
    if (example?.request) example.request.body = normalizeMultipartDefaults(example.request.body);
  }
  return normalized;
};

const assertFiniteSemanticNumbers = (value) => {
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new Error('Generated YML contains a non-finite number');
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

const isOmittableSemanticValue = (value, semanticPath = []) => {
  if (value === null || value === undefined || value === '') return true;
  if (typeof value === 'number'
    && value === 0
    && !Object.is(value, -0)
    && OMITTABLE_SERIALIZER_DEFAULT_PATHS.has(semanticPath.join('.'))) return true;
  if (Array.isArray(value)) return value.length === 0;
  if (isPlainSemanticObject(value)) {
    return Object.entries(value).every(([key, entry]) => (
      isOmittableSemanticValue(entry, [...semanticPath, key])
    ));
  }
  return false;
};

const expectedSemanticSubsetMatches = (expected, parsed, semanticPath = []) => {
  if (isOmittableSemanticValue(expected, semanticPath)
    && isOmittableSemanticValue(parsed, semanticPath)) return true;

  if (Array.isArray(expected)) {
    if (!Array.isArray(parsed)) return parsed === undefined && expected.length === 0;
    return expected.length === parsed.length
      && expected.every((entry, index) => (
        expectedSemanticSubsetMatches(entry, parsed[index], [...semanticPath, '*'])
      ));
  }

  if (isPlainSemanticObject(expected)) {
    if (!isPlainSemanticObject(parsed)) {
      return parsed === undefined && isOmittableSemanticValue(expected, semanticPath);
    }
    return Object.keys(expected).every((key) => {
      const childPath = [...semanticPath, key];
      if (!Object.hasOwn(parsed, key)) return isOmittableSemanticValue(expected[key], childPath);
      return expectedSemanticSubsetMatches(expected[key], parsed[key], childPath);
    });
  }

  if (parsed === undefined && isOmittableSemanticValue(expected, semanticPath)) return true;
  return isDeepStrictEqual(expected, parsed);
};

const assertGeneratedYmlSemantics = (expected, parsed) => {
  const expectedSemantics = projectPersistedSemantics(normalizePersistedSemantics(expected));
  const parsedSemantics = projectPersistedSemantics(normalizePersistedSemantics(parsed));
  assertFiniteSemanticNumbers(expectedSemantics);
  assertFiniteSemanticNumbers(parsedSemantics);
  if (!expectedSemanticSubsetMatches(expectedSemantics, parsedSemantics)) {
    throw new Error('Generated YML changed typed semantic data');
  }
};

// Cancellation is cooperative: the pipeline checks this set between file operations,
// so a cancel takes effect at the next file boundary — never mid-write.
const migrationCancellations = new Set();
const activeMigrations = new Set();
const samePath = (left, right) => {
  const normalizedLeft = path.normalize(left);
  const normalizedRight = path.normalize(right);
  return process.platform === 'win32'
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
};

const migrateCollectionOnDiskInternal = async ({
  collectionPathname,
  backupRootDir,
  deferCommit = false,
  preMigrationSnapshot = null,
  restoreSnapshot,
  sizeLimits = {},
  checkCancelled = () => {},
  emitProgress = () => {},
  reportError = () => {},
  faultInjector = null
}) => {
  const resolvedCollectionPath = path.resolve(collectionPathname);
  const envDirPath = path.join(resolvedCollectionPath, 'environments');
  const ocYmlPath = path.join(resolvedCollectionPath, 'opencollection.yml');

  // Test hook: slows the per-file loop so e2e specs can cancel mid-migration deterministically
  const fileDelayMs = Number(process.env.BRUNO_MIGRATE_TO_YML_FILE_DELAY_MS) || 0;
  await recoverInterruptedYmlMigration({
    collectionPathname: resolvedCollectionPath,
    backupRootDir,
    restoreSnapshot,
    reportError
  });

  const inspection = await inspectCollectionTree(resolvedCollectionPath, null, sizeLimits);
  const resolvedSizeLimits = inspection.sizeLimits;
  checkCancelled();
  const configContent = await readPinnedFile(
    inspection.configSource,
    resolvedSizeLimits.maxSourceFileBytes
  );
  const brunoConfig = JSON.parse(configContent.toString('utf8'));
  const ymlBrunoConfig = { ...brunoConfig };
  delete ymlBrunoConfig.version;
  ymlBrunoConfig.opencollection = '1.0.0';
  if (ymlBrunoConfig.collectionVersion) {
    ymlBrunoConfig.version = ymlBrunoConfig.collectionVersion;
  }
  delete ymlBrunoConfig.collectionVersion;

  let collectionRoot = {};
  const parseErrors = [];
  const conversionPlan = [];
  const tabPathMap = {};
  let totalOutputBytes = 0;
  const addOutput = (output) => {
    const byteLength = Buffer.isBuffer(output.content)
      ? output.content.byteLength
      : Buffer.byteLength(output.content, 'utf8');
    if (byteLength > resolvedSizeLimits.maxOutputFileBytes) {
      const error = new Error(
        `Migration output file exceeds the ${resolvedSizeLimits.maxOutputFileBytes}-byte migration limit: ${output.pathname}`
      );
      error.code = 'YML_MIGRATION_SIZE_LIMIT';
      throw error;
    }
    totalOutputBytes += byteLength;
    if (totalOutputBytes > resolvedSizeLimits.maxTotalOutputBytes) {
      const error = new Error(
        `Migration output files exceed the ${resolvedSizeLimits.maxTotalOutputBytes}-byte aggregate migration limit`
      );
      error.code = 'YML_MIGRATION_SIZE_LIMIT';
      throw error;
    }
    conversionPlan.push(output);
  };

  // Parse and stringify before the transaction publishes anything. Worker parsing
  // keeps cancellation responsive for large collections.
  for (let index = 0; index < inspection.bruSources.length; index++) {
    checkCancelled();
    if (fileDelayMs) await new Promise((resolve) => setTimeout(resolve, fileDelayMs));

    const source = inspection.bruSources[index];
    const basename = path.basename(source.pathname);
    const dirname = path.dirname(source.pathname);
    try {
      const bruContent = (
        await readPinnedFile(source, resolvedSizeLimits.maxSourceFileBytes)
      ).toString('utf8');
      if (basename === 'collection.bru' && samePath(dirname, resolvedCollectionPath)) {
        collectionRoot = parseCollection(bruContent, { format: 'bru' });
      } else {
        let ymlPath;
        let ymlContent;
        if (samePath(dirname, envDirPath)) {
          const envData = await parseEnvironmentViaWorker(bruContent, { format: 'bru' });
          ymlPath = source.pathname.replace(/\.bru$/, '.yml');
          ymlContent = await stringifyEnvironmentViaWorker(envData, { format: 'yml' });
          const reparsed = await parseEnvironmentViaWorker(ymlContent, { format: 'yml' });
          assertGeneratedYmlSemantics(envData, reparsed);
        } else if (basename === 'folder.bru') {
          const folderData = await parseFolderViaWorker(bruContent, { format: 'bru' });
          ymlPath = path.join(dirname, 'folder.yml');
          ymlContent = await stringifyFolderViaWorker(folderData, { format: 'yml' });
          const reparsed = await parseFolderViaWorker(ymlContent, { format: 'yml' });
          assertGeneratedYmlSemantics(folderData, reparsed);
        } else {
          const requestData = await parseRequestViaWorker(bruContent, { format: 'bru' });
          ymlPath = source.pathname.replace(/\.bru$/, '.yml');
          ymlContent = await stringifyRequestViaWorker(requestData, { format: 'yml' });
          const reparsed = await parseRequestViaWorker(ymlContent, { format: 'yml', filename: ymlPath });
          assertGeneratedYmlSemantics(requestData, reparsed);
        }
        checkCancelled();
        addOutput({
          pathname: ymlPath,
          content: ymlContent,
          mode: Number(BigInt(source.identity.mode) & 0o777n)
        });
        tabPathMap[source.pathname] = ymlPath;
      }
    } catch (error) {
      if (error?.message === MIGRATION_CANCELLED_MESSAGE) throw error;
      if (error?.code === 'YML_MIGRATION_SIZE_LIMIT') throw error;
      parseErrors.push(`${source.pathname}: ${error.message}`);
    }
    emitProgress('parsing', index + 1, inspection.bruSources.length);
  }

  if (parseErrors.length > 0) {
    throw new Error(`Migration aborted: ${parseErrors.length} file(s) failed to parse:\n${parseErrors.join('\n')}`);
  }

  const ymlCollectionContent = stringifyCollection(collectionRoot, ymlBrunoConfig, { format: 'yml' });
  const reparsedCollection = parseCollection(ymlCollectionContent, { format: 'yml' });
  assertGeneratedYmlSemantics(collectionRoot, reparsedCollection.collectionRoot);
  assertGeneratedYmlSemantics(ymlBrunoConfig, reparsedCollection.brunoConfig);
  addOutput({
    pathname: ocYmlPath,
    content: ymlCollectionContent,
    mode: Number(BigInt(inspection.configSource.identity.mode) & 0o777n)
  });
  const transaction = await createMigrationDiskTransaction({
    inspection,
    outputs: conversionPlan,
    backupRootDir,
    preMigrationSnapshot,
    restoreSnapshot,
    checkCancelled,
    emitProgress,
    faultInjector,
    reportError
  });

  try {
    const { size, filesCount } = await getCollectionStats(resolvedCollectionPath);
    ymlBrunoConfig.size = size;
    ymlBrunoConfig.filesCount = filesCount;
  } catch (statsError) {
    console.error('Failed to compute collection stats after migration:', statsError);
  }

  if (!deferCommit) {
    try {
      await transaction.markReadyToCommit();
      await transaction.commit();
    } catch (error) {
      try {
        await transaction.rollback();
      } catch (rollbackError) {
        const aggregateError = new AggregateError(
          [error, rollbackError],
          `YML migration commit failed and rollback was incomplete: ${error.message}`
        );
        aggregateError.migrationRecoveryRequired = true;
        throw aggregateError;
      }
      throw error;
    }
  }

  return {
    brunoConfig: ymlBrunoConfig,
    tabPathMap,
    ...(deferCommit ? { transaction } : {})
  };
};

const migrateCollectionOnDisk = async (options) => {
  try {
    return await migrateCollectionOnDiskInternal(options);
  } catch (error) {
    if (error.migrationDiskStateSafe !== true && error.migrationRecoveryRequired !== true) {
      error.migrationDiskStateSafe = true;
    }
    throw error;
  }
};

const runCollectionMigrationToYml = async ({
  mainWindow,
  watcher,
  collectionPathname,
  collectionUid,
  faultInjector = null
}) => {
  const resolvedCollectionPath = path.resolve(collectionPathname);
  const backupRootDir = path.join(app.getPath('userData'), 'tmp', 'yml-migration');
  const emitProgress = (phase, current, total) => {
    mainWindow.webContents.send('main:collection-migration-progress', { collectionUid, phase, current, total });
  };
  const checkCancelled = () => {
    if (migrationCancellations.has(collectionUid)) {
      throw new Error(MIGRATION_CANCELLED_MESSAGE);
    }
  };
  const reportError = (message) => {
    mainWindow.webContents.send('main:display-error', { message });
  };
  const injectFault = async (point, details = {}) => {
    if (faultInjector) await faultInjector(point, details);
  };
  const restoreSnapshot = async (snapshot) => {
    const persisted = await snapshotManager.saveSnapshot(snapshot);
    if (persisted === false) throw new Error('Failed to restore the pre-migration snapshot');
    return true;
  };

  // Acquiring the opaque teardown token performs path/UID and identity validation.
  // No renderer lifecycle event may be emitted before this succeeds.
  const teardown = beginCollectionTeardown(resolvedCollectionPath, collectionUid, false);
  if (!teardown) {
    throw new Error('Collection teardown authorization is stale');
  }
  try {
    mainWindow.webContents.send('main:collection-mount-invalidated', {
      collectionUid,
      collectionPathname: resolvedCollectionPath,
      workspacePathname: null
    });
  } catch (error) {
    failCollectionTeardown(teardown);
    throw error;
  }

  let completedTeardown = null;
  const cleanupCollectionMount = async (token) => {
    try {
      await waitForCollectionOperations(token);
      const managerUnmounted = await unmount(collectionUid);
      if (!managerUnmounted && watcher) {
        await watcher.removeWatcher(resolvedCollectionPath, mainWindow, collectionUid);
      }
      completeCollectionTeardown(token);
      completedTeardown = token;
    } catch (error) {
      try {
        failCollectionTeardown(token);
      } catch (teardownError) {
        throw new AggregateError(
          [error, teardownError],
          `Collection teardown became stale during cleanup: ${error.message}`
        );
      }
      throw error;
    }
  };

  try {
    await cleanupCollectionMount(teardown);
  } catch (cleanupError) {
    try {
      const retryTeardown = beginCollectionTeardown(resolvedCollectionPath, collectionUid, true);
      if (!retryTeardown) throw new Error('Collection teardown retry authorization is stale');
      await cleanupCollectionMount(retryTeardown);
    } catch (retryError) {
      mainWindow.webContents.send('main:collection-watcher-recovery-failed', {
        collectionUid,
        collectionPathname: resolvedCollectionPath,
        workspacePathname: null
      });
      throw new AggregateError([cleanupError, retryError], 'Failed to safely detach collection before migration');
    }
  }

  let remountAllowed = false;
  const reopenCollection = async () => {
    // Main only releases the detached registry state after disk/snapshot recovery
    // (or the complete migration) has succeeded.
    if (!remountAllowed) {
      if (!completedTeardown) throw new Error('Collection teardown did not complete');
      assertCollectionSession(resolvedCollectionPath, collectionUid, ['detached']);
      allowCollectionRemount(resolvedCollectionPath, collectionUid, completedTeardown);
      remountAllowed = true;
    }
    const result = await openCollection(mainWindow, watcher, resolvedCollectionPath);
    if (result?.opened !== true) {
      throw new Error(result?.error || 'Failed to reopen collection after migration');
    }
  };

  let result;
  let transaction;
  let diskStateSafe = true;
  try {
    assertCollectionSession(resolvedCollectionPath, collectionUid, ['detached']);
    clearCollectionIndex(resolvedCollectionPath);
    clearBrunoConfig(collectionUid);
    clearRequestUidsForCollection(resolvedCollectionPath);

    // Recover an earlier process interruption before capturing this attempt's
    // rollback snapshot. A ready-to-commit transaction is completed forward;
    // every earlier phase is rolled back.
    diskStateSafe = false;
    await recoverInterruptedYmlMigration({
      collectionPathname: resolvedCollectionPath,
      backupRootDir,
      restoreSnapshot,
      reportError
    });
    diskStateSafe = true;
    checkCancelled();
    const preMigrationSnapshot = JSON.parse(JSON.stringify(snapshotManager.getSnapshot()));

    diskStateSafe = false;
    result = await migrateCollectionOnDisk({
      collectionPathname: resolvedCollectionPath,
      backupRootDir,
      deferCommit: true,
      preMigrationSnapshot,
      restoreSnapshot,
      checkCancelled,
      emitProgress,
      reportError,
      faultInjector
    });
    diskStateSafe = true;
    transaction = result.transaction;
    checkCancelled();

    snapshotManager.remapCollectionTabPaths(resolvedCollectionPath, result.tabPathMap || {});
    await injectFault('after-snapshot-remap');
    const persistedSnapshot = await snapshotManager.saveSnapshot(snapshotManager.getSnapshot());
    if (persistedSnapshot === false) throw new Error('Failed to persist remapped collection snapshot');
    await injectFault('after-snapshot-persist');
    checkCancelled();

    // The durable forward-recovery point is written only after the remapped
    // snapshot is persisted. Backups remain until the main-owned reopen succeeds.
    await transaction.markReadyToCommit();
    await injectFault('before-reopen');
    // openCollection normally recovers ready transactions before reading. Scope
    // that recovery to validation-only until its renderer handoff has succeeded.
    await transaction.runWithRecoveryDeferred(reopenCollection);
    await transaction.commit();
  } catch (error) {
    let rollbackError;
    if (transaction) {
      try {
        await transaction.rollback();
        diskStateSafe = true;
      } catch (transactionRollbackError) {
        rollbackError = transactionRollbackError;
      }
    } else if (error.migrationDiskStateSafe === true) {
      diskStateSafe = true;
    }

    if (rollbackError || !diskStateSafe) {
      mainWindow.webContents.send('main:collection-watcher-recovery-failed', {
        collectionUid,
        collectionPathname: resolvedCollectionPath,
        workspacePathname: null
      });
      if (!rollbackError) throw error;
      throw new AggregateError(
        [error, rollbackError],
        `YML migration failed and rollback was incomplete: ${error.message}`
      );
    }

    try {
      await reopenCollection();
    } catch (reopenError) {
      mainWindow.webContents.send('main:collection-watcher-recovery-failed', {
        collectionUid,
        collectionPathname: resolvedCollectionPath,
        workspacePathname: null
      });
      throw new AggregateError(
        [error, reopenError],
        `YML migration failed and collection recovery failed: ${error.message}`
      );
    }
    throw error;
  }

  return { brunoConfig: result.brunoConfig };
};

const migrateCollectionToYml = async (options) => {
  const { collectionUid } = options;
  if (activeMigrations.has(collectionUid)) {
    throw new Error('A migration is already in progress for this collection');
  }
  activeMigrations.add(collectionUid);
  migrationCancellations.delete(collectionUid);
  try {
    return await runCollectionMigrationToYml(options);
  } finally {
    activeMigrations.delete(collectionUid);
    migrationCancellations.delete(collectionUid);
  }
};

const registerYmlMigrationIpc = (mainWindow, watcher) => {
  ipcMain.handle('renderer:cancel-migrate-collection-to-yml', (event, collectionUid) => {
    migrationCancellations.add(collectionUid);
  });

  ipcMain.handle('renderer:migrate-collection-to-yml', (event, collectionPathname, collectionUid) => {
    return migrateCollectionToYml({ mainWindow, watcher, collectionPathname, collectionUid });
  });
};

module.exports = {
  registerYmlMigrationIpc,
  migrateCollectionOnDisk,
  migrateCollectionToYml,
  recoverInterruptedYmlMigration,
  MIGRATION_CANCELLED_MESSAGE
};
