// Generated from the public dsh Connection API; run npm run build:transport.
window.__ModuleLoader__.load({id:'@kode/dsh-transport',factory(require){const module={exports:{}};const exports=module.exports;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from2, except, desc) => {
  if (from2 && typeof from2 === "object" || typeof from2 === "function") {
    for (let key of __getOwnPropNames(from2))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from2[key], enumerable: !(desc = __getOwnPropDesc(from2, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// packages/transport/client-source.js
var client_source_exports = {};
__export(client_source_exports, {
  apply: () => apply,
  inject: () => inject
});
module.exports = __toCommonJS(client_source_exports);

// node_modules/@deepseek-ai/cosmokit/lib/index.js
function isNullable(value) {
  return value === null || value === void 0;
}
function isPlainObject(data) {
  return data && typeof data === "object" && !Array.isArray(data);
}
function filterKeys(object, filter) {
  return Object.fromEntries(Object.entries(object).filter(([key, value]) => filter(key, value)));
}
function mapValues(object, transform) {
  return Object.fromEntries(Object.entries(object).map(([key, value]) => [key, transform(value, key)]));
}
function pick(source, keys, forced) {
  if (!keys) return { ...source };
  const result = {};
  for (const key of keys) if (forced || source[key] !== void 0) result[key] = source[key];
  return result;
}
var write = Symbol.for("cosmokit.volatile.write");
function snapshot(value, ancestors = /* @__PURE__ */ new Set()) {
  if (typeof value === "function") throw new TypeError("volatile config cannot contain functions");
  if (value === null || typeof value !== "object") return value;
  if (ancestors.has(value)) throw new TypeError("volatile config cannot contain cycles");
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return Object.freeze(value.map((item) => snapshot(item, ancestors)));
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) throw new TypeError("volatile config objects must be plain objects or arrays");
    return Object.freeze(Object.fromEntries(Object.entries(value).map(([key, item]) => [key, snapshot(item, ancestors)])));
  } finally {
    ancestors.delete(value);
  }
}
function createVolatile(value) {
  let current = snapshot(value);
  return Object.freeze({
    get: () => current,
    [write]: (value2) => {
      current = value2;
    }
  });
}
function isVolatile(value) {
  return typeof value === "object" && value !== null && write in value;
}
function is(type, value) {
  if (arguments.length === 1) return (value2) => is(type, value2);
  return type in globalThis && value instanceof globalThis[type] || Object.prototype.toString.call(value).slice(8, -1) === type;
}
function isArrayBufferLike(value) {
  return is("ArrayBuffer", value) || is("SharedArrayBuffer", value);
}
function isArrayBufferSource(value) {
  return isArrayBufferLike(value) || ArrayBuffer.isView(value);
}
var Binary;
(function(Binary2) {
  Binary2.is = isArrayBufferLike;
  Binary2.isSource = isArrayBufferSource;
  function fromSource(source) {
    if (ArrayBuffer.isView(source)) return source.buffer.slice(source.byteOffset, source.byteOffset + source.byteLength);
    else return source;
  }
  Binary2.fromSource = fromSource;
  function toBase64(source) {
    source = fromSource(source);
    if (typeof Buffer !== "undefined") return Buffer.from(source).toString("base64");
    let binary = "";
    const bytes = new Uint8Array(source);
    for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary);
  }
  Binary2.toBase64 = toBase64;
  function fromBase64(source) {
    if (typeof Buffer !== "undefined") return fromSource(Buffer.from(source, "base64"));
    return Uint8Array.from(atob(source), (c) => c.charCodeAt(0));
  }
  Binary2.fromBase64 = fromBase64;
  function toHex(source) {
    source = fromSource(source);
    if (typeof Buffer !== "undefined") return Buffer.from(source).toString("hex");
    return Array.from(new Uint8Array(source), (byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  Binary2.toHex = toHex;
  function fromHex(source) {
    if (typeof Buffer !== "undefined") return fromSource(Buffer.from(source, "hex"));
    const hex = source.length % 2 === 0 ? source : source.slice(0, source.length - 1);
    const buffer = [];
    for (let i = 0; i < hex.length; i += 2) buffer.push(parseInt(`${hex[i]}${hex[i + 1]}`, 16));
    return Uint8Array.from(buffer).buffer;
  }
  Binary2.fromHex = fromHex;
})(Binary || (Binary = {}));
var base64ToArrayBuffer = Binary.fromBase64;
var arrayBufferToBase64 = Binary.toBase64;
var hexToArrayBuffer = Binary.fromHex;
var arrayBufferToHex = Binary.toHex;
function clone(source, refs = /* @__PURE__ */ new Map()) {
  if (!source || typeof source !== "object") return source;
  if (is("Date", source)) return new Date(source.valueOf());
  if (is("RegExp", source)) return new RegExp(source.source, source.flags);
  if (isArrayBufferLike(source)) return source.slice(0);
  if (ArrayBuffer.isView(source)) return source.buffer.slice(source.byteOffset, source.byteOffset + source.byteLength);
  const cached = refs.get(source);
  if (cached) return cached;
  if (Array.isArray(source)) {
    const result2 = [];
    refs.set(source, result2);
    source.forEach((value, index) => {
      result2[index] = Reflect.apply(clone, null, [value, refs]);
    });
    return result2;
  }
  const result = Object.create(Object.getPrototypeOf(source));
  refs.set(source, result);
  for (const key of Reflect.ownKeys(source)) {
    const descriptor = { ...Reflect.getOwnPropertyDescriptor(source, key) };
    if ("value" in descriptor) descriptor.value = Reflect.apply(clone, null, [descriptor.value, refs]);
    Reflect.defineProperty(result, key, descriptor);
  }
  return result;
}
function deepEqual(a, b, strict) {
  const ancestors = /* @__PURE__ */ new Set();
  function compare(a2, b2) {
    if (a2 === b2) return true;
    if (isVolatile(a2) || isVolatile(b2)) return isVolatile(a2) && isVolatile(b2);
    if (!strict && isNullable(a2) && isNullable(b2)) return true;
    if (typeof a2 !== typeof b2 || typeof a2 !== "object" || !a2 || !b2) return false;
    if (ancestors.has(a2)) return false;
    function check(test, then) {
      return test(a2) ? test(b2) ? then(a2, b2) : false : test(b2) ? false : void 0;
    }
    ancestors.add(a2);
    try {
      return check(Array.isArray, (a3, b3) => {
        if (a3.length !== b3.length) return false;
        for (let index = 0; index < a3.length; index++) if (!compare(a3[index], b3[index])) return false;
        return true;
      }) ?? check(is("Date"), (a3, b3) => a3.valueOf() === b3.valueOf()) ?? check(is("URL"), (a3, b3) => a3.href === b3.href) ?? check(is("RegExp"), (a3, b3) => a3.source === b3.source && a3.flags === b3.flags) ?? check(isArrayBufferLike, (a3, b3) => {
        if (a3.byteLength !== b3.byteLength) return false;
        const viewA = new Uint8Array(a3);
        const viewB = new Uint8Array(b3);
        for (let i = 0; i < viewA.length; i++) if (viewA[i] !== viewB[i]) return false;
        return true;
      }) ?? ((!strict || [a2, b2].every((value) => Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) && Object.keys({
        ...a2,
        ...b2
      }).every((key) => compare(a2[key], b2[key])));
    } finally {
      ancestors.delete(a2);
    }
  }
  return compare(a, b);
}
var Time;
(function(Time2) {
  Time2.millisecond = 1;
  Time2.second = 1e3;
  Time2.minute = Time2.second * 60;
  Time2.hour = Time2.minute * 60;
  Time2.day = Time2.hour * 24;
  Time2.week = Time2.day * 7;
  let timezoneOffset = (/* @__PURE__ */ new Date()).getTimezoneOffset();
  function setTimezoneOffset(offset) {
    timezoneOffset = offset;
  }
  Time2.setTimezoneOffset = setTimezoneOffset;
  function getTimezoneOffset() {
    return timezoneOffset;
  }
  Time2.getTimezoneOffset = getTimezoneOffset;
  function getDateNumber(date2 = /* @__PURE__ */ new Date(), offset) {
    if (typeof date2 === "number") date2 = new Date(date2);
    if (offset === void 0) offset = timezoneOffset;
    return Math.floor((date2.valueOf() / Time2.minute - offset) / 1440);
  }
  Time2.getDateNumber = getDateNumber;
  function fromDateNumber(value, offset) {
    const date2 = new Date(value * Time2.day);
    if (offset === void 0) offset = timezoneOffset;
    return new Date(+date2 + offset * Time2.minute);
  }
  Time2.fromDateNumber = fromDateNumber;
  const numeric = /\d+(?:\.\d+)?/.source;
  const timeRegExp = new RegExp(`^${[
    "w(?:eek(?:s)?)?",
    "d(?:ay(?:s)?)?",
    "h(?:our(?:s)?)?",
    "m(?:in(?:ute)?(?:s)?)?",
    "s(?:ec(?:ond)?(?:s)?)?"
  ].map((unit) => `(${numeric}${unit})?`).join("")}$`);
  function parseTime(source) {
    const capture = timeRegExp.exec(source);
    if (!capture) return 0;
    return (parseFloat(capture[1]) * Time2.week || 0) + (parseFloat(capture[2]) * Time2.day || 0) + (parseFloat(capture[3]) * Time2.hour || 0) + (parseFloat(capture[4]) * Time2.minute || 0) + (parseFloat(capture[5]) * Time2.second || 0);
  }
  Time2.parseTime = parseTime;
  function parseDate(date2) {
    const parsed = parseTime(date2);
    if (parsed) date2 = Date.now() + parsed;
    else if (/^\d{1,2}(:\d{1,2}){1,2}$/.test(date2)) date2 = `${(/* @__PURE__ */ new Date()).toLocaleDateString()}-${date2}`;
    else if (/^\d{1,2}-\d{1,2}-\d{1,2}(:\d{1,2}){1,2}$/.test(date2)) date2 = `${(/* @__PURE__ */ new Date()).getFullYear()}-${date2}`;
    return date2 ? new Date(date2) : /* @__PURE__ */ new Date();
  }
  Time2.parseDate = parseDate;
  function format(ms) {
    const abs = Math.abs(ms);
    if (abs >= Time2.day - Time2.hour / 2) return Math.round(ms / Time2.day) + "d";
    else if (abs >= Time2.hour - Time2.minute / 2) return Math.round(ms / Time2.hour) + "h";
    else if (abs >= Time2.minute - Time2.second / 2) return Math.round(ms / Time2.minute) + "m";
    else if (abs >= Time2.second) return Math.round(ms / Time2.second) + "s";
    return ms + "ms";
  }
  Time2.format = format;
  function toDigits(source, length = 2) {
    return source.toString().padStart(length, "0");
  }
  Time2.toDigits = toDigits;
  function template(template2, time = /* @__PURE__ */ new Date()) {
    return template2.replace("yyyy", time.getFullYear().toString()).replace("yy", time.getFullYear().toString().slice(2)).replace("MM", toDigits(time.getMonth() + 1)).replace("dd", toDigits(time.getDate())).replace("hh", toDigits(time.getHours())).replace("mm", toDigits(time.getMinutes())).replace("ss", toDigits(time.getSeconds())).replace("SSS", toDigits(time.getMilliseconds(), 3));
  }
  Time2.template = template;
})(Time || (Time = {}));

// node_modules/@deepseek-ai/schemastery/lib/index.mjs
var kSchema = Symbol.for("schemastery");
var kValidationError = Symbol.for("ValidationError");
globalThis.__schemastery_index__ ??= 0;
globalThis.__schemastery_refs__ = void 0;
var ValidationError = class extends TypeError {
  options;
  name = "ValidationError";
  constructor(message, options) {
    let prefix = "$";
    for (const segment of options.path || []) if (typeof segment === "string") prefix += "." + segment;
    else if (typeof segment === "number") prefix += "[" + segment + "]";
    else if (typeof segment === "symbol") prefix += `[Symbol(${segment.toString()})]`;
    if (prefix.startsWith(".")) prefix = prefix.slice(1);
    super((prefix === "$" ? "" : `${prefix} `) + message);
    this.options = options;
  }
  static is(error) {
    return !!error?.[kValidationError];
  }
};
Object.defineProperty(ValidationError.prototype, kValidationError, { value: true });
var Schema = function(options) {
  const schema = function(data, options2 = {}) {
    return Schema.resolve(data, schema, options2)[0];
  };
  if (options.refs) {
    const refs = mapValues(options.refs, (options2) => new Schema(options2));
    const getRef = (uid) => refs[uid];
    for (const key in refs) {
      const options2 = refs[key];
      options2.sKey = getRef(options2.sKey);
      options2.inner = getRef(options2.inner);
      options2.list = options2.list && options2.list.map(getRef);
      options2.dict = options2.dict && mapValues(options2.dict, getRef);
    }
    return refs[options.uid];
  }
  Object.assign(schema, options);
  if (typeof schema.callback === "string") try {
    schema.callback = new Function("return " + schema.callback)();
  } catch {
  }
  Object.defineProperty(schema, "uid", { value: globalThis.__schemastery_index__++ });
  Object.setPrototypeOf(schema, Schema.prototype);
  schema.meta ||= {};
  schema.toString = schema.toString.bind(schema);
  return schema;
};
Schema.prototype = Object.create(Function.prototype);
Schema.prototype[kSchema] = true;
Object.defineProperty(Schema.prototype, "~standard", { get() {
  return {
    version: 1,
    vendor: "schemastery",
    validate: (value) => {
      try {
        return { value: Schema.resolve(value, this, {})[0] };
      } catch (error) {
        if (ValidationError.is(error)) return { issues: [{
          message: error.message,
          path: error.options.path
        }] };
        throw error;
      }
    }
  };
} });
Schema.ValidationError = ValidationError;
Schema.prototype.toJSON = function toJSON() {
  if (globalThis.__schemastery_refs__) {
    globalThis.__schemastery_refs__[this.uid] ??= JSON.parse(JSON.stringify({ ...this }));
    return this.uid;
  }
  globalThis.__schemastery_refs__ = { [this.uid]: { ...this } };
  globalThis.__schemastery_refs__[this.uid] = JSON.parse(JSON.stringify({ ...this }));
  const result = {
    uid: this.uid,
    refs: globalThis.__schemastery_refs__
  };
  globalThis.__schemastery_refs__ = void 0;
  return result;
};
Schema.prototype.set = function set(key, value) {
  this.dict[key] = value;
  return this;
};
Schema.prototype.push = function push(value) {
  this.list.push(value);
  return this;
};
function mergeDesc(original, messages) {
  const result = typeof original === "string" ? { "": original } : { ...original };
  for (const locale in messages) {
    const value = messages[locale];
    if (value?.$description || value?.$desc) result[locale] = value.$description || value.$desc;
    else if (typeof value === "string") result[locale] = value;
  }
  return result;
}
function getInner(value) {
  return value?.$value ?? value?.$inner;
}
function extractKeys(data) {
  return filterKeys(data ?? {}, (key) => !key.startsWith("$"));
}
Schema.prototype.i18n = function i18n(messages) {
  const schema = Schema(this);
  const desc = mergeDesc(schema.meta.description, messages);
  if (Object.keys(desc).length) schema.meta.description = desc;
  if (schema.dict) schema.dict = mapValues(schema.dict, (inner, key) => {
    return inner.i18n(mapValues(messages, (data) => getInner(data)?.[key] ?? data?.[key]));
  });
  if (schema.list) schema.list = schema.list.map((inner, index) => {
    return inner.i18n(mapValues(messages, (data = {}) => {
      if (Array.isArray(getInner(data))) return getInner(data)[index];
      if (Array.isArray(data)) return data[index];
      return extractKeys(data);
    }));
  });
  if (schema.inner) schema.inner = schema.inner.i18n(mapValues(messages, (data) => {
    if (getInner(data)) return getInner(data);
    return extractKeys(data);
  }));
  if (schema.sKey) schema.sKey = schema.sKey.i18n(mapValues(messages, (data) => data?.$key));
  return schema;
};
Schema.prototype.extra = function extra(key, value) {
  const schema = Schema(this);
  schema.meta = {
    ...schema.meta,
    [key]: value
  };
  return schema;
};
for (const key of [
  "required",
  "disabled",
  "collapse",
  "hidden",
  "loose"
]) Object.assign(Schema.prototype, { [key](value = true) {
  const schema = Schema(this);
  schema.meta = {
    ...schema.meta,
    [key]: value
  };
  return schema;
} });
Schema.prototype.deprecated = function deprecated() {
  const schema = Schema(this);
  schema.meta.badges ||= [];
  schema.meta.badges.push({
    text: "deprecated",
    type: "danger"
  });
  return schema;
};
Schema.prototype.experimental = function experimental() {
  const schema = Schema(this);
  schema.meta.badges ||= [];
  schema.meta.badges.push({
    text: "experimental",
    type: "warning"
  });
  return schema;
};
Schema.prototype.pattern = function pattern(regexp) {
  const schema = Schema(this);
  const pattern2 = pick(regexp, ["source", "flags"]);
  schema.meta = {
    ...schema.meta,
    pattern: pattern2
  };
  return schema;
};
Schema.prototype.simplify = function simplify(value) {
  if (isVolatile(value)) value = value.get();
  if (deepEqual(value, this.meta.default, this.type === "dict")) return null;
  if (isNullable(value)) return value;
  if (this.type === "object" || this.type === "dict") {
    const result = {};
    for (const key in value) {
      const item = (this.type === "object" ? this.dict[key] : this.inner)?.simplify(value[key]);
      if (this.type === "dict" || !isNullable(item)) result[key] = item;
    }
    if (deepEqual(result, this.meta.default, this.type === "dict")) return null;
    return result;
  } else if (this.type === "array" || this.type === "tuple") {
    const result = [];
    value.forEach((value2, index) => {
      const schema = this.type === "array" ? this.inner : this.list[index];
      const item = schema ? schema.simplify(value2) : value2;
      result.push(item);
    });
    return result;
  } else if (this.type === "intersect") {
    const result = {};
    for (const item of this.list) Object.assign(result, item.simplify(value));
    return result;
  } else if (this.type === "union") for (const schema of this.list) try {
    Schema.resolve(value, schema, {});
    return schema.simplify(value);
  } catch {
  }
  return value;
};
Schema.prototype.toString = function toString(inline) {
  return formatters[this.type]?.(this, inline) ?? `Schema<${this.type}>`;
};
Schema.prototype.role = function role(role, extra2) {
  const schema = Schema(this);
  schema.meta = {
    ...schema.meta,
    role,
    extra: extra2
  };
  return schema;
};
for (const key of [
  "default",
  "link",
  "comment",
  "description",
  "max",
  "min",
  "step"
]) Object.assign(Schema.prototype, { [key](value) {
  const schema = Schema(this);
  schema.meta = {
    ...schema.meta,
    [key]: value
  };
  return schema;
} });
Schema.prototype.volatile = function volatile() {
  if (this.meta.volatile) throw new TypeError("volatile schema is already wrapped");
  return this.extra("volatile", true);
};
var resolvers = {};
var checkedVolatile = Symbol("checked-volatile-schema");
function validateVolatileSchema(schema, path = [], blocked = false, seen = /* @__PURE__ */ new Map()) {
  const states = seen.get(schema) ?? /* @__PURE__ */ new Set();
  if (states.has(blocked)) return;
  states.add(blocked);
  seen.set(schema, states);
  if (schema.meta?.volatile && blocked) throw new ValidationError("volatile fields require a fixed object path without an enclosing volatile field", { path });
  const nested = blocked || !!schema.meta?.volatile;
  if (schema.dict) for (const [key, child] of Object.entries(schema.dict)) validateVolatileSchema(child, [...path, key], nested, seen);
  if (schema.sKey) validateVolatileSchema(schema.sKey, [...path, "<key>"], true, seen);
  if (schema.inner && (schema.type !== "lazy" || schema.inner[kSchema])) validateVolatileSchema(schema.inner, [...path, "*"], true, seen);
  if (schema.list) for (let index = 0; index < schema.list.length; index++) validateVolatileSchema(schema.list[index], [...path, String(index)], true, seen);
}
Schema.extend = function extend(type, resolve2) {
  resolvers[type] = resolve2;
};
Schema.resolve = function resolve(data, schema, options = {}, strict = false) {
  if (!schema) return [data];
  if (!options[checkedVolatile]) {
    validateVolatileSchema(schema, options.path);
    options = {
      ...options,
      [checkedVolatile]: true
    };
  }
  if (schema.meta?.volatile) {
    const inner = Schema(schema);
    inner.meta = {
      ...schema.meta,
      volatile: false
    };
    const [value, adapted] = Schema.resolve(data, inner, options, strict);
    try {
      return [createVolatile(value), adapted];
    } catch (error) {
      throw new ValidationError(error instanceof Error ? error.message : String(error), options);
    }
  }
  if (options.ignore?.(data, schema)) return [data];
  if (isNullable(data) && schema.type !== "lazy") {
    if (schema.meta.required) throw new ValidationError(`missing required value`, options);
    let current = schema;
    let fallback = schema.meta.default;
    while (current?.type === "intersect" && isNullable(fallback)) {
      current = current.list[0];
      fallback = current?.meta.default;
    }
    if (isNullable(fallback)) return [data];
    data = clone(fallback);
  }
  const callback = resolvers[schema.type];
  if (!callback) throw new ValidationError(`unsupported type "${schema.type}"`, options);
  try {
    return callback(data, schema, options, strict);
  } catch (error) {
    if (!schema.meta.loose) throw error;
    return [schema.meta.default];
  }
};
Schema.from = function from(source) {
  if (isNullable(source)) return Schema.any();
  else if ([
    "string",
    "number",
    "boolean"
  ].includes(typeof source)) return Schema.const(source).required();
  else if (source[kSchema]) return source;
  else if (typeof source === "function") switch (source) {
    case String:
      return Schema.string().required();
    case Number:
      return Schema.number().required();
    case Boolean:
      return Schema.boolean().required();
    case Function:
      return Schema.function().required();
    default:
      return Schema.is(source).required();
  }
  else throw new TypeError(`cannot infer schema from ${source}`);
};
Schema.lazy = function lazy(builder) {
  const toJSON2 = () => {
    if (!schema.inner[kSchema]) {
      schema.inner = schema.builder();
      schema.inner.meta = {
        ...schema.meta,
        ...schema.inner.meta
      };
    }
    return schema.inner.toJSON();
  };
  const schema = new Schema({
    type: "lazy",
    builder,
    inner: { toJSON: toJSON2 }
  });
  return schema;
};
Schema.natural = function natural() {
  return Schema.number().step(1).min(0);
};
Schema.percent = function percent() {
  return Schema.number().step(0.01).min(0).max(1).role("slider");
};
Schema.date = function date() {
  return Schema.union([Schema.is(Date), Schema.transform(Schema.string().role("datetime"), (value, options) => {
    const date2 = new Date(value);
    if (isNaN(+date2)) throw new ValidationError(`invalid date "${value}"`, options);
    return date2;
  }, true)]);
};
Schema.regExp = function regExp(flag = "") {
  return Schema.union([Schema.is(RegExp), Schema.transform(Schema.string().role("regexp", { flag }), (value, options) => {
    try {
      return new RegExp(value, flag);
    } catch (e) {
      throw new ValidationError(e.message, options);
    }
  }, true)]);
};
Schema.arrayBuffer = function arrayBuffer(encoding) {
  return Schema.union([
    Schema.is(ArrayBuffer),
    Schema.is(SharedArrayBuffer),
    Schema.transform(Schema.any(), (value, options) => {
      if (Binary.isSource(value)) return Binary.fromSource(value);
      throw new ValidationError(`expected ArrayBufferSource but got ${value}`, options);
    }, true),
    ...encoding ? [Schema.transform(Schema.string(), (value, options) => {
      try {
        return encoding === "base64" ? Binary.fromBase64(value) : Binary.fromHex(value);
      } catch (e) {
        throw new ValidationError(e.message, options);
      }
    }, true)] : []
  ]);
};
Schema.extend("lazy", (data, schema, options, strict) => {
  if (!schema.inner[kSchema]) {
    schema.inner = schema.builder();
    schema.inner.meta = {
      ...schema.meta,
      ...schema.inner.meta
    };
    validateVolatileSchema(schema.inner, options.path, true);
  }
  return Schema.resolve(data, schema.inner, options, strict);
});
Schema.extend("any", (data) => {
  return [data];
});
Schema.extend("never", (data, _, options) => {
  throw new ValidationError(`expected nullable but got ${data}`, options);
});
Schema.extend("const", (data, { value }, options) => {
  if (deepEqual(data, value)) return [value];
  throw new ValidationError(`expected ${value} but got ${data}`, options);
});
function checkWithinRange(data, meta, description, options, skipMin = false) {
  const { max = Infinity, min = -Infinity } = meta;
  if (data > max) throw new ValidationError(`expected ${description} <= ${max} but got ${data}`, options);
  if (data < min && !skipMin) throw new ValidationError(`expected ${description} >= ${min} but got ${data}`, options);
}
Schema.extend("string", (data, { meta }, options) => {
  if (typeof data !== "string") throw new ValidationError(`expected string but got ${data}`, options);
  if (meta.pattern) {
    const regexp = new RegExp(meta.pattern.source, meta.pattern.flags);
    if (!regexp.test(data)) throw new ValidationError(`expect string to match regexp ${regexp}`, options);
  }
  checkWithinRange(data.length, meta, "string length", options);
  return [data];
});
function decimalShift(data, digits) {
  const str = data.toString();
  if (str.includes("e")) return data * Math.pow(10, digits);
  const index = str.indexOf(".");
  if (index === -1) return data * Math.pow(10, digits);
  const frac = str.slice(index + 1);
  const integer = str.slice(0, index);
  if (frac.length <= digits) return +(integer + frac.padEnd(digits, "0"));
  return +(integer + frac.slice(0, digits) + "." + frac.slice(digits));
}
function isMultipleOf(data, min, step) {
  step = Math.abs(step);
  if (!/^\d+\.\d+$/.test(step.toString())) return (data - min) % step === 0;
  const index = step.toString().indexOf(".");
  const digits = step.toString().slice(index + 1).length;
  return Math.abs(decimalShift(data, digits) - decimalShift(min, digits)) % decimalShift(step, digits) === 0;
}
Schema.extend("number", (data, { meta }, options) => {
  if (typeof data !== "number") throw new ValidationError(`expected number but got ${data}`, options);
  checkWithinRange(data, meta, "number", options);
  const { step } = meta;
  if (step && !isMultipleOf(data, meta.min ?? 0, step)) throw new ValidationError(`expected number multiple of ${step} but got ${data}`, options);
  return [data];
});
Schema.extend("boolean", (data, _, options) => {
  if (typeof data === "boolean") return [data];
  throw new ValidationError(`expected boolean but got ${data}`, options);
});
Schema.extend("bitset", (data, { bits, meta }, options) => {
  let value = 0, keys = [];
  if (typeof data === "number") {
    value = data;
    for (const key in bits) if (data & bits[key]) keys.push(key);
  } else if (Array.isArray(data)) {
    keys = data;
    for (const key of keys) {
      if (typeof key !== "string") throw new ValidationError(`expected string but got ${key}`, options);
      if (key in bits) value |= bits[key];
    }
  } else throw new ValidationError(`expected number or array but got ${data}`, options);
  if (value === meta.default) return [value];
  return [value, keys];
});
Schema.extend("function", (data, _, options) => {
  if (typeof data === "function") return [data];
  throw new ValidationError(`expected function but got ${data}`, options);
});
Schema.extend("is", (data, { constructor }, options) => {
  if (typeof constructor === "function") {
    if (data instanceof constructor) return [data];
    throw new ValidationError(`expected ${constructor.name} but got ${data}`, options);
  } else {
    if (isNullable(data)) throw new ValidationError(`expected ${constructor} but got ${data}`, options);
    let prototype = Object.getPrototypeOf(data);
    while (prototype) {
      if (prototype.constructor?.name === constructor) return [data];
      prototype = Object.getPrototypeOf(prototype);
    }
    throw new ValidationError(`expected ${constructor} but got ${data}`, options);
  }
});
function property(data, key, schema, options) {
  try {
    const [value, adapted] = Schema.resolve(data[key], schema, {
      ...options,
      path: [...options.path || [], key]
    });
    if (adapted !== void 0) data[key] = adapted;
    return value;
  } catch (e) {
    if (!options?.autofix) throw e;
    delete data[key];
    return schema.meta.volatile ? createVolatile(schema.meta.default) : schema.meta.default;
  }
}
Schema.extend("array", (data, { inner, meta }, options) => {
  if (!Array.isArray(data)) throw new ValidationError(`expected array but got ${data}`, options);
  checkWithinRange(data.length, meta, "array length", options, !isNullable(inner.meta.default));
  return [data.map((_, index) => property(data, index, inner, options))];
});
Schema.extend("dict", (data, { inner, sKey }, options, strict) => {
  if (!isPlainObject(data)) throw new ValidationError(`expected object but got ${data}`, options);
  const result = {};
  for (const key in data) {
    let rKey;
    try {
      rKey = Schema.resolve(key, sKey, options)[0];
    } catch (error) {
      if (strict) continue;
      throw error;
    }
    result[rKey] = property(data, key, inner, options);
    data[rKey] = data[key];
    if (key !== rKey) delete data[key];
  }
  return [result];
});
Schema.extend("tuple", (data, { list }, options, strict) => {
  if (!Array.isArray(data)) throw new ValidationError(`expected array but got ${data}`, options);
  const result = list.map((inner, index) => property(data, index, inner, options));
  if (strict) return [result];
  result.push(...data.slice(list.length));
  return [result];
});
function merge(result, data) {
  for (const key in data) {
    if (key in result) continue;
    result[key] = data[key];
  }
}
Schema.extend("object", (data, { dict }, options, strict) => {
  if (!isPlainObject(data)) throw new ValidationError(`expected object but got ${data}`, options);
  const result = {};
  for (const key in dict) {
    const value = property(data, key, dict[key], options);
    if (!isNullable(value) || key in data) result[key] = value;
  }
  if (!strict) merge(result, data);
  return [result];
});
Schema.extend("union", (data, { list, toString: toString2 }, options, strict) => {
  const messages = [];
  for (const inner of list) try {
    return Schema.resolve(data, inner, options, strict);
  } catch (error) {
    messages.push(error);
  }
  throw new ValidationError(`expected ${toString2()} but got ${JSON.stringify(data)}`, options);
});
Schema.extend("intersect", (data, { list, toString: toString2 }, options, strict) => {
  if (!list.length) return [data];
  let result;
  for (const inner of list) {
    const value = Schema.resolve(data, inner, options, true)[0];
    if (isNullable(value)) continue;
    if (isNullable(result)) result = value;
    else if (typeof result !== typeof value) throw new ValidationError(`expected ${toString2()} but got ${JSON.stringify(data)}`, options);
    else if (typeof value === "object") merge(result ??= {}, value);
    else if (result !== value) throw new ValidationError(`expected ${toString2()} but got ${JSON.stringify(data)}`, options);
  }
  if (!strict && isPlainObject(data)) merge(result, data);
  return [result];
});
Schema.extend("transform", (data, { inner, callback, preserve }, options) => {
  const [result, adapted = data] = Schema.resolve(data, inner, options, true);
  if (preserve) return [callback(result)];
  else return [callback(result), callback(adapted)];
});
var formatters = {};
function defineMethod(name, keys, format) {
  formatters[name] = format;
  Object.assign(Schema, { [name](...args) {
    const schema = new Schema({ type: name });
    keys.forEach((key, index) => {
      switch (key) {
        case "sKey":
          schema.sKey = args[index] ?? Schema.string();
          break;
        case "inner":
          schema.inner = Schema.from(args[index]);
          break;
        case "list":
          schema.list = args[index].map(Schema.from);
          break;
        case "dict":
          schema.dict = mapValues(args[index], Schema.from);
          break;
        case "bits":
          schema.bits = {};
          for (const key2 in args[index]) {
            if (typeof args[index][key2] !== "number") continue;
            schema.bits[key2] = args[index][key2];
          }
          break;
        case "callback": {
          const callback = schema.callback = args[index];
          callback["toJSON"] ||= () => callback.toString();
          break;
        }
        case "constructor": {
          const constructor = schema.constructor = args[index];
          if (typeof constructor === "function") constructor["toJSON"] ||= () => constructor["name"];
          break;
        }
        default:
          schema[key] = args[index];
      }
    });
    if (name === "object" || name === "dict") schema.meta.default = {};
    else if (name === "array" || name === "tuple") schema.meta.default = [];
    else if (name === "bitset") schema.meta.default = 0;
    return schema;
  } });
}
defineMethod("is", ["constructor"], ({ constructor }) => {
  if (typeof constructor === "function") return constructor.name;
  else return constructor;
});
defineMethod("any", [], () => "any");
defineMethod("never", [], () => "never");
defineMethod("const", ["value"], ({ value }) => typeof value === "string" ? JSON.stringify(value) : value);
defineMethod("string", [], () => "string");
defineMethod("number", [], () => "number");
defineMethod("boolean", [], () => "boolean");
defineMethod("bitset", ["bits"], () => "bitset");
defineMethod("function", [], () => "function");
defineMethod("array", ["inner"], ({ inner }) => `${inner.toString(true)}[]`);
defineMethod("dict", ["inner", "sKey"], ({ inner, sKey }) => `{ [key: ${sKey.toString()}]: ${inner.toString()} }`);
defineMethod("tuple", ["list"], ({ list }) => `[${list.map((inner) => inner.toString()).join(", ")}]`);
defineMethod("object", ["dict"], ({ dict }) => {
  if (Object.keys(dict).length === 0) return "{}";
  return `{ ${Object.entries(dict).map(([key, inner]) => {
    return `${key}${inner.meta.required ? "" : "?"}: ${inner.toString()}`;
  }).join(", ")} }`;
});
defineMethod("union", ["list"], ({ list }, inline) => {
  const result = list.map(({ toString: format }) => format()).join(" | ");
  return inline ? `(${result})` : result;
});
defineMethod("intersect", ["list"], ({ list }) => {
  return `${list.map((inner) => inner.toString(true)).join(" & ")}`;
});
defineMethod("transform", [
  "inner",
  "callback",
  "preserve"
], ({ inner }, isInner) => inner.toString(isInner));

// node_modules/@deepseek-ai/dsh-brand/lib/index.js
function brandString(value) {
  return value;
}

// node_modules/@deepseek-ai/dsh-client-connection/lib/client.node.js
var MAX_TIMER_MS = 2147483647;
var ConnectionRecoveryConfigSchema = Schema.object({
  backoffBaseMs: Schema.natural().min(1).max(MAX_TIMER_MS).default(500),
  backoffFactor: Schema.number().min(1).max(Number.MAX_VALUE).default(2),
  backoffMaxMs: Schema.natural().min(1).max(MAX_TIMER_MS).default(1e4),
  generationReadyWarnMs: Schema.natural().min(1).max(MAX_TIMER_MS).default(3e3),
  generationReadyTimeoutMs: Schema.natural().min(1).max(MAX_TIMER_MS).default(15e3),
  followBrowserNetwork: Schema.boolean().default(true)
});
function resolveConnectionConfig(config = {}) {
  const resolved = ConnectionRecoveryConfigSchema(config);
  if (!Number.isFinite(resolved.backoffFactor)) throw new RangeError("connection recovery backoffFactor must be finite");
  return resolved;
}
var MANUAL_RECONNECT = /* @__PURE__ */ new Error("connection: manual reconnect requested");
var NETWORK_STATE_CHANGED = /* @__PURE__ */ new Error("connection: browser network state changed");
function sleep(ms, signal) {
  return new Promise((resolve2) => {
    const t = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      resolve2();
    }
  });
}
function waitForAbort(signal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve2) => {
    signal.addEventListener("abort", () => {
      resolve2();
    }, { once: true });
  });
}
var ConnectionController = class {
  source;
  sinks;
  generation = 0;
  attempt = 0;
  current = null;
  retryDelay = null;
  running = false;
  immediateRetry = false;
  networkAvailable = true;
  lastState;
  config;
  constructor(source, sinks = {}, config = {}) {
    this.source = source;
    this.sinks = sinks;
    this.config = resolveConnectionConfig(config);
  }
  /** Whether browser network reports drive {@link ConnectionController.setNetworkAvailable} under the resolved recovery policy. */
  get followsBrowserNetwork() {
    return this.config.followBrowserNetwork;
  }
  /** Idempotent: begin the connect/pump/reconnect loop. */
  start() {
    if (this.running) return;
    this.running = true;
    this.loop();
  }
  /** Stop the loop and abort the current generation source. */
  stop() {
    this.running = false;
    this.current?.abort();
    this.current = null;
    this.retryDelay?.abort();
    this.retryDelay = null;
  }
  /** Reset the retry sequence and replace the current generation or retry delay immediately. */
  reconnect() {
    if (!this.running) return;
    this.attempt = 0;
    this.immediateRetry = true;
    this.emitState("connecting");
    if (!this.isRunning()) return;
    this.current?.abort(MANUAL_RECONNECT);
    this.retryDelay?.abort(MANUAL_RECONNECT);
  }
  /**
  * Suspend automatic retries while offline and restart backoff when the network returns.
  * @param available - whether the browser reports network access.
  */
  setNetworkAvailable(available) {
    if (this.networkAvailable === available) return;
    this.networkAvailable = available;
    this.attempt = 0;
    this.immediateRetry = false;
    if (!this.running) return;
    this.emitState(available ? "connecting" : "disconnected");
    if (!this.isRunning()) return;
    this.current?.abort(NETWORK_STATE_CHANGED);
    this.retryDelay?.abort(NETWORK_STATE_CHANGED);
  }
  backoffCap(attempt) {
    const { backoffBaseMs, backoffFactor, backoffMaxMs } = this.config;
    return Math.min(backoffMaxMs, backoffBaseMs * backoffFactor ** Math.max(0, attempt - 1));
  }
  backoffDelay(attempt) {
    const cap = this.backoffCap(attempt);
    return cap / 2 + Math.random() * (cap / 2);
  }
  /** Re-read retry inputs after a potentially reentrant state sink. */
  isRetryInterrupted(immediate) {
    return this.immediateRetry || !this.networkAvailable && !immediate;
  }
  /** Read through a method: stop() flips the flag across awaits, so narrowing from the loop condition must not stick. */
  isRunning() {
    return this.running;
  }
  /** Re-read both mutable liveness guards after a potentially reentrant sink. */
  isGenerationActive(controller) {
    return this.isRunning() && !controller.signal.aborted;
  }
  async loop() {
    let retry = false;
    while (this.running) {
      if (!this.networkAvailable && !this.immediateRetry) {
        const retryDelay = new AbortController();
        this.retryDelay = retryDelay;
        this.emitState("disconnected");
        await waitForAbort(retryDelay.signal);
        if (this.retryDelay === retryDelay) this.retryDelay = null;
        if (!this.isRunning()) return;
        retry = true;
        continue;
      }
      let manualAttempt = false;
      if (retry) {
        const immediate = this.immediateRetry;
        this.immediateRetry = false;
        if (immediate) this.attempt = 0;
        manualAttempt = immediate;
        const attempt = ++this.attempt;
        this.emitState("connecting");
        if (!this.isRunning()) return;
        if (this.isRetryInterrupted(immediate)) continue;
        if (!immediate) {
          const retryDelay = new AbortController();
          this.retryDelay = retryDelay;
          await sleep(this.backoffDelay(attempt), retryDelay.signal);
          if (this.retryDelay === retryDelay) this.retryDelay = null;
          if (!this.isRunning()) return;
          if (retryDelay.signal.aborted) continue;
        }
        console.warn(`[connection] connection lost, retry #${String(attempt)}`);
        this.callSink(() => {
          this.sinks.onReconnectRequested?.();
        });
        if (!this.isRunning()) return;
      }
      const gen = ++this.generation;
      const ac = new AbortController();
      this.current = ac;
      let sourceReady = false;
      let resolveReady;
      let rejectReady;
      let rejectSourceLost;
      const ready = new Promise((resolve2, reject) => {
        resolveReady = resolve2;
        rejectReady = reject;
      });
      const sourceLost = new Promise((_resolve, reject) => {
        rejectSourceLost = reject;
      });
      const reportReady = (host) => {
        if (sourceReady || gen !== this.generation || !this.isGenerationActive(ac)) return;
        sourceReady = true;
        resolveReady(host);
      };
      const failed = new Promise((resolve2) => {
        const settle = () => {
          if (gen === this.generation && !ac.signal.aborted) ac.abort();
          resolve2();
        };
        Promise.resolve().then(() => this.source(ac.signal, reportReady)).then(() => {
          const error = /* @__PURE__ */ new Error("connection generation ended");
          if (!sourceReady) rejectReady(error);
          rejectSourceLost(error);
          settle();
        }, (error) => {
          const failure = error instanceof Error ? error : new Error("connection generation failed", { cause: error });
          if (!sourceReady) rejectReady(failure);
          rejectSourceLost(failure);
          settle();
        });
      });
      try {
        const host = await Promise.race([waitForReady(ready, this.config, ac.signal), sourceLost]);
        if (ac.signal.aborted) throw new Error("generation aborted during readiness handshake");
        this.attempt = 0;
        this.emitState("connected");
        if (this.isGenerationActive(ac)) this.callSink(() => {
          this.sinks.onConnected?.(host);
        });
      } catch (error) {
        if (!ac.signal.aborted) ac.abort(error);
      }
      await failed;
      if (!this.isRunning()) return;
      if (manualAttempt) this.attempt = 0;
      retry = true;
    }
  }
  /** Deduplicated state emission (sink isolation applies). */
  emitState(state) {
    if (this.lastState === state) return;
    this.lastState = state;
    this.callSink(() => this.sinks.onStateChange?.(state));
  }
  /** Sink exception isolation: a business-layer throw is logged only, never affecting pump or reconnect semantics. */
  callSink(fn) {
    try {
      fn();
    } catch (error) {
      console.error("[connection] connection sink threw:", error);
    }
  }
};
function waitForReady(ready, config, signal) {
  return new Promise((resolve2, reject) => {
    let settled = false;
    const warning = setTimeout(() => {
      console.warn(`[connection] generation is still not ready after ${String(config.generationReadyWarnMs)}ms`);
    }, config.generationReadyWarnMs);
    const timeout = setTimeout(() => {
      const error = /* @__PURE__ */ new Error(`connection generation was not ready within ${String(config.generationReadyTimeoutMs)}ms`);
      console.warn(`[connection] ${error.message}; cancelling generation`);
      finish({ error });
    }, config.generationReadyTimeoutMs);
    const aborted = () => {
      finish({ error: new Error("connection generation aborted", { cause: signal.reason }) });
    };
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(warning);
      clearTimeout(timeout);
      signal.removeEventListener("abort", aborted);
      if ("error" in outcome) reject(outcome.error);
      else resolve2(outcome.value);
    };
    signal.addEventListener("abort", aborted, { once: true });
    ready.then((value) => {
      finish({ value });
    }, (error) => {
      finish({ error });
    });
  });
}
function randomUuid() {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  view.setUint8(6, view.getUint8(6) & 15 | 64);
  view.setUint8(8, view.getUint8(8) & 63 | 128);
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
var CHANNEL_PATTERN = /^\/[A-Za-z0-9._~-]+$/;
var ENDPOINT_SEGMENT_PATTERN = /^[A-Za-z0-9_$.-]+$/;
function createWebConnectionRpc(doFetch, openStream) {
  const send = doFetch ?? ((input, init) => globalThis.fetch(input, init));
  return {
    async call(channel, endpoint, payload, signal) {
      assertTarget(channel, endpoint);
      const rpcId = brandString(randomUuid());
      const message = {
        type: "client-request",
        rpcId,
        method: endpoint,
        payload
      };
      const response = await send(`${channel}/${endpoint}`.slice(1), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(message),
        ...signal === void 0 ? {} : { signal }
      });
      if (!response.ok) throw new Error(`transport failure for ${channel}/${endpoint}: HTTP ${response.status}`);
      const full = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() === "multipart/form-data" ? await parseBinaryResponse(response) : parseConnectionResponse(await response.json());
      signal?.throwIfAborted();
      if (full.rpcId !== rpcId) throw new Error(`rpcId mismatch for ${endpoint}: sent ${rpcId}, got ${full.rpcId}`);
      return full.result;
    },
    ...openStream === void 0 ? {} : { open(channel, endpoint, payload, signal, uplink) {
      assertTarget(channel, endpoint);
      if (channel !== "/api") throw new Error(`connection: worker-local streams require the /api channel, got ${JSON.stringify(channel)}`);
      return openStream(endpoint, payload, signal, uplink);
    } }
  };
}
async function parseBinaryResponse(response) {
  const body = await response.formData();
  const fields = /* @__PURE__ */ new Map();
  for (const [name, value] of body) {
    if (fields.has(name)) throw new TypeError("connection: invalid binary response fields");
    fields.set(name, value);
  }
  const metadata = fields.get("metadata");
  fields.delete("metadata");
  if (typeof metadata !== "string") throw new TypeError("connection: invalid binary response fields");
  const envelope = JSON.parse(metadata);
  const full = parseConnectionResponse(envelope);
  if (!full.result.ok || !isRecord(envelope) || !Array.isArray(envelope.attachments) || envelope.attachments.length === 0) throw new TypeError("connection: invalid binary response result");
  const root = { value: full.result.value };
  for (const attachment of envelope.attachments) {
    if (!isRecord(attachment) || attachment.codec !== "bytes" || typeof attachment.part !== "string" || !Array.isArray(attachment.path)) throw new TypeError("connection: invalid binary response attachment");
    const data = fields.get(attachment.part);
    fields.delete(attachment.part);
    if (!(data instanceof Blob)) throw new TypeError("connection: invalid binary response fields");
    let parent = root;
    let key = "value";
    for (const segment of attachment.path) {
      const value = Reflect.get(parent, key);
      if (typeof value !== "object" || value === null) throw new TypeError("connection: invalid binary response path");
      if (Array.isArray(value)) {
        if (typeof segment !== "number" || !Number.isSafeInteger(segment) || segment < 0 || segment >= value.length) throw new TypeError("connection: invalid binary response path");
      } else if (typeof segment !== "string") throw new TypeError("connection: invalid binary response path");
      if (!Object.hasOwn(value, segment)) throw new TypeError("connection: invalid binary response path");
      parent = value;
      key = segment;
    }
    if (Reflect.get(parent, key) !== null) throw new TypeError("connection: invalid binary response placeholder");
    Object.defineProperty(parent, key, {
      value: new Uint8Array(await data.arrayBuffer()),
      enumerable: true,
      writable: true,
      configurable: true
    });
  }
  if (fields.size !== 0) throw new TypeError("connection: invalid binary response fields");
  return {
    rpcId: full.rpcId,
    result: {
      ok: true,
      value: root.value
    }
  };
}
function parseConnectionResponse(value) {
  if (!isRecord(value) || value.type !== "server-response" || typeof value.rpcId !== "string") throw new TypeError("connection: invalid server-response envelope");
  const result = value.result;
  if (!isRecord(result)) throw new TypeError("connection: invalid server-response result");
  if (result.ok === true) return {
    rpcId: brandString(value.rpcId),
    result: {
      ok: true,
      value: result.value
    }
  };
  if (result.ok !== false || !isRecord(result.error)) throw new TypeError("connection: invalid server-response result");
  const error = result.error;
  if (typeof error.code !== "string" || typeof error.message !== "string" || !isRecord(error.details)) throw new TypeError("connection: invalid server-response failure");
  return {
    rpcId: brandString(value.rpcId),
    result: {
      ok: false,
      error: {
        code: error.code,
        message: error.message,
        details: error.details
      }
    }
  };
}
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function assertTarget(channel, endpoint) {
  const segments = endpoint.split("/");
  if (!CHANNEL_PATTERN.test(channel) || segments.some((segment) => segment === "" || segment === "." || segment === ".." || !ENDPOINT_SEGMENT_PATTERN.test(segment))) throw new Error(`connection: invalid RPC target ${JSON.stringify(`${channel}/${endpoint}`)}`);
}
function isLoopbackHostname(hostname) {
  if (hostname === "localhost" || hostname === "[::1]") return true;
  const parts = hostname.split(".");
  return parts.length === 4 && parts[0] === "127" && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}
function openConnectionWebSocket(path, factory = (url) => new WebSocket(url), baseUrl) {
  const base = baseUrl ?? (typeof document === "undefined" ? void 0 : document.baseURI);
  if (base === void 0) throw new Error("connection: WebSocket carrier requires streamBaseUrl outside a document");
  const url = new URL(path.slice(1), base);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return factory(url.href);
}
function watchBrowserNetwork(controller) {
  const browser = globalThis.window;
  const initiallyAvailable = browser?.navigator?.onLine;
  if (browser === void 0 || initiallyAvailable === void 0) return () => {
  };
  const online = () => {
    controller.setNetworkAvailable(true);
  };
  const offline = () => {
    controller.setNetworkAvailable(false);
  };
  controller.setNetworkAvailable(initiallyAvailable);
  browser.addEventListener("online", online);
  browser.addEventListener("offline", offline);
  return () => {
    browser.removeEventListener("online", online);
    browser.removeEventListener("offline", offline);
  };
}
function installConnection(ctx, options = {}) {
  const pageLocation = options.location;
  const transport = options.transport;
  const recovery = options.recovery ?? {};
  const interactions = options.interactions ?? (pageLocation === void 0 ? "none" : "answer");
  const rpc = transport?.rpc ?? createWebConnectionRpc(transport?.fetch, transport?.openStream);
  let generationSource;
  let owner;
  let generationId = 0;
  let generation;
  let state;
  const generationListeners = /* @__PURE__ */ new Set();
  const stateListeners = /* @__PURE__ */ new Set();
  const publishGeneration = (next) => {
    if (Object.is(generation, next)) return;
    generation = next;
    for (const listener of [...generationListeners]) try {
      listener();
    } catch (error) {
      console.error("[connection] generation listener threw:", error);
    }
  };
  const publishState = (next) => {
    if (state === next) return;
    state = next;
    for (const listener of [...stateListeners]) try {
      listener();
    } catch (error) {
      console.error("[connection] state listener threw:", error);
    }
  };
  const releaseOwner = (current) => {
    if (owner !== current) return;
    owner = void 0;
    current.stopNetworkWatch();
    current.controller.stop();
    publishGeneration(void 0);
    publishState(void 0);
  };
  const handle = {
    interactions,
    openWebSocket: (path) => openConnectionWebSocket(path, transport?.createWebSocket, transport?.streamBaseUrl),
    isLoopback: transport?.ownsHost === true || pageLocation === void 0 || isLoopbackHostname(pageLocation.hostname),
    generation: {
      getSnapshot: () => generation,
      subscribe: (listener) => {
        generationListeners.add(listener);
        return () => {
          generationListeners.delete(listener);
        };
      }
    },
    state: {
      getSnapshot: () => state,
      subscribe: (listener) => {
        stateListeners.add(listener);
        return () => {
          stateListeners.delete(listener);
        };
      }
    },
    rpc,
    reconnect() {
      owner?.controller.reconnect();
    },
    registerGenerationSource(source) {
      if (generationSource !== void 0) throw new Error("connection: a generation source is already registered");
      generationSource = source;
      return () => {
        if (generationSource !== source) return;
        generationSource = void 0;
        const current = owner;
        if (current?.source === source) releaseOwner(current);
      };
    },
    start(sinks, config) {
      if (owner !== void 0) throw new Error("connection: the stream loop is already owned by another consumer");
      const source = generationSource;
      if (source === void 0) throw new Error("connection: no generation source is registered");
      const token = {};
      const ownsGeneration = () => owner?.token === token;
      const controller = new ConnectionController(source, {
        ...sinks,
        onConnected: (host) => {
          const nextGeneration = {
            id: ++generationId,
            host
          };
          publishGeneration(nextGeneration);
          if (!ownsGeneration() || !Object.is(generation, nextGeneration)) return;
          sinks.onConnected?.(host);
        },
        onStateChange: (state2) => {
          if (state2 !== "connected") publishGeneration(void 0);
          if (!ownsGeneration()) return;
          publishState(state2);
          sinks.onStateChange?.(state2);
        }
      }, {
        ...recovery,
        ...config
      });
      const current = {
        token,
        source,
        controller,
        stopNetworkWatch: controller.followsBrowserNetwork ? watchBrowserNetwork(controller) : () => {
        }
      };
      owner = current;
      controller.start();
      return { stop: () => {
        releaseOwner(current);
      } };
    }
  };
  ctx.provide("connection", handle);
}

// packages/transport/readiness.js
async function waitForSessionService(fetcher, signal, { timeoutMs = 15e3, retryMs = 100 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (!signal.aborted && Date.now() < deadline) {
    try {
      const options = {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
        signal: AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, deadline - Date.now()))])
      };
      let response = await fetcher("/api/kode/session-ready", options);
      if (response.status === 204) return true;
      if (response.status === 404 || response.status === 405 || response.ok) {
        response = await fetcher("/api/kode/project-hosts", options);
      }
      if (response.ok) return true;
      if (response.status !== 404 && response.status !== 503) return false;
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (!(error instanceof TypeError) && error.name !== "TimeoutError") throw error;
    }
    signal.throwIfAborted();
    await new Promise((resolve2, reject) => {
      const done = () => {
        signal.removeEventListener("abort", abort);
        resolve2();
      };
      const timer = setTimeout(done, Math.min(retryMs, Math.max(0, deadline - Date.now())));
      const abort = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        reject(signal.reason);
      };
      signal.addEventListener("abort", abort, { once: true });
    });
  }
  signal.throwIfAborted();
  return false;
}

