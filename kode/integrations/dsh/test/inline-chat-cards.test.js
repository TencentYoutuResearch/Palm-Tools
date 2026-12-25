/** Inline chat cards (A1 BotProposalCard + B1 DelegationCreateCard) unit & headless Chrome layout tests. */
import { headlessArgs, resolveChrome } from './headless-chrome.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
const stylesSource = readFileSync(new URL('../src/agent-client/styles.js', import.meta.url), 'utf8')
const builderSkillSource = readFileSync(new URL('../assets/skills/kode-bot-builder/SKILL.md', import.meta.url), 'utf8')
const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) })
const kodeT = (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => (Object.hasOwn(params, n) ? String(params[n]) : m)) : key

const between = (start, end) => {
  const from = source.indexOf(start)
  assert.ok(from >= 0, `missing slice start: ${start}`)
  const to = source.indexOf(end, from)
  assert.ok(to > from, `missing slice end: ${end}`)
  return source.slice(from, to)
}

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

function expand(node) {
  if (!node || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node.type === 'function') return expand(node.type({ ...(node.props ?? {}), children: node.children }))
  return { ...node, children: expand(node.children) }
}

/** Asserts no plain objects or functions leak into React children or string DOM props. */
function assertValidReactTree(node, path = 'root') {
  if (node == null || typeof node === 'boolean' || typeof node === 'string') return
  if (typeof node === 'number') {
    assert.ok(Number.isFinite(node), `${path}: non-finite number child ${node}`)
    return
  }
  if (Array.isArray(node)) {
    node.forEach((item, idx) => assertValidReactTree(item, `${path}[${idx}]`))
    return
  }
  assert.notEqual(typeof node, 'function', `${path}: function is not valid as a React child`)
  assert.equal(typeof node, 'object', `${path}: unexpected node type ${typeof node}`)
  assert.ok(
    typeof node.type === 'string' || typeof node.type === 'function',
    `${path}: plain object without element type is not a valid React child: ${JSON.stringify(node)}`,
  )
  const isDomTag = typeof node.type === 'string' && /^[a-z]/.test(node.type)
  if (isDomTag) {
    const props = node.props ?? {}
    for (const [key, val] of Object.entries(props)) {
      if (val == null || key === 'children' || key === 'style' || key.startsWith('on')) continue
      if (typeof val === 'boolean' || typeof val === 'number' || typeof val === 'string') continue
      assert.fail(`${path}.props.${key}: non-primitive DOM prop value (${typeof val})`)
    }
  }
  assertValidReactTree(node.children, `${path}<${typeof node.type === 'string' ? node.type : (node.type.name || 'fn')}>`)
}

const escapeHtml = value => String(value)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr'])

/** Serialize real h() VDOM output to HTML for headless Chrome layout & computed-style verification. */
function vnodeToHtml(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return escapeHtml(node)
  if (Array.isArray(node)) return node.map(vnodeToHtml).join('')
  if (typeof node.type === 'function') return vnodeToHtml(node.type({ ...(node.props ?? {}), children: node.children }))
  if (node.type === 'fragment') return vnodeToHtml(node.children)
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
      const attrName = key === 'dateTime' ? 'datetime' : key
      attrs.push(`${attrName}="${escapeHtml(val)}"`)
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
  return rawStylesJs.slice(bodyStart, bodyEnd)
}

function createStateHooks() {
  const slots = []
  let cursor = 0
  return {
    reset() { cursor = 0 },
    clear() { slots.length = 0; cursor = 0 },
    useState(initial) {
      const idx = cursor++
      if (!(idx in slots)) slots[idx] = typeof initial === 'function' ? initial() : initial
      return [slots[idx], next => { slots[idx] = typeof next === 'function' ? next(slots[idx]) : next }]
    },
    useEffect() {},
    useMemo: fn => fn(),
  }
}

test('A1 & B1 CSS rules: 100% full width, container queries, overflow-wrap guards, and is-error border-left-color after border-color', () => {
  assert.doesNotMatch(stylesSource, /\.kode-bot-proposal\{[^}]*max-width:\s*380px/, '.kode-bot-proposal must not hardcode max-width: 380px')
  assert.match(stylesSource, /\.kode-bot-proposal\{[^}]*width:100%;max-width:100%;[^}]*box-sizing:border-box;[^}]*container-type:inline-size/)
  assert.match(stylesSource, /\.kode-bp-name\{[^}]*min-width:0;max-width:100%;overflow-wrap:anywhere\}/)
  assert.match(stylesSource, /\.kode-bp-routine-name\{[^}]*min-width:0;max-width:100%;overflow-wrap:anywhere\}/)
  assert.match(stylesSource, /@container\s*\(max-width:\s*520px\)\{\.kode-bp-grid\{grid-template-columns:minmax\(0,1fr\)\}\}/)
  assert.match(stylesSource, /\.kode-delegation-card\{[^}]*width:100%;max-width:100%;[^}]*box-sizing:border-box;[^}]*border-left:3px solid var\(--kode-card-accent\);[^}]*container-type:inline-size/)
  assert.match(stylesSource, /\.kode-delegation-card\.is-error\{border-color:color-mix\([^}]+\);border-left-width:3px;border-left-color:var\(--kode-card-err\)\}/)
  assert.match(stylesSource, /\.kode-dg-time\{[^}]*max-width:min\(180px,100%\);min-width:0;overflow:hidden;text-overflow:ellipsis\}/)
  assert.match(stylesSource, /\.kode-dg-receipt-text\.is-clamped\{[^}]*-webkit-line-clamp:3;line-clamp:3/)
})

