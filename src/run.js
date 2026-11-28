// One recording run, from the prompts file to the final manifest (FIN-18).
// The bin parses the command line, creates the client (the only place the
// key is read) and prints the summary; everything in between is here.
// Order: prompts, requests, client, resume checks, store, start manifest,
// answers, compact, repeats (FIN-26), fine-tuning lookup and downloads
// (FIN-16, FIN-17), final manifest. Exit codes: src/exit-codes.js.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadPrompts, readSystemPrompt, PromptsFileError } from './prompts.js';
import { buildRequests } from './request.js';
import { FatalApiError, AbortedError } from './errors.js';
import { readManifest, buildManifest, writeManifest } from './manifest.js';
import { checkResume, ResumeError } from './resume.js';
import { fileStats } from './checksum.js';
import { openStore, ANSWERS, REMOVED } from './answers-store.js';
import { buildRecord } from './record.js';
import { runAll } from './runner.js';
import { createProgress } from './progress.js';
import { runRepeats } from './repeat.js';
import { recordFineTune } from './fine-tune.js';
import { trainingFileWarning } from './downloads.js';
import { EXIT } from './exit-codes.js';

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * Run the recorder. Messages during the run go to `say` and `warn`; the end
 * of the run is returned as data for formatSummary (src/summary.js).
 * @param {object} options
 * @param {object} options.config from parseConfig
 * @param {() => object} options.makeClient creates the OpenAI client; called after the prompts are read
 * @param {(text: string) => void} options.say
 * @param {(text: string) => void} options.warn
 * @param {() => number} [options.now]
 * @returns {Promise<{ exitCode: number, summary: object | null }>} summary is null when the
 *   run stopped before it started (bad input, refused resume); the reason was already printed.
 */
