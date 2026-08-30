jest.mock('nanoid', () => {
  let counter = 0;
  return { customAlphabet: () => () => `test-uid-${counter += 1}` };
});

const { describe, it, expect } = require('@jest/globals');
import {
  mergeHeaders,
  transformRequestToSaveToFilesystem,
  getCollectionItemCounts,
  refreshUidsInItem,
  hasRequestChanges,
  hasStructuredRequestChanges,
  getRequestFileModeContentFingerprint,
  getRequestFileModeFingerprint,
  needsRequestFileModeMaterialization,
  hasCurrentRequestFileModeRaw,
  hasRequestFileModeRawProvenance,
  hasExampleChanges,
  findParentItemInCollection,
  replaceRequestFileModeStructuredFields,
  areRequestFileModeRoundTripItemsEquivalent
} from './index';

describe('mergeHeaders', () => {
  it('should include headers from collection, folder and request (with correct precedence)', () => {
    const collection = {
      root: {
        request: {
          headers: [
            { name: 'X-Collection', value: 'c', enabled: true }
          ]
        }
      }
    };

    const folder = {
      type: 'folder',
      root: {
        request: {
          headers: [
            { name: 'X-Folder', value: 'f', enabled: true }
          ]
        }
      }
    };

    const request = {
      headers: [
        { name: 'X-Request', value: 'r', enabled: true }
      ]
    };

    const headers = mergeHeaders(collection, request, [folder]);
    const names = headers.map((h) => h.name);
    expect(names).toEqual(expect.arrayContaining(['X-Collection', 'X-Folder', 'X-Request']));
  });
});

describe('transformRequestToSaveToFilesystem', () => {
  it('preserves header and param annotations', () => {
    const item = {
      uid: 'requestuid123456789012',
      type: 'http-request',
      name: 'Annotated Request',
      seq: 1,
      settings: {},
      tags: [],
      examples: [],
      request: {
        method: 'GET',
        url: 'https://example.com',
        params: [
          {
            uid: 'paramuid1234567890123',
            name: 'q',
            value: '1',
            description: '',
            annotations: [{ name: 'param-note', value: 'keep me' }],
            type: 'query',
            enabled: true
          }
        ],
        headers: [
          {
            uid: 'headeruid123456789012',
            name: 'X-Test',
            value: '1',
            description: '',
            annotations: [{ name: 'header-note', value: 'keep me' }],
            enabled: true
          }
        ],
        auth: { mode: 'none' },
        body: { mode: 'none' },
        script: { req: '', res: '' },
        vars: { req: [], res: [] },
        assertions: [],
        tests: '',
        docs: ''
      }
    };

    const transformed = transformRequestToSaveToFilesystem(item);

    expect(transformed.request.params[0].annotations).toEqual([{ name: 'param-note', value: 'keep me' }]);
    expect(transformed.request.headers[0].annotations).toEqual([{ name: 'header-note', value: 'keep me' }]);
  });

  it('preserves standalone app descriptions', () => {
    const transformed = transformRequestToSaveToFilesystem({
      uid: 'app-uid',
      type: 'app',
      name: 'Dashboard',
      description: 'Operational overview',
      seq: 1,
      tags: [],
      settings: {},
      app: { code: 'export default {}' }
    });

    expect(transformed.description).toBe('Operational overview');
  });
});

