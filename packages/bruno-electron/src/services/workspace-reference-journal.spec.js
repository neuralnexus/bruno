const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const yaml = require('js-yaml');
const {
  MANIFEST_VERSION,
  WorkspaceReferenceJournal,
  hashContentRevision
} = require('./workspace-reference-journal');

const writeWorkspace = (workspacePath, collections) => {
  fs.mkdirSync(workspacePath, { recursive: true });
  const content = yaml.dump({
    opencollection: '1.0.0',
    info: { name: path.basename(workspacePath), type: 'workspace' },
    collections,
    specs: [],
    docs: ''
  });
  fs.writeFileSync(path.join(workspacePath, 'workspace.yml'), content);
  return content;
};

const createDeletionManifest = ({ root, workspacePath, collectionPath, content, operationId }) => {
  const quarantinePath = path.join(root, `.bruno-delete-${operationId}`);
  const markerContent = 'owned marker';
  return {
    version: MANIFEST_VERSION,
    operationId,
    phase: 'prepared',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    manifestPath: `${quarantinePath}.json`,
    workspace: { uid: 'workspace-uid', path: workspacePath },
    config: {
      beforeRevision: hashContentRevision(content),
      afterRevision: hashContentRevision(`${content}\n`)
    },
    collection: { uid: 'collection-uid', persistedEntry: { name: 'Collection', path: collectionPath } },
    root: {
      originalPath: collectionPath,
      quarantinePath,
      identity: {
        dev: '1',
        ino: '2',
        parentPath: root,
        parentDev: '1',
        parentIno: '3'
      },
      marker: {
        name: `.bruno-delete-marker-${operationId}`,
        digest: createHash('sha256').update(markerContent).digest('hex')
      }
    }
  };
};

