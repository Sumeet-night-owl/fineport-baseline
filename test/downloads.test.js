// Download the job's training, validation and result files (FIN-17, BASE-0009).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createClient } from '../src/openai-client.js';
import { downloadFiles, jobFiles, safeName, trainingFileWarning, FILES_DIR } from '../src/downloads.js';
import { recordFineTune } from '../src/fine-tune.js';
import { AbortedError } from '../src/errors.js';
import { validate } from './helpers/validate.js';
import { createMock, MOCK_MODEL } from './mock-openai.js';
import { tempRoot, runCli, mockFor, writePrompts, promptLines } from './helpers/cli.js';

const KEY = 'sk-test-DOWNLOADS-1234567890';
const POSIX = process.platform !== 'win32';
const manifestSchema = JSON.parse(readFileSync(new URL('../schema/manifest.v1.schema.json', import.meta.url), 'utf8'));
const { fresh } = tempRoot('fineport-downloads-');
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const sha = (text) => createHash('sha256').update(text).digest('hex');
const oaErr = (message, type = 'invalid_request_error', code = null) => ({ error: { message, type, param: null, code } });

// The mock's job (test/mock-openai.js) and its files.
const JOB = { id: 'ftjob-abc123', training_file: 'file-train1', validation_file: 'file-valid1', result_files: ['file-result1'] };
const TRAINING = '{"messages":[{"role":"user","content":"hi"},{"role":"assistant","content":"hello"}]}\n'.repeat(3);
const VALIDATION = '{"messages":[{"role":"user","content":"yo"},{"role":"assistant","content":"hey"}]}\n';
const RESULT = 'step,train_loss,train_accuracy\n1,1.25,0.5\n2,0.75,0.75\n';
const NAMES = {
  training: `${FILES_DIR}/training-file-train1-train.jsonl`,
  validation: `${FILES_DIR}/validation-file-valid1-valid.jsonl`,
  result: `${FILES_DIR}/result-file-result1-step_metrics.csv`,
};
const contentPath = (id) => `/v1/files/${id}/content`;

async function setup(t, mockOptions = {}, clientOptions = {}) {
  const mock = await createMock(mockOptions);
  t.after(() => mock.close());
  const client = createClient({ baseUrl: mock.baseUrl, apiKey: KEY, timeoutMs: 5000, maxRetries: 0, maxWaitMs: 0, random: () => 0, ...clientOptions });
  const warnings = [];
  const outDir = fresh();
  const changes = [];
  const download = (extra = {}) => downloadFiles({
    client, outDir, job: JOB, warn: (w) => warnings.push(w), onChange: async (files) => { changes.push(files); }, ...extra,
  });
  return { mock, client, warnings, outDir, changes, download };
}
const fileRequests = (mock) => mock.requests.filter((r) => r.path.startsWith('/v1/files/'));
const leftovers = (outDir) => (existsSync(join(outDir, FILES_DIR)) ? readdirSync(join(outDir, FILES_DIR)).filter((f) => f.endsWith('.part')) : []);
const byKind = (files) => Object.fromEntries(files.map((f) => [f.kind, f]));
/** Check one entry against the manifest schema's files item (strict). */
const entryErrors = (entry) => validate(manifestSchema.properties.fine_tune.properties.files.items, entry, { strict: true });

// ---------- names ----------

test('safeName keeps [A-Za-z0-9._-], replaces the rest with "_", and cuts to 100', () => {
  assert.equal(safeName('my data (v2).jsonl'), 'my_data__v2_.jsonl');
  assert.equal(safeName('../../etc/passwd'), '.._.._etc_passwd');
  assert.equal(safeName('caf\u00e9\u202e.csv'), 'caf__.csv');
  assert.equal(safeName('a'.repeat(150)).length, 100);
});

test('jobFiles: training, validation, results in order; a null validation file and non-strings are skipped', () => {
  assert.deepEqual(jobFiles(JOB), [
    { id: 'file-train1', kind: 'training' }, { id: 'file-valid1', kind: 'validation' }, { id: 'file-result1', kind: 'result' },
  ]);
  assert.deepEqual(jobFiles({ training_file: 'file-a', validation_file: null, result_files: ['file-r', 7, null, 'file-r'] }), [
    { id: 'file-a', kind: 'training' }, { id: 'file-r', kind: 'result' },
  ]);
  assert.deepEqual(jobFiles({}), []);
});

