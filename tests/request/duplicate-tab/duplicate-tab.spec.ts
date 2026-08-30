import fs from 'node:fs';
import path from 'node:path';
import { ElectronApplication, expect, Page, test } from '../../../playwright';
import {
  buildCommonLocators,
  buildGrpcCommonLocators,
  closeAllCollections,
  closeAllTabs,
  createCollection,
  createFolder,
  createTransientRequest,
  duplicateRequestTab,
  expandCollection,
  expandFolder,
  fillRequestUrl,
  getActiveRequestUrlState,
  getFileModeRaw,
  goToWorkspaceOverview,
  openCollectionFromPath,
  saveTransientViaModal,
  selectRequestPaneTab,
  sendRequestAndWaitForResponse,
  setFileModeRaw,
  switchToFileMode,
  switchToOpenTab,
  waitForCollectionMount
} from '../../utils/page';

type CollectionFormat = 'bru' | 'yml';

type ProtocolCase = {
  label: string;
  requestName: string;
};

const FORMATS: CollectionFormat[] = ['bru', 'yml'];
const PROTOCOLS: ProtocolCase[] = [
  { label: 'HTTP', requestName: 'HTTP Lookup' },
  { label: 'GraphQL', requestName: 'GraphQL Lookup' },
  { label: 'gRPC', requestName: 'gRPC Lookup' },
  { label: 'WebSocket', requestName: 'WebSocket Lookup' }
];
const FOLDER_NAME = 'Tenant Requests';
const SCRATCH_SAVE_FOLDER = 'Saved Requests';
const saveShortcut = process.platform === 'darwin' ? 'Meta+s' : 'Control+s';

const collectionName = (format: CollectionFormat) => `duplicate-tab-${format}`;
const extension = (format: CollectionFormat) => `.${format}`;

const openFixtureCollection = async (
  page: Page,
  electronApp: ElectronApplication,
  fixturePath: string,
  format: CollectionFormat
) => {
  await openCollectionFromPath(page, electronApp, path.join(fixturePath, format));
  await waitForCollectionMount(page, collectionName(format));
  await expandCollection(page, collectionName(format));
  await expandFolder(page, FOLDER_NAME);
};

const openFixtureRequest = async (page: Page, requestName: string) => {
  const locators = buildCommonLocators(page);
  await locators.sidebar.request(requestName).click();
  await expect(locators.tabs.activeRequestTab()).toContainText(requestName);
};

const assertProtocolPayload = async (page: Page, protocol: ProtocolCase) => {
  const locators = buildCommonLocators(page);

  if (protocol.label === 'HTTP') {
    await expect(locators.request.methodDropdown()).toContainText('GET');
    await selectRequestPaneTab(page, 'Headers');
    const headers = locators.table('request-headers-table').container();
    await expect(headers).toContainText('x-request-copy');
    await expect(headers).toContainText('retained');
  } else if (protocol.label === 'GraphQL') {
    await expect(locators.request.graphqlQueryEditor()).toContainText('query Tenant');
  } else if (protocol.label === 'gRPC') {
    await expect(buildGrpcCommonLocators(page).request.messagesContainer()).toContainText('tenant-1');
  } else {
    await expect(locators.websocket.message.editorCode(0)).toContainText('lookup');
  }
};

const assertActiveRequestUrl = async (page: Page, url: string) =>
  expect.poll(async () => (await getActiveRequestUrlState(page)).editorUrl).toBe(url);

const assertActiveHttpRequest = async (page: Page, requestName: string, url: string) => {
  await expect.poll(() => getActiveRequestUrlState(page)).toEqual({
    editorUrl: url,
    requestName,
    url
  });
};

