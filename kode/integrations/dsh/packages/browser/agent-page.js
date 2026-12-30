/** The agent borrows the already-mounted sidebar page and its existing browser provider,
 * and on desktop Electron also maintains a host-level background worker lease routing
 * non-foreground sessions to Electron offscreen WebContentsView instances. */
import { pageOperation } from './agent-page-dom.js'

const endpoint = '/api/kode/browser-agent'
const cliHandled = Symbol('browser-use-handled')
const BACKGROUND_WORKER_SESSION_ID = '__kode_desktop_background__'
const SESSION_ID_RE = /^[\w-]{1,160}$/
const AUTH_CHALLENGE_CODES = new Set(['AUTH_REQUIRED', 'CAPTCHA_REQUIRED'])
const AUTH_REVEAL_COOLDOWN_MS = 30000
const AUTH_PENDING_TTL_MS = 5 * 60 * 1000
const AUTH_REVEAL_TIMEOUT_MS = 10000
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
const STRUCTURED_CODES = new Set([
  'AUTH_REQUIRED',
  'CAPTCHA_REQUIRED',
  'NAV_TIMEOUT',
  'NAV_FORBIDDEN',
  'NAV_NETWORK',
  'NAV_CERTIFICATE',
  'OP_TIMEOUT',
  'NO_TAB',
  'NO_HOST_BROWSER',
  'FORBIDDEN_ORIGIN',
  'INVALID_URL',
])
const STRUCTURED_CODE_PREFIX_RE = /^(AUTH_REQUIRED|CAPTCHA_REQUIRED|NAV_TIMEOUT|NAV_FORBIDDEN|NAV_NETWORK|NAV_CERTIFICATE|OP_TIMEOUT|NO_TAB|NO_HOST_BROWSER|FORBIDDEN_ORIGIN|INVALID_URL)(?:[:：]\s*|$)/

function stageLabel(stage) {
  return STAGE_LABELS[stage] ?? '浏览器操作'
}

function stripElectronIpcPrefix(message) {
  return String(message ?? '').replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '').trim()
}

function sanitizeUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return undefined
  try {
    const parsed = new URL(rawUrl)
    if (['http:', 'https:'].includes(parsed.protocol)) {
      return `${parsed.origin}${parsed.pathname}`
    }
  } catch {}
  return undefined
}

function hostOf(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return undefined
  try {
    const parsed = new URL(rawUrl)
    if (['http:', 'https:'].includes(parsed.protocol)) return parsed.hostname
  } catch {}
  return undefined
}

function extractUrlFromText(text) {
  const match = String(text ?? '').match(/https?:\/\/[^\s）)"'<>]+/i)
  return match ? sanitizeUrl(match[0]) : undefined
}

function sanitizeUrlsInText(text) {
  return String(text ?? '').replace(/https?:\/\/[^\s）)"'<>]+/gi, match => sanitizeUrl(match) ?? match)
}

function isTimeoutLike(error, message) {
  return error?.name === 'TimeoutError' || /signal timed out|timed?\s*out/i.test(message)
}

function isAbortLike(error, message) {
  return error?.name === 'AbortError' || /\babort(?:ed)?\b/i.test(message)
}

function createCodedError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra })
}

/**
 * Known structured error codes return `{ code, message, url?, loginHost? }`
 * with sanitized `origin+pathname` URL; ordinary/unknown errors stay short
 * Simplified Chinese strings.
 */
