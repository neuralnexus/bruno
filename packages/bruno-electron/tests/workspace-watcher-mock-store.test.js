jest.mock('chokidar', () => {
  const watchers = [];
  const watch = jest.fn((target) => {
    const handlers = {};
    const watcher = {
      target,
      on: jest.fn((event, handler) => {
        handlers[event] = handler;
        return watcher;
      }),
      close: jest.fn().mockResolvedValue(undefined),
      emit: (event, ...args) => handlers[event]?.(...args)
    };
    watchers.push(watcher);
    return watcher;
  });

  return { watch, __watchers: watchers, __reset: () => {
    watchers.length = 0; watch.mockClear();
  } };
});

jest.mock('../src/app/dotenv-watcher', () => ({
  addWorkspaceWatcher: jest.fn(),
  removeWorkspaceWatcher: jest.fn(),
  closeAll: jest.fn()
}));

jest.mock('@usebruno/filestore', () => {
  return {
    parseEnvironment: jest.fn(async () => ({ variables: [] }))
  };
});
jest.mock('@usebruno/common/utils', () => ({
  parseValueByDataType: (value) => value
}), { virtual: true });

jest.mock('../src/utils/workspace-config', () => ({
  getWorkspaceUid: () => 'workspace-1',
  normalizeWorkspaceConfig: (config) => config
}));

const fs = require('fs');
const os = require('os');
const path = require('path');
const chokidar = require('chokidar');
const { parseEnvironment } = require('@usebruno/filestore');
const dotEnvWatcher = require('../src/app/dotenv-watcher');
const WorkspaceWatcher = require('../src/app/workspace-watcher');

const flushPromises = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

