/**
 * Byte-budgeted LRU cache for parsed session histories, previews, and DTOs.
 * Keeps V8 heap and external memory bounded even when large JSONL/zstd logs
 * are inspected.
 */
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024

export function estimateBytes(value, seen = new WeakSet(), depth = 0) {
  if (value === null || value === undefined) return 8
  const type = typeof value
  if (type === 'string') return Buffer.byteLength(value, 'utf8') + 32
  if (type === 'number' || type === 'boolean') return 8
  if (type === 'bigint') return 16
  if (type !== 'object') return 16
  if (Buffer.isBuffer(value)) return value.byteLength + 32
  if (ArrayBuffer.isView(value)) return value.byteLength + 32
  if (value instanceof ArrayBuffer) return value.byteLength + 32
  if (seen.has(value) || depth > 8) return 16
  seen.add(value)
  if (Array.isArray(value)) {
    let total = 32
    for (let i = 0; i < value.length; i++) total += estimateBytes(value[i], seen, depth + 1)
    return total
  }
  if (value instanceof Map) {
    let total = 48
    for (const [k, v] of value) total += estimateBytes(k, seen, depth + 1) + estimateBytes(v, seen, depth + 1)
    return total
  }
  if (value instanceof Set) {
    let total = 48
    for (const v of value) total += estimateBytes(v, seen, depth + 1)
    return total
  }
  let total = 48
  for (const key of Object.keys(value)) {
    total += Buffer.byteLength(key, 'utf8') + 16 + estimateBytes(value[key], seen, depth + 1)
  }
  return total
}

export class ByteBudgetLruCache {
  constructor({ maxBytes = DEFAULT_MAX_BYTES, maxEntries = Infinity, sizeOf = estimateBytes } = {}) {
    this.maxBytes = Math.max(0, Number.isFinite(maxBytes) ? maxBytes : DEFAULT_MAX_BYTES)
    this.maxEntries = Number.isFinite(maxEntries) && maxEntries > 0 ? maxEntries : Infinity
    this.sizeOf = sizeOf
    this.entries = new Map()
    this.totalBytes = 0
    this.evictions = 0
    this.hits = 0
    this.misses = 0
  }

  get size() {
    return this.entries.size
  }

  has(key) {
    return this.entries.has(key)
  }

  peek(key) {
    return this.entries.get(key)?.value
  }

  get(key) {
    const entry = this.entries.get(key)
    if (!entry) {
      this.misses++
      return undefined
    }
    this.hits++
    this.entries.delete(key)
    this.entries.set(key, entry)
    return entry.value
  }

  set(key, value, explicitBytes) {
    const existing = this.entries.get(key)
    if (existing) {
      this.totalBytes -= existing.bytes
      this.entries.delete(key)
    }
    const bytes = Math.max(1, Number.isFinite(explicitBytes) ? explicitBytes : this.sizeOf(value))
    // Never allow a single oversized payload to blow past the byte budget.
    if (this.maxBytes === 0 || bytes > this.maxBytes) {
      this.evictions++
      return false
    }
    this.entries.set(key, { value, bytes })
    this.totalBytes += bytes
    this.evictToBudget()
    return true
  }

  evictToBudget() {
    while (this.entries.size > 0 && (this.totalBytes > this.maxBytes || this.entries.size > this.maxEntries)) {
      const oldestKey = this.entries.keys().next().value
      const oldest = this.entries.get(oldestKey)
      this.entries.delete(oldestKey)
      this.totalBytes -= oldest.bytes
      this.evictions++
    }
    if (this.totalBytes < 0) this.totalBytes = 0
  }

  delete(key) {
    const existing = this.entries.get(key)
    if (!existing) return false
    this.totalBytes -= existing.bytes
    if (this.totalBytes < 0) this.totalBytes = 0
    return this.entries.delete(key)
  }

  clear() {
    this.entries.clear()
    this.totalBytes = 0
  }

  keys() {
    return this.entries.keys()
  }

  stats() {
    return {
      entries: this.entries.size,
      bytes: this.totalBytes,
      maxBytes: this.maxBytes,
      evictions: this.evictions,
      hits: this.hits,
      misses: this.misses,
    }
  }
}
