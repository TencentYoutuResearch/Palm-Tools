import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { headlessArgs, resolveChrome } from './headless-chrome.js'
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

test('canRewritePlainDraft refuses setDraft when InputState.occurrences, legacy references/quotes, or DOM quote/chip nodes are present', () => {
  const listeners = {}, updates = [], drafts = []
  const scope = load()
  scope.clearTimeout = () => {}
  scope.document = { addEventListener: (type, fn) => { listeners[type] = fn }, removeEventListener() {} }
  scope.useEffect = fn => fn()
  let mountedDecorator = null
  const root = {
    contains: () => true, setAttribute() {}, removeAttribute() {}, hasAttribute: () => false,
    querySelector: () => mountedDecorator,
  }
  const occurrence = { occurrenceId: 1, source: 'file', ref: 'src/a.js', offset: 0, length: 9, label: 'a.js', clipboardText: '@src/a.js' }
  const keyboard = {
    snapshot: { phase: 'plain', draft: '@src/a.js check', occurrences: [occurrence] },
    caretSpan: () => ({ start: 15, end: 15 }),
    editor: { getRootElement: () => root, registerUpdateListener: fn => { updates.push(fn); return () => {} }, isComposing: () => false },
    arbitrate: () => 'pass', submit() {}, steerQueue() {},
  }
  scope.ComposerRecall({
    native: 'bar', keyboard, sessionId: 's1',
    inputActions: { setDraft: text => drafts.push(text) },
    useChat: select => select({ nodes: { values: () => [] } }),
  })

  // Upstream InputState.occurrences blocks both rightGuard and control-char setDraft rewrites.
  listeners.keydown({ key: 'ArrowRight', target: root })
  keyboard.snapshot = { phase: 'plain', draft: '@src/a.js check + ghost', occurrences: [occurrence] }
  updates.forEach(fn => fn())
  assert.deepEqual(drafts, [], 'rightGuard must not call setDraft while occurrences exist')

  keyboard.snapshot = { phase: 'plain', draft: '@src/a.js check\u001d', occurrences: [occurrence] }
  updates.forEach(fn => fn())
  assert.deepEqual(drafts, [], 'control-char stripping must not call setDraft while occurrences exist')

  // Legacy references / quotes snapshots are also protected.
  for (const extra of [{ references: [occurrence] }, { quotes: [{ offset: 0, length: 4, text: 'hi' }] }]) {
    listeners.keydown({ key: 'ArrowRight', target: root })
    keyboard.snapshot = { phase: 'plain', draft: 'changed\u001d', occurrences: [], ...extra }
    updates.forEach(fn => fn())
    assert.deepEqual(drafts, [])
  }

  // Mounted QuoteNode DOM ([data-composer-quote]) is protected even though InputState omits quotes.
  mountedDecorator = { nodeType: 1 }
  listeners.keydown({ key: 'ArrowRight', target: root })
  keyboard.snapshot = { phase: 'plain', draft: '> quote\n\nhi\u001d', occurrences: [] }
  updates.forEach(fn => fn())
  assert.deepEqual(drafts, [])

  // Once plain and free of chips/quotes, plain draft rewrites resume.
  mountedDecorator = null
  keyboard.snapshot = { phase: 'plain', draft: 'plain\u001d', occurrences: [] }
  updates.forEach(fn => fn())
  assert.deepEqual(drafts, ['plain'])
})

