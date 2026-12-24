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
  function installKodeLocale(ctx) {
    const locale = ctx.locale
    if (!locale || !kodeDictionaries) return
    for (const [id, dict] of Object.entries(kodeDictionaries)) {
      ctx.effect(() => locale.register(KODE_LOCALE_NS, id, dict), `kode: ${id} dictionary`)
    }
    kodeTranslate = locale.bind(KODE_LOCALE_NS)
    kodeLocaleRuntime = locale
    ctx.effect(() => {
      let lastSynced = ''
      let disposed = false
      const sync = () => {
        if (disposed || typeof fetch !== 'function') return
        const next = normalizeKodeLocale(locale.getSnapshot?.()?.active)
        if (!next || next === lastSynced) return
        lastSynced = next
        // Always post directly to the local host's `/api/kode/memory` — never
        // route through a remote SSH host's `/api/kode/transport/<host>`.
        try {
          Promise.resolve(fetch('/api/kode/memory', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'locale', locale: next }),
          })).catch(() => {})
        } catch {}
      }
      const unsubscribe = typeof locale.subscribe === 'function' ? locale.subscribe(sync) : undefined
      sync()
      return () => {
        disposed = true
        unsubscribe?.()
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
