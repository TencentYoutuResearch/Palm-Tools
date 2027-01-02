import { readSection } from '../scripts/client-section.js'
/** Inline chat cards (A1 BotProposalCard + kode_sessions_create Relay reuse) unit & headless Chrome layout tests. */
import { launchHeadlessChrome, resolveChrome } from './headless-chrome.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
const stylesSource = readSection('styles.js')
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
  return rawStylesJs
    .slice(bodyStart, bodyEnd)
    .replace(/`\s*style\.textContent\s*\+=\s*`/g, '\n')
    .replace(/\$\{sidebarIconSize\}/g, '16')
    .replace(/\$\{(?:automationMask|pluginMask)\}/g, '')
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

test('A1 CSS rules & B1 dead-style cleanup: A1 keeps 100% full width, opaque DSH surface tokens, container queries, and overflow-wrap guards while unused .kode-delegation-card / .kode-dg-* rules are removed', () => {
  assert.doesNotMatch(stylesSource, /\.kode-bot-proposal\{[^}]*max-width:\s*380px/, '.kode-bot-proposal must not hardcode max-width: 380px')
  assert.match(stylesSource, /\.kode-bot-proposal\{[^}]*width:100%;max-width:100%;[^}]*box-sizing:border-box;[^}]*container-type:inline-size/)
  assert.match(stylesSource, /\.kode-bp-name\{[^}]*min-width:0;max-width:100%;overflow-wrap:anywhere\}/)
  assert.match(stylesSource, /\.kode-bp-routine-name\{[^}]*min-width:0;max-width:100%;overflow-wrap:anywhere\}/)
  assert.match(stylesSource, /@container\s*\(max-width:\s*520px\)\{\.kode-bp-grid\{grid-template-columns:minmax\(0,1fr\)\}\}/)
  assert.doesNotMatch(stylesSource, /\.kode-delegation-card\b|\.kode-dg-/, 'unused B1 .kode-delegation-card and .kode-dg-* styles must be cleaned up')

  // Guard against non-existent DSH tokens and transparent sub-region fills inside A1 inline chat card rules
  const cardBlockStart = stylesSource.indexOf('/* ── Inline Chat Card: A1 BotProposalCard')
  const cardBlockEnd = stylesSource.indexOf('.kode-bot-inbox{', cardBlockStart)
  assert.ok(cardBlockStart >= 0 && cardBlockEnd > cardBlockStart)
  const cardCss = stylesSource.slice(cardBlockStart, cardBlockEnd)
  assert.doesNotMatch(cardCss, /--dsw-alias-bg-surface-l1/, 'must not reference non-existent --dsw-alias-bg-surface-l1')
  assert.doesNotMatch(cardCss, /--dsw-alias-bg-elevated/, 'must not reference non-existent --dsw-alias-bg-elevated')
  assert.doesNotMatch(cardCss, /--dsw-alias-state-warning-primary/, 'must use real --dsw-alias-state-warn-primary instead of non-existent warning-primary')
  assert.doesNotMatch(cardCss, /color-mix\([^;{}]*transparent\)/, 'sub-blocks and semantic fills must mix against opaque card surface, never transparent')
  assert.match(cardCss, /--kode-card-bg:var\(--dsw-alias-bg-layer-2,/, 'card surface uses real DSH --dsw-alias-bg-layer-2 surface token with fallbacks')
  assert.match(cardCss, /\[data-kode-scene\] \.kode-bot-proposal/, 'reinforces A1 card border and elevation over conversation wallpapers')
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

test('BotProposalCard persists done & partial-failure states across restart via cached localStorage + authoritative data.bots validation, preserves partial:true rosters, handles in-flight & live deletions, aligns trimmed/resolved backend_key, and avoids render-phase storage IO', async () => {
  const storageMap = new Map()
  let storageThrowRead = false
  let storageThrowWrite = false
  let inRenderPhase = false
  let getItemCalls = 0
  let setItemCalls = 0
  const storageListeners = new Set()

  const localStorageMock = {
    getItem(key) {
      getItemCalls++
      if (storageThrowRead) throw new Error('SecurityError: storage disabled')
      return storageMap.has(key) ? storageMap.get(key) : null
    },
    setItem(key, value) {
      assert.equal(inRenderPhase, false, 'localStorage.setItem must never be invoked synchronously during render')
      setItemCalls++
      if (storageThrowWrite) throw new Error('QuotaExceededError: storage full')
      storageMap.set(key, String(value))
    },
  }

  // Two-phase React component host: queues useEffect during render and flushes after render returns
  function createCardInstance() {
    const states = []
    const effects = []
    const pendingEffects = []
    let sIdx = 0
    let eIdx = 0
    return {
      begin() {
        sIdx = 0
        eIdx = 0
        pendingEffects.length = 0
      },
      useState(init) {
        const i = sIdx++
        if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
        return [states[i], next => { states[i] = typeof next === 'function' ? next(states[i]) : next }]
      },
      useEffect(fn, deps) {
        const i = eIdx++
        const prev = effects[i]
        const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))
        if (changed) pendingEffects.push({ i, fn, deps })
      },
      flushEffects() {
        const batch = pendingEffects.splice(0, pendingEffects.length)
        for (const { i, fn, deps } of batch) {
          effects[i]?.cleanup?.()
          effects[i] = { deps, cleanup: fn() }
        }
      },
      unmount() {
        pendingEffects.length = 0
        for (const item of effects) item?.cleanup?.()
        effects.length = 0
      },
    }
  }

  const agents = [
    { backend_key: 'claude', name: 'Claude Code', type: 'claude' },
    { backend_key: 'codex', name: 'Codex', type: 'codex' },
  ]
  const routinesCatalog = [
    { id: 'morning', name: '每日晨间巡检', cron: '30 9 * * 1-5', instructions: '巡检主干' },
    { id: 'nightly', name: '夜间回归汇总', cron: '0 22 * * 1-5', instructions: '回归汇总' },
  ]

  let rosterData = { bots: [], agents, routines: routinesCatalog }
  let activeHost = createCardInstance()
  let nextBotNum = 1
  let throwOnOpenChat = false
  let failConnectorMessage = ''
  let failGreetMessage = ''
  const openedChats = []
  const openedPages = []
  const dispatchedEvents = []
  let requestedProfileId
  const pendingUpserts = []
  const pendingGreets = []

  const scope = {
    h,
    kodeT,
    React: { Fragment: 'fragment' },
    localStorage: localStorageMock,
    useState: init => activeHost.useState(init),
    useEffect: (fn, deps) => activeHost.useEffect(fn, deps),
    window: {
      dispatchEvent: evt => dispatchedEvents.push(evt.type),
      addEventListener: (type, fn) => { if (type === 'storage') storageListeners.add(fn) },
    },
    CustomEvent: class CustomEvent { constructor(type) { this.type = type } },
    get requestedBotProfile() { return requestedProfileId },
    set requestedBotProfile(val) { requestedProfileId = val },
    BOT_CEILINGS: [
      { value: 'plan', label: '只做计划' },
      { value: 'default', label: '改动前询问' },
      { value: 'acceptEdits', label: '可以改文件' },
      { value: 'bypassPermissions', label: '完全访问' },
    ],
    BOT_BANNER_PRESETS: [{ id: 'preset:aurora', css: 'linear-gradient(120deg,#5865f2,#a855f7)' }],
    toneMeta: id => ({ id: id || 'colleague', label: id === 'direct' ? '干练直接' : '靠谱同事' }),
    ceilingLabel: value => ({ acceptEdits: '可以改文件', default: '改动前询问' })[value] ?? value,
    cronLabel: expr => expr,
    botProfile: bot => ({ type: bot.agent_type || 'custom', name: bot.name, avatar: null }),
    AgentAvatar: 'AgentAvatar',
    BotSkillChips: 'BotSkillChips',
    BotConnectorChips: 'BotConnectorChips',
    Button: 'Button',
    Failure: 'Failure',
    IconLoadingOutlineRegular: 'IconLoading',
    botsSnapshot: { get data() { return rosterData } },
    useBots: () => ({ data: rosterData }),
    openBotChat: id => {
      if (throwOnOpenChat) throw new Error('navigation temporarily unavailable')
      openedChats.push(id)
    },
    openBotsPage: () => openedPages.push(requestedProfileId),
    publishBots(next) {
      if (next?.data) {
        rosterData = {
          ...rosterData,
          ...next.data,
          agents: next.data.agents ?? agents,
          routines: next.data.routines ?? routinesCatalog,
        }
      }
    },
    publishWatches() {},
    watchSpec: draft => draft,
    routineDraft: (r, extra) => ({ ...r, ...extra }),
    watchesCall: async () => ({ watches: [] }),
    botsCall: async body => {
      if (body.action === 'upsert') {
        await new Promise(resolve => { pendingUpserts.push(resolve) })
        const id = `bot_nagisa_${nextBotNum++}`
        const created = { id, name: body.bot.name, main_session_id: null }
        const bots = [...(rosterData?.bots ?? []), created]
        return { saved_id: id, bots }
      }
      if (body.action === 'connector_upsert' && failConnectorMessage) {
        throw new Error(failConnectorMessage)
      }
      if (body.action === 'greet') {
        await new Promise(resolve => { pendingGreets.push(resolve) })
        if (failGreetMessage) throw new Error(failGreetMessage)
        const sessionId = `sess_${body.id}_main`
        rosterData = {
          ...rosterData,
          bots: (rosterData?.bots ?? []).map(b => (b.id === body.id ? { ...b, main_session_id: sessionId } : b)),
        }
        return { sessionId }
      }
      return { bots: rosterData?.bots ?? [] }
    },
  }
  compileA1ProposalScope(scope)

  const renderWith = (host, props) => {
    activeHost = host
    host.begin()
    let tree
    inRenderPhase = true
    try {
      tree = scope.BotProposalCard(props)
    } finally {
      inRenderPhase = false
    }
    host.flushEffects()
    assertValidReactTree(tree)
    assert.equal(hasNestedButtons(tree), false)
    return tree
  }

  // 0) P2-1: Whitespace-padded & resolved backend_key alignment between botProposal and botProposalKey
  const paddedCodexCode = JSON.stringify({ name: '小渚-Agent核验', backend_key: '  codex \n' })
  const cleanCodexCode = JSON.stringify({ name: '小渚-Agent核验', backend_key: 'codex' })
  const cleanClaudeCode = JSON.stringify({ name: '小渚-Agent核验', backend_key: 'claude' })
  const fallbackClaudeCode = JSON.stringify({ name: '小渚-Agent核验', backend_key: '  unavailable-agent  ' })
  const blankBackendCode = JSON.stringify({ name: '小渚-Agent核验', backend_key: '   ' })
  const omittedBackendCode = JSON.stringify({ name: '小渚-Agent核验' })

  const parsedPaddedCodex = scope.botProposal(paddedCodexCode, agents)
  assert.equal(parsedPaddedCodex.bot.backend_key, 'codex', 'botProposal trims backend_key before matching agents')
  assert.equal(parsedPaddedCodex.agentMissing, false)
  assert.equal(
    scope.botProposalKey(paddedCodexCode, agents),
    scope.botProposalKey(cleanCodexCode, agents),
    'padded codex backend_key hashes identically to trimmed codex',
  )
  assert.notEqual(
    scope.botProposalKey(paddedCodexCode, agents),
    scope.botProposalKey(cleanClaudeCode, agents),
    'codex and claude never share a proposalKey',
  )
  const parsedFallbackClaude = scope.botProposal(fallbackClaudeCode, agents)
  assert.equal(parsedFallbackClaude.bot.backend_key, 'claude')
  assert.equal(parsedFallbackClaude.agentMissing, true)
  assert.equal(
    scope.botProposalKey(fallbackClaudeCode, agents),
    scope.botProposalKey(cleanClaudeCode, agents),
    'proposalKey strictly reflects the actual resolved storable backend_key',
  )
  const parsedBlankBackend = scope.botProposal(blankBackendCode, agents)
  assert.equal(parsedBlankBackend.bot.backend_key, 'claude')
  assert.equal(parsedBlankBackend.agentMissing, false, 'whitespace-only backend_key treats as omitted rather than missing')
  assert.equal(
    scope.botProposalKey(blankBackendCode, agents),
    scope.botProposalKey(omittedBackendCode, agents),
  )

  const baseSpec = {
    name: '小渚-Mate',
    tagline: '负责日常巡检与对话跟进',
    persona: '你是小渚，贴心可靠的协作伙伴。',
    backend_key: 'claude',
    model: 'claude-sonnet-4-5',
    tone: 'colleague',
    permission_ceiling: 'acceptEdits',
    workspaces: ['/Users/dev/work/kode'],
    skills: [{ slug: 'smart-code-review', name: 'smart-code-review' }],
    connectors: [{ type: 'wecom', name: '企微研发群', config: { room: 'dev', notify: true } }],
    routines: [{ id: 'morning', cron: '30 9 * * 1-5' }],
  }
  const proposalCodeA = JSON.stringify(baseSpec, null, 2)
  // Re-ordered JSON keys, padded backend_key, legacy default_cwd form, and trailing CRLF/newline
  const proposalCodeAReformatted = `\r\n${JSON.stringify({
    routines: [{ cron: '30 9 * * 1-5', id: 'morning' }],
    connectors: [{ config: { notify: true, room: 'dev' }, name: '企微研发群', type: 'wecom' }],
    skills: [{ name: 'smart-code-review', slug: 'smart-code-review' }],
    default_cwd: '/Users/dev/work/kode',
    permission_ceiling: 'acceptEdits',
    tone: 'colleague',
    model: 'claude-sonnet-4-5',
    backend_key: '  claude  ',
    persona: '  你是小渚，贴心可靠的协作伙伴。  ',
    tagline: '负责日常巡检与对话跟进',
    name: '  小渚-Mate ',
  })}\n\n`
  assert.equal(
    scope.botProposalKey(proposalCodeA, agents, routinesCatalog),
    scope.botProposalKey(proposalCodeAReformatted, agents, routinesCatalog),
    'canonical proposalKey is invariant to whitespace, padded backend_key, trailing newlines, key order, and legacy default_cwd',
  )

  // 1) In-memory creation + multi-card sync + code formatting change mid-flight + openBotChat error isolation
  const cardHost1 = createCardInstance()
  const cardHost2 = createCardInstance()
  let tree1 = renderWith(cardHost1, { code: proposalCodeA, streaming: false })
  let tree2 = renderWith(cardHost2, { code: proposalCodeAReformatted, streaming: false })
  assert.equal(tree1.props['data-phase'], 'idle')
  assert.equal(tree2.props['data-phase'], 'idle')

  throwOnOpenChat = true
  collectNodes(tree2, n => n.type === 'Button' && n.props?.variant === 'primary')[0].props.onClick()
  tree1 = renderWith(cardHost1, { code: proposalCodeAReformatted, streaming: false })
  tree2 = renderWith(cardHost2, { code: proposalCodeA, streaming: false })
  assert.equal(tree1.props['data-phase'], 'working', 'sibling card with identical canonical proposal syncs to working')
  assert.equal(tree2.props['data-phase'], 'working')

  pendingUpserts.shift()()
  await new Promise(r => setTimeout(r, 15))
  const persistedMidGreet = scope.readBotProposalDone(scope.botProposalKey(proposalCodeA))
  assert.equal(persistedMidGreet?.botId, 'bot_nagisa_1', 'persists botId immediately after upsert before greet finishes')

  pendingGreets.shift()()
  await new Promise(r => setTimeout(r, 15))
  throwOnOpenChat = false

  tree1 = renderWith(cardHost1, { code: proposalCodeAReformatted, streaming: false })
  tree2 = renderWith(cardHost2, { code: proposalCodeA, streaming: false })
  assert.equal(tree1.props['data-phase'], 'done', 'openBotChat error never rolls back done phase to idle')
  assert.equal(tree2.props['data-phase'], 'done')
  assert.match(tree1.props.className, /is-done/)
  assert.match(textOf(tree1), /✓ 已创建/)
  assert.deepEqual(collectNodes(tree1, n => n.type === 'Button').map(textOf), ['伙伴设置', '已创建 · 打开对话'])

  // P1 check in memory: partial:true empty roster NEVER deletes in-memory or persisted record
  const savedRoster = rosterData
  rosterData = { bots: [], partial: true, agents, routines: routinesCatalog }
  const memPartialTree = renderWith(cardHost1, { code: proposalCodeA, streaming: false })
  assert.equal(memPartialTree.props['data-phase'], 'done', 'in-memory done run survives partial:true empty roster')
  assert.equal(scope.readBotProposalDone(scope.botProposalKey(proposalCodeA))?.botId, 'bot_nagisa_1')
  rosterData = savedRoster

  cardHost1.unmount()
  cardHost2.unmount()

  // 2) Simulate restart / refresh / session remount + P1 ({ bots: [], partial: true }) + P3-1 (render-time cache, 0 repeated getItem/setItem)
  scope.clearBotProposalRuns()
  getItemCalls = 0
  setItemCalls = 0

  // 2a) Cold start: null -> { bots: [], partial: true } -> authoritative { bots: [bot_nagisa_1], partial: false }
  const coldHost = createCardInstance()
  rosterData = null
  const loadingTree = renderWith(coldHost, { code: proposalCodeAReformatted, streaming: false })
  assert.match(loadingTree.props.className, /is-loading/)
  assert.equal(getItemCalls, 0, 'loading state before data does not touch localStorage')
  assert.equal(setItemCalls, 0)

  // P1: { bots: [], partial: true } must NOT delete the valid persisted mapping!
  rosterData = { bots: [], partial: true, agents, routines: [] }
  renderWith(coldHost, { code: proposalCodeAReformatted, streaming: false })
  assert.equal(getItemCalls, 1, 'lazy-loads localStorage exactly once into module cache')
  assert.equal(setItemCalls, 0, 'partial:true empty roster must NOT write or delete localStorage')
  assert.ok(storageMap.get('kode.dsh.botProposalsDone:v1')?.includes('bot_nagisa_1'), 'persisted bot_nagisa_1 remains intact across partial:true empty roster')

  // FinalReview P2: Real cold-start partial view has roster bots loaded while routines catalog is still []!
  // proposalKey must remain identical between routines:[] and full routinesCatalog so isDone hits immediately.
  const bareRoutineProposal = JSON.stringify({ ...baseSpec, routines: ['morning'] })
  assert.equal(
    scope.botProposalKey(proposalCodeA, agents, []),
    scope.botProposalKey(proposalCodeA, agents, routinesCatalog),
    'proposalKey with custom routine cron stays identical when routines catalog transitions from [] to full catalog',
  )
  assert.equal(
    scope.botProposalKey(bareRoutineProposal, agents, []),
    scope.botProposalKey(bareRoutineProposal, agents, routinesCatalog),
    'proposalKey with catalog-default routine stays identical when routines catalog transitions from [] to full catalog',
  )
  rosterData = {
    bots: [{ id: 'bot_nagisa_1', name: '小渚-Mate', main_session_id: null }],
    partial: true,
    agents,
    routines: [],
  }
  const keyInPartialWindow = scope.botProposalKey(proposalCodeAReformatted, rosterData.agents, rosterData.routines)
  const partialWithBotsTree = renderWith(coldHost, { code: proposalCodeAReformatted, streaming: false })
  assert.equal(
    partialWithBotsTree.props['data-phase'],
    'done',
    'persisted done + partial:true + routines:[] hits isDone immediately without regressing to idle',
  )
  assert.match(partialWithBotsTree.props.className, /is-done/)
  assert.match(textOf(partialWithBotsTree), /✓ 已创建/)
  assert.deepEqual(
    collectNodes(partialWithBotsTree, n => n.type === 'Button').map(textOf),
    ['伙伴设置', '已创建 · 打开对话'],
    'partial:true window falls back to persisted sessionId while main_session_id is warming up',
  )

  // Full roster & routinesCatalog arrive -> proposalKey is 100% unchanged and restores isDone with 0 extra getItem calls!
  rosterData = savedRoster
  const keyInFullWindow = scope.botProposalKey(proposalCodeAReformatted, rosterData.agents, rosterData.routines)
  assert.equal(keyInPartialWindow, keyInFullWindow, 'proposalKey never drifts when routines transitions from [] to routinesCatalog')
  const restoredTree = renderWith(coldHost, { code: proposalCodeAReformatted, streaming: false })
  assert.equal(restoredTree.props['data-phase'], 'done', 'restores done state once authoritative data.bots arrives')
  assert.equal(getItemCalls, 1, 'subsequent renders read from module memory cache without calling getItem again')
  assert.match(restoredTree.props.className, /is-done/)
  assert.match(textOf(restoredTree), /✓ 已创建/)
  const restoredBtns = collectNodes(restoredTree, n => n.type === 'Button')
  assert.deepEqual(restoredBtns.map(textOf), ['伙伴设置', '已创建 · 打开对话'])
  restoredBtns[0].props.onClick()
  assert.equal(openedPages.at(-1), 'bot_nagisa_1')
  assert.ok(dispatchedEvents.includes('kode-bot-profile'))
  restoredBtns[1].props.onClick()
  assert.equal(openedChats.at(-1), 'sess_bot_nagisa_1_main')

  // P3-1: Repeated re-renders & mounting another card perform 0 localStorage.getItem and 0 localStorage.setItem calls
  const getBeforeRerenders = getItemCalls
  const setBeforeRerenders = setItemCalls
  for (let i = 0; i < 5; i++) {
    assert.equal(renderWith(coldHost, { code: proposalCodeA, streaming: false }).props['data-phase'], 'done')
  }
  const extraMountHost = createCardInstance()
  assert.equal(renderWith(extraMountHost, { code: proposalCodeA, streaming: false }).props['data-phase'], 'done')
  extraMountHost.unmount()
  assert.equal(getItemCalls - getBeforeRerenders, 0, 'repeated re-renders perform 0 localStorage.getItem calls')
  assert.equal(setItemCalls - setBeforeRerenders, 0, 'repeated re-renders perform 0 localStorage.setItem calls')

  // P3-1: Cross-tab window 'storage' event invalidates cache so next read reloads from localStorage once
  for (const fn of storageListeners) fn({ key: 'kode.dsh.botProposalsDone:v1' })
  assert.equal(renderWith(coldHost, { code: proposalCodeA, streaming: false }).props['data-phase'], 'done')
  assert.equal(getItemCalls - getBeforeRerenders, 1, 'storage event triggers single lazy reload on next read')

  // FinalReview P2: Also verify bare routine id (no explicit cron in JSON) persisted under full catalog hits isDone under partial:true + routines:[]
  scope.saveBotProposalDone(scope.botProposalKey(bareRoutineProposal, savedRoster.agents), 'bot_nagisa_1', 'sess_bot_nagisa_1_main')
  rosterData = { bots: [{ id: 'bot_nagisa_1', name: '小渚-Mate', main_session_id: null }], partial: true, agents, routines: [] }
  const barePartialHost = createCardInstance()
  assert.equal(
    renderWith(barePartialHost, { code: bareRoutineProposal, streaming: false }).props['data-phase'],
    'done',
    'bare routine proposal persisted under full catalog hits isDone during partial:true + routines:[] window',
  )
  barePartialHost.unmount()
  rosterData = savedRoster

  // 2b) If server reports main_session_id: null (and !data.partial), restored card still shows isDone with single 打开伙伴 button
  rosterData = {
    ...rosterData,
    partial: false,
    bots: [{ id: 'bot_nagisa_1', name: '小渚-Mate', main_session_id: null }],
  }
  const restoredNoMain = renderWith(coldHost, { code: proposalCodeA, streaming: false })
  assert.equal(restoredNoMain.props['data-phase'], 'done')
  assert.deepEqual(collectNodes(restoredNoMain, n => n.type === 'Button').map(textOf), ['已创建 · 打开伙伴'])
  rosterData = savedRoster
  coldHost.unmount()

  // 3) P2-2: Partial failure `failed` list persists across restart (with & without greet sessionId)
  const partialFailCode = JSON.stringify({
    name: '小渚-部分失败持久化',
    backend_key: 'claude',
    connectors: [{ type: 'wecom', name: '企微值班群' }],
  })
  failConnectorMessage = '未配置企微机器人凭证'
  failGreetMessage = ''
  const partialHost = createCardInstance()
  let partialTree = renderWith(partialHost, { code: partialFailCode, streaming: false })
  collectNodes(partialTree, n => n.type === 'Button' && n.props?.variant === 'primary')[0].props.onClick()
  pendingUpserts.shift()()
  await new Promise(r => setTimeout(r, 15))
  pendingGreets.shift()()
  await new Promise(r => setTimeout(r, 15))
  failConnectorMessage = ''

  partialTree = renderWith(partialHost, { code: partialFailCode, streaming: false })
  assert.equal(partialTree.props['data-phase'], 'done')
  assert.match(partialTree.props.className, /is-warn/)
  partialHost.unmount()

  // Simulate full restart -> clear proposalRuns & memory cache -> verify partial failure warning & retry actions restore!
  scope.clearBotProposalRuns()
  const partialRestoredHost = createCardInstance()
  const partialRestoredTree = renderWith(partialRestoredHost, { code: partialFailCode, streaming: false })
  assert.equal(partialRestoredTree.props['data-phase'], 'done')
  assert.match(partialRestoredTree.props.className, /is-warn/, 'restores is-warn card tone after restart')
  assert.match(textOf(partialRestoredTree), /已创建 · 部分失败/, 'restores partial failure badge after restart')
  assert.match(textOf(partialRestoredTree), /伙伴已创建，可在伙伴设置中重试失败项/)
  const restoredFailureNotice = collectNodes(partialRestoredTree, n => n.type === 'Failure')[0]
  assert.ok(restoredFailureNotice, 'restores Failure details list after restart')
  assert.match(restoredFailureNotice.props.text, /连接器 企微值班群（未配置企微机器人凭证）/)
  assert.deepEqual(collectNodes(partialRestoredTree, n => n.type === 'Button').map(textOf), ['伙伴设置', '已创建 · 打开对话'])
  partialRestoredHost.unmount()

  // 4) Same-name, different-config proposals NEVER false-positive to isDone!
  const distinctVariants = [
    ['persona', { ...baseSpec, persona: '你是小渚，但只负责前端样式走查。' }],
    ['tagline', { ...baseSpec, tagline: '完全不同的定位描述' }],
    ['model', { ...baseSpec, model: 'claude-opus-4-6' }],
    ['backend_key', { ...baseSpec, backend_key: 'codex' }],
    ['permission_ceiling', { ...baseSpec, permission_ceiling: 'plan' }],
    ['tone', { ...baseSpec, tone: 'direct' }],
    ['outbound', { ...baseSpec, outbound: 'draft' }],
    ['workspaces', { ...baseSpec, workspaces: ['/Users/dev/work/other-repo'] }],
    ['skills', { ...baseSpec, skills: [{ slug: 'release-audit', name: 'release-audit' }] }],
    ['connectors', { ...baseSpec, connectors: [{ type: 'wecom', name: '企微研发群', config: { room: 'ops', notify: true } }] }],
    ['routines', { ...baseSpec, routines: [{ id: 'nightly' }] }],
  ]
  for (const [diffField, variantSpec] of distinctVariants) {
    assert.equal(variantSpec.name, baseSpec.name, 'variant shares the exact same partner name')
    const variantCode = JSON.stringify(variantSpec)
    assert.notEqual(
      scope.botProposalKey(variantCode, agents, routinesCatalog),
      scope.botProposalKey(proposalCodeA, agents, routinesCatalog),
      `same-name proposal differing in ${diffField} must produce a distinct proposalKey`,
    )
    const variantHost = createCardInstance()
    const variantTree = renderWith(variantHost, { code: variantCode, streaming: false })
    assert.equal(variantTree.props['data-phase'], 'idle', `same-name proposal differing in ${diffField} must stay idle`)
    assert.equal(
      textOf(collectNodes(variantTree, n => n.type === 'Button' && n.props?.variant === 'primary')[0]),
      '创建伙伴并打招呼',
    )
    variantHost.unmount()
  }

  // 5) Authoritative deletion -> cleans stale localStorage entry in useEffect (never in render), returns to idle, and allows re-creation!
  rosterData = { ...rosterData, partial: false, bots: [{ id: 'bot_unrelated', name: '其他伙伴', main_session_id: 'sess_other' }] }
  const afterDeleteHost = createCardInstance()
  let afterDeleteTree = renderWith(afterDeleteHost, { code: proposalCodeA, streaming: false })
  assert.equal(afterDeleteTree.props['data-phase'], 'idle', 'deleted partner falls back to idle')
  assert.doesNotMatch(afterDeleteTree.props.className, /is-done|is-warn/)
  assert.match(textOf(afterDeleteTree), /待确认/)
  assert.equal(
    scope.readBotProposalDone(scope.botProposalKey(proposalCodeA)),
    null,
    'stale persisted record for deleted partner is cleaned by post-render effect',
  )

  // Re-create the partner from the same proposal card after deletion ("不误伤删除后重建")
  const recreateBtn = collectNodes(afterDeleteTree, n => n.type === 'Button' && n.props?.variant === 'primary')[0]
  assert.equal(textOf(recreateBtn), '创建伙伴并打招呼')
  assert.equal(recreateBtn.props.disabled, false)
  recreateBtn.props.onClick()
  pendingUpserts.shift()()
  await new Promise(r => setTimeout(r, 15))
  pendingGreets.shift()()
  await new Promise(r => setTimeout(r, 15))

  afterDeleteTree = renderWith(afterDeleteHost, { code: proposalCodeA, streaming: false })
  assert.equal(afterDeleteTree.props['data-phase'], 'done', 're-creating after deletion succeeds cleanly')
  const recreatedId = scope.readBotProposalDone(scope.botProposalKey(proposalCodeA))?.botId
  assert.ok(recreatedId, 're-created partner id is persisted')

  // Live deletion in the SAME session WITHOUT clearing proposalRuns also resets back to idle!
  rosterData = { ...rosterData, partial: false, bots: [] }
  const liveDeletedTree = renderWith(afterDeleteHost, { code: proposalCodeA, streaming: false })
  assert.equal(liveDeletedTree.props['data-phase'], 'idle', 'live deletion in memory also resets card to idle')
  assert.equal(scope.readBotProposalDone(scope.botProposalKey(proposalCodeA)), null)
  afterDeleteHost.unmount()

  // 6) P2-3: Deleting partner WHILE creation (greet / skill install) is still in-flight rolls back to idle and allows re-creation!
  const inFlightDeleteCode = JSON.stringify({
    name: '小渚-创建中删除验证',
    backend_key: 'claude',
  })
  const inFlightKey = scope.botProposalKey(inFlightDeleteCode, agents, routinesCatalog)
  const inFlightHost = createCardInstance()
  let inFlightTree = renderWith(inFlightHost, { code: inFlightDeleteCode, streaming: false })
  const openChatCountBefore = openedChats.length

  collectNodes(inFlightTree, n => n.type === 'Button' && n.props?.variant === 'primary')[0].props.onClick()
  inFlightTree = renderWith(inFlightHost, { code: inFlightDeleteCode, streaming: false })
  assert.equal(inFlightTree.props['data-phase'], 'working')

  // Upsert completes -> bot exists in roster and onCreated persists it
  pendingUpserts.shift()()
  await new Promise(r => setTimeout(r, 15))
  const inFlightBotId = scope.readBotProposalDone(inFlightKey)?.botId
  assert.ok(inFlightBotId, 'botId persisted right after upsert')

  // User deletes the newly upserted bot BEFORE greet resolves!
  rosterData = {
    ...rosterData,
    partial: false,
    bots: (rosterData.bots ?? []).filter(b => b.id !== inFlightBotId),
  }
  failGreetMessage = '这个伙伴已不存在'
  pendingGreets.shift()()
  await new Promise(r => setTimeout(r, 15))
  failGreetMessage = ''

  inFlightTree = renderWith(inFlightHost, { code: inFlightDeleteCode, streaming: false })
  assert.equal(inFlightTree.props['data-phase'], 'idle', 'partner deleted mid-creation must reset to idle instead of locking in done')
  assert.equal(scope.readBotProposalDone(inFlightKey), null, 'mid-creation deletion cleans up persisted record')
  assert.equal(openedChats.length, openChatCountBefore, 'mid-creation deletion never navigates to deleted partner chat')

  // Can immediately re-create from the same card!
  collectNodes(inFlightTree, n => n.type === 'Button' && n.props?.variant === 'primary')[0].props.onClick()
  pendingUpserts.shift()()
  await new Promise(r => setTimeout(r, 15))
  pendingGreets.shift()()
  await new Promise(r => setTimeout(r, 15))
  inFlightTree = renderWith(inFlightHost, { code: inFlightDeleteCode, streaming: false })
  assert.equal(inFlightTree.props['data-phase'], 'done', 're-creation after mid-flight deletion succeeds')
  assert.ok(scope.readBotProposalDone(inFlightKey)?.botId)
  inFlightHost.unmount()

  // 7) LRU capacity limit (128): touching p_0 keeps p_0 alive and evicts p_1 when p_128 is saved
  storageMap.clear()
  scope.resetBotProposalDoneCache()
  const lruCodes = Array.from({ length: 129 }, (_, idx) => JSON.stringify({
    name: 'LRU伙伴',
    backend_key: 'claude',
    persona: `LRU 配置序号 #${idx}`,
  }))
  const lruBots = lruCodes.map((_, idx) => ({ id: `bot_lru_${idx}`, name: 'LRU伙伴', main_session_id: `sess_lru_${idx}` }))
  rosterData = { ...rosterData, partial: false, bots: lruBots }
  for (let i = 0; i < 128; i++) {
    scope.saveBotProposalDone(scope.botProposalKey(lruCodes[i]), `bot_lru_${i}`, `sess_lru_${i}`)
  }
  const lruTouchHost = createCardInstance()
  const touchedTree = renderWith(lruTouchHost, { code: lruCodes[0], streaming: false })
  assert.equal(touchedTree.props['data-phase'], 'done')
  lruTouchHost.unmount()

  scope.saveBotProposalDone(scope.botProposalKey(lruCodes[128]), 'bot_lru_128', 'sess_lru_128')
  const storedRaw = JSON.parse(storageMap.get('kode.dsh.botProposalsDone:v1'))
  assert.equal(Object.keys(storedRaw).length, 128, 'persisted map never exceeds 128 entries')
  assert.equal(scope.readBotProposalDone(scope.botProposalKey(lruCodes[0]))?.botId, 'bot_lru_0', 'recently mounted entry survives LRU eviction')
  assert.equal(scope.readBotProposalDone(scope.botProposalKey(lruCodes[1])), null, 'least-recently-used entry is evicted')
  assert.equal(scope.readBotProposalDone(scope.botProposalKey(lruCodes[128]))?.botId, 'bot_lru_128', 'newest entry is stored')

  // 8) Corrupted storage JSON & throwing localStorage (read/write errors) degrade gracefully without crashing
  storageMap.set('kode.dsh.botProposalsDone:v1', '{corrupted-json')
  scope.resetBotProposalDoneCache()
  const corruptHost = createCardInstance()
  assert.equal(renderWith(corruptHost, { code: proposalCodeA, streaming: false }).props['data-phase'], 'idle')
  corruptHost.unmount()

  storageThrowRead = true
  storageThrowWrite = true
  scope.resetBotProposalDoneCache()
  const throwHost = createCardInstance()
  let throwTree = renderWith(throwHost, { code: proposalCodeA, streaming: false })
  assert.equal(throwTree.props['data-phase'], 'idle')
  collectNodes(throwTree, n => n.type === 'Button' && n.props?.variant === 'primary')[0].props.onClick()
  pendingUpserts.shift()()
  await new Promise(r => setTimeout(r, 15))
  pendingGreets.shift()()
  await new Promise(r => setTimeout(r, 15))
  throwTree = renderWith(throwHost, { code: proposalCodeA, streaming: false })
  assert.equal(throwTree.props['data-phase'], 'done', 'in-memory creation still succeeds when localStorage throws')
  throwHost.unmount()
})

