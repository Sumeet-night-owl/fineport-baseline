// Key safety (FIN-15): "your key never leaves your machine except to OpenAI,
// and it's never saved". Every scenario runs the real CLI against the mock
// with a distinctive fake key, then checks:
// - no file in the output folder (leftovers included) contains the key;
// - stdout and stderr don't contain it, nor any prompt, answer, reference or
//   metadata text;
// - every request carried the key in the Authorization header and nowhere
//   else (URL, query string, other headers, body).
// Plus a static guard over src/ and bin/.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createMock, MOCK_MODEL } from './mock-openai.js';
import { tempRoot, runCli, OFFLINE, whenLines } from './helpers/cli.js';
import { readTree } from './helpers/read-tree.js';
import { leakFinder } from './helpers/leaks.js';

const KEY = 'sk-test-SECRET-1234567890';
const SECRET = 'SECRET-1234567890';
const MARKERS = {
  prompt: 'PROMPT-MARKER-7f3a9c',
  system: 'SYSTEM-MARKER-41d2e8',
  reference: 'REFERENCE-MARKER-b55e01',
  metadata: 'METADATA-MARKER-90ac3f',
  answer: 'ANSWER-MARKER-2c8e17',
};
const POSIX = process.platform !== 'win32';
const { fresh } = tempRoot('fineport-keysafety-');

/** A prompts file whose every text field carries a marker. */
function writePrompts(dir, count = 6, extra = '') {
  const lines = Array.from({ length: count }, (_, i) => (i % 2 === 0
    ? { id: `k${i + 1}`, metadata: { note: MARKERS.metadata }, messages: [{ role: 'user', content: `${MARKERS.prompt} ${i + 1}${extra}` }, { role: 'assistant', content: MARKERS.reference }] }
    : { id: `k${i + 1}`, prompt: `${MARKERS.prompt} simple ${i + 1}${extra}` }));
  const path = join(dir, 'prompts.jsonl');
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const system = join(dir, 'system.txt');
  writeFileSync(system, `${MARKERS.system}\n`);
  return { path, system };
}

const mocks = [];
async function mockFor(t, options = {}) {
  const mock = await createMock({ expectKey: KEY, answerMarker: MARKERS.answer, ...options });
  t.after(() => mock.close());
  mocks.push(mock);
  return mock;
}

/** Run the CLI with the fake key and nothing else from the developer's environment. */
const run = (args, { mock, env = {}, onSpawn } = {}) => runCli(args, { mock, env: { OPENAI_API_KEY: KEY, ...env }, onSpawn });
const baseArgs = (p, out, more = []) => ['--model', MOCK_MODEL, '--prompts', p.path, '--system', p.system, '--out', out, '--repeat', '0', ...more];

/** The three checks every scenario ends with. */
const leakIn = leakFinder(SECRET);

function assertNoLeaks(name, r, out, usedMocks, { expectFiles = true } = {}) {
  const files = readTree(out);
  if (expectFiles) assert.ok(files.length > 0, `${name}: the output folder has files to check`);
  for (const f of files) {
    const form = leakIn(f.content);
    assert.equal(form, null, `${name}: key (${form}) found in ${f.path}`);
  }

  for (const [stream, text] of [['stdout', r.stdout], ['stderr', r.stderr]]) {
    const form = leakIn(text);
    assert.equal(form, null, `${name}: key (${form}) in ${stream}`);
    for (const [kind, marker] of Object.entries(MARKERS)) assert.ok(!text.includes(marker), `${name}: ${kind} text in ${stream}`);
  }

  for (const mock of usedMocks) {
    for (const q of mock.requests) {
      assert.equal(q.authIsKey, true, `${name}: ${q.method} ${q.path} didn't carry the key in Authorization`);
      const form = leakIn(JSON.stringify({ url: q.rawUrl, query: q.query, headers: q.headers, body: q.rawBody }));
      assert.equal(form, null, `${name}: key (${form}) outside the Authorization header in ${q.method} ${q.path}`);
    }
  }
}

// ---------- the ticket's scenarios ----------

test('1. happy path', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const mock = await mockFor(t);
  const r = await run(baseArgs(writePrompts(dir), out), { mock });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(mock.requests.length >= 6);
  assertNoLeaks('happy path', r, out, [mock]);
});

test('2. some prompts return 400', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const mock = await mockFor(t, { badRequestMarker: ' 3' });
  const r = await run(baseArgs(writePrompts(dir), out), { mock });
  assert.equal(r.status, 1, r.stderr);
  assertNoLeaks('400s', r, out, [mock]);
});

