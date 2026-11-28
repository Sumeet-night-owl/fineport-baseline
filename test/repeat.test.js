// The repeat sample (FIN-26, BASE-0007).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pickSample, newSeed, repeatId } from '../src/repeat.js';
import { validate } from './helpers/validate.js';
import { MOCK_MODEL } from './mock-openai.js';
import { tempRoot, runCli, mockFor, writePrompts, promptLines, answers, chatCount } from './helpers/cli.js';

const repeatSchema = JSON.parse(readFileSync(new URL('../schema/repeat.v1.schema.json', import.meta.url), 'utf8'));
const manifestSchema = JSON.parse(readFileSync(new URL('../schema/manifest.v1.schema.json', import.meta.url), 'utf8'));
const STRICT = { strict: true };
const { fresh } = tempRoot('fineport-repeat-');
const args = (prompts, out, n) => ['--model', MOCK_MODEL, '--prompts', prompts, '--out', out, '--repeat', String(n)];
const repeats = (out) => readFileSync(join(out, 'repeats.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const manifest = (out) => JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
const rec = (id) => ({ id, status: 'ok' });

// ---------- picking the sample ----------

test('pickSample: reproducible from the seed, n capped by the number of ok records', () => {
  const ok = Array.from({ length: 30 }, (_, i) => rec(`p${i}`));
  const a = pickSample(ok, 10, 42, new Set()).map((r) => r.id);
  assert.deepEqual(pickSample([...ok].reverse(), 10, 42, new Set()).map((r) => r.id), a, 'input order doesn\'t matter');
  assert.notDeepEqual(pickSample(ok, 10, 43, new Set()).map((r) => r.id), a, 'another seed, another sample');
  assert.equal(a.length, 10);
  assert.equal(pickSample(ok, 500, 42, new Set()).length, 30);
});

test('pickSample: adding or removing other prompts never reshuffles the rest', () => {
  const ok = Array.from({ length: 30 }, (_, i) => rec(`p${i}`));
  const base = pickSample(ok, 30, 7, new Set()).map((r) => r.id);
  const more = pickSample([...ok, rec('new-1'), rec('new-2')], 32, 7, new Set()).map((r) => r.id).filter((id) => !id.startsWith('new'));
  assert.deepEqual(more, base, 'relative order unchanged');
  const fewer = pickSample(ok.filter((r) => r.id !== 'p3'), 29, 7, new Set()).map((r) => r.id);
  assert.deepEqual(fewer, base.filter((id) => id !== 'p3'));
});

test('pickSample: prompts that already have a repeat stay in the sample', () => {
  const ok = Array.from({ length: 20 }, (_, i) => rec(`p${i}`));
  const first = pickSample(ok.slice(0, 10), 3, 5, new Set()).map((r) => r.id);
  // Ten more prompts become ok; some rank above the first sample.
  const later = pickSample(ok, 3, 5, new Set(first)).map((r) => r.id);
  assert.deepEqual(later.sort(), [...first].sort());
});

test('newSeed is an integer in [0, 2^32); repeat ids are <id>#r1', () => {
  for (let i = 0; i < 50; i++) {
    const s = newSeed();
    assert.ok(Number.isSafeInteger(s) && s >= 0 && s < 2 ** 32);
  }
  assert.equal(repeatId('t-14'), 't-14#r1');
});

// ---------- the CLI ----------

test('10 prompts, --repeat 4: 4 valid repeat records with the original request, and a manifest summary', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const mock = await mockFor(t);
  const r = await runCli(args(writePrompts(dir, promptLines(10)), out, 4), { mock });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(chatCount(mock), 14);
  const originals = new Map(answers(out).map((a) => [a.id, a]));
  const reps = repeats(out);
  assert.equal(reps.length, 4);
  for (const x of reps) {
    assert.deepEqual(validate(repeatSchema, x, STRICT), [], x.id);
    assert.equal(x.id, `${x.repeat_of_id}#r1`);
    assert.equal(x.repeat_index, 1);
    const original = originals.get(x.repeat_of_id);
    assert.deepEqual(x.request, original.request, 'exactly the saved request');
    assert.equal(x.request_sha256, original.request_sha256);
    assert.equal(x.line, original.line);
  }
  assert.deepEqual(Object.keys(reps[0]).slice(0, 4), ['format', 'id', 'repeat_of_id', 'repeat_index']);
  const sentBodies = mock.requests.filter((q) => q.path === '/v1/chat/completions').slice(10).map((q) => q.body);
  assert.deepEqual(sentBodies.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    reps.map((x) => originals.get(x.repeat_of_id).request).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    'what OpenAI received for each repeat is exactly the saved request');
  const m = manifest(out);
  assert.deepEqual(validate(manifestSchema, m, STRICT), []);
  const { seed, ...rest } = m.repeat;
  assert.deepEqual(rest, { requested: 4, sent: 4, ok: 4, identical_output: 4, stopped_reason: null });
  assert.ok(Number.isSafeInteger(seed));
  assert.match(r.stderr, /Repeat check: re-asking 4 answered prompts/);
  assert.match(r.stderr, /Repeat check: 4 of 4 answers identical on re-ask\./);
  assert.ok(!r.stderr.includes('question'), 'no prompt text');
});

test('--repeat 0: no repeats.jsonl and repeat null in the manifest', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const mock = await mockFor(t);
  assert.equal((await runCli(args(writePrompts(dir, promptLines(3)), out, 0), { mock })).status, 0);
  assert.ok(!existsSync(join(out, 'repeats.jsonl')));
  assert.equal(manifest(out).repeat, null);
  assert.equal(chatCount(mock), 3);
});

