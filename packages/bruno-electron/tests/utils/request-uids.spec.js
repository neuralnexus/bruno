const path = require('node:path');
const os = require('node:os');
const {
  getRequestUid,
  getExampleUid,
  moveRequestUidsUnderPath,
  deleteRequestUidsUnderPath,
  clearRequestUidsForCollection
} = require('../../src/cache/requestUids');

describe('request uid subtree operations', () => {
  const collectionPath = path.join(os.tmpdir(), 'bruno-request-uid-tests');

  beforeEach(() => {
    clearRequestUidsForCollection(collectionPath);
  });

  afterEach(() => {
    clearRequestUidsForCollection(collectionPath);
  });

  test('moves folder, request, and example uid mappings together', () => {
    const oldFolder = path.join(collectionPath, 'old-folder');
    const newFolder = path.join(collectionPath, 'new-folder');
    const oldRequest = path.join(oldFolder, 'request.yml');
    const newRequest = path.join(newFolder, 'request.yml');
    const siblingRequest = `${oldFolder}-sibling.yml`;
    const folderUid = getRequestUid(oldFolder);
    const requestUid = getRequestUid(oldRequest);
    const exampleUid = getExampleUid(oldRequest, 0);
    const siblingExampleUid = getExampleUid(siblingRequest, 0);

    moveRequestUidsUnderPath(oldFolder, newFolder);

    expect(getRequestUid(newFolder)).toBe(folderUid);
    expect(getRequestUid(newRequest)).toBe(requestUid);
    expect(getExampleUid(newRequest, 0)).toBe(exampleUid);
    expect(getExampleUid(siblingRequest, 0)).toBe(siblingExampleUid);
    expect(getRequestUid(oldFolder)).not.toBe(folderUid);
    expect(getRequestUid(oldRequest)).not.toBe(requestUid);
  });

  test('deletes every uid mapping below a removed folder', () => {
    const folder = path.join(collectionPath, 'folder');
    const request = path.join(folder, 'request.bru');
    const siblingRequest = `${folder}-sibling.bru`;
    const folderUid = getRequestUid(folder);
    const requestUid = getRequestUid(request);
    const exampleUid = getExampleUid(request, 0);
    const siblingExampleUid = getExampleUid(siblingRequest, 0);

    deleteRequestUidsUnderPath(folder);

    expect(getRequestUid(folder)).not.toBe(folderUid);
    expect(getRequestUid(request)).not.toBe(requestUid);
    expect(getExampleUid(request, 0)).not.toBe(exampleUid);
    expect(getExampleUid(siblingRequest, 0)).toBe(siblingExampleUid);
  });

  test('does not delete a differently cased moved path for a stale watcher event', () => {
    const movedFolder = path.join(collectionPath, 'Renamed');
    const staleFolderPath = path.join(collectionPath, 'renamed');
    const uid = getRequestUid(movedFolder);

    deleteRequestUidsUnderPath(staleFolderPath, { caseSensitive: true });

    expect(getRequestUid(movedFolder)).toBe(uid);
  });
});
