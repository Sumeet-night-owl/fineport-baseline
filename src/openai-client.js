// HTTP client for the OpenAI API: retries, timeouts, fatal errors and key
// redaction. Which errors stop the run, which are retried and which fail one
// request: see BASE-0004. Error objects follow FORMAT.md ("error").
//
// The API key lives only in this closure. It is never logged, and every error
// message, and every error response body, has it redacted before it leaves.
// The client never logs request bodies either; logging is the runner's job.
import { VERSION } from './version.js';
import { FatalApiError, AbortedError, StreamError, redact } from './errors.js';
import { printable } from './printable.js';

/** error.code values that mean the account is out of credit or over a spend limit (BASE-0004). */
export const BILLING_CODES = Object.freeze([
  'insufficient_quota',
  'credit_balance_exhausted',
  'organization_usage_limit_exceeded',
  'organization_spend_limit_exceeded',
  'project_spend_limit_exceeded',
]);
const BILLING = new Set(BILLING_CODES);

/** HTTP statuses retried with backoff. 409 is a lock timeout in OpenAI's SDKs. */
export const RETRY_STATUSES = Object.freeze([408, 409, 429, 500, 502, 503, 504]);
const RETRY = new Set(RETRY_STATUSES);

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const MAX_BACKOFF_MS = 60_000;
const MAX_SHOWN_MESSAGE = 300;

/** setTimeout that ends early (rejecting with AbortedError) when `signal` aborts. */
function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    function onAbort() { clearTimeout(timer); reject(new AbortedError()); }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Wait `ms`, giving up with AbortedError as soon as `signal` aborts. Works for
 * an injected sleep that ignores the signal, too.
 */
