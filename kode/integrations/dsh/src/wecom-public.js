/** Narrow public bridge used by external DSH plugins. Keeps bot credentials private. */

export function normalizeKodeWeComTime(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value < 1e12 ? value * 1000 : value).toISOString()
  }
  if (typeof value === 'string' && value.trim()) {
    const text = value.trim()
    if (/^\d{10}$/.test(text)) return new Date(Number(text) * 1000).toISOString()
    if (/^\d{13}$/.test(text)) return new Date(Number(text)).toISOString()
    const local = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})$/.exec(text)
    if (local) return new Date(`${local[1]}T${local[2]}+08:00`).toISOString()
    const parsed = Date.parse(text)
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
  }
  return new Date().toISOString()
}

export function normalizeKodeWeComMessage(event, frame) {
  const body = frame?.body
  const quote = body?.quote
  const replyTo = typeof quote?.text?.content === 'string'
    ? quote.text.content.slice(0, 2000)
    : typeof quote?.voice?.content === 'string'
      ? quote.voice.content.slice(0, 2000)
      : undefined
  return {
    chat_id: String(event?.chat_id ?? ''),
    chat_type: event?.chat_type === 'group' ? 'group' : 'single',
    msg_id: String(event?.msg_id ?? ''),
    sender: String(event?.sender ?? ''),
    sender_name: String(event?.sender_name ?? event?.sender ?? ''),
    msg_type: String(event?.msg_type ?? 'text'),
    content: String(event?.content ?? ''),
    sent_at: normalizeKodeWeComTime(event?.sent_at ?? body?.create_time),
    attachments: Array.isArray(event?.attachments) ? event.attachments.map(item => typeof item === 'string' ? { filename: item } : item) : [],
    ...(event?.bot_id ? { bot_id: String(event.bot_id) } : {}),
    ...(replyTo ? { reply_to: replyTo } : {}),
  }
}

