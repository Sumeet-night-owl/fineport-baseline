// A local fake of the OpenAI endpoints fineport-baseline calls. Every test
// creates its own mock with createMock({...}) and closes it afterwards, so no
// state leaks between tests. Point the CLI at it with
//   FINEPORT_TEST_BASE_URL=<mock.baseUrl>
// (never OPENAI_BASE_URL; see the conventions in the FIN-5 ticket).
//
// Error bodies use OpenAI's usual shape { error: { message, type, param, code } }.
// Sources, checked 2026-11-24:
// - 401 wrong key: type "invalid_request_error", code "invalid_api_key"; the
//   message echoes a masked key. help.openai.com/en/articles/6882433 and
//   community.openai.com/t/authenticationerror-error-code-401/766947
// - 401 no key: "You didn't provide an API key...", code null (community reports).
// - 429 quota: type and code both "insufficient_quota".
//   help.openai.com/en/articles/6614457, community.openai.com/t/537730
// - 429 rate limit: type "requests" (or "tokens"), code "rate_limit_exceeded",
//   message "Rate limit reached for <model> ...". Seen in community logs, not in
//   the reference. OpenAI's rate-limit guide also lists type "rate_limit_error"
//   with code "slow_down"; the client must not depend on either type value.
// - 400 file download refused: "Not allowed to download files of purpose:
//   fine-tune", type "invalid_request_error". community.openai.com/t/11952
// - Live check 2026-12-01 (FIN-25): a restricted key gets 401 "Missing
//   scopes: ..." with code null; a free account's training-file download
//   gets 400 "...downloading of fine-tune training files is disabled for free
//   accounts."; a deleted file gets 404 "No such File object: <id>"; a daily
//   rate limit is a 429 with type "requests", code "rate_limit_exceeded".
// - 500/503: from memory of real responses, not verified.
import http from 'node:http';

export const MOCK_MODEL = 'ft:gpt-4o-mini-2024-07-18:acme::abc123';
const BASE_MODEL = 'gpt-4o-mini-2024-07-18';

const err = (message, type, code = null, param = null) => ({ error: { message, type, param, code } });

/** Text of the last user message (string content or an array of text parts). */
function lastUserText(messages) {
  const msg = [...messages].reverse().find((m) => m?.role === 'user');
  if (!msg) return '';
  if (typeof msg.content === 'string') return msg.content;
  if (Array.isArray(msg.content)) return msg.content.map((p) => p?.text ?? '').join('');
  return '';
}

function seedFiles(namePrefix = '') {
  const training = '{"messages":[{"role":"user","content":"hi"},{"role":"assistant","content":"hello"}]}\n'.repeat(3);
  const validation = '{"messages":[{"role":"user","content":"yo"},{"role":"assistant","content":"hey"}]}\n';
  const result = 'step,train_loss,train_accuracy\n1,1.25,0.5\n2,0.75,0.75\n';
  const rows = [
    ['file-train1', 'train.jsonl', 'fine-tune', training],
    ['file-valid1', 'valid.jsonl', 'fine-tune', validation],
    ['file-result1', 'step_metrics.csv', 'fine-tune-results', result],
  ];
  return new Map(rows.map(([id, filename, purpose, content]) => [id, {
    meta: { id, object: 'file', bytes: Buffer.byteLength(content), created_at: 1716000000, filename: `${namePrefix}${filename}`, purpose, status: 'processed' },
    content,
  }]));
}

