// `fineport-baseline inventory` (FIN-28, BASE-0011): list every fine-tuned
// model the key can see, its base model, when it shuts down, and whether its
// training and validation files still exist at OpenAI.
//
// Read-only and free: only GET requests, no chat requests, no file downloads.
// Three parts, kept apart so most tests need no mock:
// - collectInventory: the requests (GET /fine_tuning/jobs, GET /models, GET /files/{id});
// - buildInventory:   pure, raw API data -> the inventory.json object (FORMAT.md, "inventory.json");
// - runInventory:     the command: collect, write inventory.json, print (src/inventory-render.js).
import { join } from 'node:path';
import { VERSION } from './version.js';
import { FatalApiError } from './errors.js';
import { printable } from './printable.js';
import { pageThrough, MAX_PAGES } from './fine-tune.js';
import { prepareFolder } from './answers-store.js';
import { writeAtomic } from './atomic-write.js';
import { shutdownFor, SHUTDOWNS_CHECKED, SHUTDOWNS_SOURCE } from './shutdowns.js';
import { renderInventory, renderNothingVisible } from './inventory-render.js';
import { EXIT } from './exit-codes.js';

export const INVENTORY_FILE = 'inventory.json';
export const INVENTORY_FORMAT = 'fineport.inventory.v1';
const GITIGNORE = "# fineport-baseline inventory: lists your fine-tuned models and files. Don't commit it.\n*\n";
const FILE_CONCURRENCY = 4;
const CHECKPOINT = /:ckpt-step-\d+$/;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonEmpty = (v) => typeof v === 'string' && v !== '';
// Inventory requests never stop anything: a 401 is a restricted key (FIN-25).
const READ = { authFatal: false };

/** Permission each endpoint needs on a restricted key (OpenAI's RBAC guide, checked 2026-12-06; FIN-25). */
export const SCOPES = Object.freeze({
  jobs: 'api.fine_tuning.jobs.read',
  models: 'api.model.read',
  files: 'api.files.read',
});
const WHAT = { jobs: 'list fine-tuning jobs', models: 'list models', files: 'read file details' };

/**
 * The <base> part of an ft: model id ("ft:<base>:<org>:<suffix>:<id>"), or
 * null. The one place an id is parsed; never throws.
 */
export function baseFromModelId(id) {
  if (typeof id !== 'string' || !id.startsWith('ft:')) return null;
  const base = id.split(':')[1];
  return nonEmpty(base) ? base : null;
}

/** Epochs, batch size and LR multiplier only, from either job shape; nothing else is kept. */
function hyperparameters(job) {
  const method = isObject(job.method) && typeof job.method.type === 'string' ? job.method[job.method.type] : null;
  const hp = isObject(job.hyperparameters) ? job.hyperparameters : isObject(method?.hyperparameters) ? method.hyperparameters : null;
  if (!hp) return null;
  const keep = (v) => (typeof v === 'number' || typeof v === 'string' ? v : null);
  return { n_epochs: keep(hp.n_epochs), batch_size: keep(hp.batch_size), learning_rate_multiplier: keep(hp.learning_rate_multiplier) };
}

/** A file reference on a job -> { id, status, filename, bytes, reason }, or null when the job names none. */
function fileEntry(id, files) {
  if (!nonEmpty(id)) return null;
  const f = files[id];
  if (!f) return { id, status: 'unknown', filename: null, bytes: null, reason: 'not checked' };
  return { id, status: f.status, filename: f.filename ?? null, bytes: f.bytes ?? null, reason: f.reason ?? null };
}

/**
 * Pure: raw API data -> the inventory object (FORMAT.md, "inventory.json").
 * @param {object} input
 * @param {object[] | null} input.jobs every job read (null if the list failed)
 * @param {object[] | null} input.models every model from GET /models (null if it failed)
 * @param {Record<string, { status: 'exists' | 'gone' | 'unknown', filename?: string | null, bytes?: number | null, reason?: string | null }>} input.files by file id
 * @param {string} input.today YYYY-MM-DD (UTC)
 * @param {string} [input.createdAt] ISO timestamp
 * @param {string} [input.baseUrlHost]
 * @param {boolean} [input.jobsComplete] false when the job list was cut short
 * @param {object[]} [input.errors] { endpoint, ...error object }
 */
