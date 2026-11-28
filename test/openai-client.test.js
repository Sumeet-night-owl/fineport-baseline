import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createClient, serverWaitMs, BILLING_CODES, RETRY_STATUSES } from '../src/openai-client.js';
import { FatalApiError, AbortedError, redact } from '../src/errors.js';
import { VERSION } from '../src/version.js';
import { createMock, MOCK_MODEL } from './mock-openai.js';

const KEY = 'sk-proj-TESTKEY1234567890abcdefXYZ';
const ESC = String.fromCharCode(27);
const BODY = { model: MOCK_MODEL, messages: [{ role: 'user', content: 'hi' }] };
const oaErr = (message, type, code = null) => ({ error: { message, type, param: null, code } });

/** A mock plus a client pointed at it, with sleep recorded instead of waited. */
async function setup(t, mockOptions = {}, clientOptions = {}) {
  const mock = await createMock(mockOptions);
  t.after(() => mock.close());
  const sleeps = [];
  // A fake clock that sleep moves forward, so waits take no real time.
  let clock = Date.now();
  const client = createClient({
    baseUrl: mock.baseUrl, apiKey: KEY, timeoutMs: 2000, maxRetries: 6, maxWaitMs: 300_000,
    sleep: async (ms) => { sleeps.push(ms); clock += ms; }, random: () => 0, now: () => clock, ...clientOptions,
  });
  return { mock, client, sleeps };
}

const chatCalls = (mock) => mock.requests.filter((r) => r.path === '/v1/chat/completions').length;
const isFatal = (pattern) => (e) => {
  assert.ok(e instanceof FatalApiError, `expected FatalApiError, got ${e}`);
  assert.match(e.message, pattern);
  return true;
};

// ---------- success ----------

test('chat success: body, status, attempts, latency and the headers sent', async (t) => {
  const { mock, client } = await setup(t, {}, { headers: { 'OpenAI-Organization': 'org-1', 'OpenAI-Project': 'proj-1' } });
  const r = await client.chat(BODY);
  assert.equal(r.ok, true);
  assert.equal(r.status, 200);
  assert.equal(r.attempts, 1);
  assert.equal(r.error, null);
  assert.ok(Number.isInteger(r.latencyMs) && r.latencyMs >= 0);
  assert.equal(r.body.object, 'chat.completion');
  const [req] = mock.requests;
  assert.equal(req.method, 'POST');
  assert.deepEqual(req.body, BODY);
  assert.equal(req.hasAuth, true);
  assert.equal(req.headers['user-agent'], `fineport-baseline/${VERSION}`);
  assert.equal(req.headers['content-type'], 'application/json');
  assert.equal(req.headers['openai-organization'], 'org-1');
  assert.equal(req.headers['openai-project'], 'proj-1');
});

test('getJson returns the parsed body; GET sends no Content-Type', async (t) => {
  const { mock, client } = await setup(t);
  const r = await client.getJson('/fine_tuning/jobs?limit=5');
  assert.equal(r.ok, true);
  assert.equal(r.body.object, 'list');
  assert.equal(r.body.data.length, 5);
  assert.equal(mock.requests[0].headers['content-type'], undefined);
});

// ---------- retries ----------

test('3 x 429 then success: attempts 4, exponential backoff (retry-after 0 counts as no wait)', async (t) => {
  const { client, sleeps } = await setup(t, { rateLimitTimes: 3 });
  const r = await client.chat(BODY);
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 4);
  assert.deepEqual(sleeps, [1000, 2000, 4000]);
});

test('backoff adds 0-1s of jitter and is capped at 60s', async (t) => {
  const { client, sleeps } = await setup(t, { rateLimitTimes: 8 }, { maxRetries: 8, random: () => 0.5 });
  assert.equal((await client.chat(BODY)).attempts, 9);
  assert.deepEqual(sleeps, [1500, 2500, 4500, 8500, 16500, 32500, 60500, 60500]);
});

