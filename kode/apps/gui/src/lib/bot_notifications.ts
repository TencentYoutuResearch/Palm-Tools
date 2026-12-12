import { get } from 'svelte/store'
import { marked } from 'marked'
import { avatarLibrary, findGalleryAvatar, loadAvatarLibrary } from './avatars'
import { hostBridge } from './host_bridge'
import type { ExtensionUiMessage } from './ipc'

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
  if (document.hasFocus() || !navigator.platform.startsWith('Mac')) return
  let avatar = message.avatar ?? null
  if (avatar && !avatar.startsWith('/') && !avatar.startsWith('data:image/')) {
    await loadAvatarLibrary()
    avatar = findGalleryAvatar(get(avatarLibrary), avatar)?.frames[0] ?? null
  }
  if (document.hasFocus()) return
  await hostBridge().invoke('bot_notification', {
    title: message.title || message.bot_name || 'Kode',
    body: summary(message.body),
    avatar,
    sessionId: message.session_id ?? null,
  })
}
