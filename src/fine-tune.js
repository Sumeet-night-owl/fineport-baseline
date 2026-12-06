// Find and save the fine-tuning job that created --model (FIN-16), then
// download its files (FIN-17, src/downloads.js).
//
// Runs after the answers and the repeat sample are saved, so a slow or failing
// lookup never costs an answer. Lookup problems (403, 401 from a restricted
// key, not found, a cap) are warnings plus a manifest entry; they never stop
// the run or change the exit code. Only Ctrl-C does (AbortedError).
//
// API shapes checked 2026-11-27 (FORMAT.md, "OpenAI API fields used"):
// GET /fine_tuning/jobs pages with `after` (last job id) and `has_more`;
// GET /fine_tuning/jobs/{id}/checkpoints; GET /files pages with `after`.
import { join } from 'node:path';
import { writeAtomic } from './atomic-write.js';
import { AbortedError, FatalApiError } from './errors.js';
import { printable } from './printable.js';
import { downloadFiles } from './downloads.js';

export const MAX_PAGES = 50;
export const JOB_FILE = 'fine-tune-job.json';
export const CHECKPOINTS_FILE = 'fine-tune-checkpoints.json';
export const FILES_LIST_FILE = 'files-list.json';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
// Lookups never stop the run: a 401 here is a restricted key, not a bad one.
const LOOKUP = { authFatal: false };

/**
 * Page through a list endpoint until `match` finds an item, the list ends, a
 * page doesn't move the cursor forward, or `maxPages` is reached. Also used by
 * `inventory` (src/inventory.js, FIN-28) to read every job.
 * @returns {Promise<{ found: object | null, items: object[], pages: number, error: object | null,
 *   capped: boolean, stuck: boolean, hasMore: boolean }>}
 */
export async function pageThrough(client, base, { match = () => false, maxPages, signal }) {
  const items = [];
  let after = null;
  let pages = 0;
  for (;;) {
    if (pages >= maxPages) return { found: null, items, pages, error: null, capped: true, stuck: false, hasMore: true };
    const sep = base.includes('?') ? '&' : '?';
    const r = await client.getJson(after === null ? base : `${base}${sep}after=${encodeURIComponent(after)}`, { ...LOOKUP, signal });
    pages++;
    if (!r.ok) return { found: null, items, pages, error: r.error, capped: false, stuck: false, hasMore: false };
    const data = Array.isArray(r.body?.data) ? r.body.data.filter(isObject) : [];
    items.push(...data);
    const found = data.find(match) ?? null;
    if (found) return { found, items, pages, error: null, capped: false, stuck: false, hasMore: Boolean(r.body.has_more) };
    if (r.body?.has_more !== true || data.length === 0) return { found: null, items, pages, error: null, capped: false, stuck: false, hasMore: false };
    const next = data.at(-1).id;
    // If OpenAI ignores `after`, the same page comes back forever: stop.
    if (typeof next !== 'string' || next === after) return { found: null, items, pages, error: null, capped: false, stuck: true, hasMore: true };
    after = next;
  }
}

/** @returns {Promise<{ job: object | null, pagesScanned: number, error: object | null, capped: boolean, stuck: boolean }>} */
export async function findJob(client, model, { maxPages = MAX_PAGES, signal } = {}) {
  const r = await pageThrough(client, '/fine_tuning/jobs?limit=100', { match: (j) => j.fine_tuned_model === model, maxPages, signal });
  return { job: r.found, pagesScanned: r.pages, error: r.error, capped: r.capped, stuck: r.stuck };
}

/** A warning sentence for a lookup error, with OpenAI's text made safe to print. */
function describe(what, error) {
  const said = error.message ? ` (OpenAI: ${printable(error.message, 200)})` : '';
  if (error.status === 401) {
    return `Your key can't read ${what} (a restricted key without fine-tuning read access, or a key from another project?)${said}. Answers are saved; job details weren't.`;
  }
  if (error.status === 403) return `OpenAI refused to list ${what} (403)${said}. Answers are saved; job details weren't.`;
  return `Couldn't read ${what} (${error.status ?? error.type ?? 'error'})${said}. Answers are saved; job details weren't.`;
}

/**
 * Look up the job, save its artifacts, and return the manifest's `fine_tune`
 * block. Throws AbortedError on Ctrl-C (the caller keeps the earlier result);
 * every other lookup problem is a warning and an entry in the block.
 * @returns {Promise<object>} { job_found, job_id, pages_scanned, error, files: [] }
 *   (files are filled by recordFineTune)
 */
