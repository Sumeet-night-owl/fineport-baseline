import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMock, MOCK_MODEL } from './mock-openai.js';

const KEY = 'sk-test-SECRET-1234567890';
const AUTH = { authorization: `Bearer ${KEY}` };

/** A fresh mock for one test, closed when the test ends. */
async function mockFor(t, options) {
  const mock = await createMock(options);
  t.after(() => mock.close());
  return mock;
}

function chat(mock, content, extra = {}) {
  return fetch(`${mock.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: JSON.stringify({ model: MOCK_MODEL, messages: [{ role: 'user', content }], ...extra }),
  });
}

const get = (mock, path, headers = AUTH) => fetch(`${mock.baseUrl}${path}`, { headers });

function assertOpenAIError(body, { type, code }) {
  assert.deepEqual(Object.keys(body.error).sort(), ['code', 'message', 'param', 'type']);
  assert.equal(body.error.type, type);
  assert.equal(body.error.code, code);
  assert.equal(typeof body.error.message, 'string');
}

// ---------- auth ----------

test('rejects requests without an Authorization: Bearer header with 401', async (t) => {
  const mock = await mockFor(t);
  for (const headers of [{}, { authorization: 'Basic abc' }, { authorization: 'Bearer ' }]) {
    const res = await get(mock, '/files', headers);
    assert.equal(res.status, 401, JSON.stringify(headers));
    assertOpenAIError(await res.json(), { type: 'invalid_request_error', code: null });
  }
});

test('unauthorized: 401 invalid_api_key whose message contains a masked key, like OpenAI', async (t) => {
  const mock = await mockFor(t, { unauthorized: true });
  const res = await chat(mock, 'hi');
  assert.equal(res.status, 401);
  const body = await res.json();
  assertOpenAIError(body, { type: 'invalid_request_error', code: 'invalid_api_key' });
  assert.match(body.error.message, /sk-test-\*+7890/);
  assert.ok(!body.error.message.includes(KEY), 'full key never echoed');
});

// ---------- chat completions ----------

test('chat: deterministic answer from the last user message, with the usual response fields', async (t) => {
  const mock = await mockFor(t);
  const res = await fetch(`${mock.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: MOCK_MODEL,
      messages: [
        { role: 'system', content: 'You are terse.' },
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: [{ type: 'text', text: 'hello ' }, { type: 'text', text: 'world' }] },
      ],
    }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.object, 'chat.completion');
  assert.equal(body.model, MOCK_MODEL);
  assert.match(body.id, /^chatcmpl-/);
  assert.equal(body.choices[0].message.role, 'assistant');
  assert.equal(body.choices[0].message.content, '{"label":"L11"}');
  assert.equal(body.choices[0].finish_reason, 'stop');
  assert.equal(body.choices[0].logprobs, null);
  assert.equal(body.usage.total_tokens, body.usage.prompt_tokens + body.usage.completion_tokens);
  assert.equal(body.system_fingerprint, 'fp_mock');
});

test('chat: includes logprobs when requested', async (t) => {
  const mock = await mockFor(t);
  const body = await (await chat(mock, 'abc', { logprobs: true })).json();
  const tokens = body.choices[0].logprobs.content;
  assert.equal(tokens.map((x) => x.token).join(''), body.choices[0].message.content);
  assert.deepEqual(Object.keys(tokens[0]).sort(), ['bytes', 'logprob', 'token', 'top_logprobs']);
});

test('chat: unknown model gives 404 model_not_found', async (t) => {
  const mock = await mockFor(t);
  const res = await chat(mock, 'hi', { model: 'ft:gpt-4o-mini:acme::typo' });
  assert.equal(res.status, 404);
  assertOpenAIError(await res.json(), { type: 'invalid_request_error', code: 'model_not_found' });
});

test('chat: invalid JSON body gives 400', async (t) => {
  const mock = await mockFor(t);
  const res = await fetch(`${mock.baseUrl}/chat/completions`, { method: 'POST', headers: AUTH, body: '{nope' });
  assert.equal(res.status, 400);
  assertOpenAIError(await res.json(), { type: 'invalid_request_error', code: null });
});

