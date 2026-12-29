import { randomUUID } from 'node:crypto'
import { browserError } from './browser-agent-broker.js'
import { admitHostRequest } from './host-admission.js'
/** A private, sandboxed Chromium instance renders top-level pages for the sidebar. No framing headers are rewritten. */
import { spawn } from 'node:child_process'
import { access, mkdir, readFile, rm } from 'node:fs/promises'
import { constants } from 'node:fs'
import { join, delimiter } from 'node:path'
import { EventEmitter } from 'node:events'
import { homedir } from 'node:os'
import { pageOperation } from '../packages/browser/agent-page-dom.js'

const agentPageFields = new Map([
  ['snapshot', ['snapshotId']], ['click', ['ref']], ['type', ['text']], ['press', []], ['scroll', ['direction']],
])
const agentKeys = new Map([
  ['Enter', ['Enter', 13]], ['Escape', ['Escape', 27]], ['Tab', ['Tab', 9]], ['Backspace', ['Backspace', 8]],
  ['Delete', ['Delete', 46]], ['Up', ['ArrowUp', 38]], ['Down', ['ArrowDown', 40]], ['Left', ['ArrowLeft', 37]], ['Right', ['ArrowRight', 39]],
  ['Home', ['Home', 36]], ['End', ['End', 35]], ['PageUp', ['PageUp', 33]], ['PageDown', ['PageDown', 34]], ['Space', [' ', 32]],
])
const agentPageFunction = `function(request) { return (${pageOperation.toString()})(request); }`
const maxAgentScreenshot = Math.ceil(4 * 1024 * 1024 / 3) * 4
const snapshotId = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i

function exactFields(value, fields) {
  return value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => fields.includes(key))
}

function validateAgentPageTarget(expected) {
  if (!exactFields(expected, ['url', 'documentId']) || typeof expected.url !== 'string' || expected.url.length > 8192 ||
      expected.documentId !== undefined && !(Number.isFinite(expected.documentId) && expected.documentId > 0)) {
    throw new Error('侧栏浏览器页面标识无效。')
  }
  browserUrl(expected.url)
}

function validateAgentPageInput(input) {
  const fields = agentPageFields.get(input?.action)
  if (!fields || !exactFields(input, ['action', 'expected', ...fields])) throw new Error('无效的侧栏浏览器操作。')
  validateAgentPageTarget(input.expected)
  if (input.action === 'snapshot' && (typeof input.snapshotId !== 'string' || !snapshotId.test(input.snapshotId))) throw new Error('侧栏浏览器快照标识无效。')
  if (input.action === 'click' && (!exactFields(input.ref, ['index', 'identity', 'snapshotId']) || !Number.isInteger(input.ref.index) ||
      input.ref.index < 0 || input.ref.index > 99 || typeof input.ref.identity !== 'string' || !input.ref.identity ||
      input.ref.identity.length > 1500 || typeof input.ref.snapshotId !== 'string' || !snapshotId.test(input.ref.snapshotId) ||
      input.expected.documentId === undefined)) throw new Error('侧栏浏览器控件标识无效。')
  if (input.action === 'type' && (typeof input.text !== 'string' || input.text.length > 16384)) throw new Error('无效的侧栏浏览器输入。')
  if (input.action === 'scroll' && !['up', 'down'].includes(input.direction)) throw new Error('无效的侧栏浏览器滚动方向。')
}

async function runAgentPageOperation(page, call, input) {
  const { frameTree } = await call('Page.getFrameTree', {})
  const { id: frameId, loaderId } = frameTree?.frame ?? {}
  if (!frameId) throw new Error('侧栏浏览器页面暂不可用。')
  let world = page.agentWorld
  // Reuse references only within this tab and document. A reload creates a fresh world.
  if (world?.frameId !== frameId || world.loaderId !== loaderId) {
    world = { frameId, loaderId, context: call('Page.createIsolatedWorld', { frameId, worldName: 'kode-sidebar-browser-agent' }) }
    page.agentWorld = world
  }
  let evaluated
  try {
    const { executionContextId } = await world.context
    evaluated = await call('Runtime.callFunctionOn', {
      functionDeclaration: agentPageFunction, executionContextId, arguments: [{ value: input }], returnByValue: true, silent: true,
    })
  } catch (error) {
    if (page.agentWorld === world) page.agentWorld = undefined
    throw error
  }
  const { result, exceptionDetails } = evaluated
  if (exceptionDetails || !exactFields(result?.value, ['ok', 'changed', 'error', 'title', 'text', 'url', 'documentId', 'elements'])) {
    throw new Error('侧栏浏览器无法执行此操作。')
  }
  return result.value
}

