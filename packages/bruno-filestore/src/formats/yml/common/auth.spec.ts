import { parseFolder, stringifyFolder, stringifyRequest } from '../../../index';
import { toOpenCollectionAuth } from './auth';

const makeFolder = (auth?: Record<string, unknown>): any => ({
  meta: { name: 'authless-folder' },
  request: {
    headers: [],
    ...(auth === undefined ? {} : { auth }),
    script: { req: null, res: null },
    vars: { req: [], res: [] },
    tests: null
  },
  docs: null
});

const makeRequest = (auth?: Record<string, unknown>): any => ({
  type: 'http-request',
  name: 'authless-request',
  seq: 1,
  request: {
    method: 'GET',
    url: 'https://example.com',
    headers: [],
    params: [],
    body: { mode: 'none' },
    ...(auth === undefined ? {} : { auth }),
    script: { req: null, res: null },
    vars: { req: [], res: [] },
    assertions: [],
    tests: null,
    docs: null
  },
  settings: {},
  examples: []
});

const FOLDER_BRU_WITHOUT_AUTH = `meta {
  name: authless-folder
}
`;

describe('YML auth serialization', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    ['no', {}],
    ['an undefined', { mode: undefined }]
  ])('treats an auth object with %s mode as absent', (_description, auth) => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    expect(toOpenCollectionAuth(auth as any)).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not change folder output for missing or undefined auth modes', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const outputWithoutAuth = stringifyFolder(makeFolder(), { format: 'yml' });

    expect(stringifyFolder(makeFolder({}), { format: 'yml' })).toBe(outputWithoutAuth);
    expect(stringifyFolder(makeFolder({ mode: undefined }), { format: 'yml' })).toBe(outputWithoutAuth);
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not change request output for missing or undefined auth modes', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const outputWithoutAuth = stringifyRequest(makeRequest(), { format: 'yml' });

    expect(stringifyRequest(makeRequest({}), { format: 'yml' })).toBe(outputWithoutAuth);
    expect(stringifyRequest(makeRequest({ mode: undefined }), { format: 'yml' })).toBe(outputWithoutAuth);
    expect(warn).not.toHaveBeenCalled();
  });

  it('migrates an authless BRU folder to the same YML without warning', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const parsedFolder = parseFolder(FOLDER_BRU_WITHOUT_AUTH, { format: 'bru' });
    const folderWithoutAuth = {
      ...parsedFolder,
      request: { ...parsedFolder.request, auth: undefined }
    };

    expect(parsedFolder.request?.auth).toEqual({});
    expect(stringifyFolder(parsedFolder, { format: 'yml' }))
      .toBe(stringifyFolder(folderWithoutAuth, { format: 'yml' }));
    expect(warn).not.toHaveBeenCalled();
  });

  it('continues to warn for unsupported non-empty auth modes', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    expect(toOpenCollectionAuth({ mode: 'unsupported' } as any)).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('toOpenCollectionAuth failed: Unsupported auth mode "unsupported".');
  });
});
