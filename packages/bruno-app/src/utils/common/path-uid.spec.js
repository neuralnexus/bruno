import { generateCollectionUid, generateUidBasedOnHash } from './index';

describe('collection path UID', () => {
  it.each([
    ['/Users/example/workspace/environments/dev.bru', 'r1gqsy000000000000000'],
    ['/Users/example/workspace', 'apl77e000000000000000'],
    ['/Users/example/openapi.yaml', '17x4tmo00000000000000'],
    ['/Users/example/collection/request.bru', 'q0ecsw000000000000000']
  ])('preserves the legacy generic UID for %s', (pathname, expected) => {
    expect(generateUidBasedOnHash(pathname)).toBe(expected);
  });

  it.each([
    ['/Users/example/collections/demo', 'C0ttOVb88D71KHVyz2RxX'],
    ['C:\\Users\\Alice\\Collection\\', 'CIgLfQWME6vjhkeleZQSz'],
    ['\\\\Server\\Share\\Folder\\', 'CRAm8i1ApxAewBLMVfCpK'],
    ['/Users/Ålice/集合', 'Cocuj20dRaLJU65ruM2hA']
  ])('preserves the persisted v7 collection UID for %s', (pathname, expected) => {
    expect(generateCollectionUid(pathname)).toBe(expected);
  });

  it('uses the shared normalized UID scheme in the renderer', () => {
    const windowsPath = 'C:\\Users\\Alice\\Collection\\';
    const normalizedPath = 'c:/users/alice/collection';

    expect(generateCollectionUid(windowsPath)).toBe(generateCollectionUid(normalizedPath));
    expect(generateCollectionUid(windowsPath)).toMatch(/^C[0-9A-Za-z]{20}$/);
  });

  it('preserves generic legacy IDs while separating a known collection collision', () => {
    const first = '/collections/Aa';
    const second = '/collections/BB';

    expect(generateUidBasedOnHash(first)).toBe('14h1xih00000000000000');
    expect(generateUidBasedOnHash(second)).toBe('14h1xih00000000000000');
    expect(generateCollectionUid(first)).not.toBe(generateCollectionUid(second));
  });
});