test('500 and 503 are retried', async (t) => {
  const { client } = await setup(t, { serverErrorTimes: 2 });
  const r = await client.chat(BODY);
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 3);
});

test('every retry status is retried: 408, 409, 429, 500, 502, 503, 504', async (t) => {
  assert.deepEqual([...RETRY_STATUSES], [408, 409, 429, 500, 502, 503, 504]);
  const script = RETRY_STATUSES.map((status) => ({ status, json: oaErr('try again', 'server_error') }));
  const { client } = await setup(t, { script }, { maxRetries: RETRY_STATUSES.length });
  const r = await client.chat(BODY);
  assert.equal(r.ok, true);
  assert.equal(r.attempts, RETRY_STATUSES.length + 1);
});

test('429 slow_down (rate_limit_error) is retried, not fatal', async (t) => {
  const { client } = await setup(t, { script: [{ status: 429, json: oaErr('Please slow down.', 'rate_limit_error', 'slow_down') }] });
  const r = await client.chat(BODY);
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 2);
});

test('retries exhausted: ok false with the last error and its body', async (t) => {
  const { client, sleeps } = await setup(t, { rateLimitTimes: 10 }, { maxRetries: 2 });
  const r = await client.chat(BODY);
  assert.equal(r.ok, false);
  assert.equal(r.attempts, 3);
  assert.equal(sleeps.length, 2);
  assert.equal(r.status, 429);
  assert.deepEqual(Object.keys(r.error), ['source', 'type', 'status', 'code', 'message']);
  assert.equal(r.error.source, 'openai');
  assert.equal(r.error.type, 'requests');
  assert.equal(r.error.code, 'rate_limit_exceeded');
  assert.equal(r.error.status, 429);
  assert.equal(r.body.error.code, 'rate_limit_exceeded');
});

test('maxRetries 0 means exactly one attempt', async (t) => {
  const { client, sleeps } = await setup(t, { serverErrorTimes: 1 }, { maxRetries: 0 });
  const r = await client.chat(BODY);
  assert.equal(r.ok, false);
  assert.equal(r.attempts, 1);
  assert.deepEqual(sleeps, []);
});

// ---------- server-requested waits ----------

test('retry-after (seconds) is honoured, plus jitter', async (t) => {
  const script = [{ status: 429, json: oaErr('slow', 'requests', 'rate_limit_exceeded'), headers: { 'retry-after': '7' } }];
  const { client, sleeps } = await setup(t, { script }, { random: () => 0.25 });
  assert.equal((await client.chat(BODY)).ok, true);
  assert.deepEqual(sleeps, [7250]);
});

test('retry-after-ms is read too, and the longer of the two wins', async (t) => {
  const script = [
    { status: 429, json: oaErr('slow', 'requests'), headers: { 'retry-after': '1', 'retry-after-ms': '2500' } },
    { status: 429, json: oaErr('slow', 'requests'), headers: { 'retry-after': '3', 'retry-after-ms': '100' } },
  ];
  const { client, sleeps } = await setup(t, { script });
  assert.equal((await client.chat(BODY)).ok, true);
  assert.deepEqual(sleeps, [2500, 3000]);
});

test('retry-after on 503 server_is_overloaded is honoured', async (t) => {
  const script = [{ status: 503, json: oaErr('overloaded', 'server_error', 'server_is_overloaded'), headers: { 'retry-after': '4' } }];
  const { client, sleeps } = await setup(t, { script });
  assert.equal((await client.chat(BODY)).ok, true);
  assert.deepEqual(sleeps, [4000]);
});

test('a retry-after that is not a number of seconds or an HTTP date is ignored (normal backoff)', async (t) => {
  const bad = ['soon', '-5', '1e3', '5s', '', '  ', 'Wed 21 Oct 2015'];
  const script = bad.map((v) => ({ status: 429, json: oaErr('slow', 'requests'), headers: { 'retry-after': v, 'retry-after-ms': 'x' } }));
  const { client, sleeps } = await setup(t, { script }, { maxRetries: bad.length });
  assert.equal((await client.chat(BODY)).ok, true);
  assert.deepEqual(sleeps, bad.map((_, i) => Math.min(60_000, 1000 * 2 ** i)));
});

