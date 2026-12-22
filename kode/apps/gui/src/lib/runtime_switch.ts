/**
 * Kode's session view mode: every conversation runs either in Kode's PTY
 * runtime (TUI) or in an extension runtime such as dsh (structured view).
 * The mode is global; switching it moves every conversation across.
 *
 * Both runtimes resume the same native CLI thread (Codex thread id, Claude
 * session id); only one may drive it at a time, or both CLIs would append to
 * the same rollout/jsonl. Every move therefore stops the current driver
 * first and waits until the workbench no longer lists it as live before the
 * other side resumes. Moves only happen between turns: a busy conversation
 * stays where it is and follows once its turn ends.
 */
import { get, writable } from 'svelte/store'
import { invoke } from './host_bridge.ts'
import { diag, diagError } from './diagnostics'
import { botLaunchOptions, durableGuiMainSessionId, partnerMainId } from './bot_sidebar'
import { ENDPOINT_LOCAL, extensionIpc, ipc, type BotRoster, type ExtensionInfo, type PersistedTab, type SessionId } from './ipc'
import { activeId, adoptColdTab, closeTab, dshOnline, fastMigrationExit, stageColdTerminal, schedulePersist, mountedIds, newTab, selectTab, syncSharedSessions, tabs, type TabInfo } from './sessions'
import { initialMode, type StartupMode, type UiMode } from './startup_mode'
import { effectiveLocale, t } from './i18n'
import { extensionProgress, extensions, refreshExtensions, sessionViews, viewForRuntime, type SessionViewTarget } from './extensions'
import {
  batchCurrentStep,
  createLimiter,
  createRuntimeProbe,
  desktopRuntimeBackend,
  isProtectedBotMain,
  isSharedCleanupCandidate,
  openIdentityKeys,
  nativeSwitchIdentity,
  partitionTuiTargets,
  protectedBotMainIds,
  reorderAfterBatch,
  runPool,
  runtimeNativeThread,
  transferToTui,
  shouldLogMoveBatch,
  SnapshotPoller,
  targetActiveAfterBatch,
  type OpenIdentityLike,
  type SwitchStep,
  type ViewStep,
} from './runtime_switch_batch'

export type { SwitchStep, UiMode }

type RuntimeRow = {
  id: number
  runtime: string
  backend_key: string
  runtime_session_id?: string
  cwd?: string
  execution_cwd?: string
  session_uuid?: string | null
  native_thread_id?: string | null
  status: string
}
type RuntimeSnapshot = { sessions: RuntimeRow[]; runtimes: Record<string, boolean> }
type RuntimeProbeSnapshot = { runtimes?: Record<string, boolean>; sessions?: RuntimeRow[] }

/** Where builds before state.json kept the mode; read once to carry it over. */
const LEGACY_MODE_KEY = 'kode.sessionView'
export const uiMode = writable<UiMode>('tui')

// Confirm the write before publishing a choice or dismissing setup. The app
// may quit immediately after the click, before localStorage reaches disk.
export async function saveUiMode(mode: UiMode) {
  await invoke('set_session_view', { mode })
  uiMode.set(mode)
  try { localStorage.removeItem(LEGACY_MODE_KEY) } catch { /* optional */ }
}

export async function loadUiMode(): Promise<UiMode | null> {
  // Older engines expose only the resolved mode, with no first-run signal.
  const stored = await invoke<StartupMode>('get_startup_mode').catch((error) => {
    if (!/unsupported engine command|unknown command|command .*not found/i.test(String(error))) throw error
    return invoke<UiMode>('get_session_view')
  })
  let legacy: string | null = null
  try { legacy = localStorage.getItem(LEGACY_MODE_KEY) } catch { /* optional */ }
  const mode = initialMode(stored, legacy)
  if (mode && mode !== stored) {
    await saveUiMode(mode).catch((error) => console.warn('could not migrate session view:', error))
  }
  if (mode) uiMode.set(mode)
  return mode
}

export type SwitchProgress = {
  to: 'view' | 'tui'
  title: string
  steps: SwitchStep[]
  current: SwitchStep
  /** Position of this conversation within a mode switch. */
  count: { current: number; total: number } | null
  /** Extension whose startup progress belongs to the `start` step. */
  extension: string | null
  viewTitle: string
}
/** The mode switch in flight, if any; drives the progress overlay. */
export const switchProgress = writable<SwitchProgress | null>(null)

/**
 * Conversations caught half-way through a move. Kode keeps one list of open
 * conversations for both modes (its tabs; on the view side, the runtime's
 * unarchived sessions), so closing one in the view is final. A move remembers
 * its conversation until the other side holds it, so a failed or interrupted
 * move resumes it as a terminal instead of losing it.
 */
