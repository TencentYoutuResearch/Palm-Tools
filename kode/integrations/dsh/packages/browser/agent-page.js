/** The agent borrows the already-mounted sidebar page and its existing browser provider,
 * and on desktop Electron also maintains a host-level background worker lease routing
 * non-foreground sessions to Electron offscreen WebContentsView instances. */
import { pageOperation } from './agent-page-dom.js'

const endpoint = '/api/kode/browser-agent'
const BACKGROUND_WORKER_SESSION_ID = '__kode_desktop_background__'
const SESSION_ID_RE = /^[\w-]{1,160}$/
const captureLimit = Math.ceil(4 * 1024 * 1024 / 3) * 4
const keyCodes = {
  Enter: 'Enter', Escape: 'Escape', Tab: 'Tab', Backspace: 'Backspace',
  ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
}
const STAGE_LABELS = {
  navigate: '页面导航',
  snapshot: '获取页面快照',
  click: '点击页面控件',
  type: '输入页面文本',
  press: '发送键盘按键',
  scroll: '滚动页面',
  screenshot: '截取页面画面',
  browser: '浏览器操作',
}
const STRUCTURED_CODE_RE = /^(?:AUTH_REQUIRED|CAPTCHA_REQUIRED|NAV_TIMEOUT|NO_TAB|NO_HOST_BROWSER|INVALID_URL|FORBIDDEN_ORIGIN)/

function stageLabel(stage) {
  return STAGE_LABELS[stage] ?? '浏览器操作'
}

function stripElectronIpcPrefix(message) {
  return String(message ?? '').replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '').trim()
}

function isTimeoutLike(error, message) {
  return error?.name === 'TimeoutError' || /signal timed out|timed?\s*out/i.test(message)
}

function isAbortLike(error, message) {
  return error?.name === 'AbortError' || /\babort(?:ed)?\b/i.test(message)
}

function formatBrowserError(error, { stage = 'browser', url = '' } = {}) {
  const raw = stripElectronIpcPrefix(error?.message ?? '')
  const code = typeof error?.code === 'string' ? error.code : ''
  const urlSuffix = url ? `（当前地址：${url}）` : ''
  if (STRUCTURED_CODE_RE.test(raw)) return raw.slice(0, 400)
  if (isTimeoutLike(error, raw)) {
    return `NAV_TIMEOUT：${stageLabel(stage)}超时${urlSuffix}，页面加载过慢或等待认证响应，请检查网络或手动打开页面后重试。`.slice(0, 400)
  }
  if (isAbortLike(error, raw)) {
    return `NAV_TIMEOUT：${stageLabel(stage)}已中断或超时${urlSuffix}，请重试。`.slice(0, 400)
  }
  if (code && STRUCTURED_CODE_RE.test(code)) {
    return `${code}：${raw || `${stageLabel(stage)}失败`}${urlSuffix}`.slice(0, 400)
  }
  if (raw && /[\u4e00-\u9fff]/.test(raw)) {
    return raw.slice(0, 400)
  }
  return `侧栏浏览器${stageLabel(stage)}未能完成${urlSuffix}，请稍后重试。`.slice(0, 400)
}

function computeStepTimeoutMs(expiresAt) {
  return Math.min(20000, Math.max(1500, expiresAt - Date.now() - 1500))
}

function wait(ms, signal) {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(); return }
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve() }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}

async function until(read, signal) {
  while (!signal.aborted) {
    const value = read()
    if (value) return value
    await wait(60, signal)
  }
  signal.throwIfAborted()
}

function raceWithSignal(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve(promise).then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value) },
      error => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

function pageUrl(element) {
  const url = element.getURL()
  if (!URL.canParse(url) || !['http:', 'https:'].includes(new URL(url).protocol)) {
    throw new Error('NO_TAB：当前会话尚未打开有效的 HTTP(S) 页面，请先调用 navigate 访问目标网址。')
  }
  return url
}

function activeTab(sidebar, sessionId) {
  if (sidebar.commandTarget?.(null)?.sessionId !== sessionId) {
    throw new Error('侧栏当前已切换至其他会话，请重新操作。')
  }
  return sidebar.active?.()
}

