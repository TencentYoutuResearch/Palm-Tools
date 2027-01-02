import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { readAgentClientSource } from '../scripts/build-agent-client.js'
import { readSection } from '../scripts/client-section.js'

const srcDir = fileURLToPath(new URL('../src', import.meta.url))
const agentClientDir = fileURLToPath(new URL('../src/agent-client', import.meta.url))

function createRenderer() {
  const react = {
    Fragment: Symbol.for('react.fragment'),
    createElement: (type, props, ...children) => ({
      type,
      props: props ?? {},
      children: children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false),
    }),
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useRef: value => ({ current: value }),
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useId: () => 'shared-prim-id',
    useSyncExternalStore: (_sub, get) => get(),
  }
  const h = (type, props, ...children) => react.createElement(type, props, ...children)
  const expand = node => {
    if (node == null || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return node.map(expand).filter(item => item != null)
    if (node.type === react.Fragment) return (node.children ?? []).map(expand).filter(item => item != null)
    if (typeof node.type === 'function') {
      const ch = node.children?.length === 1 ? node.children[0] : (node.children?.length ? node.children : undefined)
      return expand(node.type({ ...(node.props ?? {}), ...(ch !== undefined ? { children: ch } : {}) }))
    }
    return {
      ...node,
      children: (node.children ?? []).flatMap(child => {
        const res = expand(child)
        return Array.isArray(res) ? res : (res != null ? [res] : [])
      }),
    }
  }
  return { react, h, expand }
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

function textOf(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (node.children ?? []).map(textOf).join('')
}

function loadSharedPrimitives({ useDshMocks = true, includeUiPrimitives = true } = {}) {
  const { react, h, expand } = createRenderer()
  const mockIcon = name => function MockIcon(props) {
    return h('svg', { 'data-icon': name, ...props })
  }
  const DshTag = function Tag({ tone = 'outline', className, children }) {
    return h('span', { 'data-dsh-primitive': 'Tag', 'data-tone': tone, className: `dsh-tag${className ? ` ${className}` : ''}` }, children)
  }
  const DshSegmentedControl = function SegmentedControl({ id, label, value, options, disabled, className, onChange }) {
    return h('div', {
      'data-dsh-primitive': 'SegmentedControl',
      id,
      role: 'tablist',
      'aria-label': label,
      'data-value': value,
      'data-disabled': disabled ? 'true' : undefined,
      className,
    }, ...(options ?? []).map(opt => h('button', {
      key: opt.value,
      id: `${id}-${opt.value}`,
      type: 'button',
      role: 'tab',
      'aria-selected': opt.value === value,
      'aria-controls': `${id}-${opt.value}-panel`,
      disabled: Boolean(disabled || opt.disabled),
      title: opt.title,
      onClick: () => { if (opt.value !== value) onChange?.(opt.value) },
    }, opt.label)))
  }
  const DshButton = function Button({ variant = 'ghost', size = 'md', icon, className, children, ...rest }) {
    return h('button', {
      'data-dsh-primitive': 'Button',
      'data-variant': variant,
      'data-btn-size': size,
      className,
      ...rest,
    }, icon, children)
  }
  const DshTooltip = function Tooltip({ label, shortcutKeys, side, portal, disabled, children }) {
    return h('span', {
      'data-dsh-primitive': 'Tooltip',
      'data-tooltip-label': label,
      'data-tooltip-shortcuts': Array.isArray(shortcutKeys) ? shortcutKeys.join('+') : undefined,
      'data-tooltip-side': side,
      'data-tooltip-portal': portal ? 'true' : undefined,
      'data-tooltip-disabled': disabled ? 'true' : undefined,
    }, children)
  }
  const DshPill = function Pill({ active = false, className, children, onClick, ...rest }) {
    return h('button', {
      type: 'button',
      'data-dsh-primitive': 'Pill',
      'data-active': active ? 'true' : 'false',
      className,
      onClick,
      ...rest,
    }, children)
  }
  const DshInput = function Input({ icon, className, ...rest }) {
    return h('span', { 'data-dsh-primitive': 'Input', className }, icon, h('input', rest))
  }
  const DshSwitch = function Switch(props) {
    return h('button', { type: 'button', role: 'switch', 'data-dsh-primitive': 'Switch', ...props })
  }
  const DshMenu = function Menu({ anchor }) {
    return h('div', { 'data-dsh-primitive': 'Menu' }, anchor)
  }

  const kodeDshPrimitives = useDshMocks
    ? Object.freeze({
      Tag: DshTag,
      SegmentedControl: DshSegmentedControl,
      Pill: DshPill,
      Input: DshInput,
      Switch: DshSwitch,
    })
    : undefined

  const scope = {
    React: react,
    h,
    useState: react.useState,
    useEffect: react.useEffect,
    useRef: react.useRef,
    useMemo: react.useMemo,
    useCallback: react.useCallback,
    useSyncExternalStore: react.useSyncExternalStore,
    kodeT: (key, params) => (params ? key.replace(/\{(\w+)\}/g, (m, n) => (n in params ? String(params[n]) : m)) : key),
    kodeDshPrimitives,
    Tag: useDshMocks ? DshTag : undefined,
    SegmentedControl: useDshMocks ? DshSegmentedControl : undefined,
    Pill: useDshMocks ? DshPill : undefined,
    Button: useDshMocks ? DshButton : undefined,
    Tooltip: useDshMocks ? DshTooltip : undefined,
    Input: DshInput,
    Switch: DshSwitch,
    Menu: DshMenu,
    IconWarningOutlineRegular: mockIcon('warning'),
    IconInfoOutlineRegular: mockIcon('info'),
    IconCheckCircleOutlineRegular: mockIcon('check-circle'),
    IconCheckOutlineRegular: mockIcon('check'),
    IconLoadingOutlineRegular: mockIcon('loading'),
    IconSearchOutlineRegular: mockIcon('search'),
    IconCloseOutlineRegular: mockIcon('close'),
    IconChevronDownOutlineRegular: mockIcon('chevron-down'),
    IconClockOutlineRegular: mockIcon('clock'),
    IconDatabaseOutlineRegular: mockIcon('database'),
    IconSkillOutlineRegular: mockIcon('skill'),
    IconLinkOutlineRegular: mockIcon('link'),
    IconBranchOutlineRegular: mockIcon('branch'),
  }

  const parts = []
  if (includeUiPrimitives) parts.push(readSection('ui-primitives.js'))
  parts.push(readSection('agent-controls.js'))
  parts.push(readSection('host-settings.js'))
  const body = `
    ${parts.join('\n')}
    return {
      KodeTag: typeof KodeTag === 'function' ? KodeTag : undefined,
      KodeSegmentedChoice: typeof KodeSegmentedChoice === 'function' ? KodeSegmentedChoice : undefined,
      KodeInlineAlert: typeof KodeInlineAlert === 'function' ? KodeInlineAlert : undefined,
      KodeBanner: typeof KodeBanner === 'function' ? KodeBanner : undefined,
      KodeInlineConfirm: typeof KodeInlineConfirm === 'function' ? KodeInlineConfirm : undefined,
      KodeIconButton: typeof KodeIconButton === 'function' ? KodeIconButton : undefined,
      KodeFilterChips: typeof KodeFilterChips === 'function' ? KodeFilterChips : undefined,
      KodeEmptyState: typeof KodeEmptyState === 'function' ? KodeEmptyState : undefined,
      kodeSharedUiPrimitives: typeof kodeSharedUiPrimitives === 'object' ? kodeSharedUiPrimitives : undefined,
      KodeSearchInput,
      KodeSettingRow,
      SettingsTag,
      Failure,
    }
  `
  const keys = Object.keys(scope)
  const exports = new Function(...keys, body)(...keys.map(k => scope[k]))
  return { ...exports, h, expand, mockIcon }
}

test('entry wiring: agent-client.js includes ui-primitives.js before agent-controls.js and styles-ui-primitives.css compiles cleanly', async () => {
  const entry = readFileSync(join(srcDir, 'agent-client.js'), 'utf8')
  const uiIdx = entry.indexOf('// @include ui-primitives.js')
  const ctrlIdx = entry.indexOf('// @include agent-controls.js')
  const hostIdx = entry.indexOf('// @include host-settings.js')
  assert.ok(uiIdx > 0, 'agent-client.js includes ui-primitives.js')
  assert.ok(uiIdx < ctrlIdx && ctrlIdx < hostIdx, 'ui-primitives.js is included before agent-controls.js and host-settings.js')

  const built = await readAgentClientSource()
  for (const name of [
    'KodeTag',
    'KodeSegmentedChoice',
    'KodeInlineAlert',
    'KodeBanner',
    'KodeInlineConfirm',
    'KodeIconButton',
    'KodeFilterChips',
    'KodeEmptyState',
    'kodeSharedUiPrimitives',
  ]) {
    assert.ok(built.includes(`function ${name}(`) || built.includes(`const ${name} =`), `compiled bundle includes ${name}`)
  }
  assert.ok(built.includes('.kode-inline-alert{'), 'compiled bundle includes styles-ui-primitives.css')
  assert.ok(built.includes('.kode-search-input.is-sm>:first-child{'), 'compiled bundle includes compact KodeSearchInput CSS')
})

test('KodeTag wraps upstream DSH Tag across all 11 tones, size sm/xs, mono, title/extra attrs, and keeps .kode-settings-tag compat', () => {
  const { KodeTag, kodeSharedUiPrimitives, h, expand } = loadSharedPrimitives({ useDshMocks: true })
  assert.equal(kodeSharedUiPrimitives.KodeTag, KodeTag)

  const expectedMappings = [
    ['neutral', 'neutral'],
    ['info', 'info'],
    ['success', 'success'],
    ['warning', 'warning'],
    ['danger', 'danger'],
    ['error', 'danger'],
    ['bot', 'info'],
    ['version', 'neutral'],
    ['kind', 'outline'],
    ['custom', 'info'],
    ['update', 'info'],
  ]
  for (const [tone, expectedDshTone] of expectedMappings) {
    const tree = expand(h(KodeTag, { tone }, `label-${tone}`))
    assert.equal(tree.props['data-dsh-primitive'], 'Tag', `tone=${tone} renders upstream DSH Tag`)
    assert.equal(tree.props['data-tone'], expectedDshTone, `tone=${tone} maps to DSH Tag tone=${expectedDshTone}`)
    assert.match(tree.props.className, /\bkode-tag\b/)
    assert.match(tree.props.className, /\bkode-settings-tag\b/, `tone=${tone} preserves .kode-settings-tag selector`)
    assert.match(tree.props.className, new RegExp(`\\bis-tone-${tone}\\b`))
    assert.equal(textOf(tree), `label-${tone}`)
    const expectMono = tone === 'version' || tone === 'update'
    assert.equal(/\bis-mono\b/.test(tree.props.className), expectMono, `tone=${tone} default mono=${expectMono}`)
  }

  // size="xs" + explicit mono override + deduplicated className
  const xsTag = expand(h(KodeTag, { tone: 'info', size: 'xs', mono: true, className: 'kode-settings-tag custom-x' }, 'v2'))
  assert.match(xsTag.props.className, /\bis-xs\b/)
  assert.match(xsTag.props.className, /\bis-mono\b/)
  assert.equal((xsTag.props.className.match(/\bkode-settings-tag\b/g) ?? []).length, 1, 'deduplicates .kode-settings-tag')
  assert.match(xsTag.props.className, /\bcustom-x\b/)

  const nonMonoVersion = expand(h(KodeTag, { tone: 'version', mono: false }, 'plain'))
  assert.doesNotMatch(nonMonoVersion.props.className, /\bis-mono\b/)

  // title & aria-label wrap upstream Tag cleanly so attributes are never dropped
  const titled = expand(h(KodeTag, { tone: 'bot', title: '伙伴专属', 'aria-label': '伙伴标签' }, '伙伴'))
  assert.equal(titled.props.className, 'kode-tag-wrap')
  assert.equal(titled.props.title, '伙伴专属')
  assert.equal(titled.props['aria-label'], '伙伴标签')
  assert.equal(titled.props['data-tone'], 'bot')
  const innerTag = findAll(titled, n => n.props?.['data-dsh-primitive'] === 'Tag')[0]
  assert.ok(innerTag, 'wrapper contains upstream DSH Tag')
  assert.equal(innerTag.props['data-tone'], 'info')

  // Fallback without upstream Tag keeps single span with .kode-settings-tag + data-tone + title
  const fallback = loadSharedPrimitives({ useDshMocks: false })
  const fbNode = fallback.expand(fallback.h(fallback.KodeTag, { tone: 'version', size: 'xs', title: 'full-model' }, 'opus-4.6'))
  assert.equal(fbNode.type, 'span')
  assert.match(fbNode.props.className, /\bkode-settings-tag\b/)
  assert.equal(fbNode.props['data-tone'], 'version')
  assert.equal(fbNode.props['data-size'], 'xs')
  assert.equal(fbNode.props.title, 'full-model')
})

test('KodeSegmentedChoice encodes/decodes non-string values, wires sr-only tabpanel a11y, supports icons & size sm, and falls back to radiogroup', () => {
  const { KodeSegmentedChoice, h, expand, mockIcon } = loadSharedPrimitives({ useDshMocks: true })
  const selected = []
  const options = [
    { value: null, label: '继承默认' },
    { value: true, label: '开启', icon: mockIcon('check') },
    { value: false, label: '关闭', disabled: true, title: '已锁定' },
    { value: 42, label: '42 分钟' },
    { value: 'a/b', label: 'A/B' },
    { value: 'a:b', label: 'A:B' },
  ]
  const tree = expand(h(KodeSegmentedChoice, {
    id: 'mem-policy',
    label: '共享记忆策略',
    size: 'sm',
    value: null,
    options,
    onChange: next => selected.push(next),
  }))

  assert.equal(tree.props['data-size'], 'sm')
  const seg = findAll(tree, n => n.props?.['data-dsh-primitive'] === 'SegmentedControl')[0]
  assert.ok(seg, 'renders upstream DSH SegmentedControl')
  assert.equal(seg.props.id, 'mem-policy')
  assert.equal(seg.props['aria-label'], '共享记忆策略')
  assert.match(seg.props.className, /\bkode-segmented-choice\b/)
  assert.match(seg.props.className, /\bis-sm\b/)

  const tabs = findAll(seg, n => n.props?.role === 'tab')
  assert.equal(tabs.length, options.length)
  assert.equal(tabs[0].props['aria-selected'], true)
  assert.equal(tabs[2].props.disabled, true)
  assert.equal(tabs[2].props.title, '已锁定')
  assert.ok(findAll(tabs[1], n => n.props?.['data-icon'] === 'check').length === 1, 'renders option icon')

  // sr-only tabpanel id & aria-labelledby match SegmentedControl active tab
  const panel = findAll(tree, n => n.props?.role === 'tabpanel')[0]
  assert.ok(panel, 'renders sr-only tabpanel')
  assert.equal(panel.props.className, 'kode-sr-only')
  assert.equal(panel.props.id, tabs[0].props['aria-controls'])
  assert.equal(panel.props['aria-labelledby'], tabs[0].props.id)
  assert.equal(textOf(panel), '继承默认')

  // Clicking encoded tabs decodes exact JS values (boolean, number, colliding slugs)
  tabs[1].props.onClick()
  tabs[3].props.onClick()
  tabs[4].props.onClick()
  tabs[5].props.onClick()
  assert.deepEqual(selected, [true, 42, 'a/b', 'a:b'])

  // Fallback radiogroup when SegmentedControl is unavailable
  const fb = loadSharedPrimitives({ useDshMocks: false })
  const fbPicked = []
  const fbTree = fb.expand(fb.h(fb.KodeSegmentedChoice, {
    label: '模式',
    value: false,
    options: [{ value: true, label: '开' }, { value: false, label: '关' }],
    onChange: v => fbPicked.push(v),
  }))
  assert.equal(fbTree.props.role, 'radiogroup')
  const radios = findAll(fbTree, n => n.props?.role === 'radio')
  assert.equal(radios.length, 2)
  assert.equal(radios[1].props['aria-checked'], true)
  radios[0].props.onClick()
  assert.deepEqual(fbPicked, [true])
})

test('KodeInlineAlert supports error/warning/info/success tones, icons, standalone spacing, action slot, and role overrides', () => {
  const { KodeInlineAlert, h, expand } = loadSharedPrimitives({ useDshMocks: true })
  assert.equal(expand(h(KodeInlineAlert, { text: '' })), null, 'returns null when empty')

  const cases = [
    ['error', 'alert', 'warning'],
    ['warning', 'alert', 'warning'],
    ['info', 'status', 'info'],
    ['success', 'status', 'check-circle'],
  ]
  for (const [tone, role, iconName] of cases) {
    const tree = expand(h(KodeInlineAlert, { tone, text: `msg-${tone}`, standalone: tone === 'error' }))
    assert.equal(tree.props['data-tone'], tone)
    assert.equal(tree.props.role, role)
    assert.equal(/\bis-standalone\b/.test(tree.props.className), tone === 'error')
    assert.ok(findAll(tree, n => n.props?.['data-icon'] === iconName).length === 1, `tone=${tone} renders ${iconName} icon`)
    assert.equal(textOf(tree), `msg-${tone}`)
  }

  const withAction = expand(h(KodeInlineAlert, {
    tone: 'info',
    role: 'alert',
    text: '需要重试',
    action: h('button', { type: 'button' }, '重试'),
  }))
  assert.equal(withAction.props.role, 'alert')
  assert.equal(findAll(withAction, n => n.type === 'button').length, 1)
})

test('KodeBanner renders info/warning/danger tones, title, description, list, action, and role semantics', () => {
  const { KodeBanner, h, expand } = loadSharedPrimitives({ useDshMocks: true })
  assert.equal(expand(h(KodeBanner, {})), null, 'returns null when completely empty')

  const warn = expand(h(KodeBanner, {
    tone: 'warning',
    title: '主对话尚未同步',
    description: '以下字段与运行中会话不同：',
    list: ['模型已切换', '权限上限已调整'],
    action: h('button', { type: 'button' }, '同步'),
  }))
  assert.equal(warn.props['data-tone'], 'warning')
  assert.equal(warn.props.role, 'status')
  assert.ok(findAll(warn, n => n.props?.['data-icon'] === 'warning').length === 1)
  assert.deepEqual(findAll(warn, n => n.type === 'li').map(textOf), ['模型已切换', '权限上限已调整'])
  assert.equal(findAll(warn, n => n.type === 'button').length, 1)

  const danger = expand(h(KodeBanner, { tone: 'danger', title: '连接失败' }))
  assert.equal(danger.props['data-tone'], 'danger')
  assert.equal(danger.props.role, 'alert')

  const infoCustomRole = expand(h(KodeBanner, { tone: 'info', role: 'alert', title: '提示' }))
  assert.equal(infoCustomRole.props.role, 'alert')
  assert.ok(findAll(infoCustomRole, n => n.props?.['data-icon'] === 'info').length === 1)
})

test('KodeInlineConfirm uses upstream Button(size="sm"), handles danger/compact/busy, callbacks, and Escape cancel', () => {
  const { KodeInlineConfirm, h, expand } = loadSharedPrimitives({ useDshMocks: true })
  let confirmed = 0
  let cancelled = 0
  const tree = expand(h(KodeInlineConfirm, {
    label: '删除该工作区？',
    hint: '仅移除记录，不删除磁盘文件。',
    confirmText: '确认删除',
    danger: true,
    compact: true,
    onConfirm: () => { confirmed++ },
    onCancel: () => { cancelled++ },
  }))

  assert.equal(tree.props.role, 'group')
  assert.equal(tree.props['data-danger'], 'true')
  assert.equal(tree.props['data-compact'], 'true')
  assert.match(tree.props.className, /\bis-danger\b/)
  assert.match(tree.props.className, /\bis-compact\b/)

  const buttons = findAll(tree, n => n.props?.['data-dsh-primitive'] === 'Button')
  assert.equal(buttons.length, 2, 'both cancel and confirm use upstream DSH Button')
  assert.deepEqual(buttons.map(b => b.props['data-btn-size']), ['sm', 'sm'])
  assert.equal(textOf(buttons[0]), '取消')
  assert.equal(textOf(buttons[1]), '确认删除')
  assert.match(buttons[1].props.className, /\bis-danger\b/)

  buttons[0].props.onClick()
  buttons[1].props.onClick()
  assert.equal(cancelled, 1)
  assert.equal(confirmed, 1)

  // Escape key cancels when not busy
  let prevented = false
  tree.props.onKeyDown({ key: 'Escape', preventDefault() { prevented = true }, stopPropagation() {} })
  assert.equal(prevented, true)
  assert.equal(cancelled, 2)

  // Busy disables buttons and blocks Escape cancel
  const busyTree = expand(h(KodeInlineConfirm, {
    label: '正在删除',
    confirmText: '删除中…',
    cancelText: '返回',
    busy: true,
    onConfirm: () => { confirmed++ },
    onCancel: () => { cancelled++ },
  }))
  assert.equal(busyTree.props['aria-busy'], true)
  const busyBtns = findAll(busyTree, n => n.props?.['data-dsh-primitive'] === 'Button')
  assert.deepEqual(busyBtns.map(b => b.props.disabled), [true, true])
  assert.equal(textOf(busyBtns[0]), '返回')
  busyTree.props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} })
  assert.equal(cancelled, 2, 'Escape does not cancel while busy')
})

