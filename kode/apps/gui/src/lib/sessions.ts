import { botLaunchOptions, durableGuiMainSessionId, partnerMainId } from './bot_sidebar'
import { visiblePoll } from './visible_poll'
import { runtimeNativeThread } from './runtime_switch_batch'
import { writable, get, derived } from 'svelte/store'
import { invoke, type UnlistenFn } from './host_bridge.ts'
import {
  ipc,
  endpointIpc,
  ENDPOINT_LOCAL,
  endpointRemote,
  type EndpointId,
  type SessionId,
  type SpawnedSession,
  type PersistedTab,
  type SessionStatus,
  type PermissionMode,
} from './ipc'
import { sanitizeModelName } from './model_alias'
import { dedupePersistedTabs, finalizeRestore, planRestoreTabs } from './restore_plan'
import {
  allocateColdId, coldTabFromStep, coldLaunchOptions, clearColdFields,
  coldFallbackTab, coldTabReady, type ColdLaunch,
} from './cold_restore'
import { resolveSessionLaunchModel } from './session_launch_model'
import {
  addOrUpdateAppEvent,
  clearAppEvents,
  clearAppEventsForSession,
} from './app_events'
import { pushToast } from './toast'
import { currentTermTheme } from './terminal_settings'
import { SessionMetadataBuffer, upsertSessionTab, persistableTabs, reconcileSharedSessionTabs, sessionTabToPersisted } from './session_metadata'
import { shouldOfferTcodexExitRecovery } from './session_exit_guard'
import { isWindowsUserAgent } from './platform'

export interface TabInfo {
  pa_main?: boolean
  sharedRuntime?: boolean
  migratedAt?: number
  migrationHadTurn?: boolean
  supersedesSharedId?: string
  botId?: string
  guiRuntimeSessionId?: string | null
  nativeThreadId?: string
  dshSessionId?: string
  transportKind?: 'acp' | 'pty'
  id: SessionId
  backendKey: string
  title: string
  /// 用户手动重命名过;为 true 时 jsonl/remote meta 的 ai title 不再覆盖 tab 标题。
  titlePinned?: boolean
  model: string
  tokens?: number
  inputTokens?: number
  outputTokens?: number
  cachedTokens?: number
  costUsd?: number
  /// 启动时的 cwd —— 持久化用
  cwd?: string
  workspaceTitle?: string | null
  /// 子进程的 --session-id;恢复时用 --resume <sid>
  sessionId?: string | null
  /// 用户视角 permission mode("default" / "bypass");spawn 时通过 CLI 注入子进程
  /// (后端把 "bypass" 翻译成 bypassPermissions)。持久化到 state.json。
  permissionMode?: PermissionMode | null
  /// Phase 11.2:本 tab 跑的 transport。Local 默认不持久化字段(老 tab 兼容);
  /// Remote { id } 写入 PersistedTab.endpoint_id 让 restore 还原。
  endpointId?: EndpointId
  /// 用户选定的 gallery avatar id(null/undefined = 用 backend icon 作 fallback)。
  /// 对应 AvatarLibrary.gallery[].name。只影响 UI 展示,不传给子进程。
  avatarId?: string | null
  exited?: number | null
  unread?: boolean
  /// "需要用户操作"标记 — Rust 端推 session-attention 时置位,
  /// 用户切到该 tab 时清掉。值 = 最近一次提示类型(ask / plan),
  /// UI 据此可以选不同颜色的脉冲(目前都用 amber)。
  attention?: 'ask' | 'plan' | null
  /// 真实运行状态(子进程在干活 vs 静止 vs 已退出)。
  /// 由 Rust scan_loop 每 200ms tick 后 emit `session-status` 推过来。
  /// 默认 'starting' 直到第一次扫描完成。
  status?: SessionStatus
  /// 恢复时只保留元数据、CLI 未启动;点开 tab 时才 spawn(见 cold_restore.ts)。
  cold?: boolean
  coldLaunch?: ColdLaunch
}

export const tabs = writable<TabInfo[]>([])
export const activeId = writable<SessionId | null>(null)
export type SessionExitRecovery = {
  id: SessionId
  backendKey: string
  title: string
}
export const sessionExitRecovery = writable<SessionExitRecovery | null>(null)

/**
 * 已 mount 的 xterm 实例 id 列表。
 *
 * **关键:这个数组按插入顺序排,不参与 LRU 重排** —— 之前把它当 LRU 数组用时,
 * 每次 selectTab 都会把 id 挪到末尾,触发 svelte each block 的 DOM move,
 * xterm WebGL viewport 状态在 DOM 移动 + display:none↔block 切换的组合下会
 * 失效(滚动条 thumb 飘到顶部,即使内容显示的是最新行)。
 *
 * 不做 LRU eviction:dispose 后只能通过 get_screen_snapshot() 恢复当前 vt100 屏幕,
 * 不包含 xterm scrollback,会导致切回长输出 tab 时滚动条消失。保持 terminal
 * 实例常驻,由父级 visibility:hidden 隐藏 inactive tab。
 */
export const mountedIds = writable<SessionId[]>([])

export const activeTab = derived([tabs, activeId], ([$tabs, $id]) => {
  return $tabs.find((t) => t.id === $id) ?? null
})

// The status ticker can emit before spawnSession resolves and the tab enters the store.
// Keep its latest value so startup restoration does not miss that ready transition.
const sessionStatuses = new Map<SessionId, SessionStatus>()
const sessionMetadata = new SessionMetadataBuffer()

// Cold restore state: one in-flight activation per placeholder tab.
const coldActivations = new Map<SessionId, Promise<SessionId>>()
let coldViewOpen: ((tab: PersistedTab) => Promise<TabInfo | null>) | null = null

