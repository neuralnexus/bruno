import { randomUUID } from 'node:crypto';
import {
  ElectronApplication,
  Page,
  expect,
  test as base
} from '../../../playwright';
import { buildCommonLocators } from './locators';
import { openWorkspaceMenu } from './title-bar';

type FsFaultMethod = 'open' | 'rename' | 'rm' | 'unlink';

type MainProcessFsFaultOptions = {
  method: FsFaultMethod;
  behavior: 'hold' | 'throw';
  argumentIndex?: number;
  pathEquals?: string;
  pathStartsWith?: string;
  pathIncludes?: string;
  pathEndsWith?: string;
  times?: number | 'always';
  errorMessage?: string;
  errorCode?: string;
};

type MainProcessFsFaultCall = {
  pathname: string;
};

export type MainProcessFsFaultController = {
  waitForCall: (options?: {
    timeout?: number;
  }) => Promise<MainProcessFsFaultCall[]>;
  calls: () => Promise<MainProcessFsFaultCall[]>;
  release: () => Promise<void>;
  restore: () => Promise<void>;
};

type InstallMainProcessFsFault = (
  app: ElectronApplication,
  options: MainProcessFsFaultOptions
) => Promise<MainProcessFsFaultController>;

type CollectionLifecycleFixtures = {
  installMainProcessFsFault: InstallMainProcessFsFault;
};

export const test = base.extend<CollectionLifecycleFixtures>({
  installMainProcessFsFault: async ({}, use) => {
    const restoreFaults: Array<() => Promise<void>> = [];

    await use(async (app, options) => {
      if (
        ![
          options.pathEquals,
          options.pathStartsWith,
          options.pathIncludes,
          options.pathEndsWith
        ].some(Boolean)
      ) {
        throw new Error(
          'A path matcher is required for a main-process filesystem fault'
        );
      }
      if (
        typeof options.times === 'number'
        && (!Number.isSafeInteger(options.times) || options.times < 1)
      ) {
        throw new Error(
          'Filesystem fault times must be a positive safe integer'
        );
      }

      const id = randomUUID();
      await app.evaluate(
        (_electron, { id, options }) => {
          const mainGlobal = globalThis as any;
          const registry: Map<string, any>
            = mainGlobal.__brunoCollectionLifecycleFsFaults
              || (mainGlobal.__brunoCollectionLifecycleFsFaults = new Map());
          const fs = (process as any).getBuiltinModule('node:fs');
          const path = (process as any).getBuiltinModule('node:path');
          const promiseApi = fs.promises as Record<
            string,
            (...args: any[]) => Promise<any>
          >;
          const original = promiseApi[options.method];
          if (typeof original !== 'function') {
            throw new Error(
              `Unsupported filesystem fault method: ${options.method}`
            );
          }

          let releaseGate!: () => void;
          const gate = new Promise<void>((resolve) => {
            releaseGate = resolve;
          });
          const state = {
            calls: [] as MainProcessFsFaultCall[],
            gate,
            method: options.method,
            original,
            releaseGate,
            remaining: options.times === 'always' ? null : options.times ?? 1,
            wrapper: null as ((...args: any[]) => Promise<any>) | null
          };

          const normalizePath = (pathname: string) => {
            const normalized = path.normalize(pathname);
            return process.platform === 'win32'
              ? normalized.toLowerCase()
              : normalized;
          };
          const matchers = {
            equals: options.pathEquals && normalizePath(options.pathEquals),
            startsWith: options.pathStartsWith
              && normalizePath(options.pathStartsWith),
            includes: options.pathIncludes && normalizePath(options.pathIncludes),
            endsWith: options.pathEndsWith && normalizePath(options.pathEndsWith)
          };
          const matchesPath = (pathname: string) => {
            const normalized = normalizePath(pathname);
            return (!matchers.equals || normalized === matchers.equals)
              && (!matchers.startsWith
                || normalized.startsWith(matchers.startsWith))
              && (!matchers.includes || normalized.includes(matchers.includes))
              && (!matchers.endsWith || normalized.endsWith(matchers.endsWith));
          };

          state.wrapper = async (...args: any[]) => {
            const candidate = args[options.argumentIndex ?? 0];
            const pathname
              = typeof candidate === 'string' ? candidate : String(candidate);
            const canTrigger = state.remaining === null || state.remaining > 0;
            if (!canTrigger || !matchesPath(pathname)) {
              return state.original.apply(promiseApi, args);
            }

            state.calls.push({ pathname });
            if (state.remaining !== null) state.remaining -= 1;

            if (options.behavior === 'throw') {
              const error = new Error(
                options.errorMessage || 'Injected filesystem failure'
              ) as Error & { code?: string };
              if (options.errorCode) error.code = options.errorCode;
              throw error;
            }

            await state.gate;
            return state.original.apply(promiseApi, args);
          };

          promiseApi[options.method] = state.wrapper;
          registry.set(id, state);
        },
        { id, options }
      );

      let restored = false;
      const readCalls = () =>
        app.evaluate((_electron, id) => {
          const registry: Map<string, any> | undefined = (globalThis as any)
            .__brunoCollectionLifecycleFsFaults;
          return [...(registry?.get(id)?.calls || [])];
        }, id);
      const restore = async () => {
        if (restored) return;
        restored = true;
        await app.evaluate((_electron, id) => {
          const mainGlobal = globalThis as any;
          const registry: Map<string, any> | undefined
            = mainGlobal.__brunoCollectionLifecycleFsFaults;
          const state = registry?.get(id);
          if (!state) return;
          const fs = (process as any).getBuiltinModule('node:fs');
          state.releaseGate();
          if (fs.promises[state.method] === state.wrapper) {
            fs.promises[state.method] = state.original;
          } else if (fs.promises) {
            // A test should not stack faults for the same method, but always put back
            // the function this controller replaced when it is the active wrapper.
            for (const method of ['open', 'rename', 'rm', 'unlink']) {
              if (fs.promises[method] === state.wrapper)
                fs.promises[method] = state.original;
            }
          }
          registry?.delete(id);
        }, id);
      };

      restoreFaults.push(() => restore().catch(() => {}));

      return {
        waitForCall: async ({ timeout = 15_000 } = {}) => {
          await expect
            .poll(async () => (await readCalls()).length, {
              message: `${options.method} filesystem fault was not reached`,
              timeout
            })
            .toBeGreaterThan(0);
          return readCalls();
        },
        calls: readCalls,
        release: async () => {
          await app.evaluate((_electron, id) => {
            const registry: Map<string, any> | undefined = (globalThis as any)
              .__brunoCollectionLifecycleFsFaults;
            registry?.get(id)?.releaseGate();
          }, id);
        },
        restore
      };
    });

    await Promise.allSettled(
      restoreFaults.reverse().map((restore) => restore())
    );
  }
});