function findSessionBrowserTab(sidebar, pages, selection) {
  const active = activeTab(sidebar, selection.sessionId)
  if (active?.kind === 'browser') return active
  const sessionPages = pages.get(selection.sessionId)
  const tabsInSession = typeof sidebar.tabsIn === 'function' ? sidebar.tabsIn(selection.sessionId) : undefined
  if (Array.isArray(tabsInSession)) {
    const mountedMatch = tabsInSession.find(tab => tab?.kind === 'browser' && sessionPages?.get(tab.id)?.host === selection.host)
    if (mountedMatch) return mountedMatch
    const anyBrowser = tabsInSession.find(tab => tab?.kind === 'browser')
    if (anyBrowser) return anyBrowser
  }
  if (sessionPages) {
    for (const [id, entry] of sessionPages.entries()) {
      if (entry?.host === selection.host) return { id, kind: 'browser' }
    }
  }
  const openTabs = sidebar.openTabs?.getSnapshot?.()
  if (Array.isArray(openTabs)) {
    const openMatch = openTabs.find(tab => tab?.sessionId === selection.sessionId && tab?.kind === 'browser' && tab?.tabId)
    if (openMatch) return { id: openMatch.tabId, kind: 'browser' }
  }
  return undefined
}

function ensureExpanded(sidebar) {
  if (typeof sidebar.isExpanded === 'function' && !sidebar.isExpanded()) {
    sidebar.toggleExpanded?.()
    return true
  }
  return false
}

function guestFor(page) {
  const { frame } = page
  if (frame.agent) {
    return {
      key: page,
      live: () => frame.agentReady,
      loading: () => {
        const state = frame.getSnapshot()
        if (state?.navState) return !state.navState.domReady && Boolean(state.loading)
        return Boolean(state?.loading)
      },
      url: () => frame.getSnapshot().target?.url,
      authSignal: () => frame.getSnapshot()?.navState?.authSignal ?? null,
      evaluate: input => frame.agent('page', { input }),
      screenshot: expected => frame.agent('screenshot', { expected }),
      press: (keyCode, phase, expected) => frame.agent('key', { keyCode, phase, expected }),
    }
  }
  const element = frame.element
  if (!frame.ready || !element?.isConnected) return
  return {
    key: element,
    live: () => frame.element === element && element.isConnected,
    loading: () => element.isLoading(),
    url: () => pageUrl(element),
    authSignal: () => null,
    evaluate: input => element.executeJavaScript(`(${pageOperation.toString()})(${JSON.stringify(input)})`, false),
    async screenshot() {
      const image = await element.capturePage()
      const prefix = 'data:image/png;base64,', uri = image.toDataURL()
      return { data: uri.startsWith(prefix) ? uri.slice(prefix.length) : '', mimeType: 'image/png' }
    },
    press: (keyCode, phase) => element.sendInputEvent({ type: phase, keyCode }),
  }
}

function validateNavigateUrl(rawUrl, parseAddress) {
  const raw = typeof rawUrl === 'string' && rawUrl.length <= 8192 && URL.canParse(rawUrl) ? new URL(rawUrl) : undefined
  if (!raw || !['http:', 'https:'].includes(raw.protocol) || raw.username || raw.password) {
    throw new Error('侧栏浏览器仅支持不含账号密码的 HTTP(S) 网址。')
  }
  const origin = typeof globalThis.location?.origin === 'string' ? globalThis.location.origin : undefined
  const target = parseAddress ? parseAddress(raw.href, origin) : { ok: true, target: { kind: raw.protocol === 'https:' ? 'https' : 'http', url: raw.href, title: raw.hostname } }
  if (!target?.ok) {
    throw new Error('该网址无法在侧栏浏览器中访问（不支持访问 DSH 自身地址或受限协议）。')
  }
  return target.target ?? { kind: raw.protocol === 'https:' ? 'https' : 'http', url: raw.href, title: raw.hostname }
}

