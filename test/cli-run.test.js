// End-to-end: the real CLI against the mock (FIN-13). Every run gets its own
// temporary --out and FINEPORT_TEST_BASE_URL, and never the developer's env.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, renameSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMock, MOCK_MODEL } from './mock-openai.js';
import { validate } from './helpers/validate.js';

const bin = fileURLToPath(new URL('../bin/fineport-baseline.js', import.meta.url));
const schema = JSON.parse(readFileSync(new URL('../schema/answer.v1.schema.json', import.meta.url), 'utf8'));
const KEY = 'sk-test-CLIKEY-1234567890abcdef';
const root = mkdtempSync(join(tmpdir(), 'fineport-cli-'));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
let n = 0;
const fresh = (name = 'case') => { const d = join(root, `${name}-${++n}`); mkdirSync(d); return d; };

/** Run the CLI. Resolves { status, signal, stderr, stdout }. `onSpawn` gets the child. */
function runCli(args, { mock, env = {}, onSpawn } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], {
      env: { PATH: process.env.PATH, OPENAI_API_KEY: KEY, FINEPORT_TEST_BASE_URL: mock ? mock.baseUrl : 'http://127.0.0.1:9/v1', ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (status, signal) => resolve({ status, signal, stdout, stderr }));
    onSpawn?.(child);
  });
}

async function mockFor(t, options) {
  const mock = await createMock(options);
  t.after(() => mock.close());
  return mock;
}

const writePrompts = (dir, lines, name = 'prompts.jsonl') => {
  const path = join(dir, name);
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return path;
};
const promptLines = (count, prefix = 'q') => Array.from({ length: count }, (_, i) => ({ id: `${prefix}${i + 1}`, messages: [{ role: 'user', content: `${prefix} question ${i + 1}` }] }));
const answers = (out) => readFileSync(join(out, 'answers.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const chatCount = (mock) => mock.requests.filter((r) => r.path === '/v1/chat/completions').length;
const sentIds = (mock, prompts) => mock.requests.map((r) => prompts.find((p) => p.messages[0].content === r.body?.messages?.[0]?.content)?.id);
const baseArgs = (prompts, out) => ['--model', MOCK_MODEL, '--prompts', prompts, '--out', out, '--repeat', '0'];

function manifestFor(settings = {}, extra = {}) {
  return {
    format: 'fineport.baseline.v1', model: MOCK_MODEL,
    settings: { temperature_mode: 'zero', max_completion_tokens: null, system_prompt_sha256: null, seed: null, logprobs: false, ...settings },
    ...extra,
  };
}

// ---------- a full run, failures and resume ----------

test('3 prompts fail with 400, then a re-run sends only those 3; one ok record per id, in prompt order', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const lines = promptLines(8);
  for (const i of [1, 4, 6]) lines[i].messages[0].content += ' BAD';
  const prompts = writePrompts(dir, lines);

  const first = await mockFor(t, { badRequestMarker: 'BAD' });
  const r1 = await runCli(baseArgs(prompts, out), { mock: first });
  assert.equal(r1.status, 1, 'finished, some failed (FIN-18)');
  assert.match(r1.stderr, /Answers: 5 ok, 3 failed\. Saved in /);
  assert.match(r1.stderr, /Run the same command again to retry the failed prompts\./);
  assert.equal(chatCount(first), 8);
  assert.deepEqual(answers(out).map((r) => r.status), ['ok', 'failed', 'ok', 'ok', 'failed', 'ok', 'failed', 'ok']);

  const second = await mockFor(t);
  const r2 = await runCli(baseArgs(prompts, out), { mock: second });
  assert.equal(r2.status, 0, r2.stderr);
  assert.match(r2.stderr, /5 prompts already answered in .*; sending the other 3\./);
  assert.deepEqual(sentIds(second, lines).sort(), ['q2', 'q5', 'q7']);
  const final = answers(out);
  assert.deepEqual(final.map((r) => r.id), lines.map((l) => l.id));
  assert.ok(final.every((r) => r.status === 'ok'));
  for (const r of final) assert.deepEqual(validate(schema, r, { strict: true }), [], r.id);
  assert.ok(!r1.stderr.includes('question') && !r2.stderr.includes('question'), 'no prompt text on the terminal');
  assert.ok(!(r1.stderr + r2.stderr).includes(KEY));
});

test('concurrency 8, 200 prompts: 200 valid, schema-valid lines in prompt order', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const lines = promptLines(200);
  const mock = await mockFor(t);
  const r = await runCli([...baseArgs(writePrompts(dir, lines), out), '--concurrency', '8'], { mock });
  assert.equal(r.status, 0, r.stderr);
  const records = answers(out);
  assert.equal(records.length, 200);
  assert.deepEqual(records.map((x) => x.id), lines.map((l) => l.id));
  for (const x of records) assert.deepEqual(validate(schema, x, { strict: true }), []);
  assert.ok(mock.maxInFlight <= 8);
});

