// inventory (FIN-28): the pure parts. shutdownFor, buildInventory and the
// terminal output, with no mock. The requests are in test/inventory-cli.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { shutdownFor, shutdownDate } from '../src/shutdowns.js';
import { buildInventory, baseFromModelId, describeFailure } from '../src/inventory.js';
import { renderInventory, renderNothingVisible, summaryLine, checklist, longDate } from '../src/inventory-render.js';
import { validate } from './helpers/validate.js';

const schema = JSON.parse(readFileSync(new URL('../schema/inventory.v1.schema.json', import.meta.url), 'utf8'));
const STRICT = { strict: true };
const TODAY = '2026-12-06';
const ASCII = /^[\x20-\x7e\n]*$/;

// ---------- shutdownFor ----------

test('shutdownFor: every base model in the table', () => {
  const cases = [
    ['gpt-4o-2024-08-06', '2027-01-14'],
    ['gpt-4o-2024-11-20', '2027-01-14'],
    ['gpt-4o-mini-2024-07-18', '2027-01-14'],
    ['gpt-4.1-2025-04-14', '2027-01-14'],
    ['gpt-4.1-mini-2025-04-14', '2027-01-14'],
    ['gpt-4.1-nano', '2026-10-23'],
    ['gpt-4.1-nano-2025-04-14', '2026-10-23'],
    ['gpt-3.5-turbo', '2026-10-23'],
    ['gpt-3.5-turbo-0125', '2026-10-23'],
    ['gpt-3.5-turbo-1106', '2026-09-28'],
    ['gpt-4-0613', '2026-10-23'],
    ['o4-mini-2025-04-16', '2026-10-23'],
    ['babbage-002', '2026-09-28'],
    ['davinci-002', '2026-09-28'],
  ];
  for (const [base, date] of cases) assert.equal(shutdownDate(base), date, base);
  assert.deepEqual(shutdownFor('gpt-4o-mini-2024-07-18', TODAY), { date: '2027-01-14', status: 'scheduled', daysLeft: 39 });
  assert.deepEqual(shutdownFor('gpt-4-0613', TODAY), { date: '2026-10-23', status: 'shut_down', daysLeft: 0 });
});

test('shutdownFor: family prefixes cover snapshots the page does not list', () => {
  assert.equal(shutdownDate('gpt-3.5-turbo-0613'), '2026-10-23');
  assert.equal(shutdownDate('gpt-4.1-nano-2026-01-01'), '2026-10-23');
  // ...but a prefix never matches a different model.
  assert.equal(shutdownDate('gpt-4.1-nanox'), null);
  assert.equal(shutdownDate('gpt-4o-mini'), null, 'an undated alias is not guessed');
});

test('shutdownFor: an unknown base, null and odd values are "unknown", never an error', () => {
  for (const base of ['gpt-6-luna', 'gpt-4o-2024-05-13', '', null, undefined, 42, {}]) {
    assert.deepEqual(shutdownFor(base, TODAY), { date: null, status: 'unknown', daysLeft: null }, String(base));
  }
});

test('shutdownFor: the day itself is still scheduled (0 days); the day after is shut down', () => {
  assert.deepEqual(shutdownFor('gpt-4.1-2025-04-14', '2027-01-13'), { date: '2027-01-14', status: 'scheduled', daysLeft: 1 });
  assert.deepEqual(shutdownFor('gpt-4.1-2025-04-14', '2027-01-14'), { date: '2027-01-14', status: 'scheduled', daysLeft: 0 });
  assert.deepEqual(shutdownFor('gpt-4.1-2025-04-14', '2027-01-15'), { date: '2027-01-14', status: 'shut_down', daysLeft: 0 });
  assert.deepEqual(shutdownFor('gpt-4.1-2025-04-14', '2028-06-01'), { date: '2027-01-14', status: 'shut_down', daysLeft: 0 });
  // Across a DST change and a leap day, still whole days.
  assert.equal(shutdownFor('gpt-4.1-2025-04-14', '2026-03-01').daysLeft, 319);
});

test('shutdownFor: today must be a YYYY-MM-DD date', () => {
  assert.throws(() => shutdownFor('gpt-4o-2024-08-06', '06/12/2026'), /YYYY-MM-DD/);
});