function seedJobs({ model, jobPage, jobsPerPage, noJob, noJobs, extraJobs }) {
  if (noJobs) return [...extraJobs];
  const target = (jobPage - 1) * jobsPerPage + 3; // index of our job in the newest-first list
  const count = jobPage * jobsPerPage + 5; // always at least one page after it
  return Array.from({ length: count }, (_, i) => {
    const mine = !noJob && i === target;
    return {
      id: mine ? 'ftjob-abc123' : `ftjob-other${String(i).padStart(3, '0')}`,
      object: 'fine_tuning.job',
      created_at: 1716000000 - i * 3600,
      finished_at: 1716000000 - i * 3600 + 1800,
      model: BASE_MODEL,
      fine_tuned_model: mine ? model : `ft:${BASE_MODEL}:acme::other${i}`,
      organization_id: 'org-mock',
      status: 'succeeded',
      hyperparameters: { n_epochs: 3, batch_size: 1, learning_rate_multiplier: 1.8 },
      training_file: mine ? 'file-train1' : `file-othertrain${i}`,
      validation_file: mine ? 'file-valid1' : null,
      result_files: mine ? ['file-result1'] : [],
      trained_tokens: 12345,
      seed: 42,
      error: null,
    };
  }).concat(extraJobs);
}

/**
 * Start a mock on a random localhost port.
 * @returns {Promise<{ url: string, baseUrl: string, requests: object[], maxInFlight: number, close(): Promise<void> }>}
 */
