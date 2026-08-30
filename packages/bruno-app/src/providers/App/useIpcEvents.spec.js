import {
  isCollectionMountEventCurrent,
  resolveCollectionOpenContext,
  resolveCollectionRecoveryContext,
  runCollectionOpenActions
} from './useIpcEvents';

const SHARED_PATH = '/collections/shared';

const makeState = (activeWorkspaceUid = 'workspace-b') => ({
  workspaces: {
    activeWorkspaceUid,
    workspaces: [
      {
        uid: 'workspace-a',
        pathname: '/workspaces/a',
        collections: [{ path: SHARED_PATH }]
      },
      {
        uid: 'workspace-b',
        pathname: '/workspaces/b',
        collections: [{ path: SHARED_PATH }]
      }
    ]
  },
  collections: {
    collections: [{ uid: 'shared', pathname: SHARED_PATH }]
  },
  app: { isOpeningCollection: false }
});

describe('collection open workspace correlation', () => {
  const SWITCH_GENERATION = 7;

  it('accepts matching workspace UID, path, and switch generation', () => {
    expect(resolveCollectionOpenContext(makeState(), SHARED_PATH, {
      workspaceUid: 'workspace-b',
      workspacePathname: '/workspaces/b',
      switchGeneration: SWITCH_GENERATION
    }, SWITCH_GENERATION)).toEqual({
      workspaceUid: 'workspace-b',
      workspacePathname: '/workspaces/b',
      switchGeneration: SWITCH_GENERATION
    });
  });

  it('rejects an event from another workspace even when the collection is shared', () => {
    expect(resolveCollectionOpenContext(makeState(), SHARED_PATH, {
      workspaceUid: 'workspace-a',
      workspacePathname: '/workspaces/a',
      switchGeneration: SWITCH_GENERATION
    }, SWITCH_GENERATION)).toBeNull();
  });

  it('rejects an event from an older switch to the same workspace', () => {
    expect(resolveCollectionOpenContext(makeState(), SHARED_PATH, {
      workspaceUid: 'workspace-b',
      workspacePathname: '/workspaces/b',
      switchGeneration: SWITCH_GENERATION - 1
    }, SWITCH_GENERATION)).toBeNull();
  });

  it('surfaces a workspace UID and path registration mismatch', () => {
    expect(() => resolveCollectionOpenContext(makeState(), SHARED_PATH, {
      workspaceUid: 'workspace-b',
      workspacePathname: '/workspaces/a',
      switchGeneration: SWITCH_GENERATION
    }, SWITCH_GENERATION)).toThrow('does not match a registered workspace');
  });

  it('accepts a context-free event for a collection configured in the active workspace', () => {
    expect(resolveCollectionOpenContext(
      makeState(),
      SHARED_PATH,
      undefined,
      SWITCH_GENERATION
    )).toEqual(expect.objectContaining({ workspaceUid: 'workspace-b' }));
  });

  it('rejects an unverified context-free event in a non-default workspace', () => {
    expect(resolveCollectionOpenContext(
      makeState(),
      '/collections/not-registered',
      undefined,
      SWITCH_GENERATION
    )).toBeNull();
  });

  it('accepts a context-free event from the current explicit open dialog', () => {
    const explicitOpenContext = {
      workspaceUid: 'workspace-b',
      workspacePathname: '/workspaces/b',
      switchGeneration: SWITCH_GENERATION
    };

    expect(resolveCollectionOpenContext(
      makeState(),
      '/collections/new',
      undefined,
      SWITCH_GENERATION,
      explicitOpenContext
    )).toEqual(explicitOpenContext);
  });

  it('rejects a context-free explicit open after its workspace changes', () => {
    const explicitOpenContext = {
      workspaceUid: 'workspace-a',
      workspacePathname: '/workspaces/a',
      switchGeneration: SWITCH_GENERATION - 1
    };

    expect(resolveCollectionOpenContext(
      makeState(),
      '/collections/new',
      undefined,
      SWITCH_GENERATION,
      explicitOpenContext
    )).toBeNull();
  });

  it('accepts a context-free event in the registered default workspace', () => {
    const state = makeState('default');
    state.workspaces.workspaces.push({
      uid: 'default',
      type: 'default',
      pathname: '/workspaces/default',
      collections: []
    });

    expect(resolveCollectionOpenContext(
      state,
      '/collections/new',
      undefined,
      SWITCH_GENERATION
    )).toEqual({
      workspaceUid: 'default',
      workspacePathname: '/workspaces/default',
      switchGeneration: SWITCH_GENERATION
    });
  });
});

