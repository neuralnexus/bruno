import {
  armTaskLifecycle,
  areFileSystemPathsEqual,
  areMountGenerationsEqual,
  createTaskLifecycle,
  getCollectionMountGeneration,
  getCollectionTaskScope,
  isCollectionTaskScopeCurrent,
  isTaskLifecyclePending,
  settleTaskLifecycle,
  taskTerminalStatus,
  waitForTaskCompletion
} from './utils';

describe('task lifecycle', () => {
  it('resolves once and clears an armed timer when settled early', async () => {
    jest.useFakeTimers();
    try {
      const lifecycle = createTaskLifecycle('task');
      const onTimeout = jest.fn();

      expect(armTaskLifecycle(lifecycle, 50, onTimeout)).toBe(true);
      expect(settleTaskLifecycle(lifecycle, taskTerminalStatus.CANCELLED, 'cancelled')).toMatchObject({
        status: taskTerminalStatus.CANCELLED,
        reason: 'cancelled'
      });
      expect(await waitForTaskCompletion(lifecycle)).toMatchObject({
        status: taskTerminalStatus.CANCELLED
      });
      expect(isTaskLifecyclePending(lifecycle)).toBe(false);
      expect(settleTaskLifecycle(lifecycle, taskTerminalStatus.ACKNOWLEDGED)).toBeNull();
      expect(armTaskLifecycle(lifecycle, 50, onTimeout)).toBe(false);

      await jest.advanceTimersByTimeAsync(50);
      expect(onTimeout).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('getCollectionMountGeneration', () => {
  const collection = {
    uid: 'collection',
    pathname: 'C:\\collections\\demo\\'
  };

  it.each([
    ['collection owner', { ...collection, mountGeneration: 4, importedAt: 1 }, {
      collections: {
        mountGenerations: { collection: 3 },
        tempDirectories: { collection: 'temp' }
      }
    }, 4],
    ['slice owner', collection, {
      collections: {
        mountGenerations: { collection: 3 },
        tempDirectories: { collection: 'temp' }
      }
    }, 3],
    ['transient root', collection, {
      collections: { tempDirectories: { collection: 'temp' } }
    }, 'temp'],
    ['import identity', { ...collection, importedAt: 2 }, { collections: {} }, 2],
    ['stable fallback', collection, { collections: {} }, 'collection:c:/collections/demo']
  ])('resolves the %s branch', (_name, candidate, state, expected) => {
    expect(getCollectionMountGeneration(state, candidate)).toBe(expected);
  });

  it('returns null without a collection', () => {
    expect(getCollectionMountGeneration({ collections: {} }, null)).toBeNull();
  });
});

describe('task path identity', () => {
  it.each([
    ['drive aliases', 'C:\\Users\\Alice\\Workspace\\Collections\\Demo\\', 'c:/users/alice/workspace/collections/./demo'],
    ['UNC aliases', '\\\\Server\\Share\\Workspace\\Demo', '//server/share/workspace/./demo/'],
    ['device aliases', '\\\\?\\C:\\Workspace\\Collections\\Demo', 'c:/workspace/collections/demo'],
    ['canonical dot segments', 'C:\\Workspace\\Collections\\Other\\..\\Demo', 'c:/workspace/collections/demo']
  ])('matches Windows %s', (_name, left, right) => {
    expect(areFileSystemPathsEqual(left, right)).toBe(true);
  });

  it('keeps path boundaries and POSIX case significant', () => {
    expect(areFileSystemPathsEqual('C:\\Workspace\\Demo', 'c:/workspace/demo-copy')).toBe(false);
    expect(areFileSystemPathsEqual('/Workspace/Demo', '/workspace/demo')).toBe(false);
  });

  it('canonicalizes only filesystem mount generations', () => {
    expect(areMountGenerationsEqual('C:\\Temp\\Bruno-Mount\\', 'c:/temp/bruno-mount/.')).toBe(true);
    expect(areMountGenerationsEqual('/tmp/bruno/../bruno-mount', '/tmp/bruno-mount')).toBe(true);
    expect(areMountGenerationsEqual('Mount-A', 'mount-a')).toBe(false);
    expect(areMountGenerationsEqual(4, '4')).toBe(false);
  });

  it('builds and revalidates a scope through Windows path aliases', () => {
    const mountedCollection = {
      uid: 'collection',
      pathname: 'C:\\Users\\Alice\\Workspace\\Collections\\Demo',
      mountGeneration: 'C:\\Temp\\Bruno-Mount'
    };
    const state = {
      collections: { collections: [mountedCollection] },
      workspaces: {
        activeWorkspaceUid: 'workspace',
        workspaces: [{
          uid: 'workspace',
          pathname: 'C:\\Users\\Alice\\Workspace',
          collections: [{ path: 'c:/users/alice/workspace/collections/./demo/' }]
        }]
      }
    };

    const scope = getCollectionTaskScope(state, {
      uid: 'collection',
      pathname: 'c:/USERS/alice/workspace/collections/demo/.'
    });
    expect(scope).toEqual({
      workspaceUid: 'workspace',
      workspacePathname: 'C:\\Users\\Alice\\Workspace',
      collectionPathname: mountedCollection.pathname,
      mountGeneration: mountedCollection.mountGeneration
    });
    expect(isCollectionTaskScopeCurrent(state, mountedCollection, {
      workspaceUid: 'workspace',
      workspacePathname: 'c:/users/alice/workspace/.',
      collectionPathname: 'c:/users/alice/workspace/collections/demo/',
      mountGeneration: 'c:/temp/bruno-mount/.'
    })).toBe(true);
  });

  it('does not let path aliases replace workspace identity', () => {
    const collection = { uid: 'collection', pathname: 'C:\\Workspace\\Demo', mountGeneration: 7 };
    const state = {
      collections: { collections: [collection] },
      workspaces: {
        activeWorkspaceUid: 'workspace-a',
        workspaces: [{
          uid: 'workspace-a',
          pathname: 'C:\\Workspace',
          collections: [{ path: collection.pathname }]
        }]
      }
    };

    expect(isCollectionTaskScopeCurrent(state, collection, {
      workspaceUid: 'workspace-b',
      workspacePathname: 'c:/workspace',
      collectionPathname: 'c:/workspace/demo',
      mountGeneration: 7
    })).toBe(false);
  });
});
