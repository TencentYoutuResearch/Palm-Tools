import type { ModelDiscoveryResult, WorkerSessionDto } from './ipc'

export const CUSTOM_MODEL_VALUE = '__custom__'

export interface MonitorModelChoice {
  value: string
  label: string
  kind: 'default' | 'model' | 'custom'
}

/**
 * Windows canonicalize() returns verbatim paths (`\\?\C:\...` and
 * `\\?\UNC\server\share`). Show and submit the normal Windows spelling so
 * paths copied between the directory picker and cwd field stay recognizable.
 */
export function normalizeWorkerPath(path: string): string {
  let value = path.trim()
  // Explorer's "Copy as path" wraps Windows paths in double quotes.
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    value = value.slice(1, -1).trim()
  }
  if (value.startsWith('\\\\?\\UNC\\')) return `\\\\${value.slice(8)}`
  if (value.startsWith('\\\\?\\')) return value.slice(4)
  return value
}

/** Worker-derived model rows, keeping discovery order and dropping duplicates. */
export function monitorModelChoices(
  discovery: ModelDiscoveryResult | null,
  loading: boolean,
): MonitorModelChoice[] {
  const choices: MonitorModelChoice[] = [{ value: '', label: '', kind: 'default' }]
  const seen = new Set<string>()
  for (const model of discovery?.models ?? []) {
    const id = model.id?.trim()
    if (!id || id === CUSTOM_MODEL_VALUE || seen.has(id)) continue
    seen.add(id)
    choices.push({ value: id, label: model.label?.trim() || id, kind: 'model' })
  }
  if (!loading && (discovery?.custom_allowed ?? true)) {
    choices.push({ value: CUSTOM_MODEL_VALUE, label: '', kind: 'custom' })
  }
  return choices
}

/** Paths accepted by both POSIX and Windows Workers, including UNC roots. */
export function isAbsoluteWorkerPath(path: string): boolean {
  const value = normalizeWorkerPath(path)
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value)
}

/** Display name for a Worker path without assuming the host separator. */
export function workerPathBasename(path: string): string {
  const value = normalizeWorkerPath(path)
  if (/^[A-Za-z]:[\\/]*$/.test(value)) return `${value[0].toUpperCase()}:\\`
  const trimmed = value.replace(/[\\/]+$/, '')
  if (!trimmed) return value
  const parts = trimmed.split(/[\\/]/)
  return parts[parts.length - 1] || trimmed
}

/** Existing project rows in Worker session order, matching mobile's ordering. */
export function monitorRecentDirectories(
  sessions: WorkerSessionDto[],
  limit = 6,
): string[] {
  const seen = new Set<string>()
  for (const session of sessions) {
    const cwd = session.cwd ? normalizeWorkerPath(session.cwd) : ''
    if (cwd) seen.add(cwd)
    if (seen.size >= limit) break
  }
  return [...seen].slice(0, limit)
}
