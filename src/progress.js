// Progress on stderr while prompts run (FIN-12). Counts only: never ids,
// prompt text, request bodies, headers or the key.
//
// In a terminal, one line is rewritten in place at most once per interval.
// Otherwise (CI, piped to a file), a plain line is printed every `every`
// items and at the end.

const CLEAR_LINE = `\r${String.fromCharCode(27)}[2K`;

/**
 * @param {object} options
 * @param {number} options.total
 * @param {{ write(text: string): unknown, isTTY?: boolean }} [options.stream]
 * @param {() => number} [options.now] injected in tests
 * @param {number} [options.intervalMs] terminal refresh limit
 * @param {number} [options.every] lines when not a terminal
 */
export function createProgress({ total, stream = process.stderr, now = Date.now, intervalMs = 1000, every = 25 }) {
  const tty = Boolean(stream.isTTY);
  const width = String(total).length;
  let stats = { done: 0, ok: 0, failed: 0, retrying: 0 };
  let lastDrawn = -Infinity;
  let lastLoggedDone = 0;
  let finished = false;

  const line = ({ done, ok, failed, retrying }) => `[ ${String(done).padStart(width)}/${total} ] ok ${ok} \u00b7 failed ${failed} \u00b7 retrying ${retrying}`;

  return {
    /** @param {{ done: number, ok: number, failed: number, retrying: number }} next */
    update(next) {
      if (finished) return;
      stats = { ...next };
      if (tty) {
        if (now() - lastDrawn < intervalMs) return;
        lastDrawn = now();
        stream.write(`${CLEAR_LINE}${line(stats)}`);
      } else if (stats.done - lastLoggedDone >= every) {
        lastLoggedDone = stats.done - (stats.done % every);
        stream.write(`${line(stats)}\n`);
      }
    },
    /** Print the final counts and end the line. */
    done() {
      if (finished) return;
      finished = true;
      if (tty) stream.write(`${CLEAR_LINE}${line(stats)}\n`);
      else if (stats.done !== lastLoggedDone || stats.done === 0) stream.write(`${line(stats)}\n`);
    },
  };
}
