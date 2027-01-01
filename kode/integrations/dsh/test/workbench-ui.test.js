import { headlessArgs, resolveChrome } from './headless-chrome.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readAgentClientSource } from '../scripts/build-agent-client.js'
import { dictionaries, readTable } from '../scripts/i18n-table.js'
import { readWorkbenchUi } from '../scripts/read-workbench-ui.js'
import {
  buildDshDotView,
  isAllGroupsSelected,
  renderBackendAvatar,
  renderDshTopFilters,
  renderUsageIsland,
  renderUsageTable,
  usageView,
} from '../packages/chat/usage-island.js'
import { IslandRawDetails, islandDetailGroups } from '../packages/chat/usage-island-history.js'
import { readFileSync } from 'node:fs'
const source = await readWorkbenchUi()
const headerActions = 'conversation.session.header.actions'
test('legacy jobs keep their bindings by the avatar while the native session panel keeps its own toggle', () => {
  const entries = new Map(), subscribers = new Map(), cleanups = [], registrations = []
  const slots = {
    inject(name, setup) { cleanups.push(setup()) },
    entries(name) { return entries.get(name) ?? [] },
    subscribe(name, listener) {
      subscribers.set(name, listener)
      return () => subscribers.delete(name)
    },
    register(options, component) {
      const row = { options, component }
      registrations.push(row)
      return () => registrations.splice(registrations.indexOf(row), 1)
    },
  }
  const place = vm.runInNewContext(source + '\nplaceWorkbenchJobs', {
    react: {
      createElement: (type, props) => ({ type, props }),
      useCallback: callback => callback,
      useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    },
    react_dom: { createPortal: (child, target) => ({ child, target }) },
  })
  const utilities = 'conversation.session.header.utilities'
  const nativePanel = () => {}, panel = { options: { id: 'session-panel' }, component: nativePanel }
  entries.set(utilities, [panel])
  place({ slots })
  assert.equal(subscribers.has(utilities), false)
  assert.equal(panel.component, nativePanel)
  const [anchor] = registrations
  assert.equal(registrations.length, 1)
  assert.equal(anchor.options.name, headerActions)
  assert.ok(anchor.options.order > -110 && anchor.options.order < -100)

  const native = () => {}, entry = { options: { id: 'job-list' }, component: native }
  const bindings = { sessionId: 'one', useJobs: () => {}, renderSlot: () => {} }
  entries.set(headerActions, [entry])
  subscribers.get(headerActions)()
  const wrapper = entry.component
  subscribers.get(headerActions)()
  assert.equal(entry.component, wrapper)

  const target = {}, { ref } = anchor.component(bindings).props
  assert.equal(wrapper(bindings).type, native)
  ref(target)
  const portal = wrapper(bindings)
  assert.equal(portal.child.type, native)
  assert.equal(portal.child.props, bindings)
  assert.equal(portal.target, target)
  assert.equal(wrapper({ sessionId: 'two' }).type, native)
  ref(null)
  assert.equal(wrapper(bindings).type, native)

  for (const cleanup of cleanups.reverse()) cleanup()
  assert.equal(entry.component, native)
  assert.equal(registrations.length, 0)
})
test('worktree search lives inside the dropdown and preserves selection while filtering local and remote branches', async () => {
  const client = await readAgentClientSource()
  let cursor = 0, value = 'refs/heads/main'
  const state = [], info = { branch: 'main', commit: '1234567890', branches: [{ name: 'main', ref: value, commit: '1234567890' }, { name: 'origin/FEATURE', ref: 'refs/remotes/origin/FEATURE', commit: '2345678901' }] }
  const scope = { h: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }), kodeT: (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => n in params ? String(params[n]) : m) : key,
    Menu: 'menu', IconChevronDownOutlineRegular: 'chevron', IconSearchOutlineRegular: 'search', IconCheckOutlineRegular: 'check',
    useState(initial) { const i = cursor++; if (!(i in state)) state[i] = initial; return [state[i], next => { state[i] = next }] } }
  vm.runInNewContext(client.slice(client.indexOf('  function BranchPicker('), client.indexOf('  function WorktreeForm(')), scope)
  const render = () => { cursor = 0; return scope.BranchPicker({ info, value, disabled: false, onChange: next => { value = next } }) }
  const find = (node, predicate) => node && typeof node === 'object' ? predicate(node) ? node : (node.children ?? []).map(child => find(child, predicate)).find(Boolean) : undefined
  let tree = render(), menu = find(tree, node => node.type === 'menu')
  assert.equal(menu.props.open, false)
  assert.equal(find(tree, node => node.props.type === 'search'), find(menu, node => node.props.type === 'search'))
  menu.props.anchor.props.onClick(); tree = render(); menu = find(tree, node => node.type === 'menu')
  assert.equal(menu.props.open, true); assert.equal(menu.props.portal, true)
  find(menu, node => node.props.type === 'search').props.onChange({ target: { value: '  feature ' } }); tree = render()
  assert.equal(value, 'refs/heads/main')
  assert.equal(find(tree, node => node.props.className === 'kode-branch-name').children[0], 'origin/FEATURE')
  assert.equal(find(tree, node => node.props['aria-checked'] === true), undefined)
  find(tree, node => node.props.role === 'menuitemradio').props.onClick(); tree = render()
  assert.equal(value, 'refs/remotes/origin/FEATURE'); assert.equal(find(tree, node => node.type === 'menu').props.open, false)
  find(tree, node => node.type === 'menu').props.anchor.props.onClick(); tree = render()
  find(tree, node => node.props.type === 'search').props.onChange({ target: { value: 'missing' } }); tree = render()
  assert.equal(value, 'refs/remotes/origin/FEATURE'); assert.match(find(tree, node => node.props.role === 'status').children[0], /没有匹配/)
})

