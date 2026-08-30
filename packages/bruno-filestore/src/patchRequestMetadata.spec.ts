import { parseRequest, patchRequestMetadata } from './index';

describe('patchRequestMetadata', () => {
  test('patches only YAML name and sequence scalar tokens', () => {
    const content = [
      'info:',
      `  name: 'Original name' # keep this comment`,
      '  type: http',
      '  seq: 7',
      '  x-extension: keep-me',
      '',
      'http:',
      '  method: GET',
      '  url: https://example.com',
      '',
      ''
    ].join('\n');

    const patched = patchRequestMetadata(content, { name: 'Saved: copy', seq: 12 }, { format: 'yml' });
    expect(patched).toBe([
      'info:',
      '  name: "Saved: copy" # keep this comment',
      '  type: http',
      '  seq: 12',
      '  x-extension: keep-me',
      '',
      'http:',
      '  method: GET',
      '  url: https://example.com',
      '',
      ''
    ].join('\n'));
    expect(parseRequest(patched, { format: 'yml' })).toMatchObject({ name: 'Saved: copy', seq: 12 });
  });

  test('preserves flow-style YAML and CRLF line endings', () => {
    const content = '\uFEFFinfo: { name: old, type: http, seq: 1 }\r\nhttp: { method: GET, url: "" }\r\n';

    expect(patchRequestMetadata(content, { name: 'new name', seq: 2 }, { format: 'yml' })).toBe(
      '\uFEFFinfo: { name: "new name", type: http, seq: 2 }\r\nhttp: { method: GET, url: "" }\r\n'
    );
  });

  test('replaces block scalar metadata without consuming its line ending', () => {
    const content = 'info:\n  name: |-\n    old name\n  type: http\n  seq: 1\nhttp: {}\n';

    expect(patchRequestMetadata(content, { name: 'new name', seq: 2 }, { format: 'yml' })).toBe(
      'info:\n  name: "new name"\n  type: http\n  seq: 2\nhttp: {}\n'
    );
  });

  test('preserves a block scalar header comment when replacing metadata', () => {
    const content = 'info:\n  name: |- # keep this comment\n    old name\n  type: http\n  seq: 1\nhttp: {}\n';

    expect(patchRequestMetadata(content, { name: 'new name', seq: 2 }, { format: 'yml' })).toBe(
      'info:\n  name: "new name" # keep this comment\n  type: http\n  seq: 2\nhttp: {}\n'
    );
  });

  test('adds a missing YAML sequence without reformatting either map style', () => {
    const block = 'info:\n  name: old\n  type: http\n# keep\nhttp: {}\n';
    const flow = 'info: { name: old, type: http }\nhttp: {}\n';

    const patchedBlock = patchRequestMetadata(block, { name: 'new', seq: 4 }, { format: 'yml' });
    const patchedFlow = patchRequestMetadata(flow, { name: 'new, value', seq: 5 }, { format: 'yml' });
    expect(patchedBlock).toBe('info:\n  name: "new"\n  type: http\n  seq: 4\n# keep\nhttp: {}\n');
    expect(patchedFlow).toBe('info: { name: "new, value", type: http , seq: 5 }\nhttp: {}\n');
    expect(parseRequest(patchedBlock, { format: 'yml' })).toMatchObject({ name: 'new', seq: 4 });
    expect(parseRequest(patchedFlow, { format: 'yml' })).toMatchObject({ name: 'new, value', seq: 5 });
  });

  test('adds a missing sequence after an existing trailing flow-map comma', () => {
    const content = 'info: { name: old, type: http, }\nhttp: {}\n';
    const patched = patchRequestMetadata(content, { name: 'new', seq: 3 }, { format: 'yml' });

    expect(patched).toBe('info: { name: "new", type: http,  seq: 3 }\nhttp: {}\n');
    expect(parseRequest(patched, { format: 'yml' })).toMatchObject({ name: 'new', seq: 3 });
  });

  test('adds a missing sequence before an unindented multiline flow-map close', () => {
    const content = 'info: {\n  name: old,\n  type: http # keep\n}\nhttp: {}\n';
    const patched = patchRequestMetadata(content, { name: 'new', seq: 3 }, { format: 'yml' });

    expect(patched).toBe('info: {\n  name: "new",\n  type: http, # keep\n  seq: 3\n}\nhttp: {}\n');
    expect(parseRequest(patched, { format: 'yml' })).toMatchObject({ name: 'new', seq: 3 });
  });

  test('adds a missing sequence after a commented implicit-null flow-map value', () => {
    const content = 'info: {\n  name: old,\n  type: http,\n  x-extension: # keep\n}\nhttp: {}\n';
    const patched = patchRequestMetadata(content, { name: 'new', seq: 3 }, { format: 'yml' });

    expect(patched).toBe('info: {\n  name: "new",\n  type: http,\n  x-extension: , # keep\n  seq: 3\n}\nhttp: {}\n');
    expect(parseRequest(patched, { format: 'yml' })).toMatchObject({ name: 'new', seq: 3 });
  });

  test('adds a missing sequence after an explicit-key implicit-null flow-map pair', () => {
    const content = 'info: {\n  name: old,\n  type: http,\n  ? x-extension\n}\nhttp: {}\n';
    const patched = patchRequestMetadata(content, { name: 'new', seq: 3 }, { format: 'yml' });

    expect(patched).toBe('info: {\n  name: "new",\n  type: http,\n  ? x-extension,\n  seq: 3\n}\nhttp: {}\n');
    expect(parseRequest(patched, { format: 'yml' })).toMatchObject({ name: 'new', seq: 3 });
  });

  test('preserves the final line ending when appending a block-map sequence at EOF', () => {
    const content = 'info:\n  name: old\n  type: http\n';

    expect(patchRequestMetadata(content, { name: 'new', seq: 3 }, { format: 'yml' })).toBe(
      'info:\n  name: "new"\n  type: http\n  seq: 3\n'
    );
  });

  test('patches zero-width implicit-null metadata scalars with block-map spacing', () => {
    const content = 'info:\n  name:\n  type: http\n  seq:\nhttp: {}\n';
    const patched = patchRequestMetadata(content, { name: 'new', seq: 3 }, { format: 'yml' });

    expect(patched).toBe('info:\n  name: "new"\n  type: http\n  seq: 3\nhttp: {}\n');
    expect(parseRequest(patched, { format: 'yml' })).toMatchObject({ name: 'new', seq: 3 });
  });

  test('rejects anchored metadata that would change aliased request fields', () => {
    const content = 'info:\n  name: &request-name old\n  type: http\n  seq: 1\nhttp:\n  url: *request-name\n';

    expect(() => patchRequestMetadata(content, { name: 'new', seq: 2 }, { format: 'yml' }))
      .toThrow('Anchored request metadata');
  });

  test('rejects tagged metadata whose tag would survive scalar replacement', () => {
    const content = 'info:\n  name: !!binary b2xk\n  type: http\n  seq: 1\nhttp: {}\n';

    expect(() => patchRequestMetadata(content, { name: 'new', seq: 2 }, { format: 'yml' }))
      .toThrow('Tagged request metadata');
  });

  test('preserves compatible explicit scalar tags', () => {
    const content = 'info:\n  name: !!str old\n  type: http\n  seq: !!int 1\nhttp: {}\n';

    const patched = patchRequestMetadata(content, { name: 'new', seq: 2 }, { format: 'yml' });

    expect(patched).toBe('info:\n  name: !!str "new"\n  type: http\n  seq: !!int 2\nhttp: {}\n');
    expect(parseRequest(patched, { format: 'yml' })).toMatchObject({ name: 'new', seq: 2 });
  });

  test('adds spacing after compatible tags on implicit-null scalars', () => {
    const content = 'info:\n  name: !!str\n  type: http\n  seq: !!int\nhttp: {}\n';

    const patched = patchRequestMetadata(content, { name: 'new', seq: 2 }, { format: 'yml' });

    expect(patched).toBe('info:\n  name: !!str "new"\n  type: http\n  seq: !!int 2\nhttp: {}\n');
    expect(parseRequest(patched, { format: 'yml' })).toMatchObject({ name: 'new', seq: 2 });
  });

  test('preserves spacing before inline comments on tagged implicit-null scalars', () => {
    const content = 'info:\n  name: !!str # keep name\n  type: http\n  seq: !!int # keep seq\nhttp: {}\n';

    const patched = patchRequestMetadata(content, { name: 'new', seq: 2 }, { format: 'yml' });

    expect(patched).toBe('info:\n  name: !!str "new" # keep name\n  type: http\n  seq: !!int 2 # keep seq\nhttp: {}\n');
    expect(parseRequest(patched, { format: 'yml' })).toMatchObject({ name: 'new', seq: 2 });
  });

  test('adds a missing sequence after an explicit collection key in a flow map', () => {
    const content = 'info: {\n  name: old,\n  type: http,\n  ? [x-extension, variant]\n}\nhttp: {}\n';
    const patched = patchRequestMetadata(content, { name: 'new', seq: 3 }, { format: 'yml' });

    expect(patched).toBe('info: {\n  name: "new",\n  type: http,\n  ? [x-extension, variant],\n  seq: 3\n}\nhttp: {}\n');
    expect(parseRequest(patched, { format: 'yml' })).toMatchObject({ name: 'new', seq: 3 });
  });

  test('patches only BRU meta values', () => {
    const content = [
      'meta {',
      '\tname: Original name  ',
      '  type: http',
      '  seq: 3',
      '}',
      '',
      'get {',
      '  url: https://example.com',
      '  body: none',
      '  auth: none',
      '}',
      '',
      'headers {',
      '  preserve: exactly',
      '}',
      '',
      ''
    ].join('\r\n');

    const patched = patchRequestMetadata(content, { name: 'Saved copy', seq: 9 }, { format: 'bru' });
    expect(patched).toBe([
      'meta {',
      '\tname: Saved copy',
      '  type: http',
      '  seq: 9',
      '}',
      '',
      'get {',
      '  url: https://example.com',
      '  body: none',
      '  auth: none',
      '}',
      '',
      'headers {',
      '  preserve: exactly',
      '}',
      '',
      ''
    ].join('\r\n'));
    expect(parseRequest(patched, { format: 'bru' })).toMatchObject({ name: 'Saved copy', seq: 9 });
  });

  test('patches multiline BRU metadata and inserts an omitted sequence', () => {
    const content = [
      '  meta {',
      `    name: '''`,
      '      old name',
      `    '''`,
      '    type: http',
      '}',
      '',
      'get {',
      '  url:',
      '  body: none',
      '  auth: none',
      '}',
      ''
    ].join('\n');

    const patched = patchRequestMetadata(content, { name: 'new name', seq: 6 }, { format: 'bru' });
    expect(patched).toContain('    name: new name\n');
    expect(patched).toContain('    seq: 6\n}');
    expect(parseRequest(patched, { format: 'bru' })).toMatchObject({ name: 'new name', seq: 6 });
  });

  test('patches the parsed top-level BRU meta block instead of meta text inside a script', () => {
    const content = [
      'script:pre-request {',
      '  const example = `meta {',
      '    name: script text',
      '    seq: 99',
      '  }`;',
      '}',
      '',
      'meta {',
      '  name: real request',
      '  type: http',
      '  seq: 1',
      '}',
      '',
      'get {',
      '  url:',
      '  body: none',
      '  auth: none',
      '}',
      ''
    ].join('\n');

    const patched = patchRequestMetadata(content, { name: 'saved request', seq: 2 }, { format: 'bru' });
    expect(patched).toContain('name: script text\n    seq: 99');
    expect(patched).toContain('name: saved request\n  type: http\n  seq: 2');
    expect(parseRequest(patched, { format: 'bru' })).toMatchObject({ name: 'saved request', seq: 2 });
  });

  test('patches the effective values across repeated BRU meta blocks', () => {
    const content = [
      'meta {',
      '  name: first name',
      '  type: http',
      '  seq: 1',
      '}',
      '',
      'meta {',
      '  name: effective name',
      '}',
      '',
      'get {',
      '  url:',
      '  body: none',
      '  auth: none',
      '}',
      ''
    ].join('\n');

    const patched = patchRequestMetadata(content, { name: 'saved name', seq: 8 }, { format: 'bru' });
    expect(patched).toContain('name: first name\n  type: http\n  seq: 1');
    expect(patched).toContain('name: saved name\n  seq: 8\n}');
    expect(parseRequest(patched, { format: 'bru' })).toMatchObject({ name: 'saved name', seq: 8 });
  });

  test('rejects content without patchable metadata', () => {
    expect(() => patchRequestMetadata('info:\n  type: http\n', { name: 'name', seq: 1 }, { format: 'yml' }))
      .toThrow('scalar info.name');
    expect(() => patchRequestMetadata('get {\n}\n', { name: 'name', seq: 1 }, { format: 'bru' }))
      .toThrow('meta block');
    expect(() => patchRequestMetadata(
      'meta {\n  name: old\n  type: http\n  seq: 1\n}\n',
      { name: `'''unsafe'''`, seq: 1 },
      { format: 'bru' }
    )).toThrow('cannot be represented safely');
  });
});
