// inventory (FIN-28): the real CLI against the mock. Every test also checks
// that inventory sent no chat request and downloaded nothing (no /content).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createMock } from './mock-openai.js';
import { tempRoot, runCli } from './helpers/cli.js';
import { validate } from './helpers/validate.js';
import { INVENTORY_HELP } from '../src/help.js';

const schema = JSON.parse(readFileSync(new URL('../schema/inventory.v1.schema.json', import.meta.url), 'utf8'));
const POSIX = process.platform !== 'win32';
const { fresh } = tempRoot('fineport-inventory-');

const mocks = [];
async function mockFor(t, options = {}) {
  const mock = await createMock(options);
  t.after(() => mock.close());
  mocks.push(mock);
  return mock;
}
// The acceptance criterion: no inventory run sends a chat request or downloads a file.
after(() => {
  for (const mock of mocks) {
    for (const q of mock.requests) {
      assert.equal(q.method, 'GET', `${q.method} ${q.path}`);
      assert.ok(!q.path.endsWith('/chat/completions'), q.path);
      assert.ok(!q.path.endsWith('/content'), q.path);
    }
  }
});

const inventory = (out, more = []) => ['inventory', '--out', out, ...more];
const readInventory = (out) => JSON.parse(readFileSync(join(out, 'inventory.json'), 'utf8'));
const paths = (mock, prefix) => mock.requests.filter((q) => q.path.startsWith(prefix));
function assertValid(inv) {
  assert.deepEqual(validate(schema, inv, { strict: true }), []);
  assert.equal(inv.counts.fine_tunes, inv.models.length);
}

test('happy path: the table, the summary, the checklist, and a valid inventory.json', async (t) => {
  const mock = await mockFor(t, { jobsPerPage: 3 });
  const out = join(fresh(), 'inv');
  const r = await runCli(inventory(out), { mock });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /Fine-tuned models visible to this key:/);
  assert.match(r.stderr, /ft:gpt-4o-mini-2024-07-18:acme::abc123 +gpt-4o-mini-2024-07-18 +2027-01-14 +\d+ +exists +exists/);
  assert.match(r.stderr, /\n8 fine-tunes\. 8 shut down on Jan 14, 2027\. 7 training files are gone at OpenAI\.\n/);
  assert.match(r.stderr, /Before Jan 14, 2027:/);
  assert.match(r.stderr, /Free parity check: https:\/\/fineport\.ai/);
  assert.doesNotMatch(r.stderr, /Warning/);
  const inv = readInventory(out);
  assertValid(inv);
  assert.equal(inv.models.length, 8);
  assert.equal(inv.base_url_host, '127.0.0.1');
  assert.equal(inv.jobs_list_complete, true);
  const mine = inv.models.find((m) => m.job_id === 'ftjob-abc123');
  assert.deepEqual(mine.training_file, { id: 'file-train1', status: 'exists', filename: 'train.jsonl', bytes: mine.training_file.bytes, reason: null });
  assert.equal(mine.validation_file.status, 'exists');
  // Filenames are saved, never printed.
  assert.ok(!r.stderr.includes('train.jsonl') && !r.stderr.includes('valid.jsonl'));
  // Each file is checked once, metadata only.
  const fileIds = paths(mock, '/v1/files/').map((q) => q.path);
  assert.equal(new Set(fileIds).size, fileIds.length);
  assert.equal(fileIds.length, 9);
});

test('jobs over 3 pages are all read, with after= the last id of each page', async (t) => {
  const mock = await mockFor(t, { jobsPageSize: 10, jobsPerPage: 10, jobPage: 2 }); // 25 jobs
  const out = join(fresh(), 'inv');
  const r = await runCli(inventory(out), { mock });
  assert.equal(r.status, 0, r.stderr);
  const pages = paths(mock, '/v1/fine_tuning/jobs');
  assert.equal(pages.length, 3);
  assert.deepEqual(pages.map((q) => q.query.after ?? null), [null, 'ftjob-other009', 'ftjob-other019']);
  assert.ok(pages.every((q) => q.query.limit === '100'));
  assert.equal(readInventory(out).models.length, 25);
});

