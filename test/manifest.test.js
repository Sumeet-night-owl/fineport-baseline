// manifest.json (FIN-14): buildManifest, and the CLI writing it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, statSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { buildManifest } from '../src/manifest.js';
import { fileStats } from '../src/checksum.js';
import { VERSION } from '../src/version.js';
import { validate } from './helpers/validate.js';
import { MOCK_MODEL } from './mock-openai.js';
import { KEY, tempRoot, runCli, mockFor, writePrompts, promptLines, answers, chatCount, baseArgs, whenLines } from './helpers/cli.js';

const schema = JSON.parse(readFileSync(new URL('../schema/manifest.v1.schema.json', import.meta.url), 'utf8'));
const STRICT = { strict: true };
const POSIX = process.platform !== 'win32';
const { fresh } = tempRoot('fineport-manifest-');
const readManifestFile = (out) => JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

const CONFIG = {
  model: MOCK_MODEL, promptsPath: 'prompts.jsonl', baseUrl: 'https://api.openai.com/v1', systemPromptPath: null,
  temperatureMode: 'zero', seed: null, logprobs: false, concurrency: 4, maxRetries: 6, timeoutMs: 60_000,
  maxWaitMs: 300_000, repeat: 20, skipFiles: false,
};
const RUN = (over = {}) => ({ started_at: '2026-11-26T10:00:00.000Z', finished_at: '2026-11-26T10:05:00.000Z', interrupted: false, stopped_reason: null, counts: { ok: 3, failed: 1, skipped_resumed: 0 }, ...over });
const build = (over = {}) => buildManifest({
  previous: null, config: CONFIG, systemPromptSha256: null,
  promptsFile: { sha256: 'a'.repeat(64), lines: 5 }, answersFile: { sha256: 'b'.repeat(64), records: 4 },
  totals: { ok: 3, failed: 1 }, run: RUN(), ...over,
});

// ---------- buildManifest ----------

test('buildManifest: a finished run is a valid manifest (strict), fields in FORMAT.md order', () => {
  const m = build();
  assert.deepEqual(validate(schema, m, STRICT), []);
  assert.deepEqual(Object.keys(m), ['format', 'tool', 'node_version', 'platform', 'model', 'base_url_host', 'settings', 'prompts_file', 'answers_file', 'counts', 'fine_tune', 'repeat', 'started_at', 'finished_at', 'runs']);
  assert.deepEqual(m.tool, { name: 'fineport-baseline', version: VERSION });
  assert.equal(m.base_url_host, 'api.openai.com');
  assert.deepEqual(m.settings, {
    temperature_mode: 'zero', max_completion_tokens: null, seed: null, logprobs: false, concurrency: 4, max_retries: 6,
    timeout_sec: 60, max_wait_sec: 300, repeat: 20, skip_files: false, system_prompt_file: null, system_prompt_sha256: null,
  });
  assert.deepEqual(m.counts, { ok: 3, failed: 1, skipped_resumed: 0 });
  assert.equal(m.finished_at, '2026-11-26T10:05:00.000Z');
});

test('buildManifest: an in-progress run (finished_at null) is valid too', () => {
  const m = build({ run: RUN({ finished_at: null, counts: { ok: 0, failed: 0, skipped_resumed: 2 } }) });
  assert.equal(m.finished_at, null);
  assert.equal(m.runs[0].finished_at, null);
  assert.deepEqual(validate(schema, m, STRICT), []);
});

test('buildManifest: a resumed run keeps the first start and appends to runs', () => {
  const first = build();
  const second = build({ previous: first, run: RUN({ started_at: '2026-11-27T09:00:00.000Z', finished_at: '2026-11-27T09:01:00.000Z' }) });
  assert.equal(second.started_at, '2026-11-26T10:00:00.000Z');
  assert.equal(second.finished_at, '2026-11-27T09:01:00.000Z');
  assert.equal(second.runs.length, 2);
  assert.deepEqual(second.runs[0], first.runs[0]);
  assert.deepEqual(validate(schema, second, STRICT), []);
});

test('fileStats: checksum, lines (blank and unterminated included) and non-blank lines', async () => {
  const dir = fresh();
  const cases = [['', 0, 0], ['a\n', 1, 1], ['a\n\nb', 3, 2], ['a\n  \n', 2, 1], ['x', 1, 1]];
  for (const [text, lines, nonBlank] of cases) {
    const path = join(dir, 'f.txt');
    writeFileSync(path, text);
    const s = await fileStats(path);
    assert.deepEqual([s.lines, s.nonBlankLines], [lines, nonBlank], JSON.stringify(text));
    assert.equal(s.sha256, sha256(path));
  }
});

