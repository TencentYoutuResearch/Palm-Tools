import { agentAsset, prepareNotice } from './bot-notifications.mjs'

// Only the local Kode view may resolve desktop identities. In particular,
// remote sessions can have the same runtime id as a local conversation.
export async function sessionArtwork(data, engine, render) {
  const { sessionId, kind } = data
  if (data.host !== 'local' || !sessionId || typeof sessionId !== 'string' ||
      !['completed', 'question', 'approval'].includes(kind)) return

  // Don't let an artwork timeout bypass the existing completion gate:
  // the GUI handles main reports, including quiet hours, via notifyBotOnDesktop.
  const roster = engine.invoke('list_bots', {}).catch(() => null)
  if (kind === 'completed') await roster
  return prepareNotice(async () => resolveArtwork(data, await roster, engine, render))
}

async function resolveArtwork(data, roster, engine, render) {
  const { sessionId, kind } = data
  const main = roster?.bots?.find(bot => bot.main_session?.session_id === sessionId ||
    roster.main_aliases?.[bot.id]?.includes(sessionId))
  if (main && kind === 'completed') return { suppressed: true }
  if (main?.avatar?.trim()) return render({ avatar: main.avatar, bot_agent_type: main.backend_key })

  const snapshot = await engine.invoke('shared_runtime_sessions', {}).catch(() => null)
  const session = snapshot?.sessions?.find(row => row.runtime === 'dsh' &&
    (row.runtime_session_id === sessionId || row.session_uuid === sessionId))
  if (session?.bot_kind === 'main' && kind === 'completed') return { suppressed: true }

  // The bridge already applied session overrides and avatarRules. A runtime
  // or extension may name an asset but must never select a host file.
  const avatar = [session?.avatar_id, data.avatar].find(value =>
    typeof value === 'string' && /^(?:gallery\/|data:image\/|(?:agent|icon|preset):)/.test(value))
  const agent = [session?.agent_type, data.agentType, main?.backend_key, session?.backend_key,
    session?.runtime_backend_key, session?.agent_id].find(agentAsset)
  if (avatar || agent) return render({ avatar, bot_agent_type: agent })
}

export function createSessionNotifications(Notification, onClick) {
  const notices = new Map()
  return {
    async notify(owner, data, prepare) {
      if (typeof data?.key !== 'string' || data.key.length > 300) throw new Error('Invalid notification key')
      const key = owner.view.webContents.id + ':' + data.key
      notices.get(key)?.close()
      if (data.close) return
      if (!Notification.isSupported() || typeof data.title !== 'string' || typeof data.body !== 'string')
        throw new Error('Native notification unavailable')

      // Reserve before lookup: resolved, replacement and owner teardown can
      // all arrive while the renderer is still decoding the avatar.
      let note, timer
      const result = Promise.withResolvers()
      const current = () => notices.get(key) === entry
      const finish = status => { clearTimeout(timer); result.resolve(status) }
      const release = () => { if (current()) notices.delete(key) }
      const entry = {
        owner,
        close() {
          release()
          finish({ status: 'suppressed' })
          note?.close()
        },
      }
      notices.set(key, entry)
      let artwork
      try { artwork = await prepare?.() }
      catch (error) { console.warn('Could not resolve session artwork:', error.message) }
      if (artwork?.suppressed) entry.close()
      if (!current()) return result.promise
      const content = { title: data.title.slice(0, 180), body: data.body.slice(0, 160) }
      if (artwork?.icon) content.icon = artwork.icon
      const click = () => { if (current()) onClick(owner, data.key) }
      const shown = () => finish({ status: 'shown' })
      const failed = error => {
        release()
        finish({ status: 'failed', error: String(error) })
      }
      const fallback = () => {
        if (!current()) return
        try {
          note = new Notification(content)
          note.once('click', click)
          note.once('close', release)
          note.once('show', shown)
          note.once('failed', (_event, error) => failed(error))
          note.show()
        } catch (error) { failed(error) }
      }
      timer = setTimeout(() => finish({ status: 'pending' }), 5000)
      if (content.icon && artwork.attachments) {
        try {
          note = artwork.attachments.submit(content.title, content.body, content.icon.toPNG(), click, fallback, shown)
        } catch (error) { console.warn('Could not attach session icon:', error.message) }
      }
      if (!note) fallback()
      return result.promise
    },
    closeOwner(owner) {
      for (const entry of notices.values()) if (entry.owner === owner) entry.close()
    },
  }
}
