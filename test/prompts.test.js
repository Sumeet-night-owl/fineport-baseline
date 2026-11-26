import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadPrompts, readSystemPrompt, PromptsFileError } from '../src/prompts.js';
import { canonicalSha256 } from '../src/canonical-json.js';

const dir = mkdtempSync(join(tmpdir(), 'fineport-prompts-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
let n = 0;

/** Write `content` to a fresh prompts file and return its path. */
function file(content) {
  const path = join(dir, `prompts-${++n}.jsonl`);
  writeFileSync(path, content);
  return path;
}
const jsonl = (...lines) => `${lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n')}\n`;
const load = (content, opts) => loadPrompts(file(content), opts);

/** Load and expect a PromptsFileError; returns its listed errors. */
async function errorsOf(content, opts) {
  const e = await load(content, opts).then(() => null, (err) => err);
  assert.ok(e instanceof PromptsFileError, `expected PromptsFileError, got ${e}`);
  return e.errors;
}

const SYSTEM = 'You are Acme support. Classify the ticket.';
const USER = 'My order arrived broken. Can I get a refund?';

// ---------- accepted shapes ----------

test('chat lines: extra fields pass through, metadata is split off, id is used', async () => {
  const { prompts, warnings } = await load(jsonl(
    { id: 'a', messages: [{ role: 'user', content: 'hi' }], response_format: { type: 'json_object' }, max_tokens: 50, metadata: { k: 1 } },
  ));
  assert.deepEqual(warnings, []);
  assert.deepEqual(prompts, [{
    id: 'a',
    line: 1,
    body: { messages: [{ role: 'user', content: 'hi' }], response_format: { type: 'json_object' }, max_tokens: 50 },
    reference: null,
    metadata: { k: 1 },
    requestSha256: canonicalSha256({ messages: [{ role: 'user', content: 'hi' }], response_format: { type: 'json_object' }, max_tokens: 50 }),
  }]);
});

test('FORMAT.md test vector 1: id, metadata and the trailing assistant are removed before hashing', async () => {
  const { prompts } = await load(jsonl(
    { id: 't-14', messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: USER }, { role: 'assistant', content: 'refund' }], metadata: { expected_label: 'refund' } },
  ));
  const [p] = prompts;
  assert.equal(p.id, 't-14');
  assert.equal(p.requestSha256, 'd60aff1d1c4f0e70ec55952f736bce5b9a0767c9a8bf674f931438fbf4f87e76');
  assert.deepEqual(p.body, { messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: USER }] });
  assert.deepEqual(p.reference, { role: 'assistant', content: 'refund' });
  assert.deepEqual(p.metadata, { expected_label: 'refund' });
});

test('the example answer record agrees: same request_sha256 and messages', async () => {
  const record = JSON.parse(readFileSync(new URL('./fixtures/answer-ok.json', import.meta.url), 'utf8'));
  const { prompts } = await load(jsonl({ id: record.id, messages: [...record.request.messages, record.reference], metadata: record.metadata }));
  assert.equal(prompts[0].requestSha256, record.request_sha256);
  assert.deepEqual(prompts[0].body.messages, record.request.messages);
});

test('prompt lines with --system: system message first, then the user message', async () => {
  const { prompts, warnings } = await load(jsonl({ prompt: USER, temperature: 0.7 }), { systemPrompt: SYSTEM });
  assert.deepEqual(warnings, []);
  assert.deepEqual(prompts[0].body, { temperature: 0.7, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: USER }] });
});

test('prompt lines without --system: user message only, and one warning', async () => {
  const { prompts, warnings } = await load(jsonl({ prompt: 'a' }, { prompt: 'b' }));
  assert.deepEqual(prompts.map((p) => p.body), [{ messages: [{ role: 'user', content: 'a' }] }, { messages: [{ role: 'user', content: 'b' }] }]);
  assert.deepEqual(warnings, ['No --system file given; prompts are sent without a system prompt. Use the same system prompt your app uses.']);
});