test('retry-after as an HTTP date is honoured', async (t) => {
  const at = new Date(Date.now() + 30_000).toUTCString();
  const script = [{ status: 429, json: oaErr('slow', 'requests'), headers: { 'retry-after': at } }];
  const { client, sleeps } = await setup(t, { script });
  assert.equal((await client.chat(BODY)).ok, true);
  assert.ok(sleeps[0] > 25_000 && sleeps[0] <= 30_000, String(sleeps[0]));
});

test('a wait longer than --max-wait: no early retry, failed with retry_wait_too_long', async (t) => {
  const script = [{ status: 429, json: oaErr('slow', 'requests', 'rate_limit_exceeded'), headers: { 'retry-after': '600' } }];
  const { mock, client, sleeps } = await setup(t, { script });
  const r = await client.chat(BODY);
  assert.equal(r.ok, false);
  assert.equal(r.attempts, 1);
  assert.deepEqual(sleeps, []);
  assert.equal(chatCalls(mock), 1);
  assert.deepEqual(r.error, { source: 'fineport', type: 'retry_wait_too_long', status: 429, code: null, message: 'OpenAI asked us to wait 600s; re-run later to resume.' });
  assert.equal(r.body.error.code, 'rate_limit_exceeded', 'the 429 body is kept for the record');
});

test('--max-wait 0 still allows retry-after 0', async (t) => {
  const { client } = await setup(t, { rateLimitTimes: 1 }, { maxWaitMs: 0 });
  assert.equal((await client.chat(BODY)).ok, true);
});

test('serverWaitMs parses seconds, decimals, HTTP dates and retry-after-ms', () => {
  const h = (o) => new Headers(o);
  const now = Date.parse('Wed, 21 Oct 2015 07:28:00 GMT');
  assert.equal(serverWaitMs(h({})), null);
  assert.equal(serverWaitMs(h({ 'retry-after': '2' })), 2000);
  assert.equal(serverWaitMs(h({ 'retry-after': '1.5' })), 1500);
  assert.equal(serverWaitMs(h({ 'retry-after': ' 3 ' })), 3000);
  assert.equal(serverWaitMs(h({ 'retry-after': 'Wed, 21 Oct 2015 07:28:10 GMT' }), now), 10_000);
  assert.equal(serverWaitMs(h({ 'retry-after': 'Wed, 21 Oct 2015 07:27:00 GMT' }), now), 0, 'a past date means now');
  assert.equal(serverWaitMs(h({ 'retry-after-ms': '250.4' })), 251);
  assert.equal(serverWaitMs(h({ 'retry-after': 'later' })), null);
});

// ---------- timeouts and network errors ----------

test('timeout: retried, then failed with a fineport timeout error', async (t) => {
  const script = [{ status: 200, json: {}, delayMs: 1000 }, { status: 200, json: {}, delayMs: 1000 }];
  const { client } = await setup(t, { script }, { timeoutMs: 100, maxRetries: 1 });
  const r = await client.chat(BODY);
  assert.equal(r.ok, false);
  assert.equal(r.attempts, 2);
  assert.equal(r.status, null);
  assert.equal(r.body, null);
  assert.equal(r.latencyMs, null);
  assert.deepEqual(r.error, { source: 'fineport', type: 'timeout', status: null, code: null, message: "OpenAI didn't respond within 0.1s." });
});

test('a timeout then success', async (t) => {
  const { client } = await setup(t, { script: [{ status: 200, json: {}, delayMs: 1000 }] }, { timeoutMs: 100 });
  const r = await client.chat(BODY);
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 2);
});