function formatBrowserErrorPayload(error, { stage = 'browser', url = '' } = {}) {
  if (error?.browserError && typeof error.browserError === 'object') {
    return error.browserError
  }
  const raw = sanitizeUrlsInText(stripElectronIpcPrefix(error?.message ?? ''))
  const prefixMatch = raw.match(STRUCTURED_CODE_PREFIX_RE)
  const explicitCode = typeof error?.code === 'string' && STRUCTURED_CODES.has(error.code)
    ? error.code
    : prefixMatch?.[1]

  const candidateUrl = sanitizeUrl(error?.url) ?? extractUrlFromText(raw) ?? sanitizeUrl(url)
  const urlSuffix = candidateUrl ? `（当前地址：${candidateUrl}）` : ''
  const resolveLoginHost = code => {
    if (code !== 'AUTH_REQUIRED' && code !== 'CAPTCHA_REQUIRED') return undefined
    return (typeof error?.loginHost === 'string' && error.loginHost) ? error.loginHost : hostOf(candidateUrl)
  }

  if (explicitCode) {
    const message = (raw || `${explicitCode}：${stageLabel(stage)}失败${urlSuffix}。`).slice(0, 400)
    const loginHost = resolveLoginHost(explicitCode)
    return {
      code: explicitCode,
      message,
      ...(candidateUrl ? { url: candidateUrl } : {}),
      ...(loginHost ? { loginHost } : {}),
    }
  }

  if (isTimeoutLike(error, raw)) {
    const timeoutCode = stage === 'navigate' ? 'NAV_TIMEOUT' : 'OP_TIMEOUT'
    const message = `${timeoutCode}：${stageLabel(stage)}超时${urlSuffix}，页面加载过慢或等待认证响应，请检查网络或手动打开页面后重试。`.slice(0, 400)
    return {
      code: timeoutCode,
      message,
      ...(candidateUrl ? { url: candidateUrl } : {}),
    }
  }

  if (isAbortLike(error, raw)) {
    const timeoutCode = stage === 'navigate' ? 'NAV_TIMEOUT' : 'OP_TIMEOUT'
    const message = `${timeoutCode}：${stageLabel(stage)}已中断或超时${urlSuffix}，请重试。`.slice(0, 400)
    return {
      code: timeoutCode,
      message,
      ...(candidateUrl ? { url: candidateUrl } : {}),
    }
  }

  if (raw && /[\u4e00-\u9fff]/.test(raw)) {
    return raw.slice(0, 400)
  }
  return `侧栏浏览器${stageLabel(stage)}未能完成${urlSuffix}，请稍后重试。`.slice(0, 400)
}

function wrapBrowserError(error, ctxState) {
  const payload = formatBrowserErrorPayload(error, ctxState)
  const message = typeof payload === 'string' ? payload : payload.message
  return Object.assign(new Error(message), {
    browserError: payload,
    ...(typeof payload === 'object' ? { code: payload.code, url: payload.url, loginHost: payload.loginHost } : {}),
  })
}

function computeStepTimeoutMs(expiresAt) {
  const remaining = expiresAt - Date.now()
  if (remaining <= 0) return 0
  if (remaining < 1500) return Math.max(1, remaining)
  return Math.min(20000, Math.max(1500, remaining - 1500))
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
    throw createCodedError('NO_TAB', 'NO_TAB：当前会话尚未打开有效的 HTTP(S) 页面，请先调用 navigate 访问目标网址。')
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

function isWindowFocused() {
  return typeof document?.hasFocus === 'function' ? Boolean(document.hasFocus()) : true
}

function hasMountedBrowserTab(pages, sessionId) {
  return Boolean(pages.get(sessionId)?.size)
}

function hasUnmountedSidebarBrowserTab(sidebar, sessionId) {
  const tabsInSession = typeof sidebar?.tabsIn === 'function' ? sidebar.tabsIn(sessionId) : undefined
  if (Array.isArray(tabsInSession) && tabsInSession.some(tab => tab?.kind === 'browser')) return true
  const openTabs = sidebar?.openTabs?.getSnapshot?.()
  return Array.isArray(openTabs) && openTabs.some(tab => tab?.sessionId === sessionId && tab?.kind === 'browser' && tab?.tabId)
}

function resolveAuthRevealTarget(event, parseAddress) {
  for (const raw of [event?.requestedUrl, event?.url]) {
    if (typeof raw !== 'string' || !raw) continue
    try {
      return validateNavigateUrl(raw, parseAddress)
    } catch {}
  }
  return undefined
}

function findAuthRevealTab(sidebar, pages, sessionId, host) {
  if (typeof sidebar?.commandTarget === 'function' && sidebar.commandTarget(null)?.sessionId !== sessionId) {
    return undefined
  }
  const active = sidebar?.active?.()
  if (active?.kind === 'browser') return active
  const sessionPages = pages.get(sessionId)
  const tabsInSession = typeof sidebar?.tabsIn === 'function' ? sidebar.tabsIn(sessionId) : undefined
  if (Array.isArray(tabsInSession)) {
    const mountedMatch = tabsInSession.find(tab => tab?.kind === 'browser' && sessionPages?.get(tab.id)?.host === host)
    if (mountedMatch) return mountedMatch
    const anyBrowser = tabsInSession.find(tab => tab?.kind === 'browser')
    if (anyBrowser) return anyBrowser
  }
  if (sessionPages) {
    for (const [id, entry] of sessionPages.entries()) {
      if (entry?.host === host) return { id, kind: 'browser' }
    }
  }
  const openTabs = sidebar?.openTabs?.getSnapshot?.()
  if (Array.isArray(openTabs)) {
    const openMatch = openTabs.find(tab => tab?.sessionId === sessionId && tab?.kind === 'browser' && tab?.tabId)
    if (openMatch) return { id: openMatch.tabId, kind: 'browser' }
  }
  return undefined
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
    throw createCodedError('INVALID_URL', 'INVALID_URL：侧栏浏览器仅支持不含账号密码的 HTTP(S) 网址。')
  }
  const origin = typeof globalThis.location?.origin === 'string' ? globalThis.location.origin : undefined
  const target = parseAddress ? parseAddress(raw.href, origin) : { ok: true, target: { kind: raw.protocol === 'https:' ? 'https' : 'http', url: raw.href, title: raw.hostname } }
  if (!target?.ok) {
    throw createCodedError(
      'FORBIDDEN_ORIGIN',
      'FORBIDDEN_ORIGIN：该网址无法在侧栏浏览器中访问（不支持访问 DSH 自身地址或受限协议）。',
      { url: sanitizeUrl(raw.href) },
    )
  }
  return target.target ?? { kind: raw.protocol === 'https:' ? 'https' : 'http', url: raw.href, title: raw.hostname }
}

