import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()

function findAll(node, predicate, found = []) {
  if (node == null || typeof node !== 'object') return found
  if (Array.isArray(node)) {
    for (const item of node) findAll(item, predicate, found)
    return found
  }
  if (predicate(node)) found.push(node)
  for (const child of node.children ?? []) findAll(child, predicate, found)
  return found
}

function loadNotchCliHelpers(overrides = {}) {
  const start = source.indexOf('  const NOTCH_QUOTA_CATALOG = [')
  const end = source.indexOf('  function InterfaceSettingsBody(')
  assert.ok(start >= 0 && end > start, 'settings-page notch CLI section exists in agent-client source')
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) })
  const scope = {
    h,
    kodeT: (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => n in params ? String(params[n]) : m) : key,
    React: { useRef: value => ({ current: value }) },
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    transport: { path: (rawUrl) => rawUrl },
    fetchHost: null,
    IconChevronDownOutlineRegular: 'IconChevronDownOutlineRegular',
    SettingsTag: 'SettingsTag',
    document: { addEventListener() {}, removeEventListener() {} },
    AbortController,
    ...overrides,
  }
  const code = `${source.slice(start, end)}\nObject.assign(globalThis, { NOTCH_QUOTA_CATALOG, notchCliAvatar, NotchCliSelector, notchCliVisible, notchCliTogglePatch })`
  vm.runInNewContext(code, scope)
  return scope
}

test('notch CLI avatar CSS binds --kode-notch-av-size, splits builtin/custom fit, and defines absent dot style', () => {
  const avatarRule = source.match(/(?:^|\n)(\.kode-notch-cli-avatar\{[^}]+\})/)?.[1] ?? ''
  assert.match(avatarRule, /width:var\(--kode-notch-av-size,18px\)/)
  assert.match(avatarRule, /height:var\(--kode-notch-av-size,18px\)/)

  assert.match(
    source,
    /\.kode-notch-cli-avatar-art>img\{display:block;width:80%;height:80%;object-fit:contain\}/,
  )
  assert.match(
    source,
    /\.kode-notch-cli-avatar-mask\{display:block;width:80%;height:80%;background:var\(--dsw-alias-label-primary,currentColor\);/,
  )
  assert.match(
    source,
    /\.kode-notch-cli-avatar\[data-custom=true\] \.kode-notch-cli-avatar-art>img\{width:100%;height:100%;object-fit:cover\}/,
  )
  assert.match(
    source,
    /\.kode-notch-cli-dot\[data-level=absent\]\{background:transparent;box-shadow:inset 0 0 0 1\.4px var\(--dsw-alias-label-tertiary\),0 0 0 1\.5px var\(--dsw-alias-bg-base\)\}/,
  )
})

