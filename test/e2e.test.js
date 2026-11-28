// End-to-end journeys (FIN-19): the real CLI against the mock, through every
// stage at once (answers, repeats, job lookup, downloads, manifest, summary,
// exit code), checking the whole folder at the end. Single features are
// tested in their own files; these tests check that the stages work together.
// Plus one run of the package as npm would install it.
//
// Never OPENAI_BASE_URL: runCli points the CLI at the mock with
// FINEPORT_TEST_BASE_URL (FIN-5). No fixed sleeps: waits poll files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MOCK_MODEL } from './mock-openai.js';
import { tempRoot, runCli, mockFor, whenLines, KEY } from './helpers/cli.js';
import { readTree } from './helpers/read-tree.js';
import { leakFinder } from './helpers/leaks.js';
import { validate } from './helpers/validate.js';

const POSIX = process.platform !== 'win32';
const repo = fileURLToPath(new URL('..', import.meta.url));
const schema = (name) => JSON.parse(readFileSync(join(repo, 'schema', `${name}.v1.schema.json`), 'utf8'));
const SCHEMAS = { answer: schema('answer'), repeat: schema('repeat'), manifest: schema('manifest') };
const { root, fresh } = tempRoot('fineport-e2e-');
const leakIn = leakFinder(KEY.slice(3)); // the key without "sk-"
const MARKERS = { prompt: 'E2E-PROMPT-MARKER-5d1c', reference: 'E2E-REFERENCE-MARKER-a07e', answer: 'E2E-ANSWER-MARKER-3f9b' };

// ---------- helpers ----------