const rawSaveCases: Record<CollectionFormat, { raw: string; expected: string }> = {
  bru: (() => {
    const raw = [
      'meta {',
      '\tname: HTTP Lookup  ',
      '  type: http',
      '  seq: 1',
      '}',
      '',
      'get {',
      '    url: http://localhost:8081/headers',
      '  body: none',
      '  auth: inherit',
      '}',
      '',
      'headers {',
      '  x-request-copy: retained',
      '}',
      '',
      'vars:pre-request {',
      '  request-marker: retained',
      '}',
      '',
      'script:pre-request {',
      '  // preserve this comment and fake name: untouched; seq: 999',
      '  req.setHeader(\'x-script-copy\', \'retained\');',
      '}',
      '',
      'assert {',
      '  res.status: eq 200',
      '}',
      '',
      'settings {',
      '  encodeUrl: true',
      '  timeout: 0',
      '  followRedirects: true',
      '  maxRedirects: 5',
      '}',
      ''
    ].join('\n');
    return {
      raw,
      expected: raw
        .replace('name: HTTP Lookup  ', 'name: Saved Raw BRU')
        .replace('seq: 1', 'seq: 5')
    };
  })(),
  yml: (() => {
    const raw = [
      '# preserve this leading comment',
      'info:',
      '  name: \'HTTP Lookup\' # preserve this inline comment',
      '  type: http',
      '  seq: 1',
      '  x-extension: keep-me',
      '',
      'http:',
      '  method: GET',
      '  url: \'http://localhost:8081/headers\'',
      '  auth: inherit',
      '  headers:',
      '    - name: x-request-copy',
      '      value: retained',
      '',
      'runtime:',
      '  variables:',
      '    - name: request-marker',
      '      value: retained',
      '  scripts:',
      '    - type: before-request',
      '      code: |-',
      '        req.setHeader(\'x-script-copy\', \'retained\');',
      '  assertions:',
      '    - expression: res.status',
      '      operator: eq',
      '      value: "200"',
      '',
      'settings:',
      '  encodeUrl: true',
      '  timeout: 0',
      '  followRedirects: true',
      '  maxRedirects: 5',
      '',
      'custom-extension:',
      '    spacing: stays',
      '',
      ''
    ].join('\n');
    return {
      raw,
      expected: raw
        .replace('name: \'HTTP Lookup\'', 'name: "Saved Raw YML"')
        .replace('seq: 1', 'seq: 5')
    };
  })()
};

