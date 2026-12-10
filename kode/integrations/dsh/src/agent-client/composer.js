  /** ↑/↓ recall over the shipped composer keymap; an open trigger menu keeps the arrows. */
  function ComposerRecall({ native, ...props }) {
    const { keyboard } = props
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
      const state = { nav: null, peak: keyboard.snapshot?.draft ?? '', arrow: null, rightGuard: null }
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
      const submit = (mode, ...args) => {
        archiveComposerText(live.current.sessionId, keyboard.snapshot?.draft, 'sent')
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
      // The keymap hands arbitrate the key name only; modifiers come from the keydown itself.
      const capture = event => {
        const root = editor?.getRootElement?.()
        const inEditor = Boolean(root?.contains?.(event.target))
        // Clear on every other key; a stale up/down event could otherwise make
        // a later arbitrate recall history into the draft (e.g. after →).
        recall.state.arrow = inEditor && (event.key === 'ArrowUp' || event.key === 'ArrowDown') ? event : null
        // A bare right arrow only moves the caret. If Lexical's DOM
        // reconciliation (ghost hint, chip release) turns that into text,
        // restore the draft; IME composition and Cmd/Ctrl+Right keep their text.
        if (event.key === 'ArrowRight' && inEditor && !event.isComposing && !event.metaKey && !event.ctrlKey
          && !event.altKey && !root?.hasAttribute?.('data-composer-composing')) {
          const guard = { draft: keyboard.snapshot?.draft ?? '' }
          recall.state.rightGuard = guard
          setTimeout(() => { if (recall.state.rightGuard === guard) recall.state.rightGuard = null }, 0)
        }
      }
      document.addEventListener('keydown', capture, true)
      const unregister = editor?.registerUpdateListener?.(() => queueMicrotask(() => {
        const guard = recall.state.rightGuard
        if (guard) {
          recall.state.rightGuard = null
          if ((keyboard.snapshot?.draft ?? '') !== guard.draft) live.current.inputActions?.setDraft(guard.draft)
        }
        recall.observe()
      }))
      return () => { document.removeEventListener('keydown', capture, true); unregister?.() }
    }, [recall])
    return h(native, { ...props, keyboard: recall?.keyboard ?? keyboard })
  }
  function VoiceProviderChoice({ native, ...props }) {
    const ready = props.useSpeechReadiness(state => {
      const catalog = state.catalog
      const provider = catalog?.providers.find(row => row.id === catalog.selection.providerId)
      return state.connected && ['ready', 'standby', 'waking'].includes(provider?.preparation.phase)
    })
    return ready ? h(native, props) : h(SystemVoiceInput, { key: props.sessionId, input: props.inputActions, locked: props.locked })
  }
  function SystemVoiceInput({ input, editor, locked }) {
    const recognition = useRef(null)
    const [listening, setListening] = useState(false), [notice, setNotice] = useState('')
    useEffect(() => () => {
      const current = recognition.current
      recognition.current = null
      current?.abort()
    }, [])
    const start = async () => {
      if (recognition.current) { recognition.current.stop(); return }
      setNotice('')
      const field = editor?.getRootElement() ?? (document.activeElement?.isContentEditable ? document.activeElement : null)
      field?.focus()
      try {
        if (window.kodeDesktop?.dictate && field === document.activeElement) { await window.kodeDesktop.dictate(); return }
        const Speech = window.SpeechRecognition ?? window.webkitSpeechRecognition
        if (!Speech) { setNotice('请在输入框中使用系统听写快捷键'); return }
        const span = input.captureInsertion(), current = new Speech()
        recognition.current = current
        current.lang = document.documentElement.lang || navigator.language
        current.onresult = event => {
          if (recognition.current !== current) return
          const text = Array.from(event.results).filter(row => row.isFinal).map(row => row[0].transcript).join('')
          if (text && !input.insertText(text, span)) setNotice(text)
        }
        current.onerror = () => { if (recognition.current === current) setNotice('听写未完成，请检查麦克风权限或使用系统听写快捷键') }
        current.onend = () => { if (recognition.current === current) { recognition.current = null; setListening(false) } }
        current.start()
        setListening(true)
      } catch (error) { recognition.current = null; setListening(false); setNotice(error.message) }
    }
    const label = listening ? '停止听写' : '语音输入'
    return h(React.Fragment, null, h('button', { type: 'button', className: 'kode-voice-trigger', title: label, 'aria-label': label, 'aria-pressed': listening,
      disabled: locked || !input, onMouseDown: event => event.preventDefault(), onClick: start }, h(IconMicrophoneOutlineRegular ?? 'span', { size: 18 }, IconMicrophoneOutlineRegular ? undefined : '听写')),
      notice && h('span', { role: 'status' }, notice))
  }
  function SteeringControls({ native, seat, slots, ...props }) {
    const binding = props.useProjection('kodeAgent')
    const capable = ['codex', 'claude', 'cursor', 'codebuddy', 'antigravity'].includes(binding?.type)
    if (seat === 'conversation.composer.bar' || props.keyboard) {
      const keyboard = capable || !props.keyboard ? props.keyboard : Object.assign(Object.create(props.keyboard), {
        submit: (mode, ...args) => props.keyboard.submit(mode === 'steer' ? 'queue' : mode, ...args),
        steerQueue: () => {},
      })
      return h(native, { ...props, keyboard,
        renderSlot: (name, options) => {
          if (name === 'conversation.input.activity' && !slots.entries(name).length) {
            return h(SystemVoiceInput, { key: props.sessionId, input: props.inputActions, editor: keyboard?.editor, locked: options.locked })
          }
          return props.renderSlot(name, options)
        },
        useBusyEnter: capable ? props.useBusyEnter : select => props.useBusyEnter(() => select('queue')),
        useInput: capable ? props.useInput : select => props.useInput(input => select(input ? { ...input, queue: [] } : input)),
      })
    }
    // QueueDock is a pinned function component; retain its hooks and existing controls.
    const tree = native(props)
    const disableSteering = node => {
      if (!node || typeof node !== 'object') return node
      if (Array.isArray(node)) return node.map(disableSteering)
      if (!React.isValidElement(node)) return node
      const children = node.props.children
      const steering = node.props['aria-label'] === props.t('queue.steer')
      return React.cloneElement(node, {
        ...(!capable && steering ? { disabled: true, title: '当前 Agent 不支持中途插话，请保留排队发送。', onClick: undefined } : {}),
      }, disableSteering(children))
    }
    return capable ? tree : disableSteering(tree)
  }
  function useDirectory(sessionId, sessions, host = transport?.current ?? 'local') {
    const id = useSyncExternalStore(sessionId ? emptyAvatarSubscribe : sessions.list.subscribe, () =>
      sessionId ?? Object.values(sessions.list.getSnapshot().byId).find(s => s.blank && (s.retainedBy.mainView ?? 0) > 0)?.id)
    const readModel = () => {
      const selection = sessions.list.getSnapshot().byId[id]?.projectionValues?.modelSelection
      return selection?.pending ?? selection?.next ?? selection?.lastUsed
    }
    const selectedKey = useSyncExternalStore(sessions.list.subscribe, () => {
      const model = readModel()
      return `${model?.provider ?? ''}/${model?.model ?? ''}/${model?.reasoningEffort ?? ''}`
    })
    const store = directory(id, host), state = useSyncExternalStore(store.subscribe, store.getSnapshot)
    useEffect(() => {
      let alive = true
      void (async () => {
        await store.load()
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
      })().catch(() => {})
      return () => { alive = false }
    }, [store, selectedKey])
    return { ...state, store, id }
  }
