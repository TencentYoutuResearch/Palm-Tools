  /** A remote @bot mention is a dispatch request, not local model input. */
  const botDispatchRef = /<kode-ref\s+([^>]*?)\/>/
  const botDispatchKeys = ['kind', 'name', 'id', 'node', 'node_id', 'transport', 'session', 'msession', 'backend']
  const remoteBot = payload => payload?.kind === 'bot' && payload.node && payload.node !== 'local' && payload.node_id && payload.session
  function botDispatchTag(payload) {
    const escape = value => String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    const attrs = botDispatchKeys.filter(key => payload[key] != null && payload[key] !== '').map(key => `${key}="${escape(payload[key])}"`)
    return `<kode-ref ${attrs.join(' ')} />`
  }
  /**
   * The editor keeps a chip as a reference span (`snapshot.references`), not as
   * `<kode-ref>` text, so the draft alone never names the bot. A legacy string
   * draft with the markup inline is still recognized.
   */
  function composerBotDispatch(input) {
    const snapshot = typeof input === 'string' ? { draft: input } : (input ?? {})
    const draft = typeof snapshot.draft === 'string' ? snapshot.draft : ''
    for (const reference of Array.isArray(snapshot.references) ? snapshot.references : []) {
      if (reference?.source !== 'kode-mentions') continue
      let payload = null
      try { payload = JSON.parse(reference.ref) } catch {}
      if (!remoteBot(payload)) continue
      const start = Number(reference.offset), end = start + Number(reference.length)
      const rest = Number.isInteger(start) && draft.slice(start, end) === reference.clipboardText
        ? draft.slice(0, start) + draft.slice(end)
        : draft.replace(reference.clipboardText ?? '', '')
      const content = rest.replace(/\uFFFC/g, '').trim()
      if (!content) return null
      return { name: payload.name || '伙伴', node: payload.node, content, text: `${botDispatchTag(payload)} ${content}` }
    }
    if (!draft.includes('<kode-ref')) return null
    const match = botDispatchRef.exec(draft)
    if (!match) return null
    const attr = name => new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(match[1])?.[1] ?? ''
    if (!remoteBot({ kind: attr('kind'), node: attr('node'), node_id: attr('node_id'), session: attr('session') })) return null
    const content = draft.replace(match[0], '').trim()
    if (!content) return null
    return { name: attr('name') || '伙伴', node: attr('node'), content, text: draft }
  }

  /** Receipt ladder of a dispatched session message; `failed` and `degraded` end it. */
  const DISPATCH_STEPS = [['queued', '已排队'], ['delivered', '已送达'], ['working', '对方处理中'], ['replied', '已回复']]
  /** Last line of the remote assistant's text, kept short enough for the receipt bar. */
  function dispatchSnippet(event) {
    const payload = event?.payload
    if (event?.type !== 'message' || payload?.role !== 'assistant' || typeof payload.text !== 'string') return ''
    const line = payload.text.trim().split('\n').filter(Boolean).at(-1) ?? ''
    return line.length > 80 ? `…${line.slice(-80)}` : line
  }
  const dispatchFinal = state => state === 'cancelled' || state === 'replied' || state === 'failed' || state === 'degraded' || state === 'error'

  /**
   * Lexical 0.49.0 runs deletion, Shift+Enter, and clipboard commands
   * synchronously (`preventDefault()` suppresses `beforeinput`), where
   * `$createRangeSelectionFromDom` clones `prevSelection` instead of reading
   * the live DOM selection (`window.event.type === "keydown"`). That acts at
   * the stale caret/range after fast click/arrow + Backspace/Copy/Cut/Paste
   * (M7/M8) and after Blink coalesces `isSelectionChangeFromDOMUpdate` with an
   * in-node selection move that `Wn`/`Rn` swallows permanently (M1).
   */
  const COMPOSER_CLIPBOARD_EVENTS = new Set(['copy', 'cut', 'paste'])
  function composerNeedsLiveSelection(event) {
    if (!event) return false
    if (COMPOSER_CLIPBOARD_EVENTS.has(event.type)) return true
    if (typeof event.key !== 'string') return false
    if (event.key === 'Backspace' || event.key === 'Delete') return true
    if (event.key === 'Enter' && event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) return true
    if (Boolean(event.metaKey) !== Boolean(event.ctrlKey) && !event.altKey) {
      const key = event.key.toLowerCase()
      if (key === 'v' || (!event.shiftKey && (key === 'c' || key === 'x'))) return true
    }
    if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
      const key = event.key.toLowerCase()
      return key === 'h' || key === 'd' || key === 'k' || key === 'o'
    }
    return false
  }
  function composerDomPointMatches(editor, point, domNode, domOffset) {
    if (!point || !domNode) return false
    const element = editor.getElementByKey?.(point.key)
    if (!element) return false
    if (point.type === 'text') {
      const text = element.nodeType === 3 ? element : element.firstChild
      return text
        ? domNode === text && domOffset === point.offset
        : domNode === element && domOffset === 0 && point.offset === 0
    }
    return point.type === 'element' && domNode === element && domOffset === point.offset
  }
  function syncComposerDomSelection(editor, event, composing) {
    if (composing || !editor || editor._updating || !composerNeedsLiveSelection(event)) return false
    const phase = editor._inputState?.compositionPhase
    if (phase && phase !== 'idle') return false
    const root = editor.getRootElement?.()
    if (!root || !root.isContentEditable || editor.isEditable?.() === false) return false
    const target = event.target
    if (target !== root && !root.contains?.(target)) return false
    const targetElement = target?.nodeType === 3 ? target.parentElement : target
    if (targetElement && targetElement !== root && targetElement.closest?.('[contenteditable="false"]')) return false
    const doc = root.ownerDocument
    if (!doc || doc.activeElement !== root || typeof doc.dispatchEvent !== 'function') return false
    const EventCtor = doc.defaultView?.Event ?? globalThis.Event
    if (typeof EventCtor !== 'function') return false
    const domSelection = doc.defaultView?.getSelection?.() ?? doc.getSelection?.()
    if (!domSelection || !(domSelection.rangeCount > 0)) return false
    const { anchorNode, anchorOffset, focusNode, focusOffset } = domSelection
    if (!anchorNode || !focusNode || !root.contains(anchorNode) || !root.contains(focusNode)) return false
    const synced = () => {
      const selection = (editor._pendingEditorState ?? editor.getEditorState?.())?._selection
      return Boolean(selection?.anchor && selection?.focus
        && composerDomPointMatches(editor, selection.anchor, domSelection.anchorNode, domSelection.anchorOffset)
        && composerDomPointMatches(editor, selection.focus, domSelection.focusNode, domSelection.focusOffset))
    }
    if (synced()) return false
    // Lexical 0.49.0 `Mi()` only rebuilds `_selection` from the live DOM when
    // `_pendingEditorState` is null or `_readOnly === true`. Commit any queued
    // writable pending state first with `skip-dom-selection` so pending edits
    // and undo history stay intact without overwriting the browser's live DOM
    // selection; then let `selectionchange` rebuild `_selection` cleanly.
    if (editor._pendingEditorState && editor._pendingEditorState._readOnly === false) {
      editor.update?.(() => {}, { discrete: true, tag: 'skip-dom-selection' })
      if (anchorNode.isConnected !== false && focusNode.isConnected !== false
        && root.contains(anchorNode) && root.contains(focusNode)
        && (domSelection.anchorNode !== anchorNode || domSelection.anchorOffset !== anchorOffset
          || domSelection.focusNode !== focusNode || domSelection.focusOffset !== focusOffset)) {
        const clamp = (node, offset) => Math.max(0, Math.min(offset,
          node.nodeType === 3 ? (node.nodeValue?.length ?? 0) : (node.childNodes?.length ?? 0)))
        domSelection.setBaseAndExtent?.(anchorNode, clamp(anchorNode, anchorOffset), focusNode, clamp(focusNode, focusOffset))
      }
      if (synced()) return true
    }
    // When `isSelectionChangeFromDOMUpdate` is still true and `Rn()` matches an
    // interior text offset, the first `selectionchange` only clears that flag;
    // the second runs `Ai()` to build `_pendingEditorState` from the live DOM.
    doc.dispatchEvent(new EventCtor('selectionchange'))
    if (!synced()) doc.dispatchEvent(new EventCtor('selectionchange'))
    if (editor._pendingEditorState) editor.update?.(() => {}, { discrete: true })
    return true
  }

  /** ↑/↓ recall over the shipped composer keymap; an open trigger menu keeps the arrows. */
  function ComposerRecall({ native, ...props }) {
    const { keyboard } = props
    const [dispatchReceipt, setDispatchReceipt] = useState(null)
    // The receipt being followed; clearing it stops the long-poll loop.
    const following = useRef(null)
    // Disposer of the remote session's live stream while a receipt is open.
    const watching = useRef(null)
    useEffect(() => () => { following.current = null; watching.current?.(); watching.current = null }, [])
    useEffect(() => composerHeightGuard.install(keyboard?.editor), [keyboard])
    useEffect(() => {
      if (!props.sessionId || typeof markDshStartup !== 'function' || !globalThis.MutationObserver) return
      const root = keyboard?.editor?.getRootElement?.()
      if (!root) return
      const check = () => {
        if (root.isConnected && root.isContentEditable && !root.closest?.('[inert], [aria-disabled="true"]')) markDshStartup('composer-editable')
      }
      const observer = new MutationObserver(check)
      observer.observe(root, { attributes: true, attributeFilter: ['contenteditable', 'aria-disabled'] })
      const container = root.closest?.('.kode-conversation-body')
      if (container) observer.observe(container, { attributes: true, attributeFilter: ['inert', 'aria-busy'] })
      check()
      return () => observer.disconnect()
    }, [keyboard, props.sessionId])
    const nodes = props.useChat?.(snapshot => snapshot.nodes)
    const live = useRef()
    live.current = { nodes, sessionId: props.sessionId, inputActions: props.inputActions }
    const recall = useMemo(() => {
      if (!keyboard) return undefined
      const state = { nav: null, peak: keyboard.snapshot?.draft ?? '', arrow: null, rightGuard: null, rightGuardTimer: 0, dispatching: false }
      const label = () => {
        const root = keyboard.editor?.getRootElement?.(), text = composerRecallLabel(state.nav)
        if (text) root?.setAttribute('aria-description', text); else root?.removeAttribute('aria-description')
      }
      const arbitrate = (key, composing) => {
        const verdict = keyboard.arbitrate(key, composing), event = state.arrow
        state.arrow = null
        if (verdict !== 'pass' || composing || !event || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return verdict
        if (key !== 'up' && key !== 'down') return verdict
        const input = keyboard.snapshot, draft = input?.draft ?? ''
        if (input?.phase !== 'plain') return verdict
        const step = composerRecallStep(state.nav, key, draft, keyboard.caretSpan(),
          () => composerRecallEntries(live.current.sessionId, live.current.nodes?.values(), draft))
        state.nav = step.nav; label()
        if (step.text === undefined) return verdict
        state.peak = step.text
        // Arrow commands run inside the editor update, where a discrete draft write throws.
        queueMicrotask(() => live.current.inputActions?.setDraft(step.text))
        return 'consumed'
      }
      // Each step waits on the local Host until the receipt changes; the
      // remote transcript is never polled.
      // The receipt ladder and the live snippet update one shared record.
      let current = null
      const show = (id, patch) => {
        if (following.current !== id || !current) return
        current = { ...current, ...patch }
        setDispatchReceipt(current)
        if (dispatchFinal(current.state)) { watching.current?.(); watching.current = null }
      }
      // The remote session's turn streams in while it works; no transcript polling.
      const watch = (receipt, target) => {
        watching.current?.()
        watching.current = null
        if (typeof openNodeSessionStream !== 'function' || !target?.nodeId || !target?.session) return
        const path = `/api/kode/nodes/${encodeURIComponent(target.nodeId)}/sessions/${encodeURIComponent(target.session)}/stream`
        watching.current = openNodeSessionStream(typeof transport !== 'undefined' && transport ? transport.path(path, 'local') : path, {
          onEvent: event => {
            const snippet = dispatchSnippet(event)
            if (!snippet || dispatchFinal(current?.state)) return
            show(receipt.id, { snippet, ...(current?.state === 'replied' ? {} : { state: 'working' }) })
          },
        })
      }
      // Each step waits on the local Host until the receipt changes; the
      // remote transcript is never polled.
      const follow = async receipt => {
        while (following.current === receipt.id && !dispatchFinal(current?.state)) {
          const seen = current?.state ?? receipt.state
          const response = await fetchHost(`/api/kode/dispatch/progress?id=${encodeURIComponent(receipt.id)}&seen=${encodeURIComponent(seen)}`,
            { credentials: 'same-origin' }, 'local')
          const value = await parseHostJson(response)
          if (!response.ok) throw new Error(value.error ?? '回执读取失败')
          if (following.current !== receipt.id) return
          if (value.state !== current?.state) show(receipt.id, { state: value.state, detail: value.detail ?? '' })
        }
      }
      const submit = (mode, ...args) => {
        const draft = keyboard.snapshot?.draft ?? ''
        const target = composerBotDispatch(keyboard.snapshot)
        if (target) {
          if (state.dispatching) return undefined
          state.dispatching = true
          following.current = null
          // Deliver the task to the remote bot's own session instead of
          // answering it here; the receipt makes the handoff visible.
          setDispatchReceipt({ state: 'sending', name: target.name, node: target.node })
          void fetchHost('/api/kode/dispatch', {
            method: 'POST', credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text: target.text, source_session: props.sessionId }),
          }, 'local')
            .then(async response => {
              const value = await parseHostJson(response)
              if (!response.ok) throw new Error(value.error ?? '派发失败')
              return value
            })
            .then(value => {
              const name = value.target?.name ?? target.name, node = value.target?.node ?? target.node
              live.current.inputActions?.setDraft('')
              if (value.degraded || !value.message_id) {
                setDispatchReceipt({ state: 'degraded', name, node, detail: value.notice ?? '' })
                return
              }
              const receipt = { id: value.message_id, state: value.state ?? 'queued', name, node }
              following.current = receipt.id
              current = receipt
              setDispatchReceipt(receipt)
              watch(receipt, value.target)
              void follow(receipt).catch(error => show(receipt.id, { state: 'error', error: error.message }))
            })
            .catch(error => setDispatchReceipt({ state: 'error', name: target.name, node: target.node, error: error.message }))
            .finally(() => { state.dispatching = false })
          return undefined
        }
        archiveComposerText(live.current.sessionId, draft, 'sent')
        state.nav = null; state.peak = ''; label()
        return keyboard.submit(mode, ...args)
      }
      // A draft emptied without sending is kept at its longest form.
      const observe = () => {
        const draft = keyboard.snapshot?.draft ?? ''
        if (draft.trim()) { if (!state.peak.trim() || draft.length >= state.peak.length) state.peak = draft }
        else if (state.peak.trim()) { archiveComposerText(live.current.sessionId, state.peak, 'draft'); state.peak = '' }
      }
      const wrapped = new Proxy(keyboard, { get(target, key) {
        if (key === 'arbitrate') return arbitrate
        if (key === 'submit') return submit
        const value = Reflect.get(target, key)
        return typeof value === 'function' ? value.bind(target) : value
      } })
      return { state, observe, keyboard: wrapped }
    }, [keyboard])
    useEffect(() => {
      if (!recall) return
      const editor = keyboard.editor
      const clearRightGuard = () => {
        if (recall.state.rightGuardTimer && typeof clearTimeout === 'function') clearTimeout(recall.state.rightGuardTimer)
        recall.state.rightGuardTimer = 0
        recall.state.rightGuard = null
      }
      const canRewritePlainDraft = () => keyboard.snapshot?.phase === 'plain'
        && !keyboard.snapshot?.occurrences?.length
        && !keyboard.snapshot?.references?.length && !keyboard.snapshot?.quotes?.length
        && !editor?.getRootElement?.()?.querySelector?.('[data-composer-quote], [data-composer-chip]')
      // The shared guard filters control/PUA arrow glyphs in every text entry.
      // This editor only supplies its draft-safe insertion and recall/rightGuard state.
      const unregisterGuard = composerArrowGuard.register(() => editor?.getRootElement?.(), {
        isComposing: () => Boolean(editor?.isComposing?.()),
        keydown: (arrow, event, composing) => {
          recall.state.arrow = (arrow === 'ArrowUp' || arrow === 'ArrowDown') ? event : null
          syncComposerDomSelection(editor, event, composing)
          // A bare right arrow only moves the caret. If Lexical's DOM
          // reconciliation (ghost hint, chip release) turns that into text,
          // the update listener restores the draft; IME and Cmd/Ctrl+Right
          // keep their text.
          if (arrow === 'ArrowRight' && !composing && !event.metaKey && !event.ctrlKey && !event.altKey) {
            clearRightGuard()
            const guard = { draft: keyboard.snapshot?.draft ?? '' }
            recall.state.rightGuard = guard
            recall.state.rightGuardTimer = setTimeout(() => {
              recall.state.rightGuardTimer = 0
              if (recall.state.rightGuard === guard) recall.state.rightGuard = null
            }, 50)
          } else clearRightGuard()
        },
        disarm: () => clearRightGuard(),
        insertText: clean => {
          if (!clean) return
          const span = live.current.inputActions?.captureInsertion?.()
          if (span) live.current.inputActions.insertText(clean, span)
        },
      })
      const onClipboard = event => {
        if (event?.type === 'cut' || event?.type === 'paste') clearRightGuard()
        const root = editor?.getRootElement?.()
        const composing = Boolean(event?.isComposing || root?.hasAttribute?.('data-composer-composing') || editor?.isComposing?.())
        syncComposerDomSelection(editor, event, composing)
      }
      let clipboardRoot = null
      const bindClipboardRoot = next => {
        if (clipboardRoot === next) return
        if (typeof clipboardRoot?.removeEventListener === 'function') {
          for (const type of COMPOSER_CLIPBOARD_EVENTS) clipboardRoot.removeEventListener(type, onClipboard, true)
        }
        clipboardRoot = next ?? null
        if (typeof clipboardRoot?.addEventListener === 'function') {
          for (const type of COMPOSER_CLIPBOARD_EVENTS) clipboardRoot.addEventListener(type, onClipboard, true)
        }
      }
      const unregisterRoot = typeof editor?.registerRootListener === 'function'
        ? editor.registerRootListener(bindClipboardRoot)
        : (bindClipboardRoot(editor?.getRootElement?.()), undefined)
      if (!clipboardRoot) bindClipboardRoot(editor?.getRootElement?.())
      const unregister = editor?.registerUpdateListener?.(() => queueMicrotask(() => {
        const draft = keyboard.snapshot?.draft ?? ''
        const guard = recall.state.rightGuard
        if (guard) {
          clearRightGuard()
          if (draft !== guard.draft && canRewritePlainDraft()) {
            live.current.inputActions?.setDraft(guard.draft)
            return
          }
        }
        const clean = stripComposerControlChars(draft)
        if (clean !== draft && canRewritePlainDraft()) live.current.inputActions?.setDraft(clean)
        recall.observe()
      }))
      return () => { clearRightGuard(); unregisterGuard(); unregisterRoot?.(); bindClipboardRoot(null); unregister?.() }
    }, [recall])
    const body = h(native, { ...props, keyboard: recall?.keyboard ?? keyboard })
    if (!dispatchReceipt) return body
    const receipt = dispatchReceipt, who = `${receipt.node} / ${receipt.name}`
    const step = DISPATCH_STEPS.findIndex(([key]) => key === receipt.state)
    return h(React.Fragment, null,
      h('div', { className: 'kode-dispatch-receipt', role: 'status', 'data-state': receipt.state },
        h(IconPaperPlaneOutlineRegular, { size: 14, 'aria-hidden': true }),
        step >= 0
          ? h('span', null, `派发给 ${who}`,
            h('span', { className: 'kode-dispatch-steps' }, ...DISPATCH_STEPS.map(([key, label], index) =>
              h('span', { key, 'data-done': index <= step ? 'true' : 'false' }, label))),
            receipt.state === 'working' && receipt.snippet && h('span', { className: 'kode-dispatch-snippet' }, receipt.snippet))
          : h('span', null, receipt.state === 'sending' ? `正在派发给 ${who}…`
            : receipt.state === 'cancelled' ? kodeT('已撤回发给 {who} 的消息', { who })
            : receipt.state === 'degraded' ? `已派发给 ${who}（${receipt.detail || '对方 Kode 版本过旧，无法自动回报'}）`
            : receipt.state === 'failed' ? `${who} 未能接收：${receipt.detail || '投递失败'}`
            : `派发失败：${receipt.error}`),
        receipt.state !== 'sending' && h('button', { type: 'button', 'aria-label': '关闭', onClick: () => { following.current = null; watching.current?.(); watching.current = null; setDispatchReceipt(null) } }, '×')),
      body)
  }
  function VoiceProviderChoice({ native, ...props }) {
    const ready = props.useSpeechReadiness(state => {
      const catalog = state.catalog
      const provider = catalog?.providers.find(row => row.id === catalog.selection.providerId)
      return state.connected && ['ready', 'standby', 'waking'].includes(provider?.preparation.phase)
    })
    return ready ? h(native, props) : h(SystemVoiceInput, { key: props.sessionId, input: props.inputActions, editor: props.keyboard?.editor, locked: props.locked })
  }
  function SystemVoiceInput({ input, editor, locked }) {
    const run = useRef(null)
    const [status, setStatus] = useState(null)
    const [elapsed, setElapsed] = useState(0)
    const started = status?.started
    useEffect(() => {
      if (started == null) return
      const tick = () => setElapsed(Math.floor((Date.now() - started) / 1000))
      tick()
      const timer = setInterval(tick, 250)
      return () => clearInterval(timer)
    }, [started])
    useEffect(() => {
      if (!status || started != null || status.detail) return
      const timer = setTimeout(() => setStatus(null), 4500)
      return () => clearTimeout(timer)
    }, [status, started])
    useEffect(() => () => {
      const current = run.current
      run.current = null
      current?.dispose?.()
      current?.speech?.abort()
    }, [])

    const start = async () => {
      const active = run.current
      if (active) {
        if (active.speech && !active.stopping) {
          active.stopping = true
          setStatus(previous => ({ ...previous, label: '正在转写', speaking: false }))
          active.speech.stop()
        } else if (!active.speech) active.close?.()
        return
      }
      const current = { started: Date.now(), text: '', speaking: false }
      run.current = current
      setElapsed(0)
      const show = label => {
        if (run.current === current) setStatus({
          label, started: current.started, text: current.text, speaking: current.speaking,
        })
      }
      const finish = (label, error = false) => {
        if (run.current !== current) return
        run.current = null
        current.dispose?.()
        setStatus({ label, error, detail: current.uninserted })
      }
      const focused = document.activeElement
      const field = editor?.getRootElement() ?? (focused?.isContentEditable || focused?.tagName === 'TEXTAREA' ? focused : null)
      field?.focus()
      try {
        if (window.kodeDesktop?.dictate && field && field === document.activeElement) {
          let timeout
          const end = current.close = () => finish('听写提示已结束')
          const renew = () => {
            clearTimeout(timeout)
            timeout = setTimeout(end, 8000)
          }
          current.dispose = () => {
            clearTimeout(timeout)
            field.removeEventListener('input', renew)
            field.removeEventListener('blur', end)
          }
          field.addEventListener('input', renew)
          field.addEventListener('blur', end)
          renew()
          show('系统听写已激活')
          await window.kodeDesktop.dictate()
          return
        }
        const Speech = window.SpeechRecognition ?? window.webkitSpeechRecognition
        if (!Speech) { finish('请在输入框中使用系统听写快捷键', true); return }
        let span = input.captureInsertion()
        const speech = current.speech = new Speech()
        speech.lang = document.documentElement.lang || navigator.language
        speech.interimResults = true
        speech.continuous = true
        speech.onresult = event => {
          if (run.current !== current) return
          let confirmed = ''
          let pending = ''
          for (let index = 0; index < event.results.length; index++) {
            const result = event.results[index]
            if (!result.isFinal) pending += result[0].transcript
            else if (index >= event.resultIndex) confirmed += result[0].transcript
          }
          if (confirmed) {
            if (!current.uninserted && input.insertText(confirmed, span)) span = input.captureInsertion()
            else current.uninserted = (current.uninserted ?? '') + confirmed
          }
          current.text = pending
          show(pending || current.stopping ? '正在转写' : '正在聆听')
        }
        speech.onsoundstart = () => {
          current.speaking = true
          show(current.text || current.stopping ? '正在转写' : '正在聆听')
        }
        speech.onsoundend = () => { current.speaking = false; show(current.text || current.stopping ? '正在转写' : '正在聆听') }
        speech.onerror = () => finish('听写未完成，请检查麦克风权限或使用系统听写快捷键', true)
        speech.onend = () => current.uninserted
          ? finish('请将识别文本复制到输入框', true)
          : finish('听写已结束')
        speech.start()
        show('正在聆听')
      } catch {
        finish('听写未完成，请检查麦克风权限或使用系统听写快捷键', true)
      }
    }
    const browserActive = started != null && Boolean(run.current?.speech)
    const label = browserActive ? '停止听写' : started != null ? '关闭' : '语音输入'
    const dismiss = () => {
      if (browserActive) { void start(); return }
      if (started != null) {
        const current = run.current
        run.current = null
        current?.dispose?.()
      }
      setStatus(null)
    }
    const clock = [Math.floor(elapsed / 60), elapsed % 60].map(value => String(value).padStart(2, '0')).join(':')
    return h('div', { className: 'kode-voice-input' },
      h('button', { type: 'button', className: 'kode-voice-trigger', title: label, 'aria-label': label, 'aria-pressed': started != null,
        disabled: locked || !input, onMouseDown: event => event.preventDefault(), onClick: start },
      h(IconMicrophoneOutlineRegular ?? 'span', { size: 18 }, IconMicrophoneOutlineRegular ? undefined : '听写')),
      status && h('div', { className: 'kode-voice-capsule', 'data-error': Boolean(status.error), 'data-speaking': Boolean(status.speaking) },
        h('div', { className: 'kode-voice-status-row' },
          started != null && h('span', { className: 'kode-voice-wave', 'aria-hidden': true },
            ...[0, 1, 2, 3, 4].map(key => h('i', { key }))),
          h('span', { role: 'status' }, status.label),
          started != null && h('span', { className: 'kode-voice-clock' }, clock),
          h('button', { type: 'button', title: browserActive ? '停止听写' : '关闭', 'aria-label': browserActive ? '停止听写' : '关闭',
            onMouseDown: event => event.preventDefault(), onClick: dismiss }, browserActive ? '■' : '×')),
        (status.text || status.detail) && React.createElement('div', { className: 'kode-voice-preview' }, status.text || status.detail)))
  }
  function SteeringControls({ native, seat, slots, ...props }) {
    const origin = /* @queueOrigin */ null
    const binding = props.useProjection('kodeAgent')
    const capable = ['codex', 'claude', 'cursor', 'codebuddy', 'antigravity'].includes(binding?.type)
    if (seat === 'conversation.composer.bar' || props.keyboard) {
      const scope = props.sessionId != null ? props.queueSessions?.binding(props.sessionId) : undefined
      const session = scope?.session
      const own = row => origin(row) === 'user'
      const steerQueue = async () => {
        if (!session) return
        const rows = session.projections.faceOf('inbox').getSnapshot()?.['next-turn'] ?? []
        for (const row of rows.filter(own)) {
          const result = await session.updateQueue(row.id, { kind: 'steer' })
          if (result.ok || result.error.code === 'session/queue-item-not-found') continue
          if (result.error.code !== 'session/steer-unavailable') scope.ctx?.get('conversation')?.input.for(scope.ctx).notify('error', props.t('queue.steerFailed'))
          break
        }
      }
      const keyboard = useMemo(() => capable && props.queueSessions && props.keyboard
        ? Object.assign(Object.create(props.keyboard), { steerQueue })
        : capable || !props.keyboard ? props.keyboard : Object.assign(Object.create(props.keyboard), {
        submit: (mode, ...args) => props.keyboard.submit(mode === 'steer' ? 'queue' : mode, ...args),
        steerQueue: () => {},
      }), [capable, session, props.keyboard, props.queueSessions, props.t])
      const lifetime = useMemo(() => ({ active: false }), [props.sessionId])
      useEffect(() => {
        lifetime.active = true
        return () => { lifetime.active = false }
      }, [lifetime])
      const desktop = transport?.desktop
      const addFiles = props.addFiles && desktop?.intake
        ? (files, directories) => desktop.intake(props.addFiles, files, directories,
            () => lifetime.active && transport?.desktop === desktop)
        : props.addFiles
      const stabilize = typeof useCallback === 'function' ? useCallback : fn => fn
      const wrappedUseBusyEnter = stabilize(select => props.useBusyEnter(() => select('queue')), [props.useBusyEnter])
      const rawInputCacheRef = typeof useRef === 'function' ? useRef(null) : null
      const filteredInputCache = rawInputCacheRef && typeof rawInputCacheRef === 'object' && 'current' in rawInputCacheRef
        ? rawInputCacheRef
        : { current: null }
      const wrappedUseInput = stabilize(select => {
        const input = props.useInput(value => value)
        if (!input || (capable && !props.queueSessions)) return select(input)
        const cached = filteredInputCache.current
        if (cached && cached.input === input && cached.capable === capable && cached.session === session) {
          return select(cached.value)
        }
        const queue = Array.isArray(input.queue) ? input.queue : []
        const filteredQueue = capable && session
          ? (queue.every(own) ? queue : queue.filter(own))
          : (queue.length === 0 ? queue : [])
        const value = filteredQueue === queue ? input : { ...input, queue: filteredQueue }
        filteredInputCache.current = { input, capable, session, value }
        return select(value)
      }, [capable, session, props.queueSessions, props.useInput])
      const useBusyEnter = capable ? props.useBusyEnter : wrappedUseBusyEnter
      const useInput = capable && !props.queueSessions ? props.useInput : wrappedUseInput
      return h(native, { ...props, keyboard, addFiles,
        renderSlot: (name, options) => {
          if (name === 'conversation.input.activity' && !slots.entries(name).length) {
            return h(SystemVoiceInput, { key: props.sessionId, input: props.inputActions, editor: keyboard?.editor, locked: options.locked })
          }
          return props.renderSlot(name, options)
        },
        useBusyEnter,
        useInput,
      })
    }
    // QueueDock is a pinned function component; retain its hooks and existing controls.
    const rows = props.useProjection('inbox')?.['next-turn'] ?? []
    const paRows = new Map()
    const paCursor = typeof paSummarySnap === 'object' && typeof paMainRuntime === 'function'
      && props.sessionId && props.sessionId === paMainRuntime(paSummarySnap)
      ? resolvePaSessionId(paSummarySnap.state) : null
    if (paCursor) for (const row of rows) {
      if (origin(row) !== 'user') continue
      const text = textContent(row.content)
      const parsed = paDisplayInput(text, row.meta ?? row.source?.meta)
      if (parsed.event || (!parsed.text && text.trim())) paRows.set(row.id, { ...row, text })
    }
    const protectedRows = new Map(rows.filter(row => ['notice', 'relay'].includes(origin(row))).map(row => [row.id, row]))
    const tree = native(props)
    const tr = typeof kodeT === 'function' ? kodeT : text => text
    const editLabel = props.t?.('queue.edit')
    const steerLabel = props.t?.('queue.steer')
    const actionLabels = new Set(['edit', 'remove', 'steer', 'save', 'cancelEdit']
      .map(key => props.t?.(`queue.${key}`)).filter(Boolean))
    const hasQueueClass = (el, name) => typeof el?.props?.className === 'string'
      && el.props.className.split(/\s+/).some(token => token === name || token.endsWith(`_${name}`))
    const isFragment = el => React.isValidElement(el) && el.type === (React.Fragment ?? Symbol.for('react.fragment'))
    const isQueueControls = el => {
      if (!React.isValidElement(el)) return false
      if (hasQueueClass(el, 'actions') || hasQueueClass(el, 'action') || el.type === 'button' || actionLabels.has(el.props['aria-label'])) return true
      if (el.type === 'span' || isFragment(el)) return false
      const walk = item => Array.isArray(item) ? item.some(walk) : React.isValidElement(item) && (isQueueControls(item) || walk(item.props.children))
      return walk(el.props.children)
    }
    const wrapsActionButton = (node, label) => {
      if (!label || !React.isValidElement(node)) return false
      if (node.type === 'button' && node.props['aria-label'] === label) return true
      const child = node.props.children
      return React.isValidElement(child) && child.type === 'button' && child.props['aria-label'] === label
    }
    const adaptActionNode = (node, { disableEdit, editDisabledTitle }) => {
      if (!node || typeof node !== 'object') return node
      if (Array.isArray(node)) return node.map(item => adaptActionNode(item, { disableEdit, editDisabledTitle }))
      if (!React.isValidElement(node)) return node
      if (node.type === 'button') {
        if (disableEdit && editLabel && node.props['aria-label'] === editLabel) {
          const disabledClass = [node.props.className, 'kode-queue-action-disabled'].filter(Boolean).join(' ')
          return React.cloneElement(node, {
            className: disabledClass,
            disabled: true,
            'aria-disabled': 'true',
            title: editDisabledTitle,
            onClick: undefined,
          }, node.props.children)
        }
        if (!capable && steerLabel && node.props['aria-label'] === steerLabel) {
          return React.cloneElement(node, {
            disabled: true,
            'aria-disabled': 'true',
            title: tr('当前 Agent 不支持中途插话，请保留排队发送。'),
            onClick: undefined,
          }, node.props.children)
        }
        return node
      }
      const disableTip = (disableEdit && wrapsActionButton(node, editLabel))
        || (!capable && wrapsActionButton(node, steerLabel))
      return React.cloneElement(
        node,
        disableTip && node.props && 'label' in node.props ? { disabled: true } : {},
        adaptActionNode(node.props.children, { disableEdit, editDisabledTitle }),
      )
    }
    const adaptProtectedRow = (li, row) => {
      const notice = origin(row) === 'notice'
      const meta = queueRelayMeta(row, notice)
      const leadGlyph = typeof relayIcon === 'function'
        ? relayIcon(meta.kind, meta.badge)
        : h('span', { className: 'kode-relay-icon', 'data-relay-kind': meta.kind, 'aria-hidden': true })
      const summary = h(QueueSummary, { row, sessions: props.queueSessions, notice })
      const rowClass = [li.props.className, 'kode-queue-row-relay'].filter(Boolean).join(' ')
      const editDisabledTitle = tr(notice ? '系统提醒消息不支持编辑' : '会话通信消息不支持编辑')
      let explicitPreview = null, lastSpanPreview = null, hasStructure = false, hasLead = false
      const scan = item => {
        if (Array.isArray(item)) { for (const child of item) scan(child); return }
        if (!React.isValidElement(item) || isQueueControls(item)) return
        if (isFragment(item)) { scan(item.props.children); return }
        hasStructure = true
        if (hasQueueClass(item, 'lead')) { hasLead = true; return }
        if (hasQueueClass(item, 'preview')) explicitPreview = item
        else if (item.type === 'span' && !item.props['aria-hidden'] && !hasQueueClass(item, 'attachments') && !hasQueueClass(item, 'status')) lastSpanPreview = item
      }
      scan(li.props.children)
      const target = explicitPreview ?? lastSpanPreview
      const standaloneLead = h('span', { key: 'kode-queue-lead', className: 'kode-queue-lead', 'aria-hidden': true }, leadGlyph)
      if (!target && !hasStructure) {
        return React.cloneElement(li, { className: rowClass, 'data-relay-kind': meta.kind }, [standaloneLead, summary])
      }
      let placedPreview = false, placedLead = false
      const rewrite = item => {
        if (Array.isArray(item)) return item.map(rewrite)
        if (!React.isValidElement(item)) return item
        if (isQueueControls(item)) return adaptActionNode(item, { disableEdit: true, editDisabledTitle })
        if (isFragment(item)) return React.cloneElement(item, {}, rewrite(item.props.children))
        if (hasQueueClass(item, 'lead')) {
          placedLead = true
          const leadClass = [item.props.className, 'kode-queue-lead'].filter(Boolean).join(' ')
          return React.cloneElement(item, { className: leadClass, 'aria-hidden': true }, leadGlyph)
        }
        if (item === target) {
          placedPreview = true
          const previewClass = [item.props.className, 'kode-queue-preview'].filter(Boolean).join(' ')
          return React.cloneElement(item, { className: previewClass }, summary)
        }
        if (!target && !placedPreview && !item.props['aria-hidden'] && !hasQueueClass(item, 'attachments')) {
          placedPreview = true
          return h('span', { className: 'kode-queue-preview', children: summary })
        }
        return item
      }
      let nextChildren = rewrite(li.props.children)
      const list = Array.isArray(nextChildren) ? [...nextChildren] : nextChildren != null ? [nextChildren] : []
      if (!placedPreview) list.push(h('span', { className: 'kode-queue-preview', children: summary }))
      if (!placedLead && !hasLead) {
        if (list[0] === false || list[0] == null) list[0] = standaloneLead
        else list.unshift(standaloneLead)
      }
      return React.cloneElement(li, { className: rowClass, 'data-relay-kind': meta.kind }, list)
    }
    const adaptQueue = node => {
      if (!node || typeof node !== 'object') return node
      if (Array.isArray(node)) {
        const system = paRows.size ? node.filter(child => child?.type === 'li' && paRows.has(child.key)) : []
        if (!system.length) return node.map(adaptQueue)
        const queue = system.map(child => paRows.get(child.key))
        const queueAction = async item => {
          try {
            await paRequest('/sessions/' + paCursor + '/queue/' + encodeURIComponent(item.id), { method: 'DELETE' })
          } catch (error) { showPeerNavigationError(paErrorMessage(error, kodeT)) }
        }
        return [...node.filter(child => !system.includes(child)).map(adaptQueue),
          h('li', { key: 'pa-system' }, h(PaQueueDock, { queue, queueAction }))]
      }
      if (!React.isValidElement(node)) return node
      const children = node.props.children
      const row = node.type === 'li' && protectedRows.get(node.key)
      if (row) return adaptProtectedRow(node, row)
      if (!capable && node.type === 'button' && steerLabel && node.props['aria-label'] === steerLabel) {
        return React.cloneElement(node, {
          disabled: true,
          'aria-disabled': 'true',
          title: tr('当前 Agent 不支持中途插话，请保留排队发送。'),
          onClick: undefined,
        }, adaptQueue(children))
      }
      if (!capable && wrapsActionButton(node, steerLabel) && node.props && 'label' in node.props) {
        return React.cloneElement(node, { disabled: true }, adaptQueue(children))
      }
      return React.cloneElement(node, {}, adaptQueue(children))
    }
    return capable && !protectedRows.size && !paRows.size ? tree : adaptQueue(tree)
  }
  function queueRelayMeta(row, notice) {
    const relay = typeof parseRelay === 'function' ? parseRelay(row) : undefined
    const direction = row?.direction ?? row?.source?.direction
    const isReply = Boolean(relay?.replyTo || row?.reply || row?.replyTo || row?.source?.reply || row?.source?.replyTo || row?.source?.inReplyTo)
    if (direction === 'sent') {
      const kind = isReply ? 'replied' : 'sent'
      const status = row?.deliveryStatus ?? row?.status ?? row?.source?.deliveryStatus ?? row?.source?.status
      const badge = typeof relayBadge === 'function'
        ? relayBadge({ direction: 'sent', deliveryStatus: status, status }, kind).badge
        : undefined
      return { kind, badge, relay }
    }
    if (!notice && isReply) return { kind: 'reply', badge: 'reply', relay }
    return { kind: 'incoming', badge: undefined, relay }
  }
  function QueueSummary({ row, sessions, notice }) {
    const nameOf = useNames(sessions)
    const relay = typeof parseRelay === 'function' ? parseRelay(row) : undefined
    const sent = (row?.direction ?? row?.source?.direction) === 'sent'
    const targetAddr = row?.source?.targetSessionId?.startsWith('kode:')
      ? row.source.targetSessionId.slice(5).replace(':', '/')
      : row?.source?.target?.node_id && row?.source?.target?.session_id
        ? `${row.source.target.node_id}/${row.source.target.session_id}`
        : ''
    const peerAddr = relay?.address || targetAddr
    const from = notice ? '关注 / 提醒'
      : peerAddr ? nameOf(...peerAddr.split('/'))
      : row?.source?.peerName || (sent ? '发送消息' : '会话消息')
    // Notices have a different instruction footer from peer messages.
    const body = notice && !relay ? textContent(row.content)
      .replace(/^Kode session message [^\n]*:\n/, '').split('\n\nThis is a Kode notice')[0] : ''
    const report = relayTitlePrefix(body)
    const raw = relay?.title || row.source?.title || relay?.content || report.title || report.content || '待处理消息'
    const summary = raw.replace(/\s+/g, ' ').trim() || '待处理消息'
    return h('span', { className: 'kode-queue-summary' },
      h('span', { className: 'kode-queue-source' }, from),
      h('span', { className: 'kode-queue-text' }, summary.slice(0, 160)))
  }
  function useDirectory(sessionId, sessions, host = transport?.current ?? 'local') {
    const list = sessions?.list
    const stabilize = typeof useCallback === 'function' ? useCallback : fn => fn
    const subscribeBlankId = stabilize(
      listener => (sessionId || !list?.subscribe ? emptyAvatarSubscribe(listener) : list.subscribe(listener)),
      [sessionId, list],
    )
    const getBlankIdSnapshot = stabilize(() => {
      if (sessionId) return sessionId
      const byId = list?.getSnapshot?.()?.byId
      if (!byId || typeof byId !== 'object') return undefined
      const cache = useDirectory._blankMainViewCache ??= new WeakMap()
      if (cache.has(byId)) return cache.get(byId)
      let found
      for (const row of Object.values(byId)) {
        if (row?.blank && (row.retainedBy?.mainView ?? 0) > 0) { found = row.id; break }
      }
      cache.set(byId, found)
      return found
    }, [sessionId, list])
    const id = useSyncExternalStore(subscribeBlankId, getBlankIdSnapshot)
    const readModel = () => {
      const selection = list?.getSnapshot?.()?.byId?.[id]?.projectionValues?.modelSelection
      return selection?.pending ?? selection?.next ?? selection?.lastUsed
    }
    const subscribeModel = stabilize(
      listener => (!id || !list?.subscribe ? emptyAvatarSubscribe(listener) : list.subscribe(listener)),
      [id, list],
    )
    const getSelectedKeySnapshot = stabilize(() => {
      if (!id) return '//'
      const selection = list?.getSnapshot?.()?.byId?.[id]?.projectionValues?.modelSelection
      const model = selection?.pending ?? selection?.next ?? selection?.lastUsed
      return `${model?.provider ?? ''}/${model?.model ?? ''}/${model?.reasoningEffort ?? ''}`
    }, [id, list])
    const selectedKey = useSyncExternalStore(subscribeModel, getSelectedKeySnapshot)
    const store = directory(id, host), state = useSyncExternalStore(store.subscribe, store.getSnapshot)
    const prevSelectedKey = useRef(selectedKey)
    useEffect(() => {
      let alive = true
      const selectionChanged = prevSelectedKey.current !== selectedKey
      prevSelectedKey.current = selectedKey
      const hasCached = Boolean(store.getSnapshot().data)
      const reconcileDraft = async () => {
        let value = store.getSnapshot().data
        if (alive && id && catalogBlank(sessions, id) && value?.defaultProfileId && !value.backendDefaultProfileId && !value.configuredDefaultProfileId && !value.authorityNodeId && !value.binding && value.canChangeAgent) {
          const selected = readModel()
          const fallback = value.profiles.find(p => p.id === value.configuredDefaultProfileId) ?? value.profiles.find(p => selected?.provider === 'kode-agent-' + p.id) ?? value.profiles.find(p => p.id === value.defaultProfileId)
          if (fallback) { await store.operate({ action: 'select', sessionId: id, profileId: fallback.id }); value = store.getSnapshot().data }
        }
        const staged = stagedAgent
        const catalog = sessions.list.getSnapshot().byId
        if (!alive || !id || !catalog[id]?.blank || !value?.canChangeAgent || !staged || staged.host !== (transport?.current ?? 'local') || staged.sourceId === id || Date.now() - staged.at > 120000 || catalog[staged.sourceId]?.blank === false) return
        // The workspace picker creates/reuses another blank session. Preserve
        // the Agent explicitly chosen for the unsent draft across that move.
        if (value.profiles.some(p => p.id === staged.profileId)) { stagedAgent = undefined; await store.operate({ action: 'select', sessionId: id, profileId: staged.profileId, model: staged.model, provider: staged.provider }) }
      }
      if (hasCached && !selectionChanged) {
        // Reuse existing snapshot.data immediately; silently revalidate in the background only if stale.
        void reconcileDraft().catch(() => {})
        void Promise.resolve(store.load({ silent: true, maxAgeMs: 4000 })).catch(() => {})
        return () => { alive = false }
      }
      void (async () => {
        await store.load(hasCached ? { silent: true } : false)
        await reconcileDraft()
      })().catch(() => {})
      return () => { alive = false }
    }, [store, selectedKey])
    return { ...state, store, id }
  }
