#!/usr/bin/env node
// Live smoke test against the real OpenAI API (FIN-25). Run by a person with
// their own key, never by an AI assistant. See scripts/smoke/README.md.
//
//   node scripts/smoke/smoke.mjs --model gpt-4.1-mini
//
// It installs the package exactly as npm would ship it (npm pack), runs the
// tool through every scenario in FIN-25, probes the endpoints the tool reads
// (plus a tiny file it uploads and then deletes), and writes one report:
// scratch/smoke-<time>/smoke-report.md. The report holds statuses, error
// types, codes and messages, header names, the tool's output and exit codes.
// It never holds a key: the script checks the report and every file it wrote
// for both keys (as text, base64 and hex) and deletes the report if it finds
// one. Prompts are synthetic, so the report is safe to share.
//
// Keys come from the environment only (never the command line):
//   OPENAI_API_KEY              required
//   OPENAI_API_KEY_RESTRICTED   optional: a key that may call models but not
//                               read fine-tuning jobs or files
//   OPENAI_ORG_ID, OPENAI_PROJECT_ID  optional, passed on like the tool does
// FINEPORT_TEST_BASE_URL (localhost only) points everything at the mock in
// test/smoke-script.test.js.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { leakFinder } from '../../test/helpers/leaks.js';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const env = process.env;

// ---------- options ----------

function options(argv) {
  const o = { model: null, allowDirty: false, outDir: join(repo, 'scratch') };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--model') o.model = argv[++i];
    else if (argv[i] === '--allow-dirty') o.allowDirty = true;
    else if (argv[i] === '--out-dir') o.outDir = argv[++i];
    else throw new Error(`Unknown option ${argv[i]}. Usage: node scripts/smoke/smoke.mjs --model <base model> [--allow-dirty]`);
  }
  if (!o.model) throw new Error('--model is required: a cheap base model available for Chat Completions today (check OpenAI\'s models page).');
  return o;
}

function baseUrl() {
  const test = env.FINEPORT_TEST_BASE_URL;
  if (!test) return 'https://api.openai.com/v1';
  const host = new URL(test).hostname;
  if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) throw new Error('FINEPORT_TEST_BASE_URL must be localhost.');
  return test.replace(/\/+$/, '');
}

// ---------- the report ----------

const lines = [];
const out = (text = '') => lines.push(text);
const code = (text) => { out('```'); out(String(text).trimEnd()); out('```'); out(); };
const say = (text) => process.stderr.write(`${text}\n`);
/** Local paths in the report become <run>, <repo> and ~, so it doesn't show your user name. */
const places = [];
const replaceAll = (text, from, to) => (from ? text.split(from).join(to) : text);
/**
 * Make text safe for the report: OpenAI sometimes echoes a masked key
 * ("sk-proj-abc*****wxyz"), so every sk- token and Bearer value goes, and so
 * do organization and project ids and local paths.
 */
export const scrub = (text) => {
  let t = String(text ?? '').replace(/sk-[A-Za-z0-9_*.\-]+/g, 'sk-***').replace(/Bearer\s+\S+/g, 'Bearer ***')
    // OpenAI's rate-limit messages name the organization; not secret, but personal.
    .replace(/\borg-[A-Za-z0-9]{6,}/g, 'org-***').replace(/\bproj_[A-Za-z0-9]{6,}/g, 'proj_***');
  for (const [from, to] of places) t = replaceAll(t, from, to);
  return t;
};
const one = (text, max = 300) => scrub(text).replace(/\s+/g, ' ').slice(0, max);

// ---------- git and packaging ----------

