export const WINDOWS_TITLEBAR_OVERLAY_HEIGHT = 32

export function parseCssRgb(value) {
  const match = /^rgba?\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})(?:[\s,/]+([\d.]+))?\s*\)$/i
    .exec(String(value ?? '').trim())
  if (!match) return null
  const [r, g, b] = match.slice(1, 4).map(Number)
  if ([r, g, b].some(channel => channel > 255)) return null
  const alpha = match[4] === undefined ? 1 : Number(match[4])
  if (!Number.isFinite(alpha) || alpha === 0) return null
  return { r, g, b }
}

/** Initial/base caption surface (startup cover, TUI fallback). */
export function windowsTitleBarOverlayForTheme(dark) {
  return {
    color: dark ? '#0d0f0e' : '#f7f7f3',
    symbolColor: dark ? '#edefeb' : '#171a18',
    height: WINDOWS_TITLEBAR_OVERLAY_HEIGHT,
  }
}

/** Match the native caption buttons to the DSH frame's own caption row. */
export function windowsTitleBarOverlayForColor(value) {
  const rgb = parseCssRgb(value)
  if (!rgb) return null
  const luminance = 0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b
  return {
    color: `rgb(${rgb.r}, ${rgb.g}, ${rgb.b})`,
    symbolColor: luminance > 150 ? '#0f1115' : '#edefeb',
    height: WINDOWS_TITLEBAR_OVERLAY_HEIGHT,
  }
}
