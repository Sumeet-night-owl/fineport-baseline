// Command-line options and environment → one validated config object.
// Pure: no printing, no process.exit. The bin prints and exits.
//
// The config never holds the API key. The client reads OPENAI_API_KEY from the
// environment itself (FIN-10); here we only check that it's set.
//
// OPENAI_BASE_URL is never read as a base URL: many developers set it globally
// for proxies, and using it would send their OpenAI key to the proxy and record
// answers that may not come from their fine-tune. We only warn that it's ignored.
import { parseArgs } from 'node:util';
import { statSync } from 'node:fs';

export const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
const TEST_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

// Defaults are applied here, not via parseArgs `default` (that needs Node 18.11+).
const OPTIONS = {
  model: { type: 'string' },
  prompts: { type: 'string' },
  out: { type: 'string' },
  system: { type: 'string' },
  temperature: { type: 'string' },
  seed: { type: 'string' },
  logprobs: { type: 'boolean' },
  concurrency: { type: 'string' },
  'max-retries': { type: 'string' },
  timeout: { type: 'string' },
  'skip-files': { type: 'boolean' },
  repeat: { type: 'string' },
  'max-wait': { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
};

const HELP_HINT = 'Run fineport-baseline --help to see all options.';
const INVENTORY_HELP_HINT = 'Run fineport-baseline inventory --help to see its options.';

class UsageError extends Error {}

/** Turn parseArgs' errors into one-line messages that say what's wrong, then how to fix it. */
function argsError(e, options = OPTIONS) {
  const quoted = /'([^']+)'/.exec(e.message)?.[1]?.replace(/ <value>$/, '');
  switch (e.code) {
    case 'ERR_PARSE_ARGS_UNKNOWN_OPTION':
      return `Unknown option ${quoted}. ${HELP_HINT}`;
    case 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE':
      return options[quoted?.replace(/^--/, '')]?.type === 'boolean'
        ? `${quoted} doesn't take a value. Use just ${quoted}.`
        : /ambiguous/.test(e.message)
          ? `${quoted} needs a value. To pass a value starting with "-", write ${quoted}=<value>.`
          : `${quoted} needs a value, e.g. ${quoted} <value>. ${HELP_HINT}`;
    case 'ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL':
      if (quoted === 'inventory') return 'inventory must come first: fineport-baseline inventory [--out <dir>] [--json].';
      return `Unexpected argument "${quoted}". Every option needs a --name, e.g. --prompts ${quoted}.`;
    default:
      return `${e.message}. ${HELP_HINT}`;
  }
}

function integer(name, raw, fallback, min, max) {
  if (raw === undefined) return fallback;
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!(n >= min && n <= max)) throw new UsageError(`--${name} must be a whole number from ${min} to ${max}, got "${raw}".`);
  return n;
}

function seed(raw) {
  if (raw === undefined) return null;
  const n = /^-?\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n)) throw new UsageError(`--seed must be a whole number, got "${raw}".`);
  return n;
}

function temperatureMode(raw) {
  if (raw === undefined || raw === '0') return 'zero';
  if (raw === 'keep') return 'keep';
  throw new UsageError(`--temperature must be 0 or keep, got "${raw}". Use keep to send each prompt line's own temperature.`);
}

function requireFile(flag, path) {
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat) throw new UsageError(`${flag} file not found: ${path}. Check the path and try again.`);
  if (!stat.isFile()) throw new UsageError(`${flag} must be a file, but ${path} is not a file.`);
}

function baseUrl(env) {
  const raw = env.FINEPORT_TEST_BASE_URL;
  if (!raw) return DEFAULT_BASE_URL;
  let url;
  try { url = new URL(raw); } catch { url = null; }
  if (!url || !['http:', 'https:'].includes(url.protocol) || !TEST_HOSTS.has(url.hostname)) {
    throw new UsageError('FINEPORT_TEST_BASE_URL must point at localhost.');
  }
  return url.href.replace(/\/+$/, '');
}

const missingKeyMessage = [
  "OPENAI_API_KEY isn't set. Set it in this terminal, then run the command again:",
  "  macOS / Linux:         printf 'OpenAI key: '; read -rs OPENAI_API_KEY; echo; export OPENAI_API_KEY",
  "  Windows (PowerShell):  $env:OPENAI_API_KEY = [Net.NetworkCredential]::new('', (Read-Host -AsSecureString 'OpenAI key')).Password",
  'These ask for the key without showing it or saving it in your shell history.',
].join('\n');

/** The missing-key result, or null when OPENAI_API_KEY is set. Shared by both commands. */
function missingKey(env) {
  if (!env.OPENAI_API_KEY?.trim()) return { ok: false, message: missingKeyMessage, exitCode: 2 };
  return null;
}

/** OpenAI-Organization / OpenAI-Project headers from the environment. */
function envHeaders(env) {
  const headers = {};
  if (env.OPENAI_ORG_ID?.trim()) headers['OpenAI-Organization'] = env.OPENAI_ORG_ID.trim();
  if (env.OPENAI_PROJECT_ID?.trim()) headers['OpenAI-Project'] = env.OPENAI_PROJECT_ID.trim();
  return headers;
}

