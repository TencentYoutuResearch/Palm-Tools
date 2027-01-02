import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { inflateSync } from 'node:zlib'
import { readAgentClientSource } from '../scripts/build-agent-client.js'
import { createGlassBackdrop } from '../src/glass-backdrop.js'
import { launchHeadlessChrome, resolveChrome } from './headless-chrome.js'

const CHROME_PATH = resolveChrome()
const readText = rel => readFile(new URL(rel, import.meta.url), 'utf8')

const [
  builtAgentClient,
  agentClientEntry,
  botProfileSource,
  paCockpitSource,
  stylesSettingsSource,
] = await Promise.all([
  readAgentClientSource(),
  readText('../src/agent-client.js'),
  readText('../src/agent-client/bot-profile.js'),
  readText('../src/agent-client/pa-cockpit.js'),
  readText('../src/agent-client/styles-settings.css'),
])

function extractTemplateLiteralAt(source, uniqueCssToken) {
  const tokenIdx = source.indexOf(uniqueCssToken)
  assert.ok(tokenIdx >= 0, `missing unique CSS token: ${uniqueCssToken}`)
  const open = source.lastIndexOf('`', tokenIdx)
  assert.ok(open >= 0, `missing opening backtick before: ${uniqueCssToken}`)
  let pos = open + 1
  while (pos < source.length) {
    if (source[pos] === '\\') { pos += 2; continue }
    if (source[pos] === '`') {
      return source
        .slice(open + 1, pos)
        .replace(/\$\{([a-zA-Z0-9_]+)\}/g, (_, name) => (name.includes('Size') ? '16' : ''))
        .replace(/\\`/g, '`')
        .replace(/\\\$/g, '$')
        .replace(/\\\\/g, '\\')
    }
    pos += 1
  }
  throw new Error(`unterminated template literal for: ${uniqueCssToken}`)
}

function parseRgba(raw) {
  const s = String(raw || '').trim()
  if (!s || s === 'transparent') return { r: 0, g: 0, b: 0, a: 0 }
  const srgb = /color\(srgb\s+([^\s/)]+)\s+([^\s/)]+)\s+([^\s/)]+)(?:\s*\/\s*([^\s)]+))?\)/.exec(s)
  if (srgb) {
    return {
      r: Number(srgb[1]) * 255,
      g: Number(srgb[2]) * 255,
      b: Number(srgb[3]) * 255,
      a: srgb[4] !== undefined ? Number(srgb[4]) : 1,
    }
  }
  const m = /rgba?\(([^)]+)\)/.exec(s)
  if (!m) return { r: 0, g: 0, b: 0, a: 0 }
  const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number)
  return { r: p[0], g: p[1], b: p[2], a: p.length >= 4 ? p[3] : 1 }
}

function blendOver(fg, bg) {
  const a = Math.max(0, Math.min(1, fg.a))
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1,
  }
}

