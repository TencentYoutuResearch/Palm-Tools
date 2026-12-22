import { randomUUID } from 'node:crypto'
import { admitHostRequest } from './host-admission.js'

const PATH = '/api/kode/browser-agent'
const MAX_RESULT_BYTES = 8 * 1024 * 1024
const CLIENT_ID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i
const SESSION_ID = /^[\w-]{1,160}$/

function fail(status, message) {
  return Object.assign(new Error(message), { status })
}

/**
 * Commands go only to the authenticated renderer watching the exact session.
 * A renderer can own one session, and an in-flight command is never replayed.
 */
export function createBrowserAgentBroker({ pollMs = 20000, commandMs = 25000, graceMs = 3000, idleMs = 45000 } = {}) {
  const bySession = new Map()
  const byClient = new Map()
  const wakeListeners = new Set()
  let closed = false

  function drop(lease) {
    if (bySession.get(lease.sessionId) !== lease) return
    bySession.delete(lease.sessionId)
    byClient.delete(lease.clientId)
    clearTimeout(lease.expiry)
    lease.waiter?.(null)
    lease.pending?.finish(fail(409, '侧栏浏览器已离开此会话。'))
  }

  function expire(lease) {
    clearTimeout(lease.expiry)
    if (!lease.waiter && !lease.pending && bySession.get(lease.sessionId) === lease) {
      // A renderer woken over the notification stream holds no blocking poll;
      // its periodic non-blocking poll renews the lease instead.
      lease.expiry = setTimeout(() => drop(lease), lease.wakeable ? idleMs : graceMs).unref()
    }
  }

  function wake(lease) {
    for (const fn of wakeListeners) try { fn({ sessionId: lease.sessionId, clientId: lease.clientId }) } catch {}
  }

  function dispatch(lease) {
    const pending = lease.pending
    if (!pending || pending.delivered) return
    if (!lease.waiter) { if (lease.wakeable) wake(lease); return }
    pending.delivered = true
    lease.waiter(pending.command)
  }

  function poll(sessionId, clientId, signal, { nonBlocking = false } = {}) {
    if (closed || signal?.aborted) throw fail(503, '侧栏浏览器连接已关闭。')
    let lease = bySession.get(sessionId)
    if (lease && lease.clientId !== clientId) throw fail(409, '另一个窗口正在操作此会话的侧栏浏览器。')
    if (!lease) {
      if (byClient.has(clientId)) throw fail(409, '侧栏浏览器连接已属于另一个会话。')
      if (bySession.size >= 128) throw fail(429, '侧栏浏览器连接数已达上限。')
      lease = { sessionId, clientId }
      bySession.set(sessionId, lease)
      byClient.set(clientId, lease)
    }
    if (lease.waiter) throw fail(409, '侧栏浏览器已有读取请求。')
    clearTimeout(lease.expiry)
    if (nonBlocking) {
      lease.wakeable = true
      const pending = lease.pending
      let command = null
      if (pending && !pending.delivered) { pending.delivered = true; command = pending.command }
      expire(lease)
      return { command, nonBlocking: true }
    }
    lease.wakeable = false
    return new Promise(resolve => {
      const abort = () => drop(lease)
      const timer = setTimeout(() => lease.waiter(null), pollMs)
      lease.waiter = command => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        lease.waiter = undefined
        expire(lease)
        resolve({ command })
      }
      signal?.addEventListener('abort', abort, { once: true })
      dispatch(lease)
    })
  }

  function call(agent, request, signal) {
    signal?.throwIfAborted()
    const lease = bySession.get(String(agent.id))
    if (!lease) throw fail(409, '请先在 DSH 前台打开当前会话，再重试。')
    if (lease.pending) throw fail(409, '侧栏浏览器正在处理上一个操作。')
    clearTimeout(lease.expiry)
    return new Promise((resolve, reject) => {
      const command = { id: randomUUID(), request, expiresAt: Date.now() + commandMs }
      const abort = () => finish(signal.reason)
      const timer = setTimeout(() => finish(fail(504, '侧栏浏览器操作超时，请检查标签页后重试。')), commandMs)
      function finish(error, result) {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        lease.pending = undefined
        expire(lease)
        if (error) reject(error)
        else resolve(result)
      }
      lease.pending = { command, finish, delivered: false }
      signal?.addEventListener('abort', abort, { once: true })
      dispatch(lease)
    })
  }

  function result(sessionId, clientId, id, value, error) {
    const lease = bySession.get(sessionId)
    if (lease?.clientId !== clientId || !lease.pending?.delivered || lease.pending.command.id !== id) return false
    lease.pending.finish(error ? fail(400, error.slice(0, 500)) : undefined, value)
    return true
  }

  return {
    poll, call, result,
    /** `fn({ sessionId, clientId })` when a command waits for a non-blocking renderer. */
    onWake(fn) { wakeListeners.add(fn); return () => wakeListeners.delete(fn) },
    release(sessionId, clientId) {
      const lease = bySession.get(sessionId)
      if (lease?.clientId === clientId) drop(lease)
    },
    close() {
      closed = true
      for (const lease of bySession.values()) drop(lease)
    },
  }
}