test('network error (connection dropped): retried, then a fineport network_error', async (t) => {
  const { client } = await setup(t, { script: [{ drop: true }, { drop: true }] }, { maxRetries: 1 });
  const r = await client.chat(BODY);
  assert.equal(r.ok, false);
  assert.equal(r.attempts, 2);
  assert.equal(r.error.source, 'fineport');
  assert.equal(r.error.type, 'network_error');
  assert.equal(r.error.status, null);
  assert.match(r.error.message, /^Couldn't reach OpenAI/);
});

test('nothing listening: network_error', async () => {
  const client = createClient({ baseUrl: 'http://127.0.0.1:9/v1', apiKey: KEY, timeoutMs: 2000, maxRetries: 0, maxWaitMs: 0 });
  const r = await client.chat(BODY);
  assert.equal(r.error.type, 'network_error');
});

// ---------- per-request failures ----------

test('400: one attempt, ok false, OpenAI error and body kept', async (t) => {
  const { client, sleeps } = await setup(t, { badRequestMarker: 'BAD' });
  const r = await client.chat({ ...BODY, messages: [{ role: 'user', content: 'BAD' }] });
  assert.equal(r.ok, false);
  assert.equal(r.attempts, 1);
  assert.deepEqual(sleeps, []);
  assert.equal(r.status, 400);
  assert.ok(Number.isInteger(r.latencyMs));
  assert.deepEqual(r.error, { source: 'openai', type: 'invalid_request_error', status: 400, code: null, message: 'Invalid request (mock badRequestMarker).' });
  assert.equal(r.body.error.param, 'messages');
});

test('a non-JSON error page: type and code null, body null, message says so', async (t) => {
  const { client } = await setup(t, { script: [{ status: 502, text: '<html>Bad gateway</html>' }] }, { maxRetries: 0 });
  const r = await client.chat(BODY);
  assert.deepEqual(r.error, { source: 'openai', type: null, status: 502, code: null, message: "OpenAI returned HTTP 502 with a body that isn't JSON." });
  assert.equal(r.body, null);
});

test('an error body without error.message, or with non-string type/code', async (t) => {
  const script = [{ status: 422, json: { error: { type: 7, code: { x: 1 } } } }];
  const { client } = await setup(t, { script });
  const r = await client.chat(BODY);
  assert.deepEqual(r.error, { source: 'openai', type: null, status: 422, code: null, message: 'OpenAI returned HTTP 422 with no error message.' });
});

test('a 2xx whose body is not a JSON object: invalid_response, retried', async (t) => {
  const { client } = await setup(t, { script: [{ status: 200, text: 'oops' }, { status: 200, json: [1, 2] }] }, { maxRetries: 1 });
  const r = await client.chat(BODY);
  assert.equal(r.ok, false);
  assert.equal(r.attempts, 2);
  assert.equal(r.error.source, 'fineport');
  assert.equal(r.error.type, 'invalid_response');
  assert.equal(r.error.status, 200);
});

test('getJson: 404 and 403 are normal failures, so a run without fine-tuning access can continue', async (t) => {
  const { client } = await setup(t, { jobsForbidden: true });
  const forbidden = await client.getJson('/fine_tuning/jobs');
  assert.equal(forbidden.ok, false);
  assert.equal(forbidden.attempts, 1);
  assert.equal(forbidden.error.status, 403);
  const missing = await client.getJson('/files/file-nope');
  assert.equal(missing.ok, false);
  assert.equal(missing.error.status, 404);
});

test('getJson: the caller can make 403 fatal', async (t) => {
  const { client } = await setup(t, { jobsForbidden: true });
  await assert.rejects(client.getJson('/fine_tuning/jobs', { fatalStatuses: [403] }), isFatal(/OpenAI refused the request \(403\): You have insufficient permissions/));
});

// ---------- fatal errors ----------

test('401 is fatal, with no retry and no part of the key in the message', async (t) => {
  const { mock, client } = await setup(t, { unauthorized: true });
  const e = await client.chat(BODY).catch((err) => err);
  isFatal(/^Your OpenAI key was rejected \(401\)\. Check OPENAI_API_KEY and run again\.$/)(e);
  assert.equal(e.error.status, 401);
  assert.equal(e.error.code, 'invalid_api_key');
  assert.equal(chatCalls(mock), 1);
  assert.ok(!e.message.includes(KEY.slice(0, 8)) && !e.message.includes(KEY.slice(-4)));
});

test('401 is fatal on getJson and getStream too', async (t) => {
  const { client } = await setup(t, { unauthorized: true });
  await assert.rejects(client.getJson('/files'), isFatal(/\(401\)/));
  await assert.rejects(client.getStream('/files/file-train1/content'), isFatal(/\(401\)/));
});

test('every billing code is fatal, whatever the type; so is type insufficient_quota with an unknown code', async (t) => {
  const cases = [
    ...BILLING_CODES.map((code) => ({ type: 'requests', code })),
    ...BILLING_CODES.map((code) => ({ type: 'insufficient_quota', code })),
    { type: 'insufficient_quota', code: 'some_new_billing_code' },
    { type: 'insufficient_quota', code: null },
  ];
  for (const { type, code } of cases) {
    const { mock, client } = await setup(t, { script: [{ status: 429, json: oaErr('You exceeded your current quota.', type, code) }] });
    const e = await client.chat(BODY).catch((err) => err);
    isFatal(/^Your OpenAI account is out of credit or has reached a spend limit \(429 /)(e);
    assert.ok(e.message.includes(code ?? type), e.message);
    assert.equal(e.error.code, code);
    assert.equal(chatCalls(mock), 1, `${type}/${code}: not retried`);
  }
});

test('the mock insufficientQuota account is fatal', async (t) => {
  const { client } = await setup(t, { insufficientQuota: true });
  await assert.rejects(client.chat(BODY), isFatal(/out of credit/));
});

test('chat: 403 is fatal, and OpenAI\'s reason is shown', async (t) => {
  const script = [{ status: 403, json: oaErr('Missing scopes: model.request.', 'invalid_request_error') }];
  const { client } = await setup(t, { script });
  await assert.rejects(client.chat(BODY), isFatal(/^OpenAI refused the request \(403\): Missing scopes: model\.request\. Check that/));
});

test('chat: a missing model (404 or code model_not_found) is fatal and names the model', async (t) => {
  const { client } = await setup(t);
  await assert.rejects(client.chat({ ...BODY, model: 'ft:gpt-4o-mini:acme::nope' }),
    isFatal(/^OpenAI can't find model ft:gpt-4o-mini:acme::nope or this key can't use it\. Check --model\.$/));
  const script = [{ status: 400, json: oaErr('The model does not exist.', 'invalid_request_error', 'model_not_found') }];
  const second = await setup(t, { script });
  await assert.rejects(second.client.chat(BODY), isFatal(/can't find model/));
  const plain404 = await setup(t, { script: [{ status: 404, text: 'Not Found' }] });
  await assert.rejects(plain404.client.chat(BODY), isFatal(/can't find model/));
});

// ---------- streams ----------

async function readAll(stream) {
  const chunks = [];
  for await (const c of stream) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks).toString('utf8');
}

test('getStream returns a readable stream of the file', async (t) => {
  const { client } = await setup(t);
  const r = await client.getStream('/files/file-result1/content');
  assert.equal(r.ok, true);
  assert.equal(r.body, null);
  assert.equal(await readAll(r.stream), 'step,train_loss,train_accuracy\n1,1.25,0.5\n2,0.75,0.75\n');
});

test('getStream: retried before the body starts; refused downloads are normal failures', async (t) => {
  const { client } = await setup(t, { refuseDownloadIds: ['file-train1'], script: [{ path: '/v1/files/file-valid1/content', status: 503, json: oaErr('busy', 'server_error') }] });
  const retried = await client.getStream('/files/file-valid1/content');
  assert.equal(retried.ok, true);
  assert.equal(retried.attempts, 2);
  await readAll(retried.stream);
  const refused = await client.getStream('/files/file-train1/content');
  assert.equal(refused.ok, false);
  assert.equal(refused.status, 400);
  assert.match(refused.error.message, /Not allowed to download/);
});

test('getStream: a dropped connection mid-body makes reading fail, with no retry', async (t) => {
  const { mock, client } = await setup(t, { dropConnectionOnDownload: 'file-train1' });
  const r = await client.getStream('/files/file-train1/content');
  assert.equal(r.ok, true);
  await assert.rejects(readAll(r.stream), (e) => e.name === 'StreamError' && e.error.type === 'network_error');
  assert.equal(mock.requests.length, 1);
});

test('getStream: a stalled body fails after the idle timeout', async (t) => {
  const script = [{ path: '/v1/files/file-train1/content', status: 200, text: 'partial', stall: true }];
  const { client } = await setup(t, { script }, { timeoutMs: 150 });
  const r = await client.getStream('/files/file-train1/content');
  assert.equal(r.ok, true);
  const started = Date.now();
  await assert.rejects(readAll(r.stream), (e) => e.name === 'StreamError' && e.error.source === 'fineport' && e.error.type === 'timeout');
  assert.ok(Date.now() - started < 2000);
});

test('getStream: a body that ends cleanly when the idle timeout aborts it (Node 18) is still a timeout', async (t) => {
  // Node 18's fetch can end an aborted body as if it were complete. Fake that
  // fetch, so the check doesn't depend on which Node version runs the test.
  const realFetch = globalThis.fetch;
  // The idle timer is unref'd and there's no real socket, so keep the process
  // alive until it fires.
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => { globalThis.fetch = realFetch; clearInterval(keepAlive); });
  globalThis.fetch = async (_url, { signal }) => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    body: new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode('partial'));
        signal.addEventListener('abort', () => c.close(), { once: true });
      },
    }),
  });
  const client = createClient({ baseUrl: 'http://127.0.0.1:9/v1', apiKey: KEY, timeoutMs: 100, maxRetries: 0, maxWaitMs: 0 });
  const r = await client.getStream('/files/file-train1/content');
  await assert.rejects(readAll(r.stream), (e) => e.name === 'StreamError' && e.error.type === 'timeout');
});

