import { test } from 'node:test';
import assert from 'node:assert/strict';
import { printable } from '../src/printable.js';

test('plain text, including non-ASCII, is unchanged', () => {
  assert.equal(printable('ft:gpt-4o-mini:acme::abc'), 'ft:gpt-4o-mini:acme::abc');
  assert.equal(printable('modèle-日本-🙂'), 'modèle-日本-🙂');
});

test('control characters and bidi overrides become visible \\u escapes', () => {
  assert.equal(printable('a\u001b[2Jb'), 'a\\u001b[2Jb', 'ESC (clear screen)');
  assert.equal(printable('\r\n\t\u0000\u007f\u009b'), '\\u000d\\u000a\\u0009\\u0000\\u007f\\u009b', 'C0, DEL, C1');
  assert.equal(printable('x\u202Ey\u2066z\u200F'), 'x\\u202ey\\u2066z\\u200f', 'bidi');
  assert.doesNotMatch(printable('\u001b]8;;http://x\u0007link\u001b]8;;\u0007'), /[\u0000-\u001f]/, 'OSC 8 hyperlink');
});

test('maxLength cuts before escaping and adds an ellipsis', () => {
  assert.equal(printable('abcdef', 3), 'abc…');
  assert.equal(printable('abc', 3), 'abc');
  assert.equal(printable('\u001babcdef', 2), '\\u001ba…');
});
