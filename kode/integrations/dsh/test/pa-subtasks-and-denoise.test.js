import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const botStatusSrc = readFileSync(new URL('../src/agent-client/bot-status.js', import.meta.url), 'utf8')
const internalMsgSrc = readFileSync(new URL('../src/agent-client/internal-messages.js', import.meta.url), 'utf8')
const activityCenterSrc = readFileSync(new URL('../src/agent-client/activity-center.js', import.meta.url), 'utf8')

const statusApi = new Function(
  botStatusSrc + '\nreturn { isGenericPaSessionTitle, resolveTaskSessionTitle, resolveTaskSessionId, extractRequestedCwd, extractWorkspaceAccessInfo, formatTaskLiveSubstatus }',
)()

const h = (tag, props, ...children) => ({ tag, props: props ?? {}, children: children.flat().filter(Boolean) })
const textOf = node => {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.children)
}

const internalApi = new Function(
  'h', 'useState', 'kodeT', 'IconChevronDownOutlineRegular', 'IconUsersOutlineRegular', 'IconGlobeOutlineRegular', 'MarkdownText', 'markdownLabels',
  internalMsgSrc + '\nreturn { paDisplayInput, humanizePaReviewText, summarizePaBackgroundDiagnostic, isPaBackgroundDiagnosticReply, PaSystemEvent }',
)(
  h,
  v => [v, () => {}],
  (t, params) => params ? t.replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? '')) : t,
  () => h('svg', null),
  () => h('svg', null),
  () => h('svg', null),
  ({ text }) => h('div', null, text),
  {},
)

const UnifiedActivityCard = new Function(
  'h', 'useState', 'kodeT', 'Button', 'extractWorkspaceAccessInfo', 'botsSnapshot',
  activityCenterSrc + '\nreturn UnifiedActivityCard',
)(
  h,
  v => [v, () => {}],
  t => t,
  ({ children, onClick, variant }) => h('button', { onClick, variant }, children),
  statusApi.extractWorkspaceAccessInfo,
  { data: { bots: [{ id: 'bot-builder', name: '代码伙伴' }], workspaces: [] } },
)

test('P0-1/P0-3: resolveTaskSessionTitle eliminates generic PA titles and formats live substatus', () => {
  assert.equal(statusApi.isGenericPaSessionTitle('PA · kode builder'), true)
  assert.equal(
    statusApi.resolveTaskSessionTitle({
      label: 'PA · kode builder',
      session_title: '修复 sysmaid 磁盘扫描权限',
    }),
    '修复 sysmaid 磁盘扫描权限',
  )
  assert.equal(
    statusApi.resolveTaskSessionId({ session_uuid: 'sess-uuid-42', session_id: 99 }),
    'sess-uuid-42',
  )

  const running = statusApi.formatTaskLiveSubstatus({
    status: 'in_progress',
    running_tool: { name: 'run_command', elapsed_secs: 320 },
  })
  assert.equal(running.label, '命令已运行 5m')
  assert.equal(running.tone, 'accent')

  const waitingDir = statusApi.formatTaskLiveSubstatus({
    status: 'needs_user',
    requested_cwd: '/Users/gnoxia/Projects/sysmaid',
  })
  assert.equal(waitingDir.label, '等待确认 · sysmaid')
  assert.equal(waitingDir.tone, 'warn')

  const askedTool = statusApi.formatTaskLiveSubstatus({
    status: 'needs_user',
    asked: { tool: 'rm -rf' },
  })
  assert.equal(askedTool.label, '等待确认 · rm -rf')

  const done = statusApi.formatTaskLiveSubstatus({ status: 'done' })
  assert.equal(done.label, '已完成')
  assert.equal(done.tone, 'ok')
})