test('a half-written last line is repaired: every line is valid JSON and that prompt is sent again', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const lines = promptLines(3);
  const prompts = writePrompts(dir, lines);
  assert.equal((await runCli(baseArgs(prompts, out), { mock: await mockFor(t) })).status, 0);
  const text = readFileSync(join(out, 'answers.jsonl'), 'utf8');
  const lastStart = text.lastIndexOf('\n', text.length - 2) + 1;
  writeFileSync(join(out, 'answers.jsonl'), text.slice(0, lastStart + 40)); // cut q3's record in half

  const mock = await mockFor(t);
  const r = await runCli(baseArgs(prompts, out), { mock });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /Warning: answers\.jsonl line 3 was cut off by an interrupted write; it was removed and that prompt will be sent again\./);
  assert.deepEqual(sentIds(mock, lines), ['q3']);
  assert.deepEqual(answers(out).map((x) => [x.id, x.status]), [['q1', 'ok'], ['q2', 'ok'], ['q3', 'ok']]);
});

test('deleting a line: nothing else is re-sent, its answer moves to answers.removed.jsonl; adding it back restores it for free', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const lines = promptLines(4);
  const full = writePrompts(dir, lines);
  assert.equal((await runCli(baseArgs(full, out), { mock: await mockFor(t) })).status, 0);

  const shorter = writePrompts(dir, lines.filter((l) => l.id !== 'q2'), 'shorter.jsonl');
  const m2 = await mockFor(t);
  const r2 = await runCli(baseArgs(shorter, out), { mock: m2 });
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(chatCount(m2), 0);
  assert.match(r2.stderr, /Warning: 1 answer for prompts no longer in the prompts file was moved to answers\.removed\.jsonl \(kept, not deleted\)\./);
  assert.deepEqual(answers(out).map((x) => x.id), ['q1', 'q3', 'q4']);
  const removed = readFileSync(join(out, 'answers.removed.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.deepEqual(removed.map((x) => x.id), ['q2']);

  const m3 = await mockFor(t);
  const r3 = await runCli(baseArgs(full, out), { mock: m3 });
  assert.equal(r3.status, 0, r3.stderr);
  assert.equal(chatCount(m3), 0, 'the restored answer is not paid for again');
  assert.match(r3.stderr, /Restored 1 answer from answers\.removed\.jsonl without sending them again\./);
  assert.deepEqual(answers(out).map((x) => x.id), ['q1', 'q2', 'q3', 'q4']);
  assert.ok(!existsSync(join(out, 'answers.removed.jsonl')));
});

test('editing one prompt (same explicit id) re-sends only that prompt', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const lines = promptLines(3);
  const prompts = writePrompts(dir, lines);
  assert.equal((await runCli(baseArgs(prompts, out), { mock: await mockFor(t) })).status, 0);
  lines[1].messages[0].content = 'q question 2, edited';
  writePrompts(dir, lines);
  const mock = await mockFor(t);
  assert.equal((await runCli(baseArgs(prompts, out), { mock })).status, 0);
  assert.deepEqual(sentIds(mock, lines), ['q2']);
});

