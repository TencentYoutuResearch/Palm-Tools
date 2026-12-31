import { readSection } from '../scripts/client-section.js'
/** R1 DelegationRolesProposalCard protocol, lifecycle, PR #330 hook/store guard, and Headless Chrome tests. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { launchHeadlessChrome, resolveChrome } from './headless-chrome.js'
import { readAgentClientSource } from '../scripts/build-agent-client.js'
import {
  parseDelegationRolesProposal,
  computeDelegationRolesDiff,
  mergeSelectedDelegationOperations,
  buildBotDelegationPayload,
  matchServerErrorToEntry,
  buildDelegationRolesCardComponent,
} from '../src/delegation-roles-card.js'
import { delegationEditorPrompt } from '../src/delegation-editor-prompt.js'

const stylesSource = readSection('styles.js')
const cardSource = readFileSync(new URL('../src/delegation-roles-card.js', import.meta.url), 'utf8')
const editorSkillSource = readFileSync(new URL('../assets/skills/kode-delegation-editor/SKILL.md', import.meta.url), 'utf8')
const builderSkillSource = readFileSync(new URL('../assets/skills/kode-bot-builder/SKILL.md', import.meta.url), 'utf8')
const i18nTable = JSON.parse(readFileSync(new URL('../locale/table/messages.json', import.meta.url), 'utf8'))

const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) })
const kodeT = (key, params) => (params
  ? key.replace(/\{(\w+)\}/g, (m, n) => (Object.hasOwn(params, n) ? String(params[n]) : m))
  : key)

function collectNodes(node, predicate, out = []) {
  if (Array.isArray(node)) {
    for (const item of node) collectNodes(item, predicate, out)
    return out
  }
  if (!node || typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  collectNodes(node.children, predicate, out)
  return out
}

function textOf(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object') return textOf(node.children)
  return ''
}

function hasNestedButtons(node, insideButton = false) {
  if (Array.isArray(node)) return node.some(item => hasNestedButtons(item, insideButton))
  if (!node || typeof node !== 'object') return false
  const isBtn = node.type === 'button' || node.type === 'Button'
  if (insideButton && isBtn) return true
  return hasNestedButtons(node.children, insideButton || isBtn)
}

function assertValidReactTree(node, path = 'root') {
  if (node == null || typeof node === 'boolean' || typeof node === 'string') return
  if (typeof node === 'number') {
    assert.ok(Number.isFinite(node), `${path}: non-finite number`)
    return
  }
  if (Array.isArray(node)) {
    node.forEach((item, idx) => assertValidReactTree(item, `${path}[${idx}]`))
    return
  }
  assert.notEqual(typeof node, 'function', `${path}: function child`)
  assert.equal(typeof node, 'object', `${path}: unexpected child type`)
  assert.ok(typeof node.type === 'string' || typeof node.type === 'function', `${path}: invalid element type`)
  assertValidReactTree(node.children, `${path}<${typeof node.type === 'string' ? node.type : (node.type.name || 'fn')}>`)
}

const escapeHtml = value => String(value)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr'])

function vnodeToHtml(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return escapeHtml(node)
  if (Array.isArray(node)) return node.map(vnodeToHtml).join('')
  if (typeof node.type === 'function') return vnodeToHtml(node.type({ ...(node.props ?? {}), children: node.children }))
  if (node.type === 'fragment') return vnodeToHtml(node.children)
  if (node.type === 'Button') {
    const p = node.props ?? {}
    const cls = `dsh-btn dsh-btn-${p.variant || 'outline'}${p.size === 'sm' ? ' is-sm' : ''}`
    return `<button type="button" class="${cls}"${p.disabled ? ' disabled' : ''}>${vnodeToHtml(node.children)}</button>`
  }
  if (node.type === 'Failure') {
    return `<span class="kode-error">${escapeHtml(node.props?.text || '')}</span>`
  }
  if (node.type === 'IconLoading') {
    return '<span aria-hidden="true">⋯</span>'
  }
  const tag = String(node.type)
  const attrs = []
  for (const [key, val] of Object.entries(node.props ?? {})) {
    if (val == null || val === false || key === 'children' || key === 'key' || key.startsWith('on')) continue
    if (key === 'className') {
      attrs.push(`class="${escapeHtml(val)}"`)
    } else if (key === 'style' && typeof val === 'object') {
      const cssText = Object.entries(val)
        .filter(([, v]) => v != null)
        .map(([k, v]) => `${k.replace(/[A-Z]/g, m => `-${m.toLowerCase()}`)}:${v}`)
        .join(';')
      if (cssText) attrs.push(`style="${escapeHtml(cssText)}"`)
    } else if (val === true) {
      attrs.push(key.startsWith('aria-') || key.startsWith('data-') ? `${key}="true"` : key)
    } else {
      attrs.push(`${key}="${escapeHtml(val)}"`)
    }
  }
  const openTag = attrs.length ? `<${tag} ${attrs.join(' ')}>` : `<${tag}>`
  if (VOID_TAGS.has(tag)) return openTag
  return `${openTag}${vnodeToHtml(node.children)}</${tag}>`
}

function extractCss(rawStylesJs) {
  const start = rawStylesJs.indexOf('style.textContent = `')
  assert.ok(start >= 0)
  const bodyStart = start + 'style.textContent = `'.length
  const bodyEnd = rawStylesJs.lastIndexOf('`')
  assert.ok(bodyEnd > bodyStart)
  return rawStylesJs
    .slice(bodyStart, bodyEnd)
    .replace(/`\s*style\.textContent\s*\+=\s*`/g, '\n')
    .replace(/\$\{sidebarIconSize\}/g, '16')
    .replace(/\$\{(?:automationMask|pluginMask)\}/g, '')
}

/** Deterministic React hook harness enforcing fixed hook count & order (PR #330 guard). */
function createStrictReactHarness() {
  const slots = []
  const hookTypes = []
  let expectedCount = null
  let cursor = 0
  let pendingEffects = []
  const cleanups = new Map()

  const recordHook = type => {
    const idx = cursor++
    if (expectedCount !== null) {
      assert.equal(hookTypes[idx], type, `hook order changed at index ${idx}: expected ${hookTypes[idx]}, got ${type}`)
    } else {
      hookTypes[idx] = type
    }
    return idx
  }

  const React = {
    Fragment: 'fragment',
    useState(initial) {
      const idx = recordHook('useState')
      if (!(idx in slots)) slots[idx] = typeof initial === 'function' ? initial() : initial
      return [slots[idx], next => { slots[idx] = typeof next === 'function' ? next(slots[idx]) : next }]
    },
    useRef(initial) {
      const idx = recordHook('useRef')
      if (!(idx in slots)) slots[idx] = { current: initial }
      return slots[idx]
    },
    useMemo(fn, deps) {
      const idx = recordHook('useMemo')
      const prev = slots[idx]
      if (!prev || !deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]))) {
        slots[idx] = { value: fn(), deps: deps ? [...deps] : null }
      }
      return slots[idx].value
    },
    useCallback(fn, deps) {
      return React.useMemo(() => fn, deps)
    },
    useEffect(fn, deps) {
      const idx = recordHook('useEffect')
      const prev = slots[idx]
      const changed = !prev || !deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]))
      if (changed) {
        slots[idx] = { deps: deps ? [...deps] : null }
        pendingEffects.push({ idx, fn })
      }
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const idx = recordHook('useSyncExternalStore')
      // Explicitly call subscribe with undefined `this` to catch unbound methods (PR #330).
      const unsub = subscribe(() => {})
      if (typeof unsub === 'function') unsub()
      const snap = getSnapshot()
      slots[idx] = snap
      return snap
    },
  }

  return {
    React,
    render(Component, props) {
      cursor = 0
      pendingEffects = []
      const tree = Component(props)
      if (expectedCount === null) expectedCount = cursor
      else assert.equal(cursor, expectedCount, `hook count drifted: expected ${expectedCount}, got ${cursor}`)
      assertValidReactTree(tree)
      assert.equal(hasNestedButtons(tree), false)
      for (const eff of pendingEffects) {
        cleanups.get(eff.idx)?.()
        const cleanup = eff.fn()
        if (typeof cleanup === 'function') cleanups.set(eff.idx, cleanup)
        else cleanups.delete(eff.idx)
      }
      return tree
    },
    unmount() {
      for (const fn of cleanups.values()) fn()
      cleanups.clear()
    },
  }
}

const flush = () => new Promise(resolve => setTimeout(resolve, 15))

test('protocol parser supports camelCase/snake_case compatibility, rejects fallback, and blocks prototype pollution', () => {
  const snakeProposal = JSON.stringify({
    version: 1,
    scope: 'global',
    base_revision: 14,
    title: '蛇形兼容批量提案',
    operations: [
      {
        op: 'create',
        role: {
          role_id: 'sec-audit',
          name: '安全审计',
          description: '涉及鉴权变更时触发只读审计。',
          target_kind: 'agent',
          profile_id: 'builtin-claude',
          model: 'claude-sonnet-4.6',
          reasoning_effort: 'high',
          fast: true,
          model_config: { context: '200k' },
          permission_ceiling: 'plan',
          read_only: true,
          max_depth: 2,
          max_children: 4,
        },
      },
      {
        op: 'update',
        role_id: 'ui-qa',
        patch: {
          target_kind: 'bot',
          bot_id: 'bot_design_01',
          bot_session_mode: 'child',
        },
      },
      {
        op: 'delete',
        role_id: 'old-role',
      },
    ],
  })

  const parsed = parseDelegationRolesProposal(snakeProposal)
  assert.equal(parsed.version, 1)
  assert.equal(parsed.scope, 'global')
  assert.equal(parsed.baseRevision, 14)
  assert.equal(parsed.operations.length, 3)
  assert.equal(parsed.operations[0].role.id, 'sec-audit')
  assert.equal(parsed.operations[0].role.profileId, 'builtin-claude')
  assert.equal(parsed.operations[0].role.reasoningEffort, 'high')
  assert.equal(parsed.operations[0].role.permissionCeiling, 'plan')
  assert.equal(parsed.operations[0].role.readOnly, true)
  assert.equal(parsed.operations[0].role.maxDepth, 2)
  assert.equal(parsed.operations[0].role.maxChildren, 4)
  assert.deepEqual(parsed.operations[0].role.modelConfig, { context: '200k' })
  assert.equal(parsed.operations[0].role.enabled, true)
  assert.equal(parsed.operations[1].roleId, 'ui-qa')
  assert.equal(parsed.operations[1].patch.botId, 'bot_design_01')
  assert.equal(parsed.operations[1].patch.botSessionMode, 'child')
  assert.equal(parsed.operations[2].op, 'delete')
  assert.equal(parsed.operations[2].roleId, 'old-role')

  // Strict fallback rejection at every nesting level
  for (const bad of [
    '{"version":1,"fallback":"x","operations":[{"op":"delete","roleId":"a"}]}',
    '{"version":1,"operations":[{"op":"delete","roleId":"a","fallback":"x"}]}',
    '{"version":1,"operations":[{"op":"create","role":{"id":"a","name":"A","description":"D","profileId":"p1","fallback":"p2"}}]}',
    '{"version":1,"operations":[{"op":"update","roleId":"a","patch":{"fallback":"p2"}}]}',
    '{"version":1,"operations":[{"op":"create","role":{"id":"a","name":"A","description":"D","profileId":"p1","model":"m","modelConfig":{"fallback":"x"}}}]}',
  ]) {
    assert.throws(() => parseDelegationRolesProposal(bad), /fallback/)
  }

  // Strict prototype pollution guard
  for (const hostile of [
    '{"__proto__":{"polluted":true},"version":1,"operations":[{"op":"delete","roleId":"a"}]}',
    '{"version":1,"operations":[{"op":"create","role":{"constructor":"bad","id":"a","name":"A","description":"D","profileId":"p1"}}]}',
    '{"version":1,"operations":[{"op":"update","roleId":"a","patch":{"prototype":"bad"}}]}',
    '{"version":1,"operations":[{"op":"create","role":{"id":"a","name":"A","description":"D","profileId":"p1","model":"m","modelConfig":{"__proto__":{"x":1}}}}]}',
  ]) {
    assert.throws(() => parseDelegationRolesProposal(hostile), /原型键/)
  }
  assert.equal(({}).polluted, undefined)

  // Unknown fields, empty operations, invalid version/scope
  assert.throws(() => parseDelegationRolesProposal('{"version":2,"operations":[{"op":"delete","roleId":"a"}]}'), /version: 1/)
  assert.throws(() => parseDelegationRolesProposal('{"version":1,"scope":"workspace","operations":[{"op":"delete","roleId":"a"}]}'), /global.*bot/)
  assert.throws(() => parseDelegationRolesProposal('{"version":1,"scope":"bot","operations":[{"op":"delete","roleId":"a"}]}'), /botId/)
  assert.throws(() => parseDelegationRolesProposal('{"version":1,"scope":"global","botId":"bot_1","operations":[{"op":"delete","roleId":"a"}]}'), /scope: "bot"/)
  assert.throws(() => parseDelegationRolesProposal('{"version":1,"operations":[]}'), /operations/)
  assert.throws(() => parseDelegationRolesProposal('{"version":1,"operations":[{"op":"update","roleId":"a","patch":{"unknownKey":1}}]}'), /不支持的字段/)
})

