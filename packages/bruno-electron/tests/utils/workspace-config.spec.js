const path = require('path');
const fs = require('fs');
const os = require('os');
const yaml = require('js-yaml');
const {
  reorderWorkspaceCollections,
  setCollectionGitRemote,
  clearCollectionGitRemote,
  getWorkspaceCollections,
  readWorkspaceConfig,
  updateWorkspaceDocs,
  withWorkspaceConfigTransaction,
  writeWorkspaceFileAtomic
} = require('../../src/utils/workspace-config');

const collection = (name, pathSegment, extra = {}) => ({ name, path: pathSegment, ...extra });

describe('writeWorkspaceFileAtomic', () => {
  let workspacePath;
  let workspaceFilePath;

  const temporaryFiles = () => fs.readdirSync(workspacePath).filter((name) => /^\.workspace\.yml\..+\.tmp$/.test(name));
  const errorWithCode = (code, message = code) => Object.assign(new Error(message), { code });

  beforeEach(() => {
    workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'bruno-ws-atomic-'));
    workspaceFilePath = path.join(workspacePath, 'workspace.yml');
    fs.writeFileSync(workspaceFilePath, 'old content');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(workspacePath, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
  });

  test('creates the temporary file exclusively beside workspace.yml and removes it after replacement', async () => {
    fs.chmodSync(workspaceFilePath, 0o640);
    const realOpen = fs.promises.open.bind(fs.promises);
    const tempOpens = [];
    jest.spyOn(fs.promises, 'open').mockImplementation(async (pathname, flags, mode) => {
      if (path.basename(pathname).startsWith('.workspace.yml.')) {
        tempOpens.push({ pathname, flags, mode });
      }
      return realOpen(pathname, flags, mode);
    });

    await expect(writeWorkspaceFileAtomic(workspacePath, 'new content')).resolves.toBeUndefined();

    expect(fs.readFileSync(workspaceFilePath, 'utf8')).toBe('new content');
    if (process.platform !== 'win32') {
      expect(fs.statSync(workspaceFilePath).mode & 0o777).toBe(0o640);
    }
    expect(tempOpens).toHaveLength(1);
    expect(path.dirname(tempOpens[0].pathname)).toBe(workspacePath);
    expect(tempOpens[0]).toEqual(expect.objectContaining({ flags: 'wx', mode: 0o600 }));
    expect(temporaryFiles()).toEqual([]);
  });

  test('leaves workspace.yml unchanged and removes the temp file when writing fails', async () => {
    const realOpen = fs.promises.open.bind(fs.promises);
    jest.spyOn(fs.promises, 'open').mockImplementation(async (pathname, flags, mode) => {
      const handle = await realOpen(pathname, flags, mode);
      if (!path.basename(pathname).startsWith('.workspace.yml.')) return handle;
      return {
        truncate: handle.truncate.bind(handle),
        writeFile: async () => {
          throw errorWithCode('EIO', 'injected write failure');
        },
        chown: handle.chown.bind(handle),
        chmod: handle.chmod.bind(handle),
        stat: handle.stat.bind(handle),
        sync: handle.sync.bind(handle),
        close: handle.close.bind(handle)
      };
    });

    await expect(writeWorkspaceFileAtomic(workspacePath, 'new content')).rejects.toThrow('injected write failure');

    expect(fs.readFileSync(workspaceFilePath, 'utf8')).toBe('old content');
    expect(temporaryFiles()).toEqual([]);
  });

  test('does not replace workspace.yml when flushing the temp file fails', async () => {
    const realOpen = fs.promises.open.bind(fs.promises);
    jest.spyOn(fs.promises, 'open').mockImplementation(async (pathname, flags, mode) => {
      const handle = await realOpen(pathname, flags, mode);
      if (!path.basename(pathname).startsWith('.workspace.yml.')) return handle;
      return {
        truncate: handle.truncate.bind(handle),
        writeFile: handle.writeFile.bind(handle),
        chown: handle.chown.bind(handle),
        chmod: handle.chmod.bind(handle),
        stat: handle.stat.bind(handle),
        sync: async () => {
          throw errorWithCode('EIO', 'injected file fsync failure');
        },
        close: handle.close.bind(handle)
      };
    });

    await expect(writeWorkspaceFileAtomic(workspacePath, 'new content')).rejects.toThrow('injected file fsync failure');

    expect(fs.readFileSync(workspaceFilePath, 'utf8')).toBe('old content');
    expect(temporaryFiles()).toEqual([]);
  });

  test('retries a transient EACCES rename and then atomically replaces workspace.yml', async () => {
    const realRename = fs.promises.rename.bind(fs.promises);
    let replacementAttempts = 0;
    jest.spyOn(fs.promises, 'rename').mockImplementation(async (source, destination) => {
      if (destination === workspaceFilePath && replacementAttempts++ === 0) {
        throw errorWithCode('EACCES', 'injected Windows rename contention');
      }
      return realRename(source, destination);
    });

    await writeWorkspaceFileAtomic(workspacePath, 'new content');

    expect(replacementAttempts).toBe(2);
    expect(fs.readFileSync(workspaceFilePath, 'utf8')).toBe('new content');
    expect(temporaryFiles()).toEqual([]);
  });

  test('keeps the old file and removes the temp file when rename fails', async () => {
    jest.spyOn(fs.promises, 'rename').mockRejectedValue(errorWithCode('EIO', 'injected rename failure'));

    await expect(writeWorkspaceFileAtomic(workspacePath, 'new content')).rejects.toThrow('injected rename failure');

    expect(fs.readFileSync(workspaceFilePath, 'utf8')).toBe('old content');
    expect(temporaryFiles()).toEqual([]);
  });

  test('bounds persistent EACCES rename retries', async () => {
    const rename = jest.spyOn(fs.promises, 'rename').mockRejectedValue(errorWithCode('EACCES', 'persistent contention'));

    await expect(writeWorkspaceFileAtomic(workspacePath, 'new content')).rejects.toThrow('persistent contention');

    expect(rename).toHaveBeenCalledTimes(5);
    expect(fs.readFileSync(workspaceFilePath, 'utf8')).toBe('old content');
    expect(temporaryFiles()).toEqual([]);
  });

  test('clones an existing Windows workspace file before replacement to retain its ACL', async () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { ...platformDescriptor, value: 'win32' });
    const copyFile = jest.spyOn(fs.promises, 'copyFile');
    try {
      await writeWorkspaceFileAtomic(workspacePath, 'new content');
    } finally {
      Object.defineProperty(process, 'platform', platformDescriptor);
    }

    expect(copyFile).toHaveBeenCalledWith(
      workspaceFilePath,
      expect.stringMatching(/\.workspace\.yml\..+\.tmp$/),
      fs.constants.COPYFILE_EXCL
    );
    expect(fs.readFileSync(workspaceFilePath, 'utf8')).toBe('new content');
    expect(temporaryFiles()).toEqual([]);
  });

  test('does not fall back to a fresh inherited Windows ACL when metadata cloning fails', async () => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { ...platformDescriptor, value: 'win32' });
    jest.spyOn(fs.promises, 'copyFile').mockRejectedValue(errorWithCode('EACCES', 'ACL clone denied'));
    try {
      await expect(writeWorkspaceFileAtomic(workspacePath, 'new content')).rejects.toThrow('ACL clone denied');
    } finally {
      Object.defineProperty(process, 'platform', platformDescriptor);
    }

    expect(fs.readFileSync(workspaceFilePath, 'utf8')).toBe('old content');
    expect(temporaryFiles()).toEqual([]);
  });

  test('reports a parent fsync failure after the atomic replacement', async () => {
    const observer = jest.fn();
    const realOpen = fs.promises.open.bind(fs.promises);
    jest.spyOn(fs.promises, 'open').mockImplementation(async (pathname, flags, mode) => {
      const handle = await realOpen(pathname, flags, mode);
      if (pathname !== workspacePath) return handle;
      return {
        sync: async () => {
          throw errorWithCode('EIO', 'injected directory fsync failure');
        },
        close: handle.close.bind(handle)
      };
    });

    await expect(writeWorkspaceFileAtomic(workspacePath, 'new content', {
      observeWorkspaceFile: observer
    })).rejects.toMatchObject({
      message: 'injected directory fsync failure',
      workspaceConfigDurabilityPending: true
    });

    expect(fs.readFileSync(workspaceFilePath, 'utf8')).toBe('new content');
    expect(temporaryFiles()).toEqual([]);
    expect(observer).not.toHaveBeenCalled();
  });
});

