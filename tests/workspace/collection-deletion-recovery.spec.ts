import fs from 'node:fs';
import path from 'node:path';
import { closeElectronApp, expect } from '../../playwright';
import {
  buildCommonLocators,
  goToWorkspaceOverview,
  waitForCollectionMount,
  waitForReadyPage
} from '../utils/page';
import {
  beginCollectionDeletion,
  getPendingWorkspaceDeletions,
  openWorkspaceFromPath,
  test
} from '../utils/page/collection-lifecycle';

const workspaceYml = (collectionPath: string) =>
  [
    'opencollection: 1.0.0',
    'info:',
    '  name: "Deletion Recovery"',
    '  type: workspace',
    'collections:',
    '  - name: "Journal Collection"',
    `    path: "${collectionPath.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`,
    'specs:',
    'docs: \'\'',
    ''
  ].join('\n');

test('restart completes a durable collection deletion journal', async ({
  createTmpDir,
  installMainProcessFsFault,
  launchElectronApp
}) => {
  test.setTimeout(90_000);
  const userDataPath = await createTmpDir(
    'collection-deletion-recovery-user-data'
  );
  const collectionParent = await createTmpDir(
    'collection-deletion-recovery-root'
  );
  const collectionPath = path.join(collectionParent, 'Journal Collection');
  const workspacePath = await createTmpDir(
    'collection-deletion-recovery-workspace'
  );
  await fs.promises.mkdir(collectionPath);
  await Promise.all([
    fs.promises.writeFile(
      path.join(collectionPath, 'bruno.json'),
      `${JSON.stringify(
        {
          version: '1',
          name: 'Journal Collection',
          type: 'collection'
        },
        null,
        2
      )}\n`
    ),
    fs.promises.writeFile(
      path.join(collectionPath, 'keep.bru'),
      [
        'meta {',
        '  name: Keep',
        '  type: http',
        '  seq: 1',
        '}',
        '',
        'get {',
        '  url: https://echo.usebruno.com',
        '  body: none',
        '  auth: none',
        '}',
        ''
      ].join('\n')
    ),
    fs.promises.writeFile(
      path.join(workspacePath, 'workspace.yml'),
      workspaceYml(collectionPath)
    )
  ]);

  const firstApp = await launchElectronApp({ userDataPath });
  let recoveryId = '';
  let quarantinePath = '';

  try {
    const page = await waitForReadyPage(firstApp);
    const locators = buildCommonLocators(page);

    await test.step('Open and mount the collection to authorize deletion', async () => {
      await openWorkspaceFromPath(
        firstApp,
        page,
        workspacePath,
        'Deletion Recovery'
      );
      await expect(
        locators.workspaceOverview.collectionCard('Journal Collection')
      ).toBeVisible({ timeout: 15_000 });
      await locators.workspaceOverview
        .collectionCard('Journal Collection')
        .click();
      await waitForCollectionMount(page, 'Journal Collection');
    });

    const tombstoneRemoval = await installMainProcessFsFault(firstApp, {
      method: 'rm',
      behavior: 'throw',
      pathStartsWith: path.join(collectionParent, '.bruno-delete-'),
      times: 'always',
      errorCode: 'EACCES',
      errorMessage: 'EACCES: injected tombstone lock'
    });

    await test.step('Commit deletion while keeping its quarantine on disk', async () => {
      await goToWorkspaceOverview(page);
      await expect(
        locators.workspaceOverview.collectionCard('Journal Collection')
      ).toBeVisible({ timeout: 15_000 });
      await beginCollectionDeletion(page, 'Journal Collection');
      await tombstoneRemoval.waitForCall();
      await expect(
        locators.toast.byMessage(
          /Collection removal committed; deletion recovery .* is required/
        )
      ).toBeVisible({ timeout: 15_000 });
    });

    await test.step('Verify a retryable durable journal exists before restart', async () => {
      const pending = await getPendingWorkspaceDeletions(page);
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({
        phase: 'config-committed',
        retryable: true,
        collectionPath
      });
      recoveryId = pending[0].recoveryId;
      quarantinePath = path.join(
        collectionParent,
        `.bruno-delete-${recoveryId}`
      );
      expect(fs.existsSync(collectionPath)).toBe(false);
      expect(fs.existsSync(quarantinePath)).toBe(true);
      expect(fs.existsSync(`${quarantinePath}.json`)).toBe(true);
      expect(
        fs.readFileSync(path.join(workspacePath, 'workspace.yml'), 'utf8')
      ).not.toContain('Journal Collection');
      await tombstoneRemoval.restore();
    });
  } finally {
    await closeElectronApp(firstApp);
  }

  const restartedApp = await launchElectronApp({ userDataPath });
  try {
    const restartedPage = await waitForReadyPage(restartedApp);
    const locators = buildCommonLocators(restartedPage);

    await test.step('Startup recovery deletes the quarantine and completes the journal', async () => {
      await expect(locators.titleBar.activeWorkspaceName()).toHaveText(
        'Deletion Recovery',
        { timeout: 15_000 }
      );
      await expect
        .poll(() => getPendingWorkspaceDeletions(restartedPage), {
          timeout: 15_000
        })
        .toEqual([]);
      expect(fs.existsSync(quarantinePath)).toBe(false);
      expect(fs.existsSync(`${quarantinePath}.json`)).toBe(false);
      const journal = JSON.parse(
        fs.readFileSync(
          path.join(userDataPath, 'workspace-reference-journal.json'),
          'utf8'
        )
      );
      expect(journal.deletions).toEqual({});
      await expect(
        locators.sidebar.collection('Journal Collection')
      ).toHaveCount(0);
    });
  } finally {
    await closeElectronApp(restartedApp);
  }
});
