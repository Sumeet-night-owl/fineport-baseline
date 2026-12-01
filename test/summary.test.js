// The end-of-run summary (FIN-18): exact text for each situation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatSummary, formatDuration, PARITY_URL } from '../src/summary.js';
import { trainingFileWarning } from '../src/downloads.js';
import { tempRoot, runCli, mockFor, writePrompts, promptLines } from './helpers/cli.js';
import { MOCK_MODEL } from './mock-openai.js';
import { join } from 'node:path';

const saved = (kind, id) => ({ id, kind, status: 'saved', saved_as: `training-files/${kind}-${id}-x`, bytes: 1, sha256: null, reason: null, error: null });
const refused = (kind, id) => ({ ...saved(kind, id), status: 'refused', saved_as: null, bytes: null, reason: '400 x' });
const FOUND = {
  job_found: true, job_id: 'ftjob-abc123', pages_scanned: 1, error: null,
  files: [refused('training', 'file-t'), saved('validation', 'file-v'), saved('result', 'file-r')],
};
const base = {
  elapsedMs: 192_000, outcome: 'finished', stoppedMessage: null, interruptedDuring: null, outDir: 'fineport-baseline',
  prompts: 100, ok: 98, failed: 2, skipped: 0, missing: 0, repeat: null, skipFiles: false, fineTune: FOUND, trainingWarning: null,
};
const KEEP = '  - Keep this folder and your own training JSONL somewhere safe.';
const PARITY = `  - Want to know if a model you own can replace this fine-tune? Free parity check: ${PARITY_URL}`;

test('formatDuration: seconds, minutes, hours', () => {
  assert.equal(formatDuration(0), '0s');
  assert.equal(formatDuration(12_400), '12s');
  assert.equal(formatDuration(192_000), '3m 12s');
  assert.equal(formatDuration(3_840_000), '1h 4m');
});

test('some prompts failed, job found, training refused (the ticket example)', () => {
  assert.equal(formatSummary(base), [
    'Done in 3m 12s.',
    '  Answers:      98 ok, 2 failed, 0 skipped -> fineport-baseline/answers.jsonl',
    '  Job:          found ftjob-abc123 -> fine-tune-job.json',
    '  Files:        training refused, validation saved, result saved',
    'Next:',
    '  - 2 prompts failed (see answers.jsonl, status "failed"). Run the same command again to retry them.',
    KEEP,
    PARITY,
  ].join('\n'));
});

test('all ok, with the repeat line and the training-file box inside the summary', () => {
  const box = trainingFileWarning(FOUND.files);
  const r = { ...base, ok: 100, failed: 0, skipped: 40, repeat: { requested: 100, sent: 100, ok: 100, identical_output: 97 }, trainingWarning: box };
  assert.equal(formatSummary(r), [
    'Done in 3m 12s.',
    '  Answers:      100 ok, 0 failed, 40 skipped -> fineport-baseline/answers.jsonl',
    '  Repeat check: 97 of 100 answers identical on re-ask.',
    '  Job:          found ftjob-abc123 -> fine-tune-job.json',
    '  Files:        training refused, validation saved, result saved',
    box,
    'Next:',
    KEEP,
    PARITY,
  ].join('\n'));
});

test('repeats not all done; several result files are counted', () => {
  const ft = { ...FOUND, files: [saved('training', 't'), saved('result', 'r1'), saved('result', 'r2')] };
  const r = { ...base, failed: 0, ok: 100, repeat: { requested: 20, sent: 20, ok: 18, identical_output: 18 }, fineTune: ft };
  const lines = formatSummary(r).split('\n');
  assert.equal(lines[2], '  Repeat check: 18 of 18 answers identical on re-ask (2 repeats not done; run again to retry).');
  assert.equal(lines[4], '  Files:        training saved, result saved (2)');
});

test('job not found, a lookup error, --skip-files, and no lookup yet', () => {
  const job = (r) => formatSummary({ ...base, ...r }).split('\n').filter((l) => /^ {2}(Job|Files):/.test(l));
  assert.deepEqual(job({ fineTune: { job_found: false, job_id: null, pages_scanned: 3, error: null, files: [] } }), ['  Job:          not found (see the warning above)']);
  assert.deepEqual(job({ fineTune: { job_found: false, job_id: null, pages_scanned: 1, error: { source: 'openai', type: 'invalid_request_error', status: 403, code: null, message: 'm' }, files: [] } }),
    ["  Job:          couldn't look it up (403; see the warning above)"]);
  assert.deepEqual(job({ skipFiles: true }), ['  Job:          not looked up (--skip-files)'], 'no Files line with --skip-files');
  assert.deepEqual(job({ fineTune: null }), []);
});

