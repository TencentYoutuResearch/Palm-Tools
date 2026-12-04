/**
 * Frontend events for the app log, so that a failure can be read back
 * afterwards. Kode's own log and these lines share one file and one clock.
 * Pure bookkeeping; `lib/diagnostics.ts` wires it to the app.
 */
export type DiagLevel = 'info' | 'warn' | 'error'
export type DiagSink = (lines: string[]) => Promise<unknown>

/** Lines go out in small batches: one IPC call per burst, not per line. */
const FLUSH_MS = 500
const FLUSH_LINES = 20
const MAX_LINE = 2000
const MAX_VALUE = 300

export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message || error.name
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error) ?? String(error)
  } catch {
    return String(error)
  }
}

/** `key=value` pairs, each short enough to keep the line readable. */
export function formatDetail(detail: Record<string, unknown> | undefined): string {
  if (!detail) return ''
  const parts: string[] = []
  for (const [key, value] of Object.entries(detail)) {
    if (value === undefined || value === null || value === '') continue
    let text = typeof value === 'string' ? value : typeof value === 'object' ? errorText(value) : String(value)
    if (text.length > MAX_VALUE) text = `${text.slice(0, MAX_VALUE)}…`
    parts.push(`${key}=${/\s/.test(text) ? JSON.stringify(text) : text}`)
  }
  return parts.join(' ')
}

export function createDiagLogger(write: DiagSink, clock: () => string = () => new Date().toISOString().slice(11, 23)) {
  const queue: string[] = []
  let timer: ReturnType<typeof setTimeout> | null = null
  let flushing: Promise<void> | null = null

  async function flush(): Promise<void> {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    if (flushing) await flushing
    if (!queue.length) return
    const lines = queue.splice(0, queue.length)
    flushing = (async () => {
      try {
        await write(lines)
      } catch (error) {
        console.warn('diag log not written:', errorText(error))
      }
    })()
    await flushing
    flushing = null
  }

  /** One line in the app log. `scope` names the area, such as `dsh` or `switch`. */
  function log(level: DiagLevel, scope: string, message: string, detail?: Record<string, unknown>): void {
    const line = `${level.toUpperCase()} ${clock()} [${scope}] ${message}${detail ? ` ${formatDetail(detail)}` : ''}`
    queue.push(line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}…` : line)
    if (queue.length >= FLUSH_LINES) void flush()
    else timer ??= setTimeout(() => void flush(), FLUSH_MS)
  }

  return { log, flush, pending: () => queue.length }
}
