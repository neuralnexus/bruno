import { parseRequest, patchRequestMetadata, stringifyRequest } from './index';
import type { CollectionFormat } from './types';

const MARKER_LIKE_LITERAL = String.raw`@json-v1:"legacy\\literal"`;
const QUOTE_AND_BACKSLASH_RUNS = String.raw`"C:\temp\\two\\\\four\\\"quote"`;
const MULTILINE_DESCRIPTION = [
  String.raw`first "quote" C:\temp\\two`,
  'second: # hash',
  'literal \'\'\' delimiter text'
].join('\n');
const MULTILINE_WITH_TERMINAL_NEWLINE = 'first line\nsecond line\n';
const CRLF_DESCRIPTION = 'first\r\n"second" \\\\ #2\r\nthird';
const BRU_MULTILINE_DESCRIPTION = [
  String.raw`first "quote" C:\temp\\two`,
  'second: # hash'
].join('\n');

const makeRequest = (description?: string): any => ({
  uid: 'request-uid',
  type: 'http-request',
  name: 'Service status',
  ...(description === undefined ? {} : { description }),
  seq: 1,
  tags: ['status'],
  settings: {},
  app: null,
  examples: [],
  request: {
    method: 'GET',
    url: 'https://example.com/status',
    params: [],
    headers: [],
    auth: { mode: 'none' },
    body: { mode: 'none' },
    script: { req: '', res: '' },
    vars: { req: [], res: [] },
    assertions: [],
    tests: '',
    docs: ''
  }
});

const makeApp = (description?: string): any => ({
  uid: 'app-uid',
  type: 'app',
  name: 'Status dashboard',
  ...(description === undefined ? {} : { description }),
  seq: 2,
  tags: ['dashboard'],
  settings: {},
  app: { code: '<main>Status</main>' },
  request: null,
  examples: []
});

const stringifyToBytes = (item: any, format: CollectionFormat): Buffer => (
  Buffer.from(stringifyRequest(item, { format }), 'utf8')
);

const parseFromBytes = (bytes: Buffer, format: CollectionFormat): any => (
  parseRequest(bytes.toString('utf8'), { format })
);

const LEGACY_BRU_WITHOUT_DESCRIPTION = `meta {
  name: Legacy request
  type: http
  seq: 1
}

get {
  url: https://example.com/legacy
  body: none
  auth: none
}
`;

const LEGACY_BRU_REQUEST = `meta {
  name: Legacy request
  description: A legacy unquoted description.
  type: http
  seq: 1
}

get {
  url: https://example.com/legacy
  body: none
  auth: none
}
`;

const LEGACY_BRU_MARKER_LIKE_REQUEST = `meta {
  name: Marker-like literal
  description: ${MARKER_LIKE_LITERAL}
  type: http
  seq: 1
}

get {
  url: https://example.com/marker
  body: none
  auth: none
}
`;

const LEGACY_BRU_BACKSLASH_REQUEST = `meta {
  name: Quote and backslash runs
  description: ${QUOTE_AND_BACKSLASH_RUNS}
  type: http
  seq: 1
}

get {
  url: https://example.com/backslashes
  body: none
  auth: none
}
`;

const LEGACY_BRU_TRIPLE_QUOTE_REQUEST = `meta {
  name: Internal triple quotes
  description: before ''' after
  type: http
  seq: 1
}

get {
  url: https://example.com/triple-quotes
  body: none
  auth: none
}
`;

const LEGACY_BRU_MULTILINE_REQUEST = `meta {
  name: Multiline request
  description: '''
    first "quote" C:\\temp\\\\two
    second: # hash
  '''
  type: http
  seq: 1
}

get {
  url: https://example.com/multiline
  body: none
  auth: none
}
`;

const LEGACY_BRU_APP = `meta {
  name: Legacy app
  description: App description from an open meta pair.
  type: app
  seq: 2
}

app {
  code: '''
    <main>Legacy</main>
  '''
}
`;

const LEGACY_BRU_APP_WITHOUT_DESCRIPTION = `meta {
  name: Legacy app
  type: app
  seq: 2
}

app {
  code: '''
    <main>Legacy</main>
  '''
}
`;

const LEGACY_YML_REQUEST = `info:
  name: Legacy request
  type: http
  description:
    content: A structured request description.
    type: text/markdown

http:
  method: GET
  url: https://example.com/legacy
`;

const LEGACY_YML_APP = `info:
  name: Legacy app
  type: app
  seq: 2
  description:
    content: A structured app description.
    type: text/markdown
code: <main>Legacy</main>
`;

