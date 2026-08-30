import { describe, expect, it } from '@jest/globals';
import { generateCollectionUid, generatePathUid, isPathUid, normalizePathForUid } from './path-uid';

const legacyHash = (value: string): string => {
  let hash = 0;
  for (let index = 0; index < value.length; index++) {
    hash = ((hash << 5) - hash + value.charCodeAt(index)) | 0;
  }
  return new Uint32Array([hash])[0].toString(36).padEnd(21, '0');
};

describe('path UIDs', () => {
  it.each([
    ['/Users/example/collections/demo', 'C0ttOVb88D71KHVyz2RxX'],
    ['C:\\Users\\Alice\\Collection\\', 'CIgLfQWME6vjhkeleZQSz'],
    ['\\\\Server\\Share\\Folder\\', 'CRAm8i1ApxAewBLMVfCpK'],
    ['/Users/Ålice/集合', 'Cocuj20dRaLJU65ruM2hA']
  ])('keeps the persisted v7 UID stable for %s', (pathname, expected) => {
    expect(generateCollectionUid(pathname)).toBe(expected);
  });

  it('separates paths that collide under the legacy 32-bit hash', () => {
    const first = '/collections/Aa';
    const second = '/collections/BB';

    expect(legacyHash(first)).toBe(legacyHash(second));
    expect(generateCollectionUid(first)).not.toBe(generateCollectionUid(second));
    expect(generateCollectionUid(first)).toBe(generatePathUid(first));
    expect(isPathUid(generateCollectionUid(first))).toBe(true);
  });

  it.each([
    ['C:\\Users\\Alice\\Collection', 'c:/users/alice/collection'],
    ['C:/Users/Alice/Collection/', 'c:/users/alice/collection'],
    ['c:\\users\\alice\\.\\Work\\..\\Collection\\', 'c:/users/alice/collection'],
    ['\\\\?\\C:\\Users\\Alice\\Collection\\', 'c:/users/alice/collection']
  ])('normalizes the Windows form %s', (input, expected) => {
    expect(normalizePathForUid(input)).toBe(expected);
    expect(generatePathUid(input)).toBe(generatePathUid(expected));
  });

  it.each([
    ['\\\\Server\\Share\\Folder\\', '//server/share/folder'],
    ['//SERVER/SHARE/Folder/', '//server/share/folder'],
    ['\\\\?\\UNC\\Server\\Share\\Folder\\', '//server/share/folder'],
    ['\\\\Server\\Share\\Folder\\.\\Nested\\..\\', '//server/share/folder'],
    ['\\\\Server\\Share\\..\\Folder', '//server/share/folder']
  ])('normalizes the UNC form %s', (input, expected) => {
    expect(normalizePathForUid(input)).toBe(expected);
    expect(generatePathUid(input)).toBe(generatePathUid(expected));
  });

  it('normalizes repeated and trailing separators without changing a POSIX root', () => {
    expect(normalizePathForUid('/opt//bruno/collections///')).toBe('/opt/bruno/collections');
    expect(normalizePathForUid('/')).toBe('/');
    expect(generatePathUid('/opt//bruno/collections///')).toBe(generatePathUid('/opt/bruno/collections'));
  });

  it('preserves literal backslashes in POSIX path segments', () => {
    const literalBackslash = '/opt/bruno/collections\\drafts';
    const slashSeparated = '/opt/bruno/collections/drafts';

    expect(normalizePathForUid(literalBackslash)).toBe(literalBackslash);
    expect(generatePathUid(literalBackslash)).not.toBe(generatePathUid(slashSeparated));
  });

  it('folds Windows case but preserves case-sensitive POSIX identities', () => {
    expect(generatePathUid('C:/Users/Alice/Collection')).toBe(generatePathUid('c:/users/alice/collection'));
    expect(generatePathUid('/Users/Alice/Collection')).not.toBe(generatePathUid('/users/alice/collection'));
  });
});
