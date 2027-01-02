import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { inflateSync } from 'node:zlib'
import { readAgentClientSource } from '../scripts/build-agent-client.js'
import { readSection } from '../scripts/client-section.js'
import { launchHeadlessChrome, resolveChrome } from './headless-chrome.js'

const CHROME_PATH = resolveChrome()
const kodeT = (key, params) => (params ? key.replace(/\{(\w+)\}/g, (m, n) => (n in params ? String(params[n]) : m)) : key)

function createStatefulRenderer() {
  const hooks = new Map()
  const effects = []
  const cleanups = new Map()
  let currentId = 'root'
  let cursor = 0
  const react = {
    Fragment: Symbol.for('react.fragment'),
    createElement: (type, props, ...children) => ({
      type,
      props: props ?? {},
      children: children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false),
    }),
    useState: initial => {
      const slot = hooks.get(currentId)
      const i = cursor++
      if (!(i in slot)) slot[i] = typeof initial === 'function' ? initial() : initial
      return [slot[i], next => { slot[i] = typeof next === 'function' ? next(slot[i]) : next }]
    },
    useRef: value => {
      const slot = hooks.get(currentId)
      const i = cursor++
      if (!(i in slot)) slot[i] = { current: value }
      return slot[i]
    },
    useEffect: (fn, deps) => {
      const slot = hooks.get(currentId)
      const key = `${currentId}:${cursor}`
      const i = cursor++
      const prev = slot[i]
      if (!prev || !deps || deps.some((v, idx) => !Object.is(v, prev[idx]))) {
        slot[i] = deps ?? []
        effects.push(() => {
          cleanups.get(key)?.()
          const dispose = fn()
          if (typeof dispose === 'function') cleanups.set(key, dispose)
          else cleanups.delete(key)
        })
      }
    },
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useId: () => 'del-prim-id',
    useSyncExternalStore: (_sub, get) => get(),
  }
  const h = (type, props, ...children) => react.createElement(type, props, ...children)
  const expand = (node, path = 'root') => {
    if (node == null || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return node.map((item, idx) => expand(item, `${path}.${idx}`)).filter(item => item != null)
    if (node.type === react.Fragment) return (node.children ?? []).map((item, idx) => expand(item, `${path}.f${idx}`)).filter(item => item != null)
    if (typeof node.type === 'function') {
      const key = `${path}:${node.type.name || 'fn'}:${node.props?.key ?? ''}`
      if (!hooks.has(key)) hooks.set(key, [])
      const prevId = currentId
      const prevCursor = cursor
      currentId = key
      cursor = 0
      try {
        const ch = node.children?.length === 1 ? node.children[0] : (node.children?.length ? node.children : undefined)
        const out = node.type({ ...(node.props ?? {}), ...(ch !== undefined ? { children: ch } : {}) })
        return expand(out, key)
      } finally {
        currentId = prevId
        cursor = prevCursor
      }
    }
    return {
      ...node,
      children: (node.children ?? []).flatMap((child, idx) => {
        const res = expand(child, `${path}.${idx}`)
        return Array.isArray(res) ? res : (res != null ? [res] : [])
      }),
    }
  }
  const render = (component, props = {}) => {
    const tree = expand(h(component, props), 'root')
    for (const run of effects.splice(0)) run()
    return tree
  }
  return { react, h, render }
}