const LEGACY_YML_APP_WITHOUT_DESCRIPTION = `info:
  name: Legacy app
  type: app
  seq: 2
code: <main>Legacy</main>
`;

describe('established YML request descriptions', () => {
  it.each([
    [
      'quote and backslash runs',
      QUOTE_AND_BACKSLASH_RUNS,
      `  description: '${QUOTE_AND_BACKSLASH_RUNS}'`
    ],
    [
      'multiline quotes, backslashes, hashes, and triple quotes',
      MULTILINE_DESCRIPTION,
      [
        '  description: |-',
        String.raw`    first "quote" C:\temp\\two`,
        '    second: # hash',
        '    literal \'\'\' delimiter text'
      ].join('\n')
    ],
    [
      'a terminal newline',
      MULTILINE_WITH_TERMINAL_NEWLINE,
      [
        '  description: |',
        '    first line',
        '    second line'
      ].join('\n')
    ],
    [
      'CRLF plus quote and backslash runs',
      CRLF_DESCRIPTION,
      String.raw`  description: "first\r\n\"second\" \\\\ #2\r\nthird"`
    ]
  ])('round-trips %s through the written UTF-8 bytes', (_case, description, expectedBytes) => {
    const written = stringifyToBytes(makeRequest(description), 'yml');
    const source = written.toString('utf8');

    expect(source).toContain(expectedBytes);
    expect(source).not.toContain('@json-v1:');

    const parsed = parseFromBytes(written, 'yml');
    const rewritten = stringifyToBytes(parsed, 'yml');
    expect(parsed.description).toBe(description);
    expect(parseFromBytes(rewritten, 'yml').description).toBe(description);
  });

  it('keeps the established structured-description read shim and emits a plain string', () => {
    const parsed = parseFromBytes(Buffer.from(LEGACY_YML_REQUEST, 'utf8'), 'yml');
    const rewritten = stringifyToBytes(parsed, 'yml');

    expect(parsed.description).toBe('A structured request description.');
    expect(rewritten.toString('utf8')).toContain('  description: A structured request description.');
    expect(rewritten.toString('utf8')).not.toContain('content: A structured request description.');
    expect(parseFromBytes(rewritten, 'yml').description).toBe('A structured request description.');
  });
});

describe('BRU description compatibility boundary', () => {
  it.each([
    ['plain legacy text', LEGACY_BRU_REQUEST, 'A legacy unquoted description.'],
    ['marker-like legacy text', LEGACY_BRU_MARKER_LIKE_REQUEST, MARKER_LIKE_LITERAL],
    ['quote and backslash runs', LEGACY_BRU_BACKSLASH_REQUEST, QUOTE_AND_BACKSLASH_RUNS],
    ['internal triple quotes', LEGACY_BRU_TRIPLE_QUOTE_REQUEST, 'before \'\'\' after'],
    ['the existing multiline value syntax', LEGACY_BRU_MULTILINE_REQUEST, BRU_MULTILINE_DESCRIPTION]
  ])('reads %s literally without reinterpretation', (_case, source, description) => {
    expect(parseFromBytes(Buffer.from(source, 'utf8'), 'bru').description).toBe(description);
  });

  it.each([
    ['plain text', 'A simple description.'],
    ['marker-like text', MARKER_LIKE_LITERAL],
    ['quote and backslash runs', QUOTE_AND_BACKSLASH_RUNS],
    ['multiline text', MULTILINE_DESCRIPTION],
    ['CRLF text', CRLF_DESCRIPTION]
  ])('fails explicitly instead of writing unsupported %s', (_case, description) => {
    expect(() => stringifyToBytes(makeRequest(description), 'bru'))
      .toThrow('Request descriptions cannot be serialized to BRU because older Bruno versions discard meta.description');
  });

  it('allows the safe BRU-to-YML direction and rejects the lossy YML-to-BRU direction', () => {
    const parsedBru = parseFromBytes(Buffer.from(LEGACY_BRU_MULTILINE_REQUEST, 'utf8'), 'bru');
    const convertedYml = stringifyToBytes(parsedBru, 'yml');
    expect(parseFromBytes(convertedYml, 'yml').description).toBe(BRU_MULTILINE_DESCRIPTION);

    const parsedYml = parseFromBytes(stringifyToBytes(makeRequest(MULTILINE_DESCRIPTION), 'yml'), 'yml');
    expect(() => stringifyToBytes(parsedYml, 'bru'))
      .toThrow('Request descriptions cannot be serialized to BRU');
  });

  it('does not alter the canonical pre-change BRU bytes when description is absent', () => {
    const parsed = parseFromBytes(Buffer.from(LEGACY_BRU_WITHOUT_DESCRIPTION, 'utf8'), 'bru');
    expect(stringifyToBytes(parsed, 'bru')).toEqual(Buffer.from(LEGACY_BRU_WITHOUT_DESCRIPTION, 'utf8'));
  });
});