function relativeLuminance({ r, g, b }) {
  const lin = c => {
    const v = c / 255
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

function contrastRatio(fg, bg) {
  const l1 = relativeLuminance(fg)
  const l2 = relativeLuminance(bg)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

function decodePngPixels(buf) {
  const width = buf.readUInt32BE(16)
  const height = buf.readUInt32BE(20)
  const colorType = buf[25]
  const bpp = colorType === 6 ? 4 : 3
  const chunks = []
  let off = 8
  while (off < buf.length) {
    const len = buf.readUInt32BE(off)
    const type = buf.toString('ascii', off + 4, off + 8)
    if (type === 'IDAT') chunks.push(buf.subarray(off + 8, off + 8 + len))
    off += 12 + len
  }
  const raw = inflateSync(Buffer.concat(chunks))
  const stride = width * bpp
  const data = new Uint8Array(width * height * bpp)
  const prev = new Uint8Array(stride)
  const cur = new Uint8Array(stride)
  for (let row = 0; row < height; row++) {
    const f = raw[row * (stride + 1)]
    const base = row * (stride + 1) + 1
    for (let i = 0; i < stride; i++) {
      const x = raw[base + i]
      const a = i >= bpp ? cur[i - bpp] : 0
      const b = prev[i]
      const c = i >= bpp ? prev[i - bpp] : 0
      let v = x
      if (f === 1) v = (x + a) & 255
      else if (f === 2) v = (x + b) & 255
      else if (f === 3) v = (x + ((a + b) >> 1)) & 255
      else if (f === 4) {
        const p = a + b - c
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
        v = (x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255
      }
      cur[i] = v
    }
    data.set(cur, row * stride)
    prev.set(cur)
  }
  return { width, height, bpp, data }
}

function samplePngPixel(img, x, y) {
  const px = Math.max(0, Math.min(img.width - 1, Math.round(x)))
  const py = Math.max(0, Math.min(img.height - 1, Math.round(y)))
  const idx = (py * img.width + px) * img.bpp
  return { r: img.data[idx], g: img.data[idx + 1], b: img.data[idx + 2] }
}

test('Plan B contract: upstream UI primitives, clean neutral workbench sheet, horizontal 9 tabs, no snapshot backdrop, and a11y fallbacks', () => {
  for (const prim of ['Button', 'Switch', 'Tag', 'SegmentedControl']) {
    assert.match(
      agentClientEntry,
      new RegExp(`\\b${prim}\\b[\\s\\S]*?require\\('@deepseek-ai/dsh-client-ui-primitives'\\)`),
      `agent-client.js must import ${prim} from @deepseek-ai/dsh-client-ui-primitives`,
    )
  }
  assert.match(agentClientEntry, /const kodeDshPrimitives = Object\.freeze\(/, 'preserves PR #469 kodeDshPrimitives registry')

  assert.match(botProfileSource, /'data-partner-workbench': 'b'/, 'BotSettingsPage activates Plan B workbench shell')
  assert.match(botProfileSource, /function BotWorkbenchTag\([\s\S]{0,260}?typeof KodeTag === 'function'/, 'BotWorkbenchTag delegates to shared KodeTag')
  assert.match(botProfileSource, /typeof Switch === 'function'\s*\?\s*h\(Switch,/, 'BotSettingsPage delegates auto-workspace toggle directly to upstream <Switch>')
  assert.doesNotMatch(botProfileSource, /kode-hub-switch/, 'zero legacy custom switch classes remain in bot-profile.js')
  assert.match(botProfileSource, /function BotSegmentedChoice\([\s\S]{0,260}?typeof KodeSegmentedChoice === 'function'/, 'BotSegmentedChoice delegates to shared KodeSegmentedChoice')
  assert.match(botProfileSource, /typeof SegmentedControl === 'function'/, 'BotSegmentedChoice keeps upstream <SegmentedControl> fallback')
  assert.match(botProfileSource, /kode-bot-wb-segmented/, 'upstream SegmentedControl avoids legacy .kode-bot-segmented flex conflict')
  assert.doesNotMatch(botProfileSource, /className: 'kode-bot-segmented kode-bot-wb-segmented'/, 'must not combine legacy .kode-bot-segmented with upstream SegmentedControl')
  assert.match(botProfileSource, /role: 'tabpanel'/, 'BotSegmentedChoice & BotSettingsPage wire matching tabpanel for aria-controls')
  assert.match(botProfileSource, /role: 'tablist'[\s\S]{0,200}?onKeyDown: handleTabKeyDown/, 'top 9-tab nav provides role="tablist" keyboard navigation')
  assert.match(botProfileSource, /botChildSessions\._byParentCache/, 'preserves PR #470 botChildSessions WeakMap cache')
  assert.match(botProfileSource, /botsActivitySummary\._cache/, 'preserves PR #470 botsActivitySummary WeakMap cache')
  assert.match(paCockpitSource, /kode-pa-tab-scroll kode-pa-bot-settings-scroll/, 'PA cockpit wraps BotSettingsPage in .kode-pa-tab-scroll')
  assert.match(
    botProfileSource,
    /className: 'kode-settings-nav kode-bot-settings-nav'/,
    'partner settings keeps horizontal 9-tab navigation without a left secondary rail',
  )

  const gb = createGlassBackdrop()
  assert.ok(
    !gb.DYNAMIC_PANEL_SELECTORS.includes('.kode-bot-settings[data-partner-workbench="b"]'),
    'glass-backdrop must exclude Plan B workbench sheet so long scrolled pages never clip snapshot slices',
  )
  assert.ok(
    !gb.DYNAMIC_PANEL_SELECTORS.includes('.kode-import-dialog'),
    'glass-backdrop must exclude .kode-import-dialog to avoid double-translucent blur over modal mask',
  )
  assert.ok(
    !stylesSettingsSource.includes('--kode-bot-sheet-motion-bg'),
    'Plan B removes motion-only sheet token so static and motion wallpapers stay consistent',
  )
  assert.ok(
    stylesSettingsSource.includes('--kode-bot-stage-veil:'),
    'Plan B defines L0 same-source soft-focus ambient stage radial veil token',
  )
  assert.match(
    stylesSettingsSource,
    /\[data-conversation-content\]\[data-kode-scene\]:has\(\.kode-bot-settings-view\)[\s\S]*?background-image:var\(--kode-bot-stage-veil\),var\(--kode-glass-blurred-poster,var\(--kode-scene-image,none\)\);/,
    'Plan B L0 ambient stage reuses --kode-glass-blurred-poster (fallback --kode-scene-image) beneath radial veil',
  )
  assert.match(
    stylesSettingsSource,
    /\[data-conversation-content\]:has\(\.kode-bot-settings-view\)\s*>\s*\.kode-scene-video\{\s*opacity:0;\s*\}/,
    'Plan B fades out live .kode-scene-video so forms never sit over moving video',
  )

  for (const token of [
    '--kode-bot-stage-veil:',
    '--kode-bot-sheet-bg:',
    '--kode-bot-well-bg:',
    '--kode-bot-control-bg:',
    '--kode-bot-popover-bg:',
    '--kode-bot-ink-primary:',
    '--kode-bot-ink-secondary:',
    '--kode-bot-ink-tertiary:',
    '@media(prefers-reduced-transparency:reduce)',
    '@media(prefers-contrast:more)',
  ]) {
    assert.ok(stylesSettingsSource.includes(token), `styles-settings.css must include ${token}`)
    assert.ok(builtAgentClient.includes(token), `compiled agent-client must include ${token}`)
  }
  assert.match(
    stylesSettingsSource,
    /\.kode-bot-settings\[data-partner-workbench="b"\]\s*>\s*\.kode-bot-settings-topbar\.has-banner\{[^}]*position:relative;[^}]*overflow:hidden;[^}]*contain:paint;[^}]*border-radius:13px;/,
    'Plan B .has-banner topbar keeps position:relative + overflow:hidden + contain:paint + 13px radius so ::before never escapes',
  )
  assert.doesNotMatch(
    builtAgentClient,
    /\[data-phase\]\[data-kode-topbar="partner"\]:not\(:has\(\.kode-bot-settings-view\)\)/,
    'Partner Settings restores topbar dual-island & 28px ::after veil continuity',
  )
})

test('Plan B functional regression: real compiled BotSettingsPage reuses Tag/Switch/SegmentedControl and preserves save, revert, sync, workspace, delegation, and memory writes', async () => {
  const apiCalls = []
  let botRecord = {
    id: 'bot-linyu',
    name: '林屿',
    tagline: '前端架构与视觉一致性审校',
    backend_key: 'claude',
    agent: 'Claude Code',
    model: 'claude-sonnet-4-6',
    permission_ceiling: 'acceptEdits',
    avatar: 'gallery/linyu',
    home: '/Users/dev/.kode/bots/linyu',
    main_session_id: 'sess-main-1',
    main_model_mismatch: true,
    workspaces: ['/Users/dev/kode'],
    auto_workspace_binding: true,
    outbound: 'draft',
    delegation: { enabled: true, roles: [{ id: 'reviewer', name: '审校', backend_key: 'claude', prompt: '审校变更' }] },
    memory: { enabled: true, autoRecall: true, defaultScope: 'bot' },
    skills: [{ slug: 'design-audit', name: 'Design Audit' }],
    connectors: [{ id: 'wecom-1', kind: 'wecom', enabled: true }],
  }
  const botsPayload = () => ({
    root: '/Users/dev/.kode/bots',
    agents: [
      { backend_key: 'claude', name: 'Claude Code', type: 'claude', profile_id: 'claude' },
      { backend_key: 'codex', name: 'Codex', type: 'codex', profile_id: 'codex' },
    ],
    workspaces: [{ path: '/Users/dev/kode', title: 'kode' }],
    tone_presets: [{ id: 'colleague', label: '务实同事', summary: '直接给结论', example: '直接看这三处。' }],
    bots: [botRecord],
  })

  const registry = []
  const listeners = new Map()
  let plugin
  const hosts = new Map()
  let currentHost = null
  const getHost = key => {
    if (!hosts.has(key)) hosts.set(key, { states: [], cursor: 0, effects: [] })
    return hosts.get(key)
  }

  const react = {
    Fragment: Symbol.for('react.fragment'),
    createElement: (type, props, ...children) => ({
      type,
      props: { ...(props ?? {}), children: children.length === 1 ? children[0] : children },
      children: children.flat(Infinity),
    }),
    useState: initial => {
      const host = currentHost
      const idx = host.cursor++
      if (!(idx in host.states)) host.states[idx] = typeof initial === 'function' ? initial() : initial
      return [host.states[idx], next => {
        host.states[idx] = typeof next === 'function' ? next(host.states[idx]) : next
      }]
    },
    useRef: initial => {
      const idx = currentHost.cursor++
      return currentHost.states[idx] ??= { current: initial }
    },
    useMemo: (fn, deps) => {
      const idx = currentHost.cursor++
      const prev = currentHost.states[idx]
      if (!prev || !deps || deps.some((v, i) => !Object.is(v, prev.deps[i]))) {
        currentHost.states[idx] = { value: fn(), deps }
      }
      return currentHost.states[idx].value
    },
    useCallback: fn => fn,
    useEffect: (fn, deps) => {
      const host = currentHost
      const idx = host.cursor++
      const prev = host.states[idx]
      if (!prev || !deps || deps.some((v, i) => !Object.is(v, prev.deps[i]))) {
        host.states[idx] = { deps, cleanup: prev?.cleanup }
        host.effects.push(() => {
          prev?.cleanup?.()
          host.states[idx].cleanup = fn() || undefined
        })
      }
    },
    useSyncExternalStore: (subscribe, get) => {
      const idx = currentHost.cursor++
      if (!(idx in currentHost.states)) {
        currentHost.states[idx] = true
        subscribe(() => {})
      }
      return get()
    },
  }

  const PrimitiveTag = function Tag(props) { return react.createElement('primitive-tag', props, props.children) }
  const PrimitiveSwitch = function Switch(props) { return react.createElement('primitive-switch', props) }
  const PrimitiveSegmented = function SegmentedControl(props) { return react.createElement('primitive-segmented', props) }
  const PrimitiveButton = function Button(props) { return react.createElement('primitive-button', props, props.children) }

  const primitives = new Proxy({
    Tag: PrimitiveTag,
    Switch: PrimitiveSwitch,
    SegmentedControl: PrimitiveSegmented,
    Button: PrimitiveButton,
    useModalLayer: () => {},
  }, {
    get: (obj, key) => (key in obj ? obj[key] : String(key)),
  })

  const doc = {
    documentElement: { hasAttribute: () => false, classList: { toggle() {}, remove() {} } },
    createElement: () => ({ remove() {}, setAttribute() {}, textContent: '' }),
    head: { append() {} },
    body: { append() {} },
    addEventListener() {},
    removeEventListener() {},
  }
  const win = {
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    __ModuleLoader__: {
      load: def => {
        plugin = def.factory(name => (name === 'react' ? react : name === 'react-dom' ? { createPortal: x => x } : primitives))
      },
    },
  }

  const fetchImpl = async (url, opts) => {
    const rawUrl = String(url)
    const body = opts?.body ? JSON.parse(opts.body) : null
    apiCalls.push({ url: rawUrl, method: opts?.method || 'GET', body })
    if (rawUrl.includes('/api/kode/bots?watches=1')) {
      const payload = { revision: 1, watches: [], tasks: [], runs: [] }
      return { ok: true, status: 200, text: async () => JSON.stringify(payload), json: async () => payload }
    }
    if (rawUrl.includes('/api/kode/bots')) {
      if (body?.action === 'upsert') {
        botRecord = { ...botRecord, ...body.bot }
      } else if (body?.action === 'sync_main') {
        botRecord = { ...botRecord, main_model_mismatch: false }
      }
      return { ok: true, status: 200, text: async () => JSON.stringify(botsPayload()), json: async () => botsPayload() }
    }
    if (rawUrl.includes('/api/kode/memory')) {
      const payload = { facts: [{ id: 'f1' }], total: 1, pending: [], max_energy: 15, energy_by_author: [] }
      return { ok: true, status: 200, text: async () => JSON.stringify(payload), json: async () => payload }
    }
    if (rawUrl.includes('/api/kode/integrations')) {
      const payload = { settings: { memory_enabled: true } }
      return { ok: true, status: 200, text: async () => JSON.stringify(payload), json: async () => payload }
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({}), json: async () => ({}) }
  }

  const env = {
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    AbortController,
    AbortSignal: { any: () => ({ aborted: false }), timeout: () => ({ aborted: false }) },
    URLSearchParams,
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail } },
    window: win,
    document: doc,
    localStorage: { getItem: () => null, setItem() {} },
    fetch: fetchImpl,
  }
  const envKeys = Object.keys(env)
  new Function('globalThis', ...envKeys, builtAgentClient)(env, ...envKeys.map(k => env[k]))

  const ctx = {
    provide() {},
    get() { return null },
    effect() {},
    sessions: {
      list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: { 'sess-main-1': { id: 'sess-main-1', title: '林屿' } } }) },
      directory: { subscribe: () => () => {}, getSnapshot: () => ({ data: { profiles: [], models: [] } }), load: async () => {} },
    },
    remote: { $host: { isLoopback: true } },
    workspaces: {},
    layout: { selectPanel() {} },
    slots: {
      entries: name => registry.filter(row => row.options.name === name),
      subscribe(name, fn) {
        const set = listeners.get(name) ?? new Set()
        listeners.set(name, set)
        set.add(fn)
        return () => set.delete(fn)
      },
      inject(_name, cb) { cb?.() },
      register(options, component) {
        const record = { options, component }
        registry.push(record)
        return () => {
          const i = registry.indexOf(record)
          if (i >= 0) registry.splice(i, 1)
        }
      },
    },
    inject(_names, cb) { return cb(ctx) },
  }

  plugin.apply(ctx)

  const settingsSlot = registry.find(r => r.options?.id === 'kode-bot-settings')
  assert.ok(settingsSlot, 'kode-bot-settings conversation view slot is registered')

  // Trigger initial bots fetch so botsStore has our partner record.
  const expand = (node, path = 'root', depth = 0) => {
    if (depth > 40) throw new Error(`expand depth exceeded at ${path}`)
    if (Array.isArray(node)) return node.flatMap((child, idx) => expand(child, `${path}.${idx}`, depth + 1))
    if (!node || typeof node !== 'object') return node
    if (node.type === react.Fragment) return expand(node.children, `${path}.frag`, depth + 1)
    if (typeof node.type === 'function') {
      const prev = currentHost
      const key = `${path}:${node.type.name || 'anon'}:${node.props?.key ?? ''}`
      currentHost = getHost(key)
      currentHost.cursor = 0
      const out = node.type(node.props ?? {})
      const pending = currentHost.effects.splice(0)
      currentHost = prev
      for (const eff of pending) eff()
      return expand(out, key, depth + 1)
    }
    return {
      ...node,
      children: (node.children ?? []).flatMap((child, idx) => {
        const res = expand(child, `${path}.${idx}`, depth + 1)
        return Array.isArray(res) ? res : [res]
      }),
    }
  }
  const findAll = (tree, pred, out = []) => {
    if (Array.isArray(tree)) { for (const x of tree) findAll(x, pred, out); return out }
    if (!tree || typeof tree !== 'object') return out
    if (pred(tree)) out.push(tree)
    for (const c of tree.children ?? []) findAll(c, pred, out)
    return out
  }
  const textOf = node => {
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textOf).join('')
    if (node && typeof node === 'object') return (node.children ?? []).map(textOf).join('')
    return ''
  }

  const renderView = () => expand(react.createElement(settingsSlot.component, { sessionId: 'sess-main-1' }))
  renderView()
  await new Promise(resolve => setTimeout(resolve, 20))
  let tree = renderView()

  // 1. Plan B workbench shell, 9 horizontal tabs with role="tablist" + keyboard navigation, and KodeTag badges in header.
  const sheet = findAll(tree, n => n.props?.['data-partner-workbench'] === 'b')[0]
  assert.ok(sheet, 'BotSettingsPage renders Plan B workbench shell attribute')
  assert.equal(sheet.props.className, 'kode-settings-page kode-agent-settings kode-bot-settings')

  const nav = findAll(tree, n => n.type === 'nav' && String(n.props?.className || '').includes('kode-bot-settings-nav'))[0]
  assert.ok(nav, 'horizontal 9-tab nav is rendered')
  assert.equal(nav.props.role, 'tablist', '9-tab nav declares role="tablist"')
  assert.equal(nav.props['aria-orientation'], 'horizontal')
  const tabButtons = findAll(nav, n => n.type === 'button')
  assert.equal(tabButtons.length, 9, 'all 9 horizontal tabs render')
  assert.ok(tabButtons.every(b => b.props.role === 'tab'), 'all 9 tab buttons declare role="tab"')
  assert.equal(tabButtons[0].props['aria-selected'], true)
  assert.equal(tabButtons[0].props.tabIndex, 0)
  assert.ok(tabButtons.slice(1).every(b => b.props['aria-selected'] === false && b.props.tabIndex === -1))

  const activePane = findAll(tree, n => n.type === 'section' && n.props?.role === 'tabpanel')[0]
  assert.ok(activePane, 'active pane declares role="tabpanel"')
  assert.equal(activePane.props.id, tabButtons[0].props['aria-controls'])
  assert.equal(activePane.props['aria-labelledby'], tabButtons[0].props.id)

  // Verify ArrowRight / End / ArrowRight wrap / ArrowLeft wrap / Home keyboard navigation + focus transfer.
  const focusedTabs = []
  for (const btn of tabButtons) {
    const id = btn.props['data-tab-id']
    btn.props.ref?.({ focus() { focusedTabs.push(id) } })
  }
  const fireNavKey = key => {
    let prevented = false
    const currentNav = findAll(tree, n => n.type === 'nav' && String(n.props?.className || '').includes('kode-bot-settings-nav'))[0]
    currentNav.props.onKeyDown({ key, preventDefault() { prevented = true } })
    assert.equal(prevented, true, `${key} calls preventDefault()`)
    tree = renderView()
  }
  fireNavKey('ArrowRight')
  assert.equal(findAll(tree, n => n.type === 'button' && n.props?.role === 'tab' && n.props?.['aria-selected'] === true)[0].props['data-tab-id'], 'appearance')
  // Appearance tab delegates background display mode & reading mask to KodeSegmentedChoice -> upstream SegmentedControl.
  const appearanceSegs = findAll(tree, n => n.type === 'primitive-segmented')
  assert.ok(appearanceSegs.some(s => s.props.label === '背景显示模式'), 'Appearance tab renders KodeSegmentedChoice for 背景显示模式')
  assert.ok(appearanceSegs.some(s => s.props.label === '阅读遮罩浓度'), 'Appearance tab renders KodeSegmentedChoice for 阅读遮罩浓度')

  fireNavKey('End')
  assert.equal(findAll(tree, n => n.type === 'button' && n.props?.role === 'tab' && n.props?.['aria-selected'] === true)[0].props['data-tab-id'], 'advanced')
  // Advanced tab uses KodeInlineConfirm for delete confirmation and Escape cancels cleanly.
  findAll(tree, n => n.type === 'primitive-button' && textOf(n) === '删除伙伴')[0].props.onClick()
  tree = renderView()
  const delConfirm = findAll(tree, n => String(n.props?.className || '').includes('kode-ui-confirm'))[0]
  assert.ok(delConfirm, 'Advanced tab renders KodeInlineConfirm for delete partner')
  assert.equal(delConfirm.props['data-danger'], 'true')
  delConfirm.props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} })
  tree = renderView()
  assert.equal(findAll(tree, n => String(n.props?.className || '').includes('kode-ui-confirm')).length, 0, 'Escape dismisses KodeInlineConfirm')

  fireNavKey('ArrowRight') // wraps from advanced -> identity
  assert.equal(findAll(tree, n => n.type === 'button' && n.props?.role === 'tab' && n.props?.['aria-selected'] === true)[0].props['data-tab-id'], 'identity')
  fireNavKey('ArrowLeft') // wraps from identity -> advanced
  assert.equal(findAll(tree, n => n.type === 'button' && n.props?.role === 'tab' && n.props?.['aria-selected'] === true)[0].props['data-tab-id'], 'advanced')
  fireNavKey('Home')
  assert.equal(findAll(tree, n => n.type === 'button' && n.props?.role === 'tab' && n.props?.['aria-selected'] === true)[0].props['data-tab-id'], 'identity')
  assert.deepEqual(focusedTabs, ['appearance', 'advanced', 'identity', 'advanced', 'identity'], 'keyboard navigation focuses each newly activated tab')

  const headerTags = findAll(sheet.children[0], n => n.type === 'span' && /\bkode-ui-tag\b/.test(n.props?.className || ''))
  assert.ok(headerTags.length >= 3, 'header reuses shared KodeTag for role/ceiling and saved/dirty status badges')
  const savedBadge = headerTags.find(n => /\bkode-bot-saved-indicator\b/.test(n.props?.className || ''))
  assert.ok(savedBadge && savedBadge.props['data-kode-tone'] === 'success', 'saved indicator renders as KodeTag(tone="success")')

  // 2. Identity edit -> dirty -> revert -> edit -> save preserves all bot fields.
  const nameInput = findAll(tree, n => n.type === 'input' && n.props?.['aria-label'] === '名字')[0]
  assert.equal(nameInput.props.value, '林屿')
  nameInput.props.onChange({ target: { value: '林屿 · 架构' } })
  tree = renderView()
  assert.match(findAll(tree, n => n.type === 'header')[0].props.className, /\bis-dirty-bar\b/, 'editing marks header dirty')
  const dirtyBadge = findAll(tree, n => n.type === 'span' && /\bkode-bot-dirty-indicator\b/.test(n.props?.className || ''))[0]
  assert.ok(dirtyBadge && /\bkode-ui-tag\b/.test(dirtyBadge.props.className) && dirtyBadge.props['data-kode-tone'] === 'warning' && dirtyBadge.props.role === 'status', 'dirty indicator renders as KodeTag(tone="warning", role="status")')

  const revertBtn = findAll(tree, n => n.type === 'primitive-button' && textOf(n) === '撤销修改')[0]
  revertBtn.props.onClick()
  tree = renderView()
  assert.equal(findAll(tree, n => n.type === 'input' && n.props?.['aria-label'] === '名字')[0].props.value, '林屿', 'revert restores saved draft')

  findAll(tree, n => n.type === 'input' && n.props?.['aria-label'] === '名字')[0].props.onChange({ target: { value: '林屿 v2' } })
  tree = renderView()
  const saveBtn = findAll(tree, n => n.type === 'primitive-button' && textOf(n) === '保存更改')[0]
  await saveBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 10))
  const lastUpsert = [...apiCalls].reverse().find(c => c.body?.action === 'upsert')
  assert.ok(lastUpsert, 'save posts upsert to /api/kode/bots')
  assert.equal(lastUpsert.body.bot.name, '林屿 v2')
  assert.equal(lastUpsert.body.bot.permission_ceiling, 'acceptEdits')
  assert.equal(lastUpsert.body.bot.avatar, 'gallery/linyu')
  assert.deepEqual(lastUpsert.body.bot.workspaces, ['/Users/dev/kode'])
  assert.equal(lastUpsert.body.bot.delegation?.enabled, true)
  assert.equal(lastUpsert.body.bot.memory?.defaultScope, 'bot')

  // 3. Runtime tab: KodeBanner sync notice, upstream <Switch> for auto_workspace_binding, KodeSearchInput/KodeTag in workspace picker + sync_main.
  tabButtons.find(b => textOf(b).includes('模型与运行')).props.onClick()
  tree = renderView()
  const syncBanner = findAll(tree, n => /\bkode-ui-banner\b/.test(n.props?.className || '') && /\bkode-bot-sync-notice\b/.test(n.props?.className || ''))[0]
  assert.ok(syncBanner && syncBanner.props['data-tone'] === 'warning', 'Runtime tab renders sync mismatch via KodeBanner(tone="warning")')
  const wsSearch = findAll(tree, n => /\bkode-search-input\b/.test(n.props?.className || ''))[0]
  assert.ok(wsSearch && wsSearch.props['data-size'] === 'sm', 'BotWorkspacePicker uses compact KodeSearchInput(size="sm")')
  const autoBindSwitch = findAll(tree, n => n.type === 'primitive-switch' && n.props?.label === '自动关联工作区与项目记忆')[0]
  assert.ok(autoBindSwitch, 'Runtime tab reuses upstream <Switch> for auto workspace binding')
  assert.equal(autoBindSwitch.props.checked, true)
  autoBindSwitch.props.onChange(false)
  tree = renderView()
  await findAll(tree, n => n.type === 'primitive-button' && textOf(n) === '保存更改')[0].props.onClick()
  await new Promise(resolve => setTimeout(resolve, 10))
  const afterSwitchUpsert = [...apiCalls].reverse().find(c => c.body?.action === 'upsert')
  assert.equal(afterSwitchUpsert.body.bot.auto_workspace_binding, false, 'Switch toggle persists auto_workspace_binding=false')

  tree = renderView()
  const syncBtn = findAll(tree, n => n.type === 'primitive-button' && textOf(n) === '一键同步到主对话')[0]
  assert.ok(syncBtn, 'sync notice exposes 一键同步到主对话')
  await syncBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 10))
  const syncCall = apiCalls.find(c => c.body?.action === 'sync_main')
  assert.ok(syncCall && syncCall.body.id === 'bot-linyu', 'sync_main action fires cleanly')

  // 4. Memory tab: KodeSegmentedChoice -> upstream <SegmentedControl> updates memory policy and saves cleanly.
  findAll(tree, n => n.type === 'nav' && String(n.props?.className || '').includes('kode-bot-settings-nav'))[0]
    .children.find(b => textOf(b).includes('记忆')).props.onClick()
  tree = renderView()
  const segControls = findAll(tree, n => n.type === 'primitive-segmented')
  assert.ok(segControls.length >= 3, `Memory tab renders upstream <SegmentedControl> pickers (got ${segControls.length})`)
  for (const label of ['共享记忆开关', '自动记忆召回', '默认记忆沉淀作用域']) {
    assert.ok(segControls.some(s => s.props.label === label), `Memory tab renders <SegmentedControl> for ${label}`)
  }
  const scopeSeg = segControls.find(s => s.props.label === '默认记忆沉淀作用域')
  assert.ok(scopeSeg, 'finds defaultScope SegmentedControl')
  assert.match(scopeSeg.props.className, /\bkode-ui-segmented\b/, 'SegmentedControl carries shared .kode-ui-segmented class')
  assert.match(scopeSeg.props.className, /\bkode-bot-wb-segmented\b/, 'SegmentedControl preserves .kode-bot-wb-segmented class')
  assert.doesNotMatch(scopeSeg.props.className, /\bkode-bot-segmented\b/, 'SegmentedControl avoids legacy .kode-bot-segmented flex conflict')
  const expectedPanelId = `${scopeSeg.props.id}-${scopeSeg.props.value}-panel`
  const matchingPanel = findAll(tree, n => n.props?.role === 'tabpanel' && n.props?.id === expectedPanelId)[0]
  assert.ok(matchingPanel, `matching tabpanel #${expectedPanelId} resolves SegmentedControl aria-controls`)
  assert.equal(matchingPanel.props['aria-labelledby'], `${scopeSeg.props.id}-${scopeSeg.props.value}`)
  scopeSeg.props.onChange('s-project')
  tree = renderView()
  await findAll(tree, n => n.type === 'primitive-button' && textOf(n) === '保存更改')[0].props.onClick()
  await new Promise(resolve => setTimeout(resolve, 10))
  const afterMemUpsert = [...apiCalls].reverse().find(c => c.body?.action === 'upsert')
  assert.equal(afterMemUpsert.body.bot.memory?.defaultScope, 'project', 'SegmentedControl change persists memory.defaultScope')
})

