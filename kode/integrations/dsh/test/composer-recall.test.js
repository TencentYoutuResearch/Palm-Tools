import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
const helpers = source.slice(source.indexOf('// Composer recall:'), source.indexOf('var directoryBindingCache'))
const component = source.slice(source.indexOf('  /** A remote @bot mention'), source.indexOf('  function SteeringControls'))
const guard = readFileSync(new URL('../src/agent-client/composer-arrow-guard.js', import.meta.url), 'utf8')
const heightGuard = readFileSync(new URL('../src/agent-client/composer-height-guard.js', import.meta.url), 'utf8')
function memoryStorage() {
  const rows = new Map()
  return { getItem: key => rows.get(key) ?? null, setItem: (key, value) => rows.set(key, String(value)), removeItem: key => rows.delete(key) }
}
function load(storage = memoryStorage()) {
  const scope = { sessionStorage: storage, queueMicrotask: fn => fn(), Proxy, Reflect, document: { addEventListener() {}, removeEventListener() {} },
    h: (type, props) => ({ type, props }), useRef: () => ({}), useMemo: fn => fn(), useEffect: () => {},
    useState: () => [null, () => {}], React: { Fragment: 'fragment', useLayoutEffect: fn => fn() },
    IconPaperPlaneOutlineRegular: 'plane', fetchHost: async () => ({ ok: true }), parseHostJson: async () => ({}),
    setTimeout: () => 0, clearTimeout() {} }
  vm.runInNewContext(helpers + guard + heightGuard + component, scope)
  return scope
}
const user = (text, time, kind = 'user') => ({ kind, data: { time, source: { kind: 'user' }, content: [{ type: 'text', text }] } })

test('recall lists newest first, dedupes sent and cleared drafts, and skips the current draft and non-human input', () => {
  const storage = memoryStorage(), scope = load(storage)
  scope.archiveComposerText('s1', '  cleared idea  ', 'draft', 30, storage)
  scope.archiveComposerText('s1', 'second', 'sent', 25, storage)
  scope.archiveComposerText('other', 'elsewhere', 'sent', 99, storage)
  const nodes = [user('first', 10), user('second', 20), user('steered', 40, 'steering'), user('typing', 50),
    { kind: 'user', data: { time: 60, source: { kind: 'agent-message' }, content: [{ type: 'text', text: 'relay' }] } }]
  const entries = scope.composerRecallEntries('s1', nodes, 'typing', storage)
  assert.deepEqual(Array.from(entries, row => `${row.source}:${row.text}`), ['sent:steered', 'draft:cleared idea', 'sent:second', 'sent:first'])
})

test('↑ starts only at the draft start, walks to the oldest and ↓ restores the unsent draft', () => {
  const { composerRecallStep: step } = load()
  const entries = [{ text: 'newer', source: 'sent' }, { text: 'older', source: 'draft' }]
  const at = n => ({ start: n, end: n })
  assert.equal(step(null, 'up', 'draft', at(3), () => entries).text, undefined, 'caret inside the draft keeps ↑ for the editor')
  let move = step(null, 'up', 'draft', at(0), () => entries)
  assert.equal(move.text, 'newer')
  move = step(move.nav, 'up', 'newer', at(5), () => assert.fail('entries load once'))
  assert.equal(move.text, 'older')
  assert.equal(step(move.nav, 'up', 'older', at(5)).text, 'older', 'the oldest entry stays put')
  assert.equal(step(move.nav, 'down', 'older', at(2)).text, undefined, '↓ needs the caret at the end')
  move = step(move.nav, 'down', 'older', at(5))
  assert.equal(move.text, 'newer')
  move = step(move.nav, 'down', 'newer', at(5))
  assert.equal(move.text, 'draft')
  assert.equal(move.nav, null)
  assert.equal(step(null, 'down', 'draft', at(5)).text, undefined)
})

