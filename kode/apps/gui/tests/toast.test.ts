import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { get } from 'svelte/store'
import { compile, parse } from 'svelte/compiler'

import {
  DEFAULT_DURATION_BY_STATUS,
  MAX_TOASTS,
  clearToasts,
  defaultDurationForStatus,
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
import { buildKodeNotifyToast } from '../src/lib/extensions.ts'

const toastHostSource = readFileSync(
  new URL('../src/lib/ToastHost.svelte', import.meta.url),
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
    status: 'done',
    title: '任务已完成',
    detail: '设计稿和单测已验证完毕',
    avatar: { avatarId: 'gallery/xiaoke', backendKey: 'claude' },
    sourceKind: 'partner',
    sourceLabel: '小柯',
    botId: 'bot_xiaoke',
  })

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
    status: 'system',
    title: '系统提醒',
    detail: undefined,
    avatar: undefined,
    sourceKind: 'system',
    sourceLabel: undefined,
    botId: null,
  })
})

test('ToastHost compiles cleanly with Proposal B pill contract, plain-text body, and zero nested interactives', () => {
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

  // Plain-text rendering only (no {@html} injection in toast body)
  assert.doesNotMatch(toastHostSource, /\{@html\b/)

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
})