test('diff & merge engine computes Before/After diffs, flags inline errors, and merges selected subset cleanly', () => {
  const serverRoles = [
    {
      id: 'code-review',
      name: '代码审查',
      description: '全面静态审查代码。',
      targetKind: 'agent',
      profileId: 'builtin-dsh',
      model: 'gpt-6.2-sol',
      reasoningEffort: 'high',
      fast: false,
      enabled: true,
    },
    {
      id: 'ui-qa',
      name: 'UI 走查',
      description: '检查样式与响应性。',
      targetKind: 'agent',
      profileId: 'builtin-codex',
      model: 'gpt-5.3-codex',
      enabled: true,
    },
    {
      id: 'legacy-translate',
      name: '旧版翻译',
      description: '翻译旧版文档。',
      targetKind: 'agent',
      profileId: 'builtin-cursor',
      enabled: true,
    },
    {
      id: 'existing-doc',
      name: '既有文档助手',
      description: '已存在于服务端。',
      targetKind: 'agent',
      profileId: 'builtin-claude',
      enabled: true,
    },
  ]
  const catalog = {
    profiles: [
      { id: 'builtin-claude', name: 'Claude Code', type: 'claude' },
      { id: 'builtin-dsh', name: 'DeepSeek Harness', type: 'dsh' },
      { id: 'builtin-codex', name: 'Codex', type: 'codex' },
      { id: 'builtin-cursor', name: 'Cursor', type: 'cursor' },
    ],
    bots: [
      { id: 'bot_design_01', name: '小艺' },
      { id: 'bot_archived', name: '旧伙伴', archived: true },
    ],
  }

  const proposal = parseDelegationRolesProposal(JSON.stringify({
    version: 1,
    scope: 'global',
    baseRevision: 14,
    operations: [
      {
        op: 'create',
        role: {
          id: 'security-audit',
          name: '安全审计',
          description: '只读审计鉴权与依赖变更。',
          targetKind: 'agent',
          profileId: 'builtin-claude',
          model: 'claude-sonnet-4.6',
          reasoningEffort: 'high',
          fast: true,
          permissionCeiling: 'plan',
          readOnly: true,
          maxDepth: 2,
        },
      },
      {
        op: 'update',
        roleId: 'code-review',
        patch: {
          model: 'deepseek-v4.1-flash',
          reasoningEffort: 'medium',
          fast: true,
          description: '聚焦逻辑缺陷与单测缺失。',
        },
      },
      {
        op: 'update',
        roleId: 'ui-qa',
        patch: {
          targetKind: 'bot',
          botId: 'bot_archived',
          botSessionMode: 'child',
        },
      },
      {
        op: 'create',
        role: {
          id: 'bad-profile-role',
          name: '无效 Agent 职责',
          description: '测试无效 profileId。',
          profileId: 'builtin-missing',
        },
      },
      {
        op: 'create',
        role: {
          id: 'existing-doc',
          name: '重复 ID',
          description: '重复 ID 应报错。',
          profileId: 'builtin-claude',
        },
      },
      { op: 'delete', roleId: 'nonexistent-role' },
      { op: 'delete', roleId: 'legacy-translate' },
    ],
  }))

  const diff = computeDelegationRolesDiff(proposal, serverRoles, catalog)
  assert.equal(diff.isSingleCreate, false)
  assert.equal(diff.counts.create, 3)
  assert.equal(diff.counts.update, 2)
  assert.equal(diff.counts.delete, 2)
  assert.equal(diff.counts.invalid, 4)

  // Check Before/After diff on code-review
  const crEntry = diff.entries.find(e => e.roleId === 'code-review' && e.op === 'update')
  assert.equal(crEntry.validationError, null)
  assert.equal(crEntry.descChanged, true)
  assert.deepEqual(
    crEntry.diffs.map(d => [d.field, d.old, d.next]),
    [
      ['model', 'gpt-6.2-sol', 'deepseek-v4.1-flash'],
      ['reasoningEffort', 'high', 'medium'],
      ['fast', '关闭', '开启'],
    ],
  )

  // Check inline validation errors
  assert.match(diff.entries.find(e => e.roleId === 'ui-qa').validationError, /ERR_BOT_UNAVAILABLE/)
  assert.match(diff.entries.find(e => e.roleId === 'bad-profile-role').validationError, /builtin-missing/)
  assert.match(diff.entries.find(e => e.roleId === 'existing-doc' && e.op === 'create').validationError, /已存在/)
  assert.match(diff.entries.find(e => e.roleId === 'nonexistent-role').validationError, /不存在/)

  // Partial selection merge: only valid entries
  const validKeys = new Set(diff.entries.filter(e => !e.validationError).map(e => e.key))
  const merged = mergeSelectedDelegationOperations(proposal, serverRoles, validKeys)
  assert.equal(merged.applied, 3)
  assert.deepEqual(merged.appliedCounts, { create: 1, update: 1, delete: 1 })
  assert.deepEqual(merged.roles.map(r => r.id), ['code-review', 'ui-qa', 'existing-doc', 'security-audit'])
  assert.equal(merged.roles.find(r => r.id === 'code-review').model, 'deepseek-v4.1-flash')
  assert.equal(merged.roles.find(r => r.id === 'ui-qa').profileId, 'builtin-codex', 'unchecked ui-qa stays untouched')
  for (const r of merged.roles) assert.equal('fallback' in r, false)
})