test('capture-phase delete/linebreak keydown syncs stale Lexical DOM selection across M8/M7 and M1 without touching synced, IME or external events', () => {
  const listeners = {}, dispatched = [], discreteUpdates = []
  const scope = load()
  scope.Event = class Event { constructor(type) { this.type = type } }
  const textNode = { nodeType: 3, nodeValue: 'abcdef', parentElement: null }
  const textSpan = { nodeType: 1, firstChild: textNode, closest: () => null }
  textNode.parentElement = textSpan
  const quoteButton = { nodeType: 1, closest: sel => sel === '[contenteditable="false"]' ? { nodeType: 1 } : null }

  const domSelection = { rangeCount: 1, anchorNode: textNode, anchorOffset: 6, focusNode: textNode, focusOffset: 6 }
  let lexSelection = { anchor: { key: 't1', offset: 6, type: 'text' }, focus: { key: 't1', offset: 6, type: 'text' } }
  let isFromDOMUpdate = false, composing = false

  const doc = {
    activeElement: null,
    defaultView: { Event: scope.Event, getSelection: () => domSelection },
    addEventListener: (type, fn) => { listeners[type] = fn },
    removeEventListener() {},
    dispatchEvent(event) {
      dispatched.push(event.type)
      if (event.type !== 'selectionchange') return true
      // Mirror Lexical 0.49.0 Wn()/Rn(): first selectionchange after DOM update swallows interior text offsets.
      if (isFromDOMUpdate) {
        isFromDOMUpdate = false
        const interior = off => off !== 0 && off !== textNode.nodeValue.length
        if (interior(domSelection.anchorOffset) && interior(domSelection.focusOffset)) return true
      }
      editor._pendingEditorState = {
        _selection: {
          anchor: { key: 't1', offset: domSelection.anchorOffset, type: 'text' },
          focus: { key: 't1', offset: domSelection.focusOffset, type: 'text' },
        },
      }
      return true
    },
  }
  const root = {
    isContentEditable: true, ownerDocument: doc,
    contains: node => node === root || node === textSpan || node === textNode || node === quoteButton,
    setAttribute() {}, removeAttribute() {}, hasAttribute: () => false,
    closest: () => root,
  }
  doc.activeElement = root
  const editor = {
    _pendingEditorState: null,
    _inputState: { compositionPhase: 'idle' },
    getRootElement: () => root,
    isEditable: () => true,
    isComposing: () => composing,
    getElementByKey: key => key === 't1' ? textSpan : null,
    getEditorState: () => ({ _selection: lexSelection }),
    update(fn, options) {
      discreteUpdates.push(Boolean(options?.discrete))
      fn()
      if (this._pendingEditorState) {
        lexSelection = this._pendingEditorState._selection
        this._pendingEditorState = null
      }
    },
    registerUpdateListener: () => () => {},
  }
  scope.document = doc
  scope.useEffect = fn => fn()
  scope.ComposerRecall({
    native: 'bar',
    keyboard: { snapshot: { phase: 'plain', draft: 'abcdef', occurrences: [] }, caretSpan: () => ({ start: 6, end: 6 }), editor, arbitrate: () => 'pass', submit() {} },
    sessionId: 's1', inputActions: { setDraft() {} }, useChat: () => undefined,
  })

  // 1. Already-synced selection: 0 selectionchange dispatches, 0 discrete flushes.
  listeners.keydown({ key: 'Backspace', target: root })
  assert.deepEqual(dispatched, [])
  assert.deepEqual(discreteUpdates, [])

  // 2. M8/M7 (click/arrow moved DOM caret to offset 2, selectionchange not yet delivered): 1 selectionchange + discrete flush.
  domSelection.anchorOffset = domSelection.focusOffset = 2
  listeners.keydown({ key: 'Backspace', target: root })
  assert.deepEqual(dispatched, ['selectionchange'])
  assert.deepEqual(discreteUpdates, [true])
  assert.equal(lexSelection.anchor.offset, 2)

  // 3. M1 (isSelectionChangeFromDOMUpdate=true swallows 1st selectionchange on interior offset 3): 2 selectionchanges + discrete flush.
  dispatched.length = 0; discreteUpdates.length = 0
  lexSelection = { anchor: { key: 't1', offset: 6, type: 'text' }, focus: { key: 't1', offset: 6, type: 'text' } }
  isFromDOMUpdate = true
  domSelection.anchorOffset = domSelection.focusOffset = 3
  listeners.keydown({ key: 'Backspace', target: textSpan })
  assert.deepEqual(dispatched, ['selectionchange', 'selectionchange'])
  assert.deepEqual(discreteUpdates, [true])
  assert.equal(lexSelection.anchor.offset, 3)

  // 4. Delete, Shift+Enter, and Ctrl+H/D/K/O also sync when stale; plain Enter and printable keys do not.
  for (const [idx, ev] of [
    { key: 'Delete' },
    { key: 'Enter', shiftKey: true },
    { key: 'h', ctrlKey: true },
    { key: 'k', ctrlKey: true },
  ].entries()) {
    dispatched.length = 0; discreteUpdates.length = 0
    domSelection.anchorOffset = domSelection.focusOffset = idx + 1
    listeners.keydown({ ...ev, target: root })
    assert.equal(dispatched.length, 1, `${ev.key} syncs stale DOM selection`)
    assert.equal(lexSelection.anchor.offset, idx + 1)
  }
  dispatched.length = 0; discreteUpdates.length = 0
  domSelection.anchorOffset = domSelection.focusOffset = 1
  for (const ev of [{ key: 'a' }, { key: '/' }, { key: '$' }, { key: 'Enter' }, { key: 'ArrowLeft' }]) {
    listeners.keydown({ ...ev, target: root })
  }
  assert.deepEqual(dispatched, [], 'typing, triggers, plain Enter and navigation arrows never force synthetic selectionchange')

  // 5. IME composition, decorator [contenteditable="false"] controls, and unfocused roots are untouched.
  listeners.keydown({ key: 'Backspace', target: root, isComposing: true })
  listeners.keydown({ key: 'Backspace', target: root, keyCode: 229 })
  composing = true; listeners.keydown({ key: 'Backspace', target: root }); composing = false
  editor._inputState.compositionPhase = 'ending-safari'
  listeners.keydown({ key: 'Backspace', target: root })
  editor._inputState.compositionPhase = 'idle'
  listeners.keydown({ key: 'Backspace', target: quoteButton })
  doc.activeElement = { nodeType: 1 }
  listeners.keydown({ key: 'Backspace', target: root })
  assert.deepEqual(dispatched, [])
})

