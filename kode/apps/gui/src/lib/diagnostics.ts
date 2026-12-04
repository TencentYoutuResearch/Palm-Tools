/**
 * The app's diagnostics from the frontend side: its events go into the app
 * log, and a report of everything can be saved for an issue.
 */
import { save } from '@tauri-apps/plugin-dialog'
import { createDiagLogger, errorText, type DiagLevel } from './diag_log'
import { diagIpc } from './ipc'

const logger = createDiagLogger((lines) => diagIpc.log(lines))
const started = Date.now()

export type DiagnosticsContext = Record<string, unknown>
export type ExportResult = { path: string; bytes: number }

let contextProvider: (() => DiagnosticsContext) | null = null

/** Register live frontend state (mode, view phase, tab counts) for settings exports. */
export function registerDiagnosticsContextProvider(provider: (() => DiagnosticsContext) | null): void {
  contextProvider = provider
}

/** One line in the app log. `scope` names the area, such as `dsh` or `switch`. */
export function diag(level: DiagLevel, scope: string, message: string, detail?: Record<string, unknown>): void {
  logger.log(level, scope, message, detail)
}

/** When something failed, say why in one line. */
export function diagError(scope: string, message: string, error: unknown, detail?: Record<string, unknown>): void {
  logger.log('error', scope, message, { ...detail, error: errorText(error) })
}

export function describeError(error: unknown): string {
  return errorText(error)
}

/** Lines not sent yet go out now, before a report is written. */
export async function flushDiag(): Promise<void> {
  await logger.flush()
}

/** State worth having in a report: merges the registered frontend snapshot and caller extras. */
export function diagnosticsContext(extra: DiagnosticsContext = {}): DiagnosticsContext {
  return {
    app: { uptimeSeconds: Math.round((Date.now() - started) / 1000), userAgent: typeof navigator === 'undefined' ? null : navigator.userAgent },
    ...(contextProvider ? contextProvider() : {}),
    ...extra,
  }
}

export function diagnosticsFileName(now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
  return `kode-diagnostics-${date}-${pad(now.getHours())}${pad(now.getMinutes())}.txt`
}

/** Ask where to save, then have the app write the report there. Null when the dialog is dismissed. */
export async function exportDiagnostics(context: DiagnosticsContext): Promise<ExportResult | null> {
  await logger.flush()
  const path = await save({ defaultPath: diagnosticsFileName(), filters: [{ name: 'Text', extensions: ['txt'] }] })
  if (!path) return null
  const bytes = await diagIpc.exportReport(path, JSON.stringify(context))
  return { path, bytes }
}

/** `12.3 KB`, for a status line. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}
