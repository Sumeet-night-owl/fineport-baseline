// Canonical JSON (RFC 8785, JSON Canonicalization Scheme), used for request_sha256.
// See FORMAT.md, "request_sha256".
//
// Why not JSON.stringify on a key-sorted copy: JavaScript objects always
// enumerate integer-like keys ("9", "10") first in numeric order, whatever
// order they were inserted in. RFC 8785 sorts them as strings ("10" < "9").
// logit_bias uses token ids as keys, so this matters for real requests.

import { createHash } from 'node:crypto';

const LONE_SURROGATE = /\p{Surrogate}/u;

function serializeString(s) {
  if (LONE_SURROGATE.test(s)) throw new TypeError('canonicalJson: string contains an unpaired surrogate');
  return JSON.stringify(s); // escapes " \ and U+0000–U+001F exactly as RFC 8785 requires
}

function serialize(value) {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new TypeError('canonicalJson: non-finite number');
      return JSON.stringify(value); // ECMAScript Number-to-String, as RFC 8785 requires; -0 becomes 0
    case 'string':
      return serializeString(value);
    case 'object': {
      if (Array.isArray(value)) return `[${value.map(serialize).join(',')}]`;
      // Default sort compares UTF-16 code units, which is the order RFC 8785 specifies.
      const keys = Object.keys(value).sort();
      return `{${keys.map((k) => `${serializeString(k)}:${serialize(value[k])}`).join(',')}}`;
    }
    default:
      throw new TypeError(`canonicalJson: unsupported type ${typeof value}`);
  }
}

/** RFC 8785 canonical JSON text for a parsed JSON value. */
export function canonicalJson(value) {
  return serialize(value);
}

/** Lowercase hex SHA-256 of the UTF-8 bytes of canonicalJson(value). */
export function canonicalSha256(value) {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}
