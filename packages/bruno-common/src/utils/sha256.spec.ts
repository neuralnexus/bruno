import { describe, expect, it } from '@jest/globals';
import { sha256 } from './sha256';

const toHex = (value: Uint8Array): string => Array.from(
  value,
  (byte) => byte.toString(16).padStart(2, '0')
).join('');

describe('sha256', () => {
  it.each([
    ['', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
    ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
    [
      'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1'
    ],
    ['a'.repeat(1_000_000), 'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0']
  ])('matches the NIST vector for an input of length $0', (input, expected) => {
    expect(toHex(sha256(input))).toBe(expected);
  });

  it.each([
    ['\u00e9', '4a99557e4033c3539de2eb65472017cad5f9557f7a0625a09f1c3f6e2ba69c4c'],
    ['\u6f22\u5b57', 'c6d297713595d2f5127b438aa2ec2cb3049bb096cff7fe128f620a609c32a00f'],
    ['\ud83d\ude00', 'f0443a342c5ef54783a111b51ba56c938e474c32324d90c3a60c9c8e3a37e2d9'],
    ['\ud800', '83d544ccc223c057d2bf80d3f2a32982c32c3c0db8e2674820da5064783fb097'],
    ['\udc00', '83d544ccc223c057d2bf80d3f2a32982c32c3c0db8e2674820da5064783fb097'],
    ['\ud800A', '1b6d8a78363cf390895eba876b9fefb99d73506bb40fe31c4efeb2b58f7fe1fc'],
    ['\ud800\ud800', '52793f8dc1d85e409f8c88be99d8b31d58f676246340150f406289e04a11151e'],
    ['\udc00\ud800', '52793f8dc1d85e409f8c88be99d8b31d58f676246340150f406289e04a11151e'],
    ['\ud83d\ude00\ud800', '43c07ec4819e4eb64f724ac552e7587fe21ce3110ed29797be89a927753b6578']
  ])('uses standard UTF-8 replacement semantics for %p', (input, expected) => {
    expect(toHex(sha256(input))).toBe(expected);
  });
});
