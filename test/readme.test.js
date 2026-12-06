// The README can't drift from the code (FIN-20): its options, environment
// variables, examples, exit codes, messages, output folder and links are
// checked against the real thing, and so are two of its privacy claims
// (no dependencies; only the OpenAI client touches the network).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HELP } from '../src/help.js';
import { EXIT } from '../src/exit-codes.js';
import { loadPrompts } from '../src/prompts.js';
import { MOCK_MODEL } from './mock-openai.js';
import { tempRoot, runCli, mockFor } from './helpers/cli.js';

const repo = fileURLToPath(new URL('..', import.meta.url));
const readme = readFileSync(join(repo, 'README.md'), 'utf8');
const { fresh } = tempRoot('fineport-readme-');

/** The text between <!-- name --> and <!-- /name --> in the README. */
function block(name) {
  const m = readme.match(new RegExp(`<!-- ${name} -->([\\s\\S]*?)<!-- /${name} -->`));
  assert.ok(m, `README is missing the ${name} block`);
  return m[1];
}
/** First-column cells of a markdown table (header and separator rows skipped), without backticks and with \| unescaped. */
function firstColumn(text) {
  const rows = text.split('\n').filter((l) => l.startsWith('|') && !/^\|[\s|-]+\|$/.test(l));
  return rows.slice(1).map((l) => l.slice(1).split(/(?<!\\)\|/)[0].trim().replace(/\\\|/g, '|').replace(/`/g, ''));
}
/** Fenced code blocks of one language. */
const fences = (lang) => [...readme.matchAll(new RegExp(`\`\`\`${lang}\\n([\\s\\S]*?)\`\`\``, 'g'))].map((m) => m[1]);

test('options table: the same flags and placeholders as --help, both ways', () => {
  const fromHelp = [...HELP.matchAll(/^ {2}((?:-\w, )?--[a-z-]+(?: <[^>]+>)?)/gm)].map((m) => m[1]).sort();
  const fromReadme = firstColumn(block('options')).sort();
  assert.deepEqual(fromReadme, fromHelp);
});

test('environment variables: the same as --help', () => {
  const helpEnv = HELP.slice(HELP.indexOf('Environment:'));
  const fromHelp = [...helpEnv.matchAll(/^ {2}([A-Z_]+)\s/gm)].map((m) => m[1]).sort();
  const section = readme.slice(readme.indexOf('Environment variables:'), readme.indexOf('Running again into the same'));
  assert.deepEqual(firstColumn(section).sort(), fromHelp);
});

test('every prompts.jsonl example in the README loads with loadPrompts', async () => {
  const blocks = fences('jsonl');
  assert.ok(blocks.length >= 4, 'the README has jsonl examples');
  for (const [i, text] of blocks.entries()) {
    const path = join(fresh(), 'prompts.jsonl');
    writeFileSync(path, text);
    const { prompts } = await loadPrompts(path, { systemPrompt: 'You are helpful.' });
    assert.equal(prompts.length, text.trim().split('\n').length, `jsonl example ${i + 1}`);
  }
});

test('the training-file example: the assistant answer becomes the reference, not part of the request', async () => {
  const text = fences('jsonl').find((b) => b.includes('"assistant"'));
  const path = join(fresh(), 'prompts.jsonl');
  writeFileSync(path, text);
  const { prompts } = await loadPrompts(path, { systemPrompt: null });
  assert.deepEqual(prompts[0].reference, { role: 'assistant', content: '30 days from delivery.' });
  assert.equal(prompts[0].body.messages.at(-1).role, 'user');
});

test('exit-code table: exactly the codes in src/exit-codes.js', () => {
  assert.deepEqual(firstColumn(block('exit-codes')).map(Number).sort((a, b) => a - b), Object.values(EXIT).sort((a, b) => a - b));
});

test('troubleshooting: every message heading is printed by the code, word for word', () => {
  const headings = [...block('messages').matchAll(/^\*\*`([^`]+)`\*\*/gm)].map((m) => m[1]);
  assert.ok(headings.length >= 10);
  const source = ['src', 'bin'].flatMap((d) => readdirSync(join(repo, d)).filter((f) => f.endsWith('.js')).map((f) => readFileSync(join(repo, d, f), 'utf8'))).join('\n');
  for (const h of headings) assert.ok(source.includes(h), `"${h}" isn't in src/ or bin/`);
});

