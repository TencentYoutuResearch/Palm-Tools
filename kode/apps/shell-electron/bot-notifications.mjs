import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { extname, isAbsolute } from 'node:path'

const limit = 64
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

export function clipNotificationText(text, limit) {
  let count = 0
  let last = 0
  for (const { index } of graphemes.segment(text)) {
    if (++count > limit) return text.slice(0, last) + '…'
    last = index
  }
  return text
}

export function notificationGroup(data) {
  return [data.threadIdentifier, data.group].find(value => typeof value === 'string' && value.length > 0)
}

export function notificationContent(data, platform = process.platform) {
  const title = data.title.replace(/\s+·\s+Kode\s*$/u, '')
  const subtitle = typeof data.subtitle === 'string' ? clipNotificationText(data.subtitle, 80) : ''
  const body = (typeof data.body_plain === 'string' ? data.body_plain : data.body)
    .trimStart().replace(/^【[^】\r\n]+】\s*/u, '')
  const content = {
    title: clipNotificationText(title, 80),
    body: clipNotificationText(platform !== 'darwin' && subtitle
      ? subtitle + (body ? '\n' + body : '') : body, 220),
    silent: data.silent === true,
  }
  if (platform === 'darwin' && subtitle) content.subtitle = subtitle
  const group = notificationGroup(data)
  if (group) content.threadIdentifier = group
  for (const key of ['id', 'avatar', 'bot_name', 'bot_agent_type', 'severity']) {
    if (typeof data[key] === 'string') content[key] = data[key]
  }
  return content
}

// Match the GUI's backend icon assets, never interpolate a profile or avatar
// supplied by a partner directly into a local URL.
export function agentAsset(type) {
  if (typeof type !== 'string') return
  const key = type.toLowerCase().replace(/^dsh:/, '').replace(/^(?:builtin|kode)-/, '').replace(/-cli$/, '')
  switch (key) {
    case 'claude': case 'claude-code': case 'tclaude': case 'claudecode': return 'claudecode'
    case 'codebuddy': case 'tcodebuddy': return 'codebuddy'
    case 'codex': case 'tcodex': return 'codex'
    case 'cursor': case 'cursor-agent': return 'cursor'
    case 'copilot': case 'github-copilot': case 'githubcopilot': return 'githubcopilot'
    case 'agy': case 'antigravity': return 'antigravity'
    case 'gemini': case 'opencode': case 'amp': case 'grok': case 'kimi': case 'pi': case 'kiro': case 'droid':
      return key
  }
}

// Only trusted partner configuration can select a file. Read a bounded
// regular file once; the isolated renderer gets bytes, never a file URL.
export async function localAvatar(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || /^(?:\/\/|\\\\)/.test(path) || path.includes('\0')) return null
  const mime = { '.png': 'png', '.jpg': 'jpeg', '.jpeg': 'jpeg', '.webp': 'webp', '.svg': 'svg+xml' }[extname(path).toLowerCase()]
  if (!mime) return null
  const maxBytes = mime === 'svg+xml' ? 512 * 1024 : 1024 * 1024
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
    try {
      const info = await file.stat()
      if (!info.isFile() || !info.size || info.size > maxBytes) return null
      const buffer = Buffer.alloc(info.size)
      const { bytesRead } = await file.read(buffer)
      return bytesRead === info.size ? `data:image/${mime};base64,${buffer.toString('base64')}` : null
    } finally { await file.close() }
  } catch { return null }
}

export async function keyedAvatar(message, resolveGallery, rasterize) {
  const avatar = typeof message.avatar === 'string' ? message.avatar.trim() : ''
  const preset = avatar.match(/^(?:agent|icon|preset):(.+)$/)?.[1]
  const asset = agentAsset(preset) ?? agentAsset(message.bot_agent_type)
  let source = avatar
  if (avatar.startsWith('gallery/')) {
    try { source = await resolveGallery(avatar) }
    catch (error) { console.warn('Could not resolve partner avatar:', error.message) }
  } else if (isAbsolute(avatar)) source = await localAvatar(avatar)
  if (typeof source !== 'string' || source.length >= 2_000_000 || !source.startsWith('data:image/')) source = null
  const fallback = asset ? `/backend-icons/${asset}.png` : 'data:image/svg+xml,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128"><rect width="128" height="128" rx="28" fill="#315b9e"/><path d="m32 44 22 20-22 20m34 0h30" fill="none" stroke="white" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  )
  return rasterize(source, fallback)
}

