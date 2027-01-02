import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { readAgentClientSource } from '../scripts/build-agent-client.js'
import { launchHeadlessChrome, resolveChrome } from './headless-chrome.js'

const CHROME_PATH = resolveChrome()
const settingsCss = readFileSync(new URL('../src/agent-client/styles-settings.css', import.meta.url), 'utf8')
const partnerCss = readFileSync(new URL('../src/agent-client/styles-partner.css', import.meta.url), 'utf8')

async function renderSettingsSectionsHtml({ worktreeRootDir = '' } = {}) {
  const source = await readAgentClientSource()
  let plugin
  const registry = []
  let pendingEffects = []
  let collectEffects = false

  const react = {
    Fragment: Symbol.for('react.fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState: initial => {
      let value = typeof initial === 'function' ? initial() : initial
      return [value, next => { value = typeof next === 'function' ? next(value) : next }]
    },
    useEffect: fn => { if (collectEffects) pendingEffects.push(fn) },
    useRef: value => ({ current: value }),
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useId: () => 'uid',
    useSyncExternalStore: (_sub, get) => get(),
  }

  const Button = ({ children, className = '', variant = 'outline', size = 'md', type = 'button', disabled, ...rest }) =>
    react.createElement('button', {
      type,
      disabled,
      className: `dsh_button _button ${variant === 'primary' ? '_primary' : '_outline'} ${size === 'sm' ? '_sm' : ''} ${className}`.trim(),
      ...rest,
    }, children)

  const Switch = ({ checked, disabled, label, className = '' }) =>
    react.createElement('button', {
      type: 'button',
      role: 'switch',
      'aria-checked': Boolean(checked),
      'aria-label': label,
      disabled,
      className: `dsh_switch ${className}`.trim(),
    })

  const Menu = ({ anchor, trigger, align }) =>
    react.createElement('div', { className: 'Menu_root', 'data-align': align }, anchor ?? trigger)

  const Icon = name => ({ size = 16, className = '' } = {}) =>
    react.createElement('svg', { width: size, height: size, className, 'data-icon': name, 'aria-hidden': true })

  const primitives = new Proxy({}, {
    get: (_obj, key) => {
      if (key === 'Button') return Button
      if (key === 'Switch') return Switch
      if (key === 'Menu') return Menu
      if (key === 'Tag') return ({ tone = 'neutral', children }) => react.createElement('span', { className: 'dsh_tag', 'data-tone': tone }, children)
      if (key === 'Tooltip') return ({ children }) => children
      if (key === 'Modal') return () => null
      if (key === 'Input') return ({ className = '', ...rest }) => react.createElement('div', { className: `dsh_wrap ${className}`.trim() }, react.createElement('input', { className: 'dsh_input', ...rest }))
      if (key === 'useModalLayer') return () => {}
      if (typeof key === 'string' && key.startsWith('Icon')) return Icon(key)
      return ({ children }) => react.createElement('span', null, children)
    },
  })

  const doc = {
    documentElement: { hasAttribute: () => false, classList: { toggle() {}, remove() {} } },
    createElement: () => ({ remove() {}, setAttribute() {} }),
    head: { append() {} },
    body: { append() {} },
    addEventListener() {},
    removeEventListener() {},
  }
  const win = {
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    __ModuleLoader__: { load: def => { plugin = def.factory(name => (name === 'react' ? react : primitives)) } },
  }

  const integrationsPayload = {
    settings: {
      auto_resume_interrupted: true,
      auto_archive_delegated_sessions: true,
      session_lifecycle_enabled: true,
      session_idle_minutes: 1440,
      session_archive_retention_days: 30,
      session_max_children: 10,
      session_recent_days: 7,
      worktree_root_dir: worktreeRootDir,
      worktree_auto_cleanup: true,
      worktree_cleanup_ttl_hours: 72,
      worktree_auto_prune: true,
      delegation_auto_scope: 'partners',
      delegation_trigger_prompt: '',
      messaging_enabled: true,
      session_naming_prompt: '',
    },
    delegationTrigger: { defaultPrompt: 'Delegate specialist subtasks to matching roles.' },
    sessionNaming: { defaultPrompt: 'Use Intent-Detail.' },
  }
  const agentsPayload = {
    configuredDefaultProfileId: 'codex',
    profiles: [
      { id: 'codex', name: 'Codex', type: 'codex', origin: 'builtin' },
      { id: 'claude', name: 'Claude Code', type: 'claude', origin: 'builtin' },
    ],
    types: { codex: { name: 'Codex', executable: 'codex' } },
  }
  const rolesPayload = { revision: 1, roles: [] }
  const quotaPayload = {
    backends: [
      { backend: 'codex', status: 'ok', plan: 'Pro', windows: [{ remaining_percent: 80 }] },
      { backend: 'claude', status: 'ok', plan: 'Max', windows: [{ remaining_percent: 60 }] },
    ],
  }

  const env = {
    setTimeout: (...args) => setTimeout(...args).unref(),
    clearTimeout,
    setInterval: () => 0,
    clearInterval() {},
    AbortController,
    AbortSignal,
    URLSearchParams,
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail } },
    window: win,
    document: doc,
    fetch: async url => {
      const s = String(url)
      const jsonRes = body => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => JSON.stringify(body), json: async () => body })
      if (s.includes('/api/kode/integrations')) return jsonRes(integrationsPayload)
      if (s.includes('/api/kode/agents')) return jsonRes(agentsPayload)
      if (s.includes('/api/kode/delegation-roles')) return jsonRes(rolesPayload)
      if (s.includes('/api/kode/model-quota')) return jsonRes(quotaPayload)
      return jsonRes({})
    },
  }
  const envKeys = Object.keys(env)
  new Function('globalThis', ...envKeys, source)(env, ...envKeys.map(k => env[k]))

  const locale = {
    register: () => () => {},
    bind: () => (key, params) => (params ? key.replace(/\{(\w+)\}/g, (m, n) => (n in params ? String(params[n]) : m)) : key),
    getSnapshot: () => ({ active: 'zh', revision: 1 }),
    subscribe: () => () => {},
  }
  const ctx = {
    locale,
    kodeInterface: {
      subscribe: () => () => {},
      getSnapshot: () => ({ tokenIsland: true, tokenPeriod: 'today', tokenMetric: 'tokens', quotaMode: 'auto', autoIncludeNew: true }),
      update() {},
    },
    provide(name, value) { this[name] = value },
    get(name) { return this[name] },
    sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {} }) } },
    remote: { $host: { isLoopback: true } },
    workspaces: {},
    layout: { selectPanel() {} },
    slots: {
      entries: name => registry.filter(r => r.options.name === name),
      subscribe: () => () => {},
      inject(_n, cb) { const res = cb(); if (res?.next) for (const _ of res) {} },
      register(options, component) { registry.push({ options, component }); return () => {} },
    },
    inject(_names, cb) { return cb(ctx) },
    effect(cb) { cb() },
  }

  plugin.apply(ctx)

  function expand(node) {
    if (node == null || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(expand)
    if (node.type === react.Fragment) return (node.children ?? []).map(expand)
    if (typeof node.type === 'function') {
      const ch = node.children?.length === 1 ? node.children[0] : node.children
      return expand(node.type({ ...(node.props ?? {}), ...(node.children?.length ? { children: ch } : {}) }))
    }
    return { type: node.type, props: node.props ?? {}, children: (node.children ?? []).map(expand) }
  }

  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  const voidTags = new Set(['input', 'img', 'br', 'hr'])
  function toHtml(node) {
    if (node == null || node === false) return ''
    if (typeof node === 'string') return esc(node)
    if (Array.isArray(node)) return node.map(toHtml).join('')
    const tag = String(node.type)
    const attrs = []
    for (const [k, v] of Object.entries(node.props ?? {})) {
      if (v == null || v === false || k === 'children' || k === 'key' || k === 'ref' || k.startsWith('on')) continue
      if (k === 'className') { if (v) attrs.push(`class="${esc(v)}"`); continue }
      if (k === 'style' && typeof v === 'object') {
        const css = Object.entries(v).map(([sk, sv]) => `${sk.startsWith('--') ? sk : sk.replace(/[A-Z]/g, m => '-' + m.toLowerCase())}:${sv}`).join(';')
        if (css) attrs.push(`style="${esc(css)}"`)
        continue
      }
      if (v === true) { attrs.push(k === 'disabled' || k === 'checked' || k === 'required' ? k : `${k}="true"`); continue }
      attrs.push(`${k}="${esc(v)}"`)
    }
    const open = `<${tag}${attrs.length ? ' ' + attrs.join(' ') : ''}>`
    if (voidTags.has(tag)) return open
    return `${open}${(node.children ?? []).map(toHtml).join('')}</${tag}>`
  }

  const entryById = id => registry.find(r => r.options?.id === id)?.component
  const renderSection = id => {
    const comp = entryById(id)
    assert.ok(comp, `registered section ${id}`)
    return expand(comp({ sessions: ctx.sessions, slots: ctx.slots, close: () => {} }))
  }

  collectEffects = true
  renderSection('kode-agents')
  renderSection('kode-collab')
  renderSection('kode-sessions')
  for (const fn of pendingEffects.splice(0)) { try { fn() } catch {} }
  await new Promise(resolve => setTimeout(resolve, 60))

  collectEffects = false
  return {
    agents: toHtml(renderSection('kode-agents')),
    collab: toHtml(renderSection('kode-collab')),
    sessions: toHtml(renderSection('kode-sessions')),
  }
}