for (const initialPeriod of ['today', 'follow']) test(`token island (${initialPeriod}) loads all devices, filters details and keeps polling in the background`, async () => {
  let enabled = true, meterPeriod = initialPeriod, poll
  let cursor = 0, host = 'local', activityState = { state: 'awaiting', label: '全局：2 个会话等待操作' }
  const state = [], effects = [], requests = [], listeners = new Map()
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) })
  const react = { createElement: h, Fragment: 'fragment',
    useState(initial) { const i = cursor++; if (!(i in state)) state[i] = initial; return [state[i], value => { state[i] = typeof value === 'function' ? value(state[i]) : value }] },
    useRef(initial) { const i = cursor++; return state[i] ??= { current: initial } }, useId: () => 'usage-panel', useCallback: fn => fn, useSyncExternalStore: (subscribe, snapshot) => snapshot(),
    useEffect(fn, deps) { const i = cursor++, previous = state[i]; if (!previous || deps.some((value, j) => value !== previous.deps[j])) { previous?.cleanup?.(); const effect = { deps }; state[i] = effect; effects.push(() => { effect.cleanup = fn() }) } } }
  const transport = { get current() { return host } }
  const fetch = async (path, options) => {
    requests.push({ path, options })
    if (path.startsWith('/api/kode/model-quota?')) {
      assert.equal(path, '/api/kode/model-quota?force=0')
      const quotaWindow = (group, label, id, window_minutes, remaining_percent, resets_at_ms) => ({
        group, label, id, window_minutes, remaining_percent, used_percent: 100 - remaining_percent, resets_at_ms,
      })
      const local = { backend: 'antigravity', source: 'local', plan: 'Pro', windows: [
        quotaWindow('Gemini Models', 'Weekly Limit Remaining', 'weekly', 10080, 80, 4102444800000),
        quotaWindow('Gemini Models', 'Five Hour Limit Remaining', 'five-hour', 300, 52, 4102444800000),
        quotaWindow('Claude and GPT models', 'Five Hour Limit Remaining', '3p-5h', 300, 100, 0),
      ] }
      const codex = { backend: 'codex', source: 'local', plan: 'ChatGPT', windows: [
        quotaWindow('Codex', 'Monthly', 'monthly', 43200, 99, 4102444800000),
      ] }
      const remote = { backend: 'codex', source: 'ssh:build', device_name: 'Build',
        windows: [quotaWindow('Codex', '5h Session', '5h', 300, 0, 0)] }
      return { ok: true, json: async () => ({
        fetched_at_ms: Date.now(),
        avatars: {
          antigravity: { id: 'gallery/owl', url: '/api/kode/avatars/media?avatar=gallery/owl', name: '极光机甲鸮' },
        },
        backends: [local, codex, remote],
        warnings: ['Build 的订阅额度暂不可用。'],
      }) }
    }
    const remote = path.includes('since_ms=') ? 4800 : path.includes('period=all') ? 3600 : path.includes('period=month') ? 2400 : 1200
    const rows = [{ source: 'local', backend: 'codex', model: 'shared', total_tokens: 600 }, { source: 'ssh:build', backend: 'codex', model: 'shared', total_tokens: remote }]
    const until = Number(new URL(path, 'https://fixture.invalid').searchParams.get('until_ms')) || Date.now()
    const end = new Date(until), pad = value => String(value).padStart(2, '0')
    const day = `${end.getFullYear()}-${pad(end.getMonth() + 1)}-${pad(end.getDate())}`
    const month = day.slice(0, 7), previous = new Date(end.getFullYear(), end.getMonth() - 1, 1)
    const timeline = path.includes('period=all')
      ? [{ date: `${previous.getFullYear()}-${pad(previous.getMonth() + 1)}`, rows }, { date: month, rows }]
      : path.includes('period=month')
        ? [{ date: month + '-01', rows }, { date: day, rows }]
        : [{ date: `${day}T${pad(end.getHours())}:00`, rows }]
    const prevMonthPrefix = `${previous.getFullYear()}-${pad(previous.getMonth() + 1)}`
    const daily = path.includes('period=all')
      ? [{ date: `${prevMonthPrefix}-15`, total_tokens: 600, by_backend: { codex: 600 } }, { date: day, total_tokens: 600 + remote, by_backend: { codex: 600 + remote } }]
      : []
    return { ok: true, json: async () => ({ totals: { total_tokens: 600 + remote }, devices: [{ id: 'local', name: '此计算机' }, { id: 'ssh:build', name: 'Build' }], rows, daily, timeline }) }
  }
  const popups = [], resizes = []
  const scope = { kodeDesktop: { island: true, resizeIsland(size) { resizes.push(size) } }, window: { open() {
    const popupListeners = new Map(), windowListeners = new Map()
    const popup = { listeners: popupListeners, addEventListener: (name, fn) => windowListeners.set(name, fn), removeEventListener: name => windowListeners.delete(name), closed: false, close() { this.closed = true }, screen: { availHeight: 1000 }, document: { hidden: false, addEventListener: (name, fn) => popupListeners.set(name, fn), removeEventListener: name => popupListeners.delete(name), createElement: () => ({}), head: { append() {} }, body: {} } }; popups.push(popup); return popup
  } }, react_dom: { createPortal: content => content }, react, context: { get: () => transport }, _deepseek_ai_dsh_client_ui_primitives: { IconChevronDownOutlineRegular: 'chevron', IconCloseOutlineRegular: 'close' },
    document: { querySelector: () => null, hidden: false, addEventListener: (name, fn) => listeners.set(name, fn), removeEventListener: name => listeners.delete(name) },
    fetch, AbortController, setTimeout, clearTimeout, setInterval: fn => { poll = fn; return 1 }, clearInterval() {}, Intl }
  const component = vm.runInNewContext(source + '\nKodeTokenIsland', scope)
  const render = () => { cursor = 0; const tree = component({ appearance: { subscribe: () => () => {}, getSnapshot: () => ({ tokenIsland: enabled, tokenPeriod: meterPeriod }) }, activity: { subscribe: () => () => {}, getSnapshot: () => activityState } }); effects.splice(0).forEach(fn => fn()); return tree }
  const settle = () => new Promise(resolve => setImmediate(resolve))
  const find = (node, predicate) => node && typeof node === 'object' ? predicate(node) ? node : (node.children ?? []).map(child => find(child, predicate)).find(Boolean) : undefined
  let tree = render(); await settle(); tree = render()
  const nativeStyle = find(tree, node => node.type === 'style' && Object.hasOwn(node.props, 'data-kode-native-island')).children.join('')
  assert.match(nativeStyle, /margin:0/)
  assert.ok(nativeStyle.lastIndexOf('.kode-token-rail,.kode-token-rail[data-dsh=true]{width:100%') > nativeStyle.lastIndexOf('.kode-token-rail[data-dsh=true]{width:min(640px'), 'both DSH native popup and Tauri model-monitor use exact-sized 100% rail windows')
  assert.equal(find(tree, node => node.type === 'strong').children[0], '1.8K')
  const hostWing = find(tree, node => node.props.className === 'kode-island-host')
  const usageWing = find(tree, node => node.props.className === 'kode-island-usage')
  const agyHalo = find(hostWing, node => node.props.className === 'kode-c2-halo' && node.props['data-backend'] === 'antigravity')
  const codexHalo = find(hostWing, node => node.props.className === 'kode-c2-halo' && node.props['data-backend'] === 'codex')
  assert.ok(agyHalo && codexHalo, 'non-camera pill keeps all C2 halo avatars in one compact row after the status dot')
  assert.equal(find(usageWing, node => node.props.className === 'kode-c2-halo'), undefined, 'non-camera pill never splits halos across a nonexistent camera gap')
  assert.equal(find(agyHalo, node => node.type === 'strong'), undefined, 'collapsed C2 halos use rings without inline text')
  assert.equal(find(agyHalo, node => node.type === 'img').props.src, '/api/kode/avatars/media?avatar=gallery/owl', 'custom DSH gallery avatar is used inside C2 halo')
  assert.match(agyHalo.props['aria-label'], /Antigravity · AGY · Gemini · 5h剩余 52%，AGY · Gemini · 周剩余 80%，AGY · Claude \/ GPT · 5h剩余 100%/)
  const tokStack = find(usageWing, node => node.props.className === 'kode-island-token-stack')
  assert.equal(tokStack.children[0].type, 'strong')
  assert.equal(tokStack.children[1].props.className, 'kode-island-period-label')
  assert.ok(requests.some(row => row.path === '/api/kode/model-quota?force=0'), 'collapsed DSH still loads the local quota')
  assert.equal(resizes.at(-1).width, 136, 'collapsed non-camera window reports compact content width instead of 250px')
  assert.equal(resizes.at(-1).wing, 75)
  assert.equal(resizes.at(-1).height, 28)
  assert.equal(resizes.at(-1).hudHeight, 0, 'a closed HUD keeps the collapsed window at its exact height')
  assert.equal(find(tree, node => node.props.className === 'kode-token-rail').props.style, undefined, 'the DSH popup leaves --kode-wing-width to the host that also owns --kode-camera-center')
  assert.equal(find(hostWing, node => node.type === 'i'), undefined, 'collapsed notch removes the legacy 6px status dot from .kode-island-host')
  const notchBtn = find(tree, node => node.props.className === 'kode-token-notch')
  assert.equal(notchBtn.props['data-state'], 'awaiting')
  assert.ok(find(notchBtn, node => node.props.className === 'kode-notch-aura-rim'), 'collapsed notch mounts Plan A U-rim aura layer')
  assert.ok(find(notchBtn, node => node.props.className === 'kode-notch-aura-wash'), 'collapsed notch mounts Plan A inner wash layer')
  activityState = { state: 'ongoing', label: '全局：1 个会话正在运行' }; tree = render()
  assert.equal(find(tree, node => node.props.className === 'kode-token-notch').props['data-state'], 'ongoing')
  const firstUsage = requests.find(row => row.path.startsWith('/api/kode/model-usage?scope=devices&'))
  assert.ok(firstUsage)
  assert.ok(firstUsage.options.signal)
  scope.document.hidden = true // The native island stays visible when the owner is backgrounded.
  for (const selectedPeriod of ['month', 'all', 'today']) {
    meterPeriod = selectedPeriod; tree = render()
    assert.equal(find(tree, node => node.type === 'strong').children[0], '—', 'never relabel a stale total as a new period')
    await settle(); tree = render(); await settle(); tree = render()
    assert.ok(requests.at(-1).path.includes(`period=${selectedPeriod}`))
    assert.match(find(tree, node => node.props.className === 'kode-token-notch').props['aria-label'], new RegExp(({today:'今日',month:'本月',all:'全部'})[selectedPeriod]))
  }
  let beforePoll = requests.length
  poll(); await settle(); tree = render()
  assert.ok(requests.length > beforePoll, 'visible native island keeps polling behind other apps')
  popups[0].document.hidden = true; beforePoll = requests.length
  poll(); await settle()
  assert.equal(requests.length, beforePoll, 'hidden owner and panel pause history scans')
  popups[0].document.hidden = false
  popups[0].listeners.get('visibilitychange')(); await settle(); tree = render()
  assert.ok(requests.length > beforePoll, 'native visibility resumes reads without foregrounding the owner')
  find(tree, node => node.props.className === 'kode-token-notch').props.onClick(); tree = render(); await settle(); tree = render()
  assert.ok(find(tree, node => node.props['aria-label'] === 'Token 用量'))
  assert.equal(resizes.at(-1).width, 640)
  assert.equal(resizes.at(-1).height, 820)
  assert.equal(resizes.at(-1).hudHeight, 0, 'an expanded island never grows the window for a tooltip')
  assert.equal(find(tree, node => node.props.className === 'kode-token-activity'), undefined, 'DSH has one history presentation')
  assert.ok(find(tree, node => node.props.className === 'kode-token-stack'), 'today keeps its area chart')
  assert.ok(find(tree, node => node.props.className === 'kode-dsh-filter-head'), 'Agent/Model/Device filters sit above visuals')
  const tableDrawer = find(tree, node => node.props.className === 'kode-token-disclosure kode-token-table-drawer')
  assert.ok(tableDrawer && !tableDrawer.props.open, 'breakdown table is demoted into a collapsed bottom pull-down drawer')
  const quota = find(tree, node => node.props['aria-label'] === '本机订阅额度')
  assert.equal(find(quota, node => node.props?.className === 'kode-c2-svg'), undefined, 'internal N1 uses zero rings so outer C2 rings never repeat inside')
  const ringEditBtn = find(quota, node => node.props?.className === 'kode-n1-ring-edit-btn')
  assert.ok(ringEditBtn, 'multi-window backend renders compact ring edit button inside quota detail bar')
  assert.equal(ringEditBtn.props['aria-expanded'], false)
  assert.equal(ringEditBtn.props['aria-label'], '编辑 Antigravity 圆环显示')
  assert.ok(find(ringEditBtn, node => node.type === 'svg' && node.props?.['data-icon'] === 'pencil' && node.props?.viewBox === '0 0 16 16' && node.props?.strokeWidth === 1.5), 'ring edit button uses unified 16x16 linear pencil SVG')
  assert.ok(ringEditBtn.children.includes('编辑圆环') && !JSON.stringify(ringEditBtn).includes('✎'), 'ring edit button drops legacy ✎ glyph while keeping copy')
  const filterBtn = find(quota, node => node.props?.className === 'kode-n1-filter-btn')
  assert.ok(filterBtn && find(filterBtn, node => node.type === 'svg' && node.props?.['data-icon'] === 'funnel'), 'quota filter button uses unified linear funnel SVG')
  const hoistedStrip = find(tree, node => node.props.className === 'kode-n1-top-strip')
  assert.ok(hoistedStrip, 'non-camera expanded notch hoists Agent tabs to the top notch-height strip')
  const agyTab = find(hoistedStrip, node => node.props.role === 'tab' && find(node, c => c.children?.includes('Antigravity')))
  const codexTab = find(hoistedStrip, node => node.props.role === 'tab' && find(node, c => c.children?.includes('Codex')))
  const allTab = find(hoistedStrip, node => node.props.role === 'tab' && node.children?.includes('全部并排'))
  assert.ok(agyTab && codexTab && allTab)
  assert.ok(find(allTab, node => node.type === 'svg' && node.props?.['data-icon'] === 'grid'), 'all-side-by-side tab renders unified linear grid SVG')
  const manageBtn = find(hoistedStrip, node => node.props?.className === 'kode-n1-manage-btn')
  assert.ok(manageBtn && find(manageBtn, node => node.type === 'svg' && node.props?.['data-icon'] === 'gear'), 'manage button renders unified linear gear SVG')
  assert.equal(JSON.stringify(hoistedStrip).includes('⚙'), false, 'top strip drops legacy ⚙ glyph')
  assert.equal(agyTab.props['aria-selected'], true)
  const gem5h = find(quota, node => node.props.className === 'kode-pace-meter' && find(node, c => c.children?.includes('AGY · Gemini · 5h')))
  const gemWeek = find(quota, node => node.props.className === 'kode-pace-meter' && find(node, c => c.children?.includes('AGY · Gemini · 周')))
  const thirdParty = find(quota, node => node.props.className === 'kode-pace-meter' && find(node, c => c.children?.includes('AGY · Claude / GPT · 5h')))
  assert.ok(find(gem5h, node => node.children?.includes('剩 52%')) && find(gem5h, node => node.props.className === 'kode-pace-tick'))
  assert.ok(find(gemWeek, node => node.children?.includes('剩 80%')))
  assert.equal(find(thirdParty, node => node.props.title === '暂无重置时间').children[0], '—')
  codexTab.props.onClick(); tree = render()
  const quotaCodex = find(tree, node => node.props['aria-label'] === '本机订阅额度')
  assert.ok(find(quotaCodex, node => node.props.title === 'Monthly · 99% 剩余'), 'the real local Codex monthly window coexists with Antigravity')
  allTab.props.onClick(); tree = render()
  assert.ok(find(tree, node => node.props.className === 'kode-n1-all-grid'), 'all-side-by-side tab renders compact multi-CLI linear bars')
  assert.equal(find(quota, node => node.props['data-quota-missing'] === 'codex'), undefined)
  assert.equal(find(quota, node => node.children?.includes('Build 的订阅额度暂不可用。')), undefined, 'remote quota warnings stay out of the local quota')
  assert.equal(find(tree, node => node.props.className === 'kode-quota-alert'), undefined, 'excluded remote quota cannot trigger the notch alert')
  const device = () => find(tree, node => node.type === 'button' && node.children.includes('设备'))
  device().props.onClick(); tree = render()
  assert.equal(device().props['aria-pressed'], true)
  const filters = () => find(tree, node => node.props.className === 'kode-token-filters')
  const build = find(filters(), node => node.type === 'button' && node.props.key === 'ssh:build')
  assert.match(build.props.title, /^Build · /)
  build.props.onClick(); tree = render()
  assert.equal(find(tree, node => node.props.className === 'kode-token-totals').children[0].children[1].children[0], '600')
  assert.equal(find(tree, node => node.type === 'strong').children[0], '1.8K', 'the menu bar stays at the all-device total')
  find(tree, node => node.type === 'button' && node.children.includes('本月')).props.onClick(); tree = render(); await settle(); tree = render()
  assert.ok(requests.some(row => row.path.includes('period=month')))
  assert.equal(find(tree, node => node.type?.name === 'IslandHistory').props.period, 'month')
  assert.equal(find(tree, node => node.type?.name === 'IslandHistory').props.key, 'dsh-month-preset-present')
  const nowForMonth = new Date()
  const expectedDaysInMonth = new Date(nowForMonth.getFullYear(), nowForMonth.getMonth() + 1, 0).getDate()
  assert.equal(find(tree, node => node.type?.name === 'IslandHistory').props.timeline.length, expectedDaysInMonth, 'month dot matrix renders every day of the full calendar month')
  assert.equal(find(tree, node => node.props.className === 'kode-token-stack'), undefined, 'month defaults to the full-width dot matrix')
  find(tree, node => node.type === 'button' && node.children.includes('累积图')).props.onClick(); tree = render()
  assert.ok(find(tree, node => node.props.className === 'kode-token-stack'), 'month also supports toggling to the smooth stacked area chart')
  find(tree, node => node.type === 'button' && node.children.includes('点阵')).props.onClick(); tree = render()
  assert.equal(find(tree, node => node.props.className === 'kode-token-activity'), undefined)
  for (const label of ['全部', '今天']) {
    find(tree, node => node.type === 'button' && node.children.includes(label)).props.onClick()
    tree = render(); await settle(); tree = render()
    assert.equal(find(tree, node => node.props.role === 'status' && node.children.includes('正在读取 CLI 历史…')), undefined)
    assert.ok(find(tree, node => node.props.className === 'kode-token-totals'), 'background period changes render the loaded totals')
    if (label === '全部') {
      assert.equal(find(tree, node => node.type?.name === 'IslandHistory').props.period, 'all')
      assert.equal(find(tree, node => node.type?.name === 'IslandHistory').props.key, 'dsh-all-preset-present')
      assert.ok(find(tree, node => node.type?.name === 'IslandHistory').props.timeline.length >= 15, 'all-time dot matrix buckets by day rather than by month')
      assert.match(find(tree, node => node.type?.name === 'IslandHistory').props.timeline[0].key, /^\d{4}-\d{2}-\d{2}$/)
      assert.ok(find(tree, node => node.type === 'button' && node.children.includes('累积图')), 'all period supports dual dot-matrix and stacked area switching')
    }
    assert.equal(find(tree, node => node.props.className === 'kode-token-activity'), undefined)
    assert.equal(Boolean(find(tree, node => node.props.className === 'kode-token-stack')), label === '今天')
  }
  const begin = () => find(tree, node => node.props['aria-label'] === '开始时间')
  const end = () => find(tree, node => node.props['aria-label'] === '结束时间')
  assert.equal(find(tree, node => node.type === 'button' && node.children.includes('自定义区间')), undefined)
  assert.ok(begin().props.value); assert.ok(end().props.value)
  assert.equal(find(tree, node => node.type === 'button' && node.children.includes('从此时至今')), undefined)
  begin().props.onChange({ target: { value: '2026-01-12T08:23' } }); tree = render(); await settle(); tree = render()
  assert.ok(requests.at(-1).path.includes(`since_ms=${new Date('2026-01-12T08:23').getTime()}`))
  end().props.onChange({ target: { value: '2026-01-13T12:00' } }); tree = render(); await settle(); tree = render()
  assert.ok(requests.at(-1).path.includes(`until_ms=${new Date('2026-01-13T12:00').getTime()}`))
  assert.ok(requests.at(-1).path.includes('period=today'))
  const requestCount = requests.length
  begin().props.onChange({ target: { value: '2026-01-14T08:23' } }); tree = render(); await settle(); tree = render()
  assert.equal(begin().props['aria-invalid'], true)
  assert.equal(requests.length, requestCount)
  meterPeriod = 'follow'; tree = render()
  assert.equal(find(tree, node => node.type === 'strong').children[0], '—')
  await settle(); tree = render()
  assert.equal(find(tree, node => node.type === 'strong').children[0], '5.4K')
  assert.match(find(tree, node => node.props.className === 'kode-token-notch').props['aria-label'], /所选范围/)
  assert.ok(requests.at(-1).path.includes(`until_ms=${new Date('2026-01-13T12:00').getTime()}`))
  find(tree, node => typeof node.props.onKeyDown === 'function').props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} }); tree = render(); await settle(); tree = render()
  assert.equal(find(tree, node => node.type === 'strong').children[0], '5.4K', 'closing details preserves the custom meter range')
  poll(); await settle(); tree = render()
  assert.ok(requests.at(-1).path.includes('since_ms='))
  find(tree, node => node.props.className === 'kode-token-notch').props.onClick(); tree = render(); await settle(); tree = render()
  for (const [label, total] of [['本月', '3K'], ['全部', '4.2K']]) {
    const before = requests.length
    find(tree, node => node.type === 'button' && node.children.includes(label)).props.onClick()
    tree = render()
    assert.equal(find(tree, node => node.type === 'strong').children[0], '—')
    await settle(); tree = render()
    assert.equal(find(tree, node => node.type === 'strong').children[0], total)
    assert.equal(requests.length, before + 1, 'following details reuses one statistics request')
    assert.equal(requests.at(-1).path.includes('since_ms='), false)
  }
  assert.equal(requests.some(row => row.path.includes('period=follow')), false)
  meterPeriod = 'today'; tree = render(); await settle(); tree = render(); await settle(); tree = render()
  assert.equal(find(tree, node => node.type === 'strong').children[0], '1.8K', 'fixed scope is restored when follow mode is disabled')
  const beforeSwitch = requests.length
  host = 'remote:fixture.example'; tree = render()
  assert.equal(find(tree, node => node.type === 'strong').children[0], '1.8K')
  await settle(); assert.equal(requests.length, beforeSwitch)
  find(tree, node => typeof node.props.onKeyDown === 'function').props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} }); tree = render()
  assert.equal(find(tree, node => node.props['aria-label'] === 'Token 用量').props['aria-hidden'], true)
  // Collapsed again: hovering a HUD target asks the Electron host for extra room.
  const collapsedRail = find(tree, node => node.props.className === 'kode-token-rail')
  const hoverHud = () => collapsedRail.props.onPointerOver({ target: { closest: () => ({ getAttribute: () => '剩余额度\n80%', getBoundingClientRect: () => ({ left: 0, bottom: 28, width: 24 }) }) } })
  hoverHud(); tree = render()
  const hud = find(tree, node => node.props.className === 'kode-island-hud')
  assert.ok(hud, 'the collapsed popup renders its floating HUD tooltip')
  hud.props.ref.current = { getBoundingClientRect: () => ({ bottom: 88.2 }) }
  hoverHud(); tree = render(); tree = render()
  assert.equal(resizes.at(-1).height, 28, 'collapsed height stays put while the HUD grows the transparent window')
  assert.equal(resizes.at(-1).hudHeight, 97, 'Electron receives the measured HUD bottom plus its gutter')
  collapsedRail.props.onPointerLeave(); tree = render(); tree = render()
  assert.equal(resizes.at(-1).hudHeight, 0, 'closing the HUD restores the collapsed window')
  assert.equal(popups.length, 1); assert.equal(popups[0].closed, false)
  enabled = false; assert.equal(render(), null); await settle()
  assert.equal(popups[0].closed, true)
  const stoppedRequests = requests.length
  render(); await settle(); assert.equal(requests.length, stoppedRequests)
  assert.equal(listeners.has('visibilitychange'), false)
  assert.equal(popups[0].listeners.size, 0)
  enabled = true; tree = render(); await settle(); tree = render(); await settle(); tree = render()
  assert.ok(requests.length > stoppedRequests)
  assert.equal(popups.length, 2); assert.equal(popups[1].closed, false)
  for (const value of state) value?.cleanup?.()
})

test('compact C2 quota halos clamp accessible readings and draw concentric rings without text', () => {
  const render = vm.runInNewContext(source + '\nrenderCompactQuota', { Intl })
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) })
  const tree = render(h, { backends: [{ backend: 'codex', windows: [{ group: 'Codex', label: 'Monthly', window_minutes: 43200, remaining_percent: 104 }] }] })
  const halo = tree.children[0]
  assert.equal(halo.props['aria-label'], 'Codex · 月度剩余 100%')
})

test('monthly quota windows keep explicit backend labels instead of collapsing to 月度', () => {
  const { quotaGroups, accountWindowEntries } = vm.runInNewContext(source + '\n({ quotaGroups, accountWindowEntries })', { Intl })
  const labelsOf = windows => Array.from(accountWindowEntries({ backend: 'cursor', groups: quotaGroups(windows, 'cursor', 'Cursor') }), entry => entry.shortLabel)
  const monthly = (label, id) => ({ group: 'Cursor', label, id, window_minutes: 43200, remaining_percent: 50 })
  assert.deepEqual(labelsOf([monthly('Monthly', 'monthly')]), ['月度'], 'a Monthly label still reads as 月度')
  assert.deepEqual(labelsOf([{ group: 'Cursor', id: 'monthly', window_minutes: 43200, remaining_percent: 50 }]), ['月度'], 'an unlabelled monthly window still reads as 月度')
  assert.deepEqual(labelsOf([monthly('Included', 'included'), monthly('Auto', 'auto'), monthly('API', 'api')]), ['Included', 'Auto', 'API'],
    'named Cursor monthly windows keep their own labels')
  assert.deepEqual(labelsOf([{ group: 'Codex', label: '5h Session', id: 'codex-primary', window_minutes: 300, remaining_percent: 50 },
    { group: 'Codex', label: 'Weekly', id: 'codex-secondary', window_minutes: 10080, remaining_percent: 50 }]), ['5h', '周'],
    '5h / weekly buckets keep their existing labels')
})

