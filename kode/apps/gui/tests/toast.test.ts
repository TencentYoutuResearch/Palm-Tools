import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { get } from 'svelte/store'
import { compile, parse } from 'svelte/compiler'

import {
  clearResolvedGalleryAvatarCache,
  getCachedGalleryAvatarFrame,
  resolveGalleryAvatarFallback,
} from '../src/lib/avatars.ts'
import {
  EMBED_TOAST_DETAIL_MAX_LENGTH,
  EMBED_TOAST_TITLE_MAX_LENGTH,
  buildEmbedToastPayload,
  createEmbedToastForwarder,
  formatEmbedToastDetail,
} from '../src/lib/embed_toast.ts'
import {
  DEFAULT_DURATION_BY_STATUS,
  MAX_TOASTS,
  TOAST_DETAIL_MAX_LENGTH,
  TOAST_MARKDOWN_INPUT_MAX_LENGTH,
  TOAST_TITLE_MAX_LENGTH,
  boundToastMarkdownInput,
  clearToasts,
  clipToastText,
  countToastGraphemes,
  defaultDurationForStatus,
  formatToastSingleLine,
  isAbsoluteDiskPath,
  isSafeToastAvatarDataUrl,
  isToastClickable,
  pauseToast,
  pushToast,
  removeToast,
  resolveToastSourceKind,
  resolveToastStatus,
  resumeToast,
  toastAvatarFromSpec,
  toastProgressPercent,
  toasts,
} from '../src/lib/toast.ts'
import { buildKodeNotifyToast, handleKodeNotificationClose } from '../src/lib/extensions.ts'
import {
  renderToastInlineMarkdown,
  toastMarkdownToPlainText,
} from '../src/lib/toast_markdown.ts'

const toastHostSource = readFileSync(
  new URL('../src/lib/ToastHost.svelte', import.meta.url),
  'utf8',
)
const appSource = readFileSync(
  new URL('../src/App.svelte', import.meta.url),
  'utf8',
)

const INTERACTIVE_TAGS = new Set(['button', 'a', 'input', 'select', 'textarea'])
const INTERACTIVE_ROLES = new Set(['button', 'link', 'switch', 'checkbox', 'radio', 'menuitem', 'tab'])

type AstNode = {
  type?: string
  name?: string
  attributes?: Array<{ type?: string; name?: string; value?: unknown }>
  fragment?: { nodes?: AstNode[] }
  body?: { nodes?: AstNode[] }
  consequent?: { nodes?: AstNode[] }
  alternate?: { nodes?: AstNode[] }
  children?: AstNode[]
}

function getStaticAttr(node: AstNode, attrName: string): string | null {
  for (const attr of node.attributes ?? []) {
    if (attr.type !== 'Attribute' || attr.name !== attrName) continue
    if (Array.isArray(attr.value)) {
      return attr.value
        .map((chunk: { type?: string; data?: string; raw?: string }) =>
          chunk.type === 'Text' ? (chunk.data ?? chunk.raw ?? '') : '',
        )
        .join('')
    }
    if (attr.value && typeof attr.value === 'object' && 'data' in attr.value) {
      return String((attr.value as { data: unknown }).data)
    }
  }
  return null
}

function isInteractiveElement(node: AstNode): boolean {
  if (node.type !== 'RegularElement' || !node.name) return false
  if (INTERACTIVE_TAGS.has(node.name)) return true
  const role = getStaticAttr(node, 'role')
  return Boolean(role && INTERACTIVE_ROLES.has(role))
}

function childNodesOf(node: AstNode): AstNode[] {
  const out: AstNode[] = []
  if (node.fragment?.nodes) out.push(...node.fragment.nodes)
  if (node.body?.nodes) out.push(...node.body.nodes)
  if (node.consequent?.nodes) out.push(...node.consequent.nodes)
  if (node.alternate?.nodes) out.push(...node.alternate.nodes)
  if (node.children) out.push(...node.children)
  return out
}

function findNestedInteractiveElements(source: string): Array<{ ancestor: string; descendant: string }> {
  const ast = parse(source, { modern: true }) as unknown as AstNode
  const violations: Array<{ ancestor: string; descendant: string }> = []

  function describe(node: AstNode): string {
    const role = getStaticAttr(node, 'role')
    const cls = getStaticAttr(node, 'class')
    return `<${node.name}${cls ? ` class="${cls}"` : ''}${role ? ` role="${role}"` : ''}>`
  }

  function walk(node: AstNode, interactiveAncestor: string | null) {
    const interactive = isInteractiveElement(node)
    if (interactive && interactiveAncestor) {
      violations.push({ ancestor: interactiveAncestor, descendant: describe(node) })
    }
    const nextAncestor = interactive ? describe(node) : interactiveAncestor
    for (const child of childNodesOf(node)) walk(child, nextAncestor)
  }

  walk(ast, null)
  return violations
}

test('pushToast keeps backward compatibility with legacy calls and resolves status + defaults', () => {
  clearToasts()
  try {
    const id = pushToast({ severity: 'info', title: '已复制路径', detail: '/tmp/a.txt' })
    const list = get(toasts)
    assert.equal(list.length, 1)
    assert.equal(list[0].id, id)
    assert.equal(list[0].severity, 'info')
    assert.equal(list[0].format, 'plain')
    assert.equal(list[0].status, 'system')
    assert.equal(list[0].sourceKind, 'system')
    assert.equal(list[0].durationMs, DEFAULT_DURATION_BY_STATUS.system)
    assert.equal(list[0].pauseOnHover, true)
    assert.equal(list[0].paused, false)
    assert.equal(list[0].remainingMs, DEFAULT_DURATION_BY_STATUS.system)
    assert.equal(isToastClickable(list[0]), false)
  } finally {
    clearToasts()
  }
})

test('status mapping and status-based default durations work and respect explicit overrides', () => {
  assert.equal(resolveToastStatus({ severity: 'info' }), 'system')
  assert.equal(resolveToastStatus({ severity: 'info', sourceKind: 'partner' }), 'running')
  assert.equal(resolveToastStatus({ severity: 'info', botId: 'bot_1' }), 'running')
  assert.equal(resolveToastStatus({ severity: 'info', avatar: { backendKey: 'codex' } }), 'running')
  assert.equal(resolveToastStatus({ severity: 'success' }), 'done')
  assert.equal(resolveToastStatus({ severity: 'warning' }), 'awaiting')
  assert.equal(resolveToastStatus({ severity: 'error' }), 'failed')
  assert.equal(resolveToastStatus({ severity: 'info', status: 'awaiting' }), 'awaiting')

  assert.equal(defaultDurationForStatus('system'), 3200)
  assert.equal(defaultDurationForStatus('running'), 3200)
  assert.equal(defaultDurationForStatus('done'), 5500)
  assert.equal(defaultDurationForStatus('failed'), 8000)
  assert.equal(defaultDurationForStatus('awaiting'), 10000)

  assert.equal(resolveToastSourceKind({}), 'system')
  assert.equal(resolveToastSourceKind({ botId: 'bot_1' }), 'partner')
  assert.equal(resolveToastSourceKind({ parentSessionId: 'p-1', childSessionId: 'c-1' }), 'subagent')
  assert.equal(resolveToastSourceKind({ sourceKind: 'extension', botId: 'bot_1' }), 'extension')

  clearToasts()
  try {
    pushToast({ severity: 'success', title: 'Done' })
    pushToast({ severity: 'warning', title: 'Awaiting' })
    pushToast({ severity: 'warning', title: 'Custom', durationMs: 1800 })
    const list = get(toasts)
    assert.deepEqual(
      list.map((t) => ({ title: t.title, status: t.status, durationMs: t.durationMs })),
      [
        { title: 'Custom', status: 'awaiting', durationMs: 1800 },
        { title: 'Awaiting', status: 'awaiting', durationMs: 10000 },
        { title: 'Done', status: 'done', durationMs: 5500 },
      ],
    )
  } finally {
    clearToasts()
  }
})

