const fs = require('node:fs');
const path = require('node:path');
const { app, ipcMain } = require('electron');
const { preferencesUtil, getPreferences, savePreferences } = require('../store/preferences');
const { importCollection, findUniqueFolderName } = require('./collection-import');
const { resolveDefaultLocation } = require('../utils/default-location');
const {
  emitCollectionOpened,
  pinCollectionRoot,
  rollbackCollectionWorkspace
} = require('./collections');
const {
  getCollectionSession,
  unregisterCollectionSession
} = require('../services/collection-session-registry');

let pendingSampleCollection = null;

// The import is already authorized. Retain and reassert that exact capability
// when workspaces become ready instead of authorizing whatever occupies its path.
ipcMain.on('main:workspaces-ready', async () => {
  const pending = pendingSampleCollection;
  pendingSampleCollection = null;
  if (!pending) return;

  const {
    mainWindow: win,
    collectionPath,
    uid,
    brunoConfig,
    eventOptions,
    workspaceRegistration
  } = pending;
  try {
    const root = pending.root || await pinCollectionRoot(collectionPath);
    await emitCollectionOpened(
      win,
      collectionPath,
      uid,
      brunoConfig,
      eventOptions || {
        silent: false,
        workspacePathname: null,
        workspaceUid: 'default',
        switchGeneration: null
      },
      root,
      workspaceRegistration
    );
  } catch (error) {
    const cleanupErrors = [];
    if (workspaceRegistration) {
      try {
        await rollbackCollectionWorkspace(uid, workspaceRegistration);
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
    }
    if (getCollectionSession(uid)) {
      try {
        unregisterCollectionSession(collectionPath, uid);
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
    }
    console.error(
      'Failed to emit the onboarding sample collection:',
      cleanupErrors.length
        ? new AggregateError([error, ...cleanupErrors], 'Onboarding authorization rollback was incomplete')
        : error
    );
  }
});

/**
 * Import sample collection for new users
 */
async function importSampleCollection(collectionLocation, mainWindow) {
  // Handle both development and production paths
  const sampleCollectionPath = app.isPackaged
    ? path.join(process.resourcesPath, 'data', 'sample-collection.json')
    : path.join(app.getAppPath(), 'resources', 'data', 'sample-collection.json');

  if (!fs.existsSync(sampleCollectionPath)) {
    throw new Error(`Sample collection file not found at: ${sampleCollectionPath}`);
  }

  const sampleCollectionData = fs.readFileSync(sampleCollectionPath, 'utf8');
  const sampleCollection = JSON.parse(sampleCollectionData);

  const collectionName = await findUniqueFolderName('Sample API Collection', collectionLocation);

  const collectionToImport = {
    ...sampleCollection,
    name: collectionName
  };

  try {
    const {
      collectionPath: createdPath,
      uid,
      brunoConfig,
      root,
      eventOptions,
      workspaceRegistration
    } = await importCollection(
      collectionToImport,
      collectionLocation,
      mainWindow,
      collectionName,
      undefined, // format - use default
      {
        skipOpenEvent: true,
        // Onboarding always originates in the default workspace; it must not be
        // inferred from whichever renderer workspace later happens to be active.
        workspaceUid: 'default'
      }
    );

    return { collectionPath: createdPath, uid, brunoConfig, root, eventOptions, workspaceRegistration };
  } catch (error) {
    console.error('Failed to import sample collection:', error);
    throw error;
  }
}

/**
 * Onboard new users by creating a sample collection.
 *
 * This also determines whether the welcome modal should be shown:
 * - Genuinely new users (no collections, no previous launch) → show welcome modal
 * - Existing users upgrading (have collections but no hasLaunchedBefore flag) → skip welcome modal
 *
 * Called directly from the renderer:ready IPC handler in preferences.js to ensure
 * preferences are set correctly before being sent to the renderer.
 */
async function onboardUser(mainWindow, lastOpenedCollections) {
  try {
    if (preferencesUtil.hasLaunchedBefore()) {
      return;
    }

    // Check if user already has collections — this indicates an existing user
    // upgrading to a version that introduced onboarding, not a genuinely new user
    const collections = lastOpenedCollections ? lastOpenedCollections.getAll() : [];
    const isExistingUser = collections.length > 0;

    if (isExistingUser) {
      // Existing user upgrading: mark as launched, don't show welcome modal
      // hasSeenWelcomeModal is intentionally NOT set here — it will be absent
      // from preferences, and the renderer defaults absent values to true (no modal)
      await preferencesUtil.markAsLaunched();
      return;
    }

    // Genuinely new user
    if (process.env.DISABLE_SAMPLE_COLLECTION_IMPORT !== 'true') {
      const collectionLocation = resolveDefaultLocation();
      const collectionInfo = await importSampleCollection(collectionLocation, mainWindow);

      // Store collection info to open after renderer is ready
      // The main:collection-opened event is deferred until workspaces are ready.
      pendingSampleCollection = { mainWindow, ...collectionInfo };
    }

    // Mark as launched and explicitly enable the welcome modal for new users.
    // lastSeenVersion is set here (not in the renderer) so it lands in the same
    // write as hasSeenWelcomeModal, avoids a race with the welcome-modal
    // dismissal save. New users only see future changelogs, not the current one.
    const preferences = getPreferences();
    preferences.onboarding = {
      ...preferences.onboarding,
      hasLaunchedBefore: true,
      hasSeenWelcomeModal: false,
      lastSeenVersion: app.getVersion()
    };
    await savePreferences(preferences);
  } catch (error) {
    console.error('Failed to handle onboarding:', error);
    // Still mark as launched to prevent retry on next startup
    await preferencesUtil.markAsLaunched();
  }
}

module.exports = onboardUser;