export interface NewTabOptions {
  transportKind?: 'acp' | 'pty'
  cwd?: string
  resumeSessionId?: string | null
  dshSessionId?: string | null
  permissionMode?: PermissionMode | null
  /// 用户在 BackendChooser 选定的 model;restore 时回填上次保存的值。
  /// undefined / null = 不传 --model,后端走 backend.default_model。
  model?: string | null
  /// Phase 11.2 endpoint。undefined / Local = 走本地 PTY 老路径。
  endpointId?: EndpointId
  /// Optional bot persona injected onto `--append-system-prompt`.
  systemPrompt?: string | null
  autoName?: boolean
  migrationResume?: boolean
  untouchedDshCopy?: boolean
  supersedesSharedId?: string
  botId?: string
  title?: string
  /// Cold restore: spawn without stealing focus or double-persisting.
  activate?: boolean
  persist?: boolean
}

/// 新建 tab。所有 spawn 路径(BackendChooser / restoreTabs / 命令面板 quick pick)都走这里。
/// `permissionMode` 是用户视角("default" / "bypass"),后端会翻译成子进程实际取值。
const recentProcessExits = new Map<SessionId, number>()
export const fastMigrationExit = writable<{ backendKey: string; sessionId: string } | null>(null)

export function stageColdTerminal(tab: TabInfo, options: NewTabOptions = {}): TabInfo {
  const persisted = sessionTabToPersisted({
    ...tab, sharedRuntime: false, transportKind: 'pty',
    title: options.title ?? tab.title,
    titlePinned: Boolean(options.title) || tab.titlePinned,
    dshSessionId: options.dshSessionId ?? tab.dshSessionId,
  })
  const cold = coldTabFromStep(persisted, {
    transportKind: 'pty', cwd: tab.cwd, resumeSessionId: tab.sessionId,
    endpointId: ENDPOINT_LOCAL, model: tab.model,
    permissionMode: tab.permissionMode as 'default' | 'bypass' | null,
    ...options,
  } as Parameters<typeof coldTabFromStep>[1]) as unknown as TabInfo
  const staged = { ...cold, botId: options.botId, migratedAt: undefined }
  tabs.update(list => [...list, staged])
  schedulePersist()
  return staged
}

export async function newTab(
  backendKey: string,
  opts: NewTabOptions = {},
): Promise<TabInfo> {
  const { cwd, resumeSessionId, dshSessionId, permissionMode, model, endpointId, systemPrompt } = opts
  const launchModel = await resolveSessionLaunchModel(backendKey, model, () =>
    endpointId?.kind === 'remote'
      ? endpointIpc.discoverBackendModels(endpointId.id, backendKey)
      : ipc.discoverBackendModels(backendKey),
  )
  const startedAt = Date.now()
  const s: SpawnedSession = await ipc.spawnSession(
    backendKey,
    80,
    24,
    cwd,
    resumeSessionId ?? null,
    permissionMode ?? null,
    launchModel,
    endpointId ?? null,
    currentTermTheme('pty'),
    opts.transportKind ?? 'pty',
    systemPrompt ?? null,
    opts.autoName ?? false,
  )
  if (opts.migrationResume && (recentProcessExits.get(s.id) ?? 0) >= startedAt) {
    if (resumeSessionId) fastMigrationExit.set({ backendKey, sessionId: resumeSessionId })
    throw new Error('The resumed CLI exited during startup')
  }
  const t: TabInfo = {
    id: s.id,
    transportKind: s.transport_kind,
    backendKey: s.backend_key,
    title: opts.title ?? s.title,
    botId: opts.botId,
    migratedAt: opts.migrationResume ? startedAt : undefined,
    supersedesSharedId: opts.supersedesSharedId,
    guiRuntimeSessionId: s.runtime_session_id,
    model: s.model,
    // 后端 resolve_session_cwd 会兜底(显式 > override > KODE_CWD > current_dir > $HOME),
    // 前端没传 cwd 时也能拿到真实生效路径,所以优先用 s.cwd。
    cwd: s.cwd || cwd,
    sessionId: s.session_id || resumeSessionId || null,
    ...(dshSessionId ? { dshSessionId } : {}),
    permissionMode: permissionMode ?? null,
    // 后端返回的 endpoint_id 是权威来源(用户传 null 时后端兜底成 Local)
    endpointId: s.endpoint_id,
    titlePinned: Boolean(opts.title),
    status: sessionStatuses.get(s.id) ?? (s.endpoint_id.kind === 'remote' ? 'idle' : 'starting'),
  }
  tabs.update((arr) => upsertSessionTab(
    opts.supersedesSharedId ? arr.filter(tab => !tab.sharedRuntime || tab.dshSessionId !== opts.supersedesSharedId) : arr,
    t, sessionMetadata, true,
  ))
  if (opts.activate !== false) activeId.set(s.id)
  if (opts.activate !== false) ensureMounted(s.id)
  if (opts.persist !== false) schedulePersist()
  return get(tabs).find((tab) => tab.id === s.id)!
}

export async function closeTab(id: SessionId) {
  const tab = get(tabs).find((t) => t.id === id)
  // A cold tab has no live CLI behind its synthetic id; never send it to Rust.
  if (!tab?.cold) await ipc.killSession(id, tab?.endpointId ?? null).catch(() => {})
  coldActivations.delete(id)
  // Closing by hand is the only way a session leaves the saved list.
  exitedTabs.delete(id)
  if (tab?.sessionId) for (const [key, row] of exitedTabs) if (row.session_id === tab.sessionId && row.backend_key === tab.backendKey) exitedTabs.delete(key)
  sessionExitRecovery.update((current) => current?.id === id ? null : current)
  sessionStatuses.delete(id)
  sessionMetadata.delete(id)
  clearAppEventsForSession(id)
  tabs.update((arr) => arr.filter((t) => t.id !== id))
  mountedIds.update((arr) => arr.filter((x) => x !== id))
  // 切到下一个 tab
  const remaining = get(tabs)
  if (get(activeId) === id) {
    activeId.set(remaining[remaining.length - 1]?.id ?? null)
  }
  schedulePersist()
}

