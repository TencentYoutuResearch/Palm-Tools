// Preserve JSON values while omitting JS-only undefined object fields.
export function cleanToolResult(value) {
  if (value === undefined) return null
  // Decimal text preserves every digit outside the JSON number range.
  if (typeof value === 'bigint') return value.toString()
  // JSON round-tripping would silently turn these numbers into null or zero.
  if (typeof value === 'number') {
    if (Object.is(value, -0)) return '-0'
    if (!Number.isFinite(value)) return String(value)
  }
  if (Array.isArray(value)) return Array.from(value, item => item === undefined ? null : cleanToolResult(item))
  if (value !== null && typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value)
    if (prototype === Object.prototype || prototype === null) {
      return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)
        .map(([key, item]) => [key, cleanToolResult(item)]))
    }
  }
  return value
}
