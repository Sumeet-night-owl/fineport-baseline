import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validate } from './helpers/validate.js';
import { canonicalJson, canonicalSha256 } from '../src/canonical-json.js';

const readJson = (rel) => JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8'));
const clone = (v) => structuredClone(v);

const answerSchema = readJson('../schema/answer.v1.schema.json');
const repeatSchema = readJson('../schema/repeat.v1.schema.json');
const manifestSchema = readJson('../schema/manifest.v1.schema.json');
const inventorySchema = readJson('../schema/inventory.v1.schema.json');
const formatMd = readFileSync(new URL('../FORMAT.md', import.meta.url), 'utf8');

const answerOk = readJson('./fixtures/answer-ok.json');
const answerFailed = readJson('./fixtures/answer-failed.json');
const answerMissingId = readJson('./fixtures/answer-missing-id.json');
const repeatOk = readJson('./fixtures/repeat-ok.json');
const manifest = readJson('./fixtures/manifest.json');
const inventory = readJson('./fixtures/inventory.json');

// The recorder's tests validate strictly: no field FORMAT.md doesn't define.
const STRICT = { strict: true };

// ---------- valid fixtures ----------

test('answer-ok.json is a valid answer record (strict)', () => {
  assert.deepEqual(validate(answerSchema, answerOk, STRICT), []);
});

test('answer-failed.json is a valid answer record (strict)', () => {
  assert.deepEqual(validate(answerSchema, answerFailed, STRICT), []);
  assert.equal(answerFailed.error.source, 'openai');
});

test('a fineport-side failure (no response) is a valid answer record (strict)', () => {
  const r = {
    ...answerFailed,
    response: null,
    attempts: 7,
    latency_ms: null,
    error: { source: 'fineport', type: 'timeout', status: null, code: null, message: 'No response within 60s (7 attempts).' },
  };
  assert.deepEqual(validate(answerSchema, r, STRICT), []);
});

test('repeat-ok.json is a valid repeat record (strict)', () => {
  assert.deepEqual(validate(repeatSchema, repeatOk, STRICT), []);
  assert.equal(repeatOk.id, `${repeatOk.repeat_of_id}#r${repeatOk.repeat_index}`);
});

test('manifest.json is a valid manifest (strict)', () => {
  assert.deepEqual(validate(manifestSchema, manifest, STRICT), []);
});

test('manifest allows null fine_tune (--skip-files) and null repeat (--repeat 0)', () => {
  const m = clone(manifest);
  m.fine_tune = null;
  m.repeat = null;
  m.settings.skip_files = true;
  m.settings.repeat = 0;
  assert.deepEqual(validate(manifestSchema, m, STRICT), []);
});

// ---------- strict (recorder tests) vs lenient (scorer and other readers) ----------

test('lenient validation allows unknown fields at any level', () => {
  const r = { ...answerOk, some_future_field: 1, error: null };
  assert.deepEqual(validate(answerSchema, r), []);
  const m = clone(manifest);
  m.some_future_field = 1;
  m.settings.some_future_setting = true;
  assert.deepEqual(validate(manifestSchema, m), []);
});

test('strict validation rejects fields FORMAT.md does not define', () => {
  const m = clone(manifest);
  m.some_future_field = 1;
  m.settings.some_future_setting = true;
  assert.deepEqual(validate(manifestSchema, m, STRICT), [
    '$.settings: unknown field "some_future_setting" (not in FORMAT.md)',
    '$: unknown field "some_future_field" (not in FORMAT.md)',
  ]);
});

test('strict validation leaves free-form objects open (request, response, reference, metadata, usage)', () => {
  const r = clone(answerOk);
  r.request.response_format = { type: 'json_object' };
  r.response.choices[0].message.new_openai_field = 'x';
  r.metadata.anything = { nested: true };
  r.usage.future_tokens = 3;
  assert.deepEqual(validate(answerSchema, r, STRICT), []);
});

// ---------- invalid data gives useful messages ----------

test('answer-missing-id.json fails with a message naming the missing field', () => {
  assert.deepEqual(validate(answerSchema, answerMissingId), ['$: missing required field "id"']);
});