function git(args) {
  const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

function checkout(o) {
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
  const sha = git(['rev-parse', 'HEAD']);
  const dirty = git(['status', '--porcelain']);
  if (!o.allowDirty) {
    if (branch !== 'main') throw new Error(`Run this on main (you're on ${branch}). The test must check exactly what will ship.`);
    if (dirty) throw new Error('The working tree has changes. Commit, stash or discard them first, so the test checks exactly what will ship.');
    git(['fetch', '-q', 'origin', 'main']);
    const remote = git(['rev-parse', 'origin/main']);
    if (remote && remote !== sha) throw new Error('main is not the same as origin/main. Run git pull first.');
  }
  return { branch, sha, dirty: Boolean(dirty) };
}

function npm(args, cwd, tmp) {
  const npmEnv = Object.fromEntries(Object.entries(env).filter(([k]) => !/^(OPENAI_|FINEPORT_|npm_)/i.test(k)));
  Object.assign(npmEnv, { npm_config_cache: join(tmp, 'npm-cache'), npm_config_userconfig: join(tmp, 'no-npmrc'), npm_config_update_notifier: 'false', npm_config_fund: 'false', npm_config_audit: 'false' });
  const r = spawnSync('npm', args, { cwd, env: npmEnv, encoding: 'utf8', shell: process.platform === 'win32' });
  if (r.status !== 0) throw new Error(`npm ${args[0]} failed: ${r.stderr.slice(0, 500)}`);
  return r.stdout;
}

/** npm pack, then install the tarball into a temp app. Returns the installed bin's path. */
function install(run) {
  const packed = JSON.parse(npm(['pack', '--json', '--pack-destination', run], repo, run))[0];
  const app = join(run, 'app');
  mkdirSync(app);
  writeFileSync(join(app, 'package.json'), '{"name":"smoke-app","version":"1.0.0","private":true}\n');
  npm(['install', '--offline', '--no-package-lock', join(run, packed.filename)], app, run);
  return { bin: join(app, 'node_modules', 'fineport-baseline', 'bin', 'fineport-baseline.js'), version: packed.version, files: packed.files.length };
}

// ---------- the tool scenarios ----------

/** The synthetic prompts from FIN-25: one line per behaviour to check. */
function writePrompts(dir, { edited = false } = {}) {
  const lines = [
    { id: 'plain', messages: [{ role: 'user', content: edited ? 'Name two colours.' : 'Name one colour.' }] },
    { id: 'prompt-line', prompt: 'Say hello in French.' },
    { id: 'json-mode', messages: [{ role: 'user', content: 'Return a JSON object with a key "ok" set to true.' }], response_format: { type: 'json_object' } },
    { id: 'stream-true', messages: [{ role: 'user', content: 'Say yes.' }], stream: true, stream_options: { include_usage: true } },
    { id: 'reference', messages: [{ role: 'user', content: 'What is 2 + 2?' }, { role: 'assistant', content: '4' }] },
    { id: 'metadata', messages: [{ role: 'user', content: 'Say no.' }], metadata: { source: 'smoke-test' } },
    { id: 'developer-role', messages: [{ role: 'developer', content: 'Answer in one word.' }, { role: 'user', content: 'What colour is the sky?' }] },
    { id: 'max-tokens', messages: [{ role: 'user', content: 'Count to three.' }], max_tokens: 20 },
    { id: 'max-completion-tokens', messages: [{ role: 'user', content: 'Count to four.' }], max_completion_tokens: 20 },
    { id: 'bad-line', messages: [{ role: 'user', content: 'This line should fail.' }], response_format: { type: 'not_a_real_type' } },
  ];
  const path = join(dir, 'prompts.jsonl');
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  writeFileSync(join(dir, 'system.txt'), 'You are a terse assistant.\n');
  return { path, system: join(dir, 'system.txt'), count: lines.length };
}

function runTool(bin, args, key) {
  const toolEnv = { PATH: env.PATH, OPENAI_API_KEY: key };
  for (const k of ['OPENAI_ORG_ID', 'OPENAI_PROJECT_ID', 'FINEPORT_TEST_BASE_URL', 'SystemRoot', 'TEMP', 'TMP']) if (env[k]) toolEnv[k] = env[k];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], { env: toolEnv });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

