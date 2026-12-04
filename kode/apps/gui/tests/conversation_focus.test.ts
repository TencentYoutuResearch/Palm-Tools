import assert from 'node:assert/strict'
import test from 'node:test'
import {
  isConversationSurfaceTarget,
  isTextEntryTarget,
  shouldRedirectConversationKey,
} from '../src/lib/conversation_focus.ts'

class FakeTarget {
  selector: string | null

  constructor(selector: string | null) {
    this.selector = selector
  }

  closest(selector: string) {
    return this.selector && selector.includes(this.selector) ? this : null
  }
}

test('Windows redirects Tab and CapsLock when focus is outside text entry', () => {
  assert.equal(shouldRedirectConversationKey({
    windows: true,
    key: 'Tab',
    modal: false,
    editable: false,
  }), true)
  assert.equal(shouldRedirectConversationKey({
    windows: true,
    key: 'CapsLock',
    modal: false,
    editable: false,
  }), true)
})

test('redirect leaves macOS, editable inputs, and modal layers alone', () => {
  assert.equal(shouldRedirectConversationKey({
    windows: false,
    key: 'Tab',
    modal: false,
    editable: false,
  }), false)
  assert.equal(shouldRedirectConversationKey({
    windows: true,
    key: 'Tab',
    modal: false,
    editable: true,
  }), false)
  assert.equal(shouldRedirectConversationKey({
    windows: true,
    key: 'Tab',
    modal: true,
    editable: false,
  }), false)
})

test('message text is a conversation surface while controls are not', () => {
  assert.equal(isConversationSurfaceTarget(new FakeTarget('.term-wrapper.visible')), true)
  assert.equal(isConversationSurfaceTarget(new FakeTarget('.device-session')), true)
  assert.equal(isConversationSurfaceTarget(new FakeTarget('button')), false)
  assert.equal(isConversationSurfaceTarget(new FakeTarget('.term-search')), false)
  assert.equal(isConversationSurfaceTarget(new FakeTarget('canvas')), false)
})

test('text entry detection covers terminal and chat composers', () => {
  assert.equal(isTextEntryTarget(new FakeTarget('textarea')), true)
  assert.equal(isTextEntryTarget(new FakeTarget('[contenteditable="true"]')), true)
  assert.equal(isTextEntryTarget(new FakeTarget('button')), false)
})
