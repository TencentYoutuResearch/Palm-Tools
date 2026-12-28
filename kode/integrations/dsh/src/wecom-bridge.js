/**
 * WeCom (`wecom-cli`) bridge for dsh & Kode bots.
 *
 * - Polls configured/recent WeCom bot chats and publishes `wecom/message`
 *   events into Kode's watch dispatcher so any bot can watch and respond.
 * - Exposes owner-only `/api/kode/wecom` for configuration, session discovery,
 *   and testing.
 * - Exposes `wecom_*` Agent tools so bots and dsh sessions can list chats,
 *   read messages, and reply via `wecom-cli`.
 * - Keeps one long connection per WeCom AI bot: the default bot from the
 *   settings page plus every bot a 伙伴 binds in its WeCom connector, so
 *   several bots coexist and each replies as itself.
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash, randomUUID } from 'node:crypto'
import { accessSync, constants as fsConstants } from 'node:fs'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, join, resolve as resolvePath } from 'node:path'
import { admitHostRequest } from './host-admission.js'
import { BackendDocument, isDocumentConflictError } from './backend-state.js'
import { WeComLongConnection } from './wecom-long-connection.js'
import { WeComReplyStreams } from './wecom-reply-stream.js'

const execFileAsync = promisify(execFile)
const MAX_BODY_BYTES = 32 * 1024
const MAX_SEEN = 2000
const DEFAULT_POLL_SECS = 30
const VALID_CHAT_ID = /^[^\x00-\x1f\s]{1,160}$/
const VALID_BOT_ID = /^aib[\w-]+$/
const MEDIA_KINDS = new Set(['image', 'file', 'video'])
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp)$/i
const MAX_ATTACHMENTS = 10
const MAX_MEDIA_BYTES = 50 * 1024 * 1024
const BOT_MESSAGE_PERMISSION_RE = /authorization expired|消息.{0,12}权限.{0,8}(过期|失效)|permission expired/i

export function isBotMessagePermissionError(error) {
  if (!error) return false
  if (Number(error?.errcode) === 850003) return true
  const text = [error?.errmsg, error?.error, error?.help_message, error?.message].filter(Boolean).join(' ')
  return BOT_MESSAGE_PERMISSION_RE.test(text)
}

export const DEFAULT_WECOM_CONFIG = {
  enabled: false,
  receive_mode: 'poll',
  poll_interval_secs: DEFAULT_POLL_SECS,
  auto_discover_sessions: true,
  watched_chats: [],
}

export function formatWeComTime(date = new Date()) {
  const pad = n => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function resolveWeComBinary(configured) {
  if (configured && typeof configured === 'string') return configured
  if (process.env.WECOM_CLI_BIN) return process.env.WECOM_CLI_BIN
  for (const candidate of ['/opt/homebrew/bin/wecom-cli', '/usr/local/bin/wecom-cli']) {
    try { accessSync(candidate, fsConstants.X_OK); return candidate } catch { /* continue */ }
  }
  return 'wecom-cli'
}

function resolveTerminalBinary(binary) {
  if (!binary || binary.includes('/') || binary.includes('\\')) return binary
  const suffixes = process.platform === 'win32' ? ['.exe', '.com', ''] : ['']
  for (const dir of String(process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    for (const suffix of suffixes) {
      const candidate = join(dir, binary + suffix)
      try { accessSync(candidate, fsConstants.X_OK); return candidate } catch { /* try next */ }
    }
  }
  return binary
}

export function parseWeComOutput(stdout = '') {
  const trimmed = String(stdout).trim()
  if (!trimmed) return {}
  try { return JSON.parse(trimmed) } catch { /* try NDJSON */ }
  const lines = trimmed.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const parsed = []
  for (const line of lines) {
    try { parsed.push(JSON.parse(line)) } catch { /* ignore non-json line */ }
  }
  if (parsed.length === 1) return parsed[0]
  if (parsed.length > 1) return { pages: parsed }
  return { raw: trimmed }
}

function extractApiError(parsed) {
  if (!parsed || typeof parsed !== 'object') return null
  const errcode = Number(parsed.errcode)
  if (!Number.isFinite(errcode) || errcode === 0) return null
  return {
    errcode,
    errmsg: String(parsed.errmsg ?? 'wecom-cli error'),
    help_message: typeof parsed.help_message === 'string' ? parsed.help_message.replace(/\\n/g, '\n') : null,
  }
}

export function extractMediaId(parsed) {
  if (!parsed) return ''
  if (typeof parsed === 'string') {
    try { return extractMediaId(JSON.parse(parsed)) } catch { return '' }
  }
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      const id = extractMediaId(item)
      if (id) return id
    }
    return ''
  }
  if (typeof parsed !== 'object') return ''
  for (const key of ['media_id', 'mediaId']) {
    if (typeof parsed[key] === 'string' && parsed[key].trim()) return parsed[key].trim()
  }
  for (const key of ['results_json', 'result', 'data']) {
    const id = extractMediaId(parsed[key])
    if (id) return id
  }
  return ''
}

