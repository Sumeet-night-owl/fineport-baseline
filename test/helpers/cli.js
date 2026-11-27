// Helpers for end-to-end tests of the real CLI against the mock. Every run
// gets its own temporary folders and a fresh environment: only PATH, a fake
// key and the test base URL (a closed localhost port unless a mock is
// given), never the developer's environment or the real API.
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMock, MOCK_MODEL } from '../mock-openai.js';

export const bin = fileURLToPath(new URL('../../bin/fineport-baseline.js', import.meta.url));
export const KEY = 'sk-test-CLIKEY-1234567890abcdef';
export const OFFLINE = 'http://127.0.0.1:9/v1';

/** A temporary root for one test file, removed on exit; `fresh()` makes a new folder in it. */
export function tempRoot(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  process.on('exit', () => rmSync(root, { recursive: true, force: true }));
  let n = 0;
  return { root, fresh: (name = 'case') => { const d = join(root, `${name}-${++n}`); mkdirSync(d); return d; } };
}

/** Run the CLI. Resolves { status, signal, stderr, stdout }. `onSpawn` gets the child. */
export function runCli(args, { mock, env = {}, cwd, onSpawn } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], {
      cwd,
      env: { PATH: process.env.PATH, OPENAI_API_KEY: KEY, FINEPORT_TEST_BASE_URL: mock ? mock.baseUrl : OFFLINE, ...env },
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

export async function mockFor(t, options) {
  const mock = await createMock(options);
  t.after(() => mock.close());
  return mock;
}

export function writePrompts(dir, lines, name = 'prompts.jsonl') {
  const path = join(dir, name);
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return path;
}
export const promptLines = (count, prefix = 'q') => Array.from({ length: count }, (_, i) => ({ id: `${prefix}${i + 1}`, messages: [{ role: 'user', content: `${prefix} question ${i + 1}` }] }));
export const answers = (out) => readFileSync(join(out, 'answers.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
export const chatCount = (mock) => mock.requests.filter((r) => r.path === '/v1/chat/completions').length;
/** Ids of the prompts sent as chat requests (other requests, like the job lookup, are skipped). */
export const sentIds = (mock, prompts) => mock.requests.filter((r) => r.path === '/v1/chat/completions').map((r) => prompts.find((p) => p.messages[0].content === r.body?.messages?.[0]?.content)?.id);
export const baseArgs = (prompts, out) => ['--model', MOCK_MODEL, '--prompts', prompts, '--out', out, '--repeat', '0'];

/** The smallest manifest readManifest and the resume checks accept. */
export function manifestFor(settings = {}, extra = {}) {
  return {
    format: 'fineport.baseline.v1', model: MOCK_MODEL,
    settings: { temperature_mode: 'zero', max_completion_tokens: null, system_prompt_sha256: null, seed: null, logprobs: false, ...settings },
    ...extra,
  };
}

/** Resolve once `path` has at least `count` non-empty lines (polling), then call `then`. */
export function whenLines(path, count, then) {
  const timer = setInterval(() => {
    let text = '';
    try { text = readFileSync(path, 'utf8'); } catch { return; }
    if (text.split('\n').filter(Boolean).length >= count) {
      clearInterval(timer);
      then();
    }
  }, 20);
  return () => clearInterval(timer);
}