async function readInput(req) {
  const chunks = []
  let bytes = 0
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    bytes += part.length
    if (bytes > MAX_RESULT_BYTES) {
      req.resume()
      throw fail(413, '侧栏浏览器响应过大。')
    }
    chunks.push(part)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

export function registerBrowserAgentApi(ctx, broker) {
  return ctx.webServer.register({ kind: 'exact', path: PATH, handler: async (req, res, peer) => {
    const send = (status, value) => {
      if (res.destroyed || res.writableEnded) return
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify(value))
    }
    const admitted = admitHostRequest(ctx, req, peer)
    if ('rejection' in admitted || admitted.peer.principal.kind !== 'owner') return send(403, { error: '需要主机所有者权限。' })
    if (req.headers['sec-fetch-site'] === 'cross-site' || req.headers['x-kode-browser-agent'] !== '1') {
      return send(403, { error: '请从 DSH 浏览器侧栏连接。' })
    }
    if (req.method !== 'POST' || !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
      return send(405, { error: '仅支持 JSON POST。' })
    }
    if (Number(req.headers['content-length']) > MAX_RESULT_BYTES) return send(413, { error: '侧栏浏览器响应过大。' })
    try {
      const { action, sessionId, clientId, id, result, error, nonBlocking, waitMs } = await readInput(req)
      if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId) || typeof clientId !== 'string' || !CLIENT_ID.test(clientId)) {
        return send(400, { error: '侧栏浏览器会话无效。' })
      }
      if (action === 'poll') {
        // Renderers that follow `/api/kode/notifications` ask for an immediate
        // answer and rely on `browser_agent_command` wake-ups instead of
        // parking a 20 s request on one of the page's six connections.
        if (nonBlocking === true || waitMs === 0) return send(200, broker.poll(sessionId, clientId, undefined, { nonBlocking: true }))
        const lifetime = new AbortController()
        const cancel = () => lifetime.abort()
        res.once('close', cancel)
        try {
          if (res.destroyed) return
          return send(200, await broker.poll(sessionId, clientId, lifetime.signal))
        } finally { res.removeListener('close', cancel) }
      }
      if (action === 'release') {
        broker.release(sessionId, clientId)
        return send(200, {})
      }
      if (action === 'result' && typeof id === 'string' && CLIENT_ID.test(id)) {
        const hasResult = result !== null && typeof result === 'object' && !Array.isArray(result)
        const hasError = typeof error === 'string' && error.length > 0
        if (hasResult === hasError) return send(400, { error: '侧栏浏览器结果无效。' })
        if (!broker.result(sessionId, clientId, id, result, hasError ? error : undefined)) return send(409, { error: '侧栏浏览器操作已结束。' })
        return send(200, {})
      }
      return send(400, { error: '不支持的侧栏浏览器操作。' })
    } catch (error) {
      return send(error.status ?? 400, { error: error.status ? error.message : '侧栏浏览器请求无效。' })
    }
  } })
}