test('notchCliAvatar sets data-custom only for custom gallery avatars and respects explicit size and dotLevel', () => {
  const { notchCliAvatar } = loadNotchCliHelpers()
  const quotaData = {
    avatars: {
      codex: { id: 'custom-codex-1', url: '/api/kode/avatars/media?avatar=custom-codex-1&state=idle' },
      claude: { id: null, url: '/api/kode/avatars/media?type=claude&state=idle' },
      agy: { id: 'custom-agy-1', url: '/api/kode/avatars/media?avatar=custom-agy-1&state=idle' },
    },
  }

  const customNode = notchCliAvatar({ key: 'codex', name: 'Codex', iconType: 'codex-transparent', monochrome: false, monogram: 'CX' }, quotaData, 17, null)
  assert.equal(customNode.props['data-custom'], 'true')
  assert.equal(customNode.props.style['--kode-notch-av-size'], '17px')
  assert.equal(findAll(customNode, n => n.props?.className === 'kode-notch-cli-dot').length, 0)
  assert.equal(findAll(customNode, n => n.type === 'img').length, 1, 'custom gallery avatar renders full-color img')

  const builtinClaude = notchCliAvatar({ key: 'claude', name: 'Claude', iconType: 'claude', monochrome: false, monogram: 'CL' }, quotaData, 18, 'ok')
  assert.equal(builtinClaude.props['data-custom'], undefined)
  assert.equal(builtinClaude.props.style['--kode-notch-av-size'], '18px')
  const claudeImg = findAll(builtinClaude, n => n.type === 'img')[0]
  assert.ok(claudeImg && claudeImg.props.src.includes('type=claude&state=idle'), 'native transparent colorful Claude renders img without mask')
  const okDot = findAll(builtinClaude, n => n.props?.className === 'kode-notch-cli-dot')[0]
  assert.equal(okDot?.props['data-level'], 'ok')

  const builtinCodex = notchCliAvatar({ key: 'codex', name: 'Codex', iconType: 'codex-transparent', monochrome: false, monogram: 'CX' }, { avatars: { codex: { id: null, url: '/api/kode/avatars/media?type=codex&state=idle' } } }, 18, 'ok')
  assert.equal(builtinCodex.props['data-custom'], undefined)
  const codexImg = findAll(builtinCodex, n => n.type === 'img')[0]
  assert.ok(codexImg && codexImg.props.src.includes('type=codex-transparent&state=idle'), 'built-in Codex ignores boxed URL and renders de-boxed transparent colorful img')
  assert.equal(findAll(builtinCodex, n => n.props?.className === 'kode-notch-cli-avatar-mask').length, 0)

  const builtinCursor = notchCliAvatar({ key: 'cursor', name: 'Cursor', iconType: 'cursor-mono', monochrome: true, monogram: 'CU' }, { avatars: { cursor: { id: null, url: '/api/kode/avatars/media?type=cursor&state=idle' } } }, 18, 'ok')
  const cursorMask = findAll(builtinCursor, n => n.props?.className === 'kode-notch-cli-avatar-mask')[0]
  assert.ok(cursorMask && cursorMask.props.style.maskImage.includes('type=cursor-mono&state=idle'), 'monochrome white Cursor uses theme-adaptive CSS mask')

  const agyAliasNode = notchCliAvatar({ key: 'antigravity', name: 'Antigravity', iconType: 'antigravity', monogram: 'AG' }, quotaData, 18, 'absent')
  assert.equal(agyAliasNode.props['data-custom'], 'true')
  const absentDot = findAll(agyAliasNode, n => n.props?.className === 'kode-notch-cli-dot')[0]
  assert.equal(absentDot?.props['data-level'], 'absent')
})

test('NotchCliSelector renders 17px stacked trigger avatars and 18px popover list avatars', () => {
  const quotaData = {
    backends: [
      { backend: 'codex', source: 'local', plan: 'Pro', windows: [{ remaining_percent: 80 }] },
      { backend: 'claude', source: 'local', plan: 'Max', windows: [{ remaining_percent: 50 }] },
    ],
    avatars: {
      codex: { id: 'custom-codex', url: '/api/kode/avatars/media?avatar=custom-codex&state=idle' },
      claude: { id: null, url: '/api/kode/avatars/media?type=claude&state=idle' },
    },
  }
  let stateIndex = 0
  const states = [true, quotaData]
  const { NotchCliSelector } = loadNotchCliHelpers({
    useState: () => [states[stateIndex++], () => {}],
  })

  const tree = NotchCliSelector({
    snapshot: { quotaMode: 'auto', autoIncludeNew: true },
    disabled: false,
    onChange: () => {},
  })

  const stack = findAll(tree, n => n.props?.className === 'kode-notch-cli-stack')[0]
  assert.ok(stack, 'trigger renders stacked avatars')
  const stackAvatars = findAll(stack, n => n.props?.className === 'kode-notch-cli-avatar')
  assert.equal(stackAvatars.length, 2)
  assert.deepEqual(
    stackAvatars.map(a => a.props.style['--kode-notch-av-size']),
    ['17px', '17px'],
  )
  assert.equal(stackAvatars[0].props['data-custom'], 'true')
  assert.equal(stackAvatars[1].props['data-custom'], undefined)

  const list = findAll(tree, n => n.props?.className === 'kode-notch-cli-list')[0]
  assert.ok(list, 'open popover renders CLI option list')
  const listAvatars = findAll(list, n => n.props?.className === 'kode-notch-cli-avatar')
  assert.ok(listAvatars.length >= 2)
  for (const avatar of listAvatars) {
    assert.equal(avatar.props.style['--kode-notch-av-size'], '18px')
  }

  const absentOption = findAll(list, n => n.props?.className === 'kode-notch-cli-option' && n.props?.['data-absent'] === 'true')[0]
  assert.ok(absentOption, 'undetected provider renders with data-absent=true')
  const absentDot = findAll(absentOption, n => n.props?.className === 'kode-notch-cli-dot')[0]
  assert.equal(absentDot?.props['data-level'], 'absent')
})

