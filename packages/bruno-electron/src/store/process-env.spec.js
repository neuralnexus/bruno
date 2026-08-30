const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const store = require('./process-env');

describe('process environment capability portability', () => {
  let root;

  const createWorkspace = (name) => {
    const workspacePath = path.join(root, name);
    fs.mkdirSync(workspacePath);
    return workspacePath;
  };

  beforeEach(() => {
    store.resetProcessEnvStore();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bruno-process-env-portability-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    store.resetProcessEnvStore();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  it('enriches a path-only dotenv capability with its authoritative UID', () => {
    const workspacePath = createWorkspace('workspace');
    const observed = store.setWorkspaceDotEnvVars(workspacePath, { PORTABLE_ENV: 'available' });

    const authoritative = store.registerCollectionWorkspace('collection', {
      workspacePath,
      workspaceUid: 'workspace-uid'
    });

    expect(authoritative).toBe(observed);
    expect(observed.workspaceUid).toBe('workspace-uid');
    expect(store.createWorkspaceCapability({ workspaceUid: 'workspace-uid' })).toBe(observed);
    expect(store.resolveProcessEnvVars('collection', observed).PORTABLE_ENV).toBe('available');
  });

  it('rejects conflicting UIDs without merging distinct workspaces', () => {
    const firstPath = createWorkspace('first');
    const secondPath = createWorkspace('second');
    const capability = store.setWorkspaceDotEnvVars(firstPath, { WORKSPACE: 'first' });
    store.registerCollectionWorkspace('collection', {
      workspacePath: firstPath,
      workspaceUid: 'workspace-uid'
    });

    expect(() => store.createWorkspaceCapability({
      workspacePath: firstPath,
      workspaceUid: 'other-uid'
    })).toThrow('does not match');
    expect(() => store.createWorkspaceCapability({
      workspacePath: secondPath,
      workspaceUid: 'workspace-uid'
    })).toThrow('another identity');
    expect(capability.workspaceUid).toBe('workspace-uid');
  });

  it('rejects UID enrichment after the observed physical identity changes', () => {
    const workspacePath = createWorkspace('workspace');
    const canonicalPath = path.normalize(fs.realpathSync.native(workspacePath));
    const actualStatSync = fs.statSync;
    let reads = 0;
    jest.spyOn(fs, 'statSync').mockImplementation((pathname, options) => {
      const stats = actualStatSync(pathname, options);
      if (path.normalize(pathname) !== canonicalPath) return stats;
      reads += 1;
      return {
        dev: 7n,
        ino: reads === 1 ? 101n : 102n,
        isDirectory: () => stats.isDirectory()
      };
    });
    const observed = store.setWorkspaceDotEnvVars(workspacePath, { WORKSPACE: 'original' });

    expect(() => store.registerCollectionWorkspace('collection', {
      workspacePath,
      workspaceUid: 'workspace-uid'
    })).toThrow('changed');
    expect(observed.workspaceUid).toBeNull();
  });

  it.each([
    { identityKind: 'zero', dev: 0n, ino: 0n },
    { identityKind: 'unavailable', dev: undefined, ino: undefined }
  ])('keeps distinct workspaces separate with $identityKind physical identities', ({ dev, ino }) => {
    const firstPath = createWorkspace('first');
    const secondPath = createWorkspace('second');
    const actualStatSync = fs.statSync;
    jest.spyOn(fs, 'statSync').mockImplementation((pathname, options) => {
      const stats = actualStatSync(pathname, options);
      return {
        dev,
        ino,
        isDirectory: () => stats.isDirectory()
      };
    });

    const first = store.createWorkspaceCapability(firstPath);
    const second = store.createWorkspaceCapability(secondPath);

    expect(second).not.toBe(first);
    expect(first.workspacePath).toBe(path.resolve(firstPath));
    expect(second.workspacePath).toBe(path.resolve(secondPath));
  });
});
