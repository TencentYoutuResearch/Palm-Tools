  /** True only for an unmodified primary-button Cmd+Click gesture. */
  function isPrimaryCmdClick(event) {
    return Boolean(
      event
      && event.button === 0
      && event.metaKey
      && !event.ctrlKey
      && !event.altKey
      && !event.shiftKey
    )
  }

  let activeClickEvent = null
  let activeClickTimer = null
  let detachClickTracker = null

  function clearActiveClickEvent(expected) {
    if (expected && activeClickEvent !== expected) return
    activeClickEvent = null
    if (activeClickTimer != null) {
      clearTimeout(activeClickTimer)
      activeClickTimer = null
    }
  }

  function recordActiveClickEvent(event) {
    activeClickEvent = event
    if (activeClickTimer != null) clearTimeout(activeClickTimer)
    const release = () => clearActiveClickEvent(event)
    activeClickTimer = setTimeout(release, 0)
  }

  function getActiveClickEvent() {
    return activeClickEvent
  }

  function withActiveClickEvent(event, fn) {
    const previous = activeClickEvent
    activeClickEvent = event
    try { return fn() } finally {
      if (activeClickEvent === event) activeClickEvent = previous
    }
  }

  /** Capture native click events so delegates that drop MouseEvent still observe Cmd+Click. */
  function installCmdClickTracker(ctx) {
    if (!detachClickTracker && typeof document?.addEventListener === 'function') {
      const onCapture = event => recordActiveClickEvent(event)
      const onBubble = event => clearActiveClickEvent(event)
      const bubbleTarget = typeof window?.addEventListener === 'function' ? window : document
      document.addEventListener('click', onCapture, true)
      bubbleTarget.addEventListener('click', onBubble, false)
      detachClickTracker = () => {
        document.removeEventListener('click', onCapture, true)
        bubbleTarget.removeEventListener('click', onBubble, false)
        clearActiveClickEvent()
        detachClickTracker = null
      }
    }
    ctx?.effect?.(() => () => { detachClickTracker?.() }, 'kode.cmd-click-tracker')
  }

  /** Normalize a local .html/.htm file reference, stripping query/hash/line suffixes. */
  function normalizeLocalHtmlPath(raw) {
    if (typeof raw !== 'string') return null
    let value = raw.trim()
    if (!value) return null
    if (/^file:\/\//i.test(value)) {
      try {
        const uri = new URL(value)
        if (uri.hostname && uri.hostname !== 'localhost') return null
        value = decodeURIComponent(uri.pathname)
      } catch {
        return null
      }
    } else if (/^[a-z][a-z\d+.-]*:\/\//i.test(value)) {
      return null
    }
    value = value.replace(/^\/([A-Za-z]:[/\\])/, '$1')
    const stripped = value.replace(/[?#].*$/, '').replace(/:[1-9]\d*(?::[1-9]\d*)?$/, '')
    if (!stripped || /[\\/]$/.test(stripped)) return null
    return /\.html?$/i.test(stripped) ? stripped : null
  }

  function isLocalHtmlTarget(file) {
    if (!file || typeof file !== 'object') return false
    if (file.node || file.device) return false
    if (file.host && file.host !== 'local') return false
    if (file.kind === 'directory') return false
    return normalizeLocalHtmlPath(file.path) !== null
  }

  let externalOpenNotice = null
  let externalOpenNoticeSeq = 0
  const externalOpenNoticeListeners = new Set()
  const externalOpenNoticeStore = {
    subscribe(listener) {
      externalOpenNoticeListeners.add(listener)
      return () => externalOpenNoticeListeners.delete(listener)
    },
    getSnapshot: () => externalOpenNotice,
    show(text) {
      if (!text) return
      externalOpenNotice = { id: ++externalOpenNoticeSeq, text }
      for (const listener of externalOpenNoticeListeners) listener()
    },
    clear(id) {
      if (!externalOpenNotice || (id != null && externalOpenNotice.id !== id)) return
      externalOpenNotice = null
      for (const listener of externalOpenNoticeListeners) listener()
    },
  }

  function ExternalOpenNotice() {
    const notice = useSyncExternalStore(externalOpenNoticeStore.subscribe, externalOpenNoticeStore.getSnapshot)
    if (!notice) return null
    return h(Toast, {
      key: notice.id,
      text: notice.text,
      icon: h(IconWarningOutlineRegular),
      onDone: () => externalOpenNoticeStore.clear(notice.id),
    })
  }

  async function openLocalHtmlExternally(file, deps = {}) {
    const filePath = normalizeLocalHtmlPath(file?.path)
    if (!filePath || !isLocalHtmlTarget(file)) return false
    const doFetch = deps.fetchHost ?? fetchHost
    const notify = deps.notify ?? (message => externalOpenNoticeStore.show(message))
    const sessionId = file.sessionId ?? ''
    try {
      const response = await doFetch('/api/kode/fs/open-external', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: filePath, session_id: sessionId }),
      }, 'local')
      let payload = null
      try { payload = await response?.json?.() } catch {}
      const reason = typeof payload?.error === 'string'
        ? payload.error
        : typeof payload?.error?.message === 'string'
          ? payload.error.message
          : typeof payload?.message === 'string'
            ? payload.message
            : ''
      if (!response?.ok || payload?.ok === false) {
        notify(reason || kodeT('无法在外部浏览器打开该 HTML 文件（HTTP {status}）。', { status: String(response?.status ?? '?') }))
        return false
      }
      return true
    } catch (error) {
      const reason = typeof error?.message === 'string' && error.message.trim()
        ? error.message.trim()
        : kodeT('无法在外部浏览器打开该 HTML 文件，请检查连接后重试。')
      notify(reason)
      return false
    }
  }

  function maybeOpenLocalHtmlExternally(file, options = {}) {
    const event = options.event ?? getActiveClickEvent()
    const triggered = options.forceCmdClick === true || isPrimaryCmdClick(event)
    if (!triggered || !isLocalHtmlTarget(file)) return false
    event?.preventDefault?.()
    event?.stopPropagation?.()
    void openLocalHtmlExternally(file, options.deps)
    return true
  }