test('the system prompt is part of request_sha256 for prompt lines', async () => {
  const [a] = (await load(jsonl({ prompt: 'x' }), { systemPrompt: 'one' })).prompts;
  const [b] = (await load(jsonl({ prompt: 'x' }), { systemPrompt: 'two' })).prompts;
  assert.notEqual(a.requestSha256, b.requestSha256);
});

test('--system with only chat lines: ignored, with a warning', async () => {
  const { prompts, warnings } = await load(jsonl({ messages: [{ role: 'user', content: 'hi' }] }), { systemPrompt: SYSTEM });
  assert.equal(prompts[0].body.messages.length, 1);
  assert.match(warnings[0], /^--system is only used for \{"prompt": \.\.\.\} lines/);
});

test('an assistant turn that only calls tools may have null content', async () => {
  const messages = [
    { role: 'user', content: 'weather?' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'w', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'sunny' },
    { role: 'user', content: 'thanks' },
  ];
  const { prompts } = await load(jsonl({ messages }));
  assert.deepEqual(prompts[0].body.messages, messages);
});

// ---------- training-format lines ----------

test('training-format lines: reference kept, assistant not in body', async () => {
  const { prompts } = await load(jsonl({ id: 'x', messages: [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }] }));
  assert.deepEqual(prompts[0].body.messages, [{ role: 'user', content: 'q' }]);
  assert.deepEqual(prompts[0].reference, { role: 'assistant', content: 'a' });
});

test('training-examples warning only when more than 20% of prompts end with an assistant message', async () => {
  const plain = (i) => ({ id: `p${i}`, prompt: `q${i}` });
  const trained = (i) => ({ id: `t${i}`, messages: [{ role: 'user', content: `q${i}` }, { role: 'assistant', content: 'a' }] });
  const at20 = await load(jsonl(trained(1), plain(2), plain(3), plain(4), plain(5)), { systemPrompt: 's' });
  assert.deepEqual(at20.warnings, []);
  const over = await load(jsonl(trained(1), trained(2), plain(3), plain(4), plain(5)), { systemPrompt: 's' });
  assert.deepEqual(over.warnings, ['2 of 5 prompts end with an assistant message. These look like training examples. Real production prompts the model never trained on make a fairer test.']);
});

// ---------- ids ----------

test('missing ids become h-<12 hex of request_sha256>', async () => {
  const { prompts } = await load(jsonl({ prompt: 'a' }), { systemPrompt: 's' });
  assert.match(prompts[0].id, /^h-[0-9a-f]{12}$/);
  assert.equal(prompts[0].id, `h-${prompts[0].requestSha256.slice(0, 12)}`);
});

test('content ids stay the same after deleting or reordering other lines', async () => {
  const lines = [{ prompt: 'a' }, { prompt: 'b' }, { prompt: 'c' }];
  const ids = async (ls) => Object.fromEntries((await load(jsonl(...ls), { systemPrompt: 's' })).prompts.map((p) => [p.body.messages[1].content, p.id]));
  const all = await ids(lines);
  const without = await ids([lines[0], lines[2]]);
  const reordered = await ids([lines[2], lines[0], lines[1]]);
  assert.equal(without.a, all.a);
  assert.equal(without.c, all.c);
  assert.deepEqual(reordered, all);
});

test('identical prompts get -2, -3 in file order', async () => {
  const { prompts } = await load(jsonl({ prompt: 'same' }, { prompt: 'other' }, { prompt: 'same' }, { prompt: 'same', metadata: { differs: 'only in metadata' } }), { systemPrompt: 's' });
  const base = prompts[0].id;
  assert.deepEqual(prompts.map((p) => p.id), [base, prompts[1].id, `${base}-2`, `${base}-3`]);
});

test('non-string ids are converted with String()', async () => {
  const { prompts } = await load(jsonl({ id: 7, prompt: 'a' }, { id: 1.5, prompt: 'b' }), { systemPrompt: 's' });
  assert.deepEqual(prompts.map((p) => p.id), ['7', '1.5']);
});