export async function record({ config, makeClient, say, warn, now = Date.now }) {
  const startedMs = now();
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
    return { exitCode: EXIT.STOPPED, summary: null };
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
    client = makeClient();
  } catch (e) {
    if (!(e instanceof FatalApiError)) throw e;
    say(e.message);
    return { exitCode: EXIT.STOPPED, summary: null };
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
    return { exitCode: EXIT.STOPPED, summary: null };
  }

  const todo = requests.filter(({ prompt }) => !store.shouldSkip(prompt));
  const skipped = requests.length - todo.length;
  if (skipped > 0) say(`${plural(skipped, 'prompt')} already answered in ${label}; sending the other ${todo.length}.`);

  // The run has started: from here on manifest.json describes it, first as
  // in progress (finished_at null), then finished. Never earlier, so a
  // refused or invalid run leaves an existing manifest untouched.
  const run = { started_at: new Date().toISOString(), finished_at: null, interrupted: false, stopped_reason: null, counts: { ok: 0, failed: 0, skipped_resumed: skipped } };
  // Until this run's lookup has a result, the earlier one is kept (FORMAT.md).
  let fineTune = manifest?.fine_tune ?? null;
  const saveManifest = async (totals, repeat = null) => {
    const answers = await fileStats(join(config.outDir, ANSWERS));
    await writeManifest(config.outDir, buildManifest({
      previous: manifest, config, systemPromptSha256, promptsFile, totals, run, repeat, fineTune,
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
    say('\nStopping: waiting for requests already sent (a download in progress stops now). Press Ctrl-C again to quit now.');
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
  }

  const final = await store.compact();
  if (final.moved > 0) {
    warn(`${plural(final.moved, 'answer')} for prompts no longer in the prompts file ${final.moved === 1 ? 'was' : 'were'} moved to ${REMOVED} (kept, not deleted).`);
  }
  if (final.restored > 0) say(`Restored ${plural(final.restored, 'answer')} from ${REMOVED} without sending them again.`);

  // The repeat sample (FIN-26), only after a main run that wasn't stopped.
  // Failed repeats don't change the exit code; a fatal error stops the run.
  let repeats = { summary: null, failure: null, interrupted: false };
  if (!failure && !summary.interrupted) {
    const answered = prompts.map((p) => store.get(p.id)).filter((r) => r?.status === 'ok');
    const total = Math.min(config.repeat, answered.length);
    if (total > 0) say(`Repeat check: re-asking ${plural(total, 'answered prompt')} to measure how often the model disagrees with itself.`);
    const repeatProgress = createProgress({ total });
    const repeatStats = { done: 0, ok: 0, failed: 0, retrying: 0 };
    repeats = await runRepeats({
      client, outDir: config.outDir, answers: answered, n: config.repeat, previousSeed: manifest?.repeat?.seed ?? null,
      concurrency: config.concurrency, signal: controller.signal, model: config.model, label, warn,
      onProgress: (record) => {
        repeatStats.done++;
        if (record.status === 'ok') repeatStats.ok++;
        else repeatStats.failed++;
        repeatProgress.update(repeatStats);
      },
    });
    repeatProgress.done();
  }
  // A run that didn't reach the repeats keeps the earlier summary (FORMAT.md).
  const repeatBlock = config.repeat === 0 ? null : (repeats.summary ?? manifest?.repeat ?? null);

  // The fine-tuning job lookup and file downloads (FIN-16, FIN-17), last:
  // everything paid for is saved first, and the manifest is written before
  // and during it. Problems are warnings; only Ctrl-C stops it (BASE-0008,
  // BASE-0009). --skip-files keeps the earlier result.
  let lookupInterrupted = false;
  let trainingWarning = null;
  if (!failure && !repeats.failure && !summary.interrupted && !repeats.interrupted && !config.skipFiles) {
    await saveManifest(final, repeatBlock);
    try {
      fineTune = await recordFineTune({
        client, outDir: config.outDir, model: config.model, signal: controller.signal, warn, previous: fineTune,
        onChange: async (block) => { fineTune = block; await saveManifest(final, repeatBlock); },
      });
      trainingWarning = trainingFileWarning(fineTune?.files ?? []);
    } catch (e) {
      if (!(e instanceof AbortedError)) throw e;
      lookupInterrupted = true;
    }
  }
  process.off('SIGINT', onSigint);

  run.finished_at = new Date().toISOString();
  run.interrupted = Boolean(summary?.interrupted || repeats.interrupted || lookupInterrupted);
  run.counts.ok = stats.ok;
  run.counts.failed = stats.failed;
  const stoppedBy = failure ?? repeats.failure;
  if (stoppedBy) {
    run.stopped_reason = stoppedBy instanceof FatalApiError
      ? (stoppedBy.error?.code ?? stoppedBy.error?.type ?? 'fatal_error')
      : 'internal_error';
  }
  await saveManifest(final, repeatBlock);

  if (stoppedBy && !(stoppedBy instanceof FatalApiError)) throw stoppedBy;
  const missing = prompts.length - final.ok - final.failed;
  const interrupted = Boolean(summary?.interrupted || repeats.interrupted || lookupInterrupted);
  const exitCode = stoppedBy ? EXIT.STOPPED
    : interrupted ? EXIT.INTERRUPTED
      : final.failed > 0 ? EXIT.SOME_FAILED : EXIT.OK;
  return {
    exitCode,
    summary: {
      elapsedMs: now() - startedMs,
      outcome: stoppedBy ? 'stopped' : interrupted ? 'interrupted' : 'finished',
      stoppedMessage: stoppedBy ? stoppedBy.message : null,
      // Which step Ctrl-C stopped, or null.
      interruptedDuring: summary?.interrupted ? 'answers'
        : repeats.interrupted ? 'repeats'
          : lookupInterrupted ? 'files' : null,
      outDir: label,
      prompts: prompts.length,
      ok: final.ok,
      failed: final.failed,
      skipped,
      missing,
      repeat: repeats.summary,
      skipFiles: config.skipFiles,
      fineTune,
      trainingWarning,
    },
  };
}
