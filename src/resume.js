// The six settings that block a resume (FORMAT.md, "Resuming into an
// existing folder"; BASE-0001). Pure: no I/O.
import { printable } from './printable.js';

/** A resume that must not happen. The bin prints the message and exits 2, sending nothing. */
export class ResumeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ResumeError';
  }
}

const show = (v) => (typeof v === 'string' ? printable(v, 200) : String(v));
const temperatureFlag = (mode) => (mode === 'keep' ? 'keep' : '0');

/**
 * @param {object} manifest from readManifest
 * @param {{ model: string, temperatureMode: 'zero' | 'keep', maxCompletionTokens: number | null,
 *   systemPromptSha256: string | null, seed: number | null, logprobs: boolean }} current
 * @param {string} label the --out value, for the message
 * @returns {string | null} the message for the first setting that differs, or null
 */
export function checkResume(manifest, current, label) {
  const s = manifest.settings;
  const fix = (flag) => `Re-run with the same ${flag}, or use a new --out folder.`;
  const stop = (what) => `Can't resume in ${label}: ${what}`;

  if (manifest.model !== current.model) {
    return stop(`--model was ${show(manifest.model)}, this run uses ${show(current.model)}. ${fix('--model')}`);
  }
  if (s.temperature_mode !== current.temperatureMode) {
    const was = s.temperature_mode === 'keep' || s.temperature_mode === 'zero' ? temperatureFlag(s.temperature_mode) : show(s.temperature_mode);
    return stop(`--temperature was ${was}, this run uses ${temperatureFlag(current.temperatureMode)}. ${fix('--temperature')}`);
  }
  if ((s.max_completion_tokens ?? null) !== current.maxCompletionTokens) {
    const was = s.max_completion_tokens == null ? 'not set' : show(s.max_completion_tokens);
    const now = current.maxCompletionTokens === null ? 'sets none' : `uses ${current.maxCompletionTokens}`;
    return stop(`the token limit was ${was}, this run ${now}. Use a new --out folder.`);
  }
  if ((s.system_prompt_sha256 ?? null) !== current.systemPromptSha256) {
    if (s.system_prompt_sha256 == null) return stop(`the last run had no --system file, this run has one. ${fix('--system')}`);
    if (current.systemPromptSha256 === null) return stop(`the last run used a --system file, this run has none. ${fix('--system')}`);
    return stop(`the --system file's content changed since the last run. ${fix('--system file content')}`);
  }
  if ((s.seed ?? null) !== current.seed) {
    const was = s.seed == null ? 'not set' : show(s.seed);
    const now = current.seed === null ? "doesn't set it" : `uses ${current.seed}`;
    return stop(`--seed was ${was}, this run ${now}. ${fix('--seed')}`);
  }
  if (Boolean(s.logprobs) !== current.logprobs) {
    return stop(`--logprobs was ${s.logprobs ? 'on' : 'off'}, this run turns it ${current.logprobs ? 'on' : 'off'}. ${fix('--logprobs')}`);
  }
  return null;
}