describe('refreshUidsInItem', () => {
  it('refreshes variables and example-owned identifiers', () => {
    const item = {
      uid: 'source',
      request: {
        headers: [],
        params: [],
        vars: {
          req: [{ uid: 'request-var' }],
          res: [{ uid: 'response-var' }]
        },
        body: { multipartForm: [], formUrlEncoded: [], file: [], ws: [] },
        assertions: []
      },
      examples: [{
        uid: 'example',
        itemUid: 'source',
        request: {
          headers: [{ uid: 'example-header' }],
          params: [],
          vars: { req: [], res: [] },
          body: { multipartForm: [], formUrlEncoded: [], file: [], ws: [] },
          assertions: []
        },
        response: { headers: [{ uid: 'response-header' }] }
      }]
    };

    const refreshed = refreshUidsInItem(item);

    expect(refreshed.uid).not.toBe('source');
    expect(refreshed.request.vars.req[0].uid).not.toBe('request-var');
    expect(refreshed.request.vars.res[0].uid).not.toBe('response-var');
    expect(refreshed.examples[0].uid).not.toBe('example');
    expect(refreshed.examples[0].itemUid).toBe(refreshed.uid);
    expect(refreshed.examples[0].request.headers[0].uid).not.toBe('example-header');
    expect(refreshed.examples[0].response.headers[0].uid).not.toBe('response-header');
  });
});

describe('hasRequestChanges', () => {
  it('keeps a duplicated transient request unsaved even before further edits', () => {
    expect(hasRequestChanges({ isTransientDuplicate: true, draft: null })).toBe(true);
  });
});

describe('hasStructuredRequestChanges', () => {
  const item = {
    uid: 'duplicate',
    type: 'http-request',
    name: 'Request copy',
    seq: 1,
    tags: [],
    settings: {},
    examples: [],
    request: {
      method: 'GET',
      url: 'https://example.com',
      params: [],
      headers: [],
      auth: { mode: 'none' },
      body: { mode: 'none' },
      script: {},
      vars: {},
      assertions: [],
      tests: '',
      docs: ''
    },
    raw: 'original raw',
    isTransientDuplicate: true
  };

  it('ignores raw-only draft changes and transient metadata', () => {
    const duplicate = {
      ...item,
      draft: { ...item, raw: 'edited raw' }
    };

    expect(hasStructuredRequestChanges(duplicate)).toBe(false);
  });

  it('detects semantic edits made after duplication', () => {
    const duplicate = {
      ...item,
      draft: { ...item, request: { ...item.request, url: 'https://example.com/edited' } }
    };

    expect(hasStructuredRequestChanges(duplicate)).toBe(true);
  });

  it('ignores rehydrated example and nested request uids', () => {
    const example = {
      uid: 'example-original',
      itemUid: item.uid,
      name: 'Example',
      request: { headers: [{ uid: 'header-original', name: 'x-test', value: '1', enabled: true }] },
      response: { headers: [{ uid: 'response-header-original', name: 'content-type', value: 'text/plain' }] }
    };
    const duplicate = {
      ...item,
      examples: [example],
      draft: {
        ...item,
        examples: [{
          ...example,
          uid: 'example-rehydrated',
          itemUid: 'rehydrated-item',
          request: { headers: [{ ...example.request.headers[0], uid: 'header-rehydrated' }] },
          response: { headers: [{ ...example.response.headers[0], uid: 'response-header-rehydrated' }] }
        }]
      }
    };

    expect(hasStructuredRequestChanges(duplicate)).toBe(false);
  });
});

