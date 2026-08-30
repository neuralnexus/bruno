const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const processEnvStore = require('../../store/process-env');
const { normalizeWorkspaceReference, resolveRequestProcessEnv } = require('./workspace-context');

describe('request workspace context', () => {
  let root;

  const createWorkspace = (name) => {
    const workspacePath = path.join(root, name);
    fs.mkdirSync(workspacePath);
    return workspacePath;
  };

  const registerWorkspace = (collectionUid, workspacePath, workspaceUid, envVars) => {
    const capability = processEnvStore.setWorkspaceDotEnvVars(
      { workspacePath, workspaceUid },
      envVars
    );
    processEnvStore.registerCollectionWorkspace(collectionUid, capability);
    return capability;
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bruno-request-workspace-'));
    processEnvStore.resetProcessEnvStore();
  });

  afterEach(() => {
    processEnvStore.resetProcessEnvStore();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  it('keeps simultaneous requests for a shared collection scoped to their own workspace env', async () => {
    const collectionUid = 'shared-collection';
    const firstPath = createWorkspace('first');
    const secondPath = createWorkspace('second');
    const firstCapability = registerWorkspace(collectionUid, firstPath, 'first-workspace', {
      BRUNO_TEST_FIRST_ONLY: 'first'
    });
    const secondCapability = registerWorkspace(collectionUid, secondPath, 'second-workspace', {
      BRUNO_TEST_SECOND_ONLY: 'second'
    });

    // Selected state intentionally points elsewhere; request resolution must not read it.
    processEnvStore.selectCollectionWorkspace(collectionUid, secondCapability);

    const [firstRequest, secondRequest] = await Promise.all([
      Promise.resolve().then(() => resolveRequestProcessEnv(collectionUid, {
        workspacePathname: firstPath,
        workspaceUid: 'first-workspace'
      })),
      Promise.resolve().then(() => resolveRequestProcessEnv(collectionUid, {
        workspacePathname: secondPath,
        workspaceUid: 'second-workspace'
      }))
    ]);

    expect(firstRequest.workspaceCapability).toBe(firstCapability);
    expect(firstRequest.processEnvVars.BRUNO_TEST_FIRST_ONLY).toBe('first');
    expect(firstRequest.processEnvVars.BRUNO_TEST_SECOND_ONLY).toBeUndefined();
    expect(secondRequest.workspaceCapability).toBe(secondCapability);
    expect(secondRequest.processEnvVars.BRUNO_TEST_SECOND_ONLY).toBe('second');
    expect(secondRequest.processEnvVars.BRUNO_TEST_FIRST_ONLY).toBeUndefined();
  });

  it('rejects a workspace path whose filesystem target was replaced', () => {
    const collectionUid = 'collection';
    const workspacePath = createWorkspace('workspace');
    const parkedPath = path.join(root, 'parked-workspace');
    registerWorkspace(collectionUid, workspacePath, 'workspace-uid', { WORKSPACE_ENV: 'original' });

    fs.renameSync(workspacePath, parkedPath);
    fs.mkdirSync(workspacePath);

    expect(() => resolveRequestProcessEnv(collectionUid, {
      workspacePathname: workspacePath,
      workspaceUid: 'workspace-uid'
    })).toThrow('changed');
  });

  it('fails closed when workspace context is omitted for an ambiguous collection', () => {
    const collectionUid = 'shared-collection';
    registerWorkspace(collectionUid, createWorkspace('first'), 'first-workspace', {});
    registerWorkspace(collectionUid, createWorkspace('second'), 'second-workspace', {});

    expect(() => resolveRequestProcessEnv(collectionUid)).toThrow('multiple workspaces');
  });

  it('rejects mismatched path and UID references', () => {
    const collectionUid = 'shared-collection';
    const firstPath = createWorkspace('first');
    registerWorkspace(collectionUid, firstPath, 'first-workspace', {});
    registerWorkspace(collectionUid, createWorkspace('second'), 'second-workspace', {});

    expect(() => resolveRequestProcessEnv(collectionUid, {
      workspacePathname: firstPath,
      workspaceUid: 'second-workspace'
    })).toThrow('does not match');
  });

  it('rejects a renderer-replayed capability record', () => {
    const collectionUid = 'collection';
    const workspacePath = createWorkspace('workspace');
    const capability = registerWorkspace(collectionUid, workspacePath, 'workspace-uid', {});

    expect(() => resolveRequestProcessEnv(collectionUid, { ...capability }))
      .toThrow('Renderer-provided workspace capabilities are not accepted');
  });

  it('accepts Windows case and separator aliases for the same workspace reference', () => {
    expect(normalizeWorkspaceReference({
      workspacePath: 'C:\\Users\\Alice\\Workspace\\',
      workspacePathname: 'c:/users/alice/workspace',
      workspaceUid: 'workspace-uid'
    })).toEqual({
      workspacePath: 'C:\\Users\\Alice\\Workspace\\',
      workspaceUid: 'workspace-uid'
    });
  });

  it('does not treat a Windows prefix sibling as the same workspace', () => {
    expect(() => normalizeWorkspaceReference({
      workspacePath: 'C:\\Users\\Alice\\Workspace',
      workspacePathname: 'c:/users/alice/workspace-other',
      workspaceUid: 'workspace-uid'
    })).toThrow('Workspace path references do not match');
  });

  it.each([
    ['default', 'default', 'DEFAULT_ENV'],
    ['scratch', 'scratch-workspace', 'SCRATCH_ENV']
  ])('preserves an unambiguous UID-only %s workspace', (_name, workspaceUid, envName) => {
    const collectionUid = `${workspaceUid}-collection`;
    const capability = processEnvStore.setWorkspaceDotEnvVars(
      { workspaceUid },
      { [envName]: 'available' }
    );
    processEnvStore.registerCollectionWorkspace(collectionUid, capability);

    const result = resolveRequestProcessEnv(collectionUid);

    expect(result.workspaceCapability).toBe(capability);
    expect(result.processEnvVars[envName]).toBe('available');
  });

  it('rejects execution without any registered workspace', () => {
    expect(() => resolveRequestProcessEnv('unregistered-collection')).toThrow('no registered workspace');
  });
});
