import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkResume, ResumeError } from '../src/resume.js';
import { readManifest } from '../src/manifest.js';

const MODEL = 'ft:gpt-4o-mini:acme::abc';
const SHA = 'a'.repeat(64);
const manifest = (settings = {}, model = MODEL) => ({
  format: 'fineport.baseline.v1', model,
  settings: { temperature_mode: 'zero', max_completion_tokens: null, system_prompt_sha256: null, seed: null, logprobs: false, ...settings },
});
const current = (over = {}) => ({ model: MODEL, temperatureMode: 'zero', maxCompletionTokens: null, systemPromptSha256: null, seed: null, logprobs: false, ...over });
const check = (m, c) => checkResume(m, c, './fineport-baseline');
const PREFIX = "Can't resume in ./fineport-baseline: ";

test('identical settings resume', () => {
  assert.equal(check(manifest(), current()), null);
  assert.equal(check(manifest({ system_prompt_sha256: SHA, seed: 7, logprobs: true, temperature_mode: 'keep' }),
    current({ systemPromptSha256: SHA, seed: 7, logprobs: true, temperatureMode: 'keep' })), null);
});

test('each of the six settings blocks a resume with a one-line message naming it', () => {
  const cases = [
    [manifest({}, 'ft:old'), current(), '--model was ft:old, this run uses ft:gpt-4o-mini:acme::abc. Re-run with the same --model, or use a new --out folder.'],
    [manifest({ temperature_mode: 'keep' }), current(), '--temperature was keep, this run uses 0. Re-run with the same --temperature, or use a new --out folder.'],
    [manifest(), current({ temperatureMode: 'keep' }), '--temperature was 0, this run uses keep. Re-run with the same --temperature, or use a new --out folder.'],
    [manifest({ max_completion_tokens: 100 }), current(), 'the token limit was 100, this run sets none. Use a new --out folder.'],
    [manifest(), current({ systemPromptSha256: SHA }), 'the last run had no --system file, this run has one. Re-run with the same --system, or use a new --out folder.'],
    [manifest({ system_prompt_sha256: SHA }), current(), 'the last run used a --system file, this run has none. Re-run with the same --system, or use a new --out folder.'],
    [manifest({ system_prompt_sha256: SHA }), current({ systemPromptSha256: 'b'.repeat(64) }), "the --system file's content changed since the last run. Re-run with the same --system file content, or use a new --out folder."],
    [manifest(), current({ seed: 42 }), '--seed was not set, this run uses 42. Re-run with the same --seed, or use a new --out folder.'],
    [manifest({ seed: 1 }), current({ seed: 2 }), '--seed was 1, this run uses 2. Re-run with the same --seed, or use a new --out folder.'],
    [manifest({ seed: 1 }), current(), "--seed was 1, this run doesn't set it. Re-run with the same --seed, or use a new --out folder."],
    [manifest(), current({ logprobs: true }), '--logprobs was off, this run turns it on. Re-run with the same --logprobs, or use a new --out folder.'],
    [manifest({ logprobs: true }), current(), '--logprobs was on, this run turns it off. Re-run with the same --logprobs, or use a new --out folder.'],
  ];
  for (const [m, c, message] of cases) assert.equal(check(m, c), PREFIX + message);
});

test('the messages never contain the system prompt hash or text, and escape odd model ids', () => {
  const msg = check(manifest({ system_prompt_sha256: SHA }), current({ systemPromptSha256: 'b'.repeat(64) }));
  assert.ok(!msg.includes(SHA) && !msg.includes('b'.repeat(64)));
  const odd = check(manifest({}, `ft:x${String.fromCharCode(27)}[2J`), current());
  assert.ok(odd.includes('ft:x\\u001b[2J') && !odd.includes(String.fromCharCode(27)));
});

// ---------- readManifest ----------

const root = mkdtempSync(join(tmpdir(), 'fineport-resume-'));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));
let n = 0;
function dirWith(text) {
  const dir = join(root, `d${++n}`);
  mkdirSync(dir);
  if (text !== undefined) writeFileSync(join(dir, 'manifest.json'), text);
  return dir;
}

test('readManifest: missing is null; a valid v1 manifest is returned', async () => {
  assert.equal(await readManifest(dirWith()), null);
  assert.equal(await readManifest(join(root, 'does-not-exist')), null);
  assert.deepEqual(await readManifest(dirWith(JSON.stringify(manifest()))), manifest());
});

test('readManifest: unreadable, not v1, or missing model/settings stops with ResumeError', async () => {
  const cases = [
    ['{not json', /manifest\.json isn't valid JSON/],
    ['[]', /manifest\.json isn't valid JSON/],
    [JSON.stringify({ ...manifest(), format: 'fineport.baseline.v2' }), /isn't a fineport\.baseline\.v1 manifest/],
    [JSON.stringify({ format: 'fineport.baseline.v1' }), /missing "model" or "settings"/],
  ];
  for (const [text, pattern] of cases) {
    await assert.rejects(readManifest(dirWith(text), './out'), (e) => e instanceof ResumeError && pattern.test(e.message) && e.message.startsWith("Can't resume in ./out: "));
  }
});