describe('needsRequestFileModeMaterialization', () => {
  const item = {
    uid: 'request',
    type: 'http-request',
    name: 'Request',
    seq: 1,
    tags: [],
    settings: {},
    examples: [],
    request: {
      method: 'GET',
      url: 'https://example.com',
      params: [],
      headers: [],
      auth: { mode: 'none' },
      body: { mode: 'none' },
      script: {},
      vars: {},
      assertions: [],
      tests: '',
      docs: ''
    },
    raw: 'original raw'
  };

  it('requires new raw after structured edits', () => {
    const request = {
      ...item,
      draft: { ...item, request: { ...item.request, url: 'https://example.com/edited' } }
    };

    expect(needsRequestFileModeMaterialization(request)).toBe(true);
  });

  it('preserves raw edits while the structured fingerprint is still current', () => {
    const request = {
      ...item,
      draft: { ...item, request: { ...item.request, url: 'https://example.com/edited' } }
    };
    request.draft.rawStructuredFingerprint = getRequestFileModeFingerprint(request);
    request.draft.raw = 'user-authored raw edit';

    expect(needsRequestFileModeMaterialization(request)).toBe(false);
    expect(hasCurrentRequestFileModeRaw(request)).toBe(true);
  });

  it('requires rematerialization after structured state changes again', () => {
    const request = {
      ...item,
      draft: { ...item, request: { ...item.request, url: 'https://example.com/first-edit' } }
    };
    request.draft.rawStructuredFingerprint = getRequestFileModeFingerprint(request);
    request.draft.request = { ...request.draft.request, url: 'https://example.com/second-edit' };

    expect(needsRequestFileModeMaterialization(request)).toBe(true);
  });

  it('uses the content fingerprint for duplicate raw whose source metadata is detached', () => {
    const request = {
      ...item,
      draft: {
        ...item,
        name: 'Request copy',
        seq: 4,
        raw: 'byte-exact source raw',
        _duplicateRawMetadataDetached: true,
        rawStructuredContentFingerprint: getRequestFileModeContentFingerprint(item)
      }
    };

    expect(getRequestFileModeFingerprint(request)).not.toBe(getRequestFileModeFingerprint(item));
    expect(hasCurrentRequestFileModeRaw(request)).toBe(true);
    expect(needsRequestFileModeMaterialization(request)).toBe(false);
  });

  it('invalidates metadata-detached duplicate raw after a modeled content edit', () => {
    const request = {
      ...item,
      draft: {
        ...item,
        name: 'Request copy',
        seq: 4,
        raw: 'byte-exact source raw',
        _duplicateRawMetadataDetached: true,
        rawStructuredContentFingerprint: getRequestFileModeContentFingerprint(item)
      }
    };
    request.draft.request = { ...request.draft.request, url: 'https://example.com/edited' };

    expect(hasCurrentRequestFileModeRaw(request)).toBe(false);
    expect(needsRequestFileModeMaterialization(request)).toBe(true);
  });

  it('does not invalidate current raw when runtime UIDs are rehydrated', () => {
    const request = {
      ...item,
      draft: {
        ...item,
        request: {
          ...item.request,
          headers: [{ uid: 'header-original', name: 'x-test', value: '1', enabled: true }]
        }
      }
    };
    request.draft.rawStructuredFingerprint = getRequestFileModeFingerprint(request);
    request.draft.request = {
      ...request.draft.request,
      headers: [{ ...request.draft.request.headers[0], uid: 'header-rehydrated' }]
    };

    expect(hasCurrentRequestFileModeRaw(request)).toBe(true);
    expect(needsRequestFileModeMaterialization(request)).toBe(false);
  });

  it('distinguishes non-finite typed values in file-mode fingerprints', () => {
    const requestWithNaN = {
      ...item,
      request: {
        ...item.request,
        vars: { req: [{ name: 'value', value: NaN, enabled: true }], res: [] }
      }
    };
    const requestWithInfinity = {
      ...item,
      request: {
        ...item.request,
        vars: { req: [{ name: 'value', value: Infinity, enabled: true }], res: [] }
      }
    };

    expect(getRequestFileModeFingerprint(requestWithNaN))
      .not.toBe(getRequestFileModeFingerprint(requestWithInfinity));
  });

  it('does not collide typed sentinels with user-authored objects', () => {
    const requestWithNaN = {
      ...item,
      request: {
        ...item.request,
        vars: { req: [{ name: 'value', value: NaN, enabled: true }], res: [] }
      }
    };
    const requestWithSentinelShapedObject = {
      ...item,
      request: {
        ...item.request,
        vars: {
          req: [{ name: 'value', value: { __brunoFileModeNumber: 'NaN' }, enabled: true }],
          res: []
        }
      }
    };

    expect(getRequestFileModeFingerprint(requestWithNaN))
      .not.toBe(getRequestFileModeFingerprint(requestWithSentinelShapedObject));
  });

  it('accepts serializer defaults added by a YAML File Mode round trip', () => {
    const parsed = {
      ...item,
      description: null,
      settings: {
        encodeUrl: true,
        timeout: 0,
        followRedirects: true,
        maxRedirects: 5,
        forwardAuthorizationHeader: true
      },
      request: {
        ...item.request,
        auth: {
          mode: 'none',
          awsv4: null,
          basic: null,
          bearer: null,
          digest: null,
          ntlm: null,
          oauth2: null,
          wsse: null,
          apikey: null,
          akamaiEdgegrid: null
        },
        body: {
          mode: 'none',
          json: null,
          text: null,
          xml: null,
          sparql: null,
          formUrlEncoded: [],
          multipartForm: [],
          graphql: null,
          file: []
        },
        script: { req: null, res: null },
        vars: { req: [], res: [] },
        tests: null,
        docs: null
      }
    };

    expect(areRequestFileModeRoundTripItemsEquivalent(item, parsed, 'yml')).toBe(true);
  });

  it.each([
    ['BRU', 'bru', ''],
    ['YML', 'yml', null]
  ])('canonicalizes omitted descriptions and %s multipart defaults', (_label, format, contentType) => {
    const expected = {
      ...item,
      request: {
        ...item.request,
        body: {
          mode: 'multipartForm',
          multipartForm: [{
            type: 'text',
            name: 'field',
            value: 'value',
            description: '',
            contentType: '',
            enabled: true
          }]
        }
      }
    };
    const parsed = {
      ...expected,
      description: '',
      request: {
        ...expected.request,
        body: {
          mode: 'multipartForm',
          multipartForm: [{
            type: 'text',
            name: 'field',
            value: 'value',
            contentType,
            enabled: true
          }]
        }
      }
    };

    expect(areRequestFileModeRoundTripItemsEquivalent(expected, parsed, format)).toBe(true);
  });

  it.each([
    ['BRU', 'bru'],
    ['YML', 'yml']
  ])('allows %s round trips to omit empty inactive body branches', (_label, format) => {
    const expected = {
      ...item,
      request: {
        ...item.request,
        body: {
          mode: 'json',
          json: '{"active":true}',
          text: '',
          xml: null,
          sparql: '',
          formUrlEncoded: [],
          multipartForm: [],
          graphql: { query: '', variables: '' },
          file: []
        }
      }
    };
    const parsed = {
      ...expected,
      request: {
        ...expected.request,
        body: format === 'yml'
          ? {
              mode: 'json',
              json: '{"active":true}',
              text: null,
              xml: null,
              sparql: null,
              formUrlEncoded: [],
              multipartForm: [],
              graphql: null,
              file: []
            }
          : { mode: 'json', json: '{"active":true}' }
      }
    };

    expect(areRequestFileModeRoundTripItemsEquivalent(expected, parsed, format)).toBe(true);
  });

  it.each([
    ['BRU', 'bru'],
    ['YML', 'yml']
  ])('rejects %s round trips that drop non-empty inactive body branches', (_label, format) => {
    const expected = {
      ...item,
      request: {
        ...item.request,
        body: {
          mode: 'json',
          json: '{"active":true}',
          text: 'retain inactive text',
          multipartForm: [{
            type: 'text',
            name: 'retain',
            value: 'inactive multipart',
            enabled: true
          }]
        }
      }
    };
    const parsed = {
      ...expected,
      request: {
        ...expected.request,
        body: { mode: 'json', json: '{"active":true}' }
      }
    };

    expect(areRequestFileModeRoundTripItemsEquivalent(expected, parsed, format)).toBe(false);
  });

  it('accepts a BRU round trip that preserves non-empty inactive body branches', () => {
    const expected = {
      ...item,
      request: {
        ...item.request,
        body: {
          mode: 'json',
          json: '{}',
          text: 'retain inactive text'
        }
      }
    };

    expect(areRequestFileModeRoundTripItemsEquivalent(expected, {
      ...expected,
      request: {
        ...expected.request,
        body: { mode: 'json', json: '{}', text: 'retain inactive text' }
      }
    }, 'bru')).toBe(true);
  });

  it('rejects a BRU-to-YML lossless claim when YML drops inactive body content', () => {
    const bruItem = {
      ...item,
      request: {
        ...item.request,
        body: {
          mode: 'json',
          json: '{}',
          xml: '<retain-me />'
        }
      }
    };
    const ymlRoundTrip = {
      ...bruItem,
      request: {
        ...bruItem.request,
        body: { mode: 'json', json: '{}' }
      }
    };

    expect(areRequestFileModeRoundTripItemsEquivalent(bruItem, ymlRoundTrip, 'yml')).toBe(false);
  });

  it('still rejects typed value loss after normalizing YAML defaults', () => {
    const expected = {
      ...item,
      request: {
        ...item.request,
        vars: { req: [{ name: 'value', value: '1', enabled: true }], res: [] }
      }
    };
    const parsed = {
      ...expected,
      request: {
        ...expected.request,
        vars: { req: [{ name: 'value', value: 1, enabled: true }], res: [] }
      }
    };

    expect(areRequestFileModeRoundTripItemsEquivalent(expected, parsed, 'yml')).toBe(false);
  });

  it('tracks authored raw provenance after its structured authority becomes stale', () => {
    const request = {
      ...item,
      draft: {
        ...item,
        _fileModeRawProvenance: 'user',
        raw: 'authored raw'
      }
    };
    request.draft.rawStructuredFingerprint = getRequestFileModeFingerprint(request);
    request.draft.request = { ...request.draft.request, url: 'https://example.com/structured-edit' };

    expect(hasRequestFileModeRawProvenance(request)).toBe(true);
    expect(hasCurrentRequestFileModeRaw(request)).toBe(false);
  });

  it('tracks explicit raw provenance stored on the item independently of its draft', () => {
    const request = {
      ...item,
      _fileModeRawProvenance: 'preserved',
      draft: { ...item, raw: 'authored raw' }
    };

    expect(hasRequestFileModeRawProvenance(request)).toBe(true);
  });

  it('does not treat a fingerprint without usable raw content as current', () => {
    const request = {
      ...item,
      draft: { ...item, raw: undefined }
    };
    request.draft.rawStructuredFingerprint = getRequestFileModeFingerprint(request);

    expect(hasCurrentRequestFileModeRaw(request)).toBe(false);
  });

  it('does not try to stringify standalone script files', () => {
    expect(needsRequestFileModeMaterialization({
      uid: 'script',
      type: 'js',
      raw: 'console.log(1)',
      draft: { raw: 'console.log(2)' }
    })).toBe(false);
  });

  it('fails closed when a supported draft cannot be transformed', () => {
    expect(needsRequestFileModeMaterialization({
      uid: 'malformed',
      type: 'http-request',
      request: {},
      draft: { uid: 'malformed', type: 'http-request', request: null }
    })).toBe(true);
  });
});

