import { createHash } from 'node:crypto'
import { appendFile, rename, stat } from 'node:fs/promises'

const maximumBytes = 1024 * 1024
export const diagnosticId = value => createHash('sha256').update(String(value)).digest('hex').slice(0, 16)

export const RENDERER_ERROR_EVENTS = new Set([
  'js-error',
  'unhandledrejection',
  'blank-page',
  'stylesheet-load-failed',
  'token-form-cooldown',
])

export const FIRST_INTERACTION_EVENTS = new Set([
  'dsh-startup',
  'first-interaction',
  'first-paint',
  'first-contentful-paint',
  'dsh-hydrated',
])

export const STARTUP_STAGES = new Set([
  'session-directory-loaded',
  'session-directory-complete',
  'session-opened',
  'composer-editable',
  'partners-rendered',
  'partner-avatars-loaded',
  'session-agent-metadata-loaded',
  'default-agent-metadata-loaded',
  'session-agent-model-loaded',
  'default-agent-model-loaded',
  'first-paint',
  'first-contentful-paint',
  'first-interaction',
  'hydrated',
])

const STARTUP_METRIC_KEYS = new Map([
  ['page_ms', 'pageMs'],
  ['pageMs', 'pageMs'],
  ['elapsed_ms', 'rendererElapsedMs'],
  ['elapsedMs', 'rendererElapsedMs'],
  ['duration_ms', 'durationMs'],
  ['durationMs', 'durationMs'],
  ['count', 'count'],
])

export const WALLPAPER_DIAGNOSTIC_EVENT = 'wallpaper-timing'
export const WALLPAPER_DIAGNOSTIC_WINDOW_MS = 10_000
export const WALLPAPER_DIAGNOSTIC_MAX_PER_WINDOW = 64

export const CONSOLE_ERROR_DIAGNOSTIC_WINDOW_MS = 10_000
export const CONSOLE_ERROR_DIAGNOSTIC_MAX_PER_WINDOW = 64

export const WALLPAPER_TIMING_STAGES = new Set([
  'session-opened',
  'avatar-library-ready',
  'video-src-set',
  'loadeddata',
  'canplay',
  'playing',
  'video-error',
])

export const WALLPAPER_TIMING_MODES = new Set(['off', 'still', 'motion'])
export const WALLPAPER_HOST_KINDS = new Set(['local', 'remote'])
export const WALLPAPER_ERROR_KINDS = new Set([
  'AbortError',
  'NotAllowedError',
  'NotSupportedError',
  'MediaError',
  'MediaError(1)',
  'MediaError(2)',
  'MediaError(3)',
  'MediaError(4)',
  'PlayError',
])

/** Hash a fragment or URL route without retaining origins, paths or queries. */
export function diagnosticRoute(raw) {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    try {
      const url = new URL(trimmed)
      const hash = url.hash.replace(/^#/, '')
      return diagnosticId(hash || url.pathname || '/')
    } catch {
      return undefined
    }
  }
  const normalized = trimmed.replace(/^#/, '')
  return normalized ? diagnosticId(normalized) : undefined
}

/** Extract whitelisted hydration/first-interaction stage & numeric timings only. */
export function startupDiagnostics(params) {
  const result = { phase: 'dsh-hydration' }
  const text = typeof params?.message === 'string' ? params.message.trim().slice(0, 512) : ''
  const tokens = text ? text.split(/\s+/) : []
  const rawStage = typeof params?.stage === 'string' ? params.stage.trim() : tokens[0]
  if (rawStage && STARTUP_STAGES.has(rawStage)) result.stage = rawStage
  for (const [sourceKey, targetKey] of STARTUP_METRIC_KEYS) {
    const value = params?.[sourceKey]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      result[targetKey] = Math.round(value)
    }
  }
  for (const token of tokens) {
    const eq = token.indexOf('=')
    if (eq <= 0) continue
    const targetKey = STARTUP_METRIC_KEYS.get(token.slice(0, eq))
    if (!targetKey || targetKey in result) continue
    const rawValue = token.slice(eq + 1)
    if (!/^\d+(?:\.\d+)?$/.test(rawValue)) continue
    const numeric = Number(rawValue)
    if (Number.isFinite(numeric) && numeric >= 0) result[targetKey] = Math.round(numeric)
  }
  return result
}

