// Preserve JSON values while omitting JS-only undefined object fields.
export function cleanToolResult(value) {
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