const jsonl = (path) => (existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

function reportRecords(folder) {
  const records = jsonl(join(folder, 'answers.jsonl'));
  if (records.length === 0) { out('No answers.jsonl.'); out(); return; }
  out('| id | status | HTTP | error type / code / message | response.model | finish_reason | fingerprint | usage | logprobs |');
  out('| -- | -- | -- | -- | -- | -- | -- | -- | -- |');
  for (const r of records) {
    const e = r.error;
    const err = e ? `${e.type ?? ''} / ${e.code ?? ''} / ${one(e.message, 160)}` : '';
    const lp = r.response?.choices?.[0]?.logprobs;
    const lpShape = lp ? `keys: ${Object.keys(lp).join(', ')}; ${Array.isArray(lp.content) ? `${lp.content.length} tokens, entry keys: ${Object.keys(lp.content[0] ?? {}).join(', ')}` : 'no content array'}` : 'null';
    out(`| ${r.id} | ${r.status} | ${e?.status ?? ''} | ${err.replace(/\|/g, '/')} | ${r.response?.model ?? ''} | ${r.finish_reason ?? ''} | ${r.system_fingerprint ? 'yes' : 'no'} | ${r.usage ? Object.keys(r.usage).join(', ') : 'none'} | ${lpShape} |`);
  }
  out();
  const ref = records.find((r) => r.id === 'reference');
  if (ref) out(`- \`reference\` line: reference saved: ${ref.reference ? 'yes' : 'no'}; last request message role: ${ref.request?.messages?.at(-1)?.role}.`);
  const stream = records.find((r) => r.id === 'stream-true');
  if (stream) out(`- \`stream-true\` line: request.stream = ${stream.request?.stream}, stream_options present: ${'stream_options' in (stream.request ?? {})}.`);
  out();
}

function reportManifest(folder) {
  const path = join(folder, 'manifest.json');
  if (!existsSync(path)) { out('No manifest.json.'); out(); return; }
  const m = JSON.parse(readFileSync(path, 'utf8'));
  out(`- counts: ${JSON.stringify(m.counts)}; runs: ${m.runs?.length}; last run stopped_reason: ${m.runs?.at(-1)?.stopped_reason ?? 'null'}`);
  out(`- repeat: ${m.repeat ? JSON.stringify(m.repeat) : 'null'}`);
  const ft = m.fine_tune;
  out(`- fine_tune: ${ft ? `job_found ${ft.job_found}, pages_scanned ${ft.pages_scanned}, error ${ft.error ? `${ft.error.status} ${ft.error.type} / ${ft.error.code} / ${one(ft.error.message, 200)}` : 'null'}, files ${ft.files.length}` : 'null'}`);
  out(`- files-list.json: ${existsSync(join(folder, 'files-list.json')) ? `${JSON.parse(readFileSync(join(folder, 'files-list.json'), 'utf8')).data?.length} files` : 'not written'}`);
  out();
}

async function scenario(title, { bin, args, key, expect, folder }) {
  say(`Running: ${title}`);
  const r = await runTool(bin, args, key);
  out(`### ${title}`);
  out();
  out(`- Flags: \`${args.map((a) => (a.includes('/') || a.includes('\\') ? `<${a.split(/[\\/]/).at(-1)}>` : a)).join(' ')}\``);
  out(`- Exit code: **${r.status}** (expected: ${expect})`);
  out();
  out('Terminal output (stderr):');
  out();
  code(scrub(r.stderr));
  if (folder) { reportRecords(folder); reportManifest(folder); }
  return r;
}

// ---------- the endpoint probe ----------

function probe(base, key) {
  const headers = { Authorization: `Bearer ${key}` };
  if (env.OPENAI_ORG_ID) headers['OpenAI-Organization'] = env.OPENAI_ORG_ID;
  if (env.OPENAI_PROJECT_ID) headers['OpenAI-Project'] = env.OPENAI_PROJECT_ID;
  return async function call(method, path, { body, form, project = true } = {}) {
    const h = { ...headers };
    if (!project) delete h['OpenAI-Project'];
    if (body) h['Content-Type'] = 'application/json';
    let res;
    try {
      res = await fetch(`${base}${path}`, { method, headers: h, body: form ?? (body ? JSON.stringify(body) : undefined) });
    } catch (e) {
      return { status: null, error: { message: `request failed: ${e?.cause?.code ?? e?.name}` }, headerNames: [], text: '' };
    }
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    const headerNames = [...res.headers.keys()].sort();
    const retryValues = Object.fromEntries([...res.headers].filter(([k]) => k.startsWith('retry-after')));
    return { status: res.status, json, text, error: json?.error ?? null, headerNames, retryValues, contentLength: res.headers.get('content-length') };
  };
}

const errText = (r) => (r.error ? `${r.error.type ?? ''} / ${r.error.code ?? ''} / ${one(r.error.message, 200)}` : '');
function row(label, r, extra = '') {
  out(`| ${label} | ${r.status ?? 'none'} | ${errText(r).replace(/\|/g, '/')} | ${extra.replace(/\|/g, '/')} |`);
}

const TRAINING_LINES = Array.from({ length: 10 }, (_, i) => JSON.stringify({ messages: [{ role: 'user', content: `Smoke test question ${i + 1}` }, { role: 'assistant', content: `Smoke test answer ${i + 1}` }] })).join('\n') + '\n';

async function probeEndpoints(o, base) {
  const call = probe(base, env.OPENAI_API_KEY);
  const restricted = env.OPENAI_API_KEY_RESTRICTED ? probe(base, env.OPENAI_API_KEY_RESTRICTED) : null;
  out('## Endpoint probe');
  out();

  say('Probing: chat headers');
  const chat = await call('POST', '/chat/completions', { body: { model: o.model, messages: [{ role: 'user', content: 'Say ok.' }], max_tokens: 5 } });
  out('### Chat response headers');
  out();
  out(`- Status: ${chat.status}${chat.error ? `; error ${errText(chat)}` : ''}`);
  out(`- Header names: ${chat.headerNames.join(', ')}`);
  out(`- Rate-limit header names: ${chat.headerNames.filter((h) => h.startsWith('x-ratelimit')).join(', ') || 'none'}`);
  out(`- retry-after values: ${JSON.stringify(chat.retryValues)}; x-should-retry present: ${chat.headerNames.includes('x-should-retry')}`);
  out(`- Error body shape (on the bad request below): see the table.`);
  out();

  out('### Requests');
  out();
  out('| Request | Status | error type / code / message | Notes |');
  out('| -- | -- | -- | -- |');
  const bad = await call('POST', '/chat/completions', { body: { model: o.model, messages: [{ role: 'user', content: 'x' }], response_format: { type: 'not_a_real_type' } } });
  row('POST /chat/completions with a bad response_format', bad, `error keys: ${bad.json?.error ? Object.keys(bad.json.error).join(', ') : 'no error object'}`);

  say('Probing: fine-tuning jobs');
  const jobs = await call('GET', '/fine_tuning/jobs?limit=5');
  row('GET /fine_tuning/jobs?limit=5', jobs, jobs.json ? `${jobs.json.data?.length ?? 0} jobs, has_more ${jobs.json.has_more}` : '');
  if (env.OPENAI_PROJECT_ID) {
    const noProject = await call('GET', '/fine_tuning/jobs?limit=5', { project: false });
    row('GET /fine_tuning/jobs?limit=5 without the OpenAI-Project header', noProject, noProject.json ? `${noProject.json.data?.length ?? 0} jobs` : '');
  }
  if (restricted) {
    const r = await restricted('GET', '/fine_tuning/jobs?limit=5');
    row('GET /fine_tuning/jobs (restricted key)', r);
  }

  say('Probing: files (uploads two tiny fine-tune files, deletes them at the end)');
  const uploaded = [];
  try {
    for (const n of [1, 2]) {
      const form = new FormData();
      form.append('purpose', 'fine-tune');
      form.append('file', new Blob([TRAINING_LINES], { type: 'application/jsonl' }), `fineport-smoke-${n}.jsonl`);
      const up = await call('POST', '/files', { form });
      row(`POST /files (upload ${n}, purpose fine-tune)`, up, up.json?.id ? `bytes ${up.json.bytes}; sent ${Buffer.byteLength(TRAINING_LINES)}` : '');
      if (up.json?.id) uploaded.push(up.json.id);
    }
    if (uploaded.length > 0) {
      const id = uploaded[0];
      const meta = await call('GET', `/files/${id}`);
      row('GET /files/{id}', meta, meta.json ? `bytes ${meta.json.bytes}, purpose ${meta.json.purpose}` : '');
      const content = await call('GET', `/files/${id}/content`);
      const size = Buffer.byteLength(content.text);
      row('GET /files/{id}/content', content, content.status === 200 ? `body ${size} bytes; metadata bytes ${meta.json?.bytes}; equal: ${size === meta.json?.bytes}; Content-Length sent: ${content.contentLength !== null}` : `Content-Length sent: ${content.contentLength !== null}`);
      if (restricted) {
        row('GET /files/{id} (restricted key)', await restricted('GET', `/files/${id}`));
        row('GET /files/{id}/content (restricted key)', await restricted('GET', `/files/${id}/content`));
      }
      const first = await call('GET', '/files?purpose=fine-tune&limit=1');
      const firstId = first.json?.data?.[0]?.id;
      const second = firstId ? await call('GET', `/files?purpose=fine-tune&limit=1&after=${encodeURIComponent(firstId)}`) : null;
      const secondId = second?.json?.data?.[0]?.id;
      row('GET /files?limit=1, then &after=<first id>', first, firstId ? `page 1: ${first.json.data.length} file(s), has_more ${first.json.has_more}; page 2: ${second.json?.data?.length ?? 0} file(s); after honoured: ${Boolean(secondId) && secondId !== firstId}` : 'no files listed');
    }
  } finally {
    for (const id of uploaded) {
      const del = await call('DELETE', `/files/${id}`);
      row('DELETE /files/{id}', del, del.json?.deleted ? 'deleted' : 'NOT deleted: delete it in the dashboard');
      const gone = await call('GET', `/files/${id}`);
      row('GET /files/{id} after delete', gone);
    }
  }
  out();
}

// ---------- leak check ----------

function walk(dir) {
  const files = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (name === 'npm-cache' || name === 'node_modules') continue;
    if (statSync(p).isDirectory()) files.push(...walk(p));
    else files.push(p);
  }
  return files;
}

