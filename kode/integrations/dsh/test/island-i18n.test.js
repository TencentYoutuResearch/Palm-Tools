/** The chat-inlined Token notch shares the Client's `kode` locale namespace. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { renderDshTopFilters, renderUsageIsland } from '../packages/chat/usage-island.js'
import { readWorkbenchUi } from '../scripts/read-workbench-ui.js'
import { check, dictionaries, isUiCopy, readTable, scanChinese } from '../scripts/i18n-table.js'

const source = await readWorkbenchUi()
const bindings = await readFile(new URL('../packages/chat/workbench-ui.js', import.meta.url), 'utf8')
const table = await readTable()
const dicts = dictionaries(table)
const CJK = /[一-鿿]/u
const interpolate = (template, params) => params
  ? template.replace(/\{(\w+)\}/g, (match, name) => name in params ? String(params[name]) : match)
  : template
const translate = active => (key, params) => interpolate(dicts[active]?.[key] ?? key, params)

function find(node, predicate) {
  if (!node || typeof node !== 'object') return undefined
  if (predicate(node)) return node
  for (const child of node.children ?? []) {
    const hit = find(child, predicate)
    if (hit) return hit
  }
  return undefined
}

function findAll(node, predicate, found = []) {
  if (!node || typeof node !== 'object') return found
  if (Array.isArray(node)) {
    for (const item of node) findAll(item, predicate, found)
    return found
  }
  if (predicate(node)) found.push(node)
  for (const child of node.children ?? []) findAll(child, predicate, found)
  return found
}

/** Render the collapsed notch and its open panel with a fake React and locale. */
function islandTree(active, { subscribe = () => () => {} } = {}) {
  const state = [], effects = []
  let cursor = 0
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(v => v !== false && v != null) })
  const effect = (fn, deps) => {
    const i = cursor++, prior = state[i]
    if (!prior || !deps || deps.some((value, index) => !Object.is(value, prior.deps?.[index]))) {
      effects.push(() => { prior?.cleanup?.(); state[i] = { deps, cleanup: fn() } })
    }
  }
  const react = {
    Fragment: 'fragment', createElement: h,
    useState(initial) { const i = cursor++; if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial; return [state[i], next => { state[i] = typeof next === 'function' ? next(state[i]) : next }] },
    useRef(initial) { const i = cursor++; return state[i] ??= { current: initial } },
    useId: () => 'usage-panel', useCallback: fn => fn,
    useSyncExternalStore: (_subscribe, get) => get(),
    useEffect: effect, useLayoutEffect: effect,
  }
  const desktop = { open: true, present: true, setOpen() {}, panelRef() {}, onPanelAnimationEnd() {} }
  const locale = { t: translate(active), subscribe, revision: () => 1 }
  // The island polls with real globals; keep the harness from holding timers or
  // reaching the network after each render.
  const original = { setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval,
    setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout,
    fetch: globalThis.fetch, document: globalThis.document }
  globalThis.setInterval = () => 1
  globalThis.clearInterval = () => {}
  globalThis.setTimeout = () => 1
  globalThis.clearTimeout = () => {}
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) })
  globalThis.document = { hidden: false, querySelector: () => null, documentElement: {}, addEventListener() {}, removeEventListener() {} }
  const run = () => {
    cursor = 0
    const tree = renderUsageIsland(react, { createPortal: content => content }, {}, {
      activity: { subscribe: () => () => {}, getSnapshot: () => ({ state: 'idle', label: '全局：所有会话空闲' }) },
      appearance: { subscribe: () => () => {}, getSnapshot: () => ({ tokenIsland: true, tokenPeriod: 'today' }) },
      desktop, locale,
    })
    effects.splice(0).forEach(fn => fn())
    return tree
  }
  try {
    return run()
  } finally {
    Object.assign(globalThis, original)
  }
}

/** Geometry/state selectors must not depend on the active language. */
function structure(tree) {
  return findAll(tree, node => node.props && typeof node.props === 'object')
    .map(node => `${node.props.className ?? ''}|${Object.keys(node.props).filter(key => key === 'className' || key.startsWith('data-')).sort().join(',')}`)
}

test('the notch renders Chinese source copy in zh and translated copy in en', () => {
  const zh = islandTree('zh'), en = islandTree('en')
  const periods = tree => find(tree, node => node.props?.className === 'kode-token-periods').children.map(child => child.children[0])
  assert.deepEqual(periods(zh), ['今天', '本月', '全部', '自定义'])
  assert.deepEqual(periods(en), ['Today', 'This month', 'All', 'Custom'])
  const panel = tree => find(tree, node => node.props?.className === 'kode-token-panel')
  assert.equal(panel(zh).props['aria-label'], 'Token 用量')
  assert.equal(panel(en).props['aria-label'], 'Token usage')
  assert.match(find(zh, node => node.props?.className === 'kode-token-notch').props['aria-label'], /全局：所有会话空闲；今日 Token 用量/)
  assert.match(find(en, node => node.props?.className === 'kode-token-notch').props['aria-label'], /Global: all sessions idle; Today tokens/)
  assert.equal(find(zh, node => node.props?.className === 'kode-token-refresh').props['aria-label'], '刷新数据')
  assert.equal(find(en, node => node.props?.className === 'kode-token-refresh').props['aria-label'], 'Refresh data')
  assert.match(find(zh, node => node.props?.className === 'kode-token-info-btn').props['data-kode-hud'], /统计与额度说明/)
  assert.match(find(en, node => node.props?.className === 'kode-token-info-btn').props['data-kode-hud'], /Usage and quota notes/)
  assert.equal(find(en, node => node.props?.className === 'kode-token-close').props['title'], 'Collapse panel (Esc)')
  const displayCopy = findAll(en, node => typeof node === 'object').flatMap(node => [
    ...(typeof node.props?.['aria-label'] === 'string' ? [node.props['aria-label']] : []),
    ...(typeof node.props?.title === 'string' ? [node.props.title] : []),
    ...(node.children ?? []).filter(child => typeof child === 'string'),
  ])
  assert.ok(displayCopy.length > 10, 'the rendered island has display copy to check')
  assert.deepEqual(displayCopy.filter(text => CJK.test(text)), [], 'no Chinese copy survives in the English island')
})