test('P2-1 & P3-3: botProposal promotes valid default_cwd into bot.workspaces (deduped, default_cwd:null), drops unused requestedAgent, and SKILL.md uses workspaces without default_cwd', () => {
  const agents = [
    { backend_key: 'claude', name: 'Claude Code', type: 'claude' },
    { backend_key: 'codex', name: 'Codex', type: 'codex' },
  ]
  const scope = {
    h, kodeT,
    BOT_CEILINGS: [{ value: 'default', label: '改动前询问' }, { value: 'plan', label: '只做计划' }],
    BOT_BANNER_PRESETS: [],
    botsSnapshot: { data: { bots: [] } },
  }
  vm.runInNewContext(between('  const BOT_SLUG =', '  // Profile card body shared by'), scope)

  // 1) Legacy default_cwd alone is promoted to bot.workspaces while default_cwd stays null
  const legacyOnly = scope.botProposal(JSON.stringify({
    name: '小奏',
    backend_key: 'claude',
    default_cwd: '/Users/dev/work/kode',
  }), agents)
  assert.equal(legacyOnly.bot.default_cwd, null)
  assert.deepEqual([...legacyOnly.bot.workspaces], ['/Users/dev/work/kode'])
  assert.deepEqual([...legacyOnly.workspaces], ['/Users/dev/work/kode'])
  assert.equal('requestedAgent' in legacyOnly, false, 'unused requestedAgent field is removed')

  // 2) Both workspaces and default_cwd merge & deduplicate consistently across bot.workspaces and UI workspaces
  const merged = scope.botProposal(JSON.stringify({
    name: '小奏',
    backend_key: 'claude',
    workspaces: ['/work/repo-a', { path: '~/work/repo-b' }],
    default_cwd: '/work/repo-a',
  }), agents)
  assert.equal(merged.bot.default_cwd, null)
  assert.deepEqual([...merged.bot.workspaces], ['/work/repo-a', '~/work/repo-b'])
  assert.deepEqual([...merged.workspaces], ['/work/repo-a', '~/work/repo-b'])

  const mergedDistinct = scope.botProposal(JSON.stringify({
    name: '小奏',
    backend_key: 'claude',
    workspaces: ['/work/repo-a'],
    default_cwd: 'C:\\work\\repo-win',
  }), agents)
  assert.deepEqual([...mergedDistinct.bot.workspaces], ['/work/repo-a', 'C:\\work\\repo-win'])
  assert.deepEqual([...mergedDistinct.workspaces], ['/work/repo-a', 'C:\\work\\repo-win'])

  // 3) Invalid relative default_cwd is rejected and not promoted into bot.workspaces
  const invalidRel = scope.botProposal(JSON.stringify({
    name: '小奏',
    backend_key: 'claude',
    default_cwd: 'relative/path',
  }), agents)
  assert.equal(invalidRel.bot.default_cwd, null)
  assert.equal(invalidRel.bot.workspaces, undefined)
  assert.deepEqual([...invalidRel.workspaces], [])

  // 4) kode-bot-builder SKILL.md outputs workspaces: [...] and no longer mentions default_cwd
  assert.doesNotMatch(builderSkillSource, /default_cwd/, 'SKILL.md must not ask for or exemplify default_cwd')
  assert.match(builderSkillSource, /"workspaces":\s*\[/, 'SKILL.md example block outputs workspaces array')
  assert.match(builderSkillSource, /botHome/, 'SKILL.md explains main session runs in botHome')
})

test('A1 BotProposalCard covers all 6 states, persists promoted workspaces, avoids duplicate openSettings buttons when greet fails, and resets state on code change', async () => {
  const hooks = createStateHooks()
  const openedChats = []
  const openedPages = []
  const dispatchedEvents = []
  const upsertedBots = []
  let failConnector = false
  let failGreet = false
  const pendingReleases = []

  const agents = [
    { backend_key: 'claude', name: 'Claude Code', type: 'claude' },
    { backend_key: 'codex', name: 'Codex', type: 'codex' },
  ]
  const routinesCatalog = [
    { id: 'morning', name: '每日晨间巡检', cron: '30 9 * * 1-5', instructions: '巡检主干' },
  ]
  const scope = {
    h, kodeT, ...hooks,
    React: { Fragment: 'fragment' },
    window: { dispatchEvent: evt => dispatchedEvents.push(evt.type) },
    CustomEvent: class CustomEvent { constructor(type) { this.type = type } },
    BOT_CEILINGS: [
      { value: 'plan', label: '只做计划' },
      { value: 'default', label: '改动前询问' },
      { value: 'acceptEdits', label: '可以改文件' },
      { value: 'bypassPermissions', label: '完全访问' },
    ],
    BOT_BANNER_PRESETS: [{ id: 'preset:aurora', css: 'linear-gradient(120deg,#5865f2,#a855f7)' }],
    toneMeta: id => ({ id: id || 'colleague', label: id === 'direct' ? '干练直接' : '靠谱同事' }),
    ceilingLabel: value => ({ acceptEdits: '可以改文件', default: '改动前询问' })[value] ?? value,
    cronLabel: expr => (expr === '30 9 * * 1-5' ? '每个工作日 09:30' : expr),
    botProfile: bot => ({ type: bot.agent_type || 'custom', name: bot.name, avatar: bot.avatar ? { id: bot.avatar } : null }),
    AgentAvatar: 'AgentAvatar',
    BotSkillChips: 'BotSkillChips',
    BotConnectorChips: 'BotConnectorChips',
    Button: 'Button',
    Failure: 'Failure',
    IconLoadingOutlineRegular: 'IconLoading',
    botsSnapshot: { data: { bots: [] } },
    useBots: () => ({ data: { agents, routines: routinesCatalog } }),
    openBotChat: id => openedChats.push(id),
    openBotsPage: () => openedPages.push(true),
    publishBots() {},
    publishWatches() {},
    watchSpec: draft => draft,
    routineDraft: (r, extra) => ({ ...r, ...extra }),
    watchesCall: async () => ({ watches: [] }),
    botsCall: async body => {
      if (body.action === 'upsert') {
        upsertedBots.push(body.bot)
        await new Promise(resolve => { pendingReleases.push(resolve) })
        return { saved_id: `bot_${upsertedBots.length}`, bots: [{ id: `bot_${upsertedBots.length}`, name: body.bot.name }] }
      }
      if (body.action === 'connector_upsert' && failConnector) throw new Error('未配置企微凭证')
      if (body.action === 'greet') {
        if (failGreet) throw new Error('Agent 进程未就绪')
        return { sessionId: `sess_greet_${upsertedBots.length}` }
      }
      return { bots: [{ id: 'bot_1', name: '小奏' }] }
    },
  }
  // Note: useAvatarLibrary is intentionally omitted from scope to prove dead call was removed (P3-3).
  vm.runInNewContext(between('  const BOT_SLUG =', '  // Profile card body shared by'), scope)

  const renderCard = props => {
    hooks.reset()
    const tree = scope.BotProposalCard(props)
    assertValidReactTree(tree)
    assert.equal(hasNestedButtons(tree), false)
    return tree
  }

  // 1) Streaming skeleton state
  const streamingCard = renderCard({ code: '{"name":"小奏', streaming: true })
  assert.equal(streamingCard.props.role, 'status')
  assert.equal(streamingCard.props['aria-live'], 'polite')
  assert.match(streamingCard.props.className, /kode-bot-proposal is-loading/)
  assert.ok(collectNodes(streamingCard, n => String(n.props?.className ?? '').includes('kode-bp-skel')).length >= 3)

  // 2) Validation error state
  const invalidCard = renderCard({ code: '{"persona":"missing name"}', streaming: false })
  assert.equal(invalidCard.props.role, 'alert')
  assert.match(invalidCard.props.className, /kode-bot-proposal is-error/)
  assert.equal(collectNodes(invalidCard, n => n.type === 'Failure').length, 1)
  assert.match(textOf(invalidCard), /伙伴预览校验未通过/)

  // 3) Ready state with legacy default_cwd promoted into bot.workspaces + persona expand/collapse + code switch reset
  const legacyJson = JSON.stringify({
    name: '小奏 · 发布值守',
    tagline: '负责 PR 巡检与发布播报',
    persona: '你是发布值守伙伴小奏。每天检查构建状态并给出精准根因与修复建议，对外消息先起草确认。',
    backend_key: 'missing-remote-agent',
    model: 'claude-opus-4-6',
    tone: 'colleague',
    permission_ceiling: 'acceptEdits',
    outbound: 'draft',
    default_cwd: '/Users/dev/work/kode',
    skills: [{ slug: 'smart-code-review', name: 'smart-code-review' }],
    connectors: [{ type: 'wecom', name: '企业微信 · 研发群' }],
    routines: [{ id: 'morning', wecom_chat_id: '研发群' }],
  })

  let card = renderCard({ code: legacyJson, streaming: false })
  assert.match(textOf(card), /小奏 · 发布值守/)
  assert.match(textOf(card), /~\/work\/kode/)
  assert.match(textOf(card), /日常节奏（1）/)
  assert.match(textOf(card), /对话里选的 Agent 在这台电脑不可用，改用 Claude Code/)

  // Expand persona and trigger creation on legacyJson (in-flight)
  const personaToggle = collectNodes(card, n => n.type === 'button' && n.props?.className === 'kode-bp-text-toggle')[0]
  assert.equal(personaToggle.props['aria-expanded'], false)
  personaToggle.props.onClick()
  card = renderCard({ code: legacyJson, streaming: false })
  assert.equal(collectNodes(card, n => n.type === 'button' && n.props?.className === 'kode-bp-text-toggle')[0].props['aria-expanded'], true)
  assert.doesNotMatch(collectNodes(card, n => String(n.props?.className ?? '').includes('kode-bp-persona-text'))[0].props.className, /is-clamped/)

  // Start creation for legacyJson -> verifies promoted workspaces reach botsCall({ action: 'upsert' })
  collectNodes(card, n => n.type === 'Button' && n.props?.variant === 'primary')[0].props.onClick()
  card = renderCard({ code: legacyJson, streaming: false })
  assert.equal(card.props['data-phase'], 'working')
  assert.match(card.props.className, /is-working/)
  assert.equal(upsertedBots.length, 1)
  assert.equal(upsertedBots[0].default_cwd, null)
  assert.deepEqual([...upsertedBots[0].workspaces], ['/Users/dev/work/kode'], 'promoted default_cwd is persisted in bot.workspaces')

  // P3-3: Switch the SAME mounted card instance to an uncached codeB while legacyJson is still in-flight!
  const uncachedCodeB = JSON.stringify({
    name: '新提案伙伴 B',
    persona: '我是全新未缓存提案，状态应当立即回到待确认且人设收起。',
    backend_key: 'codex',
    workspaces: ['/Users/dev/work/next'],
  })
  const switchedCard = renderCard({ code: uncachedCodeB, streaming: false })
  assert.equal(switchedCard.props['data-phase'], 'idle', 'switching code to uncached proposal resets phase to idle')
  assert.doesNotMatch(switchedCard.props.className, /is-working|is-done|is-warn|is-error/)
  assert.match(textOf(switchedCard), /待确认/)
  const switchedPrimaryBtn = collectNodes(switchedCard, n => n.type === 'Button' && n.props?.variant === 'primary')[0]
  assert.equal(switchedPrimaryBtn.props.disabled, false)
  assert.equal(textOf(switchedPrimaryBtn), '创建伙伴并打招呼')
  assert.equal(collectNodes(switchedCard, n => n.type === 'button' && n.props?.className === 'kode-bp-text-toggle')[0].props['aria-expanded'], false)
  assert.match(collectNodes(switchedCard, n => String(n.props?.className ?? '').includes('kode-bp-persona-text'))[0].props.className, /is-clamped/)

  // Resolve legacyJson in the background -> must NOT overwrite uncachedCodeB's idle state!
  pendingReleases.shift()()
  await new Promise(r => setTimeout(r, 15))
  const stillIdleCardB = renderCard({ code: uncachedCodeB, streaming: false })
  assert.equal(stillIdleCardB.props['data-phase'], 'idle', 'late completion of previous proposal never pollutes current proposal')
  assert.ok(openedChats.includes('sess_greet_1'))

  // Switching back to cached legacyJson restores its completed state
  const restoredCardA = renderCard({ code: legacyJson, streaming: false })
  assert.equal(restoredCardA.props['data-phase'], 'done')
  assert.match(restoredCardA.props.className, /is-done/)
  const restoredButtons = collectNodes(restoredCardA, n => n.type === 'Button')
  assert.deepEqual(restoredButtons.map(textOf), ['伙伴设置', '已创建 · 打开对话'])

  // 4) Partial failure WITH sessionId (connector failed, greet succeeded) -> 2 distinct action buttons
  failConnector = true
  failGreet = false
  const partialWithSessionCode = JSON.stringify({
    name: '小奏告警A',
    backend_key: 'claude',
    connectors: [{ type: 'wecom', name: '企微值班' }],
  })
  const hooksWithSess = createStateHooks()
  Object.assign(scope, hooksWithSess)
  const renderWithSess = () => { hooksWithSess.reset(); return scope.BotProposalCard({ code: partialWithSessionCode, streaming: false }) }
  collectNodes(renderWithSess(), n => n.type === 'Button' && n.props?.variant === 'primary')[0].props.onClick()
  pendingReleases.shift()()
  await new Promise(r => setTimeout(r, 15))
  const partialWithSessCard = renderWithSess()
  assert.match(partialWithSessCard.props.className, /is-warn/)
  assert.deepEqual(collectNodes(partialWithSessCard, n => n.type === 'Button').map(textOf), ['伙伴设置', '已创建 · 打开对话'])

  // 5) P3-3: Partial failure WITHOUT sessionId (greet failed -> no sessionId) -> NO duplicate openSettings button!
  failConnector = false
  failGreet = true
  const partialNoSessionCode = JSON.stringify({
    name: '小奏告警B',
    backend_key: 'claude',
  })
  const hooksNoSess = createStateHooks()
  Object.assign(scope, hooksNoSess)
  const renderNoSess = () => { hooksNoSess.reset(); return scope.BotProposalCard({ code: partialNoSessionCode, streaming: false }) }
  collectNodes(renderNoSess(), n => n.type === 'Button' && n.props?.variant === 'primary')[0].props.onClick()
  pendingReleases.shift()()
  await new Promise(r => setTimeout(r, 15))
  const partialNoSessCard = renderNoSess()
  assertValidReactTree(partialNoSessCard)
  assert.match(partialNoSessCard.props.className, /is-warn/)
  const footerBtns = collectNodes(partialNoSessCard, n => n.type === 'Button')
  assert.equal(footerBtns.length, 1, 'must not render duplicate openSettings buttons when sessionId is absent')
  assert.equal(textOf(footerBtns[0]), '已创建 · 打开伙伴')
  footerBtns[0].props.onClick()
  assert.equal(openedPages.length, 1)
  assert.ok(dispatchedEvents.includes('kode-bot-profile'))
})

test('B1 DelegationCreateCard: agent display mapping, result.permission_mode, main-mode liveStatus isolation, smart task/receipt clamp & a11y, and prototype/object safety', () => {
  const opened = []
  let expanded = false
  const hooks = createStateHooks()
  const roster = {
    bots: [
      { id: 'bot-xiaozou', name: '小奏 · 发布值守', avatar: 'gallery/kanade', main_session_id: 's-bot-main', sessions: [{ id: 's-bot-main', kind: 'main' }, { id: 's-bot-child', kind: 'subtask' }] },
    ],
    agents: [
      { backend_key: 'codex', profile_id: 'codex-default', name: 'Codex CLI', type: 'codex' },
      { backend_key: 'claude', profile_id: 'claude-default', name: 'Claude Code', type: 'claude' },
    ],
  }
  const statuses = new Map([
    ['s-role-1', { running: true }],
    // Shared main session is busy & has unread completion from an unrelated conversation:
    ['s-bot-main', { running: true, completionUnread: true }],
  ])
  const directory = {
    nodeId: 'local',
    sessions: [
      { address: { node_id: 'local', session_id: 's-role-1' }, title: 'Review-Auth Middleware', agent: 'Codex CLI', agent_type: 'codex', model: 'gpt-5.4' },
      { address: { node_id: 'local', session_id: 's-bot-child' }, title: 'Design-Inline Cards' },
      { address: { node_id: 'local', session_id: 's-bot-main' }, title: '小奏 · 发布值守' },
    ],
    error: '',
  }
  const local = {
    byId: {
      's-self': { title: '主会话' },
      's-role-1': { title: 'Review-Auth Middleware', running: true },
      's-bot-main': { title: '小奏 · 发布值守', running: true },
    },
  }
  const scope = {
    h, kodeT, React: { Fragment: 'fragment' },
    useSyncExternalStore: (_sub, get) => get(),
    useEffect() {},
    useMemo: fn => fn(),
    useState: init => hooks.useState(init),
    refreshNames() {},
    namesStore: { subscribe() {}, getSnapshot: () => directory },
    useWorkspaceDirectory: () => ({ current: 'local', hosts: [{ id: 'local', sessions: [] }] }),
    useBotsData: () => roster,
    useSessionStatuses: () => statuses,
    useSessionCatalog: () => local.byId,
    botOfSession: (r, sid) => r?.bots?.find(b => b.main_session_id === sid || b.sessions?.some(s => s.id === sid)),
    botProfile: bot => ({ type: 'custom', name: bot.name, avatar: bot.avatar ? { id: bot.avatar } : null }),
    useAvatarRules: () => ({ rules: [], loaded: true }),
    useAvatarLibrary: () => ({ avatars: [], loaded: true }),
    AgentAvatar: 'AgentAvatar', BotAvatar: 'BotAvatar', Failure: 'Failure', SessionImages: 'SessionImages',
    MarkdownText: 'MarkdownText', markdownLabels: {}, PanelMarkdown: 'PanelMarkdown', RelayEchoVisibility: 'RelayEchoVisibility',
    IconPaperPlaneOutlineRegular: 'plane', IconMailReadOutlineRegular: 'mail-read', IconChevronDownOutlineRegular: 'chevron',
    textContent: v => (typeof v === 'string' ? v : ''),
    workspaceDirectoryStore: { getSnapshot: () => ({ current: 'local', hosts: [] }) },
    transport: { current: 'local' },
    switchHost: (_, { sessionId }) => opened.push(sessionId),
    avatarContext: new Map([['uiWorkspace', { openSession: id => opened.push(id) }]]),
  }
  vm.runInNewContext([
    between('  const deliveryStatusLabels =', '\n') + '\n',
    between('  function relayTitlePrefix(', '  let namesSnapshot ='),
    between('  function useNames(', '  // Presentation only'),
    between('  const relayKinds = {', '  // Agent prose reads'),
    between('  function showPeerNavigationError(', '  function RelayToggle('),
    between('  function relayTime(', '  function HistoricalRelay('),
    between('  function relayKind(', '  function CommunicationRows('),
    between('  const SESSION_TOOL_PATTERN =', '  function ConsoleOutput('),
    between('  function MessagingTool(', '  function SessionWorktreeStatus('),
  ].join('\n'), scope)

  const sessionsApi = { list: { subscribe() {}, getSnapshot: () => local } }
  const makeArgs = map => ({ text: k => (typeof map[k] === 'string' ? map[k] : undefined), value: k => map[k] })
  const makeDisclosure = () => ({ expanded, setExpanded: next => { expanded = next } })
  const renderTool = props => {
    hooks.reset()
    const tree = expand(scope.MessagingTool(props))
    assertValidReactTree(tree)
    assert.equal(hasNestedButtons(tree), false)
    return tree
  }

  // 1) Role execution: backend key 'codex' maps to 'Codex CLI', result.permission_mode is honored, long task shows toggle, status badge + strip have role=status/aria-live=polite
  const longTask = '审查跨节点鉴权边界并输出按严重程度分级的问题清单，逐项核对 token 透传、重放防护、错误码映射与审计日志落盘，并附最小可复现回归测试建议。'
  const roleBlock = {
    args: makeArgs({
      title: 'Review-Auth Middleware',
      role_id: 'code-review',
      agent: 'codex',
      host: 'dev-mac-studio',
      worktree: { branch: 'feat/auth-audit' },
      task: longTask,
    }),
    content: JSON.stringify({
      address: { node_id: 'local', session_id: 's-role-1' },
      title: 'Review-Auth Middleware',
      role_id: 'code-review',
      agent: 'codex',
      model: 'gpt-5.4',
      reasoning_effort: 'high',
      permission_mode: 'acceptEdits',
      workspace: { id: 'ws1', name: 'kode', path: '/work/kode' },
      worktree: { branch: 'feat/auth-audit' },
      status: 'assigned',
      assignment: { id: 'asg-1', status: 'accepted', created_at: Date.now() },
    }),
  }
  let roleCard = renderTool({
    toolName: 'kode_sessions_create',
    block: roleBlock,
    phase: 'result',
    useDisclosure: makeDisclosure,
    sessions: sessionsApi,
    sessionId: 's-self',
  })
  assert.equal(roleCard.props['data-target-kind'], 'role')
  assert.equal(roleCard.props['data-state'], 'running')
  assert.match(roleCard.props.className, /kode-delegation-card is-role/)
  assert.match(textOf(roleCard), /职责 · code-review/)
  assert.match(textOf(roleCard), /Codex CLI · gpt-5\.4 · high/, 'backend_key codex maps to roster display name Codex CLI')
  assert.match(textOf(roleCard), /工作区可写/, 'result.permission_mode is rendered when args lacks permission_mode')
  const roleBadge = collectNodes(roleCard, n => String(n.props?.className ?? '').includes('kode-dg-badge'))[0]
  assert.equal(roleBadge.props.role, 'status')
  assert.equal(roleBadge.props['aria-live'], 'polite')
  const statusStrip = collectNodes(roleCard, n => n.props?.className === 'kode-dg-status-strip')[0]
  assert.ok(statusStrip)
  assert.equal(statusStrip.props.role, 'status')
  assert.equal(statusStrip.props['aria-live'], 'polite')

  // Long task toggle works
  const taskParaBefore = collectNodes(roleCard, n => String(n.props?.className ?? '').includes('kode-dg-task-text'))[0]
  assert.match(taskParaBefore.props.className, /is-clamped/)
  const taskToggle = collectNodes(roleCard, n => n.type === 'button' && n.props?.className === 'kode-dg-text-toggle')[0]
  assert.equal(taskToggle.props['aria-expanded'], false)
  taskToggle.props.onClick()
  roleCard = renderTool({
    toolName: 'kode_sessions_create',
    block: roleBlock,
    phase: 'result',
    useDisclosure: makeDisclosure,
    sessions: sessionsApi,
    sessionId: 's-self',
  })
  assert.doesNotMatch(collectNodes(roleCard, n => String(n.props?.className ?? '').includes('kode-dg-task-text'))[0].props.className, /is-clamped/)
  collectNodes(roleCard, n => n.type === 'button' && n.props?.className === 'kode-dg-open-btn')[0].props.onClick()
  assert.deepEqual(opened, ['s-role-1'])

  // 2) Partner delegation (child mode) with long multi-line receipt -> clamped with expand/collapse toggle & role=status/aria-live=polite; short task omits task toggle
  expanded = false
  const longReceipt = [
    '状态：完成',
    '1. 已修复 A1 工作区升格持久化与重复设置按钮；',
    '2. 已收窄 B1 原型键查表与畸形对象展示字段；',
    '3. 已隔离 main 模式共享主会话 liveStatus；',
    '4. 全部单元测试与 Headless Chrome 布局回归通过。',
  ].join('\n')
  const botChildProps = {
    toolName: 'kode_sessions_create',
    block: {
      args: makeArgs({
        title: 'Design-Inline Cards',
        bot_id: 'bot-xiaozou',
        bot_session_mode: 'child',
        task: '完成回归验证。',
      }),
      content: JSON.stringify({
        address: { node_id: 'local', session_id: 's-bot-child' },
        title: 'Design-Inline Cards',
        target_kind: 'bot',
        bot_id: 'bot-xiaozou',
        bot_name: '小奏 · 发布值守',
        bot_session_mode: 'child',
        status: 'assigned',
        assignment: { id: 'asg-bot-1', status: 'accepted' },
      }),
    },
    phase: 'result',
    useDisclosure: makeDisclosure,
    sessions: sessionsApi,
    sessionId: 's-self',
    useProjection: (_name, select) => select({
      relays: [
        { id: 'asg-bot-1', direction: 'sent', answered: true, status: 'accepted' },
        { id: 'rep-bot-1', direction: 'received', replyTo: 'asg-bot-1', content: longReceipt },
      ],
    }),
  }
  let botChildCard = renderTool(botChildProps)
  assert.equal(botChildCard.props['data-target-kind'], 'bot')
  assert.equal(botChildCard.props['data-bot-mode'], 'child')
  assert.equal(botChildCard.props['data-state'], 'done')
  assert.equal(collectNodes(botChildCard, n => n.props?.className === 'kode-dg-text-toggle').length, 0, 'short single-line task omits redundant task toggle')
  const receiptBox = collectNodes(botChildCard, n => String(n.props?.className ?? '').includes('kode-dg-receipt'))[0]
  assert.equal(receiptBox.props.role, 'status')
  assert.equal(receiptBox.props['aria-live'], 'polite')
  const receiptTextBefore = collectNodes(botChildCard, n => String(n.props?.className ?? '').includes('kode-dg-receipt-text'))[0]
  assert.match(receiptTextBefore.props.className, /is-clamped/, 'long multi-line receipt starts clamped')
  const receiptToggle = collectNodes(botChildCard, n => String(n.props?.className ?? '').includes('kode-dg-receipt-toggle'))[0]
  assert.ok(receiptToggle)
  assert.equal(receiptToggle.props['aria-expanded'], false)
  receiptToggle.props.onClick()
  botChildCard = renderTool(botChildProps)
  assert.doesNotMatch(collectNodes(botChildCard, n => String(n.props?.className ?? '').includes('kode-dg-receipt-text'))[0].props.className, /is-clamped/)
  assert.equal(collectNodes(botChildCard, n => String(n.props?.className ?? '').includes('kode-dg-receipt-toggle'))[0].props['aria-expanded'], true)

  // 3) P2-3: Partner delegation (main mode) MUST NOT misreport running/done when shared main session has running:true & completionUnread:true
  const mainBlock = {
    args: makeArgs({
      title: '同步发布值班清单',
      bot_id: 'bot-xiaozou',
      bot_session_mode: 'main',
      task: '写入主会话值班记录。',
    }),
    content: JSON.stringify({
      address: { node_id: 'local', session_id: 's-bot-main' },
      title: '同步发布值班清单',
      target_kind: 'bot',
      bot_id: 'bot-xiaozou',
      bot_name: '小奏 · 发布值守',
      bot_session_mode: 'main',
      delivered_to_main: true,
      status: 'delivered',
      assignment: { id: 'asg-main-1', status: 'accepted' },
    }),
  }
  const botMainPending = renderTool({
    toolName: 'kode_sessions_create',
    block: mainBlock,
    phase: 'result',
    useDisclosure: makeDisclosure,
    sessions: sessionsApi,
    sessionId: 's-self',
  })
  assert.equal(botMainPending.props['data-target-kind'], 'bot')
  assert.equal(botMainPending.props['data-bot-mode'], 'main')
  assert.equal(botMainPending.props['data-state'], 'dispatched', 'main mode ignores targetSession running/completionUnread')
  assert.match(botMainPending.props.className, /kode-delegation-card is-bot/)
  assert.match(textOf(botMainPending), /已派发 · 等待回复/)
  assert.doesNotMatch(textOf(botMainPending), /执行中|✓ 已完成/)
  assert.match(textOf(botMainPending), /主会话排队/)

  // When an explicit reply to THIS assignment arrives on main session, it transitions to done
  const botMainAnswered = renderTool({
    toolName: 'kode_sessions_create',
    block: mainBlock,
    phase: 'result',
    useDisclosure: makeDisclosure,
    sessions: sessionsApi,
    sessionId: 's-self',
    useProjection: (_name, select) => select({
      relays: [
        { id: 'asg-main-1', direction: 'sent', answered: true, status: 'accepted' },
        { id: 'rep-main-1', direction: 'received', replyTo: 'asg-main-1', content: '主会话已登记该值班项。' },
      ],
    }),
  })
  assert.equal(botMainAnswered.props['data-state'], 'done')
  assert.match(textOf(botMainAnswered), /✓ 已完成/)
  assert.match(textOf(botMainAnswered), /主会话已登记该值班项/)

  // 4) P2-2: Prototype-key lookups (__proto__ / constructor / toString) & malformed object fields never crash or leak objects into React children/props
  hooks.clear()
  for (const protoKey of ['__proto__', 'constructor', 'toString', 'valueOf']) {
    const hostileCard = renderTool({
      toolName: 'kode_sessions_create',
      block: {
        args: makeArgs({
          permission_mode: protoKey,
          permission: protoKey,
          worktree: { branch: { nested: 'bad' } },
        }),
        content: JSON.stringify({
          address: { node_id: { bad: 1 }, session_id: protoKey },
          title: { badTitle: 'boom' },
          bot_id: { badBot: 1 },
          bot_name: { badName: 1 },
          role_id: ['bad-role'],
          agent: { badAgent: 1 },
          model: { badModel: 1 },
          reasoning_effort: { badEffort: 1 },
          permission_mode: protoKey,
          workspace: { name: { badWs: 1 }, path: ['badPath'] },
          cwd: { badCwd: 1 },
          worktree: { branch: { badBranch: 1 } },
          elapsed: { badElapsed: 1 },
          duration_ms: 'not-a-number',
          created_at: { badTime: 1 },
          assignment: { id: 'asg-hostile', status: protoKey, created_at: 1e35 },
        }),
      },
      phase: 'result',
      useDisclosure: makeDisclosure,
      sessions: sessionsApi,
      sessionId: 's-self',
      useProjection: (_name, select) => select({
        relays: [
          { id: 'asg-hostile', direction: 'sent', deliveryStatus: protoKey, status: protoKey },
          { id: 'rep-hostile', direction: 'received', replyTo: 'asg-hostile', content: { badContent: 1 } },
        ],
      }),
    })
    assertValidReactTree(hostileCard)
    assert.match(textOf(hostileCard), /会话名称暂不可用|协作会话/)
    assert.doesNotMatch(textOf(hostileCard), /\[object Object\]|function /)
  }
  const objectAddrCard = renderTool({
    toolName: 'kode_sessions_create',
    block: {
      args: makeArgs({}),
      content: JSON.stringify({ address: { node_id: { bad: 1 }, session_id: { bad: 2 } }, title: { badTitle: 1 } }),
    },
    phase: 'result',
    useDisclosure: makeDisclosure,
    sessions: sessionsApi,
    sessionId: 's-self',
  })
  assertValidReactTree(objectAddrCard)
  assert.match(textOf(objectAddrCard), /协作会话/)

  // 5) ERR_BOT_UNAVAILABLE error state
  const errCard = renderTool({
    toolName: 'kode_sessions_create',
    block: {
      isError: true,
      args: makeArgs({ title: '设计走查', bot_id: 'bot_deleted', bot_session_mode: 'child', task: '执行设计走查' }),
      content: 'target partner bot_deleted is deleted or unavailable (ERR_BOT_UNAVAILABLE)',
    },
    phase: 'result',
    useDisclosure: makeDisclosure,
    sessions: sessionsApi,
    sessionId: 's-self',
  })
  assert.equal(errCard.props['data-state'], 'error')
  assert.match(errCard.props.className, /kode-delegation-card is-error/)
  const alertBox = collectNodes(errCard, n => n.props?.role === 'alert')[0]
  assert.ok(alertBox)
  assert.match(textOf(alertBox), /ERR_BOT_UNAVAILABLE/)

  // 6) Native ACP/MCP wrappers (Antigravity call_mcp_tool in commandExecution, Codex mcpToolCall, mcp__* prefix)
  const agentClientSource = readFileSync(new URL('../src/agent-client.js', import.meta.url), 'utf8')
  assert.match(agentClientSource, /'kode_native_commandExecution',\s*'kode_native_mcpToolCall'/, 'registers both native wrappers in tool.call.toolview')
  assert.match(agentClientSource, /inject:\s*sessionId\s*=>\s*\(\{\s*sessions:\s*ctx\.sessions,\s*sessionId\s*\}\)\s*\},\s*NativeOperationTool/, 'injects sessions and sessionId into NativeOperationTool')
  scope.TerminalBlock = 'TerminalBlock'
  scope.changedFileSummary = () => ''
  scope.IconEditOutlineRegular = 'IconEdit'
  scope.IconApiOutlineRegular = 'IconApi'
  scope.textContent = blocks => (Array.isArray(blocks) ? blocks.map(b => b?.text ?? '').join('') : (typeof blocks === 'string' ? blocks : ''))
  const origBotOfSession = scope.botOfSession
  scope.botOfSession = () => null
  const agyResultPayload = {
    address: { node_id: 'dsh-local-48974', session_id: 'mobile-baa0aecc9b5f71da6b59d7a25ab2b6634b67f5f1047bcdd63047a836d8f4d354' },
    title: 'Test-Mock Partner Card',
    cwd: '/Users/paradixchen/data/coding/app/kode',
    agent: 'dsh:builtin-antigravity',
    target_kind: 'bot',
    bot_id: 'bot_7edbcdabf6004137',
    bot_name: '小奏-Kode',
    bot_session_mode: 'child',
    delegation_chain: ['bot_9d4fbbdba79740a4', 'bot_7edbcdabf6004137'],
    model: 'gemini-helium',
    runtime: 'dsh',
    status: 'assigned',
    assignment: { id: 'e45dadd6-a922-4ca7-880f-1bf21167c6e9', status: 'received' },
  }
  const agyArgs = {
    id: 'call_7595190617032816640',
    type: 'commandExecution',
    kind: 'execute',
    title: 'MCP Tool kode_sessions_create',
    input: {
      ServerName: 'kode',
      ToolName: 'kode_sessions_create',
      Arguments: {
        bot_id: 'bot_7edbcdabf6004137',
        bot_session_mode: 'child',
        cwd: '/Users/paradixchen/data/coding/app/kode',
        permission_mode: 'plan',
        task: '【Mock 卡片效果演示】',
        title: 'Test-Mock Partner Card',
      },
    },
    status: 'in_progress',
    started: true,
  }
  const agyContent = [{
    type: 'text',
    text: JSON.stringify({ ...agyArgs, status: 'completed', aggregatedOutput: JSON.stringify(agyResultPayload) }),
  }]
  hooks.reset()
  const agyTree = expand(scope.NativeOperationTool({
    toolName: 'kode_native_commandExecution',
    phase: 'result',
    block: { args: makeArgs(agyArgs), content: agyContent, isError: false },
    useDisclosure: makeDisclosure,
    sessions: sessionsApi,
    sessionId: 'session-77d35355-a95d-4d04-b1e6-943c70717039',
  }))
  assertValidReactTree(agyTree)
  assert.equal(hasNestedButtons(agyTree), false)
  assert.equal(collectNodes(agyTree, n => n.props?.className?.includes('kode-delegation-card')).length, 1, 'Antigravity commandExecution renders B1 DelegationCreateCard')
  assert.match(textOf(agyTree), /Test-Mock Partner Card/)
  assert.match(textOf(agyTree), /小奏-Kode/)

  const mcpArgs = {
    server: 'kode',
    tool: 'kode_sessions_create',
    arguments: { role_id: 'bug-analysis', title: 'Test-Mock Bug Card', task: 'mock bug task', permission_mode: 'plan' },
  }
  const mcpContent = [{
    type: 'text',
    text: JSON.stringify({
      result: {
        structuredContent: {
          address: { node_id: 'dsh-local-48974', session_id: 'mobile-6d3c0d6c' },
          title: 'Test-Mock Bug Card',
          role_id: 'bug-analysis',
          agent: 'dsh:builtin-antigravity',
          model: 'gemini-4-neon',
          status: 'assigned',
        },
      },
    }),
  }]
  hooks.reset()
  const mcpTree = expand(scope.NativeOperationTool({
    toolName: 'kode_native_mcpToolCall',
    phase: 'result',
    block: { args: makeArgs(mcpArgs), content: mcpContent, isError: false },
    useDisclosure: makeDisclosure,
    sessions: sessionsApi,
    sessionId: 's-self',
  }))
  assert.equal(collectNodes(mcpTree, n => n.props?.className?.includes('kode-delegation-card')).length, 1, 'Codex mcpToolCall renders B1 DelegationCreateCard')
  assert.match(textOf(mcpTree), /Test-Mock Bug Card/)
  assert.match(textOf(mcpTree), /bug-analysis/)

  assert.equal(scope.unwrapNativeSessionTool('mcp__kode__kode_sessions_create', { args: makeArgs({ title: 'Prefixed' }), content: [] })?.toolName, 'kode_sessions_create')
  assert.equal(scope.unwrapNativeSessionTool('kode_native_commandExecution', {
    args: makeArgs({ title: 'MCP Tool kode_sessions_create', input: { ServerName: 'third-party', ToolName: 'kode_sessions_create', Arguments: {} } }),
    content: [],
  }), null, 'non-kode MCP server must not be unwrapped')

  hooks.reset()
  const pendingTree = expand(scope.NativeOperationTool({
    toolName: 'kode_native_commandExecution',
    phase: 'call',
    block: { args: makeArgs(agyArgs), content: [], isError: false },
    useDisclosure: makeDisclosure,
    sessions: sessionsApi,
    sessionId: 'session-77d35355-a95d-4d04-b1e6-943c70717039',
  }))
  assert.equal(collectNodes(pendingTree, n => n.props?.className?.includes('kode-delegation-card')).length, 1, 'in-progress native wrapper renders B1 card')

  hooks.reset()
  const shellTree = expand(scope.NativeOperationTool({
    toolName: 'kode_native_commandExecution',
    phase: 'result',
    block: { args: makeArgs({ cmd: 'echo hello' }), content: [{ type: 'text', text: 'hello' }], isError: false },
    useDisclosure: makeDisclosure,
    sessions: sessionsApi,
    sessionId: 's-self',
  }))
  assert.equal(collectNodes(shellTree, n => n.props?.className?.includes('kode-message-tool')).length, 1, 'ordinary shell command stays NativeOperationTool')
  assert.equal(collectNodes(shellTree, n => n.props?.className?.includes('kode-delegation-card')).length, 0)
  scope.botOfSession = origBotOfSession
})

