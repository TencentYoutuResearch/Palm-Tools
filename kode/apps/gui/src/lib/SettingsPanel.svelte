<script lang="ts" module>
  export type Tab =
    | 'account'
    | 'relay'
    | 'remote'
    | 'integrations'
    | 'lifecycle'
    | 'backends'
    | 'mode'
    | 'plugins'
    | 'extensions'
    | 'memory'
    | 'terminal'
    | 'capture'
    | 'diagnostics'
    | 'language'
    | 'updates'
</script>

<script lang="ts">
  /**
   * SettingsPanel.svelte —— 统一设置面板(2026-06,重做)。
   *
   * 分栏布局:左侧导航(Backends / Memory),右侧内容。把 backend 的
   * 开关 / 增删改 / PATH 探测全部整合进来,**不再跳二级 BackendManagePanel**——
   * 编辑表单 inline 展开,解决「编辑框跑到底部」的问题。
   *
   * enabled 实时性:后端 list_all_backends 读 config.toml 真实 enabled,
   * 开关 / 探测落地写盘后当前进程立刻反映;已 spawn 的 tab 不受影响,
   * BackendChooser 下次打开即生效。
   */
  import { onMount, onDestroy, tick } from 'svelte'
  import { ipc, backendAdminIpc, memoryMcpIpc } from './ipc'
  import type {
    BackendListItem,
    BackendCatalogEntry,
    BackendSaveRequest,
    MemoryMcpCheckResult,
    LocaleMode,
  } from './ipc'
  import type { UiMode } from './startup_mode'
  import type { UnlistenFn } from './host_bridge.ts'
  import ExtensionsSettings from './ExtensionsSettings.svelte'
  import BackendIcon from './BackendIcon.svelte'
  import BackendAddPicker from './BackendAddPicker.svelte'
  import ConfirmDialog from './ConfirmDialog.svelte'
  import DiagnosticsSettings from './DiagnosticsSettings.svelte'
  import UpdateSettings from './UpdateSettings.svelte'
  import IntegrationSettings from './IntegrationSettings.svelte'
  import SessionLifecyclePanel from './SessionLifecyclePanel.svelte'
  import { currentLocale, systemLanguageLabel, t } from './i18n'
  import {
    SCREENSHOT_MODE_OPTIONS,
    SCREENSHOT_SHORTCUT_OPTIONS,
    loadScreenshotSettings,
    saveScreenshotSettings,
    type ScreenshotMode,
    type ScreenshotShortcut,
  } from './screenshot_settings'
  import {
    TERMINAL_FONT_PRESETS,
    TERMINAL_FONT_SIZE_MAX,
    TERMINAL_FONT_SIZE_MIN,
    loadTerminalAppearance,
    saveTerminalAppearance,
    type TerminalAppearance,
    type TerminalTarget,
    type TerminalThemeMode,
  } from './terminal_settings'
  import { outsidePressClose } from './outside_close'
  import {
    advanceInlineDeleteConfirm,
    cancelInlineDeleteConfirm,
    reconcileInlineDeleteConfirm,
  } from './backend_delete_confirm'
  import Icon from './Icon.svelte'
  import AccountPane from './AccountPane.svelte'
  import PairingDialog from './PairingDialog.svelte'
  import EndpointDialog from './EndpointDialog.svelte'

  type Props = {
    onClose: () => void
    mode: UiMode
    dshIssue: string
    onSwitchMode: (mode: UiMode) => void
    initialTab?: Tab
    /** A drawer or dialog is open above Settings; it owns Escape. */
    childOpen?: boolean
    onOpenMemorySync: () => void
    onOpenMemoryReview: () => void
    onOpenMemoryBrowse: () => void
    onOpenDeploy: () => void
    onEndpointsChanged: () => void
    onAccountChanged: () => void
    onOpenPlugins: () => void
    onTakeScreenshot: () => void | Promise<void>
    locale: LocaleMode
    onLocaleChange: (locale: LocaleMode) => void
  }
  let {
    onClose,
    mode,
    dshIssue,
    onSwitchMode,
    initialTab = 'backends',
    childOpen = false,
    onOpenMemorySync,
    onOpenMemoryReview,
    onOpenMemoryBrowse,
    onOpenDeploy,
    onEndpointsChanged,
    onAccountChanged,
    onOpenPlugins,
    onTakeScreenshot,
    locale,
    onLocaleChange,
  }: Props = $props()

  // svelte-ignore state_referenced_locally
  let tab: Tab = $state(initialTab)

  let backends: BackendListItem[] = $state([])
  /** 全部已知 CLI(含未配置/未安装),列表据此补齐并决定开启时是否先安装。 */
  let catalog: BackendCatalogEntry[] = $state([])
  let mcp: MemoryMcpCheckResult | null = $state(null)
  let busy = $state(false)
  let err: string | null = $state(null)
  let toast: string | null = $state(null)
  let toastTimer: ReturnType<typeof setTimeout> | null = null
  let unlistens: UnlistenFn[] = []

  /** inline 编辑表单。null = 不在编辑。 */
  let editing: BackendSaveRequest | null = $state(null)
  let agentArgsText = $state('[]')
  /** 正在编辑的是否为「新增」(决定 key 输入框是否可改)。 */
  let isNew = $state(false)
  /** Add 选择器:探测 → 安装 → 配置。addKey = 从列表「安装」直达的 backend。 */
  let adding = $state(false)
  let addKey: string | null = $state(null)
  let addLocked = $state(false)
  /** 列表内开关触发的安装/配置:确认中 / 进行中的 backend 与实时日志。 */
  let confirmInstall: BackendCatalogEntry | null = $state(null)
  /** inline 删除二次确认目标 backend key（替代原生 confirm，WKWebView 下无反应）。 */
  let confirmDeleteKey: string | null = $state(null)
  let installing: string | null = $state(null)
  let installLog: string[] = $state([])
  let installLogEl: HTMLPreElement | undefined = $state()

  let memoryPromptEnabled = $state(true)
  let ptyAppearance = $state<TerminalAppearance>(loadTerminalAppearance('pty'))
  let shellAppearance = $state<TerminalAppearance>(loadTerminalAppearance('shell'))
  const initialScreenshotSettings = loadScreenshotSettings()
  let screenshotShortcut = $state<ScreenshotShortcut>(initialScreenshotSettings.shortcut)
  let screenshotMode = $state<ScreenshotMode>(initialScreenshotSettings.mode)

  function showToast(msg: string) {
    toast = msg
    if (toastTimer) clearTimeout(toastTimer)
    toastTimer = setTimeout(() => { toast = null }, 2800)
  }

  async function refreshBackends() {
    try {
      const [bs, cat, m] = await Promise.all([
        ipc.listAllBackends(),
        // 老后台服务没有 backend_catalog:退化为只列已配置的 backend
        backendAdminIpc.catalog().catch(() => [] as BackendCatalogEntry[]),
        memoryMcpIpc.check(),
      ])
      backends = bs
      catalog = cat
      mcp = m
      confirmDeleteKey = reconcileInlineDeleteConfirm(
        confirmDeleteKey,
        bs.map((b) => b.key),
      )
    } catch (e) {
      err = String(e)
    }
  }

  async function refreshMemoryPrompt() {
    try {
      const ps = await memoryMcpIpc.promptStatus()
      memoryPromptEnabled = ps.enabled
    } catch {
      /* 老后端可能没这个 command,静默 */
    }
  }

  onMount(async () => {
    window.addEventListener('keydown', onKeyCapture, { capture: true })
    window.addEventListener('focus', refreshBackends)
    await Promise.all([refreshBackends(), refreshMemoryPrompt()])
    unlistens.push(await backendAdminIpc.onChanged(refreshBackends))
    unlistens.push(await memoryMcpIpc.onChanged(refreshBackends))
    unlistens.push(await backendAdminIpc.onInstallLog(async ({ key, line }) => {
      if (key !== installing) return
      installLog = [...installLog.slice(-499), line]
      await tick()
      installLogEl?.scrollTo({ top: installLogEl.scrollHeight })
    }))
  })

  onDestroy(() => {
    window.removeEventListener('keydown', onKeyCapture, { capture: true })
    window.removeEventListener('focus', refreshBackends)
    for (const u of unlistens) u()
    if (toastTimer) clearTimeout(toastTimer)
  })

  // ---- backend 开关 ----
  /** 关 → 直接关;开 → 已知 CLI 先确保本机已安装(未装则确认后按本平台配方安装),再启用并接 memory MCP。 */
  async function toggleEnabled(b: BackendListItem) {
    if (busy || installing) return
    confirmDeleteKey = cancelInlineDeleteConfirm()
    const entry = catalogEntry(b.key)
    if (!b.enabled && entry && !entry.read_only) {
      if (entry.command_path) void runInstall(entry, false)
      else requestInstall(entry)
      return
    }
    busy = true
    const next = !b.enabled
    b.enabled = next // 乐观更新
    try {
      await backendAdminIpc.setEnabled(b.key, next)
      showToast(tr('settings.backends.toggleToast', { key: b.key, state: next ? tr('settings.state.enabled') : tr('settings.state.disabled') }))
    } catch (e) {
      b.enabled = !next
      err = String(e)
    } finally {
      busy = false
    }
  }

  function requestInstall(entry: BackendCatalogEntry) {
    err = null
    if (entry.install_script) confirmInstall = entry
    else if (entry.install_missing.length > 0)
      err = tr('settings.backends.installNeeds', { key: entry.key, tools: entry.install_missing.join(' / ') })
    else err = tr('settings.backends.installFirst', { key: entry.key })
  }

  async function runInstall(entry: BackendCatalogEntry, install: boolean) {
    if (installing) return
    installing = entry.key
    installLog = []
    err = null
    try {
      const r = install ? await backendAdminIpc.install(entry.key) : await backendAdminIpc.configure(entry.key)
      showToast(r.mcp_warning
        ? tr('settings.backends.add.mcpWarning', { key: r.key, error: r.mcp_warning })
        : tr('settings.backends.add.done', { key: r.key }))
      installLog = []
    } catch (e) {
      err = String(e)
    } finally {
      installing = null
      await refreshBackends()
    }
  }

  function confirmInstallStart() {
    const entry = confirmInstall
    confirmInstall = null
    if (entry) void runInstall(entry, true)
  }

  // ---- 编辑 / 新增 ----
  function newRequest(seed?: Partial<BackendSaveRequest>): BackendSaveRequest {
    return {
      key: seed?.key ?? '',
      name: seed?.name ?? '',
      protocol: seed?.protocol ?? null,
      command: seed?.command ?? '',
      args: seed?.args ?? [],
      default_model: seed?.default_model ?? null,
      model_flag: seed?.model_flag ?? '--model',
      permission_mode_flag: seed?.permission_mode_flag ?? null,
      setup_style: seed?.setup_style ?? 'none',
      setup_cli: seed?.setup_cli ?? '',
      setup_json_path: seed?.setup_json_path ?? '',
      enabled: seed?.enabled ?? null,
    }
  }

  function openAddPicker(key: string | null = null) {
    confirmDeleteKey = cancelInlineDeleteConfirm()
    addKey = key
    adding = true
    err = null
  }

  function startAdd() {
    confirmDeleteKey = cancelInlineDeleteConfirm()
    adding = false
    agentArgsText = '[]'
    editing = newRequest()
    isNew = true
    err = null
  }

  function startEdit(b: BackendListItem) {
    confirmDeleteKey = cancelInlineDeleteConfirm()
    agentArgsText = JSON.stringify(b.args ?? [], null, 2)
    editing = newRequest({
      key: b.key,
      name: b.name ?? b.key,
      protocol: b.protocol ?? null,
      args: b.args ?? [],
      model_flag: b.model_flag,
      permission_mode_flag: b.permission_mode_flag,
      command: b.command,
      default_model: b.default_model,
    })
    isNew = false
    err = null
  }

  function cancelEdit() {
    editing = null
    err = null
  }

  async function saveEditing() {
    if (!editing) return
    const e = editing
    if (!e.key.trim()) { err = tr('settings.agents.keyRequired'); return }
    if (!e.command.trim()) { err = tr('settings.agents.commandRequired'); return }
    try {
      const args = JSON.parse(agentArgsText)
      if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string' || arg.includes('\0'))) throw new Error()
      e.args = args
    } catch { err = tr('settings.agents.argsError'); return }
    busy = true
    err = null
    try {
      await backendAdminIpc.save(e)
      editing = null
      showToast(tr('settings.agents.saved', { key: e.key }))
      await refreshBackends()
    } catch (x) {
      err = String(x)
    } finally {
      busy = false
    }
  }

  function cancelDeleteBackend() {
    confirmDeleteKey = cancelInlineDeleteConfirm()
  }

  async function deleteBackend(key: string) {
    if (busy || installing) return
    const step = advanceInlineDeleteConfirm(confirmDeleteKey, key)
    confirmDeleteKey = step.next
    if (step.kind === 'arm') {
      err = null
      return
    }
    busy = true
    err = null
    try {
      await backendAdminIpc.delete(step.key)
      showToast(tr('settings.backends.deleted', { key: step.key }))
      await refreshBackends()
    } catch (x) {
      err = String(x)
    } finally {
      busy = false
    }
  }

  async function toggleMemoryPrompt() {
    const next = !memoryPromptEnabled
    try {
      await memoryMcpIpc.promptSetEnabled(next)
      memoryPromptEnabled = next
      showToast(t('settings.memory.promptToast', {
        state: next ? t('settings.state.enabled') : t('settings.state.disabled'),
      }))
    } catch (e) {
      err = String(e)
    }
  }

  function changeLocale(next: LocaleMode) {
    onLocaleChange(next)
    const label = next === 'system'
      ? `${t('settings.language.system')} (${systemLanguageLabel()})`
      : next === 'zh-CN'
        ? t('settings.language.chinese')
        : t('settings.language.english')
    showToast(t('settings.language.saved', { language: label }))
  }

  function appearanceFor(target: TerminalTarget): TerminalAppearance {
    return target === 'pty' ? ptyAppearance : shellAppearance
  }

  function setAppearance(target: TerminalTarget, next: TerminalAppearance) {
    const saved = saveTerminalAppearance(target, next)
    if (target === 'pty') ptyAppearance = saved
    else shellAppearance = saved
  }

  function setTerminalFontFamily(target: TerminalTarget, value: string) {
    setAppearance(target, { ...appearanceFor(target), fontFamily: value })
  }

  function setTerminalFontSize(target: TerminalTarget, value: number) {
    setAppearance(target, { ...appearanceFor(target), fontSize: value })
  }

  function setTerminalThemeMode(target: TerminalTarget, value: TerminalThemeMode) {
    setAppearance(target, { ...appearanceFor(target), themeMode: value })
  }

  function resetTerminalAppearance(target: TerminalTarget) {
    const current = appearanceFor(target)
    const defaultFamily = target === 'pty'
      ? '"JetBrains Mono", "SF Mono", Menlo, monospace'
      : 'SF Mono'
    setAppearance(target, { ...current, fontFamily: defaultFamily, fontSize: 13, themeMode: 'system' })
  }

  function terminalTargetLabel(target: TerminalTarget): string {
    return target === 'pty' ? tr('settings.terminal.mainPty') : tr('settings.terminal.shell')
  }

  function saveCaptureSettings(next: { shortcut?: ScreenshotShortcut; mode?: ScreenshotMode }) {
    const saved = saveScreenshotSettings({
      shortcut: next.shortcut ?? screenshotShortcut,
      mode: next.mode ?? screenshotMode,
    })
    screenshotShortcut = saved.shortcut
    screenshotMode = saved.mode
    const modeLabel = saved.mode === 'area'
      ? tr('settings.capture.modeArea')
      : tr('settings.capture.modeWindow')
    showToast(t('settings.capture.saved', {
      shortcut: saved.shortcut === 'disabled'
        ? tr('settings.capture.shortcut.disabled')
        : tr(SCREENSHOT_SHORTCUT_OPTIONS.find((option) => option.value === saved.shortcut)?.labelKey ?? 'settings.capture.shortcut.cmdShiftS'),
      mode: modeLabel,
    }))
  }

  function onKeyCapture(e: KeyboardEvent) {
    // 选择器的确认框自己处理 Esc;安装进行中不允许离开。
    if (e.key !== 'Escape' || childOpen || (adding && addLocked) || confirmInstall || installing) return
    e.preventDefault()
    e.stopImmediatePropagation()
    if (editing) cancelEdit()
    else if (adding) adding = false
    else if (confirmDeleteKey) cancelDeleteBackend()
    else onClose()
  }

  $effect(() => {
    if (tab !== 'backends' && confirmDeleteKey !== null) {
      confirmDeleteKey = cancelInlineDeleteConfirm()
    }
  })

  // 派生:installed 状态 + 排序
  function catalogEntry(key: string): BackendCatalogEntry | undefined {
    return catalog.find((e) => e.key === key)
  }
  function isInstalled(key: string): boolean | null {
    const entry = catalogEntry(key)
    if (entry) return entry.command_path !== null
    const s = mcp?.backends?.[key]
    return s ? s.command_available : null
  }
  /** 已配置的 backend + 尚未写入配置的已知 CLI(默认关闭,打开即安装/配置)。 */
  let allBackends: BackendListItem[] = $derived([
    ...backends,
    ...catalog
      .filter((e) => !backends.some((b) => b.key === e.key))
      .map((e) => ({ key: e.key, command: e.command, default_model: null, enabled: false })),
  ])
  let sortedBackends = $derived(
    [...allBackends].sort((a, b) => {
      // 已安装的排前面,然后按 key
      const ia = isInstalled(a.key) === true ? 0 : 1
      const ib = isInstalled(b.key) === true ? 0 : 1
      if (ia !== ib) return ia - ib
      return a.key.localeCompare(b.key)
    })
  )
  let enabledCount = $derived(backends.filter((b) => b.enabled).length)
  let needsCli = $derived.by(() => {
    const style = editing?.setup_style
    return style === 'codebuddy' || style === 'claude' || style === 'codex'
  })
  let tr = $derived.by(() => {
    void $currentLocale
    return (key: string, params?: Parameters<typeof t>[1]) => t(key, params)
  })
