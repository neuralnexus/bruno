import fs from 'node:fs';
import path from 'node:path';
import { closeElectronApp, expect } from '../../playwright';
import {
  buildCommonLocators,
  switchToOpenTab,
  switchWorkspace,
  waitForCollectionMount,
  waitForReadyPage
} from '../utils/page';
import {
  beginCollectionRemoval,
  openWorkspaceFromPath,
  test
} from '../utils/page/collection-lifecycle';

const COLLECTION_NAME = 'Shared Lifecycle';
const REQUEST_NAME = 'Shared Ping';

const collectionConfig = `${JSON.stringify(
  {
    version: '1',
    name: COLLECTION_NAME,
    type: 'collection'
  },
  null,
  2
)}\n`;

const requestFile = [
  'meta {',
  `  name: ${REQUEST_NAME}`,
  '  type: http',
  '  seq: 1',
  '}',
  '',
  'get {',
  '  url: https://echo.usebruno.com/ping',
  '  body: none',
  '  auth: none',
  '}',
  ''
].join('\n');

const workspaceYml = (name: string, collectionPath?: string) =>
  [
    'opencollection: 1.0.0',
    'info:',
    `  name: "${name}"`,
    '  type: workspace',
    ...(collectionPath
      ? [
          'collections:',
          `  - name: "${COLLECTION_NAME}"`,
          `    path: "${collectionPath
            .replace(/\\/g, '\\\\')
            .replace(/"/g, '\\"')}"`
        ]
      : ['collections:']),
    'specs:',
    'docs: \'\'',
    ''
  ].join('\n');

const createWorkspacePair = async (
  createTmpDir: (tag?: string) => Promise<string>,
  shared = true
) => {
  const collectionParent = await createTmpDir('collection-lifecycle-root');
  const collectionPath = path.join(collectionParent, COLLECTION_NAME);
  const workspaceAPath = await createTmpDir('collection-lifecycle-workspace-a');
  const workspaceBPath = await createTmpDir('collection-lifecycle-workspace-b');
  await fs.promises.mkdir(collectionPath);
  await Promise.all([
    fs.promises.writeFile(
      path.join(collectionPath, 'bruno.json'),
      collectionConfig
    ),
    fs.promises.writeFile(
      path.join(collectionPath, 'shared-ping.bru'),
      requestFile
    ),
    fs.promises.writeFile(
      path.join(workspaceAPath, 'workspace.yml'),
      workspaceYml('Lifecycle A', collectionPath)
    ),
    fs.promises.writeFile(
      path.join(workspaceBPath, 'workspace.yml'),
      workspaceYml('Lifecycle B', shared ? collectionPath : undefined)
    )
  ]);
  return { collectionParent, collectionPath, workspaceAPath, workspaceBPath };
};

