import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
const helpers = source.slice(source.indexOf('// Composer recall:'), source.indexOf('var directoryBindingCache'))
const guard = readFileSync(new URL('../src/agent-client/composer-arrow-guard.js', import.meta.url), 'utf8')

/** Document-level capture listeners plus enough DOM to emulate a queue-dock textarea. */
function surface() {
  const listeners = new Map(), disposers = []
  class InputEvent {
    constructor(type, options) { this.type = type; Object.assign(this, options) }
  }
  const scope = {
    queueMicrotask: fn => fn(), setTimeout: () => 0, clearTimeout() {},
    InputEvent,
    document: {
      addEventListener(type, fn) { listeners.set(type, [...(listeners.get(type) ?? []), fn]) },
      removeEventListener(type, fn) { listeners.set(type, (listeners.get(type) ?? []).filter(row => row !== fn)) },
      execCommand: (...args) => scope.commands.push(args),
    },
    commands: [],
  }
  vm.runInNewContext(helpers + guard, scope)
  const fire = (type, event = {}) => {
    const row = { preventDefault() { this.prevented = true }, stopImmediatePropagation() { this.stopped = true }, ...event }
    for (const fn of listeners.get(type) ?? []) fn(row)
    return row
  }
  const textarea = (value = '排队', caret = value.length) => {
    const node = {
      tagName: 'TEXTAREA', type: 'textarea', value, selectionStart: caret, selectionEnd: caret,
      isContentEditable: false, hasAttribute: () => false, getAttribute: () => null,
      closest: () => node, events: [],
      ownerDocument: { defaultView: { getSelection: () => null, InputEvent } },
      setRangeText(text, start, end) {
        this.value = this.value.slice(0, start) + text + this.value.slice(end)
        this.selectionStart = this.selectionEnd = start + text.length
      },
      setSelectionRange(start, end, direction) { this.selectionStart = start; this.selectionEnd = end; this.direction = direction },
      dispatchEvent(event) { this.events.push(event); return true },
    }
    return node
  }
  return { scope, listeners, disposers, fire, textarea, commands: scope.commands,
    install: () => scope.composerArrowGuard.install({ effect: fn => { disposers.push(fn()) } }) }
}

test('one document-level guard is installed for every DSH text entry and cleaned up on unload', () => {
  const s = surface()
  assert.deepEqual([...s.listeners.keys()], [])
  s.install()
  assert.deepEqual([...s.listeners.keys()], ['keydown', 'beforeinput', 'input', 'compositionstart', 'paste', 'drop'])
  assert.equal(s.listeners.get('keydown').length, 1, 'no duplicate listeners for a second composer seat')
  s.scope.composerArrowGuard.install({ effect: fn => { s.disposers.push(fn()) } })
  assert.equal(s.listeners.get('keydown').length, 1, 'install is idempotent')
  s.disposers[0]()
  assert.deepEqual(s.listeners.get('keydown'), [])
})

test('a right arrow in the queue dock textarea never inserts extra content or a tofu box', () => {
  const s = surface()
  s.install()
  const field = s.textarea('排队中', 1)
  // An ordinary arrow is a caret-only gesture: no interception, no text write.
  assert.equal(s.fire('keydown', { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39, target: field }).prevented, undefined)
  assert.equal(field.value, '排队中')
  assert.equal(field.selectionStart, 1)

  // macOS/remote keyboards can deliver → as a legacy control or Apple PUA char.
  for (const key of ['\u001d', '']) {
    const event = s.fire('keydown', { key, code: 'ArrowRight', keyCode: 39, target: field,
      preventDefault() { this.prevented = true }, stopImmediatePropagation() { this.stopped = true } })
    assert.equal(event.prevented, true, `${key.codePointAt(0).toString(16)} keydown prevented`)
    assert.equal(event.stopped, true)
    assert.equal(field.value, '排队中', 'no glyph inserted')
    assert.equal(field.selectionStart, 2, 'the caret still moves right')
    field.setSelectionRange(1, 1)
  }

  // The `char` path has no keydown at all: WebKit only fires beforeinput + input.
  // The keydown just canceled must not move the caret a second time.
  for (const data of ['\u001d', '']) {
    const event = s.fire('beforeinput', { inputType: 'insertText', data, target: field })
    assert.equal(event.prevented, true)
    assert.equal(event.stopped, true)
    assert.deepEqual(field.events, [], 'nothing is dispatched to React')
    assert.equal(field.value, '排队中')
    assert.equal(field.selectionStart, 1)
  }
  assert.equal(s.fire('beforeinput', { inputType: 'insertText', data: '来\n\t', target: field }).prevented, undefined)

  // A late input (paste, IME or a browser path without beforeinput) is sanitized
  // in place with the caret kept on the same character.
  field.value = '排队中'
  field.selectionStart = field.selectionEnd = 3
  s.fire('input', { inputType: 'insertText', data: '', target: field })
  assert.equal(field.value, '排队中')
  assert.equal(field.selectionStart, 2)
  assert.deepEqual(field.events, [], 'no synthetic input event for a pure removal')

  // Mixed payloads keep the typed text and drop only the glyph.
  const mixed = s.fire('beforeinput', { inputType: 'insertText', data: '好\u001d', target: field })
  assert.equal(mixed.prevented, true)
  assert.equal(field.value, '排队好中')
  assert.equal(field.selectionStart, 3)
  assert.deepEqual(field.events.map(row => [row.type, row.data]), [['input', '好']], 'React sees the clean insertion')
})

