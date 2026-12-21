import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export function loadBotAttachments(resources) {
  if (process.platform !== 'darwin' || !resources) return null
  try {
    const addon = createRequire(import.meta.url)(join(resources, 'bin/mac-notifications.node'))
    return createBotAttachments(addon)
  } catch {
    return null
  }
}

export function createBotAttachments(addon) {
  const pending = new Map()
  addon.configure((id, kind, token) => {
    const item = pending.get(id)
    if (!item || item.token !== token) return
    item.cleanup()
    if (kind === 'click') {
      if (!item.closed) {
        if (item.submitted) pending.delete(id)
        item.closed = true
        item.click()
      }
      return
    }
    item.submitted = true
    if (item.closed) {
      if (kind === 'submitted') addon.close?.(id)
      pending.delete(id)
      item.next?.start()
      return
    }
    if (kind === 'submitted') item.onSubmitted?.()
    if (kind === 'failed') {
      pending.delete(id)
      item.fallback()
    }
  })
  return {
    close({ id, group }) {
      if (id) {
        const identifier = 'kode-bot-' + id
        const item = pending.get(identifier)
        item?.next?.close()
        item?.close()
        if (!item) addon.close?.(identifier)
      }
      if (group) {
        for (const item of pending.values()) {
          if (item.next?.group === group) item.next.close()
          if (item.group === group) item.close()
        }
        addon.closeGroup?.(group)
      }
    },
    submit(content, png, click, fallback, onSubmitted) {
      const { id, title, body, subtitle = '', threadIdentifier: group = '', silent } = content
      const identifier = 'kode-bot-' + id
      // The token correlates asynchronous callbacks, while the OS request uses the stable id.
      const token = randomUUID()
      let directory, timer
      const item = {
        group, token, click, fallback, onSubmitted,
        cleanup() {
          clearTimeout(timer)
          if (!directory) return
          try { rmSync(directory, { recursive: true, force: true }) }
          catch { /* macOS may already have moved the attachment. */ }
          directory = undefined
        },
        start() {
          if (item.closed) return
          pending.set(identifier, item)
          try {
            let path = ''
            if (png) {
              directory = mkdtempSync(join(tmpdir(), 'kode-notification-'))
              path = join(directory, 'avatar.png')
              writeFileSync(path, png, { mode: 0o600 })
              timer = setTimeout(item.cleanup, 60_000)
              timer.unref()
            }
            if (addon.show(identifier, title, body, path, subtitle, group, silent === true, token)) return
          } catch { /* Electron can still deliver the notification. */ }
          item.cleanup()
          pending.delete(identifier)
          queueMicrotask(() => { if (!item.closed) fallback() })
        },
        close() {
          if (item.closed) return
          item.closed = true
          item.cleanup()
          if (pending.get(identifier) !== item) return
          addon.close?.(identifier)
          if (item.submitted) {
            pending.delete(identifier)
          }
        },
      }
      const previous = pending.get(identifier)
      previous?.next?.close()
      previous?.close()
      if (previous && !previous.submitted) previous.next = item
      else item.start()
      return item
    },
  }
}