test('a model in /models with no job, a failed job, and a training file that is gone (404)', async (t) => {
  const mock = await mockFor(t, {
    jobsPerPage: 1,
    extraModels: ['ft:gpt-4.1-2025-04-14:other-team::zzz'],
    extraJobs: [{ id: 'ftjob-failed', status: 'failed', model: 'gpt-4o-2024-08-06', fine_tuned_model: null, training_file: 'file-x' }],
  });
  const out = join(fresh(), 'inv');
  const r = await runCli(inventory(out), { mock });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /ft:gpt-4\.1-2025-04-14:other-team::zzz +gpt-4\.1-2025-04-14 +2027-01-14 +\d+ +\? +\? +job not visible to this key/);
  assert.match(r.stderr, /set OPENAI_PROJECT_ID \(and OPENAI_ORG_ID\) to that project/);
  assert.match(r.stderr, /"gone": the file no longer exists at OpenAI\./);
  assert.match(r.stderr, /1 failed or cancelled job not listed\./);
  const inv = readInventory(out);
  assertValid(inv);
  const orphan = inv.models.find((m) => m.model.includes('zzz'));
  assert.equal(orphan.job_visible, false);
  assert.equal(orphan.base_model_from, 'model_id');
  const gone = inv.models.find((m) => m.training_file?.id === 'file-othertrain0');
  assert.equal(gone.training_file.status, 'gone');
  assert.equal(inv.counts.failed_or_cancelled_jobs, 1);
  assert.ok(!paths(mock, '/v1/files/file-x').length, 'files of a failed job are not checked');
});