test('interrupted during the answers, the repeats, or the downloads', () => {
  const r = { ...base, outcome: 'interrupted', interruptedDuring: 'answers', ok: 40, failed: 2, missing: 58, fineTune: null };
  assert.equal(formatSummary(r), [
    'Stopped after 42 of 100 prompts (3m 12s).',
    '  Answers:      40 ok, 2 failed, 0 skipped, 58 not sent yet -> fineport-baseline/answers.jsonl',
    'Next:',
    '  - Run the same command again to continue.',
    '  - 2 prompts failed (see answers.jsonl, status "failed"). Run the same command again to retry them.',
  ].join('\n'));
  assert.match(formatSummary({ ...r, interruptedDuring: 'repeats' }), /^Stopped during the repeat check, after 3m 12s\.\n/);
  assert.match(formatSummary({ ...r, interruptedDuring: 'files' }), /^Stopped during the fine-tuning lookup and downloads, after 3m 12s\.\n/);
  assert.doesNotMatch(formatSummary(r), /fineport\.ai/, 'no parity link after a stop');
});

test('fatal: the reason first, and what to do', () => {
  const r = { ...base, outcome: 'stopped', interruptedDuring: 'answers', stoppedMessage: 'Your OpenAI account is out of credit or has reached a spend limit (429 insufficient_quota).', ok: 40, failed: 0, missing: 60, fineTune: null };
  assert.equal(formatSummary(r), [
    'Stopped: Your OpenAI account is out of credit or has reached a spend limit (429 insufficient_quota).',
    '  Answers:      40 ok, 0 failed, 0 skipped, 60 not sent yet -> fineport-baseline/answers.jsonl',
    'Next:',
    '  - Fix the problem and run the same command again to continue. The 40 answers saved so far are kept.',
  ].join('\n'));
  assert.match(formatSummary({ ...r, ok: 1 }), /The 1 answer saved so far is kept\./);
  assert.match(formatSummary({ ...r, ok: 0, failed: 0 }), /run the same command again to continue\. No answers were saved yet\.$/);
});

test('one failed prompt: singular wording', () => {
  assert.match(formatSummary({ ...base, failed: 1, ok: 99 }), /- 1 prompt failed \(see answers\.jsonl, status "failed"\)\. Run the same command again to retry it\./);
});

test('control characters in the folder name or job id are escaped', () => {
  const out = formatSummary({ ...base, outDir: 'a\u001b[2Jb', fineTune: { ...FOUND, job_id: 'ftjob-\u0007x' } });
  assert.ok(!out.includes('\u001b') && !out.includes('\u0007'));
  assert.match(out, /a\\u001b\[2Jb\/answers\.jsonl/);
});

test('every situation is plain printable ASCII', () => {
  const cases = [
    base,
    { ...base, trainingWarning: trainingFileWarning([]), repeat: { requested: 5, sent: 5, ok: 4, identical_output: 3 } },
    { ...base, outcome: 'interrupted', interruptedDuring: 'files' },
    { ...base, outcome: 'stopped', stoppedMessage: 'x' },
    { ...base, skipFiles: true },
  ];
  for (const r of cases) assert.match(formatSummary(r), /^[\x20-\x7e\n]+$/);
});

// ---------- the CLI ----------

const { fresh } = tempRoot('fineport-summary-');

test('CLI: the summary is printed last, plain ASCII, and the whole stderr has no non-ASCII character', async (t) => {
  const dir = fresh();
  const out = join(dir, 'out');
  const r = await runCli(['--model', MOCK_MODEL, '--prompts', writePrompts(dir, promptLines(3)), '--out', out, '--repeat', '2'], { mock: await mockFor(t) });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /\nDone in \d+s\.\n {2}Answers: +3 ok, 0 failed, 0 skipped -> .*\n {2}Repeat check: 2 of 2 answers identical on re-ask\.\n {2}Job: +found ftjob-abc123 -> fine-tune-job\.json\n {2}Files: +training saved, validation saved, result saved\nNext:\n/);
  assert.ok(r.stderr.endsWith(`${PARITY}\n`));
  assert.match(r.stderr, /^[\x20-\x7e\n]+$/);
});