test('KodeIconButton composes upstream Button + Tooltip with shortcutKeys, size sm/xs, active/danger states', () => {
  const { KodeIconButton, h, expand, mockIcon } = loadSharedPrimitives({ useDshMocks: true })
  let clicks = 0
  const tree = expand(h(KodeIconButton, {
    icon: mockIcon('refresh'),
    label: '刷新列表',
    shortcutKeys: ['Cmd', 'R'],
    size: 'xs',
    active: true,
    danger: true,
    tooltipSide: 'top',
    onClick: () => { clicks++ },
  }))

  assert.equal(tree.props['data-dsh-primitive'], 'Tooltip')
  assert.equal(tree.props['data-tooltip-label'], '刷新列表')
  assert.equal(tree.props['data-tooltip-shortcuts'], 'Cmd+R')
  assert.equal(tree.props['data-tooltip-side'], 'top')
  assert.equal(tree.props['data-tooltip-portal'], 'true')

  const btn = findAll(tree, n => n.props?.['data-dsh-primitive'] === 'Button')[0]
  assert.ok(btn, 'renders upstream DSH Button inside Tooltip')
  assert.equal(btn.props['data-variant'], 'ghost')
  assert.equal(btn.props['data-btn-size'], 'sm')
  assert.equal(btn.props['aria-label'], '刷新列表')
  assert.equal(btn.props['aria-pressed'], true)
  assert.equal(btn.props['data-size'], 'xs')
  assert.match(btn.props.className, /\bkode-icon-btn\b/)
  assert.match(btn.props.className, /\bis-xs\b/)
  assert.match(btn.props.className, /\bis-active\b/)
  assert.match(btn.props.className, /\bis-danger\b/)
  assert.equal(findAll(btn, n => n.props?.['data-icon'] === 'refresh')[0].props.size, 14)

  btn.props.onClick()
  assert.equal(clicks, 1)

  // Non-toggle button omits aria-pressed
  const plain = expand(h(KodeIconButton, { icon: h('span', null, '×'), label: '关闭', onClick: () => {} }))
  const plainBtn = findAll(plain, n => n.props?.['data-dsh-primitive'] === 'Button')[0]
  assert.equal(plainBtn.props['aria-pressed'], undefined)
})

