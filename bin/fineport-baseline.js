#!/usr/bin/env node
import { VERSION } from '../src/version.js';
import { HELP } from '../src/help.js';
import { parseConfig } from '../src/config.js';
import { loadPrompts, readSystemPrompt, PromptsFileError } from '../src/prompts.js';
import { buildRequests } from '../src/request.js';
import { createClient } from '../src/openai-client.js';
import { FatalApiError } from '../src/errors.js';

// All human output goes to stderr; stdout is only for --help and --version.
const warn = (w) => process.stderr.write(`Warning: ${w}\n`);

async function main() {
  const result = parseConfig(process.argv.slice(2), process.env);
  if (!result.ok) {
    process.stderr.write(`${result.message}\n`);
    return result.exitCode;
  }
  if (result.action === 'help') {
    process.stdout.write(HELP);
    return 0;
  }
  if (result.action === 'version') {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  const { config, warnings } = result;
  warnings.forEach(warn);

  const systemPrompt = config.systemPromptPath === null ? null : await readSystemPrompt(config.systemPromptPath);
  let loaded;
  try {
    loaded = await loadPrompts(config.promptsPath, { systemPrompt });
  } catch (e) {
    if (!(e instanceof PromptsFileError)) throw e;
    process.stderr.write(`${e.message}\n`);
    return 2;
  }
  loaded.warnings.forEach(warn);
  const n = loaded.prompts.length;
  process.stderr.write(`Read ${n} prompt${n === 1 ? '' : 's'}.\n`);

  const { warnings: requestWarnings } = buildRequests(loaded.prompts, config);
  requestWarnings.forEach(warn);

  // The key goes straight from the environment into the client and is held
  // only there. The host guard runs here, before anything is sent.
  let client;
  try {
    client = createClient({
      baseUrl: config.baseUrl,
      apiKey: process.env.OPENAI_API_KEY.trim(),
      headers: config.extraHeaders,
      timeoutMs: config.timeoutMs,
      maxRetries: config.maxRetries,
      maxWaitMs: config.maxWaitMs,
    });
  } catch (e) {
    if (!(e instanceof FatalApiError)) throw e;
    process.stderr.write(`${e.message}\n`);
    return 2;
  }
  void client; // used by the runner (FIN-12)

  // Sending arrives with the runner (FIN-12). Until then, don't
  // pretend a run succeeded.
  process.stderr.write("Options and prompts are valid, but recording isn't built yet.\n");
  return 1;
}

process.exitCode = await main();