test('pushToast enforces MAX_TOASTS = 3 by evicting the oldest toast', () => {
  clearToasts()
  try {
    assert.equal(MAX_TOASTS, 3)
    const id1 = pushToast({ severity: 'info', title: 'First', durationMs: 60_000 })
    const id2 = pushToast({ severity: 'success', title: 'Second', durationMs: 60_000 })
    const id3 = pushToast({ severity: 'warning', title: 'Third', durationMs: 60_000 })
    const id4 = pushToast({ severity: 'error', title: 'Fourth', durationMs: 60_000 })

    const ids = get(toasts).map((t) => t.id)
    assert.deepEqual(ids, [id4, id3, id2])
    assert.equal(ids.includes(id1), false)
  } finally {
    clearToasts()
  }
})

test('pauseToast and resumeToast freeze remainingMs, hold dismissal while paused, and finish after resume', async () => {
  clearToasts()
  try {
    const id = pushToast({
      severity: 'warning',
      title: '等待审核',
      durationMs: 120,
      parentSessionId: 'parent-1',
      parentSessionTitle: '主会话',
    })
    const initial = get(toasts).find((t) => t.id === id)!
    assert.equal(isToastClickable(initial), true)

    // Pause partway through using deterministic timestamp
    const pauseAt = initial.createdAt + 45
    assert.equal(pauseToast(id, pauseAt), true)
    // Pausing again is a no-op
    assert.equal(pauseToast(id, pauseAt + 20), false)

    const paused = get(toasts).find((t) => t.id === id)!
    assert.equal(paused.paused, true)
    assert.equal(paused.remainingMs, 75)
    assert.equal(Math.round(toastProgressPercent(paused, pauseAt + 500)), Math.round((75 / 120) * 100))

    // Wait longer than original durationMs — toast must still exist because timer was cleared
    await new Promise((resolve) => setTimeout(resolve, 160))
    assert.equal(get(toasts).some((t) => t.id === id), true)

    // Resume and verify it auto-dismisses after the remaining ~75ms
    const resumeAt = Date.now()
    assert.equal(resumeToast(id, resumeAt), true)
    const resumed = get(toasts).find((t) => t.id === id)!
    assert.equal(resumed.paused, false)
    assert.equal(resumed.expiresAt, resumeAt + 75)

    await new Promise((resolve) => setTimeout(resolve, 130))
    assert.equal(get(toasts).some((t) => t.id === id), false)
  } finally {
    clearToasts()
  }
})

test('pauseToast respects pauseOnHover: false and resumeToast removes expired toasts immediately', () => {
  clearToasts()
  try {
    const idNoPause = pushToast({
      severity: 'info',
      title: 'No pause',
      durationMs: 5000,
      pauseOnHover: false,
    })
    assert.equal(pauseToast(idNoPause), false)
    assert.equal(get(toasts).find((t) => t.id === idNoPause)?.paused, false)
    removeToast(idNoPause)

    const idExpired = pushToast({ severity: 'info', title: 'Expired pause', durationMs: 100 })
    const created = get(toasts).find((t) => t.id === idExpired)!
    assert.equal(pauseToast(idExpired, created.expiresAt + 50), true)
    assert.equal(get(toasts).find((t) => t.id === idExpired)?.remainingMs, 0)
    assert.equal(resumeToast(idExpired), true)
    assert.equal(get(toasts).some((t) => t.id === idExpired), false)
  } finally {
    clearToasts()
  }
})

test('toastAvatarFromSpec and buildKodeNotifyToast map partner and system notices into 4-level fallback metadata', () => {
  assert.deepEqual(toastAvatarFromSpec('gallery/kit', 'builtin-codex'), {
    avatarId: 'gallery/kit',
    backendKey: 'codex',
  })
  assert.deepEqual(toastAvatarFromSpec('data:image/png;base64,abc', 'claude'), {
    imageUrl: 'data:image/png;base64,abc',
    backendKey: 'claude',
  })
  assert.deepEqual(toastAvatarFromSpec('icon:antigravity', 'codex'), {
    backendKey: 'antigravity',
  })
  assert.deepEqual(toastAvatarFromSpec(null, 'builtin-claude'), {
    backendKey: 'claude',
  })
  assert.equal(toastAvatarFromSpec(null, null), undefined)

  const partnerToast = buildKodeNotifyToast({
    type: 'notify',
    extension: 'kode',
    bot_id: 'bot_xiaoke',
    bot_name: '小柯',
    bot_agent_type: 'builtin-claude',
    avatar: 'gallery/xiaoke',
    title: '任务已完成',
    body: '设计稿和单测已验证完毕',
    severity: 'success',
    panel: null,
  })
  assert.deepEqual(partnerToast, {
    severity: 'success',
    format: 'markdown',
    status: 'done',
    title: '任务已完成',
    detail: '设计稿和单测已验证完毕',
    avatar: { avatarId: 'gallery/xiaoke', backendKey: 'claude' },
    sourceKind: 'partner',
    sourceLabel: '小柯',
    botId: 'bot_xiaoke',
    notificationGroup: 'bot:bot_xiaoke',
  })

  const structuredToast = buildKodeNotifyToast({
    type: 'notify',
    extension: 'kode',
    id: 'n_1',
    group: 'bot:bot_xiaoke',
    bot_id: 'bot_xiaoke',
    bot_name: '小柯',
    title: '小柯',
    subtitle: '任务需要确认',
    body: '',
    body_plain: '任务：检查权限\n等待确认',
    severity: 'warning',
    panel: null,
  })
  assert.equal(structuredToast.title, '任务需要确认')
  assert.equal(structuredToast.detail, '任务：检查权限\n等待确认')
  assert.equal(structuredToast.notificationId, 'n_1')
  assert.equal(structuredToast.notificationGroup, 'bot:bot_xiaoke')

  clearToasts()
  pushToast({ severity: 'info', title: 'A1', notificationId: 'n1', notificationGroup: 'bot:a' })
  pushToast({ severity: 'info', title: 'A2', notificationId: 'n2', notificationGroup: 'bot:a' })
  pushToast({ severity: 'info', title: 'B1', notificationId: 'n3', notificationGroup: 'bot:b' })
  assert.equal(handleKodeNotificationClose({ type: 'notification-close', extension: 'kode', bot: 'a', group: 'bot:a', target_id: '' }), 0)
  assert.equal(get(toasts).length, 3)
  assert.equal(handleKodeNotificationClose({ type: 'notification-close', extension: 'kode', bot: 'a', group: 'bot:a', target_id: 'n1' }), 1)
  assert.deepEqual(get(toasts).map((t) => t.title), ['B1', 'A2'])
  assert.equal(handleKodeNotificationClose({ type: 'notification-close', extension: 'kode', bot: 'a', group: 'bot:a' }), 1)
  assert.deepEqual(get(toasts).map((t) => t.title), ['B1'])
  clearToasts()

  const systemToast = buildKodeNotifyToast({
    type: 'notify',
    extension: 'kode',
    title: '系统提醒',
    body: '',
    severity: 'info',
    panel: null,
  })
  assert.deepEqual(systemToast, {
    severity: 'info',
    format: 'markdown',
    status: 'system',
    title: '系统提醒',
    detail: undefined,
    avatar: undefined,
    sourceKind: 'system',
    sourceLabel: undefined,
    botId: null,
  })
})

