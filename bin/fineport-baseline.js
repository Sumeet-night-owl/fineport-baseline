#!/usr/bin/env node
import { VERSION } from '../src/version.js';

// Skeleton entry point. Argument parsing arrives in FIN-8; for now every
// invocation prints the version to stdout and exits 0.
process.stdout.write(`${VERSION}\n`);
process.exitCode = 0;
