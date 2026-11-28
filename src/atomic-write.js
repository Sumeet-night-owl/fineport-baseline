// Write a whole file so a crash never leaves it half-written: write
// <name>.tmp (mode 0600), flush it to disk, then rename it over the original.
// Used for answers.jsonl, answers.removed.jsonl and manifest.json; downloads
// (src/downloads.js) reuse renameWithRetry for their .part files.
import { open, rename } from 'node:fs/promises';

const POSIX = process.platform !== 'win32';
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** fs.rename, retried briefly on Windows, where antivirus or indexers can hold a file open. */
export async function renameWithRetry(from, to) {
  for (let i = 0; ; i++) {
    try {
      return await rename(from, to);
    } catch (e) {
      if (POSIX || i >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
      await delay(100 * (i + 1));
    }
  }
}

/** @param {string} path @param {string} text */
export async function writeAtomic(path, text) {
  const tmp = `${path}.tmp`;
  const fh = await open(tmp, 'w', 0o600);
  try {
    await fh.writeFile(text);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await renameWithRetry(tmp, path);
}