describe('guarded collection open actions', () => {
  it('does not dispatch an open result after the active workspace changes', async () => {
    let state = makeState('workspace-a');
    let switchGeneration = 3;
    let continueOpen;
    let markOpenStarted;
    const openStarted = new Promise((resolve) => {
      markOpenStarted = resolve;
    });
    const waitToContinue = new Promise((resolve) => {
      continueOpen = resolve;
    });
    const dispatched = [];
    const mappedWorkspaceUids = [];
    const hydrateAction = jest.fn();
    const openAction = async (dispatch, getState) => {
      markOpenStarted();
      await waitToContinue;
      mappedWorkspaceUids.push(getState().workspaces.activeWorkspaceUid);
      dispatch({ type: 'collections/opened' });
    };

    const opening = runCollectionOpenActions({
      context: {
        workspaceUid: 'workspace-a',
        workspacePathname: '/workspaces/a',
        switchGeneration
      },
      dispatch: (action) => dispatched.push(action),
      getState: () => state,
      getSwitchGeneration: () => switchGeneration,
      openAction,
      hydrateAction
    });

    await openStarted;
    state = makeState('workspace-b');
    switchGeneration += 1;
    continueOpen();

    await expect(opening).resolves.toBe(false);
    expect(dispatched).toEqual([]);
    expect(mappedWorkspaceUids).toEqual([]);
    expect(hydrateAction).not.toHaveBeenCalled();
  });

  it('does not suppress a real collection open error', async () => {
    let state = makeState();
    let switchGeneration = 4;
    const error = new Error('Collection is not registered to this workspace');

    await expect(runCollectionOpenActions({
      context: {
        workspaceUid: 'workspace-b',
        workspacePathname: '/workspaces/b',
        switchGeneration: 4
      },
      dispatch: jest.fn(),
      getState: () => state,
      getSwitchGeneration: () => switchGeneration,
      openAction: () => {
        state = makeState('workspace-a');
        switchGeneration += 1;
        return Promise.reject(error);
      },
      hydrateAction: () => undefined
    })).rejects.toBe(error);
  });
});

describe('collection recovery workspace correlation', () => {
  it('ignores a recovery payload for a non-active workspace', () => {
    const state = makeState();
    state.workspaces.workspaces[1].collections = [];

    const context = resolveCollectionRecoveryContext(state, {
      collectionUid: 'shared',
      collectionPathname: SHARED_PATH,
      workspacePathname: '/workspaces/a'
    });

    expect(context).toBeNull();
  });

  it('retargets a shared collection recovery to the active workspace', () => {
    const context = resolveCollectionRecoveryContext(makeState(), {
      collectionUid: 'shared',
      collectionPathname: SHARED_PATH,
      workspacePathname: '/workspaces/a'
    });

    expect(context.workspace.uid).toBe('workspace-b');
    expect(context.workspacePathname).toBe('/workspaces/b');
  });

  it('uses the current workspace context when the payload has no context', () => {
    const context = resolveCollectionRecoveryContext(makeState(), {
      collectionUid: 'shared',
      collectionPathname: SHARED_PATH,
      workspacePathname: null
    });

    expect(context.workspace.uid).toBe('workspace-b');
    expect(context.workspacePathname).toBe('/workspaces/b');
  });

  it('rejects a collection that is not a member of the active workspace', () => {
    const state = makeState();
    state.workspaces.workspaces[1].collections = [];

    expect(resolveCollectionRecoveryContext(state, {
      collectionUid: 'shared',
      collectionPathname: SHARED_PATH,
      workspacePathname: '/workspaces/b'
    })).toBeNull();
  });
});

describe('collection mount event ownership', () => {
  it('accepts events only while the matching backend owns the mount', () => {
    const state = makeState();
    Object.assign(state.collections.collections[0], {
      mountStatus: 'mounting',
      mountBackend: 'v2'
    });

    expect(isCollectionMountEventCurrent(state, { collectionUid: 'shared' }, 'v2')).toBe(true);
    expect(isCollectionMountEventCurrent(state, { collectionUid: 'shared' }, 'v1')).toBe(false);
  });

  it('rejects an event after its mount owner is invalidated', () => {
    const state = makeState();
    Object.assign(state.collections.collections[0], {
      mountStatus: 'unmounted',
      mountBackend: 'v2'
    });

    expect(isCollectionMountEventCurrent(state, { collectionUid: 'shared' }, 'v2')).toBe(false);
  });

  it('rejects an event whose collection path no longer matches', () => {
    const state = makeState();
    Object.assign(state.collections.collections[0], {
      mountStatus: 'mounted',
      mountBackend: 'v2'
    });

    expect(isCollectionMountEventCurrent(state, {
      collectionUid: 'shared',
      collectionPathname: '/collections/replaced'
    }, 'v2')).toBe(false);
  });
});
