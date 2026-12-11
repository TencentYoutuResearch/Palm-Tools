/** Rendezvous between the local Kode view and the existing DSH Web Host. */
import { randomUUID } from 'node:crypto'
import { open, readFile, rename, unlink, writeFile } from 'node:fs/promises'

const addressFile = workbench => `${workbench}.dsh-view.json`

export function localWebUrl(value) {
  try {
    const url = new URL(value)
    if (url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port &&
        !url.username && !url.password && url.pathname === '/') return url
  } catch { /* A Host may still be binding its listener. */ }
}

async function readRecord(path) {
  const file = await open(path, 'r').catch(() => null)
  if (!file) return
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > 4096) return
    if (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077))) return
    return JSON.parse(await file.readFile('utf8'))
  } catch { /* A stale or incomplete record cannot advertise a Host. */ }
  finally { await file.close() }
}

export async function existingDesktopHost(workbench) {
  const record = await readRecord(addressFile(workbench))
  const url = localWebUrl(record?.url)
  if (!url || !url.searchParams.get('token') || !Number.isSafeInteger(record.pid) || record.pid <= 1) return
  try {
    process.kill(record.pid, 0)
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(1000) })
    await response.body?.cancel()
    if (response.status >= 300 && response.status < 400 && response.headers.has('set-cookie')) return { pid: record.pid, url: url.href }
  } catch { /* Host exited or has not finished starting. */ }
}

export async function activeDshRuntime(workbench) {
  try {
    const config = JSON.parse(await readFile(workbench, 'utf8'))
    const base = localWebUrl(config.url)
    if (!base) return false
    const token = (await readFile(config.token_file, 'utf8')).trim()
    const response = await fetch(new URL('/api/v1/messaging/runtime/sessions', base), {
      headers: { authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(2000),
    })
    return response.ok && (await response.json()).runtimes?.dsh === true
  } catch { return false } // The plugin starts the shared service if needed.
}

function entryUrl(ctx, origin) {
  const legacy = ctx.connection?.authenticatedUrl?.(origin.href)
  if (localWebUrl(legacy)?.searchParams.get('token')) return legacy
  if (typeof ctx.emit !== 'function') return undefined
  const entries = []
  if (ctx.webServer) ctx.emit(ctx.webServer, 'webserver/entry-url', origin.href, entries)
  if (!entries.length) ctx.emit('webserver/entry-url', origin.href, entries)
  return entries.find(entry => localWebUrl(entry?.url)?.searchParams.get('token'))?.url
}

export function announceDesktopHost(ctx, workbench, ownsRuntime = () => true) {
  const path = addressFile(workbench)
  const id = randomUUID()
  let stopped = false
  let current
  let published = false
  const advertise = async () => {
    const origin = localWebUrl(ctx.webServer.getOrigin?.())
    if (!origin || stopped || !ownsRuntime()) return
    const value = entryUrl(ctx, origin)
    if (!localWebUrl(value)?.searchParams.get('token')) return
    const temp = `${path}.${id}.tmp`
    try {
      await writeFile(temp, JSON.stringify({ id, pid: process.pid, url: value }), { flag: 'wx', mode: 0o600 })
      await rename(temp, path)
      published = true
    } finally { await unlink(temp).catch(() => {}) }
  }
  const tick = () => {
    if (!current && !published) current = advertise().catch(() => {}).finally(() => { current = undefined })
  }
  const timer = setInterval(tick, 500)
  timer.unref()
  tick()
  return async () => {
    stopped = true
    clearInterval(timer)
    await current
    if ((await readRecord(path))?.id === id) await unlink(path).catch(() => {})
  }
}
