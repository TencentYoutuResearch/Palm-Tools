import { agentAsset, notificationContent, notificationGroup, prepareNotice, submitBotNotice } from './bot-notifications.mjs'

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
  const agent = [session?.agent_type, data.bot_agent_type, data.agentType, main?.backend_key, session?.backend_key,
    session?.runtime_backend_key, session?.agent_id].find(agentAsset)
  if (avatar || agent) return render({ avatar, bot_agent_type: agent })
}

export function createSessionNotifications(Notification, onClick, attachments) {
  const notices = new Map()
  const namespace = owner => owner.view
    ? `session:${JSON.stringify([owner.extension ?? owner.view.webContents.id, owner.name])}:` : 'report:'
  const close = (owner, { id, key, group }) => {
    for (const entry of notices.values()) {
      if (entry.owner === owner && ((id && entry.id === id) || (key && entry.key === key) ||
          (group && entry.group === group))) entry.close()
    }
  }
  return {
    close,
    async notify(owner, data, prepare) {
      const route = data?.key ?? data?.id
      const id = data?.id ?? route
      const group = data && notificationGroup(data)
      if (data?.close && (route == null || typeof route === 'string') && (route || group)) {
        close(owner, { id, key: route, group })
        const scope = namespace(owner)
        attachments?.close({ id: id && scope + id, group: group && scope + group })
        return
      }
      if (typeof route !== 'string' || !route || route.length > 300 ||
          typeof id !== 'string' || !id || id.length > 300) throw new Error('Invalid notification key')
      if (typeof data.title !== 'string' || (typeof data.body !== 'string' && typeof data.body_plain !== 'string'))
        throw new Error('Native notification unavailable')
      const scope = namespace(owner)
      const key = scope + id
      close(owner, { id, key: route })

      // Reserve before lookup: resolved, replacement and owner teardown can
      // all arrive while the renderer is still decoding the avatar.
      let note, timer
      const result = Promise.withResolvers()
      const current = () => notices.get(key) === entry
      const finish = status => { clearTimeout(timer); result.resolve(status) }
      const release = () => { if (current()) notices.delete(key) }
      const entry = {
        owner, id, key: route, group,
        close() {
          release()
          finish({ status: 'suppressed' })
          note?.close()
        },
      }
      notices.set(key, entry)
      if (notices.size > 64) notices.values().next().value.close()
      let artwork
      try { artwork = await prepare?.() }
      catch (error) { console.warn('Could not resolve session artwork:', error.message) }
      if (artwork?.suppressed) entry.close()
      if (!current()) return result.promise
      const content = notificationContent({ ...data, id: key, group: undefined,
        threadIdentifier: group && (owner.view ? scope + group : group) })
      if (artwork?.icon) content.icon = artwork.icon
      const click = () => {
        if (!current()) return
        release()
        finish({ status: 'shown' })
        onClick(owner, route, data)
      }
      const shown = () => finish({ status: 'shown' })
      const failed = error => {
        release()
        finish({ status: 'failed', error: String(error) })
      }
      const fallback = () => {
        if (!current()) return
        try {
          if (!Notification.isSupported()) return failed('Native notification unavailable')
          note = new Notification(content)
          note.once('click', click)
          note.once('close', () => { release(); finish({ status: 'suppressed' }) })
          note.once('show', shown)
          note.once('failed', (_event, error) => failed(error))
          note.show()
          return note
        } catch (error) { failed(error) }
      }
      timer = setTimeout(() => finish({ status: 'pending' }), 5000)
      note = submitBotNotice(content, artwork?.attachments ?? attachments, click, fallback, shown)
      return result.promise
    },
    closeOwner(owner) {
      for (const entry of notices.values()) if (entry.owner === owner) entry.close()
    },
  }
}
