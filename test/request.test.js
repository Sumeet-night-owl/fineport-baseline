import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildRequest, buildRequests } from '../src/request.js';
import { canonicalSha256 } from '../src/canonical-json.js';
import { validate } from './helpers/validate.js';

const MODEL = 'ft:gpt-4o-mini-2024-07-18:acme::abc123';
const CONFIG = { model: MODEL, temperatureMode: 'zero', seed: null, logprobs: false };
const cfg = (over = {}) => ({ ...CONFIG, ...over });

/** A prompt as loadPrompts returns it. */
function prompt(body, extra = {}) {
  return { id: 'p1', line: 1, body, reference: null, metadata: null, requestSha256: canonicalSha256(body), ...extra };
}
const MESSAGES = [{ role: 'user', content: 'hi' }];
const build = (body, over) => buildRequest(prompt(body), cfg(over)).body;

// ---------- overrides ----------

test('every extra field passes through unchanged', () => {
  const extra = {
    response_format: { type: 'json_object' },
    tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }],
    tool_choice: 'auto',
    stop: ['\n\n'],
    presence_penalty: 0.5,
    frequency_penalty: 0.1,
    logit_bias: { 9: 5, 10: -100 },
    user: 'u-1',
    parallel_tool_calls: false,
  };
  const body = build({ messages: MESSAGES, ...extra });
  for (const [k, v] of Object.entries(extra)) assert.deepEqual(body[k], v, k);
  assert.deepEqual(body.messages, MESSAGES);
});

test('model is always set from --model; a different line model is noted', () => {
  assert.equal(build({ messages: MESSAGES }).model, MODEL);
  const { body, notes } = buildRequest(prompt({ model: 'gpt-4o', messages: MESSAGES }), CONFIG);
  assert.equal(body.model, MODEL);
  assert.equal(notes.lineModel, 'gpt-4o');
  assert.ok(!('lineModel' in buildRequest(prompt({ model: MODEL, messages: MESSAGES }), CONFIG).notes), 'same model is not noted');
});

test('--temperature 0: temperature 0 and top_p removed; keep: both untouched', () => {
  const zero = build({ messages: MESSAGES, temperature: 0.7, top_p: 0.9 });
  assert.equal(zero.temperature, 0);
  assert.ok(!('top_p' in zero));
  assert.equal(build({ messages: MESSAGES }).temperature, 0, 'added when missing');

  const keep = build({ messages: MESSAGES, temperature: 0.7, top_p: 0.9 }, { temperatureMode: 'keep' });
  assert.equal(keep.temperature, 0.7);
  assert.equal(keep.top_p, 0.9);
  const keepMissing = build({ messages: MESSAGES }, { temperatureMode: 'keep' });
  assert.ok(!('temperature' in keepMissing) && !('top_p' in keepMissing), 'keep adds nothing');
});

test('--seed overrides the line seed; without it the line seed passes through', () => {
  assert.equal(build({ messages: MESSAGES, seed: 1 }, { seed: 42 }).seed, 42);
  assert.equal(build({ messages: MESSAGES }, { seed: 0 }).seed, 0, 'seed 0 is a real seed');
  assert.equal(build({ messages: MESSAGES, seed: 7 }).seed, 7);
  assert.ok(!('seed' in build({ messages: MESSAGES })));
});

test('--logprobs sets logprobs and top_logprobs 5; without it the line values pass through', () => {
  const on = build({ messages: MESSAGES, top_logprobs: 2 }, { logprobs: true });
  assert.equal(on.logprobs, true);
  assert.equal(on.top_logprobs, 5);
  const lineOwn = build({ messages: MESSAGES, logprobs: true, top_logprobs: 3 });
  assert.equal(lineOwn.logprobs, true);
  assert.equal(lineOwn.top_logprobs, 3);
  const off = build({ messages: MESSAGES });
  assert.ok(!('logprobs' in off) && !('top_logprobs' in off));
});

test('stream is always false and stream_options removed; stream: true is noted', () => {
  const { body, notes } = buildRequest(prompt({ messages: MESSAGES, stream: true, stream_options: { include_usage: true } }), CONFIG);
  assert.equal(body.stream, false);
  assert.ok(!('stream_options' in body));
  assert.equal(notes.streamForced, true);
  const plain = buildRequest(prompt({ messages: MESSAGES }), CONFIG);
  assert.equal(plain.body.stream, false);
  assert.equal(plain.notes.streamForced, false);
  assert.equal(buildRequest(prompt({ messages: MESSAGES, stream: false }), CONFIG).notes.streamForced, false);
});

test('no token limit is ever added; the line limits pass through unchanged (BASE-0002)', () => {
  for (const over of [{}, { temperatureMode: 'keep' }, { seed: 1, logprobs: true }]) {
    const none = build({ messages: MESSAGES }, over);
    assert.ok(!('max_tokens' in none) && !('max_completion_tokens' in none), JSON.stringify(over));
  }
  assert.equal(build({ messages: MESSAGES, max_tokens: 50 }).max_tokens, 50);
  assert.equal(build({ messages: MESSAGES, max_completion_tokens: 256 }).max_completion_tokens, 256);
  const both = build({ messages: MESSAGES, max_tokens: 10, max_completion_tokens: 20 });
  assert.deepEqual([both.max_tokens, both.max_completion_tokens], [10, 20]);
});

