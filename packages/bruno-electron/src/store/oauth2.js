const Store = require('electron-store');
const {
  generateCollectionUid,
  generateUidBasedOnHash,
  isPathUid,
  normalizePathForUid,
  uuid,
  safeStringifyJSON,
  safeParseJSON
} = require('../utils/common');
const { getVerifiedCollectionPath } = require('../services/collection-session-registry');
const { encryptStringSafe, decryptStringSafe } = require('../utils/encryption');

const getStoredCollectionPath = (record) => record?.collectionPath || record?.path;

const getVerifiedNormalizedPath = (collectionUid) => {
  const collectionPath = getVerifiedCollectionPath(collectionUid);
  if (generateCollectionUid(collectionPath) !== collectionUid) {
    throw new Error('Verified OAuth2 collection path does not match its UID');
  }
  return normalizePathForUid(collectionPath);
};

const normalizeStoredCollectionPath = (record) => {
  const collectionPath = getStoredCollectionPath(record);
  if (typeof collectionPath !== 'string' || !collectionPath) return null;
  return normalizePathForUid(collectionPath);
};

class Oauth2Store {
  constructor() {
    this.store = new Store({
      name: 'oauth2',
      clearInvalidConfig: true
    });
  }

  // Get oauth2 data for all collections
  getAllOauth2Data() {
    let oauth2Data = this.store.get('collections');
    if (!Array.isArray(oauth2Data)) oauth2Data = [];
    return oauth2Data;
  }

  // Get oauth2 data for a collection
  getOauth2DataOfCollection({ collectionUid }) {
    if (!isPathUid(collectionUid)) {
      throw new Error('Legacy collection UID cannot access OAuth2 state without a verified path');
    }

    const verifiedPath = getVerifiedNormalizedPath(collectionUid);
    const oauth2Data = this.getAllOauth2Data();
    const currentIndex = oauth2Data.findIndex((record) => record?.collectionUid === collectionUid);

    if (currentIndex >= 0) {
      const current = oauth2Data[currentIndex];
      const storedPath = normalizeStoredCollectionPath(current);
      if (storedPath && generateCollectionUid(getStoredCollectionPath(current)) !== collectionUid) {
        throw new Error('Stored OAuth2 collection path does not match its UID');
      }
      if (storedPath && storedPath !== verifiedPath) {
        throw new Error('Stored OAuth2 collection path does not match the registered collection');
      }

      if (current.collectionPath !== verifiedPath || current.path !== undefined) {
        const record = { ...current };
        delete record.path;
        const updatedRecord = { ...record, collectionPath: verifiedPath };
        const updatedOauth2Data = [...oauth2Data];
        updatedOauth2Data[currentIndex] = updatedRecord;
        this.store.set('collections', updatedOauth2Data);
        return updatedRecord;
      }
      return current;
    }

    const legacyMatches = oauth2Data
      .map((record, index) => ({ record, index }))
      .filter(({ record }) => {
        const storedCollectionPath = getStoredCollectionPath(record);
        if (!storedCollectionPath) return false;
        return normalizeStoredCollectionPath(record) === verifiedPath
          && generateUidBasedOnHash(storedCollectionPath) === record.collectionUid;
      });

    if (legacyMatches.length === 1) {
      const { record, index } = legacyMatches[0];
      const legacyRecord = { ...record };
      delete legacyRecord.path;
      const migratedRecord = {
        ...legacyRecord,
        collectionUid,
        collectionPath: verifiedPath
      };
      const updatedOauth2Data = [...oauth2Data];
      updatedOauth2Data[index] = migratedRecord;
      this.store.set('collections', updatedOauth2Data);
      return migratedRecord;
    }

    // If oauth2 data is not present for the collection, add it to the store
    const newOauth2DataForCollection = {
      collectionUid,
      collectionPath: verifiedPath
    };
    const updatedOauth2Data = [...oauth2Data, newOauth2DataForCollection];
    this.store.set('collections', updatedOauth2Data);

    return newOauth2DataForCollection;
  }

  // Update oauth2 data of a collection
  updateOauth2DataOfCollection({ collectionUid, data }) {
    if (!isPathUid(collectionUid)) {
      throw new Error('Legacy collection UID cannot update OAuth2 state');
    }

    const verifiedPath = getVerifiedNormalizedPath(collectionUid);
    const oauth2Data = this.getAllOauth2Data();
    const storedPath = normalizeStoredCollectionPath(data);
    if (storedPath && generateCollectionUid(getStoredCollectionPath(data)) !== collectionUid) {
      throw new Error('OAuth2 collection path does not match its UID');
    }
    if (storedPath && storedPath !== verifiedPath) {
      throw new Error('OAuth2 collection path does not match the registered collection');
    }

    const record = { ...data };
    delete record.path;
    const updatedRecord = {
      ...record,
      collectionUid,
      collectionPath: verifiedPath
    };

    const updatedOauth2Data = oauth2Data.filter((d) => d.collectionUid !== collectionUid);
    updatedOauth2Data.push(updatedRecord);

    this.store.set('collections', updatedOauth2Data);
  }