test('composite island copy formats translated templates with resolved placeholders', () => {
  const en = islandTree('en'), zh = islandTree('zh')
  const notch = tree => find(tree, node => node.props?.className === 'kode-token-notch')
  assert.match(notch(en).props.title, /Global: all sessions idle · Today CLI usage on this machine and SSH devices/)
  assert.match(notch(zh).props.title, /全局：所有会话空闲 · 本机和 SSH 设备的今日 CLI 用量/)
  assert.doesNotMatch(notch(en).props['aria-label'], /\{status\}|\{period\}|\{total\}/)
  const hud = find(en, node => node.props?.className === 'kode-token-info-btn').props['data-kode-hud']
  assert.match(hud, /Usage and quota notes\n· Local subscriptions/)
  assert.doesNotMatch(hud, /\{warning\}/)
})

test('locale revision subscription and geometry survive a language switch', () => {
  assert.equal(typeof renderUsageIsland, 'function')
  assert.match(source, /useSyncExternalStore\(locale\?\.subscribe/, 'the native island tree refreshes on locale revisions')
  const en = islandTree('en'), zh = islandTree('zh')
  assert.deepEqual(structure(en), structure(zh), 'class names and data-* selectors are language-independent')
  assert.equal(find(en, node => node.props?.className === 'kode-token-notch').props['data-state'],
    find(zh, node => node.props?.className === 'kode-token-notch').props['data-state'])
  assert.equal(find(en, node => node.props?.className === 'kode-token-notch').props['aria-expanded'],
    find(zh, node => node.props?.className === 'kode-token-notch').props['aria-expanded'])
})

test('workbench bindings pass the kode locale and its revision to the island', () => {
  assert.match(bindings, /const islandLocale = kodeIslandLocale\(ctx\)/)
  assert.match(bindings, /locale\.bind\('kode'\)/)
  assert.match(bindings, /subscribe: locale\.subscribe\.bind\(locale\)/)
  assert.match(bindings, /revision: \(\) => locale\.getSnapshot\?\.\(\)\.revision \?\? 0/)
  assert.match(bindings, /inject: \(\) => \(\{[^}]*locale: islandLocale/)
  assert.match(bindings, /kodeIslandLocale\(ctx\)/)
  assert.match(source, /const KodeTokenIsland = \(\.\.\.args\) => renderUsageIsland\(/)
})

test('every island string is a kodeT key or an exact dictionary key in all languages', async () => {
  assert.deepEqual(check(table), [])
  const island = 'packages/chat/usage-island.js'
  const literals = await scanChinese()
  const islandCopy = literals.filter(entry => entry.file === island && isUiCopy(entry.text))
  assert.ok(islandCopy.length >= 70, 'the coverage walk now sees the inlined Chat source')
  const languages = table.$languages.filter(language => language !== table.$source)
  for (const entry of islandCopy) {
    const row = table.messages[entry.text]
    assert.ok(row, `${island}:${entry.line} "${entry.text}" has no dictionary row`)
    for (const language of languages) assert.ok(row[language], `${island}:${entry.line} "${entry.text}" has no ${language} translation`)
  }
  const explicit = [...source.matchAll(/\bkodeT\('([^']+)'/g)].map(match => match[1])
  assert.ok(explicit.length >= 70, 'composite island copy goes through kodeT')
  for (const key of explicit) {
    const row = table.messages[key]
    assert.ok(row, `kodeT("${key}") has no dictionary row`)
    for (const language of languages) assert.ok(row[language], `"${key}" has no ${language} translation`)
    assert.ok(!CJK.test(row.en), `"${key}" English copy still contains Chinese`)
  }
})

test('the select-all toggle copy added on main is localized in both states', () => {
  // islandTree installs the language into the module-level translator.
  islandTree('en')
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(v => v !== false && v != null) })
  const groups = [{ key: 'codex', label: 'Codex', color: '#fff', total_tokens: 1, input_tokens: 1, output_tokens: 0, cached_tokens: 0 }]
  const tree = selected => renderDshTopFilters(h, groups, 1, 'backend', selected,
    () => {}, () => {}, value => String(value), null)
  const button = selected => find(tree(selected), node => node.props?.className === 'kode-token-select-all')
  const all = button(null), none = button([])
  assert.equal(all.props['aria-label'], 'Deselect all')
  assert.equal(all.props['data-kode-hud'], 'Clear every filter in the current dimension')
  assert.equal(all.children.at(-1), 'Deselect all')
  assert.equal(none.props['aria-label'], 'Select all')
  assert.equal(none.props['data-kode-hud'], 'Select every filter in the current dimension')
  assert.equal(find(tree([]), node => node.props?.className === 'kode-token-filters').props['aria-label'],
    'Choose Agent; multiple selection supported')
})