/** Warnings about the environment, shared by both commands. */
function envWarnings(env) {
  const warnings = [];
  if (env.OPENAI_BASE_URL) {
    warnings.push("OPENAI_BASE_URL is set but ignored: fineport-baseline only talks to api.openai.com, so your key can't be sent to a proxy and the answers come from your real fine-tune.");
  }
  return warnings;
}

function checkOutDir(outDir, flag = '--out') {
  const out = statSync(outDir, { throwIfNoEntry: false });
  if (out && !out.isDirectory()) throw new UsageError(`${flag} must be a folder, but ${outDir} is a file. Choose another ${flag}.`);
}

const INVENTORY_OPTIONS = {
  out: { type: 'string' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
};

/**
 * `fineport-baseline inventory [--out <dir>] [--json]` (FIN-28, BASE-0011).
 * @returns {{ ok: true, action: 'inventory-help' }
 *         | { ok: true, action: 'inventory', config: object, warnings: string[] }
 *         | { ok: false, message: string, exitCode: number }}
 */
export function parseInventoryConfig(argv, env) {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: INVENTORY_OPTIONS, strict: true, allowPositionals: false }));
  } catch (e) {
    const message = argsError(e, INVENTORY_OPTIONS).replace(HELP_HINT, INVENTORY_HELP_HINT);
    return { ok: false, message, exitCode: 2 };
  }
  if (values.help) return { ok: true, action: 'inventory-help' };
  try {
    const config = {
      outDir: values.out ?? './fineport-inventory',
      json: values.json === true,
      // Fixed for inventory: a handful of small, free GETs, so it gives up
      // sooner than the recorder (BASE-0011).
      timeoutMs: 60_000,
      maxRetries: 2,
      maxWaitMs: 60_000,
      baseUrl: baseUrl(env),
      extraHeaders: {},
    };
    const noKey = missingKey(env);
    if (noKey) return noKey;
    checkOutDir(config.outDir);
    config.extraHeaders = envHeaders(env);
    return { ok: true, action: 'inventory', config, warnings: envWarnings(env) };
  } catch (e) {
    if (e instanceof UsageError) return { ok: false, message: e.message, exitCode: 2 };
    throw e;
  }
}

/**
 * @param {string[]} argv arguments after the script name
 * @param {Record<string, string | undefined>} env
 * @returns {{ ok: true, action: 'help' | 'version' }
 *         | { ok: true, action: 'run', config: object, warnings: string[] }
 *         | ReturnType<typeof parseInventoryConfig>
 *         | { ok: false, message: string, exitCode: number }}
 */
export function parseConfig(argv, env) {
  // The recorder takes no positional arguments, so a first argument of
  // "inventory" can only mean the subcommand (BASE-0011).
  if (argv[0] === 'inventory') return parseInventoryConfig(argv.slice(1), env);
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: OPTIONS, strict: true, allowPositionals: false }));
  } catch (e) {
    return { ok: false, message: argsError(e), exitCode: 2 };
  }
  if (values.help) return { ok: true, action: 'help' };
  if (values.version) return { ok: true, action: 'version' };

  try {
    for (const flag of ['model', 'prompts']) {
      if (!values[flag]?.trim()) throw new UsageError(`--${flag} is required. ${HELP_HINT}`);
    }
    const config = {
      model: values.model.trim(),
      promptsPath: values.prompts,
      outDir: values.out ?? './fineport-baseline',
      systemPromptPath: values.system ?? null,
      temperatureMode: temperatureMode(values.temperature),
      seed: seed(values.seed),
      logprobs: values.logprobs === true,
      concurrency: integer('concurrency', values.concurrency, 4, 1, 16),
      maxRetries: integer('max-retries', values['max-retries'], 6, 0, 20),
      timeoutMs: integer('timeout', values.timeout, 60, 5, 600) * 1000,
      skipFiles: values['skip-files'] === true,
      repeat: integer('repeat', values.repeat, 100, 0, 500), // 100: BASE-0007
      maxWaitMs: integer('max-wait', values['max-wait'], 300, 0, 3600) * 1000,
      baseUrl: baseUrl(env),
      extraHeaders: {},
    };

    const noKey = missingKey(env);
    if (noKey) return noKey;

    requireFile('--prompts', config.promptsPath);
    if (config.systemPromptPath !== null) requireFile('--system', config.systemPromptPath);
    checkOutDir(config.outDir);

    config.extraHeaders = envHeaders(env);

    const warnings = envWarnings(env);
    if (!config.model.startsWith('ft:')) {
      warnings.push(`--model ${config.model} doesn't start with "ft:". This doesn't look like a fine-tuned model id.`);
    }
    return { ok: true, action: 'run', config, warnings };
  } catch (e) {
    if (e instanceof UsageError) return { ok: false, message: e.message, exitCode: 2 };
    throw e;
  }
}
