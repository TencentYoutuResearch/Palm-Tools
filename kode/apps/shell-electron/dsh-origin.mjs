/** Stable Web Storage origin for the local DSH view.
 *
 * Chromium keys localStorage, IndexedDB and cookies by origin, and an origin
 * includes the port. The DSH backend binds a random loopback port on every
 * start (so it never collides with another process), which used to give the
 * view a new, empty origin after each restart. This module keeps one loopback
 * port per Electron profile (persisted next to the profile) and forwards every
 * TCP connection on it to the backend's current port.
 *
 * Forwarding is byte-for-byte at the TCP level, deliberately below HTTP:
 * HTTP, SSE and WebSocket upgrades pass unchanged, and so do the Host, Origin,
 * Cookie and Authorization headers the backend uses for its Host/Origin fence
 * and owner admission. The browser addresses `127.0.0.1:<stable>`, so Host and
 * Origin still agree and remain loopback, and the session cookie is minted for
 * the stable authority. A custom scheme (`kode-dsh://`) cannot do this: Chromium
 * never routes WebSocket upgrades through `protocol.handle`, the DSH client turns
 * its document URL into `ws:` itself, and the backend rejects non-HTTP origins.
 */
import { randomInt } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

// Below every OS ephemeral range (Linux 32768+, macOS/Windows 49152+), so the
// DSH backend's own `--port 0` or an outgoing connection never lands on it.
export const STABLE_PORT_RANGE = Object.freeze([20000, 30000])
const WELL_KNOWN = new Set([20000, 22000, 24800, 25565, 27015, 27017, 27018, 27019, 28017])
const TARGET_HOSTS = new Map([['127.0.0.1', '127.0.0.1'], ['localhost', '127.0.0.1'], ['[::1]', '::1']])
const LISTEN_HOST = '127.0.0.1'
const FILE_VERSION = 1
const BAD_GATEWAY_WARN_WINDOW_MS = 5000
const busy = error => error?.code === 'EADDRINUSE' || error?.code === 'EACCES'

function plainResponse(status, reason, text) {
  const body = Buffer.from(text + '\n')
  return Buffer.concat([Buffer.from(`HTTP/1.1 ${status} ${reason}\r\nContent-Type: text/plain; charset=utf-8\r\n` +
    `Content-Length: ${body.length}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n`), body])
}
const UNAVAILABLE = plainResponse(503, 'Service Unavailable', 'DSH backend is not running.')
const BAD_GATEWAY = plainResponse(502, 'Bad Gateway', 'DSH backend is not reachable.')

/** Validate a backend URL and return the only kind of target this forwards to. */
export function loopbackTarget(raw) {
  const url = raw instanceof URL ? raw : new URL(raw)
  const host = TARGET_HOSTS.get(url.hostname)
  const port = Number(url.port)
  if (url.protocol !== 'http:' || !host || !Number.isInteger(port) || port < 1 || port > 65535 || url.username || url.password)
    throw new Error('DSH stable origin requires a loopback HTTP backend')
  return { host, port }
}

export function isLoopbackAddress(address) {
  if (typeof address !== 'string') return false
  const bare = address.startsWith('::ffff:') ? address.slice(7) : address
  return bare === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(bare)
}

const validPort = value => Number.isInteger(value) && value >= 1024 && value <= 65535

export class StableOrigin {
  constructor({
    file,
    range = STABLE_PORT_RANGE,
    retryMs = 5000,
    retryIntervalMs = 250,
    warnWindowMs = BAD_GATEWAY_WARN_WINDOW_MS,
    now = Date.now,
    random = randomInt,
    warn = console.warn,
  } = {}) {
    if (!file) throw new Error('DSH stable origin requires a state file')
    Object.assign(this, { file, range, retryMs, retryIntervalMs, warnWindowMs, now, random, warn })
    this.server = null
    this.port = undefined
    this.target = null
    this.pairs = new Set()
    this.sockets = new Set()
    this.badGatewayWarnings = new Map()
    this.queue = Promise.resolve()
    this.closed = false
  }

  /** Map a backend URL to the same path on the stable origin, retargeting the forwarder. */
  forward(raw) {
    const run = this.queue.then(() => this.#forward(raw))
    this.queue = run.catch(() => {})
    return run
  }

  async #forward(raw) {
    if (this.closed) throw new Error('DSH stable origin is closed')
    const backend = new URL(raw)
    const target = loopbackTarget(backend)
    if (!this.server) {
      const stored = await this.#stored()
      // The backend itself already serves the stable origin (it may have been
      // started before this listener): use it directly, keep the port.
      if (stored && target.host === LISTEN_HOST && target.port === stored) return backend
      await this.#bind(stored)
    }
    // Forwarding to our own listener would loop.
    if (target.host === LISTEN_HOST && target.port === this.port) throw new Error('DSH backend collides with its stable origin')
    this.#retarget(target)
    const url = new URL(backend.href)
    url.hostname = LISTEN_HOST
    url.port = String(this.port)
    return url
  }

