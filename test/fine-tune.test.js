// Find and save the fine-tuning job (FIN-16).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createClient } from '../src/openai-client.js';
import { findJob, lookupFineTune, JOB_FILE, CHECKPOINTS_FILE, FILES_LIST_FILE } from '../src/fine-tune.js';
import { AbortedError } from '../src/errors.js';
import { validate } from './helpers/validate.js';
import { createMock, MOCK_MODEL } from './mock-openai.js';
import { tempRoot, runCli, mockFor, writePrompts, promptLines } from './helpers/cli.js';

const KEY = 'sk-test-FINETUNE-1234567890';
const POSIX = process.platform !== 'win32';
const manifestSchema = JSON.parse(readFileSync(new URL('../schema/manifest.v1.schema.json', import.meta.url), 'utf8'));
const { fresh } = tempRoot('fineport-finetune-');
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const oaErr = (message, type = 'invalid_request_error', code = null) => ({ error: { message, type, param: null, code } });
const jobsPath = '/v1/fine_tuning/jobs';

async function setup(t, mockOptions = {}) {
  const mock = await createMock(mockOptions);
  t.after(() => mock.close());
  const client = createClient({ baseUrl: mock.baseUrl, apiKey: KEY, timeoutMs: 5000, maxRetries: 0, maxWaitMs: 0, random: () => 0 });
  const warnings = [];
  const outDir = fresh();
  const lookup = (extra = {}) => lookupFineTune({ client, outDir, model: MOCK_MODEL, warn: (w) => warnings.push(w), ...extra });
  return { mock, client, warnings, outDir, lookup };
}
const jobRequests = (mock) => mock.requests.filter((r) => r.path === jobsPath);

// ---------- finding the job ----------

test('the job on page 1: saved with its checkpoints; lookupFineTune leaves files to recordFineTune', async (t) => {
  const { mock, warnings, outDir, lookup } = await setup(t);
  const block = await lookup();
  assert.deepEqual(block, { job_found: true, job_id: 'ftjob-abc123', pages_scanned: 1, error: null, files: [] });
  assert.equal(readJson(join(outDir, JOB_FILE)).fine_tuned_model, MOCK_MODEL);
  assert.equal(readJson(join(outDir, CHECKPOINTS_FILE)).object, 'list');
  assert.ok(!existsSync(join(outDir, FILES_LIST_FILE)));
  assert.deepEqual(warnings, []);
  assert.equal(jobRequests(mock)[0].query.limit, '100');
  assert.ok(readFileSync(join(outDir, JOB_FILE), 'utf8').startsWith('{\n  "'), 'pretty-printed');
  if (POSIX) assert.equal(statSync(join(outDir, JOB_FILE)).mode & 0o777, 0o600);
});

test('the job on page 3: paged with after=<last job id>', async (t) => {
  const { mock, lookup } = await setup(t, { jobPage: 3, jobsPerPage: 100 });
  const block = await lookup();
  assert.equal(block.job_found, true);
  assert.equal(block.pages_scanned, 3);
  const reqs = jobRequests(mock);
  assert.equal(reqs[0].query.after, undefined);
  assert.equal(reqs[1].query.after, 'ftjob-other099');
  assert.equal(reqs[2].query.after, 'ftjob-other199');
});

test('not found: files-list.json (all pages merged) and a warning naming OPENAI_PROJECT_ID', async (t) => {
  const { mock, warnings, outDir, lookup } = await setup(t, { noJob: true, filesPerPage: 1 });
  const block = await lookup();
  assert.deepEqual(block, { job_found: false, job_id: null, pages_scanned: 1, error: null, files: [] }, '25 jobs fit on one page of 100');
  const list = readJson(join(outDir, FILES_LIST_FILE));
  assert.deepEqual(list.data.map((f) => f.id), ['file-train1', 'file-valid1']);
  assert.equal(list.has_more, false);
  assert.equal(mock.requests.filter((r) => r.path === '/v1/files').length, 2, 'two pages of files');
  assert.equal(mock.requests.find((r) => r.path === '/v1/files').query.purpose, 'fine-tune');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^Couldn't find the job that created this model\. It may belong to another project or organization: set OPENAI_PROJECT_ID \(and OPENAI_ORG_ID\)/);
  assert.match(warnings[0], /files-list\.json\.$/);
  assert.ok(!existsSync(join(outDir, JOB_FILE)));
});

test('the 50-page cap: stops, warns, and lists the files', async (t) => {
  const { warnings, outDir, lookup } = await setup(t, { jobPage: 3, jobsPerPage: 100 });
  const block = await lookup({ maxPages: 2 });
  assert.equal(block.job_found, false);
  assert.equal(block.pages_scanned, 2);
  assert.ok(warnings.some((w) => w === 'Stopped looking for the fine-tuning job after 2 pages of jobs.'), warnings.join('\n'));
  assert.ok(existsSync(join(outDir, FILES_LIST_FILE)));
});