test('/files 401 "Missing scopes": one warning naming the permission, files unknown, exit 0', async (t) => {
  const mock = await mockFor(t, { jobsPerPage: 1, filesMissingScope: true });
  const out = join(fresh(), 'inv');
  const r = await runCli(inventory(out), { mock });
  assert.equal(r.status, 0, r.stderr);
  const warnings = r.stderr.split('\n').filter((l) => l.startsWith('Warning:'));
  assert.equal(warnings.length, 1, r.stderr);
  assert.match(warnings[0], /Your key can't read file details \(\d+ files\) \(401: .*\)\. A restricted key needs the api\.files\.read permission\. Carrying on without it\./);
  const inv = readInventory(out);
  assertValid(inv);
  assert.ok(inv.models.every((m) => m.training_file === null || m.training_file.status === 'unknown'));
  assert.match(inv.models[0].training_file.reason, /^401: /);
  assert.deepEqual(inv.errors.map((e) => [e.endpoint, e.status]), [['files', 401]]);
  assert.match(r.stderr, /unknown/);
});

test('/models 401 "Missing scopes": warning, the jobs are still listed, exit 0', async (t) => {
  const mock = await mockFor(t, { jobsPerPage: 1, modelsMissingScope: true });
  const out = join(fresh(), 'inv');
  const r = await runCli(inventory(out), { mock });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /Warning: Your key can't list models \(401: .*\)\. A restricted key needs the api\.model\.read permission\./);
  assertValid(readInventory(out));
  assert.equal(readInventory(out).models.length, 6);
});

test('jobs 403: warning, models from /models are listed as not visible, exit 0', async (t) => {
  const mock = await mockFor(t, { jobsPerPage: 1, jobsForbidden: true });
  const out = join(fresh(), 'inv');
  const r = await runCli(inventory(out), { mock });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /Warning: Couldn't list fine-tuning jobs \(403: .*\)\. Carrying on without it\./);
  const inv = readInventory(out);
  assertValid(inv);
  assert.equal(inv.jobs_list_complete, false);
  assert.ok(inv.models.length > 0 && inv.models.every((m) => !m.job_visible));
  assert.equal(paths(mock, '/v1/files').length, 0);
});

test('a restricted key without jobs and files access (as FIN-25 saw it): models listed, exit 0', async (t) => {
  const key = 'sk-test-RESTRICTED-1234567890';
  const mock = await mockFor(t, { jobsPerPage: 1, restrictedKey: key });
  const out = join(fresh(), 'inv');
  const r = await runCli(inventory(out), { mock, env: { OPENAI_API_KEY: key } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /api\.fine_tuning\.jobs\.read permission/);
  assertValid(readInventory(out));
});

test('every endpoint failing: exit 2, no inventory.json', async (t) => {
  const mock = await mockFor(t, { unauthorized: true });
  const out = join(fresh(), 'inv');
  const r = await runCli(inventory(out), { mock });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /Couldn't read any fine-tuning jobs or models with this key/);
  assert.ok(!existsSync(out), 'nothing written');
});

test('nothing visible: exit 0, the project hint, an empty inventory.json', async (t) => {
  const mock = await mockFor(t, { noJobs: true });
  const out = join(fresh(), 'inv');
  const r = await runCli(inventory(out), { mock });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /No fine-tuned models visible to this key\.\nIf your fine-tunes are in another project or organization, set OPENAI_PROJECT_ID/);
  const inv = readInventory(out);
  assertValid(inv);
  assert.deepEqual(inv.models, []);
});

test('--json: the inventory object on stdout, the same as inventory.json; messages stay on stderr', async (t) => {
  const mock = await mockFor(t, { jobsPerPage: 1 });
  const out = join(fresh(), 'inv');
  const r = await runCli(inventory(out, ['--json']), { mock });
  assert.equal(r.status, 0, r.stderr);
  const printed = JSON.parse(r.stdout);
  assertValid(printed);
  assert.deepEqual(printed, readInventory(out));
  assert.doesNotMatch(r.stderr, /MODEL +BASE/);
});

test('the folder: 0700, inventory.json 0600, a .gitignore with *, an existing .gitignore kept', { skip: !POSIX && 'POSIX permissions' }, async (t) => {
  const mock = await mockFor(t, { jobsPerPage: 1 });
  const out = join(fresh(), 'inv');
  assert.equal((await runCli(inventory(out), { mock })).status, 0);
  assert.equal(statSync(out).mode & 0o777, 0o700);
  assert.equal(statSync(join(out, 'inventory.json')).mode & 0o777, 0o600);
  assert.equal(statSync(join(out, '.gitignore')).mode & 0o777, 0o600);
  assert.match(readFileSync(join(out, '.gitignore'), 'utf8'), /^# fineport-baseline inventory.*\n\*\n$/);
  // A second run replaces inventory.json and keeps the user's .gitignore.
  writeFileSync(join(out, '.gitignore'), 'mine\n');
  assert.equal((await runCli(inventory(out), { mock })).status, 0);
  assert.equal(readFileSync(join(out, '.gitignore'), 'utf8'), 'mine\n');
  assert.ok(!existsSync(join(out, 'inventory.json.tmp')));
});

test('OPENAI_PROJECT_ID and OPENAI_ORG_ID are sent on every request', async (t) => {
  const mock = await mockFor(t, { jobsPerPage: 1 });
  const r = await runCli(inventory(join(fresh(), 'inv')), { mock, env: { OPENAI_PROJECT_ID: 'proj_x', OPENAI_ORG_ID: 'org_y' } });
  assert.equal(r.status, 0, r.stderr);
  for (const q of mock.requests) {
    assert.equal(q.headers['openai-project'], 'proj_x', q.path);
    assert.equal(q.headers['openai-organization'], 'org_y', q.path);
  }
});

test('the default folder is ./fineport-inventory', async (t) => {
  const mock = await mockFor(t, { jobsPerPage: 1 });
  const cwd = fresh();
  const r = await runCli(['inventory'], { mock, cwd });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(join(cwd, 'fineport-inventory', 'inventory.json')));
});

test('options: --help, unknown option, no key, --out is a file, inventory not first', async () => {
  const help = await runCli(['inventory', '--help']);
  assert.equal(help.status, 0);
  assert.equal(help.stdout, INVENTORY_HELP);
  const bad = await runCli(['inventory', '--model', 'x']);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /^Unknown option --model\. Run fineport-baseline inventory --help to see its options\./);
  const noKey = await runCli(['inventory'], { env: { OPENAI_API_KEY: '' } });
  assert.equal(noKey.status, 2);
  assert.match(noKey.stderr, /^OPENAI_API_KEY isn't set/);
  const file = join(fresh(), 'a-file');
  writeFileSync(file, 'x');
  const notDir = await runCli(['inventory', '--out', file]);
  assert.equal(notDir.status, 2);
  assert.match(notDir.stderr, /--out must be a folder/);
  const value = await runCli(['inventory', '--json=yes']);
  assert.equal(value.status, 2);
  assert.match(value.stderr, /^--json doesn't take a value\. Use just --json\./);
  const late = await runCli(['--json', 'inventory']);
  assert.equal(late.status, 2);
  assert.match(late.stderr, /^Unknown option --json/);
  const late2 = await runCli(['--model', 'x', 'inventory']);
  assert.equal(late2.status, 2);
  assert.match(late2.stderr, /^inventory must come first: fineport-baseline inventory \[--out <dir>\] \[--json\]\./);
});

test('Ctrl-C: exit 130', { skip: !POSIX && 'POSIX signals' }, async (t) => {
  const mock = await mockFor(t, { jobsPerPage: 1, slowMs: 2000 });
  const out = join(fresh(), 'inv');
  const r = await runCli(inventory(out), {
    mock,
    onSpawn: (child) => child.stderr.once('data', () => setTimeout(() => child.kill('SIGINT'), 100)),
  });
  assert.equal(r.status, 130, r.stderr);
  assert.match(r.stderr, /Stopped\./);
});

test('the main --help mentions inventory', async () => {
  const r = await runCli(['--help']);
  assert.match(r.stdout, /npx fineport-baseline inventory/);
});