type RosterEntry = Pick<TabInfo, 'backendKey' | 'cwd' | 'title' | 'permissionMode' | 'model' | 'dshSessionId'> & { sessionId: string }
// v1 also kept every terminal that had moved to the view, including ones the
// user closed there since; those must not come back.
const ROSTER_KEY = 'kode.tuiRoster.v2'
function readRoster(): RosterEntry[] {
  try {
    const value = JSON.parse(localStorage.getItem(ROSTER_KEY) ?? '[]')
    return Array.isArray(value) ? value.filter((row) => row && typeof row.sessionId === 'string' && typeof row.backendKey === 'string' && typeof row.cwd === 'string') : []
  } catch { return [] }
}
function writeRoster(rows: RosterEntry[]) {
  try { rows.length ? localStorage.setItem(ROSTER_KEY, JSON.stringify(rows)) : localStorage.removeItem(ROSTER_KEY) } catch { /* best effort */ }
}
function forget(tab: { backendKey: string; sessionId?: string | null }) {
  writeRoster(readRoster().filter(row => nativeSwitchIdentity(row) !== nativeSwitchIdentity(tab)))
}
function rememberAll(list: TabInfo[]) {
  if (!list.length) return
  const adding = new Set(list.map(nativeSwitchIdentity))
  const rows = readRoster().filter((row) => !adding.has(nativeSwitchIdentity(row)))
  for (const tab of list) {
    rows.push({ backendKey: tab.backendKey, sessionId: tab.sessionId!, cwd: tab.cwd, permissionMode: tab.permissionMode,
      title: tab.title, model: tab.model, dshSessionId: tab.dshSessionId })
  }
  writeRoster(rows)
}

/** Conversations the current mode could not take over, by native identity. */
export const migrationFailures = writable<Record<string, string>>({})
export const nativeKey = (tab: TabInfo) => `${tab.backendKey}:${tab.sessionId}`

const runtimeSnapshot = () => invoke<RuntimeSnapshot>('shared_runtime_sessions')
const runtimeProbe = createRuntimeProbe<RuntimeProbeSnapshot>(
  () => invoke<RuntimeProbeSnapshot>('shared_runtime_runtimes'),
  runtimeSnapshot,
)
const dshTarget = () => viewForRuntime(get(sessionViews), 'dsh')

const SNAPSHOT_POLL_MS = 150
const VIEW_IMPORT_CONCURRENCY = 8
const TUI_RESUME_CONCURRENCY = 4

async function waitFor<T>(what: string, timeoutMs: number, probe: () => Promise<T | null | undefined | false>): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let lastError: string | null = null
  for (;;) {
    try {
      const value = await probe()
      if (value) return value
      lastError = null
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
    if (Date.now() > deadline) throw new Error(lastError ? `${what}: ${lastError}` : what)
    await new Promise((resolve) => setTimeout(resolve, SNAPSHOT_POLL_MS))
  }
}

/** A PTY conversation the view's runtime can host. */
export function movableToView(tab: TabInfo, target: SessionViewTarget): boolean {
  return !tab.cold && !tab.sharedRuntime && tab.transportKind !== 'acp' && tab.endpointId?.kind !== 'remote'
    && !!tab.sessionId && !!tab.cwd && target.view.backends.includes(tab.backendKey)
}
/** A runtime-hosted conversation backed by a native CLI thread Kode can resume. */
export function movableToTui(tab: TabInfo, target: SessionViewTarget): boolean {
  return !!tab.sharedRuntime && !!tab.sessionId && tab.sessionId !== tab.dshSessionId && !!tab.cwd
    && !!desktopRuntimeBackend(tab.backendKey, target.view.backends)
}
/** Between turns, with nothing waiting on the user. */
const settled = (tab: TabInfo) => tab.status === 'idle' && !tab.attention && !tab.cold

function restoreOrderAndFocus(
  initialOrder: SessionId[],
  previousActive: SessionId | null,
  replacements: Map<SessionId, SessionId>,
) {
  tabs.update((list) => reorderAfterBatch(list, initialOrder, replacements))
  const targetActive = targetActiveAfterBatch(previousActive, replacements, get(tabs))
  if (targetActive != null) {
    if (get(tabs).find(tab => tab.id === targetActive)?.cold) activeId.set(targetActive)
    else selectTab(targetActive)
  }
  schedulePersist()
}

