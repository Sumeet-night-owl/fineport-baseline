import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildRecord } from '../src/record.js';
import { validate } from './helpers/validate.js';

const schema = JSON.parse(readFileSync(new URL('../schema/answer.v1.schema.json', import.meta.url), 'utf8'));
const PROMPT = { id: 'p1', line: 3, requestSha256: 'c'.repeat(64), reference: { role: 'assistant', content: 'ref' }, metadata: { k: 1 } };
const REQUEST = { model: 'ft:x', messages: [{ role: 'user', content: 'hi' }], temperature: 0, stream: false };
const TIMES = { startedAt: new Date('2026-11-25T10:00:00.000Z'), finishedAt: new Date('2026-11-25T10:00:01.250Z') };
const RESPONSE = {
  id: 'chatcmpl-1', object: 'chat.completion', created: 1, model: 'ft:x',
  choices: [{ index: 0, message: { role: 'assistant', content: 'hello', refusal: null }, logprobs: null, finish_reason: 'stop' }],
  usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 }, system_fingerprint: 'fp_1',
};

test('an ok result becomes a full record, in FORMAT.md field order, valid (strict)', () => {
  const r = buildRecord(PROMPT, REQUEST, { ok: true, body: RESPONSE, attempts: 2, latencyMs: 640, error: null }, TIMES);
  assert.deepEqual(Object.keys(r), ['format', 'id', 'request_sha256', 'line', 'status', 'request', 'response', 'output_text', 'finish_reason', 'reference', 'metadata', 'usage', 'system_fingerprint', 'error', 'attempts', 'started_at', 'finished_at', 'latency_ms']);
  assert.equal(r.status, 'ok');
  assert.equal(r.output_text, 'hello');
  assert.equal(r.finish_reason, 'stop');
  assert.deepEqual(r.usage, RESPONSE.usage);
  assert.equal(r.system_fingerprint, 'fp_1');
  assert.equal(r.started_at, '2026-11-25T10:00:00.000Z');
  assert.equal(r.latency_ms, 640);
  assert.deepEqual(validate(schema, r, { strict: true }), []);
});

test('an ok result with only tool calls has output_text null', () => {
  const body = { ...RESPONSE, choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [] }, finish_reason: 'tool_calls' }] };
  const r = buildRecord(PROMPT, REQUEST, { ok: true, body, attempts: 1, latencyMs: 5, error: null }, TIMES);
  assert.equal(r.output_text, null);
  assert.equal(r.finish_reason, 'tool_calls');
  assert.deepEqual(validate(schema, r, { strict: true }), []);
});

test('a failed result: error kept, answer fields null, error body as response (strict)', () => {
  const error = { source: 'openai', type: 'invalid_request_error', status: 400, code: null, message: 'bad' };
  const body = { error: { message: 'bad', type: 'invalid_request_error', param: null, code: null } };
  const r = buildRecord(PROMPT, REQUEST, { ok: false, body, attempts: 1, latencyMs: 12, error }, TIMES);
  assert.equal(r.status, 'failed');
  assert.deepEqual(r.error, error);
  assert.deepEqual(r.response, body);
  for (const k of ['output_text', 'finish_reason', 'usage', 'system_fingerprint']) assert.equal(r[k], null, k);
  assert.deepEqual(validate(schema, r, { strict: true }), []);
});

test('a failed result with no response (timeout): response and latency null (strict)', () => {
  const error = { source: 'fineport', type: 'timeout', status: null, code: null, message: "OpenAI didn't respond within 60s." };
  const r = buildRecord({ ...PROMPT, reference: null, metadata: null }, REQUEST, { ok: false, body: null, attempts: 7, latencyMs: null, error }, TIMES);
  assert.equal(r.response, null);
  assert.equal(r.latency_ms, null);
  assert.equal(r.attempts, 7);
  assert.deepEqual(validate(schema, r, { strict: true }), []);
});