export async function createMock(options = {}) {
  const o = {
    model: MOCK_MODEL, rateLimitTimes: 0, serverErrorTimes: 0, badRequestMarker: null,
    insufficientQuota: false, unauthorized: false, slowMs: 0,
    jobPage: 1, jobsPerPage: 20, noJob: false, jobsForbidden: false,
    refuseDownloadIds: [], dropConnectionOnDownload: null, script: [], changingAnswerMarker: null, expectKey: null, answerMarker: null, filesPerPage: Infinity,
    // restrictedKey: a key that may call chat but gets 401 "Missing scopes" on
    // /fine_tuning and /files, like a restricted OpenAI key (FIN-25).
    restrictedKey: null,
    // inventory (FIN-28): jobsPageSize caps a jobs page below the requested
    // limit (to test paging without hundreds of jobs); noJobs serves no jobs
    // at all; extraJobs are appended to the seeded ones; extraModels are
    // added to GET /models; modelsMissingScope / filesMissingScope answer
    // that endpoint with 401 "Missing scopes" for every key; fileNamePrefix
    // is put in front of every seeded filename.
    jobsPageSize: 100, noJobs: false, extraJobs: [], extraModels: [], modelsMissingScope: false, filesMissingScope: false, fileNamePrefix: '',
    ...options,
  };
  // Scripted responses, served in order to matching requests before the
  // normal behaviour. Each: { path = '/v1/chat/completions', status = 200,
  // json?, text?, headers?, delayMs?, drop?, stall? }. drop closes the
  // connection without a response; stall sends the headers and `text`, then
  // never finishes the body.
  const script = o.script.map((s) => ({ path: '/v1/chat/completions', status: 200, ...s }));
  const jobs = seedJobs(o);
  const files = seedFiles(o.fileNamePrefix);
  const requests = [];
  const timers = new Set();
  let inFlight = 0, maxInFlight = 0, chatCalls = 0, completionId = 0, uploads = 0;

  const sleep = (ms) => new Promise((resolve) => {
    const t = setTimeout(() => { timers.delete(t); resolve(); }, ms);
    timers.add(t);
  });

  const send = (res, status, body, headers = {}) => {
    if (res.destroyed) return;
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };

  const askedTimes = new Map(); // prompt text -> times asked (changingAnswerMarker)
  function chatCompletion(body) {
    const text = lastUserText(body.messages);
    let label = `L${text.length}`;
    // A prompt containing changingAnswerMarker gets a different answer each
    // time it's asked, like a model that disagrees with itself (FIN-26).
    if (o.changingAnswerMarker && text.includes(o.changingAnswerMarker)) {
      const times = (askedTimes.get(text) ?? 0) + 1;
      askedTimes.set(text, times);
      label += `-v${times}`;
    }
    // answerMarker: a distinctive string in every answer, so tests can prove
    // answer text never reaches the terminal (FIN-15).
    const content = JSON.stringify(o.answerMarker ? { label, note: o.answerMarker } : { label });
    const promptTokens = JSON.stringify(body.messages).length >> 2;
    const completionTokens = content.length >> 2;
    const logprobs = body.logprobs
      ? { content: [{ token: content, logprob: 0, bytes: [...Buffer.from(content)], top_logprobs: [] }], refusal: null }
      : null;
    return {
      id: `chatcmpl-mock${++completionId}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content, refusal: null }, logprobs, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens,
        prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 0 },
      },
      system_fingerprint: 'fp_mock',
    };
  }

  async function chat(res, body) {
    chatCalls++;
    if (o.insufficientQuota) {
      return send(res, 429, err('You exceeded your current quota, please check your plan and billing details.', 'insufficient_quota', 'insufficient_quota'));
    }
    if (chatCalls <= o.rateLimitTimes) {
      return send(res, 429, err(`Rate limit reached for ${o.model} in organization org-mock on requests per min (RPM): Limit 3, Used 3, Requested 1. Please try again in 0s.`, 'requests', 'rate_limit_exceeded'), { 'retry-after': '0' });
    }
    if (chatCalls <= o.rateLimitTimes + o.serverErrorTimes) {
      return chatCalls % 2
        ? send(res, 500, err('The server had an error while processing your request. Sorry about that!', 'server_error'))
        : send(res, 503, err('The engine is currently overloaded, please try again later.', 'server_error'));
    }
    if (!body || !Array.isArray(body.messages)) {
      return send(res, 400, err("Missing required parameter: 'messages'.", 'invalid_request_error', 'missing_required_parameter', 'messages'));
    }
    if (o.badRequestMarker && lastUserText(body.messages).includes(o.badRequestMarker)) {
      return send(res, 400, err('Invalid request (mock badRequestMarker).', 'invalid_request_error', null, 'messages'));
    }
    if (body.model !== o.model) {
      return send(res, 404, err(`The model \`${body.model}\` does not exist or you do not have access to it.`, 'invalid_request_error', 'model_not_found'));
    }
    send(res, 200, chatCompletion(body));
  }

  function listJobs(res, query) {
    if (o.jobsForbidden) {
      return send(res, 403, err('You have insufficient permissions for this operation. Missing scopes: api.fine_tuning.jobs.read.', 'invalid_request_error'));
    }
    const limit = Math.max(1, Math.min(100, o.jobsPageSize, Number(query.limit) || 20));
    const start = query.after ? jobs.findIndex((j) => j.id === query.after) + 1 : 0;
    const data = jobs.slice(start, start + limit);
    send(res, 200, { object: 'list', data, has_more: start + limit < jobs.length });
  }

  // GET /models: a few base models, every succeeded job's fine-tune, and extraModels.
  function listModels(res) {
    if (o.modelsMissingScope) {
      return send(res, 401, err('You have insufficient permissions for this operation. Missing scopes: api.model.read.', 'invalid_request_error'));
    }
    const base = ['gpt-4o-mini-2024-07-18', 'gpt-4.1-2025-04-14'].map((id) => ({ id, object: 'model', created: 1715000000, owned_by: 'system' }));
    const tuned = jobs.filter((j) => j.status === 'succeeded' && j.fine_tuned_model)
      .map((j) => ({ id: j.fine_tuned_model, object: 'model', created: j.finished_at, owned_by: 'org-mock' }));
    const extra = o.extraModels.map((id, i) => ({ id, object: 'model', created: 1716500000 - i, owned_by: 'org-other' }));
    send(res, 200, { object: 'list', data: [...base, ...tuned, ...extra] });
  }

  function checkpoints(res, jobId) {
    const job = jobs.find((j) => j.id === jobId);
    if (!job) return send(res, 404, err(`No such fine-tuning job: ${jobId}`, 'invalid_request_error', null, 'fine_tuning_job_id'));
    const data = [3, 2].map((step) => ({
      object: 'fine_tuning.job.checkpoint', id: `ftckpt-${jobId}-${step}`, created_at: job.finished_at - (3 - step) * 60,
      fine_tuned_model_checkpoint: `${job.fine_tuned_model}:ckpt-step-${step}`, step_number: step,
      metrics: { step, train_loss: 0.5 / step, train_mean_token_accuracy: 0.9 }, fine_tuning_job_id: jobId,
    }));
    send(res, 200, { object: 'list', data, has_more: false, first_id: data[0].id, last_id: data.at(-1).id });
  }

  function fileContent(res, id) {
    const file = files.get(id);
    if (o.refuseDownloadIds.includes(id)) {
      return send(res, 400, err(`Not allowed to download files of purpose: ${file?.meta.purpose ?? 'fine-tune'}`, 'invalid_request_error'));
    }
    if (!file) return send(res, 404, err(`No such File object: ${id}`, 'invalid_request_error', null, 'id'));
    const bytes = Buffer.from(file.content);
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': bytes.length });
    if (id === o.dropConnectionOnDownload) {
      res.write(bytes.subarray(0, bytes.length >> 1), () => res.socket?.destroy());
      return;
    }
    res.end(bytes);
  }

  async function serveScripted(req, res, s) {
    if (s.delayMs) await sleep(s.delayMs);
    if (res.destroyed) return;
    if (s.drop) return req.socket.destroy();
    const isJson = s.json !== undefined;
    res.writeHead(s.status, { 'content-type': isJson ? 'application/json' : 'text/html', ...s.headers });
    const payload = isJson ? JSON.stringify(s.json) : (s.text ?? '');
    if (s.stall) return res.write(payload);
    res.end(payload);
  }

  async function route(req, res, url, body, rawBody) {
    const { pathname } = url;
    const query = Object.fromEntries(url.searchParams);
    if (!/^Bearer \S+/.test(req.headers.authorization ?? '')) {
      return send(res, 401, err("You didn't provide an API key. You need to provide your API key in an Authorization header using Bearer auth (i.e. Authorization: Bearer YOUR_KEY).", 'invalid_request_error'));
    }
    if (o.unauthorized) {
      const key = req.headers.authorization.slice(7);
      const masked = `${key.slice(0, 8)}${'*'.repeat(Math.max(0, key.length - 12))}${key.slice(-4)}`;
      return send(res, 401, err(`Incorrect API key provided: ${masked}. You can find your API key at https://platform.openai.com/account/api-keys.`, 'invalid_request_error', 'invalid_api_key'));
    }
    if (o.restrictedKey && req.headers.authorization === `Bearer ${o.restrictedKey}` && /^\/v1\/(fine_tuning|files)/.test(pathname)) {
      const scope = pathname.startsWith('/v1/files') ? 'api.files.read' : 'api.fine_tuning.jobs.read';
      // As the real API answered on 2026-12-01: 401, code null (FIN-25).
      return send(res, 401, err(`You have insufficient permissions for this operation. Missing scopes: ${scope}.`, 'invalid_request_error'));
    }
    if (o.filesMissingScope && pathname.startsWith('/v1/files')) {
      return send(res, 401, err('You have insufficient permissions for this operation. Missing scopes: api.files.read.', 'invalid_request_error'));
    }
    const scripted = script.findIndex((s) => s.path === pathname);
    if (scripted !== -1) return serveScripted(req, res, script.splice(scripted, 1)[0]);
    if (o.slowMs) await sleep(o.slowMs);
    let m;
    if (req.method === 'POST' && pathname === '/v1/chat/completions') return chat(res, body);
    if (req.method === 'GET' && pathname === '/v1/fine_tuning/jobs') return listJobs(res, query);
    if (req.method === 'GET' && pathname === '/v1/models') return listModels(res);
    if (req.method === 'GET' && (m = pathname.match(/^\/v1\/fine_tuning\/jobs\/([^/]+)\/checkpoints$/))) return checkpoints(res, m[1]);
    if (req.method === 'GET' && pathname === '/v1/files') {
      // Pages with `after` (the last file id), filesPerPage at a time.
      const all = [...files.values()].map((f) => f.meta).filter((f) => !query.purpose || f.purpose === query.purpose);
      const start = query.after ? all.findIndex((f) => f.id === query.after) + 1 : 0;
      const perPage = query.limit ? Math.max(1, Number(query.limit) || 1) : o.filesPerPage;
      const data = all.slice(start, start + perPage);
      return send(res, 200, { object: 'list', data, has_more: start + perPage < all.length });
    }
    if (req.method === 'POST' && pathname === '/v1/files') {
      // Multipart upload, parsed just enough for small text files.
      const purpose = /name="purpose"\r\n\r\n([^\r]*)/.exec(rawBody)?.[1];
      const filename = /filename="([^"]*)"/.exec(rawBody)?.[1] ?? 'upload';
      const content = /filename="[^"]*"\r\n(?:[^\r]*\r\n)*?\r\n([\s\S]*?)\r\n--/.exec(rawBody)?.[1] ?? '';
      if (!purpose) return send(res, 400, err("Missing required parameter: 'purpose'.", 'invalid_request_error', null, 'purpose'));
      const id = `file-upload${++uploads}`;
      const meta = { id, object: 'file', bytes: Buffer.byteLength(content), created_at: Math.floor(Date.now() / 1000), filename, purpose, status: 'processed' };
      files.set(id, { meta, content });
      return send(res, 200, meta);
    }
    if (req.method === 'DELETE' && (m = pathname.match(/^\/v1\/files\/([^/]+)$/))) {
      if (!files.delete(m[1])) return send(res, 404, err(`No such File object: ${m[1]}`, 'invalid_request_error', null, 'id'));
      return send(res, 200, { id: m[1], object: 'file', deleted: true });
    }
    if (req.method === 'GET' && (m = pathname.match(/^\/v1\/files\/([^/]+)\/content$/))) return fileContent(res, m[1]);
    if (req.method === 'GET' && (m = pathname.match(/^\/v1\/files\/([^/]+)$/))) {
      const file = files.get(m[1]);
      return file ? send(res, 200, file.meta) : send(res, 404, err(`No such File object: ${m[1]}`, 'invalid_request_error', null, 'id'));
    }
    send(res, 404, err(`Invalid URL (${req.method} ${pathname})`, 'invalid_request_error'));
  }

  const server = http.createServer(async (req, res) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    res.on('close', () => inFlight--);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
    const url = new URL(req.url, 'http://mock');
    const { authorization, ...headers } = req.headers;
    // The key itself is never stored. With expectKey, authIsKey records
    // whether the Authorization header was exactly "Bearer <expectKey>".
    const authIsKey = o.expectKey === null ? undefined : authorization === `Bearer ${o.expectKey}`;
    requests.push({ at: Date.now(), method: req.method, path: url.pathname, rawUrl: req.url, query: Object.fromEntries(url.searchParams), headers, hasAuth: authorization !== undefined, authIsKey, rawBody: raw, body });
    const multipart = String(req.headers['content-type'] ?? '').startsWith('multipart/');
    if (raw && body === null && !multipart) return send(res, 400, err('We could not parse the JSON body of your request.', 'invalid_request_error'));
    route(req, res, url, body, raw).catch((e) => send(res, 500, err(`mock crashed: ${e.message}`, 'server_error')));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;

  return {
    url,
    baseUrl: `${url}/v1`,
    requests,
    get maxInFlight() { return maxInFlight; },
    /** Ids of the files the mock holds now (uploads included, deletions removed). */
    fileIds: () => [...files.keys()],
    async close() {
      for (const t of timers) clearTimeout(t);
      timers.clear();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
