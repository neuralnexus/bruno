import { expect, Page, test } from '../../../playwright';

export const buildTitleBarLocators = (page: Page) => ({
  homeButton: () => page.getByRole('button', { name: 'Home', exact: true }),
  workspaceMenuTrigger: () => page.getByTestId('workspace-menu'),
  workspaceMenu: () => page.getByTestId('workspace-menu-dropdown'),
  workspaceItem: (workspaceName: string) =>
    page.getByTestId('workspace-menu-dropdown').getByRole('menuitem').filter({
      has: page.getByText(workspaceName, { exact: true })
    }),
  activeWorkspaceName: () => page.getByTestId('workspace-name'),
  importWorkspaceOption: () => page.getByTestId('workspace-menu-import-workspace')
});

export const goToWorkspaceOverview = async (page: Page) => {
  await test.step('Navigate to workspace overview', async () => {
    await buildTitleBarLocators(page).homeButton().click();
  });
};

export const openWorkspaceMenu = async (page: Page) => {
  const titleBar = buildTitleBarLocators(page);
  if (!(await titleBar.workspaceMenu().isVisible())) {
    await titleBar.workspaceMenuTrigger().click();
  }
  await expect(titleBar.workspaceMenu()).toBeVisible({ timeout: 15_000 });
};

export const selectWorkspace = async (page: Page, workspaceName: string) => {
  await test.step(`Switch to workspace "${workspaceName}"`, async () => {
    const titleBar = buildTitleBarLocators(page);
    await openWorkspaceMenu(page);
    await titleBar.workspaceItem(workspaceName).click({ timeout: 15_000 });
    await expect(titleBar.activeWorkspaceName()).toHaveText(workspaceName, {
      timeout: 15_000
    });
  });
};

export const clickImportWorkspace = async (page: Page) => {
  const titleBar = buildTitleBarLocators(page);
  await test.step('Open workspace menu and click "Import workspace"', async () => {
    await openWorkspaceMenu(page);
    await titleBar.importWorkspaceOption().click();
  });
};
