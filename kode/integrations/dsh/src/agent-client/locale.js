  // Client UI copy rides the DSH locale service. locale/messages.json is the
  // single source of truth; scripts/build-agent-client.js injects the language
  // dictionaries at /* @localeTable */ below. Dictionary keys are the Chinese
  // source strings, so a missing language resolves to readable Chinese rather
  // than a synthetic key, and adding a language only adds a column to the table.
  const KODE_LOCALE_NS = 'kode'
  const kodeDictionaries = /* @localeTable */ null
  const KODE_TEXT_PROPS = ['title', 'aria-label', 'placeholder', 'label', 'alt']
  const KODE_TEXT_PROPS_CHILDREN = [...KODE_TEXT_PROPS, 'children']
  let kodeTranslate = key => key, kodeLocaleRuntime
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
  // Rendering already funnels through h = React.createElement. Translate only
  // display-shaped strings that are exact dictionary keys; protocol values,
  // class names and user content keep their original text.
  const kodeText = value => typeof value === 'string' ? kodeTranslate(value) : kodeTextArray(value)
  function kodeTextArray(value) {
    if (!Array.isArray(value)) return value
    let result
    for (let i = 0; i < value.length; i++) {
      const translated = kodeText(value[i])
      if (translated !== value[i]) (result ??= value.slice())[i] = translated
    }
    return result ?? value
  }
  function kodeTextProps(props, hasChildren) {
    if (!props || typeof props !== 'object') return props
    let result
    for (const key of hasChildren ? KODE_TEXT_PROPS : KODE_TEXT_PROPS_CHILDREN) {
      const value = props[key]
      if (typeof value !== 'string') continue
      const translated = kodeTranslate(value)
      if (translated !== value) (result ??= { ...props })[key] = translated
    }
    if (!hasChildren && Array.isArray(props.children)) {
      const translated = kodeTextArray(props.children)
      if (translated !== props.children) (result ??= { ...props }).children = translated
    }
    return result ?? props
  }
