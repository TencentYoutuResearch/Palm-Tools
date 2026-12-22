import { monitorEventLoopDelay } from 'node:perf_hooks'

/**
 * Cold-start trace for the dsh host.
 *
 * dsh keeps `ctx.logger.info` off the console in the Kode desktop profile, but
 * the extension backend pipes the child's stdout/stderr into Kode's app log
 * (DEBUG, target=extension). Writing `dsh: [kode-startup] ...` to stderr
 * therefore lands next to the view page's `event=dsh-startup` diagnostics,
 * which is where startup stage timings are collected. Stop after the startup
 * window so steady-state traffic never grows the log.
 */
const started = performance.now()
const WINDOW_MS = 600_000
const MAX_RECENT_EVENTS = 64
const MB = 1024 * 1024

let elMonitor = null
function ensureEventLoopMonitor() {
  if (elMonitor) return elMonitor
  try {
    elMonitor = monitorEventLoopDelay({ resolution: 20 })
    elMonitor.enable()
  } catch {
    elMonitor = null
  }
  return elMonitor
}

const perfState = {
  recent: [],
  listBySource: Object.create(null),
  lastQueueWaitMs: 0,
  maxQueueWaitMs: 0,
}

const round1 = value => (Number.isFinite(value) ? Math.round(value * 10) / 10 : 0)

export function memoryUsageMb() {
  try {
    const usage = process.memoryUsage()
    return {
      heap_mb: round1(usage.heapUsed / MB),
      external_mb: round1(usage.external / MB),
    }
  } catch {
    return { heap_mb: 0, external_mb: 0 }
  }
}

export function eventLoopLagMs() {
  const monitor = ensureEventLoopMonitor()
  if (!monitor) return 0
  const p99 = monitor.percentile?.(99)
  const raw = Number.isFinite(p99) && p99 > 0 ? p99 : monitor.mean
  if (!Number.isFinite(raw) || raw < 0) return 0
  return round1(raw / 1e6)
}

export function eventLoopMaxLagMs() {
  const monitor = ensureEventLoopMonitor()
  if (!monitor) return 0
  const raw = monitor.max
  if (!Number.isFinite(raw) || raw < 0) return 0
  return round1(raw / 1e6)
}

/**
 * Watch for single-tick event-loop stalls during the initial startup window.
 * A single multi-second freeze can sit above p99 of `monitorEventLoopDelay`
 * when >100 prior 20ms ticks exist; an unref'd interval makes it immediately
 * visible in `[kode-startup]` traces without affecting steady-state runtime.
 */
export function startStartupStallWatch({ windowMs = 90_000, intervalMs = 500, thresholdMs = 500 } = {}) {
  ensureEventLoopMonitor()
  let last = performance.now()
  const deadline = last + windowMs
  const timer = setInterval(() => {
    const now = performance.now()
    const drift = now - last - intervalMs
    last = now
    if (drift >= thresholdMs) {
      startupTrace('el-stall', { stall_ms: drift, el_lag_ms: eventLoopLagMs(), el_max_ms: eventLoopMaxLagMs(), ...memoryUsageMb() })
    }
    if (now >= deadline) clearInterval(timer)
  }, intervalMs)
  timer.unref?.()
  return () => clearInterval(timer)
}

export function recordPerfEvent(stage, fields = {}) {
  ensureEventLoopMonitor()
  const entry = {
    stage,
    at_ms: Math.round(performance.now() - started),
    ...fields,
    el_lag_ms: fields.el_lag_ms ?? eventLoopLagMs(),
    ...memoryUsageMb(),
  }
  if (fields.source && stage === 'session-list') {
    perfState.listBySource[fields.source] = (perfState.listBySource[fields.source] ?? 0) + 1
  }
  if (Number.isFinite(fields.queue_wait_ms)) {
    perfState.lastQueueWaitMs = round1(fields.queue_wait_ms)
    if (perfState.lastQueueWaitMs > perfState.maxQueueWaitMs) perfState.maxQueueWaitMs = perfState.lastQueueWaitMs
  }
  perfState.recent.push(entry)
  if (perfState.recent.length > MAX_RECENT_EVENTS) {
    perfState.recent.splice(0, perfState.recent.length - MAX_RECENT_EVENTS)
  }
  return entry
}

export function perfSnapshot() {
  const mem = memoryUsageMb()
  return {
    uptime_ms: Math.round(performance.now() - started),
    el_lag_ms: eventLoopLagMs(),
    el_max_ms: eventLoopMaxLagMs(),
    heap_mb: mem.heap_mb,
    external_mb: mem.external_mb,
    queue_wait_ms: perfState.lastQueueWaitMs,
    max_queue_wait_ms: perfState.maxQueueWaitMs,
    list_sources: { ...perfState.listBySource },
    recent: perfState.recent.slice(),
  }
}

export function startupTrace(stage, fields = {}) {
  const now = performance.now()
  if (now - started > WINDOW_MS) return
  recordPerfEvent(stage, fields)
  const detail = Object.entries(fields)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => `${key}=${typeof value === 'number' ? Math.round(value) : value}`)
    .join(' ')
  try {
    process.stderr?.write?.(`dsh: [kode-startup] ${stage} ms=${Math.round(now - started)}${detail ? ` ${detail}` : ''}\n`)
  } catch { /* Diagnostics must never fail the host. */ }
}