export function selectTab(id: SessionId) {
  // Selecting a restored tab is what starts its CLI; fire-and-forget so the UI
  // switches immediately and shows a placeholder while the process boots.
  void ensureTabStarted(id)
  activeId.set(id)
  // 切到当前 tab → 仅清未读(普通流量)。
  // **不**清 attention:必须真正回答 prompt(Rust 端 scan_loop 检测到屏幕清掉后会
  // emit session-attention-clear)attention 才会消失。否则用户随便点一下 tab 就
  // 误以为"已处理",再忘了去回答。
  tabs.update((arr) => arr.map((t) => (t.id === id ? { ...t, unread: false } : t)))
  clearAppEvents((event) => event.sessionId === id && event.kind === 'turn_finished')
  ensureMounted(id)
}

/**
 * Start a cold tab's CLI exactly once. Concurrent clicks, focus events and the
 * first composer submit all funnel through the same in-flight promise.
 */
export function ensureTabStarted(id: SessionId): Promise<SessionId> | null {
  const tab = get(tabs).find((t) => t.id === id)
  if (!tab?.cold || !tab.coldLaunch) return null
  const pending = coldActivations.get(id)
  if (pending) return pending
  const launch = tab.coldLaunch
  const job = (async () => {
    // A shared runtime may have claimed this native thread while we were cold.
    await syncSharedSessions().catch(() => {})
    // A placeholder never turns live under its own (negative) id, so look for
    // a runtime tab driving the same native thread instead of spawning a
    // second writer for it.
    const claimed = tab.sessionId
      ? get(tabs).find((t) => !t.cold && t.sharedRuntime && t.backendKey === tab.backendKey && t.sessionId === tab.sessionId)
      : undefined
    if (claimed) { replaceColdTabId(id, claimed.id); return claimed.id }
    if (launch.importInView && coldViewOpen) {
      const opened = await coldViewOpen(launch.persisted as PersistedTab).catch(() => null)
      if (opened) { replaceColdTabId(id, opened.id, opened); return opened.id }
    }
    let options = coldLaunchOptions(launch, tab.dshSessionId) as NewTabOptions
    if (!options.botId && options.resumeSessionId && tab.endpointId?.kind !== 'remote') {
      const roster = await ipc.listBots().catch(() => null)
      const id = roster && partnerMainId(tab, roster)
      const bot = roster?.bots.find(item => item.id === id)
      if (bot && roster) {
        const partner = botLaunchOptions(bot, roster)
        options = { ...options, ...partner, cwd: options.cwd, model: options.model || partner.model }
      }
    }
    let spawned: TabInfo
    try {
      spawned = await newTab(launch.persisted.backend_key, {
        ...options, activate: false, persist: false,
      })
    } catch (error) {
      // Structured ACP only supports session/load, with no fallback. Its setup
      // failure shuts the child down, so retrying as PTY with the same sid keeps
      // the conversation instead of silently starting a new one.
      if (launch.options.transportKind !== 'acp') throw error
      console.warn(`ACP restore failed for ${launch.persisted.backend_key}; retrying as PTY:`, error)
      spawned = await newTab(launch.persisted.backend_key, {
        ...options, transportKind: 'pty', activate: false, persist: false,
      })
    }
    const botId = options.botId
    if (botId) {
      const mainId = durableGuiMainSessionId(spawned, tab.sessionId, true)
      if (mainId) await ipc.mutateBots({ action: 'set_main_session', id: botId, session: {
        runtime: 'gui', session_id: mainId,
      } }).catch(error => console.warn('[bots] rebinding restored partner', error))
    }
    replaceColdTabId(id, spawned.id)
    return spawned.id
  })().finally(() => { coldActivations.delete(id) })
  coldActivations.set(id, job)
  return job
}

/** A cold tab the view runtime opened directly (a mode switch): it never
 *  had a CLI, so there is nothing to stop before swapping it in. */
export function adoptColdTab(coldId: SessionId, opened: TabInfo) {
  replaceColdTabId(coldId, opened.id, opened)
}

/** Swap a cold placeholder for the live tab, preserving user-owned metadata. */
function replaceColdTabId(oldId: SessionId, newId: SessionId, opened?: TabInfo) {
  const cold = get(tabs).find((t) => t.id === oldId)
  if (!cold) return
  const destination = opened ?? get(tabs).find((t) => t.id === newId)
  const patch: Partial<TabInfo> = {
    titlePinned: cold.titlePinned || destination?.titlePinned,
    ...(cold.titlePinned ? { title: cold.title } : {}),
    ...(cold.workspaceTitle != null ? { workspaceTitle: cold.workspaceTitle } : {}),
    ...(cold.avatarId != null ? { avatarId: cold.avatarId } : {}),
    ...(!destination?.dshSessionId && cold.dshSessionId ? { dshSessionId: cold.dshSessionId } : {}),
  }
  // `session-created` may already have upserted and mounted the live id, so
  // never let the swap produce a second entry for it (each-block keys).
  tabs.update((arr) => opened && !arr.some((t) => t.id === newId)
    ? arr.map((t) => t.id === oldId ? { ...opened, ...patch } : t)
    : arr.filter((t) => t.id !== oldId).map((t) => t.id === newId ? { ...t, ...patch } : t))
  mountedIds.update((arr) => arr.includes(newId)
    ? arr.filter((x) => x !== oldId)
    : arr.map((x) => x === oldId ? newId : x))
  sessionStatuses.delete(oldId)
  sessionMetadata.delete(oldId)
  if (get(activeId) === oldId) activeId.set(newId)
  schedulePersist()
}