function findAll(node, pred, out = []) {
  if (node == null || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) findAll(item, pred, out)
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

function loadDelegationWithPrimitives({ profiles, modelsByProfile, bots = [], botsLoaded = true, integrationData, onIntegrationUpdate, rolesDoc, onRolesFetch } = {}) {
  const { react, h, render } = createStatefulRenderer()
  const docListeners = new Map()
  const mockIcon = name => function MockIcon(props) {
    return h('svg', { 'data-icon': name, width: props.size ?? 16, height: props.size ?? 16, className: props.className, 'aria-hidden': true })
  }
  const DshTag = function Tag({ tone = 'outline', className, children }) {
    return h('span', { 'data-dsh-primitive': 'Tag', 'data-tone': tone, className: `MLzEtG_tag${className ? ` ${className}` : ''}` }, children)
  }
  const DshSegmentedControl = function SegmentedControl({ id, label, value, options, disabled, className, onChange }) {
    const selectedIndex = Math.max(0, (options ?? []).findIndex(opt => opt.value === value))
    return h('div', {
      'data-dsh-primitive': 'SegmentedControl',
      id,
      role: 'tablist',
      'aria-label': label,
      'data-value': value,
      'data-disabled': disabled ? 'true' : undefined,
      className: `SJ55Ya_control${className ? ` ${className}` : ''}`,
      style: { '--dsh-segment-count': String((options ?? []).length), '--dsh-segment-index': String(selectedIndex) },
    },
    h('span', { className: 'SJ55Ya_indicator', 'aria-hidden': true }),
    ...(options ?? []).map(opt => h('button', {
      key: opt.value,
      id: `${id}-${opt.value}`,
      type: 'button',
      role: 'tab',
      className: 'SJ55Ya_tab',
      'aria-selected': opt.value === value,
      'aria-controls': `${id}-${opt.value}-panel`,
      disabled: Boolean(disabled || opt.disabled),
      title: opt.title,
      onClick: () => { if (opt.value !== value) onChange?.(opt.value) },
    }, opt.label)))
  }
  const DshButton = function Button({ variant = 'ghost', size = 'md', icon, className, children, ...rest }) {
    const vCls = variant === 'primary' ? 'D8qCfW_primary' : (variant === 'outline' ? 'D8qCfW_outline' : 'D8qCfW_ghost')
    return h('button', {
      'data-dsh-primitive': 'Button',
      'data-variant': variant,
      'data-btn-size': size,
      className: `D8qCfW_button ${vCls}${size === 'sm' ? ' D8qCfW_sm' : ''}${className ? ` ${className}` : ''}`,
      ...rest,
    }, icon, children)
  }
  const DshPill = function Pill({ active = false, className, children, onClick, ...rest }) {
    return h('button', {
      type: 'button',
      'data-dsh-primitive': 'Pill',
      'data-active': active ? 'true' : 'false',
      className: `yWcH_q_pill${active ? ' yWcH_q_active' : ''}${className ? ` ${className}` : ''}`,
      onClick,
      ...rest,
    }, children)
  }
  const DshInput = function Input({ icon, className, ref, ...rest }) {
    return h('span', { 'data-dsh-primitive': 'Input', className: `Jva7sa_wrap${className ? ` ${className}` : ''}` },
      icon != null && h('span', { className: 'Jva7sa_icon', 'aria-hidden': true }, icon),
      h('input', { ref, className: 'Jva7sa_input', ...rest }))
  }
  const DshSwitch = function Switch({ checked, disabled, label, className, onChange }) {
    return h('button', {
      type: 'button',
      role: 'switch',
      'aria-checked': Boolean(checked),
      'aria-label': label,
      disabled: Boolean(disabled),
      className: `ExgUHG_switch${className ? ` ${className}` : ''}`,
      onClick: () => (!disabled ? onChange?.(!checked) : undefined),
    }, h('span', { className: 'ExgUHG_thumb' }))
  }
  const DshMenu = function Menu({ anchor }) {
    return h('div', { className: 'Menu_root', 'data-dsh-primitive': 'Menu' }, anchor)
  }
  const DshTooltip = function Tooltip({ children }) { return children }

  const profileList = profiles ?? [
    { id: 'builtin-codex', name: 'Codex', type: 'codex', defaultModel: 'gpt-5.3-codex' },
    { id: 'builtin-claude', name: 'Claude Code', type: 'claude', defaultModel: 'claude-sonnet-4-6' },
  ]
  const defaultModels = {
    'builtin-codex': [
      {
        id: 'gpt-5.3-codex',
        name: 'gpt-5.3-codex',
        contextWindow: 400000,
        reasoningEfforts: [{ id: 'low', name: 'low' }, { id: 'medium', name: 'medium' }, { id: 'high', name: 'high' }],
        fastCapability: { defaultEnabled: false },
        modelConfigOptions: [
          { id: 'context', name: '上下文窗口', defaultValue: '200k', options: [{ value: '200k', name: '200K' }, { value: '400k', name: '400K' }] },
        ],
      },
      { id: 'gpt-5.3-mini', name: 'gpt-5.3-mini', contextWindow: 128000, reasoningEfforts: [] },
    ],
    'builtin-claude': [
      { id: 'claude-sonnet-4-6', name: 'claude-sonnet-4-6', contextWindow: 200000, reasoningEfforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }], fastCapability: { defaultEnabled: true } },
    ],
  }
  const dirCache = new Map()
  const directory = (_session, _host, _config, profileId) => {
    const key = String(profileId ?? '')
    if (!dirCache.has(key)) {
      dirCache.set(key, {
        subscribe: () => () => {},
        getSnapshot: () => ({
          data: {
            profiles: profileList,
            models: (modelsByProfile ?? defaultModels)[profileId] ?? [],
          },
        }),
        load: async () => {},
      })
    }
    return dirCache.get(key)
  }
  const document = {
    addEventListener(name, fn) {
      if (!docListeners.has(name)) docListeners.set(name, new Set())
      docListeners.get(name).add(fn)
    },
    removeEventListener(name, fn) {
      docListeners.get(name)?.delete(fn)
    },
    dispatch(name, event) {
      for (const fn of [...(docListeners.get(name) ?? [])]) fn(event)
    },
  }
  const kodeDshPrimitives = Object.freeze({
    Tag: DshTag,
    SegmentedControl: DshSegmentedControl,
    Pill: DshPill,
    Input: DshInput,
    Switch: DshSwitch,
  })
  const scope = {
    React: react,
    h,
    useState: react.useState,
    useEffect: react.useEffect,
    useRef: react.useRef,
    useMemo: react.useMemo,
    useCallback: react.useCallback,
    useSyncExternalStore: react.useSyncExternalStore,
    AbortController,
    crypto,
    document,
    kodeT,
    kodeDshPrimitives,
    Tag: DshTag,
    SegmentedControl: DshSegmentedControl,
    Pill: DshPill,
    Button: DshButton,
    Tooltip: DshTooltip,
    Input: DshInput,
    Switch: DshSwitch,
    Menu: DshMenu,
    directory,
    parseHostJson: res => res.json(),
    fetchHost: async (path, options) => {
      if (onRolesFetch) return onRolesFetch(path, options)
      if (path === '/api/kode/delegation-roles/audit') return Response.json({ issues: [] })
      if (path === '/api/kode/delegation-roles') return Response.json(rolesDoc ?? { revision: 1, roles: [] })
      return Response.json({})
    },
    useBotsData: () => (botsLoaded ? { bots } : null),
    useIntegrationSettings: () => ({
      data: integrationData ?? {
        settings: { delegation_auto_scope: 'partners', delegation_trigger_prompt: 'Default prompt' },
        delegationTrigger: { defaultPrompt: 'Default prompt' },
      },
      busy: false,
      error: integrationData?.__error ?? '',
      recoveryNeeded: false,
      update: payload => onIntegrationUpdate?.(payload),
    }),
    SettingsTag: ({ tone = 'kind', className, children, ...props }) => h(scope.__KodeTag ?? 'span', { tone, className: className ? `kode-settings-tag ${className}` : 'kode-settings-tag', ...props }, children),
    SettingsTitle: ({ icon, note, children }) => h('div', { className: 'kode-settings-group-head' }, h('h3', { className: 'kode-settings-group-title' }, icon && h(icon, { size: 16 }), children), note && h('p', { className: 'kode-config-note' }, note)),
    SkeletonRows: ({ label }) => h('div', { className: 'kode-skeleton', 'aria-label': label }),
    SessionRuleSettings: ({ title }) => h('div', { className: 'kode-session-naming' }, h('strong', null, title)),
    ServiceRecoveryLink: () => h('span', { className: 'kode-recovery-link' }, 'Recovery'),
    SettingsAddButton: ({ children, disabled, onClick }) => h(DshButton, { variant: 'outline', className: 'kode-agent-add', disabled, onClick }, children),
    AgentAvatar: ({ profile, size }) => h('span', { className: 'mock-agent-avatar', 'data-size': size }, profile?.name?.slice(0, 2) || 'AG'),
    BotAvatar: ({ bot, size }) => h('span', { className: 'mock-bot-avatar', 'data-size': size }, bot?.name?.slice(0, 2) || 'BT'),
    IconWarningOutlineRegular: mockIcon('warning'),
    IconInfoOutlineRegular: mockIcon('info'),
    IconCheckCircleOutlineRegular: mockIcon('check-circle'),
    IconCheckOutlineRegular: mockIcon('check'),
    IconLoadingOutlineRegular: mockIcon('loading'),
    IconSearchOutlineRegular: mockIcon('search'),
    IconCloseOutlineRegular: mockIcon('close'),
    IconChevronDownOutlineRegular: mockIcon('chevron-down'),
    IconChevronRightOutlineRegular: mockIcon('chevron-right'),
    IconSettingsOutlineRegular: mockIcon('settings'),
    IconSparkleRegular: mockIcon('sparkle'),
    IconHubOutlineRegular: mockIcon('hub'),
    IconChecklistOutlineRegular: mockIcon('checklist'),
    IconPlusOutlineRegular: mockIcon('plus'),
  }
  const source = [
    readSection('ui-primitives.js'),
    readSection('agent-controls.js'),
    readSection('delegation-settings.js'),
    'return { DelegationRoleEditor, DelegationRolesEditorList, DelegationRoleFilterBar, DelegationTriggerSettings, DelegationSettingsBody, KodeTag, KodeSegmentedChoice, KodeInlineAlert, KodeBanner, KodeInlineConfirm, KodeFilterChips, KodeEmptyState }',
  ].join('\n')
  const keys = Object.keys(scope)
  const exports = new Function(...keys, source)(...keys.map(k => scope[k]))
  return { ...exports, render, h, document, profiles: profileList }
}