test('--repeat 50 with 10 ok prompts: 10 repeats; the default is 100', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  assert.equal((await runCli(args(writePrompts(dir, promptLines(10)), out, 50), { mock: await mockFor(t) })).status, 0);
  assert.equal(repeats(out).length, 10);
  assert.equal(manifest(out).repeat.requested, 10);

  const out2 = join(dir, 'default');
  assert.equal((await runCli(['--model', MOCK_MODEL, '--prompts', join(dir, 'prompts.jsonl'), '--out', out2], { mock: await mockFor(t) })).status, 0);
  assert.equal(manifest(out2).settings.repeat, 100);
  assert.equal(repeats(out2).length, 10, 'capped at the ok prompts');
});

test('one prompt answers differently on the second ask: identical_output is n - 1', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const lines = promptLines(10);
  lines[3].messages[0].content += ' FLIP';
  const r = await runCli(args(writePrompts(dir, lines), out, 10), { mock: await mockFor(t, { changingAnswerMarker: 'FLIP' }) });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(manifest(out).repeat.identical_output, 9);
  assert.match(r.stderr, /Repeat check: 9 of 10 answers identical on re-ask\./);
  const flipped = repeats(out).find((x) => x.repeat_of_id === 'q4');
  assert.notEqual(flipped.output_text, answers(out).find((a) => a.id === 'q4').output_text);
});

test('re-running sends no repeats that already succeeded, and keeps the seed', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const prompts = writePrompts(dir, promptLines(6));
  assert.equal((await runCli(args(prompts, out, 3), { mock: await mockFor(t) })).status, 0);
  const first = manifest(out).repeat;
  const mock = await mockFor(t);
  assert.equal((await runCli(args(prompts, out, 3), { mock })).status, 0);
  assert.equal(chatCount(mock), 0);
  assert.deepEqual(manifest(out).repeat, first);
  assert.equal(repeats(out).length, 3);
});

test('the sample is stable when failed prompts are retried: repeats already done stay in it', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const lines = promptLines(10);
  for (const i of [0, 2, 5]) lines[i].messages[0].content += ' BAD';
  const prompts = writePrompts(dir, lines);
  assert.equal((await runCli(args(prompts, out, 4), { mock: await mockFor(t, { badRequestMarker: 'BAD' }) })).status, 1);
  const firstSample = repeats(out).map((x) => x.repeat_of_id).sort();
  assert.equal(firstSample.length, 4);

  const mock = await mockFor(t);
  assert.equal((await runCli(args(prompts, out, 4), { mock })).status, 0);
  assert.equal(chatCount(mock), 3, 'only the 3 failed prompts; no new repeats');
  assert.deepEqual(repeats(out).map((x) => x.repeat_of_id).sort(), firstSample);
  assert.equal(manifest(out).repeat.sent, 4);
});