test('P0-2: workspace access approval card renders humanized heading and approve/reject buttons', () => {
  const info = statusApi.extractWorkspaceAccessInfo(
    {
      id: 'task-ws-1',
      bot: 'bot-builder',
      kind: 'workspace_access',
      status: 'needs_user',
      requested_cwd: '/Users/gnoxia/Projects/sysmaid',
      reason: '需要扫描 sysmaid 源码以定位告警',
    },
    '代码伙伴',
  )
  assert.equal(info.heading, '授权伙伴「代码伙伴」访问目录 /Users/gnoxia/Projects/sysmaid')
  assert.equal(info.primaryPath, '/Users/gnoxia/Projects/sysmaid')

  const cardTree = UnifiedActivityCard({
    item: {
      id: 'task-ws-1',
      entity_key: 'workspace:task-ws-1',
      kind: 'workspace_access',
      title: 'workspace_access',
      excerpt: '',
      actions: ['approve', 'reject'],
      data: {
        bot: 'bot-builder',
        requested_cwd: '/Users/gnoxia/Projects/sysmaid',
        reason: '需要扫描 sysmaid 源码以定位告警',
      },
    },
    openSession() {},
    refresh() {},
  })
  const rendered = textOf(cardTree)
  assert.ok(rendered.includes('授权伙伴「代码伙伴」访问目录 /Users/gnoxia/Projects/sysmaid'))
  assert.ok(rendered.includes('批准'))
  assert.ok(rendered.includes('拒绝'))
  assert.equal(rendered.includes('"requested_cwd"'), false)
})

test('P2-8: background review envelopes and diagnostic replies collapse with req_xxx stripped', () => {
  const rawEnvelope = [
    'Kode session message msg-1 from local/kode:notice:pa-decision:',
    '[Kode message title: "PA decision review"]',
    'req_01abc9876543 task-deadbeef0123456789abcdef Read pa_partner_context and call pa_decision_act 审核伙伴提交的 sysmaid 目录访问请求',
  ].join('\n')
  const parsed = internalApi.paDisplayInput(rawEnvelope, {})
  assert.ok(parsed.event)
  assert.equal(parsed.event.kind, 'wake_decision')
  assert.equal(parsed.event.title.includes('req_01abc'), false)
  assert.equal(parsed.event.title.includes('task-deadbeef'), false)
  assert.equal(parsed.event.title.includes('pa_partner_context'), false)
  assert.ok(parsed.event.title.includes('审核伙伴提交的 sysmaid 目录访问请求'))

  const capsule = internalApi.PaSystemEvent({ event: parsed.event })
  const summaryText = textOf(capsule.children[0])
  assert.ok(summaryText.includes('后台审阅动态'))
  assert.ok(summaryText.includes('审核伙伴提交的 sysmaid 目录访问请求'))
  assert.equal(summaryText.includes('req_01abc'), false)

  assert.equal(
    internalApi.isPaBackgroundDiagnosticReply(
      '当前会话没有找到 pa_partner_context 和 pa_decision_act 工具，req_01abc9876543 无法调用。',
      true,
    ),
    true,
  )
  const diagMissing = internalApi.summarizePaBackgroundDiagnostic(
    '当前会话没有找到 `pa_partner_context` 和 `pa_decision_act` 工具，req_01abc9876543 已记录无需额外操作。',
  )
  assert.equal(diagMissing, '已同步至待办收件箱等待处理')
  assert.equal(internalApi.summarizePaBackgroundDiagnostic('当前会话积压 3 个待审决策请求，无法调用 pa_decision_act'), '已同步至待办收件箱（待处理 3 项）')

  // General sanitizer never leaves broken sentences, double spaces, or dangling conjunctions
  const sanitized = internalApi.humanizePaReviewText(
    '当前会话没有找到 `pa_partner_context` 和 `pa_decision_act` 工具，req_01abc9876543 已记录无需额外操作。',
  )
  assert.equal(/\s{2,}/.test(sanitized), false)
  assert.equal(/(?:没有找到|未找到)\s*(?:和|与|、)?\s*工具/.test(sanitized), false)
  assert.equal(/(?:^|[\s，。])(?:和|与|、)(?:[\s，。]|$)/.test(sanitized), false)
  assert.equal(sanitized.includes('req_01abc'), false)
  assert.equal(sanitized.includes('pa_partner_context'), false)
  assert.ok(sanitized.includes('当前会话暂不支持自动处理'))

  assert.equal(
    internalApi.isPaBackgroundDiagnosticReply('我已经帮你修复了 sysmaid 的构建脚本并跑通测试。', false),
    false,
  )
})
