// Build the exact Chat Completions body sent to OpenAI for each prompt. This
// body is also saved verbatim as `request` in the answer record.
// See FORMAT.md ("What's in request", step 3). Pure: no I/O.
//
// Every field from the prompt line passes through unchanged, except the
// overrides below. In particular, no token limit is ever added: the line's own
// max_tokens / max_completion_tokens are sent as they are (see BASE-0002).
// `n` other than 1 is rejected earlier, when the prompts file is read.

const MAX_SHOWN_MODELS = 3;
const MAX_MODEL_ID_LENGTH = 80;

/**
 * @param {{ body: object }} prompt from loadPrompts (never modified)
 * @param {{ model: string, temperatureMode: 'zero' | 'keep', seed: number | null, logprobs: boolean }} config
 * @returns {{ body: object, notes: { lineModel?: unknown, streamForced: boolean } }}
 *   lineModel: the line's own `model` when it differs from --model.
 */
export function buildRequest(prompt, config) {
  const body = structuredClone(prompt.body);
  const notes = { streamForced: body.stream === true };
  if (body.model !== undefined && body.model !== config.model) notes.lineModel = body.model;

  body.model = config.model;
  if (config.temperatureMode === 'zero') {
    body.temperature = 0;
    delete body.top_p;
  }
  if (config.seed !== null) body.seed = config.seed;
  if (config.logprobs) {
    body.logprobs = true;
    body.top_logprobs = 5;
  }
  body.stream = false;
  delete body.stream_options;

  return { body, notes };
}

/** A line's `model` value, safe and short enough to show in a warning. */
function showModel(value) {
  if (typeof value !== 'string') return 'a non-string value';
  return value.length > MAX_MODEL_ID_LENGTH ? `${value.slice(0, MAX_MODEL_ID_LENGTH)}…` : value;
}

const plural = (n, one, many) => (n === 1 ? one : many);

/**
 * Build every request and collect warnings, each reported once with a count.
 * Warnings name model ids (not prompt text) so a wrong --model is visible.
 * @returns {{ requests: Array<{ prompt: object, body: object }>, warnings: string[] }}
 */
export function buildRequests(prompts, config) {
  const requests = [];
  const lineModels = new Map(); // shown id -> count
  let otherModel = 0;
  let streamed = 0;

  for (const prompt of prompts) {
    const { body, notes } = buildRequest(prompt, config);
    requests.push({ prompt, body });
    if ('lineModel' in notes) {
      otherModel++;
      const shown = showModel(notes.lineModel);
      lineModels.set(shown, (lineModels.get(shown) ?? 0) + 1);
    }
    if (notes.streamForced) streamed++;
  }

  const warnings = [];
  if (otherModel > 0) {
    // Most common first; ties keep first-seen order (Map order, stable sort).
    const ids = [...lineModels.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
    const shown = ids.slice(0, MAX_SHOWN_MODELS).join(', ');
    const rest = ids.length - MAX_SHOWN_MODELS;
    const list = rest > 0 ? `${shown} and ${rest} ${plural(rest, 'other', 'others')}` : shown;
    warnings.push(`${otherModel} ${plural(otherModel, 'prompt sets', 'prompts set')} "model" to something else (${list}); --model ${config.model} is used for all of them.`);
  }
  if (streamed > 0) {
    warnings.push(`${streamed} ${plural(streamed, 'prompt has', 'prompts have')} "stream": true; ${plural(streamed, 'it is', 'they are')} sent with "stream": false (streaming doesn't change the answer).`);
  }
  return { requests, warnings };
}