test('DSH explains missing local Codex quota without deriving it from token usage', () => {
  const render = vm.runInNewContext(source + '\nrenderQuota', { Intl })
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) })
  const find = (node, predicate) => node && typeof node === 'object' ? predicate(node) ? node : (node.children ?? []).map(child => find(child, predicate)).find(Boolean) : undefined
  const usageRows = [{ backend: 'codex', source: 'local', total_tokens: 987654321 },
    { backend: 'tcodex', source: 'ssh:build', total_tokens: 500 }]
  let tree = render(h, { backends: [] }, false, () => {}, undefined, usageRows)
  const missing = find(tree, node => node.props['data-quota-missing'] === 'codex')
  assert.match(missing.children[0], /本机额度接口未返回额度；请确认本机 CLI 已登录/)
  assert.doesNotMatch(missing.children[0], /987|Token|tokens/)
  assert.equal(find(tree, node => node.props['data-quota-missing'] === 'tcodex'), undefined, 'SSH history alone does not imply a missing local subscription')
  tree = render(h, { backends: [{ backend: 'codex', source: 'local', status: 'stale' }] }, false, () => {}, undefined, usageRows)
  assert.equal(find(tree, node => node.props['data-quota-missing'] === 'codex'), undefined)
  assert.ok(find(tree, node => node.children.includes('Codex：本机额度接口未返回额度；请确认本机 CLI 已登录且当前账号支持额度查询。')))
})

test('token island is registered once on the application overlay rather than inside each session', async () => {
  const seats = [], entries = []
  const document = { createElement: () => ({ dataset: {}, remove() {} }), head: { append() {} } }
  let retry
  const react = {
    Component: class { setState(next) { this.state = next } },
    createElement: (type, props) => ({ type, props }),
  }
  const install = vm.runInNewContext(source + '\ninstallWorkbenchUi', {
    document, react, setTimeout(fn) { retry = fn; return 1 }, clearTimeout(id) { if (id === 1) retry = null },
  })
  install({ inject(names, fn) { fn(this) }, get: () => null, effect: fn => fn(), slots: { inject: (seat, fn) => { seats.push(seat); if (seat === 'shell.overlay') fn() }, register: (options, component) => { entries.push({ options, component }); return () => {} } } })
  assert.equal(seats.filter(seat => seat === 'shell.overlay').length, 1)
  assert.equal(entries.length, 1); assert.equal(entries[0].options.id, 'kode-token-island')
  // Descendant failures retry inside the registered overlay and stop on unmount.
  const wrap = entries[0].component
  const Boundary = wrap({}).type
  assert.equal(wrap({}).type, Boundary)
  const instance = new Boundary()
  const component = instance.render().type
  instance.state = Boundary.getDerivedStateFromError()
  instance.componentDidCatch()
  assert.equal(instance.render(), null)
  retry()
  assert.equal(instance.render().type, component)
  instance.componentDidCatch()
  instance.componentWillUnmount()
  assert.equal(retry, null)
  const built = await readFile(new URL('../packages/chat/client.js', import.meta.url), 'utf8')
  assert.ok(built.includes('value.$$typeof || value.nodeType'))
  const embeddedEntries = []
  const embeddedInstall = vm.runInNewContext(source + '\ninstallWorkbenchUi', {
    document: { documentElement: { hasAttribute: name => name === 'data-kode-embed' }, createElement: () => ({ dataset: {}, remove() {} }), head: { append() {} } },
  })
  embeddedInstall({ inject(names, fn) { fn(this) }, get: () => null, effect: fn => fn(), slots: { inject: (seat, fn) => { if (seat === 'shell.overlay') fn() }, register: (options, component) => { embeddedEntries.push({ options, component }); return () => {} } } })
  assert.equal(embeddedEntries.length, 0, 'embedded kode.new-ui delegates to Kode Desktop screen-top usage island')
  for (const island of [true, false]) {
    const electronEntries = []
    const electronInstall = vm.runInNewContext(source + '\ninstallWorkbenchUi', {
      document: { ...document, documentElement: { hasAttribute: name => name === 'data-kode-embed' } },
      kodeDesktop: { island },
    })
    electronInstall({ inject(names, fn) { fn(this) }, get: () => null, effect: fn => fn(), slots: { inject: (seat, fn) => { if (seat === 'shell.overlay') fn() }, register: options => { electronEntries.push(options); return () => {} } } })
    assert.deepEqual(electronEntries.map(entry => entry.id), ['kode-token-island'], 'Electron owns the shared island with or without a native popup')
  }
  const build = await readFile(new URL('../scripts/build-chat.js', import.meta.url), 'utf8')
  assert.doesNotMatch(build, /react\.createElement\(KodeTokenIsland/)
})

test('period buckets begin with selected activity and retain elapsed gaps with multi-select totals', () => {
  const viewOf = vm.runInNewContext(source + '\nusageView', { Intl })
  const now = new Date(2026, 10, 6, 10, 30)
  const rows = [{ source: 'local', backend: 'codex', model: 'shared', total_tokens: 100, input_tokens: 80, output_tokens: 20 }, { source: 'ssh:build', backend: 'claude', model: 'shared', total_tokens: 50, input_tokens: 40, output_tokens: 10 }, { source: 'local', backend: 'claude', model: 'other', total_tokens: 30, input_tokens: 20, output_tokens: 10 }]
  const snapshot = { rows, devices: [{ id: 'local', name: '此计算机' }, { id: 'ssh:build', name: 'Build' }], timeline: [{ date: '2026-11-06T02:00', rows: rows.slice(0, 1) }, { date: '2026-11-06T10:00', rows: rows.slice(1) }] }
  let view = viewOf(snapshot, 'today', 'backend', null, now)
  assert.equal(view.timeline.length, 9); assert.equal(view.timeline[0].key, '2026-11-06T02:00')
  assert.equal(view.totals.total_tokens, 180); assert.equal(view.timeline.reduce((sum, bucket) => sum + bucket.total, 0), 180)
  view = viewOf(snapshot, 'today', 'backend', ['claude'], now)
  assert.equal(view.totals.total_tokens, 80); assert.equal(view.timeline.length, 1); assert.equal(view.timeline[0].key, '2026-11-06T10:00'); assert.equal(view.timeline[0].total, 80)
  view = viewOf(snapshot, 'today', 'model', ['shared'], now)
  assert.equal(view.rows.length, 1); assert.equal(view.totals.total_tokens, 150); assert.equal(view.timeline.at(-1).total, 50)
  view = viewOf(snapshot, 'today', 'model', ['shared', 'other'], now)
  assert.equal(view.totals.total_tokens, 180)
  view = viewOf(snapshot, 'today', 'source', ['local', 'ssh:build'], now)
  assert.equal(view.totals.total_tokens, 180); assert.equal(view.timeline.at(-1).total, 80)
  view = viewOf(snapshot, 'today', 'source', ['ssh:build'], now)
  assert.equal(view.rows[0].label, 'Build'); assert.equal(view.totals.total_tokens, 50)
  assert.equal(view.timeline[0].layers[0].label, 'Build'); assert.equal(view.timeline[0].total, 50)
  assert.equal(viewOf(snapshot, 'today', 'model', [], now).totals.total_tokens, 0)
  assert.equal(viewOf({ rows, timeline: [] }, 'month', 'model', null, now).timeline.length, 0)
  view = viewOf({ rows, timeline: [{ date: '2025-11', rows }, { date: '2026-11', rows }] }, 'all', 'model', null, now)
  assert.equal(view.timeline.length, 13); assert.equal(view.timeline[0].key, '2025-11'); assert.equal(view.timeline[1].total, 0)
})


test('stacked area boundaries add each selected series and support a single data point', () => {
  const scope = vm.runInNewContext(source + '\n({ usageView, usageAreaPaths, usagePeriod })', { Intl })
  const rows = [{ backend: 'a', model: 'one', total_tokens: 60 }, { backend: 'b', model: 'two', total_tokens: 40 }]
  const view = scope.usageView({ rows, timeline: [{ date: '2026-11-06T10:00', rows }] }, 'today', 'backend', null, new Date(2026, 10, 6, 10, 30))
  const paths = scope.usageAreaPaths(view)
  assert.equal(paths.length, 2)
  assert.match(paths[0].line, /M0.00 47.20 L560.00 47.20/)
  assert.match(paths[1].line, /M0.00 12.00 L560.00 12.00/)
  assert.match(paths[1].area, /L560.00 47.20 L0.00 47.20 Z$/)
  const since = new Date(2026, 10, 6, 8, 20).getTime()
  const custom = scope.usageView({ rows, timeline: [{ date: '2026-11-06T10:00', rows }] }, 'today', 'backend', null, new Date(2026, 10, 6, 10, 30), since)
  assert.equal(custom.timeline[0].key, '2026-11-06T08:00'); assert.equal(custom.timeline[0].total, 0)
  assert.equal(custom.timeline.at(-1).total, 100)
  const smooth = scope.usageAreaPaths(custom)
  assert.match(smooth[0].line, / C/, 'multi-point timelines use monotone cubic Bezier curves for rounded stacked areas')
  assert.equal(scope.usagePeriod('custom', since, since + 3600000), 'today')
  assert.equal(scope.usagePeriod('custom', since, since + 7 * 86400000), 'month')
  assert.equal(scope.usagePeriod('custom', since, since + 200 * 86400000), 'all')
})

test('Tauri desktop monitor and DSH share the unified symmetrical C2/N1 usage island without legacy Kode notch code', async () => {
  assert.doesNotMatch(source, /const dsh = !desktop/, 'legacy non-DSH Kode notch branch is completely removed')
  assert.doesNotMatch(source, /renderUsageBreakdown|renderUsageSummary|kode-quota-table|kode-token-activity/, 'legacy Kode notch layout helpers are deleted')
  assert.doesNotMatch(source, /IconChevronDownOutlineRegular/, 'collapsed notch has no dropdown chevron so kode.app and DSH stay identical')
  assert.doesNotMatch(source, /IconCloseOutlineRegular/, 'panel close button uses a self-contained inline SVG instead of the sprite icon')
  assert.match(source, /\.kode-token-notch-grid\{display:grid;grid-template-columns:var\(--kode-wing-width,116px\) var\(--kode-camera-gap,185px\) var\(--kode-wing-width,116px\)/, 'the inner grid wrapper owns the strict 3-column camera layout')
  assert.match(source, /html\[data-kode-menu-camera=true\] \.kode-island-camera-gap\{display:block;grid-column:2;grid-row:1;width:var\(--kode-camera-gap,185px\);height:100%;pointer-events:none\}/, 'the physical camera cutout column is a real empty element')
  assert.match(source, /html\[data-kode-menu-camera=true\] \.kode-island-period-label,html\[data-kode-menu-camera=true\] \.kode-token-rail\[data-dsh=true\] \.kode-island-period-label\{display:block\}/)
  // Verify Tauri desktop mode renders C2 quota halos, custom/masked backend icons, N1 tabs, and year heatmap
  const state = [], effects = []
  let cursor = 0
  const react = {
    Fragment: 'fragment',
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(v => v !== false && v != null) }),
    useState(initial) { const i = cursor++; if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial; return [state[i], next => { state[i] = typeof next === 'function' ? next(state[i]) : next }] },
    useEffect(fn, deps) { const i = cursor++, prior = state[i]; if (!prior || !deps || deps.some((v, idx) => !Object.is(v, prior.deps?.[idx]))) effects.push(() => { prior?.cleanup?.(); state[i] = { deps, cleanup: fn() } }) },
    useRef(initial) { const i = cursor++; return state[i] ??= { current: initial } },
    useId: () => 'tauri-panel',
    useSyncExternalStore: (_sub, get) => get(),
  }
  const scope = { react, react_dom: { createPortal: c => c }, document: { querySelector: () => null, hidden: false, addEventListener() {}, removeEventListener() {} }, AbortController, setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {}, Intl }
  const renderUsageIsland = vm.runInNewContext(source + '\nrenderUsageIsland', scope)
  const find = (node, pred) => node && typeof node === 'object' ? pred(node) ? node : (node.children ?? []).map(c => find(c, pred)).find(Boolean) : undefined
  let isOpen = true
  const desktopControls = {
    get open() { return isOpen },
    get present() { return isOpen },
    setOpen(next) { isOpen = next },
    panelRef() {},
    onPanelAnimationEnd() {},
    readUsage: async () => ({
      totals: { total_tokens: 2400, input_tokens: 1600, output_tokens: 600, cached_tokens: 200, requests: 12 },
      devices: [{ id: 'local', name: '此计算机' }],
      rows: [{ source: 'local', backend: 'cursor', model: 'claude-4.5', total_tokens: 2400, input_tokens: 1600, output_tokens: 600, cached_tokens: 200, requests: 12 }],
      timeline: [{ date: '2026-12-10T10:00', rows: [{ source: 'local', backend: 'cursor', model: 'claude-4.5', total_tokens: 2400 }] }],
    }),
    readQuota: async () => ({
      fetched_at_ms: Date.now(),
      backends: [{ backend: 'cursor', source: 'local', plan: 'Pro', windows: [{ label: 'Monthly', window_minutes: 43200, remaining_percent: 68, used_percent: 32, resets_at_ms: Date.now() + 86400000 }] }],
    }),
    resolveAvatar: key => key === 'cursor' ? { url: '/backend-icons/cursor.png', mask: true, tint: '#F54E00', fallback: 'CU' } : { url: null, fallback: 'KO' },
  }
  const icons = { IconChevronDownOutlineRegular: 'chevron', IconCloseOutlineRegular: 'close' }
  const run = () => { cursor = 0; const t = renderUsageIsland(react, scope.react_dom, icons, { desktop: desktopControls }); effects.splice(0).forEach(fn => fn()); return t }
  let tree = run()
  await new Promise(resolve => setImmediate(resolve))
  tree = run()
  assert.equal(tree.props['data-dsh'], 'true')
  assert.equal(tree.props.style, undefined, 'Tauri desktop host never writes an inline --kode-wing-width before the native window resize lands')
  assert.equal(find(tree, n => n.props?.className === 'kode-token-rail').props.style, undefined, 'no host writes an inline --kode-wing-width ahead of its own --kode-camera-center sync')
  const notch = find(tree, n => n.props?.className === 'kode-token-notch')
  const notchGrid = find(notch, n => n.props?.className === 'kode-token-notch-grid')
  assert.ok(notchGrid, 'the notch button wraps its wings in an inner grid container instead of being the grid itself')
  assert.deepEqual(notchGrid.children.map(child => child.props?.className), ['kode-island-host', 'kode-island-camera-gap', 'kode-island-usage'], 'the inner grid holds exactly host / camera gap / usage')
  assert.equal(find(notch, n => n.props?.className === 'kode-island-camera-gap').props['aria-hidden'], 'true')
  assert.equal(notch.children.some(child => child.type === 'chevron'), false, 'collapsed notch renders no dropdown chevron')
  const infoBtn = find(tree, n => n.props?.className === 'kode-token-info-btn')
  assert.equal(infoBtn.children[0].type, 'svg', 'info button renders unified linear SVG instead of Unicode ⓘ')
  assert.equal(infoBtn.children[0].props['data-icon'], 'info')
  assert.equal(infoBtn.children[0].props.width, 13)
  const refreshBtn = find(tree, n => n.props?.className === 'kode-token-refresh')
  assert.equal(refreshBtn.children[0].type, 'svg', 'refresh button renders unified linear SVG icon')
  assert.equal(refreshBtn.children[0].props['data-icon'], 'refresh')
  assert.equal(refreshBtn.children[0].props.width, 13)
  assert.equal(refreshBtn.props['aria-label'], '刷新数据')
  const close = find(tree, n => n.props?.className === 'kode-token-close')
  assert.equal(close.children[0].type, 'svg', 'panel close button renders a self-contained inline SVG')
  assert.equal(close.children[0].props['data-icon'], 'close')
  assert.equal(close.children[0].props.viewBox, '0 0 16 16')
  assert.equal(close.children[0].props.strokeWidth, 1.5)
  assert.equal(close.children[0].children[0].props.d, 'M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6')
  const halo = find(tree, n => n.props?.className === 'kode-c2-halo' && n.props['data-backend'] === 'cursor')
  assert.ok(halo, 'Tauri desktop monitor renders C2 concentric quota halo')
  const maskNode = find(halo, n => n.props?.className === 'kode-cli-avatar-mask')
  assert.ok(maskNode && maskNode.props.style.maskImage.includes('/backend-icons/cursor.png'), 'Tauri monochrome backend icon renders via tinted CSS mask')
  assert.ok(find(tree, n => n.props?.className === 'kode-quota kode-quota-n1'), 'Tauri desktop monitor renders unified N1 quota tabs and linear pacing bars')
  assert.ok(find(tree, n => n.props?.className === 'kode-dsh-filter-head'), 'Tauri desktop monitor renders top Agent/Model/Device filter hierarchy')
  for (const value of state) value?.cleanup?.()
})