// ---------- host guard ----------

test('host guard: OpenAI over https and localhost are accepted', () => {
  for (const baseUrl of ['https://api.openai.com/v1', 'https://eu.api.openai.com/v1', 'http://localhost:8080/v1', 'http://127.0.0.1:1/v1', 'http://[::1]:1/v1']) {
    assert.doesNotThrow(() => createClient({ baseUrl, apiKey: KEY, timeoutMs: 1000, maxRetries: 0, maxWaitMs: 0 }), baseUrl);
  }
});

test('host guard: anything else is refused before any request', () => {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (...args) => { calls.push(args); return realFetch(...args); };
  try {
    const refused = [
      ['https://api.openai.com.evil.example/v1', 'api.openai.com.evil.example'],
      ['https://proxy.example.com/v1', 'proxy.example.com'],
      ['http://api.openai.com/v1', 'http://api.openai.com'],
      ['https://evilapi.openai.com/v1', 'evilapi.openai.com'],
      ['https://127.0.0.2/v1', '127.0.0.2'],
      ['ftp://localhost/v1', 'ftp://localhost'],
      ['not a url', 'not a url'],
    ];
    for (const [baseUrl, shown] of refused) {
      assert.throws(() => createClient({ baseUrl, apiKey: KEY, timeoutMs: 1000, maxRetries: 0, maxWaitMs: 0 }), (e) => {
        assert.ok(e instanceof FatalApiError, baseUrl);
        assert.ok(e.message.startsWith('Refusing to send your OpenAI key to ') && e.message.includes(shown), e.message);
        assert.ok(!e.message.includes(KEY));
        return true;
      });
    }
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(calls, []);
});

test('an empty key is refused', () => {
  assert.throws(() => createClient({ baseUrl: 'https://api.openai.com/v1', apiKey: '', timeoutMs: 1000, maxRetries: 0, maxWaitMs: 0 }), FatalApiError);
});

// ---------- the key never leaks ----------

test('the key never appears in a thrown error, a returned error, a returned body or String(error)', async (t) => {
  const echo = `bad key ${KEY} and another sk-abcdefgh12345678`;
  const nested = { error: { message: echo, type: 'invalid_request_error', param: null, code: null }, debug: { header: `Bearer ${KEY}` } };
  const scenarios = [
    { script: [{ status: 400, json: nested }] },
    { script: [{ status: 500, json: nested }] },
    { script: [{ status: 502, text: `<html>${KEY}</html>` }] },
    { script: [{ status: 429, json: nested, headers: { 'retry-after': '9999' } }] },
    { script: [{ status: 403, json: nested }] },
    { script: [{ status: 429, json: { error: { message: echo, type: 'insufficient_quota', code: null } } }] },
    { script: [{ status: 404, json: nested }] },
    { unauthorized: true },
    { script: [{ drop: true }] },
    { script: [{ status: 200, json: {}, delayMs: 500 }] },
  ];
  for (const opts of scenarios) {
    const { client } = await setup(t, opts, { maxRetries: 0, timeoutMs: 100 });
    let outcome;
    try {
      outcome = await client.chat(BODY);
    } catch (e) {
      outcome = e;
      for (const text of [e.message, String(e), e.stack, JSON.stringify(e.error)]) {
        assert.ok(!text.includes(KEY), `${JSON.stringify(opts)}: ${text}`);
        assert.ok(!text.includes('sk-abcdefgh12345678'));
      }
    }
    const all = JSON.stringify(outcome) + String(outcome?.error?.message ?? '');
    assert.ok(!all.includes(KEY), `${JSON.stringify(opts)}: ${all}`);
    assert.ok(!all.includes('sk-abcdefgh12345678'), all);
  }
});

test('a successful body is kept exactly, even if it contains something key-like', async (t) => {
  const answer = { id: 'x', object: 'chat.completion', choices: [{ message: { content: 'sk-notakeyjustText123' } }] };
  const { client } = await setup(t, { script: [{ status: 200, json: answer }] });
  assert.deepEqual((await client.chat(BODY)).body, answer);
});

test('text from OpenAI in a fatal message is shown with control characters escaped', async (t) => {
  const script = [{ status: 403, json: oaErr(`no${ESC}[2Jaccess`, 'invalid_request_error') }];
  const { client } = await setup(t, { script });
  const e = await client.chat(BODY).catch((err) => err);
  assert.ok(e.message.includes('no\\u001b[2Jaccess'), e.message);
  assert.ok(!e.message.includes(ESC));
  assert.equal(e.error.message, `no${ESC}[2Jaccess`, 'the error object keeps the raw (redacted) message for the record');
});

test('redact: the exact key, and anything shaped like an OpenAI key', () => {
  assert.equal(redact(`a ${KEY} b`, [KEY]), 'a sk-*** b');
  assert.equal(redact('x sk-abcdefgh y sk-proj-1234_5678-abcd z'), 'x sk-*** y sk-*** z');
  assert.equal(redact('sk-short'), 'sk-short', 'fewer than 8 characters after sk- is left alone');
  assert.equal(redact('key=weird-non-sk-key!', ['weird-non-sk-key']), 'key=sk-***!');
  assert.equal(redact('nothing here', ['']), 'nothing here', 'an empty secret is ignored');
});

// ---------- onRetry, abort and the shared pause (FIN-12) ----------

test('onRetry is called before each retry wait with attempt, wait, status and type', async (t) => {
  const script = [
    { status: 503, json: oaErr('busy', 'server_error') },
    { status: 429, json: oaErr('slow', 'requests', 'rate_limit_exceeded'), headers: { 'retry-after': '3' } },
  ];
  const { client } = await setup(t, { script });
  const calls = [];
  assert.equal((await client.chat(BODY, { onRetry: (info) => calls.push(info) })).ok, true);
  assert.deepEqual(calls, [
    { attempt: 1, waitMs: 1000, status: 503, type: 'server_error' },
    { attempt: 2, waitMs: 3000, status: 429, type: 'requests' },
  ]);
});

test('onRetry reports network errors and timeouts too', async (t) => {
  const { client } = await setup(t, { script: [{ drop: true }] });
  const calls = [];
  await client.chat(BODY, { onRetry: (info) => calls.push(info) });
  assert.deepEqual(calls, [{ attempt: 1, waitMs: 1000, status: null, type: 'network_error' }]);
});

test('an aborted signal makes a request waiting to retry give up with AbortedError (real sleep)', async (t) => {
  const mock = await createMock({ serverErrorTimes: 5 });
  t.after(() => mock.close());
  const client = createClient({ baseUrl: mock.baseUrl, apiKey: KEY, timeoutMs: 2000, maxRetries: 6, maxWaitMs: 300_000, random: () => 0 });
  const controller = new AbortController();
  const run = client.chat(BODY, { signal: controller.signal, onRetry: () => setTimeout(() => controller.abort(), 20) });
  const started = Date.now();
  await assert.rejects(run, AbortedError);
  assert.ok(Date.now() - started < 500, 'did not wait out the 1s backoff');
  assert.equal(chatCalls(mock), 1);
});

test('an abort never cuts off a request already sent', async (t) => {
  const { client } = await setup(t, { script: [{ status: 200, delayMs: 150, json: { id: 'x', object: 'chat.completion', choices: [] } }] });
  const controller = new AbortController();
  const run = client.chat(BODY, { signal: controller.signal });
  setTimeout(() => controller.abort(), 30);
  const r = await run;
  assert.equal(r.ok, true);
  assert.equal(r.body.id, 'x');
});

test('a server wait pauses later requests to the same endpoint group only', async (t) => {
  const script = [{ status: 429, json: oaErr('slow', 'requests'), headers: { 'retry-after': '20' } }];
  const { client, sleeps } = await setup(t, { script }, { maxRetries: 0 });
  assert.equal((await client.chat(BODY)).ok, false, 'no retries left, so it fails, but the pause is recorded');
  assert.deepEqual(sleeps, []);
  assert.equal((await client.getJson('/files')).ok, true);
  assert.deepEqual(sleeps, [], 'files are not paused by a chat rate limit');
  assert.equal((await client.chat(BODY)).ok, true);
  assert.deepEqual(sleeps, [20_000], 'the next chat request waits for the pause');
});

test('backoff after a 5xx (no server wait) does not pause other requests', async (t) => {
  const { client, sleeps } = await setup(t, { serverErrorTimes: 1 }, { maxRetries: 0 });
  await client.chat(BODY);
  await client.chat(BODY);
  assert.deepEqual(sleeps, []);
});

test('a wait longer than --max-wait does not pause other requests', async (t) => {
  const script = [{ status: 429, json: oaErr('slow', 'requests'), headers: { 'retry-after': '600' } }];
  const { client, sleeps } = await setup(t, { script });
  assert.equal((await client.chat(BODY)).error.type, 'retry_wait_too_long');
  assert.equal((await client.chat(BODY)).ok, true);
  assert.deepEqual(sleeps, []);
});

test('a request waiting for a shared pause also gives up when the signal aborts', async (t) => {
  const script = [{ status: 429, json: oaErr('slow', 'requests'), headers: { 'retry-after': '20' } }];
  const { client } = await setup(t, { script }, { maxRetries: 0, sleep: (ms, signal) => new Promise((resolve) => { const tm = setTimeout(resolve, ms); signal?.addEventListener('abort', () => clearTimeout(tm)); }) });
  await client.chat(BODY);
  const controller = new AbortController();
  const run = client.chat(BODY, { signal: controller.signal });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(run, AbortedError);
});