test('NotchCliSelector renders 暂不可用 with warn dot for windowless unavailable accounts instead of 未登录, and translates via kodeT', () => {
  const renderWithQuota = (quotaData, kodeTOverride) => {
    let stateIndex = 0
    const states = [true, quotaData]
    const { NotchCliSelector } = loadNotchCliHelpers({
      useState: () => [states[stateIndex++], () => {}],
      ...(kodeTOverride ? { kodeT: kodeTOverride } : {}),
    })
    return NotchCliSelector({
      snapshot: { quotaMode: 'auto', autoIncludeNew: true },
      disabled: false,
      onChange: () => {},
    })
  }
  const inspectOption = (tree, key) => {
    const list = findAll(tree, n => n.props?.className === 'kode-notch-cli-list')[0]
    const option = findAll(list, n => n.props?.className === 'kode-notch-cli-option' && n.props?.key === key)[0]
    const tag = findAll(option, n => n.type === 'SettingsTag')[0]
    const dot = findAll(option, n => n.props?.className === 'kode-notch-cli-dot')[0]
    return {
      option,
      absent: option?.props?.['data-absent'],
      tagTone: tag?.props?.tone,
      tagText: tag?.children?.join(''),
      dotLevel: dot?.props?.['data-level'],
    }
  }

  // 1. Windowless & planless unavailable Antigravity renders 暂不可用 + warn dot, while unauth Codex keeps 未登录 + muted dot.
  const quotaData = {
    backends: [
      {
        backend: 'antigravity',
        source: 'local',
        status: 'unavailable',
        windows: [],
        message: 'Antigravity is not currently available in your location.',
      },
      {
        backend: 'codex',
        source: 'local',
        status: 'ok',
        windows: [],
      },
      {
        backend: 'claude',
        source: 'local',
        plan: 'Max',
        status: 'stale',
        windows: [{ remaining_percent: 80 }],
      },
    ],
  }
  const tree = renderWithQuota(quotaData)

  const agy = inspectOption(tree, 'antigravity')
  assert.equal(agy.absent, undefined, 'unavailable provider is still detected rather than absent')
  assert.equal(agy.tagTone, 'warning')
  assert.equal(agy.tagText, '暂不可用', 'windowless unavailable account renders 暂不可用 instead of 未登录')
  assert.equal(agy.dotLevel, 'warn', 'unavailable account uses warn dot aligned with island warning tone')

  const codex = inspectOption(tree, 'codex')
  assert.equal(codex.absent, undefined)
  assert.equal(codex.tagTone, 'warning')
  assert.equal(codex.tagText, '未登录')
  assert.equal(codex.dotLevel, 'muted')

  const claude = inspectOption(tree, 'claude')
  assert.equal(claude.tagTone, 'kind')
  assert.equal(claude.tagText, 'Max')
  assert.equal(claude.dotLevel, 'warn', 'stale account uses warn dot aligned with island warning tone')

  const cursor = inspectOption(tree, 'cursor')
  assert.equal(cursor.absent, 'true')
  assert.equal(cursor.tagTone, 'kind')
  assert.equal(cursor.tagText, '未检出')
  assert.equal(cursor.dotLevel, 'absent')

  // 2. Even with plan set or agy alias, status === 'unavailable' prioritizes 暂不可用 and passes through kodeT.
  const dictEn = {
    '暂不可用': 'Unavailable',
    '未登录': 'Not signed in',
    '已就绪': 'Ready',
    '未检出': 'Not detected',
  }
  const treeEn = renderWithQuota(
    {
      backends: [
        { backend: 'agy', source: 'local', plan: 'Pro', status: 'unavailable', windows: [] },
        { backend: 'codex', source: 'local', windows: [] },
      ],
    },
    (key, params) => {
      const template = dictEn[key] ?? key
      return params ? template.replace(/\{(\w+)\}/g, (m, n) => n in params ? String(params[n]) : m) : template
    },
  )
  const agyEn = inspectOption(treeEn, 'antigravity')
  assert.equal(agyEn.tagTone, 'warning')
  assert.equal(agyEn.tagText, 'Unavailable')
  assert.equal(agyEn.dotLevel, 'warn')
  assert.equal(inspectOption(treeEn, 'codex').tagText, 'Not signed in')
  assert.equal(inspectOption(treeEn, 'cursor').tagText, 'Not detected')
})
