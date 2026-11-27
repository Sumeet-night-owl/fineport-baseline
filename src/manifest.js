// manifest.json (FORMAT.md, "manifest.json"): read for the resume checks
// (FIN-13), and written when a run starts and again when it ends (FIN-14).
// It's only written once a run has really started, so a refused or invalid
// run never replaces the record of the runs that happened.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { arch, platform } from 'node:os';
import { FORMAT_ID } from './record.js';
import { ResumeError } from './resume.js';
import { writeAtomic } from './atomic-write.js';
import { VERSION } from './version.js';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * The manifest for this run, keeping the earlier runs from `previous`.
 * Pure. Field names and order follow FORMAT.md's manifest table.
 * @param {object} p
 * @param {object | null} p.previous the existing manifest, or null
 * @param {object} p.config from parseConfig
 * @param {string | null} p.systemPromptSha256
 * @param {{ sha256: string, lines: number }} p.promptsFile
 * @param {{ sha256: string, records: number }} p.answersFile
 * @param {{ ok: number, failed: number }} p.totals records in answers.jsonl for the current prompts
 * @param {object | null} [p.repeat] the repeat-sample summary (FIN-26), or null
 * @param {object | null} [p.fineTune] the fine-tuning lookup block (FIN-16), or null
 * @param {{ started_at: string, finished_at: string | null, interrupted: boolean, stopped_reason: string | null,
 *   counts: { ok: number, failed: number, skipped_resumed: number } }} p.run this run's entry
 */
export function buildManifest({ previous, config, systemPromptSha256, promptsFile, answersFile, totals, run, repeat = null, fineTune = null }) {
  const earlier = Array.isArray(previous?.runs) ? previous.runs : [];
  return {
    format: FORMAT_ID,
    tool: { name: 'fineport-baseline', version: VERSION },
    node_version: process.version,
    platform: `${platform()}-${arch()}`,
    model: config.model,
    base_url_host: new URL(config.baseUrl).hostname,
    settings: {
      temperature_mode: config.temperatureMode,
      max_completion_tokens: null,
      seed: config.seed,
      logprobs: config.logprobs,
      concurrency: config.concurrency,
      max_retries: config.maxRetries,
      timeout_sec: Math.round(config.timeoutMs / 1000),
      max_wait_sec: Math.round(config.maxWaitMs / 1000),
      repeat: config.repeat,
      skip_files: config.skipFiles,
      system_prompt_file: config.systemPromptPath,
      system_prompt_sha256: systemPromptSha256,
    },
    prompts_file: { path: config.promptsPath, sha256: promptsFile.sha256, lines: promptsFile.lines },
    answers_file: { sha256: answersFile.sha256, records: answersFile.records },
    counts: { ok: totals.ok, failed: totals.failed, skipped_resumed: run.counts.skipped_resumed },
    // null until a lookup has run in this folder; then the latest result
    // (or the earlier one, when this run skipped or stopped before it).
    fine_tune: fineTune,
    repeat,
    started_at: typeof previous?.started_at === 'string' ? previous.started_at : run.started_at,
    finished_at: run.finished_at,
    runs: [...earlier, run],
  };
}

/** Write manifest.json atomically (mode 0600), pretty-printed with 2 spaces. */
export async function writeManifest(outDir, manifest) {
  await writeAtomic(join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
}

/**
 * @param {string} outDir
 * @param {string} [label] how to name the folder in messages (the --out value)
 * @returns {Promise<object | null>} null when there is no manifest yet
 * @throws {ResumeError} if it exists but can't be read or isn't v1
 */
export async function readManifest(outDir, label = outDir) {
  let text;
  try {
    text = await readFile(join(outDir, 'manifest.json'), 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw new ResumeError(`Can't resume in ${label}: manifest.json can't be read (${e.code ?? 'error'}). Fix or move it, or use a new --out folder.`);
  }
  let manifest;
  try { manifest = JSON.parse(text); } catch { manifest = undefined; }
  if (!isObject(manifest)) {
    throw new ResumeError(`Can't resume in ${label}: manifest.json isn't valid JSON. Fix or move it, or use a new --out folder.`);
  }
  if (manifest.format !== FORMAT_ID) {
    throw new ResumeError(`Can't resume in ${label}: manifest.json isn't a ${FORMAT_ID} manifest. Use a new --out folder.`);
  }
  if (typeof manifest.model !== 'string' || !isObject(manifest.settings)) {
    throw new ResumeError(`Can't resume in ${label}: manifest.json is missing "model" or "settings". Fix or move it, or use a new --out folder.`);
  }
  return manifest;
}