/**
 * 确保 tab 对应的 Terminal 已 mount。
 *
 * 只 append 新 id,不按最近访问重排,保证 Svelte each block 的 key 顺序稳定 →
 * 没有 DOM move → xterm viewport/WebGL 状态不被搅乱。关闭 tab 时才 unmount。
 */
export function ensureMounted(id: SessionId) {
  mountedIds.update((arr) => (arr.includes(id) ? arr : [...arr, id]))
}

/// 本地 session DTO(来自 session-created 或 session-focus-requested)→ upsert 一个本地 tab。
/// 已存在则不动,不存在则 append 并 mount。SpecOps "Open in kode" 在主窗口
/// 尚无该 tab 时靠它补建。
function upsertLocalTabFromDto(dto: {
  id: SessionId
  backend_key?: string
  transport_kind?: 'acp' | 'pty'
  title?: string
  model?: string
  status?: SessionStatus
  cwd?: string | null
  session_uuid?: string | null
}): void {
  tabs.update((arr) => upsertSessionTab(arr, {
      id: dto.id,
      transportKind: dto.transport_kind,
      backendKey: dto.backend_key ?? '',
      title: dto.title ?? '',
      model: dto.model ?? '',
      ...(dto.cwd ? { cwd: dto.cwd } : {}),
      sessionId: dto.session_uuid ?? undefined,
      endpointId: ENDPOINT_LOCAL,
      titlePinned: false,
      status: dto.status ?? 'idle',
    }, sessionMetadata))
  ensureMounted(dto.id)
}

// Boot retries and concurrent callers share one complete set of listeners.
let eventSubscriptions: { controller: AbortController; ready: Promise<void> } | null = null
/** Kode is quitting: CLI exits from here on are not tabs closing. */
let quitting = false

let sharedTimer: (() => void) | null = null
/** Polling can publish and select tabs. Wait until setup has selected a mode. */
export function startSharedSessionPolling(): void {
  if (sharedTimer !== null) return
  sharedTimer = visiblePoll(() => {
    void refreshSharedSessions().catch(error => console.warn('Shared runtime unavailable:', error))
  }, 2000, false)
}

let sharedRefresh: Promise<void> | null = null
let sharedPersistEnabled = false
export function setSharedPersistEnabled(enabled: boolean): void { sharedPersistEnabled = enabled }
const sharedPersistSignature = (list: TabInfo[]) =>
  list
    .filter((tab) => tab.sharedRuntime && tab.exited == null && tab.status !== 'exited')
    .map((tab) => `${tab.backendKey}\0${tab.sessionId ?? ''}\0${tab.dshSessionId ?? ''}\0${tab.cwd ?? ''}\0${tab.title}\0${tab.model}`)
    .join('\n')
type SharedSession = { pa_main?: boolean; id: number; runtime: string; runtime_session_id: string; native_thread_id?: string; session_uuid?: string; backend_key: string; title: string; model: string; status: string; cwd?: string; execution_cwd?: string; tokens?: { total?: number } }
// The workbench can list saved sessions while their DSH host is offline.
export const dshOnline = writable(false)
async function sharedSessions(): Promise<SharedSession[]> {
  const snapshot = await invoke<{ sessions: SharedSession[]; runtimes: Record<string, boolean> }>('shared_runtime_sessions', { liveOnly: true })
  dshOnline.set(!!snapshot.runtimes?.dsh)
  return snapshot.sessions.filter(row => row.runtime === 'dsh')
}
function sharedTab(row: SharedSession): TabInfo {
  const nativeThreadId = runtimeNativeThread(row)
  return {
    id: row.id, pa_main: row.pa_main, sharedRuntime: true, dshSessionId: row.runtime_session_id, transportKind: 'acp',
    backendKey: row.backend_key, title: row.title, model: row.model, cwd: row.execution_cwd ?? row.cwd, nativeThreadId,
    sessionId: nativeThreadId ?? row.runtime_session_id, tokens: row.tokens?.total,
    status: row.status === 'busy' ? 'busy' : row.status === 'starting' ? 'starting' : 'idle',
    endpointId: ENDPOINT_LOCAL,
  }
}
/** Pull runtime-hosted (dsh) sessions now instead of waiting for the next poll. */
export function syncSharedSessions(): Promise<void> { return refreshSharedSessions() }
async function refreshSharedSessions() {
  if (sharedRefresh) return sharedRefresh
  sharedRefresh = (async () => {
    const rows = await sharedSessions()
    let changed = false
    tabs.update(current => {
      const before = sharedPersistSignature(current)
      const next = reconcileSharedSessionTabs(current, rows.filter(row => row.status !== 'exited').map(sharedTab), sessionMetadata)
      changed = before !== sharedPersistSignature(next)
      return next
    })
    if (changed && sharedPersistEnabled) schedulePersist()
    if (!get(tabs).some(tab => tab.id === get(activeId))) {
      const first = coldFallbackTab(get(tabs))
      // Selecting a cold tab would spawn its CLI two seconds after boot.
      if (first?.cold) activeId.set(first.id)
      else if (first) selectTab(first.id)
      else activeId.set(null)
    }
  })().finally(() => { sharedRefresh = null })
  return sharedRefresh
}

export function startEventSubscriptions(): Promise<void> {
  if (eventSubscriptions) return eventSubscriptions.ready
  const controller = new AbortController()
  const ready = registerSessionEvents(controller.signal).catch((error) => {
    if (eventSubscriptions?.controller === controller) eventSubscriptions = null
    controller.abort()
    throw error
  })
  eventSubscriptions = { controller, ready }
  return ready
}