test('KodeFilterChips renders role="group" + upstream Pill with aria-pressed, count, tone, and onChange', () => {
  const { KodeFilterChips, h, expand } = loadSharedPrimitives({ useDshMocks: true })
  const changes = []
  const tree = expand(h(KodeFilterChips, {
    label: '变更筛选',
    value: 'modified',
    options: [
      { id: 'all', label: '全部', count: 12 },
      { id: 'modified', label: '已修改', count: 5, tone: 'warning' },
      { id: 'deleted', label: '已删除', count: 0, tone: 'danger', disabled: true },
    ],
    onChange: id => changes.push(id),
  }))

  assert.equal(tree.props.role, 'group')
  assert.equal(tree.props['aria-label'], '变更筛选')
  const pills = findAll(tree, n => n.props?.['data-dsh-primitive'] === 'Pill')
  assert.equal(pills.length, 3, 'uses upstream DSH Pill')
  assert.deepEqual(pills.map(p => p.props['aria-pressed']), [false, true, false])
  assert.deepEqual(pills.map(p => p.props['data-active']), ['false', 'true', 'false'])
  assert.equal(pills[1].props['data-tone'], 'warning')
  assert.equal(textOf(pills[1]), '已修改5')

  pills[0].props.onClick()
  pills[2].props.onClick()
  assert.deepEqual(changes, ['all'], 'disabled chip does not fire onChange')
})

