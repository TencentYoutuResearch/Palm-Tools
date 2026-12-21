import { get } from 'svelte/store'
import { marked } from 'marked'
import { avatarLibrary, findGalleryAvatar } from './avatars.ts'
import { notificationAvatar } from './bot_notification_avatar.ts'
import { hostBridge } from './host_bridge.ts'
import type { ExtensionUiMessage } from './ipc.ts'

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

function clip(text: string, limit: number): string {
  let count = 0
  let last = 0
  for (const { index } of graphemes.segment(text)) {
    if (++count > limit) return text.slice(0, last) + '…'
    last = index
  }
  return text
}

export function reportNotificationSummary(text: string): string {
  const source = text.trimStart().replace(/^【[^】\r\n]+】\s*/u, '')
  const plain = document.createElement('template')
  plain.innerHTML = marked.parse(source, { async: false })
  plain.content.querySelectorAll('script, style').forEach(node => node.remove())
  plain.content.querySelectorAll('img').forEach(node => node.replaceWith(node.alt))
  plain.content.querySelectorAll('li').forEach(node => node.prepend(' • '))
  plain.content.querySelectorAll('br, p, pre, li, td, th, div, blockquote, h1, h2, h3, h4, h5, h6')
    .forEach(node => node.after(' '))
  return cleanReportText(plain.content.textContent ?? '')
}

function cleanReportText(text: string): string {
  return clip(text.trimStart().replace(/^【[^】\r\n]+】\s*/u, '').replace(/\s+/gu, ' ').trim(), 220)
}

type Report = Extract<ExtensionUiMessage, { type: 'notify' }> & {
  id?: string
  subtitle?: string
  group?: string
  threadIdentifier?: string
  silent?: boolean
  body_plain?: string
}

export async function notifyBotOnDesktop(
  message: Report,
  isTargetSessionVisible?: (sessionId: NonNullable<Report['session_id']>) => boolean,
) {
  const sessionId = message.session_id
  const suppressed = () => document.hasFocus() && sessionId != null && isTargetSessionVisible?.(sessionId) === true
  // Keyed notices are already shown by the native feed with a durable click route.
  if (message.notification_id || suppressed()) return
  const avatar = await notificationAvatar(message.avatar, message.bot_agent_type, async id => {
    const resolved = await hostBridge()
      .invoke<string | null>('resolve_bot_notification_avatar', { avatar: id })
      .catch(() => null)
    const frame = resolved?.trim()
    if (frame) return frame
    const cached = get(avatarLibrary)
    return cached.gallery.length > 0 ? findGalleryAvatar(cached, id)?.frames[0] : undefined
  }, path => hostBridge().invoke<string | null>('bot_notification_svg', { path }))
  if (suppressed()) return
  await hostBridge().invoke('bot_notification', {
    title: clip((message.title || message.bot_name || 'Kode').replace(/\s+·\s+Kode\s*$/u, ''), 80),
    subtitle: typeof message.subtitle === 'string' ? clip(message.subtitle, 80) : undefined,
    body: typeof message.body_plain === 'string' ? cleanReportText(message.body_plain) : reportNotificationSummary(message.body),
    id: message.id,
    group: message.threadIdentifier || message.group || (message.bot_id ? `bot:${message.bot_id}` : undefined),
    silent: message.silent === true,
    avatar,
    botName: message.bot_name,
    botAgentType: message.bot_agent_type,
    severity: message.severity,
    sessionId: typeof sessionId === 'number' ? sessionId : null,
  })
}
