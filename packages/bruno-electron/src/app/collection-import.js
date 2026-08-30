const fs = require('node:fs');
const path = require('node:path');
const { sanitizeName, validateName } = require('../utils/filesystem');
const { generateCollectionUid, stringifyJson } = require('../utils/common');
const { syncDirectory } = require('../utils/directory-sync');
const {
  stringifyRequestViaWorker,
  stringifyCollection,
  stringifyEnvironment,
  stringifyFolder,
  DEFAULT_COLLECTION_FORMAT
} = require('@usebruno/filestore');
const { transformProxyConfig } = require('@usebruno/requests/dist/cjs');
const {
  getCollectionSession,
  authorizeCollectionSession,
  unregisterCollectionSession
} = require('../services/collection-session-registry');
const {
  buildCollectionOpenedOptions,
  emitCollectionOpened,
  getPinnedCollectionStats,
  prepareCollectionWorkspace,
  recoverCollectionBeforeRead,
  rollbackCollectionWorkspace
} = require('./collections');
const {
  assertPinnedCollectionRoot,
  assertPinnedParent,
  identityFromStats,
  pinCollectionRoot,
  pinNewEntry,
  sameEntryIdentity,
  samePath
} = require('../services/collection-path-identity');

const writeDurableFile = async (root, filePathname, content) => {
  const target = await pinNewEntry(root, filePathname);
  let handle;
  let createdIdentity;
  try {
    await assertPinnedParent(root, target);
    handle = await fs.promises.open(
      target.realPath,
      fs.constants.O_WRONLY
      | fs.constants.O_CREAT
      | fs.constants.O_EXCL
      | (fs.constants.O_NOFOLLOW || 0)
      | (fs.constants.O_NONBLOCK || 0),
      0o600
    );
    createdIdentity = identityFromStats(await handle.stat({ bigint: true }));
    if (createdIdentity.type !== 'file') throw new Error(`Import target is not a regular file: ${filePathname}`);
    await handle.writeFile(content);
    await handle.sync();
  } finally {
    await handle?.close();
  }
  await assertPinnedParent(root, target);
  const publishedIdentity = identityFromStats(await fs.promises.lstat(target.logicalPath, { bigint: true }));
  if (!sameEntryIdentity(createdIdentity, publishedIdentity) || publishedIdentity.type !== 'file') {
    throw new Error(`Import target changed while it was being written: ${filePathname}`);
  }
  await syncDirectory(target.realParentPath);
};

const createImportDirectory = async (root, directoryPathname) => {
  const target = await pinNewEntry(root, directoryPathname);
  await assertPinnedParent(root, target);
  await fs.promises.mkdir(target.realPath);
  const identity = identityFromStats(await fs.promises.lstat(target.logicalPath, { bigint: true }));
  if (identity.type !== 'directory') throw new Error(`Import target is not a directory: ${directoryPathname}`);
  await assertPinnedParent(root, target);
  const realIdentity = identityFromStats(await fs.promises.stat(target.realPath, { bigint: true }));
  if (!sameEntryIdentity(identity, realIdentity)) {
    throw new Error(`Import directory changed while it was being created: ${directoryPathname}`);
  }
  await syncDirectory(target.realParentPath);
};

const syncImportedTree = async (root, directoryPathname = root.logicalPath) => {
  await assertPinnedCollectionRoot(root);
  for (const name of await fs.promises.readdir(directoryPathname)) {
    const entryPathname = path.join(directoryPathname, name);
    const identity = identityFromStats(await fs.promises.lstat(entryPathname, { bigint: true }));
    if (identity.type === 'symlink') {
      throw new Error(`Symbolic links or junctions are not allowed: ${entryPathname}`);
    }
    if (identity.type === 'directory') await syncImportedTree(root, entryPathname);
    else if (identity.type !== 'file') throw new Error(`Imported collection contains a special file: ${entryPathname}`);
  }
  await syncDirectory(directoryPathname);
  await assertPinnedCollectionRoot(root);
};

