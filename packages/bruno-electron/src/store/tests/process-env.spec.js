const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PROCESS_ENV_KEY = 'BRUNO_PROCESS_ENV_STORE_TEST';

describe('process environment workspace capabilities', () => {
  let root;
  let store;
  let previousProcessEnvValue;

  const createWorkspace = (name) => {
    const workspacePath = path.join(root, name);
    fs.mkdirSync(workspacePath);
    return workspacePath;
  };

  beforeEach(() => {
    jest.resetModules();
    store = require('../process-env');
    store.resetProcessEnvStore();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bruno-process-env-'));
    previousProcessEnvValue = process.env[PROCESS_ENV_KEY];
    process.env[PROCESS_ENV_KEY] = 'os';
  });

  afterEach(() => {
    jest.restoreAllMocks();
    store.resetProcessEnvStore();
    if (previousProcessEnvValue === undefined) {
      delete process.env[PROCESS_ENV_KEY];
    } else {
      process.env[PROCESS_ENV_KEY] = previousProcessEnvValue;
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  it('issues an immutable capability with canonical bigint filesystem identity', () => {
    const workspacePath = createWorkspace('workspace');
    const alternateSpelling = `${root}${path.sep}.${path.sep}workspace${path.sep}`;

    const capability = store.createWorkspaceCapability(alternateSpelling);
    const canonicalPath = path.normalize(fs.realpathSync.native(workspacePath));

    expect(capability).toEqual({
      type: 'path',
      workspaceUid: null,
      isDefault: false,
      workspacePath: path.resolve(workspacePath),
      canonicalPath: process.platform === 'win32' ? canonicalPath.toLowerCase() : canonicalPath,
      dev: expect.any(BigInt),
      ino: expect.any(BigInt)
    });
    expect(typeof capability.dev).toBe('bigint');
    expect(typeof capability.ino).toBe('bigint');
    expect(Object.isFrozen(capability)).toBe(true);
    expect(store.createWorkspaceCapability(workspacePath)).toBe(capability);
  });

  it('uses bigint dev and ino without losing precision', () => {
    const workspacePath = createWorkspace('workspace');
    const actualStatSync = fs.statSync;
    const inodes = [9007199254740992n, 9007199254740993n];
    let reads = 0;
    const statSpy = jest.spyOn(fs, 'statSync').mockImplementation((pathname, options) => {
      const stats = actualStatSync(pathname, options);
      const identity = {
        dev: 7n,
        ino: inodes[Math.min(reads, inodes.length - 1)],
        isDirectory: () => stats.isDirectory()
      };
      reads += 1;
      return identity;
    });

    const capability = store.createWorkspaceCapability(workspacePath);

    expect(capability.ino).toBe(inodes[0]);
    expect(() => store.registerCollectionWorkspace('collection', capability)).toThrow('changed');
    expect(statSpy).toHaveBeenCalledTimes(2);
    expect(statSpy.mock.calls.every(([, options]) => options?.bigint === true)).toBe(true);
  });

  it('rejects a workspace target that is not a directory', () => {
    const workspacePath = path.join(root, 'workspace.yml');
    fs.writeFileSync(workspacePath, 'not a directory');

    expect(() => store.createWorkspaceCapability(workspacePath)).toThrow('not a directory');
  });

  it('rejects a second logical path to the same physical workspace', () => {
    const workspacePath = createWorkspace('workspace');
    const aliasPath = path.join(root, 'workspace-alias');
    fs.symlinkSync(workspacePath, aliasPath, process.platform === 'win32' ? 'junction' : 'dir');

    store.createWorkspaceCapability(workspacePath);

    expect(() => store.createWorkspaceCapability(aliasPath)).toThrow('another path');
  });

  it('detects a registered symlink or junction that is retargeted', () => {
    const firstTarget = createWorkspace('first');
    const secondTarget = createWorkspace('second');
    const aliasPath = path.join(root, 'workspace');
    fs.symlinkSync(firstTarget, aliasPath, process.platform === 'win32' ? 'junction' : 'dir');
    const capability = store.registerCollectionWorkspace('collection', aliasPath);
    fs.unlinkSync(aliasPath);
    fs.symlinkSync(secondTarget, aliasPath, process.platform === 'win32' ? 'junction' : 'dir');

    expect(() => store.registerCollectionWorkspace('collection', aliasPath)).toThrow('changed');
    expect(() => store.selectCollectionWorkspace('collection', aliasPath)).toThrow('changed');
    expect(() => store.resolveProcessEnvVars('collection', capability)).toThrow('changed');
  });

  it('requires an explicit UID for pathless scratch identities and reuses one token', () => {
    const scratchCapability = store.createWorkspaceCapability({ workspaceUid: 'scratch-workspace' });

    expect(scratchCapability).toEqual({
      type: 'uid',
      workspaceUid: 'scratch-workspace',
      isDefault: false,
      workspacePath: null,
      canonicalPath: null,
      dev: null,
      ino: null
    });
    expect(Object.isFrozen(scratchCapability)).toBe(true);
    expect(store.createWorkspaceCapability({ workspaceUid: 'scratch-workspace' })).toBe(scratchCapability);
    expect(() => store.createWorkspaceCapability({})).toThrow('UID is required');
    expect(() => store.createWorkspaceCapability(path.join(root, 'missing'))).toThrow();
  });

  it('uses one explicit capability for the default workspace identity', () => {
    const defaultCapability = store.createWorkspaceCapability('default');

    expect(defaultCapability.isDefault).toBe(true);
    expect(defaultCapability.workspaceUid).toBe(store.DEFAULT_WORKSPACE_UID);
    expect(store.createWorkspaceCapability({ workspaceUid: 'default' })).toBe(defaultCapability);
    expect(store.createWorkspaceCapability({ workspacePath: 'default' })).toBe(defaultCapability);
  });

  it('binds an explicit UID and path to one capability without allowing identity replacement', () => {
    const firstPath = createWorkspace('first');
    const secondPath = createWorkspace('second');
    const capability = store.createWorkspaceCapability({
      workspacePath: firstPath,
      workspaceUid: 'workspace-uid'
    });

    expect(capability.workspaceUid).toBe('workspace-uid');
    expect(store.createWorkspaceCapability({ workspaceUid: 'workspace-uid' })).toBe(capability);
    expect(store.createWorkspaceCapability({
      workspacePath: firstPath,
      workspaceUid: 'workspace-uid'
    })).toBe(capability);
    expect(() => store.createWorkspaceCapability({
      workspacePath: secondPath,
      workspaceUid: 'workspace-uid'
    })).toThrow('another identity');
  });

  it('does not upgrade a previously issued UID-only capability to a path identity', () => {
    const workspacePath = createWorkspace('workspace');
    store.createWorkspaceCapability({ workspaceUid: 'workspace-uid' });

    expect(() => store.createWorkspaceCapability({
      workspacePath,
      workspaceUid: 'workspace-uid'
    })).toThrow('another identity');
  });

  it('never changes active context while registering memberships', () => {
    const firstPath = createWorkspace('first');
    const secondPath = createWorkspace('second');
    const firstCapability = store.setWorkspaceDotEnvVars(firstPath, { WORKSPACE: 'first' });
    store.setWorkspaceDotEnvVars(secondPath, { WORKSPACE: 'second' });

    store.registerCollectionWorkspace('collection', firstPath);
    expect(store.getCollectionWorkspace('collection')).toBeUndefined();

    store.selectCollectionWorkspace('collection', firstPath);
    store.registerCollectionWorkspace('collection', secondPath);

    expect(store.getCollectionWorkspace('collection')).toBe(firstCapability);
    expect(store.resolveProcessEnvVars('collection', firstCapability).WORKSPACE).toBe('first');
  });

  it('selects only registered capabilities', () => {
    const workspacePath = createWorkspace('workspace');
    const otherPath = createWorkspace('other');
    const capability = store.registerCollectionWorkspace('collection', workspacePath);
    store.createWorkspaceCapability(otherPath);

    expect(() => store.selectCollectionWorkspace('collection', otherPath)).toThrow('not registered');
    expect(store.selectCollectionWorkspace('collection', workspacePath)).toBe(capability);
    expect(store.getCollectionWorkspace('collection')).toBe(capability);
  });

  it('unregisters explicitly without selecting an arbitrary remaining membership', () => {
    const firstPath = createWorkspace('first');
    const secondPath = createWorkspace('second');
    const firstCapability = store.registerCollectionWorkspace('collection', firstPath);
    const secondCapability = store.registerCollectionWorkspace('collection', secondPath);
    store.selectCollectionWorkspace('collection', firstCapability);

    expect(store.unregisterCollectionWorkspace('collection', firstPath)).toBe(true);
    expect(store.getCollectionWorkspace('collection')).toBeUndefined();
    expect(store.getCollectionWorkspaces('collection')).toEqual([secondCapability]);
    expect(store.unregisterCollectionWorkspace('collection', firstPath)).toBe(false);
  });

  it('fails closed for every capability mutation after path replacement', () => {
    const workspacePath = createWorkspace('workspace');
    const parkedPath = path.join(root, 'original-workspace');
    const capability = store.setWorkspaceDotEnvVars(workspacePath, { WORKSPACE: 'original' });
    store.registerCollectionWorkspace('collection', capability);
    store.selectCollectionWorkspace('collection', capability);

    fs.renameSync(workspacePath, parkedPath);
    fs.mkdirSync(workspacePath);

    expect(() => store.registerCollectionWorkspace('collection', workspacePath)).toThrow('changed');
    expect(() => store.selectCollectionWorkspace('collection', workspacePath)).toThrow('changed');
    expect(() => store.unregisterCollectionWorkspace('collection', workspacePath)).toThrow('changed');
    expect(() => store.setWorkspaceDotEnvVars(workspacePath, { WORKSPACE: 'replacement' })).toThrow('changed');
    expect(() => store.clearWorkspaceDotEnvVars(workspacePath)).toThrow('changed');
    expect(() => store.resolveProcessEnvVars('collection', capability)).toThrow('changed');

    fs.rmSync(workspacePath, { recursive: true });
    fs.renameSync(parkedPath, workspacePath);
    expect(store.getCollectionWorkspace('collection')).toBe(capability);
    expect(store.resolveProcessEnvVars('collection', capability).WORKSPACE).toBe('original');
  });

  it('resolves concurrent request contexts from verified capabilities, not active state', () => {
    const firstPath = createWorkspace('first');
    const secondPath = createWorkspace('second');
    const firstCapability = store.setWorkspaceDotEnvVars(firstPath, {
      [PROCESS_ENV_KEY]: 'first-workspace',
      WORKSPACE_ONLY: 'first'
    });
    const secondCapability = store.setWorkspaceDotEnvVars(secondPath, {
      [PROCESS_ENV_KEY]: 'second-workspace',
      WORKSPACE_ONLY: 'second'
    });
    store.setDotEnvVars('collection', { [PROCESS_ENV_KEY]: 'collection' });
    store.registerCollectionWorkspace('collection', firstCapability);
    store.registerCollectionWorkspace('collection', secondCapability);
    store.selectCollectionWorkspace('collection', firstCapability);

    const firstRequestEnv = store.resolveProcessEnvVars('collection', firstCapability);
    const secondRequestEnv = store.resolveProcessEnvVars('collection', secondCapability);

    expect(firstRequestEnv[PROCESS_ENV_KEY]).toBe('collection');
    expect(firstRequestEnv.WORKSPACE_ONLY).toBe('first');
    expect(secondRequestEnv[PROCESS_ENV_KEY]).toBe('collection');
    expect(secondRequestEnv.WORKSPACE_ONLY).toBe('second');
    expect(store.getCollectionWorkspace('collection')).toBe(firstCapability);
  });

  it('rejects copied capabilities and capabilities from another collection', () => {
    const workspacePath = createWorkspace('workspace');
    const capability = store.registerCollectionWorkspace('collection', workspacePath);
    const copiedCapability = Object.freeze({ ...capability });

    expect(() => store.resolveProcessEnvVars('collection', copiedCapability)).toThrow('Verified');
    expect(() => store.selectCollectionWorkspace('collection', copiedCapability)).toThrow('Verified');
    expect(() => store.registerCollectionWorkspace('other-collection', copiedCapability)).toThrow('Verified');
    expect(() => store.resolveProcessEnvVars('other-collection', capability)).toThrow('not registered');
    expect(store.resolveCollectionWorkspaceCapability('collection', workspacePath)).toBe(capability);
  });

  it('supports one UID-only identity for scratch environment writes and request resolution', () => {
    const identity = { workspaceUid: 'temporary-scratch-workspace' };
    const capability = store.setWorkspaceDotEnvVars(identity, { SCRATCH_ENV: 'available' });
    expect(store.registerCollectionWorkspace('scratch-collection', identity)).toBe(capability);

    expect(store.resolveProcessEnvVars('scratch-collection', capability).SCRATCH_ENV).toBe('available');
    expect(store.clearWorkspaceDotEnvVars(identity)).toBe(true);
    expect(store.resolveProcessEnvVars('scratch-collection', capability).SCRATCH_ENV).toBeUndefined();
  });

  it('keeps collection variables isolated for prototype-like UIDs', () => {
    const capability = store.setWorkspaceDotEnvVars(
      { workspaceUid: 'constructor' },
      { WORKSPACE_VALUE: 'workspace' }
    );
    store.setDotEnvVars('__proto__', { COLLECTION_VALUE: 'collection' });
    store.registerCollectionWorkspace('__proto__', capability);

    const env = store.resolveProcessEnvVars('__proto__', capability);
    expect(env.WORKSPACE_VALUE).toBe('workspace');
    expect(env.COLLECTION_VALUE).toBe('collection');
  });

  it('clears all membership and selected context without revoking other collections', () => {
    const workspacePath = createWorkspace('workspace');
    const capability = store.registerCollectionWorkspace('first', workspacePath);
    store.registerCollectionWorkspace('second', capability);
    store.selectCollectionWorkspace('first', capability);
    store.selectCollectionWorkspace('second', capability);

    store.clearCollectionWorkspace('first');

    expect(store.getCollectionWorkspaces('first')).toEqual([]);
    expect(store.getCollectionWorkspace('first')).toBeUndefined();
    expect(store.resolveCollectionWorkspaceCapability('second', workspacePath)).toBe(capability);
  });
});