function createBatchProgress(
  mode: UiMode,
  announce: boolean,
  target: SessionViewTarget,
  items: TabInfo[],
  steps: SwitchStep[],
) {
  const stages = new Map<SessionId, SwitchStep>(items.map((tab) => [tab.id, steps[0]]))
  const total = items.length
  let done = 0
  let title = total === 1 ? (items[0]?.title ?? '') : ''
  const emit = () => {
    if (!announce) return
    switchProgress.set({
      to: mode,
      title,
      steps,
      current: batchCurrentStep(steps, stages.values()),
      count: total > 1 ? { current: done, total } : null,
      extension: target.extension,
      viewTitle: target.view.title,
    })
  }
  emit()
  return {
    stage(id: SessionId, next: SwitchStep, tabTitle?: string) {
      stages.set(id, next)
      if (total === 1 || tabTitle) title = tabTitle ?? title
      emit()
    },
    finish(id: SessionId, tabTitle?: string) {
      if (!stages.has(id)) return
      stages.delete(id)
      done++
      if (tabTitle) title = tabTitle
      emit()
    },
  }
}

// Keep host startup separate from batch progress. A background reconciliation
// finishing during an install must not clear the current installation step.
export const viewStartup = writable<SwitchProgress | null>(null)
export function viewProgress(current: ViewStep, target: SessionViewTarget | null): SwitchProgress {
  return {
    to: 'view', title: '', count: null, current,
    steps: ['discover', 'start', 'connect', 'sync', 'ready'],
    extension: target?.extension ?? null,
    viewTitle: target?.view.title || 'DSH',
  }
}

export function dshUnavailable(installed: ExtensionInfo[]) {
  const ext = installed.find((entry) => entry.id === 'kode.new-ui')
  return ext?.error || t(ext && !ext.enabled ? 'extensions.switch.disabled' : 'extensions.switch.unavailable')
}

async function resolveView() {
  // Initial registry discovery has already completed. A manual retry can
  // pick up a repaired extension, even if the change event was missed.
  if (!dshTarget()) await refreshExtensions()
  const target = dshTarget()
  if (!target?.view.runtime) throw new Error(dshUnavailable(get(extensions)))
  return target
}

async function startHost(target: SessionViewTarget, report = false) {
  const runtime = target.view.runtime!
  const started = Date.now()
  diag('info', 'dsh', 'starting the view runtime', { extension: target.extension, runtime })
  try {
    extensionProgress.update((all) => {
      const next = { ...all }
      delete next[target.extension]
      return next
    })
    if (report) viewStartup.set(viewProgress('start', target))
    // ensure_backend reuses a running host and validates a shared host. A
    // workbench snapshot alone does not guarantee the webview is available.
    await extensionIpc.start(target.extension, effectiveLocale())
    if (report) viewStartup.set(viewProgress('connect', target))
    await waitFor(t('extensions.switch.offline'), 60_000, async () => Boolean((await runtimeProbe()).runtimes?.[runtime]))
  } catch (error) {
    diagError('dsh', 'starting the view runtime failed', error, { extension: target.extension, runtime, elapsedMs: Date.now() - started })
    throw error
  }
  diag('info', 'dsh', 'the view runtime is online', { extension: target.extension, runtime, elapsedMs: Date.now() - started })
}

/** Shared entry for direct launch and explicit switches. The caller owns
 *  recovery and the preference, so failure never silently changes the mode. */
export async function prepareViewRestore(): Promise<string[]> {
  viewStartup.set(viewProgress('discover', null))
  try {
    // Returning from TUI can reuse the hidden page. Verify both the managed
    // process and its workbench connection before skipping host startup.
    if (get(dshOnline)) await refreshExtensions()
    const target = await resolveView()
    if (get(extensions).some((ext) => ext.id === target.extension && ext.running)) {
      viewStartup.set(viewProgress('sync', target))
      await syncSharedSessions()
      if (get(dshOnline)) return target.view.backends
    }
    await startHost(target, true)
    viewStartup.set(viewProgress('sync', target))
    await syncSharedSessions()
    return target.view.backends
  } finally {
    viewStartup.set(null)
  }
}