describe('App description compatibility boundary', () => {
  it.each([
    ['BRU', LEGACY_BRU_APP, 'bru' as const],
    ['YML', LEGACY_YML_APP, 'yml' as const]
  ] as [string, string, CollectionFormat][])(
    'retains a %s read shim for raw preservation and loss detection',
    (_case, source, format) => {
      const parsed = parseFromBytes(Buffer.from(source, 'utf8'), format);

      expect(parsed.description)
        .toBe(format === 'bru' ? 'App description from an open meta pair.' : 'A structured app description.');
      expect(() => stringifyToBytes(parsed, format)).toThrow('App descriptions cannot be serialized');
    }
  );

  it.each(['bru', 'yml'] as CollectionFormat[])(
    'fails explicitly instead of emitting an App description in %s',
    (format) => {
      expect(() => stringifyToBytes(makeApp(MULTILINE_DESCRIPTION), format))
        .toThrow(`App descriptions cannot be serialized to ${format === 'bru' ? 'BRU' : 'YML'} because older Bruno versions discard`);
    }
  );

  it.each([
    ['BRU', LEGACY_BRU_APP_WITHOUT_DESCRIPTION, 'bru' as const],
    ['YML', LEGACY_YML_APP_WITHOUT_DESCRIPTION, 'yml' as const]
  ] as [string, string, CollectionFormat][])(
    'does not alter canonical pre-change %s App bytes when description is absent',
    (_case, source, format) => {
      const parsed = parseFromBytes(Buffer.from(source, 'utf8'), format);
      expect(stringifyToBytes(parsed, format)).toEqual(Buffer.from(source, 'utf8'));
    }
  );

  it.each([
    [
      'bru' as const,
      `meta {
  name: Legacy app
  description: '''
    first "quote" C:\\temp\\\\two
    second: # hash
  '''
  type: app
  seq: 2
}

app {
  code: '''
    <main>Legacy</main>
  '''
}
`
    ],
    [
      'yml' as const,
      `info:
  name: "Legacy app"
  description: |-
    first "quote" C:\\temp\\\\two
    second: # hash
  type: app
  seq: 2
code: <main>Legacy</main>
`
    ]
  ] as [CollectionFormat, string][])(
    'keeps same-format %s raw byte-exact when metadata values are unchanged',
    (format, source) => {
      const patched = patchRequestMetadata(source, { name: 'Legacy app', seq: 2 }, { format });
      expect(Buffer.from(patched, 'utf8')).toEqual(Buffer.from(source, 'utf8'));
    }
  );

  it('patches only BRU metadata while preserving multiline description bytes', () => {
    const expected = LEGACY_BRU_MULTILINE_REQUEST
      .replace('name: Multiline request', 'name: Renamed request')
      .replace('seq: 1', 'seq: 9');
    const patched = patchRequestMetadata(
      LEGACY_BRU_MULTILINE_REQUEST,
      { name: 'Renamed request', seq: 9 },
      { format: 'bru' }
    );

    expect(Buffer.from(patched, 'utf8')).toEqual(Buffer.from(expected, 'utf8'));
    expect(parseFromBytes(Buffer.from(patched, 'utf8'), 'bru').description).toBe(BRU_MULTILINE_DESCRIPTION);
  });

  it('patches only YML metadata while preserving multiline description bytes', () => {
    const source = `info:
  name: "Legacy app"
  description: |-
    first "quote" C:\\temp\\\\two
    second: # hash
  type: app
  seq: 2
code: <main>Legacy</main>
`;
    const expected = source
      .replace('name: "Legacy app"', 'name: "Renamed app"')
      .replace('seq: 2', 'seq: 9');
    const patched = patchRequestMetadata(source, { name: 'Renamed app', seq: 9 }, { format: 'yml' });

    expect(Buffer.from(patched, 'utf8')).toEqual(Buffer.from(expected, 'utf8'));
    expect(parseFromBytes(Buffer.from(patched, 'utf8'), 'yml').description).toBe(BRU_MULTILINE_DESCRIPTION);
  });
});
