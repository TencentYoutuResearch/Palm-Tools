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
  function installKodeLocale(ctx) {
    const locale = ctx.locale
    if (!locale || !kodeDictionaries) return
    for (const [id, dict] of Object.entries(kodeDictionaries)) {
      ctx.effect(() => locale.register(KODE_LOCALE_NS, id, dict), `kode: ${id} dictionary`)
    }
    kodeTranslate = locale.bind(KODE_LOCALE_NS)
    kodeLocaleRuntime = locale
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
