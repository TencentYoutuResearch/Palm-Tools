import { readFileSync } from 'node:fs';

const names = ['sessions-list-catalog', 'nodes-list', 'delegation-roles', 'sessions-send', 'memory-fact', 'evolution-roles'];
const schemas = new Map(names.map(name => [name, JSON.parse(readFileSync(
  new URL(`./schemas/${name}.schema.json`, import.meta.url), 'utf8',
))]));

function lossless(value, path, ancestors) {
  if (value === null || ['string', 'boolean'].includes(typeof value)) return;
  if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)
      && (!Number.isInteger(value) || Number.isSafeInteger(value))) return;
  if (typeof value !== 'object' || ancestors.has(value)) throw new Error(`${path}: not lossless JSON`);
  const array = Array.isArray(value);
  const prototype = Object.getPrototypeOf(value);
  if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) {
    throw new Error(`${path}: unsupported JSON prototype`);
  }
  const keys = Reflect.ownKeys(value).filter(key => !array || key !== 'length');
  if (array && keys.length !== value.length) throw new Error(`${path}: sparse JSON array or extra keys`);
  ancestors.add(value);
  for (const [index, key] of keys.entries()) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')
        || (array && key !== String(index)) || (key === 'toJSON' && typeof descriptor.value === 'function')) {
      throw new Error(`${path}: unsupported JSON property`);
    }
    lossless(descriptor.value, `${path}.${key}`, ancestors);
  }
  ancestors.delete(value);
}

function check(schema, value, path) {
  if (schema.$ref) return check(schemas.get(schema.$ref.replace('.schema.json', '')), value, path);
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  if (schema.type && ![schema.type].flat().some(entry =>
    entry === type || (entry === 'integer' && Number.isSafeInteger(value)))) {
    throw new Error(`${path}: expected ${schema.type}`);
  }
  if (schema.enum && !schema.enum.includes(value)) throw new Error(`${path}: invalid enum`);
  if (value < schema.minimum || value > schema.maximum || value?.length < schema.minLength
      || value?.length > schema.maxItems) throw new Error(`${path}: outside allowed range`);
  for (const key of schema.required ?? []) {
    if (!Object.hasOwn(value, key)) throw new Error(`${path}.${key}: required`);
  }
  if (schema.items) value.forEach((item, index) => check(schema.items, item, `${path}[${index}]`));
  for (const [key, property] of Object.entries(schema.properties ?? {})) {
    if (Object.hasOwn(value, key)) check(property, value[key], `${path}.${key}`);
  }
  if (schema['x-maxBytesExclusive'] !== undefined
      && Buffer.byteLength(JSON.stringify(value)) >= schema['x-maxBytesExclusive']) {
    throw new Error(`${path}: must be under ${schema['x-maxBytesExclusive']} UTF-8 bytes`);
  }
}

export function validate(name, value) {
  const schema = schemas.get(name);
  if (!schema) throw new Error(`Unknown contract: ${name}`);
  lossless(value, '$', new Set());
  check(schema, value, '$');
  return value;
}