// ---------- downloading ----------

test('all downloads OK: saved with sizes and SHA-256, owner-only, no .part left, manifest written after each', async (t) => {
  const { outDir, warnings, changes, download } = await setup(t);
  const files = await download();
  assert.deepEqual(warnings, []);
  const k = byKind(files);
  for (const [kind, text] of [['training', TRAINING], ['validation', VALIDATION], ['result', RESULT]]) {
    assert.deepEqual(k[kind], { id: JOB[`${kind}_file`] ?? 'file-result1', kind, status: 'saved', saved_as: NAMES[kind], bytes: Buffer.byteLength(text), sha256: sha(text), reason: null, error: null });
    assert.equal(readFileSync(join(outDir, NAMES[kind]), 'utf8'), text);
    assert.deepEqual(entryErrors(k[kind]), []);
    if (POSIX) assert.equal(statSync(join(outDir, NAMES[kind])).mode & 0o777, 0o600);
  }
  if (POSIX) assert.equal(statSync(join(outDir, FILES_DIR)).mode & 0o777, 0o700);
  assert.deepEqual(files.map((f) => f.kind), ['training', 'validation', 'result']);
  assert.deepEqual(leftovers(outDir), []);
  assert.deepEqual(changes.map((c) => c.length), [1, 2, 3], 'onChange after each file');
});

test('training refused (400) but the others saved: a warning, and the refusal recorded', async (t) => {
  const { outDir, warnings, download } = await setup(t, { refuseDownloadIds: ['file-train1'] });
  const k = byKind(await download());
  assert.equal(k.training.status, 'refused');
  assert.equal(k.training.reason, '400 Not allowed to download files of purpose: fine-tune');
  assert.equal(k.training.error.status, 400);
  assert.equal(k.training.saved_as, null);
  assert.deepEqual(entryErrors(k.training), []);
  assert.equal(k.result.status, 'saved');
  assert.equal(k.validation.status, 'saved');
  assert.ok(!existsSync(join(outDir, NAMES.training)));
  assert.deepEqual(warnings, ['OpenAI refused the training file file-train1: 400 Not allowed to download files of purpose: fine-tune.']);
});

test('a null validation file is skipped cleanly', async (t) => {
  const { mock, download } = await setup(t);
  const files = await download({ job: { ...JOB, validation_file: null } });
  assert.deepEqual(files.map((f) => [f.kind, f.status]), [['training', 'saved'], ['result', 'saved']]);
  assert.ok(!fileRequests(mock).some((r) => r.path.includes('file-valid1')));
});