export function rasterizeBotIcon(contents, source, fallback) {
  if (!contents.getURL().startsWith('kode-app://gui/')) return null
  const code = `(${drawIcon})(...${JSON.stringify([source, fallback])})`
  return contents.executeJavaScriptInIsolatedWorld(1001, [{ code }])
}

// Chromium decodes WebP and SVG reliably; nativeImage alone need not support
// either. Run in the desktop's isolated world, without the GUI's JS globals.
async function drawIcon(source, fallback) {
  for (const url of [source, fallback]) {
    if (!url) continue
    try {
      const image = new Image()
      image.src = url
      await image.decode()
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 128
      const ctx = canvas.getContext('2d')
      const scale = 128 / Math.max(image.naturalWidth, image.naturalHeight)
      const width = image.naturalWidth * scale, height = image.naturalHeight * scale
      ctx.roundRect(0, 0, 128, 128, 24)
      ctx.clip()
      ctx.drawImage(image, (128 - width) / 2, (128 - height) / 2, width, height)
      return canvas.toDataURL('image/png')
    } catch { /* Try the agent icon, then deliver text. */ }
  }
  return null
}

export function submitBotNotice(content, attachments, click, fallback, onSubmitted) {
  try {
    const native = attachments?.submit(content, content.icon?.toPNG(), click, fallback, onSubmitted)
    if (native) return native
  } catch (error) { console.warn('Could not attach partner icon:', error.message) }
  return fallback()
}

// A stalled RPC or renderer must not suppress an alert.
export async function prepareNotice(prepare) {
  let timer
  try {
    const timeout = new Promise(resolve => { timer = setTimeout(resolve, 3000) })
    return await Promise.race([prepare(), timeout])
  } catch (error) { console.warn('Could not prepare notification icon:', error.message) }
  finally { clearTimeout(timer) }
}

// Native notifications may be clicked before the renderer has mounted.
export function createBotNotifications(createNotification, wake, prepare, nativeClose) {
  const shown = new Map()
  const clicks = []
  const close = ({ id, group }) => {
    for (const [key, entry] of shown) {
      if ((id && (key === id || entry.id === id)) || (group && entry.group === group)) entry.close()
    }
    nativeClose?.({ id, group })
  }
  return {
    close,
    async show(message) {
      if (message?.extension !== 'kode') return
      if (message.type === 'notification-close') {
        const { bot, group, target_id: id } = message
        if (typeof bot !== 'string' || !bot.trim() || group !== `bot:${bot}`) return
        if (!Object.hasOwn(message, 'target_id')) close({ group })
        else if (typeof id === 'string' && id.trim()) close({ id })
        return
      }
      if (message.type === 'bot-notifications-updated' && message.notification_unread === 0 && typeof message.bot === 'string') {
        close({ group: notificationGroup(message) ?? `bot:${message.bot}` })
        return
      }
      if (message.type !== 'notify') return
      const { bot, notification_id, session_id = null, body } = message
      if (typeof bot !== 'string' || !bot || typeof notification_id !== 'string' || !notification_id ||
          (session_id !== null && typeof session_id !== 'string') ||
          (typeof body !== 'string' && typeof message.body_plain !== 'string')) return
      const id = typeof message.id === 'string' && message.id ? message.id : notification_id
      const group = notificationGroup(message) ?? `bot:${bot}`
      shown.get(notification_id)?.close()
      const entry = { id, group, close() { release(); entry.notice?.close() } }
      const current = () => shown.get(notification_id) === entry
      const release = () => { if (current()) shown.delete(notification_id) }
      const click = () => {
        if (!current()) return
        release()
        const route = { bot, session_id, notification_id }
        if (clicks.length >= limit) clicks.shift()
        clicks.push(route)
        wake(route)
      }
      shown.set(notification_id, entry)
      if (shown.size > limit) shown.values().next().value.close()
      const title = [message.title, message.bot_name].find(value => typeof value === 'string' && value) ?? 'Kode'
      const content = notificationContent({ ...message, title, id, threadIdentifier: group })
      let artwork
      if (prepare) {
        artwork = await prepareNotice(() => prepare(message))
        if (!current()) return
        if (artwork?.icon) content.icon = artwork.icon
      }
      const fallback = () => {
        if (!current()) return
        try {
          const notice = entry.notice = createNotification(content)
          if (!notice) return release()
          notice.once('close', release)
          notice.once('failed', release)
          notice.once('click', click)
          notice.show()
          return notice
        } catch (error) {
          release()
          console.warn('Could not show partner notification:', error.message)
        }
      }
      entry.notice = submitBotNotice(content, artwork?.attachments, click, fallback)
    },
    takeClicks: () => clicks.splice(0),
  }
}
