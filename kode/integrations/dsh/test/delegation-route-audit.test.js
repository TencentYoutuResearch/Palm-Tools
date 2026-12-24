import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { format } from 'node:util'
import { AUDIT_NOTICE_TITLE, auditNoticeText, installDelegationRouteAudit } from '../src/delegation-route-audit.js'

const route = { profileId: 'fixture', model: 'model-a', reasoningEffort: 'xhigh', enabled: true }
const partner = (id, roles, mainSession = `${id}-main`) => ({
  id, name: `伙伴 ${id}`,
  ...(mainSession ? { main_session: { runtime: 'dsh', session_id: mainSession } } : {}),
  delegation: { roles },
})
function makeAgent(id) {
  const events = [], messages = []
  return {
    id, messages,
    session: { snapshotEvents: () => events },
    followup(message) { messages.push(message); events.push({ type: 'user/message', data: message }) },
    ctx: { sessions: { flush: async () => {} } },
  }
}
function harness({ bots = [], roles = [], resolveErrors = {} } = {}) {
  const profile = { id: 'fixture', name: 'Fixture', type: 'codex' }
  const runtime = { profiles: { list: () => [profile] }, hasRuntime: () => true, adapter: {
    listModels: async () => [{ id: 'model-a', reasoningEfforts: [{ id: 'high' }] }],
  } }
  const agents = new Map(), warnings = []
  let provided
  const ctx = {
    get: name => name === 'kodeAgents' ? runtime : name === 'sessionController' ? {
      resolveAgent: async id => {
        if (resolveErrors[id]) return { error: new Error(resolveErrors[id]) }
        if (!agents.has(id)) agents.set(id, makeAgent(id))
        return { agent: agents.get(id) }
      },
    } : undefined,
    provide: (name, value) => { if (name === 'kodeDelegationRouteAudit') provided = value },
    effect: () => () => {},
    logger: { warn: (...args) => warnings.push(format(...args)) },
  }
  const backend = { call: async path => {
    if (path.endsWith('/workbench/bots')) return { bots }
    if (path.endsWith('/session-index')) return { value: null, revision: 0 }
    if (path.endsWith('/delegation-roles')) return { revision: roles.length ? 1 : 0, value: roles.length ? { version: 1, roles } : null }
    throw new Error(`unexpected read ${path}`)
  } }
  const service = installDelegationRouteAudit(ctx, backend, { debounceMs: 5, catalogReadyAt: () => 0 })
  return { runtime, agents, warnings, provided, service, backend }
}

test('the audit waits for the model catalog grace period and collapses a burst of catalog changes into one run', async () => {
  const backend = { call: async () => ({ value: null, revision: 0 }) }
  const make = catalogReadyAt => {
    const ctx = { get: () => undefined, provide() {}, effect: () => () => {}, logger: { warn() {} } }
    const service = installDelegationRouteAudit(ctx, backend, { debounceMs: 5, catalogReadyAt, notify: async () => 0 })
    let passes = 0
    const run = service.run
    service.run = () => { passes++; return run() }
    return { service, passes: () => passes }
  }
  const waiting = make(() => Date.now() + 60_000)
  await delay(40)
  assert.equal(waiting.passes(), 0, 'no CLI is probed while startup still owns the model catalog grace period')

  const ready = make(() => 0)
  await delay(30)
  assert.equal(ready.passes(), 1, 'one pass when the Host starts')
  ready.service.schedule(); ready.service.schedule(); ready.service.schedule()
  await delay(40)
  assert.equal(ready.passes(), 2, 'one pass for the whole burst of catalog changes')
  assert.deepEqual(ready.service.last, { checkedAt: ready.service.last.checkedAt, routes: 0, issues: [] })
})

test('each partner whose own roles can no longer start is told once per finding, and nothing is edited', async () => {
  const stale = { ...route, id: 'review', name: '代码评审' }
  const other = { ...route, id: 'fix', name: '快速修复', reasoningEffort: 'low' }
  const h = harness({
    roles: [{ ...route, id: 'owner-role', name: '全局职责' }],
    bots: [
      partner('bot_design', [stale]),
      partner('bot_arch', [other], null),
      partner('bot_ok', [{ ...route, id: 'fine', reasoningEffort: 'high' }]),
    ],
  })
  const result = await h.service.run()
  // The owner's role and the partner without a main conversation are reported but not announced.
  assert.deepEqual(result.issues.map(issue => [issue.source, issue.role_id]), [['global', 'owner-role'], ['bot', 'review'], ['bot', 'fix']])
  assert.deepEqual(h.warnings, ['Kode delegation route audit: 3 finding(s) for 3 route(s)', 'Kode delegation route audit: notified 1 partner(s)'])
  const told = h.agents.get('bot_design-main')
  assert.ok(told, 'only the reachable partner with a finding was opened')
  assert.deepEqual([...h.agents.keys()], ['bot_design-main'])
  assert.equal(told.messages.length, 1)
  const notice = told.messages[0]
  assert.equal(notice.role, 'user')
  assert.equal(notice.source.kind, 'agent-message')
  assert.equal(notice.source.reportKind, 'system')
  assert.equal(notice.source.title, AUDIT_NOTICE_TITLE)
  assert.match(notice.source.reportSignature, /^kode:delegation-route-audit:[0-9a-f]{16}$/)
  assert.equal(auditNoticeText([result.issues[1]]), [
    'Kode 自检发现下列委派职责已失效，按这些职责派单会失败：',
    '- 「代码评审」（Fixture / model-a / xhigh）：此模型未公布该推理强度，请重新选择。',
    '请在「设置 → 会话委派」或该伙伴的「委派」设置中修正这些职责。修复前不要按这些职责派单，可以改用不带推理强度的模型直跑。',
  ].join('\n'))
  assert.deepEqual(notice.content, [{ type: 'text', text: auditNoticeText([result.issues[1]]) }])
  // The roles are exactly as they were: the audit reports, it never repairs.
  assert.deepEqual([stale, other].map(role => role.reasoningEffort), ['xhigh', 'low'])

  // The same finding after a restart or a catalog refresh is not announced twice.
  await h.service.run()
  assert.equal(told.messages.length, 1)
  assert.equal(h.warnings.filter(line => /notified/.test(line)).length, 1)
})

test('a partner that cannot be reached is skipped without failing the audit', async () => {
  const h = harness({ bots: [partner('bot_gone', [{ ...route, id: 'x', name: 'X' }])], resolveErrors: { 'bot_gone-main': 'session not found' } })
  const result = await h.service.run()
  assert.equal(result.issues.length, 1)
  assert.match(h.warnings.at(-1), /could not notify partner bot_gone: session not found/)
})
