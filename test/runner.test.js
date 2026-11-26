import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runAll } from '../src/runner.js';
import { createClient } from '../src/openai-client.js';
import { FatalApiError, AbortedError } from '../src/errors.js';
import { createMock, MOCK_MODEL } from './mock-openai.js';

const KEY = 'sk-proj-TESTKEY1234567890abcdefXYZ';
const range = (n) => Array.from({ length: n }, (_, i) => i);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const body = (i) => ({ model: MOCK_MODEL, messages: [{ role: 'user', content: `prompt ${i}` }] });

/** Resolves after `ms`, or rejects with AbortedError when `signal` aborts (like a client retry wait). */
function abortableWait(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(timer); reject(new AbortedError()); }, { once: true });
  });
}

async function mockClient(t, mockOptions = {}, clientOptions = {}) {
  const mock = await createMock(mockOptions);
  t.after(() => mock.close());
  const client = createClient({ baseUrl: mock.baseUrl, apiKey: KEY, timeoutMs: 5000, maxRetries: 6, maxWaitMs: 300_000, random: () => 0, ...clientOptions });
  return { mock, client };
}

// ---------- concurrency ----------

test('concurrency 4 against the mock (slowMs 50): never more than 4 in flight, all complete', async (t) => {
  const { mock, client } = await mockClient(t, { slowMs: 50 });
  const results = [];
  const summary = await runAll(range(20), {
    concurrency: 4,
    worker: (i, { signal }) => client.chat(body(i), { signal }),
    onResult: (r, i) => { results.push([i, r.ok]); },
  });
  assert.deepEqual(summary, { completed: 20, abandoned: 0, notStarted: 0, interrupted: false });
  assert.equal(results.length, 20);
  assert.ok(results.every(([, ok]) => ok));
  assert.deepEqual(results.map(([i]) => i).sort((a, b) => a - b), range(20));
  assert.ok(mock.maxInFlight <= 4, `maxInFlight ${mock.maxInFlight}`);
  assert.equal(mock.maxInFlight, 4);
});

test('fewer items than workers, and no items at all', async () => {
  const seen = [];
  assert.deepEqual(await runAll([1, 2], { concurrency: 8, worker: async (i) => i * 10, onResult: (r) => { seen.push(r); } }),
    { completed: 2, abandoned: 0, notStarted: 0, interrupted: false });
  assert.deepEqual(seen.sort(), [10, 20]);
  assert.deepEqual(await runAll([], { concurrency: 4, worker: async () => { throw new Error('never'); }, onResult: () => {} }),
    { completed: 0, abandoned: 0, notStarted: 0, interrupted: false });
});

test('a result is passed to onResult (and awaited) before that worker takes its next item', async () => {
  const log = [];
  await runAll([1, 2, 3], {
    concurrency: 1,
    worker: async (i) => { log.push(`start ${i}`); return i; },
    onResult: async (i) => { await delay(10); log.push(`saved ${i}`); },
  });
  assert.deepEqual(log, ['start 1', 'saved 1', 'start 2', 'saved 2', 'start 3', 'saved 3']);
});

// ---------- fatal errors ----------

test('a fatal error: no new items start, in-flight results still reach onResult, then it is rethrown', async () => {
  const started = [];
  const saved = [];
  let fatalAt = null;
  const run = runAll(range(20), {
    concurrency: 4,
    worker: async (i) => {
      started.push(i);
      if (i === 5) {
        await delay(5);
        fatalAt = started.length;
        throw new FatalApiError('Your OpenAI account is out of credit.');
      }
      await delay(i >= 4 ? 30 : 1); // items 4, 6, 7 are still in flight when 5 fails
      return i;
    },
    onResult: (i) => { saved.push(i); },
  });
  await assert.rejects(run, (e) => e instanceof FatalApiError && /out of credit/.test(e.message));
  assert.equal(started.length, fatalAt, 'nothing started after the fatal error');
  for (const i of started.filter((x) => x !== 5)) assert.ok(saved.includes(i), `in-flight item ${i} was saved`);
  assert.ok(!saved.includes(5));
});

