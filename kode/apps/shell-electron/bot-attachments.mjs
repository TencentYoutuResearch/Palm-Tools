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
    if (kind === 'submitted' && !item.closed) {
      item.submitted = true
      item.onSubmitted?.()
      return
    }
    pending.delete(id)
    if (item.closed) {
      if (kind === 'submitted') addon.close?.(id)
      return
    }
    if (kind === 'click') item.click()
    if (kind === 'failed') item.fallback()
  })
  return {
    show(...args) { return !!this.submit(...args) },
    submit(title, body, png, click, fallback, onSubmitted) {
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
        const path = join(directory, `${id}.png`)
        writeFileSync(path, png, { mode: 0o600 })
        const item = { cleanup, click, fallback, onSubmitted }
        pending.set(id, item)
        if (addon.show(id, title, body, path)) {
          timer = setTimeout(cleanup, 60_000)
          timer.unref()
          if (pending.size > 64) {
            const oldest = pending.keys().next().value
            pending.get(oldest).cleanup()
            pending.delete(oldest)
          }
          return {
            close() {
              // A resolved approval may race macOS authorization/submission.
              item.closed = true
              cleanup()
              if (item.submitted) {
                pending.delete(id)
                addon.close?.(id)
              }
            },
          }
        }
      } catch { /* Electron can still deliver the text notification. */ }
      cleanup()
      pending.delete(id)
      return null
    },
  }
}