test('n passes through unchanged (values other than 1 or null are rejected earlier, in loadPrompts)', () => {
  assert.equal(build({ messages: MESSAGES, n: 1 }).n, 1);
  assert.equal(build({ messages: MESSAGES, n: null }).n, null);
  assert.ok(!('n' in build({ messages: MESSAGES })), 'n is never added');
});

test('the prompt is never modified, so request_sha256 stays valid', () => {
  const p = prompt({ model: 'other', messages: MESSAGES, temperature: 1, top_p: 0.5, stream: true, stream_options: { include_usage: true }, seed: 3 });
  const before = structuredClone(p);
  const { body } = buildRequest(p, cfg({ seed: 9, logprobs: true }));
  assert.deepEqual(p, before);
  assert.equal(canonicalSha256(p.body), p.requestSha256);
  body.messages[0].content = 'changed';
  assert.equal(p.body.messages[0].content, 'hi', 'body is a deep copy');
});

test('a built body is a valid answer-record request (strict)', () => {
  const schema = JSON.parse(readFileSync(new URL('../schema/answer.v1.schema.json', import.meta.url), 'utf8'));
  const record = JSON.parse(readFileSync(new URL('./fixtures/answer-ok.json', import.meta.url), 'utf8'));
  record.request = build({ messages: MESSAGES, stream: true }, { logprobs: true, seed: 1 });
  assert.deepEqual(validate(schema, record, { strict: true }), []);
});

test('matches the example answer record: its request is what buildRequest produces from its prompt', () => {
  const record = JSON.parse(readFileSync(new URL('./fixtures/answer-ok.json', import.meta.url), 'utf8'));
  const { model, temperature, stream, ...lineBody } = record.request;
  assert.deepEqual(buildRequest(prompt(lineBody), cfg({ model })).body, record.request);
  assert.equal(record.request_sha256, canonicalSha256(lineBody), 'request_sha256 is of the line body, before overrides');
});

// ---------- buildRequests and warnings ----------

test('buildRequests returns one request per prompt, in order, and no warnings for clean prompts', () => {
  const prompts = [prompt({ messages: MESSAGES }, { id: 'a' }), prompt({ messages: MESSAGES }, { id: 'b' })];
  const { requests, warnings } = buildRequests(prompts, CONFIG);
  assert.deepEqual(requests.map((r) => r.prompt.id), ['a', 'b']);
  assert.ok(requests.every((r) => r.body.model === MODEL));
  assert.deepEqual(warnings, []);
});

test('stream warning is reported once, with the count', () => {
  const prompts = [{ stream: true }, { stream: true }, {}].map((extra) => prompt({ messages: MESSAGES, ...extra }));
  assert.deepEqual(buildRequests(prompts, CONFIG).warnings, [
    '2 prompts have "stream": true; they are sent with "stream": false (streaming doesn\'t change the answer).',
  ]);
  assert.deepEqual(buildRequests([prompt({ messages: MESSAGES, stream: true })], CONFIG).warnings, [
    '1 prompt has "stream": true; it is sent with "stream": false (streaming doesn\'t change the answer).',
  ]);
});

test('model warning names the line models (most common first, up to 3) and the --model used', () => {
  const models = ['ft:a', 'ft:b', 'ft:b', 'ft:c', 'ft:b', 'ft:d', 'ft:e', 'ft:a', MODEL];
  const prompts = models.map((model) => prompt({ model, messages: MESSAGES }));
  assert.deepEqual(buildRequests(prompts, CONFIG).warnings, [
    `8 prompts set "model" to something else (ft:b, ft:a, ft:c and 2 others); --model ${MODEL} is used for all of them.`,
  ]);
  assert.deepEqual(buildRequests([prompt({ model: 'ft:x', messages: MESSAGES })], CONFIG).warnings, [
    `1 prompt sets "model" to something else (ft:x); --model ${MODEL} is used for all of them.`,
  ]);
  const four = ['ft:1', 'ft:2', 'ft:3', 'ft:4'].map((model) => prompt({ model, messages: MESSAGES }));
  assert.match(buildRequests(four, CONFIG).warnings[0], /\(ft:1, ft:2, ft:3 and 1 other\)/);
});

test('model warning cuts long ids to 80 characters and never shows non-string values', () => {
  const long = `ft:${'x'.repeat(200)}`;
  const prompts = [prompt({ model: long, messages: MESSAGES }), prompt({ model: { evil: 'object' }, messages: MESSAGES }), prompt({ model: 42, messages: MESSAGES })];
  const [w] = buildRequests(prompts, CONFIG).warnings;
  assert.ok(w.includes(`${long.slice(0, 80)}…`) && !w.includes(long), w);
  assert.match(w, /a non-string value/);
  assert.ok(!w.includes('evil') && !w.includes('42,') && !w.includes('42)'), w);
  assert.match(w, /^3 prompts set "model"/);
});

test('model warning escapes control characters in line model ids', () => {
  const [w] = buildRequests([prompt({ model: 'ft:a\u001b[2J\u202e', messages: MESSAGES })], CONFIG).warnings;
  assert.ok(w.includes('ft:a\\u001b[2J\\u202e'), w);
  assert.doesNotMatch(w, /[\u0000-\u001f\u202e]/);
});

test('warnings never include prompt text', () => {
  const secret = 'CUSTOMER-SECRET-TEXT';
  const prompts = [prompt({ model: 'ft:z', stream: true, messages: [{ role: 'user', content: secret }] })];
  const { warnings } = buildRequests(prompts, CONFIG);
  assert.equal(warnings.length, 2);
  for (const w of warnings) assert.ok(!w.includes(secret), w);
});
