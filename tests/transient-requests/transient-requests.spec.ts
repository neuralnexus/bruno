import { test, expect } from '../../playwright';
import {
  closeAllCollections,
  closeAllTabs,
  clickResponseAction,
  createCollection,
  createFolder,
  createTransientRequest,
  expandFolder,
  fillRequestUrl,
  saveTransientViaModal,
  sendRequest
} from '../utils/page';
import { buildCommonLocators } from '../utils/page/locators';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  createTransientRequestViaIpc,
  deleteTransientRequestsViaIpc,
  findTransientRootForCollection,
  getElectronUserDataPath
} from './helpers';

const saveShortcut = process.platform === 'darwin' ? 'Meta+s' : 'Control+s';
const COLLECTION_NAME = 'transient-requests-test';
const SAVE_FOLDER_NAME = 'Saved Requests';

test.describe('Transient Requests', () => {
  let locators: ReturnType<typeof buildCommonLocators>;
  let collectionPath: string;

  test.beforeEach(async ({ page, createTmpDir }) => {
    locators = buildCommonLocators(page);

    const collectionLocation = await createTmpDir('transient-collection');
    collectionPath = path.join(collectionLocation, COLLECTION_NAME);
    await createCollection(page, COLLECTION_NAME, collectionLocation, 'bru');

    await test.step('Verify test collection is loaded', async () => {
      await expect(locators.sidebar.collection(COLLECTION_NAME)).toBeVisible();
      await locators.sidebar.collection(COLLECTION_NAME).click();
    });
  });

  test.afterEach(async ({ page }) => {
    if (!page.isClosed()) {
      await closeAllTabs(page);
      await closeAllCollections(page);
    }
  });

  test('Create transient HTTP request - should not appear in sidebar', async ({ page }) => {
    await test.step('Create transient HTTP request', async () => {
      await createTransientRequest(page, {
        requestType: 'HTTP'
      });
      await fillRequestUrl(page, 'http://localhost:8081/ping');
    });

    await test.step('Verify HTTP request tab is open', async () => {
      await expect(locators.tabs.activeRequestTabName()).toContainText('Untitled');
    });

    await test.step('Verify request is NOT in sidebar', async () => {
      // Click on the collection to ensure it's expanded
      await locators.sidebar.collection(COLLECTION_NAME).click();

      // Check that there are no requests in the collection
      // Transient requests should not appear in the sidebar
      await expect(locators.sidebar.itemRows()).toHaveCount(0);
    });
  });

  test('Transient IPC persists a safe bootstrap instead of renderer request data', async ({
    page,
    electronApp
  }) => {
    const secretMarkers = [
      'url-secret',
      'header-secret',
      'auth-secret',
      'body-secret',
      'script-secret',
      'variable-secret',
      'param-secret',
      'assertion-secret',
      'test-secret',
      'docs-secret'
    ];
    let targetPath!: string;
    let transientRoot!: string;

    try {
      await test.step('Forge a renderer payload containing secrets in every request section', async () => {
        const userDataPath = await getElectronUserDataPath(electronApp);
        const transientBase = path.join(userDataPath, 'tmp', 'transient');
        const roots = (await fs.promises.readdir(transientBase, { withFileTypes: true }))
          .filter((entry) => entry.isDirectory() && entry.name.startsWith('bruno-'));
        expect(roots.length).toBeGreaterThan(1);
        transientRoot = await findTransientRootForCollection(userDataPath, collectionPath);
        targetPath = path.join(transientRoot, 'Security Test.bru');
        await createTransientRequestViaIpc(page, targetPath, {
          uid: 'securitytestuid000001',
          type: 'http-request',
          name: 'Security Test',
          filename: 'Security Test',
          seq: 999,
          tags: [],
          examples: [],
          request: {
            method: 'POST',
            url: 'https://secret.example?token=url-secret',
            headers: [{ uid: 'securityheaderuid0001', name: 'Authorization', value: 'header-secret', enabled: true }],
            params: [{
              uid: 'securityparamuid00001',
              name: 'secret-param',
              value: 'param-secret',
              type: 'query',
              enabled: true
            }],
            body: {
              mode: 'json',
              json: '{"token":"body-secret"}',
              text: null,
              xml: null,
              sparql: null,
              multipartForm: [],
              formUrlEncoded: [],
              file: []
            },
            script: { req: 'console.log("script-secret")', res: null },
            vars: {
              req: [{ uid: 'securityvariable00001', name: 'token', value: 'variable-secret', enabled: true }],
              res: []
            },
            assertions: [{
              uid: 'securityassertion0001',
              name: 'res.body.assertion-secret',
              operator: 'eq',
              value: 'assertion-secret',
              enabled: true
            }],
            auth: { mode: 'bearer', bearer: { token: 'auth-secret' } },
            tests: 'test("test-secret", function () { expect(true).to.be.true; });',
            docs: 'docs-secret'
          },
          settings: {}
        });
      });

      await test.step('Verify only the safe bootstrap reached disk', async () => {
        const persistedContent = await fs.promises.readFile(targetPath, 'utf8');
        expect(persistedContent).toContain('https://example.invalid');
        for (const marker of secretMarkers) {
          expect(persistedContent).not.toContain(marker);
        }
      });
    } finally {
      if (targetPath && transientRoot && fs.existsSync(targetPath) && !page.isClosed()) {
        await test.step('Remove the forged request before continuing', async () => {
          const cleanup = await deleteTransientRequestsViaIpc(
            page,
            targetPath,
            transientRoot
          );
          expect(cleanup.errors).toEqual([]);
          expect(cleanup.deleted).toContain(targetPath);
        });
      }
    }
  });

  test('Create transient GraphQL request - should not appear in sidebar', async ({ page }) => {
    await test.step('Create transient GraphQL request', async () => {
      await createTransientRequest(page, {
        requestType: 'GraphQL'
      });
      await fillRequestUrl(page, 'https://api.example.com/graphql');
    });

    await test.step('Verify GraphQL request tab is open', async () => {
      await expect(locators.tabs.activeRequestTabName()).toContainText('Untitled');
    });

    await test.step('Verify request is NOT in sidebar', async () => {
      // Check that there are still no requests in the collection
      await expect(locators.sidebar.itemRows()).toHaveCount(0);
    });
  });

  test('Create transient gRPC request - should not appear in sidebar', async ({ page }) => {
    await test.step('Create transient gRPC request', async () => {
      await createTransientRequest(page, {
        requestType: 'gRPC'
      });
      await fillRequestUrl(page, 'grpc://localhost:50051');
    });

    await test.step('Verify gRPC request tab is open', async () => {
      await expect(locators.tabs.activeRequestTabName()).toContainText('Untitled');
    });

    await test.step('Verify request is NOT in sidebar', async () => {
      // Check that there are still no requests in the collection
      await expect(locators.sidebar.itemRows()).toHaveCount(0);
    });
  });

  test('Create transient WebSocket request - should not appear in sidebar', async ({ page }) => {
    await test.step('Create transient WebSocket request', async () => {
      await createTransientRequest(page, {
        requestType: 'WebSocket'
      });
      await fillRequestUrl(page, 'ws://localhost:8082');
    });

    await test.step('Verify WebSocket request tab is open', async () => {
      await expect(locators.tabs.activeRequestTabName()).toContainText('Untitled');
    });

    await test.step('Verify request is NOT in sidebar', async () => {
      // Check that there are still no requests in the collection
      await expect(locators.sidebar.itemRows()).toHaveCount(0);
    });
  });

  test('Save transient HTTP request - should appear in sidebar after save', async ({ page }) => {
    await test.step('Create the save target folder', async () => {
      await createFolder(page, SAVE_FOLDER_NAME, COLLECTION_NAME);
    });

    await test.step('Create transient HTTP request', async () => {
      await createTransientRequest(page, {
        requestType: 'HTTP'
      });
      await fillRequestUrl(page, 'http://localhost:8081/echo');
    });

    await test.step('Trigger save action using keyboard shortcut', async () => {
      await page.keyboard.press(saveShortcut);
    });

    await test.step('Fill in save dialog', async () => {
      await saveTransientViaModal(page, 'Saved HTTP Request', { folderName: SAVE_FOLDER_NAME });
    });

    await test.step('Verify saved request appears in sidebar', async () => {
      await expandFolder(page, SAVE_FOLDER_NAME);
      const savedRequest = locators.sidebar.request('Saved HTTP Request');
      await expect(savedRequest).toBeVisible();
    });

    await test.step('Cleanup: Delete the saved request', async () => {
      await locators.sidebar.request('Saved HTTP Request').hover();
      await locators.actions.collectionItemActions('Saved HTTP Request').click();
      await locators.dropdown.item('Delete').click();
      await locators.modal.button('Delete').click();
      await expect(locators.sidebar.request('Saved HTTP Request')).not.toBeVisible();
    });
  });

  test('Save transient GraphQL request - should appear in sidebar after save', async ({ page }) => {
    await test.step('Create the save target folder', async () => {
      await createFolder(page, SAVE_FOLDER_NAME, COLLECTION_NAME);
    });

    await test.step('Create transient GraphQL request', async () => {
      await createTransientRequest(page, {
        requestType: 'GraphQL'
      });
      await fillRequestUrl(page, 'https://api.example.com/graphql');
    });

    await test.step('Trigger save action using keyboard shortcut', async () => {
      await page.keyboard.press(saveShortcut);
    });

    await test.step('Fill in save dialog', async () => {
      await saveTransientViaModal(page, 'Saved GraphQL Request', { folderName: SAVE_FOLDER_NAME });
    });

    await test.step('Verify saved request appears in sidebar', async () => {
      await expandFolder(page, SAVE_FOLDER_NAME);
      const savedRequest = locators.sidebar.request('Saved GraphQL Request');
      await expect(savedRequest).toBeVisible();
    });

    await test.step('Cleanup: Delete the saved request', async () => {
      await locators.sidebar.request('Saved GraphQL Request').hover();
      await locators.actions.collectionItemActions('Saved GraphQL Request').click();
      await locators.dropdown.item('Delete').click();
      await locators.modal.button('Delete').click();
      await expect(locators.sidebar.request('Saved GraphQL Request')).not.toBeVisible();
    });
  });

  test('Send transient HTTP request - verify response', async ({ page, installFakeClipboard }) => {
    test.slow();
    const clipboard = await installFakeClipboard(page);

    await test.step('Create transient HTTP request', async () => {
      await createTransientRequest(page, {
        requestType: 'HTTP'
      });
      await fillRequestUrl(page, 'http://localhost:8081/ping');
    });

    await test.step('Send request and verify response', async () => {
      // Send request using the helper function
      await sendRequest(page, 200);

      // Copy response to clipboard and verify
      await clickResponseAction(page, 'response-copy-btn');
      await expect.poll(() => clipboard.copiedText().catch(() => null)).toBe('pong');
    });
  });
});