function waitFor(sleep, ms, signal) {
  if (!signal) return sleep(ms);
  if (signal.aborted) return Promise.reject(new AbortedError());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new AbortedError());
    signal.addEventListener('abort', onAbort, { once: true });
    sleep(ms, signal).then(
      () => { signal.removeEventListener('abort', onAbort); resolve(); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}

/**
 * Rate limits are per endpoint, so a pause on chat doesn't hold up file
 * downloads: "/chat/completions" -> "chat", "/files/x/content" -> "files".
 */
const endpointGroup = (path) => path.split(/[/?]/)[1] ?? '';
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Where the key may be sent: OpenAI over https (api.openai.com or a regional
 * *.api.openai.com, e.g. eu.api.openai.com), or localhost for tests.
 * Returns the hostname to refuse, or null when the URL is allowed.
 */
function refusedHost(baseUrl) {
  let url;
  try { url = new URL(baseUrl); } catch { return String(baseUrl); }
  const host = url.hostname;
  if (LOCAL_HOSTS.has(host) && (url.protocol === 'http:' || url.protocol === 'https:')) return null;
  const openai = host === 'api.openai.com' || host.endsWith('.api.openai.com');
  return openai && url.protocol === 'https:' ? null : `${url.protocol}//${host}`;
}

const RETRY_AFTER_SECONDS = /^\d+(\.\d+)?$/;
// IMF-fixdate, the HTTP-date form RFC 9110 requires senders to use.
const HTTP_DATE = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/**
 * The wait the server asked for, in ms, or null if it asked for none.
 * `retry-after` is seconds (what OpenAI documents) or an HTTP date;
 * `retry-after-ms` is undocumented but read by OpenAI's SDKs. When both are
 * present the longer one wins. Anything unparseable counts as absent, so
 * normal backoff applies.
 */
export function serverWaitMs(headers, now = Date.now()) {
  const waits = [];
  const after = headers.get('retry-after')?.trim();
  if (after && RETRY_AFTER_SECONDS.test(after)) waits.push(Number(after) * 1000);
  else if (after && HTTP_DATE.test(after)) {
    const at = Date.parse(after);
    if (!Number.isNaN(at)) waits.push(Math.max(0, at - now));
  }
  const afterMs = headers.get('retry-after-ms')?.trim();
  if (afterMs && RETRY_AFTER_SECONDS.test(afterMs)) waits.push(Number(afterMs));
  return waits.length === 0 ? null : Math.ceil(Math.max(...waits));
}

/**
 * @param {object} options
 * @param {string} options.baseUrl e.g. https://api.openai.com/v1
 * @param {string} options.apiKey
 * @param {Record<string, string>} [options.headers] OpenAI-Organization / OpenAI-Project
 * @param {number} options.timeoutMs per attempt
 * @param {number} options.maxRetries retries after the first attempt
 * @param {number} options.maxWaitMs longest server-requested wait honoured (--max-wait)
 * @param {(ms: number) => Promise<void>} [options.sleep] injected in tests
 * @param {() => number} [options.random] injected in tests
 * @param {() => number} [options.now] clock in ms, injected in tests
 */
export function createClient({ baseUrl, apiKey, headers = {}, timeoutMs, maxRetries, maxWaitMs, sleep = defaultSleep, random = Math.random, now = Date.now }) {
  const refused = refusedHost(baseUrl);
  if (refused !== null) throw new FatalApiError(`Refusing to send your OpenAI key to ${printable(refused, 200)}.`);
  if (typeof apiKey !== 'string' || apiKey === '') throw new FatalApiError('No OpenAI API key was given.');
  const root = baseUrl.replace(/\/+$/, '');
  // Shared across every request from this client (all workers): when OpenAI
  // asks one request to wait, no request to that endpoint group is sent
  // before the wait ends. Group -> timestamp in ms.
  const pausedUntil = new Map();
  const clean = (text) => redact(text, [apiKey]);
  /** Text from OpenAI made safe for a terminal message. */
  const shown = (text) => printable(clean(text), MAX_SHOWN_MESSAGE);

  // Caller headers can't add a second Authorization (header names are case-insensitive).
  const extra = Object.fromEntries(Object.entries(headers).filter(([k]) => k.toLowerCase() !== 'authorization'));
  const baseHeaders = {
    ...extra,
    'User-Agent': `fineport-baseline/${VERSION}`,
    Accept: 'application/json',
    Authorization: `Bearer ${apiKey}`,
  };

  const fineportError = (type, status, message) => ({ source: 'fineport', type, status, code: null, message: clean(message) });

  function openaiError(status, json) {
    const e = isObject(json) && isObject(json.error) ? json.error : null;
    const message = typeof e?.message === 'string' && e.message !== ''
      ? e.message
      : `OpenAI returned HTTP ${status}${json === undefined ? ' with a body that isn\'t JSON' : ' with no error message'}.`;
    return {
      source: 'openai',
      type: typeof e?.type === 'string' ? e.type : null,
      status,
      code: typeof e?.code === 'string' ? e.code : null,
      message: clean(message),
    };
  }

  /** Throw if this error should stop the whole run (BASE-0004). */
  function checkFatal(error, { fatalStatuses, model, authFatal }) {
    const { status } = error;
    // 401 stops the run, except where the caller says otherwise: a restricted
    // key may be allowed to call chat but not to read fine-tuning jobs or
    // files, and OpenAI answers that with 401 "Missing scopes" (FIN-16).
    if (status === 401 && authFatal) {
      throw new FatalApiError('Your OpenAI key was rejected (401). Check OPENAI_API_KEY and run again.', error);
    }
    if (error.type === 'insufficient_quota' || BILLING.has(error.code)) {
      const which = error.code ?? error.type;
      throw new FatalApiError(`Your OpenAI account is out of credit or has reached a spend limit (${status} ${printable(which, 80)}): ${shown(error.message)} Add credit or raise the limit, then run again to resume.`, error);
    }
    if (model !== undefined && (status === 404 || error.code === 'model_not_found')) {
      throw new FatalApiError(`OpenAI can't find model ${typeof model === 'string' ? printable(model, 200) : '(not a string)'} or this key can't use it. Check --model.`, error);
    }
    if (fatalStatuses.includes(status)) {
      throw new FatalApiError(`OpenAI refused the request (${status}): ${shown(error.message)} Check that this key and project are allowed to use the model.`, error);
    }
  }

  /**
   * One attempt. Returns { res, json, text, latencyMs } for any HTTP response,
   * or { error } (source "fineport") when none arrived.
   */
  async function attempt(method, url, body, stream) {
    const controller = new AbortController();
    let timedOut = false;
    let timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    const started = Date.now();
    const noResponse = () => (timedOut
      ? fineportError('timeout', null, `OpenAI didn't respond within ${timeoutMs / 1000}s.`)
      : null);
    let res;
    try {
      res = await fetch(url, {
        method,
        headers: body === undefined ? baseHeaders : { ...baseHeaders, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (e) {
      clearTimeout(timer);
      const code = typeof e?.cause?.code === 'string' ? ` (${printable(e.cause.code, 40)})` : '';
      return { error: noResponse() ?? fineportError('network_error', null, `Couldn't reach OpenAI${code}.`) };
    }

    if (stream && res.ok) {
      // Headers are in. From here the timeout is an idle timeout: it runs only
      // while waiting for the next chunk, so a long download (or a slow disk)
      // is fine but a stalled connection fails. Read errors become a
      // StreamError carrying a fineport error object (FIN-17).
      clearTimeout(timer);
      let stalled = false;
      const reader = res.body.getReader();
      const failed = () => new StreamError(stalled
        ? fineportError('timeout', null, `The download stalled for more than ${timeoutMs / 1000}s.`)
        : fineportError('network_error', null, 'The connection to OpenAI dropped during the download.'));
      const body = new ReadableStream({
        async pull(c) {
          timer = setTimeout(() => { stalled = true; controller.abort(); }, timeoutMs);
          timer.unref?.();
          let chunk;
          try {
            chunk = await reader.read();
          } catch {
            c.error(failed());
            return;
          } finally {
            clearTimeout(timer);
          }
          // Node 18 can end a body cut off by the idle timeout as if it were
          // complete: once the timer has fired, the end is a stall, not success.
          if (stalled) c.error(failed());
          else if (chunk.done) c.close();
          else c.enqueue(chunk.value);
        },
        cancel(reason) {
          // The caller stopped reading (Ctrl-C, or a write error): end the download.
          clearTimeout(timer);
          controller.abort();
          return reader.cancel(reason).catch(() => {});
        },
      });
      return { res, stream: body, latencyMs: Date.now() - started };
    }

    let text;
    try {
      text = await res.text();
    } catch {
      clearTimeout(timer);
      return { error: noResponse() ?? fineportError('network_error', res.status, 'The connection to OpenAI dropped while reading the response.') };
    }
    clearTimeout(timer);
    const latencyMs = Date.now() - started;
    // Error bodies are redacted before parsing, so a key echoed anywhere in
    // them never reaches a record. Successful bodies are kept exactly.
    if (!res.ok) text = clean(text);
    let json;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { res, json, latencyMs };
  }

  /**
   * @returns {Promise<{ ok: boolean, status: number | null, body: object | null, stream?: ReadableStream,
   *   attempts: number, latencyMs: number | null, error: object | null }>}
   * @throws {FatalApiError}
   */
  async function request(method, path, { body, stream = false, fatalStatuses = [], authFatal = true, model, signal, onRetry } = {}) {
    const url = `${root}${path}`;
    const group = endpointGroup(path);
    for (let n = 0; ; n++) {
      const attempts = n + 1;
      const pause = (pausedUntil.get(group) ?? 0) - now();
      if (pause > 0) await waitFor(sleep, pause + random() * 1000, signal);
      const r = await attempt(method, url, body, stream);
      const failed = (error, extra = {}) => ({ ok: false, status: error.status, body: null, attempts, latencyMs: null, error, ...extra });

      let error;
      let wait = null;
      if (r.error) {
        error = r.error;
      } else if (r.res.ok) {
        if (stream) return { ok: true, status: r.res.status, body: null, stream: r.stream, attempts, latencyMs: r.latencyMs, error: null };
        if (!isObject(r.json)) {
          // A 2xx that isn't a JSON object can't be recorded; treat it like a server error.
          error = fineportError('invalid_response', r.res.status, `OpenAI returned HTTP ${r.res.status} with a body that isn't a JSON object.`);
        } else {
          return { ok: true, status: r.res.status, body: r.json, attempts, latencyMs: r.latencyMs, error: null };
        }
      } else {
        error = openaiError(r.res.status, r.json);
        checkFatal(error, { fatalStatuses, model, authFatal });
        const responseBody = isObject(r.json) ? r.json : null;
        if (!RETRY.has(r.res.status)) return failed(error, { body: responseBody, latencyMs: r.latencyMs });
        wait = serverWaitMs(r.res.headers, now());
        // A server wait pauses every request to this endpoint group, even when
        // this request has no retries left. A wait over --max-wait doesn't:
        // that prompt fails instead, and nothing waits that long.
        if (wait !== null && wait > 0 && wait <= maxWaitMs) {
          pausedUntil.set(group, Math.max(pausedUntil.get(group) ?? 0, now() + wait));
        }
        if (n >= maxRetries) return failed(error, { body: responseBody, latencyMs: r.latencyMs });
        if (wait !== null && wait > maxWaitMs) {
          const secs = Math.ceil(wait / 1000);
          return failed(fineportError('retry_wait_too_long', r.res.status, `OpenAI asked us to wait ${secs}s; re-run later to resume.`), { body: responseBody, latencyMs: r.latencyMs });
        }
      }
      if (n >= maxRetries) return failed(error);

      // Never earlier than the server asked; up to 1s of jitter keeps
      // parallel requests from retrying at the same instant.
      const jitter = random() * 1000;
      const serverAsked = wait !== null && wait > 0;
      const delay = serverAsked ? wait + jitter : Math.min(MAX_BACKOFF_MS, 1000 * 2 ** n) + jitter;
      onRetry?.({ attempt: attempts, waitMs: Math.round(delay), status: error.status, type: error.type });
      await waitFor(sleep, delay, signal);
    }
  }

  return {
    /**
     * POST /chat/completions. 403 and a missing model stop the run.
     * Every method takes { signal, onRetry }: `signal` aborting makes a
     * request that is waiting (to retry, or for a shared pause) give up with
     * AbortedError; a request already sent is never cut off. `onRetry` is
     * called before each retry wait with { attempt, waitMs, status, type }.
     */
    chat: (body, { signal, onRetry } = {}) => request('POST', '/chat/completions', { body, fatalStatuses: [403], model: body?.model, signal, onRetry }),
    /** GET a JSON resource. 403 is a normal failure unless listed in fatalStatuses. */
    // `authFatal: false` makes a 401 a normal failure (chat always keeps it fatal).
    getJson: (path, { fatalStatuses = [], authFatal = true, signal, onRetry } = {}) => request('GET', path, { fatalStatuses, authFatal, signal, onRetry }),
    /**
     * GET a download as a stream. Retried like getJson until the headers
     * arrive; once the body has started there are no retries, and a stall
     * longer than the timeout makes reading the stream fail. Read errors are
     * StreamError (type "timeout" or "network_error"). Cancelling the stream
     * ends the download.
     */
    getStream: (path, { fatalStatuses = [], authFatal = true, signal, onRetry } = {}) => request('GET', path, { stream: true, fatalStatuses, authFatal, signal, onRetry }),
  };
}