function resolveWeComFilePath(value) {
  let raw = String(value ?? '').trim()
  if (!raw) return ''
  if (raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')) raw = join(homedir(), raw.slice(1))
  return resolvePath(raw)
}

function inferWeComMediaKind(filePath, requested) {
  const kind = String(requested ?? '').trim().toLowerCase()
  if (kind && kind !== 'auto') {
    if (!MEDIA_KINDS.has(kind)) throw new Error('附件类型只支持 image、file 或 video')
    return kind
  }
  return IMAGE_EXT_RE.test(filePath) ? 'image' : 'file'
}

function normalizeAttachmentInput(item) {
  if (typeof item === 'string') return { path: item }
  if (item && typeof item === 'object') return {
    path: item.path ?? item.file_path ?? item.filePath,
    kind: item.kind ?? item.type,
    filename: item.filename,
    title: item.title,
    description: item.description,
  }
  return { path: item }
}

function unwrapItems(parsed, keys) {
  if (!parsed || typeof parsed !== 'object') return []
  if (Array.isArray(parsed)) return parsed
  if (Array.isArray(parsed.pages)) return parsed.pages.flatMap(page => unwrapItems(page, keys))
  if (typeof parsed.results_json === 'string') {
    try { return unwrapItems(JSON.parse(parsed.results_json), keys) } catch { /* ignore */ }
  }
  if (parsed.results_json && typeof parsed.results_json === 'object') {
    const nested = unwrapItems(parsed.results_json, keys)
    if (nested.length) return nested
  }
  for (const key of keys) {
    if (Array.isArray(parsed[key])) return parsed[key]
    if (parsed.data && Array.isArray(parsed.data[key])) return parsed.data[key]
    if (parsed.result && Array.isArray(parsed.result[key])) return parsed.result[key]
  }
  if (Array.isArray(parsed.data)) return parsed.data
  if (Array.isArray(parsed.items)) return parsed.items
  return []
}

export function normalizeWeComSessions(parsed) {
  const rows = unwrapItems(parsed, ['sessions', 'session_list', 'groups', 'group_list', 'chat_list', 'list'])
  return rows.map(row => {
    const chatId = String(row.chat_id ?? row.chatid ?? row.id ?? row.userid ?? '').trim()
    if (!chatId) return null
    return {
      chat_id: chatId,
      name: String(row.name ?? row.chat_name ?? row.title ?? row.remark ?? chatId).trim() || chatId,
      chat_type: String(row.chat_type ?? row.type ?? 'unknown'),
      last_msg_time: row.last_msg_time ?? row.update_time ?? row.updated_at ?? null,
    }
  }).filter(Boolean)
}

export function normalizeWeComMessages(parsed, chatId = '') {
  const rows = unwrapItems(parsed, ['messages', 'msg_list', 'msglist', 'list'])
  return rows.map(row => {
    const sender = String(row.sender ?? row.from ?? row.from_userid ?? row.userid ?? row.sender_id ?? '').trim()
    const senderName = String(row.sender_name ?? row.from_name ?? row.username ?? sender ?? '成员').trim()
    const msgType = String(row.msg_type ?? row.msgtype ?? row.type ?? 'text')
    let content = ''
    if (typeof row.content === 'string') content = row.content
    else if (typeof row.text?.content === 'string') content = row.text.content
    else if (typeof row.markdown?.content === 'string') content = row.markdown.content
    else if (typeof row.msg_content === 'string') content = row.msg_content
    else if (typeof row.body === 'string') content = row.body
    else if (row.text && typeof row.text === 'string') content = row.text
    const sentAt = row.send_time ?? row.msg_time ?? row.msgtime ?? row.create_time ?? row.timestamp ?? ''
    const rawId = row.msg_id ?? row.msgid ?? row.id
    const msgId = rawId ? String(rawId) : createHash('sha256').update(`${chatId}|${sender}|${sentAt}|${content}`).digest('hex').slice(0, 24)
    return {
      msg_id: msgId,
      chat_id: String(row.chat_id ?? row.chatid ?? chatId),
      sender,
      sender_name: senderName,
      msg_type: msgType,
      content: content.trim(),
      sent_at: sentAt,
    }
  }).filter(row => row.content || row.msg_type !== 'text')
}

export function sanitizeWeComConfig(input, current = DEFAULT_WECOM_CONFIG) {
  const next = { ...DEFAULT_WECOM_CONFIG, ...current }
  if (['poll', 'long_connection'].includes(input?.receive_mode)) next.receive_mode = input.receive_mode
  if (typeof input?.enabled === 'boolean') next.enabled = input.enabled
  if (typeof input?.auto_discover_sessions === 'boolean') next.auto_discover_sessions = input.auto_discover_sessions
  if (input?.poll_interval_secs !== undefined) {
    const secs = Math.round(Number(input.poll_interval_secs))
    if (!Number.isFinite(secs) || secs < 10 || secs > 300) throw new Error('轮询间隔需在 10 到 300 秒之间')
    next.poll_interval_secs = secs
  }
  if (Array.isArray(input?.watched_chats)) {
    const seen = new Set(), chats = []
    for (const row of input.watched_chats.slice(0, 50)) {
      const chatId = String(row?.chat_id ?? '').trim()
      if (!chatId || !VALID_CHAT_ID.test(chatId) || seen.has(chatId)) continue
      seen.add(chatId)
      chats.push({ chat_id: chatId, name: String(row?.name ?? chatId).trim().slice(0, 80) || chatId })
    }
    next.watched_chats = chats
  }
  return next
}

export class WeComBridge {
  constructor(backend, { runner, binary, logger, storageFile, createLongClient, spawnTerminal } = {}) {
    this.backend = backend
    this.binary = resolveWeComBinary(binary)
    this.runner = runner ?? ((args, signal, options = {}) => execFileAsync(this.binary, args, {
      timeout: options?.timeout ?? 15000, maxBuffer: 4 * 1024 * 1024, signal,
      ...(options?.env ? { env: options.env } : {}),
    }))
    this.logger = logger ?? console
    this.spawnTerminal = spawnTerminal
    const fallbackFile = storageFile === undefined ? join(homedir(), '.config', 'kode', 'dsh-wecom-bridge.json') : storageFile
    this.document = backend ? new BackendDocument(backend, 'wecom-bridge', { fallbackFile, migrateFallback: storageFile !== undefined }) : null
    const baseFile = fallbackFile || join(homedir(), '.config', 'kode', 'dsh-wecom-bridge.json')
    this.createLongClient = createLongClient
    this.longConnection = new WeComLongConnection(baseFile + '.credentials', (event, frame) => this.publishMention(event, frame), createLongClient)
    this.replyStreams = new WeComReplyStreams({ logger: this.logger })
    // Connector-owned bots: secrets stay in this owner-only file, never in the connector document.
    this.botSecretsFile = baseFile + '.bots'
    this.botCliRoot = join(dirname(this.botSecretsFile), 'wecom-cli')
    this.botCliPromises = new Map()
    this.botSecretIds = new Set()
    this.bots = new Map()
    this.connectorBotIds = []
    this.lastBotByChat = new Map()
    this.reconciling = Promise.resolve()
    this.config = { ...DEFAULT_WECOM_CONFIG }
    this.seen = new Set()
    this.seeded = false
    this.botId = null
    this.authNotice = null
    this.lastPoll = null
    this.recentEvents = []
    this.timer = null
    this.polling = false
    this.stopped = false
    this.messageListeners = new Set()
    this.liveSeen = new Set()
  }

  async run(args, signal, options = {}) {
    try {
      const { stdout, stderr } = await this.runner(args, signal, options)
      return { ok: true, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }
    } catch (error) {
      if (error.code === 'ENOENT') {
        return { ok: false, notInstalled: true, error: '未检测到 wecom-cli，请先安装并执行 wecom-cli auth init。' }
      }
      const stdout = String(error.stdout ?? '')
      if (stdout.trim().startsWith('{')) return { ok: true, stdout, stderr: String(error.stderr ?? '') }
      return { ok: false, error: (error.stderr || error.message || 'wecom-cli 执行失败').trim() }
    }
  }

  async loadConfig() {
    if (!this.document) return this.config
    try {
      const stored = await this.document.read()
      if (stored && typeof stored === 'object') this.config = sanitizeWeComConfig(stored, DEFAULT_WECOM_CONFIG)
    } catch { /* keep default */ }
    return this.config
  }

  async saveConfig(patch) {
    const next = sanitizeWeComConfig(patch, this.config)
    if (this.document) {
      for (let attempt = 0; attempt < 4; attempt++) {
        const current = await this.document.read() ?? {}
        const merged = { ...current, ...next, version: 1 }
        try { await this.document.write(merged); break } catch (error) {
          if (attempt === 3 || !isDocumentConflictError(error)) throw error
        }
      }
    }
    const wasEnabled = this.config.enabled
    this.config = next
    if (!wasEnabled && next.enabled) this.seeded = false
    this.reschedule()
    return this.config
  }

  async status(signal) {
    const res = await this.run(['auth', 'show'], signal)
    if (res.notInstalled) return { installed: false, authorized: false, bot_id: null, binary: this.binary, error: res.error }
    if (!res.ok) return { installed: true, authorized: false, bot_id: null, binary: this.binary, error: res.error }
    const text = res.stdout
    const authorized = /status\s*:\s*authorized/i.test(text)
    const botMatch = /bot\s*id\s*:\s*([^\s]+)/i.exec(text)
    this.botId = botMatch?.[1] ?? this.botId
    return { installed: true, authorized, bot_id: this.botId, binary: this.binary, error: authorized ? '' : text.trim() }
  }

  async listSessions({ includeGroups = false, hours = 24 } = {}, signal) {
    const res = await this.run(['message', 'aibot', 'sessions', 'list'], signal)
    if (!res.ok) throw new Error(res.error)
    const parsed = parseWeComOutput(res.stdout)
    const apiError = extractApiError(parsed)
    if (apiError) {
      if (apiError.help_message && !isBotMessagePermissionError(apiError)) this.authNotice = apiError.help_message
      return { sessions: [], error: apiError.errmsg, errcode: apiError.errcode, help_message: apiError.help_message }
    }
    this.authNotice = null
    const sessions = normalizeWeComSessions(parsed)
    if (includeGroups) {
      const end = new Date()
      const begin = new Date(end.getTime() - Math.max(1, Math.min(168, Number(hours) || 24)) * 3600_000)
      const gRes = await this.run(['chat', 'groups', 'list', '--begin-time', formatWeComTime(begin), '--end-time', formatWeComTime(end)], signal)
      if (gRes.ok) {
        const gParsed = parseWeComOutput(gRes.stdout)
        if (!extractApiError(gParsed)) {
          const seenIds = new Set(sessions.map(s => s.chat_id))
          for (const g of normalizeWeComSessions(gParsed)) {
            if (!seenIds.has(g.chat_id)) { seenIds.add(g.chat_id); sessions.push({ ...g, chat_type: 'group' }) }
          }
        }
      }
    }
    return { sessions, help_message: null }
  }

  async listMessages({ chat_id, hours = 24, begin_time, end_time, cursor } = {}, signal) {
    const id = String(chat_id ?? '').trim()
    if (!id || !VALID_CHAT_ID.test(id)) throw new Error('请提供有效的 chat_id')
    const now = new Date()
    const windowHours = Math.max(1, Math.min(168, Number(hours) || 24))
    const begin = begin_time || formatWeComTime(new Date(now.getTime() - windowHours * 3600_000))
    const end = end_time || formatWeComTime(now)
    const args = ['chat', 'messages', 'list', '--chat-id', id, '--begin-time', begin, '--end-time', end]
    if (cursor) args.push('--cursor', String(cursor))
    const res = await this.run(args, signal)
    if (!res.ok) throw new Error(res.error)
    const parsed = parseWeComOutput(res.stdout)
    const apiError = extractApiError(parsed)
    if (apiError) {
      if (apiError.help_message && !isBotMessagePermissionError(apiError)) this.authNotice = apiError.help_message
      return { messages: [], error: apiError.errmsg, errcode: apiError.errcode, help_message: apiError.help_message }
    }
    this.authNotice = null
    return { messages: normalizeWeComMessages(parsed, id), next_cursor: parsed.next_cursor ?? null, help_message: null }
  }

  async resolveSendTarget({ chat_id, owner_bot_id, bot_id } = {}) {
    const id = String(chat_id ?? '').trim()
    const explicitBot = String(bot_id ?? '').trim() || null
    const ownBot = explicitBot || (owner_bot_id ? await this.botIdForOwner?.(owner_bot_id) : null)
    const botId = ownBot || (owner_bot_id ? null : this.lastBotByChat.get(id))
    return { explicitBot, ownBot, botId, connection: botId ? this.connectionFor(botId) : null }
  }

  async prepareMediaAttachment(item) {
    const input = normalizeAttachmentInput(item)
    const path = resolveWeComFilePath(input.path)
    if (!path) throw new Error('请提供要发送的文件路径')
    let info
    try {
      info = await stat(path)
    } catch (error) {
      if (error?.code === 'ENOENT') throw new Error(`文件不存在：${path}`)
      throw new Error(`无法读取文件 ${path}：${error?.message ?? error}`)
    }
    if (!info.isFile()) throw new Error(`不是普通文件：${path}`)
    if (!info.size) throw new Error(`文件为空：${path}`)
    if (info.size > MAX_MEDIA_BYTES) throw new Error(`文件超过 50MB 上限：${basename(path)}`)
    const kind = inferWeComMediaKind(path, input.kind)
    const filename = basename(String(input.filename ?? '').trim() || path)
    return {
      path,
      kind,
      filename,
      size: info.size,
      ...(input.title ? { title: String(input.title) } : {}),
      ...(input.description ? { description: String(input.description) } : {}),
    }
  }

  async sendText(chatId, text, format, target, sessionId, signal) {
    const { ownBot, botId, connection } = target
    if (connection?.state.phase === 'connected') {
      if (await this.replyStreams.answer(sessionId, botId, chatId, text)) return { ok: true, via: 'reply_stream', bot_id: botId }
      await connection.send(chatId, text)
      return { ok: true, via: 'long_connection', bot_id: botId }
    }
    if (botId && botId !== this.botId && this.cliEnabled(botId)) {
      const sent = await this.sendBotCli(botId, chatId, text, signal)
      if (sent) return sent
    }
    if (ownBot && (!this.botId || ownBot !== this.botId)) {
      return { ok: false, error: `企微机器人 ${ownBot} 的长连接当前未连接，消息没有发出。请在伙伴的企业微信连接器里检查 Bot ID / Secret。` }
    }
    const args = format === 'text'
      ? ['message', 'send', '--chat-id', chatId, '--msg-type', 'text', '--text', JSON.stringify({ content: text })]
      : ['message', 'aibot', 'send', '--chat-id', chatId, '--msg-type', 'markdown', '--markdown', JSON.stringify({ content: text })]
    const res = await this.run(args, signal)
    if (!res.ok) throw new Error(res.error)
    const parsed = parseWeComOutput(res.stdout)
    const apiError = extractApiError(parsed)
    if (apiError) {
      if (apiError.help_message && !isBotMessagePermissionError(apiError)) this.authNotice = apiError.help_message
      return { ok: false, error: apiError.errmsg, errcode: apiError.errcode, help_message: apiError.help_message }
    }
    this.authNotice = null
    return { ok: true, result: parsed }
  }

  async sendMessage({ chat_id, content, format = 'markdown', owner_bot_id, bot_id, session_id, attachments } = {}, signal) {
    const checkTurn = this.replyStreams.sendGuard(session_id)
    const id = String(chat_id ?? '').trim()
    if (!id || !VALID_CHAT_ID.test(id)) throw new Error('请提供有效的 chat_id')
    const text = String(content ?? '').trim()
    const rawAttachments = Array.isArray(attachments) ? attachments : attachments ? [attachments] : []
    if (rawAttachments.length > MAX_ATTACHMENTS) throw new Error(`一次最多发送 ${MAX_ATTACHMENTS} 个附件`)
    if (!text && !rawAttachments.length) throw new Error('消息内容不能为空')
    if (text.length > 4096) throw new Error('消息内容不能超过 4096 字')
    const prepared = []
    for (const item of rawAttachments) prepared.push(await this.prepareMediaAttachment(item))
    // A 伙伴 with its own WeCom bot always speaks as that bot; otherwise reply
    // as whichever bot last heard from this chat, else fall back to wecom-cli.
    const target = await this.resolveSendTarget({ chat_id: id, bot_id, owner_bot_id })
    checkTurn()
    let textResult = null
    if (text) {
      textResult = await this.sendText(id, text, format, target, session_id, signal)
      if (textResult?.ok === false) return textResult
    }
    if (!prepared.length) return textResult
    const sent = []
    for (const file of prepared) {
      checkTurn()
      const media = await this.sendPreparedMedia(id, file, target, signal)
      if (media?.ok === false) {
        return {
          ...media,
          ...(textResult ? { text_sent: true, text: textResult } : {}),
          ...(sent.length ? { attachments_sent: sent } : {}),
        }
      }
      sent.push(media)
    }
    return {
      ok: true,
      via: textResult?.via ?? sent[0]?.via,
      ...(target.botId ? { bot_id: target.botId } : {}),
      ...(textResult ? { text: textResult } : {}),
      attachments: sent,
    }
  }

  async sendMedia({ chat_id, path, file_path, filePath, kind, type, filename, title, description, owner_bot_id, bot_id } = {}, signal) {
    const id = String(chat_id ?? '').trim()
    if (!id || !VALID_CHAT_ID.test(id)) throw new Error('请提供有效的 chat_id')
    const file = await this.prepareMediaAttachment({ path: path ?? file_path ?? filePath, kind: kind ?? type, filename, title, description })
    const target = await this.resolveSendTarget({ chat_id: id, bot_id, owner_bot_id })
    return this.sendPreparedMedia(id, file, target, signal)
  }

  async sendPreparedMedia(chatId, file, target, signal) {
    const { ownBot, botId, connection } = target
    if (connection?.state.phase === 'connected') {
      let buffer
      try {
        buffer = await readFile(file.path)
      } catch (error) {
        throw new Error(`读取文件失败：${file.path}（${error?.message ?? error}）`)
      }
      let uploaded
      try {
        uploaded = await connection.uploadMedia(file.kind, buffer, file.filename)
      } catch (error) {
        throw new Error(`企微上传文件失败：${error?.message ?? error}`)
      }
      const mediaId = extractMediaId(uploaded)
      if (!mediaId) throw new Error(`企微上传文件失败：${file.filename} 未返回 media_id`)
      try {
        await connection.sendMedia(chatId, file.kind, mediaId, file)
      } catch (error) {
        throw new Error(`企微发送文件失败：${error?.message ?? error}`)
      }
      return { ok: true, via: 'long_connection', bot_id: botId, kind: file.kind, filename: file.filename, media_id: mediaId }
    }
    if (botId && botId !== this.botId && this.cliEnabled(botId)) {
      const dir = await this.ensureBotCli(botId, signal)
      if (dir) return this.sendMediaCli(chatId, file, signal, this.cliEnv(botId), botId)
    }
    if (ownBot && (!this.botId || ownBot !== this.botId)) {
      return { ok: false, error: `企微机器人 ${ownBot} 的长连接当前未连接，消息没有发出。请在伙伴的企业微信连接器里检查 Bot ID / Secret。` }
    }
    return this.sendMediaCli(chatId, file, signal)
  }

  async sendMediaCli(chatId, file, signal, env, botId) {
    const options = { timeout: 120_000, ...(env ? { env } : {}) }
    const uploadRes = await this.run(['media', 'upload', '--file-path', file.path, '--type', file.kind], signal, options)
    if (!uploadRes.ok) return { ok: false, error: uploadRes.error }
    const uploadParsed = parseWeComOutput(uploadRes.stdout)
    const uploadError = extractApiError(uploadParsed)
    if (uploadError) {
      if (uploadError.help_message && !isBotMessagePermissionError(uploadError)) this.authNotice = uploadError.help_message
      return { ok: false, error: uploadError.errmsg, errcode: uploadError.errcode, help_message: uploadError.help_message }
    }
    const mediaId = extractMediaId(uploadParsed)
    if (!mediaId) {
      const detail = uploadParsed?.errmsg ?? uploadParsed?.error
      return { ok: false, error: String(detail || 'wecom-cli 上传文件后未返回 media_id') }
    }
    const payload = { media_id: mediaId }
    if (file.kind === 'video') {
      if (file.title) payload.title = file.title
      if (file.description) payload.description = file.description
    }
    const args = ['message', 'aibot', 'send', '--chat-id', chatId, '--msg-type', file.kind, `--${file.kind}`, JSON.stringify(payload)]
    const res = await this.run(args, signal, options)
    if (!res.ok) return { ok: false, error: res.error }
    const parsed = parseWeComOutput(res.stdout)
    const apiError = extractApiError(parsed)
    if (apiError) {
      if (apiError.help_message && !isBotMessagePermissionError(apiError)) this.authNotice = apiError.help_message
      return { ok: false, error: apiError.errmsg, errcode: apiError.errcode, help_message: apiError.help_message }
    }
    if (parsed?.success === false) return { ok: false, error: String(parsed?.errmsg ?? '发送失败') }
    this.authNotice = null
    return { ok: true, via: 'wecom_cli', ...(botId ? { bot_id: botId } : {}), kind: file.kind, filename: file.filename, media_id: mediaId, result: parsed }
  }

  async readBotSecrets() {
    try {
      const value = JSON.parse(await readFile(this.botSecretsFile, 'utf8'))
      return value && typeof value === 'object' ? value : {}
    } catch (error) {
      if (error.code === 'ENOENT') return {}
      throw error
    }
  }

  /** Whether a connector bot has a stored secret and can use its per-bot wecom-cli config. */
  cliEnabled(botId) {
    const id = String(botId ?? '').trim()
    return Boolean(id && id !== this.botId && VALID_BOT_ID.test(id) && this.connectorBotIds.includes(id) && this.botSecretIds.has(id))
  }

  cliEnv(botId) {
    return { ...process.env, WECOM_CLI_CONFIG_DIR: join(this.botCliRoot, String(botId)) }
  }

  /** Give one interactive wecom-cli auth prompt its own PTY and feed Bot ID + Secret. */
  async initBotCli(botId, secret, dir, signal) {
    if (typeof this.spawnTerminal !== 'function') throw new Error('当前主机不支持交互终端，无法初始化企微机器人 CLI 授权')
    const binary = resolveTerminalBinary(this.binary)
    const handle = await this.spawnTerminal({
      argv: [binary, 'auth', 'init', '--manual'],
      cwd: dir,
      env: { WECOM_CLI_CONFIG_DIR: dir },
      cols: 100,
      rows: 30,
      terminalType: 'xterm-256color',
      graceMs: 2000,
      ...(signal ? { signal } : {}),
    })
    let buffer = ''
    let sentBotId = false
    let sentSecret = false
    let writeError = null
    let timer
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('企微机器人 CLI 授权超时')), 20_000)
      timer.unref?.()
    })
    try {
      handle.output.setEncoding('utf8')
      const drained = new Promise(finish => {
        handle.output.on('data', chunk => {
          if (writeError) return
          buffer = (buffer + chunk).slice(-4000)
          const writes = []
          if (!sentBotId && /Bot ID/i.test(buffer)) {
            sentBotId = true
            writes.push(handle.write(`${botId}\n`))
          }
          if (sentBotId && !sentSecret && /Secret/i.test(buffer)) {
            sentSecret = true
            writes.push(handle.write(`${secret}\n`))
          }
          if (writes.length) void Promise.allSettled(writes).then(results => {
            if (results.some(row => row.status === 'rejected')) writeError = results.find(row => row.status === 'rejected').reason
          })
        })
        handle.output.once('error', error => { writeError = error; finish() })
        handle.output.once('end', finish)
      })
      const outcome = await Promise.race([handle.done, timeout])
      await Promise.race([drained, timeout])
      if (writeError) throw writeError
      return outcome?.exitCode === 0 && sentBotId && sentSecret
    } finally {
      clearTimeout(timer)
      await handle.terminate().catch(() => {})
    }
  }

  /** Lazily authorize an isolated wecom-cli config for a connector bot; never touches the default bot's auth. */
  async ensureBotCli(botId, signal) {
    const id = String(botId ?? '').trim()
    if (!this.cliEnabled(id)) return null
    if (this.botCliPromises.has(id)) return this.botCliPromises.get(id)
    const run = (async () => {
      const secrets = await this.readBotSecrets().catch(() => ({}))
      const secret = String(secrets[id] ?? '').trim()
      if (!secret) return null
      const dir = join(this.botCliRoot, id)
      const env = this.cliEnv(id)
      const verify = async () => {
        const check = await this.run(['auth', 'show'], signal, { env })
        if (!check.ok || !/Status:\s*authorized/i.test(check.stdout)) return false
        return new RegExp(`Bot ID:\\s*${id}(?:\\s|$)`).test(check.stdout)
      }
      if (await verify()) return dir
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await mkdir(join(dir, 'cache'), { recursive: true, mode: 0o700 })
      const initialized = await this.initBotCli(id, secret, dir, signal).catch(error => {
        this.logger?.warn?.('WeCom CLI auth init failed for %s: %s', id, error?.message ?? error)
        return false
      })
      if (!initialized) return null
      return (await verify()) ? dir : null
    })().catch(error => {
      this.logger?.warn?.('WeCom CLI auth failed for %s: %s', id, error?.message ?? error)
      return null
    })
    this.botCliPromises.set(id, run)
    const dir = await run
    if (!dir) this.botCliPromises.delete(id)
    return dir
  }

  async sendBotCli(botId, chatId, text, signal) {
    const dir = await this.ensureBotCli(botId, signal)
    if (!dir) return null
    const res = await this.run(
      ['message', 'aibot', 'send', '--chat-id', chatId, '--msg-type', 'markdown', '--markdown', JSON.stringify({ content: text })],
      signal,
      { env: this.cliEnv(botId) },
    )
    if (!res.ok) return { ok: false, error: res.error }
    const parsed = parseWeComOutput(res.stdout)
    const apiError = extractApiError(parsed)
    if (apiError) {
      if (apiError.help_message && !isBotMessagePermissionError(apiError)) this.authNotice = apiError.help_message
      return { ok: false, error: apiError.errmsg, errcode: apiError.errcode, help_message: apiError.help_message }
    }
    if (parsed?.success === false) return { ok: false, error: String(parsed?.errmsg ?? '发送失败') }
    this.authNotice = null
    return { ok: true, via: 'wecom_cli', bot_id: botId, result: parsed }
  }

  /** List sessions for a connector bot via its isolated wecom-cli auth; null keeps the known-chat fallback. */
  async listBotSessions(botId, _options = {}, signal) {
    const id = String(botId ?? '').trim()
    if (!id || id === this.botId) return this.listSessions(_options, signal)
    if (!this.cliEnabled(id)) return null
    const dir = await this.ensureBotCli(id, signal)
    if (!dir) return null
    const res = await this.run(['message', 'aibot', 'sessions', 'list'], signal, { env: this.cliEnv(id) })
    if (!res.ok) throw new Error(res.error)
    const parsed = parseWeComOutput(res.stdout)
    const apiError = extractApiError(parsed)
    if (apiError) {
      if (apiError.help_message && !isBotMessagePermissionError(apiError)) this.authNotice = apiError.help_message
      return { sessions: [], error: apiError.errmsg, errcode: apiError.errcode, help_message: apiError.help_message, bot_id: id }
    }
    this.authNotice = null
    return { sessions: normalizeWeComSessions(parsed), help_message: null, bot_id: id }
  }

  /** Store a connector bot's secret; reuse the saved one (or the default bot's) when left blank. */
  async ensureBotSecret(botId, secret = '') {
    if (!VALID_BOT_ID.test(botId)) throw new Error('Bot ID 应以 aib 开头')
    const key = String(secret ?? '').trim()
    if (key.length > 256 || /\s/.test(key)) throw new Error('长连接 Secret 格式不对')
    const secrets = await this.readBotSecrets()
    const fallback = secrets[botId] ?? await this.longConnection.credentials().then(row => row?.botId === botId ? row.secret : null).catch(() => null)
    const next = key || fallback
    if (!next) throw new Error('请填写这个机器人的长连接 Secret')
    if (secrets[botId] === next) return
    await mkdir(dirname(this.botSecretsFile), { recursive: true, mode: 0o700 })
    const temporary = `${this.botSecretsFile}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, JSON.stringify({ ...secrets, [botId]: next }), { mode: 0o600, flag: 'wx' })
      await rename(temporary, this.botSecretsFile)
    } finally {
      await rm(temporary, { force: true })
    }
    this.botSecretIds.add(botId)
    // A changed secret must reconnect.
    this.bots.get(botId)?.stop()
    this.bots.delete(botId)
  }

  /** The enabled connector bots changed: connect new ones, drop removed ones. */
  syncBots(botIds = []) {
    this.connectorBotIds = [...new Set(botIds.filter(id => VALID_BOT_ID.test(id)))]
    return this.reconcileBots()
  }

  reconcileBots() {
    const run = this.reconciling.then(async () => {
      const primaryActive = !this.stopped && this.config.enabled && this.config.receive_mode === 'long_connection'
      const primaryBotId = primaryActive ? (await this.longConnection.credentials().catch(() => null))?.botId : null
      const secrets = await this.readBotSecrets().catch(() => ({}))
      this.botSecretIds = new Set(Object.keys(secrets))
      const wanted = new Set(this.stopped ? [] : this.connectorBotIds.filter(id => id !== primaryBotId && secrets[id]))
      for (const [id, connection] of this.bots) {
        if (!wanted.has(id)) { connection.stop(); this.bots.delete(id) }
      }
      for (const id of wanted) {
        if (this.bots.has(id)) continue
        const connection = new WeComLongConnection(this.longConnection.file, (event, frame) => this.publishMention(event, frame), this.createLongClient, {
          inboxDir: this.longConnection.inboxDir, credentials: { botId: id, secret: secrets[id] },
        })
        this.bots.set(id, connection)
        void connection.start()
      }
    })
    this.reconciling = run.catch(error => this.logger?.warn?.('WeCom bots reconcile failed: %s', error.message))
    return this.reconciling
  }

  /** Tell a stranger they are waiting for approval, and ask the admin to approve in WeCom. */
  async notifyMembers(botId, notice) {
    const connection = botId ? this.connectionFor(botId) : null
    if (connection?.state.phase !== 'connected') return
    if (notice.kind === 'reply') return connection.send(notice.chat_id, notice.text)
    const where = notice.chat_type === 'single' ? '单聊' : `群（${notice.chat_id}）`
    await connection.send(notice.chat_id, '你还不在这个机器人的允许名单里，这条消息没有处理。已提醒管理员，授权后再 @ 我即可。')
    if (notice.admin && notice.admin !== notice.sender) {
      await connection.send(notice.admin, [
        `**有人想用这个机器人**`,
        `成员 \`${notice.sender}\` 在${where}呼叫了我：${notice.preview || '（无文字）'}`,
        `要允许 TA，直接回复我：允许 ${notice.sender}`,
        `也可以在 Kode → 伙伴 → 连接器 → 企业微信 里点「允许」。`,
      ].join('\n\n'))
    }
  }

  connectionFor(botId) {
    return this.longConnection.state.bot_id === botId && this.longConnection.client ? this.longConnection : this.bots.get(botId) ?? null
  }

  botState(botId) {
    const connection = this.connectionFor(botId)
    return connection ? { bot_id: botId, phase: connection.state.phase, last_mention: connection.state.last_mention ?? null } : { bot_id: botId, phase: 'disabled', last_mention: null }
  }

  botStates() {
    return this.connectorBotIds.map(id => this.botState(id))
  }

  rememberSeen(id) {
    this.seen.add(id)
    if (this.seen.size > MAX_SEEN) {
      const oldest = this.seen.values().next().value
      this.seen.delete(oldest)
    }
  }

  onMessage(listener) {
    if (typeof listener !== 'function') throw new TypeError('WeCom listener must be a function')
    this.messageListeners.add(listener)
    return () => this.messageListeners.delete(listener)
  }

  emitLiveMessage(event, frame) {
    if (!this.messageListeners.size) return
    const key = `${event?.bot_id ?? ''}:${event?.chat_id ?? ''}:${event?.msg_id ?? ''}`
    if (this.liveSeen.has(key)) return
    this.liveSeen.add(key)
    if (this.liveSeen.size > MAX_SEEN) {
      const oldest = this.liveSeen.values().next().value
      this.liveSeen.delete(oldest)
    }
    for (const listener of [...this.messageListeners]) {
      try { listener(event, frame) } catch (error) { this.logger?.warn?.('WeCom listener failed: %s', error?.message ?? error) }
    }
  }

  async publishMention(event, frame) {
    this.emitLiveMessage(event, frame)
    if (!this.backend || !await this.acceptMention?.(event)) return
    if (event.bot_id) this.lastBotByChat.set(event.chat_id, event.bot_id)
    const key = `mention:${event.bot_id ?? ''}:${event.chat_id}:${event.msg_id}`
    if (this.seen.has(key)) return
    this.rememberSeen(key)
    // Delivery can race the HTTP response. Register the frame before publishing.
    const record = frame && this.connectorBotIds.includes(event.bot_id) && this.replyStreams.open(this.connectionFor(event.bot_id), frame, event)
    try {
      await this.backend.call('/api/v1/messaging/workbench/events', { topic: 'wecom/mention', payload: event })
    } catch (error) {
      this.seen.delete(key)
      if (record) await this.replyStreams.deliver(record, '消息投递失败，请稍后再试。').catch(() => {})
      throw error
    }
  }

  async pollOnce({ seed = !this.seeded } = {}, signal) {
    if (this.polling) return { skipped: true }
    this.polling = true
    const published = []
    try {
      const targets = new Map()
      for (const chat of this.config.watched_chats) targets.set(chat.chat_id, chat.name || chat.chat_id)
      if (this.config.auto_discover_sessions) {
        const discovered = await this.listSessions({}, signal)
        if (discovered.help_message) {
          this.lastPoll = { at: Date.now(), ok: false, error: discovered.error, help_message: discovered.help_message, published: 0 }
          return { published: 0, error: discovered.error, help_message: discovered.help_message }
        }
        for (const s of discovered.sessions.slice(0, 10)) {
          if (!targets.has(s.chat_id)) targets.set(s.chat_id, s.name)
        }
      }
      const now = new Date()
      const begin = formatWeComTime(new Date(now.getTime() - 15 * 60_000))
      const end = formatWeComTime(now)
      for (const [chatId, chatName] of targets) {
        const page = await this.listMessages({ chat_id: chatId, begin_time: begin, end_time: end }, signal)
        if (page.help_message) {
          this.lastPoll = { at: Date.now(), ok: false, error: page.error, help_message: page.help_message, published: published.length }
          return { published: published.length, error: page.error, help_message: page.help_message }
        }
        for (const msg of page.messages) {
          const key = `${chatId}:${msg.msg_id}`
          if (this.seen.has(key)) continue
          this.rememberSeen(key)
          if (seed) continue
          if (this.botId && msg.sender === this.botId) continue
          const payload = {
            chat_id: chatId,
            chat_name: chatName,
            sender: msg.sender,
            sender_name: msg.sender_name,
            content: msg.content,
            msg_id: msg.msg_id,
            msg_type: msg.msg_type,
            sent_at: msg.sent_at,
          }
          if (this.backend) {
            await this.backend.call('/api/v1/messaging/workbench/events', { topic: 'wecom/message', payload }, signal)
          }
          published.push(payload)
          this.recentEvents = [payload, ...this.recentEvents].slice(0, 20)
        }
      }
      this.seeded = true
      this.lastPoll = { at: Date.now(), ok: true, checked_chats: targets.size, published: published.length }
      return { published: published.length, checked_chats: targets.size, seeded: seed }
    } catch (error) {
      this.lastPoll = { at: Date.now(), ok: false, error: error.message, published: published.length }
      return { published: published.length, error: error.message }
    } finally {
      this.polling = false
    }
  }

  reschedule() {
    if (this.timer) { clearInterval(this.timer); this.timer = null }
    void this.reconcileBots()
    if (!this.stopped && this.config.enabled && this.config.receive_mode === 'long_connection') {
      if (this.longConnection.state.phase === 'disabled') void this.longConnection.start()
      return
    }
    this.longConnection.stop()
    if (this.stopped || !this.config.enabled) return
    const ms = Math.max(10, Math.min(300, this.config.poll_interval_secs || DEFAULT_POLL_SECS)) * 1000
    void this.pollOnce({ seed: !this.seeded }).catch(() => {})
    this.timer = setInterval(() => {
      if (!this.stopped && this.config.enabled) void this.pollOnce().catch(() => {})
    }, ms)
    this.timer.unref?.()
  }

  async start() {
    this.stopped = false
    await this.loadConfig()
    await this.status().catch(() => {})
    this.reschedule()
  }

  stop() {
    this.stopped = true
    this.replyStreams.stop()
    this.longConnection.stop()
    for (const connection of this.bots.values()) connection.stop()
    this.bots.clear()
    if (this.timer) { clearInterval(this.timer); this.timer = null }
  }
}

