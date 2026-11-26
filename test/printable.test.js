import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { printable, UNSAFE_CHARS } from '../src/printable.js';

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

test('invisible lookalike characters are escaped, so two different ids never look the same', () => {
  const cases = ['\u00ad', '\u061c', '\u180e', '\u200b', '\u200c', '\u200d', '\u2028', '\u2029', '\u2060', '\u2064', '\ufeff'];
  for (const c of cases) {
    const hex = c.charCodeAt(0).toString(16).padStart(4, '0');
    assert.equal(printable(`ft:x${c}`), `ft:x\\u${hex}`, `U+${hex}`);
  }
  assert.notEqual(printable('ft:x'), printable('ft:x\u200b'));
});

test('no tracked source file contains a literal invisible or control character (write them as \\u escapes)', () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
  assert.ok(files.length > 10, 'git ls-files found the repo');
  const found = [];
  for (const f of files) {
    readFileSync(join(root, f), 'utf8').split('\n').forEach((line, i) => {
      // Tabs and CR (CRLF files) are ordinary whitespace in source.
      if (UNSAFE_CHARS.test(line.replace(/[\t\r]/g, ''))) found.push(`${f}:${i + 1}`);
    });
  }
  assert.deepEqual(found, []);
});

test('maxLength cuts before escaping and adds an ellipsis', () => {
  assert.equal(printable('abcdef', 3), 'abc…');
  assert.equal(printable('abc', 3), 'abc');
  assert.equal(printable('\u001babcdef', 2), '\\u001ba…');
});
