// manifest.json (FORMAT.md, "manifest.json"). This file reads an existing
// manifest for the resume checks (FIN-13); writing it is FIN-14.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FORMAT_ID } from './record.js';
import { ResumeError } from './resume.js';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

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
