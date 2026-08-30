const {
  sanitizeName,
  validateName,
  isWSLPath,
  normalizeWSLPath,
  normalizeAndResolvePath,
  isLargeFile,
  getMovePathKey,
  getMoveLockPath,
  moveCollectionDirectory
} = require('./filesystem.js');
const fs = require('fs-extra');
const fsPromises = require('fs/promises');
const os = require('os');
const path = require('path');

describe('sanitizeName', () => {
  it('should replace invalid characters with hyphens', () => {
    expect(sanitizeName(
      'valid<>:"/\|?*\x00\x01\x02\x03\x04\x05\x06\x07\x08\x09\x0A\x0B\x0C\x0D\x0E\x0F\x10\x11\x12\x13\x14\x15\x16\x17\x18\x19\x1A\x1B\x1C\x1D\x1E\x1F'
    )).toEqual('valid----------------------------------------');

    expect(sanitizeName(
      '<>:"/\|?*\x00\x01\x02\x03\x04\x05\x06\x07\x08\x09\x0A\x0B\x0C\x0D\x0E\x0F\x10\x11\x12\x13\x14\x15\x16\x17\x18\x19\x1A\x1B\x1C\x1D\x1E\x1Fvalid<>:"/\|?*\x00\x01\x02\x03\x04\x05\x06\x07\x08\x09\x0A\x0B\x0C\x0D\x0E\x0F\x10\x11\x12\x13\x14\x15\x16\x17\x18\x19\x1A\x1B\x1C\x1D\x1E\x1F'
    )).toEqual('valid----------------------------------------');
  });

  it('should not modify valid directory names', () => {
    const input = 'my-directory';
    expect(sanitizeName(input)).toEqual(input);
  });

  it('should replace multiple invalid characters with a single hyphen', () => {
    const input = 'my<>invalid?directory';
    const expectedOutput = 'my--invalid-directory';
    expect(sanitizeName(input)).toEqual(expectedOutput);
  });

  it('should handle names with slashes', () => {
    const input = 'my/invalid/directory';
    const expectedOutput = 'my-invalid-directory';
    expect(sanitizeName(input)).toEqual(expectedOutput);
  });
});

describe('validateName', () => {
  it('rejects Windows device names even when they have an extension', () => {
    for (const name of [
      'CON.json',
      'nul.txt',
      'CLOCK$.bru',
      'CONIN$.bru',
      'CONOUT$.bru',
      'CONERR$.bru',
      'COM0.bru',
      'COM1.bru',
      'COM¹.bru',
      'LPT0.bru',
      'LPT².bru'
    ]) {
      expect(validateName(name)).toBe(false);
    }
    expect(validateName('console.json')).toBe(true);
  });

  it('counts the extension in final-component limits', () => {
    expect(validateName(`${'a'.repeat(251)}.bru`)).toBe(true);
    expect(validateName(`${'a'.repeat(252)}.bru`)).toBe(false);
  });

  it('enforces both UTF-8 byte and UTF-16 code-unit limits', () => {
    expect(validateName('é'.repeat(127))).toBe(true);
    expect(validateName('é'.repeat(128))).toBe(false);
    expect(validateName('a'.repeat(255))).toBe(true);
    expect(validateName('a'.repeat(256))).toBe(false);
  });
});

describe('isLargeFile', () => {
  let existsSyncSpy;
  let lstatSyncSpy;
  let statSyncSpy;

  beforeEach(() => {
    existsSyncSpy = jest.spyOn(fs, 'existsSync');
    lstatSyncSpy = jest.spyOn(fs, 'lstatSync');
    statSyncSpy = jest.spyOn(fs, 'statSync');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('should return false when file size is below default threshold (10MB)', () => {
    existsSyncSpy.mockReturnValue(true);
    lstatSyncSpy.mockReturnValue({ isFile: () => true });
    statSyncSpy.mockReturnValue({ size: 5 * 1024 * 1024 }); // 5MB

    expect(isLargeFile('/path/small.bin')).toBe(false);
  });

  it('should return true when file size is above default threshold (10MB)', () => {
    existsSyncSpy.mockReturnValue(true);
    lstatSyncSpy.mockReturnValue({ isFile: () => true });
    statSyncSpy.mockReturnValue({ size: 15 * 1024 * 1024 }); // 15MB

    expect(isLargeFile('/path/large.bin')).toBe(true);
  });

  it('should respect custom threshold (args true or false)', () => {
    existsSyncSpy.mockReturnValue(true);
    lstatSyncSpy.mockReturnValue({ isFile: () => true });
    statSyncSpy.mockReturnValue({ size: 50 });

    expect(isLargeFile('/path/file.bin', 100)).toBe(false); // 50 < 100
    expect(isLargeFile('/path/file.bin', 10)).toBe(true); // 50 > 10
  });

  it('should throw on invalid values (not a file)', () => {
    existsSyncSpy.mockReturnValue(false);
    lstatSyncSpy.mockReturnValue({ isFile: () => false });

    expect(() => isLargeFile('/path/not-a-file.bin')).toThrow('File /path/not-a-file.bin is not a file');
  });
});

describe('WSL Path Utilities', () => {
  describe('isWSLPath', () => {
    it('should identify WSL paths starting with double backslash', () => {
      expect(isWSLPath('\\\\wsl.localhost\\Ubuntu\\home\\user')).toBe(true);
    });

    it('should identify WSL paths starting with double forward slash', () => {
      expect(isWSLPath('//wsl.localhost/Ubuntu/home/user')).toBe(true);
    });

    it('should identify WSL paths starting with /wsl.localhost/', () => {
      expect(isWSLPath('/wsl.localhost/Ubuntu/home/user')).toBe(true);
    });

    it('should identify WSL paths starting with \\wsl.localhost', () => {
      expect(isWSLPath('\\wsl.localhost\\Ubuntu\\home\\user')).toBe(true);
    });

    it('should return false for non-WSL paths', () => {
      expect(isWSLPath('C:\\Users\\user\\Documents')).toBe(false);
      expect(isWSLPath('/home/user/documents')).toBe(false);
      expect(isWSLPath('relative/path')).toBe(false);
    });
  });

  describe('normalizeWSLPath', () => {
    it('should convert forward slash WSL paths to backslash format', () => {
      const input = '/wsl.localhost/Ubuntu/home/user/file.txt';
      const expected = '\\\\wsl.localhost\\Ubuntu\\home\\user\\file.txt';
      expect(normalizeWSLPath(input)).toBe(expected);
    });

    it('should handle paths already in backslash format', () => {
      const input = '\\\\wsl.localhost\\Ubuntu\\home\\user\\file.txt';
      expect(normalizeWSLPath(input)).toBe(input);
    });

    it('should convert mixed slash formats to backslash format', () => {
      const input = '/wsl.localhost\\Ubuntu/home\\user/file.txt';
      const expected = '\\\\wsl.localhost\\Ubuntu\\home\\user\\file.txt';
      expect(normalizeWSLPath(input)).toBe(expected);
    });
  });

  describe('normalizeAndResolvePath with WSL paths', () => {
    it('should normalize WSL paths', () => {
      const input = '/wsl.localhost/Ubuntu/home/user/file.txt';
      const expected = '\\\\wsl.localhost\\Ubuntu\\home\\user\\file.txt';
      expect(normalizeAndResolvePath(input)).toBe(expected);
    });

    it('should handle already normalized WSL paths', () => {
      const input = '\\\\wsl.localhost\\Ubuntu\\home\\user\\file.txt';
      expect(normalizeAndResolvePath(input)).toBe(input);
    });
  });
});

describe('Windows collection move path keys', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    ['C:\\Work\\Collection', '\\\\?\\C:\\Work\\Collection'],
    ['\\\\server\\share\\Collection', '\\\\?\\UNC\\server\\share\\Collection']
  ])('normalizes %s and its device-path alias to one key and lock', (regularPath, devicePath) => {
    jest.spyOn(os, 'platform').mockReturnValue('win32');

    expect(getMovePathKey(devicePath)).toBe(getMovePathKey(regularPath));
    expect(path.win32.basename(getMoveLockPath(devicePath)))
      .toBe(path.win32.basename(getMoveLockPath(regularPath)));
  });
});

