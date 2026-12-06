// Terminal output for `inventory` (FIN-28): the table, a one-line summary and
// what to do next. Plain ASCII (BASE-0010). Every value that came from
// OpenAI goes through printable(). Filenames are never shown here, only in
// inventory.json (BASE-0011): they can name customers or projects.
import { printable } from './printable.js';
import { VERSION } from './version.js';

export const PARITY_CHECK_URL = 'https://fineport.ai';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MAX_ID = 80;

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** "2027-01-14" -> "Jan 14, 2027". */
export const longDate = (iso) => `${MONTHS[Number(iso.slice(5, 7)) - 1]} ${Number(iso.slice(8, 10))}, ${iso.slice(0, 4)}`;

const fileCell = (f, jobVisible) => (!jobVisible ? '?' : f === null ? 'none' : f.status);

function shutdownCells({ date, status, days_left: days }) {
  if (status === 'unknown') return ['unknown', '-'];
  if (status === 'shut_down') return [date, 'shut down'];
  return [date, days === 0 ? 'today' : String(days)];
}

function note(m) {
  if (m.checkpoint_of) return 'checkpoint';
  if (!m.job_visible) return 'job not visible to this key';
  return '';
}

/** Rows padded into columns, two spaces apart, trailing spaces trimmed. */
function table(rows) {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  return rows.map((r) => `  ${r.map((c, i) => c.padEnd(widths[i])).join('  ')}`.trimEnd()).join('\n');
}

/** "3 fine-tunes. 2 shut down on Jan 14, 2027; 1 already shut down. 1 training file is gone at OpenAI." */
export function summaryLine(inventory) {
  const { models, counts } = inventory;
  const parts = [];
  const byDate = new Map();
  for (const m of models) if (m.shutdown.status === 'scheduled') byDate.set(m.shutdown.date, (byDate.get(m.shutdown.date) ?? 0) + 1);
  for (const [date, n] of [...byDate].sort(([a], [b]) => a.localeCompare(b))) parts.push(`${n} shut down on ${longDate(date)}`);
  const gone = models.filter((m) => m.shutdown.status === 'shut_down').length;
  if (gone) parts.push(`${gone} already shut down`);
  const unknown = models.filter((m) => m.shutdown.status === 'unknown').length;
  if (unknown) parts.push(`${unknown} with no known shutdown date`);

  let line = `${plural(counts.fine_tunes, 'fine-tune')}. ${parts.join('; ')}.`;
  if (counts.training_files_gone) line += ` ${plural(counts.training_files_gone, 'training file')} ${counts.training_files_gone === 1 ? 'is' : 'are'} gone at OpenAI.`;
  if (counts.failed_or_cancelled_jobs) line += ` ${plural(counts.failed_or_cancelled_jobs, 'failed or cancelled job')} not listed.`;
  return line;
}

/** The numbered checklist; the heading names the earliest date still ahead. */
export function checklist(inventory) {
  const ahead = inventory.models.filter((m) => m.shutdown.status === 'scheduled').map((m) => m.shutdown.date).sort();
  const model = inventory.models.length === 1 ? printable(inventory.models[0].model, MAX_ID) : '<id>';
  return [
    ahead.length ? `Before ${longDate(ahead[0])}:` : 'What to do next:',
    "  1. Keep your own copy of each training JSONL. Don't count on downloading it back.",
    '  2. Save a baseline for each model before it shuts down:',
    `       npx fineport-baseline@${VERSION} --model ${model} --prompts <file>`,
    `  3. Free parity check: ${PARITY_CHECK_URL}`,
  ].join('\n');
}

/** Everything printed after a run that found at least one fine-tune. */
export function renderInventory(inventory) {
  const rows = [['MODEL', 'BASE', 'SHUTS DOWN', 'DAYS LEFT', 'TRAINING FILE', 'VALIDATION FILE', '']];
  for (const m of inventory.models) {
    rows.push([
      printable(m.model, MAX_ID),
      m.base_model === null ? 'unknown' : printable(m.base_model, MAX_ID),
      ...shutdownCells(m.shutdown),
      fileCell(m.training_file, m.job_visible),
      fileCell(m.validation_file, m.job_visible),
      note(m),
    ]);
  }
  const lines = [
    '',
    'Fine-tuned models visible to this key:',
    '',
    table(rows),
    '',
    summaryLine(inventory),
  ];
  if (inventory.models.some((m) => !m.job_visible && !m.checkpoint_of)) {
    lines.push('"job not visible to this key": the model is listed, but its fine-tuning job isn\'t. It usually belongs to another project; set OPENAI_PROJECT_ID (and OPENAI_ORG_ID) to that project and run again to see its files.');
  }
  if (inventory.models.some((m) => m.training_file?.status === 'gone' || m.validation_file?.status === 'gone')) {
    lines.push('"gone": the file no longer exists at OpenAI.');
  }
  if (!inventory.jobs_list_complete && inventory.models.length > 0) {
    lines.push('The job list is incomplete (see the warnings above), so some models may be missing.');
  }
  lines.push('', checklist(inventory), '');
  return lines.join('\n');
}

/** Printed when the key sees no fine-tuned models. */
export function renderNothingVisible({ jobsFailed = false } = {}) {
  return [
    '',
    'No fine-tuned models visible to this key.',
    jobsFailed
      ? "The job list couldn't be read (see the warning above), so this may be incomplete."
      : 'If your fine-tunes are in another project or organization, set OPENAI_PROJECT_ID (and OPENAI_ORG_ID) to the ones that trained them, then run again.',
    '',
  ].join('\n');
}
