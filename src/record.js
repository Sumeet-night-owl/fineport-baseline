// Turn one client result into an answer record (FORMAT.md, "Answer record").
// Pure: no I/O. Field order follows FORMAT.md's table.

export const FORMAT_ID = 'fineport.baseline.v1';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const stringOrNull = (v) => (typeof v === 'string' ? v : null);

/**
 * @param {{ id: string, line: number, requestSha256: string, reference: object | null, metadata: object | null }} prompt
 * @param {object} request the body sent (FIN-11)
 * @param {{ ok: boolean, body: object | null, attempts: number, latencyMs: number | null, error: object | null }} result from the client
 * @param {{ startedAt: Date, finishedAt: Date }} times
 */
export function buildRecord(prompt, request, result, { startedAt, finishedAt }) {
  const response = isObject(result.body) ? result.body : null;
  const ok = result.ok && response !== null;
  const choice = ok && Array.isArray(response.choices) && isObject(response.choices[0]) ? response.choices[0] : null;
  return {
    format: FORMAT_ID,
    id: prompt.id,
    request_sha256: prompt.requestSha256,
    line: prompt.line,
    status: ok ? 'ok' : 'failed',
    request,
    response,
    output_text: ok ? stringOrNull(choice?.message?.content) : null,
    finish_reason: ok ? stringOrNull(choice?.finish_reason) : null,
    reference: prompt.reference ?? null,
    metadata: prompt.metadata ?? null,
    usage: ok && isObject(response.usage) ? response.usage : null,
    system_fingerprint: ok ? stringOrNull(response.system_fingerprint) : null,
    error: ok ? null : (result.error ?? { source: 'fineport', type: 'invalid_response', status: null, code: null, message: 'No usable response.' }),
    attempts: Math.max(1, result.attempts ?? 1),
    started_at: startedAt.toISOString(),
    finished_at: finishedAt.toISOString(),
    latency_ms: Number.isInteger(result.latencyMs) ? result.latencyMs : null,
  };
}
