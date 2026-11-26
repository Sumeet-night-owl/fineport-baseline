// Read the customer's prompts file (JSONL) into prompt objects, catching every
// mistake with line numbers before any API call is made. See FORMAT.md
// ("What's in request", "Prompt ids", "request_sha256").
//
// Error and warning messages refer to lines and ids only. They never include
// prompt text, not even a snippet of a broken line: terminal output ends up in
// logs and screenshots (FIN-5 conventions). That's also why JSON.parse's own
// message isn't passed through: newer Node versions quote part of the input.
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { basename } from 'node:path';
import { canonicalSha256 } from './canonical-json.js';
import { printable } from './printable.js';

const ROLES = new Set(['system', 'user', 'assistant', 'tool', 'developer']);
const MAX_ERRORS = 20;
const MAX_SHOWN_ID_LENGTH = 80;

export class PromptsFileError extends Error {
  constructor(errors, total) {
    const more = total > errors.length ? [`...and ${total - errors.length} more.`] : [];
    super([`Found ${total} problem${total === 1 ? '' : 's'} in the prompts file. Fix them and run again:`, ...errors.map((e) => `  ${e}`), ...more].join('\n'));
    this.name = 'PromptsFileError';
    this.errors = errors;
  }
}

class LineError extends Error {}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** "column 15" from a JSON.parse error, without quoting any of the input. */
function jsonErrorWhere(e) {
  const pos = /position (\d+)/.exec(e.message)?.[1];
  return pos === undefined ? '' : ` at column ${Number(pos) + 1}`;
}

function checkMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) throw new LineError('"messages" must be a non-empty array.');
  messages.forEach((m, i) => {
    const where = `messages[${i}]`;
    if (!isObject(m)) throw new LineError(`${where} must be an object with "role" and "content".`);
    if (!ROLES.has(m.role)) {
      const shown = typeof m.role === 'string' && m.role.length <= 20 ? ` "${printable(m.role)}"` : '';
      throw new LineError(`${where} has ${m.role === undefined ? 'no "role"' : `an unknown role${shown}`}. Use system, user, assistant, tool or developer.`);
    }
    const okContent = typeof m.content === 'string' || Array.isArray(m.content)
      // An assistant turn that only calls tools has no content (valid in the API).
      || (m.role === 'assistant' && m.content == null && Array.isArray(m.tool_calls));
    if (!okContent) throw new LineError(`${where} (${m.role}) needs a "content" string or array.`);
  });
}

/**
 * Turn one parsed line into { id?, body, reference, metadata, shape }.
 * `body` is what gets sent before fineport-baseline's overrides, and also what
 * request_sha256 hashes: id, metadata and a trailing assistant message removed.
 */
function toPrompt(value, systemPrompt) {
  if (!isObject(value)) throw new LineError('must be a JSON object, e.g. {"prompt": "..."} or {"messages": [...]}.');
  const { id, metadata = null, prompt, ...rest } = value;

  if (id !== undefined && id !== null && typeof id !== 'string' && typeof id !== 'number') throw new LineError('"id" must be a string or a number.');
  if (id === '') throw new LineError('"id" is empty. Remove it to get a content id, or give it a value.');
  if (metadata !== null && !isObject(metadata)) throw new LineError('"metadata" must be an object.');

  let body;
  if (prompt !== undefined) {
    if (rest.messages !== undefined) throw new LineError('has both "prompt" and "messages". Use one of them.');
    if (typeof prompt !== 'string' || prompt === '') throw new LineError('"prompt" must be a non-empty string.');
    const messages = systemPrompt === null ? [] : [{ role: 'system', content: systemPrompt }];
    body = { ...rest, messages: [...messages, { role: 'user', content: prompt }] };
  } else if (rest.messages !== undefined) {
    checkMessages(rest.messages);
    body = { ...rest, messages: [...rest.messages] };
  } else {
    throw new LineError('needs "messages" (a Chat Completions body) or "prompt" (text).');
  }

  // One answer per prompt is recorded. null means "unset" in request logs and
  // the API treats it as the default (1), so it's accepted and sent unchanged.
  if (body.n !== undefined && body.n !== null && body.n !== 1) {
    throw new LineError('"n" must be 1 or left out: only one answer per prompt is recorded.');
  }

  let reference = null;
  if (body.messages.at(-1).role === 'assistant') {
    reference = body.messages.pop();
    if (body.messages.length === 0) throw new LineError('has only an assistant message, so there is nothing to send.');
  }

  let requestSha256;
  try {
    requestSha256 = canonicalSha256(body);
  } catch {
    throw new LineError('contains text that can\'t be stored exactly (an unpaired \\u surrogate escape).');
  }

  return {
    id: id === undefined || id === null ? null : String(id),
    body, reference, metadata, requestSha256,
    simple: prompt !== undefined,
    usesDeveloper: body.messages.some((m) => m.role === 'developer'),
  };
}

