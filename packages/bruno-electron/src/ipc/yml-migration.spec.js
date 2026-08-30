const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AsyncResource } = require('node:async_hooks');
const fsExtra = require('fs-extra');

let mockSnapshotState;
let mockUserDataPath;

jest.mock('electron', () => ({
  ipcMain: { handle: jest.fn(), on: jest.fn(), emit: jest.fn() },
  app: { getPath: jest.fn(() => mockUserDataPath || require('node:os').tmpdir()) }
}));
jest.mock('./mount', () => ({
  unmount: jest.fn(async () => {}),
  clearCollectionIndex: jest.fn()
}));
jest.mock('../services/collection-session-registry', () => ({
  allowCollectionRemount: jest.fn(),
  assertCollectionSession: jest.fn(),
  beginCollectionTeardown: jest.fn(() => ({ collectionUid: 'col-uid', generation: 1 })),
  completeCollectionTeardown: jest.fn(),
  failCollectionTeardown: jest.fn(),
  waitForCollectionOperations: jest.fn(async () => {})
}));
jest.mock('../app/collections', () => ({
  openCollection: jest.fn(async () => ({ opened: true }))
}));
jest.mock('../services/snapshot', () => ({
  setCollection: jest.fn(),
  getSnapshot: jest.fn(() => JSON.parse(JSON.stringify(mockSnapshotState))),
  saveSnapshot: jest.fn((snapshot) => {
    mockSnapshotState = JSON.parse(JSON.stringify(snapshot));
    return true;
  }),
  remapCollectionTabPaths: jest.fn()
}));
jest.mock('../store/bruno-config', () => ({
  clearBrunoConfig: jest.fn()
}));
jest.mock('../cache/requestUids', () => ({
  clearRequestUidsForCollection: jest.fn()
}));
// The worker pool needs a built dist + worker threads; unit tests run the sync
// equivalents instead — the conversion output is identical.
jest.mock('@usebruno/filestore', () => {
  const actual = jest.requireActual('@usebruno/filestore');
  return {
    ...actual,
    parseRequestViaWorker: async (content, options) => actual.parseRequest(content, options),
    stringifyRequestViaWorker: async (obj, options) => actual.stringifyRequest(obj, options),
    parseFolderViaWorker: async (content, options) => actual.parseFolder(content, options),
    stringifyFolderViaWorker: async (obj, options) => actual.stringifyFolder(obj, options),
    parseEnvironmentViaWorker: async (content, options) => actual.parseEnvironment(content, options),
    stringifyEnvironmentViaWorker: async (obj, options) => actual.stringifyEnvironment(obj, options)
  };
});

const {
  migrateCollectionOnDisk,
  migrateCollectionToYml,
  recoverInterruptedYmlMigration,
  registerYmlMigrationIpc,
  MIGRATION_CANCELLED_MESSAGE
} = require('./yml-migration');
const {
  DEFAULT_MIGRATION_SIZE_LIMITS,
  SIMULATED_CRASH_CODE,
  inspectCollectionTree
} = require('../services/yml-migration-transaction');
const { ipcMain } = require('electron');
const { openCollection } = require('../app/collections');
const snapshotManager = require('../services/snapshot');
const { unmount } = require('./mount');
const {
  allowCollectionRemount,
  assertCollectionSession,
  beginCollectionTeardown,
  completeCollectionTeardown,
  waitForCollectionOperations
} = require('../services/collection-session-registry');

const BRUNO_JSON = {
  version: '1',
  name: 'test-collection',
  type: 'collection',
  collectionVersion: '2.1.0'
};

const REQUEST_BRU = `meta {
  name: ping
  type: http
  seq: 1
}

get {
  url: http://localhost:3000/ping
}
`;

const FOLDER_BRU = `meta {
  name: api
}
`;

const ENV_BRU = `vars {
  host: http://localhost:3000
}
`;

const COLLECTION_BRU = `docs {
  Root level docs
}
`;

const INACTIVE_BODY_BRU = `meta {
  name: inactive-body
  type: http
  seq: 1
}

post {
  url: https://example.com/inactive
  body: none
}

body:json {
  {"must":"survive"}
}
`;

const APP_WITH_DESCRIPTION_BRU = `meta {
  name: described-app
  description: This description is not safe for older YML readers.
  type: app
  seq: 2
}

app {
  code: '''
    <main>Legacy</main>
  '''
}
`;

