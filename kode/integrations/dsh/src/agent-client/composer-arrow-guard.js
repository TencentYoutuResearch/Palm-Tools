  /**
   * One document-level guard shared by every DSH text entry. Some macOS/remote
   * keyboard paths deliver arrow keys as legacy control characters or Apple
   * function-key PUA glyphs (\u001C-\u001F / -), sometimes as a bare
   * `char` event with no keydown at all. WebKit then runs an ordinary text
   * insertion (beforeinput + input), so a composer-local keymap cannot stop the
   * tofu glyph from landing in a queue-dock editor, a settings field or the
   * workspace picker. The Lexical composer registers its root for draft-safe
   * insertion and recall/right-guard notifications; every other entry is
   * sanitized in place before React observes the change.
   */
  var composerArrowGuard = (() => {
    const editors = new Map()
    const TEXT_INPUT_TYPES = new Set(['text', 'search', 'url', 'tel', 'email', 'password', 'number'])
    let detach = null, lastArrowKeydown = 0
    /** The editable host of an event target: a contenteditable root, textarea or text-like input. */
    const entryOf = target => {
      const node = target?.nodeType === 3 ? target.parentElement : target
      if (!node) return null
      if (typeof node.closest === 'function') {
        const owner = node.closest('textarea, input')
        if (owner?.tagName === 'TEXTAREA') return owner
        if (owner?.tagName === 'INPUT' && TEXT_INPUT_TYPES.has((owner.type || 'text').toLowerCase())) return owner
        const editable = node.closest('[contenteditable]:not([contenteditable="false"])')
        if (editable?.isContentEditable) return editable
      }
      if (node.isContentEditable) return node
      if (node.tagName === 'TEXTAREA') return node
      if (node.tagName === 'INPUT' && TEXT_INPUT_TYPES.has((node.type || 'text').toLowerCase())) return node
      return null
    }
    // A composer's Lexical root can be swapped; registrations resolve it per event.
    const editorRootOf = target => {
      for (const { resolve } of editors.values()) {
        const root = resolve()
        if (root && (root === target || root.contains?.(target))) return root
      }
      return null
    }
    const editorOf = entry => {
      for (const { resolve, handlers } of editors.values()) {
        const root = resolve()
        if (root && (root === entry || root.contains?.(entry))) return handlers
      }
      return null
    }
    const composingOf = (entry, event, editor) => Boolean(event.isComposing || event.keyCode === 229
      || entry?.hasAttribute?.('data-composer-composing') || editor?.isComposing?.())
    /** Line-boundary caret for a textarea; DOM selection.modify cannot move its caret. */
    const lineCaret = (value, focus, backward) => {
      const column = focus - (value.lastIndexOf('\n', focus - 1) + 1)
      if (backward) {
        const lineEnd = value.lastIndexOf('\n', focus - 1)
        if (lineEnd < 0) return 0
        return Math.min(value.lastIndexOf('\n', lineEnd - 1) + 1 + column, lineEnd)
      }
      const lineEnd = value.indexOf('\n', focus)
      if (lineEnd < 0) return value.length
      const nextEnd = value.indexOf('\n', lineEnd + 1)
      return Math.min(lineEnd + 1 + column, nextEnd < 0 ? value.length : nextEnd)
    }
    const moveCaret = (entry, arrow, shiftKey) => {
      const backward = arrow === 'ArrowLeft' || arrow === 'ArrowUp'
      const line = arrow === 'ArrowUp' || arrow === 'ArrowDown'
      if (typeof entry.value !== 'string' || typeof entry.setSelectionRange !== 'function') {
        const selection = entry.ownerDocument?.defaultView?.getSelection?.() ?? globalThis.getSelection?.()
        if (selection?.modify) selection.modify(shiftKey ? 'extend' : 'move', backward ? 'backward' : 'forward', line ? 'line' : 'character')
        return
      }
      const value = entry.value, start = entry.selectionStart ?? 0, end = entry.selectionEnd ?? start
      const focus = backward ? start : end
      const caret = line ? lineCaret(value, focus, backward) : Math.max(0, Math.min(value.length, focus + (backward ? -1 : 1)))
      const anchor = shiftKey ? (backward ? end : start) : caret
      entry.setSelectionRange(Math.min(anchor, caret), Math.max(anchor, caret), backward ? 'backward' : 'forward')
    }
    /** Bypass React's instance value setter so its change tracker still sees the new value. */
    const writeValue = (entry, value) => {
      for (let proto = Object.getPrototypeOf(entry); proto; proto = Object.getPrototypeOf(proto)) {
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
        if (setter) { setter.call(entry, value); return }
      }
      entry.value = value
    }
    const insertPlainText = (entry, text) => {
      if (typeof entry.value !== 'string') {
        // Another Lexical editor (e.g. the workspace picker) has no inputActions:
        // keep its DOM reconciliation on the native insertion path.
        if (typeof document.execCommand === 'function') document.execCommand('insertText', false, text)
        return
      }
      const value = entry.value, start = entry.selectionStart ?? value.length, end = entry.selectionEnd ?? start
      if (typeof entry.setRangeText === 'function') entry.setRangeText(text, start, end, 'end')
      else {
        writeValue(entry, value.slice(0, start) + text + value.slice(end))
        entry.setSelectionRange?.(start + text.length, start + text.length)
      }
      const InputEvent = entry.ownerDocument?.defaultView?.InputEvent ?? globalThis.InputEvent
      if (typeof InputEvent === 'function') entry.dispatchEvent?.(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }))
    }
    const onKeydown = event => {
      const entry = entryOf(event.target) ?? editorRootOf(event.target)
      const arrow = composerArrowName(event)
      const editor = editorOf(entry)
      const composing = composingOf(entry, event, editor)
      // The keymap hands arbitrate the key name only; modifiers come from the keydown itself.
      // Clear on every other key; a stale up/down event could otherwise make a later
      // arbitrate recall history into the draft (e.g. after →).
      for (const { resolve, handlers } of editors.values()) {
        const root = resolve()
        const inside = root && (root === event.target || root === entry || root.contains?.(event.target))
        handlers.keydown?.(inside ? arrow : null, event, composing)
      }
      if (!arrow || !entry || event.key === arrow || composing || event.metaKey || event.ctrlKey || event.altKey) return
      // A control/PUA arrow would be inserted as text; cancel it and move the caret instead.
      event.preventDefault?.()
      event.stopImmediatePropagation?.()
      lastArrowKeydown = Date.now()
      moveCaret(entry, arrow, Boolean(event.shiftKey))
    }
    const onBeforeInput = event => {
      if (typeof event.data !== 'string') return
      const clean = stripComposerControlChars(event.data)
      if (clean === event.data) return
      const entry = entryOf(event.target) ?? editorRootOf(event.target)
      if (!entry) return
      event.preventDefault?.()
      event.stopImmediatePropagation?.()
      const editor = editorOf(entry)
      if (editor) editor.insertText?.(clean, event)
      else if (clean) insertPlainText(entry, clean)
      // A `char`-only arrow has no keydown; it still has to move the caret.
      const glyph = clean ? null : composerArrowOfGlyph(event.data)
      if (glyph && Date.now() - lastArrowKeydown > 50) moveCaret(entry, glyph, false)
    }
    const onInput = event => {
      const entry = entryOf(event.target)
      // Lexical's own update listener rewrites its draft; never touch its DOM here.
      if (!entry || editorOf(entry) || typeof entry.value !== 'string') return
      const value = entry.value, clean = stripComposerControlChars(value)
      if (clean === value) return
      const caret = entry.selectionStart ?? value.length
      const removed = value.slice(0, caret).length - stripComposerControlChars(value.slice(0, caret)).length
      writeValue(entry, clean)
      entry.setSelectionRange?.(caret - removed, caret - removed)
    }
    const disarm = () => { for (const { handlers } of editors.values()) handlers.disarm?.() }
    const onPaste = event => {
      disarm()
      const entry = entryOf(event.target)
      if (!entry || editorOf(entry)) return
      const text = event.clipboardData?.getData?.('text/plain')
      if (typeof text !== 'string') return
      const clean = stripComposerControlChars(text)
      if (clean === text) return
      event.preventDefault?.()
      event.stopImmediatePropagation?.()
      if (clean) insertPlainText(entry, clean)
    }
    const attach = () => {
      if (detach || typeof document?.addEventListener !== 'function') return
      const types = ['keydown', 'beforeinput', 'input', 'compositionstart', 'paste', 'drop']
      const handlers = { keydown: onKeydown, beforeinput: onBeforeInput, input: onInput, compositionstart: disarm, paste: onPaste, drop: disarm }
      for (const type of types) document.addEventListener(type, handlers[type], true)
      detach = () => {
        for (const type of types) document.removeEventListener(type, handlers[type], true)
        detach = null
      }
    }
    return {
      install(ctx) {
        attach()
        ctx?.effect?.(() => () => { detach?.(); editors.clear() }, 'kode.composer-arrow-guard')
      },
      register(root, handlers) {
        attach()
        if (!root) return () => {}
        const token = {}, resolve = typeof root === 'function' ? root : () => root
        editors.set(token, { resolve, handlers })
        return () => { editors.delete(token) }
      },
    }
  })()