  async #stored() {
    try {
      const data = JSON.parse(await readFile(this.file, 'utf8'))
      if (data?.version === FILE_VERSION && validPort(data.port)) return data.port
      this.warn('DSH stable origin state is invalid; choosing a new port')
    } catch (error) {
      if (error.code !== 'ENOENT') this.warn('DSH stable origin state is unreadable; choosing a new port:', error.message)
    }
  }

  async #store(port) {
    const pending = `${this.file}.${process.pid}.tmp`
    try {
      await mkdir(dirname(this.file), { recursive: true })
      await writeFile(pending, JSON.stringify({ version: FILE_VERSION, port }) + '\n', { mode: 0o600 })
      await rename(pending, this.file)
    } catch (error) {
      await rm(pending, { force: true }).catch(() => {})
      // The view still works for this run; only the next run's origin is at risk.
      this.warn('DSH stable origin port could not be saved:', error.message)
    }
  }

  async #bind(stored) {
    if (stored) {
      // A previous Kode process may still be releasing the port while it quits.
      const deadline = Date.now() + this.retryMs
      for (;;) {
        try { return await this.#listen(stored) }
        catch (error) { if (!busy(error)) throw error }
        if (this.closed) throw new Error('DSH stable origin is closed')
        if (Date.now() >= deadline) break
        await delay(this.retryIntervalMs)
      }
      // A foreign service holds the port. Move once and persist, so later
      // runs share the new origin instead of losing state on every launch.
      this.warn(`DSH stable origin port ${stored} is in use by another process; moving to a new port`)
    }
    const [low, high] = this.range
    for (let attempt = 0; attempt < 64; attempt++) {
      const port = this.random(low, high)
      if (port === stored || WELL_KNOWN.has(port)) continue
      try { await this.#listen(port) }
      catch (error) { if (busy(error)) continue; throw error }
      await this.#store(port)
      return
    }
    throw new Error('No free loopback port for the DSH stable origin')
  }

  #listen(port) {
    return new Promise((resolve, reject) => {
      const server = createServer({ allowHalfOpen: true }, socket => this.#accept(socket))
      server.once('error', reject)
      server.listen({ host: LISTEN_HOST, port, exclusive: true }, () => {
        server.off('error', reject)
        server.on('error', error => this.warn('DSH stable origin listener failed:', error.message))
        if (this.closed) { server.close(); reject(new Error('DSH stable origin is closed')); return }
        this.server = server
        this.port = port
        resolve()
      })
    })
  }

  #retarget(target) {
    if (this.target?.host === target.host && this.target?.port === target.port) return
    this.target = target
    const prefix = `${target.host}:${target.port}:`
    for (const key of this.badGatewayWarnings.keys()) {
      if (!key.startsWith(prefix)) this.badGatewayWarnings.delete(key)
    }
    // Keep-alive and streaming connections still point at the previous backend.
    for (const pair of [...this.pairs]) if (pair.target !== target) this.#drop(pair)
  }

  #drop(pair) {
    this.pairs.delete(pair)
    pair.client.destroy()
    pair.upstream.destroy()
  }

  #accept(client) {
    const target = this.target
    client.on('error', () => {})
    this.sockets.add(client)
    client.once('close', () => this.sockets.delete(client))
    if (!isLoopbackAddress(client.remoteAddress)) { client.destroy(); return }
    if (!target) { client.resume(); client.end(UNAVAILABLE); return }
    client.setNoDelay(true)
    const upstream = connect({ host: target.host, port: target.port, allowHalfOpen: true })
    const pair = { client, upstream, target }
    this.pairs.add(pair)
    let connected = false
    upstream.once('connect', () => {
      connected = true
      const prefix = `${target.host}:${target.port}:`
      for (const key of this.badGatewayWarnings.keys()) {
        if (key.startsWith(prefix)) this.badGatewayWarnings.delete(key)
      }
      upstream.setNoDelay(true)
    })
    upstream.on('error', error => {
      if (connected || client.destroyed) { client.destroy(); return }
      // Nothing reached the backend: answer as a gateway would, for both plain
      // requests and WebSocket handshakes.
      client.unpipe(upstream)
      client.resume()
      const warnKey = `${target.host}:${target.port}:${error?.code ?? 'unknown'}`
      const timestamp = this.now()
      const lastWarnAt = this.badGatewayWarnings.get(warnKey)
      if (lastWarnAt === undefined || timestamp - lastWarnAt >= this.warnWindowMs) {
        this.badGatewayWarnings.set(warnKey, timestamp)
        this.warn('DSH stable origin upstream failed:', target.host, target.port, error?.code, error?.message)
      }
      client.end(BAD_GATEWAY)
    })
    client.once('close', () => {
      this.pairs.delete(pair)
      upstream.destroy()
    })
    upstream.once('close', () => {
      this.pairs.delete(pair)
      // A clean backend close has already ended the client through pipe();
      // pending response bytes still flush. Resets were handled by 'error'.
    })
    client.pipe(upstream)
    upstream.pipe(client)
  }

  /** Stop listening and drop every forwarded connection; the port is free immediately. */
  close() {
    this.closed = true
    const server = this.server
    this.server = null
    this.target = null
    for (const pair of [...this.pairs]) this.#drop(pair)
    for (const socket of [...this.sockets]) socket.destroy()
    this.badGatewayWarnings.clear()
    if (!server) return Promise.resolve()
    return new Promise(resolve => server.close(() => resolve()))
  }
}