export const openWorkspaceFromPath = async (
  app: ElectronApplication,
  page: Page,
  workspacePath: string,
  workspaceName: string
) => {
  const patchId = randomUUID();
  await app.evaluate(
    ({ dialog }, { patchId, workspacePath }) => {
      const mainGlobal = globalThis as any;
      const registry: Map<string, any>
        = mainGlobal.__brunoCollectionLifecycleDialogs
          || (mainGlobal.__brunoCollectionLifecycleDialogs = new Map());
      const original = dialog.showOpenDialog;
      const restore = () => {
        const patch = registry.get(patchId);
        if (patch && dialog.showOpenDialog === patch.wrapper)
          dialog.showOpenDialog = original;
        registry.delete(patchId);
      };
      const wrapper = async () => {
        restore();
        return { canceled: false, filePaths: [workspacePath] };
      };
      registry.set(patchId, { wrapper, original });
      dialog.showOpenDialog = wrapper as typeof dialog.showOpenDialog;
    },
    { patchId, workspacePath }
  );

  try {
    const locators = buildCommonLocators(page);
    const completionToast = locators.toast.byMessage(
      'Workspace opened successfully'
    );
    await expect(completionToast).toHaveCount(0, { timeout: 15_000 });
    await openWorkspaceMenu(page);
    await locators.dropdown.item('Open workspace').click();
    await expect(completionToast).toBeVisible({ timeout: 30_000 });
    await expect(locators.titleBar.activeWorkspaceName()).toHaveText(workspaceName, {
      timeout: 15_000
    });
  } finally {
    await app
      .evaluate(({ dialog }, patchId) => {
        const registry: Map<string, any> | undefined = (globalThis as any)
          .__brunoCollectionLifecycleDialogs;
        const patch = registry?.get(patchId);
        if (patch && dialog.showOpenDialog === patch.wrapper)
          dialog.showOpenDialog = patch.original;
        registry?.delete(patchId);
      }, patchId)
      .catch(() => {});
  }
};

export const beginCollectionRemoval = async (
  page: Page,
  collectionName: string
) => {
  const locators = buildCommonLocators(page);
  await locators.sidebar.collection(collectionName).hover();
  await locators.actions.collectionActions(collectionName).click();
  await locators.dropdown.item('Remove').click();
  const modal = locators.modal.byTitle('Remove Collection');
  await expect(modal).toBeVisible();
  await modal.getByRole('button', { name: 'Remove', exact: true }).click();
  return modal;
};

export const beginCollectionDeletion = async (
  page: Page,
  collectionName: string
) => {
  const locators = buildCommonLocators(page);
  await locators.workspaceOverview.collectionCardMenu(collectionName).click();
  await locators.workspaceOverview
    .collectionCardMenuItems(collectionName)
    .getByText('Delete', { exact: true })
    .click();
  const modal = locators.modal.byTitle('Delete Collection');
  await expect(modal).toBeVisible();
  await modal.getByPlaceholder('delete').fill('delete');
  await modal.getByRole('button', { name: 'Delete', exact: true }).click();
  return modal;
};

export type PendingWorkspaceDeletion = {
  recoveryId: string;
  phase: string;
  retryable: boolean;
  collectionPath: string;
};

export const getPendingWorkspaceDeletions = (
  page: Page
): Promise<PendingWorkspaceDeletion[]> =>
  page.evaluate(() =>
    (window as any).ipcRenderer.invoke(
      'renderer:get-pending-workspace-deletions'
    )
  );
