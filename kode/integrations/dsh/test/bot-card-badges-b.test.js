import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { launchHeadlessChrome, resolveChrome } from './headless-chrome.js'

const botProfileSource = readFileSync(new URL('../src/agent-client/bot-profile.js', import.meta.url), 'utf8')
const statusSource = readFileSync(new URL('../src/agent-client/bot-status.js', import.meta.url), 'utf8')
const stylesSource = readFileSync(new URL('../src/agent-client/styles.js', import.meta.url), 'utf8')

const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) })
const kodeT = (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => (n in params ? String(params[n]) : m)) : key

function findAll(node, pred, out = []) {
  if (Array.isArray(node)) {
    for (const item of node) findAll(item, pred, out)
    return out
  }
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  findAll(node.children, pred, out)
  return out
}

function extractCss(rawStylesJs) {
  const start = rawStylesJs.indexOf('style.textContent = `')
  assert.ok(start >= 0, 'styles.js defines style.textContent template literal')
  const bodyStart = start + 'style.textContent = `'.length
  const bodyEnd = rawStylesJs.lastIndexOf('`')
  assert.ok(bodyEnd > bodyStart)
  return rawStylesJs.slice(bodyStart, bodyEnd)
}

function parseRgba(str) {
  const raw = String(str || '').trim()
  const rgb = raw.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/)
  if (rgb) return { r: Number(rgb[1]), g: Number(rgb[2]), b: Number(rgb[3]), a: rgb[4] === undefined ? 1 : Number(rgb[4]) }
  const srgb = raw.match(/color\(\s*srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\s*\)/)
  if (srgb) return { r: Number(srgb[1]) * 255, g: Number(srgb[2]) * 255, b: Number(srgb[3]) * 255, a: srgb[4] === undefined ? 1 : Number(srgb[4]) }
  return null
}

function parseRgb(str) {
  return parseRgba(str)
}

