import fs from 'node:fs';
import path from 'node:path';
import {
  closeElectronApp,
  type ElectronApplication,
  expect,
  test,
  waitForReadyPage
} from '../../playwright';
import {
  buildCommonLocators,
  closeAllCollections,
  createCollection,
  createTransientRequest,
  editCodeMirrorEditor,
  waitForCollectionMount
} from '../utils/page';
import {
  findTransientRootForCollection,
  isPathInside,
  pathsEqual,
  requestFilesInTransientRoot
} from './helpers';
import { crashElectronApp } from '../utils/electron';

test('relaunch removes a crash-orphaned transient root without restoring its tab or data', async ({
  createTmpDir,
  launchElectronApp
}) => {
  test.slow();
  const userDataPath = await createTmpDir('transient-crash-userdata');
  const collectionName = 'transient-crash-relaunch';
  const collectionLocation = await createTmpDir('transient-crash-collection');
  const collectionPath = path.join(collectionLocation, collectionName);
  const secretUrl = 'http://localhost:8081/crash-orphan?secret=renderer-only';
  const firstApp = await launchElectronApp({ userDataPath });
  let secondApp: ElectronApplication | undefined;
  let staleRoot!: string;
  let crashedTabName!: string;

  try {
    const firstPage = await waitForReadyPage(firstApp);
    const firstLocators = buildCommonLocators(firstPage);

    await test.step('Create an unsaved transient request in the first app session', async () => {
      await createCollection(firstPage, collectionName, collectionLocation, 'bru');
      await createTransientRequest(firstPage, { requestType: 'HTTP' });
      await editCodeMirrorEditor(firstPage, 'request-url', secretUrl);
      await expect(firstLocators.request.urlLine()).toHaveText(secretUrl);
      await expect(firstLocators.tabs.draftIndicator()).toBeVisible();

      crashedTabName = (await firstLocators.tabs.activeRequestTabName().innerText()).trim();
      staleRoot = await findTransientRootForCollection(userDataPath, collectionPath);
      const requestFiles = await requestFilesInTransientRoot(staleRoot);
      expect(requestFiles).toHaveLength(1);
      expect(await fs.promises.readFile(requestFiles[0], 'utf8')).not.toContain(secretUrl);
      await fs.promises.writeFile(path.join(staleRoot, 'crash-orphan-marker.txt'), 'orphaned transient data');
    });

    await test.step('Confirm the UI snapshot excludes the transient tab before crashing', async () => {
      const snapshotPath = path.join(userDataPath, 'ui-state-snapshot.json');
      await expect.poll(async () => {
        try {
          const snapshot = JSON.parse(await fs.promises.readFile(snapshotPath, 'utf8'));
          const collection = snapshot.collections?.find(
            (entry: { pathname?: string }) =>
              pathsEqual(entry.pathname, collectionPath)
          );
          return {
            foundCollection: Boolean(collection),
            transientTabs: collection?.tabs?.filter(
              (tab: { pathname?: string }) =>
                isPathInside(tab.pathname, staleRoot)
            ).length ?? -1
          };
        } catch {
          return { foundCollection: false, transientTabs: -1 };
        }
      }, { timeout: 10000 }).toEqual({ foundCollection: true, transientTabs: 0 });
    });

    await test.step('Crash the first session and leave its transient root orphaned', async () => {
      await crashElectronApp(firstApp);
      expect(fs.existsSync(staleRoot)).toBe(true);
      expect(fs.existsSync(path.join(staleRoot, 'crash-orphan-marker.txt'))).toBe(true);
    });

    await test.step('Relaunch with the same user data and clean the stale root', async () => {
      secondApp = await launchElectronApp({ userDataPath });
      const secondPage = await waitForReadyPage(secondApp);
      const secondLocators = buildCommonLocators(secondPage);

      await waitForCollectionMount(secondPage, collectionName);
      await expect.poll(() => fs.existsSync(staleRoot), { timeout: 10000 }).toBe(false);

      const replacementRoot = await findTransientRootForCollection(userDataPath, collectionPath);
      expect(pathsEqual(replacementRoot, staleRoot)).toBe(false);
      expect(await requestFilesInTransientRoot(replacementRoot)).toEqual([]);
      await expect(secondLocators.tabs.requestTabByName(crashedTabName)).toHaveCount(0);
      await expect(secondLocators.request.paneContaining(secretUrl)).toHaveCount(0);
      expect(fs.existsSync(path.join(collectionPath, `${crashedTabName}.bru`))).toBe(false);

      await closeAllCollections(secondPage);
    });
  } finally {
    await Promise.allSettled([
      closeElectronApp(firstApp),
      ...(secondApp ? [closeElectronApp(secondApp)] : [])
    ]);
  }
});
