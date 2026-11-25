#!/usr/bin/env node
import { VERSION } from '../src/version.js';
import { HELP } from '../src/help.js';
import { parseConfig } from '../src/config.js';

// All human output goes to stderr; stdout is only for --help and --version.
const result = parseConfig(process.argv.slice(2), process.env);

if (!result.ok) {
  process.stderr.write(`${result.message}\n`);
  process.exitCode = result.exitCode;
} else if (result.action === 'help') {
  process.stdout.write(HELP);
} else if (result.action === 'version') {
  process.stdout.write(`${VERSION}\n`);
} else {
  for (const w of result.warnings) process.stderr.write(`Warning: ${w}\n`);
  // Recording arrives in later tickets (FIN-9 onwards). Until then, don't
  // pretend a run succeeded.
  process.stderr.write("Options are valid, but recording isn't built yet.\n");
  process.exitCode = 1;
}
