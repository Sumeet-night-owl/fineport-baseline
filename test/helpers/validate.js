// Tiny JSON Schema validator for the subset used in schema/*.json.
// Zero dependencies on purpose (no ajv).
//
// Supported keywords: type (string or array), required, properties, items,
// enum, const, pattern, minimum.
// Annotation-only keywords (ignored): $schema, $id, title, description,
// format, examples, and additionalProperties when it is `true`.
// Any other keyword throws, so a schema can never silently rely on a rule
// this validator doesn't check.
//
// Two modes (see FORMAT.md, "Validation"):
// - lenient (default): unknown fields are allowed, as every reader must allow them.
// - strict ({ strict: true }): unknown fields are errors in every object whose
//   schema lists `properties`. The recorder's own tests use this, so the tool
//   can never write a field FORMAT.md doesn't define. Free-form objects
//   (request, response, reference, metadata, usage) list no properties and
//   stay open in both modes.

const CHECKED = new Set(['type', 'required', 'properties', 'items', 'enum', 'const', 'pattern', 'minimum']);
const ANNOTATIONS = new Set(['$schema', '$id', 'title', 'description', 'format', 'examples']);

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value; // 'string' | 'boolean' | 'object' | ...
}

function matchesType(value, type) {
  const actual = typeOf(value);
  if (type === 'number') return actual === 'number' || actual === 'integer';
  return actual === type;
}

function checkKeywords(schema, path) {
  for (const key of Object.keys(schema)) {
    if (CHECKED.has(key) || ANNOTATIONS.has(key)) continue;
    if (key === 'additionalProperties' && schema[key] === true) continue;
    throw new Error(`Unsupported schema keyword "${key}" at ${path}`);
  }
}

function walk(schema, value, path, errors, strict) {
  checkKeywords(schema, path);

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => matchesType(value, t))) {
      errors.push(`${path}: expected ${types.join(' or ')}, got ${typeOf(value)}`);
      return; // deeper checks would only add noise
    }
  }

  if (schema.const !== undefined && value !== schema.const) {
    errors.push(`${path}: must be ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`);
  }

  if (schema.enum !== undefined && !schema.enum.includes(value)) {
    errors.push(`${path}: must be one of ${schema.enum.map((v) => JSON.stringify(v)).join(', ')}, got ${JSON.stringify(value)}`);
  }

  if (schema.pattern !== undefined && typeof value === 'string' && !new RegExp(schema.pattern, 'u').test(value)) {
    errors.push(`${path}: does not match pattern ${schema.pattern}`);
  }

  if (schema.minimum !== undefined && typeof value === 'number' && value < schema.minimum) {
    errors.push(`${path}: must be >= ${schema.minimum}, got ${value}`);
  }

  if (typeOf(value) === 'object') {
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) errors.push(`${path}: missing required field "${key}"`);
    }
    for (const [key, sub] of Object.entries(schema.properties ?? {})) {
      if (Object.hasOwn(value, key)) walk(sub, value[key], `${path}.${key}`, errors, strict);
    }
    if (strict && schema.properties) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(schema.properties, key)) errors.push(`${path}: unknown field "${key}" (not in FORMAT.md)`);
      }
    }
  }

  if (typeOf(value) === 'array' && schema.items !== undefined) {
    value.forEach((item, i) => walk(schema.items, item, `${path}[${i}]`, errors, strict));
  }
}

/**
 * Validate `value` against `schema`.
 * @param {{ strict?: boolean }} [options] strict: reject fields the schema doesn't define.
 * @returns {string[]} one readable message per problem ("$.path: reason"); empty when valid.
 */
export function validate(schema, value, { strict = false } = {}) {
  const errors = [];
  walk(schema, value, '$', errors, strict);
  return errors;
}
