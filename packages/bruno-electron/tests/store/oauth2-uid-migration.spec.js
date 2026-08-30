let mockStoreData = {};
let mockVerifiedPaths = new Map();

jest.mock('electron-store', () => {
  return jest.fn().mockImplementation(() => ({
    get: (key, fallback) => (key in mockStoreData ? mockStoreData[key] : fallback),
    set: (key, value) => {
      mockStoreData[key] = value;
    }
  }));
});

jest.mock('../../src/services/collection-session-registry', () => ({
  getVerifiedCollectionPath: jest.fn((collectionUid) => {
    if (!mockVerifiedPaths.has(collectionUid)) throw new Error('Collection is not registered');
    return mockVerifiedPaths.get(collectionUid);
  })
}));

const Oauth2Store = require('../../src/store/oauth2');
const {
  generateCollectionUid,
  generateUidBasedOnHash,
  normalizePathForUid
} = require('../../src/utils/common');

describe('OAuth2 collection UID migration', () => {
  beforeEach(() => {
    mockStoreData = {};
    mockVerifiedPaths = new Map();
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('migrates a legacy record only after its stored path matches a verified collection path', () => {
    const storedPath = 'C:\\Users\\Alice\\Collection\\';
    const verifiedPath = 'c:/users/alice/collection';
    const legacyUid = generateUidBasedOnHash(storedPath);
    const collectionUid = generateCollectionUid(verifiedPath);
    const credentials = [{ url: 'https://auth.example.test', credentialsId: 'default', data: 'encrypted' }];
    mockStoreData.collections = [{ collectionUid: legacyUid, collectionPath: storedPath, sessionId: 'session', credentials }];
    mockVerifiedPaths.set(collectionUid, verifiedPath);

    const record = new Oauth2Store().getOauth2DataOfCollection({ collectionUid });

    expect(record).toEqual({
      collectionUid,
      collectionPath: normalizePathForUid(verifiedPath),
      sessionId: 'session',
      credentials
    });
    expect(mockStoreData.collections).toEqual([record]);
  });

  it('does not migrate state from the other path in a known legacy collision', () => {
    const intendedPath = '/collections/Aa';
    const collidingPath = '/collections/BB';
    const legacyUid = generateUidBasedOnHash(intendedPath);
    const collectionUid = generateCollectionUid(intendedPath);
    expect(generateUidBasedOnHash(collidingPath)).toBe(legacyUid);
    mockStoreData.collections = [{
      collectionUid: legacyUid,
      collectionPath: collidingPath,
      sessionId: 'colliding-session',
      credentials: [{ data: 'colliding-credentials' }]
    }];
    mockVerifiedPaths.set(collectionUid, intendedPath);

    const record = new Oauth2Store().getOauth2DataOfCollection({ collectionUid });

    expect(record).toEqual({ collectionUid, collectionPath: intendedPath });
    expect(record.sessionId).toBeUndefined();
    expect(record.credentials).toBeUndefined();
    expect(mockStoreData.collections).toHaveLength(2);

    const collidingCollectionUid = generateCollectionUid(collidingPath);
    mockVerifiedPaths.set(collidingCollectionUid, collidingPath);
    const collidingRecord = new Oauth2Store().getOauth2DataOfCollection({
      collectionUid: collidingCollectionUid
    });
    expect(collidingRecord.sessionId).toBe('colliding-session');
    expect(collidingRecord.credentials).toEqual([{ data: 'colliding-credentials' }]);
  });

  it('never retrieves a pathless legacy credential record by its colliding UID', () => {
    const legacyUid = generateUidBasedOnHash('/collections/Aa');
    mockStoreData.collections = [{
      collectionUid: legacyUid,
      credentials: [{ url: 'https://auth.example.test', credentialsId: 'default', data: 'encrypted' }]
    }];

    const credentials = new Oauth2Store().getCredentialsForCollection({
      collectionUid: legacyUid,
      url: 'https://auth.example.test',
      credentialsId: 'default'
    });

    expect(credentials).toBeUndefined();
    expect(mockStoreData.collections[0].credentials).toHaveLength(1);
  });

  it('backfills the verified path on records already keyed by the new UID', () => {
    const collectionPath = '//Server/Share/Collection/';
    const collectionUid = generateCollectionUid(collectionPath);
    mockStoreData.collections = [{ collectionUid, sessionId: 'session' }];
    mockVerifiedPaths.set(collectionUid, '\\\\SERVER\\Share\\Collection');

    const record = new Oauth2Store().getOauth2DataOfCollection({ collectionUid });

    expect(record).toEqual({
      collectionUid,
      collectionPath: '//server/share/collection',
      sessionId: 'session'
    });
    expect(mockStoreData.collections).toEqual([record]);
  });

  it('accepts Windows case and separator aliases only when they identify the verified collection', () => {
    const storedPath = 'C:\\Users\\Alice\\Collection\\';
    const verifiedPath = 'c:/users/alice/collection';
    const collectionUid = generateCollectionUid(storedPath);
    mockStoreData.collections = [{ collectionUid, collectionPath: storedPath, sessionId: 'session' }];
    mockVerifiedPaths.set(collectionUid, verifiedPath);

    const record = new Oauth2Store().getOauth2DataOfCollection({ collectionUid });

    expect(record).toEqual({
      collectionUid,
      collectionPath: verifiedPath,
      sessionId: 'session'
    });
  });

  it('fails closed for lookup and clear when collection path verification is unavailable', () => {
    const collectionPath = '/collections/verified';
    const collectionUid = generateCollectionUid(collectionPath);
    const original = {
      collectionUid,
      collectionPath,
      credentials: [{ credentialsId: 'default', data: 'encrypted', url: 'https://auth.example.test' }],
      sessionId: 'session'
    };
    mockStoreData.collections = [original];
    const store = new Oauth2Store();

    expect(() => store.getOauth2DataOfCollection({ collectionUid })).toThrow('not registered');
    store.clearSessionIdOfCollection({ collectionUid });
    store.clearCredentialsForCollection({ collectionUid, credentialsId: 'default', url: 'https://auth.example.test' });

    expect(mockStoreData.collections).toEqual([original]);
  });

  it('does not retrieve or clear a record whose stored path spoofs a verified UID', () => {
    const verifiedPath = '/collections/intended';
    const spoofedPath = '/collections/spoofed';
    const collectionUid = generateCollectionUid(verifiedPath);
    const original = {
      collectionUid,
      collectionPath: spoofedPath,
      credentials: [{ credentialsId: 'default', data: 'encrypted', url: 'https://auth.example.test' }]
    };
    mockStoreData.collections = [original];
    mockVerifiedPaths.set(collectionUid, verifiedPath);
    const store = new Oauth2Store();

    expect(store.getCredentialsForCollection({
      collectionUid,
      credentialsId: 'default',
      url: 'https://auth.example.test'
    })).toBeUndefined();
    store.clearCredentialsByCredentialsId({ collectionUid, credentialsId: 'default' });

    expect(mockStoreData.collections).toEqual([original]);
  });
});
