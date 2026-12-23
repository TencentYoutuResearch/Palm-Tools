/** Rendezvous between the local Kode view and the existing DSH Web Host. */
import { randomUUID } from 'node:crypto'
import { watch } from 'node:fs'
import { basename, dirname } from 'node:path'
import { open, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'

const addressFile = workbench => `${workbench}.dsh-view.json`

export function localWebUrl(value) {
  try {
    const url = new URL(value)
    if (url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port &&
        !url.username && !url.password && url.pathname === '/') return url
  } catch { /* A Host may still be binding its listener. */ }
}

// Only advertising insists on private permissions; withdrawal must still
// recognise our own record after its mode was loosened by someone else.
async function readRecord(path, { requirePrivate = true } = {}) {
  const file = await open(path, 'r').catch(() => null)
  if (!file) return
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > 4096) return
    if (process.getuid && (stat.uid !== process.getuid() || (requirePrivate && (stat.mode & 0o077)))) return
    return JSON.parse(await file.readFile('utf8'))
  } catch { /* A stale or incomplete record cannot advertise a Host. */ }
  finally { await file.close() }
}

const fetchSignal = (milliseconds, signal) => signal
  ? AbortSignal.any([signal, AbortSignal.timeout(milliseconds)])
  : AbortSignal.timeout(milliseconds)

async function desktopHostRecord(workbench, signal) {
  const record = await readRecord(addressFile(workbench))
  const url = localWebUrl(record?.url)
  if (!url || !url.searchParams.get('token') || !Number.isSafeInteger(record.pid) || record.pid <= 1) return
  try { process.kill(record.pid, 0) }
  catch (error) { return error.code === 'ESRCH' ? { dead: true, bootId: record.bootId } : undefined }
  try {
    const response = await fetch(url, { redirect: 'manual', signal: fetchSignal(1000, signal) })
    await response.body?.cancel()
    if (response.status >= 300 && response.status < 400 && response.headers.has('set-cookie')) return { pid: record.pid, url: url.href }
  } catch { /* Host exited or has not finished starting. */ }
}

export async function existingDesktopHost(workbench, signal) {
  const host = await desktopHostRecord(workbench, signal)
  if (host?.pid) return host
}

async function callWorkbench(workbench, endpoint, signal, body) {
  try {
    const config = JSON.parse(await readFile(workbench, 'utf8'))
    const base = localWebUrl(config.url)
    if (!base) return
    const token = (await readFile(config.token_file, 'utf8')).trim()
    const response = await fetch(new URL(`/api/v1/messaging/runtime/${endpoint}`, base), {
      headers: { authorization: `Bearer ${token}`, ...(body && { 'content-type': 'application/json' }) },
      method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), redirect: 'error', signal: fetchSignal(2000, signal),
    })
    if (response.ok) return await response.json()
    await response.body?.cancel()
  } catch { /* The plugin can start an unavailable shared service. */ }
}

export async function activeDshRuntime(workbench, signal) {
  return (await callWorkbench(workbench, 'sessions?runtimes_only=1', signal))?.runtimes?.dsh
}

