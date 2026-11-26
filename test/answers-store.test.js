import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, statSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, ANSWERS, REMOVED } from '../src/answers-store.js';
import { ResumeError } from '../src/resume.js';

const MODEL = 'ft:gpt-4o-mini:acme::abc';
const root = mkdtempSync(join(tmpdir(), 'fineport-store-'));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
let n = 0;
const freshDir = () => join(root, `out-${++n}`);
const POSIX = process.platform !== 'win32';

const prompt = (id, line, sha = `sha-${id}`) => ({ id, line, requestSha256: sha });
const record = (id, line, status = 'ok', extra = {}) => ({
  format: 'fineport.baseline.v1', id, request_sha256: `sha-${id}`, line, status,
  request: { model: MODEL, messages: [] }, ...extra,
});
const jsonl = (...records) => records.map((r) => `${JSON.stringify(r)}\n`).join('');
const readLines = (path) => readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

async function open(dir, prompts, extra = {}) {
  const warnings = [];
  const store = await openStore(dir, { prompts, model: MODEL, warn: (w) => warnings.push(w), ...extra });
  return { store, warnings };
}

// ---------- folder ----------

test('a new folder is created with mode 0700, files 0600, and a .gitignore containing *', { skip: !POSIX && 'POSIX modes' }, async () => {
  const dir = join(freshDir(), 'nested');
  const { store } = await open(dir, [prompt('a', 1)]);
  await store.append(record('a', 1));
  await store.compact();
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, ANSWERS)).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, '.gitignore')).mode & 0o777, 0o600);
  assert.match(readFileSync(join(dir, '.gitignore'), 'utf8'), /^# fineport-baseline output: .*Don't commit it\.\n\*\n$/);
});

test('.gitignore is written on every platform and never overwritten', async () => {
  const dir = freshDir();
  await (await open(dir, [])).store.compact();
  assert.match(readFileSync(join(dir, '.gitignore'), 'utf8'), /^\*$/m);
  const other = freshDir();
  mkdirSync(other, { mode: 0o700 });
  writeFileSync(join(other, '.gitignore'), 'mine\n');
  await (await open(other, [])).store.compact();
  assert.equal(readFileSync(join(other, '.gitignore'), 'utf8'), 'mine\n');
});

test('an existing folder readable by others gets one warning and keeps its mode', { skip: !POSIX && 'POSIX modes' }, async () => {
  const dir = freshDir();
  mkdirSync(dir, { mode: 0o700 });
  chmodSync(dir, 0o755);
  const { store, warnings } = await open(dir, [], { label: './out' });
  await store.compact();
  assert.equal(statSync(dir).mode & 0o777, 0o755);
  assert.deepEqual(warnings, ['./out can be read by other users on this computer (mode 755). It holds production prompts and answers; consider chmod 700.']);
});

// ---------- appending and resume ----------

test('shouldSkip: only when the latest record is ok and request_sha256 matches', async () => {
  const dir = freshDir();
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, ANSWERS), jsonl(record('a', 1, 'failed'), record('a', 1), record('b', 2, 'failed'), record('c', 3)));
  const { store } = await open(dir, [prompt('a', 1), prompt('b', 2), prompt('c', 3, 'changed'), prompt('d', 4)]);
  assert.equal(store.shouldSkip(prompt('a', 1)), true, 'latest wins');
  assert.equal(store.shouldSkip(prompt('b', 2)), false, 'failed');
  assert.equal(store.shouldSkip(prompt('c', 3, 'changed')), false, 'content changed');
  assert.equal(store.shouldSkip(prompt('d', 4)), false, 'never answered');
  await store.compact();
});

test('200 concurrent appends produce 200 valid lines', async () => {
  const dir = freshDir();
  const prompts = Array.from({ length: 200 }, (_, i) => prompt(`p${i}`, i + 1));
  const { store } = await open(dir, prompts);
  const big = 'x'.repeat(5000);
  await Promise.all(prompts.map((p) => store.append(record(p.id, p.line, 'ok', { output_text: big }))));
  const raw = readFileSync(join(dir, ANSWERS), 'utf8');
  const lines = raw.split('\n');
  assert.equal(lines.pop(), '', 'ends with a newline');
  assert.equal(lines.length, 200);
  assert.deepEqual(new Set(lines.map((l) => JSON.parse(l).id)).size, 200);
  await store.compact();
});

test('append after compact is refused', async () => {
  const { store } = await open(freshDir(), [prompt('a', 1)]);
  await store.compact();
  await assert.rejects(store.append(record('a', 1)), /already closed/);
});

// ---------- partial last line (BASE-0006) ----------