test('a list that ignores after (same page again) stops instead of looping', async (t) => {
  const page = { status: 200, json: { object: 'list', data: [{ id: 'ftjob-x', fine_tuned_model: 'ft:other' }], has_more: true } };
  const { mock, warnings, lookup } = await setup(t, { script: [{ path: jobsPath, ...page }, { path: jobsPath, ...page }, { path: jobsPath, ...page }] });
  const block = await lookup();
  assert.equal(block.job_found, false);
  assert.equal(jobRequests(mock).length, 2);
  assert.ok(warnings.some((w) => /kept returning the same page/.test(w)), warnings.join('\n'));
});

test('findJob matches the model id exactly', async (t) => {
  const { client } = await setup(t);
  assert.equal((await findJob(client, `${MOCK_MODEL}x`)).job, null);
  assert.equal((await findJob(client, MOCK_MODEL)).job.id, 'ftjob-abc123');
});

// ---------- lookup problems are warnings, never fatal ----------

test('403 on the jobs list: recorded and warned, no files list', async (t) => {
  const { warnings, outDir, lookup } = await setup(t, { jobsForbidden: true });
  const block = await lookup();
  assert.equal(block.job_found, false);
  assert.equal(block.error.status, 403);
  assert.equal(block.error.source, 'openai');
  assert.match(warnings[0], /^OpenAI refused to list fine-tuning jobs \(403\) \(OpenAI: You have insufficient permissions.*\)\. Answers are saved; job details weren't\.$/);
  assert.ok(!existsSync(join(outDir, FILES_LIST_FILE)));
});

test('401 from a restricted key (missing scopes) is not fatal on lookups', async (t) => {
  // The real API's answer to a restricted key (live check 2026-12-01): 401, code null.
  const script = [{ path: jobsPath, status: 401, json: oaErr('You have insufficient permissions for this operation. Missing scopes: api.fine_tuning.jobs.read.', 'invalid_request_error') }];
  const { warnings, lookup } = await setup(t, { script });
  const block = await lookup();
  assert.equal(block.error.status, 401);
  assert.equal(block.error.code, null);
  assert.match(warnings[0], /^Your key can't read fine-tuning jobs \(a restricted key without fine-tuning read access, or a key from another project\?\)/);
});

test('chat keeps 401 fatal (only lookups relax it)', async (t) => {
  const { client } = await setup(t, { unauthorized: true });
  await assert.rejects(client.chat({ model: MOCK_MODEL, messages: [{ role: 'user', content: 'x' }] }), /rejected \(401\)/);
  await assert.rejects(client.getJson('/files'), /rejected \(401\)/, 'getJson default stays fatal');
  assert.equal((await client.getJson('/files', { authFatal: false })).error.status, 401);
});

test('even a billing error on the lookup only fails the lookup', async (t) => {
  const script = [{ path: jobsPath, status: 429, json: oaErr('You exceeded your current quota.', 'insufficient_quota', 'insufficient_quota') }];
  const { warnings, lookup } = await setup(t, { script });
  const block = await lookup();
  assert.equal(block.job_found, false);
  assert.equal(block.error.code, 'insufficient_quota');
  assert.match(warnings[0], /out of credit.*Answers are saved; job details weren't\.$/);
});

test('checkpoints failing: the job is still saved, with a warning', async (t) => {
  const script = [{ path: `${jobsPath}/ftjob-abc123/checkpoints`, status: 404, json: oaErr('Not found') }];
  const { warnings, outDir, lookup } = await setup(t, { script });
  const block = await lookup();
  assert.equal(block.job_found, true);
  assert.ok(existsSync(join(outDir, JOB_FILE)));
  assert.ok(!existsSync(join(outDir, CHECKPOINTS_FILE)));
  assert.deepEqual(warnings, ['Saved the fine-tuning job ftjob-abc123, but not its checkpoints (404).']);
});

test('Ctrl-C during the lookup throws AbortedError (the caller keeps the earlier result)', async (t) => {
  const { lookup } = await setup(t);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(lookup({ signal: controller.signal }), AbortedError);
});

// ---------- the CLI ----------

const args = (prompts, out, more = []) => ['--model', MOCK_MODEL, '--prompts', prompts, '--out', out, '--repeat', '0', ...more];
const manifestOf = (out) => readJson(join(out, 'manifest.json'));

test('CLI: the job is found and saved; the manifest has the fine_tune block (strict)', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const r = await runCli(args(writePrompts(dir, promptLines(2)), out), { mock: await mockFor(t) });
  assert.equal(r.status, 0, r.stderr);
  const m = manifestOf(out);
  assert.deepEqual(validate(manifestSchema, m, { strict: true }), []);
  const { files, ...lookup } = m.fine_tune;
  assert.deepEqual(lookup, { job_found: true, job_id: 'ftjob-abc123', pages_scanned: 1, error: null });
  assert.deepEqual(files.map((f) => f.status), ['saved', 'saved', 'saved'], 'downloads: test/downloads.test.js');
  assert.ok(existsSync(join(out, JOB_FILE)) && existsSync(join(out, CHECKPOINTS_FILE)));
});

test('CLI: --skip-files sends nothing to /fine_tuning or /files, and fine_tune stays null', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const mock = await mockFor(t);
  assert.equal((await runCli(args(writePrompts(dir, promptLines(2)), out, ['--skip-files']), { mock })).status, 0);
  assert.deepEqual(mock.requests.filter((r) => /^\/v1\/(fine_tuning|files)/.test(r.path)), []);
  assert.equal(manifestOf(out).fine_tune, null);
  assert.equal(manifestOf(out).settings.skip_files, true);
});

test('CLI: a later --skip-files run keeps the earlier lookup result', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const prompts = writePrompts(dir, promptLines(2));
  assert.equal((await runCli(args(prompts, out), { mock: await mockFor(t) })).status, 0);
  const earlier = manifestOf(out).fine_tune;
  assert.equal((await runCli(args(prompts, out, ['--skip-files']), { mock: await mockFor(t) })).status, 0);
  assert.deepEqual(manifestOf(out).fine_tune, earlier);
  assert.equal(manifestOf(out).settings.skip_files, true);
});

