import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { readAgentClientSource } from '../scripts/build-agent-client.js'
import { readSection } from '../scripts/client-section.js'
import { launchHeadlessChrome, resolveChrome } from './headless-chrome.js'

const srcDir = fileURLToPath(new URL('../src', import.meta.url))
const agentClientDir = fileURLToPath(new URL('../src/agent-client', import.meta.url))

function walkCodeFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) walkCodeFiles(full, out)
    else if (/\.(js|css)$/.test(name)) out.push(full)
  }
  return out
}

function findAll(node, pred, out = []) {
  if (node == null || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, pred, out)
    return out
  }
  if (pred(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, pred, out)
  return out
}

function loadClientHarness({ notificationsService } = {}) {
  return readAgentClientSource().then(source => {
    let plugin
    const registry = []
    const disposers = []
    let stateSlots = []
    let stateCursor = 0
    const react = {
      Fragment: Symbol.for('react.fragment'),
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
      useState: initial => {
        const idx = stateCursor++
        if (!(idx in stateSlots)) stateSlots[idx] = typeof initial === 'function' ? initial() : initial
        const set = value => {
          stateSlots[idx] = typeof value === 'function' ? value(stateSlots[idx]) : value
        }
        return [stateSlots[idx], set]
      },
      useEffect: () => {},
      useRef: value => ({ current: value }),
      useMemo: fn => fn(),
      useCallback: fn => fn,
      useId: () => 'p0-id',
      useSyncExternalStore: (subscribe, get) => {
        subscribe(() => {})
        return get()
      },
    }
    const primitives = new Proxy({}, {
      get: (_obj, key) => (key === 'useModalLayer' ? () => {} : key),
    })
    const env = {
      setTimeout: (...args) => setTimeout(...args).unref(),
      clearTimeout,
      setInterval: () => 0,
      clearInterval() {},
      AbortController,
      AbortSignal,
      URLSearchParams,
      CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail } },
      window: {
        addEventListener() {},
        removeEventListener() {},
        dispatchEvent() {},
        __ModuleLoader__: {
          load: def => { plugin = def.factory(name => (name === 'react' ? react : primitives)) },
        },
      },
      document: {
        documentElement: { hasAttribute: () => false, classList: { toggle() {}, remove() {} } },
        createElement: () => ({ remove() {}, setAttribute() {} }),
        head: { append() {} },
        body: { append() {} },
        addEventListener() {},
        removeEventListener() {},
      },
      fetch: async () => ({ ok: true, json: async () => ({}) }),
    }
    const keys = Object.keys(env)
    new Function('globalThis', ...keys, source)(env, ...keys.map(k => env[k]))
    const ctx = {
      kodeNotifications: notificationsService,
      locale: {
        register: () => () => {},
        bind: () => (key, params) => (params ? key.replace(/\{(\w+)\}/g, (m, n) => (n in params ? String(params[n]) : m)) : key),
        getSnapshot: () => ({ active: 'zh', revision: 1 }),
        subscribe: () => () => {},
      },
      provide(name, value) { this[name] = value },
      get(name) { return this[name] },
      sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {} }) } },
      remote: { $host: { isLoopback: true } },
      workspaces: {},
      layout: { selectPanel() {} },
      slots: {
        entries: name => registry.filter(row => row.options.name === name),
        subscribe: () => () => {},
        inject(_name, cb) {
          const res = cb()
          if (typeof res === 'function') disposers.push(res)
        },
        register(options, component) {
          const rec = { options, component }
          registry.push(rec)
          return () => {
            const i = registry.indexOf(rec)
            if (i >= 0) registry.splice(i, 1)
          }
        },
      },
      inject(_names, cb) { return cb(ctx) },
      effect(cb) {
        const res = cb()
        if (typeof res === 'function') disposers.push(res)
      },
    }
    plugin.apply(ctx)
    const expand = node => {
      if (node == null || typeof node !== 'object' || typeof node === 'boolean') return node
      if (Array.isArray(node)) return node.map(expand)
      if (node.type === react.Fragment) return { ...node, children: (node.children ?? []).map(expand) }
      if (typeof node.type === 'function') {
        const children = node.children?.length === 1 ? node.children[0] : node.children
        return expand(node.type({ ...(node.props ?? {}), ...(node.children?.length ? { children } : {}) }))
      }
      return { ...node, children: (node.children ?? []).map(expand) }
    }
    return {
      ctx,
      registry,
      render(fn) {
        stateCursor = 0
        return expand(fn())
      },
      resetHooks() {
        stateSlots = []
        stateCursor = 0
      },
      dispose() {
        for (const d of disposers) d()
      },
    }
  })
}