test('a half-written last line is cut off before the next append, with a warning that has no content', async () => {
  const dir = freshDir();
  mkdirSync(dir, { mode: 0o700 });
  const half = JSON.stringify(record('b', 2, 'ok', { output_text: 'SECRET-ANSWER' })).slice(0, 60);
  writeFileSync(join(dir, ANSWERS), jsonl(record('a', 1)) + half);
  const { store, warnings } = await open(dir, [prompt('a', 1), prompt('b', 2)]);
  assert.deepEqual(warnings, [`${ANSWERS} line 2 was cut off by an interrupted write; it was removed and that prompt will be sent again.`]);
  assert.equal(store.shouldSkip(prompt('b', 2)), false, 'the half-written prompt is sent again');
  await store.append(record('b', 2));
  const lines = readFileSync(join(dir, ANSWERS), 'utf8').split('\n').filter(Boolean);
  assert.equal(lines.length, 2);
  assert.deepEqual(lines.map((l) => JSON.parse(l).id), ['a', 'b'], 'every line is valid JSON');
  assert.ok(!warnings.join('').includes('SECRET'));
  await store.compact();
});

test('a complete record missing only its final newline is kept', async () => {
  const dir = freshDir();
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, ANSWERS), jsonl(record('a', 1)) + JSON.stringify(record('b', 2)));
  const { store, warnings } = await open(dir, [prompt('a', 1), prompt('b', 2)]);
  assert.deepEqual(warnings, []);
  assert.equal(store.shouldSkip(prompt('b', 2)), true);
  await store.append(record('c', 3));
  assert.deepEqual(readLines(join(dir, ANSWERS)).map((r) => r.id), ['a', 'b', 'c']);
  await store.compact();
});

test('a file that is only a half line becomes empty; unreadable middle lines are skipped by line number', async () => {
  const dir = freshDir();
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, ANSWERS), '{"format":"fineport.baseline.v1","id":"a"');
  const first = await open(dir, [prompt('a', 1)]);
  assert.equal(readFileSync(join(dir, ANSWERS), 'utf8'), '');
  await first.store.compact();

  writeFileSync(join(dir, ANSWERS), `${jsonl(record('a', 1))}not json SECRET\n{"no":"id"}\n${jsonl(record('b', 2))}`);
  const { store, warnings } = await open(dir, [prompt('a', 1), prompt('b', 2)]);
  assert.deepEqual(warnings, [`${ANSWERS}: 2 lines couldn't be read (line 2, 3) and were ignored; those prompts will be sent again.`]);
  assert.equal(store.shouldSkip(prompt('b', 2)), true);
  await store.compact();
});

// ---------- compaction ----------

test('compact keeps the latest record per prompt, in prompt-file order, with the current line numbers', async () => {
  const dir = freshDir();
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, ANSWERS), jsonl(record('b', 2, 'failed'), record('a', 1)));
  const { store } = await open(dir, [prompt('b', 1), prompt('a', 5), prompt('c', 9)]);
  await store.append(record('b', 2));
  const counts = await store.compact();
  assert.deepEqual(counts, { ok: 2, failed: 0, moved: 0, restored: 0 });
  const lines = readLines(join(dir, ANSWERS));
  assert.deepEqual(lines.map((r) => [r.id, r.line, r.status]), [['b', 1, 'ok'], ['a', 5, 'ok']]);
  assert.ok(!existsSync(join(dir, `${ANSWERS}.tmp`)));
  const before = readFileSync(join(dir, ANSWERS), 'utf8');
  await store.compact();
  assert.equal(readFileSync(join(dir, ANSWERS), 'utf8'), before, 'idempotent');
});

// ---------- removed prompts (BASE-0006) ----------

test('answers for prompts no longer in the file move to answers.removed.jsonl, never deleted', async () => {
  const dir = freshDir();
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, ANSWERS), jsonl(record('a', 1), record('b', 2), record('c', 3)));
  const { store } = await open(dir, [prompt('b', 1)]);
  assert.deepEqual(await store.compact(), { ok: 1, failed: 0, moved: 2, restored: 0 });
  assert.deepEqual(readLines(join(dir, ANSWERS)).map((r) => r.id), ['b']);
  assert.deepEqual(readLines(join(dir, REMOVED)).map((r) => r.id).sort(), ['a', 'c']);
  if (POSIX) assert.equal(statSync(join(dir, REMOVED)).mode & 0o777, 0o600);
});

test('a removed prompt that comes back is restored without being re-sent', async () => {
  const dir = freshDir();
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, ANSWERS), jsonl(record('b', 1)));
  writeFileSync(join(dir, REMOVED), jsonl(record('a', 7), record('c', 8)));
  const { store } = await open(dir, [prompt('a', 1), prompt('b', 2)]);
  assert.equal(store.shouldSkip(prompt('a', 1)), true, 'counts as answered');
  assert.deepEqual(await store.compact(), { ok: 2, failed: 0, moved: 0, restored: 1 });
  assert.deepEqual(readLines(join(dir, ANSWERS)).map((r) => [r.id, r.line]), [['a', 1], ['b', 2]]);
  assert.deepEqual(readLines(join(dir, REMOVED)).map((r) => r.id), ['c'], 'the rest stays');
});