test('editing a recalled entry ends navigation instead of discarding the edit', () => {
  const { composerRecallStep: step } = load()
  const first = step(null, 'up', '', { start: 0, end: 0 }, () => [{ text: 'recalled', source: 'sent' }])
  const edited = step(first.nav, 'down', 'recalled plus edit', { start: 18, end: 18 })
  assert.equal(edited.text, undefined)
  assert.equal(edited.nav, null)
})

test('the wrapped keyboard yields to an open menu, modifiers and IME, and archives sent and cleared drafts', () => {
  const storage = memoryStorage(), listeners = {}, updates = [], calls = [], drafts = [], attributes = {}
  const scope = load(storage)
  scope.document = { addEventListener: (type, fn) => { listeners[type] = fn }, removeEventListener() {} }
  scope.useEffect = fn => fn()
  let menu = 'pass'
  const root = { contains: () => true, setAttribute: (key, value) => { attributes[key] = value }, removeAttribute: key => { delete attributes[key] } }
  const keyboard = {
    snapshot: { phase: 'plain', draft: '' }, caretSpan: () => ({ start: 0, end: 0 }),
    editor: { getRootElement: () => root, registerUpdateListener: fn => { updates.push(fn); return () => {} } },
    arbitrate: () => menu, submit: (...args) => calls.push(args), steerQueue() { calls.push(this === keyboard) },
  }
  const view = scope.ComposerRecall({ native: 'bar', keyboard, sessionId: 's1', inputActions: { setDraft: text => drafts.push(text) },
    useChat: select => select({ nodes: { values: () => [user('earlier', 1)] } }) })
  const wrapped = view.props.keyboard
  const press = (event = {}, composing = false) => { listeners.keydown({ key: 'ArrowUp', target: root, ...event }); return wrapped.arbitrate('up', composing) }
  menu = 'consumed'
  assert.equal(press(), 'consumed', 'an open trigger menu keeps the arrow')
  menu = 'pass'
  assert.equal(press({ shiftKey: true }), 'pass')
  assert.equal(press({ metaKey: true }), 'pass')
  assert.equal(press({}, true), 'pass')
  assert.equal(wrapped.arbitrate('up', false), 'pass', 'an arbitrate without its keydown is not recall')
  assert.deepEqual(drafts, [])
  assert.equal(press(), 'consumed')
  assert.deepEqual(drafts, ['earlier'])
  assert.equal(attributes['aria-description'], '历史消息 1/1')
  wrapped.steerQueue()
  assert.deepEqual(calls, [true], 'other keyboard verbs keep their receiver')

  keyboard.snapshot = { phase: 'plain', draft: 'brand new' }
  wrapped.submit('queue', 'enter')
  assert.deepEqual(calls.at(-1), ['queue', 'enter'])
  assert.equal(attributes['aria-description'], undefined)
  keyboard.snapshot = { phase: 'plain', draft: '' }; updates.forEach(fn => fn())
  keyboard.snapshot = { phase: 'plain', draft: 'half typed thought' }; updates.forEach(fn => fn())
  keyboard.snapshot = { phase: 'plain', draft: '' }; updates.forEach(fn => fn())
  assert.deepEqual(Array.from(scope.readComposerHistory('s1', storage), row => `${row.source}:${row.text}`), ['draft:half typed thought', 'sent:brand new'])
})

test('claimed commands keep the arrows', () => {
  const scope = load(), listeners = {}
  scope.document = { addEventListener: (type, fn) => { listeners[type] = fn }, removeEventListener() {} }
  scope.useEffect = fn => fn()
  const root = { contains: () => true, setAttribute() {}, removeAttribute() {} }
  const keyboard = { snapshot: { phase: 'claimed', draft: '/goal ' }, caretSpan: () => ({ start: 0, end: 0 }), arbitrate: () => 'pass', editor: { getRootElement: () => root } }
  const view = scope.ComposerRecall({ native: 'bar', keyboard, sessionId: 's1', inputActions: { setDraft: () => assert.fail('no recall') },
    useChat: select => select({ nodes: { values: () => [user('earlier', 1)] } }) })
  listeners.keydown({ key: 'ArrowUp', target: root })
  assert.equal(view.props.keyboard.arbitrate('up', false), 'pass')
})