test('DSH dot matrix renders GitHub-style horizontal month/week columns and vertical weekday rows with empty future slots', () => {
  const scope = vm.runInNewContext(source + '\n({ buildDshDotView, usageView, islandPeriodDots, usageIslandStyle })', { Intl })
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) })
  const findAll = (node, predicate, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (predicate(node)) out.push(node)
    for (const child of node.children ?? []) findAll(child, predicate, out)
    return out
  }
  const dec9 = new Date(2026, 11, 9, 15, 0).getTime()
  const rows = [{ backend: 'codex', model: 'gpt-5', source: 'local', total_tokens: 400 }, { backend: 'antigravity', model: 'gemini', source: 'local', total_tokens: 200 }]
  const monthSnap = { rows, timeline: [{ date: '2026-12-03', rows: [rows[0]] }, { date: '2026-12-09', rows }] }
  const mView = scope.usageView(monthSnap, 'month', 'backend', null, new Date(dec9))
  const mDots = scope.buildDshDotView(monthSnap, null, 'month', 'month', null, dec9, 'backend', null, mView.rows, mView)
  assert.equal(mDots.timeline.length, 31, 'December renders all 31 calendar days')
  assert.equal(mDots.timeline[0].key, '2026-12-01')
  assert.equal(mDots.timeline[0].future, false)
  assert.equal(mDots.timeline[2].key, '2026-12-03')
  assert.equal(mDots.timeline[2].total, 400)
  assert.equal(mDots.timeline[8].key, '2026-12-09')
  assert.equal(mDots.timeline[8].future, false)
  assert.equal(mDots.timeline[8].total, 600)
  assert.equal(mDots.timeline[9].key, '2026-12-10')
  assert.equal(mDots.timeline[9].future, true)
  assert.equal(mDots.timeline[30].key, '2026-12-31')
  assert.equal(mDots.timeline[30].future, true)

  const renderedMonth = scope.islandPeriodDots(h, mDots.timeline, mDots.max, n => String(n), String, 'month')
  assert.ok(renderedMonth.props.className.includes('kode-month-dots'), 'month dot matrix uses full-width chronological day strip instead of 5-col weekday tower')
  assert.equal(renderedMonth.props['data-single-row'], 'true')
  assert.equal(findAll(renderedMonth, n => n.props?.className === 'kode-heatmap-dow').length, 0, 'month dot matrix omits year-heatmap weekday axis')
  const cells = findAll(renderedMonth, n => n.type === 'span' && n.props?.role === 'img')
  assert.equal(cells.length, 31)
  assert.equal(cells[8].props['data-level'], 4)
  assert.equal(cells[9].props['data-future'], 'true')
  assert.equal(cells[9].props['data-level'], 'empty')
  assert.match(cells[9].props['aria-label'], /2026-12-10 · 尚未到达/)
  const footerBounds = findAll(renderedMonth, n => n.props?.className === 'kode-token-chart-labels')[0]
  assert.equal(footerBounds.children[0].children[0], '12/1')
  assert.equal(footerBounds.children[1].children[0], '12/31')

  const allSnap = {
    rows,
    timeline: [{ date: '2026-11', rows }, { date: '2026-12', rows }],
    daily: [
      { date: '2026-11-20', total_tokens: 150, by_backend: { codex: 100, antigravity: 50 } },
      { date: '2026-12-09', total_tokens: 600, by_backend: { codex: 400, antigravity: 200 } },
    ],
  }
  const aView = scope.usageView(allSnap, 'all', 'backend', ['antigravity'], new Date(dec9))
  const aDots = scope.buildDshDotView(allSnap, null, 'all', 'all', null, dec9, 'backend', ['antigravity'], aView.rows, aView)
  // Rolling 52 weeks + Sun..Wed of current week = 52 * 7 + 4 = 368 daily slots across 53 week columns
  assert.equal(aDots.timeline.length, 368, 'all-time renders full 53-week rolling year calendar')
  assert.equal(aDots.timeline[0].key, '2025-12-07')
  assert.equal(aDots.timeline.find(d => d.key === '2026-11-20')?.total, 50)
  assert.equal(aDots.timeline.at(-1).key, '2026-12-09')
  assert.equal(aDots.timeline.at(-1).total, 200)
  const renderedAll = scope.islandPeriodDots(h, aDots.timeline, aDots.max, n => String(n), String, 'all')
  const allMatrix = findAll(renderedAll, n => n.props?.className?.includes('kode-heatmap-matrix'))[0]
  assert.equal(allMatrix.props.style['--heatmap-cols'], '53')
  const allMonths = findAll(renderedAll, n => n.props?.className === 'kode-heatmap-month').map(n => n.children.join(''))
  assert.ok(allMonths.includes('1月') && allMonths.includes('6月') && allMonths.includes('11月'), 'horizontal header displays month labels across the year')
  const allDow = findAll(renderedAll, n => n.props?.className === 'kode-heatmap-dow')
  assert.deepEqual(allDow.map(n => [n.props.style.gridRow, n.children.join('')]), [['3', '周一'], ['5', '周三'], ['7', '周五']])
  // Guard against CSS specificity overriding [data-level="1..4"], cell size/gap, or GitHub-style 2px rounded corners on .kode-heatmap-cell
  assert.doesNotMatch(scope.usageIslandStyle, /\.kode-token-rail\[data-dsh=true\][^{]*\.kode-heatmap-cell\s*\{/)
  assert.doesNotMatch(scope.usageIslandStyle, /\.kode-token-period-days>span\{/)
  assert.match(scope.usageIslandStyle, /\.kode-token-period-days>span:not\(\.kode-heatmap-cell\)\{/)
  assert.match(scope.usageIslandStyle, /\.kode-heatmap-matrix[^{]*\{--dot-size:8px;--dot-gap:3px;/)
  assert.match(scope.usageIslandStyle, /\.kode-heatmap-cell,\.kode-heatmap-matrix>\.kode-heatmap-cell\{[^}]*width:var\(--dot-size,8px\);height:var\(--dot-size,8px\);[^}]*border-radius:2px;corner-shape:round;background:var\(--dot-bg,var\(--nb-hm-0\)\)/)
  assert.match(scope.usageIslandStyle, /\.kode-month-dots \.kode-heatmap-cell\{[^}]*border-radius:2\.5px;corner-shape:round\}/)
  assert.match(scope.usageIslandStyle, /\.kode-heatmap-cell\[data-level="1"\][^{]*\{--dot-bg:var\(--nb-hm-1\);background:var\(--nb-hm-1\)\}/)
  assert.match(scope.usageIslandStyle, /\.kode-heatmap-cell\[data-level="4"\][^{]*\{--dot-bg:var\(--nb-hm-4\);background:var\(--nb-hm-4\)\}/)
})

test('all icon and avatar status dots opt into corner-shape:round so global superellipse never creates squircles', async () => {
  const client = await readAgentClientSource()
  for (const selector of [
    '\\[data-review-status\\]',
    '\\.kode-relay-badge',
    '\\[data-branch-dot\\]',
    '\\.kode-workspace-status',
    '\\.kode-account-device-icon>i',
    '\\.kode-account-dot',
    '\\.kode-wt-dot',
    '\\.kode-panel-symbol-dot',
    '\\.kode-bot-session-unread',
    '\\.kode-bot-rail-pin',
    '\\.kode-bot-nameplate-avatar',
    '\\.kode-bot-avatar',
    '\\.kode-bot-template-glyph',
    // Switches now delegate to upstream DSH <Switch> (Switch.module.css owns border-radius:50% + corner-shape:round).
    '\\.kode-skeleton-avatar',
    '\\.kode-notch-cli-radio\\[aria-checked=true\\] \\.kode-notch-cli-radio-dot::after',
    '\\.kode-banner-color input\\[type=color\\]',
  ]) {
    assert.match(client, new RegExp(`${selector}\\{[^}]*border-radius:50%[^}]*corner-shape:round`), `${selector} must use circular corner-shape:round`)
  }
  const nameplateAvatarMatch = client.match(/\.kode-bot-nameplate-avatar\{([^}]*)\}/)
  assert.ok(nameplateAvatarMatch, '.kode-bot-nameplate-avatar rule must exist')
  const nameplateAvatarBody = nameplateAvatarMatch[1]
  assert.match(nameplateAvatarBody, /display:inline-flex;align-items:center;justify-content:center/, '.kode-bot-nameplate-avatar must center its inline-flex avatar without baseline whitespace')
  assert.match(nameplateAvatarBody, /border-radius:50%;corner-shape:round/, '.kode-bot-nameplate-avatar must opt into a round circle')
  assert.doesNotMatch(nameplateAvatarBody, /overflow\s*:\s*hidden/, '.kode-bot-nameplate-avatar must keep overflow visible so the status dot is not clipped')
})

test('collapsed hover HUD reports its measured bottom to the native hosts and restores them when it closes', async () => {
  const state = [], effects = []
  let cursor = 0
  const react = {
    Fragment: 'fragment',
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(v => v !== false && v != null) }),
    useState(initial) { const i = cursor++; if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial; return [state[i], next => { state[i] = typeof next === 'function' ? next(state[i]) : next }] },
    useEffect(fn, deps) { const i = cursor++, prior = state[i]; if (!prior || !deps || deps.some((v, idx) => !Object.is(v, prior.deps?.[idx]))) effects.push(() => { prior?.cleanup?.(); state[i] = { deps, cleanup: fn() } }) },
    useRef(initial) { const i = cursor++; return state[i] ??= { current: initial } },
    useId: () => 'hud-panel',
    useSyncExternalStore: (_sub, get) => get(),
  }
  const scope = { react, react_dom: { createPortal: c => c }, document: { querySelector: () => null, hidden: false, addEventListener() {}, removeEventListener() {} }, AbortController, setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {}, Intl }
  const renderUsageIsland = vm.runInNewContext(source + '\nrenderUsageIsland', scope)
  const find = (node, pred) => node && typeof node === 'object' ? pred(node) ? node : (node.children ?? []).map(c => find(c, pred)).find(Boolean) : undefined
  const hudReports = [], resizes = []
  let isOpen = false
  const desktopControls = {
    get open() { return isOpen },
    get present() { return isOpen },
    setOpen(next) { isOpen = next },
    panelRef() {},
    onPanelAnimationEnd() {},
    onMetrics() {},
    onHudHeight(metrics) { hudReports.push(metrics) },
    readUsage: async () => ({ totals: { total_tokens: 0 }, devices: [], rows: [], timeline: [] }),
    readQuota: async () => ({ fetched_at_ms: 0, backends: [] }),
  }
  const run = () => { cursor = 0; const t = renderUsageIsland(react, scope.react_dom, {}, { desktop: desktopControls }); effects.splice(0).forEach(fn => fn()); return t }
  let tree = run()
  await new Promise(resolve => setImmediate(resolve))
  tree = run()
  assert.equal(hudReports.at(-1).width, 114)
  assert.equal(hudReports.at(-1).height, 0, 'a closed HUD reports zero so the host restores the collapsed window')

  // Hovering a `[data-kode-hud]` target opens the tooltip below the collapsed bar.
  const rail = find(tree, n => n.props?.className === 'kode-token-rail')
  const hover = () => rail.props.onPointerOver({ target: { closest: () => ({ getAttribute: () => '剩余额度\n80%', getBoundingClientRect: () => ({ left: 0, bottom: 28, width: 24 }) }) } })
  hover(); tree = run()
  const hud = find(tree, n => n.props?.className === 'kode-island-hud')
  assert.ok(hud, 'the collapsed island renders its floating HUD tooltip')
  // React attaches the ref before the measure effect runs; emulate the layout box.
  hud.props.ref.current = { getBoundingClientRect: () => ({ bottom: 96.4 }) }
  hover(); tree = run(); tree = run()
  assert.equal(hudReports.at(-1).height, 105, 'HUD height is the measured bottom plus the shadow gutter')
  assert.equal(hudReports.at(-1).width, 114)

  // Expanded state keeps its own native height, so the HUD must not grow it further.
  isOpen = true; tree = run()
  assert.equal(hudReports.at(-1).height, 0, 'an expanded island never requests extra HUD room')

  isOpen = false; tree = run()
  rail.props.onPointerLeave(); tree = run(); tree = run()
  assert.equal(find(tree, n => n.props?.className === 'kode-island-hud'), undefined)
  assert.equal(hudReports.at(-1).height, 0, 'closing the HUD restores the collapsed native window')
  for (const value of state) value?.cleanup?.()
})

test('non-camera notch pill shrinks compactly without a center gap while physical camera mode keeps split wings', async () => {
  const { nativeIslandStyle: style, usageIslandStyle } = vm.runInNewContext(source + '\n({ nativeIslandStyle, usageIslandStyle })')
  assert.doesNotMatch(style, /min-width:250px/, 'native island style no longer forces a 250px floor')
  assert.doesNotMatch(usageIslandStyle, /min-width:250px/, 'DSH island CSS no longer forces a 250px floor')
  assert.doesNotMatch(usageIslandStyle, /\.kode-island-usage\{[^}]*margin-left:auto/, 'non-camera usage block no longer pushes away from the host block')
  assert.doesNotMatch(usageIslandStyle, /\.kode-token-notch-grid\{[^}]*justify-content:space-between/, 'non-camera notch grid no longer spreads content to opposite ends')
  assert.doesNotMatch(style, /\.kode-token-notch-grid\{[^}]*justify-content:space-between/, 'native non-camera notch grid no longer spreads content to opposite ends')
  assert.match(style, /max-width:100%;height:min\(var\(--kode-menu-height,28px\),100dvh\)/, 'the native bar is clamped by its own window')
  assert.match(style, /html:not\(\[data-kode-menu-camera=true\]\)[^{]*\.kode-token-notch\[aria-expanded=false\][^{]*\{min-width:0;width:max-content;max-width:100%\}/, 'collapsed non-camera pill fits content instead of stretching to 100%')
  assert.match(style, /html:not\(\[data-kode-menu-camera=true\]\) \.kode-token-notch-grid\{justify-content:center;gap:6px\}/, 'non-camera pill centers items with a compact 6px gap')
  assert.match(style, /html:not\(\[data-kode-menu-camera=true\]\) \.kode-island-usage\{margin-left:0\}/)
  assert.match(style, /html:not\(\[data-kode-menu-camera=true\]\) \.kode-island-usage:empty\{display:none\}/)
  assert.match(style, /html\[data-kode-menu-camera=true\] \.kode-token-notch-grid\{display:grid;grid-template-columns:var\(--kode-wing-width,116px\) var\(--kode-camera-gap,185px\) var\(--kode-wing-width,116px\)/, 'physical camera mode preserves the 3-column grid')

  const makeHarness = ({ isNotched, tokenMetric = 'tokens', backends = [] }) => {
    const state = [], effects = [], metricsReports = []
    let cursor = 0
    const react = {
      Fragment: 'fragment',
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(v => v !== false && v != null) }),
      useState(initial) { const i = cursor++; if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial; return [state[i], next => { state[i] = typeof next === 'function' ? next(state[i]) : next }] },
      useEffect(fn, deps) { const i = cursor++, prior = state[i]; if (!prior || !deps || deps.some((v, idx) => !Object.is(v, prior.deps?.[idx]))) effects.push(() => { prior?.cleanup?.(); state[i] = { deps, cleanup: fn() } }) },
      useRef(initial) { const i = cursor++; return state[i] ??= { current: initial } },
      useId: () => 'notch-layout-panel',
      useSyncExternalStore: (_sub, get) => get(),
    }
    const scope = {
      react,
      react_dom: { createPortal: c => c },
      document: { documentElement: { dataset: { kodeMenuCamera: String(isNotched) } }, querySelector: () => null, hidden: false, addEventListener() {}, removeEventListener() {} },
      AbortController, setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {}, Intl,
    }
    const renderUsageIsland = vm.runInNewContext(source + '\nrenderUsageIsland', scope)
    const desktopControls = {
      open: false,
      present: false,
      isNotched,
      setOpen() {},
      panelRef() {},
      onPanelAnimationEnd() {},
      onMetrics(m) { metricsReports.push(m) },
      readUsage: async () => ({ totals: { total_tokens: 1800 }, devices: [], rows: [], timeline: [] }),
      readQuota: async () => ({ fetched_at_ms: Date.now(), backends }),
    }
    const appearance = { subscribe: () => () => {}, getSnapshot: () => ({ tokenIsland: true, tokenPeriod: 'today', tokenMetric }) }
    const run = () => { cursor = 0; const t = renderUsageIsland(react, scope.react_dom, {}, { appearance, desktop: desktopControls }); effects.splice(0).forEach(fn => fn()); return t }
    return { run, metricsReports, cleanup: () => { for (const value of state) value?.cleanup?.() } }
  }
  const find = (node, pred) => node && typeof node === 'object' ? pred(node) ? node : (node.children ?? []).map(c => find(c, pred)).find(Boolean) : undefined
  const findAll = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (pred(node)) out.push(node)
    for (const child of node.children ?? []) findAll(child, pred, out)
    return out
  }
  const twoBackends = [
    { backend: 'antigravity', source: 'local', windows: [{ label: '5h', window_minutes: 300, remaining_percent: 80 }] },
    { backend: 'codex', source: 'local', windows: [{ label: 'Monthly', window_minutes: 43200, remaining_percent: 90 }] },
  ]

  // 1. Non-camera mode: all halos stay in .kode-island-host and width is compact.
  const plain = makeHarness({ isNotched: false, backends: twoBackends })
  let tree = plain.run(); await new Promise(resolve => setImmediate(resolve)); tree = plain.run()
  const plainHost = find(tree, n => n.props?.className === 'kode-island-host')
  const plainUsage = find(tree, n => n.props?.className === 'kode-island-usage')
  assert.deepEqual(findAll(plainHost, n => n.props?.className === 'kode-c2-halo').map(n => n.props['data-backend']), ['antigravity', 'codex'])
  assert.deepEqual(findAll(plainUsage, n => n.props?.className === 'kode-c2-halo'), [])
  assert.equal(plain.metricsReports.at(-1).width, 136)
  plain.cleanup()

  // 1b. When real DOM boxes are available, collapsedWidth tightens to measured content width.
  const measured = makeHarness({ isNotched: false, backends: twoBackends })
  tree = measured.run()
  find(tree, n => n.props?.className === 'kode-token-notch').props.ref.current = {
    querySelector: sel => sel === '.kode-island-host' ? { getBoundingClientRect: () => ({ width: 62 }) } : { getBoundingClientRect: () => ({ width: 24 }) },
  }
  await new Promise(resolve => setImmediate(resolve))
  measured.run(); measured.run()
  assert.equal(measured.metricsReports.at(-1).width, 116, 'measured host + usage + padding tightens collapsedWidth beyond the analytical estimate')
  measured.cleanup()

  // 2. Non-camera halo-only mode (0 halos, metric=none) shrinks down to the 96px floor.
  const minimal = makeHarness({ isNotched: false, tokenMetric: 'none', backends: [] })
  minimal.run(); await new Promise(resolve => setImmediate(resolve)); minimal.run()
  assert.equal(minimal.metricsReports.at(-1).width, 96)
  minimal.cleanup()

  // 3. Physical camera notch mode preserves symmetrical left/right wing split around camera gap without a 116px floor.
  const notched = makeHarness({ isNotched: true, backends: twoBackends })
  tree = notched.run(); await new Promise(resolve => setImmediate(resolve)); tree = notched.run()
  const notchedHost = find(tree, n => n.props?.className === 'kode-island-host')
  const notchedUsage = find(tree, n => n.props?.className === 'kode-island-usage')
  assert.deepEqual(findAll(notchedHost, n => n.props?.className === 'kode-c2-halo').map(n => n.props['data-backend']), ['antigravity'])
  assert.deepEqual(findAll(notchedUsage, n => n.props?.className === 'kode-c2-halo').map(n => n.props['data-backend']), ['codex'])
  assert.equal(notched.metricsReports.at(-1).wing, 75)
  notched.cleanup()

  // 3b. Real DOM child measurement ignores the 116px grid-stretched track width and hovering scale(1.08), tightening wing to actual children + padding.
  const measuredNotched = makeHarness({ isNotched: true, backends: twoBackends })
  tree = measuredNotched.run()
  find(tree, n => n.props?.className === 'kode-token-notch').props.ref.current = {
    querySelector: sel => sel === '.kode-island-host'
      ? {
        getBoundingClientRect: () => ({ width: 116 }),
        scrollWidth: 116,
        children: [
          { offsetWidth: 23, getBoundingClientRect: () => ({ width: 24.84 }) },
          { offsetWidth: 23, getBoundingClientRect: () => ({ width: 23 }) },
        ],
        ownerDocument: { defaultView: { getComputedStyle: el => el.offsetWidth === 23 && el.getBoundingClientRect().width > 23 ? { display: 'inline-flex', transform: 'matrix(1.08, 0, 0, 1.08, 0, 0)' } : { display: 'flex', gap: '5px', transform: 'none' } } },
      }
      : {
        getBoundingClientRect: () => ({ width: 116 }),
        scrollWidth: 116,
        children: [
          { offsetWidth: 23, getBoundingClientRect: () => ({ width: 23 }) },
          { offsetWidth: 25, getBoundingClientRect: () => ({ width: 25.3 }) },
        ],
        ownerDocument: { defaultView: { getComputedStyle: () => ({ display: 'flex', gap: '5px', transform: 'none' }) } },
      },
  }
  await new Promise(resolve => setImmediate(resolve))
  measuredNotched.run(); measuredNotched.run()
  assert.equal(measuredNotched.metricsReports.at(-1).wing, 73, 'DOM child measurement tightens 3-ring + 66M wing to ceil(53.3 + 19) = 73px without grid-track feedback')
  measuredNotched.cleanup()

  // 4. Empty camera notch clamps to the 48px wing safety floor.
  const emptyNotched = makeHarness({ isNotched: true, tokenMetric: 'none', backends: [] })
  emptyNotched.run(); await new Promise(resolve => setImmediate(resolve)); emptyNotched.run()
  assert.equal(emptyNotched.metricsReports.at(-1).wing, 48)
  emptyNotched.cleanup()
})

test('non-camera cold-start notch resists narrow-viewport flex squashing and remeasures on portal mount', async () => {
  const { nativeIslandStyle: style } = vm.runInNewContext(source + '\n({ nativeIslandStyle })')
  assert.match(
    style,
    /html:not\(\[data-kode-menu-camera=true\]\) \.kode-island-host,html:not\(\[data-kode-menu-camera=true\]\) \.kode-island-usage\{flex-shrink:0;min-width:auto\}/,
    'non-camera host and usage flex items opt out of shrinking inside a narrow cold-start window',
  )
  assert.match(style, /html:not\(\[data-kode-menu-camera=true\]\) \.kode-island-usage\{margin-left:0\}/)
  assert.match(style, /html:not\(\[data-kode-menu-camera=true\]\) \.kode-island-usage:empty\{display:none\}/)
  assert.match(style, /html\[data-kode-menu-camera=true\] \.kode-island-host,[^{]*\{[^}]*min-width:0;overflow:hidden/)
  assert.match(style, /html\[data-kode-menu-camera=true\] \.kode-island-usage,[^{]*\{[^}]*min-width:0;overflow:hidden/)

  const find = (node, pred) => node && typeof node === 'object' ? pred(node) ? node : (node.children ?? []).map(c => find(c, pred)).find(Boolean) : undefined

  // 1. Narrow 96px viewport where getBoundingClientRect().width is squashed to 0px or 6px
  //    must still report full intrinsic scrollWidth in one shot without locking.
  for (const scenario of [
    { name: 'usage squashed to 0px', hostRect: 68, hostScroll: 68, usageRect: 0, usageScroll: 42, expectedWidth: 140 },
    { name: 'host & usage squashed to 64px/6px', hostRect: 64, hostScroll: 90, usageRect: 6, usageScroll: 58, expectedWidth: 178 },
  ]) {
    const state = [], effects = [], metricsReports = []
    let cursor = 0
    const react = {
      Fragment: 'fragment',
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(v => v !== false && v != null) }),
      useState(initial) { const i = cursor++; if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial; return [state[i], next => { state[i] = typeof next === 'function' ? next(state[i]) : next }] },
      useEffect(fn, deps) { const i = cursor++, prior = state[i]; if (!prior || !deps || deps.some((v, idx) => !Object.is(v, prior.deps?.[idx]))) effects.push(() => { prior?.cleanup?.(); state[i] = { deps, cleanup: fn() } }) },
      useRef(initial) { const i = cursor++; return state[i] ??= { current: initial } },
      useId: () => 'narrow-cold-start',
      useSyncExternalStore: (_sub, get) => get(),
    }
    const scope = {
      react,
      react_dom: { createPortal: c => c },
      document: { documentElement: { dataset: { kodeMenuCamera: 'false' } }, querySelector: () => null, hidden: false, addEventListener() {}, removeEventListener() {} },
      AbortController, setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {}, Intl,
    }
    const renderUsageIsland = vm.runInNewContext(source + '\nrenderUsageIsland', scope)
    const desktopControls = {
      open: false, present: false, isNotched: false,
      setOpen() {}, panelRef() {}, onPanelAnimationEnd() {},
      onMetrics(m) { metricsReports.push(m) },
      readUsage: async () => ({ totals: { total_tokens: 1850000, cost_usd: 12.4 }, devices: [], rows: [], timeline: [] }),
      readQuota: async () => ({ fetched_at_ms: Date.now(), backends: [
        { backend: 'antigravity', source: 'local', windows: [{ label: '5h', window_minutes: 300, remaining_percent: 80 }] },
        { backend: 'codex', source: 'local', windows: [{ label: 'Monthly', window_minutes: 43200, remaining_percent: 90 }] },
      ] }),
    }
    const appearance = { subscribe: () => () => {}, getSnapshot: () => ({ tokenIsland: true, tokenPeriod: 'today', tokenMetric: 'tokens' }) }
    const run = onBeforeEffects => {
      cursor = 0
      const tree = renderUsageIsland(react, scope.react_dom, {}, { appearance, desktop: desktopControls })
      onBeforeEffects?.(tree)
      effects.splice(0).forEach(fn => fn())
      return tree
    }
    run(tree => {
      find(tree, n => n.props?.className === 'kode-token-notch').props.ref.current = {
        querySelector: sel => sel === '.kode-island-host'
          ? { getBoundingClientRect: () => ({ width: scenario.hostRect }), scrollWidth: scenario.hostScroll }
          : { getBoundingClientRect: () => ({ width: scenario.usageRect }), scrollWidth: scenario.usageScroll },
      }
    })
    run()
    assert.equal(metricsReports.at(-1).width, scenario.expectedWidth, `${scenario.name}: reports full width from scrollWidth on first pass`)
    for (const value of state) value?.cleanup?.()
  }

  // 2. When nativeWindow transitions from null to the real popup window (portal mount),
  //    measurement re-runs even if usage/quota deps have not changed yet, and toggling enabled re-measures.
  const state = [], effects = [], resizes = []
  let cursor = 0, enabled = true
  const react = {
    Fragment: 'fragment',
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(v => v !== false && v != null) }),
    useState(initial) { const i = cursor++; if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial; return [state[i], next => { state[i] = typeof next === 'function' ? next(state[i]) : next }] },
    useEffect(fn, deps) { const i = cursor++, prior = state[i]; if (!prior || !deps || deps.some((v, idx) => !Object.is(v, prior.deps?.[idx]))) effects.push(() => { prior?.cleanup?.(); state[i] = { deps, cleanup: fn() } }) },
    useRef(initial) { const i = cursor++; return state[i] ??= { current: initial } },
    useId: () => 'portal-remeasure',
    useSyncExternalStore: (_sub, get) => get(),
  }
  let currentPopup, onDismiss
  const retries = []
  const createPopup = () => ({
    closed: false,
    close() { this.closed = true },
    screen: { availHeight: 1000 },
    addEventListener() {}, removeEventListener() {},
    document: {
      hidden: false,
      documentElement: { dataset: { kodeMenuCamera: 'false' }, getAttribute: () => 'false' },
      addEventListener() {}, removeEventListener() {},
      body: {},
    },
  })
  const scope = {
    kodeDesktop: { island: true, resizeIsland(size) { resizes.push(size) } },
    window: { open: () => (currentPopup = createPopup()) },
    react,
    react_dom: { createPortal: (content, target) => ({ portalTarget: target, children: [content] }) },
    document: { querySelector: () => null, hidden: false, addEventListener() {}, removeEventListener() {} },
    fetch: () => new Promise(() => {}),
    AbortController, setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {}, Intl,
  }
  scope.kodeDesktop.onIslandDismiss = cb => { onDismiss = cb; return () => { onDismiss = null } }
  scope.setTimeout = (fn, ms) => [250, 500, 1000].includes(ms) ? retries.push(fn) : setTimeout(fn, ms)
  const renderUsageIsland = vm.runInNewContext(source + '\nrenderUsageIsland', scope)
  const appearance = { subscribe: () => () => {}, getSnapshot: () => ({ tokenIsland: enabled, tokenPeriod: 'today', tokenMetric: 'tokens' }) }
  const run = onBeforeEffects => {
    cursor = 0
    const tree = renderUsageIsland(react, scope.react_dom, {}, { appearance })
    onBeforeEffects?.(tree)
    effects.splice(0).forEach(fn => fn())
    return tree
  }

  // Render 1: nativeWindow is null; trigger ref is not attached in popup yet.
  run()
  assert.equal(resizes.length, 0, 'no resizeIsland before nativeWindow exists')

  // Render 2: nativeWindow switched null -> popup; portal mounts the notch inside a 96px popup window.
  let usageScrollWidth = 44
  run(tree => {
    assert.ok(tree?.portalTarget, 'island renders into the popup portal once nativeWindow is set')
    find(tree, n => n.props?.className === 'kode-token-notch').props.ref.current = {
      querySelector: sel => sel === '.kode-island-host'
        ? { getBoundingClientRect: () => ({ width: 62 }), scrollWidth: 62 }
        : { getBoundingClientRect: () => ({ width: 6 }), scrollWidth: usageScrollWidth },
    }
  })
  // Render 3: applies measuredNotchWidth from the portal mount effect without expanding or changing data.
  run()
  assert.equal(resizes.at(-1).width, 136, 'null -> popup transition triggers remeasure and reports full width (62 + 6 + 44 + 24)')

  // Toggling enabled false -> true clears stale measurement and re-measures cleanly on remount.
  enabled = false
  run()
  enabled = true
  usageScrollWidth = 56
  run()
  run(tree => {
    find(tree, n => n.props?.className === 'kode-token-notch').props.ref.current = {
      querySelector: sel => sel === '.kode-island-host'
        ? { getBoundingClientRect: () => ({ width: 62 }), scrollWidth: 62 }
        : { getBoundingClientRect: () => ({ width: 0 }), scrollWidth: usageScrollWidth },
    }
  })
  run()
  assert.equal(resizes.at(-1).width, 148, 're-enabling island remeasures fresh portal width (62 + 6 + 56 + 24)')
  const originalPortal = scope.react_dom.createPortal
  for (const failure of ['cross-origin', 'portal', 'navigation']) {
    const stale = currentPopup
    if (failure === 'cross-origin') {
      Object.defineProperty(stale, 'document', { get() { throw new Error('SecurityError') } })
      stale.removeEventListener = () => { throw new Error('SecurityError') }
    } else if (failure === 'portal') {
      scope.react_dom.createPortal = () => { throw new Error('detached container') }
    } else {
      onDismiss({ reason: 'navigation' })
    }
    assert.ok(!run()?.portalTarget)
    assert.equal(stale.closed, true)
    assert.equal(retries.length, 1)
    scope.react_dom.createPortal = originalPortal
    retries.shift()()
    assert.equal(run().portalTarget, currentPopup.document.body)
    assert.notEqual(currentPopup, stale)
  }
  for (const value of state) value?.cleanup?.()
})