/** Open a saved conversation in the view's runtime without a terminal. */
export async function openInView(saved: PersistedTab, cold = false): Promise<TabInfo | null> {
  const target = dshTarget()
  if (get(uiMode) !== 'view' || !target?.view.runtime || !saved.session_id) return null
  const probe = { backendKey: saved.backend_key, sessionId: saved.session_id, cwd: saved.cwd } as TabInfo
  // A never-prompted terminal has nothing to show in the view.
  if (!(cold && saved.dsh_session_id) && !await hasTranscript(probe)) return null
  if (get(uiMode) !== 'view') return null
  try {
    const imported = await extensionIpc.runtimeImport(target.view.runtime, {
      backend_key: saved.backend_key,
      session_id: saved.session_id,
      cwd: saved.cwd,
      title: saved.title || undefined,
      model: saved.model || undefined,
      dsh_session_id: saved.dsh_session_id ?? undefined,
      cold,
    })
    return await waitFor('the structured session did not appear', 15_000, async () => {
      await syncSharedSessions()
      return get(tabs).find((t) => t.sharedRuntime && (imported.id != null ? t.id === imported.id : t.dshSessionId === imported.runtime_session_id))
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/Native CLI transcript is unavailable/i.test(message)) {
      blank.set(nativeKey(probe), Date.now())
    }
    diagError('switch', 'opening persisted conversation in view failed', error, {
      backend: saved.backend_key,
      sessionId: saved.session_id,
    })
    throw error
  }
}

type OpenIdentity = OpenIdentityLike

function partnerMainOwner(tab: TabInfo, roster: BotRoster | null) {
  const id = roster && partnerMainId(tab, roster)
  return roster?.bots.find(bot => bot.id === id)
}

async function bindDshMain(botId: string | undefined, sessionId: string | undefined) {
  if (botId && sessionId) await ipc.mutateBots({
    action: 'set_main_session', id: botId,
    session: { runtime: 'dsh', session_id: sessionId },
  })
}

/**
 * One list of open conversations for both modes, which the view also edits
 * (`updateOpenTabs` in the dsh integration). A runtime-hosted session outside
 * `expected` (left from before the list was shared, or closed while the
 * runtime was down) is closed here too. Busy sessions stay.
 */
export async function alignSharedTabs(expected: OpenIdentity[], candidates: ReadonlyMap<SessionId, string>) {
  const open = new Set(expected.flatMap(openIdentityKeys))
  // Closing a runtime tab archives its conversation. A bot's main conversation
  // must survive that even when no tab had it open, or the bot starts a new one.
  const roster = await ipc.listBots().catch(() => null)
  if (!roster || get(uiMode) !== 'view' || preparingMode) return
  const botMains = protectedBotMainIds(roster)
  const extra = get(tabs).filter((tab) => tab.sharedRuntime && settled(tab)
    && isSharedCleanupCandidate(tab, candidates)
    && !isProtectedBotMain(tab, botMains)
    && !openIdentityKeys({ backend_key: tab.backendKey, session_id: tab.sessionId, dsh_session_id: tab.dshSessionId }).some((key) => open.has(key)))
  await Promise.all(extra.map((tab) => closeTab(tab.id).catch((error) => console.warn('closing a session the open list no longer has failed:', error))))
}
/**
 * Batch PTY → extension runtime.
 * Stops all eligible terminals concurrently so the GUI bridge coalesces their
 * exits, shares one snapshot poller for exit/open detection, runs imports with
 * bounded concurrency, and restores original tab order & focus once done.
 */
async function moveBatchToView(activeDue: TabInfo[], target: SessionViewTarget, announce: boolean) {
  const runtime = target.view.runtime!
  const roster = await ipc.listBots()
  const initialOrder = get(tabs).map((t) => t.id)
  const previousActive = get(activeId)
  const replacements = new Map<SessionId, SessionId>()
  const progress = createBatchProgress('view', announce, target, activeDue, ['stop', 'import', 'open'])
  // Until the view holds them; closing them there later is final.
  rememberAll(activeDue)
  // Fire all terminal kills together so backend_runtime.rs coalesces exits into one publish.
  await Promise.all(activeDue.map((tab) => closeTab(tab.id)))
  const exitPoller = new SnapshotPoller(SNAPSHOT_POLL_MS, runtimeSnapshot)
  const openPoller = new SnapshotPoller(SNAPSHOT_POLL_MS, async () => {
    await syncSharedSessions()
    return get(tabs)
  })
  const importLimit = createLimiter(VIEW_IMPORT_CONCURRENCY)
  const rollbackLimit = createLimiter(TUI_RESUME_CONCURRENCY)
  await Promise.all(activeDue.map(async (tab) => {
    const native = tab.sessionId!
    let importedSessionId: string | undefined
    try {
      await exitPoller.waitFor(
        'the terminal session did not stop',
        15_000,
        (snap) => !snap.sessions.some((row) => row.runtime === 'gui' && row.backend_key === tab.backendKey && row.session_uuid === native && row.status !== 'exited'),
      )
      if (get(uiMode) !== 'view') return
      progress.stage(tab.id, 'import', tab.title)
      const imported = await importLimit(() =>
        extensionIpc.runtimeImport(runtime, {
          backend_key: tab.backendKey,
          session_id: native,
          cwd: tab.cwd!,
          title: tab.title || undefined,
          dsh_session_id: tab.dshSessionId,
          model: tab.model || undefined,
        }),
      )
      importedSessionId = imported.runtime_session_id
      progress.stage(tab.id, 'open', tab.title)
      const id = await openPoller.waitFor(
        'the structured session did not appear',
        15_000,
        (list) => list.find((t) => t.sharedRuntime && (imported.id != null ? t.id === imported.id : t.dshSessionId === imported.runtime_session_id))?.id,
      )
      // The destination owns the thread once published, even if rebinding fails.
      forget(tab)
      replacements.set(tab.id, id)
      await bindDshMain(partnerMainOwner(tab, roster)?.id, imported.runtime_session_id)
    } catch (error) {
      // Hand the conversation back to a terminal rather than leave it nowhere.
      const back = importedSessionId ? null : await rollbackLimit(() =>
        newTab(tab.backendKey, { cwd: tab.cwd, resumeSessionId: native, permissionMode: tab.permissionMode, endpointId: ENDPOINT_LOCAL, title: tab.title, botId: partnerMainOwner(tab, roster)?.id, dshSessionId: tab.dshSessionId }),
      ).catch(() => null)
      if (back) {
        forget(tab)
        replacements.set(tab.id, back.id)
      }
      const message = error instanceof Error ? error.message : String(error)
      diagError('switch', 'moving a conversation failed', error, { title: tab.title, backend: tab.backendKey, view: target.extensionName })
      migrationFailures.update((all) => ({ ...all, [nativeKey(tab)]: message }))
      onFailure?.(tab, message)
    } finally {
      progress.finish(tab.id, tab.title)
    }
  }))
  restoreOrderAndFocus(initialOrder, previousActive, replacements)
}

/**
 * Batch extension runtime → PTY.
 * Retires duplicate runtime copies, archives all unique conversations in
 * parallel so dsh settles them in one batch publish, verifies exit via one
 * shared poller, and resumes PTYs with bounded concurrency.
 */
async function moveBatchToTui(activeDue: TabInfo[], target: SessionViewTarget, announce: boolean, roster: BotRoster) {
  const initialOrder = get(tabs).map((t) => t.id)
  const previousActive = get(activeId)
  const identity = (tab: TabInfo) => nativeSwitchIdentity({
    ...tab, backendKey: desktopRuntimeBackend(tab.backendKey, target.view.backends) ?? tab.backendKey,
  })
  const { toResume, toDrop } = partitionTuiTargets(activeDue,
    get(tabs).filter(tab => tab.endpointId?.kind !== 'remote'), identity)
  const mains = new Map(roster.bots.map(bot => [bot, protectedBotMainIds({ ...roster, bots: [bot] })]))
  const mainOwner = (tab: TabInfo) => [...mains].find(([, ids]) => isProtectedBotMain(tab, ids))?.[0]
  if (toDrop.length) await Promise.all(toDrop.filter(tab => !mainOwner(tab)).map((tab) => dropCopy(tab)))
  if (!toResume.length) return
  const replacements = new Map<SessionId, SessionId>()
  const progress = createBatchProgress('tui', announce, target, toResume, ['stop', 'resume'])
  // Should any terminal fail to resume, the roster retries it later.
  rememberAll(toResume.map(tab => ({ ...tab, backendKey: desktopRuntimeBackend(tab.backendKey, target.view.backends)! })))
  const exitPoller = new SnapshotPoller(SNAPSHOT_POLL_MS, runtimeSnapshot)
  await Promise.all(toResume.map(async (tab) => {
    const native = tab.sessionId!
    try {
      // Archiving also stops the host's CLI process for this thread.
      await extensionIpc.runtimeArchive(tab.id)
      await exitPoller.waitFor(
        'the structured session did not stop',
        15_000,
        (snap) => !snap.sessions.some((row) => row.id === tab.id && row.status !== 'exited'),
      )
      if (get(uiMode) !== 'tui') return
      progress.stage(tab.id, 'resume', tab.title)
      tabs.update((list) => list.filter((t) => t.id !== tab.id))
      mountedIds.update((ids) => ids.filter((id) => id !== tab.id))
      if (get(activeId) === tab.id) activeId.set(null)
      const bot = mainOwner(tab)
      const options = {
        ...(bot ? botLaunchOptions(bot, roster) : {}), cwd: tab.cwd, resumeSessionId: native,
        model: tab.model || bot?.model || undefined,
        title: bot?.name || tab.title, dshSessionId: tab.dshSessionId ?? null,
        endpointId: ENDPOINT_LOCAL, migrationResume: true,
      }
      const foreground = tab.id === previousActive
      const backend = desktopRuntimeBackend(tab.backendKey, target.view.backends)!
      const source = { ...tab, backendKey: backend }
      const created = await transferToTui(tab.id, previousActive,
        () => newTab(backend, options),
        () => stageColdTerminal(source, { ...options, untouchedDshCopy: true }),
      )
      // A staged tab has no GUI owner yet. Keep the durable DSH anchor until
      // ensureTabStarted creates one or the cold tab returns directly to DSH.
      if (bot && foreground) {
        const mainId = durableGuiMainSessionId(created, native, Boolean(bot.main_session))
        if (mainId) await ipc.mutateBots({
          action: 'set_main_session', id: bot.id,
          session: { runtime: 'gui', session_id: mainId },
        }).catch(error => diagError('switch', 'could not rebind partner main session', error, { bot: bot.id }))
      }
      // The terminal holds it now, even before it reports its session id.
      forget(source)
      replacements.set(tab.id, created.id)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      diagError('switch', 'moving a conversation failed', error, { title: tab.title, backend: tab.backendKey, view: target.extensionName })
      const backend = desktopRuntimeBackend(tab.backendKey, target.view.backends) ?? tab.backendKey
      migrationFailures.update((all) => ({ ...all, [nativeKey(tab)]: message, [`${backend}:${native}`]: message }))
      onFailure?.(tab, message)
    } finally {
      progress.finish(tab.id, tab.title)
    }
  }))
  restoreOrderAndFocus(initialOrder, previousActive, replacements)
}

let preparingMode = false
let running: Promise<void> | null = null
let again = false
let pendingAnnounce = false

/**
 * Move every settled conversation into the current mode's runtime.
 * `announce` shows the progress overlay (an explicit mode switch); later
 * passes pick up turns that have ended, quietly.
 */
function reconcile(announce = false): Promise<void> {
  if (running) {
    again = true
    if (announce) pendingAnnounce = true
    return running
  }
  running = (async () => {
    try {
      do {
        const show = announce || pendingAnnounce
        again = false
        pendingAnnounce = false
        await reconcileOnce(show)
        announce = false
      } while (again)
    } finally {
      running = null
      switchProgress.set(null)
    }
  })()
  return running
}

/**
 * In TUI mode: resume remembered terminals no tab holds and no runtime still
 * drives (a busy dsh turn moves back on its own once it ends). An entry
 * leaves the roster once a tab holds it, so closing that tab later is final.
 */
async function restoreRoster() {
  const rows = readRoster()
  if (!rows.length) return
  const live = await runtimeSnapshot().catch(() => null)
  if (!live) return
  const kept: RosterEntry[] = []
  const toRestore: RosterEntry[] = []
  for (const row of rows) {
    if (get(uiMode) !== 'tui') { kept.push(row); continue }
    if (get(tabs).some(tab => tab.endpointId?.kind !== 'remote' && nativeSwitchIdentity(tab) === nativeSwitchIdentity(row))) continue
    const key = `${row.backendKey}:${row.sessionId}`
    const driven = live.sessions.some((r) => r.status !== 'exited'
      && (r.backend_key === row.backendKey || r.backend_key === `builtin-${row.backendKey}`)
      && (r.session_uuid === row.sessionId || r.native_thread_id === row.sessionId))
    if (driven || get(migrationFailures)[key]) { kept.push(row); continue }
    toRestore.push(row)
  }
  for (const row of toRestore) {
    if (preparingMode || get(uiMode) !== 'tui') { kept.push(row); continue }
    if (get(tabs).some(tab => tab.endpointId?.kind !== 'remote' && nativeSwitchIdentity(tab) === nativeSwitchIdentity(row))) continue
    stageColdTerminal({
      ...row, id: 0, model: row.model ?? '', title: row.title ?? row.backendKey,
    }, { migrationResume: true })
  }
  // Keep anything remembered while this pass ran.
  const seen = new Set(rows.map(nativeSwitchIdentity))
  writeRoster([...kept, ...readRoster().filter((row) => !seen.has(nativeSwitchIdentity(row)))])
}

async function reconcileOnce(announce: boolean) {
  // Newly published DSH sessions belong to the requested mode. The previous
  // TUI watcher must not archive them during an explicit transition.
  if (preparingMode) return
  const mode = get(uiMode)
  const target = dshTarget()
  try {
    if (target?.view.runtime) await moveAll(mode, announce, target)
  } finally {
    if (mode === 'tui' && !preparingMode) await restoreRoster()
  }
}

/** Sessions found without a transcript, rechecked after a while: a terminal
 * writes its transcript on the first prompt. */
const blank = new Map<string, number>()
const BLANK_RECHECK_MS = 60_000
async function hasTranscript(tab: TabInfo): Promise<boolean> {
  const key = nativeKey(tab), missed = blank.get(key)
  if (missed && Date.now() - missed < BLANK_RECHECK_MS) return false
  const available = await invoke<boolean>('native_transcript_available', { backendKey: tab.backendKey, sessionId: tab.sessionId, cwd: tab.cwd }).catch(() => true)
  if (available) blank.delete(key); else blank.set(key, Date.now())
  return available
}

/** Retire a runtime copy of a conversation a terminal already holds. */
async function dropCopy(tab: TabInfo) {
  await extensionIpc.runtimeArchive(tab.id).catch(() => {})
  tabs.update((list) => list.filter((t) => t.id !== tab.id))
  mountedIds.update((ids) => ids.filter((id) => id !== tab.id))
  if (get(activeId) === tab.id) activeId.set(null)
}

/**
 * Saved tabs not opened yet have no CLI to stop: the view imports them as
 * they are. Without this they would stay terminals after a switch, since the
 * regular move only takes settled, running conversations.
 */
async function openColdInView(target: SessionViewTarget, announce: boolean) {
  const roster = await ipc.listBots()
  const failed = get(migrationFailures)
  const cold = get(tabs).filter((tab) => tab.cold && tab.coldLaunch && !tab.sharedRuntime
    && tab.endpointId?.kind !== 'remote' && !!tab.sessionId && !!tab.cwd
    && target.view.backends.includes(tab.backendKey) && !failed[nativeKey(tab)])
  const progress = createBatchProgress('view', announce && cold.length > 0, target, cold, ['import'])
  await runPool(cold, VIEW_IMPORT_CONCURRENCY, async (tab) => {
    if (get(uiMode) !== 'view') return
    try {
      const opened = await openInView(tab.coldLaunch!.persisted as PersistedTab, tab.coldLaunch!.options.untouchedDshCopy === true)
      if (opened) {
        if (get(tabs).some((t) => t.id === tab.id && t.cold)) adoptColdTab(tab.id, opened)
        await bindDshMain(partnerMainOwner(tab, roster)?.id, opened.dshSessionId)
      }
    } catch (error) {
      diagError('switch', 'opening saved conversation in view failed', error, { title: tab.title, backend: tab.backendKey })
      migrationFailures.update((all) => ({ ...all, [nativeKey(tab)]: error instanceof Error ? error.message : String(error) }))
    } finally {
      progress.finish(tab.id, tab.title)
    }
  })
}

async function moveAll(mode: UiMode, announce: boolean, target: SessionViewTarget) {
  let roster: BotRoster | null = null
  const failed = get(migrationFailures)
  let due = get(tabs).filter((tab) =>
    (mode === 'view' ? movableToView(tab, target) : movableToTui(tab, target)) && settled(tab) && !failed[nativeKey(tab)],
  )
  // TUI startup must not boot DSH or try to archive offline sessions.
  if (mode === 'tui' && (!due.length || !get(dshOnline))) return
  // A never-prompted terminal has nothing to show in the view; it simply
  // stays a terminal instead of failing the move.
  if (mode === 'view') {
    const present = await Promise.all(due.map(hasTranscript))
    due = due.filter((_, index) => present[index])
  } else {
    // Fetch ownership before archiving so a main conversation can be rebound.
    roster = await ipc.listBots().catch(() => null)
    if (!roster || preparingMode) return
  }
  if (shouldLogMoveBatch(due.length, announce)) {
    diag('info', 'switch', 'moving conversations', { to: mode, count: due.length, announce })
  }
  if (!due.length && mode !== 'view') return
  if (!due.length && !announce && !get(tabs).some(tab => tab.cold && !failed[nativeKey(tab)])) return
  if (mode === 'view') {
    // The view owns its live open list after startup. Reconciliation can
    // observe a new tab before the corresponding persisted-tab write.
    if (!get(dshOnline)) {
      await startHost(target)
      await syncSharedSessions()
    }
    await openColdInView(target, announce)
  }
  if (preparingMode || get(uiMode) !== mode) return
  const liveById = new Map(get(tabs).map((tab) => [tab.id, tab]))
  const activeDue = due
    .map((stale) => liveById.get(stale.id))
    .filter((tab): tab is TabInfo => Boolean(tab && settled(tab)))
  if (!activeDue.length) return
  if (mode === 'view') await moveBatchToView(activeDue, target, announce)
  else if (roster) await moveBatchToTui(activeDue, target, announce, roster)
}

let onFailure: ((tab: TabInfo, message: string) => void) | null = null
let watching = false
let timer: ReturnType<typeof setTimeout> | null = null

/**
 * Keep conversations in the current mode's runtime: a turn that ends, a
 * session the other runtime publishes, a restored tab all follow the mode.
 */
export function startModeWatch(failure: (tab: TabInfo, message: string) => void) {
  onFailure = failure
  if (watching) return
  watching = true
  fastMigrationExit.subscribe(exit => {
    if (!exit) return
    forget(exit)
    migrationFailures.update(all => ({
      ...all,
      [`${exit.backendKey}:${exit.sessionId}`]: 'The resumed CLI exited immediately',
    }))
  })
  const schedule = () => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => { timer = null; void reconcile() }, 400)
  }
  tabs.subscribe(schedule)
  sessionViews.subscribe(schedule)
  dshOnline.subscribe(schedule)
}