test('an edited prompt: its old repeat no longer counts and is sent again', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const lines = promptLines(3);
  const prompts = writePrompts(dir, lines);
  assert.equal((await runCli(args(prompts, out, 3), { mock: await mockFor(t) })).status, 0);
  lines[1].messages[0].content = 'q question 2, edited';
  writePrompts(dir, lines);
  const mock = await mockFor(t);
  assert.equal((await runCli(args(prompts, out, 3), { mock })).status, 0);
  assert.equal(chatCount(mock), 2, 'the edited prompt, then its repeat');
  const q2 = repeats(out).find((x) => x.repeat_of_id === 'q2');
  assert.equal(q2.request_sha256, answers(out).find((a) => a.id === 'q2').request_sha256);
});

test('failed repeats do not change the exit code', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const prompts = writePrompts(dir, promptLines(4));
  assert.equal((await runCli(args(prompts, out, 0), { mock: await mockFor(t) })).status, 0);
  const r = await runCli(args(prompts, out, 4), { mock: await mockFor(t, { badRequestMarker: 'question 2' }) });
  assert.equal(r.status, 0, r.stderr);
  const m = manifest(out);
  assert.equal(m.repeat.sent, 4);
  assert.equal(m.repeat.ok, 3);
  assert.match(r.stderr, /Repeat check: 3 of 3 answers identical on re-ask \(1 repeat not done; run again to retry\)\./);
});

test('a fatal error during repeats: exit 2, main answers intact, stopped_reason recorded', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const prompts = writePrompts(dir, promptLines(4));
  assert.equal((await runCli(args(prompts, out, 0), { mock: await mockFor(t) })).status, 0);
  const before = readFileSync(join(out, 'answers.jsonl'));
  const r = await runCli(args(prompts, out, 4), { mock: await mockFor(t, { insufficientQuota: true }) });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /out of credit/);
  assert.deepEqual(readFileSync(join(out, 'answers.jsonl')), before, 'main answers untouched');
  const m = manifest(out);
  assert.deepEqual(validate(manifestSchema, m, STRICT), []);
  assert.equal(m.repeat.stopped_reason, 'insufficient_quota');
  assert.equal(m.runs[1].stopped_reason, 'insufficient_quota');
});

test('a run that stops before the repeats keeps the earlier repeat summary', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const lines = promptLines(4);
  const prompts = writePrompts(dir, lines);
  assert.equal((await runCli(args(prompts, out, 2), { mock: await mockFor(t) })).status, 0);
  const earlier = manifest(out).repeat;
  writePrompts(dir, [...lines, { id: 'q5', messages: [{ role: 'user', content: 'new one' }] }]);
  const r = await runCli(args(prompts, out, 2), { mock: await mockFor(t, { insufficientQuota: true }) });
  assert.equal(r.status, 2);
  assert.deepEqual(manifest(out).repeat, earlier);
});

test('a stale repeat (its prompt was edited) never counts in the summary, even if it isn\'t re-sent', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const lines = promptLines(3);
  const prompts = writePrompts(dir, lines);
  assert.equal((await runCli(args(prompts, out, 3), { mock: await mockFor(t) })).status, 0);
  lines[1].messages[0].content = 'q question 2, edited';
  writePrompts(dir, lines);
  // The edited prompt gets a fresh answer; then the account runs out of credit
  // before its repeat, so the old (stale) repeat stays in repeats.jsonl.
  const completion = { id: 'chatcmpl-x', object: 'chat.completion', created: 1, model: MOCK_MODEL, choices: [{ index: 0, message: { role: 'assistant', content: 'fresh', refusal: null }, logprobs: null, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }, system_fingerprint: 'fp' };
  const r = await runCli(args(prompts, out, 3), { mock: await mockFor(t, { insufficientQuota: true, script: [{ status: 200, json: completion }] }) });
  assert.equal(r.status, 2, r.stderr);
  const stale = repeats(out).find((x) => x.repeat_of_id === 'q2');
  assert.notEqual(stale.request_sha256, answers(out).find((a) => a.id === 'q2').request_sha256, 'the old repeat is still there');
  const m = manifest(out);
  assert.equal(m.repeat.requested, 3);
  assert.equal(m.repeat.sent, 2, 'the stale repeat is not counted');
  assert.equal(m.repeat.stopped_reason, 'insufficient_quota');
});
