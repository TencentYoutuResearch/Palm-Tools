/** Re-checks the delegation routes saved on this Host and tells the partner
 *  whose roles can no longer start. Nothing here edits or disables a role. */
import { createHash } from 'node:crypto'
import { auditDelegationRoutes } from './delegation-roles.js'
import { modelCatalogNextAt } from './startup-priority.js'

const botsPath = '/api/v1/messaging/workbench/bots'
export const AUDIT_NOTICE_TITLE = '委派职责需要修复'
const auditMarker = signature => `kode:delegation-route-audit:${signature}`

export function auditNoticeText(issues) {
  return [
    'Kode 自检发现下列委派职责已失效，按这些职责派单会失败：',
    ...issues.map(issue => {
      const route = [issue.agent, issue.model, issue.reasoning_effort].filter(Boolean).join(' / ')
      return `- 「${issue.role_name || issue.role_id}」（${route}）：${issue.message}`
    }),
    '请在「设置 → 会话委派」或该伙伴的「委派」设置中修正这些职责。修复前不要按这些职责派单，可以改用不带推理强度的模型直跑。',
  ].join('\n')
}

/** Post one notice into each affected partner's main conversation. A finding
 *  that was already reported is not posted again, whether the audit re-runs
 *  after a catalog refresh or after a Host restart. */
async function notifyPartners(ctx, backend, result) {
  const byBot = new Map()
  for (const issue of result.issues) {
    if (issue.source === 'bot' && issue.bot_id) byBot.set(issue.bot_id, [...(byBot.get(issue.bot_id) ?? []), issue])
  }
  if (!byBot.size) return 0
  const controller = ctx.get('sessionController')
  const roster = await backend.call(botsPath).catch(() => null)
  let notified = 0
  for (const [botId, issues] of byBot) {
    const bot = Array.isArray(roster?.bots) ? roster.bots.find(row => row.id === botId) : null
    const sessionId = bot?.main_session?.runtime === 'dsh' ? bot.main_session.session_id : ''
    if (!sessionId || !controller) continue
    const signature = createHash('sha256').update(JSON.stringify(issues.map(issue =>
      [issue.role_id, issue.problem, issue.model, issue.reasoning_effort]).sort())).digest('hex').slice(0, 16)
    const marker = auditMarker(signature)
    try {
      const { agent, error } = await controller.resolveAgent(sessionId)
      if (error) throw new Error(error.message)
      if (agent.session.snapshotEvents().some(event => event.type === 'user/message' && event.data.source?.reportSignature === marker)) continue
      agent.followup({
        id: `delegation-audit-${signature}`, role: 'user',
        source: { kind: 'agent-message', form: 'relay', reportKind: 'system', title: AUDIT_NOTICE_TITLE, reportSignature: marker },
        content: [{ type: 'text', text: auditNoticeText(issues) }],
      })
      await agent.ctx.sessions.flush(agent.session)
      notified++
    } catch (error) { ctx.logger?.warn?.('Kode delegation route audit: could not notify partner %s: %s', botId, error.message) }
  }
  return notified
}

/** Runs the audit when the Host starts and again whenever a model catalog
 *  changes, because either is when a saved route can stop being advertised. */
export function installDelegationRouteAudit(ctx, backend, { debounceMs = 3000, notify = notifyPartners, catalogReadyAt = modelCatalogNextAt } = {}) {
  let timer = null, running = null, last = null
  const run = () => running ??= (async () => {
    try {
      last = await auditDelegationRoutes(ctx, backend)
      if (last.issues.length) ctx.logger?.warn?.('Kode delegation route audit: %d finding(s) for %d route(s)', last.issues.length, last.routes)
      const notified = await notify(ctx, backend, last)
      if (notified) ctx.logger?.warn?.('Kode delegation route audit: notified %d partner(s)', notified)
    } catch (error) {
      ctx.logger?.warn?.('Kode delegation route audit failed: %s', error.message)
    } finally { running = null }
    return last
  })()
  // Checking a route may need a cold CLI probe. The first pass therefore waits
  // for the model catalog grace period instead of racing the first screen.
  const schedule = (delay = debounceMs) => {
    clearTimeout(timer)
    timer = setTimeout(() => { timer = undefined; void service.run() }, Math.max(delay, catalogReadyAt() - Date.now()))
    timer.unref?.()
  }
  const service = { schedule, run, get last() { return last } }
  ctx.provide('kodeDelegationRouteAudit', service)
  schedule()
  ctx.effect(() => () => clearTimeout(timer), 'kode.delegation-route-audit')
  return service
}