describe('raw-fidelity replacement and Save As guards', () => {
  const item = {
    uid: 'request',
    type: 'http-request',
    name: 'Request',
    description: 'remove me',
    seq: 1,
    tags: ['old'],
    settings: { timeout: 1000 },
    examples: [{ name: 'old example' }],
    app: { enabled: true, code: 'old app' },
    request: {
      method: 'GET',
      url: 'https://example.com',
      params: [],
      headers: [],
      auth: { mode: 'none' },
      body: { mode: 'none' },
      script: {},
      vars: {},
      assertions: [],
      tests: '',
      docs: ''
    }
  };

  it('removes persisted fields omitted by parsed File Mode content', () => {
    const replaced = replaceRequestFileModeStructuredFields(item, {
      type: 'http-request',
      name: 'Parsed',
      seq: 2,
      request: { ...item.request, url: 'https://example.com/parsed' }
    });

    expect(replaced).not.toHaveProperty('description');
    expect(replaced).not.toHaveProperty('settings');
    expect(replaced).not.toHaveProperty('tags');
    expect(replaced).not.toHaveProperty('examples');
    expect(replaced).not.toHaveProperty('app');
    expect(replaced.request.url).toBe('https://example.com/parsed');
  });

  it('allows metadata-only Save As changes when raw content can be patched', () => {
    const transient = {
      ...item,
      isTransient: true,
      hasFileModeDraft: true,
      _fileModeRawProvenance: 'preserved'
    };
    transient.rawStructuredContentFingerprint = getRequestFileModeContentFingerprint(transient);

    expect(() => transformRequestToSaveToFilesystem({ ...transient, name: 'Renamed', seq: 2 }))
      .not.toThrow();
  });

  it('fails closed when Save As would discard structured changes from authored raw', () => {
    const transient = {
      ...item,
      isTransient: true,
      hasFileModeDraft: true,
      _fileModeRawProvenance: 'preserved'
    };
    transient.rawStructuredContentFingerprint = getRequestFileModeContentFingerprint(transient);
    transient.request = { ...transient.request, url: 'https://example.com/structured-edit' };

    expect(() => transformRequestToSaveToFilesystem(transient)).toThrow('cannot be saved without losing');
  });

  it('fails closed when authored raw has no content baseline for a safe metadata patch', () => {
    const transient = {
      ...item,
      isTransient: true,
      hasFileModeDraft: true,
      _fileModeRawProvenance: 'preserved'
    };

    expect(() => transformRequestToSaveToFilesystem(transient)).toThrow('cannot be saved without losing');
  });

  it('fails closed when provenance is on the transient wrapper and its draft is lossy', () => {
    const transient = {
      ...item,
      isTransient: true,
      hasFileModeDraft: true
    };
    transient.rawStructuredContentFingerprint = getRequestFileModeContentFingerprint(transient);
    transient.draft = {
      ...item,
      isTransient: true,
      request: { ...item.request, url: 'https://example.com/structured-edit' }
    };

    expect(() => transformRequestToSaveToFilesystem(transient)).toThrow('cannot be saved without losing');
  });

  it.each([
    ['BRU', '', 'meta {\n  name: Request\n}\n', {}],
    ['YML', null, 'info:\n  name: Request\n', {
      encodeUrl: true,
      timeout: 0,
      followRedirects: true,
      maxRedirects: 5,
      forwardAuthorizationHeader: true
    }]
  ])('keeps same-format %s authoritative raw byte-exact across serializer defaults', (
    _label,
    contentType,
    raw,
    draftSettings
  ) => {
    const authored = {
      ...item,
      settings: {},
      request: {
        ...item.request,
        body: {
          mode: 'multipartForm',
          multipartForm: [{
            type: 'text',
            name: 'field',
            value: 'value',
            contentType,
            enabled: true
          }]
        }
      }
    };
    delete authored.description;
    const baseline = getRequestFileModeContentFingerprint(authored);
    const transient = {
      ...authored,
      isTransient: true,
      hasFileModeDraft: true,
      _fileModeRawProvenance: 'preserved',
      rawStructuredContentFingerprint: baseline,
      draft: {
        ...authored,
        description: '',
        isTransient: true,
        raw,
        settings: draftSettings,
        rawStructuredContentFingerprint: baseline,
        request: {
          ...authored.request,
          body: {
            ...authored.request.body,
            json: '',
            text: null,
            xml: '',
            formUrlEncoded: [],
            graphql: { query: '', variables: '' },
            file: [],
            multipartForm: [{
              ...authored.request.body.multipartForm[0],
              description: '',
              contentType: ''
            }]
          }
        }
      }
    };

    expect(() => transformRequestToSaveToFilesystem(transient)).not.toThrow();
    expect(transient.draft.raw).toBe(raw);
  });
});