const removeImportedRoot = async (root, parentRoot) => {
  try {
    await fs.promises.lstat(root.logicalPath, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  await assertPinnedCollectionRoot(root);
  await assertPinnedCollectionRoot(parentRoot);
  await fs.promises.rm(root.logicalPath, { recursive: true, force: false, maxRetries: 3, retryDelay: 50 });
  await syncDirectory(parentRoot.realPath);
};

/**
 * Recursively find a unique folder name by appending incremental numbers.
 */
async function findUniqueFolderName(baseName, collectionLocation, counter = 0) {
  const folderName = counter === 0 ? baseName : `${baseName} - ${counter}`;
  const collectionPath = path.join(collectionLocation, sanitizeName(folderName));

  if (fs.existsSync(collectionPath)) {
    return findUniqueFolderName(baseName, collectionLocation, counter + 1);
  }

  return folderName;
}

/**
 * Import a collection. When skipOpenEvent is true, the returned authorization is
 * retained for the caller to reassert before emitting its deferred open event.
 */
async function importCollection(
  collection,
  collectionLocation,
  mainWindow,
  uniqueFolderName = null,
  format = DEFAULT_COLLECTION_FORMAT,
  options = {}
) {
  let collectionPath;
  let uid;
  let createdRoot = null;
  let parentRoot = null;
  let createdSession = false;
  let workspaceRegistration = null;

  try {
    if (!collection || typeof collection !== 'object' || Array.isArray(collection)) {
      throw new Error('Imported collection must be an object');
    }
    if (typeof collection.name !== 'string' || !collection.name) {
      throw new Error('Imported collection name is required');
    }
    if (!['bru', 'yml'].includes(format)) throw new Error(`Invalid format: ${format}`);
    const eventOptions = buildCollectionOpenedOptions(options);
    const folderName = sanitizeName(uniqueFolderName || collection.name);
    if (!folderName || !validateName(folderName) || folderName !== path.basename(folderName)) {
      throw new Error('Imported collection folder name is invalid');
    }

    parentRoot = await pinCollectionRoot(collectionLocation);
    collectionPath = path.join(parentRoot.logicalPath, folderName);
    const realCollectionPath = path.join(parentRoot.realPath, folderName);
    await assertPinnedCollectionRoot(parentRoot);
    await fs.promises.mkdir(realCollectionPath);
    createdRoot = await pinCollectionRoot(collectionPath);
    await syncDirectory(parentRoot.realPath);
    await assertPinnedCollectionRoot(parentRoot);

    const getBrunoConfig = () => {
      const brunoConfig = collection.brunoConfig
        ? { ...collection.brunoConfig }
        : {
            name: collection.name,
            type: 'collection',
            ignore: ['node_modules', '.git']
          };
      if (!brunoConfig || typeof brunoConfig !== 'object' || Array.isArray(brunoConfig)) {
        throw new Error('Imported collection config must be an object');
      }
      if (brunoConfig.proxy) brunoConfig.proxy = transformProxyConfig(brunoConfig.proxy);
      return brunoConfig;
    };

    const brunoConfig = getBrunoConfig();
    if (format === 'yml') {
      brunoConfig.opencollection = '1.0.0';
      const collectionContent = await stringifyCollection(collection.root, brunoConfig, { format });
      await writeDurableFile(createdRoot, path.join(collectionPath, 'opencollection.yml'), collectionContent);
    } else {
      const bruJsonConfig = { ...brunoConfig, version: '1' };
      if (brunoConfig.version) bruJsonConfig.collectionVersion = brunoConfig.version;
      else delete bruJsonConfig.collectionVersion;
      await writeDurableFile(
        createdRoot,
        path.join(collectionPath, 'bruno.json'),
        await stringifyJson(bruJsonConfig)
      );
      await writeDurableFile(
        createdRoot,
        path.join(collectionPath, 'collection.bru'),
        await stringifyCollection(collection.root, brunoConfig, { format })
      );
    }

    const parseCollectionItems = async (items = [], currentPath) => {
      if (!Array.isArray(items)) throw new Error('Imported collection items must be an array');
      for (const item of items) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          throw new Error('Imported collection contains an invalid item');
        }
        if (['http-request', 'graphql-request', 'grpc-request'].includes(item.type)) {
          const filename = sanitizeName(item.filename || `${item.name}.${format}`);
          if (!filename || !validateName(filename)) throw new Error('Imported request filename is invalid');
          await writeDurableFile(
            createdRoot,
            path.join(currentPath, filename),
            await stringifyRequestViaWorker(item, { format })
          );
        } else if (item.type === 'folder') {
          const folder = sanitizeName(item.filename || item.name);
          if (!folder || !validateName(folder)) throw new Error('Imported folder name is invalid');
          const folderPath = path.join(currentPath, folder);
          await createImportDirectory(createdRoot, folderPath);
          if (item.root?.meta?.name) {
            const folderRoot = {
              ...item.root,
              meta: { ...item.root.meta, seq: item.seq }
            };
            await writeDurableFile(
              createdRoot,
              path.join(folderPath, `folder.${format}`),
              await stringifyFolder(folderRoot, { format })
            );
          }
          if (item.items?.length) await parseCollectionItems(item.items, folderPath);
        } else if (item.type === 'js') {
          const filename = sanitizeName(item.filename || `${item.name}.js`);
          if (!filename || !validateName(filename) || typeof item.fileContent !== 'string') {
            throw new Error('Imported script file is invalid');
          }
          await writeDurableFile(createdRoot, path.join(currentPath, filename), item.fileContent);
        } else {
          throw new Error(`Unsupported imported item type: ${item.type}`);
        }
      }
    };

    const parseEnvironments = async (environments = []) => {
      if (!Array.isArray(environments)) throw new Error('Imported collection environments must be an array');
      const environmentPath = path.join(collectionPath, 'environments');
      await createImportDirectory(createdRoot, environmentPath);
      for (const environment of environments) {
        if (!environment || typeof environment !== 'object' || typeof environment.name !== 'string') {
          throw new Error('Imported environment is invalid');
        }
        const filename = sanitizeName(`${environment.name}.${format}`);
        if (!filename || !validateName(filename)) throw new Error('Imported environment filename is invalid');
        await writeDurableFile(
          createdRoot,
          path.join(environmentPath, filename),
          await stringifyEnvironment(environment, { format })
        );
      }
    };

    await parseCollectionItems(collection.items || [], collectionPath);
    await parseEnvironments(collection.environments || []);
    await syncImportedTree(createdRoot);
    await assertPinnedCollectionRoot(parentRoot);

    // Recovery and all durable writes precede authorization and every disk read
    // used to construct the renderer payload.
    await recoverCollectionBeforeRead(mainWindow, collectionPath);
    await assertPinnedCollectionRoot(createdRoot);
    uid = generateCollectionUid(collectionPath);
    const existingSession = getCollectionSession(uid);
    authorizeCollectionSession(collectionPath, uid);
    createdSession = !existingSession;
    const authorizedRoot = await pinCollectionRoot(collectionPath);
    if (!samePath(authorizedRoot.realPath, createdRoot.realPath)
      || !sameEntryIdentity(authorizedRoot.identity, createdRoot.identity)) {
      throw new Error('Imported collection root changed before authorization');
    }
    await assertPinnedCollectionRoot(authorizedRoot, uid);
    workspaceRegistration = await prepareCollectionWorkspace(uid, authorizedRoot, eventOptions);

    const { size, filesCount } = await getPinnedCollectionStats(authorizedRoot);
    brunoConfig.size = size;
    brunoConfig.filesCount = filesCount;

    if (!options.skipOpenEvent) {
      await emitCollectionOpened(
        mainWindow,
        collectionPath,
        uid,
        brunoConfig,
        eventOptions,
        authorizedRoot,
        workspaceRegistration
      );
    } else {
      await assertPinnedCollectionRoot(authorizedRoot, uid);
    }

    return {
      collectionPath,
      uid,
      brunoConfig,
      root: authorizedRoot,
      eventOptions,
      workspaceRegistration
    };
  } catch (error) {
    const cleanupErrors = [];
    if (workspaceRegistration && uid) {
      try {
        await rollbackCollectionWorkspace(uid, workspaceRegistration);
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
    }
    if (createdSession && uid) {
      try {
        unregisterCollectionSession(collectionPath, uid);
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
    }
    if (createdRoot && parentRoot) {
      try {
        await removeImportedRoot(createdRoot, parentRoot);
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
    }
    if (cleanupErrors.length) {
      throw new AggregateError(
        [error, ...cleanupErrors],
        'Collection import failed and rollback was incomplete'
      );
    }
    throw error;
  }
}

module.exports = {
  importCollection,
  findUniqueFolderName
};