test('rateLimitTimes: first n chat calls get 429 rate_limit_exceeded with retry-after: 0', async (t) => {
  const mock = await mockFor(t, { rateLimitTimes: 2 });
  for (let i = 0; i < 2; i++) {
    const res = await chat(mock, 'hi');
    assert.equal(res.status, 429);
    assert.equal(res.headers.get('retry-after'), '0');
    assertOpenAIError(await res.json(), { type: 'requests', code: 'rate_limit_exceeded' });
  }
  assert.equal((await chat(mock, 'hi')).status, 200);
});

test('serverErrorTimes: next n chat calls get 500, then 503, alternating', async (t) => {
  const mock = await mockFor(t, { serverErrorTimes: 3 });
  const statuses = [];
  for (let i = 0; i < 4; i++) {
    const res = await chat(mock, 'hi');
    statuses.push(res.status);
    if (res.status !== 200) assertOpenAIError(await res.json(), { type: 'server_error', code: null });
  }
  assert.deepEqual(statuses, [500, 503, 500, 200]);
});

test('badRequestMarker: 400 only for prompts whose last user message contains it', async (t) => {
  const mock = await mockFor(t, { badRequestMarker: 'BAD' });
  const res = await chat(mock, 'this is BAD');
  assert.equal(res.status, 400);
  assertOpenAIError(await res.json(), { type: 'invalid_request_error', code: null });
  assert.equal((await chat(mock, 'this is fine')).status, 200);
});

test('insufficientQuota: every chat call gets 429 insufficient_quota', async (t) => {
  const mock = await mockFor(t, { insufficientQuota: true });
  for (let i = 0; i < 2; i++) {
    const res = await chat(mock, 'hi');
    assert.equal(res.status, 429);
    assertOpenAIError(await res.json(), { type: 'insufficient_quota', code: 'insufficient_quota' });
  }
});

test('slowMs delays responses, and maxInFlight counts concurrent requests', async (t) => {
  const mock = await mockFor(t, { slowMs: 150 });
  const started = Date.now();
  const results = await Promise.all(Array.from({ length: 4 }, () => chat(mock, 'hi')));
  assert.ok(Date.now() - started >= 140, 'responses were delayed');
  assert.deepEqual(results.map((r) => r.status), [200, 200, 200, 200]);
  assert.equal(mock.maxInFlight, 4);
});

test('slowMs: a client timeout aborts cleanly and close() does not hang', async (t) => {
  const mock = await mockFor(t, { slowMs: 10_000 });
  await assert.rejects(
    fetch(`${mock.baseUrl}/files`, { headers: AUTH, signal: AbortSignal.timeout(100) }),
    (e) => e.name === 'TimeoutError',
  );
});

// ---------- request log ----------

test('records every request without the Authorization value', async (t) => {
  const mock = await mockFor(t);
  await chat(mock, 'secret prompt', { temperature: 0 });
  await get(mock, '/fine_tuning/jobs?limit=5', {});
  const [first, second] = mock.requests;
  assert.equal(first.method, 'POST');
  assert.equal(first.path, '/v1/chat/completions');
  assert.equal(first.hasAuth, true);
  assert.equal(first.headers.authorization, undefined);
  assert.equal(first.body.temperature, 0);
  assert.deepEqual(second.query, { limit: '5' });
  assert.equal(second.hasAuth, false);
  assert.ok(!JSON.stringify(mock.requests).includes(KEY), 'key never stored');
});

// ---------- fine-tuning jobs ----------

/** Page through jobs like the real client will; returns { job, pages }. */
async function findJob(mock, limit = 20) {
  let after = null;
  for (let pages = 1; ; pages++) {
    const res = await get(mock, `/fine_tuning/jobs?limit=${limit}${after ? `&after=${after}` : ''}`);
    assert.equal(res.status, 200);
    const page = await res.json();
    assert.equal(page.object, 'list');
    const job = page.data.find((j) => j.fine_tuned_model === MOCK_MODEL);
    if (job || !page.has_more) return { job, pages };
    after = page.data.at(-1).id;
  }
}