export async function lookupFineTune(options) {
  return (await findAndSave(options)).block;
}

/** lookupFineTune, plus the job object when found. */
async function findAndSave(options) {
  try {
    return await lookup(options);
  } catch (e) {
    // Even an error that would stop a run (billing, for example) only fails
    // the lookup here: the answers are already saved.
    if (!(e instanceof FatalApiError)) throw e;
    options.warn(`${e.message} Answers are saved; job details weren't.`);
    return { job: null, block: { job_found: false, job_id: null, pages_scanned: 0, error: e.error, files: [] } };
  }
}

/**
 * The whole fine-tuning step: look up the job, then download its files
 * (FIN-17), and return the new fine_tune block. `previous` is the earlier
 * manifest's block. Results only get better across runs (BASE-0008,
 * BASE-0009): a lookup that fails or finds nothing after an earlier run found
 * the job keeps the earlier block, and downloads merge with the earlier files.
 * `onChange(block)` is awaited once the job is found and after each file, so
 * the caller can write the manifest as it goes.
 * @throws {AbortedError} on Ctrl-C; the last block passed to onChange (or
 *   `previous`) is what the folder should keep.
 */
export async function recordFineTune({ client, outDir, model, signal, warn, previous = null, onChange = async () => {}, maxPages = MAX_PAGES }) {
  const { job, block } = await findAndSave({ client, outDir, model, signal, warn, maxPages });
  if (!job) {
    if (previous?.job_found) {
      warn('This run could not find the fine-tuning job; the manifest keeps the one an earlier run found.');
      return previous;
    }
    return block;
  }
  let current = { ...block, files: Array.isArray(previous?.files) ? previous.files : [] };
  await onChange(current);
  const files = await downloadFiles({
    client, outDir, job, previous: current.files, signal, warn,
    onChange: async (list) => { current = { ...current, files: list }; await onChange(current); },
  });
  return { ...current, files };
}

async function lookup({ client, outDir, model, signal, warn, maxPages = MAX_PAGES }) {
  const block = (job, pages, error) => ({ job_found: job !== null, job_id: job?.id ?? null, pages_scanned: pages, error, files: [] });
  const check = () => { if (signal?.aborted) throw new AbortedError(); };

  const { job, pagesScanned, error, capped, stuck } = await findJob(client, model, { maxPages, signal });
  check();
  if (error) {
    warn(describe('fine-tuning jobs', error));
    return { job: null, block: block(null, pagesScanned, error) };
  }

  if (job) {
    await writeAtomic(join(outDir, JOB_FILE), json(job));
    const cp = await client.getJson(`/fine_tuning/jobs/${encodeURIComponent(job.id)}/checkpoints?limit=100`, { ...LOOKUP, signal });
    check();
    if (cp.ok) await writeAtomic(join(outDir, CHECKPOINTS_FILE), json(cp.body));
    else warn(`Saved the fine-tuning job ${printable(job.id, 80)}, but not its checkpoints (${cp.error.status ?? cp.error.type}).`);
    return { job, block: block(job, pagesScanned, null) };
  }

  if (capped) warn(`Stopped looking for the fine-tuning job after ${maxPages} pages of jobs.`);
  if (stuck) warn("OpenAI kept returning the same page of fine-tuning jobs, so the search stopped early.");

  // Not found: list the fine-tune files instead, so the customer can find theirs.
  const files = await pageThrough(client, '/files?purpose=fine-tune', { maxPages, signal });
  check();
  const where = 'It may belong to another project or organization: set OPENAI_PROJECT_ID (and OPENAI_ORG_ID) to the ones that trained it, then run again.';
  if (files.error) {
    warn(`Couldn't find the job that created this model. ${where} Listing your fine-tune files failed too (${files.error.status ?? files.error.type}).`);
  } else {
    // Several pages are merged into one list object (FORMAT.md).
    await writeAtomic(join(outDir, FILES_LIST_FILE), json({ object: 'list', data: files.items, has_more: files.hasMore }));
    warn(`Couldn't find the job that created this model. ${where} Your fine-tune files are listed in ${FILES_LIST_FILE}.`);
    if (files.capped || files.stuck) warn(`The file list in ${FILES_LIST_FILE} may be incomplete.`);
  }
  return { job: null, block: block(null, pagesScanned, null) };
}