describe('hasExampleChanges', () => {
  const example = {
    uid: 'example-uid',
    itemUid: 'request-uid',
    name: 'Example',
    request: {
      headers: [{ uid: 'header-original', name: 'x-test', value: '1', enabled: true }]
    },
    response: {
      headers: [{ uid: 'response-header-original', name: 'content-type', value: 'text/plain' }]
    }
  };

  it('detects edited example content after using the UID to locate both copies', () => {
    const item = {
      examples: [example],
      draft: {
        examples: [{
          ...example,
          request: { headers: [{ ...example.request.headers[0], value: '2' }] }
        }]
      }
    };

    expect(hasExampleChanges(item, example.uid)).toBe(true);
  });

  it('ignores runtime UID changes inside an otherwise unchanged example', () => {
    const item = {
      examples: [example],
      draft: {
        examples: [{
          ...example,
          itemUid: 'rehydrated-request',
          request: { headers: [{ ...example.request.headers[0], uid: 'header-rehydrated' }] },
          response: { headers: [{ ...example.response.headers[0], uid: 'response-header-rehydrated' }] }
        }]
      }
    };

    expect(hasExampleChanges(item, example.uid)).toBe(false);
  });
});

describe('findParentItemInCollection', () => {
  it('uses the source request current parent instead of a stale logical folder uid', () => {
    const duplicate = {
      uid: 'duplicate',
      type: 'http-request',
      logicalParentUid: 'old-folder',
      logicalSourceItemUid: 'source'
    };
    const collection = {
      items: [
        { uid: 'old-folder', type: 'folder', items: [] },
        {
          uid: 'new-folder',
          type: 'folder',
          items: [{ uid: 'source', type: 'http-request' }]
        },
        duplicate
      ]
    };

    expect(findParentItemInCollection(collection, duplicate.uid)?.uid).toBe('new-folder');
  });

  it('treats a source moved to the collection root as root-level', () => {
    const duplicate = {
      uid: 'duplicate',
      type: 'http-request',
      logicalParentUid: 'old-folder',
      logicalSourceItemUid: 'source'
    };
    const collection = {
      items: [
        { uid: 'old-folder', type: 'folder', items: [] },
        { uid: 'source', type: 'http-request' },
        duplicate
      ]
    };

    expect(findParentItemInCollection(collection, duplicate.uid)).toBeNull();
  });
});

