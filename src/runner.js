// Run items through a worker with a fixed number running at once. Generic: it
// knows nothing about OpenAI, only items, a worker and callbacks (FIN-12).
//
// Stopping (Ctrl-C via `signal`, or an error from a worker or onResult):
// - no new items are started;
// - work already sent finishes and its result still reaches onResult;
// - work waiting to retry gives up (the worker throws AbortedError when the
//   signal it was given aborts); it is "abandoned", writes no record, and a
//   later run sends it again.
import { AbortedError } from './errors.js';

/**
 * @template T, R
 * @param {T[]} items
 * @param {object} options
 * @param {(item: T, ctx: { signal: AbortSignal }) => Promise<R>} options.worker
 * @param {number} options.concurrency
 * @param {(result: R, item: T) => void | Promise<void>} options.onResult
 *   awaited before that worker takes its next item, so a result is saved first
 * @param {AbortSignal} [options.signal] aborts on Ctrl-C
 * @returns {Promise<{ completed: number, abandoned: number, notStarted: number, interrupted: boolean }>}
 * @throws the first error from a worker (other than AbortedError) or from
 *   onResult, after the work in flight has settled
 */
export async function runAll(items, { worker, concurrency, onResult, signal }) {
  const queue = [...items];
  const stop = new AbortController();
  const onAbort = () => stop.abort();
  if (signal?.aborted) stop.abort();
  else signal?.addEventListener('abort', onAbort, { once: true });

  let failure = null;
  let completed = 0;
  let abandoned = 0;

  async function loop() {
    while (!stop.signal.aborted && queue.length > 0) {
      const item = queue.shift();
      let result;
      try {
        result = await worker(item, { signal: stop.signal });
      } catch (e) {
        if (e instanceof AbortedError && stop.signal.aborted) {
          abandoned++;
        } else {
          failure ??= { error: e };
          stop.abort();
        }
        continue;
      }
      try {
        await onResult(result, item);
        completed++;
      } catch (e) {
        failure ??= { error: e };
        stop.abort();
      }
    }
  }

  try {
    await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, queue.length)) }, loop));
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
  if (failure) throw failure.error;
  return { completed, abandoned, notStarted: queue.length, interrupted: Boolean(signal?.aborted) };
}
