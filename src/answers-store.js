// answers.jsonl (and repeats.jsonl, FIN-26): append each record as it
// arrives, resume from what's there, and compact at the end (FORMAT.md,
// "Output folder", "answers.jsonl" and "repeats.jsonl").
// Paid answers are never lost (BASE-0006):
// - a half-written last line is cut off before anything is appended, so the
//   next record can't be glued onto it;
// - answers for prompts that are no longer in the prompts file move to
//   answers.removed.jsonl instead of being deleted, and come back (without
//   being re-sent) when the prompt does.
import { open, mkdir, readFile, stat, truncate, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ResumeError } from './resume.js';
import { writeAtomic } from './atomic-write.js';
import { printable } from './printable.js';

export const ANSWERS = 'answers.jsonl';
export const REMOVED = 'answers.removed.jsonl';
export const REPEATS = 'repeats.jsonl';
const GITIGNORE = "# fineport-baseline output: contains your production prompts and answers. Don't commit it.\n*\n";
const POSIX = process.platform !== 'win32';
const NEWLINE = 0x0a;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isRecord = (v) => isObject(v) && typeof v.id === 'string' && typeof v.status === 'string' && typeof v.request_sha256 === 'string';

async function readIfExists(path) {
  try {
    return await readFile(path);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

/**
 * Records from a JSONL buffer, latest per id. Unreadable lines are skipped and
 * reported by line number only, never by content.
 */
function parseRecords(buffer, name, warn) {
  const latest = new Map();
  const bad = [];
  buffer.toString('utf8').split('\n').forEach((text, i) => {
    if (text.trim() === '') return;
    let value;
    try { value = JSON.parse(text); } catch { value = undefined; }
    if (isRecord(value)) latest.set(value.id, value);
    else bad.push(i + 1);
  });
  if (bad.length > 0) {
    warn(`${name}: ${bad.length} line${bad.length === 1 ? '' : 's'} couldn't be read (line ${bad.slice(0, 5).join(', ')}${bad.length > 5 ? ', ...' : ''}) and ${bad.length === 1 ? 'was' : 'were'} ignored; those prompts will be sent again.`);
  }
  return latest;
}

/**
 * If the file doesn't end with a newline, the last line was cut off by a
 * crash or a forced exit mid-write. A complete record only missing its
 * newline is kept; anything else is cut off. Returns the fixed buffer.
 */
async function repairTail(path, buffer, warn, name) {
  if (buffer.length === 0 || buffer[buffer.length - 1] === NEWLINE) return buffer;
  const start = buffer.lastIndexOf(NEWLINE) + 1;
  const line = buffer.subarray(0, start).filter((b) => b === NEWLINE).length + 1;
  let value;
  try { value = JSON.parse(buffer.subarray(start).toString('utf8')); } catch { value = undefined; }
  if (isRecord(value)) {
    await writeFile(path, '\n', { flag: 'a' });
    return Buffer.concat([buffer, Buffer.from('\n')]);
  }
  await truncate(path, start);
  warn(`${name} line ${line} was cut off by an interrupted write; it was removed and that prompt will be sent again.`);
  return buffer.subarray(0, start);
}

/** Best effort: make a rename durable by syncing the folder (POSIX only). */
async function syncDir(dir) {
  if (!POSIX) return;
  try {
    const fh = await open(dir, 'r');
    try { await fh.sync(); } finally { await fh.close(); }
  } catch { /* not supported everywhere; the data itself is already synced */ }
}

/**
 * Create the output folder (0700) and its .gitignore, or check an existing one.
 * Also used by `inventory` (FIN-28), with its own .gitignore text and wording.
 * @param {string} outDir
 * @param {object} options
 * @param {string} options.label how to name the folder in messages
 * @param {(message: string) => void} options.warn
 * @param {string} [options.gitignore] contents for a new .gitignore
 * @param {string} [options.holds] what the folder holds, for the permissions warning
 */
export async function prepareFolder(outDir, { label, warn, gitignore = GITIGNORE, holds = 'production prompts and answers' }) {
  const existing = await stat(outDir).catch((e) => { if (e.code === 'ENOENT') return null; throw e; });
  if (existing === null) {
    await mkdir(outDir, { recursive: true, mode: 0o700 });
  } else if (POSIX && (existing.mode & 0o077) !== 0) {
    // Never loosen or change permissions on a folder the user already has.
    warn(`${label} can be read by other users on this computer (mode ${(existing.mode & 0o777).toString(8)}). It holds ${holds}; consider chmod 700.`);
  }
  try {
    await writeFile(join(outDir, '.gitignore'), gitignore, { flag: 'wx', mode: 0o600 });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
}

/**
 * @param {string} outDir
 * @param {object} options
 * @param {Array<{ id: string, line: number, requestSha256: string }>} options.prompts all prompts in the file
 * @param {string} options.model --model; saved answers from another model stop the run (ResumeError)
 * @param {string} [options.label] how to name the folder in messages (the --out value)
 * @param {(message: string) => void} [options.warn]
 */
export async function openStore(outDir, { prompts, model, label = outDir, warn = () => {}, file = ANSWERS, removedFile = REMOVED }) {
  const answersPath = join(outDir, file);
  // removedFile null (repeats.jsonl): records not in `prompts` stay in the
  // file at compaction instead of moving to a side file.
  const removedPath = removedFile === null ? null : join(outDir, removedFile);

  // Read everything first, and check the model, before changing anything.
  let answersBuffer = await readIfExists(answersPath);
  const removedBuffer = removedPath === null ? null : await readIfExists(removedPath);
  const latest = answersBuffer === null ? new Map() : parseRecords(answersBuffer, file, () => {});
  const removed = removedBuffer === null ? new Map() : parseRecords(removedBuffer, removedFile, warn);
  for (const record of [...latest.values(), ...removed.values()]) {
    const used = record.request?.model;
    if (typeof used === 'string' && used !== model) {
      throw new ResumeError(`Can't resume in ${label}: it has answers from --model ${printable(used, 200)}, this run uses ${printable(model, 200)}. Re-run with the same --model, or use a new --out folder.`);
    }
  }

  await prepareFolder(outDir, { label, warn });
  if (answersBuffer !== null) {
    answersBuffer = await repairTail(answersPath, answersBuffer, warn, file);
    latest.clear();
    for (const [id, record] of parseRecords(answersBuffer, file, warn)) latest.set(id, record);
  }

  const known = (id) => latest.get(id) ?? removed.get(id);
  const fh = await open(answersPath, 'a', 0o600);
  let chain = Promise.resolve();
  let closed = false;

  return {
    /** The latest record for an id (from either file), or undefined. */
    get: (id) => known(id),

    /** Skip a prompt only if its latest record is ok and was made from the same request. */
    shouldSkip(prompt) {
      const record = known(prompt.id);
      return record?.status === 'ok' && record.request_sha256 === prompt.requestSha256;
    },

    /** ok and failed among the latest records for the prompts in this file (manifest counts at the start of a run). */
    counts() {
      let ok = 0;
      let failed = 0;
      for (const p of prompts) {
        const status = known(p.id)?.status;
        if (status === 'ok') ok++;
        else if (status !== undefined) failed++;
      }
      return { ok, failed };
    },

    /** Append one record as one line. Writes are serialized, so lines never interleave. */
    append(record) {
      if (closed) return Promise.reject(new Error(`${file} is already closed.`));
      const write = chain.then(async () => {
        await fh.appendFile(`${JSON.stringify(record)}\n`);
        latest.set(record.id, record);
      });
      chain = write.catch(() => {});
      return write;
    },

    /**
     * Rewrite the file with the latest record per prompt, in prompt-file
     * order, and move answers for prompts no longer in the file to the side
     * file (or, without one, keep them after the others). Safe to call more
     * than once. `prompts` is read here, so it may be filled after opening.
     * @returns {Promise<{ ok: number, failed: number, moved: number, restored: number }>}
     */
    async compact() {
      await chain;
      if (!closed) {
        closed = true;
        await fh.close();
      }
      const ids = new Set(prompts.map((p) => p.id));
      const kept = [];
      let restored = 0;
      for (const p of [...prompts].sort((a, b) => a.line - b.line)) {
        let record = latest.get(p.id);
        if (!record && removed.has(p.id)) {
          record = removed.get(p.id);
          restored++;
        }
        if (!record) continue;
        // `line` is where the prompt is in the current file.
        kept.push(record.line === p.line ? record : { ...record, line: p.line });
      }
      // The write order matters (BASE-0006): at every moment, each record
      // must be in at least one of the two files, so a crash between writes
      // can only duplicate a record (answers.jsonl wins), never lose one.
      // 1. The side file gains the moved records and keeps the ones being
      //    restored, which still exist nowhere else.
      // 2. answers.jsonl is rewritten.
      // 3. Only then do restored records leave the side file.
      const toLines = (records) => records.map((r) => `${JSON.stringify(r)}\n`).join('');
      if (removedPath === null) {
        for (const [id, record] of latest) if (!ids.has(id)) kept.push(record);
        await writeAtomic(answersPath, toLines(kept));
        await syncDir(outDir);
        latest.clear();
        for (const r of kept) latest.set(r.id, r);
        const ok = kept.filter((r) => r.status === 'ok').length;
        return { ok, failed: kept.length - ok, moved: 0, restored: 0 };
      }
      const widened = new Map(removed);
      let moved = 0;
      for (const [id, record] of latest) {
        if (ids.has(id)) continue;
        widened.set(id, record);
        moved++;
      }
      const gone = new Map([...widened].filter(([id]) => !ids.has(id)));

      if (moved > 0) await writeAtomic(removedPath, toLines([...widened.values()]));
      await writeAtomic(answersPath, toLines(kept));
      if (gone.size !== widened.size) {
        if (gone.size > 0) await writeAtomic(removedPath, toLines([...gone.values()]));
        else await unlink(removedPath).catch((e) => { if (e.code !== 'ENOENT') throw e; });
      }
      await syncDir(outDir);

      // Later compactions see the files as they now are.
      latest.clear();
      for (const r of kept) latest.set(r.id, r);
      removed.clear();
      for (const [id, r] of gone) removed.set(id, r);

      const ok = kept.filter((r) => r.status === 'ok').length;
      return { ok, failed: kept.length - ok, moved, restored };
    },
  };
}
