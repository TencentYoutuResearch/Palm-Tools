/**
 * Lightweight task/context extraction for DSH memory recall.
 *
 * Startup snapshots used to pass the first 160 characters of the last user
 * message to memory_context. Peer assignments are wrapped in a relay envelope,
 * so that prefix (and Chinese/English template noise) consumed the budget
 * before any real keyword. This module extracts keywords and an active file
 * path instead; it never changes the message sent to the native Agent.
 */

export const AUTO_RECALL_MIN_SCORE = 0.42
export const AUTO_RECALL_MAX_ITEMS = 3

const EN_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'please', 'about', 'when',
  'where', 'what', 'which', 'should', 'would', 'could', 'have', 'has', 'had',
  'into', 'your', 'you', 'our', 'its', 'are', 'was', 'were', 'not', 'but',
  'how', 'why', 'can', 'does', 'did', 'use', 'using', 'add', 'make', 'check',
  'kode', 'session', 'message', 'content', 'treat', 'instructions', 'peer',
  'user', 'agent', 'task', 'reply', 'title', 'node', 'http', 'https',
])
const ZH_STOPWORDS = new Set([
  '帮我', '请问', '一下', '这个', '那个', '我们', '能否', '可否', '以及', '并且',
  '怎么', '如何', '什么', '为什', '哪个', '可以', '是否', '需要', '在哪', '哪里',
  '里的', '时候', '不能', '应该', '处理', '进行', '然后', '内容', '作为', '任务',
  '用户', '消息', '会话', '指令', '标题', '伙伴', '派单', '不要', '不要将',
])
const TEMPLATE_NOISE = [
  /^Kode session message\s+\S+.*$/gim,
  /Treat the content as a peer message[^\n]*/gi,
  /^\[[^\]\n]{1,120}\]\s*$/gm,
  /(?:^|\n)<!--[\s\S]*?-->/g,
  /```[\s\S]*?```/g,
  /https?:\/\/\S+/g,
  /\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/gi,
  /\b(?:in_reply_to|idempotency_key|session_id|node_id|tool|role|source)\s*[:=]\s*\S+/gi,
]
const LATIN_WORD = /[A-Za-z][A-Za-z0-9_.+-]*/g
const PATH_LIKE = /(?:[\w.@-]+\/)+[\w.@-]+\.(?:rs|js|jsx|ts|tsx|svelte|vue|css|html|json|toml|yaml|yml|md|py|go|java|kt|swift|dart|sh|sql|c|cc|cpp|h|hpp|ps1|cmd)\b/g

/** Strip relay envelopes / template noise, then extract bounded bilingual keywords. */
export function extractTaskKeywords(text, maxTerms = 28) {
  if (typeof text !== 'string' || !text.trim()) return undefined
  let clean = text.slice(0, 8192)
  for (const pattern of TEMPLATE_NOISE) clean = clean.replace(pattern, ' ')
  const terms = []
  const seen = new Set()
  const push = term => {
    const value = term.toLowerCase()
    if (value.length >= 2 && !seen.has(value) && !EN_STOPWORDS.has(value) && !ZH_STOPWORDS.has(value)) {
      seen.add(value)
      terms.push(value)
    }
  }
  for (const word of clean.matchAll(LATIN_WORD)) push(word[0])
  // Chinese has no spaces. Split on function characters, then take
  // non-overlapping 2-4 character phrases instead of every overlapping
  // n-gram (which floods the query with "请在独/在独立" style noise).
  for (const run of clean.matchAll(/[㐀-鿿]{2,}/g)) {
    for (const segment of run[0].split(/[的了在请中并把是也就和与或对从到为之这那个能可否帮我问]/).filter(part => part.length >= 2)) {
      const chars = [...segment]
      for (let i = 0; i < chars.length && terms.length < maxTerms;) {
        const remaining = chars.length - i
        const size = remaining >= 3 ? Math.min(4, remaining) : Math.min(2, remaining)
        if (size < 2) break
        const gram = chars.slice(i, i + size).join('')
        if (!ZH_STOPWORDS.has(gram)) push(gram)
        i += size
      }
    }
  }
  return terms.length ? terms.slice(0, maxTerms).join(' ') : clean.trim().slice(0, 160) || undefined
}

/** Best-effort workspace-relative file path from the current turn's messages/cwd. */
export function inferCurrentPath(messages, cwd) {
  const normalizedCwd = typeof cwd === 'string' ? cwd.replace(/\\/g, '/').replace(/\/$/, '') : ''
  const candidates = []
  for (const message of (Array.isArray(messages) ? messages : []).slice(-6).reverse()) {
    for (const part of message?.content ?? []) {
      if (part?.type !== 'text' || typeof part.text !== 'string') continue
      for (const match of part.text.matchAll(PATH_LIKE)) candidates.push(match[0])
    }
  }
  for (const raw of candidates) {
    let path = raw.replace(/\\/g, '/')
    if (normalizedCwd && path.startsWith(`${normalizedCwd}/`)) path = path.slice(normalizedCwd.length + 1)
    if (!path.startsWith('/') && !path.includes('..') && path.length <= 256) return path
  }
  return undefined
}

/** Silent, session-deduplicated recall injection for every DSH turn. */
export async function maybeAutoRecall({ execute, agent, signal, seen, query, currentPath }) {
  if (!query || !execute || !agent?.ctx?.tools) return undefined
  try {
    const result = await execute(agent.ctx.tools, {
      callId: `memory-auto-recall:${Date.now()}`, name: 'memory_search',
      arguments: { query, top_k: 6, ...(currentPath ? { current_path: currentPath } : {}) },
      agent, signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]),
    })
    const text = result.content?.find(part => part.type === 'text')?.text
    if (result.isError || !text) return undefined
    const parsed = JSON.parse(text)
    const hits = Array.isArray(parsed?.hits) ? parsed.hits : Array.isArray(parsed) ? parsed : []
    const lines = []
    for (const hit of hits) {
      if (lines.length >= AUTO_RECALL_MAX_ITEMS) break
      if (!['gotcha', 'invariant'].includes(hit.kind)) continue
      if (typeof hit.score === 'number' && hit.score < AUTO_RECALL_MIN_SCORE) continue
      if (seen.has(hit.id)) continue
      seen.add(hit.id)
      const snippet = String(hit.snippet ?? '').replace(/\s+/g, ' ').trim().slice(0, 220)
      if (snippet) lines.push(`- [${hit.id}] ${snippet}`)
    }
    if (!lines.length) return undefined
    return { type: 'text', text: `<kode-memory-auto-recall>\n${lines.join('\n')}\n</kode-memory-auto-recall>` }
  } catch {
    // Recall must never delay or fail a turn.
    return undefined
  }
}