// packages/transport/model-catalog.js
function createModelCatalogReader() {
  const pending = /* @__PURE__ */ new Map();
  const catalogMethod = {
    "/api/models/catalog": "models/catalog",
    "/api/session/modelCatalog": "session/modelCatalog",
    "/api/commands/list": "commands/list",
    "/api/skills/list": "skills/list"
  };
  return async function read(input, init, host, send) {
    const pathname = init?.method === "POST" && typeof init.body === "string" ? new URL(input, "http://localhost/").pathname : "";
    const expectedMethod = catalogMethod[pathname];
    if (!expectedMethod) return send(input, init);
    let envelope;
    try {
      envelope = JSON.parse(init.body);
    } catch {
      return send(input, init);
    }
    if (envelope?.type !== "client-request" || envelope.method !== expectedMethod || typeof envelope.rpcId !== "string") return send(input, init);
    init.signal?.throwIfAborted();
    const { rpcId, ...request } = envelope;
    const key = JSON.stringify([host, input, request, [...new Headers(init.headers).entries()], init.credentials]);
    let entry = pending.get(key);
    if (!entry) {
      const stop = new AbortController();
      entry = { stop, readers: 0 };
      const own = entry;
      entry.promise = Promise.resolve().then(async () => {
        const response = await send(input, { ...init, signal: stop.signal });
        let payload;
        try {
          payload = await response.clone().json();
        } catch {
        }
        return { response, payload: payload?.type === "server-response" && payload.rpcId === rpcId ? payload : void 0, rpcId };
      }).finally(() => {
        if (pending.get(key) === own) pending.delete(key);
      });
      pending.set(key, entry);
    }
    entry.readers++;
    let listener;
    try {
      const aborted = init.signal && new Promise((_, reject) => {
        listener = () => reject(init.signal.reason);
        init.signal.addEventListener("abort", listener, { once: true });
        if (init.signal.aborted) listener();
      });
      const { response, payload, rpcId: original } = await (aborted ? Promise.race([entry.promise, aborted]) : entry.promise);
      if (original === rpcId) return response.clone();
      if (!payload) return send(input, init);
      return new Response(JSON.stringify({ ...payload, rpcId }), { status: response.status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
    } finally {
      if (listener) init.signal.removeEventListener("abort", listener);
      if (--entry.readers === 0 && pending.get(key) === entry) {
        pending.delete(key);
        entry.stop.abort();
      }
    }
  };
}

// packages/transport/preferences.js
async function fetchWithLocalAppearance(input, init, { current, send }) {
  const path = new URL(input, "http://localhost/").pathname;
  let envelope;
  if (init?.method === "POST" && typeof init.body === "string") {
    try {
      envelope = JSON.parse(init.body);
    } catch {
    }
  }
  const namespace = envelope?.payload?.args?.ns;
  if (["/api/settings/mutate", "/api/settings/replace"].includes(path) && namespace === "ui-theme") return send(input, init, "local");
  if (current === "local" || path !== "/api/settings/describe") return send(input, init, current);
  const [remote, local] = await Promise.all([send(input, init, current), send(input, init, "local")]);
  if (!remote.ok) return remote;
  if (!local.ok) return local;
  const [remoteBody, localBody] = await Promise.all([remote.clone().json(), local.json()]);
  if (!remoteBody.result?.ok) return remote;
  if (!localBody.result?.ok) return new Response(JSON.stringify(localBody), { status: local.status, headers: { "content-type": "application/json" } });
  const theme = localBody.result.value.namespaces.find((row) => row.ns === "ui-theme");
  if (!theme) throw new Error("\u5165\u53E3\u4E3B\u673A\u672A\u63D0\u4F9B ui-theme\uFF0C\u65E0\u6CD5\u8BFB\u53D6\u754C\u9762\u5916\u89C2\u3002");
  const rows = remoteBody.result.value.namespaces;
  remoteBody.result.value.namespaces = [...rows.filter((row) => row.ns !== "ui-theme"), theme];
  return new Response(JSON.stringify(remoteBody), { status: remote.status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

// packages/transport/session-creation.js
async function fetchWithWorkspaceSessionCreation(input, init, send) {
  const response = await send(input, init);
  if (!response.ok || init?.method !== "POST" || typeof init.body !== "string" || new URL(input, "http://localhost/").pathname !== "/api/session/create") return response;
  let envelope;
  try {
    envelope = JSON.parse(init.body);
  } catch {
    return response;
  }
  const request = envelope?.payload?.args?.request;
  if (envelope?.type !== "client-request" || envelope.method !== "session/create" || typeof envelope.rpcId !== "string" || typeof request?.workspaceId !== "string" || typeof request.sessionId !== "string" || request.cwd !== void 0) return response;
  let result;
  try {
    result = await response.clone().json();
  } catch {
    return response;
  }
  const error = result?.result?.error;
  if (result?.type !== "server-response" || result.rpcId !== envelope.rpcId || result.result?.ok !== false || error?.code !== "session/agent-busy" || error.details?.reason !== "use subagent delivery for this child session") return response;
  init.signal?.throwIfAborted();
  delete request.sessionId;
  return send(input, { ...init, body: JSON.stringify(envelope) });
}

// packages/transport/connection-progress.js
var import_react = require("react");
var import_client = require("react-dom/client");
var import_dsh_client_ui_primitives = require("@deepseek-ai/dsh-client-ui-primitives");
function showConnectionProgress(label, document2 = globalThis.document) {
  const style = document2.createElement("style");
  style.textContent = `.kode-host-connection-status{position:fixed;z-index:10000;top:16px;left:50%;transform:translateX(-50%);display:flex;align-items:center;gap:10px;padding:12px 18px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:13px var(--ds-font-family-ui,sans-serif);box-shadow:0 4px 16px rgb(0 0 0 / .12);pointer-events:none;animation:kode-host-feedback 150ms ease-out}.kode-host-connection-icon{display:inline-flex;align-items:center;justify-content:center;flex:0 0 16px;width:16px;height:16px}.kode-host-connection-icon>svg{flex:none;display:block}@keyframes kode-host-feedback{from{opacity:0}to{opacity:1}}@media(prefers-reduced-motion:reduce){.kode-host-connection-status,.kode-host-connection-icon *{animation:none}}`;
  const indicator = document2.createElement("div"), spinner = document2.createElement("span"), text = document2.createElement("span");
  indicator.className = "kode-host-connection-status";
  indicator.setAttribute("role", "status");
  indicator.setAttribute("aria-live", "polite");
  spinner.className = "kode-host-connection-icon";
  spinner.setAttribute("aria-hidden", "true");
  text.textContent = label;
  indicator.append(spinner, text);
  document2.head.append(style);
  document2.body.append(indicator);
  const root = (0, import_client.createRoot)(spinner);
  root.render((0, import_react.createElement)(import_dsh_client_ui_primitives.StateDot, { state: "ongoing", size: 16 }));
  const visibility = () => {
    indicator.style.display = document2.hidden ? "none" : "";
  };
  visibility();
  document2.addEventListener("visibilitychange", visibility);
  return () => {
    document2.removeEventListener("visibilitychange", visibility);
    root.unmount();
    indicator.remove();
    style.remove();
  };
}

// packages/transport/interface.js
function installInterfacePreferences(ctx, env = globalThis, options = {}) {
  const key = "kode.interface.v1", endpoint = "/api/kode/interface-preferences", listeners = /* @__PURE__ */ new Set();
  const retryDelays = Array.isArray(options?.retryDelays) ? options.retryDelays : [250, 500, 1e3, 2e3, 4e3];
  const periods = ["today", "month", "all", "follow"];
  const metrics = ["tokens", "tokens_cost", "cost", "none"];
  const quotaModes = ["auto", "custom"];
  const backgroundModes = ["off", "still", "motion"];
  const validIds = (value) => Array.isArray(value) && value.every((id) => typeof id === "string");
  const canonicalId = (id) => {
    const key2 = String(id ?? "").trim().toLowerCase();
    return key2 === "agy" ? "antigravity" : key2;
  };
  const normalizeIds = (list) => [...new Set(list.map(canonicalId).filter(Boolean))];
  const isPlain = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  const validQuotaRings = (value) => isPlain(value) && Object.entries(value).length <= 24 && Object.entries(value).every(([backend, spec]) => {
    if (typeof backend !== "string" || !backend.trim() || backend.length > 48 || !isPlain(spec)) return false;
    if (Object.keys(spec).some((k) => k !== "outer" && k !== "inner")) return false;
    if (typeof spec.outer !== "string" || !spec.outer.trim() || spec.outer.length > 80) return false;
    return spec.inner === void 0 || spec.inner === null || typeof spec.inner === "string" && spec.inner.trim().length > 0 && spec.inner.length <= 80;
  });
  const normalizeQuotaRings = (value) => {
    const out = {};
    for (const [rawKey, spec] of Object.entries(value)) {
      const k = canonicalId(rawKey);
      if (!k) continue;
      const inner = typeof spec.inner === "string" && spec.inner.trim() && spec.inner.trim() !== "none" ? spec.inner.trim() : null;
      out[k] = { outer: spec.outer.trim(), inner };
    }
    return out;
  };
  const sameQuotaRings = (a, b) => {
    if (a === b) return true;
    if (!a || !b) return false;
    const ka = Object.keys(a), kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => b[k] && a[k].outer === b[k].outer && (a[k].inner ?? null) === (b[k].inner ?? null));
  };
  const fieldValidators = {
    tokenIsland: (value) => typeof value === "boolean",
    tokenPeriod: (value) => periods.includes(value),
    tokenMetric: (value) => metrics.includes(value),
    quotaMode: (value) => quotaModes.includes(value),
    autoIncludeNew: (value) => typeof value === "boolean",
    excluded: validIds,
    included: validIds,
    quotaRings: validQuotaRings,
    avatarBackground: (value) => backgroundModes.includes(value)
  };
  const normalize = (value) => {
    const result = {
      tokenIsland: value?.tokenIsland !== false,
      tokenPeriod: periods.includes(value?.tokenPeriod) ? value.tokenPeriod : "today"
    };
    if (metrics.includes(value?.tokenMetric)) result.tokenMetric = value.tokenMetric;
    if (quotaModes.includes(value?.quotaMode)) result.quotaMode = value.quotaMode;
    if (typeof value?.autoIncludeNew === "boolean") result.autoIncludeNew = value.autoIncludeNew;
    if (validIds(value?.excluded)) result.excluded = normalizeIds(value.excluded);
    if (validIds(value?.included)) result.included = normalizeIds(value.included);
    if (validQuotaRings(value?.quotaRings)) result.quotaRings = normalizeQuotaRings(value.quotaRings);
    if (backgroundModes.includes(value?.avatarBackground)) result.avatarBackground = value.avatarBackground;
    return result;
  };
  const sameArray = (a, b) => a === b || Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, index) => item === b[index]);
  const sameSnapshot = (a, b) => a.tokenIsland === b.tokenIsland && a.tokenPeriod === b.tokenPeriod && a.tokenMetric === b.tokenMetric && a.quotaMode === b.quotaMode && a.autoIncludeNew === b.autoIncludeNew && sameArray(a.excluded, b.excluded) && sameArray(a.included, b.included) && sameQuotaRings(a.quotaRings, b.quotaRings) && a.avatarBackground === b.avatarBackground;
  const read = () => {
    try {
      return normalize(JSON.parse(env.localStorage?.getItem(key) ?? "{}"));
    } catch {
      return { tokenIsland: true, tokenPeriod: "today" };
    }
  };
  const valid = (value) => value && typeof value.tokenIsland === "boolean" && periods.includes(value.tokenPeriod);
  let snapshot2 = read();
  const publish = (next) => {
    if (sameSnapshot(snapshot2, next)) return;
    snapshot2 = next;
    for (const listener of listeners) listener();
  };
  const notify = (next) => {
    try {
      env.window?.kodeHost?.request?.("interface-preferences-changed", next);
    } catch {
    }
  };
  const persist = (next) => {
    try {
      env.localStorage?.setItem(key, JSON.stringify(next));
    } catch {
    }
  };
  let disposed = false, retryTimer, retryAttempt = 0, pullInFlight = false, pullQueued = false, writeSeq = 0;
  const clearRetry = () => {
    if (retryTimer !== void 0) {
      clearTimeout(retryTimer);
      retryTimer = void 0;
    }
  };
  const scheduleRetry = () => {
    if (disposed || retryTimer !== void 0 || retryAttempt >= retryDelays.length) return;
    const delay = retryDelays[retryAttempt++];
    retryTimer = setTimeout(() => {
      retryTimer = void 0;
      if (!disposed) void pull();
    }, delay);
    if (typeof retryTimer?.unref === "function") retryTimer.unref();
  };
  const pull = async ({ resetRetry = false } = {}) => {
    if (disposed || typeof env.fetch !== "function") return false;
    if (resetRetry) {
      clearRetry();
      retryAttempt = 0;
    }
    if (pullInFlight) {
      pullQueued = true;
      return false;
    }
    pullInFlight = true;
    const seq = writeSeq;
    let shouldRetry = false;
    try {
      const response = await env.fetch(endpoint, { credentials: "same-origin", cache: "no-store" });
      if (!response?.ok) {
        shouldRetry = response?.status !== 401 && response?.status !== 403;
        return false;
      }
      const remote2 = await response.json();
      if (!valid(remote2)) return false;
      clearRetry();
      retryAttempt = 0;
      if (disposed || seq !== writeSeq) return true;
      const next = normalize(remote2);
      persist(next);
      publish(next);
      notify(next);
      return true;
    } catch {
      shouldRetry = true;
      return false;
    } finally {
      pullInFlight = false;
      if (disposed) {
        clearRetry();
      } else if (pullQueued) {
        pullQueued = false;
        void pull();
      } else if (shouldRetry && seq === writeSeq) {
        scheduleRetry();
      }
    }
  };
  const service = {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot2,
    refresh: () => pull({ resetRetry: true }),
    update(patch) {
      if (!patch || typeof patch !== "object" || Array.isArray(patch) || Object.entries(patch).some(([field, value]) => !Object.hasOwn(fieldValidators, field) || !fieldValidators[field](value))) {
        throw new Error("\u65E0\u6548\u7684\u5218\u6D77\u663E\u793A\u8BBE\u7F6E\u3002");
      }
      const next = normalize({ ...snapshot2, ...patch });
      env.localStorage?.setItem(key, JSON.stringify(next));
      writeSeq += 1;
      clearRetry();
      retryAttempt = 0;
      publish(next);
      notify(next);
      env.fetch?.(endpoint, { method: "PUT", headers: { "content-type": "application/json" }, credentials: "same-origin", body: JSON.stringify(next) })?.catch(() => {
      });
    }
  };
  const changed = (event) => {
    if (event.key === key || event.key === null) publish(read());
  };
  const refreshed = () => {
    void pull({ resetRetry: true });
  };
  env.window?.addEventListener("storage", changed);
  const remote = typeof env.fetch === "function";
  if (remote) {
    void pull();
    env.window?.addEventListener("focus", refreshed);
  }
  ctx.effect(() => () => {
    disposed = true;
    clearRetry();
    env.window?.removeEventListener("storage", changed);
    if (remote) env.window?.removeEventListener("focus", refreshed);
  }, "kode.interface-preferences");
  ctx.provide("kodeInterface", service);
  return service;
}

// packages/transport/notifications.js
function installSessionNotifications(ctx, transport, env = globalThis) {
  const storageKey = "kode.session-notifications.v1", listeners = /* @__PURE__ */ new Set(), runtimeListeners = /* @__PURE__ */ new Set(), streams = /* @__PURE__ */ new Map(), shown = /* @__PURE__ */ new Map(), seen = /* @__PURE__ */ new Set();
  const botListeners = /* @__PURE__ */ new Set();
  let preferences = { completed: true, waiting: true };
  try {
    const saved = JSON.parse(env.localStorage?.getItem(storageKey) ?? "{}");
    for (const key of ["completed", "waiting"]) if (typeof saved[key] === "boolean") preferences[key] = saved[key];
  } catch {
  }
  const systemSettings = /Mac/i.test(env.navigator?.platform ?? "") && /Electron\//.test(env.navigator?.userAgent ?? "");
  let snapshot2, deliveryError = false, lastEvent = null, connection = "connecting";
  const publish = () => {
    snapshot2 = { ...preferences, permission: env.Notification?.permission ?? "unsupported", systemSettings, deliveryError, lastEvent, connection };
    for (const fn of listeners) fn();
  };
  publish();
  const close = (key) => {
    shown.get(key)?.close();
    shown.delete(key);
  };
  const onBotClick = async (host, event) => {
    const call = async (body) => {
      const response = await transport.fetch("/api/kode/bots", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body)
      }, host);
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? "\u65E0\u6CD5\u6253\u5F00\u4F19\u4F34\u5BF9\u8BDD\u3002");
      return result;
    };
    const target = await call({ action: "open_for_notification", id: event.bot, notification_id: event.notification_id });
    if (typeof target.sessionId === "string") {
      await transport.select(host, { sessionId: target.sessionId, ...target.resume ? { resume: true } : {} });
    } else if (typeof target.guiSessionId !== "string") {
      throw new Error("\u627E\u4E0D\u5230\u8FD9\u4E2A\u4F19\u4F34\u7684\u4E3B\u4F1A\u8BDD\u3002");
    }
    await call({ action: "mark_notifications_read", id: event.bot });
  };
  const receive = (host, event) => {
    if (event?.kind === "runtimes-changed") {
      for (const fn of runtimeListeners) try {
        fn(host);
      } catch {
      }
      return;
    }
    if (["bot-notifications-updated", "bot-notifications-snapshot"].includes(event?.kind)) {
      for (const fn of botListeners) try {
        fn(host, event);
      } catch {
      }
      return;
    }
    const botNotice = event?.kind === "bot-notice";
    if (botNotice) {
      if (typeof event.bot !== "string" || typeof event.notification_id !== "string" || typeof event.title !== "string" || typeof event.body !== "string") return;
      if (host === "local" && env.window?.kodeHost && env.document?.documentElement?.dataset?.kodePlatform === "macos") return;
    } else if (!event || typeof event.sessionId !== "string" || typeof event.key !== "string" || !["completed", "question", "approval", "resolved"].includes(event.kind)) return;
    const key = `${host}:${botNotice ? event.notification_id : event.key}`;
    if (event.kind === "resolved") {
      close(key);
      return;
    }
    const id = botNotice ? key : `${host}:${event.id}`;
    if (seen.has(id)) return;
    seen.add(id);
    if (seen.size > 512) seen.delete(seen.values().next().value);
    lastEvent = { kind: event.kind, sessionId: botNotice ? event.session_id : event.sessionId, at: Date.now() };
    publish();
    if (!env.kodeDesktop?.notify && env.Notification?.permission !== "granted" || !botNotice && !(event.kind === "completed" ? preferences.completed : preferences.waiting)) return;
    const label = { completed: "\u672C\u8F6E\u5DF2\u5B8C\u6210", question: "\u7B49\u5F85\u4F60\u56DE\u7B54", approval: "\u7B49\u5F85\u4F60\u6279\u51C6" }[event.kind];
    const title = botNotice ? event.title : `${label} \xB7 Kode`;
    const body = botNotice ? event.body : String(event.title ?? "\u672A\u547D\u540D\u4F1A\u8BDD").slice(0, 160);
    let notification;
    if (env.kodeDesktop?.notify) {
      notification = { close() {
        void env.kodeDesktop.notify({ key, close: true }).catch(() => {
        });
      } };
      void env.kodeDesktop.notify({ key, host, kind: event.kind, sessionId: event.sessionId, title, body }).then((result) => {
        deliveryError = result?.status === "failed";
        publish();
      }).catch(() => {
        deliveryError = true;
        publish();
      });
    } else try {
      notification = new env.Notification(title, { body, tag: key });
    } catch {
      deliveryError = true;
      publish();
      return;
    }
    notification.onerror = () => {
      deliveryError = true;
      publish();
    };
    notification.onshow = () => {
      deliveryError = false;
      publish();
    };
    notification.onclick = () => {
      env.window.focus();
      close(key);
      const open = botNotice ? onBotClick(host, event) : transport.select(host, { sessionId: event.sessionId });
      void open.catch((error) => {
        ctx.logger?.warn?.("\u65E0\u6CD5\u6253\u5F00\u901A\u77E5\u4F1A\u8BDD\uFF1A%s", error.message);
      });
    };
    notification.onclose = () => {
      if (shown.get(key) === notification) shown.delete(key);
    };
    shown.set(key, notification);
    if (event.kind === "completed") {
      const timer = env.setTimeout(() => close(key), 6e4);
      notification.onclose = () => {
        env.clearTimeout(timer);
        if (shown.get(key) === notification) shown.delete(key);
      };
    }
    while (shown.size > 32) close(shown.keys().next().value);
  };
  const connect = () => {
    const host = transport.current;
    if (transport.getSnapshot().switching || streams.has(host) || !env.EventSource) return;
    const events = new env.EventSource(transport.path("/api/kode/notifications", host));
    events.onopen = () => {
      connection = "connected";
      publish();
    };
    events.onerror = () => {
      connection = "reconnecting";
      publish();
    };
    events.onmessage = (event) => {
      try {
        receive(host, JSON.parse(event.data));
      } catch (error) {
        deliveryError = true;
        publish();
        ctx.logger?.warn?.("\u4F1A\u8BDD\u901A\u77E5\u5904\u7406\u5931\u8D25\uFF1A%s", error.message);
      }
    };
    streams.set(host, events);
  };
  const service = {
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    getSnapshot: () => snapshot2,
    onRuntimesChanged: (fn) => {
      runtimeListeners.add(fn);
      return () => runtimeListeners.delete(fn);
    },
    onBotNotifications: (fn) => {
      botListeners.add(fn);
      return () => botListeners.delete(fn);
    },
    update(patch) {
      for (const key of ["completed", "waiting"]) if (typeof patch[key] === "boolean") preferences[key] = patch[key];
      try {
        env.localStorage?.setItem(storageKey, JSON.stringify(preferences));
      } catch {
      }
      for (const key of shown.keys()) close(key);
      publish();
    },
    async enable() {
      if (env.Notification?.permission === "default") await env.Notification.requestPermission();
      publish();
      if (systemSettings) await service.openSettings();
    },
    async openSettings() {
      if (env.kodeDesktop?.openNotificationSettings) return env.kodeDesktop.openNotificationSettings();
      const response = await transport.fetch("/api/kode/notification-settings", { method: "POST" }, "local");
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error ?? "\u65E0\u6CD5\u6253\u5F00\u7CFB\u7EDF\u8BBE\u7F6E\uFF0C\u8BF7\u624B\u52A8\u6253\u5F00\u201C\u7CFB\u7EDF\u8BBE\u7F6E \u2192 \u901A\u77E5\u201D\u3002");
      }
    }
  };
  const stopNativeClicks = env.kodeDesktop?.onNotificationClick?.((key) => shown.get(key)?.onclick?.());
  connect();
  const unsubscribe = transport.subscribe(connect);
  const onFocus = () => publish();
  env.window.addEventListener("focus", onFocus);
  ctx.provide("kodeNotifications", service);
  ctx.effect(() => () => {
    stopNativeClicks?.();
    unsubscribe();
    env.window.removeEventListener("focus", onFocus);
    for (const stream of streams.values()) stream.close();
    for (const key of shown.keys()) close(key);
    listeners.clear();
    runtimeListeners.clear();
    botListeners.clear();
  }, "kode.notifications");
  return service;
}

