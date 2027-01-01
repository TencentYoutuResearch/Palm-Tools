  // Unified Plugin & SkillHub capability center (Plan A, 1140px).
  const HUB_DISPLAY_KEY = 'kode.hub.display:v1'
  const EMPTY_CAPABILITY_DIR_SNAPSHOT = Object.freeze({ data: null })
  const getEmptyCapabilityDirSnapshot = () => EMPTY_CAPABILITY_DIR_SNAPSHOT
  function hubInitialDisplay() {
    try { return typeof localStorage !== 'undefined' && localStorage.getItem(HUB_DISPLAY_KEY) === 'matrix' ? 'matrix' : 'cards' }
    catch { return 'cards' }
  }
  let pendingHubPageTarget = null
  function requestHubPageTarget(target) {
    if (!target || typeof target !== 'object') return
    pendingHubPageTarget = {
      ...(target.tab === 'installed' || target.tab === 'skillhub' || target.tab === 'sources' ? { tab: target.tab } : {}),
      ...(typeof target.botId === 'string' ? { botId: target.botId } : {}),
      ...(typeof target.focusPlugin === 'string' ? { focusPlugin: target.focusPlugin } : {}),
      ...(typeof target.host === 'string' ? { host: target.host } : {}),
    }
    if (typeof window !== 'undefined') window.dispatchEvent?.(new CustomEvent('kode-hub-target'))
  }
  function consumeHubPageTarget() {
    const next = pendingHubPageTarget
    pendingHubPageTarget = null
    return next
  }
  const hubPlugIcon = size => typeof navIcon === 'function'
    ? navIcon(size,
        h('path', { d: 'M12 22v-5' }),
        h('path', { d: 'M9 8V2' }),
        h('path', { d: 'M15 8V2' }),
        h('path', { d: 'M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z' }),
      )
    : h(IconPluginPinwheelOutlineRegular, { size: size ?? 18, 'aria-hidden': true })
  function HubNavIcon({ size = sidebarIconSize } = {}) { return hubPlugIcon(size) }

  // Thin event-isolating wrapper around DSH Switch (36x20 rounded pill).
  function HubSwitch({ checked = false, label, disabled = false, onChange }) {
    return h('span', {
      className: 'kode-switch-stop',
      onClick: event => { event.stopPropagation() },
      onKeyDown: event => { if (event.key === 'Enter' || event.key === ' ') event.stopPropagation() },
    }, h(Switch, {
      checked: Boolean(checked),
      label: label || '',
      disabled: Boolean(disabled),
      onChange: next => { if (!disabled) onChange?.(next) },
    }))
  }

  function HubScopeBadge({ scope, botCount = 0 }) {
    if (scope === 'global') return h(SettingsTag, { tone: 'success' }, '全局生效')
    if (scope === 'bots') return h(SettingsTag, { tone: 'info' }, kodeT('仅 {n} 位伙伴', { n: botCount }))
    return h(SettingsTag, { tone: 'kind' }, '已停用')
  }

  function hubFormatUpdatedAt(ts) {
    if (!Number.isFinite(ts) || ts <= 0) return ''
    try {
      const d = new Date(ts)
      const mm = String(d.getMonth() + 1).padStart(2, '0')
      const dd = String(d.getDate()).padStart(2, '0')
      const hh = String(d.getHours()).padStart(2, '0')
      const mi = String(d.getMinutes()).padStart(2, '0')
      return `${mm}/${dd} ${hh}:${mi}`
    } catch { return '' }
  }

  function capabilityAccent(item, pendingMcpCount) {
    if (item.scope === 'disabled') return 'disabled'
    const hasBotErr = Object.values(item.botSyncStatus ?? {}).some(row => row?.state === 'error')
    if (item.syncState === 'failed' || hasBotErr) return 'error'
    if (item.conflicts?.length > 0 || (typeof pendingMcpCount === 'number' && pendingMcpCount > 0) || item.syncState === 'pending') return 'warn'
    if (item.scope === 'global') return 'global'
    return item.kind === 'skill' ? 'skill' : 'bots'
  }

  function useHubPopoverClose(open, anchorRef, onClose, { popoverRef, triggerRef } = {}) {
    const wasOpen = useRef(false)
    const mounted = useRef(true)
    useEffect(() => {
      mounted.current = true
      return () => { mounted.current = false }
    }, [])
    useEffect(() => {
      const prevOpen = wasOpen.current
      wasOpen.current = Boolean(open)
      if (!open) {
        if (prevOpen && mounted.current) {
          const trigger = triggerRef?.current ?? anchorRef?.current?.querySelector?.('button:not(:disabled)')
          if (trigger && typeof trigger.focus === 'function') trigger.focus()
        }
        return
      }
      const panel = popoverRef?.current
      if (panel) {
        const focusTarget = panel.querySelector?.('button:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex="-1"])') ?? panel
        if (focusTarget && typeof focusTarget.focus === 'function') focusTarget.focus()
      }
      if (typeof document === 'undefined') return
      const onPointerDown = event => {
        const container = anchorRef?.current ?? popoverRef?.current
        if (container && typeof container.contains === 'function' && !container.contains(event.target)) onClose?.()
      }
      const onKeyDown = event => {
        if (event.key === 'Escape') {
          event.stopPropagation?.()
          onClose?.()
        }
      }
      document.addEventListener?.('pointerdown', onPointerDown)
      document.addEventListener?.('keydown', onKeyDown)
      return () => {
        document.removeEventListener?.('pointerdown', onPointerDown)
        document.removeEventListener?.('keydown', onKeyDown)
      }
    }, [open])
  }

  function sourceAggregateSyncState(source) {
    const hasPackages = Array.isArray(source?.packages) && source.packages.length > 0
    const pkgs = hasPackages ? source.packages : [null]
    let hasPending = false
    let errorDetail = source?.error || ''
    for (const pkg of pkgs) {
      const info = normalizePluginScope(pkg, source)
      if (info.scope === 'disabled') continue
      const st = pluginSyncState(source, info)
      if (st === 'failed') {
        if (!errorDetail) {
          const failedBot = Object.values(info.botSyncStatus ?? {}).find(row => row?.state === 'error')
          errorDetail = failedBot?.error || ''
        }
        return { state: 'failed', errorDetail }
      }
      if (st === 'pending') hasPending = true
    }
    if (hasPending) return { state: 'pending', errorDetail: '' }
    return { state: 'synced', errorDetail: '' }
  }

  function HubSourcesCapsule({ sources = [], syncAllBusy = false, syncErrorCount = null, syncPendingCount = null, pendingMcpTotal = 0, onSyncAll, onOpenSources }) {
    const [open, setOpen] = useState(false)
    const anchorRef = useRef(null)
    const popoverRef = useRef(null)
    const triggerRef = useRef(null)
    useHubPopoverClose(open, anchorRef, () => setOpen(false), { popoverRef, triggerRef })

    const rows = sources.map(src => {
      const { state, errorDetail } = sourceAggregateSyncState(src)
      return { src, state, errorDetail }
    })
    const rowFailedCount = rows.filter(r => r.state === 'failed').length
    const rowPendingCount = rows.filter(r => r.state === 'pending').length
    const failedCount = typeof syncErrorCount === 'number' ? syncErrorCount : rowFailedCount
    const pendingCount = typeof syncPendingCount === 'number' ? syncPendingCount : rowPendingCount
    const capsuleState = failedCount > 0 ? 'error'
      : (pendingMcpTotal > 0 || pendingCount > 0) ? 'warn'
        : sources.length > 0 ? 'synced' : 'idle'
    const dotTone = failedCount > 0 ? 'error'
      : syncAllBusy ? 'syncing'
        : (pendingMcpTotal > 0 || pendingCount > 0) ? 'warn'
          : sources.length > 0 ? 'ok' : 'idle'
    const summaryText = syncAllBusy ? '同步中…'
      : failedCount > 0 ? kodeT('{n} 项同步失败', { n: failedCount })
        : pendingMcpTotal > 0 ? kodeT('MCP {n} 待授权', { n: pendingMcpTotal })
          : pendingCount > 0 ? kodeT('{n} 项待同步', { n: pendingCount })
            : sources.length > 0 ? kodeT('{n} 来源 · 已同步', { n: sources.length })
              : '尚未添加来源'

    return h('div', { className: 'kode-popover-anchor kode-hub-pop-anchor', ref: anchorRef },
      h('div', { className: 'kode-hub-sync-capsule', 'data-state': capsuleState },
        h('button', {
          type: 'button',
          ref: triggerRef,
          className: 'kode-hub-sync-capsule-main',
          'aria-expanded': open,
          'aria-controls': 'kode-hub-sources-popover',
          onClick: () => setOpen(v => !v),
        },
          h('span', { className: 'kode-memory-status-dot', 'data-tone': dotTone, 'aria-hidden': true }),
          h('span', { className: 'kode-hub-sync-capsule-label' }, summaryText)),
        h('button', {
          type: 'button',
          className: 'kode-hub-sync-capsule-btn',
          disabled: syncAllBusy,
          title: '全部同步',
          'aria-label': '全部同步',
          onClick: () => void onSyncAll?.(),
        }, h(IconRefreshOutlineRegular, { size: 12, className: syncAllBusy ? 'kode-spin' : undefined, 'aria-hidden': true }))),
      open && h('div', {
        id: 'kode-hub-sources-popover',
        ref: popoverRef,
        tabIndex: -1,
        className: 'kode-scope-popover kode-hub-pop',
        role: 'dialog',
        'aria-label': '插件来源状态',
      },
        h('div', { className: 'kode-scope-popover-head' },
          h('strong', null, kodeT('插件来源状态（{n}）', { n: sources.length })),
          h('button', { type: 'button', className: 'kode-scope-popover-close', 'aria-label': '关闭', onClick: () => setOpen(false) },
            h(IconCloseOutlineRegular, { size: 14, 'aria-hidden': true }))),
        rows.length > 0
          ? h('div', { className: 'kode-hub-pop-list' }, ...rows.map(({ src, state, errorDetail }) =>
              h('div', { key: src.id, className: 'kode-hub-pop-source-row', 'data-state': state },
                h('span', { className: 'kode-memory-status-dot', 'data-tone': state === 'failed' ? 'error' : state === 'pending' ? 'warn' : 'ok', 'aria-hidden': true }),
                h('div', { className: 'kode-hub-pop-source-copy' },
                  h('strong', null, src.id),
                  h('span', { className: 'kode-config-note' },
                    state === 'failed' ? (errorDetail || '原生插件同步失败')
                      : state === 'pending' ? '待同步'
                        : kodeT('已同步 · {n} 个插件', { n: Array.isArray(src.packages) ? src.packages.length : 0 }))))))
          : h('p', { className: 'kode-config-note kode-hub-pop-note' }, '尚未添加插件来源；可在「插件来源」中登记 Git 仓库或本地目录。'),
        h('div', { className: 'kode-scope-popover-foot' },
          h(Button, { type: 'button', size: 'sm', variant: 'outline', onClick: () => { setOpen(false); onOpenSources?.() } }, '管理来源'),
          h(Button, { type: 'button', size: 'sm', variant: 'primary', disabled: syncAllBusy, onClick: () => { setOpen(false); void onSyncAll?.() } },
            syncAllBusy ? '同步中…' : '全部同步'))))
  }

  function HubRulesPopover() {
    const [open, setOpen] = useState(false)
    const anchorRef = useRef(null)
    const popoverRef = useRef(null)
    useHubPopoverClose(open, anchorRef, () => setOpen(false), { popoverRef })

    return h('div', { className: 'kode-popover-anchor kode-hub-pop-anchor', ref: anchorRef },
      h(Button, {
        type: 'button',
        size: 'sm',
        variant: 'outline',
        className: 'kode-hub-rules-btn',
        title: '作用域隔离规则',
        'aria-expanded': open,
        'aria-controls': 'kode-hub-rules-popover',
        onClick: () => setOpen(v => !v),
      },
        h(IconInfoOutlineRegular, { size: 13, 'aria-hidden': true }),
        h('span', { className: 'kode-hub-hide-md' }, '隔离规则')),
      open && h('div', {
        id: 'kode-hub-rules-popover',
        ref: popoverRef,
        tabIndex: -1,
        className: 'kode-scope-popover kode-hub-pop kode-hub-rules-popover',
        role: 'dialog',
        'aria-label': '作用域隔离规则',
      },
        h('div', { className: 'kode-scope-popover-head' },
          h('strong', null, '作用域隔离规则'),
          h('button', { type: 'button', className: 'kode-scope-popover-close', 'aria-label': '关闭', onClick: () => setOpen(false) },
            h(IconCloseOutlineRegular, { size: 14, 'aria-hidden': true }))),
        h('ol', { className: 'kode-hub-rules-list' },
          h('li', null, h('strong', null, '普通工作区：'), '普通工作区只加载全局能力，不加载伙伴专属插件。'),
          h('li', null, h('strong', null, '子会话继承：'), '「子会话 / 定时 Watch 继承」默认关闭，可按能力单独开启。'),
          h('li', null, h('strong', null, '同名优先级：'), h('code', { className: 'kode-hub-mono-pill' }, '伙伴插件 > 伙伴独立技能 > 全局技能')))))
  }

  function CapabilityConflictBanner({ conflicts = [], bots = [], busy = false, onResolve }) {
    if (!conflicts.length) return null
    const botName = id => bots.find(b => b.id === id)?.name || id
    return h(React.Fragment, null, ...conflicts.map(conflict =>
      h('div', { key: conflict.id || `${conflict.botId}:${conflict.skillSlug}`, className: 'kode-inline-alert kode-inline-alert-warn', role: 'status' },
        h('span', { className: 'kode-inline-alert-copy' },
          h(IconWarningOutlineRegular, { size: 14, className: 'kode-inline-alert-icon', 'aria-hidden': true }),
          h('span', null, kodeT('同名技能冲突：{name} 私有目录已有 {source} · {slug}，当前优先加载插件版本（优先级：伙伴插件 > 伙伴独立技能 > 全局技能）。',
            { name: botName(conflict.botId), source: conflict.existingSource || kodeT('本地技能'), slug: conflict.skillSlug }))),
        typeof onResolve === 'function' && h(Button, {
          type: 'button',
          size: 'sm',
          variant: 'outline',
          disabled: busy,
          onClick: () => void onResolve(conflict),
        }, '清理重复副本'))))
  }

  function ActiveSessionReloadNotice({ bots = [], reloading = false, notice = '', error = '', onReload, onDismiss }) {
    if (!bots.length) return null
    const names = bots.map(b => b.name || b.id).join('、')
    return h('div', { className: 'kode-bot-sync-notice kode-hub-reload-notice', role: 'status' },
      h('div', { className: 'kode-hub-reload-copy' },
        h('strong', null, '已更新伙伴插件配置'),
        h('span', { className: 'kode-secondary' },
          notice || kodeT('「{names}」有运行中的主对话：新会话将立即生效，当前主对话需重载会话进程后加载最新插件。', { names })),
        error && h(Failure, { text: error })),
      h('div', { className: 'kode-hub-reload-actions' },
        h(Button, { type: 'button', size: 'sm', variant: 'primary', disabled: reloading, onClick: () => void onReload?.() },
          reloading ? '正在重载…' : '重载会话进程'),
        typeof onDismiss === 'function' && h(Button, { type: 'button', size: 'sm', variant: 'ghost', disabled: reloading, onClick: onDismiss }, '稍后')))
  }

  function pluginSyncState(source, info) {
    if (source?.error) return 'failed'
    if (Object.values(source?.nativeStatus ?? {}).some(status => typeof status === 'string' && status.startsWith('failed:'))) return 'failed'
    if (Object.values(info?.botSyncStatus ?? {}).some(row => row?.state === 'error')) return 'failed'
    const targets = Array.isArray(source?.targets) ? source.targets : []
    const syncedTargets = Array.isArray(source?.syncedTargets) ? source.syncedTargets : null
    const targetsPending = syncedTargets && (syncedTargets.length !== targets.length || targets.some(target => !syncedTargets.includes(target)))
    if (!source?.updatedAt || targetsPending || Object.values(info?.botSyncStatus ?? {}).some(row => row?.state === 'pending')) return 'pending'
    return 'synced'
  }

  function buildHubCapabilities({ hubData, bots = [], globalSkills = [] }) {
    const items = []
    const packageToggle = Boolean(hubData?.capabilities?.packageToggle)
    const botList = Array.isArray(bots) ? bots : []
    const globalSkillList = Array.isArray(globalSkills) ? globalSkills : []
    for (const source of hubData?.sources ?? []) {
      const pkgs = Array.isArray(source.packages) && source.packages.length
        ? source.packages
        : [{ key: null, path: '.', name: source.id, displayName: source.id, skills: (source.skills ?? []).map(name => ({ name })), agents: [], hooks: [], commands: [], rules: [], mcp: [] }]
      for (const pkg of pkgs) {
        const pkgKey = sourcePackageKey(pkg, packageToggle)
        const stableId = `${source.id}:${pkgKey ?? pkg.path ?? pkg.name ?? source.id}`
        const info = normalizePluginScope(pkg, source)
        if (info.scope === 'bots' && info.botIds.length) rememberScopeBots(stableId, info.botIds)
        else if (info.lastBotIds.length && !rememberedScopeBots.has(stableId)) rememberScopeBots(stableId, info.lastBotIds)
        const name = pkg.displayName || pkg.name || pkg.path || pkg.key || source.id
        const conflicts = computeCapabilityConflicts(pkg, source, botList)
        items.push({
          id: stableId,
          kind: 'plugin',
          source,
          pkg,
          packageKey: pkgKey,
          sourceId: source.id,
          name,
          alias: pkg.name && pkg.name !== name ? pkg.name : source.id !== name ? source.id : '',
          version: pkg.version ? (/^v/i.test(pkg.version) ? pkg.version : `v${pkg.version}`) : '',
          description: pkg.description || pkg.longDescription || '',
          scope: info.scope,
          botIds: info.botIds,
          lastBotIds: getRememberedScopeBots(stableId, info.lastBotIds),
          inheritToChildren: info.inheritToChildren,
          includeNonBot: false,
          botSyncStatus: info.botSyncStatus,
          syncState: pluginSyncState(source, info),
          conflicts,
          skills: pkg.skills ?? [],
          agents: pkg.agents ?? [],
          hooks: pkg.hooks ?? [],
          commands: pkg.commands ?? [],
          rules: pkg.rules ?? [],
          mcp: pkg.mcp ?? [],
        })
      }
    }
    const skillGroups = new Map()
    for (const skill of globalSkillList) {
      if (!skill?.slug) continue
      skillGroups.set(skill.slug, {
        id: `skill:${skill.slug}`,
        kind: 'skill',
        slug: skill.slug,
        name: skill.name || skill.slug,
        origin: skill.source === 'local' ? '本地技能' : 'SkillHub',
        skillSource: skill.source || 'skillhub',
        path: skill.path || '',
        sourceId: skill.source || 'skillhub',
        version: '',
        description: skill.description || '',
        scope: 'global',
        botIds: [],
        privateBotIds: [],
        lastBotIds: [],
        inheritToChildren: Boolean(skill.inheritToChildren === true),
        includeNonBot: false,
        botSyncStatus: {},
        conflicts: [],
        skills: [{ name: skill.slug }],
        agents: [],
        hooks: [],
        commands: [],
        rules: [],
        mcp: [],
      })
    }
    for (const bot of botList) {
      for (const skill of bot.skills ?? []) {
        if (!skill?.slug) continue
        if (!skillGroups.has(skill.slug)) {
          skillGroups.set(skill.slug, {
            id: `skill:${skill.slug}`,
            kind: 'skill',
            slug: skill.slug,
            name: skill.name || skill.slug,
            origin: skill.source === 'local' ? '本地技能' : 'SkillHub',
            skillSource: skill.source || 'skillhub',
            path: skill.path || '',
            sourceId: skill.source || 'skillhub',
            version: '',
            description: skill.description || '',
            scope: 'bots',
            botIds: [],
            privateBotIds: [],
            lastBotIds: [],
            inheritToChildren: Boolean(skill.inheritToChildren === true),
            includeNonBot: false,
            botSyncStatus: {},
            conflicts: [],
            skills: [{ name: skill.slug }],
            agents: [],
            hooks: [],
            commands: [],
            rules: [],
            mcp: [],
          })
        }
        const entry = skillGroups.get(skill.slug)
        if (entry.scope === 'global') {
          if (!entry.privateBotIds.includes(bot.id)) entry.privateBotIds.push(bot.id)
        } else {
          if (!entry.botIds.includes(bot.id)) entry.botIds.push(bot.id)
          if (skill.inheritToChildren === true) entry.inheritToChildren = true
        }
      }
    }
    for (const entry of skillGroups.values()) {
      if (entry.scope === 'bots' && entry.botIds.length) rememberScopeBots(entry.id, entry.botIds)
      entry.lastBotIds = getRememberedScopeBots(entry.id, entry.botIds.length ? entry.botIds : entry.privateBotIds)
      items.push(entry)
    }
    return items
  }

  async function writePackageScope({ hubData, source, pkg, scope, botIds = [], inheritToChildren = false, host = 'local' }) {
    const packageToggle = Boolean(hubData?.capabilities?.packageToggle)
    const packageKey = sourcePackageKey(pkg, packageToggle)
    if (supportsBotScopedPlugins(hubData)) {
      const action = packageKey ? 'set-package-scope' : 'set-source-scope'
      return hubCall({
        action,
        id: source.id,
        ...(packageKey ? { packageKey } : {}),
        scope,
        botIds: scope === 'bots' ? [...new Set(botIds)] : [],
        inheritToChildren: Boolean(inheritToChildren),
        includeNonBot: false,
        release: source.release,
      }, host)
    }
    if (!packageKey) throw new Error('此主机的 Kode 服务版本较旧，更新 Kode 服务后才能调整插件作用域。')
    return hubCall({
      action: 'set-package-enabled',
      id: source.id,
      packageKey,
      enabled: scope !== 'disabled',
      release: source.release,
    }, host)
  }

  async function resolveHubSkillConflict({ conflict, sourceId, packageKey, host = 'local' }) {
    try {
      const next = await hubCall({
        action: 'resolve-skill-conflict',
        botId: conflict.botId,
        skillSlug: conflict.skillSlug,
        strategy: 'prefer-plugin',
        ...(sourceId ? { sourceId } : {}),
        ...(packageKey ? { packageKey } : {}),
      }, host)
      if (next?.sources) publishHubData(host, next)
      if (typeof refreshBots === 'function') void refreshBots(host && host !== 'local' ? { host } : undefined)
      return next
    } catch (error) {
      if (typeof botsCall === 'function' && /Unknown operation|不支持|404/i.test(String(error?.message || ''))) {
        const view = await botsCall({ action: 'skill_remove', id: conflict.botId, slug: conflict.skillSlug }, host)
        if (Array.isArray(view?.bots) && typeof publishBots === 'function') publishBots({ data: view, error: '' }, host)
        return view
      }
      throw error
    }
  }

  const DETAIL_MCP_STATUS_TIMEOUT = 30000

  async function reloadActiveBotSessions(targetBots = [], host = 'local') {
    const active = targetBots.filter(bot => bot?.id && (bot?.main_session_id || (Array.isArray(bot?.sessions) && bot.sessions.length > 0)))
    if (!active.length || typeof botsCall !== 'function') return { ok: [], failed: [] }
    const ok = [], failed = []
    for (const bot of active) {
      try {
        let view
        try {
          view = await botsCall({
            action: 'sync_bot_sessions',
            id: bot.id,
            ...(bot.main_session_id ? { session_id: bot.main_session_id } : {}),
            reload_process: true,
          }, host)
        } catch (err) {
          if (bot.main_session_id && /Unknown (?:bot )?action|未知|不支持|404/i.test(String(err?.message || ''))) {
            view = await botsCall({ action: 'sync_main', id: bot.id, session_id: bot.main_session_id, reload_process: true }, host)
          } else {
            throw err
          }
        }
        if (Array.isArray(view?.bots) && typeof publishBots === 'function') publishBots({ data: view, error: '' }, host)
        if (typeof directory === 'function') {
          const ids = new Set([bot.main_session_id, ...(view?.syncedSessionIds ?? [])].filter(Boolean))
          for (const sid of ids) await directory(sid, host).load(true).catch(() => {})
        }
        ok.push(bot)
      } catch (err) {
        failed.push({ bot, error: err?.message || '重载失败' })
      }
    }
    return { ok, failed }
  }

  function CapabilityScopeControl({
    item,
    bots = [],
    botScopedPlugins = true,
    draftSelecting = false,
    busyKeys = {},
    errorByBot = {},
    pendingConfirm = null,
    onScopeChange,
    onToggleBot,
    onConfirmDisableLast,
    onCancelConfirm,
    onToggleInherit,
    onUpdateService,
  }) {
    const isPlugin = item.kind === 'plugin'
    const canBotScope = !isPlugin || botScopedPlugins
    const visualScope = draftSelecting ? 'bots' : item.scope
    const isConfirmDisable = pendingConfirm?.kind === 'disable-last' && pendingConfirm.targetId === item.id
    const botErrors = Object.entries(errorByBot).filter(([, msg]) => Boolean(msg))
    return h('div', { className: 'kode-cap-scope-zone' },
      h('div', { className: 'kode-cap-scope-top' },
        h('div', { className: 'kode-scope-group' },
          h('span', { className: 'kode-scope-label' }, '安装作用域'),
          h('div', { className: 'kode-segmented', role: 'radiogroup', 'aria-label': kodeT('{name} 安装作用域', { name: item.name }) },
            h('button', {
              type: 'button',
              role: 'radio',
              'aria-checked': visualScope === 'global',
              disabled: Boolean(busyKeys[item.id]) || (isPlugin && !item.packageKey && !botScopedPlugins),
              onClick: () => onScopeChange?.(item, 'global'),
            }, '全局'),
            h('button', {
              type: 'button',
              role: 'radio',
              'aria-checked': visualScope === 'bots',
              disabled: Boolean(busyKeys[item.id]) || !canBotScope,
              title: canBotScope ? '仅面向指定伙伴安装，普通工作区不加载' : '更新 Kode 服务后支持分伙伴安装插件',
              onClick: () => onScopeChange?.(item, 'bots'),
            }, '仅指定伙伴'),
            h('button', {
              type: 'button',
              role: 'radio',
              'aria-checked': visualScope === 'disabled',
              disabled: Boolean(busyKeys[item.id]) || (isPlugin && !item.packageKey && !botScopedPlugins),
              onClick: () => onScopeChange?.(item, 'disabled'),
            }, '停用')),
          !canBotScope && h('span', { className: 'kode-config-note kode-hub-legacy-inline' },
            '旧版服务仅支持全局启停',
            typeof onUpdateService === 'function' && h(Button, { type: 'button', size: 'sm', variant: 'ghost', onClick: onUpdateService }, '更新 Kode 服务'))),
        visualScope !== 'disabled' && h('div', { className: 'kode-inherit-toggle-wrap', 'data-on': item.inheritToChildren ? 'true' : 'false' },
          h('strong', null, '子会话 / 定时 Watch 继承'),
          h('span', { className: 'kode-inherit-state-text' }, item.inheritToChildren ? '已开启' : '默认不继承'),
          h(HubSwitch, {
            checked: item.inheritToChildren,
            label: `${item.name} 子会话与定时 Watch 继承开关`,
            disabled: Boolean(busyKeys[item.id]) || (isPlugin && !botScopedPlugins),
            onChange: next => onToggleInherit?.(item, next),
          }))),
      visualScope === 'global'
        ? h('div', { className: 'kode-bot-pills-row' },
            h('span', { className: 'kode-scope-label' }, '生效对象'),
            h(SettingsTag, { tone: 'success' }, '普通工作区'),
            ...bots.map(bot =>
              h('span', {
                key: bot.id,
                className: 'kode-bot-scope-pill',
                'data-inherited': 'true',
                title: '全局生效中，切为「仅指定伙伴」可单独裁剪',
              },
                typeof BotAvatar === 'function' ? h(BotAvatar, { bot, size: 20 }) : null,
                h('span', null, bot.name),
                h('span', { className: 'kode-bot-pill-mark', 'aria-hidden': true }, h(IconCheckOutlineRegular, { size: 13 })))),
            !bots.length && h('span', { className: 'kode-config-note' }, '对普通工作区及本机所有伙伴生效'))
        : h('div', { className: 'kode-bot-pills-row', role: 'group', 'aria-label': `为 ${item.name} 选择安装伙伴`, 'data-draft-selecting': draftSelecting ? 'true' : undefined },
            h('span', { className: 'kode-scope-label' }, draftSelecting ? '选择伙伴' : visualScope === 'bots' ? '安装伙伴' : '点选激活'),
            ...bots.map(bot => {
              const checked = !draftSelecting && item.scope === 'bots' && item.botIds.includes(bot.id)
              const busy = Boolean(busyKeys[`${item.id}:${bot.id}`] || busyKeys[item.id])
              const syncErr = errorByBot[bot.id] || (item.botSyncStatus?.[bot.id]?.state === 'error' ? (item.botSyncStatus[bot.id].error || '同步失败') : '')
              return h('button', {
                key: bot.id,
                type: 'button',
                role: 'checkbox',
                className: 'kode-bot-scope-pill',
                'aria-checked': checked,
                'aria-busy': busy || undefined,
                'data-busy': busy ? 'true' : undefined,
                'data-error': syncErr ? 'true' : undefined,
                disabled: busy || !canBotScope,
                title: syncErr
                  ? `${bot.name} 失败：${syncErr}（点击重试）`
                  : checked
                    ? `点击将 ${item.name} 从「${bot.name}」移出`
                    : `点击仅面向「${bot.name}」安装 ${item.name}（普通工作区不加载）`,
                onClick: () => onToggleBot?.(item, bot),
              },
                typeof BotAvatar === 'function' ? h(BotAvatar, { bot, size: 20 }) : null,
                h('span', null, bot.name),
                syncErr && h('span', { className: 'kode-bot-pill-err' }, '重试'),
                h('span', { className: 'kode-bot-pill-mark', 'aria-hidden': true },
                  busy
                    ? h(IconLoadingOutlineRegular, { size: 13, className: 'kode-spin' })
                    : syncErr
                      ? h(IconWarningOutlineRegular, { size: 13 })
                      : checked
                        ? h(IconCheckOutlineRegular, { size: 13 })
                        : h(IconPlusOutlineRegular, { size: 12 })))
            }),
            !bots.length && h('span', { className: 'kode-config-note' }, '当前还没有伙伴，请先到「伙伴」页创建。')),
      draftSelecting && h('p', { className: 'kode-config-note', role: 'status' }, '请点选至少 1 位伙伴以仅面向指定伙伴生效（普通工作区只加载全局能力，不加载伙伴专属插件）。'),
      botErrors.map(([botId, msg]) => {
        const botName = bots.find(b => b.id === botId)?.name || botId
        return h('div', { key: botId, className: 'kode-inline-alert kode-inline-alert-error', role: 'alert' },
          h('span', null, `「${botName}」操作失败：${msg}`))
      }),
      isConfirmDisable && h('div', { className: 'kode-inline-confirm kode-hub-inline-confirm', role: 'alert' },
        h('span', null, `取消最后一个伙伴后将停用「${item.name}」（不删除来源仓库），确认？`),
        h(Button, { type: 'button', size: 'sm', variant: 'outline', onClick: () => onCancelConfirm?.() }, '取消'),
        h(Button, { type: 'button', size: 'sm', variant: 'primary', className: 'kode-delete', onClick: () => onConfirmDisableLast?.(item) }, '确认停用')))
  }

  function ScopeInstallPopover({ skill, bots = [], existingCap = null, pluginProvidersByBot = {}, open = false, busy = false, onClose, onConfirm }) {
    const initialBots = existingCap?.botIds?.length
      ? [...existingCap.botIds]
      : (bots.length ? [bots[0].id] : [])
    const [scope, setScope] = useState(() => (existingCap?.scope === 'global' ? 'global' : 'bots'))
    const [botIds, setBotIds] = useState(initialBots)
    const [inheritToChildren, setInheritToChildren] = useState(() => Boolean(existingCap?.inheritToChildren === true))
    const popoverRef = useRef(null)
    const triggerRef = useRef(null)
    const wasOpen = useRef(false)
    const mounted = useRef(true)
    useEffect(() => {
      mounted.current = true
      return () => { mounted.current = false }
    }, [])
    useEffect(() => {
      if (!open) return
      setScope(existingCap?.scope === 'global' ? 'global' : 'bots')
      setBotIds(existingCap?.botIds?.length ? [...existingCap.botIds] : (bots.length ? [bots[0].id] : []))
      setInheritToChildren(Boolean(existingCap?.inheritToChildren === true))
    }, [open, skill?.slug])
    useEffect(() => {
      const prevOpen = wasOpen.current
      wasOpen.current = Boolean(open)
      if (!open) {
        if (prevOpen && mounted.current) {
          const trigger = triggerRef.current
          if (trigger && typeof trigger.focus === 'function') trigger.focus()
        }
        return
      }
      const panel = popoverRef.current
      const anchor = panel?.parentElement ?? panel
      triggerRef.current = anchor?.querySelector?.(':scope > button:not(:disabled)') ?? anchor?.querySelector?.('button:not(:disabled)') ?? null
      if (panel) {
        const focusTarget = panel.querySelector?.('button:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex="-1"])') ?? panel
        if (focusTarget && typeof focusTarget.focus === 'function') focusTarget.focus()
      }
      if (typeof document === 'undefined') return
      const onPointerDown = event => {
        const container = popoverRef.current?.parentElement ?? popoverRef.current
        if (container && typeof container.contains === 'function' && !container.contains(event.target)) onClose?.()
      }
      const onKeyDown = event => {
        if (event.key === 'Escape') {
          event.stopPropagation?.()
          onClose?.()
        }
      }
      document.addEventListener?.('pointerdown', onPointerDown)
      document.addEventListener?.('keydown', onKeyDown)
      return () => {
        document.removeEventListener?.('pointerdown', onPointerDown)
        document.removeEventListener?.('keydown', onKeyDown)
      }
    }, [open])
    if (!open) return null
    const toggleBot = id => setBotIds(prev => prev.includes(id) ? prev.filter(item => item !== id) : [...prev, id])
    return h('div', { ref: popoverRef, tabIndex: -1, className: 'kode-scope-popover kode-hub-install-popover', role: 'dialog', 'aria-label': kodeT('选择 {name} 安装范围', { name: skill.name || skill.slug }) },
      h('div', { className: 'kode-scope-popover-head' },
        h('div', { className: 'kode-scope-popover-title' },
          h('strong', null, '选择安装作用域'),
          h('span', { className: 'kode-config-note kode-scope-popover-sub' }, skill.name || skill.slug)),
        h('button', { type: 'button', className: 'kode-scope-popover-close', 'aria-label': '关闭', onClick: onClose },
          h(IconCloseOutlineRegular, { size: 14, 'aria-hidden': true }))),
      h('div', { className: 'kode-scope-popover-radios', role: 'radiogroup', 'aria-label': '安装作用域' },
        h('button', {
          type: 'button',
          role: 'radio',
          className: 'kode-pop-radio',
          'data-tone': 'global',
          'aria-checked': scope === 'global',
          disabled: busy,
          onClick: () => setScope('global'),
        },
          h('span', { className: 'kode-radio-dot', 'aria-hidden': true }),
          h('span', { className: 'kode-pop-radio-copy' },
            h('strong', null, '全局安装'),
            h('span', { className: 'kode-config-note' }, '普通工作区与全部伙伴均可用'))),
        h('button', {
          type: 'button',
          role: 'radio',
          className: 'kode-pop-radio',
          'data-tone': 'bots',
          'aria-checked': scope === 'bots',
          disabled: busy,
          onClick: () => setScope('bots'),
        },
          h('span', { className: 'kode-radio-dot', 'aria-hidden': true }),
          h('span', { className: 'kode-pop-radio-copy' },
            h('strong', null, '仅安装给指定伙伴'),
            h('span', { className: 'kode-config-note' }, '普通工作区不加载，隔离生效')))),
      scope === 'bots' && h('div', { className: 'kode-pop-bot-list', role: 'group', 'aria-label': '选择伙伴' },
        ...bots.map(bot => {
          const checked = botIds.includes(bot.id)
          const provider = pluginProvidersByBot[bot.id]
          return h('button', {
            key: bot.id,
            type: 'button',
            role: 'checkbox',
            className: 'kode-pop-bot-row',
            'aria-checked': checked,
            disabled: busy,
            onClick: () => toggleBot(bot.id),
          },
            h('span', { className: 'kode-custom-check', 'aria-hidden': true }, checked ? h(IconCheckOutlineRegular, { size: 11 }) : null),
            typeof BotAvatar === 'function' ? h(BotAvatar, { bot, size: 18 }) : null,
            h('span', { className: 'kode-pop-bot-name' }, bot.name),
            provider && h(SettingsTag, { tone: 'warning' }, `已有 ${provider}`))
        }),
        !bots.length && h('p', { className: 'kode-config-note' }, '当前还没有可安装的伙伴。')),
      h('div', { className: 'kode-scope-popover-inherit' },
        h('span', null, '子会话 / 定时 Watch 继承'),
        h(HubSwitch, {
          checked: inheritToChildren,
          label: `${skill.name || skill.slug} 子会话与定时 Watch 继承`,
          disabled: busy,
          onChange: setInheritToChildren,
        })),
      h('div', { className: 'kode-scope-popover-foot' },
        h(Button, { type: 'button', size: 'sm', variant: 'outline', disabled: busy, onClick: onClose }, '取消'),
        h(Button, {
          type: 'button',
          size: 'sm',
          variant: 'primary',
          disabled: busy || (scope === 'bots' && !botIds.length),
          onClick: () => void onConfirm?.({ scope, botIds: scope === 'bots' ? botIds : [], inheritToChildren }),
        }, busy ? '安装中…' : scope === 'global' ? '全局安装' : kodeT('确认安装 ({n})', { n: botIds.length }))))
  }

  function HubMatrixView({ items = [], bots = [], botScopedPlugins = true, draftSelectingIds = {}, busyKeys = {}, onScopeChange, onToggleBot, onToggleInherit, onOpenDetail }) {
    return h('div', { className: 'kode-hub-matrix' },
      h('div', { className: 'kode-matrix-wrap' },
        h('table', { className: 'kode-matrix-table' },
          h('thead', null,
            h('tr', null,
              h('th', null, '能力项（插件包 / 单体技能）'),
              h('th', null, '全局', h('br'), h('span', { className: 'kode-matrix-subhead' }, '含普通工作区')),
              ...bots.map(bot =>
                h('th', { key: bot.id },
                  h('div', { className: 'kode-matrix-col-bot' },
                    typeof BotAvatar === 'function' ? h(BotAvatar, { bot, size: 22 }) : null,
                    h('span', null, bot.name)))),
              h('th', null, '子会话 / Watch', h('br'), h('span', { className: 'kode-matrix-subhead' }, '默认不继承')))),
          h('tbody', null, ...items.map(item => {
            const isPlugin = item.kind === 'plugin'
            const canBotScope = !isPlugin || botScopedPlugins
            const draftSelecting = Boolean(draftSelectingIds[item.id])
            const visualScope = draftSelecting ? 'bots' : item.scope
            return h('tr', { key: item.id, 'data-draft-selecting': draftSelecting ? 'true' : undefined },
              h('td', null,
                h('div', { className: 'kode-matrix-cap-cell' },
                  h('span', { className: 'kode-cap-icon is-compact', 'aria-hidden': true }, (item.name || 'P').slice(0, 1).toUpperCase()),
                  h('div', { className: 'kode-matrix-cap-info' },
                    h('div', { className: 'kode-matrix-cap-title' },
                      h('strong', null, item.name),
                      h(SettingsTag, { tone: isPlugin ? 'info' : 'kind' }, isPlugin ? '插件' : (item.origin || 'Skill')),
                      draftSelecting && h(SettingsTag, { tone: 'warning', role: 'status' }, '选择伙伴')),
                    h('div', { className: 'kode-config-note' },
                      draftSelecting
                        ? '请点选至少 1 位伙伴以仅面向指定伙伴生效'
                        : item.version || item.alias || item.sourceId,
                      !draftSelecting && isPlugin && typeof onOpenDetail === 'function' && h(React.Fragment, null,
                        ' · ',
                        h('button', { type: 'button', className: 'kode-hub-link-btn', onClick: () => onOpenDetail(item) }, '查看详情')))))),
              h('td', null,
                h('button', {
                  type: 'button',
                  role: 'checkbox',
                  className: 'kode-matrix-cell-btn',
                  'aria-checked': visualScope === 'global',
                  'data-global': visualScope === 'global' ? 'true' : undefined,
                  'aria-label': `${item.name} 全局生效`,
                  disabled: Boolean(busyKeys[item.id]) || (isPlugin && !item.packageKey && !botScopedPlugins),
                  onClick: () => onScopeChange?.(item, visualScope === 'global' ? (canBotScope ? 'bots' : 'disabled') : 'global'),
                }, visualScope === 'global' ? h(IconCheckOutlineRegular, { size: 13, 'aria-hidden': true }) : null)),
              ...bots.map(bot => {
                const busy = Boolean(busyKeys[`${item.id}:${bot.id}`] || busyKeys[item.id])
                if (visualScope === 'global') {
                  if (!canBotScope) {
                    return h('td', { key: bot.id }, h('span', { className: 'kode-matrix-inherited-dot' }, '全局'))
                  }
                  return h('td', { key: bot.id },
                    h('button', {
                      type: 'button',
                      role: 'checkbox',
                      className: 'kode-matrix-inherited-btn',
                      'aria-checked': true,
                      'data-inherited': 'true',
                      'aria-label': `全局生效中，点击切换为仅面向 ${bot.name} 启用 ${item.name}`,
                      title: `全局生效中，点击切换为仅对 ${bot.name} 生效`,
                      disabled: busy,
                      onClick: () => onToggleBot?.(item, bot),
                    }, busy
                      ? h(IconLoadingOutlineRegular, { size: 13, className: 'kode-spin', 'aria-hidden': true })
                      : h('span', { className: 'kode-matrix-inherited-dot' }, '全局')))
                }
                const checked = !draftSelecting && item.scope === 'bots' && item.botIds.includes(bot.id)
                return h('td', { key: bot.id },
                  h('button', {
                    type: 'button',
                    role: 'checkbox',
                    className: 'kode-matrix-cell-btn',
                    'aria-checked': checked,
                    'aria-label': `为 ${bot.name} ${checked ? '取消' : '启用'} ${item.name}`,
                    disabled: busy || !canBotScope,
                    onClick: () => onToggleBot?.(item, bot),
                  }, busy
                    ? h(IconLoadingOutlineRegular, { size: 13, className: 'kode-spin', 'aria-hidden': true })
                    : checked ? h(IconCheckOutlineRegular, { size: 13, 'aria-hidden': true }) : null))
              }),
              h('td', null,
                visualScope === 'disabled'
                  ? h('span', { className: 'kode-config-note' }, '—')
                  : h(HubSwitch, {
                      checked: item.inheritToChildren,
                      label: `${item.name} 子会话与定时 Watch 继承`,
                      disabled: Boolean(busyKeys[item.id]) || (isPlugin && !botScopedPlugins),
                      onChange: next => onToggleInherit?.(item, next),
                    })))
          })))),
      h('p', { className: 'kode-config-note kode-matrix-footnote' },
        '说明：普通工作区只加载全局能力，不加载伙伴专属插件；取消「全局」将自动恢复此前的指定伙伴勾选记录，首次切换可直接点选目标伙伴。'))
  }

  function CapabilityCard({
    item,
    bots = [],
    botScopedPlugins = true,
    draftSelecting = false,
    editing = false,
    detailOpen = false,
    busyKeys = {},
    errorByBot = {},
    pendingConfirm = null,
    pendingMcpCount = null,
    onToggleEdit,
    onToggleDetail,
    onScopeChange,
    onToggleBot,
    onConfirmDisableLast,
    onCancelConfirm,
    onToggleInherit,
    onResolveConflict,
    onOpenDetail,
    onUpdateService,
  }) {
    const isPlugin = item.kind === 'plugin'
    const accent = capabilityAccent(item, pendingMcpCount)
    const isConfirmDisable = pendingConfirm?.kind === 'disable-last' && pendingConfirm.targetId === item.id
    const scopeDrawerOpen = Boolean(editing || draftSelecting || isConfirmDisable)
    const hasBotErr = item.scope !== 'disabled' && (Object.values(errorByBot ?? {}).some(Boolean) || Object.values(item.botSyncStatus ?? {}).some(row => row?.state === 'error'))
    const shouldSpan = Boolean(scopeDrawerOpen || detailOpen || item.conflicts?.length > 0 || accent === 'error' || hasBotErr)

    const summaryPills = []
    if (isPlugin) {
      if (item.skills.length) summaryPills.push(`${item.skills.length} Skills`)
      if (item.agents.length) summaryPills.push(`${item.agents.length} Subagents`)
      if (item.hooks.length) summaryPills.push(`${item.hooks.length} Hooks`)
      if (item.commands.length) summaryPills.push(`${item.commands.length} Cmds`)
      if (item.rules?.length) summaryPills.push(`${item.rules.length} Rules`)
      if (item.mcp.length) summaryPills.push(`${item.mcp.length} MCP`)
    } else {
      summaryPills.push('1 Skill')
    }

    const assignedBots = item.scope === 'bots'
      ? item.botIds.map(id => bots.find(b => b.id === id) || { id, name: id })
      : []

    const statusBadge = isPlugin && item.scope !== 'disabled'
      ? (item.syncState === 'failed'
          ? h(SettingsTag, { tone: 'error' }, '同步失败')
          : item.syncState === 'pending'
            ? h(SettingsTag, { tone: 'warning' }, '待同步')
            : typeof pendingMcpCount === 'number' && pendingMcpCount > 0
              ? h('button', { type: 'button', className: 'kode-hub-mcp-badge', onClick: () => onOpenDetail?.(item) },
                  kodeT('MCP: {n} 项待授权', { n: pendingMcpCount }))
              : item.mcp.length > 0 && pendingMcpCount == null
                ? h('button', { type: 'button', className: 'kode-hub-mcp-badge', onClick: () => onOpenDetail?.(item) },
                    kodeT('MCP: {n} 项待检测', { n: item.mcp.length }))
                : h(SettingsTag, { tone: 'success' }, '✓ 已同步'))
      : null

    const skillNames = (item.skills ?? []).map(s => (typeof s === 'string' ? s : (s?.slug ?? s?.name))).filter(Boolean)
    const agentNames = (item.agents ?? []).map(a => (typeof a === 'string' ? a : a?.name)).filter(Boolean)
    const cmdNames = (item.commands ?? []).map(c => (typeof c === 'string' ? c : c?.name)).filter(Boolean)
    const hookNames = (item.hooks ?? []).map(hk => (typeof hk === 'string' ? hk : hk?.name)).filter(Boolean)
    const ruleNames = (item.rules ?? []).map(r => (typeof r === 'string' ? r : r?.name)).filter(Boolean)
    const declaredCount = skillNames.length + agentNames.length + cmdNames.length + hookNames.length + ruleNames.length
    const updatedLabel = isPlugin ? hubFormatUpdatedAt(item.source?.updatedAt) : ''

    return h('article', {
      className: 'kode-cap-card',
      'data-scope': item.scope,
      'data-kind': item.kind,
      'data-accent': accent,
      'data-alert': accent === 'warn' || accent === 'error' ? accent : undefined,
      'data-span': shouldSpan ? 'true' : undefined,
    },
      h('div', { className: 'kode-cap-card-head' },
        h('div', { className: 'kode-cap-head-left' },
          h('span', { className: 'kode-cap-glyph' + (isPlugin ? '' : ' is-skill'), 'aria-hidden': true }, (item.name || 'P').slice(0, 1).toUpperCase()),
          h('span', { className: 'kode-cap-name' }, item.name),
          h(SettingsTag, { tone: isPlugin ? 'info' : 'kind' }, isPlugin ? '插件包' : (item.origin || 'SkillHub')),
          item.version && h('span', { className: 'kode-hub-mono-pill is-muted' }, item.version)),
        h('div', { className: 'kode-cap-head-right' },
          h(HubScopeBadge, { scope: item.scope, botCount: item.botIds.length }),
          statusBadge)),

      h('div', { className: 'kode-cap-card-stage' },
        item.description && h('p', { className: 'kode-cap-desc' }, item.description),
        h('div', { className: 'kode-mem-sections kode-hub-rails', role: 'list' },
          h('div', { className: 'kode-mem-section-row kode-hub-rail-row', 'data-rail': 'contents', role: 'listitem' },
            h('span', { className: 'kode-hub-rail-pill is-purple' }, '构成'),
            h('div', { className: 'kode-hub-rail-content' },
              h('div', { className: 'kode-hub-rail-pills' },
                ...summaryPills.map(txt => h('span', { key: txt, className: 'kode-hub-mono-pill' }, txt)),
                h('span', { className: 'kode-hub-mono-pill is-muted' }, item.sourceId || (item.origin || 'SkillHub'))),
              h('button', {
                type: 'button',
                className: 'kode-hub-rail-toggle',
                'aria-expanded': detailOpen,
                onClick: () => onToggleDetail?.(item.id),
              }, detailOpen ? '收起 ▴' : '展开详情 ▾'))),
          h('div', { className: 'kode-mem-section-row kode-hub-rail-row', 'data-rail': item.scope === 'global' ? 'global' : 'scope', role: 'listitem' },
            h('span', { className: 'kode-hub-rail-pill ' + (item.scope === 'global' ? 'is-green' : 'is-blue') }, '生效'),
            h('div', { className: 'kode-hub-rail-content' },
              h('div', { className: 'kode-hub-rail-pills' },
                item.scope === 'global'
                  ? h('span', { className: 'kode-hub-scope-global-text' },
                      bots.length ? kodeT('普通工作区 + 全部 {n} 位伙伴', { n: bots.length }) : '普通工作区与全部伙伴')
                  : item.scope === 'bots'
                    ? h(React.Fragment, null,
                        assignedBots.length > 0 && typeof BotAvatar === 'function' && h('span', { className: 'kode-hub-av-stack', 'aria-hidden': true },
                          ...assignedBots.slice(0, 4).map(bot => h(BotAvatar, { key: bot.id, bot, size: 18 }))),
                        h('span', { className: 'kode-hub-scope-bots-text' }, assignedBots.map(b => b.name).join('、') || '未分配伙伴'))
                    : h('span', { className: 'kode-hub-scope-disabled-text' },
                        item.lastBotIds?.length ? kodeT('未启用（保留上次 {n} 位伙伴记录）', { n: item.lastBotIds.length }) : '未启用')),
              item.scope !== 'disabled' && h('span', {
                className: 'kode-hub-inherit-pill' + (item.inheritToChildren ? ' is-on' : ''),
              }, item.inheritToChildren ? '子会话继承: 开' : '子会话不继承')))),

        detailOpen && h('div', { className: 'kode-hub-inline-drawer is-detail' },
          h('div', { className: 'kode-hub-detail-kv-grid' },
            h('div', { className: 'kode-hub-detail-block' },
              h('span', { className: 'kode-hub-detail-block-title' },
                kodeT('包含能力（{n}）', { n: declaredCount })),
              h('div', { className: 'kode-hub-detail-chips' },
                ...skillNames.map(s => h('span', { key: `s:${s}`, className: 'kode-hub-mono-pill' }, s)),
                ...agentNames.map(a => h('span', { key: `a:${a}`, className: 'kode-hub-mono-pill is-muted' }, `@${a}`)),
                ...cmdNames.map(c => h('span', { key: `c:${c}`, className: 'kode-hub-mono-pill is-muted' }, `/${c}`)),
                ...hookNames.map(hk => h('span', { key: `h:${hk}`, className: 'kode-hub-mono-pill is-muted' }, hk)),
                ...ruleNames.map(r => h('span', { key: `r:${r}`, className: 'kode-hub-mono-pill is-muted' }, r)),
                !declaredCount && h('span', { className: 'kode-config-note' }, '未声明技能或子任务'))),
            h('div', { className: 'kode-hub-detail-block' },
              h('span', { className: 'kode-hub-detail-block-title' }, item.mcp?.length ? kodeT('MCP 服务（{n}）', { n: item.mcp.length }) : '来源与路径'),
              h('div', { className: 'kode-hub-detail-chips' },
                item.mcp?.length
                  ? item.mcp.map(m => h('button', {
                      key: m.name,
                      type: 'button',
                      className: 'kode-hub-mcp-badge',
                      onClick: () => onOpenDetail?.(item),
                    }, m.name))
                  : h('span', { className: 'kode-hub-mono-pill is-muted', title: item.path || item.sourceId }, item.path || `source:${item.sourceId}`))))),

        scopeDrawerOpen && h('div', { className: 'kode-hub-inline-drawer is-scope' },
          h(CapabilityScopeControl, {
            item,
            bots,
            botScopedPlugins,
            draftSelecting,
            busyKeys,
            errorByBot,
            pendingConfirm,
            onScopeChange,
            onToggleBot,
            onConfirmDisableLast,
            onCancelConfirm,
            onToggleInherit,
            onUpdateService,
          })),

        item.conflicts?.length > 0 && h('div', { className: 'kode-cap-conflicts' },
          h(CapabilityConflictBanner, {
            conflicts: item.conflicts,
            bots,
            busy: Boolean(busyKeys[item.id]),
            onResolve: conflict => onResolveConflict?.(item, conflict),
          }))),

      h('div', { className: 'kode-cap-card-foot' },
        h('div', { className: 'kode-cap-foot-meta' },
          updatedLabel && h('span', null, kodeT('更新 {time}', { time: updatedLabel })),
          (item.alias || item.slug) && h('span', { className: 'kode-hub-mono-pill is-muted' }, item.alias || item.slug)),
        h('div', { className: 'kode-cap-foot-actions' },
          isPlugin && typeof pendingMcpCount === 'number' && pendingMcpCount > 0 && h(Button, {
            type: 'button',
            size: 'sm',
            variant: 'primary',
            className: 'kode-memory-approve-btn',
            onClick: () => onOpenDetail?.(item),
          }, '授权 MCP'),
          h(Button, {
            type: 'button',
            size: 'sm',
            variant: scopeDrawerOpen ? 'primary' : 'outline',
            'aria-expanded': scopeDrawerOpen,
            onClick: () => onToggleEdit?.(item.id),
          }, scopeDrawerOpen ? '完成分配' : '调整分配'),
          isPlugin && h(Button, {
            type: 'button',
            size: 'sm',
            variant: 'ghost',
            onClick: () => onOpenDetail?.(item),
          }, '详情'))))
  }

  function KodeHubPage({ slots, sessions, openBot }) {
    const { data: hostsData, loaded: hostsLoaded } = typeof useProjectHosts === 'function'
      ? useProjectHosts()
      : { data: { hosts: [{ id: 'local', name: '此计算机' }] }, loaded: true }
    const initialTarget = useRef(undefined)
    if (initialTarget.current === undefined) initialTarget.current = consumeHubPageTarget()
    const [host, setHost] = useState(() => initialTarget.current?.host ?? transport?.current ?? 'local')
    const [tab, setTab] = useState(() => initialTarget.current?.tab ?? 'installed')
    const [display, setDisplay] = useState(hubInitialDisplay)
    const [filterType, setFilterType] = useState('all')
    const [filterBot, setFilterBot] = useState(() => initialTarget.current?.botId ?? 'all')
    const [searchQuery, setSearchQuery] = useState(() => initialTarget.current?.focusPlugin ?? '')
    const [busyKeys, setBusyKeys] = useState({})
    const [errorByItemBot, setErrorByItemBot] = useState({})
    const [draftSelectingIds, setDraftSelectingIds] = useState({})
    const [pendingConfirm, setPendingConfirm] = useState(null)
    const [actionError, setActionError] = useState('')
    const [notice, setNotice] = useState('')
    const [reloadBots, setReloadBots] = useState([])
    const [reloading, setReloading] = useState(false)
    const [reloadError, setReloadError] = useState('')
    const [detailTarget, setDetailTarget] = useState(null) // { sourceId, packagePath }
    const [detailAgyTerminal, setDetailAgyTerminal] = useState(null)
    const [sourcesMounted, setSourcesMounted] = useState(() => tab === 'sources')
    const pageAlive = useRef(true)
    const hostGenRef = useRef(0)
    const detailMcpReads = useRef(new Map())
    const detailMcpLogins = useRef(new Map())
    useEffect(() => {
      pageAlive.current = true
      return () => {
        pageAlive.current = false
        hostGenRef.current += 1
        for (const row of detailMcpReads.current.values()) row.stop.abort()
        detailMcpReads.current.clear()
        for (const row of detailMcpLogins.current.values()) row.stop.abort()
        detailMcpLogins.current.clear()
      }
    }, [])
    useEffect(() => { if (tab === 'sources') setSourcesMounted(true) }, [tab])
    // SkillHub & local market state
    const [marketMode, setMarketMode] = useState('skillhub') // 'skillhub' | 'local'
    const [marketQuery, setMarketQuery] = useState('')
    const [marketCategory, setMarketCategory] = useState('')
    const [marketCategories, setMarketCategories] = useState([])
    const [marketResults, setMarketResults] = useState(null)
    const [localList, setLocalList] = useState(null)
    const [marketBusy, setMarketBusy] = useState(false)
    const [marketError, setMarketError] = useState('')
    const [openPopoverSlug, setOpenPopoverSlug] = useState(null)
    const [installingSlug, setInstallingSlug] = useState('')
    const [partnerTrayOpen, setPartnerTrayOpen] = useState(false)
    const [editingScopeIds, setEditingScopeIds] = useState({})
    const [expandedDetailIds, setExpandedDetailIds] = useState({})
    const [refreshing, setRefreshing] = useState(false)
    const marketSeq = useRef(0)

    const { data: hubData, error: hubError, refresh: refreshHub } = useHubData(host, { load: true, pollMs: 8000 })
    const botsState = typeof useBots === 'function' ? useBots(host) : { data: { bots: [], agents: [], global_skills: [] }, error: '' }
    const bots = botsState?.data?.bots ?? []
    const botAgents = botsState?.data?.agents ?? []
    const globalSkills = botsState?.data?.global_skills ?? []
    const mcpStatuses = typeof useMcpStatuses === 'function' ? useMcpStatuses(host) : {}
    const [mcpErrors, setMcpErrors] = useState({}), [mcpPending, setMcpPending] = useState({})
    const store = typeof directory === 'function' ? directory(undefined, host, true) : null
    const agentsSnap = useSyncExternalStore(store?.subscribe ?? emptyAvatarSubscribe, store?.getSnapshot ?? getEmptyCapabilityDirSnapshot)
    useEffect(() => { if (store) void store.load() }, [store])

    // Reset host-scoped ephemeral UI state when switching hosts.
    const previousHost = useRef(host)
    useEffect(() => {
      if (previousHost.current === host) return
      previousHost.current = host
      hostGenRef.current += 1
      marketSeq.current += 1
      setMarketCategories([])
      setMarketResults(null)
      setLocalList(null)
      setMarketError('')
      setOpenPopoverSlug(null)
      setPartnerTrayOpen(false)
      setEditingScopeIds({})
      setExpandedDetailIds({})
      setReloadBots([])
      setReloadError('')
      setDetailTarget(null)
      setDetailAgyTerminal(null)
      setSourcesMounted(tab === 'sources')
      for (const row of detailMcpReads.current.values()) row.stop.abort()
      detailMcpReads.current.clear()
      for (const row of detailMcpLogins.current.values()) row.stop.abort()
      detailMcpLogins.current.clear()
      setPendingConfirm(null)
      setDraftSelectingIds({})
      setErrorByItemBot({})
      setMcpErrors({})
      setMcpPending({})
      setActionError('')
      setNotice('')
      setFilterBot(prev => (prev === 'all' || prev === 'global' ? prev : 'all'))
    }, [host])

    // Consume dynamic navigation events while page stays mounted.
    useEffect(() => {
      const onTarget = () => {
        const next = consumeHubPageTarget()
        if (!next) return
        if (next.host) setHost(next.host)
        if (next.tab) setTab(next.tab)
        if (next.botId) setFilterBot(next.botId)
        if (next.focusPlugin !== undefined) setSearchQuery(next.focusPlugin)
      }
      window.addEventListener?.('kode-hub-target', onTarget)
      return () => window.removeEventListener?.('kode-hub-target', onTarget)
    }, [])

    // Load SkillHub / local skills when entering tab 2 (scoped to target host).
    useEffect(() => {
      if (tab !== 'skillhub' || typeof botsQuery !== 'function') return
      let alive = true
      if (marketMode === 'skillhub') {
        if (!marketCategories.length) {
          void botsQuery('skillhub=categories', host).then(res => { if (alive) setMarketCategories(res?.categories ?? []) }).catch(() => {})
        }
        if (!marketResults) {
          const seq = ++marketSeq.current
          setMarketBusy(true); setMarketError('')
          void botsQuery('skillhub=list', host).then(res => { if (alive && seq === marketSeq.current) setMarketResults(res ?? { skills: [] }) })
            .catch(err => { if (alive && seq === marketSeq.current) setMarketError(err?.message || 'SkillHub 暂不可用') })
            .finally(() => { if (alive && seq === marketSeq.current) setMarketBusy(false) })
        }
      } else if (marketMode === 'local' && !localList) {
        const seq = ++marketSeq.current
        setMarketBusy(true); setMarketError('')
        void botsQuery('skills=local', host).then(res => { if (alive && seq === marketSeq.current) setLocalList(res?.skills ?? []) })
          .catch(err => { if (alive && seq === marketSeq.current) setMarketError(err?.message || '无法扫描本机技能') })
          .finally(() => { if (alive && seq === marketSeq.current) setMarketBusy(false) })
      }
      return () => { alive = false }
    }, [tab, marketMode, host])

    const botScopedPlugins = supportsBotScopedPlugins(hubData)
    const capabilities = useMemo(() => buildHubCapabilities({ hubData, bots, globalSkills }), [hubData, bots, globalSkills])
    const profiles = agentsSnap?.data?.profiles ?? []
    const { options: targetOptions } = sourceTargetOptions(profiles, hubData)
    const hosts = hostsData?.hosts ?? [{ id: 'local', name: '此计算机' }]
    const hostOptions = hosts.map(row => ({ value: row.id, label: row.id === 'local' ? kodeT('此计算机') : row.name }))
    const currentHostName = hosts.find(row => row.id === host)?.name ?? (host === 'local' ? kodeT('此计算机') : host)

    const markActiveBotsForReload = botIds => {
      const active = bots.filter(b => botIds.includes(b.id) && (b.main_session_id || (Array.isArray(b.sessions) && b.sessions.length > 0)))
      if (!active.length) return
      setReloadBots(prev => {
        const merged = new Map(prev.map(b => [b.id, b]))
        for (const b of active) merged.set(b.id, b)
        return [...merged.values()]
      })
      setReloadError('')
    }

    const setKeyBusy = (key, value) => setBusyKeys(prev => {
      const next = { ...prev }
      if (value) next[key] = true; else delete next[key]
      return next
    })

    const switchDisplay = next => {
      setDisplay(next)
      try { localStorage?.setItem(HUB_DISPLAY_KEY, next) } catch {}
    }

    const updateService = () => {
      setDetailTarget(null)
      try { requestedServiceHost = host; openSettings(slots, 'kode-ssh') }
      catch (err) { requestedServiceHost = undefined; setActionError(err?.message || '无法打开主机与服务设置') }
    }

    const handleScopeChange = async (item, nextScope) => {
      setActionError(''); setNotice(''); setPendingConfirm(null)
      if (item.scope === nextScope) {
        if (draftSelectingIds[item.id]) {
          setDraftSelectingIds(prev => { const next = { ...prev }; delete next[item.id]; return next })
        }
        return
      }
      if (item.scope === 'bots' && item.botIds.length) rememberScopeBots(item.id, item.botIds)
      if (nextScope === 'bots') {
        const restored = getRememberedScopeBots(item.id, item.lastBotIds).filter(id => bots.some(b => b.id === id))
        if (!restored.length) {
          setDraftSelectingIds(prev => ({ ...prev, [item.id]: true }))
          return
        }
        setDraftSelectingIds(prev => { const next = { ...prev }; delete next[item.id]; return next })
        await applyItemScope(item, 'bots', restored, item.inheritToChildren)
        return
      }
      setDraftSelectingIds(prev => { const next = { ...prev }; delete next[item.id]; return next })
      const targetBots = nextScope === 'global' ? [] : []
      await applyItemScope(item, nextScope, targetBots, item.inheritToChildren)
    }

    const applyItemScope = async (item, scope, botIds, inheritToChildren, busyKey = item.id) => {
      setKeyBusy(busyKey, true)
      setActionError('')
      try {
        if (item.kind === 'plugin') {
          const prevBots = item.scope === 'global' ? bots.map(b => b.id) : item.botIds
          const next = await writePackageScope({
            hubData, source: item.source, pkg: item.pkg, scope, botIds, inheritToChildren, host,
          })
          if (next) publishHubData(host, next)
          if (scope === 'bots' && botIds.length) rememberScopeBots(item.id, botIds)
          const impacted = [...new Set([...prevBots, ...(scope === 'global' ? bots.map(b => b.id) : botIds)])]
          markActiveBotsForReload(impacted)
          setNotice(scope === 'global'
            ? `「${item.name}」已切换为全局生效（普通工作区与全部伙伴共享）。`
            : scope === 'bots'
              ? `「${item.name}」已更新为仅指定伙伴生效（普通工作区不加载）。`
              : `「${item.name}」已停用（已保留上次伙伴勾选记录）。`)
        } else {
          await applySkillScope({
            slug: item.slug,
            name: item.name,
            description: item.description,
            source: item.skillSource || 'skillhub',
            path: item.path,
            currentScope: item.scope,
            currentBotIds: item.scope === 'global' ? (item.privateBotIds ?? []) : item.botIds,
            scope,
            botIds,
            inheritToChildren,
            capId: item.id,
          })
        }
      } catch (err) {
        setActionError(err?.message || '更新作用域失败，请重试。')
      } finally {
        setKeyBusy(busyKey, false)
      }
    }

    const applySkillScope = async ({ slug, name, description, source, path, currentScope = 'bots', currentBotIds = [], scope, botIds = [], inheritToChildren = false, capId = `skill:${slug}` }) => {
      const perBotErr = {}
      const succeeded = []
      if (scope === 'global') {
        setKeyBusy(capId, true)
        try {
          const view = await botsCall({
            action: 'skill_install',
            scope: 'global',
            source,
            slug,
            name: name || slug,
            description: description || '',
            ...(source === 'local' && path ? { path } : {}),
            inheritToChildren: Boolean(inheritToChildren),
          }, host)
          if (view && typeof publishBots === 'function') publishBots({ data: view, error: '' }, host)
        } finally {
          setKeyBusy(capId, false)
        }
        if (currentBotIds.length) {
          rememberScopeBots(capId, currentBotIds)
          for (const botId of currentBotIds) {
            const key = `${capId}:${botId}`
            setKeyBusy(key, true)
            try {
              const view = await botsCall({ action: 'skill_remove', id: botId, slug }, host)
              if (view && typeof publishBots === 'function') publishBots({ data: view, error: '' }, host)
            } catch (err) {
              perBotErr[botId] = err?.message || '清理旧伙伴副本失败'
            } finally {
              setKeyBusy(key, false)
            }
          }
        }
        setErrorByItemBot(prev => ({ ...prev, [capId]: perBotErr }))
        markActiveBotsForReload(bots.map(b => b.id))
        if (Object.keys(perBotErr).length) {
          setActionError(`技能「${name || slug}」已切换为全局生效，但部分伙伴旧副本清理失败，可单独重试。`)
        } else {
          setNotice(`技能「${name || slug}」已切换为全局生效（普通工作区与全部伙伴共享）。`)
        }
        return
      }
      if (currentScope === 'global') {
        setKeyBusy(capId, true)
        try {
          const view = await botsCall({ action: 'skill_remove', scope: 'global', slug }, host)
          if (view && typeof publishBots === 'function') publishBots({ data: view, error: '' }, host)
        } finally {
          setKeyBusy(capId, false)
        }
      }
      const targetIds = scope === 'disabled' ? [] : [...new Set(botIds)]
      const toInstall = targetIds.filter(id => !currentBotIds.includes(id))
      const toRemove = currentBotIds.filter(id => !targetIds.includes(id))
      for (const botId of toInstall) {
        const key = `${capId}:${botId}`
        setKeyBusy(key, true)
        try {
          const view = await botsCall({
            action: 'skill_install', id: botId, source, slug, name: name || slug, description: description || '',
            ...(source === 'local' && path ? { path } : {}),
            inheritToChildren: Boolean(inheritToChildren),
          }, host)
          if (Array.isArray(view?.bots) && typeof publishBots === 'function') publishBots({ data: view, error: '' }, host)
          succeeded.push(botId)
        } catch (err) {
          perBotErr[botId] = err?.message || '安装失败'
        } finally {
          setKeyBusy(key, false)
        }
      }
      for (const botId of toRemove) {
        const key = `${capId}:${botId}`
        setKeyBusy(key, true)
        try {
          const view = await botsCall({ action: 'skill_remove', id: botId, slug }, host)
          if (Array.isArray(view?.bots) && typeof publishBots === 'function') publishBots({ data: view, error: '' }, host)
          succeeded.push(botId)
        } catch (err) {
          perBotErr[botId] = err?.message || '移出失败'
        } finally {
          setKeyBusy(key, false)
        }
      }
      setErrorByItemBot(prev => ({ ...prev, [capId]: perBotErr }))
      if (targetIds.length) rememberScopeBots(capId, targetIds)
      if (succeeded.length || currentScope === 'global') markActiveBotsForReload(succeeded.length ? succeeded : bots.map(b => b.id))
      if (Object.keys(perBotErr).length) {
        setActionError(`部分伙伴更新「${name || slug}」失败，已保留成功项并可单独点击重试。`)
      } else {
        setNotice(scope === 'disabled' ? `已停用并移除技能「${name || slug}」。` : `已更新技能「${name || slug}」的伙伴分配。`)
      }
    }

    const handleToggleBot = async (item, bot) => {
      setActionError(''); setNotice('')
      const canBotScope = item.kind !== 'plugin' || botScopedPlugins
      if (!canBotScope) return
      const isDraftSelecting = Boolean(draftSelectingIds[item.id])
      const has = !isDraftSelecting && item.scope === 'bots' && item.botIds.includes(bot.id)
      if (has && item.botIds.length === 1) {
        setPendingConfirm({ kind: 'disable-last', targetId: item.id, botId: bot.id })
        return
      }
      setPendingConfirm(null)
      setDraftSelectingIds(prev => { const next = { ...prev }; delete next[item.id]; return next })
      const nextBotIds = (item.scope === 'disabled' || item.scope === 'global' || isDraftSelecting)
        ? [bot.id]
        : has ? item.botIds.filter(id => id !== bot.id) : [...item.botIds, bot.id]
      await applyItemScope(item, 'bots', nextBotIds, item.inheritToChildren, `${item.id}:${bot.id}`)
    }

    const handleTogglePackageEnabled = async (source, pkg, enabled) => {
      const packageKey = sourcePackageKey(pkg, Boolean(hubData?.capabilities?.packageToggle))
      if (!packageKey) { setActionError('此主机的 Kode 服务版本较旧，更新 Kode 服务后才能逐项启停插件。'); return }
      const info = normalizePluginScope(pkg, source)
      const cap = capabilities.find(c => c.sourceId === source.id && (c.pkg === pkg || c.packageKey === packageKey))
      if (enabled && pkg.enabled !== false && info.scope === 'disabled' && botScopedPlugins) {
        const restored = getRememberedScopeBots(cap?.id ?? `${source.id}:${packageKey}`, info.lastBotIds).filter(id => bots.some(b => b.id === id))
        if (restored.length && cap) {
          await applyItemScope(cap, 'bots', restored, info.inheritToChildren)
          return
        }
        if (cap) setDraftSelectingIds(prev => ({ ...prev, [cap.id]: true }))
        setActionError('此插件尚未分配给任何伙伴，请先点选至少 1 位伙伴。')
        return
      }
      const busyKey = cap?.id ?? source.id
      setKeyBusy(busyKey, true); setActionError(''); setNotice('')
      try {
        const next = await hubCall({ action: 'set-package-enabled', id: source.id, packageKey, enabled, release: source.release }, host)
        if (next) publishHubData(host, next)
        const impacted = info.scope === 'bots' ? info.botIds : info.lastBotIds.length ? info.lastBotIds : bots.map(b => b.id)
        markActiveBotsForReload(impacted)
        setNotice(enabled ? `已启用「${pkg.displayName || pkg.name || packageKey}」（保持原生效作用域）。` : `已停用「${pkg.displayName || pkg.name || packageKey}」（已保留原生效作用域）。`)
      } catch (err) {
        setActionError(err?.message || '更新插件启停状态失败，请重试。')
      } finally {
        setKeyBusy(busyKey, false)
      }
    }

    const handleConfirmDisableLast = async item => {
      setPendingConfirm(null)
      if (item.botIds.length) rememberScopeBots(item.id, item.botIds)
      await applyItemScope(item, 'disabled', [], item.inheritToChildren)
    }

    const handleToggleInherit = async (item, nextInherit) => {
      setActionError(''); setNotice('')
      await applyItemScope(item, item.scope, item.botIds, Boolean(nextInherit))
    }

    const handleResolveConflict = async (item, conflict) => {
      setActionError(''); setNotice('')
      setKeyBusy(item.id, true)
      try {
        await resolveHubSkillConflict({ conflict, sourceId: item.sourceId, packageKey: item.packageKey, host })
        setNotice(`已清理重复技能副本「${conflict.skillSlug}」，统一使用插件版本。`)
      } catch (err) {
        setActionError(err?.message || '清理重复技能失败')
      } finally {
        setKeyBusy(item.id, false)
      }
    }

    const handleSyncAll = async () => {
      const sources = hubData?.sources ?? []
      if (!sources.length) { void refreshHub(); return }
      setKeyBusy('__sync_all__', true); setActionError(''); setNotice('')
      try {
        let last = null
        for (const src of sources) last = await hubCall({ action: 'sync-source', id: src.id }, host)
        if (last) publishHubData(host, last)
        setNotice(`已完成 ${sources.length} 个插件来源的同步。`)
      } catch (err) {
        setActionError(err?.message || '同步失败，请重试。')
      } finally {
        setKeyBusy('__sync_all__', false)
      }
    }

    const handleReloadSessions = async () => {
      setReloading(true); setReloadError('')
      try {
        const { ok, failed } = await reloadActiveBotSessions(reloadBots, host)
        if (failed.length) {
          setReloadError(failed.map(row => `${row.bot.name}：${row.error}`).join('；'))
          setReloadBots(failed.map(row => row.bot))
        } else {
          setReloadBots([])
          if (ok.length) setNotice(`已为「${ok.map(b => b.name).join('、')}」重载会话进程。`)
        }
      } finally {
        setReloading(false)
      }
    }

    const searchMarket = path => {
      if (typeof botsQuery !== 'function') return
      const seq = ++marketSeq.current
      setMarketBusy(true); setMarketError('')
      void botsQuery(path, host)
        .then(res => { if (seq === marketSeq.current) setMarketResults(res ?? { skills: [] }) })
        .catch(err => { if (seq === marketSeq.current) setMarketError(err?.message || 'SkillHub 搜索失败') })
        .finally(() => { if (seq === marketSeq.current) setMarketBusy(false) })
    }

    const q = searchQuery.trim().toLowerCase()
    const filtered = capabilities.filter(item => {
      if (filterType !== 'all' && item.kind !== filterType) return false
      if (filterBot === 'global' && item.scope !== 'global') return false
      if (filterBot !== 'all' && filterBot !== 'global') {
        const covered = item.scope === 'global' || (item.scope === 'bots' && item.botIds.includes(filterBot))
        if (!covered) return false
      }
      if (q && ![item.name, item.alias, item.description, item.sourceId].some(s => String(s || '').toLowerCase().includes(q))) return false
      return true
    })
    const activeCount = capabilities.filter(c => c.scope !== 'disabled').length
    const sourcesCount = hubData?.sources?.length ?? 0

    // Helper: find which plugin already provides `slug` for each bot.
    const providersForSkill = slug => {
      const byBot = {}
      for (const cap of capabilities) {
        if (cap.kind !== 'plugin' || cap.scope === 'disabled') continue
        const hasSkill = cap.skills.some(s => (typeof s === 'string' ? s : (s?.slug ?? s?.name)) === slug)
        if (!hasSkill) continue
        const targetBots = cap.scope === 'global' ? bots.map(b => b.id) : cap.botIds
        for (const bid of targetBots) if (!byBot[bid]) byBot[bid] = cap.name
      }
      return byBot
    }

    const detailSource = detailTarget ? (hubData?.sources ?? []).find(s => s.id === detailTarget.sourceId) : null
    const detailMcpProfiles = detailSource ? sourceMcpProfiles(detailSource, hubData, profiles) : []
    const refreshDetailMcp = async (source, profileId, signalOrOpts, maybeBotId) => {
      const isSignal = Boolean(signalOrOpts && typeof signalOrOpts === 'object' && typeof signalOrOpts.addEventListener === 'function')
      const signal = isSignal ? signalOrOpts : signalOrOpts?.signal
      const botId = typeof signalOrOpts === 'string' ? signalOrOpts : (isSignal ? maybeBotId : (signalOrOpts?.botId ?? maybeBotId)) ?? undefined
      const key = mcpStatusKey(source.id, profileId, botId), ticket = {}
      const stop = new AbortController(), abort = () => stop.abort()
      let timedOut = false
      signal?.addEventListener('abort', abort, { once: true })
      const timer = setTimeout(() => { timedOut = true; stop.abort() }, DETAIL_MCP_STATUS_TIMEOUT)
      detailMcpReads.current.get(key)?.stop.abort()
      detailMcpReads.current.set(key, { ticket, stop })
      const latest = () => detailMcpReads.current.get(key)?.ticket === ticket
      const settle = patch => {
        if (latest() && typeof updateMcpStatusCache === 'function') {
          updateMcpStatusCache(host, cur => ({ ...cur, [key]: { ...cur[key], busy: false, ...patch } }))
        }
      }
      if (typeof updateMcpStatusCache === 'function') updateMcpStatusCache(host, cur => ({ ...cur, [key]: { ...cur[key], busy: true, error: '' } }))
      try {
        const abandoned = new Promise((_, reject) => stop.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
        abandoned.catch(() => {})
        const result = await Promise.race([
          hubCall({ action: 'mcp-status', id: source.id, profileId, ...(botId ? { botId } : {}) }, host, undefined, stop.signal),
          abandoned,
        ])
        if (stop.signal.aborted) throw new Error('aborted')
        const normalizedRows = (result.rows ?? []).map(row => (botId && !row.botId ? { ...row, botId } : row))
        settle({ rows: normalizedRows, error: '' })
        return latest() ? { ...result, rows: normalizedRows } : undefined
      } catch (err) {
        settle(
          timedOut
            ? { error: kodeT('读取超时：CLI 未在 {n} 秒内返回 MCP 状态', { n: DETAIL_MCP_STATUS_TIMEOUT / 1000 }) }
            : stop.signal.aborted
              ? {}
              : { error: err?.message || '读取失败' },
        )
        return undefined
      } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        if (latest()) detailMcpReads.current.delete(key)
      }
    }
    const loginDetailMcp = async (source, profileId, row, botId) => {
      const reqHost = host
      const reqHostName = currentHostName
      const reqGen = hostGenRef.current
      const effectiveBotId = botId ?? row?.botId ?? undefined
      const statusKey = mcpStatusKey(source.id, profileId, effectiveBotId)
      const unscopedKey = mcpStatusKey(source.id, profileId)
      const rowKey = mcpRowKey(source.id, profileId, row, effectiveBotId)
      const flight = reqHost + '\0' + rowKey
      if (typeof mcpLoginsInFlight !== 'undefined' && mcpLoginsInFlight.has(flight)) return null
      if (typeof mcpLoginsInFlight !== 'undefined') mcpLoginsInFlight.add(flight)
      const ticket = {}
      const stop = new AbortController()
      detailMcpLogins.current.get(rowKey)?.stop.abort()
      detailMcpLogins.current.set(rowKey, { ticket, stop })
      const isCurrent = () => pageAlive.current
        && hostGenRef.current === reqGen
        && detailMcpLogins.current.get(rowKey)?.ticket === ticket
        && !stop.signal.aborted
      setMcpPending(cur => ({ ...cur, [rowKey]: true }))
      setMcpErrors(cur => { const next = { ...cur }; delete next[rowKey]; return next })
      try {
        const abandoned = new Promise((_, reject) => stop.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
        abandoned.catch(() => {})
        const request = hubCall({ action: 'mcp-login', id: source.id, profileId, ...(effectiveBotId ? { botId: effectiveBotId } : {}), packageKey: row.packageKey, name: row.name, partial: true }, reqHost, undefined, stop.signal)
        let closedOrphan = false
        const closeOrphanTerminal = terminalId => {
          if (!terminalId || closedOrphan) return
          closedOrphan = true
          void hubCall({ action: 'mcp-terminal-close', terminalId }, reqHost).catch(() => {})
        }
        void request.then(res => { if (res?.interactive?.id && !isCurrent()) closeOrphanTerminal(res.interactive.id) }, () => {})
        const result = await Promise.race([request, abandoned])
        if (result?.interactive?.id) {
          if (!isCurrent()) {
            closeOrphanTerminal(result.interactive.id)
          } else {
            setDetailAgyTerminal({
              ...result.interactive,
              host: reqHost,
              name: row.name,
              profileId,
              botId: result.interactive.botId ?? effectiveBotId,
              source,
              hostName: reqHostName,
            })
          }
          return null
        }
        if (!isCurrent()) return null
        if (result.interactive) throw new Error('更新目标主机的 Kode 插件后即可打开 agy 授权终端。')
        const normalizedResult = effectiveBotId && Array.isArray(result?.rows)
          ? { ...result, rows: result.rows.map(item => (item.botId ? item : { ...item, botId: effectiveBotId })) }
          : result
        if (typeof updateMcpStatusCache === 'function') {
          updateMcpStatusCache(reqHost, cur => {
            const next = { ...cur }
            if (cur[statusKey] || !effectiveBotId || !cur[unscopedKey]) {
              next[statusKey] = { ...cur[statusKey], rows: mergeMcpLoginRows(cur[statusKey]?.rows, normalizedResult), error: '' }
            }
            if (effectiveBotId && cur[unscopedKey]) {
              next[unscopedKey] = { ...cur[unscopedKey], rows: mergeMcpLoginRows(cur[unscopedKey]?.rows, normalizedResult), error: '' }
            }
            return next
          })
        }
        return true
      } catch (err) {
        if (!isCurrent()) return null
        setMcpErrors(cur => ({ ...cur, [rowKey]: err?.message || '登录失败' }))
        return false
      } finally {
        if (typeof mcpLoginsInFlight !== 'undefined') mcpLoginsInFlight.delete(flight)
        if (detailMcpLogins.current.get(rowKey)?.ticket === ticket) detailMcpLogins.current.delete(rowKey)
        if (pageAlive.current && hostGenRef.current === reqGen) {
          setMcpPending(cur => { const next = { ...cur }; delete next[rowKey]; return next })
        }
      }
    }
    useEffect(() => {
      if (!detailSource || typeof sourceMcpReadEntries !== 'function') return
      const stop = new AbortController()
      const entries = sourceMcpReadEntries(detailSource, hubData, profiles, bots, botAgents)
      for (const entry of entries) {
        const key = mcpStatusKey(detailSource.id, entry.profile.id, entry.botId)
        if (!mcpStatuses[key]) void refreshDetailMcp(detailSource, entry.profile.id, { signal: stop.signal, botId: entry.botId })
      }
      return () => stop.abort()
    }, [detailSource?.id, host])

    const handleRefreshAll = async () => {
      setRefreshing(true); setActionError('')
      try {
        await Promise.all([
          refreshHub().catch(() => {}),
          typeof refreshBots === 'function' ? refreshBots(host && host !== 'local' ? { host } : undefined).catch(() => {}) : Promise.resolve(),
        ])
      } finally {
        setRefreshing(false)
      }
    }

    const handleSyncSource = async sourceId => {
      if (!sourceId) return
      setKeyBusy(sourceId, true); setActionError(''); setNotice('')
      try {
        const next = await hubCall({ action: 'sync-source', id: sourceId }, host)
        if (next) publishHubData(host, next)
        setNotice(kodeT('已完成插件来源「{name}」的同步。', { name: sourceId }))
      } catch (err) {
        setActionError(err?.message || '同步失败，请重试。')
      } finally {
        setKeyBusy(sourceId, false)
      }
    }

    const toggleEditScope = id => {
      setEditingScopeIds(prev => {
        const next = { ...prev }
        const closing = Boolean(next[id] || draftSelectingIds[id] || (pendingConfirm?.targetId === id))
        if (closing) delete next[id]
        else next[id] = true
        return next
      })
      if (draftSelectingIds[id]) {
        setDraftSelectingIds(prev => { const next = { ...prev }; delete next[id]; return next })
      }
      if (pendingConfirm?.targetId === id) setPendingConfirm(null)
    }

    const toggleDetailCard = id => {
      setExpandedDetailIds(prev => {
        const next = { ...prev }
        if (next[id]) delete next[id]
        else next[id] = true
        return next
      })
    }

    const toggleFilterBot = id => {
      setFilterBot(prev => (id !== 'all' && prev === id ? 'all' : id))
    }

    const pendingMcpById = {}
    let pendingMcpTotal = 0
    for (const item of capabilities) {
      const count = typeof computePendingMcpCount === 'function'
        ? computePendingMcpCount({ item, hubData, profiles, bots, agents: botAgents, mcpStatuses })
        : null
      pendingMcpById[item.id] = count
      if (typeof count === 'number' && count > 0) pendingMcpTotal += count
    }
    const conflictTotal = capabilities.reduce((sum, c) => sum + (c.conflicts?.length ?? 0), 0)
    const syncErrorTotal = capabilities.filter(c => c.kind === 'plugin' && c.scope !== 'disabled' && c.syncState === 'failed').length
    const syncPendingTotal = capabilities.filter(c => c.kind === 'plugin' && c.scope !== 'disabled' && c.syncState === 'pending').length
    const globalCount = capabilities.filter(c => c.scope === 'global').length
    const botExclusiveCount = botId => capabilities.filter(c => c.scope === 'bots' && c.botIds.includes(botId)).length
    const botCoveredCount = botId => globalCount + botExclusiveCount(botId)

    const visibleInlineBots = bots.slice(0, 3)
    const hiddenInlineBots = bots.slice(3)
    const activeHiddenBot = hiddenInlineBots.find(b => b.id === filterBot)
    const exposedInlineBots = activeHiddenBot ? [...visibleInlineBots, activeHiddenBot] : visibleInlineBots
    const hiddenBotCount = Math.max(0, bots.length - exposedInlineBots.length)
    const activeFilterLabel = filterBot === 'global'
      ? kodeT('仅全局')
      : (bots.find(b => b.id === filterBot)?.name || filterBot)

    const detailPkg = detailSource && Array.isArray(detailSource.packages)
      ? (detailSource.packages.find(row => row.path === detailTarget?.packagePath || (row.key && row.key === detailTarget?.packagePath)) ?? detailSource.packages[0] ?? null)
      : null
    const detailModalTitle = detailPkg?.displayName || detailPkg?.name || detailSource?.id || '插件详情'
    const detailModalDesc = detailSource
      ? [
          detailSource.kind === 'git' ? kodeT('Git 仓库') : kodeT('本地目录'),
          kodeT('来源 {name}', { name: detailSource.id }),
          currentHostName,
          detailPkg?.version ? (/^v/i.test(detailPkg.version) ? detailPkg.version : `v${detailPkg.version}`) : '',
        ].filter(Boolean).join(' · ')
      : ''

    return h('div', { className: 'kode-settings-page kode-agent-settings kode-hub-page' },
      h('header', { className: 'kode-settings-brand' },
        h('span', { className: 'kode-settings-brand-avatar', 'aria-hidden': true }, hubPlugIcon(16)),
        h('div', { className: 'kode-settings-brand-meta' },
          h('h2', null, '插件与技能'),
          h('p', { className: 'kode-hub-subtitle' }, '统一管理团队插件包与 SkillHub 技能，支持按全局或指定伙伴隔离安装与 MCP 授权')),
        h('div', { className: 'kode-hub-brand-controls' },
          hosts.length > 1 && h('div', { className: 'kode-hub-host-picker' },
            h(SelectField, { label: '主机', showLabel: false, value: host, options: hostOptions, disabled: !hostsLoaded || Boolean(busyKeys.__sync_all__), onChange: setHost })),
          h(HubSourcesCapsule, {
            sources: hubData?.sources ?? [],
            syncAllBusy: Boolean(busyKeys.__sync_all__),
            syncErrorCount: syncErrorTotal,
            syncPendingCount: syncPendingTotal,
            pendingMcpTotal,
            onSyncAll: handleSyncAll,
            onOpenSources: () => { setTab('sources'); setOpenPopoverSlug(null) },
          }),
          h(HubRulesPopover, null),
          h(Button, {
            type: 'button',
            size: 'sm',
            variant: 'outline',
            className: 'kode-hub-refresh-btn',
            title: '刷新插件与技能状态',
            disabled: refreshing || Boolean(busyKeys.__sync_all__),
            onClick: () => void handleRefreshAll(),
          },
            h(IconRefreshOutlineRegular, { size: 13, className: refreshing ? 'kode-spin' : undefined, 'aria-hidden': true }),
            h('span', { className: 'kode-hub-refresh-label' }, '刷新')))),

      h('div', { className: 'kode-hub-toolbar' },
        h('nav', { className: 'kode-settings-nav', 'aria-label': '插件与技能视图' },
          h('button', { type: 'button', 'aria-current': tab === 'installed' ? 'page' : undefined, onClick: () => { setTab('installed'); setOpenPopoverSlug(null) } },
            '已安装与分配',
            hubData && h('span', { className: 'kode-nav-count' }, `${activeCount}/${capabilities.length}`)),
          h('button', { type: 'button', 'aria-current': tab === 'skillhub' ? 'page' : undefined, onClick: () => { setTab('skillhub'); setOpenPopoverSlug(null) } },
            'SkillHub 市场'),
          h('button', { type: 'button', 'aria-current': tab === 'sources' ? 'page' : undefined, onClick: () => { setTab('sources'); setOpenPopoverSlug(null) } },
            '插件来源',
            hubData && h('span', { className: 'kode-nav-count' }, String(sourcesCount)))),

        tab === 'installed' && h('div', { className: 'kode-memory-energy-inline kode-hub-partner-inline', 'aria-label': '按伙伴筛选' },
          h('span', { className: 'kode-memory-energy-label kode-hub-partner-label' }, '作用域'),
          h('button', {
            type: 'button',
            className: 'kode-hub-partner-pill is-text-only',
            'aria-pressed': filterBot === 'global',
            title: '仅显示全局生效（再次点击取消）',
            onClick: () => toggleFilterBot('global'),
          },
            '全局',
            h('span', { className: 'kode-hub-chip-count' }, String(globalCount))),
          ...exposedInlineBots.map(bot =>
            h('button', {
              key: bot.id,
              type: 'button',
              className: 'kode-hub-partner-pill',
              'aria-pressed': filterBot === bot.id,
              title: kodeT('筛选 {name} 生效的能力（再次点击取消）', { name: bot.name }),
              onClick: () => toggleFilterBot(bot.id),
            },
              typeof BotAvatar === 'function' ? h(BotAvatar, { bot, size: 16 }) : null,
              h('span', { className: 'kode-hub-partner-name' }, bot.name),
              h('span', { className: 'kode-hub-chip-count' }, String(botCoveredCount(bot.id))))),
          (hiddenBotCount > 0 || partnerTrayOpen) && h('button', {
            type: 'button',
            className: 'kode-memory-energy-expand kode-hub-partner-expand',
            'aria-expanded': partnerTrayOpen,
            'aria-controls': 'kode-hub-partner-tray',
            onClick: () => setPartnerTrayOpen(v => !v),
          }, partnerTrayOpen ? '收起 ▴' : kodeT('+{n} 位伙伴 ▾', { n: hiddenBotCount })))),

      tab === 'installed' && partnerTrayOpen && bots.length > 0 && h('div', {
        id: 'kode-hub-partner-tray',
        className: 'kode-memory-energy-tray kode-hub-partner-tray',
        role: 'region',
        'aria-label': kodeT('全部伙伴（{n}）', { n: bots.length }),
      },
        h('div', { className: 'kode-memory-energy-tray-head' },
          h('div', { className: 'kode-memory-energy-tray-title' },
            h('strong', null, kodeT('全部伙伴（{n}）', { n: bots.length })),
            h('span', null, ' · 点击任意头像筛选其生效能力，再次点击取消')),
          h('button', { type: 'button', className: 'kode-memory-energy-tray-close', onClick: () => setPartnerTrayOpen(false) }, '收起')),
        h('div', { className: 'kode-memory-energy-grid kode-hub-partner-grid' },
          ...bots.map(bot =>
            h('button', {
              key: bot.id,
              type: 'button',
              className: 'kode-memory-energy-cell kode-hub-partner-cell',
              'aria-pressed': filterBot === bot.id,
              'data-active': filterBot === bot.id ? 'true' : undefined,
              onClick: () => toggleFilterBot(bot.id),
            },
              typeof BotAvatar === 'function' ? h(BotAvatar, { bot, size: 18 }) : null,
              h('span', { className: 'kode-hub-partner-tray-name' }, bot.name),
              h('span', { className: 'kode-hub-chip-count' }, kodeT('专属 {n}', { n: botExclusiveCount(bot.id) })))))),

      hubData && !botScopedPlugins && h('div', { className: 'kode-inline-alert kode-inline-alert-warn kode-hub-legacy-banner', role: 'status' },
        h('span', { className: 'kode-inline-alert-copy' },
          h(IconWarningOutlineRegular, { size: 14, className: 'kode-inline-alert-icon', 'aria-hidden': true }),
          h('span', null, '当前主机的 Kode 服务尚未启用分伙伴插件作用域（botScopedPlugins），已降级为全局模式；更新 Kode 服务后即可按指定伙伴隔离安装。')),
        h(Button, { type: 'button', size: 'sm', variant: 'outline', onClick: updateService }, '更新 Kode 服务')),
      h(ActiveSessionReloadNotice, {
        bots: reloadBots,
        reloading,
        error: reloadError,
        onReload: handleReloadSessions,
        onDismiss: () => setReloadBots([]),
      }),
      notice && h('p', { className: 'kode-config-note kode-saved kode-hub-notice', role: 'status' }, notice),
      h(Failure, { text: actionError || hubError }),

      tab === 'installed' && h('section', { className: 'kode-settings-section', 'aria-label': '已安装与分配' },
        h('div', { className: 'kode-memory-queue-bar kode-hub-context-bar' },
          h('div', { className: 'kode-memory-queue-left' },
            h('span', { className: 'kode-memory-queue-title' }, '已安装能力'),
            filterBot !== 'all'
              ? h('span', { className: 'kode-memory-filter-chip' },
                  h('span', null, kodeT('筛选：{name}', { name: activeFilterLabel }), ' ', h('span', { className: 'kode-memory-filter-count' }, `(${filtered.length}/${capabilities.length})`)),
                  h('button', { type: 'button', className: 'kode-memory-filter-clear', 'aria-label': '清除筛选', onClick: () => setFilterBot('all') }, '× ', '清除'))
              : h('span', { className: 'kode-memory-queue-metrics kode-hub-context-metrics' },
                  h('span', { className: 'kode-memory-queue-metric', 'data-warn': pendingMcpTotal > 0 ? 'true' : undefined },
                    'MCP 待授权 ', h('strong', null, String(pendingMcpTotal))),
                  h('span', { className: 'kode-memory-queue-metric', 'data-warn': conflictTotal > 0 ? 'true' : undefined },
                    '技能冲突 ', h('strong', null, String(conflictTotal))),
                  syncErrorTotal > 0 && h('span', { className: 'kode-memory-queue-metric', 'data-err': 'true' },
                    '同步异常 ', h('strong', null, String(syncErrorTotal))))),
          h('div', { className: 'kode-memory-queue-right kode-hub-context-right' },
            h('div', { className: 'kode-segmented kode-hub-type-switch', role: 'group', 'aria-label': '类型筛选' },
              ...[['all', '全部'], ['plugin', '插件'], ['skill', '技能']].map(([id, label]) =>
                h('button', { key: id, type: 'button', 'aria-pressed': filterType === id, onClick: () => setFilterType(id) }, label))),
            h('div', { className: 'kode-hub-compact-search' },
              h(IconSearchOutlineRegular, { size: 13, 'aria-hidden': true }),
              h('input', { type: 'search', 'aria-label': '搜索插件或技能', placeholder: '搜索名称或来源…', value: searchQuery, onChange: event => setSearchQuery(event.target.value) })),
            h('div', { className: 'kode-segmented kode-hub-display-switch', role: 'group', 'aria-label': '切换展示视图' },
              h('button', { type: 'button', 'aria-pressed': display === 'cards', 'aria-selected': display === 'cards', onClick: () => switchDisplay('cards') }, '卡片'),
              h('button', { type: 'button', 'aria-pressed': display === 'matrix', 'aria-selected': display === 'matrix', onClick: () => switchDisplay('matrix') }, '矩阵')))),

        !hubData && !hubError
          ? h('div', { className: 'kode-cap-grid kode-skeleton', 'aria-busy': true, 'aria-label': '正在读取插件与技能' },
              ...[0, 1, 2, 3].map(idx =>
                h('article', { key: idx, className: 'kode-cap-card', 'data-accent': 'disabled' },
                  h('div', { className: 'kode-cap-card-head' },
                    h('div', { className: 'kode-cap-head-left' },
                      h(SkeletonBar, { width: idx % 2 ? '138px' : '168px' })),
                    h(SkeletonBar, { width: '58px' })),
                  h('div', { className: 'kode-cap-card-stage' },
                    h(SkeletonBar, { width: '92%', className: 'is-note' }),
                    h(SkeletonBar, { width: '66%', className: 'is-note' })))))
          : filtered.length
            ? (display === 'matrix'
                ? h(HubMatrixView, {
                    items: filtered,
                    bots,
                    botScopedPlugins,
                    draftSelectingIds,
                    busyKeys,
                    onScopeChange: handleScopeChange,
                    onToggleBot: handleToggleBot,
                    onToggleInherit: handleToggleInherit,
                    onOpenDetail: item => setDetailTarget({ sourceId: item.sourceId, packagePath: item.pkg?.path ?? item.packageKey }),
                  })
                : h('div', { className: 'kode-cap-grid' }, ...filtered.map(item =>
                    h(CapabilityCard, {
                      key: item.id,
                      item,
                      bots,
                      botScopedPlugins,
                      draftSelecting: Boolean(draftSelectingIds[item.id]),
                      editing: Boolean(editingScopeIds[item.id]),
                      detailOpen: Boolean(expandedDetailIds[item.id]),
                      busyKeys,
                      errorByBot: errorByItemBot[item.id] ?? {},
                      pendingConfirm,
                      pendingMcpCount: pendingMcpById[item.id],
                      onToggleEdit: toggleEditScope,
                      onToggleDetail: toggleDetailCard,
                      onScopeChange: handleScopeChange,
                      onToggleBot: handleToggleBot,
                      onConfirmDisableLast: handleConfirmDisableLast,
                      onCancelConfirm: () => setPendingConfirm(null),
                      onToggleInherit: handleToggleInherit,
                      onResolveConflict: handleResolveConflict,
                      onOpenDetail: target => setDetailTarget({ sourceId: target.sourceId, packagePath: target.pkg?.path ?? target.packageKey }),
                      onUpdateService: updateService,
                    }))))
            : h('div', { className: 'kode-hub-empty-state' },
                h('strong', null, capabilities.length ? '当前筛选条件下没有匹配的插件或技能' : '还没有已安装的插件或技能'),
                h('p', { className: 'kode-config-note' }, capabilities.length
                  ? '可清除筛选条件以查看本机全部能力，或调整搜索关键词。'
                  : '可前往「SkillHub 市场」挑选现成技能，或在「插件来源」中登记 Git / 本地插件仓库。'),
                h('div', { className: 'kode-hub-empty-actions' },
                  (filterBot !== 'all' || filterType !== 'all' || searchQuery.trim()) && h(Button, {
                    type: 'button',
                    size: 'sm',
                    variant: 'outline',
                    onClick: () => { setFilterBot('all'); setFilterType('all'); setSearchQuery('') },
                  }, '清除全部筛选'),
                  h(Button, { type: 'button', size: 'sm', variant: 'primary', onClick: () => { setTab('skillhub'); setOpenPopoverSlug(null) } }, '前往 SkillHub 市场'),
                  h(Button, { type: 'button', size: 'sm', variant: 'outline', onClick: () => { setTab('sources'); setOpenPopoverSlug(null) } }, '管理插件来源')))),

      tab === 'skillhub' && h('section', { className: 'kode-settings-section', 'aria-label': 'SkillHub 市场' },
        h('div', { className: 'kode-memory-queue-bar kode-hub-context-bar' },
          h('div', { className: 'kode-memory-queue-left' },
            h('div', { className: 'kode-segmented', role: 'tablist', 'aria-label': '技能来源' },
              h('button', { type: 'button', role: 'tab', 'aria-selected': marketMode === 'skillhub', onClick: () => { setMarketMode('skillhub'); setOpenPopoverSlug(null) } }, 'SkillHub 在线市场'),
              h('button', { type: 'button', role: 'tab', 'aria-selected': marketMode === 'local', onClick: () => { setMarketMode('local'); setOpenPopoverSlug(null) } }, '这台电脑')),
            marketMode === 'local' && h('span', { className: 'kode-memory-queue-hint' }, '扫描 ~/.claude · ~/.agents · ~/.codex')),
          marketMode === 'skillhub' && h('div', { className: 'kode-memory-queue-right kode-hub-context-right' },
            h('form', {
              className: 'kode-hub-compact-search kode-hub-market-search-form',
              onSubmit: event => {
                event.preventDefault()
                searchMarket(marketQuery.trim()
                  ? `skillhub=search&q=${encodeURIComponent(marketQuery.trim())}`
                  : `skillhub=list${marketCategory ? `&category=${encodeURIComponent(marketCategory)}` : ''}`)
              },
            },
              h(IconSearchOutlineRegular, { size: 13, 'aria-hidden': true }),
              h('input', { type: 'search', 'aria-label': '搜索 SkillHub', placeholder: '搜索 SkillHub 技能…', value: marketQuery, onChange: event => setMarketQuery(event.target.value) }),
              h(Button, { type: 'submit', size: 'sm', variant: 'outline', disabled: marketBusy }, '搜索')))),
        marketMode === 'skillhub' && marketCategories.length > 0 && h('div', { className: 'kode-hub-filter-row' },
          h('button', { type: 'button', className: 'kode-hub-partner-pill is-text-only', 'aria-pressed': !marketCategory, onClick: () => { setMarketCategory(''); setMarketQuery(''); searchMarket('skillhub=list') } }, '热门'),
          ...marketCategories.map(cat =>
            h('button', { key: cat.key, type: 'button', className: 'kode-hub-partner-pill is-text-only', 'aria-pressed': marketCategory === cat.key, onClick: () => { setMarketCategory(cat.key); setMarketQuery(''); searchMarket(`skillhub=list&category=${encodeURIComponent(cat.key)}`) } }, cat.name))),
        h(Failure, { text: marketError }),
        marketBusy && !((marketMode === 'skillhub' ? marketResults?.skills : localList)?.length)
          ? h(SkeletonRows, { label: '正在读取技能列表', rows: 3, note: true, control: 'button' })
          : (() => {
              const rows = marketMode === 'skillhub' ? (marketResults?.skills ?? []) : (localList ?? [])
              if (!rows.length) return h('div', { className: 'kode-hub-empty-state' },
                h('strong', null, marketMode === 'skillhub' ? '没有找到相关技能' : '未扫描到本机技能'),
                h('p', { className: 'kode-config-note' }, marketMode === 'skillhub' ? '换个关键词试试，或浏览其他分类。' : '这台电脑的 ~/.claude、~/.agents、~/.codex 等 skills 目录里没有找到技能。'))
              return h('div', { className: 'kode-skill-grid' }, ...rows.map(skill => {
                const existing = capabilities.find(c => c.kind === 'skill' && c.slug === skill.slug)
                const providersByBot = providersForSkill(skill.slug)
                const providerNames = [...new Set(Object.values(providersByBot))]
                const popOpen = openPopoverSlug === skill.slug
                const btnText = existing
                  ? (existing.scope === 'global' ? kodeT('已装: 全局 ▾') : kodeT('已装: {n} 伙伴 ▾', { n: existing.botIds.length }))
                  : kodeT('安装给… ▾')
                return h('article', {
                  key: `${marketMode}:${skill.slug}:${skill.path || ''}`,
                  className: 'kode-skill-market-card',
                  'data-installed': existing ? 'true' : undefined,
                },
                  h('div', { className: 'kode-skill-market-head' },
                    h('div', { className: 'kode-skill-market-title-group' },
                      h('span', { className: 'kode-cap-glyph is-skill', 'aria-hidden': true }, (skill.name || skill.slug).slice(0, 1).toUpperCase()),
                      h('div', { className: 'kode-skill-market-copy' },
                        h('div', { className: 'kode-cap-title-row' },
                          h('strong', { className: 'kode-cap-name' }, skill.name || skill.slug),
                          providerNames.length > 0 && h(SettingsTag, { tone: 'warning' }, kodeT('插件 {name} 已内置', { name: providerNames[0] }))))),
                    h('div', { className: 'kode-popover-anchor' },
                      h(Button, {
                        type: 'button',
                        size: 'sm',
                        variant: existing ? 'outline' : 'primary',
                        'aria-expanded': popOpen,
                        disabled: installingSlug === skill.slug,
                        onClick: () => setOpenPopoverSlug(popOpen ? null : skill.slug),
                      }, installingSlug === skill.slug ? '安装中…' : btnText),
                      h(ScopeInstallPopover, {
                        skill,
                        bots,
                        existingCap: existing,
                        pluginProvidersByBot: providersByBot,
                        open: popOpen,
                        busy: installingSlug === skill.slug,
                        onClose: () => setOpenPopoverSlug(null),
                        onConfirm: async draft => {
                          setInstallingSlug(skill.slug)
                          try {
                            await applySkillScope({
                              slug: skill.slug,
                              name: skill.name || skill.slug,
                              description: skill.description || '',
                              source: marketMode,
                              path: skill.path || '',
                              currentScope: existing?.scope ?? 'bots',
                              currentBotIds: existing?.scope === 'global' ? (existing?.privateBotIds ?? []) : (existing?.botIds ?? []),
                              scope: draft.scope,
                              botIds: draft.botIds,
                              inheritToChildren: draft.inheritToChildren,
                            })
                            setOpenPopoverSlug(null)
                          } finally {
                            setInstallingSlug('')
                          }
                        },
                      }))),
                  skill.description && h('p', { className: 'kode-cap-desc' }, skill.description),
                  h('div', { className: 'kode-skill-market-foot' },
                    marketMode === 'skillhub'
                      ? h(React.Fragment, null,
                          h('span', null, kodeT('★ {stars} · 下载 {downloads}', { stars: skill.stars ?? 0, downloads: (skill.downloads ?? 0).toLocaleString() })),
                          h('span', { className: 'kode-hub-mono-pill is-muted' }, skill.slug))
                      : h('span', { className: 'kode-hub-mono-pill is-muted', title: skill.path }, skill.path || skill.slug)))
              }))
            })()),

      (sourcesMounted || tab === 'sources') && h('section', {
        className: 'kode-settings-section',
        'aria-label': '插件来源',
        hidden: tab !== 'sources' || undefined,
        'aria-hidden': tab !== 'sources' || undefined,
        style: tab !== 'sources' ? { display: 'none' } : undefined,
      },
        h(HubSettings, { key: host, host, hosts, sessions, slots, embedded: true, bots, botAgents })),

      h(Modal, {
        open: Boolean(detailSource) && !detailAgyTerminal,
        title: detailModalTitle,
        description: detailModalDesc || undefined,
        className: 'kode-source-dialog',
        closeLabel: '关闭',
        onClose: () => setDetailTarget(null),
        footer: detailSource && h('div', { className: 'kode-hub-dialog-footer' },
          h(Button, {
            type: 'button',
            size: 'sm',
            variant: 'outline',
            disabled: Boolean(busyKeys[detailSource.id] || busyKeys.__sync_all__),
            onClick: () => void handleSyncSource(detailSource.id),
          },
            h(IconRefreshOutlineRegular, { size: 13, className: busyKeys[detailSource.id] ? 'kode-spin' : undefined, 'aria-hidden': true }),
            busyKeys[detailSource.id] ? '同步中…' : '更新并同步'),
          h(Button, { type: 'button', size: 'sm', variant: 'primary', onClick: () => setDetailTarget(null) }, '完成')),
      },
        detailSource && h(SourcePreview, {
          source: detailSource,
          packagePath: detailTarget?.packagePath ?? null,
          onPackageChange: path => setDetailTarget(prev => prev ? { ...prev, packagePath: path } : null),
          host,
          targetOptions,
          busy: Boolean(busyKeys[detailTarget?.sourceId]),
          packageToggle: Boolean(hubData?.capabilities?.packageToggle),
          botScopedPlugins,
          bots,
          botAgents,
          mcpProfiles: detailMcpProfiles,
          mcpStatuses,
          mcpErrors,
          mcpPending,
          mcpHostName: currentHostName,
          onRefreshMcp: refreshDetailMcp,
          onRetryMcp: loginDetailMcp,
          onUpdateService: updateService,
          onTogglePackage: (source, pkg, enabled) => void handleTogglePackageEnabled(source, pkg, enabled),
          onChangePackageScope: (source, pkg, patch) => {
            const cap = capabilities.find(c => c.sourceId === source.id && (c.pkg === pkg || c.packageKey === sourcePackageKey(pkg, Boolean(hubData?.capabilities?.packageToggle))))
            if (cap) void applyItemScope(cap, patch.scope, patch.botIds, patch.inheritToChildren)
          },
        })),
      detailAgyTerminal && typeof AgyMcpTerminal === 'function' && h(AgyMcpTerminal, {
        key: detailAgyTerminal.id,
        target: detailAgyTerminal,
        onClose: () => {
          const closed = detailAgyTerminal
          setDetailAgyTerminal(null)
          void refreshDetailMcp(closed.source, closed.profileId, { botId: closed.botId })
        },
      }))
  }