test('Headless Chrome: Plan B clean neutral shell (Dark & Light, static/motion parity), WCAG AA >= 4.5:1, 1500px scroll without cutoff, PA/global isolation, import modal solid surface + motion mask, and a11y fallbacks', { skip: !CHROME_PATH }, async (t) => {
  const css = [
    extractTemplateLiteralAt(builtAgentClient, '.kode-import-dialog{'),
    extractTemplateLiteralAt(builtAgentClient, '.kode-bot-settings-topbar{'),
    extractTemplateLiteralAt(builtAgentClient, '.kode-pa-body > .kode-settings-page'),
  ].join('\n')
  const importCssPos = css.indexOf('.kode-import-dialog{')
  const partnerCssPos = css.indexOf('[role="presentation"] > [class$="_mask"]')
  assert.ok(importCssPos >= 0 && partnerCssPos > importCssPos, 'full runtime CSS cascade loads styles-partner.css after styles.js')
  assert.ok(css.includes('--kode-glass-noise:'), 'full runtime CSS cascade includes styles-partner.css glass noise token')

  // Upstream @deepseek-ai/dsh-client-ui-primitives SegmentedControl.module.css (read live when node_modules is present, fallback to shipped verbatim rules).
  let segUpstreamCss = ''
  try {
    segUpstreamCss = await readFile(
      new URL('../node_modules/@deepseek-ai/dsh-client-ui-primitives/src/client/SegmentedControl.module.css', import.meta.url),
      'utf8',
    )
  } catch {
    segUpstreamCss = `
      .control { position: relative; display: inline-grid; grid-auto-flow: column; grid-auto-columns: 1fr; gap: 2px; padding: 4px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-interactive-bg-hover); }
      .indicator { position: absolute; top: 4px; left: 4px; width: calc((100% - 8px - 2px * (var(--dsh-segment-count) - 1)) / var(--dsh-segment-count)); height: calc(100% - 8px); border: 0; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-1); box-shadow: var(--dsw-elevation-soft); transform: translateX(calc(var(--dsh-segment-index) * (100% + 2px))); pointer-events: none; }
      .tab { box-sizing: border-box; position: relative; z-index: 1; height: 28px; padding: 0 16px; border: 0; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 13px; line-height: 20px; font-weight: 500; white-space: nowrap; cursor: pointer; }
      .tab[aria-selected='true'] { color: var(--dsw-alias-label-primary); }
    `
  }
  segUpstreamCss = segUpstreamCss
    .replace(/\.control\b/g, '.SJ55Ya_control')
    .replace(/\.indicator\b/g, '.SJ55Ya_indicator')
    .replace(/\.tab\b/g, '.SJ55Ya_tab')

  const themeTokensCss = `
    :root, body {
      --dsw-alias-bg-canvas: rgb(255, 255, 255);
      --dsw-alias-bg-base: rgb(255, 255, 255);
      --dsw-alias-bg-layer-1: rgb(255, 255, 255);
      --dsw-alias-bg-layer-2: rgb(255, 255, 255);
      --dsw-alias-bg-surface-l1: rgb(255, 255, 255);
      --dsw-alias-bg-module-platform: rgb(245, 246, 247);
      --dsw-alias-settings-card-fill: rgb(255, 255, 255);
      --dsw-alias-settings-card-stroke: rgba(15, 17, 21, 0.08);
      --dsw-alias-label-primary: rgb(15, 17, 21);
      --dsw-alias-label-secondary: rgb(82, 87, 94);
      --dsw-alias-label-tertiary: rgb(95, 102, 114);
      --dsw-alias-border-l1: rgba(15, 17, 21, 0.14);
      --dsw-alias-border-l2: rgba(15, 17, 21, 0.10);
      --dsw-alias-border-l3: rgba(15, 17, 21, 0.08);
      --dsw-alias-appearance-selected-border: rgb(72, 78, 88);
      --dsw-alias-state-business-primary: rgb(37, 88, 212);
      --dsw-alias-state-success-primary: rgb(22, 101, 52);
      --dsw-alias-state-warning-primary: rgb(146, 64, 14);
      --dsw-alias-state-error-primary: rgb(185, 28, 28);
      --dsw-radius-sm: 6px;
      --dsw-radius-md: 10px;
      --dsw-radius-lg: 12px;
      --dsw-radius-xl: 14px;
      margin: 0;
      padding: 0;
      font-family: -apple-system, BlinkMacSystemFont, sans-serif;
    }
    body[data-ds-dark-theme] {
      --dsw-alias-bg-canvas: rgb(21, 21, 23);
      --dsw-alias-bg-base: rgb(21, 21, 23);
      --dsw-alias-bg-layer-1: rgb(29, 30, 34);
      --dsw-alias-bg-layer-2: rgb(35, 36, 40);
      --dsw-alias-bg-surface-l1: rgb(35, 36, 40);
      --dsw-alias-bg-module-platform: rgb(43, 44, 49);
      --dsw-alias-settings-card-fill: rgb(35, 36, 40);
      --dsw-alias-settings-card-stroke: rgba(255, 255, 255, 0.10);
      --dsw-alias-label-primary: rgb(248, 250, 255);
      --dsw-alias-label-secondary: rgb(196, 204, 218);
      --dsw-alias-label-tertiary: rgb(156, 168, 192);
      --dsw-alias-border-l1: rgba(255, 255, 255, 0.16);
      --dsw-alias-border-l2: rgba(255, 255, 255, 0.12);
      --dsw-alias-border-l3: rgba(255, 255, 255, 0.08);
      --dsw-alias-appearance-selected-border: rgb(168, 178, 196);
      --dsw-alias-state-business-primary: rgb(125, 176, 255);
      --dsw-alias-state-success-primary: rgb(110, 231, 183);
      --dsw-alias-state-warning-primary: rgb(252, 211, 77);
      --dsw-alias-state-error-primary: rgb(252, 165, 165);
    }
    html, body { width: 100%; height: 100%; overflow: hidden; }
    .app-shell { display: grid; grid-template-columns: 236px minmax(0, 1fr); width: 100%; height: 100%; }
    .sidebar { background: var(--dsw-alias-bg-layer-1); }
    .main-stack { position: relative; min-width: 0; height: 100%; overflow: hidden; }
    #phase-root { position: relative; width: 100%; height: 100%; display: flex; flex-direction: column; min-width: 0; }
    [data-conversation-content] { position: relative; min-width: 0; flex: 1; height: 100%; display: flex; flex-direction: column; overflow: hidden; }
    [data-conversation-scroll] { flex: 1; min-height: 0; min-width: 0; overflow-y: auto; overflow-x: hidden; }
    .kode-integration-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
    .Modal_mask { position: fixed; inset: 0; }
    .Modal_mask::after { content: ""; position: fixed; inset: 0; }
    .kode-settings-mask { position: fixed; inset: 0; }
    *, *::before, *::after { transition-duration: 0s !important; }
  `

  const loudBannerUrl = `url("data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 200"><rect width="800" height="200" fill="#ff0088"/><rect x="0" y="0" width="400" height="200" fill="#00e676"/></svg>')}")`
  const loudWallpaperUrl = `url("data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 800"><rect width="1280" height="800" fill="#00ff55"/><rect x="0" y="0" width="640" height="800" fill="#ff00dd"/></svg>')}")`

  const html = `<!doctype html><html><head><meta charset="utf-8"><style>${themeTokensCss}\n${segUpstreamCss}\n${css}</style></head><body>
    <div class="app-shell">
      <aside class="sidebar"></aside>
      <div class="main-stack">
        <div id="phase-root">
          <div id="content" data-conversation-content="" data-kode-scene="">
            <div id="scene-video" class="kode-scene-video" data-scene-mode="motion" style="display:none"><div style="width:100%;height:100%;background:rgb(255,0,220)"></div></div>
            <div id="scroller" data-conversation-scroll="">
            <div id="view" class="kode-settings-main kode-bot-settings-view">
              <div id="sheet" class="kode-settings-page kode-agent-settings kode-bot-settings" data-partner-workbench="b">
                <header id="topbar" class="kode-bot-settings-topbar is-dirty-bar">
                  <div class="kode-bot-brand-left">
                    <span id="wb-avatar" class="kode-bot-wb-avatar">AV</span>
                    <div class="kode-bot-brand-meta">
                      <div class="kode-bot-brand-title">
                        <h2 id="title">林屿</h2>
                        <span id="tag-kind" class="kode-settings-tag" data-tone="kind">Claude Code</span>
                        <span id="tag-info" class="kode-settings-tag" data-tone="info">可以改文件</span>
                      </div>
                      <span id="subtitle" class="kode-bot-brand-sub">前端架构与视觉一致性审校</span>
                    </div>
                  </div>
                  <div class="kode-bot-top-actions">
                    <span id="dirty-ind" class="kode-ui-tag kode-ui-tag--warning kode-ui-tag--sm kode-bot-wb-tag kode-bot-dirty-indicator" data-tone="warning" data-kode-tone="warning" role="status">有未保存的修改</span>
                    <span id="saved-ind" class="kode-ui-tag kode-ui-tag--success kode-ui-tag--sm kode-bot-wb-tag kode-bot-saved-indicator" data-tone="success" data-kode-tone="success">✓ 已是最新配置</span>
                  </div>
                </header>
                <div class="kode-settings-nav-row">
                  <nav id="nav" class="kode-settings-nav kode-bot-settings-nav" role="tablist" aria-label="设置分类" aria-orientation="horizontal">
                    <button id="tab-active" type="button" role="tab" aria-selected="true" tabindex="0">模型与运行</button>
                    <button id="tab-idle" type="button" role="tab" aria-selected="false" tabindex="-1">身份</button>
                    <button type="button" role="tab" aria-selected="false" tabindex="-1">外观</button>
                    <button type="button" role="tab" aria-selected="false" tabindex="-1">委派<span id="tab-count" class="kode-ui-tag kode-ui-tag--neutral kode-ui-tag--xs kode-ui-tag--mono kode-bot-nav-count" data-tone="neutral" data-kode-tone="neutral">2</span></button>
                    <button type="button" role="tab" aria-selected="false" tabindex="-1">记忆</button>
                    <button type="button" role="tab" aria-selected="false" tabindex="-1">连接渠道<span class="kode-ui-tag kode-ui-tag--neutral kode-ui-tag--xs kode-ui-tag--mono kode-bot-nav-count">1</span></button>
                    <button type="button" role="tab" aria-selected="false" tabindex="-1">插件与技能<span class="kode-ui-tag kode-ui-tag--neutral kode-ui-tag--xs kode-ui-tag--mono kode-bot-nav-count">6</span></button>
                    <button type="button" role="tab" aria-selected="false" tabindex="-1">关注与定时<span class="kode-ui-tag kode-ui-tag--neutral kode-ui-tag--xs kode-ui-tag--mono kode-bot-nav-count">3</span></button>
                    <button type="button" role="tab" aria-selected="false" tabindex="-1">更多</button>
                  </nav>
                </div>
                <section class="kode-settings-section kode-bot-settings-pane" role="tabpanel" aria-labelledby="tab-active">
                  <div id="sync-notice" class="kode-ui-banner kode-ui-banner--warning kode-bot-sync-notice" data-tone="warning" role="status">
                    <div class="kode-ui-banner-body">
                      <div class="kode-ui-banner-copy">
                        <strong id="sync-title" class="kode-ui-banner-title">主对话还没跟上这些设置</strong>
                        <ul class="kode-ui-banner-list"><li>主对话还在用旧的模型</li></ul>
                      </div>
                    </div>
                  </div>
                  <div class="kode-settings-group">
                    <div class="kode-settings-group-head">
                      <h3 id="group-title" class="kode-settings-group-title">执行引擎与权限</h3>
                    </div>
                    <div id="well" class="kode-settings-card">
                      <div class="kode-integration-row">
                        <span class="kode-bot-row-copy">
                          <strong id="row-label">名字</strong>
                          <span id="row-note" class="kode-config-note">在侧栏伙伴分组、对话消息头以及 @ 提及时显示的名称。</span>
                        </span>
                        <div class="kode-settings-row-control kode-bot-row-control is-wide">
                          <input id="bot-input" class="kode-bot-input" value="林屿" />
                        </div>
                      </div>
                      <div class="kode-integration-row">
                        <span class="kode-bot-row-copy">
                          <strong>角色说明</strong>
                          <span class="kode-config-note">定义伙伴负责什么。</span>
                        </span>
                        <div class="kode-settings-row-control kode-bot-row-control is-wide">
                          <textarea id="bot-textarea" class="kode-bot-textarea">负责视觉一致性审校</textarea>
                        </div>
                      </div>
                      <div class="kode-integration-row kode-bot-memory-row">
                        <span class="kode-bot-row-copy">
                          <strong>默认记忆沉淀作用域</strong>
                          <span class="kode-config-note">默认归属范围。</span>
                        </span>
                        <div id="seg-wrap" class="kode-bot-wb-segmented-wrap">
                          <div id="seg-ctrl" role="tablist" aria-label="默认记忆沉淀作用域" class="SJ55Ya_control kode-bot-wb-segmented" style="--dsh-segment-count:4;--dsh-segment-index:0">
                            <span id="seg-ind" aria-hidden="true" class="SJ55Ya_indicator"></span>
                            <button id="seg-opt-0" type="button" role="tab" aria-selected="true" aria-controls="seg-opt-0-panel" class="SJ55Ya_tab">智能识别（项目/共享）</button>
                            <button id="seg-opt-1" type="button" role="tab" aria-selected="false" aria-controls="seg-opt-1-panel" class="SJ55Ya_tab">仅伙伴专属</button>
                            <button id="seg-opt-2" type="button" role="tab" aria-selected="false" aria-controls="seg-opt-2-panel" class="SJ55Ya_tab">项目作用域</button>
                            <button id="seg-opt-3" type="button" role="tab" aria-selected="false" aria-controls="seg-opt-3-panel" class="SJ55Ya_tab">全局共享</button>
                          </div>
                          <span id="seg-opt-0-panel" role="tabpanel" class="kode-sr-only" aria-labelledby="seg-opt-0">智能识别（项目/共享）</span>
                        </div>
                      </div>
                    </div>
                  </div>
                  <div class="kode-settings-group">
                    <div class="kode-settings-group-head">
                      <h3 id="danger-title" class="kode-settings-group-title kode-bot-danger-title">危险操作</h3>
                    </div>
                    <div id="danger-card" class="kode-settings-card kode-bot-danger-card">
                      <div class="kode-integration-row">
                        <span class="kode-bot-row-copy">
                          <strong>删除伙伴「林屿」</strong>
                          <span class="kode-config-note">它的会话和记忆都会保留。</span>
                        </span>
                      </div>
                    </div>
                  </div>
                  <div id="subtab-controls" style="display:none;position:relative">
                    <div class="kode-del-popover-anchor">
                      <button id="del-trigger-in" type="button" class="kode-del-select-trigger">选择委派目标</button>
                      <div id="del-popover-in" class="kode-del-floating-popover">委派浮层</div>
                    </div>
                    <div id="scope-popover-in" class="kode-scope-popover">作用域浮层</div>
                    <div class="kode-hub-page"><div id="hub-scope-popover-in" class="kode-scope-popover">能力作用域浮层</div></div>
                  </div>
                  <div id="long-spacer" style="height:0"></div>
                </section>
              </div>
            </div>
            <div id="outside-controls" style="display:none">
              <button id="del-trigger-out" type="button" class="kode-del-select-trigger">外部触发器</button>
              <div id="del-popover-out" class="kode-del-floating-popover">外部委派浮层</div>
              <div id="scope-popover-out" class="kode-scope-popover">外部作用域浮层</div>
            </div>
          </div>
        </div>
        </div>
        <!-- Host 2: PA Cockpit (.kode-pa-page > .kode-pa-body > .kode-pa-tab-scroll), sibling outside [data-kode-scene] -->
        <div id="pa-host" class="kode-pa-page" style="position:absolute;inset:0;visibility:hidden;pointer-events:none;overflow:auto">
          <div class="kode-pa-body">
            <section class="kode-pa-tab-scroll kode-pa-bot-settings-scroll">
              <div id="pa-sheet" class="kode-settings-page kode-agent-settings kode-bot-settings" data-partner-workbench="b">
                <header id="pa-topbar" class="kode-bot-settings-topbar">
                  <div class="kode-bot-brand-left">
                    <span id="pa-wb-avatar" class="kode-bot-wb-avatar">PA</span>
                    <div class="kode-bot-brand-meta"><div class="kode-bot-brand-title"><h2>PA 伙伴设置</h2></div><span class="kode-bot-brand-sub">工作台</span></div>
                  </div>
                </header>
                <div id="pa-well" class="kode-settings-card"><div class="kode-integration-row"><strong>PA 项</strong></div></div>
              </div>
            </section>
            <div id="pa-direct-sheet" class="kode-settings-page kode-agent-settings kode-bot-settings" data-partner-workbench="b">
              <header class="kode-bot-settings-topbar"><div class="kode-bot-brand-left"><div class="kode-bot-brand-meta"><div class="kode-bot-brand-title"><h2>PA Direct</h2></div></div></div></header>
            </div>
          </div>
        </div>
        <!-- Host 3: Global BotsPage (.kode-bot-settings-fallback), sibling outside [data-kode-scene] -->
        <div id="global-host" class="kode-bot-settings-fallback" style="position:absolute;inset:0;visibility:hidden;pointer-events:none;overflow:auto">
          <div id="global-sheet" class="kode-settings-page kode-agent-settings kode-bot-settings" data-partner-workbench="b">
            <header id="global-topbar" class="kode-bot-settings-topbar">
              <div class="kode-bot-brand-left">
                <span id="global-wb-avatar" class="kode-bot-wb-avatar">GL</span>
                <div class="kode-bot-brand-meta"><div class="kode-bot-brand-title"><h2>全局伙伴设置</h2></div><span class="kode-bot-brand-sub">工作台</span></div>
              </div>
            </header>
            <div id="global-well" class="kode-settings-card"><div class="kode-integration-row"><strong>全局项</strong></div></div>
          </div>
        </div>
      </div>
    </div>
    <!-- Import Session Modal + Upstream Modal Mask -->
    <div id="import-portal" role="presentation" style="position:fixed;inset:0;display:none;align-items:center;justify-content:center;z-index:50">
      <div id="import-mask" class="Modal_mask"></div>
      <div id="import-dialog" role="dialog" class="Modal_dialog kode-import-dialog" style="position:relative;z-index:1;border-radius:14px">
        <div class="kode-import-dialog-content">
          <div>导入原生会话</div>
          <div class="kode-import-shell">
            <div id="import-toolbar" class="kode-import-toolbar">筛选栏</div>
          </div>
        </div>
      </div>
    </div>
    <div id="settings-mask" class="kode-settings-mask" style="display:none"></div>
  </body></html>`

  const chrome = await launchHeadlessChrome({
    flags: ['--no-sandbox', '--disable-gpu', '--window-size=1280,820'],
    prefix: 'kode-partner-settings-b-',
  })
  let ws
  try {
    const targets = await fetch(`http://127.0.0.1:${chrome.port}/json/list`).then(r => r.json())
    const pageTarget = targets.find(t => t.type === 'page') ?? targets[0]
    ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', reject, { once: true })
    })
    let nextId = 1
    const pending = new Map()
    ws.addEventListener('message', e => {
      const m = JSON.parse(String(e.data))
      if (!m.id || !pending.has(m.id)) return
      const { resolve, reject } = pending.get(m.id)
      pending.delete(m.id)
      if (m.error) reject(new Error(m.error.message))
      else resolve(m.result)
    })
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
    const evalJs = async expression => {
      const res = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      assert.equal(res.exceptionDetails, undefined, JSON.stringify(res.exceptionDetails))
      return res.result.value
    }

    await cdp('Page.enable')
    await cdp('Page.setDocumentContent', { frameId: pageTarget.id, html })

    const readProbe = () => evalJs(`(() => {
      const g = id => {
        const el = document.getElementById(id);
        const s = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return {
          bg: s.backgroundColor,
          bgImg: s.backgroundImage,
          color: s.color,
          border: s.borderTopColor,
          borderWidth: s.borderTopWidth,
          backdrop: s.backdropFilter,
          position: s.position,
          display: s.display,
          flexDir: s.flexDirection,
          flexWrap: s.flexWrap,
          width: Math.round(r.width),
          height: Math.round(r.height),
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
        };
      };
      return {
        scroller: g('scroller'),
        view: g('view'),
        sheet: g('sheet'),
        topbar: g('topbar'),
        wbAvatar: g('wb-avatar'),
        title: g('title'),
        subtitle: g('subtitle'),
        dirtyInd: g('dirty-ind'),
        savedInd: g('saved-ind'),
        nav: g('nav'),
        tabActive: g('tab-active'),
        tabIdle: g('tab-idle'),
        tabCount: g('tab-count'),
        syncNotice: g('sync-notice'),
        syncTitle: g('sync-title'),
        groupTitle: g('group-title'),
        well: g('well'),
        rowLabel: g('row-label'),
        rowNote: g('row-note'),
        input: g('bot-input'),
        textarea: g('bot-textarea'),
        dangerTitle: g('danger-title'),
        dangerCard: g('danger-card'),
      };
    })()`)

    const readHostMetrics = () => evalJs(`(() => {
      const m = id => {
        const el = document.getElementById(id);
        const s = getComputedStyle(el);
        return {
          bg: s.backgroundColor,
          bgImg: s.backgroundImage,
          backdrop: s.backdropFilter,
          radius: parseFloat(s.borderTopLeftRadius) || 0,
          borderWidth: s.borderTopWidth,
          paddingTop: parseFloat(s.paddingTop) || 0,
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
        };
      };
      const topbarPos = id => getComputedStyle(document.getElementById(id)).position;
      const topbarBgImg = id => getComputedStyle(document.getElementById(id)).backgroundImage;
      const avDisp = id => getComputedStyle(document.getElementById(id)).display;
      return {
        conv: { ...m('sheet'), topbarPos: topbarPos('topbar'), topbarBgImg: topbarBgImg('topbar'), avatarDisplay: avDisp('wb-avatar') },
        pa: { ...m('pa-sheet'), wellBg: getComputedStyle(document.getElementById('pa-well')).backgroundColor, topbarPos: topbarPos('pa-topbar'), topbarBgImg: topbarBgImg('pa-topbar'), avatarDisplay: avDisp('pa-wb-avatar') },
        paDirect: m('pa-direct-sheet'),
        global: { ...m('global-sheet'), wellBg: getComputedStyle(document.getElementById('global-well')).backgroundColor, topbarPos: topbarPos('global-topbar'), topbarBgImg: topbarBgImg('global-topbar'), avatarDisplay: avDisp('global-wb-avatar') },
      };
    })()`)

    const readSegAlignment = idx => evalJs(`(() => {
      const ctrl = document.getElementById('seg-ctrl');
      const ind = document.getElementById('seg-ind');
      const panel = document.querySelector('#seg-wrap [role="tabpanel"]');
      ctrl.style.setProperty('--dsh-segment-index', String(${idx}));
      const tabs = Array.from(ctrl.querySelectorAll('[role="tab"]'));
      tabs.forEach((t, i) => t.setAttribute('aria-selected', i === ${idx} ? 'true' : 'false'));
      const sel = tabs[${idx}];
      panel.id = sel.getAttribute('aria-controls');
      panel.setAttribute('aria-labelledby', sel.id);
      const ir = ind.getBoundingClientRect();
      const tr = sel.getBoundingClientRect();
      const panelEl = document.getElementById(sel.getAttribute('aria-controls'));
      return {
        ctrlDisplay: getComputedStyle(ctrl).display,
        tabBg: getComputedStyle(sel).backgroundColor,
        indLeft: +ir.left.toFixed(2),
        indWidth: +ir.width.toFixed(2),
        tabLeft: +tr.left.toFixed(2),
        tabWidth: +tr.width.toFixed(2),
        ariaPanelFound: Boolean(panelEl && panelEl.getAttribute('role') === 'tabpanel' && panelEl.getAttribute('aria-labelledby') === sel.id),
      };
    })()`)

    // 1. Dark & Light clean neutral surface calibration + static/motion parity + WCAG AA >= 4.5:1 contrast audit
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false })
    for (const theme of ['light', 'dark']) {
      await evalJs(`
        document.body.toggleAttribute('data-ds-dark-theme', ${theme === 'dark'});
        document.body.removeAttribute('data-kode-scene-motion');
        document.body.removeAttribute('data-kode-scene-glass');
        document.body.style.removeProperty('--kode-glass-blurred-poster');
        document.getElementById('content').setAttribute('data-kode-scene', '');
        document.getElementById('content').removeAttribute('data-kode-scene-motion');
      `)
      const p = await readProbe()

      // L1 crisp workbench sheet (0.92 light / 0.90 dark cool slate) with 0 GPU blur; layered L2 grouping wells & L3 recessed controls
      const sheetBg = parseRgba(p.sheet.bg)
      const wellBg = parseRgba(p.well.bg)
      const expectedSheetAlpha = theme === 'light' ? 0.92 : 0.90
      assert.ok(Math.abs(sheetBg.a - expectedSheetAlpha) <= 0.02, `${theme}: Plan B sheet uses crisp ${expectedSheetAlpha} translucent paper (got ${p.sheet.bg})`)
      if (theme === 'dark') {
        assert.deepEqual([sheetBg.r, sheetBg.g, sheetBg.b], [22, 26, 38], `dark: Plan B sheet uses cool slate rgb(22,26,38) instead of dead #1d1e22 (got ${p.sheet.bg})`)
      }
      assert.equal(p.sheet.backdrop, 'none', `${theme}: Plan B sheet uses zero backdrop-filter`)
      assert.equal(p.sheet.bgImg, 'none', `${theme}: Plan B sheet never paints snapshot background-image`)
      assert.equal(p.topbar.position, 'static', `${theme}: topbar is integrated inside Plan B workbench sheet`)
      assert.equal(parseRgba(p.topbar.bg).a, 0, `${theme}: topbar without banner is transparent inside sheet`)
      assert.equal(p.topbar.backdrop, 'none', `${theme}: topbar avoids double blur inside sheet`)
      assert.equal(p.wbAvatar.display, 'none', `${theme}: duplicate avatar hidden inside conversation settings view`)
      assert.equal(p.well.backdrop, 'none', `${theme}: L2 well uses 0 GPU blur`)
      const expectedWellAlpha = theme === 'light' ? 0.90 : 0.045
      assert.ok(Math.abs(wellBg.a - expectedWellAlpha) <= 0.015, `${theme}: L2 well uses layered alpha ~${expectedWellAlpha} (got ${p.well.bg})`)
      assert.equal(p.input.backdrop, 'none', `${theme}: L3 input uses 0 GPU blur`)
      const expectedInputAlpha = theme === 'light' ? 1 : 0.68
      assert.ok(Math.abs(parseRgba(p.input.bg).a - expectedInputAlpha) <= 0.02, `${theme}: L3 recessed input uses alpha ~${expectedInputAlpha} (got ${p.input.bg})`)
      assert.equal(p.input.borderWidth, '1px', `${theme}: L3 input keeps explicit 1px border`)

      // Composite against worst-case bright/saturated wallpaper beneath L0 ambient stage veil (77% Light / 75% Dark mid-veil)
      const worstWallpaper = theme === 'light' ? { r: 24, g: 38, b: 80, a: 1 } : { r: 196, g: 214, b: 255, a: 1 }
      const stageVeil = theme === 'light'
        ? { r: 244, g: 247, b: 253, a: 0.77 }
        : { r: 12, g: 15, b: 26, a: 0.75 }
      const sceneBackdrop = blendOver(stageVeil, worstWallpaper)
      const sheetSurface = blendOver(sheetBg, sceneBackdrop)
      const wellSurface = blendOver(parseRgba(p.well.bg), sheetSurface)
      const inputSurface = blendOver(parseRgba(p.input.bg), wellSurface)
      // Verify clear luminance separation between L0 stage and L1 crisp workbench sheet
      const stageVsSheetDelta = Math.max(
        Math.abs(sheetSurface.r - sceneBackdrop.r),
        Math.abs(sheetSurface.g - sceneBackdrop.g),
        Math.abs(sheetSurface.b - sceneBackdrop.b),
      )
      assert.ok(stageVsSheetDelta >= 6, `${theme}: crisp L1 sheet separates cleanly from L0 ambient stage (delta=${stageVsSheetDelta.toFixed(1)})`)
      const dirtySurface = blendOver(parseRgba(p.dirtyInd.bg), sheetSurface)
      const savedSurface = blendOver(parseRgba(p.savedInd.bg), sheetSurface)
      const syncSurface = blendOver(parseRgba(p.syncNotice.bg), sheetSurface)

      const checks = [
        ['title', parseRgba(p.title.color), sheetSurface],
        ['subtitle', parseRgba(p.subtitle.color), sheetSurface],
        ['tabActive', parseRgba(p.tabActive.color), sheetSurface],
        ['tabIdle', parseRgba(p.tabIdle.color), sheetSurface],
        ['groupTitle', parseRgba(p.groupTitle.color), sheetSurface],
        ['rowLabel', parseRgba(p.rowLabel.color), wellSurface],
        ['rowNote', parseRgba(p.rowNote.color), wellSurface],
        ['inputText', parseRgba(p.input.color), inputSurface],
        ['dirtyInd', parseRgba(p.dirtyInd.color), dirtySurface],
        ['savedInd', parseRgba(p.savedInd.color), savedSurface],
        ['syncTitle', parseRgba(p.syncTitle.color), syncSurface],
        ['dangerTitle', parseRgba(p.dangerTitle.color), sheetSurface],
      ]
      for (const [label, fg, bg] of checks) {
        const ratio = contrastRatio(fg, bg)
        assert.ok(ratio >= 4.5, `${theme} ${label} WCAG AA contrast must be >= 4.5:1 (got ${ratio.toFixed(2)}:1)`)
      }
    }

    // 2. Responsive layout at 1280px wide and 820px narrow: zero overflow & horizontal single-row 9 tabs
    for (const [vw, vh] of [[1280, 820], [820, 720]]) {
      await cdp('Emulation.setDeviceMetricsOverride', { width: vw, height: vh, deviceScaleFactor: 1, mobile: false })
      const p = await readProbe()
      assert.ok(p.scroller.scrollWidth <= p.scroller.clientWidth, `${vw}px: scroller has zero horizontal overflow (${p.scroller.scrollWidth} <= ${p.scroller.clientWidth})`)
      assert.ok(p.view.scrollWidth <= p.view.clientWidth, `${vw}px: settings view has zero horizontal overflow (${p.view.scrollWidth} <= ${p.view.clientWidth})`)
      assert.ok(p.sheet.scrollWidth <= p.sheet.clientWidth, `${vw}px: Plan B sheet has zero horizontal overflow (${p.sheet.scrollWidth} <= ${p.sheet.clientWidth})`)
      assert.ok(p.well.scrollWidth <= p.well.clientWidth, `${vw}px: L2 well has zero horizontal overflow (${p.well.scrollWidth} <= ${p.well.clientWidth})`)
      assert.equal(p.nav.flexDir, 'row', `${vw}px: 9-tab nav remains horizontal row`)
      assert.equal(p.nav.flexWrap, 'nowrap', `${vw}px: 9-tab nav stays single-row without wrapping`)
      assert.ok(p.nav.height <= 46, `${vw}px: 9-tab nav single-row height <= 46px (got ${p.nav.height}px)`)
      if (vw === 1280) {
        assert.ok(p.sheet.width <= 860 && p.sheet.width >= 760, `1280px: Plan B sheet caps neatly around 860px (got ${p.sheet.width}px)`)
      }
      // Verify upstream SegmentedControl indicator aligns pixel-accurately across all 4 segments with zero double pill & valid ARIA tabpanel
      for (const idx of [0, 1, 2, 3]) {
        const seg = await readSegAlignment(idx)
        assert.equal(seg.ctrlDisplay, 'inline-grid', `${vw}px seg[${idx}]: upstream SegmentedControl keeps display: inline-grid`)
        assert.equal(parseRgba(seg.tabBg).a, 0, `${vw}px seg[${idx}]: selected tab stays transparent (zero double selected pill)`)
        assert.ok(
          Math.abs(seg.indLeft - seg.tabLeft) <= 2 && Math.abs(seg.indWidth - seg.tabWidth) <= 2,
          `${vw}px seg[${idx}]: indicator aligns with selected tab (ind=${seg.indLeft}/${seg.indWidth}, tab=${seg.tabLeft}/${seg.tabWidth})`,
        )
        assert.equal(seg.ariaPanelFound, true, `${vw}px seg[${idx}]: aria-controls resolves to matching role="tabpanel"`)
      }
    }

    // 2b. Verify ALL THREE hosts (In-Conversation, PA Cockpit, Global BotsPage) render complete Plan B workbench shells with zero extra PA top padding
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false })
    for (const theme of ['light', 'dark']) {
      await evalJs(`document.body.toggleAttribute('data-ds-dark-theme', ${theme === 'dark'});`)
      const hosts = await readHostMetrics()
      for (const [hostName, m] of [['conv', hosts.conv], ['pa', hosts.pa], ['paDirect', hosts.paDirect], ['global', hosts.global]]) {
        assert.ok(m.radius >= 16, `${theme} ${hostName}: Plan B shell has rounded corners (got ${m.radius}px)`)
        assert.equal(m.borderWidth, '1px', `${theme} ${hostName}: Plan B shell has 1px border`)
        assert.ok(parseRgba(m.bg).a >= 0.50, `${theme} ${hostName}: Plan B shell has calibrated surface background (alpha=${parseRgba(m.bg).a})`)
        assert.ok(m.paddingTop <= 24, `${theme} ${hostName}: Plan B shell has compact top padding without PA 74px inflation (got ${m.paddingTop}px)`)
        assert.ok(m.scrollWidth <= m.clientWidth, `${theme} ${hostName}: zero horizontal overflow (${m.scrollWidth} <= ${m.clientWidth})`)
      }
      assert.equal(hosts.conv.topbarPos, 'static', `${theme} conv: integrated static topbar`)
      assert.equal(hosts.pa.topbarPos, 'static', `${theme} pa: integrated static topbar`)
      assert.equal(hosts.global.topbarPos, 'static', `${theme} global: integrated static topbar`)
      assert.equal(hosts.conv.avatarDisplay, 'none', `${theme} conv: duplicate avatar hidden`)
      assert.equal(hosts.pa.avatarDisplay, 'none', `${theme} pa: duplicate avatar hidden`)
      assert.notEqual(hosts.global.avatarDisplay, 'none', `${theme} global: avatar visible in global fallback host`)
    }

    // 3. Regression: 1500px long page scrolled 500px under Dark & Light dynamic motion wallpapers has ZERO horizontal cutoff seam and ZERO blob: snapshot texture,
    //    AND PA Cockpit / Global BotsPage are completely isolated from other-session snapshot wallpapers on body.
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
    for (const theme of ['light', 'dark']) {
      await evalJs(`
        document.body.toggleAttribute('data-ds-dark-theme', ${theme === 'dark'});
        document.body.removeAttribute('data-kode-scene-motion');
        document.body.removeAttribute('data-kode-scene-glass');
        document.body.style.removeProperty('--kode-glass-blurred-poster');
        document.getElementById('content').setAttribute('data-kode-scene', '');
        document.getElementById('content').removeAttribute('data-kode-scene-motion');
        document.getElementById('content').style.background = 'rgb(255, 0, 220)';
        document.getElementById('long-spacer').style.height = '1100px';
        document.getElementById('view').scrollTop = 0;
      `)
      const staticSheet = await readProbe()

      await evalJs(`
        document.body.setAttribute('data-kode-scene-motion', '');
        document.body.setAttribute('data-kode-scene-glass', 'snapshot');
        document.body.style.setProperty('--kode-glass-blurred-poster', 'url("blob:http://127.0.0.1/fake-session-wallpaper")');
        document.body.style.setProperty('--kode-gp-vw', '1044px');
        document.body.style.setProperty('--kode-gp-vh', '800px');
        document.getElementById('content').setAttribute('data-kode-scene-motion', '');
        document.getElementById('view').scrollTop = 500;
      `)
      const scrollState = await evalJs(`(() => {
        const view = document.getElementById('view');
        const sheet = document.getElementById('sheet');
        const r = sheet.getBoundingClientRect();
        return {
          scrollTop: Math.round(view.scrollTop),
          sheetHeight: Math.round(r.height),
          centerX: Math.round(r.left + r.width / 2),
        };
      })()`)
      assert.ok(scrollState.sheetHeight >= 1500, `${theme}: long Plan B page height >= 1500px (got ${scrollState.sheetHeight}px)`)
      assert.equal(scrollState.scrollTop, 500, `${theme}: view scrolled to 500px`)

      const pMotion = await readProbe()
      assert.equal(pMotion.sheet.backdrop, 'none', `${theme} motion: Plan B sheet uses zero backdrop-filter`)
      assert.equal(pMotion.sheet.bgImg, 'none', `${theme} motion: Plan B sheet has zero blob: snapshot texture`)
      assert.equal(pMotion.sheet.bg, staticSheet.sheet.bg, `${theme}: Plan B sheet bg is identical between static and motion wallpapers`)
      assert.equal(pMotion.topbar.bgImg, 'none', `${theme} motion: inner topbar has zero snapshot slice`)

      // Pixel-level check across the old y=300px cutoff boundary (800px viewport - 500px scroll) inside the 1500px spacer
      const { data: pngBase64 } = await cdp('Page.captureScreenshot', { format: 'png' })
      const img = decodePngPixels(Buffer.from(pngBase64, 'base64'))
      const sampleYs = [240, 290, 300, 310, 360, 520, 680]
      const samples = sampleYs.map(y => samplePngPixel(img, scrollState.centerX, y))
      for (let i = 1; i < samples.length; i++) {
        const diff = Math.max(
          Math.abs(samples[i].r - samples[0].r),
          Math.abs(samples[i].g - samples[0].g),
          Math.abs(samples[i].b - samples[0].b),
        )
        assert.ok(
          diff <= 2,
          `${theme} scroll@500px: uniform sheet pixels across y=${sampleYs[0]}..${sampleYs[i]} with zero horizontal cutoff seam (samples=${JSON.stringify(samples)})`,
        )
      }
      // Verify calm ambient stage tint without raw unattenuated magenta video bleed (R=255, G=0, B=220) leaking through the sheet
      const mid = samples[2]
      if (theme === 'light') {
        assert.ok(mid.g >= 230 && mid.r >= 235, `light scroll@500px: clean bright sheet without raw video bleed (${JSON.stringify(mid)})`)
      } else {
        assert.ok(mid.r <= 58 && mid.b <= 68, `dark scroll@500px: clean cool-slate sheet without raw magenta video bleed (${JSON.stringify(mid)})`)
      }

      // PA Cockpit and Global BotsPage must NEVER inherit another session's wallpaper snapshot from body
      const hostsMotion = await readHostMetrics()
      for (const [hostName, hostMetric] of [['pa', hostsMotion.pa], ['global', hostsMotion.global]]) {
        assert.equal(hostMetric.bgImg, 'none', `${theme} ${hostName}: zero cross-session wallpaper snapshot bleed`)
        assert.equal(hostMetric.backdrop, 'none', `${theme} ${hostName}: zero backdrop-filter`)
        assert.equal(parseRgba(hostMetric.bg).a, 1, `${theme} ${hostName}: solid neutral bg-layer-1 (${hostMetric.bg})`)
        assert.equal(hostMetric.topbarBgImg, 'none', `${theme} ${hostName}: inner topbar has zero snapshot bleed`)
        assert.equal(parseRgba(hostMetric.wellBg).a, 1, `${theme} ${hostName}: grouping card is solid neutral fill`)
      }
    }
    await evalJs(`
      document.getElementById('content').style.background = '';
      document.getElementById('long-spacer').style.height = '0';
      document.getElementById('view').scrollTop = 0;
    `)

    // 3b. Regression: Option A .kode-import-dialog (solid #fcfdff/#161a26 fallback without poster,
    //     same-source soft-focus frosted poster glass with zero GPU blur on snapshot, Fluent Smoke 0.22/0.48 mask),
    //     while generic settings mask still darkens cleanly (Light 0.42 / Dark 0.64) in motion mode.
    await evalJs(`
      document.getElementById('import-portal').style.display = 'flex';
      document.getElementById('settings-mask').style.display = 'block';
    `)
    for (const theme of ['light', 'dark']) {
      await evalJs(`
        document.body.toggleAttribute('data-ds-dark-theme', ${theme === 'dark'});
        document.body.removeAttribute('data-kode-scene-motion');
        document.body.removeAttribute('data-kode-scene-glass');
      `)
      const staticModal = await evalJs(`(() => {
        const dlg = getComputedStyle(document.getElementById('import-dialog'));
        const tb = getComputedStyle(document.getElementById('import-toolbar'));
        const mask = getComputedStyle(document.getElementById('import-mask'));
        const maskAfter = getComputedStyle(document.getElementById('import-mask'), '::after');
        const settingsMask = getComputedStyle(document.getElementById('settings-mask'));
        return {
          dlgBg: dlg.backgroundColor,
          dlgBgImg: dlg.backgroundImage,
          dlgBorderColor: dlg.borderTopColor,
          dlgBorderWidth: dlg.borderTopWidth,
          dlgShadow: dlg.boxShadow,
          dlgBackdrop: dlg.backdropFilter,
          tbBg: tb.backgroundColor,
          maskBackdrop: mask.backdropFilter,
          maskAfterBg: maskAfter.backgroundColor,
          settingsMaskBg: settingsMask.backgroundColor,
        };
      })()`)
      assert.equal(parseRgba(staticModal.dlgBg).a, 1, `${theme} static: .kode-import-dialog is 100% solid opaque (${staticModal.dlgBg})`)
      assert.equal(staticModal.dlgBg, theme === 'light' ? 'rgb(252, 253, 255)' : 'rgb(22, 26, 38)', `${theme} static: .kode-import-dialog uses clean #fcfdff/#161a26 solid fallback`)
      assert.equal(staticModal.dlgBgImg, 'none', `${theme} static: .kode-import-dialog has no background-image`)
      assert.equal(staticModal.dlgBackdrop, 'none', `${theme} static: .kode-import-dialog uses zero backdrop-filter`)
      assert.equal(staticModal.dlgBorderWidth, '1px', `${theme} static: .kode-import-dialog has 1px border`)
      assert.ok(parseRgba(staticModal.dlgBorderColor).a > 0, `${theme} static: .kode-import-dialog border is visible`)
      assert.notEqual(staticModal.dlgShadow, 'none', `${theme} static: .kode-import-dialog has layered elevation shadow`)
      assert.equal(parseRgba(staticModal.tbBg).a, 1, `${theme} static: .kode-import-toolbar is 100% solid opaque (${staticModal.tbBg})`)
      assert.equal(staticModal.maskBackdrop, 'none', `${theme} static: import Fluent Smoke mask uses zero backdrop-filter`)

      await evalJs(`
        document.body.setAttribute('data-kode-scene-motion', '');
        document.body.setAttribute('data-kode-scene-glass', 'snapshot');
        document.body.style.setProperty('--kode-glass-blurred-poster', 'url("blob:http://127.0.0.1/fake-session-wallpaper")');
      `)
      const motionModal = await evalJs(`(() => {
        const dlg = getComputedStyle(document.getElementById('import-dialog'));
        const tb = getComputedStyle(document.getElementById('import-toolbar'));
        const mask = getComputedStyle(document.getElementById('import-mask'));
        const maskAfter = getComputedStyle(document.getElementById('import-mask'), '::after');
        const settingsMask = getComputedStyle(document.getElementById('settings-mask'));
        return {
          dlgBg: dlg.backgroundColor,
          dlgBgImg: dlg.backgroundImage,
          dlgBorderColor: dlg.borderTopColor,
          dlgBackdrop: dlg.backdropFilter,
          tbBg: tb.backgroundColor,
          maskBackdrop: mask.backdropFilter,
          maskAfterBg: maskAfter.backgroundColor,
          settingsMaskBg: settingsMask.backgroundColor,
          settingsMaskBackdrop: settingsMask.backdropFilter,
        };
      })()`)
      assert.equal(parseRgba(motionModal.dlgBg).a, 1, `${theme} snapshot: .kode-import-dialog retains solid backing under frosted poster`)
      assert.match(motionModal.dlgBgImg, /linear-gradient/, `${theme} snapshot: .kode-import-dialog paints Option A frosted veil`)
      assert.match(motionModal.dlgBgImg, /fake-session-wallpaper/, `${theme} snapshot: .kode-import-dialog layers same-source --kode-glass-blurred-poster`)
      assert.equal(motionModal.dlgBackdrop, 'none', `${theme} snapshot: .kode-import-dialog keeps zero live GPU backdrop-filter`)
      assert.equal(parseRgba(motionModal.tbBg).a, 0, `${theme} snapshot: .kode-import-toolbar stays transparent over frosted glass`)
      assert.equal(motionModal.maskBackdrop, 'none', `${theme} snapshot: import Fluent Smoke mask drops backdrop-filter`)
      assert.equal(motionModal.settingsMaskBackdrop, 'none', `${theme} motion: settings mask drops backdrop-filter`)

      const staticSettingsMaskA = parseRgba(staticModal.settingsMaskBg).a
      const staticImportMaskA = parseRgba(staticModal.maskAfterBg).a
      const motionImportMaskA = parseRgba(motionModal.maskAfterBg).a
      const motionSettingsMaskA = parseRgba(motionModal.settingsMaskBg).a
      const expectedSmokeA = theme === 'light' ? 0.22 : 0.48
      assert.ok(Math.abs(staticImportMaskA - expectedSmokeA) < 0.02, `${theme} static: import Fluent Smoke mask alpha ~${expectedSmokeA} (got ${staticImportMaskA})`)
      assert.ok(Math.abs(motionImportMaskA - expectedSmokeA) < 0.02, `${theme} snapshot: import Fluent Smoke mask alpha ~${expectedSmokeA} (got ${motionImportMaskA})`)
      assert.ok(motionSettingsMaskA > staticSettingsMaskA + 0.08, `${theme} motion: settings mask darkens background (${staticSettingsMaskA} -> ${motionSettingsMaskA})`)
      if (theme === 'light') {
        assert.ok(motionSettingsMaskA >= 0.40, `light motion: settings mask alpha >= 0.40 (got ${motionSettingsMaskA})`)
      } else {
        assert.ok(motionSettingsMaskA >= 0.60, `dark motion: settings mask alpha >= 0.60 (got ${motionSettingsMaskA})`)
        assert.ok(parseRgba(motionModal.dlgBorderColor).a >= 0.13, `dark snapshot: .kode-import-dialog border uses bright dark-theme stroke (${motionModal.dlgBorderColor})`)
      }

      // Fallback & missing-poster states: data-kode-scene-glass="fallback" and snapshot without --kode-glass-blurred-poster
      await evalJs(`
        document.body.setAttribute('data-kode-scene-glass', 'fallback');
        document.body.style.setProperty('--kode-glass-blurred-poster', 'url("blob:http://127.0.0.1/fake-session-wallpaper")');
      `)
      const fallbackModal = await evalJs(`(() => {
        const dlg = getComputedStyle(document.getElementById('import-dialog'));
        const tb = getComputedStyle(document.getElementById('import-toolbar'));
        return { dlgBg: dlg.backgroundColor, dlgBgImg: dlg.backgroundImage, dlgBackdrop: dlg.backdropFilter, tbBg: tb.backgroundColor };
      })()`)
      const expectedSolidBg = theme === 'light' ? 'rgb(252, 253, 255)' : 'rgb(22, 26, 38)'
      assert.equal(fallbackModal.dlgBg, expectedSolidBg, `${theme} fallback: solid ${expectedSolidBg}`)
      assert.equal(fallbackModal.dlgBgImg, 'none', `${theme} fallback: backgroundImage is none`)
      assert.equal(fallbackModal.dlgBackdrop, 'none', `${theme} fallback: zero backdrop-filter`)
      assert.equal(parseRgba(fallbackModal.tbBg).a, 1, `${theme} fallback: toolbar is 100% solid opaque`)

      await evalJs(`
        document.body.setAttribute('data-kode-scene-glass', 'snapshot');
        document.body.style.removeProperty('--kode-glass-blurred-poster');
      `)
      const noPosterModal = await evalJs(`(() => {
        const dlg = getComputedStyle(document.getElementById('import-dialog'));
        return { dlgBg: dlg.backgroundColor, dlgBgImg: dlg.backgroundImage, dlgBackdrop: dlg.backdropFilter };
      })()`)
      assert.equal(noPosterModal.dlgBg, expectedSolidBg, `${theme} snapshot-no-poster: solid backing ${expectedSolidBg}`)
      assert.match(noPosterModal.dlgBgImg, /,\s*none$/, `${theme} snapshot-no-poster: poster layer resolves to none (${noPosterModal.dlgBgImg})`)
      assert.doesNotMatch(noPosterModal.dlgBgImg, /fake-session-wallpaper/, `${theme} snapshot-no-poster: no poster URL`)
      assert.equal(noPosterModal.dlgBackdrop, 'none', `${theme} snapshot-no-poster: zero backdrop-filter`)
    }
    await evalJs(`
      document.getElementById('import-portal').style.display = 'none';
      document.getElementById('settings-mask').style.display = 'none';
    `)

    // 3c. Regression: P0 .has-banner.is-image::before strictly clipped inside topbar (never escapes 1280x800),
    //     P1 opaque outer canvas + ::after veil exclusion across conv (static/motion/hero) + PA + global (Light & Dark),
    //     and P1 sub-tab trigger/popover isolation from styles-partner.css translucent/snapshot rules.
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })
    const capturePngImg = async () => {
      await evalJs('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')
      const { data } = await cdp('Page.captureScreenshot', { format: 'png' })
      return decodePngPixels(Buffer.from(data, 'base64'))
    }
    const maxRgbDiff = (a, b) => Math.max(Math.abs(a.r - b.r), Math.abs(a.g - b.g), Math.abs(a.b - b.b))
    const hostAudit = { conv: {}, pa: {}, global: {}, subtab: {} }

    // 3c-1. In-Conversation host across Light/Dark x Static/Motion/Hero with real .has-banner.is-image + --kode-bot-banner-img
    await evalJs(`
      document.getElementById('phase-root').setAttribute('data-phase', 'active');
      document.getElementById('phase-root').setAttribute('data-kode-topbar', 'partner');
      document.getElementById('content').style.setProperty('--kode-scene-image', ${JSON.stringify(loudWallpaperUrl)});
      document.getElementById('pa-host').style.visibility = 'hidden';
      document.getElementById('global-host').style.visibility = 'hidden';
      document.getElementById('scroller').scrollTop = 0;
    `)
    for (const theme of ['light', 'dark']) {
      for (const mode of ['static', 'motion', 'hero']) {
        await evalJs(`(() => {
          document.body.toggleAttribute('data-ds-dark-theme', ${theme === 'dark'});
          document.body.setAttribute('data-kode-reading-mask', 'airy');
          document.documentElement.setAttribute('data-kode-reading-mask', 'airy');
          const content = document.getElementById('content');
          const video = document.getElementById('scene-video');
          content.setAttribute('data-kode-scene', '');
          content.setAttribute('data-content-phase', ${JSON.stringify(mode === 'hero' ? 'hero' : 'active')});
          const isMotion = ${mode === 'motion'};
          document.body.toggleAttribute('data-kode-scene-motion', isMotion);
          content.toggleAttribute('data-kode-scene-motion', isMotion);
          if (isMotion) {
            document.body.setAttribute('data-kode-scene-glass', 'snapshot');
            document.body.style.setProperty('--kode-glass-blurred-poster', ${JSON.stringify(loudWallpaperUrl)});
            video.style.display = 'block';
          } else {
            document.body.removeAttribute('data-kode-scene-glass');
            document.body.style.removeProperty('--kode-glass-blurred-poster');
            video.style.display = 'none';
          }
          const tb = document.getElementById('topbar');
          tb.classList.remove('has-banner', 'is-image');
          tb.style.removeProperty('--kode-bot-banner-img');
          document.getElementById('scroller').scrollTop = 0;
        })()`)

        const geom = await evalJs(`(() => {
          const tb = document.getElementById('topbar');
          const well = document.getElementById('well');
          const view = document.getElementById('view');
          const sheet = document.getElementById('sheet');
          const content = document.getElementById('content');
          const video = document.getElementById('scene-video');
          const rTb = tb.getBoundingClientRect();
          const rWell = well.getBoundingClientRect();
          const rView = view.getBoundingClientRect();
          const rSheet = sheet.getBoundingClientRect();
          const contentCs = getComputedStyle(content);
          return {
            tbRightX: Math.round(rTb.right - 28),
            tbMidY: Math.round(rTb.top + rTb.height / 2),
            wellCenterX: Math.round(rWell.left + rWell.width / 2),
            wellCenterY: Math.round(rWell.top + rWell.height / 2),
            wellLowerY: Math.round(rWell.bottom - 14),
            gutterLeftX: Math.round(rView.left + Math.max(8, (rSheet.left - rView.left) / 2)),
            gutterRightX: Math.round(rSheet.right + Math.max(8, (rView.right - rSheet.right) / 2)),
            gutterY: Math.round(rWell.top + 30),
            stageBgImg: contentCs.backgroundImage,
            videoOpacity: parseFloat(getComputedStyle(video).opacity),
          };
        })()`)
        assert.match(geom.stageBgImg, /radial-gradient\(/, `conv ${theme} ${mode}: L0 ambient stage layers radial-gradient veil`)
        assert.match(geom.stageBgImg, /url\(/, `conv ${theme} ${mode}: L0 ambient stage layers same-source poster/wallpaper`)
        assert.equal(geom.videoOpacity, 0, `conv ${theme} ${mode}: .kode-scene-video fades out to opacity: 0`)

        const imgNoBanner = await capturePngImg()
        const baseWellCenter = samplePngPixel(imgNoBanner, geom.wellCenterX, geom.wellCenterY)
        const baseWellLower = samplePngPixel(imgNoBanner, geom.wellCenterX, geom.wellLowerY)
        const baseTbRight = samplePngPixel(imgNoBanner, geom.tbRightX, geom.tbMidY)

        // Left gutter (over magenta wallpaper half) and right gutter (over green wallpaper half) must reflect the L0 soft-focus ambient stage (NOT dead solid black rgb(21,21,23) or solid white rgb(255,255,255))!
        const leftGutterPx = samplePngPixel(imgNoBanner, geom.gutterLeftX, geom.gutterY)
        const rightGutterPx = samplePngPixel(imgNoBanner, geom.gutterRightX, geom.gutterY)
        const stageAmbientDiff = maxRgbDiff(leftGutterPx, rightGutterPx)
        assert.ok(
          stageAmbientDiff >= 12,
          `conv ${theme} ${mode}: L0 ambient stage carries soft wallpaper hue instead of dead flat slab (left=${JSON.stringify(leftGutterPx)}, right=${JSON.stringify(rightGutterPx)}, diff=${stageAmbientDiff})`,
        )
        const gutterMaxDiff = stageAmbientDiff

        // Now attach real .has-banner.is-image + loud --kode-bot-banner-img to topbar
        await evalJs(`(() => {
          const tb = document.getElementById('topbar');
          tb.classList.add('has-banner', 'is-image');
          tb.style.setProperty('--kode-bot-banner-img', ${JSON.stringify(loudBannerUrl)});
        })()`)
        const bannerMetrics = await evalJs(`(() => {
          const tb = document.getElementById('topbar');
          const well = document.getElementById('well');
          const cs = getComputedStyle(tb);
          const before = getComputedStyle(tb, '::before');
          const r = tb.getBoundingClientRect();
          const rWell = well.getBoundingClientRect();
          return {
            position: cs.position,
            overflow: cs.overflow,
            tbHeight: +r.height.toFixed(2),
            tbWidth: +r.width.toFixed(2),
            beforeHeight: parseFloat(before.height) || 0,
            beforeWidth: parseFloat(before.width) || 0,
            tbRightX: Math.round(r.right - 28),
            tbMidY: Math.round(r.top + r.height / 2),
            wellCenterX: Math.round(rWell.left + rWell.width / 2),
            wellCenterY: Math.round(rWell.top + rWell.height / 2),
            wellLowerY: Math.round(rWell.bottom - 14),
          };
        })()`)
        assert.equal(bannerMetrics.position, 'relative', `conv ${theme} ${mode}: .has-banner topbar uses position: relative`)
        assert.equal(bannerMetrics.overflow, 'hidden', `conv ${theme} ${mode}: .has-banner topbar uses overflow: hidden`)
        assert.ok(
          bannerMetrics.beforeHeight > 0 && bannerMetrics.beforeHeight <= bannerMetrics.tbHeight + 2,
          `conv ${theme} ${mode}: ::before height (${bannerMetrics.beforeHeight}px) strictly clipped to topbar (${bannerMetrics.tbHeight}px)`,
        )
        assert.ok(
          bannerMetrics.beforeWidth > 0 && bannerMetrics.beforeWidth <= bannerMetrics.tbWidth + 2,
          `conv ${theme} ${mode}: ::before width (${bannerMetrics.beforeWidth}px) strictly clipped to topbar (${bannerMetrics.tbWidth}px)`,
        )

        const imgWithBanner = await capturePngImg()
        const withWellCenter = samplePngPixel(imgWithBanner, bannerMetrics.wellCenterX, bannerMetrics.wellCenterY)
        const withWellLower = samplePngPixel(imgWithBanner, bannerMetrics.wellCenterX, bannerMetrics.wellLowerY)
        const withTbRight = samplePngPixel(imgWithBanner, bannerMetrics.tbRightX, bannerMetrics.tbMidY)
        const swingCenter = maxRgbDiff(baseWellCenter, withWellCenter)
        const swingLower = maxRgbDiff(baseWellLower, withWellLower)
        const tbBannerDelta = maxRgbDiff(baseTbRight, withTbRight)
        assert.ok(tbBannerDelta >= 20, `conv ${theme} ${mode}: banner image actually renders inside topbar (delta=${tbBannerDelta})`)
        assert.ok(
          swingCenter <= 2 && swingLower <= 2,
          `conv ${theme} ${mode}: card center pixels unaffected by .has-banner.is-image::before (swingCenter=${swingCenter}, swingLower=${swingLower})`,
        )
        hostAudit.conv[`${theme}/${mode}`] = {
          beforeH: bannerMetrics.beforeHeight,
          topbarH: bannerMetrics.tbHeight,
          maxSwing: Math.max(swingCenter, swingLower),
          gutterMaxDiff,
          tbBannerDelta,
        }
      }
    }

    // 3c-2. PA Cockpit & Global BotsPage hosts (Light & Dark) with real .has-banner.is-image + --kode-bot-banner-img
    for (const [hostName, hostId, topbarId, wellId] of [
      ['pa', 'pa-host', 'pa-topbar', 'pa-well'],
      ['global', 'global-host', 'global-topbar', 'global-well'],
    ]) {
      await evalJs(`
        document.getElementById('phase-root').style.visibility = 'hidden';
        document.getElementById('pa-host').style.visibility = ${hostName === 'pa' ? "'visible'" : "'hidden'"};
        document.getElementById('global-host').style.visibility = ${hostName === 'global' ? "'visible'" : "'hidden'"};
        document.getElementById('pa-host').style.background = 'var(--dsw-alias-bg-base)';
        document.getElementById('global-host').style.background = 'var(--dsw-alias-bg-base)';
      `)
      for (const theme of ['light', 'dark']) {
        await evalJs(`(() => {
          document.body.toggleAttribute('data-ds-dark-theme', ${theme === 'dark'});
          const tb = document.getElementById(${JSON.stringify(topbarId)});
          tb.classList.remove('has-banner', 'is-image');
          tb.style.removeProperty('--kode-bot-banner-img');
        })()`)
        const g = await evalJs(`(() => {
          const tb = document.getElementById(${JSON.stringify(topbarId)});
          const well = document.getElementById(${JSON.stringify(wellId)});
          const rTb = tb.getBoundingClientRect();
          const rWell = well.getBoundingClientRect();
          return {
            tbRightX: Math.round(rTb.right - 28),
            tbMidY: Math.round(rTb.top + rTb.height / 2),
            wellCenterX: Math.round(rWell.left + rWell.width / 2),
            wellCenterY: Math.round(rWell.top + rWell.height / 2),
          };
        })()`)
        const imgNoBanner = await capturePngImg()
        const baseWell = samplePngPixel(imgNoBanner, g.wellCenterX, g.wellCenterY)
        const baseTb = samplePngPixel(imgNoBanner, g.tbRightX, g.tbMidY)

        await evalJs(`(() => {
          const tb = document.getElementById(${JSON.stringify(topbarId)});
          tb.classList.add('has-banner', 'is-image');
          tb.style.setProperty('--kode-bot-banner-img', ${JSON.stringify(loudBannerUrl)});
        })()`)
        const bm = await evalJs(`(() => {
          const tb = document.getElementById(${JSON.stringify(topbarId)});
          const well = document.getElementById(${JSON.stringify(wellId)});
          const cs = getComputedStyle(tb);
          const before = getComputedStyle(tb, '::before');
          const r = tb.getBoundingClientRect();
          const rWell = well.getBoundingClientRect();
          return {
            position: cs.position,
            overflow: cs.overflow,
            tbHeight: +r.height.toFixed(2),
            beforeHeight: parseFloat(before.height) || 0,
            tbRightX: Math.round(r.right - 28),
            tbMidY: Math.round(r.top + r.height / 2),
            wellCenterX: Math.round(rWell.left + rWell.width / 2),
            wellCenterY: Math.round(rWell.top + rWell.height / 2),
          };
        })()`)
        assert.equal(bm.position, 'relative', `${hostName} ${theme}: .has-banner topbar uses position: relative`)
        assert.equal(bm.overflow, 'hidden', `${hostName} ${theme}: .has-banner topbar uses overflow: hidden`)
        assert.ok(
          bm.beforeHeight > 0 && bm.beforeHeight <= bm.tbHeight + 2,
          `${hostName} ${theme}: ::before height (${bm.beforeHeight}px) strictly clipped to topbar (${bm.tbHeight}px)`,
        )

        const imgWithBanner = await capturePngImg()
        const withWell = samplePngPixel(imgWithBanner, bm.wellCenterX, bm.wellCenterY)
        const withTb = samplePngPixel(imgWithBanner, bm.tbRightX, bm.tbMidY)
        assert.ok(maxRgbDiff(baseTb, withTb) >= 20, `${hostName} ${theme}: banner image renders inside topbar`)
        assert.ok(
          maxRgbDiff(baseWell, withWell) <= 2,
          `${hostName} ${theme}: card center pixels unaffected by banner (maxSwing=${maxRgbDiff(baseWell, withWell)})`,
        )
        hostAudit[hostName][theme] = {
          beforeH: bm.beforeHeight,
          topbarH: bm.tbHeight,
          maxSwing: maxRgbDiff(baseWell, withWell),
          tbBannerDelta: maxRgbDiff(baseTb, withTb),
        }

        await evalJs(`(() => {
          const tb = document.getElementById(${JSON.stringify(topbarId)});
          tb.classList.remove('has-banner', 'is-image');
          tb.style.removeProperty('--kode-bot-banner-img');
        })()`)
      }
    }

    // 3c-3. Sub-tab triggers & popovers inside .kode-bot-settings stay 100% solid opaque without styles-partner.css bleed or snapshot posters
    await evalJs(`
      document.getElementById('phase-root').style.visibility = 'visible';
      document.getElementById('pa-host').style.visibility = 'hidden';
      document.getElementById('global-host').style.visibility = 'hidden';
      document.getElementById('topbar').classList.remove('has-banner', 'is-image');
      document.getElementById('topbar').style.removeProperty('--kode-bot-banner-img');
      document.getElementById('subtab-controls').style.display = 'block';
      document.getElementById('outside-controls').style.display = 'block';
    `)
    for (const theme of ['light', 'dark']) {
      for (const motion of [false, true]) {
        await evalJs(`
          document.body.toggleAttribute('data-ds-dark-theme', ${theme === 'dark'});
          document.body.toggleAttribute('data-kode-scene-motion', ${motion});
          document.getElementById('content').toggleAttribute('data-kode-scene-motion', ${motion});
          if (${motion}) {
            document.body.setAttribute('data-kode-scene-glass', 'snapshot');
            document.body.style.setProperty('--kode-glass-blurred-poster', 'url("blob:http://127.0.0.1/fake-session-wallpaper")');
          } else {
            document.body.removeAttribute('data-kode-scene-glass');
            document.body.style.removeProperty('--kode-glass-blurred-poster');
          }
        `)
        const sub = await evalJs(`(() => {
          const r = id => {
            const s = getComputedStyle(document.getElementById(id));
            return { bg: s.backgroundColor, bgImg: s.backgroundImage, backdrop: s.backdropFilter };
          };
          return {
            trigIn: r('del-trigger-in'),
            delPopIn: r('del-popover-in'),
            scopePopIn: r('scope-popover-in'),
            hubPopIn: r('hub-scope-popover-in'),
            trigOut: r('del-trigger-out'),
            delPopOut: r('del-popover-out'),
            scopePopOut: r('scope-popover-out'),
          };
        })()`)
        const tag = `${theme} ${motion ? 'motion+snapshot' : 'static'}`
        assert.ok(
          parseRgba(sub.trigIn.bg).a >= (theme === 'light' ? 0.99 : 0.65),
          `${tag}: .kode-del-select-trigger inside Plan B uses recessed L3 control fill (${sub.trigIn.bg})`,
        )
        assert.equal(sub.trigIn.backdrop, 'none', `${tag}: .kode-del-select-trigger inside Plan B has zero blur`)
        for (const [k, v] of [['delPopIn', sub.delPopIn], ['scopePopIn', sub.scopePopIn], ['hubPopIn', sub.hubPopIn]]) {
          assert.ok(parseRgba(v.bg).a >= 0.95, `${tag}: ${k} inside Plan B stays isolated solid-grade (.96) (${v.bg})`)
          assert.equal(v.bgImg, 'none', `${tag}: ${k} inside Plan B never receives wallpaper snapshot (${v.bgImg})`)
          assert.equal(v.backdrop, 'none', `${tag}: ${k} inside Plan B uses zero backdrop-filter`)
        }
        // Outside .kode-bot-settings, styles-partner.css glass & snapshot rules remain active
        assert.ok(parseRgba(sub.trigOut.bg).a < 0.75, `${tag}: external .kode-del-select-trigger keeps translucent L2 mist (${sub.trigOut.bg})`)
        if (motion) {
          if (theme === 'light') {
            assert.match(sub.delPopOut.bgImg, /blob:/, `${tag}: external .kode-del-floating-popover keeps snapshot poster`)
            assert.match(sub.scopePopOut.bgImg, /blob:/, `${tag}: external .kode-scope-popover keeps snapshot poster`)
          } else {
            assert.equal(parseRgba(sub.delPopOut.bg).a, 0, `${tag}: external .kode-del-floating-popover stays on snapshot rule path`)
            assert.equal(parseRgba(sub.scopePopOut.bg).a, 0, `${tag}: external .kode-scope-popover stays on snapshot rule path`)
          }
        } else {
          assert.match(sub.delPopOut.backdrop, /blur\(24px\)/, `${tag}: external .kode-del-floating-popover keeps glass blur`)
          assert.match(sub.scopePopOut.backdrop, /blur\(24px\)/, `${tag}: external .kode-scope-popover keeps glass blur`)
        }
        hostAudit.subtab[tag] = {
          trigAlpha: parseRgba(sub.trigIn.bg).a,
          delPopAlpha: parseRgba(sub.delPopIn.bg).a,
          scopePopAlpha: parseRgba(sub.scopePopIn.bg).a,
          hubPopAlpha: parseRgba(sub.hubPopIn.bg).a,
          bgImg: sub.delPopIn.bgImg,
        }
      }
    }
    t.diagnostic(JSON.stringify(hostAudit))
    await evalJs(`
      document.getElementById('subtab-controls').style.display = 'none';
      document.getElementById('outside-controls').style.display = 'none';
      document.getElementById('phase-root').removeAttribute('data-phase');
      document.getElementById('phase-root').removeAttribute('data-kode-topbar');
      document.getElementById('scene-video').style.display = 'none';
      document.body.removeAttribute('data-kode-reading-mask');
      document.documentElement.removeAttribute('data-kode-reading-mask');
      document.body.removeAttribute('data-kode-scene-motion');
      document.body.removeAttribute('data-kode-scene-glass');
      document.body.style.removeProperty('--kode-glass-blurred-poster');
      document.getElementById('content').removeAttribute('data-kode-scene-motion');
      document.getElementById('content').removeAttribute('data-content-phase');
      document.getElementById('content').style.removeProperty('--kode-scene-image');
    `)

    // 4. Accessibility fallbacks: prefers-reduced-transparency & prefers-contrast (Light & Dark)
    for (const feature of [
      { name: 'prefers-reduced-transparency', value: 'reduce' },
      { name: 'prefers-contrast', value: 'more' },
    ]) {
      await cdp('Emulation.setEmulatedMedia', { features: [feature] })
      for (const theme of ['light', 'dark']) {
        await evalJs(`document.body.toggleAttribute('data-ds-dark-theme', ${theme === 'dark'});`)
        const p = await readProbe()
        assert.equal(p.sheet.backdrop, 'none', `${feature.name} (${theme}): sheet disables backdrop-filter`)
        assert.equal(p.sheet.bgImg, 'none', `${feature.name} (${theme}): sheet removes snapshot background-image`)
        assert.equal(parseRgba(p.sheet.bg).a, 1, `${feature.name} (${theme}): sheet falls back to 100% solid fill`)
        assert.equal(parseRgba(p.well.bg).a, 1, `${feature.name} (${theme}): L2 well falls back to 100% solid fill`)
        assert.equal(parseRgba(p.input.bg).a, 1, `${feature.name} (${theme}): input falls back to 100% solid fill`)
        const sheetSolid = parseRgba(p.sheet.bg)
        const wellSolid = parseRgba(p.well.bg)
        assert.ok(contrastRatio(parseRgba(p.title.color), sheetSolid) >= 4.5, `${feature.name} (${theme}): title contrast >= 4.5:1`)
        assert.ok(contrastRatio(parseRgba(p.rowNote.color), wellSolid) >= 4.5, `${feature.name} (${theme}): note contrast >= 4.5:1`)
        if (feature.name === 'prefers-contrast') {
          assert.equal(p.sheet.borderWidth, '1px', `prefers-contrast (${theme}): sheet enforces explicit 1px border`)
          assert.equal(p.well.borderWidth, '1px', `prefers-contrast (${theme}): well enforces explicit 1px border`)
        }
      }
    }
    await cdp('Emulation.setEmulatedMedia', { features: [] })
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})