async function runCommand(sidebar, pages, selection, command) {
  const { request, expiresAt } = command ?? {}
  const ctxState = { stage: request?.action ?? 'browser', url: typeof request?.url === 'string' ? request.url : '' }
  try {
    if (!request || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      const code = request?.action === 'navigate' ? 'NAV_TIMEOUT' : 'OP_TIMEOUT'
      throw createCodedError(code, `${code}：浏览器请求已过期，请重试。`)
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
          const auth = state.navState.authSignal
          throw createCodedError(auth.code, auth.message, { url: auth.url, loginHost: auth.loginHost })
        }
        if (state?.error) {
          const desc = String(state.error.description ?? '').trim()
          if (desc && (STRUCTURED_CODE_PREFIX_RE.test(desc) || /[\u4e00-\u9fff]/.test(desc))) {
            throw new Error(desc)
          }
          throw new Error(`侧栏浏览器无法加载页面${desc ? `（${desc}）` : ''}。`)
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
        throw createCodedError('NO_TAB', 'NO_TAB：当前会话尚未打开浏览器页面，请先调用 navigate 访问目标网址。')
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
    // Briefly wait for guest.live() even if already expanded so a collapse/expand
    // remount race does not falsely report "still loading".
    if (!guest?.live()) {
      const waitBudget = Math.min(autoRevealed ? stepTimeoutMs : 1500, stepTimeoutMs)
      const liveSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, waitBudget))])
      try {
        await until(() => {
          current()
          page = boundPage()
          guest = page && guestFor(page)
          const auth = guest?.authSignal?.()
          if (auth) throw createCodedError(auth.code, auth.message, { url: auth.url, loginHost: auth.loginHost })
          return Boolean(guest?.live())
        }, liveSignal)
      } catch (waitError) {
        if (signal.aborted || STRUCTURED_CODES.has(waitError?.code)) throw waitError
      }
    }
    const authSignal = guest?.authSignal?.()
    if (authSignal) {
      throw createCodedError(authSignal.code, authSignal.message, { url: authSignal.url, loginHost: authSignal.loginHost })
    }
    if (!guest?.live() || guest.loading()) {
      throw new Error('侧栏浏览器页面仍在加载中，请稍后重试。')
    }
    const url = guest.url()
    if (!url) {
      throw createCodedError('NO_TAB', 'NO_TAB：当前会话尚未打开有效的 HTTP(S) 页面，请先调用 navigate 访问目标网址。')
    }
    ctxState.url = url
    const assertPage = () => {
      current()
      if ((typeof sidebar.isExpanded === 'function' && !sidebar.isExpanded()) || boundPage() !== page || !guest.live() || guest.url() !== url) {
        throw new Error('侧栏浏览器页面已发生变化，请重新获取快照或重试。')
      }
    }
    if (command.browserUse === true && command.ephemeral === false && selection.host === 'local' && page.frame.startAgentCdp) {
      const starting = Promise.resolve().then(() => page.frame.startAgentCdp(selection.sessionId))
      let descriptor
      try {
        descriptor = await raceWithSignal(starting, signal)
      } catch {
        if (signal.aborted) {
          void starting.then(value => value && page.frame.stopAgentCdp(selection.sessionId)).catch(() => {})
          signal.throwIfAborted()
        }
      }
      if (descriptor) {
        try {
          assertPage()
          if (descriptor.wsUrl && descriptor.targetId) {
            const endpoint = { wsUrl: descriptor.wsUrl, targetId: descriptor.targetId }
            const { handled } = await send(selection, 'browser-use', { id: command.id, endpoint }, signal)
            if (handled) return cliHandled
          }
        } finally {
          await page.frame.stopAgentCdp(selection.sessionId).catch(() => {})
        }
        assertPage()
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
    throw wrapBrowserError(error, ctxState)
  }
}