describe('withWorkspaceConfigTransaction', () => {
  let workspacePath;

  const writeWorkspace = (docs = '') => {
    fs.writeFileSync(path.join(workspacePath, 'workspace.yml'), yaml.dump({
      opencollection: '1.0.0',
      info: { name: 'Test', type: 'workspace' },
      collections: [],
      specs: [],
      docs
    }));
  };

  beforeEach(() => {
    workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'bruno-ws-transaction-'));
    writeWorkspace();
  });

  afterEach(() => {
    fs.rmSync(workspacePath, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
  });

  test('holds the workspace lock until the transaction callback finishes', async () => {
    let releaseTransaction;
    let transactionStarted;
    const started = new Promise((resolve) => {
      transactionStarted = resolve;
    });
    const held = new Promise((resolve) => {
      releaseTransaction = resolve;
    });

    const transaction = withWorkspaceConfigTransaction(workspacePath, async ({ initialSnapshot, writeConfig }) => {
      transactionStarted();
      await held;
      await writeConfig({ ...initialSnapshot.config, docs: 'transaction' });
    });
    await started;

    let updateSettled = false;
    const concurrentUpdate = updateWorkspaceDocs(workspacePath, 'concurrent').then(() => {
      updateSettled = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(updateSettled).toBe(false);

    releaseTransaction();
    await Promise.all([transaction, concurrentUpdate]);
    expect(readWorkspaceConfig(workspacePath).docs).toBe('concurrent');
  });

  test('refuses to overwrite a config whose exact revision changed outside the lock', async () => {
    await expect(withWorkspaceConfigTransaction(workspacePath, async ({ initialSnapshot, writeConfig }) => {
      writeWorkspace('external');
      await writeConfig({ ...initialSnapshot.config, docs: 'transaction' });
    })).rejects.toMatchObject({
      code: 'WORKSPACE_CONFIG_REVISION_CHANGED'
    });

    expect(readWorkspaceConfig(workspacePath).docs).toBe('external');
  });
});

describe('reorderWorkspaceCollections', () => {
  let workspacePath;

  /** Writes workspace.yml with the given collections (relative paths). */
  const writeWorkspaceYml = (collections) => {
    const content = [
      'opencollection: 1.0.0',
      'info:',
      '  name: Test',
      '  type: workspace',
      'collections:',
      ...collections.flatMap((c) => [`  - name: ${c.name}`, `    path: ${c.path}`]),
      'specs: []',
      'docs: \'\''
    ].join('\n');
    fs.writeFileSync(path.join(workspacePath, 'workspace.yml'), content);
  };

  /** Returns collection paths (relative) in order as stored in workspace.yml. */
  const getCollectionPathsFromYml = () => {
    const raw = fs.readFileSync(path.join(workspacePath, 'workspace.yml'), 'utf8');
    const config = yaml.load(raw);
    return (config.collections || []).map((c) => c.path);
  };

  /** Resolves a relative collection path segment to an absolute path under the current workspace. */
  const absPath = (relativePath) => path.resolve(workspacePath, relativePath);

  beforeEach(() => {
    workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'bruno-ws-'));
  });

  afterEach(() => {
    fs.rmSync(workspacePath, { recursive: true, force: true });
  });

  test('reorders collections to match given path list', async () => {
    writeWorkspaceYml([
      collection('API', 'collections/api'),
      collection('Backend', 'collections/backend'),
      collection('Frontend', 'collections/frontend')
    ]);

    await reorderWorkspaceCollections(workspacePath, [
      absPath('collections/frontend'),
      absPath('collections/api'),
      absPath('collections/backend')
    ]);

    expect(getCollectionPathsFromYml()).toEqual(['collections/frontend', 'collections/api', 'collections/backend']);
  });

  test('deduplicates when reorder list contains duplicate paths', async () => {
    writeWorkspaceYml([
      collection('API', 'collections/api'),
      collection('Backend', 'collections/backend')
    ]);

    await reorderWorkspaceCollections(workspacePath, [
      absPath('collections/api'),
      absPath('collections/backend'),
      absPath('collections/api'),
      absPath('collections/api')
    ]);

    expect(getCollectionPathsFromYml()).toEqual(['collections/api', 'collections/backend']);
  });
});