test('DelegationRolesProposalCard: PR #330 class-store binding, single Agent/Bot cards, batch partial apply, 409 recompute, applied/dismissed lifecycle', async () => {
  // Class-based store whose subscribe/getSnapshot require `this` (catches unbound useSyncExternalStore from PR #330!)
  class StrictDirectoryStore {
    constructor(profiles) {
      this._listeners = new Set()
      this._snap = { data: { profiles }, busy: false, error: '' }
    }
    subscribe(fn) {
      if (!(this instanceof StrictDirectoryStore)) throw new TypeError('unbound subscribe receiver')
      this._listeners.add(fn)
      return () => this._listeners.delete(fn)
    }
    getSnapshot() {
      if (!(this instanceof StrictDirectoryStore)) throw new TypeError('unbound getSnapshot receiver')
      return this._snap
    }
    load() { return Promise.resolve() }
  }

  const profiles = [
    { id: 'builtin-claude', name: 'Claude Code', type: 'claude' },
    { id: 'builtin-dsh', name: 'DeepSeek Harness', type: 'dsh' },
    { id: 'builtin-codex', name: 'Codex', type: 'codex' },
  ]
  const bots = [
    { id: 'bot_design_01', name: '小艺', tagline: '设计走查伙伴' },
    { id: 'bot_gone', name: '已归档伙伴', archived: true },
  ]

  let serverDoc = {
    revision: 14,
    roles: [
      {
        id: 'code-review',
        name: '代码审查',
        description: '旧审查描述',
        targetKind: 'agent',
        profileId: 'builtin-dsh',
        model: 'gpt-6.2-sol',
        reasoningEffort: 'high',
        fast: false,
        enabled: true,
      },
      {
        id: 'legacy-translate',
        name: '旧版翻译',
        description: '旧翻译职责',
        targetKind: 'agent',
        profileId: 'builtin-codex',
        enabled: true,
      },
    ],
  }

  let nextPostMode = 'ok'
  const apiCalls = []
  const openedSettings = []
  const abortedSignals = []

  const strictDir = new StrictDirectoryStore(profiles)
  const harness = createStrictReactHarness()
  const { DelegationRolesProposalCard } = buildDelegationRolesCardComponent({
    React: harness.React,
    h,
    kodeT,
    Button: 'Button',
    Failure: 'Failure',
    IconLoadingOutlineRegular: 'IconLoading',
    directory: () => strictDir,
    useBotsData: () => ({ bots }),
    refreshBots: () => Promise.resolve(),
    openSettings: (_slots, section) => openedSettings.push(section),
    slots: { mock: true },
    parseHostJson: res => res.json(),
    fetchHost: async (path, init) => {
      if (init?.signal) init.signal.addEventListener('abort', () => abortedSignals.push(path))
      apiCalls.push({ path, method: init?.method || 'GET', body: init?.body ? JSON.parse(init.body) : null })
      if (path === '/api/kode/delegation-roles' && (!init?.method || init.method === 'GET')) {
        return { ok: true, status: 200, json: async () => structuredClone(serverDoc) }
      }
      if (path === '/api/kode/delegation-roles' && init?.method === 'POST') {
        const body = JSON.parse(init.body)
        if (nextPostMode === '409') {
          nextPostMode = 'ok'
          serverDoc = {
            revision: 16,
            roles: [
              { ...serverDoc.roles[0], model: 'gpt-6.3-turbo' },
              serverDoc.roles[1],
            ],
          }
          return { ok: false, status: 409, json: async () => ({ error: '职责配置已更新，请重新加载后保存。' }) }
        }
        if (nextPostMode === '400') {
          nextPostMode = 'ok'
          return { ok: false, status: 400, json: async () => ({ error: 'Agent「builtin-claude」当前未公布模型 claude-sonnet-4.6。' }) }
        }
        assert.equal(body.expectedRevision, serverDoc.revision)
        serverDoc = { revision: serverDoc.revision + 1, roles: body.roles }
        return { ok: true, status: 200, json: async () => structuredClone(serverDoc) }
      }
      if (path === '/api/kode/delegation-roles/audit') {
        return { ok: true, status: 200, json: async () => ({ checkedAt: Date.now(), routes: 2, issues: [] }) }
      }
      throw new Error(`unexpected path: ${path}`)
    },
  })

  // 1) Streaming state
  const streamingTree = harness.render(DelegationRolesProposalCard, { code: '{"version":1', streaming: true })
  assert.equal(streamingTree.props['data-phase'], 'streaming')
  assert.equal(streamingTree.props.role, 'status')
  assert.match(textOf(streamingTree), /流式解析中/)

  // 2) Single-add Agent card (no redundant checkbox!)
  const singleAgentCode = JSON.stringify({
    version: 1,
    scope: 'global',
    baseRevision: 14,
    operations: [{
      op: 'create',
      role: {
        id: 'security-audit',
        name: '安全与依赖审计',
        description: '涉及鉴权变更、依赖升级或敏感路径访问时触发，仅输出漏洞等级与最小修复建议，不得直接改动业务源码。',
        targetKind: 'agent',
        profileId: 'builtin-claude',
        model: 'claude-sonnet-4.6',
        reasoningEffort: 'high',
        fast: true,
        permissionCeiling: 'plan',
        readOnly: true,
        maxDepth: 2,
      },
    }],
  })
  harness.render(DelegationRolesProposalCard, { code: singleAgentCode, streaming: false })
  await flush()
  const singleAgentTree = harness.render(DelegationRolesProposalCard, { code: singleAgentCode, streaming: false })
  assert.equal(singleAgentTree.props['data-mode'], 'single')
  assert.equal(collectNodes(singleAgentTree, n => n.type === 'input' && n.props?.type === 'checkbox').length, 0, 'single-create omits redundant checkbox')
  assert.match(textOf(singleAgentTree), /安全与依赖审计/)
  assert.match(textOf(singleAgentTree), /Claude Code/)
  assert.match(textOf(singleAgentTree), /reasoning: high/)
  assert.match(textOf(singleAgentTree), /Fast: 开启/)
  assert.match(textOf(singleAgentTree), /确认添加职责/)

  // 3) Single-add Partner (bot_id + child) card
  const singleBotCode = JSON.stringify({
    version: 1,
    scope: 'global',
    baseRevision: 14,
    operations: [{
      op: 'create',
      role: {
        id: 'ui-visual-qa',
        name: '交互走查与视觉验收',
        description: '核查暗亮双色对比度与 360px 窄屏零溢出。',
        targetKind: 'bot',
        botId: 'bot_design_01',
        botSessionMode: 'child',
      },
    }],
  })
  harness.render(DelegationRolesProposalCard, { code: singleBotCode, streaming: false })
  await flush()
  const singleBotTree = harness.render(DelegationRolesProposalCard, { code: singleBotCode, streaming: false })
  assert.equal(singleBotTree.props['data-mode'], 'single')
  assert.equal(collectNodes(singleBotTree, n => n.type === 'input' && n.props?.type === 'checkbox').length, 0)
  assert.match(textOf(singleBotTree), /@小艺/)
  assert.match(textOf(singleBotTree), /开新子会话 \(child\)/)
  assert.match(textOf(singleBotTree), /无静默降级/)

  // Dismiss & reopen flow on singleBotCode
  const cancelBtn = collectNodes(singleBotTree, n => n.type === 'Button' && textOf(n) === '取消')[0]
  cancelBtn.props.onClick()
  const dismissedTree = harness.render(DelegationRolesProposalCard, { code: singleBotCode, streaming: false })
  assert.equal(dismissedTree.props['data-phase'], 'dismissed')
  assert.match(textOf(dismissedTree), /已暂不应用/)
  collectNodes(dismissedTree, n => n.type === 'Button' && textOf(n) === '重新展开')[0].props.onClick()
  const reopenedTree = harness.render(DelegationRolesProposalCard, { code: singleBotCode, streaming: false })
  assert.equal(reopenedTree.props['data-phase'], 'pending')

  // 4) Batch mixed (+1 / ~2 / -1) with one invalid bot entry -> uncheck invalid -> 409 conflict -> recompute -> apply -> applied + openSettings
  const batchCode = JSON.stringify({
    version: 1,
    scope: 'global',
    baseRevision: 14,
    title: '批量更新委派职责列表',
    operations: [
      {
        op: 'create',
        role: {
          id: 'security-audit',
          name: '安全与依赖审计',
          description: '只读审计鉴权变更。',
          targetKind: 'agent',
          profileId: 'builtin-claude',
          model: 'claude-sonnet-4.6',
          reasoningEffort: 'high',
          fast: true,
        },
      },
      {
        op: 'update',
        roleId: 'code-review',
        patch: {
          model: 'deepseek-v4.1-flash',
          reasoningEffort: 'medium',
          fast: true,
          description: '新审查描述：聚焦高风险逻辑缺陷。',
        },
      },
      {
        op: 'create',
        role: {
          id: 'bad-bot-role',
          name: '失效伙伴职责',
          description: '引用已归档伙伴。',
          targetKind: 'bot',
          botId: 'bot_gone',
          botSessionMode: 'child',
        },
      },
      { op: 'delete', roleId: 'legacy-translate' },
    ],
  })
  harness.render(DelegationRolesProposalCard, { code: batchCode, streaming: false })
  await flush()
  let batchTree = harness.render(DelegationRolesProposalCard, { code: batchCode, streaming: false })
  assert.equal(batchTree.props['data-mode'], 'batch')
  assert.match(textOf(batchTree), /ERR_BOT_UNAVAILABLE/)
  const checkboxes = collectNodes(batchTree, n => n.type === 'input' && n.props?.type === 'checkbox')
  assert.equal(checkboxes.length, 4)

  // Primary button disabled while invalid row is checked; "仅应用有效项 (3)" is available
  const primaryDisabled = collectNodes(batchTree, n => n.type === 'Button' && n.props?.variant === 'primary')[0]
  assert.equal(primaryDisabled.props.disabled, true)
  assert.ok(collectNodes(batchTree, n => n.type === 'Button' && textOf(n) === '仅应用有效项 (3)').length === 1)

  // Expand description diff on code-review
  const descDiffToggle = collectNodes(batchTree, n => n.type === 'button' && textOf(n).includes('展开描述变更'))[0]
  descDiffToggle.props.onClick()
  batchTree = harness.render(DelegationRolesProposalCard, { code: batchCode, streaming: false })
  assert.match(textOf(batchTree), /旧：旧审查描述/)
  assert.match(textOf(batchTree), /新：新审查描述/)

  // Uncheck the invalid bad-bot-role item (index 2)
  collectNodes(batchTree, n => n.type === 'input' && n.props?.type === 'checkbox')[2].props.onChange()
  batchTree = harness.render(DelegationRolesProposalCard, { code: batchCode, streaming: false })
  const apply3Btn = collectNodes(batchTree, n => n.type === 'Button' && n.props?.variant === 'primary')[0]
  assert.equal(apply3Btn.props.disabled, false)
  assert.equal(textOf(apply3Btn), '应用已选 (3)')

  // Simulate 409 revision conflict on POST
  nextPostMode = '409'
  apply3Btn.props.onClick()
  await flush()
  const conflictTree = harness.render(DelegationRolesProposalCard, { code: batchCode, streaming: false })
  assert.equal(conflictTree.props['data-phase'], 'conflict')
  assert.match(textOf(conflictTree), /版本冲突/)
  const recomputeBtn = collectNodes(conflictTree, n => n.type === 'Button' && textOf(n) === '基于最新 revision 重算 Diff')[0]
  recomputeBtn.props.onClick()
  await flush()

  // Recomputed against r16: code-review old model should now reflect gpt-6.3-turbo!
  const recomputedTree = harness.render(DelegationRolesProposalCard, { code: batchCode, streaming: false })
  assert.equal(recomputedTree.props['data-phase'], 'pending')
  assert.match(textOf(recomputedTree), /已基于服务端最新 r16 重算 Diff/)
  assert.match(textOf(recomputedTree), /gpt-6\.3-turbo/)

  // Simulate server 400 error -> attributed inline to security-audit
  nextPostMode = '400'
  collectNodes(recomputedTree, n => n.type === 'Button' && n.props?.variant === 'primary')[0].props.onClick()
  await flush()
  const serverErrTree = harness.render(DelegationRolesProposalCard, { code: batchCode, streaming: false })
  assert.match(textOf(serverErrTree), /未公布模型 claude-sonnet-4\.6/)

  // Now succeed!
  collectNodes(serverErrTree, n => n.type === 'Button' && n.props?.variant === 'primary')[0].props.onClick()
  await flush()
  const appliedTree = harness.render(DelegationRolesProposalCard, { code: batchCode, streaming: false })
  assert.equal(appliedTree.props['data-phase'], 'applied')
  assert.match(textOf(appliedTree), /✓ 已应用/)
  assert.match(textOf(appliedTree), /r16 → r17/)
  assert.match(textOf(appliedTree), /路由体检全部健康/)
  assert.doesNotMatch(textOf(appliedTree), /已存在|不存在|无字段变化/, 'applied state preserves frozen pre-apply snapshot without bogus post-apply errors')
  assert.equal(collectNodes(appliedTree, n => String(n.props?.className ?? '').includes('kode-dr-item-err-msg')).length, 0)
  const lastPost = apiCalls.filter(c => c.path === '/api/kode/delegation-roles' && c.method === 'POST').at(-1)
  assert.equal(lastPost.body.expectedRevision, 16)
  assert.deepEqual(lastPost.body.roles.map(r => r.id), ['code-review', 'security-audit'])

  // "去设置查看 ↗" navigates to settings delegation tab (`kode-collab`)
  const openSettingsBtn = collectNodes(appliedTree, n => n.type === 'Button' && textOf(n) === '去设置查看 ↗')[0]
  openSettingsBtn.props.onClick()
  assert.deepEqual(openedSettings, ['kode-collab'])

  // Unmount aborts pending controller cleanly
  harness.unmount()
  assert.ok(abortedSignals.length >= 1)
})

