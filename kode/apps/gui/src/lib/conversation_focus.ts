const CONVERSATION_SURFACE = '.term-wrapper.visible, .device-session'
const INTERACTIVE_TARGET = [
  'button',
  'a',
  'input',
  'textarea',
  'select',
  '[contenteditable="true"]',
  '[role="button"]',
  '[role="menuitem"]',
  '[role="tab"]',
  '.term-search',
].join(', ')
const TEXT_ENTRY_TARGET = 'input, textarea, select, [contenteditable="true"]'
const CONVERSATION_INPUTS = [
  '.main .term-wrapper.visible .xterm-helper-textarea',
  '.main .term-wrapper.visible textarea:not([disabled])',
  '.main .device-session .composer textarea:not([disabled])',
]

function closest(target: EventTarget | null, selector: string): Element | null {
  if (!target || typeof (target as Element).closest !== 'function') return null
  return (target as Element).closest(selector)
}

export function isTextEntryTarget(target: EventTarget | null): boolean {
  return closest(target, TEXT_ENTRY_TARGET) !== null
}

export function isConversationSurfaceTarget(target: EventTarget | null): boolean {
  return closest(target, CONVERSATION_SURFACE) !== null
    && closest(target, INTERACTIVE_TARGET) === null
}

export function shouldRedirectConversationKey(input: {
  windows: boolean
  key: string
  modal: boolean
  editable: boolean
}): boolean {
  return input.windows
    && !input.modal
    && !input.editable
    && (input.key === 'Tab' || input.key === 'CapsLock')
}

export function focusConversationInput(doc: Document = document): boolean {
  for (const selector of CONVERSATION_INPUTS) {
    const input = doc.querySelector<HTMLElement>(selector)
    if (!input) continue
    try {
      input.focus({ preventScroll: true })
    } catch {
      input.focus()
    }
    if (doc.activeElement === input) return true
  }
  return false
}