describe('Git remote on workspace collections', () => {
  let workspacePath;

  const writeYml = (collections) => {
    const lines = [
      'opencollection: 1.0.0',
      'info:',
      '  name: Test',
      '  type: workspace',
      'collections:'
    ];
    for (const c of collections) {
      lines.push(`  - name: "${c.name}"`);
      lines.push(`    path: "${c.path}"`);
      if (c.remote) lines.push(`    remote: "${c.remote}"`);
    }
    lines.push('specs: []');
    lines.push('docs: \'\'');
    fs.writeFileSync(path.join(workspacePath, 'workspace.yml'), lines.join('\n'));
  };

  const readCollectionsFromYml = () => {
    const raw = fs.readFileSync(path.join(workspacePath, 'workspace.yml'), 'utf8');
    return (yaml.load(raw).collections || []);
  };

  const absPath = (relativePath) => path.resolve(workspacePath, relativePath);

  const ensureCollectionDir = (relativePath) => {
    const dir = path.join(workspacePath, relativePath);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'bruno.json'), JSON.stringify({ name: 'x', version: '1', type: 'collection' }));
  };

  beforeEach(() => {
    workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'bruno-ws-git-'));
  });

  afterEach(() => {
    fs.rmSync(workspacePath, { recursive: true, force: true });
  });

  test('setCollectionGitRemote sets remote on the matching entry only', async () => {
    writeYml([
      collection('API', 'collections/api'),
      collection('Backend', 'collections/backend')
    ]);

    await setCollectionGitRemote(workspacePath, absPath('collections/backend'), 'https://github.com/x/backend');

    const entries = readCollectionsFromYml();
    expect(entries[0]).toEqual({ name: 'API', path: 'collections/api' });
    expect(entries[1]).toEqual({ name: 'Backend', path: 'collections/backend', remote: 'https://github.com/x/backend' });
  });

  test('setCollectionGitRemote rejects empty URL', async () => {
    writeYml([collection('API', 'collections/api')]);
    await expect(
      setCollectionGitRemote(workspacePath, absPath('collections/api'), '   ')
    ).rejects.toThrow(/non-empty/i);
  });

  test('setCollectionGitRemote throws when collection is missing from workspace.yml', async () => {
    writeYml([collection('API', 'collections/api')]);
    await expect(
      setCollectionGitRemote(workspacePath, absPath('collections/missing'), 'https://github.com/x/y')
    ).rejects.toThrow(/not found/i);
  });

  test('clearCollectionGitRemote removes only the remote field', async () => {
    writeYml([
      collection('API', 'collections/api', { remote: 'https://github.com/x/api' }),
      collection('Backend', 'collections/backend', { remote: 'https://github.com/x/backend' })
    ]);

    await clearCollectionGitRemote(workspacePath, absPath('collections/api'));

    const entries = readCollectionsFromYml();
    expect(entries[0]).toEqual({ name: 'API', path: 'collections/api' });
    expect(entries[1]).toEqual({ name: 'Backend', path: 'collections/backend', remote: 'https://github.com/x/backend' });
  });

  test('getWorkspaceCollections keeps git-backed entries even when local folder is missing', () => {
    ensureCollectionDir('collections/api');
    writeYml([
      collection('API', 'collections/api'),
      collection('Missing', 'collections/missing', { remote: 'https://github.com/x/missing' })
    ]);

    const result = getWorkspaceCollections(workspacePath);

    expect(result).toHaveLength(2);
    const api = result.find((r) => r.name === 'API');
    const missing = result.find((r) => r.name === 'Missing');
    expect(api.notFoundLocally).toBeUndefined();
    expect(missing.notFoundLocally).toBe(true);
    expect(missing.remote).toBe('https://github.com/x/missing');
  });

  test('getWorkspaceCollections still drops missing entries that have no remote', () => {
    writeYml([collection('Missing', 'collections/missing')]);
    expect(getWorkspaceCollections(workspacePath)).toHaveLength(0);
  });

  test('setCollectionGitRemote adds the collection path to .gitignore', async () => {
    ensureCollectionDir('collections/api');
    writeYml([collection('API', 'collections/api')]);

    await setCollectionGitRemote(workspacePath, absPath('collections/api'), 'https://github.com/x/api');

    const gitignore = fs.readFileSync(path.join(workspacePath, '.gitignore'), 'utf8');
    expect(gitignore.split('\n')).toContain('collections/api/');
  });

  test('setCollectionGitRemote does not duplicate the .gitignore entry on repeated calls', async () => {
    ensureCollectionDir('collections/api');
    writeYml([collection('API', 'collections/api')]);

    await setCollectionGitRemote(workspacePath, absPath('collections/api'), 'https://github.com/x/api');
    await setCollectionGitRemote(workspacePath, absPath('collections/api'), 'https://github.com/x/api-renamed');

    const gitignore = fs.readFileSync(path.join(workspacePath, '.gitignore'), 'utf8');
    const matches = gitignore.split('\n').filter((line) => line.trim() === 'collections/api/');
    expect(matches).toHaveLength(1);
  });

  test('setCollectionGitRemote preserves existing .gitignore content', async () => {
    ensureCollectionDir('collections/api');
    writeYml([collection('API', 'collections/api')]);
    fs.writeFileSync(path.join(workspacePath, '.gitignore'), '# user notes\nnode_modules\n.env\n');

    await setCollectionGitRemote(workspacePath, absPath('collections/api'), 'https://github.com/x/api');

    const gitignore = fs.readFileSync(path.join(workspacePath, '.gitignore'), 'utf8');
    expect(gitignore).toContain('# user notes');
    expect(gitignore).toContain('node_modules');
    expect(gitignore).toContain('.env');
    expect(gitignore).toContain('collections/api/');
  });

  test('clearCollectionGitRemote removes the collection path from .gitignore', async () => {
    ensureCollectionDir('collections/api');
    writeYml([collection('API', 'collections/api', { remote: 'https://github.com/x/api' })]);
    fs.writeFileSync(path.join(workspacePath, '.gitignore'), [
      'node_modules',
      '# Bruno managed collection remotes',
      'collections/api/',
      '# End Bruno managed collection remotes',
      ''
    ].join('\n'));

    await clearCollectionGitRemote(workspacePath, absPath('collections/api'));

    const gitignore = fs.readFileSync(path.join(workspacePath, '.gitignore'), 'utf8');
    expect(gitignore.split('\n')).not.toContain('collections/api/');
    expect(gitignore).toContain('node_modules');
  });

  test('clearCollectionGitRemote preserves user-owned .gitignore entries', async () => {
    ensureCollectionDir('collections/api');
    writeYml([collection('API', 'collections/api')]);
    fs.writeFileSync(path.join(workspacePath, '.gitignore'), 'node_modules\ncollections/api/\n');

    await setCollectionGitRemote(workspacePath, absPath('collections/api'), 'https://github.com/x/api');
    await clearCollectionGitRemote(workspacePath, absPath('collections/api'));

    const gitignore = fs.readFileSync(path.join(workspacePath, '.gitignore'), 'utf8');
    expect(gitignore.split('\n')).toContain('collections/api/');
    expect(gitignore).toContain('node_modules');
  });

  test('setCollectionGitRemote skips .gitignore for collections outside the workspace', async () => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bruno-outside-'));
    fs.writeFileSync(path.join(outsideDir, 'bruno.json'), JSON.stringify({ name: 'x', version: '1', type: 'collection' }));
    try {
      writeYml([collection('External', outsideDir)]);
      await setCollectionGitRemote(workspacePath, outsideDir, 'https://github.com/x/external');

      const gitignorePath = path.join(workspacePath, '.gitignore');
      if (fs.existsSync(gitignorePath)) {
        const gitignore = fs.readFileSync(gitignorePath, 'utf8');
        expect(gitignore).not.toContain(outsideDir);
      }
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

describe('getUnopenableWorkspaceCollections', () => {
  const { getUnopenableWorkspaceCollections } = require('../../src/utils/workspace-config');

  let workspacePath;

  const writeYml = (collections) => {
    const lines = ['opencollection: 1.0.0', 'info:', '  name: "Test"', '  type: workspace', 'collections:'];
    for (const c of collections) {
      lines.push(`  - name: "${c.name}"`);
      lines.push(`    path: "${c.path}"`);
      if (c.remote) lines.push(`    remote: "${c.remote}"`);
    }
    lines.push('specs: []');
    lines.push('docs: \'\'');
    fs.writeFileSync(path.join(workspacePath, 'workspace.yml'), lines.join('\n'));
  };

  const absPath = (relativePath) => path.resolve(workspacePath, relativePath);

  const ensureCollectionDir = (relativePath) => {
    const dir = path.join(workspacePath, relativePath);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'bruno.json'), JSON.stringify({ name: 'x', version: '1', type: 'collection' }));
  };

  beforeEach(() => {
    workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'bruno-ws-unopenable-'));
  });

  afterEach(() => {
    fs.rmSync(workspacePath, { recursive: true, force: true });
  });

  test('leaves out entries that point at a valid collection directory', () => {
    ensureCollectionDir('collections/api');
    writeYml([collection('API', 'collections/api')]);

    expect(getUnopenableWorkspaceCollections(workspacePath)).toEqual([]);
  });

  test('reports an entry whose folder does not exist', () => {
    writeYml([collection('Missing', 'collections/missing')]);

    expect(getUnopenableWorkspaceCollections(workspacePath)).toEqual([
      { name: 'Missing', path: absPath('collections/missing') }
    ]);
  });

  test('reports an entry whose folder has no collection config', () => {
    fs.mkdirSync(path.join(workspacePath, 'collections/empty'), { recursive: true });
    writeYml([collection('Empty', 'collections/empty')]);

    expect(getUnopenableWorkspaceCollections(workspacePath)).toEqual([
      { name: 'Empty', path: absPath('collections/empty') }
    ]);
  });

  test('leaves out git-backed entries that are not cloned yet', () => {
    writeYml([collection('Ghost', 'collections/ghost', { remote: 'https://github.com/x/ghost' })]);

    expect(getUnopenableWorkspaceCollections(workspacePath)).toEqual([]);
  });

  test('reports a duplicated broken entry only once', () => {
    writeYml([
      collection('Missing', 'collections/missing'),
      collection('Missing Again', 'collections/missing')
    ]);

    expect(getUnopenableWorkspaceCollections(workspacePath)).toEqual([
      { name: 'Missing', path: absPath('collections/missing') }
    ]);
  });

  test('reports only the broken entries when the workspace mixes healthy and broken ones', () => {
    ensureCollectionDir('collections/api');
    fs.mkdirSync(path.join(workspacePath, 'collections/empty'), { recursive: true });
    writeYml([
      collection('API', 'collections/api'),
      collection('Missing', 'collections/missing'),
      collection('Empty', 'collections/empty'),
      collection('Ghost', 'collections/ghost', { remote: 'https://github.com/x/ghost' })
    ]);

    expect(getUnopenableWorkspaceCollections(workspacePath).map((c) => c.name)).toEqual(['Missing', 'Empty']);
  });
});