/** Extract whitelisted wallpaper timing stage, sanitized flags/enums & numeric timings only. */
export function wallpaperDiagnostics(params) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return null
  const rawStage = typeof params.stage === 'string' ? params.stage.trim() : ''
  if (!rawStage || !WALLPAPER_TIMING_STAGES.has(rawStage)) return null
  const result = { phase: 'dsh-wallpaper', stage: rawStage }
  if (typeof params.navId === 'number' && Number.isSafeInteger(params.navId) && params.navId >= 1 && params.navId <= 1_000_000_000) {
    result.navId = params.navId
  }
  for (const key of ['elapsedMs', 'rendererElapsedMs']) {
    const value = params[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER) {
      result.rendererElapsedMs = Math.max(0, Math.round(value))
      break
    }
  }
  if (typeof params.pageMs === 'number' && Number.isFinite(params.pageMs) && params.pageMs >= 0 && valueSafeMs(params.pageMs)) {
    result.pageMs = Math.max(0, Math.round(params.pageMs))
  }
  for (const flag of ['hintUsed', 'cacheLikely', 'partnerMain', 'pooledHit']) {
    if (typeof params[flag] === 'boolean') result[flag] = params[flag]
  }
  if (typeof params.hostKind === 'string' && WALLPAPER_HOST_KINDS.has(params.hostKind)) {
    result.hostKind = params.hostKind
  }
  if (typeof params.mode === 'string' && WALLPAPER_TIMING_MODES.has(params.mode)) {
    result.mode = params.mode
  }
  if (typeof params.readyState === 'number' && Number.isInteger(params.readyState) && params.readyState >= 0 && params.readyState <= 4) {
    result.readyState = params.readyState + 0
  }
  if (rawStage === 'video-error' && typeof params.errorKind === 'string' && WALLPAPER_ERROR_KINDS.has(params.errorKind)) {
    result.errorKind = params.errorKind
  }
  return result
}

const valueSafeMs = value => value <= Number.MAX_SAFE_INTEGER

/** Bound per-view wallpaper diagnostics to prevent log flooding while allowing sustained benchmarking. */
export function allowWallpaperDiagnostic(record, now = Date.now()) {
  if (!record || typeof record !== 'object') return false
  const timestamp = typeof now === 'number' && Number.isFinite(now) ? now : Date.now()
  const state = record.wallpaperDiagRate
  if (!state || timestamp - state.windowStart >= WALLPAPER_DIAGNOSTIC_WINDOW_MS || timestamp < state.windowStart) {
    record.wallpaperDiagRate = { windowStart: timestamp, count: 1 }
    return true
  }
  if (state.count >= WALLPAPER_DIAGNOSTIC_MAX_PER_WINDOW) return false
  state.count += 1
  return true
}

/** Bound per-view console-error diagnostics so infinite renderer error loops cannot flood disk I/O. */
export function allowConsoleErrorDiagnostic(record, now = Date.now()) {
  if (!record || typeof record !== 'object') return false
  const timestamp = typeof now === 'number' && Number.isFinite(now) ? now : Date.now()
  const state = record.consoleErrorDiagRate
  if (!state || timestamp - state.windowStart >= CONSOLE_ERROR_DIAGNOSTIC_WINDOW_MS || timestamp < state.windowStart) {
    record.consoleErrorDiagRate = { windowStart: timestamp, count: 1 }
    return true
  }
  if (state.count >= CONSOLE_ERROR_DIAGNOSTIC_MAX_PER_WINDOW) return false
  state.count += 1
  return true
}

/** Main-process elapsed offsets since view creation and Electron load milestones. */
export function viewTiming(record, now = Date.now()) {
  const metrics = record?.metrics
  if (!metrics) return {}
  const timing = {}
  const delta = start => (typeof start === 'number' && Number.isFinite(start) ? Math.max(0, Math.round(now - start)) : undefined)
  const elapsedMs = delta(metrics.createdAt)
  if (elapsedMs !== undefined) timing.elapsedMs = elapsedMs
  const loadElapsedMs = delta(metrics.loadStartedAt)
  if (loadElapsedMs !== undefined) timing.loadElapsedMs = loadElapsedMs
  const sinceDomReadyMs = delta(metrics.domReadyAt)
  if (sinceDomReadyMs !== undefined) timing.sinceDomReadyMs = sinceDomReadyMs
  const sinceFinishLoadMs = delta(metrics.finishLoadAt)
  if (sinceFinishLoadMs !== undefined) timing.sinceFinishLoadMs = sinceFinishLoadMs
  return timing
}

/** Keep only hashed node/session ids; an empty scope clears the stale one. */
export function remoteScope(record, params) {
  const scope = Object.fromEntries(['nodeId', 'sessionId'].flatMap(field => {
    const value = params?.[field]
    return typeof value === 'string' || Number.isSafeInteger(value) ? [[field, diagnosticId(value)]] : []
  }))
  if (Object.keys(scope).length) record.remoteScope = scope
  else delete record.remoteScope
  return scope
}

