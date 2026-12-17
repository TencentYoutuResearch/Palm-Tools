import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { WSClient } from '@wecom/aibot-node-sdk'

const MEDIA_KINDS = ['image', 'file', 'video']
const RESTART_BASE_DELAY_MS = 5_000
const RESTART_MAX_DELAY_MS = 60_000

export class WeComLongConnection {
  constructor(file, onMention, createClient = options => new WSClient(options), { inboxDir, credentials } = {}) {
    this.file = file
    this.onMention = onMention
    this.createClient = createClient
    this.inboxDir = inboxDir || join(dirname(file), 'wecom-inbox')
    // A connector-owned bot passes its credentials in; the default bot reads them from `file`.
    this.fixedCredentials = credentials ?? null
    this.state = { phase: 'disabled' }
    this.restartTimer = null
    this.restartAttempt = 0
  }

  async configure({ bot_id, secret } = {}) {
    const previous = await this.credentials()
    const botId = String(bot_id ?? previous?.botId ?? '').trim()
    const key = String(secret || (botId === previous?.botId ? previous?.secret : '') || '').trim()
    if (!/^aib[\w-]+$/.test(botId) || !key || key.length > 256 || /\s/.test(key)) {
      throw new Error('请填写机器人 Bot ID 和长连接 Secret')
    }
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 })
    const temporary = this.file + '.' + randomUUID() + '.tmp'
    try {
      await writeFile(temporary, JSON.stringify({ botId, secret: key }), { mode: 0o600, flag: 'wx' })
      await rename(temporary, this.file)
      this.state = { ...this.state, bot_id: botId }
    } finally {
      await rm(temporary, { force: true })
    }
  }

  async credentials() {
    if (this.fixedCredentials) return this.fixedCredentials
    try {
      return JSON.parse(await readFile(this.file, 'utf8'))
    } catch (error) {
      if (error.code === 'ENOENT') return null
      throw error
    }
  }

  async saveMedia(client, media, kind) {
    if (!media?.url || typeof client.downloadFile !== 'function') return null
    const { buffer, filename } = await client.downloadFile(media.url, media.aeskey)
    if (!buffer || !buffer.length) return null
    await mkdir(this.inboxDir, { recursive: true, mode: 0o700 })
    const name = basename(String(filename || `${kind}.bin`)).replace(/[^\w.-]/g, '_').slice(0, 120) || `${kind}.bin`
    const path = join(this.inboxDir, `${Date.now()}-${randomUUID().slice(0, 8)}-${name}`)
    await writeFile(path, buffer, { mode: 0o600 })
    return { kind, path, filename: String(filename || name), size: buffer.length }
  }

  async start() {
    this.stop()
    const generation = this.generation
    this.state = { ...this.state, phase: 'connecting' }
    try {
      const credentials = await this.credentials()
      if (generation !== this.generation) return
      if (!credentials) {
        this.state = { phase: 'unconfigured' }
        return
      }
      const quiet = () => {}
      const client = this.createClient({ ...credentials, logger: { debug: quiet, info: quiet, warn: quiet, error: quiet } })
      this.client = client
      const active = () => this.client === client
      const update = phase => {
        if (active()) this.state = { ...this.state, phase }
      }
      this.state.bot_id = credentials.botId
      client.on('authenticated', () => {
        if (!active()) return
        this.restartAttempt = 0
        this.clearRestartTimer()
        update('connected')
      })
      client.on('disconnected', () => {
        if (!active()) return
        update('disconnected')
        this.scheduleRestart()
      })
      client.on('reconnecting', () => {
        if (!active()) return
        update('connecting')
      })
      client.on('error', () => {
        if (!active()) return
        update('error')
        this.scheduleRestart()
      })
      client.on('event.disconnected_event', () => {
        if (active()) this.scheduleRestart()
      })

      const publish = (frame, { content, msg_type = 'text', attachments = [] } = {}) => {
        const body = frame?.body
        const chatType = body?.chattype
        if ((chatType !== 'group' && chatType !== 'single') || !body.from?.userid || !body.msgid) return
        const chatId = chatType === 'group' ? body.chatid : (body.chatid || body.from.userid)
        if (!chatId) return
        const text = String(content ?? '').trim()
        if (!text && !attachments.length) return
        const event = {
          bot_id: credentials.botId, chat_id: chatId, chat_type: chatType, sender: body.from.userid, msg_id: body.msgid,
          content: text.slice(0, 4000), msg_type, attachments, inbox_dir: this.inboxDir,
        }
        this.state.last_mention = { chat_id: event.chat_id, chat_type: chatType, sender: event.sender, msg_type, at: Date.now() }
        // The frame stays out of the event: it is only for replying on this connection.
        void Promise.resolve(this.onMention(event, frame)).catch(() => update('delivery_error'))
      }

      client.on('message.text', frame => {
        if (this.client !== client) return
        publish(frame, { content: frame?.body?.text?.content, msg_type: 'text' })
      })

      // Voice arrives already transcribed; no media to download.
      client.on('message.voice', frame => {
        if (this.client !== client) return
        publish(frame, { content: frame?.body?.voice?.content, msg_type: 'voice' })
      })

      for (const kind of MEDIA_KINDS) {
        client.on(`message.${kind}`, frame => {
          if (this.client !== client) return
          const body = frame?.body
          void (async () => {
            const attachments = []
            let note = ''
            try {
              const saved = await this.saveMedia(client, body?.[kind], kind)
              if (saved) attachments.push(saved)
            } catch (error) {
              note = `[${kind} 下载失败：${String(error?.message ?? error).slice(0, 200)}]`
            }
            if (this.client !== client) return
            const label = attachments[0]
              ? `${attachments[0].filename} (${attachments[0].size} bytes) → ${attachments[0].path}`
              : ''
            publish(frame, {
              content: [label, note, `[${kind}]`].filter(Boolean).join(' '),
              msg_type: kind, attachments,
            })
          })().catch(() => update('delivery_error'))
        })
      }

      // Group @ with an attachment arrives as a mixed frame: text + image items.
      client.on('message.mixed', frame => {
        if (this.client !== client) return
        const body = frame?.body
        void (async () => {
          const items = Array.isArray(body?.mixed?.msg_item) ? body.mixed.msg_item : []
          const texts = []
          const attachments = []
          for (const item of items) {
            if (item?.msgtype === 'text' && item.text?.content) texts.push(item.text.content)
            if (item?.msgtype !== 'image') continue
            try {
              const saved = await this.saveMedia(client, item.image, 'image')
              if (saved) attachments.push(saved)
            } catch (error) {
              texts.push(`[图片下载失败：${String(error?.message ?? error).slice(0, 160)}]`)
            }
          }
          if (this.client !== client) return
          const labels = attachments.map(a => `${a.filename} (${a.size} bytes) → ${a.path}`)
          publish(frame, { content: [...labels, ...texts].filter(Boolean).join('\n'), msg_type: 'mixed', attachments })
        })().catch(() => update('delivery_error'))
      })

      client.connect()
    } catch {
      if (generation === this.generation) {
        this.state = { phase: 'error', ...(this.state.bot_id ? { bot_id: this.state.bot_id } : {}) }
        this.scheduleRestart()
      }
    }
  }

  clearRestartTimer() {
    if (!this.restartTimer) return
    clearTimeout(this.restartTimer)
    this.restartTimer = null
  }

  scheduleRestart() {
    if (this.restartTimer) return
    const delay = Math.min(RESTART_BASE_DELAY_MS * 2 ** this.restartAttempt, RESTART_MAX_DELAY_MS)
    this.restartAttempt += 1
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (this.state.phase !== 'disconnected' && this.state.phase !== 'error') return
      void this.start()
    }, delay)
    this.restartTimer.unref?.()
  }

  /** Proactively push markdown to a single chat (userid) or group (chatid) as this bot. */
  async send(chatId, content) {
    const client = this.client
    if (!client || this.state.phase !== 'connected') throw new Error(`企微机器人 ${this.state.bot_id ?? ''} 长连接未连接`)
    await client.sendMessage(chatId, { msgtype: 'markdown', markdown: { content } })
  }

  /** Upload a local media buffer on this bot's long connection and return its media_id. */
  async uploadMedia(kind, buffer, filename) {
    const client = this.client
    if (!client || this.state.phase !== 'connected') throw new Error(`企微机器人 ${this.state.bot_id ?? ''} 长连接未连接`)
    if (typeof client.uploadMedia !== 'function') throw new Error(`企微机器人 ${this.state.bot_id ?? ''} 长连接不支持上传媒体文件`)
    return client.uploadMedia(buffer, { type: kind, filename })
  }

  /** Proactively push an uploaded media_id (file/image/video) to a chat as this bot. */
  async sendMedia(chatId, kind, mediaId, { title, description } = {}) {
    const client = this.client
    if (!client || this.state.phase !== 'connected') throw new Error(`企微机器人 ${this.state.bot_id ?? ''} 长连接未连接`)
    if (typeof client.sendMediaMessage !== 'function') throw new Error(`企微机器人 ${this.state.bot_id ?? ''} 长连接不支持发送媒体消息`)
    const videoOptions = kind === 'video' && (title || description) ? { title, description } : undefined
    await client.sendMediaMessage(chatId, kind, mediaId, videoOptions)
  }

  /** Answer a received message in place; WeCom shows the stream as one growing reply. */
  async replyStream(frame, streamId, content, finish = false) {
    const client = this.client
    if (!client || this.state.phase !== 'connected') throw new Error(`企微机器人 ${this.state.bot_id ?? ''} 长连接未连接`)
    // A refresh is skipped while the previous one awaits its ack; the final frame always goes.
    if (!finish && typeof client.replyStreamNonBlocking === 'function') return client.replyStreamNonBlocking(frame, streamId, content, false)
    return client.replyStream(frame, streamId, content, finish)
  }

  stop() {
    this.clearRestartTimer()
    this.generation = (this.generation ?? 0) + 1
    const client = this.client
    this.client = null
    client?.disconnect()
    this.state = { phase: 'disabled', ...(this.state.bot_id ? { bot_id: this.state.bot_id } : {}) }
  }
}