const settle = () => new Promise(resolve => setImmediate(resolve))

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

function sampleRectRgbSpread(img, rect, dpr = 2) {
  const x0 = Math.max(0, Math.floor(rect.left * dpr))
  const x1 = Math.min(img.width - 1, Math.ceil(rect.right * dpr))
  const y0 = Math.max(0, Math.floor(rect.top * dpr))
  const y1 = Math.min(img.height - 1, Math.ceil(rect.bottom * dpr))
  let minR = 255, maxR = 0, minG = 255, maxG = 0, minB = 255, maxB = 0
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const idx = (y * img.width + x) * img.bpp
      const r = img.data[idx], g = img.data[idx + 1], b = img.data[idx + 2]
      if (r < minR) minR = r; if (r > maxR) maxR = r
      if (g < minG) minG = g; if (g > maxG) maxG = g
      if (b < minB) minB = b; if (b > maxB) maxB = b
    }
  }
  return { deltaR: maxR - minR, deltaG: maxG - minG, deltaB: maxB - minB, minR, maxR }
}

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const voidTags = new Set(['input', 'img', 'br', 'hr'])
function toHtml(node) {
  if (node == null || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return esc(node)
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

test('DelegationRoleEditor adopts KodeSegmentedChoice, Input, KodeTextarea, KodeSearchInput, KodeTag, KodeBanner, KodeInlineConfirm & KodeEmptyState with zero payload/keyboard regressions', () => {
  const bots = [
    { id: 'bot_self', name: '当前伙伴', backend_key: 'codex', agent: 'Codex', model: 'gpt-5.3-codex' },
    { id: 'bot_design', name: '小艺（设计）', backend_key: 'claude', agent: 'Claude Code', model: 'claude-sonnet-4-6', workspaces: ['/srv/kode'], skills: ['ui-audit'] },
    { id: 'bot_review', name: '深思（审查）', backend_key: 'codex', agent: 'Codex', model: 'gpt-5.3-codex' },
  ]
  const env = loadDelegationWithPrimitives({ bots })
  const writes = []
  const removed = []
  const role = {
    id: 'r-arch',
    name: '架构重构',
    description: '复杂代码重构与评审',
    targetKind: 'agent',
    profileId: 'builtin-codex',
    model: 'gpt-5.3-codex',
    reasoningEffort: 'high',
    fast: true,
    modelConfig: { context: '400k' },
    maxDepth: 2,
    maxChildren: 4,
    enabled: true,
  }
  const props = {
    profiles: env.profiles,
    bots,
    botsLoaded: true,
    currentBotId: 'bot_self',
    role,
    isNew: false,
    onSave: payload => writes.push(structuredClone(payload)),
    onRemove: item => removed.push(item.id),
    onCancel: () => {},
  }
  let tree = env.render(env.DelegationRoleEditor, props)

  // 1. DSH Input & KodeTextarea replace bare inputs/textarea
  const dshInputs = findAll(tree, n => n.props?.['data-dsh-primitive'] === 'Input')
  assert.equal(dshInputs.length, 3, 'name, maxDepth, and maxChildren all render via upstream DSH Input')
  const nameInput = findAll(tree, n => n.type === 'input' && n.props['aria-label'] === '职责名称')[0]
  assert.ok(nameInput && nameInput.props.className.includes('Jva7sa_input'))
  const descArea = findAll(tree, n => n.type === 'textarea' && n.props['aria-label'] === '职责描述')[0]
  assert.ok(descArea && descArea.props.className.includes('kode-textarea'))

  // 2. KodeTag renders badges (.kode-ui-tag) with data-kode-tone
  const uiTags = findAll(tree, n => String(n.props?.className ?? '').includes('kode-ui-tag'))
  assert.ok(uiTags.length >= 4, 'editor renders shared KodeTag badges')
  assert.ok(uiTags.some(t => t.props['data-kode-tone'] === 'version' && textOf(t) === 'id: r-arch'))

  // 3. Target kind and reasoning effort use KodeSegmentedChoice -> upstream SegmentedControl + sr-only tabpanel
  const segControls = findAll(tree, n => n.props?.['data-dsh-primitive'] === 'SegmentedControl')
  assert.equal(segControls.length, 2, 'targetKind and reasoningEffort both use KodeSegmentedChoice')
  const targetTabs = findAll(segControls[0], n => n.props?.role === 'tab')
  assert.deepEqual(targetTabs.map(textOf), ['Agent / 模型', '伙伴'])
  assert.equal(targetTabs[0].props['aria-selected'], true)
  const effortTabs = findAll(segControls[1], n => n.props?.role === 'tab')
  assert.deepEqual(effortTabs.map(textOf), ['默认', 'low', 'medium', 'high'])
  assert.equal(effortTabs[3].props['aria-selected'], true)
  const tabpanels = findAll(tree, n => n.props?.role === 'tabpanel' && n.props?.className === 'kode-sr-only')
  assert.equal(tabpanels.length, 2, 'each KodeSegmentedChoice pairs an sr-only tabpanel')

  // 4. Inline delete confirmation uses KodeInlineConfirm (danger + Escape cancel + confirm callback)
  const deleteBtn = findAll(tree, n => n.type === 'button' && textOf(n) === '删除')[0]
  assert.ok(deleteBtn)
  deleteBtn.props.onClick()
  tree = env.render(env.DelegationRoleEditor, props)
  const confirmEl = findAll(tree, n => String(n.props?.className ?? '').includes('kode-ui-confirm'))[0]
  assert.ok(confirmEl, 'clicking 删除 opens KodeInlineConfirm')
  assert.equal(confirmEl.props['data-danger'], 'true')
  assert.equal(confirmEl.props['data-compact'], 'true')
  // Escape cancels confirmation without calling onRemove
  confirmEl.props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} })
  tree = env.render(env.DelegationRoleEditor, props)
  assert.equal(findAll(tree, n => String(n.props?.className ?? '').includes('kode-ui-confirm')).length, 0)
  // Reopen and confirm delete
  findAll(tree, n => n.type === 'button' && textOf(n) === '删除')[0].props.onClick()
  tree = env.render(env.DelegationRoleEditor, props)
  const okBtn = findAll(tree, n => String(n.props?.className ?? '').includes('kode-ui-confirm-ok'))[0]
  okBtn.props.onClick()
  assert.deepEqual(removed, ['r-arch'])

  // 5. Model popover uses KodeSearchInput (size="sm") + KodeEmptyState when filtered to 0 + keyboard nav
  const modelTrigger = findAll(tree, n => n.type === 'button' && n.props['aria-label'] === '模型')[0]
  modelTrigger.props.onClick()
  tree = env.render(env.DelegationRoleEditor, props)
  assert.equal(tree.props['data-popover-open'], 'model', 'editor marks data-popover-open for stacking elevation')
  const modelSearchWrap = findAll(tree, n => String(n.props?.className ?? '').includes('kode-search-input'))[0]
  assert.ok(modelSearchWrap && modelSearchWrap.props['data-size'] === 'sm', 'popover search uses compact KodeSearchInput(size="sm")')
  const modelSearchInput = findAll(modelSearchWrap, n => n.type === 'input')[0]
  assert.equal(modelSearchInput.props['aria-activedescendant'], 'kode-del-r-arch-model-opt-1')
  modelSearchInput.props.onChange({ target: { value: 'no-such-model-xyz' } })
  tree = env.render(env.DelegationRoleEditor, props)
  const popoverEmpty = findAll(tree, n => String(n.props?.className ?? '').includes('kode-ui-empty'))[0]
  assert.ok(popoverEmpty && textOf(popoverEmpty).includes('未找到匹配的模型'), 'popover uses KodeEmptyState when search matches nothing')
  // Clear button resets search
  const clearBtn = findAll(tree, n => String(n.props?.className ?? '').includes('kode-search-clear'))[0]
  assert.ok(clearBtn)
  clearBtn.props.onClick()
  tree = env.render(env.DelegationRoleEditor, props)
  assert.ok(findAll(tree, n => n.props?.role === 'option').length >= 3)
  // Escape closes popover
  env.document.dispatch('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} })
  tree = env.render(env.DelegationRoleEditor, props)
  assert.equal(tree.props['data-popover-open'], undefined)

  // 6. Save agent payload parity (zero fallback)
  findAll(tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  assert.deepEqual(writes[0], {
    id: 'r-arch',
    enabled: true,
    name: '架构重构',
    description: '复杂代码重构与评审',
    targetKind: 'agent',
    profileId: 'builtin-codex',
    model: 'gpt-5.3-codex',
    reasoningEffort: 'high',
    fast: true,
    modelConfig: { context: '400k' },
    maxDepth: 2,
    maxChildren: 4,
  })

  // 7. Switch to Partner via KodeSegmentedChoice, pick bot via keyboard Enter, verify KodeBanner for self-loop & clean bot payload
  const targetSeg = findAll(tree, n => n.props?.['data-dsh-primitive'] === 'SegmentedControl')[0]
  findAll(targetSeg, n => n.props?.role === 'tab')[1].props.onClick()
  tree = env.render(env.DelegationRoleEditor, props)
  assert.equal(tree.props['data-target-kind'], 'bot')

  const botTrigger = findAll(tree, n => n.type === 'button' && n.props['aria-label'] === '选择伙伴')[0]
  botTrigger.props.onClick()
  tree = env.render(env.DelegationRoleEditor, props)
  const botSearch = findAll(tree, n => n.type === 'input' && n.props['aria-label'] === '搜索伙伴')[0]
  // Initial active option skips disabled bot_self (index 0) -> lands on index 1 (bot_design)
  assert.equal(botSearch.props['aria-activedescendant'], 'kode-del-r-arch-bot-opt-1')
  botSearch.props.onKeyDown({ key: 'ArrowDown', preventDefault() {} })
  tree = env.render(env.DelegationRoleEditor, props)
  assert.equal(findAll(tree, n => n.type === 'input' && n.props['aria-label'] === '搜索伙伴')[0].props['aria-activedescendant'], 'kode-del-r-arch-bot-opt-2')
  findAll(tree, n => n.type === 'input' && n.props['aria-label'] === '搜索伙伴')[0].props.onKeyDown({ key: 'Enter', preventDefault() {} })
  tree = env.render(env.DelegationRoleEditor, props)
  // Switch delivery mode to main -> omits maxChildren
  findAll(tree, n => n.type === 'button' && n.props['data-mode'] === 'main')[0].props.onClick()
  tree = env.render(env.DelegationRoleEditor, props)
  findAll(tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} })
  assert.deepEqual(writes[1], {
    id: 'r-arch',
    enabled: true,
    name: '架构重构',
    description: '复杂代码重构与评审',
    targetKind: 'bot',
    botId: 'bot_review',
    botSessionMode: 'main',
    maxDepth: 2,
  })

  // 8. Deleted partner uses KodeBanner(tone="danger", role="alert")
  const deadEnv = loadDelegationWithPrimitives({ bots })
  const deadTree = deadEnv.render(deadEnv.DelegationRoleEditor, {
    profiles: deadEnv.profiles,
    bots,
    botsLoaded: true,
    role: { id: 'r-dead', name: '审计', description: '安全审计', targetKind: 'bot', botId: 'bot_gone', botSessionMode: 'child', enabled: true },
    onSave: () => {},
    onCancel: () => {},
  })
  const dangerBanner = findAll(deadTree, n => String(n.props?.className ?? '').includes('kode-ui-banner--danger'))[0]
  assert.ok(dangerBanner && dangerBanner.props.role === 'alert' && textOf(dangerBanner).includes('ERR_BOT_UNAVAILABLE'))
  assert.ok(findAll(dangerBanner, n => n.type === 'button' && textOf(n) === '重选伙伴').length === 1)
  assert.ok(findAll(dangerBanner, n => n.type === 'button' && textOf(n) === '改用 Agent / 模型').length === 1)
})

