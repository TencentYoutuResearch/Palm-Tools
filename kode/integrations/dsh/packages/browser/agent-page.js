/** The agent borrows the already-mounted sidebar page and its existing browser provider. */
import { pageOperation } from './agent-page-dom.js'

const endpoint = '/api/kode/browser-agent'
const captureLimit = Math.ceil(4 * 1024 * 1024 / 3) * 4
const keyCodes = {
  Enter: 'Enter', Escape: 'Escape', Tab: 'Tab', Backspace: 'Backspace',
  ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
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

function pageUrl(element) {
  const url = element.getURL()
  if (!URL.canParse(url) || !['http:', 'https:'].includes(new URL(url).protocol)) throw new Error('Open an HTTP(S) page in the sidebar browser first.')
  return url
}

function activeTab(sidebar, sessionId) {
  if (sidebar.commandTarget(null)?.sessionId !== sessionId) throw new Error('The sidebar is no longer showing this session.')
  return sidebar.active()
}

function guestFor(page) {
  const { frame } = page
  if (frame.agent) {
    return {
      key: page,
      live: () => frame.agentReady,
      loading: () => frame.getSnapshot().loading,
      url: () => frame.getSnapshot().target?.url,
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
    evaluate: input => element.executeJavaScript(`(${pageOperation.toString()})(${JSON.stringify(input)})`, false),
    async screenshot() {
      const image = await element.capturePage()
      const prefix = 'data:image/png;base64,', uri = image.toDataURL()
      return { data: uri.startsWith(prefix) ? uri.slice(prefix.length) : '', mimeType: 'image/png' }
    },
    press: (keyCode, phase) => element.sendInputEvent({ type: phase, keyCode }),
  }
}

async function runCommand(sidebar, pages, selection, command) {
  const { request, expiresAt } = command
  if (!request || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) throw new Error('The browser request expired.')
  const signal = AbortSignal.any([selection.signal, AbortSignal.timeout(Math.max(1, Math.min(12000, expiresAt - Date.now())))])
  const selected = activeTab(sidebar, selection.sessionId)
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
      throw new Error('The selected sidebar browser tab changed. Take a new snapshot.')
    }
    return active
  }
  const boundPage = () => {
    const entry = pages.get(selection.sessionId)?.get(tabId)
    return entry?.host === selection.host ? entry.page : undefined
  }
  if (request.action === 'navigate') {
    const raw = typeof request.url === 'string' && request.url.length <= 8192 && URL.canParse(request.url) ? new URL(request.url) : undefined
    if (!raw || !['http:', 'https:'].includes(raw.protocol) || raw.username || raw.password) throw new Error('Enter an HTTP(S) address without embedded credentials.')
    const target = selection.parseAddress(raw.href, location.origin)
    if (!target.ok) throw new Error('This address is unavailable in the sidebar browser.')
    if (selected?.kind !== 'browser') {
      sidebar.openTab('browser', { params: { url: target.target.url } })
      tabId = undefined
      const opened = await until(() => {
        const tab = current()
        return tab?.kind === 'browser' ? tab : undefined
      }, signal)
      selection.tabId = tabId = opened.id
      if (!sidebar.isExpanded()) sidebar.toggleExpanded()
    } else {
      if (!sidebar.isExpanded()) sidebar.toggleExpanded()
      const page = await until(() => { current(); return boundPage() }, signal)
      page.frame.loadUrl(target.target)
    }
    selection.snapshot = undefined
    return until(() => {
      current()
      const page = boundPage()
      const state = page?.frame.getSnapshot()
      if (state?.error) throw new Error('The sidebar browser could not load the page.')
      if (page && state?.address === 'observed' && !state.loading && guestFor(page)?.live()) return { url: state.target.url, title: state.target.title }
    }, signal)
  }
  if (!['snapshot', 'click', 'type', 'press', 'scroll', 'screenshot'].includes(request.action)) throw new Error('Unknown sidebar browser request.')
  if (selected?.kind !== 'browser' || !sidebar.isExpanded()) throw new Error('Open the sidebar browser in this session first.')
  signal.throwIfAborted()
  const page = boundPage()
  const guest = page && guestFor(page)
  if (!guest?.live() || guest.loading()) throw new Error('The sidebar browser is still loading.')
  const url = guest.url()
  if (!url) throw new Error('Open an HTTP(S) page in the sidebar browser first.')
  const assertPage = () => {
    current()
    if (!sidebar.isExpanded() || boundPage() !== page || !guest.live() || guest.url() !== url) {
      throw new Error('The sidebar browser page changed.')
    }
  }
  if (request.action === 'screenshot') {
    const { changed, data, mimeType } = await guest.screenshot({ url })
    assertPage()
    if (changed) throw new Error('The sidebar browser page changed.')
    if (typeof data !== 'string' || !data || data.length > captureLimit || mimeType !== 'image/png') throw new Error('The sidebar screenshot was empty or too large.')
    return { data, mimeType }
  }
  const snapshot = selection.snapshot
  const reference = snapshot?.refs.get(request.ref)
  if (request.action === 'click' &&
      (!reference || snapshot.guest !== guest.key || snapshot.url !== url)) throw new Error('Take a new sidebar browser snapshot before using this control.')
  if (request.action === 'type' && (typeof request.text !== 'string' || !request.text || request.text.length > 16384)) throw new Error('A browser text value of at most 16,384 characters is required.')
  if (request.action === 'scroll' && !['up', 'down'].includes(request.direction)) throw new Error('Choose up or down to scroll the sidebar browser.')
  if (request.action === 'press' && !Object.hasOwn(keyCodes, request.key)) throw new Error('The sidebar browser does not support this key.')
  const expected = reference ? { url, documentId: snapshot.documentId } : { url }
  const snapshotId = request.action === 'snapshot' ? crypto.randomUUID() : undefined
  const args = { action: request.action, expected, ref: reference, snapshotId, text: request.text, direction: request.direction }
  const result = await guest.evaluate(args)
  // Clicks may navigate. The operation was validated in the old document, so report its result without reading the next page.
  if (request.action === 'click') current()
  else assertPage()
  if (result?.changed) throw new Error('The browser control changed. Take a new snapshot.')
  if (result?.error) throw new Error(result.error)
  if (request.action === 'snapshot') {
    if (result?.url !== url || !Number.isFinite(result.documentId) || !Array.isArray(result.elements)) throw new Error('The sidebar browser page changed.')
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
    const pressed = await guest.press(keyCode, 'keyDown', expected)
    if (pressed?.changed) throw new Error('The sidebar browser page changed.')
    // Release the key in the guest that received it, even if Enter causes a navigation.
    if (guest.live()) await guest.press(keyCode, 'keyUp', expected)
  }
  return { ok: true }
}