/** Switch every conversation to `mode`. Resolve once the settled ones moved. */
export async function setUiMode(mode: UiMode): Promise<void> {
  const previous = get(uiMode)
  const started = Date.now()
  diag('info', 'switch', 'switching', { to: mode, from: previous })
  // Drain moves that already own a CLI, then pause the old mode's watcher
  // through the preference write. It could otherwise archive sessions just
  // published by DSH while state.json still says TUI.
  preparingMode = true
  try {
    if (running) await running
    if (mode === 'view') await prepareViewRestore()
    await saveUiMode(mode)
    if (previous !== mode) migrationFailures.set({})
  } finally {
    preparingMode = false
  }
  await reconcile(true)
  diag('info', 'switch', 'switched', { to: mode, elapsedMs: Date.now() - started })
}

/** Reserve the migration slot while an explicit PTY continuation owns a thread. */
export async function continueInTui(
  tab: TabInfo | undefined,
  backend: string,
  options: Parameters<typeof newTab>[1],
  aliases: string[] = [],
): Promise<TabInfo> {
  while (running) await running
  if (preparingMode || get(uiMode) !== 'tui') throw new Error('The desktop mode is changing')
  const continuation = (async () => {
    const target = dshTarget()
    const snapshot = tab || aliases.length ? await runtimeSnapshot() : null
    let row = snapshot?.sessions.find((item) => item.runtime === 'dsh' && (
      item.id === tab?.id || [item.runtime_session_id, item.native_thread_id, item.session_uuid].some((id) => id && aliases.includes(id))
    ))
    if (!runtimeNativeThread(row) && aliases.length) {
      for (const recoveryId of aliases) {
        const recovered = await invoke<RuntimeSnapshot>('shared_runtime_sessions', { recoveryId })
        const matches = recovered.sessions.filter(item => item.runtime === 'dsh' && runtimeNativeThread(item)
          && [item.runtime_session_id, item.native_thread_id, item.session_uuid].includes(recoveryId))
        if (matches.length === 1) {
          row = matches[0]
          break
        }
      }
    }
    const native = runtimeNativeThread(row)
      || tab?.nativeThreadId
      || (tab?.sessionId !== tab?.dshSessionId ? tab?.sessionId : undefined)
    const sourceBackend = desktopRuntimeBackend(row?.backend_key ?? tab?.backendKey ?? backend, target?.view.backends ?? [])
    const resume = sourceBackend ? native : undefined
    if (!resume && aliases.length) throw new Error('The partner conversation has no resumable native thread')
    const cwd = row?.execution_cwd ?? row?.cwd ?? tab?.cwd
    if (resume && !cwd) throw new Error('The partner conversation has no saved working directory')
    const local = resume && get(tabs).find((item) =>
      !item.sharedRuntime && !item.exited && item.status !== 'exited' && item.transportKind !== 'acp'
      && item.endpointId?.kind !== 'remote' && item.sessionId === resume && item.backendKey === sourceBackend)
    if (local) { selectTab(local.id); return local }
    if (resume && row && row.status !== 'exited') {
      if (!snapshot?.runtimes.dsh) throw new Error('The DSH runtime is unavailable')
      const source = get(tabs).find((item) => item.id === row?.id)
      if (source ? !settled(source) : row.status !== 'idle') throw new Error('Wait for the DSH conversation to finish its current turn')
      await extensionIpc.runtimeArchive(row.id)
      await waitFor('the structured session did not stop', 15_000, async () =>
        !(await runtimeSnapshot()).sessions.some((item) => item.id === row?.id && item.status !== 'exited'))
    }
    return newTab(resume && sourceBackend ? sourceBackend : backend, {
      ...options,
      cwd: resume ? cwd : options?.cwd,
      resumeSessionId: resume,
      migrationResume: !!resume,
      dshSessionId: resume ? row?.runtime_session_id ?? tab?.dshSessionId : undefined,
      supersedesSharedId: tab?.dshSessionId ?? row?.runtime_session_id,
    })
  })()
  running = continuation.then(() => {}, () => {})
  try {
    return await continuation
  } finally {
    running = null
    if (again) void reconcile()
  }
}

/** Try one conversation again after a failed move. */
export function retryMigration(tab: TabInfo) {
  migrationFailures.update((all) => {
    const next = { ...all }
    delete next[nativeKey(tab)]
    return next
  })
  void reconcile(true)
}