async function runCommand(sidebar, pages, selection, command) {
  const { request, expiresAt } = command ?? {}
  const ctxState = { stage: request?.action ?? 'browser', url: typeof request?.url === 'string' ? request.url : '' }
  try {
    if (!request || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      throw new Error('NAV_TIMEOUT：浏览器请求已过期，请重试。')
    }
    const stepTimeoutMs = computeStepTimeoutMs(expiresAt)
    const signal = AbortSignal.any([selection.signal, AbortSignal.timeout(stepTimeoutMs)])
    let selected = activeTab(sidebar, selection.sessionId)
    let tabId = selected?.id
    if (selection.tabId !== tabId) {
      selection.tabId = tabId
      selection.snapshot = undefined
    }
    const current = () => {
      signal.throwIfAborted()
      const active = activeTab(sidebar, selection.sessionId)
      if (tabId && active?.id !== tabId) {
        selection.snapshot = undefined
        throw new Error('当前选中的侧栏浏览器标签页已切换，请重新获取页面快照。')
      }
      return active
    }
    const boundPage = () => {
      const entry = pages.get(selection.sessionId)?.get(tabId)
      return entry?.host === selection.host ? entry.page : undefined
    }
    if (request.action === 'navigate') {
      const target = validateNavigateUrl(request.url, selection.parseAddress)
      ctxState.url = target.url
      // Expand first so BrowserBody mounts before opening or reusing a tab.
      ensureExpanded(sidebar)
      const existing = findSessionBrowserTab(sidebar, pages, selection)
      if (!existing) {
        sidebar.openTab('browser', { params: { url: target.url } })
        tabId = undefined
        const opened = await until(() => {
          const tab = current()
          return tab?.kind === 'browser' ? tab : undefined
        }, signal)
        selection.tabId = tabId = opened.id
        ensureExpanded(sidebar)
      } else {
        if (selected?.id !== existing.id && typeof sidebar.focus === 'function') {
          sidebar.focus(existing.id)
          await until(() => activeTab(sidebar, selection.sessionId)?.id === existing.id, signal)
        }
        selection.tabId = tabId = existing.id
        ensureExpanded(sidebar)
        const page = await until(() => { current(); return boundPage() }, signal)
        page.frame.loadUrl(target)
      }
      selection.snapshot = undefined
      return await until(() => {
        current()
        const page = boundPage()
        const state = page?.frame.getSnapshot()
        if (state?.target?.url) ctxState.url = state.target.url
        if (state?.navState?.authSignal) {
          throw new Error(state.navState.authSignal.message)
        }
        if (state?.error) {
          const desc = state.error.description ? `（${state.error.description}）` : ''
          throw new Error(`侧栏浏览器无法加载页面${desc}。`)
        }
        const live = Boolean(page && guestFor(page)?.live())
        if (!live || state?.address !== 'observed') return
        if (state.navState) {
          if (state.navState.domReady && state.navState.settled) {
            return { url: state.target.url, title: state.target.title }
          }
          return
        }
        if (!state.loading) return { url: state.target.url, title: state.target.title }
      }, signal)
    }

    if (!['snapshot', 'click', 'type', 'press', 'scroll', 'screenshot'].includes(request.action)) {
      throw new Error('不支持的侧栏浏览器操作。')
    }

    let autoRevealed = false
    if (selected?.kind !== 'browser') {
      const existing = findSessionBrowserTab(sidebar, pages, selection)
      if (!existing) {
        throw new Error('NO_TAB：当前会话尚未打开浏览器页面，请先调用 navigate 访问目标网址。')
      }
      ensureExpanded(sidebar)
      if (typeof sidebar.focus === 'function') {
        sidebar.focus(existing.id)
        await until(() => activeTab(sidebar, selection.sessionId)?.id === existing.id, signal)
      }
      selected = activeTab(sidebar, selection.sessionId) ?? existing
      tabId = existing.id
      if (selection.tabId !== tabId) {
        selection.tabId = tabId
        selection.snapshot = undefined
      }
      autoRevealed = true
    } else if (ensureExpanded(sidebar)) {
      autoRevealed = true
    }

    signal.throwIfAborted()
    let page = boundPage()
    let guest = page && guestFor(page)
    if (autoRevealed && !guest?.live()) {
      await until(() => {
        current()
        page = boundPage()
        guest = page && guestFor(page)
        return Boolean(guest?.live())
      }, signal)
    }
    const authSignal = guest?.authSignal?.()
    if (authSignal) throw new Error(authSignal.message)
    if (!guest?.live() || guest.loading()) {
      throw new Error('侧栏浏览器页面仍在加载中，请稍后重试。')
    }
    const url = guest.url()
    if (!url) {
      throw new Error('NO_TAB：当前会话尚未打开有效的 HTTP(S) 页面，请先调用 navigate 访问目标网址。')
    }
    ctxState.url = url
    const assertPage = () => {
      current()
      if ((typeof sidebar.isExpanded === 'function' && !sidebar.isExpanded()) || boundPage() !== page || !guest.live() || guest.url() !== url) {
        throw new Error('侧栏浏览器页面已发生变化，请重新获取快照或重试。')
      }
    }
    if (request.action === 'screenshot') {
      const { changed, data, mimeType } = await raceWithSignal(guest.screenshot({ url }), signal)
      assertPage()
      if (changed) throw new Error('侧栏浏览器页面已发生变化，请重新截图。')
      if (typeof data !== 'string' || !data || data.length > captureLimit || mimeType !== 'image/png') {
        throw new Error('侧栏浏览器截图为空或超过大小限制。')
      }
      return { data, mimeType }
    }
    const snapshot = selection.snapshot
    const reference = snapshot?.refs.get(request.ref)
    if (request.action === 'click' && (!reference || snapshot.guest !== guest.key || snapshot.url !== url)) {
      throw new Error('请先重新获取侧栏浏览器页面快照后再操作该控件。')
    }
    if (request.action === 'type' && (typeof request.text !== 'string' || !request.text || request.text.length > 16384)) {
      throw new Error('浏览器输入文本不能为空且不能超过 16,384 个字符。')
    }
    if (request.action === 'scroll' && !['up', 'down'].includes(request.direction)) {
      throw new Error('侧栏浏览器滚动方向仅支持 up 或 down。')
    }
    if (request.action === 'press' && !Object.hasOwn(keyCodes, request.key)) {
      throw new Error('侧栏浏览器不支持该按键。')
    }
    const expected = reference ? { url, documentId: snapshot.documentId } : { url }
    const snapshotId = request.action === 'snapshot' ? crypto.randomUUID() : undefined
    const args = { action: request.action, expected, ref: reference, snapshotId, text: request.text, direction: request.direction }
    const result = await raceWithSignal(guest.evaluate(args), signal)
    // Clicks may navigate. The operation was validated in the old document, so report its result without reading the next page.
    if (request.action === 'click') current()
    else assertPage()
    if (result?.changed) throw new Error('浏览器控件已发生变化，请重新获取页面快照。')
    if (result?.error) throw new Error(result.error)
    if (request.action === 'snapshot') {
      if (result?.url !== url || !Number.isFinite(result.documentId) || !Array.isArray(result.elements)) {
        throw new Error('侧栏浏览器页面已发生变化，请重新获取快照。')
      }
      const refs = new Map()
      const elements = result.elements.map(({ identity, label, role }, index) => {
        const ref = crypto.randomUUID()
        refs.set(ref, { index, identity, snapshotId })
        return { ref, label, role }
      })
      selection.snapshot = { refs, documentId: result.documentId, url, guest: guest.key }
      return { url, title: result.title, text: result.text, elements }
    }
    if (request.action === 'press') {
      const keyCode = keyCodes[request.key]
      const pressed = await raceWithSignal(guest.press(keyCode, 'keyDown', expected), signal)
      if (pressed?.changed) throw new Error('侧栏浏览器页面已发生变化，请重试。')
      // Release the key in the guest that received it, even if Enter causes a navigation.
      if (guest.live()) await raceWithSignal(guest.press(keyCode, 'keyUp', expected), signal)
    }
    return { ok: true }
  } catch (error) {
    throw new Error(formatBrowserError(error, ctxState))
  }
}

