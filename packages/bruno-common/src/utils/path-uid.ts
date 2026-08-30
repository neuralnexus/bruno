import { sha256 } from './sha256';

const UID_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const UID_PAYLOAD_LENGTH = 20;
const UID_PATTERN = /^C[0-9A-Za-z]{20}$/;

const normalizeSegments = (segments: string[], protectedSegments: number, absolute: boolean): string[] => {
  const normalized: string[] = [];

  for (const segment of segments) {
    if (!segment || segment === '.') continue;

    if (segment === '..') {
      if (normalized.length > protectedSegments && normalized.at(-1) !== '..') {
        normalized.pop();
      } else if (!absolute) {
        normalized.push(segment);
      }
      continue;
    }

    normalized.push(segment);
  }

  return normalized;
};

/**
 * Produces one host-independent logical representation for path-derived UIDs.
 * Windows drive and UNC paths are case-insensitive; POSIX paths remain case-sensitive.
 */
export const normalizePathForUid = (pathname: string): string => {
  if (typeof pathname !== 'string' || pathname.length === 0) {
    throw new TypeError('Path must be a non-empty string');
  }

  const windowsSeparatorAlias = pathname.replace(/\\/g, '/');
  const isWindowsPath = /^(?:\/\/\?\/(?:unc\/|[a-z]:\/)|[a-z]:(?:\/|$)|\/\/[^/]+\/[^/]+(?:\/|$))/i
    .test(windowsSeparatorAlias);
  let value = isWindowsPath ? windowsSeparatorAlias : pathname;
  let hasWindowsDevicePrefix = false;

  if (/^\/\/\?\/unc\//i.test(value)) {
    value = `//${value.slice(8)}`;
    hasWindowsDevicePrefix = true;
  } else if (/^\/\/\?\/[a-z]:\//i.test(value)) {
    value = value.slice(4);
    hasWindowsDevicePrefix = true;
  }

  if (value.startsWith('//') && !value.startsWith('///')) {
    value = `//${value.slice(2).replace(/\/+/g, '/')}`;
  } else {
    value = value.replace(/\/+/g, '/');
  }

  const isUnc = /^\/\/[^/]+\/[^/]+(?:\/|$)/.test(value);
  const driveMatch = /^([a-z]):(\/|$)/i.exec(value);

  if (isUnc) {
    const segments = normalizeSegments(value.slice(2).split('/'), 2, true);
    return `//${segments.join('/')}`.toLowerCase();
  }

  if (driveMatch) {
    const absolute = driveMatch[2] === '/';
    const segments = normalizeSegments(value.slice(2).replace(/^\/+/, '').split('/'), 0, absolute);
    const suffix = segments.join('/');
    return `${driveMatch[1]}:${absolute ? '/' : ''}${suffix}`.toLowerCase();
  }

  const absolute = value.startsWith('/');
  const segments = normalizeSegments(value.replace(/^\/+/, '').split('/'), 0, absolute);
  const suffix = segments.join('/');
  const normalized = absolute ? `/${suffix}` : (suffix || '.');

  return hasWindowsDevicePrefix ? normalized.toLowerCase() : normalized;
};

const encodeDigest = (digest: Uint8Array): string => {
  const digits = [0];

  for (const byte of digest) {
    let carry = byte;

    for (let index = 0; index < digits.length; index++) {
      const value = digits[index] * 256 + carry;
      digits[index] = value % UID_ALPHABET.length;
      carry = Math.floor(value / UID_ALPHABET.length);
    }

    while (carry > 0) {
      digits.push(carry % UID_ALPHABET.length);
      carry = Math.floor(carry / UID_ALPHABET.length);
    }
  }

  return digits
    .reverse()
    .map((digit) => UID_ALPHABET[digit])
    .join('')
    .padStart(UID_PAYLOAD_LENGTH, UID_ALPHABET[0])
    .slice(-UID_PAYLOAD_LENGTH);
};

export const generatePathUid = (pathname: string): string => {
  return `C${encodeDigest(sha256(normalizePathForUid(pathname)))}`;
};

export const generateCollectionUid = (pathname: string): string => generatePathUid(pathname);

export const isPathUid = (uid: unknown): uid is string => typeof uid === 'string' && UID_PATTERN.test(uid);
