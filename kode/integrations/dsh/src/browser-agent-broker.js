import { appendPluginRecord } from './session-store-compat.js'
import { randomUUID } from 'node:crypto'
import { runBrowserUse, supportsBrowserUse } from './browser-use-adapter.js'
import { admitHostRequest } from './host-admission.js'

const PATH = '/api/kode/browser-agent'
const MAX_RESULT_BYTES = 8 * 1024 * 1024
const CLIENT_ID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i
const SESSION_ID = /^[\w-]{1,160}$/
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_.:-]{8,160}$/
const LOGIN_HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i
const MAX_RESUMED_AUTH_KEYS = 256

function fail(status, message) {
  return Object.assign(new Error(message), { status })
}

const messages = {
  FORBIDDEN_ORIGIN: '侧栏浏览器不允许访问此来源。',
  INVALID_URL: '请输入有效的 HTTP(S) 网址。',
  AUTH_REQUIRED: '页面需要登录，请在浏览器中完成登录后重试。',
  CAPTCHA_REQUIRED: '页面需要人工完成验证码，请验证后重试。',
  NAV_FORBIDDEN: '目标页面拒绝访问（HTTP 403）。',
  NAV_NETWORK: '无法连接目标页面，请检查网址、网络或代理设置后重试。',
  NAV_CERTIFICATE: '目标页面的 HTTPS 证书或 TLS 连接异常。',
  OP_TIMEOUT: '浏览器操作超时，请稍后重试。',
  NAV_TIMEOUT: '浏览器导航超时，请稍后重试。',
  BROWSER_USE_FAILED: 'Browser Use 操作失败，请检查当前页面后重试。',
  NO_TAB: '当前会话没有可用的浏览器标签页，请先打开网页。',
  NO_HOST_BROWSER: '当前主机没有可用的浏览器，请安装 Chrome 或 Chromium 后重试。',
}

export function browserError(code, details = {}) {
  return Object.assign(fail(['NAV_TIMEOUT', 'OP_TIMEOUT'].includes(code) ? 504 : 409, messages[code]), { code, ...details })
}

function timeoutCode(action) {
  return action === 'navigate' ? 'NAV_TIMEOUT' : 'OP_TIMEOUT'
}

const challengeCodes = new Set(['AUTH_REQUIRED', 'CAPTCHA_REQUIRED'])

function publicUrl(value) {
  if (typeof value !== 'string' || !URL.canParse(value)) return undefined
  const url = new URL(value)
  if (['http:', 'https:'].includes(url.protocol)) return url.origin + url.pathname
}

function remoteError(error, action) {
  if (typeof error === 'object' && error && Object.hasOwn(messages, error.code)) {
    const details = {}
    const url = publicUrl(error.url)
    if (url) details.url = url
    if (challengeCodes.has(error.code) && typeof error.loginHost === 'string' &&
        /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(error.loginHost)) {
      details.loginHost = error.loginHost
    }
    return browserError(['NAV_TIMEOUT', 'OP_TIMEOUT'].includes(error.code) ? timeoutCode(action) : error.code, details)
  }
  if (typeof error === 'string') {
    const message = error.trim()
    if (/^(?:signal timed out|(?:NAV|OP)_TIMEOUT[:：])/i.test(message)) return browserError(timeoutCode(action))
    const safe = message.replace(/https?:\/\/[^\s，。；）]+/gi, '[网址]')
    if (safe.length <= 400 && /[\u3400-\u9fff]/.test(safe) &&
        !/[?=&\p{Cc}\p{Cf}]/u.test(safe) && !/cookie|token|authorization|bearer|password|凭据|密钥/i.test(safe)) {
      return fail(400, safe)
    }
  }
  return fail(400, '侧栏浏览器操作失败，请检查当前页面后重试。')
}

export const OWNER_BROWSER_INPUT = 'plugin:kode/browser-owner-input'
export const DESKTOP_BROWSER_LEASE = '__kode_desktop_background__'