test('the output folder tree lists the same files as FORMAT.md', () => {
  const format = readFileSync(join(repo, 'FORMAT.md'), 'utf8');
  const names = (text) => [...text.matchAll(/[\u251c\u2514]\u2500\u2500 (\S+)/g)].map((m) => m[1]).sort();
  const tree = (text, start) => text.slice(text.indexOf(start), text.indexOf('```', text.indexOf(start)));
  assert.deepEqual(names(tree(readme, 'fineport-baseline/\n')), names(tree(format, '<out>/')));
});

test('local links point at files that exist', () => {
  const links = [...readme.matchAll(/\]\(([^)#]+)\)/g)].map((m) => m[1]).filter((l) => !/^https?:/.test(l));
  assert.ok(links.length > 0);
  for (const l of links) assert.ok(existsSync(join(repo, l)), l);
});

test('the quick start command works against the mock', async (t) => {
  const command = fences('sh').find((b) => b.includes('npx fineport-baseline'));
  const args = command.trim().replace(/^npx fineport-baseline@\S+ /, '').split(/\s+/);
  assert.equal(args[args.indexOf('--model') + 1], MOCK_MODEL, 'the README model id is the mock model');
  const dir = fresh();
  const prompts = fences('jsonl')[0];
  writeFileSync(join(dir, 'prompts.jsonl'), prompts);
  const r = await runCli([...args, '--out', join(dir, 'fineport-baseline')], { mock: await mockFor(t), cwd: dir });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /\nDone in \d+s\.\n/);
});

test('every npx command in the README is pinned to the version in package.json (FIN-21)', () => {
  const { version } = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
  const commands = [...readme.matchAll(/npx fineport-baseline(\S*)/g)];
  assert.ok(commands.length >= 2, 'the README has npx commands');
  for (const [whole, suffix] of commands) assert.equal(suffix, `@${version}`, `"${whole}" should be npx fineport-baseline@${version}`);
  // The quick start's run command is one of them.
  const quickStart = readme.slice(readme.indexOf('## Quick start'), readme.indexOf('## Not sure what you have'));
  assert.match(quickStart, new RegExp(`npx fineport-baseline@${version.replace(/\./g, '\\.')} --model `));
});

// ---------- privacy claims ----------

test('claim "no dependencies": package.json has none of any kind', () => {
  const pkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'bundleDependencies', 'bundledDependencies']) {
    assert.ok(!pkg[field] || Object.keys(pkg[field]).length === 0, field);
  }
});

test('claim "talks only to OpenAI": only src/openai-client.js makes network requests', () => {
  const network = /\bfetch\s*\(|from ['"](node:)?(https?|http2|net|tls|dgram)['"]|require\(['"](node:)?(https?|http2|net|tls|dgram)['"]\)|\bWebSocket\b|\bXMLHttpRequest\b/;
  const hits = [];
  for (const dir of ['src', 'bin']) {
    for (const f of readdirSync(join(repo, dir)).filter((n) => n.endsWith('.js'))) {
      const code = readFileSync(join(repo, dir, f), 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l));
      if (code.some((l) => network.test(l))) hits.push(`${dir}/${f}`);
    }
  }
  assert.deepEqual(hits, ['src/openai-client.js']);
});

test('claim "it only reads your OpenAI account": the only non-GET request is POST /chat/completions', () => {
  const client = readFileSync(join(repo, 'src', 'openai-client.js'), 'utf8');
  const calls = [...client.matchAll(/request\('([A-Z]+)', ([^,]+),/g)].map((m) => [m[1], m[2]]);
  assert.ok(calls.length >= 3, 'found the client methods');
  assert.deepEqual(calls.filter(([method]) => method !== 'GET'), [['POST', "'/chat/completions'"]]);
  // And nothing else calls fetch with a method of its own.
  assert.doesNotMatch(client.replace(/method,/, ''), /method:\s*['"`]/);
});