test('jobs: the test model\'s job is on page 1 by default', async (t) => {
  const { job, pages } = await findJob(await mockFor(t));
  assert.equal(pages, 1);
  assert.equal(job.id, 'ftjob-abc123');
  assert.equal(job.training_file, 'file-train1');
  assert.deepEqual(job.result_files, ['file-result1']);
});

test('jobPage: the job is on the requested page, with more pages after it', async (t) => {
  const mock = await mockFor(t, { jobPage: 3 });
  const { job, pages } = await findJob(mock);
  assert.equal(pages, 3);
  assert.equal(job.id, 'ftjob-abc123');
  const third = await (await get(mock, `/fine_tuning/jobs?limit=20&after=${mock.requests.at(-1).query.after}`)).json();
  assert.equal(third.has_more, true);
});

test('noJob: paging reaches the end without finding the model', async (t) => {
  const { job, pages } = await findJob(await mockFor(t, { noJob: true }));
  assert.equal(job, undefined);
  assert.equal(pages, 2); // 25 jobs at 20 per page
});

test('jobsForbidden: listing jobs gives 403', async (t) => {
  const res = await get(await mockFor(t, { jobsForbidden: true }), '/fine_tuning/jobs');
  assert.equal(res.status, 403);
  assertOpenAIError(await res.json(), { type: 'invalid_request_error', code: null });
});

test('checkpoints: small list for a known job, 404 for an unknown one', async (t) => {
  const mock = await mockFor(t);
  const list = await (await get(mock, '/fine_tuning/jobs/ftjob-abc123/checkpoints')).json();
  assert.equal(list.object, 'list');
  assert.equal(list.data.length, 2);
  assert.equal(list.data[0].fine_tuning_job_id, 'ftjob-abc123');
  assert.equal((await get(mock, '/fine_tuning/jobs/ftjob-nope/checkpoints')).status, 404);
});

// ---------- files ----------

test('files: list filters by purpose; metadata by id; 404 for unknown ids', async (t) => {
  const mock = await mockFor(t);
  const all = await (await get(mock, '/files')).json();
  assert.deepEqual(all.data.map((f) => f.id), ['file-train1', 'file-valid1', 'file-result1']);
  const fineTune = await (await get(mock, '/files?purpose=fine-tune')).json();
  assert.deepEqual(fineTune.data.map((f) => f.id), ['file-train1', 'file-valid1']);
  const meta = await (await get(mock, '/files/file-result1')).json();
  assert.equal(meta.purpose, 'fine-tune-results');
  assert.equal((await get(mock, '/files/file-nope')).status, 404);
});

test('file content: returns bytes matching the metadata size', async (t) => {
  const mock = await mockFor(t);
  const meta = await (await get(mock, '/files/file-train1')).json();
  const res = await get(mock, '/files/file-train1/content');
  assert.equal(res.status, 200);
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.equal(bytes.length, meta.bytes);
  assert.equal(JSON.parse(bytes.toString('utf8').split('\n')[0]).messages.length, 2);
});

test('refuseDownloadIds: 400 "Not allowed to download files of purpose: fine-tune"', async (t) => {
  const mock = await mockFor(t, { refuseDownloadIds: ['file-train1'] });
  const res = await get(mock, '/files/file-train1/content');
  assert.equal(res.status, 400);
  const body = await res.json();
  assertOpenAIError(body, { type: 'invalid_request_error', code: null });
  assert.equal(body.error.message, 'Not allowed to download files of purpose: fine-tune');
  assert.equal((await get(mock, '/files/file-result1/content')).status, 200);
});

test('dropConnectionOnDownload: the socket closes mid-body', async (t) => {
  const mock = await mockFor(t, { dropConnectionOnDownload: 'file-train1' });
  const res = await get(mock, '/files/file-train1/content');
  assert.equal(res.status, 200);
  await assert.rejects(res.arrayBuffer());
  assert.equal((await get(mock, '/files/file-valid1/content')).status, 200);
});

test('unknown routes give 404 Invalid URL', async (t) => {
  const res = await get(await mockFor(t), '/embeddings');
  assert.equal(res.status, 404);
  assert.match((await res.json()).error.message, /^Invalid URL \(GET \/v1\/embeddings\)$/);
});
