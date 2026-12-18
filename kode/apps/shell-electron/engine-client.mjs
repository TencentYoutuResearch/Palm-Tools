/** Transport only: the engine owns sessions, extensions and storage. */
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { readFile, lstat } from 'node:fs/promises'
import WebSocket from 'ws'

export function validateConnection(record) {
  if (record?.version !== 1 || typeof record.token !== 'string' || !/^[a-f0-9]{64}$/.test(record.token))
    throw new Error('Unsupported desktop engine bootstrap')
  const url = new URL(record.origin)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    throw new Error('Desktop engine must bind an authenticated loopback origin')
  return { origin: url.origin, token: record.token }
}

const orderedCommands = new Set([
  'write_input', 'write_input_remote', 'resize_session', 'kill_session',
  'subscribe_session_bytes', 'unsubscribe_session_bytes',
  'write_shell', 'resize_shell', 'kill_shell', 'subscribe_shell_bytes', 'unsubscribe_shell_bytes',
])
function orderedKey(command, args) {
  if (!orderedCommands.has(command)) return null
  const family = command.includes('shell') ? 'shell' : 'session'
  const endpoint = args.endpointId?.kind === 'remote' ? args.endpointId.id : 'local'
  return JSON.stringify([family, endpoint, args.id])
}

export class EngineClient {
  constructor(onEvent, onChannel, onDisconnect) {
    this.onEvent = onEvent
    this.onChannel = onChannel
    this.onDisconnect = onDisconnect
    this.inputQueues = new Map()
  }
  async start(binary, env = process.env) {
    let record
    // Explicit attachment allows an independently supervised daemon to outlive
    // desktop process restarts. The shell never assumes ownership of it.
    if (env.KODE_ENGINE_ATTACH) {
      const file = env.KODE_ENGINE_ATTACH
      const info = await lstat(file)
      if (!info.isFile() || info.size > 4096 || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077))))
        throw new Error('Unsafe engine connection file')
      record = JSON.parse(await readFile(file, 'utf8'))
    } else {
      const child = this.child = spawn(binary, ['desktop-engine', '--stdio-ready'], { env: { ...env, KODE_CLI_BIN: binary }, stdio: ['pipe', 'pipe', 'inherit'] })
      child.stdin.on('error', () => {})
      record = await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Desktop engine startup timed out')), 30000)
        const lines = createInterface({ input: child.stdout })
        const done = (fn, value) => { clearTimeout(timeout); fn(value) }
        child.once('error', error => done(reject, error))
        child.once('exit', code => done(reject, new Error(`Desktop engine exited (${code})`)))
        lines.on('line', line => {
          // Rust may print startup diagnostics before the private ready record.
          let value
          try { value = JSON.parse(line) } catch { return }
          if (value.type === 'kode.desktop.ready') done(resolve, value)
        })
      })
    }
    const { origin, token } = validateConnection(record)
    this.origin = origin
    this.headers = { Authorization: `Bearer ${token}` }
    await new Promise((resolve, reject) => {
      const socket = this.socket = new WebSocket(origin.replace('http:', 'ws:') + '/desktop/v1/stream', {
        headers: this.headers, handshakeTimeout: 5000, maxPayload: 32 * 1024 * 1024,
      })
      const timer = setTimeout(() => { socket.close(); reject(new Error('Engine stream handshake timed out')) }, 6000)
      socket.on('error', error => { clearTimeout(timer); reject(error) })
      socket.on('close', () => {
        clearTimeout(timer)
        if (!this.connectionId) reject(new Error('Engine stream closed before handshake'))
        else if (!this.stopping) this.onDisconnect('Desktop engine stream disconnected')
        this.connectionId = undefined
      })
      let cursor
      socket.on('message', (data, binary) => {
        try {
          if (binary) {
            if (!this.connectionId || data.length < 4) throw new Error('Invalid engine byte frame')
            // Preserve exact bytes, with a single 4-byte channel prefix.
            this.onChannel(data.readUInt32BE(0), new Uint8Array(data.subarray(4)))
            return
          }
          const frame = JSON.parse(data.toString())
          if (!this.connectionId) {
            const hello = frame.payload
            if (frame.type !== 'connection.hello' || hello?.protocol_generation !== 1 ||
                !hello.capabilities?.includes('desktop.rpc.v1') || !/^[a-f0-9]{32}$/.test(hello.connection_id))
              throw new Error('Invalid desktop engine handshake')
            this.connectionId = hello.connection_id
            cursor = hello.event_cursor
            clearTimeout(timer); resolve(); return
          }
          if (frame.type === 'stream.heartbeat') {
            if (frame.seq !== cursor) throw new Error('Engine event cursor diverged')
            return
          }
          if (frame.type === 'stream.missed' || frame.seq !== cursor + 1)
            throw new Error('Engine event history gap; reconnect required')
          cursor = frame.seq
          this.onEvent(frame.type, frame.payload)
        } catch (error) {
          reject(error)
          socket.close()
        }
      })
    })
  }
  invoke(command, args = {}) {
    // Chromium's invoke messages are ordered, but parallel HTTP requests can
    // arrive at the daemon out of order. Keep input/control operations for
    // each PTY on a FIFO without serializing unrelated RPC.
    const key = orderedKey(command, args)
    if (!key) return this.request(command, args)
    const before = this.inputQueues.get(key) ?? Promise.resolve()
    const next = before.catch(() => {}).then(() => this.request(command, args))
    this.inputQueues.set(key, next)
    const finished = () => { if (this.inputQueues.get(key) === next) this.inputQueues.delete(key) }
    next.then(finished, finished)
    return next
  }
  async request(command, args) {
    if (!this.connectionId) throw new Error('Desktop engine is disconnected')
    const response = await fetch(`${this.origin}/desktop/v1/rpc/${this.connectionId}/${encodeURIComponent(command)}`, {
      method: 'POST', headers: { ...this.headers, 'content-type': 'application/json' },
      body: JSON.stringify(args), redirect: 'error',
    })
    let payload
    try {
      payload = await response.json()
    } catch (cause) {
      if (!response.ok) throw new Error(`Engine RPC failed (HTTP ${response.status})`, { cause })
      throw new Error(`Engine RPC ${command}: failed to parse JSON response (${cause.message})`, { cause })
    }
    if (!response.ok) throw new Error(payload?.error ?? `Engine RPC failed (HTTP ${response.status})`)
    return payload.result
  }
  async stop() {
    this.stopping = true
    this.socket?.close()
    // A daemon that was explicitly attached is not owned by this shell.
    const child = this.child
    if (!child || child.exitCode != null || child.signalCode != null) return
    child.stdin.end()
    await new Promise(resolve => {
      const done = () => { clearTimeout(timer); resolve() }
      const timer = setTimeout(() => { if (child.exitCode == null && child.signalCode == null) child.kill('SIGTERM'); resolve() }, 5000)
      child.once('exit', done)
    })
  }
}
