// Read a local metrics stream without printing authors, drafts or raw events.
import { createInterface } from 'node:readline'
import { stdin } from 'node:process'

const days = new Map()
for await (const line of createInterface({ input: stdin })) {
  let row
  try { row = JSON.parse(line) } catch { continue }
  if (!Number.isSafeInteger(row?.ts) || row.ts < 0 || row.ts > 8640000000000) continue
  const sample = row.kind === 'auto_digest' && Number.isSafeInteger(row.est_tokens) && row.est_tokens > 0
  const review = row.author?.startsWith?.('auto_digest:') && ['approve', 'edit_then_approve', 'reject', 'blacklist'].includes(row.kind)
  if (!sample && !review) continue
  const day = new Date(row.ts * 1000).toISOString().slice(0, 10)
  const data = days.get(day) ?? { day, samples: 0, est_tokens: 0, submitted: 0, reviewed: 0, approved: 0 }
  if (sample) {
    data.samples++
    data.est_tokens += row.est_tokens
    if (row.reason === 'submitted') data.submitted++
  }
  if (review) {
    data.reviewed++
    if (['approve', 'edit_then_approve'].includes(row.kind)) data.approved++
  }
  days.set(day, data)
}
for (const day of [...days.keys()].sort()) {
  const data = days.get(day)
  console.log(JSON.stringify({ ...data,
    mean_est_tokens: data.samples ? Math.round(data.est_tokens / data.samples) : null,
    approval_rate: data.reviewed ? data.approved / data.reviewed : null,
  }))
}
