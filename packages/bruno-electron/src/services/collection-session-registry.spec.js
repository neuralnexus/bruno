const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { generateCollectionUid } = require('../utils/common');
const {
  acquireCollectionOperation,
  assertCollectionOperation,
  assertCollectionSession,
  allowCollectionRemount,
  authorizeCollectionSession,
  beginCollectionMount,
  beginCollectionTeardown,
  completeCollectionMount,
  completeCollectionTeardown,
  failCollectionMount,
  failCollectionTeardown,
  getCollectionSession,
  getVerifiedCollectionPath,
  releaseCollectionOperation,
  resetCollectionSessions,
  unregisterCollectionSession,
  waitForCollectionOperations
} = require('./collection-session-registry');

describe('collection session registry', () => {
  let root;
  const defaultBackendToken = Object.freeze(Object.create(null));

  const createCollection = (name = 'collection') => {
    const collectionPath = path.join(root, name);
    fs.mkdirSync(collectionPath);
    return {
      collectionPath,
      collectionUid: generateCollectionUid(collectionPath)
    };
  };

  const mountCollection = (collectionPath, collectionUid, backendToken = defaultBackendToken) => {
    const token = beginCollectionMount(collectionPath, collectionUid, backendToken);
    completeCollectionMount(token);
    return token;
  };

  beforeEach(() => {
    resetCollectionSessions();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bruno-collection-session-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    resetCollectionSessions();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  it('normalizes the logical path before checking its UID and reading its identity', () => {
    const collectionPath = path.join(root, 'collection');
    fs.mkdirSync(collectionPath);
    const alternateSpelling = `${root}${path.sep}.${path.sep}collection${path.sep}`;
    const collectionUid = generateCollectionUid(collectionPath);

    authorizeCollectionSession(alternateSpelling, collectionUid);

    expect(() => assertCollectionSession(collectionPath, collectionUid, ['authorized'])).not.toThrow();
    expect(generateCollectionUid(alternateSpelling)).toBe(collectionUid);
  });

  it('reads bigint filesystem identities and detects values beyond number precision', () => {
    const { collectionPath, collectionUid } = createCollection();
    const firstInode = 9007199254740992n;
    const secondInode = 9007199254740993n;
    let reads = 0;
    const statSpy = jest.spyOn(fs, 'statSync').mockImplementation((pathname, options) => {
      expect(options).toEqual({ bigint: true });
      reads += 1;
      return {
        dev: 7n,
        ino: reads === 1 ? firstInode : secondInode,
        isDirectory: () => true
      };
    });

    authorizeCollectionSession(collectionPath, collectionUid);

    expect(() => assertCollectionSession(collectionPath, collectionUid)).toThrow('changed');
    expect(statSpy).toHaveBeenCalledTimes(2);
  });

  it('rejects a renderer-supplied UID that is not bound to the normalized path', () => {
    const intended = createCollection('intended');
    const other = createCollection('other');
    authorizeCollectionSession(intended.collectionPath, intended.collectionUid);

    expect(() => assertCollectionSession(other.collectionPath, intended.collectionUid)).toThrow('changed');
    expect(() => authorizeCollectionSession(other.collectionPath, intended.collectionUid)).toThrow('does not match');
  });

  it('claims both canonical and physical directory ownership', () => {
    const first = createCollection('first');
    const second = createCollection('second');
    const actualStatSync = fs.statSync;
    const firstStats = actualStatSync(fs.realpathSync.native(first.collectionPath), { bigint: true });
    const secondRealPath = fs.realpathSync.native(second.collectionPath);
    jest.spyOn(fs, 'statSync').mockImplementation((pathname, options) => {
      const stats = actualStatSync(pathname, options);
      if (pathname !== secondRealPath) return stats;
      return {
        dev: firstStats.dev,
        ino: firstStats.ino,
        isDirectory: () => true
      };
    });

    authorizeCollectionSession(first.collectionPath, first.collectionUid);

    expect(() => authorizeCollectionSession(second.collectionPath, second.collectionUid)).toThrow('already registered');
  });

  it.each([
    { identityKind: 'zero', dev: 0n, ino: 0n },
    { identityKind: 'unavailable', dev: undefined, ino: undefined }
  ])('does not claim an unusable $identityKind physical identity', ({ dev, ino }) => {
    const first = createCollection('first');
    const second = createCollection('second');
    const actualStatSync = fs.statSync;
    jest.spyOn(fs, 'statSync').mockImplementation((pathname, options) => {
      const stats = actualStatSync(pathname, options);
      return {
        dev,
        ino,
        isDirectory: () => stats.isDirectory()
      };
    });

    authorizeCollectionSession(first.collectionPath, first.collectionUid);

    expect(() => authorizeCollectionSession(second.collectionPath, second.collectionUid)).not.toThrow();
  });

  it('rejects a second logical path to the same canonical directory', () => {
    const target = createCollection('target');
    const aliasPath = path.join(root, 'alias');
    fs.symlinkSync(target.collectionPath, aliasPath, process.platform === 'win32' ? 'junction' : 'dir');
    const aliasUid = generateCollectionUid(aliasPath);

    authorizeCollectionSession(target.collectionPath, target.collectionUid);

    expect(() => authorizeCollectionSession(aliasPath, aliasUid)).toThrow('already registered');
  });

  it('releases canonical and physical ownership only when a session is unregistered', () => {
    const target = createCollection('target');
    const aliasPath = path.join(root, 'alias');
    fs.symlinkSync(target.collectionPath, aliasPath, process.platform === 'win32' ? 'junction' : 'dir');
    const aliasUid = generateCollectionUid(aliasPath);
    authorizeCollectionSession(target.collectionPath, target.collectionUid);

    unregisterCollectionSession(target.collectionPath, target.collectionUid);

    expect(() => authorizeCollectionSession(aliasPath, aliasUid)).not.toThrow();
  });

  it('detects a registered symlink or junction that is retargeted', () => {
    const firstTarget = createCollection('first-target');
    const secondTarget = createCollection('second-target');
    const collectionPath = path.join(root, 'collection-link');
    fs.symlinkSync(firstTarget.collectionPath, collectionPath, process.platform === 'win32' ? 'junction' : 'dir');
    const collectionUid = generateCollectionUid(collectionPath);
    authorizeCollectionSession(collectionPath, collectionUid);
    fs.unlinkSync(collectionPath);
    fs.symlinkSync(secondTarget.collectionPath, collectionPath, process.platform === 'win32' ? 'junction' : 'dir');

    expect(() => assertCollectionSession(collectionPath, collectionUid)).toThrow('changed');
  });

  it('does not implicitly reauthorize a detached collection', () => {
    const { collectionPath, collectionUid } = createCollection();
    authorizeCollectionSession(collectionPath, collectionUid);
    const teardown = beginCollectionTeardown(collectionPath, collectionUid);
    completeCollectionTeardown(teardown);

    expect(() => authorizeCollectionSession(collectionPath, collectionUid)).toThrow('not ready');
    expect(() => beginCollectionMount(collectionPath, collectionUid, defaultBackendToken)).toThrow('not ready');
    expect(() => allowCollectionRemount(collectionPath, collectionUid)).toThrow('Invalid collection teardown token');

    allowCollectionRemount(collectionPath, collectionUid, teardown);
    expect(() => beginCollectionMount(collectionPath, collectionUid, defaultBackendToken)).not.toThrow();
  });

  it('does not reauthorize a session whose cleanup failed', () => {
    const { collectionPath, collectionUid } = createCollection();
    authorizeCollectionSession(collectionPath, collectionUid);
    const mount = beginCollectionMount(collectionPath, collectionUid, defaultBackendToken);
    failCollectionMount(mount, true);

    expect(() => authorizeCollectionSession(collectionPath, collectionUid)).toThrow('not ready');
    expect(getCollectionSession(collectionUid)).toEqual({ collectionUid, state: 'cleanup-failed' });
  });

  it('uses opaque, unforgeable mount operation tokens', () => {
    const { collectionPath, collectionUid } = createCollection();
    authorizeCollectionSession(collectionPath, collectionUid);

    const mount = beginCollectionMount(collectionPath, collectionUid, defaultBackendToken);

    expect(Object.isFrozen(mount)).toBe(true);
    expect(mount).toEqual({ reload: false, backendSwitch: false });
    expect(mount.collectionUid).toBeUndefined();
    expect(mount.generation).toBeUndefined();
    expect(() => completeCollectionMount({ reload: false, backendSwitch: false })).toThrow('Invalid');
    completeCollectionMount(mount);
    expect(() => completeCollectionMount(mount)).toThrow('superseded');
  });

  it('issues opaque mutation leases and reasserts their identity and generation', async () => {
    const { collectionPath, collectionUid } = createCollection();
    authorizeCollectionSession(collectionPath, collectionUid);
    mountCollection(collectionPath, collectionUid);

    const operation = acquireCollectionOperation(collectionPath, collectionUid);
    const snapshot = assertCollectionOperation(operation);

    expect(Object.isFrozen(operation)).toBe(true);
    expect(Object.keys(operation)).toEqual([]);
    expect(snapshot).toEqual({
      collectionUid,
      generation: expect.any(Number),
      state: 'mounted'
    });
    expect(Object.isFrozen(snapshot)).toBe(true);

    const release = releaseCollectionOperation(operation);
    expect(release).toBeInstanceOf(Promise);
    await release;
    expect(() => assertCollectionOperation(operation)).toThrow('no longer active');
  });

  it('blocks new mutations atomically and drains existing mutations before teardown', async () => {
    const { collectionPath, collectionUid } = createCollection();
    authorizeCollectionSession(collectionPath, collectionUid);
    mountCollection(collectionPath, collectionUid);
    const operation = acquireCollectionOperation(collectionPath, collectionUid);

    const teardown = beginCollectionTeardown(collectionPath, collectionUid);
    let drained = false;
    const drain = waitForCollectionOperations(teardown).then(() => {
      drained = true;
    });
    await Promise.resolve();

    expect(drained).toBe(false);
    expect(() => acquireCollectionOperation(collectionPath, collectionUid)).toThrow('teardown is already in progress');
    expect(assertCollectionOperation(operation)).toEqual(expect.objectContaining({ state: 'unmounting' }));
    expect(() => completeCollectionTeardown(teardown)).toThrow('must finish');

    await releaseCollectionOperation(operation);
    await drain;
    completeCollectionTeardown(teardown);
    expect(getCollectionSession(collectionUid).state).toBe('detached');
  });

  it('rejects a lease after its path identity is replaced', async () => {
    const { collectionPath, collectionUid } = createCollection();
    const originalPath = `${collectionPath}-original`;
    authorizeCollectionSession(collectionPath, collectionUid);
    mountCollection(collectionPath, collectionUid);
    const operation = acquireCollectionOperation(collectionPath, collectionUid);

    fs.renameSync(collectionPath, originalPath);
    fs.mkdirSync(collectionPath);

    expect(() => assertCollectionOperation(operation)).toThrow('changed');
    await releaseCollectionOperation(operation);
  });

  it('rejects a released lease after detach and remount advance the generation', async () => {
    const { collectionPath, collectionUid } = createCollection();
    authorizeCollectionSession(collectionPath, collectionUid);
    mountCollection(collectionPath, collectionUid);
    const operation = acquireCollectionOperation(collectionPath, collectionUid);
    const firstGeneration = assertCollectionOperation(operation).generation;
    await releaseCollectionOperation(operation);
    const teardown = beginCollectionTeardown(collectionPath, collectionUid);
    await waitForCollectionOperations(teardown);
    completeCollectionTeardown(teardown);
    allowCollectionRemount(collectionPath, collectionUid, teardown);
    mountCollection(collectionPath, collectionUid);
    const currentOperation = acquireCollectionOperation(collectionPath, collectionUid);

    expect(() => assertCollectionOperation(operation)).toThrow('no longer active');
    expect(assertCollectionOperation(currentOperation).generation).toBeGreaterThan(firstGeneration);
    await releaseCollectionOperation(currentOperation);
  });

  it('invalidates an older operation token when a teardown starts', () => {
    const { collectionPath, collectionUid } = createCollection();
    authorizeCollectionSession(collectionPath, collectionUid);
    const mount = beginCollectionMount(collectionPath, collectionUid, defaultBackendToken);

    const teardown = beginCollectionTeardown(collectionPath, collectionUid);

    expect(() => completeCollectionMount(mount)).toThrow('superseded');
    expect(() => failCollectionMount(mount)).not.toThrow();
    completeCollectionTeardown(teardown);
  });

  it('distinguishes same-backend reloads from backend switches by token identity', () => {
    const { collectionPath, collectionUid } = createCollection();
    const firstBackend = Object.freeze(Object.create(null));
    const secondBackend = Object.freeze(Object.create(null));
    authorizeCollectionSession(collectionPath, collectionUid);
    mountCollection(collectionPath, collectionUid, firstBackend);

    const reload = beginCollectionMount(collectionPath, collectionUid, firstBackend);
    expect(reload).toEqual({ reload: true, backendSwitch: false });
    completeCollectionMount(reload);

    const backendSwitch = beginCollectionMount(collectionPath, collectionUid, secondBackend);
    expect(backendSwitch).toEqual({ reload: false, backendSwitch: true });
    completeCollectionMount(backendSwitch);

    const secondReload = beginCollectionMount(collectionPath, collectionUid, secondBackend);
    expect(secondReload).toEqual({
      reload: true,
      backendSwitch: false
    });
    completeCollectionMount(secondReload);

    expect(() => beginCollectionMount(collectionPath, collectionUid)).toThrow('opaque');
  });

  it('keeps current-generation mutations valid across a same-backend reload', async () => {
    const { collectionPath, collectionUid } = createCollection();
    const backend = Object.freeze(Object.create(null));
    authorizeCollectionSession(collectionPath, collectionUid);
    mountCollection(collectionPath, collectionUid, backend);
    const operation = acquireCollectionOperation(collectionPath, collectionUid);
    const generation = assertCollectionOperation(operation).generation;

    const reload = beginCollectionMount(collectionPath, collectionUid, backend);
    completeCollectionMount(reload);

    expect(assertCollectionOperation(operation)).toEqual(expect.objectContaining({ generation }));
    await releaseCollectionOperation(operation);
  });

  it('drains the current generation before completing a backend switch', async () => {
    const { collectionPath, collectionUid } = createCollection();
    const firstBackend = Object.freeze(Object.create(null));
    const secondBackend = Object.freeze(Object.create(null));
    authorizeCollectionSession(collectionPath, collectionUid);
    mountCollection(collectionPath, collectionUid, firstBackend);
    const operation = acquireCollectionOperation(collectionPath, collectionUid);

    const backendSwitch = beginCollectionMount(collectionPath, collectionUid, secondBackend);
    expect(() => acquireCollectionOperation(collectionPath, collectionUid)).toThrow('mount transition is already in progress');
    expect(() => completeCollectionMount(backendSwitch)).toThrow('must finish');

    const drain = waitForCollectionOperations(backendSwitch);
    await releaseCollectionOperation(operation);
    await drain;
    completeCollectionMount(backendSwitch);
    expect(assertCollectionSession(collectionPath, collectionUid, ['mounted'])).toEqual({
      collectionUid,
      state: 'mounted'
    });
  });

  it('rejects primitive backend identifiers', () => {
    const { collectionPath, collectionUid } = createCollection();
    authorizeCollectionSession(collectionPath, collectionUid);

    expect(() => beginCollectionMount(collectionPath, collectionUid, 'v2')).toThrow('opaque');
  });

  it('supports authorized to detached teardown when no backend resources were created', () => {
    const { collectionPath, collectionUid } = createCollection();
    authorizeCollectionSession(collectionPath, collectionUid);

    const teardown = beginCollectionTeardown(collectionPath, collectionUid);
    completeCollectionTeardown(teardown);

    expect(getCollectionSession(collectionUid)).toEqual({ collectionUid, state: 'detached' });
  });

  it('enforces optional backend and generation teardown ownership without changing state', async () => {
    const { collectionPath, collectionUid } = createCollection();
    const backend = Object.freeze(Object.create(null));
    const otherBackend = Object.freeze(Object.create(null));
    authorizeCollectionSession(collectionPath, collectionUid);
    mountCollection(collectionPath, collectionUid, backend);
    const operation = acquireCollectionOperation(collectionPath, collectionUid);
    const { generation } = assertCollectionOperation(operation);
    await releaseCollectionOperation(operation);

    expect(beginCollectionTeardown(collectionPath, collectionUid, false, {
      backendToken: otherBackend,
      generation
    })).toBeNull();
    expect(beginCollectionTeardown(collectionPath, collectionUid, false, {
      backendToken: backend,
      generation: generation - 1
    })).toBeNull();
    expect(getCollectionSession(collectionUid).state).toBe('mounted');

    const teardown = beginCollectionTeardown(collectionPath, collectionUid, false, {
      backendToken: backend,
      generation
    });
    expect(teardown).not.toBeNull();
    completeCollectionTeardown(teardown);
  });

  it('rejects malformed teardown ownership constraints', () => {
    const { collectionPath, collectionUid } = createCollection();
    authorizeCollectionSession(collectionPath, collectionUid);
    mountCollection(collectionPath, collectionUid);

    expect(() => beginCollectionTeardown(collectionPath, collectionUid, false, {
      backendToken: 'legacy'
    })).toThrow('opaque');
    expect(() => beginCollectionTeardown(collectionPath, collectionUid, false, {
      generation: 0
    })).toThrow('positive safe integer');
    expect(getCollectionSession(collectionUid).state).toBe('mounted');
  });

  it('supports mounting to unmounting cancellation and supersedes mount completion', async () => {
    const { collectionPath, collectionUid } = createCollection();
    authorizeCollectionSession(collectionPath, collectionUid);
    const operation = acquireCollectionOperation(collectionPath, collectionUid, ['authorized']);
    const mount = beginCollectionMount(collectionPath, collectionUid, defaultBackendToken);

    const teardown = beginCollectionTeardown(collectionPath, collectionUid);

    expect(() => completeCollectionMount(mount)).toThrow('superseded');
    await releaseCollectionOperation(operation);
    await waitForCollectionOperations(teardown);
    completeCollectionTeardown(teardown);
    expect(getCollectionSession(collectionUid).state).toBe('detached');
  });

  it('only lets the pending backend cancel a mounting generation', () => {
    const { collectionPath, collectionUid } = createCollection();
    const pendingBackend = Object.freeze(Object.create(null));
    const otherBackend = Object.freeze(Object.create(null));
    authorizeCollectionSession(collectionPath, collectionUid);
    const mount = beginCollectionMount(collectionPath, collectionUid, pendingBackend);

    expect(beginCollectionTeardown(collectionPath, collectionUid, false, {
      backendToken: otherBackend
    })).toBeNull();
    expect(getCollectionSession(collectionUid).state).toBe('mounting');

    const teardown = beginCollectionTeardown(collectionPath, collectionUid, false, {
      backendToken: pendingBackend
    });
    expect(() => completeCollectionMount(mount)).toThrow('superseded');
    completeCollectionTeardown(teardown);
  });

  it('keeps failed teardown cleanup retryable for the same identity', () => {
    const { collectionPath, collectionUid } = createCollection();
    authorizeCollectionSession(collectionPath, collectionUid);
    mountCollection(collectionPath, collectionUid);
    const firstTeardown = beginCollectionTeardown(collectionPath, collectionUid);
    failCollectionTeardown(firstTeardown);

    const retry = beginCollectionTeardown(collectionPath, collectionUid, true);
    completeCollectionTeardown(retry);

    expect(getCollectionSession(collectionUid).state).toBe('detached');
  });

  it('retains backend and generation ownership across a cleanup retry', async () => {
    const { collectionPath, collectionUid } = createCollection();
    const backend = Object.freeze(Object.create(null));
    const otherBackend = Object.freeze(Object.create(null));
    authorizeCollectionSession(collectionPath, collectionUid);
    mountCollection(collectionPath, collectionUid, backend);
    const operation = acquireCollectionOperation(collectionPath, collectionUid);
    const { generation } = assertCollectionOperation(operation);
    await releaseCollectionOperation(operation);
    const firstTeardown = beginCollectionTeardown(collectionPath, collectionUid, false, {
      backendToken: backend,
      generation
    });
    failCollectionTeardown(firstTeardown);

    expect(beginCollectionTeardown(collectionPath, collectionUid, true, {
      backendToken: otherBackend,
      generation
    })).toBeNull();
    expect(getCollectionSession(collectionUid).state).toBe('cleanup-failed');

    const retry = beginCollectionTeardown(collectionPath, collectionUid, true, {
      backendToken: backend,
      generation
    });
    completeCollectionTeardown(retry);
    expect(getCollectionSession(collectionUid).state).toBe('detached');
  });

  it('keeps teardown generations exclusive and ignores stale failure tokens', () => {
    const { collectionPath, collectionUid } = createCollection();
    authorizeCollectionSession(collectionPath, collectionUid);
    mountCollection(collectionPath, collectionUid);
    const firstTeardown = beginCollectionTeardown(collectionPath, collectionUid);

    expect(() => beginCollectionTeardown(collectionPath, collectionUid, true)).toThrow('not ready');
    failCollectionTeardown(firstTeardown);
    const retry = beginCollectionTeardown(collectionPath, collectionUid, true);

    failCollectionTeardown(firstTeardown);
    expect(getCollectionSession(collectionUid).state).toBe('unmounting');
    expect(() => completeCollectionTeardown(firstTeardown)).toThrow('superseded');
    completeCollectionTeardown(retry);
    expect(getCollectionSession(collectionUid).state).toBe('detached');
  });

  it('allows an explicit detached cleanup retry used by rollback callers', () => {
    const { collectionPath, collectionUid } = createCollection();
    authorizeCollectionSession(collectionPath, collectionUid);
    completeCollectionTeardown(beginCollectionTeardown(collectionPath, collectionUid));

    completeCollectionTeardown(beginCollectionTeardown(collectionPath, collectionUid, true));

    expect(getCollectionSession(collectionUid).state).toBe('detached');
  });

  it('rejects operation tokens after their session is reset', () => {
    const { collectionPath, collectionUid } = createCollection();
    authorizeCollectionSession(collectionPath, collectionUid);
    const mount = beginCollectionMount(collectionPath, collectionUid, defaultBackendToken);

    resetCollectionSessions();

    expect(() => completeCollectionMount(mount)).toThrow('Invalid');
  });

  it('does not let a stale teardown token alter a replacement session', () => {
    const { collectionPath, collectionUid } = createCollection();
    authorizeCollectionSession(collectionPath, collectionUid);
    mountCollection(collectionPath, collectionUid);
    const teardown = beginCollectionTeardown(collectionPath, collectionUid);

    resetCollectionSessions();
    authorizeCollectionSession(collectionPath, collectionUid);
    mountCollection(collectionPath, collectionUid);

    expect(() => completeCollectionTeardown(teardown)).toThrow('Invalid');
    expect(() => failCollectionTeardown(teardown)).toThrow('Invalid');
    expect(getCollectionSession(collectionUid).state).toBe('mounted');
  });

  it('returns immutable session snapshots without identity or backend capabilities', () => {
    const { collectionPath, collectionUid } = createCollection();
    const authorized = authorizeCollectionSession(collectionPath, collectionUid);

    expect(authorized).toEqual({ collectionUid, state: 'authorized' });
    expect(Object.isFrozen(authorized)).toBe(true);
    expect(authorized.identity).toBeUndefined();
    expect(authorized.backendToken).toBeUndefined();
    expect(getCollectionSession(collectionUid)).toEqual(authorized);
  });

  it('only exposes a logical path after re-verifying the registered filesystem identity', () => {
    const { collectionPath, collectionUid } = createCollection();
    authorizeCollectionSession(collectionPath, collectionUid);

    expect(getVerifiedCollectionPath(collectionUid)).toBe(path.resolve(collectionPath));
    fs.rmSync(collectionPath, { recursive: true });
    expect(() => getVerifiedCollectionPath(collectionUid)).toThrow();
  });
});