export async function recordOwnerBrowserPrompt(controller, sessionId, requestId) {
  if (typeof requestId !== 'string' || !requestId || !controller.resolveAgent) return
  const { agent, error } = await controller.resolveAgent(sessionId)
  if (error) throw new Error(error.message)
  const session = agent?.session
  if (!session?.snapshotEvents || !session.header) return
  const recorded = session.snapshotEvents().some(event =>
    (event.type === OWNER_BROWSER_INPUT && event.data.inputId === requestId) ||
    (event.type === 'user/message' && event.data.source?.rpcId === requestId) ||
    (event.type === 'agent/inbox/spliced' && event.data.inserted.some(message => message.source?.rpcId === requestId)))
  if (!recorded) appendPluginRecord(session, OWNER_BROWSER_INPUT, { inputId: requestId })
}

export function installOwnerBrowserPrompt(controller) {
  const prototype = Object.getPrototypeOf(controller)
  const original = Object.getOwnPropertyDescriptor(prototype, 'prompt')
  if (typeof original?.value !== 'function') return
  const prompt = async function (request, signal) {
    if (this.ctx.invocation?.peer.principal.kind === 'owner' && request.content.length) {
      signal.throwIfAborted()
      await recordOwnerBrowserPrompt(this, request.sessionId, request.requestId)
    }
    return original.value.call(this, request, signal)
  }
  Object.defineProperty(prototype, 'prompt', { ...original, value: prompt })
  return () => {
    if (prototype.prompt === prompt) Object.defineProperty(prototype, 'prompt', original)
  }
}

export function isOwnerBrowserSession(agent, findSession) {
  const seen = new Set()
  let session = agent.session
  while (session?.header && typeof session.snapshotEvents === 'function') {
    const { id, parentSession, origin, channel, source } = session.header
    if (channel || source || session.header.isSeeded || seen.has(id ?? session)) return false
    seen.add(id ?? session)
    const events = session.snapshotEvents()
    let parent = parentSession
    for (const event of events) {
      if (event.type === 'plugin:kode/browser-external-input') return false
      if (event.type !== 'plugin:kode/bot-runtime') continue
      const recordedParent = event.data?.parent
      if (event.data?.child !== true || typeof recordedParent !== 'string' || !recordedParent.trim() ||
          (parent && parent !== recordedParent)) return false
      parent = recordedParent
    }
    const approved = new Set(events.filter(event => event.type === OWNER_BROWSER_INPUT).map(event => event.data.inputId))
    const internal = new Set(events.filter(event => event.type === 'plugin:kode/browser-internal-input').map(event => event.data.inputId))
    const inputs = events.flatMap(event => {
      if (event.type === 'user/message') return [event.data]
      if (event.type === 'agent/inbox/spliced') return event.data.inserted ?? []
      return []
    })
    let hasOwnerInput = false
    for (const input of inputs) {
      const { source, id } = input
      if (source?.kind === 'kode-session-clear' && input.content?.length === 0) continue
      if (source?.kind === 'system' && internal.has(id)) continue
      if (source?.kind === 'retry' && input.content?.length === 0 && (!source.principal || source.principal.kind === 'owner')) continue
      if (source?.kind !== 'user' || !id || (source.principal && source.principal.kind !== 'owner') ||
          Object.keys(source).some(key => !['kind', 'rpcId', 'principal', 'clientTimeZone'].includes(key)) ||
          !(approved.has(id) || approved.has(source.rpcId) || source.principal?.kind === 'owner')) return false
      hasOwnerInput = true
    }
    if (!parent) return origin === undefined && hasOwnerInput
    if (parentSession ? origin !== 'subagent' && origin !== 'side' : origin !== undefined) return false
    session = findSession(String(parent))
  }
  return false
}