async function runBackgroundCommand(worker, command) {
  const { request, expiresAt } = command ?? {}
  const ctxState = { stage: request?.action ?? 'browser', url: typeof request?.url === 'string' ? request.url : '' }
  try {
    const native = globalThis.kodeDesktop?.browser
    if (typeof native?.request !== 'function') {
      throw new Error('NO_HOST_BROWSER：当前环境未连接到桌面宿主浏览器。')
    }
    if (!request || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      throw new Error('NAV_TIMEOUT：后台浏览器请求已过期，请重试。')
    }
    const targetSessionId = command.sessionId ?? request.sessionId
    if (typeof targetSessionId !== 'string' || !SESSION_ID_RE.test(targetSessionId)) {
      throw new Error('后台浏览器目标会话标识无效。')
    }
    const ephemeral = Boolean(command.ephemeral ?? request.ephemeral)
    if (!['navigate', 'snapshot', 'click', 'type', 'press', 'scroll', 'screenshot'].includes(request.action)) {
      throw new Error('不支持的后台浏览器操作。')
    }
    const stepTimeoutMs = computeStepTimeoutMs(expiresAt)
    const signal = AbortSignal.any([worker.signal, AbortSignal.timeout(stepTimeoutMs)])
    const payload = {
      sessionId: targetSessionId,
      ephemeral,
      op: request.action,
      timeoutMs: stepTimeoutMs,
    }
    if (request.action === 'navigate') {
      const target = validateNavigateUrl(request.url, worker.parseAddress)
      ctxState.url = target.url
      payload.url = target.url
    } else if (request.action === 'click') {
      if (typeof request.ref !== 'string' || !request.ref) throw new Error('请先重新获取浏览器页面快照后再操作该控件。')
      payload.ref = request.ref
    } else if (request.action === 'type') {
      if (typeof request.text !== 'string' || !request.text || request.text.length > 16384) {
        throw new Error('浏览器输入文本不能为空且不能超过 16,384 个字符。')
      }
      payload.text = request.text
    } else if (request.action === 'press') {
      if (!Object.hasOwn(keyCodes, request.key)) throw new Error('侧栏浏览器不支持该按键。')
      payload.key = request.key
    } else if (request.action === 'scroll') {
      if (!['up', 'down'].includes(request.direction)) throw new Error('侧栏浏览器滚动方向仅支持 up 或 down。')
      payload.direction = request.direction
    }
    const result = await raceWithSignal(native.request('background', payload), signal)
    if (request.action === 'navigate') {
      return { url: result.url, title: result.title }
    }
    if (request.action === 'screenshot') {
      if (typeof result?.data !== 'string' || !result.data || result.data.length > captureLimit || result.mimeType !== 'image/png') {
        throw new Error('后台浏览器截图为空或超过大小限制。')
      }
      return { data: result.data, mimeType: result.mimeType }
    }
    return result ?? { ok: true }
  } catch (error) {
    throw new Error(formatBrowserError(error, ctxState))
  }
}