test('DelegationTriggerSettings, DelegationRolesEditorList & DelegationSettingsBody adopt KodeSegmentedChoice, KodeFilterChips, KodeInlineAlert, KodeEmptyState & KodeTag', async () => {
  const updates = []
  const bots = [
    { id: 'bot_design', name: '小艺（设计）', backend_key: 'claude', agent: 'Claude Code', model: 'claude-sonnet-4-6' },
  ]
  const env = loadDelegationWithPrimitives({
    bots,
    integrationData: {
      settings: { delegation_auto_scope: 'partners', delegation_trigger_prompt: 'Rule' },
      delegationTrigger: { defaultPrompt: 'Rule' },
      __error: '读取失败',
    },
    onIntegrationUpdate: payload => updates.push(payload),
  })

  // 1. DelegationTriggerSettings uses KodeSegmentedChoice + KodeInlineAlert
  const trigTree = env.render(env.DelegationTriggerSettings, { embedded: true })
  const scopeSeg = findAll(trigTree, n => n.props?.['data-dsh-primitive'] === 'SegmentedControl')[0]
  assert.ok(scopeSeg && scopeSeg.props.id === 'kode-del-auto-scope')
  const scopeTabs = findAll(scopeSeg, n => n.props?.role === 'tab')
  assert.deepEqual(scopeTabs.map(textOf), ['仅伙伴', '仅显式触发', '全部顶层会话'])
  scopeTabs[1].props.onClick()
  assert.deepEqual(updates, [{ action: 'configure', settings: { delegation_auto_scope: 'explicit' } }])
  const trigAlert = findAll(trigTree, n => String(n.props?.className ?? '').includes('kode-ui-alert--error'))[0]
  assert.ok(trigAlert && textOf(trigAlert) === '读取失败')

  // 2. DelegationRolesEditorList uses KodeFilterChips (Pill) + KodeEmptyState with 重置筛选 + KodeTag
  const roleList = [
    { id: 'r-agent', name: '架构实现', description: '重构', profileId: 'builtin-codex', model: 'gpt-5.3-codex', enabled: true },
    { id: 'r-dead', name: '旧审计', description: '审计', targetKind: 'bot', botId: 'bot_deleted', botName: '旧安全官', botSessionMode: 'child', enabled: true },
  ]
  const listProps = { roles: roleList, profiles: env.profiles, profilesLoaded: true, bots, botsLoaded: true, onChange: () => {} }
  let listTree = env.render(env.DelegationRolesEditorList, listProps)
  const filterGroup = findAll(listTree, n => String(n.props?.className ?? '').includes('kode-ui-filter-chips'))[0]
  assert.ok(filterGroup && filterGroup.props.role === 'group')
  const pills = findAll(filterGroup, n => n.props?.['data-dsh-primitive'] === 'Pill')
  assert.deepEqual(pills.map(p => p.props['data-chip-id']), ['all', 'bot', 'agent', 'issue'])
  assert.equal(pills[3].props['data-tone'], 'danger', 'issue chip highlights danger tone when issue count > 0')
  assert.ok(findAll(listTree, n => String(n.props?.className ?? '').includes('kode-ui-tag')).length >= 4)

  // Empty filter state renders KodeEmptyState + working 重置筛选 button
  const emptyListEnv = loadDelegationWithPrimitives({ bots })
  let emptyListTree = emptyListEnv.render(emptyListEnv.DelegationRolesEditorList, {
    roles: [roleList[0]],
    profiles: emptyListEnv.profiles,
    profilesLoaded: true,
    bots,
    botsLoaded: true,
    onChange: () => {},
  })
  findAll(emptyListTree, n => n.props?.['data-chip-id'] === 'bot')[0].props.onClick()
  emptyListTree = emptyListEnv.render(emptyListEnv.DelegationRolesEditorList, {
    roles: [roleList[0]],
    profiles: emptyListEnv.profiles,
    profilesLoaded: true,
    bots,
    botsLoaded: true,
    onChange: () => {},
  })
  const emptyBlock = findAll(emptyListTree, n => String(n.props?.className ?? '').includes('kode-ui-empty'))[0]
  assert.ok(emptyBlock && textOf(emptyBlock).includes('当前筛选条件下暂无职责'))
  const resetBtn = findAll(emptyBlock, n => n.type === 'button' && textOf(n) === '重置筛选')[0]
  assert.ok(resetBtn)
  resetBtn.props.onClick()
  emptyListTree = emptyListEnv.render(emptyListEnv.DelegationRolesEditorList, {
    roles: [roleList[0]],
    profiles: emptyListEnv.profiles,
    profilesLoaded: true,
    bots,
    botsLoaded: true,
    onChange: () => {},
  })
  assert.equal(findAll(emptyListTree, n => n.type === 'li' && n.props?.className === 'kode-agent-row').length, 1)

  // 3. DelegationSettingsBody 409 stale conflict renders KodeInlineAlert(tone="warning") with inline 重新加载 action
  let calls = 0
  const staleEnv = loadDelegationWithPrimitives({
    bots,
    onRolesFetch: async (path, options) => {
      if (path === '/api/kode/delegation-roles/audit') return Response.json({ issues: [] })
      if (options?.method === 'POST') return Response.json({ error: 'revision conflict' }, { status: 409 })
      calls += 1
      return Response.json({ revision: calls, roles: [roleList[0]] })
    },
  })
  staleEnv.render(staleEnv.DelegationSettingsBody)
  await settle()
  let bodyTree = staleEnv.render(staleEnv.DelegationSettingsBody)
  const sw = findAll(bodyTree, n => n.props?.role === 'switch')[0]
  await sw.props.onClick()
  await settle()
  bodyTree = staleEnv.render(staleEnv.DelegationSettingsBody)
  const staleAlert = findAll(bodyTree, n => String(n.props?.className ?? '').includes('kode-ui-alert--warning'))[0]
  assert.ok(staleAlert && textOf(staleAlert).includes('重新加载'))
  assert.ok(findAll(staleAlert, n => n.type === 'button' && textOf(n) === '重新加载').length === 1)
})

