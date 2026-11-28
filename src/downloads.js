// Download the job's training, validation and result files (FIN-17).
//
// Runs after the job is found (src/fine-tune.js). Every problem is an entry in
// fine_tune.files plus a warning; nothing here stops the run or changes the
// exit code. Only Ctrl-C does (AbortedError), and then no entry is written for
// the file in progress. Rules: BASE-0009.
//
// Each file: GET /files/{id} (metadata: filename, bytes), then
// GET /files/{id}/content streamed to training-files/<name>.part, hashed and
// counted on the way, checked against the metadata size, flushed, and renamed.
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, open, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { renameWithRetry } from './atomic-write.js';
import { sha256File } from './checksum.js';
import { AbortedError, FatalApiError, StreamError } from './errors.js';
import { RETRY_STATUSES } from './openai-client.js';
import { printable } from './printable.js';

export const FILES_DIR = 'training-files';
const MAX_NAME = 100;
const MAX_REASON = 300;
const SAVED_AS = /^training-files\/[A-Za-z0-9_-][A-Za-z0-9._-]*$/;
// Downloads never stop the run: a 401 here is a restricted key (BASE-0008).
const LOOKUP = { authFatal: false };
const RETRY = new Set(RETRY_STATUSES);

/** Keep [A-Za-z0-9._-], replace everything else with "_", cut to 100 characters (FORMAT.md). */
export function safeName(name) {
  return String(name).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, MAX_NAME);
}

/** The files a job names, in order: training, validation, then results. Not-a-string ids are skipped. */
export function jobFiles(job) {
  const files = [];
  const seen = new Set();
  const add = (id, kind) => {
    if (typeof id !== 'string' || id === '' || seen.has(id)) return;
    seen.add(id);
    files.push({ id, kind });
  };
  add(job?.training_file, 'training');
  add(job?.validation_file, 'validation');
  if (Array.isArray(job?.result_files)) for (const id of job.result_files) add(id, 'result');
  return files;
}

const fineportError = (type, message) => ({ source: 'fineport', type, status: null, code: null, message });
const entry = (id, kind, fields) => ({ id, kind, status: 'failed', saved_as: null, bytes: null, sha256: null, reason: null, error: null, ...fields });

/** A refused or failed entry for an API error (the client has already redacted its message). */
function notSaved(id, kind, error) {
  const said = String(error.message ?? '').slice(0, MAX_REASON);
  if (error.status === 404) return entry(id, kind, { status: 'refused', reason: 'file no longer exists at OpenAI', error });
  const refused = Number.isInteger(error.status) && error.status >= 400 && error.status < 500 && !RETRY.has(error.status);
  const prefix = error.status ?? error.type ?? 'error';
  return entry(id, kind, { status: refused ? 'refused' : 'failed', reason: `${prefix} ${said}`.trim(), error });
}

/** A GET that never throws for an API problem: even a billing error only fails this file. */
async function get(fn, id, kind) {
  try {
    const r = await fn();
    return r.ok ? { r } : { failed: notSaved(id, kind, r.error) };
  } catch (e) {
    if (!(e instanceof FatalApiError) || !e.error) throw e;
    return { failed: notSaved(id, kind, e.error) };
  }
}

/** Whether an earlier saved entry's file is still on disk, unchanged. */
async function stillSaved(outDir, before) {
  if (before?.status !== 'saved' || typeof before.saved_as !== 'string' || !SAVED_AS.test(before.saved_as)) return false;
  const path = join(outDir, before.saved_as);
  try {
    const s = await stat(path);
    if (!s.isFile() || s.size !== before.bytes) return false;
  } catch {
    return false;
  }
  return typeof before.sha256 === 'string' ? (await sha256File(path)) === before.sha256 : true;
}