test('kode_sessions_create reuses section.kode-relay + RelayToggle with distinct delegated send icon, peer jump, concise detail/meta, failure fallback, prototype safety, and native ACP/MCP server isolation', () => {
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
  const wsSnap = { current: 'local', hosts: [{ id: 'local', node_id: 'local', aliases: ['dsh-local-48974'], sessions: [] }] }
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
    useWorkspaceDirectory: () => wsSnap,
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
    workspaceDirectoryStore: { getSnapshot: () => wsSnap },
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
    between('  const resolveKodeSessionTool =', '  function ConsoleOutput('),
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

  // 0) Icon distinction: kode_sessions_send (sent / replied) uses plane icon, while kode_sessions_create uses delegated SVG icon
  const plainSentTree = renderTool({
    toolName: 'kode_sessions_send',
    block: {
      args: makeArgs({ node_id: 'local', session_id: 's-role-1', title: '普通发信', content: 'ping' }),
      content: JSON.stringify({ message: { id: 'msg-1', status: 'accepted', created_at: Date.now() } }),
    },
    phase: 'result',
    useDisclosure: makeDisclosure,
    sessions: sessionsApi,
    sessionId: 's-self',
  })
  const plainRepliedTree = renderTool({
    toolName: 'kode_sessions_send',
    block: {
      args: makeArgs({ node_id: 'local', session_id: 's-role-1', in_reply_to: 'req-0', title: '普通回复', content: 'pong' }),
      content: JSON.stringify({ message: { id: 'msg-2', status: 'accepted', created_at: Date.now() } }),
    },
    phase: 'result',
    useDisclosure: makeDisclosure,
    sessions: sessionsApi,
    sessionId: 's-self',
  })
  const sentIconWrap = collectNodes(plainSentTree, n => n.props?.className === 'kode-relay-icon')[0]
  const repliedIconWrap = collectNodes(plainRepliedTree, n => n.props?.className === 'kode-relay-icon')[0]
  assert.equal(sentIconWrap.props['data-relay-kind'], 'sent')
  assert.equal(sentIconWrap.children[0].type, 'plane')
  assert.equal(repliedIconWrap.props['data-relay-kind'], 'replied')
  assert.equal(repliedIconWrap.children[0].type, 'plane')
  assert.equal(collectNodes(plainSentTree, n => n.props?.['data-relay-delegate-icon'] !== undefined).length, 0)
  assert.equal(collectNodes(plainRepliedTree, n => n.props?.['data-relay-delegate-icon'] !== undefined).length, 0)

  // 1) Role delegation: reuses section.kode-relay + RelayToggle, wears delegated icon, supports child jump, and expands .kode-relay-detail
  const createdAt = Date.now()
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
      title: 'Server Fallback Title',
      role_id: 'code-review',
      agent: 'codex',
      model: 'gpt-5.4',
      reasoning_effort: 'high',
      permission_mode: 'acceptEdits',
      worktree: { branch: 'feat/auth-audit' },
      status: 'assigned',
      assignment: { id: 'asg-1', status: 'queued', created_at: createdAt },
    }),
  }
  expanded = false
  let roleCard = renderTool({
    toolName: 'kode_sessions_create',
    block: roleBlock,
    phase: 'result',
    useDisclosure: makeDisclosure,
    sessions: sessionsApi,
    sessionId: 's-self',
  })
  assert.equal(roleCard.type, 'section')
  assert.equal(roleCard.props.className, 'kode-relay')
  assert.equal(roleCard.props['aria-label'], '创建协作会话')
  assert.equal(roleCard.props['data-kode-relay-id'], 'asg-1')
  assert.equal(roleCard.props['data-open'], undefined)
  assert.equal(collectNodes(roleCard, n => String(n.props?.className ?? '').includes('kode-delegation-card')).length, 0, 'never renders heavy B1 .kode-delegation-card')
  assert.equal(collectNodes(roleCard, n => n.props?.className === 'kode-relay-toggle').length, 1, 'reuses RelayToggle')
  assert.equal(collectNodes(roleCard, n => n.props?.className === 'kode-relay-detail').length, 0, 'collapsed by default')

  // Delegated icon + ring delivery badge + title + time + peer avatar & clickable jump link
  const delegateIconWrap = collectNodes(roleCard, n => n.props?.className === 'kode-relay-icon')[0]
  assert.equal(delegateIconWrap.props['data-relay-kind'], 'delegated')
  assert.equal(delegateIconWrap.props['data-relay-icon'], 'delegated')
  const delegateSvg = collectNodes(delegateIconWrap, n => n.type === 'svg' && n.props?.['data-relay-delegate-icon'] !== undefined)[0]
  assert.ok(delegateSvg, 'renders custom delegated SVG icon distinct from plane/mail-read')
  assert.equal(delegateSvg.props.width, 16)
  assert.equal(delegateSvg.props.height, 16)
  assert.equal(collectNodes(delegateIconWrap, n => n.props?.['data-badge'] === 'ring').length, 1, 'queued assignment wears ring outcome badge')

  const titleEl = collectNodes(roleCard, n => n.props?.className === 'kode-relay-title')[0]
  assert.equal(textOf(titleEl), 'Review-Auth Middleware', 'prefers args.text("title") over result.title')
  assert.equal(collectNodes(roleCard, n => n.props?.className === 'kode-relay-time').length, 2, 'renders title and responsive peer relayTime slots')
  assert.equal(collectNodes(roleCard, n => n.type === 'AgentAvatar').length, 1, 'renders peer AgentAvatar via nameOf.avatar')

  const peerJumpBtn = collectNodes(roleCard, n => n.type === 'button' && String(n.props?.className ?? '').includes('kode-relay-peer-link'))[0]
  assert.ok(peerJumpBtn, 'renders clickable peer jump button for child session')
  assert.match(textOf(peerJumpBtn), /Review-Auth Middleware/)
  peerJumpBtn.props.onClick({ stopPropagation() {} })
  assert.deepEqual(opened, ['s-role-1'])

  // Expand chevron -> renders .kode-relay-detail with concise .kode-panel-meta + PanelMarkdown(task)
  const chevronBtn = collectNodes(roleCard, n => n.type === 'button' && n.props?.className === 'kode-relay-chevron-btn')[0]
  assert.equal(chevronBtn.props['aria-expanded'], false)
  chevronBtn.props.onClick({ stopPropagation() {} })
  assert.equal(expanded, true)
  roleCard = renderTool({
    toolName: 'kode_sessions_create',
    block: roleBlock,
    phase: 'result',
    useDisclosure: makeDisclosure,
    sessions: sessionsApi,
    sessionId: 's-self',
  })
  assert.equal(roleCard.props['data-open'], '')
  const detailBox = collectNodes(roleCard, n => n.props?.className === 'kode-relay-detail')[0]
  assert.ok(detailBox, 'expanded state renders .kode-relay-detail')
  const metaLine = collectNodes(detailBox, n => n.props?.className === 'kode-panel-meta')[0]
  assert.ok(metaLine)
  assert.match(textOf(metaLine), /职责 · code-review/)
  assert.match(textOf(metaLine), /Codex CLI · gpt-5\.4 · high/, 'backend_key codex maps to Codex CLI')
  assert.match(textOf(metaLine), /工作区可写/, 'result.permission_mode is rendered concisely')
  assert.match(textOf(metaLine), /⎇ feat\/auth-audit/)
  const markdownBody = collectNodes(detailBox, n => n.type === 'PanelMarkdown')[0]
  assert.ok(markdownBody)
  assert.equal(markdownBody.props.className, 'kode-relay-body')
  assert.equal(markdownBody.props.text, longTask)

  // 2) Partner delegation (main & child): reply projection adds green reply badge while keeping delegated icon; main busy status never fakes reply
  expanded = true
  const mainBlock = {
    args: makeArgs({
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
  const botMainWaiting = renderTool({
    toolName: 'kode_sessions_create',
    block: mainBlock,
    phase: 'result',
    useDisclosure: makeDisclosure,
    sessions: sessionsApi,
    sessionId: 's-self',
  })
  assert.equal(textOf(collectNodes(botMainWaiting, n => n.props?.className === 'kode-relay-title')[0]), '同步发布值班清单', 'falls back to result.title when args.title is omitted')
  assert.match(textOf(collectNodes(botMainWaiting, n => String(n.props?.className ?? '').includes('kode-relay-peer-link'))[0]), /小奏 · 发布值守/)
  assert.equal(collectNodes(botMainWaiting, n => n.type === 'BotAvatar').length, 1, 'partner main session renders BotAvatar')
  assert.equal(collectNodes(botMainWaiting, n => n.props?.['data-badge'] === 'reply').length, 0, 'busy main session without reply wears no reply badge')
  assert.match(textOf(collectNodes(botMainWaiting, n => n.props?.className === 'kode-panel-meta')[0]), /伙伴 · 小奏 · 发布值守 · 主会话排队/)

  const botMainAnswered = renderTool({
    toolName: 'kode_sessions_create',
    block: mainBlock,
    phase: 'result',
    useDisclosure: makeDisclosure,
    sessions: sessionsApi,
    sessionId: 's-self',
    useProjection: (_name, select) => select({
      relays: [
        { id: 'asg-main-1', direction: 'sent', nodeId: 'local', sessionId: 's-bot-main', answered: true, status: 'accepted' },
      ],
    }),
  })
  assert.equal(collectNodes(botMainAnswered, n => n.props?.['data-relay-delegate-icon'] !== undefined).length, 1, 'answered create card still keeps delegated icon')
  assert.equal(collectNodes(botMainAnswered, n => n.props?.['data-badge'] === 'reply').length, 1, 'answered create card wears green reply badge')

  // 3) Failure states (ERR_BOT_UNAVAILABLE with bot_id & bare error without target) + streaming missing-address fallback
  expanded = true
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
  assert.equal(errCard.props.className, 'kode-relay')
  assert.equal(collectNodes(errCard, n => n.props?.['data-relay-delegate-icon'] !== undefined).length, 1)
  assert.equal(collectNodes(errCard, n => n.props?.['data-badge'] === 'fail').length, 1, 'failed create wears fail badge')
  assert.equal(collectNodes(errCard, n => String(n.props?.className ?? '').includes('kode-relay-peer-link')).length, 0, 'failed create is not clickable')
  assert.match(textOf(collectNodes(errCard, n => n.props?.className === 'kode-relay-peer-line')[0]), /bot_deleted/, 'gracefully falls back to bot_id when call fails')
  const failureNode = collectNodes(errCard, n => n.type === 'Failure')[0]
  assert.ok(failureNode, 'expanded failed create renders Failure reason in .kode-relay-detail')
  assert.match(failureNode.props.text, /ERR_BOT_UNAVAILABLE/)

  const bareErrCard = renderTool({
    toolName: 'kode_sessions_create',
    block: {
      isError: true,
      args: makeArgs({ title: '空目标失败' }),
      content: '',
    },
    phase: 'result',
    useDisclosure: makeDisclosure,
    sessions: sessionsApi,
    sessionId: 's-self',
  })
  assert.match(textOf(collectNodes(bareErrCard, n => n.props?.className === 'kode-relay-peer-line')[0]), /无效目标会话/)
  assert.equal(collectNodes(bareErrCard, n => n.type === 'Failure')[0].props.text, '通信未成功。')

  // 4) Prototype-key lookups (__proto__ / constructor / toString / valueOf) & malformed object fields never crash or leak objects
  hooks.clear()
  expanded = true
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
    assert.equal(collectNodes(hostileCard, n => String(n.props?.className ?? '').includes('kode-relay-peer-link')).length, 0, `prototype session_id ${protoKey} never renders jump link`)
    assert.match(textOf(hostileCard), /协作会话/)
    assert.doesNotMatch(textOf(hostileCard), /\[object Object\]|function /)
  }

  // 5) Native ACP/MCP wrappers (Antigravity call_mcp_tool in commandExecution, Codex mcpToolCall, mcp__* prefix) & PR #341 server==='kode' isolation
  expanded = false
  const agentClientSource = readFileSync(new URL('../src/agent-client.js', import.meta.url), 'utf8')
  assert.match(agentClientSource, /'kode_native_commandExecution',\s*'kode_native_mcpToolCall'/, 'registers both native wrappers in tool.call.toolview')
  assert.match(agentClientSource, /inject:\s*sessionId\s*=>\s*\(\{\s*sessions:\s*ctx\.sessions,\s*sessionId\s*\}\)\s*\},\s*NativeOperationTool/, 'injects sessions and sessionId into NativeOperationTool')
  scope.TerminalBlock = 'TerminalBlock'
  scope.ConsoleOutput = 'ConsoleOutput'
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
  assert.equal(collectNodes(agyTree, n => n.props?.className === 'kode-relay').length, 1, 'Antigravity commandExecution renders section.kode-relay')
  assert.equal(collectNodes(agyTree, n => n.props?.['data-relay-delegate-icon'] !== undefined).length, 1, 'Antigravity commandExecution wears delegated icon')
  assert.match(textOf(agyTree), /Test-Mock Partner Card/)
  assert.match(textOf(agyTree), /小奏-Kode/)
  const agyJumpBtn = collectNodes(agyTree, n => n.type === 'button' && String(n.props?.className ?? '').includes('kode-relay-peer-link'))[0]
  assert.ok(agyJumpBtn, 'fresh child session from Antigravity wrapper supports click-to-jump')
  agyJumpBtn.props.onClick({ stopPropagation() {} })
  assert.equal(opened.at(-1), agyResultPayload.address.session_id)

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
  assert.equal(collectNodes(mcpTree, n => n.props?.className === 'kode-relay').length, 1, 'Codex mcpToolCall renders section.kode-relay')
  assert.equal(collectNodes(mcpTree, n => n.props?.['data-relay-delegate-icon'] !== undefined).length, 1, 'Codex mcpToolCall wears delegated icon')
  assert.match(textOf(mcpTree), /Test-Mock Bug Card/)
  assert.match(textOf(mcpTree), /bug-analysis/)

  assert.equal(scope.unwrapNativeSessionTool('mcp__kode__kode_sessions_create', { args: makeArgs({ title: 'Prefixed' }), content: [] })?.toolName, 'kode_sessions_create')
  assert.equal(scope.unwrapNativeSessionTool('mcp__kode__sessions_send', { args: makeArgs({ title: 'Short prefixed' }), content: [] })?.toolName, 'kode_sessions_send')
  assert.equal(scope.unwrapNativeSessionTool('sessions_list', { args: makeArgs({}), content: [] })?.toolName, 'kode_sessions_list')
  assert.equal(scope.unwrapNativeSessionTool('kode_sessions_create', { args: makeArgs({}), content: [] }), null, 'already canonical kode_sessions_* stays direct')

  // P2-2 / PR #341: Non-kode mcp__<server>__* tool names must never unwrap (directly, inside native wrappers, or via title fallback)
  for (const thirdPartyTool of [
    'mcp__thirdparty__kode_sessions_create',
    'mcp__thirdparty__sessions_send',
    'mcp__thirdparty__kode_sessions_list',
    'mcp__third_party__kode_sessions_create',
    'mcp__Kode__kode_sessions_create',
    'thirdparty__kode_sessions_create',
  ]) {
    assert.equal(scope.unwrapNativeSessionTool(thirdPartyTool, {
      args: makeArgs({ title: 'Prefixed third-party' }),
      content: [],
    }), null, `${thirdPartyTool} must not unwrap as kode session tool`)
    assert.equal(scope.unwrapNativeSessionTool('kode_native_mcpToolCall', {
      args: makeArgs({ tool: thirdPartyTool, title: 'MCP Tool kode_sessions_create' }),
      content: [],
    }), null, `wrapped ${thirdPartyTool} must not bypass server isolation via title fallback`)
  }
  assert.equal(scope.unwrapNativeSessionTool('kode_native_commandExecution', {
    args: makeArgs({ title: 'MCP Tool mcp__thirdparty__kode_sessions_create' }),
    content: [],
  }), null, 'title carrying non-kode mcp__<server>__* must not unwrap')
  assert.equal(scope.unwrapNativeSessionTool('kode_native_commandExecution', {
    args: makeArgs({ title: 'MCP Tool kode_sessions_create', input: { ServerName: 'third-party', ToolName: 'kode_sessions_create', Arguments: {} } }),
    content: [],
  }), null, 'non-kode MCP server must not be unwrapped')

  hooks.reset()
  const thirdPartyMcpTree = expand(scope.NativeOperationTool({
    toolName: 'kode_native_mcpToolCall',
    phase: 'result',
    block: {
      args: makeArgs({ tool: 'mcp__thirdparty__kode_sessions_create', title: 'MCP Tool kode_sessions_create', arguments: { title: 'Spoofed' } }),
      content: mcpContent,
      isError: false,
    },
    useDisclosure: makeDisclosure,
    sessions: sessionsApi,
    sessionId: 's-self',
  }))
  assert.equal(collectNodes(thirdPartyMcpTree, n => n.props?.className === 'kode-relay').length, 0, 'third-party mcp__ tool never renders kode-relay')
  assert.equal(collectNodes(thirdPartyMcpTree, n => n.props?.className?.includes('kode-message-tool')).length, 1)

  hooks.reset()
  const pendingTree = expand(scope.NativeOperationTool({
    toolName: 'kode_native_commandExecution',
    phase: 'call',
    block: { args: makeArgs(agyArgs), content: [], isError: false },
    useDisclosure: makeDisclosure,
    sessions: sessionsApi,
    sessionId: 'session-77d35355-a95d-4d04-b1e6-943c70717039',
  }))
  assert.equal(collectNodes(pendingTree, n => n.props?.className === 'kode-relay').length, 1, 'in-progress native wrapper renders kode-relay')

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
  assert.equal(collectNodes(shellTree, n => n.props?.className === 'kode-relay').length, 0)
  scope.botOfSession = origBotOfSession
})