export function browserUrl(value) {
  let url
  try { url = new URL(value) } catch { throw new Error('侧栏浏览器网址无效。') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('侧栏浏览器只接受不含账号密码的 HTTP(S) 地址。')
  return url.href
}
export function viewportSize(width, height) { return { width: Math.max(320, Math.min(3840, Math.round(Number(width) || 800))), height: Math.max(240, Math.min(2160, Math.round(Number(height) || 900))) } }

// CSS viewport size controls layout; the independent backing scale controls
// sharpness. Bound high-density frames rather than shrinking the CSS layout.
export function viewportPixelRatio(value, size) {
  const ratio = Math.max(1, Math.min(2, Number(value) || 1))
  return Math.min(ratio, Math.max(1, Math.sqrt(8388608 / (size.width * size.height))))
}
export function screencastOptions(page) {
  return { format: 'png', maxWidth: Math.ceil(page.size.width * page.pixelRatio), maxHeight: Math.ceil(page.size.height * page.pixelRatio), everyNthFrame: 1 }
}

class Devtools extends EventEmitter {
  constructor(socket) {
    super(); this.socket = socket; this.pending = new Map(); this.next = 0
    socket.addEventListener('message', event => {
      let data; try { data = JSON.parse(event.data) } catch { return }
      if (data.id) {
        const pending = this.pending.get(data.id)
        if (data.error) pending?.finish(new Error('浏览器拒绝执行此操作。'))
        else pending?.finish(undefined, data.result)
      } else if (data.method) this.emit('event', data)
    })
    socket.addEventListener('close', () => {
      for (const request of this.pending.values()) request.finish(new Error('侧栏浏览器连接已关闭。'))
      this.emit('closed')
    })
  }
  call(method, params = {}, sessionId, signal) {
    signal?.throwIfAborted()
    return new Promise((resolve, reject) => {
      const id = ++this.next
      const abort = () => finish(signal.reason)
      const timer = setTimeout(() => finish(new Error(`浏览器响应超时：${method}`)), 15000)
      const finish = (error, result) => {
        this.pending.delete(id)
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        if (error) reject(error)
        else resolve(result)
      }
      this.pending.set(id, { finish })
      signal?.addEventListener('abort', abort, { once: true })
      try { this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })) }
      catch (error) { finish(error) }
    })
  }
}

const loginPath = /\/(?:login|sso|oauth|authorize|passport)(?:[/.]|$)/i
const loginHost = /^(?:passport|sso|login|auth|oauth|accounts)\.|^bcp\.passport\.woa\.com$/i
const challengeProbe = `(() => {
  const visible = selector => [...document.querySelectorAll(selector)].some(node => node.getClientRects().length)
  if (visible('iframe[src*="captcha"],iframe[src*="challenges.cloudflare.com"],.g-recaptcha,.cf-turnstile,input[name*="captcha"]')) return 'CAPTCHA_REQUIRED'
  if (/登录|登入|sign[ -]?in|log[ -]?in|authenticate/i.test(document.title) && visible('input[type="password"],img[alt*="扫码"],img[alt*="登录"],canvas[id*="qrcode"],img[src*="qrcode"]')) return 'AUTH_REQUIRED'
})()`

function observeNavigation(page, method, params) {
  const nav = page.observation
  if (!nav) return
  if (method === 'Page.domContentEventFired') nav.domReady = Date.now()
  if (params.frameId !== page.frameId || params.type !== 'Document') return
  if (method === 'Network.requestWillBeSent') {
    nav.domReady = undefined
    if (params.redirectResponse && nav.redirects.length < 16) {
      const previous = URL.canParse(params.redirectResponse.url) ? new URL(params.redirectResponse.url) : undefined
      nav.redirects.push({ from: previous?.hostname, to: params.request.url })
    }
    nav.changedAt = Date.now()
    nav.status = params.redirectResponse?.status
    nav.url = params.request.url
  }
  if (method === 'Network.responseReceived') {
    nav.status = params.response.status
    nav.url = params.response.url
  }
}