/** n prompts q1..qn; every `refEvery`-th one is a training-format line with a reference answer. */
function promptsFile(dir, n, { refEvery = 0, name = 'prompts.jsonl', ids = null } = {}) {
  const lines = (ids ?? Array.from({ length: n }, (_, i) => `q${i + 1}`)).map((id, i) => {
    const messages = [{ role: 'user', content: `${MARKERS.prompt} ${id}` }];
    if (refEvery && (i + 1) % refEvery === 0) messages.push({ role: 'assistant', content: `${MARKERS.reference} ${id}` });
    return { id, messages };
  });
  const path = join(dir, name);
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return path;
}
const mock = (t, options = {}) => mockFor(t, { expectKey: KEY, answerMarker: MARKERS.answer, ...options });
const args = (prompts, out, more = []) => ['--model', MOCK_MODEL, '--prompts', prompts, '--out', out, ...more];
const jsonl = (path) => (existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
/** Like jsonl, but skips a half-written last line (after a SIGKILL). */
const jsonlSoFar = (path) => readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const chats = (m) => m.requests.filter((q) => q.path === '/v1/chat/completions').length;

/**
 * The checks every journey ends with: every record and the manifest validate
 * (strict), no file, output stream or request carries the key outside the
 * Authorization header, no prompt, reference or answer text is printed, and
 * stderr is plain ASCII (BASE-0010). Returns the folder's contents.
 */
function checkFolder(name, out, r, mocks) {
  const answers = jsonl(join(out, 'answers.jsonl'));
  for (const rec of answers) assert.deepEqual(validate(SCHEMAS.answer, rec, { strict: true }), [], `${name}: answer ${rec.id}`);
  for (const rec of jsonl(join(out, 'answers.removed.jsonl'))) assert.deepEqual(validate(SCHEMAS.answer, rec, { strict: true }), [], `${name}: removed ${rec.id}`);
  const repeats = jsonl(join(out, 'repeats.jsonl'));
  for (const rec of repeats) assert.deepEqual(validate(SCHEMAS.repeat, rec, { strict: true }), [], `${name}: repeat ${rec.id}`);
  const manifest = readJson(join(out, 'manifest.json'));
  assert.deepEqual(validate(SCHEMAS.manifest, manifest, { strict: true }), [], `${name}: manifest`);

  for (const f of readTree(out)) assert.equal(leakIn(f.content), null, `${name}: key in ${f.path}`);
  for (const [stream, text] of [['stdout', r.stdout], ['stderr', r.stderr]]) {
    assert.equal(leakIn(text), null, `${name}: key in ${stream}`);
    for (const [kind, marker] of Object.entries(MARKERS)) assert.ok(!text.includes(marker), `${name}: ${kind} text in ${stream}`);
  }
  assert.match(r.stderr, /^[\x20-\x7e\n]*$/, `${name}: stderr is plain ASCII`);
  for (const m of mocks) {
    for (const q of m.requests) {
      assert.equal(q.authIsKey, true, `${name}: ${q.method} ${q.path} without the key in Authorization`);
      assert.equal(leakIn(JSON.stringify({ url: q.rawUrl, headers: q.headers, body: q.rawBody })), null, `${name}: key outside Authorization in ${q.path}`);
    }
  }
  return { answers, repeats, manifest };
}

/** The summary: from its first line ("Done in", "Stopped") to the end of stderr. */
function summaryOf(stderr) {
  const at = stderr.search(/^(Done in |Stopped)/m);
  assert.ok(at >= 0, `no summary in:\n${stderr}`);
  return stderr.slice(at);
}

// ---------- journeys ----------

test('a. happy path: 429s, default repeats, job on page 2, training refused; everything checks out', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const m = await mock(t, { jobPage: 2, jobsPerPage: 100, refuseDownloadIds: ['file-train1'], rateLimitTimes: 3 });
  const r = await runCli(args(promptsFile(dir, 20, { refEvery: 4 }), out), { mock: m });
  assert.equal(r.status, 0, r.stderr);
  const { answers, repeats, manifest } = checkFolder('a', out, r, [m]);

  // Answers: all ok, in prompt order; the 429s were retried; references kept out of the request.
  assert.deepEqual(answers.map((a) => [a.id, a.status]), Array.from({ length: 20 }, (_, i) => [`q${i + 1}`, 'ok']));
  assert.ok(answers.some((a) => a.attempts > 1), 'some answers needed a retry');
  const withRef = answers.filter((a) => a.reference !== null);
  assert.equal(withRef.length, 5);
  for (const a of withRef) assert.equal(a.request.messages.at(-1).role, 'user');
  // Repeats: the default 100, capped at the 20 answered prompts.
  assert.equal(repeats.length, 20);
  assert.equal(chats(m), 20 + 3 + 20, '20 answers, 3 rate-limited tries, 20 repeats');
  assert.deepEqual([manifest.repeat.requested, manifest.repeat.ok, manifest.repeat.identical_output], [20, 20, 20]);
  // Job lookup on page 2, then downloads.
  const pages = m.requests.filter((q) => q.path === '/v1/fine_tuning/jobs');
  assert.equal(pages.length, 2);
  assert.ok(pages[1].query.after, 'page 2 asked with after');
  assert.deepEqual([manifest.fine_tune.job_found, manifest.fine_tune.pages_scanned], [true, 2]);
  assert.deepEqual(manifest.fine_tune.files.map((f) => [f.kind, f.status]), [['training', 'refused'], ['validation', 'saved'], ['result', 'saved']]);
  for (const f of manifest.fine_tune.files.filter((x) => x.status === 'saved')) assert.ok(existsSync(join(out, f.saved_as)), f.saved_as);
  assert.ok(existsSync(join(out, 'fine-tune-job.json')) && existsSync(join(out, 'fine-tune-checkpoints.json')));
  // The manifest describes one finished run.
  assert.equal(manifest.runs.length, 1);
  assert.ok(manifest.finished_at && manifest.runs[0].finished_at);
  assert.deepEqual(manifest.counts, { ok: 20, failed: 0, skipped_resumed: 0 });
  // The summary, start to end.
  const s = summaryOf(r.stderr);
  assert.match(s, /^Done in \d+s\.\n {2}Answers: +20 ok, 0 failed, 0 skipped -> .*answers\.jsonl\n {2}Repeat check: 20 of 20 answers identical on re-ask\.\n {2}Job: +found ftjob-abc123 -> fine-tune-job\.json\n {2}Files: +training refused, validation saved, result saved\n\+-+\+\n\| OpenAI wouldn't give back your training file\./);
  assert.match(s, /\+\nNext:\n {2}- Keep this folder and your own training JSONL somewhere safe\.\n {2}- Want to know if a model you own can replace this fine-tune\? Free parity check: https:\/\/fineport\.ai\n$/);
});

test('b. crash and resume: SIGKILL after 5 answers, then a re-run sends only what is missing', { skip: !POSIX && 'SIGKILL needs POSIX signals' }, async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const prompts = promptsFile(dir, 20);
  const first = await mock(t, { slowMs: 30 });
  let stop;
  const r1 = await runCli(args(prompts, out, ['--repeat', '3']), {
    mock: first,
    onSpawn: (child) => { stop = whenLines(join(out, 'answers.jsonl'), 5, () => child.kill('SIGKILL')); },
  });
  stop();
  assert.equal(r1.signal, 'SIGKILL');
  const before = jsonlSoFar(join(out, 'answers.jsonl')).filter((a) => a.status === 'ok').map((a) => a.id);
  assert.ok(before.length >= 5 && before.length < 20, `${before.length} answers before the crash`);
  assert.equal(readJson(join(out, 'manifest.json')).runs[0].finished_at, null, 'the crashed run never finished');

  const second = await mock(t);
  const r2 = await runCli(args(prompts, out, ['--repeat', '3']), { mock: second });
  assert.equal(r2.status, 0, r2.stderr);
  const { answers, repeats, manifest } = checkFolder('b', out, r2, [first, second]);
  const sent = second.requests.filter((q) => q.path === '/v1/chat/completions').map((q) => q.body.messages[0].content.split(' ').at(-1));
  // Only the missing prompts as answers (any order), then 3 repeats.
  const missing = Array.from({ length: 20 }, (_, i) => `q${i + 1}`).filter((id) => !before.includes(id));
  assert.equal(sent.length, missing.length + 3);
  assert.deepEqual([...new Set(sent.slice(0, missing.length))].sort(), [...missing].sort());
  assert.deepEqual(answers.map((a) => a.id), Array.from({ length: 20 }, (_, i) => `q${i + 1}`), 'in prompt order');
  assert.equal(repeats.length, 3);
  assert.equal(manifest.runs.length, 2);
  assert.equal(manifest.runs[0].finished_at, null);
  assert.ok(manifest.runs[1].finished_at);
  assert.equal(manifest.runs[1].counts.skipped_resumed, before.length);
  assert.match(summaryOf(r2.stderr), new RegExp(`^Done in \\d+s\\.\\n {2}Answers: +20 ok, 0 failed, ${before.length} skipped -> `));
});