describe('WorkspaceWatcher mock store', () => {
  let workspacePath;
  let win;
  let watcher;

  beforeEach(() => {
    chokidar.__reset();
    workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'bruno-ws-watch-'));
    fs.mkdirSync(path.join(workspacePath, 'mocks'), { recursive: true });
    fs.writeFileSync(path.join(workspacePath, 'workspace.yml'), 'name: Test\ntype: workspace\n');
    win = {
      isDestroyed: () => false,
      webContents: { send: jest.fn() }
    };
    watcher = new WorkspaceWatcher();
    dotEnvWatcher.addWorkspaceWatcher.mockReset();
    dotEnvWatcher.removeWorkspaceWatcher.mockReset().mockResolvedValue(undefined);
    dotEnvWatcher.closeAll.mockReset().mockResolvedValue(undefined);
    jest.useFakeTimers();
  });

  afterEach(async () => {
    await watcher.closeAllWatchers();
    jest.useRealTimers();
    fs.rmSync(workspacePath, { recursive: true, force: true });
  });

  it('watches mocks/mockserver.yml and emits store-updated on change', async () => {
    const setup = watcher.addWatcher(win, workspacePath);
    jest.advanceTimersByTime(100);
    await setup;

    const mockStorePath = path.join(workspacePath, 'mocks', 'mockserver.yml');
    const mockWatcher = chokidar.__watchers.find((item) => item.target === mockStorePath);
    expect(mockWatcher).toBeTruthy();

    mockWatcher.emit('change');
    await flushPromises();
    jest.advanceTimersByTime(150);
    await flushPromises();

    expect(win.webContents.send).toHaveBeenCalledWith(
      'main:mock-server-store-updated',
      workspacePath,
      'workspace-1'
    );
  });

  it('cancels delayed setup and returns a promise that prevents post-close installation', async () => {
    const setup = watcher.addWatcher(win, workspacePath);
    const cleanup = watcher.removeWatcher(workspacePath);

    expect(cleanup).toBeInstanceOf(Promise);
    await cleanup;
    await setup;
    jest.advanceTimersByTime(100);
    await flushPromises();

    expect(chokidar.watch).not.toHaveBeenCalled();
    expect(dotEnvWatcher.addWorkspaceWatcher).not.toHaveBeenCalled();
  });

  it('suppresses setup that was queued just before removal', async () => {
    const setup = watcher.addWatcher(win, workspacePath);
    jest.advanceTimersByTime(100);

    await watcher.removeWatcher(workspacePath);
    await setup;
    await flushPromises();

    expect(chokidar.watch).not.toHaveBeenCalled();
    expect(dotEnvWatcher.addWorkspaceWatcher).not.toHaveBeenCalled();
  });

  it('discards delayed setup when its window has already been destroyed', async () => {
    win.isDestroyed = () => true;
    const setup = watcher.addWatcher(win, workspacePath);

    jest.advanceTimersByTime(100);
    await setup;

    expect(chokidar.watch).not.toHaveBeenCalled();
    expect(dotEnvWatcher.addWorkspaceWatcher).not.toHaveBeenCalled();
    expect(watcher.generations.size).toBe(0);
  });

  it('drains an in-flight environment parse and suppresses its stale send', async () => {
    const environmentsPath = path.join(workspacePath, 'environments');
    const environmentPath = path.join(environmentsPath, 'local.yml');
    fs.mkdirSync(environmentsPath);
    fs.writeFileSync(environmentPath, 'variables: []');
    let resolveParse;
    let signalParseStarted;
    const parseStarted = new Promise((resolve) => {
      signalParseStarted = resolve;
    });
    parseEnvironment.mockImplementationOnce(() => {
      signalParseStarted();
      return new Promise((resolve) => {
        resolveParse = resolve;
      });
    });
    const setup = watcher.addWatcher(win, workspacePath);
    jest.advanceTimersByTime(100);
    await setup;
    const environmentWatcher = chokidar.__watchers.find(
      (item) => item.target === path.join(environmentsPath, '*.yml')
    );
    win.webContents.send.mockClear();

    environmentWatcher.emit('add', environmentPath);
    await parseStarted;
    const cleanup = watcher.removeWatcher(workspacePath);
    const settled = jest.fn();
    cleanup.then(settled, settled);
    await flushPromises();

    expect(settled).not.toHaveBeenCalled();
    resolveParse({ variables: [] });
    await cleanup;

    expect(win.webContents.send).not.toHaveBeenCalled();
  });

  it('retains failed handles, suppresses later events, and retries only failures', async () => {
    const setup = watcher.addWatcher(win, workspacePath);
    jest.advanceTimersByTime(100);
    await setup;
    const workspaceFilePath = path.join(workspacePath, 'workspace.yml');
    const primaryWatcher = chokidar.__watchers.find((item) => item.target === workspaceFilePath);
    const otherWatchers = chokidar.__watchers.filter((item) => item !== primaryWatcher);
    primaryWatcher.close
      .mockRejectedValueOnce(new Error('workspace close failed'))
      .mockResolvedValue(undefined);
    dotEnvWatcher.removeWorkspaceWatcher
      .mockRejectedValueOnce(new Error('dotenv close failed'))
      .mockResolvedValue(undefined);

    await expect(watcher.removeWatcher(workspacePath)).rejects.toThrow('Failed to remove workspace watcher');

    expect(watcher.watchers[workspacePath]).toBe(primaryWatcher);
    win.webContents.send.mockClear();
    primaryWatcher.emit('change');
    await flushPromises();
    expect(win.webContents.send).not.toHaveBeenCalled();

    await watcher.removeWatcher(workspacePath);

    expect(primaryWatcher.close).toHaveBeenCalledTimes(2);
    for (const closedWatcher of otherWatchers) {
      expect(closedWatcher.close).toHaveBeenCalledTimes(1);
    }
    expect(dotEnvWatcher.removeWorkspaceWatcher).toHaveBeenCalledTimes(2);
  });

  it('rejects closeAll while handles remain and retries only failed handles', async () => {
    const setup = watcher.addWatcher(win, workspacePath);
    jest.advanceTimersByTime(100);
    await setup;
    const workspaceFilePath = path.join(workspacePath, 'workspace.yml');
    const primaryWatcher = chokidar.__watchers.find((item) => item.target === workspaceFilePath);
    const otherWatchers = chokidar.__watchers.filter((item) => item !== primaryWatcher);
    primaryWatcher.close
      .mockRejectedValueOnce(new Error('workspace close failed'))
      .mockResolvedValue(undefined);
    dotEnvWatcher.closeAll
      .mockRejectedValueOnce(new Error('dotenv close failed'))
      .mockResolvedValue(undefined);

    await expect(watcher.closeAllWatchers()).rejects.toThrow('Failed to close all workspace watchers');

    expect(watcher.watchers[workspacePath]).toBe(primaryWatcher);
    await watcher.closeAllWatchers();

    expect(primaryWatcher.close).toHaveBeenCalledTimes(2);
    for (const closedWatcher of otherWatchers) {
      expect(closedWatcher.close).toHaveBeenCalledTimes(1);
    }
    expect(dotEnvWatcher.closeAll).toHaveBeenCalledTimes(2);
  });
});