// ---------- the CLI writes it ----------

test('a run writes a valid manifest: paths as given, host only, checksums, counts, mode 0600, no key, no prompt text', async (t) => {
  const dir = fresh();
  writePrompts(dir, promptLines(4));
  const mock = await mockFor(t);
  const r = await runCli(['--model', MOCK_MODEL, '--prompts', 'prompts.jsonl', '--out', 'out', '--repeat', '0'], { mock, cwd: dir });
  assert.equal(r.status, 0, r.stderr);
  const out = join(dir, 'out');
  const m = readManifestFile(out);
  assert.deepEqual(validate(schema, m, STRICT), []);
  assert.equal(m.prompts_file.path, 'prompts.jsonl', 'as given, not absolute');
  assert.equal(m.prompts_file.lines, 4);
  assert.equal(m.prompts_file.sha256, sha256(join(dir, 'prompts.jsonl')));
  assert.equal(m.base_url_host, '127.0.0.1');
  assert.deepEqual(m.answers_file, { sha256: sha256(join(out, 'answers.jsonl')), records: 4 });
  assert.deepEqual(m.counts, { ok: 4, failed: 0, skipped_resumed: 0 });
  assert.equal(m.runs.length, 1);
  assert.deepEqual(m.runs[0].counts, { ok: 4, failed: 0, skipped_resumed: 0 });
  assert.ok(m.runs[0].finished_at !== null && m.finished_at === m.runs[0].finished_at);
  assert.equal(m.runs[0].interrupted, false);
  assert.equal(m.runs[0].stopped_reason, null);
  const text = readFileSync(join(out, 'manifest.json'), 'utf8');
  assert.ok(text.startsWith('{\n  "format": "fineport.baseline.v1",'), 'pretty-printed with 2 spaces');
  assert.ok(!text.includes(KEY) && !text.includes('sk-'), 'no key');
  assert.ok(!text.includes('question'), 'no prompt text');
  assert.ok(!existsSync(join(out, 'manifest.json.tmp')));
  if (POSIX) assert.equal(statSync(join(out, 'manifest.json')).mode & 0o777, 0o600);
});

test('two runs (the second resumed): runs.length 2 and every count right', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const lines = promptLines(8);
  for (const i of [1, 4, 6]) lines[i].messages[0].content += ' BAD';
  const prompts = writePrompts(dir, lines);
  assert.equal((await runCli(baseArgs(prompts, out), { mock: await mockFor(t, { badRequestMarker: 'BAD' }) })).status, 1);
  const first = readManifestFile(out);
  assert.deepEqual(first.counts, { ok: 5, failed: 3, skipped_resumed: 0 });

  assert.equal((await runCli(baseArgs(prompts, out), { mock: await mockFor(t) })).status, 0);
  const m = readManifestFile(out);
  assert.deepEqual(validate(schema, m, STRICT), []);
  assert.equal(m.runs.length, 2);
  assert.deepEqual(m.runs.map((x) => x.counts), [{ ok: 5, failed: 3, skipped_resumed: 0 }, { ok: 3, failed: 0, skipped_resumed: 5 }]);
  assert.deepEqual(m.counts, { ok: 8, failed: 0, skipped_resumed: 5 });
  assert.equal(m.answers_file.records, 8);
  assert.equal(m.started_at, first.started_at, 'start of the first run');
  assert.equal(m.finished_at, m.runs[1].finished_at);
});

test('changing one byte of answers.jsonl after a run changes its checksum', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  assert.equal((await runCli(baseArgs(writePrompts(dir, promptLines(2)), out), { mock: await mockFor(t) })).status, 0);
  const path = join(out, 'answers.jsonl');
  const { answers_file: recorded } = readManifestFile(out);
  assert.equal(sha256(path), recorded.sha256);
  const bytes = readFileSync(path);
  const at = bytes.indexOf(Buffer.from('"line":1')) + 7;
  bytes[at] = '2'.charCodeAt(0);
  writeFileSync(path, bytes);
  assert.notEqual(sha256(path), recorded.sha256, 'the edit is detected');
});

test('a fatal error: the manifest records stopped_reason', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const r = await runCli(baseArgs(writePrompts(dir, promptLines(3)), out), { mock: await mockFor(t, { insufficientQuota: true }) });
  assert.equal(r.status, 2);
  const m = readManifestFile(out);
  assert.deepEqual(validate(schema, m, STRICT), []);
  assert.equal(m.runs[0].stopped_reason, 'insufficient_quota');
  assert.equal(m.runs[0].interrupted, false);
  assert.ok(m.finished_at !== null);
});