// Renderers can log arbitrary user content. Keep only error classes, strictly
// fixed-enum subscriber labels, React minified error codes, and hashed source
// coordinates, dropping message text, URL queries, paths and credentials.
const SUBSCRIBER_LABEL_MATCHERS = [
  [/^\s*\[client-store\]\s+subscriber failed:/i, 'client-store'],
  [/^\s*\[session-controller\]\s+event feed\s+subscriber failed:/i, 'session-controller:event-feed'],
  [/^\s*\[session-controller\]\s+reference sources\s+subscriber failed:/i, 'session-controller:reference-sources'],
  [/^\s*\[session-controller\]\s+subscriber failed:/i, 'session-controller'],
  [/^\s*\[workspace-controller\]\s+subscriber failed:/i, 'workspace-controller'],
  [/^\s*\[ui-chat\]\s+turn kind nodes\s+subscriber failed:/i, 'ui-chat:turn-kind-nodes'],
  [/^\s*\[ui-chat\]\s+node bottom source\s+\S{1,256}\s+subscriber failed:/i, 'ui-chat:node-bottom-source'],
  [/^\s*\[ui-chat\]\s+node process source\s+\S{1,256}\s+subscriber failed:/i, 'ui-chat:node-process-source'],
  [/^\s*\[ui-chat\]\s+node source\s+\S{1,256}\s+subscriber failed:/i, 'ui-chat:node-source'],
  [/^\s*\[ui-chat\]\s+subscriber failed:/i, 'ui-chat'],
  [/^\s*\[ui-conversation\]\s+definition registry\s+subscriber failed:/i, 'ui-conversation:definition-registry'],
  [/^\s*\[ui-conversation\]\s+location data\s+\S{1,256}\s+subscriber failed:/i, 'ui-conversation:location-data'],
  [/^\s*\[ui-conversation\]\s+subscriber failed:/i, 'ui-conversation'],
  [/^\s*\[ui-session\]\s+absent binding\s+subscriber failed:/i, 'ui-session:absent-binding'],
  [/^\s*\[ui-session\]\s+session binding\s+subscriber failed:/i, 'ui-session:session-binding'],
  [/^\s*\[ui-session\]\s+main binding\s+subscriber failed:/i, 'ui-session:main-binding'],
  [/^\s*\[ui-session\]\s+pending interactions\s+subscriber failed:/i, 'ui-session:pending-interactions'],
  [/^\s*\[ui-session\]\s+subscriber failed:/i, 'ui-session'],
  [/^\s*\[session-status\]\s+(?:session status\s+)?subscriber failed:/i, 'session-status'],
  [/^\s*\[document-previews\]\s+registry\s+subscriber failed:/i, 'document-previews:registry'],
  [/^\s*\[ui-sidebar-right\]\s+tab registry\s+subscriber failed:/i, 'ui-sidebar-right:tab-registry'],
  [/^\s*jobs\s+subscriber failed:/i, 'jobs'],
  [/^\s*client-modules:\s+synchronization\s+subscriber failed\b/i, 'client-modules:synchronization'],
  [/^\s*client-modules:\s+release change\s+subscriber failed\b/i, 'client-modules:release-change'],
  [/^\s*client-modules:\s+synced configuration\s+subscriber failed\b/i, 'client-modules:synced-configuration'],
  [/^\s*client-modules:\s+modules\s+subscriber failed\b/i, 'client-modules:modules'],
  [/^\s*root standard-source\s+subscriber failed:/i, 'root-standard-source'],
  [/^\s*scope-adapter\s+subscriber failed:/i, 'scope-adapter'],
  [/^\s*shortcut configuration\s+subscriber failed:/i, 'shortcut-configuration'],
  [/^\s*locale\s+subscriber crashed:/i, 'locale'],
  [/^\s*\[ui-message-feedback\]\s+subscriber threw:/i, 'ui-message-feedback'],
  [/^\s*\[ui-skill\]\s+lexicon listener failed:/i, 'ui-skill:lexicon'],
  [/^\s*\[connection\]\s+generation listener threw:/i, 'connection:generation'],
  [/^\s*\[connection\]\s+state listener threw:/i, 'connection:state'],
]
export const ALLOWED_SUBSCRIBER_LABELS = Object.freeze(new Set(SUBSCRIBER_LABEL_MATCHERS.map(([, label]) => label)))
export const CONSOLE_ERROR_MAX_FRAMES = 5
export const RENDERER_ERROR_MAX_FRAMES = 24
const SOURCE_FILENAME_PATTERN = /(?:^|[/ (?&])([\w.-]+\.(?:js|mjs|cjs|jsx|ts|tsx))(?:\?[^\s)]*)?(?:#[^\s)]*)?$/
const EXTENSIONLESS_COMBO_PATTERN = /(?:^|[/ (])(combo)(?:\?[^\s)]*)?(?:#[^\s)]*)?$/
const FRAME_LOCATION_COORDS_PATTERN = /:(\d{1,7}):(\d{1,7})$/
const FRAME_V8_LINE_PATTERN = /^\s*at\s+(?:([^\s(][^(]*?)\s+\(([^)\r\n]+)\)|([^\s)\r\n]+))\s*$/
const FRAME_WEBKIT_LINE_PATTERN = /^\s*([^@\s\r\n]+)@([^\s\r\n]+)\s*$/
const FRAME_INLINE_PATTERN = /(?:^|[/ (?&])([\w.-]+\.(?:js|mjs|cjs|jsx|ts|tsx)|combo)(?:\?[^\s)]*?)?:(\d{1,7}):(\d{1,7})(?=\)?(?:\s|$))/g
const FRAME_FN_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$.]{0,63}$/
const DISALLOWED_FN_SUFFIX = /\.(?:js|mjs|cjs|jsx|ts|tsx|com|net|org|io|dev|app|local|internal)$/i

