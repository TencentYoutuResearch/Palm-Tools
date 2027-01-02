  let pendingPaCommand = null
  function paMainRuntime(summary, catalog) {
    const state = summary?.state?.pa_state
    return state?.active_runtime_session_id || state?.runtime_session_id
      || Object.keys(catalog ?? {}).find(id => catalog[id]?.pa_main)
      || resolveNativePaSessionTarget(catalog, state?.active_session, state?.active_session_cursor)
  }

  function isPaWorkspaceOrCwd(row) {
    if (!row || typeof row !== 'object') return false
    if (row.pa_main === true || row.pa_incognito === true) return true
    const wsCandidates = [
      row.workspace,
      row.workspaceName,
      row.workspaceId,
      row.workspace?.name,
      row.workspace?.id,
      row.repoName,
    ]
    for (const candidate of wsCandidates) {
      if (typeof candidate === 'string' && candidate.trim().toLowerCase() === 'kode-pa') return true
    }
    const cwdCandidates = [row.cwd, row.workspacePath, row.workingDirectory, row.directory]
    for (const candidate of cwdCandidates) {
      if (typeof candidate === 'string' && /(?:^|[\\/])\.kode[\\/]pa[\\/]?$/i.test(candidate.trim())) return true
    }
    return false
  }

  function resolvePaSessionSubject(sessionId, {
    host = 'local',
    summary = typeof paSummarySnap === 'object' ? paSummarySnap : null,
    catalogById,
    row,
    directorySessions,
    roster,
    treeLinks,
  } = {}) {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : (sessionId != null ? String(sessionId).trim() : '')
    if (!sid || host !== 'local') return null
    const catalogRow = catalogById?.[sid]
    const dirRow = row ?? (Array.isArray(directorySessions) ? directorySessions.find(item => String(item?.id) === sid) : undefined)
    if (typeof isPartnerOwnedSession === 'function' && isPartnerOwnedSession(sid, { roster, catalogById, treeLinks })) return null
    const privacyKind = typeof resolvePaPrivacySessionKind === 'function'
      ? resolvePaPrivacySessionKind(sid, {
        paState: summary?.state,
        receipt: summary?.lastReceipt,
        incognitoSessionId: summary?.incognitoSessionId,
        incognitoRuntimeSessionId: summary?.incognitoRuntimeSessionId,
        host,
        roster,
        catalogById,
        treeLinks,
        directorySessions,
      })
      : null
    const privateChat = Boolean(
      privacyKind === 'incognito'
      || summary?.incognitoRuntimeSessionId === sid
      || catalogRow?.pa_incognito === true
      || dirRow?.pa_incognito === true,
    )
    const isMain = Boolean(
      privacyKind === 'main'
      || catalogRow?.pa_main === true
      || dirRow?.pa_main === true
      || sid === paMainRuntime(summary, catalogById),
    )
    const isSubagent = catalogRow?.origin === 'subagent' || dirRow?.origin === 'subagent'
    const hasTreeParent = Array.isArray(treeLinks) && treeLinks.some(
      link => String(link?.child) === sid && link?.parent && String(link.parent) !== sid && !link?.archived,
    )
    const isWorkspaceMatch = !isSubagent && !hasTreeParent && (isPaWorkspaceOrCwd(catalogRow) || isPaWorkspaceOrCwd(dirRow))
    if (!privateChat && !isMain && !isWorkspaceMatch) return null
    return { ...paAsPartnerSubject(summary), main_session_id: sid, privateChat, summary }
  }

  function usePaPartner(sessionId, catalog, extra = {}) {
    const summary = usePaSummary()
    const host = extra.host ?? ((typeof transport === 'object' && transport?.current) || 'local')
    return resolvePaSessionSubject(sessionId, {
      ...extra,
      host,
      summary,
      catalogById: catalog,
    })
  }

  function openPaBoard(sessionId) {
    pendingBotSettings = { botId: 'pa', sessionId, tab: 'board', seq: ++pendingBotSettingsSeq }
    sessionViewOpeners.get(sessionId)?.('kode-bot-settings')
    notifyBotSettingsSync()
  }

  function PaBoardShortcut({ sessionId, dismissOverlay }) {
    const catalog = typeof selectSessionOwnershipCatalog === 'function'
      ? useSessionCatalog(byId => selectSessionOwnershipCatalog(byId, sessionId), sameSessionOwnershipCatalog)
      : useSessionCatalog()
    const pa = usePaPartner(sessionId, catalog)
    if (!pa || pa.privateChat) return null
    const open = () => { dismissOverlay?.(); openPaBoard(sessionId) }
    if (typeof KodeIconButton === 'function') {
      return h(KodeIconButton, {
        icon: '↗',
        label: kodeT('伙伴看板'),
        size: 'xs',
        className: 'kode-section-icon-button',
        onClick: open,
      })
    }
    return h('button', { type: 'button', className: 'kode-section-icon-button', title: kodeT('伙伴看板'),
      'aria-label': kodeT('伙伴看板'), onClick: open }, '↗')
  }

  function PaPanelBoard({ bot, renderFactorySlot }) {
    const [filter, select] = useState('active')
    const state = bot.summary.state
    const recent = collectPaCollabTimeline(state)
    const active = collectPaInFlightActivity(state?.devices).items
    const pending = active.filter(row => ['needs_user', 'decision'].includes(row.status))
    for (const device of state?.devices ?? []) {
      for (const task of device.partner_tasks ?? []) {
        if (task.idle && task.status === 'needs_user') pending.push({
          id: task.task_id,
          summary: typeof resolveTaskSessionTitle === 'function' ? resolveTaskSessionTitle(task, task.label) : task.label,
          botName: task.bot_name,
          updatedAtMs: task.updated_at_ms,
          jumpSessionId: typeof resolveTaskSessionId === 'function' ? resolveTaskSessionId(task) : (task.messaging_session_id || task.session_id),
          liveStatus: typeof formatTaskLiveSubstatus === 'function' ? formatTaskLiveSubstatus(task) : null,
        })
      }
    }
    const groups = [
      ['pending', kodeT('待处理'), pending],
      ['active', kodeT('进行中'), active.filter(row => !['needs_user', 'decision'].includes(row.status))],
      ['recent', kodeT('24h 轨迹'), recent],
    ]
    const renderGhostBtn = (props, ...children) => (typeof Button !== 'undefined' && Button
      ? h(Button, { type: 'button', size: 'sm', variant: 'ghost', ...props }, ...children)
      : h('button', { type: 'button', ...props }, ...children))
    return h(React.Fragment, null,
      bot.openBoard && renderGhostBtn({ className: 'kode-pa-btn-txt', onClick: bot.openBoard }, kodeT('伙伴看板'), ' ↗'),
      h(PanelFilterBoard, {
        filter, onSelectFilter: select, filters: groups.map(([id, label, items]) => ({ id, label, count: items.length })),
        filterLabel: kodeT('伙伴看板'), rows: [...groups.find(group => group[0] === filter)[2]].sort((a, b) => b.updatedAtMs - a.updatedAtMs),
        listKey: bot.main_session_id + filter, renderFactorySlot, emptyText: '—',
        renderRow: row => {
          const targetSid = row.jumpSessionId || row.targetSessionId || row.sessionId
          const liveTone = row.liveStatus?.tone === 'warn' ? 'warning' : row.liveStatus?.tone === 'ok' ? 'success' : 'info'
          const liveClass = row.liveStatus?.tone === 'warn' ? 'is-warn' : row.liveStatus?.tone === 'ok' ? 'is-ok' : 'is-accent'
          return h('details', { key: row.id },
            h('summary', { style: { overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' } },
              row.botName, ' · ', row.summary,
              row.liveStatus?.label && (typeof KodeTag === 'function'
                ? h(KodeTag, { tone: liveTone, size: 'xs', className: `kode-pa-tag ${liveClass}`, style: { marginInlineStart: 6 } }, row.liveStatus.label)
                : h('span', { className: `kode-pa-tag ${liveClass}`, style: { marginInlineStart: 6 } }, row.liveStatus.label))),
            ...[row, ...(row.history ?? [])].map(step => h('p', { key: step.id, style: { overflowWrap: 'anywhere' } },
              paFormatClock(step.updatedAtMs), ' ', step.summary)),
            targetSid && renderGhostBtn({
              className: 'kode-pa-btn-txt',
              onClick: () => void openPeerSession(targetSid),
            }, kodeT('查看执行记录'), ' ↗'))
        },
      }))
  }

  function PaPanelPartners({ bot, roster, renderFactorySlot }) {
    const renderGhostBtn = (props, ...children) => (typeof Button !== 'undefined' && Button
      ? h(Button, { type: 'button', size: 'sm', variant: 'ghost', ...props }, ...children)
      : h('button', { type: 'button', ...props }, ...children))
    return h(PanelList, { rows: roster?.bots ?? [], renderFactorySlot, visibleLimit: 5,
      renderRow: partner => h('div', { key: partner.id },
        renderGhostBtn({ className: 'kode-pa-btn-txt',
          onClick: () => partner.main_session_id ? openPeerSession(partner.main_session_id) : openPaBoard(bot.main_session_id) },
          h(BotAvatar, { bot: partner, size: 18 }), ' ', partner.name),
        ...(partner.sessions ?? []).filter(row => row.id !== partner.main_session_id && ['busy', 'running'].includes(row.status))
          .map(row => renderGhostBtn({ key: row.id, onClick: () => openPeerSession(row.id) }, row.title || partner.name))) })
  }

  function usePaRemoteSessions(devices, localId) {
    const [sessions, setSessions] = useState({})
    const ids = JSON.stringify(devices.filter(d => d.online && d.device_id !== localId).map(d => d.device_id).sort())
    useEffect(() => {
      const controller = new AbortController()
      for (const device_id of JSON.parse(ids)) {
        kodeAccountFetch(nodeApiPath({ device_id }), undefined, controller.signal).then(result => {
          if (controller.signal.aborted || !Array.isArray(result?.sessions)) return
          setSessions(prev => ({ ...prev, [device_id]: result.sessions.filter(s => s.bot_id && s.id) }))
        }).catch(() => {
          if (!controller.signal.aborted) setSessions(prev => ({ ...prev, [device_id]: [] }))
        })
      }
      return () => controller.abort()
    }, [ids])
    return sessions
  }

  function PaPartnerBoard({ summary, roster, commandPartner, openInbox }) {
    const network = useAccountDevices()
    useEffect(() => { void refreshPaSummary() }, [])
    const [scope, setScope] = useState('')
    const [status, setStatus] = useState('')
    const localId = network.selfDeviceId || 'local'
    const remote = usePaRemoteSessions(network.devices, localId)
    const nodes = new Map([[localId, { device_id: localId, name: network.selfDeviceName || kodeT('这台电脑'), online: true }]])
    for (const device of [...network.devices, ...(summary.state?.devices ?? [])]) {
      const id = network.devices.find(node => node.cloud_device_id && node.cloud_device_id === device.device_id)?.device_id || device.device_id
      if (id) nodes.set(id, { ...nodes.get(id), ...device, device_id: id, targetId: device.device_id })
    }
    for (const device of nodes.values()) {
      if (!device.online || !remote[device.device_id]) continue
      const partnerMap = new Map((device.partners ?? []).map(p => [p.bot_id, p]))
      const tasks = [...(device.partner_tasks ?? [])]
      for (const row of remote[device.device_id]) {
        const partner = partnerMap.get(row.bot_id) ?? { bot_id: row.bot_id, name: row.bot_name, model: row.model }
        const main = row.bot_kind === 'main'
        const active = ['busy', 'running', 'needs_user', 'waiting'].includes(row.status) || row.pending_interaction
        partnerMap.set(row.bot_id, { ...partner, avatar: partner.avatar || row.avatar_id,
          main_session_id: main ? String(row.id) : partner.main_session_id, status: active ? 'busy' : partner.status })
        if (active && !tasks.some(t => String(t.session_id) === String(row.id))) {
          tasks.push({ bot_id: row.bot_id, session_id: row.id, label: row.title || row.bot_name,
            status: row.pending_interaction ? 'needs_user' : row.status })
        }
      }
      device.partners = [...partnerMap.values()]
      device.partner_tasks = tasks
    }
    const local = nodes.get(localId)
    const partners = new Map((local.partners ?? []).map(p => [p.bot_id, p]))
    for (const bot of roster?.bots ?? []) partners.set(bot.id, { ...partners.get(bot.id), ...bot, bot_id: bot.id })
    local.partners = [...partners.values()]
    const devices = [...nodes.values()].sort((a, b) => Number(!!b.online) - Number(!!a.online))

    const fleetStats = { total: 0, healthy: 0, activeTasks: 0, needsUser: 0, alerts: 0, idleCount: 0, firstIdleName: '' }
    for (const dev of devices) {
      const resolved = resolveDevicePartnerRoster(dev)
      fleetStats.activeTasks += resolved.tasks.length
      fleetStats.needsUser += resolved.tasks.filter(t => t.status === 'needs_user').length
      for (const p of resolved.partners) {
        const raw = (dev.partners ?? []).find(row => row.bot_id === p.bot_id) || p
        fleetStats.total += 1
        const quotaPct = typeof raw.quota_pressure === 'number' ? Math.round(raw.quota_pressure * 100) : null
        const hasAlert = Boolean(raw.degraded) || (quotaPct != null && quotaPct >= 80)
        if (hasAlert) fleetStats.alerts += 1
        if (dev.online && !hasAlert) fleetStats.healthy += 1
        if (!dev.online || (p.status !== 'busy' && !resolved.tasks.some(t => t.bot_id === p.bot_id) && raw.effective_tokens_24h === 0)) {
          fleetStats.idleCount += 1
          if (!fleetStats.firstIdleName) fleetStats.firstIdleName = p.name
        }
      }
    }
    const healthPct = fleetStats.total > 0 ? Math.round((fleetStats.healthy / fleetStats.total) * 100) : 100
    const statusOptions = [
      ['', kodeT('全部')],
      ['busy', kodeT('进行中')],
      ['alert', kodeT('告警')],
      ['available', kodeT('待命')],
      ['offline', kodeT('离线')],
    ]
    const renderBtn = (variant, props, ...children) => (typeof Button !== 'undefined' && Button
      ? h(Button, { type: 'button', size: 'sm', variant, ...props }, ...children)
      : h('button', { type: 'button', ...props }, ...children))
    const renderTag = (tone, props, ...children) => (typeof KodeTag === 'function'
      ? h(KodeTag, { tone, size: 'xs', ...props }, ...children)
      : h('span', props, ...children))
    const deviceChipOptions = [
      { id: '', label: kodeT('全部设备 ({n})', { n: devices.length }) },
      ...devices.map(d => ({
        id: d.device_id,
        label: h(React.Fragment, null,
          h('span', { className: `kode-pa-dot-mini${d.online ? '' : ' is-off'}` }),
          paDeviceDisplayName(d)),
        tone: d.online ? undefined : 'neutral',
      })),
    ]
    const visibleDeviceGroups = devices.filter(d => !scope || scope === d.device_id).map(device => {
      const { partners: resolvedPartners, tasks } = resolveDevicePartnerRoster(device)
      const visible = resolvedPartners.filter(p => {
        const raw = (device.partners ?? []).find(row => row.bot_id === p.bot_id) || p
        const quotaPct = typeof raw.quota_pressure === 'number' ? Math.round(raw.quota_pressure * 100) : null
        const isAlert = Boolean(raw.degraded) || (quotaPct != null && quotaPct >= 80)
        if (!status) return true
        if (status === 'alert') return isAlert
        if (status === 'offline') return !device.online
        return device.online && p.status === status
      })
      if (!visible.length && status) return null
      return { device, visible, tasks }
    }).filter(Boolean)

    return h('div', { className: 'kode-pa-board-root', 'data-pa-partner-board': '1' },
      h('div', { className: 'kode-pa-fleet-health' },
        h('div', { className: 'kode-pa-health-kpi' },
          h('span', { className: 'kode-pa-health-label' }, kodeT('舰队健康度')),
          h('div', { className: 'kode-pa-health-val' }, `${healthPct}%`,
            h('span', { className: 'kode-pa-health-sub' }, kodeT('{ok}/{total} 正常', { ok: fleetStats.healthy, total: fleetStats.total })))),
        h('div', { className: 'kode-pa-health-kpi' },
          h('span', { className: 'kode-pa-health-label' }, kodeT('在途子任务')),
          h('div', { className: 'kode-pa-health-val' }, String(fleetStats.activeTasks),
            h('span', { className: 'kode-pa-health-sub' }, kodeT('{n} 项待确认', { n: fleetStats.needsUser })))),
        h('div', { className: `kode-pa-health-kpi${fleetStats.alerts > 0 ? ' is-warn' : ''}` },
          h('span', { className: 'kode-pa-health-label' }, kodeT('配额 / 劣化告警')),
          h('div', { className: 'kode-pa-health-val' }, String(fleetStats.alerts),
            h('span', { className: 'kode-pa-health-sub' }, fleetStats.alerts > 0 ? kodeT('需关注切换') : kodeT('路由健康')))),
        h('div', { className: 'kode-pa-health-kpi' },
          h('span', { className: 'kode-pa-health-label' }, kodeT('闲置伙伴治理')),
          h('div', { className: 'kode-pa-health-val' }, String(fleetStats.idleCount),
            h('span', { className: 'kode-pa-health-sub' }, fleetStats.firstIdleName || kodeT('暂无闲置'))))),

      fleetStats.idleCount > 0 && (typeof KodeBanner === 'function'
        ? h(KodeBanner, {
          tone: 'info',
          className: 'kode-pa-idle-gov',
          description: kodeT('闲置治理提示：检测到 {n} 位低活跃或离线伙伴，可按需无损归档以停用巡检 Cron 并保留记忆与目录。', { n: fleetStats.idleCount }),
          action: openInbox ? renderBtn('outline', { onClick: openInbox }, kodeT('查看治理提案 →')) : null,
        })
        : h('div', { className: 'kode-pa-idle-gov' },
          h('span', null, kodeT('闲置治理提示：检测到 {n} 位低活跃或离线伙伴，可按需无损归档以停用巡检 Cron 并保留记忆与目录。', { n: fleetStats.idleCount })),
          openInbox && renderBtn('outline', { className: 'kode-pa-evo-btn is-sec', onClick: openInbox }, kodeT('查看治理提案 →')))),

      h('div', { className: 'kode-pa-board-toolbar' },
        typeof KodeFilterChips === 'function'
          ? h(KodeFilterChips, {
            label: kodeT('跨设备伙伴状态'),
            className: 'kode-pa-device-pills',
            value: scope,
            options: deviceChipOptions,
            onChange: setScope,
          })
          : h('div', { className: 'kode-pa-device-pills', role: 'group', 'aria-label': kodeT('跨设备伙伴状态') },
            h('button', {
              type: 'button',
              className: `kode-pa-device-pill${!scope ? ' is-active' : ''}`,
              'aria-pressed': !scope,
              onClick: () => setScope(''),
            }, kodeT('全部设备 ({n})', { n: devices.length })),
            ...devices.map(d => h('button', {
              key: d.device_id,
              type: 'button',
              className: `kode-pa-device-pill${scope === d.device_id ? ' is-active' : ''}`,
              'aria-pressed': scope === d.device_id,
              onClick: () => setScope(d.device_id),
            }, h('span', { className: `kode-pa-dot-mini${d.online ? '' : ' is-off'}` }), paDeviceDisplayName(d)))),

        typeof KodeSegmentedChoice === 'function'
          ? h(KodeSegmentedChoice, {
            label: kodeT('伙伴看板'),
            size: 'sm',
            className: 'kode-pa-segmented',
            value: status,
            options: statusOptions.map(([value, label]) => ({ value, label })),
            onChange: setStatus,
          })
          : h('div', { className: 'kode-pa-segmented', role: 'group', 'aria-label': kodeT('伙伴看板') },
            ...statusOptions.map(([value, label]) => h('button', {
              key: value || 'all',
              type: 'button',
              className: status === value ? 'is-active' : '',
              'aria-pressed': status === value,
              onClick: () => setStatus(value),
            }, label)))),

      visibleDeviceGroups.length === 0 && (typeof KodeEmptyState === 'function'
        ? h(KodeEmptyState, { compact: true, title: kodeT('伙伴看板'), description: '—' })
        : h('div', { className: 'kode-pa-empty' }, '—')),

      ...visibleDeviceGroups.map(({ device, visible, tasks }) => (
        h('details', { className: 'kode-pa-fleet-group', key: device.device_id, open: !!device.online },
          h('summary', null,
            h('span', { className: 'kode-pa-fleet-group-title' },
              h('span', { className: `kode-pa-dot-mini${device.online ? '' : ' is-off'}` }),
              h('span', null, paDeviceDisplayName(device)),
              renderTag(device.online ? 'success' : 'neutral', { className: 'kode-pa-tag' }, device.online ? kodeT('在线') : kodeT('离线')),
              h('span', { style: { fontSize: 11.5, fontWeight: 500, color: 'var(--pa-muted)' } }, kodeT('{n} 位伙伴', { n: visible.length })))),
          h('div', { className: 'kode-pa-fleet-grid' },
            ...visible.map(partner => {
              const raw = (device.partners ?? []).find(p => p.bot_id === partner.bot_id) || partner
              const host = device.device_id === localId ? 'local' : device.device_id
              const open = id => {
                if (host === 'local') return openPeerSession(id)
                selectAccountDevice(host)
                const session = remote[host]?.find(row => String(row.id) === String(id) || row.messaging_session_id === id)
                openRemoteDeviceSession(host, session?.id ?? id, session)
              }
              const partnerTasks = tasks.filter(t => t.bot_id === partner.bot_id)
              const hasPendingApproval = partnerTasks.some(t => t.status === 'needs_user')
              const quotaPct = typeof raw.quota_pressure === 'number' ? Math.max(0, Math.min(100, Math.round(raw.quota_pressure * 100))) : null
              const isDegraded = Boolean(raw.degraded)
              const isHighQuota = quotaPct != null && quotaPct >= 80
              const isAlert = isDegraded || isHighQuota
              const haloCls = !device.online ? 'is-idle' : isAlert ? 'is-warn' : partner.status === 'busy' ? 'is-running' : 'is-ready'
              const statusPillCls = !device.online ? '' : isAlert ? 'is-warn' : partner.status === 'busy' ? 'is-accent' : 'is-ok'
              const statusTone = !device.online ? 'neutral' : isAlert ? 'warning' : partner.status === 'busy' ? 'info' : 'success'
              const statusText = !device.online ? kodeT('离线') : isAlert ? kodeT('劣化告警') : partner.status === 'busy' ? kodeT('进行中') : kodeT('待命')
              const modelSpec = [raw.backend_key, partner.model, raw.reasoning_effort].filter(Boolean).join(' / ')
              return h('article', {
                key: partner.bot_id,
                className: `kode-pa-partner-card${isAlert ? ' is-alert' : ''}`,
                'data-pa-partner-id': partner.bot_id,
              },
                h('div', { className: 'kode-pa-partner-top' },
                  h('div', { className: `kode-pa-av-halo ${haloCls}` },
                    h('div', { className: 'kode-pa-av-halo-inner' },
                      h(BotAvatar, { bot: { ...raw, id: partner.bot_id }, size: 32, showStatus: false })),
                    h('span', { className: 'kode-pa-av-dot' })),
                  h('div', { className: 'kode-pa-partner-meta' },
                    h('div', { className: 'kode-pa-partner-name-row' },
                      h('span', { className: 'kode-pa-partner-name' }, partner.name),
                      h('div', { style: { display: 'flex', gap: 4, flexShrink: 0 } },
                        isDegraded && renderTag('warning', { className: 'kode-pa-tag is-warn', 'data-pa-degraded': '1' }, kodeT('已劣化')),
                        renderTag(statusTone, { className: `kode-pa-tag ${statusPillCls}`.trim() }, statusText))),
                    raw.tagline && h('span', { className: 'kode-pa-partner-tagline', title: raw.tagline }, raw.tagline),
                    h('div', { className: 'kode-pa-partner-spec' },
                      modelSpec && h('span', null, modelSpec),
                      modelSpec && raw.effective_tokens_24h != null && h('span', null, '·'),
                      raw.effective_tokens_24h != null && h('span', null, `24h ${Number(raw.effective_tokens_24h).toLocaleString()} tokens`)))),

                quotaPct != null && h('div', {
                  className: `kode-pa-quota-row${isHighQuota ? ' is-high' : ''}`,
                  'data-pa-quota-pressure': String(quotaPct),
                },
                  h('div', { className: 'kode-pa-quota-head' },
                    h('span', null, isHighQuota ? kodeT('配额压力偏高') : kodeT('配额健康')),
                    h('strong', null, `${quotaPct}%`)),
                  h('div', { className: 'kode-pa-quota-track' },
                    h('div', {
                      className: `kode-pa-quota-fill${isHighQuota ? ' is-warn' : quotaPct <= 35 ? ' is-ok' : ''}`,
                      style: { width: `${quotaPct}%` },
                    }))),

                partnerTasks.length > 0 && h('div', { className: 'kode-pa-subtask-tree' },
                  ...partnerTasks.map((t, i) => {
                    const targetSid = host === 'local'
                      ? (typeof resolveTaskSessionId === 'function' ? resolveTaskSessionId(t) : (t.session_uuid || t.messaging_session_id || t.session_id))
                      : (t.session_id || t.session_uuid || t.messaging_session_id)
                    const taskTitle = typeof resolveTaskSessionTitle === 'function'
                      ? resolveTaskSessionTitle(t, t.label)
                      : t.label
                    const live = typeof formatTaskLiveSubstatus === 'function' ? formatTaskLiveSubstatus(t) : null
                    const tagClass = live?.tone === 'warn' || t.status === 'needs_user'
                      ? 'is-warn'
                      : live?.tone === 'ok'
                        ? 'is-ok'
                        : 'is-accent'
                    const tagTone = live?.tone === 'warn' || t.status === 'needs_user'
                      ? 'warning'
                      : live?.tone === 'ok'
                        ? 'success'
                        : 'info'
                    const tagText = live?.label || (t.status === 'needs_user' ? kodeT('待处理') : kodeT('进行中'))
                    return h('button', {
                      key: t.task_id || i,
                      type: 'button',
                      className: 'kode-pa-subtask-item',
                      title: targetSid ? kodeT('查看执行记录') : taskTitle,
                      disabled: !device.online || !targetSid,
                      onClick: () => open(targetSid),
                    },
                      h('span', { className: 'kode-pa-subtask-label' }, '↳ ', taskTitle),
                      renderTag(tagTone, { className: `kode-pa-tag ${tagClass}` }, tagText),
                      targetSid && h('span', { className: 'kode-pa-subtask-open', 'aria-hidden': true }, '↗'))
                  })),

                h('div', { className: 'kode-pa-partner-foot' },
                  partner.main_session_id && renderBtn('ghost', {
                    disabled: !device.online,
                    onClick: () => open(partner.main_session_id),
                  }, kodeT('打开会话')),
                  renderBtn('outline', {
                    disabled: !device.online,
                    onClick: () => {
                      if (commandPartner) return commandPartner(partner.name, device.targetId ?? device.device_id)
                      pendingPaCommand = { name: partner.name, deviceId: device.targetId ?? device.device_id }
                      openPaPage?.()
                      window.dispatchEvent?.(new CustomEvent('kode-pa-command'))
                    },
                  }, kodeT('派单 @')),
                  hasPendingApproval && openInbox && renderBtn('primary', {
                    onClick: openInbox,
                  }, kodeT('去审批'))))
            })))
      )))
  }

  function PaSettingsPane({ tab, bot, data }) {
    const state = bot.summary.state?.pa_state
    const [backend, setBackend] = useState(state?.backend_key || '')
    const [model, setModel] = useState(state?.model || '')
    const [error, setError] = useState('')
    const [busy, setBusy] = useState(false)
    if (tab === 'board') return h(PaPartnerBoard, { summary: bot.summary, roster: data, commandPartner: bot.commandPartner, openInbox: bot.openInbox })
    if (tab === 'memory') return h('div', { className: 'kode-settings-group' },
      h('div', { className: 'kode-settings-card' },
        typeof KodeSettingRow === 'function'
          ? h(KodeSettingRow, {
            title: kodeT('共享记忆'),
            description: kodeT('偏好与标准'),
            control: h(Button, { size: 'sm', variant: 'outline', onClick: () => openMemoryPage?.({ tab: 'facts' }) }, kodeT('查看共享记忆库')),
          })
          : h('div', { className: 'kode-integration-row' },
            h('span', null, h('strong', null, kodeT('共享记忆'))),
            h(Button, { size: 'sm', variant: 'outline', onClick: () => openMemoryPage?.({ tab: 'facts' }) }, kodeT('查看共享记忆库')))))
    if (tab === 'runtime') return h('div', { className: 'kode-settings-group' },
      h('div', { className: 'kode-settings-card' },
        h('div', { className: 'kode-integration-row kode-settings-select-row' },
          h('span', { className: 'kode-bot-row-copy' },
            h('strong', null, kodeT('运行 Agent'))),
          h('div', { className: 'kode-settings-row-control' },
            h(SelectField, { label: 'Agent', showLabel: false, value: backend, options: data.agents.map(a => ({ value: a.backend_key, label: a.name })),
              disabled: busy, onChange: key => { setBackend(key); setModel('') } }))),
        h('div', { className: 'kode-integration-row kode-settings-select-row' },
          h('span', { className: 'kode-bot-row-copy' },
            h('strong', null, kodeT('默认模型'))),
          h('div', { className: 'kode-settings-row-control' },
            h(BotModelPicker, { showLabel: false, profileId: data.agents.find(a => a.backend_key === backend)?.profile_id, model, disabled: busy, onChange: setModel }))),
        h('div', { className: 'kode-pa-runtime-actions' },
          h(Button, { size: 'sm', variant: 'primary', disabled: busy || !backend, onClick: async () => {
            setBusy(true)
            try {
              await paRequest('/runtime', { method: 'PUT', body: buildPaRuntimeUpdateRequest({ backendKey: backend, model }) })
              await refreshPaSummary()
              setError('')
            } catch (e) { setError(paErrorMessage(e, kodeT)) } finally { setBusy(false) }
          } }, kodeT('保存更改')))),
      error && (typeof KodeInlineAlert === 'function'
        ? h(KodeInlineAlert, { tone: 'error', text: error })
        : h(Failure, { text: error })))
    if (tab === 'skills') return h(BotSkillsPanel, { bot })
    return h(PaAlterPanel, { key: tab, section: tab, refresh: refreshPaSummary })
  }

  const PA_TOPBAR_PANEL_ICON = h('svg', {
    className: 'kode-pg-ic',
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: '1.45',
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
  },
    h('rect', { x: '2.2', y: '2.7', width: '11.6', height: '10.6', rx: '2' }),
    h('path', { d: 'M10 2.7v10.6' }))

  // A PTY or a remote PA has no local DSH catalog entry. Supply the same
  // conversation view and header slots without registering a durable agent.
  function PaSessionTransportAdapter({ bot, activeTab, select, busy, toggle, panel, togglePanel, hasSceneHint = false }) {
    const tabs = [{ id: 'chat', label: kodeT('对话') }]
    if (!bot.privateChat) tabs.push({ id: 'trajectory', label: kodeT('近期活动轨迹') }, { id: 'kode-bot-settings', label: kodeT('伙伴设置') })
    const title = bot.privateChat ? kodeT('退出无痕会话并返回主线（临时记录将被清除）') : kodeT('无痕会话')
    const panelTitle = kodeT('伙伴看板')
    return h(PartnerLiquidGlassHeader, {
      bot, sessionId: bot.main_session_id, selectView: select, hasSceneHint,
      useConversationViews: read => read(tabs), useStore: read => read({ view: activeTab }),
      renderSlot: name => {
        if (name === 'conversation.session.header.actions') return h('button', {
          type: 'button',
          className: `kode-pg-glass-btn kode-pa-incognito-action${bot.privateChat ? ' is-active' : ''}`,
          'data-pa-action': 'incognito-toggle',
          'aria-label': title,
          title,
          'aria-pressed': bot.privateChat,
          disabled: busy,
          onClick: toggle,
        }, h(IconEyeOffOutlineRegular, { size: 16 }))
        if (!bot.privateChat && name === 'conversation.session.header.utilities') return h('button', {
          type: 'button',
          className: `kode-pg-glass-btn${panel ? ' is-active' : ''}`,
          'aria-label': panelTitle,
          title: panelTitle,
          'aria-pressed': panel,
          onClick: togglePanel,
        }, PA_TOPBAR_PANEL_ICON)
        return null
      },
    })
  }
