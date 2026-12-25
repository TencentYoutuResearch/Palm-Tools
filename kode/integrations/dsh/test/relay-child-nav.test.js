import { headlessArgs, resolveChrome } from './headless-chrome.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'
import { openSessionTarget } from '../packages/transport/navigation.js'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
const stylesSource = readFileSync(new URL('../src/agent-client/styles.js', import.meta.url), 'utf8')
const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) })
const kodeT = (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => (n in params ? String(params[n]) : m)) : key

const between = (start, end) => {
  const from = source.indexOf(start)
  assert.ok(from >= 0, `missing slice start: ${start}`)
  const to = source.indexOf(end, from)
  assert.ok(to > from, `missing slice end: ${end}`)
  return source.slice(from, to)
}

function collectNodes(node, predicate, out = []) {
  if (Array.isArray(node)) {
    for (const item of node) collectNodes(item, predicate, out)
    return out
  }
  if (!node || typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  collectNodes(node.children, predicate, out)
  return out
}

function textOf(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object') return textOf(node.children)
  return ''
}

function hasNestedButtons(node, insideButton = false) {
  if (Array.isArray(node)) return node.some(item => hasNestedButtons(item, insideButton))
  if (!node || typeof node !== 'object') return false
  const isBtn = node.type === 'button'
  if (insideButton && isBtn) return true
  return hasNestedButtons(node.children, insideButton || isBtn)
}

function extractCss(rawStylesJs) {
  const start = rawStylesJs.indexOf('style.textContent = `')
  assert.ok(start >= 0)
  const bodyStart = start + 'style.textContent = `'.length
  const bodyEnd = rawStylesJs.lastIndexOf('`')
  assert.ok(bodyEnd > bodyStart)
  return rawStylesJs.slice(bodyStart, bodyEnd)
}

function createCommunicationPanelScope(overrides = {}) {
  const scope = {
    h, kodeT, React: { Fragment: 'fragment' },
    setTimeout, clearTimeout, queueMicrotask,
    useSyncExternalStore: (_sub, get) => get(), useEffect() {},
    useState: v => [v, () => {}],
    useRef: v => ({ current: v }),
    refreshNames() {},
    useWorkspaceDirectory: () => ({ current: 'local', hosts: [{ id: 'local', sessions: [] }] }),
    useBotsData: () => ({ bots: [], agents: [] }),
    botOfSession: () => undefined,
    useAvatarRules: () => ({ rules: [], loaded: true }),
    useAvatarLibrary: () => ({ avatars: [], loaded: true }),
    AgentAvatar: 'AgentAvatar', BotAvatar: 'BotAvatar', Tooltip: 'Tooltip', Toast: 'Toast',
    IconPaperPlaneOutlineRegular: 'plane', IconMailReadOutlineRegular: 'mail-read', IconChevronDownOutlineRegular: 'chevron', IconInfoOutlineRegular: 'info',
    PanelList: 'PanelList', PanelMarkdown: 'PanelMarkdown', cardKey: id => id,
    workspaceDirectoryStore: { getSnapshot: () => ({ current: 'local', hosts: [] }) },
    transport: { current: 'local' },
    ...overrides,
  }
  vm.runInNewContext([
    between('  const deliveryStatusLabels =', '\n') + '\n',
    between('  function useNames(', '  // Presentation only'),
    between('  const relayKinds = {', '  // Agent prose reads'),
    between('  function showPeerNavigationError(', '  function RelayToggle('),
    between('  function SessionPanelRow(', '  function SessionGitLocation('),
    between('  function relayKind(', '  function KodeCommunication('),
  ].join('\n'), scope)
  return scope
}

test('profile card CommunicationRows + SessionPanelRow: jump-to-message row keeps independent peer button with no nesting, no inline detail, and no blue underline CSS', async () => {
  const opened = []
  let dismissed = 0
  const scrolled = []
  const attrs = new Map()
  const targetEl = {
    isConnected: true,
    offsetWidth: 100,
    parentElement: null,
    hasAttribute: name => attrs.has(name),
    setAttribute: (name, val) => attrs.set(name, val),
    removeAttribute: name => attrs.delete(name),
    closest: () => null,
    scrollIntoView: opts => scrolled.push(opts),
  }
  const fakeDoc = {
    querySelector: sel => sel.includes('data-conversation-session="s-self"') ? {
      querySelectorAll: inner => inner.includes('data-kode-relay-id="m1"') ? [targetEl] : [],
      querySelector: inner => inner.includes('data-kode-relay-id="m1"') ? targetEl : null,
    } : (sel === '[data-conversation-session]' ? {} : null),
  }
  const directory = {
    nodeId: 'local',
    sessions: [
      { address: { node_id: 'local', session_id: 's-peer' }, title: 'DeepSeek 协助', agent: 'tcodex', agent_type: 'codex', model: 'deepseek-v4.1-flash' },
      { address: { node_id: 'remote-node', session_id: 's-remote' }, title: '远端节点会话' },
    ],
    error: '',
  }
  const local = { byId: { 's-self': { title: '当前会话' }, 's-peer': { title: 'DeepSeek 协助' } } }
  let noticeState = null
  const scope = createCommunicationPanelScope({
    document: fakeDoc,
    useState: v => [noticeState ?? v, next => { noticeState = typeof next === 'function' ? next(noticeState) : next }],
    namesStore: { subscribe() {}, getSnapshot: () => directory },
    switchHost: (_, { sessionId }) => opened.push(sessionId),
  })

  const expand = node => !node || typeof node !== 'object' ? node : Array.isArray(node) ? node.map(expand) : typeof node.type === 'function' ? expand(node.type(node.props)) : { ...node, children: expand(node.children) }
  const messages = [
    { id: 'm1', direction: 'sent', nodeId: 'local', sessionId: 's-peer', title: '派发任务', content: 'details' },
    { id: 'm2', direction: 'received', nodeId: 'remote-node', sessionId: 's-remote', title: '远端消息', content: 'remote' },
  ]
  const tree = scope.CommunicationRows({
    sessionId: 's-self',
    sessions: { list: { subscribe() {}, getSnapshot: () => local } },
    messages,
    dismissOverlay: () => { dismissed += 1 },
  })
  assert.equal(collectNodes(tree, n => n.props?.className === 'kode-panel-detail').length, 0, 'CommunicationRows never renders inline .kode-panel-detail')
  const panelList = collectNodes(tree, n => n.type === 'PanelList')[0]
  assert.ok(panelList, 'CommunicationRows renders through PanelList, not DisclosurePanelRows')

  const localRowEl = panelList.props.renderRow(messages[0])
  const remoteRowEl = panelList.props.renderRow(messages[1])
  assert.equal(localRowEl.props.detailInteractive, true)
  assert.equal(localRowEl.props.expanded, undefined, 'jump row omits disclosure expanded state')
  assert.equal(remoteRowEl.props.detailInteractive, false)
  assert.equal(remoteRowEl.props.expanded, undefined)

  // Trailing glyph is RelayLocateIcon (not IconChevronDownOutlineRegular)
  const trailingIcon = expand(localRowEl.props.trailing)
  assert.equal(trailingIcon.type, 'svg')
  assert.equal(trailingIcon.props['data-relay-jump-icon'], '')
  assert.equal(collectNodes(trailingIcon, n => n.type === 'chevron').length, 0)

  // Local peer renders split row with independent .kode-panel-split-chevron button inside [data-row-part=trailing][data-split-chevron]
  const splitRow = expand(localRowEl)
  assert.equal(hasNestedButtons(splitRow), false, 'split SessionPanelRow must never nest buttons')

  const trailingWrap = collectNodes(splitRow, n => n.props?.['data-row-part'] === 'trailing')[0]
  assert.ok(trailingWrap)
  assert.equal(trailingWrap.props['data-split-chevron'], '')
  const jumpActionBtn = collectNodes(trailingWrap, n => n.type === 'button' && n.props?.className === 'kode-panel-split-chevron')[0]
  assert.ok(jumpActionBtn, 'split row upgrades trailing locate glyph to independent high-priority button')
  assert.equal(jumpActionBtn.props['aria-expanded'], undefined)

  // Clicking trailing jump button stops propagation, scrolls target relay into view, highlights it, and does NOT jump to peer
  let actionStopped = false
  jumpActionBtn.props.onClick({ stopPropagation() { actionStopped = true } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(actionStopped, true)
  assert.equal(scrolled.length, 1)
  assert.deepEqual({ ...scrolled[0] }, { behavior: 'smooth', block: 'center' })
  assert.equal(attrs.has('data-kode-relay-highlight'), true)
  assert.equal(dismissed, 1)
  assert.deepEqual(opened, [])

  // Clicking missing target (m2) fails gracefully with gentle Toast notice and does not throw or render .kode-panel-detail
  const remoteRow = expand(remoteRowEl)
  assert.equal(hasNestedButtons(remoteRow), false)
  const remoteBtn = collectNodes(remoteRow, n => n.type === 'button' && n.props?.['data-row-part'] === 'body')[0]
  remoteBtn.props.onClick({})
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(noticeState?.text, '暂未在当前会话中找到该通信消息')
  const withNotice = scope.CommunicationRows({
    sessionId: 's-self',
    sessions: { list: { subscribe() {}, getSnapshot: () => local } },
    messages,
  })
  const toastNode = collectNodes(withNotice, n => n.type === 'Toast')[0]
  assert.ok(toastNode, 'missing target renders gentle Toast notice')
  assert.equal(toastNode.props.text, '暂未在当前会话中找到该通信消息')
  assert.equal(collectNodes(withNotice, n => n.props?.className === 'kode-panel-detail').length, 0)

  // Clicking peer link stops propagation and opens peer without triggering in-session jump
  const peerBtn = collectNodes(splitRow, n => n.type === 'button' && n.props?.className === 'kode-relay-peer-link')[0]
  assert.ok(peerBtn)
  assert.equal(collectNodes(peerBtn, n => n.props?.className === 'kode-relay-peer-ext').length, 0, 'profile card peer link adds no extra width icon')
  let peerStopped = false
  peerBtn.props.onClick({ stopPropagation() { peerStopped = true } })
  assert.equal(peerStopped, true)
  assert.equal(scrolled.length, 1)
  assert.deepEqual(opened, ['s-peer'])

  // Styles: no #3d6ff5 blue color and no underline on .kode-relay-peer-link:hover, plus reduced-motion highlight CSS
  const peerLinkCss = stylesSource.slice(stylesSource.indexOf('.kode-relay-peer-link{'), stylesSource.indexOf('.kode-panel-detail{'))
  assert.doesNotMatch(peerLinkCss, /#3d6ff5/i, '.kode-relay-peer-link hover must not use #3d6ff5 blue')
  assert.doesNotMatch(peerLinkCss, /text-decoration:\s*underline/i, '.kode-relay-peer-link hover must not use underline')
  assert.match(stylesSource, /\[data-kode-panel-row\]>\[data-row-part=trailing\]\[data-split-chevron\]\{[^}]*z-index:3;[^}]*opacity:0;pointer-events:none/)
  assert.match(stylesSource, /\[data-kode-relay-highlight\]\{[^}]*animation:kode-relay-jump-flash/)
  assert.match(stylesSource, /@media\(prefers-reduced-motion:reduce\)\{\[data-kode-relay-highlight\]\{animation:none;/)

  // Verify jumpToRelayMessage across collapsed beforematch unfold, loadThrough/loadOlder history loading, reduced motion, and safe fallback
  const makeEl = (parent = null, initialAttrs = {}) => {
    const map = new Map(Object.entries(initialAttrs))
    const listeners = new Map()
    const elScrolled = []
    const el = {
      isConnected: true,
      offsetWidth: 42,
      parentElement: parent,
      scrolled: elScrolled,
      hasAttribute: k => map.has(k),
      setAttribute: (k, v) => map.set(k, v),
      removeAttribute: k => map.delete(k),
      addEventListener: (t, fn) => listeners.set(t, fn),
      dispatchEvent: ev => { listeners.get(ev.type)?.(ev); return true },
      closest: sel => {
        if (sel !== '[hidden]') return null
        let cur = el
        while (cur) { if (cur.hasAttribute('hidden')) return cur; cur = cur.parentElement }
        return null
      },
      scrollIntoView: opts => elScrolled.push({ ...opts }),
    }
    return el
  }

  // 1. Collapsed turn-process + step-process ancestors unfold via beforematch outermost-first before scrolling
  const revealOrder = []
  const outerHidden = makeEl(null, { hidden: 'until-found' })
  outerHidden.addEventListener('beforematch', () => { revealOrder.push('outer'); outerHidden.removeAttribute('hidden') })
  const innerHidden = makeEl(outerHidden, { hidden: 'until-found' })
  innerHidden.addEventListener('beforematch', () => { revealOrder.push('inner'); innerHidden.removeAttribute('hidden') })
  const collapsedTarget = makeEl(innerHidden)
  const doc1 = {
    querySelector: sel => sel.includes('data-conversation-session="s1"') ? {
      querySelectorAll: inner => inner.includes('data-kode-relay-id="r-collapsed"') ? [collapsedTarget] : [],
    } : (sel === '[data-conversation-session]' ? {} : null),
  }
  let located = 0
  const ok1 = await scope.jumpToRelayMessage({
    row: { id: 'r-collapsed' },
    sessionId: 's1',
    doc: doc1,
    onLocated: () => { located += 1 },
    onUnavailable: assert.fail,
  })
  assert.equal(ok1, true)
  assert.deepEqual(revealOrder, ['outer', 'inner'])
  assert.equal(located, 1)
  assert.deepEqual(collapsedTarget.scrolled, [{ behavior: 'smooth', block: 'center' }])
  assert.equal(collapsedTarget.hasAttribute('data-kode-relay-highlight'), true)

  // 2. Unloaded history with eventSeq calls session.loadThrough(eventSeq)
  let loadedSeq = null
  const olderEl = makeEl()
  const doc2 = {
    querySelector: sel => sel.includes('data-conversation-session="s2"') ? {
      querySelectorAll: inner => loadedSeq !== null && inner.includes('data-kode-relay-id="r-old"') ? [olderEl] : [],
    } : (sel === '[data-conversation-session]' ? {} : null),
  }
  const sessions2 = {
    binding: id => id === 's2' ? {
      session: {
        getSnapshot: () => ({ openState: 'open', hasMore: loadedSeq === null, baseSeq: loadedSeq === null ? 50 : 10 }),
        loadThrough: async seq => { loadedSeq = seq },
      },
    } : undefined,
  }
  const ok2 = await scope.jumpToRelayMessage({
    row: { id: 'r-old', eventSeq: 12 },
    sessionId: 's2',
    sessions: sessions2,
    doc: doc2,
    onUnavailable: assert.fail,
  })
  assert.equal(ok2, true)
  assert.equal(loadedSeq, 12)
  assert.equal(olderEl.scrolled.length, 1)

  // 3. Legacy projection without eventSeq pages via loadOlder and falls back to [data-chat-call-id]
  let olderPages = 0
  const callEl = makeEl()
  const doc3 = {
    querySelector: sel => sel.includes('data-conversation-session="s3"') ? {
      querySelectorAll: inner => olderPages >= 2 && inner.includes('data-chat-call-id="call-mcp-1"') ? [callEl] : [],
    } : (sel === '[data-conversation-session]' ? {} : null),
  }
  const sessions3 = {
    binding: () => ({
      session: {
        getSnapshot: () => ({ openState: 'open', hasMore: olderPages < 4, baseSeq: 100 - olderPages * 20 }),
        loadOlder: async () => { olderPages += 1 },
      },
    }),
  }
  const ok3 = await scope.jumpToRelayMessage({
    row: { id: 'r-mcp', callId: 'call-mcp-1' },
    sessionId: 's3',
    sessions: sessions3,
    doc: doc3,
    onUnavailable: assert.fail,
  })
  assert.equal(ok3, true)
  assert.equal(olderPages, 2)
  assert.equal(callEl.scrolled.length, 1)

  // 4. Reduced motion switches scrollIntoView behavior to 'auto' and missing target triggers onUnavailable safely
  const origMatchMedia = scope.matchMedia
  try {
    scope.matchMedia = q => ({ matches: q.includes('prefers-reduced-motion: reduce') })
    const reducedEl = makeEl()
    const doc4 = { querySelector: () => null, querySelectorAll: inner => inner.includes('data-kode-relay-id="r-rm"') ? [reducedEl] : [] }
    const ok4 = await scope.jumpToRelayMessage({ row: { id: 'r-rm' }, sessionId: 's4', doc: doc4, onUnavailable: assert.fail })
    assert.equal(ok4, true)
    assert.deepEqual(reducedEl.scrolled, [{ behavior: 'auto', block: 'center' }])
  } finally {
    scope.matchMedia = origMatchMedia
  }

  let unavailableCalls = 0
  const docMiss = { querySelector: () => null, querySelectorAll: () => [] }
  const okMiss = await scope.jumpToRelayMessage({
    row: { id: 'r-pruned' },
    sessionId: 's-miss',
    sessions: { binding: () => ({ session: { getSnapshot: () => ({ openState: 'open', hasMore: false }), loadOlder: assert.fail } }) },
    doc: docMiss,
    onUnavailable: () => { unavailableCalls += 1 },
  })
  assert.equal(okMiss, false)
  assert.equal(unavailableCalls, 1)
})

test('CommunicationRows: switching sessionId or unmounting cancels deferred loadThrough without stale callbacks, notice, or DOM scroll/highlight', async () => {
  const createDeferred = () => {
    let resolve
    const promise = new Promise(r => { resolve = r })
    return { promise, resolve }
  }
  const makeTarget = () => {
    const attrs = new Map()
    const scrolled = []
    return {
      isConnected: true,
      offsetWidth: 80,
      parentElement: null,
      scrolled,
      hasAttribute: k => attrs.has(k),
      setAttribute: (k, v) => attrs.set(k, v),
      removeAttribute: k => attrs.delete(k),
      closest: () => null,
      scrollIntoView: opts => scrolled.push({ ...opts }),
    }
  }

  const oldSwitchTarget = makeTarget()
  const newSessionTarget = makeTarget()
  const unmountTarget = makeTarget()
  let oldSwitchLoaded = false
  let unmountHitLoaded = false

  const fakeDoc = {
    querySelector: sel => {
      if (sel.includes('data-conversation-session="s-old"')) {
        return {
          querySelectorAll: inner => oldSwitchLoaded && inner.includes('data-kode-relay-id="m-old-hit"') ? [oldSwitchTarget] : [],
          querySelector: inner => oldSwitchLoaded && inner.includes('data-kode-relay-id="m-old-hit"') ? oldSwitchTarget : null,
        }
      }
      if (sel.includes('data-conversation-session="s-old-miss"')) {
        return { querySelectorAll: () => [], querySelector: () => null }
      }
      if (sel.includes('data-conversation-session="s-new"')) {
        return {
          querySelectorAll: inner => inner.includes('data-kode-relay-id="m-new"') ? [newSessionTarget] : [],
          querySelector: inner => inner.includes('data-kode-relay-id="m-new"') ? newSessionTarget : null,
        }
      }
      if (sel.includes('data-conversation-session="s-unmount-hit"')) {
        return {
          querySelectorAll: inner => unmountHitLoaded && inner.includes('data-kode-relay-id="m-unmount-hit"') ? [unmountTarget] : [],
          querySelector: inner => unmountHitLoaded && inner.includes('data-kode-relay-id="m-unmount-hit"') ? unmountTarget : null,
        }
      }
      if (sel.includes('data-conversation-session="s-unmount-miss"')) {
        return { querySelectorAll: () => [], querySelector: () => null }
      }
      return sel === '[data-conversation-session]' ? {} : null
    },
  }

  const directory = {
    nodeId: 'local',
    sessions: [{ address: { node_id: 'local', session_id: 's-peer' }, title: 'DeepSeek 协助' }],
    error: '',
  }
  const local = {
    byId: {
      's-old': { title: '旧会话' },
      's-old-miss': { title: '旧会话缺失目标' },
      's-new': { title: '新会话' },
      's-unmount-hit': { title: '待卸载会话' },
      's-unmount-miss': { title: '待卸载缺失目标会话' },
      's-peer': { title: 'DeepSeek 协助' },
    },
  }

  const hooksRef = {
    current: {
      useState: v => [v, () => {}],
      useRef: v => ({ current: v }),
      useEffect() {},
    },
  }
  const scope = createCommunicationPanelScope({
    document: fakeDoc,
    namesStore: { subscribe() {}, getSnapshot: () => directory },
    useState: init => hooksRef.current.useState(init),
    useRef: init => hooksRef.current.useRef(init),
    useEffect: (fn, deps) => hooksRef.current.useEffect(fn, deps),
  })

  let onLocatedCalls = 0
  let onUnavailableCalls = 0
  const origJump = scope.jumpToRelayMessage
  scope.jumpToRelayMessage = opts => origJump({
    ...opts,
    onLocated: (...args) => { onLocatedCalls += 1; return opts?.onLocated?.(...args) },
    onUnavailable: (...args) => { onUnavailableCalls += 1; return opts?.onUnavailable?.(...args) },
  })

  const depsEqual = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
  const mountRows = initialProps => {
    const fiber = { states: [], refs: [], effects: [], unmounted: false }
    let latestProps = initialProps
    let tree = null
    const renderOnce = props => {
      latestProps = props
      let stateIdx = 0, refIdx = 0, effectIdx = 0
      const pendingEffects = []
      let mutatedDuringRender = false
      hooksRef.current = {
        useState(init) {
          const idx = stateIdx++
          if (!(idx in fiber.states)) fiber.states[idx] = typeof init === 'function' ? init() : init
          const setState = next => {
            const prev = fiber.states[idx]
            const resolved = typeof next === 'function' ? next(prev) : next
            if (!Object.is(prev, resolved)) {
              fiber.states[idx] = resolved
              mutatedDuringRender = true
            }
          }
          return [fiber.states[idx], setState]
        },
        useRef(init) {
          const idx = refIdx++
          if (!(idx in fiber.refs)) fiber.refs[idx] = { current: init }
          return fiber.refs[idx]
        },
        useEffect(create, deps) {
          const idx = effectIdx++
          const prev = fiber.effects[idx]
          if (!prev || !deps || !depsEqual(prev.deps, deps)) {
            pendingEffects.push({ idx, create, deps })
          }
        },
      }
      tree = scope.CommunicationRows(props)
      mutatedDuringRender = false
      for (const { idx, create, deps } of pendingEffects) {
        fiber.effects[idx]?.cleanup?.()
        const cleanup = create()
        fiber.effects[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
      }
      if (mutatedDuringRender && !fiber.unmounted) {
        renderOnce(latestProps)
      }
      return tree
    }
    renderOnce(initialProps)
    return {
      get tree() { return tree },
      getNotice: () => fiber.states[0] ?? null,
      rerender: nextProps => renderOnce(nextProps ?? latestProps),
      unmount() {
        if (fiber.unmounted) return
        fiber.unmounted = true
        for (const slot of fiber.effects) slot?.cleanup?.()
        fiber.effects.length = 0
      },
    }
  }

  const expand = node => !node || typeof node !== 'object' ? node : Array.isArray(node) ? node.map(expand) : typeof node.type === 'function' ? expand(node.type(node.props)) : { ...node, children: expand(node.children) }
  const clickJumpRow = (tree, row) => {
    const panelList = collectNodes(tree, n => n.type === 'PanelList')[0]
    assert.ok(panelList)
    const rendered = expand(panelList.props.renderRow(row))
    const btn = collectNodes(rendered, n => n.type === 'button' && n.props?.className === 'kode-panel-split-chevron')[0]
      ?? collectNodes(rendered, n => n.type === 'button' && n.props?.['data-row-part'] === 'body')[0]
    assert.ok(btn, 'located jump trigger button for row')
    btn.props.onClick({ stopPropagation() {} })
  }
  const flushJump = async () => {
    for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve))
  }

  const deferredSwitchHit = createDeferred()
  const deferredSwitchMiss = createDeferred()
  const deferredUnmountHit = createDeferred()
  const deferredUnmountMiss = createDeferred()
  let loadOlderCalls = 0
  let loadThroughCalls = []

  const sessions = {
    list: { subscribe() {}, getSnapshot: () => local },
    binding: id => {
      if (id === 's-old') {
        return {
          session: {
            getSnapshot: () => ({ openState: 'open', hasMore: !oldSwitchLoaded, baseSeq: oldSwitchLoaded ? 1 : 50 }),
            loadThrough: seq => { loadThroughCalls.push([id, seq]); return deferredSwitchHit.promise },
            loadOlder: async () => { loadOlderCalls += 1 },
          },
        }
      }
      if (id === 's-old-miss') {
        return {
          session: {
            getSnapshot: () => ({ openState: 'open', hasMore: true, baseSeq: 50 }),
            loadThrough: seq => { loadThroughCalls.push([id, seq]); return deferredSwitchMiss.promise },
            loadOlder: async () => { loadOlderCalls += 1 },
          },
        }
      }
      if (id === 's-unmount-hit') {
        return {
          session: {
            getSnapshot: () => ({ openState: 'open', hasMore: !unmountHitLoaded, baseSeq: unmountHitLoaded ? 1 : 50 }),
            loadThrough: seq => { loadThroughCalls.push([id, seq]); return deferredUnmountHit.promise },
            loadOlder: async () => { loadOlderCalls += 1 },
          },
        }
      }
      if (id === 's-unmount-miss') {
        return {
          session: {
            getSnapshot: () => ({ openState: 'open', hasMore: true, baseSeq: 50 }),
            loadThrough: seq => { loadThroughCalls.push([id, seq]); return deferredUnmountMiss.promise },
            loadOlder: async () => { loadOlderCalls += 1 },
          },
        }
      }
      return undefined
    },
  }

  const oldRows = [
    { id: 'm-old-hit', eventSeq: 12, direction: 'sent', nodeId: 'local', sessionId: 's-peer', title: '历史消息命中' },
    { id: 'm-old-immediate-miss', direction: 'received', nodeId: 'remote-node', sessionId: 's-remote', title: '缺失消息' },
  ]
  const oldMissRows = [
    { id: 'm-old-miss', eventSeq: 9, direction: 'sent', nodeId: 'local', sessionId: 's-peer', title: '历史消息缺失' },
  ]
  const newRows = [
    { id: 'm-new', direction: 'sent', nodeId: 'local', sessionId: 's-peer', title: '新会话消息' },
  ]

  // ── Case 1a: Switch sessionId while deferred loadThrough (whose old DOM node later appears) is in flight ──
  let dismissed = 0
  const host = mountRows({
    sessionId: 's-old',
    sessions,
    messages: oldRows,
    dismissOverlay: () => { dismissed += 1 },
  })

  // Populate an existing unavailable notice on s-old first to verify sessionId switch clears it immediately
  clickJumpRow(host.tree, oldRows[1])
  await flushJump()
  assert.equal(onUnavailableCalls, 1)
  assert.equal(host.getNotice()?.text, '暂未在当前会话中找到该通信消息')
  assert.equal(collectNodes(host.rerender(), n => n.type === 'Toast').length, 1)

  onLocatedCalls = 0
  onUnavailableCalls = 0
  dismissed = 0
  loadOlderCalls = 0

  // Trigger deferred loadThrough(12) on s-old, then switch sessionId -> s-new before loadThrough resolves
  clickJumpRow(host.tree, oldRows[0])
  assert.deepEqual(loadThroughCalls, [['s-old', 12]])

  host.rerender({
    sessionId: 's-new',
    sessions,
    messages: newRows,
    dismissOverlay: () => { dismissed += 1 },
  })
  assert.equal(host.getNotice(), null, 'switching sessionId clears prior notice immediately')
  assert.equal(collectNodes(host.tree, n => n.type === 'Toast').length, 0)

  oldSwitchLoaded = true
  deferredSwitchHit.resolve()
  await flushJump()

  assert.equal(onLocatedCalls, 0, 'resolved old loadThrough after sessionId switch must not call onLocated')
  assert.equal(onUnavailableCalls, 0, 'resolved old loadThrough after sessionId switch must not call onUnavailable')
  assert.equal(dismissed, 0, 'resolved old loadThrough after sessionId switch must not dismiss overlay')
  assert.equal(loadOlderCalls, 0, 'resolved old loadThrough after sessionId switch must not continue paging loadOlder')
  assert.equal(host.getNotice(), null, 'resolved old loadThrough after sessionId switch must not update notice')
  assert.equal(collectNodes(host.rerender(), n => n.type === 'Toast').length, 0)
  assert.equal(oldSwitchTarget.scrolled.length, 0, 'resolved old loadThrough after sessionId switch must not scroll old node')
  assert.equal(oldSwitchTarget.hasAttribute('data-kode-relay-highlight'), false, 'resolved old loadThrough after sessionId switch must not highlight old node')

  // ── Case 1b: Switch sessionId while deferred loadThrough (whose target remains missing) is in flight ──
  host.rerender({
    sessionId: 's-old-miss',
    sessions,
    messages: oldMissRows,
    dismissOverlay: () => { dismissed += 1 },
  })
  clickJumpRow(host.tree, oldMissRows[0])
  assert.deepEqual(loadThroughCalls.at(-1), ['s-old-miss', 9])

  host.rerender({
    sessionId: 's-new',
    sessions,
    messages: newRows,
    dismissOverlay: () => { dismissed += 1 },
  })
  deferredSwitchMiss.resolve()
  await flushJump()

  assert.equal(onUnavailableCalls, 0, 'missing target in old session must not call onUnavailable after sessionId switch')
  assert.equal(onLocatedCalls, 0)
  assert.equal(dismissed, 0)
  assert.equal(loadOlderCalls, 0, 'missing target in old session must not page loadOlder after sessionId switch')
  assert.equal(host.getNotice(), null, 'missing target in old session must not write notice into new session')
  assert.equal(collectNodes(host.rerender(), n => n.type === 'Toast').length, 0)

  // Jumping in the new active session still works normally afterwards
  clickJumpRow(host.tree, newRows[0])
  await flushJump()
  assert.equal(onLocatedCalls, 1)
  assert.equal(dismissed, 1)
  assert.equal(newSessionTarget.scrolled.length, 1)
  assert.equal(newSessionTarget.hasAttribute('data-kode-relay-highlight'), true)
  host.unmount()

  // ── Case 2a: Unmount CommunicationRows while deferred loadThrough (whose old DOM node later appears) is in flight ──
  onLocatedCalls = 0
  onUnavailableCalls = 0
  dismissed = 0
  loadOlderCalls = 0

  const unmountHitRows = [
    { id: 'm-unmount-hit', eventSeq: 21, direction: 'sent', nodeId: 'local', sessionId: 's-peer', title: '卸载前跳转命中' },
  ]
  const unmountHitHost = mountRows({
    sessionId: 's-unmount-hit',
    sessions,
    messages: unmountHitRows,
    dismissOverlay: () => { dismissed += 1 },
  })
  clickJumpRow(unmountHitHost.tree, unmountHitRows[0])
  assert.deepEqual(loadThroughCalls.at(-1), ['s-unmount-hit', 21])

  unmountHitHost.unmount()
  unmountHitLoaded = true
  deferredUnmountHit.resolve()
  await flushJump()

  assert.equal(onLocatedCalls, 0, 'resolved old loadThrough after unmount must not call onLocated')
  assert.equal(onUnavailableCalls, 0, 'resolved old loadThrough after unmount must not call onUnavailable')
  assert.equal(dismissed, 0, 'resolved old loadThrough after unmount must not dismiss overlay')
  assert.equal(loadOlderCalls, 0)
  assert.equal(unmountHitHost.getNotice(), null, 'resolved old loadThrough after unmount must not update notice')
  assert.equal(unmountTarget.scrolled.length, 0, 'resolved old loadThrough after unmount must not scroll old node')
  assert.equal(unmountTarget.hasAttribute('data-kode-relay-highlight'), false, 'resolved old loadThrough after unmount must not highlight old node')

  // ── Case 2b: Unmount CommunicationRows while deferred loadThrough (whose target remains missing) is in flight ──
  const unmountMissRows = [
    { id: 'm-unmount-miss', eventSeq: 7, direction: 'sent', nodeId: 'local', sessionId: 's-peer', title: '卸载前跳转缺失' },
  ]
  const unmountMissHost = mountRows({
    sessionId: 's-unmount-miss',
    sessions,
    messages: unmountMissRows,
    dismissOverlay: () => { dismissed += 1 },
  })
  clickJumpRow(unmountMissHost.tree, unmountMissRows[0])
  assert.deepEqual(loadThroughCalls.at(-1), ['s-unmount-miss', 7])

  unmountMissHost.unmount()
  deferredUnmountMiss.resolve()
  await flushJump()

  assert.equal(onUnavailableCalls, 0, 'missing target after unmount must not call onUnavailable')
  assert.equal(onLocatedCalls, 0)
  assert.equal(dismissed, 0)
  assert.equal(loadOlderCalls, 0, 'missing target after unmount must not page loadOlder')
  assert.equal(unmountMissHost.getNotice(), null, 'missing target after unmount must not update notice')
})

test('CommunicationRows: useLayoutEffect cleanup invalidates jump token on committed sessionId switch and unmount while aborted speculative render leaves active jump intact', async () => {
  const createDeferred = () => {
    let resolve
    const promise = new Promise(r => { resolve = r })
    return { promise, resolve }
  }
  const makeTarget = () => {
    const attrs = new Map()
    const scrolled = []
    return {
      isConnected: true,
      offsetWidth: 80,
      parentElement: null,
      scrolled,
      hasAttribute: k => attrs.has(k),
      setAttribute: (k, v) => attrs.set(k, v),
      removeAttribute: k => attrs.delete(k),
      closest: () => null,
      scrollIntoView: opts => scrolled.push({ ...opts }),
    }
  }

  const specKeepTarget = makeTarget()
  const oldHitTarget = makeTarget()
  const unmountHitTarget = makeTarget()
  let specKeepLoaded = false
  let oldHitLoaded = false
  let unmountHitLoaded = false

  const fakeDoc = {
    querySelector: sel => {
      if (sel.includes('data-conversation-session="s-spec-keep"')) {
        return {
          querySelectorAll: inner => specKeepLoaded && inner.includes('data-kode-relay-id="m-spec-hit"') ? [specKeepTarget] : [],
          querySelector: inner => specKeepLoaded && inner.includes('data-kode-relay-id="m-spec-hit"') ? specKeepTarget : null,
        }
      }
      if (sel.includes('data-conversation-session="s-race-old"')) {
        return {
          querySelectorAll: inner => oldHitLoaded && inner.includes('data-kode-relay-id="m-race-hit"') ? [oldHitTarget] : [],
          querySelector: inner => oldHitLoaded && inner.includes('data-kode-relay-id="m-race-hit"') ? oldHitTarget : null,
        }
      }
      if (sel.includes('data-conversation-session="s-race-miss"')) {
        return { querySelectorAll: () => [], querySelector: () => null }
      }
      if (sel.includes('data-conversation-session="s-race-new"')) {
        return { querySelectorAll: () => [], querySelector: () => null }
      }
      if (sel.includes('data-conversation-session="s-layout-unmount"')) {
        return {
          querySelectorAll: inner => unmountHitLoaded && inner.includes('data-kode-relay-id="m-layout-hit"') ? [unmountHitTarget] : [],
          querySelector: inner => unmountHitLoaded && inner.includes('data-kode-relay-id="m-layout-hit"') ? unmountHitTarget : null,
        }
      }
      return sel === '[data-conversation-session]' ? {} : null
    },
  }

  const directory = {
    nodeId: 'local',
    sessions: [{ address: { node_id: 'local', session_id: 's-peer' }, title: 'DeepSeek 协助' }],
    error: '',
  }
  const local = {
    byId: {
      's-spec-keep': { title: '并发保留会话' },
      's-aborted-speculative': { title: '未提交的并发渲染会话' },
      's-race-old': { title: '旧会话' },
      's-race-miss': { title: '旧会话缺失' },
      's-race-new': { title: '新会话' },
      's-layout-unmount': { title: '待卸载会话' },
      's-peer': { title: 'DeepSeek 协助' },
    },
  }

  const hooksRef = {
    current: {
      useState: v => [v, () => {}],
      useRef: v => ({ current: v }),
      useLayoutEffect() {},
      useEffect() {},
    },
  }
  const scope = createCommunicationPanelScope({
    document: fakeDoc,
    React: { Fragment: 'fragment', useLayoutEffect: (fn, deps) => hooksRef.current.useLayoutEffect(fn, deps) },
    namesStore: { subscribe() {}, getSnapshot: () => directory },
    useState: init => hooksRef.current.useState(init),
    useRef: init => hooksRef.current.useRef(init),
    useEffect: (fn, deps) => hooksRef.current.useEffect(fn, deps),
  })

  let onLocatedCalls = 0
  let onUnavailableCalls = 0
  const origJump = scope.jumpToRelayMessage
  scope.jumpToRelayMessage = opts => origJump({
    ...opts,
    onLocated: (...args) => { onLocatedCalls += 1; return opts?.onLocated?.(...args) },
    onUnavailable: (...args) => { onUnavailableCalls += 1; return opts?.onUnavailable?.(...args) },
  })

  const depsEqual = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
  const mountWithDeferredPassive = initialProps => {
    const fiber = { states: [], refs: [], layoutEffects: [], passiveEffects: [], unmounted: false }
    const passiveQueue = []
    let tree = null
    let renderPhaseSetStateCount = 0

    const renderPhaseOnly = props => {
      let stateIdx = 0, refIdx = 0
      let inRender = true
      const pendingLayout = []
      const pendingPassive = []
      let layoutIdx = 0, passiveIdx = 0
      hooksRef.current = {
        useState(init) {
          const idx = stateIdx++
          const currentVal = idx in fiber.states ? fiber.states[idx] : (typeof init === 'function' ? init() : init)
          const setState = next => {
            if (inRender) renderPhaseSetStateCount += 1
            const prev = fiber.states[idx]
            fiber.states[idx] = typeof next === 'function' ? next(prev) : next
          }
          return [currentVal, setState]
        },
        useRef(init) {
          const idx = refIdx++
          if (!(idx in fiber.refs)) fiber.refs[idx] = { current: init }
          return fiber.refs[idx]
        },
        useLayoutEffect(create, deps) {
          const idx = layoutIdx++
          const prev = fiber.layoutEffects[idx]
          if (!prev || !deps || !depsEqual(prev.deps, deps)) pendingLayout.push({ idx, create, deps })
        },
        useEffect(create, deps) {
          const idx = passiveIdx++
          const prev = fiber.passiveEffects[idx]
          if (!prev || !deps || !depsEqual(prev.deps, deps)) pendingPassive.push({ idx, create, deps })
        },
      }
      const speculativeTree = scope.CommunicationRows(props)
      inRender = false
      return { speculativeTree, pendingLayout, pendingPassive }
    }

    const renderCommit = (props, { flushPassive = true } = {}) => {
      const { speculativeTree, pendingLayout, pendingPassive } = renderPhaseOnly(props)
      tree = speculativeTree
      // Commit phase runs layout cleanups & creates synchronously; passive cleanups & creates wait until flushed.
      for (const { idx, create, deps } of pendingLayout) {
        fiber.layoutEffects[idx]?.cleanup?.()
        const cleanup = create()
        fiber.layoutEffects[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
      }
      for (const item of pendingPassive) {
        const prevCleanup = fiber.passiveEffects[item.idx]?.cleanup
        passiveQueue.push(() => {
          prevCleanup?.()
          if (fiber.unmounted) return
          const cleanup = item.create()
          fiber.passiveEffects[item.idx] = { deps: item.deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
        })
      }
      if (flushPassive) {
        while (passiveQueue.length) passiveQueue.shift()()
      }
      return tree
    }

    renderCommit(initialProps, { flushPassive: true })
    return {
      get tree() { return tree },
      get renderPhaseSetStateCount() { return renderPhaseSetStateCount },
      get pendingPassiveCount() { return passiveQueue.length },
      getToken: () => fiber.refs[0]?.current?.token,
      getNotice: () => fiber.states[0] ?? null,
      speculativeRenderAborted: nextProps => { renderPhaseOnly(nextProps) },
      rerender: (nextProps, opts) => renderCommit(nextProps, opts),
      flushPassive() { while (passiveQueue.length) passiveQueue.shift()() },
      unmountCommitOnly() {
        if (fiber.unmounted) return
        fiber.unmounted = true
        // React commits layout unmount cleanups synchronously while deferring passive unmount cleanups.
        for (const slot of fiber.layoutEffects) slot?.cleanup?.()
        fiber.layoutEffects.length = 0
        for (const slot of fiber.passiveEffects) {
          if (slot?.cleanup) passiveQueue.push(() => slot.cleanup())
        }
        fiber.passiveEffects.length = 0
      },
    }
  }

  const expand = node => !node || typeof node !== 'object' ? node : Array.isArray(node) ? node.map(expand) : typeof node.type === 'function' ? expand(node.type(node.props)) : { ...node, children: expand(node.children) }
  const clickJumpRow = (tree, row) => {
    const panelList = collectNodes(tree, n => n.type === 'PanelList')[0]
    assert.ok(panelList)
    const rendered = expand(panelList.props.renderRow(row))
    const btn = collectNodes(rendered, n => n.type === 'button' && n.props?.className === 'kode-panel-split-chevron')[0]
      ?? collectNodes(rendered, n => n.type === 'button' && n.props?.['data-row-part'] === 'body')[0]
    assert.ok(btn)
    btn.props.onClick({ stopPropagation() {} })
  }
  const flushAsync = async () => {
    for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve))
  }

  const deferredSpecKeep = createDeferred()
  const deferredHit = createDeferred()
  const deferredMiss = createDeferred()
  const deferredLayoutUnmount = createDeferred()
  let loadOlderCalls = 0
  const sessions = {
    list: { subscribe() {}, getSnapshot: () => local },
    binding: id => {
      if (id === 's-spec-keep') {
        return {
          session: {
            getSnapshot: () => ({ openState: 'open', hasMore: !specKeepLoaded, baseSeq: specKeepLoaded ? 1 : 50 }),
            loadThrough: () => deferredSpecKeep.promise,
            loadOlder: async () => { loadOlderCalls += 1 },
          },
        }
      }
      if (id === 's-race-old') {
        return {
          session: {
            getSnapshot: () => ({ openState: 'open', hasMore: !oldHitLoaded, baseSeq: oldHitLoaded ? 1 : 50 }),
            loadThrough: () => deferredHit.promise,
            loadOlder: async () => { loadOlderCalls += 1 },
          },
        }
      }
      if (id === 's-race-miss') {
        return {
          session: {
            getSnapshot: () => ({ openState: 'open', hasMore: true, baseSeq: 50 }),
            loadThrough: () => deferredMiss.promise,
            loadOlder: async () => { loadOlderCalls += 1 },
          },
        }
      }
      if (id === 's-layout-unmount') {
        return {
          session: {
            getSnapshot: () => ({ openState: 'open', hasMore: !unmountHitLoaded, baseSeq: unmountHitLoaded ? 1 : 50 }),
            loadThrough: () => deferredLayoutUnmount.promise,
            loadOlder: async () => { loadOlderCalls += 1 },
          },
        }
      }
      return undefined
    },
  }

  const specKeepRow = { id: 'm-spec-hit', eventSeq: 14, direction: 'sent', nodeId: 'local', sessionId: 's-peer', title: '并发保留跳转' }
  const oldHitRow = { id: 'm-race-hit', eventSeq: 15, direction: 'sent', nodeId: 'local', sessionId: 's-peer', title: '竞态命中' }
  const oldMissRow = { id: 'm-race-miss', eventSeq: 11, direction: 'sent', nodeId: 'local', sessionId: 's-peer', title: '竞态缺失' }
  const newRow = { id: 'm-race-new', direction: 'sent', nodeId: 'local', sessionId: 's-peer', title: '新会话' }

  // 0. Aborted/uncommitted speculative render with another sessionId must NOT mutate jumpState.current.token or cancel active jump
  let specDismissed = 0
  const specHost = mountWithDeferredPassive({
    sessionId: 's-spec-keep',
    sessions,
    messages: [specKeepRow],
    dismissOverlay: () => { specDismissed += 1 },
  })
  clickJumpRow(specHost.tree, specKeepRow)
  const tokenBeforeSpeculative = specHost.getToken()
  specHost.speculativeRenderAborted({
    sessionId: 's-aborted-speculative',
    sessions,
    messages: [newRow],
    dismissOverlay: () => { specDismissed += 1 },
  })
  assert.equal(specHost.getToken(), tokenBeforeSpeculative, 'uncommitted speculative render must not mutate jumpState.current.token')
  assert.equal(specHost.renderPhaseSetStateCount, 0)

  specKeepLoaded = true
  deferredSpecKeep.resolve()
  await flushAsync()
  assert.equal(onLocatedCalls, 1, 'active jump completes normally after discarded speculative render')
  assert.equal(specDismissed, 1)
  assert.equal(specKeepTarget.scrolled.length, 1)
  specHost.unmountCommitOnly()
  specHost.flushPassive()
  onLocatedCalls = 0
  onUnavailableCalls = 0

  // 1. Committed sessionId switch runs useLayoutEffect cleanup synchronously before passive useEffect runs (hit case)
  let dismissed = 0
  const host = mountWithDeferredPassive({
    sessionId: 's-race-old',
    sessions,
    messages: [oldHitRow],
    dismissOverlay: () => { dismissed += 1 },
  })
  clickJumpRow(host.tree, oldHitRow)

  host.rerender({
    sessionId: 's-race-new',
    sessions,
    messages: [newRow],
    dismissOverlay: () => { dismissed += 1 },
  }, { flushPassive: false })
  assert.equal(host.renderPhaseSetStateCount, 0, 'must not call setNotice synchronously during render')
  assert.ok(host.pendingPassiveCount > 0, 'passive cleanup/effect for sessionId switch is still pending')

  // Resolve loadThrough BEFORE passive cleanup runs!
  oldHitLoaded = true
  deferredHit.resolve()
  await flushAsync()

  assert.equal(onLocatedCalls, 0, 'old loadThrough resolving before passive cleanup must not trigger onLocated')
  assert.equal(onUnavailableCalls, 0)
  assert.equal(dismissed, 0)
  assert.equal(loadOlderCalls, 0)
  assert.equal(host.getNotice(), null)
  assert.equal(oldHitTarget.scrolled.length, 0, 'old target must not scroll before passive cleanup runs')
  assert.equal(oldHitTarget.hasAttribute('data-kode-relay-highlight'), false)
  host.flushPassive()

  // 2. sessionId changes while passive useEffect cleanup has NOT run yet (miss case -> must not trigger onUnavailable or notice)
  host.rerender({
    sessionId: 's-race-miss',
    sessions,
    messages: [oldMissRow],
    dismissOverlay: () => { dismissed += 1 },
  }, { flushPassive: true })
  clickJumpRow(host.tree, oldMissRow)

  host.rerender({
    sessionId: 's-race-new',
    sessions,
    messages: [newRow],
    dismissOverlay: () => { dismissed += 1 },
  }, { flushPassive: false })
  assert.equal(host.renderPhaseSetStateCount, 0)
  assert.ok(host.pendingPassiveCount > 0)

  deferredMiss.resolve()
  await flushAsync()

  assert.equal(onUnavailableCalls, 0, 'old missing loadThrough resolving before passive cleanup must not trigger onUnavailable')
  assert.equal(onLocatedCalls, 0)
  assert.equal(loadOlderCalls, 0)
  assert.equal(host.getNotice(), null, 'old missing loadThrough resolving before passive cleanup must not set notice')
  assert.equal(collectNodes(host.tree, n => n.type === 'Toast').length, 0)
  host.flushPassive()

  // 3. Unmount runs useLayoutEffect cleanup synchronously before passive unmount cleanup flushes
  const layoutRow = { id: 'm-layout-hit', eventSeq: 18, direction: 'sent', nodeId: 'local', sessionId: 's-peer', title: '同步卸载清理' }
  const unmountHost = mountWithDeferredPassive({
    sessionId: 's-layout-unmount',
    sessions,
    messages: [layoutRow],
    dismissOverlay: () => { dismissed += 1 },
  })
  clickJumpRow(unmountHost.tree, layoutRow)

  unmountHost.unmountCommitOnly()
  unmountHitLoaded = true
  deferredLayoutUnmount.resolve()
  await flushAsync()

  assert.equal(onLocatedCalls, 0, 'useLayoutEffect unmount cleanup cancels jump before passive cleanup runs')
  assert.equal(onUnavailableCalls, 0)
  assert.equal(dismissed, 0)
  assert.equal(unmountHitTarget.scrolled.length, 0)
  assert.equal(unmountHitTarget.hasAttribute('data-kode-relay-highlight'), false)
  unmountHost.flushPassive()
})

test('inline RelayToggle / RelayCard / MessagingTool: non-button header, Style A peer link for local peers, plain text for unreachable remote peers, zero nested buttons', () => {
  const opened = []
  let cardOpen = false
  let toolOpen = false
  const directory = {
    nodeId: 'local',
    sessions: [
      { address: { node_id: 'local', session_id: 's-peer' }, title: 'Fix-Wallpaper Backend', agent: 'tcodex', agent_type: 'codex', model: 'deepseek-v4.1-flash' },
      { address: { node_id: 'remote-node', session_id: 's-remote' }, title: '离线远端助手' },
    ],
    error: '',
  }
  const local = { byId: { 's-self': { title: '主会话' }, 's-peer': { title: 'Fix-Wallpaper Backend' } } }
  const scope = {
    h, kodeT, React: { Fragment: 'fragment' },
    useSyncExternalStore: (_sub, get) => get(), useEffect() {}, useMemo: fn => fn(),
    useState: initial => [cardOpen ?? initial, next => { cardOpen = typeof next === 'function' ? next(cardOpen) : next }],
    refreshNames() {},
    namesStore: { subscribe() {}, getSnapshot: () => directory },
    useWorkspaceDirectory: () => ({ current: 'local', hosts: [{ id: 'local', sessions: [] }] }),
    useBotsData: () => ({ bots: [], agents: [] }),
    botOfSession: () => undefined,
    useAvatarRules: () => ({ rules: [], loaded: true }),
    useAvatarLibrary: () => ({ avatars: [], loaded: true }),
    AgentAvatar: 'AgentAvatar', BotAvatar: 'BotAvatar', Failure: 'Failure', SessionImages: 'SessionImages',
    MarkdownText: 'MarkdownText', markdownLabels: {}, PanelMarkdown: 'PanelMarkdown', RelayEchoVisibility: 'RelayEchoVisibility',
    IconPaperPlaneOutlineRegular: 'plane', IconMailReadOutlineRegular: 'mail-read', IconChevronDownOutlineRegular: 'chevron',
    textContent: v => typeof v === 'string' ? v : '',
    workspaceDirectoryStore: { getSnapshot: () => ({ current: 'local', hosts: [] }) },
    transport: { current: 'local' },
    switchHost: (_, { sessionId }) => opened.push(sessionId),
  }
  vm.runInNewContext([
    between('  const deliveryStatusLabels =', '\n') + '\n',
    between('  function relayTitlePrefix(', '  let namesSnapshot ='),
    between('  function useNames(', '  // Presentation only'),
    between('  const relayKinds = {', '  // Agent prose reads'),
    between('  function showPeerNavigationError(', '  function RelayToggle('),
    between('  function relayTime(', '  function HistoricalRelay('),
    between('  function relayKind(', '  function CommunicationRows('),
    between('  function MessagingTool(', '  function SessionWorktreeStatus('),
  ].join('\n'), scope)

  const expand = node => !node || typeof node !== 'object' ? node : Array.isArray(node) ? node.map(expand) : typeof node.type === 'function' ? expand(node.type(node.props)) : { ...node, children: expand(node.children) }
  const sessionsApi = { list: { subscribe() {}, getSnapshot: () => local } }
  const nameOf = scope.useNames(sessionsApi)

  // 1. Local RelayCard (From local/s-peer) -> clickable Style A capsule + non-button header + chevron button
  const localCard = expand(scope.RelayCard({
    relay: { id: 'r1', address: 'local/s-peer', title: '汇报：完成', content: 'done' },
    time: Date.now(),
    nameOf,
    sessionId: 's-self',
  }))
  assert.equal(hasNestedButtons(localCard), false, 'RelayCard must have zero nested buttons')
  assert.equal(localCard.props['data-kode-relay-id'], 'r1', 'RelayCard exposes data-kode-relay-id')
  const toggleHeader = collectNodes(localCard, n => n.props?.className === 'kode-relay-toggle')[0]
  assert.equal(toggleHeader.type, 'div')
  const peerBtn = collectNodes(localCard, n => n.type === 'button' && n.props?.className === 'kode-relay-peer-link is-inline')[0]
  assert.ok(peerBtn, 'local RelayCard renders clickable Style A peer link')
  assert.match(textOf(peerBtn), /Fix-Wallpaper Backend.*↗/)

  // Clicking peer capsule jumps without toggling card
  let stopped = false
  peerBtn.props.onClick({ stopPropagation() { stopped = true } })
  assert.equal(stopped, true)
  assert.deepEqual(opened, ['s-peer'])
  assert.equal(cardOpen, false)

  // Clicking chevron button toggles card
  const chevBtn = collectNodes(localCard, n => n.type === 'button' && n.props?.className === 'kode-relay-chevron-btn')[0]
  assert.ok(chevBtn)
  assert.equal(chevBtn.props['aria-expanded'], false)
  chevBtn.props.onClick({ stopPropagation() {} })
  assert.equal(cardOpen, true)

  // Re-render open card and click header blank/title area -> collapses card
  const openLocalCard = expand(scope.RelayCard({
    relay: { id: 'r1', address: 'local/s-peer', title: '汇报：完成', content: 'done' },
    time: Date.now(),
    nameOf,
    sessionId: 's-self',
  }))
  const openToggleHeader = collectNodes(openLocalCard, n => n.props?.className === 'kode-relay-toggle')[0]
  assert.equal(collectNodes(openLocalCard, n => n.type === 'button' && n.props?.className === 'kode-relay-chevron-btn')[0].props['aria-expanded'], true)
  openToggleHeader.props.onClick({ target: { closest: () => null } })
  assert.equal(cardOpen, false)

  // 2. Remote unreachable RelayCard (From remote-node/s-remote) -> plain <strong>, no peer link button
  const remoteCard = expand(scope.RelayCard({
    relay: { id: 'r2', address: 'remote-node/s-remote', title: '远端汇报', content: 'hi' },
    nameOf,
    sessionId: 's-self',
  }))
  assert.equal(hasNestedButtons(remoteCard), false)
  assert.equal(collectNodes(remoteCard, n => n.props?.className?.includes('kode-relay-peer-link')).length, 0, 'unreachable remote peer renders plain text, not button')
  const remotePeerLine = collectNodes(remoteCard, n => n.props?.className === 'kode-relay-peer-line')[0]
  assert.match(textOf(remotePeerLine), /From.*离线远端助手/)

  // 3. Local MessagingTool (To local/s-peer) -> clickable Style A capsule; remote MessagingTool -> plain text
  const sendLocal = expand(scope.MessagingTool({
    toolName: 'kode_sessions_send',
    block: { args: { text: k => ({ node_id: 'local', session_id: 's-peer', title: '派发实现', content: 'go' })[k] }, content: JSON.stringify({ message: { id: 'm1', status: 'accepted' } }) },
    phase: 'result',
    useDisclosure: () => ({ expanded: toolOpen, setExpanded: next => { toolOpen = next } }),
    sessions: sessionsApi,
    sessionId: 's-self',
  }))
  assert.equal(hasNestedButtons(sendLocal), false, 'MessagingTool must have zero nested buttons')
  assert.equal(sendLocal.props['data-kode-relay-id'], 'm1', 'MessagingTool send card exposes data-kode-relay-id')
  const sendPeerBtn = collectNodes(sendLocal, n => n.type === 'button' && n.props?.className === 'kode-relay-peer-link is-inline')[0]
  assert.ok(sendPeerBtn)
  sendPeerBtn.props.onClick({ stopPropagation() {} })
  assert.deepEqual(opened, ['s-peer', 's-peer'])
  assert.equal(toolOpen, false)
  collectNodes(sendLocal, n => n.type === 'button' && n.props?.className === 'kode-relay-chevron-btn')[0].props.onClick({ stopPropagation() {} })
  assert.equal(toolOpen, true)

  const sendRemote = expand(scope.MessagingTool({
    toolName: 'kode_sessions_send',
    block: { args: { text: k => ({ node_id: 'remote-node', session_id: 's-remote', title: '发往远端', content: 'go' })[k] }, content: JSON.stringify({ message: { id: 'm2', status: 'accepted' } }) },
    phase: 'result',
    useDisclosure: () => ({ expanded: false, setExpanded() {} }),
    sessions: sessionsApi,
    sessionId: 's-self',
  }))
  assert.equal(collectNodes(sendRemote, n => n.props?.className?.includes('kode-relay-peer-link')).length, 0, 'remote MessagingTool renders plain text')
})

test('Scheme A child navigation & identity: HeaderChildParentLineage on left, no duplicate identity chip on the right, slot fallback & native subagent guard, and SessionParentSection', () => {
  const opened = []
  let dismissed = 0
  const partnerBot = {
    id: 'bot-kanade',
    name: '小奏-Kode',
    avatar: 'gallery/立华奏',
    main_session_id: 's-main',
    sessions: [
      { id: 's-main', kind: 'main', title: '小奏-Kode' },
      { id: 's-partner-child', kind: 'subtask', title: 'Fix-Wallpaper', agent: 'tcodex', agent_type: 'codex', model: 'deepseek-v4.1-flash' },
      { id: 's-partner-sibling', kind: 'subtask', title: 'Fix-DSH', agent: 'antigravity', agent_type: 'antigravity', model: 'gemini-2.5-pro' },
    ],
  }
  const rules = [
    { id: 'r-deepseek', enabled: true, agents: ['all'], models: { families: ['deepseek', 'deepseek-flash'], custom: [] }, avatarId: 'gallery/DeepSeek娘' },
    { id: 'r-opus', enabled: true, agents: ['all'], models: { families: ['claude-opus'], custom: [] }, avatarId: 'gallery/Opus娘' },
  ]
  const avatars = [
    { id: 'gallery/立华奏', name: '立华奏' },
    { id: 'gallery/DeepSeek娘', name: 'DeepSeek娘' },
    { id: 'gallery/Opus娘', name: 'Opus娘' },
  ]
  const directorySessions = [
    { id: 's-main', title: '小奏-Kode', agent: { id: 'claude', name: 'Claude Code', type: 'claude' }, model: 'claude-opus-4-6' },
    { id: 's-partner-child', title: 'Fix-Wallpaper', agent: { id: 'tcodex', name: 'tcodex', type: 'codex' }, model: 'deepseek-v4.1-flash', running: true },
    { id: 's-ord-parent', title: '普通母会话', agent: { id: 'claude', name: 'Claude Code', type: 'claude' }, model: 'claude-opus-4-6' },
    { id: 's-ord-child', title: '普通子任务', agent: { id: 'tcodex', name: 'tcodex', type: 'codex' }, model: 'deepseek-v4.1-flash' },
  ]
  const catalogById = {
    's-main': { title: '小奏-Kode' },
    's-partner-child': { title: 'Fix-Wallpaper' },
    's-ord-parent': { title: '普通母会话' },
    's-ord-child': { title: '普通子任务' },
    's-native-sub': { title: '原生子智能体', origin: 'subagent', parentId: 's-ord-parent' },
  }
  let treeLinks = [
    { parent: 's-ord-parent', child: 's-ord-child', kind: 'helper', title: '普通子任务', model: 'deepseek-v4.1-flash' },
    { parent: 's-ord-parent', child: 's-native-sub', kind: 'helper', title: '原生子智能体' },
  ]
  const sessionsApi = { list: { subscribe() {}, getSnapshot: () => ({ byId: catalogById }) } }
  const nativeUseSessions = select => select({ byId: catalogById, projectionsBySession: {} })
  const scope = {
    h, kodeT, React: { Fragment: 'fragment', useCallback: fn => fn },
    useState: v => [typeof v === 'function' ? v() : v, () => {}],
    useEffect() {},
    useCallback: fn => fn,
    useSyncExternalStore: (_sub, get) => get(),
    AgentAvatar: 'AgentAvatar', BotAvatar: 'BotAvatar', SessionPanelRow: 'SessionPanelRow',
    HandoffAction: 'HandoffAction', Tooltip: 'Tooltip', Button: 'Button', SettingsTag: 'SettingsTag',
    PanelList: 'PanelList', PanelAgentRow: 'PanelAgentRow',
    IconEditOutlineRegular: 'edit', IconSettingsOutlineRegular: 'settings',
    useDirectory: id => ({
      data: {
        currentProfile: id === 's-ord-parent' ? { id: 'claude', name: 'Claude Code', type: 'claude' } : { id: 'tcodex', name: 'tcodex', type: 'codex' },
        selection: { model: id === 's-ord-parent' ? 'claude-opus-4-6' : 'deepseek-v4.1-flash' },
        types: { codex: { name: 'Codex' }, claude: { name: 'Claude Code' } },
      },
    }),
    useAvatarStatus: () => undefined,
    useWorkspaceDirectory: () => ({ current: 'local', hosts: [{ id: 'local', sessions: directorySessions }] }),
    useBotsData: () => ({ bots: [partnerBot], agents: [] }),
    useSessionStatuses: () => new Map([['s-main', { running: false }], ['s-ord-parent', { running: true }]]),
    useSessionTreeLinks: () => treeLinks,
    useSessionCatalog: () => catalogById,
    botOfSession: (roster, sid) => roster?.bots?.find(b => b.main_session_id === sid || b.sessions?.some(s => s.id === sid)),
    botProfile: bot => ({ type: 'custom', name: bot.name, avatar: bot.avatar ? { id: bot.avatar } : null }),
    useAvatarRules: () => ({ rules, loaded: true }),
    useAvatarLibrary: () => ({ loaded: true, avatars }),
    catalogBlank: () => false,
    cardKey: id => id,
    workspaceDirectoryStore: { getSnapshot: () => ({ current: 'local', hosts: [] }) },
    avatarContext: new Map([['uiWorkspace', { openSession: id => opened.push(id) }]]),
  }
  vm.runInNewContext([
    between('  function normalizeModelForAvatarRules(', '  let avatarRulesState ='),
    '  const avatarRulesState = { rules: [] }\n',
    between('  function avatarArtworkById(', '  function avatarRulePreviewProfile('),
    between('  // ── Profile-card child rows', '  function PanelAgentRow('),
    between('  function useSlotEntry(', '  // `hint` names what'),
    between('  function AgentIdentity(', '  function SessionAvatarMenuItem('),
    between('  function BotSessionsSection(', '  function useSessionTreeLinks('),
    between('  const sessionRowTitle =', '  function SessionPolicySection('),
    between('  const nativeCatalogCache =', '  function NativeSubagentTool('),
  ].join('\n'), scope)

  const NativeLineage = props => h('native-lineage', props)

  // 1. Partner child session WITHOUT tree link -> left HeaderChildParentLineage falls back to bot.main_session_id ('s-main')
  const partnerLineage = scope.HeaderChildParentLineage({
    sessionId: 's-partner-child',
    lineageSessionId: 's-partner-child',
    sessions: sessionsApi,
    useSessions: nativeUseSessions,
    useSession: select => select({}),
    native: NativeLineage,
  })
  assert.equal(partnerLineage.type, 'fragment')
  assert.equal(hasNestedButtons(partnerLineage), false)
  const lineageWrap = collectNodes(partnerLineage, n => n.props?.className === 'kode-lineage-parent')[0]
  assert.ok(lineageWrap, 'left lineage renders .kode-lineage-parent wrapper')
  assert.equal(lineageWrap.props['data-kode-lineage-parent'], '')
  const crumb = collectNodes(lineageWrap, n => n.type === 'button' && n.props?.className === 'kode-parent-crumb')[0]
  assert.ok(crumb, 'partner child lineage renders clickable parent breadcrumb')
  assert.match(textOf(crumb), /←.*小奏-Kode/)
  assert.equal(textOf(lineageWrap).includes('Fix-Wallpaper'), false, 'left lineage never repeats child session title')
  const crumbAvatar = collectNodes(crumb, n => n.type === 'BotAvatar' || n.type === 'AgentAvatar')[0]
  assert.equal(crumbAvatar.type, 'BotAvatar')
  assert.equal(crumbAvatar.props.bot.avatar, 'gallery/立华奏')
  assert.equal(crumbAvatar.props.size, 16)
  // Right-click on parent crumb stops propagation so parent title rename menu is not triggered
  let ctxStopped = false
  crumb.props.onContextMenu({ stopPropagation() { ctxStopped = true } })
  assert.equal(ctxStopped, true, 'parent crumb stops contextmenu propagation')
  crumb.props.onClick()
  assert.deepEqual(opened, ['s-main'])
  // Preserves FilteredSubagentCatalog wrapping native lineage
  const filteredNode = collectNodes(partnerLineage, n => n.type === scope.FilteredSubagentCatalog)[0]
  assert.ok(filteredNode, 'HeaderChildParentLineage preserves FilteredSubagentCatalog wrapper')
  assert.equal(filteredNode.props.native, NativeLineage)

  // The header no longer renders a second child identity (avatar + model pill) beside the details card; the
  // legacy header (hosts without the card) keeps the single avatar + title identity with its own avatar.
  const partnerChildHeader = scope.AgentIdentity({ sessionId: 's-partner-child', sessions: sessionsApi })
  assert.equal(partnerChildHeader.props.className, 'kode-agent-identity')
  assert.equal(hasNestedButtons(partnerChildHeader), false)
  assert.equal(partnerChildHeader.children[1].children[0], 'Fix-Wallpaper', 'legacy header names the child session')
  assert.equal(partnerChildHeader.children[0].children[0].props.profile.avatar.id, 'gallery/DeepSeek娘', 'child self wears its own DeepSeek娘 avatar')
  assert.equal(collectNodes(partnerChildHeader, n => n.props?.className === 'kode-child-model-pill').length, 0, 'no model pill in the header')
  assert.equal(scope.panelChildHeader, undefined, 'no panel-mode child identity control is produced any more')
  assert.doesNotMatch(source, /kode-child-nav|kode-child-model-pill|is-child-nav/, 'child identity chip markup is gone from the client source')
  assert.doesNotMatch(stylesSource, /kode-child-nav|kode-child-model-pill|is-child-nav|kode-child-self/, 'child identity chip styles are gone')

  // The panel card still exposes the identity and its avatar editor, and legacyHeader hides the header copy when the card exists
  const partnerChildCard = scope.AgentIdentity({ sessionId: 's-partner-child', sessions: sessionsApi, panel: true, dismissOverlay() {} })
  const cardAvatar = collectNodes(partnerChildCard, n => n.type === 'AgentAvatar')[0]
  assert.equal(cardAvatar.props.profile.avatar.id, 'gallery/DeepSeek娘', 'details card keeps the child avatar')
  const cardEdit = collectNodes(partnerChildCard, n => n.props?.className === 'kode-identity-edit')[0]
  assert.ok(cardEdit, 'details card keeps the avatar/background editor entry')
  const cardIdentity = collectNodes(partnerChildCard, n => n.props?.className === 'kode-environment-identity')[0]
  assert.equal(textOf(collectNodes(cardIdentity, n => n.props?.className === 'kode-identity-name')[0]), 'Fix-Wallpaper')

  // legacyHeader only renders when the details card slot is absent
  const mkSlots = hasPanel => ({
    subscribe: () => () => {},
    entries: seat => seat === 'conversation.session.header.utilities' && hasPanel ? [{ options: { id: 'session-panel' } }] : [],
  })
  const StubIdentity = props => h('stub-identity', props)
  const LegacyCtrl = scope.legacyHeader(StubIdentity)
  assert.equal(LegacyCtrl({ slots: mkSlots(true), sessionId: 's-partner-child' }), null)
  assert.equal(LegacyCtrl({ slots: mkSlots(false), sessionId: 's-partner-child' })?.props?.sessionId, 's-partner-child')

  // Native DSH subagent (origin === 'subagent') and ancestor crumbs (openTitle defined) MUST NOT inject .kode-lineage-parent
  const nativeSubLineage = scope.HeaderChildParentLineage({
    sessionId: 's-native-sub',
    lineageSessionId: 's-native-sub',
    sessions: sessionsApi,
    useSessions: nativeUseSessions,
    useSession: select => select({ subagent: { address: { childSessionId: 's-native-sub', parentSessionId: 's-ord-parent' } } }),
    native: NativeLineage,
  })
  assert.equal(collectNodes(nativeSubLineage, n => n.props?.className === 'kode-lineage-parent').length, 0, 'native DSH subagent does not inject Kode parent crumb')
  assert.equal(nativeSubLineage.type, scope.FilteredSubagentCatalog)

  const ancestorLineage = scope.HeaderChildParentLineage({
    sessionId: 's-partner-child',
    lineageSessionId: 's-partner-child',
    openTitle: () => {},
    sessions: sessionsApi,
    useSessions: nativeUseSessions,
    native: NativeLineage,
  })
  assert.equal(collectNodes(ancestorLineage, n => n.props?.className === 'kode-lineage-parent').length, 0, 'ancestor segment does not inject Kode parent crumb')

  // Fallback mode (host without pre-registered conversation.session.header.lineage): native is undefined -> renders .kode-lineage-parent directly
  const fallbackOnlyLineage = scope.HeaderChildParentLineage({
    sessionId: 's-partner-child',
    lineageSessionId: 's-partner-child',
    sessions: sessionsApi,
  })
  assert.equal(fallbackOnlyLineage.props.className, 'kode-lineage-parent')

  // Profile card SessionParentSection for partner child no longer returns null!
  const partnerParentCard = scope.SessionParentSection({ sessionId: 's-partner-child', dismissOverlay: () => { dismissed += 1 } })
  assert.ok(partnerParentCard, 'SessionParentSection must render for partner child sessions')
  assert.equal(partnerParentCard.type, 'SessionPanelRow')
  assert.equal(partnerParentCard.props.label, '小奏-Kode')
  assert.equal(partnerParentCard.props.icon.type, 'AgentAvatar')
  assert.equal(partnerParentCard.props.icon.props.profile.avatar.id, 'gallery/立华奏')
  assert.equal(textOf(partnerParentCard.props.detail), '↩ 返回')
  partnerParentCard.props.onClick()
  assert.equal(dismissed, 1)
  assert.deepEqual(opened, ['s-main', 's-main'])

  // BotSessionsSection still lists sibling child sessions (excluding s-main and current s-partner-child)
  const siblingsList = scope.BotSessionsSection({ sessionId: 's-partner-child', dismissOverlay() {} })
  assert.ok(siblingsList)
  assert.deepEqual(Array.from(siblingsList.props.rows, r => r.id), ['s-partner-sibling'])

  // Partner main session has NO parent breadcrumb and NO SessionParentSection
  const mainLineage = scope.HeaderChildParentLineage({ sessionId: 's-main', lineageSessionId: 's-main', sessions: sessionsApi, useSessions: nativeUseSessions, native: NativeLineage })
  assert.equal(collectNodes(mainLineage, n => n.props?.className === 'kode-lineage-parent').length, 0)
  const mainHeader = scope.AgentIdentity({ sessionId: 's-main', sessions: sessionsApi })
  assert.equal(mainHeader.props.className, 'kode-agent-identity')
  assert.equal(scope.SessionParentSection({ sessionId: 's-main' }), null)

  // 2. Partner child session WITH explicit sessionTreeStore link pointing to an intermediate parent -> tree link takes priority
  treeLinks = [
    ...treeLinks,
    { parent: 's-ord-parent', child: 's-partner-child', kind: 'helper', title: 'Fix-Wallpaper' },
  ]
  const linkedPartnerLineage = scope.HeaderChildParentLineage({ sessionId: 's-partner-child', lineageSessionId: 's-partner-child', sessions: sessionsApi, useSessions: nativeUseSessions, native: NativeLineage })
  assert.match(textOf(collectNodes(linkedPartnerLineage, n => n.props?.className === 'kode-parent-crumb')[0]), /普通母会话/)

  // 3. Ordinary child session -> left lineage shows ordinary parent avatar (Opus娘) + name; right shows own DeepSeek娘 + model pill
  const ordChildLineage = scope.HeaderChildParentLineage({ sessionId: 's-ord-child', lineageSessionId: 's-ord-child', sessions: sessionsApi, useSessions: nativeUseSessions, native: NativeLineage })
  const ordCrumb = collectNodes(ordChildLineage, n => n.props?.className === 'kode-parent-crumb')[0]
  assert.match(textOf(ordCrumb), /←.*普通母会话/)
  const ordCrumbAvatar = collectNodes(ordCrumb, n => n.type === 'AgentAvatar')[0]
  assert.equal(ordCrumbAvatar.props.profile.avatar.id, 'gallery/Opus娘')
  assert.equal(ordCrumbAvatar.props.size, 16)
  ordCrumb.props.onClick()
  assert.equal(opened.at(-1), 's-ord-parent')

  const ordParentCard = scope.SessionParentSection({ sessionId: 's-ord-child', dismissOverlay: () => { dismissed += 1 } })
  assert.ok(ordParentCard)
  assert.equal(ordParentCard.props.label, '普通母会话')
  assert.equal(ordParentCard.props.icon.props.profile.avatar.id, 'gallery/Opus娘')
  assert.equal(textOf(ordParentCard.props.detail), '↩ 返回')
  ordParentCard.props.onClick()
  assert.equal(dismissed, 2)
  assert.equal(opened.at(-1), 's-ord-parent')

  // Ordinary child session renders the single legacy identity (no parent crumb, no model pill)
  const ordChildHeader = scope.AgentIdentity({ sessionId: 's-ord-child', sessions: sessionsApi })
  assert.equal(ordChildHeader?.props?.className, 'kode-agent-identity')
  assert.equal(collectNodes(ordChildHeader, n => n.props?.className === 'kode-parent-crumb').length, 0)
  assert.equal(collectNodes(ordChildHeader, n => n.props?.className === 'kode-child-model-pill').length, 0)
  assert.equal(ordChildHeader.children[1].children[0], '普通子任务')
})

test('conversation.session.header.lineage slot wiring: wraps native entry when present and registers safe fallback when absent', () => {
  const lineageWiring = between('    const fallbackHeaderLineage =', "    ctx.slots.inject('sidebar.session.row.hover'")
  const wrapSlotCode = between('  function wrapSlot(', '  const fetchHost =')
  const makeHarness = () => {
    const entries = []
    const listeners = new Set()
    const cleanups = []
    const notify = () => { for (const fn of [...listeners]) fn() }
    const slots = {
      inject(_name, fn) { cleanups.push(fn()) },
      entries: () => entries,
      subscribe(_name, fn) { listeners.add(fn); return () => listeners.delete(fn) },
      register(options, component) {
        const entry = { options, component }
        entries.push(entry)
        notify()
        return () => {
          const idx = entries.indexOf(entry)
          if (idx >= 0) entries.splice(idx, 1)
          notify()
        }
      },
    }
    const scope = {
      h,
      HeaderChildParentLineage: 'HeaderChildParentLineage',
      ctx: { slots, sessions: { id: 'sessions-token' } },
    }
    vm.runInNewContext([wrapSlotCode, lineageWiring].join('\n'), scope)
    return { entries, slots, cleanup: () => { for (const fn of cleanups) fn?.() } }
  }

  // Case 1: Host has NO pre-registered lineage entry -> safe fallback is registered with priority 100
  const noNative = makeHarness()
  assert.equal(noNative.entries.length, 1, 'registers fallback entry when slot is empty')
  assert.equal(noNative.entries[0].options.priority, 100)
  const renderedFallback = noNative.entries[0].component({ sessionId: 's1' })
  assert.equal(renderedFallback.type, 'HeaderChildParentLineage')
  assert.equal(renderedFallback.props.native, undefined)
  assert.equal(renderedFallback.props.sessions.id, 'sessions-token')

  // When a native entry arrives later -> wraps native and disposes fallback without re-entrancy loops
  const NativeSubagentLineage = () => null
  noNative.slots.register({ name: 'conversation.session.header.lineage' }, NativeSubagentLineage)
  assert.equal(noNative.entries.length, 1, 'disposes fallback once native lineage registers')
  const renderedWrapped = noNative.entries[0].component({ sessionId: 's1' })
  assert.equal(renderedWrapped.type, 'HeaderChildParentLineage')
  assert.equal(renderedWrapped.props.native, NativeSubagentLineage)
  noNative.cleanup()
  assert.equal(noNative.entries[0].component, NativeSubagentLineage, 'cleanup restores native lineage component')

  // Case 2: Native lineage is ALREADY registered before Kode applies -> wraps it directly, no fallback registered
  const preEntries = [{ options: { name: 'conversation.session.header.lineage' }, component: NativeSubagentLineage }]
  const preListeners = new Set()
  const preSlots = {
    inject(_name, fn) { fn() },
    entries: () => preEntries,
    subscribe(_name, fn) { preListeners.add(fn); return () => preListeners.delete(fn) },
    register(options, component) {
      preEntries.push({ options, component })
      return () => {}
    },
  }
  vm.runInNewContext([wrapSlotCode, lineageWiring].join('\n'), {
    h,
    HeaderChildParentLineage: 'HeaderChildParentLineage',
    ctx: { slots: preSlots, sessions: { id: 'sessions-token' } },
  })
  assert.equal(preEntries.length, 1, 'never adds fallback when native entry already exists')
  assert.equal(preEntries[0].component({ sessionId: 's2' }).props.native, NativeSubagentLineage)
})

const CHROME_PATH = resolveChrome()

test('headless Chrome: profile card chevron outranks peer link on click, hover has no blue underline or width shift, inline Style A card & Scheme A header hit-test cleanly', { skip: !CHROME_PATH }, async () => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'kode-dsh-relay-chrome-'))
  const chrome = spawn(CHROME_PATH, [
    ...headlessArgs,
    // Linux headless Chrome has no physical pointing device. Exercise desktop hover CSS.
    '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4',
    '--no-sandbox',
    '--disable-gpu',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] })

  let ws
  try {
    const wsUrl = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Chrome DevTools startup timeout')), 15000)
      let stderr = ''
      chrome.stderr.on('data', chunk => {
        stderr += chunk.toString()
        const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/)
        if (match) {
          clearTimeout(timeout)
          resolve(match[1])
        }
      })
      chrome.on('exit', code => {
        clearTimeout(timeout)
        reject(new Error(`Chrome exited early (${code}): ${stderr}`))
      })
    })

    const port = new URL(wsUrl).port
    const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then(r => r.json())
    const pageTarget = targets.find(t => t.type === 'page') ?? targets[0]
    assert.ok(pageTarget?.webSocketDebuggerUrl)

    ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', reject, { once: true })
    })

    let nextId = 1
    const pending = new Map()
    ws.addEventListener('message', event => {
      const msg = JSON.parse(String(event.data))
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message))
        else resolve(msg.result)
      }
    })
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })

    await cdp('Page.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 960, height: 760, deviceScaleFactor: 2, mobile: false })

    const css = extractCss(stylesSource)
    const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  :root {
    --dsw-alias-bg-base: #141518;
    --dsw-alias-bg-layer-1: #1b1d22;
    --dsw-alias-bg-module-platform: #22252b;
    --dsw-alias-interactive-bg-hover: rgba(255,255,255,0.08);
    --dsw-alias-label-primary: #eef0f2;
    --dsw-alias-label-secondary: #a9b1bd;
    --dsw-alias-label-tertiary: #727b88;
    --dsw-alias-border-l1: rgba(255,255,255,0.16);
    --dsw-alias-border-l2: rgba(255,255,255,0.09);
    --dsw-alias-state-business-primary: #3d6ff5;
    --dsw-radius-sm: 6px;
    --dsw-radius-lg: 10px;
  }
  body { margin: 0; padding: 16px; font-family: -apple-system, BlinkMacSystemFont, sans-serif; font-size: 13px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); display: grid; gap: 18px; }
  /* Simulate native DSH SessionPanelRow box */
  .panel-card { width: 296px; padding: 6px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); }
  [data-session-panel-row] { position: relative; display: flex; align-items: center; min-height: 28px; border-radius: 6px; }
  [data-session-panel-row] > [data-row-part=body] { display: flex; align-items: center; gap: 8px; width: 100%; min-width: 0; padding: 4px 6px; box-sizing: border-box; }
  [data-session-panel-row] [data-row-part=icon] { flex: none; width: 16px; height: 16px; display: inline-flex; align-items: center; justify-content: center; }
  [data-session-panel-row] [data-row-part=lines] { flex: 1; min-width: 0; }
  .ava { width: 16px; height: 16px; border-radius: 50%; background: #2563eb; color: #fff; font-size: 9px; display: inline-flex; align-items: center; justify-content: center; }
  .chat-col { width: 460px; display: grid; gap: 12px; }
  .header-narrow { width: 420px; display: flex; align-items: center; gap: 10px; padding: 6px 10px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; overflow: hidden; }
  .dsh-crumbs { display: flex; align-items: center; gap: 4px; min-width: 0; overflow: hidden; white-space: nowrap; }
  .dsh-crumbSeg { display: inline-flex; align-items: center; gap: 4px; min-width: 0; }
  .dsh-crumb { display: inline-block; max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 4px 8px; font-size: 14px; line-height: 20px; color: var(--dsw-alias-label-primary); font-weight: 500; }
  .dsh-headerActions { flex: none; display: flex; align-items: center; gap: 8px; }
  ${css}
</style>
</head>
<body>
  <div class="panel-card" id="panel">
    <div id="comm-row" data-session-panel-row="" data-kode-panel-row="" data-kode-compact="">
      <span data-row-part="body" class="kode-panel-split-body" id="comm-body">
        <span data-row-part="icon">✈</span>
        <span data-row-part="lines" id="comm-lines">
          <button type="button" class="kode-panel-split-toggle" id="comm-toggle">
            <span data-row-part="content">Fix-Wallpaper</span>
          </button>
          <span data-row-part="detail">
            <span class="kode-relay-peer">
              <span class="kode-relay-dir">To</span>
              <button type="button" class="kode-relay-peer-link" id="panel-peer-link">
                <span class="kode-relay-peer-avatar"><span class="ava">D</span></span>
                <span class="kode-relay-peer-name" id="panel-peer-name">DeepSeek 协助助手</span>
              </button>
            </span>
          </span>
        </span>
      </span>
      <span data-row-part="trailing" data-split-chevron="" id="comm-trailing">
        <button type="button" class="kode-panel-split-chevron" id="comm-chevron">
          <svg width="14" height="14" viewBox="0 0 16 16" data-relay-jump-icon=""><circle cx="8" cy="8" r="4" stroke="currentColor" fill="none"/><path d="M8 1.75v2M8 12.25v2M1.75 8h2M12.25 8h2" stroke="currentColor" fill="none"/></svg>
        </button>
      </span>
    </div>
  </div>

  <div class="chat-col">
    <section class="kode-relay" id="inline-card" data-kode-relay-id="m1">
      <div class="kode-relay-toggle" id="inline-toggle">
        <span class="kode-relay-icon">✉</span>
        <span class="kode-relay-title" id="inline-title">汇报：Feat-Relay Child Nav</span>
        <time class="kode-relay-time">14:58</time>
        <button type="button" class="kode-relay-chevron-btn" id="inline-chevron" aria-expanded="false">
          <svg width="12" height="12" viewBox="0 0 16 16"><path d="M4 6l4 4 4-4" stroke="currentColor" fill="none"/></svg>
        </button>
        <span class="kode-relay-peer-line">
          <span class="kode-relay-peer-label">From</span>
          <button type="button" class="kode-relay-peer-link is-inline" id="inline-peer-link">
            <span class="kode-relay-peer-avatar"><span class="ava">D</span></span>
            <strong class="kode-relay-peer-name" id="inline-peer-name">Fix-Wallpaper Backend</strong>
            <span class="kode-relay-peer-ext" id="inline-peer-ext">↗</span>
          </button>
        </span>
      </div>
    </section>

    <div class="header-narrow" id="narrow-header">
      <nav class="dsh-crumbs" id="dsh-crumbs">
        <span class="dsh-crumbSeg" id="dsh-crumb-seg">
          <span class="dsh-crumb" id="native-child-title">Fix-Wallpaper 子会话长标题测试不会重复渲染</span>
          <span data-slot="conversation.session.header.lineage" style="display: contents">
            <span class="kode-lineage-parent" data-kode-lineage-parent="" id="lineage-parent">
              <button type="button" class="kode-parent-crumb" id="parent-crumb">
                <span class="kode-parent-crumb-arrow">←</span>
                <span class="kode-parent-crumb-avatar"><span class="ava">奏</span></span>
                <span class="kode-parent-crumb-name">小奏-Kode 主会话长标题测试</span>
              </button>
              <span class="kode-parent-crumb-sep">/</span>
            </span>
          </span>
        </span>
      </nav>
      <div class="dsh-headerActions">
        <span data-slot="conversation.session.header.actions" style="display: contents">
          <span class="dsh-icon-btn" id="header-actions-end">☰</span>
        </span>
      </div>
    </div>
  </div>

  <script>
    window.__log = { panelLocate: 0, panelJump: 0, inlineToggle: 0, inlineJump: 0, parentBack: 0, parentCtxMenu: 0 };
    const locatePanelRow = () => {
      window.__log.panelLocate += 1;
      const target = document.querySelector('[data-kode-relay-id="m1"]');
      if (target) {
        target.removeAttribute('data-kode-relay-highlight');
        void target.offsetWidth;
        target.setAttribute('data-kode-relay-highlight', '');
      }
    };
    document.getElementById('comm-body').addEventListener('click', e => { if (!e.target.closest('button,a')) locatePanelRow(); });
    document.getElementById('comm-toggle').addEventListener('click', locatePanelRow);
    document.getElementById('comm-chevron').addEventListener('click', e => { e.stopPropagation(); locatePanelRow(); });
    document.getElementById('panel-peer-link').addEventListener('click', e => { e.stopPropagation(); window.__log.panelJump += 1; });

    const toggleInline = () => {
      window.__log.inlineToggle += 1;
      const card = document.getElementById('inline-card');
      const open = card.hasAttribute('data-open');
      if (open) card.removeAttribute('data-open'); else card.setAttribute('data-open', '');
      document.getElementById('inline-chevron').setAttribute('aria-expanded', String(!open));
    };
    document.getElementById('inline-toggle').addEventListener('click', e => { if (!e.target.closest('button,a')) toggleInline(); });
    document.getElementById('inline-chevron').addEventListener('click', e => { e.stopPropagation(); toggleInline(); });
    document.getElementById('inline-peer-link').addEventListener('click', e => { e.stopPropagation(); window.__log.inlineJump += 1; });
    document.getElementById('dsh-crumb-seg').addEventListener('contextmenu', e => { e.preventDefault(); window.__log.parentCtxMenu += 1; });
    document.getElementById('lineage-parent').addEventListener('contextmenu', e => { e.stopPropagation(); });
    document.getElementById('parent-crumb').addEventListener('contextmenu', e => { e.stopPropagation(); });
    document.getElementById('parent-crumb').addEventListener('click', () => { window.__log.parentBack += 1; });
  </script>
</body>
</html>`

    const loaded = new Promise(resolve => {
      const onMsg = event => {
        const msg = JSON.parse(String(event.data))
        if (msg.method === 'Page.loadEventFired') {
          ws.removeEventListener('message', onMsg)
          resolve()
        }
      }
      ws.addEventListener('message', onMsg)
    })
    await cdp('Page.setDocumentContent', { frameId: pageTarget.id, html })
    await Promise.race([loaded, new Promise(r => setTimeout(r, 300))])

    const evalJs = async expression => {
      const res = await cdp('Runtime.evaluate', { expression, returnByValue: true })
      assert.equal(res.exceptionDetails, undefined, JSON.stringify(res.exceptionDetails))
      return res.result.value
    }

    const waitFor = async (sample, predicate, { timeoutMs = 1500, intervalMs = 20 } = {}) => {
      const deadline = Date.now() + timeoutMs
      let value = await sample()
      while (!predicate(value) && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, intervalMs))
        value = await sample()
      }
      return value
    }

    assert.equal(await evalJs("matchMedia('(hover: hover)').matches"), true, 'browser emulates a hover-capable desktop pointer')

    // 1. Before hover: trailing chevron is hidden (opacity: 0, pointer-events: none) and zero nested buttons exist anywhere
    const beforeHover = await evalJs(`(() => {
      const trailing = document.getElementById('comm-trailing');
      const peer = document.getElementById('panel-peer-link');
      const row = document.getElementById('comm-row');
      return {
        nestedButtons: document.querySelectorAll('button button').length,
        trailingOpacity: getComputedStyle(trailing).opacity,
        trailingPointer: getComputedStyle(trailing).pointerEvents,
        rowWidth: row.getBoundingClientRect().width,
        peerRect: peer.getBoundingClientRect().toJSON(),
        chevRect: document.getElementById('comm-chevron').getBoundingClientRect().toJSON(),
      };
    })()`)
    assert.equal(beforeHover.nestedButtons, 0, 'zero nested buttons in DOM')
    assert.equal(beforeHover.trailingOpacity, '0', 'unhovered chevron remains hidden')
    assert.equal(beforeHover.trailingPointer, 'none', 'unhovered chevron does not block pointer')

    // 2. Hover over the peer link (middle/left of peer link, outside right 24px chevron zone): verify no blue color, no underline, no layout widening
    const peerMidX = beforeHover.peerRect.left + 26
    const peerMidY = beforeHover.peerRect.top + beforeHover.peerRect.height / 2
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: peerMidX, y: peerMidY })

    const peerHover = await waitFor(
      () => evalJs(`(() => {
        const trailing = document.getElementById('comm-trailing');
        const peer = document.getElementById('panel-peer-link');
        const peerName = document.getElementById('panel-peer-name');
        const row = document.getElementById('comm-row');
        const hitMid = document.elementFromPoint(${peerMidX}, ${peerMidY});
        const chev = document.getElementById('comm-chevron');
        const cr = chev.getBoundingClientRect();
        const hitChev = document.elementFromPoint(cr.left + cr.width / 2, cr.top + cr.height / 2);
        return {
          rowWidth: row.getBoundingClientRect().width,
          peerWidth: peer.getBoundingClientRect().width,
          trailingOpacity: getComputedStyle(trailing).opacity,
          trailingPointer: getComputedStyle(trailing).pointerEvents,
          peerColor: getComputedStyle(peer).color,
          peerBg: getComputedStyle(peer).backgroundColor,
          nameDecoration: getComputedStyle(peerName).textDecorationLine,
          midHitsPeer: Boolean(hitMid && (hitMid === peer || peer.contains(hitMid))),
          chevHitsChev: Boolean(hitChev && (hitChev === chev || chev.contains(hitChev))),
          chevCenter: { x: cr.left + cr.width / 2, y: cr.top + cr.height / 2 },
        };
      })()`),
      v => v.trailingOpacity === '1' && v.trailingPointer === 'auto',
    )
    assert.equal(peerHover.rowWidth, beforeHover.rowWidth, 'hovering row never widens layout')
    assert.ok(Math.abs(peerHover.peerWidth - beforeHover.peerRect.width) <= 0.5, 'peer link width stays identical on hover')
    assert.equal(peerHover.trailingOpacity, '1', 'chevron reveals on row hover')
    assert.equal(peerHover.trailingPointer, 'auto', 'chevron becomes interactive on row hover')
    assert.notEqual(peerHover.peerColor, 'rgb(61, 111, 245)', 'peer link hover must NOT be #3d6ff5 blue')
    assert.equal(peerHover.nameDecoration, 'none', 'peer link hover must NOT have underline')
    assert.equal(peerHover.midHitsPeer, true, 'middle of peer link hits peer link')
    assert.equal(peerHover.chevHitsChev, true, 'right chevron region hits .kode-panel-split-chevron above peer link')

    // 3. Real click on right chevron area -> MUST expand row (panelToggle=1) and NOT jump (panelJump=0)
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: peerHover.chevCenter.x, y: peerHover.chevCenter.y })
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: peerHover.chevCenter.x, y: peerHover.chevCenter.y, button: 'left', clickCount: 1 })
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: peerHover.chevCenter.x, y: peerHover.chevCenter.y, button: 'left', clickCount: 1 })

    // 4. Real click on middle of peer link -> MUST jump (panelJump=1) and NOT toggle again (panelToggle stays 1)
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: peerMidX, y: peerMidY })
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: peerMidX, y: peerMidY, button: 'left', clickCount: 1 })
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: peerMidX, y: peerMidY, button: 'left', clickCount: 1 })

    const afterPanelClicks = await evalJs('window.__log')
    assert.equal(afterPanelClicks.panelLocate, 1, 'clicking right locate button jumps to in-session relay card')
    assert.equal(afterPanelClicks.panelJump, 1, 'clicking middle of peer link jumps to peer without triggering locate')

    // 4b. Verify [data-kode-relay-highlight] applies restrained flash animation in normal mode and static outline under prefers-reduced-motion: reduce
    const normalHighlight = await evalJs(`(() => {
      const card = document.getElementById('inline-card');
      const s = getComputedStyle(card);
      return {
        attr: card.hasAttribute('data-kode-relay-highlight'),
        animationName: s.animationName,
        animationDuration: s.animationDuration,
      };
    })()`)
    assert.equal(normalHighlight.attr, true)
    assert.equal(normalHighlight.animationName, 'kode-relay-jump-flash')
    assert.equal(normalHighlight.animationDuration, '1.6s')

    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    const reducedHighlight = await evalJs(`(() => {
      const card = document.getElementById('inline-card');
      const s = getComputedStyle(card);
      return { animationName: s.animationName, outlineStyle: s.outlineStyle };
    })()`)
    assert.equal(reducedHighlight.animationName, 'none', 'prefers-reduced-motion disables jump flash animation')
    assert.equal(reducedHighlight.outlineStyle, 'solid', 'prefers-reduced-motion keeps a quiet static outline')
    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })

    // 5. Inline RelayCard: hover Style A peer link -> no blue underline, ↗ becomes visible; click jumps without toggling; click title & chevron toggles
    const inlineCoords = await evalJs(`(() => {
      const peer = document.getElementById('inline-peer-link').getBoundingClientRect();
      const title = document.getElementById('inline-title').getBoundingClientRect();
      const chev = document.getElementById('inline-chevron').getBoundingClientRect();
      return {
        peer: { x: peer.left + peer.width / 2, y: peer.top + peer.height / 2 },
        title: { x: title.left + 20, y: title.top + title.height / 2 },
        chev: { x: chev.left + chev.width / 2, y: chev.top + chev.height / 2 },
      };
    })()`)
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: inlineCoords.peer.x, y: inlineCoords.peer.y })
    const inlineHover = await waitFor(
      () => evalJs(`(() => {
        const peer = document.getElementById('inline-peer-link');
        const name = document.getElementById('inline-peer-name');
        const ext = document.getElementById('inline-peer-ext');
        return {
          color: getComputedStyle(peer).color,
          decoration: getComputedStyle(name).textDecorationLine,
          extOpacity: getComputedStyle(ext).opacity,
        };
      })()`),
      v => v.extOpacity === '1',
    )
    assert.notEqual(inlineHover.color, 'rgb(61, 111, 245)')
    assert.equal(inlineHover.decoration, 'none')
    assert.equal(inlineHover.extOpacity, '1', 'inline Style A ↗ arrow fades in on hover')

    for (const pt of [inlineCoords.peer, inlineCoords.title, inlineCoords.chev]) {
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y })
      await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 })
      await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 })
    }
    const afterInlineClicks = await evalJs('window.__log')
    assert.equal(afterInlineClicks.inlineJump, 1, 'clicking inline peer capsule jumps once')
    assert.equal(afterInlineClicks.inlineToggle, 2, 'clicking inline title and chevron button each toggle once')

    // 6. Left .crumbSeg lineage (order: -1) + native title truncating against the remaining right actions, contextmenu isolation, and hit-testing
    //    (the former right-side child identity chip is gone, so the title has the whole remaining header width)
    const headerCheck = await evalJs(`(() => {
      const box = document.getElementById('narrow-header').getBoundingClientRect();
      const lineage = document.getElementById('lineage-parent');
      const lr = lineage.getBoundingClientRect();
      const title = document.getElementById('native-child-title');
      const tr = title.getBoundingClientRect();
      const actions = document.getElementById('header-actions-end');
      const nr = actions.getBoundingClientRect();
      const crumb = document.getElementById('parent-crumb');
      const cr = crumb.getBoundingClientRect();
      const hitCrumb = document.elementFromPoint(cr.left + cr.width / 2, cr.top + cr.height / 2);
      const lineageStyle = getComputedStyle(lineage);
      const titleStyle = getComputedStyle(title);
      return {
        lineageOrder: lineageStyle.order,
        lineageLeftOfTitle: lr.right <= tr.left + 1,
        titleLeftOfActions: tr.right <= nr.left + 1,
        titleFontSize: titleStyle.fontSize,
        titleFontWeight: titleStyle.fontWeight,
        titleTruncates: titleStyle.textOverflow === 'ellipsis' && tr.width > 20 && tr.right <= nr.left + 1,
        noIdentityChip: document.querySelectorAll('.kode-agent-identity, .kode-child-model-pill').length === 0,
        fits: nr.right <= box.right + 1 && tr.right <= box.right + 1,
        crumbHit: Boolean(hitCrumb && (hitCrumb === crumb || crumb.contains(hitCrumb))),
        crumbCenter: { x: cr.left + cr.width / 2, y: cr.top + cr.height / 2 },
        titleCenter: { x: tr.left + Math.min(20, tr.width / 2), y: tr.top + tr.height / 2 },
      };
    })()`)
    assert.equal(headerCheck.lineageOrder, '-1', '.kode-lineage-parent uses order: -1 inside .crumbSeg')
    assert.equal(headerCheck.lineageLeftOfTitle, true, '.kode-lineage-parent renders to the left of native child title')
    assert.equal(headerCheck.titleLeftOfActions, true, 'native child title stays left of the remaining right actions')
    assert.equal(headerCheck.titleFontSize, '16px', 'native child title preserves 16px heading font-size')
    assert.equal(headerCheck.titleFontWeight, '600', 'native child title preserves 600 font-weight')
    assert.equal(headerCheck.titleTruncates, true, 'native child title truncates cleanly with ellipsis')
    assert.equal(headerCheck.noIdentityChip, true, 'header renders no avatar + model identity chip')
    assert.equal(headerCheck.fits, true, 'header fits inside narrow container without overflow')
    assert.equal(headerCheck.crumbHit, true, 'parent breadcrumb is directly clickable')
    assert.match(stylesSource, /\.kode-parent-crumb\{[^}]*-webkit-app-region:no-drag/, '.kode-parent-crumb disables macOS window drag')

    // Real right-click on parent crumb must NOT bubble to parent .crumbSeg; right-click on native title MUST bubble!
    await evalJs(`(() => {
      document.getElementById('parent-crumb').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    })()`)
    assert.equal((await evalJs('window.__log')).parentCtxMenu, 0, 'right-clicking .kode-parent-crumb does not trigger parent contextmenu')
    await evalJs(`(() => {
      document.getElementById('native-child-title').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    })()`)
    assert.equal((await evalJs('window.__log')).parentCtxMenu, 1, 'right-clicking native child title preserves parent rename contextmenu')

    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: headerCheck.crumbCenter.x, y: headerCheck.crumbCenter.y, button: 'left', clickCount: 1 })
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: headerCheck.crumbCenter.x, y: headerCheck.crumbCenter.y, button: 'left', clickCount: 1 })
    assert.equal((await evalJs('window.__log')).parentBack, 1, 'clicking left lineage breadcrumb invokes parent return')
  } finally {
    try { ws?.close() } catch {}
    chrome.kill('SIGKILL')
    await rm(userDataDir, { recursive: true, force: true })
  }
})

test('opening an unavailable peer reports the navigation error', async () => {
  const opened = [], errors = []
  const failure = new Error('archived')
  const scope = {
    workspaceDirectoryStore: { getSnapshot: () => ({ current: 'local', hosts: [] }) },
    transport: { current: 'local' },
    switchHost: async (_, { sessionId }) => { opened.push(sessionId); throw failure },
  }
  vm.runInNewContext(between('  function showPeerNavigationError(', '  function RelayToggle('), scope)
  await scope.openPeerSession('historical-peer', { onError: error => errors.push(error) })
  assert.deepEqual(opened, ['historical-peer'])
  assert.deepEqual(errors, [failure])
})

test('a relay peer resumes an archived alias into the native workspace view', async () => {
  // Compile the installed DSH view. Substitute its Cordis and persistence
  // infrastructure so the native archive reconciliation runs in Node.
  const artifact = await build({
    entryPoints: [new URL('../node_modules/@deepseek-ai/dsh-client-ui-workspace/src/client/navigation.ts', import.meta.url).pathname],
    bundle: true, platform: 'node', format: 'cjs', write: false,
    plugins: [{ name: 'navigation-fixture', setup(plugin) {
      plugin.onResolve({ filter: /^@deepseek-ai\/(cordis|dsh-client-store)$/ }, ({ path }) => ({ path, namespace: 'fixture' }))
      plugin.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `
        export class Service { constructor(ctx) { this.ctx = ctx } }
        export function defineStore(definition) { return definition }
        export function createSnapshotStore(initial) {
          let value = initial
          return { getSnapshot: () => value, set: next => { value = next } }
        }
      ` }))
    } }],
  })
  const module = { exports: {} }
  vm.runInNewContext(artifact.outputFiles[0].text, { module, AbortController })
  const { UiWorkspaceService } = module.exports
  const original = 'historical-peer', alias = 'native-peer'
  const archived = new Set([original]), references = new Set(), listeners = []
  const workspaces = {
    list: {
      getSnapshot: () => ({ archivedSessionIds: [...archived], phase: 'loading' }),
      subscribe: fn => { listeners.push(fn); return () => {} },
    },
    async unarchiveSession(id) { archived.delete(id); listeners.forEach(fn => fn()) },
  }
  const sessions = {
    list: { getSnapshot: () => ({ byId: { [original]: { id: original } } }), subscribe: () => () => {} },
    refresh: async () => {},
    subagentAddress: () => undefined,
    retain(id) {
      assert.equal(id, original)
      references.add(id)
      return { sessionId: id, release: () => references.delete(id) }
    },
  }
  const idle = { getSnapshot: () => ({}), subscribe: () => () => {} }
  const layout = { beginNavigation() {}, selectPanel() {} }
  const uiWorkspace = new UiWorkspaceService({
    layout, uiSession: { sessionStatus: idle }, effect: start => start(),
  }, {}, workspaces, sessions, {}, assert.fail, idle)
  uiWorkspace.openSession(original)
  listeners.forEach(fn => fn())
  assert.equal(references.size, 0, 'DSH clears a selected session while it is archived')

  const services = { workspaces, sessions, layout, uiWorkspace }
  const scope = {
    transport: { current: 'local' },
    switchHost(host, target) {
      assert.equal(host, 'local')
      return openSessionTarget({ get: key => services[key] }, target, new AbortController().signal, async url => {
        assert.equal(url, '/api/kode/native-sessions?summary=native-peer&resolve_alias=1')
        return { ok: true, json: async () => ({ alias, sessionId: original, summary: { sessionId: original } }) }
      })
    },
  }
  vm.runInNewContext(between('  function showPeerNavigationError(', '  function RelayToggle('), scope)
  await scope.openPeerSession(alias, { onError: assert.fail })
  listeners.forEach(fn => fn())
  assert.deepEqual([...references], [original])
  assert.equal(archived.size, 0)
})
