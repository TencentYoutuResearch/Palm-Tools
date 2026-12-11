// The model chosen for one conversation or one Agent survives a cold start even
// when the Host has not published that conversation's projection yet. #138 made
// the first view partial and stopped the directory from polling a complete
// catalog: the first (default) selection could then stay on screen forever.
// This is a small owner-local journal, read synchronously per directory store;
// it never starts a request, a CLI probe or a session resume. The Host's own
// authoritative selection always replaces it.
// This section is inlined into a classic script combo, outside the module
// factory. `var` keeps a second evaluation (HMR / plugin update) from throwing
// "Can't create duplicate variable"; lexical `const` does not allow that.
var KODE_MODEL_SELECTION_KEY = 'kode.model-selection:v1', KODE_MODEL_SELECTION_LIMIT = 256
var kodeModelSelectionLoaded = false, kodeModelSelectionRows = {}, kodeModelSelectionListener = kodeModelSelectionListener || null
function kodeModelSelectionStorage() { try { return globalThis.localStorage } catch { return undefined } }
function kodeSelectionFreshRows(storage) {
  try {
    const parsed = JSON.parse(storage?.getItem(KODE_MODEL_SELECTION_KEY) ?? '{}')
    kodeModelSelectionRows = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch { kodeModelSelectionRows = {} }
  kodeModelSelectionLoaded = true
  return kodeModelSelectionRows
}
function kodeModelSelectionMap(storage = kodeModelSelectionStorage()) {
  return kodeModelSelectionLoaded ? kodeModelSelectionRows : kodeSelectionFreshRows(storage)
}
// Another owner view (or a second tab) may have chosen a model since our first
// read. Never write back a stale cached journal; just invalidate the fast read.
if (typeof globalThis.addEventListener === 'function' && !kodeModelSelectionListener) {
  kodeModelSelectionListener = event => { if (!event.key || event.key === KODE_MODEL_SELECTION_KEY) kodeModelSelectionLoaded = false }
  globalThis.addEventListener('storage', kodeModelSelectionListener)
}
function kodeSelectionRoute(selection) {
  return selection && typeof selection.provider === 'string' && selection.provider.startsWith('kode-agent-')
    && typeof selection.model === 'string' && selection.model && selection.model.length <= 256
    && selection.model !== 'default' ? selection : null
}
function kodeSelectionEntry(selection) {
  const route = kodeSelectionRoute(selection)
  if (!route) return null
  return {
    provider: route.provider, model: route.model,
    ...(typeof route.reasoningEffort === 'string' && route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}),
    ...(typeof route.fast === 'boolean' ? { fast: route.fast } : {}),
    at: Date.now(),
  }
}
function kodeSelectionKey(host, kind, id) { return `${host ?? 'local'}:${kind}:${id}` }
/** A conversation's own choice wins; otherwise inherit the last model used
 *  with that Agent, never another Agent's or another Host's. */
function readKodeModelSelection(host, sessionId, profileId, storage = kodeModelSelectionStorage()) {
  const rows = kodeModelSelectionMap(storage)
  const keys = []
  if (sessionId) keys.push(kodeSelectionKey(host, 'session', sessionId))
  if (profileId) keys.push(kodeSelectionKey(host, 'profile', profileId))
  for (const key of keys) {
    const row = kodeSelectionEntry(rows[key])
    if (row && (!profileId || row.provider === `kode-agent-${profileId}`)) return row
  }
  return null
}
function forgetKodeModelSelection(host, sessionId, storage = kodeModelSelectionStorage()) {
  if (!sessionId || !storage) return
  try {
    const rows = kodeSelectionFreshRows(storage)
    delete rows[kodeSelectionKey(host, 'session', sessionId)]
    storage.setItem(KODE_MODEL_SELECTION_KEY, JSON.stringify(rows))
  } catch { /* A disabled or full storage must never block the composer. */ }
}
function saveKodeModelSelection(host, sessionId, profileId, selection, storage = kodeModelSelectionStorage()) {
  const row = kodeSelectionEntry(selection)
  if (!row || !storage || (!sessionId && !profileId)) return
  try {
    const rows = kodeSelectionFreshRows(storage)
    if (sessionId) rows[kodeSelectionKey(host, 'session', sessionId)] = row
    if (profileId && (!sessionId || row.provider === `kode-agent-${profileId}`)) rows[kodeSelectionKey(host, 'profile', profileId)] = row
    const keys = Object.keys(rows)
    if (keys.length > KODE_MODEL_SELECTION_LIMIT) {
      keys.sort((a, b) => (rows[a]?.at ?? 0) - (rows[b]?.at ?? 0))
      for (const key of keys.slice(0, keys.length - KODE_MODEL_SELECTION_LIMIT)) delete rows[key]
    }
    storage.setItem(KODE_MODEL_SELECTION_KEY, JSON.stringify(rows))
  } catch { /* A disabled or full storage must never block the composer. */ }
}
