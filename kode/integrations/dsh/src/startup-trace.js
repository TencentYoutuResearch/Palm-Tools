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

export function startupTrace(stage, fields = {}) {
  const now = performance.now()
  if (now - started > WINDOW_MS) return
  const detail = Object.entries(fields)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => `${key}=${typeof value === 'number' ? Math.round(value) : value}`)
    .join(' ')
  try {
    process.stderr?.write?.(`dsh: [kode-startup] ${stage} ms=${Math.round(now - started)}${detail ? ` ${detail}` : ''}\n`)
  } catch { /* Diagnostics must never fail the host. */ }
}