export class SidebarBrowserHost {
  constructor(config = {}) {
    this.operations = new Map(); this.contextDisposals = new Map(); this.background = new Map(); this.backgroundCreating = new Set(); this.config = config; this.pages = new Map(); this.creating = new Map(); this.closed = false
    this.profile = config.browserProfileDirectory ?? join(homedir(), '.local/share/kode/sidebar-browser')
    this.sweep = setInterval(() => { for (const page of this.pages.values()) if (!this.creating.has(page.id) && !page.busy && !page.listeners.size && Date.now() - page.touched > (config.browserPageIdleMs ?? 90000)) void this.remove(page.id).catch(() => {}); void this.retryDisposals() }, config.browserSweepMs ?? 30000); this.sweep.unref()
  }
  async launch() {
    if (this.closed) throw new Error('浏览器服务正在关闭。')
    if (this.recovering) await this.recovering
    if (this.ready) return this.ready
    this.ready = (async () => {
      const candidates = [this.config.browserExecutable, ...(process.platform === 'darwin' ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium'] : (process.env.PATH ?? '').split(delimiter).flatMap(path => ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'].map(name => join(path, name))))].filter(Boolean)
      let executable
      for (const path of candidates) { try { await access(path, constants.X_OK); executable = path; break } catch {} }
      if (!executable) throw browserError('NO_HOST_BROWSER')
      if (this.closed) throw new Error('浏览器服务正在关闭。')
      await mkdir(this.profile, { recursive: true, mode: 0o700 }); await rm(join(this.profile, 'DevToolsActivePort'), { force: true })
      const child = spawn(executable, ['--headless=new', '--no-first-run', '--no-default-browser-check', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', `--user-data-dir=${this.profile}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'], detached: process.platform !== 'win32', shell: false })
      this.child = child; let failure, diagnostic = ''
      child.on('error', error => { failure = error }); child.stderr.on('data', data => { diagnostic = (diagnostic + data).slice(-2048) })
      child.once('exit', () => { if (this.child !== child) return; this.ready = undefined; this.rpc?.socket.close(); for (const page of this.pages.values()) this.publish(page, { type: 'closed' }); this.pages.clear(); this.background.clear() })
      let address
      for (let i = 0; i < 150; i++) {
        if (this.closed) throw new Error('浏览器服务正在关闭。')
        if (failure || child.exitCode !== null) throw new Error(`侧栏浏览器启动失败。${diagnostic.includes('SingletonLock') ? '独立浏览器配置正在使用中。' : '请检查浏览器安装及系统沙箱支持。'}`)
        try { const [port, path] = (await readFile(join(this.profile, 'DevToolsActivePort'), 'utf8')).trim().split('\n'); if (/^\d+$/.test(port) && path.startsWith('/devtools/browser/')) { address = `ws://127.0.0.1:${port}${path}`; break } } catch {}
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      if (!address) throw new Error('侧栏浏览器启动超时。')
      const socket = new WebSocket(address)
      await new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error('浏览器连接超时。')), 10000); socket.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true }); socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('无法连接侧栏浏览器。')) }, { once: true }) })
      const rpc = new Devtools(socket); this.rpc = rpc
      rpc.on('event', event => { void this.event(event).catch(() => {}) })
      rpc.on('closed', () => { if (!this.closed && this.rpc === rpc) void this.recover(rpc).catch(() => {}) })
      await rpc.call('Target.setDiscoverTargets', { discover: true })
      return rpc
    })().catch(error => { this.ready = undefined; this.child?.kill('SIGTERM'); throw error })
    return this.ready
  }
  publish(page, data) { for (const send of page.listeners) { try { send(data) } catch { page.listeners.delete(send) } } }
  async focus(page, rpc = this.rpc) {
    if (this.focusedPage === page && this.focusedRpc === rpc) return
    await rpc.call('Page.bringToFront', {}, page.sessionId)
    await rpc.call('Emulation.setDeviceMetricsOverride', { ...page.size, screenWidth: page.size.width, screenHeight: page.size.height, deviceScaleFactor: page.pixelRatio || 1, mobile: false }, page.sessionId)
    this.focusedPage = page; this.focusedRpc = rpc
  }
  async event(event) {
    if (event.method === 'Target.targetCreated' && event.params.targetInfo.openerId) {
      this.focusedPage = undefined
      const target = event.params.targetInfo, parent = [...this.pages.values()].find(page => page.targetId === target.openerId)
      if (parent) {
        try { this.publish(parent, { type: 'open', url: browserUrl(target.url && target.url !== 'about:blank' ? target.url : parent.popupUrl) }) } catch {}
        await this.rpc.call('Target.closeTarget', { targetId: target.targetId }).catch(() => {})
      }
      return
    }
    const page = [...this.pages.values()].find(page => page.sessionId === event.sessionId)
    if (!page) return
    const { method, params } = event
    if (page.background) observeNavigation(page, method, params)
    if (method === 'Page.screencastFrame') {
      void this.rpc.call('Page.screencastFrameAck', { sessionId: params.sessionId }, page.sessionId).catch(() => {})
      if (params.data.length > 8 * 1024 * 1024) return
      if (page.pixelRatio > 1) { this.queueCapture(page); return }
      page.frameViewport = { width: params.metadata.deviceWidth, height: params.metadata.deviceHeight, scale: params.metadata.pageScaleFactor, offsetTop: params.metadata.offsetTop }
      this.queueFrame(page, { type: 'frame', mimeType: 'image/png', data: params.data, viewport: page.frameViewport }); return
    }
    if (method === 'Page.windowOpen') page.popupUrl = params.url
    if (method === 'Page.frameNavigated' && !params.frame.parentId) page.frameId = params.frame.id
    if (method === 'Page.frameStartedLoading' && params.frameId === page.frameId) { page.state = { ...page.state, loading: true }; this.publish(page, { type: 'state', ...page.state }) }
    if (page.background) return
    if (method === 'Page.frameStoppedLoading' && params.frameId === page.frameId || method === 'Page.navigatedWithinDocument' && params.frameId === page.frameId || method === 'Page.frameNavigated' && !params.frame.parentId) await this.update(page)
  }
  async capture(page, size = page.size, call = (method, params) => this.rpc.call(method, params, page.sessionId)) {
    const metrics = await call('Page.getLayoutMetrics', {})
    const viewport = metrics.cssVisualViewport ?? metrics.visualViewport
    return call('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true, fromSurface: true, captureBeyondViewport: false, clip: { x: viewport?.pageX ?? 0, y: viewport?.pageY ?? 0, ...size, scale: 1 } })
  }
  // Chromium screencasts can remain at CSS resolution on Retina displays.
  // Use their dirty signals to request bounded, serial backing-surface captures.
  queueCapture(page) {
    page.captureRequested = true
    if (page.captureTimer || page.capturing) return
    const delay = Math.max(0, 33 - (Date.now() - (page.lastCapture ?? 0)))
    page.captureTimer = setTimeout(async () => {
      page.captureTimer = undefined
      if (this.pages.get(page.id) !== page || !page.listeners.size) return
      page.captureRequested = false; page.capturing = true; page.lastCapture = Date.now()
      const size = { ...page.size }, pixelRatio = page.pixelRatio
      try {
        const image = await this.capture(page, size)
        if (this.pages.get(page.id) === page && pixelRatio === page.pixelRatio && size.width === page.size.width && size.height === page.size.height) {
          this.publish(page, { type: 'frame', mimeType: 'image/png', data: image.data, viewport: { ...size, scale: 1, offsetTop: 0 } })
        }
      } catch { /* The control-channel recovery publishes its own close event. */ }
      finally {
        page.capturing = false
        if (page.captureRequested) this.queueCapture(page)
      }
    }, delay)
  }
  queueFrame(page, frame) {
    page.pendingFrame = frame
    if (page.frameTimer) return
    const flush = () => { page.frameTimer = undefined; const latest = page.pendingFrame; page.pendingFrame = undefined; page.lastFrame = Date.now(); if (latest && this.pages.get(page.id) === page) this.publish(page, latest) }
    const delay = Math.max(0, 70 - (Date.now() - (page.lastFrame ?? 0)))
    if (delay) page.frameTimer = setTimeout(flush, delay)
    else flush()
  }
  async update(page, call = (method, params) => this.rpc.call(method, params, page.sessionId)) {
    const navigation = page.navigation ?? 0
    const history = await call('Page.getNavigationHistory', {})
    if ((page.navigation ?? 0) !== navigation) return page.state
    const entry = history.entries[history.currentIndex]
    page.state = { url: entry?.url ?? page.state.url, title: entry?.title || entry?.url || '', loading: false, canGoBack: history.entries.slice(0, history.currentIndex).some(entry => /^https?:\/\//.test(entry.url)), canGoForward: history.entries.slice(history.currentIndex + 1).some(entry => /^https?:\/\//.test(entry.url)) }
    this.publish(page, { type: 'state', ...page.state }); return page.state
  }
  create(input) {
    if (this.creating.has(input.id)) return this.creating.get(input.id)
    const job = this.createPage(input).finally(() => this.creating.delete(input.id))
    this.creating.set(input.id, job); return job
  }
  async createPage(input) {
    if (!/^[a-zA-Z0-9_-]{16,80}$/.test(input.id ?? '')) throw new Error('无效浏览器标签页。')
    if (this.pages.has(input.id)) { const page = this.pages.get(input.id); page.touched = Date.now(); return { id: page.id, ...page.state } }
    if (this.pages.size + [...this.creating.keys()].filter(id => !this.pages.has(id)).length >= 6) throw new Error('侧栏浏览器最多同时打开 6 个网页，请先关闭不需要的标签页。')
    const url = browserUrl(input.url), size = viewportSize(input.width, input.height)
    const { signal } = input
    let rpc = await this.launch(), target, browserContextId
    signal?.throwIfAborted()
    if (this.closed) throw new Error('浏览器服务正在关闭。')
    const allocate = async () => {
      if (input.background && input.ephemeral) {
        const context = await rpc.call('Target.createBrowserContext', { disposeOnDetach: true })
        browserContextId = context.browserContextId
        if (!browserContextId) throw browserError('NO_HOST_BROWSER')
      }
      try {
        signal?.throwIfAborted()
        return await rpc.call('Target.createTarget', {
          url: 'about:blank', background: true, ...(browserContextId ? { browserContextId } : {}),
        })
      } catch (error) {
        if (browserContextId) await this.disposeContext(rpc, browserContextId)
        browserContextId = undefined
        throw error
      }
    }
    try { target = await allocate() }
    catch (error) {
      // Recover only a dead browser control channel; network/page errors never
      // restart the browser or any Agent process. Retry allocation just once.
      if (signal?.aborted || !/响应超时|连接已关闭/.test(error.message) || this.closed) throw error
      await this.recover(rpc)
      rpc = await this.launch()
      target = await allocate()
    }
    try {
      signal?.throwIfAborted()
      const attached = await rpc.call('Target.attachToTarget', { targetId: target.targetId, flatten: true }, undefined, signal)
      const page = { id: input.id, background: input.background, browserContextId, targetId: target.targetId, sessionId: attached.sessionId, size, pixelRatio: viewportPixelRatio(input.pixelRatio, size), listeners: new Set(), touched: Date.now(), state: { url, title: new URL(url).hostname, loading: true, canGoBack: false, canGoForward: false } }
      this.pages.set(page.id, page)
      await rpc.call('Page.enable', {}, page.sessionId, signal)
      await rpc.call('Emulation.setDeviceMetricsOverride', { ...size, screenWidth: size.width, screenHeight: size.height, deviceScaleFactor: page.pixelRatio, mobile: false }, page.sessionId, signal)

      await rpc.call('Network.enable', {}, page.sessionId, signal)
      if (input.background) {
        const { frameTree } = await rpc.call('Page.getFrameTree', {}, page.sessionId, signal)
        page.frameId = frameTree.frame.id
        return { id: page.id, ...page.state }
      }
      const response = await rpc.call('Page.navigate', { url }, page.sessionId)
      if (response.errorText) throw new Error('侧栏浏览器无法打开此网页。')
      return { id: page.id, ...page.state }
    } catch (error) {
      this.pages.delete(input.id)
      if (browserContextId) void this.disposeContext(rpc, browserContextId)
      else void rpc.call('Target.closeTarget', { targetId: target.targetId }).catch(() => {})
      throw error
    }
  }
  async navigateBackground(page, url, call, signal) {
    page.snapshot = undefined
    const target = new URL(browserUrl(url))
    const nav = page.observation = { url: target.href, changedAt: Date.now(), redirects: [] }
    try {
      const pending = call('Page.navigate', { url: target.href })
      let navigationError
      void pending.then(result => {
        if (result.errorText) {
          navigationError = /ERR_TIMED_OUT|ERR_CONNECTION_TIMED_OUT/.test(result.errorText) ? browserError('NAV_TIMEOUT')
            : /ERR_CERT_|ERR_SSL_/.test(result.errorText) ? browserError('NAV_CERTIFICATE')
              : browserError('NAV_NETWORK')
        }
      }, error => { navigationError = error })
      while (true) {
        signal.throwIfAborted()
        const current = URL.canParse(nav.url) ? new URL(nav.url) : target
        const authError = () => browserError('AUTH_REQUIRED', {
          url: target.origin + target.pathname, loginHost: current.hostname,
        })
        if ([401, 407].includes(nav.status)) throw authError()
        const redirectedToIdp = nav.redirects.some(({ from, to }) => {
          if (!URL.canParse(to)) return false
          const destination = new URL(to)
          return from !== destination.hostname && (loginHost.test(destination.hostname) || loginPath.test(destination.pathname))
        })
        const hasCallback = [...current.searchParams.keys()].some(key => /redirect|return|callback|continue|service/i.test(key))
        if (redirectedToIdp || (loginPath.test(current.pathname) && hasCallback)) throw authError()
        if (navigationError) {
          if (nav.status === 403) throw browserError('NAV_FORBIDDEN')
          throw navigationError
        }
        if (nav.domReady && Date.now() - Math.max(nav.domReady, nav.changedAt) >= 1500) {
          const changedAt = nav.changedAt
          const { result } = await call('Runtime.evaluate', { expression: challengeProbe, returnByValue: true })
          signal.throwIfAborted()
          if (changedAt !== nav.changedAt) continue
          if (result?.value === 'AUTH_REQUIRED') throw authError()
          if (result?.value === 'CAPTCHA_REQUIRED') throw browserError('CAPTCHA_REQUIRED')
          if (nav.status === 403) throw browserError('NAV_FORBIDDEN')
          await this.update(page, call)
          signal.throwIfAborted()
          if (changedAt !== nav.changedAt) continue
          return { url: page.state.url, title: page.state.title }
        }
        await new Promise(resolve => setTimeout(resolve, 50))
      }
    } catch (error) {
      if (!signal.aborted) void call('Page.stopLoading', {}).catch(() => {})
      throw error
    } finally {
      page.observation = undefined
    }
  }
  execute(sessionId, request, options) {
    const pending = this.operations.get(sessionId) ?? Promise.resolve()
    const job = pending.catch(() => {}).then(() => this.executeBackground(sessionId, request, options))
    this.operations.set(sessionId, job)
    void job.finally(() => {
      if (this.operations.get(sessionId) === job) this.operations.delete(sessionId)
    }).catch(() => {})
    return job
  }
  async executeBackground(sessionId, request, { ephemeral, signal }) {
    signal.throwIfAborted()
    let id = this.background.get(sessionId)
    let page = this.pages.get(id)
    try {
      if (page && Boolean(page.browserContextId) !== ephemeral) {
        void this.remove(id)
        page = undefined
      }
      if (!page && request.action === 'navigate') {
        id = randomUUID()
        this.backgroundCreating.add(id)
        try { await this.create({ id, url: request.url, background: true, ephemeral, signal }) }
        finally { this.backgroundCreating.delete(id) }
        page = this.pages.get(id)
        this.background.set(sessionId, id)
      }
      signal.throwIfAborted()
      if (!page) throw browserError('NO_TAB')
      page.busy = true
      const rpc = this.rpc
      const call = (method, params) => {
        signal.throwIfAborted()
        return rpc.call(method, params, page.sessionId, signal)
      }
      if (request.action === 'navigate') {
        page.challenge = undefined
        return await this.navigateBackground(page, request.url, call, signal)
      }
      if (page.challenge) throw page.challenge
      const { frameTree } = await call('Page.getFrameTree', {})
      const expected = { url: frameTree.frame.url }
      if (request.action === 'click') {
        const ref = page.snapshot?.refs.get(request.ref)
        if (!ref || page.snapshot.url !== expected.url) throw browserError('NO_TAB')
        expected.documentId = page.snapshot.documentId
        return await this.backgroundPageOperation(page, call, { action: 'click', expected, ref })
      }
      if (request.action === 'snapshot') {
        const snapshotId = randomUUID()
        const result = await this.backgroundPageOperation(page, call, { action: 'snapshot', expected, snapshotId })
        const refs = new Map()
        const elements = result.elements.map(({ identity, label, role }, index) => {
          const ref = randomUUID()
          refs.set(ref, { index, identity, snapshotId })
          return { ref, label, role }
        })
        page.snapshot = { refs, documentId: result.documentId, url: result.url }
        return { url: result.url, title: result.title, text: result.text, elements }
      }
      const focus = async () => {}
      if (request.action === 'screenshot') return await this.agentAction({ action: 'agent', id, kind: 'screenshot', expected }, page, call, focus)
      if (request.action === 'press') {
        const keyCode = request.key.replace(/^Arrow/, '')
        const pressed = await this.agentAction({ action: 'agent', id, kind: 'key', expected, keyCode, phase: 'keyDown' }, page, call, focus)
        if (!pressed.ok) throw browserError('NO_TAB')
        return await this.agentAction({ action: 'agent', id, kind: 'key', expected, keyCode, phase: 'keyUp' }, page, call, focus)
      }
      const input = request.action === 'type' ? { text: request.text } : { direction: request.direction }
      return await this.backgroundPageOperation(page, call, { action: request.action, expected, ...input })
    } catch (error) {
      if (page && ['AUTH_REQUIRED', 'CAPTCHA_REQUIRED'].includes(error.code)) page.challenge = error
      if (signal.aborted || error.code || /[\u3400-\u9fff]/.test(error.message)) throw error
      throw new Error('后台浏览器操作失败，请检查当前页面后重试。')
    } finally {
      if (page) {
        page.busy = false
        page.touched = Date.now()
        if (signal.aborted) void this.remove(id)
      }
    }
  }
  async backgroundPageOperation(page, call, input) {
    validateAgentPageInput(input)
    const result = await runAgentPageOperation(page, call, input)
    if (result.changed) throw new Error('页面已变化，请重新获取浏览器快照。')
    if (result.error) throw new Error('当前页面无法执行此操作。')
    return result
  }
  async subscribe(id, send) {
    const page = this.pages.get(id); if (!page) throw Object.assign(new Error('浏览器标签页已回收，正在恢复。'), { code: 'BROWSER_TAB_GONE' })
    const rpc = this.rpc
    if (!rpc) throw Object.assign(new Error('浏览器连接已关闭，正在恢复。'), { code: 'BROWSER_TAB_GONE' })
    page.touched = Date.now(); page.listeners.add(send); send({ type: 'state', ...page.state })
    try {
      await this.focus(page, rpc)
      await rpc.call('Page.startScreencast', screencastOptions(page), page.sessionId)
      const image = await this.capture(page)
      send({ type: 'frame', mimeType: 'image/png', data: image.data, viewport: { ...page.size, scale: 1, offsetTop: 0 } })
    } catch (error) { page.listeners.delete(send); throw error }
    return () => { page.listeners.delete(send); if (!page.listeners.size) { void rpc.call('Page.stopScreencast', {}, page.sessionId).catch(() => {}) } }
  }
  async action(input) {
    const page = this.pages.get(input.id); if (!page) throw Object.assign(new Error('浏览器标签页已回收，正在恢复。'), { code: 'BROWSER_TAB_GONE' })
    page.touched = Date.now()
    const rpc = this.rpc
    if (!rpc) throw Object.assign(new Error('浏览器连接已关闭，正在恢复。'), { code: 'BROWSER_TAB_GONE' })
    const call = (method, params) => rpc.call(method, params, page.sessionId)
    const focus = () => this.focus(page, rpc)
    if (input.action === 'heartbeat') return {}
    if (input.action === 'agent') return this.agentAction(input, page, call, focus)
    if (input.action === 'navigate') { const url = browserUrl(input.url); page.navigation = (page.navigation ?? 0) + 1; page.state = { ...page.state, url, loading: true }; this.publish(page, { type: 'state', ...page.state }); const response = await call('Page.navigate', { url }); if (response.errorText) throw new Error('侧栏浏览器无法打开此网页。'); return {} }
    if (input.action === 'reload') { await call('Page.reload', {}); return {} }
    if (input.action === 'back' || input.action === 'forward') { const h = await call('Page.getNavigationHistory', {}), direction = input.action === 'back' ? -1 : 1; let next = h.currentIndex + direction; while (h.entries[next] && !/^https?:\/\//.test(h.entries[next].url)) next += direction; if (h.entries[next]) await call('Page.navigateToHistoryEntry', { entryId: h.entries[next].id }); return {} }
    if (input.action === 'resize') { page.size = viewportSize(input.width, input.height); page.pixelRatio = viewportPixelRatio(input.pixelRatio, page.size); await call('Emulation.setDeviceMetricsOverride', { ...page.size, screenWidth: page.size.width, screenHeight: page.size.height, deviceScaleFactor: page.pixelRatio, mobile: false }); if (page.listeners.size) { await call('Page.stopScreencast', {}); await call('Page.startScreencast', screencastOptions(page)) }; return {} }
    if (input.action === 'selection') {
      const result = await call('Runtime.evaluate', { expression: `(() => { const e = document.activeElement; if (e && (e.tagName === 'TEXTAREA' || e.tagName === 'INPUT') && e.type !== 'password' && Number.isInteger(e.selectionStart)) return e.value.slice(e.selectionStart, e.selectionEnd); return String(window.getSelection() || ''); })()`, returnByValue: true });
      return { text: typeof result.result?.value === 'string' ? result.result.value.slice(0, 1048576) : '' }
    }
    if (input.action === 'text') { await focus(); if (typeof input.text !== 'string' || input.text.length > 65536) throw new Error('输入过长。'); await call('Input.insertText', { text: input.text }); return {} }
    if (input.action === 'key') {
      if (!['keyDown', 'keyUp'].includes(input.type) || typeof input.key !== 'string' || input.key.length > 64 || typeof input.code !== 'string' || input.code.length > 64) throw new Error('无效键盘输入。')
      if (input.type === 'keyDown') await focus()
      await call('Input.dispatchKeyEvent', { type: input.type === 'keyDown' && !input.text ? 'rawKeyDown' : input.type, key: input.key, code: input.code, modifiers: Number(input.modifiers) & 15, windowsVirtualKeyCode: Number(input.keyCode) || 0, ...(input.type === 'keyDown' && (Number(input.modifiers) & 6) && input.key.toLowerCase() === 'a' ? { commands: ['selectAll'] } : {}), ...(typeof input.text === 'string' && input.text.length < 8 ? { text: input.text } : {}) });
      if (input.type === 'keyDown' && (Number(input.modifiers) & 6) && input.key.toLowerCase() === 'a') await call('Runtime.evaluate', { expression: `(() => { const e = document.activeElement; if (e && (e.tagName === 'INPUT' || e.tagName === 'TEXTAREA') && typeof e.select === 'function') e.select(); })()` })
      return {}
    }
    if (input.action === 'pointer') {
      if (!['mousePressed', 'mouseReleased', 'mouseMoved', 'mouseWheel'].includes(input.type)) throw new Error('无效指针输入。')
      const x = Math.max(0, Math.min(page.size.width, Number(input.x) || 0)), y = Math.max(0, Math.min(page.size.height, Number(input.y) || 0))
      if (input.type === 'mousePressed') await focus()
      await call('Input.dispatchMouseEvent', { type: input.type, x, y, button: ['left', 'right', 'middle'].includes(input.button) ? input.button : 'none', buttons: Number(input.buttons) & 7, clickCount: input.type === 'mousePressed' || input.type === 'mouseReleased' ? Math.min(3, Math.max(1, Number(input.clickCount) || 1)) : 0, ...(input.type === 'mouseWheel' ? { deltaX: Math.max(-10000, Math.min(10000, Number(input.deltaX) || 0)), deltaY: Math.max(-10000, Math.min(10000, Number(input.deltaY) || 0)) } : {}) }); return {}
    }
    throw new Error('未知浏览器操作。')
  }
  async agentAction(input, page, call, focus) {
    if (input.kind === 'page' && exactFields(input, ['action', 'id', 'kind', 'input'])) {
      validateAgentPageInput(input.input)
      return runAgentPageOperation(page, call, input.input)
    }
    const screenshot = input.kind === 'screenshot' && exactFields(input, ['action', 'id', 'kind', 'expected'])
    const key = input.kind === 'key' && exactFields(input, ['action', 'id', 'kind', 'expected', 'keyCode', 'phase']) && agentKeys.get(input.keyCode)
    if (!screenshot && (!key || !['keyDown', 'keyUp'].includes(input.phase))) throw new Error('无效的侧栏浏览器操作。')
    validateAgentPageTarget(input.expected)
    if (key && input.phase === 'keyDown') await focus()
    const verify = () => runAgentPageOperation(page, call, { action: 'press', expected: input.expected })
    const before = await verify()
    if (!before.ok) return key && input.phase === 'keyUp' && before.changed ? { ok: true } : before
    if (screenshot) {
      const world = page.agentWorld
      const { data } = await this.capture(page, page.size, call)
      const after = await verify()
      if (!after.ok) return after
      if (page.agentWorld !== world) return { changed: true }
      if (typeof data !== 'string' || data.length > maxAgentScreenshot) throw new Error('侧栏浏览器截图过大。')
      return { data, mimeType: 'image/png' }
    }
    const [keyName, windowsVirtualKeyCode] = key
    await call('Input.dispatchKeyEvent', {
      type: input.phase === 'keyDown' ? 'rawKeyDown' : 'keyUp', key: keyName,
      code: input.keyCode === 'Space' ? 'Space' : keyName, windowsVirtualKeyCode,
    })
    return { ok: true }
  }
  async recover(rpc) {
    if (this.recovering) return this.recovering
    if (rpc !== this.rpc) return
    this.recovering = (async () => {
      const child = this.child
      this.ready = undefined; this.rpc = undefined; this.child = undefined
      for (const page of this.pages.values()) this.publish(page, { type: 'closed' })
      this.pages.clear(); this.background.clear(); rpc.socket.close()
      if (child?.exitCode === null) {
        await new Promise(resolve => {
          const timer = setTimeout(() => { child.kill('SIGKILL') }, 3000)
          child.once('exit', () => { clearTimeout(timer); resolve() })
          child.kill('SIGTERM')
        })
      }
    })().finally(() => { this.recovering = undefined })
    return this.recovering
  }
  async disposeContext(rpc, browserContextId) {
    if (!rpc || this.contextDisposals.has(browserContextId)) return
    this.contextDisposals.set(browserContextId, { rpc, pending: true })
    try {
      await rpc.call('Target.disposeBrowserContext', { browserContextId }, undefined, AbortSignal.timeout(1000))
      this.contextDisposals.delete(browserContextId)
    } catch {
      this.contextDisposals.set(browserContextId, { rpc, pending: false })
    }
  }
  async retryDisposals() {
    await Promise.all([...this.contextDisposals].map(([id, entry]) => {
      if (entry.pending) return
      this.contextDisposals.delete(id)
      if (entry.rpc === this.rpc) return this.disposeContext(entry.rpc, id)
    }))
  }
  async remove(id) {
    const page = this.pages.get(id); if (!page) return; clearTimeout(page.frameTimer); clearTimeout(page.captureTimer); this.pages.delete(id); this.publish(page, { type: 'closed' }); const rpc = this.rpc
    for (const [sessionId, tabId] of this.background) if (tabId === id) this.background.delete(sessionId)
    if (page.browserContextId) await this.disposeContext(rpc, page.browserContextId)
    else await rpc?.call('Target.closeTarget', { targetId: page.targetId }).catch(() => {})
  }
  async close() { this.closed = true; clearInterval(this.sweep); await this.recovering; await this.ready?.catch(() => {}); await Promise.allSettled([...this.creating.values()]); await Promise.allSettled([...this.pages.keys()].map(id => this.remove(id))); await this.retryDisposals(); await this.rpc?.call('Browser.close').catch(() => {}); this.rpc?.socket.close(); if (this.child?.exitCode === null) this.child.kill('SIGTERM') }
}

export function registerBrowserApi(ctx, config = {}) {
  const host = new SidebarBrowserHost(config), responses = new Set()
  const dispose = ctx.webServer.register({ kind: 'exact', path: '/api/kode/browser', handler: async (req, res, peer) => {
    const send = (status, value) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)) }
    const admitted = admitHostRequest(ctx, req, peer)
    if ('rejection' in admitted || admitted.peer.principal.kind !== 'owner') return send(403, { error: '需要主机所有者权限。' })
    try {
      if (req.method === 'GET') {
        const id = new URL(req.url, 'http://localhost').searchParams.get('stream')
        if (!id || !host.pages.has(id) || host.pages.get(id).background) return send(404, { error: '浏览器标签页不可用。' })
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store, no-transform', 'x-accel-buffering': 'no' }); responses.add(res)
        let release, closed = false
        const heartbeat = setInterval(() => { if (!closed && !res.writableEnded && !res.destroyed) { res.write(': heartbeat\n\n'); res.flush?.() } }, 15000)
        res.on('close', () => { closed = true; clearInterval(heartbeat); responses.delete(res); release?.() })
        release = await host.subscribe(id, event => { if (closed || res.writableEnded || res.destroyed) return; if (res.writableLength > 2 * 1024 * 1024) { res.end(); return; } res.write(`data: ${JSON.stringify(event)}\n\n`); res.flush?.(); if (event.type === 'closed') res.end() })
        if (closed) release(); return
      }
      if (req.method !== 'POST' || !(req.headers['content-type'] ?? '').startsWith('application/json')) return send(405, { error: '仅支持 JSON POST。' })
      let body = ''; for await (const part of req) { body += part; if (Buffer.byteLength(body) > 128 * 1024) throw new Error('浏览器请求过大。') }
      const input = JSON.parse(body)
      if (host.backgroundCreating.has(input.id) || host.pages.get(input.id)?.background) return send(404, { error: '浏览器标签页不可用。' })
      send(200, input.action === 'create' ? await host.create({ ...input, background: false, ephemeral: false }) : input.action === 'close' ? (await host.remove(input.id), {}) : await host.action(input))
    } catch (error) { if (!res.headersSent) send(error.code === 'BROWSER_TAB_GONE' ? 404 : 400, { error: /[\u3400-\u9fff]/.test(error.message) ? error.message : '侧栏浏览器请求失败。', ...(error.code ? { code: error.code } : {}) }); else res.end() }
  } })
  if (config.browserAgent) config.browserAgent.fallbackExecutor = host
  return async () => { if (config.browserAgent?.fallbackExecutor === host) config.browserAgent.fallbackExecutor = undefined; dispose(); for (const res of responses) res.end(); await host.close() }
}
