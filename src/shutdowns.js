// When each fine-tunable base model shuts down (FIN-28). Keyed on the base
// model the fine-tuning job names (job.model), or the <base> part of an ft: id
// when the job isn't visible (see src/inventory.js). Nothing else is used to
// guess a date.
//
// Source: OpenAI's deprecations page, https://developers.openai.com/docs/deprecations,
// checked 2026-12-06. It says: "Fine-tuned versions of the models listed above
// follow the same shutdown schedule as their underlying base models."
// Re-check it before every release: OpenAI has moved dates before.

export const SHUTDOWNS_CHECKED = '2026-12-06';
export const SHUTDOWNS_SOURCE = 'https://developers.openai.com/docs/deprecations';

/** Exact base model ids. */
const EXACT = new Map([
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
  // The page lists "ft-o4-mini-2025-04-16" (reinforcement fine-tuning).
  ['o4-mini-2025-04-16', '2026-10-23'],
  ['babbage-002', '2026-09-28'],
  ['davinci-002', '2026-09-28'],
]);

/** Families, for snapshots the page doesn't list one by one (checked after EXACT). */
const PREFIXES = [
  ['gpt-4.1-nano-', '2026-10-23'],
  // The page lists gpt-3.5-turbo and -0125 (2026-10-23) and -1106 (2026-09-28);
  // older snapshots aren't listed, but none can be served after the family's removal.
  ['gpt-3.5-turbo-', '2026-10-23'],
];

const DAY_MS = 86_400_000;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const utcMs = (date) => Date.parse(`${date}T00:00:00Z`);

/** The shutdown date for a base model id, or null when the table doesn't list it. */
export function shutdownDate(baseModel) {
  if (typeof baseModel !== 'string' || baseModel === '') return null;
  if (EXACT.has(baseModel)) return EXACT.get(baseModel);
  return PREFIXES.find(([prefix]) => baseModel.startsWith(prefix))?.[1] ?? null;
}

/**
 * @param {string | null} baseModel
 * @param {string} today YYYY-MM-DD (UTC)
 * @returns {{ date: string | null, status: 'scheduled' | 'shut_down' | 'unknown', daysLeft: number | null }}
 *   On the shutdown day itself the model is still `scheduled` with 0 days left;
 *   from the next day on it's `shut_down` (daysLeft 0).
 */
export function shutdownFor(baseModel, today) {
  if (!ISO_DATE.test(today)) throw new TypeError(`today must be YYYY-MM-DD, got ${today}`);
  const date = shutdownDate(baseModel);
  if (date === null) return { date: null, status: 'unknown', daysLeft: null };
  const days = Math.round((utcMs(date) - utcMs(today)) / DAY_MS);
  return days < 0 ? { date, status: 'shut_down', daysLeft: 0 } : { date, status: 'scheduled', daysLeft: days };
}