function matchSubscriberLabel(text) {
  for (const [pattern, label] of SUBSCRIBER_LABEL_MATCHERS) {
    if (pattern.test(text)) return label
  }
  return undefined
}

function extractSourceBasename(location) {
  if (typeof location !== 'string' || !location) return undefined
  const bounded = location.slice(0, 2048)
  return bounded.match(SOURCE_FILENAME_PATTERN)?.[1]
    ?? bounded.match(EXTENSIONLESS_COMBO_PATTERN)?.[1]
    ?? undefined
}

function sanitizeFrameFunction(raw) {
  if (typeof raw !== 'string' || !raw) return undefined
  const candidate = raw
    .trim()
    .replace(/^(?:async\s+|new\s+)+/, '')
    .replace(/\s+\[as\s+[^\]]+\]$/, '')
    .trim()
  if (!FRAME_FN_PATTERN.test(candidate)) return undefined
  if (candidate.startsWith('.') || candidate.endsWith('.') || candidate.includes('..')) return undefined
  if ((candidate.match(/\./g)?.length ?? 0) > 2) return undefined
  if (DISALLOWED_FN_SUFFIX.test(candidate)) return undefined
  return diagnosticId(candidate)
}

function parseFrameLocation(location, fnRaw) {
  if (typeof location !== 'string' || !location) return null
  const coords = FRAME_LOCATION_COORDS_PATTERN.exec(location)
  if (!coords) return null
  const urlPart = location.slice(0, coords.index)
  const basename = extractSourceBasename(urlPart)
  if (!basename) return null
  const line = Number(coords[1])
  const column = Number(coords[2])
  if (!Number.isSafeInteger(line) || line < 0 || !Number.isSafeInteger(column) || column < 0) return null
  const fn = sanitizeFrameFunction(fnRaw)
  return {
    ...(fn ? { fn } : {}),
    source: diagnosticId(basename),
    line,
    column,
  }
}

function extractSanitizedFrames(text, maxFrames) {
  if (maxFrames <= 0) return []
  const frames = []
  for (const rawLine of text.split(/\r?\n/)) {
    if (frames.length >= maxFrames) break
    const v8 = FRAME_V8_LINE_PATTERN.exec(rawLine)
    if (v8) {
      const parsed = v8[2] ? parseFrameLocation(v8[2], v8[1]) : parseFrameLocation(v8[3], undefined)
      if (parsed) frames.push(parsed)
      continue
    }
    const webkit = FRAME_WEBKIT_LINE_PATTERN.exec(rawLine)
    if (webkit) {
      const parsed = parseFrameLocation(webkit[2], webkit[1])
      if (parsed) frames.push(parsed)
      continue
    }
    FRAME_INLINE_PATTERN.lastIndex = 0
    let match
    while ((match = FRAME_INLINE_PATTERN.exec(rawLine)) !== null && frames.length < maxFrames) {
      const line = Number(match[2])
      const column = Number(match[3])
      if (!Number.isSafeInteger(line) || line < 0 || !Number.isSafeInteger(column) || column < 0) continue
      frames.push({ source: diagnosticId(match[1]), line, column })
    }
  }
  return frames
}

