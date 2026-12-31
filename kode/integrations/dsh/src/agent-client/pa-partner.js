  let pendingPaCommand = null
  function paMainRuntime(summary, catalog) {
    const state = summary?.state?.pa_state
    return state?.active_runtime_session_id || state?.runtime_session_id
      || Object.keys(catalog ?? {}).find(id => catalog[id]?.pa_main)
      || resolveNativePaSessionTarget(catalog, state?.active_session, state?.active_session_cursor)
  }

  function usePaPartner(sessionId, catalog) {
    const summary = usePaSummary()
    if (!sessionId || (transport?.current ?? 'local') !== 'local') return null
    const privateChat = summary.incognitoRuntimeSessionId === sessionId || catalog?.[sessionId]?.pa_incognito
    if (!privateChat && !catalog?.[sessionId]?.pa_main && sessionId !== paMainRuntime(summary, catalog)) return null
    return { ...paAsPartnerSubject(summary), main_session_id: sessionId, privateChat, summary }
  }

  function openPaBoard(sessionId) {
    pendingBotSettings = { botId: 'pa', sessionId, tab: 'board', seq: ++pendingBotSettingsSeq }
    sessionViewOpeners.get(sessionId)?.('kode-bot-settings')
    notifyBotSettingsSync()
  }

  function PaBoardShortcut({ sessionId, dismissOverlay }) {
    const pa = usePaPartner(sessionId, useSessionCatalog())
    if (!pa || pa.privateChat) return null
    return h('button', { type: 'button', className: 'kode-section-icon-button', title: kodeT('伙伴看板'),
      'aria-label': kodeT('伙伴看板'), onClick: () => { dismissOverlay?.(); openPaBoard(sessionId) } }, '↗')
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
          id: task.task_id, summary: task.label, botName: task.bot_name, updatedAtMs: task.updated_at_ms,
        })
      }
    }
    const groups = [
      ['pending', kodeT('待处理'), pending],
      ['active', kodeT('进行中'), active.filter(row => !['needs_user', 'decision'].includes(row.status))],
      ['recent', kodeT('24h 轨迹'), recent],
    ]
    return h(React.Fragment, null,
      bot.openBoard && h('button', { type: 'button', className: 'kode-pa-btn-txt', onClick: bot.openBoard }, kodeT('伙伴看板'), ' ↗'),
      h(PanelFilterBoard, {
        filter, onSelectFilter: select, filters: groups.map(([id, label, items]) => ({ id, label, count: items.length })),
        filterLabel: kodeT('伙伴看板'), rows: [...groups.find(group => group[0] === filter)[2]].sort((a, b) => b.updatedAtMs - a.updatedAtMs),
        listKey: bot.main_session_id + filter, renderFactorySlot, emptyText: '—',
        renderRow: row => h('details', { key: row.id },
          h('summary', { style: { overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' } }, row.botName, ' · ', row.summary),
          ...[row, ...(row.history ?? [])].map(step => h('p', { key: step.id, style: { overflowWrap: 'anywhere' } },
            paFormatClock(step.updatedAtMs), ' ', step.summary))),
      }))
  }

  function PaPanelPartners({ bot, roster, renderFactorySlot }) {
    return h(PanelList, { rows: roster?.bots ?? [], renderFactorySlot, visibleLimit: 5,
      renderRow: partner => h('div', { key: partner.id },
        h('button', { type: 'button', className: 'kode-pa-btn-txt',
          onClick: () => partner.main_session_id ? openPeerSession(partner.main_session_id) : openPaBoard(bot.main_session_id) },
          h(BotAvatar, { bot: partner, size: 18 }), ' ', partner.name),
        ...(partner.sessions ?? []).filter(row => row.id !== partner.main_session_id && ['busy', 'running'].includes(row.status))
          .map(row => h('button', { key: row.id, type: 'button', onClick: () => openPeerSession(row.id) }, row.title || partner.name))) })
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

  function PaPartnerBoard({ summary, roster, commandPartner }) {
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
      const roster = new Map((device.partners ?? []).map(p => [p.bot_id, p]))
      const tasks = [...(device.partner_tasks ?? [])]
      for (const row of remote[device.device_id]) {
        const partner = roster.get(row.bot_id) ?? { bot_id: row.bot_id, name: row.bot_name, model: row.model }
        const main = row.bot_kind === 'main'
        const active = ['busy', 'running', 'needs_user', 'waiting'].includes(row.status) || row.pending_interaction
        roster.set(row.bot_id, { ...partner, avatar: partner.avatar || row.avatar_id,
          main_session_id: main ? String(row.id) : partner.main_session_id, status: active ? 'busy' : partner.status })
        if (active && !tasks.some(t => String(t.session_id) === String(row.id))) {
          tasks.push({ bot_id: row.bot_id, session_id: row.id, label: row.title || row.bot_name,
            status: row.pending_interaction ? 'needs_user' : row.status })
        }
      }
      device.partners = [...roster.values()]
      device.partner_tasks = tasks
    }
    const local = nodes.get(localId)
    const partners = new Map((local.partners ?? []).map(p => [p.bot_id, p]))
    for (const bot of roster?.bots ?? []) partners.set(bot.id, { ...partners.get(bot.id), ...bot, bot_id: bot.id })
    local.partners = [...partners.values()]
    const devices = [...nodes.values()].sort((a, b) => Number(!!b.online) - Number(!!a.online))
    return h('div', { className: 'kode-settings-group' },
      h('div', { className: 'kode-settings-group-head' },
        h('select', { value: scope, 'aria-label': kodeT('跨设备伙伴状态'), onChange: e => setScope(e.target.value) },
          h('option', { value: '' }, kodeT('全部')), ...devices.map(d => h('option', { key: d.device_id, value: d.device_id }, paDeviceDisplayName(d)))),
        h('select', { value: status, 'aria-label': kodeT('伙伴看板'), onChange: e => setStatus(e.target.value) },
          ...[['', kodeT('全部')], ['busy', kodeT('进行中')], ['available', kodeT('待命')], ['offline', kodeT('离线')]]
            .map(([value, label]) => h('option', { key: value, value }, label)))),
      ...devices.filter(d => !scope || scope === d.device_id).map(device => {
        const { partners, tasks } = resolveDevicePartnerRoster(device)
        const visible = partners.filter(p => !status || status === (device.online ? p.status : 'offline'))
        if (!visible.length && status) return null
        return h('details', { className: 'kode-settings-card', key: device.device_id, open: !!device.online },
          h('summary', null, paDeviceDisplayName(device), ' · ', device.online ? kodeT('在线') : kodeT('离线'), ' · ', visible.length),
          ...visible.map(partner => {
            const raw = device.partners.find(p => p.bot_id === partner.bot_id)
            const host = device.device_id === localId ? 'local' : device.device_id
            const open = id => {
              if (host === 'local') return openPeerSession(id)
              selectAccountDevice(host)
              const session = remote[host]?.find(row => String(row.id) === String(id) || row.messaging_session_id === id)
              openRemoteDeviceSession(host, session?.id ?? id, session)
            }
            return h('div', { key: partner.bot_id, className: 'kode-integration-row' },
              h(BotAvatar, { bot: { ...raw, id: partner.bot_id }, size: 28, showStatus: false }),
              h('div', { className: 'kode-bot-row-copy' },
                h('strong', null, partner.name),
                h('small', null, partner.model, raw.effective_tokens_24h != null ? ' · 24h ' + raw.effective_tokens_24h.toLocaleString() + ' tokens' : ''),
                ...tasks.filter(t => t.bot_id === partner.bot_id).map((t, i) => h('button', {
                  key: t.task_id || i, type: 'button', disabled: !device.online || !(host === 'local' ? t.messaging_session_id : t.session_id),
                  onClick: () => open(host === 'local' ? t.messaging_session_id : t.session_id),
                }, '↳ ', t.status === 'needs_user' ? kodeT('待处理') + ' · ' : '', t.label))),
              h('button', { type: 'button', disabled: !device.online, onClick: () => {
                if (commandPartner) return commandPartner(partner.name, device.targetId ?? device.device_id)
                pendingPaCommand = { name: partner.name, deviceId: device.targetId ?? device.device_id }
                openPaPage?.()
                window.dispatchEvent?.(new CustomEvent('kode-pa-command'))
              } }, kodeT('指挥 →')),
              partner.main_session_id && h('button', { type: 'button', disabled: !device.online,
                onClick: () => open(partner.main_session_id) }, kodeT('对话')))
          }))
      }))
  }

  function PaSettingsPane({ tab, bot, data }) {
    const state = bot.summary.state?.pa_state
    const [backend, setBackend] = useState(state?.backend_key || '')
    const [model, setModel] = useState(state?.model || '')
    const [error, setError] = useState('')
    const [busy, setBusy] = useState(false)
    if (tab === 'board') return h(PaPartnerBoard, { summary: bot.summary, roster: data, commandPartner: bot.commandPartner })
    if (tab === 'memory') return h(Button, { onClick: () => openMemoryPage?.({ tab: 'facts' }) }, kodeT('查看共享记忆库'))
    if (tab === 'runtime') return h('div', { className: 'kode-settings-card' },
      h(SelectField, { label: 'Agent', value: backend, options: data.agents.map(a => ({ value: a.backend_key, label: a.name })),
        onChange: key => { setBackend(key); setModel('') } }),
      h(BotModelPicker, { profileId: data.agents.find(a => a.backend_key === backend)?.profile_id, model, disabled: busy, onChange: setModel }),
      h(Button, { disabled: busy || !backend, onClick: async () => {
        setBusy(true)
        try {
          await paRequest('/runtime', { method: 'PUT', body: buildPaRuntimeUpdateRequest({ backendKey: backend, model }) })
          await refreshPaSummary()
          setError('')
        } catch (e) { setError(paErrorMessage(e, kodeT)) } finally { setBusy(false) }
      } }, kodeT('保存更改')), h(Failure, { text: error }))
    if (tab === 'skills') return h(BotSkillsPanel, { bot })
    return h(PaAlterPanel, { key: tab, section: tab, refresh: refreshPaSummary })
  }

  // A PTY or a remote PA has no local DSH catalog entry. Supply the same
  // conversation view and header slots without registering a durable agent.
  function PaSessionTransportAdapter({ bot, activeTab, select, busy, toggle, panel, togglePanel }) {
    const tabs = [{ id: 'chat', label: kodeT('对话') }]
    if (!bot.privateChat) tabs.push({ id: 'trajectory', label: kodeT('近期活动轨迹') }, { id: 'kode-bot-settings', label: kodeT('伙伴设置') })
    const title = bot.privateChat ? kodeT('退出无痕会话并返回主线（临时记录将被清除）') : kodeT('无痕会话')
    return h(PartnerLiquidGlassHeader, {
      bot, sessionId: bot.main_session_id, selectView: select,
      useConversationViews: read => read(tabs), useStore: read => read({ view: activeTab }),
      renderSlot: name => {
        if (name === 'conversation.session.header.actions') return h('button', {
          type: 'button', className: 'kode-pg-glass-btn', 'data-pa-action': 'incognito-toggle',
          'aria-label': title, title, 'aria-pressed': bot.privateChat, disabled: busy, onClick: toggle,
          style: { width: 30, height: 30, background: bot.privateChat ? 'rgba(155,112,244,.2)' : undefined },
        }, h(IconEyeOffOutlineRegular, { size: 16 }))
        if (!bot.privateChat && name === 'conversation.session.header.utilities') return h('button', {
          type: 'button', className: 'kode-pg-glass-btn', 'aria-label': kodeT('伙伴看板'), 'aria-pressed': panel, onClick: togglePanel,
        }, '☰')
        return null
      },
    })
  }
