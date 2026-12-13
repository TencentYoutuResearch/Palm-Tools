import { constants } from 'node:fs'
import { open, opendir, realpath } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { zipSync } from 'fflate'

const MAX_ENTRIES = 1000
const MAX_BYTES = 32 * 1024 * 1024

export async function workspaceArchive(root) {
  const entries = Object.create(null)
  const pending = [{ path: root, prefix: '' }]
  let count = 0
  let total = 0
  while (pending.length) {
    const { path, prefix } = pending.pop()
    if (await realpath(path) !== path) throw new Error('Directory changed during archive')
    for await (const entry of await opendir(path)) {
      if (++count > MAX_ENTRIES) return null
      if (entry.name.includes('\\') || entry.name.includes(':')) continue
      const child = join(path, entry.name)
      const name = prefix + entry.name
      if (entry.isDirectory()) {
        entries[name + '/'] = new Uint8Array()
        pending.push({ path: child, prefix: name + '/' })
      } else if (entry.isFile()) {
        const canonical = await realpath(child)
        if (canonical !== child || !canonical.startsWith(root.endsWith(sep) ? root : root + sep)) continue
        const file = await open(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
        try {
          const info = await file.stat()
          if (!info.isFile()) continue
          if (info.size > MAX_BYTES - total) return null
          const data = Buffer.alloc(info.size)
          let offset = 0
          while (offset < data.length) {
            const { bytesRead } = await file.read(data, offset, data.length - offset, offset)
            if (!bytesRead) throw new Error('File changed during archive')
            offset += bytesRead
          }
          entries[name] = data
          total += data.length
        } finally {
          await file.close()
        }
      }
    }
  }
  return zipSync(entries, { level: 0 })
}
