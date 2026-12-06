#!/usr/bin/env node
// fineport-baseline: save your fine-tuned OpenAI model's answers before it's
// shut down. This file reads the command line and the key, runs the recorder
// (src/run.js) and prints the summary (src/summary.js), or runs
// `inventory` (src/inventory.js, FIN-28).
//
// All human output goes to stderr; stdout is only for --help, --version and
// `inventory --json`.
// Prompts are referred to by counts only, never by text (FIN-5 conventions).
import { VERSION } from '../src/version.js';
import { HELP, INVENTORY_HELP } from '../src/help.js';
import { parseConfig } from '../src/config.js';
import { createClient } from '../src/openai-client.js';
import { record } from '../src/run.js';
import { formatSummary } from '../src/summary.js';
import { runInventory } from '../src/inventory.js';
import { EXIT } from '../src/exit-codes.js';

const say = (text) => process.stderr.write(`${text}\n`);
const warn = (w) => say(`Warning: ${w}`);

// Exit codes: see src/exit-codes.js (FIN-18).
async function main() {
  const result = parseConfig(process.argv.slice(2), process.env);
  if (!result.ok) {
    say(result.message);
    return result.exitCode;
  }
  if (result.action === 'help') {
    process.stdout.write(HELP);
    return EXIT.OK;
  }
  if (result.action === 'version') {
    process.stdout.write(`${VERSION}\n`);
    return EXIT.OK;
  }
  if (result.action === 'inventory-help') {
    process.stdout.write(INVENTORY_HELP);
    return EXIT.OK;
  }
  const { config, warnings } = result;
  warnings.forEach(warn);

  // The key goes straight from the environment into the client and is held
  // only there. The host guard runs when the command creates the client,
  // before anything is sent (for the recorder, after the prompts are read).
  const makeClient = () => createClient({
    baseUrl: config.baseUrl,
    apiKey: process.env.OPENAI_API_KEY.trim(),
    headers: config.extraHeaders,
    timeoutMs: config.timeoutMs,
    maxRetries: config.maxRetries,
    maxWaitMs: config.maxWaitMs,
  });

  if (result.action === 'inventory') {
    return runInventory({ config, makeClient, say, warn, print: (text) => process.stdout.write(text) });
  }

  const { exitCode, summary } = await record({ config, makeClient, say, warn });
  if (summary) say(formatSummary(summary));
  return exitCode;
}

process.exitCode = await main();
