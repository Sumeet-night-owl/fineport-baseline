// SHA-256 and line counts of a file, streamed so large files don't have to
// fit in memory. The checksums in manifest.json detect changes to the files
// after the run; they aren't proof against deliberate edits (FORMAT.md).
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';

const NEWLINE = 0x0a;

/** @returns {Promise<string>} 64 lowercase hex characters */
export async function sha256File(path) {
  return (await fileStats(path)).sha256;
}

/**
 * @returns {Promise<{ sha256: string, lines: number, nonBlankLines: number }>}
 *   `lines` counts every line, blank ones included; a last line without a
 *   final newline counts too. `nonBlankLines` skips lines of only whitespace.
 */
export async function fileStats(path) {
  const hash = createHash('sha256');
  let lines = 0;
  let nonBlank = 0;
  let open = false; // inside a line that has started
  let content = false; // that line has a non-whitespace byte
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
    for (const byte of chunk) {
      if (byte === NEWLINE) {
        lines++;
        if (content) nonBlank++;
        open = false;
        content = false;
      } else {
        open = true;
        if (byte !== 0x20 && byte !== 0x09 && byte !== 0x0d) content = true;
      }
    }
  }
  if (open) {
    lines++;
    if (content) nonBlank++;
  }
  return { sha256: hash.digest('hex'), lines, nonBlankLines: nonBlank };
}