async function registerSessionEvents(signal: AbortSignal) {
  async function subscribe<Args extends unknown[]>(
    register: (cb: (...args: Args) => void) => Promise<UnlistenFn>,
    handle: (...args: Args) => void,
  ) {
    signal.throwIfAborted()
    const unlisten = await register((...args) => {
      if (!signal.aborted) handle(...args)
    })
    function dispose() {
      try { unlisten() } catch (error) { console.warn('Session listener cleanup failed:', error) }
    }
    // Teardown can race an outstanding bridge registration.
    if (signal.aborted) {
      dispose()
      signal.throwIfAborted()
    }
    signal.addEventListener('abort', dispose, { once: true })
  }

  const subscribedAt = Date.now()
  const STARTUP_REPLAY_SUPPRESS_MS = 4_000

  function shouldSuppressAttentionEvent(tab: TabInfo | undefined): boolean {
    if (!tab?.sessionId) return false
    if (tab.status === 'starting') return true
    return Date.now() - subscribedAt < STARTUP_REPLAY_SUPPRESS_MS
  }

  await subscribe(ipc.onSessionCreated, (session) => {
    console.log('[session-created] received event, id=%d backend=%s', session.id, session.backend_key)
    upsertLocalTabFromDto(session)
    schedulePersist()
  })
  await subscribe(ipc.onSessionMeta, (m) => {
    if (m.model) console.debug('[session-meta] id=%d model=%s', m.id, m.model)
    tabs.update((arr) => sessionMetadata.receive(arr, m))
    // title / model / session_id 变了要持久化(token / cost 不持久化,频繁变化没意义)
    if (m.title || m.model || m.session_id) schedulePersist()
  })
  await subscribe(ipc.onAppQuitting, () => { quitting = true })
  await subscribe(ipc.onSessionExited, (m) => {
    // Quitting ends every CLI with Kode: those tabs were not closed and must
    // come back next launch, so leave the list (and its saved copy) alone.
    if (quitting) return
    const now = Date.now()
    for (const [id, at] of recentProcessExits) if (now - at >= 3000) recentProcessExits.delete(id)
    if (!m.closed) recentProcessExits.set(m.id, now)
    const ended = get(tabs).find((t) => t.id === m.id)
    // A phone closing the session is a close like closing the tab here; the
    // open list (and every client reading it) drops it.
    if (!m.closed && ended?.migratedAt && ended.sessionId && Date.now() - ended.migratedAt < 3000
      && !ended.migrationHadTurn) {
      fastMigrationExit.set({ backendKey: ended.backendKey, sessionId: ended.sessionId })
    }
    if (ended?.sessionId && !ended.sharedRuntime && !m.closed) exitedTabs.set(m.id, sessionTabToPersisted(ended))
    sessionStatuses.delete(m.id)
    sessionMetadata.delete(m.id)
    // 子进程退出 → tab 直接从列表消失(不展示 exited 状态)。复用 closeTab 的
    // 清理顺序:过滤 tab、清 mountedIds、若是 active 则切到下一个。后端 bridge
    // 仍保留该 session(mark_exited),SpecOps 的 monitor 还能再 poll 一次拿到
    // 最终 transcript —— 我们只是前端隐藏。
    // 但需要给用户一个明确提示(tab 静默消失会让人困惑):
    //   1) toast 弹一下 4s
    //   2) event center 留一条 system 条目(不绑 sessionId,tab 即将不存在)
    const tab = get(tabs).find((t) => t.id === m.id)
    const exitTitle = tab?.title || tab?.backendKey || `Session ${m.id}`
    pushToast({
      severity: 'info',
      title: 'Session exited',
      detail: exitTitle,
      durationMs: 4000,
    })
    addOrUpdateAppEvent({
      kind: 'system',
      severity: 'info',
      dedupeKey: `session_exited:${m.id}`,
      title: 'event_center.kind.session_exited',
      detail: exitTitle,
      source: tab?.backendKey,
    })
    if (!m.closed && isWindowsUserAgent(navigator.userAgent) && shouldOfferTcodexExitRecovery(tab, m.code)) {
      tabs.update((arr) => arr.map((t) => t.id === m.id ? { ...t, exited: 0, status: 'exited' } : t))
      sessionExitRecovery.set({
        id: m.id,
        backendKey: tab!.backendKey,
        title: tab!.title || `Session ${m.id}`,
      })
      schedulePersist()
      return
    }
    // Keep failed resumes inspectable for this run; persistableTabs drops them on restart.
    if (m.code !== 0 && !m.closed) {
      tabs.update((arr) => arr.map((t) => t.id === m.id ? { ...t, exited: m.code, status: 'exited' } : t))
      schedulePersist()
      return
    }
    tabs.update((arr) => arr.filter((t) => t.id !== m.id))
    mountedIds.update((arr) => arr.filter((x) => x !== m.id))
    clearAppEventsForSession(m.id)
    if (get(activeId) === m.id) {
      const remaining = get(tabs)
      activeId.set(remaining[remaining.length - 1]?.id ?? null)
    }
    schedulePersist()
  })
  /** attention 置位时的 timestamp（ms），用于保证动效至少显示足够久 */
  let attentionSince = new Map<SessionId, number>()

  await subscribe(ipc.onSessionAttention, (m) => {
    // 不论是不是 active tab,都标记 — active tab 仍然要看到提示(降级动画)
    attentionSince.set(m.id, Date.now())
    const tab = get(tabs).find((t) => t.id === m.id)
    if (!shouldSuppressAttentionEvent(tab)) {
      addOrUpdateAppEvent({
        kind: 'attention',
        severity: 'warning',
        sessionId: m.id,
        dedupeKey: `attention:${m.id}`,
        title: m.kind === 'plan' ? 'event_center.kind.attention_plan' : 'event_center.kind.attention_ask',
        detail: tab?.title ? `${tab.title} · ${tab.backendKey}` : undefined,
        source: tab?.backendKey,
      })
    }
    tabs.update((arr) =>
      arr.map((t) => (t.id === m.id ? { ...t, attention: m.kind } : t)),
    )
  })
  await subscribe(ipc.onSessionAttentionClear, (m) => {
    // Hook relay 信号是 authoritative 的,无需最小可见延迟。
    // scan_loop 的 detect()=None 也是可靠的(prompt 确实从屏幕消失)。
    tabs.update((arr) =>
      arr.map((t) => (t.id === m.id ? { ...t, attention: null } : t)),
    )
    clearAppEvents((event) => event.dedupeKey === `attention:${m.id}`)
    attentionSince.delete(m.id)
  })
  await subscribe(ipc.onSessionTurnFinished, (m) => {
    tabs.update(arr => arr.map(tab => tab.id === m.id && tab.migratedAt ? { ...tab, migrationHadTurn: true } : tab))
    tabs.update((arr) =>
      arr.map((t) => (t.id === m.id ? { ...t, attention: null } : t)),
    )
    clearAppEvents((event) => event.dedupeKey === `attention:${m.id}`)
    attentionSince.delete(m.id)
    const tab = get(tabs).find((t) => t.id === m.id)
    const isActive = get(activeId) === m.id
    const summary = m.summary?.trim()
    const detailParts = [
      tab?.title ? `${tab.title} · ${tab.backendKey}` : tab?.backendKey,
      summary,
    ].filter(Boolean)
    const detail = detailParts.join('\n')

    // 对话结束统一进「提示通知」(event center),不再用右下角弹窗。
    // active / 后台 tab 都入池;仅后台 tab 额外标 unread(切回时 selectTab 会清掉)。
    //
    // turn_finished 来源:
    //   - codex:semantic.rs parse_codex 的 task_complete 事件(带 turn_id)
    //   - codebuddy/claude:hook_relay 的 Stop 事件(agent 真正停止,不带 turn_id)
    // codebuddy 不再基于 jsonl status=completed emit(那条是"message 流完",
    // 一轮会有多条,导致提前弹"完成")。
    //
    // dedupeKey:codex 有 turn_id 用三元 key 精确区分每一轮;
    // codebuddy/claude 回退到 `turn_finished:{id}`,同 session 只保留最新一条。
    const dedupeKey = m.turn_id
      ? `turn_finished:${m.id}:${m.turn_id}`
      : `turn_finished:${m.id}`
    addOrUpdateAppEvent({
      kind: 'turn_finished',
      severity: 'success',
      sessionId: m.id,
      dedupeKey,
      title: 'event_center.kind.turn_finished',
      detail,
      source: tab?.backendKey,
    })
    // Runtime status has one owner: the Rust session.status ticker. A delayed
    // turn_finished notification must not overwrite a newer busy status.
    if (!isActive && tab) {
      tabs.update((arr) =>
        arr.map((t) => (t.id === m.id ? { ...t, unread: true } : t)),
      )
    }
  })
  await subscribe(ipc.onSessionStatus, (m) => {
    sessionStatuses.set(m.id, m.status)
    tabs.update((arr) =>
      arr.map((t) => (t.id === m.id ? { ...t, status: m.status, migrationHadTurn: t.migrationHadTurn || Boolean(t.migratedAt && m.status === 'busy') } : t)),
    )
  })
  await subscribe(ipc.onSessionFocusRequested, (m) => {
    // SpecOps headless 创建的 session 在主窗口可能还没 tab(错过 session-created
    // 或主窗口刚启动)。此时用 focus payload 里的 DTO 补建,而不是静默忽略。
    upsertLocalTabFromDto(m)
    selectTab(m.id)
    schedulePersist()
    // SpecOps 是独立窗口,会盖住主窗口。focus 必须把主窗口拉到最前,否则 tab
    // 切换发生在 SpecOps 窗口背后,看起来像什么都没发生。用 Rust 命令聚焦
    // "main" 窗口 —— macOS 上比 webview 层 setFocus 更可靠。
    void ipc.focusMainWindow().catch(() => undefined)
  })
}