// packages/transport/navigation.js
async function readHostSession(sessionId, host, fetchHost, signal) {
  const query = new URLSearchParams({ summary: sessionId });
  try {
    const response = await fetchHost(`/api/kode/native-sessions?${query}`, {
      cache: "no-store",
      signal: AbortSignal.any([signal, AbortSignal.timeout(2e3)])
    }, host);
    if (!response.ok) return;
    const data = await response.json();
    if (!signal.aborted && data.summary?.sessionId === sessionId) return data;
  } catch {
  }
}
async function openSessionTarget(ctx, target, signal, fetchHost, catalogRead = false) {
  signal.throwIfAborted();
  if (target.resume) {
    await ctx.get("workspaces").unarchiveSession(target.sessionId);
    signal.throwIfAborted();
  }
  const sessions = ctx.get("sessions");
  const missing = () => sessions?.list && !sessions.list.getSnapshot().byId[target.sessionId] && !sessions.subagentAddress?.(target.sessionId);
  const checkHost = () => {
    signal.throwIfAborted();
    if (ctx.get("sessions") !== sessions) throw new Error("\u4F1A\u8BDD\u4E3B\u673A\u5DF2\u5207\u6362\uFF0C\u8BF7\u91CD\u65B0\u6253\u5F00\u3002");
  };
  if (target.resume) {
    await sessions.refresh();
    checkHost();
  }
  if (missing()) {
    let lookupError;
    if (fetchHost && sessions.handleSessionAdded) {
      const query = new URLSearchParams({ summary: target.sessionId });
      try {
        const response = await fetchHost(`/api/kode/native-sessions?${query}`, { cache: "no-store", signal });
        const data = await response.json();
        checkHost();
        if (response.ok && data.summary?.sessionId === target.sessionId) {
          if (missing()) sessions.handleSessionAdded(data.summary);
        } else lookupError = data.error;
      } catch (error) {
        checkHost();
        lookupError = error.message;
      }
    }
    if (missing() && !target.resume && !catalogRead) {
      await sessions.refresh();
      checkHost();
    }
    if (missing()) throw new Error(lookupError || "\u5F53\u524D\u4E3B\u673A\u7684 DSH \u76EE\u5F55\u4E2D\u627E\u4E0D\u5230\u6B64\u4F1A\u8BDD\u3002");
  }
  checkHost();
  const ui = ctx.get("uiWorkspace"), layout = ctx.get("layout");
  if (!ui || !layout) throw new Error("\u4F1A\u8BDD\u89C6\u56FE\u5C1A\u672A\u5C31\u7EEA\uFF0C\u8BF7\u91CD\u8BD5\u3002");
  layout.beginNavigation();
  await ui.openSession(target.sessionId);
}
async function openWorkspaceTarget(ctx, target, signal) {
  signal.throwIfAborted();
  const workspaces = ctx.get("workspaces");
  let { workspaceId } = target;
  if (!workspaces.list.getSnapshot().items.some((row) => row.workspaceId === workspaceId) && target.workspacePath) {
    const workspace = await workspaces.create({ path: target.workspacePath });
    signal.throwIfAborted();
    workspaceId = workspace.workspaceId;
  }
  const ui = ctx.get("uiWorkspace");
  const options = target.startSession ? target.options : void 0;
  const replaceDraft = options?.whenDraftExists === void 0 ? options?.clearPreviousDraft === true : options.whenDraftExists === "replace";
  if (options?.prompt !== void 0 || replaceDraft) {
    return ui.startSession(workspaceId, options);
  }
  return ui.openWorkspace(workspaceId, void 0, options?.agentPreset === void 0 ? void 0 : { agentPreset: options.agentPreset });
}
function waitForWorkspaceBaseline(list, previousItems, signal) {
  signal.throwIfAborted();
  return new Promise((resolve2, reject) => {
    const finish = (error) => {
      unsubscribe();
      signal.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve2();
    };
    const check = () => {
      const snapshot2 = list.getSnapshot();
      if (snapshot2.phase === "ready" && snapshot2.state === "idle" && snapshot2.items !== previousItems) finish();
    };
    const abort = () => finish(signal.reason);
    const unsubscribe = list.subscribe(check);
    signal.addEventListener("abort", abort, { once: true });
    check();
  });
}

