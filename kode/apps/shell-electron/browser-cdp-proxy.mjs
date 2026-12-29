import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { WebSocket, WebSocketServer } from 'ws'

const LOOPBACK = '127.0.0.1'
const IDLE_MS = 120_000
const MAX_BUFFER = 16 * 1024 * 1024
const PAGE_METHODS = new Set([
  'Page.enable', 'Page.disable', 'Page.navigate', 'Page.reload', 'Page.stopLoading',
  'Page.getFrameTree', 'Page.getLayoutMetrics', 'Page.captureScreenshot',
  'Page.handleJavaScriptDialog', 'Page.setLifecycleEventsEnabled',
  'DOM.enable', 'DOM.disable', 'DOM.getDocument', 'DOM.describeNode',
  'DOM.querySelector', 'DOM.querySelectorAll', 'DOM.resolveNode',
  'DOM.getBoxModel', 'DOM.getContentQuads', 'DOM.scrollIntoViewIfNeeded',
  'Runtime.enable', 'Runtime.disable', 'Runtime.evaluate', 'Runtime.callFunctionOn',
  'Runtime.getProperties', 'Runtime.releaseObject', 'Runtime.releaseObjectGroup',
  'Network.enable', 'Network.disable',
  'Input.dispatchMouseEvent', 'Input.dispatchKeyEvent', 'Input.insertText',
  'Accessibility.enable', 'Accessibility.disable', 'Accessibility.getFullAXTree',
  'Accessibility.getPartialAXTree',
])