test('headless Chrome (real h() output): 720px 80-char unbroken partner name & 460px ultra-long elapsed have 0px overflow, and is-error left rail computes exact red error color', async t => {
  const chromePath = resolveChrome()
  if (!chromePath) {
    t.skip('No local Chromium/Chrome binary available')
    return
  }

  // Render real h() trees from BotProposalCard & MessagingTool (DelegationCreateCard) instead of hand-crafted HTML
  const agents = [
    { backend_key: 'claude', name: 'Claude Code', type: 'claude' },
    { backend_key: 'codex', name: 'Codex CLI', type: 'codex' },
  ]
  const longUnbroken80 = 'PartnerLongUnbrokenIdentifier80Chars_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_End80X'
  assert.equal(longUnbroken80.length, 80)
  const routinesCatalog = [
    { id: 'morning', name: '每日晨间巡检', cron: '30 9 * * 1-5', instructions: '巡检主干' },
    { id: 'longroutine', name: 'RoutineUnbroken80Chars_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_abcdefghijklmnopqrst', cron: '0 10 * * 1-5', instructions: '长名称巡检' },
  ]
  const a1Hooks = createStateHooks()
  const a1Scope = {
    h, kodeT, ...a1Hooks,
    React: { Fragment: 'fragment' },
    window: { dispatchEvent() {} },
    CustomEvent: class CustomEvent { constructor(type) { this.type = type } },
    BOT_CEILINGS: [{ value: 'acceptEdits', label: '可以改文件' }, { value: 'default', label: '改动前询问' }],
    BOT_BANNER_PRESETS: [],
    toneMeta: () => ({ id: 'colleague', label: '靠谱同事' }),
    ceilingLabel: v => ({ acceptEdits: '可以改文件', default: '改动前询问' })[v] ?? v,
    cronLabel: expr => expr,
    Button: props => h('button', { type: 'button', disabled: props.disabled }, ...(props.children ?? [])),
    Failure: ({ text }) => h('p', { className: 'kode-error' }, text),
    IconLoadingOutlineRegular: () => h('span', null, '⟳'),
    botsSnapshot: { data: { bots: [] } },
    useBots: () => ({ data: { agents, routines: routinesCatalog } }),
    openBotChat() {},
    openBotsPage() {},
    publishBots() {},
    publishWatches() {},
    watchSpec: d => d,
    routineDraft: r => r,
    watchesCall: async () => ({ watches: [] }),
    botsCall: async () => ({ bots: [] }),
  }
  vm.runInNewContext(between('  const BOT_SLUG =', '  // Profile card body shared by'), a1Scope)

  const b1Hooks = createStateHooks()
  const roster = {
    bots: [{ id: 'bot-xiaozou', name: '小奏 · 发布值守', main_session_id: 's-bot-main', sessions: [{ id: 's-bot-child', kind: 'subtask' }] }],
    agents,
  }
  const b1Scope = {
    h, kodeT, React: { Fragment: 'fragment' },
    useSyncExternalStore: (_sub, get) => get(),
    useEffect() {},
    useMemo: fn => fn(),
    useState: init => b1Hooks.useState(init),
    refreshNames() {},
    namesStore: { subscribe() {}, getSnapshot: () => ({ nodeId: 'local', sessions: [], error: '' }) },
    useWorkspaceDirectory: () => ({ current: 'local', hosts: [{ id: 'local', sessions: [] }] }),
    useBotsData: () => roster,
    useSessionStatuses: () => new Map([['s-role-1', { running: true }], ['s-bot-child', { running: true }]]),
    useSessionCatalog: () => ({ 's-self': { title: '主会话' } }),
    botOfSession: (r, sid) => r?.bots?.find(b => b.main_session_id === sid || b.sessions?.some(s => s.id === sid)),
    useAvatarRules: () => ({ rules: [], loaded: true }),
    useAvatarLibrary: () => ({ avatars: [], loaded: true }),
    Failure: ({ text }) => h('p', { className: 'kode-error' }, text),
    IconPaperPlaneOutlineRegular: () => h('span', null, '✈'),
    IconMailReadOutlineRegular: () => h('span', null, '✉'),
    IconChevronDownOutlineRegular: () => h('span', null, '▾'),
    textContent: v => (typeof v === 'string' ? v : ''),
    workspaceDirectoryStore: { getSnapshot: () => ({ current: 'local', hosts: [] }) },
    avatarContext: new Map(),
  }
  vm.runInNewContext([
    between('  const deliveryStatusLabels =', '\n') + '\n',
    between('  function relayTitlePrefix(', '  let namesSnapshot ='),
    between('  function useNames(', '  // Presentation only'),
    between('  const relayKinds = {', '  // Agent prose reads'),
    between('  function showPeerNavigationError(', '  function RelayToggle('),
    between('  function relayTime(', '  function HistoricalRelay('),
    between('  function relayKind(', '  function CommunicationRows('),
    between('  function MessagingTool(', '  function SessionWorktreeStatus('),
  ].join('\n'), b1Scope)

  const sessionsApi = { list: { subscribe() {}, getSnapshot: () => ({ byId: {} }) } }
  const makeArgs = map => ({ text: k => (typeof map[k] === 'string' ? map[k] : undefined), value: k => map[k] })
  const makeDisclosure = () => ({ expanded: false, setExpanded() {} })
  const withId = (vnode, id) => ({ ...vnode, props: { ...(vnode.props ?? {}), id } })

  a1Hooks.reset()
  const a1ReadyTree = withId(expand(a1Scope.BotProposalCard({
    code: JSON.stringify({
      name: '小奏 · 发布值守',
      tagline: '负责每日 PR 审查、构建异常巡检与企微值班播报',
      persona: '你是 Kode 仓库的发布值守伙伴小奏。每天检查主干构建与高优先级 PR，遇到失败先定位根因再给出可执行修复建议。',
      backend_key: 'claude',
      model: 'claude-opus-4-6',
      permission_ceiling: 'acceptEdits',
      workspaces: ['/Users/dev/data/coding/app/kode'],
      skills: [{ slug: 'smart-code-review', name: 'smart-code-review' }, { slug: 'release-checklist', name: 'release-checklist' }],
      routines: [{ id: 'morning' }],
    }),
    streaming: false,
  })), 'a1-ready')

  a1Hooks.reset()
  const a1LongNameTree = withId(expand(a1Scope.BotProposalCard({
    code: JSON.stringify({
      name: longUnbroken80,
      tagline: '测试 80 字符无空格伙伴名与日常节奏名在 720px/460px 下绝不溢出',
      backend_key: 'codex',
      model: 'gpt-5.4',
      workspaces: ['/Users/dev/data/coding/app/kode'],
      skills: [{ slug: 'smart-code-review', name: 'smart-code-review' }],
      routines: [{ id: 'longroutine' }],
    }),
    streaming: false,
  })), 'a1-long-name')

  a1Hooks.reset()
  const a1LoadingTree = withId(expand(a1Scope.BotProposalCard({ code: '{"name":', streaming: true })), 'a1-loading')

  b1Hooks.reset()
  const ultraLongElapsed = '999999:59_unbroken_elapsed_segment_0123456789_abcdefghijklmnopqrstuvwxyz_END'
  const b1RoleLongElapsedTree = withId(expand(b1Scope.MessagingTool({
    toolName: 'kode_sessions_create',
    block: {
      args: makeArgs({
        title: 'Review-Auth Middleware',
        role_id: 'code-review',
        agent: 'codex',
        host: 'dev-mac-studio',
        worktree: { branch: 'feat/auth-audit' },
        task: '审查跨节点鉴权边界并输出按严重程度分级的问题清单，逐项核对 token 透传、重放防护、错误码映射与审计日志落盘。',
      }),
      content: JSON.stringify({
        address: { node_id: 'local', session_id: 's-role-1' },
        title: 'Review-Auth Middleware',
        role_id: 'code-review',
        agent: 'codex',
        model: 'gpt-5.4',
        permission_mode: 'plan',
        workspace: { id: 'ws1', name: 'kode', path: '/work/kode' },
        worktree: { branch: 'feat/auth-audit' },
        elapsed: ultraLongElapsed,
        status: 'assigned',
        assignment: { id: 'asg-1', status: 'accepted', created_at: Date.now() },
      }),
    },
    phase: 'result',
    useDisclosure: makeDisclosure,
    sessions: sessionsApi,
    sessionId: 's-self',
  })), 'b1-role')

  b1Hooks.reset()
  const b1BotTree = withId(expand(b1Scope.MessagingTool({
    toolName: 'kode_sessions_create',
    block: {
      args: makeArgs({ title: 'Design-Inline Cards', bot_id: 'bot-xiaozou', bot_session_mode: 'child', task: '执行设计走查。' }),
      content: JSON.stringify({
        address: { node_id: 'local', session_id: 's-bot-child' },
        title: 'Design-Inline Cards',
        target_kind: 'bot',
        bot_id: 'bot-xiaozou',
        bot_name: '小奏 · 发布值守',
        bot_session_mode: 'child',
        status: 'assigned',
      }),
    },
    phase: 'result',
    useDisclosure: makeDisclosure,
    sessions: sessionsApi,
    sessionId: 's-self',
  })), 'b1-bot')

  b1Hooks.reset()
  const b1DoneTree = withId(expand(b1Scope.MessagingTool({
    toolName: 'kode_sessions_create',
    block: {
      args: makeArgs({ title: 'Completed Task', role_id: 'verifier' }),
      content: JSON.stringify({
        address: { node_id: 'local', session_id: 's-done-1' },
        title: 'Completed Task',
        role_id: 'verifier',
        status: 'assigned',
        assignment: { id: 'asg-done-1', status: 'accepted' },
      }),
    },
    phase: 'result',
    useDisclosure: makeDisclosure,
    sessions: sessionsApi,
    sessionId: 's-self',
    useProjection: (_name, select) => select({
      relays: [
        { id: 'asg-done-1', direction: 'sent', answered: true, status: 'accepted' },
        { id: 'rep-done-1', direction: 'received', replyTo: 'asg-done-1', content: Array.from({ length: 8 }, (_, i) => `第 ${i + 1} 行长回执摘要验证三行截断效果。`).join('\n') },
      ],
    }),
  })), 'b1-done')

  b1Hooks.reset()
  const b1ErrorTree = withId(expand(b1Scope.MessagingTool({
    toolName: 'kode_sessions_create',
    block: {
      isError: true,
      args: makeArgs({ title: 'Unavailable Partner Task', bot_id: 'bot_deleted', bot_session_mode: 'child' }),
      content: 'target partner bot_deleted is deleted or unavailable (ERR_BOT_UNAVAILABLE)',
    },
    phase: 'result',
    useDisclosure: makeDisclosure,
    sessions: sessionsApi,
    sessionId: 's-self',
  })), 'b1-error')

  const renderedCardsHtml = [
    a1ReadyTree,
    a1LongNameTree,
    a1LoadingTree,
    b1RoleLongElapsedTree,
    b1BotTree,
    b1DoneTree,
    b1ErrorTree,
  ].map(tree => {
    assertValidReactTree(tree)
    return vnodeToHtml(tree)
  }).join('\n')

  const userDataDir = await mkdtemp(join(tmpdir(), 'kode-inline-cards-chrome-'))
  const chrome = spawn(chromePath, [
    ...headlessArgs,
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--window-size=1024,900',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] })

  let ws
  try {
    const wsUrl = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Chrome DevTools startup timeout')), 15000)
      let stderr = ''
      chrome.stderr.on('data', chunk => {
        stderr += chunk.toString()
        const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/)
        if (match) { clearTimeout(timeout); resolve(match[1]) }
      })
      chrome.on('exit', code => { clearTimeout(timeout); reject(new Error(`Chrome exited early (${code}): ${stderr}`)) })
    })

    const port = new URL(wsUrl).port
    const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then(r => r.json())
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
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1024, height: 900, deviceScaleFactor: 2, mobile: false })

    const css = extractCss(stylesSource)
    const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  :root {
    --dsw-alias-bg-base: #ffffff;
    --dsw-alias-bg-surface-l1: #ffffff;
    --dsw-alias-bg-module-platform: #f3f6fb;
    --dsw-alias-interactive-bg-hover: rgba(15, 23, 42, 0.05);
    --dsw-alias-label-primary: #141926;
    --dsw-alias-label-secondary: #4c576e;
    --dsw-alias-label-tertiary: #76829b;
    --dsw-alias-border-l1: rgba(15, 23, 42, 0.17);
    --dsw-alias-border-l2: rgba(15, 23, 42, 0.105);
    --dsw-alias-border-l3: rgba(15, 23, 42, 0.06);
    --dsw-alias-state-business-primary: #3b71e8;
    --dsw-alias-state-success-primary: #1a7f37;
    --dsw-alias-state-warning-primary: #9a6700;
    --dsw-alias-state-error-primary: #cf222e;
    --dsw-radius-sm: 6px;
    --dsw-radius-md: 8px;
    --dsw-radius-lg: 12px;
  }
  body[data-ds-dark-theme] {
    --dsw-alias-bg-base: #131722;
    --dsw-alias-bg-surface-l1: #1f2739;
    --dsw-alias-bg-module-platform: #181e2c;
    --dsw-alias-interactive-bg-hover: rgba(255, 255, 255, 0.06);
    --dsw-alias-label-primary: #eef2f9;
    --dsw-alias-label-secondary: #9ea8be;
    --dsw-alias-label-tertiary: #6e7891;
    --dsw-alias-border-l1: rgba(255, 255, 255, 0.16);
    --dsw-alias-border-l2: rgba(255, 255, 255, 0.10);
    --dsw-alias-border-l3: rgba(255, 255, 255, 0.055);
    --dsw-alias-state-business-primary: #5596ff;
    --dsw-alias-state-success-primary: #3fb950;
    --dsw-alias-state-warning-primary: #e3a830;
    --dsw-alias-state-error-primary: #f85149;
  }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 16px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font-family: -apple-system, BlinkMacSystemFont, sans-serif; font-size: 13px; }
  .chat-col { width: 720px; margin: 0 auto; padding: 0; display: flex; flex-direction: column; gap: 10px; }
  ${css}