// packages/transport/client-source.js
var inject = [];
function sessionCatalogError(sessions) {
  const snapshot2 = sessions.manager?.getListSnapshot?.() ?? sessions.list.getSnapshot();
  if (snapshot2.state === "error") return new Error(snapshot2.error?.message || "\u65E0\u6CD5\u8BFB\u53D6\u76EE\u6807\u4E3B\u673A\u4F1A\u8BDD\u3002");
}
async function apply(ctx) {
  const interfacePreferences = installInterfacePreferences(ctx);
  const startup = new AbortController();
  ctx.effect(() => () => startup.abort(new Error("Host transport unloaded")), "kode.transport-startup");
  await waitForSessionService(fetch, startup.signal);
  if (!startup.signal.aborted) void interfacePreferences?.refresh?.();
  let current = "local", switching = false, revision = 0;
  let navigation, catalogTransition, previousWorkspaceItems, rememberedLocalSummary, catalogHost = current;
  let priorSessionIds = /* @__PURE__ */ new Set();
  const lastSessions = /* @__PURE__ */ new Map();
  const listeners = /* @__PURE__ */ new Set(), publish = () => {
    snapshot2 = { current, switching, revision, catalogHost, priorSessionIds };
    for (const fn of listeners) fn();
  };
  let snapshot2 = { current, switching, revision, catalogHost, priorSessionIds };
  const pathFor = (input, host = current) => {
    const url = new URL(input, window.location.href);
    if (url.origin !== window.location.origin && !["ws:", "wss:"].includes(url.protocol)) throw new Error("Unsupported cross-origin Host path");
    return host === "local" ? url.pathname + url.search : `/api/kode/transport/${encodeURIComponent(host)}${url.pathname}${url.search}`;
  };
  const fetchHost = (input, init, host = current) => fetch(pathFor(input, host), { ...init, credentials: "same-origin" });
  const installModuleGuard = (scope, modules) => {
    const entries = modules?.entries;
    if (!entries || typeof entries.sync !== "function") return;
    const hadOwnSync = Object.hasOwn(entries, "sync");
    const hadOwnReload = Object.hasOwn(entries, "reload");
    const originalSync = entries.sync;
    const originalReload = entries.reload;
    scope.effect(() => {
      entries.sync = function sync(graph) {
        if (current !== "local") return Promise.resolve();
        return originalSync.call(this, graph);
      };
      if (typeof originalReload === "function") {
        entries.reload = function reload(id, rev) {
          if (current !== "local") return Promise.resolve();
          return originalReload.call(this, id, rev);
        };
      }
      return () => {
        if (hadOwnSync) entries.sync = originalSync;
        else delete entries.sync;
        if (typeof originalReload === "function") {
          if (hadOwnReload) entries.reload = originalReload;
          else delete entries.reload;
        }
      };
    }, "kode.transport-module-guard");
  };
  if (typeof ctx.inject === "function") ctx.inject(["modules"], (scope) => installModuleGuard(scope, scope.modules));
  else installModuleGuard(ctx, ctx.get?.("modules"));
  ctx.effect(() => {
    const previous = globalThis.__DSH_FILE_UPLOAD__;
    const hooks = { ...previous, fetch: (input, init) => {
      const host = current;
      return previous?.fetch ? previous.fetch(host === "local" ? input : pathFor(input, host), init) : fetchHost(input, init, host);
    } };
    globalThis.__DSH_FILE_UPLOAD__ = hooks;
    return () => {
      if (globalThis.__DSH_FILE_UPLOAD__ !== hooks) return;
      if (previous === void 0) delete globalThis.__DSH_FILE_UPLOAD__;
      else globalThis.__DSH_FILE_UPLOAD__ = previous;
    };
  }, "kode.transport-file-upload");
  const readModelCatalog = createModelCatalogReader();
  const carrier = globalThis.__DSH_TRANSPORT__;
  installConnection(ctx, { location: window.location, transport: {
    ...carrier,
    fetch: (input, init) => {
      const host = current;
      return readModelCatalog(input, init, `${host}:${revision}`, (path, request) => fetchWithWorkspaceSessionCreation(path, request, (target, options) => fetchWithLocalAppearance(target, options, { current: host, send: fetchHost })));
    },
    createWebSocket: (input) => {
      const base = carrier?.streamBaseUrl ?? window.location.href;
      const original = new URL(input, base);
      const url = new URL(current === "local" ? original.pathname + original.search : `/api/kode/transport-ws?host=${encodeURIComponent(current)}&path=${encodeURIComponent(original.pathname + original.search)}`, base);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      return carrier?.createWebSocket ? carrier.createWebSocket(url.href) : new WebSocket(url);
    }
  } });
  const ready = (previous, signal) => new Promise((resolve2, reject) => {
    let unsubscribe = () => {
    };
    const done = (error) => {
      unsubscribe();
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      error ? reject(error) : resolve2();
    };
    const check = () => {
      const value = ctx.connection.generation.getSnapshot();
      if (value && value.id !== previous) done();
    };
    const abort = () => done(signal.reason ?? new Error("Host switch cancelled"));
    const timer = setTimeout(() => done(new Error("\u8FDE\u63A5\u4E3B\u673A\u8D85\u65F6\uFF0C\u8BF7\u91CD\u8BD5\u3002")), 2e4);
    unsubscribe = ctx.connection.generation.subscribe(check);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    else check();
  });
  function watchCatalogs(host, previousItems) {
    const controller = new AbortController();
    catalogTransition = controller;
    previousWorkspaceItems = previousItems;
    const { signal } = controller;
    const sessions = ctx.get("sessions"), workspaces = ctx.get("workspaces");
    const sessionCatalog = Promise.resolve().then(() => sessions.refresh());
    const workspaceCatalog = waitForWorkspaceBaseline(workspaces.list, previousItems, signal);
    void Promise.all([sessionCatalog, workspaceCatalog]).then(() => {
      if (signal.aborted || current !== host || sessionCatalogError(sessions)) return;
      catalogHost = host;
      publish();
    }).catch(() => {
    });
    return sessionCatalog;
  }
  const service = {
    get current() {
      return current;
    },
    path: pathFor,
    fetch: fetchHost,
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    getSnapshot: () => snapshot2,
    async select(host, target = {}) {
      if (switching) throw new Error("\u6B63\u5728\u5207\u6362\u4E3B\u673A\uFF0C\u8BF7\u7A0D\u5019\u3002");
      const ui = ctx.get("uiWorkspace"), layout = ctx.get("layout"), sessions = ctx.get("sessions"), workspaces = ctx.get("workspaces");
      if (!ui || !layout || !sessions || !workspaces) throw new Error("\u5DE5\u4F5C\u533A\u5C1A\u672A\u5C31\u7EEA\u3002");
      navigation?.abort(new Error("Host navigation superseded"));
      navigation = new AbortController();
      const signal = navigation.signal;
      let opened, catalogRead = false;
      if (host !== current) {
        let hideProgress;
        const progressTimer = setTimeout(() => {
          hideProgress = showConnectionProgress(host === "local" ? "\u6B63\u5728\u8FD4\u56DE\u6B64\u8BA1\u7B97\u673A\u2026" : "\u6B63\u5728\u8FDE\u63A5 SSH \u4E3B\u673A\u2026");
        }, 350);
        switching = true;
        publish();
        const previousHost = current;
        const previousList = sessions.list.getSnapshot();
        if (catalogHost === current) {
          const selected = Object.values(previousList.byId).find((row) => row.retainedBy?.mainView > 0);
          if (selected) lastSessions.set(current, selected.id);
          else lastSessions.delete(current);
          if (current === "local") {
            const archived = workspaces.list.getSnapshot().archivedSessionIds;
            rememberedLocalSummary = selected?.cwd && selected.blank === false && !selected.origin && !archived?.includes(selected.id) ? {
              sessionId: selected.id,
              cwd: selected.cwd,
              updatedAt: selected.updatedAt,
              agentAvailable: false,
              running: false,
              blank: false
            } : void 0;
          }
        }
        const remembered = !target.sessionId && !target.workspaceId && !target.create ? lastSessions.get(host) : void 0;
        const id = !target.resume && (target.sessionId ?? remembered);
        const warmLocal = host === "local" && id && id === remembered && rememberedLocalSummary?.sessionId === id;
        try {
          if (host !== "local") {
            const response = await fetch("/api/kode/project-hosts", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "prepare", id: host }), signal });
            const value = await response.json();
            if (!response.ok) throw new Error(value.error ?? "\u65E0\u6CD5\u8FDE\u63A5\u4E3B\u673A\u3002");
          }
          const lookup = id && !warmLocal && readHostSession(id, host, fetchHost, signal);
          if (typeof ui.clearMain !== "function") throw new Error("\u5F53\u524D dsh \u7248\u672C\u4E0D\u652F\u6301\u4E3B\u673A\u4F1A\u8BDD\u91CA\u653E\u3002");
          layout.beginNavigation();
          ui.clearMain();
          await new Promise((resolve2) => requestAnimationFrame(() => requestAnimationFrame(resolve2)));
          signal.throwIfAborted();
          const generation = ctx.connection.generation.getSnapshot()?.id;
          const previousItems = workspaces.list.getSnapshot().items;
          const staleSessions = sessions.list.getSnapshot();
          const previousIds = new Set(staleSessions.ids ?? Object.keys(staleSessions.byId));
          catalogTransition?.abort();
          catalogHost = null;
          priorSessionIds = previousIds;
          current = host;
          revision++;
          publish();
          const connectionReady = ready(generation, signal);
          ctx.connection.reconnect();
          await connectionReady;
          const sessionCatalog = watchCatalogs(host, previousItems);
          const found = warmLocal ? { summary: rememberedLocalSummary } : lookup && await lookup;
          signal.throwIfAborted();
          const catalog = ctx.get("sessions");
          if (found && catalog?.handleSessionAdded && (target.sessionId || !found.archived)) {
            catalog.handleSessionAdded(found.summary);
            opened = found.summary.sessionId;
          } else if (target.sessionId && !target.resume) {
            await sessionCatalog;
            signal.throwIfAborted();
            catalogRead = true;
            const refreshError = sessionCatalogError(catalog);
            if (refreshError) throw refreshError;
            const row = catalog.list.getSnapshot().byId[target.sessionId];
            if (row && previousIds.has(target.sessionId)) {
              const remote = ctx.get("remote");
              const result = await remote?.session?.list({});
              signal.throwIfAborted();
              if (!result?.ok || !result.value.items.some((item) => item.sessionId === target.sessionId)) {
                throw new Error("\u5F53\u524D\u4E3B\u673A\u7684 DSH \u76EE\u5F55\u4E2D\u627E\u4E0D\u5230\u6B64\u4F1A\u8BDD\u3002");
              }
            }
          }
        } catch (error) {
          if (!signal.aborted && current !== previousHost) {
            catalogTransition?.abort();
            const interruptedList = ctx.get("sessions").list.getSnapshot();
            priorSessionIds = new Set(interruptedList.ids ?? Object.keys(interruptedList.byId));
            const interruptedItems = ctx.get("workspaces").list.getSnapshot().items;
            current = previousHost;
            revision++;
            publish();
            const generation = ctx.connection.generation.getSnapshot()?.id;
            const reconnect = ready(generation, signal);
            ctx.connection.reconnect();
            void reconnect.then(() => {
              if (!signal.aborted && current === previousHost) watchCatalogs(previousHost, interruptedItems);
            }).catch(() => {
            });
          }
          throw error;
        } finally {
          clearTimeout(progressTimer);
          hideProgress?.();
          switching = false;
          publish();
        }
      }
      signal.throwIfAborted();
      if (opened) {
        ctx.get("layout").beginNavigation();
        await ctx.get("uiWorkspace").openSession(opened);
        lastSessions.set(host, opened);
      } else if (target.sessionId) {
        await openSessionTarget(ctx, target, signal, catalogRead ? void 0 : fetchHost, catalogRead);
        lastSessions.set(host, target.sessionId);
      } else if (target.workspaceId) {
        if (catalogHost !== host) {
          const waitSignal = AbortSignal.any([signal, AbortSignal.timeout(15e3)]);
          try {
            await waitForWorkspaceBaseline(ctx.get("workspaces").list, previousWorkspaceItems, waitSignal);
          } catch (error) {
            signal.throwIfAborted();
            if (waitSignal.aborted) throw new Error("\u5DE5\u4F5C\u533A\u76EE\u5F55\u8BFB\u53D6\u8D85\u65F6\u3002");
            throw error;
          }
        }
        await openWorkspaceTarget(ctx, target, signal);
      } else if (target.create) {
        window.dispatchEvent(new CustomEvent("kode-create-project", { detail: { name: target.name ?? "" } }));
      }
    }
  };
  ctx.provide("kodeTransport", service);
  installSessionNotifications(ctx, service);
  ctx.effect(() => () => {
    navigation?.abort(new Error("Host transport unplugged"));
    catalogTransition?.abort();
    listeners.clear();
  }, "kode.transport");
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  apply,
  inject
});

return module.exports}})
