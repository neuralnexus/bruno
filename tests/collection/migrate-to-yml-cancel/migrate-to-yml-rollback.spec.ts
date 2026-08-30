import fs from 'node:fs';
import path from 'node:path';
import { closeElectronApp, expect } from '../../../playwright';
import {
  buildCommonLocators,
  confirmMigration,
  openCollection,
  openMigrateToYmlModalFromOverview,
  waitForReadyPage
} from '../../utils/page';
import { test } from '../../utils/page/collection-lifecycle';

const listFilesRecursive = (directory: string, root = directory): string[] => {
  const files: string[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const pathname = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...listFilesRecursive(pathname, root));
    else files.push(path.relative(root, pathname));
  }
  return files.sort();
};

const snapshotFiles = (directory: string) =>
  Object.fromEntries(
    listFilesRecursive(directory).map((relativePath) => [
      relativePath,
      fs.readFileSync(path.join(directory, relativePath), 'utf8')
    ])
  );

test('failure after transaction start rolls migration back and restores the open collection', async ({
  collectionFixturePath,
  installMainProcessFsFault,
  launchElectronApp
}) => {
  test.setTimeout(90_000);
  const collectionPath = collectionFixturePath!;
  const app = await launchElectronApp({
    initUserDataPath: path.join(__dirname, 'init-user-data'),
    templateVars: { collectionPath }
  });

  try {
    const page = await waitForReadyPage(app);
    const locators = buildCommonLocators(page);

    await test.step('Open two request tabs before migration', async () => {
      await openCollection(page, 'migration-test');
      await locators.sidebar.request('ping').dblclick();
      await locators.sidebar.request('post-json').dblclick();
      await expect(locators.tabs.requestTab('ping')).toBeVisible();
      await expect(locators.tabs.requestTab('post-json')).toBeVisible();
    });
    const diskBefore = snapshotFiles(collectionPath);

    const sourceRemoval = await installMainProcessFsFault(app, {
      method: 'unlink',
      behavior: 'throw',
      pathEquals: path.join(collectionPath, 'ping.bru'),
      errorCode: 'EACCES',
      errorMessage: 'EACCES: injected migration source lock'
    });

    await test.step('Fail source removal after the migration transaction has published targets', async () => {
      await openMigrateToYmlModalFromOverview(page, 'migration-test');
      await confirmMigration(page);
      await sourceRemoval.waitForCall({ timeout: 30_000 });
      await expect(
        locators.toast.byMessage(
          /Migration failed:.*injected migration source lock/
        )
      ).toBeVisible({ timeout: 30_000 });
      await sourceRemoval.restore();
    });

    await test.step('Rollback restores the exact bru tree with no yml or transaction residue', async () => {
      await expect
        .poll(() => snapshotFiles(collectionPath), { timeout: 15_000 })
        .toEqual(diskBefore);
      expect(fs.existsSync(path.join(collectionPath, 'bruno.json'))).toBe(true);
      expect(
        fs.existsSync(path.join(collectionPath, 'opencollection.yml'))
      ).toBe(false);
      expect(
        listFilesRecursive(collectionPath).some((name) =>
          name.includes('.bruno-yml-')
        )
      ).toBe(false);
    });

    await test.step('The collection remounts and its pre-migration tabs remain available', async () => {
      await expect(locators.sidebar.collection('migration-test')).toBeVisible({
        timeout: 15_000
      });
      await locators.sidebar.collection('migration-test').click();
      await expect(locators.sidebar.request('ping')).toBeVisible({
        timeout: 15_000
      });
      const pingTab = locators.tabs.requestTabByName('ping');
      await expect(pingTab).toBeVisible();
      await expect(locators.tabs.requestTabByName('post-json')).toBeVisible();
      await pingTab.click({ position: { x: 8, y: 8 } });
      await expect(pingTab).toHaveAttribute('aria-selected', 'true');
      await expect(locators.request.urlInput()).toContainText('/ping');
    });
  } finally {
    await closeElectronApp(app);
  }
});
