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
  addon.configure((id, kind) => {
    const item = pending.get(id)
    if (!item) return
    item.cleanup()
    if (kind === 'submitted') return
    pending.delete(id)
    if (kind === 'click') item.click()
    if (kind === 'failed') item.fallback()
  })
  return {
    show(title, body, png, click, fallback) {
      const id = 'kode-bot-' + randomUUID()
      let directory
      let timer
      const cleanup = () => {
        clearTimeout(timer)
        if (!directory) return
        try { rmSync(directory, { recursive: true, force: true }) }
        catch { /* macOS may already have moved the attachment. */ }
        directory = undefined
      }
      try {
        directory = mkdtempSync(join(tmpdir(), 'kode-notification-'))
        const path = join(directory, 'avatar.png')
        writeFileSync(path, png, { mode: 0o600 })
        pending.set(id, { cleanup, click, fallback })
        if (addon.show(id, title, body, path)) {
          timer = setTimeout(cleanup, 60_000)
          timer.unref()
          if (pending.size > 64) {
            const oldest = pending.keys().next().value
            pending.get(oldest).cleanup()
            pending.delete(oldest)
          }
          return true
        }
      } catch { /* Electron can still deliver the text notification. */ }
      cleanup()
      pending.delete(id)
      return false
    },
  }
}