async function send(selection, action, data, signal) {
  const fetchPage = selection.transport
    ? (url, init) => selection.transport.fetch(url, init, selection.host)
    : fetch
  const payload = {
    action,
    sessionId: selection.sessionId,
    clientId: selection.clientId,
    ...(selection.scope ? { scope: selection.scope } : {}),
    ...data,
  }
  const response = await fetchPage(endpoint, {
    method: 'POST', credentials: 'same-origin', cache: 'no-store',
    headers: { 'content-type': 'application/json', 'x-kode-browser-agent': '1' },
    body: JSON.stringify(payload),
    signal, keepalive: action === 'release',
  })
  if (!response.ok) throw Object.assign(new Error('侧栏浏览器连接当前不可用。'), { status: response.status })
  return action === 'poll' ? response.json() : undefined
}

async function execute(sidebar, pages, selection, command) {
  let completed
  try {
    completed = { result: await runCommand(sidebar, pages, selection, command) }
  } catch (error) {
    completed = { error: formatBrowserError(error, { stage: command?.request?.action, url: command?.request?.url }) }
  }
  if (!selection.signal.aborted) {
    await send(selection, 'result', { id: command.id, ...completed }, AbortSignal.any([selection.signal, AbortSignal.timeout(12000)]))
  }
}

async function executeBackground(worker, command) {
  let completed
  try {
    completed = { result: await runBackgroundCommand(worker, command) }
  } catch (error) {
    completed = { error: formatBrowserError(error, { stage: command?.request?.action, url: command?.request?.url }) }
  }
  if (!worker.signal.aborted) {
    const targetSessionId = command?.sessionId ?? command?.request?.sessionId
    await send(
      worker,
      'result',
      { id: command.id, ...(targetSessionId ? { targetSessionId } : {}), ...completed },
      AbortSignal.any([worker.signal, AbortSignal.timeout(12000)]),
    )
  }
}

