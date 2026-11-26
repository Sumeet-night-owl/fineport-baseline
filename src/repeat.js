// The repeat sample (FIN-26, BASE-0007): after the main run, re-send a sample
// of ok prompts with exactly the saved request, so the scorer can measure how
// often the old model disagrees with itself (its noise floor).
//
// The sample is stable across runs:
// - each prompt is ranked on its own, by SHA-256(seed + id), so adding or
//   removing other prompts doesn't reshuffle it;
// - prompts that already have a repeat come first, so repeats already paid
//   for stay in the sample even when more prompts become ok later.
// A repeat only counts when its request_sha256 matches the original record's.
import { createHash, randomInt } from 'node:crypto';
import { openStore, REPEATS } from './answers-store.js';
import { buildRecord } from './record.js';
import { runAll } from './runner.js';
import { FatalApiError } from './errors.js';

const REPEAT_INDEX = 1;
export const repeatId = (id) => `${id}#r${REPEAT_INDEX}`;

/** A new seed for the sample: an integer in [0, 2^32). */
export const newSeed = () => randomInt(0, 2 ** 32);

const rank = (seed, id) => createHash('sha256').update(`${seed}:${id}`).digest('hex');

/**
 * Pick up to `n` ok records. Pure.
 * @param {object[]} okRecords the ok answer records
 * @param {number} n
 * @param {number} seed
 * @param {Set<string>} alreadyRepeated ids of records that already have a matching repeat
 * @returns {object[]} the sample, in rank order
 */
export function pickSample(okRecords, n, seed, alreadyRepeated) {
  const ranked = okRecords.map((r) => [rank(seed, r.id), r]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([, r]) => r);
  const first = ranked.filter((r) => alreadyRepeated.has(r.id));
  const rest = ranked.filter((r) => !alreadyRepeated.has(r.id));
  return [...first, ...rest].slice(0, n);
}

/**
 * Run the repeat sample. Writes repeats.jsonl only when there is something to
 * repeat. Failed repeats don't fail the run; a fatal error stops the sample.
 * @param {object} p
 * @param {object[]} p.answers the compacted answer records, in prompt order
 * @param {number} p.n --repeat
 * @param {number | null} p.previousSeed the seed from the existing manifest, if any
 * @returns {Promise<{ summary: object | null, failure: Error | null, interrupted: boolean }>}
 *   summary is the manifest's `repeat` block, or null when nothing was repeated
 */
export async function runRepeats({ client, outDir, answers, n, previousSeed, concurrency, signal, model, label, warn, onProgress }) {
  const ok = answers.filter((r) => r.status === 'ok');
  if (n === 0 || ok.length === 0 || signal?.aborted) return { summary: null, failure: null, interrupted: Boolean(signal?.aborted) };

  const seed = Number.isSafeInteger(previousSeed) ? previousSeed : newSeed();
  const prompts = []; // filled once the sample is known; compact() reads it then
  const store = await openStore(outDir, { prompts, model, label, warn, file: REPEATS, removedFile: null });
  const matches = (original) => store.get(repeatId(original.id))?.request_sha256 === original.request_sha256;
  const sample = pickSample(ok, n, seed, new Set(ok.filter(matches).map((r) => r.id)));
  for (const r of sample) prompts.push({ id: repeatId(r.id), line: r.line, requestSha256: r.request_sha256 });

  const todo = sample.filter((r) => !store.shouldSkip({ id: repeatId(r.id), requestSha256: r.request_sha256 }));
  let failure = null;
  let interrupted = false;
  try {
    const result = await runAll(todo, {
      concurrency,
      signal,
      worker: async (original, ctx) => {
        const startedAt = new Date();
        // Exactly the saved request: never rebuilt from the prompts file.
        const res = await client.chat(original.request, { signal: ctx.signal });
        const prompt = { id: repeatId(original.id), line: original.line, requestSha256: original.request_sha256, reference: original.reference, metadata: original.metadata };
        const record = buildRecord(prompt, original.request, res, { startedAt, finishedAt: new Date() });
        // Same shape as an answer record, plus the two repeat fields after id.
        return { format: record.format, id: record.id, repeat_of_id: original.id, repeat_index: REPEAT_INDEX, ...record };
      },
      onResult: async (record) => {
        await store.append(record);
        onProgress?.(record);
      },
    });
    interrupted = result.interrupted;
  } catch (e) {
    failure = e;
  }
  await store.compact();

  let sent = 0;
  let okRepeats = 0;
  let identical = 0;
  for (const original of sample) {
    const repeat = store.get(repeatId(original.id));
    if (!repeat || repeat.request_sha256 !== original.request_sha256) continue;
    sent++;
    if (repeat.status !== 'ok') continue;
    okRepeats++;
    if (repeat.output_text === original.output_text) identical++;
  }
  const stoppedReason = failure instanceof FatalApiError ? (failure.error?.code ?? failure.error?.type ?? 'fatal_error') : failure ? 'internal_error' : null;
  return {
    summary: { requested: sample.length, sent, ok: okRepeats, identical_output: identical, seed, stopped_reason: stoppedReason },
    failure,
    interrupted,
  };
}