test('opt-in inline Markdown keeps plain toasts literal and renders safe inline subset when format=markdown', () => {
  clearToasts()
  try {
    // Default format is plain: raw Markdown tokens & underscores stay untouched.
    const plainId = pushToast({
      severity: 'error',
      title: '构建失败',
      detail: 'error in **my_module_name** near _foo_bar_ (`exit 1`)',
    })
    const plainToast = get(toasts).find((t) => t.id === plainId)!
    assert.equal(plainToast.format, 'plain')
    assert.equal(plainToast.detail, 'error in **my_module_name** near _foo_bar_ (`exit 1`)')

    // Explicit opt-in markdown formatting
    const formatted = renderToastInlineMarkdown(
      '已完成 **构建**、*检查*、`pnpm test`、~~旧路径~~，查看 [设计稿](https://example.com/spec)',
    )
    assert.equal(
      formatted,
      '已完成 <strong>构建</strong>、<em>检查</em>、<code>pnpm test</code>、<del>旧路径</del>，查看 <span>设计稿</span>',
    )
    assert.doesNotMatch(formatted, /<a\b/i, 'must never render nested <a> links inside clickable toasts')

    // Plain-text tooltip strips Markdown delimiters without exposing ** or `
    assert.equal(
      toastMarkdownToPlainText('已完成 **构建** 与 `pnpm test` [查看](https://example.com)'),
      '已完成 构建 与 pnpm test 查看',
    )

    // Fenced code blocks preserve code content, strip fences, and flatten to a single line
    const fenced = renderToastInlineMarkdown('运行结果：\n```ts\nconst ok = true\nconsole.log(ok)\n```')
    assert.equal(fenced, '运行结果： <code>const ok = true console.log(ok)</code>')

    // Headings, lists, quotes, and tables flatten to single-line inline text
    const blocks = renderToastInlineMarkdown('# 标题\n- 第一项\n- 第二项\n> 引用')
    assert.doesNotMatch(blocks, /<(?:h1|ul|ol|li|blockquote|p|br|table|pre)\b/i)
    assert.match(blocks, /标题.*第一项 · 第二项.*引用/)

    // Strict XSS / raw HTML / media blocking
    const xss = renderToastInlineMarkdown(
      '安全文本 <script>alert(1)</script> <img src=x onerror=alert(2)> <iframe src="https://evil.test"></iframe> ![pic](https://evil.test/a.png) [点击](javascript:alert(3)) [](javascript:alert(4)) <style>body{display:none}</style>',
    )
    assert.doesNotMatch(xss, /<(?:script|img|iframe|video|audio|style|a)\b/i)
    assert.doesNotMatch(xss, /onerror|javascript:|alert\(/i)
    assert.equal(xss, '安全文本 <span>点击</span>')

    // Inline code containing HTML stays safely escaped as code text
    const safeCode = renderToastInlineMarkdown('检查 `<script>` 标签')
    assert.equal(safeCode, '检查 <code>&lt;script&gt;</code> 标签')
  } finally {
    clearToasts()
  }
})

test('ToastHost compiles cleanly with Proposal B pill contract, opt-in Markdown gating, and zero nested interactives', () => {
  const compiled = compile(toastHostSource, {
    filename: 'ToastHost.svelte',
    generate: 'client',
  })
  assert.equal(
    compiled.warnings.filter((w) => w.code.startsWith('a11y')).length,
    0,
    `Unexpected a11y warnings in ToastHost.svelte: ${JSON.stringify(compiled.warnings)}`,
  )
  assert.deepEqual(
    findNestedInteractiveElements(toastHostSource),
    [],
    'ToastHost.svelte must not nest interactive elements',
  )

  // {@html} must ONLY appear for opt-in markdownHtml produced by renderToastInlineMarkdown
  const htmlTags = toastHostSource.match(/\{@html[^}]*\}/g) ?? []
  assert.deepEqual(htmlTags, ['{@html markdownHtml}'])
  assert.match(toastHostSource, /t\.format === 'markdown'/)
  assert.match(toastHostSource, /renderToastInlineMarkdown\(/)
  assert.match(toastHostSource, /toastMarkdownToPlainText\(/)

  // Proposal B compact pill geometry, glassmorphism, corner-shape, 4-level fallback, pause & reduced-motion
  assert.match(toastHostSource, /min\(320px,\s*calc\(100vw - 32px\)\)/)
  assert.match(toastHostSource, /border-radius:\s*22px/)
  assert.match(toastHostSource, /border-radius:\s*999px/)
  assert.match(toastHostSource, /corner-shape:\s*round/)
  assert.match(toastHostSource, /<AvatarSprite\b/)
  assert.match(toastHostSource, /<BackendIcon\b/)
  assert.match(toastHostSource, /<Icon\b/)
  assert.match(toastHostSource, /pauseToast\(/)
  assert.match(toastHostSource, /resumeToast\(/)
  assert.match(toastHostSource, /toast-hover-actions/)
  assert.match(toastHostSource, /toast-progress-track/)
  assert.match(toastHostSource, /@media \(prefers-reduced-motion: reduce\)/)

  // Full-card hit button must not carry a native title tooltip covering the whole pill
  const cardHitMatch = toastHostSource.match(/<button\b[^>]*class="toast-card-hit"[^>]*>/)
  assert.ok(cardHitMatch, 'expected .toast-card-hit button in ToastHost.svelte')
  assert.doesNotMatch(cardHitMatch[0], /\btitle=/, '.toast-card-hit must not attach a full-card native tooltip')
  assert.match(toastHostSource, /toast-lineage-prefix/)
  assert.match(toastHostSource, /toast-lineage-target/)
})

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

function assertNoLoneSurrogates(value: string, label: string) {
  assert.equal(
    LONE_SURROGATE_RE.test(value),
    false,
    `${label} must not contain split UTF-16 surrogate pairs: ${JSON.stringify(value)}`,
  )
}

function assertBalancedAllowedHtml(html: string) {
  const allowed = new Set(['strong', 'em', 'code', 'del', 'span'])
  const stack: string[] = []
  const tagRe = /<(\/?)([a-z0-9]+)([^>]*)>/gi
  let match: RegExpExecArray | null
  while ((match = tagRe.exec(html)) !== null) {
    const closing = match[1] === '/'
    const tag = match[2].toLowerCase()
    const attrs = match[3].trim()
    assert.equal(allowed.has(tag), true, `Disallowed HTML tag <${tag}> in ${html}`)
    assert.equal(attrs, '', `Unexpected attributes on <${tag}> in ${html}`)
    if (!closing) {
      stack.push(tag)
    } else {
      assert.equal(stack.pop(), tag, `Mismatched closing </${tag}> in ${html}`)
    }
  }
  assert.deepEqual(stack, [], `Unclosed HTML tags ${JSON.stringify(stack)} in ${html}`)
}

test('pushToast and clipToastText enforce 80 / 220 grapheme limits without splitting emoji or surrogate pairs', () => {
  assert.equal(TOAST_TITLE_MAX_LENGTH, 80)
  assert.equal(TOAST_DETAIL_MAX_LENGTH, 220)
  assert.equal(TOAST_MARKDOWN_INPUT_MAX_LENGTH, 1024)

  for (const cluster of ['👩🏽‍💻', '👨‍👩‍👧‍👦', '🇨🇳', '1️⃣', 'e\u0301', '🎉']) {
    assert.equal(clipToastText(cluster.repeat(80), 80), cluster.repeat(80))
    const clipped80 = clipToastText(cluster.repeat(81), 80)
    assert.equal(clipped80, cluster.repeat(79) + '…')
    assert.equal(countToastGraphemes(clipped80), 80)
    assertNoLoneSurrogates(clipped80, `clipToastText(${cluster}, 80)`)

    assert.equal(clipToastText(cluster.repeat(220), 220), cluster.repeat(220))
    const clipped220 = clipToastText(cluster.repeat(221), 220)
    assert.equal(clipped220, cluster.repeat(219) + '…')
    assert.equal(countToastGraphemes(clipped220), 220)
    assertNoLoneSurrogates(clipped220, `clipToastText(${cluster}, 220)`)
  }

  clearToasts()
  try {
    const zwj = '👩🏽‍💻'
    const id = pushToast({
      severity: 'error',
      title: `构建失败\n${zwj.repeat(120)}`,
      detail: `错误详情：${'🚀'.repeat(300)}`,
      sourceLabel: `伙伴\n${zwj.repeat(100)}`,
      parentSessionTitle: `主会话 ${zwj.repeat(100)}`,
      childSessionTitle: `子会话 ${zwj.repeat(100)}`,
    })
    const stored = get(toasts).find((t) => t.id === id)!
    assert.equal(countToastGraphemes(stored.title), 80)
    assert.equal(stored.title.endsWith('…'), true)
    assert.equal(stored.title.includes('\n'), false)
    assertNoLoneSurrogates(stored.title, 'stored.title')

    assert.equal(countToastGraphemes(stored.detail!), 220)
    assert.equal(stored.detail!.endsWith('…'), true)
    assertNoLoneSurrogates(stored.detail!, 'stored.detail')

    assert.equal(countToastGraphemes(stored.sourceLabel!), 80)
    assert.equal(countToastGraphemes(stored.parentSessionTitle!), 80)
    assert.equal(countToastGraphemes(stored.childSessionTitle!), 80)

    // Plain single-line tooltip formatter collapses multiline plain errors and stays <= 220 graphemes
    const singleLine = formatToastSingleLine(`Line 1\n  Line 2\t${'x'.repeat(260)}`, TOAST_DETAIL_MAX_LENGTH)
    assert.equal(singleLine.includes('\n'), false)
    assert.equal(singleLine.includes('\t'), false)
    assert.equal(countToastGraphemes(singleLine), 220)
    assert.equal(singleLine.endsWith('…'), true)
  } finally {
    clearToasts()
  }
})

test('renderToastInlineMarkdown and toastMarkdownToPlainText bound input <= 1024 and truncate output <= 220 without raw Markdown syntax', () => {
  // 1) Multi-paragraph rich Markdown (> 3,000 chars) with headings, lists, links, code, bold, strike, emoji
  const multiParagraph = [
    '# 部署完成报告 🚀',
    '',
    '第一段：已完成 **核心网关**、*鉴权中间件*、~~旧版配置~~ 与 `pnpm check && pnpm build`，详见 [构建流水线 #1024](https://ci.example.com/runs/1024?tab=summary)。',
    '',
    '- 冒烟用例 A：👩🏽‍💻 全部通过',
    '- 冒烟用例 B：`node --test tests/toast.test.ts` 零告警',
    '> 备注：请主会话核对合并策略与分支状态。',
    '',
    '```ts',
    ...Array.from({ length: 80 }, (_, idx) => `const step_${idx} = "verified_${'x'.repeat(30)}"`),
    '```',
  ].join('\n')

  const boundedMulti = boundToastMarkdownInput(multiParagraph)
  assert.ok(countToastGraphemes(boundedMulti) <= TOAST_MARKDOWN_INPUT_MAX_LENGTH)

  const multiHtml = renderToastInlineMarkdown(multiParagraph)
  const multiPlain = toastMarkdownToPlainText(multiParagraph)
  assertBalancedAllowedHtml(multiHtml)
  assertNoLoneSurrogates(multiHtml, 'multiHtml')
  assertNoLoneSurrogates(multiPlain, 'multiPlain')
  assert.ok(countToastGraphemes(multiPlain) <= TOAST_DETAIL_MAX_LENGTH)
  assert.equal(countToastGraphemes(multiPlain), 220)
  assert.equal(multiPlain.endsWith('…'), true)
  assert.match(multiHtml, /<strong>核心网关<\/strong>/)
  assert.match(multiHtml, /<code>pnpm check &amp;&amp; pnpm build<\/code>/)
  assert.match(multiHtml, /<span>构建流水线 #1024<\/span>/)
  assert.doesNotMatch(multiPlain, /\*\*|~~|`|\[构建流水线|https:\/\/ci\.example\.com|^#/)

  // 2) > 1024 graphemes severed inside inline code span (`...`), bold (**...**), fenced code, link URL, and link label
  const longInlineCode = `错误输出：\`${'👩🏽‍💻'.repeat(1500)}\``
  const inlineCodeHtml = renderToastInlineMarkdown(longInlineCode)
  const inlineCodePlain = toastMarkdownToPlainText(longInlineCode)
  assertBalancedAllowedHtml(inlineCodeHtml)
  assert.equal(inlineCodeHtml, `错误输出：<code>${'👩🏽‍💻'.repeat(214)}…</code>`)
  assert.equal(countToastGraphemes(inlineCodePlain), 220)
  assert.equal(inlineCodePlain.includes('`'), false)
  assertNoLoneSurrogates(inlineCodePlain, 'inlineCodePlain')

  const longBoldEmoji = `状态：**${'🎉'.repeat(1400)}**`
  const boldHtml = renderToastInlineMarkdown(longBoldEmoji)
  const boldPlain = toastMarkdownToPlainText(longBoldEmoji)
  assertBalancedAllowedHtml(boldHtml)
  assert.equal(boldHtml, `状态：<strong>${'🎉'.repeat(216)}…</strong>`)
  assert.equal(countToastGraphemes(boldPlain), 220)
  assert.doesNotMatch(boldPlain, /\*\*/)
  assertNoLoneSurrogates(boldPlain, 'boldPlain')

  const longFenced = `日志：\n\`\`\`bash\n${'echo "ok_segment" && '.repeat(120)}\n\`\`\``
  const fencedHtml = renderToastInlineMarkdown(longFenced)
  const fencedPlain = toastMarkdownToPlainText(longFenced)
  assertBalancedAllowedHtml(fencedHtml)
  assert.match(fencedHtml, /^日志： <code>.*…<\/code>$/)
  assert.ok(countToastGraphemes(fencedPlain) <= TOAST_DETAIL_MAX_LENGTH)
  assert.equal(fencedPlain.endsWith('…'), true)
  assert.equal(fencedPlain.endsWith(' …'), false)
  assert.doesNotMatch(fencedPlain, /```/)

  const longLinkUrl = `请查看 [构建产物报告](https://storage.example.com/artifacts?sig=${'a'.repeat(1500)}) 并确认发布`
  const linkUrlHtml = renderToastInlineMarkdown(longLinkUrl)
  const linkUrlPlain = toastMarkdownToPlainText(longLinkUrl)
  assertBalancedAllowedHtml(linkUrlHtml)
  assert.match(linkUrlHtml, /<span>构建产物报告<\/span>/)
  assert.ok(countToastGraphemes(linkUrlPlain) <= TOAST_DETAIL_MAX_LENGTH)
  assert.doesNotMatch(linkUrlPlain, /\[|\]|\(https?:/)

  const longLinkLabel = `跳转 [${'超长链接说明'.repeat(240)}](https://example.com/doc)`
  const linkLabelHtml = renderToastInlineMarkdown(longLinkLabel)
  const linkLabelPlain = toastMarkdownToPlainText(longLinkLabel)
  assertBalancedAllowedHtml(linkLabelHtml)
  assert.equal(countToastGraphemes(linkLabelPlain), 220)
  assert.equal(linkLabelPlain.endsWith('…'), true)
  assert.doesNotMatch(linkLabelPlain, /\[|\]|\(https?:/)

  // 3) HTML entities near the 220-grapheme boundary must count as single graphemes and never slice mid-entity
  const nearBoundaryEntities = `${'a'.repeat(216)}\`<>&"'\`尾部超长文字`
  const entityHtml = renderToastInlineMarkdown(nearBoundaryEntities)
  const entityPlain = toastMarkdownToPlainText(nearBoundaryEntities)
  assertBalancedAllowedHtml(entityHtml)
  assert.equal(countToastGraphemes(entityPlain), 220)
  assert.equal(entityPlain, `${'a'.repeat(216)}<>&…`)
  assert.doesNotMatch(entityHtml, /&(?:lt|gt|amp|quot|#39)(?!;)/)
})

test('buildKodeNotifyToast preserves safe inline Markdown, caps stored detail <= 1024, clips title <= 80, and falls back to body_plain', () => {
  const zwj = '👩🏽‍💻'
  const hugeMarkdownReport = [
    `已完成 **通知截断修复** 与 \`pnpm test\` ${zwj}`,
    '',
    ...Array.from({ length: 60 }, (_, i) => `${i + 1}. 详细核查记录段落 ${'内容'.repeat(30)} [链接](https://example.com/${i})`),
  ].join('\n')

  const notifyToast = buildKodeNotifyToast({
    type: 'notify',
    extension: 'kode',
    bot_id: 'bot_xiaoke',
    bot_name: `小柯_${zwj.repeat(95)}`,
    title: `默认标题_${zwj.repeat(95)}`,
    subtitle: `子任务完成_${zwj.repeat(95)}`,
    body: hugeMarkdownReport,
    body_plain: '纯文本摘要备份',
    severity: 'success',
    panel: null,
  })

  assert.equal(notifyToast.format, 'markdown')
  assert.equal(countToastGraphemes(notifyToast.title), 80)
  assert.equal(notifyToast.title.endsWith('…'), true)
  assertNoLoneSurrogates(notifyToast.title, 'notifyToast.title')

  assert.equal(countToastGraphemes(notifyToast.sourceLabel!), 80)
  assert.equal(notifyToast.sourceLabel!.endsWith('…'), true)

  // Prefers `body` (keeping inline Markdown) but caps stored detail to <= 1024 graphemes
  assert.ok(notifyToast.detail)
  assert.ok(countToastGraphemes(notifyToast.detail!) <= TOAST_MARKDOWN_INPUT_MAX_LENGTH)
  const renderedHtml = renderToastInlineMarkdown(notifyToast.detail!)
  const renderedPlain = toastMarkdownToPlainText(notifyToast.detail!)
  assert.match(renderedHtml, /<strong>通知截断修复<\/strong>/)
  assert.match(renderedHtml, /<code>pnpm test<\/code>/)
  assert.equal(countToastGraphemes(renderedPlain), 220)
  assert.equal(renderedPlain.endsWith('…'), true)
  assertNoLoneSurrogates(renderedPlain, 'renderedPlain')

  // Falls back to clipped `body_plain` (<= 220 graphemes) when `body` has no visible content
  const fallbackToast = buildKodeNotifyToast({
    type: 'notify',
    extension: 'kode',
    bot_id: 'bot_xiaoke',
    title: '小柯',
    body: '<script>window.__ignored = 1</script>',
    body_plain: `任务摘要：${'纯文本内容'.repeat(60)}`,
    severity: 'info',
    panel: null,
  })
  assert.ok(fallbackToast.detail)
  assert.equal(countToastGraphemes(fallbackToast.detail!), 220)
  assert.equal(fallbackToast.detail!.endsWith('…'), true)
  assert.equal(countToastGraphemes(toastMarkdownToPlainText(fallbackToast.detail!)), 220)
})

test('App.svelte bot-notification-click falls back cleanly when numeric tab id is not open', () => {
  assert.match(appSource, /listen<number>\('bot-notification-click',\s*\(\{\s*payload:\s*id\s*\}\)\s*=>\s*\{\s*handleBotNotificationTabClick\(id\)\s*\}\)/)
  assert.match(appSource, /function handleBotNotificationTabClick\(id: number\)[\s\S]*?botMainAliases\(candidate\)\.includes\(key\)[\s\S]*?openBot\(bot\)[\s\S]*?extensions\.panel\.sessionMissing/)
})

test('toastAvatarFromSpec rejects local absolute disk paths and svg data URLs while keeping safe image/gallery specs', () => {
  assert.equal(isAbsoluteDiskPath('/Users/alice/avatar.png'), true)
  assert.equal(isAbsoluteDiskPath('/tmp/preview.webp'), true)
  assert.equal(isAbsoluteDiskPath('C:\\Users\\alice\\avatar.png'), true)
  assert.equal(isAbsoluteDiskPath('D:/avatars/bot.jpg'), true)
  assert.equal(isAbsoluteDiskPath('\\\\fileserver\\share\\bot.png'), true)
  assert.equal(isAbsoluteDiskPath('file:///Users/alice/avatar.png'), true)
  assert.equal(isAbsoluteDiskPath('/backend-icons/codex.png'), false)
  assert.equal(isAbsoluteDiskPath('/agent-avatars/bot.png'), false)

  for (const unsafePath of [
    '/Users/alice/avatar.png',
    '/tmp/no-ext-file',
    'C:\\Users\\alice\\avatar.png',
    'D:/images/bot.webp',
    '\\\\host\\share\\bot.png',
    'file:///Users/alice/avatar.png',
    'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
    'data:image/svg+xml,<svg onload=alert(1)/>',
    'custom-icon.svg',
  ]) {
    assert.deepEqual(
      toastAvatarFromSpec(unsafePath, 'builtin-codex'),
      { backendKey: 'codex' },
      `expected ${unsafePath} to fall back to backendKey without imageUrl or avatarId`,
    )
    assert.equal(
      toastAvatarFromSpec(unsafePath, null),
      undefined,
      `expected ${unsafePath} without agentType to return undefined`,
    )
  }

  assert.deepEqual(toastAvatarFromSpec('/backend-icons/codex.png', 'codex'), {
    imageUrl: '/backend-icons/codex.png',
    backendKey: 'codex',
  })
  assert.deepEqual(toastAvatarFromSpec('data:image/webp;base64,UklGRh4=', 'claude'), {
    imageUrl: 'data:image/webp;base64,UklGRh4=',
    backendKey: 'claude',
  })
  assert.deepEqual(toastAvatarFromSpec('gallery/kit', 'codex'), {
    avatarId: 'gallery/kit',
    backendKey: 'codex',
  })

  assert.equal(isSafeToastAvatarDataUrl('data:image/png;base64,iVBORw0KGgo='), true)
  assert.equal(isSafeToastAvatarDataUrl('data:image/jpeg;base64,/9j/4AAQ='), true)
  assert.equal(isSafeToastAvatarDataUrl('data:image/webp;base64,UklGRh4='), true)
  assert.equal(isSafeToastAvatarDataUrl('data:image/gif;base64,R0lGODlh'), true)
  assert.equal(isSafeToastAvatarDataUrl('data:image/svg+xml;base64,PHN2Zz4='), false)
  assert.equal(isSafeToastAvatarDataUrl('https://example.com/avatar.png'), false)
  assert.equal(isSafeToastAvatarDataUrl('/Users/alice/avatar.png'), false)
})

test('resolveGalleryAvatarFallback caches bounded LRU results, dedupes concurrent calls, and rejects svg+xml', async () => {
  clearResolvedGalleryAvatarCache()
  try {
    const calls: string[] = []
    const pngDataUrl = 'data:image/png;base64,iVBORw0KGgo='
    let releaseLookup!: (value: string | null) => void
    const deferred = new Promise<string | null>((resolve) => {
      releaseLookup = resolve
    })

    const p1 = resolveGalleryAvatarFallback('gallery/kit', async (id) => {
      calls.push(id)
      return deferred
    })
    const p2 = resolveGalleryAvatarFallback('gallery/kit', async (id) => {
      calls.push(id)
      return pngDataUrl
    })
    releaseLookup(pngDataUrl)
    assert.deepEqual(await Promise.all([p1, p2]), [pngDataUrl, pngDataUrl])
    assert.deepEqual(calls, ['gallery/kit'])
    assert.equal(getCachedGalleryAvatarFrame('gallery/kit'), pngDataUrl)

    // Subsequent call hits cache without invoking resolver again
    const cached = await resolveGalleryAvatarFallback('gallery/kit', async (id) => {
      calls.push(id)
      return null
    })
    assert.equal(cached, pngDataUrl)
    assert.deepEqual(calls, ['gallery/kit'])

    // Rejects data:image/svg+xml returned by resolver
    const rejectedSvg = await resolveGalleryAvatarFallback(
      'gallery/evil',
      async () => 'data:image/svg+xml;base64,PHN2Zy8+',
    )
    assert.equal(rejectedSvg, null)
    assert.equal(getCachedGalleryAvatarFrame('gallery/evil'), null)

    // Bounded LRU eviction (> 64 entries)
    for (let i = 0; i < 70; i++) {
      await resolveGalleryAvatarFallback(`gallery/item-${i}`, async () => pngDataUrl)
    }
    assert.equal(getCachedGalleryAvatarFrame('gallery/item-0'), undefined)
    assert.equal(getCachedGalleryAvatarFrame('gallery/item-69'), pngDataUrl)
  } finally {
    clearResolvedGalleryAvatarCache()
  }
})

test('ToastHost.svelte wires resolveGalleryAvatarFallback for gallery avatars missing from avatarLibrary', () => {
  assert.match(toastHostSource, /resolveGalleryAvatarFallback/)
  assert.match(toastHostSource, /resolvedAvatarUrls/)
})

test('buildEmbedToastPayload normalizes Markdown and plain details to compact single-line text and filters unsafe avatars', () => {
  clearToasts()
  try {
    const zwj = '👩🏽‍💻'
    const longMd = [
      `# 汇总报告 ${zwj}`,
      '',
      '- **步骤一**：运行 `pnpm check && pnpm build` 完成验证',
      '- **步骤二**：详情见 [流水线](https://ci.example.com/123) 与 ' + '超长内容'.repeat(80),
      '',
      '```ts',
      'const ok = true',
      '```',
    ].join('\n')

    const id = pushToast({
      severity: 'success',
      format: 'markdown',
      status: 'done',
      title: `小柯完成任务\n${zwj.repeat(95)}`,
      detail: longMd,
      sourceKind: 'partner',
      sourceLabel: `伙伴小柯\n${zwj.repeat(90)}`,
      botId: 'bot_xiaoke',
      durationMs: 6000,
    })
    const stored = get(toasts).find((t) => t.id === id)!
    const payload = buildEmbedToastPayload(stored, {
      theme: 'dark',
      avatarDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      now: stored.createdAt + 1000,
    })

    assert.equal(payload.type, 'toast')
    assert.equal(payload.id, id)
    assert.equal(payload.severity, 'success')
    assert.equal(payload.status, 'done')
    assert.equal(payload.theme, 'dark')
    assert.equal(payload.durationMs, 5000)
    assert.equal(payload.avatarDataUrl, 'data:image/png;base64,iVBORw0KGgo=')
    assert.equal(countToastGraphemes(payload.title), EMBED_TOAST_TITLE_MAX_LENGTH)
    assert.equal(payload.title.includes('\n'), false)
    assert.equal(countToastGraphemes(payload.sourceLabel!), EMBED_TOAST_TITLE_MAX_LENGTH)
    assert.equal(countToastGraphemes(payload.detail), EMBED_TOAST_DETAIL_MAX_LENGTH)
    assert.equal(payload.detail.endsWith('…'), true)
    assert.equal(payload.detail.includes('\n'), false)
    assert.doesNotMatch(payload.detail, /\*\*|`|#|\[流水线|https:\/\/ci/)
    assertNoLoneSurrogates(payload.detail, 'embed payload detail')

    // Plain multi-line detail is collapsed and bounded to <= 100 graphemes
    const plainDetail = formatEmbedToastDetail({
      format: 'plain',
      detail: `Line 1\nLine 2\t${'x'.repeat(160)}`,
    })
    assert.equal(plainDetail.includes('\n'), false)
    assert.equal(countToastGraphemes(plainDetail), EMBED_TOAST_DETAIL_MAX_LENGTH)
    assert.equal(plainDetail.endsWith('…'), true)

    // Unsafe SVG data URL is stripped to null
    const unsafePayload = buildEmbedToastPayload(stored, {
      theme: 'light',
      avatarDataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
    })
    assert.equal(unsafePayload.avatarDataUrl, null)
  } finally {
    clearToasts()
  }
})

test('createEmbedToastForwarder dedupes sends, emits toast-dismiss, and asynchronously enriches gallery avatars in place', async () => {
  clearToasts()
  const posted: Array<{ extension: string; viewId: string; message: Record<string, unknown> }> = []
  const galleryLookups: string[] = []
  const backendLookups: string[] = []
  const emptyLib = { running: [], awaiting: [], idle: [], error: [], gallery: [] }
  const target = { extension: 'dsh', view: { id: 'main' } }
  const pngA = 'data:image/png;base64,AAAA'
  const pngB = 'data:image/png;base64,BBBB'

  let resolveAsyncKit!: (value: string | null) => void
  const kitPromise = new Promise<string | null>((resolve) => {
    resolveAsyncKit = resolve
  })

  const cache = new Map<string, string | null>()
  const forwarder = createEmbedToastForwarder({
    postToView: (extension, viewId, message) => {
      posted.push({ extension, viewId, message })
    },
    getCachedGalleryAvatar: (id) => (cache.has(id) ? cache.get(id) : undefined),
    resolveGalleryAvatar: async (id) => {
      galleryLookups.push(id)
      const val = id === 'gallery/kit' ? await kitPromise : null
      cache.set(id, val)
      return val
    },
    getCachedBackendIcon: () => undefined,
    resolveBackendIcon: async (key) => {
      backendLookups.push(key)
      return key === 'codex' ? pngB : null
    },
    now: () => 10_000,
  })

  try {
    const id1 = pushToast({
      severity: 'success',
      format: 'markdown',
      title: 'Kit 完成',
      detail: '**测试通过**',
      avatar: { avatarId: 'gallery/kit', backendKey: 'codex' },
      sourceKind: 'partner',
      sourceLabel: 'Kit',
      botId: 'bot_kit',
      durationMs: 6000,
    })

    const list1 = get(toasts)
    forwarder.sync(list1, target, true, 'dark', emptyLib)
    // Calling sync again with identical toast state or theme-only change must NOT resend
    forwarder.sync(list1, target, true, 'light', emptyLib)
    assert.equal(posted.length, 1)
    assert.equal(posted[0].message.type, 'toast')
    assert.equal(posted[0].message.id, id1)
    assert.equal(posted[0].message.detail, '测试通过')
    assert.equal(posted[0].message.avatarDataUrl, null)
    assert.deepEqual(galleryLookups, ['gallery/kit'])

    // Resolve gallery avatar -> posts in-place update with same id and resolved avatarDataUrl
    resolveAsyncKit(pngA)
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(posted.length, 2)
    assert.equal(posted[1].message.type, 'toast')
    assert.equal(posted[1].message.id, id1)
    assert.equal(posted[1].message.avatarDataUrl, pngA)
    assert.equal(posted[1].message.theme, 'light')

    // Removing toast from store emits toast-dismiss
    removeToast(id1)
    forwarder.sync(get(toasts), target, true, 'light', emptyLib)
    assert.equal(posted.length, 3)
    assert.deepEqual(posted[2].message, { type: 'toast-dismiss', id: id1 })

    // Late async avatar resolution after dismissal must NOT re-post a dismissed toast
    let resolveLate!: (value: string | null) => void
    const lateForwarder = createEmbedToastForwarder({
      postToView: (extension, viewId, message) => {
        posted.push({ extension, viewId, message })
      },
      getCachedGalleryAvatar: () => undefined,
      resolveGalleryAvatar: () => new Promise<string | null>((r) => { resolveLate = r }),
      getCachedBackendIcon: () => null,
      resolveBackendIcon: async () => null,
    })
    const id2 = pushToast({
      severity: 'info',
      title: '将被关闭',
      avatar: { avatarId: 'gallery/late', backendKey: 'dsh' },
    })
    lateForwarder.sync(get(toasts), target, true, 'dark', emptyLib)
    const countBeforeDismiss = posted.length
    removeToast(id2)
    lateForwarder.sync(get(toasts), target, true, 'dark', emptyLib)
    assert.equal(posted.length, countBeforeDismiss + 1)
    assert.deepEqual(posted[posted.length - 1].message, { type: 'toast-dismiss', id: id2 })
    resolveLate(pngA)
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(posted.length, countBeforeDismiss + 1)
  } finally {
    clearToasts()
  }
})

test('deploy/embed.js enforces MAX_TOASTS=3, in-place id updates without resetting timer, toast-dismiss, and strict raster data URL whitelist', () => {
  const embedTemplate = readFileSync(new URL('../../../deploy/embed.js', import.meta.url), 'utf8')

  class FakeElement {
    tagName: string
    className = ''
    textContent = ''
    hidden = false
    src = ''
    alt = ''
    draggable = true
    type = ''
    style: Record<string, any> = { cssText: '', colorScheme: '', setProperty() {} }
    attributes = new Map<string, string>()
    children: FakeElement[] = []
    parent: FakeElement | null = null
    listeners = new Map<string, Array<(event: any) => void>>()
    shadow: FakeShadowRoot | null = null
    isConnected = true
    classList = {
      add: (...names: string[]) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean))
        for (const n of names) set.add(n)
        this.className = [...set].join(' ')
      },
      remove: (...names: string[]) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean))
        for (const n of names) set.delete(n)
        this.className = [...set].join(' ')
      },
      toggle: (name: string, force?: boolean) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean))
        const shouldHave = force === undefined ? !set.has(name) : force
        if (shouldHave) set.add(name)
        else set.delete(name)
        this.className = [...set].join(' ')
      },
      contains: (name: string) => this.className.split(/\s+/).includes(name),
    }

    constructor(tag: string) {
      this.tagName = tag.toUpperCase()
    }
    setAttribute(name: string, value: string) {
      this.attributes.set(name, String(value))
    }
    getAttribute(name: string) {
      return this.attributes.get(name) ?? null
    }
    append(...nodes: FakeElement[]) {
      for (const node of nodes) {
        node.parent = this
        this.children.push(node)
      }
    }
    appendChild(node: FakeElement) {
      this.append(node)
      return node
    }
    replaceChildren(...nodes: FakeElement[]) {
      for (const child of this.children) child.parent = null
      this.children = []
      this.append(...nodes)
    }
    remove() {
      if (!this.parent) return
      const idx = this.parent.children.indexOf(this)
      if (idx >= 0) this.parent.children.splice(idx, 1)
      this.parent = null
    }
    addEventListener(type: string, fn: (event: any) => void) {
      const list = this.listeners.get(type) ?? []
      list.push(fn)
      this.listeners.set(type, list)
    }
    dispatch(type: string) {
      for (const fn of this.listeners.get(type) ?? []) {
        fn({ stopPropagation() {} })
      }
    }
    attachShadow() {
      this.shadow = new FakeShadowRoot()
      return this.shadow
    }
    find(predicate: (el: FakeElement) => boolean): FakeElement | null {
      if (predicate(this)) return this
      for (const child of this.children) {
        const found = child.find(predicate)
        if (found) return found
      }
      return null
    }
  }

  class FakeShadowRoot {
    innerHTML = ''
    stack = new FakeElement('div')
    querySelector(selector: string) {
      return selector === '.stack' ? this.stack : null
    }
  }

  const root = new FakeElement('html')
  let timerSeq = 0
  const scheduled = new Map<number, { fn: () => void; delay: number }>()
  const clearedTimers: number[] = []
  const documentObj = {
    documentElement: root,
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
    querySelector: () => null,
    addEventListener() {},
  }
  const windowObj: Record<string, any> = {
    document: documentObj,
    addEventListener() {},
    dispatchEvent: () => true,
  }
  windowObj.top = windowObj
  windowObj.window = windowObj

  const script = embedTemplate.replace(
    '__KODE_EMBED_CONFIG__',
    JSON.stringify({ platform: 'macos', localDsh: false, attributes: {}, drag: null }),
  )
  vm.runInNewContext(script, {
    window: windowObj,
    document: documentObj,
    Intl,
    CustomEvent: class {
      type: string
      detail: unknown
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type
        this.detail = init?.detail
      }
    },
    Element: FakeElement,
    setTimeout: (fn: () => void, delay: number) => {
      const id = ++timerSeq
      scheduled.set(id, { fn, delay })
      return id
    },
    clearTimeout: (id: number) => {
      clearedTimers.push(id)
      scheduled.delete(id)
    },
  })

  const receive = windowObj.__kodeHostReceive as (msg: Record<string, unknown>) => void

  // 1) Reject SVG data URL and non-data URLs; render fallback instead of <img>
  receive({
    type: 'toast',
    id: 1,
    severity: 'info',
    status: 'running',
    title: '<img src=x onerror=alert(1)>',
    detail: 'Line1\nLine2',
    sourceLabel: '小柯',
    avatarDataUrl: 'data:image/svg+xml;base64,PHN2Zy8+',
    durationMs: 5000,
    theme: 'dark',
  })
  const hostLayer = root.children.find((el) => el.tagName === 'KODE-HOST-LAYER')!
  const stack = hostLayer.shadow!.stack
  assert.equal(stack.children.length, 1)
  const card1 = stack.children[0]
  assert.equal(card1.find((el) => el.tagName === 'IMG'), null, 'must reject data:image/svg+xml')
  assert.equal(card1.find((el) => el.className === 'avatar-badge')?.textContent, '小')
  assert.equal(card1.find((el) => el.className === 'title')?.textContent, '<img src=x onerror=alert(1)>')
  assert.equal(card1.find((el) => el.className === 'detail')?.textContent, 'Line1 Line2')
  const timerCountBeforeUpdate = timerSeq

  // 2) In-place update by id injects safe raster <img> WITHOUT rebuilding card or resetting timer
  const validPng = 'data:image/png;base64,iVBORw0KGgo='
  receive({
    type: 'toast',
    id: 1,
    severity: 'info',
    status: 'running',
    title: 'Updated title',
    detail: 'Updated detail',
    sourceLabel: '小柯',
    avatarDataUrl: validPng,
    durationMs: 5000,
    theme: 'dark',
  })
  assert.equal(stack.children.length, 1)
  assert.equal(stack.children[0], card1, 'in-place update must preserve DOM node')
  assert.equal(timerSeq, timerCountBeforeUpdate, 'in-place update must not reset timer')
  assert.equal(card1.find((el) => el.tagName === 'IMG')?.src, validPng)

  // 3) Broken <img> onerror falls back cleanly without leaving <img> behind
  card1.find((el) => el.tagName === 'IMG')!.dispatch('error')
  assert.equal(card1.find((el) => el.tagName === 'IMG'), null)
  assert.equal(card1.find((el) => el.className === 'avatar-badge')?.textContent, '小')

  // 4) MAX_TOASTS = 3 evicts oldest card
  for (const id of [2, 3, 4]) {
    receive({ type: 'toast', id, severity: 'success', status: 'done', title: `Toast ${id}`, theme: 'light' })
  }
  assert.deepEqual(
    stack.children.map((el) => el.getAttribute('data-toast-id')),
    ['2', '3', '4'],
  )

  // 5) toast-dismiss removes exact card by id
  receive({ type: 'toast-dismiss', id: 3 })
  assert.deepEqual(
    stack.children.map((el) => el.getAttribute('data-toast-id')),
    ['2', '4'],
  )

  // 6) Clicking manual close button × removes the card and clears its timer
  const closeBtn = stack.children[0].find((el) => el.className === 'close')!
  closeBtn.dispatch('click')
  assert.deepEqual(
    stack.children.map((el) => el.getAttribute('data-toast-id')),
    ['4'],
  )
  assert.ok(clearedTimers.length >= 3)
})