export function stopEventSubscriptions() {
  sharedTimer?.()
  sharedTimer = null
  const current = eventSubscriptions
  eventSubscriptions = null
  current?.controller.abort()
  sessionMetadata.clear()
}

// ============ 持久化 ============
// 前端节流再触发后端 save_tabs;后端再 debounce 落盘。
// 双层 debounce 不冲突 —— 前端这层用来避免每次 keystroke 级别的 store 更新都打 IPC。
let persistTimer: ReturnType<typeof setTimeout> | null = null
const PERSIST_FRONT_DEBOUNCE_MS = 200

/**
 * restore 进行中标记 —— restoreTabs 期间每个 newTab 会调 schedulePersist,
 * 但若部分 tab spawn 失败(backend 缺失 / cwd 不存在 / resume 失败),
 * 直接落盘会用「只含成功 tab」的 $tabs 覆盖 state.json,**永久丢失失败 tab 的持久化项**。
 * 下次启动再也无法恢复这些 tab。
 *
 * **restoring 标记不够**:restore 结束后异步的 onSessionMeta(jsonl_tail 回报
 * model/title)仍会触发 schedulePersist,此时 $tabs 只含成功 tab → 依然覆盖。
 * 所以额外用 `failedRestoreTabs` 记录失败 tab,schedulePersist 合并 $tabs + 失败 tab
 * 一起落盘,失败 tab 永远不会从 state.json 丢掉,直到下次 restore 成功或用户手动开同 session。
 */
let restoring = false
/**
 * Tabs whose CLI ended on its own (exit, crash, failed resume, Kode quitting).
 * They leave the screen but stay in the saved list, so the next launch resumes
 * them: only closing a session by hand (`closeTab`) removes it from there.
 */