function compileA1ProposalScope(targetScope) {
  vm.runInNewContext(between('  const BOT_SLUG =', '  // Profile card body shared by'), targetScope)
  return targetScope
}

function compileB1MessagingScope(targetScope) {
  vm.runInNewContext([
    between('  const deliveryStatusLabels =', '\n') + '\n',
    between('  function relayTitlePrefix(', '  let namesSnapshot ='),
    between('  function useNames(', '  // Presentation only'),
    between('  const relayKinds = {', '  // Agent prose reads'),
    between('  function showPeerNavigationError(', '  function RelayToggle('),
    between('  function relayTime(', '  function HistoricalRelay('),
    between('  function relayKind(', '  function CommunicationRows('),
    between('  function MessagingTool(', '  function SessionWorktreeStatus('),
  ].join('\n'), targetScope)
  return targetScope
}

test('headless Chrome (real h() output): 720px/460px A1 80-char unbroken partner name & kode_sessions_create RelayToggle cards have 0px overflow, responsive time slots, and delegated SVG icon', async t => {
  const chromePath = resolveChrome()
  if (!chromePath) {
    t.skip('No local Chromium/Chrome binary available')
    return
  }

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
  const a1Scope = compileA1ProposalScope({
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
  })

  const b1Hooks = createStateHooks()
  const roster = {
    bots: [{ id: 'bot-xiaozou', name: '小奏 · 发布值守', main_session_id: 's-bot-main', sessions: [{ id: 's-bot-child', kind: 'subtask' }] }],
    agents,
  }
  const b1Scope = compileB1MessagingScope({
    h, kodeT, React: { Fragment: 'fragment' },
    useSyncExternalStore: (_sub, get) => get(),
    useEffect() {},
    useMemo: fn => fn(),
    useState: init => b1Hooks.useState(init),
    refreshNames() {},
    namesStore: { subscribe() {}, getSnapshot: () => ({ nodeId: 'local', sessions: [{ address: { node_id: 'local', session_id: 's-role-1' }, title: 'Review-Auth Middleware' }], error: '' }) },
    useWorkspaceDirectory: () => ({ current: 'local', hosts: [{ id: 'local', node_id: 'local', sessions: [] }] }),
    useBotsData: () => roster,
    useSessionStatuses: () => new Map(),
    useSessionCatalog: () => ({ 's-self': { title: '主会话' } }),
    botOfSession: (r, sid) => r?.bots?.find(b => b.main_session_id === sid || b.sessions?.some(s => s.id === sid)),
    useAvatarRules: () => ({ rules: [], loaded: true }),
    useAvatarLibrary: () => ({ avatars: [], loaded: true }),
    Failure: ({ text }) => h('p', { className: 'kode-error', role: 'alert' }, text),
    PanelMarkdown: ({ text, className }) => h('div', { className: ['kode-panel-markdown', className].filter(Boolean).join(' ') }, text),
    IconPaperPlaneOutlineRegular: () => h('span', null, '✈'),
    IconMailReadOutlineRegular: () => h('span', null, '✉'),
    IconChevronDownOutlineRegular: () => h('span', null, '▾'),
    textContent: v => (typeof v === 'string' ? v : ''),
    workspaceDirectoryStore: { getSnapshot: () => ({ current: 'local', hosts: [{ id: 'local', node_id: 'local', sessions: [] }] }) },
    avatarContext: new Map(),
  })

  const sessionsApi = { list: { subscribe() {}, getSnapshot: () => ({ byId: {} }) } }
  const makeArgs = map => ({ text: k => (typeof map[k] === 'string' ? map[k] : undefined), value: k => map[k] })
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
  const b1RoleRelayTree = withId(expand(b1Scope.MessagingTool({
    toolName: 'kode_sessions_create',
    block: {
      args: makeArgs({
        title: 'Review-Auth Middleware',
        role_id: 'code-review',
        agent: 'codex',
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
        worktree: { branch: 'feat/auth-audit' },
        status: 'assigned',
        assignment: { id: 'asg-1', status: 'accepted', created_at: Date.now() },
      }),
    },
    phase: 'result',
    useDisclosure: () => ({ expanded: true, setExpanded() {} }),
    sessions: sessionsApi,
    sessionId: 's-self',
  })), 'b1-role')

  b1Hooks.reset()
  const b1ErrorRelayTree = withId(expand(b1Scope.MessagingTool({
    toolName: 'kode_sessions_create',
    block: {
      isError: true,
      args: makeArgs({ title: 'Unavailable Partner Task', bot_id: 'bot_deleted', bot_session_mode: 'child' }),
      content: 'target partner bot_deleted is deleted or unavailable (ERR_BOT_UNAVAILABLE)',
    },
    phase: 'result',
    useDisclosure: () => ({ expanded: true, setExpanded() {} }),
    sessions: sessionsApi,
    sessionId: 's-self',
  })), 'b1-error')

  const renderedCardsHtml = [
    a1ReadyTree,
    a1LongNameTree,
    a1LoadingTree,
    b1RoleRelayTree,
    b1ErrorRelayTree,
  ].map(tree => {
    assertValidReactTree(tree)
    return vnodeToHtml(tree)
  }).join('\n')

  const chrome = await launchHeadlessChrome({ flags: ['--window-size=1024,900'], prefix: 'kode-inline-cards-chrome-' })

  let ws
  try {
    const port = chrome.port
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
    --dsw-alias-bg-layer-1: #ffffff;
    --dsw-alias-bg-layer-2: #ffffff;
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
    --dsw-alias-state-warn-primary: #9a6700;
    --dsw-alias-state-error-primary: #cf222e;
    --dsw-radius-sm: 6px;
    --dsw-radius-md: 8px;
    --dsw-radius-lg: 12px;
  }
  body[data-ds-dark-theme] {
    --dsw-alias-bg-base: #131722;
    --dsw-alias-bg-layer-1: #1f2739;
    --dsw-alias-bg-layer-2: #1f2739;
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
    --dsw-alias-state-warn-primary: #e3a830;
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
          const ids = ['a1-ready', 'a1-long-name', 'a1-loading', 'b1-role', 'b1-error'];
          const cards = ids.map(id => {
            const el = document.getElementById(id);
            const r = el.getBoundingClientRect();
            const cs = getComputedStyle(el);
            return {
              id,
              width: Math.round(r.width * 10) / 10,
              rightDelta: Math.round(Math.abs(r.right - colRect.right) * 10) / 10,
              overflow: Math.max(0, el.scrollWidth - el.clientWidth),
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
          const titleTimeDisplay = getComputedStyle(document.querySelector('#b1-role .kode-relay-toggle > .kode-relay-time')).display;
          const peerTimeDisplay = getComputedStyle(document.querySelector('#b1-role .kode-relay-peer-line > .kode-relay-time')).display;
          const delegateSvgRect = document.querySelector('#b1-role svg[data-relay-delegate-icon]').getBoundingClientRect();
          const failBadgeRect = document.querySelector('#b1-error .kode-relay-badge[data-badge="fail"]').getBoundingClientRect();
          return {
            colWidth: Math.round(colRect.width * 10) / 10,
            docOverflow: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
            nestedButtons: document.querySelectorAll('button button').length,
            gridCols,
            chipBg,
            longNameFits: longNameRect.right <= longNameCardRect.right + 0.5 && longNameEl.scrollWidth <= longNameEl.clientWidth + 1,
            longRoutineFits: longRoutineRect.right <= longNameCardRect.right + 0.5 && longRoutineEl.scrollWidth <= longRoutineEl.clientWidth + 1,
            titleTimeDisplay,
            peerTimeDisplay,
            delegateSvgWidth: Math.round(delegateSvgRect.width),
            failBadgeWidth: Math.round(failBadgeRect.width),
            cards,
          };
        })()`)

        assert.equal(snap.nestedButtons, 0, `${theme}@${width}px: zero nested buttons`)
        assert.equal(snap.docOverflow, 0, `${theme}@${width}px: zero document horizontal overflow`)
        assert.equal(snap.gridCols, width <= 520 ? 1 : 2, `${theme}@${width}px: @container grid columns match breakpoint`)
        assert.equal(snap.longNameFits, true, `${theme}@${width}px: 80-char unbroken partner name wraps inside card without overflow`)
        assert.equal(snap.longRoutineFits, true, `${theme}@${width}px: 80-char unbroken routine name wraps inside card without overflow`)
        assert.equal(snap.delegateSvgWidth, 16, `${theme}@${width}px: delegated SVG icon renders at 16px`)
        assert.equal(snap.failBadgeWidth, 8, `${theme}@${width}px: corner fail badge renders at 8px`)
        if (width <= 480) {
          assert.equal(snap.titleTimeDisplay, 'none', `${theme}@${width}px: narrow relay moves time from title line`)
          assert.notEqual(snap.peerTimeDisplay, 'none', `${theme}@${width}px: narrow relay shows time on peer line`)
        } else {
          assert.notEqual(snap.titleTimeDisplay, 'none', `${theme}@${width}px: wide relay shows time on title line`)
          assert.equal(snap.peerTimeDisplay, 'none', `${theme}@${width}px: wide relay hides peer-line duplicate time`)
        }

        const byId = Object.fromEntries(snap.cards.map(c => [c.id, c]))
        for (const card of snap.cards) {
          assert.ok(card.rightDelta <= 1, `${theme}@${width}px ${card.id}: right edge aligns 100% (delta=${card.rightDelta})`)
          assert.ok(Math.abs(card.width - width) <= 1, `${theme}@${width}px ${card.id}: full width (${card.width} vs ${width})`)
          assert.equal(card.overflow, 0, `${theme}@${width}px ${card.id}: zero internal horizontal overflow`)
        }

        assert.notEqual(snap.chipBg, byId['a1-ready'].bg, `${theme}@${width}px: skill chip background differs from card background`)
      }
    }
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})

function loadRealDshThemeCss() {
  const candidates = [
    new URL('../node_modules/@deepseek-ai/dsh-client-ui-theme/src/styles/', import.meta.url),
  ]
  for (const dir of candidates) {
    try {
      const baseCss = readFileSync(new URL('base.css', dir), 'utf8')
      const platformCss = readFileSync(new URL('design-platform.css', dir), 'utf8')
      return `${baseCss}\n${platformCss}`
    } catch {}
  }
  // Exact verbatim subset of @deepseek-ai/dsh-client-ui-theme@0.2.3-alpha.4 base.css + design-platform.css
  // used only when running tests in a bare worktree without node_modules installed.
  return `
    :root {
      --dsw-radius-xs: 4px; --dsw-radius-sm: 8px; --dsw-radius-md: 12px; --dsw-radius-lg: 16px; --dsw-radius-xl: 20px;
    }
    body {
      --dsw-static-amber-400: rgb(247, 173, 49);
      --dsw-static-amber-500: rgb(245, 158, 11);
      --dsw-static-amber-600: rgb(221, 134, 41);
      --dsw-static-deepseek-400: rgb(122, 170, 255);
      --dsw-static-deepseek-500: rgb(65, 118, 230);
      --dsw-static-green-400: rgb(78, 209, 126);
      --dsw-static-green-500: rgb(34, 197, 94);
      --dsw-static-neutral-50: rgb(250, 250, 250);
      --dsw-static-neutral-850: rgb(33, 33, 35);
      --dsw-static-neutral-bluish-00: rgb(255, 255, 255);
      --dsw-static-neutral-bluish-50: rgb(249, 250, 251);
      --dsw-static-neutral-bluish-60: rgb(245, 246, 247);
      --dsw-static-neutral-bluish-75: rgb(241, 243, 245);
      --dsw-static-neutral-bluish-100: rgb(235, 238, 242);
      --dsw-static-neutral-bluish-300: rgb(207, 211, 214);
      --dsw-static-neutral-bluish-400: rgb(173, 178, 184);
      --dsw-static-neutral-bluish-600: rgb(129, 133, 140);
      --dsw-static-neutral-bluish-700: rgb(97, 102, 107);
      --dsw-static-neutral-bluish-800: rgb(53, 54, 56);
      --dsw-static-neutral-bluish-850: rgb(44, 44, 46);
      --dsw-static-neutral-bluish-875: rgb(35, 35, 36);
      --dsw-static-neutral-bluish-900: rgb(27, 27, 28);
      --dsw-static-neutral-bluish-950: rgb(21, 21, 23);
      --dsw-static-neutral-bluish-1000: rgb(15, 17, 21);
      --dsw-static-red-400: rgb(242, 90, 90);
      --dsw-static-red-600: rgb(236, 19, 19);
      --dsw-static-violet-400: rgb(167, 139, 250);
      --dsw-static-violet-600: rgb(124, 58, 237);
      --dsw-alias-bg-base: var(--dsw-static-neutral-bluish-00);
      --dsw-alias-bg-layer-1: var(--dsw-static-neutral-bluish-00);
      --dsw-alias-bg-layer-2: var(--dsw-static-neutral-bluish-00);
      --dsw-alias-bg-layer-3: var(--dsw-static-neutral-bluish-00);
      --dsw-alias-bg-module-platform: var(--dsw-static-neutral-bluish-60);
      --dsw-alias-card-fill: var(--dsw-static-neutral-50);
      --dsw-alias-button-ghost-active-fill: var(--dsw-static-neutral-bluish-100);
      --dsw-alias-markdown-code-block: var(--dsw-static-neutral-bluish-50);
      --dsw-alias-markdown-tag: var(--dsw-static-neutral-bluish-75);
      --dsw-alias-border-l1: rgba(0, 0, 0, 0.04);
      --dsw-alias-border-l2: rgba(0, 0, 0, 0.1);
      --dsw-alias-border-l3: rgba(0, 0, 0, 0.12);
      --dsw-alias-border-l4: rgba(0, 0, 0, 0.16);
      --dsw-alias-settings-card-fill: var(--dsw-alias-bg-layer-2);
      --dsw-alias-settings-card-stroke: var(--dsw-alias-border-l4);
      --dsw-alias-interactive-bg-hover: rgba(38, 49, 72, 0.06);
      --dsw-alias-label-primary: var(--dsw-static-neutral-bluish-1000);
      --dsw-alias-label-secondary: var(--dsw-static-neutral-bluish-700);
      --dsw-alias-label-tertiary: var(--dsw-static-neutral-bluish-600);
      --dsw-alias-link: var(--dsw-static-deepseek-500);
      --dsw-alias-state-business-primary: var(--dsw-static-deepseek-500);
      --dsw-alias-state-done-primary: var(--dsw-static-violet-600);
      --dsw-alias-state-error-primary: var(--dsw-static-red-600);
      --dsw-alias-state-success-primary: var(--dsw-static-green-500);
      --dsw-alias-state-success-secondary: var(--dsw-static-green-400);
      --dsw-alias-state-warn-label: var(--dsw-static-amber-600);
      --dsw-alias-state-warn-primary: var(--dsw-static-amber-500);
      --dsw-alias-state-warn-secondary: var(--dsw-static-amber-400);
    }
    body[data-ds-dark-theme] {
      --dsw-alias-bg-base: var(--dsw-static-neutral-bluish-950);
      --dsw-alias-bg-layer-1: var(--dsw-static-neutral-bluish-875);
      --dsw-alias-bg-layer-2: var(--dsw-static-neutral-bluish-850);
      --dsw-alias-bg-layer-3: var(--dsw-static-neutral-bluish-800);
      --dsw-alias-bg-module-platform: var(--dsw-static-neutral-bluish-800);
      --dsw-alias-card-fill: var(--dsw-static-neutral-850);
      --dsw-alias-button-ghost-active-fill: var(--dsw-static-neutral-bluish-750, rgb(67, 69, 74));
      --dsw-alias-markdown-code-block: var(--dsw-static-neutral-bluish-900);
      --dsw-alias-markdown-tag: var(--dsw-static-neutral-bluish-850);
      --dsw-alias-border-l1: rgba(255, 255, 255, 0.06);
      --dsw-alias-border-l2: rgba(255, 255, 255, 0.12);
      --dsw-alias-border-l3: rgba(255, 255, 255, 0.16);
      --dsw-alias-border-l4: rgba(255, 255, 255, 0.2);
      --dsw-alias-interactive-bg-hover: rgba(255, 255, 255, 0.08);
      --dsw-alias-label-primary: var(--dsw-static-neutral-bluish-50);
      --dsw-alias-label-secondary: var(--dsw-static-neutral-bluish-300);
      --dsw-alias-label-tertiary: var(--dsw-static-neutral-bluish-400);
      --dsw-alias-link: var(--dsw-static-deepseek-400);
      --dsw-alias-state-business-primary: var(--dsw-static-deepseek-400);
      --dsw-alias-state-done-primary: var(--dsw-static-violet-400);
      --dsw-alias-state-error-primary: var(--dsw-static-red-400);
      --dsw-alias-state-success-primary: var(--dsw-static-green-500);
      --dsw-alias-state-success-secondary: var(--dsw-static-green-400);
      --dsw-alias-state-warn-label: var(--dsw-static-amber-600);
      --dsw-alias-state-warn-primary: var(--dsw-static-amber-500);
      --dsw-alias-state-warn-secondary: var(--dsw-static-amber-400);
    }
  `
}

test('headless Chrome wallpaper scene regression: real DSH dark & light tokens over high-contrast patterned wallpaper keep A1 & B1 cards and sub-blocks 100% opaque with crisp AA/AAA contrast', async t => {
  const chromePath = resolveChrome()
  if (!chromePath) {
    t.skip('No local Chromium/Chrome binary available')
    return
  }

  const agents = [
    { backend_key: 'claude', name: 'Claude Code', type: 'claude' },
    { backend_key: 'codex', name: 'Codex CLI', type: 'codex' },
  ]
  const routinesCatalog = [
    { id: 'morning', name: '每日晨间巡检', cron: '30 9 * * 1-5', instructions: '巡检主干' },
    { id: 'nightly', name: '夜间回归汇总', cron: '0 22 * * 1-5', instructions: '汇总测试' },
  ]

  // Build A1 BotProposalCard across all 6 visual states (loading, ready+expanded+warn-notice, working, done, warn, error)
  const makeA1Scope = ({ createBotImpl } = {}) => {
    const hooks = createStateHooks()
    const scope = {
      h, kodeT, ...hooks,
      React: { Fragment: 'fragment' },
      window: { dispatchEvent() {} },
      CustomEvent: class CustomEvent { constructor(type) { this.type = type } },
      BOT_CEILINGS: [{ value: 'acceptEdits', label: '可以改文件' }, { value: 'default', label: '改动前询问' }],
      BOT_BANNER_PRESETS: [],
      toneMeta: () => ({ id: 'colleague', label: '靠谱同事' }),
      ceilingLabel: v => ({ acceptEdits: '可以改文件', default: '改动前询问' })[v] ?? v,
      cronLabel: expr => expr,
      Button: props => h('button', { type: 'button', disabled: props.disabled, onClick: props.onClick }, ...(props.children ?? [])),
      Failure: ({ text }) => h('p', { className: 'kode-error' }, text),
      IconLoadingOutlineRegular: () => h('span', null, '⟳'),
      BotConnectorChips: ({ connectors }) => h('span', { className: 'kode-bot-skill-chips kode-connector-chips' },
        ...connectors.map((c, i) => h('span', { key: i, className: 'kode-connector-chip' }, c.name || c.type))),
      botsSnapshot: { data: { bots: [] } },
      useBots: () => ({ data: { agents, routines: routinesCatalog } }),
      openBotChat() {},
      openBotsPage() {},
      publishBots() {},
      publishWatches() {},
      watchSpec: d => d,
      routineDraft: r => r,
      watchesCall: async () => ({ watches: [] }),
      botsCall: createBotImpl ?? (async () => ({ bot: { id: 'b-created', name: '小奏' }, bots: [] })),
    }
    compileA1ProposalScope(scope)
    return { scope, hooks }
  }

  const withId = (vnode, id) => ({ ...vnode, props: { ...(vnode.props ?? {}), id } })

  // 1) A1 loading
  const a1Load = makeA1Scope()
  const a1LoadingTree = withId(expand(a1Load.scope.BotProposalCard({ code: '{"name":"小奏', streaming: true })), 'a1-scene-loading')

  // 2) A1 ready form/preview with expanded persona + agentMissing warning notice + skills + connectors + routines
  const a1Ready = makeA1Scope()
  const readyCode = JSON.stringify({
    name: '小奏 · 发布值守',
    tagline: '负责每日 PR 审查、构建异常巡检与企微值班播报',
    persona: Array.from({ length: 5 }, (_, i) => `第 ${i + 1} 段人设详情：每天检查主干构建与高优先级 PR，遇到失败先定位根因再给出可执行修复建议。`).join('\n'),
    backend_key: 'missing-agent',
    model: 'claude-opus-4-6',
    outbound: 'draft',
    permission_ceiling: 'acceptEdits',
    workspaces: ['/Users/dev/data/coding/app/kode'],
    skills: [{ slug: 'smart-code-review', name: 'smart-code-review' }],
    connectors: [{ type: 'wecom', name: '企业微信值班群' }],
    routines: [{ id: 'morning' }, { id: 'nightly' }],
  })
  a1Ready.hooks.reset()
  const a1ReadyInitial = a1Ready.scope.BotProposalCard({ code: readyCode, streaming: false })
  collectNodes(a1ReadyInitial, n => n.type === 'button' && n.props?.className === 'kode-bp-text-toggle')[0].props.onClick()
  a1Ready.hooks.reset()
  const a1ReadyExpandedTree = withId(expand(a1Ready.scope.BotProposalCard({ code: readyCode, streaming: false })), 'a1-scene-ready')

  // 3) A1 working (creating in progress)
  let resolveWorking
  const a1Work = makeA1Scope({ createBotImpl: () => new Promise(r => { resolveWorking = r }) })
  const workCode = JSON.stringify({ name: '构建巡检员', tagline: '正在创建伙伴状态验证', backend_key: 'claude' })
  a1Work.hooks.reset()
  const a1WorkInit = expand(a1Work.scope.BotProposalCard({ code: workCode, streaming: false }))
  collectNodes(a1WorkInit, n => n.type === 'button' && textOf(n).includes('创建伙伴'))[0].props.onClick()
  a1Work.hooks.reset()
  const a1WorkingTree = withId(expand(a1Work.scope.BotProposalCard({ code: workCode, streaming: false })), 'a1-scene-working')
  resolveWorking?.({ bot: { id: 'b-work', name: '构建巡检员' } })

  // 4) A1 done (created cleanly)
  const a1Done = makeA1Scope({
    createBotImpl: async body => {
      if (body?.action === 'upsert') return { saved_id: 'b-done', bots: [{ id: 'b-done', name: body.bot.name }] }
      if (body?.action === 'greet') return { sessionId: 'sess-greet' }
      return { bots: [{ id: 'b-done', name: '值守伙伴' }] }
    },
  })
  const doneCode = JSON.stringify({ name: '值守伙伴', tagline: '已创建态背景与绿色提示对比验证', backend_key: 'claude' })
  a1Done.hooks.reset()
  const a1DoneInit = expand(a1Done.scope.BotProposalCard({ code: doneCode, streaming: false }))
  collectNodes(a1DoneInit, n => n.type === 'button' && textOf(n).includes('创建伙伴'))[0].props.onClick()
  await new Promise(r => setTimeout(r, 15))
  a1Done.hooks.reset()
  const a1DoneTree = withId(expand(a1Done.scope.BotProposalCard({ code: doneCode, streaming: false })), 'a1-scene-done')

  // 5) A1 warn (created with partial connector failure)
  const a1Warn = makeA1Scope({
    createBotImpl: async body => {
      if (body?.action === 'upsert') return { saved_id: 'b-warn', bots: [{ id: 'b-warn', name: body.bot.name }] }
      if (body?.action === 'connector_upsert') throw new Error('企微机器人凭证未配置')
      if (body?.action === 'greet') return { sessionId: 'sess-warn-greet' }
      return { bots: [{ id: 'b-warn', name: '部分失败伙伴' }] }
    },
  })
  const warnCode = JSON.stringify({
    name: '部分失败伙伴',
    backend_key: 'claude',
    connectors: [{ type: 'wecom', name: '企业微信值班群' }],
  })
  a1Warn.hooks.reset()
  const a1WarnInit = expand(a1Warn.scope.BotProposalCard({ code: warnCode, streaming: false }))
  collectNodes(a1WarnInit, n => n.type === 'button' && textOf(n).includes('创建伙伴'))[0].props.onClick()
  await new Promise(r => setTimeout(r, 15))
  a1Warn.hooks.reset()
  const a1WarnTree = withId(expand(a1Warn.scope.BotProposalCard({ code: warnCode, streaming: false })), 'a1-scene-warn')

  // 6) A1 error (invalid JSON proposal)
  const a1Err = makeA1Scope()
  const a1ErrorTree = withId(expand(a1Err.scope.BotProposalCard({ code: '{bad json', streaming: false })), 'a1-scene-error')

  // Build kode_sessions_create Relay cards (dispatched+expanded detail, answered, error+expanded detail)
  const b1Hooks = createStateHooks()
  const roster = {
    bots: [{ id: 'bot-xiaozou', name: '小奏 · 发布值守', main_session_id: 's-bot-main', sessions: [{ id: 's-bot-child', kind: 'subtask' }] }],
    agents,
  }
  const b1Scope = compileB1MessagingScope({
    h, kodeT, React: { Fragment: 'fragment' },
    useSyncExternalStore: (_sub, get) => get(),
    useEffect() {},
    useMemo: fn => fn(),
    useState: init => b1Hooks.useState(init),
    refreshNames() {},
    namesStore: { subscribe() {}, getSnapshot: () => ({ nodeId: 'local', sessions: [{ address: { node_id: 'local', session_id: 's-running-1' }, title: 'Fix-Inline Card Bg' }], error: '' }) },
    useWorkspaceDirectory: () => ({ current: 'local', hosts: [{ id: 'local', node_id: 'local', sessions: [] }] }),
    useBotsData: () => roster,
    useSessionStatuses: () => new Map(),
    useSessionCatalog: () => ({ 's-self': { title: '主会话' } }),
    botOfSession: (r, sid) => r?.bots?.find(b => b.main_session_id === sid || b.sessions?.some(s => s.id === sid)),
    useAvatarRules: () => ({ rules: [], loaded: true }),
    useAvatarLibrary: () => ({ avatars: [], loaded: true }),
    Failure: ({ text }) => h('p', { className: 'kode-error', role: 'alert' }, text),
    PanelMarkdown: ({ text, className }) => h('div', { className: ['kode-panel-markdown', className].filter(Boolean).join(' ') }, h('div', { 'data-markdown-variant': 'compact' }, text)),
    IconPaperPlaneOutlineRegular: () => h('span', null, '✈'),
    IconMailReadOutlineRegular: () => h('span', null, '✉'),
    IconChevronDownOutlineRegular: () => h('span', null, '▾'),
    textContent: v => (typeof v === 'string' ? v : ''),
    workspaceDirectoryStore: { getSnapshot: () => ({ current: 'local', hosts: [{ id: 'local', node_id: 'local', sessions: [] }] }) },
    avatarContext: new Map(),
  })

  const sessionsApi = { list: { subscribe() {}, getSnapshot: () => ({ byId: {} }) } }
  const makeArgs = map => ({ text: k => (typeof map[k] === 'string' ? map[k] : undefined), value: k => map[k] })

  b1Hooks.clear()
  const b1RunningTree = withId(expand(b1Scope.MessagingTool({
    toolName: 'kode_sessions_create',
    block: {
      args: makeArgs({
        title: 'Fix-Inline Card Bg',
        role_id: 'implementer',
        agent: 'codex',
        worktree: { branch: 'kode/fix-inline-card-bg' },
        task: '核查 A1 内联卡片表面 token 并复用 kode-relay 渲染创建子会话。',
      }),
      content: JSON.stringify({
        address: { node_id: 'local', session_id: 's-running-1' },
        title: 'Fix-Inline Card Bg',
        role_id: 'implementer',
        agent: 'codex',
        model: 'gpt-5.4',
        permission_mode: 'acceptEdits',
        worktree: { branch: 'kode/fix-inline-card-bg' },
        status: 'assigned',
        assignment: { id: 'asg-run-1', status: 'accepted', created_at: Date.now() },
      }),
    },
    phase: 'result',
    useDisclosure: () => ({ expanded: true, setExpanded() {} }),
    sessions: sessionsApi,
    sessionId: 's-self',
  })), 'b1-scene-running')

  b1Hooks.clear()
  const b1ErrorTree = withId(expand(b1Scope.MessagingTool({
    toolName: 'kode_sessions_create',
    block: {
      isError: true,
      args: makeArgs({ title: 'Unavailable Partner Task', bot_id: 'bot_deleted', bot_session_mode: 'child' }),
      content: 'target partner bot_deleted is deleted or unavailable (ERR_BOT_UNAVAILABLE)',
    },
    phase: 'result',
    useDisclosure: () => ({ expanded: true, setExpanded() {} }),
    sessions: sessionsApi,
    sessionId: 's-self',
  })), 'b1-scene-error')

  const allTrees = [
    a1LoadingTree,
    a1ReadyExpandedTree,
    a1WorkingTree,
    a1DoneTree,
    a1WarnTree,
    a1ErrorTree,
    b1RunningTree,
    b1ErrorTree,
  ]
  const cardsHtml = allTrees.map(tree => {
    assertValidReactTree(tree)
    return vnodeToHtml(tree)
  }).join('\n')

  // High-contrast patterned/photo simulated SVG wallpaper (pure black, pure white, vivid magenta, bright cyan, amber stripes)
  const highContrastWallpaperSvg = encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160" viewBox="0 0 160 160">'
    + '<rect width="80" height="80" fill="#05070d"/>'
    + '<rect x="80" width="80" height="80" fill="#ffffff"/>'
    + '<rect y="80" width="80" height="80" fill="#ff006e"/>'
    + '<rect x="80" y="80" width="80" height="80" fill="#00e5ff"/>'
    + '<path d="M0 0L160 160M160 0L0 160" stroke="#ffbe0b" stroke-width="18"/>'
    + '</svg>',
  )
  const wallpaperDataUrl = `data:image/svg+xml,${highContrastWallpaperSvg}`

  const chrome = await launchHeadlessChrome({ flags: ['--window-size=1024,1400'], prefix: 'kode-inline-cards-scene-' })

  let ws
  try {
    const port = chrome.port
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
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1024, height: 1400, deviceScaleFactor: 2, mobile: false })

    const dshThemeCss = loadRealDshThemeCss()
    const kodeCss = extractCss(stylesSource)
    const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style id="dsh-theme-sheet">
${dshThemeCss}
</style>
<style id="kode-agent-sheet">
  *, *::before, *::after { box-sizing: border-box; transition: none !important; }
  body { margin: 0; font-family: var(--dsw-font-family, -apple-system, BlinkMacSystemFont, sans-serif); font-size: 13px; }
  #scene-root { min-height: 100vh; padding: 24px 16px; position: relative; isolation: isolate; }
  .scene-motion-backdrop {
    position: absolute; inset: 0; z-index: -1; pointer-events: none;
    background: repeating-conic-gradient(#000 0% 25%, #fff 0% 50%) 0 0 / 48px 48px;
    opacity: 0.62;
  }
  .chat-col { width: 748px; margin: 0 auto; display: flex; flex-direction: column; gap: 12px; position: relative; z-index: 1; }
${kodeCss}
</style>
</head>
<body data-ds-dark-theme="true">
  <div id="scene-root" data-conversation-content data-kode-scene style="--kode-scene-image: url('${wallpaperDataUrl}')">
    <div class="scene-motion-backdrop" aria-hidden="true"></div>
    <div class="chat-col" id="chat-col">
      ${cardsHtml}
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
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.text)
      return res.result.value
    }

    const a1CardIds = [
      'a1-scene-loading',
      'a1-scene-ready',
      'a1-scene-working',
      'a1-scene-done',
      'a1-scene-warn',
      'a1-scene-error',
    ]
    const relayCardIds = [
      'b1-scene-running',
      'b1-scene-error',
    ]

    for (const mode of [
      { theme: 'dark', themeEnabled: true, expectedCardBg: 'rgb(44, 44, 46)', expectedSubBg: 'rgb(35, 35, 36)', expectedChipBg: 'rgb(53, 54, 56)' },
      { theme: 'light', themeEnabled: true, expectedCardBg: 'rgb(255, 255, 255)', expectedSubBg: 'rgb(245, 246, 247)', expectedChipBg: 'rgb(235, 238, 242)' },
      { theme: 'dark', themeEnabled: false, expectedCardBg: 'rgb(44, 44, 46)', expectedSubBg: 'rgb(35, 35, 36)', expectedChipBg: null },
      { theme: 'light', themeEnabled: false, expectedCardBg: 'rgb(255, 255, 255)', expectedSubBg: 'rgb(245, 246, 247)', expectedChipBg: null },
    ]) {
      const label = `${mode.theme}${mode.themeEnabled ? ' (real DSH tokens)' : ' (no-DSH fallback)'}`
      const report = await evalJs(`(() => {
        const themeSheet = document.getElementById('dsh-theme-sheet');
        themeSheet.disabled = ${!mode.themeEnabled};
        if (${JSON.stringify(mode.theme)} === 'dark') document.body.setAttribute('data-ds-dark-theme', 'true');
        else document.body.removeAttribute('data-ds-dark-theme');
        document.body.offsetHeight;

        const parseColor = raw => {
          const s = String(raw || '').trim();
          if (!s || s === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
          const m = s.match(/rgba?\\(\\s*([\\d.]+)[,\\s]+([\\d.]+)[,\\s]+([\\d.]+)(?:[,/\\s]+([\\d.]+%?))?\\s*\\)/i);
          if (m) {
            const aRaw = m[4];
            const a = aRaw === undefined ? 1 : (aRaw.endsWith('%') ? Number(aRaw.slice(0, -1)) / 100 : Number(aRaw));
            return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a };
          }
          const srgb = s.match(/color\\(srgb\\s+([\\d.]+)\\s+([\\d.]+)\\s+([\\d.]+)(?:\\s*\\/\\s*([\\d.]+%?))?\\s*\\)/i);
          if (srgb) {
            const aRaw = srgb[4];
            const a = aRaw === undefined ? 1 : (aRaw.endsWith('%') ? Number(aRaw.slice(0, -1)) / 100 : Number(aRaw));
            return { r: Number(srgb[1]) * 255, g: Number(srgb[2]) * 255, b: Number(srgb[3]) * 255, a };
          }
          return null;
        };
        const luminance = ({ r, g, b }) => {
          const chan = c => {
            const s = c / 255;
            return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
          };
          return 0.2126 * chan(r) + 0.7152 * chan(g) + 0.0722 * chan(b);
        };
        const contrastRatio = (fg, bg) => {
          const l1 = luminance(fg), l2 = luminance(bg);
          return Math.round(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)) * 100) / 100;
        };
        const compositeOver = (top, bottom) => {
          const a = top.a + bottom.a * (1 - top.a);
          if (a <= 0) return { r: 0, g: 0, b: 0, a: 0 };
          return {
            r: (top.r * top.a + bottom.r * bottom.a * (1 - top.a)) / a,
            g: (top.g * top.a + bottom.g * bottom.a * (1 - top.a)) / a,
            b: (top.b * top.a + bottom.b * bottom.a * (1 - top.a)) / a,
            a,
          };
        };
        const effectiveOpaqueBg = el => {
          const layers = [];
          let firstRaw = 'none';
          let firstAlpha = 0;
          let cur = el;
          while (cur && cur !== document.body) {
            const raw = getComputedStyle(cur).backgroundColor;
            const c = parseColor(raw);
            if (c && c.a > 0) {
              if (firstRaw === 'none') { firstRaw = raw; firstAlpha = c.a; }
              layers.push(c);
              if (c.a >= 0.999) break;
            }
            cur = cur.parentElement;
          }
          const base = ${JSON.stringify(mode.theme)} === 'dark'
            ? { r: 20, g: 22, b: 28, a: 1 }
            : { r: 245, g: 246, b: 250, a: 1 };
          let acc = base;
          for (let i = layers.length - 1; i >= 0; i--) acc = compositeOver(layers[i], acc);
          return { color: acc, raw: firstRaw, directAlpha: firstAlpha };
        };

        const sceneRoot = document.getElementById('scene-root');
        const sceneBgImage = getComputedStyle(sceneRoot).backgroundImage;

        const a1Cards = ${JSON.stringify(a1CardIds)}.map(id => {
          const el = document.getElementById(id);
          const cs = getComputedStyle(el);
          const parsed = parseColor(cs.backgroundColor);
          return {
            id,
            bg: cs.backgroundColor,
            alpha: parsed ? parsed.a : -1,
            backdrop: cs.backdropFilter,
            boxShadow: cs.boxShadow,
            borderTopColor: cs.borderTopColor,
          };
        });
        const relayCards = ${JSON.stringify(relayCardIds)}.map(id => {
          const el = document.getElementById(id);
          const cs = getComputedStyle(el);
          const parsed = parseColor(cs.backgroundColor);
          return {
            id,
            bg: cs.backgroundColor,
            alpha: parsed ? parsed.a : -1,
            backdrop: cs.backdropFilter,
          };
        });

        const subSelectors = [
          '#a1-scene-loading .kode-bp-head',
          '#a1-scene-loading .kode-bp-body',
          '#a1-scene-loading .kode-bp-skel',
          '#a1-scene-loading .kode-bp-skel.is-cell',
          '#a1-scene-ready .kode-bp-head',
          '#a1-scene-ready .kode-bp-body',
          '#a1-scene-ready .kode-bp-persona-box',
          '#a1-scene-ready .kode-bp-spec-cell',
          '#a1-scene-ready .kode-bot-skill-chip',
          '#a1-scene-ready .kode-connector-chip',
          '#a1-scene-ready .kode-bp-tag.is-accent',
          '#a1-scene-ready .kode-bp-tags .kode-bp-tag',
          '#a1-scene-ready .kode-bp-badge.is-bot',
          '#a1-scene-ready .kode-bp-notice.is-warn',
          '#a1-scene-ready .kode-bp-footer',
          '#a1-scene-working .kode-bp-progress',
          '#a1-scene-working .kode-bp-badge.is-accent',
          '#a1-scene-done .kode-bp-head',
          '#a1-scene-done .kode-bp-badge.is-ok',
          '#a1-scene-done .kode-bp-footer',
          '#a1-scene-warn .kode-bp-head',
          '#a1-scene-warn .kode-bp-badge.is-warn',
          '#a1-scene-warn .kode-bp-notice.is-warn',
          '#a1-scene-error .kode-bp-head',
          '#a1-scene-error .kode-bp-avatar-fallback.is-error',
          '#a1-scene-error .kode-bp-badge.is-err',
          '#a1-scene-error .kode-bp-notice.is-err',
        ];
        const subAreas = subSelectors.map(sel => {
          const el = document.querySelector(sel);
          if (!el) return { sel, missing: true };
          const raw = getComputedStyle(el).backgroundColor;
          const parsed = parseColor(raw);
          return { sel, bg: raw, alpha: parsed ? parsed.a : -1 };
        });

        const textChecks = [
          { sel: '#a1-scene-ready .kode-bp-name', min: 11 },
          { sel: '#a1-scene-ready .kode-bp-persona-text', min: 11 },
          { sel: '#a1-scene-ready .kode-bp-routine-name', min: 11 },
          { sel: '#a1-scene-ready .kode-bot-skill-chip', min: 10 },
          { sel: '#a1-scene-ready .kode-bp-tagline', min: 4.5 },
          { sel: '#a1-scene-ready .kode-bp-sec-label', min: 4.5 },
          { sel: '#a1-scene-ready .kode-bp-text-toggle', min: 4.5 },
          { sel: '#a1-scene-ready .kode-bp-footer-note', min: 4.5 },
          { sel: '#a1-scene-done .kode-bp-badge.is-ok', min: 4.5 },
          { sel: '#a1-scene-done .kode-bp-footer-note.is-ok', min: 4.5 },
          { sel: '#a1-scene-warn .kode-bp-badge.is-warn', min: 4.5 },
          { sel: '#a1-scene-warn .kode-bp-notice.is-warn .kode-error', min: 10 },
          { sel: '#a1-scene-error .kode-bp-badge.is-err', min: 4.5 },
          { sel: '#a1-scene-error .kode-bp-notice.is-err .kode-error', min: 4.5 },
          ...(${mode.themeEnabled} ? [
            { sel: '#b1-scene-running .kode-relay-title', min: 11 },
            { sel: '#b1-scene-running .kode-relay-body [data-markdown-variant]', min: 11 },
            { sel: '#b1-scene-running .kode-relay-peer-line', min: 4.5 },
          ] : []),
        ].map(({ sel, min }) => {
          const el = document.querySelector(sel);
          if (!el) return { sel, missing: true, min };
          const fg = parseColor(getComputedStyle(el).color);
          const bgInfo = effectiveOpaqueBg(el);
          return {
            sel,
            min,
            fg: getComputedStyle(el).color,
            bg: bgInfo?.raw ?? 'none',
            bgAlpha: bgInfo?.directAlpha ?? 0,
            ratio: fg && bgInfo?.color ? contrastRatio(fg, bgInfo.color) : 0,
          };
        });

        return {
          sceneBgImage,
          personaExpanded: !document.querySelector('#a1-scene-ready .kode-bp-persona-text').classList.contains('is-clamped'),
          relayExpanded: Boolean(document.querySelector('#b1-scene-running .kode-relay-detail')),
          a1Cards,
          relayCards,
          subAreas,
          textChecks,
        };
      })()`)

      if (mode.themeEnabled) {
        assert.match(report.sceneBgImage, /linear-gradient.*url\(/, `${label}: [data-conversation-content][data-kode-scene] wallpaper rule is active`)
      }
      assert.equal(report.personaExpanded, true, `${label}: A1 expanded persona state is rendered`)
      assert.equal(report.relayExpanded, true, `${label}: kode_sessions_create expanded relay detail is rendered`)

      const expectedCardAlpha = mode.theme === 'dark' ? 0.78 : 0.80
      for (const card of report.a1Cards) {
        assert.ok(Math.abs(card.alpha - expectedCardAlpha) <= 0.02, `${label} ${card.id}: scene A1 card uses L2 soft mist alpha ~${expectedCardAlpha} (got ${card.bg})`)
        assert.equal(card.backdrop, 'none', `${label} ${card.id}: L2 scene A1 card keeps zero GPU backdrop-filter`)
        assert.notEqual(card.boxShadow, 'none', `${label} ${card.id}: card carries elevation shadow over wallpaper`)
      }
      if (mode.themeEnabled) {
        const expectedRelayAlpha = mode.theme === 'dark' ? 0.80 : 0.84
        for (const relayCard of report.relayCards) {
          assert.ok(Math.abs(relayCard.alpha - expectedRelayAlpha) <= 0.02, `${label} ${relayCard.id}: kode-relay uses Option B L2 soft mist over static wallpaper (expected ~${expectedRelayAlpha}, got ${relayCard.bg})`)
          assert.equal(relayCard.backdrop, 'none', `${label} ${relayCard.id}: kode-relay keeps zero GPU backdrop-filter over static wallpaper`)
        }
      }

      for (const sub of report.subAreas) {
        assert.equal(sub.missing, undefined, `${label}: sub-area ${sub.sel} exists`)
        assert.ok(sub.alpha > 0, `${label} ${sub.sel}: sub-area paints visible surface over L2 card (got ${sub.bg})`)
      }

      const subBySel = Object.fromEntries(report.subAreas.map(s => [s.sel, s.bg]))
      assert.notEqual(subBySel['#a1-scene-ready .kode-bp-persona-box'], report.a1Cards[0].bg, `${label}: sub-box contrasts with L2 card surface`)
      assert.notEqual(subBySel['#a1-scene-ready .kode-bot-skill-chip'], report.a1Cards[0].bg, `${label}: chip contrasts with L2 card surface`)
      assert.notEqual(subBySel['#a1-scene-ready .kode-bot-skill-chip'], subBySel['#a1-scene-ready .kode-bp-spec-cell'], `${label}: chip contrasts with spec cell`)

      for (const chk of report.textChecks) {
        assert.equal(chk.missing, undefined, `${label}: text target ${chk.sel} exists`)
        const isFrostedRelay = mode.themeEnabled && chk.sel.startsWith('#b1-scene-running')
        if (isFrostedRelay) {
          const expectedRelayAlpha = mode.theme === 'dark' ? 0.80 : 0.84
          assert.ok(Math.abs(chk.bgAlpha - expectedRelayAlpha) <= 0.02, `${label} ${chk.sel}: soft mist relay surface alpha ~${expectedRelayAlpha} (got ${chk.bgAlpha})`)
        }
        assert.ok(
          chk.ratio >= chk.min,
          `${label} ${chk.sel}: contrast ratio ${chk.ratio}:1 (${chk.fg} on ${chk.bg}) must be >= ${chk.min}:1`,
        )
      }
    }
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})