test('P0-1: agent-client.js imports all 15 DSH primitives and agent-controls.js provides thin Kode primitives', () => {
  const entry = readFileSync(join(srcDir, 'agent-client.js'), 'utf8')
  const requiredPrimitives = [
    'Switch', 'Checkbox', 'Input', 'InlineEditor', 'SegmentedControl',
    'SegmentedTabs', 'Pill', 'Tag', 'HoverCard', 'RiskConfirmation',
    'MenuSurface', 'MenuGroup', 'ShortcutKeys', 'ImageLightbox', 'ZoomControls',
  ]
  const importLine = entry.split('\n').find(line => line.includes("require('@deepseek-ai/dsh-client-ui-primitives')"))
  assert.ok(importLine, 'agent-client.js destructures @deepseek-ai/dsh-client-ui-primitives')
  for (const name of requiredPrimitives) {
    assert.match(importLine, new RegExp(`\\b${name}\\b`), `agent-client.js must import DSH primitive ${name}`)
  }

  const controls = readFileSync(join(agentClientDir, 'agent-controls.js'), 'utf8')
  for (const fn of ['KodeSelect', 'KodeSettingRow', 'KodeSearchInput', 'KodeTextarea', 'FastSwitch']) {
    assert.match(controls, new RegExp(`function ${fn}\\(`), `agent-controls.js must define ${fn}`)
  }
  assert.match(controls, /variant\s*=\s*'field'/, 'KodeSelect supports variant="field"|"pill"')
  assert.match(controls, /\bgroups\b/, 'KodeSelect supports option groups')
  assert.match(controls, /\bsearchable\b/, 'KodeSelect supports searchable menus')
  assert.match(controls, /h\(Switch,\s*\{/, 'FastSwitch delegates to DSH Switch')
})

test('P0-2: all 11 dangling --dsw-* CSS variables have zero references across src/ and memory digest active tab uses --dsw-alias-bg-layer-1', () => {
  const dangling = [
    '--dsw-alias-state-warning-primary',
    '--dsw-alias-border-l',
    '--dsw-alias-bg-surface-l1',
    '--dsw-font-mono',
    '--dsw-alias-accent-primary',
    '--dsw-font-family-mono',
    '--dsw-alias-bg-canvas',
    '--dsw-alias-label-quaternary',
    '--dsw-alias-state-danger-primary',
    '--dsw-alias-state-info-primary',
    '--dsw-alias-separator-primary',
  ]
  const hits = []
  for (const file of walkCodeFiles(srcDir)) {
    const content = readFileSync(file, 'utf8')
    for (const token of dangling) {
      const re = new RegExp(`${token}(?![a-zA-Z0-9_-])`, 'g')
      const matches = content.match(re)
      if (matches) hits.push(`${file}: ${token} (${matches.length})`)
    }
  }
  assert.deepEqual(hits, [], `dangling --dsw-* tokens remain in src/: ${hits.join(', ')}`)

  const memStyles = readFileSync(join(agentClientDir, 'memory-graph-styles.js'), 'utf8')
  assert.match(
    memStyles,
    /\.kode-digest-choices\{border:1px solid var\(--dsw-alias-border-l2\);border-radius:999px;background:var\(--dsw-alias-bg-module-platform\)\}/,
    'memory auto-digest segmented track uses --dsw-alias-bg-module-platform distinct from active pill',
  )
  assert.match(
    memStyles,
    /\.kode-digest-row \.kode-segmented button\[aria-pressed=true\]\{background:var\(--dsw-alias-bg-layer-1\)/,
    'memory auto-digest active segmented button uses valid --dsw-alias-bg-layer-1',
  )
})

test('P0-3: General Settings Notifications 4 rows render DSH Switch and Tag primitives', async () => {
  const updates = []
  let snapshot = { permission: 'default', completed: true, waiting: false, silentSubsessions: true }
  const service = {
    subscribe: () => () => {},
    getSnapshot: () => snapshot,
    update: patch => updates.push(patch),
    enable: async () => {},
    openSettings: async () => {},
  }
  const h = await loadClientHarness({ notificationsService: service })
  try {
    const notifSlot = h.ctx.slots.entries('settings.general.group.notifications.item')[0]
    assert.ok(notifSlot, 'General Settings notifications slot is registered')
    const tree = h.render(() => notifSlot.component({}))

    const tags = findAll(tree, n => n.type === 'Tag')
    assert.equal(tags.length, 1, 'status badge uses DSH Tag')
    assert.equal(tags[0].props.tone, 'neutral')
    assert.equal(findAll(tree, n => n.type === 'SettingsTag').length, 0, 'General notifications must not render legacy SettingsTag')

    const switches = findAll(tree, n => n.type === 'Switch')
    assert.equal(switches.length, 3, 'all 3 notification toggles use DSH Switch')
    assert.deepEqual(switches.map(s => s.props.label), ['会话完成', '等待操作', '子会话静默通知'])
    assert.deepEqual(switches.map(s => s.props.checked), [true, false, true])
    assert.ok(switches.every(s => typeof s.props.describedBy === 'string' && s.props.describedBy.startsWith('kode-notif-desc-')))
    assert.equal(findAll(tree, n => n.type === 'input' && n.props?.role === 'switch').length, 0)

    switches[1].props.onChange(true)
    assert.deepEqual(updates, [{ waiting: true }])

    snapshot = { ...snapshot, permission: 'denied' }
    const deniedTree = h.render(() => notifSlot.component({}))
    assert.equal(findAll(deniedTree, n => n.type === 'Tag')[0].props.tone, 'danger')

    snapshot = { ...snapshot, permission: 'granted' }
    const grantedTree = h.render(() => notifSlot.component({}))
    assert.equal(findAll(grantedTree, n => n.type === 'Tag')[0].props.tone, 'success')
  } finally {
    h.dispose()
  }
})

test('P0-4: all 6 legacy switch implementations are unified to DSH Switch including session-panel.js:2555', () => {
  const jsFiles = readdirSync(agentClientDir).filter(f => f.endsWith('.js'))
  const violations = []
  for (const file of jsFiles) {
    const text = readFileSync(join(agentClientDir, file), 'utf8')
    if (/type:\s*['"]checkbox['"][\s\S]{0,80}?role:\s*['"]switch['"]|role:\s*['"]switch['"][\s\S]{0,80}?type:\s*['"]checkbox['"]/.test(text)) {
      violations.push(`${file}: bare checkbox role=switch`)
    }
    if (/className:\s*['"][^'"]*\b(kode-fast-switch|kode-hub-switch|kode-pa-switch|kode-del-switch|kode-audit-switch-track)\b/.test(text)) {
      violations.push(`${file}: legacy custom switch class`)
    }
  }
  assert.deepEqual(violations, [], `legacy switches remain: ${violations.join('; ')}`)

  const sessionPanel = readFileSync(join(agentClientDir, 'session-panel.js'), 'utf8')
  const wtBlock = sessionPanel.slice(sessionPanel.indexOf('kode-session-worktree-switch'))
  assert.match(wtBlock, /h\(Switch,\s*\{[\s\S]*?只提 MR 不合入/, 'session-panel worktree MR-only toggle uses DSH Switch')
  assert.doesNotMatch(wtBlock, /type:\s*['"]checkbox['"]/, 'session-panel worktree switch has no bare checkbox')
})

test('P0-5: Settings modal has zero bare <select> controls and uses KodeSelect', () => {
  const settingsFiles = [
    'settings-page.js',
    'agent-appearance-and-model.js',
    'delegation-settings.js',
    'host-settings.js',
    'integration-hub.js',
    'wecom-settings.js',
    'tapd-settings.js',
    'pa-governance.js',
  ]
  for (const file of settingsFiles) {
    const text = readFileSync(join(agentClientDir, file), 'utf8')
    assert.doesNotMatch(text, /h\(['"]select['"]/, `${file} must not render bare <select>`)
  }
  const memoryPage = readFileSync(join(agentClientDir, 'memory-page.js'), 'utf8')
  const digestSlice = memoryPage.slice(
    memoryPage.indexOf('  function DigestSettings('),
    memoryPage.indexOf('  function KodeMemoryPage('),
  )
  assert.doesNotMatch(digestSlice, /h\(['"]select['"]/, 'DigestSettings in memory-page.js must not render bare <select>')
  assert.equal((digestSlice.match(/h\(KodeSelect,/g) ?? []).length, 2, 'DigestSettings renders 2 KodeSelect controls')

  const settingsPage = readFileSync(join(agentClientDir, 'settings-page.js'), 'utf8')
  assert.match(settingsPage, /variant:\s*'pill',\s*align:\s*'end'/, 'inline settings selects align to pill + align="end"')
})

test('P0-6: KodeSettingsPanel removes 2px blue bar, uses SegmentedControl for subtabs and Button for back navigation', () => {
  const settingsCss = readFileSync(join(agentClientDir, 'styles-settings.css'), 'utf8')
  const activeRailRule = settingsCss.match(/\.kode-settings-rail-cell\.is-active\{[^}]*\}/)?.[0] ?? ''
  assert.ok(activeRailRule, '.kode-settings-rail-cell.is-active rule exists')
  assert.doesNotMatch(activeRailRule, /inset\s+2px/, 'active rail cell must not draw 2px blue bar')

  const settingsPage = readFileSync(join(agentClientDir, 'settings-page.js'), 'utf8')
  const dshSub = settingsPage.slice(
    settingsPage.indexOf('  function KodeDshSubSettings('),
    settingsPage.indexOf('  function KodeSettingsPanel('),
  )
  assert.match(dshSub, /h\(SegmentedControl,\s*\{/, 'KodeDshSubSettings uses DSH SegmentedControl')
  assert.doesNotMatch(dshSub, /kode-settings-subtab\b/, 'KodeDshSubSettings removes hand-written subtab buttons')
  assert.match(dshSub, /id:\s*`kode-dsh-sub-\$\{tab\}-panel`/, 'KodeDshSubSettings wires tabpanel id to match SegmentedControl aria-controls')
  assert.match(dshSub, /'aria-labelledby':\s*`kode-dsh-sub-\$\{tab\}`/, 'KodeDshSubSettings wires tabpanel aria-labelledby to match SegmentedControl tab id')

  const panel = settingsPage.slice(
    settingsPage.indexOf('  function KodeSettingsPanel('),
    settingsPage.indexOf('  function KodeSettingsShell('),
  )
  assert.match(panel, /h\(Button,\s*\{[\s\S]*?className:\s*'kode-settings-back-btn'/, 'breadcrumb back button uses DSH Button')
})

test('P0 visual contrast & rendering check across light and dark themes (headless Chrome)', { skip: !resolveChrome() && 'headless Chrome unavailable' }, async () => {
  const stylesSrc = readSection('styles.js')
  const cssStart = stylesSrc.indexOf('style.textContent = `')
  const cssEnd = stylesSrc.lastIndexOf('`')
  const mainCss = stylesSrc.slice(cssStart + 'style.textContent = `'.length, cssEnd)
  const graphSrc = readFileSync(join(agentClientDir, 'memory-graph-styles.js'), 'utf8')
  const graphStart = graphSrc.indexOf('memoryGraphStyle.textContent = `')
  const graphEnd = graphSrc.lastIndexOf('`')
  const graphCss = graphSrc.slice(graphStart + 'memoryGraphStyle.textContent = `'.length, graphEnd)

  const chrome = await launchHeadlessChrome({
    flags: ['--no-sandbox', '--disable-gpu', '--window-size=1024,768'],
    prefix: 'kode-dsh-builtin-p0-',
  })
  let ws
  try {
    const targets = await (await fetch(`http://127.0.0.1:${chrome.port}/json/list`)).json()
    const pageTarget = targets.find(t => t.type === 'page') ?? targets[0]
    ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', reject, { once: true })
    })
    let seq = 0
    const pending = new Map()
    ws.addEventListener('message', event => {
      const msg = JSON.parse(String(event.data))
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message))
        else resolve(msg.result)
      }
    })
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++seq
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })

    const html = `<!doctype html><html><head><meta charset="utf-8"><style>
      /* Real upstream @deepseek-ai/dsh-client-ui-theme design-platform.css RGB tokens */
      :root{
        --dsw-alias-bg-base:rgb(255, 255, 255);
        --dsw-alias-bg-layer-1:rgb(255, 255, 255);
        --dsw-alias-bg-layer-2:rgb(255, 255, 255);
        --dsw-alias-bg-module-platform:rgb(245, 246, 247);
        --dsw-alias-settings-card-fill:rgb(255, 255, 255);
        --dsw-alias-settings-card-stroke:rgba(15, 17, 21, 0.10);
        --dsw-alias-border-l2:rgba(15, 17, 21, 0.10);
        --dsw-alias-border-l3:rgba(15, 17, 21, 0.18);
        --dsw-alias-border-l4:rgba(15, 17, 21, 0.22);
        --dsw-alias-interactive-bg-hover:rgba(38, 49, 72, 0.06);
        --dsw-specific-sidebar-nav-item-active:rgb(235, 238, 242);
        --dsw-alias-label-primary:rgb(15, 17, 21);
        --dsw-alias-label-secondary:rgb(97, 102, 107);
        --dsw-alias-label-tertiary:rgb(129, 133, 140);
        --dsw-alias-state-business-primary:rgb(59, 113, 232);
        --dsw-alias-state-warn-primary:rgb(217, 119, 6);
        --dsw-radius-md:8px;
        --dsw-radius-sm:6px;
        --dsw-radius-panel:18px;
        --dsw-elevation-prominent:0 20px 50px rgba(16, 28, 53, 0.14);
      }
      body[data-ds-dark-theme]{
        --dsw-alias-bg-base:rgb(21, 21, 23);
        --dsw-alias-bg-layer-1:rgb(35, 35, 36);
        --dsw-alias-bg-layer-2:rgb(44, 44, 46);
        --dsw-alias-bg-module-platform:rgb(53, 54, 56);
        --dsw-alias-settings-card-fill:rgb(44, 44, 46);
        --dsw-alias-settings-card-stroke:rgba(255, 255, 255, 0.10);
        --dsw-alias-border-l2:rgba(255, 255, 255, 0.10);
        --dsw-alias-border-l3:rgba(255, 255, 255, 0.18);
        --dsw-alias-border-l4:rgba(255, 255, 255, 0.22);
        --dsw-alias-interactive-bg-hover:rgba(255, 255, 255, 0.08);
        --dsw-specific-sidebar-nav-item-active:rgb(67, 69, 74);
        --dsw-alias-label-primary:rgb(249, 250, 251);
        --dsw-alias-label-secondary:rgb(207, 211, 214);
        --dsw-alias-label-tertiary:rgb(173, 178, 184);
        --dsw-alias-state-business-primary:rgb(85, 150, 255);
        --dsw-alias-state-warn-primary:rgb(245, 158, 11);
      }
      body{margin:0;padding:16px;font:14px/22px -apple-system,BlinkMacSystemFont,"SF Pro Text",sans-serif;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary)}
      ${mainCss}
      ${graphCss}
    </style></head><body>
      <div class="kode-settings-panel" style="position:relative;height:360px">
        <div class="kode-settings-nav-title">设置</div>
        <nav class="kode-settings-rail">
          <button id="rail-active" type="button" class="kode-settings-rail-cell is-active">通用设置</button>
        </nav>
        <div class="kode-settings-shell-header"></div>
        <div class="kode-settings-shell-options">
          <div class="kode-general-notifications">
            <div id="notif-row" class="kode-integration-row kode-setting-row">
              <span class="kode-setting-row-copy">
                <strong id="notif-title" class="kode-setting-row-title">会话完成</strong>
                <span id="notif-desc" class="kode-config-note kode-setting-row-desc">主动停止和执行失败不提醒</span>
              </span>
            </div>
          </div>
          <div class="kode-select kode-select-pill">
            <button id="pill-select" type="button" class="kode-select-trigger is-pill"><span>今日 Token</span></button>
          </div>
          <div class="kode-digest-row">
            <div id="digest-track" class="kode-segmented kode-digest-choices">
              <button id="digest-active" type="button" aria-pressed="true">10m</button>
              <button type="button" aria-pressed="false">15m</button>
            </div>
          </div>
        </div>
      </div>
    </body></html>`

    await cdp('Page.enable')
    await cdp('Page.setDocumentContent', { frameId: pageTarget.id, html })

    for (const theme of ['light', 'dark']) {
      const evalRes = await cdp('Runtime.evaluate', {
        returnByValue: true,
        expression: `(() => {
          document.body.toggleAttribute('data-ds-dark-theme', ${theme === 'dark'})
          document.body.offsetHeight
          for (const anim of document.getAnimations()) { if ('transitionProperty' in anim) anim.finish() }
          const parse = str => {
            const m = /rgba?\\(([^)]+)\\)/.exec(str || '')
            if (!m) return null
            const p = m[1].split(/[\\s,/]+/).filter(Boolean).map(Number)
            return { r: p[0], g: p[1], b: p[2], a: p.length >= 4 ? p[3] : 1 }
          }
          const lum = c => {
            const f = v => { const n = v / 255; return n <= 0.04045 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4) }
            return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b)
          }
          const ratio = (fg, bg) => {
            const l1 = Math.max(lum(fg), lum(bg)), l2 = Math.min(lum(fg), lum(bg))
            return +((l1 + 0.05) / (l2 + 0.05)).toFixed(2)
          }
          const effBg = el => {
            const layers = []
            for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
              const c = parse(getComputedStyle(cur).backgroundColor)
              if (c && c.a > 0) layers.push(c)
              if (c && c.a >= 0.99) break
            }
            let out = { r: 255, g: 255, b: 255 }
            for (let i = layers.length - 1; i >= 0; i--) {
              const l = layers[i]
              out = { r: l.r * l.a + out.r * (1 - l.a), g: l.g * l.a + out.g * (1 - l.a), b: l.b * l.a + out.b * (1 - l.a) }
            }
            return out
          }
          const inspect = id => {
            const el = document.getElementById(id), s = getComputedStyle(el)
            const bg = parse(s.backgroundColor), fg = parse(s.color)
            return {
              bg: s.backgroundColor,
              bgAlpha: bg ? bg.a : 0,
              boxShadow: s.boxShadow,
              borderTopWidth: s.borderTopWidth,
              fontSize: s.fontSize,
              height: Math.round(el.getBoundingClientRect().height),
              contrast: fg ? ratio(fg, effBg(el)) : 0,
            }
          }
          return {
            railActive: inspect('rail-active'),
            notifTitle: inspect('notif-title'),
            notifDesc: inspect('notif-desc'),
            pillSelect: inspect('pill-select'),
            digestTrack: inspect('digest-track'),
            digestActive: inspect('digest-active'),
          }
        })()`,
      })
      const snap = evalRes.result.value
      assert.equal(snap.railActive.boxShadow, 'none', `${theme}: active rail item has no 2px blue bar`)
      assert.ok(snap.railActive.contrast >= 4.5, `${theme}: active rail contrast ${snap.railActive.contrast} >= 4.5`)
      assert.equal(snap.notifTitle.fontSize, '14px', `${theme}: notification row title is 14px`)
      assert.equal(snap.notifDesc.fontSize, '12px', `${theme}: notification row desc is 12px`)
      assert.ok(snap.notifTitle.contrast >= 4.5, `${theme}: notification title contrast ${snap.notifTitle.contrast} >= 4.5`)
      assert.ok(snap.notifDesc.contrast >= 4.5, `${theme}: notification description contrast ${snap.notifDesc.contrast} >= 4.5`)
      assert.equal(snap.pillSelect.height, 36, `${theme}: KodeSelect pill trigger is 36px high`)
      assert.equal(snap.pillSelect.borderTopWidth, '0px', `${theme}: KodeSelect pill trigger is borderless`)
      assert.ok(snap.pillSelect.contrast >= 4.5, `${theme}: KodeSelect pill contrast ${snap.pillSelect.contrast} >= 4.5`)
      assert.ok(snap.digestActive.bgAlpha > 0, `${theme}: active digest segmented button has non-transparent fill`)
      assert.notEqual(snap.digestTrack.bg, snap.digestActive.bg, `${theme}: digest segmented track (${snap.digestTrack.bg}) differs from active pill (${snap.digestActive.bg})`)
      assert.ok(snap.digestActive.contrast >= 4.5, `${theme}: active digest segmented button contrast ${snap.digestActive.contrast} >= 4.5`)
    }
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})
