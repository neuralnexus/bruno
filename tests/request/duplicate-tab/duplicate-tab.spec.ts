import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '../../../playwright';
import {
  buildCommonLocators,
  buildGrpcCommonLocators,
  closeAllCollections,
  duplicateRequestTab,
  editCodeMirrorEditor,
  expandCollection,
  expandFolder,
  getFileModeRaw,
  openCollectionFromPath,
  saveTransientViaModal,
  sendRequestAndWaitForResponse,
  setFileModeRaw,
  switchToOpenTab,
  switchToFileMode,
  waitForCollectionMount
} from '../../utils/page';

const COLLECTION_NAME = 'duplicate-tab-test';
const FOLDER_NAME = 'Tenant Requests';
const REQUEST_NAME = 'Tenant Lookup';
const DUPLICATE_NAME = `${REQUEST_NAME} copy`;
const SECOND_DUPLICATE_NAME = `${DUPLICATE_NAME} (1)`;
const ORIGINAL_URL = 'http://localhost:8081/headers';
const saveShortcut = process.platform === 'darwin' ? 'Meta+s' : 'Control+s';

test.describe('Duplicate request tab', () => {
  let locators: ReturnType<typeof buildCommonLocators>;
  let grpcLocators: ReturnType<typeof buildGrpcCommonLocators>;

  test.beforeEach(async ({ page, electronApp, collectionFixturePath }) => {
    if (!collectionFixturePath) throw new Error('Collection fixture was not found');

    locators = buildCommonLocators(page);
    grpcLocators = buildGrpcCommonLocators(page);
    await openCollectionFromPath(page, electronApp, collectionFixturePath);
    await waitForCollectionMount(page, COLLECTION_NAME);
    await expandCollection(page, COLLECTION_NAME);
    await expandFolder(page, FOLDER_NAME);
    await locators.sidebar.request(REQUEST_NAME).click();
    await expect(locators.tabs.activeRequestTab()).toContainText(REQUEST_NAME);
  });

  test.afterEach(async ({ page }) => {
    if (!page.isClosed()) {
      await closeAllCollections(page);
    }
  });

  test('creates an independent unsaved tab without cloning the collection request', async ({ page, collectionFixturePath }) => {
    const requestFolderPath = path.join(collectionFixturePath!, FOLDER_NAME);
    const persistedFilesBefore = fs.readdirSync(requestFolderPath).sort();

    await test.step('Duplicate the preview request tab', async () => {
      await duplicateRequestTab(page, REQUEST_NAME);
    });

    await test.step('Keep both tabs and leave the collection tree unchanged', async () => {
      await expect(locators.tabs.requestTabByName(REQUEST_NAME)).toBeVisible();
      await expect(locators.tabs.requestTabByName(DUPLICATE_NAME)).toBeVisible();
      await expect(locators.tabs.requestTabByName(DUPLICATE_NAME)).toHaveAttribute('aria-selected', 'true');
      await expect(locators.sidebar.request(DUPLICATE_NAME)).toBeHidden();
      expect(fs.readdirSync(requestFolderPath).sort()).toEqual(persistedFilesBefore);
      await expect(locators.request.urlLine()).toContainText(ORIGINAL_URL);
      await expect(locators.tabs.draftIndicator()).toBeVisible();
    });

    await test.step('Retain the source folder inheritance', async () => {
      await sendRequestAndWaitForResponse(page, 200);
      await expect(locators.response.body()).toContainText(/"x-duplicate-folder"\s*:\s*"retained"/);
    });

    await test.step('Use the transient save flow for the duplicate', async () => {
      await page.keyboard.press(saveShortcut);
      await expect(locators.modal.byTitle('Save Request')).toBeVisible();
      await locators.modal.button('Cancel').click();
      await expect(locators.modal.byTitle('Save Request')).toBeHidden();
    });

    await test.step('Give repeated duplicates unique display names', async () => {
      await duplicateRequestTab(page, REQUEST_NAME);
      await expect(locators.tabs.requestTabByName(SECOND_DUPLICATE_NAME)).toHaveAttribute('aria-selected', 'true');
    });
  });

  test('copies current drafts and keeps later edits isolated between tabs', async ({ page, collectionFixturePath }) => {
    const sourceDraftUrl = 'http://localhost:8081/api/echo/everything?tenant=source-draft';
    const duplicateDraftUrl = 'http://localhost:8081/api/echo/everything?tenant=duplicate-draft';

    await test.step('Edit the source request before duplicating it', async () => {
      await editCodeMirrorEditor(page, 'request-url', sourceDraftUrl);
      await expect(locators.tabs.draftIndicator()).toBeVisible();
      await duplicateRequestTab(page, REQUEST_NAME);
      await expect(locators.tabs.requestTabByName(DUPLICATE_NAME)).toHaveAttribute('aria-selected', 'true');
      await expect(locators.request.urlLine()).toHaveText(sourceDraftUrl);
    });

    await test.step('Edit the duplicate independently', async () => {
      await editCodeMirrorEditor(page, 'request-url', duplicateDraftUrl);
      await expect(locators.request.urlLine()).toHaveText(duplicateDraftUrl);
      await expect(locators.tabs.draftIndicator()).toBeVisible();
    });

    await test.step('Retain each tab own draft', async () => {
      await switchToOpenTab(page, REQUEST_NAME);
      await expect(locators.request.urlLine()).toHaveText(sourceDraftUrl);

      await switchToOpenTab(page, DUPLICATE_NAME);
      await expect(locators.request.urlLine()).toHaveText(duplicateDraftUrl);
    });

    await test.step('Save the duplicate without losing its structured draft', async () => {
      await page.keyboard.press(saveShortcut);
      await saveTransientViaModal(page, 'Saved Tenant Lookup');
      await expect(locators.sidebar.request('Saved Tenant Lookup')).toBeVisible({ timeout: 10000 });
      await expect.poll(async () => locators.request.urlLine().textContent(), { timeout: 10000 }).toContain(duplicateDraftUrl);

      const savedContent = fs.readFileSync(path.join(collectionFixturePath!, 'Saved Tenant Lookup.yml'), 'utf8');
      expect(savedContent).toContain('seq: 2');
      expect(savedContent).toContain(duplicateDraftUrl);
      expect(savedContent).toContain('x-request-copy');
      expect(savedContent).toContain('request-marker');
      expect(savedContent).toContain('x-script-copy');
      expect(savedContent).toContain('res.status');
    });
  });

  test('copies byte-exact incomplete file-mode content', async ({ page, collectionFixturePath }) => {
    const rawDraft = [
      '# preserve this comment and spacing',
      'info:',
      '  name: Tenant Lookup',
      '  type: http',
      '  seq: 1',
      '',
      'custom-extension:',
      '    keep: exactly',
      '',
      'http:',
      '  method: GET',
      '  url: http://localhost:8081/headers',
      '  headers: [',
      ''
    ].join('\n');

    await test.step('Edit the source request in file mode', async () => {
      await switchToFileMode(page);
      await setFileModeRaw(page, rawDraft);
      expect(await getFileModeRaw(page)).toBe(rawDraft);
    });

    await test.step('Duplicate without parsing or normalizing the file-mode draft', async () => {
      await duplicateRequestTab(page, REQUEST_NAME);
      await expect(locators.tabs.requestTabByName(DUPLICATE_NAME)).toHaveAttribute('aria-selected', 'true');
      expect(await getFileModeRaw(page)).toBe(rawDraft);
    });

    await test.step('Keep the copied raw content as the duplicate baseline', async () => {
      await setFileModeRaw(page, `${rawDraft}# changed after duplication\n`);
      expect(await getFileModeRaw(page)).not.toBe(rawDraft);
      await locators.tabs.requestTabLabelByName(DUPLICATE_NAME).click({ button: 'right', position: { x: 5, y: 5 } });
      await locators.tabs.contextMenuItem('revert-changes').click();
      await expect.poll(() => getFileModeRaw(page)).toBe(rawDraft);
    });

    await test.step('Reject saving invalid raw without creating a request file', async () => {
      await page.keyboard.press(saveShortcut);
      await saveTransientViaModal(page, 'Invalid Raw Copy');
      await expect(locators.toast.byMessage(/Invalid request content/)).toBeVisible();
      expect(fs.existsSync(path.join(collectionFixturePath!, 'Invalid Raw Copy.yml'))).toBe(false);
      await locators.modal.button('Cancel').click();
    });
  });

  test('preserves valid same-format raw content when saving the duplicate', async ({ page, collectionFixturePath }) => {
    const rawDraft = [
      '# preserve this leading comment',
      'info:',
      `  name: 'Tenant Lookup' # preserve this inline comment`,
      '  type: http',
      '  seq: 1',
      '  x-extension: keep-me',
      '',
      'http:',
      '  method: GET',
      `  url: 'http://localhost:8081/headers'`,
      '  headers: []',
      '',
      'custom-extension:',
      '    spacing: stays',
      '',
      ''
    ].join('\n');
    const expectedSavedRaw = rawDraft
      .replace(`name: 'Tenant Lookup'`, 'name: "Saved Raw Lookup"')
      .replace('seq: 1', 'seq: 2');
    const savedPath = path.join(collectionFixturePath!, 'Saved Raw Lookup.yml');

    await test.step('Duplicate valid raw content in file mode', async () => {
      await switchToFileMode(page);
      await setFileModeRaw(page, rawDraft);
      await duplicateRequestTab(page, REQUEST_NAME);
      expect(await getFileModeRaw(page)).toBe(rawDraft);
    });

    await test.step('Save while changing only required metadata tokens', async () => {
      await locators.tabs.requestTabByName(DUPLICATE_NAME).click();
      await page.keyboard.press(saveShortcut);
      await saveTransientViaModal(page, 'Saved Raw Lookup');
      await expect.poll(() => fs.existsSync(savedPath), { timeout: 10000 }).toBe(true);
      await expect(locators.sidebar.request('Saved Raw Lookup')).toBeVisible({ timeout: 10000 });
      await expect(locators.tabs.requestTabByName(DUPLICATE_NAME)).toBeHidden();
      expect(fs.readFileSync(savedPath, 'utf8')).toBe(expectedSavedRaw);
    });
  });

  test('duplicates every supported request transport', async ({ page }) => {
    const requests = ['GraphQL Lookup', 'gRPC Lookup', 'WebSocket Lookup'];

    for (const requestName of requests) {
      await test.step(`Duplicate ${requestName}`, async () => {
        await locators.sidebar.request(requestName).click();
        await expect(locators.tabs.activeRequestTab()).toContainText(requestName);
        await duplicateRequestTab(page, requestName);
        await expect(locators.tabs.requestTabByName(`${requestName} copy`)).toHaveAttribute('aria-selected', 'true');

        if (requestName === 'GraphQL Lookup') {
          await expect(locators.request.urlLine()).toHaveText('http://localhost:8081/api/graphql');
          await expect(locators.request.graphqlQueryEditor()).toContainText('query Tenant');
        } else if (requestName === 'gRPC Lookup') {
          await expect(grpcLocators.request.messagesContainer()).toContainText('tenant-1');
        } else {
          await expect(locators.websocket.message.editorCode(0)).toContainText('lookup');
        }
      });
    }
  });
});
