  async function wecomCall(body = null) {
    const response = await fetchHost(
      '/api/kode/wecom',
      body ? { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : { credentials: 'same-origin', cache: 'no-store' },
      'local',
    )
    const value = await parseHostJson(response)
    if (!response.ok) throw new Error(value.error ?? '企业微信机器人桥接暂不可用')
    return value
  }
  function WeComBridgeCard() {
    const [state, setState] = useState(null)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')
    const [notice, setNotice] = useState('')
    const [longBotId, setLongBotId] = useState(null)
    const [longSecret, setLongSecret] = useState('')
    const [sessions, setSessions] = useState([])
    const [newChatId, setNewChatId] = useState('')
    const [newChatName, setNewChatName] = useState('')
    const [testing, setTesting] = useState(false)
    const [testChatId, setTestChatId] = useState('')
    const [testFormat, setTestFormat] = useState('markdown')
    const [testContent, setTestContent] = useState('')
    // Non-mainstream WeCom bots (掌端宝 / gavin本地宝 etc.) frequently have
    // expired message permissions; do not surface their 850003 help as a
    // global reminder. Explicit send failures still show a concise error.
    const isIgnorableBotPermissionNotice = value =>
      /authorization expired|消息.{0,12}权限.{0,8}(过期|失效)|permission expired/i.test(String(value ?? ''))

    const load = async () => {
      setError('')
      try { setState(await wecomCall()) } catch (err) { setError(err.message) }
    }
    useEffect(() => { void load() }, [])

    const save = async (patch, credentials) => {
      setBusy(true); setError(''); setNotice('')
      try {
        const res = await wecomCall({ action: 'configure', config: patch, credentials })
        setState(prev => ({ ...prev, ...res }))
        if (credentials) setLongSecret('')
        setNotice('已保存企业微信机器人配置')
      } catch (err) { setError(err.message) } finally { setBusy(false) }
    }
    const fetchSessions = async () => {
      setBusy(true); setError(''); setNotice('')
      try {
        const res = await wecomCall({ action: 'sessions', include_groups: true })
        setSessions(res.sessions ?? [])
        const ignored = isIgnorableBotPermissionNotice(res.help_message) || isIgnorableBotPermissionNotice(res.error)
        if (res.help_message && !ignored) setState(prev => ({ ...prev, auth_notice: res.help_message }))
        else if (res.error && !ignored) setError(res.error)
        else if (!ignored) setNotice(kodeT('已获取 {n} 个企微会话', { n: (res.sessions ?? []).length }))
      } catch (err) { setError(err.message) } finally { setBusy(false) }
    }
    const pollNow = async () => {
      setBusy(true); setError(''); setNotice('')
      try {
        const res = await wecomCall({ action: 'poll_now' })
        const ignored = isIgnorableBotPermissionNotice(res.help_message)
          || isIgnorableBotPermissionNotice(res.error)
          || isIgnorableBotPermissionNotice(res.last_poll?.help_message)
        setState(prev => ({ ...prev, last_poll: res.last_poll, auth_notice: ignored ? '' : res.auth_notice, recent_events: res.recent_events }))
        if (res.help_message && !ignored) setNotice('企微授权已过期，请按下方提示完成授权')
        else if (res.error && !ignored) setError(res.error)
        else if (!ignored) setNotice(kodeT('检查完成：扫描 {chats} 个会话，发现 {messages} 条新消息', { chats: res.checked_chats ?? 0, messages: res.published ?? 0 }))
      } catch (err) { setError(err.message) } finally { setBusy(false) }
    }
    const sendTest = async event => {
      event.preventDefault()
      setBusy(true); setError(''); setNotice('')
      try {
        const res = await wecomCall({ action: 'send', chat_id: testChatId.trim(), content: testContent.trim(), format: testFormat })
        const ignored = isIgnorableBotPermissionNotice(res.help_message) || isIgnorableBotPermissionNotice(res.error)
        if (res.help_message && !ignored) setState(prev => ({ ...prev, auth_notice: res.help_message }))
        else if (!res.ok) setError(res.error ?? '发送失败')
        else { setTestContent(''); setNotice('消息已通过 wecom-cli 发送') }
      } catch (err) { setError(err.message) } finally { setBusy(false) }
    }

    const status = state?.status
    const config = state?.config ?? { enabled: false, poll_interval_secs: 30, auto_discover_sessions: true, watched_chats: [] }
    const longMode = config.receive_mode === 'long_connection'
    const connection = state?.long_connection
    const connectionLabel = { disabled: '已关闭', unconfigured: '待配置', connecting: '订阅中', connected: '已订阅', disconnected: '已断开', error: '连接或订阅失败', delivery_error: '投递失败' }[connection?.phase] ?? '待配置'
    const rawAuthNotice = state?.auth_notice
    const authNotice = isIgnorableBotPermissionNotice(rawAuthNotice) ? '' : rawAuthNotice
    const watched = config.watched_chats ?? []
    const addWatched = (chatId, name) => {
      const id = String(chatId ?? '').trim()
      if (!id || watched.some(c => c.chat_id === id)) return
      void save({ watched_chats: [...watched, { chat_id: id, name: (name || id).trim() }] })
      setNewChatId(''); setNewChatName('')
    }
    const removeWatched = chatId => void save({ watched_chats: watched.filter(c => c.chat_id !== chatId) })

    return h('div', { className: 'kode-agent-row kode-wecom-card' },
      h('div', { className: 'kode-agent-row-head' },
        h('span', { className: 'kode-agent-name' }, '企业微信机器人'),
        status && h('span', { className: 'kode-agent-tag' }, !status.installed ? '未安装' : status.authorized ? 'CLI 群发已授权' : 'CLI 群发未授权'),
        h('div', { className: 'kode-agent-row-actions' },
          h(Button, { type: 'button', variant: 'outline', disabled: busy, onClick: () => void load() }, '刷新状态'),
          !longMode && status?.authorized && h(Button, { type: 'button', variant: 'outline', disabled: busy, onClick: () => void pollNow() }, '检查旧版轮询'))),
      h(SelectField, {
        label: '消息接收方式', value: longMode ? 'long_connection' : 'poll', disabled: busy || !state,
        options: [{ value: 'long_connection', label: '智能机器人长连接（单聊 / 群内 @）' }, { value: 'poll', label: '旧版群消息轮询' }],
        onChange: receive_mode => void save({ receive_mode }),
      }),
      longMode && h('form', {
        className: 'kode-agent-editor',
        onSubmit: event => {
          event.preventDefault()
          void save({ receive_mode: 'long_connection', enabled: true }, { bot_id: (longBotId ?? connection?.bot_id ?? '').trim(), secret: longSecret })
        },
      },
        h('div', { className: 'kode-agent-row-head' }, h('strong', null, '默认机器人长连接（可选）'), h('span', { role: 'status', className: 'kode-agent-tag' }, connectionLabel)),
        h('p', { className: 'kode-config-note' }, '每个伙伴可以在「伙伴 → 连接器 → 企业微信」里绑定自己的机器人，填 Bot ID 和 Secret 即可，不需要在这里配置。这里只给旧版按会话绑定的连接器使用。'),
        h('label', { className: 'kode-field' }, h('span', null, 'Bot ID'),
          h('input', { value: longBotId ?? connection?.bot_id ?? '', onChange: event => setLongBotId(event.target.value), disabled: busy, autoComplete: 'off' })),
        h('label', { className: 'kode-field' }, h('span', null, '长连接 Secret（仅保存在本机）'),
          h('input', { type: 'password', value: longSecret, onChange: event => setLongSecret(event.target.value), disabled: busy, autoComplete: 'new-password' })),
        h('div', { className: 'kode-agent-row-actions' },
          h(Button, { type: 'submit', variant: 'primary', disabled: busy || !(longBotId ?? connection?.bot_id) }, '保存并连接'),
          config.enabled && h(Button, { type: 'button', variant: 'outline', disabled: busy, onClick: () => void save({ enabled: false }) }, '断开')),
        connection?.last_mention
          ? h('p', { className: 'kode-config-note' }, kodeT('最近一次收到（{chatType}）：{time} · 会话 ID {chatId} · 发送人 ID {sender}（成员 ID 以这里为准，不是企微后台的 ww… ID）', {
            chatType: kodeT(connection.last_mention.chat_type === 'single' ? '单聊' : '群内 @'),
            time: new Date(connection.last_mention.at).toLocaleString(),
            chatId: connection.last_mention.chat_id,
            sender: connection.last_mention.sender,
          }))
          : h('p', { className: 'kode-config-note' }, '连接后单聊给机器人发一条文本或在目标群 @ 机器人，再点「刷新状态」查看会话 ID 和发送人 ID。')),
      state?.bots?.length > 0 && h('div', { className: 'kode-wecom-chats' },
        h('strong', null, kodeT('伙伴绑定的机器人（{n}）', { n: state.bots.length })),
        ...state.bots.map(row => h('p', { key: row.bot_id, className: 'kode-config-note' },
          `${row.bot_id} · ${kodeT({ connected: '已连接', connecting: '连接中', disconnected: '已断开', error: '连接失败', delivery_error: '投递失败' }[row.phase] ?? '未连接')}${row.last_mention ? kodeT(' · 最近收到 {time}', { time: new Date(row.last_mention.at).toLocaleString() }) : ''}`))),
      status && !status.authorized && status.error && h(Failure, { text: status.error }),
      authNotice && h('div', { className: 'kode-wecom-auth-notice', role: 'alert' },
        h('strong', null, '企业微信消息权限提示：'),
        h('pre', { className: 'kode-wecom-notice-text' }, authNotice)),
      status?.installed && h('div', { className: 'kode-wecom-controls' },
        !longMode && h('details', { open: true }, h('summary', null, '旧版轮询设置'),
        h('div', { className: 'kode-integration-row' },
          h('span', null, h('strong', null, '启用旧版轮询', h(SettingsTag, null, kodeT('每 {n} 秒', { n: config.poll_interval_secs ?? 30 }))), h('span', { className: 'kode-config-note' }, '按间隔轮询已关注会话的新消息并发布 wecom/message 事件唤醒伙伴。')),
          h(Switch, {
            label: kodeT('启用旧版轮询'),
            checked: Boolean(config.enabled),
            disabled: Boolean(busy),
            onChange: enabled => void save({ enabled }),
          })),
        h('div', { className: 'kode-watch-grid' },
          h('label', { className: 'kode-field' },
            h('span', null, '轮询间隔（10–300 秒）'),
            h('input', { type: 'number', min: 10, max: 300, value: config.poll_interval_secs ?? 30, disabled: busy, onChange: event => { const v = Number(event.target.value); if (v >= 10 && v <= 300) void save({ poll_interval_secs: v }) } })),
          h('label', { className: 'kode-avatar-background-toggle' },
            h('input', { type: 'checkbox', checked: config.auto_discover_sessions !== false, disabled: busy, onChange: event => void save({ auto_discover_sessions: event.target.checked }) }),
            '自动发现机器人最近会话')),
        h('div', { className: 'kode-wecom-chats' },
          h('div', { className: 'kode-wecom-chats-head' },
            h('strong', null, kodeT('监听会话列表（{n}）', { n: watched.length })),
            h(Button, { type: 'button', variant: 'outline', disabled: busy, onClick: () => void fetchSessions() }, '拉取企微会话')),
          watched.length > 0 && h('div', { className: 'kode-memory-tags' },
            ...watched.map(chat => h('span', { key: chat.chat_id, className: 'kode-agent-tag kode-wecom-chat-chip' },
              `${chat.name} (${chat.chat_id})`,
              h('button', { type: 'button', className: 'kode-bot-release', title: '移除监听', onClick: () => removeWatched(chat.chat_id) }, '×')))),
          sessions.length > 0 && h('div', { className: 'kode-wecom-discovered' },
            ...sessions.map(s => h('button', {
              key: s.chat_id,
              type: 'button',
              className: 'kode-banner-chip',
              disabled: busy || watched.some(c => c.chat_id === s.chat_id),
              onClick: () => addWatched(s.chat_id, s.name),
            }, `+ ${s.name}`))),
          h('form', { className: 'kode-wecom-add-form', onSubmit: event => { event.preventDefault(); addWatched(newChatId, newChatName) } },
            h('input', { type: 'text', value: newChatId, placeholder: '输入 chat_id（单聊 userid 或群 chat_id）', disabled: busy, onChange: e => setNewChatId(e.target.value) }),
            h('input', { type: 'text', value: newChatName, placeholder: '备注名（可选）', disabled: busy, onChange: e => setNewChatName(e.target.value) }),
            h(Button, { type: 'submit', variant: 'outline', disabled: busy || !newChatId.trim() }, '添加')))),
        h(Button, { type: 'button', variant: 'outline', disabled: busy || !status.authorized, onClick: () => setTesting(!testing) }, testing ? '收起发消息' : '测试 CLI 群发'),
        testing && h('form', { className: 'kode-agent-editor', onSubmit: event => void sendTest(event) },
          h('div', { className: 'kode-watch-grid' },
            h('label', { className: 'kode-field' },
              h('span', null, '目标 chat_id'),
              h('input', { type: 'text', required: true, value: testChatId, placeholder: 'userid 或群 chat_id', disabled: busy, onChange: e => setTestChatId(e.target.value) })),
            h(SelectField, { label: '消息类型', value: testFormat, options: [{ value: 'markdown', label: '智能机器人 Markdown' }, { value: 'text', label: '普通文本' }], disabled: busy, onChange: setTestFormat })),
          h('label', { className: 'kode-field' },
            h('span', null, '消息内容'),
            h('textarea', { rows: 3, required: true, value: testContent, placeholder: '输入要发送到企业微信的消息…', disabled: busy, onChange: e => setTestContent(e.target.value) })),
          h('div', { className: 'kode-settings-footer' },
            h(Button, { type: 'submit', variant: 'primary', disabled: busy || !testChatId.trim() || !testContent.trim() }, '发送到企业微信')))),
      notice && h('p', { role: 'status', className: 'kode-saved kode-memory-notice' }, notice),
      h(Failure, { text: error }))
  }