test('client wiring, skill rules, delegationEditorPrompt, CSS token safety, and 8-language i18n coverage', async () => {
  const builtClient = await readAgentClientSource()
  assert.match(builtClient, /key:\s*'kode-delegation-roles',\s*id:\s*'kode-delegation-roles-proposal'\s*\},\s*DelegationRolesProposalCard/)
  assert.match(builtClient, /createDelegationRolesProposalKit/)
  assert.ok(!builtClient.includes('/* @delegationRolesProposalKit */ null'))

  // SKILL.md enforces read-only, no fallback, single kode-delegation-roles block, bot scope, CLI path, snapshot pitfall & UI path
  assert.match(editorSkillSource, /name:\s*kode-delegation-editor/)
  assert.match(editorSkillSource, /严禁直接修改任何配置文件或调用写接口/)
  assert.match(editorSkillSource, /严禁输出 `fallback` 字段/)
  assert.match(editorSkillSource, /```kode-delegation-roles/)
  for (const [label, doc] of [['kode-delegation-editor', editorSkillSource], ['kode-bot-builder', builderSkillSource]]) {
    assert.match(doc, /scope:\s*"bot"/, `${label} SKILL.md must document scope: "bot"`)
    assert.match(doc, /botId/, `${label} SKILL.md must document botId`)
    assert.match(doc, /\/Applications\/Kode\.app\/Contents\/Resources\/bin\/kode/, `${label} SKILL.md must document built-in kode CLI path`)
    assert.match(doc, /kode bot export[\s\S]*apply/, `${label} SKILL.md must recommend export before apply`)
    assert.match(doc, /bot\.delegation\.roles/, `${label} SKILL.md must explain snapshot copy into bot.delegation.roles`)
    assert.match(doc, /伙伴设置\s*→\s*委派/, `${label} SKILL.md must document partner delegation UI path`)
    assert.match(doc, /委派模式.*独立开启.*触发规则提示词.*草稿/, `${label} SKILL.md must note mode/prompt update draft directly`)
    assert.match(doc, /保存职责[\s\S]*保存更改/, `${label} SKILL.md must distinguish role editor draft save vs topbar Save Changes`)
    assert.match(doc, /用对话配置职责/, `${label} SKILL.md must warn about global dialog editor scope`)
  }

  // delegationEditorPrompt injects context cleanly including bot delegation override summary
  const prompt = await delegationEditorPrompt({
    profiles: [{ id: 'builtin-claude', name: 'Claude Code', type: 'claude' }],
    bots: [
      { id: 'bot_design_01', name: '小艺', delegation: { enabled: true, triggerPrompt: '按职责拆派', roles: [{ id: 'r1', enabled: true }] } },
      { id: 'bot_inherit_02', name: '继承伙伴', delegation: null },
    ],
    roles: [{ id: 'code-review', name: '代码审查' }],
    revision: 7,
  })
  assert.match(prompt, /"revision":\s*7/)
  assert.match(prompt, /"profileId":\s*"builtin-claude"/)
  assert.match(prompt, /"botId":\s*"bot_design_01"/)
  assert.match(prompt, /"mode":\s*"override"/)
  assert.match(prompt, /"mode":\s*"inherit"/)

  // R1 CSS guards: no fake tokens, no transparent color-mix, 100% width, container queries, green/blue/red semantic bars
  const drStart = stylesSource.indexOf('/* ── Inline Chat Cards: R1 DelegationRolesProposalCard')
  const drEnd = stylesSource.indexOf('.kode-bot-inbox{', drStart)
  assert.ok(drStart >= 0 && drEnd > drStart)
  const drCss = stylesSource.slice(drStart, drEnd)
  assert.doesNotMatch(drCss, /--dsw-alias-bg-surface-l1/)
  assert.doesNotMatch(drCss, /--dsw-alias-state-warning-primary/)
  assert.doesNotMatch(drCss, /color-mix\([^;{}]*transparent\)/)
  assert.match(drCss, /\.kode-dr-card\{[^}]*width:100%;max-width:100%;[^}]*container-type:inline-size/)
  assert.match(drCss, /\.kode-dr-item\.is-add\{border-left-color:var\(--kode-card-ok\)\}/)
  assert.match(drCss, /\.kode-dr-item\.is-mod\{border-left-color:var\(--kode-card-accent\)\}/)
  assert.match(drCss, /\.kode-dr-item\.is-del\{border-left-color:var\(--kode-card-err\)\}/)

  // Every kodeT key in src/delegation-roles-card.js must exist in all 8 languages
  const langs = i18nTable.$languages.filter(l => l !== i18nTable.$source)
  assert.equal(i18nTable.$languages.length, 8)
  for (const [, key] of cardSource.matchAll(/\bkodeT\('([^']+)'/g)) {
    assert.ok(i18nTable.messages[key], `missing i18n key: ${key}`)
    for (const lang of langs) {
      assert.ok(i18nTable.messages[key][lang], `missing ${lang} translation for: ${key}`)
    }
  }
})

test('P2-2: strict per-op field whitelist, outer/inner create roleId consistency, and cross-operation roleId uniqueness/mutual exclusion', () => {
  // 1) create with matching outer roleId and inner role.id passes
  const consistentCreate = parseDelegationRolesProposal(JSON.stringify({
    version: 1,
    operations: [{
      op: 'create',
      roleId: 'same-id',
      role: { id: 'same-id', name: '一致 ID', description: '内外一致允许通过', profileId: 'builtin-claude' },
    }],
  }))
  assert.equal(consistentCreate.operations[0].roleId, 'same-id')
  assert.equal(consistentCreate.operations[0].role.id, 'same-id')

  // 2) create with mismatched outer roleId vs inner role.id fails parsing
  assert.throws(
    () => parseDelegationRolesProposal(JSON.stringify({
      version: 1,
      operations: [{
        op: 'create',
        roleId: 'outer-id',
        role: { id: 'inner-id', name: '冲突 ID', description: '内外不一致报错', profileId: 'builtin-claude' },
      }],
    })),
    /不一致/,
  )

  // 3) Per-op forbidden redundant fields: create+patch, update+role, delete+patch, delete+role
  assert.throws(
    () => parseDelegationRolesProposal(JSON.stringify({
      version: 1,
      operations: [{
        op: 'create',
        role: { id: 'r1', name: 'A', description: 'D', profileId: 'p1' },
        patch: { name: 'B' },
      }],
    })),
    /不允许包含 patch/,
  )
  assert.throws(
    () => parseDelegationRolesProposal(JSON.stringify({
      version: 1,
      operations: [{
        op: 'update',
        roleId: 'r1',
        patch: { name: 'B' },
        role: { id: 'r1', name: 'B', description: 'D', profileId: 'p1' },
      }],
    })),
    /不允许包含 role/,
  )
  assert.throws(
    () => parseDelegationRolesProposal(JSON.stringify({
      version: 1,
      operations: [{
        op: 'delete',
        roleId: 'r1',
        patch: { enabled: false },
      }],
    })),
    /不允许包含 role 或 patch/,
  )
  assert.throws(
    () => parseDelegationRolesProposal(JSON.stringify({
      version: 1,
      operations: [{
        op: 'delete',
        roleId: 'r1',
        role: { id: 'r1', name: 'A', description: 'D', profileId: 'p1' },
      }],
    })),
    /不允许包含 role 或 patch/,
  )

  // 4) Cross-operation uniqueness & mutual exclusion on roleId: update+update, delete+update, create+create
  const serverRoles = [
    { id: 'r-upd', name: '审查', description: '旧描述', targetKind: 'agent', profileId: 'p1', model: 'm1', enabled: true },
    { id: 'r-del', name: '旧职责', description: '待删除', targetKind: 'agent', profileId: 'p1', enabled: true },
    { id: 'r-clean', name: '独立职责', description: '正常删除', targetKind: 'agent', profileId: 'p1', enabled: true },
  ]
  const catalog = { profiles: [{ id: 'p1', name: 'Claude', type: 'claude' }], bots: [] }

  // update + update on r-upd
  const updUpd = parseDelegationRolesProposal(JSON.stringify({
    version: 1,
    operations: [
      { op: 'update', roleId: 'r-upd', patch: { model: 'm2' } },
      { op: 'update', roleId: 'r-upd', patch: { model: 'm3' } },
      { op: 'delete', roleId: 'r-clean' },
    ],
  }))
  const updUpdDiff = computeDelegationRolesDiff(updUpd, serverRoles, catalog)
  assert.match(updUpdDiff.entries[0].validationError, /重复或互斥/)
  assert.match(updUpdDiff.entries[1].validationError, /重复或互斥/)
  assert.equal(updUpdDiff.entries[2].validationError, null)
  assert.throws(() => mergeSelectedDelegationOperations(updUpd, serverRoles), /重复或互斥/)
  assert.throws(() => mergeSelectedDelegationOperations(updUpd, serverRoles, [updUpd.operations[0].key]), /重复或互斥/)
  const cleanSubset = mergeSelectedDelegationOperations(updUpd, serverRoles, [updUpd.operations[2].key])
  assert.equal(cleanSubset.applied, 1)
  assert.deepEqual(cleanSubset.roles.map(r => r.id), ['r-upd', 'r-del'])

  // delete + update on r-del
  const delUpd = parseDelegationRolesProposal(JSON.stringify({
    version: 1,
    operations: [
      { op: 'delete', roleId: 'r-del' },
      { op: 'update', roleId: 'r-del', patch: { name: '冲突改名' } },
    ],
  }))
  const delUpdDiff = computeDelegationRolesDiff(delUpd, serverRoles, catalog)
  assert.match(delUpdDiff.entries[0].validationError, /重复或互斥/)
  assert.match(delUpdDiff.entries[1].validationError, /重复或互斥/)
  assert.throws(() => mergeSelectedDelegationOperations(delUpd, serverRoles), /重复或互斥/)

  // create + create on r-new
  const createCreate = parseDelegationRolesProposal(JSON.stringify({
    version: 1,
    operations: [
      { op: 'create', role: { id: 'r-new', name: '新增 A', description: 'A', profileId: 'p1' } },
      { op: 'create', role: { id: 'r-new', name: '新增 B', description: 'B', profileId: 'p1' } },
    ],
  }))
  const createCreateDiff = computeDelegationRolesDiff(createCreate, serverRoles, catalog)
  assert.match(createCreateDiff.entries[0].validationError, /重复或互斥/)
  assert.match(createCreateDiff.entries[1].validationError, /重复或互斥/)
  assert.throws(() => mergeSelectedDelegationOperations(createCreate, serverRoles), /重复或互斥/)
})

test('P3-1: noOp update disables confirm button and intercepts before merge/POST without bumping revision', async () => {
  const profiles = [{ id: 'builtin-dsh', name: 'DeepSeek Harness', type: 'dsh' }]
  let serverDoc = {
    revision: 14,
    roles: [
      {
        id: 'code-review',
        name: '代码审查',
        description: '现有描述',
        targetKind: 'agent',
        profileId: 'builtin-dsh',
        model: 'gpt-6.2-sol',
        reasoningEffort: 'high',
        fast: false,
        enabled: true,
      },
    ],
  }
  const postCalls = []
  const harness = createStrictReactHarness()
  const { DelegationRolesProposalCard } = buildDelegationRolesCardComponent({
    React: harness.React,
    h,
    kodeT,
    Button: 'Button',
    Failure: 'Failure',
    IconLoadingOutlineRegular: 'IconLoading',
    directory: () => ({ subscribe: () => () => {}, getSnapshot: () => ({ data: { profiles }, busy: false, error: '' }), load: async () => {} }),
    useBotsData: () => ({ bots: [] }),
    parseHostJson: res => res.json(),
    fetchHost: async (path, init) => {
      if (init?.method === 'POST') {
        postCalls.push({ path, body: init?.body ? JSON.parse(init.body) : null })
        serverDoc = { revision: serverDoc.revision + 1, roles: JSON.parse(init.body).roles }
      }
      return { ok: true, status: 200, json: async () => structuredClone(serverDoc) }
    },
  })

  // Single noOp update proposal (patched values are identical to serverDoc)
  const singleNoOpCode = JSON.stringify({
    version: 1,
    scope: 'global',
    baseRevision: 14,
    operations: [{
      op: 'update',
      roleId: 'code-review',
      patch: { model: 'gpt-6.2-sol', reasoningEffort: 'high', fast: false },
    }],
  })
  const parsedNoOp = parseDelegationRolesProposal(singleNoOpCode)
  assert.throws(
    () => mergeSelectedDelegationOperations(parsedNoOp, serverDoc.roles),
    /无字段变化/,
  )

  harness.render(DelegationRolesProposalCard, { code: singleNoOpCode, streaming: false })
  await flush()
  const tree = harness.render(DelegationRolesProposalCard, { code: singleNoOpCode, streaming: false })
  const primaryBtn = collectNodes(tree, n => n.type === 'Button' && n.props?.variant === 'primary')[0]
  assert.equal(primaryBtn.props.disabled, true, 'confirm button must be disabled when all selected ops are noOp')
  assert.match(textOf(tree), /无字段变化/)

  // Even if onClick is invoked programmatically, executeApply intercepts before POST and does not bump revision
  await primaryBtn.props.onClick()
  await flush()
  assert.equal(postCalls.length, 0)
  assert.equal(serverDoc.revision, 14)

  // Batch with 1 noOp update + 1 real create: unchecking the real create disables confirm and blocks POST
  const mixedNoOpCode = JSON.stringify({
    version: 1,
    scope: 'global',
    baseRevision: 14,
    operations: [
      { op: 'update', roleId: 'code-review', patch: { model: 'gpt-6.2-sol' } },
      { op: 'create', role: { id: 'real-new', name: '真实新增', description: '有效变更', profileId: 'builtin-dsh' } },
    ],
  })
  harness.render(DelegationRolesProposalCard, { code: mixedNoOpCode, streaming: false })
  await flush()
  let mixedTree = harness.render(DelegationRolesProposalCard, { code: mixedNoOpCode, streaming: false })
  assert.equal(collectNodes(mixedTree, n => n.type === 'Button' && n.props?.variant === 'primary')[0].props.disabled, false)
  // Uncheck index 1 ('real-new'), leaving only index 0 (noOp update) checked
  collectNodes(mixedTree, n => n.type === 'input' && n.props?.type === 'checkbox')[1].props.onChange()
  mixedTree = harness.render(DelegationRolesProposalCard, { code: mixedNoOpCode, streaming: false })
  const disabledBatchBtn = collectNodes(mixedTree, n => n.type === 'Button' && n.props?.variant === 'primary')[0]
  assert.equal(disabledBatchBtn.props.disabled, true)
  await disabledBatchBtn.props.onClick()
  await flush()
  assert.equal(postCalls.length, 0)
  assert.equal(serverDoc.revision, 14)
  harness.unmount()
})

test('P3-2: apply POST, audit POST, and 409 recompute GET wire AbortSignal and suppress late proposalRuns/state writes after unmount or code switch', async () => {
  const profiles = [{ id: 'builtin-claude', name: 'Claude Code', type: 'claude' }]
  const serverDoc = {
    revision: 10,
    roles: [{ id: 'r1', name: '既有职责', description: '描述', targetKind: 'agent', profileId: 'builtin-claude', enabled: true }],
  }
  const codeA = JSON.stringify({
    version: 1,
    operations: [{ op: 'create', role: { id: 'new-a', name: '新增 A', description: '描述 A', profileId: 'builtin-claude' } }],
  })
  const codeB = JSON.stringify({
    version: 1,
    operations: [{ op: 'create', role: { id: 'new-b', name: '新增 B', description: '描述 B', profileId: 'builtin-claude' } }],
  })

  // 1) Unmount while apply POST is in flight -> signal aborted, late 200 response never writes proposalRuns
  {
    let deferredPost
    const signals = []
    const harness = createStrictReactHarness()
    const kit = buildDelegationRolesCardComponent({
      React: harness.React,
      h,
      kodeT,
      Button: 'Button',
      Failure: 'Failure',
      IconLoadingOutlineRegular: 'IconLoading',
      directory: () => ({ subscribe: () => () => {}, getSnapshot: () => ({ data: { profiles }, busy: false, error: '' }), load: async () => {} }),
      useBotsData: () => ({ bots: [] }),
      parseHostJson: res => res.json(),
      fetchHost: (path, init) => {
        signals.push({ path, method: init?.method || 'GET', signal: init?.signal })
        if (path === '/api/kode/delegation-roles' && init?.method === 'POST') {
          return new Promise(resolve => { deferredPost = resolve })
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => structuredClone(serverDoc) })
      },
    })
    harness.render(kit.DelegationRolesProposalCard, { code: codeA, streaming: false })
    await flush()
    const tree = harness.render(kit.DelegationRolesProposalCard, { code: codeA, streaming: false })
    collectNodes(tree, n => n.type === 'Button' && n.props?.variant === 'primary')[0].props.onClick()
    await flush()
    const postEntry = signals.find(s => s.path === '/api/kode/delegation-roles' && s.method === 'POST')
    assert.ok(postEntry?.signal, 'apply POST receives AbortSignal')
    assert.equal(postEntry.signal.aborted, false)

    harness.unmount()
    assert.equal(postEntry.signal.aborted, true, 'unmount aborts in-flight apply POST signal')
    assert.equal(kit.getProposalRun(codeA), null, 'transient applying state cleared on unmount')

    // Late server response resolves after unmount
    deferredPost({ ok: true, status: 200, json: async () => ({ revision: 11, roles: [] }) })
    await flush()
    assert.equal(kit.getProposalRun(codeA), null, 'late apply POST response after unmount must not write proposalRuns')
  }

  // 2) Unmount while audit POST is in flight -> audit signal aborted, late audit completion never writes proposalRuns
  {
    let deferredAudit
    const signals = []
    const harness = createStrictReactHarness()
    const kit = buildDelegationRolesCardComponent({
      React: harness.React,
      h,
      kodeT,
      Button: 'Button',
      Failure: 'Failure',
      IconLoadingOutlineRegular: 'IconLoading',
      directory: () => ({ subscribe: () => () => {}, getSnapshot: () => ({ data: { profiles }, busy: false, error: '' }), load: async () => {} }),
      useBotsData: () => ({ bots: [] }),
      parseHostJson: res => res.json(),
      fetchHost: (path, init) => {
        signals.push({ path, method: init?.method || 'GET', signal: init?.signal })
        if (path === '/api/kode/delegation-roles' && init?.method === 'POST') {
          return Promise.resolve({ ok: true, status: 200, json: async () => ({ revision: 11, roles: JSON.parse(init.body).roles }) })
        }
        if (path === '/api/kode/delegation-roles/audit') {
          return new Promise(resolve => { deferredAudit = resolve })
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => structuredClone(serverDoc) })
      },
    })
    harness.render(kit.DelegationRolesProposalCard, { code: codeA, streaming: false })
    await flush()
    const tree = harness.render(kit.DelegationRolesProposalCard, { code: codeA, streaming: false })
    collectNodes(tree, n => n.type === 'Button' && n.props?.variant === 'primary')[0].props.onClick()
    await flush()
    const auditEntry = signals.find(s => s.path === '/api/kode/delegation-roles/audit')
    assert.ok(auditEntry?.signal, 'audit POST receives AbortSignal')
    assert.equal(auditEntry.signal.aborted, false)

    harness.unmount()
    assert.equal(auditEntry.signal.aborted, true, 'unmount aborts in-flight audit POST signal')
    deferredAudit({ ok: true, status: 200, json: async () => ({ checkedAt: Date.now(), routes: 2, issues: [] }) })
    await flush()
    assert.equal(kit.getProposalRun(codeA), null, 'late audit response after unmount must not write proposalRuns')
  }

  // 3) Unmount during 409 recompute loadServerState() -> GET signal aborted and late GET does not overwrite conflict run in proposalRuns
  {
    let getCount = 0
    let deferredRecomputeGet
    const signals = []
    const harness = createStrictReactHarness()
    const kit = buildDelegationRolesCardComponent({
      React: harness.React,
      h,
      kodeT,
      Button: 'Button',
      Failure: 'Failure',
      IconLoadingOutlineRegular: 'IconLoading',
      directory: () => ({ subscribe: () => () => {}, getSnapshot: () => ({ data: { profiles }, busy: false, error: '' }), load: async () => {} }),
      useBotsData: () => ({ bots: [] }),
      parseHostJson: res => res.json(),
      fetchHost: (path, init) => {
        signals.push({ path, method: init?.method || 'GET', signal: init?.signal })
        if (path === '/api/kode/delegation-roles' && (!init?.method || init.method === 'GET')) {
          getCount++
          if (getCount === 2) return new Promise(resolve => { deferredRecomputeGet = resolve })
          return Promise.resolve({ ok: true, status: 200, json: async () => structuredClone(serverDoc) })
        }
        if (path === '/api/kode/delegation-roles' && init?.method === 'POST') {
          return Promise.resolve({ ok: false, status: 409, json: async () => ({ revision: 12, error: '版本冲突' }) })
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ issues: [] }) })
      },
    })
    harness.render(kit.DelegationRolesProposalCard, { code: codeA, streaming: false })
    await flush()
    let tree = harness.render(kit.DelegationRolesProposalCard, { code: codeA, streaming: false })
    collectNodes(tree, n => n.type === 'Button' && n.props?.variant === 'primary')[0].props.onClick()
    await flush()
    tree = harness.render(kit.DelegationRolesProposalCard, { code: codeA, streaming: false })
    assert.equal(tree.props['data-phase'], 'conflict')
    assert.equal(kit.getProposalRun(codeA)?.phase, 'conflict')

    const recomputeBtn = collectNodes(tree, n => n.type === 'Button' && textOf(n) === '基于最新 revision 重算 Diff')[0]
    recomputeBtn.props.onClick()
    await flush()
    const recomputeSignal = signals.at(-1)?.signal
    assert.ok(recomputeSignal, '409 recompute GET receives AbortSignal')
    assert.equal(recomputeSignal.aborted, false)

    harness.unmount()
    assert.equal(recomputeSignal.aborted, true, 'unmount aborts 409 recompute GET signal')
    deferredRecomputeGet({ ok: true, status: 200, json: async () => ({ revision: 12, roles: serverDoc.roles }) })
    await flush()
    assert.equal(kit.getProposalRun(codeA)?.phase, 'conflict', 'late recompute GET after unmount must not overwrite proposalRuns')
  }

  // 4) Switching code prop (codeA -> codeB) on mounted card aborts codeA POST and blocks late proposalRuns write
  {
    let deferredPostA
    let postASignal
    const harness = createStrictReactHarness()
    const kit = buildDelegationRolesCardComponent({
      React: harness.React,
      h,
      kodeT,
      Button: 'Button',
      Failure: 'Failure',
      IconLoadingOutlineRegular: 'IconLoading',
      directory: () => ({ subscribe: () => () => {}, getSnapshot: () => ({ data: { profiles }, busy: false, error: '' }), load: async () => {} }),
      useBotsData: () => ({ bots: [] }),
      parseHostJson: res => res.json(),
      fetchHost: (path, init) => {
        if (path === '/api/kode/delegation-roles' && init?.method === 'POST') {
          postASignal = init?.signal
          return new Promise(resolve => { deferredPostA = resolve })
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => structuredClone(serverDoc) })
      },
    })
    harness.render(kit.DelegationRolesProposalCard, { code: codeA, streaming: false })
    await flush()
    const treeA = harness.render(kit.DelegationRolesProposalCard, { code: codeA, streaming: false })
    collectNodes(treeA, n => n.type === 'Button' && n.props?.variant === 'primary')[0].props.onClick()
    await flush()
    assert.equal(postASignal.aborted, false)

    // Switch same mounted card to codeB while codeA's apply POST is still pending
    harness.render(kit.DelegationRolesProposalCard, { code: codeB, streaming: false })
    assert.equal(postASignal.aborted, true, 'code switch aborts previous code in-flight POST')
    deferredPostA({ ok: true, status: 200, json: async () => ({ revision: 11, roles: [] }) })
    await flush()
    assert.equal(kit.getProposalRun(codeA), null, 'late codeA response after code switch must not write proposalRuns')
    const treeB = harness.render(kit.DelegationRolesProposalCard, { code: codeB, streaming: false })
    assert.equal(treeB.props['data-phase'], 'pending')
    harness.unmount()
  }
})

test('P3-3: matchServerErrorToEntry prioritizes structured role_id/roleId and keeps ambiguous multi-row model/profile errors at card level', async () => {
  const profiles = [{ id: 'builtin-claude', name: 'Claude Code', type: 'claude' }]
  const sharedModelProposal = parseDelegationRolesProposal(JSON.stringify({
    version: 1,
    operations: [
      {
        op: 'create',
        role: { id: 'audit-a', name: '审计 A', description: 'A', profileId: 'builtin-claude', model: 'claude-sonnet-4.6' },
      },
      {
        op: 'create',
        role: { id: 'audit-b', name: '审计 B', description: 'B', profileId: 'builtin-claude', model: 'claude-sonnet-4.6' },
      },
    ],
  }))
  const diff = computeDelegationRolesDiff(sharedModelProposal, [], { profiles, bots: [] })
  const allChecked = new Set(diff.entries.map(e => e.key))

  // Ambiguous pure-text error mentioning shared model & profileId -> returns null (never misattributed to row 0!)
  assert.equal(
    matchServerErrorToEntry('Agent「builtin-claude」当前未公布模型 claude-sonnet-4.6。', diff.entries, allChecked),
    null,
  )
  // Structured role_id / roleId resolves exact entry even when model & profileId are identical
  assert.equal(
    matchServerErrorToEntry(
      'Agent「builtin-claude」当前未公布模型 claude-sonnet-4.6。',
      diff.entries,
      allChecked,
      { error: 'Agent「builtin-claude」当前未公布模型 claude-sonnet-4.6。', role_id: 'audit-b' },
    ),
    diff.entries[1].key,
  )
  assert.equal(
    matchServerErrorToEntry(
      { error: '模型参数不可用', roleId: 'audit-a' },
      diff.entries,
      allChecked,
    ),
    diff.entries[0].key,
  )
  // Structured role_id pointing to an unchecked role must not fall back to text matching a checked sibling
  assert.equal(
    matchServerErrorToEntry(
      'Agent「builtin-claude」当前未公布模型 claude-sonnet-4.6。',
      diff.entries,
      allChecked,
      { error: 'Agent「builtin-claude」当前未公布模型 claude-sonnet-4.6。', role_id: 'unrelated-role' },
    ),
    null,
  )

  // UI integration: ambiguous server error stays on card-level notice with zero row-level .kode-dr-item-err-msg
  let serverReply = { ok: false, status: 400, body: { error: 'Agent「builtin-claude」当前未公布模型 claude-sonnet-4.6。' } }
  const harness = createStrictReactHarness()
  const { DelegationRolesProposalCard } = buildDelegationRolesCardComponent({
    React: harness.React,
    h,
    kodeT,
    Button: 'Button',
    Failure: 'Failure',
    IconLoadingOutlineRegular: 'IconLoading',
    directory: () => ({ subscribe: () => () => {}, getSnapshot: () => ({ data: { profiles }, busy: false, error: '' }), load: async () => {} }),
    useBotsData: () => ({ bots: [] }),
    parseHostJson: res => res.json(),
    fetchHost: async (path, init) => {
      if (path === '/api/kode/delegation-roles' && init?.method === 'POST') {
        return { ok: serverReply.ok, status: serverReply.status, json: async () => serverReply.body }
      }
      return { ok: true, status: 200, json: async () => ({ revision: 3, roles: [] }) }
    },
  })
  const code = JSON.stringify({
    version: 1,
    operations: [
      { op: 'create', role: { id: 'audit-a', name: '审计 A', description: 'A', profileId: 'builtin-claude', model: 'claude-sonnet-4.6' } },
      { op: 'create', role: { id: 'audit-b', name: '审计 B', description: 'B', profileId: 'builtin-claude', model: 'claude-sonnet-4.6' } },
    ],
  })
  harness.render(DelegationRolesProposalCard, { code, streaming: false })
  await flush()
  let tree = harness.render(DelegationRolesProposalCard, { code, streaming: false })
  collectNodes(tree, n => n.type === 'Button' && n.props?.variant === 'primary')[0].props.onClick()
  await flush()
  tree = harness.render(DelegationRolesProposalCard, { code, streaming: false })
  assert.equal(collectNodes(tree, n => String(n.props?.className ?? '').includes('kode-dr-item-err-msg')).length, 0, 'ambiguous error must not bind to any single row')
  const cardNotices = collectNodes(tree, n => String(n.props?.className ?? '').includes('kode-dr-notice is-err'))
  assert.equal(cardNotices.length, 1, 'ambiguous error renders in card-level error notice')
  assert.match(textOf(cardNotices[0]), /未公布模型 claude-sonnet-4\.6/)

  // Now return structured role_id: 'audit-b' -> binds specifically to second row
  serverReply = { ok: false, status: 400, body: { error: '职责 audit-b 模型校验失败', role_id: 'audit-b' } }
  collectNodes(tree, n => n.type === 'Button' && n.props?.variant === 'primary')[0].props.onClick()
  await flush()
  tree = harness.render(DelegationRolesProposalCard, { code, streaming: false })
  const errItems = collectNodes(tree, n => String(n.props?.className ?? '').includes('is-item-err'))
  assert.equal(errItems.length, 1)
  assert.equal(errItems[0].props['data-role-id'], 'audit-b')
  harness.unmount()
})

test('scope: "bot" + botId parser, diff, payload builder, self-delegation guard, upsert & reset-to-global card lifecycle', async () => {
  // 1) Parser accepts policy-only, trigger_prompt snake_case, role operations, and delegation: null reset
  const policyAndRoles = parseDelegationRolesProposal(JSON.stringify({
    version: 1,
    scope: 'bot',
    bot_id: 'bot_arch_01',
    title: '调整架构伙伴委派策略',
    enabled: true,
    trigger_prompt: '  复杂实现与独立验证按职责拆派  ',
    operations: [
      { op: 'create', role: { id: 'sec-audit', name: '安全审计', description: '只读审计', profileId: 'builtin-claude', readOnly: true } },
    ],
  }))
  assert.equal(policyAndRoles.scope, 'bot')
  assert.equal(policyAndRoles.botId, 'bot_arch_01')
  assert.equal(policyAndRoles.enabled, true)
  assert.equal(policyAndRoles.triggerPrompt, '复杂实现与独立验证按职责拆派')
  assert.equal(policyAndRoles.resetToGlobal, false)
  assert.equal(policyAndRoles.operations.length, 1)

  const resetProposal = parseDelegationRolesProposal(JSON.stringify({
    version: 1,
    scope: 'bot',
    botId: 'bot_arch_01',
    delegation: null,
  }))
  assert.equal(resetProposal.scope, 'bot')
  assert.equal(resetProposal.resetToGlobal, true)
  assert.equal(resetProposal.operations.length, 0)

  // Strict rejection of invalid bot scope combinations
  assert.throws(() => parseDelegationRolesProposal('{"version":1,"scope":"bot","botId":"bad id!","enabled":true}'), /botId/)
  assert.throws(() => parseDelegationRolesProposal('{"version":1,"scope":"bot","botId":"bot_1"}'), /至少需包含 1 项变更/)
  assert.throws(() => parseDelegationRolesProposal('{"version":1,"scope":"bot","botId":"bot_1","delegation":null,"enabled":true}'), /delegation: null/)
  assert.throws(() => parseDelegationRolesProposal('{"version":1,"scope":"bot","botId":"bot_1","delegation":null,"operations":[{"op":"delete","roleId":"r1"}]}'), /delegation: null/)
  assert.throws(() => parseDelegationRolesProposal('{"version":1,"scope":"bot","botId":"bot_1","enabled":"yes"}'), /enabled/)

  // 2) Diff flags unknown/archived botId and self-delegation
  const profiles = [{ id: 'builtin-claude', name: 'Claude Code', type: 'claude' }]
  const sampleEvolution = {
    charter: '主动发现性能回归并提出最小修复方案',
    signals: [{ kind: 'git', reference: 'main' }],
    trust_overrides: { perf: 'l2' },
    daily_attention_cap: 3,
    category_cooldown_ms: { perf: 3600000 },
  }
  const bots = [
    {
      id: 'bot_arch_01',
      name: '架构师伙伴',
      backend_key: 'claude',
      evolution: structuredClone(sampleEvolution),
      delegation: {
        enabled: null,
        triggerPrompt: null,
        roles: [{ id: 'code-review', name: '代码审查', description: '审查', targetKind: 'agent', profileId: 'builtin-claude', enabled: true }],
      },
    },
    { id: 'bot_archived', name: '旧伙伴', archived: true },
  ]
  const missingBotDiff = computeDelegationRolesDiff(
    parseDelegationRolesProposal('{"version":1,"scope":"bot","botId":"bot_ghost","enabled":true}'),
    [],
    { profiles, bots, profilesLoaded: true, botsLoaded: true },
  )
  assert.match(missingBotDiff.scopeError, /ERR_BOT_UNAVAILABLE/)

  const archivedBotDiff = computeDelegationRolesDiff(
    parseDelegationRolesProposal('{"version":1,"scope":"bot","botId":"bot_archived","enabled":true}'),
    [],
    { profiles, bots, profilesLoaded: true, botsLoaded: true },
  )
  assert.match(archivedBotDiff.scopeError, /ERR_BOT_UNAVAILABLE/)

  const selfDelegateProposal = parseDelegationRolesProposal(JSON.stringify({
    version: 1,
    scope: 'bot',
    botId: 'bot_arch_01',
    operations: [
      { op: 'create', role: { id: 'loop-self', name: '委派自己', description: '测试', targetKind: 'bot', botId: 'bot_arch_01' } },
    ],
  }))
  const selfDiff = computeDelegationRolesDiff(selfDelegateProposal, bots[0].delegation.roles, { profiles, bots })
  assert.match(selfDiff.entries[0].validationError, /ERR_SELF_DELEGATION/)
  assert.throws(() => buildBotDelegationPayload(selfDelegateProposal, bots[0], []), /ERR_SELF_DELEGATION/)

  // 3) React card end-to-end: upsert enabled + triggerPrompt + role create, refreshes caches & opens bot settings
  const upserts = []
  let publishedBots = 0
  let refreshedBotsArgs = null
  let dirReloads = 0
  let openedBotTarget = null
  let auditCalls = 0
  let currentBots = structuredClone(bots)
  let botsRevision = 9

  const harness = createStrictReactHarness()
  const { DelegationRolesProposalCard } = buildDelegationRolesCardComponent({
    React: harness.React,
    h,
    kodeT,
    Button: 'Button',
    Failure: 'Failure',
    IconLoadingOutlineRegular: 'IconLoading',
    directory: () => ({
      subscribe: () => () => {},
      getSnapshot: () => ({ data: { profiles }, busy: false, error: '' }),
      load: async () => { dirReloads++ },
    }),
    useBotsData: () => ({ bots: currentBots }),
    publishBots: () => { publishedBots++ },
    refreshBots: args => { refreshedBotsArgs = args; return Promise.resolve() },
    openBotSettings: (botId, tab) => { openedBotTarget = { botId, tab } },
    parseHostJson: res => res.json(),
    fetchHost: async (path, init) => {
      if (path === '/api/kode/bots' && (!init?.method || init.method === 'GET')) {
        return { ok: true, status: 200, json: async () => ({ revision: botsRevision, bots: structuredClone(currentBots) }) }
      }
      if (path === '/api/kode/delegation-roles' && (!init?.method || init.method === 'GET')) {
        return { ok: true, status: 200, json: async () => ({ revision: 5, roles: [] }) }
      }
      if (path === '/api/kode/bots' && init?.method === 'POST') {
        const body = JSON.parse(init.body)
        upserts.push(body)
        assert.equal(body.action, 'upsert')
        botsRevision++
        currentBots = currentBots.map(b => (b.id === body.bot.id ? { ...body.bot } : b))
        return { ok: true, status: 200, json: async () => ({ revision: botsRevision, saved_id: body.bot.id, bots: structuredClone(currentBots) }) }
      }
      if (path === '/api/kode/delegation-roles/audit' && init?.method === 'POST') {
        auditCalls++
        return { ok: true, status: 200, json: async () => ({ checkedAt: Date.now(), routes: 2, issues: [] }) }
      }
      throw new Error(`unexpected fetchHost: ${init?.method ?? 'GET'} ${path}`)
    },
  })

  const botUpdateCode = JSON.stringify({
    version: 1,
    scope: 'bot',
    botId: 'bot_arch_01',
    title: '启用架构伙伴独立委派',
    enabled: true,
    trigger_prompt: '遇到跨模块改造先拆派',
    operations: [
      { op: 'create', role: { id: 'sec-audit', name: '安全审计', description: '只读审计', profileId: 'builtin-claude', readOnly: true } },
    ],
  })

  harness.render(DelegationRolesProposalCard, { code: botUpdateCode, streaming: false })
  await flush()
  let tree = harness.render(DelegationRolesProposalCard, { code: botUpdateCode, streaming: false })
  assert.equal(tree.props['data-scope'], 'bot')
  assert.equal(tree.props['data-bot-id'], 'bot_arch_01')
  assert.match(textOf(tree), /伙伴：@架构师伙伴/)
  assert.match(textOf(tree), /独立开启/)
  assert.match(textOf(tree), /遇到跨模块改造先拆派/)

  const applyBtn = collectNodes(tree, n => n.type === 'Button' && n.props?.variant === 'primary')[0]
  assert.equal(applyBtn.props.disabled, false)
  applyBtn.props.onClick()
  await flush()
  tree = harness.render(DelegationRolesProposalCard, { code: botUpdateCode, streaming: false })
  assert.equal(tree.props['data-phase'], 'applied')
  assert.equal(upserts.length, 1)
  assert.equal(upserts[0].expected_version, 9)
  assert.equal(upserts[0].bot.id, 'bot_arch_01')
  assert.deepEqual(upserts[0].bot.evolution, sampleEvolution, 'scope: "bot" upsert must preserve evolution')
  assert.equal(upserts[0].bot.delegation.enabled, true)
  assert.equal(upserts[0].bot.delegation.triggerPrompt, '遇到跨模块改造先拆派')
  assert.deepEqual(upserts[0].bot.delegation.roles.map(r => r.id), ['code-review', 'sec-audit'])
  assert.equal(publishedBots, 1)
  assert.deepEqual(refreshedBotsArgs, { minIntervalMs: 0 })
  assert.ok(dirReloads >= 2)
  assert.equal(auditCalls, 1)

  const openBtn = collectNodes(tree, n => n.type === 'Button' && textOf(n).includes('去伙伴设置查看'))[0]
  assert.ok(openBtn)
  openBtn.props.onClick()
  assert.deepEqual(openedBotTarget, { botId: 'bot_arch_01', tab: 'delegation' })

  // 4) Switch same mounted card to reset-to-global (delegation: null)
  const resetCode = JSON.stringify({
    version: 1,
    scope: 'bot',
    botId: 'bot_arch_01',
    delegation: null,
  })
  harness.render(DelegationRolesProposalCard, { code: resetCode, streaming: false })
  await flush()
  tree = harness.render(DelegationRolesProposalCard, { code: resetCode, streaming: false })
  assert.match(textOf(tree), /重置为继承全局/)
  const resetBtn = collectNodes(tree, n => n.type === 'Button' && n.props?.variant === 'primary')[0]
  assert.equal(resetBtn.props.disabled, false)
  resetBtn.props.onClick()
  await flush()
  tree = harness.render(DelegationRolesProposalCard, { code: resetCode, streaming: false })
  assert.equal(tree.props['data-phase'], 'applied')
  assert.equal(upserts.length, 2)
  assert.equal(upserts[1].expected_version, 10)
  assert.equal(Object.hasOwn(upserts[1].bot, 'delegation'), true)
  assert.equal(upserts[1].bot.delegation, null)
  assert.deepEqual(upserts[1].bot.evolution, sampleEvolution, 'delegation: null reset must preserve evolution')

  // 5) Switch to unknown botId -> blocked with ERR_BOT_UNAVAILABLE and disabled confirm button
  const unknownBotCode = JSON.stringify({
    version: 1,
    scope: 'bot',
    botId: 'bot_missing_99',
    enabled: true,
  })
  harness.render(DelegationRolesProposalCard, { code: unknownBotCode, streaming: false })
  await flush()
  tree = harness.render(DelegationRolesProposalCard, { code: unknownBotCode, streaming: false })
  assert.match(textOf(tree), /ERR_BOT_UNAVAILABLE/)
  const blockedBtn = collectNodes(tree, n => n.type === 'Button' && n.props?.variant === 'primary')[0]
  assert.equal(blockedBtn.props.disabled, true)
  harness.unmount()
})

test('scope: "bot" sends expected_version optimistic lock, handles HTTP 409 without overwriting, and retries cleanly after recompute', async () => {
  const profiles = [{ id: 'builtin-claude', name: 'Claude Code', type: 'claude' }]
  const evolution = { charter: '守住主干质量', signals: [], trust_overrides: {}, daily_attention_cap: 2, category_cooldown_ms: {} }
  let serverRevision = 11
  let serverBots = [
    {
      id: 'bot_arch_01',
      name: '架构师伙伴',
      backend_key: 'claude',
      evolution: structuredClone(evolution),
      delegation: {
        enabled: null,
        triggerPrompt: null,
        roles: [{ id: 'code-review', name: '代码审查', description: '审查', targetKind: 'agent', profileId: 'builtin-claude', enabled: true }],
      },
    },
  ]
  const posted = []
  let simulateConcurrentChange = true

  const harness = createStrictReactHarness()
  const { DelegationRolesProposalCard } = buildDelegationRolesCardComponent({
    React: harness.React,
    h,
    kodeT,
    Button: 'Button',
    Failure: 'Failure',
    IconLoadingOutlineRegular: 'IconLoading',
    directory: () => ({ subscribe: () => () => {}, getSnapshot: () => ({ data: { profiles }, busy: false, error: '' }), load: async () => {} }),
    useBotsData: () => ({ bots: serverBots }),
    parseHostJson: res => res.json(),
    fetchHost: async (path, init) => {
      if (path === '/api/kode/bots' && (!init?.method || init.method === 'GET')) {
        return { ok: true, status: 200, json: async () => ({ revision: serverRevision, bots: structuredClone(serverBots) }) }
      }
      if (path === '/api/kode/delegation-roles' && (!init?.method || init.method === 'GET')) {
        return { ok: true, status: 200, json: async () => ({ revision: 3, roles: [] }) }
      }
      if (path === '/api/kode/bots' && init?.method === 'POST') {
        const body = JSON.parse(init.body)
        posted.push(body)
        if (simulateConcurrentChange) {
          simulateConcurrentChange = false
          serverRevision = 12
          serverBots[0].delegation.triggerPrompt = '别处刚刚更新的提示词'
          return { ok: false, status: 409, json: async () => ({ error: '伙伴配置已在别处更新，请重新加载后再保存。', revision: serverRevision }) }
        }
        assert.equal(body.expected_version, serverRevision)
        serverRevision++
        serverBots = serverBots.map(b => (b.id === body.bot.id ? { ...body.bot } : b))
        return { ok: true, status: 200, json: async () => ({ revision: serverRevision, saved_id: body.bot.id, bots: structuredClone(serverBots) }) }
      }
      return { ok: true, status: 200, json: async () => ({ checkedAt: Date.now(), routes: 1, issues: [] }) }
    },
  })

  const code = JSON.stringify({
    version: 1,
    scope: 'bot',
    botId: 'bot_arch_01',
    enabled: true,
    operations: [
      { op: 'create', role: { id: 'sec-audit', name: '安全审计', description: '只读审计', profileId: 'builtin-claude', readOnly: true } },
    ],
  })

  harness.render(DelegationRolesProposalCard, { code, streaming: false })
  await flush()
  let tree = harness.render(DelegationRolesProposalCard, { code, streaming: false })
  assert.equal(tree.props['data-phase'], 'pending')

  // First click sends expected_version: 11 -> server returns 409 -> card enters conflict phase without overwriting
  collectNodes(tree, n => n.type === 'Button' && n.props?.variant === 'primary')[0].props.onClick()
  await flush()
  tree = harness.render(DelegationRolesProposalCard, { code, streaming: false })
  assert.equal(tree.props['data-phase'], 'conflict')
  assert.equal(posted.length, 1)
  assert.equal(posted[0].expected_version, 11)
  assert.match(textOf(tree), /版本冲突（409）/)
  assert.match(textOf(tree), /重新加载伙伴配置并重算 Diff/)

  // Click reload & recompute -> fetches revision 12 and keeps concurrent triggerPrompt intact
  const reloadBtn = collectNodes(tree, n => n.type === 'Button' && textOf(n).includes('重新加载伙伴配置并重算 Diff'))[0]
  assert.ok(reloadBtn)
  reloadBtn.props.onClick()
  await flush()
  tree = harness.render(DelegationRolesProposalCard, { code, streaming: false })
  assert.equal(tree.props['data-phase'], 'pending')
  assert.match(textOf(tree), /r12/)

  // Second click sends expected_version: 12 -> succeeds and preserves concurrent triggerPrompt + evolution
  collectNodes(tree, n => n.type === 'Button' && n.props?.variant === 'primary')[0].props.onClick()
  await flush()
  tree = harness.render(DelegationRolesProposalCard, { code, streaming: false })
  assert.equal(tree.props['data-phase'], 'applied')
  assert.equal(posted.length, 2)
  assert.equal(posted[1].expected_version, 12)
  assert.equal(posted[1].bot.delegation.triggerPrompt, '别处刚刚更新的提示词')
  assert.deepEqual(posted[1].bot.evolution, evolution)
  harness.unmount()
})

test('Headless Chrome: R1 card zero horizontal overflow across 720/520/360px and 100% opaque backgrounds in dark & light themes over wallpaper', async t => {
  const chromePath = resolveChrome()
  if (!chromePath) return t.skip('headless Chrome is not installed')

  const profiles = [
    { id: 'builtin-claude', name: 'Claude Code', type: 'claude' },
    { id: 'builtin-dsh', name: 'DeepSeek Harness', type: 'dsh' },
    { id: 'builtin-codex', name: 'Codex', type: 'codex' },
  ]
  const bots = [
    { id: 'bot_design_01', name: '小艺', tagline: '设计走查伙伴' },
    { id: 'bot_design_old', name: '旧设计伙伴', archived: true },
  ]
  const serverDoc = {
    revision: 14,
    roles: [
      {
        id: 'code-review',
        name: '代码审查与 PR 走查',
        description: '对变更代码进行全面静态审查。',
        targetKind: 'agent',
        profileId: 'builtin-dsh',
        model: 'gpt-6.2-sol',
        reasoningEffort: 'high',
        fast: false,
        enabled: true,
      },
      {
        id: 'ui-qa',
        name: 'UI 交互走查',
        description: '检查前端组件样式和响应性。',
        targetKind: 'agent',
        profileId: 'builtin-codex',
        model: 'gpt-5.3-codex',
        enabled: true,
      },
      {
        id: 'legacy-translate',
        name: '旧版文档翻译',
        description: '旧版文档翻译职责，已由主会话承接。',
        targetKind: 'agent',
        profileId: 'builtin-codex',
        model: 'grok-4.7',
        enabled: true,
      },
    ],
  }

  const renderScenarioHtml = async (id, code, { streaming = false, postMode = 'ok', clickApply = false, clickDismiss = false, expandDesc = false } = {}) => {
    const harness = createStrictReactHarness()
    let mode = postMode
    const { DelegationRolesProposalCard } = buildDelegationRolesCardComponent({
      React: harness.React,
      h,
      kodeT,
      Button: 'Button',
      Failure: 'Failure',
      IconLoadingOutlineRegular: 'IconLoading',
      directory: () => ({ subscribe: () => () => {}, getSnapshot: () => ({ data: { profiles }, busy: false, error: '' }), load: async () => {} }),
      useBotsData: () => ({ bots }),
      refreshBots: () => Promise.resolve(),
      openSettings: () => {},
      slots: {},
      parseHostJson: res => res.json(),
      fetchHost: async (path, init) => {
        if (path === '/api/kode/bots' && (!init?.method || init.method === 'GET')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              bots: [
                {
                  ...bots[0],
                  delegation: {
                    enabled: null,
                    triggerPrompt: null,
                    roles: structuredClone(serverDoc.roles),
                  },
                },
                bots[1],
              ],
            }),
          }
        }
        if (path === '/api/kode/delegation-roles' && (!init?.method || init.method === 'GET')) {
          return { ok: true, status: 200, json: async () => structuredClone(serverDoc) }
        }
        if (path === '/api/kode/delegation-roles' && init?.method === 'POST') {
          if (mode === '409') return { ok: false, status: 409, json: async () => ({ error: '职责配置已更新，请重新加载后保存。' }) }
          return { ok: true, status: 200, json: async () => ({ revision: 15, roles: JSON.parse(init.body).roles }) }
        }
        return { ok: true, status: 200, json: async () => ({ checkedAt: Date.now(), routes: 3, issues: [] }) }
      },
    })
    let tree = harness.render(DelegationRolesProposalCard, { code, streaming })
    if (!streaming) {
      await flush()
      tree = harness.render(DelegationRolesProposalCard, { code, streaming: false })
      if (expandDesc) {
        const toggle = collectNodes(tree, n => n.type === 'button' && textOf(n).includes('展开描述变更'))[0]
        if (toggle) { toggle.props.onClick(); tree = harness.render(DelegationRolesProposalCard, { code, streaming: false }) }
      }
      if (clickApply) {
        const btn = collectNodes(tree, n => n.type === 'Button' && n.props?.variant === 'primary')[0]
        if (btn && !btn.props.disabled) {
          btn.props.onClick()
          await flush()
          tree = harness.render(DelegationRolesProposalCard, { code, streaming: false })
        }
      }
      if (clickDismiss) {
        const btn = collectNodes(tree, n => n.type === 'Button' && (textOf(n) === '取消' || textOf(n) === '暂不应用'))[0]
        if (btn) { btn.props.onClick(); tree = harness.render(DelegationRolesProposalCard, { code, streaming: false }) }
      }
    }
    harness.unmount()
    return `<div id="${id}" class="scenario-card-wrap">${vnodeToHtml(tree)}</div>`
  }

  const singleAgentCode = JSON.stringify({
    version: 1, scope: 'global', baseRevision: 14,
    operations: [{
      op: 'create',
      role: {
        id: 'security-audit-very-long-identifier-check-wrap',
        name: '安全与依赖审计',
        description: '涉及鉴权变更、依赖升级或敏感路径访问时触发，仅输出漏洞等级与最小修复建议，不直接修改源码。',
        targetKind: 'agent', profileId: 'builtin-claude', model: 'claude-sonnet-4.6',
        reasoningEffort: 'high', fast: true, permissionCeiling: 'plan', readOnly: true, maxDepth: 2, maxChildren: 4,
      },
    }],
  })
  const singleBotCode = JSON.stringify({
    version: 1, scope: 'global', baseRevision: 14,
    operations: [{
      op: 'create',
      role: {
        id: 'ui-visual-qa', name: '交互走查与视觉验收',
        description: '核查暗/亮双色对比度、360px 窄屏零溢出与交互无障碍状态。',
        targetKind: 'bot', botId: 'bot_design_01', botSessionMode: 'child', maxDepth: 2, maxChildren: 8,
      },
    }],
  })
  const batchValidCode = JSON.stringify({
    version: 1, scope: 'global', baseRevision: 14, title: '批量更新委派职责列表',
    operations: [
      {
        op: 'create',
        role: {
          id: 'security-audit', name: '安全与依赖审计',
          description: '涉及鉴权变更或依赖升级时触发只读审计。',
          targetKind: 'agent', profileId: 'builtin-claude', model: 'claude-sonnet-4.6', reasoningEffort: 'high', fast: true,
        },
      },
      {
        op: 'update', roleId: 'code-review',
        patch: { model: 'deepseek-v4.1-flash', reasoningEffort: 'medium', fast: true, description: '聚焦高风险逻辑缺陷、竞态条件与单测缺失。' },
      },
      {
        op: 'update', roleId: 'ui-qa',
        patch: { targetKind: 'bot', botId: 'bot_design_01', botSessionMode: 'child' },
      },
      { op: 'delete', roleId: 'legacy-translate' },
    ],
  })
  const batchInvalidCode = JSON.stringify({
    version: 1, scope: 'global', baseRevision: 14, title: '部分校验失败场景',
    operations: [
      {
        op: 'create',
        role: { id: 'bad-agent', name: '无效 Agent 审计', description: '测试无效 profileId。', profileId: 'builtin-unknown' },
      },
      {
        op: 'update', roleId: 'ui-qa',
        patch: { targetKind: 'bot', botId: 'bot_design_old', botSessionMode: 'child' },
      },
      { op: 'delete', roleId: 'legacy-translate' },
    ],
  })

  const botScopePolicyCode = JSON.stringify({
    version: 1, scope: 'bot', botId: 'bot_design_01', title: '为小艺开启独立委派并微调职责',
    enabled: true, triggerPrompt: '涉及双色视觉走查与对比度验收时自动拆派。',
    operations: [
      { op: 'update', roleId: 'code-review', patch: { model: 'claude-sonnet-4.6', reasoningEffort: 'high' } },
    ],
  })
  const botScopeResetCode = JSON.stringify({
    version: 1, scope: 'bot', botId: 'bot_design_01', delegation: null,
  })

  const cardsHtml = (await Promise.all([
    renderScenarioHtml('card-streaming', '{"version":1', { streaming: true }),
    renderScenarioHtml('card-single-agent', singleAgentCode),
    renderScenarioHtml('card-single-bot', singleBotCode),
    renderScenarioHtml('card-batch-pending', batchValidCode, { expandDesc: true }),
    renderScenarioHtml('card-batch-error', batchInvalidCode),
    renderScenarioHtml('card-batch-conflict', batchValidCode, { postMode: '409', clickApply: true }),
    renderScenarioHtml('card-batch-applied', batchValidCode, { clickApply: true }),
    renderScenarioHtml('card-dismissed', batchValidCode, { clickDismiss: true }),
    renderScenarioHtml('card-bot-scope-policy', botScopePolicyCode),
    renderScenarioHtml('card-bot-scope-reset', botScopeResetCode),
  ])).join('\n')

  const wallpaperSvg = encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120" viewBox="0 0 120 120">'
    + '<rect width="60" height="60" fill="#05070d"/><rect x="60" width="60" height="60" fill="#ffffff"/>'
    + '<rect y="60" width="60" height="60" fill="#ff006e"/><rect x="60" y="60" width="60" height="60" fill="#00e5ff"/>'
    + '</svg>',
  )
  const kodeCss = extractCss(stylesSource)

  const chrome = await launchHeadlessChrome({ flags: ['--window-size=1024,1400'], prefix: 'kode-dr-card-test-' })
  let ws
  try {
    const targets = await fetch(`http://127.0.0.1:${chrome.port}/json/list`).then(r => r.json())
    const pageTarget = targets.find(item => item.type === 'page') ?? targets[0]
    assert.ok(pageTarget?.webSocketDebuggerUrl)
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
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1024, height: 1400, deviceScaleFactor: 2, mobile: false })

    const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  :root {
    --dsw-alias-bg-base: #ffffff;
    --dsw-alias-bg-layer-1: #f5f6f7;
    --dsw-alias-bg-layer-2: #ffffff;
    --dsw-alias-bg-layer-3: #ebeef2;
    --dsw-alias-bg-module-platform: #f5f6f7;
    --dsw-alias-button-ghost-active-fill: #ebeef2;
    --dsw-alias-border-l2: rgba(15, 23, 42, 0.14);
    --dsw-alias-border-l3: rgba(15, 23, 42, 0.12);
    --dsw-alias-border-l4: rgba(15, 23, 42, 0.16);
    --dsw-alias-settings-card-stroke: rgba(15, 23, 42, 0.16);
    --dsw-alias-label-primary: #0f1115;
    --dsw-alias-label-secondary: #525866;
    --dsw-alias-state-business-primary: #3b71e8;
    --dsw-alias-state-done-primary: #7c3aed;
    --dsw-alias-state-success-primary: #1a7f37;
    --dsw-alias-state-warn-primary: #d97706;
    --dsw-alias-state-error-primary: #cf222e;
    --dsw-radius-md: 8px;
    --dsw-radius-lg: 12px;
  }
  body[data-ds-dark-theme] {
    --dsw-alias-bg-base: #1b1c1f;
    --dsw-alias-bg-layer-1: #232324;
    --dsw-alias-bg-layer-2: #2c2c2e;
    --dsw-alias-bg-layer-3: #353638;
    --dsw-alias-bg-module-platform: #2c2c2e;
    --dsw-alias-button-ghost-active-fill: #353638;
    --dsw-alias-border-l2: rgba(255, 255, 255, 0.18);
    --dsw-alias-border-l3: rgba(255, 255, 255, 0.16);
    --dsw-alias-border-l4: rgba(255, 255, 255, 0.22);
    --dsw-alias-settings-card-stroke: rgba(255, 255, 255, 0.2);
    --dsw-alias-label-primary: #f9fafb;
    --dsw-alias-label-secondary: #cfd3d6;
    --dsw-alias-state-business-primary: #5596ff;
    --dsw-alias-state-done-primary: #a78bfa;
    --dsw-alias-state-success-primary: #3fb950;
    --dsw-alias-state-success-secondary: #4ed17e;
    --dsw-alias-state-warn-primary: #f59e0b;
    --dsw-alias-state-warn-secondary: #f7ad31;
    --dsw-alias-state-error-primary: #f85149;
  }
  *, *::before, *::after { box-sizing: border-box; transition: none !important; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; font-size: 13px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); }
  #scene-root { padding: 20px 12px; background-image: url("data:image/svg+xml,${wallpaperSvg}"); }
  #chat-col { width: 720px; margin: 0 auto; display: flex; flex-direction: column; gap: 12px; }
  .dsh-btn { display: inline-flex; align-items: center; justify-content: center; height: 28px; padding: 0 11px; border-radius: 7px; font: inherit; font-size: 12px; font-weight: 600; cursor: pointer; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); white-space: nowrap; }
  .dsh-btn-primary { background: var(--dsw-alias-state-business-primary); border-color: transparent; color: #ffffff; }
  .dsh-btn:disabled { opacity: 0.5; cursor: not-allowed; }
  ${kodeCss}
</style>
</head>
<body data-ds-dark-theme="true">
  <div id="scene-root" data-kode-scene>
    <div id="chat-col">${cardsHtml}</div>
  </div>
</body>
</html>`

    await cdp('Page.setDocumentContent', { frameId: pageTarget.id, html })
    await flush()

    const evalJs = async expression => {
      const res = await cdp('Runtime.evaluate', { expression, returnByValue: true })
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.text)
      return res.result.value
    }

    for (const theme of ['dark', 'light']) {
      for (const width of [720, 520, 360]) {
        const metrics = await evalJs(`(() => {
          if (${JSON.stringify(theme)} === 'dark') document.body.setAttribute('data-ds-dark-theme', 'true');
          else document.body.removeAttribute('data-ds-dark-theme');
          const col = document.getElementById('chat-col');
          col.style.width = '${width}px';
          document.body.offsetHeight;

          const parseAlpha = raw => {
            const s = String(raw || '').trim();
            if (!s || s === 'transparent') return 0;
            const m = s.match(/rgba?\\([^)]+\\)/i);
            if (m) {
              const parts = s.slice(s.indexOf('(') + 1, s.lastIndexOf(')')).split(/[,/]/).map(v => v.trim());
              if (parts.length < 4) return 1;
              return parts[3].endsWith('%') ? Number(parts[3].slice(0, -1)) / 100 : Number(parts[3]);
            }
            const srgb = s.match(/color\\(srgb\\s+[\\d.]+\\s+[\\d.]+\\s+[\\d.]+(?:\\s*\\/\\s*([\\d.]+%?))?\\s*\\)/i);
            if (srgb) {
              if (!srgb[1]) return 1;
              return srgb[1].endsWith('%') ? Number(srgb[1].slice(0, -1)) / 100 : Number(srgb[1]);
            }
            return -1;
          };

          const cards = [...document.querySelectorAll('.kode-dr-card')].map(el => {
            const cs = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            const childrenOverflow = [...el.querySelectorAll('*')].filter(c => c.scrollWidth > c.clientWidth + 2 && getComputedStyle(c).overflowX === 'visible').length;
            return {
              phase: el.dataset.phase,
              width: Math.round(r.width),
              overflow: Math.max(0, el.scrollWidth - el.clientWidth),
              childrenOverflow,
              bg: cs.backgroundColor,
              alpha: parseAlpha(cs.backgroundColor),
            };
          });
          const subAlphas = [...document.querySelectorAll('.kode-dr-head,.kode-dr-body,.kode-dr-footer,.kode-dr-spec-cell,.kode-dr-desc-box,.kode-dr-item,.kode-dr-notice,.kode-dr-item-err-msg,.kode-dr-diff-desc-panel')]
            .map(el => ({ cls: el.className, bg: getComputedStyle(el).backgroundColor, alpha: parseAlpha(getComputedStyle(el).backgroundColor) }));
          return { colOverflow: Math.max(0, col.scrollWidth - col.clientWidth), cards, subAlphas };
        })()`)

        assert.equal(metrics.colOverflow, 0, `${theme} ${width}px: chat column must not overflow`)
        assert.equal(metrics.cards.length, 10)
        for (const card of metrics.cards) {
          assert.equal(card.overflow, 0, `${theme} ${width}px card(${card.phase}): zero horizontal overflow`)
          assert.equal(card.width, width, `${theme} ${width}px card(${card.phase}): fills 100% chat column width`)
          assert.equal(card.alpha, 1, `${theme} ${width}px card(${card.phase}): opaque root surface (${card.bg})`)
        }
        for (const sub of metrics.subAlphas) {
          assert.equal(sub.alpha, 1, `${theme} ${width}px sub-region (${sub.cls}): opaque surface (${sub.bg})`)
        }
      }
    }
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})