function compositeOver(fg, bg) {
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
    const s = c / 255
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

function contrastRatio(fg, bg) {
  const l1 = relativeLuminance(fg)
  const l2 = relativeLuminance(bg)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

function extractMediaBlocks(cssText, query) {
  const marker = `@media${query}{`
  const blocks = []
  let pos = 0
  while (pos < cssText.length) {
    const start = cssText.indexOf(marker, pos)
    if (start < 0) break
    let depth = 0
    let end = -1
    for (let i = start + marker.length - 1; i < cssText.length; i++) {
      if (cssText[i] === '{') depth++
      else if (cssText[i] === '}') {
        depth--
        if (depth === 0) {
          end = i
          break
        }
      }
    }
    if (end < 0) break
    blocks.push(cssText.slice(start + marker.length, end))
    pos = end + 1
  }
  return blocks
}

test('Scheme B static contract: zero .kode-bot-busy, amber plan-review, achromatic Pin and rail/narrow selection rings, fixed 50px height', () => {
  assert.doesNotMatch(botProfileSource, /kode-bot-busy/, 'bot-profile.js must not render .kode-bot-busy anywhere')
  assert.doesNotMatch(stylesSource, /\.kode-bot-busy\b/, 'styles.js must remove all .kode-bot-busy rules')
  assert.match(stylesSource, /\.kode-bot-item\{height:50px;min-height:50px;padding:6px 10px\}/, 'wide bot card fixes 50px height')

  // PendingBadge plan-review and question converge to amber (no blue #3d6ff5/#6b93ff or purple #a970ff/#b98aff)
  const pendingLine = stylesSource.split('\n').filter(l => l.includes('.kode-pending-badge')).join('\n')
  assert.doesNotMatch(pendingLine, /#3d6ff5|#6b93ff|#a970ff|#b98aff/i, 'PendingBadge must not use running blue or delegating purple')
  assert.match(pendingLine, /#b45309/, 'PendingBadge light theme uses amber ink')
  assert.match(pendingLine, /#fbbf48/, 'PendingBadge dark theme uses amber ink')

  // Pin button is strictly achromatic (no brand blue) and hidden at rest
  const pinRules = stylesSource.split('\n').filter(l => l.includes('.kode-bot-pin')).join('\n')
  assert.doesNotMatch(pinRules, /#3d6ff5|#5596ff/, 'Pin controls must not use running blue')
  assert.match(stylesSource, /\.kode-bot-line:is\(:hover,:focus-within\)>\.kode-bot-pin\{opacity:1;pointer-events:auto\}/)
  assert.match(stylesSource, /\.kode-bot-line:is\(:hover,:focus-within\) \.kode-bot-time,\.kode-bot-line:is\(:hover,:focus-within\) \.kode-pin-inline\{opacity:0\}/)

  // rail and !wide selection rings match wide achromatic chrome (#182235 light / #eef2fa dark), zero violet
  assert.match(stylesSource, /\.kode-bots-rail-avatar-btn\.is-selected \.kode-bot-avatar-frame\{box-shadow:0 0 0 2px #182235\}/)
  assert.match(stylesSource, /body\[data-ds-dark-theme\] \.kode-bots-rail-avatar-btn\.is-selected \.kode-bot-avatar-frame\{box-shadow:0 0 0 2px #eef2fa\}/)
  assert.match(stylesSource, /\.kode-bots-list\.is-rail \.kode-bot-rail-item\.is-selected \.kode-bot-avatar-frame\{box-shadow:0 0 0 2px #182235\}/)
  assert.match(stylesSource, /body\[data-ds-dark-theme\] \.kode-bots-list\.is-rail \.kode-bot-rail-item\.is-selected \.kode-bot-avatar-frame\{box-shadow:0 0 0 2px #eef2fa\}/)

  // Exact @media(hover:none) block check: reveals .kode-bot-pin while hiding both .kode-pin-inline and .kode-bot-time
  const hoverNoneBlocks = extractMediaBlocks(extractCss(stylesSource), '(hover:none)')
  const pinHoverNoneBlock = hoverNoneBlocks.find(block => block.includes('.kode-bot-pin'))
  assert.ok(pinHoverNoneBlock, '@media(hover:none) block covering .kode-bot-pin must exist')
  assert.match(pinHoverNoneBlock, /\.kode-bot-line>\.kode-bot-pin\{opacity:1;pointer-events:auto\}/)
  assert.match(pinHoverNoneBlock, /\.kode-bot-line \.kode-bot-time,\.kode-bot-line \.kode-pin-inline\{opacity:0\}/)
})

test('Scheme B component contract: wide single-slot Pending > Unread, inline pin, rail micro-pin, narrow pin group divider, zero busy dot', () => {
  const storage = new Map()
  let activePanelId = null
  const scope = {
    h,
    kodeT,
    BotAvatar: 'avatar',
    PendingBadge: 'pending',
    pendingBadges: {
      approval: { label: '待确认', title: '等待你确认操作' },
      'plan-review': { label: '计划待审', title: '计划等待你审阅' },
      question: { label: '待回答', title: '等待你回答问题' },
    },
    companionIcon: () => 'heart',
    IconChevronDownOutlineRegular: 'chevron',
    IconPlusOutlineRegular: 'plus',
    useSyncExternalStore: (_, read) => read(),
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useRef: initial => ({ current: initial }),
    useEffect: () => {},
    useCallback: fn => fn,
    useAvatarLibrary: () => ({ avatars: [] }),
    useBots: () => ({ data: { bots: currentBots }, error: '' }),
    useWatches: () => ({ data: currentWatches, error: '' }),
    useCurrentSessionId: () => 'm1',
    emptyAvatarStatuses: new Map(),
    avatarContext: {
      sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: { m1: { retainedBy: { mainView: 1 } } } }) } },
      get: key => key === 'layout' ? { panelInfo: { getSnapshot: () => ({ activePanelId }) } } : ({ sessionStatus: { subscribe: () => () => {}, getSnapshot: () => currentStatuses } }),
    },
    watchesStore: { subscribe: () => () => {}, getSnapshot: () => ({ data: currentWatches, error: '' }) },
    localStorage: { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) },
    botsCall: async () => ({ bots: [] }),
    publishBots: () => {},
    openBotStart: () => {},
    openBotsPage: () => {},
    document: { body: {} },
    createPortal: () => null,
  }

  let currentBots = [
    // Pinned + pending + unread + active watch run -> must show ONLY PendingBadge, inline pin, zero badge, zero busy
    { id: 'b1', name: '阿澈', main_session_id: 'm1', last_active_at: 300, pinned: true, pinned_at: 1000, notification_unread: 4 },
    // Pinned + unread + active watch run -> must show ONLY unread badge, inline pin, zero busy
    { id: 'b2', name: '墨羽', main_session_id: 'm2', last_active_at: 200, pinned: true, pinned_at: 900, notification_unread: 2 },
    // Unpinned + done/unread -> no inline pin, unread badge only
    { id: 'b3', name: '小满', main_session_id: 'm3', last_active_at: 100, pinned: false, notification_unread: 3 },
  ]
  let currentStatuses = new Map([
    ['m1', { pendingInteraction: { kind: 'plan-review' } }],
    ['m3', { completionUnread: true }],
  ])
  let currentWatches = {
    runs: [
      { bot: 'b1', status: 'running' },
      { bot: 'b2', status: 'running' },
    ],
  }

  const styleStoreSlice = botProfileSource.slice(
    botProfileSource.indexOf('  const BOTS_COLLAPSED_KEY'),
    botProfileSource.indexOf('  // Optional sidebar workspace visibility'),
  )
  const botSlice = botProfileSource.slice(
    botProfileSource.indexOf('  function botVisualState('),
    botProfileSource.indexOf('  function BotModelPicker('),
  )
  const scopeKeys = Object.keys(scope)
  const exported = new Function('globalThis', ...scopeKeys, [
    statusSource,
    'const BOT_BANNER_PRESETS = []',
    'const botLinkedSessionIds = (bot, catalog) => botSessionIds(bot, catalog)',
    'const botActivityState = () => undefined',
    'const botLastSnippet = () => "测试摘要"',
    'const botShortTime = () => "15:38"',
    'const markBotNotificationsRead = () => {}',
    styleStoreSlice,
    botSlice,
    'return { BotsSidebarSection, BotsNest, toggleBotsSidebarStyle }',
  ].join('\n'))(Object.assign(Object.create(globalThis), scope), ...scopeKeys.map(k => scope[k]))
  Object.assign(scope, exported)

  // 1. Wide sections cards
  const sections = scope.BotsNest({ data: { bots: currentBots }, watches: currentWatches, statuses: currentStatuses, catalogById: {}, openSession: () => {} })
  assert.equal(findAll(sections, n => n.props?.className === 'kode-bot-busy').length, 0, 'wide cards render zero .kode-bot-busy')
  const lines = findAll(sections, n => n.props?.className === 'kode-bot-line')
  assert.equal(lines.length, 3)

  // b1: pending + unread -> strictly PendingBadge only (no unread badge), plus inline pin
  assert.equal(findAll(lines[0], n => n.type === 'pending').length, 1, 'b1 renders PendingBadge')
  assert.equal(findAll(lines[0], n => n.props?.className === 'kode-bot-badge').length, 0, 'b1 suppresses .kode-bot-badge when PendingBadge is present')
  assert.equal(findAll(lines[0], n => n.props?.className === 'kode-pin-inline').length, 1, 'pinned b1 renders inline micro-pin')
  assert.equal(findAll(lines[0], n => n.props?.className?.includes?.('kode-bot-pin') && n.type === 'button')[0]?.props['aria-pressed'], true)

  // b2: watch active + unread -> unread badge only, inline pin, zero busy
  assert.equal(findAll(lines[1], n => n.props?.className === 'kode-bot-badge').length, 1)
  assert.equal(findAll(lines[1], n => n.props?.className === 'kode-pin-inline').length, 1)

  // b3: unpinned -> no inline pin, aria-pressed=false
  assert.equal(findAll(lines[2], n => n.props?.className === 'kode-pin-inline').length, 0, 'unpinned b3 renders no inline micro-pin')
  assert.equal(findAll(lines[2], n => n.props?.className?.includes?.('kode-bot-pin') && n.type === 'button')[0]?.props['aria-pressed'], false)

  const pa = readFileSync(new URL('../src/agent-client/pa-cockpit.js', import.meta.url), 'utf8')
  const panelSelected = new Function(...scopeKeys, pa.slice(pa.indexOf('  function usePaPanelSelected('), pa.indexOf('  function PaSidebarCard(')) + '\nreturn usePaPanelSelected')(...scopeKeys.map(k => scope[k]))
  for (activePanelId of [null, 'kode-pa', 'kode-hub', 'kode-memory', 'kode-worktrees', 'kode-activity', null]) {
    const wide = scope.BotsNest({ data: { bots: currentBots }, watches: currentWatches, statuses: currentStatuses, catalogById: {} })
    const compact = scope.BotsSidebarSection({ wide: false })
    for (const view of [wide, compact]) {
      const selectedCount = findAll(view, n => n.props?.className?.split?.(' ').includes('is-selected')).length
      assert.equal(selectedCount, activePanelId ? 0 : 1)
      assert.equal(selectedCount + Number(panelSelected()), !activePanelId || activePanelId === 'kode-pa' ? 1 : 0)
    }
  }

  // 2. Compact grid rail
  scope.toggleBotsSidebarStyle()
  const rail = scope.BotsNest({ data: { bots: currentBots }, watches: currentWatches, statuses: currentStatuses, catalogById: {}, openSession: () => {} })
  assert.equal(findAll(rail, n => n.props?.className === 'kode-bot-busy').length, 0, 'rail renders zero .kode-bot-busy')
  const railItems = findAll(rail, n => n.props?.className?.includes?.('kode-bot-rail-item'))
  assert.equal(railItems.length, 3)
  assert.equal(findAll(railItems[0], n => n.props?.className === 'kode-bot-rail-pin').length, 1, 'pinned rail item renders top-left micro-pin')
  assert.equal(findAll(railItems[0], n => n.type === 'pending').length, 1)
  assert.equal(findAll(railItems[0], n => n.props?.className === 'kode-bot-badge').length, 0)
  assert.equal(findAll(railItems[1], n => n.props?.className === 'kode-bot-rail-pin').length, 1)
  assert.equal(findAll(railItems[2], n => n.props?.className === 'kode-bot-rail-pin').length, 0, 'unpinned rail item renders no micro-pin')

  // 3. Narrow rail (!wide): pin group divider between pinned and unpinned, zero busy
  const narrow = scope.BotsSidebarSection({ wide: false, workspacesHidden: false, openSession: () => {} })
  assert.equal(findAll(narrow, n => n.props?.className === 'kode-bot-busy').length, 0, 'narrow rail renders zero .kode-bot-busy')
  const narrowList = findAll(narrow, n => n.props?.className === 'kode-bots-rail-compact')[0]
  const pinDividers = findAll(narrowList, n => n.props?.className === 'kode-bots-rail-pin-divider')
  assert.equal(pinDividers.length, 1, 'narrow rail renders 1 hairline divider separating pinned from unpinned')
  const directClasses = narrowList.children.filter(Boolean).map(c => c.props?.className)
  assert.deepEqual(
    directClasses.slice(0, 4),
    ['kode-bots-rail-avatar-btn is-selected', 'kode-bots-rail-avatar-btn', 'kode-bots-rail-pin-divider', 'kode-bots-rail-avatar-btn'],
    'pin divider sits immediately between pinned group and unpinned group',
  )

  // Narrow rail when all unpinned -> zero pin divider
  currentBots = currentBots.map(b => ({ ...b, pinned: false }))
  const narrowNoPin = scope.BotsSidebarSection({ wide: false, workspacesHidden: false, openSession: () => {} })
  assert.equal(findAll(narrowNoPin, n => n.props?.className === 'kode-bots-rail-pin-divider').length, 0)
})

const CHROME_PATH = resolveChrome()

test('headless Chrome: Scheme B dark & light × wide/rail/narrow × short/long × pinned/unpinned × rest/hover/selected geometry & colors', { skip: !CHROME_PATH }, async () => {
  const chrome = await launchHeadlessChrome({
    flags: [
      '--no-sandbox',
      '--disable-gpu',
      '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4',
    ],
    prefix: 'kode-bot-card-badges-b-',
  })
  let ws
  try {
    const targets = await fetch(`http://127.0.0.1:${chrome.port}/json/list`).then(r => r.json())
    const pageTarget = targets.find(t => t.type === 'page') ?? targets[0]
    assert.ok(pageTarget?.webSocketDebuggerUrl, 'found Chrome page target')

    ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', reject, { once: true })
    })

    let nextId = 1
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
      const id = nextId++
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })

    await cdp('Page.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1200, height: 960, deviceScaleFactor: 2, mobile: false })
    await cdp('Emulation.setTouchEmulationEnabled', { enabled: false })

    const css = extractCss(stylesSource)
    const pinSvg = (size, pinned) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><g transform="rotate(35 12 12)"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" fill="${pinned ? 'currentColor' : 'none'}"/></g></svg>`
    const avatarHtml = (size, state) => `<span class="kode-agent-avatar" style="width:${size}px;height:${size}px;--kode-avatar-dot:${size >= 32 ? 9 : 8}px" data-avatar-state="${state}"><span class="kode-agent-avatar-art" style="background:#334155"></span><span class="kode-agent-avatar-face"></span><span class="kode-agent-avatar-dot"></span></span>`

    const wideCard = ({ id, name, state, pinned, selected, time, banner, trailingHtml }) => `
      <div class="kode-bot-line" id="line-${id}" data-bot-state="${state}"${selected ? ' data-selected="true"' : ''}${pinned ? ' data-pinned="true"' : ''}>
        <div class="kode-bot-row kode-bot-item${banner ? ` has-banner is-${banner}` : ''}${selected ? ' is-selected' : ''}" id="row-${id}"${banner === 'gradient' ? ' style="--kode-bot-banner-bg:linear-gradient(105deg,rgba(88,101,242,.24),rgba(168,85,247,.52))"' : banner === 'image' ? ' style="--kode-bot-banner-img:linear-gradient(115deg,#0e1118 0%,#1f2940 52%,#111827 100%)"' : ''}>
          <button type="button" class="kode-bot-open" aria-label="${name}"></button>
          <span class="kode-bot-avatar-frame">${avatarHtml(32, state)}</span>
          <span class="kode-bot-meta">
            <span class="kode-bot-meta-top">
              <span class="kode-bot-name-wrap">
                <span class="kode-bot-name" id="name-${id}">${name}</span>
                ${pinned ? `<span class="kode-pin-inline" id="inline-pin-${id}" aria-hidden="true">${pinSvg(11, true)}</span>` : ''}
              </span>
              ${time ? `<span class="kode-bot-time" id="time-${id}">${time}</span>` : ''}
            </span>
            <span class="kode-bot-meta-bottom">
              <span class="kode-bot-sub">最近一条测试摘要内容用于验证截断与单槽互斥</span>
              ${trailingHtml || ''}
            </span>
          </span>
        </div>
        <button type="button" class="kode-bot-pin${pinned ? ' is-pinned' : ''}" id="pin-${id}" aria-pressed="${pinned ? 'true' : 'false'}" aria-label="${pinned ? '取消置顶' : '置顶'}">${pinSvg(12.5, pinned)}</button>
      </div>
    `

    const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  :root {
    --dsw-specific-sidebar-fill: #f2f4f8;
    --dsw-alias-bg-base: #ffffff;
    --dsw-alias-bg-layer-1: #f7f8fc;
    --dsw-alias-bg-module-platform: #e8ecf4;
    --dsw-alias-interactive-bg-hover: rgba(15,23,42,0.08);
    --dsw-alias-label-primary: #141926;
    --dsw-alias-label-secondary: #4f5970;
    --dsw-alias-label-tertiary: #78829a;
    --dsw-alias-border-l1: rgba(15,23,42,0.16);
    --dsw-alias-border-l2: rgba(15,23,42,0.10);
    --dsw-alias-border-l3: rgba(15,23,42,0.06);
    --dsw-alias-state-business-primary: #3d6ff5;
    --dsw-static-amber-500: #f59e0b;
    --dsw-static-amber-400: #f7ad31;
    --dsw-alias-state-success-primary: #22c55e;
    --dsw-alias-state-success-secondary: #4ed17e;
    --dsw-radius-md: 8px;
  }
  body[data-ds-dark-theme] {
    --dsw-specific-sidebar-fill: #181a20;
    --dsw-alias-bg-base: #111318;
    --dsw-alias-bg-layer-1: #1d212b;
    --dsw-alias-bg-module-platform: #242834;
    --dsw-alias-interactive-bg-hover: rgba(255,255,255,0.10);
    --dsw-alias-label-primary: #eef2f9;
    --dsw-alias-label-secondary: #a0a9bc;
    --dsw-alias-label-tertiary: #70798f;
    --dsw-alias-border-l1: rgba(255,255,255,0.16);
    --dsw-alias-border-l2: rgba(255,255,255,0.10);
    --dsw-alias-border-l3: rgba(255,255,255,0.06);
  }
  body { margin: 0; padding: 16px; font-family: -apple-system, BlinkMacSystemFont, sans-serif; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); display: flex; gap: 24px; }
  .sidebar-wide { width: 240px; padding: 8px; background: var(--dsw-specific-sidebar-fill); border-radius: 10px; box-sizing: border-box; }
  .sidebar-narrow { width: 48px; padding: 8px 6px; background: var(--dsw-specific-sidebar-fill); border-radius: 10px; box-sizing: border-box; }
  ${css}
  /* Disable transition durations so hover assertions measure final settled opacity deterministically */
  .kode-bot-pin, .kode-pin-inline, .kode-bot-time { transition: none !important; }
</style>
</head>
<body class="kode-motion-paused">
  <div class="sidebar-wide">
    <div class="kode-bots-list is-sections" id="wide-list">
      ${wideCard({ id: 'short-pin-done', name: '小满', state: 'done', pinned: true, selected: false, time: '15:14', banner: 'gradient', trailingHtml: '<span class="kode-bot-badge" id="badge-done">3</span>' })}
      ${wideCard({ id: 'img-banner-done', name: '青岚', state: 'done', pinned: false, selected: true, time: '15:20', banner: 'image', trailingHtml: '<span class="kode-bot-badge" id="badge-done-img">5</span>' })}
      ${wideCard({ id: 'img-banner-plan', name: '岚影', state: 'awaiting', pinned: true, selected: false, time: '15:22', banner: 'image', trailingHtml: '<button type="button" class="kode-pending-badge" id="pending-plan-banner" data-kind="plan-review">计划待审</button>' })}
      ${wideCard({ id: 'img-banner-idle', name: '白芷', state: 'idle', pinned: false, selected: false, time: '15:18', banner: 'gradient', trailingHtml: '<span class="kode-bot-badge" id="badge-idle-banner">4</span>' })}
      ${wideCard({ id: 'long-pin-sel', name: '星澜 · 首席系统架构与自动化巡检伙伴超长标题测试', state: 'running', pinned: true, selected: true, time: '15:38', banner: 'gradient', trailingHtml: '' })}
      ${wideCard({ id: 'long-pin-notime', name: '苏白 · 研发助理超长标题无时间戳测试场景', state: 'idle', pinned: true, selected: false, time: '', banner: null, trailingHtml: '<span class="kode-bot-badge" id="badge-idle">2</span>' })}
      ${wideCard({ id: 'plan-review', name: '阿澈 · 发布官', state: 'awaiting', pinned: false, selected: false, time: '15:29', banner: null, trailingHtml: '<button type="button" class="kode-pending-badge" id="pending-plan" data-kind="plan-review">计划待审</button>' })}
      ${wideCard({ id: 'long-unpin', name: '墨羽 · 巡检官超长标题未置顶态测试', state: 'delegating', pinned: false, selected: false, time: '1m', banner: null, trailingHtml: '' })}
    </div>

    <div class="kode-bots-list is-rail" id="rail-list">
      <div class="kode-bot-pin-rail">
        <div class="kode-bot-rail-item is-selected" id="rail-pin-plan" data-bot-state="awaiting" data-pinned="true">
          <button type="button" class="kode-bot-rail-open" aria-label="阿澈">
            <span class="kode-bot-avatar-frame" id="rail-sel-frame">
              ${avatarHtml(36, 'awaiting')}
              <span class="kode-bot-rail-pin" id="rail-pin-mark" aria-hidden="true">${pinSvg(8, true)}</span>
            </span>
            <span class="kode-bot-rail-name">阿澈</span>
          </button>
          <button type="button" class="kode-pending-badge" id="rail-plan-badge" data-kind="plan-review">计划待审</button>
        </div>
        <div class="kode-bot-rail-item" id="rail-pin-done" data-bot-state="done" data-pinned="true">
          <button type="button" class="kode-bot-rail-open" aria-label="小满">
            <span class="kode-bot-avatar-frame">
              ${avatarHtml(36, 'done')}
              <span class="kode-bot-rail-pin" id="rail-done-pin" aria-hidden="true">${pinSvg(8, true)}</span>
              <span class="kode-bot-badge" id="rail-done-badge">3</span>
            </span>
            <span class="kode-bot-rail-name">小满</span>
          </button>
        </div>
      </div>
    </div>
  </div>

  <div class="sidebar-narrow">
    <div class="kode-bots-rail-compact" id="narrow-list">
      <button type="button" class="kode-bots-rail-avatar-btn is-selected" id="narrow-pinned" data-bot-state="running" data-pinned="true" aria-label="星澜">
        <span class="kode-bot-avatar-frame" id="narrow-sel-frame">${avatarHtml(28, 'running')}</span>
      </button>
      <span class="kode-bots-rail-pin-divider" id="narrow-pin-sep" aria-hidden="true"></span>
      <button type="button" class="kode-bots-rail-avatar-btn" id="narrow-unpinned" data-bot-state="done" aria-label="小满">
        <span class="kode-bot-avatar-frame">${avatarHtml(28, 'done')}</span>
        <span class="kode-bot-badge" id="narrow-done-badge">3</span>
      </button>
    </div>
  </div>
</body>
</html>`

    const loaded = new Promise(resolve => {
      const onMsg = event => {
        const msg = JSON.parse(String(event.data))
        if (msg.method === 'Page.loadEventFired') {
          ws.removeEventListener('message', onMsg)
          resolve()
        }
      }
      ws.addEventListener('message', onMsg)
    })
    await cdp('Page.setDocumentContent', { frameId: pageTarget.id, html })
    await Promise.race([loaded, new Promise(r => setTimeout(r, 300))])

    const evalJs = async expression => {
      const res = await cdp('Runtime.evaluate', { expression, returnByValue: true })
      assert.equal(res.exceptionDetails, undefined, JSON.stringify(res.exceptionDetails))
      return res.result.value
    }

    const cardIds = ['short-pin-done', 'long-pin-sel', 'long-pin-notime', 'plan-review', 'long-unpin']
    const pinnedIds = new Set(['short-pin-done', 'long-pin-sel', 'long-pin-notime'])
    assert.equal(await evalJs(`window.matchMedia('(hover: hover)').matches`), true, 'desktop mode activates @media(hover: hover)')
    assert.equal(await evalJs(`window.matchMedia('(hover: none)').matches`), false, 'desktop mode does not match @media(hover: none)')

    for (const theme of ['light', 'dark']) {
      await evalJs(theme === 'dark'
        ? `document.body.setAttribute('data-ds-dark-theme', 'true')`
        : `document.body.removeAttribute('data-ds-dark-theme')`)
      // Park mouse outside all cards so rest state is clean
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 })
      await new Promise(r => setTimeout(r, 40))

      const snapshot = await evalJs(`(() => {
        const rectOf = el => {
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
        };
        const busyCount = document.querySelectorAll('.kode-bot-busy').length;
        const cards = {};
        for (const id of ${JSON.stringify(cardIds)}) {
          const line = document.getElementById('line-' + id);
          const row = document.getElementById('row-' + id);
          const name = document.getElementById('name-' + id);
          const inlinePin = document.getElementById('inline-pin-' + id);
          const time = document.getElementById('time-' + id);
          const pin = document.getElementById('pin-' + id);
          cards[id] = {
            rowRect: rectOf(row),
            nameRect: rectOf(name),
            inlinePinRect: rectOf(inlinePin),
            inlinePinOpacity: inlinePin ? Number(getComputedStyle(inlinePin).opacity) : null,
            timeRect: rectOf(time),
            timeOpacity: time ? Number(getComputedStyle(time).opacity) : null,
            pinRect: rectOf(pin),
            pinOpacity: Number(getComputedStyle(pin).opacity),
            pinPointer: getComputedStyle(pin).pointerEvents,
            pinColor: getComputedStyle(pin).color,
          };
        }
        const planColor = getComputedStyle(document.getElementById('pending-plan')).color;
        const planBg = getComputedStyle(document.getElementById('pending-plan')).backgroundColor;
        const planBannerColor = getComputedStyle(document.getElementById('pending-plan-banner')).color;
        const planBannerBg = getComputedStyle(document.getElementById('pending-plan-banner')).backgroundColor;
        const doneBadgeColor = getComputedStyle(document.getElementById('badge-done')).color;
        const doneBadgeBg = getComputedStyle(document.getElementById('badge-done')).backgroundColor;
        const doneImgBadgeColor = getComputedStyle(document.getElementById('badge-done-img')).color;
        const doneImgBadgeBg = getComputedStyle(document.getElementById('badge-done-img')).backgroundColor;
        const idleBadgeColor = getComputedStyle(document.getElementById('badge-idle')).color;
        const idleBadgeBg = getComputedStyle(document.getElementById('badge-idle')).backgroundColor;
        const idleBannerColor = getComputedStyle(document.getElementById('badge-idle-banner')).color;
        const idleBannerBg = getComputedStyle(document.getElementById('badge-idle-banner')).backgroundColor;
        const railSelShadow = getComputedStyle(document.getElementById('rail-sel-frame')).boxShadow;
        const narrowSelShadow = getComputedStyle(document.getElementById('narrow-sel-frame')).boxShadow;
        const railDoneBg = getComputedStyle(document.getElementById('rail-done-badge')).backgroundColor;
        const narrowDoneBg = getComputedStyle(document.getElementById('narrow-done-badge')).backgroundColor;

        const railPinRect = rectOf(document.getElementById('rail-pin-mark'));
        const railPlanRect = rectOf(document.getElementById('rail-plan-badge'));
        const railPlanDotRect = rectOf(document.querySelector('#rail-pin-plan .kode-agent-avatar-dot'));
        const railDonePinRect = rectOf(document.getElementById('rail-done-pin'));
        const railDoneBadgeRect = rectOf(document.getElementById('rail-done-badge'));

        const narrowPinnedRect = rectOf(document.getElementById('narrow-pinned'));
        const narrowSepRect = rectOf(document.getElementById('narrow-pin-sep'));
        const narrowUnpinnedRect = rectOf(document.getElementById('narrow-unpinned'));

        return {
          busyCount, cards,
          planColor, planBg, planBannerColor, planBannerBg,
          doneBadgeColor, doneBadgeBg, doneImgBadgeColor, doneImgBadgeBg,
          idleBadgeColor, idleBadgeBg, idleBannerColor, idleBannerBg,
          railSelShadow, narrowSelShadow, railDoneBg, narrowDoneBg,
          railPinRect, railPlanRect, railPlanDotRect, railDonePinRect, railDoneBadgeRect,
          narrowPinnedRect, narrowSepRect, narrowUnpinnedRect,
        };
      })()`)

      assert.equal(snapshot.busyCount, 0, `${theme}: zero .kode-bot-busy nodes`)

      // WCAG AA effective contrast assertions (>= 4.5:1) after alpha compositing over dark image, preset:blurple, and bright backdrops
      const bannerBackdrops = [
        { name: 'dark-image(#0e1118)', rgb: { r: 14, g: 17, b: 24, a: 1 } },
        { name: 'preset:blurple(#5865f2)', rgb: { r: 88, g: 101, b: 242, a: 1 } },
        { name: 'bright-highlight(#eef2f9)', rgb: { r: 238, g: 242, b: 249, a: 1 } },
      ]
      const assertBannerContrast = (label, fgStr, bgStr) => {
        const fg = parseRgba(fgStr)
        const bg = parseRgba(bgStr)
        assert.ok(fg && bg, `${theme}/${label}: valid RGBA colors (${fgStr} on ${bgStr})`)
        for (const backdrop of bannerBackdrops) {
          const effBg = compositeOver(bg, backdrop.rgb)
          const ratio = contrastRatio(fg, effBg)
          assert.ok(ratio >= 4.5, `${theme}/${label} over ${backdrop.name}: WCAG contrast must be >= 4.5:1, got ${ratio.toFixed(2)}:1 (fg=${fgStr}, bg=${bgStr})`)
        }
      }
      assertBannerContrast('done+unread(gradient-banner)', snapshot.doneBadgeColor, snapshot.doneBadgeBg)
      assertBannerContrast('done+unread(dark-image-banner)', snapshot.doneImgBadgeColor, snapshot.doneImgBadgeBg)
      assertBannerContrast('plan-review(dark-image-banner)', snapshot.planBannerColor, snapshot.planBannerBg)
      assertBannerContrast('idle+unread(gradient-banner)', snapshot.idleBannerColor, snapshot.idleBannerBg)

      // Semantic color assertions
      const planRgb = parseRgb(snapshot.planColor)
      assert.ok(planRgb && planRgb.r > 160 && planRgb.g > 70 && planRgb.b < 90, `${theme}: plan-review PendingBadge must be amber, got ${snapshot.planColor}`)
      const doneRgb = parseRgb(snapshot.doneBadgeColor)
      assert.ok(doneRgb && doneRgb.g > doneRgb.r && doneRgb.g > doneRgb.b, `${theme}: done unread badge must be emerald green, got ${snapshot.doneBadgeColor}`)
      const idleRgb = parseRgb(snapshot.idleBadgeColor)
      assert.ok(idleRgb && (idleRgb.b - idleRgb.r) < 40, `${theme}: idle unread badge must be neutral (not running blue), got ${snapshot.idleBadgeColor}`)

      const expectedSelRgb = theme === 'dark' ? 'rgb(238, 242, 250)' : 'rgb(24, 34, 53)'
      assert.ok(snapshot.railSelShadow.includes(expectedSelRgb), `${theme}: rail selected ring must be ${expectedSelRgb}, got ${snapshot.railSelShadow}`)
      assert.ok(snapshot.narrowSelShadow.includes(expectedSelRgb), `${theme}: narrow selected ring must be ${expectedSelRgb}, got ${snapshot.narrowSelShadow}`)
      assert.doesNotMatch(snapshot.railSelShadow, /124,\s*58,\s*237|167,\s*139,\s*250/, `${theme}: rail selected ring must not be violet`)
      assert.doesNotMatch(snapshot.narrowSelShadow, /124,\s*58,\s*237|167,\s*139,\s*250/, `${theme}: narrow selected ring must not be violet`)

      const railDoneRgb = parseRgb(snapshot.railDoneBg)
      const narrowDoneRgb = parseRgb(snapshot.narrowDoneBg)
      assert.ok(railDoneRgb && railDoneRgb.g > railDoneRgb.r && railDoneRgb.g > railDoneRgb.b, `${theme}: rail done badge must be emerald, got ${snapshot.railDoneBg}`)
      assert.ok(narrowDoneRgb && narrowDoneRgb.g > narrowDoneRgb.r && narrowDoneRgb.g > narrowDoneRgb.b, `${theme}: narrow done badge must be emerald, got ${snapshot.narrowDoneBg}`)

      // Compact rail: micro-pin must never overlap top-right pending badge, unread badge, or bottom-right avatar dot in 2D
      const overlaps = (a, b) => a.left < b.right - 0.5 && a.right > b.left + 0.5 && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5
      assert.equal(overlaps(snapshot.railPinRect, snapshot.railPlanRect), false, `${theme}: rail pin overlaps plan-review badge: pin=${JSON.stringify(snapshot.railPinRect)} plan=${JSON.stringify(snapshot.railPlanRect)}`)
      assert.equal(overlaps(snapshot.railPinRect, snapshot.railPlanDotRect), false, `${theme}: rail pin overlaps avatar status dot: pin=${JSON.stringify(snapshot.railPinRect)} dot=${JSON.stringify(snapshot.railPlanDotRect)}`)
      assert.equal(overlaps(snapshot.railDonePinRect, snapshot.railDoneBadgeRect), false, `${theme}: rail pin overlaps unread badge: pin=${JSON.stringify(snapshot.railDonePinRect)} badge=${JSON.stringify(snapshot.railDoneBadgeRect)}`)
      assert.ok(snapshot.railDonePinRect.right <= snapshot.railDoneBadgeRect.left + 0.5, `${theme}: rail pin stays clear of unread badge horizontally`)

      // Narrow rail: pin divider sits cleanly between pinned & unpinned buttons
      assert.ok(snapshot.narrowPinnedRect.bottom <= snapshot.narrowSepRect.top + 0.5, `${theme}: narrow divider overlaps pinned btn`)
      assert.ok(snapshot.narrowSepRect.bottom <= snapshot.narrowUnpinnedRect.top + 0.5, `${theme}: narrow divider overlaps unpinned btn`)

      // Rest-state checks for every wide card
      for (const id of cardIds) {
        const c = snapshot.cards[id]
        assert.ok(Math.abs(c.rowRect.height - 50) <= 0.5, `${theme}/${id}: rest height must be 50px, got ${c.rowRect.height}`)
        assert.equal(c.pinOpacity, 0, `${theme}/${id}: hover pin button must be hidden at rest`)
        assert.equal(c.pinPointer, 'none', `${theme}/${id}: hover pin button must not capture clicks at rest`)
        const pinRgb = parseRgb(c.pinColor)
        assert.ok(pinRgb && (pinRgb.b - pinRgb.r) < 50, `${theme}/${id}: pin button must be achromatic (not running blue), got ${c.pinColor}`)

        if (pinnedIds.has(id)) {
          assert.equal(c.inlinePinOpacity, 1, `${theme}/${id}: pinned card shows inline micro-pin at rest`)
          if (c.timeRect) {
            assert.equal(c.timeOpacity, 1, `${theme}/${id}: pinned card preserves full timestamp at rest`)
            assert.ok(c.inlinePinRect.right <= c.timeRect.left + 0.5, `${theme}/${id}: inline pin must not overlap timestamp`)
          }
          assert.ok(c.inlinePinRect.right <= c.pinRect.left + 0.5, `${theme}/${id}: inline pin must stay clear of right hover pin slot`)
        } else {
          assert.equal(c.inlinePinOpacity, null, `${theme}/${id}: unpinned card has no inline pin`)
        }
      }

      // Hover-state checks for every wide card via real CDP mouse move
      for (const id of cardIds) {
        const rest = snapshot.cards[id]
        await cdp('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: rest.rowRect.left + 28,
          y: rest.rowRect.top + rest.rowRect.height / 2,
        })
        await new Promise(r => setTimeout(r, 40))

        const hovered = await evalJs(`(() => {
          const rectOf = el => {
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
          };
          const row = document.getElementById('row-${id}');
          const name = document.getElementById('name-${id}');
          const inlinePin = document.getElementById('inline-pin-${id}');
          const time = document.getElementById('time-${id}');
          const pin = document.getElementById('pin-${id}');
          const pinRect = rectOf(pin);
          const hit = document.elementFromPoint(pinRect.left + pinRect.width / 2, pinRect.top + pinRect.height / 2);
          return {
            rowRect: rectOf(row),
            nameRect: rectOf(name),
            inlinePinOpacity: inlinePin ? Number(getComputedStyle(inlinePin).opacity) : null,
            timeOpacity: time ? Number(getComputedStyle(time).opacity) : null,
            pinRect,
            pinOpacity: Number(getComputedStyle(pin).opacity),
            pinPointer: getComputedStyle(pin).pointerEvents,
            pinHitSelf: Boolean(hit && (hit === pin || pin.contains(hit))),
          };
        })()`)

        // Zero height jitter
        assert.ok(Math.abs(hovered.rowRect.height - 50) <= 0.5, `${theme}/${id}: hover height must remain 50px, got ${hovered.rowRect.height}`)
        assert.ok(Math.abs(hovered.rowRect.height - rest.rowRect.height) < 0.1, `${theme}/${id}: zero height shift on hover`)

        // Zero text jump on long & short names
        assert.ok(Math.abs(hovered.nameRect.width - rest.nameRect.width) < 0.5, `${theme}/${id}: name width must not jump on hover (${rest.nameRect.width} -> ${hovered.nameRect.width})`)
        assert.ok(Math.abs(hovered.nameRect.left - rest.nameRect.left) < 0.5, `${theme}/${id}: name left must not jump on hover`)

        // Hover pin visible & directly hittable, timestamp hidden
        assert.equal(hovered.pinOpacity, 1, `${theme}/${id}: hover reveals interactive .kode-bot-pin`)
        assert.equal(hovered.pinPointer, 'auto', `${theme}/${id}: hover .kode-bot-pin is clickable`)
        assert.equal(hovered.pinHitSelf, true, `${theme}/${id}: elementFromPoint hits .kode-bot-pin`)
        if (hovered.timeOpacity !== null) {
          assert.equal(hovered.timeOpacity, 0, `${theme}/${id}: hover hides timestamp cleanly`)
        }

        // STRICT PIN MUTUAL EXCLUSION: never two pins visible simultaneously!
        if (pinnedIds.has(id)) {
          assert.equal(hovered.inlinePinOpacity, 0, `${theme}/${id}: hover MUST hide inline micro-pin so two pins are never simultaneously visible`)
        }

        // Zero overlap between .kode-bot-name and .kode-bot-pin
        assert.ok(hovered.nameRect.right <= hovered.pinRect.left + 0.5, `${theme}/${id}: .kode-bot-name overlaps .kode-bot-pin (nameRight=${hovered.nameRect.right}, pinLeft=${hovered.pinRect.left})`)

        // Selected card clearance from 3px right chrome bar
        if (id === 'long-pin-sel') {
          assert.ok(hovered.pinRect.right <= hovered.rowRect.right - 5, `${theme}/${id}: hover pin stays clear of 3px selected right bar (pinRight=${hovered.pinRect.right}, rowRight=${hovered.rowRect.right})`)
        }
      }

      // Keyboard focus-within mutual exclusion check (mouse parked away)
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 })
      await new Promise(r => setTimeout(r, 30))
      const focusState = await evalJs(`(() => {
        const pin = document.getElementById('pin-long-pin-sel');
        pin.focus();
        const res = {
          pinOpacity: Number(getComputedStyle(pin).opacity),
          inlinePinOpacity: Number(getComputedStyle(document.getElementById('inline-pin-long-pin-sel')).opacity),
          timeOpacity: Number(getComputedStyle(document.getElementById('time-long-pin-sel')).opacity),
          height: document.getElementById('row-long-pin-sel').getBoundingClientRect().height,
        };
        pin.blur();
        return res;
      })()`)
      assert.equal(focusState.pinOpacity, 1, `${theme}: focus-within reveals .kode-bot-pin`)
      assert.equal(focusState.inlinePinOpacity, 0, `${theme}: focus-within hides .kode-pin-inline (zero double pin)`)
      assert.equal(focusState.timeOpacity, 0, `${theme}: focus-within hides .kode-bot-time`)
      assert.ok(Math.abs(focusState.height - 50) <= 0.5, `${theme}: focus-within keeps 50px height`)
    }

    // Real CDP @media(hover:none) touch-device verification: .kode-bot-pin stays visible while .kode-pin-inline & .kode-bot-time hide
    await cdp('Emulation.setDeviceMetricsOverride', { width: 420, height: 900, deviceScaleFactor: 2, mobile: true })
    await cdp('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })
    await new Promise(r => setTimeout(r, 50))
    const touchState = await evalJs(`(() => {
      const hoverNoneMatches = window.matchMedia('(hover: none)').matches;
      const pin = document.getElementById('pin-long-pin-sel');
      const inlinePin = document.getElementById('inline-pin-long-pin-sel');
      const time = document.getElementById('time-long-pin-sel');
      return {
        hoverNoneMatches,
        pinOpacity: Number(getComputedStyle(pin).opacity),
        pinPointer: getComputedStyle(pin).pointerEvents,
        inlinePinOpacity: Number(getComputedStyle(inlinePin).opacity),
        timeOpacity: Number(getComputedStyle(time).opacity),
      };
    })()`)
    assert.equal(touchState.hoverNoneMatches, true, 'CDP mobile+touch emulation activates @media(hover:none)')
    assert.equal(touchState.pinOpacity, 1, '@media(hover:none) shows interactive .kode-bot-pin at rest')
    assert.equal(touchState.pinPointer, 'auto', '@media(hover:none) makes .kode-bot-pin clickable at rest')
    assert.equal(touchState.inlinePinOpacity, 0, '@media(hover:none) hides .kode-pin-inline so two pins never coexist')
    assert.equal(touchState.timeOpacity, 0, '@media(hover:none) hides .kode-bot-time cleanly behind .kode-bot-pin')
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})

test('partner navigation clears PA before opening a chat, including the workspace fallback', () => {
  const sidebar = readFileSync(new URL('../src/agent-client/workspace-sidebar.js', import.meta.url), 'utf8')
  const source = sidebar.slice(sidebar.indexOf('    const openPartnerSession ='), sidebar.indexOf('    const waitingForTree ='))
  for (const direct of [true, false]) {
    const events = []
    const layout = { selectPanel: id => events.push(['panel', id]) }
    const navigate = new Function('avatarContext', 'openBotChat', 'open', 'closeLocalRemoteView', 'currentHost',
      source + '\nreturn openPartnerSession')({ get: () => layout }, direct ? id => events.push(['chat', id]) : undefined,
      id => events.push(['fallback', id]), () => {}, 'local')
    navigate('kode-host:local/foo%2Fbar')
    assert.deepEqual(events, [['panel', null], [direct ? 'chat' : 'fallback', 'foo/bar']])
  }
})