test('3. 401 (fatal): the mock echoes a masked key, which still never appears', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const mock = await mockFor(t, { unauthorized: true });
  const r = await run(baseArgs(writePrompts(dir), out), { mock });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Your OpenAI key was rejected \(401\)/);
  assertNoLeaks('401', r, out, [mock]);
});

test('4. insufficient_quota (fatal)', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const mock = await mockFor(t, { insufficientQuota: true });
  const r = await run(baseArgs(writePrompts(dir), out), { mock });
  assert.equal(r.status, 2);
  assertNoLeaks('insufficient_quota', r, out, [mock]);
});

test('5. Ctrl-C mid-run', { skip: !POSIX && 'POSIX signals' }, async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const mock = await mockFor(t, { slowMs: 150 });
  let stop;
  const r = await run(baseArgs(writePrompts(dir, 30), out, ['--concurrency', '2']), {
    mock,
    onSpawn: (child) => { stop = whenLines(join(out, 'answers.jsonl'), 2, () => child.kill('SIGINT')); },
  });
  stop();
  assert.equal(r.status, 130, r.stderr);
  assertNoLeaks('Ctrl-C', r, out, [mock]);
});

test('6. downloads (FIN-17): training refused with the key echoed, a stalled download, a dropped one', async (t) => {
  const dir = fresh();
  const p = writePrompts(dir);
  const out = join(dir, 'out');
  const echo = { error: { message: `Not allowed to download files of purpose: fine-tune (key ${KEY})`, type: 'invalid_request_error', param: null, code: null } };
  const mock = await mockFor(t, {
    dropConnectionOnDownload: 'file-result1',
    script: [
      { path: '/v1/files/file-train1/content', status: 400, json: echo },
      { path: '/v1/files/file-valid1/content', text: 'partial', stall: true },
    ],
  });
  const r = await run(baseArgs(p, out, ['--timeout', '5']), { mock });
  assert.equal(r.status, 0, r.stderr);
  const files = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')).fine_tune.files;
  assert.deepEqual(files.map((f) => [f.kind, f.status, f.error?.type]), [
    ['training', 'refused', 'invalid_request_error'], ['validation', 'failed', 'timeout'], ['result', 'failed', 'network_error'],
  ]);
  assert.match(files[0].reason, /sk-\*\*\*/, 'the echoed key is redacted in the manifest');
  assertNoLeaks('downloads', r, out, [mock]);
});

test('7. OPENAI_BASE_URL pointing at a fake proxy: the proxy gets nothing, and the warning is printed', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const mock = await mockFor(t);
  const proxy = await mockFor(t);
  const r = await run(baseArgs(writePrompts(dir), out), { mock, env: { OPENAI_BASE_URL: proxy.baseUrl } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(proxy.requests.length, 0, 'the proxy received no requests');
  assert.ok(mock.requests.length >= 6);
  assert.match(r.stderr, /Warning: OPENAI_BASE_URL is set but ignored/);
  assertNoLeaks('OPENAI_BASE_URL', r, out, [mock]);
});

test('8. --repeat 5: the key never reaches repeats.jsonl', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const mock = await mockFor(t);
  const r = await run([...baseArgs(writePrompts(dir), out).slice(0, -2), '--repeat', '5'], { mock });
  assert.equal(r.status, 0, r.stderr);
  const names = readTree(out).map((f) => f.path);
  assert.ok(names.includes('repeats.jsonl'), names.join(', '));
  assertNoLeaks('--repeat 5', r, out, [mock]);
});

// ---------- more ways the key could leak ----------

test('a server that echoes the full key in error bodies: redacted everywhere', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const echo = (status, extra = {}) => ({
    status,
    json: { error: { message: `Bad key ${KEY} (Authorization: Bearer ${KEY})`, type: 'invalid_request_error', param: null, code: null }, debug: { authorization: `Bearer ${KEY}`, key: KEY } },
    ...extra,
  });
  const script = [
    echo(400), echo(422),
    echo(500), echo(500), // retried, then fails
    { status: 502, text: `<html>upstream said ${KEY}</html>` },
    echo(429, { headers: { 'retry-after': '9999' } }),
  ];
  const mock = await mockFor(t, { script });
  const r = await run(baseArgs(writePrompts(dir), out, ['--max-retries', '1', '--concurrency', '1']), { mock });
  assert.equal(r.status, 1, r.stderr);
  assertNoLeaks('echoed key', r, out, [mock]);
});