/**
 * @param {string} path
 * @param {{ systemPrompt?: string | null }} [options] text of the --system file, or null
 * @returns {Promise<{ prompts: Array<{ id: string, line: number, body: object, reference: object | null,
 *   metadata: object | null, requestSha256: string }>, warnings: string[] }>}
 * @throws {PromptsFileError} listing up to 20 problems
 */
export async function loadPrompts(path, { systemPrompt = null } = {}) {
  const name = basename(path);
  const errors = [];
  let errorCount = 0;
  const fail = (line, msg) => {
    errorCount++;
    if (errors.length < MAX_ERRORS) errors.push(`${name} line ${line}: ${msg}`);
  };

  const parsed = [];
  const lines = createInterface({ input: createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity });
  let line = 0;
  for await (let text of lines) {
    line++;
    if (line === 1 && text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    if (text.trim() === '') continue;
    let value;
    try {
      value = JSON.parse(text);
    } catch (e) {
      fail(line, `invalid JSON${jsonErrorWhere(e)}. Each line must be one complete JSON object.`);
      continue;
    }
    try {
      parsed.push({ line, ...toPrompt(value, systemPrompt) });
    } catch (e) {
      if (!(e instanceof LineError)) throw e;
      fail(line, e.message);
    }
  }

  if (errorCount === 0 && parsed.length === 0) fail(line || 1, 'no prompts found. The file is empty or has only blank lines.');

  // Ids: explicit ones as given; otherwise h-<first 12 hex of request_sha256>,
  // with -2, -3... for identical content, in file order.
  const seenHash = new Map();
  const seenId = new Map();
  for (const p of parsed) {
    if (p.id === null) {
      const base = `h-${p.requestSha256.slice(0, 12)}`;
      const n = (seenHash.get(base) ?? 0) + 1;
      seenHash.set(base, n);
      p.id = n === 1 ? base : `${base}-${n}`;
    }
  }
  for (const p of parsed) {
    if (seenId.has(p.id)) fail(p.line, `duplicate id "${printable(p.id, MAX_SHOWN_ID_LENGTH)}" (also on line ${seenId.get(p.id)}). Ids must be unique.`);
    else seenId.set(p.id, p.line);
  }

  if (errorCount > 0) throw new PromptsFileError(errors, errorCount);

  const warnings = [];
  const simple = parsed.filter((p) => p.simple).length;
  if (simple > 0 && systemPrompt === null) {
    warnings.push('No --system file given; prompts are sent without a system prompt. Use the same system prompt your app uses.');
  }
  if (simple === 0 && systemPrompt !== null) {
    warnings.push('--system is only used for {"prompt": ...} lines, and this file has none. It was ignored.');
  }
  const withReference = parsed.filter((p) => p.reference !== null).length;
  if (withReference > parsed.length * 0.2) {
    warnings.push(`${withReference} of ${parsed.length} prompts end with an assistant message. These look like training examples. Real production prompts the model never trained on make a fairer test.`);
  }
  const developer = parsed.filter((p) => p.usesDeveloper).length;
  if (developer > 0) {
    warnings.push(`${developer} prompt${developer === 1 ? ' uses' : 's use'} the "developer" role. Fine-tuned GPT-4o/4.1 models may not accept it; it's sent unchanged, as your app sends it.`);
  }

  const prompts = parsed.map(({ id, line: l, body, reference, metadata, requestSha256 }) => ({ id, line: l, body, reference, metadata, requestSha256 }));
  return { prompts, warnings };
}

/**
 * Text of the --system file as sent: a UTF-8 BOM and one trailing newline
 * (which editors add automatically) are removed; nothing else is changed.
 */
export async function readSystemPrompt(path) {
  return (await readFile(path, 'utf8')).replace(/^\uFEFF/, '').replace(/\r?\n$/, '');
}