test('the inert composer renders without a keyboard', () => {
  const view = load().ComposerRecall({ native: 'bar', sessionId: 's1' })
  assert.equal(view.type, 'bar')
  assert.equal(view.props.keyboard, undefined)
})


test('a right arrow clears stale recall state and restores a draft changed by caret-only reconciliation', () => {
  const storage = memoryStorage(), listeners = {}, updates = [], drafts = []
  const scope = load(storage)
  scope.document = { addEventListener: (type, fn) => { listeners[type] = fn }, removeEventListener() {} }
  scope.useEffect = fn => fn()
  const root = { contains: () => true, setAttribute() {}, removeAttribute() {}, hasAttribute: () => false }
  const keyboard = {
    snapshot: { phase: 'plain', draft: 'draft' }, caretSpan: () => ({ start: 5, end: 5 }),
    editor: { getRootElement: () => root, registerUpdateListener: fn => { updates.push(fn); return () => {} } },
    arbitrate: () => 'pass', submit() {}, steerQueue() {},
  }
  const view = scope.ComposerRecall({ native: 'bar', keyboard, sessionId: 's1',
    inputActions: { setDraft: text => drafts.push(text) },
    useChat: select => select({ nodes: { values: () => [user('earlier', 1)] } }) })
  const wrapped = view.props.keyboard
  // ↑ leaves a captured event; a following → must clear it.
  listeners.keydown({ key: 'ArrowUp', target: root })
  listeners.keydown({ key: 'ArrowRight', target: root })
  assert.equal(wrapped.arbitrate('up', false), 'pass', 'no recall without its own keydown')
  assert.equal(wrapped.arbitrate('enter', false), 'pass', 'non-arrow arbitration never recalls')
  assert.deepEqual(drafts, [])
  // Lexical DOM reconciliation inserting text on → is undone.
  keyboard.snapshot = { phase: 'plain', draft: 'draft + ghost hint' }
  updates.forEach(fn => fn())
  assert.deepEqual(drafts, ['draft'])
  // A second → with unchanged text must not rewrite anything.
  drafts.length = 0
  listeners.keydown({ key: 'ArrowRight', target: root })
  updates.forEach(fn => fn())
  assert.deepEqual(drafts, [])
  // IME and Cmd+Right keep their text; no guard is armed.
  listeners.keydown({ key: 'ArrowRight', target: root, isComposing: true })
  listeners.keydown({ key: 'ArrowRight', target: root, metaKey: true })
  keyboard.snapshot = { phase: 'plain', draft: 'committed text' }
  updates.forEach(fn => fn())
  assert.deepEqual(drafts, [])
})