test('c. shrink, then restore the prompts file: answers move aside and come back, nothing re-sent', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const all = Array.from({ length: 6 }, (_, i) => `q${i + 1}`);
  const full = promptsFile(dir, 6);
  const m1 = await mock(t);
  // --repeat 0 on purpose: this journey is about the answers file.
  assert.equal((await runCli(args(full, out, ['--repeat', '0']), { mock: m1 })).status, 0);
  const original = jsonl(join(out, 'answers.jsonl'));

  const short = promptsFile(dir, 4, { ids: ['q1', 'q2', 'q4', 'q6'], name: 'short.jsonl' });
  const m2 = await mock(t);
  const r2 = await runCli(args(short, out, ['--repeat', '0']), { mock: m2 });
  assert.equal(r2.status, 0, r2.stderr);
  const c2 = checkFolder('c shrink', out, r2, [m2]);
  assert.equal(chats(m2), 0);
  assert.deepEqual(c2.answers.map((a) => a.id), ['q1', 'q2', 'q4', 'q6']);
  assert.deepEqual(jsonl(join(out, 'answers.removed.jsonl')).map((a) => a.id).sort(), ['q3', 'q5']);
  assert.match(r2.stderr, /Warning: 2 answers for prompts no longer in the prompts file were moved to answers\.removed\.jsonl/);
  assert.equal(m2.requests.filter((q) => q.path.endsWith('/content')).length, 0, 'files saved by run 1 are not downloaded again');
  assert.match(summaryOf(r2.stderr), /Answers: +4 ok, 0 failed, 4 skipped -> /);

  const m3 = await mock(t);
  const r3 = await runCli(args(full, out, ['--repeat', '0']), { mock: m3 });
  assert.equal(r3.status, 0, r3.stderr);
  const c3 = checkFolder('c restore', out, r3, [m3]);
  assert.equal(chats(m3), 0, 'restored without being sent');
  assert.match(r3.stderr, /Restored 2 answers from answers\.removed\.jsonl without sending them again\./);
  assert.deepEqual(c3.answers.map((a) => a.id), all);
  assert.deepEqual(c3.answers.map((a) => a.output_text), original.map((a) => a.output_text), 'the same answers, not new ones');
  assert.ok(!existsSync(join(out, 'answers.removed.jsonl')));
  assert.equal(c3.manifest.runs.length, 3);
});

test('d. out of credit during the repeats: exit 2, answers, files and the lookup result untouched', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const prompts = promptsFile(dir, 6);
  const m1 = await mock(t);
  assert.equal((await runCli(args(prompts, out, ['--repeat', '2']), { mock: m1 })).status, 0);
  const snapshot = () => ({
    answers: readFileSync(join(out, 'answers.jsonl'), 'utf8'),
    files: readdirSync(join(out, 'training-files')).sort().map((f) => [f, readFileSync(join(out, 'training-files', f), 'utf8')]),
    fineTune: readJson(join(out, 'manifest.json')).fine_tune,
  });
  const before = snapshot();
  assert.equal(before.files.length, 3);

  // --repeat 4 asks for 2 more repeats; every chat request is refused for credit.
  const m2 = await mock(t, { insufficientQuota: true });
  const r2 = await runCli(args(prompts, out, ['--repeat', '4']), { mock: m2 });
  assert.equal(r2.status, 2, r2.stderr);
  const { manifest } = checkFolder('d', out, r2, [m1, m2]);
  assert.deepEqual(snapshot(), before);
  assert.ok(chats(m2) >= 1 && chats(m2) <= 2, 'only repeats were sent');
  assert.deepEqual(m2.requests.filter((q) => /^\/v1\/(fine_tuning|files)/.test(q.path)), [], 'no lookup after a fatal stop');
  assert.equal(manifest.runs[1].stopped_reason, 'insufficient_quota');
  assert.equal(manifest.repeat.ok, 2, 'the earlier repeat summary is kept');
  const s = summaryOf(r2.stderr);
  assert.match(s, /^Stopped: Your OpenAI account is out of credit/);
  assert.match(s, /\n {2}Answers: +6 ok, 0 failed, 6 skipped -> /);
  assert.match(s, /\nNext:\n {2}- Fix the problem and run the same command again to continue\. The 6 answers saved so far are kept\.\n$/);
});