const exitedTabs = new Map<SessionId, PersistedTab>()
/** 上次 restore 失败的 tab(原样保留持久化项),schedulePersist 会合并它们落盘。 */
let failedRestoreTabs: PersistedTab[] = []

export function schedulePersist() {
  // restore 期间跳过 —— 见 restoring 注释。失败 tab 不应被「成功 tab 子集」覆盖。
  if (restoring || quitting) return
  if (persistTimer) clearTimeout(persistTimer)
  persistTimer = setTimeout(() => {
    persistTimer = null
    const liveTabs = persistableTabs(get(tabs))
    // 合并 restore 失败 tab:它们不在 $tabs 里(没 spawn 成功),但 state.json 必须保留
    // 才能下次启动重试。按 session_id 去重(live 优先)。
    const liveSids = new Set(
      liveTabs
        .flatMap((t) => [t.session_id?.trim(), t.dsh_session_id?.trim()])
        .filter(Boolean) as string[],
    )
    const kept = [...failedRestoreTabs, ...exitedTabs.values()]
    const merged = dedupePersistedTabs([
      ...liveTabs,
      ...kept.filter((t) => {
        const sid = t.session_id?.trim()
        const dsh = t.dsh_session_id?.trim()
        return Boolean(sid) && !liveSids.has(sid!) && (!dsh || !liveSids.has(dsh))
      }),
    ])
    ipc.saveTabs(merged).catch((e) => console.warn('saveTabs failed:', e))
  }, PERSIST_FRONT_DEBOUNCE_MS)
}

/// 启动时调,把上次会话恢复成新 tab。
/// 若 PersistedTab 带 session_id,会走 --resume 让子进程加载历史 + 复用 jsonl(token/ctx 立刻显示)。
/// 否则降级为普通 spawn(老 v1 持久化文件兜底)。
/// permission_mode / model 也透传 — bypass 的 tab 重启后仍然 bypass、上次选的 model 重启后仍然生效。
export async function restoreTabs(
  persisted: PersistedTab[],
  onRestored?: (tab: TabInfo) => void,
  onProgress?: (progress: { current: number; total: number; name: string }) => void,
  view?: {
    backends: string[]
    /** Open a saved conversation in the view's runtime; null when it has to
     *  stay a terminal (no transcript yet, or the import failed). */
    open: (tab: PersistedTab) => Promise<TabInfo | null>
  },
): Promise<number> {
  // restoring 标记让 schedulePersist 全程跳过 —— 避免「成功 tab 子集」覆盖 state.json
  // 导致失败 tab 的持久化项被永久清掉。结束后按成功与否决定是否补一次 persist。
  restoring = true
  coldViewOpen = view?.open ?? null
  failedRestoreTabs = [] // 清空上次的,本次重新记录
  const shared = await sharedSessions().catch(() => [] as SharedSession[])
  // 纯决策层(restore_plan.ts):去重、shared 认领、runtime 拒绝、参数收窄、progress。
  // I/O 与模块级状态留在本函数,便于 node --test 直接测决策。
  const steps = planRestoreTabs(persisted, shared, { sanitizeModelName, localEndpoint: ENDPOINT_LOCAL, viewBackends: view?.backends })
  let ok = 0
  try {
    for (const step of steps) {
      const p = step.input
      onProgress?.(step.progress)
      try {
        if (step.kind === 'shared') {
          const tab = sharedTab(step.owner)
          tabs.update(current => upsertSessionTab(current, tab, sessionMetadata, true))
          // Background View restore may run while the user is already in a
          // conversation. Only choose a route when no tab has been selected.
          if (!view || get(activeId) == null) selectTab(tab.id)
          onRestored?.(tab); ok++; continue
        }
        if (step.kind === 'failed') throw new Error(step.reason)
        // The view lists only what its runtime holds, so a cold placeholder
        // would leave the conversation missing there. Importing only registers
        // it with dsh; the CLI still starts on first use.
        if (step.kind === 'import' && view) {
          const opened = await view.open(p).catch((error) => {
            console.warn(`opening ${p.backend_key}@${p.cwd} in the view failed; keeping it as a terminal tab:`, error)
            return null
          })
          if (opened) { onRestored?.(opened); ok++; continue }
        }
        // Cold restore: keep the saved tab as metadata only. `newTab` was the
        // only spawn point; deferring it to selectTab() means a boot no longer
        // starts one CLI per saved conversation.
        const cold = coldTabFromStep(p, step.options, allocateColdId(), step.kind === 'import') as unknown as TabInfo
        tabs.update((arr) => upsertSessionTab(arr, cold, sessionMetadata, true))
        onRestored?.(cold)
        ok++
      } catch (e) {
        // 记录失败 tab,让 schedulePersist 合并落盘 —— 不让它从 state.json 永久消失
        failedRestoreTabs.push(p)
        console.warn(`restore tab ${p.backend_key}@${p.cwd} failed:`, e)
      }
    }
  } finally {
    restoring = false
  }
  // Point activeId at a real tab without selectTab(): the boot itself must
  // not activate (and therefore spawn) a cold tab.
  if (get(activeId) == null && get(tabs).length) activeId.set(get(tabs)[0].id)
  // 全部成功 → 清空失败列表 + 补一次 persist 落盘最新状态。
  // 有失败 → 失败 tab 留在 failedRestoreTabs,后续 schedulePersist 会合并它们落盘。
  const { clearFailed, persist } = finalizeRestore(steps.length, ok)
  if (clearFailed) failedRestoreTabs = []
  if (persist) schedulePersist()
  return ok
}