test('arrow control/PUA keys and beforeinput never insert tofu glyphs into the composer', () => {
  const listeners = {}, updates = [], drafts = [], inserted = [], moves = []
  const scope = load()
  scope.clearTimeout = () => {}
  scope.document = { addEventListener: (type, fn) => { listeners[type] = fn }, removeEventListener() {} }
  scope.useEffect = fn => fn()
  const selection = { modify: (...args) => moves.push(args) }
  const root = { contains: () => true, setAttribute() {}, removeAttribute() {}, ownerDocument: { defaultView: { getSelection: () => selection } } }
  const keyboard = {
    snapshot: { phase: 'plain', draft: '来' }, caretSpan: () => ({ start: 1, end: 1 }),
    editor: { getRootElement: () => root, registerUpdateListener: fn => { updates.push(fn); return () => {} }, isComposing: () => false },
    arbitrate: () => 'pass', submit() {}, steerQueue() {},
  }
  scope.ComposerRecall({
    native: 'bar', keyboard, sessionId: 's1',
    inputActions: {
      setDraft: text => drafts.push(text),
      captureInsertion: () => ({ start: 1, end: 1, draftRev: 1 }),
      insertText: (text, span) => { inserted.push([text, span]); return true },
    },
    useChat: select => select({ nodes: { values: () => [] } }),
  })

  // Legacy Carbon 0x1D and Apple PUA U+F703 right arrows are intercepted and move the caret.
  for (const key of ['\u001d', '\uF703']) {
    let prevented = false, stopped = false
    listeners.keydown({
      key, code: 'ArrowRight', keyCode: 39, target: root,
      preventDefault: () => { prevented = true },
      stopImmediatePropagation: () => { stopped = true },
    })
    assert.equal(prevented, true, `${key.codePointAt(0).toString(16)} keydown prevented`)
    assert.equal(stopped, true)
  }
  assert.deepEqual(moves, [['move', 'forward', 'character'], ['move', 'forward', 'character']])

  // Late beforeinput carrying 0x1D / U+F703 is canceled; normal text and whitespace pass.
  for (const data of ['\u001d', '\uF703']) {
    let prevented = false, stopped = false
    listeners.beforeinput({
      inputType: 'insertText', data, target: root,
      preventDefault: () => { prevented = true },
      stopImmediatePropagation: () => { stopped = true },
    })
    assert.equal(prevented, true)
    assert.equal(stopped, true)
  }
  let normalPrevented = false
  listeners.beforeinput({ inputType: 'insertText', data: '来\n\t', target: root, preventDefault: () => { normalPrevented = true } })
  assert.equal(normalPrevented, false)

  // Mixed payload strips only control/PUA chars and inserts the clean text.
  let mixedPrevented = false
  listeners.beforeinput({
    inputType: 'insertText', data: '好\u001d', target: root,
    preventDefault: () => { mixedPrevented = true },
    stopImmediatePropagation() {},
  })
  assert.equal(mixedPrevented, true)
  assert.deepEqual(inserted, [['好', { start: 1, end: 1, draftRev: 1 }]])

  // Non-arrow keydown / compositionstart disarms rightGuard so real typing is preserved.
  listeners.keydown({ key: 'ArrowRight', target: root })
  listeners.keydown({ key: 'a', target: root })
  keyboard.snapshot = { phase: 'plain', draft: '来a' }
  updates.forEach(fn => fn())
  assert.deepEqual(drafts, [])

  // Any control/PUA character slipping into a plain draft is stripped on update; claimed drafts are untouched.
  keyboard.snapshot = { phase: 'plain', draft: '来\u001d\uF703' }
  updates.forEach(fn => fn())
  assert.deepEqual(drafts, ['来'])
  drafts.length = 0
  keyboard.snapshot = { phase: 'claimed', draft: '/cmd \u001d' }
  updates.forEach(fn => fn())
  assert.deepEqual(drafts, [])
})

