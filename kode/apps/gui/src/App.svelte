<script lang="ts">
  import { routeWorkspaceNativeDrop } from './lib/workspace_drop'
  import { workspaceReferenceTarget, type WorkspaceReference } from './lib/workspace_drag'
  /**
   * 主窗口:左侧栏(tab 列表) + 右侧 PTY 区 + 底部状态栏。
   *
   * Phase 7 重构(2026-05-30):
   *   - tab 卡片用 session title 作主标题,backend / model chip 作副标签
   *   - context 占用进度条
   *   - 底部状态栏分 input / output / cached + 精确 cost
   *   - 持久化:启动时直接恢复上次 tab
   *   - 多窗口:Cmd+N 开新窗口(独立 AppState,不恢复)
   *
   * Phase 3 mounted xterm 实例保持常驻,避免 LRU evict 丢 scrollback。
   */
  import { onMount, onDestroy, tick, untrack } from 'svelte'
  import { updates, startUpdateChecks } from './lib/app_updates'
  import { dshUpdateMessage, handleDshUpdateAction } from './lib/dsh_updates'
  import WindowsWindowControls from './lib/WindowsWindowControls.svelte'
  const isWindows = typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent)
  import {
    getCurrentWindow,
    cursorPosition,
    monitorFromPoint,
    currentMonitor,
    PhysicalPosition,
    PhysicalSize,
    type Monitor,
  } from './lib/host_bridge.ts'
  import { getCurrentWebview } from './lib/host_bridge.ts'
  import { hostKind, invoke, listen, open } from './lib/host_bridge.ts'
  const isElectronHost = hostKind() === 'electron'
  const customWindowsCaption = isWindows && !isElectronHost
  import { register, unregister } from './lib/host_bridge.ts'
  import { prepareWorkspace, workspaceSteps } from './lib/startup_mode'
  import FirstRunSetup from './lib/FirstRunSetup.svelte'
  import StartupProgress from './lib/StartupProgress.svelte'
  import Terminal from './lib/Terminal.svelte'
  import StructuredSession from './lib/StructuredSession.svelte'
  import CommandPalette, { type Command } from './lib/CommandPalette.svelte'
  import RenameDialog from './lib/RenameDialog.svelte'
  import { applyTabRename } from './lib/rename_sync'
  import ConfirmDialog from './lib/ConfirmDialog.svelte'
  import BackendChooser from './lib/BackendChooser.svelte'
  import KodeBrandLockup from './lib/KodeBrandLockup.svelte'
  import PairingDialog from './lib/PairingDialog.svelte'
  import BotManagerModal from './lib/BotManagerModal.svelte'
  import UnifiedActivityFeed from './lib/UnifiedActivityFeed.svelte'
  import { botLaunchOptions, durableGuiMainSessionId, findPartnerTerminal, isBotInternalPath } from './lib/bot_sidebar'
  import ActivityRail from './lib/ActivityRail.svelte'
  import type { Tab as SettingsTab } from './lib/SettingsPanel.svelte'
  import type { AccountDevice, AccountDeviceSession, CloudSyncStatus } from './lib/ipc'
  import WorkerDetailsPanel from './lib/WorkerDetailsPanel.svelte'
  import MonitorNewSessionDialog from './lib/MonitorNewSessionDialog.svelte'
  import ModeSwitcher from './lib/ModeSwitcher.svelte'
  import EndpointDialog from './lib/EndpointDialog.svelte'
  import PathsBanner from './lib/PathsBanner.svelte'
  import MemoryPanel from './lib/MemoryPanel.svelte'
  import MemoryBrowsePanel, { type BrowseFilterState } from './lib/MemoryBrowsePanel.svelte'
  import MemorySyncPanel from './lib/MemorySyncPanel.svelte'
  import MemoryMcpBanner from './lib/MemoryMcpBanner.svelte'
  import SettingsPanel from './lib/SettingsPanel.svelte'
  import PluginPanel from './lib/PluginPanel.svelte'
  import DeployPanel from './lib/DeployPanel.svelte'
  import WorkspacePanel from './lib/WorkspacePanel.svelte'
  import DeviceSession from './lib/DeviceSession.svelte'
  import ShellTerminalPanel, { type ShellTerminalPosition } from './lib/ShellTerminalPanel.svelte'
  import Icon from './lib/Icon.svelte'
  import BackendIcon from './lib/BackendIcon.svelte'
  import {
    focusConversationInput,
    isConversationSurfaceTarget,
    isTextEntryTarget,
    shouldRedirectConversationKey,
  } from './lib/conversation_focus'
  import { isWindowsUserAgent } from './lib/platform'
  import AvatarSprite from './lib/AvatarSprite.svelte'
  import AvatarPicker from './lib/AvatarPicker.svelte'
  import BotRosterSection, { type BotEntry } from './lib/BotRosterSection.svelte'

  import ToastHost from './lib/ToastHost.svelte'
  import { createEmbedToastForwarder } from './lib/embed_toast'
  import ScreenshotEditor, { type ScreenshotDraft, type ScreenshotCrop } from './lib/ScreenshotEditor.svelte'
  import { avatarLibrary, loadAvatarLibrary, resolveBackgroundMedia, type AvatarStatus } from './lib/avatars'
  import { absoluteOsDroppedPaths, composerPathReferences, endsDragOverlay, hasExternalFileDrag, htmlDroppedPaths } from './lib/file_drop'
  import { insertRemoteAttachments, RemoteDropGuard, withRemoteUpload } from './lib/remote_attachments'
  import {
    tabs,
    activeId,
    activeTab,
    mountedIds,
    newTab,
    closeTab,
    selectTab,
    startEventSubscriptions,
    startSharedSessionPolling,
    syncSharedSessions,
    stopEventSubscriptions,
    restoreTabs,
    waitForRestoredTabsReady,
    ensureTabStarted,
    renameTab,
    reorderTabs,
    duplicateTab,
    restoreTab,
    sessionExitRecovery,
    setSharedPersistEnabled,
    dshOnline,
    setTabAvatar,
    type TabInfo,
  } from './lib/sessions'
  import { dndzone, dragHandleZone, dragHandle } from 'svelte-dnd-action'
  import type { DndEvent } from 'svelte-dnd-action'
  import { longpressGate, TAB_DRAG_LONG_PRESS_MS } from './lib/longpress_gate'
  import { outsidePressClose } from './lib/outside_close'
  import { ipc, endpointIpc, backendAdminIpc, type BackendInfo, type BotNotificationClick, type BotRecord, type BotRoster, type EndpointSummary, type PersistedTab, type SessionId, type SpecOpsSession, type ThemeMode, type LocaleMode, type WorkerDirectoryEntry, type WorkerSessionDto } from './lib/ipc'
  import { applyBotNotificationUi, botMainSessionTab, notificationBot, startBotNotificationClicks } from './lib/bot_notifications'
  import { memoryIpc, memoryMcpIpc } from './lib/ipc'
  import { watchCloudStatus } from './lib/cloud_status_watch'
  import { shortModelName, compactModelName, modelAbbr, backendChip, formatTokens } from './lib/model_alias'
  import { groupMonitorSessions } from './lib/monitor_groups'
  import { monitorRecentDirectories } from './lib/monitor_new_session'
  import { currentLocale, setLocaleModeFromString, setLocaleMode, t, type Params } from './lib/i18n'
  import {
    loadScreenshotSettings,
    onScreenshotSettingsChanged,
    screenshotShortcutLabel,
    screenshotShortcutMatches,
    type ScreenshotSettings,
  } from './lib/screenshot_settings'
  import { pushToast, type Toast } from './lib/toast'
  import { extensionIpc, type ExtensionRect, type ExtensionViewAction } from './lib/ipc'
  import ExtensionViewPort from './lib/ExtensionViewPort.svelte'
  import { consumeViewSessionRequest, createViewSessionRequest, resolveSwitchedViewSessionRequest, resolveViewSessionRef, type ViewSessionRequest } from './lib/extension_view_port'
  import { extensionProgress, extensions, onBotNotifications, panelBadges, panelKey, panels, sessionViews, setDesktopNotificationVisibilityCheck, startExtensionWatch, viewForRuntime, type PanelTarget } from './lib/extensions'
  import { alignSharedTabs, dshUnavailable, loadUiMode, saveUiMode, viewProgress, viewStartup, migrationFailures, openInView, prepareViewRestore, movableToTui, movableToView, nativeKey, continueInTui, retryMigration, setUiMode, startModeWatch, switchProgress, uiMode, type SwitchProgress, type UiMode } from './lib/runtime_switch'
  import SwitchProgressOverlay from './lib/SwitchProgressOverlay.svelte'
  import SwitchFailureDialog from './lib/SwitchFailureDialog.svelte'
  import { describeError, diag, diagError, diagnosticsContext, exportDiagnostics, formatBytes, registerDiagnosticsContextProvider } from './lib/diagnostics'
  import { toasts } from './lib/toast'
  import { floatingOverlays } from './lib/overlay_guard'

  /**
   * 模板专用的响应式翻译函数。t() 本身不读任何 reactive 源,直接在常驻模板里用
   * `{t('x')}` 切换语言不会重渲染(命令面板靠 `void $currentLocale` 显式建依赖)。
   * tr 用 $derived 绑定 $currentLocale → locale 变时重建 → 模板中 tr('x') 重跑。
   */
  let tr = $derived.by(() => {
    void $currentLocale
    return (key: string, params?: Params) => t(key, params)
  })

  let backends: BackendInfo[] = $state([])
  let botRoster: BotRoster = $state({ bots: [] })
  let bootError: string | null = $state(null)

  async function refreshBots() {
    try {
      const data = await ipc.listBots()
      if (data && Array.isArray(data.bots)) {
        botRoster = data
      }
    } catch {
      // Workbench service may still be booting or older; keep existing list.
    }
  }

  function botMainAliases(bot: BotRecord): string[] {
    const fromBackend = botRoster.main_aliases?.[bot.id] ?? []
    const direct = bot.main_session?.session_id ? [bot.main_session.session_id] : []
    return Array.from(new Set([...direct, ...fromBackend]))
  }

  function tabMatchesBot(tab: TabInfo, bot: BotRecord): boolean {
    if (tab.endpointId?.kind === 'remote') return false
    if (tab.botId === bot.id) return true
    const keys = [tab.dshSessionId, tab.sessionId, tab.guiRuntimeSessionId].filter((v): v is string => Boolean(v))
    const mainAliases = botMainAliases(bot)
    if (mainAliases.length > 0 && keys.some((k) => mainAliases.includes(k))) return true
    const adoptedMap = botRoster.adopted_aliases ?? botRoster.adopted
    if (adoptedMap && keys.some((k) => adoptedMap[k] === bot.id)) return true
    const homePrefix = (
      botRoster.homes?.[bot.id]
      ?? (botRoster.root ? `${botRoster.root.replace(/\/+$/, '')}/${bot.id}` : null)
    )?.replace(/\/+$/, '')
    if (homePrefix && tab.cwd) {
      if (tab.cwd === homePrefix || tab.cwd.startsWith(`${homePrefix}/`)) return true
    }
    return false
  }

  function mapTabStatusToAvatar(tab?: TabInfo): AvatarStatus {
    if (!tab) return 'idle'
    if (tab.status === 'busy' || tab.status === 'starting') return 'running'
    if (tab.status === 'exited') return 'error'
    return 'idle'
  }

  let botEntries = $derived.by((): BotEntry[] =>
    (botRoster.bots ?? []).map((bot) => {
      const owned = $tabs.filter((t) => tabMatchesBot(t, bot))
      const mainAliases = botMainAliases(bot)
      const mainTab = mainAliases.length > 0
        ? botMainSessionTab(owned, mainAliases) ?? owned.find((tab) => tab.botId === bot.id) ?? owned[0]
        : owned[0]
      const status: AvatarStatus = owned.some((t) => t.status === 'busy' || t.status === 'starting')
        ? 'running'
        : mapTabStatusToAvatar(mainTab)
      const active = !chooserOpen && !deviceView && !panelView && owned.some((t) => t.id === $activeId)
      return { bot, active, status, sessionCount: owned.length, sessions: owned.filter((tab) => tab.id !== mainTab?.id) }
    }),
  )

  let activeBot = $derived.by(() => {
    const tab = $activeTab
    if (!tab) return null
    return (botRoster.bots ?? []).find((bot) => tabMatchesBot(tab, bot)) ?? null
  })

  let activeSceneBackground = $derived.by(() => {
    if (chooserOpen || deviceView || panelView || viewHome) return null
    const tab = $activeTab
    if (!tab || tab.sharedRuntime) return null
    return resolveBackgroundMedia(
      $avatarLibrary,
      tab.avatarId ?? activeBot?.avatar ?? null,
      activeBot?.banner ?? null,
    )
  })

  let botManagerOpen = $state(false)
  const openingBots = new Map<string, Promise<boolean>>()

  function openBot(bot: BotRecord): Promise<boolean> {
    const pending = openingBots.get(bot.id)
    if (pending) return pending
    const opening = openBotMain(bot).finally(() => openingBots.delete(bot.id))
    openingBots.set(bot.id, opening)
    return opening
  }

  async function openBotMain(bot: BotRecord): Promise<boolean> {
    const aliases = botMainAliases(bot)
    const main = botMainSessionTab($tabs, aliases)
    const existing = $uiMode === 'tui'
      ? findPartnerTerminal($tabs, bot.id, aliases)
      : main
    if (existing) {
      chooserOpen = false
      activateTab(existing.id)
      return true
    }
    deviceView = null
    panelView = null
    chooserOpen = false
    if (dshView && $uiMode === 'view') {
      // The view takes over from here; nothing on screen confirms the conversation opened.
      clearViewSessionRequest()
      postToHost({ type: 'kode-open-bot', botId: bot.id })
      return false
    }
    try {
      if ($uiMode === 'view' && aliases.length) throw new Error('The structured session view is unavailable')
      const prepared = await ipc.mutateBots({ action: 'prepare_home', id: bot.id }).catch(() => null)
      if (prepared && Array.isArray(prepared.bots)) {
        botRoster = prepared
      }
      const options = botLaunchOptions(bot, botRoster)
      const created = $uiMode === 'tui'
        ? await continueInTui(main?.sharedRuntime ? main : undefined, bot.backend_key, options, aliases)
        : await newTab(bot.backend_key, options)
      if (bot.avatar) setTabAvatar(created.id, bot.avatar)
      if (bot.name) renameTab(created.id, bot.name)
      const sessionId = durableGuiMainSessionId(created, null, Boolean(bot.main_session))
      if (sessionId) {
        await ipc.mutateBots({
          action: 'set_main_session',
          id: bot.id,
          session: {
            runtime: 'gui',
            session_id: sessionId,
          },
        }).then((next) => {
          if (next && Array.isArray(next.bots)) botRoster = next
          else void refreshBots()
        })
      }
      void markBotNotificationsRead(bot.id)
      return true
    } catch (e) {
      pushToast({
        severity: 'error',
        title: bot.name,
        detail: e instanceof Error ? e.message : String(e),
        durationMs: 5000,
      })
      return false
    }
  }

  /** A bot's unread notifications only clear once one of its sessions is on screen. */
  const markingBotsRead = new Set<string>()
  async function markBotNotificationsRead(botId: string) {
    if (markingBotsRead.has(botId)) return
    markingBotsRead.add(botId)
    try {
      await ipc.mutateBots({ action: 'mark_notifications_read', id: botId })
      botRoster = {
        ...botRoster,
        bots: (botRoster.bots ?? []).map((bot) => (bot.id === botId ? { ...bot, notification_unread: 0 } : bot)),
      }
    } catch (e) {
      console.warn('[bots] mark_notifications_read failed:', e)
    } finally {
      markingBotsRead.delete(botId)
    }
  }

  /** Selecting a tab by hand reads that bot's notifications; ordinary sessions keep their own unread. */
  function noteBotSessionOpened(tab: TabInfo | undefined) {
    if (!tab) return
    const bot = (botRoster.bots ?? []).find((candidate) => tabMatchesBot(tab, candidate))
    if (bot) void markBotNotificationsRead(bot.id)
  }

  /**
   * A native notification click names a bot; its queued `session_id` may already
   * be stale, so the bot's current main session decides where we go.
   */
  async function openBotNotification(click: BotNotificationClick): Promise<boolean> {
    const bot = notificationBot(botRoster.bots ?? [], click)
    if (!bot) return false
    return openBot(bot)
  }

  function handleToastActivate(toast: Toast) {
    if (!toast.botId) return
    const bot = (botRoster.bots ?? []).find((candidate) => candidate.id === toast.botId)
    if (!bot) return
    void openBot(bot)
  }

  function handleBotNotificationTabClick(id: number) {
    const key = String(id)
    const direct = $tabs.find(
      (tab) => tab.id === id || tab.dshSessionId === key || tab.sessionId === key || tab.guiRuntimeSessionId === key,
    )
    if (direct) {
      activateTab(direct.id)
      return
    }
    const bot = (botRoster.bots ?? []).find((candidate) => botMainAliases(candidate).includes(key))
    if (bot) {
      void openBot(bot)
      return
    }
    pushToast({ severity: 'warning', title: tr('extensions.panel.sessionMissing'), durationMs: 5000 })
  }

  function manageBots() {
    if ($uiMode === 'tui') botManagerOpen = true
    else postToHost({ type: 'kode-open-panel', panel: 'kode-bots' })
  }
  let parkedContinuation = $state<number | null>(null)
  async function continueParked(tab: TabInfo) {
    if (parkedContinuation !== null) return
    parkedContinuation = tab.id
    try {
      const bot = (botRoster.bots ?? []).find((candidate) => tabMatchesBot(tab, candidate))
      if (bot && botMainSessionTab([tab], botMainAliases(bot))) {
        await openBot(bot)
      } else {
        const created = await continueInTui(tab, tab.backendKey, {
          ...(bot ? botLaunchOptions(bot, botRoster) : { permissionMode: tab.permissionMode }),
          cwd: tab.cwd,
          model: tab.model,
          botId: undefined,
          title: tab.title,
        })
        const session = created.guiRuntimeSessionId ?? created.sessionId
        if (bot && session) {
          botRoster = await ipc.mutateBots({ action: 'adopt', session, id: bot.id })
        }
      }
    } catch (error) {
      migrationFailed(tab, error instanceof Error ? error.message : String(error))
    } finally {
      parkedContinuation = null
    }
  }

  const windowsPlatform = isWindowsUserAgent(navigator.userAgent)
  let bootLoading = $state(true)
  let launchingView = $state(false)
  // The setup flow owns the gate. Additional configuration panels can follow
  // the mode choice here without launching either runtime between panels.
  let setupPanel = $state<'mode' | null>(null)
  let setupBusy = $state(false)
  let setupError = $state('')
  let finishSetup: (() => void) | null = null
  async function chooseFirstMode(mode: UiMode) {
    if (!finishSetup || setupBusy || (mode === 'view' && !dshView)) return
    setupBusy = true
    setupError = ''
    try {
      await saveUiMode(mode)
      finishSetup()
      finishSetup = null
      setupPanel = null
    } catch (error) {
      setupError = tr('firstRun.saveFailed', { error: describeError(error) })
    } finally {
      setupBusy = false
    }
  }
  async function runSetup() {
    setupPanel = 'mode'
    await new Promise<void>((resolve) => { finishSetup = resolve })
  }
  let bootStep = $state(0)
  let initializationError = $state('')
  let retryInitialization = $state<(() => void) | null>(null)
  const bootSteps = [...workspaceSteps, 'sessions']
  function advanceBoot(step: number) {
    bootStep = step
    diag('info', 'startup', 'initializing workspace', { step: bootSteps[step] })
  }
  async function waitForInitializationRetry(step: string, error: unknown) {
    diagError('startup', 'workspace initialization failed', error, { step })
    initializationError = describeError(error)
    await new Promise<void>((resolve) => { retryInitialization = resolve })
    retryInitialization = null
    initializationError = ''
  }
  let sessionStartError: string | null = $state(null)

  function friendlySessionStartError(error: unknown): string {
    const detail = error instanceof Error ? error.message : String(error)
    const normalized = detail.toLowerCase()
    if (normalized.includes('spawn child failed') || normalized.includes('enoent') || normalized.includes('not found')) {
      return tr('app.sessionStart.notFound')
    }
    if (normalized.includes('permission denied') || normalized.includes('access is denied')) {
      return tr('app.sessionStart.permission')
    }
    if (normalized.includes('cwd') || normalized.includes('working directory') || normalized.includes('directory')) {
      return tr('app.sessionStart.cwd')
    }
    return tr('app.sessionStart.fallback')
  }
  /** Phase 11.6:已配置的远端 endpoint 列表(含 connected 状态),用于状态栏指示器。
   * 不轮询 —— endpoint 变化时 EndpointDialog 关闭时手动刷新;connected 指向 WS 上线。
   * 启动时拉一次,EndpointDialog onClose 后再拉一次。 */
  let endpoints: EndpointSummary[] = $state([])
  let paletteOpen = $state(false)
  let renameOpen = $state(false)
  /** 显式弹出后端选择器(Cmd+T 触发,或主区域为空时常驻) */
  let chooserOpen = $state(false)
  $effect(() => {
    if (chooserOpen) void ipc.listBackends().then(rows => { backends = rows }).catch(error => console.warn('refresh shared Agents:', error))
  })
  let chooserWorkspace = $state<WsGroup | null>(null)
  /** Phase 9.1.2 配对弹层(给手机 App 扫 QR)*/
  let pairingOpen = $state(false)
  let accountMenuOpen = $state(false)
  let accountStatus = $state<CloudSyncStatus | null>(null)
  let sidebarAccount = $derived(accountStatus?.backends.find((b) => b.kind === 'account_relay') ?? null)
  /** Sidebar identity. Follows the pushed `cloud-status`, so a socket that
   *  connects or drops later shows without reopening anything; also read on
   *  start, when the menu opens and when an account surface closes. */
  $effect(() => watchCloudStatus((status) => { accountStatus = status }))
  async function refreshAccountStatus() {
    try {
      accountStatus = await ipc.cloudSyncStatus()
    } catch {
      // The service may still be starting; the label stays until it answers.
    }
  }
  $effect(() => {
    if (!settingsOpen) void refreshAccountStatus()
  })
  let settingsTab = $state<SettingsTab>('backends')
  function openSettings(tab: SettingsTab = 'backends') {
    settingsTab = tab
    accountMenuOpen = false
    settingsOpen = true
  }
  function closeSettings() {
    settingsOpen = false
  }
  async function signOutFromMenu() {
    accountMenuOpen = false
    if (!sidebarAccount) return
    try {
      accountStatus = await ipc.cloudAccountSignOut(sidebarAccount.id)
    } catch {
      openSettings('account')
    }
  }
  /** A session on another desktop of the account, opened from Monitor mode
   *  and shown over the tabs. Not a tab: it is never persisted or restored,
   *  and any local tab activation or new-session flow closes it. */
  type DeviceView = {
    device: AccountDevice
    session: AccountDeviceSession
    sessions: AccountDeviceSession[]
    workerScoped?: boolean
  }
  let deviceView = $state<DeviceView | null>(null)
  let deviceViewTab: number | null = null
  $effect(() => {
    // Keyboard tab switching and new sessions also leave the device view.
    const id = $activeId
    if (chooserOpen || id !== deviceViewTab) deviceView = null
    deviceViewTab = id
  })
  $effect(() => {
    if (!sidebarAccount?.active && !deviceView?.workerScoped) deviceView = null
  })
  function activateTab(id: number) {
    activityOpen = false
    deviceView = null
    panelView = null
    selectTab(id)
    const tab = $tabs.find((t) => t.id === id) ?? $activeTab ?? undefined
    requestViewSession(tab)
    noteBotSessionOpened(tab)
  }
  /** Keyboard tab switching selects a session by hand too. */
  function selectTabByUser(id: number) {
    selectTab(id)
    const tab = $tabs.find((t) => t.id === id) ?? $activeTab ?? undefined
    requestViewSession(tab)
    noteBotSessionOpened(tab)
  }
  /// An extension panel (team channels, …) in the main area, beside the
  /// session sidebar. Picking any session leaves it.
  let activityOpen = $state(false)
  let activityBadge = $state(0)
  let panelView = $state<PanelTarget | null>(null)
  let panelPhase = $state<'starting' | 'ready' | 'error'>('starting')
  let panelViewTab: number | null = null
  $effect(() => {
    const id = $activeId
    if (id !== panelViewTab) panelView = null
    panelViewTab = id
  })
  function openPanel(target: PanelTarget) {
    activityOpen = false
    if (panelView && panelKey(panelView) === panelKey(target)) {
      panelView = null
      return
    }
    deviceView = null
    chooserOpen = false
    panelPhase = 'starting'
    panelView = target
  }
  /** Read-only Worker inventory, shown in the right inspector column. */
  let workersOpen = $state(false)
  type WorkMode = 'worker' | 'monitor'
  let workMode = $state<WorkMode>(
    typeof localStorage !== 'undefined' && localStorage.getItem('kode.workMode') === 'monitor'
      ? 'monitor'
      : 'worker',
  )
  let monitorWorkerId = $state<string | null>(
    typeof localStorage !== 'undefined' ? localStorage.getItem('kode.monitorWorkerId') : null,
  )
  let workers = $state<WorkerDirectoryEntry[]>([])
  /** The account relay's desktops join the Worker list as `account:<device_id>`;
   *  their sessions open interactively in DeviceSession. */
  const ACCOUNT_WORKER_PREFIX = 'account:'
  let accountDevices = $state<AccountDevice[]>([])
  let accountSelfDeviceId = $state<string | null>(null)
  let accountDeviceSessions = $state<AccountDeviceSession[]>([])
  function accountDeviceId(workerId: string | null): string | null {
    return workerId?.startsWith(ACCOUNT_WORKER_PREFIX) ? workerId.slice(ACCOUNT_WORKER_PREFIX.length) : null
  }
  function workerSessionForView(session: WorkerSessionDto): AccountDeviceSession {
    return {
      id: session.id,
      backend_key: session.backend_key,
      title: session.title || null,
      model: session.model ?? null,
      status: session.status ?? 'idle',
      cwd: session.cwd ?? '',
    }
  }
  let modeWorkers = $derived<WorkerDirectoryEntry[]>([
    ...workers,
    ...accountDevices.map((device) => ({
      worker_id: `${ACCOUNT_WORKER_PREFIX}${device.device_id}`,
      name: device.name,
      display_name: device.name,
      hostname: null,
      online: device.online,
      last_seen_at: device.last_seen_at ?? 0,
      kode_version: null,
      os: null,
      arch: null,
      inventory_capable: false,
      bound: device.device_id === accountSelfDeviceId && !workers.some((worker) => worker.bound),
    })),
  ])
  let monitorSessions = $state<WorkerSessionDto[]>([])
  const monitorGroups = $derived(groupMonitorSessions(monitorSessions))
  const monitorRecentCwds = $derived(monitorRecentDirectories(monitorSessions))
  const monitorGrouped = $derived(monitorGroups.length > 1)
  let monitorSessionsLoading = $state(false)
  let monitorNewOpen = $state(false)
  function monitorGroupStorageKey(cwd: string): string {
    return `monitor:${monitorWorkerId ?? 'none'}\u0000${cwd}`
  }
  function isMonitorGroupCollapsed(cwd: string): boolean {
    return collapsedCwds.has(monitorGroupStorageKey(cwd))
  }
  function toggleMonitorGroup(cwd: string) {
    const key = monitorGroupStorageKey(cwd)
    const next = new Set(collapsedCwds)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    collapsedCwds = next
  }
  let localWorkerName = $state('Local worker')
  let activeModeWorkerName = $derived(
    workMode === 'monitor'
      ? modeWorkers.find((worker) => worker.worker_id === monitorWorkerId)?.name ?? 'Unknown worker'
      : localWorkerName,
  )
  /** Phase 11.4 远端 endpoint 配置面板 */
  let endpointsOpen = $state(false)
  /** 路径配置 banner —— 默认隐藏;用户可用 Cmd+, 打开 */
  let pathsOpen = $state(false)
  /** M4:memory review queue 面板。Cmd+Shift+M 打开。 */
  let memoryPanelOpen = $state(false)
  /** Memory git sync 配置面板。Cmd+P → "Memory: Sync settings…" */
  let memorySyncOpen = $state(false)
  let pluginPanelOpen = $state(false)
  /** M4.3:memory browse 面板(已 approve 池)。Cmd+Shift+B 打开。 */
  let memoryBrowseOpen = $state(false)
  /** 2026-06:Settings 面板(命令面板「Settings…」或 ⌘, 打开)。
   *  backend 的增删改查 + 开关全在这个面板内 inline 完成,不再有独立的 manage 浮层。 */
  let settingsOpen = $state(false)
  let deployOpen = $state(false)
  let workspacePanelOpen = $state(false)
  /** The inspector column hosts one panel at a time: Workspace or Worker details. */
  let inspectorOpen = $derived(workspacePanelOpen || workersOpen)
  $effect(() => { if (workspacePanelOpen) untrack(() => { workersOpen = false }) })
  $effect(() => { if (workersOpen) untrack(() => { workspacePanelOpen = false }) })
  let screenshotSettings = $state<ScreenshotSettings>(loadScreenshotSettings())
  let screenshotBusy = false
  let screenshotDraft: ScreenshotDraft | null = $state(null)
  let screenshotCopyBusy = $state(false)
  let screenshotFocusOrigin: HTMLElement | null = null
  type ScreenshotWindowState = {
    position: PhysicalPosition
    size: PhysicalSize
    maximized: boolean
    fullscreen: boolean
  }
  let screenshotWindowState: ScreenshotWindowState | null = null
  let registeredScreenshotShortcut: string | null = null
  let screenshotSettingsUnlisten: (() => void) | null = null
  // inspector 宽度可拖拽调整,带上下限。
  const INSPECTOR_MIN = 280
  const INSPECTOR_MAX = 1440
  let inspectorWidth = $state(420)
  let inspectorResizing = $state(false)

  // 终端面板:停靠在工作区检查器底部(right)或对话区下方(bottom,类似 VSCode Panel)
  const TERMINAL_POSITION_KEY = 'kode.shellTerminal.position'
  function loadTerminalPosition(): ShellTerminalPosition {
    try {
      return localStorage.getItem(TERMINAL_POSITION_KEY) === 'bottom' ? 'bottom' : 'right'
    } catch {
      return 'right'
    }
  }
  let terminalPanelOpen = $state(false)
  let terminalPosition = $state<ShellTerminalPosition>(loadTerminalPosition())
  let terminalEnsureToken = $state(0)
  let terminalHeight = $state(280)
  const TERMINAL_MIN_H = 80
  const TERMINAL_MAX_H = 800
  /** 底部停靠时给对话区至少保留的高度(含 44px 标题栏) */
  const MAIN_MIN_H_WITH_TERMINAL = 220

  async function refreshEndpoints() {
    try {
      endpoints = await endpointIpc.list()
    } catch {
      // endpoint 指示器不是主流程,失败时保持旧快照。
    }
  }

  async function loadAccountDevices(): Promise<boolean> {
    if (!sidebarAccount?.active) {
      accountDevices = []
      accountSelfDeviceId = null
      // Unknown until the account status has been read once.
      return accountStatus !== null
    }
    try {
      const reply = await ipc.accountDevices()
      accountDevices = reply.devices
      accountSelfDeviceId = reply.self_device_id
      return true
    } catch {
      // Offline: keep the last list rather than dropping a monitored desktop.
      return false
    }
  }

  async function refreshWorkerDirectory() {
    const [syncWorkers, accountKnown] = await Promise.all([
      ipc.cloudSyncWorkers().then((response) => response.workers ?? []).catch(() => [] as WorkerDirectoryEntry[]),
      loadAccountDevices(),
    ])
    workers = syncWorkers
    const local = modeWorkers.find((worker) => worker.bound)
    if (local) localWorkerName = local.name
    const accountMonitor = accountDeviceId(monitorWorkerId) !== null
    if (
      workMode === 'monitor' &&
      monitorWorkerId &&
      (!accountMonitor || accountKnown) &&
      !modeWorkers.some((worker) => worker.worker_id === monitorWorkerId)
    ) {
      monitorWorkerId = null
    }
  }
  function workerRemoved(workerId: string) {
    workers = workers.filter((worker) => worker.worker_id !== workerId)
    if (monitorWorkerId === workerId) {
      monitorWorkerId = null
      monitorSessions = []
      monitorSessionsLoading = false
      try {
        localStorage.removeItem('kode.monitorWorkerId')
      } catch {
        // Navigation state is best effort; server state is authoritative.
      }
    }
    void refreshWorkerDirectory()
  }
  $effect(() => {
    // Signing in or out of the account adds or removes its desktops.
    void sidebarAccount?.active
    untrack(() => void refreshWorkerDirectory())
  })

  function selectWorkMode(mode: WorkMode, worker?: WorkerDirectoryEntry) {
    workMode = mode
    monitorWorkerId = mode === 'monitor' ? (worker?.worker_id ?? monitorWorkerId) : null
    // The open conversation owns its source Worker. Navigation, mode and list
    // selection changes never close it; only an explicit session click/close does.
    if (mode === 'worker') {
      monitorSessions = []
      accountDeviceSessions = []
      monitorSessionsLoading = false
    } else if (monitorWorkerId) {
      void refreshMonitorSessions(monitorWorkerId)
    }
    try {
      localStorage.setItem('kode.workMode', mode)
      if (monitorWorkerId) localStorage.setItem('kode.monitorWorkerId', monitorWorkerId)
      else localStorage.removeItem('kode.monitorWorkerId')
    } catch {
      // 非关键状态,不阻断模式切换。
    }
  }

  /** `quiet` refreshes keep the current list on screen instead of a loading state. */
  async function refreshMonitorSessions(workerId: string, quiet = false) {
    if (!quiet) monitorSessionsLoading = true
    const deviceId = accountDeviceId(workerId)
    try {
      if (deviceId) {
        // Listing extends that desktop's viewing lease, so it streams only while monitored.
        accountDeviceSessions = (await ipc.accountDeviceSessions(deviceId)).sessions
        monitorSessions = accountDeviceSessions.map((session) => ({
          id: session.id,
          title: session.title ?? '',
          backend_key: session.backend_key,
          model: session.model ?? undefined,
          status: session.status,
          cwd: session.cwd,
        }))
      } else {
        accountDeviceSessions = []
        monitorSessions = (await ipc.cloudSyncWorkerSessions(workerId)).sessions ?? []
      }
    } catch {
      if (!quiet) monitorSessions = []
    } finally {
      if (monitorWorkerId === workerId) monitorSessionsLoading = false
    }
  }
  $effect(() => {
    if (workMode !== 'monitor' || !monitorWorkerId) return
    const workerId = monitorWorkerId
    const timer = setInterval(() => {
      if (!document.hidden) void refreshMonitorSessions(workerId, true)
    }, 2_000)
    return () => clearInterval(timer)
  })

  function openMonitorSession(session: WorkerSessionDto) {
    const deviceId = accountDeviceId(monitorWorkerId)
    if (deviceId) {
      const device = accountDevices.find((d) => d.device_id === deviceId)
      const full = accountDeviceSessions.find((s) => s.id === session.id)
      if (!device || !full) return
      chooserOpen = false
      deviceView = { device, session: full, sessions: accountDeviceSessions }
      return
    }
    const worker = workers.find((entry) => entry.worker_id === monitorWorkerId)
    if (!worker) return
    const sessions = monitorSessions.map(workerSessionForView)
    const full = sessions.find((entry) => entry.id === session.id)
    if (!full) return
    chooserOpen = false
    deviceView = {
      device: {
        device_id: worker.worker_id,
        name: worker.name,
        online: worker.online,
        last_seen_at: worker.last_seen_at,
      },
      session: full,
      sessions,
      workerScoped: true,
    }
  }

  function isOpenMonitorSession(workerId: string | null, sessionId: number): boolean {
    if (!workerId) return false
    const deviceId = accountDeviceId(workerId) ?? workerId
    return deviceView?.device.device_id === deviceId && deviceView.session.id === sessionId
  }

  function startNewSession() {
    activityOpen = false
    sessionStartError = null
    chooserWorkspace = null
    if (workMode === 'monitor' && monitorWorkerId) {
      monitorNewOpen = true
      return
    }
    chooserOpen = true
  }

  async function monitorSessionCreated(session: WorkerSessionDto) {
    monitorNewOpen = false
    if (!monitorWorkerId) return
    await refreshMonitorSessions(monitorWorkerId)
    const created = monitorSessions.find((candidate) => candidate.id === session.id)
    if (created) openMonitorSession(created)
  }

  async function onDeployCompleted() {
    await refreshEndpoints()
    window.dispatchEvent(new CustomEvent('kode:endpoints-changed'))
  }

  function screenshotAccelerator(): string | null {
    if (screenshotSettings.shortcut === 'cmd-shift-s') return 'CommandOrControl+Shift+S'
    if (screenshotSettings.shortcut === 'cmd-shift-k') return 'CommandOrControl+Shift+K'
    if (screenshotSettings.shortcut === 'cmd-alt-s') return 'CommandOrControl+Alt+S'
    return null
  }

  async function runConfiguredScreenshot() {
    if (screenshotBusy) return
    screenshotFocusOrigin = document.activeElement instanceof HTMLElement ? document.activeElement : null
    screenshotBusy = true
    try {
      let editorMonitor: Monitor | null
      if (screenshotSettings.mode === 'area') {
        const cursor = await cursorPosition()
        editorMonitor = await monitorFromPoint(cursor.x, cursor.y)
        screenshotDraft = await ipc.captureInteractiveScreenshot()
      } else {
        editorMonitor = await currentMonitor()
        screenshotDraft = await ipc.captureWindowScreenshot(appWindow.label)
      }
      if (!editorMonitor) throw new Error('Could not resolve the display for screenshot editing')
      await enterScreenshotFullscreen(editorMonitor)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      if (detail.includes('cancelled')) return
      pushToast({
        severity: 'error',
        title: t('settings.capture.failed'),
        detail,
      })
    } finally {
      screenshotBusy = false
      if (!screenshotDraft) {
        screenshotFocusOrigin?.focus()
        screenshotFocusOrigin = null
      }
    }
  }

  async function enterScreenshotFullscreen(monitor: Monitor) {
    screenshotWindowState = {
      position: await appWindow.outerPosition(),
      size: await appWindow.outerSize(),
      maximized: await appWindow.isMaximized(),
      fullscreen: await appWindow.isFullscreen(),
    }
    if (screenshotWindowState.fullscreen) await appWindow.setFullscreen(false)
    if (screenshotWindowState.maximized) await appWindow.unmaximize()
    await appWindow.setPosition(new PhysicalPosition(monitor.position.x, monitor.position.y))
    await appWindow.setSize(new PhysicalSize(monitor.size.width, monitor.size.height))
    await new Promise((resolve) => setTimeout(resolve, 60))
    await appWindow.setFullscreen(true)
  }

  async function confirmScreenshotCrop(crop: ScreenshotCrop) {
    if (!screenshotDraft || screenshotCopyBusy) return
    screenshotCopyBusy = true
    try {
      await ipc.copyScreenshotCrop(screenshotDraft.pngBase64, crop)
      await closeScreenshotEditor()
      pushToast({ severity: 'success', title: t('settings.capture.copied') })
    } catch (error) {
      pushToast({
        severity: 'error',
        title: t('settings.capture.failed'),
        detail: error instanceof Error ? error.message : String(error),
      })
    } finally {
      screenshotCopyBusy = false
    }
  }

  async function closeScreenshotEditor() {
    screenshotDraft = null
    await restoreScreenshotWindow()
    await tick()
    screenshotFocusOrigin?.focus()
    screenshotFocusOrigin = null
  }

  async function restoreScreenshotWindow() {
    const previous = screenshotWindowState
    screenshotWindowState = null
    if (!previous) return
    await appWindow.setFullscreen(false)
    await new Promise((resolve) => setTimeout(resolve, 60))
    await appWindow.setPosition(previous.position)
    await appWindow.setSize(previous.size)
    if (previous.maximized) await appWindow.maximize()
    if (previous.fullscreen) await appWindow.setFullscreen(true)
  }

  async function syncScreenshotShortcutRegistration() {
    if (registeredScreenshotShortcut) {
      try {
        await unregister(registeredScreenshotShortcut)
      } catch {}
      registeredScreenshotShortcut = null
    }
    const accelerator = screenshotAccelerator()
    if (!accelerator) return
    try {
      await register(accelerator, (event: { state?: string }) => {
        if ((event as { state?: string }).state === 'Released') return
        void runConfiguredScreenshot()
      })
      registeredScreenshotShortcut = accelerator
    } catch (error) {
      pushToast({
        severity: 'warning',
        title: 'Global screenshot shortcut unavailable',
        detail: `${screenshotShortcutLabel(screenshotSettings.shortcut)} may already be in use by another app.`,
      })
      console.warn('register screenshot shortcut failed:', error)
    }
  }

  function toggleTerminalPanel() {
    if (terminalPanelOpen) {
      terminalPanelOpen = false
      return
    }
    terminalPanelOpen = true
    terminalEnsureToken += 1
    // 右侧停靠时终端挂在 inspector 里,inspector 关着就看不到
    if (terminalPosition === 'right') workspacePanelOpen = true
  }

  function toggleTerminalPosition() {
    terminalPosition = terminalPosition === 'right' ? 'bottom' : 'right'
    try { localStorage.setItem(TERMINAL_POSITION_KEY, terminalPosition) } catch { /* 静默 */ }
    if (terminalPosition === 'right') workspacePanelOpen = true
  }

  /** 底部停靠只在有会话的对话区显示;welcome / chooser 页面没有可附着的 workspace */
  let bottomTerminalVisible = $derived(
    terminalPanelOpen && terminalPosition === 'bottom' && $tabs.length > 0 && !chooserOpen,
  )

  function startInspectorResize(e: PointerEvent) {
    e.preventDefault()
    inspectorResizing = true
    const startX = e.clientX
    const startW = inspectorWidth
    // 上限同时受窗口宽度约束(最多留 360px 给主区)
    const maxByWindow = Math.max(INSPECTOR_MIN, window.innerWidth - 360)
    const upper = Math.min(INSPECTOR_MAX, maxByWindow)
    const onMove = (ev: PointerEvent) => {
      // 把手在 inspector 左缘:向左拖(clientX 变小)→ 变宽
      const next = startW + (startX - ev.clientX)
      inspectorWidth = Math.min(upper, Math.max(INSPECTOR_MIN, next))
    }
    const onUp = () => {
      inspectorResizing = false
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  function startTerminalResize(e: PointerEvent) {
    e.preventDefault()
    const startY = e.clientY
    const startH = terminalHeight
    const container = (e.currentTarget as HTMLElement | null)?.closest<HTMLElement>('.main, .inspector-content')
    const upper = container
      ? Math.max(TERMINAL_MIN_H, Math.min(TERMINAL_MAX_H, container.clientHeight - MAIN_MIN_H_WITH_TERMINAL))
      : TERMINAL_MAX_H
    const onMove = (ev: PointerEvent) => {
      // 把手在终端面板上缘:向上拖(clientY 变小)→ 变高
      const next = startH + (startY - ev.clientY)
      terminalHeight = Math.min(upper, Math.max(TERMINAL_MIN_H, next))
    }
    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  /** 当前展开 ⋯ 菜单的 tab id;同时只开一个 */
  let menuOpenId = $state<SessionId | null>(null)
  /** Avatar picker 状态:null = 关闭;对象 = 已打开,绑定到对应 tab */
  let pickerState = $state<{
    tabId: SessionId
    tabBackendKey: string
    avatarId: string | null
    rect: DOMRect
  } | null>(null)
  /** 当前行内 rename 的 tab id */
  let editingId = $state<SessionId | null>(null)
  /** 行内 rename 输入值 */
  let editValue = $state('')
  /** 行内 rename input 的 DOM 引用,用于 $effect 聚焦 */
  let renameInputEl: HTMLInputElement | null = $state(null)
  /** dnd 进行中 —— 禁用 ⋯ 按钮 hover 显形,避免拖拽途中误触 */
  let dragging = $state(false)
  /** workspace 分组拖拽已真正开始;仅此时显示 header 前方的拖动提示。 */
  let workspaceDragging = $state(false)
  /** workspace header 同时是折叠按钮和拖拽 handle;拖拽后的 click 不能再触发折叠。 */
  let suppressNextWorkspaceHeaderClick = $state(false)
  /**
   * 工作区分栏:按 cwd 把 tabs 分组,每组一个可折叠 section header。
   * 单 workspace 时退化为平铺列表(不渲染 header),避免常见单项目场景出现多余 UI。
   *
   * DnD 影子数组改为按 cwd 分组的 `groupShadows` —— 每个 workspace 一个独立
   * dndzone(type 带 cwd 后缀),自然禁止跨组拖拽(tab 的 cwd 在 spawn 时固定,
   * 跨组拖拽语义上矛盾)。consider 改影子,finalize 落回 $tabs + schedulePersist。
   *
   * **必须用 $effect 在非拖拽时把分组同步到 groupShadows** —— dndzone 的 update
   * hook 遍历 node.children 绑 mousedown,若 items 初始为空或与实际 DOM 不同步,
   * mousedown 绑不上;拖拽开始后 shadow item 不会进入 DOM,被拖的 tab 会“消失”。
   */
  type WsGroup = {
    id: string
    cwd: string
    name: string
    fullPath: string
    pathHint: string
    showPathHint: boolean
    endpointKind: 'local' | 'remote'
    tabs: TabInfo[]
  }

  /** 按 endpoint + cwd 分组(保留首次出现顺序);cwd 缺失归入 '(no cwd)' 组,显示名 Other。
   *  id 字段值 = endpoint + cwd,用于 dnd item 标识、折叠状态和同路径 local/remote 隔离。 */
  const wsGroups = $derived.by<WsGroup[]>(() => {
    const order: string[] = []
    const map = new Map<string, TabInfo[]>()
    const homes = Object.values(botRoster.homes ?? {})
    for (const t of $tabs) {
      if (t.pa_main) continue
      if (t.endpointId?.kind !== 'remote' && (
        (botRoster.bots ?? []).some((bot) => tabMatchesBot(t, bot)) || isBotInternalPath(t.cwd, botRoster.root, homes)
      )) continue
      const key = wsGroupKey(t)
      let arr = map.get(key)
      if (!arr) {
        arr = []
        map.set(key, arr)
        order.push(key)
      }
      arr.push(t)
    }

    const draft = order.map((key) => {
      const tabs = map.get(key)!
      const first = tabs[0]
      const cwd = first.cwd ?? '(no cwd)'
      const endpoint = wsEndpointInfo(first)
      const name = first.workspaceTitle || (cwd === '(no cwd)' ? 'Other' : wsBasename(cwd))
      return {
        id: key,
        cwd,
        name,
        fullPath: cwd === '(no cwd)' ? '' : wsCompactPath(cwd, homeDir),
        pathHint: cwd === '(no cwd)' ? '' : wsPathHint(cwd, homeDir),
        showPathHint: false,
        endpointKind: endpoint.kind,
        tabs,
      }
    })

    const nameCounts = new Map<string, number>()
    for (const g of draft) nameCounts.set(g.name, (nameCounts.get(g.name) ?? 0) + 1)
    return draft.map((g) => ({
      ...g,
      showPathHint: (nameCounts.get(g.name) ?? 0) > 1 && !!g.pathHint,
    }))
  })

  /** 是否渲染分组 header —— 单组时不渲染,保持原平铺体验。 */
  const wsGrouped = $derived(wsGroups.length > 1)
  function isWsGroupCollapsed(group: WsGroup): boolean {
    if (collapsedCwds.has(group.id)) return true
    const first = group.tabs[0]
    return !!(group as any).isDndShadowItem && !!first && collapsedCwds.has(wsGroupKey(first))
  }

  /** 每个 workspace 的 dnd 影子数组;非拖拽时由 $effect 从 wsGroups 同步。 */
  let groupShadows = $state<Record<string, TabInfo[]>>({})
  $effect(() => {
    if (dragging) return
    const next: Record<string, TabInfo[]> = {}
    for (const g of wsGroups) next[g.id] = g.tabs
    groupShadows = next
  })

  /** workspace 分组顺序的影子数组;拖拽时跟随,非拖拽时由 $effect 同步。 */
  let wsShadows = $state<WsGroup[]>([])
  $effect(() => {
    if (dragging) return
    wsShadows = [...wsGroups]
  })

  /** 折叠的 workspace cwd 集合;持久化到 localStorage,默认全展开。 */
  const WS_COLLAPSED_KEY = 'kode:workspace-collapsed'
  let collapsedCwds = $state<Set<string>>(loadCollapsedCwds())
  $effect(() => {
    try {
      localStorage.setItem(WS_COLLAPSED_KEY, JSON.stringify([...collapsedCwds]))
    } catch { /* localStorage 不可用时静默 */ }
  })
  function loadCollapsedCwds(): Set<string> {
    try {
      const raw = localStorage.getItem(WS_COLLAPSED_KEY)
      if (!raw) return new Set()
      const arr = JSON.parse(raw)
      return Array.isArray(arr) ? new Set(arr.filter((x) => typeof x === 'string')) : new Set()
    } catch {
      return new Set()
    }
  }
  function toggleCollapse(groupId: string) {
    const next = new Set(collapsedCwds)
    if (next.has(groupId)) next.delete(groupId)
    else next.add(groupId)
    collapsedCwds = next
  }
  function onWorkspaceHeaderClick(e: MouseEvent, groupId: string) {
    if (suppressNextWorkspaceHeaderClick) {
      e.preventDefault()
      suppressNextWorkspaceHeaderClick = false
      return
    }
    toggleCollapse(groupId)
  }

  function createWorkspaceSession(group: WsGroup) {
    chooserWorkspace = group
    sessionStartError = null
    chooserOpen = true
  }

  /**
   * 切到某 tab 时,若其所在 workspace 被折叠,自动展开 —— active tab 永远可见。
   *
   * **只在 active tab 的 id 变化时触发**,不在 collapsedCwds 变化时触发:
   * 否则用户手动折叠 active tab 所在组时,这个 effect 会立刻把它展开回去
   * (因为 collapsedCwds 变 → effect 重跑 → active 的 cwd 还在集合里 → 删掉 → 展开),
   * 导致「选中了 session 的 workspace 组无法收起」。
   * 用 lastExpandedForActiveId 守门:id 没变就跳过,尊重用户的手动折叠。
   */
  let lastExpandedForActiveId: number | null = null
  $effect(() => {
    const at = $activeTab
    if (!at) { lastExpandedForActiveId = null; return }
    if (at.id !== lastExpandedForActiveId) {
      lastExpandedForActiveId = at.id
      const groupId = wsGroupKey(at)
      if (collapsedCwds.has(groupId)) {
        const next = new Set(collapsedCwds)
        next.delete(groupId)
        collapsedCwds = next
      }
    }
  })

  function wsEndpointInfo(tab: TabInfo): { kind: 'local' | 'remote'; label: string } {
    if (tab.endpointId?.kind === 'remote') return { kind: 'remote', label: tab.endpointId.id }
    return { kind: 'local', label: 'local' }
  }
  function wsGroupKey(tab: TabInfo): string {
    const cwd = tab.cwd ?? '(no cwd)'
    const endpoint = wsEndpointInfo(tab)
    return `${endpoint.kind}:${endpoint.label}\u0000${cwd}`
  }
  function wsBasename(cwd: string): string {
    const parts = cwd.split('/').filter(Boolean)
    return parts[parts.length - 1] ?? cwd
  }
  function wsCompactPath(cwd: string, home: string): string {
    if (!cwd) return ''
    if (home && (cwd === home || cwd.startsWith(home + '/'))) {
      return '~' + cwd.slice(home.length)
    }
    return cwd
  }
  function wsPathHint(cwd: string, home: string): string {
    const compact = wsCompactPath(cwd, home)
    const idx = compact.lastIndexOf('/')
    const parent = idx > 0 ? compact.slice(0, idx) : compact
    if (parent.length <= 34) return parent
    const parts = parent.split('/').filter(Boolean)
    const tail = parts.slice(-2).join('/')
    if (parent.startsWith('~/')) return `~/…/${tail}`
    if (parent.startsWith('/')) return `…/${tail}`
    return `…/${tail}`
  }

  /**
   * 右键 / ⋯ 菜单的固定定位样式。用 position: fixed 让菜单逃出 .tab-list 的
   * overflow:auto 裁切(底部 tab 的菜单不会被截断)。打开时根据锚点元素在视口
   * 里的位置算 top/right;下方空间不够时翻转到上方。
   */
  let menuStyle = $state('')
  function toggleMenu(id: SessionId, anchorEl?: HTMLElement) {
    if (menuOpenId === id) {
      menuOpenId = null
      return
    }
    if (anchorEl) {
      const r = anchorEl.getBoundingClientRect()
      // Reserve room for the optional restore action and keep the menu onscreen.
      const menuW = 168
      const menuH = 164
      const right = Math.min(window.innerWidth - menuW - 4, window.innerWidth - r.right)
      const spaceBelow = window.innerHeight - r.bottom
      const flipUp = spaceBelow < menuH + 8 && r.top > menuH + 8
      const top = flipUp ? r.top - menuH - 4 : r.bottom + 4
      menuStyle = `position:fixed;top:${top}px;right:${Math.max(4, right)}px;left:auto;`
    } else {
      menuStyle = ''
    }
    menuOpenId = id
  }
  function closeMenu() {
    menuOpenId = null
  }
  /** 关闭 tab 前的二次确认。killSession 不可撤销,弹窗确认后再执行 closeTab。 */
  let closeConfirm = $state<{ id: SessionId; title: string } | null>(null)
  function requestCloseTab(id: SessionId, title: string) {
    closeConfirm = { id, title }
  }
  function confirmCloseTab() {
    if (!closeConfirm) return
    const id = closeConfirm.id
    closeConfirm = null
    closeTab(id)
  }
  function cancelCloseTab() {
    closeConfirm = null
  }
  function restoreExitedSession() {
    const recovery = $sessionExitRecovery
    sessionExitRecovery.set(null)
    if (!recovery) return
    void restoreTab(recovery.id).catch((error) => {
      pushToast({ severity: 'error', title: tr('terminal.exitRecovery.restore'), detail: String(error) })
    })
  }
  function deferExitedSession() {
    sessionExitRecovery.set(null)
  }
  /** 打开 avatar picker,锚定到触发元素的位置 */
  function openAvatarPicker(
    tabId: SessionId,
    avatarId: string | null,
    rect: DOMRect,
  ) {
    const tab = $tabs.find((t) => t.id === tabId)
    pickerState = {
      tabId,
      tabBackendKey: tab?.backendKey ?? '',
      avatarId,
      rect,
    }
  }
  function closeAvatarPicker() {
    pickerState = null
  }
  async function requestAvatarGeneration(tabId: SessionId) {
    const tab = $tabs.find((candidate) => candidate.id === tabId)
    if (!tab || tab.exited != null) {
      pushToast({
        severity: 'error',
        title: 'Avatar request not sent',
        detail: 'The selected CLI session is no longer available.',
      })
      return
    }
    if (tab.endpointId?.kind === 'remote') {
      pushToast({
        severity: 'warning',
        title: 'Local session required',
        detail: 'Custom avatar generation currently writes to this device, so choose a local CLI tab.',
      })
      return
    }

    try {
      const request = await ipc.getAvatarGenerationPrompt($currentLocale)
      selectTab(tab.id)
      await ipc.writeInput(
        tab.id,
        new TextEncoder().encode(`${request.prompt}\r`),
        tab.endpointId,
      )
      pickerState = null
      pushToast({
        severity: 'success',
        title: 'Avatar request sent',
        detail: 'Continue the design conversation in the selected CLI tab.',
      })
    } catch (error) {
      pushToast({
        severity: 'error',
        title: 'Avatar request not sent',
        detail: error instanceof Error ? error.message : String(error),
      })
    }
  }
  function startRename(id: SessionId, currentTitle: string) {
    editingId = id
    editValue = currentTitle
    menuOpenId = null
  }
  function commitRename(id: SessionId) {
    const v = editValue.trim()
    // 行内重命名也必须通知后端,否则云同步/手机端收不到 meta { title }。
    if (v) void renameTabAndSync(id, v)
    editingId = null
  }
  /** 乐观更新标签，再把名称同步给会话所在主机。 */
  function renameTabAndSync(id: SessionId, title: string) {
    const tab = $tabs.find((t) => t.id === id)
    return applyTabRename(id, tab?.endpointId, title, { renameTab, setTitle: ipc.setTitle })
  }
  function cancelRename() {
    editingId = null
  }
  // 进入编辑态时聚焦 + 全选 input
  $effect(() => {
    if (editingId != null && renameInputEl) {
      renameInputEl.focus()
      renameInputEl.select()
    }
  })
  /**
   * 全局 click-outside:点非菜单/more-btn 区域时关菜单。挂在 <svelte:window> 上,
   * 覆盖终端区、sidebar 空白、inspector 等所有区域 —— 不再依赖事件穿过 dndzone
   * 冒泡到 .tab-list。more-btn / 菜单项的 onclick 都 stopPropagation,不会误触。
   */
  function onGlobalClick(e: MouseEvent) {
    if (menuOpenId == null) return
    const target = e.target as Element | null
    if (target && target.closest('.tab-menu, .more-btn')) return
    closeMenu()
  }
  /** compact 模式右键 → 开菜单 */
  function onTabContext(e: MouseEvent, id: SessionId) {
    e.preventDefault()
    toggleMenu(id, e.currentTarget as HTMLElement)
  }

  /**
   * 文件拖入当前会话 composer。
   *
   * 外部(Finder / Explorer / VS Code)走 Tauri `onDragDropEvent`:WKWebView 的
   * HTML5 `File.path` / `text/uri-list` 经常是空的,只有原生事件带绝对路径。
   * 内部 WorkspacePanel 文件树使用 workspace_drag 指针事件，不依赖原生拖拽。
   * HTML5 自定义 MIME handler 保留用于兼容其它内部来源。
   *
   * xterm.js 会消费终端区的 HTML5 drop,所以拖拽中渲染 overlay 覆盖终端。
   */
  function insertDroppedPaths(paths: string[], source: 'internal' | 'external') {
    const tab = $activeTab
    if (!tab || paths.length === 0) return
    if (source === 'external' && tab.endpointId?.kind === 'remote') {
      const target = { ...tab.endpointId }
      const id = tab.id
      const key = `${id}:${target.id}:${paths.join('\0')}`
      const targetExists = () => $tabs.some(candidate => candidate.id === id && candidate.endpointId?.kind === 'remote'
        && candidate.endpointId.id === target.id && candidate.exited == null)
      void remoteDropGuard.run(key, () => withRemoteUpload(id, targetExists, async start => {
        start()
        const inserted = await insertRemoteAttachments(
          () => ipc.uploadRemoteAttachments(target.id, paths),
          targetExists,
          text => ipc.writeInput(id, new TextEncoder().encode(text), target),
        )
        if (inserted) {
          pushToast({ severity: 'success', title: t('attachments.added'), durationMs: 1800 })
          if ($activeTab?.id === id) focusTerminal()
        }
      })).catch(error => pushToast({ severity: 'error', title: t('attachments.error.title'), detail: String(error) }))
      return
    }
    if (source === 'external') {
      const key = `${tab.id}:${paths.join('\0')}`
      const now = Date.now()
      if (key === lastExternalDropKey && now - lastExternalDropAt < 500) return
      lastExternalDropKey = key
      lastExternalDropAt = now
    }
    void insertWorkspaceReference(composerPathReferences(paths))
  }
  function receiveWorkspaceReference(reference: WorkspaceReference) {
    const tab = $activeTab
    if (!tab || chooserOpen || tab.exited != null) return
    const endpoint = tab.endpointId?.kind === 'remote' ? tab.endpointId.id : null
    if (reference.endpointId !== endpoint) {
      pushToast({ severity: 'error', title: t('workspace.files.differentEndpoint') })
      return
    }
    void insertWorkspaceReference(composerPathReferences([reference.path]))
  }
  function onMainDragOver(e: DragEvent) {
    const types = [...(e.dataTransfer?.types ?? [])]
    if (!types.includes('application/x-kode-file') && !hasExternalFileDrag(types)) return
    e.preventDefault()
    e.dataTransfer!.dropEffect = 'copy'
    dragOver = true
  }
  function onMainDragLeave(e: DragEvent) {
    const bounds = (e.currentTarget as HTMLElement).getBoundingClientRect()
    if (e.clientX <= bounds.left || e.clientX >= bounds.right
      || e.clientY <= bounds.top || e.clientY >= bounds.bottom) dragOver = false
  }
  function onOverlayDrop(e: DragEvent) {
    const types = [...(e.dataTransfer?.types ?? [])]
    if (!types.includes('application/x-kode-file') && !hasExternalFileDrag(types)) return
    // Workspace owns external file imports; the composer capture handler must
    // not consume the same HTML5 drop on macOS.
    if (!types.includes('application/x-kode-file')
      && (e.target as Element | null)?.closest('[data-workspace-files]')) return
    e.preventDefault()
    e.stopPropagation()
    dragOver = false
    const dt = e.dataTransfer
    if (!dt) return
    const tab = $activeTab
    if (!tab) return

    // 1. 内部拖拽(WorkspacePanel 文件树)
    const raw = dt.getData('application/x-kode-file')
    if (raw) {
      try {
        const { path, endpointId } = JSON.parse(raw) as { path: string; endpointId: string | null }
        if (typeof path !== 'string' || !path) return
        receiveWorkspaceReference({ path, endpointId })
      } catch {}
      return
    }

    // 2. 外部文件。macOS 关闭了原生 handler,只剩 HTML5 drop;WKWebView 通常既不给
    // File.path 也不给 uri-list,这时从系统拖拽剪贴板读回这次拖拽的路径。
    if (!hasExternalFileDrag(types)) return
    void htmlDroppedPaths(dt).then(paths => insertDroppedPaths(paths, 'external'))
  }
  function onNativeFileDrop(event: { payload: { type: string; paths?: string[]; position?: { x: number; y: number } } }) {
    const payload = event.payload
    const signature = `${payload.type}:${payload.position?.x ?? ''}:${payload.position?.y ?? ''}:${(payload.paths ?? []).join('\0')}`
    const now = Date.now()
    if (signature === lastNativeDropSignature && now - lastNativeDropAt < 100) return
    lastNativeDropSignature = signature
    lastNativeDropAt = now

    if (routeWorkspaceNativeDrop(payload)) { dragOver = false; return }
    if (payload.type === 'enter' || payload.type === 'over') {
      dragOver = true
      return
    }
    if (payload.type === 'leave') {
      dragOver = false
      return
    }
    if (payload.type !== 'drop') return
    dragOver = false
    insertDroppedPaths(absoluteOsDroppedPaths(payload.paths ?? []), 'external')
  }
  /**
   * `dragOver` is a latch that only drag events clear, and those can go missing:
   * a file dragged in from outside has no source to end it, and WebView2 on
   * Windows drops `leave` / `drop` at times. The overlay then stayed up and its
   * capture layer kept the terminal from taking input. Real pointer activity
   * means any drag is over.
   */
  function settleDragOver(e: Event) {
    if (dragOver && endsDragOverlay(e.type, (e as MouseEvent).buttons)) dragOver = false
  }
  async function installNativeFileDropListeners() {
    let installed = 0
    try {
      fileDropUnlisten = await getCurrentWebview().onDragDropEvent(onNativeFileDrop)
      installed++
    } catch (e) {
      console.warn('webview onDragDropEvent failed:', e)
    }
    try {
      fileDropWindowUnlisten = await getCurrentWindow().onDragDropEvent(onNativeFileDrop)
      installed++
    } catch (e) {
      console.warn('window onDragDropEvent failed:', e)
    }
    return installed
  }
  /** 拖拽完成后 focus 到终端,让用户直接继续打字 */
  function focusTerminal() {
    focusConversationInput()
  }

  const structuredSessions: Record<number, StructuredSession | undefined> = {}

  /** Insert workspace context into the active composer without submitting it. */
  async function insertWorkspaceReference(text: string) {
    const tab = $activeTab
    if (!tab || !text) return
    try {
      // A cold placeholder has no live session id; start it before writing.
      const startedId = await ensureTabStarted(tab.id)
      if (startedId == null && tab.cold) return
      const liveId = startedId ?? tab.id
      const live = $tabs.find((t) => t.id === liveId) ?? tab
      // Never let referenced file content smuggle terminal control sequences into the PTY.
      // Multiline context uses bracketed paste so embedded LF stays in the composer.
      const safe = text
        .replace(/\r\n?/g, '\n')
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
      if (live.transportKind === 'acp') {
        structuredSessions[liveId]?.insertReference(safe)
        return
      }
      const input = safe.includes('\n') ? `\x1b[200~${safe}\x1b[201~` : safe
      await ipc.writeInput(liveId, new TextEncoder().encode(input), live.endpointId)
      focusTerminal()
    } catch (error) {
      pushToast({
        severity: 'error',
        title: 'Reference not added',
        detail: error instanceof Error ? error.message : String(error),
      })
    }
  }
  function onDndConsider(e: CustomEvent<DndEvent>) {
    e.stopPropagation()
    // svelte-dnd-action 不走原生 dragstart;第一次 consider 才表示拖拽真正开始。
    dragging = true
    menuOpenId = null
    // consider 频繁触发 —— 只改当前组的影子数组,不写 store,不 schedulePersist。
    // detail.items 包含 shadow item,必须用于渲染,否则被拖 tab 会从 DOM 中“消失”。
    const groupId = (e.currentTarget as HTMLElement).dataset.groupId ?? ''
    groupShadows = { ...groupShadows, [groupId]: [...(e.detail.items as TabInfo[])] }
  }
  function onDndFinalize(e: CustomEvent<DndEvent>) {
    e.stopPropagation()
    const groupId = (e.currentTarget as HTMLElement).dataset.groupId ?? ''
    const finalItems = e.detail.items as TabInfo[]
    const original = wsGroups.find((g) => g.id === groupId)?.tabs ?? []
    // 保护持久状态:异常空 items / 跨组混入绝不能落盘。
    if (finalItems.length !== original.length || finalItems.some((t) => !original.some((o) => o.id === t.id))) {
      dragging = false
      groupShadows = { ...groupShadows, [groupId]: [...original] }
      return
    }
    groupShadows = { ...groupShadows, [groupId]: [...finalItems] }
    // 重建完整 $tabs 顺序:其他组保持原序,当前组用 finalize 后的新序。
    const nextOrder: SessionId[] = []
    for (const g of wsGroups) {
      const src = g.id === groupId ? finalItems : g.tabs
      for (const t of src) nextOrder.push(t.id)
    }
    reorderTabs(nextOrder)
    dragging = false
  }

  /** workspace 分组级别的拖拽回调:把整个分组上下重排。 */
  function clearWorkspaceHeaderClickSuppression() {
    window.setTimeout(() => {
      suppressNextWorkspaceHeaderClick = false
    }, 0)
  }
  function onWsDndConsider(e: CustomEvent<DndEvent>) {
    if (e.target !== e.currentTarget) return
    dragging = true
    workspaceDragging = true
    suppressNextWorkspaceHeaderClick = true
    menuOpenId = null
    wsShadows = [...(e.detail.items as WsGroup[])]
  }
  function onWsDndFinalize(e: CustomEvent<DndEvent>) {
    if (e.target !== e.currentTarget) return
    // 过滤 shadow item(svelte-dnd-action 的占位),只保留真实 workspace。
    // isDndShadowItem 是运行时注入的标记,不在 WsGroup 类型里,用 as any 读取。
    const finalGroups = (e.detail.items as WsGroup[]).filter(
      (g): g is WsGroup =>
        !!g && !(g as any).isDndShadowItem && Array.isArray(g.tabs),
    )
    // 保护:数量或 workspace id 集合不一致时回滚,避免脏数据落盘。
    const origIds = new Set(wsGroups.map((g) => g.id))
    if (
      finalGroups.length !== wsGroups.length ||
      finalGroups.some((g) => !origIds.has(g.id))
    ) {
      dragging = false
      workspaceDragging = false
      wsShadows = [...wsGroups]
      clearWorkspaceHeaderClickSuppression()
      return
    }
    wsShadows = [...finalGroups]
    // 把 wsGroups 新顺序映射回 $tabs:按新 workspace 顺序拼接所有 tab id。
    const nextOrder: SessionId[] = []
    for (const g of finalGroups) {
      for (const t of g.tabs) nextOrder.push(t.id)
    }
    reorderTabs(nextOrder)
    dragging = false
    workspaceDragging = false
    clearWorkspaceHeaderClickSuppression()
  }

  /// 任何模态弹层打开时为 true —— 全局 Cmd/Ctrl 快捷键 handler 据此放行,
  /// 让弹层内 input 的 Cmd+A/C/V/Z 等原生编辑键不被拦截。
  /// 新增弹层只要用 `*Open = true` 控制,这里自动覆盖,无需再改 handler。
  let anyModalOpen = $derived(
    paletteOpen ||
      renameOpen ||
      chooserOpen ||
      pairingOpen ||
      endpointsOpen ||
      pathsOpen ||
      memoryPanelOpen ||
      memorySyncOpen ||
      pluginPanelOpen ||
      memoryBrowseOpen ||
      settingsOpen ||
      deployOpen ||
      pickerState != null,
  )
  /// Session view mode. In the view mode the extension view owns the whole
  /// window and every conversation it can host moves into its runtime; in
  /// the TUI mode they all run in terminals. See runtime_switch.ts.
  let dshView = $derived(viewForRuntime($sessionViews, 'dsh'))
  let dshIssue = $derived.by(() => {
    void $currentLocale
    return dshView ? '' : dshUnavailable($extensions)
  })
  /// A terminal the user opened from the view (a conversation the view's
  /// runtime cannot host, or one still busy in its terminal).
  let terminalPeek = $state<SessionId | null>(null)
  /// Explicit user target for `ExtensionViewPort`; cold-restore fallback
  /// (`syncSharedSessions` -> `coldFallbackTab`) leaves this null so DSH
  /// restores its own `dsh.sessions.current` without `#kode-open-session=...`.
  let viewSessionRequest = $state<ViewSessionRequest | null>(null)
  let pendingSwitchSource: { request: ViewSessionRequest | null } | null = null
  function requestViewSession(tab: TabInfo | null | undefined) {
    if ($uiMode === 'view' && modeTarget !== 'tui') {
      viewSessionRequest = createViewSessionRequest(tab)
    }
  }
  function clearViewSessionRequest() {
    viewSessionRequest = null
  }
  function consumeAppliedViewSessionRef(applied: string) {
    viewSessionRequest = consumeViewSessionRequest(viewSessionRequest, applied, $activeTab, $tabs)
    if (viewSessionRequest === null && terminalPeek !== null && $activeTab?.sharedRuntime) {
      terminalPeek = null
    }
  }
  let dshSessionRef = $derived(resolveViewSessionRef(viewSessionRequest, $activeTab, $tabs))
  /// The view's own home: in view mode whenever no runtime-hosted
  /// conversation or peeked terminal is in front.
  let viewHome = $derived(
    $uiMode === 'view' && !!dshView && !chooserOpen && !deviceView && !panelView &&
      !$activeTab?.sharedRuntime && !(terminalPeek != null && terminalPeek === $activeId),
  )
  /// The port gets the whole window before its first native layout. Chrome
  /// stays unmounted on a direct DSH launch, including during installation.
  let extPhase = $state<'starting' | 'ready' | 'error'>('starting')
  /// A dsh port is in front, so its phase says something about the view.
  let viewPortShown = $derived(viewHome || (!!$activeTab?.sharedRuntime && !chooserOpen && !deviceView && !panelView))
  /// An extension view owns the whole window: Kode's sidebar, titlebar,
  /// inspector and status bar give way to the view's own chrome.
  let extImmersive = $derived($uiMode === 'view' && !!dshView && viewPortShown)
  // TUI mode never shows the view; a late show must not leave it over Kode.
  $effect(() => {
    if (!bootLoading && $uiMode === 'tui') void extensionIpc.hideViews().catch(() => {})
  })
  /// A mode switch in flight. Kode stays covered and inert until the other
  /// side is ready (conversations moved, the view's page loaded), so nothing
  /// gets clicked half-way through.
  let modeTarget = $state<UiMode | null>(null)
  let modeMoving = $state(false)
  let modeTimer: ReturnType<typeof setTimeout> | null = null
  function scheduleCoverTimeout(mode: UiMode) {
    if (modeTimer) clearTimeout(modeTimer)
    modeTimer = setTimeout(() => {
      if (modeTarget !== mode) return
      // Keep the full-window cover while a runtime install/move is still running.
      if (modeMoving || $switchProgress) {
        scheduleCoverTimeout(mode)
        return
      }
      diag('warn', 'switch', 'mode switch cover timed out', { mode, phase: extPhase, viewPortShown })
      modeTarget = null
      modeTimer = null
    }, COVER_TIMEOUT_MS)
  }
  function coverModeSwitch(mode: UiMode) {
    // The bound phase outlives the port; a fresh entry waits for a fresh show.
    if (mode === 'view') extPhase = 'starting'
    modeTarget = mode
    // Never strand the user behind the cover.
    diag('info', 'switch', 'covering until the other side is ready', { mode })
    scheduleCoverTimeout(mode)
  }
  $effect(() => {
    if (!modeTarget || modeMoving || $switchProgress) return
    // In the view mode a port shows the view; without one there is nothing to wait for.
    if (modeTarget === 'view' && dshView && viewPortShown && extPhase === 'starting') return
    if (extPhase === 'ready') launchingView = false
    modeTarget = null
    if (modeTimer) clearTimeout(modeTimer)
    modeTimer = null
  })
  function clearModeCover() {
    modeTarget = null
    if (modeTimer) clearTimeout(modeTimer)
    modeTimer = null
  }
  /** Safety timeout for the cover, kept longer than `VIEW_STARTUP_QUIET_MS`
   *  so the failure dialog takes over cleanly before the cover drops. */
  const COVER_TIMEOUT_MS = 180_000
  /**
   * A view page that is still not up, and whose startup has reported nothing
   * for this long, has failed rather than being slow.
   */
  const VIEW_STARTUP_QUIET_MS = 150_000
  /// A switch that gave up, shown until the user decides what to do.
  let switchFailure = $state<{ reason: 'timeout' | 'error'; message: string } | null>(null)
  /// The view page's own error text, bound from its port.
  let extError = $state('')
  /// Bumped to ask the view page to show again.
  let viewRetry = $state(0)
  let exportingDiagnostics = $state(false)
  let diagnosticsResult = $state<{ path: string; bytes: number } | null>(null)
  let diagnosticsError = $state('')
  function currentSwitchDiagContext() {
    return {
      uiMode: $uiMode,
      view: { title: dshView?.view.title ?? null, phase: extPhase, error: extError || null, shown: viewPortShown },
      switchFailure: switchFailure ?? null,
      migrationFailures: $migrationFailures,
      tabs: { total: $tabs.length, runtimeHosted: $tabs.filter((tab) => tab.sharedRuntime).length, cold: $tabs.filter((tab) => tab.cold).length },
    }
  }
  registerDiagnosticsContextProvider(currentSwitchDiagContext)
  const coverProgress = $derived(
    $viewStartup ?? $switchProgress ?? (modeTarget === 'tui'
      ? { to: 'tui', title: '', steps: ['resume'], current: 'resume', count: null, extension: null, viewTitle: '' } satisfies SwitchProgress
      : viewProgress(bootLoading ? 'discover' : modeMoving ? 'sync' : 'ready', dshView)),
  )
  let recoverLaunch: ((choice: 'retry' | 'tui') => void) | null = null
  async function startInitialView() {
    // Keep the startup gate closed on failure. Only an explicit TUI choice
    // may change the saved preference and start restoring terminal sessions.
    for (;;) {
      try {
        return await prepareViewRestore()
      } catch (error) {
        diagError('dsh', 'direct startup failed', error)
        switchFailure = { reason: 'error', message: describeError(error) }
        const choice = await new Promise<'retry' | 'tui'>((resolve) => { recoverLaunch = resolve })
        recoverLaunch = null
        if (choice === 'tui') {
          launchingView = false
          return null
        }
      }
    }
  }
  // When the page's startup last reported progress. A startup that goes quiet
  // and never ends has failed; one that keeps reporting is only slow.
  let lastViewProgressAt = Date.now()
  $effect(() => {
    const extension = dshView?.extension
    if (extension && $extensionProgress[extension]) lastViewProgressAt = Date.now()
  })
  // The page's phase, for the log. A page that failed to start is said aloud.
  $effect(() => {
    const phase = extPhase
    diag('info', 'dsh', 'view page phase', { phase, mode: $uiMode, error: extError || undefined })
    if (phase === 'error' && $uiMode === 'view' && untrack(() => switchFailure?.reason) !== 'error') {
      untrack(() => clearModeCover())
      switchFailure = { reason: 'error', message: extError }
    }
  })
  $effect(() => {
    // A new try starts a new wait.
    void viewRetry
    // A port behind a modal or a move is not trying; the wait starts once it is in front.
    if ($uiMode !== 'view' || !viewPortShown || extPhase !== 'starting' || overlayBlocked || modeMoving || $switchProgress) return
    const waitedSince = Date.now()
    const timer = setInterval(() => {
      if (Date.now() - Math.max(waitedSince, lastViewProgressAt) < VIEW_STARTUP_QUIET_MS) return
      if (untrack(() => $uiMode !== 'view' || extPhase !== 'starting' || switchFailure !== null)) return
      untrack(() => {
        diag('warn', 'dsh', 'the view page is not coming up', { quietMs: VIEW_STARTUP_QUIET_MS, error: extError || undefined })
        clearModeCover()
        switchFailure = { reason: 'timeout', message: extError }
      })
    }, 5_000)
    return () => clearInterval(timer)
  })
  function retryViewSwitch() {
    const previous = switchFailure
    switchFailure = null
    diagnosticsResult = null
    extError = ''
    diag('info', 'switch', 'trying the switch again', { after: previous?.reason, error: previous?.message || undefined })
    if (recoverLaunch) {
      recoverLaunch('retry')
    } else if ($uiMode === 'view' && dshView) {
      // The page gets another go; the cover says that something is happening.
      coverModeSwitch('view')
      viewRetry += 1
    } else {
      switchMode('view')
    }
  }
  async function backToTuiAfterFailure() {
    const failure = switchFailure
    pendingSwitchSource = null
    clearViewSessionRequest()
    if (recoverLaunch) {
      switchFailure = null
      const resolve = recoverLaunch
      recoverLaunch = null
      try {
        await saveUiMode('tui')
        resolve('tui')
      } catch (error) {
        recoverLaunch = resolve
        switchFailure = { reason: 'error', message: describeError(error) }
      }
      return
    }
    launchingView = false
    switchFailure = null
    clearModeCover()
    diag('info', 'switch', 'going back to the terminal after a failed switch', { after: failure?.reason })
    if ($uiMode !== 'tui' || $tabs.some((tab) => tab.sharedRuntime)) {
      switchMode('tui')
    }
  }
  async function exportDiagnosticsNow() {
    exportingDiagnostics = true
    diagnosticsError = ''
    diagnosticsResult = null
    try {
      const exported = await exportDiagnostics(diagnosticsContext(currentSwitchDiagContext()))
      diagnosticsResult = exported
      if (exported) diag('info', 'diagnostics', 'report exported', { bytes: exported.bytes })
    } catch (e) {
      diagnosticsError = describeError(e)
      diagError('diagnostics', 'exporting the report failed', e)
    } finally {
      exportingDiagnostics = false
    }
  }
  async function switchMode(mode: UiMode, fromSession = '') {
    if ($viewStartup || $switchProgress || modeTarget || modeMoving || bootLoading) return
    launchingView = false
    terminalPeek = null
    if (mode === 'view') {
      if (!pendingSwitchSource) {
        pendingSwitchSource = {
          request: $uiMode === 'tui' ? createViewSessionRequest($activeTab) : viewSessionRequest,
        }
      }
      chooserOpen = false
      deviceView = null
      panelView = null
    } else {
      pendingSwitchSource = null
      clearViewSessionRequest()
    }
    coverModeSwitch(mode)
    modeMoving = true
    if (mode === 'tui' && fromSession) {
      // The user can switch before the next poll has seen a new DSH tab.
      // Select it before migration so the replacement PTY keeps focus.
      const current = () => $tabs.find((tab) => tab.sharedRuntime && tab.dshSessionId === fromSession)
      if (!current()) await syncSharedSessions().catch((error) => diagError('switch', 'refreshing the active DSH conversation failed', error))
      const tab = current()
      if (tab) selectTabByUser(tab.id)
    }
    await setUiMode(mode)
      .then(() => {
        if (mode === 'view') {
          const sourceReq = pendingSwitchSource?.request ?? null
          pendingSwitchSource = null
          viewSessionRequest = resolveSwitchedViewSessionRequest(sourceReq, $activeTab, $tabs)
        } else if (mode === 'tui') {
          clearViewSessionRequest()
          return refreshBots()
        }
      })
      .catch((e) => {
        clearModeCover()
        const message = e instanceof Error ? e.message : String(e)
        diagError('switch', 'the switch failed', e, { to: mode })
        // The toast is gone in a few seconds; the dialog stays until the user decides.
        if (mode === 'view') switchFailure = { reason: 'error', message }
        pushToast({ severity: 'error', title: tr('extensions.switch.failed'), detail: message, durationMs: 8000 })
      })
      .finally(() => (modeMoving = false))
  }
  function migrationFailed(tab: TabInfo, message: string) {
    diag('warn', 'switch', 'a conversation could not be moved', { title: tab.title, backend: tab.backendKey, error: message })
    pushToast({ severity: 'error', title: tr('extensions.switch.moveFailed', { title: tab.title || tab.backendKey }), detail: message, durationMs: 8000 })
  }
  function onExtensionViewAction(event: ExtensionViewAction) {
    if (handleDshUpdateAction(event, postToHost, (detail) => {
      pushToast({ severity: 'error', title: tr('update.failed'), detail, durationMs: 8000 })
    })) return
    const panel = $panels.find((p) => p.extension === event.extension && p.view.id === event.view)
    if (panel) return onPanelAction(panel, event)
    if (!$sessionViews.some((v) => v.extension === event.extension && v.view.id === event.view)) return
    if (event.action === 'panels') {
      return postPanels()
    }
    if (event.action === 'panel-show' || event.action === 'panel-hide') return onEmbeddedPanel(event)
    if (event.action === 'open-account') {
      const tab = event.params?.tab === 'relay' ? 'relay' : 'account'
      openSettings(tab)
      return
    }
    if (event.action === 'bots-changed') {
      void refreshBots()
      void loadAvatarLibrary(true)
      return
    }
    // The view's way back to Kode's terminals switches the whole mode.
    if (event.action === 'leave') {
      diag('info', 'dsh', 'view requested switch back to terminal', { action: event.action })
      return switchMode('tui')
    }
    if (event.action === 'switch-view' && event.params.to === 'tui') {
      // Keep the conversation on screen in front once it is a terminal.
      const ref = String(event.params.session ?? '')
      diag('info', 'dsh', 'view requested switch back to terminal', { action: event.action, session: ref || null })
      return switchMode('tui', ref)
    }
    // The view's sidebar picked a conversation still running in a Kode
    // terminal: busy until its turn ends, or one the view cannot host.
    if (event.action === 'open-session') {
      const uuid = String(event.params.session ?? '')
      const tab = $tabs.find((t) => !t.sharedRuntime && ((uuid && t.sessionId === uuid) || t.id === event.params.tab))
      if (!tab) {
        pushToast({ severity: 'warning', title: tr('extensions.switch.failed'), detail: tr('extensions.switch.notSwitchable'), durationMs: 6000 })
        return
      }
      terminalPeek = tab.id
      selectTabByUser(tab.id)
      if (dshView && movableToView(tab, dshView) && tab.status !== 'idle') {
        pushToast({ severity: 'info', title: tr('extensions.switch.pendingView', { name: dshView.view.title }), durationMs: 5000 })
      }
    }
  }
  /// In the view mode the view owns the window, so it lists Kode's panels in
  /// its own sidebar and lends its main area; Kode places the panel's webview
  /// over that area. The panel page is the same one the activity rail opens.
  let embeddedPanel = $state<{ target: PanelTarget; host: { extension: string; view: string }; rect: ExtensionRect } | null>(null)
  let restackedPanels = new Set<string>()
  function postToHost(message: Record<string, unknown>) {
    if (dshView) void extensionIpc.postToView(dshView.extension, dshView.view.id, message).catch(() => {})
  }
  $effect(() => {
    postToHost(dshUpdateMessage($updates))
  })
  function postPanels() {
    const host = dshView
    if (!host) return
    const list = $panels.map((p) => ({ extension: p.extension, id: p.view.id, title: p.view.title, icon: p.view.icon, badge: $panelBadges[panelKey(p)] ?? 0 }))
    void extensionIpc.postToView(host.extension, host.view.id, { type: 'kode-panels', panels: list }).catch(() => {})
  }
  $effect(() => {
    void $panels
    void $panelBadges
    untrack(postPanels)
  })
  function onEmbeddedPanel(event: ExtensionViewAction) {
    const params = event.params ?? {}
    const target = $panels.find((p) => p.extension === params.extension && p.view.id === params.panel)
    if (!target) return
    if (event.action === 'panel-hide') {
      if (embeddedPanel && panelKey(embeddedPanel.target) === panelKey(target)) embeddedPanel = null
      void extensionIpc.hideViews(target.extension, target.view.id).catch(() => {})
      return
    }
    const box = params.rect as Partial<ExtensionRect> | undefined
    if (![box?.x, box?.y, box?.width, box?.height].every((n) => Number.isFinite(n))) return
    embeddedPanel = { target, host: { extension: event.extension, view: event.view }, rect: box as ExtensionRect }
  }
  // Show while the view is in front and nothing covers it; otherwise hide.
  $effect(() => {
    const current = embeddedPanel
    if (!current) return
    if (!extImmersive || overlayBlocked) {
      void extensionIpc.hideViews(current.target.extension, current.target.view.id).catch(() => {})
      return
    }
    const key = panelKey(current.target)
    const restack = !restackedPanels.has(key)
    restackedPanels.add(key)
    void extensionIpc.showViewIn(current.target.extension, current.target.view.id, current.host, current.rect, restack).then(() => postTheme([current.target])).catch((e) =>
      pushToast({ severity: 'error', title: current.target.view.title, detail: e instanceof Error ? e.message : String(e), durationMs: 6000 }),
    )
  })
  // The host view was rebuilt (restart, new page): panels must stack above it again.
  $effect(() => {
    if (!extImmersive) restackedPanels = new Set()
  })
  /// Panels follow Kode's appearance, not the system's: tell every open
  /// panel page whenever it changes or a page (re)appears.
  function postTheme(targets: PanelTarget[]) {
    const dark = theme === 'dark' || (theme === 'system' && systemPrefersDark)
    for (const target of targets) void extensionIpc.postToView(target.extension, target.view.id, { type: 'theme', theme: dark ? 'dark' : 'light' }).catch(() => {})
  }
  $effect(() => {
    void theme
    void systemPrefersDark
    void panelPhase
    untrack(() => postTheme($panels))
  })
  /// Requests from a panel page (`kodeHost.request`). Panels only ever ask
  /// Kode to show something; they never drive sessions from here.
  function onPanelAction(panel: PanelTarget, event: ExtensionViewAction) {
    const params = event.params ?? {}
    if (event.action === 'close') {
      if (panelView && panelKey(panelView) === panelKey(panel)) panelView = null
      if (embeddedPanel && panelKey(embeddedPanel.target) === panelKey(panel)) {
        embeddedPanel = null
        void extensionIpc.hideViews(panel.extension, panel.view.id).catch(() => {})
        postToHost({ type: 'kode-panel-closed', extension: panel.extension, id: panel.view.id })
      }
    } else if (event.action === 'badge') {
      const count = Math.max(0, Math.min(9999, Math.trunc(Number(params.count) || 0)))
      panelBadges.update((all) => ({ ...all, [panelKey(panel)]: count }))
    } else if (event.action === 'notify') {
      const severity = ['info', 'success', 'warning', 'error'].includes(String(params.severity)) ? String(params.severity) : 'info'
      pushToast({
        severity: severity as 'info' | 'success' | 'warning' | 'error',
        title: `${panel.view.title} · ${String(params.title ?? '').slice(0, 120)}`,
        detail: String(params.body ?? '').slice(0, 500) || undefined,
        durationMs: 6000,
      })
    } else if (event.action === 'open-session') {
      const uuid = String(params.session_uuid ?? '')
      const tab = uuid ? $tabs.find((t) => t.sessionId === uuid || t.dshSessionId === uuid) : undefined
      if (tab) activateTab(tab.id)
      else pushToast({ severity: 'warning', title: tr('extensions.panel.sessionMissing'), durationMs: 5000 })
    }
  }
  /// Kode toasts are DOM and would sit under the native view; the view's
  /// embed bridge draws them on top instead.
  const embedToastForwarder = createEmbedToastForwarder({
    postToView: (extension, viewId, message) => extensionIpc.postToView(extension, viewId, message),
  })
  $effect(() => {
    const list = $toasts
    const target = dshView
    const active = extImmersive
    const library = $avatarLibrary
    const dark = theme === 'dark' || (theme === 'system' && systemPrefersDark)
    untrack(() => {
      embedToastForwarder.sync(list, target, active, dark ? 'dark' : 'light', library)
    })
  })

  /** SpecOps console session. The token remains in-memory and is injected via URL fragment. */
  let specopsSession: SpecOpsSession | null = $state(null)
  let specopsOpening = $state(false)
  let specopsError: string | null = $state(null)
  let specopsInitConfirm: { path: string; resolve: (accepted: boolean) => void } | null = $state(null)

  function confirmSpecOpsGitInitialization(path: string): Promise<boolean> {
    return new Promise((resolve) => {
      specopsInitConfirm = { path, resolve }
    })
  }

  function resolveSpecOpsGitInitialization(accepted: boolean) {
    const pending = specopsInitConfirm
    specopsInitConfirm = null
    pending?.resolve(accepted)
  }
  /** memory hover 卡片显示态;徽章 hover 300ms 后显示。 */
  /** Browse 面板上次的 filter(从 PersistedState 加载,改动时同步回去) */
  let memoryBrowseFilter: BrowseFilterState | null = $state(null)
  /** 当前 scope(初值跟当前 active tab 的 cwd 推断;Browse 用作默认) */
  let memoryScope = $state('')
  /** ~/.kode-memory 当前 pending 数(状态栏右侧 badge);后端 watcher 推送。 */
  let memoryPendingCount = $state(0)
  /** 远端 endpoint_id -> pending 数;bridge 通过 memory.pending WS 事件推送。 */
  let remoteMemoryPendingCounts: Record<string, number> = $state({})
  let totalMemoryPendingCount = $derived(
    memoryPendingCount + Object.values(remoteMemoryPendingCounts).reduce((a, b) => a + b, 0),
  )
  /** $HOME — 启动时一次性拿,用于状态栏 cwd 路径的 ~ 缩写。失败 = 空串(不缩写) */
  let homeDir = $state('')
  /** banner 组件引用,命令面板需要触发 forceShow */
  let memoryMcpBannerRef: { show: () => void } | undefined = $state()
  /** kode-memory prompt 注入开关(state.json 持久化)。命令面板项展示 + 预览用。
   *  启动时拉一次,toggle 时跟着 ipc 调用更新。改了**只对下次新建 tab 生效**,
   *  现存 tab 的子进程已固化的 args 不会被重写 —— UI 文案需要明确这点。 */
  let memoryPromptEnabled = $state(true)
  /** 注入文本字节数,命令面板 label 显示用("(X B)") */
  let memoryPromptBytes = $state(0)
  /** 当前展开的预览(null = 关闭) */
  let memoryPromptPreviewText: string | null = $state(null)
  /// Extension views are native webviews above the DOM: hide them while any
  /// modal, dialog or dropdown could sit over the session area.
  let overlayBlocked = $derived(
    anyModalOpen || botManagerOpen ||
      bootLoading ||
      closeConfirm != null ||
      switchFailure != null ||
      $sessionExitRecovery != null ||
      specopsInitConfirm != null ||
      screenshotDraft != null ||
      monitorNewOpen ||
      memoryPromptPreviewText !== null ||
      accountMenuOpen ||
      $floatingOverlays > 0,
  )

  /** 全局 UI 主题。null/初始 = 'system' 走系统偏好。state.json 持久化。 */
  let theme: ThemeMode = $state('system')
  /** 全局 UI 语言。system 走 navigator.language。 */
  let locale: LocaleMode = $state('system')
  /** 系统当前是否 dark — 仅 theme=system 时才用,监听 prefers-color-scheme 变化。 */
  let systemPrefersDark = $state(true)
  /** 侧栏显示模式 — Cmd+B 三态循环 full → compact → hidden → full
   *  - full:232px 会话账本(title / live state / model / token usage)
   *  - compact:52px 窄条,只显示模型缩写 + status dot + unread/attention 标记
   *    完整 title / model 通过 .tab 的 title 属性(native tooltip)悬停揭示
   *  - hidden:完全隐藏(0 列),主区占满
   *  Cmd+B 仍然在 hidden 下工作(svelte:window onkeydown 不依赖 sidebar 渲染),
   *  Cmd+P 命令面板里也有对应项,所以隐藏后可恢复。
   */
  type SidebarMode = 'full' | 'compact' | 'hidden'
  let sidebarMode: SidebarMode = $state('full')
  function cycleSidebar() {
    sidebarMode =
      sidebarMode === 'full' ? 'compact' :
      sidebarMode === 'compact' ? 'hidden' : 'full'
  }
  /// 反向(命令面板 ← 用)。
  function cycleSidebarPrev() {
    sidebarMode =
      sidebarMode === 'full' ? 'hidden' :
      sidebarMode === 'hidden' ? 'compact' : 'full'
  }

  async function openSpecOps(force = false) {
    if (specopsSession && !force) {
      // 已有 session,直接打开独立窗口
      try {
        await ipc.openSpecOpsWindow(specopsSession, theme, locale)
      } catch (error) {
        console.error('Failed to open specops window:', error)
        specopsError = 'Could not open SpecOps window'
      }
      return
    }
    if (specopsOpening) return
    // force=true 且已有 session:先关闭当前 sidecar,再重新走 picker
    if (specopsSession && force) {
      await closeSpecOps()
    }
    specopsOpening = true
    specopsError = null
    try {
      const picked = await open({ directory: true, multiple: false, title: 'Open a Git workspace in SpecOps' })
      if (typeof picked !== 'string') return
      try {
        specopsSession = await ipc.specopsOpen(picked)
      } catch (error) {
        const message = String(error)
        const notGit = message.includes('not_git_workspace') || message.includes('not a Git workspace')
        if (!notGit) throw error
        const accepted = await confirmSpecOpsGitInitialization(picked)
        if (!accepted) return
        await ipc.specopsInitGitWorkspace(picked)
        specopsSession = await ipc.specopsOpen(picked)
      }
      // 打开独立窗口
      try {
        await ipc.openSpecOpsWindow(specopsSession, theme, locale)
      } catch (error) {
        console.error('Failed to open specops window:', error)
        specopsError = 'Could not open SpecOps window'
      }
    } catch (error) {
      specopsError = String(error)
    } finally {
      specopsOpening = false
    }
  }

  async function closeSpecOps() {
    const session = specopsSession
    specopsSession = null
    if (session) {
      try { await ipc.specopsClose(session.workspace) } catch (error) { console.error('specopsClose failed:', error) }
    }
  }

  function onSpecOpsMessage(event: MessageEvent) {
    // 独立窗口模式下,不再需要处理 specops 消息
    // 保留空实现以防未来需要
    void event
  }
  // 监听系统主题变化(只在 theme=system 时影响 UI;其它模式下我们仍跟踪以防切回 system)。
  let mql: MediaQueryList | null = null
  function onSystemThemeChange(e: MediaQueryListEvent | MediaQueryList) {
    systemPrefersDark = e.matches
  }

  // Optional integrations can initialize alongside either selected runtime.
  // Slow remote services should never delay the mode picker.
  async function loadOptionalServices() {
    unlistenBotNotification = await listen<number>('bot-notification-click', ({ payload: id }) => {
      handleBotNotificationTabClick(id)
    }).catch((e) => { console.warn('notification listener unavailable:', e); return undefined })
    await syncScreenshotShortcutRegistration()
    screenshotSettingsUnlisten = onScreenshotSettingsChanged((detail) => {
      screenshotSettings = detail
      void syncScreenshotShortcutRegistration()
    })

    // $HOME 拿一次就够 — 用于状态栏 cwd 路径 ~ 缩写
    try {
      homeDir = (await ipc.getHomeDir()) || ''
    } catch {
      homeDir = ''
    }

    void loadAvatarLibrary()
    void refreshBots()
    // 订阅 backend 开关/增删变更 — SettingsPanel 写盘后 Rust 端 emit `backends-changed`,
    // 这里重新拉一次让 BackendChooser 立刻看到最新列表(无需重启 GUI)。
    // list_backends 已读 config.toml 实时值,ctx.config 仅决定 key 集合(冷快照)。
    backendsUnlisten = await backendAdminIpc.onChanged(async () => {
      try {
        backends = await ipc.listBackends()
      } catch (e) {
        console.warn('refresh backends on changed:', e)
      }
    }).catch((e) => { console.warn('backend listener unavailable:', e); return null })
    // Phase 11.6:启动时拉 endpoints 列表(用于状态栏连接指示)
    try {
      endpoints = await endpointIpc.list()
    } catch {
      // 没有 endpoint 也不影响启动
    }
    void refreshWorkerDirectory().then(() => {
      if (workMode === 'monitor' && monitorWorkerId) {
        void refreshMonitorSessions(monitorWorkerId)
      }
    })
    // M4 memory:订阅 pending 数变化(后端 1.5s 轮询 + review/propose 后即时 emit)
    try {
      memoryUnlisten = await memoryIpc.onPendingCount((n) => {
        memoryPendingCount = n
      })
      remoteMemoryUnlisten = await memoryIpc.onRemotePendingCount((m) => {
        remoteMemoryPendingCounts = { ...remoteMemoryPendingCounts, [m.endpoint_id]: m.count }
      })
      // 启动时先拉一次,因为后端 watcher 只在 pending 数**变化**时 emit。
      try {
        const st = await memoryIpc.stats()
        memoryPendingCount = st.pending
      } catch {
        // memory 子系统可能未启用 — 静默
      }
    } catch (e) {
      console.warn('memory subscribe failed:', e)
    }
    // M4.2 kode-memory prompt 注入开关 — 启动时拉一次给命令面板项展示
    try {
      const ps = await memoryMcpIpc.promptStatus()
      memoryPromptEnabled = ps.enabled
      memoryPromptBytes = ps.preview_bytes
    } catch (e) {
      // memory_mcp 子模块可能未注册 — 静默,命令面板项仍可见但点击会报错
      console.warn('memoryPromptStatus failed:', e)
    }
    // M4.3 Browse filter 持久化恢复
    try {
      const bs = await memoryIpc.browseStateGet()
      if (bs) memoryBrowseFilter = bs
    } catch {
      // 无持久化或失败 — 静默,Browse 自带空默认
    }
  }

  onMount(startUpdateChecks)

  onMount(async () => {
    try {
      // Absolute unread counts ride the same `extension-ui` feed as the toasts.
      botNotificationsUnlisten = onBotNotifications((message) => {
        botRoster = { ...botRoster, bots: applyBotNotificationUi(botRoster.bots ?? [], message) }
      })
      // File drop must not depend on optional startup services or tab restoration.
      await installNativeFileDropListeners()
      // theme 优先 — 在拉 backends 前加载,避免页面闪 dark→light
      try {
        const l = await ipc.getLocale()
        if (l === 'en' || l === 'zh-CN' || l === 'system') {
          locale = l
          setLocaleModeFromString(l)
        } else {
          setLocaleMode('system')
        }
      } catch (e) {
        console.warn('getLocale failed:', e)
        setLocaleMode('system')
      }
      try {
        const t = await ipc.getTheme()
        if (t === 'light' || t === 'dark' || t === 'system') {
          theme = t
        }
      } catch (e) {
        console.warn('getTheme failed:', e)
      }
      mql = window.matchMedia('(prefers-color-scheme: dark)')
      systemPrefersDark = mql.matches
      mql.addEventListener('change', onSystemThemeChange)
      // No mode-specific UI, polling, PTY or DSH process before the shared
      // event handlers, CLI inventory and bundled extension registry are ready.
      let needsSetup = false
      setDesktopNotificationVisibilityCheck((targetSessionId) => {
        if (activityOpen || chooserOpen || deviceView || panelView) return false
        const tab = $activeTab
        if (!tab) return false
        return [tab.id, tab.sessionId, tab.dshSessionId, tab.guiRuntimeSessionId]
          .some((key) => key != null && String(key) === String(targetSessionId))
      })
      await prepareWorkspace({
        preferences: async () => { needsSetup = (await loadUiMode()) === null },
        events: startEventSubscriptions,
        backends: async () => { backends = await ipc.listBackends() },
        extensions: () => startExtensionWatch(onExtensionViewAction),
      }, advanceBoot, waitForInitializationRetry)
      if (needsSetup) await runSetup()
      // Probe only a first-time terminal choice. Custom engines may not be in the catalog.
      if (needsSetup && $uiMode === 'tui') {
        const catalog = await backendAdminIpc.catalog().catch(() => null)
        if (!backends.length || (catalog?.length && backends.every(b =>
          catalog.some(entry => entry.key === b.key && !entry.command_path)))) {
          openSettings('backends')
        }
      }
      launchingView = $uiMode === 'view'
      advanceBoot(workspaceSteps.length)
      const viewRestore = launchingView ? startInitialView() : null
      void loadOptionalServices().catch((error) => diagError('startup', 'optional integration unavailable', error))
      const savedTabs = ipc.getPersistedTabs().catch((error) => {
        diagError('startup', 'could not read saved tabs', error)
        return null
      })
      const viewBackends = viewRestore ? await viewRestore : null
      startSharedSessionPolling()
      // A new conversation opened after the page becomes interactive must
      // never be closed by cleanup against the older startup snapshot.
      const originalShared = new Map<SessionId, string>()
      for (const tab of $tabs) {
        if (tab.sharedRuntime && tab.dshSessionId) originalShared.set(tab.id, tab.dshSessionId)
      }
      if (viewBackends) coverModeSwitch('view')
      if (!viewBackends) await savedTabs
      // Restoring saved conversations is background work: transcript probes,
      // runtime imports and open-list alignment must not hold the view page
      // (and its composer) behind the cold workbench service.
      void (async () => {
        const persisted = await savedTabs
        // Saved conversations can involve dozens of transcript probes and
        // runtime imports. Let the view page (and its composer) come up first.
        if (viewBackends) {
          for (let waited = 0; waited < 30_000 && $uiMode === 'view' && extPhase === 'starting'; waited += 100) {
            await new Promise(resolve => setTimeout(resolve, 100))
          }
        }
        if (persisted && persisted.length > 0) {
          const localRestoredIds: SessionId[] = []
          await restoreTabs(persisted, (tab) => {
            if (!tab.endpointId || tab.endpointId.kind === 'local') localRestoredIds.push(tab.id)
          }, undefined, viewBackends && $uiMode === 'view' ? { backends: viewBackends, open: openInView } : undefined)
          await waitForRestoredTabsReady(localRestoredIds)
        }
        // One open list for both modes: runtime sessions the saved list does not
        // have (closed while the other mode was in front) are closed too.
        // An empty list may only be an unreadable state file; never close
        // everything because of it.
        if (persisted?.length && viewBackends && $uiMode === 'view') await alignSharedTabs(persisted, originalShared)
      })().catch((e) => console.warn('background session restore failed:', e)).finally(() => {
        setSharedPersistEnabled(true)
        startModeWatch(migrationFailed)
      })
      // A native notification click can arrive before this webview exists, so the
      // listener goes first and the queue is drained right after it (and on every
      // event). Routing always resolves the bot's current main session by bot id.
      // Not awaited: draining may spawn a session, which must not hold the boot.
      void startBotNotificationClicks({
        listen: (cb) => ipc.onBotNotificationClicked(cb),
        takeClicks: () => ipc.takeBotNotificationClicks(),
        open: async (click) => {
          await refreshBots()
          return await openBotNotification(click)
        },
        markRead: markBotNotificationsRead,
        onError: (error) => console.warn('[bots] notification click failed:', error),
      }).then((stop) => { botNotificationStop = stop })
        .catch((error) => console.warn('[bots] notification clicks unavailable:', error))
    } catch (e) {
      bootError = String(e)
      console.error(e)
    } finally {
      bootLoading = false
    }
  })

  /** memory pending 订阅 unlisten — onMount 设置,onDestroy 调用 */
  let memoryUnlisten: (() => void) | null = null
  let remoteMemoryUnlisten: (() => void) | null = null
  /** backend 开关/增删变更 unlisten — 同上 */
  let backendsUnlisten: (() => void) | null = null
  /** Native bot-notification clicks and the unread feed. */
  let botNotificationStop: (() => void) | null = null
  let botNotificationsUnlisten: (() => void) | null = null
  let fileDropUnlisten: (() => void) | null = null
  let fileDropWindowUnlisten: (() => void) | null = null
  /** 文件正在拖入窗口(用于终端区高亮提示) */
  let dragOver = $state(false)
  const remoteDropGuard = new RemoteDropGuard()
  let lastExternalDropKey = ''
  let lastExternalDropAt = 0
  let lastNativeDropSignature = ''
  let lastNativeDropAt = 0

  let unlistenBotNotification: (() => void) | undefined

  onDestroy(() => {
    unlistenBotNotification?.()
    stopEventSubscriptions()
    mql?.removeEventListener('change', onSystemThemeChange)
    memoryUnlisten?.()
    remoteMemoryUnlisten?.()
    backendsUnlisten?.()
    botNotificationStop?.()
    botNotificationsUnlisten?.()
    fileDropUnlisten?.()
    fileDropWindowUnlisten?.()
    screenshotSettingsUnlisten?.()
    if (registeredScreenshotShortcut) {
      void unregister(registeredScreenshotShortcut).catch(() => {})
      registeredScreenshotShortcut = null
    }
  })

  // theme 变化 → 写 <html data-theme="…">。
  // - theme=system → 不写 attribute(走 @media prefers-color-scheme)
  // - theme=light/dark → 显式 attribute,覆盖 media query
  // 注意:故意不直接写 `systemPrefersDark` 来决定 attribute,因为我们想让 CSS 的 media
  // query 全权处理 system 模式下的切换;Svelte $effect 只在 theme 改变时跑一次。
  $effect(() => {
    const root = document.documentElement
    if (theme === 'system') {
      root.removeAttribute('data-theme')
    } else {
      root.setAttribute('data-theme', theme)
    }
  })

  $effect(() => {
    if (!isElectronHost) return
    const dark = theme === 'dark' || (theme === 'system' && systemPrefersDark)
    void invoke('window.setDarkBackground', { dark }).catch((e) => console.warn('Window background update failed', e))
  })

  // Windows Electron uses the native Window Controls Overlay. Covers and Kode
  // chrome follow the app theme; the DSH view reports its own caption color.
  $effect(() => {
    if (!isWindows || !isElectronHost || extImmersive) return
    const dark = theme === 'dark' || (theme === 'system' && systemPrefersDark)
    const cover = bootLoading || !!modeTarget || setupPanel === 'mode' || !!$switchProgress
    const palette = cover
      ? { color: dark ? '#151517' : '#FFFFFF', symbolColor: dark ? '#F2F3F5' : '#17191F' }
      : { color: dark ? '#1B1B1C' : '#F9FAFB', symbolColor: dark ? '#F2F3F5' : '#17191F' }
    void invoke('window.setTitleBarOverlay', { ...palette, height: 32 }).catch(() => {})
  })

  /// 命令面板"Memory Prompt: 预览注入内容":刷一遍状态后展开 dialog。
  /// 状态可能在 GUI 跑期间被外部改(比如直接编辑 state.json),所以每次都重拉。
  async function openPromptPreview() {
    try {
      const ps = await memoryMcpIpc.promptStatus()
      memoryPromptEnabled = ps.enabled
      memoryPromptBytes = ps.preview_bytes
      memoryPromptPreviewText = ps.preview
    } catch (e) {
      memoryPromptPreviewText = `(failed to load preview: ${String(e)})`
    }
  }

  /// toggle 注入开关。改完只对**下次** spawn 的 tab 生效 — UI 文案已经说清这点,
  /// 不再额外弹 toast。
  async function togglePromptEnabled() {
    const next = !memoryPromptEnabled
    try {
      await memoryMcpIpc.promptSetEnabled(next)
      memoryPromptEnabled = next
    } catch (e) {
      console.error('promptSetEnabled failed:', e)
    }
  }

  /// 三态循环(命令面板 + PathsBanner 都用这个)。写盘失败也无妨,内存里照样切换。
  function cycleTheme() {
    setTheme(theme === 'system' ? 'light' : theme === 'light' ? 'dark' : 'system')
  }

  /// 反向(命令面板 ← 用)。
  function cycleThemePrev() {
    setTheme(theme === 'system' ? 'dark' : theme === 'dark' ? 'light' : 'system')
  }

  /// PathsBanner 三态按钮组用 — 显式 set 到指定值。
  function setTheme(next: ThemeMode) {
    theme = next
    ipc.setTheme(next).catch((e) => console.warn('setTheme failed:', e))
  }

  function setLocale(next: LocaleMode) {
    locale = next
    setLocaleMode(next)
    ipc.setLocale(next).catch((e) => console.warn('setLocale failed:', e))
  }


  function statusLabel(t: { exited?: number | null; status?: string; attention?: string | null; cold?: boolean }): {
    cls: 'starting' | 'idle' | 'busy' | 'attention' | 'exited'
    text: string
  } {
    // 已退出最优先
    if (t.exited != null || t.status === 'exited') {
      return {
        cls: 'exited',
        text: t.exited != null
          ? tr('tab.status.exitedCode', { code: t.exited })
          : tr('tab.status.exited'),
      }
    }
    if (t.cold) return { cls: 'idle', text: tr('tab.status.notStarted') }
    // 等待用户操作覆盖 idle/busy(语义上"需要你");business 颜色用 attention
    if (t.attention) {
      return {
        cls: 'attention',
        text: t.attention === 'plan' ? tr('tab.status.plan') : tr('tab.status.awaiting'),
      }
    }
    if (t.status === 'busy') return { cls: 'busy', text: tr('tab.status.running') }
    if (t.status === 'starting') return { cls: 'starting', text: tr('tab.status.starting') }
    return { cls: 'idle', text: tr('tab.status.idle') }
  }

  function avatarStatusForTabStatus(status: ReturnType<typeof statusLabel>['cls']): AvatarStatus {
    if (status === 'idle' || status === 'starting') return 'idle'
    if (status === 'attention') return 'awaiting'
    if (status === 'exited') return 'error'
    return 'running'
  }

  function hasAvatarFor(status: AvatarStatus): boolean {
    return ($avatarLibrary[status] ?? []).length > 0
  }

  // ============ 键盘 ============
  // Cmd+T = 弹后端选择、Cmd+W = 关 tab、Cmd+1..9 = 跳 tab、
  // Cmd+] / Cmd+[ = 下/上、Cmd+P = 命令面板、F2 = 重命名
  // Cmd+N = 新窗口
  // Cmd+Shift+D = 切换开发者细节显示

  // release 包禁用 devtools 快捷键(双保险 —— 主防线是 Cargo devtools feature
  // 不启用,WKWebView 不可 inspect;这里挡住 F12 / Cmd+Opt+I / Ctrl+Shift+I
  // 的浏览器默认行为,避免触发 Tauri 的 internal_toggle_devtools 命令)。
  // macOS 上 Option+I 会把 e.key 改写成 'ˆ' / 'Î' 等,必须用 e.code 判物理键。
  function onContextMenu(e: MouseEvent) {
    if (import.meta.env.DEV) return
    e.preventDefault()
  }

  function onMainPointerDown(e: PointerEvent) {
    if (!windowsPlatform || anyModalOpen || e.button !== 0) return
    if (!isConversationSurfaceTarget(e.target)) return
    focusConversationInput()
  }

  function redirectWindowsConversationKey(e: KeyboardEvent): boolean {
    if (!shouldRedirectConversationKey({
      windows: windowsPlatform,
      key: e.key,
      modal: anyModalOpen,
      editable: isTextEntryTarget(e.target),
    })) return false
    if (!focusConversationInput()) return false
    if (e.key === 'Tab') e.preventDefault()
    return true
  }

  function onKey(e: KeyboardEvent) {
    // macOS: Cmd+W hides the main window and keeps Kode running, like the red
    // button (see `CloseRequested` in lib.rs), even during startup or modals.
    if (/Mac/i.test(navigator.platform) && e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey &&
        (e.code === 'KeyW' || e.key === 'w' || e.key === 'W')) {
      e.preventDefault()
      void ipc.hideMainWindow().catch((error) => console.warn('hiding the main window failed:', error))
      return
    }
    if (setupPanel || switchFailure || retryInitialization) return
    if (bootLoading || modeTarget) {
      e.preventDefault()
      return
    }
    if (redirectWindowsConversationKey(e)) return
    if (!import.meta.env.DEV) {
      // F12
      if (e.key === 'F12') { e.preventDefault(); return }
      // Cmd+Opt+I (macOS) / Ctrl+Shift+I (Win/Linux) —— 用 e.code 判物理键
      // 避免 macOS Option 改写 e.key 导致漏判。
      if (e.code === 'KeyI' && ((e.metaKey && e.altKey) || (e.ctrlKey && e.shiftKey))) {
        e.preventDefault(); return
      }
      // Cmd+Opt+J / Ctrl+Shift+J (Console)、Cmd+Opt+U / Ctrl+U (View Source) 顺手挡掉
      if (e.code === 'KeyJ' && ((e.metaKey && e.altKey) || (e.ctrlKey && e.shiftKey))) {
        e.preventDefault(); return
      }
      if (e.code === 'KeyU' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault(); return
      }
    }
    if (e.key === 'Escape') {
      if (pickerState) { pickerState = null; e.preventDefault(); return }
      if (paletteOpen) { paletteOpen = false; e.preventDefault(); return }
      if (renameOpen) { renameOpen = false; e.preventDefault(); return }
      if (memoryPanelOpen) { memoryPanelOpen = false; e.preventDefault(); return }
      if (workersOpen) { workersOpen = false; e.preventDefault(); return }
      if (workspacePanelOpen) { workspacePanelOpen = false; e.preventDefault(); return }
      if (memoryPromptPreviewText !== null) { memoryPromptPreviewText = null; e.preventDefault(); return }
      // Layers opened from Settings sit above it and close first.
      if (deployOpen) return
      if (pluginPanelOpen) { pluginPanelOpen = false; e.preventDefault(); return }
      if (memorySyncOpen) { memorySyncOpen = false; e.preventDefault(); return }
      if (memoryBrowseOpen) { memoryBrowseOpen = false; e.preventDefault(); return }
      if (accountMenuOpen) { accountMenuOpen = false; e.preventDefault(); return }
      if (settingsOpen) { closeSettings(); e.preventDefault(); return }
      if (chooserOpen && $tabs.length > 0) {
        chooserOpen = false; e.preventDefault(); return
      }
    }
    if (e.key === 'F2' && !e.metaKey && !e.ctrlKey) {
      e.preventDefault()
      if ($activeTab) renameOpen = true
      return
    }
    if (!e.metaKey && !e.ctrlKey) return
    if (screenshotShortcutMatches(e, screenshotSettings.shortcut)) {
      e.preventDefault()
      void runConfiguredScreenshot()
      return
    }
    // 弹层（命令面板 / 重命名 / 选后端 / memory panel / deploy / endpoints / ...）打开时，
    // 只保留 Escape（上面已处理）；其余 Cmd/Ctrl 组合键一律不响应，
    // 让事件继续冒泡到弹层自己的 input，保证 Cmd+A / Cmd+C / Cmd+V / Cmd+Z 等在弹层内可用。
    if (anyModalOpen) return
    const k = e.key
    // 用 e.code 判断物理按键,避免 macOS Option 键改写 e.key(⌥S 会变成 'ß' 等)导致匹配失败
    if (e.code === 'KeyS' && !e.shiftKey) {
      e.preventDefault()
      // ⌥⌘S 强制切换 workspace(先关闭当前再重选);⌘S 维持聚焦/打开语义
      void openSpecOps(e.altKey)
    } else if (k === 't' || k === 'T') {
      e.preventDefault()
      sessionStartError = null
      chooserWorkspace = null
      chooserOpen = true
    } else if (!/Mac/i.test(navigator.platform) && (k === 'w' || k === 'W')) {
      const id = $activeId
      if (id != null) {
        e.preventDefault()
        closeTab(id)
      }
    } else if (k === ']') {
      e.preventDefault()
      const arr = $tabs
      const idx = arr.findIndex((t) => t.id === $activeId)
      if (idx >= 0 && arr.length > 1) selectTabByUser(arr[(idx + 1) % arr.length].id)
    } else if (k === '[') {
      e.preventDefault()
      const arr = $tabs
      const idx = arr.findIndex((t) => t.id === $activeId)
      if (idx >= 0 && arr.length > 1)
        selectTabByUser(arr[(idx - 1 + arr.length) % arr.length].id)
    } else if (/^[1-9]$/.test(k)) {
      e.preventDefault()
      const n = Number(k) - 1
      const t = $tabs[n]
      if (t) selectTabByUser(t.id)
    } else if (k === 'p' || k === 'P') {
      e.preventDefault()
      paletteOpen = true
    } else if (k === ',') {
      // ⌘,:打开 Settings 面板(backend 开关 / memory 配置聚合)
      e.preventDefault()
      settingsOpen = true
    } else if ((k === 'm' || k === 'M') && e.shiftKey) {
      // ⌘⇧M:打开 memory review queue 面板。Shift 必带,避免与子进程
      // ⌘M(macOS minimize)冲突 —— minimize 在 WKWebView 里走系统菜单,
      // 这里加 Shift 后我们独占,系统菜单不再触发。
      e.preventDefault()
      memoryPanelOpen = !memoryPanelOpen
    } else if ((k === 'b' || k === 'B') && e.shiftKey) {
      // ⌘⇧B:打开 memory browse 面板(已 approve 池)。
      e.preventDefault()
      memoryBrowseOpen = !memoryBrowseOpen
    } else if (k === 'b' || k === 'B') {
      // ⌘B / Ctrl+B:三态循环侧栏(full → compact → hidden → full)。
      // 跟 macOS 系应用语义对齐(VS Code、Mail、Notion);hidden 下仍可触发因为
      // <svelte:window onkeydown> 不依赖 sidebar DOM。
      e.preventDefault()
      cycleSidebar()
    } else if (k === ',') {
      e.preventDefault()
      pathsOpen = !pathsOpen
    }

    // ── 兜底:对所有未被上面明确处理的 Cmd/Ctrl 组合键，在终端激活且无弹层时
    //    统一调用 preventDefault()。
    //
    //    原因:WKWebView 会对收到的 Cmd/Ctrl 快捷键执行平台级默认行为:
    //      - Cmd+Z / Cmd+Y → undo/redo:WKWebView 的 undo-manager 会找到
    //        最近编辑过的 <input> 并重新聚焦它 → 焦点跳到输入框
    //      - Cmd+A → SelectAll:可能聚焦某个文本节点
    //      - Cmd+F → 触发 WebKit 内建 find-bar
    //      - 其他未定义快捷键 → 行为不可预测
    //
    //    不影响 xterm 的 copy/paste:xterm 通过 clipboard API 与 paste 事件
    //    处理复制粘贴,两者依赖 copy/paste 事件而非 keydown 的浏览器默认动作,
    //    所以 preventDefault() 不会破坏终端内的剪贴板操作。
    //
    //    $activeId != null → 只在有激活 tab 时阻断,欢迎页/BackendChooser 阶段
    //    仍允许浏览器默认(Cmd+Z 撤销 cwd 输入框内容等场景正常工作)。
    //    弹层打开时也不阻断(anyModalOpen) —— 否则 Cmd+V 粘贴、Cmd+A 全选
    //    在 DeployPanel/EndpointDialog 等弹层里失效。
    //
    //    可编辑元素(<input>/<textarea>/contenteditable)里也不阻断 —— 否则
    //    非弹层的输入框(如 shell 终端的字体输入框)里 Cmd+C / Cmd+V / Cmd+A
    //    等编辑快捷键的浏览器默认行为会被杀掉,无法复制粘贴。
    //    与 anyModalOpen 同理:让浏览器原生处理这些编辑动作。
    const target = e.target as HTMLElement | null
    const isEditable = !!target && (
      target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable
    )
    if ($activeId != null && !anyModalOpen && !isEditable) {
      e.preventDefault()
    }
  }

  // ============ Command Palette ============
  let commands: Command[] = $derived.by(() => {
    void $currentLocale
    return [
    // ── Tab ──
    {
      id: 'close-tab',
      label: t('command.tab.close'),
      detail: '⌘W',
      group: 'tab',
      run: () => {
        if ($activeId != null) closeTab($activeId)
      },
    },
    {
      id: 'rename-tab',
      label: t('command.tab.rename'),
      detail: 'F2',
      group: 'tab',
      run: () => {
        if ($activeTab) renameOpen = true
      },
    },
    // ── View ──
    {
      id: 'paths-config',
      label: pathsOpen ? t('command.view.hidePaths') : t('command.view.showPaths'),
      group: 'view',
      run: () => { pathsOpen = !pathsOpen },
    },
    {
      id: 'toggle-sidebar',
      label: t('command.view.sidebar', { mode: sidebarMode }),
      detail: '⌘B',
      group: 'view',
      run: () => cycleSidebar(),
      cycle: { prev: () => cycleSidebarPrev(), next: () => cycleSidebar() },
    },
    {
      id: 'cycle-theme',
      label: t('command.view.theme', { theme }),
      group: 'view',
      run: () => cycleTheme(),
      cycle: { prev: () => cycleThemePrev(), next: () => cycleTheme() },
    },
    {
      id: 'toggle-workspace-panel',
      label: workspacePanelOpen ? t('command.view.hideWorkspace') : t('command.view.showWorkspace'),
      group: 'view',
      run: () => { workspacePanelOpen = !workspacePanelOpen },
    },
    {
      id: 'toggle-terminal-panel',
      label: terminalPanelOpen ? t('command.view.hideTerminal') : t('command.view.showTerminal'),
      group: 'view',
      run: () => toggleTerminalPanel(),
    },
    {
      id: 'toggle-terminal-position',
      label: terminalPosition === 'right' ? t('command.view.terminalToBottom') : t('command.view.terminalToRight'),
      group: 'view',
      run: () => {
        toggleTerminalPosition()
        if (!terminalPanelOpen) toggleTerminalPanel()
      },
    },
    // ── Memory ──
    {
      id: 'memory-review',
      label: totalMemoryPendingCount > 0
        ? t('command.memory.reviewPending', { count: totalMemoryPendingCount })
        : t('command.memory.review'),
      detail: '⌘⇧M',
      group: 'memory',
      run: () => { memoryPanelOpen = true },
    },
    {
      id: 'memory-sync',
      label: t('command.memory.sync'),
      group: 'memory',
      run: () => { memorySyncOpen = true },
    },
    {
      id: 'memory-browse',
      label: t('command.memory.browse'),
      detail: '⌘⇧B',
      group: 'memory',
      run: () => { memoryBrowseOpen = true },
    },
    {
      id: 'memory-scope-switch',
      label: t('command.memory.switchScope', { scope: memoryScope || 'auto' }),
      group: 'memory',
      run: async () => {
        memoryBrowseOpen = true
      },
    },
    {
      id: 'memory-mcp-setup',
      label: t('command.memory.mcpSetup'),
      group: 'memory',
      run: () => memoryMcpBannerRef?.show(),
    },
    {
      id: 'memory-prompt-preview',
      label: memoryPromptEnabled
        ? t('command.memory.promptPreview', { bytes: memoryPromptBytes })
        : t('command.memory.promptPreviewDisabled'),
      group: 'memory',
      run: () => openPromptPreview(),
    },
    {
      id: 'memory-prompt-toggle',
      label: memoryPromptEnabled
        ? t('command.memory.promptDisable')
        : t('command.memory.promptEnable'),
      group: 'memory',
      run: () => togglePromptEnabled(),
    },
    // ── Remote ──
    {
      id: 'endpoints-manage',
      label: t('command.remote.endpoints'),
      group: 'remote',
      run: () => { endpointsOpen = true },
    },
    {
      id: 'deploy-remote-bridge',
      label: t('command.remote.deployBridge'),
      group: 'remote',
      run: () => { deployOpen = true },
    },
    // ── Other ──
    {
      id: 'take-screenshot',
      label: t('command.other.screenshot'),
      detail: screenshotSettings.shortcut === 'disabled'
        ? undefined
        : screenshotShortcutLabel(screenshotSettings.shortcut),
      group: 'other',
      run: () => { void runConfiguredScreenshot() },
    },
    {
      id: 'open-settings',
      label: t('command.other.settings'),
      detail: '⌘,',
      group: 'other',
      run: () => { settingsOpen = true },
    },
    {
      id: 'specops-open',
      label: specopsSession ? t('command.other.openSpecOpsWindow') : t('command.other.openSpecOpsConsole'),
      detail: '⌘S',
      group: 'other',
      run: () => { void openSpecOps() },
    },
    {
      id: 'pair-mobile',
      label: t('command.other.pairMobile'),
      group: 'other',
      run: () => { pairingOpen = true },
    },
    {
      id: 'kode-account',
      label: t('pairing.account.title'),
      group: 'other',
      run: () => openSettings('account'),
    },
    ]
  })

  // ============ 同步系统窗口标题 ============
  // 标题格式: "<序号>. <active tab title>";没有 active tab 时回落到品牌名。
  // active tab 由 (tabs, activeId) 共同决定 — 任一变化都需要刷新。
  const appWindow = getCurrentWindow()
  const topbarTitle = $derived(activityOpen ? tr('activity.title') : deviceView ? `${deviceView.session.title?.trim() || deviceView.session.backend_key} · ${deviceView.device.name}` : $activeTab ? $activeTab.title : 'Kill la Code')

  // 标题栏拖拽:`data-tauri-drag-region` 不会冒泡到子元素(Tauri 设计行为,
  // 保护按钮/input),所以手动监听 mousedown:左键单击 startDragging,双击 toggleMaximize
  // (对齐 macOS 标题栏行为)。跳过按钮等交互元素。
  function onTitlebarMouseDown(e: MouseEvent) {
    if (e.button !== 0) return
    const t = e.target as HTMLElement | null
    if (t?.closest('button, input, a, [role="button"], select, textarea, .no-drag')) return
    e.preventDefault()
    const act = e.detail === 2 ? appWindow.toggleMaximize() : appWindow.startDragging()
    act.catch((err) => console.error('titlebar drag/toggle failed:', err))
  }

  $effect(() => {
    if (extImmersive) return
    const arr = $tabs
    const id = $activeId
    const idx = arr.findIndex((t) => t.id === id)
    const next = idx >= 0
      ? `${idx + 1}. ${arr[idx].title}`
      : 'Kill la Code'
    appWindow.setTitle(next).catch((e) => console.error('setTitle failed:', e))
  })
</script>

{#snippet tabRow(t: TabInfo)}
  {@const sessionStatus = statusLabel(t)}
  {@const avatarStatus = avatarStatusForTabStatus(sessionStatus.cls)}
  {@const bc = backendChip(t.backendKey)}
  {@const customAvatar = t.avatarId != null}
  <div
    class="tab"
    class:active={t.id === $activeId}
    class:has-unread={t.unread}
    class:needs-attention={t.attention != null}
    class:dragging={dragging}
    class:editing={editingId === t.id}
    data-attention={t.attention ?? ''}
    role="button"
    tabindex="0"
    aria-current={t.id === $activeId ? 'true' : undefined}
    aria-label={`${t.title}, ${sessionStatus.text}, ${shortModelName(t.model)}`}
    title={`${t.title} · ${shortModelName(t.model)}`}
    onclick={() => { activateTab(t.id); if (menuOpenId !== null) closeMenu() }}
    onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activateTab(t.id) } }}
    oncontextmenu={(e) => onTabContext(e, t.id)}
  >
    <div class="tab-rail">
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div
        class="avatar-wrap"
        data-backend={bc.cls}
        style={`--tab-tint:${bc.tint || 'transparent'}`}
        oncontextmenu={(e) => {
          e.preventDefault()
          e.stopPropagation()
          openAvatarPicker(t.id, t.avatarId ?? null, e.currentTarget.getBoundingClientRect())
        }}
      >
        <AvatarSprite
          label={`${t.title} avatar`}
          compact={sidebarMode === 'compact'}
          status={avatarStatus}
          avatarId={t.avatarId ?? null}
          backendKey={t.backendKey}
        />
        <button
          class="avatar-edit-btn"
          title="Choose avatar"
          aria-label="Choose avatar"
          onclick={(e) => {
            e.stopPropagation()
            openAvatarPicker(t.id, t.avatarId ?? null, e.currentTarget.getBoundingClientRect())
          }}
        >
          <Icon name="pencil" size={10} />
        </button>
        {#if sidebarMode === 'compact'}
          <span class="tile-idx" title={t.model}>{modelAbbr(t.model)}</span>
          {#if t.attention === 'ask'}
            <span class="tile-badge attention-ask" title={tr('tab.attention.ask')}>?</span>
          {:else if t.attention === 'plan'}
            <span class="tile-badge attention-plan" title={tr('tab.attention.plan')}>!</span>
          {:else if t.unread}
            <span class="tile-badge unread" aria-label="unread"></span>
          {/if}
        {/if}
      </div>
    </div>
    <!-- compact 模式专用 overlay 已移除:idx 和 attention/unread 现在直接
         作为 .avatar-wrap(tile)的子元素,覆盖在 icon 像素上,类似 iOS app
         icon 的通知 badge。tab 高度因此可以从 58px 压缩到 52px。 -->
    <div class="tab-body">
      <div class="tab-title-row">
        {#if editingId === t.id}
          <input
            class="tab-title-input"
            value={editValue}
            bind:this={renameInputEl}
            onclick={(e) => e.stopPropagation()}
            onkeydown={(e) => {
              e.stopPropagation()
              if (e.key === 'Enter') { e.preventDefault(); commitRename(t.id) }
              else if (e.key === 'Escape') { e.preventDefault(); cancelRename() }
            }}
            onblur={() => commitRename(t.id)}
            oninput={(e) => (editValue = e.currentTarget.value)}
          />
        {:else}
          <span
            class="tab-title"
            role="button"
            tabindex="-1"
            aria-label={tr('tab.action.doubleClickRename')}
            ondblclick={(e) => { e.stopPropagation(); startRename(t.id, t.title) }}
          >{t.title}</span>
        {/if}
        {#if t.attention === 'ask'}
          <span class="attention-badge attention-ask" title={tr('tab.attention.ask')}>?</span>
        {:else if t.attention === 'plan'}
          <span class="attention-badge attention-plan" title={tr('tab.attention.plan')}>!</span>
        {:else if t.unread}
          <span class="unread-dot" aria-label="unread"></span>
        {/if}
      </div>
      <div class="tab-meta">
        {#if customAvatar}
          <!-- 头像已选(动画 avatar)→ 原位置显示 backend icon,不再显示 backend 文案 -->
          <span class="chip chip-backend-icon {bc.cls}" title={`backend: ${t.backendKey}`}>
            <BackendIcon backendKey={t.backendKey} size={12} />
          </span>
        {/if}
        <span class="chip chip-model" title={t.model}>{compactModelName(t.model)}</span>
        {#if t.tokens != null}
          <span class="chip chip-tokens" title={`${t.tokens} tokens`}>{formatTokens(t.tokens)} tok</span>
        {/if}
        {#if t.exited != null}
          <span class="exited-tag">exit {t.exited}</span>
        {/if}
      </div>
    </div>
    <button
      class="more-btn"
      title={tr('tab.action.moreActions')}
      aria-label={tr('tab.action.moreActions')}
      aria-haspopup="menu"
      aria-expanded={menuOpenId === t.id}
      onclick={(e) => { e.stopPropagation(); toggleMenu(t.id, e.currentTarget as HTMLElement) }}
    >
      <Icon name="more-horizontal" size={14} />
    </button>
    <button
      class="close-btn"
      title={tr('tab.action.closeTabTooltip')}
      aria-label={tr('tab.action.closeTab')}
      onclick={(e) => { e.stopPropagation(); requestCloseTab(t.id, t.title) }}
    >
      <Icon name="x" size={12} />
    </button>
  </div>
{/snippet}

{#if menuOpenId != null}
  {@const t = $tabs.find(tab => tab.id === menuOpenId)}
  {#if t}
      <div class="tab-menu" role="menu" style={menuStyle}>
        <button
          role="menuitem"
          onclick={(e) => { e.stopPropagation(); startRename(t.id, t.title) }}
        >
          <Icon name="pencil" size={13} /> {tr('tab.menu.rename')}
        </button>
        <button
          role="menuitem"
          onclick={(e) => {
            e.stopPropagation()
            void duplicateTab(t.id).catch(error =>
              pushToast({ severity: 'error', title: tr('tab.menu.duplicate'), detail: String(error) }))
            closeMenu()
          }}
        >
          <Icon name="copy" size={13} /> {tr('tab.menu.duplicate')}
        </button>
        {#if t.sessionId}
          <button
            role="menuitem"
            onclick={(e) => {
              e.stopPropagation()
              void restoreTab(t.id).catch(error =>
                pushToast({ severity: 'error', title: tr('tab.menu.restore'), detail: String(error) }))
              closeMenu()
            }}
          >
            <Icon name="refresh-cw" size={13} /> {tr('tab.menu.restore')}
          </button>
        {/if}
        <div class="menu-sep"></div>
        <button
          role="menuitem"
          class="danger"
          onclick={(e) => { e.stopPropagation(); requestCloseTab(t.id, t.title); closeMenu() }}
        >
          <Icon name="x" size={13} /> {tr('tab.menu.close')}
        </button>
      </div>
    {/if}
{/if}

<svelte:window ondragover={(event) => { if (hasExternalFileDrag([...(event.dataTransfer?.types ?? [])])) event.preventDefault() }} ondrop={(event) => { if (!event.defaultPrevented) onOverlayDrop(event) }} ondragend={() => { dragOver = false }} onmousemove={settleDragOver} onpointerdown={settleDragOver} onfocus={settleDragOver} onkeydown={onKey} oncontextmenu={onContextMenu} onmessage={onSpecOpsMessage} onclick={onGlobalClick} />

{#snippet modeSwitcher(variant: 'full' | 'icon', placement: 'below' | 'right')}
  <ModeSwitcher
    {variant}
    {placement}
    mode={workMode}
    workerName={activeModeWorkerName}
    selectedId={workMode === 'monitor' ? monitorWorkerId : null}
    workers={modeWorkers}
    onSelect={selectWorkMode}
    onDetails={() => {
      workersOpen = true
      void refreshWorkerDirectory()
    }}
  />
{/snippet}

{#snippet windowsCaption(native = false)}
  <!-- Windows has no visible titlebar: Electron uses the native Window
       Controls Overlay, while the legacy Tauri shell keeps a compact strip. -->
  <header class="windows-caption" class:windows-caption-native={native} data-tauri-drag-region onmousedown={onTitlebarMouseDown}>
    {#if !native}<strong>{topbarTitle}</strong>{/if}
  </header>
{/snippet}

{#if !bootLoading}
<div
  class="root"
  inert={!!modeTarget || !!switchFailure}
  class:windows={isWindows}
  class:sb-compact={sidebarMode === 'compact'}
  class:sb-hidden={sidebarMode === 'hidden'}
  class:inspector-open={inspectorOpen}
  class:inspector-resizing={inspectorResizing}
  class:ext-immersive={extImmersive}
  class:custom-caption={customWindowsCaption}
  style={inspectorOpen ? `--inspector-w:${inspectorWidth}px` : ''}
>
  {#if customWindowsCaption}<WindowsWindowControls />{/if}
  {#if customWindowsCaption && extImmersive}
    {@render windowsCaption()}
  {/if}
  {#if !extImmersive}
  <ActivityRail
    bind:activityOpen
    {activityBadge}
    sessionsVisible={sidebarMode !== 'hidden'}
    onToggleSessions={() => {
      if (activityOpen) activityOpen = false
      else if (panelView) panelView = null
      else if ($uiMode === 'view') {
        terminalPeek = null
        clearViewSessionRequest()
        chooserOpen = false
        deviceView = null
      } else sidebarMode = sidebarMode === 'hidden' ? 'full' : 'hidden'
    }}
    memoryPending={totalMemoryPendingCount}
    onOpenMemory={() => {
      activityOpen = false
      if (totalMemoryPendingCount > 0) memoryPanelOpen = true
      else memoryBrowseOpen = true
    }}
    onOpenPlugins={() => (pluginPanelOpen = true)}
    panels={$uiMode === 'tui' && !$dshOnline ? [] : $panels}
    showExtensions={$uiMode !== 'tui' || $dshOnline}
    activePanel={panelView ? panelKey(panelView) : null}
    panelBadges={$panelBadges}
    onOpenPanel={openPanel}
    onManageExtensions={() => openSettings('extensions')}
    {accountStatus}
    onAccountOpen={() => void refreshAccountStatus()}
    onAccountSettings={() => openSettings('account')}
    onRelaySettings={() => openSettings('relay')}
    onSignOut={() => void signOutFromMenu()}
    onOpenSettings={() => openSettings()}
    bind:accountOpen={accountMenuOpen}
  />
  <aside class="sidebar" class:compact={sidebarMode === 'compact'}>
    <!-- 系统原生红绿灯(titleBarStyle: Overlay)落在这条顶栏左上角;整条 drag region。
         我们不再自绘按钮,只用 padding-left 给原生红绿灯让出位置(见 .sidebar-traffic)。 -->
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div class="sidebar-traffic" data-tauri-drag-region onmousedown={onTitlebarMouseDown}>
      <div class="brand-text">
        <KodeBrandLockup height={28} />
      </div>
      <button
        class="icon-btn"
        title={tr('tab.action.newTabTooltip')}
        aria-label={tr('tab.action.newTab')}
        onclick={startNewSession}
      >
        <Icon name="plus" size={16} />
      </button>
    </div>

    <div class="sidebar-panel">
    {#if sidebarMode === 'compact'}
      {@render modeSwitcher('icon', 'right')}
    {:else}
      {@render modeSwitcher('full', 'below')}
    {/if}

    <!-- tab-list 是滚动容器;onclick 处理空白处点击关闭侧栏。
         dndzone 已下沉到每个 .ws-group-tabs(每组独立,禁止跨 workspace 拖拽)。 -->
    <!-- svelte-ignore a11y_click_events_have_key_events -->
    <div
      class="tab-list"
      role="toolbar"
      aria-label="Tabs"
      tabindex="-1"
      onscroll={closeMenu}
    >
      {#if workMode === 'monitor'}
        {#if monitorSessionsLoading}
          <div class="placeholder">{tr('workers.monitorLoading')}</div>
        {:else if monitorSessions.length === 0}
          <div class="placeholder">{tr('workers.noMonitorSessions')}</div>
        {:else}
          <div class="monitor-groups">
            {#each monitorGroups as group, groupIndex (group.id)}
              <section class="monitor-group" aria-label={group.name}>
                {#if monitorGrouped && sidebarMode !== 'compact'}
                  <button
                    type="button"
                    class="monitor-group-header"
                    class:collapsed={isMonitorGroupCollapsed(group.cwd)}
                    title={group.cwd === '(no cwd)' ? group.name : group.cwd}
                    aria-expanded={!isMonitorGroupCollapsed(group.cwd)}
                    onclick={() => toggleMonitorGroup(group.cwd)}
                  >
                    <span class="monitor-group-chevron">
                      <Icon name={isMonitorGroupCollapsed(group.cwd) ? 'chevron-right' : 'chevron-down'} size={12} />
                    </span>
                    <Icon name="folder" size={13} />
                    <span class="monitor-group-title">
                      <span class="monitor-group-name">{group.name}</span>
                      {#if group.showPathHint}
                        <span class="monitor-group-path">{group.pathHint}</span>
                      {/if}
                    </span>
                    <span class="monitor-group-count">{group.sessions.length}</span>
                  </button>
                {:else if monitorGrouped && groupIndex > 0}
                  <div class="ws-group-separator" aria-hidden="true"></div>
                {/if}
                {#if !monitorGrouped || sidebarMode === 'compact' || !isMonitorGroupCollapsed(group.cwd)}
                  <div class="monitor-session-list">
                    {#each group.sessions as session (session.id)}
                      {@const accountFull = accountDeviceSessions.find((s) => s.id === session.id)}
                      {@const openable = Boolean(accountFull)
                        || Boolean(monitorWorkerId && !accountDeviceId(monitorWorkerId))}
                      {@const rowTitle = (accountFull?.bot_kind === 'main' && accountFull?.bot_name?.trim())
                        ? accountFull.bot_name.trim()
                        : (session.title || session.backend_key)}
                      <svelte:element
                        this={openable ? 'button' : 'div'}
                        class="monitor-session-row"
                        class:openable
                        class:active={isOpenMonitorSession(monitorWorkerId, session.id)}
                        role={openable ? undefined : 'listitem'}
                        onclick={openable ? () => openMonitorSession(session) : undefined}
                      >
                        <span class="monitor-status" class:busy={session.status === 'busy'}></span>
                        <span class="monitor-session-tile" title={`${rowTitle} · ${session.model || session.backend_key}`}>
                          {#if accountFull?.avatar_id}
                            <AvatarSprite
                              label={rowTitle}
                              compact={true}
                              status={session.status === 'busy' ? 'running' : 'idle'}
                              avatarId={accountFull.avatar_id}
                              backendKey={session.backend_key}
                            />
                          {:else}
                            <BackendIcon backendKey={session.backend_key} size={20} />
                          {/if}
                          <span class="monitor-tile-dot" class:busy={session.status === 'busy'}></span>
                        </span>
                        <span class="monitor-session-copy">
                          <strong>{rowTitle}</strong>
                          <small>
                            {accountFull?.bot_tagline || session.model || session.backend_key}
                            {#if session.cwd && !monitorGrouped} · {session.cwd}{/if}
                          </small>
                        </span>
                      </svelte:element>
                    {/each}
                  </div>
                {/if}
              </section>
            {/each}
          </div>
        {/if}
      {:else}
        <BotRosterSection
          entries={botEntries}
          compact={sidebarMode === 'compact'}
          canManage={$uiMode === 'tui' || Boolean(dshView)}
          onSelectSession={activateTab}
          onSelect={(bot) => void openBot(bot)}
          onManage={manageBots}
        />
        {#if $tabs.length === 0}
          <div class="placeholder">No sessions</div>
        {:else}
        <!-- 多 workspace 且非 compact:渲染可折叠的分组 header + 每组独立 dndzone。
             单 workspace / compact:跳过 header,直接堆叠各组 tab(语义不变)。
             compact 多 workspace:组间加 1px 细分隔线(VS Code/Slack 式),不占横向空间。
             外层 .ws-list 挂 workspace 级 dndzone(type: 'workspace-group'),dragHandle
             指向 .ws-group-header —— 只有 header 可拖,tab 内容不误触。
             非 grouped 模式下 .ws-group-header 不渲染,dndzone 自然无法触发,安全。 -->
        {@const useGroupedLayout = wsGrouped && sidebarMode !== 'compact'}
        <div
          class="ws-list"
          use:dragHandleZone={{ items: wsShadows, type: 'workspace-group', delayTouchStart: TAB_DRAG_LONG_PRESS_MS }}
          onconsider={onWsDndConsider}
          onfinalize={onWsDndFinalize}
        >
          {#each wsShadows as group, gi (group.id)}
            <div class="ws-group" class:dragging={dragging} data-cwd={group.cwd} data-group-id={group.id}>
              {#if useGroupedLayout}
                <div class="ws-group-heading">
                <button
                  type="button"
                  class="ws-group-header"
                  class:collapsed={isWsGroupCollapsed(group)}
                  class:remote={group.endpointKind === 'remote'}
                  class:local={group.endpointKind === 'local'}
                  title={group.fullPath}
                  aria-expanded={!isWsGroupCollapsed(group)}
                  onclick={(e) => onWorkspaceHeaderClick(e, group.id)}
                  use:dragHandle
                >
                  {#if workspaceDragging}
                    <span class="ws-grip" aria-hidden="true"><Icon name="grip-vertical" size={14} /></span>
                  {/if}
                  <span class="ws-chevron">
                    <Icon name={isWsGroupCollapsed(group) ? 'chevron-right' : 'chevron-down'} size={12} />
                  </span>
                  <span class="ws-icon" class:remote={group.endpointKind === 'remote'} class:local={group.endpointKind === 'local'}>
                    <Icon name={group.endpointKind === 'remote' ? 'server' : 'folder'} size={13} />
                  </span>
                  <span class="ws-title">
                    <span class="ws-name">{group.name}</span>
                    {#if group.showPathHint}
                      <span class="ws-path">{group.pathHint}</span>
                    {/if}
                  </span>
                </button>
                <button
                  type="button"
                  class="ws-create-session"
                  title={`${tr('tab.action.newTab')} · ${group.fullPath || group.name}`}
                  aria-label={`${tr('tab.action.newTab')} · ${group.fullPath || group.name}`}
                  onclick={(event) => { event.stopPropagation(); void createWorkspaceSession(group) }}
                >
                  <span class="ws-count">{group.tabs.length}</span>
                  <span class="ws-create-icon"><Icon name="plus" size={14} /></span>
                </button>
                </div>
              {:else if wsGrouped && gi > 0}
                <!-- compact 多 workspace:组间细分隔线 -->
                <div class="ws-group-separator" aria-hidden="true"></div>
              {/if}
              {#if !useGroupedLayout || !isWsGroupCollapsed(group)}
                <!-- svelte-ignore a11y_click_events_have_key_events -->
                <div
                  class="ws-group-tabs"
                  data-cwd={group.cwd}
                  data-group-id={group.id}
                  use:dndzone={{ items: groupShadows[group.id] ?? group.tabs, type: `ws-tab:${group.id}`, delayTouchStart: TAB_DRAG_LONG_PRESS_MS }}
                  use:longpressGate
                  onconsider={onDndConsider}
                  onfinalize={onDndFinalize}
                >
                  {#each (groupShadows[group.id] ?? group.tabs) as t (t.id)}
                    {@render tabRow(t)}
                  {/each}
                </div>
              {/if}
            </div>
          {/each}
        </div>
        {/if}
      {/if}
    </div>
    </div>
  </aside>
  {/if}

  <main class="main" class:drag-over={dragOver} style={bottomTerminalVisible ? `--bottom-terminal-h:${terminalHeight}px` : ''} data-workspace-reference-target use:workspaceReferenceTarget={{ hover: (active) => { dragOver = active }, drop: receiveWorkspaceReference }} onpointerdowncapture={onMainPointerDown} ondragovercapture={onMainDragOver} ondropcapture={onOverlayDrop} ondragleave={onMainDragLeave}>
    <!-- 拖拽中覆盖终端区:捕获 drop 事件,防止 xterm.js 消费 -->
    {#if dragOver}
      <!-- svelte-ignore a11y_no_static_element_interactions -->
      <div class="drag-overlay" ondragover={(e) => e.preventDefault()}></div>
    {/if}
    {#if !extImmersive}
    <!-- 浮在终端区顶部的单条标题栏(与左侧红绿灯条同高 44px,同一水平线):
         hidden 时左侧补红绿灯 + 新建;中间居中蓝色标题/副标题;右侧 inspector 开关。 -->
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <header class="main-titlebar" class:sidebar-hidden={sidebarMode === 'hidden'} data-tauri-drag-region onmousedown={onTitlebarMouseDown}>
      {#if sidebarMode === 'hidden'}
        <!-- hidden 模式下 sidebar 收起,系统原生红绿灯落在这条 titlebar 左上角;
             用 .main-titlebar.sidebar-hidden 的 padding-left 让位,这里只补「新建」按钮。 -->
        <button
          class="icon-btn hidden-fallback-add"
          title={tr('tab.action.newTabTooltip')}
          aria-label={tr('tab.action.newTab')}
          onclick={startNewSession}
        >
          <Icon name="plus" size={16} />
        </button>
        {@render modeSwitcher('icon', 'below')}
      {/if}
      <div class="main-title-center" data-tauri-drag-region>
        <strong>{topbarTitle}</strong>
      </div>
      <div class="titlebar-actions">

        {#if terminalPosition === 'bottom' && $tabs.length > 0}
          <button
            class="titlebar-tool"
            class:active={terminalPanelOpen}
            title={terminalPanelOpen ? 'Hide terminal' : 'Show terminal'}
            aria-label={terminalPanelOpen ? 'Hide terminal' : 'Show terminal'}
            aria-pressed={terminalPanelOpen}
            onclick={toggleTerminalPanel}
          >
            <Icon name="panel-bottom" size={15} />
          </button>
        {/if}
        <!-- 打开 inspector 的按钮只在关闭时显示;收起由右边栏顶部那一排的关闭按钮负责 -->
        {#if !workspacePanelOpen}
          <button
            class="titlebar-tool"
            title="Show workspace inspector"
            aria-label="Show workspace inspector"
            aria-pressed="false"
            onclick={() => (workspacePanelOpen = true)}
          >
            <Icon name="panel-right" size={15} />
          </button>
        {/if}
      </div>
    </header>
    {/if}
    <div class="main-frame">
    <UnifiedActivityFeed bind:open={activityOpen} bind:badge={activityBadge} openSession={activateTab} discuss={(quote) => {
      if (!dshView) return false
      void switchMode('view').then(() => postToHost({ type: 'kode-open-panel', panel: 'kode-pa', detail: { tab: 'chat', quote } }))
      return true
    }} />
    {#if !extImmersive}
    <!-- M4.1:memory MCP 引导横幅。后端只在 (二进制+codebuddy 都齐 且未配置 且未 dismiss) 时
         才让前端显示;其它分支(binary 缺 / cli 缺)也会显示但文案不同。一直挂在 main 顶部
         不依赖任何条件,因为内部自己控制 visible。
         必须用 paths-floating(absolute + z-index 6)模式 —— 否则会被
         .term-wrapper(absolute inset:0)整个盖住,banner 看得见但点击被拦截。
         bind:this 让命令面板的"重新检测/配置"项能 forceShow banner。 -->
    <div class="top-banners">
      <div class="memory-mcp-floating">
        <MemoryMcpBanner bind:this={memoryMcpBannerRef} />
      </div>
      {#if $activeTab?.attention}
        <!-- 当前 tab 仍需要用户操作 — sidebar 才是主要视觉焦点 -->
        <div class="attention-banner attention-banner-{$activeTab.attention}" role="status">
          <span class="attention-banner-icon">
            {$activeTab.attention === 'plan' ? '!' : '?'}
          </span>
          <div class="attention-banner-text">
            {#if $activeTab.attention === 'ask'}
              <strong>{tr('attention.banner.ask')}</strong>
              <span>{tr('attention.banner.askHint')}</span>
            {:else}
              <strong>{tr('attention.banner.plan')}</strong>
              <span>{tr('attention.banner.planHint')}</span>
            {/if}
          </div>
        </div>
      {/if}
    </div>
    {#if pathsOpen && ($tabs.length === 0 || chooserOpen)}
      <!-- 顶部 banner 仅在 welcome / chooser 时常驻;有 tab 后 term 区会全屏覆盖,
           用户可用 ⌘, 或命令面板再次打开。 -->
      <PathsBanner
        onClose={() => (pathsOpen = false)}
        {theme}
        onThemeChange={setTheme}
      />
    {/if}
    {#if pathsOpen && $tabs.length > 0 && !chooserOpen}
      <!-- 有 tab 且 banner 仍显式打开 → 浮在 main 区顶部,不挡住 term 太多 -->
      <div class="paths-floating">
        <PathsBanner
          onClose={() => (pathsOpen = false)}
          {theme}
          onThemeChange={setTheme}
        />
      </div>
    {/if}
    {#if bootError}
      <div class="main-error">
        <strong>{tr('app.bootError.title')}</strong>
        <span>{tr('app.bootError.detail')}</span>
        <button class="btn-ghost" onclick={() => (bootError = null)}>{tr('app.bootError.dismiss')}</button>
      </div>
    {/if}
    {/if}
    {#if ($uiMode === 'tui' && $tabs.length === 0 && !panelView) || chooserOpen}
      {#key chooserWorkspace}
      <BackendChooser
        {backends}
        workspaceCwd={chooserWorkspace?.tabs[0]?.cwd}
        workspaceEndpoint={chooserWorkspace?.tabs[0]?.endpointId}
        errorMessage={sessionStartError}
        onSubmit={async (opts) => {
          try {
            const created = await newTab(opts.backendKey, {
              autoName: !opts.resumeSessionId,
              cwd: opts.cwd,
              permissionMode: opts.permissionMode,
              model: opts.model,
              endpointId: opts.endpointId,
              resumeSessionId: opts.resumeSessionId ?? null,
            })
            if (opts.resumeSessionId) requestViewSession(created)
            sessionStartError = null
            chooserOpen = false
          } catch (e) {
            console.error('session start failed:', e)
            sessionStartError = friendlySessionStartError(e)
            chooserOpen = true
            return false
          }
        }}
      />
      {/key}
    {/if}
    {#if activeSceneBackground}
      <div
        class="scene-bg-backdrop"
        style={activeSceneBackground.image
          ? `background-image: url("${activeSceneBackground.image}")`
          : `background: ${activeSceneBackground.background}`}
        aria-hidden="true"
      ></div>
      <div class="scene-bg-scrim" aria-hidden="true"></div>
    {/if}
    {#each $mountedIds as id (id)}
      {@const isActive = !extImmersive && !activityOpen && id === $activeId && !chooserOpen && !deviceView && !panelView}
      {@const tab = $tabs.find((t) => t.id === id)}
      <!-- inert 兜底:visibility:hidden 仍可能被 Tab 键焦点穿透,inert 完全屏蔽
           子树的焦点 / 辅助技术,确保隐藏 tab 的 xterm textarea 不会误吃键盘输入。 -->
      {#if !tab?.sharedRuntime || $uiMode === 'tui'}
      <div class="term-wrapper" class:visible={isActive} inert={!isActive}>
        {#if tab?.sharedRuntime}
          <!-- TUI mode never opens the view: this conversation is still in
               its runtime (mid-turn, or its move failed) and follows later. -->
          {@const failure = $migrationFailures[nativeKey(tab)]}
          <div class="parked-session" role="status">
            {#if dshView && !$dshOnline}
              <strong>{tr('extensions.parked.offline')}</strong>
            {:else if !dshView || !movableToTui(tab, dshView)}
              <strong>{tr('extensions.switch.notSwitchable')}</strong>
            {:else if failure}
              <strong>{tr('extensions.parked.failed')}</strong>
              <pre>{failure}</pre>
              <button class="btn-ghost" onclick={() => retryMigration(tab)}>{tr('extensions.view.retry')}</button>
            {:else}
              <span class="parked-spinner" aria-hidden="true"></span>
              <strong>{tr(tab.status === 'idle' ? 'extensions.parked.moving' : 'extensions.parked.busy', { name: dshView?.view.title ?? 'dsh' })}</strong>
            {/if}
            <button class="btn-primary" disabled={parkedContinuation !== null || modeMoving} onclick={() => void continueParked(tab)}>
              {tr('extensions.parked.continueTui')}
            </button>
            {#if dshView}
              <button class="btn-ghost" disabled={modeMoving} onclick={() => void switchMode('view')}>
                {tr('extensions.parked.openDsh')}
              </button>
            {/if}
          </div>
        {:else if tab?.cold}
          <!-- No Terminal/StructuredSession here: their onMount would call
               Rust IPC for a session that does not exist yet. -->
          <div class="cold-session" role="status">
            <span class="parked-spinner" aria-hidden="true"></span>
            <strong>{tr('app.coldSession.title')}</strong>
            <span>{tr('app.coldSession.detail')}</span>
          </div>
        {:else if tab?.transportKind === 'acp'}
          <StructuredSession
            bind:this={structuredSessions[id]}
            sessionId={id}
            visible={isActive}
            transparentBackground={isActive && Boolean(activeSceneBackground)}
            agentName={tab?.backendKey === 'codebuddy' ? 'CodeBuddy' : tab?.backendKey ?? 'Agent'}
          />
        {:else}
        <Terminal
          sessionId={id}
          visible={isActive}
          isDark={theme === 'dark' || (theme === 'system' && systemPrefersDark)}
          transparentBackground={isActive && Boolean(activeSceneBackground)}
          endpointId={tab?.endpointId}
          onCloseSession={() => closeTab(id)}
        />
        {/if}
      </div>
      {/if}
    {/each}
    {#if extImmersive && dshView}
      <div class="term-wrapper visible">
        <ExtensionViewPort target={dshView} sessionRef={dshSessionRef} onSessionRefApplied={consumeAppliedViewSessionRef} visible={true} blocked={overlayBlocked || modeMoving || !!$switchProgress} bind:phase={extPhase} bind:error={extError} bind:retryToken={viewRetry} onFallbackToTui={() => { diag('info', 'dsh', 'user switched back to terminal from view port'); switchMode('tui') }} />
      </div>
    {/if}
    {#if panelView}
      <div class="term-wrapper visible">
        {#key panelKey(panelView)}
          <ExtensionViewPort target={panelView} sessionRef={undefined} visible={true} blocked={overlayBlocked || !!$switchProgress} bind:phase={panelPhase} />
        {/key}
      </div>
    {/if}
    {#if $switchProgress && !modeTarget}
      <SwitchProgressOverlay progress={$switchProgress} />
    {/if}
    {#if deviceView}
      {#key `${deviceView.device.device_id}:${deviceView.session.id}`}
        <DeviceSession
          device={deviceView.device}
          session={deviceView.session}
          sessions={deviceView.sessions}
          workerScoped={deviceView.workerScoped ?? false}
          onClose={() => (deviceView = null)}
          onOpenSession={(child) => {
            if (deviceView) deviceView = { ...deviceView, session: child }
          }}
          onChanged={() => {
            if (monitorWorkerId) void refreshMonitorSessions(monitorWorkerId, true)
          }}
        />
      {/key}
    {/if}
    {#if bottomTerminalVisible}
      <div class="bottom-terminal" style="height: {terminalHeight}px">
        <div
          class="terminal-resizer"
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize terminal panel"
          title="Drag to resize"
          onpointerdown={startTerminalResize}
          ondblclick={() => (terminalHeight = 280)}
        ></div>
        <div class="bottom-terminal-body">
          <ShellTerminalPanel
            tab={$activeTab}
            isDark={theme === 'dark' || (theme === 'system' && systemPrefersDark)}
            onClose={() => (terminalPanelOpen = false)}
            position="bottom"
            onTogglePosition={toggleTerminalPosition}
            ensureTerminalToken={terminalEnsureToken}
          />
        </div>
      </div>
    {/if}
    </div>
  </main>

  <!-- 常驻渲染(不再 {#if} 挂载/卸载),让 grid 列宽过渡可以平滑展开/收起;
       关闭时列宽→0 + overflow:hidden 把内容裁掉,只在打开时才真正构建面板内容。 -->
  <div class="inspector-shell" class:open={inspectorOpen} aria-hidden={!inspectorOpen}>
    {#if inspectorOpen}
      <!-- 左缘可左右拖拽调宽的把手(带上下限) -->
      <div
        class="inspector-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize workspace inspector"
        title="Drag to resize"
        onpointerdown={startInspectorResize}
        ondblclick={() => (inspectorWidth = 420)}
      ></div>
      <div class="inspector-content">
        {#if workersOpen}
          <div class="inspector-workspace">
            <WorkerDetailsPanel
              initialWorkerId={workMode === 'monitor' ? monitorWorkerId : null}
              onClose={() => (workersOpen = false)}
              onWorkerRemoved={workerRemoved}
              {onTitlebarMouseDown}
            />
          </div>
        {:else}
        <div class="inspector-workspace">
          <WorkspacePanel
            tab={$activeTab}
            {homeDir}
            onClose={() => { workspacePanelOpen = false }}
            terminalOpen={terminalPanelOpen}
            onToggleTerminal={toggleTerminalPanel}
            {onTitlebarMouseDown}
            onReference={insertWorkspaceReference}
          />
        </div>
        {/if}
        {#if !workersOpen && terminalPanelOpen && terminalPosition === 'right'}
          <div
            class="terminal-resizer"
            role="separator"
            aria-orientation="horizontal"
            aria-label="Resize terminal panel"
            title="Drag to resize"
            onpointerdown={startTerminalResize}
            ondblclick={() => (terminalHeight = 280)}
          ></div>
          <div class="inspector-terminal" style="height: {terminalHeight}px">
            <ShellTerminalPanel
              tab={$activeTab}
              isDark={theme === 'dark' || (theme === 'system' && systemPrefersDark)}
              onClose={() => (terminalPanelOpen = false)}
              position="right"
              onTogglePosition={toggleTerminalPosition}
              ensureTerminalToken={terminalEnsureToken}
            />
          </div>
        {/if}
      </div>
    {/if}
  </div>

</div>

{/if}

{#if setupPanel === 'mode'}
  <div class="first-run">
    {#if customWindowsCaption}<WindowsWindowControls />{/if}
    {#if isWindows}{@render windowsCaption(isElectronHost)}{/if}
    <FirstRunSetup onChoose={chooseFirstMode} busy={setupBusy} error={setupError} {dshIssue} />
  </div>
{:else if (bootLoading && launchingView) || modeTarget}
  <div class="mode-cover">
    {#if customWindowsCaption}<WindowsWindowControls />{/if}
    {#if isWindows}{@render windowsCaption(isElectronHost)}{/if}
    {#if !switchFailure}
      <SwitchProgressOverlay progress={coverProgress} launch={launchingView} retry={coverProgress.to === 'view' ? retryViewSwitch : undefined} />
    {/if}
  </div>
{:else if bootLoading}
  <div class="startup-overlay" class:failed={!!retryInitialization}>
    {#if customWindowsCaption}<WindowsWindowControls />{/if}
    {#if isWindows}{@render windowsCaption(isElectronHost)}{/if}
    {#if retryInitialization}
      <section class="startup-error" role="alert">
        <strong>{tr('app.startup.failed', { step: tr(`app.startup.${bootSteps[bootStep]}`) })}</strong>
        <p>{initializationError}</p>
        <button class="btn-ghost retry-setup" onclick={retryInitialization}>{tr('extensions.switch.retry')}</button>
      </section>
    {:else}
      <StartupProgress steps={bootSteps} current={bootStep} />
    {/if}
  </div>
{/if}

{#if switchFailure}
  <SwitchFailureDialog
    name={dshView?.view.title?.toUpperCase() ?? 'DSH'}
    launch={launchingView}
    reason={switchFailure.reason}
    message={switchFailure.message}
    seconds={VIEW_STARTUP_QUIET_MS / 1000}
    exporting={exportingDiagnostics}
    result={diagnosticsResult}
    error={diagnosticsError}
    onRetry={retryViewSwitch}
    onTui={backToTuiAfterFailure}
    onExport={() => void exportDiagnosticsNow()}
  />
{/if}

{#if pickerState}
  <AvatarPicker
    backendKey={pickerState.tabBackendKey}
    currentAvatarId={pickerState.avatarId}
    anchorRect={pickerState.rect}
    onPick={(id) => {
      const id_ = pickerState?.tabId
      if (id_ == null) return
      setTabAvatar(id_, id)
      pickerState = null
    }}
    onGenerate={() => {
      const id_ = pickerState?.tabId
      if (id_ != null) void requestAvatarGeneration(id_)
    }}
    onClose={closeAvatarPicker}
  />
{/if}

{#if paletteOpen}
  <CommandPalette {commands} onClose={() => (paletteOpen = false)} />
{/if}

{#if botManagerOpen}
  <BotManagerModal {backends} onChange={(next) => (botRoster = next)} onClose={() => (botManagerOpen = false)} />
{/if}

{#if settingsOpen}
  <SettingsPanel
    initialTab={settingsTab}
    {theme}
    onThemeChange={setTheme}
    mode={$uiMode}
    {dshIssue}
    onSwitchMode={(mode) => {
      settingsOpen = false
      void switchMode(mode)
    }}
    childOpen={memorySyncOpen || pluginPanelOpen || deployOpen || memoryPanelOpen || memoryBrowseOpen}
    onClose={closeSettings}
    onOpenMemorySync={() => { memorySyncOpen = true }}
    onOpenMemoryReview={() => { memoryPanelOpen = true }}
    onOpenMemoryBrowse={() => { memoryBrowseOpen = true }}
    onOpenDeploy={() => { deployOpen = true }}
    onEndpointsChanged={() => void refreshEndpoints()}
    onAccountChanged={() => void refreshAccountStatus()}
    onOpenPlugins={() => { pluginPanelOpen = true }}
    onTakeScreenshot={() => void runConfiguredScreenshot()}
    {locale}
    onLocaleChange={setLocale}
  />
{/if}

{#if screenshotDraft}
  <ScreenshotEditor
    draft={screenshotDraft}
    busy={screenshotCopyBusy}
    onConfirm={confirmScreenshotCrop}
    onClose={() => { if (!screenshotCopyBusy) void closeScreenshotEditor() }}
  />
{/if}

{#if deployOpen}
  <DeployPanel
    onClose={() => (deployOpen = false)}
    onDeployed={onDeployCompleted}
  />
{/if}

{#if pairingOpen}
  <PairingDialog onClose={() => (pairingOpen = false)} />
{/if}

{#if monitorNewOpen && monitorWorkerId}
  <MonitorNewSessionDialog
    workerId={monitorWorkerId}
    workerName={modeWorkers.find((worker) => worker.worker_id === monitorWorkerId)?.name ?? monitorWorkerId}
    recentCwds={monitorRecentCwds}
    onClose={() => (monitorNewOpen = false)}
    onCreated={monitorSessionCreated}
  />
{/if}


{#if endpointsOpen}
  <EndpointDialog onClose={async () => {
    endpointsOpen = false
    try { endpoints = await endpointIpc.list() } catch {}
  }} />
{/if}

{#if renameOpen && $activeTab}
  <RenameDialog
    initial={$activeTab.title}
    onClose={() => (renameOpen = false)}
    onSubmit={async (next) => {
      const id = $activeId
      renameOpen = false
      if (id == null) return
      await renameTabAndSync(id, next)
    }}
  />
{/if}

{#if closeConfirm}
  <ConfirmDialog
    title={tr('tab.closeConfirm.title')}
    message={tr('tab.closeConfirm.message')}
    confirmLabel={tr('tab.closeConfirm.confirm')}
    cancelLabel={tr('tab.closeConfirm.cancel')}
    danger
    onConfirm={confirmCloseTab}
    onClose={cancelCloseTab}
  />
{/if}

{#if $sessionExitRecovery}
  <ConfirmDialog
    title={tr('terminal.exitRecovery.title')}
    message={tr('terminal.exitRecovery.message', { title: $sessionExitRecovery.title })}
    confirmLabel={tr('terminal.exitRecovery.restore')}
    cancelLabel={tr('terminal.exitRecovery.later')}
    onConfirm={restoreExitedSession}
    onClose={deferExitedSession}
  />
{/if}

{#if specopsInitConfirm}
  <ConfirmDialog
    title="Initialize SpecOps workspace"
    message={`The selected folder is not a Git repository:\n\n${specopsInitConfirm.path}\n\nInitialize Git and create the SpecOps workspace files here?`}
    confirmLabel="Initialize"
    cancelLabel="Cancel"
    onConfirm={() => resolveSpecOpsGitInitialization(true)}
    onClose={() => resolveSpecOpsGitInitialization(false)}
  />
{/if}

{#if memoryPanelOpen}
  <MemoryPanel onClose={() => (memoryPanelOpen = false)} />
{/if}

{#if memorySyncOpen}
  <MemorySyncPanel onClose={() => (memorySyncOpen = false)} />
{/if}
{#if pluginPanelOpen}
  <PluginPanel onClose={() => (pluginPanelOpen = false)} />
{/if}

{#if memoryBrowseOpen}
  <MemoryBrowsePanel
    onClose={() => (memoryBrowseOpen = false)}
    defaultScope={memoryScope}
    initialFilter={memoryBrowseFilter ?? undefined}
    onFilterChange={(f) => {
      memoryBrowseFilter = f
      // best-effort 写盘;失败不阻塞 UI
      memoryIpc.browseStateSet(f).catch(() => {})
    }}
  />
{/if}

<!-- M4.2 Memory Prompt 预览 dialog —— 命令面板触发,简单只读展示 + Esc 关 -->
{#if memoryPromptPreviewText !== null}
  <div
    class="prompt-preview-backdrop"
    use:outsidePressClose={{ onClose: () => (memoryPromptPreviewText = null) }}
    role="presentation"
  >
    <div
      class="prompt-preview-dialog"
      role="dialog"
      aria-label={tr('app.memoryPrompt.dialogAria')}
      onclick={(e) => e.stopPropagation()}
      onkeydown={(e) => e.stopPropagation()}
      tabindex="-1"
    >
      <header>
        <strong>{tr('app.memoryPrompt.title')}</strong>
        <span class="meta">
          {#if memoryPromptEnabled}
            <Icon name="check" /> {tr('app.memoryPrompt.enabled')}
          {:else}
            <Icon name="x" /> {tr('app.memoryPrompt.disabled')}
          {/if}
          · {memoryPromptBytes} B · {tr('app.memoryPrompt.nextTabHint')}
        </span>
        <button onclick={() => (memoryPromptPreviewText = null)} aria-label="close">×</button>
      </header>
      <pre class="content">{memoryPromptPreviewText}</pre>
    </div>
  </div>
{/if}

{#if specopsError}
  <div class="specops-error" role="alert">
    <strong>SpecOps could not start</strong>
    <span>{specopsError}</span>
    <button type="button" onclick={() => (specopsError = null)}>Dismiss</button>
  </div>
{/if}

<!-- 全局 toast 通知:固定在右下角,session 退出 / turn_finished 等场景提示 -->
<ToastHost onActivate={handleToastActivate} />

<!-- 文件拖入窗口时的高亮遮罩(覆盖整个窗口:sidebar + 终端 + inspector) -->
{#if dragOver}
  <div class="drag-drop-overlay" aria-hidden="true">
    <span>{tr('app.dragOverlay.hint')}</span>
  </div>
{/if}

<style>
  .startup-overlay {
    position: fixed;
    inset: 0;
    z-index: 3000;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 16px;
    background: var(--bg-base);
    color: var(--fg-secondary);
    font: var(--fw-med) var(--fs-md) var(--font-ui);
    cursor: wait;
  }
  .startup-overlay.failed { cursor: default; }
  .startup-error {
    width: min(420px, calc(100vw - 48px));
    padding: var(--sp-4);
    color: var(--fg-primary);
    background: var(--bg-elevated);
    border: 1px solid var(--bd-default);
    border-radius: var(--rad-lg);
  }
  .startup-error p { color: var(--fg-secondary); overflow-wrap: anywhere; user-select: text; }
  .first-run {
    position: fixed;
    inset: 0;
    z-index: 3000;
    background: var(--bg-base);
  }
  .mode-cover {
    position: fixed;
    inset: 0;
    z-index: 2999;
    display: grid;
    place-items: center;
    background: var(--bg-base);
    cursor: wait;
  }

  .root {
    /* Activity rail (lib/ActivityRail.svelte), full height at the left edge. */
    --rail-w: 52px;
    /* Window chrome: the rail and the 44px title row share one colour; the
       session list and the main area sit in a framed panel below it. */
    --bg-chrome: var(--bg-sidebar);
    --bd-panel: color-mix(in srgb, var(--bd-default) 86%, transparent);
    position: relative;
    display: grid;
    grid-template-columns: var(--rail-w) var(--sidebar-w, 232px) minmax(0, 1fr) var(--inspector-w, 0px);
    /* The second row is a strip of chrome under the panel (see .sidebar-panel). */
    grid-template-rows: minmax(0, 1fr) 4px;
    height: 100vh;
    min-height: 0;
    /* 透明窗口(tauri transparent:true)下,圆角靠 .root 自己画 + overflow 裁切。
       macOS 标准窗口圆角 ~10px。 */
    border-radius: 10px;
    overflow: hidden;
    background: var(--bg-chrome);
    color: var(--fg-primary);
    font-family: var(--font-ui);
    font-size: var(--fs-md);
    /* 左右栏展开/收起:列宽过渡(180ms)给出顺滑的滑入滑出动画 */
    transition: grid-template-columns 180ms cubic-bezier(0.2, 0, 0, 1);
  }

  /* Keep macOS rounding; Windows content meets the native title bar squarely. */
  .root.windows {
    --windows-caption-h: 44px;
    border-top-left-radius: 0;
    border-top-right-radius: 0;
  }
  .root.windows:not(.inspector-open) .main-titlebar { padding-right: 146px; }
  /* The inspector has its own top bar; align it with the main titlebar instead
     of adding a second 44px row. Reserve the native caption buttons on the
     right so inspector actions remain clickable and never sit underneath them. */
  .root.windows :global(.workspace-panel .nav-top),
  .root.windows :global(.worker-panel .nav-top) { padding-right: 146px; }
  .root.windows .sidebar-traffic { padding-left: 8px; }
  .root.windows .main-titlebar.sidebar-hidden { padding-left: 8px; }

  /* ── Noise texture overlay(原 body::after,迁入 .root)──
     z-index 100:在内容之上但低于所有 dialog/overlay(1000+)。 */
  .root::after {
    content: '';
    position: absolute;
    inset: 0;
    z-index: 100;
    pointer-events: none;
    opacity: 0.028;
    background-image: url("data:image/svg+xml,%3Csvg viewBox='0 0 256 256' xmlns='http://www.w3.org/2000/svg'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.85' numOctaves='4' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E");
    background-repeat: repeat;
    background-size: 256px 256px;
  }


  .specops-error {
    position: fixed;
    right: 16px;
    bottom: 42px;
    z-index: 90;
    width: min(440px, calc(100vw - 32px));
    display: grid;
    grid-template-columns: 1fr auto;
    gap: 5px 12px;
    padding: 12px;
    border: 1px solid var(--st-err);
    border-radius: 6px;
    background: var(--bg-elevated);
    box-shadow: var(--sh-lg);
  }
  .specops-error strong { grid-column: 1; color: var(--st-err); }
  .specops-error span { grid-column: 1; color: var(--fg-tertiary); font-size: var(--fs-sm); }
  .specops-error button { grid-column: 2; grid-row: 1 / 3; align-self: center; }
  /* 宽度由 inline style(--inspector-w,拖拽状态)驱动;这里留个兜底默认值 */
  .root.inspector-open { --inspector-w: 420px; }
  /* 拖拽中关掉列宽过渡,避免跟手延迟;禁止选中文本 */
  .root.inspector-resizing {
    transition: none;
    user-select: none;
    cursor: col-resize;
  }
  /* compact 宽度必须 >= 原生红绿灯总宽(titleBarStyle Overlay,约 70px),
     否则红绿灯会溢出 sidebar 压到终端区。 */
  .root.sb-compact { --sidebar-w: 78px; }
  .root.sb-hidden  { --sidebar-w: 0px; }
  /* Extension view (dsh) fills the window and draws its own chrome: room
     for the traffic lights, drag regions and the TUI/dsh switch. */
  .root.ext-immersive {
    transition: none;
    grid-template-columns: 0 0 minmax(0, 1fr) 0;
    grid-template-rows: minmax(0, 1fr) 0;
  }
  .root.ext-immersive > :global(.rail),
  .root.ext-immersive .sidebar,
  .root.ext-immersive .inspector-shell,
  .root.ext-immersive .top-banners,
  .root.ext-immersive .bottom-terminal { display: none; }
  .root.ext-immersive .main-titlebar { display: none; }
  .root.ext-immersive .term-wrapper { padding: 0; bottom: 0; }
  .root.windows.ext-immersive.custom-caption .term-wrapper {
    top: var(--windows-caption-h);
  }
  .windows-caption {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    z-index: 109;
    height: var(--windows-caption-h, 44px);
    display: flex;
    align-items: center;
    box-sizing: border-box;
    padding: 0 146px 0 12px;
    background: var(--bg-chrome);
    border-bottom: 1px solid var(--bd-panel);
    color: var(--fg-primary);
    font-size: var(--fs-sm);
    cursor: default;
    user-select: none;
    -webkit-user-select: none;
    -webkit-app-region: drag;
  }
  .windows-caption strong {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: var(--fw-semi);
  }
  .windows-caption-native {
    top: 0;
    left: env(titlebar-area-x, 0px);
    right: auto;
    width: env(titlebar-area-width, 100%);
    height: env(titlebar-area-height, 32px);
    padding: 0;
    z-index: 108;
    background: transparent;
    border-bottom: 0;
  }
  /* hidden:用列宽→0 收起(不再 display:none),配合 .sidebar overflow:hidden 平滑动画。
     收起后不可交互,且内容不换行抖动。 */
  .root.sb-hidden .sidebar {
    pointer-events: none;
  }
  .sidebar { white-space: nowrap; }

  /* ===== sidebar 顶部红绿灯条 =====
     macOS 标准:traffic 距窗口左缘 ~13px。这条顶栏:红绿灯 | Kill la Code 文字 | + 按钮。
     与右侧标题区顶条同高 → + / 红绿灯 / inspector 开关在同一水平线。
     整条 drag region,内部按钮 no-drag。 */
  /* 系统原生红绿灯(titleBarStyle: Overlay)落在窗口左上角,约占 70px 宽。
     这条顶栏用 padding-left 让位,品牌文字/+ 按钮排在红绿灯右侧。 */
  .sidebar-traffic {
    flex-shrink: 0;
    height: 44px;
    display: flex;
    align-items: center;
    gap: 6px;
    /* The traffic lights start over the rail; leave room for the rest. */
    padding: 0 6px 0 calc(86px - var(--rail-w));
    -webkit-app-region: drag;
    user-select: none;
    -webkit-user-select: none;
  }
  /* + 按钮:无底框,light/dark 都用 token 取色 */
  .sidebar-traffic .icon-btn {
    -webkit-app-region: no-drag;
  }

  /* ===== 浮在终端区顶部的单条标题栏 =====
     不占 grid 行(absolute),不挤压终端,无边框;高度 44px 与左侧红绿灯条一致。
     全平台使用纯色背景,不叠加顶部高光、阴影或下沿渐隐。 */
  .main-titlebar {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    z-index: 5;
    height: 44px;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 0 8px;
    background: var(--bg-chrome);
    -webkit-app-region: drag;
    user-select: none;
    -webkit-user-select: none;
    pointer-events: none; /* 容器本身放行点击给终端;内部交互元素再各自开 auto */
  }
  .main-titlebar[data-tauri-drag-region] { pointer-events: auto; }
  /* hidden 模式:sidebar 收起,原生红绿灯落在这条 titlebar 左上角 → 让出 86px(含绿灯右缘 80 + 6pt 余量) */
  .main-titlebar.sidebar-hidden {
    padding-left: calc(86px - var(--rail-w));
  }
  /* hidden 模式下跟红绿灯同排的 + 按钮 */
  .main-titlebar .hidden-fallback-add {
    flex-shrink: 0;
    -webkit-app-region: no-drag;
    pointer-events: auto;
  }
  .main-title-center {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: baseline;
    justify-content: center;
    gap: 8px;
    color: var(--fg-primary);
    text-align: center;
    -webkit-app-region: drag;
    user-select: none;
    -webkit-user-select: none;
    cursor: default;
  }
  .main-title-center strong {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 12px;
    font-weight: 600;
    user-select: none;
    -webkit-user-select: none;
    cursor: default;
    display: inline-flex;
    align-items: center;
    padding: 3px 8px;
    border-radius: var(--rad-md);
    background: var(--bg-chip);
    border: 1px solid var(--bd-muted);
    text-shadow: 0 1px 1px rgba(0, 0, 0, 0.2);
  }
  .main-title-center span {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--fg-tertiary);
    font-family: var(--font-mono);
    font-size: 10px;
  }
  .titlebar-actions {
    flex-shrink: 0;
    display: inline-flex;
    align-items: center;
    justify-content: flex-end;
    gap: 4px;
    -webkit-app-region: no-drag;
    pointer-events: auto;
  }
  /* inspector 开关:无底框。
     - 关闭态(closed):灰色描边 panel 图标
     - 展开态(.active):accent 色 + 右分区填充图标 + 很淡的 accent 底,明显区分 */
  .titlebar-tool {
    flex-shrink: 0;
    -webkit-app-region: no-drag;
    pointer-events: auto;
    width: 28px;
    height: 28px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: 1px solid transparent;
    border-radius: var(--rad-md);
    background: transparent;
    color: var(--fg-secondary);
    cursor: pointer;
    transition:
      background var(--t-fast),
      border-color var(--t-fast),
      color var(--t-fast);
  }
  .titlebar-tool:hover {
    background: var(--bg-hover);
    border-color: var(--bd-default);
    color: var(--fg-primary);
  }
  .titlebar-tool.active {
    background: var(--acc-soft);
    color: var(--acc);
  }
  .titlebar-tool.active:hover {
    background: color-mix(in srgb, var(--acc) 18%, transparent);
  }

  /* ===== sidebar ===== */
  .sidebar {
    grid-row: 1 / 2;
    grid-column: 2 / 3;
    margin: 0;
    background: transparent;
    border-radius: 0;
    box-shadow: none;
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    min-height: 0;
    user-select: none;
    -webkit-user-select: none;
  }
  /* KODE. HARNESS 品牌标识:放在红绿灯右边、占中间弹性空间,把 + 推到最右 */
  .brand-text {
    flex: 1;
    min-width: 0;
    display: flex;
    align-items: center;
    overflow: hidden;
    color: var(--fg-primary);
    -webkit-app-region: drag;
    user-select: none;
    -webkit-user-select: none;
    cursor: default;
  }
  /* 无底框图标按钮:默认只有图标,hover 时浮出一层很淡的圆形底,light/dark 自适应 */
  .icon-btn {
    background: transparent;
    border: 1px solid transparent;
    color: var(--fg-secondary);
    width: 26px; height: 26px;
    border-radius: var(--rad-md);
    cursor: pointer;
    display: inline-flex; align-items: center; justify-content: center;
    padding: 0;
    transition: background var(--t-fast), color var(--t-fast);
  }
  .icon-btn:hover {
    background: color-mix(in srgb, var(--fg-primary) 8%, transparent);
    color: var(--acc);
  }

  /* The session list's part of the panel: framed all round, its left
     corners rounded where they meet the chrome. */
  .sidebar-panel {
    flex: 1;
    display: flex;
    flex-direction: column;
    min-height: 0;
    background: color-mix(in srgb, var(--bg-sidebar) 55%, var(--bg-base));
    border: 1px solid var(--bd-panel);
  }
  .sidebar-panel, .main-frame {
    border-radius: 12px;
    overflow: hidden;
  }
  .main-frame {
    position: absolute;
    inset: 44px 4px 0 6px;
    border: 1px solid var(--bd-panel);
    background: var(--bg-base);
  }
  .root.ext-immersive .main-frame {
    inset: 0;
    border: none;
    border-radius: 0;
  }
  .tab-list {
    flex: 1;
    overflow-y: auto;
    padding: 6px 7px;
    /* full 模式不常驻预留滚动槽：macOS“始终显示滚动条”会把 stable gutter
       渲染成明显的右侧空带。内容溢出时继续使用全局可见滚动条。 */
    scrollbar-gutter: auto;
    scrollbar-width: thin;
  }
  .tab-list:focus,
  .tab-list:focus-visible {
    /* Scroll container, not a keyboard target: mouse focus must not paint a frame. */
    outline: none;
  }
  .placeholder, .boot-error {
    padding: var(--sp-3);
    color: var(--fg-secondary);
    font-size: var(--fs-sm);
  }
  .boot-error { color: var(--st-err); white-space: pre-wrap; }
  .monitor-session-list {
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .monitor-groups {
    display: flex;
    flex-direction: column;
  }
  .monitor-group {
    display: flex;
    flex-direction: column;
  }
  .monitor-group-header {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    min-width: 0;
    margin: 7px 1px 3px;
    padding: 6px 8px;
    border: 1px solid transparent;
    border-radius: var(--rad-md);
    background: transparent;
    color: var(--fg-secondary);
    font: 600 var(--fs-xs, 11px) var(--font-ui);
    text-align: left;
    cursor: pointer;
  }
  .monitor-group:first-child .monitor-group-header { margin-top: 0; }
  .monitor-group-header:hover {
    border-color: color-mix(in srgb, var(--fg-primary) 7%, transparent);
    background: var(--bg-tab-hover);
    color: var(--fg-primary);
  }
  .monitor-group-chevron {
    display: inline-flex;
    flex-shrink: 0;
    color: var(--fg-tertiary);
  }
  .monitor-group-title {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .monitor-group-name,
  .monitor-group-path {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .monitor-group-name { color: var(--fg-secondary); }
  .monitor-group-path {
    color: var(--fg-tertiary);
    font-size: 10px;
    font-weight: 500;
    line-height: 12px;
  }
  .monitor-group-count {
    flex-shrink: 0;
    min-width: 16px;
    height: 16px;
    padding: 0 5px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--fg-primary) 10%, transparent);
    color: var(--fg-tertiary);
    font: 500 10px/16px var(--font-mono);
    text-align: center;
  }
  .monitor-session-row {
    display: grid;
    grid-template-columns: 8px minmax(0, 1fr);
    gap: 9px;
    align-items: center;
    padding: 8px 9px;
    border-radius: var(--rad-sm);
  }
  .monitor-session-row:hover {
    background: var(--bg-tab-hover);
  }
  .monitor-session-tile { display: none; }
  /* Cmd+B compact sidebar: each monitored session becomes a backend tile like local tabs. */
  .sidebar.compact .monitor-session-row {
    grid-template-columns: 1fr;
    justify-items: center;
    padding: 6px 0;
  }
  .sidebar.compact .monitor-status,
  .sidebar.compact .monitor-session-copy { display: none; }
  .sidebar.compact .monitor-session-tile {
    position: relative;
    display: grid;
    width: 40px;
    height: 40px;
    place-items: center;
    border-radius: 12px;
    background: var(--bg-chip);
  }
  .monitor-tile-dot {
    position: absolute;
    right: -2px;
    bottom: -2px;
    width: 9px;
    height: 9px;
    border: 2px solid var(--bg-sidebar);
    border-radius: 50%;
    background: var(--st-idle);
  }
  .monitor-tile-dot.busy { background: var(--st-busy); }
  .sidebar.compact .placeholder {
    padding: var(--sp-3) 4px;
    font-size: var(--fs-xs);
    text-align: center;
    white-space: normal;
  }
  button.monitor-session-row {
    width: 100%;
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .monitor-session-row.active {
    background: var(--bg-tab-active);
  }
  .monitor-status {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--st-idle);
  }
  .monitor-status.busy {
    background: var(--st-busy);
  }
  .monitor-session-copy {
    min-width: 0;
    display: grid;
    gap: 3px;
  }
  .monitor-session-copy strong,
  .monitor-session-copy small {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .monitor-session-copy strong {
    color: var(--fg-primary);
    font-size: var(--fs-sm);
    font-weight: 600;
  }
  .monitor-session-copy small {
    color: var(--fg-tertiary);
    font-size: 10px;
  }

  /* ===== workspace 分组容器 =====
     .ws-list 是外层 dndzone 容器(workspace 级拖拽);
     .ws-group 是每个 workspace 的整体(header + tabs);
     .ws-grip 是 header 左侧的拖拽手柄视觉线索。 */
  .ws-list { display: flex; flex-direction: column; }
  .ws-group { display: flex; flex-direction: column; }
  .ws-group.dragging {
    opacity: 0.5;
    transform: scale(0.98);
    transition: opacity var(--t-fast), transform var(--t-fast);
  }

  /* ===== workspace 分组 header ===== */
  .ws-group-heading {
    position: relative;
    margin: 8px 1px 3px;
  }
  .ws-group-header {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    padding: 6px 39px 6px 7px;
    margin: 0;
    border: 1px solid transparent;
    border-radius: var(--rad-md);
    background: transparent;
    color: var(--fg-secondary);
    font-size: var(--fs-xs, 11px);
    font-weight: 600;
    text-align: left;
    cursor: grab;
    transition: background var(--t-fast), color var(--t-fast), border-color var(--t-fast);
  }
  .ws-group-header:active { cursor: grabbing; }
  .ws-group-header:hover { background: var(--bg-tab-hover); color: var(--fg-primary); }
  .ws-group-header.remote {
    border-color: color-mix(in srgb, var(--acc) 14%, transparent);
    background: color-mix(in srgb, var(--acc) 4%, transparent);
  }
  .ws-group-header .ws-grip {
    display: inline-flex;
    flex-shrink: 0;
    color: var(--fg-tertiary);
    opacity: 0.4;
    transition: opacity var(--t-fast);
  }
  .ws-group-header:hover .ws-grip { opacity: 1; }
  .ws-group-header .ws-chevron {
    display: inline-flex;
    color: var(--fg-tertiary);
    transition: transform var(--t-fast);
  }
  .ws-group-header .ws-icon {
    position: relative;
    display: inline-flex;
    flex-shrink: 0;
    color: color-mix(in srgb, var(--acc) 70%, var(--fg-secondary));
  }
  .ws-group-header .ws-icon.remote {
    color: color-mix(in srgb, var(--st-info) 82%, var(--fg-secondary));
  }
  .ws-group-header .ws-icon.remote::after {
    content: '';
    position: absolute;
    right: -2px;
    bottom: -1px;
    width: 5px;
    height: 5px;
    border: 1px solid var(--bg-sidebar);
    border-radius: 999px;
    background: color-mix(in srgb, var(--st-info) 92%, var(--acc));
  }
  .ws-group-header .ws-title {
    flex: 1;
    display: flex;
    flex-direction: column;
    min-width: 0;
    gap: 1px;
  }
  .ws-group-header .ws-name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-family: var(--font-ui);
    text-transform: none;
    letter-spacing: 0;
  }
  .ws-group-header .ws-path {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--fg-tertiary);
    font-size: 10px;
    font-weight: 500;
    line-height: 12px;
  }
  .ws-create-session {
    position: absolute;
    right: 7px;
    top: 50%;
    transform: translateY(-50%);
    display: grid;
    place-items: center;
    min-width: 24px;
    height: 24px;
    padding: 0;
    border: 0;
    border-radius: var(--rad-sm);
    background: transparent;
    color: var(--fg-secondary);
    cursor: pointer;
  }
  .ws-create-session > span { grid-area: 1 / 1; }
  .ws-create-icon { display: inline-flex; opacity: 0; }
  .ws-group-heading:hover .ws-create-icon,
  .ws-group-heading:focus-within .ws-create-icon { opacity: 1; }
  .ws-group-heading:hover .ws-count,
  .ws-group-heading:focus-within .ws-count { opacity: 0; }
  .ws-create-session:hover { background: var(--bg-tab-hover); color: var(--fg-primary); }
  .ws-create-session:focus-visible { outline: 2px solid var(--acc); outline-offset: 1px; }
  .ws-create-session:disabled { cursor: wait; opacity: 0.5; }
  @media (hover: none) {
    .ws-create-session .ws-create-icon { opacity: 1; }
    .ws-create-session .ws-count { opacity: 0; }
  }
  .ws-create-session .ws-count {
    flex-shrink: 0;
    min-width: 16px;
    height: 16px;
    padding: 0 5px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--fg-primary) 10%, transparent);
    color: var(--fg-tertiary);
    font-family: var(--font-mono);
    font-size: 10px;
    font-weight: 500;
    line-height: 16px;
    text-align: center;
  }
  .ws-group-tabs {
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  /* compact 多 workspace 组间分隔线:1px 细线 + 左右 margin,不占横向空间。
     参考 VS Code activity bar / Slack sidebar 的组分隔风格。 */
  .ws-group-separator {
    height: 1px;
    margin: 6px 12px;
    background: color-mix(in srgb, var(--fg-primary) 10%, transparent);
    flex-shrink: 0;
  }
  /* 折叠态:chevron 已经在模板里换成 chevron-right,这里不再额外旋转 */

  /* ===== tab item ===== */
  .tab {
    position: relative;
    box-sizing: border-box;
    display: flex;
    align-items: center;
    gap: 6px;
    min-height: 46px;
    padding: 5px 6px;
    margin: 0;
    border: 1px solid transparent;
    border-radius: calc(var(--rad-md) + 2px);
    background: transparent;
    cursor: pointer;
    user-select: none;
    -webkit-user-select: none;
    transition: background var(--t-fast), transform var(--t-fast);
  }
  .tab.status-only {
    gap: 6px;
    padding-block: 5px;
  }
  .tab:hover {
    background: var(--bg-tab-hover);
  }
  .tab.active {
    background: var(--bg-tab-glass);
    backdrop-filter: blur(12px) saturate(120%);
    -webkit-backdrop-filter: blur(12px) saturate(120%);
  }
  .tab:focus-visible { outline: 2px solid var(--acc); outline-offset: -2px; }
  .tab-rail {
    width: 34px;
    flex: 0 0 34px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0;
    padding-top: 0;
  }
  .tab-rail.status-only {
    width: 10px;
    flex: 0 0 10px;
  }

  /* ===== avatar-wrap:头像 + hover 编辑按钮 + 右键 picker 触发点 ===== */
  .avatar-wrap {
    position: relative;
    width: 34px;
    height: 34px;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .avatar-edit-btn {
    position: absolute;
    bottom: -3px;
    right: -3px;
    width: 14px;
    height: 14px;
    border-radius: 50%;
    background: var(--bg-elevated);
    border: 1px solid var(--bd-default);
    color: var(--fg-secondary);
    display: none;
    align-items: center;
    justify-content: center;
    padding: 0;
    cursor: pointer;
    z-index: 3;
    transition: background var(--t-fast), color var(--t-fast), border-color var(--t-fast);
  }
  .avatar-wrap:hover .avatar-edit-btn { display: inline-flex; }
  .avatar-edit-btn:hover {
    background: var(--acc);
    color: var(--bg-elevated);
    border-color: var(--acc);
  }
  /* 拖拽进行中隐藏编辑按钮,避免误触 */
  .tab.dragging .avatar-edit-btn { display: none !important; }

  /* ===== sidebar compact 模式 =====
   * 整侧栏 78px,每个 tab 变成一个垂直 pill tile:
   *   rail(44px tile,backend-tinted 渐变填充 + 大号 icon)
   *   · 序号 chip(浮在右上角)
   *   · attention/unread 标记(角落 ribbon / dot)
   * "full-filled" 设计:icon 不再是 22px 浮在 28px 空圆里,
   * 而是占据 36×36 的彩色 tile,backend 的 tint color 浸满整块。
   */
  .compact-only { display: none; }
  /* compact:窄栏放不下原生红绿灯,这条顶栏只作占位(原生红绿灯由系统画在窗口左上)。
     隐藏 Kill la Code 文字和 + 按钮。 */
  .sidebar.compact .sidebar-traffic {
    justify-content: center;
    gap: 0;
    padding: 0;
  }
  .sidebar.compact .brand-text,
  .sidebar.compact .sidebar-traffic .icon-btn { display: none; }
  /* + 按钮在 compact 下保留(用户仍可新建 tab) */
  .sidebar.compact .tab-list {
    padding: var(--sp-1) 4px;
  }
  .sidebar.compact .ws-group-tabs { gap: 2px; }
  .sidebar.compact .tab {
    flex-direction: column;
    align-items: center;
    gap: 2px;
    padding: 4px 4px;
    margin: 0 2px;
    border-radius: var(--rad-lg);
    /* tile(44) + padding(8) = 52px。idx/badge 直接 overlay 在 tile 上,
       不额外占行。tab 之间只留 2px 间隙。 */
    height: 52px;
  }
  .sidebar.compact .tab.active {
    /* compact 与 full 共用无框的玻璃选中面,头像不再叠加第二层框。 */
    background: var(--bg-tab-glass);
  }
  .sidebar.compact .tab-rail {
    width: 44px;
    flex-basis: auto;
    justify-content: center;
    gap: 0;
    padding-top: 0;
  }
  /* tile 主体始终透明、无框；compact 的选中态只由外层 tab 表达，
     避免 avatar 内外同时出现两层选中框。 */
  .sidebar.compact .avatar-wrap {
    width: 44px;
    height: 44px;
    border-radius: 12px;
    position: relative;
    background: transparent;
    border: 1px solid transparent;
    box-shadow: none;
  }
  .sidebar.compact .avatar-edit-btn {
    width: 14px;
    height: 14px;
    bottom: -4px;
    right: -4px;
  }
  .sidebar.compact .tab.status-only {
    gap: 1px;
    padding: 6px 4px;
  }
  .sidebar.compact .tab-rail.status-only {
    width: 10px;
    flex: 0 0 10px;
  }
  .sidebar.compact .tab-body { display: none; }
  .sidebar.compact .close-btn { display: none; }
  .sidebar.compact .compact-only { display: none; }
  .sidebar.compact .status-dot { margin-top: 0; }
  /* tile-idx:浮在 tile 左下角的小 chip,不挡 icon 中心像素。
     部分 chip 会贴着 tile 边缘,像 iOS app icon 的角标但放在下方。 */
  .sidebar.compact .tile-idx {
    position: absolute;
    left: -3px;
    bottom: -3px;
    font-size: 9px;
    color: var(--fg-secondary);
    font-variant-numeric: tabular-nums;
    font-family: var(--font-mono);
    padding: 0 4px;
    border-radius: 999px;
    background: var(--bg-elevated);
    border: 1px solid var(--bd-default);
    line-height: 1.4;
    min-width: 14px;
    text-align: center;
    z-index: 3;
    pointer-events: none;
    font-weight: var(--fw-med);
  }
  .sidebar.compact .tab.active .tile-idx {
    color: var(--acc);
    font-weight: var(--fw-semi);
    background: var(--bg-base);
    border-color: color-mix(in srgb, var(--acc) 50%, var(--bd-default));
    box-shadow: 0 0 6px color-mix(in srgb, var(--acc) 40%, transparent);
  }
  /* tile-badge:attention/unread 浮在 tile 右上角外侧,极小角标。
     位置和 status-dot 重叠:但有 badge 时下方 :has() 规则会隐藏
     status-dot(badge 已表达 attention/unread,冗余),所以不冲突。 */
  .sidebar.compact .tile-badge {
    position: absolute;
    right: -2px;
    top: -2px;
    width: 11px;
    height: 11px;
    border-radius: 50%;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 7.5px;
    font-weight: var(--fw-semi);
    color: var(--fg-on-accent);
    border: 1px solid var(--bg-sidebar);
    z-index: 3;
    pointer-events: none;
    line-height: 1;
  }
  .sidebar.compact .tile-badge.attention-ask {
    background: var(--st-warn);
    box-shadow: 0 0 8px color-mix(in srgb, var(--st-warn) 70%, transparent);
  }
  .sidebar.compact .tile-badge.attention-plan {
    background: var(--st-busy);
    box-shadow: 0 0 8px color-mix(in srgb, var(--st-busy) 70%, transparent);
  }
  .sidebar.compact .tile-badge.unread {
    background: var(--acc);
    box-shadow: 0 0 6px color-mix(in srgb, var(--acc) 60%, transparent);
  }
  /* status-dot:AvatarSprite 内部的 .fallback-status 在 compact 模式下
     只显示 busy/attention/exited，idle 保持干净。但当 tile-badge 存在时，
     badge 已表达该状态,status-dot 冗余,用 :has() 隐藏避免重叠。
     :has() 在 Safari 15.4+ / Chrome 105+ 支持,Tauri WebView 都满足。 */
  .sidebar.compact .avatar-wrap :global(.fallback-status) {
    z-index: 2;
  }
  .sidebar.compact .avatar-wrap:has(.tile-badge) :global(.fallback-status) {
    display: none;
  }

  .status-dot {
    width: 8px; height: 8px; border-radius: 50%;
    flex-shrink: 0;
  }
  .dot-starting  { background: var(--fg-tertiary); }
  .dot-idle      { background: var(--st-idle); }
  .dot-busy      { background: var(--st-busy); animation: pulse 1.4s ease-in-out 2; }
  /* attention dot:默认配色按 ask(警示黄);plan 通过 .tab[data-attention="plan"]
   * 复合选择器覆盖成火焰橙。这样不用改 statusLabel 的返回类型。 */
  .dot-attention {
    background: var(--st-warn);
    box-shadow: 0 0 0 0 rgba(230, 180, 80, 0.75);
    animation: dot-attention-pulse 1.1s ease-in-out 2;
  }
  .tab[data-attention="plan"] .dot-attention {
    background: var(--st-busy);
    box-shadow: 0 0 0 0 rgba(230, 180, 80, 0.75);
    animation: dot-attention-pulse-plan 1.1s ease-in-out 2;
  }
  .dot-exited    { background: var(--fg-tertiary); opacity: 0.5; }
  /* 旧的 ok/err alias:保留,避免别处误用 */
  .dot-ok        { background: var(--st-ok); }
  .dot-err       { background: var(--st-err); }
  @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.5; } }
  @keyframes dot-attention-pulse {
    0%, 100% {
      transform: scale(1);
      box-shadow: 0 0 0 0 rgba(230, 180, 80, 0.75);
    }
    50% {
      transform: scale(1.18);
      box-shadow: 0 0 0 5px rgba(230, 180, 80, 0);
    }
  }
  @keyframes dot-attention-pulse-plan {
    0%, 100% {
      transform: scale(1);
      box-shadow: 0 0 0 0 rgba(230, 180, 80, 0.75);
    }
    50% {
      transform: scale(1.18);
      box-shadow: 0 0 0 5px rgba(230, 180, 80, 0);
    }
  }

  .tab-body {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    justify-content: center; /* 46px 整体行高内对齐 34px avatar 与两行信息 */
    gap: 0;
  }
  /* Reserve the trailing controls only while they are visible. */
  .tab:hover .tab-body, .tab:has(.more-btn[aria-expanded="true"]) .tab-body { padding-right: 56px; }
  .tab-title-row {
    display: flex;
    align-items: center;
    gap: var(--sp-1);
    line-height: 1.25;
    min-height: 16px;
  }
  .tab-title {
    font-size: var(--fs-md);
    color: var(--fg-primary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    flex: 1;
    min-width: 0;
    font-weight: var(--fw-med);
    user-select: none;
    -webkit-user-select: none;
    cursor: default;
  }
  .unread-dot {
    width: 6px; height: 6px; border-radius: 50%;
    background: var(--st-accent);
    flex-shrink: 0;
  }

  .attention-badge {
    flex-shrink: 0;
    width: 14px; height: 14px;
    border-radius: 50%;
    color: #18140A;
    font-size: 10px;
    font-weight: 700;
    line-height: 14px;
    text-align: center;
    animation: badge-pulse 1.1s ease-in-out 2;
  }
  .attention-ask  { background: var(--st-warn); }
  .attention-plan { background: var(--st-busy); }
  @keyframes badge-pulse {
    0%, 100% { transform: scale(1);   box-shadow: 0 0 0 0 rgba(230, 180, 80, 0.58); }
    50%      { transform: scale(1.18); box-shadow: 0 0 0 5px rgba(230, 180, 80, 0); }
  }
  .tab[data-attention="plan"] .attention-badge {
    animation: badge-pulse-plan 1.1s ease-in-out 2;
  }
  @keyframes badge-pulse-plan {
    0%, 100% { transform: scale(1);   box-shadow: 0 0 0 0 rgba(230, 180, 80, 0.58); }
    50%      { transform: scale(1.18); box-shadow: 0 0 0 5px rgba(230, 180, 80, 0); }
  }
  /* 尊重用户偏好:Reduce Motion → 关闭角标动画。 */
  @media (prefers-reduced-motion: reduce) {
    .attention-badge {
      animation: none;
    }
  }

  /* chips / meta row(原 tab-chips + tab-ctx 合并成一行) */
  .tab-meta {
    display: flex;
    align-items: center;
    gap: 5px;
    margin-top: 0;
    flex-wrap: nowrap;
    overflow: hidden;
  }
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 1px 6px;
    border-radius: 999px;
    font-size: 10.5px;
    font-family: var(--font-mono);
    line-height: 1.4;
    white-space: nowrap;
    border: 1px solid transparent;
  }
  .chip-codebuddy { background: rgba(138, 180, 248, 0.12); color: var(--acc); border-color: rgba(138, 180, 248, 0.25); }
  .chip-claude    { background: rgba(230, 180, 80, 0.12); color: var(--st-warn); border-color: rgba(230, 180, 80, 0.25); }
  .chip-other     { background: var(--bg-tab-hover); color: var(--fg-secondary); border-color: var(--bd-default); }
  .chip-model {
    background: color-mix(in srgb, var(--st-info) 7%, transparent);
    color: color-mix(in srgb, var(--st-info) 82%, var(--fg-secondary));
    border-color: transparent;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  /* 自定义 avatar 时只显示 backend icon(无文案),作为 chip 的轻量视觉锚点 */
  .chip-backend-icon {
    background: transparent;
    border: none;
    padding: 0;
    width: 14px;
    height: 14px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  /* tokens chip:扁平无背景,信息密度优先 */
  .chip-tokens {
    background: transparent;
    color: var(--fg-tertiary);
    font-size: 9.5px;
    padding: 0 4px;
    border: none;
    font-variant-numeric: tabular-nums;
    margin-left: auto;
    flex-shrink: 0;
  }
  .exited-tag { color: var(--st-warn); margin-left: auto; font-size: var(--fs-xs); }

  .close-btn {
    position: absolute;
    right: 6px;
    top: 0;
    bottom: 0;
    margin: auto 0;
    width: 18px;
    height: 18px;
    padding: 0;
    border: none;
    background: transparent;
    color: var(--fg-secondary);
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    opacity: 0;
    transform: translateX(2px);
    transition: opacity var(--t-fast), transform var(--t-fast);
    z-index: 3;
  }
  /* 只在 hover tab 时显示;active 不显示(用户已聚焦此 tab,关 tab 不是高频操作) */
  .tab:hover .close-btn {
    opacity: 1;
    transform: translateX(0);
  }
  /* X 内嵌按钮:方形圆角小底块,hover 时红底反色 */
  .close-btn :global(svg) {
    width: 18px;
    height: 18px;
    padding: 3px;
    box-sizing: border-box;
    border-radius: var(--rad-sm);
    background: transparent;
    transition: background var(--t-fast), color var(--t-fast);
  }
  .close-btn:hover :global(svg) {
    background: var(--st-err);
    color: var(--fg-on-accent);
  }

  .more-btn {
    position: absolute;
    right: 36px;
    top: 0;
    bottom: 0;
    width: 28px;
    padding: 0;
    border: none;
    background: transparent;
    color: var(--fg-secondary);
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    opacity: 0;
    transform: translateX(2px);
    transition: opacity var(--t-fast), transform var(--t-fast), color var(--t-fast);
    z-index: 5;
    pointer-events: auto;
  }
  /* 跟 close 一样:仅 hover 当前 tab 时显示;active tab 不常驻显示 */
  .tab:hover .more-btn {
    opacity: 1;
    transform: translateX(0);
  }
  .tab.dragging .more-btn { pointer-events: none; }
  .more-btn :global(svg) {
    width: 18px;
    height: 18px;
    padding: 3px;
    box-sizing: border-box;
    border-radius: var(--rad-sm);
    transition: background var(--t-fast), color var(--t-fast), transform var(--t-fast);
  }
  .more-btn:hover :global(svg),
  .more-btn[aria-expanded="true"] :global(svg) {
    background: color-mix(in srgb, var(--acc) 18%, transparent);
    color: var(--fg-primary);
    transform: translateY(-1px);
  }
  /* 菜单展开时锁定 ⋯ 可见,否则鼠标移到菜单时按钮会消失 */
  .more-btn[aria-expanded="true"] { opacity: 1; transform: translateX(0); }

  /* compact 模式 ⋯ 隐藏,由右键 contextmenu 入口替代(见 .tab oncontextmenu) */
  .sidebar.compact .more-btn { display: none; }

  .tab-menu {
    /* position/top/right 由 inline style(menuStyle)控制,用 position:fixed
       让菜单逃出 .tab-list 的 overflow:auto 裁切。这里只留视觉样式。 */
    z-index: 60;
    min-width: 168px;
    padding: 6px;
    overflow: visible;
    border: 1px solid var(--bd-default);
    border-radius: 11px;
    background: color-mix(in srgb, var(--bg-dialog) 90%, transparent);
    box-shadow:
      0 18px 42px rgba(0, 0, 0, 0.38),
      0 4px 14px rgba(0, 0, 0, 0.28),
      inset 0 1px 0 rgba(255, 255, 255, 0.06);
    backdrop-filter: blur(18px) saturate(120%);
    animation: tab-menu-in 120ms ease-out;
  }
  .tab-menu button {
    display: flex;
    align-items: center;
    gap: 9px;
    width: 100%;
    min-height: 32px;
    padding: 7px 9px;
    background: transparent;
    border: 1px solid transparent;
    color: var(--fg-secondary);
    border-radius: var(--rad-md);
    cursor: pointer;
    font-size: 12px;
    font-weight: var(--fw-med);
    letter-spacing: 0.01em;
    text-align: left;
    transition: background var(--t-fast), color var(--t-fast), border-color var(--t-fast), transform var(--t-fast);
  }
  .tab-menu button :global(svg) {
    width: 20px;
    height: 20px;
    padding: 4px;
    box-sizing: border-box;
    border-radius: var(--rad-sm);
    background: color-mix(in srgb, var(--fg-secondary) 10%, transparent);
    color: var(--fg-secondary);
  }
  .tab-menu button:hover {
    background: color-mix(in srgb, var(--acc) 13%, transparent);
    border-color: color-mix(in srgb, var(--acc) 22%, transparent);
    color: var(--fg-primary);
    transform: translateX(1px);
  }
  .tab-menu button:hover :global(svg) {
    background: color-mix(in srgb, var(--acc) 22%, transparent);
    color: var(--fg-primary);
  }
  .tab-menu button.danger:hover {
    background: color-mix(in srgb, var(--st-err) 16%, transparent);
    border-color: color-mix(in srgb, var(--st-err) 32%, transparent);
    color: var(--st-err);
  }
  .tab-menu button.danger:hover :global(svg) {
    background: color-mix(in srgb, var(--st-err) 24%, transparent);
    color: var(--st-err);
  }
  .menu-sep {
    height: 1px;
    background: linear-gradient(
      to right,
      transparent,
      color-mix(in srgb, var(--fg-secondary) 18%, transparent),
      transparent
    );
    margin: 5px 6px;
  }
  @keyframes tab-menu-in {
    from { opacity: 0; transform: translateY(-4px) scale(0.98); }
    to { opacity: 1; transform: translateY(0) scale(1); }
  }

  /* ===== 行内 rename input ===== */
  .tab-title-input {
    flex: 1;
    min-width: 0;
    background: transparent;
    border: none;
    outline: none;
    color: var(--fg-primary);
    font: inherit;
    border-bottom: 1px solid var(--acc);
    padding: 0 2px;
    user-select: text;
    -webkit-user-select: text;
  }

  /* ===== dnd 拖拽态 ===== */
  .tab.dragging { opacity: 0.4; }

  /* ===== 长按闸门态(longpress_gate action 加的 class) =====
     .longpress-arming:按下未到 600ms,轻微缩起提示「正在识别长按」
     .longpress-armed :长按到时,dndzone 已接管,变 grab + 抬起 */
  .tab.longpress-arming {
    transform: scale(0.98);
    box-shadow: 0 0 0 1px var(--acc) inset;
  }
  .tab.longpress-armed {
    cursor: grabbing !important;
    transform: scale(1.02);
    box-shadow: var(--shadow-md, 0 4px 12px rgba(0,0,0,0.25));
  }

  /* ===== main 区 ===== */
  .main {
    position: relative;
    grid-row: 1 / 2;
    grid-column: 3 / 4;
    overflow: hidden;
    min-height: 0;
    background: var(--bg-chrome);
    box-shadow: none;
    /*
     * 终端列建立独立 stacking context:
     * `.root::before`(网格 z-index:0)/ `.root::after`(噪声 z-index:100)
     * 都挂在 .root 上,会渗进终端区域 —— dark 模式下 2% 绿网格在近黑底色上肉眼可辨。
     * `isolation: isolate` 让 .main 成为新 stacking context 的根,其内部 z-index
     * 与 .root 的装饰层不再同栈;.main 的不透明 var(--bg-base) 背景把网格盖死。
     * 同时显式 z-index:1 确保 .main 整体压在 .root::before(z-index:0)之上。
     * sidebar / inspector 仍在 .root 栈内,装饰层照常保留(符合设计意图)。
     */
    isolation: isolate;
    z-index: 1;
  }
  /* 文件拖入窗口时,终端区亮一条虚线边框 + 轻微高亮,提示可放。 */
  .main.drag-over::after {
    content: '';
    position: absolute;
    inset: 8px;
    border: 2px dashed var(--acc);
    border-radius: var(--rad-lg);
    background: color-mix(in srgb, var(--acc) 8%, transparent);
    pointer-events: none;
    z-index: 9999;
  }
  /* 拖拽中覆盖终端区:捕获 drop,防止 xterm 消费事件 */
  .drag-overlay {
    position: absolute;
    inset: 0;
    z-index: 10000;
    cursor: copy;
  }
  .drag-drop-overlay {
    position: fixed;
    inset: 0;
    z-index: 10001;
    display: grid;
    place-items: center;
    border: 2px dashed var(--acc);
    background: color-mix(in srgb, var(--acc) 9%, transparent);
    color: var(--fg-primary);
    font: var(--fw-med) var(--fs-md) var(--font-ui);
    pointer-events: none;
  }
  .inspector-shell {
    position: relative;
    grid-row: 1 / 2;
    grid-column: 4 / 5;
    min-width: 0;
    min-height: 0;
    padding: 0;
    background: var(--bg-sidebar);
    border-left: 1px solid color-mix(in srgb, var(--bd-default) 86%, transparent);
    /* 常驻渲染:关闭时列宽→0,这里裁掉内容,避免内容溢出到主区 */
    overflow: hidden;
    transition: border-left-color 180ms ease;
    display: flex;
    flex-direction: column;
  }
  .inspector-shell:not(.open) {
    border-left-color: transparent;
    pointer-events: none;
  }
  .inspector-content {
    flex: 1 1 auto;
    min-height: 0;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .inspector-workspace {
    flex: 1 1 auto;
    min-height: 0;
    overflow: hidden;
  }
  .terminal-resizer {
    flex: 0 0 6px;
    cursor: row-resize;
    -webkit-app-region: no-drag;
    background: transparent;
    border-top: 1px solid color-mix(in srgb, var(--fg-primary) 8%, transparent);
    position: relative;
    transition: background var(--t-fast);
  }
  .terminal-resizer:hover {
    background: color-mix(in srgb, var(--acc) 12%, transparent);
  }
  /* 底部停靠:浮在对话区底部,.term-wrapper 通过 --bottom-terminal-h 让出同等高度 */
  .bottom-terminal {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    z-index: 2;
    display: flex;
    flex-direction: column;
    min-height: 0;
    background: var(--bg-base);
  }
  .bottom-terminal-body {
    flex: 1 1 auto;
    min-height: 0;
    overflow: hidden;
  }
  .inspector-terminal {
    flex: 0 0 auto;
    min-height: 0;
    overflow: hidden;
    border-top: 1px solid color-mix(in srgb, var(--bd-default) 60%, transparent);
  }
  /* 左缘拖拽把手:6px 宽的命中区,hover/拖拽时高亮一条竖线 */
  .inspector-resizer {
    position: absolute;
    top: 0;
    bottom: 0;
    left: 0;
    width: 6px;
    z-index: 10;
    cursor: col-resize;
    -webkit-app-region: no-drag;
    background: transparent;
    transition: background var(--t-fast);
  }
  .inspector-resizer::before {
    content: '';
    position: absolute;
    top: 0;
    bottom: 0;
    left: 0;
    width: 1px;
    background: transparent;
    transition: background var(--t-fast);
  }
  .inspector-resizer:hover::before,
  .root.inspector-resizing .inspector-resizer::before {
    background: var(--acc);
  }
  .root.inspector-resizing .inspector-resizer { background: color-mix(in srgb, var(--acc) 10%, transparent); }
  .term-wrapper {
    position: absolute;
    inset: 0;
    bottom: var(--bottom-terminal-h, 0px);
    /*
     * 左侧留白:终端内容与 sidebar 分隔线之间留一点呼吸空间,
     * 避免首列字符紧贴边界。padding 而非 margin —— xterm 的 .term-host
     * width:100% 会自动缩到 padding-box 内,FitAddon 据此重算 cols,
     * ResizeObserver 也会在 padding 变化时触发 scheduleResize。
     */
    padding-left: var(--sp-2);
    padding-top: var(--sp-2);
    /*
     * 不用 display:none 隐藏 inactive tab —— display:none 期间容器
     * offsetWidth/Height = 0,xterm 在该容器里 mount 时:
     *   - 内部 RenderService 初始尺寸记 0
     *   - Viewport.syncScrollArea() 把 _lastRecordedViewportHeight / scroll-area
     *     style.height 都写成 0
     * 之后切回时,xterm 内部各种 short-circuit(buffer 长度 / viewport 高度 /
     * cell 高度三者只要等于上次记录就直接 return)会让 scroll-area 永远停在
     * 0px,**滚动条不存在**(scrollbar 由 scroll-area.style.height 撑出)。
     *
     * 改用 visibility:hidden + pointer-events:none + z-index:0 隐藏:
     *   - 容器保持真实 layout 尺寸,xterm mount/refresh 时拿到的都是正确的几何值
     *   - active tab 走 visibility:visible + z-index:1,叠在最上面接管输入
     *   - 视觉上等价于切换可见性,且不会触发 xterm 的"零尺寸"边界 case
     */
    visibility: hidden;
    pointer-events: none;
    z-index: 0;
    /* 隐藏的 wrapper 也要 fade out,避免叠层时一闪 */
    opacity: 0;
    transition: opacity var(--t-fast) ease;
  }
  .parked-session,
  .cold-session {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: var(--sp-3);
    padding: var(--sp-4);
    color: var(--fg-secondary);
    font-size: var(--fs-sm);
    text-align: center;
  }
  .parked-session pre {
    max-width: min(640px, 90%);
    max-height: 40%;
    overflow: auto;
    margin: 0;
    padding: var(--sp-3);
    border-radius: var(--rad-md);
    background: var(--bg-pre);
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    white-space: pre-wrap;
  }
  .parked-spinner {
    width: 18px;
    height: 18px;
    border: 2px solid var(--bd-default);
    border-top-color: var(--acc);
    border-radius: 50%;
    animation: parked-spin 0.9s linear infinite;
  }
  @keyframes parked-spin {
    to {
      transform: rotate(360deg);
    }
  }
  .term-wrapper.visible {
    visibility: visible;
    pointer-events: auto;
    z-index: 1;
    opacity: 1;
  }

  .main-error {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    padding: var(--sp-3) var(--sp-4);
    color: var(--fg-secondary);
    background: color-mix(in srgb, var(--st-warn) 8%, var(--bg-base));
    border-bottom: 1px solid color-mix(in srgb, var(--st-warn) 28%, transparent);
    font-size: var(--fs-sm);
  }
  .main-error strong { color: var(--st-warn); }
  .main-error span { flex: 1; }

  /* paths banner 浮层模式(有 tab 时)— 不挡住 term 太多 */
  .paths-floating {
    position: absolute;
    top: 0; left: 0; right: 0;
    z-index: 6;
    pointer-events: auto;
  }
  /* 标题栏下方的交互/状态提示。子项在普通流中纵向堆叠，避免 memory 配置
   * 横幅与 Awaiting answer/plan 同时出现时彼此遮住。 */
  .top-banners {
    position: absolute;
    top: 0; left: 0; right: 0;
    z-index: 6;
    pointer-events: none;
  }
  /* M4.1 memory MCP 横幅可交互，必须退出 Tauri 原生拖拽命中区。 */
  .memory-mcp-floating {
    pointer-events: auto;
    -webkit-app-region: no-drag;
  }

  /* === main 顶部 attention banner ===
   * 当前 active tab 的 prompt 还没解除 → 顶部条带提示用户在终端里回应。
   * 浮在 term-wrapper 之上(absolute + 高 z-index),不抢终端尺寸。
   * 透明度 0.9 让文字清晰易读;sidebar 上的 tab 提示动效仍是主要视觉焦点
   * (因为它在闪、banner 不闪),banner 只补充说明位置(在终端里回应)。
   */
  .attention-banner {
    position: relative;
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    padding: 6px var(--sp-3);
    border-bottom: 1px solid;
    font-size: var(--fs-sm);
    opacity: 1;
    pointer-events: none;
    animation: attention-slide-down 220ms ease-out;
  }
  .attention-banner-ask {
    background: color-mix(in srgb, var(--st-warn) 92%, var(--bg-base));
    color: #18140A;
    border-bottom-color: color-mix(in srgb, var(--st-warn) 60%, var(--bd-default));
  }
  .attention-banner-plan {
    background: color-mix(in srgb, var(--st-busy) 92%, var(--bg-base));
    color: #18140A;
    border-bottom-color: color-mix(in srgb, var(--st-busy) 60%, var(--bd-default));
  }
  .attention-banner-icon {
    flex-shrink: 0;
    width: 16px; height: 16px;
    border-radius: 50%;
    color: #fff;
    text-align: center;
    line-height: 16px;
    font-weight: 700;
    font-size: 10px;
    /* 不带 pulse — sidebar 已经在闪了,这里再闪是噪声 */
  }
  .attention-banner-ask  .attention-banner-icon { background: #5B3E03; }
  .attention-banner-plan .attention-banner-icon { background: #5B3E03; }
  .attention-banner-text {
    display: flex;
    flex-direction: row;
    align-items: baseline;
    gap: 6px;
    line-height: 1.25;
    min-width: 0;
  }
  .attention-banner-text strong { font-weight: 600; font-size: 11px; }
  .attention-banner-text span { font-size: 10px; opacity: 0.85; }
  @keyframes attention-slide-down {
    from { transform: translateY(-100%); opacity: 0; }
    to   { transform: translateY(0);     opacity: 1; }
  }
  @media (prefers-reduced-motion: reduce) {
    .attention-banner { animation: none; }
  }

  .btn-primary, .btn-ghost {
    padding: 8px 16px;
    border-radius: var(--rad-lg);
    border: 1px solid var(--bd-default);
    font-size: var(--fs-md);
    cursor: pointer;
    transition: background var(--t-fast), border-color var(--t-fast);
  }
  .btn-primary {
    background: var(--action);
    color: var(--fg-on-accent);
    border-color: var(--acc);
    font-weight: var(--fw-semi);
  }
  .btn-primary:hover { filter: brightness(1.1); }
  .btn-ghost {
    background: transparent;
    color: var(--fg-secondary);
  }
  .btn-ghost:hover {
    background: var(--bg-tab-hover);
    color: var(--fg-primary);
  }

  /* M4.2 prompt preview dialog —— 简单 modal,无依赖 */
  .prompt-preview-backdrop {
    position: fixed;
    inset: 0;
    background: var(--bg-modal-backdrop);
    backdrop-filter: var(--blur-modal);
    -webkit-backdrop-filter: var(--blur-modal);
    z-index: 200;
    display: grid;
    place-items: center;
    padding: 32px;
  }
  .prompt-preview-dialog {
    width: min(820px, 100%);
    max-height: 80vh;
    background: var(--bg-elevated);
    border: 1px solid var(--bd-default);
    border-radius: var(--rad-xl);
    box-shadow: var(--sh-modal);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .prompt-preview-dialog header {
    flex: none;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 10px 14px;
    border-bottom: 1px solid var(--bd-default);
    background: var(--bg-input);
  }
  .prompt-preview-dialog header strong {
    color: var(--fg-primary);
    font-size: 13px;
  }
  .prompt-preview-dialog header .meta {
    flex: 1;
    color: var(--fg-tertiary);
    font-size: 11.5px;
  }
  .prompt-preview-dialog header button {
    width: 24px;
    height: 24px;
    border: none;
    background: transparent;
    color: var(--fg-tertiary);
    font-size: 18px;
    line-height: 1;
    cursor: pointer;
    border-radius: 4px;
  }
  .prompt-preview-dialog header button:hover {
    background: var(--bg-tab-hover);
    color: var(--fg-primary);
  }
  .prompt-preview-dialog .content {
    flex: 1 1 auto;
    min-height: 0;
    margin: 0;
    padding: 14px 16px;
    overflow: auto;
    font-family: var(--font-mono, ui-monospace, SFMono-Regular, monospace);
    font-size: 12px;
    line-height: 1.55;
    color: var(--fg-primary);
    white-space: pre-wrap;
    word-break: break-word;
  }

  .scene-bg-backdrop {
    position: absolute;
    inset: 0;
    background-size: cover;
    background-position: center;
    opacity: 0.16;
    filter: saturate(1.05);
    pointer-events: none;
    z-index: 0;
  }
  .scene-bg-scrim {
    position: absolute;
    inset: 0;
    background: linear-gradient(
      180deg,
      color-mix(in srgb, var(--bg-base) 76%, transparent) 0%,
      color-mix(in srgb, var(--bg-base) 88%, transparent) 100%
    );
    pointer-events: none;
    z-index: 0;
  }

  @media (forced-colors: active) {
    .tab { border-color: ButtonBorder; }
    .tab.active {
      border-color: Highlight;
      background: Highlight;
      color: HighlightText;
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
    }
    .tab.active .tab-title { color: HighlightText; }
    .sidebar.compact .tab.active { background: Highlight; }
    .tab:focus-visible { outline-color: Highlight; }
  }
</style>