describe('migrateCollectionOnDisk', () => {
  let collectionDir;
  let backupRootDir;

  const filePath = (...segments) => path.join(collectionDir, ...segments);

  const listFilesRecursive = (dir) => {
    const results = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        results.push(...listFilesRecursive(entryPath));
      } else {
        results.push(entryPath);
      }
    }
    return results.sort();
  };

  const snapshotDisk = () => {
    const files = {};
    for (const file of listFilesRecursive(collectionDir)) {
      files[path.relative(collectionDir, file)] = fs.readFileSync(file, 'utf8');
    }
    return files;
  };

  const runMigration = (overrides = {}) =>
    migrateCollectionOnDisk({
      collectionPathname: collectionDir,
      brunoConfig: { ...BRUNO_JSON },
      backupRootDir,
      ...overrides
    });

  const recoverMigration = (overrides = {}) => recoverInterruptedYmlMigration({
    collectionPathname: collectionDir,
    backupRootDir,
    restoreSnapshot: jest.fn(() => true),
    ...overrides
  });

  const crashAfterOperation = (point, operation, matches = () => true) => {
    let crashed = false;
    return (observedPoint, details) => {
      if (!crashed && observedPoint === point && details.operation === operation && matches(details)) {
        crashed = true;
        const error = new Error(`simulated crash after ${operation}`);
        error.code = SIMULATED_CRASH_CODE;
        throw error;
      }
    };
  };

  const getTransactionDirectory = () => {
    const name = fs.readdirSync(backupRootDir).find((entry) => /^migration-[a-f0-9]{64}$/.test(entry));
    return name ? path.join(backupRootDir, name) : null;
  };

  beforeEach(() => {
    collectionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yml-migration-collection-'));
    backupRootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yml-migration-backup-'));

    fs.writeFileSync(filePath('bruno.json'), JSON.stringify(BRUNO_JSON, null, 2));
    fs.writeFileSync(filePath('collection.bru'), COLLECTION_BRU);
    fs.writeFileSync(filePath('ping.bru'), REQUEST_BRU);
    fs.mkdirSync(filePath('api'));
    fs.writeFileSync(filePath('api', 'folder.bru'), FOLDER_BRU);
    fs.writeFileSync(filePath('api', 'get-users.bru'), REQUEST_BRU.replace('ping', 'get-users'));
    fs.mkdirSync(filePath('environments'));
    fs.writeFileSync(filePath('environments', 'Local.bru'), ENV_BRU);
    fs.writeFileSync(filePath('README.md'), '# not a bru file\n');
  });

  afterEach(() => {
    fsExtra.removeSync(collectionDir);
    fsExtra.removeSync(backupRootDir);
    jest.restoreAllMocks();
  });

  it('converts every .bru file, removes the sources and leaves other files untouched', async () => {
    const { brunoConfig, tabPathMap } = await runMigration();

    const remaining = listFilesRecursive(collectionDir).map((file) => path.relative(collectionDir, file));
    expect(remaining).toEqual(
      [
        'README.md',
        'opencollection.yml',
        'ping.yml',
        path.join('api', 'folder.yml'),
        path.join('api', 'get-users.yml'),
        path.join('environments', 'Local.yml')
      ].sort()
    );

    expect(tabPathMap[filePath('ping.bru')]).toBe(filePath('ping.yml'));
    expect(tabPathMap[filePath('api', 'get-users.bru')]).toBe(filePath('api', 'get-users.yml'));
    expect(tabPathMap[filePath('environments', 'Local.bru')]).toBe(filePath('environments', 'Local.yml'));

    const ocYml = fs.readFileSync(filePath('opencollection.yml'), 'utf8');
    expect(ocYml).toContain('opencollection:');
    expect(fs.readFileSync(filePath('README.md'), 'utf8')).toBe('# not a bru file\n');

    expect(brunoConfig.opencollection).toBe('1.0.0');
    expect(brunoConfig.version).toBe('2.1.0');
    expect(brunoConfig.collectionVersion).toBeUndefined();

    // backup is removed once the migration committed
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it('emits parsing, writing and finalizing progress with consistent totals', async () => {
    const events = [];
    await runMigration({ emitProgress: (phase, current, total) => events.push({ phase, current, total }) });

    const phases = [...new Set(events.map((event) => event.phase))];
    expect(phases).toEqual(['parsing', 'writing', 'finalizing']);

    for (const phase of phases) {
      const phaseEvents = events.filter((event) => event.phase === phase);
      const { total } = phaseEvents[0];
      expect(phaseEvents.map((event) => event.current)).toEqual(
        Array.from({ length: phaseEvents.length }, (_, i) => i + 1)
      );
      expect(phaseEvents[phaseEvents.length - 1].current).toBe(total);
    }

    // 5 .bru files parsed; 4 converted + opencollection.yml written; 5 .bru + bruno.json removed
    expect(events.filter((e) => e.phase === 'parsing').length).toBe(5);
    expect(events.filter((e) => e.phase === 'writing').length).toBe(5);
    expect(events.filter((e) => e.phase === 'finalizing').length).toBe(6);
  });

  it('aborts before writing anything when a file fails to parse', async () => {
    fs.writeFileSync(filePath('broken.bru'), 'meta { this is not parseable');
    const before = snapshotDisk();

    await expect(runMigration()).rejects.toThrow(/failed to parse/);

    expect(snapshotDisk()).toEqual(before);
  });

  it('rejects generated YML that loses a non-empty inactive request body', async () => {
    fs.writeFileSync(filePath('inactive-body.bru'), INACTIVE_BODY_BRU);
    const before = snapshotDisk();

    await expect(runMigration()).rejects.toThrow(/changed typed semantic data/);

    expect(snapshotDisk()).toEqual(before);
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it('rejects App descriptions at the YML compatibility boundary before publication', async () => {
    fs.writeFileSync(filePath('described-app.bru'), APP_WITH_DESCRIPTION_BRU);
    const before = snapshotDisk();
    jest.spyOn(console, 'error').mockImplementation(() => {});

    await expect(runMigration()).rejects.toThrow(/App descriptions cannot be serialized to YML/);

    expect(snapshotDisk()).toEqual(before);
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it('aborts without touching disk when a target yml file already exists', async () => {
    fs.writeFileSync(filePath('ping.yml'), 'pre-existing file\n');
    const before = snapshotDisk();

    await expect(runMigration()).rejects.toThrow(/already exist/);

    expect(snapshotDisk()).toEqual(before);
    expect(fs.readFileSync(filePath('ping.yml'), 'utf8')).toBe('pre-existing file\n');
  });

  it('leaves the collection untouched when cancelled during parsing', async () => {
    const before = snapshotDisk();
    let calls = 0;
    const checkCancelled = () => {
      if (++calls > 2) {
        throw new Error(MIGRATION_CANCELLED_MESSAGE);
      }
    };

    await expect(runMigration({ checkCancelled })).rejects.toThrow(MIGRATION_CANCELLED_MESSAGE);

    expect(snapshotDisk()).toEqual(before);
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it('rejects an oversized source before reading or converting the collection', async () => {
    const before = snapshotDisk();

    await expect(runMigration({
      sizeLimits: {
        ...DEFAULT_MIGRATION_SIZE_LIMITS,
        maxSourceFileBytes: 1
      }
    })).rejects.toThrow(/source file exceeds/i);

    expect(snapshotDisk()).toEqual(before);
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it('rejects aggregate source bytes before reading or converting the collection', async () => {
    const before = snapshotDisk();

    await expect(runMigration({
      sizeLimits: {
        ...DEFAULT_MIGRATION_SIZE_LIMITS,
        maxTotalSourceBytes: 1
      }
    })).rejects.toThrow(/source files exceed.*aggregate/i);

    expect(snapshotDisk()).toEqual(before);
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it('rejects an oversized converted output before creating transaction artifacts', async () => {
    const before = snapshotDisk();

    await expect(runMigration({
      sizeLimits: {
        ...DEFAULT_MIGRATION_SIZE_LIMITS,
        maxOutputFileBytes: 1
      }
    })).rejects.toThrow(/output file exceeds/i);

    expect(snapshotDisk()).toEqual(before);
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it('rejects aggregate converted output bytes before creating transaction artifacts', async () => {
    const before = snapshotDisk();

    await expect(runMigration({
      sizeLimits: {
        ...DEFAULT_MIGRATION_SIZE_LIMITS,
        maxTotalOutputBytes: 1
      }
    })).rejects.toThrow(/output files exceed.*aggregate/i);

    expect(snapshotDisk()).toEqual(before);
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it('rejects an inventory that exceeds the explicit entry limit', async () => {
    const before = snapshotDisk();

    await expect(runMigration({
      sizeLimits: {
        ...DEFAULT_MIGRATION_SIZE_LIMITS,
        maxInventoryEntries: 3
      }
    })).rejects.toMatchObject({ code: 'YML_MIGRATION_INVENTORY_LIMIT' });

    expect(snapshotDisk()).toEqual(before);
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it('rejects an inventory that exceeds the explicit depth limit', async () => {
    const before = snapshotDisk();

    await expect(runMigration({
      sizeLimits: {
        ...DEFAULT_MIGRATION_SIZE_LIMITS,
        maxInventoryDepth: 1
      }
    })).rejects.toMatchObject({ code: 'YML_MIGRATION_INVENTORY_LIMIT' });

    expect(snapshotDisk()).toEqual(before);
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it('checks cancellation between inventory filesystem operations', async () => {
    let cancelled = false;
    let visited = 0;

    await expect(inspectCollectionTree(
      collectionDir,
      null,
      DEFAULT_MIGRATION_SIZE_LIMITS,
      {
        checkCancelled: () => {
          if (cancelled) throw new Error(MIGRATION_CANCELLED_MESSAGE);
        },
        faultInjector: (point) => {
          if (point === 'after-inventory-entry' && ++visited === 2) cancelled = true;
        }
      }
    )).rejects.toThrow(MIGRATION_CANCELLED_MESSAGE);

    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it('rejects uppercase .BRU sources instead of silently leaving watcher-visible files behind', async () => {
    fs.writeFileSync(filePath('uppercase.BRU'), REQUEST_BRU);
    const before = snapshotDisk();

    await expect(runMigration()).rejects.toMatchObject({
      code: 'YML_MIGRATION_UNSUPPORTED_EXTENSION_CASE'
    });

    expect(snapshotDisk()).toEqual(before);
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it('restores removed sources and deletes written yml when finalizing fails midway', async () => {
    const before = snapshotDisk();

    await expect(runMigration({
      faultInjector: (point, { index } = {}) => {
        if (point === 'after-source-remove' && index === 1) {
          throw new Error('EPERM: simulated lock');
        }
      }
    })).rejects.toThrow('EPERM: simulated lock');

    expect(snapshotDisk()).toEqual(before);
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it('keeps the backup and reports when a source cannot be restored', async () => {
    const realLink = fs.promises.link.bind(fs.promises);
    const linkSpy = jest.spyOn(fs.promises, 'link').mockImplementation(async (src, dest) => {
      if (
        dest === filePath('api', 'get-users.bru')
        && (path.basename(src) === '.removed-00000001' || src.includes(`${path.sep}backup${path.sep}`))
      ) {
        throw new Error('EACCES: simulated restore failure');
      }
      return realLink(src, dest);
    });
    const reportError = jest.fn();

    await expect(runMigration({
      reportError,
      faultInjector: (point, { index } = {}) => {
        if (point === 'after-source-remove' && index === 1) {
          throw new Error('EPERM: simulated lock');
        }
      }
    })).rejects.toThrow('EPERM: simulated lock');

    expect(reportError).toHaveBeenCalledWith(expect.stringContaining('could not be restored'));
    // The manifest and verified originals survive for automatic or manual recovery.
    expect(fs.readdirSync(backupRootDir)).toEqual(expect.arrayContaining([
      expect.stringMatching(/^migration-[a-f0-9]{64}$/),
      expect.stringMatching(/^migration-[a-f0-9]{64}\.intent\.json$/)
    ]));

    linkSpy.mockRestore();
    await expect(runMigration()).resolves.toEqual(expect.objectContaining({ brunoConfig: expect.any(Object) }));
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it('rejects symlinked files and directories without changing the collection', async () => {
    const before = snapshotDisk();
    fs.symlinkSync(filePath('ping.bru'), filePath('linked.bru'));
    fs.symlinkSync(filePath('api'), filePath('linked-api'), process.platform === 'win32' ? 'junction' : 'dir');

    await expect(runMigration()).rejects.toThrow(/symbolic links or junctions/);

    fs.unlinkSync(filePath('linked.bru'));
    fs.unlinkSync(filePath('linked-api'));
    expect(snapshotDisk()).toEqual(before);
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it('detects a source identity change after private staging and publishes nothing', async () => {
    const replacement = `${REQUEST_BRU}\n# changed during migration\n`;

    await expect(runMigration({
      faultInjector: (point) => {
        if (point === 'after-staging') fs.writeFileSync(filePath('ping.bru'), replacement);
      }
    })).rejects.toThrow(/changed after validation/);

    expect(fs.readFileSync(filePath('ping.bru'), 'utf8')).toBe(replacement);
    expect(fs.existsSync(filePath('ping.yml'))).toBe(false);
    expect(fs.existsSync(filePath('opencollection.yml'))).toBe(false);
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it('restores the exact concurrent replacement raced at the source move', async () => {
    const replacementContent = `${REQUEST_BRU}\n# concurrent replacement\n`;
    let replacementIdentity;

    await expect(runMigration({
      faultInjector: (point, { sourcePath } = {}) => {
        if (point !== 'before-source-move' || sourcePath !== filePath('ping.bru')) return;
        const replacementPath = filePath('.replacement-ping.bru');
        fs.writeFileSync(replacementPath, replacementContent);
        fs.renameSync(replacementPath, sourcePath);
        const stats = fs.lstatSync(sourcePath, { bigint: true });
        replacementIdentity = { dev: stats.dev, ino: stats.ino };
      }
    })).rejects.toMatchObject({
      code: 'ESTALE',
      message: expect.stringMatching(/no longer names the opened file/)
    });

    const currentStats = fs.lstatSync(filePath('ping.bru'), { bigint: true });
    expect({ dev: currentStats.dev, ino: currentStats.ino }).toEqual(replacementIdentity);
    expect(fs.readFileSync(filePath('ping.bru'), 'utf8')).toBe(replacementContent);
    expect(fs.existsSync(filePath('ping.yml'))).toBe(false);
    expect(fs.existsSync(filePath('opencollection.yml'))).toBe(false);
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it('restores a concurrent in-place source edit instead of overwriting it from backup', async () => {
    const editedContent = `${REQUEST_BRU}\n# concurrent edit at removal\n`;

    await expect(runMigration({
      faultInjector: (point, { sourcePath } = {}) => {
        if (point === 'before-source-move' && sourcePath === filePath('ping.bru')) {
          fs.writeFileSync(sourcePath, editedContent);
        }
      }
    })).rejects.toThrow(/changed at removal/);

    expect(fs.readFileSync(filePath('ping.bru'), 'utf8')).toBe(editedContent);
    expect(fs.existsSync(filePath('ping.yml'))).toBe(false);
    expect(fs.existsSync(filePath('opencollection.yml'))).toBe(false);
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it('uses no-replace publication and preserves a target created after preflight', async () => {
    const racedContent = 'created by another writer\n';

    await expect(runMigration({
      faultInjector: (point, { targetPath } = {}) => {
        if (point === 'before-target-publish' && targetPath === filePath('ping.yml')) {
          fs.writeFileSync(targetPath, racedContent, { flag: 'wx' });
        }
      }
    })).rejects.toMatchObject({ code: 'EEXIST' });

    expect(fs.readFileSync(filePath('ping.yml'), 'utf8')).toBe(racedContent);
    expect(fs.existsSync(filePath('bruno.json'))).toBe(true);
    expect(fs.existsSync(filePath('opencollection.yml'))).toBe(false);
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it('falls back to exclusive reserved-handle copy and fsync when hard links are unsupported', async () => {
    const linkError = Object.assign(new Error('hard links are unsupported'), { code: 'ENOTSUP' });
    const linkSpy = jest.spyOn(fs.promises, 'link').mockRejectedValue(linkError);

    await expect(runMigration()).resolves.toEqual(expect.objectContaining({ brunoConfig: expect.any(Object) }));

    expect(linkSpy).toHaveBeenCalled();
    expect(fs.existsSync(filePath('opencollection.yml'))).toBe(true);
    expect(listFilesRecursive(collectionDir).some((pathname) => pathname.includes('.bruno-yml-copy-'))).toBe(false);
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it('adopts a verified published identity when reserved-file writes change reported IDs', async () => {
    jest.spyOn(fs.promises, 'link').mockRejectedValue(
      Object.assign(new Error('hard links are unsupported'), { code: 'ENOTSUP' })
    );
    const realLstat = fs.promises.lstat.bind(fs.promises);
    const realOpen = fs.promises.open.bind(fs.promises);
    const identityChangedPaths = new Set();
    const withChangedIdentity = (stats) => new Proxy(stats, {
      get(target, property) {
        if (property === 'ino') return target.ino + 1000n;
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    jest.spyOn(fs.promises, 'lstat').mockImplementation(async (pathname, options) => {
      const stats = await realLstat(pathname, options);
      return identityChangedPaths.has(pathname) && options?.bigint ? withChangedIdentity(stats) : stats;
    });
    jest.spyOn(fs.promises, 'open').mockImplementation(async (pathname, flags, ...args) => {
      const handle = await realOpen(pathname, flags, ...args);
      const isReservation = flags === 'wx+' && pathname.endsWith('.yml');
      if (!isReservation && !identityChangedPaths.has(pathname)) return handle;
      return new Proxy(handle, {
        get(target, property) {
          if (property === 'truncate' && isReservation) {
            return async (...truncateArgs) => {
              const result = await target.truncate(...truncateArgs);
              identityChangedPaths.add(pathname);
              return result;
            };
          }
          if (property === 'stat') {
            return async (options) => {
              const stats = await target.stat(options);
              return identityChangedPaths.has(pathname) ? withChangedIdentity(stats) : stats;
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        }
      });
    });

    await expect(runMigration()).resolves.toEqual(expect.objectContaining({ brunoConfig: expect.any(Object) }));

    expect(identityChangedPaths.size).toBeGreaterThan(0);
    expect(fs.existsSync(filePath('opencollection.yml'))).toBe(true);
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it('does not overwrite or adopt an identical target replacement installed after reservation checking', async () => {
    jest.spyOn(fs.promises, 'link').mockRejectedValue(
      Object.assign(new Error('hard links are unsupported'), { code: 'ENOTSUP' })
    );
    let replacementIdentity;
    let raced = false;

    await expect(runMigration({
      faultInjector: async (point, { sourcePath, targetPath } = {}) => {
        if (raced || point !== 'before-reservation-publish' || targetPath !== filePath('ping.yml')) return;
        raced = true;
        await fs.promises.unlink(targetPath);
        await fs.promises.copyFile(sourcePath, targetPath, fs.constants.COPYFILE_EXCL);
        const stats = await fs.promises.lstat(targetPath, { bigint: true });
        replacementIdentity = { dev: stats.dev, ino: stats.ino, birthtimeNs: stats.birthtimeNs };
      }
    })).rejects.toMatchObject({
      code: 'ESTALE',
      message: expect.stringMatching(/no longer names the opened file/)
    });

    const currentStats = fs.lstatSync(filePath('ping.yml'), { bigint: true });
    expect({ dev: currentStats.dev, ino: currentStats.ino, birthtimeNs: currentStats.birthtimeNs })
      .toEqual(replacementIdentity);
    expect(fs.readFileSync(filePath('ping.yml'), 'utf8')).toContain('name: ping');
    expect(fs.existsSync(filePath('bruno.json'))).toBe(true);
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it('does not delete an identical replacement target during interrupted rollback recovery', async () => {
    const { transaction } = await runMigration({ deferCommit: true });
    expect(transaction.phase).toBe('prepared');
    const targetPath = filePath('ping.yml');
    const replacementPath = filePath('.replacement-ping.yml');
    fs.copyFileSync(targetPath, replacementPath);
    fs.renameSync(replacementPath, targetPath);

    await expect(recoverMigration()).rejects.toMatchObject({ migrationRecoveryRequired: true });

    expect(fs.existsSync(targetPath)).toBe(true);
    expect(fs.readFileSync(targetPath, 'utf8')).toContain('name: ping');
    expect(fs.readdirSync(backupRootDir)).toEqual(expect.arrayContaining([
      expect.stringMatching(/^migration-[a-f0-9]{64}$/),
      expect.stringMatching(/^migration-[a-f0-9]{64}\.intent\.json$/)
    ]));
  });

  it('preserves no-replace semantics when the hard-link fallback races a target creator', async () => {
    const racedContent = 'created while fallback copy was prepared\n';
    const realLink = fs.promises.link.bind(fs.promises);
    jest.spyOn(fs.promises, 'link').mockImplementation(async (sourcePath, targetPath) => {
      if (targetPath.endsWith('.yml')) {
        throw Object.assign(new Error('hard links are unsupported'), { code: 'ENOTSUP' });
      }
      return realLink(sourcePath, targetPath);
    });

    await expect(runMigration({
      faultInjector: (point, details) => {
        if (
          point === 'before-copy'
          && details.operation === 'target-publish'
          && details.index === 0
        ) {
          fs.writeFileSync(filePath('ping.yml'), racedContent, { flag: 'wx' });
        }
      }
    })).rejects.toMatchObject({ code: 'EEXIST' });

    expect(fs.readFileSync(filePath('ping.yml'), 'utf8')).toBe(racedContent);
    expect(fs.existsSync(filePath('bruno.json'))).toBe(true);
    expect(listFilesRecursive(collectionDir).some((pathname) => pathname.includes('.bruno-yml-copy-'))).toBe(false);
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it('uses the copy fallback to complete rollback when hard links are unsupported', async () => {
    const before = snapshotDisk();
    jest.spyOn(fs.promises, 'link').mockRejectedValue(
      Object.assign(new Error('hard links are unsupported'), { code: 'ENOTSUP' })
    );

    await expect(runMigration({
      faultInjector: (point, { index } = {}) => {
        if (point === 'after-source-remove' && index === 0) throw new Error('rollback requested');
      }
    })).rejects.toThrow('rollback requested');

    expect(snapshotDisk()).toEqual(before);
    expect(listFilesRecursive(collectionDir).some((pathname) => pathname.includes('.bruno-yml-copy-'))).toBe(false);
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it('rolls back targets and sources when cancelled after source removal starts', async () => {
    const before = snapshotDisk();
    let cancelled = false;

    await expect(runMigration({
      checkCancelled: () => {
        if (cancelled) throw new Error(MIGRATION_CANCELLED_MESSAGE);
      },
      faultInjector: (point) => {
        if (point === 'after-source-remove') cancelled = true;
      }
    })).rejects.toThrow(MIGRATION_CANCELLED_MESSAGE);

    expect(snapshotDisk()).toEqual(before);
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it.each([
    'after-transaction-prepared',
    'after-source-remove',
    'after-legacy-namespace-validation',
    'before-legacy-authority-quarantine',
    'after-legacy-authority-quarantine',
    'after-ready-validation',
    'after-ready-to-commit',
    'after-commit-validation',
    'before-commit-cleanup'
  ])('preserves and rejects a late .bru source injected at %s', async (faultPoint) => {
    const before = snapshotDisk();
    const lateSource = filePath(`late-${faultPoint}.bru`);
    let injected = false;

    await expect(runMigration({
      faultInjector: (point) => {
        if (injected || point !== faultPoint) return;
        injected = true;
        fs.writeFileSync(lateSource, REQUEST_BRU);
      }
    })).rejects.toThrow(/legacy source|files changed/i);

    expect(injected).toBe(true);
    expect(fs.readFileSync(lateSource, 'utf8')).toBe(REQUEST_BRU);
    fs.unlinkSync(lateSource);
    expect(snapshotDisk()).toEqual(before);
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  }, 15000);

  it.each([
    ['intent metadata write', 'after-write', 'intent', () => true, {}],
    ['intent metadata rename', 'after-rename', 'intent', () => true, {}],
    ['transaction directory creation', 'after-mkdir', 'transaction', () => true, {}],
    ['initial manifest write', 'after-write', 'manifest', ({ sequence }) => sequence === 1, {}],
    ['initial manifest rename', 'after-rename', 'manifest', ({ sequence }) => sequence === 1, {}],
    ['staging directory creation', 'after-mkdir', 'staging', () => true, {}],
    ['staged output write', 'after-write', 'staged-output', ({ index }) => index === 0, {}],
    ['target hard link', 'after-link', 'target-publish', ({ index }) => index === 0, {}],
    ['backup directory creation', 'after-mkdir', 'backup-directory', () => true, {}],
    ['source backup write', 'after-write', 'source-backup', ({ index }) => index === 0, {}],
    ['snapshot backup write', 'after-write', 'snapshot-backup', () => true, { preMigrationSnapshot: { marker: true } }]
  ])('recovers after a crash during %s', async (_, point, operation, matches, migrationOptions) => {
    const before = snapshotDisk();

    await expect(runMigration({
      ...migrationOptions,
      faultInjector: crashAfterOperation(point, operation, matches)
    })).rejects.toMatchObject({ code: SIMULATED_CRASH_CODE });

    await expect(recoverMigration()).resolves.toEqual(expect.objectContaining({ recovered: true }));
    expect(snapshotDisk()).toEqual(before);
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it.each([
    ['fallback copy', 'after-copy', 'target-publish'],
    ['fallback target reservation', 'after-write', 'target-reservation'],
    ['fallback rename', 'after-rename', 'target-publish']
  ])('recovers after a crash during %s', async (_, point, operation) => {
    const before = snapshotDisk();
    jest.spyOn(fs.promises, 'link').mockRejectedValue(
      Object.assign(new Error('hard links are unsupported'), { code: 'ENOTSUP' })
    );

    await expect(runMigration({
      faultInjector: crashAfterOperation(
        point,
        operation,
        ({ index }) => index === 0
      )
    })).rejects.toMatchObject({ code: SIMULATED_CRASH_CODE });

    await expect(recoverMigration()).resolves.toEqual(expect.objectContaining({ recovered: true }));
    expect(snapshotDisk()).toEqual(before);
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it('recovers a durable source-removal intent immediately after the move', async () => {
    const before = snapshotDisk();
    let crashed = false;

    await expect(runMigration({
      faultInjector: (point, { index } = {}) => {
        if (crashed || point !== 'after-source-move' || index !== 0) return;
        crashed = true;
        const error = new Error('crash after source move');
        error.code = SIMULATED_CRASH_CODE;
        throw error;
      }
    })).rejects.toMatchObject({ code: SIMULATED_CRASH_CODE });

    await expect(recoverMigration()).resolves.toEqual({ recovered: true, outcome: 'rolled-back' });
    expect(snapshotDisk()).toEqual(before);
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it('recovers when a restart interrupts rollback staging directory creation', async () => {
    const before = snapshotDisk();
    let rollbackStarted = false;

    await expect(runMigration({
      faultInjector: (point, details) => {
        if (!rollbackStarted && point === 'after-source-remove' && details.index === 0) {
          rollbackStarted = true;
          throw new Error('begin rollback');
        }
        if (rollbackStarted && point === 'after-mkdir' && details.operation === 'rollback-staging') {
          const error = new Error('crash during rollback staging');
          error.code = SIMULATED_CRASH_CODE;
          throw error;
        }
      }
    })).rejects.toMatchObject({ code: SIMULATED_CRASH_CODE });

    await expect(recoverMigration()).resolves.toEqual({ recovered: true, outcome: 'rolled-back' });
    expect(snapshotDisk()).toEqual(before);
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it('recovers when a restart interrupts fallback copying during source rollback', async () => {
    const before = snapshotDisk();
    let rollbackStarted = false;
    jest.spyOn(fs.promises, 'link').mockRejectedValue(
      Object.assign(new Error('hard links are unsupported'), { code: 'ENOTSUP' })
    );

    await expect(runMigration({
      faultInjector: (point, details) => {
        if (!rollbackStarted && point === 'after-source-remove' && details.index === 0) {
          rollbackStarted = true;
          throw new Error('begin rollback');
        }
        if (rollbackStarted && point === 'after-copy' && details.operation === 'source-restore') {
          const error = new Error('crash during source restore copy');
          error.code = SIMULATED_CRASH_CODE;
          throw error;
        }
      }
    })).rejects.toMatchObject({ code: SIMULATED_CRASH_CODE });

    await expect(recoverMigration()).resolves.toEqual({ recovered: true, outcome: 'rolled-back' });
    expect(snapshotDisk()).toEqual(before);
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  }, 30000);

  it('recovers after restart from a crash during source removal and can migrate again', async () => {
    const before = snapshotDisk();
    jest.spyOn(fs.promises, 'link').mockRejectedValue(
      Object.assign(new Error('hard links are unsupported'), { code: 'ENOTSUP' })
    );

    await expect(runMigration({
      faultInjector: crashAfterOperation(
        'after-source-remove',
        undefined,
        ({ index }) => index === 0
      )
    })).rejects.toMatchObject({ code: SIMULATED_CRASH_CODE });

    await expect(recoverMigration()).resolves.toEqual({ recovered: true, outcome: 'rolled-back' });
    expect(snapshotDisk()).toEqual(before);
    await expect(runMigration()).resolves.toEqual(expect.objectContaining({ brunoConfig: expect.any(Object) }));
    expect(fs.existsSync(filePath('opencollection.yml'))).toBe(true);
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  }, 30000);

  it('does not block collection reads when classified pre-manifest cleanup is temporarily denied', async () => {
    const resolvedCollectionPath = path.resolve(collectionDir);
    const transactionKey = crypto.createHash('sha256')
      .update(process.platform === 'win32' ? resolvedCollectionPath.toLowerCase() : resolvedCollectionPath)
      .digest('hex');
    const transactionPath = path.join(backupRootDir, `migration-${transactionKey}`);
    fs.mkdirSync(transactionPath);
    const realRemove = fs.promises.rm.bind(fs.promises);
    const removeSpy = jest.spyOn(fs.promises, 'rm').mockImplementation(async (pathname, options) => {
      if (pathname === transactionPath) {
        throw Object.assign(new Error('cleanup denied'), { code: 'EACCES' });
      }
      return realRemove(pathname, options);
    });

    await expect(recoverMigration()).resolves.toEqual({
      recovered: true,
      outcome: 'discarded-pre-manifest',
      cleanupPending: true
    });
    expect(fs.existsSync(filePath('bruno.json'))).toBe(true);

    removeSpy.mockRestore();
    await expect(recoverMigration()).resolves.toEqual({
      recovered: true,
      outcome: 'discarded-pre-manifest'
    });
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it('rolls back a durable prepared manifest on the next recovery attempt', async () => {
    const before = snapshotDisk();
    const preMigrationSnapshot = { marker: 'before-remap' };
    const restoreSnapshot = jest.fn(() => true);

    await runMigration({
      deferCommit: true,
      preMigrationSnapshot,
      restoreSnapshot
    });
    expect(fs.existsSync(filePath('bruno.json'))).toBe(false);
    expect(fs.readdirSync(backupRootDir)).toHaveLength(2);

    await expect(recoverInterruptedYmlMigration({
      collectionPathname: collectionDir,
      backupRootDir,
      restoreSnapshot
    })).resolves.toEqual({ recovered: true, outcome: 'rolled-back' });

    expect(snapshotDisk()).toEqual(before);
    expect(restoreSnapshot).toHaveBeenCalledWith(preMigrationSnapshot);
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it('completes a durable ready-to-commit manifest forward on the next attempt', async () => {
    const { transaction } = await runMigration({ deferCommit: true });
    await transaction.markReadyToCommit();
    expect(fs.readdirSync(backupRootDir)).toHaveLength(2);

    await expect(runMigration()).rejects.toThrow('already in YML format');

    expect(fs.existsSync(filePath('opencollection.yml'))).toBe(true);
    expect(fs.existsSync(filePath('bruno.json'))).toBe(false);
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it('recovers a ready v1 manifest written before legacy-authority metadata existed', async () => {
    const { transaction } = await runMigration({ deferCommit: true });
    await transaction.markReadyToCommit();
    const transactionDirectory = getTransactionDirectory();
    const latestManifestName = fs.readdirSync(transactionDirectory)
      .filter((name) => /^manifest-\d{8}\.json$/.test(name))
      .sort()
      .at(-1);
    const latestManifestPath = path.join(transactionDirectory, latestManifestName);
    const manifest = JSON.parse(fs.readFileSync(latestManifestPath, 'utf8'));
    delete manifest.legacyAuthority;
    fs.writeFileSync(latestManifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    await expect(recoverMigration()).resolves.toEqual({ recovered: true, outcome: 'committed' });

    expect(fs.existsSync(filePath('opencollection.yml'))).toBe(true);
    expect(fs.existsSync(filePath('bruno.json'))).toBe(false);
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it('keeps a committed collection openable when recovery-data cleanup is temporarily denied', async () => {
    const { transaction } = await runMigration({ deferCommit: true });
    await transaction.markReadyToCommit();
    const transactionDirectory = getTransactionDirectory();
    const realRemove = fs.promises.rm.bind(fs.promises);
    const removeSpy = jest.spyOn(fs.promises, 'rm').mockImplementation(async (pathname, options) => {
      if (pathname === transactionDirectory) {
        for (const name of fs.readdirSync(transactionDirectory)) {
          if (/^manifest-\d{8}\.json$/.test(name)) {
            fs.unlinkSync(path.join(transactionDirectory, name));
          }
        }
        throw Object.assign(new Error('cleanup denied'), { code: 'EACCES' });
      }
      return realRemove(pathname, options);
    });

    await expect(recoverMigration()).resolves.toEqual({
      recovered: true,
      outcome: 'committed',
      cleanupPending: true
    });
    expect(fs.existsSync(filePath('opencollection.yml'))).toBe(true);
    expect(fs.existsSync(filePath('bruno.json'))).toBe(false);

    removeSpy.mockRestore();
    await expect(recoverMigration()).resolves.toEqual({ recovered: true, outcome: 'committed' });
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it('keeps a rolled-back collection openable when recovery-data cleanup is temporarily denied', async () => {
    const before = snapshotDisk();
    await runMigration({ deferCommit: true });
    const transactionDirectory = getTransactionDirectory();
    const realRemove = fs.promises.rm.bind(fs.promises);
    const removeSpy = jest.spyOn(fs.promises, 'rm').mockImplementation(async (pathname, options) => {
      if (pathname === transactionDirectory) {
        for (const name of fs.readdirSync(transactionDirectory)) {
          if (/^manifest-\d{8}\.json$/.test(name)) {
            fs.unlinkSync(path.join(transactionDirectory, name));
          }
        }
        throw Object.assign(new Error('cleanup denied'), { code: 'EACCES' });
      }
      return realRemove(pathname, options);
    });

    await expect(recoverMigration()).resolves.toEqual({
      recovered: true,
      outcome: 'rolled-back',
      cleanupPending: true
    });
    expect(snapshotDisk()).toEqual(before);

    removeSpy.mockRestore();
    await expect(recoverMigration()).resolves.toEqual({ recovered: true, outcome: 'rolled-back' });
    expect(fs.readdirSync(backupRootDir)).toEqual([]);
  });

  it('fails closed when the latest manifest is unreadable instead of selecting an older phase', async () => {
    const before = snapshotDisk();
    const restoreSnapshot = jest.fn(() => true);
    await runMigration({
      deferCommit: true,
      preMigrationSnapshot: { marker: 'before' },
      restoreSnapshot
    });
    const transactionDirectory = getTransactionDirectory();
    const latestManifest = fs.readdirSync(transactionDirectory)
      .filter((name) => /^manifest-\d{8}\.json$/.test(name))
      .sort()
      .at(-1);
    const latestPath = path.join(transactionDirectory, latestManifest);
    const realOpen = fs.promises.open.bind(fs.promises);
    const openSpy = jest.spyOn(fs.promises, 'open').mockImplementation(async (pathname, ...args) => {
      if (pathname === latestPath) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return realOpen(pathname, ...args);
    });

    await expect(recoverMigration({ restoreSnapshot })).rejects.toThrow(/latest YML migration manifest/i);
    expect(fs.existsSync(filePath('bruno.json'))).toBe(false);
    expect(fs.existsSync(filePath('opencollection.yml'))).toBe(true);

    openSpy.mockRestore();
    await expect(recoverMigration({ restoreSnapshot })).resolves.toEqual({ recovered: true, outcome: 'rolled-back' });
    expect(snapshotDisk()).toEqual(before);
  });

  it('fails closed when the latest manifest is corrupt instead of selecting an older phase', async () => {
    const before = snapshotDisk();
    await runMigration({ deferCommit: true });
    const transactionDirectory = getTransactionDirectory();
    const latestManifest = fs.readdirSync(transactionDirectory)
      .filter((name) => /^manifest-\d{8}\.json$/.test(name))
      .sort()
      .at(-1);
    const latestPath = path.join(transactionDirectory, latestManifest);
    const originalManifest = fs.readFileSync(latestPath);
    fs.writeFileSync(latestPath, '{"version": 1, "phase":');

    await expect(recoverMigration()).rejects.toThrow(/latest YML migration manifest/i);
    expect(fs.existsSync(filePath('bruno.json'))).toBe(false);

    fs.writeFileSync(latestPath, originalManifest);
    await expect(recoverMigration()).resolves.toEqual({ recovered: true, outcome: 'rolled-back' });
    expect(snapshotDisk()).toEqual(before);
  });

  it('fails closed when the latest manifest identity changes while being opened', async () => {
    const before = snapshotDisk();
    await runMigration({ deferCommit: true });
    const transactionDirectory = getTransactionDirectory();
    const latestManifest = fs.readdirSync(transactionDirectory)
      .filter((name) => /^manifest-\d{8}\.json$/.test(name))
      .sort()
      .at(-1);
    const latestPath = path.join(transactionDirectory, latestManifest);
    const replacementPath = path.join(transactionDirectory, '.replacement-manifest.json');
    fs.copyFileSync(latestPath, replacementPath);
    const realOpen = fs.promises.open.bind(fs.promises);
    let replaced = false;
    const openSpy = jest.spyOn(fs.promises, 'open').mockImplementation(async (pathname, ...args) => {
      if (!replaced && pathname === latestPath) {
        replaced = true;
        fs.renameSync(replacementPath, latestPath);
      }
      return realOpen(pathname, ...args);
    });

    await expect(recoverMigration()).rejects.toThrow(/latest YML migration manifest/i);
    expect(fs.existsSync(filePath('bruno.json'))).toBe(false);

    openSpy.mockRestore();
    await expect(recoverMigration()).resolves.toEqual({ recovered: true, outcome: 'rolled-back' });
    expect(snapshotDisk()).toEqual(before);
  });
});

describe('migrateCollectionToYml reopen', () => {
  let collectionDir;
  let teardownToken;
  const collectionUid = 'col-uid';
  const mainWindow = { webContents: { send: jest.fn() } };
  const watcher = { removeWatcher: jest.fn() };

  beforeEach(() => {
    jest.clearAllMocks();
    mockUserDataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'yml-migration-user-data-'));
    mockSnapshotState = {
      version: '0.0.1',
      activeWorkspacePath: null,
      extras: { devTools: { open: false } },
      workspaces: [],
      collections: []
    };
    collectionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yml-migration-reopen-'));
    fs.writeFileSync(path.join(collectionDir, 'bruno.json'), JSON.stringify(BRUNO_JSON, null, 2));
    fs.writeFileSync(path.join(collectionDir, 'collection.bru'), COLLECTION_BRU);
    fs.writeFileSync(path.join(collectionDir, 'ping.bru'), REQUEST_BRU);
    teardownToken = Object.freeze(Object.create(null));
    beginCollectionTeardown.mockReset().mockReturnValue(teardownToken);
    completeCollectionTeardown.mockReset();
    waitForCollectionOperations.mockReset().mockResolvedValue(undefined);
    assertCollectionSession.mockReset();
    allowCollectionRemount.mockReset();
    unmount.mockReset().mockResolvedValue(false);
    openCollection.mockReset();
    openCollection.mockResolvedValue({ opened: true });
    watcher.removeWatcher.mockReset().mockResolvedValue(undefined);
    snapshotManager.getSnapshot.mockClear();
    snapshotManager.saveSnapshot.mockClear();
    snapshotManager.saveSnapshot.mockImplementation((snapshot) => {
      mockSnapshotState = JSON.parse(JSON.stringify(snapshot));
      return true;
    });
    snapshotManager.remapCollectionTabPaths.mockClear();
    snapshotManager.remapCollectionTabPaths.mockImplementation(() => {});
    mainWindow.webContents.send.mockClear();
  });

  afterEach(() => {
    fsExtra.removeSync(collectionDir);
    fsExtra.removeSync(mockUserDataPath);
    mockUserDataPath = undefined;
  });

  it('fails the success path when openCollection returns opened: false', async () => {
    openCollection
      .mockResolvedValueOnce({
        opened: false,
        error: 'broken opencollection.yml'
      })
      .mockResolvedValueOnce({ opened: true });

    await expect(
      migrateCollectionToYml({
        mainWindow,
        watcher,
        collectionPathname: collectionDir,
        collectionUid
      })
    ).rejects.toThrow('broken opencollection.yml');

    expect(fs.existsSync(path.join(collectionDir, 'opencollection.yml'))).toBe(false);
    expect(fs.existsSync(path.join(collectionDir, 'bruno.json'))).toBe(true);
    expect(openCollection).toHaveBeenCalledTimes(2);
    expect(allowCollectionRemount).toHaveBeenCalledTimes(1);
    expect(allowCollectionRemount).toHaveBeenCalledWith(collectionDir, collectionUid, teardownToken);
  });

  it('defers normal ready recovery during reopen so a failed handoff can still roll back', async () => {
    const recoveryRoot = path.join(mockUserDataPath, 'tmp', 'yml-migration');
    let recoveryResult;
    openCollection
      .mockImplementationOnce(async () => {
        recoveryResult = await recoverInterruptedYmlMigration({
          collectionPathname: collectionDir,
          backupRootDir: recoveryRoot,
          restoreSnapshot: (snapshot) => snapshotManager.saveSnapshot(snapshot)
        });
        expect(fs.readdirSync(recoveryRoot)).toHaveLength(2);
        return { opened: false, error: 'renderer handoff failed' };
      })
      .mockResolvedValueOnce({ opened: true });

    await expect(migrateCollectionToYml({
      mainWindow,
      watcher,
      collectionPathname: collectionDir,
      collectionUid
    })).rejects.toThrow('renderer handoff failed');

    expect(recoveryResult).toEqual({ recovered: false, outcome: 'deferred' });
    expect(fs.existsSync(path.join(collectionDir, 'bruno.json'))).toBe(true);
    expect(fs.existsSync(path.join(collectionDir, 'ping.bru'))).toBe(true);
    expect(fs.existsSync(path.join(collectionDir, 'opencollection.yml'))).toBe(false);
    expect(fs.readdirSync(recoveryRoot)).toEqual([]);
    expect(openCollection).toHaveBeenCalledTimes(2);
  });

  it('fails an unrelated recovery closed while migration-owned reopen is active', async () => {
    const recoveryRoot = path.join(mockUserDataPath, 'tmp', 'yml-migration');
    const unrelatedOpen = new AsyncResource('unrelated-collection-open');
    openCollection.mockImplementationOnce(async () => {
      await expect(unrelatedOpen.runInAsyncScope(() => recoverInterruptedYmlMigration({
        collectionPathname: collectionDir,
        backupRootDir: recoveryRoot,
        restoreSnapshot: (snapshot) => snapshotManager.saveSnapshot(snapshot)
      }))).rejects.toThrow(/reopen is in progress/);
      return { opened: true };
    });

    try {
      await expect(migrateCollectionToYml({
        mainWindow,
        watcher,
        collectionPathname: collectionDir,
        collectionUid
      })).resolves.toEqual(expect.objectContaining({ brunoConfig: expect.any(Object) }));
    } finally {
      unrelatedOpen.emitDestroy();
    }

    expect(fs.existsSync(path.join(collectionDir, 'opencollection.yml'))).toBe(true);
    expect(fs.existsSync(path.join(collectionDir, 'bruno.json'))).toBe(false);
    expect(fs.readdirSync(recoveryRoot)).toEqual([]);
  });

  it('still surfaces the migration error when reopen also returns opened: false', async () => {
    fs.writeFileSync(path.join(collectionDir, 'broken.bru'), 'meta { this is not parseable');
    openCollection.mockResolvedValue({
      opened: false,
      error: 'could not reopen'
    });

    await expect(
      migrateCollectionToYml({
        mainWindow,
        watcher,
        collectionPathname: collectionDir,
        collectionUid
      })
    ).rejects.toThrow(/failed to parse/);
  });

  it('does not remount over retained watcher handles when cleanup keeps failing', async () => {
    watcher.removeWatcher.mockRejectedValue(new Error('watcher cleanup failed'));

    await expect(
      migrateCollectionToYml({
        mainWindow,
        watcher,
        collectionPathname: collectionDir,
        collectionUid
      })
    ).rejects.toThrow('safely detach');

    expect(openCollection).not.toHaveBeenCalled();
    expect(allowCollectionRemount).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(collectionDir, 'bruno.json'))).toBe(true);
  });

  it('continues only after a failed watcher cleanup retry succeeds', async () => {
    const firstTeardown = Object.freeze(Object.create(null));
    const retryTeardown = Object.freeze(Object.create(null));
    beginCollectionTeardown
      .mockReturnValueOnce(firstTeardown)
      .mockReturnValueOnce(retryTeardown);
    watcher.removeWatcher
      .mockRejectedValueOnce(new Error('transient close failure'))
      .mockResolvedValue(undefined);

    await expect(migrateCollectionToYml({
      mainWindow,
      watcher,
      collectionPathname: collectionDir,
      collectionUid
    })).resolves.toEqual(expect.objectContaining({ brunoConfig: expect.any(Object) }));

    expect(watcher.removeWatcher).toHaveBeenCalledTimes(2);
    expect(waitForCollectionOperations).toHaveBeenNthCalledWith(1, firstTeardown);
    expect(waitForCollectionOperations).toHaveBeenNthCalledWith(2, retryTeardown);
    expect(completeCollectionTeardown).toHaveBeenCalledWith(retryTeardown);
    expect(allowCollectionRemount).toHaveBeenCalledWith(collectionDir, collectionUid, retryTeardown);
    expect(fs.existsSync(path.join(collectionDir, 'opencollection.yml'))).toBe(true);
  });

  it('waits for active collection mutations before watcher and backend cleanup', async () => {
    let finishDrain;
    waitForCollectionOperations.mockReturnValueOnce(new Promise((resolve) => {
      finishDrain = resolve;
    }));

    const migration = migrateCollectionToYml({
      mainWindow,
      watcher,
      collectionPathname: collectionDir,
      collectionUid
    });
    await Promise.resolve();

    expect(waitForCollectionOperations).toHaveBeenCalledWith(teardownToken);
    expect(unmount).not.toHaveBeenCalled();
    expect(watcher.removeWatcher).not.toHaveBeenCalled();
    expect(mainWindow.webContents.send).toHaveBeenCalledWith(
      'main:collection-mount-invalidated',
      expect.objectContaining({ collectionUid, collectionPathname: collectionDir })
    );
    expect(beginCollectionTeardown.mock.invocationCallOrder[0])
      .toBeLessThan(mainWindow.webContents.send.mock.invocationCallOrder[0]);
    expect(mainWindow.webContents.send.mock.invocationCallOrder[0])
      .toBeLessThan(waitForCollectionOperations.mock.invocationCallOrder[0]);

    finishDrain();
    await expect(migration).resolves.toEqual(expect.objectContaining({ brunoConfig: expect.any(Object) }));
    expect(waitForCollectionOperations.mock.invocationCallOrder[0])
      .toBeLessThan(unmount.mock.invocationCallOrder[0]);
    expect(unmount.mock.invocationCallOrder[0])
      .toBeLessThan(watcher.removeWatcher.mock.invocationCallOrder[0]);
    expect(watcher.removeWatcher.mock.invocationCallOrder[0])
      .toBeLessThan(completeCollectionTeardown.mock.invocationCallOrder[0]);
    expect(completeCollectionTeardown.mock.invocationCallOrder[0])
      .toBeLessThan(allowCollectionRemount.mock.invocationCallOrder[0]);
    expect(allowCollectionRemount).toHaveBeenCalledWith(collectionDir, collectionUid, teardownToken);
  });

  it('honors cancellation requested while watcher cleanup is in progress', async () => {
    let finishCleanup;
    watcher.removeWatcher.mockReturnValue(new Promise((resolve) => {
      finishCleanup = resolve;
    }));
    ipcMain.handle.mockClear();
    registerYmlMigrationIpc(mainWindow, watcher);
    const cancelHandler = ipcMain.handle.mock.calls
      .find(([channel]) => channel === 'renderer:cancel-migrate-collection-to-yml')[1];

    const migration = migrateCollectionToYml({
      mainWindow,
      watcher,
      collectionPathname: collectionDir,
      collectionUid
    });
    await Promise.resolve();
    cancelHandler(null, collectionUid);
    finishCleanup();

    await expect(migration).rejects.toThrow(MIGRATION_CANCELLED_MESSAGE);
    expect(openCollection).toHaveBeenCalledWith(mainWindow, watcher, collectionDir);
    expect(fs.existsSync(path.join(collectionDir, 'bruno.json'))).toBe(true);
  });

  it('acquires teardown authorization before emitting lifecycle events', async () => {
    await migrateCollectionToYml({
      mainWindow,
      watcher,
      collectionPathname: collectionDir,
      collectionUid
    });

    const invalidationCall = mainWindow.webContents.send.mock.calls.find(
      ([channel]) => channel === 'main:collection-mount-invalidated'
    );
    expect(invalidationCall).toBeTruthy();
    expect(beginCollectionTeardown.mock.invocationCallOrder[0])
      .toBeLessThan(mainWindow.webContents.send.mock.invocationCallOrder[0]);
  });

  it('emits no events and touches no mount for a mismatched path and UID', async () => {
    beginCollectionTeardown.mockImplementationOnce(() => {
      throw new Error('Collection identity does not match its path');
    });

    await expect(migrateCollectionToYml({
      mainWindow,
      watcher,
      collectionPathname: collectionDir,
      collectionUid: 'wrong-uid'
    })).rejects.toThrow('does not match');

    expect(mainWindow.webContents.send).not.toHaveBeenCalled();
    expect(unmount).not.toHaveBeenCalled();
    expect(watcher.removeWatcher).not.toHaveBeenCalled();
    expect(openCollection).not.toHaveBeenCalled();
    expect(allowCollectionRemount).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(collectionDir, 'bruno.json'))).toBe(true);
  });

  it('aborts a null teardown authorization before lifecycle events', async () => {
    beginCollectionTeardown.mockReturnValueOnce(null);

    await expect(migrateCollectionToYml({
      mainWindow,
      watcher,
      collectionPathname: collectionDir,
      collectionUid
    })).rejects.toThrow('teardown authorization is stale');

    expect(mainWindow.webContents.send).not.toHaveBeenCalled();
    expect(waitForCollectionOperations).not.toHaveBeenCalled();
    expect(unmount).not.toHaveBeenCalled();
    expect(watcher.removeWatcher).not.toHaveBeenCalled();
    expect(allowCollectionRemount).not.toHaveBeenCalled();
  });

  it('does not clean up or remount through a superseded teardown token', async () => {
    waitForCollectionOperations.mockRejectedValueOnce(new Error('Collection lifecycle operation was superseded'));
    beginCollectionTeardown.mockImplementationOnce(() => teardownToken).mockImplementationOnce(() => {
      throw new Error('Collection is not ready for this operation');
    });

    await expect(migrateCollectionToYml({
      mainWindow,
      watcher,
      collectionPathname: collectionDir,
      collectionUid
    })).rejects.toThrow('safely detach');

    expect(waitForCollectionOperations).toHaveBeenCalledTimes(1);
    expect(unmount).not.toHaveBeenCalled();
    expect(watcher.removeWatcher).not.toHaveBeenCalled();
    expect(completeCollectionTeardown).not.toHaveBeenCalled();
    expect(allowCollectionRemount).not.toHaveBeenCalled();
  });

  it('does not pass a null retry token to drain, cleanup, or remount', async () => {
    beginCollectionTeardown.mockReturnValueOnce(teardownToken).mockReturnValueOnce(null);
    watcher.removeWatcher.mockRejectedValueOnce(new Error('watcher cleanup failed'));

    await expect(migrateCollectionToYml({
      mainWindow,
      watcher,
      collectionPathname: collectionDir,
      collectionUid
    })).rejects.toThrow('safely detach');

    expect(waitForCollectionOperations).toHaveBeenCalledTimes(1);
    expect(waitForCollectionOperations).toHaveBeenCalledWith(teardownToken);
    expect(unmount).toHaveBeenCalledTimes(1);
    expect(watcher.removeWatcher).toHaveBeenCalledTimes(1);
    expect(completeCollectionTeardown).not.toHaveBeenCalled();
    expect(allowCollectionRemount).not.toHaveBeenCalled();
  });

  it('discards an empty manifestless transaction without blocking collection reopen', async () => {
    const recoveryRoot = path.join(mockUserDataPath, 'tmp', 'yml-migration');
    const resolvedCollectionPath = path.resolve(collectionDir);
    const transactionKey = crypto.createHash('sha256')
      .update(process.platform === 'win32' ? resolvedCollectionPath.toLowerCase() : resolvedCollectionPath)
      .digest('hex');
    fs.mkdirSync(path.join(recoveryRoot, `migration-${transactionKey}`), { recursive: true });

    await expect(migrateCollectionToYml({
      mainWindow,
      watcher,
      collectionPathname: collectionDir,
      collectionUid
    })).resolves.toEqual(expect.objectContaining({ brunoConfig: expect.any(Object) }));

    expect(allowCollectionRemount).toHaveBeenCalledWith(collectionDir, collectionUid, teardownToken);
    expect(openCollection).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(path.join(collectionDir, 'opencollection.yml'))).toBe(true);
  });

  it('fails closed on an unrecognized manifestless transaction artifact', async () => {
    const recoveryRoot = path.join(mockUserDataPath, 'tmp', 'yml-migration');
    const resolvedCollectionPath = path.resolve(collectionDir);
    const transactionKey = crypto.createHash('sha256')
      .update(process.platform === 'win32' ? resolvedCollectionPath.toLowerCase() : resolvedCollectionPath)
      .digest('hex');
    const transactionPath = path.join(recoveryRoot, `migration-${transactionKey}`);
    fs.mkdirSync(transactionPath, { recursive: true });
    fs.writeFileSync(path.join(transactionPath, 'unknown.data'), 'not owned by a durable intent\n');

    await expect(migrateCollectionToYml({
      mainWindow,
      watcher,
      collectionPathname: collectionDir,
      collectionUid
    })).rejects.toThrow(/Unrecognized pre-manifest/);

    expect(allowCollectionRemount).not.toHaveBeenCalled();
    expect(openCollection).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(collectionDir, 'bruno.json'))).toBe(true);
  });

  it('rolls back disk and the pre-remap snapshot when remapping throws', async () => {
    const originalSnapshot = JSON.parse(JSON.stringify(mockSnapshotState));
    snapshotManager.remapCollectionTabPaths.mockImplementation(() => {
      mockSnapshotState.collections.push({ pathname: collectionDir, tabs: ['changed'] });
      throw new Error('snapshot remap fault');
    });

    await expect(migrateCollectionToYml({
      mainWindow,
      watcher,
      collectionPathname: collectionDir,
      collectionUid
    })).rejects.toThrow('snapshot remap fault');

    expect(mockSnapshotState).toEqual(originalSnapshot);
    expect(fs.existsSync(path.join(collectionDir, 'bruno.json'))).toBe(true);
    expect(fs.existsSync(path.join(collectionDir, 'opencollection.yml'))).toBe(false);
    expect(openCollection).toHaveBeenCalledTimes(1);
    expect(allowCollectionRemount).toHaveBeenCalledWith(collectionDir, collectionUid, teardownToken);
  });

  it('rolls back when remapped snapshot persistence fails', async () => {
    snapshotManager.saveSnapshot.mockImplementationOnce(() => false);

    await expect(migrateCollectionToYml({
      mainWindow,
      watcher,
      collectionPathname: collectionDir,
      collectionUid
    })).rejects.toThrow('Failed to persist remapped collection snapshot');

    expect(snapshotManager.saveSnapshot).toHaveBeenCalledTimes(2);
    expect(fs.existsSync(path.join(collectionDir, 'bruno.json'))).toBe(true);
    expect(fs.existsSync(path.join(collectionDir, 'opencollection.yml'))).toBe(false);
    expect(openCollection).toHaveBeenCalledTimes(1);
  });

  it('retains recovery data until snapshot persistence and reopen succeed', async () => {
    let finishReopen;
    const pendingReopen = new Promise((resolve) => {
      finishReopen = resolve;
    });
    openCollection.mockImplementation(() => pendingReopen);

    const migration = migrateCollectionToYml({
      mainWindow,
      watcher,
      collectionPathname: collectionDir,
      collectionUid
    });
    while (openCollection.mock.calls.length === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }

    const recoveryRoot = path.join(mockUserDataPath, 'tmp', 'yml-migration');
    expect(fs.readdirSync(recoveryRoot)).toHaveLength(2);
    finishReopen({ opened: true });
    await expect(migration).resolves.toEqual(expect.objectContaining({ brunoConfig: expect.any(Object) }));
    expect(fs.readdirSync(recoveryRoot)).toEqual([]);
  });
});