test('Ctrl-C: the manifest is still written, with interrupted true', { skip: !POSIX && 'POSIX signals' }, async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  let stop;
  const r = await runCli([...baseArgs(writePrompts(dir, promptLines(30)), out), '--concurrency', '2'], {
    mock: await mockFor(t, { slowMs: 150 }),
    onSpawn: (child) => { stop = whenLines(join(out, 'answers.jsonl'), 2, () => child.kill('SIGINT')); },
  });
  stop();
  assert.equal(r.status, 130, r.stderr);
  const m = readManifestFile(out);
  assert.deepEqual(validate(schema, m, STRICT), []);
  assert.equal(m.runs[0].interrupted, true);
  assert.ok(m.runs[0].finished_at !== null);
  assert.equal(m.runs[0].counts.ok, answers(out).length);
});

test('a hard crash mid-run leaves a valid in-progress manifest (finished_at null); the next run appends', { skip: !POSIX && 'POSIX signals' }, async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const prompts = writePrompts(dir, promptLines(30));
  let stop;
  const r = await runCli([...baseArgs(prompts, out), '--concurrency', '2'], {
    mock: await mockFor(t, { slowMs: 150 }),
    onSpawn: (child) => { stop = whenLines(join(out, 'answers.jsonl'), 2, () => child.kill('SIGKILL')); },
  });
  stop();
  assert.equal(r.signal, 'SIGKILL');
  const crashed = readManifestFile(out);
  assert.deepEqual(validate(schema, crashed, STRICT), []);
  assert.equal(crashed.finished_at, null);
  assert.equal(crashed.runs.length, 1);
  assert.equal(crashed.runs[0].finished_at, null);

  const mock = await mockFor(t);
  const r2 = await runCli([...baseArgs(prompts, out), '--concurrency', '2'], { mock });
  assert.equal(r2.status, 0, r2.stderr);
  const m = readManifestFile(out);
  assert.deepEqual(validate(schema, m, STRICT), []);
  assert.equal(m.runs.length, 2);
  assert.equal(m.runs[0].finished_at, null, 'the crashed run stays marked as never finished');
  assert.ok(m.runs[1].finished_at !== null && m.finished_at === m.runs[1].finished_at);
  assert.equal(chatCount(mock) + m.runs[1].counts.skipped_resumed, 30);
  assert.deepEqual(m.counts, { ok: 30, failed: 0, skipped_resumed: m.runs[1].counts.skipped_resumed });
});

// ---------- never written when nothing ran ----------

test('a refused resume, bad input or a missing key leaves the existing manifest byte-for-byte identical', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const prompts = writePrompts(dir, promptLines(2));
  assert.equal((await runCli([...baseArgs(prompts, out), '--seed', '1'], { mock: await mockFor(t) })).status, 0);
  const before = readFileSync(join(out, 'manifest.json'));
  const broken = join(dir, 'broken.jsonl');
  writeFileSync(broken, '{"prompt": \n');

  const mock = await mockFor(t);
  const cases = [
    ['resume refused (--seed)', baseArgs(prompts, out), {}],
    ['resume refused (--model)', ['--model', 'ft:other', '--prompts', prompts, '--out', out], {}],
    ['bad prompts file', [...baseArgs(broken, out), '--seed', '1'], {}],
    ['missing key', [...baseArgs(prompts, out), '--seed', '1'], { OPENAI_API_KEY: '' }],
    ['bad option', [...baseArgs(prompts, out), '--seed', '1', '--concurrency', '0'], {}],
  ];
  for (const [name, args, env] of cases) {
    const r = await runCli(args, { mock, env });
    assert.equal(r.status, 2, `${name}: ${r.stderr}`);
    assert.deepEqual(readFileSync(join(out, 'manifest.json')), before, name);
  }
  assert.equal(mock.requests.length, 0);
});

test('resume checks now work from the real manifest: a run with --seed 1, then one without, is refused', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const prompts = writePrompts(dir, promptLines(1));
  assert.equal((await runCli([...baseArgs(prompts, out), '--seed', '1'], { mock: await mockFor(t) })).status, 0);
  const mock = await mockFor(t);
  const r = await runCli(baseArgs(prompts, out), { mock });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--seed was 1, this run doesn't set it\./);
  assert.equal(mock.requests.length, 0);
});

test('an empty folder that has never run gets no manifest from a refused start', async () => {
  const dir = fresh();
  const out = join(dir, 'out');
  mkdirSync(out);
  const r = await runCli(baseArgs(join(dir, 'missing.jsonl'), out));
  assert.equal(r.status, 2);
  assert.ok(!existsSync(join(out, 'manifest.json')));
});