test('Headless Chrome: delegation primitives keep zero glass flicker, zero layout push, zero popover clipping/stacking inversion, unified heights & focus rings across light and dark themes', { skip: !CHROME_PATH }, async () => {
  const stylesSettingsCss = readFileSync(new URL('../src/agent-client/styles-settings.css', import.meta.url), 'utf8')
  assert.doesNotMatch(stylesSettingsCss, /^\.kode-ui-[a-z-]+\s*\{/m, 'styles-settings.css must never redefine .kode-ui-* base classes')
  assert.match(stylesSettingsCss, /\.kode-del-select-trigger:focus-visible/)
  assert.match(stylesSettingsCss, /\.kode-del-mode-card:focus-visible/)
  assert.match(stylesSettingsCss, /\.kode-del-gov-details>summary:focus-visible/)

  const built = await readAgentClientSource()
  const compiledCss = [
    extractTemplateLiteralAt(built, '.kode-preview .kode-preview-glass{'),
    extractTemplateLiteralAt(built, '.kode-bot-settings-topbar{'),
  ].join('\n')

  const bots = [
    { id: 'bot_design', name: '小艺（设计）', backend_key: 'claude', agent: 'Claude Code', model: 'claude-sonnet-4-6', workspaces: ['/srv/kode'], skills: ['ui-audit'] },
    { id: 'bot_review', name: '深思（审查）', backend_key: 'codex', agent: 'Codex', model: 'gpt-5.3-codex' },
  ]
  const env = loadDelegationWithPrimitives({ bots })
  const roleA = {
    id: 'r-design',
    name: 'UI 交互设计与走查',
    description: '审查明暗主题对比度与玻璃层级',
    targetKind: 'bot',
    botId: 'bot_design',
    botSessionMode: 'child',
    enabled: true,
  }
  const roleB = {
    id: 'r-arch',
    name: '高难度架构实现',
    description: '核心模块重构与回归测试',
    targetKind: 'agent',
    profileId: 'builtin-codex',
    model: 'gpt-5.3-codex',
    reasoningEffort: 'high',
    fast: true,
    enabled: true,
  }
  const roleDead = {
    id: 'r-dead',
    name: '安全合规审计',
    description: '旧审计流程',
    targetKind: 'bot',
    botId: 'bot_deleted',
    botName: '旧安全官',
    botSessionMode: 'child',
    enabled: true,
  }
  const listProps = { roles: [roleA, roleB, roleDead], profiles: env.profiles, profilesLoaded: true, bots, botsLoaded: true, onChange: () => {} }
  let listTree = env.render(env.DelegationRolesEditorList, listProps)
  // Expand row 0 editor and open its floating partner picker + inline delete confirm
  findAll(listTree, n => n.type === 'button' && textOf(n) === '编辑')[0].props.onClick()
  listTree = env.render(env.DelegationRolesEditorList, listProps)
  findAll(listTree, n => n.type === 'button' && n.props['aria-label'] === '选择伙伴')[0].props.onClick()
  listTree = env.render(env.DelegationRolesEditorList, listProps)
  findAll(listTree, n => n.type === 'button' && textOf(n) === '删除')[0].props.onClick()
  listTree = env.render(env.DelegationRolesEditorList, listProps)
  const listOpenHtml = toHtml(listTree)

  // Also render a closed-popover baseline to prove 0px push
  const envClosed = loadDelegationWithPrimitives({ bots })
  let closedTree = envClosed.render(envClosed.DelegationRolesEditorList, listProps)
  findAll(closedTree, n => n.type === 'button' && textOf(n) === '编辑')[0].props.onClick()
  closedTree = envClosed.render(envClosed.DelegationRolesEditorList, listProps)
  const listClosedHtml = toHtml(closedTree)

  // Render an agent editor with open model popover + dead bot banner for Plan B preview
  const envPlanB = loadDelegationWithPrimitives({ bots })
  let planBTree = envPlanB.render(envPlanB.DelegationRoleEditor, {
    profiles: envPlanB.profiles,
    bots,
    botsLoaded: true,
    role: roleB,
    isNew: false,
    onSave: () => {},
    onRemove: () => {},
    onCancel: () => {},
  })
  findAll(planBTree, n => n.type === 'button' && n.props['aria-label'] === '模型')[0].props.onClick()
  planBTree = envPlanB.render(envPlanB.DelegationRoleEditor, {
    profiles: envPlanB.profiles,
    bots,
    botsLoaded: true,
    role: roleB,
    isNew: false,
    onSave: () => {},
    onRemove: () => {},
    onCancel: () => {},
  })
  const planBHtml = toHtml(planBTree)

  const upstreamCss = `
    :root {
      --dsw-focus-ring-width: 2px;
      --dsw-radius-xs: 4px;
      --dsw-radius-sm: 6px;
      --dsw-radius-md: 8px;
      --dsw-radius-lg: 12px;
      --dsw-radius-xl: 14px;
      --dsw-radius-panel: 20px;
      --dsw-elevation-soft: 0 1px 2px rgba(0, 0, 0, 0.08);
    }
    * { box-sizing: border-box; }
    body {
      --dsw-alias-bg-base: rgb(255, 255, 255);
      --dsw-alias-bg-layer-1: rgb(255, 255, 255);
      --dsw-alias-bg-layer-2: rgb(248, 250, 252);
      --dsw-alias-bg-module-platform: rgb(241, 245, 249);
      --dsw-alias-settings-card-fill: rgb(255, 255, 255);
      --dsw-alias-settings-card-stroke: rgba(15, 23, 42, 0.14);
      --dsw-alias-border-l1: rgba(15, 23, 42, 0.22);
      --dsw-alias-border-l2: rgba(15, 23, 42, 0.12);
      --dsw-alias-border-l3: rgba(15, 23, 42, 0.14);
      --dsw-alias-border-l4: rgba(15, 23, 42, 0.18);
      --dsw-alias-brand-primary: rgb(15, 17, 21);
      --dsw-alias-button-primary-fill: rgb(15, 17, 21);
      --dsw-alias-button-ghost-active-border: rgb(148, 163, 184);
      --dsw-alias-button-ghost-active-fill: rgb(226, 232, 240);
      --dsw-alias-interactive-bg-hover: rgba(15, 23, 42, 0.06);
      --dsw-alias-label-primary: rgb(15, 23, 42);
      --dsw-alias-label-primary-foreground: rgb(255, 255, 255);
      --dsw-alias-label-secondary: rgb(71, 85, 105);
      --dsw-alias-label-tertiary: rgb(100, 116, 139);
      --dsw-alias-state-business-primary: rgb(59, 113, 232);
      --dsw-alias-state-success-primary: rgb(22, 163, 74);
      --dsw-alias-state-warn-primary: rgb(217, 119, 6);
      --dsw-alias-state-error-primary: rgb(220, 38, 38);
      --dsw-alias-switch-thumb: rgb(255, 255, 255);
      margin: 0;
      padding: 24px;
      background: linear-gradient(135deg, #e0e7ff 0%, #f1f5f9 55%, #ede9fe 100%);
      color: var(--dsw-alias-label-primary);
      font: 14px/22px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
    }
    body[data-ds-dark-theme] {
      --dsw-alias-bg-base: rgb(21, 21, 23);
      --dsw-alias-bg-layer-1: rgb(32, 34, 42);
      --dsw-alias-bg-layer-2: rgb(39, 41, 50);
      --dsw-alias-bg-module-platform: rgb(46, 49, 58);
      --dsw-alias-settings-card-fill: rgb(34, 36, 44);
      --dsw-alias-settings-card-stroke: rgba(255, 255, 255, 0.14);
      --dsw-alias-border-l1: rgba(255, 255, 255, 0.2);
      --dsw-alias-border-l2: rgba(255, 255, 255, 0.12);
      --dsw-alias-border-l3: rgba(255, 255, 255, 0.16);
      --dsw-alias-border-l4: rgba(255, 255, 255, 0.22);
      --dsw-alias-brand-primary: rgb(249, 250, 251);
      --dsw-alias-button-primary-fill: rgb(249, 250, 251);
      --dsw-alias-button-ghost-active-border: rgb(148, 163, 184);
      --dsw-alias-button-ghost-active-fill: rgb(63, 67, 78);
      --dsw-alias-interactive-bg-hover: rgba(255, 255, 255, 0.08);
      --dsw-alias-label-primary: rgb(248, 250, 252);
      --dsw-alias-label-primary-foreground: rgb(15, 17, 21);
      --dsw-alias-label-secondary: rgb(203, 213, 225);
      --dsw-alias-label-tertiary: rgb(148, 163, 184);
      --dsw-alias-state-business-primary: rgb(122, 170, 255);
      --dsw-alias-state-success-primary: rgb(63, 185, 80);
      --dsw-alias-state-warn-primary: rgb(245, 158, 11);
      --dsw-alias-state-error-primary: rgb(248, 113, 113);
      --dsw-alias-switch-thumb: rgb(148, 163, 184);
      background: linear-gradient(135deg, #0f172a 0%, #111827 55%, #1e1b4b 100%);
    }
    .Jva7sa_wrap { display: inline-flex; align-items: center; gap: 6px; height: 32px; padding: 0 8px; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-1); }
    .Jva7sa_icon { display: inline-flex; align-items: center; flex: none; color: var(--dsw-alias-label-tertiary); }
    .Jva7sa_input { border: none; outline: none; background: transparent; width: 100%; min-width: 0; font: inherit; font-size: 14px; line-height: 22px; color: var(--dsw-alias-label-primary); }
    .SJ55Ya_control { position: relative; display: inline-grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); gap: 2px; padding: 3px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-interactive-bg-hover); }
    .SJ55Ya_indicator { position: absolute; top: 3px; bottom: 3px; left: 3px; width: calc((100% - 6px) / var(--dsh-segment-count, 2)); transform: translateX(calc(var(--dsh-segment-index, 0) * 100%)); border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-1); box-shadow: var(--dsw-elevation-soft); }
    .SJ55Ya_tab { position: relative; z-index: 1; height: 28px; padding: 0 12px; border: 0; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 13px; cursor: pointer; }
    .SJ55Ya_tab[aria-selected='true'] { color: var(--dsw-alias-label-primary); font-weight: 600; }
    .D8qCfW_button { box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 32px; padding: 0 12px; border: none; border-radius: var(--dsw-radius-sm); font: inherit; font-size: 13px; color: var(--dsw-alias-label-primary); background: transparent; cursor: pointer; }
    .D8qCfW_sm { height: 28px; padding: 0 10px; font-size: 12px; }
    .D8qCfW_outline { border: 0.5px solid transparent; box-shadow: inset 0 0 0 0.5px var(--dsh-button-outline-color, var(--dsw-alias-border-l3)); }
    .D8qCfW_primary { background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); }
    .yWcH_q_pill { display: inline-flex; align-items: center; height: 24px; padding: 0 9px; border: none; border-radius: 999px; font: inherit; font-size: 12px; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-2); cursor: pointer; }
    .yWcH_q_active { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-button-ghost-active-fill); box-shadow: inset 0 0 0 1px var(--dsw-alias-button-ghost-active-border); font-weight: 600; }
    .ExgUHG_switch { position: relative; width: 36px; height: 20px; padding: 2px; border: 0; border-radius: 999px; background: var(--dsw-alias-border-l3); cursor: pointer; }
    .ExgUHG_switch[aria-checked='true'] { background: var(--dsw-alias-brand-primary); }
    .ExgUHG_thumb { display: block; width: 16px; height: 16px; border-radius: 50%; background: var(--dsw-alias-label-primary-foreground); }
    .ExgUHG_switch[aria-checked='true'] .ExgUHG_thumb { transform: translateX(16px); }
    .mock-agent-avatar, .mock-bot-avatar { display: inline-flex; align-items: center; justify-content: center; width: 100%; height: 100%; font-size: 11px; font-weight: 600; }
    .kode-sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0,0,0,0); }
    .stage-grid { display: grid; grid-template-columns: 740px 560px; gap: 24px; align-items: start; }
    #settings-panel.kode-settings-panel { position: relative; display: block; width: 740px; height: auto; max-height: none; overflow: visible; padding: 18px 20px; border-radius: var(--dsw-radius-panel); background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l2); backdrop-filter: blur(28px); -webkit-backdrop-filter: blur(28px); }
    #plan-b.kode-settings-page.kode-bot-settings[data-partner-workbench="b"] { position: relative; width: 560px; margin: 0; padding: 18px 20px; border-radius: var(--dsw-radius-panel); }
    .hidden-baseline { position: fixed; left: -9999px; top: 0; width: 740px; }
    .hidden-baseline .kode-settings-panel { position: relative; display: block; width: 740px; height: auto; max-height: none; overflow: visible; padding: 18px 20px; }
  `

  const html = `<!doctype html>
<html lang="zh" data-kode-embed="1">
<head>
<meta charset="utf-8">
<style>${upstreamCss}</style>
<style>${compiledCss}</style>
</head>
<body>
  <div class="stage-grid">
    <div id="settings-panel" class="kode-settings-panel">
      <div class="kode-settings-page kode-settings-flat">
        <section class="kode-agent-settings">${listOpenHtml}</section>
      </div>
    </div>
    <div class="kode-pa-tab-scroll">
      <div id="plan-b" class="kode-settings-page kode-bot-settings" data-partner-workbench="b">
        ${planBHtml}
      </div>
    </div>
  </div>
  <div id="baseline-closed" class="hidden-baseline">
    <div class="kode-settings-panel">
      <div class="kode-settings-page kode-settings-flat">
        <section class="kode-agent-settings">${listClosedHtml}</section>
      </div>
    </div>
  </div>
</body>
</html>`

  const chrome = await launchHeadlessChrome({
    flags: ['--no-sandbox', '--disable-gpu', '--window-size=1360,960'],
    prefix: 'kode-delegation-primitives-',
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
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1360, height: 1120, deviceScaleFactor: 2, mobile: false })
    const { frameTree } = await cdp('Page.getFrameTree')
    await cdp('Page.setDocumentContent', { frameId: frameTree.frame.id, html })

    const snapshotDir = process.env.KODE_DELEGATION_SNAPSHOT_DIR || ''
    if (snapshotDir) mkdirSync(snapshotDir, { recursive: true })

    for (const theme of ['light', 'dark']) {
      await cdp('Runtime.evaluate', {
        awaitPromise: true,
        expression: `(async () => {
          if (${JSON.stringify(theme)} === 'dark') document.body.setAttribute('data-ds-dark-theme', '')
          else document.body.removeAttribute('data-ds-dark-theme')
          document.body.offsetHeight
          await Promise.all(document.getAnimations().map(a => a.finished.catch(() => {})))
        })()`,
      })
      const metrics = await evalJson(`(() => {
        const parseAlpha = raw => {
          const m = /rgba\\([^,]+,[^,]+,[^,]+,\\s*([0-9.]+)\\)/.exec(String(raw || ''))
          if (m) return Number(m[1])
          return /^rgb\\(/.test(String(raw || '')) ? 1 : 0
        }
        const settingsPanel = document.getElementById('settings-panel')
        const planB = document.getElementById('plan-b')
        const baseline = document.getElementById('baseline-closed')

        const popSettings = settingsPanel.querySelector('.kode-del-floating-popover')
        const popPlanB = planB.querySelector('.kode-del-floating-popover')
        const csPopSettings = getComputedStyle(popSettings)
        const csPopPlanB = getComputedStyle(popPlanB)

        const popRect = popSettings.getBoundingClientRect()
        const centerHit = document.elementFromPoint(popRect.left + popRect.width / 2, popRect.top + popRect.height / 2)
        const bottomHit = document.elementFromPoint(popRect.left + popRect.width / 2, popRect.bottom - 12)

        const planBPopRect = popPlanB.getBoundingClientRect()
        const planBHit = document.elementFromPoint(planBPopRect.left + planBPopRect.width / 2, planBPopRect.bottom - 12)

        // Compare distance from select-trigger top to delivery-mode-grid top (open vs closed -> must be 0px push!)
        const openTrig = settingsPanel.querySelector('.kode-del-select-trigger')
        const openMode = settingsPanel.querySelector('.kode-del-mode-grid')
        const closedTrig = baseline.querySelector('.kode-del-select-trigger')
        const closedMode = baseline.querySelector('.kode-del-mode-grid')
        const pushDelta = Math.abs((openMode.getBoundingClientRect().top - openTrig.getBoundingClientRect().top) - (closedMode.getBoundingClientRect().top - closedTrig.getBoundingClientRect().top))

        const nameWrap = settingsPanel.querySelector('.kode-del-input')
        const nameInput = nameWrap.querySelector('input')
        const trigger = settingsPanel.querySelector('.kode-del-select-trigger')
        const searchWrap = popSettings.querySelector('.kode-search-input > :first-child')

        return {
          settingsPopoverBackdrop: csPopSettings.backdropFilter || csPopSettings.webkitBackdropFilter || 'none',
          planBPopoverBackdrop: csPopPlanB.backdropFilter || csPopPlanB.webkitBackdropFilter || 'none',
          settingsPopoverBg: csPopSettings.backgroundColor,
          settingsPopoverAlpha: parseAlpha(csPopSettings.backgroundColor),
          settingsPopoverOpacity: Number(csPopSettings.opacity),
          planBPopoverBg: csPopPlanB.backgroundColor,
          planBPopoverAlpha: parseAlpha(csPopPlanB.backgroundColor),
          planBPopoverOpacity: Number(csPopPlanB.opacity),
          popRect: { top: Math.round(popRect.top), bottom: Math.round(popRect.bottom), left: Math.round(popRect.left), right: Math.round(popRect.right), width: Math.round(popRect.width), height: Math.round(popRect.height) },
          planBPopRect: { top: Math.round(planBPopRect.top), bottom: Math.round(planBPopRect.bottom), left: Math.round(planBPopRect.left), right: Math.round(planBPopRect.right), width: Math.round(planBPopRect.width), height: Math.round(planBPopRect.height) },
          settingsEmptyPatch: (() => {
            const opt1 = popSettings.querySelectorAll('.kode-del-popover-option')[1]
            const r = opt1.getBoundingClientRect()
            // Sample empty horizontal area between option text (left) and status tag (right), sitting directly over the delivery-mode card border/text beneath
            return { left: r.left + 260, right: r.right - 90, top: r.top + 8, bottom: r.bottom - 8 }
          })(),
          planBEmptyPatch: (() => {
            const opt2 = popPlanB.querySelectorAll('.kode-del-popover-option')[2]
            const r = opt2.getBoundingClientRect()
            // Sample empty horizontal area right over underlying tuning card text ("低延迟执行档位" / segmented tabs)
            return { left: r.left + 170, right: r.right - 60, top: r.top + 8, bottom: r.bottom - 8 }
          })(),
          centerHitTag: centerHit ? centerHit.tagName + '.' + (centerHit.className || '') : 'null',
          bottomHitTag: bottomHit ? bottomHit.tagName + '.' + (bottomHit.className || '') : 'null',
          planBHitTag: planBHit ? planBHit.tagName + '.' + (planBHit.className || '') : 'null',
          centerInsidePopover: Boolean(centerHit && popSettings.contains(centerHit)),
          bottomInsidePopover: Boolean(bottomHit && popSettings.contains(bottomHit)),
          planBBottomInsidePopover: Boolean(planBHit && popPlanB.contains(planBHit)),
          pushDelta: Math.round(pushDelta * 10) / 10,
          inputHeight: Math.round(nameWrap.getBoundingClientRect().height),
          triggerHeight: Math.round(trigger.getBoundingClientRect().height),
          searchHeight: Math.round(searchWrap.getBoundingClientRect().height),
          innerInputBorderTop: getComputedStyle(nameInput).borderTopWidth,
          hasConfirm: Boolean(settingsPanel.querySelector('.kode-ui-confirm.kode-del-delete-confirm')),
          hasFilterChips: Boolean(settingsPanel.querySelector('.kode-ui-filter-chips .kode-ui-filter-chip')),
          hasSegmented: settingsPanel.querySelectorAll('.kode-ui-segmented[role="tablist"]').length,
        }
      })()`)

      assert.equal(metrics.settingsPopoverBackdrop, 'none', `${theme}: non-portal popover in settings panel has zero nested backdrop-filter`)
      assert.equal(metrics.planBPopoverBackdrop, 'none', `${theme}: non-portal popover in Plan B has zero nested backdrop-filter`)
      assert.equal(metrics.settingsPopoverAlpha, 1, `${theme}: settings popover uses 100% opaque solid fill to prevent underlying text bleed-through (got ${metrics.settingsPopoverBg})`)
      assert.equal(metrics.planBPopoverAlpha, 1, `${theme}: Plan B popover uses 100% opaque solid fill to prevent underlying text bleed-through (got ${metrics.planBPopoverBg})`)
      assert.equal(metrics.settingsPopoverOpacity, 1, `${theme}: settings popover opacity settled to 1`)
      assert.equal(metrics.planBPopoverOpacity, 1, `${theme}: Plan B popover opacity settled to 1`)
      assert.equal(metrics.centerInsidePopover, true, `${theme}: settings popover center is not obscured (rect=${JSON.stringify(metrics.popRect)}, hit=${metrics.centerHitTag})`)
      assert.equal(metrics.bottomInsidePopover, true, `${theme}: settings popover bottom region paints above underlying cards/rows (rect=${JSON.stringify(metrics.popRect)}, hit=${metrics.bottomHitTag})`)
      assert.equal(metrics.planBBottomInsidePopover, true, `${theme}: Plan B model popover paints above KodeSegmentedChoice tabs below it (hit=${metrics.planBHitTag})`)
      assert.equal(metrics.pushDelta, 0, `${theme}: floating popover causes 0px layout push (got ${metrics.pushDelta}px)`)
      assert.ok(Math.abs(metrics.inputHeight - 36) <= 1, `${theme}: DSH Input height aligns with 36px settings rhythm (got ${metrics.inputHeight}px)`)
      assert.ok(Math.abs(metrics.triggerHeight - 36) <= 1, `${theme}: select trigger height aligns with 36px rhythm (got ${metrics.triggerHeight}px)`)
      assert.ok(Math.abs(metrics.searchHeight - 28) <= 1, `${theme}: compact KodeSearchInput height is 28px (got ${metrics.searchHeight}px)`)
      assert.equal(metrics.innerInputBorderTop, '0px', `${theme}: inner native input inside DSH Input has zero double border`)
      assert.equal(metrics.hasConfirm, true, `${theme}: renders shared KodeInlineConfirm`)
      assert.equal(metrics.hasFilterChips, true, `${theme}: renders shared KodeFilterChips`)
      assert.ok(metrics.hasSegmented >= 1, `${theme}: renders shared KodeSegmentedChoice`)

      // Real 2x Retina PNG pixel bleed-through assertion over underlying high-contrast text
      const shot = await cdp('Page.captureScreenshot', { format: 'png' })
      const pngBuf = Buffer.from(shot.data, 'base64')
      const img = decodePngPixels(pngBuf)
      const settingsSpread = sampleRectRgbSpread(img, metrics.settingsEmptyPatch, 2)
      const planBSpread = sampleRectRgbSpread(img, metrics.planBEmptyPatch, 2)
      assert.equal(Math.max(settingsSpread.deltaR, settingsSpread.deltaG, settingsSpread.deltaB), 0, `${theme}: settings popover has 0px/0-RGB bleed-through from underlying text (spread=${JSON.stringify(settingsSpread)})`)
      assert.equal(Math.max(planBSpread.deltaR, planBSpread.deltaG, planBSpread.deltaB), 0, `${theme}: Plan B popover has 0px/0-RGB bleed-through from underlying text (spread=${JSON.stringify(planBSpread)})`)

      if (snapshotDir) {
        writeFileSync(join(snapshotDir, `delegation-primitives-${theme}-2x.png`), pngBuf)
      }
    }
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})