describe('WorkspaceReferenceJournal', () => {
  let root;
  let storagePath;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bruno-workspace-journal-'));
    storagePath = path.join(root, 'user-data', 'workspace-reference-journal.json');
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
  });

  test('retains a reverse index for closed workspaces across process restarts', () => {
    const collectionPath = path.join(root, 'collection');
    const firstWorkspace = path.join(root, 'first-workspace');
    const closedWorkspace = path.join(root, 'closed-workspace');
    writeWorkspace(firstWorkspace, [{ name: 'Collection', path: collectionPath }]);
    writeWorkspace(closedWorkspace, [{ name: 'Shared', path: collectionPath }]);

    const journal = new WorkspaceReferenceJournal({ storagePath });
    expect(journal.initializeKnownWorkspaces([firstWorkspace, closedWorkspace]).complete).toBe(true);
    expect(journal.getReferences(collectionPath).map((reference) => reference.workspacePath).sort()).toEqual(
      [firstWorkspace, closedWorkspace].sort()
    );

    const restarted = new WorkspaceReferenceJournal({ storagePath });
    expect(restarted.initializeKnownWorkspaces([]).complete).toBe(true);
    expect(restarted.getReferences(collectionPath).map((reference) => reference.workspacePath).sort()).toEqual(
      [firstWorkspace, closedWorkspace].sort()
    );
  });

  test('fails closed while a persisted workspace is unavailable and recovers when it returns', () => {
    const workspacePath = path.join(root, 'temporarily-missing');
    const journal = new WorkspaceReferenceJournal({ storagePath });

    expect(journal.initializeKnownWorkspaces([workspacePath]).complete).toBe(false);
    writeWorkspace(workspacePath, []);
    expect(journal.initializeKnownWorkspaces([]).complete).toBe(true);
  });

  test('clears stale migration coverage errors after a clean initialization', () => {
    const workspacePath = path.join(root, 'workspace');
    writeWorkspace(workspacePath, []);
    const journal = new WorkspaceReferenceJournal({ storagePath });
    journal.setMigrationCoverageErrors([new Error('last-opened store was unavailable')]);

    journal.setMigrationCoverageErrors([]);
    expect(journal.initializeKnownWorkspaces([workspacePath]).complete).toBe(true);
    expect(new WorkspaceReferenceJournal({ storagePath }).getCoverage().complete).toBe(true);
  });

  test('durably clears a workspace coverage error when unchanged valid content is observed again', () => {
    const workspacePath = path.join(root, 'workspace');
    const content = writeWorkspace(workspacePath, []);
    const journal = new WorkspaceReferenceJournal({ storagePath });
    journal.initializeKnownWorkspaces([workspacePath]);

    expect(() => journal.observeWorkspaceFile(workspacePath, '{broken')).toThrow();
    expect(journal.getCoverage().complete).toBe(false);
    expect(journal.observeWorkspaceFile(workspacePath, content)).toBe(true);

    expect(new WorkspaceReferenceJournal({ storagePath }).getCoverage().complete).toBe(true);
  });

  test('persists same-parent deletion manifests and operation pointers', () => {
    const workspacePath = path.join(root, 'workspace');
    const collectionPath = path.join(root, 'collection');
    const operationId = '11111111-1111-4111-8111-111111111111';
    const content = writeWorkspace(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    const manifest = createDeletionManifest({ root, workspacePath, collectionPath, content, operationId });
    const manifestPath = manifest.manifestPath;

    const journal = new WorkspaceReferenceJournal({ storagePath });
    journal.initializeKnownWorkspaces([workspacePath]);
    journal.beginDeletion(manifest);
    journal.persistDeletion(manifest);

    expect(path.dirname(manifestPath)).toBe(path.dirname(collectionPath));
    expect(fs.existsSync(manifestPath)).toBe(true);
    const restarted = new WorkspaceReferenceJournal({ storagePath });
    expect(restarted.readDeletion(operationId)).toEqual(expect.objectContaining({
      operationId,
      phase: 'prepared',
      manifestMissing: false
    }));

    restarted.completeDeletion(operationId);
    expect(fs.existsSync(manifestPath)).toBe(false);
    expect(restarted.getPendingDeletionIds()).toEqual([]);
  });

  test('requires a complete quarantine identity after the collection root is renamed', () => {
    const workspacePath = path.join(root, 'workspace');
    const collectionPath = path.join(root, 'collection');
    const operationId = '44444444-4444-4444-8444-444444444444';
    const content = writeWorkspace(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    const manifest = createDeletionManifest({ root, workspacePath, collectionPath, content, operationId });
    manifest.phase = 'quarantined';
    const journal = new WorkspaceReferenceJournal({ storagePath });

    expect(() => journal.beginDeletion(manifest)).toThrow('proof is malformed');
    manifest.root.quarantineIdentity = { dev: '1', ino: '2' };
    expect(() => journal.beginDeletion(manifest)).toThrow('proof is malformed');
    manifest.root.quarantineIdentity.birthtimeNs = '3';
    expect(() => journal.beginDeletion(manifest)).not.toThrow();
  });

  test('rejects malformed operation ownership and persisted collection paths', () => {
    const workspacePath = path.join(root, 'workspace');
    const collectionPath = path.join(root, 'collection');
    const content = writeWorkspace(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    const journal = new WorkspaceReferenceJournal({ storagePath });
    const malformedIdManifest = createDeletionManifest({
      root,
      workspacePath,
      collectionPath,
      content,
      operationId: 'not-an-operation-id'
    });

    expect(() => journal.beginDeletion(malformedIdManifest)).toThrow('Malformed workspace deletion manifest');

    const mismatchedPathManifest = createDeletionManifest({
      root,
      workspacePath,
      collectionPath,
      content,
      operationId: '55555555-5555-4555-8555-555555555555'
    });
    mismatchedPathManifest.collection.persistedEntry.path = path.join(root, 'other-collection');
    expect(() => journal.beginDeletion(mismatchedPathManifest)).toThrow('proof is malformed');
    mismatchedPathManifest.collection.persistedEntry.path = collectionPath;
    mismatchedPathManifest.collection.persistedEntry.name = '';
    expect(() => journal.beginDeletion(mismatchedPathManifest)).toThrow('proof is malformed');
  });

  test('does not overwrite a corrupt journal and reports unknown coverage', () => {
    fs.mkdirSync(path.dirname(storagePath), { recursive: true });
    fs.writeFileSync(storagePath, '{broken');
    const workspacePath = path.join(root, 'workspace');
    const content = writeWorkspace(workspacePath, []);

    const journal = new WorkspaceReferenceJournal({ storagePath });
    expect(journal.initializeKnownWorkspaces([workspacePath]).complete).toBe(false);
    expect(journal.observeWorkspaceFile(workspacePath, content)).toBe(false);
    expect(fs.readFileSync(storagePath, 'utf8')).toBe('{broken');
  });

  test('rejects a deletion pointer that redirects manifest cleanup outside its owned path', () => {
    const workspacePath = path.join(root, 'workspace');
    const collectionPath = path.join(root, 'collection');
    const operationId = '22222222-2222-4222-8222-222222222222';
    const content = writeWorkspace(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    const manifest = createDeletionManifest({ root, workspacePath, collectionPath, content, operationId });
    const protectedPath = path.join(root, 'protected.txt');
    fs.writeFileSync(protectedPath, 'keep this file');
    const state = {
      version: 1,
      coverage: { initialized: true, unknown: [] },
      workspaces: {},
      collectionOwners: {},
      deletions: {
        [operationId]: {
          phase: 'prepared',
          manifestPath: protectedPath,
          manifest
        }
      }
    };
    fs.mkdirSync(path.dirname(storagePath), { recursive: true });
    fs.writeFileSync(storagePath, `${JSON.stringify(state)}\n`);
    const originalJournal = fs.readFileSync(storagePath, 'utf8');

    const journal = new WorkspaceReferenceJournal({ storagePath });
    expect(journal.getCoverage().complete).toBe(false);
    journal.markDeletionConflict(operationId, 'conflict');
    journal.completeDeletion(operationId);

    expect(fs.readFileSync(protectedPath, 'utf8')).toBe('keep this file');
    expect(fs.readFileSync(storagePath, 'utf8')).toBe(originalJournal);
  });

  test('does not overwrite or remove a replacement at an owned manifest path', () => {
    const workspacePath = path.join(root, 'workspace');
    const collectionPath = path.join(root, 'collection');
    const operationId = '33333333-3333-4333-8333-333333333333';
    const content = writeWorkspace(workspacePath, [{ name: 'Collection', path: collectionPath }]);
    const manifest = createDeletionManifest({ root, workspacePath, collectionPath, content, operationId });
    const journal = new WorkspaceReferenceJournal({ storagePath });
    journal.initializeKnownWorkspaces([workspacePath]);
    journal.beginDeletion(manifest);
    journal.persistDeletion(manifest);
    fs.writeFileSync(manifest.manifestPath, 'replacement content');

    expect(() => journal.readDeletion(operationId)).toThrow();
    journal.markDeletionConflict(operationId, 'manifest was replaced');
    expect(() => journal.completeDeletion(operationId)).toThrow();

    expect(fs.readFileSync(manifest.manifestPath, 'utf8')).toBe('replacement content');
    expect(journal.getPendingDeletionIds()).toEqual([operationId]);
  });
});