// A renderer that follows `/api/kode/notifications` renews its lease with a
// short non-blocking poll; the broker keeps such a lease for 45 s.
const heartbeatMs = 20000
const streamGraceMs = 4000

/** `sleep(ms)` resolves on timeout, abort or `wake()`; a wake during work is kept for the next sleep. */
function alarm(signal) {
  let ring, rung = false
  return {
    wake() { rung = true; ring?.() },
    sleep: ms => new Promise(resolve => {
      if (signal.aborted || rung) { rung = false; resolve(); return }
      const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); ring = undefined; rung = false; resolve() }
      const timer = setTimeout(done, ms)
      ring = done
      signal.addEventListener('abort', done, { once: true })
    }),
  }
}

function wakeChannel(selection) {
  const service = selection.notifications?.()
  return typeof service?.onBrowserAgentCommand === 'function' && typeof service.onStreamState === 'function' && typeof service.supports === 'function' ? service : undefined
}

async function listenLoop(selection, onCommand) {
  const { signal } = selection
  const service = wakeChannel(selection), bell = alarm(signal)
  const ready = () => Boolean(service?.supports(selection.host, 'browser_agent_command'))
  const isBackground = selection.scope === 'background'
  let legacy = false, blocking, switching = false
  const offCommand = service?.onBrowserAgentCommand((host, event) => {
    if (host !== selection.host) return
    if (isBackground) {
      const matchesClient = event?.clientId != null && event.clientId === selection.clientId
      const matchesScope = event?.scope === 'background' || event?.sessionId === selection.sessionId
      if (!matchesClient && !matchesScope) return
      if (event?.clientId != null && !matchesClient) return
    } else {
      if (event?.sessionId !== selection.sessionId) return
      if (event.clientId != null && event.clientId !== selection.clientId) return
    }
    bell.wake()
  })
  const offState = service?.onStreamState(host => {
    if (host !== selection.host) return
    // A parked blocking poll holds no command, so it is safe to abandon it
    // as soon as the wake channel is back.
    if (!legacy && blocking && ready()) { switching = true; blocking.abort() }
    bell.wake()
  })
  try {
    // A stream that is still connecting usually announces itself within a
    // moment; do not park a 20 s request during startup meanwhile.
    if (service && !ready()) await bell.sleep(streamGraceMs)
    let due = true
    while (!signal.aborted) {
      try {
        if (!legacy && ready()) {
          if (!due) { await bell.sleep(heartbeatMs); due = true; continue }
          due = false
          // Drain every queued command, then wait for the next wake-up.
          while (!signal.aborted) {
            const reply = await send(selection, 'poll', { nonBlocking: true, waitMs: 0 }, AbortSignal.any([signal, AbortSignal.timeout(30000)]))
            if (signal.aborted) return
            // Older Hosts ignore `nonBlocking` and answer like a timed poll.
            if (reply?.nonBlocking !== true) legacy = true
            const command = reply?.command
            if (!command || typeof command.id !== 'string') break
            await onCommand(command)
            if (legacy) break
          }
          continue
        }
        due = true
        blocking = new AbortController()
        const { command } = await send(selection, 'poll', {}, AbortSignal.any([signal, blocking.signal, AbortSignal.timeout(30000)]))
        blocking = undefined
        if (signal.aborted) return
        if (!command || typeof command.id !== 'string') continue
        await onCommand(command)
      } catch (error) {
        blocking = undefined
        due = true
        if (signal.aborted) return
        if (switching) { switching = false; continue }
        const delayMs = [403, 404].includes(error?.status) ? 30000 : error?.status === 409 && isBackground ? 5000 : 1800
        await wait(delayMs, signal)
      }
    }
  } finally { offCommand?.(); offState?.() }
}

function listen(sidebar, pages, selection) {
  return listenLoop(selection, command => execute(sidebar, pages, selection, command))
}

function listenBackground(worker) {
  return listenLoop(worker, command => executeBackground(worker, command))
}

