import { readSection } from '../scripts/client-section.js'
/** Shared memory settings: flat card geometry, kept switch states and the untouched digest popover frame. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { readAgentClientSource } from '../scripts/build-agent-client.js'
import { dictionaries, readTable } from '../scripts/i18n-table.js'
import { headlessArgs, resolveChrome } from './headless-chrome.js'

const source = await readAgentClientSource()
const read = name => readFileSync(new URL(`../src/agent-client/${name}`, import.meta.url), 'utf8')
const stylesSrc = readSection('styles.js'), graphStylesSrc = read('memory-graph-styles.js')
const hostSettingsSrc = read('host-settings.js'), memoryPageSrc = read('memory-page.js'), agentControlsSrc = read('agent-controls.js')
// Extracted components run outside the factory; mirror the zh identity lookup.
const kodeT = (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => n in params ? String(params[n]) : m) : key

function slice(text, from, to) {
  const start = text.indexOf(from), end = text.indexOf(to, start)
  assert.ok(start >= 0 && end > start, `source still contains ${from} … ${to}`)
  return text.slice(start, end)
}

/** Orders the installed DSH shell packages give their own settings sections; null when none are installed. */
function shellSectionOrders() {
  const root = new URL('../node_modules/@deepseek-ai/', import.meta.url)
  if (!existsSync(root)) return null
  const orders = new Map()
  for (const name of readdirSync(root)) {
    const file = new URL(`${name}/src/client/index.ts`, root)
    if (!existsSync(file)) continue
    for (const match of readFileSync(file, 'utf8').matchAll(/name:\s*['"]settings\.section['"],?\s*(?:id:\s*([^,\n]+),)?\s*order:\s*(-?\d+)/g)) {
      orders.set(String(match[1] ?? name).trim().replace(/^['"]|['"]$/g, ''), Number(match[2]))
    }
  }
  return orders.size ? orders : null
}

test('settings navigation: six Kode rows with whole-number orders aligned to IA V2 groups, and Worktree aliases merge into Sessions & Worktrees', t => {
  const scope = {
    h: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    React: { Fragment: 'fragment' }, kodeT,
    IconShieldOutlineMedium: 'shield', IconAgentPresetOutlineMedium: 'agent-preset', IconHubOutlineMedium: 'hub', IconBranchOutlineMedium: 'branch',
    IconNewChatOutlineMedium: 'new-chat', IconSparkleMedium: 'sparkle', memoryIcon: size => ({ type: 'svg', props: { width: size, height: size }, children: [] }),
  }
  vm.createContext(scope)
  vm.runInContext(slice(source, '  const settingsSections =', '  function DefaultModelSettings(') + '\nglobalThis.parts = { kodeSettingsSections, settingsSections, resolveSettingsSection, resolveExternalSettingsSection }', scope)

  const rows = scope.parts.kodeSettingsSections
  assert.deepEqual(Array.from(rows, row => [row.id, row.section, row.order, row.label]), [
    ['kode-personalization', 'personalization', 1, '个性化'],
    ['kode-account', 'account', 2, '设备与账号'],
    ['kode-agents', 'agents', 3, 'Agent 与模型'],
    ['kode-collab', 'collab', 4, '委派'],
    ['kode-memory', 'memory', 5, '记忆'],
    ['kode-sessions', 'sessions', 6, '会话与 Worktree'],
  ])
  const orders = Array.from(rows, row => row.order)
  for (const order of orders) assert.ok(Number.isInteger(order), `order ${order} is a whole number`)
  assert.deepEqual([...orders].sort((a, b) => a - b), orders, 'rows are listed in ascending order')
  assert.equal(new Set(orders).size, orders.length, 'no two Kode rows share an order')
  // The page heading of each row comes from the same table the section component looks its title up in.
  assert.deepEqual(Array.from(scope.parts.settingsSections, ([section]) => section), Array.from(rows, row => row.section))
  for (const row of rows) assert.equal(scope.parts.resolveSettingsSection(row.section), row.section, `${row.section} is its own section`)
  assert.equal(scope.parts.resolveSettingsSection('kode-worktrees'), 'sessions', 'worktrees merge into sessions')
  assert.equal(scope.parts.resolveSettingsSection('worktree'), 'sessions', 'singular worktree alias merges into sessions')
  assert.equal(scope.parts.resolveSettingsSection('kode-memory'), 'memory', 'memory stays its own section')
  // Older links keep resolving: the former combined page, worktree aliases, and notifications moved to general.
  for (const [input, expected] of [
    ['kode-integrations', 'kode-collab'], ['kode-delegation', 'kode-collab'], ['kode-messaging', 'kode-collab'],
    ['kode-worktrees', 'kode-sessions'], ['kode-worktree', 'kode-sessions'], ['kode-memory', 'kode-memory'], ['kode-digest', 'kode-memory'],
    ['notifications', 'general'], ['kode-notifications', 'general'],
  ]) assert.equal(scope.parts.resolveExternalSettingsSection(input), expected, `resolveExternalSettingsSection(${input})`)

  // The shell sorts every settings.section by order alone, so a Kode row that reused a shell
  // order would land next to it in registration order. Check against the shell when it is installed.
  const shell = shellSectionOrders()
  if (!shell) t.diagnostic('node_modules/@deepseek-ai is not installed; shell section orders not compared')
  else {
    t.diagnostic(`shell section orders: ${JSON.stringify([...shell])}`)
    for (const [id, order] of shell) assert.ok(!orders.includes(order), `kode order ${order} collides with shell section ${id}`)
  }
})

function findAll(node, pred, out = []) {
  if (Array.isArray(node)) { for (const item of node) findAll(item, pred, out) } else if (node && typeof node === 'object') {
    if (pred(node)) out.push(node)
    if (Array.isArray(node.children)) findAll(node.children, pred, out)
  }
  return out
}

test('the copy of the split sections, and the account device heading, reads in every interface language', async () => {
  const table = await readTable(), english = dictionaries(table).en
  for (const [key, text] of [
    ['关联设备', 'Linked devices'], ['打开 Worktree 管理 ↗', 'Open Worktree management ↗'], ['打开共享记忆 ↗', 'Open shared memory ↗'],
    ['会话通信', 'Session messaging'], ['共享记忆', 'Shared memory'],
  ]) {
    assert.ok(table.messages[key], `${key} has a dictionary row`)
    assert.equal(english[key], text, `${key} in English`)
    for (const language of table.$languages.filter(language => language !== table.$source)) assert.ok(table.messages[key][language], `${key} has ${language}`)
  }
  const expectedNavCopy = {
    '设备与账号': { en: 'Devices', de: 'Geräte', fr: 'Appareils', es: 'Dispositivos', pt: 'Dispositivos', ru: 'Устройства', ja: 'デバイス' },
    'Agent 与模型': { en: 'Agents', de: 'Agents', fr: 'Agents', es: 'Agentes', pt: 'Agentes', ru: 'Агенты', ja: 'Agent' },
    '委派': { en: 'Delegation', de: 'Delegation', fr: 'Délégation', es: 'Delegación', pt: 'Delegação', ru: 'Делегирование', ja: '委任' },
    '记忆': { en: 'Memory', de: 'Speicher', fr: 'Mémoire', es: 'Memoria', pt: 'Memória', ru: 'Память', ja: 'メモリ' },
    '会话（设置导航）': { en: 'Sessions', de: 'Sitzungen', fr: 'Sessions', es: 'Sesiones', pt: 'Sessões', ru: 'Сессии', ja: 'セッション' },
    '个性化': { en: 'Personalization', de: 'Personalisierung', fr: 'Personnalisation', es: 'Personalización', pt: 'Personalização', ru: 'Персонализация', ja: 'パーソナライズ' },
  }
  for (const [key, langs] of Object.entries(expectedNavCopy)) {
    assert.deepEqual(table.messages[key], langs, `8-language nav label for ${key}`)
  }
  // Shared dictionary key "会话" stays singular for single-session buttons and tags (bot-board, session-panel).
  assert.deepEqual(table.messages['会话'], {
    en: 'Session',
    de: 'Sitzung',
    fr: 'Session',
    es: 'Sesión',
    pt: 'Sessão',
    ru: 'Сессия',
    ja: 'セッション',
  })
  // A heading is translated only when the dictionary has its row: the account device heading used to be bare Chinese in English.
  const account = read('account-devices.js')
  assert.equal(account.split("kodeT('关联设备')").length - 1, 2, 'both Linked device headings go through kodeT')
  assert.equal(account.match(/(?<!kodeT\()'关联设备'/g), null, 'no bare Linked device heading remains')
})

class MockLocaleRuntime {
  constructor(activeLocale) {
    this.listeners = new Set()
    this.active = activeLocale
    this.revision = 0
  }
  subscribe(fn) {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }
  getSnapshot() {
    return { active: this.active, revision: this.revision }
  }
  setLocale(next) {
    this.active = next
    this.revision++
    for (const fn of this.listeners) fn()
  }
}

class MockLocaleSyncStore {
  constructor(initial) {
    this.listeners = new Set()
    this.snapshot = initial
  }
  subscribe(fn) {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }
  getSnapshot() {
    return this.snapshot
  }
  publish(patch, bumpRevision = false) {
    this.snapshot = {
      ...this.snapshot,
      ...patch,
      ...(bumpRevision ? { revision: (this.snapshot?.revision ?? 0) + 1 } : {}),
    }
    for (const fn of this.listeners) fn()
  }
}

/** Renders the shared memory card with the real DigestSettings, in the state a test selects. */
function memorySettingsHarness({ settings, digest, activeLocale, syncState, stateOverrides = {}, onGetDigest, onPost, keepSubscribed = false } = {}) {
  const states = new Map()
  const requests = []
  const storeSubscriptions = []
  const localeRuntime = activeLocale === undefined ? undefined : new MockLocaleRuntime(activeLocale)
  const localeSyncStore = syncState ? new MockLocaleSyncStore({
    revision: 0,
    desired: '',
    synced: '',
    inFlight: false,
    unsupported: false,
    kode_locale: null,
    effective_content_locale: null,
    ...syncState,
  }) : null
  let cursor = 0
  const scope = {
    h: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    React: { Fragment: 'fragment' }, kodeT,
    Button: 'Button',
    Switch: 'Switch',
    Menu: 'Menu',
    Input: 'Input',
    IconCloseOutlineRegular: 'close',
    IconSearchOutlineRegular: 'search',
    BotSegmentedChoice: 'BotSegmentedChoice',
    BOT_MEMORY_MODES: [{ value: null }, { value: true }, { value: false }],
    useSyncExternalStore: (subscribe, get, getServer) => {
      let notified = 0
      const unsubscribe = subscribe(() => { notified++ })
      storeSubscriptions.push({
        subscribe,
        get,
        getServer,
        unsubscribe,
        get notified() { return notified },
      })
      if (!keepSubscribed && typeof unsubscribe === 'function') unsubscribe()
      if (typeof getServer === 'function') getServer()
      return get()
    },
    useRef: value => ({ current: value }),
    useEffect: effect => effect(), setInterval: () => 0, clearInterval() {}, document: { hidden: false, addEventListener() {}, removeEventListener() {} },
    useState: initial => {
      const index = cursor++
      if (!states.has(index)) states.set(index, index in stateOverrides ? stateOverrides[index] : typeof initial === 'function' ? initial() : initial)
      return [states.get(index), next => states.set(index, typeof next === 'function' ? next(states.get(index)) : next)]
    },
    useIntegrationSettings: () => ({ data: settings ? { settings } : null, busy: false, error: '', update() {}, recoveryNeeded: false }),
    fetchHost: async (url, init, host) => {
      requests.push({ url, init, host })
      if (init?.method === 'POST') {
        const body = JSON.parse(init.body)
        const reply = onPost ? await onPost(body, host) : { ...digest, ...body.config }
        return { ok: true, status: 200, json: async () => reply }
      }
      if (String(url).includes('view=auto-digest')) {
        const reply = onGetDigest ? await onGetDigest(host, requests.length) : digest
        return { ok: true, status: 200, json: async () => reply }
      }
      return { ok: true, status: 200, json: async () => ({}) }
    },
    parseHostJson: res => res.json(),
    ...(localeRuntime === undefined ? {} : { kodeLocaleRuntime: localeRuntime }),
    ...(localeSyncStore === null ? {} : { kodeLocaleSyncStore: localeSyncStore }),
    useMemorySummary: () => ({ data: { stats: { pending: 2 } } }), openMemoryPage() {},
    IconChevronDownOutlineRegular: 'chevron', IconSkillOutlineRegular: 'skill', IconClockOutlineRegular: 'clock', IconBranchOutlineRegular: 'branch', IconLinkOutlineRegular: 'link',
    navIcon: (size, ...paths) => ({ type: 'svg', props: { width: size, height: size }, children: paths }), sidebarIconSize: 16,
  }
  vm.runInNewContext([
    slice(agentControlsSrc, '  function Failure(', '  function DshModeControl('),
    // useIntegrationSettings itself is left out: the scope's stand-in supplies the host's settings.
    slice(hostSettingsSrc, '  function SettingsTitle(', '  function useIntegrationSettings('),
    slice(hostSettingsSrc, '  function ServiceRecovery(', '  function MobilePairingInvite('),
    slice(memoryPageSrc, '  async function memoryCall(', '  let memorySnapshot'),
    slice(memoryPageSrc, '  const memoryIcon =', '  function MemoryPendingBadge('),
    slice(memoryPageSrc, '  function DigestSettings(', '  function KodeMemoryPage('),
    'globalThis.parts = { SharedMemorySettingsBody, DigestSettings }',
  ].join('\n'), scope)
  const expand = node => {
    if (Array.isArray(node)) return node.map(expand)
    if (!node || typeof node !== 'object') return node
    if (typeof node.type === 'function') return expand(node.type({ ...node.props, children: node.children }))
    return { ...node, children: Array.isArray(node.children) ? node.children.map(expand) : node.children }
  }
  return {
    requests,
    storeSubscriptions,
    localeRuntime,
    localeSyncStore,
    setLocale(next) {
      localeRuntime?.setLocale(next)
    },
    publishSync(patch, bumpRevision = false) {
      localeSyncStore?.publish(patch, bumpRevision)
    },
    renderDigestOnce(props = {}) {
      cursor = 0
      return expand(scope.parts.DigestSettings({ host: 'local', ...props }))
    },
    // The first render reads the digest config; the second renders it.
    async render(props = {}) {
      cursor = 0
      expand(scope.parts.SharedMemorySettingsBody({ host: 'local', ...props }))
      await new Promise(resolve => setTimeout(resolve, 0))
      cursor = 0
      return expand(scope.parts.SharedMemorySettingsBody({ host: 'local', ...props }))
    },
    async renderDigest(props = {}) {
      cursor = 0
      expand(scope.parts.DigestSettings({ host: 'local', ...props }))
      await new Promise(resolve => setTimeout(resolve, 0))
      cursor = 0
      return expand(scope.parts.DigestSettings({ host: 'local', ...props }))
    },
    async popover() {
      cursor = 0
      expand(scope.parts.DigestSettings({ host: 'local', variant: 'popover' }))
      await new Promise(resolve => setTimeout(resolve, 0))
      cursor = 0
      return expand(scope.parts.DigestSettings({ host: 'local', variant: 'popover' }))
    },
  }
}

const escapeHtml = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
/** The expanded tree as HTML, with plain stand-ins for the DSH Button primitive. */
function markup(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (Array.isArray(node)) return node.map(markup).join('')
  if (typeof node !== 'object') return escapeHtml(node)
  const props = node.props ?? {}, children = (node.children ?? []).map(markup).join('')
  if (node.type === 'Button') return `<button type="button" class="ui-button" data-variant="${escapeHtml(props.variant ?? 'primary')}">${children}</button>`
  if (node.type === 'Switch') return `<button type="button" role="switch" aria-checked="${Boolean(props.checked)}" aria-label="${escapeHtml(props.label ?? '')}"${props.disabled ? ' disabled' : ''} style="width:36px;height:20px;flex:none;padding:0;border:0;border-radius:999px"><span></span></button>`
  if (node.type === 'Menu') return markup(props.anchor)
  if (node.type === 'fragment') return children
  if (typeof node.type !== 'string') return children
  // React writes data-*/aria-* booleans as "true"/"false" and other booleans as their bare presence.
  const attributes = Object.entries(props).filter(([key, value]) => value != null && (value !== false || /^aria-/.test(key)) && /^(?:className|id|role|type|title|value|width|height|disabled|checked|tabIndex|htmlFor|aria-.*|data-.*)$/.test(key))
    .map(([key, value]) => ` ${key === 'className' ? 'class' : key}="${escapeHtml(value === true ? /^(?:aria-|data-)/.test(key) ? 'true' : '' : value)}"`).join('')
  const style = props.style && typeof props.style === 'object' ? ` style="${Object.entries(props.style).map(([key, value]) => `${key}:${value}`).join(';')}"` : ''
  return ['input', 'img', 'br', 'hr'].includes(node.type) ? `<${node.type}${attributes}${style}>` : `<${node.type}${attributes}${style}>${children}</${node.type}>`
}

/** The CSS the running client injects for the settings page and the digest block. */
function runtimeCss(styles = stylesSrc, graphStyles = graphStylesSrc) {
  const chunks = []
  const styleNode = { textContent: '', remove() {} }
  const sandbox = { document: { createElement: () => styleNode, head: { append() {} } }, ctx: { effect() {} }, sidebarIconSize: 16, automationMask: '', pluginMask: '' }
  for (const text of [styles, graphStyles]) {
    vm.runInNewContext(text, sandbox)
    chunks.push(styleNode.textContent)
  }
  return chunks.join('\n')
}

/** The same two style modules as the base branch has them, for a before/after comparison; null without the history. */
function baseRuntimeCss() {
  const root = new URL('../../../../', import.meta.url)
  const git = args => execFileSync('git', ['-C', root.pathname, ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })
  const ref = ['github/main', 'main', 'origin/main'].find(candidate => { try { return Boolean(git(['rev-parse', '--verify', '--quiet', candidate]).trim()) } catch { return false } })
  if (!ref) return null
  const readAtRef = file => git(['show', `${ref}:kode/integrations/dsh/src/agent-client/${file}`])
  try {
    return runtimeCss(readSection('styles.js', readAtRef), readSection('memory-graph-styles.js', readAtRef))
  } catch { return null }
}

const DIGEST_ON = { enabled: true, on_child_report: true, idle_minutes: 10, max_daily_proposals: 4, bot_overrides: {} }
const DIGEST_OFF = { ...DIGEST_ON, enabled: false }
const MEMORY_ON = { memory_enabled: true, messaging_enabled: true }

test('DigestSettings preserves prototype method `this` on class-based locale stores and keeps stable store callbacks across surfaces', async () => {
  const syncState = {
    revision: 1,
    desired: 'zh',
    synced: 'zh',
    inFlight: false,
    kode_locale: 'zh',
    effective_content_locale: 'zh',
  }

  // Exercise all three affected entry points (Settings panel, Memory page popover, Partner Memory tab)
  // against class prototype `.subscribe` / `.getSnapshot` implementations that access `this.listeners`.
  const h = memorySettingsHarness({
    settings: MEMORY_ON,
    digest: { ...DIGEST_ON, content_language: null, kode_locale: 'zh', effective_content_locale: 'zh' },
    activeLocale: 'zh',
    syncState,
    keepSubscribed: true,
  })

  await h.render()
  assert.equal(h.storeSubscriptions.length, 4, 'two renders x two readStore calls')
  assert.equal(h.localeRuntime.listeners.size, 2)
  assert.equal(h.localeSyncStore.listeners.size, 2)

  // Stable module-level wrapper references prevent useSyncExternalStore from tearing down and resubscribing every render.
  const [firstRuntimeSub, firstSyncSub, secondRuntimeSub, secondSyncSub] = h.storeSubscriptions
  assert.equal(firstRuntimeSub.subscribe, secondRuntimeSub.subscribe)
  assert.equal(firstRuntimeSub.get, secondRuntimeSub.get)
  assert.equal(firstRuntimeSub.getServer, secondRuntimeSub.getServer)
  assert.equal(firstSyncSub.subscribe, secondSyncSub.subscribe)
  assert.equal(firstSyncSub.get, secondSyncSub.get)
  assert.equal(firstSyncSub.getServer, secondSyncSub.getServer)

  // Notifications reach registered listeners and unsubscribing cleans up `this.listeners`.
  h.setLocale('en')
  h.publishSync({ desired: 'en', synced: 'en', kode_locale: 'en', effective_content_locale: 'en' }, true)
  assert.equal(firstRuntimeSub.notified, 1)
  assert.equal(firstSyncSub.notified, 1)
  for (const sub of h.storeSubscriptions) sub.unsubscribe()
  assert.equal(h.localeRuntime.listeners.size, 0)
  assert.equal(h.localeSyncStore.listeners.size, 0)

  // Shared memory page digest popover and partner profile memory row render without losing `this`.
  const popoverHarness = memorySettingsHarness({
    settings: MEMORY_ON,
    digest: DIGEST_ON,
    activeLocale: 'en',
    syncState,
    stateOverrides: { 3: true },
  })
  const popoverTree = await popoverHarness.popover()
  assert.equal(findAll(popoverTree, node => node.props?.id === 'kode-digest-popover').length, 1)

  const partnerHarness = memorySettingsHarness({
    digest: DIGEST_ON,
    activeLocale: 'en',
    syncState,
  })
  const partnerRow = await partnerHarness.renderDigest({ botId: 'partner-1' })
  assert.match(partnerRow.props.className, /kode-bot-memory-row/)

  // Class-based kodeLocaleSyncStore alone (without kodeLocaleRuntime) also preserves `this`.
  const syncOnlyHarness = memorySettingsHarness({
    digest: DIGEST_ON,
    syncState,
  })
  await syncOnlyHarness.renderDigest()
  assert.equal(syncOnlyHarness.localeSyncStore.listeners.size, 0)
})

test('digest language option displays resolved Kode locale with safe fallbacks and save() strips read-only fields', async () => {
  const languageSelect = tree => findAll(tree, node => node.type === 'Menu').at(-1)
  const optionLabel = (select, value) => select.props.items.find(item => item.id === value)?.label

  // 1. Default follow option displays effective_content_locale including non-hardcoded tags like zh / zh-Hans.
  for (const [locale, expected] of [
    ['zh', '跟随 Kode 语言（当前：中文）'],
    ['zh-Hans', '跟随 Kode 语言（当前：简体中文）'],
    ['en', '跟随 Kode 语言（当前：English）'],
  ]) {
    const h = memorySettingsHarness({ digest: { ...DIGEST_ON, content_language: null, effective_content_locale: locale, kode_locale: locale } })
    const select = languageSelect(await h.renderDigest())
    assert.equal(select.props.selectedId, '')
    assert.equal(optionLabel(select, ''), expected)
  }

  // 2. Fallback chain: effective_content_locale -> kode_locale -> activeLocale -> plain label.
  const fromKodeLocale = languageSelect(await memorySettingsHarness({ digest: { ...DIGEST_ON, content_language: null, kode_locale: 'ja' } }).renderDigest())
  assert.equal(optionLabel(fromKodeLocale, ''), '跟随 Kode 语言（当前：日本語）')

  const fromActiveLocale = languageSelect(await memorySettingsHarness({ digest: { ...DIGEST_ON, content_language: null }, activeLocale: 'fr' }).renderDigest())
  assert.equal(optionLabel(fromActiveLocale, ''), '跟随 Kode 语言（当前：français）')

  const noLocale = languageSelect(await memorySettingsHarness({ digest: { ...DIGEST_ON, content_language: null } }).renderDigest())
  assert.equal(optionLabel(noLocale, ''), '跟随 Kode 语言')

  // Invalid locale strings never throw in Intl.DisplayNames and fall back gracefully.
  const malformedFollow = languageSelect(await memorySettingsHarness({
    digest: { ...DIGEST_ON, content_language: null, effective_content_locale: 'invalid!!!', kode_locale: 'bad/tag' },
    activeLocale: '123',
  }).renderDigest())
  assert.equal(optionLabel(malformedFollow, ''), '跟随 Kode 语言')

  // 3. Explicit content_language override keeps selected option and still shows Kode's language on the follow option.
  const overridden = languageSelect(await memorySettingsHarness({
    digest: { ...DIGEST_ON, content_language: 'zh-Hans', effective_content_locale: 'zh-Hans', kode_locale: 'ja' },
    activeLocale: 'en',
  }).renderDigest())
  assert.equal(overridden.props.selectedId, 'zh-Hans')
  assert.equal(optionLabel(overridden, 'zh-Hans'), '简体中文')
  assert.equal(optionLabel(overridden, ''), '跟随 Kode 语言（当前：日本語）')

  // Invalid explicit content_language falls back to raw value without throwing.
  const malformedExplicit = languageSelect(await memorySettingsHarness({
    digest: { ...DIGEST_ON, content_language: 'bad!!!', effective_content_locale: 'bad!!!', kode_locale: 'zh' },
  }).renderDigest())
  assert.equal(malformedExplicit.props.selectedId, 'bad!!!')
  assert.equal(optionLabel(malformedExplicit, 'bad!!!'), 'bad!!!')
  assert.equal(optionLabel(malformedExplicit, ''), '跟随 Kode 语言（当前：中文）')

  // 4. save() sends ONLY the writable whitelist fields and strips read-only effective_content_locale / kode_locale / unknown keys.
  const allowedFields = new Set(['enabled', 'on_child_report', 'backends', 'bot_overrides', 'max_daily_proposals', 'idle_minutes', 'content_language'])
  const saveHarness = memorySettingsHarness({
    digest: {
      ...DIGEST_ON,
      content_language: null,
      effective_content_locale: 'zh',
      kode_locale: 'zh',
      extra_readonly: 'must-not-be-sent',
    },
  })
  const tree = await saveHarness.renderDigest({ host: 'ssh-dev' })
  const select = languageSelect(tree)
  await select.props.onSelect('ja')
  const masterSwitch = findAll(tree, node => node.type === 'Switch')[0]
  await masterSwitch.props.onChange(false)
  await select.props.onSelect('')

  const posts = saveHarness.requests.filter(req => req.init?.method === 'POST')
  assert.equal(posts.length, 3)
  for (const post of posts) {
    assert.equal(post.host, 'ssh-dev')
    const body = JSON.parse(post.init.body)
    assert.equal(body.action, 'auto-digest')
    assert.ok(!('effective_content_locale' in body.config), 'effective_content_locale must be stripped')
    assert.ok(!('kode_locale' in body.config), 'kode_locale must be stripped')
    assert.ok(!('extra_readonly' in body.config), 'unknown read-only fields must be stripped')
    for (const key of Object.keys(body.config)) {
      assert.ok(allowedFields.has(key), `unexpected field ${key}`)
    }
  }
  assert.equal(JSON.parse(posts[0].init.body).config.content_language, 'ja')
  assert.equal(JSON.parse(posts[1].init.body).config.enabled, false)
  assert.equal(JSON.parse(posts[2].init.body).config.content_language, null)
})

test('digest follow language updates immediately on locale switch and prevents stale pre-POST GET bounce-back', async () => {
  const flush = () => new Promise(resolve => setTimeout(resolve, 0))
  const deferred = () => {
    let resolve
    const promise = new Promise(res => { resolve = res })
    return { promise, resolve }
  }
  const followLabel = tree => {
    const select = findAll(tree, node => node.type === 'Menu').at(-1)
    return select.props.items.find(item => item.id === '')?.label
  }

  // 1. Mounted component: switch zh-CN -> en where GET resolves BEFORE POST completes,
  // then switch en -> ja where slow GET #2 resolves AFTER POST + GET #3.
  const getQueue = [
    Promise.resolve({ ...DIGEST_ON, content_language: null, kode_locale: 'zh-CN', effective_content_locale: 'zh-CN' }),
  ]
  const earlyStaleGet = deferred()
  const postSyncedEnGet = deferred()
  const slowStaleEnGet = deferred()
  const postSyncedJaGet = deferred()
  getQueue.push(earlyStaleGet.promise, postSyncedEnGet.promise, slowStaleEnGet.promise, postSyncedJaGet.promise)

  const h = memorySettingsHarness({
    activeLocale: 'zh-CN',
    syncState: {
      revision: 1,
      desired: 'zh-CN',
      synced: 'zh-CN',
      inFlight: false,
      kode_locale: 'zh-CN',
      effective_content_locale: 'zh-CN',
    },
    onGetDigest: () => getQueue.shift(),
  })

  assert.equal(followLabel(await h.renderDigest()), '跟随 Kode 语言（当前：中文（中国））')
  assert.equal(h.requests.length, 1)

  // User switches Kode UI locale to English; local POST /api/kode/memory is still in flight.
  h.publishSync({ desired: 'en', synced: 'zh-CN', inFlight: true })
  h.setLocale('en')
  assert.equal(followLabel(h.renderDigestOnce()), '跟随 Kode 语言（当前：English）', 'immediately reflects new activeLocale while POST is in flight')
  assert.equal(h.requests.length, 2, 'activeLocale change triggered GET ?view=auto-digest')

  // Race A: GET #2 resolves BEFORE POST finishes, returning stale zh-CN from disk.
  earlyStaleGet.resolve({ ...DIGEST_ON, content_language: null, kode_locale: 'zh-CN', effective_content_locale: 'zh-CN' })
  await flush()
  assert.equal(followLabel(h.renderDigestOnce()), '跟随 Kode 语言（当前：English）', 'must not bounce back to stale zh-CN when early GET finishes before POST')

  // Now POST completes and publishes revision 2 with en.
  h.publishSync({ desired: 'en', synced: 'en', inFlight: false, kode_locale: 'en', effective_content_locale: 'en' }, true)
  assert.equal(followLabel(h.renderDigestOnce()), '跟随 Kode 语言（当前：English）')
  assert.equal(h.requests.length, 3, 'sync revision bump triggered authoritative GET refresh')
  postSyncedEnGet.resolve({ ...DIGEST_ON, content_language: null, kode_locale: 'en', effective_content_locale: 'en' })
  await flush()
  assert.equal(followLabel(h.renderDigestOnce()), '跟随 Kode 语言（当前：English）')

  // Race B: Switch en -> ja; GET #4 (stale en) hangs until AFTER POST + GET #5 (ja) settle.
  h.publishSync({ desired: 'ja', synced: 'en', inFlight: true })
  h.setLocale('ja')
  assert.equal(followLabel(h.renderDigestOnce()), '跟随 Kode 语言（当前：日本語）')
  assert.equal(h.requests.length, 4)

  h.publishSync({ desired: 'ja', synced: 'ja', inFlight: false, kode_locale: 'ja', effective_content_locale: 'ja' }, true)
  assert.equal(followLabel(h.renderDigestOnce()), '跟随 Kode 语言（当前：日本語）')
  assert.equal(h.requests.length, 5)

  postSyncedJaGet.resolve({ ...DIGEST_ON, content_language: null, kode_locale: 'ja', effective_content_locale: 'ja' })
  await flush()
  slowStaleEnGet.resolve({ ...DIGEST_ON, content_language: null, kode_locale: 'en', effective_content_locale: 'en' })
  await flush()
  assert.equal(followLabel(h.renderDigestOnce()), '跟随 Kode 语言（当前：日本語）', 'sequence guard discards out-of-order stale GET response')

  // 2. Opening the page immediately after switching locale (POST still in flight on mount).
  const mountGets = [
    Promise.resolve({ ...DIGEST_ON, content_language: null, kode_locale: 'zh-CN', effective_content_locale: 'zh-CN' }),
    Promise.resolve({ ...DIGEST_ON, content_language: null, kode_locale: 'ja', effective_content_locale: 'ja' }),
  ]
  const freshlyOpened = memorySettingsHarness({
    activeLocale: 'ja',
    syncState: {
      revision: 1,
      desired: 'ja',
      synced: 'zh-CN',
      inFlight: true,
      kode_locale: 'zh-CN',
      effective_content_locale: 'zh-CN',
    },
    onGetDigest: () => mountGets.shift(),
  })
  assert.equal(followLabel(await freshlyOpened.renderDigest()), '跟随 Kode 语言（当前：日本語）', 'newly opened page does not show stale zh-CN while ja POST is in flight')
  freshlyOpened.publishSync({ desired: 'ja', synced: 'ja', inFlight: false, kode_locale: 'ja', effective_content_locale: 'ja' }, true)
  assert.equal(followLabel(await freshlyOpened.renderDigest()), '跟随 Kode 语言（当前：日本語）')
  assert.equal(freshlyOpened.requests.length, 2)
})

test('the shared memory card CSS keeps the digest block flat and leaves the popover frame alone', () => {
  const css = runtimeCss()
  assert.match(css, /\.kode-host-memory-children\{margin:0;padding:0 0 14px 12px\}/, 'the digest block is indented 12px under its switch and draws no rule')
  assert.match(css, /\.kode-host-memory-children \.kode-digest-inline\{padding:0;border:0;border-radius:0;background:transparent\}/)
  assert.match(css, /\.kode-host-memory-children \.kode-digest-group,\.kode-host-memory-children \.kode-digest-language\{padding-top:12px;border-top:\.5px solid var\(--dsw-alias-border-l2\)\}/)
  assert.match(css, /\.kode-host-memory-children\+\.kode-memory-approval-row\{border-top:\.5px solid var\(--dsw-alias-border-l2\)\}/)
  assert.match(css, /\.kode-memory-approval-row>button\{flex:none;white-space:nowrap\}/)
  assert.doesNotMatch(css, /kode-host-memory-settings/, 'the wrapper that broke the card row separators is gone')
  assert.doesNotMatch(css, /\.kode-host-memory-children\{[^}]*border/, 'no vertical rule beside the digest block')
  assert.doesNotMatch(css, /(?:^|[},])\.kode-digest-inline\{padding/, 'the inline digest never gets box padding of its own')
  assert.doesNotMatch(css, /@media\(max-width:600px\)\{[^\n]*\.kode-digest-inline/, 'the narrow media query pads only the popover')
  // The popover keeps its frame: the shell popover rule and the narrow-screen padding stay unscoped.
  assert.match(css, /\.kode-scope-popover\{[^}]*padding:12px;border-radius:12px;background:var\(--dsw-alias-bg-layer-1/)
  assert.match(css, /@media\(max-width:600px\)\{[^\n]*\.kode-digest-popover\{padding:10px\}\}/)
  assert.match(css, /\.kode-digest-group\{display:grid;gap:10px;padding-top:12px;border-top:1px solid var\(--dsw-alias-border-l3\)\}/, 'popover groups keep their own separator')
})

const TOKENS = {
  light: '--dsw-alias-bg-base:#fff;--dsw-alias-bg-module-platform:#f1f2f4;--dsw-alias-bg-layer-1:#fdfdfd;--dsw-alias-settings-card-fill:#fff;--dsw-alias-settings-card-stroke:#c9ccd1;--dsw-alias-border-l1:#d5d8dd;--dsw-alias-border-l2:#a9b4c2;--dsw-alias-border-l3:#dfe4ea;--dsw-alias-label-primary:#141a22;--dsw-alias-label-secondary:#5a6472;--dsw-alias-label-tertiary:#8a94a2;--dsw-alias-state-business-primary:#3169db;--dsw-alias-state-success-primary:#22a06b;--dsw-alias-state-error-primary:#d94848;--dsw-radius-md:8px;--dsw-radius-lg:10px;--dsw-radius-xl:12px;--dsw-focus-ring-color:#508aff',
  dark: '--dsw-alias-bg-base:#18191c;--dsw-alias-bg-module-platform:#24262b;--dsw-alias-bg-layer-1:#202227;--dsw-alias-settings-card-fill:#202227;--dsw-alias-settings-card-stroke:#5a6068;--dsw-alias-border-l1:#3a3e45;--dsw-alias-border-l2:#7c8796;--dsw-alias-border-l3:#3f444c;--dsw-alias-label-primary:#f2f3f5;--dsw-alias-label-secondary:#b5bac1;--dsw-alias-label-tertiary:#8e9297;--dsw-alias-state-business-primary:#5b86e8;--dsw-alias-state-success-primary:#34c38f;--dsw-alias-state-error-primary:#e8636a;--dsw-focus-ring-color:#7aaaff',
}

// Runs inside the page: one snapshot of a rendered frame.
function measure(id) {
  const root = document.getElementById(id)
  const cs = element => getComputedStyle(element)
  const box = element => element.getBoundingClientRect()
  const px = value => parseFloat(value)
  const probe = token => { const node = document.createElement('i'); node.style.background = 'var(--dsw-alias-' + token + ')'; root.appendChild(node); const color = cs(node).backgroundColor; node.remove(); return color }
  const line = element => element ? [cs(element).borderTopWidth, cs(element).borderTopColor] : null
  const tokens = { borderL2: probe('border-l2'), borderL3: probe('border-l3'), surface: probe('bg-layer-1') }
  const popover = root.querySelector('.kode-digest-popover')
  const popoverFrame = popover && { padding: cs(popover).paddingLeft, radius: cs(popover).borderTopLeftRadius, border: cs(popover).borderTopWidth, background: cs(popover).backgroundColor,
    width: box(popover).width, position: cs(popover).position, language: line(popover.querySelector('.kode-digest-language')), groups: Array.from(popover.querySelectorAll('.kode-digest-group'), line) }
  const card = root.querySelector('.kode-settings-card')
  if (!card) return { card: false, popover: popoverFrame, tokens }
  const contentLeft = box(card).left + px(cs(card).borderLeftWidth) + px(cs(card).paddingLeft)
  const children = root.querySelector('.kode-host-memory-children')
  const inline = root.querySelector('.kode-digest-inline')
  const approval = root.querySelector('.kode-memory-approval-row')
  const button = approval && approval.querySelector('button')
  const title = root.querySelector('.kode-digest-head-copy strong')
  const language = root.querySelector('.kode-digest-language')
  const controls = selector => Array.from(root.querySelectorAll(selector), element => element.disabled)
  const masterSwitch = root.querySelector('[role="switch"]')
  return {
    card: true,
    children: { borderLeft: cs(children).borderLeftWidth, paddingTop: cs(children).paddingTop, paddingBottom: cs(children).paddingBottom },
    inline: inline && { border: cs(inline).borderTopWidth, radius: cs(inline).borderTopLeftRadius, background: cs(inline).backgroundColor, padding: cs(inline).paddingLeft, opacity: cs(inline).opacity },
    sharedRow: { borderBottom: cs(card.firstElementChild).borderBottomWidth, paddingLeft: px(cs(card.firstElementChild).paddingLeft) },
    indent: title ? box(title).left - contentLeft : null,
    // The section page keeps a heading 8px above its card, as every other settings group does.
    headingGap: box(card).top - box(root.querySelector('.kode-settings-group-title')).bottom,
    headingHeight: box(root.querySelector('.kode-settings-group-title')).height,
    blockIndent: children ? box(children).left + px(cs(children).paddingLeft) - contentLeft : null,
    separators: { approval: line(approval), language: line(language), groups: Array.from(root.querySelectorAll('.kode-digest-group'), line) },
    button: button && { height: box(button).height, lineHeight: px(cs(button).lineHeight), whiteSpace: cs(button).whiteSpace, flexShrink: cs(button).flexShrink, text: button.textContent },
    overflow: { card: card.scrollWidth - card.clientWidth, root: root.scrollWidth - root.clientWidth },
    inactive: { note: Boolean(root.querySelector('.kode-digest-disabled-note')), dataInactive: inline && inline.getAttribute('data-inactive'),
      master: controls('.kode-digest-head [role="switch"]'), knobs: controls('.kode-digest-group button'), language: controls('.kode-digest-language button') },
    transition: { reduced: matchMedia('(prefers-reduced-motion: reduce)').matches, duration: masterSwitch ? cs(masterSwitch).transitionDuration : null },
    popover: popoverFrame, tokens,
  }
}

const CHROME_PATH = resolveChrome()

test('headless Chrome: the digest block sits flat inside the Shared memory card at every width and theme, switch states stay as before, and the popover keeps its frame',
  { skip: !CHROME_PATH && 'headless Chrome is not installed' }, async t => {
    const states = {
      on: await memorySettingsHarness({ settings: MEMORY_ON, digest: DIGEST_ON }).render(),
      memoryOff: await memorySettingsHarness({ settings: { ...MEMORY_ON, memory_enabled: false }, digest: DIGEST_ON }).render(),
      digestOff: await memorySettingsHarness({ settings: MEMORY_ON, digest: DIGEST_OFF }).render(),
      loading: await memorySettingsHarness({ settings: null }).render(),
      popover: await memorySettingsHarness({ settings: MEMORY_ON, digest: DIGEST_ON, stateOverrides: { 3: true } }).popover(),
    }
    assert.equal(findAll(states.on, node => node.props?.role === 'group')[0].props['aria-label'], '共享记忆')
    const widths = [640, 420, 360]
    const frames = Object.entries(states).filter(([name]) => name !== 'popover')
      .flatMap(([name, tree]) => widths.map(width => `<div class="frame" id="${name}-${width}" style="width:${width}px"><section class="kode-settings-section"><div class="kode-settings-group">${markup(tree)}</div></section></div>`))
    frames.push(`<div class="frame" id="popover-640" style="width:640px"><div class="kode-memory-toolbar"><div class="kode-digest-anchor">${markup(states.popover)}</div></div></div>`)
    const dir = await mkdtemp(join(tmpdir(), 'kode-memory-digest-ui-'))
    // Set KODE_UI_KEEP=1 to keep the rendered page for inspection.
    if (!process.env.KODE_UI_KEEP) t.after(() => rm(dir, { recursive: true, force: true }))
    const page = join(dir, 'memory-digest.html')
    const baseCss = baseRuntimeCss()
    if (baseCss) t.diagnostic('base branch styles found: the popover frame is compared before and after this change')
    else t.diagnostic('base branch styles not available: the popover frame is checked against its pinned values only')
    await writeFile(page, `<!doctype html><meta charset="utf-8"><style>
      *,*::before,*::after{box-sizing:border-box}
      html,body{margin:0}
      body{font:14px system-ui;${TOKENS.light}}
      body[data-ds-dark-theme]{${TOKENS.dark}}
      .ui-button{font:inherit;font-size:13px;line-height:20px;padding:4px 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:transparent;color:inherit;cursor:pointer}
      .frame{margin:16px}
      .kode-settings-page{height:auto}
    </style><style id="kode">${runtimeCss()}</style>
    <div class="kode-settings-page kode-agent-settings">${frames.join('')}</div><pre id="result"></pre>
    <script>
      const measure = ${measure.toString()}
      const BASE_CSS = ${JSON.stringify(baseCss ?? '')}
      let out
      try {
        const light = {}; for (const frame of document.querySelectorAll('.frame')) light[frame.id] = measure(frame.id)
        document.body.dataset.dsDarkTheme = ''
        const dark = {}; for (const frame of document.querySelectorAll('.frame')) dark[frame.id] = measure(frame.id)
        document.body.removeAttribute('data-ds-dark-theme')
        // The same popover under the base branch's styles, for a before/after comparison.
        let popoverBaseline = null
        if (BASE_CSS) {
          const base = document.createElement('style')
          base.textContent = BASE_CSS
          document.getElementById('kode').sheet.disabled = true
          document.body.appendChild(base)
          popoverBaseline = measure('popover-640').popover
          base.remove()
          document.getElementById('kode').sheet.disabled = false
        }
        out = { light, dark, popoverBaseline, viewport: window.innerWidth, narrowMedia: matchMedia('(max-width:600px)').matches }
      } catch (error) { out = { error: String(error && error.stack || error) } }
      document.getElementById('result').textContent = JSON.stringify(out)
    </script>`)
    // At 2x a half-pixel rule is one device pixel, so Chrome reports its computed width unmoved.
    const run = width => {
      // The dump carries both style modules twice (current and base), well past the default buffer.
      const html = execFileSync(CHROME_PATH, [...headlessArgs, '--force-prefers-reduced-motion', '--force-device-scale-factor=2', `--window-size=${width},1200`, `--user-data-dir=${dir}`, '--dump-dom', `file://${page}`], { encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] })
      const match = html.match(/<pre id="result">(.*?)<\/pre>/s)
      assert.ok(match && match[1], 'headless Chrome dumped the measurements')
      return JSON.parse(match[1].replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&'))
    }
    // Headless Chrome clamps the window to 500px wide, which is still inside the narrow media query.
    const results = { wide: run(800), narrow: run(360) }
    for (const [pass, data] of Object.entries(results)) assert.ok(!data.error, `${pass} page script: ${data.error}`)
    assert.deepEqual([results.wide.viewport, results.wide.narrowMedia], [800, false])
    assert.ok(results.narrow.viewport <= 600 && results.narrow.narrowMedia, `narrow pass runs inside the 600px media query (viewport ${results.narrow.viewport})`)
    t.diagnostic(JSON.stringify(results))

    for (const [pass, data] of Object.entries(results)) {
      for (const [theme, frames] of Object.entries({ light: data.light, dark: data.dark })) {
        const label = `${pass}/${theme}`
        assert.equal(frames['on-640'].tokens.borderL2, theme === 'light' ? 'rgb(169, 180, 194)' : 'rgb(124, 135, 150)', `${label}: separators resolve the theme's border token`)
        for (const width of widths) {
          const card = frames[`on-${width}`]
          // Flat block: no rule beside it, no box around it, no line under the switch, separators like the card's rows.
          assert.equal(card.children.borderLeft, '0px', `${label} ${width}: no vertical rule beside the digest block`)
          assert.deepEqual(card.inline, { border: '0px', radius: '0px', background: 'rgba(0, 0, 0, 0)', padding: '0px', opacity: '1' }, `${label} ${width}: the digest block has no frame, fill or padding`)
          assert.equal(card.sharedRow.borderBottom, '0px', `${label} ${width}: no leftover line under the Shared memory row`)
          assert.equal(card.sharedRow.paddingLeft, 0, `${label} ${width}: the Shared memory row sits on the card's content edge`)
          assert.equal(card.headingGap, 8, `${label} ${width}: the heading sits 8px above the card like the other settings groups`)
          assert.equal(card.headingHeight, 22, `${label} ${width}: the heading icon stays at the 16px nav size`)
          assert.ok(Math.abs(card.indent - 12) <= 1 && Math.abs(card.blockIndent - 12) <= 1, `${label} ${width}: the digest is indented 12px under the switch (title ${card.indent}px, block ${card.blockIndent}px)`)
          for (const [name, separator] of Object.entries({ approval: card.separators.approval, language: card.separators.language, ...Object.fromEntries(card.separators.groups.map((line, index) => [`group${index}`, line])) })) {
            assert.deepEqual(separator, ['0.5px', card.tokens.borderL2], `${label} ${width}: ${name} separator is the card's half-pixel rule`)
          }
          assert.equal(card.separators.groups.length, 2, `${label} ${width}: both knob groups render`)
          assert.ok(card.button.height <= 36 && card.button.height >= card.button.lineHeight, `${label} ${width}: Open approvals stays on one line (${JSON.stringify(card.button)})`)
          assert.deepEqual([card.button.whiteSpace, card.button.flexShrink], ['nowrap', '0'], `${label} ${width}: Open approvals never wraps or shrinks`)
          assert.deepEqual(card.overflow, { card: 0, root: 0 }, `${label} ${width}: no horizontal overflow`)
          assert.deepEqual(card.inactive, { note: false, dataInactive: null, master: [false], knobs: [false, false, false, false, false, false], language: [false] }, `${label} ${width}: everything is enabled`)
          assert.deepEqual(card.transition, { reduced: true, duration: '0s' }, `${label} ${width}: reduced motion removes transitions`)
        }
        // Switch states are unchanged from before the flattening.
        const memoryOff = frames['memoryOff-640']
        assert.equal(memoryOff.inline.opacity, '0.55')
        assert.deepEqual([memoryOff.inactive.note, memoryOff.inactive.dataInactive], [true, 'true'], 'memory off: the note explains and the block dims')
        assert.ok(memoryOff.inactive.master.concat(memoryOff.inactive.knobs, memoryOff.inactive.language).every(Boolean), 'memory off: every control is disabled')
        const digestOff = frames['digestOff-640']
        assert.equal(digestOff.inline.opacity, '1')
        assert.equal(digestOff.inactive.note, false)
        assert.deepEqual([digestOff.inactive.master, digestOff.inactive.knobs, digestOff.inactive.language], [[false], [true, true, true, true, true, true], [false]], 'digest off: the master switch stays usable, the knobs it owns are disabled but still rendered')
        assert.equal(digestOff.separators.groups.length, 2, 'digest off: the knob groups stay rendered')
        const loading = frames['loading-640']
        assert.equal(loading.children.borderLeft, '0px')
        assert.equal(loading.inline.background, 'rgba(0, 0, 0, 0)')
        assert.deepEqual(loading.overflow, { card: 0, root: 0 }, 'loading: the placeholder card does not overflow')
        // The popover is not the settings card: it keeps its L1 glass frame (16px radius, 1px hairline, frosted fill) and separators in both passes.
        const popover = frames['popover-640'].popover
        const expectedPopoverBg = theme === 'light' ? 'rgba(255, 255, 255, 0.58)' : 'rgba(20, 24, 36, 0.56)'
        assert.deepEqual([popover.padding, popover.radius, popover.border, popover.position, popover.background],
          [pass === 'wide' ? '12px' : '10px', '16px', '1px', 'absolute', expectedPopoverBg], `${label} ${pass}: the digest popover keeps its L1 glass frame`)
        assert.ok(popover.width <= 400, `${label} ${pass}: popover width ${popover.width}`)
        assert.deepEqual(popover.groups, [['1px', frames['on-640'].tokens.borderL3], ['1px', frames['on-640'].tokens.borderL3]], `${label} ${pass}: popover groups keep their own separators`)
        assert.equal(popover.language[0], '0px', `${label} ${pass}: the popover language row stays as it was`)
      }
      // Before and after this change the popover preserves its layout geometry & internal separators (while upgrading to L1 glass surface).
      if (results[pass].popoverBaseline) {
        const base = results[pass].popoverBaseline
        const cur = results[pass].light['popover-640'].popover
        assert.deepEqual(
          { padding: cur.padding, position: cur.position, language: cur.language, groups: cur.groups },
          { padding: base.padding, position: base.position, language: base.language, groups: base.groups },
          `${pass}: the popover preserves padding, positioning, and internal separators relative to base branch`,
        )
        assert.ok(Math.abs(cur.width - base.width) <= 2, `${pass}: popover width stays within 2px of base (${cur.width} vs ${base.width})`)
      } else assert.equal(baseCss, null, `${pass}: base styles were loaded but not measured`)
    }
  })
