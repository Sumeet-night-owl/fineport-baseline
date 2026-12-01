// The end-of-run summary on stderr (FIN-18): whether it worked and what to
// do next, readable in five seconds. Plain ASCII everywhere, like the
// training-file box (BASE-0009), so every terminal shows it the same way and
// no option is needed. Counts, file names and ids only: never prompt or
// answer text, request bodies or the key.
import { printable } from './printable.js';

export const PARITY_URL = 'https://fineport.ai';
const LABEL = 14; // "Repeat check: " is the longest label

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const row = (label, text) => `  ${`${label}:`.padEnd(LABEL)}${text}`;

/** 12s, 3m 12s, 1h 4m. */
export function formatDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

function firstLine(r) {
  if (r.outcome === 'stopped') return `Stopped: ${r.stoppedMessage}`;
  if (r.outcome === 'interrupted') {
    if (r.interruptedDuring === 'repeats') return `Stopped during the repeat check, after ${formatDuration(r.elapsedMs)}.`;
    if (r.interruptedDuring === 'files') return `Stopped during the fine-tuning lookup and downloads, after ${formatDuration(r.elapsedMs)}.`;
    return `Stopped after ${r.ok + r.failed} of ${r.prompts} prompts (${formatDuration(r.elapsedMs)}).`;
  }
  return `Done in ${formatDuration(r.elapsedMs)}.`;
}

function answersRow(r) {
  const parts = [`${r.ok} ok`, `${r.failed} failed`, `${r.skipped} skipped`];
  if (r.missing > 0) parts.push(`${r.missing} not sent yet`);
  return row('Answers', `${parts.join(', ')} -> ${printable(r.outDir, 200)}/answers.jsonl`);
}

function repeatRow(rs) {
  const notDone = rs.requested - rs.ok;
  return row('Repeat check', `${rs.identical_output} of ${rs.ok} answers identical on re-ask${notDone > 0 ? ` (${plural(notDone, 'repeat')} not done; run again to retry)` : ''}.`);
}

function jobRow(r) {
  if (r.skipFiles) return row('Job', 'not looked up (--skip-files)');
  const ft = r.fineTune;
  if (!ft) return null;
  if (ft.job_found) return row('Job', `found ${printable(ft.job_id, 80)} -> fine-tune-job.json`);
  if (ft.error) return row('Job', `couldn't look it up (${printable(String(ft.error.status ?? ft.error.type ?? 'error'), 40)}; see the warning above)`);
  return row('Job', 'not found (see the warning above)');
}

/** "training refused, validation saved, result saved", with a count when a kind repeats. */
function filesRow(r) {
  const files = r.skipFiles ? [] : (r.fineTune?.files ?? []);
  if (files.length === 0) return null;
  const counts = new Map();
  for (const f of files) {
    const key = `${f.kind} ${f.status}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return row('Files', [...counts].map(([key, n]) => (n > 1 ? `${key} (${n})` : key)).join(', '));
}

function nextSteps(r) {
  const steps = [];
  if (r.outcome === 'stopped') {
    const n = r.ok + r.failed;
    const kept = n === 0 ? 'No answers were saved yet.' : `The ${plural(n, 'answer')} saved so far ${n === 1 ? 'is' : 'are'} kept.`;
    steps.push(`Fix the problem and run the same command again to continue. ${kept}`);
    return steps;
  }
  if (r.outcome === 'interrupted') steps.push('Run the same command again to continue.');
  if (r.failed > 0) steps.push(`${plural(r.failed, 'prompt')} failed (see answers.jsonl, status "failed"). Run the same command again to retry ${r.failed === 1 ? 'it' : 'them'}.`);
  if (r.outcome === 'finished') {
    steps.push('Keep this folder and your own training JSONL somewhere safe.');
    steps.push(`Want to know if a model you own can replace this fine-tune? Free parity check: ${PARITY_URL}`);
  }
  return steps;
}

/**
 * @param {object} r the `summary` from record() in src/run.js
 * @returns {string} lines joined with "\n", no trailing newline
 */
export function formatSummary(r) {
  const lines = [firstLine(r), answersRow(r)];
  if (r.repeat) lines.push(repeatRow(r.repeat));
  for (const line of [jobRow(r), filesRow(r)]) if (line) lines.push(line);
  if (r.trainingWarning) lines.push(r.trainingWarning);
  const steps = nextSteps(r);
  if (steps.length > 0) lines.push('Next:', ...steps.map((s) => `  - ${s}`));
  return lines.join('\n');
}