test('a 403 that echoes the key: the fatal message is redacted', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const script = [{ status: 403, json: { error: { message: `Key ${KEY} lacks model.request`, type: 'invalid_request_error', param: null, code: null } } }];
  const mock = await mockFor(t, { script });
  const r = await run(baseArgs(writePrompts(dir), out), { mock });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /sk-\*\*\*/);
  assertNoLeaks('403 echo', r, out, [mock]);
});

test('network errors: nothing listening', async () => {
  const dir = fresh();
  const out = join(dir, 'out');
  const r = await run(baseArgs(writePrompts(dir), out, ['--max-retries', '0']), { env: { FINEPORT_TEST_BASE_URL: OFFLINE } });
  assert.equal(r.status, 1, r.stderr);
  assertNoLeaks('network errors', r, out, []);
});

test('a refused resume', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const p = writePrompts(dir);
  assert.equal((await run(baseArgs(p, out, ['--seed', '1']), { mock: await mockFor(t) })).status, 0);
  const mock = await mockFor(t);
  const r = await run(baseArgs(p, out), { mock });
  assert.equal(r.status, 2);
  assert.equal(mock.requests.length, 0);
  assertNoLeaks('refused resume', r, out, [mock]);
});

test('a hard crash mid-run: leftovers included', { skip: !POSIX && 'POSIX signals' }, async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const mock = await mockFor(t, { slowMs: 150 });
  let stop;
  const r = await run(baseArgs(writePrompts(dir, 30), out, ['--concurrency', '2']), {
    mock,
    onSpawn: (child) => { stop = whenLines(join(out, 'answers.jsonl'), 2, () => child.kill('SIGKILL')); },
  });
  stop();
  assert.equal(r.signal, 'SIGKILL');
  writeFileSync(join(out, 'answers.jsonl.tmp'), 'leftover from a crash\n'); // as if killed mid-compaction
  assertNoLeaks('SIGKILL', r, out, [mock]);
});

test('a fatal error during the repeat sample', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const p = writePrompts(dir);
  assert.equal((await run(baseArgs(p, out), { mock: await mockFor(t) })).status, 0);
  const mock = await mockFor(t, { insufficientQuota: true });
  const r = await run([...baseArgs(p, out).slice(0, -2), '--repeat', '5'], { mock });
  assert.equal(r.status, 2);
  assertNoLeaks('fatal during repeats', r, out, [mock]);
});

