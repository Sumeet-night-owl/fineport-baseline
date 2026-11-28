import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseConfig, DEFAULT_BASE_URL } from '../src/config.js';
import { HELP } from '../src/help.js';

const KEY = 'sk-test-SECRET-1234567890';
const MODEL = 'ft:gpt-4o-mini-2024-07-18:acme::abc123';

const dir = mkdtempSync(join(tmpdir(), 'fineport-config-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
const PROMPTS = join(dir, 'prompts.jsonl');
const SYSTEM = join(dir, 'system.txt');
writeFileSync(PROMPTS, '{"prompt":"hi"}\n');
writeFileSync(SYSTEM, 'You are terse.');
mkdirSync(join(dir, 'a-folder'));

const ENV = { OPENAI_API_KEY: KEY };
const BASE = ['--model', MODEL, '--prompts', PROMPTS];

const parse = (extra = [], env = ENV) => parseConfig([...BASE, ...extra], env);

/** Parse and expect success; returns the config. */
function ok(extra, env) {
  const r = parse(extra, env);
  assert.equal(r.ok, true, r.message);
  return r.config;
}

/** Parse and expect exit 2 with a message matching `re`. */
function fails(args, re, env = ENV) {
  const r = parseConfig(args, env);
  assert.equal(r.ok, false, `expected failure for ${JSON.stringify(args)}`);
  assert.equal(r.exitCode, 2);
  assert.match(r.message, re);
  assert.ok(!r.message.includes('\n') || r.message.startsWith("OPENAI_API_KEY isn't set"), 'one-line message');
  return r.message;
}

// ---------- defaults and every flag ----------

test('defaults', () => {
  const r = parse();
  assert.equal(r.ok, true);
  assert.equal(r.action, 'run');
  assert.deepEqual(r.warnings, []);
  assert.deepEqual(r.config, {
    model: MODEL,
    promptsPath: PROMPTS,
    outDir: './fineport-baseline',
    systemPromptPath: null,
    temperatureMode: 'zero',
    seed: null,
    logprobs: false,
    concurrency: 4,
    maxRetries: 6,
    timeoutMs: 60_000,
    skipFiles: false,
    repeat: 100,
    maxWaitMs: 300_000,
    baseUrl: DEFAULT_BASE_URL,
    extraHeaders: {},
  });
});

test('every flag is parsed into the config', () => {
  const c = ok([
    '--out', join(dir, 'out'), '--system', SYSTEM, '--temperature', 'keep', '--seed', '42', '--logprobs',
    '--concurrency', '16', '--max-retries', '0', '--timeout', '5', '--skip-files', '--repeat', '0', '--max-wait', '30',
  ]);
  assert.equal(c.outDir, join(dir, 'out'));
  assert.equal(c.systemPromptPath, SYSTEM);
  assert.equal(c.temperatureMode, 'keep');
  assert.equal(c.seed, 42);
  assert.equal(c.logprobs, true);
  assert.equal(c.concurrency, 16);
  assert.equal(c.maxRetries, 0);
  assert.equal(c.timeoutMs, 5000);
  assert.equal(c.skipFiles, true);
  assert.equal(c.repeat, 0);
  assert.equal(c.maxWaitMs, 30_000);
});

test('--opt=value form works too', () => {
  assert.equal(ok(['--concurrency=8']).concurrency, 8);
});

test('--temperature 0 is the default; anything but 0 or keep is rejected', () => {
  assert.equal(ok(['--temperature', '0']).temperatureMode, 'zero');
  fails([...BASE, '--temperature', '0.5'], /^--temperature must be 0 or keep, got "0\.5"/);
  fails([...BASE, '--temperature', '1'], /^--temperature must be 0 or keep/);
});

test('--seed accepts whole numbers (including 0 and negatives) and rejects the rest', () => {
  assert.equal(ok(['--seed', '0']).seed, 0);
  assert.equal(ok(['--seed=-7']).seed, -7);
  fails([...BASE, '--seed', 'abc'], /^--seed must be a whole number, got "abc"/);
  fails([...BASE, '--seed', '1.5'], /^--seed must be a whole number/);
  fails([...BASE, '--seed', '99999999999999999999'], /^--seed must be a whole number/);
});

test('integer options enforce their ranges', () => {
  const cases = [
    ['--concurrency', '0', /^--concurrency must be a whole number from 1 to 16, got "0"/],
    ['--concurrency', '17', /from 1 to 16/],
    ['--concurrency', 'four', /got "four"/],
    ['--concurrency', '2.5', /got "2\.5"/],
    ['--max-retries', '21', /^--max-retries must be a whole number from 0 to 20/],
    ['--timeout', '4', /^--timeout must be a whole number from 5 to 600/],
    ['--timeout', '601', /from 5 to 600/],
    ['--repeat', '501', /^--repeat must be a whole number from 0 to 500, got "501"/],
    ['--repeat=-1', undefined, /from 0 to 500/],
    ['--max-wait', '3601', /^--max-wait must be a whole number from 0 to 3600/],
    ['--max-wait', 'soon', /got "soon"/],
  ];
  for (const [flag, value, re] of cases) fails([...BASE, flag, ...(value === undefined ? [] : [value])], re);
});

test('--repeat: default 100 (BASE-0007), 0 allowed, 500 allowed, 501 rejected', () => {
  assert.equal(ok().repeat, 100);
  assert.equal(ok(['--repeat', '0']).repeat, 0);
  assert.equal(ok(['--repeat', '500']).repeat, 500);
  fails([...BASE, '--repeat', '501'], /--repeat/);
});

test('--max-wait: default 300s, 0 allowed (never wait longer than backoff)', () => {
  assert.equal(ok().maxWaitMs, 300_000);
  assert.equal(ok(['--max-wait', '0']).maxWaitMs, 0);
});

// ---------- argument mistakes ----------

test('unknown flag', () => {
  fails([...BASE, '--temprature', '0'], /^Unknown option --temprature\. Run fineport-baseline --help/);
});

test('flag without a value', () => {
  fails(['--prompts', PROMPTS, '--model'], /^--model needs a value/);
  fails([...BASE, '--seed', '-7'], /^--seed needs a value\. To pass a value starting with "-", write --seed=<value>\.$/);
});

test('boolean flag given a value', () => {
  fails([...BASE, '--logprobs=yes'], /^--logprobs doesn't take a value/);
});

test('stray positional argument', () => {
  fails([...BASE, 'extra.jsonl'], /^Unexpected argument "extra\.jsonl"/);
});

test('missing required flags', () => {
  fails(['--prompts', PROMPTS], /^--model is required/);
  fails(['--model', MODEL], /^--prompts is required/);
  fails(['--model', '  ', '--prompts', PROMPTS], /^--model is required/);
  fails([], /^--model is required/);
});

test('-h/--help and -v/--version win over everything else', () => {
  for (const a of ['-h', '--help']) assert.deepEqual(parseConfig([a], {}), { ok: true, action: 'help' });
  for (const a of ['-v', '--version']) assert.deepEqual(parseConfig([a], {}), { ok: true, action: 'version' });
  assert.deepEqual(parseConfig(['--help', '--concurrency', '0'], {}), { ok: true, action: 'help' });
});

// ---------- files ----------

test('missing files', () => {
  fails(['--model', MODEL, '--prompts', join(dir, 'nope.jsonl')], /^--prompts file not found: .*nope\.jsonl/);
  fails([...BASE, '--system', join(dir, 'nope.txt')], /^--system file not found: .*nope\.txt/);
  fails(['--model', MODEL, '--prompts', join(dir, 'a-folder')], /^--prompts must be a file/);
});

test('--out may be missing or a folder, but not a file', () => {
  assert.equal(ok(['--out', join(dir, 'new-folder')]).outDir, join(dir, 'new-folder'));
  assert.equal(ok(['--out', join(dir, 'a-folder')]).outDir, join(dir, 'a-folder'));
  fails([...BASE, '--out', PROMPTS], /^--out must be a folder/);
});

// ---------- environment ----------

test('missing or blank OPENAI_API_KEY: explains how to set it (macOS/Linux and PowerShell), exit 2', () => {
  for (const env of [{}, { OPENAI_API_KEY: '' }, { OPENAI_API_KEY: '  ' }]) {
    const msg = fails(BASE, /^OPENAI_API_KEY isn't set/, env);
    assert.match(msg, /read -rs OPENAI_API_KEY; echo; export OPENAI_API_KEY/);
    assert.match(msg, /Read-Host -AsSecureString/);
    assert.doesNotMatch(msg, /=sk-/, 'never suggests typing the key into a command');
  }
});

test('the key never appears in the config, warnings or errors', () => {
  const env = { ...ENV, OPENAI_BASE_URL: 'https://proxy.example.com/v1', OPENAI_ORG_ID: 'org-1' };
  const results = [
    parseConfig([...BASE, '--system', SYSTEM, '--seed', '1'], env),
    parseConfig([...BASE, '--concurrency', '0'], env),
    parseConfig(['--model', 'gpt-4o', '--prompts', PROMPTS], env),
  ];
  for (const r of results) assert.ok(!JSON.stringify(r).includes(KEY), JSON.stringify(r));
  assert.ok(!JSON.stringify(results[0].config).includes('sk-'));
});

test('OPENAI_BASE_URL is ignored with a warning; baseUrl stays api.openai.com', () => {
  const r = parse([], { ...ENV, OPENAI_BASE_URL: 'https://proxy.example.com/v1' });
  assert.equal(r.config.baseUrl, DEFAULT_BASE_URL);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /^OPENAI_BASE_URL is set but ignored/);
  assert.ok(!r.warnings[0].includes('proxy.example.com'), 'warning does not echo the proxy URL');
});

test('FINEPORT_TEST_BASE_URL: localhost only, anything else exits 2 before any request', () => {
  for (const url of ['http://127.0.0.1:1234/v1', 'http://localhost:9/v1/', 'http://[::1]:8080/v1']) {
    assert.equal(ok([], { ...ENV, FINEPORT_TEST_BASE_URL: url }).baseUrl, url.replace(/\/$/, ''), url);
  }
  for (const url of [
    'http://evil.example.com', 'http://127.0.0.1.evil.example/v1', 'https://api.openai.com/v1',
    'http://localhost.evil.example/v1', 'file:///etc/passwd', 'not a url',
  ]) {
    fails(BASE, /^FINEPORT_TEST_BASE_URL must point at localhost\.$/, { ...ENV, FINEPORT_TEST_BASE_URL: url });
  }
});

test('OPENAI_ORG_ID and OPENAI_PROJECT_ID become the OpenAI-Organization / OpenAI-Project headers', () => {
  const c = ok([], { ...ENV, OPENAI_ORG_ID: 'org-abc', OPENAI_PROJECT_ID: 'proj_xyz' });
  assert.deepEqual(c.extraHeaders, { 'OpenAI-Organization': 'org-abc', 'OpenAI-Project': 'proj_xyz' });
  assert.deepEqual(ok([], { ...ENV, OPENAI_ORG_ID: ' ' }).extraHeaders, {});
});

test('warns (does not fail) when --model does not start with ft:', () => {
  const r = parseConfig(['--model', 'gpt-4o-mini', '--prompts', PROMPTS], ENV);
  assert.equal(r.ok, true);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /doesn't look like a fine-tuned model id/);
});

// ---------- help ----------

test('--help lists every flag and environment variable', () => {
  const flags = [
    '--model', '--prompts', '--out', '--system', '--temperature', '--seed', '--logprobs', '--concurrency',
    '--max-retries', '--timeout', '--skip-files', '--repeat', '--max-wait', '-h, --help', '-v, --version',
    'OPENAI_API_KEY', 'OPENAI_ORG_ID', 'OPENAI_PROJECT_ID',
  ];
  for (const f of flags) assert.ok(HELP.includes(f), `help is missing ${f}`);
  assert.ok(!HELP.includes('FINEPORT_TEST_BASE_URL'), 'test-only variable stays undocumented');
  assert.ok(!/max-tokens/.test(HELP), 'no token-limit flag in v1');
  assert.match(HELP, /A BOM and one\s+final newline are removed; nothing else is changed\./);
});

test('every option parseConfig accepts is in --help, and nothing extra', () => {
  const inHelp = [...HELP.matchAll(/^\s+(?:-\w, )?(--[a-z-]+)/gm)].map((m) => m[1]).sort();
  const accepted = [
    '--concurrency', '--help', '--logprobs', '--max-retries', '--max-wait', '--model', '--out', '--prompts',
    '--repeat', '--seed', '--skip-files', '--system', '--temperature', '--timeout', '--version',
  ];
  assert.deepEqual(inHelp, accepted);
  for (const flag of accepted) {
    const r = parseConfig([flag], {});
    assert.ok(!(r.message ?? '').startsWith('Unknown option'), `${flag} should be a known option`);
  }
});

// ---------- the bin ----------

const bin = fileURLToPath(new URL('../bin/fineport-baseline.js', import.meta.url));
// Never inherit the developer's real environment (it may hold a real key),
// and never reach OpenAI: requests go to a closed localhost port, answers to
// a temporary folder, and nothing is retried.
let outCount = 0;
const OFFLINE = 'http://127.0.0.1:9/v1';
const run = (args, env = {}) => spawnSync(process.execPath, [bin, ...args, '--out', join(dir, `out-${++outCount}`), '--max-retries', '0'], {
  encoding: 'utf8', env: { PATH: process.env.PATH, FINEPORT_TEST_BASE_URL: OFFLINE, ...env },
});

test('bin: --help goes to stdout, exit 0', () => {
  const r = run(['--help']);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, HELP);
  assert.equal(r.stderr, '');
});

test('bin: errors go to stderr with exit 2, stdout stays empty', () => {
  const r = run(['--concurrency', '0']);
  assert.equal(r.status, 2);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /^--model is required/);
  const noKey = run(BASE);
  assert.equal(noKey.status, 2);
  assert.match(noKey.stderr, /^OPENAI_API_KEY isn't set/);
});

test('bin: valid options print warnings to stderr; a prompt that fails exits 1', () => {
  const r = run(BASE, { OPENAI_API_KEY: KEY, OPENAI_BASE_URL: 'https://proxy.example.com/v1' });
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /^Warning: OPENAI_BASE_URL is set but ignored/);
  assert.match(r.stderr, /Read 1 prompt\.\n/);
  assert.match(r.stderr, /\n {2}Answers: +0 ok, 1 failed, 0 skipped -> /);
  assert.ok(!r.stderr.includes(KEY));
});

test('bin: request warnings (stream, a different model) are printed once each, without prompt text', () => {
  const path = join(dir, 'stream.jsonl');
  writeFileSync(path, [
    { id: 'a', model: 'ft:gpt-4o-mini:acme::old', stream: true, messages: [{ role: 'user', content: 'SECRET-ONE' }] },
    { id: 'b', model: 'ft:gpt-4o-mini:acme::old', stream: true, messages: [{ role: 'user', content: 'SECRET-TWO' }] },
  ].map((l) => JSON.stringify(l)).join('\n'));
  const r = run(['--model', MODEL, '--prompts', path], { OPENAI_API_KEY: KEY });
  assert.equal(r.status, 1);
  assert.match(r.stderr, new RegExp(`Warning: 2 prompts set "model" to something else \\(ft:gpt-4o-mini:acme::old\\); --model ${MODEL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} is used for all of them\\.`));
  assert.equal(r.stderr.match(/"stream": true/g).length, 1);
  assert.ok(!r.stderr.includes('SECRET'));
});