export function buildInventory({ jobs, models, files = {}, today, createdAt = new Date().toISOString(), baseUrlHost = 'api.openai.com', jobsComplete = true, errors = [] }) {
  const jobList = Array.isArray(jobs) ? jobs.filter(isObject) : [];
  const succeeded = [];
  const seen = new Set();
  let failedOrCancelled = 0;
  for (const job of jobList) {
    if (job.status === 'failed' || job.status === 'cancelled') failedOrCancelled++;
    if (job.status !== 'succeeded' || !nonEmpty(job.fine_tuned_model) || seen.has(job.fine_tuned_model)) continue;
    seen.add(job.fine_tuned_model);
    succeeded.push(job);
  }

  const entry = (model, job, checkpointOf = null) => {
    const fromJob = job && nonEmpty(job.model) ? job.model : null;
    const base = fromJob ?? baseFromModelId(model);
    return {
      model,
      base_model: base,
      base_model_from: fromJob ? 'job' : base ? 'model_id' : null,
      job_id: job && nonEmpty(job.id) ? job.id : null,
      job_visible: job !== null,
      checkpoint_of: checkpointOf,
      shutdown: (({ date, status, daysLeft }) => ({ date, status, days_left: daysLeft }))(shutdownFor(base, today)),
      hyperparameters: job ? hyperparameters(job) : null,
      training_file: job ? fileEntry(job.training_file, files) : null,
      validation_file: job ? fileEntry(job.validation_file, files) : null,
    };
  };

  const list = succeeded.map((job) => entry(job.fine_tuned_model, job));
  // Models OpenAI lists that no visible job produced: usually another
  // project's, or a checkpoint of a job we can see.
  const extra = (Array.isArray(models) ? models.filter(isObject) : [])
    .filter((m) => nonEmpty(m.id) && m.id.startsWith('ft:') && !seen.has(m.id))
    .sort((a, b) => (Number(b.created) || 0) - (Number(a.created) || 0));
  for (const m of extra) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    const parent = CHECKPOINT.test(m.id) ? succeeded.find((j) => m.id.startsWith(`${j.fine_tuned_model}:ckpt-step-`)) ?? null : null;
    list.push(entry(m.id, parent, parent ? parent.fine_tuned_model : null));
  }

  return {
    format: INVENTORY_FORMAT,
    tool: { name: 'fineport-baseline', version: VERSION },
    created_at: createdAt,
    today,
    base_url_host: baseUrlHost,
    shutdown_table: { checked: SHUTDOWNS_CHECKED, source: SHUTDOWNS_SOURCE },
    jobs_list_complete: Array.isArray(jobs) && jobsComplete,
    counts: {
      fine_tunes: list.length,
      failed_or_cancelled_jobs: failedOrCancelled,
      training_files_gone: list.filter((m) => m.training_file?.status === 'gone').length,
    },
    models: list,
    errors,
  };
}