test.describe('Collection lifecycle races across workspaces', () => {
  test('removal started in workspace A remounts a shared collection after switching to B', async ({
    createTmpDir,
    installMainProcessFsFault,
    launchElectronApp
  }) => {
    test.setTimeout(90_000);
    const userDataPath = await createTmpDir(
      'collection-removal-race-user-data'
    );
    const { collectionPath, workspaceAPath, workspaceBPath }
      = await createWorkspacePair(createTmpDir);
    const app = await launchElectronApp({ userDataPath });

    try {
      const page = await waitForReadyPage(app);
      const locators = buildCommonLocators(page);

      await test.step('Open both workspaces and persist a shared request tab in workspace B', async () => {
        await openWorkspaceFromPath(app, page, workspaceAPath, 'Lifecycle A');
        await expect(locators.sidebar.collection(COLLECTION_NAME)).toBeVisible({
          timeout: 15_000
        });
        await locators.sidebar.collection(COLLECTION_NAME).click();
        await waitForCollectionMount(page, COLLECTION_NAME);

        await openWorkspaceFromPath(app, page, workspaceBPath, 'Lifecycle B');
        await expect(locators.sidebar.collection(COLLECTION_NAME)).toBeVisible({
          timeout: 15_000
        });
        await locators.sidebar.collection(COLLECTION_NAME).click();
        await waitForCollectionMount(page, COLLECTION_NAME);
        await locators.sidebar.request(REQUEST_NAME).dblclick();
        await expect(locators.tabs.requestTab(REQUEST_NAME)).toBeVisible();

        await switchWorkspace(page, 'Lifecycle A');
        await expect(locators.sidebar.collection(COLLECTION_NAME)).toBeVisible({
          timeout: 15_000
        });
      });

      const configCommit = await installMainProcessFsFault(app, {
        method: 'rename',
        behavior: 'hold',
        argumentIndex: 1,
        pathEquals: path.join(workspaceAPath, 'workspace.yml')
      });

      await test.step('Start removing the collection and hold the workspace A config commit', async () => {
        await beginCollectionRemoval(page, COLLECTION_NAME);
        await configCommit.waitForCall();
      });

      await test.step('Switch to workspace B before the removal completes', async () => {
        const removalModal = locators.modal.byTitle('Remove Collection');
        await locators.modal.closeButton().click();
        await expect(removalModal).toBeHidden();
        await switchWorkspace(page, 'Lifecycle B');
      });

      await test.step('Complete removal and remount the still-shared collection in workspace B', async () => {
        await configCommit.release();
        await configCommit.restore();
        await expect(locators.modal.byTitle('Remove Collection')).toBeHidden({
          timeout: 15_000
        });
        await expect(locators.sidebar.collection(COLLECTION_NAME)).toBeVisible({
          timeout: 15_000
        });
        await waitForCollectionMount(page, COLLECTION_NAME);
        await expect(locators.tabs.requestTabByName(REQUEST_NAME)).toBeVisible();
        await switchToOpenTab(page, REQUEST_NAME);
      });

      await test.step('Only workspace A loses its reference and the shared files survive', async () => {
        const [workspaceA, workspaceB] = await Promise.all([
          fs.promises.readFile(
            path.join(workspaceAPath, 'workspace.yml'),
            'utf8'
          ),
          fs.promises.readFile(
            path.join(workspaceBPath, 'workspace.yml'),
            'utf8'
          )
        ]);
        expect(workspaceA).not.toContain(COLLECTION_NAME);
        expect(workspaceB).toContain(COLLECTION_NAME);
        expect(
          fs.existsSync(path.join(collectionPath, 'shared-ping.bru'))
        ).toBe(true);
      });
    } finally {
      await closeElectronApp(app);
    }
  });

  test('switching workspaces cancels an in-flight mount and removes its transient root', async ({
    createTmpDir,
    installMainProcessFsFault,
    launchElectronApp
  }) => {
    test.setTimeout(90_000);
    const userDataPath = await createTmpDir('collection-mount-race-user-data');
    const { workspaceAPath, workspaceBPath } = await createWorkspacePair(
      createTmpDir,
      false
    );
    const app = await launchElectronApp({ userDataPath });

    try {
      const page = await waitForReadyPage(app);
      const locators = buildCommonLocators(page);

      await test.step('Register the empty target workspace and return to workspace A', async () => {
        await openWorkspaceFromPath(app, page, workspaceBPath, 'Lifecycle B');
        await expect(locators.workspaceOverview.emptyCollectionsTitle()).toBeVisible({
          timeout: 15_000
        });
        await openWorkspaceFromPath(app, page, workspaceAPath, 'Lifecycle A');
        await expect(locators.sidebar.collection(COLLECTION_NAME)).toBeVisible({
          timeout: 15_000
        });
      });

      const metadataWrite = await installMainProcessFsFault(app, {
        method: 'open',
        behavior: 'hold',
        pathStartsWith: path.join(userDataPath, 'tmp', 'transient'),
        pathIncludes: `${path.sep}bruno-`,
        pathEndsWith: `${path.sep}metadata.json`
      });

      let transientRoot = '';
      await test.step('Suspend the collection mount while its transient metadata is created', async () => {
        await locators.sidebar.collection(COLLECTION_NAME).click();
        const calls = await metadataWrite.waitForCall();
        transientRoot = path.dirname(calls[0].pathname);
        expect(fs.existsSync(transientRoot)).toBe(true);
        await expect(locators.tabs.collectionSettingsTab()).toBeVisible();
      });

      await test.step('Switch to the empty workspace while the mount is pending', async () => {
        await switchWorkspace(page, 'Lifecycle B');
        await expect(locators.titleBar.activeWorkspaceName()).toHaveText(
          'Lifecycle B'
        );
        await expect(locators.sidebar.collection(COLLECTION_NAME)).toHaveCount(
          0
        );
      });

      await test.step('Release the stale mount and verify its UI and disk state are cleaned', async () => {
        await metadataWrite.release();
        await metadataWrite.restore();
        await expect
          .poll(() => fs.existsSync(transientRoot), {
            message: 'stale collection transient root should be removed',
            timeout: 15_000
          })
          .toBe(false);
        await expect(locators.tabs.requestTab(REQUEST_NAME)).toHaveCount(0);
        await expect(locators.tabs.collectionSettingsTab()).toHaveCount(0);
      });
    } finally {
      await closeElectronApp(app);
    }
  });
});