test('syncComposerDomSelection dispatches second selectionchange when stale _pendingEditorState coexists with isSelectionChangeFromDOMUpdate, and syncs Cmd/Ctrl+C/X/V plus capture copy/cut/paste events', () => {
  const docListeners = {}, dispatched = [], discreteUpdates = [], drafts = []
  const makeTrackedRoot = doc => {
    const map = new Map()
    const el = {
      isContentEditable: true,
      ownerDocument: doc,
      listeners: map,
      contains: null,
      setAttribute() {},
      removeAttribute() {},
      hasAttribute: () => false,
      closest: () => el,
      querySelector: () => null,
      addEventListener(type, fn, capture) {
        const key = `${type}:${Boolean(capture)}`
        const list = map.get(key) ?? []
        list.push(fn)
        map.set(key, list)
      },
      removeEventListener(type, fn, capture) {
        const key = `${type}:${Boolean(capture)}`
        const list = (map.get(key) ?? []).filter(item => item !== fn)
        if (list.length) map.set(key, list)
        else map.delete(key)
      },
      dispatchCapture(event) {
        for (const fn of [...(map.get(`${event.type}:true`) ?? [])]) fn(event)
      },
    }
    return el
  }

  const scope = load()
  scope.Event = class Event { constructor(type) { this.type = type } }
  const textNode = { nodeType: 3, nodeValue: 'abcdef', parentElement: null }
  const textSpan = { nodeType: 1, firstChild: textNode, closest: () => null }
  textNode.parentElement = textSpan

  const domSelection = { rangeCount: 1, anchorNode: textNode, anchorOffset: 6, focusNode: textNode, focusOffset: 6 }
  let lexSelection = { anchor: { key: 't1', offset: 6, type: 'text' }, focus: { key: 't1', offset: 6, type: 'text' } }
  let isFromDOMUpdate = false
  const committedMarkers = [], updateTags = []

  const doc = {
    activeElement: null,
    defaultView: { Event: scope.Event, getSelection: () => domSelection },
    addEventListener: (type, fn) => { docListeners[type] = fn },
    removeEventListener() {},
    dispatchEvent(event) {
      dispatched.push(event.type)
      if (event.type !== 'selectionchange') return true
      // First selectionchange after DOM update clears flag and returns without touching stale _pendingEditorState.
      if (isFromDOMUpdate) {
        isFromDOMUpdate = false
        const interior = off => off !== 0 && off !== textNode.nodeValue.length
        if (interior(domSelection.anchorOffset) && interior(domSelection.focusOffset)) return true
      }
      // Faithfully mirror Lexical 0.49.0 Mi(): selectionchange only rebuilds _selection from DOM
      // when _pendingEditorState is null or _readOnly === true; writable (_readOnly === false) keeps its stale _selection!
      if (editor._pendingEditorState === null || editor._pendingEditorState._readOnly === true) {
        editor._pendingEditorState = {
          ...(editor._pendingEditorState ?? {}),
          _readOnly: false,
          _selection: {
            anchor: { key: 't1', offset: domSelection.anchorOffset, type: 'text' },
            focus: { key: 't1', offset: domSelection.focusOffset, type: 'text' },
          },
        }
      }
      return true
    },
  }

  const root = makeTrackedRoot(doc)
  const swappedRoot = makeTrackedRoot(doc)
  root.contains = node => node === root || node === textSpan || node === textNode
  swappedRoot.contains = node => node === swappedRoot || node === textSpan || node === textNode
  doc.activeElement = root

  let currentRoot = root
  let rootListener = null
  const cleanups = []
  const updates = []
  const editor = {
    _pendingEditorState: null,
    _inputState: { compositionPhase: 'idle' },
    getRootElement: () => currentRoot,
    isEditable: () => true,
    isComposing: () => false,
    getElementByKey: key => key === 't1' ? textSpan : null,
    getEditorState: () => ({ _selection: lexSelection }),
    registerRootListener(fn) {
      rootListener = fn
      fn(currentRoot, null)
      return () => { if (rootListener === fn) rootListener = null }
    },
    update(fn, options) {
      discreteUpdates.push(Boolean(options?.discrete))
      updateTags.push(options?.tag ?? null)
      fn()
      if (this._pendingEditorState) {
        if (this._pendingEditorState.pendingMarker) committedMarkers.push(this._pendingEditorState.pendingMarker)
        lexSelection = this._pendingEditorState._selection
        if (options?.discrete && options?.tag !== 'skip-dom-selection') {
          domSelection.anchorOffset = lexSelection.anchor.offset
          domSelection.focusOffset = lexSelection.focus.offset
        }
        this._pendingEditorState = null
      }
    },
    registerUpdateListener: fn => { updates.push(fn); return () => {} },
  }
  const keyboard = {
    snapshot: { phase: 'plain', draft: 'abcdef', occurrences: [] },
    caretSpan: () => ({ start: 6, end: 6 }),
    editor,
    arbitrate: () => 'pass',
    submit() {},
  }
  scope.document = doc
  scope.useEffect = fn => { const c = fn(); if (typeof c === 'function') cleanups.push(c) }
  scope.ComposerRecall({
    native: 'bar',
    keyboard,
    sessionId: 's1',
    inputActions: { setDraft: text => drafts.push(text) },
    useChat: () => undefined,
  })

  // ── P2-1a: Writable _pendingEditorState (_readOnly === false) + pending edit + isSelectionChangeFromDOMUpdate=true ──
  editor._pendingEditorState = {
    _readOnly: false,
    pendingMarker: 'writable-edit-preserved',
    _selection: {
      anchor: { key: 't1', offset: 5, type: 'text' },
      focus: { key: 't1', offset: 5, type: 'text' },
    },
  }
  isFromDOMUpdate = true
  domSelection.anchorOffset = 2
  domSelection.focusOffset = 4
  docListeners.keydown({ key: 'Backspace', target: textSpan })
  assert.deepEqual(committedMarkers, ['writable-edit-preserved'], 'pending edit in writable _pendingEditorState is committed, not discarded')
  assert.deepEqual(updateTags, ['skip-dom-selection', null], 'writable _pendingEditorState flushes with skip-dom-selection before rebuilding DOM selection')
  assert.deepEqual(dispatched, ['selectionchange', 'selectionchange'], 'dispatches 2 selectionchanges to clear flag and rebuild DOM selection')
  assert.deepEqual(discreteUpdates, [true, true])
  assert.deepEqual({ anchor: lexSelection.anchor.offset, focus: lexSelection.focus.offset }, { anchor: 2, focus: 4 })

  // ── P2-1b: Read-only _pendingEditorState (_readOnly === true) + isSelectionChangeFromDOMUpdate=true ──
  dispatched.length = 0; discreteUpdates.length = 0; updateTags.length = 0
  editor._pendingEditorState = {
    _readOnly: true,
    _selection: {
      anchor: { key: 't1', offset: 5, type: 'text' },
      focus: { key: 't1', offset: 5, type: 'text' },
    },
  }
  isFromDOMUpdate = true
  domSelection.anchorOffset = 1
  domSelection.focusOffset = 3
  docListeners.keydown({ key: 'Backspace', target: textSpan })
  assert.deepEqual(dispatched, ['selectionchange', 'selectionchange'])
  assert.deepEqual(discreteUpdates, [true])
  assert.deepEqual({ anchor: lexSelection.anchor.offset, focus: lexSelection.focus.offset }, { anchor: 1, focus: 3 })

  // ── P3-2a: Cmd/Ctrl+C/X/V (and Cmd/Ctrl+Shift+V) sync stale DOM selection; Alt / Ctrl+Meta / Cmd+Shift+C/X / plain c/x/v do not ──
  for (const [idx, ev] of [
    { key: 'c', metaKey: true },
    { key: 'x', metaKey: true },
    { key: 'v', metaKey: true },
    { key: 'C', ctrlKey: true },
    { key: 'X', ctrlKey: true },
    { key: 'V', ctrlKey: true },
    { key: 'v', metaKey: true, shiftKey: true },
  ].entries()) {
    dispatched.length = 0; discreteUpdates.length = 0
    const start = idx % 3, end = start + 2
    domSelection.anchorOffset = start
    domSelection.focusOffset = end
    docListeners.keydown({ ...ev, target: root })
    assert.deepEqual(dispatched, ['selectionchange'], `${JSON.stringify(ev)} syncs stale selection`)
    assert.deepEqual(discreteUpdates, [true])
    assert.deepEqual({ anchor: lexSelection.anchor.offset, focus: lexSelection.focus.offset }, { anchor: start, focus: end })
  }

  dispatched.length = 0; discreteUpdates.length = 0
  domSelection.anchorOffset = 1; domSelection.focusOffset = 5
  for (const ev of [
    { key: 'c' },
    { key: 'x' },
    { key: 'v' },
    { key: 'c', metaKey: true, altKey: true },
    { key: 'x', ctrlKey: true, altKey: true },
    { key: 'v', metaKey: true, ctrlKey: true },
    { key: 'c', metaKey: true, shiftKey: true },
    { key: 'x', ctrlKey: true, shiftKey: true },
  ]) {
    docListeners.keydown({ ...ev, target: root })
  }
  assert.deepEqual(dispatched, [], 'plain c/x/v, Alt combos, Ctrl+Meta, and DevTools Cmd/Ctrl+Shift+C/X must not sync')

  // ── P3-2b: Capture-phase copy/cut/paste on composer root sync stale DOM selection (including right-click menu without keydown) ──
  assert.equal(root.listeners.get('copy:true')?.length, 1)
  assert.equal(root.listeners.get('cut:true')?.length, 1)
  assert.equal(root.listeners.get('paste:true')?.length, 1)

  for (const [idx, type] of ['copy', 'cut', 'paste'].entries()) {
    dispatched.length = 0; discreteUpdates.length = 0
    const start = idx + 1, end = idx + 3
    domSelection.anchorOffset = start
    domSelection.focusOffset = end
    if (type === 'cut') {
      // Combine writable stale _pendingEditorState (_readOnly === false) + M1 on right-click cut as well
      editor._pendingEditorState = {
        _readOnly: false,
        _selection: { anchor: { key: 't1', offset: 0, type: 'text' }, focus: { key: 't1', offset: 6, type: 'text' } },
      }
      isFromDOMUpdate = true
    }
    root.dispatchCapture({ type, target: textSpan })
    assert.deepEqual(dispatched, type === 'cut' ? ['selectionchange', 'selectionchange'] : ['selectionchange'], `capture ${type} syncs stale DOM selection`)
    assert.deepEqual(discreteUpdates, type === 'cut' ? [true, true] : [true])
    assert.deepEqual({ anchor: lexSelection.anchor.offset, focus: lexSelection.focus.offset }, { anchor: start, focus: end })

    // Already-synced selection (or browser clipboard event immediately after Cmd/Ctrl+C/X/V keydown): 0 synthetic events!
    dispatched.length = 0; discreteUpdates.length = 0
    root.dispatchCapture({ type, target: textSpan })
    assert.deepEqual(dispatched, [], `already-synced ${type} dispatches 0 synthetic selectionchange events`)
    assert.deepEqual(discreteUpdates, [], `already-synced ${type} runs 0 discrete updates`)
  }

  // Right-click cut immediately after ArrowRight clears rightGuard instead of reverting the cut draft
  docListeners.keydown({ key: 'ArrowRight', target: root })
  root.dispatchCapture({ type: 'cut', target: textSpan })
  keyboard.snapshot = { phase: 'plain', draft: 'abef', occurrences: [] }
  updates.forEach(fn => fn())
  assert.deepEqual(drafts, [], 'capture cut disarms rightGuard so real cut edits are kept')

  // Root swap moves capture listeners cleanly, and unmount removes all copy/cut/paste listeners
  currentRoot = swappedRoot
  doc.activeElement = swappedRoot
  rootListener?.(swappedRoot, root)
  assert.equal(root.listeners.size, 0, 'previous root listeners removed on root swap')
  assert.equal(swappedRoot.listeners.get('copy:true')?.length, 1)
  assert.equal(swappedRoot.listeners.get('cut:true')?.length, 1)
  assert.equal(swappedRoot.listeners.get('paste:true')?.length, 1)

  while (cleanups.length) cleanups.pop()()
  assert.equal(swappedRoot.listeners.size, 0, 'all capture copy/cut/paste listeners removed on unmount')
  dispatched.length = 0
  domSelection.anchorOffset = 0; domSelection.focusOffset = 2
  swappedRoot.dispatchCapture({ type: 'paste', target: swappedRoot })
  assert.deepEqual(dispatched, [])
})