  // Create a new oauth2 Session Id for a collection
  createNewOauth2SessionIdForCollection({ collectionUid }) {
    let oauth2DataForCollection = this.getOauth2DataOfCollection({ collectionUid });

    let newSessionId = uuid();

    let newOauth2DataForCollection = {
      ...oauth2DataForCollection,
      sessionId: newSessionId
    };

    this.updateOauth2DataOfCollection({ collectionUid, data: newOauth2DataForCollection });

    return newOauth2DataForCollection;
  }

  // Get session id of a collection
  getSessionIdOfCollection({ collectionUid }) {
    try {
      let oauth2DataForCollection = this.getOauth2DataOfCollection({ collectionUid });

      if (oauth2DataForCollection?.sessionId && typeof oauth2DataForCollection.sessionId === 'string') {
        return oauth2DataForCollection.sessionId;
      }

      let newOauth2DataForCollection = this.createNewOauth2SessionIdForCollection({ collectionUid });
      return newOauth2DataForCollection?.sessionId;
    } catch (err) {
      console.log('error retrieving session id from cache', err);
    }
  }

  // clear session id of a collection
  clearSessionIdOfCollection({ collectionUid }) {
    try {
      const oauth2DataForCollection = {
        ...this.getOauth2DataOfCollection({ collectionUid })
      };
      delete oauth2DataForCollection.sessionId;
      delete oauth2DataForCollection.credentials;
      this.updateOauth2DataOfCollection({ collectionUid, data: oauth2DataForCollection });
    } catch (err) {
      console.log('error while clearing the oauth2 session cache', err);
    }
  }

  getCredentialsForCollection({ collectionUid, url, credentialsId }) {
    try {
      let oauth2DataForCollection = this.getOauth2DataOfCollection({ collectionUid });
      let credentials = oauth2DataForCollection?.credentials?.find((c) => (c?.url == url) && (c?.credentialsId == credentialsId));
      if (!credentials?.data) return null;
      const decryptionResult = decryptStringSafe(credentials?.data);
      const decryptedCredentialsData = safeParseJSON(decryptionResult.value);
      return decryptedCredentialsData;
    } catch (err) {
      console.log('error retrieving oauth2 credentials from cache', err);
    }
  }

  updateCredentialsForCollection({ collectionUid, url, credentialsId, credentials = {} }) {
    try {
      const encryptionResult = encryptStringSafe(safeStringifyJSON(credentials));
      const encryptedCredentialsData = encryptionResult.value;
      let oauth2DataForCollection = this.getOauth2DataOfCollection({ collectionUid });
      let filteredCredentials = oauth2DataForCollection?.credentials?.filter((c) => (c?.url !== url) || (c?.credentialsId !== credentialsId));
      if (!filteredCredentials) filteredCredentials = [];
      filteredCredentials.push({
        url,
        data: encryptedCredentialsData,
        credentialsId
      });
      let newOauth2DataForCollection = {
        ...oauth2DataForCollection,
        credentials: filteredCredentials
      };
      this.updateOauth2DataOfCollection({ collectionUid, data: newOauth2DataForCollection });
      return newOauth2DataForCollection;
    } catch (err) {
      console.log('error updating oauth2 credentials from cache', err);
    }
  }

  clearCredentialsByCredentialsId({ collectionUid, credentialsId }) {
    try {
      let oauth2DataForCollection = this.getOauth2DataOfCollection({ collectionUid });
      let filteredCredentials = oauth2DataForCollection?.credentials?.filter(
        (c) => c?.credentialsId !== credentialsId
      );
      let newOauth2DataForCollection = {
        ...oauth2DataForCollection,
        credentials: filteredCredentials
      };
      this.updateOauth2DataOfCollection({ collectionUid, data: newOauth2DataForCollection });
      return newOauth2DataForCollection;
    } catch (err) {
      console.log('error clearing oauth2 credentials by credentialsId from cache', err);
    }
  }

  clearCredentialsForCollection({ collectionUid, url, credentialsId }) {
    try {
      let oauth2DataForCollection = this.getOauth2DataOfCollection({ collectionUid });
      let filteredCredentials = oauth2DataForCollection?.credentials?.filter((c) => (c?.url !== url) || (c?.credentialsId !== credentialsId));
      let newOauth2DataForCollection = {
        ...oauth2DataForCollection,
        credentials: filteredCredentials
      };
      this.updateOauth2DataOfCollection({ collectionUid, data: newOauth2DataForCollection });
      return newOauth2DataForCollection;
    } catch (err) {
      console.log('error clearing oauth2 credentials from cache', err);
    }
  }
}

module.exports = Oauth2Store;
