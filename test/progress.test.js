import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createProgress } from '../src/progress.js';

const CLEAR = `\r${String.fromCharCode(27)}[2K`;
const DOT = ","; // plain ASCII, like the summary (FIN-18)

function fakeStream(isTTY) {
  const out = [];
  return { out, isTTY, write: (s) => { out.push(s); } };
}

test('terminal: one line rewritten in place, at most once per second, then a final line', () => {
  const stream = fakeStream(true);
  let clock = 0;
  const p = createProgress({ total: 100, stream, now: () => clock });
  p.update({ done: 1, ok: 1, failed: 0, retrying: 0 });
  clock = 500;
  p.update({ done: 2, ok: 2, failed: 0, retrying: 1 });
  clock = 1000;
  p.update({ done: 42, ok: 40, failed: 2, retrying: 1 });
  p.done();
  assert.deepEqual(stream.out, [
    `${CLEAR}[   1/100 ] ok 1${DOT} failed 0${DOT} retrying 0`,
    `${CLEAR}[  42/100 ] ok 40${DOT} failed 2${DOT} retrying 1`,
    `${CLEAR}[  42/100 ] ok 40${DOT} failed 2${DOT} retrying 1\n`,
  ]);
});

test('not a terminal: a plain line every 25 items and at the end', () => {
  const stream = fakeStream(false);
  const p = createProgress({ total: 60, stream });
  for (let done = 1; done <= 60; done++) p.update({ done, ok: done, failed: 0, retrying: 0 });
  p.done();
  assert.deepEqual(stream.out, [
    `[ 25/60 ] ok 25${DOT} failed 0${DOT} retrying 0\n`,
    `[ 50/60 ] ok 50${DOT} failed 0${DOT} retrying 0\n`,
    `[ 60/60 ] ok 60${DOT} failed 0${DOT} retrying 0\n`,
  ]);
});

test('not a terminal: no duplicate final line when the total is a multiple of 25, and jumps are handled', () => {
  const stream = fakeStream(false);
  const p = createProgress({ total: 50, stream });
  p.update({ done: 30, ok: 30, failed: 0, retrying: 0 });
  p.update({ done: 50, ok: 49, failed: 1, retrying: 0 });
  p.done();
  p.done();
  assert.deepEqual(stream.out, [
    `[ 30/50 ] ok 30${DOT} failed 0${DOT} retrying 0\n`,
    `[ 50/50 ] ok 49${DOT} failed 1${DOT} retrying 0\n`,
  ]);
});

test('a run with nothing done still prints one line at the end; updates after done() are ignored', () => {
  const stream = fakeStream(false);
  const p = createProgress({ total: 3, stream });
  p.done();
  p.update({ done: 3, ok: 3, failed: 0, retrying: 0 });
  assert.deepEqual(stream.out, [`[ 0/3 ] ok 0${DOT} failed 0${DOT} retrying 0\n`]);
});

test('progress lines contain counts only', () => {
  const stream = fakeStream(false);
  const p = createProgress({ total: 30, stream, every: 1 });
  for (let done = 1; done <= 30; done++) p.update({ done, ok: done - 1, failed: 1, retrying: 2 });
  p.done();
  const allowed = new RegExp(`^\\[ +\\d+/30 \\] ok \\d+${DOT} failed \\d+${DOT} retrying \\d+\\n$`);
  for (const line of stream.out) assert.match(line, allowed);
});