test('answers.removed.jsonl is deleted once every answer in it is back', async () => {
  const dir = freshDir();
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, REMOVED), jsonl(record('a', 1)));
  const { store } = await open(dir, [prompt('a', 1)]);
  await store.compact();
  assert.ok(!existsSync(join(dir, REMOVED)));
  assert.deepEqual(readLines(join(dir, ANSWERS)).map((r) => r.id), ['a']);
});

test('a newer answer in answers.jsonl wins over the same id in answers.removed.jsonl', async () => {
  const dir = freshDir();
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, ANSWERS), jsonl(record('a', 1, 'ok', { output_text: 'new' })));
  writeFileSync(join(dir, REMOVED), jsonl(record('a', 1, 'ok', { output_text: 'old' })));
  const { store } = await open(dir, [prompt('a', 1)]);
  assert.deepEqual(await store.compact(), { ok: 1, failed: 0, moved: 0, restored: 0 });
  assert.equal(readLines(join(dir, ANSWERS))[0].output_text, 'new');
  assert.ok(!existsSync(join(dir, REMOVED)));
});

// ---------- model check ----------

test('saved answers from another model stop the store before anything changes', async () => {
  for (const file of [ANSWERS, REMOVED]) {
    const dir = freshDir();
    mkdirSync(dir, { mode: 0o700 });
    const content = jsonl({ ...record('a', 1), request: { model: 'ft:other' } }) + '{"half';
    writeFileSync(join(dir, file), content);
    await assert.rejects(open(dir, [prompt('a', 1)], { label: './out' }), (e) => {
      assert.ok(e instanceof ResumeError);
      assert.equal(e.message, `Can't resume in ./out: it has answers from --model ft:other, this run uses ${MODEL}. Re-run with the same --model, or use a new --out folder.`);
      return true;
    });
    assert.equal(readFileSync(join(dir, file), 'utf8'), content, `${file} untouched`);
    assert.ok(!existsSync(join(dir, '.gitignore')), 'nothing written');
  }
});

// ---------- a crash during compaction never loses a record (BASE-0006) ----------
// A folder where the temporary file should go makes that one write fail,
// like a crash at that point.

const ids = (path) => (existsSync(path) ? readLines(path).map((r) => r.id).sort() : []);

test('moving: a failure writing answers.jsonl (the second write) leaves the moved records in both files', async () => {
  const dir = freshDir();
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, ANSWERS), jsonl(record('a', 1), record('b', 2), record('c', 3)));
  const { store } = await open(dir, [prompt('b', 1)]);
  mkdirSync(join(dir, `${ANSWERS}.tmp`));
  await assert.rejects(store.compact());
  assert.deepEqual(ids(join(dir, REMOVED)), ['a', 'c'], 'already in the side file');
  assert.deepEqual(ids(join(dir, ANSWERS)), ['a', 'b', 'c'], 'and still in answers.jsonl');

  rmSync(join(dir, `${ANSWERS}.tmp`), { recursive: true });
  const again = await open(dir, [prompt('b', 1)]);
  assert.deepEqual(await again.store.compact(), { ok: 1, failed: 0, moved: 2, restored: 0 });
  assert.deepEqual(ids(join(dir, ANSWERS)), ['b']);
  assert.deepEqual(ids(join(dir, REMOVED)), ['a', 'c']);
});

test('moving: a failure writing the side file (the first write) leaves answers.jsonl untouched', async () => {
  const dir = freshDir();
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, ANSWERS), jsonl(record('a', 1), record('b', 2)));
  const { store } = await open(dir, [prompt('b', 1)]);
  mkdirSync(join(dir, `${REMOVED}.tmp`));
  await assert.rejects(store.compact());
  assert.deepEqual(ids(join(dir, ANSWERS)), ['a', 'b']);
  assert.deepEqual(ids(join(dir, REMOVED)), []);
});

test('restoring: a failure writing answers.jsonl leaves the restored record in the side file', async () => {
  const dir = freshDir();
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, ANSWERS), jsonl(record('b', 1)));
  writeFileSync(join(dir, REMOVED), jsonl(record('a', 7), record('c', 8)));
  const { store } = await open(dir, [prompt('a', 1), prompt('b', 2)]);
  mkdirSync(join(dir, `${ANSWERS}.tmp`));
  await assert.rejects(store.compact());
  assert.deepEqual(ids(join(dir, REMOVED)), ['a', 'c'], 'a is still only here, and kept');
  assert.deepEqual(ids(join(dir, ANSWERS)), ['b']);
});

test('moving and restoring at once: a failure on the answers.jsonl write loses nothing', async () => {
  const dir = freshDir();
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, ANSWERS), jsonl(record('b', 1), record('d', 2)));
  writeFileSync(join(dir, REMOVED), jsonl(record('a', 7)));
  const { store } = await open(dir, [prompt('a', 1), prompt('b', 2)]);
  mkdirSync(join(dir, `${ANSWERS}.tmp`));
  await assert.rejects(store.compact());
  const everywhere = new Set([...ids(join(dir, ANSWERS)), ...ids(join(dir, REMOVED))]);
  assert.deepEqual([...everywhere].sort(), ['a', 'b', 'd']);
});