test('remote @bot submissions dispatch to the bot session instead of answering locally', async () => {
  const listeners = {}, dispatches = [], receipts = []
  // Each progress long-poll waits until the test releases it.
  const gates = [], streams = []
  const scope = {
    sessionStorage: memoryStorage(), queueMicrotask: fn => fn(), Proxy, Reflect,
    document: { addEventListener: (type, fn) => { listeners[type] = fn }, removeEventListener() {} },
    React: { Fragment: 'fragment', useLayoutEffect: fn => fn() },
    IconPaperPlaneOutlineRegular: 'plane',
    fetchHost: async (url, options, host) => {
      dispatches.push({ url, body: options.body ? JSON.parse(options.body) : null, host })
      return { ok: true, url }
    },
    parseHostJson: async response => response.url.startsWith('/api/kode/dispatch/progress')
      ? new Promise(resolve => gates.push(state => resolve({ state })))
      : { ok: true, message_id: 'msg-1', state: 'queued', reply_contract: true, target: { name: 'GameMaster', node: 'Mac-Studio', nodeId: 'node-1', session: '10' } },
    openNodeSessionStream: (url, handlers) => { const stream = { url, handlers, closed: false }; streams.push(stream); return () => { stream.closed = true } },
    h: (type, props, ...children) => ({ type, props, children }),
    useRef: value => ({ current: value }), useMemo: fn => fn(), useEffect: fn => fn(),
    setTimeout: () => 0, clearTimeout() {},
  }
  const slots = []
  scope.useState = value => { const at = slots.length; slots[at] = value; return [slots[at], next => { slots[at] = next; receipts.push(next) }] }
  vm.runInNewContext(guard + heightGuard + source.slice(source.indexOf('  /** A remote @bot mention'), source.indexOf('  function VoiceProviderChoice')), scope)
  const chip = '<kode-ref kind="bot" name="GameMaster" id="bot_1" node="Mac-Studio" node_id="node-1" transport="cloud" session="10" />'
  assert.equal(scope.composerBotDispatch(`${chip} 帮我分析下`).content, '帮我分析下', 'legacy inline markup still parses')
  assert.equal(scope.composerBotDispatch('<kode-ref kind="bot" name="柚子PM" node="local" id="bot_2" session="s1" /> 你好'), null)
  // The editor keeps the chip as a reference span; the draft holds only its clipboard text.
  const payload = { kind: 'bot', name: 'GameMaster', id: 'bot_1', node: 'Mac-Studio', node_id: 'node-1', transport: 'cloud', session: '10', msession: 'kode:codex:t1' }
  const clip = '@Mac-Studio/GameMaster'
  const snapshot = {
    phase: 'plain', draft: `${clip} 帮我分析下`,
    references: [{ source: 'kode-mentions', ref: JSON.stringify(payload), offset: 0, length: clip.length, label: 'Mac-Studio / GameMaster', clipboardText: clip }],
  }
  const parsed = scope.composerBotDispatch(snapshot)
  assert.equal(parsed.content, '帮我分析下')
  assert.match(parsed.text, /^<kode-ref kind="bot" name="GameMaster" id="bot_1" node="Mac-Studio" node_id="node-1" transport="cloud" session="10" msession="kode:codex:t1" \/> 帮我分析下$/)
  assert.equal(scope.composerBotDispatch({ ...snapshot, draft: clip }), null, 'a bare mention is not a task')
  assert.equal(scope.composerBotDispatch({ draft: '帮我分析下', references: [{ source: 'kode-mentions', ref: JSON.stringify({ ...payload, node: 'local' }), offset: 0, length: 0, clipboardText: '' }] }), null)
  const drafts = [], submits = []
  const keyboard = {
    snapshot, caretSpan: () => ({ start: 0, end: 0 }),
    editor: { getRootElement: () => ({ contains: () => true, setAttribute() {}, removeAttribute() {} }) },
    arbitrate: () => 'pass', submit: (...args) => submits.push(args), steerQueue() {},
  }
  const view = scope.ComposerRecall({ native: 'bar', keyboard, sessionId: 's1',
    inputActions: { setDraft: text => drafts.push(text) },
    useChat: select => select({ nodes: { values: () => [] } }) })
  const flush = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)) }
  view.props.keyboard.submit('enter')
  await flush()
  assert.equal(streams.length, 1, 'the remote session is watched live')
  assert.equal(streams[0].url, '/api/kode/nodes/node-1/sessions/10/stream')
  gates.shift()('delivered')
  await flush()
  streams[0].handlers.onEvent({ type: 'message', payload: { role: 'user', text: 'ignored' } })
  streams[0].handlers.onEvent({ type: 'message', payload: { role: 'assistant', text: '先看协议\n正在分析 relay 的转发帧' } })
  await flush()
  assert.deepEqual({ state: receipts.at(-1).state, snippet: receipts.at(-1).snippet }, { state: 'working', snippet: '正在分析 relay 的转发帧' })
  gates.shift()('working')
  await flush()
  gates.shift()('replied')
  await flush()
  assert.equal(streams[0].closed, true, 'the stream closes once the reply arrives')
  const posted = dispatches.filter(row => row.url === '/api/kode/dispatch')
  assert.equal(posted.length, 1)
  assert.equal(posted[0].host, 'local', 'dispatch always uses the local backend')
  assert.equal(posted[0].body.text, parsed.text, 'the chip reaches the Host as kode-ref markup')
  assert.equal(posted[0].body.source_session, 's1')
  assert.equal(Array.from(submits).length, 0, 'no local answer for a remote bot mention')
  assert.equal(Array.from(drafts).join('|'), '', 'the draft is cleared after the dispatch')
  const polls = dispatches.filter(row => row.url.startsWith('/api/kode/dispatch/progress'))
  assert.deepEqual(polls.map(row => row.url), [
    '/api/kode/dispatch/progress?id=msg-1&seen=queued',
    '/api/kode/dispatch/progress?id=msg-1&seen=delivered',
    '/api/kode/dispatch/progress?id=msg-1&seen=working',
  ], 'each wait resumes from the receipt already shown and stops once replied')
  assert.deepEqual(receipts.map(row => row?.state), ['sending', 'queued', 'delivered', 'working', 'replied'])
  assert.equal(gates.length, 0, 'no further long-poll after the reply')
  assert.ok(receipts.every(row => /GameMaster/.test(row.name ?? '')), 'every receipt names the bot')
})