async function runBackgroundCommand(worker, command) {
  const { request, expiresAt } = command ?? {}
  const ctxState = { stage: request?.action ?? 'browser', url: typeof request?.url === 'string' ? request.url : '' }
  try {
    const native = globalThis.kodeDesktop?.browser
    if (typeof native?.request !== 'function') {
      throw createCodedError('NO_HOST_BROWSER', 'NO_HOST_BROWSER：当前环境未连接到桌面宿主浏览器。')
    }
    if (!request || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      const code = request?.action === 'navigate' ? 'NAV_TIMEOUT' : 'OP_TIMEOUT'
      throw createCodedError(code, `${code}：后台浏览器请求已过期，请重试。`)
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
    throw wrapBrowserError(error, ctxState)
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
  return action === 'poll' || action === 'browser-use' ? response.json() : undefined
}

async function execute(sidebar, pages, selection, command) {
  let completed
  try {
    const result = await runCommand(sidebar, pages, selection, command)
    if (result === cliHandled) return
    completed = { result }
  } catch (error) {
    completed = { error: formatBrowserErrorPayload(error, { stage: command?.request?.action, url: command?.request?.url }) }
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
    completed = { error: formatBrowserErrorPayload(error, { stage: command?.request?.action, url: command?.request?.url }) }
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
        if (error?.status === 409 && !isBackground) {
          selection.onConflict?.()
          return
        }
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
  let activeTransport, resync, clearConflict
  ctx.inject(['uiSession', 'uiSession.sessionStatus', 'kodeTransport'], scope => scope.effect(() => {
    const { kodeTransport: transport } = scope
    const current = scope.uiSession?.adapter?.current
    if (!current || !transport) return
    const statusStore = scope.uiSession?.sessionStatus
    // Optional: the notification stream wakes this renderer instead of a
    // parked long poll whenever its Host announces `browser_agent_command`.
    const notifications = () => scope.get?.('kodeNotifications') ?? scope.kodeNotifications ?? ctx.get?.('kodeNotifications') ?? ctx.kodeNotifications
    activeTransport = transport
    const effectController = new AbortController()
    let disposed = false
    let selection
    let backgroundWorker
    let boundNotifications
    let offStreamState
    let offAuthRequired
    const pendingAuthReveals = new Map()
    const recentAuthReveals = new Map()
    const revealingAuth = new Set()

    const pruneAuthMaps = now => {
      for (const [key, at] of recentAuthReveals) {
        if (now - at >= AUTH_REVEAL_COOLDOWN_MS) recentAuthReveals.delete(key)
      }
      for (const [key, entry] of pendingAuthReveals) {
        if (now - entry.receivedAt >= AUTH_PENDING_TTL_MS) pendingAuthReveals.delete(key)
      }
    }

    const recordRecentAuthReveal = (dedupeKey, now) => {
      recentAuthReveals.delete(dedupeKey)
      recentAuthReveals.set(dedupeKey, now)
      while (recentAuthReveals.size > 64) {
        recentAuthReveals.delete(recentAuthReveals.keys().next().value)
      }
    }

    const revealAuthInSidebar = async ({ sessionId, host, target, loginHost }) => {
      const sidebar = ctx.sidebarRight
      if (!sidebar || disposed || revealingAuth.has(sessionId)) return
      revealingAuth.add(sessionId)
      const revealSignal = AbortSignal.any([effectController.signal, AbortSignal.timeout(AUTH_REVEAL_TIMEOUT_MS)])
      const matchesSession = () => !disposed
        && !revealSignal.aborted
        && document.visibilityState === 'visible'
        && !transport.getSnapshot().switching
        && transport.current === host
        && current.getSnapshot().key === sessionId
      try {
        await until(() => {
          if (!matchesSession()) return true
          return typeof sidebar.commandTarget !== 'function' || sidebar.commandTarget(null)?.sessionId === sessionId
        }, revealSignal)
        if (!matchesSession()) return
        ensureExpanded(sidebar)
        const existing = findAuthRevealTab(sidebar, pages, sessionId, host)
        if (!existing) {
          if (typeof sidebar.openTab !== 'function') return
          sidebar.openTab('browser', { params: { url: target.url } })
          ensureExpanded(sidebar)
          return
        }
        if (sidebar.active?.()?.id !== existing.id && typeof sidebar.focus === 'function') {
          sidebar.focus(existing.id)
          await until(() => !matchesSession() || sidebar.active?.()?.id === existing.id, revealSignal)
          if (!matchesSession()) return
        }
        ensureExpanded(sidebar)
        const page = await until(() => {
          if (!matchesSession()) return null
          const entry = pages.get(sessionId)?.get(existing.id)
          return entry?.host === host ? entry.page : undefined
        }, revealSignal)
        if (!page || !matchesSession()) return
        const currentUrl = page.frame?.getSnapshot?.()?.target?.url
        const alreadyOnTarget = Boolean(
          currentUrl && (
            sanitizeUrl(currentUrl) === sanitizeUrl(target.url)
            || (loginHost && hostOf(currentUrl) === loginHost)
          ),
        )
        if (!alreadyOnTarget) {
          page.frame.loadUrl(target)
        }
      } catch {
        // Ignore transient aborts/timeouts if the user switches away mid-reveal.
      } finally {
        revealingAuth.delete(sessionId)
      }
    }

    const flushPendingAuthReveal = () => {
      if (disposed || document.visibilityState !== 'visible' || transport.getSnapshot().switching) return
      const host = transport.current
      const sessionId = current.getSnapshot().key
      if (!host || !sessionId) return
      const key = `${host}:${sessionId}`
      const entry = pendingAuthReveals.get(key)
      if (!entry) return
      pendingAuthReveals.delete(key)
      const now = Date.now()
      pruneAuthMaps(now)
      if (now - entry.receivedAt >= AUTH_PENDING_TTL_MS) return
      if (recentAuthReveals.has(entry.dedupeKey)) return
      recordRecentAuthReveal(entry.dedupeKey, now)
      void revealAuthInSidebar(entry)
    }

    const handleAuthRequired = (host, event) => {
      if (disposed || !event || typeof event !== 'object') return
      if (event.ephemeral !== false) return
      if (!AUTH_CHALLENGE_CODES.has(event.code)) return
      if (typeof event.sessionId !== 'string' || !SESSION_ID_RE.test(event.sessionId)) return
      const target = resolveAuthRevealTarget(event, parseAddress)
      if (!target) return
      const now = Date.now()
      pruneAuthMaps(now)
      const dedupeKey = `${host}:${event.sessionId}:${sanitizeUrl(target.url) ?? target.url}`
      if (recentAuthReveals.has(dedupeKey)) return
      const loginHost = typeof event.loginHost === 'string' && event.loginHost ? event.loginHost : undefined
      const entry = { host, sessionId: event.sessionId, target, loginHost, dedupeKey, receivedAt: now }
      const isCurrentVisible = host === transport.current
        && document.visibilityState === 'visible'
        && !transport.getSnapshot().switching
        && current.getSnapshot().key === event.sessionId
      const pendingKey = `${host}:${event.sessionId}`
      if (!isCurrentVisible) {
        pendingAuthReveals.delete(pendingKey)
        pendingAuthReveals.set(pendingKey, entry)
        while (pendingAuthReveals.size > 32) {
          pendingAuthReveals.delete(pendingAuthReveals.keys().next().value)
        }
        return
      }
      pendingAuthReveals.delete(pendingKey)
      recordRecentAuthReveal(dedupeKey, now)
      void revealAuthInSidebar(entry)
    }

    const unbindNotifications = () => {
      offStreamState?.(); offStreamState = undefined
      offAuthRequired?.(); offAuthRequired = undefined
      boundNotifications = undefined
    }

    const bindNotifications = (candidate = notifications()) => {
      if (disposed || candidate === boundNotifications) return
      unbindNotifications()
      if (!candidate) return
      boundNotifications = candidate
      offStreamState = candidate.onStreamState?.(host => {
        if (host === transport.current) syncForeground()
      })
      offAuthRequired = candidate.onBrowserAuthRequired?.((host, event) => {
        handleAuthRequired(host, event)
      })
    }

    let conflictedLease
    const clearConflictFor = sessionId => {
      if (!conflictedLease) return
      if (sessionId === undefined || conflictedLease.sessionId === sessionId) {
        conflictedLease = undefined
      }
    }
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
    const needsPoll = (sessionId, host) => {
      if (hasMountedBrowserTab(pages, sessionId)) return true
      if (!statusStore?.getSnapshot) return true
      const state = statusStore.getSnapshot()?.get?.(sessionId)
      if (state?.running) return true
      // Legacy hosts without wakeable SSE or desktop native browser must never
      // park blocking long-polls for collapsed/unmounted tabs.
      const wakeable = Boolean(wakeChannel({ notifications })?.supports(host, 'browser_agent_command'))
      const hasNative = typeof globalThis.kodeDesktop?.browser?.request === 'function'
      if (!wakeable && !hasNative) return false
      if (selection?.sessionId === sessionId && selection.host === host) return true
      // Unfocused windows avoid proactively claiming a collapsed-idle lease so
      // two windows on the same session do not fight with 409 responses.
      if (!isWindowFocused()) return false
      return hasUnmountedSidebarBrowserTab(ctx.sidebarRight, sessionId) || wakeable || hasNative
    }
    const syncForeground = () => {
      bindNotifications()
      const host = transport.current
      const browserVisible = document.visibilityState === 'visible' && !transport.getSnapshot().switching
      const candidate = browserVisible ? current.getSnapshot().key : undefined
      if (conflictedLease && (conflictedLease.sessionId !== candidate || conflictedLease.host !== host)) {
        conflictedLease = undefined
      }
      const blockedByConflict = Boolean(candidate && conflictedLease?.sessionId === candidate && conflictedLease.host === host)
      const sessionId = candidate && !blockedByConflict && needsPoll(candidate, host) ? candidate : undefined
      if (!sessionId || selection?.sessionId !== sessionId || selection.host !== host) {
        clear()
        if (sessionId) {
          const controller = new AbortController()
          const nextSelection = {
            controller,
            signal: controller.signal,
            clientId: crypto.randomUUID(),
            sessionId,
            host,
            transport,
            parseAddress,
            notifications,
            onConflict() {
              if (selection !== nextSelection) return
              selection = undefined
              conflictedLease = { host, sessionId }
              controller.abort()
            },
          }
          selection = nextSelection
          void listen(ctx.sidebarRight, pages, nextSelection)
        }
      }
      flushPendingAuthReveal()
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
    const onWindowFocus = () => {
      clearConflictFor()
      syncForeground()
    }
    const win = typeof globalThis.window?.addEventListener === 'function' ? globalThis.window : undefined
    resync = syncForeground
    clearConflict = clearConflictFor
    const stopSession = current.subscribe(syncForeground)
    const stopStatus = statusStore?.subscribe?.(syncForeground)
    const stopHost = transport.subscribe(syncAll)
    const notificationsFork = typeof scope.inject === 'function'
      ? scope.inject(['kodeNotifications'], ns => {
          if (disposed) return
          bindNotifications(ns.get?.('kodeNotifications') ?? ns.kodeNotifications)
          syncForeground()
        })
      : undefined
    document.addEventListener('visibilitychange', syncForeground)
    win?.addEventListener('focus', onWindowFocus)
    syncAll()
    return () => {
      disposed = true
      effectController.abort()
      if (resync === syncForeground) resync = undefined
      if (clearConflict === clearConflictFor) clearConflict = undefined
      notificationsFork?.dispose?.()
      unbindNotifications()
      conflictedLease = undefined
      pendingAuthReveals.clear()
      recentAuthReveals.clear()
      revealingAuth.clear()
      stopSession()
      stopStatus?.()
      stopHost()
      document.removeEventListener('visibilitychange', syncForeground)
      win?.removeEventListener('focus', onWindowFocus)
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
    clearConflict?.(sessionId)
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