// ---------- the package as npm installs it ----------

/** npm, isolated from the developer's npm config, cache and environment. */
function npm(npmArgs, cwd, tmp) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(OPENAI_|FINEPORT_|npm_)/i.test(k)));
  Object.assign(env, {
    npm_config_cache: join(tmp, 'npm-cache'),
    npm_config_userconfig: join(tmp, 'no-npmrc'),
    npm_config_update_notifier: 'false',
    npm_config_fund: 'false',
    npm_config_audit: 'false',
  });
  const r = spawnSync('npm', npmArgs, { cwd, env, encoding: 'utf8', shell: !POSIX });
  assert.equal(r.status, 0, `npm ${npmArgs.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

test('package: npm pack lists exactly the intended files', () => {
  const tmp = fresh('pack-list');
  const [pack] = JSON.parse(npm(['pack', '--dry-run', '--json'], repo, tmp));
  const files = pack.files.map((f) => f.path.replace(/\\/g, '/')).sort();
  const listed = (dir, ext) => readdirSync(join(repo, dir)).filter((f) => f.endsWith(ext)).map((f) => `${dir}/${f}`);
  const expected = ['FORMAT.md', 'LICENSE', 'README.md', 'package.json', ...listed('bin', '.js'), ...listed('src', '.js'), ...listed('schema', '.json')].sort();
  assert.deepEqual(files, expected);
});

test('package: installed from the tarball, the installed bin records a run against the mock', async (t) => {
  const tmp = fresh('pack-install');
  const packed = JSON.parse(npm(['pack', '--json', '--pack-destination', tmp], repo, tmp))[0].filename;
  const app = join(tmp, 'app');
  mkdirSync(app);
  writeFileSync(join(app, 'package.json'), '{"name":"e2e-app","version":"1.0.0","private":true}\n');
  npm(['install', '--offline', '--no-package-lock', join(tmp, packed)], app, tmp);
  const installed = join(app, 'node_modules', 'fineport-baseline');
  assert.ok(existsSync(join(installed, 'bin', 'fineport-baseline.js')));

  // POSIX: the .bin link, so the shebang and the executable bit are checked too.
  const command = POSIX ? join(app, 'node_modules', '.bin', 'fineport-baseline') : process.execPath;
  const prefix = POSIX ? [] : [join(installed, 'bin', 'fineport-baseline.js')];
  const run = (cliArgs, m) => new Promise((resolve, reject) => {
    const child = spawn(command, [...prefix, ...cliArgs], {
      cwd: tmp,
      env: { PATH: process.env.PATH, OPENAI_API_KEY: KEY, FINEPORT_TEST_BASE_URL: m ? m.baseUrl : 'http://127.0.0.1:9/v1' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });

  const version = await run(['--version']);
  assert.equal(version.stdout.trim(), readJson(join(repo, 'package.json')).version);
  const dir = fresh();
  const out = join(dir, 'out');
  const m = await mock(t, { refuseDownloadIds: ['file-train1'] });
  const r = await run(args(promptsFile(dir, 3), out, ['--repeat', '0']), m);
  assert.equal(r.status, 0, r.stderr);
  const { manifest } = checkFolder('package', out, r, [m]);
  assert.deepEqual(manifest.fine_tune.files.map((f) => f.status), ['refused', 'saved', 'saved']);
  assert.match(summaryOf(r.stderr), /^Done in \d+s\.\n {2}Answers: +3 ok, 0 failed, 0 skipped -> /);
  // The installed schemas are the repo's.
  assert.equal(readFileSync(join(installed, 'schema', 'manifest.v1.schema.json'), 'utf8'), readFileSync(join(repo, 'schema', 'manifest.v1.schema.json'), 'utf8'));
  assert.ok(root, 'temp folders are removed on exit (tempRoot)');
});