test('a dispatch to an older Kode shows that no report can come back', async () => {
  const receipts = []
  const scope = {
    sessionStorage: memoryStorage(), queueMicrotask: fn => fn(), Proxy, Reflect,
    document: { addEventListener() {}, removeEventListener() {} },
    React: { Fragment: 'fragment', useLayoutEffect: fn => fn() }, IconPaperPlaneOutlineRegular: 'plane',
    fetchHost: async url => ({ ok: true, url }),
    parseHostJson: async () => ({ ok: true, degraded: true, reply_contract: false, notice: '对方 Kode 版本过旧，无法自动回报', target: { name: 'GameMaster', node: 'Mac-Studio' } }),
    h: (type, props, ...children) => ({ type, props, children }),
    useRef: value => ({ current: value }), useMemo: fn => fn(), useEffect: fn => fn(), setTimeout: () => 0, clearTimeout() {},
  }
  // Hook order is stable across renders, so a re-render reads the latest receipt.
  const slots = []
  let cursor = 0
  scope.useState = value => { const at = cursor++; if (!(at in slots)) slots[at] = value; return [slots[at], next => { slots[at] = next; receipts.push(next) }] }
  vm.runInNewContext(guard + heightGuard + source.slice(source.indexOf('  /** A remote @bot mention'), source.indexOf('  function VoiceProviderChoice')), scope)
  const keyboard = {
    snapshot: { phase: 'plain', draft: '<kode-ref kind="bot" name="GameMaster" node="Mac-Studio" node_id="n" session="10" /> 走查', references: [] },
    caretSpan: () => ({ start: 0, end: 0 }), editor: { getRootElement: () => null }, arbitrate: () => 'pass', submit() {},
  }
  cursor = 0
  const view = scope.ComposerRecall({ native: 'bar', keyboard, sessionId: 's1', inputActions: { setDraft() {} }, useChat: () => undefined })
  view.props.keyboard.submit('enter')
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve))
  const last = receipts.at(-1)
  assert.equal(last.state, 'degraded')
  assert.equal(last.detail, '对方 Kode 版本过旧，无法自动回报')
  cursor = 0
  const rendered = scope.ComposerRecall({ native: 'bar', keyboard, sessionId: 's1', inputActions: { setDraft() {} }, useChat: () => undefined })
  assert.ok(JSON.stringify(rendered).includes('对方 Kode 版本过旧，无法自动回报'), 'the receipt states the limitation')
})

