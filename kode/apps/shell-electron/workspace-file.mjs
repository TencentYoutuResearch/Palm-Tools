import { dialog, shell } from 'electron'
import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { realpath, rename, rm, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

export async function workspaceFileAction(owner, senderUrl, window, action, file) {
  if (owner.extension !== 'kode.new-ui' || owner.name !== 'dsh' ||
      !senderUrl || new URL(senderUrl).origin !== owner.origin) throw new Error('Local DSH view required')
  const origin = new URL(owner.origin)
  if (!['127.0.0.1', '[::1]', 'localhost'].includes(origin.hostname)) throw new Error('Local DSH host required')
  if (!['reveal', 'open', 'save'].includes(action) ||
      typeof file?.path !== 'string' || !file.path || file.path.length > 4096 ||
      typeof file.sessionId !== 'string' || !file.sessionId || file.sessionId.length > 128) throw new Error('Invalid workspace reference')
  const query = new URLSearchParams({ path: file.path, session_id: file.sessionId })
  const session = owner.view.webContents.session
  const request = (operation, options) => session.fetch(new URL('/api/kode/fs/' + operation + '?' + query, origin).href, {
    credentials: 'include', redirect: 'error', ...options,
  })
  const response = await request('stat', { signal: AbortSignal.timeout(5000) })
  if (!response.ok) throw new Error('Workspace reference unavailable')
  const info = await response.json()
  if (typeof info.absolutePath !== 'string' || !isAbsolute(info.absolutePath) ||
      await realpath(info.absolutePath) !== info.absolutePath) throw new Error('Workspace reference unavailable')
  const path = info.absolutePath
  if (action === 'reveal') {
    shell.showItemInFolder(path)
    return true
  }
  if (action === 'open') {
    if (!(await stat(path)).isDirectory()) throw new Error('Folder required')
    if (await shell.openPath(path)) throw new Error('Folder unavailable')
    return true
  }
  if (!(await stat(path)).isFile()) throw new Error('File required')
  const selection = await dialog.showSaveDialog(window, { defaultPath: basename(path) })
  if (selection.canceled || !selection.filePath) return false
  const bytes = await request('download')
  if (!bytes.ok || !bytes.body || !bytes.headers.get('content-disposition')?.startsWith('attachment')) {
    await bytes.body?.cancel()
    throw new Error('Download unavailable')
  }
  const temporary = join(dirname(selection.filePath), '.kode-download-' + randomUUID())
  try {
    await pipeline(Readable.fromWeb(bytes.body), createWriteStream(temporary, { flags: 'wx', mode: 0o600 }))
    await rename(temporary, selection.filePath)
  } finally {
    await rm(temporary, { force: true })
  }
  return true
}