export function createKodeWeComBridge(wecom, { resolveOwnerBotId, resolveBotInfo, now = () => Date.now() } = {}) {
  if (!wecom || typeof wecom !== 'object') throw new TypeError('WeCom bridge is unavailable')
  let historyError = null
  const listeners = new Set()
  const knownChats = new Map()
  const statusCache = { at: 0, value: null }

  const rememberChat = message => {
    const botId = String(message?.bot_id ?? '').trim()
    const chatId = String(message?.chat_id ?? '').trim()
    if (!botId || !chatId) return
    let chats = knownChats.get(botId)
    if (!chats) {
      chats = new Map()
      knownChats.set(botId, chats)
    }
    const previous = chats.get(chatId) ?? {}
    const parsed = Date.parse(message.sent_at)
    chats.set(chatId, {
      chat_id: chatId,
      chat_type: message.chat_type === 'group' ? 'group' : 'single',
      sender: message.sender_name || message.sender || previous.sender || '',
      sent_at: message.sent_at || previous.sent_at || null,
      last_at: Number.isFinite(parsed) ? parsed : (previous.last_at ?? now()),
    })
    if (chats.size > 50) chats.delete(chats.keys().next().value)
  }

  const stop = typeof wecom.onMessage === 'function'
    ? wecom.onMessage((event, frame) => {
        const message = normalizeKodeWeComMessage(event, frame)
        rememberChat(message)
        for (const listener of [...listeners]) {
          try { listener(message) } catch { /* A plugin listener must not break Kode's WeCom bridge. */ }
        }
      })
    : () => {}

  const defaultStatus = async () => {
    if (statusCache.value && now() - statusCache.at < 30_000) return statusCache.value
    let value = { authorized: Boolean(wecom.botId), bot_id: wecom.botId ?? null }
    if (typeof wecom.status === 'function') {
      try { value = await wecom.status() } catch { /* keep the last known default bot state */ }
    }
    statusCache.at = now()
    statusCache.value = value
    return value
  }

  const resolveName = async (botId, kind) => {
    try {
      const info = typeof resolveBotInfo === 'function' ? await resolveBotInfo(botId) : null
      if (info?.name) return String(info.name).slice(0, 80)
    } catch { /* fall back to a stable label */ }
    return kind === 'default' ? '默认企微机器人' : botId
  }

  const botState = botId => {
    if (typeof wecom.botState === 'function') {
      try { return wecom.botState(botId) ?? null } catch { /* fall through */ }
    }
    const states = typeof wecom.botStates === 'function' ? wecom.botStates() : []
    return (Array.isArray(states) ? states : []).find(row => row?.bot_id === botId) ?? null
  }

  const listConnectorChats = botId => {
    const chats = new Map()
    const add = row => {
      const id = String(row?.chat_id ?? row?.chatId ?? '').trim()
      if (!id) return
      const previous = chats.get(id) ?? { chat_id: id, name: id, chat_type: 'unknown', last_msg_time: null }
      const rawType = row?.chat_type ?? row?.chatType
      const chatType = rawType === 'group' || rawType === 'single' ? rawType : previous.chat_type
      chats.set(id, {
        ...previous,
        chat_type: chatType,
        last_msg_time: row?.sent_at ?? row?.last_at ?? row?.lastAt ?? row?.last_msg_time ?? previous.last_msg_time,
      })
    }
    for (const row of knownChats.get(botId)?.values() ?? []) add(row)
    const last = botState(botId)?.last_mention
    if (last) add({ chat_id: last.chat_id, chat_type: last.chat_type, last_at: last.at })
    if (wecom.lastBotByChat instanceof Map) {
      for (const [chatId, owner] of wecom.lastBotByChat) {
        if (owner === botId) add({ chat_id: chatId })
      }
    }
    return [...chats.values()]
  }

  const listBots = async () => {
    const status = await defaultStatus()
    const defaultId = String(status?.bot_id ?? wecom.botId ?? '').trim() || null
    const bots = []
    if (defaultId) {
      bots.push({
        id: defaultId,
        name: await resolveName(defaultId, 'default'),
        kind: 'default',
        state: status?.authorized === false ? 'unauthorized' : 'connected',
        canListSessions: status?.authorized !== false,
        canSend: status?.authorized !== false,
      })
    }
    const states = typeof wecom.botStates === 'function' ? wecom.botStates() : []
    for (const row of Array.isArray(states) ? states : []) {
      const id = String(row?.bot_id ?? '').trim()
      if (!id || bots.some(bot => bot.id === id)) continue
      const cli = typeof wecom.cliEnabled === 'function' ? Boolean(wecom.cliEnabled(id)) : false
      bots.push({
        id,
        name: await resolveName(id, 'connector'),
        kind: 'connector',
        state: String(row?.phase ?? 'disabled'),
        canListSessions: cli,
        canSend: row?.phase === 'connected' || cli,
        knownChats: knownChats.get(id)?.size ?? 0,
      })
    }
    return { bots, defaultBotId: defaultId }
  }

  const resolveSessionBotId = async sessionId => {
    const id = String(sessionId ?? '').trim()
    if (!id || typeof resolveOwnerBotId !== 'function') return ''
    const ownerId = String(await resolveOwnerBotId(id).catch(() => '') ?? '').trim()
    if (!ownerId) return ''
    if (typeof wecom.botIdForOwner === 'function') {
      return String(await Promise.resolve(wecom.botIdForOwner(ownerId)).catch(() => '') ?? '').trim()
    }
    return /^aib[\w-]{1,127}$/.test(ownerId) ? ownerId : ''
  }

  const resolveOutboundOptions = async (options = {}) => {
    const explicitBot = String(options.bot_id ?? options.botId ?? '').trim()
    let ownerBotId = options.owner_bot_id
    if (!explicitBot && !ownerBotId && options.session_id && typeof resolveOwnerBotId === 'function') {
      ownerBotId = await resolveOwnerBotId(String(options.session_id))
    }
    const { bot_id: _botId, botId: _botId2, ...rest } = options
    return {
      ...rest,
      ...(explicitBot ? { bot_id: explicitBot } : {}),
      ...(!explicitBot && ownerBotId ? { owner_bot_id: ownerBotId } : {}),
    }
  }

  return {
    capabilities() {
      return {
        available: true,
        listSessions: true,
        send: true,
        sendMedia: typeof wecom.sendMedia === 'function',
        liveReceive: typeof wecom.onMessage === 'function',
        fetchHistory: historyError === null,
        receiveAllGroupMessages: false,
        ...(historyError ? { history_error: historyError } : {}),
      }
    },
    listBots,
    async listSessions(options = {}, signal) {
      const {
        bot_id: rawBotId,
        botId: rawBotId2,
        session_id: rawSessionId,
        sessionId: rawSessionId2,
        ...rest
      } = options ?? {}
      const requested = String(rawBotId ?? rawBotId2 ?? '').trim()
        || await resolveSessionBotId(rawSessionId ?? rawSessionId2)
      if (!requested) return wecom.listSessions(rest, signal)
      const catalog = await listBots()
      if (requested === catalog.defaultBotId) return wecom.listSessions(rest, signal)
      if (!catalog.bots.some(bot => bot.id === requested)) {
        return { sessions: [], bot_id: requested, help_message: null, error: '未找到该企微机器人' }
      }
      if (typeof wecom.listBotSessions === 'function') {
        try {
          const viaCli = await wecom.listBotSessions(requested, rest, signal)
          if (Array.isArray(viaCli?.sessions) && viaCli.sessions.length) return viaCli
          if (viaCli && (viaCli.errcode || viaCli.error)) {
            const known = listConnectorChats(requested)
            if (!known.length) return viaCli
          }
        } catch {
          // Fall back to chats observed through the connector's long connection.
        }
      }
      return {
        sessions: listConnectorChats(requested),
        bot_id: requested,
        help_message: null,
        note: '该机器人没有会话列表接口，仅显示收到过消息的会话；可在群里 @ 它一次，或手填 chat_id。',
      }
    },
    async listMessages(options = {}, signal) {
      const result = await wecom.listMessages(options, signal)
      const errcode = Number(result?.errcode)
      const rawMessage = result?.error ?? result?.errmsg
      const errmsg = typeof rawMessage === 'string' ? rawMessage : rawMessage ? String(rawMessage) : ''
      if (result && ((Number.isFinite(errcode) && errcode !== 0) || errmsg)) {
        historyError = {
          ...(Number.isFinite(errcode) ? { errcode } : {}),
          errmsg: errmsg || 'history unavailable',
        }
      } else if (result && Array.isArray(result.messages)) {
        historyError = null
      }
      return result
    },
    async sendMessage(options = {}, signal) {
      return wecom.sendMessage(await resolveOutboundOptions(options), signal)
    },
    async sendMedia(options = {}, signal) {
      if (typeof wecom.sendMedia !== 'function') throw new Error('当前 Kode 的企微桥接不支持发送文件')
      return wecom.sendMedia(await resolveOutboundOptions(options), signal)
    },
    onMessage(listener) {
      if (typeof listener !== 'function') throw new TypeError('WeCom listener must be a function')
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    dispose() {
      listeners.clear()
      knownChats.clear()
      stop?.()
    },
  }
}
