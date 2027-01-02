import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { readAgentClientSource } from '../scripts/build-agent-client.js'
import { readSection } from '../scripts/client-section.js'
import { launchHeadlessChrome, resolveChrome } from './headless-chrome.js'

const CHROME_PATH = resolveChrome()
const srcDir = fileURLToPath(new URL('../src', import.meta.url))
const agentClientDir = fileURLToPath(new URL('../src/agent-client', import.meta.url))

function createRenderer({ elementSymbol = null, strictElementTypeGuard = false } = {}) {
  const isElementObject = value => Boolean(
    value && typeof value === 'object' && (
      value.$$typeof === Symbol.for('react.element')
      || value.$$typeof === Symbol.for('react.transitional.element')
      || (elementSymbol && value.$$typeof === elementSymbol)
    ),
  )
  const react = {
    Fragment: Symbol.for('react.fragment'),
    isValidElement: isElementObject,
    createElement: (type, props, ...children) => {
      if (strictElementTypeGuard && isElementObject(type)) {
        throw new TypeError('React.createElement: element object was erroneously passed as component type')
      }
      return {
        ...(elementSymbol ? { $$typeof: elementSymbol } : {}),
        type,
        props: props ?? {},
        children: children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false),
      }
    },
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
    if (node.type && typeof node.type === 'object') {
      const ch = node.children?.length === 1 ? node.children[0] : (node.children?.length ? node.children : undefined)
      const mergedProps = { ...(node.props ?? {}), ...(ch !== undefined ? { children: ch } : {}) }
      if (node.type.$$typeof === Symbol.for('react.memo') && node.type.type != null) {
        return expand({ ...node, type: node.type.type })
      }
      if (typeof node.type.render === 'function') {
        return expand(node.type.render(mergedProps, null))
      }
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

function loadSharedPrimitives({
  useDshMocks = true,
  includeUiPrimitives = true,
  elementSymbol = null,
  strictElementTypeGuard = false,
} = {}) {
  const { react, h, expand } = createRenderer({ elementSymbol, strictElementTypeGuard })
  const mockIcon = name => function MockIcon(props) {
    return h('svg', { 'data-icon': name, ...props })
  }
  // Mirrors real upstream @deepseek-ai/dsh-client-ui-primitives Tag.tsx: accepts only { tone, className, children }.
  const DshTag = function Tag({ tone = 'outline', className, children }) {
    return h('span', { 'data-dsh-primitive': 'Tag', 'data-tone': tone, className: `MLzEtG_tag${className ? ` ${className}` : ''}` }, children)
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
      isRealDshComponent: typeof isRealDshComponent === 'function' ? isRealDshComponent : undefined,
      renderIconNode: typeof renderIconNode === 'function' ? renderIconNode : undefined,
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

test('entry wiring: agent-client.js includes ui-primitives.js before agent-controls.js and styles-ui-primitives.css uses collision-free .kode-ui-* classes + a11y fallbacks', async () => {
  const entry = readFileSync(join(srcDir, 'agent-client.js'), 'utf8')
  const uiIdx = entry.indexOf('// @include ui-primitives.js')
  const ctrlIdx = entry.indexOf('// @include agent-controls.js')
  const hostIdx = entry.indexOf('// @include host-settings.js')
  assert.ok(uiIdx > 0, 'agent-client.js includes ui-primitives.js')
  assert.ok(uiIdx < ctrlIdx && ctrlIdx < hostIdx, 'ui-primitives.js is included before agent-controls.js and host-settings.js')

  const uiCss = readFileSync(join(agentClientDir, 'styles-ui-primitives.css'), 'utf8')
  assert.doesNotMatch(uiCss, /\.kode-inline-alert\b/, 'styles-ui-primitives.css must never declare legacy .kode-inline-alert')
  assert.doesNotMatch(uiCss, /\.kode-inline-confirm\b/, 'styles-ui-primitives.css must never declare legacy .kode-inline-confirm')
  assert.doesNotMatch(uiCss, /\.kode-tag-wrap\b/, 'styles-ui-primitives.css must never declare .kode-tag-wrap')
  assert.match(uiCss, /@media\(prefers-reduced-transparency:reduce\)/, 'styles-ui-primitives.css includes prefers-reduced-transparency fallback')
  assert.match(uiCss, /@media\(prefers-contrast:more\)/, 'styles-ui-primitives.css includes prefers-contrast fallback')
  assert.match(uiCss, /--kode-a11y-border:/, 'styles-ui-primitives.css defines/uses --kode-a11y-border')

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
  assert.ok(built.includes('.kode-ui-alert{'), 'compiled bundle includes collision-free .kode-ui-alert styles')
  assert.ok(built.includes('.kode-ui-confirm{'), 'compiled bundle includes collision-free .kode-ui-confirm styles')
  assert.ok(built.includes('.kode-search-input.is-sm>:first-child{'), 'compiled bundle includes compact KodeSearchInput CSS')
})

test('KodeTag consistently renders a single flat span across all 11 tones with DSH data-tone + data-kode-tone + .kode-ui-tag--{tone} (even when upstream Tag drops extra props)', () => {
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
    assert.equal(tree.type, 'span', `tone=${tone} renders a single flat <span> without wrapper`)
    assert.equal(tree.props['data-tone'], expectedDshTone, `tone=${tone} maps data-tone to DSH tone=${expectedDshTone}`)
    assert.equal(tree.props['data-kode-tone'], tone, `tone=${tone} preserves data-kode-tone=${tone} even when upstream Tag drops extra props`)
    assert.equal(tree.props['data-size'], 'sm')
    assert.match(tree.props.className, /\bkode-ui-tag\b/)
    assert.match(tree.props.className, new RegExp(`\\bkode-ui-tag--${tone}\\b`), `tone=${tone} carries .kode-ui-tag--${tone}`)
    assert.equal(textOf(tree), `label-${tone}`)
    const expectMono = tone === 'version' || tone === 'update'
    assert.equal(/\bkode-ui-tag--mono\b/.test(tree.props.className), expectMono, `tone=${tone} default mono=${expectMono}`)
  }

  // size="xs" + explicit mono override
  const xsTag = expand(h(KodeTag, { tone: 'info', size: 'xs', mono: true, className: 'custom-x' }, 'v2'))
  assert.match(xsTag.props.className, /\bkode-ui-tag--xs\b/)
  assert.match(xsTag.props.className, /\bkode-ui-tag--mono\b/)
  assert.match(xsTag.props.className, /\bcustom-x\b/)

  const nonMonoVersion = expand(h(KodeTag, { tone: 'version', mono: false }, 'plain'))
  assert.doesNotMatch(nonMonoVersion.props.className, /\bkode-ui-tag--mono\b/)

  // title & aria-label stay on the exact same single flat <span> with identical tone contract (no branching divergence)
  const titled = expand(h(KodeTag, { tone: 'bot', title: '伙伴专属', 'aria-label': '伙伴标签', role: 'status' }, '伙伴'))
  assert.equal(titled.type, 'span')
  assert.doesNotMatch(titled.props.className, /\bkode-tag-wrap\b/)
  assert.match(titled.props.className, /\bkode-ui-tag\b/)
  assert.match(titled.props.className, /\bkode-ui-tag--bot\b/)
  assert.equal(titled.props.title, '伙伴专属')
  assert.equal(titled.props['aria-label'], '伙伴标签')
  assert.equal(titled.props.role, 'status')
  assert.equal(titled.props['data-tone'], 'info')
  assert.equal(titled.props['data-kode-tone'], 'bot')
  assert.equal(findAll(titled, n => n.type === 'span').length, 1, 'no nested wrapper span')

  // Works identically without upstream Tag mocks
  const fallback = loadSharedPrimitives({ useDshMocks: false })
  const fbNode = fallback.expand(fallback.h(fallback.KodeTag, { tone: 'version', size: 'xs', title: 'full-model' }, 'opus-4.6'))
  assert.equal(fbNode.type, 'span')
  assert.match(fbNode.props.className, /\bkode-ui-tag--version\b/)
  assert.equal(fbNode.props['data-tone'], 'neutral')
  assert.equal(fbNode.props['data-kode-tone'], 'version')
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
  assert.match(tree.props.className, /\bkode-ui-segmented-wrap\b/)
  const seg = findAll(tree, n => n.props?.['data-dsh-primitive'] === 'SegmentedControl')[0]
  assert.ok(seg, 'renders upstream DSH SegmentedControl')
  assert.equal(seg.props.id, 'mem-policy')
  assert.equal(seg.props['aria-label'], '共享记忆策略')
  assert.match(seg.props.className, /\bkode-ui-segmented\b/)
  assert.match(seg.props.className, /\bkode-ui-segmented--sm\b/)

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

test('KodeInlineAlert uses collision-free .kode-ui-alert classes and supports error/warning/info/success tones, icons, standalone, action, and role overrides', () => {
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
    assert.match(tree.props.className, /\bkode-ui-alert\b/)
    assert.doesNotMatch(tree.props.className, /\bkode-inline-alert\b/, 'must not emit legacy .kode-inline-alert class')
    assert.equal(tree.props['data-tone'], tone)
    assert.equal(tree.props.role, role)
    assert.equal(/\bkode-ui-alert--standalone\b/.test(tree.props.className), tone === 'error')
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
  assert.match(warn.props.className, /\bkode-ui-banner\b/)
  assert.match(warn.props.className, /\bkode-ui-banner--warning\b/)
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

test('KodeInlineConfirm uses collision-free .kode-ui-confirm classes and upstream Button(size="sm")', () => {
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
  assert.match(tree.props.className, /\bkode-ui-confirm\b/)
  assert.doesNotMatch(tree.props.className, /\bkode-inline-confirm\b/, 'must not emit legacy .kode-inline-confirm class')
  assert.match(tree.props.className, /\bkode-ui-confirm--danger\b/)
  assert.match(tree.props.className, /\bkode-ui-confirm--compact\b/)

  const buttons = findAll(tree, n => n.props?.['data-dsh-primitive'] === 'Button')
  assert.equal(buttons.length, 2, 'both cancel and confirm use upstream DSH Button')
  assert.deepEqual(buttons.map(b => b.props['data-btn-size']), ['sm', 'sm'])
  assert.equal(textOf(buttons[0]), '取消')
  assert.equal(textOf(buttons[1]), '确认删除')
  assert.match(buttons[1].props.className, /\bkode-ui-confirm-ok--danger\b/)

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
  assert.match(btn.props.className, /\bkode-ui-icon-btn\b/)
  assert.match(btn.props.className, /\bkode-ui-icon-btn--xs\b/)
  assert.match(btn.props.className, /\bkode-ui-icon-btn--active\b/)
  assert.match(btn.props.className, /\bkode-ui-icon-btn--danger\b/)
  assert.equal(findAll(btn, n => n.props?.['data-icon'] === 'refresh')[0].props.size, 14)

  btn.props.onClick()
  assert.equal(clicks, 1)

  // Non-toggle button omits aria-pressed
  const plain = expand(h(KodeIconButton, { icon: h('span', null, '×'), label: '关闭', onClick: () => {} }))
  const plainBtn = findAll(plain, n => n.props?.['data-dsh-primitive'] === 'Button')[0]
  assert.equal(plainBtn.props['aria-pressed'], undefined)
})

test('isRealDshComponent & renderIconNode distinguish React elements (react.element / react.transitional.element / isValidElement) from valid function, forwardRef, and memo components', () => {
  for (const elemSym of [
    Symbol.for('react.element'),
    Symbol.for('react.transitional.element'),
    Symbol('custom.valid.element'),
  ]) {
    const {
      isRealDshComponent,
      renderIconNode,
      KodeIconButton,
      KodeSegmentedChoice,
      KodeEmptyState,
      h,
      expand,
    } = loadSharedPrimitives({
      useDshMocks: true,
      elementSymbol: elemSym,
      strictElementTypeGuard: true,
    })

    const fnIcon = props => h('svg', { 'data-icon': 'fn-icon', ...props })
    const forwardRefIcon = {
      $$typeof: Symbol.for('react.forward_ref'),
      render: (props, _ref) => h('svg', { 'data-icon': 'fwd-icon', ...props }),
    }
    const memoFnIcon = {
      $$typeof: Symbol.for('react.memo'),
      type: fnIcon,
      compare: null,
    }
    const memoForwardRefIcon = {
      $$typeof: Symbol.for('react.memo'),
      type: forwardRefIcon,
      compare: null,
    }

    // Valid component shapes
    assert.equal(isRealDshComponent(fnIcon), true, 'function component is recognized')
    assert.equal(isRealDshComponent(forwardRefIcon), true, 'forwardRef component is recognized')
    assert.equal(isRealDshComponent(memoFnIcon), true, 'memo(function) component is recognized')
    assert.equal(isRealDshComponent(memoForwardRefIcon), true, 'memo(forwardRef) component is recognized')

    // React elements and non-component objects must NEVER be treated as components
    const preRenderedSvg = h('svg', { 'data-icon': 'element-icon', width: 15 })
    const preRenderedComposite = h(forwardRefIcon, { size: 12 })
    assert.equal(preRenderedSvg.$$typeof, elemSym)
    assert.equal(isRealDshComponent(preRenderedSvg), false, `React element (${String(elemSym)}) must not be misidentified as component`)
    assert.equal(isRealDshComponent(preRenderedComposite), false, 'React element wrapping forwardRef must not be misidentified as component')
    assert.equal(isRealDshComponent({ $$typeof: Symbol.for('react.portal') }), false, 'React portal is not a component')
    assert.equal(isRealDshComponent({ $$typeof: Symbol.for('react.fragment') }), false, 'React fragment symbol wrapper is not a component')
    assert.equal(isRealDshComponent({ $$typeof: Symbol.for('react.context') }), false, 'React context object is not a component')
    assert.equal(isRealDshComponent({ $$typeof: Symbol.for('react.memo'), type: null }), false, 'memo wrapping invalid type is rejected')
    assert.equal(isRealDshComponent({ $$typeof: Symbol.for('react.forward_ref') }), false, 'forwardRef without render function is rejected')
    assert.equal(isRealDshComponent(null), false)
    assert.equal(isRealDshComponent(undefined), false)
    assert.equal(isRealDshComponent(false), false)
    assert.equal(isRealDshComponent('svg'), false)
    assert.equal(isRealDshComponent([preRenderedSvg]), false)

    // renderIconNode returns React elements verbatim without calling h(element, { size })
    assert.equal(renderIconNode(null, 16), null)
    assert.equal(renderIconNode(undefined, 16), null)
    assert.equal(renderIconNode(false, 16), null)
    assert.equal(renderIconNode(true, 16), null)
    assert.equal(renderIconNode(preRenderedSvg, 16), preRenderedSvg, 'renderIconNode returns pre-rendered React element as-is')
    assert.equal(renderIconNode(preRenderedComposite, 16), preRenderedComposite, 'renderIconNode preserves pre-rendered composite React element')

    // renderIconNode instantiates valid components with { size, 'aria-hidden': true }
    for (const [comp, expectedName, size] of [
      [fnIcon, 'fn-icon', 14],
      [forwardRefIcon, 'fwd-icon', 16],
      [memoFnIcon, 'fn-icon', 18],
      [memoForwardRefIcon, 'fwd-icon', 22],
    ]) {
      const rendered = expand(renderIconNode(comp, size))
      assert.equal(rendered.type, 'svg')
      assert.equal(rendered.props['data-icon'], expectedName)
      assert.equal(rendered.props.size, size)
      assert.equal(rendered.props['aria-hidden'], true)
    }

    // End-to-end integration across KodeIconButton, KodeSegmentedChoice, and KodeEmptyState (with strictElementTypeGuard active)
    const iconBtnWithEl = expand(h(KodeIconButton, { icon: preRenderedSvg, label: '关闭', size: 'xs' }))
    assert.equal(findAll(iconBtnWithEl, n => n.props?.['data-icon'] === 'element-icon').length, 1)

    const iconBtnWithFwd = expand(h(KodeIconButton, { icon: forwardRefIcon, label: '刷新', size: 'xs' }))
    assert.equal(findAll(iconBtnWithFwd, n => n.props?.['data-icon'] === 'fwd-icon')[0].props.size, 14)

    const segTree = expand(h(KodeSegmentedChoice, {
      id: 'icon-guard-seg',
      label: '视图',
      size: 'sm',
      value: 'a',
      options: [
        { value: 'a', label: '元素图标', icon: preRenderedSvg },
        { value: 'b', label: 'Memo 图标', icon: memoForwardRefIcon },
      ],
    }))
    assert.equal(findAll(segTree, n => n.props?.['data-icon'] === 'element-icon').length, 1)
    assert.equal(findAll(segTree, n => n.props?.['data-icon'] === 'fwd-icon')[0].props.size, 13)

    const emptyWithEl = expand(h(KodeEmptyState, { icon: preRenderedSvg, title: '空', compact: true }))
    assert.equal(findAll(emptyWithEl, n => n.props?.['data-icon'] === 'element-icon').length, 1)

    const emptyWithMemo = expand(h(KodeEmptyState, { icon: memoFnIcon, title: '空', compact: true }))
    assert.equal(findAll(emptyWithMemo, n => n.props?.['data-icon'] === 'fn-icon')[0].props.size, 18)
  }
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
  assert.match(tree.props.className, /\bkode-ui-filter-chips\b/)
  const pills = findAll(tree, n => n.props?.['data-dsh-primitive'] === 'Pill')
  assert.equal(pills.length, 3, 'uses upstream DSH Pill')
  assert.deepEqual(pills.map(p => p.props['aria-pressed']), [false, true, false])
  assert.deepEqual(pills.map(p => p.props['data-active']), ['false', 'true', 'false'])
  assert.equal(pills[1].props['data-tone'], 'warning')
  assert.match(pills[1].props.className, /\bkode-ui-filter-chip--warning\b/)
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
  assert.match(empty.props.className, /\bkode-ui-empty\b/)
  assert.match(empty.props.className, /\bkode-ui-empty--compact\b/)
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
  const rowTag = findAll(enhanced, n => n.props?.['data-kode-tone'] === 'success')[0]
  assert.ok(rowTag, 'renders KodeTag inside title slot with data-kode-tone')
  assert.equal(rowTag.props['data-tone'], 'success')
  const alert = findAll(enhanced, n => n.props?.role === 'alert' && /\bkode-ui-alert\b/.test(n.props?.className || ''))[0]
  assert.ok(alert, 'renders string error via KodeInlineAlert (.kode-ui-alert)')
  assert.equal(textOf(alert), '中继地址不可达')
})

test('host-settings SettingsTag delegates to KodeTag as a single flat .kode-settings-tag preserving raw data-tone, attrs, and standalone fallback', () => {
  const { SettingsTag, h, expand } = loadSharedPrimitives({ useDshMocks: true })

  // Direct child node carries .kode-settings-tag + raw data-tone="kind" with zero extra wrapper
  const defaultTag = expand(h(SettingsTag, null, '默认'))
  assert.equal(defaultTag.type, 'span')
  assert.equal(defaultTag.props['data-tone'], 'kind')
  assert.equal(defaultTag.props['data-kode-tone'], 'kind')
  assert.match(defaultTag.props.className, /\bkode-settings-tag\b/)
  assert.match(defaultTag.props.className, /\bkode-ui-tag--kind\b/)
  assert.equal(findAll(defaultTag, n => n.type === 'span').length, 1)

  // bot tone preserves raw data-tone="bot" and .kode-ui-tag--bot (never downgraded to info blue)
  const botTag = expand(h(SettingsTag, { tone: 'bot' }, '伙伴'))
  assert.equal(botTag.props['data-tone'], 'bot')
  assert.equal(botTag.props['data-kode-tone'], 'bot')
  assert.match(botTag.props.className, /\bkode-settings-tag\b/)
  assert.match(botTag.props.className, /\bkode-ui-tag--bot\b/)

  // title / role / aria-label stay on the SAME .kode-settings-tag node (direct child selectors keep matching)
  const cliTag = expand(h(SettingsTag, { tone: 'version', role: 'status', 'aria-label': 'Kode 服务版本 0.3.2', title: '/Users/dev/.kode/bots/a' }, 'kode v0.3.2'))
  assert.equal(cliTag.type, 'span')
  assert.match(cliTag.props.className, /\bkode-settings-tag\b/)
  assert.match(cliTag.props.className, /\bkode-ui-tag--mono\b/)
  assert.equal(cliTag.props['data-tone'], 'version')
  assert.equal(cliTag.props.role, 'status')
  assert.equal(cliTag.props['aria-label'], 'Kode 服务版本 0.3.2')
  assert.equal(cliTag.props.title, '/Users/dev/.kode/bots/a')
  assert.equal(findAll(cliTag, n => n.type === 'span').length, 1)

  // Deduplicates .kode-settings-tag when caller passes it in className
  const deduped = expand(h(SettingsTag, { tone: 'error', className: 'kode-settings-tag kode-update-capability' }, '失败'))
  assert.equal((deduped.props.className.match(/\bkode-settings-tag\b/g) ?? []).length, 1)
  assert.equal(deduped.props['data-tone'], 'error')

  // Standalone host-settings.js (without ui-primitives.js) falls back gracefully
  const standalone = loadSharedPrimitives({ useDshMocks: true, includeUiPrimitives: false })
  const fb = standalone.expand(standalone.h(standalone.SettingsTag, { tone: 'custom', title: '提示' }, '自定义'))
  assert.equal(fb.type, 'span')
  assert.equal(fb.props.className, 'kode-settings-tag')
  assert.equal(fb.props['data-tone'], 'custom')
  assert.equal(fb.props.title, '提示')
})

test('Headless Chrome real CSS regression: zero collision with legacy .kode-inline-alert/.kode-inline-confirm, direct-child .kode-settings-tag selectors, purple bot tone, and solid a11y fallbacks', { skip: !CHROME_PATH && 'headless Chrome unavailable' }, async () => {
  const settingsCss = readFileSync(join(agentClientDir, 'styles-settings.css'), 'utf8')
  const sceneSidebarCss = readFileSync(join(agentClientDir, 'styles-scene-sidebar.css'), 'utf8')
  const uiPrimitivesCss = readFileSync(join(agentClientDir, 'styles-ui-primitives.css'), 'utf8')
  const tagModuleCss = `
    .MLzEtG_tag{display:inline-flex;align-items:center;border-radius:999px;padding:1px 8px;font-size:11px;line-height:17px;font-weight:500;white-space:nowrap}
    .MLzEtG_tag[data-tone="info"]{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 10%,transparent);color:var(--dsw-alias-state-business-primary)}
    .MLzEtG_tag[data-tone="neutral"]{background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary)}
    .MLzEtG_tag[data-tone="outline"]{border:0.5px solid var(--dsw-alias-border-l4);color:var(--dsw-alias-label-tertiary)}
  `

  // Render real SettingsTag / KodeTag output into HTML so DOM structure matches production identically
  const { SettingsTag, KodeTag, KodeInlineAlert, KodeBanner, KodeInlineConfirm, KodeIconButton, KodeFilterChips, KodeEmptyState, KodeSegmentedChoice, h, expand } = loadSharedPrimitives({ useDshMocks: true })
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  const toHtml = node => {
    if (node == null || node === false) return ''
    if (typeof node === 'string' || typeof node === 'number') return esc(node)
    if (Array.isArray(node)) return node.map(toHtml).join('')
    const attrs = []
    for (const [k, v] of Object.entries(node.props ?? {})) {
      if (v == null || v === false || k === 'children' || k === 'key' || k === 'ref' || k.startsWith('on')) continue
      if (k === 'className') { if (v) attrs.push(`class="${esc(v)}"`); continue }
      attrs.push(v === true ? `${k}="true"` : `${k}="${esc(v)}"`)
    }
    return `<${node.type}${attrs.length ? ' ' + attrs.join(' ') : ''}>${(node.children ?? []).map(toHtml).join('')}</${node.type}>`
  }

  const homeTagHtml = toHtml(expand(h(SettingsTag, { id: 'home-direct-tag', tone: 'kind', title: '/Users/dev/.kode/bots/linyu' }, '/Users/dev/.kode/bots/linyu')))
  const cliTagHtml = toHtml(expand(h(SettingsTag, { id: 'cli-direct-tag', tone: 'success', role: 'status', 'aria-label': '已登录' }, '已登录')))
  const botSettingsTagHtml = toHtml(expand(h(SettingsTag, { id: 'settings-bot-tag', tone: 'bot' }, '伙伴')))
  const botUiTagHtml = toHtml(expand(h(KodeTag, { tone: 'bot' }, '伙伴')))
  const uiAlertHtml = toHtml(expand(h(KodeInlineAlert, { id: 'ui-alert', tone: 'warning', text: '提醒文本' })))
  const uiBannerHtml = toHtml(expand(h(KodeBanner, { id: 'ui-banner', tone: 'warning', title: '同步提示', description: '待同步' })))
  const uiConfirmHtml = toHtml(expand(h(KodeInlineConfirm, { id: 'ui-confirm', label: '确认删除？', hint: '可撤销', confirmText: '删除', danger: true })))
  const uiIconBtnHtml = toHtml(expand(h(KodeIconButton, { id: 'ui-icon-btn', icon: h('span', null, '↻'), label: '刷新', active: true })))
  const uiChipsHtml = toHtml(expand(h(KodeFilterChips, { id: 'ui-chips', label: '筛选', value: 'all', options: [{ id: 'all', label: '全部', count: 3, tone: 'info' }] })))
  const uiEmptyHtml = toHtml(expand(h(KodeEmptyState, { id: 'ui-empty', title: '暂无内容', description: '空状态' })))
  const uiSegHtml = toHtml(expand(h(KodeSegmentedChoice, { id: 'ui-seg', label: '切换', value: 'a', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] })))

  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    :root{
      --dsw-alias-bg-base:rgb(255,255,255);
      --dsw-alias-bg-layer-1:rgb(255,255,255);
      --dsw-alias-bg-layer-2:rgb(248,250,252);
      --dsw-alias-bg-module-platform:rgb(241,245,249);
      --dsw-alias-appearance-selected-border:rgb(72,78,88);
      --dsw-alias-border-l1:rgba(15,23,42,0.20);
      --dsw-alias-border-l2:rgba(15,23,42,0.12);
      --dsw-alias-border-l3:rgba(15,23,42,0.14);
      --dsw-alias-border-l4:rgba(15,23,42,0.18);
      --dsw-alias-interactive-bg-hover:rgba(15,23,42,0.06);
      --dsw-alias-label-primary:rgb(15,23,42);
      --dsw-alias-label-secondary:rgb(71,85,105);
      --dsw-alias-label-tertiary:rgb(100,116,139);
      --dsw-alias-state-business-primary:rgb(37,99,235);
      --dsw-alias-state-warn-primary:rgb(217,119,6);
      --dsw-alias-state-error-primary:rgb(220,38,38);
      --dsw-radius-xs:4px;
      --dsw-radius-sm:6px;
      --dsw-radius-md:8px;
      --kode-mem-amber:rgb(180,83,9);
      --kode-mem-amber-soft:rgba(245,158,11,0.14);
    }
    body[data-ds-dark-theme]{
      --dsw-alias-bg-base:rgb(21,21,23);
      --dsw-alias-bg-layer-1:rgb(31,32,36);
      --dsw-alias-bg-layer-2:rgb(42,43,48);
      --dsw-alias-bg-module-platform:rgb(50,52,58);
      --dsw-alias-appearance-selected-border:rgb(168,178,196);
      --dsw-alias-border-l1:rgba(255,255,255,0.20);
      --dsw-alias-border-l2:rgba(255,255,255,0.12);
      --dsw-alias-border-l3:rgba(255,255,255,0.16);
      --dsw-alias-border-l4:rgba(255,255,255,0.22);
      --dsw-alias-interactive-bg-hover:rgba(255,255,255,0.08);
      --dsw-alias-label-primary:rgb(248,250,252);
      --dsw-alias-label-secondary:rgb(203,213,225);
      --dsw-alias-label-tertiary:rgb(148,163,184);
      --dsw-alias-state-business-primary:rgb(96,165,250);
      --dsw-alias-state-warn-primary:rgb(251,191,36);
      --dsw-alias-state-error-primary:rgb(248,113,113);
      --kode-mem-amber:rgb(251,191,36);
      --kode-mem-amber-soft:rgba(251,191,36,0.16);
    }
    ${tagModuleCss}
    ${sceneSidebarCss}
    ${settingsCss}
    ${uiPrimitivesCss}
  </style></head><body>
    <!-- 1. Legacy .kode-inline-alert.kode-inline-alert-warn -->
    <div id="legacy-warn-alert" class="kode-inline-alert kode-inline-alert-warn">
      <span class="kode-inline-alert-copy"><span id="legacy-warn-icon" class="kode-inline-alert-icon">!</span><span>插件冲突提示</span></span>
    </div>

    <!-- 2. Legacy .kode-inline-confirm -->
    <div id="legacy-confirm" class="kode-inline-confirm">
      <span id="legacy-confirm-hint" class="kode-inline-confirm-hint">确认移除？</span>
      <button type="button" class="kode-inline-confirm-btn is-danger">移除</button>
    </div>

    <!-- 3. Direct-child .kode-settings-tag selectors -->
    <div class="kode-bot-start-home-box" style="width:140px">${homeTagHtml}</div>
    <div class="kode-bot-home-path" style="width:140px">${toHtml(expand(h(SettingsTag, { id: 'bot-home-direct-tag', tone: 'kind', title: '/Users/dev/.kode/bots/linyu' }, '/Users/dev/.kode/bots/linyu')))}</div>
    <div class="kode-cli-access-target"><div>Codex</div><div>desc</div>${cliTagHtml}</div>

    <!-- 4. Purple bot tone (SettingsTag + KodeTag via DSH Tag) -->
    <div>${botSettingsTagHtml}</div>
    <div id="ui-bot-tag-host">${botUiTagHtml}</div>

    <!-- 5. New .kode-ui-* primitives for a11y solid-backing verification -->
    <div id="ui-primitives-host">
      ${uiAlertHtml}
      ${uiBannerHtml}
      ${uiConfirmHtml}
      ${uiIconBtnHtml}
      ${uiChipsHtml}
      ${uiEmptyHtml}
      ${uiSegHtml}
    </div>
  </body></html>`

  const chrome = await launchHeadlessChrome({
    flags: ['--no-sandbox', '--disable-gpu', '--window-size=540,900'],
    prefix: 'kode-ui-primitives-shared-',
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
    const ev = async expression => {
      const res = await cdp('Runtime.evaluate', { expression, returnByValue: true })
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.text || JSON.stringify(res.exceptionDetails))
      return res.result.value
    }

    await cdp('Page.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 540, height: 900, deviceScaleFactor: 1, mobile: false })
    await cdp('Page.setDocumentContent', { frameId: pageTarget.id, html })

    for (const theme of ['light', 'dark']) {
      await cdp('Emulation.setEmulatedMedia', { features: [] })
      const snap = await ev(`(() => {
        document.body.toggleAttribute('data-ds-dark-theme', ${theme === 'dark'})
        document.body.offsetHeight
        const parse = str => {
          const m = /rgba?\\(([^)]+)\\)/.exec(str || '')
          if (!m) return { r: 0, g: 0, b: 0, a: 0 }
          const p = m[1].split(/[\\s,/]+/).filter(Boolean).map(Number)
          return { r: p[0], g: p[1], b: p[2], a: p.length >= 4 ? p[3] : 1 }
        }
        const warnEl = document.getElementById('legacy-warn-alert')
        const warnCs = getComputedStyle(warnEl)
        const warnIconCs = getComputedStyle(document.getElementById('legacy-warn-icon'))
        const confirmEl = document.getElementById('legacy-confirm')
        const confirmCs = getComputedStyle(confirmEl)
        const confirmHintCs = getComputedStyle(document.getElementById('legacy-confirm-hint'))
        const startHomeTag = document.getElementById('home-direct-tag')
        const botHomeTag = document.getElementById('bot-home-direct-tag')
        const cliTag = document.getElementById('cli-direct-tag')
        const settingsBotTag = document.getElementById('settings-bot-tag')
        const uiBotTag = document.querySelector('#ui-bot-tag-host .kode-ui-tag')
        return {
          legacyWarn: {
            alignItems: warnCs.alignItems,
            gap: warnCs.gap,
            color: warnCs.color,
            iconColor: warnIconCs.color,
            bg: parse(warnCs.backgroundColor),
          },
          legacyConfirm: {
            display: confirmCs.display,
            bg: parse(confirmCs.backgroundColor),
            borderTopWidth: confirmCs.borderTopWidth,
            paddingTop: confirmCs.paddingTop,
            hintFontSize: confirmHintCs.fontSize,
            hintColor: confirmHintCs.color,
          },
          directSelectors: {
            startHomeMatches: startHomeTag.matches('.kode-bot-start-home-box > .kode-settings-tag'),
            startHomeDisplay: getComputedStyle(startHomeTag).display,
            startHomeEllipsis: getComputedStyle(startHomeTag).textOverflow,
            botHomeMatches: botHomeTag.matches('.kode-bot-home-path > .kode-settings-tag'),
            cliMatches: cliTag.matches('.kode-cli-access-target > .kode-settings-tag'),
            cliGridCol: getComputedStyle(cliTag).gridColumnStart,
            wrapperCount: document.querySelectorAll('.kode-tag-wrap').length,
          },
          botTags: {
            settingsTone: settingsBotTag.getAttribute('data-tone'),
            settingsKodeTone: settingsBotTag.getAttribute('data-kode-tone'),
            settingsColor: parse(getComputedStyle(settingsBotTag).color),
            uiTone: uiBotTag.getAttribute('data-tone'),
            uiKodeTone: uiBotTag.getAttribute('data-kode-tone'),
            uiColor: parse(getComputedStyle(uiBotTag).color),
          },
        }
      })()`)

      // P1-2: legacy .kode-inline-alert.kode-inline-alert-warn is completely intact
      assert.equal(snap.legacyWarn.alignItems, 'center', `${theme}: legacy .kode-inline-alert-warn keeps align-items:center`)
      assert.equal(snap.legacyWarn.gap, '8px 12px', `${theme}: legacy .kode-inline-alert-warn keeps gap:8px 12px`)
      assert.notEqual(snap.legacyWarn.color, 'rgb(180, 35, 24)', `${theme}: legacy .kode-inline-alert-warn is not overridden to error red`)
      assert.notEqual(snap.legacyWarn.color, 'rgb(252, 165, 165)', `${theme}: legacy .kode-inline-alert-warn is not overridden to dark error red`)
      assert.equal(
        snap.legacyWarn.iconColor,
        theme === 'dark' ? 'rgb(251, 191, 36)' : 'rgb(180, 83, 9)',
        `${theme}: legacy .kode-inline-alert-warn icon keeps amber warning color`,
      )

      // P1-2: legacy .kode-inline-confirm stays inline-flex without card border/bg/padding
      assert.equal(snap.legacyConfirm.display, 'inline-flex', `${theme}: legacy .kode-inline-confirm keeps display:inline-flex`)
      assert.equal(snap.legacyConfirm.bg.a, 0, `${theme}: legacy .kode-inline-confirm keeps transparent background`)
      assert.equal(snap.legacyConfirm.borderTopWidth, '0px', `${theme}: legacy .kode-inline-confirm has no card border`)
      assert.equal(snap.legacyConfirm.paddingTop, '0px', `${theme}: legacy .kode-inline-confirm has no card padding`)
      assert.equal(snap.legacyConfirm.hintFontSize, '11px', `${theme}: legacy .kode-inline-confirm-hint keeps 11px`)

      // P1-1: zero .kode-tag-wrap and direct child selectors match cleanly
      assert.equal(snap.directSelectors.wrapperCount, 0, `${theme}: zero .kode-tag-wrap elements rendered`)
      assert.equal(snap.directSelectors.startHomeMatches, true, `${theme}: .kode-bot-start-home-box > .kode-settings-tag matches`)
      assert.equal(snap.directSelectors.startHomeDisplay, 'block', `${theme}: .kode-bot-start-home-box > .kode-settings-tag receives block truncation rule`)
      assert.equal(snap.directSelectors.startHomeEllipsis, 'ellipsis', `${theme}: .kode-bot-start-home-box > .kode-settings-tag truncates cleanly`)
      assert.equal(snap.directSelectors.botHomeMatches, true, `${theme}: .kode-bot-home-path > .kode-settings-tag matches`)
      assert.equal(snap.directSelectors.cliMatches, true, `${theme}: .kode-cli-access-target > .kode-settings-tag matches`)
      assert.equal(snap.directSelectors.cliGridCol, '2', `${theme}: narrow @media .kode-cli-access-target > .kode-settings-tag pins grid-column:2`)

      // P2-1: bot tone stays purple (NOT blue!) and preserves data-kode-tone="bot" for both SettingsTag and KodeTag
      assert.equal(snap.botTags.settingsTone, 'bot', `${theme}: SettingsTag tone="bot" preserves data-tone="bot"`)
      assert.equal(snap.botTags.settingsKodeTone, 'bot', `${theme}: SettingsTag tone="bot" preserves data-kode-tone="bot"`)
      assert.equal(snap.botTags.uiTone, 'info', `${theme}: KodeTag tone="bot" maps data-tone="info"`)
      assert.equal(snap.botTags.uiKodeTone, 'bot', `${theme}: KodeTag tone="bot" preserves data-kode-tone="bot" in real DOM`)
      for (const [kind, rgb] of [['SettingsTag', snap.botTags.settingsColor], ['KodeTag', snap.botTags.uiColor]]) {
        assert.ok(rgb.b > rgb.g && rgb.r > rgb.g, `${theme} ${kind} bot tone is purple (r=${rgb.r}, g=${rgb.g}, b=${rgb.b}), not blue`)
      }

      // P2-2: prefers-reduced-transparency & prefers-contrast enforce 100% solid opaque fill + 1px solid border on all .kode-ui-* primitives
      for (const feature of [
        { name: 'prefers-reduced-transparency', value: 'reduce' },
        { name: 'prefers-contrast', value: 'more' },
      ]) {
        await cdp('Emulation.setEmulatedMedia', { features: [feature] })
        const a11y = await ev(`(() => {
          document.body.offsetHeight
          const parse = str => {
            const srgb = /color\\(srgb\\s+([^\\s/)]+)\\s+([^\\s/)]+)\\s+([^\\s/)]+)(?:\\s*\\/\\s*([^\\s)]+))?\\)/.exec(str || '')
            if (srgb) return { a: srgb[4] === undefined ? 1 : +srgb[4] }
            const m = /rgba?\\(([^)]+)\\)/.exec(str || '')
            if (!m) return { a: 0 }
            const p = m[1].split(/[\\s,/]+/).filter(Boolean).map(Number)
            return { a: p.length >= 4 ? p[3] : 1 }
          }
          const selectors = [
            ['tag', '#ui-bot-tag-host .kode-ui-tag'],
            ['alert', '#ui-alert'],
            ['banner', '#ui-banner'],
            ['confirm', '#ui-confirm'],
            ['iconBtn', '#ui-icon-btn'],
            ['filterChip', '#ui-chips .kode-ui-filter-chip'],
            ['empty', '#ui-empty'],
            ['segmented', '#ui-seg'],
          ]
          return Object.fromEntries(selectors.map(([k, sel]) => {
            const el = document.querySelector(sel)
            const cs = getComputedStyle(el)
            return [k, { bg: cs.backgroundColor, bgAlpha: parse(cs.backgroundColor).a, borderW: cs.borderTopWidth, borderStyle: cs.borderTopStyle }]
          }))
        })()`)
        for (const [key, res] of Object.entries(a11y)) {
          assert.ok(res.bgAlpha >= 0.99, `${theme}/${feature.name} .kode-ui-${key} must be 100% solid opaque (got ${res.bg})`)
          assert.equal(res.borderW, '1px', `${theme}/${feature.name} .kode-ui-${key} must have 1px --kode-a11y-border`)
          assert.equal(res.borderStyle, 'solid', `${theme}/${feature.name} .kode-ui-${key} must have solid border`)
        }
      }
    }
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})