test('duplicate ids are an error listing both line numbers', async () => {
  const errors = await errorsOf(jsonl({ id: 'x', prompt: 'a' }, { id: 'y', prompt: 'b' }, { id: 'x', prompt: 'c' }));
  assert.deepEqual(errors, [`prompts-${n}.jsonl line 3: duplicate id "x" (also on line 1). Ids must be unique.`]);
});

test('ids and roles from the file are printed with control characters escaped', async () => {
  const id = 'x\u001b[2J';
  const errors = await errorsOf(jsonl({ id, prompt: 'a' }, { id, prompt: 'b' }, { messages: [{ role: 'u\u001b[31m', content: 'hi' }] }));
  assert.ok(errors.some((e) => e.includes('duplicate id "x\\u001b[2J"')), errors.join('\n'));
  assert.ok(errors.some((e) => e.includes('unknown role "u\\u001b[31m"')), errors.join('\n'));
  for (const e of errors) assert.doesNotMatch(e, /[\u0000-\u001f]/);
  const long = await errorsOf(jsonl({ id: 'y'.repeat(200), prompt: 'a' }, { id: 'y'.repeat(200), prompt: 'b' }));
  assert.ok(long[0].includes(`duplicate id "${'y'.repeat(80)}…"`), long[0]);
});

test('an explicit id that collides with a content id is a duplicate too', async () => {
  const { prompts } = await load(jsonl({ prompt: 'a' }), { systemPrompt: 's' });
  const errors = await errorsOf(jsonl({ prompt: 'a' }, { id: prompts[0].id, prompt: 'b' }), { systemPrompt: 's' });
  assert.match(errors[0], /line 2: duplicate id "h-[0-9a-f]{12}" \(also on line 1\)/);
});

// ---------- file handling ----------

test('prompts keep file order; line numbers are 1-based and count blank lines', async () => {
  const { prompts } = await load(`\n${JSON.stringify({ id: 'b', prompt: 'x' })}\n   \n\n${JSON.stringify({ id: 'a', prompt: 'y' })}\n`, { systemPrompt: 's' });
  assert.deepEqual(prompts.map((p) => [p.id, p.line]), [['b', 2], ['a', 5]]);
});

test('CRLF line endings and a UTF-8 BOM give the same result as plain LF', async () => {
  const lines = [{ id: 'a', prompt: 'x' }, { id: 'b', messages: [{ role: 'user', content: 'y' }] }];
  const lf = await load(jsonl(...lines), { systemPrompt: 's' });
  const crlfBom = await load(`\uFEFF${jsonl(...lines).replace(/\n/g, '\r\n')}`, { systemPrompt: 's' });
  assert.deepEqual(crlfBom, lf);
});

test('a last line without a trailing newline is read', async () => {
  const { prompts } = await load(JSON.stringify({ id: 'a', prompt: 'x' }), { systemPrompt: 's' });
  assert.equal(prompts.length, 1);
});

test('the input file is never modified', async () => {
  const path = file(jsonl({ id: 'a', prompt: 'x' }, '{bad'));
  const before = { bytes: readFileSync(path), mtimeMs: statSync(path).mtimeMs };
  await loadPrompts(path).catch(() => {});
  await loadPrompts(path, { systemPrompt: 's' }).catch(() => {});
  assert.deepEqual(readFileSync(path), before.bytes);
  assert.equal(statSync(path).mtimeMs, before.mtimeMs);
});

// ---------- errors ----------

test('empty file and blank-only file are errors', async () => {
  for (const content of ['', '\n\n  \n']) {
    const errors = await errorsOf(content);
    assert.match(errors[0], /no prompts found\. The file is empty or has only blank lines\.$/);
  }
});

test('invalid JSON: line number and column, never the line text', async () => {
  const secret = 'CUSTOMER-SECRET-TEXT';
  const errors = await errorsOf(jsonl({ id: 'ok', prompt: 'x' }, `{"id": "t-14", "prompt": "${secret}" oops}`, `{"prompt": "${secret}`));
  assert.equal(errors.length, 2);
  assert.match(errors[0], /^prompts-\d+\.jsonl line 2: invalid JSON( at column \d+)?\. Each line must be one complete JSON object\.$/);
  assert.match(errors[1], /^prompts-\d+\.jsonl line 3: invalid JSON/);
  for (const e of errors) assert.ok(!e.includes(secret) && !e.includes('t-14'), e);
});