// ---------- refused resumes: exit 2, nothing sent ----------

test('a different --model: refused from the manifest, and from the answers alone when there is no manifest', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const prompts = writePrompts(dir, promptLines(2));
  assert.equal((await runCli(baseArgs(prompts, out), { mock: await mockFor(t) })).status, 0);

  const mock = await mockFor(t);
  const noManifest = await runCli(['--model', 'ft:gpt-4o-mini:acme::other', '--prompts', prompts, '--out', out], { mock });
  assert.equal(noManifest.status, 2);
  assert.match(noManifest.stderr, /Can't resume in .*: it has answers from --model ft:gpt-4o-mini-2024-07-18:acme::abc123, this run uses ft:gpt-4o-mini:acme::other\./);
  assert.equal(mock.requests.length, 0);

  writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifestFor()));
  const withManifest = await runCli(['--model', 'ft:gpt-4o-mini:acme::other', '--prompts', prompts, '--out', out], { mock });
  assert.equal(withManifest.status, 2);
  assert.match(withManifest.stderr, /Can't resume in .*: --model was ft:gpt-4o-mini-2024-07-18:acme::abc123, this run uses ft:gpt-4o-mini:acme::other\. Re-run with the same --model, or use a new --out folder\./);
  assert.equal(mock.requests.length, 0);
});

test('each resume-blocking setting in the manifest: exit 2 and nothing sent', async (t) => {
  const dir = fresh();
  const prompts = writePrompts(dir, promptLines(1));
  const system = join(dir, 'system.txt');
  writeFileSync(system, 'Be terse.\n');
  const cases = [
    [{ temperature_mode: 'keep' }, [], /--temperature was keep, this run uses 0\./],
    [{ max_completion_tokens: 100 }, [], /the token limit was 100, this run sets none\./],
    [{ system_prompt_sha256: 'f'.repeat(64) }, ['--system', system], /the --system file's content changed since the last run\./],
    [{}, ['--system', system], /the last run had no --system file, this run has one\./],
    [{ seed: 1 }, [], /--seed was 1, this run doesn't set it\./],
    [{ logprobs: true }, [], /--logprobs was on, this run turns it off\./],
  ];
  for (const [settings, extra, pattern] of cases) {
    const out = join(dir, `out-${++n}`);
    mkdirSync(out, { mode: 0o700 });
    writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifestFor(settings)));
    const mock = await mockFor(t);
    const r = await runCli([...baseArgs(prompts, out), ...extra], { mock });
    assert.equal(r.status, 2, JSON.stringify(settings));
    assert.match(r.stderr, pattern);
    assert.equal(mock.requests.length, 0, JSON.stringify(settings));
    assert.ok(!r.stderr.includes('Be terse'), 'never prints the system prompt');
  }
});

test('an unreadable manifest: exit 2, nothing sent', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  mkdirSync(out, { mode: 0o700 });
  writeFileSync(join(out, 'manifest.json'), '{oops');
  const mock = await mockFor(t);
  const r = await runCli(baseArgs(writePrompts(dir, promptLines(1)), out), { mock });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /manifest\.json isn't valid JSON/);
  assert.equal(mock.requests.length, 0);
});

