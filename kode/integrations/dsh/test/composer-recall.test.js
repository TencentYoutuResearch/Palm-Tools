import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
const helpers = source.slice(source.indexOf('// Composer recall:'), source.indexOf('var directoryBindingCache'))
const component = source.slice(source.indexOf('  /** A remote @bot mention'), source.indexOf('  function SteeringControls'))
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
  vm.runInNewContext(helpers + component, scope)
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
  const requests = []
  const scope = {
    sessionStorage: memoryStorage(), queueMicrotask: fn => fn(), Proxy, Reflect,
    document: { addEventListener: (type, fn) => { listeners[type] = fn }, removeEventListener() {} },
    React: { Fragment: 'fragment', useLayoutEffect: fn => fn() },
    IconPaperPlaneOutlineRegular: 'plane',
    fetchHost: async (url, options, host) => { dispatches.push({ url, body: JSON.parse(options.body), host }); return { ok: true } },
    parseHostJson: async () => ({ ok: true, target: { name: 'GameMaster', node: 'Mac-Studio' } }),
    h: (type, props, ...children) => ({ type, props, children }),
    useRef: value => ({ current: value }), useMemo: fn => fn(), useEffect: fn => fn(),
    setTimeout: () => 0, clearTimeout() {},
  }
  const slots = []
  scope.useState = value => { const at = slots.length; slots[at] = value; return [slots[at], next => { slots[at] = next; receipts.push(next) }] }
  vm.runInNewContext(source.slice(source.indexOf('  /** A remote @bot mention'), source.indexOf('  function VoiceProviderChoice')), scope)
  const chip = '<kode-ref kind="bot" name="GameMaster" id="bot_1" node="Mac-Studio" node_id="node-1" transport="cloud" session="10" />'
  assert.equal(scope.composerBotDispatch(`${chip} 帮我分析下`).content, '帮我分析下')
  assert.equal(scope.composerBotDispatch('<kode-ref kind="bot" name="柚子PM" node="local" id="bot_2" session="s1" /> 你好'), null)
  const drafts = [], submits = []
  const keyboard = {
    snapshot: { phase: 'plain', draft: `${chip} 帮我分析下` }, caretSpan: () => ({ start: 0, end: 0 }),
    editor: { getRootElement: () => ({ contains: () => true, setAttribute() {}, removeAttribute() {} }) },
    arbitrate: () => 'pass', submit: (...args) => submits.push(args), steerQueue() {},
  }
  const view = scope.ComposerRecall({ native: 'bar', keyboard, sessionId: 's1',
    inputActions: { setDraft: text => drafts.push(text) },
    useChat: select => select({ nodes: { values: () => [] } }) })
  view.props.keyboard.submit('enter')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(dispatches.length, 1)
  assert.equal(dispatches[0].url, '/api/kode/dispatch')
  assert.equal(dispatches[0].host, 'local', 'dispatch always uses the local backend')
  assert.match(dispatches[0].body.text, /帮我分析下/)
  assert.equal(Array.from(submits).length, 0, 'no local answer for a remote bot mention')
  assert.equal(Array.from(drafts).join('|'), '', 'the draft is cleared after the dispatch')
  assert.ok(receipts.some(row => row?.state === 'sending'), 'a sending receipt is shown')
  assert.ok(receipts.some(row => row?.state === 'done' && /GameMaster/.test(row.name ?? '')), 'a done receipt names the bot')
})

function findReceipt(node) {
  if (!node || typeof node !== 'object') return null
  if (node.props?.className === 'kode-dispatch-receipt') return node
  for (const child of node.children ?? []) { const found = findReceipt(child); if (found) return found }
  return null
}