/** Wait for every successfully restored local CLI to leave its starting state. */
export function waitForRestoredTabsReady(ids: SessionId[]): Promise<void> {
  if (ids.length === 0) return Promise.resolve()
  return new Promise((resolve) => {
    const unsubscribe = tabs.subscribe((current) => {
      const ready = ids.every((id) => {
        const tab = current.find((item) => item.id === id)
        return !tab || coldTabReady(tab)
      })
      if (ready) {
        // writable.subscribe invokes this callback synchronously before assigning unsubscribe.
        queueMicrotask(() => {
          unsubscribe()
          resolve()
        })
      }
    })
  })
}

export function renameTab(id: SessionId, title: string) {
  tabs.update((arr) =>
    arr.map((t) => (t.id === id ? { ...t, title, titlePinned: true } : t)),
  )
  schedulePersist()
}

/**
 * 设置 tab 的 gallery avatar id。
 * 传 null 清掉自定义,回退到 backend icon fallback。
 * 只影响 UI 展示,不传给子进程。持久化到 state.json 的 avatar_id 字段。
 */
export function setTabAvatar(id: SessionId, avatarId: string | null) {
  tabs.update((arr) =>
    arr.map((t) => (t.id === id ? { ...t, avatarId } : t)),
  )
  schedulePersist()
}

/**
 * 拖拽重排 tabs。只在 dnd finalize 时调用 —— consider 阶段用 tabs.update
 * 直接刷视觉,不走这里(避免每 move 一次就 schedulePersist)。
 *
 * **不碰 mountedIds** —— xterm WebGL viewport 依赖 mountedIds 插入顺序稳定
 * (见上方 mountedIds 注释)。tabs 重排只影响 .tab 行 DOM,Terminal 实例在
 * 独立 each block,不受影响。
 */
export function reorderTabs(nextOrder: SessionId[]) {
  tabs.update((arr) => {
    const byId = new Map(arr.map((t) => [t.id, t]))
    const next: TabInfo[] = []
    for (const id of nextOrder) {
      const t = byId.get(id)
      if (t) {
        next.push(t)
        byId.delete(id)
      }
    }
    // 保险:nextOrder 漏掉的 id(理论不会)追加到末尾
    for (const t of byId.values()) next.push(t)
    return next
  })
  schedulePersist()
}

/**
 * 复制 tab 配置开新 session。**不**继承 jsonl 历史 —— 显式不传 resumeSessionId,
 * 后端 spawn_session 会走 Session::new 路径注入新 uuid。
 *
 * 继承:backendKey / cwd / model / permissionMode / endpointId。
 * 新 tab 的 title 由 backend ai-title 流回来(newTab 已设 titlePinned: false)。
 */
export async function duplicateTab(id: SessionId) {
  const src = get(tabs).find((t) => t.id === id)
  if (!src) return
  const model = src.model && src.model !== 'auto' ? sanitizeModelName(src.model) || null : null
  const dup = await newTab(src.backendKey, {
    autoName: true,
    cwd: src.cwd,
    transportKind: src.transportKind,
    model,
    permissionMode: src.permissionMode ?? null,
    endpointId: src.endpointId,
    // 显式不传 resumeSessionId —— 新 session,空历史
  })
  // 继承 avatarId(用户选定的头像随 duplicate 一起带过去)
  if (src.avatarId) {
    tabs.update((arr) =>
      arr.map((t) => (t.id === dup.id ? { ...t, avatarId: src.avatarId } : t)),
    )
    schedulePersist()
  }
}

/**
 * 恢复 tab:用 `--resume <sessionId>` 重启 CLI,保留对话历史。
 *
 * 与 duplicateTab 的区别:带 resumeSessionId(继承 jsonl 历史)+ 关掉旧 tab +
 * 新 tab 插到旧 tab 原位置(原地刷新,不挪位)。
 *
 * 没有 sessionId 的 tab 无法 restore(调用方应隐藏菜单项)。继承配置与
 * duplicateTab 一致:backendKey / cwd / model / permissionMode / endpointId,
 * 额外继承 avatarId 与 titlePinned(用户定制不应被刷新冲掉)。
 */
export async function restoreTab(id: SessionId) {
  const src = get(tabs).find((t) => t.id === id)
  if (!src || !src.sessionId) return
  // A cold tab has no CLI to restart. Delegate to the single activation path so
  // repeated menu clicks stay idempotent and keep the ACP->PTY fallback.
  if (src.cold) { await ensureTabStarted(id); return }
  const oldIndex = get(tabs).findIndex((t) => t.id === id)
  const model = src.model && src.model !== 'auto' ? sanitizeModelName(src.model) || null : null
  const restored = await newTab(src.backendKey, {
    cwd: src.cwd,
    transportKind: src.transportKind,
    model,
    permissionMode: src.permissionMode ?? null,
    endpointId: src.endpointId,
    resumeSessionId: src.sessionId,
  })
  // 继承用户定制:avatar + pinned title(刷新不应冲掉这些)
  if (src.avatarId || src.titlePinned) {
    tabs.update((arr) =>
      arr.map((t) => {
        if (t.id !== restored.id) return t
        const patch: Partial<TabInfo> = {}
        if (src.avatarId) patch.avatarId = src.avatarId
        if (src.titlePinned) { patch.title = src.title; patch.titlePinned = true }
        return { ...t, ...patch }
      }),
    )
  }
  // 新 tab 插到旧 tab 原位置(原地刷新,不挪到末尾)
  tabs.update((arr) => {
    const newEntry = arr.find((t) => t.id === restored.id)
    if (!newEntry) return arr
    const rest = arr.filter((t) => t.id !== restored.id)
    const insertAt = Math.max(0, Math.min(oldIndex, rest.length))
    rest.splice(insertAt, 0, newEntry)
    return rest
  })
  // 关掉旧 tab(PTY kill + 事件清理;newTab 已把 activeId 指向新 tab,closeTab 不会切走)
  await closeTab(id)
}