test('shape problems are reported per line, without prompt text', async () => {
  const cases = [
    [[1, 2], /must be a JSON object/],
    ['"just a string"', /must be a JSON object/],
    [{ id: 'a' }, /needs "messages" \(a Chat Completions body\) or "prompt" \(text\)\./],
    [{ prompt: 'x', messages: [{ role: 'user', content: 'x' }] }, /has both "prompt" and "messages"/],
    [{ prompt: '' }, /"prompt" must be a non-empty string/],
    [{ prompt: 5 }, /"prompt" must be a non-empty string/],
    [{ messages: [] }, /"messages" must be a non-empty array/],
    [{ messages: 'hi' }, /"messages" must be a non-empty array/],
    [{ messages: ['hi'] }, /messages\[0\] must be an object/],
    [{ messages: [{ content: 'hi' }] }, /messages\[0\] has no "role"/],
    [{ messages: [{ role: 'usr', content: 'hi' }] }, /messages\[0\] has an unknown role "usr"\. Use system, user, assistant, tool or developer\./],
    [{ messages: [{ role: 'user', content: 'a' }, { role: 'user' }] }, /messages\[1\] \(user\) needs a "content" string or array/],
    [{ messages: [{ role: 'user', content: 3 }] }, /messages\[0\] \(user\) needs a "content"/],
    [{ messages: [{ role: 'assistant', content: 'only' }] }, /has only an assistant message, so there is nothing to send/],
    [{ id: { x: 1 }, prompt: 'a' }, /"id" must be a string or a number/],
    [{ id: '', prompt: 'a' }, /"id" is empty/],
    [{ prompt: 'a', metadata: 'tag' }, /"metadata" must be an object/],
  ];
  for (const [line, re] of cases) {
    const errors = await errorsOf(jsonl(line), { systemPrompt: 's' });
    assert.equal(errors.length, 1, JSON.stringify(line));
    assert.match(errors[0], /^prompts-\d+\.jsonl line 1: /);
    assert.match(errors[0], re, JSON.stringify(line));
  }
});

