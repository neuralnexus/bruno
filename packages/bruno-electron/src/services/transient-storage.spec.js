const mockGetPath = jest.fn();

jest.mock('electron', () => ({
  app: { getPath: (...args) => mockGetPath(...args) }
}));

const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createHmac } = require('node:crypto');
const {
  cleanupStaleTransientStorage,
  cleanupCurrentSessionTransientStorage,
  createTransientDirectory,
  getTransientDirectoryBase,
  removeTransientDirectory,
  stopTransientStorageVerifier
} = require('./transient-storage');

describe('transient storage', () => {
  let userDataPath;
  let externalTargetPath;

  beforeEach(() => {
    userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'bruno-user-data-'));
    mockGetPath.mockReturnValue(userDataPath);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await cleanupCurrentSessionTransientStorage().catch(() => {});
    await stopTransientStorageVerifier();
    fs.rmSync(userDataPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    if (externalTargetPath) {
      fs.rmSync(externalTargetPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      externalTargetPath = null;
    }
    mockGetPath.mockReset();
  });

  it('removes crash-orphaned transient roots before starting a new session', async () => {
    const staleRoot = path.join(getTransientDirectoryBase(), 'bruno-stale');
    fs.mkdirSync(staleRoot, { recursive: true });
    fs.writeFileSync(path.join(staleRoot, 'request.bru'), 'authorization: secret');

    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000);
    try {
      await cleanupStaleTransientStorage();
    } finally {
      now.mockRestore();
    }

    expect(fs.existsSync(staleRoot)).toBe(false);
    expect(fs.statSync(getTransientDirectoryBase()).isDirectory()).toBe(true);
  });

  it('creates a private transient root with the requested prefix', async () => {
    await cleanupStaleTransientStorage();
    const transientRoot = createTransientDirectory('bruno-scratch-');

    expect(path.dirname(transientRoot)).toBe(getTransientDirectoryBase());
    expect(path.basename(transientRoot)).toMatch(/^bruno-scratch-/);
    if (process.platform !== 'win32') {
      expect(fs.statSync(getTransientDirectoryBase()).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(transientRoot, '.owner.json')).mode & 0o777).toBe(0o600);
    }
  });

  it('writes a distinct owner ID bound to each canonical root and bigint identity', async () => {
    await cleanupStaleTransientStorage();
    const firstRoot = createTransientDirectory('bruno-');
    const secondRoot = createTransientDirectory('bruno-');
    const firstOwner = JSON.parse(fs.readFileSync(path.join(firstRoot, '.owner.json'), 'utf8'));
    const secondOwner = JSON.parse(fs.readFileSync(path.join(secondRoot, '.owner.json'), 'utf8'));
    const firstStats = fs.lstatSync(firstRoot, { bigint: true });

    expect(firstOwner.version).toBe(1);
    expect(firstOwner.ownerId).not.toBe(secondOwner.ownerId);
    expect(firstOwner.rootPath).toBe(fs.realpathSync.native(firstRoot));
    expect(firstOwner.rootDev).toBe(firstStats.dev.toString());
    expect(firstOwner.rootIno).toBe(firstStats.ino.toString());
  });

  it('does not let copied live owner metadata preserve a different root', async () => {
    await cleanupStaleTransientStorage();
    const liveRoot = createTransientDirectory('bruno-');
    const copiedOwnerRoot = path.join(getTransientDirectoryBase(), 'bruno-copied-owner');
    fs.mkdirSync(copiedOwnerRoot);
    fs.copyFileSync(
      path.join(liveRoot, '.owner.json'),
      path.join(copiedOwnerRoot, '.owner.json')
    );

    await cleanupStaleTransientStorage();

    expect(fs.statSync(liveRoot).isDirectory()).toBe(true);
    expect(fs.existsSync(copiedOwnerRoot)).toBe(false);
  });

  it('removes an old root with malformed ownership metadata', async () => {
    const transientRoot = path.join(getTransientDirectoryBase(), 'bruno-malformed-owner');
    fs.mkdirSync(transientRoot, { recursive: true });
    fs.writeFileSync(path.join(transientRoot, '.owner.json'), '{truncated');
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000);
    try {
      await cleanupStaleTransientStorage();
    } finally {
      now.mockRestore();
    }

    expect(fs.existsSync(transientRoot)).toBe(false);
  });

  it('preserves roots owned by the current app session', async () => {
    await cleanupStaleTransientStorage();
    const transientRoot = createTransientDirectory('bruno-');

    await cleanupStaleTransientStorage();

    expect(fs.statSync(transientRoot).isDirectory()).toBe(true);
  });

  it('removes every root owned by the current session during clean shutdown', async () => {
    await cleanupStaleTransientStorage();
    const collectionRoot = createTransientDirectory('bruno-');
    const scratchRoot = createTransientDirectory('bruno-scratch-');

    await stopTransientStorageVerifier();
    await cleanupCurrentSessionTransientStorage();

    expect(fs.existsSync(collectionRoot)).toBe(false);
    expect(fs.existsSync(scratchRoot)).toBe(false);
  });

  it('removes a root whose owner process is no longer alive', async () => {
    const base = getTransientDirectoryBase();
    const transientRoot = path.join(base, 'bruno-dead-owner');
    fs.mkdirSync(transientRoot, { recursive: true });
    const rootStats = fs.lstatSync(transientRoot, { bigint: true });
    fs.writeFileSync(path.join(transientRoot, '.owner.json'), JSON.stringify({
      version: 1,
      sessionId: 'dead-session',
      ownerId: '22222222-2222-4222-8222-222222222222',
      verifierPort: 65535,
      verifierToken: '0'.repeat(64),
      rootPath: fs.realpathSync.native(transientRoot),
      rootDev: rootStats.dev.toString(),
      rootIno: rootStats.ino.toString(),
      pid: 424242
    }));
    const kill = jest.spyOn(process, 'kill').mockImplementation((pid) => {
      if (pid === 424242) throw Object.assign(new Error('missing'), { code: 'ESRCH' });
      return true;
    });

    try {
      await cleanupStaleTransientStorage();
      expect(fs.existsSync(transientRoot)).toBe(false);
    } finally {
      kill.mockRestore();
    }
  });

  it('preserves a root only while its owning app session answers verification', async () => {
    await cleanupStaleTransientStorage();
    const token = 'a'.repeat(64);
    const verifier = net.createServer((socket) => {
      let challenge = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => {
        challenge += chunk;
        if (challenge.endsWith('\n')) {
          const challengeText = challenge.slice(0, -1);
          socket.end(createHmac('sha256', token).update(challengeText).digest('hex'));
        }
      });
    });
    await new Promise((resolve, reject) => {
      verifier.once('error', reject);
      verifier.listen(0, '127.0.0.1', resolve);
    });
    verifier.unref();
    const transientRoot = path.join(getTransientDirectoryBase(), 'bruno-other-session');
    fs.mkdirSync(transientRoot);
    const rootStats = fs.lstatSync(transientRoot, { bigint: true });
    fs.writeFileSync(path.join(transientRoot, '.owner.json'), JSON.stringify({
      version: 1,
      sessionId: 'other-session',
      ownerId: '11111111-1111-4111-8111-111111111111',
      verifierPort: verifier.address().port,
      verifierToken: token,
      rootPath: fs.realpathSync.native(transientRoot),
      rootDev: rootStats.dev.toString(),
      rootIno: rootStats.ino.toString(),
      pid: process.ppid
    }));

    try {
      await cleanupStaleTransientStorage();
      expect(fs.statSync(transientRoot).isDirectory()).toBe(true);

      await new Promise((resolve) => verifier.close(resolve));
      await cleanupStaleTransientStorage();
      expect(fs.existsSync(transientRoot)).toBe(false);
    } finally {
      if (verifier.listening) await new Promise((resolve) => verifier.close(resolve));
    }
  });

  it('rejects non-regular, linked, and oversized owner metadata without opening it', async () => {
    const base = getTransientDirectoryBase();
    const nonRegularRoot = path.join(base, 'bruno-non-regular-owner');
    const linkedOwnerRoot = path.join(base, 'bruno-linked-owner');
    const oversizedOwnerRoot = path.join(base, 'bruno-oversized-owner');
    fs.mkdirSync(path.join(nonRegularRoot, '.owner.json'), { recursive: true });
    fs.mkdirSync(linkedOwnerRoot);
    fs.mkdirSync(oversizedOwnerRoot);
    externalTargetPath = fs.mkdtempSync(path.join(os.tmpdir(), 'bruno-owner-target-'));
    const externalOwnerPath = path.join(externalTargetPath, 'owner.json');
    fs.writeFileSync(externalOwnerPath, JSON.stringify({ external: true }));
    fs.symlinkSync(
      process.platform === 'win32' ? externalTargetPath : externalOwnerPath,
      path.join(linkedOwnerRoot, '.owner.json'),
      process.platform === 'win32' ? 'junction' : 'file'
    );
    fs.writeFileSync(path.join(oversizedOwnerRoot, '.owner.json'), 'x'.repeat(20 * 1024));
    const open = jest.spyOn(fs.promises, 'open');
    const futureNow = Date.now() + 6000;
    jest.spyOn(Date, 'now').mockReturnValue(futureNow);

    await cleanupStaleTransientStorage();

    expect(open).not.toHaveBeenCalled();
    expect(fs.existsSync(nonRegularRoot)).toBe(false);
    expect(fs.existsSync(linkedOwnerRoot)).toBe(false);
    expect(fs.existsSync(oversizedOwnerRoot)).toBe(false);
    expect(fs.readFileSync(externalOwnerPath, 'utf8')).toBe(JSON.stringify({ external: true }));
  });

  it('retries EACCES while quarantining with bounded backoff', async () => {
    const staleRoot = path.join(getTransientDirectoryBase(), 'bruno-retry-eacces');
    fs.mkdirSync(staleRoot, { recursive: true });
    const originalRename = fs.promises.rename;
    let failedAttempts = 0;
    const rename = jest.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
      if (source === staleRoot && failedAttempts < 2) {
        failedAttempts += 1;
        throw Object.assign(new Error('locked'), { code: 'EACCES' });
      }
      return originalRename(source, destination);
    });
    jest.spyOn(Math, 'random').mockReturnValue(0);
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000);

    const result = await cleanupStaleTransientStorage();

    expect(result.failures).toHaveLength(0);
    expect(failedAttempts).toBe(2);
    expect(rename).toHaveBeenCalledTimes(3);
    expect(fs.existsSync(staleRoot)).toBe(false);
  });

  it('reports persistent entry lock contention without failing base cleanup', async () => {
    const base = getTransientDirectoryBase();
    const staleRoot = path.join(base, 'bruno-locked');
    const removableRoot = path.join(base, 'bruno-removable');
    fs.mkdirSync(staleRoot, { recursive: true });
    fs.mkdirSync(removableRoot);
    let lockedAttempts = 0;
    const rename = jest.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
      if (source === staleRoot) {
        lockedAttempts += 1;
        throw Object.assign(new Error('locked'), { code: 'EACCES' });
      }
      return fs.renameSync(source, destination);
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(Math, 'random').mockReturnValue(0);
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000);

    const result = await cleanupStaleTransientStorage();

    expect(lockedAttempts).toBe(5);
    expect(rename).toHaveBeenCalledTimes(6);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatchObject({
      entryPath: staleRoot,
      phase: 'clean up',
      quarantinePath: null
    });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(fs.statSync(base).isDirectory()).toBe(true);
    expect(fs.statSync(staleRoot).isDirectory()).toBe(true);
    expect(fs.existsSync(removableRoot)).toBe(false);
  });

  it('treats an entry disappearing during concurrent quarantine as benign', async () => {
    const staleRoot = path.join(getTransientDirectoryBase(), 'bruno-concurrent-cleanup');
    fs.mkdirSync(staleRoot, { recursive: true });
    jest.spyOn(fs.promises, 'rename').mockImplementation(async (source) => {
      if (source === staleRoot) {
        fs.rmSync(source, { recursive: true, force: true });
        throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      }
      throw new Error(`Unexpected rename of ${source}`);
    });
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000);

    const result = await cleanupStaleTransientStorage();

    expect(result.failures).toHaveLength(0);
    expect(fs.existsSync(staleRoot)).toBe(false);
  });

  it('treats ENOENT after a concurrent quarantined removal as benign', async () => {
    const staleRoot = path.join(getTransientDirectoryBase(), 'bruno-concurrent-removal');
    fs.mkdirSync(staleRoot, { recursive: true });
    const originalRmdir = fs.promises.rmdir;
    jest.spyOn(fs.promises, 'rmdir').mockImplementation(async (entryPath) => {
      await originalRmdir(entryPath);
      throw Object.assign(new Error('already removed'), { code: 'ENOENT' });
    });
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000);

    const result = await cleanupStaleTransientStorage();

    expect(result.failures).toHaveLength(0);
    expect(fs.existsSync(staleRoot)).toBe(false);
  });

  it('leaves failed stale removals quarantined and reports their new path', async () => {
    const base = getTransientDirectoryBase();
    const staleRoot = path.join(base, 'bruno-removal-failure');
    fs.mkdirSync(staleRoot, { recursive: true });
    const originalRmdir = fs.promises.rmdir;
    const rmdir = jest.spyOn(fs.promises, 'rmdir').mockImplementation(async (entryPath) => {
      if (path.basename(entryPath).startsWith('.cleanup-')) {
        throw Object.assign(new Error('cannot remove'), { code: 'EIO' });
      }
      return originalRmdir(entryPath);
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000);

    const result = await cleanupStaleTransientStorage();

    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].quarantinePath).toMatch(/\.cleanup-/);
    expect(fs.existsSync(staleRoot)).toBe(false);
    expect(fs.statSync(result.failures[0].quarantinePath).isDirectory()).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);

    rmdir.mockRestore();
    warn.mockRestore();
    const retryResult = await cleanupStaleTransientStorage();
    expect(retryResult.failures).toHaveLength(0);
    expect(fs.existsSync(result.failures[0].quarantinePath)).toBe(false);
  });

  it('retains current-session tracking under the quarantine path when restore fails', async () => {
    await cleanupStaleTransientStorage();
    const transientRoot = createTransientDirectory('bruno-');
    const originalRename = fs.promises.rename;
    const rename = jest.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
      if (path.basename(source).startsWith('.cleanup-') && destination === transientRoot) {
        throw Object.assign(new Error('restore blocked'), { code: 'EEXIST' });
      }
      return originalRename(source, destination);
    });
    const originalUnlink = fs.promises.unlink;
    const unlink = jest.spyOn(fs.promises, 'unlink').mockImplementation(async (entryPath) => {
      if (path.basename(path.dirname(entryPath)).startsWith('.cleanup-')) {
        throw Object.assign(new Error('remove failed'), { code: 'EIO' });
      }
      return originalUnlink(entryPath);
    });

    await expect(removeTransientDirectory(transientRoot)).rejects.toThrow('remains quarantined');
    const quarantinedRoots = fs.readdirSync(getTransientDirectoryBase())
      .filter((name) => name.startsWith('.cleanup-'));
    expect(quarantinedRoots).toHaveLength(1);
    expect(fs.existsSync(transientRoot)).toBe(false);

    rename.mockRestore();
    unlink.mockRestore();
    await removeTransientDirectory(transientRoot);
    expect(fs.existsSync(path.join(getTransientDirectoryBase(), quarantinedRoots[0]))).toBe(false);
  });

  it('re-establishes quarantine ownership when rename changes the reported entry ID', async () => {
    const staleRoot = path.join(getTransientDirectoryBase(), 'bruno-identity-changing-rename');
    fs.mkdirSync(staleRoot, { recursive: true });
    const originalLstat = fs.lstatSync.bind(fs);
    jest.spyOn(fs, 'lstatSync').mockImplementation((pathname, options) => {
      const stats = originalLstat(pathname, options);
      if (!path.basename(pathname).startsWith('.cleanup-') || !options?.bigint) return stats;
      return new Proxy(stats, {
        get(target, property) {
          if (property === 'ino') return target.ino + 1000n;
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        }
      });
    });
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000);

    const result = await cleanupStaleTransientStorage();

    expect(result.failures).toHaveLength(0);
    expect(fs.existsSync(staleRoot)).toBe(false);
    expect(fs.readdirSync(getTransientDirectoryBase()).filter((name) => name.startsWith('.cleanup-'))).toEqual([]);
  });

  it('retries destination identity inspection after a successful quarantine rename', async () => {
    const staleRoot = path.join(getTransientDirectoryBase(), 'bruno-post-rename-contention');
    fs.mkdirSync(staleRoot, { recursive: true });
    const originalLstat = fs.lstatSync.bind(fs);
    let destinationInspections = 0;
    jest.spyOn(fs, 'lstatSync').mockImplementation((pathname, options) => {
      if (path.basename(pathname).startsWith('.cleanup-')
        && options?.bigint
        && ++destinationInspections === 1) {
        throw Object.assign(new Error('quarantine identity is temporarily busy'), { code: 'EBUSY' });
      }
      return originalLstat(pathname, options);
    });
    jest.spyOn(Math, 'random').mockReturnValue(0);
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000);

    const result = await cleanupStaleTransientStorage();

    expect(result.failures).toHaveLength(0);
    expect(destinationInspections).toBeGreaterThan(1);
    expect(fs.existsSync(staleRoot)).toBe(false);
    expect(fs.readdirSync(getTransientDirectoryBase()).filter((name) => name.startsWith('.cleanup-'))).toEqual([]);
  });

  it('serializes concurrent cleanup of the same tracked root', async () => {
    await cleanupStaleTransientStorage();
    const transientRoot = createTransientDirectory('bruno-');
    const originalRename = fs.promises.rename;
    let releaseRename;
    const renameGate = new Promise((resolve) => {
      releaseRename = resolve;
    });
    let renameAttempts = 0;
    jest.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
      renameAttempts += 1;
      await renameGate;
      return originalRename(source, destination);
    });

    const firstRemoval = removeTransientDirectory(transientRoot);
    const secondRemoval = removeTransientDirectory(transientRoot);
    releaseRename();
    await Promise.all([firstRemoval, secondRemoval]);

    expect(renameAttempts).toBe(1);
    expect(fs.existsSync(transientRoot)).toBe(false);
  });

  it('fails closed if a newly-created root changes identity before failure cleanup', async () => {
    await cleanupStaleTransientStorage();
    externalTargetPath = fs.mkdtempSync(path.join(os.tmpdir(), 'bruno-create-failure-target-'));
    const originalWriteFile = fs.writeFileSync;
    let replacedRoot;
    const writeFile = jest.spyOn(fs, 'writeFileSync').mockImplementation((filename, ...args) => {
      if (path.basename(filename) === '.owner.json') {
        replacedRoot = path.dirname(filename);
        fs.rmSync(replacedRoot, { recursive: true, force: true });
        fs.symlinkSync(externalTargetPath, replacedRoot, process.platform === 'win32' ? 'junction' : 'dir');
        throw Object.assign(new Error('metadata write failed'), { code: 'EIO' });
      }
      return originalWriteFile(filename, ...args);
    });

    expect(() => createTransientDirectory('bruno-')).toThrow('safely remove a transient root');
    expect(fs.statSync(externalTargetPath).isDirectory()).toBe(true);
    expect(fs.lstatSync(replacedRoot).isSymbolicLink()).toBe(true);

    writeFile.mockRestore();
    fs.unlinkSync(replacedRoot);
    await cleanupCurrentSessionTransientStorage();
  });

  it('rejects a transient base that is a symlink or junction', async () => {
    const base = getTransientDirectoryBase();
    fs.mkdirSync(path.dirname(base), { recursive: true });
    externalTargetPath = fs.mkdtempSync(path.join(os.tmpdir(), 'bruno-transient-target-'));
    fs.symlinkSync(externalTargetPath, base, process.platform === 'win32' ? 'junction' : 'dir');

    await expect(cleanupStaleTransientStorage()).rejects.toThrow('regular directory');
    expect(fs.statSync(externalTargetPath).isDirectory()).toBe(true);
  });

  it('rejects a symlink or junction at the transient storage parent', async () => {
    const parent = path.join(userDataPath, 'tmp');
    externalTargetPath = fs.mkdtempSync(path.join(os.tmpdir(), 'bruno-transient-parent-'));
    fs.symlinkSync(externalTargetPath, parent, process.platform === 'win32' ? 'junction' : 'dir');

    await expect(cleanupStaleTransientStorage()).rejects.toThrow('parent must be a regular directory');
    expect(fs.statSync(externalTargetPath).isDirectory()).toBe(true);
  });
});