// ---------- the ft: id ----------

test('baseFromModelId: field 2 of an ft: id; never throws on an odd id', () => {
  assert.equal(baseFromModelId('ft:gpt-4o-mini-2024-07-18:acme::abc123'), 'gpt-4o-mini-2024-07-18');
  assert.equal(baseFromModelId('ft:gpt-4.1-2025-04-14:acme:support:def456:ckpt-step-200'), 'gpt-4.1-2025-04-14');
  for (const odd of ['ft:', 'ft::acme::x', 'gpt-4o', 'davinci:ft-acme-2023', '', null, undefined, 7, {}]) {
    assert.equal(baseFromModelId(odd), null, String(odd));
  }
  assert.equal(baseFromModelId('ft:weird'), 'weird');
});

// ---------- buildInventory ----------

const job = (n, extra = {}) => ({
  id: `ftjob-${n}`, status: 'succeeded', model: 'gpt-4o-mini-2024-07-18', fine_tuned_model: `ft:gpt-4o-mini-2024-07-18:acme::m${n}`,
  training_file: `file-t${n}`, validation_file: null, hyperparameters: { n_epochs: 3, batch_size: 1, learning_rate_multiplier: 1.8 }, ...extra,
});

test('buildInventory: one entry per succeeded job, with shutdown, files and only three hyperparameters', () => {
  const inv = buildInventory({
    jobs: [job(1, { validation_file: 'file-v1', hyperparameters: { n_epochs: 3, batch_size: 1, learning_rate_multiplier: 1.8, secret_setting: 'x' }, seed: 42 })],
    models: [],
    files: { 'file-t1': { status: 'exists', filename: 'train.jsonl', bytes: 10, reason: null }, 'file-v1': { status: 'gone' } },
    today: TODAY,
    createdAt: '2026-12-06T00:00:00.000Z',
  });
  assert.deepEqual(validate(schema, inv, STRICT), []);
  assert.equal(inv.models.length, 1);
  const m = inv.models[0];
  assert.deepEqual(m.shutdown, { date: '2027-01-14', status: 'scheduled', days_left: 39 });
  assert.equal(m.base_model_from, 'job');
  assert.deepEqual(m.hyperparameters, { n_epochs: 3, batch_size: 1, learning_rate_multiplier: 1.8 });
  assert.deepEqual(m.training_file, { id: 'file-t1', status: 'exists', filename: 'train.jsonl', bytes: 10, reason: null });
  assert.deepEqual(m.validation_file, { id: 'file-v1', status: 'gone', filename: null, bytes: null, reason: null });
  assert.ok(!JSON.stringify(inv).includes('secret_setting'));
});

test('buildInventory: the base model is whatever the job says, even when the id says otherwise', () => {
  const inv = buildInventory({ jobs: [job(1, { model: 'gpt-4.1-2025-04-14' })], models: [], today: TODAY });
  assert.equal(inv.models[0].base_model, 'gpt-4.1-2025-04-14');
  assert.equal(inv.models[0].base_model_from, 'job');
});

test('buildInventory: newer job shape (method.supervised.hyperparameters) and "auto" values', () => {
  const j = job(1, { hyperparameters: undefined, method: { type: 'supervised', supervised: { hyperparameters: { n_epochs: 'auto', batch_size: 'auto', learning_rate_multiplier: 'auto', beta: 0.1 } } } });
  const inv = buildInventory({ jobs: [j], models: [], today: TODAY });
  assert.deepEqual(inv.models[0].hyperparameters, { n_epochs: 'auto', batch_size: 'auto', learning_rate_multiplier: 'auto' });
  assert.deepEqual(validate(schema, inv, STRICT), []);
});

test('buildInventory: failed and cancelled jobs are counted, not listed; running jobs are neither', () => {
  const inv = buildInventory({
    jobs: [job(1), job(2, { status: 'failed', fine_tuned_model: null }), job(3, { status: 'cancelled' }), job(4, { status: 'running', fine_tuned_model: null })],
    models: [], today: TODAY,
  });
  assert.equal(inv.models.length, 1);
  assert.equal(inv.counts.failed_or_cancelled_jobs, 2);
});

