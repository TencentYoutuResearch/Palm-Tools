/**
 * Cold restore: saved tabs keep their metadata when the app boots, but no CLI
 * process is started until the user actually selects the tab. Pure helpers,
 * deliberately free of Tauri/Svelte imports so `node --test` can import them
 * (same constraint as restore_plan.ts).
 */
import type { RestoreTabInput, SpawnOptions } from './restore_plan'

export interface ColdLaunch {
  options: SpawnOptions
  persisted: RestoreTabInput
  /// The plan wanted to import this tab into the view runtime; defer that too.
  importInView: boolean
}

export interface ColdTabBase {
  id: number
  backendKey: string
  transportKind: 'acp' | 'pty'
  title: string
  titlePinned: boolean
  model: string
  cwd?: string
  workspaceTitle: string | null
  sessionId: string | null
  dshSessionId?: string
  permissionMode: 'default' | 'bypass' | null
  endpointId: unknown
  avatarId: string | null
  status: 'idle'
  cold: true
  coldLaunch: ColdLaunch
}

// Negative ids are frontend-only placeholders; they must never reach Rust IPC,
// and must stay below the shared-runtime namespace (>= 2^40).
let nextColdId = -1
export function allocateColdId(): number { return nextColdId-- }

export function coldTabFromStep(
  input: RestoreTabInput,
  options: SpawnOptions,
  id = allocateColdId(),
  importInView = false,
): ColdTabBase {
  return {
    id,
    backendKey: input.backend_key,
    transportKind: options.transportKind,
    title: input.title || input.backend_key,
    titlePinned: input.title_pinned ?? false,
    model: options.model ?? '',
    cwd: options.cwd,
    workspaceTitle: input.workspace_title ?? null,
    // Never fall back to a fresh sid: the whole point is resuming this thread.
    sessionId: input.session_id ?? null,
    ...(input.dsh_session_id ? { dshSessionId: input.dsh_session_id } : {}),
    permissionMode: options.permissionMode,
    endpointId: options.endpointId,
    avatarId: input.avatar_id ?? null,
    // 'idle' keeps waitForRestoredTabsReady() from waiting on a session-status
    // event that no Rust session will ever emit.
    status: 'idle',
    cold: true,
    coldLaunch: { options, persisted: input, importInView },
  }
}

export function coldLaunchOptions(launch: ColdLaunch, dshSessionId?: string) {
  return {
    ...launch.options,
    ...(dshSessionId ? { dshSessionId } : {}),
  }
}

/** Drop cold-only fields once the CLI is live. */
export function clearColdFields<T extends { id: number }>(
  tab: T,
  newId: number,
  patch: Partial<T> = {},
): T {
  const next = { ...tab, ...patch, id: newId } as T & { cold?: boolean; coldLaunch?: ColdLaunch }
  delete next.cold
  delete next.coldLaunch
  return next as T
}

/**
 * A periodic shared-session refresh auto-selects the first tab when activeId is
 * stale. Selecting a cold tab would spawn its CLI at boot, so pick a live tab
 * first; if every tab is cold, the caller should set activeId directly.
 */
export function coldFallbackTab<T extends { id: number; cold?: boolean }>(tabs: T[]): T | undefined {
  return tabs.find(tab => !tab.cold) ?? tabs[0]
}

/** A cold tab is already "ready": it has no CLI whose starting state to await. */
export function coldTabReady(tab: { cold?: boolean; status?: string }): boolean {
  return !!tab.cold || tab.status === 'idle' || tab.status === 'busy' || tab.status === 'exited'
}
