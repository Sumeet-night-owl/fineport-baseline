// SHA-256 of a file, streamed so large files don't have to fit in memory.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';

/** @returns {Promise<string>} 64 lowercase hex characters */
export async function sha256File(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