test('a fatal error from the client stops a request waiting to retry, which writes no record', async (t) => {
  // Two identical prompts at once: whichever arrives first gets a 503 and
  // waits 1s to retry; the other gets a billing 429 100 ms later.
  const script = [
    { status: 503, json: { error: { message: 'busy', type: 'server_error', param: null, code: null } } },
    { status: 429, delayMs: 100, json: { error: { message: 'You exceeded your current quota.', type: 'insufficient_quota', param: null, code: 'insufficient_quota' } } },
  ];
  const { mock, client } = await mockClient(t, { script });
  const saved = [];
  const started = Date.now();
  await assert.rejects(runAll([1, 2], {
    concurrency: 2,
    worker: (i, { signal }) => client.chat(body(1), { signal }),
    onResult: (r) => { saved.push(r); },
  }), FatalApiError);
  assert.ok(Date.now() - started < 900, 'did not wait out the 1s retry');
  assert.deepEqual(saved, [], 'the abandoned prompt is not recorded');
  assert.equal(mock.requests.length, 2, 'no retry was sent');
});

test('an unexpected error from a worker or from onResult also stops the run and is rethrown', async () => {
  await assert.rejects(runAll(range(5), { concurrency: 2, worker: async (i) => { if (i === 1) throw new TypeError('bug'); return i; }, onResult: () => {} }), TypeError);
  let calls = 0;
  await assert.rejects(runAll(range(10), {
    concurrency: 1, worker: async (i) => i, onResult: () => { calls++; if (calls === 3) throw new Error('disk full'); },
  }), /disk full/);
  assert.equal(calls, 3);
});

test('AbortedError when nothing is stopping is treated as a bug, not as abandoned', async () => {
  await assert.rejects(runAll([1], { concurrency: 1, worker: async () => { throw new AbortedError(); }, onResult: () => {} }), AbortedError);
});

// ---------- Ctrl-C (signal) ----------

test('Ctrl-C: no new items, in-flight results saved, waiting items abandoned, resolves as interrupted', async () => {
  const controller = new AbortController();
  const started = [];
  const saved = [];
  const run = runAll(range(20), {
    concurrency: 3,
    worker: async (i, { signal }) => {
      started.push(i);
      if (i === 1) return abortableWait(5000, signal); // waiting to retry
      await delay(40); // on the wire
      return i;
    },
    onResult: (i) => { saved.push(i); },
    signal: controller.signal,
  });
  await delay(10);
  controller.abort();
  const summary = await run;
  assert.deepEqual(started.sort(), [0, 1, 2]);
  assert.deepEqual(saved.sort(), [0, 2]);
  assert.deepEqual(summary, { completed: 2, abandoned: 1, notStarted: 17, interrupted: true });
});

test('Ctrl-C with the real client: a request waiting to retry gives up at once', async (t) => {
  const script = [{ status: 503, json: { error: { message: 'busy', type: 'server_error', param: null, code: null } } }];
  const { mock, client } = await mockClient(t, { script });
  const controller = new AbortController();
  const saved = [];
  const run = runAll([1], { concurrency: 1, worker: (i, { signal }) => client.chat(body(i), { signal }), onResult: (r) => { saved.push(r); }, signal: controller.signal });
  await delay(100);
  const before = Date.now();
  controller.abort();
  assert.deepEqual(await run, { completed: 0, abandoned: 1, notStarted: 0, interrupted: true });
  assert.ok(Date.now() - before < 200);
  assert.deepEqual(saved, []);
  assert.equal(mock.requests.length, 1);
});

test('a signal already aborted starts nothing', async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  const summary = await runAll(range(3), { concurrency: 2, worker: async () => { calls++; }, onResult: () => {}, signal: controller.signal });
  assert.equal(calls, 0);
  assert.deepEqual(summary, { completed: 0, abandoned: 0, notStarted: 3, interrupted: true });
});

// ---------- shared rate-limit pause ----------

test('one 429 with retry-after pauses every worker: no request goes out before the wait ends', async (t) => {
  const script = [{ status: 429, headers: { 'retry-after': '1' }, json: { error: { message: 'Rate limit reached.', type: 'requests', param: null, code: 'rate_limit_exceeded' } } }];
  const { mock, client } = await mockClient(t, { script, slowMs: 100 });
  const results = [];
  await runAll(range(12), {
    concurrency: 4,
    worker: (i, { signal }) => client.chat(body(i), { signal }),
    onResult: (r) => { results.push(r); },
  });
  assert.equal(results.length, 12);
  assert.ok(results.every((r) => r.ok));
  // The first request (in arrival order) got the 429. The first four went out
  // before it came back; every request after them must wait out the 1s pause.
  const times = mock.requests.map((r) => r.at);
  assert.equal(times.length, 13, '12 prompts plus the one retry');
  const t0 = times[0];
  const early = times.slice(4).filter((at) => at - t0 < 950);
  assert.deepEqual(early, [], `requests sent during the pause, ms after the 429: ${early.map((at) => at - t0)}`);
});