test('buildInventory: a model in /models with no job is listed as not visible, base from the id', () => {
  const inv = buildInventory({
    jobs: [job(1)],
    models: [
      { id: 'gpt-4o-mini-2024-07-18', created: 1 },
      { id: 'ft:gpt-4o-mini-2024-07-18:acme::m1', created: 2 },
      { id: 'ft:gpt-4.1-2025-04-14:other::zzz', created: 3 },
      { id: 'ft:gpt-6-luna:other::new', created: 4 },
    ],
    today: TODAY,
  });
  assert.deepEqual(inv.models.map((m) => m.model), ['ft:gpt-4o-mini-2024-07-18:acme::m1', 'ft:gpt-6-luna:other::new', 'ft:gpt-4.1-2025-04-14:other::zzz']);
  const other = inv.models[2];
  assert.equal(other.job_visible, false);
  assert.equal(other.job_id, null);
  assert.equal(other.base_model_from, 'model_id');
  assert.equal(other.training_file, null);
  assert.equal(other.hyperparameters, null);
  assert.equal(inv.models[1].shutdown.status, 'unknown');
  assert.deepEqual(validate(schema, inv, STRICT), []);
});

test('buildInventory: a checkpoint model of a visible job points at its parent', () => {
  const inv = buildInventory({ jobs: [job(1)], models: [{ id: 'ft:gpt-4o-mini-2024-07-18:acme::m1:ckpt-step-20', created: 1 }], today: TODAY });
  const cp = inv.models[1];
  assert.equal(cp.checkpoint_of, 'ft:gpt-4o-mini-2024-07-18:acme::m1');
  assert.equal(cp.job_id, 'ftjob-1');
  assert.equal(cp.job_visible, true);
});

test('buildInventory: an odd ft: id and missing fields never throw', () => {
  const inv = buildInventory({
    jobs: [null, 'x', { status: 'succeeded' }, { status: 'succeeded', fine_tuned_model: 'ft:' }],
    models: [{ id: 'ft:' }, { id: 42 }, null, { nothing: true }],
    today: TODAY,
  });
  assert.equal(inv.models.length, 1);
  assert.deepEqual(inv.models[0].shutdown, { date: null, status: 'unknown', days_left: null });
  assert.equal(inv.models[0].base_model, null);
  assert.equal(inv.models[0].base_model_from, null);
  assert.deepEqual(validate(schema, inv, STRICT), []);
});

test('buildInventory: the same model from two jobs is listed once (the newest job)', () => {
  const inv = buildInventory({ jobs: [job(1, { id: 'ftjob-new' }), job(1, { id: 'ftjob-old' })], models: [], today: TODAY });
  assert.equal(inv.models.length, 1);
  assert.equal(inv.models[0].job_id, 'ftjob-new');
});

test('buildInventory: failed lists give empty results and jobs_list_complete false', () => {
  const inv = buildInventory({ jobs: null, models: [{ id: 'ft:gpt-4.1-2025-04-14:a::b' }], today: TODAY, errors: [{ endpoint: 'jobs', source: 'openai', type: 'invalid_request_error', status: 401, code: null, message: 'Missing scopes: api.fine_tuning.jobs.read.' }] });
  assert.equal(inv.jobs_list_complete, false);
  assert.equal(inv.models.length, 1);
  assert.deepEqual(validate(schema, inv, STRICT), []);
  assert.equal(buildInventory({ jobs: [], models: null, today: TODAY, jobsComplete: false }).jobs_list_complete, false);
});

test('buildInventory: today after every shutdown date', () => {
  const inv = buildInventory({ jobs: [job(1)], models: [], today: '2027-02-01' });
  assert.deepEqual(inv.models[0].shutdown, { date: '2027-01-14', status: 'shut_down', days_left: 0 });
});

// ---------- the terminal ----------

const fixture = JSON.parse(readFileSync(new URL('./fixtures/inventory.json', import.meta.url), 'utf8'));