test('connection dropped mid-download: failed (network_error), no final file, no .part', async (t) => {
  const { outDir, warnings, download } = await setup(t, { dropConnectionOnDownload: 'file-train1' });
  const k = byKind(await download());
  assert.equal(k.training.status, 'failed');
  assert.equal(k.training.error.source, 'fineport');
  assert.equal(k.training.error.type, 'network_error');
  assert.ok(!existsSync(join(outDir, NAMES.training)));
  assert.deepEqual(leftovers(outDir), []);
  assert.equal(k.result.status, 'saved', 'the next file still downloads');
  assert.match(warnings[0], /^Couldn't download the training file file-train1: /);
});

test('a stalled download: failed (timeout), no .part', async (t) => {
  const script = [{ path: contentPath('file-train1'), text: 'partial', stall: true }];
  const { outDir, download } = await setup(t, { script }, { timeoutMs: 200 });
  const k = byKind(await download());
  assert.equal(k.training.status, 'failed');
  assert.deepEqual([k.training.error.source, k.training.error.type], ['fineport', 'timeout']);
  assert.deepEqual(leftovers(outDir), []);
});

test('a stalled download with no size in its metadata is still failed (timeout), never saved short', async (t) => {
  const script = [
    { path: '/v1/files/file-train1', json: { id: 'file-train1', object: 'file', filename: 'train.jsonl', purpose: 'fine-tune' } },
    { path: contentPath('file-train1'), text: 'partial', stall: true },
  ];
  const { outDir, download } = await setup(t, { script }, { timeoutMs: 200 });
  const k = byKind(await download());
  assert.deepEqual([k.training.status, k.training.error.type], ['failed', 'timeout']);
  assert.ok(!existsSync(join(outDir, NAMES.training)));
});

test('fewer bytes than the metadata says: failed, "incomplete download", no file', async (t) => {
  const script = [{ path: contentPath('file-train1'), text: TRAINING.slice(0, 20) }];
  const { outDir, download } = await setup(t, { script });
  const k = byKind(await download());
  assert.equal(k.training.status, 'failed');
  assert.equal(k.training.reason, 'incomplete download');
  assert.equal(k.training.error.type, 'incomplete_download');
  assert.match(k.training.error.message, new RegExp(`Received 20 of ${Buffer.byteLength(TRAINING)} bytes`));
  assert.ok(!existsSync(join(outDir, NAMES.training)));
  assert.deepEqual(leftovers(outDir), []);
});

test('404 on the metadata or the content: refused, "file no longer exists at OpenAI"', async (t) => {
  const script = [
    { path: '/v1/files/file-train1', status: 404, json: oaErr('No such File object: file-train1') },
    { path: contentPath('file-result1'), status: 404, json: oaErr('No such File object: file-result1') },
  ];
  const { download } = await setup(t, { script });
  const k = byKind(await download());
  for (const kind of ['training', 'result']) {
    assert.equal(k[kind].status, 'refused', kind);
    assert.equal(k[kind].reason, 'file no longer exists at OpenAI', kind);
  }
});

test('401 (restricted key) is refused, not fatal; 500 after retries and a billing error are failed', async (t) => {
  const script = [
    { path: contentPath('file-train1'), status: 401, json: oaErr('Missing scopes: api.files.read') },
    { path: '/v1/files/file-valid1', status: 500, json: oaErr('The server had an error.', 'server_error') },
    { path: '/v1/files/file-result1', status: 429, json: oaErr('You exceeded your current quota.', 'insufficient_quota', 'insufficient_quota') },
  ];
  const { download } = await setup(t, { script });
  const k = byKind(await download());
  assert.deepEqual([k.training.status, k.training.error.status], ['refused', 401]);
  assert.deepEqual([k.validation.status, k.validation.error.status], ['failed', 500]);
  assert.deepEqual([k.result.status, k.result.error.code], ['failed', 'insufficient_quota']);
});

test('write errors (a folder that can\'t be created, a .part that can\'t be opened): failed (write_error), the run goes on', async (t) => {
  const a = await setup(t);
  writeFileSync(join(a.outDir, FILES_DIR), 'not a folder');
  const ka = byKind(await a.download());
  for (const kind of ['training', 'validation', 'result']) {
    assert.equal(ka[kind].status, 'failed', kind);
    assert.equal(ka[kind].error.type, 'write_error', kind);
  }
  assert.match(ka.training.reason, /^Couldn't write training-files\/training-file-train1-train\.jsonl \(E[A-Z]+\)\.$/);

  const b = await setup(t);
  mkdirSync(join(b.outDir, `${NAMES.training}.part`), { recursive: true });
  const kb = byKind(await b.download());
  assert.deepEqual([kb.training.status, kb.training.error.type], ['failed', 'write_error']);
  assert.equal(kb.result.status, 'saved');
});

test('Ctrl-C mid-download: AbortedError, the .part deleted, no entry for that file', async (t) => {
  const script = [{ path: contentPath('file-valid1'), text: 'partial', stall: true }];
  const { mock, outDir, changes, download } = await setup(t, { script });
  const controller = new AbortController();
  const timer = setInterval(() => {
    if (mock.requests.some((r) => r.path === contentPath('file-valid1'))) { clearInterval(timer); setTimeout(() => controller.abort(), 50); }
  }, 10);
  await assert.rejects(download({ signal: controller.signal }), AbortedError);
  clearInterval(timer);
  assert.deepEqual(leftovers(outDir), []);
  assert.deepEqual(changes.at(-1).map((f) => f.kind), ['training'], 'only the finished file was reported');
});

// ---------- re-runs ----------

test('re-run: files saved earlier and still on disk are not requested again', async (t) => {
  const { mock, download } = await setup(t);
  const first = await download();
  mock.requests.length = 0;
  const second = await download({ previous: first });
  assert.deepEqual(second, first);
  assert.deepEqual(fileRequests(mock), []);
});

test('re-run: a saved file is never replaced by a later refusal', async (t) => {
  const { mock, outDir, download } = await setup(t);
  const first = await download();
  const later = await createMock({ refuseDownloadIds: ['file-train1', 'file-valid1', 'file-result1'] });
  t.after(() => later.close());
  const client = createClient({ baseUrl: later.baseUrl, apiKey: KEY, timeoutMs: 5000, maxRetries: 0, maxWaitMs: 0 });
  assert.deepEqual(await download({ client, previous: first }), first);
  assert.equal(readFileSync(join(outDir, NAMES.training), 'utf8'), TRAINING);
  assert.equal(mock.requests.length > 0, true);
});

test('re-run: a file deleted or changed on disk is downloaded again; a tampered saved_as is not trusted', async (t) => {
  const { mock, outDir, warnings, download } = await setup(t);
  const first = await download();
  rmSync(join(outDir, NAMES.training));
  writeFileSync(join(outDir, NAMES.result), RESULT.replace('1.25', '9.99')); // same size, different content
  // A real file outside the folder, with the right size and hash: only the path check refuses it.
  writeFileSync(join(outDir, '..', 'outside.jsonl'), VALIDATION);
  const tampered = first.map((f) => (f.kind === 'validation' ? { ...f, saved_as: '../outside.jsonl' } : f));
  mock.requests.length = 0;
  const second = await download({ previous: tampered });
  assert.deepEqual(second, first);
  assert.deepEqual(new Set(fileRequests(mock).filter((r) => r.path.endsWith('/content')).map((r) => r.path)),
    new Set([contentPath('file-train1'), contentPath('file-valid1'), contentPath('file-result1')]));
  assert.equal(readFileSync(join(outDir, NAMES.result), 'utf8'), RESULT);
  assert.equal(warnings.filter((w) => /downloading it again/.test(w)).length, 3);
});

test('re-run: an earlier refusal is retried; entries for files the job no longer names are kept', async (t) => {
  const { download } = await setup(t);
  const other = { id: 'file-old', kind: 'result', status: 'refused', saved_as: null, bytes: null, reason: '400 x' };
  const earlier = [{ id: 'file-train1', kind: 'training', status: 'refused', saved_as: null, bytes: null, reason: '400 x' }, other];
  const files = await download({ previous: earlier });
  assert.equal(byKind(files).training.status, 'saved');
  assert.deepEqual(files.at(-1), other);
  assert.equal(files.length, 4);
});

// ---------- the whole step ----------

test('recordFineTune: job found, files downloaded and merged into the block (strict)', async (t) => {
  const { client, outDir } = await setup(t);
  const changes = [];
  const block = await recordFineTune({ client, outDir, model: MOCK_MODEL, warn: () => {}, onChange: async (b) => { changes.push(b); } });
  assert.equal(block.job_found, true);
  assert.deepEqual(block.files.map((f) => f.status), ['saved', 'saved', 'saved']);
  assert.deepEqual(changes.map((c) => c.files.length), [0, 1, 2, 3], 'written once the job is found, then after each file');
});

test('recordFineTune: a lookup that finds nothing keeps an earlier block, files included', async (t) => {
  const { client, outDir } = await setup(t, { jobsForbidden: true });
  const previous = { job_found: true, job_id: 'ftjob-abc123', pages_scanned: 1, error: null, files: [{ id: 'file-train1', kind: 'training', status: 'saved', saved_as: NAMES.training, bytes: 1, sha256: null, reason: null, error: null }] };
  const warnings = [];
  assert.equal(await recordFineTune({ client, outDir, model: MOCK_MODEL, warn: (w) => warnings.push(w), previous }), previous);
  assert.match(warnings.at(-1), /keeps the one an earlier run found/);
});

// ---------- the warning box ----------

test('trainingFileWarning: plain-ASCII box, null once the training file is saved', () => {
  const lines = (s) => s.split('\n');
  const refused = trainingFileWarning([{ kind: 'training', status: 'refused' }]);
  assert.ok(/^[\x20-\x7e\n]+$/.test(refused), 'printable ASCII only');
  assert.match(refused.replace(/\s*\|\n\|\s*/g, ' '), /OpenAI wouldn't give back your training file\. Find your own copy of the training JSONL now and keep it with this folder\. You'll need it to train a replacement before Jan 14, 2027\./);
  const widths = new Set(lines(refused).map((l) => l.length));
  assert.equal(widths.size, 1, 'every line the same width');
  assert.ok([...widths][0] <= 80);
  assert.match(lines(refused)[0], /^\+-+\+$/);
  assert.match(trainingFileWarning([{ kind: 'training', status: 'failed' }]), /run the same command again/);
  assert.match(trainingFileWarning([]), /couldn't be fetched/);
  assert.equal(trainingFileWarning([{ kind: 'training', status: 'saved' }, { kind: 'result', status: 'refused' }]), null);
});

// ---------- the CLI ----------

const args = (prompts, out, more = []) => ['--model', MOCK_MODEL, '--prompts', prompts, '--out', out, '--repeat', '0', ...more];
const manifestOf = (out) => readJson(join(out, 'manifest.json'));

test('CLI: training refused, results saved: exit 0, the box at the end, manifest strict-valid', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const r = await runCli(args(writePrompts(dir, promptLines(2)), out), { mock: await mockFor(t, { refuseDownloadIds: ['file-train1'] }) });
  assert.equal(r.status, 0, r.stderr);
  const m = manifestOf(out);
  assert.deepEqual(validate(manifestSchema, m, { strict: true }), []);
  assert.deepEqual(m.fine_tune.files.map((f) => [f.kind, f.status]), [['training', 'refused'], ['validation', 'saved'], ['result', 'saved']]);
  assert.match(r.stderr, /Warning: OpenAI refused the training file file-train1/);
  assert.match(r.stderr, /\+-+\+\n\| OpenAI wouldn't give back your training file\./);
  assert.match(r.stderr, /\n {2}Files: +training refused, validation saved, result saved\n\+-+\+\n[\s\S]*\+\nNext:\n/, 'the box is inside the summary, before Next');
});

test('CLI: all saved: no box; a second run sends no download requests and keeps the entries', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const prompts = writePrompts(dir, promptLines(2));
  const r = await runCli(args(prompts, out), { mock: await mockFor(t) });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /\+---/);
  const first = manifestOf(out).fine_tune.files;
  assert.deepEqual(first.map((f) => f.status), ['saved', 'saved', 'saved']);
  const mock = await mockFor(t, { refuseDownloadIds: ['file-train1'] });
  assert.equal((await runCli(args(prompts, out), { mock })).status, 0);
  assert.deepEqual(manifestOf(out).fine_tune.files, first);
  assert.deepEqual(mock.requests.filter((q) => q.path.startsWith('/v1/files/')), []);
});

test('CLI: --skip-files: no downloads and no box', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const mock = await mockFor(t, { refuseDownloadIds: ['file-train1'] });
  const r = await runCli(args(writePrompts(dir, promptLines(2)), out, ['--skip-files']), { mock });
  assert.equal(r.status, 0);
  assert.doesNotMatch(r.stderr, /\+---/);
  assert.ok(!existsSync(join(out, FILES_DIR)));
});

test('CLI: Ctrl-C during a download exits 130 and keeps the lookup and the files finished so far', { skip: !POSIX && 'POSIX signals' }, async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const mock = await mockFor(t, { script: [{ path: contentPath('file-valid1'), text: 'partial', stall: true }] });
  let stop;
  const r = await runCli(args(writePrompts(dir, promptLines(2)), out), {
    mock,
    onSpawn: (child) => {
      const timer = setInterval(() => {
        if (mock.requests.some((q) => q.path === contentPath('file-valid1'))) { clearInterval(timer); setTimeout(() => child.kill('SIGINT'), 100); }
      }, 20);
      stop = () => clearInterval(timer);
    },
  });
  stop();
  assert.equal(r.status, 130, r.stderr);
  const m = manifestOf(out);
  assert.deepEqual(validate(manifestSchema, m, { strict: true }), []);
  assert.equal(m.fine_tune.job_found, true);
  assert.deepEqual(m.fine_tune.files.map((f) => [f.kind, f.status]), [['training', 'saved']]);
  assert.deepEqual(leftovers(out), []);
  assert.doesNotMatch(r.stderr, /\+---/, 'no box after a stop');
});