test('IME, modifiers, ↑/↓ and paste keep their native behavior while pasted glyphs are filtered', () => {
  const s = surface()
  s.install()
  const field = s.textarea('第一行\n第二行', 3)
  // Composing and Cmd/Ctrl/Alt arrows belong to the browser / editor keymap.
  for (const extra of [{ isComposing: true }, { keyCode: 229 }, { metaKey: true }, { ctrlKey: true }, { altKey: true }]) {
    assert.equal(s.fire('keydown', { key: '', code: 'ArrowRight', keyCode: 39, target: field, ...extra }).prevented, undefined)
  }
  assert.equal(field.value, '第一行\n第二行')
  // Shift+→ extends the selection instead of writing text.
  s.fire('keydown', { key: '', code: 'ArrowRight', keyCode: 39, shiftKey: true, target: field })
  assert.deepEqual([field.selectionStart, field.selectionEnd, field.direction], [3, 4, 'forward'])
  // ↑/↓ from a PUA char move by line in a textarea (selection.modify cannot).
  field.setSelectionRange(3, 3)
  s.fire('keydown', { key: '', code: 'ArrowDown', keyCode: 40, target: field })
  assert.equal(field.selectionStart, 7)
  field.setSelectionRange(7, 7)
  s.fire('keydown', { key: '', code: 'ArrowUp', keyCode: 38, target: field })
  assert.equal(field.selectionStart, 3)
  // A plain text insertion and a clean paste are untouched.
  assert.equal(s.fire('input', { inputType: 'insertText', data: '好', target: field }).prevented, undefined)
  assert.equal(s.fire('paste', { target: field, clipboardData: { getData: () => 'ordinary text' } }).prevented, undefined)
  // A paste carrying glyphs inserts only the clean text.
  const paste = s.fire('paste', { target: field, clipboardData: { getData: () => '好\u001d' } })
  assert.equal(paste.prevented, true)
  assert.equal(field.value, '第一行好\n第二行')
})