test('render: a table row per model, the summary, the checklist; plain ASCII', () => {
  const text = renderInventory(fixture);
  assert.match(text, ASCII);
  assert.match(text, /MODEL +BASE +SHUTS DOWN +DAYS LEFT +TRAINING FILE +VALIDATION FILE/);
  assert.match(text, /ft:gpt-4o-mini-2024-07-18:acme::abc123 +gpt-4o-mini-2024-07-18 +2027-01-14 +39 +exists +exists/);
  assert.match(text, /ft:gpt-4\.1-2025-04-14:acme:support:def456 +gpt-4\.1-2025-04-14 +2027-01-14 +39 +gone +none/);
  assert.match(text, /ft:gpt-4o-2024-08-06:acme:legacy:xyz999 +gpt-4o-2024-08-06 +2027-01-14 +39 +\? +\? +job not visible to this key/);
  assert.match(text, /\n3 fine-tunes\. 3 shut down on Jan 14, 2027\. 1 training file is gone at OpenAI\. 1 failed or cancelled job not listed\.\n/);
  assert.match(text, /Before Jan 14, 2027:\n  1\. Keep your own copy of each training JSONL\. Don't count on downloading it back\.\n  2\. Save a baseline/);
  assert.match(text, /npx fineport-baseline@\d+\.\d+\.\d+ --model <id> --prompts <file>/);
  assert.match(text, /3\. Free parity check: https:\/\/fineport\.ai/);
});

test('render: filenames never appear on the terminal', () => {
  const text = renderInventory(fixture);
  for (const m of fixture.models) for (const f of [m.training_file, m.validation_file]) if (f?.filename) assert.ok(!text.includes(f.filename), f.filename);
});

test('render: values from OpenAI go through printable()', () => {
  const inv = buildInventory({ jobs: [job(1, { fine_tuned_model: 'ft:gpt-4o-mini-2024-07-18:a\u001b[2J::x', model: 'gpt-4o-mini\u202e' })], models: [], today: TODAY });
  const text = renderInventory(inv);
  assert.ok(!text.includes('\u001b') && !text.includes('\u202e'));
  assert.match(text, /\\u001b\[2J/);
  assert.match(text, ASCII);
});

test('render: shut down, unknown and "today" cells, and a one-model command', () => {
  const inv = buildInventory({ jobs: [job(1, { model: 'gpt-4.1-2025-04-14' })], models: [], today: '2027-01-14' });
  assert.match(renderInventory(inv), / today /);
  assert.match(checklist(inv), /--model ft:gpt-4o-mini-2024-07-18:acme::m1 --prompts <file>/);
  const old = buildInventory({ jobs: [job(1, { model: 'gpt-4-0613' }), job(2, { model: 'gpt-6-luna' })], models: [], today: TODAY });
  const text = renderInventory(old);
  assert.match(text, /2026-10-23 +shut down/);
  assert.match(text, /unknown +- /);
  assert.equal(summaryLine(old), '2 fine-tunes. 1 already shut down; 1 with no known shutdown date.');
  assert.match(checklist(old), /^What to do next:/);
});

test('render: nothing visible', () => {
  assert.match(renderNothingVisible(), /No fine-tuned models visible to this key\.\nIf your fine-tunes are in another project or organization, set OPENAI_PROJECT_ID \(and OPENAI_ORG_ID\)/);
  assert.match(renderNothingVisible({ jobsFailed: true }), /couldn't be read/);
});

test('longDate', () => {
  assert.equal(longDate('2027-01-14'), 'Jan 14, 2027');
  assert.equal(longDate('2026-10-03'), 'Oct 3, 2026');
});

test('describeFailure: a 401 names the missing permission, from the message or the endpoint', () => {
  const missing = { status: 401, message: 'You have insufficient permissions for this operation. Missing scopes: api.model.read.' };
  assert.match(describeFailure('models', missing), /needs the api\.model\.read permission/);
  assert.match(describeFailure('jobs', { status: 401, message: 'nope' }), /needs the api\.fine_tuning\.jobs\.read permission/);
  assert.match(describeFailure('files', { status: 401, message: '' }, { count: 3 }), /read file details \(3 files\).*api\.files\.read/);
  assert.match(describeFailure('jobs', { status: 403, message: 'Forbidden' }), /^Couldn't list fine-tuning jobs \(403: Forbidden\)\. Carrying on without it\.$/);
  assert.match(describeFailure('models', { status: null, type: 'timeout', message: '' }), /\(timeout\)/);
});
