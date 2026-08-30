import fs from 'node:fs';
import path from 'node:path';
import type { ElectronApplication, Page } from '../../playwright';

const normalizePathIdentity = (pathname: string) => {
  const normalized = path.resolve(pathname);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
};

export const pathsEqual = (left: string | undefined, right: string) =>
  typeof left === 'string'
  && normalizePathIdentity(left) === normalizePathIdentity(right);

export const isPathInside = (candidate: string | undefined, directory: string) => {
  if (typeof candidate !== 'string') return false;
  const relative = path.relative(
    normalizePathIdentity(directory),
    normalizePathIdentity(candidate)
  );
  return relative !== ''
    && relative !== '..'
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative);
};

const canonicalIdentity = async (pathname: string) =>
  normalizePathIdentity(await fs.promises.realpath(pathname));

export const getElectronUserDataPath = (app: ElectronApplication) =>
  app.evaluate(({ app }) => app.getPath('userData'));

export const createTransientRequestViaIpc = (
  page: Page,
  pathname: string,
  request: Record<string, unknown>
) =>
  page.evaluate(
    async ({ pathname, request }) => {
      await (window as any).ipcRenderer.invoke(
        'renderer:new-request',
        pathname,
        request
      );
    },
    { pathname, request }
  );

export const deleteTransientRequestsViaIpc = (
  page: Page,
  pathname: string,
  tempDirectory: string
): Promise<{ deleted: string[]; errors: unknown[] }> =>
  page.evaluate(
    ({ pathname, tempDirectory }) =>
      (window as any).ipcRenderer.invoke(
        'renderer:delete-transient-requests',
        [pathname],
        tempDirectory
      ),
    { pathname, tempDirectory }
  );

export const findTransientRootForCollection = async (userDataPath: string, collectionPath: string) => {
  const transientBase = path.join(userDataPath, 'tmp', 'transient');
  const collectionIdentity = await canonicalIdentity(collectionPath);
  const entries = await fs.promises.readdir(transientBase, { withFileTypes: true });
  const matches: string[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('bruno-')) continue;

    const root = path.join(transientBase, entry.name);
    try {
      const metadata = JSON.parse(await fs.promises.readFile(path.join(root, 'metadata.json'), 'utf8'));
      if (typeof metadata.collectionPath !== 'string') continue;
      if (await canonicalIdentity(metadata.collectionPath) === collectionIdentity) matches.push(root);
    } catch {
      // Scratch, quarantined, and concurrently removed roots are unrelated.
    }
  }

  if (matches.length !== 1) {
    throw new Error(`Expected one transient root for collection identity ${collectionIdentity}, found ${matches.length}`);
  }

  return matches[0];
};

export const requestFilesInTransientRoot = async (transientRoot: string) => {
  const entries = await fs.promises.readdir(transientRoot, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && /\.(?:bru|yml)$/.test(entry.name))
    .map((entry) => path.join(transientRoot, entry.name))
    .sort();
};
