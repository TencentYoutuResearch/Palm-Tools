import { get } from 'svelte/store'
import { marked } from 'marked'
import { avatarLibrary, findGalleryAvatar } from './avatars.ts'
import { notificationAvatar } from './bot_notification_avatar.ts'
import { hostBridge } from './host_bridge.ts'
import type { ExtensionUiMessage } from './ipc.ts'

function summary(text: string): string {
  const source = text.trimStart().replace(/^【[^】\n]+】\s*/u, '')
  const plain = document.createElement('template')
  plain.innerHTML = marked.parse(source, { async: false })
  plain.content.querySelectorAll('script, style, pre').forEach((node) => node.remove())
  // Keep adjacent Markdown blocks from merging into a single word.
  plain.content.querySelectorAll('br, p, li, h1, h2, h3, h4, h5, h6').forEach((node) => node.after(' '))
  const chars = Array.from((plain.content.textContent ?? '').replace(/\s+/gu, ' ').trim())
  return chars.length > 220 ? chars.slice(0, 219).join('') + '…' : chars.join('')
}

export async function notifyBotOnDesktop(message: Extract<ExtensionUiMessage, { type: 'notify' }>) {
  // Keyed notices are already shown by the native feed with a durable click route.
  if (message.notification_id || document.hasFocus() || !navigator.platform.startsWith('Mac')) return
  const avatar = await notificationAvatar(message.avatar, message.bot_agent_type, async id => {
    const resolved = await hostBridge()
      .invoke<string | null>('resolve_bot_notification_avatar', { avatar: id })
      .catch(() => null)
    const frame = resolved?.trim()
    if (frame) return frame
    const cached = get(avatarLibrary)
    return cached.gallery.length > 0 ? findGalleryAvatar(cached, id)?.frames[0] : undefined
  }, path => hostBridge().invoke<string | null>('bot_notification_svg', { path }))
  if (document.hasFocus()) return
  await hostBridge().invoke('bot_notification', {
    title: message.title || message.bot_name || 'Kode',
    body: summary(message.body),
    avatar,
    sessionId: typeof message.session_id === 'number' ? message.session_id : null,
  })
}