test('KodeEmptyState supports normal, compact, loading spinner, and action slot', () => {
  const { KodeEmptyState, h, expand, mockIcon } = loadSharedPrimitives({ useDshMocks: true })
  const empty = expand(h(KodeEmptyState, {
    icon: mockIcon('search'),
    title: '暂无匹配结果',
    description: '尝试调整关键词或筛选条件',
    action: h('button', { type: 'button' }, '重置筛选'),
    compact: true,
  }))
  assert.equal(empty.props['data-compact'], 'true')
  assert.equal(empty.props.role, undefined)
  assert.match(empty.props.className, /\bis-compact\b/)
  assert.equal(findAll(empty, n => n.props?.['data-icon'] === 'search')[0].props.size, 18)
  assert.equal(findAll(empty, n => n.type === 'button').length, 1)

  const loading = expand(h(KodeEmptyState, { title: '正在加载…', loading: true }))
  assert.equal(loading.props.role, 'status')
  assert.equal(loading.props['aria-busy'], true)
  const spinner = findAll(loading, n => n.props?.['data-icon'] === 'loading')[0]
  assert.ok(spinner, 'loading state renders IconLoadingOutlineRegular')
  assert.equal(spinner.props.className, 'kode-spin')
})

test('KodeSearchInput supports optional size="sm" (28px compact) with zero regression on default size="md"', () => {
  const { KodeSearchInput, h, expand } = loadSharedPrimitives({ useDshMocks: true })
  const values = []

  const md = expand(h(KodeSearchInput, { value: 'abc', placeholder: '搜索伙伴', onChange: v => values.push(v) }))
  assert.equal(md.props.className, 'kode-search-input', 'default md keeps exact legacy className')
  assert.equal(md.props['data-size'], undefined)
  assert.equal(findAll(md, n => n.props?.['data-icon'] === 'search')[0].props.size, 16)
  assert.equal(findAll(md, n => n.props?.['data-icon'] === 'close')[0].props.size, 14)
  assert.equal(findAll(md, n => n.type === 'input')[0].props.size, undefined, 'does not leak size attribute onto native <input>')

  const sm = expand(h(KodeSearchInput, { value: 'xyz', size: 'sm', placeholder: '筛选文件', onChange: v => values.push(v) }))
  assert.match(sm.props.className, /\bkode-search-input\b/)
  assert.match(sm.props.className, /\bis-sm\b/)
  assert.equal(sm.props['data-size'], 'sm')
  const smInputWrap = findAll(sm, n => n.props?.['data-dsh-primitive'] === 'Input')[0]
  assert.match(smInputWrap.props.className, /\bis-sm\b/)
  assert.equal(findAll(sm, n => n.props?.['data-icon'] === 'search')[0].props.size, 14)
  assert.equal(findAll(sm, n => n.props?.['data-icon'] === 'close')[0].props.size, 12)
  findAll(sm, n => n.props?.className === 'kode-search-clear')[0].props.onClick()
  assert.deepEqual(values, [''])
})

