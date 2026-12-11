const limit = 32

// Native notifications may be clicked before the renderer has mounted.
export function createBotNotifications(createNotification, wake) {
  const shown = new Map()
  const clicks = []
  return {
    show(message) {
      if (message?.extension !== 'kode' || message.type !== 'notify') return
      const { bot, notification_id, session_id = null, title, body } = message
      if (typeof bot !== 'string' || !bot || typeof notification_id !== 'string' || !notification_id ||
          (session_id !== null && typeof session_id !== 'string') || typeof title !== 'string' ||
          typeof body !== 'string' || shown.has(notification_id)) return
      const notice = createNotification({ title: title.slice(0, 180), body: body.slice(0, 160) })
      if (!notice) return
      const release = () => { if (shown.get(notification_id) === notice) shown.delete(notification_id) }
      notice.once('close', release)
      notice.once('failed', release)
      notice.once('click', () => {
        release()
        const route = { bot, session_id, notification_id }
        if (clicks.length >= limit) clicks.shift()
        clicks.push(route)
        wake(route)
      })
      shown.set(notification_id, notice)
      if (shown.size > limit) {
        const [oldId, oldNotice] = shown.entries().next().value
        shown.delete(oldId)
        oldNotice.close()
      }
      try { notice.show() } catch (error) { release(); throw error }
    },
    takeClicks: () => clicks.splice(0),
  }
}