export async function waitForDesktopHost(workbench, { signal, waitMs = 20000, pollMs = 500, onWait } = {}) {
  const deadline = Date.now() + waitMs
  let waiting = false
  let releasedBootId
  for (;;) {
    signal?.throwIfAborted()
    const host = await desktopHostRecord(workbench, signal)
    signal?.throwIfAborted()
    if (host?.dead) {
      // Release only the dead Desktop boot. The backend's guarded UPDATE
      // leaves a newer owner untouched if it already took over.
      if (typeof host.bootId !== 'string' || !/^[a-f0-9-]{36}$/.test(host.bootId)) return
      if (host.bootId !== releasedBootId) {
        const released = await callWorkbench(workbench, 'release', signal, { runtime: 'dsh', boot_id: host.bootId })
        signal?.throwIfAborted()
        if (released?.ok !== true) return
        releasedBootId = host.bootId
      }
    }
    if (host?.pid) return host
    const active = await activeDshRuntime(workbench, signal)
    signal?.throwIfAborted()
    if (active === false || (active !== true && !waiting)) return
    // An unadvertised owner may still be starting. A failed poll gives no
    // evidence that its lease expired.
    if (Date.now() >= deadline) throw new Error('DSH 后台已在运行，但尚未广播本机视图地址。请更新并重启 DeepSeek Harness 以与 Kode 共享同一后台。')
    if (!waiting) { waiting = true; onWait?.() }
    await delay(pollMs, undefined, { signal })
  }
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

export function announceDesktopHost(ctx, workbench, runtimeOwner = () => true) {
  const path = addressFile(workbench)
  const id = randomUUID()
  let stopped = false
  let generation = 0
  let current
  let publishedOwner
  let retry
  let retries = 0
  let watcher
  const withdraw = async () => {
    // Ownership is the record's id, not the transient publishedOwner flag: an
    // interrupted refresh can leave our record behind with the flag cleared.
    if ((await readRecord(path, { requirePrivate: false }))?.id === id) {
      await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error })
    }
    publishedOwner = undefined
  }
  const refresh = async () => {
    const epoch = generation
    const owner = runtimeOwner()
    if (stopped || !owner) {
      if (publishedOwner) await withdraw()
      return
    }
    // Keep publishedOwner across a repair: clearing it would both disable the
    // directory watcher and let dispose skip the still-present old record.
    if (publishedOwner === owner && (await readRecord(path))?.id === id) return true
    const origin = localWebUrl(ctx.webServer.getOrigin?.())
    if (!origin) return
    const value = entryUrl(ctx, origin)
    if (!localWebUrl(value)?.searchParams.get('token')) return
    watchAddress()
    const temp = `${path}.${id}.tmp`
    try {
      const bootId = typeof owner === 'string' ? owner : undefined
      await writeFile(temp, JSON.stringify({ id, pid: process.pid, url: value, bootId }), { flag: 'wx', mode: 0o600 })
      if (stopped || epoch !== generation || runtimeOwner() !== owner) return
      await rename(temp, path)
      publishedOwner = owner
      return (await readRecord(path))?.id === id
    } finally { await unlink(temp).catch(() => {}) }
  }
  let pending = false
  const tick = () => {
    if (stopped) return
    pending = true
    if (current) return
    current = (async () => {
      while (pending && !stopped) {
        pending = false
        const published = await refresh().catch(() => false)
        if (published || stopped || !runtimeOwner()) {
          clearTimeout(retry)
          retry = undefined
          retries = 0
        } else if (!retry && retries < 15) {
          retries++
          retry = setTimeout(() => {
            retry = undefined
            tick()
          }, 1000).unref()
        }
      }
    })().finally(() => {
      current = undefined
      if (pending) tick()
    })
  }
  const wake = () => {
    retries = 0
    tick()
  }
  // Watch the directory because atomic replacement changes the file inode.
  const watchAddress = () => {
    if (watcher || stopped) return
    try {
      watcher = watch(dirname(path), { persistent: false }, (_, filename) => {
        if (publishedOwner && (filename == null || filename === basename(path))) tick()
      })
      watcher.on('error', () => {
        watcher?.close()
        watcher = undefined
      })
    } catch { /* The directory may still be starting up. */ }
  }
  const unsubscribe = ctx.on?.('kode/runtimes-changed', wake)
  const server = ctx.webServer.server
  server?.on('listening', wake)
  watchAddress()
  tick()
  return async () => {
    generation++
    stopped = true
    unsubscribe?.()
    server?.off('listening', wake)
    clearTimeout(retry)
    retry = undefined
    watcher?.close()
    watcher = undefined
    // Drain every in-flight refresh before withdrawing, so no queued callback
    // can rename its temp file back over the withdrawn record.
    while (current) await current
    await withdraw()
  }
}
