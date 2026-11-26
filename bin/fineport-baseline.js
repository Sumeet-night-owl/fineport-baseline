#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { VERSION } from '../src/version.js';
import { HELP } from '../src/help.js';
import { parseConfig } from '../src/config.js';
import { loadPrompts, readSystemPrompt, PromptsFileError } from '../src/prompts.js';
import { buildRequests } from '../src/request.js';
import { createClient } from '../src/openai-client.js';
import { FatalApiError } from '../src/errors.js';
import { readManifest, buildManifest, writeManifest } from '../src/manifest.js';
import { checkResume, ResumeError } from '../src/resume.js';
import { fileStats } from '../src/checksum.js';
import { openStore, ANSWERS, REMOVED } from '../src/answers-store.js';
import { join } from 'node:path';
import { buildRecord } from '../src/record.js';
import { runAll } from '../src/runner.js';
import { createProgress } from '../src/progress.js';
import { EXIT } from '../src/exit-codes.js';

// All human output goes to stderr; stdout is only for --help and --version.
// Prompts are referred to by counts only, never by text (FIN-5 conventions).
const say = (text) => process.stderr.write(`${text}\n`);
const warn = (w) => say(`Warning: ${w}`);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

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
  const { config, warnings } = result;
  warnings.forEach(warn);

  let systemPrompt = null;
  let systemPromptSha256 = null;
  if (config.systemPromptPath !== null) {
    systemPrompt = await readSystemPrompt(config.systemPromptPath);
    // FORMAT.md: the hash is of the file's raw bytes.
    systemPromptSha256 = createHash('sha256').update(await readFile(config.systemPromptPath)).digest('hex');
  }
  let loaded;
  try {
    loaded = await loadPrompts(config.promptsPath, { systemPrompt });
  } catch (e) {
    if (!(e instanceof PromptsFileError)) throw e;
    say(e.message);
    return EXIT.STOPPED;
  }
  loaded.warnings.forEach(warn);
  const { prompts } = loaded;
  say(`Read ${plural(prompts.length, 'prompt')}.`);

  const { requests, warnings: requestWarnings } = buildRequests(prompts, config);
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
    say(e.message);
    return EXIT.STOPPED;
  }

  // Resume checks (BASE-0001), before anything is written or sent.
  const label = config.outDir;
  const promptsFile = await fileStats(config.promptsPath);
  let manifest;
  let store;
  try {
    manifest = await readManifest(config.outDir, label);
    if (manifest !== null) {
      const refusal = checkResume(manifest, {
        model: config.model,
        temperatureMode: config.temperatureMode,
        maxCompletionTokens: null,
        systemPromptSha256,
        seed: config.seed,
        logprobs: config.logprobs,
      }, label);
      if (refusal) throw new ResumeError(refusal);
      const previous = manifest.prompts_file?.sha256;
      if (typeof previous === 'string' && previous !== promptsFile.sha256) {
        warn('The prompts file changed since the last run. Unchanged prompts are kept; changed ones are sent again.');
      }
    }
    store = await openStore(config.outDir, { prompts, model: config.model, label, warn });
  } catch (e) {
    if (!(e instanceof ResumeError)) throw e;
    say(e.message);
    return EXIT.STOPPED;
  }

  const todo = requests.filter(({ prompt }) => !store.shouldSkip(prompt));
  const skipped = requests.length - todo.length;
  if (skipped > 0) say(`${plural(skipped, 'prompt')} already answered in ${label}; sending the other ${todo.length}.`);

  // The run has started: from here on manifest.json describes it, first as
  // in progress (finished_at null), then finished. Never earlier, so a
  // refused or invalid run leaves an existing manifest untouched.
  const run = { started_at: new Date().toISOString(), finished_at: null, interrupted: false, stopped_reason: null, counts: { ok: 0, failed: 0, skipped_resumed: skipped } };
  const saveManifest = async (totals) => {
    const answers = await fileStats(join(config.outDir, ANSWERS));
    await writeManifest(config.outDir, buildManifest({
      previous: manifest, config, systemPromptSha256, promptsFile, totals, run,
      answersFile: { sha256: answers.sha256, records: answers.nonBlankLines },
    }));
  };
  await saveManifest(store.counts());

  // Ctrl-C: stop starting prompts and let requests already sent finish. A
  // second Ctrl-C quits at once (answers already written are kept; the next
  // run repairs a half-written last line, BASE-0006).
  const controller = new AbortController();
  const onSigint = () => {
    if (controller.signal.aborted) process.exit(EXIT.INTERRUPTED);
    say('\nStopping: waiting for requests already sent. Press Ctrl-C again to quit now.');
    controller.abort();
  };
  process.on('SIGINT', onSigint);

  const progress = createProgress({ total: todo.length });
  const stats = { done: 0, ok: 0, failed: 0, retrying: 0 };
  let summary = null;
  let failure = null;
  try {
    summary = await runAll(todo, {
      concurrency: config.concurrency,
      signal: controller.signal,
      worker: async ({ prompt, body }, { signal }) => {
        const startedAt = new Date();
        let retrying = false;
        try {
          const res = await client.chat(body, {
            signal,
            onRetry: () => {
              if (retrying) return;
              retrying = true;
              stats.retrying++;
              progress.update(stats);
            },
          });
          return buildRecord(prompt, body, res, { startedAt, finishedAt: new Date() });
        } finally {
          if (retrying) stats.retrying--;
        }
      },
      onResult: async (record) => {
        await store.append(record);
        stats.done++;
        if (record.status === 'ok') stats.ok++;
        else stats.failed++;
        progress.update(stats);
      },
    });
  } catch (e) {
    failure = e;
  } finally {
    progress.done();
    process.off('SIGINT', onSigint);
  }

  const final = await store.compact();
  run.finished_at = new Date().toISOString();
  run.interrupted = Boolean(summary?.interrupted);
  run.counts.ok = stats.ok;
  run.counts.failed = stats.failed;
  if (failure) {
    run.stopped_reason = failure instanceof FatalApiError
      ? (failure.error?.code ?? failure.error?.type ?? 'fatal_error')
      : 'internal_error';
  }
  await saveManifest(final);
  if (final.moved > 0) {
    warn(`${plural(final.moved, 'answer')} for prompts no longer in the prompts file ${final.moved === 1 ? 'was' : 'were'} moved to ${REMOVED} (kept, not deleted).`);
  }
  if (final.restored > 0) say(`Restored ${plural(final.restored, 'answer')} from ${REMOVED} without sending them again.`);

  if (failure) {
    if (!(failure instanceof FatalApiError)) throw failure;
    say(failure.message);
    say(`Answers received so far are saved in ${label}. Fix the problem and run the same command again to continue.`);
    return EXIT.STOPPED;
  }
  const missing = prompts.length - final.ok - final.failed;
  say(`Answers: ${final.ok} ok, ${final.failed} failed${missing > 0 ? `, ${missing} not sent yet` : ''}. Saved in ${label}.`);
  if (summary.interrupted) {
    say('Stopped. Run the same command again to continue.');
    return EXIT.INTERRUPTED;
  }
  if (final.failed > 0) {
    say('Run the same command again to retry the failed prompts.');
    return EXIT.SOME_FAILED;
  }
  return EXIT.OK;
}

process.exitCode = await main();