export const wecomTools = [
  {
    name: 'wecom_sessions_list',
    description: 'List recent WeCom (企业微信) AI bot chats and group chats via wecom-cli. Returns chat_id and name for reading or replying.',
    parameters: {
      include_groups: { type: 'boolean', description: 'Also query recent group chats from the last 24h.' },
      hours: { type: 'integer', description: 'Lookback hours for groups (1-168, default 24).' },
    },
  },
  {
    name: 'wecom_messages_list',
    description: 'Read recent messages from a WeCom (企业微信) single chat or group chat via wecom-cli.',
    parameters: {
      chat_id: { type: 'string', required: true, description: 'WeCom chat_id (userid for single chat, group chat_id for group chat).' },
      hours: { type: 'integer', description: 'Lookback hours (1-168, default 24).' },
      begin_time: { type: 'string', description: 'Optional start time YYYY-MM-DD HH:MM:SS.' },
      end_time: { type: 'string', description: 'Optional end time YYYY-MM-DD HH:MM:SS.' },
      cursor: { type: 'string', description: 'Optional pagination cursor.' },
    },
  },
  {
    name: 'wecom_message_send',
    description: 'Send a message to a WeCom (企业微信) single chat or group chat. A 伙伴 with its own WeCom bot sends as that bot over its long connection; otherwise via wecom-cli. Supports markdown or plain text, plus optional local file/image attachments.',
    parameters: {
      chat_id: { type: 'string', required: true, description: 'Target WeCom chat_id (userid or group chat_id).' },
      content: { type: 'string', description: 'Message content to send. Optional when attachments are provided.' },
      format: { type: 'string', enum: ['markdown', 'text'], description: 'Message format: markdown (default, AI bot) or text.' },
      attachments: { type: 'array', items: { type: 'string' }, maxItems: 10, description: 'Optional local file paths to send to the chat. Image extensions (png/jpg/gif/webp/bmp) are sent as image messages; other files are sent as files. Relative paths resolve against the session workspace.' },
    },
  },
]