describe('getCollectionItemCounts', () => {
  it('counts folders and requests recursively at every depth', () => {
    const items = [
      {
        type: 'folder',
        name: 'Zoo',
        items: [
          { type: 'http-request', name: 'Lion', request: {} },
          { type: 'graphql-request', name: 'Bear', request: {} }
        ]
      },
      {
        type: 'folder',
        name: 'Aviary',
        items: [
          {
            type: 'folder',
            name: 'Nest',
            items: [{ type: 'http-request', name: 'Egg', request: {} }]
          }
        ]
      },
      { type: 'http-request', name: 'RootReq', request: {} }
    ];

    // Folders: Zoo, Aviary, Nest -> 3. Requests: Lion, Bear, Egg, RootReq -> 4.
    expect(getCollectionItemCounts(items)).toEqual({ folderCount: 3, requestCount: 4 });
  });

  it('counts every request transport type', () => {
    const items = [
      { type: 'http-request', request: {} },
      { type: 'graphql-request', request: {} },
      { type: 'grpc-request', request: {} },
      { type: 'ws-request', request: {} }
    ];

    expect(getCollectionItemCounts(items)).toEqual({ folderCount: 0, requestCount: 4 });
  });

  it('returns zero counts for empty or missing items', () => {
    expect(getCollectionItemCounts([])).toEqual({ folderCount: 0, requestCount: 0 });
    expect(getCollectionItemCounts(undefined)).toEqual({ folderCount: 0, requestCount: 0 });
  });
});