test('the registered Lexical composer keeps recall, caret-only guards and draft-safe insertion', () => {
  const s = surface()
  s.install()
  const calls = [], moves = []
  const root = {
    isContentEditable: true, hasAttribute: () => false, getAttribute: () => null,
    closest: () => root, contains: node => node === root || node === child,
    ownerDocument: { defaultView: { getSelection: () => ({ modify: (...args) => moves.push(args) }) } },
  }
  const child = { parentElement: root, closest: () => root, isContentEditable: true }
  const nextRoot = { ...root, contains: node => node === nextRoot, closest: () => nextRoot }
  let currentRoot = root
  const unregister = s.scope.composerArrowGuard.register(() => currentRoot, {
    isComposing: () => false,
    keydown: (arrow, event) => calls.push(['keydown', arrow, event.key]),
    insertText: (clean, event) => calls.push(['insertText', clean, event.inputType]),
    disarm: () => calls.push(['disarm']),
  })
  // ↑/↓ reach recall; other keys clear its stale state, including keys outside the editor.
  s.fire('keydown', { key: 'ArrowUp', target: child })
  s.fire('keydown', { key: 'ArrowRight', target: root })
  s.fire('keydown', { key: 'a', target: root })
  s.fire('keydown', { key: 'ArrowDown', target: s.textarea() })
  assert.deepEqual(calls, [
    ['keydown', 'ArrowUp', 'ArrowUp'], ['keydown', 'ArrowRight', 'ArrowRight'],
    ['keydown', null, 'a'], ['keydown', null, 'ArrowDown'],
  ], 'recall arbitration keeps its own keydown and clears on everything else')
  calls.length = 0
  // A control/PUA arrow in the Lexical root uses DOM selection.modify, never setRangeText.
  const event = s.fire('keydown', { key: '', code: 'ArrowRight', keyCode: 39, target: child })
  assert.equal(event.prevented, true)
  assert.deepEqual(moves, [['move', 'forward', 'character']])
  assert.deepEqual(calls, [['keydown', 'ArrowRight', '']], 'the right guard still arms on the PUA alias')
  calls.length = 0
  s.fire('beforeinput', { inputType: 'insertText', data: '好\u001d', target: child })
  s.fire('beforeinput', { inputType: 'insertText', data: '\u001d', target: root })
  s.fire('input', { inputType: 'insertText', data: '', target: root })
  assert.deepEqual(calls, [['insertText', '好', 'insertText'], ['insertText', '', 'insertText']],
    'Lexical insertion goes through inputActions, and its DOM is never rewritten here')
  s.fire('compositionstart', { target: root })
  s.fire('paste', { target: root, clipboardData: { getData: () => '' } })
  s.fire('drop', { target: root })
  assert.deepEqual(calls.slice(2), [['disarm'], ['disarm'], ['disarm']])
  calls.length = 0
  // A Lexical root swap keeps the same registration alive.
  currentRoot = nextRoot
  s.fire('keydown', { key: 'ArrowUp', target: nextRoot })
  assert.equal(s.fire('beforeinput', { inputType: 'insertText', data: '好\u001d', target: nextRoot }).prevented, true)
  assert.deepEqual(calls, [['keydown', 'ArrowUp', 'ArrowUp'], ['insertText', '好', 'insertText']])
  unregister()
  assert.equal(s.fire('beforeinput', { inputType: 'insertText', data: '\u001d', target: nextRoot }).prevented, true)
  assert.equal(s.scope.composerArrowGuard.register(null, {})(), undefined, 'an inert composer has no registration')
  assert.deepEqual(calls.at(-1), ['insertText', '好', 'insertText'], 'an unregistered root no longer notifies the composer')
})

test('a keydown-less char arrow still moves the caret without writing a glyph', () => {
  const s = surface()
  s.install()
  const field = s.textarea('排队中', 1)
  // No keydown: only the text insertion path announces the PUA right arrow.
  assert.equal(s.fire('beforeinput', { inputType: 'insertText', data: '', target: field }).prevented, true)
  assert.equal(field.value, '排队中')
  assert.equal(field.selectionStart, 2)
  assert.equal(field.selectionEnd, 2)
  assert.deepEqual(field.events, [])
  // A mixed payload inserts the text but does not additionally move the caret.
  s.fire('beforeinput', { inputType: 'insertText', data: '好\u001d', target: field })
  assert.equal(field.value, '排队好中')
  assert.equal(field.selectionStart, 3)
})

test('an unregistered Lexical editor keeps its native insertion path and drops glyphs', () => {
  const s = surface()
  s.install()
  const moves = []
  const root = {
    isContentEditable: true, hasAttribute: () => false, getAttribute: () => null,
    closest: () => root, contains: node => node === root,
    ownerDocument: { defaultView: { getSelection: () => ({ modify: (...args) => moves.push(args) }) } },
  }
  assert.equal(s.fire('beforeinput', { inputType: 'insertText', data: '', target: root }).prevented, true)
  assert.equal(root.value, undefined, 'no DOM rewrite on a contenteditable')
  assert.deepEqual(moves, [['move', 'forward', 'character']])
  s.fire('beforeinput', { inputType: 'insertText', data: '好\u001d', target: root })
  assert.deepEqual(s.commands, [['insertText', false, '好']])
  assert.equal(s.fire('paste', { target: root, clipboardData: { getData: () => '好\u001d' } }).prevented, true)
  assert.deepEqual(s.commands, [['insertText', false, '好'], ['insertText', false, '好']])
})