export function createBrowserAgentBroker({
  pollMs = 20000, commandMs = 30000, graceMs = 3000, idleMs = 45000,
  fallbackExecutor, browserUse = runBrowserUse, isTrusted = () => false, resolveAuthRoute, logger,
} = {}) {
  const background = new Map()
  const queues = new Map()
  const lifetime = new AbortController()
  const leases = lease => lease.scope === 'background' ? background : bySession
  const bySession = new Map()
  const byClient = new Map()
  const wakeListeners = new Set()
  const authListeners = new Set()
  let closed = false

  function drop(lease) {
    if (leases(lease).get(lease.sessionId) !== lease) return
    leases(lease).delete(lease.sessionId)
    byClient.delete(lease.clientId)
    clearTimeout(lease.expiry)
    lease.waiter?.(null)
    lease.pending?.finish(fail(409, '侧栏浏览器已离开此会话。'))
  }

  function expire(lease) {
    clearTimeout(lease.expiry)
    if (!lease.waiter && !lease.pending && leases(lease).get(lease.sessionId) === lease) {
      // A renderer woken over the notification stream holds no blocking poll;
      // its periodic non-blocking poll renews the lease instead.
      lease.expiry = setTimeout(() => drop(lease), lease.wakeable ? idleMs : graceMs).unref()
    }
  }

  function wake(lease) {
    for (const fn of wakeListeners) try { fn({ sessionId: lease.sessionId, clientId: lease.clientId, ...(lease.scope === 'background' ? { scope: lease.scope } : {}) }) } catch {}
  }

  function dispatch(lease) {
    const pending = lease.pending
    if (!pending || pending.delivered) return
    if (!lease.waiter) { if (lease.wakeable) wake(lease); return }
    pending.delivered = true
    lease.waiter(pending.command)
  }

  function poll(sessionId, clientId, signal, { nonBlocking = false, scope } = {}) {
    if (closed || signal?.aborted) throw fail(503, '侧栏浏览器连接已关闭。')
    if (scope === 'background' && sessionId !== DESKTOP_BROWSER_LEASE || scope !== 'background' && sessionId === DESKTOP_BROWSER_LEASE) throw fail(400, '后台浏览器租约无效。')
    const slots = scope === 'background' ? background : bySession
    let lease = slots.get(sessionId)
    if (lease && lease.clientId !== clientId) throw fail(409, '另一个窗口正在操作此会话的侧栏浏览器。')
    if (!lease) {
      if (byClient.has(clientId)) throw fail(409, '侧栏浏览器连接已属于另一个会话。')
      if (byClient.size >= 128) throw fail(429, '侧栏浏览器连接数已达上限。')
      lease = { sessionId, clientId, scope }
      slots.set(sessionId, lease)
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

  async function call(agent, request, signal) {
    const sessionId = String(agent.id)
    const cancel = AbortSignal.any([lifetime.signal, ...(signal ? [signal] : [])])
    cancel.throwIfAborted()
    const job = (queues.get(sessionId) ?? Promise.resolve()).catch(() => {}).then(async () => {
      cancel.throwIfAborted()
      const ephemeral = !await Promise.resolve().then(() => isTrusted(agent)).catch(() => false)
      cancel.throwIfAborted()
      const foreground = ephemeral ? undefined : bySession.get(sessionId)
      const visibility = foreground ? 'foreground' : 'background'
      const lease = foreground ?? [...background.values()].find(worker => !worker.pending)
      const executor = fallbackExecutor ?? broker.fallbackExecutor
      if (!foreground) {
        const host = request.action === 'navigate' && typeof request.url === 'string' && URL.canParse(request.url)
          ? new URL(request.url).hostname : undefined
        logger?.info?.('后台浏览器操作 %o', { sessionId, action: request.action, host, ephemeral })
      }
      try {
        const result = await (lease ? commandFor(lease, request, cancel, sessionId, ephemeral) : executeFallback())
        return request.action === 'navigate' ? { ...result, visibility } : result
      } catch (error) {
        if (cancel.aborted || !challengeCodes.has(error?.code)) throw error
        const { code, url, loginHost } = remoteError(error, request.action)
        const requestedUrl = publicUrl(request.url)
        const authRequired = {
          sessionId, code, url: url ?? requestedUrl ?? null,
          requestedUrl: requestedUrl ?? null, loginHost: loginHost ?? null, ephemeral,
        }
        if (!foreground) {
          if (ephemeral === false && typeof resolveAuthRoute === 'function') {
            try {
              const route = await Promise.resolve(resolveAuthRoute(authRequired, agent))
              if (route && route.partnerRoute === true && typeof route.targetSessionId === 'string' && route.targetSessionId && route.targetSessionId !== sessionId) {
                Object.assign(authRequired, route)
                for (const sym of Object.getOwnPropertySymbols(route)) {
                  Object.defineProperty(authRequired, sym, { value: route[sym], enumerable: false })
                }
              }
            } catch {}
          }
          for (const fn of authListeners) try { fn(authRequired) } catch {}
        }
        throw browserError(code, { url: authRequired.url, loginHost, visibility, authRequired })
      }

      async function executeFallback() {
        if (!executor) throw browserError('NO_HOST_BROWSER')
        const deadline = AbortSignal.timeout(commandMs)
        const operationSignal = AbortSignal.any([cancel, deadline])
        try {
          return await new Promise((resolve, reject) => {
            const abort = () => reject(operationSignal.reason)
            operationSignal.addEventListener('abort', abort, { once: true })
            Promise.resolve().then(() => {
              operationSignal.throwIfAborted()
              return executor.execute(sessionId, request, { ephemeral, signal: operationSignal })
            }).then(resolve, reject).finally(() => operationSignal.removeEventListener('abort', abort))
          })
        } catch (error) {
          if (deadline.aborted && !cancel.aborted) throw browserError(timeoutCode(request.action))
          throw error
        }
      }
    })
    queues.set(sessionId, job)
    void job.finally(() => { if (queues.get(sessionId) === job) queues.delete(sessionId) }).catch(() => {})
    return new Promise((resolve, reject) => {
      const abort = () => reject(cancel.reason)
      cancel.addEventListener('abort', abort, { once: true })
      job.then(resolve, reject).finally(() => cancel.removeEventListener('abort', abort))
    })
  }

  function commandFor(lease, request, signal, sessionId, ephemeral) {
    clearTimeout(lease.expiry)
    return new Promise((resolve, reject) => {
      const canUseCli = !ephemeral && lease.scope !== 'background' && supportsBrowserUse(request.action)
      const operation = new AbortController()
      const command = { id: randomUUID(), request, sessionId, ...(canUseCli ? { browserUse: true } : {}), ...(lease.scope === 'background' ? { targetSessionId: sessionId, leaseSessionId: lease.sessionId } : {}), ephemeral, expiresAt: Date.now() + commandMs }
      const abort = () => finish(signal.reason)
      const timer = setTimeout(() => finish(browserError(timeoutCode(request.action))), commandMs)
      function finish(error, result) {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        operation.abort()
        lease.pending = undefined
        expire(lease)
        if (signal.aborted) reject(signal.reason)
        else if (error) reject(error)
        else resolve(result)
      }
      lease.pending = { command, finish, signal: operation.signal, delivered: false }
      signal?.addEventListener('abort', abort, { once: true })
      dispatch(lease)
    })
  }

  function result(sessionId, clientId, id, value, error, targetSessionId, scope) {
    const lease = byClient.get(clientId)
    if (lease?.sessionId !== sessionId || lease?.clientId !== clientId || !lease.pending?.delivered || lease.pending.command.id !== id) return false
    if (lease.pending.cliRunning) return false
    if ((scope !== undefined && scope !== lease.scope) ||
        (targetSessionId !== undefined && targetSessionId !== lease.pending.command.sessionId)) return false
    lease.pending.finish(error ? remoteError(error, lease.pending.command.request.action) : undefined, value)
    return true
  }

  async function useBrowserCli(sessionId, clientId, id, endpoint) {
    const lease = bySession.get(sessionId)
    const pending = lease?.pending
    if (lease?.clientId !== clientId || !pending?.delivered || pending.command.id !== id ||
        pending.command.ephemeral || pending.command.browserUse !== true || pending.cliAttempted) return undefined
    pending.cliAttempted = true
    const timeoutMs = Math.min(15000, pending.command.expiresAt - Date.now() - 3500)
    if (timeoutMs <= 0) return false
    pending.cliRunning = true
    try {
      const value = await browserUse(sessionId, pending.command.request, {
        ephemeral: false, wsUrl: endpoint?.wsUrl, targetId: endpoint?.targetId, signal: pending.signal, timeoutMs,
      })
      if (lease.pending !== pending) return true
      if (value === undefined) return false
      pending.finish(undefined, value)
    } catch (error) {
      if (lease.pending !== pending) return true
      pending.finish(remoteError(error, pending.command.request.action))
    } finally {
      pending.cliRunning = false
    }
    return true
  }

  const broker = {
    poll, call, result, useBrowserCli,
    isTrusted: agent => Promise.resolve().then(() => isTrusted(agent)).catch(() => false),
    /** `fn({ sessionId, clientId })` when a command waits for a non-blocking renderer. */
    onWake(fn) { wakeListeners.add(fn); return () => wakeListeners.delete(fn) },
    onAuthRequired(fn) { authListeners.add(fn); return () => authListeners.delete(fn) },
    release(sessionId, clientId) {
      const lease = byClient.get(clientId)
      if (lease?.sessionId === sessionId) drop(lease)
    },
    close() {
      closed = true
      lifetime.abort(fail(503, '侧栏浏览器连接已关闭。'))
      for (const lease of byClient.values()) drop(lease)
    },
  }
  return broker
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

function authResumePromptText(code, loginHost) {
  const safeHost = typeof loginHost === 'string' && LOGIN_HOST.test(loginHost) ? loginHost : ''
  const hostNote = safeHost ? `（${safeHost}）` : ''
  return code === 'CAPTCHA_REQUIRED'
    ? `我已在侧栏浏览器完成${hostNote}人工验证，请继续之前的浏览器操作。`
    : `我已在侧栏浏览器完成${hostNote}登录授权，请继续之前的浏览器操作。`
}

function sessionHasPromptId(session, requestId) {
  const events = session?.snapshotEvents?.()
  if (!Array.isArray(events)) return false
  return events.some(event =>
    (event.type === 'user/message' && event.data?.source?.rpcId === requestId) ||
    (event.type === 'agent/inbox/spliced' && Array.isArray(event.data?.inserted) && event.data.inserted.some(message => message.source?.rpcId === requestId)))
}

export function registerBrowserAgentApi(ctx, broker) {
  const resumedAuth = new Map()
  const rememberResumed = key => {
    resumedAuth.delete(key)
    resumedAuth.set(key, true)
    while (resumedAuth.size > MAX_RESUMED_AUTH_KEYS) {
      resumedAuth.delete(resumedAuth.keys().next().value)
    }
  }
  const resumingAuth = new Map()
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
      const { action, sessionId, clientId, id, result, error, nonBlocking, waitMs, scope, leaseSessionId, targetSessionId, endpoint, idempotencyKey, code, loginHost } = await readInput(req)
      if ((targetSessionId !== undefined && (typeof targetSessionId !== 'string' || !SESSION_ID.test(targetSessionId))) ||
          (leaseSessionId !== undefined && (typeof leaseSessionId !== 'string' || !SESSION_ID.test(leaseSessionId)))) {
        return send(400, { error: '侧栏浏览器租约或目标会话无效。' })
      }
      if (action === 'auth-resume') {
        const target = targetSessionId ?? sessionId
        if (typeof target !== 'string' || !SESSION_ID.test(target) || typeof idempotencyKey !== 'string' || !IDEMPOTENCY_KEY.test(idempotencyKey)) {
          return send(400, { error: '无效的授权恢复请求参数。' })
        }
        const controller = ctx.get?.('sessionController') ?? ctx.sessionController
        if (!controller?.resolveAgent || !controller?.prompt) {
          return send(503, { error: '当前主机暂不支持唤醒原任务会话，请手动打开原任务会话继续。' })
        }
        const dedupeKey = `${target}:${idempotencyKey}`
        if (resumedAuth.has(dedupeKey)) {
          return send(200, { ok: true, deduplicated: true })
        }
        const inflight = resumingAuth.get(dedupeKey)
        if (inflight) {
          await inflight
          return send(200, { ok: true, deduplicated: true })
        }
        const task = (async () => {
          const resolved = await controller.resolveAgent(target)
          if (resolved?.error || !resolved?.agent) {
            throw fail(404, resolved?.error?.message || '找不到原任务会话，请手动打开原任务会话继续。')
          }
          const { agent } = resolved
          // Fail-closed: never allow auth-resume to elevate an untrusted/ephemeral session.
          const trusted = typeof broker?.isTrusted === 'function' ? await broker.isTrusted(agent) : false
          if (trusted !== true) {
            throw fail(403, '该会话不属于可信的主机浏览器会话，无法从共享侧栏浏览器唤醒。')
          }
          if (sessionHasPromptId(agent.session, idempotencyKey)) {
            rememberResumed(dedupeKey)
            return { ok: true, deduplicated: true }
          }
          await recordOwnerBrowserPrompt(controller, target, idempotencyKey)
          const text = authResumePromptText(code, loginHost)
          const promptSignal = AbortSignal.timeout(15000)
          try {
            await controller.prompt({
              sessionId: target,
              requestId: idempotencyKey,
              mode: 'queue',
              content: [{ type: 'text', text }],
            }, promptSignal)
          } catch (promptError) {
            throw fail(promptError?.status ?? 502, '通知原任务会话失败，请重试或打开原任务会话。')
          }
          rememberResumed(dedupeKey)
          return { ok: true, deduplicated: false }
        })()
        resumingAuth.set(dedupeKey, task)
        try {
          const outcome = await task
          return send(200, outcome)
        } finally {
          if (resumingAuth.get(dedupeKey) === task) resumingAuth.delete(dedupeKey)
        }
      }
      if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId) || typeof clientId !== 'string' || !CLIENT_ID.test(clientId)) {
        return send(400, { error: '侧栏浏览器会话无效。' })
      }
      if (action === 'poll') {
        // Renderers that follow `/api/kode/notifications` ask for an immediate
        // answer and rely on `browser_agent_command` wake-ups instead of
        // parking a 20 s request on one of the page's six connections.
        if (nonBlocking === true || waitMs === 0) return send(200, broker.poll(sessionId, clientId, undefined, { nonBlocking: true, scope }))
        const lifetime = new AbortController()
        const cancel = () => lifetime.abort()
        res.once('close', cancel)
        try {
          if (res.destroyed) return
          return send(200, await broker.poll(sessionId, clientId, lifetime.signal, { scope }))
        } finally { res.removeListener('close', cancel) }
      }
      if (action === 'release') {
        broker.release(sessionId, clientId)
        return send(200, {})
      }
      if (action === 'browser-use' && typeof id === 'string' && CLIENT_ID.test(id)) {
        // The renderer and DSH must be on the same host as Electron's loopback listener.
        if (req.socket?.remoteAddress !== '127.0.0.1' && req.socket?.remoteAddress !== '::ffff:127.0.0.1' &&
            req.socket?.remoteAddress !== '::1') return send(200, { handled: false })
        const handled = scope === undefined && leaseSessionId === undefined && targetSessionId === undefined &&
          await broker.useBrowserCli(sessionId, clientId, id, endpoint)
        if (handled === undefined) return send(409, { error: '侧栏浏览器操作已结束。' })
        return send(200, { handled })
      }
      if (action === 'result' && typeof id === 'string' && CLIENT_ID.test(id)) {
        const hasResult = result !== null && typeof result === 'object' && !Array.isArray(result)
        const hasError = (typeof error === 'string' && error.length > 0) || (error && typeof error === 'object' && !Array.isArray(error) && typeof error.code === 'string')
        if (hasResult === Boolean(hasError)) return send(400, { error: '侧栏浏览器结果无效。' })
        if (!broker.result(leaseSessionId ?? sessionId, clientId, id, result, hasError ? error : undefined,
          targetSessionId ?? (leaseSessionId && sessionId !== leaseSessionId ? sessionId : undefined), scope)) return send(409, { error: '侧栏浏览器操作已结束。' })
        return send(200, {})
      }
      return send(400, { error: '不支持的侧栏浏览器操作。' })
    } catch (error) {
      return send(error.status ?? 400, { error: error.status ? error.message : '侧栏浏览器请求无效。' })
    }
  } })
}
