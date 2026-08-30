const mockReadWorkspaceConfig = jest.fn((workspacePath, options) => {
  options.observeWorkspaceFile(workspacePath, 'workspace content');
  return { workspacePath };
});

jest.mock('../utils/workspace-config', () => ({
  readWorkspaceConfig: (...args) => mockReadWorkspaceConfig(...args)
}));

const { WorkspaceConfigCoordinator } = require('./workspace-config-coordinator');

describe('WorkspaceConfigCoordinator', () => {
  beforeEach(() => {
    mockReadWorkspaceConfig.mockClear();
  });

  test('observes operations until each registration is explicitly removed', () => {
    const coordinator = new WorkspaceConfigCoordinator();
    const first = jest.fn();
    const second = jest.fn();
    const unregisterFirst = coordinator.registerObserver(first);
    coordinator.registerObserver(second);

    expect(coordinator.readWorkspaceConfig('/workspace')).toEqual({ workspacePath: '/workspace' });
    expect(first).toHaveBeenCalledWith('/workspace', 'workspace content');
    expect(second).toHaveBeenCalledWith('/workspace', 'workspace content');

    expect(unregisterFirst()).toBe(true);
    expect(unregisterFirst()).toBe(false);
    coordinator.readWorkspaceConfig('/workspace');
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(2);
  });

  test('clears registrations on close and rejects new ones', () => {
    const coordinator = new WorkspaceConfigCoordinator();
    const observer = jest.fn();
    coordinator.registerObserver(observer);

    coordinator.close();
    coordinator.readWorkspaceConfig('/workspace');

    expect(observer).not.toHaveBeenCalled();
    expect(() => coordinator.registerObserver(jest.fn())).toThrow('Workspace config coordinator is closed');
  });

  test('requires observers to complete synchronously', () => {
    const coordinator = new WorkspaceConfigCoordinator();
    coordinator.registerObserver(async () => {});

    expect(() => coordinator.readWorkspaceConfig('/workspace'))
      .toThrow('Workspace config observer must complete synchronously');
  });
});
