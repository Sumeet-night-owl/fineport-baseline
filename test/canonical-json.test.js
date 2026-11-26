import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalJson, canonicalSha256 } from '../src/canonical-json.js';

test('sorts keys recursively and keeps array order', () => {
  const v = { b: 1, a: { d: [3, 1, 2], c: null } };
  assert.equal(canonicalJson(v), '{"a":{"c":null,"d":[3,1,2]},"b":1}');
});

test('integer-like keys sort as strings, unlike JSON.stringify', () => {
  const v = JSON.parse('{"logit_bias":{"9":5,"10":-100}}');
  assert.equal(JSON.stringify(v), '{"logit_bias":{"9":5,"10":-100}}'); // what JS would do
  assert.equal(canonicalJson(v), '{"logit_bias":{"10":-100,"9":5}}');
});

test('keys sort by UTF-16 code units, not code points', () => {
  // U+FF61 (one unit, 0xFF61) vs U+1F600 (surrogates 0xD83D 0xDE00): UTF-16 order puts the emoji first.
  assert.equal(canonicalJson({ '｡': 1, '\u{1F600}': 2 }), '{"\u{1F600}":2,"｡":1}');
});

test('numbers use ECMAScript formatting', () => {
  assert.equal(canonicalJson(JSON.parse('[1.0, -0, 0.1, 1e21, 1e-7, 100]')), '[1,0,0.1,1e+21,1e-7,100]');
});

test('strings escape only quote, backslash and control characters; non-ASCII stays raw', () => {
  assert.equal(canonicalJson('é ☕ 😀 "q" \\ \n \u0001 \u007f \u2028'), '"é ☕ 😀 \\"q\\" \\\\ \\n \\u0001 \u007f \u2028"');
});

test('no whitespace anywhere', () => {
  assert.equal(canonicalJson({ a: [1, { b: 'x y' }], c: true }), '{"a":[1,{"b":"x y"}],"c":true}');
});

test('rejects values RFC 8785 cannot represent', () => {
  assert.throws(() => canonicalJson(Number.NaN), /non-finite/);
  assert.throws(() => canonicalJson({ a: Infinity }), /non-finite/);
  assert.throws(() => canonicalJson('\uD800'), /unpaired surrogate/);
  assert.throws(() => canonicalJson({ a: undefined }), /unsupported type/);
});

test('canonicalSha256 is lowercase hex SHA-256 of the canonical UTF-8 bytes', () => {
  assert.equal(canonicalSha256({}), '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a');
});