test('usage breakdown and detail tables preserve dark-mode text colors and tabular numerals in Quirks Mode about:blank', async () => {
  const { nativeIslandStyle: style, usageIslandStyle } = vm.runInNewContext(source + '\n({ nativeIslandStyle, usageIslandStyle })')

  // 1. Static CSS contract checks (also verify rebuilt client bundle stays in sync).
  assert.match(
    usageIslandStyle,
    /\.kode-token-panel table\{[^}]*line-height:1\.35;color:var\(--island-text\);font-variant-numeric:tabular-nums\}/,
    '.kode-token-panel table explicitly sets line-height, --island-text color, and tabular-nums against Quirks Mode table resets',
  )
  assert.match(
    usageIslandStyle,
    /\.kode-token-panel th:first-child\{text-align:left;max-width:225px;overflow:hidden;text-overflow:ellipsis\}/,
    '.kode-token-panel th:first-child keeps alignment/truncation without forcing bright color onto thead first column',
  )
  assert.match(
    usageIslandStyle,
    /\.kode-token-panel tbody th:first-child\{color:var\(--island-text\)\}/,
    'row headers inside tbody keep --island-text',
  )
  assert.match(
    usageIslandStyle,
    /\.kode-token-panel tbody td\{color:var\(--island-text\)\}/,
    'middle data cells inside tbody explicitly declare --island-text',
  )
  assert.match(
    usageIslandStyle,
    /\.kode-token-panel tbody td:last-child\{color:var\(--island-text\);font-weight:650\}/,
    'last column uses high-contrast neutral ink with higher specificity than tbody td',
  )
  assert.match(
    style,
    /html,body\{[^}]*color-scheme:dark;color:#f3f6fc;/,
    'nativeIslandStyle declares dark color-scheme and neutral light text on html,body',
  )

  const builtClient = await readFile(new URL('../packages/chat/client.js', import.meta.url), 'utf8')
  assert.ok(
    builtClient.includes('line-height:1.35;color:var(--island-text);font-variant-numeric:tabular-nums'),
    'rebuilt packages/chat/client.js contains updated usageIslandStyle table rules',
  )
  assert.ok(
    builtClient.includes('.kode-token-panel tbody td{color:var(--island-text)}'),
    'rebuilt packages/chat/client.js contains tbody td color rule',
  )
  assert.ok(
    builtClient.includes('color-scheme:dark;color:#f3f6fc;'),
    'rebuilt packages/chat/client.js contains nativeIslandStyle html,body dark defaults',
  )

  // 2. Real headless Chrome Quirks Mode (about:blank BackCompat) computed-style verification.
  const chrome = resolveChrome()
  if (!chrome) return

  const dir = await mkdtemp(join(tmpdir(), 'kode-usage-table-quirks-'))
  try {
    const htmlPath = join(dir, 'quirks.html')
    const fixtureMarkup = `
      <div class="kode-token-rail" data-dsh="true">
        <div class="kode-token-panel">
          <div class="kode-token-table-scroll">
            <table id="summary-table">
              <thead>
                <tr>
                  <th scope="col">Agent</th>
                  <th scope="col">输入</th>
                  <th scope="col">输出</th>
                  <th scope="col">缓存</th>
                  <th scope="col">费用</th>
                  <th scope="col">请求</th>
                  <th scope="col">总计</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <th scope="row">Codex<small>62%</small></th>
                  <td>1.2M</td>
                  <td>340K</td>
                  <td>800K</td>
                  <td>$12.34</td>
                  <td>42</td>
                  <td>2.3M</td>
                </tr>
              </tbody>
            </table>
          </div>
          <details class="kode-token-disclosure" open>
            <summary>用量明细</summary>
            <div class="kode-token-table-scroll">
              <table id="details-table">
                <thead>
                  <tr>
                    <th scope="col">模型 / 设备</th>
                    <th scope="col">输入</th>
                    <th scope="col">输出</th>
                    <th scope="col">缓存</th>
                    <th scope="col">费用</th>
                    <th scope="col">请求</th>
                    <th scope="col">Token 总计</th>
                    <th scope="col">组内占比</th>
                  </tr>
                </thead>
                <tbody>
                  <tr class="kode-token-detail-group">
                    <th scope="rowgroup" colspan="8">Codex · 1 个模型 · 42 次请求 · 2.3M tokens · $12.34 · 100%</th>
                  </tr>
                  <tr class="detail-row">
                    <th scope="row">gpt-5<small>Codex · 此计算机</small></th>
                    <td>1.2M</td>
                    <td>340K</td>
                    <td>800K</td>
                    <td>$12.34</td>
                    <td>42</td>
                    <td>2.3M</td>
                    <td>100%</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </details>
        </div>
      </div>`
    const payload = JSON.stringify({
      usageCss: usageIslandStyle,
      nativeCss: style,
      markup: fixtureMarkup,
    }).replace(/<\//g, '<\\/')
    // Intentionally omit <!doctype html> and also mount into an about:blank iframe
    // to match window.open('about:blank') BackCompat Quirks Mode in Electron/Blink.
    const html = `<html><head><meta charset="utf-8"></head><body>
<iframe id="popup-frame" src="about:blank"></iframe>
<iframe id="css-only-frame" src="about:blank"></iframe>
<pre id="out"></pre>
<script>
const payload = ${payload};
function mountAndMeasure(iframe, cssText) {
  const doc = iframe.contentDocument;
  const win = iframe.contentWindow;
  const styleEl = doc.createElement('style');
  styleEl.textContent = cssText;
  doc.body.appendChild(styleEl);
  const host = doc.createElement('div');
  host.innerHTML = payload.markup;
  doc.body.appendChild(host);
  const cs = el => win.getComputedStyle(el);
  const summary = doc.getElementById('summary-table');
  const details = doc.getElementById('details-table');
  const summaryTds = [...summary.querySelectorAll('tbody td')];
  const detailTds = [...details.querySelectorAll('tbody tr.detail-row td')];
  return {
    compatMode: doc.compatMode,
    bodyColor: cs(doc.body).color,
    bodyColorScheme: cs(doc.body).colorScheme,
    summaryTable: {
      color: cs(summary).color,
      fontVariantNumeric: cs(summary).fontVariantNumeric,
      lineHeight: cs(summary).lineHeight,
    },
    summaryTheadFirstTh: cs(summary.querySelector('thead th:first-child')).color,
    summaryTheadSecondTh: cs(summary.querySelector('thead th:nth-child(2)')).color,
    summaryTbodyTh: cs(summary.querySelector('tbody th:first-child')).color,
    summaryTbodySmall: cs(summary.querySelector('tbody th:first-child small')).color,
    summaryMiddleTds: summaryTds.slice(0, -1).map(td => ({
      color: cs(td).color,
      fontVariantNumeric: cs(td).fontVariantNumeric,
    })),
    summaryLastTd: {
      color: cs(summaryTds.at(-1)).color,
      fontVariantNumeric: cs(summaryTds.at(-1)).fontVariantNumeric,
    },
    detailsTheadFirstTh: cs(details.querySelector('thead th:first-child')).color,
    detailsGroupTh: cs(details.querySelector('tr.kode-token-detail-group th')).color,
    detailsTbodyTh: cs(details.querySelector('tr.detail-row th:first-child')).color,
    detailsMiddleTds: detailTds.slice(0, -1).map(td => ({
      color: cs(td).color,
      fontVariantNumeric: cs(td).fontVariantNumeric,
    })),
    detailsLastTd: {
      color: cs(detailTds.at(-1)).color,
      fontVariantNumeric: cs(detailTds.at(-1)).fontVariantNumeric,
    },
  };
}
document.getElementById('out').textContent = JSON.stringify({
  nativePopup: mountAndMeasure(document.getElementById('popup-frame'), payload.usageCss + payload.nativeCss),
  usageCssOnly: mountAndMeasure(document.getElementById('css-only-frame'), payload.usageCss),
});
</script>
</body></html>`
    await writeFile(htmlPath, html, 'utf8')
    const dumped = execFileSync(chrome, [
      ...headlessArgs,
      '--disable-gpu',
      '--no-sandbox',
      '--dump-dom',
      `file://${htmlPath}`,
    ], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] })
    const match = dumped.match(/<pre id="out">([\s\S]*?)<\/pre>/)
    assert.ok(match, 'headless Chrome dumped computed style JSON for Quirks Mode tables')
    const decoded = match[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&')
    const result = JSON.parse(decoded)

    const lightText = 'rgb(243, 246, 252)'
    const mutedText = 'rgb(180, 191, 210)'

    assert.equal(result.nativePopup.compatMode, 'BackCompat')
    assert.equal(result.nativePopup.bodyColor, lightText)
    assert.equal(result.nativePopup.bodyColorScheme, 'dark')

    for (const [label, sample] of Object.entries(result)) {
      assert.equal(sample.compatMode, 'BackCompat', `${label}: runs in Quirks Mode`)
      assert.equal(sample.summaryTable.color, lightText, `${label}: table color is #f3f6fc`)
      assert.equal(sample.summaryTable.fontVariantNumeric, 'tabular-nums', `${label}: table preserves tabular-nums`)
      assert.notEqual(sample.summaryTable.lineHeight, 'normal', `${label}: table sets explicit line-height`)
      assert.equal(sample.summaryTheadFirstTh, mutedText, `${label}: summary thead first col matches muted header color`)
      assert.equal(sample.summaryTheadSecondTh, mutedText, `${label}: summary thead numeric col is muted`)
      assert.equal(sample.summaryTbodyTh, lightText, `${label}: summary tbody row header is #f3f6fc`)
      assert.equal(sample.summaryTbodySmall, mutedText, `${label}: summary tbody row percentage stays muted`)
      assert.equal(sample.summaryMiddleTds.length, 5, `${label}: summary has 5 middle numeric columns`)
      for (const cell of sample.summaryMiddleTds) {
        assert.equal(cell.color, lightText, `${label}: summary middle td color is #f3f6fc`)
        assert.equal(cell.fontVariantNumeric, 'tabular-nums', `${label}: summary middle td keeps tabular-nums`)
      }
      assert.equal(sample.summaryLastTd.color, lightText, `${label}: summary last td uses neutral #f3f6fc ink (de-green)`)
      assert.equal(sample.summaryLastTd.fontVariantNumeric, 'tabular-nums', `${label}: summary last td keeps tabular-nums`)

      assert.equal(sample.detailsTheadFirstTh, mutedText, `${label}: details thead first col matches muted header color`)
      assert.equal(sample.detailsGroupTh, lightText, `${label}: details group header row is #f3f6fc`)
      assert.equal(sample.detailsTbodyTh, lightText, `${label}: details tbody row header is #f3f6fc`)
      assert.equal(sample.detailsMiddleTds.length, 6, `${label}: details has 6 middle numeric columns`)
      for (const cell of sample.detailsMiddleTds) {
        assert.equal(cell.color, lightText, `${label}: details middle td color is #f3f6fc`)
        assert.equal(cell.fontVariantNumeric, 'tabular-nums', `${label}: details middle td keeps tabular-nums`)
      }
      assert.equal(sample.detailsLastTd.color, lightText, `${label}: details last td uses neutral #f3f6fc ink (de-green)`)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('select-all button toggles between 全选 and 全不选, guards dirty/empty states, and keeps selected=[] pipeline NaN-free', async () => {
  const h = (type, props, ...children) => ({
    type,
    props: props ?? {},
    children: children.flat(Infinity).filter(v => v !== false && v != null),
  })
  const find = (node, pred) => node && typeof node === 'object'
    ? (pred(node) ? node : (node.children ?? []).map(c => find(c, pred)).find(Boolean))
    : undefined
  const findAll = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (pred(node)) out.push(node)
    for (const child of node.children ?? []) findAll(child, pred, out)
    return out
  }
  const textOf = node => {
    if (node == null || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (node.type === 'svg') return ''
    return (node.children ?? []).map(textOf).join('')
  }

  // 1. Pure helper dirty-state & empty-list boundary checks
  const twoGroups = [{ key: 'codex' }, { key: 'claude' }]
  assert.equal(isAllGroupsSelected([], null), false, 'empty groups never report allSelected=true')
  assert.equal(isAllGroupsSelected([], []), false, 'empty groups with [] report allSelected=false')
  assert.equal(isAllGroupsSelected(twoGroups, null), true, 'selected=null with non-empty groups is allSelected')
  assert.equal(isAllGroupsSelected(twoGroups, []), false, 'selected=[] is not allSelected')
  assert.equal(isAllGroupsSelected(twoGroups, ['codex']), false, 'partial selection is not allSelected')
  assert.equal(isAllGroupsSelected(twoGroups, ['codex', 'claude']), true, 'explicit all-keys selection is allSelected')
  assert.equal(isAllGroupsSelected(twoGroups, ['codex', 'codex']), false, 'duplicate keys cannot spoof length >= groups.length')
  assert.equal(isAllGroupsSelected(twoGroups, ['codex', 'stale-backend']), false, 'stale keys cannot spoof length >= groups.length')

  // Direct renderDshTopFilters contract for dirty state & empty groups
  const dirtyTree = renderDshTopFilters(
    h,
    [
      { key: 'codex', label: 'Codex', total_tokens: 100, input_tokens: 60, output_tokens: 40, cached_tokens: 0 },
      { key: 'claude', label: 'Claude', total_tokens: 80, input_tokens: 50, output_tokens: 30, cached_tokens: 0 },
    ],
    100,
    'backend',
    ['codex', 'stale-backend'],
    () => {},
    () => {},
    String,
    null,
  )
  const dirtyBtn = find(dirtyTree, n => n.props?.className === 'kode-token-select-all')
  assert.equal(dirtyBtn.props['aria-pressed'], false)
  assert.equal(dirtyBtn.props['data-all'], undefined)
  assert.equal(dirtyBtn.props['aria-label'], '全选')
  assert.equal(textOf(dirtyBtn), '全选')

  // 2. selected=[] full data/rendering pipeline check (usageView, buildDshDotView, renderUsageTable, IslandRawDetails)
  const now = new Date(2026, 11, 24, 15, 0, 0)
  const startAt = new Date(2026, 11, 24, 0, 0, 0).getTime()
  const sampleRows = [
    { source: 'local', backend: 'codex', model: 'gpt-5', total_tokens: 1200, input_tokens: 800, output_tokens: 300, cached_tokens: 100, requests: 4, cost_usd: 0.42 },
    { source: 'ssh:build', backend: 'claude', model: 'sonnet-4.5', total_tokens: 600, input_tokens: 400, output_tokens: 150, cached_tokens: 50, requests: 2, cost_usd: 0.18 },
  ]
  const sampleSnapshot = {
    rows: sampleRows,
    devices: [{ id: 'local', name: '此计算机' }, { id: 'ssh:build', name: 'Build' }],
    timeline: [
      { date: '2026-12-24T09:00', rows: [sampleRows[0]] },
      { date: '2026-12-24T14:00', rows: [sampleRows[1]] },
    ],
    daily: [
      { date: '2026-12-20', total_tokens: 500, by_backend: { codex: 500 } },
      { date: '2026-12-24', total_tokens: 1800, by_backend: { codex: 1200, claude: 600 } },
    ],
  }
  for (const dim of ['backend', 'model', 'source']) {
    for (const p of ['today', 'month', 'all']) {
      const v = usageView(sampleSnapshot, p, dim, [], now, startAt)
      assert.equal(v.groups.length, 2, `${dim}/${p}: groups remain visible when selected=[]`)
      assert.equal(v.rows.length, 0, `${dim}/${p}: filtered rows are empty when selected=[]`)
      assert.equal(v.totals.total_tokens, 0)
      assert.equal(v.totals.cost_usd, 0)
      assert.equal(v.max, 1)
      assert.ok(v.timeline.every(b => b.total === 0 && b.layers.length === 0))
      assert.equal(JSON.stringify(v).includes('NaN'), false, `${dim}/${p}: usageView has no NaN`)
    }
    const emptyTable = renderUsageTable(h, [], 0, dim, [], String)
    assert.equal(emptyTable.props.className, 'kode-token-empty')
    assert.match(textOf(emptyTable), /^请选择要统计的/)
    const noRecordTable = renderUsageTable(h, [], 0, dim, null, String)
    assert.equal(textOf(noRecordTable), '这个时间段暂无 CLI 用量记录。')
  }

  // buildDshDotView across month / all (daily fallback & dailySnapshot) / custom when selected=[]
  const monthDots = buildDshDotView(
    { ...sampleSnapshot, timeline: [{ date: '2026-12-24', rows: sampleRows }] },
    null, 'month', 'month', null, now.getTime(), 'backend', [], [],
  )
  assert.equal(monthDots.max, 1)
  assert.ok(monthDots.timeline.every(item => item.total === 0))
  assert.match(monthDots.meta, /活跃 0 天/)
  assert.equal(JSON.stringify(monthDots).includes('NaN'), false)

  const allDotsFallback = buildDshDotView(sampleSnapshot, null, 'all', 'all', null, now.getTime(), 'backend', [], [])
  assert.equal(allDotsFallback.max, 1)
  assert.ok(allDotsFallback.timeline.every(item => item.total === 0))
  assert.match(allDotsFallback.meta, /活跃 0 天/)
  assert.equal(JSON.stringify(allDotsFallback).includes('NaN'), false)

  const allDotsDaily = buildDshDotView(
    sampleSnapshot,
    { timeline: [{ date: '2026-12-24', rows: sampleRows }] },
    'all', 'all', null, now.getTime(), 'model', [], [],
  )
  assert.equal(allDotsDaily.max, 1)
  assert.ok(allDotsDaily.timeline.every(item => item.total === 0))
  assert.equal(JSON.stringify(allDotsDaily).includes('NaN'), false)

  const customDots = buildDshDotView(
    { ...sampleSnapshot, timeline: [{ date: '2026-12-24', rows: sampleRows }] },
    null, 'custom', 'month', { since: startAt, until: now.getTime() }, now.getTime(), 'source', [], [],
  )
  assert.equal(customDots.max, 1)
  assert.ok(customDots.timeline.every(item => item.total === 0))
  assert.equal(JSON.stringify(customDots).includes('NaN'), false)

  // IslandRawDetails & islandDetailGroups under selected=[]
  const rawEmpty = islandDetailGroups(sampleRows, 'backend', [])
  assert.deepEqual(rawEmpty, { rows: [], groups: [], total: 0, totalCost: 0 })
  const rawTree = IslandRawDetails({
    react: { createElement: h, Fragment: 'fragment', useState: () => [true, () => {}], useMemo: fn => fn() },
    snapshot: sampleSnapshot,
    dimension: 'backend',
    selected: [],
    backendNames: { codex: 'Codex', claude: 'Claude' },
    format: String,
  })
  assert.match(JSON.stringify(rawTree), /当前筛选没有用量记录。/)
  assert.equal(JSON.stringify(rawTree).includes('NaN'), false)

  // 3. Full interactive renderUsageIsland lifecycle:
  //    initial null -> click -> [] -> click -> null; partial -> click -> null; manual all -> click -> []; empty groups=[]
  const state = [], effects = [], usageCalls = []
  let cursor = 0
  let currentUsagePayload = {
    totals: { total_tokens: 1800, input_tokens: 1200, output_tokens: 450, cached_tokens: 150, requests: 6, cost_usd: 0.6 },
    devices: sampleSnapshot.devices,
    rows: sampleRows,
    timeline: sampleSnapshot.timeline,
    daily: sampleSnapshot.daily,
  }
  const react = {
    Fragment: 'fragment',
    createElement: h,
    useState(initial) {
      const i = cursor++
      if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial
      return [state[i], next => { state[i] = typeof next === 'function' ? next(state[i]) : next }]
    },
    useEffect(fn, deps) {
      const i = cursor++, prior = state[i]
      if (!prior || !deps || deps.some((v, idx) => !Object.is(v, prior.deps?.[idx]))) {
        effects.push(() => { prior?.cleanup?.(); state[i] = { deps, cleanup: fn() } })
      }
    },
    useRef(initial) { const i = cursor++; return state[i] ??= { current: initial } },
    useId: () => 'select-all-panel',
    useMemo: fn => fn(),
    useSyncExternalStore: (_sub, get) => get(),
  }
  const desktopControls = {
    open: true,
    present: true,
    setOpen() {},
    panelRef() {},
    onPanelAnimationEnd() {},
    readUsage: async (period, start, end) => {
      usageCalls.push({ period, start, end })
      return currentUsagePayload
    },
    readQuota: async () => ({
      fetched_at_ms: now.getTime(),
      backends: [{ backend: 'codex', source: 'local', plan: 'Pro', windows: [{ label: '5h', window_minutes: 300, remaining_percent: 75 }] }],
    }),
  }
  const run = () => {
    cursor = 0
    const t = renderUsageIsland(react, { createPortal: c => c }, {}, { desktop: desktopControls })
    effects.splice(0).forEach(fn => fn())
    return t
  }

  const prevDocument = globalThis.document
  globalThis.document = {
    documentElement: { dataset: {} },
    querySelector: () => null,
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
  }
  try {
    let tree = run()
    await new Promise(resolve => setImmediate(resolve))
    tree = run()

    const selectAllBtn = () => find(tree, n => n.props?.className === 'kode-token-select-all')
    const filterChips = () => findAll(find(tree, n => n.props?.className === 'kode-token-filters'), n => n.type === 'button')
    const totalSummaryValue = () => textOf(find(tree, n => n.props?.className === 'kode-token-totals')?.children?.[0]?.children?.[1])
    const quotaFilterBtn = () => find(tree, n => n.props?.className === 'kode-n1-filter-btn')

    // Initial state (selected === null): allSelected=true -> displays "全不选" with aria-pressed=true, data-all="true"
    assert.equal(selectAllBtn().props.disabled, false)
    assert.equal(selectAllBtn().props['aria-pressed'], true)
    assert.equal(selectAllBtn().props['data-all'], 'true')
    assert.equal(selectAllBtn().props['aria-label'], '全不选')
    assert.equal(selectAllBtn().props.title, '取消全选当前维度下的全部筛选项')
    assert.equal(selectAllBtn().props['data-kode-hud'], '取消全选当前维度下的全部筛选项')
    assert.equal(textOf(selectAllBtn()), '全不选')
    assert.deepEqual(filterChips().map(c => c.props['aria-pressed']), [true, true])
    assert.match(totalSummaryValue(), /^1\.8K/)

    // Click 1: selected === null -> [] (全不选 state; button switches to "全选" / aria-pressed=false)
    selectAllBtn().props.onClick()
    tree = run()
    assert.equal(selectAllBtn().props.disabled, false)
    assert.equal(selectAllBtn().props['aria-pressed'], false)
    assert.equal(selectAllBtn().props['data-all'], undefined)
    assert.equal(selectAllBtn().props['aria-label'], '全选')
    assert.equal(selectAllBtn().props.title, '全选当前维度下的全部筛选项')
    assert.equal(selectAllBtn().props['data-kode-hud'], '全选当前维度下的全部筛选项')
    assert.equal(textOf(selectAllBtn()), '全选')
    assert.deepEqual(filterChips().map(c => c.props['aria-pressed']), [false, false])
    assert.ok(filterChips().every(c => c.props['data-kode-hud'].includes('占比 0%')), 'chip HUD share is 0% rather than NaN%')
    assert.equal(totalSummaryValue(), '0')
    assert.equal(quotaFilterBtn().props['aria-pressed'], false, 'quotaBackend is undefined when selected=[]')
    const emptyPrompt = find(tree, n => n.props?.className === 'kode-token-empty')
    assert.equal(textOf(emptyPrompt), '请选择要统计的Agent。')
    assert.equal(JSON.stringify(tree).includes('NaN'), false)

    // Click 2: selected === [] -> null (back to 全选 state; button switches back to "全不选" / aria-pressed=true)
    selectAllBtn().props.onClick()
    tree = run()
    assert.equal(selectAllBtn().props['aria-pressed'], true)
    assert.equal(selectAllBtn().props['data-all'], 'true')
    assert.equal(selectAllBtn().props['aria-label'], '全不选')
    assert.equal(textOf(selectAllBtn()), '全不选')
    assert.deepEqual(filterChips().map(c => c.props['aria-pressed']), [true, true])
    assert.match(totalSummaryValue(), /^1\.8K/)

    // Partial selection -> Click select-all -> null (全选)
    filterChips()[0].props.onClick() // unselect codex -> only claude remains selected
    tree = run()
    assert.deepEqual(filterChips().map(c => c.props['aria-pressed']), [false, true])
    assert.equal(selectAllBtn().props['aria-pressed'], false)
    assert.equal(selectAllBtn().props['data-all'], undefined)
    assert.equal(textOf(selectAllBtn()), '全选')
    assert.equal(totalSummaryValue(), '600$0.18')

    selectAllBtn().props.onClick() // partial -> null (all selected)
    tree = run()
    assert.equal(selectAllBtn().props['aria-pressed'], true)
    assert.equal(selectAllBtn().props['data-all'], 'true')
    assert.equal(textOf(selectAllBtn()), '全不选')
    assert.deepEqual(filterChips().map(c => c.props['aria-pressed']), [true, true])
    assert.match(totalSummaryValue(), /^1\.8K/)

    // Manually selecting every chip from [] reaches allSelected=true, and clicking "全不选" clears back to []
    selectAllBtn().props.onClick() // -> []
    tree = run()
    filterChips()[0].props.onClick() // -> ['codex']
    tree = run()
    assert.equal(quotaFilterBtn().props['aria-pressed'], true, 'single selected backend syncs quotaBackend')
    assert.equal(selectAllBtn().props['aria-pressed'], false)
    filterChips()[1].props.onClick() // -> ['codex', 'claude']
    tree = run()
    assert.equal(selectAllBtn().props['aria-pressed'], true)
    assert.equal(textOf(selectAllBtn()), '全不选')
    selectAllBtn().props.onClick() // ['codex', 'claude'] -> []
    tree = run()
    assert.equal(selectAllBtn().props['aria-pressed'], false)
    assert.deepEqual(filterChips().map(c => c.props['aria-pressed']), [false, false])

    // Switching to "全部" + "模型" and toggling "全不选" does not trigger a redundant month daily breakdown fetch
    find(tree, n => n.type === 'button' && n.children?.includes('全部')).props.onClick()
    tree = run()
    await new Promise(resolve => setImmediate(resolve))
    tree = run()
    find(tree, n => n.type === 'button' && n.children?.includes('模型')).props.onClick()
    tree = run()
    const callsBeforeClear = usageCalls.length
    selectAllBtn().props.onClick() // null -> [] under period=all, dimension=model
    tree = run()
    await new Promise(resolve => setImmediate(resolve))
    tree = run()
    assert.equal(usageCalls.length, callsBeforeClear, 'selected=[] under all+model skips redundant daily breakdown scan')
    assert.equal(JSON.stringify(tree).includes('NaN'), false)

    // Empty groups === []: button is disabled, allSelected=false, and clicking is a safe no-op
    currentUsagePayload = { totals: { total_tokens: 0 }, devices: [], rows: [], timeline: [], daily: [] }
    find(tree, n => n.props?.className === 'kode-token-refresh').props.onClick()
    tree = run()
    await new Promise(resolve => setImmediate(resolve))
    tree = run()
    assert.equal(find(tree, n => n.props?.className === 'kode-token-filters'), undefined)
    assert.equal(selectAllBtn().props.disabled, true)
    assert.equal(selectAllBtn().props['aria-pressed'], false)
    assert.equal(selectAllBtn().props['data-all'], undefined)
    assert.equal(selectAllBtn().props['aria-label'], '全选')
    assert.equal(textOf(selectAllBtn()), '全选')
    assert.equal(textOf(find(tree, n => n.props?.className === 'kode-token-empty')), '这个时间段暂无 CLI 用量记录。')
    selectAllBtn().props.onClick() // safe no-op even if invoked directly
    tree = run()
    assert.equal(textOf(find(tree, n => n.props?.className === 'kode-token-empty')), '这个时间段暂无 CLI 用量记录。')
  } finally {
    for (const value of state) value?.cleanup?.()
    if (prevDocument === undefined) delete globalThis.document
    else globalThis.document = prevDocument
  }

  // 4. Headless Chrome layout check: "全不选" & disabled state never wrap or overflow even in a narrow 280px panel
  const chrome = resolveChrome()
  if (chrome) {
    const css = readFileSync(new URL('../packages/chat/usage-island.css', import.meta.url), 'utf8')
    const dir = await mkdtemp(join(tmpdir(), 'kode-select-all-toggle-'))
    try {
      const htmlPath = join(dir, 'select-all.html')
      await writeFile(htmlPath, `<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;background:#090b0e;color:#f5f5f7;font-family:-apple-system,BlinkMacSystemFont,sans-serif}
${css}
.wrap{width:256px;padding:8px}
</style></head><body>
<div class="kode-token-rail" data-dsh="true" style="position:static;transform:none;width:272px;height:auto;pointer-events:auto">
  <div class="wrap">
    <div class="kode-token-dimensions" id="row-active">
      <div class="kode-token-dim-group">
        <button type="button" aria-pressed="true">Agent</button>
        <button type="button" aria-pressed="false">模型</button>
        <button type="button" aria-pressed="false">设备</button>
      </div>
      <button type="button" id="btn-deselect" class="kode-token-select-all" data-all="true" aria-pressed="true">
        <svg class="kode-island-icon" width="12" height="12" viewBox="0 0 16 16"><path d="M2.4 8.3l2.4 2.4 5.2-5.2"/><path d="M7.6 10.7l1.2 1.2 4.8-4.8"/></svg>全不选
      </button>
    </div>
    <div class="kode-token-dimensions" id="row-disabled">
      <div class="kode-token-dim-group">
        <button type="button" aria-pressed="true">Agent</button>
        <button type="button" aria-pressed="false">模型</button>
        <button type="button" aria-pressed="false">设备</button>
      </div>
      <button type="button" id="btn-disabled" class="kode-token-select-all" disabled aria-pressed="false">
        <svg class="kode-island-icon" width="12" height="12" viewBox="0 0 16 16"><path d="M2.4 8.3l2.4 2.4 5.2-5.2"/><path d="M7.6 10.7l1.2 1.2 4.8-4.8"/></svg>全选
      </button>
    </div>
  </div>
</div>
<pre id="out"></pre>
<script>
const row = document.getElementById('row-active').getBoundingClientRect();
const dim = document.querySelector('#row-active .kode-token-dim-group').getBoundingClientRect();
const btn = document.getElementById('btn-deselect');
const br = btn.getBoundingClientRect();
const dis = document.getElementById('btn-disabled');
const dcs = getComputedStyle(dis);
document.getElementById('out').textContent = JSON.stringify({
  btnHeight: Math.round(br.height),
  btnWidth: Math.round(br.width),
  scrollFits: btn.scrollWidth <= Math.ceil(br.width),
  noOverlap: br.left >= dim.right + 4,
  withinRow: br.right <= row.right + 0.5,
  disabledOpacity: dcs.opacity,
  disabledCursor: dcs.cursor,
});
</script></body></html>`, 'utf8')
      const dumped = execFileSync(chrome, [...headlessArgs, '--disable-gpu', '--no-sandbox', '--dump-dom', `file://${htmlPath}`], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] })
      const m = dumped.match(/<pre id="out">([\s\S]*?)<\/pre>/)
      assert.ok(m, 'headless Chrome measured 全不选 layout')
      const layout = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'))
      assert.equal(layout.btnHeight, 24, '全不选 keeps exact 24px single-line height')
      assert.equal(layout.scrollFits, true, '全不选 text never overflows button box')
      assert.equal(layout.noOverlap, true, '全不选 leaves clean gap next to dimension segmented track even at 256px width')
      assert.equal(layout.withinRow, true, '全不选 stays within .kode-token-dimensions row')
      assert.equal(layout.disabledOpacity, '0.45', 'disabled empty-list state dims cleanly')
      assert.equal(layout.disabledCursor, 'not-allowed', 'disabled empty-list state shows not-allowed cursor')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

test('built-in notch avatars keep transparent colorful marks for 8 colorful providers and monochrome masks for 7 white providers', () => {
  const usageIslandCss = readFileSync(new URL('../packages/chat/usage-island.css', import.meta.url), 'utf8')
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(Boolean) })
  const find = (node, pred) => node && typeof node === 'object' ? pred(node) ? node : (node.children ?? []).map(c => find(c, pred)).find(Boolean) : undefined

  // Even when /api/kode/model-quota populates default built-in boxed URLs (id: null), notch routes to transparent/mono assets.
  const quotaSnapshot = {
    avatars: {
      codex: { id: null, url: '/api/kode/avatars/media?type=codex&state=idle' },
      cursor: { id: null, url: '/api/kode/avatars/media?type=cursor&state=idle' },
      antigravity: { id: 'gallery/owl', url: '/api/kode/avatars/media?avatar=gallery/owl&state=idle' },
    },
  }

  // 8 colorful transparent providers -> direct colorful <img> (no mask)
  for (const [backend, expectedType] of [
    ['codex', 'codex-transparent'],
    ['tcodex', 'codex-transparent'],
    ['codebuddy', 'codebuddy-transparent'],
    ['kiro', 'kiro-transparent'],
    ['dsh', 'kode-transparent'],
    ['claude', 'claude'],
    ['gemini', 'gemini'],
    ['amp', 'amp'],
  ]) {
    const node = renderBackendAvatar(h, backend, quotaSnapshot, 14)
    assert.equal(node.props['data-custom'], undefined, `${backend} is not marked custom`)
    const img = find(node, n => n.type === 'img')
    assert.ok(img, `${backend} renders full-color transparent <img>`)
    assert.equal(img.props.src, `/api/kode/avatars/media?type=${expectedType}&state=idle`)
    assert.equal(find(node, n => n.props?.className === 'kode-cli-avatar-mask'), undefined, `${backend} does not apply monochrome mask`)
  }

  // 7 originally pure-white monochrome providers -> theme-adaptive CSS mask
  for (const [backend, monoType] of [
    ['cursor', 'cursor-mono'],
    ['copilot', 'copilot-mono'],
    ['kimi', 'kimi-mono'],
    ['opencode', 'opencode-mono'],
    ['pi', 'pi-mono'],
    ['grok', 'grok-mono'],
    ['droid', 'droid-mono'],
  ]) {
    const node = renderBackendAvatar(h, backend, quotaSnapshot, 14)
    assert.equal(node.props['data-custom'], undefined, `${backend} is not marked custom`)
    const mask = find(node, n => n.props?.className === 'kode-cli-avatar-mask')
    assert.ok(mask, `${backend} renders via .kode-cli-avatar-mask`)
    assert.equal(mask.props.style.maskImage, `url("/api/kode/avatars/media?type=${monoType}&state=idle")`)
    assert.equal(mask.props.style['--kode-av-tint'], undefined, `${backend} inherits theme-adaptive --nb-icon-ink`)
    assert.equal(find(node, n => n.type === 'img'), undefined, `${backend} does not render raw unmasked white PNG`)
  }

  // Custom gallery avatars remain full-color cover images.
  const customAgy = renderBackendAvatar(h, 'antigravity', quotaSnapshot, 14)
  assert.equal(customAgy.props['data-custom'], 'true')
  const img = find(customAgy, n => n.type === 'img')
  assert.equal(img?.props?.src, '/api/kode/avatars/media?avatar=gallery/owl&state=idle')
  assert.equal(find(customAgy, n => n.props?.className === 'kode-cli-avatar-mask'), undefined)

  // CSS defines adaptive dark/light --nb-avatar-bg & --nb-icon-ink and lets .kode-token-notch inherit theme tokens (Scheme A).
  assert.match(usageIslandCss, /--nb-avatar-bg:rgba\(255,255,255,\.11\);--nb-avatar-ring:rgba\(255,255,255,\.20\);--nb-icon-ink:#f3f6fc;/)
  assert.match(usageIslandCss, /--nb-avatar-bg:rgba\(255,255,255,\.88\);--nb-avatar-ring:rgba\(15,23,42,\.13\);--nb-icon-ink:#0f172a;/)
  assert.doesNotMatch(usageIslandCss, /\.kode-token-notch\{[^}]*--nb-icon-ink:#f1f5f9/)
})

test('unavailable Antigravity quota renders 暂不可用 instead of 未登录, maps all 8 sanitized notes, and stays synced in client.js', async () => {
  const builtClient = await readFile(new URL('../packages/chat/client.js', import.meta.url), 'utf8')
  assert.ok(builtClient.includes(source), 'packages/chat/client.js embeds the exact readWorkbenchUi() output')

  const dicts = dictionaries(await readTable())
  const sanitizedCases = [
    [
      'Antigravity is not currently available in your location.',
      'Antigravity 当前在您所在地区不可用。',
      'Antigravity は現在お住まいの地域では利用できません。',
    ],
    [
      'Antigravity account eligibility check failed.',
      'Antigravity 账号资格校验失败。',
      'Antigravity アカウントの利用資格確認に失敗しました。',
    ],
    [
      'Antigravity CLI could not retrieve quota.',
      'Antigravity CLI 暂时无法读取额度。',
      'Antigravity CLI で現在残量を読み取れません。',
    ],
    [
      'Antigravity CLI returned no usable quota data.',
      'Antigravity CLI 未返回可用的额度数据。',
      'Antigravity CLI から利用可能な残量データが返されませんでした。',
    ],
    [
      'Antigravity CLI exceeded its output limit.',
      'Antigravity CLI 输出超出上限。',
      'Antigravity CLI の出力が上限を超えました。',
    ],
    [
      'Could not read Antigravity CLI output.',
      '无法读取 Antigravity CLI 输出。',
      'Antigravity CLI の出力を読み取れませんでした。',
    ],
    [
      'Antigravity quota request timed out.',
      'Antigravity 额度查询超时。',
      'Antigravity の残量照会がタイムアウトしました。',
    ],
    [
      'Could not run the Antigravity CLI.',
      '无法运行 Antigravity CLI。',
      'Antigravity CLI を実行できませんでした。',
    ],
  ]

  const h = (type, props, ...children) => ({
    type,
    props: props ?? {},
    children: children.flat(Infinity).filter(v => v !== false && v != null),
  })
  const find = (node, pred) => node && typeof node === 'object'
    ? (pred(node) ? node : (node.children ?? []).map(c => find(c, pred)).find(Boolean))
    : undefined
  const findAll = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (pred(node)) out.push(node)
    for (const child of node.children ?? []) findAll(child, pred, out)
    return out
  }
  const textOf = node => {
    if (node == null || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (node.type === 'svg') return ''
    return (node.children ?? []).map(textOf).join('')
  }

  const state = [], effects = []
  let cursor = 0
  let lang = 'zh'
  let localeRevision = 0
  let currentMessage = sanitizedCases[0][0]
  let agyPlan = null
  const react = {
    Fragment: 'fragment',
    createElement: h,
    useState(initial) {
      const i = cursor++
      if (!(i in state)) state[i] = typeof initial === 'function' ? initial() : initial
      return [state[i], next => { state[i] = typeof next === 'function' ? next(state[i]) : next }]
    },
    useEffect(fn, deps) {
      const i = cursor++, prior = state[i]
      if (!prior || !deps || deps.some((v, idx) => !Object.is(v, prior.deps?.[idx]))) {
        effects.push(() => { prior?.cleanup?.(); state[i] = { deps, cleanup: fn() } })
      }
    },
    useRef(initial) { const i = cursor++; return state[i] ??= { current: initial } },
    useId: () => 'agy-unavailable-panel',
    useMemo: fn => fn(),
    useSyncExternalStore: (_sub, get) => get(),
  }
  const locale = {
    subscribe: () => () => {},
    revision: () => localeRevision,
    t: (key, params) => {
      const template = dicts[lang]?.[key] ?? key
      return params
        ? template.replace(/\{(\w+)\}/g, (m, name) => name in params ? String(params[name]) : m)
        : template
    },
  }
  const desktopControls = {
    open: true,
    present: true,
    setOpen() {},
    panelRef() {},
    onPanelAnimationEnd() {},
    updatePreferences() {},
    readUsage: async () => ({ totals: { total_tokens: 0 }, devices: [], rows: [], timeline: [], daily: [] }),
    readQuota: async () => ({
      fetched_at_ms: 1798622000000,
      backends: [
        {
          backend: 'antigravity',
          source: 'local',
          plan: agyPlan,
          status: 'unavailable',
          method: 'cli',
          windows: [],
          message: currentMessage,
        },
        {
          backend: 'codex',
          source: 'local',
          status: 'ok',
          windows: [],
        },
      ],
    }),
  }

  const run = () => {
    cursor = 0
    const t = renderUsageIsland(react, { createPortal: c => c }, {}, { desktop: desktopControls, locale })
    effects.splice(0).forEach(fn => fn())
    return t
  }
  const settle = () => new Promise(resolve => setImmediate(resolve))

  const prevDocument = globalThis.document
  globalThis.document = {
    documentElement: { dataset: {} },
    querySelector: () => null,
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
  }
  try {
    let tree = run()
    await settle()
    tree = run()
    // Force a fresh quota read so any prior module-level quotaClientCache entry is replaced.
    find(tree, n => n.props?.className === 'kode-token-refresh').props.onClick()
    tree = run()
    await settle()
    tree = run()

    // Open the CLI picker popover to verify status labels (:889).
    find(tree, n => n.props?.className === 'kode-n1-manage-btn').props.onClick()
    tree = run()

    const cliOptionStatus = name => {
      const popover = find(tree, n => n.props?.className === 'kode-n1-cli-popover')
      const opt = find(popover, n => n.props?.className === 'kode-n1-cli-option'
        && textOf(find(n, c => c.props?.className === 'kode-n1-cli-name')) === name)
      return {
        option: opt,
        status: textOf(find(opt, c => c.props?.className === 'kode-n1-cli-status')),
        dot: find(opt, c => c.props?.className === 'kode-cli-dot')?.props?.['data-level'],
      }
    }

    const agyOpt = cliOptionStatus('Antigravity')
    assert.equal(agyOpt.status, '暂不可用', 'windowless unavailable Antigravity renders 暂不可用 instead of 未登录')
    assert.notEqual(agyOpt.status, '未登录')
    assert.equal(agyOpt.option.props['data-absent'], undefined)
    assert.equal(agyOpt.dot, 'warning')

    const codexOpt = cliOptionStatus('Codex')
    assert.equal(codexOpt.status, '未登录', 'windowless account without unavailable status still renders 未登录')

    const claudeOpt = cliOptionStatus('Claude')
    assert.equal(claudeOpt.status, '未检出', 'absent provider still renders 未检出')

    // Even when an unavailable account carries a plan string, unavailable takes priority in CLI status.
    agyPlan = 'Pro'
    find(tree, n => n.props?.className === 'kode-token-refresh').props.onClick()
    tree = run()
    await settle()
    tree = run()
    assert.equal(cliOptionStatus('Antigravity').status, '暂不可用')
    agyPlan = null

    // Verify all 3 fixed sanitized error messages across halo HUD, detail view, all-grid view, and locales.
    for (const [rawEn, expectedZh, expectedJa] of sanitizedCases) {
      currentMessage = rawEn
      lang = 'zh'
      localeRevision++
      find(tree, n => n.props?.className === 'kode-token-refresh').props.onClick()
      tree = run()
      await settle()
      tree = run()

      // Switch to Antigravity tab for single-CLI detail assertions.
      const agyTab = find(tree, n => n.props?.role === 'tab' && n.props?.['data-backend'] === 'antigravity')
      agyTab.props.onClick()
      tree = run()

      const expectedHudZh = `Antigravity · 暂不可用\n${expectedZh}`
      const halo = find(tree, n => n.props?.className === 'kode-c2-halo' && n.props?.['data-backend'] === 'antigravity')
      assert.equal(halo.props['data-kode-hud'], expectedHudZh)
      assert.equal(halo.props.title, expectedHudZh)

      const detailMeta = textOf(find(tree, n => n.props?.className === 'kode-n1-account-meta'))
      assert.match(detailMeta, /^Antigravity · 暂不可用 · /)
      const detailNotes = findAll(find(tree, n => n.props?.className === 'kode-n1-meters'), n => n.props?.className === 'kode-quota-note')
      assert.deepEqual(detailNotes.map(textOf), [expectedZh])

      // Switch to side-by-side "all" grid and verify mini-card copy and HUD.
      const allTab = find(tree, n => n.props?.className === 'kode-n1-tab kode-n1-tab-all')
      allTab.props.onClick()
      tree = run()
      const miniCard = find(tree, n => n.props?.className === 'kode-n1-mini-card' && textOf(find(n, c => c.type === 'strong')) === 'Antigravity')
      assert.equal(miniCard.props['data-kode-hud'], expectedHudZh)
      assert.equal(textOf(find(miniCard, c => c.props?.className === 'kode-quota-note')), expectedZh)

      // Verify English and Japanese i18n translations via messages.json dictionary.
      for (const [targetLang, expectedStatus, expectedNote] of [
        ['en', 'Unavailable', rawEn],
        ['ja', '利用不可', expectedJa],
      ]) {
        lang = targetLang
        localeRevision++
        const localizedTab = find(tree, n => n.props?.role === 'tab' && n.props?.['data-backend'] === 'antigravity')
        localizedTab.props.onClick()
        tree = run()

        assert.equal(cliOptionStatus('Antigravity').status, expectedStatus)
        assert.notEqual(cliOptionStatus('Antigravity').status, dicts[targetLang]['未登录'])
        const localizedHalo = find(tree, n => n.props?.className === 'kode-c2-halo' && n.props?.['data-backend'] === 'antigravity')
        assert.equal(localizedHalo.props['data-kode-hud'], `Antigravity · ${expectedStatus}\n${expectedNote}`)
        assert.match(textOf(find(tree, n => n.props?.className === 'kode-n1-account-meta')), new RegExp(`^Antigravity · ${expectedStatus} · `))
        const localizedNotes = findAll(find(tree, n => n.props?.className === 'kode-n1-meters'), n => n.props?.className === 'kode-quota-note')
        assert.deepEqual(localizedNotes.map(textOf), [expectedNote])
      }
    }
  } finally {
    for (const value of state) value?.cleanup?.()
    if (prevDocument === undefined) delete globalThis.document
    else globalThis.document = prevDocument
  }
})
