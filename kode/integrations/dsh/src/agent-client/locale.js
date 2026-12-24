  // Client UI copy rides the DSH locale service. locale/table/messages.json is
  // the single source of truth; scripts/build-agent-client.js injects the
  // language dictionaries at /* @localeTable */ below. Dictionary keys are the
  // Chinese source strings, so a missing language resolves to readable Chinese
  // rather than a synthetic key, and adding a language only adds a column.
  const KODE_LOCALE_NS = 'kode'
  const kodeDictionaries = /* @localeTable */ null
  // DSH primitives consume these as already-localized display props. Never add
  // protocol-shaped keys (id, value, type, tone, action, className, data-*).
  const KODE_TEXT_PROPS = new Set(['title', 'aria-label', 'ariaLabel', 'placeholder', 'label', 'alt',
    'closeLabel', 'description', 'submenuBackLabel', 'text', 'empty', 'emptyText', 'emptyMessage',
    'note', 'hint', 'summary', 'detail', 'tagline', 'subtitle', 'helpText', 'disabledReason',
    'clearLabel', 'searchLabel', 'selectedLabel', 'backLabel'])
  // Menus, selects and cards pass rows of display data; only these fields of a
  // plain object are display copy. React elements and DOM nodes are never walked.
  const KODE_DATA_PROPS = new Set(['options', 'items', 'footer', 'rows', 'badges', 'contents',
    'guide', 'actions', 'sections', 'groups', 'tabs', 'entries', 'columns', 'legend',
    'choices', 'segments', 'fields', 'tags', 'submenu'])
  const KODE_DATA_FIELDS = new Set([...KODE_TEXT_PROPS, 'children'])
  const interpolate = (template, params) => params
    ? template.replace(/\{(\w+)\}/g, (match, name) => name in params ? String(params[name]) : match)
    : template
  let kodeTranslate = (key, params) => interpolate(key, params), kodeLocaleRuntime
  const kodeT = (key, params) => kodeTranslate(key, params)
  // Normalize DSH's active locale to canonical BCP-47 accepted by the backend
  // `valid_locale` rule (2–3 lowercase language letters + optional 2–8 char
  // alphanumeric subtags, <= 35 chars). Returns '' for unusable values.
  function normalizeKodeLocale(raw) {
    if (typeof raw !== 'string') return ''
    const trimmed = raw.trim().replace(/_/g, '-')
    if (!trimmed || trimmed.length > 35) return ''
    const parts = trimmed.split('-')
    const language = parts[0].toLowerCase()
    if (!/^[a-z]{2,3}$/.test(language)) return ''
    const normalized = [language]
    for (let i = 1; i < parts.length; i++) {
      const part = parts[i]
      if (!/^[A-Za-z0-9]{2,8}$/.test(part)) return ''
      if (/^[A-Za-z]{4}$/.test(part)) normalized.push(part[0].toUpperCase() + part.slice(1).toLowerCase())
      else if (/^[A-Za-z]{2}$/.test(part)) normalized.push(part.toUpperCase())
      else normalized.push(part.toLowerCase())
    }
    return normalized.join('-')
  }
  let kodeLocaleSyncState = {
    revision: 0,
    desired: '',
    synced: '',
    inFlight: false,
    unsupported: false,
    kode_locale: null,
    effective_content_locale: null,
  }
  const kodeLocaleSyncListeners = new Set()
  const kodeLocaleSyncStore = {
    subscribe(fn) {
      kodeLocaleSyncListeners.add(fn)
      return () => kodeLocaleSyncListeners.delete(fn)
    },
    getSnapshot: () => kodeLocaleSyncState,
  }
  function publishKodeLocaleSync(patch, bumpRevision = false) {
    const next = {
      ...kodeLocaleSyncState,
      ...patch,
      ...(bumpRevision ? { revision: kodeLocaleSyncState.revision + 1 } : {}),
    }
    if (
      !bumpRevision &&
      next.desired === kodeLocaleSyncState.desired &&
      next.synced === kodeLocaleSyncState.synced &&
      next.inFlight === kodeLocaleSyncState.inFlight &&
      next.unsupported === kodeLocaleSyncState.unsupported &&
      next.kode_locale === kodeLocaleSyncState.kode_locale &&
      next.effective_content_locale === kodeLocaleSyncState.effective_content_locale
    ) return
    kodeLocaleSyncState = next
    for (const listener of kodeLocaleSyncListeners) listener()
  }
  function installKodeLocale(ctx) {
    const locale = ctx.locale
    if (!locale || !kodeDictionaries) return
    for (const [id, dict] of Object.entries(kodeDictionaries)) {
      ctx.effect(() => locale.register(KODE_LOCALE_NS, id, dict), `kode: ${id} dictionary`)
    }
    kodeTranslate = locale.bind(KODE_LOCALE_NS)
    kodeLocaleRuntime = locale
    ctx.effect(() => {
      let desired = ''
      let synced = ''
      let inFlight = false
      let unsupported = false
      let disposed = false
      publishKodeLocaleSync({ desired: '', synced: '', inFlight: false, unsupported: false })
      const flush = () => {
        if (disposed || unsupported || inFlight || !desired || desired === synced || typeof fetch !== 'function') return
        const sent = desired
        inFlight = true
        publishKodeLocaleSync({ desired, synced, inFlight: true, unsupported })
        // Always post directly to the local host's `/api/kode/memory` — never
        // route through a remote SSH host's `/api/kode/transport/<host>`.
        let pending
        try {
          pending = Promise.resolve(fetch('/api/kode/memory', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'locale', locale: sent }),
          }))
        } catch {
          pending = Promise.reject(new Error('fetch failed'))
        }
        void pending.then(async response => {
          let payload = null
          if (response && typeof response.json === 'function') {
            try { payload = await response.json() } catch {}
          }
          if (disposed) return
          if (response?.ok) {
            synced = sent
            inFlight = false
            const hasFields = Boolean(payload && typeof payload === 'object' && ('kode_locale' in payload || 'effective_content_locale' in payload))
            const kode_locale = hasFields ? (payload.kode_locale ?? null) : sent
            const effective_content_locale = hasFields ? (payload.effective_content_locale ?? null) : sent
            publishKodeLocaleSync({
              desired,
              synced,
              inFlight: false,
              unsupported,
              kode_locale,
              effective_content_locale,
            }, true)
            if (desired && desired !== synced) flush()
            return
          }
          const status = response?.status
          if (status === 400 || status === 404 || status === 405 || payload?.code === 'KODE_SERVICE_UPDATE_REQUIRED') {
            unsupported = true
          }
          inFlight = false
          publishKodeLocaleSync({ desired, synced, inFlight: false, unsupported })
          if (!unsupported && desired && desired !== synced && desired !== sent) flush()
        }, () => {
          if (disposed) return
          inFlight = false
          publishKodeLocaleSync({ desired, synced, inFlight: false, unsupported })
          if (!unsupported && desired && desired !== synced && desired !== sent) flush()
        })
      }
      const sync = () => {
        if (disposed || unsupported) return
        const next = normalizeKodeLocale(locale.getSnapshot?.()?.active)
        if (next) desired = next
        publishKodeLocaleSync({ desired, synced, inFlight, unsupported })
        flush()
      }
      const onVisibilityChange = () => {
        if (globalThis.document?.hidden || globalThis.document?.visibilityState === 'hidden') return
        sync()
      }
      const unsubscribe = typeof locale.subscribe === 'function' ? locale.subscribe(sync) : undefined
      if (typeof globalThis.window?.addEventListener === 'function') {
        globalThis.window.addEventListener('online', sync)
        globalThis.window.addEventListener('visibilitychange', onVisibilityChange)
      }
      if (typeof globalThis.document?.addEventListener === 'function') {
        globalThis.document.addEventListener('visibilitychange', onVisibilityChange)
      }
      sync()
      return () => {
        disposed = true
        unsubscribe?.()
        if (typeof globalThis.window?.removeEventListener === 'function') {
          globalThis.window.removeEventListener('online', sync)
          globalThis.window.removeEventListener('visibilitychange', onVisibilityChange)
        }
        if (typeof globalThis.document?.removeEventListener === 'function') {
          globalThis.document.removeEventListener('visibilitychange', onVisibilityChange)
        }
      }
    }, 'kode: sync active locale to local memory')
  }
  // Slot outlets already re-render on locale revisions (the renderer's
  // useLocaleRevision). Portals and other React trees opt into the same refresh.
  const kodeLocaleSubscribe = fn => kodeLocaleRuntime ? kodeLocaleRuntime.subscribe(fn) : () => {}
  const kodeLocaleRevision = () => kodeLocaleRuntime?.getSnapshot().revision ?? 0
  function useKodeLocale() {
    return useSyncExternalStore(kodeLocaleSubscribe, kodeLocaleRevision, kodeLocaleRevision)
  }
  // Rendering funnels through h = React.createElement. Translate only exact
  // dictionary keys, so protocol values, class names and user content stay put.
  // Copy the container only when something actually changes.
  function kodeTextData(value, depth = 0) {
    if (typeof value === 'string') return kodeTranslate(value)
    if (depth > 2 || !value || typeof value !== 'object' || value.$$typeof || value.nodeType) return value
    let result
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const translated = kodeTextData(value[i], depth + 1)
        if (translated !== value[i]) (result ??= value.slice())[i] = translated
      }
    } else {
      for (const [key, entry] of Object.entries(value)) {
        if (!KODE_DATA_FIELDS.has(key)) continue
        const translated = kodeTextData(entry, depth + 1)
        if (translated !== entry) (result ??= { ...value })[key] = translated
      }
    }
    return result ?? value
  }
  const kodeText = value => typeof value === 'string' ? kodeTranslate(value) : kodeTextData(value, 0)
  function kodeTextProps(props, hasChildren) {
    if (!props || typeof props !== 'object') return props
    let result
    for (const [key, value] of Object.entries(props)) {
      const display = KODE_TEXT_PROPS.has(key) || (!hasChildren && key === 'children')
      if (!display && !KODE_DATA_PROPS.has(key)) continue
      const translated = kodeTextData(value)
      if (translated !== value) (result ??= { ...props })[key] = translated
    }
    return result ?? props
  }
