/**
 * Lightweight task/context extraction for DSH memory recall.
 * Strip peer-assignment envelopes without modifying the user's native input.
 */
import { createHash } from 'node:crypto'

export const AUTO_RECALL_MIN_SCORE = 0.42
export const AUTO_RECALL_MAX_ITEMS = 3
const AUTO_RECALL_MIN_CONFIDENCE = 0.75
const AUTO_RECALL_BUDGET_BYTES = 900
const OPEN = '<kode-memory-auto-recall>\n'
const CLOSE = '</kode-memory-auto-recall>'

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'please', 'about', 'when',
  'where', 'what', 'which', 'should', 'would', 'could', 'have', 'has', 'had',
  'into', 'your', 'you', 'our', 'its', 'are', 'was', 'were', 'not', 'but',
  'how', 'why', 'can', 'does', 'did', 'use', 'using', 'add', 'make', 'check',
  '帮我', '请问', '一下', '这个', '那个', '我们', '能否', '可否', '以及', '并且',
  '怎么', '如何', '什么', '为什么', '哪个', '可以', '是否', '需要', '在哪', '哪里',
  '里的', '时候', '不能', '应该', '处理', '进行', '然后', '作为', '不要', '不要将',
])
const ACKNOWLEDGEMENTS = new Set([
  'ok', 'okay', 'yes', 'no', 'thanks', 'thankyou', 'gotit', 'sure', 'continue',
  'proceed', 'done', '好的', '好吧', '可以', '谢谢', '收到', '没问题', '了解', '确认',
  '同意', '都行', '明白', '继续', '继续吧', '请继续', '继续执行', '下一步',
])
function hasTask(text) {
  const compact = text.replace(/[^\p{L}\p{N}]/gu, '').toLowerCase()
  return /^..+/u.test(compact) && !ACKNOWLEDGEMENTS.has(compact)
}

const TEMPLATE_NOISE = [
  /^Kode session message\s+\S+.*$/gim,
  /Treat the content as a peer message[^\n]*/gi,
  /^\[[^\]\n]{1,120}\]\s*$/gm,
  /(?:^|\n)<!--[\s\S]*?-->/g,
  /https?:\/\/\S+/g,
  /\b[0-9a-f]{8}-[0-9a-f-]{27,}\b/gi,
  /\b(?:in_reply_to|idempotency_key|session_id|node_id|tool|role|source)\s*[:=]\s*\S+/gi,
]
const TERM = /[A-Za-z][A-Za-z0-9_.+-]*|\p{Script=Han}{2,}/gu
const PATH_LIKE = /(?<![\w.@~/-])(?:[a-z]:)?\/?(?:[\w.@~-]+\/)+[\w.@-]+\.(?:rs|js|jsx|ts|tsx|svelte|vue|css|html|json|toml|yaml|yml|md|py|go|java|kt|swift|dart|sh|sql|c|cc|cpp|h|hpp|ps1|cmd)\b/gi

/** Leave Han phrases intact for the Rust tokenizer. Splitting at individual
 * characters such as 中 or 能 loses terms like 命中率 and 功能. */
export function extractTaskKeywords(text, maxTerms = 28) {
  if (typeof text !== 'string' || !text.trim() || maxTerms < 1) return undefined
  let clean = text.length > 8192 ? text.slice(0, 4096) + ' ' + text.slice(-4096) : text
  for (const pattern of TEMPLATE_NOISE) clean = clean.replace(pattern, ' ')
  if (!hasTask(clean)) return undefined
  const terms = new Set()
  for (const [raw] of clean.matchAll(TERM)) {
    const term = raw.toLowerCase().replace(/^(?:请帮我|请问|请在|请把|请将|请|帮我)/u, '').replace(/[.+-]+$/, '')
    if (term.length >= 2 && !STOPWORDS.has(term)) terms.add(term)
  }
  // Reserve the tail for the actual error/question after a pasted preamble.
  const words = [...terms]
  if (words.length > maxTerms) words.splice(Math.floor(maxTerms / 3), words.length - maxTerms)
  const chars = [...words.join(' ')]
  if (chars.length > 320) chars.splice(106, chars.length - 319, ' ')
  const query = chars.join('').trim()
  return hasTask(query) ? query : undefined
}

