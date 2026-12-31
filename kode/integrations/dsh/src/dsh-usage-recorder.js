import { mkdir, appendFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export function usageRecord(event, sessionId) {
  const { message, usage } = event?.data ?? {}
  if (event?.type !== 'assistant/message' || !usage || !message?.id || !message.source?.model || message.source.provider?.startsWith('kode-agent-')) return null
  const n = value => Number.isSafeInteger(value) && value > 0 ? value : 0
  const cached_tokens = n(usage.cacheReadTokens) + n(usage.cacheWriteTokens)
  const input_tokens = n(usage.inputTokens) + cached_tokens
  const output_tokens = n(usage.outputTokens) + n(usage.reasoningTokens)
  const total_tokens = input_tokens + output_tokens
  if (!total_tokens || !Number.isSafeInteger(total_tokens)) return null
  // Session attribution lets the PA evaluation ledger reconcile a turn whose
  // bus usage event was missed from the same usage-ledger source files.
  return { backend:'dsh', model:message.source.model, generation_id:message.id, timestamp:event.time ?? Date.now(), input_tokens, output_tokens, cached_tokens, total_tokens,
    ...(sessionId ? { session_id:String(sessionId) } : {}) }
}
export function registerDshUsageRecorder(ctx, dir = process.env.KODE_USAGE_DIR || join(homedir(), '.kode', 'usage')) {
  let pending = Promise.resolve()
  const seen = new Set()
  return ctx.on('session/event', (session,event) => {
    const row = usageRecord(event, session?.id)
    if (!row || seen.has(row.generation_id)) return
    seen.add(row.generation_id)
    if (seen.size > 10000) seen.delete(seen.values().next().value)
    pending = pending.then(async () => {
      await mkdir(dir,{recursive:true,mode:0o700})
      await appendFile(join(dir,'dsh.jsonl'), JSON.stringify(row)+'\n',{mode:0o600})
    }).catch(()=>{seen.delete(row.generation_id);ctx.logger?.warn('DSH usage ledger write failed')})
  })
}