test('the checks themselves catch a leak (so a pass means something)', () => {
  const dir = fresh();
  mkdirSync(join(dir, 'nested'));
  writeFileSync(join(dir, 'nested', 'x.part'), `oops ${KEY}`);
  assert.throws(() => assertNoLeaks('self-check', { stdout: '', stderr: '' }, dir, []), /key \(text\) found in nested[/\\]x\.part/);
  assert.throws(() => assertNoLeaks('self-check', { stdout: '', stderr: `${MARKERS.answer}` }, fresh(), [], { expectFiles: false }), /answer text in stderr/);
  const fakeMock = { requests: [{ method: 'POST', path: '/v1/x', rawUrl: `/v1/x?key=${KEY}`, query: {}, headers: {}, rawBody: '', authIsKey: true }] };
  assert.throws(() => assertNoLeaks('self-check', { stdout: '', stderr: '' }, fresh(), [fakeMock], { expectFiles: false }), /outside the Authorization header/);
  assert.throws(() => assertNoLeaks('self-check', { stdout: '', stderr: '' }, fresh(), [{ requests: [{ ...fakeMock.requests[0], rawUrl: '/v1/x', authIsKey: false }] }], { expectFiles: false }), /didn't carry the key/);
});

// ---------- static guard over src/ and bin/ ----------

const root = new URL('..', import.meta.url);
function sources() {
  const out = [];
  for (const dir of ['src', 'bin']) {
    for (const name of readdirSync(new URL(`${dir}/`, root))) {
      if (!name.endsWith('.js')) continue;
      const text = readFileSync(new URL(`${dir}/${name}`, root), 'utf8');
      // Code only: block comments and whole-line // comments removed.
      const code = text.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map((l) => (/^\s*\/\//.test(l) ? '' : l)).join('\n');
      out.push({ file: `${dir}/${name}`, code });
    }
  }
  return out;
}
const matches = (re) => sources().flatMap(({ file, code }) => code.split('\n').flatMap((line, i) => (re.test(line) ? [`${file}:${i + 1}: ${line.trim()}`] : [])));

test('static: no console output at all, and never the environment as a whole', () => {
  assert.deepEqual(matches(/\bconsole\./), [], 'output goes through process.stderr.write');
  assert.deepEqual(matches(/(console\.\w+|JSON\.stringify|util\.inspect|inspect)\(\s*process\.env/), []);
});

test('static: process.env is used only in the bin, in exactly two places', () => {
  const uses = matches(/process\.env/);
  assert.equal(uses.length, 2, uses.join('\n'));
  assert.ok(uses.every((u) => u.startsWith('bin/fineport-baseline.js:')), uses.join('\n'));
  assert.ok(uses.some((u) => u.includes('parseConfig(process.argv.slice(2), process.env)')));
  assert.ok(uses.some((u) => u.includes('apiKey: process.env.OPENAI_API_KEY.trim(),')));
});

test('static: the key is read once for its value (the bin) and once to check it is set (config)', () => {
  const reads = matches(/\benv\.OPENAI_API_KEY\b/);
  assert.equal(reads.length, 2, reads.join('\n'));
  assert.ok(reads.some((u) => u.startsWith('bin/fineport-baseline.js:') && u.includes('apiKey: process.env.OPENAI_API_KEY.trim(),')), reads.join('\n'));
  assert.ok(reads.some((u) => u.startsWith('src/config.js:') && u.includes('if (!env.OPENAI_API_KEY?.trim()) return { ok: false, message: missingKeyMessage')), reads.join('\n'));
  assert.deepEqual(matches(/\[\s*['"`]OPENAI_API_KEY['"`]\s*\]|\{[^}]*\bOPENAI_API_KEY\b[^}]*\}\s*=/), [], 'no bracket access or destructuring');
});

test('static: OPENAI_BASE_URL is only read to print the ignore warning, never to build a URL', () => {
  // Every code use of the name, ignoring mentions inside string literals (messages).
  const reads = matches(/\bOPENAI_BASE_URL\b/).filter((u) => !/['"`][^'"`]*OPENAI_BASE_URL[^'"`]*['"`]/.test(u.split(': ').slice(1).join(': ')));
  assert.equal(reads.length, 1, reads.join('\n'));
  assert.match(reads[0], /^src\/config\.js:\d+: if \(env\.OPENAI_BASE_URL\) \{$/);
  const config = readFileSync(new URL('src/config.js', root), 'utf8');
  const at = config.indexOf('if (env.OPENAI_BASE_URL) {');
  assert.match(config.slice(at, at + 300), /^if \(env\.OPENAI_BASE_URL\) \{\n\s+warnings\.push\("OPENAI_BASE_URL is set but ignored/);
});

test('the checks catch the key base64-, base64url- or hex-encoded, wherever it sits in the encoded data', () => {
  const quiet = { stdout: '', stderr: '' };
  // Every alignment: 0-5 characters before the key shift where it falls in a 3-byte group.
  for (const prefix of ['', 'a', 'ab', 'abc', 'user:', 'Basic:']) {
    const b64 = Buffer.from(`${prefix}${KEY}`).toString('base64');
    const b64url = Buffer.from(`${prefix}${KEY}`).toString('base64url');
    assert.throws(() => assertNoLeaks('b64', { stdout: '', stderr: `Authorization: Basic ${b64}` }, fresh(), [], { expectFiles: false }), /key \(base64 \(from char \d\)\) in stderr/, `prefix "${prefix}"`);
    const dir = fresh();
    writeFileSync(join(dir, 'log.txt'), `token=${b64url}`);
    assert.throws(() => assertNoLeaks('b64url', quiet, dir, []), /key \(base64(url)? \(from char \d\)\) found in log\.txt/, `prefix "${prefix}"`);
    const request = { method: 'POST', path: '/v1/x', rawUrl: '/v1/x', query: {}, headers: {}, rawBody: JSON.stringify({ blob: b64 }), authIsKey: true };
    assert.throws(() => assertNoLeaks('b64 body', quiet, fresh(), [{ requests: [request] }], { expectFiles: false }), /outside the Authorization header/, `prefix "${prefix}"`);
  }
  const hex = Buffer.from(KEY).toString('hex');
  const printed = `<Buffer ${hex.match(/../g).join(' ')}>`;
  assert.throws(() => assertNoLeaks('hex', { stdout: printed, stderr: '' }, fresh(), [], { expectFiles: false }), /key \(hex, spaced\) in stdout/);
  assert.throws(() => assertNoLeaks('HEX', { stdout: hex.toUpperCase(), stderr: '' }, fresh(), [], { expectFiles: false }), /key \(hex\) in stdout/);
  // And no false alarm on the key's harmless neighbours.
  assert.doesNotThrow(() => assertNoLeaks('clean', { stdout: Buffer.from('sk-***').toString('base64'), stderr: 'sk-*** redacted' }, fresh(), [], { expectFiles: false }));
});

test('the fine-tuning lookup (FIN-16): 401 and 403 that echo the key, then a files list', async (t) => {
  const dir = fresh();
  const p = writePrompts(dir);
  const echo = (status) => ({ path: '/v1/fine_tuning/jobs', status, json: { error: { message: `Key ${KEY} is missing scopes: api.fine_tuning.jobs.read`, type: 'invalid_request_error', param: null, code: 'missing_scope' } } });
  for (const [name, options] of [['401', { script: [echo(401)] }], ['403', { script: [echo(403)] }], ['not found', { noJob: true }]]) {
    const out = join(dir, `out-${name.replace(/\s/g, '-')}`);
    const mock = await mockFor(t, options);
    const r = await run([...baseArgs(p, out).slice(0, -2), '--repeat', '0'], { mock });
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
    assert.ok(mock.requests.some((q) => q.path.startsWith('/v1/fine_tuning')), `${name}: the lookup ran`);
    assertNoLeaks(`lookup ${name}`, r, out, [mock]);
  }
});

// ---------- inventory (FIN-28) ----------

const FILENAME_MARKER = 'FILENAME-MARKER-6d0b44';

test('inventory: happy path, --json, and a filename that never reaches the terminal', async (t) => {
  const dir = fresh();
  const mock = await mockFor(t, { jobsPerPage: 2, fileNamePrefix: `${FILENAME_MARKER}-`, extraModels: ['ft:gpt-4.1-2025-04-14:other::zzz'] });
  const out = join(dir, 'inv');
  const r = await run(['inventory', '--out', out], { mock });
  assert.equal(r.status, 0, r.stderr);
  assertNoLeaks('inventory', r, out, [mock]);
  assert.ok(!r.stderr.includes(FILENAME_MARKER), 'filenames stay off the terminal');
  assert.ok(readFileSync(join(out, 'inventory.json'), 'utf8').includes(FILENAME_MARKER), 'filenames are saved');

  const json = await run(['inventory', '--out', join(dir, 'inv-json'), '--json'], { mock });
  assert.equal(json.status, 0, json.stderr);
  assertNoLeaks('inventory --json', json, join(dir, 'inv-json'), [mock]);
  assert.ok(!json.stderr.includes(FILENAME_MARKER));
});

test('inventory: 401 and 403 that echo the key on jobs, models and file details are redacted everywhere', async (t) => {
  const dir = fresh();
  const echo = (path, status) => ({ path, status, json: { error: { message: `Key ${KEY} is missing scopes: api.x.read`, type: 'invalid_request_error', param: null, code: null } } });
  const cases = [
    ['jobs 401', [echo('/v1/fine_tuning/jobs', 401)]],
    ['jobs 403', [echo('/v1/fine_tuning/jobs', 403)]],
    ['models 401', [echo('/v1/models', 401)]],
    ['file 403', [echo('/v1/files/file-train1', 403)]],
    ['file 401 and models 403', [echo('/v1/files/file-train1', 401), echo('/v1/models', 403)]],
  ];
  for (const [name, script] of cases) {
    const mock = await mockFor(t, { jobsPerPage: 1, script });
    const out = join(dir, `inv-${name.replace(/\W+/g, '-')}`);
    const r = await run(['inventory', '--out', out], { mock });
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
    assert.match(r.stderr, /Warning: /, name);
    assertNoLeaks(`inventory ${name}`, r, out, [mock]);
  }
});

test('inventory: every endpoint refuses the key (exit 2, nothing written), and nothing listening', async (t) => {
  const mock = await mockFor(t, { unauthorized: true });
  const out = join(fresh(), 'inv');
  const r = await run(['inventory', '--out', out], { mock });
  assert.equal(r.status, 2, r.stderr);
  assertNoLeaks('inventory all refused', r, out, [mock], { expectFiles: false });

  const offline = await run(['inventory', '--out', join(fresh(), 'inv')], { env: { FINEPORT_TEST_BASE_URL: OFFLINE } });
  assert.equal(offline.status, 2);
  assertNoLeaks('inventory offline', offline, fresh(), [], { expectFiles: false });
});