test('Settings sections keep right-edge alignment (<= 1px), single-line Worktree controls, pill-styled notch trigger, footnote clearance, and zero double padding at 1280px & 900px', { skip: !CHROME_PATH }, async () => {
  const [defaultSections, customWorktreeSections] = await Promise.all([
    renderSettingsSectionsHtml({ worktreeRootDir: '' }),
    renderSettingsSectionsHtml({ worktreeRootDir: '/data/kode/worktrees' }),
  ])

  const html = `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<style>
  :root {
    --dsw-alias-bg-base: #ffffff;
    --dsw-alias-bg-layer-1: #ffffff;
    --dsw-alias-bg-layer-2: #f8fafc;
    --dsw-alias-bg-module-platform: #f1f5f9;
    --dsw-alias-settings-card-fill: #ffffff;
    --dsw-alias-settings-card-stroke: rgba(15, 23, 42, 0.12);
    --dsw-alias-border-l1: rgba(15, 23, 42, 0.22);
    --dsw-alias-border-l2: rgba(15, 23, 42, 0.12);
    --dsw-alias-border-l3: rgba(15, 23, 42, 0.14);
    --dsw-alias-label-primary: #0f172a;
    --dsw-alias-label-secondary: #475569;
    --dsw-alias-label-tertiary: #64748b;
    --dsw-alias-interactive-bg-hover: rgba(15, 23, 42, 0.06);
    --dsw-alias-state-business-primary: #2563eb;
    --dsw-radius-sm: 6px;
    --dsw-radius-md: 8px;
    --dsw-radius-lg: 10px;
    --dsw-radius-xl: 12px;
    --dsw-radius-panel: 16px;
  }
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/22px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; color: var(--dsw-alias-label-primary); background: #e2e8f0; }
  button.dsh_button { display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 32px; padding: 0 12px; border-radius: 8px; border: 1px solid rgba(15,23,42,.18); background: transparent; font: inherit; font-size: 13px; color: inherit; white-space: nowrap; }
  button.dsh_button._sm { height: 28px; padding: 0 10px; font-size: 12px; }
  button.dsh_switch { width: 36px; height: 20px; border-radius: 999px; border: 0; background: #cbd5e1; flex: none; padding: 0; }
  ${settingsCss}
  ${partnerCss}
  .kode-settings-overlay { position: static; padding: 16px; }
  .kode-settings-panel { height: auto; max-height: none; overflow: visible; }
  .kode-settings-shell-options { overflow: visible; }
</style>
</head>
<body>
  <div class="kode-settings-overlay">
    <div class="kode-settings-panel" id="panel-agents">
      <div class="kode-settings-nav-title">设置</div>
      <div class="kode-settings-rail"></div>
      <div class="kode-settings-shell-header"></div>
      <div class="kode-settings-shell-options">${defaultSections.agents}</div>
    </div>
  </div>
  <div class="kode-settings-overlay">
    <div class="kode-settings-panel" id="panel-collab">
      <div class="kode-settings-nav-title">设置</div>
      <div class="kode-settings-rail"></div>
      <div class="kode-settings-shell-header"></div>
      <div class="kode-settings-shell-options">${defaultSections.collab}</div>
    </div>
  </div>
  <div class="kode-settings-overlay">
    <div class="kode-settings-panel" id="panel-sessions">
      <div class="kode-settings-nav-title">设置</div>
      <div class="kode-settings-rail"></div>
      <div class="kode-settings-shell-header"></div>
      <div class="kode-settings-shell-options">${defaultSections.sessions}</div>
    </div>
  </div>
  <div class="kode-settings-overlay">
    <div class="kode-settings-panel" id="panel-sessions-custom-wt">
      <div class="kode-settings-nav-title">设置</div>
      <div class="kode-settings-rail"></div>
      <div class="kode-settings-shell-header"></div>
      <div class="kode-settings-shell-options">${customWorktreeSections.sessions}</div>
    </div>
  </div>
  <div class="kode-settings-overlay">
    <div class="kode-settings-panel" id="panel-field-controls">
      <div class="kode-settings-nav-title">设置</div>
      <div class="kode-settings-rail"></div>
      <div class="kode-settings-shell-header"></div>
      <div class="kode-settings-shell-options">
        <div class="kode-settings-page kode-settings-flat">
          <div class="kode-settings-card">
            <div class="kode-integration-row kode-settings-select-row">
              <span><strong>运行 Agent</strong></span>
              <div id="full-field-ctrl" class="kode-settings-row-control">
                <div class="kode-field"><button type="button" class="kode-field-select"><span>Codex</span></button></div>
              </div>
            </div>
            <div class="kode-integration-row">
              <span><strong>名字</strong></span>
              <div id="bot-input-ctrl" class="kode-settings-row-control kode-bot-row-control">
                <input class="kode-bot-input" type="text" value="小研">
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</body>
</html>`

  const chrome = await launchHeadlessChrome({
    flags: ['--no-sandbox', '--disable-gpu', '--window-size=1280,1400'],
    prefix: 'kode-settings-layout-alignment-',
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
    ws.addEventListener('message', ev => {
      const msg = JSON.parse(ev.data)
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message))
        else resolve(msg.result)
      }
    })
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
    const evalJson = async expression => {
      const { result, exceptionDetails } = await cdp('Runtime.evaluate', { expression, returnByValue: true })
      if (exceptionDetails) throw new Error(exceptionDetails.text || 'evaluate error')
      return result.value
    }

    await cdp('Page.enable')
    await cdp('Runtime.enable')
    const { frameTree } = await cdp('Page.getFrameTree')
    await cdp('Page.setDocumentContent', { frameId: frameTree.frame.id, html })

    for (const width of [1280, 900]) {
      await cdp('Emulation.setDeviceMetricsOverride', { width, height: 1800, deviceScaleFactor: 1, mobile: false })
      for (const theme of ['light', 'dark']) {
        const m = await evalJson(`(() => {
          if (${JSON.stringify(theme)} === 'dark') document.body.setAttribute('data-ds-dark-theme', '')
          else document.body.removeAttribute('data-ds-dark-theme')
          document.body.offsetHeight

          const round = v => Math.round(v * 10) / 10
          const cardInnerRight = card => {
            const r = card.getBoundingClientRect()
            const cs = getComputedStyle(card)
            return r.right - parseFloat(cs.paddingRight) - parseFloat(cs.borderRightWidth)
          }
          const cardInnerLeft = card => {
            const r = card.getBoundingClientRect()
            const cs = getComputedStyle(card)
            return r.left + parseFloat(cs.paddingLeft) + parseFloat(cs.borderLeftWidth)
          }

          // 1. Default executor
          const agentSec = document.querySelector('#panel-agents .kode-agent-settings')
          const defGroup = [...agentSec.querySelectorAll('.kode-settings-group')].find(g => g.textContent.includes('默认执行器'))
          const defCard = defGroup.querySelector('.kode-settings-card')
          const defRow = defCard.querySelector(':scope > .kode-integration-row')
          const defLabel = defRow.querySelector(':scope > span')
          const defCtrl = defRow.querySelector('button.kode-select-trigger')
          const defaultExecutor = {
            hasScopeWrapper: Boolean(defCard.querySelector('.kode-settings-scope')),
            leftDelta: round(Math.abs(defLabel.getBoundingClientRect().left - cardInnerLeft(defCard))),
            rightDelta: round(Math.abs(cardInnerRight(defCard) - defCtrl.getBoundingClientRect().right)),
            wrapped: defCtrl.getBoundingClientRect().top >= defLabel.getBoundingClientRect().bottom - 1,
          }

          // 2. Notch section rows, pill trigger style, and footnote clearance
          const notchCard = agentSec.querySelector('[aria-label="状态栏与刘海"] .kode-settings-card')
          const notchRows = [...notchCard.querySelectorAll(':scope > .kode-integration-row')].map(row => {
            const label = row.querySelector('strong')?.textContent?.trim()
            const span = row.querySelector(':scope > span')
            const ctrl = row.querySelector('button.kode-select-trigger, button.kode-notch-cli-trigger, button[role="switch"]')
            return {
              label,
              rightDelta: round(Math.abs(cardInnerRight(notchCard) - ctrl.getBoundingClientRect().right)),
              wrapped: ctrl.getBoundingClientRect().top >= span.getBoundingClientRect().bottom - 1,
            }
          })
          const pillRef = notchCard.querySelector('button.kode-select-trigger.is-pill')
          const notchTrigger = notchCard.querySelector('button.kode-notch-cli-trigger')
          const pillCs = getComputedStyle(pillRef)
          const notchCs = getComputedStyle(notchTrigger)
          const notchTriggerStyle = {
            borderTopWidth: notchCs.borderTopWidth,
            fontSize: notchCs.fontSize,
            height: round(notchTrigger.getBoundingClientRect().height),
            matchesPillBg: notchCs.backgroundColor === pillCs.backgroundColor,
            matchesPillBoxShadow: notchCs.boxShadow === pillCs.boxShadow,
          }
          const footnote = notchCard.querySelector('.kode-notch-cli-footnote')
          const range = document.createRange()
          range.selectNodeContents(footnote)
          const textRect = range.getBoundingClientRect()
          const notchCardRect = notchCard.getBoundingClientRect()
          const notchCardCs = getComputedStyle(notchCard)
          const notchFootnote = {
            paddingBottom: parseFloat(getComputedStyle(footnote).paddingBottom) || 0,
            textToCardBottom: round(notchCardRect.bottom - parseFloat(notchCardCs.borderBottomWidth) - textRect.bottom),
          }

          // 3. Delegation trigger card (no nested .kode-settings-card-padded)
          const delCard = document.querySelector('#panel-collab .kode-settings-card:has(#kode-delegation-trigger-label)')
          const scopeRow = delCard.querySelector(':scope > .kode-integration-row')
          const ruleEl = delCard.querySelector(':scope > .kode-session-naming')
          const editBtn = ruleEl.querySelector('.kode-session-naming-head button')
          const delegationTrigger = {
            hasNestedPadded: Boolean(delCard.querySelector('.kode-settings-card-padded')),
            leftDelta: round(Math.abs(ruleEl.getBoundingClientRect().left - scopeRow.getBoundingClientRect().left)),
            rightDelta: round(Math.abs(cardInnerRight(delCard) - editBtn.getBoundingClientRect().right)),
          }

          // 4. Session lifecycle setup button + 4 numeric rows
          const sessGroup = document.querySelector('#panel-sessions [aria-label="会话生命周期"]')
          const sessTitle = sessGroup.querySelector('h3.kode-settings-group-title')
          const sessCard = sessGroup.querySelector('.kode-settings-card')
          const setupBtn = [...sessGroup.querySelectorAll('button')].find(b => b.textContent.includes('重新打开新手引导'))
          const setupButton = {
            aboveTitle: setupBtn.getBoundingClientRect().bottom <= sessTitle.getBoundingClientRect().top + 1,
            inHeadAction: Boolean(setupBtn.closest('.kode-settings-group-head-action')),
            rightDelta: round(Math.abs(sessCard.getBoundingClientRect().right - setupBtn.getBoundingClientRect().right)),
          }
          const lifecycleRows = [...sessCard.querySelectorAll(':scope > form.kode-integration-row')].map(form => {
            const label = form.querySelector('strong')?.textContent?.trim()
            const span = form.querySelector(':scope > span')
            const btn = form.querySelector('button[type="submit"]')
            return {
              label,
              rightDelta: round(Math.abs(cardInnerRight(sessCard) - btn.getBoundingClientRect().right)),
              wrapped: btn.getBoundingClientRect().top >= span.getBoundingClientRect().bottom - 1,
            }
          })

          // 5. Worktree default & custom root + TTL pill
          const measureWorktree = panelSelector => {
            const wtCard = document.querySelector(panelSelector + ' [aria-label="Git Worktree"] .kode-settings-card')
            const wtRow = wtCard.querySelector('.kode-worktree-root-row')
            const span = wtRow.querySelector(':scope > span')
            const controls = wtRow.querySelector('.kode-worktree-root-controls')
            const buttons = [...controls.querySelectorAll('button')]
            const lastBtn = buttons[buttons.length - 1]
            const ttlRow = [...wtCard.querySelectorAll(':scope > .kode-integration-row')].find(r => r.textContent.includes('离线保留时长'))
            const ttlCtrl = ttlRow.querySelector('button.kode-select-trigger')
            const ttlSpan = ttlRow.querySelector(':scope > span')
            return {
              rootWrapped: controls.getBoundingClientRect().top >= span.getBoundingClientRect().bottom - 1,
              controlsInternalWrapped: buttons.some(b => b.getBoundingClientRect().top >= controls.querySelector('input').getBoundingClientRect().bottom - 1),
              rootRightDelta: round(Math.abs(cardInnerRight(wtCard) - lastBtn.getBoundingClientRect().right)),
              ttlRightDelta: round(Math.abs(cardInnerRight(wtCard) - ttlCtrl.getBoundingClientRect().right)),
              ttlWrapped: ttlCtrl.getBoundingClientRect().top >= ttlSpan.getBoundingClientRect().bottom - 1,
            }
          }
          const worktreeDefault = measureWorktree('#panel-sessions')
          const worktreeCustom = measureWorktree('#panel-sessions-custom-wt')

          // 6. Full-width .kode-field and .kode-bot-row-control preserve 220px width
          const fieldCtrlRect = document.getElementById('full-field-ctrl').getBoundingClientRect()
          const botCtrlRect = document.getElementById('bot-input-ctrl').getBoundingClientRect()
          const fieldPreserved = {
            fullFieldWidth: round(fieldCtrlRect.width),
            botInputWidth: round(botCtrlRect.width),
          }

          return {
            defaultExecutor,
            notchRows,
            notchTriggerStyle,
            notchFootnote,
            delegationTrigger,
            setupButton,
            lifecycleRows,
            worktreeDefault,
            worktreeCustom,
            fieldPreserved,
          }
        })()`)

        const tag = `${width}px/${theme}`

        // Default executor
        assert.equal(m.defaultExecutor.hasScopeWrapper, false, `${tag}: default executor drops legacy .kode-settings-scope wrapper`)
        assert.ok(m.defaultExecutor.leftDelta <= 1, `${tag}: default executor label aligns to card inner left (got ${m.defaultExecutor.leftDelta}px)`)
        assert.ok(m.defaultExecutor.rightDelta <= 1, `${tag}: default executor pill rightDelta <= 1px (got ${m.defaultExecutor.rightDelta}px)`)
        assert.equal(m.defaultExecutor.wrapped, false, `${tag}: default executor stays single-line`)

        // Notch rows & details
        assert.equal(m.notchRows.length, 4, `${tag}: all 4 notch rows present`)
        for (const row of m.notchRows) {
          assert.ok(row.rightDelta <= 1, `${tag}: notch row "${row.label}" rightDelta <= 1px (got ${row.rightDelta}px)`)
          assert.equal(row.wrapped, false, `${tag}: notch row "${row.label}" stays single-line`)
        }
        assert.equal(m.notchTriggerStyle.borderTopWidth, '0px', `${tag}: notch CLI trigger drops hard border`)
        assert.equal(m.notchTriggerStyle.fontSize, '14px', `${tag}: notch CLI trigger uses 14px pill typography`)
        assert.equal(m.notchTriggerStyle.height, 36, `${tag}: notch CLI trigger matches 36px pill height`)
        assert.equal(m.notchTriggerStyle.matchesPillBg, true, `${tag}: notch CLI trigger shares --kode-sc-pill-bg with pill selects`)
        assert.equal(m.notchTriggerStyle.matchesPillBoxShadow, true, `${tag}: notch CLI trigger shares pill inset ring with pill selects`)
        assert.ok(m.notchFootnote.paddingBottom >= 14, `${tag}: notch footnote has padding-bottom >= 14px (got ${m.notchFootnote.paddingBottom}px)`)
        assert.ok(m.notchFootnote.textToCardBottom >= 10, `${tag}: notch footnote bottom clearance >= 10px (got ${m.notchFootnote.textToCardBottom}px)`)

        // Delegation trigger
        assert.equal(m.delegationTrigger.hasNestedPadded, false, `${tag}: delegation trigger has no nested .kode-settings-card-padded`)
        assert.ok(m.delegationTrigger.leftDelta <= 1, `${tag}: delegation trigger left edge aligns with auto-scope row (got ${m.delegationTrigger.leftDelta}px)`)
        assert.ok(m.delegationTrigger.rightDelta <= 1, `${tag}: delegation trigger edit button rightDelta <= 1px (got ${m.delegationTrigger.rightDelta}px)`)

        // Session lifecycle setup button & 4 numeric rows
        assert.equal(m.setupButton.aboveTitle, false, `${tag}: setup guide button no longer floats above SettingsTitle`)
        assert.equal(m.setupButton.inHeadAction, true, `${tag}: setup guide button lives in SettingsTitle action slot`)
        assert.ok(m.setupButton.rightDelta <= 1, `${tag}: setup guide button aligns with card right edge (got ${m.setupButton.rightDelta}px)`)
        assert.equal(m.lifecycleRows.length, 4, `${tag}: all 4 lifecycle rows present`)
        for (const row of m.lifecycleRows) {
          assert.ok(row.rightDelta <= 1, `${tag}: lifecycle row "${row.label}" rightDelta <= 1px (got ${row.rightDelta}px)`)
          assert.equal(row.wrapped, false, `${tag}: lifecycle row "${row.label}" stays single-line`)
        }

        // Worktree root (default + custom) & TTL pill
        for (const [label, wt] of [['default', m.worktreeDefault], ['custom', m.worktreeCustom]]) {
          assert.equal(wt.rootWrapped, false, `${tag}: worktree (${label}) root controls stay single-line`)
          assert.equal(wt.controlsInternalWrapped, false, `${tag}: worktree (${label}) input + buttons stay single-line`)
          assert.ok(wt.rootRightDelta <= 1, `${tag}: worktree (${label}) root rightDelta <= 1px (got ${wt.rootRightDelta}px)`)
          assert.ok(wt.ttlRightDelta <= 1, `${tag}: worktree (${label}) TTL rightDelta <= 1px (got ${wt.ttlRightDelta}px)`)
          assert.equal(wt.ttlWrapped, false, `${tag}: worktree (${label}) TTL stays single-line`)
        }

        // Full-width field & bot input preservation
        assert.ok(m.fieldPreserved.fullFieldWidth >= 218 && m.fieldPreserved.fullFieldWidth <= 222, `${tag}: full-width .kode-field keeps 220px flex-basis (got ${m.fieldPreserved.fullFieldWidth}px)`)
        assert.ok(m.fieldPreserved.botInputWidth >= 218 && m.fieldPreserved.botInputWidth <= 222, `${tag}: .kode-bot-row-control keeps 220px flex-basis (got ${m.fieldPreserved.botInputWidth}px)`)
      }
    }
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})