/** Best-effort workspace-relative file path from the current turn. */
export function inferCurrentPath(messages, cwd) {
  const root = typeof cwd === 'string' ? cwd.replace(/\\/g, '/').replace(/\/$/, '') : ''
  for (const message of (Array.isArray(messages) ? messages : []).slice(-6).reverse()) {
    for (const part of message?.content ?? []) {
      if (part?.type !== 'text' || typeof part.text !== 'string') continue
      const text = part.text.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, ' ').replace(/\\/g, '/')
      for (const [raw] of text.matchAll(PATH_LIKE)) {
        let path = raw
        if (/^(?:[a-z]:)?\//i.test(raw)) {
          const windows = /^[a-z]:/i.test(raw)
          if (!root || !(windows ? raw.toLowerCase().startsWith(root.toLowerCase() + '/') : raw.startsWith(root + '/'))) continue
          path = raw.slice(root.length + 1)
        }
        path = path.replace(/^\.\//, '')
        if (path.length <= 256 && !path.split('/').some(p => !p || p === '..' || p === '.' || p === '~')) return path
      }
    }
  }
  return undefined
}

// The runtime owns one seen set per native thread. Discard its successful
// query keys with that set. No raw prompt or path is stored in the cache.
const prompts = new WeakMap()

/** Search and read results already sent to the native agent need no reminder. */
export function rememberToolHits(seen, name, result) {
  if (!seen || result.isError || !['memory_search', 'memory_read', 'memory_context', 'memory_list_recent'].includes(name)) return
  try {
    const parsed = JSON.parse(result.content.find(part => part.type === 'text')?.text)
    const hits = name === 'memory_read' ? [parsed.fact?.meta ?? parsed.meta] : parsed.hits ?? parsed
    for (const hit of hits) if (typeof hit?.id === 'string') seen.add(hit.id)
  } catch {
    // A legacy or non-JSON response is still forwarded unchanged.
  }
}

/** Silent, session-deduplicated recall injection for every DSH turn. */
export async function maybeAutoRecall({ execute, agent, signal, seen, query, currentPath, bootstrapIds, onReason }) {
  const skip = reason => { onReason?.(reason) }
  if (!query || !hasTask(query) || !execute || !agent?.ctx?.tools || !seen || signal?.aborted) return skip('disabled')
  const key = createHash('sha256').update(JSON.stringify([currentPath ?? '', query.trim().toLowerCase()])).digest('hex')
  if (prompts.get(seen)?.has(key)) return skip('dedup_seen')
  const timeout = AbortSignal.timeout(1500)
  try {
    const recallSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
    const result = await execute(agent.ctx.tools, {
      callId: `memory-auto-recall:${Date.now()}`, name: 'memory_search',
      arguments: { query, top_k: 12, preload: true, ...(currentPath ? { current_path: currentPath } : {}) },
      agent, signal: recallSignal,
    })
    const text = result.content?.find(part => part.type === 'text')?.text
    if (timeout.aborted) return skip('timeout')
    if (result.isError || !text || recallSignal.aborted) return skip('disabled')
    const parsed = JSON.parse(text)
    const hits = Array.isArray(parsed?.hits) ? parsed.hits : Array.isArray(parsed) ? parsed : []
    let block = OPEN, alreadyShown = false, inBootstrap = false
    const emitted = []
    for (const hit of hits) {
      if (emitted.length >= AUTO_RECALL_MAX_ITEMS) break
      if (!hit || !['gotcha', 'invariant'].includes(hit.kind) || hit.auto_eligible === false) continue
      if (!Number.isFinite(hit.score) || hit.score < AUTO_RECALL_MIN_SCORE) continue
      if (!Number.isFinite(hit.confidence) || hit.confidence < AUTO_RECALL_MIN_CONFIDENCE) continue
      if (typeof hit.id !== 'string' || !/^[\w-]{1,64}$/.test(hit.id) || emitted.includes(hit.id)) continue
      if (seen.has(hit.id)) {
        alreadyShown = true
        if (bootstrapIds?.has(hit.id)) inBootstrap = true
        continue
      }
      if (typeof hit.snippet !== 'string') continue
      const snippet = [...hit.snippet.replace(/\s+/g, ' ').trim()].slice(0, 220).join('').replaceAll('<', '\\u003c')
      if (!snippet) continue
      const line = `- [${hit.id}] ${snippet}\n`
      if (Buffer.byteLength(block + line + CLOSE) > AUTO_RECALL_BUDGET_BYTES) continue
      block += line
      emitted.push(hit.id)
    }
    // A snapshot that already covered every hit is a successful query. An
    // empty response or a failed call should be retried on a later turn.
    if (!emitted.length && !alreadyShown) return skip(hits.length ? 'filtered_threshold' : 'empty_hits')
    for (const id of emitted) seen.add(id)
    if (!prompts.has(seen)) prompts.set(seen, new Set())
    const successful = prompts.get(seen)
    successful.add(key)
    if (successful.size > 256) successful.delete(successful.values().next().value)
    if (!emitted.length) return skip(inBootstrap ? 'dedup_bootstrap' : 'dedup_seen')
    onReason?.('injected')
    return { type: 'text', text: block + CLOSE }
  } catch {
    // An unavailable or malformed result must remain retryable.
    return skip(timeout.aborted ? 'timeout' : 'disabled')
  }
}