test('KodeSettingRow stays 100% compatible with legacy signature and supports lead, tags, error, align, and block enhancements', () => {
  const { KodeSettingRow, KodeTag, h, expand } = loadSharedPrimitives({ useDshMocks: true })

  // Legacy call signature
  const legacy = expand(h(KodeSettingRow, {
    title: '自动总结',
    note: '空闲后自动整理记忆',
    control: h('button', { type: 'button' }, '切换'),
  }))
  assert.equal(legacy.props.className, 'kode-setting-row')
  assert.equal(legacy.props['data-align'], undefined)
  assert.equal(legacy.props['data-block'], undefined)
  assert.equal(findAll(legacy, n => n.props?.className === 'kode-setting-row-lead').length, 0)
  assert.equal(textOf(findAll(legacy, n => n.props?.className === 'kode-setting-row-desc')[0]), '空闲后自动整理记忆')

  // Enhanced call signature
  const enhanced = expand(h(KodeSettingRow, {
    lead: h('span', { className: 'test-avatar' }, 'K'),
    title: '账号同步',
    tags: [h(KodeTag, { key: 't1', tone: 'success' }, '已启用')],
    description: '多端同步会话与伙伴',
    error: '中继地址不可达',
    control: h('button', { type: 'button' }, '重连'),
    align: 'stretch',
    block: true,
    className: 'custom-row',
  }))
  assert.match(enhanced.props.className, /\bkode-setting-row\b/)
  assert.match(enhanced.props.className, /\bis-align-stretch\b/)
  assert.match(enhanced.props.className, /\bis-block\b/)
  assert.match(enhanced.props.className, /\bcustom-row\b/)
  assert.equal(enhanced.props['data-align'], 'stretch')
  assert.equal(enhanced.props['data-block'], 'true')
  assert.equal(findAll(enhanced, n => n.props?.className === 'kode-setting-row-lead').length, 1)
  assert.equal(findAll(enhanced, n => n.props?.['data-dsh-primitive'] === 'Tag').length, 1)
  const alert = findAll(enhanced, n => n.props?.role === 'alert' && /\bkode-inline-alert\b/.test(n.props?.className || ''))[0]
  assert.ok(alert, 'renders string error via KodeInlineAlert')
  assert.equal(textOf(alert), '中继地址不可达')
})