async function send(selection, action, data, signal) {
  const fetchPage = selection.transport
    ? (url, init) => selection.transport.fetch(url, init, selection.host)
    : fetch
  const response = await fetchPage(endpoint, {
    method: 'POST', credentials: 'same-origin', cache: 'no-store',
    headers: { 'content-type': 'application/json', 'x-kode-browser-agent': '1' },
    body: JSON.stringify({ action, sessionId: selection.sessionId, clientId: selection.clientId, ...data }),
    signal, keepalive: action === 'release',
  })
  if (!response.ok) throw Object.assign(new Error('The sidebar browser connection is unavailable.'), { status: response.status })
  return action === 'poll' ? response.json() : undefined
}

async function execute(sidebar, pages, selection, command) {
  let completed
  try {
    completed = { result: await runCommand(sidebar, pages, selection, command) }
  } catch (error) {
    completed = { error: typeof error?.message === 'string' ? error.message.slice(0, 400) : 'The sidebar browser operation did not complete.' }
  }
  if (!selection.signal.aborted) await send(selection, 'result', { id: command.id, ...completed }, AbortSignal.any([selection.signal, AbortSignal.timeout(12000)]))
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

async function listen(sidebar, pages, selection) {
  const { signal } = selection
  const service = wakeChannel(selection), bell = alarm(signal)
  const ready = () => Boolean(service?.supports(selection.host, 'browser_agent_command'))
  let legacy = false, blocking, switching = false
  const offCommand = service?.onBrowserAgentCommand((host, event) => {
    if (host !== selection.host || event?.sessionId !== selection.sessionId) return
    if (event.clientId != null && event.clientId !== selection.clientId) return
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
            await execute(sidebar, pages, selection, command)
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
        await execute(sidebar, pages, selection, command)
      } catch (error) {
        blocking = undefined
        due = true
        if (signal.aborted) return
        if (switching) { switching = false; continue }
        await wait([403, 404].includes(error.status) ? 30000 : 1800, signal)
      }
    }
  } finally { offCommand?.(); offState?.() }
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
    const clear = () => {
      const active = selection
      selection = undefined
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
    const sync = () => {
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
    resync = sync
    const stopSession = current.subscribe(sync)
    const stopStatus = statusStore?.subscribe?.(sync)
    const stopHost = transport.subscribe(sync)
    document.addEventListener('visibilitychange', sync)
    sync()
    return () => {
      if (resync === sync) resync = undefined
      stopSession()
      stopStatus?.()
      stopHost()
      document.removeEventListener('visibilitychange', sync)
      clear()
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