/** Install inside the actual desktop browser provider and associate each page with its native occurrence. */
export function installSidebarBrowserAgent(ctx, parseAddress) {
  const pages = new Map()
  let activeTransport, resync
  ctx.inject(['uiSession', 'uiSession.sessionStatus', 'kodeTransport'], scope => scope.effect(() => {
    const { kodeTransport: transport } = scope
    const current = scope.uiSession?.adapter?.current
    if (!current || !transport) return
    const statusStore = scope.uiSession?.sessionStatus
    // Optional: the notification stream wakes this renderer instead of a
    // parked long poll whenever its Host announces `browser_agent_command`.
    const notifications = () => scope.get?.('kodeNotifications') ?? scope.kodeNotifications ?? ctx.get?.('kodeNotifications') ?? ctx.kodeNotifications
    activeTransport = transport
    let selection
    let backgroundWorker
    const clear = () => {
      const active = selection
      selection = undefined
      if (!active) return
      active.controller.abort()
      void send(active, 'release', {}, AbortSignal.timeout(5000)).catch(() => {})
    }
    const clearBackground = () => {
      const active = backgroundWorker
      backgroundWorker = undefined
      if (!active) return
      active.controller.abort()
      void send(active, 'release', {}, AbortSignal.timeout(5000)).catch(() => {})
    }
    const needsPoll = sessionId => {
      if (!statusStore?.getSnapshot) return true
      if (pages.get(sessionId)?.size) return true
      const state = statusStore.getSnapshot()?.get?.(sessionId)
      return Boolean(state?.running)
    }
    const syncForeground = () => {
      const host = transport.current
      const browserVisible = document.visibilityState === 'visible' && !transport.getSnapshot().switching
      const candidate = browserVisible ? current.getSnapshot().key : undefined
      const sessionId = candidate && needsPoll(candidate) ? candidate : undefined
      if (sessionId && selection?.sessionId === sessionId && selection.host === host) return
      clear()
      if (!sessionId) return
      const controller = new AbortController()
      selection = { controller, signal: controller.signal, clientId: crypto.randomUUID(), sessionId, host, transport, parseAddress, notifications }
      void listen(ctx.sidebarRight, pages, selection)
    }
    // Host-level desktop background worker lease: ignores document.visibilityState
    // and tracks only the DSH extension host connection lifecycle.
    const syncBackground = () => {
      const hasNative = typeof globalThis.kodeDesktop?.browser?.request === 'function'
      const host = transport.current
      const connected = hasNative && Boolean(host) && !transport.getSnapshot().switching
      if (connected && backgroundWorker?.host === host) return
      clearBackground()
      if (!connected) return
      const controller = new AbortController()
      backgroundWorker = {
        controller,
        signal: controller.signal,
        clientId: crypto.randomUUID(),
        sessionId: BACKGROUND_WORKER_SESSION_ID,
        scope: 'background',
        host,
        transport,
        parseAddress,
        notifications,
      }
      void listenBackground(backgroundWorker)
    }
    const syncAll = () => {
      syncForeground()
      syncBackground()
    }
    resync = syncForeground
    const stopSession = current.subscribe(syncForeground)
    const stopStatus = statusStore?.subscribe?.(syncForeground)
    const stopHost = transport.subscribe(syncAll)
    document.addEventListener('visibilitychange', syncForeground)
    syncAll()
    return () => {
      if (resync === syncForeground) resync = undefined
      stopSession()
      stopStatus?.()
      stopHost()
      document.removeEventListener('visibilitychange', syncForeground)
      clear()
      clearBackground()
      if (activeTransport === transport) activeTransport = undefined
    }
  }, 'kode.browser-agent'))
  return (sessionId, { tabId, signal }, page) => {
    if (!tabId || !signal || signal.aborted) return page
    let tabs = pages.get(sessionId)
    if (!tabs) pages.set(sessionId, tabs = new Map())
    const entry = { page, host: activeTransport?.current ?? 'local' }
    tabs.set(tabId, entry)
    resync?.()
    signal.addEventListener('abort', () => {
      if (tabs.get(tabId) !== entry) return
      tabs.delete(tabId)
      if (!tabs.size) pages.delete(sessionId)
      resync?.()
    }, { once: true })
    return page
  }
}