describe('moveCollectionDirectory', () => {
  let workDir;

  const errorWithCode = (code, message = code) => Object.assign(new Error(message), { code });

  const createCollection = async (name, marker = name) => {
    const collectionPath = path.join(workDir, name);
    await fs.ensureDir(path.join(collectionPath, 'folder'));
    await fs.writeFile(path.join(collectionPath, 'bruno.json'), JSON.stringify({ marker }));
    await fs.writeFile(path.join(collectionPath, 'folder', 'request.bru'), `meta { name: ${marker} }`);
    return collectionPath;
  };

  const moveArtifacts = (directory) => fs.readdirSync(directory)
    .filter((name) => name.startsWith('.bruno-move-') && name.endsWith('.lock'));

  const tombstoneArtifacts = (directory) => fs.readdirSync(directory)
    .filter((name) => name.startsWith('.bruno-move-tombstone-'));

  const isTombstonePath = (pathname) => path.basename(pathname).startsWith('.bruno-move-tombstone-');

  const readMoveJournals = (lockPath) => fs.readdirSync(lockPath)
    .filter((name) => /^journal-\d{6}\.json$/.test(name))
    .sort()
    .map((name) => ({ name, entry: JSON.parse(fs.readFileSync(path.join(lockPath, name), 'utf8')) }));

  const forceCopyFallback = (source, destination) => {
    const realRename = fsPromises.rename.bind(fsPromises);
    return jest.spyOn(fsPromises, 'rename').mockImplementation(async (from, to) => {
      if (from === source && to === destination) throw errorWithCode('EXDEV');
      return realRename(from, to);
    });
  };

  beforeEach(async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bruno-move-test-'));
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await fs.remove(workDir);
  });

  it('moves a collection directory with its nested contents to a new location', async () => {
    const source = path.join(workDir, 'source-collection');
    const destination = path.join(workDir, 'collections', 'source-collection');
    await fs.ensureDir(path.join(source, 'folder'));
    await fs.writeFile(path.join(source, 'bruno.json'), '{"name":"test"}');
    await fs.writeFile(path.join(source, 'folder', 'request.bru'), 'meta {}');

    await moveCollectionDirectory(source, destination);

    expect(fs.existsSync(source)).toBe(false);
    expect(fs.readFileSync(path.join(destination, 'bruno.json'), 'utf8')).toBe('{"name":"test"}');
    expect(fs.readFileSync(path.join(destination, 'folder', 'request.bru'), 'utf8')).toBe('meta {}');
  });

  it('throws and leaves the source intact when the destination already exists', async () => {
    const source = path.join(workDir, 'source-collection');
    const destination = path.join(workDir, 'existing-collection');
    await fs.ensureDir(source);
    await fs.writeFile(path.join(source, 'bruno.json'), '{"name":"test"}');
    await fs.ensureDir(destination);

    await expect(moveCollectionDirectory(source, destination)).rejects.toThrow();

    // source must remain untouched so the caller can safely retry / roll back
    expect(fs.existsSync(path.join(source, 'bruno.json'))).toBe(true);
  });

  it('rejects invalid destination final components before touching the source', async () => {
    const source = await createCollection('valid-source');
    const destination = path.join(workDir, 'CON.json');

    await expect(moveCollectionDirectory(source, destination)).rejects.toMatchObject({ code: 'EINVAL' });

    expect(fs.existsSync(path.join(source, 'bruno.json'))).toBe(true);
    expect(fs.existsSync(destination)).toBe(false);
  });

  it('leaves the source intact and cleans staging when the direct rename fails', async () => {
    const source = await createCollection('rename-source');
    await fs.remove(path.join(source, 'folder'));
    const destination = path.join(workDir, 'rename-destination');
    const realRename = fsPromises.rename.bind(fsPromises);
    jest.spyOn(fsPromises, 'rename').mockImplementation(async (from, to) => {
      if (from === source && to === destination) {
        throw errorWithCode('EIO', 'injected rename failure');
      }
      return realRename(from, to);
    });

    await expect(moveCollectionDirectory(source, destination)).rejects.toThrow('injected rename failure');

    expect(fs.existsSync(path.join(source, 'bruno.json'))).toBe(true);
    expect(fs.existsSync(destination)).toBe(false);
    expect(moveArtifacts(workDir)).toEqual([]);
  });

  it('does not remove the source when an EXDEV fallback copy fails verification', async () => {
    const source = await createCollection('copy-source');
    await fs.remove(path.join(source, 'folder'));
    const destination = path.join(workDir, 'copy-destination');
    const realRename = fsPromises.rename.bind(fsPromises);
    jest.spyOn(fsPromises, 'rename').mockImplementation(async (from, to) => {
      if (from === source && to === destination) throw errorWithCode('EXDEV');
      return realRename(from, to);
    });
    const realCopy = fs.copy.bind(fs);
    jest.spyOn(fs, 'copy').mockImplementation(async (from, to, options) => {
      await realCopy(from, to, options);
      await fs.writeFile(path.join(to, 'bruno.json'), '{"corrupted":true}');
    });

    await expect(moveCollectionDirectory(source, destination)).rejects.toThrow(/verification failed/i);

    expect(fs.existsSync(path.join(source, 'bruno.json'))).toBe(true);
    expect(fs.existsSync(destination)).toBe(false);
    expect(moveArtifacts(workDir)).toEqual([]);
  });

  it('durably journals the verified source snapshot before fallback copy starts', async () => {
    const source = await createCollection('snapshot-source');
    const destination = path.join(workDir, 'snapshot-destination');
    forceCopyFallback(source, destination);
    const realCopy = fs.copy.bind(fs);
    let journalAtCopy;
    jest.spyOn(fs, 'copy').mockImplementation(async (from, to, options) => {
      const lockPath = path.join(workDir, moveArtifacts(workDir)[0]);
      journalAtCopy = readMoveJournals(lockPath).at(-1).entry;
      return realCopy(from, to, options);
    });

    await moveCollectionDirectory(source, destination);

    expect(journalAtCopy.state).toBe('source-verified');
    expect(journalAtCopy.snapshot.entries.map((entry) => entry.path)).toEqual([
      '',
      'bruno.json',
      'folder',
      'folder/request.bru'
    ]);
    expect(journalAtCopy.snapshot.entries.every((entry) => typeof entry.identity.dev === 'string')).toBe(true);
  });

  it('aborts and removes staging when the source is edited during fallback copy', async () => {
    const source = await createCollection('edited-copy-source');
    const destination = path.join(workDir, 'edited-copy-destination');
    forceCopyFallback(source, destination);
    const realCopy = fs.copy.bind(fs);
    jest.spyOn(fs, 'copy').mockImplementation(async (from, to, options) => {
      await realCopy(from, to, options);
      await fs.writeFile(path.join(source, 'bruno.json'), '{"edited":true}');
    });

    await expect(moveCollectionDirectory(source, destination)).rejects.toMatchObject({ code: 'ESTALE' });

    expect(fs.readFileSync(path.join(source, 'bruno.json'), 'utf8')).toBe('{"edited":true}');
    expect(fs.existsSync(destination)).toBe(false);
    expect(moveArtifacts(workDir)).toEqual([]);
  });

  it('detects source root replacement even when replacement content is identical', async () => {
    const source = await createCollection('replaced-root-source');
    const displacedSource = path.join(workDir, 'displaced-original-source');
    const destination = path.join(workDir, 'replaced-root-destination');
    forceCopyFallback(source, destination);
    const realCopy = fs.copy.bind(fs);
    jest.spyOn(fs, 'copy').mockImplementation(async (from, to, options) => {
      await realCopy(from, to, options);
      await fsPromises.rename(source, displacedSource);
      await realCopy(displacedSource, source, options);
    });

    await expect(moveCollectionDirectory(source, destination)).rejects.toMatchObject({ code: 'ESTALE' });

    expect(fs.existsSync(path.join(source, 'bruno.json'))).toBe(true);
    expect(fs.existsSync(displacedSource)).toBe(true);
    expect(fs.existsSync(destination)).toBe(false);
    expect(moveArtifacts(workDir)).toEqual([]);
  });

  it('rolls back the published copy when the source changes during destination verification', async () => {
    const source = await createCollection('published-edit-source');
    const destination = path.join(workDir, 'published-edit-destination');
    forceCopyFallback(source, destination);
    const realLstat = fsPromises.lstat.bind(fsPromises);
    let edited = false;
    jest.spyOn(fsPromises, 'lstat').mockImplementation(async (pathname, options) => {
      const stats = await realLstat(pathname, options);
      if (!edited && pathname === destination && options && options.bigint) {
        edited = true;
        await fs.writeFile(path.join(source, 'bruno.json'), '{"edited-after-publish":true}');
      }
      return stats;
    });

    await expect(moveCollectionDirectory(source, destination)).rejects.toMatchObject({ code: 'ESTALE' });

    expect(edited).toBe(true);
    expect(fs.readFileSync(path.join(source, 'bruno.json'), 'utf8')).toBe('{"edited-after-publish":true}');
    expect(fs.existsSync(destination)).toBe(false);
    expect(moveArtifacts(workDir)).toEqual([]);
  });

  it('does not publish or remove the source when flushing a staged copy fails', async () => {
    const source = await createCollection('fsync-source');
    await fs.remove(path.join(source, 'folder'));
    const destination = path.join(workDir, 'fsync-destination');
    const realRename = fsPromises.rename.bind(fsPromises);
    jest.spyOn(fsPromises, 'rename').mockImplementation(async (from, to) => {
      if (from === source && to === destination) throw errorWithCode('EXDEV');
      return realRename(from, to);
    });
    const realOpen = fsPromises.open.bind(fsPromises);
    jest.spyOn(fsPromises, 'open').mockImplementation(async (pathname, flags, mode) => {
      const handle = await realOpen(pathname, flags, mode);
      const isStagedConfig = pathname.includes(`${path.sep}stage-`)
        && pathname.includes(`${path.sep}payload${path.sep}`)
        && path.basename(pathname) === 'bruno.json';
      if (!isStagedConfig || flags !== 'r') return handle;
      return {
        sync: async () => {
          throw errorWithCode('EIO', 'injected staged fsync failure');
        },
        close: handle.close.bind(handle)
      };
    });

    await expect(moveCollectionDirectory(source, destination)).rejects.toThrow('injected staged fsync failure');

    expect(fs.existsSync(path.join(source, 'bruno.json'))).toBe(true);
    expect(fs.existsSync(destination)).toBe(false);
    expect(moveArtifacts(workDir)).toEqual([]);
  });

  it('uses write-capable handles for Windows staged copies without changing source permissions', async () => {
    const source = await createCollection('windows-sync-source');
    const sourceConfig = path.join(source, 'bruno.json');
    const destination = path.join(workDir, 'windows-sync-destination');
    await fsPromises.chmod(sourceConfig, 0o444);
    jest.spyOn(os, 'platform').mockReturnValue('win32');

    const realOpen = fsPromises.open.bind(fsPromises);
    const stagedOpenFlags = [];
    jest.spyOn(fsPromises, 'open').mockImplementation(async (pathname, flags, mode) => {
      if (pathname.includes(`${path.sep}stage-`) && pathname.includes(`${path.sep}payload${path.sep}`)) {
        if (['bruno.json', 'request.bru'].includes(path.basename(pathname))) stagedOpenFlags.push(flags);
      }
      return realOpen(pathname, flags, mode);
    });
    const realChmod = fsPromises.chmod.bind(fsPromises);
    const chmodPaths = [];
    jest.spyOn(fsPromises, 'chmod').mockImplementation(async (pathname, mode) => {
      chmodPaths.push(pathname);
      return realChmod(pathname, mode);
    });

    await moveCollectionDirectory(source, destination);

    expect(stagedOpenFlags.length).toBeGreaterThan(0);
    expect(new Set(stagedOpenFlags)).toEqual(new Set(['r+']));
    expect(chmodPaths).not.toContain(sourceConfig);
    if (process.platform !== 'win32') {
      expect((await fsPromises.stat(path.join(destination, 'bruno.json'))).mode & 0o777).toBe(0o444);
    }
  });

  it('aborts before detachment when the live source is changed at the detach boundary', async () => {
    const source = await createCollection('detach-mutation-source');
    const destination = path.join(workDir, 'detach-mutation-destination');
    const realRename = fsPromises.rename.bind(fsPromises);
    jest.spyOn(fsPromises, 'rename').mockImplementation(async (from, to) => {
      if (from === source && to === destination) throw errorWithCode('EXDEV');
      if (from === source && isTombstonePath(to)) {
        await fs.writeFile(path.join(source, 'created-during-detach.bru'), 'new source data');
        throw errorWithCode('EIO', 'injected detach race');
      }
      return realRename(from, to);
    });

    await expect(moveCollectionDirectory(source, destination)).rejects.toThrow('injected detach race');

    expect(fs.readFileSync(path.join(source, 'created-during-detach.bru'), 'utf8')).toBe('new source data');
    expect(fs.existsSync(destination)).toBe(false);
    expect(moveArtifacts(workDir)).toEqual([]);
    expect(tombstoneArtifacts(workDir)).toEqual([]);
  });

  it('preserves a new namespace created at the old source path during tombstone recovery', async () => {
    const source = await createCollection('detached-path-source', 'original');
    const destination = path.join(workDir, 'detached-path-destination');
    forceCopyFallback(source, destination);
    const realRemove = fs.remove.bind(fs);
    let removalInterrupted = false;
    const removeSpy = jest.spyOn(fs, 'remove').mockImplementation(async (pathname) => {
      if (isTombstonePath(pathname) && !removalInterrupted) {
        removalInterrupted = true;
        await fs.ensureDir(source);
        await fs.writeFile(path.join(source, 'bruno.json'), JSON.stringify({ marker: 'replacement' }));
        await fs.writeFile(path.join(source, 'new-entry.bru'), 'unrelated');
        throw errorWithCode('EIO', 'interrupt owned tombstone removal');
      }
      return realRemove(pathname);
    });

    await expect(moveCollectionDirectory(source, destination)).rejects.toMatchObject({
      recoveryJournalPath: expect.any(String)
    });
    removeSpy.mockRestore();
    await expect(moveCollectionDirectory(source, destination)).resolves.toBeUndefined();

    expect(JSON.parse(fs.readFileSync(path.join(source, 'bruno.json'), 'utf8')).marker).toBe('replacement');
    expect(fs.readFileSync(path.join(source, 'new-entry.bru'), 'utf8')).toBe('unrelated');
    expect(JSON.parse(fs.readFileSync(path.join(destination, 'bruno.json'), 'utf8')).marker).toBe('original');
    expect(tombstoneArtifacts(workDir)).toEqual([]);
  });

  it('recovers a journaled fallback after tombstone removal fails', async () => {
    const source = await createCollection('recovery-source');
    await fs.remove(path.join(source, 'folder'));
    const destination = path.join(workDir, 'recovery-destination');
    const realRename = fsPromises.rename.bind(fsPromises);
    const renameSpy = jest.spyOn(fsPromises, 'rename').mockImplementation(async (from, to) => {
      if (from === source && to === destination) throw errorWithCode('EXDEV');
      return realRename(from, to);
    });
    const realRemove = fs.remove.bind(fs);
    const removeSpy = jest.spyOn(fs, 'remove').mockImplementation(async (pathname) => {
      if (isTombstonePath(pathname)) throw errorWithCode('EIO', 'injected tombstone removal failure');
      return realRemove(pathname);
    });

    await expect(moveCollectionDirectory(source, destination)).rejects.toMatchObject({
      recoveryJournalPath: expect.any(String)
    });
    expect(fs.existsSync(source)).toBe(false);
    expect(fs.existsSync(path.join(destination, 'bruno.json'))).toBe(true);
    expect(moveArtifacts(workDir)).toHaveLength(1);
    expect(tombstoneArtifacts(workDir)).toHaveLength(1);
    if (process.platform !== 'win32') {
      const tombstonePath = path.join(workDir, tombstoneArtifacts(workDir)[0]);
      expect((await fsPromises.stat(tombstonePath)).mode & 0o777).toBe(0o700);
    }

    renameSpy.mockRestore();
    removeSpy.mockRestore();
    await expect(moveCollectionDirectory(source, destination)).resolves.toBeUndefined();

    expect(fs.existsSync(source)).toBe(false);
    expect(fs.existsSync(path.join(destination, 'bruno.json'))).toBe(true);
    expect(moveArtifacts(workDir)).toEqual([]);
    expect(tombstoneArtifacts(workDir)).toEqual([]);
  });

  it('refuses to roll back or delete an identical replacement destination during recovery', async () => {
    const source = await createCollection('replacement-recovery-source');
    await fs.remove(path.join(source, 'folder'));
    const destination = path.join(workDir, 'replacement-recovery-destination');
    const renameSpy = forceCopyFallback(source, destination);
    const realRemove = fs.remove.bind(fs);
    let tombstoneRemovalFailed = false;
    const removeSpy = jest.spyOn(fs, 'remove').mockImplementation(async (pathname) => {
      if (isTombstonePath(pathname) && !tombstoneRemovalFailed) {
        tombstoneRemovalFailed = true;
        throw errorWithCode('EIO', 'retain destination for replacement');
      }
      return realRemove(pathname);
    });

    await expect(moveCollectionDirectory(source, destination)).rejects.toMatchObject({
      recoveryJournalPath: expect.any(String)
    });
    renameSpy.mockRestore();
    removeSpy.mockRestore();

    const replacement = path.join(workDir, 'identical-replacement');
    await fs.copy(destination, replacement);
    await fs.remove(destination);
    await fsPromises.rename(replacement, destination);

    await expect(moveCollectionDirectory(source, destination)).rejects.toMatchObject({ code: 'ESTALE' });

    expect(fs.existsSync(source)).toBe(false);
    expect(fs.readFileSync(path.join(destination, 'bruno.json'), 'utf8')).toContain('replacement-recovery-source');
    expect(moveArtifacts(workDir)).toHaveLength(1);
    expect(tombstoneArtifacts(workDir)).toHaveLength(1);
  });

  it('verifies and finishes deleting an unchanged tombstone subset after partial recursive deletion', async () => {
    const source = await createCollection('partial-delete-source');
    const destination = path.join(workDir, 'partial-delete-destination');
    const renameSpy = forceCopyFallback(source, destination);
    const realRemove = fs.remove.bind(fs);
    let injected = false;
    const removeSpy = jest.spyOn(fs, 'remove').mockImplementation(async (pathname) => {
      if (isTombstonePath(pathname) && !injected) {
        injected = true;
        await realRemove(path.join(pathname, 'folder', 'request.bru'));
        throw errorWithCode('EIO', 'injected partial tombstone deletion');
      }
      return realRemove(pathname);
    });

    await expect(moveCollectionDirectory(source, destination)).rejects.toMatchObject({
      recoveryJournalPath: expect.any(String)
    });
    const lockPath = path.join(workDir, moveArtifacts(workDir)[0]);
    const tombstonePath = path.join(workDir, tombstoneArtifacts(workDir)[0]);
    expect(readMoveJournals(lockPath).at(-1).entry.state).toBe('tombstone-remove-pending');
    expect(fs.existsSync(path.join(tombstonePath, 'folder', 'request.bru'))).toBe(false);
    expect(fs.existsSync(path.join(tombstonePath, 'bruno.json'))).toBe(true);

    renameSpy.mockRestore();
    removeSpy.mockRestore();
    await expect(moveCollectionDirectory(source, destination)).resolves.toBeUndefined();

    expect(fs.existsSync(source)).toBe(false);
    expect(fs.readFileSync(path.join(destination, 'folder', 'request.bru'), 'utf8')).toContain('partial-delete-source');
    expect(moveArtifacts(workDir)).toEqual([]);
    expect(tombstoneArtifacts(workDir)).toEqual([]);
  });

  it('refuses tombstone recovery when a surviving entry was replaced with identical content', async () => {
    const source = await createCollection('changed-subset-source');
    const destination = path.join(workDir, 'changed-subset-destination');
    const renameSpy = forceCopyFallback(source, destination);
    const realRemove = fs.remove.bind(fs);
    let injected = false;
    const removeSpy = jest.spyOn(fs, 'remove').mockImplementation(async (pathname) => {
      if (isTombstonePath(pathname) && !injected) {
        injected = true;
        const configPath = path.join(pathname, 'bruno.json');
        const replacementPath = path.join(pathname, 'bruno.json.replacement');
        const content = await fs.readFile(configPath, 'utf8');
        await realRemove(path.join(pathname, 'folder', 'request.bru'));
        await fs.writeFile(replacementPath, content);
        await fsPromises.rename(replacementPath, configPath);
        throw errorWithCode('EIO', 'injected replacement during partial deletion');
      }
      return realRemove(pathname);
    });

    await expect(moveCollectionDirectory(source, destination)).rejects.toMatchObject({
      recoveryJournalPath: expect.any(String)
    });
    renameSpy.mockRestore();
    removeSpy.mockRestore();

    await expect(moveCollectionDirectory(source, destination)).rejects.toMatchObject({ code: 'ESTALE' });
    expect(fs.existsSync(source)).toBe(false);
    expect(fs.existsSync(destination)).toBe(true);
    expect(moveArtifacts(workDir)).toHaveLength(1);
    expect(tombstoneArtifacts(workDir)).toHaveLength(1);
  });

  it('never deletes an identical replacement of the owned tombstone root', async () => {
    const source = await createCollection('replaced-tombstone-source');
    const destination = path.join(workDir, 'replaced-tombstone-destination');
    forceCopyFallback(source, destination);
    const realRemove = fs.remove.bind(fs);
    let removalInterrupted = false;
    const removeSpy = jest.spyOn(fs, 'remove').mockImplementation(async (pathname) => {
      if (isTombstonePath(pathname) && !removalInterrupted) {
        removalInterrupted = true;
        throw errorWithCode('EIO', 'retain tombstone for replacement');
      }
      return realRemove(pathname);
    });

    await expect(moveCollectionDirectory(source, destination)).rejects.toMatchObject({
      recoveryJournalPath: expect.any(String)
    });
    removeSpy.mockRestore();
    const tombstonePath = path.join(workDir, tombstoneArtifacts(workDir)[0]);
    const replacementPath = path.join(workDir, 'identical-tombstone-replacement');
    await fs.copy(tombstonePath, replacementPath);
    await fs.remove(tombstonePath);
    await fsPromises.rename(replacementPath, tombstonePath);

    await expect(moveCollectionDirectory(source, destination)).rejects.toMatchObject({ code: 'ESTALE' });

    expect(fs.existsSync(tombstonePath)).toBe(true);
    expect(fs.existsSync(destination)).toBe(true);
    expect(moveArtifacts(workDir)).toHaveLength(1);
  });

  it('rejects a tampered Windows move journal using the process ownership capability', async () => {
    const source = await createCollection('windows-journal-tamper-source');
    const destination = path.join(workDir, 'windows-journal-tamper-destination');
    jest.spyOn(os, 'platform').mockReturnValue('win32');
    const realRemove = fs.remove.bind(fs);
    const removeSpy = jest.spyOn(fs, 'remove').mockImplementation(async (pathname) => {
      if (isTombstonePath(pathname)) throw errorWithCode('EIO', 'retain authenticated journal');
      return realRemove(pathname);
    });

    await expect(moveCollectionDirectory(source, destination)).rejects.toMatchObject({
      recoveryJournalPath: expect.any(String)
    });
    removeSpy.mockRestore();
    const lockPath = path.join(workDir, moveArtifacts(workDir)[0]);
    const latestJournal = readMoveJournals(lockPath).at(-1);
    const tampered = { ...latestJournal.entry, destination: path.join(workDir, 'attacker-destination') };
    await fs.writeFile(path.join(lockPath, latestJournal.name), `${JSON.stringify(tampered)}\n`);

    await expect(moveCollectionDirectory(source, destination)).rejects.toMatchObject({ code: 'EACCES' });

    expect(fs.existsSync(destination)).toBe(true);
    expect(tombstoneArtifacts(workDir)).toHaveLength(1);
  });

  it('fails closed when a Windows staged directory is replaced before tombstone recovery', async () => {
    const source = await createCollection('windows-stage-tamper-source');
    const destination = path.join(workDir, 'windows-stage-tamper-destination');
    jest.spyOn(os, 'platform').mockReturnValue('win32');
    const realRemove = fs.remove.bind(fs);
    const removeSpy = jest.spyOn(fs, 'remove').mockImplementation(async (pathname) => {
      if (isTombstonePath(pathname)) throw errorWithCode('EIO', 'retain authenticated stage');
      return realRemove(pathname);
    });

    await expect(moveCollectionDirectory(source, destination)).rejects.toMatchObject({
      recoveryJournalPath: expect.any(String)
    });
    removeSpy.mockRestore();
    const lockPath = path.join(workDir, moveArtifacts(workDir)[0]);
    const manifest = readMoveJournals(lockPath).at(-1).entry;
    const displacedStage = `${manifest.stagePath}-displaced`;
    await fsPromises.rename(manifest.stagePath, displacedStage);
    await fsPromises.mkdir(manifest.stagePath);

    await expect(moveCollectionDirectory(source, destination)).rejects.toMatchObject({ code: 'ESTALE' });

    expect(fs.existsSync(displacedStage)).toBe(true);
    expect(fs.existsSync(destination)).toBe(true);
    expect(tombstoneArtifacts(workDir)).toHaveLength(1);
  });

  it('keeps POSIX ownership and private-mode checks for recovery locks', async () => {
    if (process.platform === 'win32') return;
    const source = await createCollection('posix-lock-mode-source');
    const destination = path.join(workDir, 'posix-lock-mode-destination');
    forceCopyFallback(source, destination);
    const realRemove = fs.remove.bind(fs);
    const removeSpy = jest.spyOn(fs, 'remove').mockImplementation(async (pathname) => {
      if (isTombstonePath(pathname)) throw errorWithCode('EIO', 'retain private lock');
      return realRemove(pathname);
    });

    await expect(moveCollectionDirectory(source, destination)).rejects.toMatchObject({
      recoveryJournalPath: expect.any(String)
    });
    removeSpy.mockRestore();
    const lockPath = path.join(workDir, moveArtifacts(workDir)[0]);
    await fsPromises.chmod(lockPath, 0o755);

    await expect(moveCollectionDirectory(source, destination)).rejects.toMatchObject({ code: 'EACCES' });
    expect(fs.existsSync(lockPath)).toBe(true);
    expect(tombstoneArtifacts(workDir)).toHaveLength(1);
  });

  it('round-trips bigint filesystem identities above Number.MAX_SAFE_INTEGER through recovery', async () => {
    const source = await createCollection('bigint-source');
    const destination = path.join(workDir, 'bigint-destination');
    const expectedIdentity = {
      dev: 900719925474099312345n,
      ino: 900719925474099398765n,
      birthtimeNs: 900719925474099376543n
    };
    forceCopyFallback(source, destination);
    const realLstat = fsPromises.lstat.bind(fsPromises);
    jest.spyOn(fsPromises, 'lstat').mockImplementation(async (pathname, options) => {
      const stats = await realLstat(pathname, options);
      if ((pathname !== source && !isTombstonePath(pathname)) || !options || !options.bigint) return stats;
      return new Proxy(stats, {
        get: (target, property) => {
          if (Object.prototype.hasOwnProperty.call(expectedIdentity, property)) return expectedIdentity[property];
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        }
      });
    });
    const realRemove = fs.remove.bind(fs);
    let removalFailed = false;
    const removeSpy = jest.spyOn(fs, 'remove').mockImplementation(async (pathname) => {
      if (isTombstonePath(pathname) && !removalFailed) {
        removalFailed = true;
        throw errorWithCode('EIO', 'retain bigint journal');
      }
      return realRemove(pathname);
    });

    await expect(moveCollectionDirectory(source, destination)).rejects.toMatchObject({
      recoveryJournalPath: expect.any(String)
    });
    const lockPath = path.join(workDir, moveArtifacts(workDir)[0]);
    const sourceVerified = readMoveJournals(lockPath).find(({ entry }) => entry.state === 'source-verified').entry;
    expect(sourceVerified.sourceIdentity).toEqual({
      dev: expectedIdentity.dev.toString(),
      ino: expectedIdentity.ino.toString(),
      birthtimeNs: expectedIdentity.birthtimeNs.toString()
    });
    expect(sourceVerified.snapshot.entries.find((entry) => entry.path === '').identity).toEqual(sourceVerified.sourceIdentity);

    removeSpy.mockRestore();
    await expect(moveCollectionDirectory(source, destination)).resolves.toBeUndefined();
    expect(fs.existsSync(source)).toBe(false);
    expect(moveArtifacts(workDir)).toEqual([]);
  });

  it.each([
    'prepared',
    'rename-pending',
    'source-verified',
    'copy-complete',
    'publish-pending',
    'published',
    'detach-pending',
    'detached',
    'tombstone-remove-pending'
  ])('recovers and retries after a crash in the %s phase', async (phase) => {
    const source = await createCollection(`phase-${phase}-source`);
    const destination = path.join(workDir, `phase-${phase}-destination`);
    const renameSpy = forceCopyFallback(source, destination);
    const realRemove = fs.remove.bind(fs);
    const removeSpy = jest.spyOn(fs, 'remove').mockImplementation(async (pathname) => {
      if (isTombstonePath(pathname)) throw errorWithCode('EIO', 'retain phase journals');
      return realRemove(pathname);
    });

    await expect(moveCollectionDirectory(source, destination)).rejects.toMatchObject({
      recoveryJournalPath: expect.any(String)
    });
    renameSpy.mockRestore();
    removeSpy.mockRestore();

    const lockPath = path.join(workDir, moveArtifacts(workDir)[0]);
    const journals = readMoveJournals(lockPath);
    const target = journals.find(({ entry }) => entry.state === phase);
    expect(target).toBeDefined();
    for (const journal of journals) {
      if (journal.entry.sequence > target.entry.sequence) fs.unlinkSync(path.join(lockPath, journal.name));
    }

    if (['prepared', 'rename-pending', 'source-verified', 'copy-complete', 'publish-pending', 'published'].includes(phase)) {
      const tombstonePath = path.join(workDir, tombstoneArtifacts(workDir)[0]);
      await fsPromises.rename(tombstonePath, source);
      if (process.platform !== 'win32') {
        const sourceMode = target.entry.snapshot?.entries.find((entry) => entry.path === '')?.mode;
        if (sourceMode !== undefined) await fsPromises.chmod(source, sourceMode);
      }
      await fs.remove(path.join(source, target.entry.ownershipProof.name));
    }

    if (['source-verified', 'copy-complete', 'publish-pending'].includes(phase)) {
      await fsPromises.rename(destination, path.join(target.entry.stagePath, 'payload'));
      if (phase === 'source-verified') {
        await fs.writeFile(path.join(target.entry.stagePath, 'payload', 'bruno.json'), '{"partial":true}');
      }
    } else if (['prepared', 'rename-pending'].includes(phase)) {
      await fs.remove(destination);
    }

    await expect(moveCollectionDirectory(source, destination)).resolves.toBeUndefined();

    expect(fs.existsSync(source)).toBe(false);
    expect(fs.existsSync(path.join(destination, 'bruno.json'))).toBe(true);
    expect(moveArtifacts(workDir)).toEqual([]);
  });

  it('recovers after a crash in the tombstone-removed phase', async () => {
    const source = await createCollection('tombstone-removed-phase-source');
    const destination = path.join(workDir, 'tombstone-removed-phase-destination');
    const renameSpy = forceCopyFallback(source, destination);
    const realRemove = fs.remove.bind(fs);
    let lockRemovalFailed = false;
    const removeSpy = jest.spyOn(fs, 'remove').mockImplementation(async (pathname) => {
      if (!lockRemovalFailed && path.basename(pathname).endsWith('.lock')) {
        lockRemovalFailed = true;
        throw errorWithCode('EIO', 'crash after tombstone removal');
      }
      return realRemove(pathname);
    });

    await expect(moveCollectionDirectory(source, destination)).rejects.toMatchObject({
      recoveryJournalPath: expect.any(String)
    });
    const lockPath = path.join(workDir, moveArtifacts(workDir)[0]);
    expect(readMoveJournals(lockPath).at(-1).entry.state).toBe('tombstone-removed');
    expect(fs.existsSync(source)).toBe(false);
    expect(tombstoneArtifacts(workDir)).toEqual([]);

    renameSpy.mockRestore();
    removeSpy.mockRestore();
    await expect(moveCollectionDirectory(source, destination)).resolves.toBeUndefined();
    expect(moveArtifacts(workDir)).toEqual([]);
  });

  it('recovers after a crash in the atomic renamed phase', async () => {
    const source = await createCollection('renamed-phase-source');
    await fs.remove(path.join(source, 'folder'));
    const destination = path.join(workDir, 'renamed-phase-destination');
    const realRemove = fs.remove.bind(fs);
    const removeSpy = jest.spyOn(fs, 'remove').mockImplementation(async (pathname) => {
      if (path.basename(pathname).startsWith('.bruno-move-')) {
        throw errorWithCode('EIO', 'crash after atomic rename');
      }
      return realRemove(pathname);
    });

    await expect(moveCollectionDirectory(source, destination)).rejects.toMatchObject({
      recoveryJournalPath: expect.any(String)
    });
    const lockPath = path.join(workDir, moveArtifacts(workDir)[0]);
    expect(readMoveJournals(lockPath).at(-1).entry.state).toBe('renamed');
    expect(fs.existsSync(source)).toBe(false);

    removeSpy.mockRestore();
    await expect(moveCollectionDirectory(source, destination)).resolves.toBeUndefined();
    expect(moveArtifacts(workDir)).toEqual([]);
  });

  it('recovers a direct rename when the destination reports a new filesystem identity', async () => {
    const source = await createCollection('identity-changing-rename-source');
    await fs.remove(path.join(source, 'folder'));
    const destination = path.join(workDir, 'identity-changing-rename-destination');
    const realLstat = fsPromises.lstat.bind(fsPromises);
    jest.spyOn(fsPromises, 'lstat').mockImplementation(async (pathname, options) => {
      const stats = await realLstat(pathname, options);
      if (pathname !== destination || !options?.bigint) return stats;
      return new Proxy(stats, {
        get(target, property) {
          if (property === 'ino') return target.ino + 1000n;
          if (property === 'birthtimeNs') return target.birthtimeNs + 1000n;
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        }
      });
    });
    const realRemove = fs.remove.bind(fs);
    let cleanupInterrupted = false;
    const removeSpy = jest.spyOn(fs, 'remove').mockImplementation(async (pathname) => {
      if (!cleanupInterrupted && path.basename(pathname).startsWith('.bruno-move-')) {
        cleanupInterrupted = true;
        throw errorWithCode('EIO', 'interrupt direct-rename cleanup');
      }
      return realRemove(pathname);
    });

    await expect(moveCollectionDirectory(source, destination)).rejects.toMatchObject({
      recoveryJournalPath: expect.any(String)
    });
    removeSpy.mockRestore();

    await expect(moveCollectionDirectory(source, destination)).resolves.toBeUndefined();
    expect(fs.existsSync(source)).toBe(false);
    expect(fs.existsSync(path.join(destination, 'bruno.json'))).toBe(true);
    expect(moveArtifacts(workDir)).toEqual([]);
  });

  it('durably journals an identity-changing direct rename before recovery removes its proof', async () => {
    const source = await createCollection('durable-identity-rename-source');
    await fs.remove(path.join(source, 'folder'));
    const destination = path.join(workDir, 'durable-identity-rename-destination');
    const realRename = fsPromises.rename.bind(fsPromises);
    const realLstat = fsPromises.lstat.bind(fsPromises);
    let directRenameCompleted = false;
    let postRenameCrashInjected = false;
    jest.spyOn(fsPromises, 'rename').mockImplementation(async (from, to) => {
      await realRename(from, to);
      if (from === source && to === destination) directRenameCompleted = true;
    });
    jest.spyOn(fsPromises, 'lstat').mockImplementation(async (pathname, options) => {
      if (directRenameCompleted
        && !postRenameCrashInjected
        && pathname === destination
        && options?.bigint) {
        postRenameCrashInjected = true;
        throw errorWithCode('EIO', 'crash before destination identity was journaled');
      }
      const stats = await realLstat(pathname, options);
      if (!directRenameCompleted || pathname !== destination || !options?.bigint) return stats;
      return new Proxy(stats, {
        get(target, property) {
          if (property === 'ino') return target.ino + 1000n;
          if (property === 'birthtimeNs') return target.birthtimeNs + 1000n;
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        }
      });
    });

    await expect(moveCollectionDirectory(source, destination)).rejects.toMatchObject({
      recoveryJournalPath: expect.any(String)
    });
    const lockPath = path.join(workDir, moveArtifacts(workDir)[0]);
    expect(readMoveJournals(lockPath).at(-1).entry.state).toBe('rename-pending');

    const realRemove = fs.remove.bind(fs);
    let lockCleanupInterrupted = false;
    const removeSpy = jest.spyOn(fs, 'remove').mockImplementation(async (pathname) => {
      if (!lockCleanupInterrupted && pathname === lockPath) {
        lockCleanupInterrupted = true;
        throw errorWithCode('EIO', 'interrupt recovered lock cleanup');
      }
      return realRemove(pathname);
    });
    await expect(moveCollectionDirectory(source, destination)).rejects.toThrow('interrupt recovered lock cleanup');

    const recoveredJournal = readMoveJournals(lockPath).at(-1).entry;
    expect(recoveredJournal.state).toBe('renamed');
    expect(recoveredJournal.destinationIdentity).toEqual(expect.objectContaining({
      dev: expect.any(String),
      ino: expect.any(String),
      birthtimeNs: expect.any(String)
    }));
    expect(fs.readdirSync(destination).some((name) => name.startsWith('.bruno-move-proof-'))).toBe(false);

    removeSpy.mockRestore();
    await expect(moveCollectionDirectory(source, destination)).resolves.toBeUndefined();
    expect(fs.existsSync(path.join(destination, 'bruno.json'))).toBe(true);
    expect(moveArtifacts(workDir)).toEqual([]);
  });

  it('retries Windows-style tombstone and lock cleanup contention with bounded attempts', async () => {
    const source = await createCollection('windows-cleanup-source');
    await fs.remove(path.join(source, 'folder'));
    const destination = path.join(workDir, 'windows-cleanup-destination');
    forceCopyFallback(source, destination);
    jest.spyOn(os, 'platform').mockReturnValue('win32');
    const realRemove = fs.remove.bind(fs);
    let tombstoneAttempts = 0;
    let lockAttempts = 0;
    jest.spyOn(fs, 'remove').mockImplementation(async (pathname) => {
      if (isTombstonePath(pathname) && ++tombstoneAttempts < 3) {
        throw errorWithCode('EPERM', 'tombstone is temporarily locked');
      }
      if (path.basename(pathname).endsWith('.lock') && ++lockAttempts < 3) {
        throw errorWithCode('EBUSY', 'move lock is temporarily busy');
      }
      return realRemove(pathname);
    });

    await expect(moveCollectionDirectory(source, destination)).resolves.toBeUndefined();

    expect(tombstoneAttempts).toBe(3);
    expect(lockAttempts).toBe(3);
    expect(fs.existsSync(destination)).toBe(true);
    expect(moveArtifacts(workDir)).toEqual([]);
  });

  it('retries transient ENOTEMPTY from recursive tombstone cleanup', async () => {
    const source = await createCollection('nonempty-cleanup-source');
    await fs.remove(path.join(source, 'folder'));
    const destination = path.join(workDir, 'nonempty-cleanup-destination');
    forceCopyFallback(source, destination);
    const realRemove = fs.remove.bind(fs);
    let tombstoneAttempts = 0;
    jest.spyOn(fs, 'remove').mockImplementation(async (pathname) => {
      if (isTombstonePath(pathname) && ++tombstoneAttempts < 3) {
        throw errorWithCode('ENOTEMPTY', 'recursive cleanup observed a transient child');
      }
      return realRemove(pathname);
    });

    await expect(moveCollectionDirectory(source, destination)).resolves.toBeUndefined();

    expect(tombstoneAttempts).toBe(3);
    expect(fs.existsSync(source)).toBe(false);
    expect(fs.existsSync(destination)).toBe(true);
    expect(moveArtifacts(workDir)).toEqual([]);
  });

  it('retries transient Windows contention while revalidating move lock ownership', async () => {
    const source = await createCollection('windows-lock-proof-source');
    await fs.remove(path.join(source, 'folder'));
    const destination = path.join(workDir, 'windows-lock-proof-destination');
    forceCopyFallback(source, destination);
    jest.spyOn(os, 'platform').mockReturnValue('win32');
    const realRemove = fs.remove.bind(fs);
    const realLstat = fsPromises.lstat.bind(fsPromises);
    let lockRemovalFailed = false;
    let proofContentionInjected = false;
    let lockRemovalAttempts = 0;
    jest.spyOn(fs, 'remove').mockImplementation(async (pathname) => {
      if (path.basename(pathname).endsWith('.lock')) {
        lockRemovalAttempts++;
        if (!lockRemovalFailed) {
          lockRemovalFailed = true;
          throw errorWithCode('EPERM', 'move lock is temporarily locked');
        }
      }
      return realRemove(pathname);
    });
    jest.spyOn(fsPromises, 'lstat').mockImplementation(async (pathname, options) => {
      if (lockRemovalFailed
        && !proofContentionInjected
        && path.basename(pathname).endsWith('.lock')
        && options?.bigint) {
        proofContentionInjected = true;
        throw errorWithCode('EBUSY', 'move lock proof is temporarily busy');
      }
      return realLstat(pathname, options);
    });

    await expect(moveCollectionDirectory(source, destination)).resolves.toBeUndefined();

    expect(proofContentionInjected).toBe(true);
    expect(lockRemovalAttempts).toBe(2);
    expect(fs.existsSync(destination)).toBe(true);
    expect(moveArtifacts(workDir)).toEqual([]);
  });

  it('allows only one of two concurrent moves to publish the same destination', async () => {
    const firstSource = await createCollection('first-source', 'first');
    const secondSource = await createCollection('second-source', 'second');
    const destination = path.join(workDir, 'shared-destination');

    const results = await Promise.allSettled([
      moveCollectionDirectory(firstSource, destination),
      moveCollectionDirectory(secondSource, destination)
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected').reason.code).toBe('EBUSY');
    expect(fs.existsSync(firstSource)).toBe(false);
    expect(fs.existsSync(secondSource)).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(destination, 'bruno.json'), 'utf8')).marker).toBe('first');
    expect(moveArtifacts(workDir)).toEqual([]);
  });

  it('uses a private cryptographically named destination-volume stage for the Windows fallback', async () => {
    const source = await createCollection('windows-source');
    const destination = path.join(workDir, 'windows-destination');
    jest.spyOn(os, 'platform').mockReturnValue('win32');
    const realCopy = fs.copy.bind(fs);
    let copiedTo;
    let stageMode;
    jest.spyOn(fs, 'copy').mockImplementation(async (from, to, options) => {
      copiedTo = to;
      stageMode = (await fsPromises.stat(path.dirname(to))).mode & 0o777;
      return realCopy(from, to, options);
    });

    await moveCollectionDirectory(source, destination);

    const stagePath = path.dirname(copiedTo);
    const lockPath = path.dirname(stagePath);
    expect(path.dirname(lockPath)).toBe(workDir);
    expect(path.basename(stagePath)).toMatch(/^stage-[a-f0-9]{8}-[a-f0-9-]{27}$/i);
    if (process.platform !== 'win32') expect(stageMode).toBe(0o700);
    expect(fs.existsSync(destination)).toBe(true);
    expect(moveArtifacts(workDir)).toEqual([]);
  });
});