const CHROME_PATH = resolveChrome()
function resolveOptionalPackageDir(specifier) {
  try {
    const req = createRequire(import.meta.url)
    return dirname(req.resolve(`${specifier}/package.json`))
  } catch { return null }
}
const CONVERSATION_PKG = resolveOptionalPackageDir('@deepseek-ai/dsh-client-ui-conversation')
const TRIGGER_PKG = resolveOptionalPackageDir('@deepseek-ai/dsh-client-ui-input-trigger')
const ESBUILD_PKG = resolveOptionalPackageDir('esbuild')
const ESBUILD_BIN = ESBUILD_PKG && existsSync(join(ESBUILD_PKG, 'bin/esbuild')) ? join(ESBUILD_PKG, 'bin/esbuild') : null
const CONVERSATION_MAP = CONVERSATION_PKG && existsSync(join(CONVERSATION_PKG, 'lib/client.js.map'))
  ? join(CONVERSATION_PKG, 'lib/client.js.map') : null

test('headless Chrome: Lexical 0.49.0 M1/M7/M8 delete-key sync and occurrences guard preserve IME, Undo/Redo, and / and $ menus', {
  skip: !CHROME_PATH || !CONVERSATION_MAP || !TRIGGER_PKG || !ESBUILD_BIN,
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-composer-lexical-'))
  const lexDir = join(dir, 'lexical')
  const stubDir = join(dir, 'stubs')
  await mkdir(lexDir, { recursive: true })
  await mkdir(stubDir, { recursive: true })

  let chrome, ws
  try {
    const map = JSON.parse(readFileSync(CONVERSATION_MAP, 'utf8'))
    map.sources.forEach((src, i) => {
      if (/lexical/i.test(src)) {
        const content = map.sourcesContent?.[i]
        if (content) writeFile(join(lexDir, basename(src)), content, 'utf8')
      }
      if (src.endsWith('/clsx.mjs')) writeFile(join(stubDir, 'clsx.mjs'), map.sourcesContent[i], 'utf8')
      if (src.endsWith('/file-reference/src/grammar.ts')) {
        writeFile(join(stubDir, 'grammar.ts'), map.sourcesContent[i].replace('@deepseek-ai/dsh-workspace-path', './workspace-path.mjs'), 'utf8')
      }
      if (src.endsWith('/workspace-path/lib/index.js')) writeFile(join(stubDir, 'workspace-path.mjs'), map.sourcesContent[i], 'utf8')
    })
    await Promise.all([
      writeFile(join(stubDir, 'dragon.mjs'), 'export const DragonExtension = { name: "@lexical/dragon" }\n'),
      writeFile(join(stubDir, 'jsx-runtime.mjs'), 'export const Fragment = Symbol.for("react.fragment"); export const jsx = (t, p, k) => ({ type: t, props: p, key: k }); export const jsxs = jsx;\n'),
      writeFile(join(stubDir, 'client-store.mjs'), 'export function createSnapshotStore(v){const s=new Set();return{getSnapshot:()=>v,set(n){if(Object.is(v,n))return;v=n;for(const f of [...s])f()},subscribe(f){s.add(f);return()=>s.delete(f)}}}\n'),
      writeFile(join(stubDir, 'primitives.mjs'), 'export const formatQuoteText=t=>String(t??"").split("\\n").map(l=>l===""?">":"> "+l).join("\\n")+"\\n\\n";export const QuotePreview=p=>p;export const ReferenceChip=p=>p;export const HoverCard=p=>p;export const HoverCardGroup=p=>p;export const ReferenceIconRegular=p=>p;export const focusWithoutRing=(e,o)=>e?.focus?.(o);export const isMobileDevice=()=>false;export const modalSelector="[data-modal]";\n'),
    ])
    // Ensure async source writes finished
    for (let i = 0; i < map.sources.length; i++) {
      const src = map.sources[i]
      if (/lexical/i.test(src) && map.sourcesContent?.[i]) await writeFile(join(lexDir, basename(src)), map.sourcesContent[i], 'utf8')
    }
    await writeFile(join(dir, 'entry.ts'), [
      `import * as Lexical from 'lexical'`,
      `import { SessionInputShell } from ${JSON.stringify(join(CONVERSATION_PKG, 'src/client/input/facade.ts'))}`,
      `import { registerComposerKeymap } from ${JSON.stringify(join(CONVERSATION_PKG, 'src/client/input/editor/keymap.ts'))}`,
      `import { InputTriggerController } from ${JSON.stringify(join(TRIGGER_PKG, 'src/client/controller.ts'))}`,
      `window.__HARNESS__ = { Lexical, SessionInputShell, registerComposerKeymap, InputTriggerController }`,
    ].join('\n'))

    const bundlePath = join(dir, 'bundle.js')
    execFileSync(ESBUILD_BIN, [
      join(dir, 'entry.ts'), '--bundle', '--format=iife', '--platform=browser', '--target=chrome120', '--jsx=automatic',
      `--alias:react/jsx-runtime=${join(stubDir, 'jsx-runtime.mjs')}`,
      `--alias:@deepseek-ai/dsh-client-store=${join(stubDir, 'client-store.mjs')}`,
      `--alias:@deepseek-ai/dsh-client-ui-primitives/client=${join(stubDir, 'primitives.mjs')}`,
      `--alias:@deepseek-ai/dsh-client-ui-primitives=${join(stubDir, 'primitives.mjs')}`,
      `--alias:@deepseek-ai/dsh-file-reference/grammar=${join(stubDir, 'grammar.ts')}`,
      `--alias:clsx=${join(stubDir, 'clsx.mjs')}`,
      `--alias:lexical=${join(lexDir, 'Lexical.prod.mjs')}`,
      `--alias:@lexical/selection=${join(lexDir, 'LexicalSelection.prod.mjs')}`,
      `--alias:@lexical/utils=${join(lexDir, 'LexicalUtils.prod.mjs')}`,
      `--alias:@lexical/extension=${join(lexDir, 'LexicalExtension.prod.mjs')}`,
      `--alias:@lexical/html=${join(lexDir, 'LexicalHtml.prod.mjs')}`,
      `--alias:@lexical/clipboard=${join(lexDir, 'LexicalClipboard.prod.mjs')}`,
      `--alias:@lexical/plain-text=${join(lexDir, 'LexicalPlainText.prod.mjs')}`,
      `--alias:@lexical/history=${join(lexDir, 'LexicalHistory.prod.mjs')}`,
      `--alias:@lexical/text=${join(lexDir, 'LexicalText.prod.mjs')}`,
      `--alias:@lexical/dragon=${join(stubDir, 'dragon.mjs')}`,
      '--loader:.module.css=local-css', '--loader:.css=css', `--outfile=${bundlePath}`,
    ], { stdio: 'pipe' })

    const bundleJs = readFileSync(bundlePath, 'utf8')
    const composerRecallOnly = source.slice(source.indexOf('  /** A remote @bot mention'), source.indexOf('  function VoiceProviderChoice'))
    const htmlPath = join(dir, 'composer.html')
    await writeFile(htmlPath, `<!doctype html><html><head><meta charset="utf-8"><style>
      body{margin:16px;font-family:monospace;font-size:16px}
      #composer{min-height:40px;padding:8px;border:1px solid #888;white-space:pre-wrap;outline:none;line-height:24px}
      [data-composer-chip],[data-composer-command],[data-composer-quote]{display:inline-block;min-width:10px;min-height:14px}
    </style></head><body><div data-input-scroll><div id="composer" contenteditable="true" role="textbox" data-composer-input></div></div>
    <script>
      const __realQM = window.queueMicrotask.bind(window);
      window.__deferNextQM = 0;
      window.queueMicrotask = fn => {
        if (window.__deferNextQM > 0) { window.__deferNextQM--; setTimeout(fn, 100); return; }
        __realQM(fn);
      };
    </script>
    <script>${bundleJs}</script>
    <script>
      var __cleanups = [];
      const React = { Fragment: 'fragment', useLayoutEffect: fn => { const c = fn(); if (typeof c === 'function') __cleanups.push(c); } };
      const h = (t, p, ...c) => ({ type: t, props: p, children: c });
      const useState = v => [typeof v === 'function' ? v() : v, () => {}];
      const useRef = v => ({ current: v });
      const useMemo = fn => fn();
      const useEffect = fn => { const c = fn(); if (typeof c === 'function') __cleanups.push(c); };
      const IconPaperPlaneOutlineRegular = 'plane', kodeT = k => k, fetchHost = async () => ({ ok: true });
      ${helpers}
      ${guard}
      ${heightGuard}
      ${composerRecallOnly}
      window.boot = (withKode = true) => {
        if (window.__teardown) window.__teardown();
        __cleanups = [];
        const { SessionInputShell, registerComposerKeymap, InputTriggerController } = window.__HARNESS__;
        const root = document.getElementById('composer');
        root.innerHTML = '';
        const sources = [
          { trigger: '/', name: 'commands', async candidates(_s, req) { return [{ name: 'goal', value: 'goal' }, { name: 'grill-me', value: 'grill-me' }].filter(r => r.name.includes(req.query)); }, onPick(p) { return { claim: { name: p.candidate.name, token: '/' + p.candidate.name + ' ', async submit() { return { kind: 'success' }; } } }; } },
          { trigger: '@', name: 'kode-mentions', async candidates() { return [{ name: 'composer.js', value: 'src/composer.js', icon: 'file' }]; }, onPick(p) { return { insert: { source: 'kode-mentions', ref: p.candidate.value, label: p.candidate.name, appearance: 'file', clipboardText: '@' + p.candidate.value } }; }, codec: { async serialize(r) { return '@' + r; } } },
          { trigger: '$', name: 'kode-codex-skills', showGroupTitle: false, async candidates(_s, req) { return [{ name: 'documents:documents', value: '/s/d', section: '技能' }].filter(r => r.name.includes(req.query)); }, onPick({ candidate }) { return { text: '$' + candidate.name + ' ' }; } },
        ];
        let shell = null;
        const actx = { effect() {}, bail(_sub, ev, pl) {
          if (ev === 'slash/input-begin-command') return shell.beginCommand(pl.claim, pl.span) ? true : undefined;
          if (ev === 'slash/input-insert-reference') return shell.insertReference(pl.reference, pl.span) ? true : undefined;
          if (ev === 'slash/input-insert-text') return shell.insertText(pl.text, pl.span, pl.continue) ? true : undefined;
        } };
        const controller = new InputTriggerController({ actx, sessionId: 's1', roster: { sources: t => sources.filter(s => s.trigger === t), all: () => sources } });
        const origTrack = controller.track.bind(controller);
        let prev = null, dollar = false, lastContent = null, lastCaret = null;
        controller.track = function(draft, caret, g, rev) {
          const content = rev + ':' + draft;
          if (content === lastContent && caret === lastCaret) return;
          const caretOnly = content === lastContent;
          lastContent = content; lastCaret = caret;
          if (caretOnly) return origTrack(draft, caret, g, rev);
          const m = g.tier === 'plain' && /(?:^|\\s)\\$([a-zA-Z0-9_:-]*)$/.exec(draft.slice(0, caret));
          if (!m) { if (dollar) controller.dismiss(); dollar = false; prev = null; return origTrack(draft, caret, g, rev); }
          const start = caret - m[1].length - 1, stamp = start + ':' + caret + ':' + m[1] + ':' + rev;
          if (stamp === prev) return;
          prev = stamp; dollar = true;
          origTrack(draft, caret, g, rev);
          controller.toggleSource('kode-codex-skills', { trigger: '$', query: m[1], quoted: false, position: 'leading', span: { start, end: caret, draftRev: rev } });
        };
        shell = new SessionInputShell({ actx, inputTriggers: () => controller, defaultSink: async () => ({ kind: 'success' }), commandAttachments: { serialize: async () => [], release() {}, unsupportedNotice: t => t } });
        const editor = shell.editor;
        editor.setRootElement(root);
        editor.setEditable(true);
        const setDraftCalls = [];
        const rawKb = { get snapshot() { return shell.snapshot; }, editor, submit: (m, s) => shell.submit(m, s), steerQueue: () => {}, paste: t => shell.paste(t), caretSpan: () => shell.caretSpan(), arbitrate: (k, c) => shell.arbitrate(k, c), space: () => shell.space(), dismissPopup: () => shell.dismissPopup(), recallHistory: d => shell.recallHistory(d), bindFilePicker: p => shell.bindFilePicker(p) };
        const disposers = [];
        let syntheticSc = 0;
        const origDispatch = document.dispatchEvent.bind(document);
        document.dispatchEvent = ev => { if (ev?.type === 'selectionchange' && !ev.isTrusted) syntheticSc++; return origDispatch(ev); };
        disposers.push(() => { document.dispatchEvent = origDispatch; });
        let kb = rawKb;
        if (withKode) {
          composerArrowGuard.install({ effect: fn => disposers.push(fn()) });
          kb = ComposerRecall({ native: 'bar', keyboard: rawKb, sessionId: 's1', inputActions: { ...shell.actions, setDraft: t => { setDraftCalls.push(t); shell.actions.setDraft(t); } }, useChat: () => undefined }).props.keyboard;
        }
        const offKey = registerComposerKeymap(editor, { arbitrate: (k, c) => kb.arbitrate(k, c), space: () => kb.space(), dismissPopup: () => kb.dismissPopup(), recallHistory: d => kb.recallHistory(d), canSubmit: () => true, submit: a => kb.submit(a ? 'steer' : 'queue', 'enter'), intakeFiles() {}, pasteText: t => kb.paste(t) });
        window.__T__ = {
          root, editor, shell,
          state: () => ({ draft: shell.snapshot.draft, phase: shell.snapshot.phase, occurrences: shell.snapshot.occurrences.length, caret: shell.caretSpan(), menuOpen: controller.menu.getSnapshot().open, query: controller.menu.getSnapshot().hit?.query ?? null, syntheticSc, setDraftCalls: [...setDraftCalls] }),
          triggerM1(text, off) { shell.setDraft(text); const t = document.createTreeWalker(root, NodeFilter.SHOW_TEXT).nextNode(); window.getSelection().setBaseAndExtent(t, off, t, off); },
          charCoords(idx) { const t = document.createTreeWalker(root, NodeFilter.SHOW_TEXT).nextNode(), r = document.createRange(), i = Math.min(idx, t.nodeValue.length - 1); r.setStart(t, i); r.setEnd(t, i + 1); const b = r.getBoundingClientRect(); return { x: idx <= i ? b.left + 1 : b.right - 1, y: (b.top + b.bottom) / 2 }; },
        };
        window.__teardown = () => { for (const c of __cleanups) c?.(); offKey(); shell.dispose(); for (const d of disposers) d?.(); };
        root.focus();
      };
    </script></body></html>`, 'utf8')

    chrome = spawn(CHROME_PATH, [
      ...headlessArgs, '--no-sandbox', '--disable-gpu', '--remote-debugging-port=0',
      `--user-data-dir=${join(dir, 'profile')}`, 'about:blank',
    ], { stdio: ['ignore', 'pipe', 'pipe'] })
    const wsUrl = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Chrome startup timeout')), 15000)
      let stderr = ''
      chrome.stderr.on('data', chunk => {
        stderr += chunk.toString()
        const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/)
        if (m) { clearTimeout(timeout); resolve(m[1]) }
      })
      chrome.on('exit', code => { clearTimeout(timeout); reject(new Error(`Chrome exited (${code}): ${stderr}`)) })
    })
    const port = new URL(wsUrl).port
    const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then(r => r.json())
    ws = new WebSocket((targets.find(row => row.type === 'page') ?? targets[0]).webSocketDebuggerUrl)
    await new Promise((res, rej) => { ws.addEventListener('open', res, { once: true }); ws.addEventListener('error', rej, { once: true }) })
    let nextId = 1
    const pending = new Map()
    ws.addEventListener('message', ev => {
      const msg = JSON.parse(String(ev.data))
      if (!msg.id || !pending.has(msg.id)) return
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result)
    })
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params }))
    })
    const evalJs = async expr => {
      const r = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })
      if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails))
      return r.result.value
    }
    const sleep = ms => new Promise(r => setTimeout(r, ms))
    const KEYS = {
      Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
      Delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
      ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
      ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
      Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 },
      '$': { key: '$', code: 'Digit4', windowsVirtualKeyCode: 52 },
      '@': { key: '@', code: 'Digit2', windowsVirtualKeyCode: 50 },
      '/': { key: '/', code: 'Slash', windowsVirtualKeyCode: 191 },
    }
    const press = async (key, modifiers = 0) => {
      const def = KEYS[key] ?? { key, code: /[a-zA-Z]/.test(key) ? 'Key' + key.toUpperCase() : '', windowsVirtualKeyCode: /[a-zA-Z]/.test(key) ? key.toUpperCase().charCodeAt(0) : 0 }
      const printable = key.length === 1 && (modifiers & 7) === 0
      await cdp('Input.dispatchKeyEvent', { type: printable ? 'keyDown' : 'rawKeyDown', ...def, modifiers, ...(printable ? { text: key, unmodifiedText: key } : {}) })
      await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...def, modifiers })
    }
    const type = async str => { for (const ch of str) { await press(ch); await sleep(6) } await sleep(20) }
    // Lexical binds undo to Cmd+Z on Apple platforms and Ctrl+Z everywhere else (it tests
    // navigator.platform); CDP key modifiers are Ctrl = 2 and Meta = 4. Ask the page which
    // platform it reports instead of assuming the host's: ubuntu CI runs these steps too.
    const undoModifiers = async () => (await evalJs("/Mac|iPod|iPhone|iPad/.test(navigator.platform)")) ? 4 : 2

    await cdp('Page.enable'); await cdp('Runtime.enable')
    await cdp('Page.navigate', { url: pathToFileURL(htmlPath).href })
    for (let i = 0; i < 60; i++) { if (await evalJs('typeof window.boot === "function"')) break; await sleep(25) }

    // 1. Upstream baseline reproduces M1 even after >1000ms wait.
    await evalJs('window.boot(false); window.__T__.triggerM1("abcdef", 3)')
    await sleep(1020)
    await press('Backspace')
    assert.equal((await evalJs('window.__T__.state()')).draft, 'abcde')

    // 2. Kode ComposerRecall fixes M1 (after >1000ms AND 0ms combined M1+M7) and M8 click+Backspace.
    await evalJs('window.boot(true); window.__T__.triggerM1("abcdef", 3)')
    await sleep(1020)
    await press('Backspace')
    assert.deepEqual(await evalJs('({ draft: window.__T__.state().draft, caret: window.__T__.state().caret })'), { draft: 'abdef', caret: { start: 2, end: 2 } })

    await evalJs('window.boot(true)')
    await type('abcdef')
    const pt = await evalJs('window.__T__.charCoords(2)')
    await Promise.all([
      cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 }),
      cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 }),
      cdp('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...KEYS.Backspace }),
      cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...KEYS.Backspace }),
    ])
    await sleep(25)
    assert.equal((await evalJs('window.__T__.state()')).draft, 'acdef')

    // 3. Normal synced typing, IME composition, multi-select, Undo/Redo, '/', '$' and occurrences guard.
    await evalJs('window.boot(true)')
    await type('hi')
    await cdp('Input.imeSetComposition', { text: 'ni', selectionStart: 2, selectionEnd: 2 })
    await cdp('Input.insertText', { text: '你好' })
    await sleep(25)
    await press('Backspace')
    await sleep(20)
    assert.deepEqual(await evalJs('({ draft: window.__T__.state().draft, sc: window.__T__.state().syntheticSc })'), { draft: 'hi你', sc: 0 })

    // Undo/Redo merges consecutive Backspaces after M1 and restores pre-delete caret.
    const assertUndoRestoresMergedBackspaces = async label => {
      await evalJs('window.boot(true)')
      await type('abcdef')
      await sleep(1020)
      await evalJs('(() => { window.__T__.editor._inputState.isSelectionChangeFromDOMUpdate = true; const t = document.createTreeWalker(window.__T__.root, NodeFilter.SHOW_TEXT).nextNode(); window.getSelection().setBaseAndExtent(t, 4, t, 4); })()')
      await sleep(50)
      await press('Backspace'); await sleep(10); await press('Backspace'); await sleep(20)
      await press('z', await undoModifiers()); await sleep(20)
      assert.deepEqual(await evalJs('({ draft: window.__T__.state().draft, caret: window.__T__.state().caret })'), { draft: 'abcdef', caret: { start: 4, end: 4 } }, label)
    }
    await assertUndoRestoresMergedBackspaces()

    // '/' and '$' candidate menus stay live and pick accurately after M1 Backspace.
    await evalJs('window.boot(true)'); await type('/goal')
    await evalJs('(() => { window.__T__.editor._inputState.isSelectionChangeFromDOMUpdate = true; const t = document.createTreeWalker(window.__T__.root, NodeFilter.SHOW_TEXT).nextNode(); window.getSelection().setBaseAndExtent(t, 3, t, 3); })()')
    await sleep(40); await press('Backspace'); await sleep(25)
    assert.deepEqual(await evalJs('({ draft: window.__T__.state().draft, open: window.__T__.state().menuOpen, q: window.__T__.state().query })'), { draft: '/gal', open: true, q: 'g' })

    await evalJs('window.boot(true)'); await type('$doc')
    await evalJs('(() => { window.__T__.editor._inputState.isSelectionChangeFromDOMUpdate = true; const t = document.createTreeWalker(window.__T__.root, NodeFilter.SHOW_TEXT).nextNode(); window.getSelection().setBaseAndExtent(t, 3, t, 3); })()')
    await sleep(40); await press('Backspace'); await sleep(25); await press('Enter'); await sleep(25)
    assert.equal((await evalJs('window.__T__.state()')).draft, '$documents:documents c')

    // ReferenceChip occurrences prevent setDraft rewrites.
    await evalJs('window.boot(true)'); await type('@comp'); await sleep(25); await press('Enter'); await sleep(25); await press('ArrowRight')
    await evalJs('window.__T__.editor.update(() => { window.__HARNESS__.Lexical.$getRoot().getFirstChild().getLastChild().setTextContent(" \\u001d"); }, { discrete: true })')
    await sleep(25)
    assert.deepEqual(await evalJs('({ occ: window.__T__.state().occurrences, calls: window.__T__.state().setDraftCalls })'), { occ: 1, calls: [] })

    // P2-1 + P3-2 in real Lexical 0.49.0: writable _pendingEditorState (_readOnly === false) + M1 Backspace, pending node edit + Undo preservation, and paste at stale range [1, 4].
    await evalJs('(() => { window.boot(true); window.__T__.triggerM1("abcdef", 3); })()')
    await sleep(40)
    const writablePrepared = await evalJs(`(() => {
      window.__deferNextQM = 1;
      window.__T__.editor.update(() => {
        window.__HARNESS__.Lexical.$getRoot().getFirstChild().getFirstChild().select(5, 5);
      });
      window.__T__.editor._inputState.isSelectionChangeFromDOMUpdate = true;
      return Boolean(window.__T__.editor._pendingEditorState && window.__T__.editor._pendingEditorState._readOnly === false);
    })()`)
    assert.equal(writablePrepared, true)
    await press('Backspace')
    await sleep(25)
    assert.deepEqual(await evalJs('({ draft: window.__T__.state().draft, caret: window.__T__.state().caret, sc: window.__T__.state().syntheticSc })'), {
      draft: 'abdef',
      caret: { start: 2, end: 2 },
      sc: 2,
    })

    // Writable _pendingEditorState (_readOnly === false) carrying a real pending node edit ("xy" -> "xyz") + stale selection (5, 5) + M1 Backspace + Cmd+Z Undo.
    await evalJs(`(() => {
      window.boot(true);
      window.__T__.shell.setDraft("abcdef\\nxy");
      const t = document.createTreeWalker(window.__T__.root, NodeFilter.SHOW_TEXT).nextNode();
      window.getSelection().setBaseAndExtent(t, 3, t, 3);
    })()`)
    await sleep(40)
    const writableNodeEditPrepared = await evalJs(`(() => {
      window.__deferNextQM = 1;
      window.__T__.editor.update(() => {
        const root = window.__HARNESS__.Lexical.$getRoot();
        root.getLastChild().getFirstChild().setTextContent('xyz');
        root.getFirstChild().getFirstChild().select(5, 5);
      });
      window.__T__.editor._inputState.isSelectionChangeFromDOMUpdate = true;
      return Boolean(window.__T__.editor._pendingEditorState && window.__T__.editor._pendingEditorState._readOnly === false);
    })()`)
    assert.equal(writableNodeEditPrepared, true)
    await press('Backspace')
    await sleep(25)
    assert.deepEqual(await evalJs('({ draft: window.__T__.state().draft, caret: window.__T__.state().caret })'), {
      draft: 'abdef\nxyz',
      caret: { start: 2, end: 2 },
    })
    await press('z', await undoModifiers())
    await sleep(25)
    assert.deepEqual(await evalJs('({ draft: window.__T__.state().draft, caret: window.__T__.state().caret })'), {
      draft: 'abcdef\nxyz',
      caret: { start: 3, end: 3 },
    })

    // Same-node pending text mutation ("abcdef" -> "abcdefg") where DOM CharacterData replacement resets browser selection unless restored.
    await evalJs(`(() => {
      window.boot(true);
      window.__T__.shell.setDraft("abcdef");
      const t = document.createTreeWalker(window.__T__.root, NodeFilter.SHOW_TEXT).nextNode();
      window.getSelection().setBaseAndExtent(t, 3, t, 3);
    })()`)
    await sleep(40)
    const sameNodeWritable = await evalJs(`(() => {
      window.__deferNextQM = 1;
      window.__T__.editor.update(() => {
        const text = window.__HARNESS__.Lexical.$getRoot().getFirstChild().getFirstChild();
        text.setTextContent('abcdefg');
        text.select(6, 6);
      });
      window.__T__.editor._inputState.isSelectionChangeFromDOMUpdate = true;
      return Boolean(window.__T__.editor._pendingEditorState && window.__T__.editor._pendingEditorState._readOnly === false);
    })()`)
    assert.equal(sameNodeWritable, true)
    await press('Backspace')
    await sleep(25)
    assert.deepEqual(await evalJs('({ draft: window.__T__.state().draft, caret: window.__T__.state().caret })'), {
      draft: 'abdefg',
      caret: { start: 2, end: 2 },
    })

    // Writable _pendingEditorState (_readOnly === false) + M1 synchronous ClipboardEvent('paste') at stale range [1, 4], then 0 extra synthetic events when synced.
    await evalJs('window.boot(true); window.__T__.shell.setDraft("abcdef")')
    const pasteWritable = await evalJs(`(() => {
      window.__T__.editor.update(() => {
        window.__HARNESS__.Lexical.$getRoot().getFirstChild().getFirstChild().select(5, 5);
      });
      const wasWritable = Boolean(window.__T__.editor._pendingEditorState && window.__T__.editor._pendingEditorState._readOnly === false);
      window.__T__.editor._inputState.isSelectionChangeFromDOMUpdate = true;
      const t = document.createTreeWalker(window.__T__.root, NodeFilter.SHOW_TEXT).nextNode();
      window.getSelection().setBaseAndExtent(t, 1, t, 4);
      const dt = new DataTransfer();
      dt.setData("text/plain", "XYZ");
      t.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }));
      return wasWritable;
    })()`)
    await sleep(20)
    assert.equal(pasteWritable, true)
    assert.deepEqual(await evalJs('({ draft: window.__T__.state().draft, sc: window.__T__.state().syntheticSc })'), { draft: 'aXYZef', sc: 2 })
    await evalJs('(() => { const t = document.createTreeWalker(window.__T__.root, NodeFilter.SHOW_TEXT).nextNode(); const dt = new DataTransfer(); dt.setData("text/plain", "!"); t.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt })); })()')
    await sleep(20)
    assert.deepEqual(await evalJs('({ draft: window.__T__.state().draft, sc: window.__T__.state().syntheticSc })'), { draft: 'aXYZ!ef', sc: 2 })

    // Cross-platform guard: replay the merged-Backspace undo under the other platform family so
    // both accelerators run wherever the suite does (macOS locally, ubuntu in PR checks). Lexical
    // reads navigator.platform when it loads, so the page is reloaded with the override in place.
    const emulatedPlatform = await evalJs("/Mac|iPod|iPhone|iPad/.test(navigator.platform)") ? 'Linux x86_64' : 'MacIntel'
    const hostUndoModifiers = await undoModifiers()
    await cdp('Emulation.setUserAgentOverride', { userAgent: await evalJs('navigator.userAgent'), platform: emulatedPlatform })
    await cdp('Page.navigate', { url: pathToFileURL(htmlPath).href })
    for (let i = 0; i < 160; i++) { if (await evalJs(`typeof window.boot === "function" && navigator.platform === ${JSON.stringify(emulatedPlatform)}`)) break; await sleep(25) }
    assert.notEqual(await undoModifiers(), hostUndoModifiers, `undo accelerator follows the emulated ${emulatedPlatform} page`)
    await assertUndoRestoresMergedBackspaces('undo restores the merged Backspaces under the emulated platform')
  } finally {
    ws?.close()
    if (chrome) {
      const exited = new Promise(resolve => chrome.once('exit', resolve))
      chrome.kill('SIGTERM')
      await exited
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})