export async function startBrowserCdpProxy(contents, { validateUrl, idleMs = IDLE_MS, onStop }) {
  const debug = contents.debugger
  const targetId = randomUUID()
  const path = '/' + randomBytes(32).toString('hex')
  const expected = Buffer.from(path)
  const server = createServer((_request, response) => response.writeHead(404).end())
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 })
  const sockets = new Set()
  let client
  let sessionId
  let timer
  let stopped = false
  let attached = false
  let consumed = false
  let pending = 0
  let discover = false

  function stop() {
    if (stopped) return
    stopped = true
    clearTimeout(timer)
    contents.removeListener('destroyed', stop)
    contents.removeListener('did-navigate', publishTarget)
    contents.removeListener('did-navigate-in-page', publishTarget)
    contents.removeListener('will-frame-navigate', guardFrame)
    contents.removeListener('will-redirect', guardFrame)
    debug.removeListener('detach', onDetach)
    debug.removeListener('message', onMessage)
    if (attached && !contents.isDestroyed()) {
      try { debug.detach() } catch {}
    }
    client?.terminate()
    wss.close()
    server.close()
    for (const socket of sockets) socket.destroy()
    onStop?.()
  }

  function onDetach() {
    attached = false
    stop()
  }

  function touch() {
    clearTimeout(timer)
    timer = setTimeout(stop, idleMs)
    timer.unref()
  }

  function guardFrame(event, url) {
    try {
      const raw = event.url ?? url
      if (event.isMainFrame === false) {
        const parsed = new URL(raw)
        if (parsed.protocol === 'data:' ||
            (parsed.protocol === 'about:' && ['blank', 'srcdoc'].includes(parsed.pathname))) return
        if (parsed.protocol === 'blob:') {
          if (parsed.pathname === 'null' || parsed.pathname.startsWith('null/')) return
          validateUrl(parsed.pathname)
          return
        }
      }
      validateUrl(raw)
    } catch { event.preventDefault() }
  }

  function send(message) {
    if (client?.readyState !== WebSocket.OPEN) return
    if (client.bufferedAmount > MAX_BUFFER) return stop()
    client.send(JSON.stringify(message))
  }

  function onMessage(_event, method, params, nestedSession) {
    if (sessionId && !nestedSession && PAGE_METHODS.has(method.split('.')[0] + '.enable')) {
      send({ method, params, sessionId })
    }
  }

  function targetInfo() {
    const url = contents.getURL()
    return { targetId, type: 'page', title: contents.getTitle(), url, attached: Boolean(sessionId), canAccessOpener: false }
  }

  function publishTarget(event) {
    if (discover && event?.isMainFrame !== false) {
      send({ method: 'Target.targetInfoChanged', params: { targetInfo: targetInfo() } })
    }
  }

  async function dispatch(method, params, route) {
    if (route !== undefined) {
      if (!sessionId || route !== sessionId) throw new Error('Unknown session')
      // The harness requests auto-attach as part of domain setup.
      if (method === 'Target.setAutoAttach') return {}
      if (!PAGE_METHODS.has(method)) throw new Error('Method unavailable on scoped page')
      if (method === 'Page.navigate') {
        params = { url: validateUrl(params.url) }
      } else if (method === 'Page.reload') {
        validateUrl(contents.getURL())
        params = {}
      }
      return debug.sendCommand(method, params)
    }

    if (params.targetId !== undefined && params.targetId !== targetId) throw new Error('Unknown target')
    switch (method) {
      case 'Target.getTargets':
        return { targetInfos: [targetInfo()] }
      case 'Target.getTargetInfo':
        return { targetInfo: targetInfo() }
      case 'Target.getBrowserContexts':
        return { browserContextIds: [] }
      case 'Target.setDiscoverTargets':
        if (!discover && params.discover === true) send({ method: 'Target.targetCreated', params: { targetInfo: targetInfo() } })
        discover = params.discover === true
        return {}
      case 'Target.attachToTarget':
        if (params.targetId !== targetId || params.flatten !== true) throw new Error('Expected scoped target and flatten=true')
        sessionId ??= randomUUID()
        return { sessionId }
      case 'Target.detachFromTarget':
        if (!sessionId || params.sessionId !== sessionId) throw new Error('Unknown session')
        send({ method: 'Target.detachedFromTarget', params: { sessionId, targetId } })
        sessionId = undefined
        return {}
      case 'Target.activateTarget':
        if (params.targetId !== targetId) throw new Error('Unknown target')
        contents.focus()
        return {}
      case 'Browser.getVersion':
        return debug.sendCommand(method)
      case 'Target.createTarget':
        validateUrl(params.url)
        throw new Error('Use the existing scoped target')
      default:
        throw new Error('Method unavailable on scoped browser')
    }
  }

  async function onRequest(data, binary) {
    if (binary || pending >= 32) return stop()
    let request
    try { request = JSON.parse(data.toString()) } catch { return stop() }
    if (!Number.isSafeInteger(request?.id) || typeof request.method !== 'string') return stop()
    const { id, method, sessionId: route, params = {} } = request
    const envelope = route === undefined ? { id } : { id, sessionId: route }
    touch()
    pending++
    try {
      if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error('Invalid params')
      const result = await dispatch(method, params, route)
      send({ ...envelope, result })
    } catch (error) {
      send({ ...envelope, error: { code: -32000, message: error.message } })
    } finally {
      pending--
    }
  }

  server.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  server.on('upgrade', (request, socket, head) => {
    const supplied = Buffer.from(request.url ?? '')
    if (stopped || consumed || socket.remoteAddress !== LOOPBACK || request.headers.origin !== undefined ||
        supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      return
    }
    wss.handleUpgrade(request, socket, head, ws => {
      consumed = true
      client = ws
      ws.once('close', stop)
      ws.on('error', stop)
      ws.on('message', onRequest)
      touch()
    })
  })

  try {
    const currentUrl = contents.getURL()
    if (currentUrl !== '' && currentUrl !== 'about:blank') validateUrl(currentUrl)
    debug.attach('1.3')
    attached = true
    debug.on('detach', onDetach)
    debug.on('message', onMessage)
    contents.once('destroyed', stop)
    contents.on('did-navigate', publishTarget)
    contents.on('did-navigate-in-page', publishTarget)
    contents.on('will-frame-navigate', guardFrame)
    contents.on('will-redirect', guardFrame)
    await new Promise((resolve, reject) => {
      server.on('error', reject)
      server.once('close', () => reject(new Error('CDP proxy closed')))
      server.listen(0, LOOPBACK, resolve)
    })
    if (stopped) throw new Error('CDP proxy closed')
    touch()
    return {
      get endpoint() {
        return stopped || consumed ? null : { wsUrl: 'ws://' + LOOPBACK + ':' + server.address().port + path, targetId }
      },
      stop,
    }
  } catch (error) {
    stop()
    throw error
  }
}