test.describe('Duplicate request tab', () => {
  for (const format of FORMATS) {
    test.describe(`${format.toUpperCase()} collection`, () => {
      test.beforeEach(async ({ page, electronApp, collectionFixturePath }) => {
        if (!collectionFixturePath) throw new Error('Collection fixture was not found');
        await openFixtureCollection(page, electronApp, collectionFixturePath, format);
      });

      test.afterEach(async ({ page }) => {
        if (page && !page.isClosed()) {
          await closeAllTabs(page);
          await closeAllCollections(page);
        }
      });

      test('keeps duplicate tabs transient, inherited, and uniquely named', async ({ page, collectionFixturePath }) => {
        const locators = buildCommonLocators(page);
        const requestFolderPath = path.join(collectionFixturePath!, format, FOLDER_NAME);
        const persistedFilesBefore = fs.readdirSync(requestFolderPath).sort();
        const duplicateName = 'HTTP Lookup copy';

        await test.step('Duplicate a persisted folder request', async () => {
          await openFixtureRequest(page, 'HTTP Lookup');
          await duplicateRequestTab(page, 'HTTP Lookup');
        });

        await test.step('Keep the duplicate out of the collection tree and disk', async () => {
          await expect(locators.tabs.requestTabByName('HTTP Lookup')).toBeVisible();
          await expect(locators.tabs.requestTabByName(duplicateName)).toHaveAttribute('aria-selected', 'true');
          await expect(locators.sidebar.request(duplicateName)).toBeHidden();
          expect(fs.readdirSync(requestFolderPath).sort()).toEqual(persistedFilesBefore);
          await expect(locators.tabs.draftIndicator()).toBeVisible();
        });

        await test.step('Retain the source folder inheritance', async () => {
          await sendRequestAndWaitForResponse(page, 200);
          await expect(locators.response.body()).toContainText(/"x-duplicate-folder"\s*:\s*"retained"/);
        });

        await test.step('Use Save As and generate a unique repeated duplicate name', async () => {
          await page.keyboard.press(saveShortcut);
          await expect(locators.modal.byTitle('Save Request')).toBeVisible();
          await locators.modal.button('Cancel').click();
          await expect(locators.modal.byTitle('Save Request')).toBeHidden();

          await duplicateRequestTab(page, 'HTTP Lookup');
          await expect(locators.tabs.requestTabByName('HTTP Lookup copy (1)')).toHaveAttribute('aria-selected', 'true');
        });
      });

      for (const protocol of PROTOCOLS) {
        test(`${protocol.label} duplicate keeps independent drafts and completes Save As`, async ({
          page,
          collectionFixturePath
        }) => {
          const locators = buildCommonLocators(page);
          const duplicateName = `${protocol.requestName} copy`;
          const savedName = `Saved ${format.toUpperCase()} ${protocol.label}`;
          const sourceDraftUrl = `http://localhost:8081/${format}/${protocol.label.toLowerCase()}?draft=source`;
          const duplicateDraftUrl = `http://localhost:8081/${format}/${protocol.label.toLowerCase()}?draft=duplicate`;
          const sourcePath = path.join(
            collectionFixturePath!,
            format,
            FOLDER_NAME,
            `${protocol.requestName}${extension(format)}`
          );
          const savedPath = path.join(
            collectionFixturePath!,
            format,
            FOLDER_NAME,
            `${savedName}${extension(format)}`
          );
          const persistedSourceBefore = fs.readFileSync(sourcePath, 'utf8');

          await test.step(`Open the ${protocol.label} fixture and edit its draft`, async () => {
            await openFixtureRequest(page, protocol.requestName);
            await fillRequestUrl(page, sourceDraftUrl);
            await assertActiveRequestUrl(page, sourceDraftUrl);
            await expect(locators.tabs.draftIndicator()).toBeVisible();
          });

          await test.step('Duplicate the current draft and edit only the duplicate', async () => {
            await duplicateRequestTab(page, protocol.requestName);
            await expect(locators.tabs.requestTabByName(duplicateName)).toHaveAttribute('aria-selected', 'true');
            await assertActiveRequestUrl(page, sourceDraftUrl);
            await assertProtocolPayload(page, protocol);

            await fillRequestUrl(page, duplicateDraftUrl);
            await assertActiveRequestUrl(page, duplicateDraftUrl);
            await expect(locators.tabs.draftIndicator()).toBeVisible();
          });

          await test.step('Retain a separate draft in each tab', async () => {
            await switchToOpenTab(page, protocol.requestName);
            await assertActiveRequestUrl(page, sourceDraftUrl);

            await switchToOpenTab(page, duplicateName);
            await assertActiveRequestUrl(page, duplicateDraftUrl);
          });

          await test.step('Save the duplicate without changing the source request or draft', async () => {
            await page.keyboard.press(saveShortcut);
            await saveTransientViaModal(page, savedName, { folderName: FOLDER_NAME });

            await expect.poll(() => fs.existsSync(savedPath), { timeout: 10000 }).toBe(true);
            await expect(locators.sidebar.request(savedName)).toBeVisible({ timeout: 10000 });
            expect(fs.readFileSync(savedPath, 'utf8')).toContain(duplicateDraftUrl);
            expect(fs.readFileSync(savedPath, 'utf8')).not.toContain(sourceDraftUrl);
            expect(fs.readFileSync(sourcePath, 'utf8')).toBe(persistedSourceBefore);

            await switchToOpenTab(page, protocol.requestName);
            await assertActiveRequestUrl(page, sourceDraftUrl);
          });
        });
      }

      test('writes byte-exact same-format File Mode content during Save As', async ({ page, collectionFixturePath }) => {
        const locators = buildCommonLocators(page);
        const { raw, expected } = rawSaveCases[format];
        const savedName = `Saved Raw ${format.toUpperCase()}`;
        const savedPath = path.join(collectionFixturePath!, format, FOLDER_NAME, `${savedName}${extension(format)}`);

        await test.step('Duplicate authored raw content without normalizing it', async () => {
          await openFixtureRequest(page, 'HTTP Lookup');
          await switchToFileMode(page);
          await setFileModeRaw(page, raw);
          await expect(locators.tabs.draftIndicator()).toBeVisible();
          await expect.poll(() => getFileModeRaw(page)).toBe(raw);
          await duplicateRequestTab(page, 'HTTP Lookup');
          await switchToFileMode(page);
          expect(await getFileModeRaw(page)).toBe(raw);
        });

        await test.step('Save while patching only the required name and sequence tokens', async () => {
          await page.keyboard.press(saveShortcut);
          await saveTransientViaModal(page, savedName, { folderName: FOLDER_NAME });
          await expect.poll(() => fs.existsSync(savedPath), { timeout: 10000 }).toBe(true);
          await expect(locators.sidebar.request(savedName)).toBeVisible({ timeout: 10000 });
          expect(fs.readFileSync(savedPath, 'utf8')).toBe(expected);
        });
      });
    });
  }

  test('rejects an invalid copied YML raw draft without creating a request file', async ({
    page,
    electronApp,
    collectionFixturePath
  }) => {
    if (!collectionFixturePath) throw new Error('Collection fixture was not found');
    const locators = buildCommonLocators(page);
    const invalidRaw = [
      '# preserve this incomplete draft',
      'info:',
      '  name: HTTP Lookup',
      '  type: http',
      '  seq: 1',
      '',
      'http:',
      '  method: GET',
      '  headers: [',
      ''
    ].join('\n');
    const invalidRawForSave = `${invalidRaw}# remains invalid after revert\n`;

    try {
      await openFixtureCollection(page, electronApp, collectionFixturePath, 'yml');
      await openFixtureRequest(page, 'HTTP Lookup');

      await test.step('Copy the incomplete raw draft and retain it as the revert baseline', async () => {
        await switchToFileMode(page);
        await setFileModeRaw(page, invalidRaw);
        await duplicateRequestTab(page, 'HTTP Lookup');
        await switchToFileMode(page);
        await expect.poll(() => getFileModeRaw(page)).toBe(invalidRaw);

        await setFileModeRaw(page, invalidRawForSave);
        await locators.tabs.requestTabLabelByName('HTTP Lookup copy').click({
          button: 'right',
          position: { x: 5, y: 5 }
        });
        await locators.tabs.contextMenuItem('revert-changes').click();
        await expect.poll(() => getFileModeRaw(page)).toBe(invalidRaw);

        await setFileModeRaw(page, invalidRawForSave);
        await expect.poll(() => getFileModeRaw(page)).toBe(invalidRawForSave);
      });

      await test.step('Reject Save As without writing invalid content', async () => {
        await page.keyboard.press(saveShortcut);
        await saveTransientViaModal(page, 'Invalid Raw Copy', {
          folderName: FOLDER_NAME,
          waitForDismissal: false
        });
        await expect(locators.toast.byMessage(/Failed to save request/)).toBeVisible();
        expect(fs.existsSync(path.join(collectionFixturePath, 'yml', FOLDER_NAME, 'Invalid Raw Copy.yml'))).toBe(false);
        await locators.modal.button('Cancel').click();
      });
    } finally {
      if (!page.isClosed()) {
        await closeAllTabs(page);
        await closeAllCollections(page);
      }
    }
  });

  for (const format of FORMATS) {
    test(`Scratch duplicate keeps an independent draft and saves to ${format.toUpperCase()}`, async ({
      newPage: page,
      createTmpDir
    }) => {
      test.slow();
      const locators = buildCommonLocators(page);
      const targetName = `scratch-duplicate-${format}`;
      const targetLocation = await createTmpDir(targetName);
      const targetPath = path.join(targetLocation, targetName);
      const sourceUrl = `http://localhost:8081/scratch/${format}?draft=source`;
      const duplicateUrl = `http://localhost:8081/scratch/${format}?draft=duplicate`;
      const savedName = `Saved Scratch ${format.toUpperCase()}`;

      await test.step(`Create an isolated ${format.toUpperCase()} save target`, async () => {
        await goToWorkspaceOverview(page);
        await expect(
          locators.workspaceOverview.newTransientRequestButton()
        ).toBeVisible();
        await createCollection(page, targetName, targetLocation, format);
        await createFolder(page, SCRATCH_SAVE_FOLDER, targetName);
      });

      await test.step('Create a Scratch request from the workspace overview', async () => {
        await goToWorkspaceOverview(page);
        await expect(
          locators.workspaceOverview.newTransientRequestButton()
        ).toBeVisible();
        await createTransientRequest(page, { requestType: 'HTTP' });
        await fillRequestUrl(page, sourceUrl);
        await expect(locators.request.urlLine()).toHaveText(sourceUrl);
      });

      const sourceName = (await locators.tabs.activeRequestTabName().innerText()).trim();
      const duplicateName = `${sourceName} copy`;
      await assertActiveHttpRequest(page, sourceName, sourceUrl);

      await test.step('Duplicate and edit the Scratch draft independently', async () => {
        await duplicateRequestTab(page, sourceName);
        await expect.poll(async () => (await locators.tabs.activeRequestTabName().innerText()).trim(), {
          timeout: 15000
        }).toBe(duplicateName);
        await assertActiveHttpRequest(page, duplicateName, sourceUrl);

        await fillRequestUrl(page, duplicateUrl);
        await switchToOpenTab(page, sourceName);
        await assertActiveHttpRequest(page, sourceName, sourceUrl);
        await switchToOpenTab(page, duplicateName);
        await assertActiveHttpRequest(page, duplicateName, duplicateUrl);
      });

      await test.step(`Save the duplicate into the ${format.toUpperCase()} collection`, async () => {
        await page.keyboard.press(saveShortcut);
        await saveTransientViaModal(page, savedName, {
          collectionName: targetName,
          folderName: SCRATCH_SAVE_FOLDER
        });

        const savedPath = path.join(targetPath, SCRATCH_SAVE_FOLDER, `${savedName}${extension(format)}`);
        await expect.poll(() => fs.existsSync(savedPath), { timeout: 10000 }).toBe(true);
        expect(fs.readFileSync(savedPath, 'utf8')).toContain(duplicateUrl);
        await expect.poll(async () => (await locators.tabs.activeRequestTabName().innerText()).trim(), {
          timeout: 15000
        }).toBe(savedName);
        await assertActiveHttpRequest(page, savedName, duplicateUrl);

        await goToWorkspaceOverview(page);
        await switchToOpenTab(page, sourceName);
        await assertActiveHttpRequest(page, sourceName, sourceUrl);
      });

      await closeAllTabs(page);
      await closeAllCollections(page);
    });
  }
});
