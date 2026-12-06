import type { BackendQuota, BackendQuotaSnapshot, ModelUsageDay, ModelUsageRow, QuotaCredits } from './ipc'
export const PREFERRED_BACKENDS = ['codex','tcodex','claude','claude-internal','tclaude','codebuddy','antigravity','cursor','dsh','opencode','gemini','kimi','pi','amp','copilot','grok','kiro','droid']
const labels: Record<string,string> = {codex:'Codex',tcodex:'TCodex',claude:'Claude','claude-internal':'Claude Int',tclaude:'TClaude',codebuddy:'CodeBuddy',antigravity:'Antigravity',agy:'Antigravity',cursor:'Cursor',dsh:'DSH','deepseek-harness':'DSH',opencode:'OpenCode',gemini:'Gemini',kimi:'Kimi',pi:'Pi',amp:'Amp',copilot:'Copilot',grok:'Grok',kiro:'Kiro',droid:'Droid'}
export const backendLabel = (backend: string) => labels[backend] ?? backend
export const quotaSeverity = (used: number) => used >= 85 ? 'crit' : used >= 65 ? 'warn' : 'ok'
export function formatResetCountdown(at: number | null | undefined, now: number, usedPercent = 100) {
  if (at == null) return ''
  if (at <= now) return usedPercent <= 0.01 ? '' : 'soon'
  const m = Math.floor((at-now)/60000)
  if (m < 1) return '<1m'
  if (m >= 1440) return `${Math.floor(m/1440)}d ${Math.floor(m%1440/60)}h`
  if (m >= 60) return `${Math.floor(m/60)}h ${m%60}m`
  return `${m}m`
}
export function formatCompactReset(at: number | null | undefined, now: number, usedPercent = 100) {
  const full = formatResetCountdown(at, now, usedPercent)
  if (!full || full === 'soon' || full === '<1m') return full
  return full.replace(/\s+/g, '')
}
export function formatQuotaPlan(plan: string | null | undefined) {
  const raw = (plan ?? '').trim()
  if (!raw) return ''
  const lower = raw.toLowerCase()
  if (lower === 'individual') return 'Indiv'
  if (lower === 'ai ultra') return 'Ultra'
  if (lower === 'ai pro') return 'Pro'
  return raw[0].toUpperCase() + raw.slice(1)
}
export function formatQuotaCredits(credits: QuotaCredits | null | undefined) {
  if (!credits) return ''
  if (credits.unlimited) return '∞ cr'
  if (credits.balance) {
    const n = Number(credits.balance)
    if (Number.isFinite(n) && n > 0) {
      if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M cr`
      if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k cr`
      return `${Number(n.toFixed(n < 10 ? 2 : 0))} cr`
    }
  }
  return ''
}
export function formatQuotaMeta(q: BackendQuota) {
  const parts: string[] = []
  const plan = formatQuotaPlan(q.plan)
  if (plan) parts.push(plan)
  const credits = formatQuotaCredits(q.credits)
  if (credits) parts.push(credits)
  if (q.method === 'rollout_cache') parts.push('cached')
  else if (q.status && q.status !== 'ok') parts.push(q.status)
  if (q.source && q.source !== 'local') parts.push(q.source)
  return parts.join(' · ')
}
export function compactQuotaLabel(backend: string, group: string | null | undefined, label: string) {
  const b = backend.toLowerCase()
  const gRaw = (group ?? '').trim()
  const gLower = gRaw.toLowerCase()
  const lRaw = label.trim()
  const lLower = lRaw.toLowerCase()

  let shortWindow = lRaw
  if (lLower.includes('five hour') || lLower === '5h' || lLower === '5h session') shortWindow = '5h'
  else if (lLower.includes('weekly') || lLower === '7d' || lLower.includes('seven day')) shortWindow = '7d'
  else if (lLower === 'premium interactions') shortWindow = 'Premium'
  else if (lLower === 'completions') shortWindow = 'Compl'
  else if (lLower === 'chat') shortWindow = 'Chat'
  else if (lLower.endsWith(' · weekly')) shortWindow = lRaw.slice(0, -' · weekly'.length) + ' 7d'

  let shortGroup = ''
  if (gRaw && gLower !== b && !(b === 'tcodex' && gLower === 'codex')) {
    if (gLower.includes('gemini')) shortGroup = 'Gem'
    else if (gLower.includes('claude') && gLower.includes('gpt')) shortGroup = 'C/GPT'
    else if (gLower.includes('claude')) shortGroup = 'Claude'
    else if (gLower.includes('argon')) shortGroup = 'Argon'
    else shortGroup = gRaw.length > 8 ? gRaw.slice(0, 7) + '…' : gRaw
  }

  if (shortGroup) return `${shortGroup} ${shortWindow}`
  if (shortWindow === '7d') return 'Weekly'
  return shortWindow
}
export function highestQuotaPressure(snapshot: BackendQuotaSnapshot | null) { return Math.max(0,...(snapshot?.backends.flatMap(b=>b.windows.map(w=>w.used_percent)) ?? [])) }
export function filterRowsAndTotals(rows: ModelUsageRow[], selectedBackend: string | null) {
  const filtered = selectedBackend ? rows.filter(r=>r.backend===selectedBackend) : rows
  const totals = filtered.reduce((t,r)=>({input_tokens:t.input_tokens+r.input_tokens,output_tokens:t.output_tokens+r.output_tokens,cached_tokens:t.cached_tokens+r.cached_tokens,total_tokens:t.total_tokens+r.total_tokens,requests:t.requests+r.requests}),{input_tokens:0,output_tokens:0,cached_tokens:0,total_tokens:0,requests:0})
  return {rows:filtered,totals}
}
export function summarizeBackends(rows: ModelUsageRow[]) {
  const all = filterRowsAndTotals(rows,null).totals.total_tokens
  return [...new Set(rows.map(r=>r.backend))].map(backend=>{
    const subset=filterRowsAndTotals(rows,backend)
    return {backend,...subset.totals,modelCount:new Set(subset.rows.map(r=>r.model)).size,sharePct:all?subset.totals.total_tokens/all*100:0}
  }).sort((a,b)=>b.total_tokens-a.total_tokens || a.backend.localeCompare(b.backend))
}
export function groupRowsByBackend(rows: ModelUsageRow[]) { return summarizeBackends(rows).map(b=>({...b,rows:rows.filter(r=>r.backend===b.backend).sort((a,c)=>c.total_tokens-a.total_tokens)})) }
export function buildHeatmapDays(history: ModelUsageDay[], fallbackEndKey?: string, selectedBackend: string | null = null): ModelUsageDay[] {
  const map=new Map(history.map(d=>[d.date,selectedBackend?d.by_backend?.[selectedBackend]??0:d.total_tokens]))
  const end=history.at(-1)?.date ?? fallbackEndKey
  const base=end?new Date(end+'T00:00:00'):new Date()
  return Array.from({length:84},(_,i)=>{const d=new Date(base);d.setDate(base.getDate()-83+i);const date=`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;return {date,total_tokens:map.get(date)??0}})
}