test('dispatch receipt renders no withdraw button while pending and preserves cancelled receipt status copy', async () => {
  const gates = [], streams = [], requests = []
  const scope = {
    sessionStorage: memoryStorage(), queueMicrotask: fn => fn(), Proxy, Reflect,
    document: { addEventListener() {}, removeEventListener() {} },
    React: { Fragment: 'fragment', useLayoutEffect: fn => fn() }, IconPaperPlaneOutlineRegular: 'plane',
    kodeT: (key, params) => params ? key.replace(/\{(\w+)\}/g, (_, k) => params[k] ?? '') : key,
    fetchHost: async url => { requests.push(url); return { ok: true, url } },
    parseHostJson: async response => response.url.startsWith('/api/kode/dispatch/progress')
      ? new Promise(resolve => gates.push(state => resolve({ state })))
      : { ok: true, message_id: 'msg-1', state: 'queued', reply_contract: true, target: { name: 'GameMaster', node: 'Mac-Studio', nodeId: 'node-1', session: '10' } },
    openNodeSessionStream: (url, handlers) => { const stream = { url, handlers, closed: false }; streams.push(stream); return () => { stream.closed = true } },
    h: (type, props, ...children) => ({ type, props, children }),
    useRef: value => ({ current: value }), useMemo: fn => fn(), useEffect: fn => fn(), setTimeout: () => 0, clearTimeout() {},
  }
  const slots = []
  let cursor = 0
  scope.useState = value => { const at = cursor++; if (!(at in slots)) slots[at] = value; return [slots[at], next => { slots[at] = next }] }
  vm.runInNewContext(guard + heightGuard + source.slice(source.indexOf('  /** A remote @bot mention'), source.indexOf('  function VoiceProviderChoice')), scope)
  const keyboard = {
    snapshot: { phase: 'plain', draft: '<kode-ref kind="bot" name="GameMaster" node="Mac-Studio" node_id="node-1" session="10" /> 走查', references: [] },
    caretSpan: () => ({ start: 0, end: 0 }), editor: { getRootElement: () => null }, arbitrate: () => 'pass', submit() {},
  }
  const render = () => {
    cursor = 0
    return scope.ComposerRecall({ native: 'bar', keyboard, sessionId: 's1', inputActions: { setDraft() {} }, useChat: () => undefined })
  }
  const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)) }

  render().props.keyboard.submit('enter')
  await flush()

  const pendingReceipt = findReceipt(render())
  assert.ok(pendingReceipt)
  assert.equal(pendingReceipt.props['data-state'], 'queued')
  assert.doesNotMatch(JSON.stringify(pendingReceipt), /撤回消息|WithdrawMessage/)
  const pendingButtons = (pendingReceipt.children ?? []).filter(child => child?.type === 'button')
  assert.deepEqual(pendingButtons.map(btn => btn.props?.['aria-label']), ['关闭'])

  gates.shift()('cancelled')
  await flush()

  const cancelledReceipt = findReceipt(render())
  assert.ok(cancelledReceipt)
  assert.equal(cancelledReceipt.props['data-state'], 'cancelled')
  assert.match(JSON.stringify(cancelledReceipt), /已撤回发给 Mac-Studio \/ GameMaster 的消息/)
  assert.equal(streams[0].closed, true, 'cancelled state closes the live stream')
  assert.equal(gates.length, 0, 'cancelled state stops further progress polling')
  assert.equal(requests.some(url => url.includes('/cancellation')), false)
})

function findReceipt(node) {
  if (!node || typeof node !== 'object') return null
  if (node.props?.className === 'kode-dispatch-receipt') return node
  for (const child of node.children ?? []) { const found = findReceipt(child); if (found) return found }
  return null
}