describe('workspace specs normalization', () => {
  const {
    readWorkspaceConfig,
    addApiSpecToWorkspace,
    removeApiSpecFromWorkspace
  } = require('../../src/utils/workspace-config');
  let workspacePath;

  // Writes workspace.yml with a verbatim `specs:` block so we control its YAML shape.
  const writeWorkspaceYml = (specsYaml) => {
    const content = [
      'opencollection: 1.0.0',
      'info:',
      '  name: Test',
      '  type: workspace',
      'collections: []',
      specsYaml,
      'docs: \'\''
    ].join('\n');
    fs.writeFileSync(path.join(workspacePath, 'workspace.yml'), content);
  };

  beforeEach(() => {
    workspacePath = fs.mkdtempSync(path.join(os.tmpdir(), 'bruno-ws-'));
  });

  afterEach(() => {
    fs.rmSync(workspacePath, { recursive: true, force: true });
  });

  // --- Regression guard: the `|| []` -> `Array.isArray(...) ? ... : []` swap must
  //     preserve behavior for every VALID shape, and only change non-array inputs. ---
  describe('readWorkspaceConfig coerces specs to an array', () => {
    const cases = [
      {
        name: 'valid populated list is preserved unchanged',
        yaml: ['specs:', '  - name: foo', '    path: foo.yaml', '  - name: bar', '    path: bar.yaml'].join('\n'),
        expected: [
          { name: 'foo', path: 'foo.yaml' },
          { name: 'bar', path: 'bar.yaml' }
        ]
      },
      { name: 'empty list stays empty', yaml: 'specs: []', expected: [] },
      { name: 'missing specs key -> []', yaml: '# no specs key', expected: [] },
      { name: 'null specs -> []', yaml: 'specs: null', expected: [] },
      { name: 'map (object) specs -> []', yaml: ['specs:', '  brokenEntry: not a list'].join('\n'), expected: [] },
      { name: 'string specs -> []', yaml: 'specs: "oops a string"', expected: [] },
      { name: 'number specs -> []', yaml: 'specs: 42', expected: [] },
      { name: 'boolean specs -> []', yaml: 'specs: true', expected: [] },
      {
        // An array of junk is still an array: coercion preserves it (no crash on .map);
        // invalid entries are dropped later by sanitizeSpecs on write, not here.
        name: 'array with non-object elements is preserved as-is',
        yaml: 'specs: [1, "two", null]',
        expected: [1, 'two', null]
      }
    ];

    test.each(cases)('$name', ({ yaml, expected }) => {
      writeWorkspaceYml(yaml);
      const config = readWorkspaceConfig(workspacePath);
      // Both the legacy `specs` field and the renderer-facing `apiSpecs` must be arrays.
      expect(Array.isArray(config.specs)).toBe(true);
      expect(Array.isArray(config.apiSpecs)).toBe(true);
      expect(config.specs).toEqual(expected);
      expect(config.apiSpecs).toEqual(expected);
      // apiSpecs mirrors specs by value but is a distinct array, so an in-place
      // mutation of one field can't silently change the other.
      expect(config.apiSpecs).not.toBe(config.specs);
    });
  });

  // --- Write paths must not throw on an already-malformed workspace.yml and must self-heal. ---
  describe('write paths survive a malformed (non-array) specs', () => {
    const malformedYaml = ['specs:', '  brokenEntry: not a list'].join('\n');
    const specsInYml = () => {
      const raw = fs.readFileSync(path.join(workspacePath, 'workspace.yml'), 'utf8');
      return yaml.load(raw).specs;
    };

    test('addApiSpecToWorkspace does not throw and writes a valid list', async () => {
      writeWorkspaceYml(malformedYaml);
      const specPath = path.join(workspacePath, 'api.yaml');
      await expect(
        addApiSpecToWorkspace(workspacePath, { name: 'api', path: specPath })
      ).resolves.toBeDefined();

      const stored = specsInYml();
      expect(Array.isArray(stored)).toBe(true);
      expect(stored).toEqual([{ name: 'api', path: 'api.yaml' }]);
    });

    test('removeApiSpecFromWorkspace does not throw on malformed specs', async () => {
      writeWorkspaceYml(malformedYaml);
      const result = await removeApiSpecFromWorkspace(workspacePath, path.join(workspacePath, 'whatever.yaml'));
      expect(result.removedApiSpec).toBeNull();
      // Round-trip through readWorkspaceConfig (which coerces) must yield a safe array.
      expect(Array.isArray(readWorkspaceConfig(workspacePath).specs)).toBe(true);
    });
  });
});
