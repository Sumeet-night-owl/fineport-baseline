// The live smoke script (FIN-25, scripts/smoke/smoke.mjs) runs once against
// the real API with someone's own key, so it has to work the first time.
// This runs the whole script against the mock with fake keys.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { leaks, scrub } from '../scripts/smoke/smoke.mjs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createMock } from './mock-openai.js';
import { tempRoot } from './helpers/cli.js';
import { leakFinder } from './helpers/leaks.js';

const repo = fileURLToPath(new URL('..', import.meta.url));
const script = join(repo, 'scripts', 'smoke', 'smoke.mjs');
const KEY = 'sk-test-SMOKEMAIN-1234567890abcd';
const RESTRICTED = 'sk-test-SMOKERESTRICTED-0987654321';
const MODEL = 'gpt-smoke-test';
const { fresh } = tempRoot('fineport-smoke-');

function run(args, extraEnv) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { env: { PATH: process.env.PATH, ...extraEnv } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

test('against the mock: every scenario and probe is reported, uploads are deleted, and no key appears anywhere', async (t) => {
  const mock = await createMock({ model: MODEL, restrictedKey: RESTRICTED });
  t.after(() => mock.close());
  const filesBefore = mock.fileIds();
  const outDir = fresh();
  const r = await run(['--model', MODEL, '--allow-dirty', '--out-dir', outDir], { OPENAI_API_KEY: KEY, OPENAI_API_KEY_RESTRICTED: RESTRICTED, FINEPORT_TEST_BASE_URL: mock.baseUrl });
  assert.equal(r.status, 0, r.stderr);

  const [runDir] = readdirSync(outDir);
  const report = readFileSync(join(outDir, runDir, 'smoke-report.md'), 'utf8');
  for (const heading of ['1. Normal run', '2. Resume', '3. One line edited', '4. --logprobs', '5. --seed 42', '6. A made-up --model', '7. Restricted key (models only)', 'Chat response headers', 'Requests']) {
    assert.ok(report.includes(`### ${heading}`), `report has "${heading}"`);
  }
  assert.match(report, /- Commit: [0-9a-f]{40}/);
  assert.match(report, /- Exit code: \*\*2\*\* \(expected: 2/, 'the made-up model stops the run');
  assert.match(report, /\| reference \| ok \|/);
  assert.match(report, /GET \/fine_tuning\/jobs \(restricted key\) \| 401 \| invalid_request_error \/ {2}\/ You have insufficient permissions/);
  assert.match(report, /GET \/files\/\{id\}\/content \| 200 \|.*equal: true; Content-Length sent: true/);
  assert.match(report, /after honoured: true/);
  assert.match(report, /DELETE \/files\/\{id\} \| 200 \|.*\| deleted \|/);
  assert.match(report, /GET \/files\/\{id\} after delete \| 404 \|/);
  assert.deepEqual(mock.fileIds(), filesBefore, 'both uploads were deleted');
  assert.ok(!existsSync(join(outDir, runDir, 'npm-cache')), 'the temporary npm cache is removed');

  for (const key of [KEY, RESTRICTED]) {
    const find = leakFinder(key.slice(3));
    for (const [name, text] of [['report', report], ['stdout', r.stdout], ['stderr', r.stderr]]) assert.equal(find(text), null, `key in ${name}`);
  }
  // Only the probe's own requests use the restricted key on the API endpoints it can't read, and every request carried a key.
  assert.ok(mock.requests.every((q) => q.hasAuth));
  // Local paths are replaced, so the report doesn't show a user name.
  assert.ok(!report.includes(outDir) && !report.includes(homedir()), 'no local paths in the report');
  assert.match(report, /<run>[\\/]out-a[\\/]answers\.jsonl/);
});

test('refuses to run without a key or a model, and with a non-localhost test URL', async () => {
  const noKey = await run(['--model', MODEL, '--allow-dirty'], {});
  assert.equal(noKey.status, 1);
  assert.match(noKey.stderr, /Set OPENAI_API_KEY first/);
  const noModel = await run(['--allow-dirty'], { OPENAI_API_KEY: KEY });
  assert.match(noModel.stderr, /--model is required/);
  const remote = await run(['--model', MODEL, '--allow-dirty'], { OPENAI_API_KEY: KEY, FINEPORT_TEST_BASE_URL: 'https://example.com/v1' });
  assert.match(remote.stderr, /must be localhost/);
  for (const r of [noKey, noModel, remote]) assert.equal(leakFinder(KEY.slice(3))(r.stderr), null);
});

test('a key OpenAI echoes back is scrubbed from the report', async (t) => {
  const echo = { error: { message: `bad key ${KEY}`, type: 'invalid_request_error', param: null, code: null } };
  // Only the probe uploads files, so these echoes reach the probe's own raw responses.
  const mock = await createMock({ model: MODEL, script: [{ path: '/v1/files', status: 403, json: echo }, { path: '/v1/files', status: 403, json: echo }] });
  t.after(() => mock.close());
  const outDir = fresh();
  const r = await run(['--model', MODEL, '--allow-dirty', '--out-dir', outDir], { OPENAI_API_KEY: KEY, FINEPORT_TEST_BASE_URL: mock.baseUrl });
  assert.equal(r.status, 0, r.stderr);
  const [runDir] = readdirSync(outDir);
  const report = readFileSync(join(outDir, runDir, 'smoke-report.md'), 'utf8');
  assert.match(report, /POST \/files \(upload 1, purpose fine-tune\) \| 403 \| invalid_request_error \/ {2}\/ bad key sk-\*\*\* \|/);
  assert.equal(leakFinder(KEY.slice(3))(report), null);
});

test('the leak check finds a key in any file the run wrote, even base64-encoded, and in the report', () => {
  const dir = fresh();
  mkdirSync(join(dir, 'out-a'));
  writeFileSync(join(dir, 'out-a', 'clean.txt'), 'nothing here sk-***');
  assert.deepEqual(leaks(dir, 'clean report', [KEY]), []);
  writeFileSync(join(dir, 'out-a', 'hidden.txt'), Buffer.from(`user:${KEY}`).toString('base64'));
  assert.deepEqual(leaks(dir, 'clean report', [KEY]), [join('out-a', 'hidden.txt')]);
  assert.deepEqual(leaks(fresh(), `the key: ${KEY}`, [KEY]), ['smoke-report.md (in memory)']);
  assert.deepEqual(leaks(fresh(), `restricted ${RESTRICTED}`, [KEY, RESTRICTED]), ['smoke-report.md (in memory)'], 'both keys are checked');
  assert.equal(scrub('Incorrect API key provided: sk-proj-abc1********wxyz.'), 'Incorrect API key provided: sk-***');
  assert.equal(scrub('Rate limit reached in organization org-AbCdEf123456 (project proj_ZyXw98765432) on requests'), 'Rate limit reached in organization org-*** (project proj_***) on requests');
});