test('moving an unchanged --system file still resumes; a changed prompts file only warns', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const lines = promptLines(2).map((l, i) => ({ id: l.id, prompt: `simple ${i}` }));
  const prompts = writePrompts(dir, lines);
  const system = join(dir, 'system.txt');
  writeFileSync(system, 'Be terse.\n');
  const sha = createHash('sha256').update(readFileSync(system)).digest('hex');
  mkdirSync(out, { mode: 0o700 });
  writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifestFor({ system_prompt_sha256: sha }, { prompts_file: { sha256: '0'.repeat(64) } })));
  const moved = join(dir, 'moved-system.txt');
  renameSync(system, moved);
  const mock = await mockFor(t);
  const r = await runCli([...baseArgs(prompts, out), '--system', moved], { mock });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /Warning: The prompts file changed since the last run\. Unchanged prompts are kept; changed ones are sent again\./);
  assert.equal(chatCount(mock), 2);
  assert.equal(mock.requests[0].body.messages[0].content, 'Be terse.');
});

// ---------- stopping ----------

test('a fatal error mid-run: exit 2, the message, and answers received so far are saved', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const mock = await mockFor(t, { insufficientQuota: true });
  const r = await runCli(baseArgs(writePrompts(dir, promptLines(5)), out), { mock });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Your OpenAI account is out of credit/);
  assert.match(r.stderr, /Answers received so far are saved in /);
  assert.ok(existsSync(join(out, 'answers.jsonl')));
  assert.ok(chatCount(mock) <= 4, 'no new prompts after the fatal error');
});

test('Ctrl-C mid-run: exit 130, answers received are on disk, every line valid', { skip: process.platform === 'win32' && 'POSIX signals' }, async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const lines = promptLines(30);
  const mock = await mockFor(t, { slowMs: 150 });
  const r = await runCli([...baseArgs(writePrompts(dir, lines), out), '--concurrency', '2'], {
    mock,
    onSpawn: (child) => {
      const timer = setInterval(() => {
        const path = join(out, 'answers.jsonl');
        if (existsSync(path) && readFileSync(path, 'utf8').split('\n').filter(Boolean).length >= 3) {
          clearInterval(timer);
          child.kill('SIGINT');
        }
      }, 20);
      child.on('close', () => clearInterval(timer));
    },
  });
  assert.equal(r.status, 130, r.stderr);
  assert.match(r.stderr, /Stopping: waiting for requests already sent\./);
  assert.match(r.stderr, /Stopped\. Run the same command again to continue\./);
  const saved = answers(out);
  assert.ok(saved.length >= 3 && saved.length < 30, String(saved.length));
  assert.ok(saved.every((x) => x.status === 'ok'));
  assert.equal(saved.length, chatCount(mock), 'every request sent was saved (in-flight ones finished)');

  const resumed = await mockFor(t);
  const r2 = await runCli([...baseArgs(join(dir, 'prompts.jsonl'), out), '--concurrency', '2'], { mock: resumed });
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(chatCount(resumed), 30 - saved.length, 'resume sends only the rest');
  assert.equal(answers(out).length, 30);
});

test('exit codes (FIN-18): 0 all ok, 1 some failed, 2 stopped, 130 Ctrl-C (tested above)', async (t) => {
  const { EXIT } = await import('../src/exit-codes.js');
  assert.deepEqual({ ...EXIT }, { OK: 0, SOME_FAILED: 1, STOPPED: 2, INTERRUPTED: 130 });
  const dir = fresh();
  const prompts = writePrompts(dir, [{ id: 'a', messages: [{ role: 'user', content: 'fine' }] }, { id: 'b', messages: [{ role: 'user', content: 'BAD' }] }]);
  assert.equal((await runCli(baseArgs(prompts, join(dir, 'ok')), { mock: await mockFor(t) })).status, EXIT.OK);
  assert.equal((await runCli(baseArgs(prompts, join(dir, 'some')), { mock: await mockFor(t, { badRequestMarker: 'BAD' }) })).status, EXIT.SOME_FAILED);
  assert.equal((await runCli(baseArgs(prompts, join(dir, 'quota')), { mock: await mockFor(t, { insufficientQuota: true }) })).status, EXIT.STOPPED);
  assert.equal((await runCli(baseArgs(prompts, join(dir, 'key')), { mock: await mockFor(t, { unauthorized: true }) })).status, EXIT.STOPPED);
});
