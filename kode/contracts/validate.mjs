import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

const names = new Set([
  'sessions-list-catalog', 'nodes-list', 'delegation-roles',
  'sessions-send', 'memory-fact', 'evolution-roles',
]);
const schemas = new Map([...names].map(name => [
  name, JSON.parse(readFileSync(new URL(`schemas/${name}.schema.json`, import.meta.url), 'utf8')),
]));

function jsonIssue(value, path, active = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Object.is(value, -0)
      || (Number.isInteger(value) && !Number.isSafeInteger(value))) return `${path}: lossy number`;
    return;
  }
  if (typeof value !== 'object') return `${path}: not a JSON value`;
  const array = Array.isArray(value);
  const prototype = Object.getPrototypeOf(value);
  if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) {
    return `${path}: expected plain JSON data`;
  }
  if (active.has(value)) return `${path}: cyclic value`;
  const entries = Reflect.ownKeys(value).filter(key => !array || key !== 'length');
  if (array && (entries.length !== value.length || entries.some((key, index) => key !== String(index)))) {
    return `${path}: sparse array or extra array property`;
  }
  active.add(value);
  for (const key of entries) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
      return `${path}: property cannot be serialized losslessly`;
    }
    const issue = jsonIssue(descriptor.value, `${path}[${JSON.stringify(key)}]`, active);
    if (issue) return issue;
  }
  active.delete(value);
}

function check(schema, value, path, errors) {
  if (schema.$ref) {
    const target = schemas.get(schema.$ref.replace(/\.schema\.json$/, ''));
    if (!target) throw new Error(`Unknown contract reference: ${schema.$ref}`);
    check(target, value, path, errors);
    return;
  }
  const type = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
  if (schema.type && schema.type !== type && !(schema.type === 'integer' && Number.isInteger(value))) {
    errors.push(`${path}: expected ${schema.type}`);
    return;
  }
  if (Object.hasOwn(schema, 'const') && value !== schema.const) errors.push(`${path}: unexpected constant`);
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${path}: invalid enum value`);
  if (type === 'number' && (value < schema.minimum || value > schema.maximum)) errors.push(`${path}: outside numeric range`);
  if (type === 'string' && (value.length < schema.minLength || value.length > schema.maxLength
    || (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)))) {
    errors.push(`${path}: invalid string length or format`);
  }
  if (type === 'array') {
    if (value.length > schema.maxItems) errors.push(`${path}: too many items`);
    if (schema.items) value.forEach((item, index) => check(schema.items, item, `${path}[${index}]`, errors));
  }
  if (schema.not) {
    const notErrors = [];
    check(schema.not, value, path, notErrors);
    if (!notErrors.length) errors.push(`${path}: matched forbidden schema`);
  }
  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) check(sub, value, path, errors);
  }
  if (Array.isArray(schema.anyOf)) {
    const matched = schema.anyOf.some(sub => {
      const subErrors = [];
      check(sub, value, path, subErrors);
      return !subErrors.length;
    });
    if (!matched) errors.push(`${path}: failed anyOf constraint`);
  }
  if (schema.if) {
    const conditionErrors = [];
    check(schema.if, value, path, conditionErrors);
    const branch = conditionErrors.length ? schema.else : schema.then;
    if (branch) check(branch, value, path, errors);
  }
  if (type === 'object') {
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) errors.push(`${path}.${key}: required`);
    }
    const known = schema.properties ?? {};
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(known, key)) errors.push(`${path}.${key}: unknown property`);
      }
    }
    for (const [key, property] of Object.entries(known)) {
      if (Object.hasOwn(value, key)) check(property, value[key], `${path}.${key}`, errors);
    }
  }
}

/** Validate a decoded value. Unknown additive fields must still be lossless JSON. */
export function validate(name, value) {
  const schema = schemas.get(name);
  if (!schema) throw new Error(`Unknown contract: ${name}`);
  const issue = jsonIssue(value, '$');
  if (issue) return { ok: false, errors: [issue] };
  const errors = [];
  check(schema, value, '$', errors);
  const limit = schema['x-max-json-bytes-exclusive'];
  if (limit && Buffer.byteLength(JSON.stringify(value)) >= limit) {
    errors.push(`$: catalog must be smaller than ${limit} UTF-8 bytes`);
  }
  return { ok: !errors.length, errors };
}

/** Wire defaults are applied only when the sender omitted interrupt. */
export function requestedInterrupt({ relation, interrupt }) {
  return interrupt ?? (relation === 'child_assignment' || relation === 'child_report');
}

/** Check that an upgraded payload preserves every existing field and value. */
export function validateAdditive(name, before, after) {
  const errors = [...validate(name, before).errors, ...validate(name, after).errors];
  function compare(old, next, path) {
    if (Array.isArray(old) && Array.isArray(next) && next.length >= old.length) {
      old.forEach((value, index) => compare(value, next[index], `${path}[${index}]`));
    } else if (old && next && !Array.isArray(old) && !Array.isArray(next)
      && typeof old === 'object' && typeof next === 'object') {
      for (const key of Object.keys(old)) compare(old[key], Object.hasOwn(next, key) ? next[key] : undefined, `${path}.${key}`);
    } else if (!isDeepStrictEqual(old, next)) {
      errors.push(`${path}: existing value changed or was removed`);
    }
  }
  if (!errors.length) compare(before, after, '$');
  return { ok: !errors.length, errors };
}