/** Every file the run wrote, plus the report: no key in any form. Returns the leaking paths. */
export function leaks(run, report, keys = [env.OPENAI_API_KEY, env.OPENAI_API_KEY_RESTRICTED]) {
  const finders = keys.filter(Boolean).map((k) => leakFinder(k.trim().replace(/^sk-/, '')));
  const texts = [...walk(run).map((p) => [relative(run, p), readFileSync(p, 'utf8')]), ['smoke-report.md (in memory)', report]];
  return texts.filter(([, text]) => finders.some((find) => find(text) !== null)).map(([p]) => p);
}

// ---------- main ----------

async function main() {
  const o = options(process.argv.slice(2));
  if (!env.OPENAI_API_KEY?.trim()) throw new Error('Set OPENAI_API_KEY first (see scripts/smoke/README.md for a way that keeps it out of your shell history).');
  const base = baseUrl();
  const repoState = checkout(o);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const run = join(o.outDir, `smoke-${stamp}`);
  mkdirSync(run, { recursive: true });
  places.push([run, '<run>'], [repo.replace(/[\\/]+$/, ''), '<repo>'], [homedir(), '~']);

  say('Packing and installing the package...');
  const pkg = install(run);
  const prompts = writePrompts(run);
  const key = env.OPENAI_API_KEY.trim();

  out('# fineport-baseline live smoke test');
  out();
  out(`- Date: ${new Date().toISOString()}`);
  out(`- Commit: ${repoState.sha} (${repoState.branch}${repoState.dirty ? ', with uncommitted changes' : ''})`);
  out(`- Package: fineport-baseline@${pkg.version} from npm pack (${pkg.files} files), installed into a temp app`);
  out(`- Model: \`${o.model}\``);
  out(`- API: ${base === 'https://api.openai.com/v1' ? 'api.openai.com' : 'a local mock (test run)'}; Node ${process.version}; ${process.platform}`);
  out(`- Restricted key: ${env.OPENAI_API_KEY_RESTRICTED ? 'provided' : 'not provided (those checks are skipped)'}; OPENAI_PROJECT_ID set: ${Boolean(env.OPENAI_PROJECT_ID)}`);
  out();
  out('## Tool scenarios');
  out();

  const a = join(run, 'out-a');
  const common = ['--model', o.model, '--prompts', prompts.path, '--system', prompts.system];
  await scenario('1. Normal run (--repeat 2)', { bin: pkg.bin, args: [...common, '--out', a, '--repeat', '2'], key, folder: a, expect: '1 (the bad line fails, everything else ok)' });
  await scenario('2. Resume: the same command again', { bin: pkg.bin, args: [...common, '--out', a, '--repeat', '2'], key, folder: a, expect: `1, with ${prompts.count - 1} skipped (only the bad line re-sent)` });
  writePrompts(run, { edited: true });
  await scenario('3. One line edited, then the same command', { bin: pkg.bin, args: [...common, '--out', a, '--repeat', '2'], key, folder: a, expect: `1, with ${prompts.count - 2} skipped (the edited and the bad line re-sent)` });
  writePrompts(run);
  const b = join(run, 'out-logprobs');
  await scenario('4. --logprobs', { bin: pkg.bin, args: [...common, '--out', b, '--repeat', '0', '--logprobs', '--skip-files'], key, folder: b, expect: '1; logprobs on every ok record' });
  const c = join(run, 'out-seed');
  await scenario('5. --seed 42', { bin: pkg.bin, args: [...common, '--out', c, '--repeat', '0', '--seed', '42', '--skip-files'], key, folder: c, expect: '1; system_fingerprint on ok records' });
  const d = join(run, 'out-bad-model');
  const badModel = `${o.model.slice(0, -1)}${o.model.endsWith('x') ? 'y' : 'x'}`;
  await scenario('6. A made-up --model (last character changed)', { bin: pkg.bin, args: ['--model', badModel, '--prompts', prompts.path, '--system', prompts.system, '--out', d, '--repeat', '0', '--skip-files'], key, folder: d, expect: '2, "OpenAI can\'t find model"' });
  if (env.OPENAI_API_KEY_RESTRICTED) {
    const e = join(run, 'out-restricted');
    await scenario('7. Restricted key (models only)', { bin: pkg.bin, args: [...common, '--out', e, '--repeat', '0'], key: env.OPENAI_API_KEY_RESTRICTED.trim(), folder: e, expect: '1; answers saved; the job lookup only warns' });
  } else {
    out('### 7. Restricted key');
    out();
    out('Skipped: OPENAI_API_KEY_RESTRICTED not set.');
    out();
  }

  await probeEndpoints(o, base);

  const report = lines.join('\n') + '\n';
  const leaked = leaks(run, report);
  if (leaked.length > 0) {
    // Never leave a report with a key in it. Names only, never contents.
    say(`STOP: a key was found in: ${leaked.join(', ')}. The report was not written. Don't share anything from ${run}; delete it.`);
    return 1;
  }
  const reportPath = join(run, 'smoke-report.md');
  writeFileSync(reportPath, report);
  rmSync(join(run, 'npm-cache'), { recursive: true, force: true });
  say(`\nDone. Report: ${reportPath}`);
  say('Read it, then paste it into the FIN-25 conversation. It contains no key.');
  return 0;
}

// Run only when called as a script (tests import leaks and scrub).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => { process.exitCode = code; }, (e) => {
    say(`Smoke test stopped: ${scrub(e.message)}`);
    process.exitCode = 1;
  });
}