test('a string with an unpaired surrogate is a line error', async () => {
  const errors = await errorsOf('{"prompt": "bad \\ud800 text"}\n', { systemPrompt: 's' });
  assert.match(errors[0], /line 1: contains text that can't be stored exactly/);
});

test('all problems are collected in one pass, up to 20, with a count of the rest', async () => {
  const lines = Array.from({ length: 25 }, (_, i) => (i % 2 ? '{bad' : { id: 'dup', prompt: 'x' }));
  const e = await load(jsonl(...lines), { systemPrompt: 's' }).catch((err) => err);
  assert.ok(e instanceof PromptsFileError);
  assert.equal(e.errors.length, 20);
  assert.match(e.message, /^Found 24 problems in the prompts file\. Fix them and run again:\n/);
  assert.match(e.message, /\n\.\.\.and 4 more\.$/);
});

test('null id and null metadata are treated as missing', async () => {
  const { prompts } = await load(jsonl({ id: null, prompt: 'a', metadata: null }), { systemPrompt: 's' });
  assert.match(prompts[0].id, /^h-/);
  assert.equal(prompts[0].metadata, null);
});

// ---------- n ----------

test('"n" other than 1 is a line error on both line shapes, before anything is sent', async () => {
  for (const value of [2, 0, '2', 1.5, true, [1]]) {
    for (const line of [{ prompt: 'q', n: value }, { messages: [{ role: 'user', content: 'q' }], n: value }]) {
      const errors = await errorsOf(jsonl(line), { systemPrompt: 's' });
      assert.equal(errors.length, 1, JSON.stringify(line));
      assert.match(errors[0], /^prompts-\d+\.jsonl line 1: "n" must be 1 or left out: only one answer per prompt is recorded\.$/, JSON.stringify(line));
    }
  }
});

test('"n": 1, "n": null and no "n" are accepted, and n is kept in the body as given', async () => {
  const { prompts } = await load(jsonl({ id: 'a', prompt: 'q', n: 1 }, { id: 'b', prompt: 'q', n: null }, { id: 'c', prompt: 'q' }), { systemPrompt: 's' });
  assert.equal(prompts[0].body.n, 1);
  assert.equal(prompts[1].body.n, null);
  assert.ok(!('n' in prompts[2].body));
});

test('the n error is collected with other problems, with the line number only', async () => {
  const errors = await errorsOf(jsonl({ id: 'a', prompt: 'q' }, { id: 'b', prompt: 'q', n: 3 }, '{bad'), { systemPrompt: 's' });
  assert.equal(errors.length, 2);
  assert.match(errors[0], /line 2: "n" must be 1 or left out/);
  assert.ok(!/column/.test(errors[0]));
});

// ---------- warnings ----------

test('the developer role is sent unchanged, with a warning', async () => {
  const { prompts, warnings } = await load(jsonl({ messages: [{ role: 'developer', content: 'rules' }, { role: 'user', content: 'hi' }] }));
  assert.equal(prompts[0].body.messages[0].role, 'developer');
  assert.deepEqual(warnings, ['1 prompt uses the "developer" role. Fine-tuned GPT-4o/4.1 models may not accept it; it\'s sent unchanged, as your app sends it.']);
});

// ---------- --system file ----------

test('readSystemPrompt removes a BOM and one trailing newline, nothing else', async () => {
  const cases = [
    ['Be terse.\n', 'Be terse.'],
    ['Be terse.\r\n', 'Be terse.'],
    ['\uFEFFBe terse.', 'Be terse.'],
    ['Be terse.\n\n', 'Be terse.\n'],
    ['  Be terse.  ', '  Be terse.  '],
    ['line 1\nline 2\n', 'line 1\nline 2'],
  ];
  for (const [content, expected] of cases) {
    const path = join(dir, `system-${++n}.txt`);
    writeFileSync(path, content);
    assert.equal(await readSystemPrompt(path), expected, JSON.stringify(content));
  }
});

// ---------- the bin ----------

const bin = fileURLToPath(new URL('../bin/fineport-baseline.js', import.meta.url));
// Offline: a closed localhost port, a temporary --out, no retries.
let outCount = 0;
const run = (args) => spawnSync(process.execPath, [bin, ...args, '--out', join(dir, `out-${++outCount}`), '--max-retries', '0'], {
  encoding: 'utf8',
  env: { PATH: process.env.PATH, OPENAI_API_KEY: 'sk-test-SECRET-1234567890', FINEPORT_TEST_BASE_URL: 'http://127.0.0.1:9/v1' },
});

test('bin: a broken prompts file exits 2 and lists every problem on stderr, without prompt text', () => {
  const path = file(jsonl({ id: 'a', prompt: 'SECRET-PROMPT' }, '{"prompt": "SECRET-PROMPT"', { id: 'a', prompt: 'x' }));
  const r = run(['--model', 'ft:x', '--prompts', path]);
  assert.equal(r.status, 2);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /^Found 2 problems in the prompts file/);
  assert.match(r.stderr, /line 2: invalid JSON/);
  assert.match(r.stderr, /line 3: duplicate id "a" \(also on line 1\)/);
  assert.ok(!r.stderr.includes('SECRET-PROMPT'));
});

test('bin: --system text is used, and its trailing newline is not sent', () => {
  const system = join(dir, 'sys.txt');
  writeFileSync(system, 'Be terse.\n');
  const r = run(['--model', 'ft:x', '--prompts', file(jsonl({ prompt: 'hi' })), '--system', system]);
  assert.equal(r.status, 1, 'the one prompt fails offline');
  assert.match(r.stderr, /Read 1 prompt\./);
  assert.ok(!r.stderr.includes('Warning: No --system'), r.stderr);
});
