import { mkdir, open, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { clearStaleLock } from './startup-health.mjs'

async function loadSqlite() {
  try {
    const mod = await import('node:sqlite')
    return typeof mod.DatabaseSync === 'function' ? mod.DatabaseSync : null
  } catch {
    return null
  }
}

async function withFileLock(data, operation, { onWait, waitMs, signal, log }) {
  const lockPath = join(data, 'install.lock')
  const deadline = performance.now() + waitMs
  let handle = null
  let waiting = false
  for (;;) {
    signal?.throwIfAborted()
    try {
      handle = await open(lockPath, 'wx', 0o600)
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now() }) + '\n')
      } catch (error) {
        await handle.close().catch(() => {})
        await unlink(lockPath).catch(() => {})
        throw error
      }
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      if (await clearStaleLock(lockPath, log)) continue
      if (performance.now() >= deadline) {
        throw new Error('另一个 Kode 进程仍在安装 dsh，请等它结束后重试', { cause: error })
      }
      if (!waiting) onWait?.()
      waiting = true
      await setTimeout(250, undefined, { signal })
    }
  }
  try {
    signal?.throwIfAborted()
    return await operation()
  } finally {
    await handle?.close().catch(() => {})
    await unlink(lockPath).catch(() => {})
  }
}

// The PID lock works across all launcher Node versions. Retain the OS-managed
// SQLite lock as well so older deployed launchers cannot install concurrently.
export async function withInstallLock(data, operation, { onWait, waitMs = 480_000, signal, log = () => {} } = {}) {
  await mkdir(data, { recursive: true })
  const DatabaseSync = await loadSqlite()
  // Serialize across Node versions, including older launches that used only
  // the PID lock. Keep the SQLite lock for compatibility with deployed launchers.
  return withFileLock(data, async () => {
    if (!DatabaseSync) return operation()
    const db = new DatabaseSync(join(data, 'install.sqlite'))
    const deadline = performance.now() + waitMs
    try {
      let waiting = false
      for (;;) {
        signal?.throwIfAborted()
        try {
          db.exec('BEGIN IMMEDIATE')
          break
        } catch (error) {
          if (error.errcode !== 5) throw error // SQLITE_BUSY
          if (performance.now() >= deadline) {
            throw new Error('另一个 Kode 进程仍在安装 dsh，请等它结束后重试', { cause: error })
          }
          if (!waiting) onWait?.()
          waiting = true
          await setTimeout(250, undefined, { signal })
        }
      }
      return await operation()
    } finally {
      db.close()
    }
  }, { onWait, waitMs, signal, log })
}