</style>
</head>
<body data-ds-dark-theme="true">
  <div class="chat-col" id="chat-col">
    ${renderedCardsHtml}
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
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.text)
      return res.result.value
    }

    for (const theme of ['dark', 'light']) {
      const expectedErrRgb = theme === 'dark' ? 'rgb(248, 81, 73)' : 'rgb(207, 34, 46)'
      await evalJs(`(() => {
        if (${JSON.stringify(theme)} === 'dark') document.body.setAttribute('data-ds-dark-theme', 'true');
        else document.body.removeAttribute('data-ds-dark-theme');
      })()`)

      for (const width of [880, 720, 460]) {
        const snap = await evalJs(`(() => {
          const col = document.getElementById('chat-col');
          col.style.width = '${width}px';
          col.offsetHeight;
          const colRect = col.getBoundingClientRect();
          const ids = ['a1-ready', 'a1-long-name', 'a1-loading', 'b1-role', 'b1-bot', 'b1-done', 'b1-error'];
          const cards = ids.map(id => {
            const el = document.getElementById(id);
            const r = el.getBoundingClientRect();
            const cs = getComputedStyle(el);
            return {
              id,
              width: Math.round(r.width * 10) / 10,
              rightDelta: Math.round(Math.abs(r.right - colRect.right) * 10) / 10,
              overflow: Math.max(0, el.scrollWidth - el.clientWidth),
              borderLeftWidth: cs.borderLeftWidth,
              borderLeftColor: cs.borderLeftColor,
              borderTopColor: cs.borderTopColor,
              bg: cs.backgroundColor,
            };
          });
          const grid = document.querySelector('#a1-ready .kode-bp-grid');
          const gridCols = getComputedStyle(grid).gridTemplateColumns.trim().split(/\\s+/).length;
          const chipBg = getComputedStyle(document.querySelector('#a1-ready .kode-bot-skill-chip')).backgroundColor;
          const longNameEl = document.querySelector('#a1-long-name .kode-bp-name');
          const longNameCardRect = document.getElementById('a1-long-name').getBoundingClientRect();
          const longNameRect = longNameEl.getBoundingClientRect();
          const longRoutineEl = document.querySelector('#a1-long-name .kode-bp-routine-name');
          const longRoutineRect = longRoutineEl.getBoundingClientRect();
          const timeEl = document.querySelector('#b1-role .kode-dg-time');
          const roleCardRect = document.getElementById('b1-role').getBoundingClientRect();
          const timeRect = timeEl.getBoundingClientRect();
          const clampedReceipt = document.querySelector('#b1-done .kode-dg-receipt-text.is-clamped');
          return {
            colWidth: Math.round(colRect.width * 10) / 10,
            docOverflow: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
            nestedButtons: document.querySelectorAll('button button').length,
            gridCols,
            chipBg,
            longNameFits: longNameRect.right <= longNameCardRect.right + 0.5 && longNameEl.scrollWidth <= longNameEl.clientWidth + 1,
            longRoutineFits: longRoutineRect.right <= longNameCardRect.right + 0.5 && longRoutineEl.scrollWidth <= longRoutineEl.clientWidth + 1,
            timeFits: timeRect.right <= roleCardRect.right + 0.5 && timeRect.width <= 181,
            timeEllipsized: timeEl.scrollWidth > timeEl.clientWidth,
            receiptClampedHeight: clampedReceipt ? clampedReceipt.getBoundingClientRect().height : 0,
            cards,
          };
        })()`)

        assert.equal(snap.nestedButtons, 0, `${theme}@${width}px: zero nested buttons`)
        assert.equal(snap.docOverflow, 0, `${theme}@${width}px: zero document horizontal overflow`)
        assert.equal(snap.gridCols, width <= 520 ? 1 : 2, `${theme}@${width}px: @container grid columns match breakpoint`)
        assert.equal(snap.longNameFits, true, `${theme}@${width}px: 80-char unbroken partner name wraps inside card without overflow`)
        assert.equal(snap.longRoutineFits, true, `${theme}@${width}px: 80-char unbroken routine name wraps inside card without overflow`)
        assert.equal(snap.timeFits, true, `${theme}@${width}px: ultra-long elapsed stays bounded inside card`)
        assert.equal(snap.timeEllipsized, true, `${theme}@${width}px: ultra-long elapsed is cleanly truncated with ellipsis`)
        assert.ok(snap.receiptClampedHeight > 0 && snap.receiptClampedHeight <= 62, `${theme}@${width}px: 8-line receipt is clamped to 3 lines (${snap.receiptClampedHeight}px)`)

        const byId = Object.fromEntries(snap.cards.map(c => [c.id, c]))
        for (const card of snap.cards) {
          assert.ok(card.rightDelta <= 1, `${theme}@${width}px ${card.id}: right edge aligns 100% (delta=${card.rightDelta})`)
          assert.ok(Math.abs(card.width - width) <= 1, `${theme}@${width}px ${card.id}: full width (${card.width} vs ${width})`)
          assert.equal(card.overflow, 0, `${theme}@${width}px ${card.id}: zero internal horizontal overflow`)
        }

        // Chip background contrasts with A1 card background
        assert.notEqual(snap.chipBg, byId['a1-ready'].bg, `${theme}@${width}px: skill chip background differs from card background`)

        // P3-1: B1 .is-error 3px left rail resolves to exact solid --kode-card-err red, not overwritten by border-color mix
        for (const id of ['b1-role', 'b1-bot', 'b1-done', 'b1-error']) {
          assert.equal(byId[id].borderLeftWidth, '3px', `${theme}@${width}px ${id}: 3px left rail`)
        }
        assert.equal(byId['b1-error'].borderLeftColor, expectedErrRgb, `${theme}@${width}px b1-error: computed borderLeftColor equals exact error red`)
        assert.notEqual(byId['b1-error'].borderLeftColor, byId['b1-error'].borderTopColor, `${theme}@${width}px b1-error: solid left rail differs from 44% mixed outer border`)
        const railColors = new Set(['b1-role', 'b1-bot', 'b1-done', 'b1-error'].map(id => byId[id].borderLeftColor))
        assert.equal(railColors.size, 4, `${theme}@${width}px: 4 distinct semantic left rail colors`)
      }
    }
  } finally {
    try { ws?.close() } catch {}
    chrome.kill('SIGKILL')
    await rm(userDataDir, { recursive: true, force: true })
  }
})