/** Download one file. Throws AbortedError on Ctrl-C (the .part file is deleted first). */
async function downloadOne({ client, outDir, id, kind, signal }) {
  const path = `/files/${encodeURIComponent(id)}`;
  const meta = await get(() => client.getJson(path, { ...LOOKUP, signal }), id, kind);
  if (meta.failed) return meta.failed;
  const expected = Number.isSafeInteger(meta.r.body.bytes) && meta.r.body.bytes >= 0 ? meta.r.body.bytes : null;
  const filename = safeName(typeof meta.r.body.filename === 'string' && meta.r.body.filename !== '' ? meta.r.body.filename : 'file') || 'file';
  const savedAs = `${FILES_DIR}/${kind}-${safeName(id)}-${filename}`;

  const content = await get(() => client.getStream(`${path}/content`, { ...LOOKUP, signal }), id, kind);
  if (content.failed) return content.failed;

  const final = join(outDir, savedAs);
  const part = `${final}.part`;
  const hash = createHash('sha256');
  let written = 0;
  let writeError = null;
  try {
    // Created only when a download starts (FIN-17). Owner-only: it holds training data.
    await mkdir(join(outDir, FILES_DIR), { recursive: true, mode: 0o700 });
    const out = createWriteStream(part, { mode: 0o600 });
    out.on('error', (e) => { writeError ??= e; });
    const count = new Transform({
      transform(chunk, _encoding, done) {
        hash.update(chunk);
        written += chunk.length;
        done(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(content.r.stream), count, out, { signal });
    if (expected !== null && written !== expected) {
      await rm(part, { force: true });
      return entry(id, kind, {
        reason: 'incomplete download',
        error: fineportError('incomplete_download', `Received ${written} of ${expected} bytes.`),
      });
    }
    // Flush to disk before the rename, so a crash never leaves a short final file.
    const fh = await open(part, 'r+');
    try { await fh.sync(); } finally { await fh.close(); }
    await renameWithRetry(part, final);
  } catch (e) {
    content.r.stream.cancel().catch(() => {});
    await rm(part, { force: true }).catch(() => {});
    if (signal?.aborted) throw new AbortedError();
    if (e instanceof StreamError) return entry(id, kind, { reason: e.error.message, error: e.error });
    const fsError = writeError ?? (typeof e?.code === 'string' && typeof e?.syscall === 'string' ? e : null);
    if (fsError) {
      // A full disk, or a folder we can't write to: this file failed, the run goes on.
      const code = typeof fsError.code === 'string' ? fsError.code : 'error';
      const message = `Couldn't write ${savedAs} (${printable(code, 40)}).`;
      return entry(id, kind, { reason: message, error: fineportError('write_error', message) });
    }
    throw e;
  }
  return entry(id, kind, { status: 'saved', saved_as: savedAs, bytes: written, sha256: hash.digest('hex') });
}

/**
 * Download the job's files and return the merged fine_tune.files list.
 * `previous` is the earlier manifest's list: a file it records as saved whose
 * file is still on disk, unchanged, is kept and not requested again, so a
 * saved file is never replaced by a later refusal or failure. Entries for
 * files this job doesn't name are kept too.
 * `onChange(files)` is awaited after each file, so the caller can write the
 * manifest; a Ctrl-C then loses only the file in progress.
 * @throws {AbortedError} on Ctrl-C
 */
export async function downloadFiles({ client, outDir, job, previous = [], signal, warn, onChange = async () => {} }) {
  const byId = new Map();
  for (const e of Array.isArray(previous) ? previous : []) {
    if (e && typeof e === 'object' && typeof e.id === 'string') byId.set(e.id, e);
  }
  const wanted = jobFiles(job);
  const list = () => {
    const ids = new Set(wanted.map((f) => f.id));
    return [...wanted.filter((f) => byId.has(f.id)).map((f) => byId.get(f.id)), ...[...byId.values()].filter((e) => !ids.has(e.id))];
  };

  for (const { id, kind } of wanted) {
    if (signal?.aborted) throw new AbortedError();
    const before = byId.get(id);
    if (await stillSaved(outDir, before)) continue;
    if (before?.status === 'saved') warn(`${printable(before.saved_as, 120)} is missing or has changed since an earlier run; downloading it again.`);
    const result = await downloadOne({ client, outDir, id, kind, signal });
    if (result.status !== 'saved') {
      const what = result.status === 'refused' ? 'OpenAI refused' : "Couldn't download";
      warn(`${what} the ${kind} file ${printable(id, 80)}: ${printable(result.reason, 200)}.`);
    }
    byId.set(id, result);
    await onChange(list());
  }
  return list();
}

/**
 * The end-of-run warning when the folder has no saved training file, as a box
 * drawn in plain ASCII so every terminal shows it. null when it's saved.
 * @param {object[]} files fine_tune.files
 * @returns {string | null}
 */
export function trainingFileWarning(files) {
  const training = files.filter((f) => f?.kind === 'training');
  if (training.some((f) => f.status === 'saved')) return null;
  const first = training.some((f) => f.status === 'refused')
    ? "OpenAI wouldn't give back your training file."
    : training.some((f) => f.status === 'failed')
      ? "Your training file didn't download (run the same command again to retry)."
      : "Your training file couldn't be fetched from OpenAI.";
  return box(`${first} Find your own copy of the training JSONL now and keep it with this folder. You'll need it to train a replacement before Jan 14, 2027.`);
}

function box(text, width = 64) {
  const lines = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line && line.length + 1 + word.length > width) { lines.push(line); line = word; } else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  const rule = `+${'-'.repeat(width + 2)}+`;
  return [rule, ...lines.map((l) => `| ${l.padEnd(width)} |`), rule].join('\n');
}