</script>

<div class="backdrop" use:outsidePressClose={{ onClose }} role="presentation">
  <div
    class="dialog"
    role="dialog"
    aria-modal="true"
    aria-label={tr('settings.title')}
    data-locale={$currentLocale}
    tabindex="-1"
  >
    <!-- ============ 左侧导航 ============ -->
    <nav class="nav">
      <div class="nav-brand">{tr('settings.title')}</div>
      <div class="nav-group">{tr('settings.group.basic')}</div>
      <button class="nav-item" class:active={tab === 'account'} onclick={() => (tab = 'account')}>
        <Icon name="user" size={16} />
        <span>{tr('settings.account.title')}</span>
      </button>
      <button class="nav-item" class:active={tab === 'relay'} onclick={() => (tab = 'relay')}>
        <Icon name="smartphone" size={16} />
        <span>{tr('settings.relay.title')}</span>
      </button>
      <button class="nav-item" class:active={tab === 'remote'} onclick={() => (tab = 'remote')}>
        <Icon name="server" size={16} />
        <span>{tr('settings.remote.title')}</span>
      </button>

      <button class="nav-item mode-tab" class:active={tab === 'mode'} onclick={() => (tab = 'mode')}>
        <Icon name="monitor" size={16} />
        <span>{tr('settings.mode.title')}</span>
      </button>
      <button class="nav-item" class:active={tab === 'language'} onclick={() => (tab = 'language')}>
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M4 5h10M9 3v2m1.5 0a12 12 0 0 1-5 9M6 9a12 12 0 0 0 5 5M14 19l4-9 4 9M15.5 16h5" />
        </svg>
        <span>{tr('settings.language.title')}</span>
      </button>
      <button class="nav-item" class:active={tab === 'updates'} onclick={() => (tab = 'updates')}>
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12m-4-4 4 4 4-4M5 20h14" /></svg>
        <span>{tr('settings.updates.title')}</span>
      </button>
      <button class="nav-item" class:active={tab === 'diagnostics'} onclick={() => (tab = 'diagnostics')}>
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5h16M4 10h16M4 15h10M4 20h6" /></svg>
        <span>{tr('settings.diagnostics.title')}</span>
      </button>
      <div class="nav-group">{tr('settings.group.workflow')}</div>
      <button class="nav-item" class:active={tab === 'backends'} onclick={() => (tab = 'backends')}>
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <rect x="3" y="4" width="18" height="6" rx="1.5" /><rect x="3" y="14" width="18" height="6" rx="1.5" />
          <circle cx="7" cy="7" r="0.6" fill="currentColor" /><circle cx="7" cy="17" r="0.6" fill="currentColor" />
        </svg>
        <span>{tr('settings.backends.title')}</span>
        <span class="nav-badge">{enabledCount}</span>
      </button>
      <button id="settings-nav-integrations" class="nav-item" class:active={tab === 'integrations'} onclick={() => (tab = 'integrations')} title={tr('settings.integrations.title')}>
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 8h8v8H8zM12 3v5m0 8v5M3 12h5m8 0h5" /></svg>
        <span>{tr('settings.integrations.navTitle')}</span>
      </button>
      <button class="nav-item" class:active={tab === 'lifecycle'} onclick={() => (tab = 'lifecycle')}>
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h16M4 12h10M4 18h6" /><circle cx="18" cy="18" r="3" /></svg>
        <span>{tr('settings.lifecycle.title')}</span>
      </button>
      <button class="nav-item" class:active={tab === 'memory'} onclick={() => (tab = 'memory')}>
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M12 3v18M5 7a3 3 0 0 1 3-3h.5a3 3 0 0 1 3 3M5 7a3 3 0 0 0-3 3v4a3 3 0 0 0 3 3M19 7a3 3 0 0 0-3-3h-.5a3 3 0 0 0-3 3M19 7a3 3 0 0 1 3 3v4a3 3 0 0 1-3 3" />
        </svg>
        <span>{tr('settings.memory.title')}</span>
      </button>
      <button class="nav-item" class:active={tab === 'terminal'} onclick={() => (tab = 'terminal')}>
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <polyline points="4 17 10 11 4 5" />
          <line x1="12" y1="19" x2="20" y2="19" />
        </svg>
        <span>{tr('settings.terminal.title')}</span>
      </button>
      <button class="nav-item" class:active={tab === 'capture'} onclick={() => (tab = 'capture')}>
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M5 7h3l1.5-2h5L16 7h3a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2Z" />
          <circle cx="12" cy="13" r="3.5" />
        </svg>
        <span>{tr('settings.capture.title')}</span>
      </button>
      <div class="nav-group">{tr('settings.group.extensions')}</div>
      <button class="nav-item" class:active={tab === 'plugins'} onclick={() => (tab = 'plugins')}>
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v6l4-2 4 4-4 4 2 4h-6l-2 4-4-4 2-4-4-2 4-4Z"/></svg>
        <span>{tr('plugins.title')}</span>
      </button>
      <button class="nav-item" class:active={tab === 'extensions'} onclick={() => (tab = 'extensions')}>
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><path d="M17.5 14v7M14 17.5h7"/></svg>
        <span>{tr('extensions.title')}</span>
      </button>
      <div class="nav-spacer"></div>
      <button class="nav-close" onclick={onClose} aria-label={tr('settings.close')}>
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
        <span>{tr('settings.close')}</span>
        <kbd>esc</kbd>
      </button>
    </nav>

    <!-- ============ 右侧内容 ============ -->
    <div class="content">
      {#if err}
        <div class="banner err" role="alert">
          <span>{err}</span>
          <button class="banner-x" onclick={() => (err = null)} aria-label={tr('settings.dismiss')}>✕</button>
        </div>
      {/if}

      {#if tab === 'mode'}
        <div class="content-head">
          <div>
            <h2>{tr('settings.mode.title')}</h2>
            <p class="sub">{tr('settings.mode.hint')}</p>
          </div>
        </div>
        <ul class="list">
          {#each ['tui', 'view'] as value}
            {@const isDsh = value === 'view'}
            {@const name = isDsh ? 'dsh' : 'tui'}
            <li class="item mode-row">
              <Icon name={isDsh ? 'message-square' : 'terminal'} size={18} />
              <div class="item-body">
                <div class="item-title"><span class="name">{tr(`firstRun.${name}.title`)}</span></div>
                <span class="item-cmd plain">{tr(`firstRun.${name}.description`)}</span>
              </div>
              <div class="item-actions">
                {#if mode === value}
                  <span class="mode-current"><Icon name="check" size={14} />{tr('settings.mode.current')}</span>
                {:else if isDsh && dshIssue}
                  <button class="btn ghost sm" onclick={() => (tab = 'extensions')}>{tr('extensions.title')}</button>
                {:else}
                  <button class="btn primary sm mode-switch" disabled={busy || !!installing}
                    onclick={() => onSwitchMode(isDsh ? 'view' : 'tui')}>
                    {tr('settings.mode.switch', { name: isDsh ? 'DSH' : 'TUI' })}
                  </button>
                {/if}
              </div>
            </li>
          {/each}
        </ul>
        {#if mode === 'tui'}
          <p class="mode-note">{dshIssue || tr('firstRun.install')}</p>
        {/if}
      {:else if tab === 'backends'}
        {#if editing}
          <!-- ===== inline 编辑表单 ===== -->
          <div class="content-head">
            <h2>{isNew ? tr('settings.backends.add.title') : tr('settings.agents.editTitle', { key: editing.key })}</h2>
            <p class="sub">{tr('settings.agents.formDescription')}</p>
          </div>

          <div class="form">
            <div class="field">
              <label for="be-key">{tr('settings.agents.key')}</label>
              <input
                id="be-key"
                type="text"
                bind:value={editing.key}
                placeholder="codebuddy"
                spellcheck="false"
                autocomplete="off"
                disabled={!isNew}
              />
              <p class="hint">{tr('settings.agents.keyHint')}</p>
            </div>

            <div class="field">
              <label for="be-name">{tr('settings.agents.name')}</label>
              <input id="be-name" type="text" value={editing.name ?? ''} oninput={e => editing && (editing.name = e.currentTarget.value)} autocomplete="off" />
              <p class="hint">{tr('settings.agents.sharedHint')}</p>
            </div>

            <div class="field">
              <label for="be-protocol">{tr('settings.agents.protocol')}</label>
              <select id="be-protocol" value={editing.protocol ?? ''} onchange={e => {
                if (!editing) return
                editing.protocol = e.currentTarget.value || null
                editing.permission_mode_flag = ['codex', 'tcodex'].includes(e.currentTarget.value) ? '--ask-for-approval' : ['claude', 'tclaude','codebuddy'].includes(e.currentTarget.value) ? '--permission-mode' : null
              }}>
                <option value="">{tr('settings.agents.automatic')}</option>
                <option value="codex">Codex</option>
                <option value="tcodex">Tcodex</option>
                <option value="claude">Claude Code</option>
                <option value="tclaude">Tclaude</option>
                <option value="codebuddy">CodeBuddy</option>
                <option value="cursor">Cursor</option>
                <option value="antigravity">Antigravity</option>
                <option value="raw">{tr('settings.agents.raw')}</option>
              </select>
            </div>

            <div class="field">
              <label for="be-cmd">{tr('settings.agents.command')}</label>
              <input
                id="be-cmd"
                type="text"
                bind:value={editing.command}
                placeholder="codebuddy"
                spellcheck="false"
                autocomplete="off"
              />
              <p class="hint">{tr('settings.agents.commandHint')}</p>
            </div>

            <div class="field">
              <label for="be-args">{tr('settings.agents.args')}</label>
              <textarea id="be-args" rows="3" bind:value={agentArgsText} spellcheck="false"></textarea>
            </div>

            <div class="field-row">
              <div class="field">
                <label for="be-mflag">{tr('settings.agents.modelFlag')}</label>
                <input id="be-mflag" type="text" value={editing.model_flag ?? ''} oninput={(e) => editing && (editing.model_flag = (e.target as HTMLInputElement).value || null)} placeholder="--model" spellcheck="false" autocomplete="off" />
              </div>
              <div class="field">
                <label for="be-pflag">{tr('settings.agents.permissionFlag')}</label>
                <input id="be-pflag" type="text" value={editing.permission_mode_flag ?? ''} oninput={(e) => editing && (editing.permission_mode_flag = (e.target as HTMLInputElement).value || null)} placeholder={editing.key === 'codex' || editing.key === 'tcodex' ? '--ask-for-approval' : '--permission-mode'} spellcheck="false" autocomplete="off" />
              </div>
            </div>

            <div class="field">
              <label for="be-style">{tr('settings.agents.setupStyle')}</label>
              <select id="be-style" value={editing.setup_style ?? 'none'} onchange={(e) => editing && (editing.setup_style = (e.target as HTMLSelectElement).value)}>
                <option value="none">{tr('settings.agents.setupStyle.none')}</option>
                <option value="codebuddy">{tr('settings.agents.setupStyle.codebuddy')}</option>
                <option value="claude">{tr('settings.agents.setupStyle.claude')}</option>
                <option value="codex">{tr('settings.agents.setupStyle.codex')}</option>
                <option value="json-merge">{tr('settings.agents.setupStyle.jsonMerge')}</option>
              </select>
              <p class="hint">{tr('settings.agents.setupStyleHint')}</p>
            </div>

            {#if needsCli}
              <div class="field">
                <label for="be-cli">{tr('settings.agents.setupCli')}</label>
                <input id="be-cli" type="text" value={editing.setup_cli ?? ''} oninput={(e) => editing && (editing.setup_cli = (e.target as HTMLInputElement).value)} placeholder="codebuddy" spellcheck="false" autocomplete="off" />
                <p class="hint">{tr('settings.agents.setupCliHint')}</p>
              </div>
            {/if}

            {#if editing.setup_style === 'json-merge'}
              <div class="field">
                <label for="be-json">{tr('settings.agents.setupJsonPath')}</label>
                <input id="be-json" type="text" value={editing.setup_json_path ?? ''} oninput={(e) => editing && (editing.setup_json_path = (e.target as HTMLInputElement).value)} placeholder="~/.codex/mcp.json" spellcheck="false" autocomplete="off" />
                <p class="hint">{tr('settings.agents.setupJsonHint')}</p>
              </div>
            {/if}
          </div>

          <div class="form-actions">
            <button class="btn ghost" onclick={cancelEdit} disabled={busy}>{tr('memory.common.cancel')}</button>
            <button class="btn primary" onclick={saveEditing} disabled={busy}>
              {busy ? tr('specops.settings.saving') : tr('settings.agents.save')}
            </button>
          </div>
        {:else if adding}
          <BackendAddPicker
            initialKey={addKey}
            bind:locked={addLocked}
            onBack={() => (adding = false)}
            onCustom={startAdd}
            onDone={(msg) => { showToast(msg); void refreshBackends() }}
            onError={(msg) => (err = msg)}
          />
        {:else}
          <!-- ===== backend 列表 ===== -->
          <div class="content-head">
            <div>
              <h2>{tr('settings.backends.title')}</h2>
              <p class="sub">{tr('settings.backends.description')}</p>
            </div>
            <button class="btn primary sm" onclick={() => openAddPicker()} disabled={busy}>
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 5v14M5 12h14" /></svg>
              {tr('endpoint.action.add')}
            </button>
          </div>

          <ul class="list">
            {#each sortedBackends as b (b.key)}
              {@const inst = isInstalled(b.key)}
              {@const entry = catalogEntry(b.key)}
              {@const configured = backends.some((x) => x.key === b.key)}
              <li class="item" class:off={!b.enabled}>
                <div class="item-icon" class:installed={inst === true} class:missing={inst === false}>
                  <BackendIcon backendKey={b.key} command={b.command} size={20} muted={inst === false} />
                </div>
                <div class="item-body">
                  <div class="item-title">
                    <span class="name" title={b.name ?? b.key}>{b.name ?? b.key}</span>
                    {#if inst === true}
                      <span class="tag ok">{tr('settings.backends.add.installed')}</span>
                    {:else if inst === false}
                      <span class="tag warn">{tr('settings.backends.add.notInstalled')}</span>
                      {#if entry?.install_script && !entry.read_only && installing !== b.key}
                        <button class="link" onclick={() => requestInstall(entry)} disabled={busy || installing !== null}>{tr('settings.backends.add.install')}</button>
                      {/if}
                    {/if}
                    {#if b.default_model}
                      <span class="tag dim">{b.default_model}</span>
                    {/if}
                  </div>
                  <code class="item-cmd">{b.command}</code>
                </div>
                <div class="item-actions">
                  {#if installing === b.key}
                    <span class="sub">{inst ? tr('settings.backends.add.configuring') : tr('settings.backends.add.installing')}</span>
                  {/if}
                  {#if confirmDeleteKey === b.key}
                    <div class="delete-confirm" role="group" aria-label={tr('settings.backends.confirmDeleteAria', { key: b.key })}>
                      <button
                        type="button"
                        class="btn danger sm"
                        onclick={() => void deleteBackend(b.key)}
                        disabled={busy || installing !== null}
                        aria-label={tr('settings.backends.confirmDeleteAria', { key: b.key })}
                      >
                        {tr('settings.backends.confirmDelete')}
                      </button>
                      <button
                        type="button"
                        class="btn ghost sm"
                        onclick={cancelDeleteBackend}
                        disabled={busy}
                        aria-label={tr('settings.backends.cancelDeleteAria', { key: b.key })}
                      >
                        {tr('memory.common.cancel')}
                      </button>
                    </div>
                  {:else}
                    <button type="button" class="icon-btn" onclick={() => startEdit(b)} disabled={busy || b.read_only || !configured} title={tr('settings.backends.edit')} aria-label={tr('settings.backends.editAria', { key: b.key })}>
                      <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" /></svg>
                    </button>
                    <button type="button" class="icon-btn danger" onclick={() => void deleteBackend(b.key)} disabled={busy || installing !== null || b.read_only || !configured} title={tr('desktopBots.delete')} aria-label={tr('settings.backends.deleteAria', { key: b.key })}>
                      <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14" /></svg>
                    </button>
                    <button
                      type="button"
                      class="switch"
                      class:on={b.enabled}
                      onclick={() => toggleEnabled(b)}
                      disabled={busy || installing !== null || b.read_only}
                      role="switch"
                      aria-checked={b.enabled}
                      aria-label={tr('settings.backends.toggleAria', { key: b.key })}
                      title={b.enabled ? tr('settings.state.enabled') : entry && !inst ? tr('settings.backends.toggleTitle', { key: b.key }) : tr('settings.state.disabled')}
                    >
                      <span class="knob"></span>
                    </button>
                  {/if}
                </div>
              </li>
            {/each}
          </ul>

          {#if installing && installLog.length > 0}
            <div class="log-head">{tr('settings.backends.add.log')} · {installing}</div>
            <pre class="log" bind:this={installLogEl}>{installLog.join('\n')}</pre>
          {/if}
          {#if confirmInstall}
            <ConfirmDialog
              title={tr('settings.backends.add.confirmTitle', { key: confirmInstall.key })}
              message={tr('settings.backends.add.confirmMessage', { key: confirmInstall.key, script: confirmInstall.install_script ?? '' })}
              confirmLabel={tr('settings.backends.add.install')}
              onConfirm={confirmInstallStart}
              onClose={() => (confirmInstall = null)}
            />
          {/if}
        {/if}
      {:else if tab === 'account'}
        <div class="content-head">
          <div>
            <h2>{tr('settings.account.title')}</h2>
            <p class="sub">{tr('settings.account.description')}</p>
          </div>
        </div>
        <AccountPane onSignedIn={onAccountChanged} />
      {:else if tab === 'relay'}
        <div class="content-head">
          <div>
            <h2>{tr('settings.relay.title')}</h2>
            <p class="sub">{tr('settings.relay.description')}</p>
          </div>
        </div>
        <PairingDialog embedded />
      {:else if tab === 'remote'}
        <div class="content-head">
          <div>
            <h2>{tr('settings.remote.title')}</h2>
            <p class="sub">{tr('settings.remote.description')}</p>
          </div>
          <button class="btn ghost sm" onclick={onOpenDeploy}>{tr('settings.remote.deploy')}</button>
        </div>
        <EndpointDialog embedded onChanged={onEndpointsChanged} />
      {:else if tab === 'integrations'}
        <IntegrationSettings />
      {:else if tab === 'lifecycle'}
        <SessionLifecyclePanel />
      {:else if tab === 'memory'}
        <div class="content-head">
          <h2>{tr('settings.memory.title')}</h2>
          <p class="sub">{tr('settings.memory.description')}</p>
        </div>

        <ul class="list">
          <li class="item">
            <div class="item-body">
              <div class="item-title"><span class="name">{tr('settings.memory.promptInjection')}</span></div>
              <span class="item-cmd plain">
                {memoryPromptEnabled
                  ? tr('settings.memory.promptEnabled')
                  : tr('settings.memory.promptDisabled')}
              </span>
            </div>
            <div class="item-actions">
              <button class="switch" class:on={memoryPromptEnabled} onclick={toggleMemoryPrompt} role="switch" aria-checked={memoryPromptEnabled} aria-label={tr('settings.memory.promptToggleAria')}>
                <span class="knob"></span>
              </button>
            </div>
          </li>
          <li class="item">
            <div class="item-body">
              <div class="item-title"><span class="name">{tr('settings.memory.review')}</span></div>
            </div>
            <div class="item-actions">
              <button class="btn ghost sm" onclick={onOpenMemoryReview}>{tr('settings.memory.open')}</button>
            </div>
          </li>
          <li class="item">
            <div class="item-body">
              <div class="item-title"><span class="name">{tr('settings.memory.browse')}</span></div>
            </div>
            <div class="item-actions">
              <button class="btn ghost sm" onclick={onOpenMemoryBrowse}>{tr('settings.memory.open')}</button>
            </div>
          </li>
          <li class="item">
            <div class="item-body">
              <div class="item-title"><span class="name">{tr('settings.memory.gitSync')}</span></div>
              <span class="item-cmd plain">{tr('settings.memory.gitSyncDescription')}</span>
            </div>
            <div class="item-actions">
              <button class="btn ghost sm" onclick={onOpenMemorySync}>{tr('settings.configure')}</button>
            </div>
          </li>
        </ul>
      {:else if tab === 'plugins'}
        <div class="content-head"><h2>{tr('plugins.title')}</h2><p class="sub">{tr('plugins.description')}</p></div>
        <ul class="list"><li class="item"><div class="item-body"><div class="item-title"><span class="name">{tr('plugins.marketplace')}</span></div><span class="item-cmd plain">{tr('plugins.marketplaceHint')}</span></div><div class="item-actions"><button class="btn ghost sm" onclick={onOpenPlugins}>{tr('settings.configure')}</button></div></li></ul>
      {:else if tab === 'extensions'}
        <ExtensionsSettings />
      {:else if tab === 'terminal'}
        <div class="content-head">
          <h2>{tr('settings.terminal.title')}</h2>
          <p class="sub">{tr('settings.terminal.description')}</p>
        </div>

        <div class="form terminal-form">
          <section class="terminal-card">
            <div class="terminal-card-head">
              <div>
                <h3>{terminalTargetLabel('pty')}</h3>
                <p>{tr('settings.terminal.mainPtyDescription')}</p>
              </div>
              <button class="btn ghost sm" onclick={() => resetTerminalAppearance('pty')}>{tr('settings.terminal.reset')}</button>
            </div>
            <div class="field-row">
              <div class="field">
                <label for="pty-font-family">{tr('settings.terminal.fontFamily')}</label>
                <input
                  id="pty-font-family"
                  type="text"
                  list="terminal-font-presets"
                  value={ptyAppearance.fontFamily}
                  oninput={(e) => setTerminalFontFamily('pty', (e.target as HTMLInputElement).value)}
                  spellcheck="false"
                  autocomplete="off"
                />
              </div>
              <div class="field size-field">
                <label for="pty-font-size">{tr('settings.terminal.fontSize')}</label>
                <input
                  id="pty-font-size"
                  type="number"
                  min={TERMINAL_FONT_SIZE_MIN}
                  max={TERMINAL_FONT_SIZE_MAX}
                  value={ptyAppearance.fontSize}
                  oninput={(e) => setTerminalFontSize('pty', Number((e.target as HTMLInputElement).value))}
                />
              </div>
            </div>
            <div class="field">
              <label for="pty-theme">{tr('settings.terminal.themeMode')}</label>
              <select id="pty-theme" value={ptyAppearance.themeMode} onchange={(e) => setTerminalThemeMode('pty', (e.target as HTMLSelectElement).value as TerminalThemeMode)}>
                <option value="system">{tr('settings.terminal.followApp')}</option>
                <option value="dark">{tr('settings.terminal.dark')}</option>
                <option value="light">{tr('settings.terminal.light')}</option>
              </select>
            </div>
          </section>

          <section class="terminal-card">
            <div class="terminal-card-head">
              <div>
                <h3>{terminalTargetLabel('shell')}</h3>
                <p>{tr('settings.terminal.shellDescription')}</p>
              </div>
              <button class="btn ghost sm" onclick={() => resetTerminalAppearance('shell')}>{tr('settings.terminal.reset')}</button>
            </div>
            <div class="field-row">
              <div class="field">
                <label for="shell-font-family">{tr('settings.terminal.fontFamily')}</label>
                <input
                  id="shell-font-family"
                  type="text"
                  list="terminal-font-presets"
                  value={shellAppearance.fontFamily}
                  oninput={(e) => setTerminalFontFamily('shell', (e.target as HTMLInputElement).value)}
                  spellcheck="false"
                  autocomplete="off"
                />
              </div>
              <div class="field size-field">
                <label for="shell-font-size">{tr('settings.terminal.fontSize')}</label>
                <input
                  id="shell-font-size"
                  type="number"
                  min={TERMINAL_FONT_SIZE_MIN}
                  max={TERMINAL_FONT_SIZE_MAX}
                  value={shellAppearance.fontSize}
                  oninput={(e) => setTerminalFontSize('shell', Number((e.target as HTMLInputElement).value))}
                />
              </div>
            </div>
            <div class="field">
              <label for="shell-theme">{tr('settings.terminal.themeMode')}</label>
              <select id="shell-theme" value={shellAppearance.themeMode} onchange={(e) => setTerminalThemeMode('shell', (e.target as HTMLSelectElement).value as TerminalThemeMode)}>
                <option value="system">{tr('settings.terminal.followApp')}</option>
                <option value="dark">{tr('settings.terminal.dark')}</option>
                <option value="light">{tr('settings.terminal.light')}</option>
              </select>
            </div>
          </section>

          <datalist id="terminal-font-presets">
            {#each TERMINAL_FONT_PRESETS as font}
              <option value={font}></option>
            {/each}
          </datalist>
        </div>
      {:else if tab === 'capture'}
        <div class="content-head">
          <h2>{tr('settings.capture.title')}</h2>
          <p class="sub">{tr('settings.capture.description')}</p>
        </div>

        <div class="form">
          <div class="field">
            <label for="capture-shortcut">{tr('settings.capture.shortcut')}</label>
            <select
              id="capture-shortcut"
              value={screenshotShortcut}
              onchange={(e) => saveCaptureSettings({
                shortcut: (e.target as HTMLSelectElement).value as ScreenshotShortcut,
              })}
            >
              {#each SCREENSHOT_SHORTCUT_OPTIONS as option}
                <option value={option.value}>{tr(option.labelKey)}</option>
              {/each}
            </select>
            <p class="hint">{tr('settings.capture.shortcutHint')}</p>
          </div>

          <div class="field">
            <div class="field-label">{tr('settings.capture.mode')}</div>
            <div class="segmented capture-segmented">
              {#each SCREENSHOT_MODE_OPTIONS as option}
                <button
                  class:active={screenshotMode === option.value}
                  onclick={() => saveCaptureSettings({ mode: option.value })}
                >
                  {option.value === 'window'
                    ? tr('settings.capture.modeWindow')
                    : tr('settings.capture.modeArea')}
                  <span>
                    {option.value === 'window'
                      ? tr('settings.capture.modeWindowDescription')
                      : tr('settings.capture.modeAreaDescription')}
                  </span>
                </button>
              {/each}
            </div>
          </div>
        </div>

        <div class="form-actions capture-actions">
          <button class="btn primary" onclick={() => void onTakeScreenshot()}>
            {tr('settings.capture.takeNow')}
          </button>
        </div>
      {:else if tab === 'updates'}
        <UpdateSettings />
      {:else if tab === 'diagnostics'}
        <DiagnosticsSettings />
      {:else if tab === 'language'}
        <div class="content-head">
          <h2>{tr('settings.language.title')}</h2>
          <p class="sub">{tr('settings.language.description')}</p>
        </div>

        <div class="form">
          <div class="segmented">
            <button class:active={locale === 'system'} onclick={() => changeLocale('system')}>
              {tr('settings.language.system')}
              <span>{systemLanguageLabel()}</span>
            </button>
            <button class:active={locale === 'en'} onclick={() => changeLocale('en')}>
              {tr('settings.language.english')}
              <span>en</span>
            </button>
            <button class:active={locale === 'zh-CN'} onclick={() => changeLocale('zh-CN')}>
              {tr('settings.language.chinese')}
              <span>zh-CN</span>
            </button>
          </div>
        </div>
      {/if}
    </div>

    {#if toast}
      <div class="toast" role="status">{toast}</div>
    {/if}
  </div>
</div>

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    background: var(--bg-modal-backdrop);
    z-index: 820;
    display: flex;
    align-items: center;
    justify-content: center;
    backdrop-filter: var(--blur-modal);
    -webkit-backdrop-filter: var(--blur-modal);
  }
  .dialog {
    position: relative;
    display: grid;
    grid-template-columns: 184px minmax(0, 1fr);
    grid-template-rows: minmax(0, 1fr);
    width: 900px;
    max-width: 94vw;
    height: 680px;
    max-height: 88vh;
    background: var(--bg-dialog);
    border-radius: var(--rad-xl);
    box-shadow: var(--sh-lg);
    color: var(--fg-primary);
    font-family: var(--font-ui);
    overflow: hidden;
  }

  /* ---- 左侧导航 ---- */
  .nav {
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-height: 0;
    overflow-y: auto;
    padding: var(--sp-3);
    background: var(--bg-sidebar);
    border-right: 1px solid var(--bd-default);
  }
  .nav > :not(.nav-spacer) { flex-shrink: 0; }
  .nav-brand {
    font-size: var(--fs-xs);
    font-weight: var(--fw-semi);
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--fg-tertiary);
    padding: var(--sp-2) var(--sp-2) var(--sp-3);
  }

  .nav-item {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    padding: 5px 8px; min-height: 28px;
    border: none;
    background: transparent;
    border-radius: var(--rad-md);
    color: var(--fg-secondary);
    font-size: var(--fs-md);
    font-family: inherit;
    cursor: pointer;
    text-align: left;
    transition: background var(--t-fast), color var(--t-fast);
  }
  .nav-item:hover {
    background: var(--bg-hover);
    color: var(--fg-primary);
  }
  .nav-item.active {
    background: var(--acc-soft);
    color: var(--acc);
    font-weight: var(--fw-med);
  }
  .nav-item svg { flex-shrink: 0; opacity: 0.85; }
  .nav-item span:first-of-type {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .nav-badge {
    font-size: var(--fs-xs);
    font-weight: var(--fw-med);
    color: var(--acc);
    background: var(--acc-soft);
    border-radius: 999px;
    padding: 1px 7px;
    min-width: 18px;
    text-align: center;
  }
  .nav-spacer { flex: 1; }
  .nav-close {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    padding: var(--sp-2);
    border: none;
    background: transparent;
    border-radius: var(--rad-md);
    color: var(--fg-tertiary);
    font-size: var(--fs-sm);
    font-family: inherit;
    cursor: pointer;
    transition: background var(--t-fast), color var(--t-fast);
  }
  .nav-close:hover { background: var(--bg-hover); color: var(--fg-primary); }
  .nav-close span { flex: 1; text-align: left; }
  .nav-close kbd {
    font-family: var(--font-mono);
    font-size: 10px;
    color: var(--fg-tertiary);
    background: var(--bg-chip);
    border: 1px solid var(--bd-muted);
    border-radius: var(--rad-sm);
    padding: 1px 5px;
  }

  /* ---- 右侧内容 ---- */
  .content {
    display: flex;
    flex-direction: column;
    min-height: 0;
    padding: var(--sp-5);
    overflow-y: auto;
  }
  .content-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--sp-3);
    min-width: 0;
    margin-bottom: var(--sp-4);
  }
  .content-head h2 {
    margin: 0;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: var(--fs-xl);
    font-weight: var(--fw-semi);
    letter-spacing: -0.01em;
  }
  .content-head .sub {
    margin: 4px 0 0;
    font-size: var(--fs-sm);
    color: var(--fg-tertiary);
  }

  /* ---- 列表 ---- */
  .list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--sp-2);
  }
  .item {
    display: flex;
    align-items: center;
    gap: var(--sp-3);
    padding: var(--sp-2) var(--sp-3);
    background: var(--bg-card);
    border: 1px solid var(--bd-muted);
    border-radius: var(--rad-lg);
    transition: border-color var(--t-fast), opacity var(--t-fast);
  }
  .item:hover { border-color: var(--bd-strong); }
  .mode-row { padding: var(--sp-4); }
  .mode-row .item-cmd { white-space: normal; line-height: 1.5; }
  .mode-current {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-1);
    color: var(--st-ok);
    font-size: var(--fs-sm);
  }
  .mode-note { color: var(--fg-secondary); font-size: var(--fs-sm); line-height: 1.5; }
  .item.off { opacity: 0.55; }
  .item-icon {
    flex-shrink: 0;
    width: 30px;
    height: 30px;
    display: grid;
    place-items: center;
    border-radius: var(--rad-md);
    font-size: var(--fs-md);
    font-weight: var(--fw-semi);
    background: var(--bg-chip);
    color: var(--fg-secondary);
    border: 1px solid var(--bd-muted);
  }
  .item-icon.installed {
    background: var(--acc-soft);
    color: var(--acc);
    border-color: transparent;
  }
  .item-icon.missing { color: var(--fg-tertiary); }
  .item-body { flex: 1; min-width: 0; }
  .item-title {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    min-width: 0;
    overflow: hidden;
  }
  .name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: var(--fs-md);
    font-weight: var(--fw-med);
    color: var(--fg-primary);
  }
  .item-cmd {
    display: block;
    margin-top: 2px;
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: var(--fg-tertiary);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .item-cmd.plain { font-family: var(--font-ui); }
  .tag {
    flex-shrink: 0;
    max-width: 40%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 10px;
    font-weight: var(--fw-med);
    letter-spacing: 0.02em;
    padding: 1px 7px;
    border-radius: 999px;
    text-transform: uppercase;
  }
  .tag.ok { color: var(--st-ok); background: var(--acc-soft); }
  .tag.warn { color: var(--st-warn); background: var(--bg-chip); }
  .tag.dim {
    color: var(--fg-tertiary);
    background: var(--bg-chip);
    text-transform: none;
    font-family: var(--font-mono);
    letter-spacing: 0;
  }
  .item-actions {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    flex-shrink: 0;
  }
  .delete-confirm {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .icon-btn {
    display: grid;
    place-items: center;
    width: 28px;
    height: 28px;
    border: none;
    background: transparent;
    border-radius: var(--rad-sm);
    color: var(--fg-tertiary);
    cursor: pointer;
    transition: background var(--t-fast), color var(--t-fast);
  }
  .icon-btn:hover { background: var(--bg-hover); color: var(--fg-primary); }
  .icon-btn.danger:hover { color: var(--st-err); }
  .icon-btn:disabled { opacity: 0.4; cursor: not-allowed; }

  /* ---- toggle switch ---- */
  .switch {
    position: relative;
    width: 34px;
    height: 18px;
    border-radius: 999px;
    border: none;
    background: var(--bd-strong);
    cursor: pointer;
    padding: 0;
    flex-shrink: 0;
    transition: background var(--t-base);
  }
  .switch.on { background: var(--action); }
  .switch:disabled { opacity: 0.5; cursor: not-allowed; }
  .knob {
    position: absolute;
    top: 2px;
    left: 2px;
    width: 14px;
    height: 14px;
    border-radius: 50%;
    background: #fff;
    box-shadow: var(--sh-sm);
    transition: transform var(--t-base);
  }
  .switch.on .knob { transform: translateX(16px); }

  /* ---- 安装日志 ---- */
  .log-head {
    margin-top: var(--sp-4);
    font-size: var(--fs-xs);
    color: var(--fg-tertiary);
  }
  .log {
    margin: var(--sp-1) 0 0;
    max-height: 180px;
    overflow: auto;
    padding: var(--sp-2) var(--sp-3);
    background: var(--bg-chip);
    border: 1px solid var(--bd-muted);
    border-radius: var(--rad-md);
    font-family: var(--font-mono);
    font-size: var(--fs-xs);
    color: var(--fg-secondary);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  /* ---- 表单 ---- */
  .form {
    display: flex;
    flex-direction: column;
    gap: var(--sp-4);
  }
  .field-row {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: var(--sp-3);
  }
  .field { display: flex; flex-direction: column; gap: 6px; }
  .field label {
    font-size: var(--fs-sm);
    font-weight: var(--fw-med);
    color: var(--fg-secondary);
  }
  .field-label {
    font-size: var(--fs-sm);
    font-weight: var(--fw-med);
    color: var(--fg-secondary);
  }
  .field input,
  .field textarea,
  .field select {
    font-family: var(--font-ui);
    font-size: var(--fs-md);
    color: var(--fg-primary);
    background: var(--bg-input);
    border: 1px solid var(--bd-default);
    border-radius: var(--rad-md);
    padding: 8px 10px;
    outline: none;
    transition: border-color var(--t-fast), box-shadow var(--t-fast);
  }
  .field input:focus,
  .field textarea:focus,
  .field select:focus {
    border-color: var(--bd-focus);
    box-shadow: 0 0 0 3px var(--acc-soft);
  }
  .field input:disabled { opacity: 0.6; cursor: not-allowed; }
  .field .hint {
    margin: 0;
    font-size: var(--fs-xs);
    color: var(--fg-tertiary);
    line-height: 1.4;
  }
  .terminal-form { gap: var(--sp-3); }
  .terminal-card {
    display: flex;
    flex-direction: column;
    gap: var(--sp-3);
    padding: var(--sp-3);
    border: 1px solid var(--bd-muted);
    border-radius: var(--rad-lg);
    background: color-mix(in srgb, var(--bg-sidebar) 46%, transparent);
  }
  .terminal-card-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--sp-3);
  }
  .terminal-card h3 {
    margin: 0;
    font-size: var(--fs-lg);
  }
  .terminal-card p {
    margin: 3px 0 0;
    color: var(--fg-tertiary);
    font-size: var(--fs-xs);
    line-height: 1.35;
  }
  .size-field { max-width: 140px; }
  .form-actions {
    display: flex;
    justify-content: flex-end;
    gap: var(--sp-2);
    margin-top: var(--sp-5);
    padding-top: var(--sp-4);
    border-top: 1px solid var(--bd-muted);
  }
  .segmented {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: var(--sp-2);
  }
  .segmented button {
    min-width: 0;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 4px;
    padding: var(--sp-3);
    border: 1px solid var(--bd-default);
    border-radius: var(--rad-md);
    background: var(--bg-card);
    color: var(--fg-primary);
    font: inherit;
    cursor: pointer;
    text-align: left;
  }
  .segmented button span {
    color: var(--fg-tertiary);
    font-size: var(--fs-xs);
    overflow-wrap: anywhere;
  }
  .segmented button.active {
    border-color: var(--acc);
    background: var(--acc-soft);
  }
  .capture-segmented {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .capture-actions {
    margin-top: 0;
    padding-top: 0;
    border-top: none;
    justify-content: flex-start;
  }

  /* ---- 按钮 ---- */
  .btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-family: var(--font-ui);
    font-size: var(--fs-md);
    font-weight: var(--fw-med);
    white-space: nowrap;
    border-radius: var(--rad-md);
    padding: 7px 14px;
    cursor: pointer;
    border: 1px solid transparent;
    transition: all var(--t-fast);
  }
  .btn.sm { padding: 5px 11px; font-size: var(--fs-sm); }
  .btn.primary {
    background: var(--action);
    color: var(--fg-on-accent);
  }
  .btn.primary:hover:not(:disabled) { background: var(--acc-hover); }
  .btn.danger {
    background: var(--st-err);
    border-color: var(--st-err);
    color: var(--fg-on-accent);
  }
  .btn.danger:hover:not(:disabled) {
    background: color-mix(in srgb, var(--st-err) 88%, white);
  }
  .btn.ghost {
    background: transparent;
    border-color: var(--bd-default);
    color: var(--fg-secondary);
  }
  .btn.ghost:hover:not(:disabled) {
    background: var(--bg-hover);
    color: var(--fg-primary);
  }
  .btn:disabled { opacity: 0.5; cursor: not-allowed; }

  /* ---- banner / toast ---- */
  .banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-2);
    padding: 8px var(--sp-3);
    border-radius: var(--rad-md);
    font-size: var(--fs-sm);
    margin-bottom: var(--sp-4);
  }
  .banner.err {
    min-width: 0;
    overflow-wrap: anywhere;
    color: var(--st-err);
    background: var(--bg-chip);
    border: 1px solid var(--st-err);
  }
  .banner-x {
    border: none;
    background: transparent;
    color: inherit;
    cursor: pointer;
    opacity: 0.7;
    font-size: var(--fs-sm);
  }
  .banner-x:hover { opacity: 1; }
  .link {
    border: none;
    background: transparent;
    color: var(--acc);
    font-size: var(--fs-sm);
    font-family: inherit;
    cursor: pointer;
    padding: 0;
  }
  .link:hover { text-decoration: underline; }
  .link:disabled { opacity: 0.5; cursor: not-allowed; }
  .toast {
    position: absolute;
    bottom: var(--sp-4);
    left: 50%;
    transform: translateX(-50%);
    background: var(--fg-primary);
    color: var(--bg-elevated);
    padding: 8px 16px;
    border-radius: 999px;
    font-size: var(--fs-sm);
    font-weight: var(--fw-med);
    box-shadow: var(--sh-md);
    max-width: calc(100% - 32px);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    pointer-events: none;
  }
  .nav-group { padding: 7px 8px 3px; font-size: 11px; color: var(--fg-tertiary); font-weight: 600; }
</style>