test('invalid answer values are reported with path and reason', () => {
  const cases = [
    [{ format: 'fineport.baseline.v2' }, '$.format: must be "fineport.baseline.v1", got "fineport.baseline.v2"'],
    [{ status: 'maybe' }, '$.status: must be one of "ok", "failed", got "maybe"'],
    [{ line: 0 }, '$.line: must be >= 1, got 0'],
    [{ line: 1.5 }, '$.line: expected integer, got number'],
    [{ request_sha256: 'ABC' }, '$.request_sha256: does not match pattern ^[0-9a-f]{64}$'],
    [{ output_text: 42 }, '$.output_text: expected string or null, got integer'],
    [{ error: { source: 'openai', type: null, status: 500, code: null } }, '$.error: missing required field "message"'],
    [{ error: { type: null, status: 500, code: null, message: 'x' } }, '$.error: missing required field "source"'],
    [{ error: { source: 'proxy', type: null, status: 500, code: null, message: 'x' } }, '$.error.source: must be one of "openai", "fineport", got "proxy"'],
  ];
  for (const [patch, expected] of cases) {
    assert.deepEqual(validate(answerSchema, { ...answerOk, ...patch }, STRICT), [expected], JSON.stringify(patch));
  }
});

test('repeat record without repeat fields fails', () => {
  const { repeat_of_id, repeat_index, ...rest } = repeatOk;
  assert.deepEqual(validate(repeatSchema, rest), [
    '$: missing required field "repeat_of_id"',
    '$: missing required field "repeat_index"',
  ]);
});

test('invalid manifest values are reported with nested paths', () => {
  const m = clone(manifest);
  m.runs[1].counts.ok = -1;
  m.fine_tune.files[0].status = 'lost';
  m.settings.temperature_mode = 0;
  assert.deepEqual(validate(manifestSchema, m), [
    '$.settings.temperature_mode: must be one of "zero", "keep", got 0',
    '$.fine_tune.files[0].status: must be one of "saved", "refused", "failed", got "lost"',
    '$.runs[1].counts.ok: must be >= 0, got -1',
  ]);
});

test('validator refuses schemas that use keywords it does not check', () => {
  assert.throws(() => validate({ type: 'string', maxLength: 3 }, 'abcd'), /Unsupported schema keyword "maxLength"/);
  assert.throws(() => validate({ additionalProperties: false }, {}), /Unsupported schema keyword "additionalProperties"/);
});

// ---------- schemas agree with each other and with FORMAT.md ----------

/** Dotted paths of every property in a schema: "error.code", "runs[].counts.ok", ... */
function fieldPaths(schema, prefix = '') {
  const out = [];
  for (const [key, sub] of Object.entries(schema.properties ?? {})) {
    const path = prefix ? `${prefix}.${key}` : key;
    out.push(path);
    if (sub.properties) out.push(...fieldPaths(sub, path));
    if (sub.items?.properties) out.push(...fieldPaths(sub.items, `${path}[]`));
  }
  return out;
}

// Fields added after v1.0 must be optional (FORMAT.md, "Compatibility rules").
// List each one here as "<schema file>:<dotted path>" when you add it; everything
// else must be required. Making one of these required later means v2.
const OPTIONAL_V1_FIELDS = new Set([]);

/** Every object node must list all its properties as required, except fields in OPTIONAL_V1_FIELDS. */
function assertRequiredSet(schema, file, path = '') {
  if (schema.properties) {
    const keys = Object.keys(schema.properties);
    const optional = keys.filter((k) => OPTIONAL_V1_FIELDS.has(`${file}:${path ? `${path}.${k}` : k}`));
    const expected = keys.filter((k) => !optional.includes(k)).sort();
    assert.deepEqual([...(schema.required ?? [])].sort(), expected, `required at ${file}:${path || '$'}`);
    for (const [key, sub] of Object.entries(schema.properties)) assertRequiredSet(sub, file, path ? `${path}.${key}` : key);
  }
  if (schema.items) assertRequiredSet(schema.items, file, `${path}[]`);
}