export async function runWeComTool(bridge, name, args, signal) {
  if (!bridge) throw new Error('企业微信机器人桥接尚未就绪')
  if (name === 'wecom_sessions_list') return bridge.listSessions({ includeGroups: Boolean(args?.include_groups), hours: args?.hours }, signal)
  if (name === 'wecom_messages_list') return bridge.listMessages(args, signal)
  if (name === 'wecom_message_send') return bridge.sendMessage(args, signal)
  throw new Error(`Unknown WeCom tool: ${name}`)
}

export function registerWeComApi(ctx, bridge) {
  return ctx.webServer.register({
    kind: 'exact',
    path: '/api/kode/wecom',
    handler: async (req, res, peer) => {
      const send = (status, value) => {
        res.statusCode = status
        res.setHeader('content-type', 'application/json')
        res.setHeader('cache-control', 'no-store')
        res.end(JSON.stringify(value))
      }
      const admitted = admitHostRequest(ctx, req, peer)
      if ('rejection' in admitted || admitted.peer.principal.kind !== 'owner') {
        return send(403, { error: 'Host owner required' })
      }
      try {
        if (req.method === 'GET') {
          const query = new URL(req.url ?? '/api/kode/wecom', 'http://host').searchParams
          if (query.get('sessions') === '1') {
            return send(200, await bridge.listSessions({ includeGroups: true }))
          }
          await bridge.loadConfig()
          const status = await bridge.status()
          return send(200, {
            status,
            config: bridge.config,
            long_connection: bridge.longConnection.state,
            bots: bridge.botStates(),
            last_poll: bridge.lastPoll,
            auth_notice: bridge.authNotice,
            recent_events: bridge.recentEvents,
          })
        }
        if (req.method !== 'POST') return send(405, { error: 'GET or POST required' })
        let body = ''
        for await (const chunk of req) {
          body += chunk
          if (body.length > MAX_BODY_BYTES) return send(413, { error: 'Request too large' })
        }
        const input = JSON.parse(body || '{}')
        if (input.action === 'configure') {
          if (input.credentials) {
            await bridge.longConnection.configure(input.credentials)
            bridge.longConnection.stop()
          }
          const config = await bridge.saveConfig(input.config ?? input)
          return send(200, { config, long_connection: bridge.longConnection.state, status: await bridge.status(), last_poll: bridge.lastPoll, auth_notice: bridge.authNotice })
        }
        if (input.action === 'sessions') {
          return send(200, await bridge.listSessions({ includeGroups: Boolean(input.include_groups), hours: input.hours }))
        }
        if (input.action === 'messages') {
          return send(200, await bridge.listMessages(input))
        }
        if (input.action === 'send') {
          return send(200, await bridge.sendMessage(input))
        }
        if (input.action === 'media_send') {
          return send(200, await bridge.sendMedia(input))
        }
        if (input.action === 'poll_now') {
          if (bridge.config.receive_mode === 'long_connection') return send(400, { error: '当前使用机器人长连接' })
          const result = await bridge.pollOnce({ seed: false })
          return send(200, { ...result, last_poll: bridge.lastPoll, auth_notice: bridge.authNotice, recent_events: bridge.recentEvents })
        }
        return send(400, { error: 'Unknown wecom action' })
      } catch (error) {
        return send(400, { error: error.message })
      }
    },
  })
}