test('CLI: a run that stops before the lookup (fatal error) keeps the earlier result', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const lines = promptLines(2);
  const prompts = writePrompts(dir, lines);
  assert.equal((await runCli(args(prompts, out), { mock: await mockFor(t) })).status, 0);
  const earlier = manifestOf(out).fine_tune;
  writePrompts(dir, [...lines, { id: 'q3', messages: [{ role: 'user', content: 'new' }] }]);
  const mock = await mockFor(t, { insufficientQuota: true });
  assert.equal((await runCli(args(prompts, out), { mock })).status, 2);
  assert.deepEqual(manifestOf(out).fine_tune, earlier);
  assert.deepEqual(mock.requests.filter((r) => r.path.startsWith('/v1/fine_tuning')), [], 'no lookup after a fatal stop');
});

test('CLI: a later lookup that fails keeps the job an earlier run found', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const prompts = writePrompts(dir, promptLines(2));
  assert.equal((await runCli(args(prompts, out), { mock: await mockFor(t) })).status, 0);
  const earlier = manifestOf(out).fine_tune;
  const r = await runCli(args(prompts, out), { mock: await mockFor(t, { jobsForbidden: true }) });
  assert.equal(r.status, 0);
  assert.match(r.stderr, /keeps the one an earlier run found/);
  assert.deepEqual(manifestOf(out).fine_tune, earlier);
});

test('CLI: lookup problems never change the exit code (403, restricted-key 401, not found)', async (t) => {
  const dir = fresh();
  const prompts = writePrompts(dir, promptLines(2));
  const restricted = [{ path: jobsPath, status: 401, json: oaErr('You have insufficient permissions for this operation. Missing scopes: api.fine_tuning.jobs.read.') }];
  for (const [name, options] of [['403', { jobsForbidden: true }], ['401', { script: restricted }], ['not found', { noJob: true }]]) {
    const out = join(dir, `out-${name.replace(/\s/g, '-')}`);
    const r = await runCli(args(prompts, out), { mock: await mockFor(t, options) });
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
    assert.match(r.stderr, /Warning: /, name);
    const m = manifestOf(out);
    assert.deepEqual(validate(manifestSchema, m, { strict: true }), [], name);
    assert.equal(m.fine_tune.job_found, false, name);
  }
});

test('CLI: Ctrl-C during the lookup exits 130, keeps the answers, and keeps fine_tune as it was', { skip: !POSIX && 'POSIX signals' }, async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const mock = await mockFor(t, { script: [{ path: jobsPath, status: 200, delayMs: 1500, json: { object: 'list', data: [], has_more: false } }] });
  let stop;
  const r = await runCli(args(writePrompts(dir, promptLines(2)), out), {
    mock,
    onSpawn: (child) => {
      const timer = setInterval(() => {
        if (mock.requests.some((q) => q.path === jobsPath)) { clearInterval(timer); child.kill('SIGINT'); }
      }, 20);
      stop = () => clearInterval(timer);
    },
  });
  stop();
  assert.equal(r.status, 130, r.stderr);
  const m = manifestOf(out);
  assert.equal(m.fine_tune, null);
  assert.equal(m.runs[0].interrupted, true);
  assert.equal(m.counts.ok, 2);
});