/** Field names from the first column of the table between <!-- fields:NAME --> markers in FORMAT.md. */
function formatMdFields(name) {
  const match = formatMd.match(new RegExp(`<!-- fields:${name} -->([\\s\\S]*?)<!-- /fields:${name} -->`));
  assert.ok(match, `FORMAT.md is missing the fields:${name} table`);
  return [...match[1].matchAll(/^\|\s*`([^`]+)`\s*\|/gm)].map((m) => m[1]);
}

/** The ```json block after <!-- example:NAME --> in FORMAT.md. */
function formatMdExample(name) {
  const match = formatMd.match(new RegExp(`<!-- example:${name} -->\\s*\`\`\`json\\n([\\s\\S]*?)\\n\`\`\``));
  assert.ok(match, `FORMAT.md is missing the example:${name} block`);
  return JSON.parse(match[1]);
}

test('v1.0 fields are all required; only fields listed as added later in v1 may be optional', () => {
  assertRequiredSet(answerSchema, 'answer');
  assertRequiredSet(repeatSchema, 'repeat');
  assertRequiredSet(manifestSchema, 'manifest');
  assertRequiredSet(inventorySchema, 'inventory');
});

test('repeat schema is the answer schema plus repeat_of_id and repeat_index', () => {
  const extra = fieldPaths(repeatSchema).filter((p) => !fieldPaths(answerSchema).includes(p));
  assert.deepEqual(extra.sort(), ['repeat_index', 'repeat_of_id']);
  for (const key of Object.keys(answerSchema.properties)) {
    if (key === 'id') continue; // only the description differs
    assert.deepEqual(repeatSchema.properties[key], answerSchema.properties[key], `repeat.${key}`);
  }
});

test('FORMAT.md answer table matches answer.v1.schema.json field-for-field', () => {
  assert.deepEqual(formatMdFields('answer').sort(), fieldPaths(answerSchema).sort());
});

test('FORMAT.md repeat table lists exactly the fields repeat.v1 adds or changes', () => {
  assert.deepEqual(formatMdFields('repeat').sort(), ['id', 'repeat_index', 'repeat_of_id']);
});

test('FORMAT.md manifest table matches manifest.v1.schema.json field-for-field', () => {
  assert.deepEqual(formatMdFields('manifest').sort(), fieldPaths(manifestSchema).sort());
});

test('FORMAT.md examples are valid and match the fixtures', () => {
  assert.deepEqual(formatMdExample('answer'), answerOk);
  assert.deepEqual(formatMdExample('manifest'), manifest);
  assert.deepEqual(formatMdExample('inventory'), inventory);
});

// ---------- inventory.json (fineport.inventory.v1, FIN-28) ----------

test('inventory.json fixture is valid (strict)', () => {
  assert.deepEqual(validate(inventorySchema, inventory, STRICT), []);
});

test('FORMAT.md inventory table matches inventory.v1.schema.json field-for-field', () => {
  assert.deepEqual(formatMdFields('inventory').sort(), fieldPaths(inventorySchema).sort());
});

test('invalid inventory values are reported with nested paths', () => {
  const inv = clone(inventory);
  inv.format = 'fineport.baseline.v1';
  inv.models[0].shutdown.status = 'retired';
  inv.models[0].training_file.status = 'deleted';
  inv.errors.push({ endpoint: 'chat', source: 'openai', type: null, status: 500, code: null, message: 'x' });
  assert.deepEqual(validate(inventorySchema, inv), [
    '$.format: must be "fineport.inventory.v1", got "fineport.baseline.v1"',
    '$.models[0].shutdown.status: must be one of "scheduled", "shut_down", "unknown", got "retired"',
    '$.models[0].training_file.status: must be one of "exists", "gone", "unknown", got "deleted"',
    '$.errors[0].endpoint: must be one of "jobs", "models", "files", got "chat"',
  ]);
});

test('FORMAT.md request_sha256 test vectors match src/canonical-json.js', () => {
  const block = formatMd.match(/<!-- vectors:request_sha256 -->([\s\S]*?)<!-- \/vectors:request_sha256 -->/);
  assert.ok(block, 'FORMAT.md is missing the vectors:request_sha256 block');
  const vectors = [...block[1].matchAll(/Input:\s*```json\n(.*)\n```\s*Canonical:\s*```json\n(.*)\n```\s*SHA-256:\s*`([0-9a-f]{64})`/g)];
  assert.ok(vectors.length >= 2, 'expected at least 2 vectors');
  for (const [, input, canonical, sha] of vectors) {
    const parsed = JSON.parse(input);
    for (const k of ['id', 'metadata']) delete parsed[k];
    if (parsed.messages?.at(-1)?.role === 'assistant') parsed.messages.pop();
    assert.equal(canonicalJson(parsed), canonical);
    assert.equal(canonicalSha256(parsed), sha);
  }
});

test('FORMAT.md resume table lists exactly the six settings that block a resume, each a manifest field', () => {
  const match = formatMd.match(/<!-- resume-blocking -->([\s\S]*?)<!-- \/resume-blocking -->/);
  assert.ok(match, 'FORMAT.md is missing the resume-blocking table');
  const fields = [...match[1].matchAll(/^\|[^|]+\|\s*`([^`]+)`\s*\|/gm)].map((m) => m[1]);
  assert.deepEqual(fields.sort(), [
    'model',
    'settings.logprobs',
    'settings.max_completion_tokens',
    'settings.seed',
    'settings.system_prompt_sha256',
    'settings.temperature_mode',
  ]);
  const manifestFields = fieldPaths(manifestSchema);
  for (const f of fields) assert.ok(manifestFields.includes(f), `${f} is not a manifest field`);
});
