// Errors that stop the whole run, and key redaction. See BASE-0004.

/**
 * A problem retrying can't fix (bad key, no credit, missing model...). The
 * runner stops the run and writes the summary. `message` is safe to print:
 * it contains no key, and any text from OpenAI in it went through printable().
 * `error` is the answer-record error object (FORMAT.md, "error"), or null when
 * no request was made (host guard).
 */
export class FatalApiError extends Error {
  constructor(message, error = null) {
    super(message);
    this.name = 'FatalApiError';
    this.error = error;
  }
}

const KEY_PATTERN = /sk-[A-Za-z0-9_-]{8,}/g;

/**
 * Replace every occurrence of the given secrets, and anything that looks like
 * an OpenAI key, with "sk-***".
 * @param {string} text
 * @param {string[]} [secrets] exact values to remove (the API key)
 */
export function redact(text, secrets = []) {
  let out = String(text);
  for (const s of secrets) if (s) out = out.split(s).join('sk-***');
  return out.replace(KEY_PATTERN, 'sk-***');
}

/**
 * A request gave up while waiting to retry, because the run is stopping
 * (fatal error elsewhere, or Ctrl-C). Nothing went wrong with the prompt
 * itself, so no record is written and a later run sends it again.
 */
export class AbortedError extends Error {
  constructor() {
    super('Stopped while waiting to retry.');
    this.name = 'AbortedError';
  }
}

/**
 * Reading a download's body failed after the headers arrived (FIN-17).
 * `error` is a fineport error object (FORMAT.md, "error"): type "timeout"
 * when the body stalled longer than the timeout, "network_error" when the
 * connection dropped.
 */
export class StreamError extends Error {
  constructor(error) {
    super(error.message);
    this.name = 'StreamError';
    this.error = error;
  }
}