/** Run `work` over `items`, at most `limit` at a time. */
async function eachLimited(items, limit, work) {
  let next = 0;
  const worker = async () => { while (next < items.length) await work(items[next++]); };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** client.getJson, with an error that would stop a recording run turned into a normal failure. */
async function get(client, path, signal) {
  try {
    return await client.getJson(path, { ...READ, signal });
  } catch (e) {
    if (!(e instanceof FatalApiError)) throw e;
    return { ok: false, status: e.error?.status ?? null, body: null, error: e.error ?? { source: 'fineport', type: 'refused', status: null, code: null, message: e.message } };
  }
}

/** The scope a 401 "Missing scopes: ..." names, else the one this endpoint needs. */
function missingScope(endpoint, error) {
  const named = /Missing scopes?:\s*([A-Za-z0-9_.]+(?:\s*,\s*[A-Za-z0-9_.]+)*)/.exec(error.message ?? '')?.[1];
  return named ? printable(named.replace(/\.+$/, ''), 120) : SCOPES[endpoint];
}

/** One warning sentence for an endpoint that failed. */
export function describeFailure(endpoint, error, { count = 1 } = {}) {
  const said = error.message ? `: ${printable(error.message, 200)}` : '';
  const what = endpoint === 'files' && count > 1 ? `read file details (${count} files)` : WHAT[endpoint];
  if (error.status === 401) {
    return `Your key can't ${what} (401${said}). A restricted key needs the ${missingScope(endpoint, error)} permission. Carrying on without it.`;
  }
  return `Couldn't ${what} (${error.status ?? error.type ?? 'error'}${said}). Carrying on without it.`;
}

/**
 * Every request inventory makes. All GET, all read-only.
 * @returns {Promise<{ jobs: object[] | null, models: object[] | null, files: object, jobsComplete: boolean,
 *   errors: object[], warnings: string[] }>}
 */
export async function collectInventory(client, { signal, maxPages = MAX_PAGES } = {}) {
  const errors = [];
  const warnings = [];
  const fail = (endpoint, error, extra) => {
    errors.push({ endpoint, ...error });
    warnings.push(describeFailure(endpoint, error, extra));
  };

  // 1. Jobs, paged with the FIN-16 rules (50-page cap, stop if a page doesn't move).
  let jobs = null;
  let jobsComplete = false;
  let r;
  try {
    r = await pageThrough(client, '/fine_tuning/jobs?limit=100', { maxPages, signal });
  } catch (e) {
    if (!(e instanceof FatalApiError)) throw e;
    r = { items: [], error: e.error ?? { source: 'fineport', type: 'refused', status: null, code: null, message: e.message } };
  }
  if (r.error) {
    fail('jobs', r.error);
  } else {
    jobs = r.items;
    jobsComplete = !r.capped && !r.stuck;
    if (r.capped) warnings.push(`Stopped reading fine-tuning jobs after ${maxPages} pages; older jobs aren't listed.`);
    if (r.stuck) warnings.push('OpenAI kept returning the same page of fine-tuning jobs, so the list stopped early.');
  }

  // 2. Models: fine-tunes the key can use, including ones whose job it can't see.
  let models = null;
  const m = await get(client, '/models', signal);
  if (m.ok) models = Array.isArray(m.body?.data) ? m.body.data.filter(isObject) : [];
  else fail('models', m.error);

  // 3. File details (metadata only, never the content) for each succeeded job.
  const ids = new Set();
  for (const job of jobs ?? []) {
    if (!isObject(job) || job.status !== 'succeeded' || !nonEmpty(job.fine_tuned_model)) continue;
    for (const id of [job.training_file, job.validation_file]) if (nonEmpty(id)) ids.add(id);
  }
  const files = {};
  const fileErrors = [];
  await eachLimited([...ids], FILE_CONCURRENCY, async (id) => {
    const f = await get(client, `/files/${encodeURIComponent(id)}`, signal);
    if (f.ok) {
      files[id] = { status: 'exists', filename: nonEmpty(f.body.filename) ? f.body.filename : null, bytes: Number.isInteger(f.body.bytes) ? f.body.bytes : null, reason: null };
    } else if (f.error.status === 404) {
      files[id] = { status: 'gone', filename: null, bytes: null, reason: null };
    } else {
      const reason = `${f.error.status ?? f.error.type ?? 'error'}${f.error.message ? `: ${f.error.message}` : ''}`;
      files[id] = { status: 'unknown', filename: null, bytes: null, reason };
      fileErrors.push(f.error);
    }
  });
  // One warning (and one errors entry) for the file checks, not one per file.
  if (fileErrors.length > 0) fail('files', fileErrors[0], { count: fileErrors.length });

  return { jobs, models, files, jobsComplete, errors, warnings };
}

/**
 * The command. Messages go to `say` / `warn` (stderr); --json writes the
 * inventory object to `print` (stdout) instead of the table.
 * @returns {Promise<number>} exit code: 0 finished (even with warnings),
 *   2 nothing could be read or the client was refused, 130 Ctrl-C.
 */
export async function runInventory({ config, makeClient, say, warn, print, today = new Date().toISOString().slice(0, 10), now = () => new Date() }) {
  let client;
  try {
    client = makeClient();
  } catch (e) {
    if (!(e instanceof FatalApiError)) throw e;
    say(e.message);
    return EXIT.STOPPED;
  }

  // Ctrl-C: nothing to protect (no paid work, inventory.json is written
  // atomically), so stop at once.
  const onSigint = () => {
    say('\nStopped.');
    process.exit(EXIT.INTERRUPTED);
  };
  process.on('SIGINT', onSigint);
  try {
    say('Reading your fine-tuning jobs, models and file details from OpenAI (read-only, no charges)...');
    const raw = await collectInventory(client);
    raw.warnings.forEach(warn);
    if (raw.jobs === null && raw.models === null) {
      say("Couldn't read any fine-tuning jobs or models with this key, so there's nothing to list. Fix the problems above and run again.");
      return EXIT.STOPPED;
    }

    const inventory = buildInventory({
      jobs: raw.jobs, models: raw.models, files: raw.files, today, createdAt: now().toISOString(),
      baseUrlHost: new URL(config.baseUrl).hostname, jobsComplete: raw.jobsComplete, errors: raw.errors,
    });
    await prepareFolder(config.outDir, { label: config.outDir, warn, gitignore: GITIGNORE, holds: 'a list of your fine-tuned models and files' });
    const path = join(config.outDir, INVENTORY_FILE);
    await writeAtomic(path, `${JSON.stringify(inventory, null, 2)}\n`);

    if (config.json) print(`${JSON.stringify(inventory, null, 2)}\n`);
    else if (inventory.models.length === 0) say(renderNothingVisible({ jobsFailed: raw.jobs === null }));
    else say(renderInventory(inventory));
    say(`Saved ${path}`);
    return EXIT.OK;
  } finally {
    process.off('SIGINT', onSigint);
  }
}