test('host-settings SettingsTag delegates to KodeTag while preserving .kode-settings-tag, data-tone, and standalone fallback', () => {
  const { SettingsTag, h, expand } = loadSharedPrimitives({ useDshMocks: true })

  const defaultTag = expand(h(SettingsTag, null, '默认'))
  assert.equal(defaultTag.props['data-dsh-primitive'], 'Tag', 'SettingsTag delegates through KodeTag to upstream DSH Tag')
  assert.equal(defaultTag.props['data-tone'], 'outline')
  assert.match(defaultTag.props.className, /\bkode-settings-tag\b/)
  assert.match(defaultTag.props.className, /\bis-tone-kind\b/)

  const versionTag = expand(h(SettingsTag, { tone: 'version', 'aria-label': 'Kode 服务版本 0.3.2' }, 'kode v0.3.2'))
  assert.equal(versionTag.props.className, 'kode-tag-wrap')
  assert.equal(versionTag.props['data-tone'], 'version')
  assert.equal(versionTag.props['aria-label'], 'Kode 服务版本 0.3.2')
  const innerVersion = findAll(versionTag, n => n.props?.['data-dsh-primitive'] === 'Tag')[0]
  assert.match(innerVersion.props.className, /\bkode-settings-tag\b/)
  assert.match(innerVersion.props.className, /\bis-mono\b/)

  // Standalone host-settings.js (without ui-primitives.js) falls back gracefully
  const standalone = loadSharedPrimitives({ useDshMocks: true, includeUiPrimitives: false })
  const fb = standalone.expand(standalone.h(standalone.SettingsTag, { tone: 'custom', title: '提示' }, '自定义'))
  assert.equal(fb.type, 'span')
  assert.equal(fb.props.className, 'kode-settings-tag')
  assert.equal(fb.props['data-tone'], 'custom')
  assert.equal(fb.props.title, '提示')
})