export function rendererError(message, sourceId, options = {}) {
  const text = String(message ?? '').slice(0, 16000)
  const label = matchSubscriberLabel(text)
  const reactErrorMatch = text.match(/\bReact error #(\d{1,5})\b/i)
    ?? text.match(/\breact\.dev\/errors\/(\d{1,5})\b/i)
    ?? text.match(/\breactjs\.org\/docs\/error-decoder\.html\?invariant=(\d{1,5})\b/i)
  const reactErrorCode = reactErrorMatch ? Number(reactErrorMatch[1]) : undefined
  const sourceFilename = extractSourceBasename(sourceId)
  const maxFrames = Number.isInteger(options?.maxFrames) && options.maxFrames >= 0
    ? Math.min(options.maxFrames, RENDERER_ERROR_MAX_FRAMES)
    : RENDERER_ERROR_MAX_FRAMES
  return {
    errorClass: text.match(/\b(?:TypeError|RangeError|ReferenceError|SyntaxError|Error)\b/)?.[0],
    ...(label ? { label } : {}),
    ...(reactErrorCode !== undefined ? { reactErrorCode } : {}),
    ...(sourceFilename ? { source: diagnosticId(sourceFilename) } : {}),
    // DSH combo URLs carry `?…&rev=` between the filename and :line:column.
    // Origins, full paths, queries, credentials, and arbitrary error text are stripped.
    frames: extractSanitizedFrames(text, maxFrames),
  }
}

const publicResourcePaths = new Set(['/', '/combo', '/combo.js', '/combo.css', '/favicon.ico',
  '/plugins/', '/api/kode/avatars/media', '/api/kode/avatars/background', '/api/kode/terminal-font.ttf'])
const publicBundlePath = /^\/assets\/index-[\w-]{6,32}\.(?:js|css)$/

const resourceInitiators = new Set(['script', 'link', 'css', 'img', 'image', 'iframe',
  'audio', 'video', 'fetch', 'xmlhttprequest', 'beacon', 'other'])

export function resourceTimingDiagnostics(sample) {
  if (!Number.isFinite(sample?.loadEventStart) || !Array.isArray(sample.resources)) return
  const resources = sample.resources.slice(0, 20).flatMap(entry => {
    if (typeof entry?.name !== 'string' || entry.name.length > 16384 ||
        ![entry.startTime, entry.duration, entry.responseEnd].every(value => Number.isFinite(value) && value >= 0)) return []
    try {
      const url = new URL(entry.name)
      if (!['http:', 'https:'].includes(url.protocol)) return []
      // Keep known public entry points. Other paths can encode signed URLs,
      // local filenames, or user data. Hash those paths for correlation.
      const publicPath = publicResourcePaths.has(url.pathname) || publicBundlePath.test(url.pathname)
      return [{
        url: url.origin + (publicPath ? url.pathname : ''),
        ...(!publicPath && { pathId: diagnosticId(url.pathname) }),
        initiatorType: resourceInitiators.has(entry.initiatorType) ? entry.initiatorType : 'other',
        startMs: Math.round(entry.startTime),
        durationMs: Math.round(entry.duration),
        endMs: Math.round(entry.responseEnd),
      }]
    } catch { return [] }
  })
  const timing = { phase: 'electron-load', loadEventStartMs: Math.round(sample.loadEventStart) }
  for (const key of ['documentResponseEnd', 'domContentLoadedEnd']) {
    const value = sample[key]
    if (Number.isFinite(value) && value >= 0 && value <= sample.loadEventStart) timing[key + 'Ms'] = Math.round(value)
  }
  return { ...timing, resources }
}

export function createViewDiagnostics(file, metadata) {
  let pending = Promise.resolve()
  return (event, record, details = {}) => {
    const line = JSON.stringify({
      time: new Date().toISOString(), ...metadata(), event, bootId: record.bootId,
      view: diagnosticId([record.extension, record.name]),
      ...(record.fragment ? { route: diagnosticId(record.fragment) } : {}),
      ...record.remoteScope, ...details,
    }) + '\n'
    pending = pending.then(async () => {
      const info = await stat(file).catch(error => { if (error.code !== 'ENOENT') throw error })
      if (info && info.size + Buffer.byteLength(line) > maximumBytes) await rename(file, file + '.1')
      await appendFile(file, line, { mode: 0o600 })
    }).catch(error => console.warn('View diagnostics could not be written', error.code))
    return pending
  }
}
