const {
  flattenDataForDotNotation,
  generateCollectionUid,
  generateUidBasedOnHash,
  parseDataFromRequest
} = require('../../src/utils/common');
const { generatePathUid } = require('@usebruno/common').utils;
const FormData = require('form-data');

describe('utils: path UIDs', () => {
  test.each([
    ['/Users/example/workspace/environments/dev.bru', 'r1gqsy000000000000000'],
    ['/Users/example/workspace', 'apl77e000000000000000'],
    ['/Users/example/openapi.yaml', '17x4tmo00000000000000'],
    ['/Users/example/collection/request.bru', 'q0ecsw000000000000000']
  ])('preserves the legacy generic UID for %s', (pathname, expected) => {
    expect(generateUidBasedOnHash(pathname)).toBe(expected);
  });

  test('uses the shared collision-resistant scheme only for collections', () => {
    const first = '/collections/Aa';
    const second = '/collections/BB';
    const fixture = '/Users/example/collections/demo';

    expect(generateUidBasedOnHash(first)).toBe(generateUidBasedOnHash(second));
    expect(generateCollectionUid(first)).not.toBe(generateCollectionUid(second));
    expect(generateCollectionUid(fixture)).toBe('C0ttOVb88D71KHVyz2RxX');
    expect(generateCollectionUid(fixture)).toBe(generatePathUid(fixture));
  });
});

describe('utils: flattenDataForDotNotation', () => {
  test('Flatten a simple object with dot notation', () => {
    const input = {
      person: {
        name: 'John',
        age: 30
      }
    };

    const expectedOutput = {
      'person.name': 'John',
      'person.age': 30
    };

    expect(flattenDataForDotNotation(input)).toEqual(expectedOutput);
  });

  test('Flatten an object with nested arrays', () => {
    const input = {
      users: [
        { name: 'Alice', age: 25 },
        { name: 'Bob', age: 28 }
      ]
    };

    const expectedOutput = {
      'users[0].name': 'Alice',
      'users[0].age': 25,
      'users[1].name': 'Bob',
      'users[1].age': 28
    };

    expect(flattenDataForDotNotation(input)).toEqual(expectedOutput);
  });

  test('Flatten an empty object', () => {
    const input = {};

    const expectedOutput = {};

    expect(flattenDataForDotNotation(input)).toEqual(expectedOutput);
  });

  test('Flatten an object with nested objects', () => {
    const input = {
      person: {
        name: 'Alice',
        address: {
          city: 'New York',
          zipcode: '10001'
        }
      }
    };

    const expectedOutput = {
      'person.name': 'Alice',
      'person.address.city': 'New York',
      'person.address.zipcode': '10001'
    };

    expect(flattenDataForDotNotation(input)).toEqual(expectedOutput);
  });

  test('Flatten an object with arrays of objects', () => {
    const input = {
      teams: [
        { name: 'Team A', members: ['Alice', 'Bob'] },
        { name: 'Team B', members: ['Charlie', 'David'] }
      ]
    };

    const expectedOutput = {
      'teams[0].name': 'Team A',
      'teams[0].members[0]': 'Alice',
      'teams[0].members[1]': 'Bob',
      'teams[1].name': 'Team B',
      'teams[1].members[0]': 'Charlie',
      'teams[1].members[1]': 'David'
    };

    expect(flattenDataForDotNotation(input)).toEqual(expectedOutput);
  });
});

describe('utils: parseDataFromRequest', () => {
  test('should format multipart FormData', () => {
    const formData = new FormData();
    formData._boundary = 'boundary123';
    const request = {
      data: formData,
      _originalMultipartData: [
        { name: 'description', type: 'text', value: 'dfv' },
        { name: 'file', type: 'file', value: ['Dumy.xml'] }
      ],
      headers: {}
    };

    const result = parseDataFromRequest(request);
    expect(result.data).toContain('name: description');
    expect(result.data).toContain('value: dfv');
    expect(result.data).toContain('value: [File: Dumy.xml]');
  });
});
