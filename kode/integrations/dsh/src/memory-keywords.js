/**
 * Lightweight task/context extraction for DSH memory recall.
 * Strip peer-assignment envelopes without modifying the user's native input.
 */
import { createHash } from 'node:crypto'
import { memoryPreview } from './memory-prompt.js'
import { relayPattern } from './relay-pattern.js'

export const AUTO_RECALL_MIN_SCORE = 0.42
export const AUTO_RECALL_MAX_ITEMS = 3
const AUTO_RECALL_MIN_CONFIDENCE = 0.75
const AUTO_RECALL_BUDGET_BYTES = 780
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

const RELAY_TITLE = /^\[Kode message title:[ \t]*"([^\n]*)"\][ \t]*$/im
export function relayTitle(text) {
  return typeof text === 'string' ? RELAY_TITLE.exec(text)?.[1] : undefined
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
  const relay = /^Kode session message\s+/im.test(text)
  // Remove the relay footer before retaining the tail of long inputs. The
  // footer can span lines and contains a suggested subject and a reply UUID.
  text = text.replace(/<kode-memory-auto-recall>[\s\S]*?<\/kode-memory-auto-recall>/gi, '')
  if (relay) {
    text = text.replace(/\r\n/g, '\n').trimEnd()
    // Use the same body capture as message-pages. Older and line-wrapped
    // footers follow the three delimiters in the bridge's session_relay.
    const envelope = relayPattern.exec(text)
    if (envelope) text = envelope[4]
    else {
      const end = Math.max(...['If the peer asked for work, ', 'Reply using kode_sessions_send ', 'This is a reply: ']
        .map(marker => text.lastIndexOf('\n\n' + marker)))
      if (end >= 0) text = text.slice(0, end)
    }
    // Assignments put the task first and operational constraints last.
    text = text.split(/^\s*(?:#{1,4}\s*)?(?:\*\*)?(?:硬约束|约束|交付要求|回报要求|限制条件|禁止事项|Constraints|Reporting)\s*[:：*\n]/im, 1)[0]
      .replace(/(?:请?用\s*`?kode_sessions_send|idempotency_key|不打印.{0,12}密钥|不动其[他它]会话).*$/gim, '')
      .replace(/\bkode_sessions_send\b/gi, '')
  }
  // Save the subject before generic bracket-line cleanup. Check the body
  // separately so a titled acknowledgement still cannot trigger a lookup.
  const title = relayTitle(text)
  if (title) text = text.replace(RELAY_TITLE, '')
  let clean = text.length > 8192 ? text.slice(0, 4096) + ' ' + text.slice(-4096) : text
  for (const pattern of TEMPLATE_NOISE) clean = clean.replace(pattern, ' ')
  if (!hasTask(clean)) return undefined
  if (title) clean = title + ' ' + clean
  const terms = new Set()
  for (const [raw] of clean.matchAll(TERM)) {
    const term = raw.toLowerCase().replace(/^(?:请帮我|请问|请在|请把|请将|请|帮我)/u, '').replace(/[.+-]+$/, '')
    if (term.length >= 2 && !STOPWORDS.has(term)) terms.add(term)
  }
  // Reserve the tail for the actual error/question after a pasted preamble.
  const words = [...terms]
  if (words.length > maxTerms) words.splice(relay || title ? maxTerms : Math.floor(maxTerms / 3), words.length - maxTerms)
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

// Long relays often share repository names, tool names and release instructions.
// Require an independent topic match before spending the injection budget.
const RELAY_NOISE = new Set([
  'kode', 'palm', 'tools', 'app', 'users', 'projects', 'github', 'main', 'git', 'fetch',
  'branch', 'commit', 'push', 'status', 'complete', 'progress',
  'sessions', 'send', 'agent', 'feat', 'bug', 'fix', 'test', 'tests', 'merge',
  'plan', 'architecture', 'design', 'role',
  'sending', 'request', 'response', 'analysis', 'workflow', 'target', 'private', 'public',
  'remote', 'server', 'only', 'shared',
  'run', 'file', 'data', 'debug', 'head', 'cargo', 'json', 'src', 'crates', 'code', 'default',
  '这是', '不是', '没有', '已经', '直接', '一个', '然后', '需要', '必须', '明确', '不要',
  '用户', '本轮', '指令', '执行', '方案', '当前', '项目', '测试', '检查', '工作', '问题',
  '任务', '代码', '分析', '修复', '优化', '要求', '基础', '分支', '提交', '合入',
])
// Canonicalize translated terms once. A Han pair and its translation are
// one piece of evidence, even when multiple fields repeat them.
const RELAY_ALIASES = new Map([
  ['召回', 'recall'], ['检索', 'search'], ['审批', 'review'], ['审核', 'review'],
  ['记忆', 'memory'], ['钩子', 'hook'], ['守门员', 'hook'], ['工作区', 'workspace'],
  ['作用域', 'scope'], ['性能', 'performance'], ['内存', 'heap'], ['缓存', 'cache'],
  ['终端', 'terminal'], ['打包', 'package'], ['部署', 'deploy'], ['升级', 'upgrade'],
  ['同步', 'sync'], ['发布', 'release'], ['构建', 'build'], ['语音', 'voice'],
])
const PLATFORM_TERMS = new Set(['ios', 'android', 'flutter', 'macos', 'windows', 'linux'])
function relayTopics(text) {
  const terms = new Set()
  for (const [word] of text.toLowerCase().matchAll(/[a-z][a-z0-9]+|\p{Script=Han}{2,}/gu)) {
    if (STOPWORDS.has(word) || RELAY_NOISE.has(word)) continue
    if (/^[a-z]/.test(word)) {
      terms.add(word)
      continue
    }
    const chars = [...word]
    for (let i = 1; i < chars.length; i++) {
      const pair = chars[i - 1] + chars[i]
      if (!STOPWORDS.has(pair) && !RELAY_NOISE.has(pair)) terms.add(RELAY_ALIASES.get(pair) ?? pair)
    }
    for (const [name, alias] of RELAY_ALIASES) {
      if (name.length > 2 && word.includes(name)) terms.add(alias)
    }
  }
  return terms
}

function relayEvidence(query, title) {
  const topics = relayTopics(query)
  const subject = relayTopics(query.split(' ').slice(0, 12).join(' '))
  const headline = relayTopics(title ?? '')
  const anchors = new Set([...RELAY_ALIASES.values()].filter(term => subject.has(term)))
  return hit => {
    const visible = relayTopics([hit.title, hit.snippet].join(' '))
    if (![...visible].some(term => topics.has(term))) return false
    const tags = relayTopics(Array.isArray(hit.tags) ? hit.tags.join(' ') : '')
    // An alias is supporting evidence, never a prerequisite. Platform names
    // alone should not drown out a more specific subject such as voice input.
    let weight = 0
    for (const term of topics) {
      if (!visible.has(term) && !tags.has(term)) continue
      // In a long assignment, incidental words from logs or operational
      // instructions carry less evidence than a match in the headline.
      if (headline.has(term)) weight += 1.5
      else if (anchors.size && PLATFORM_TERMS.has(term)) weight += 0.5
      else if (topics.size > 12 && headline.size) weight += 0.5
      else if (anchors.has(term)) weight += 1.5
      else weight += subject.has(term) ? 1 : 0.5
      if (weight >= 2 || topics.size === 1) return true
    }
    return false
  }
}

/** Silent, session-deduplicated recall injection for every DSH turn. */
export async function maybeAutoRecall({ execute, agent, signal, seen, query, currentPath, bootstrapIds, onReason, metrics = {}, relay = false, title }) {
  const skip = reason => { onReason?.(reason) }
  if (!query || !hasTask(query)) return skip('no_task')
  if (signal?.aborted) return skip('cancelled')
  if (!execute || !agent?.ctx?.tools || !seen) return skip('unavailable')
  const key = createHash('sha256').update(JSON.stringify([relay, title, currentPath ?? '', query.trim().toLowerCase()])).digest('hex')
  if (prompts.get(seen)?.has(key)) return skip('dedup_seen')
  const timeout = AbortSignal.timeout(1500)
  try {
    const recallSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
    const result = await execute(agent.ctx.tools, {
      callId: `memory-auto-recall:${Date.now()}`, name: 'memory_search',
      arguments: { query, top_k: relay ? 24 : 12, preload: true, ...(currentPath ? { current_path: currentPath } : {}) },
      agent, signal: recallSignal,
    })
    const text = result.content?.find(part => part.type === 'text')?.text
    if (timeout.aborted) return skip('timeout')
    if (recallSignal.aborted) return skip('cancelled')
    if (result.isError) return skip('tool_error')
    if (!text) return skip('invalid_response')
    const parsed = JSON.parse(text)
    const hits = Array.isArray(parsed?.hits) ? parsed.hits : Array.isArray(parsed) ? parsed : []
    if (!Array.isArray(parsed?.hits) && !Array.isArray(parsed)) return skip('invalid_response')
    metrics.candidates = hits.length
    if (Number.isSafeInteger(parsed.scopes_count) && parsed.scopes_count >= 0) metrics.scopes_count = parsed.scopes_count
    let block = OPEN, alreadyShown = false, inBootstrap = false
    const emitted = []
    const relevant = relay ? relayEvidence(query, title) : undefined
    let offTopic = false
    for (const hit of hits) {
      if (emitted.length >= AUTO_RECALL_MAX_ITEMS) break
      if (!hit || !['gotcha', 'invariant'].includes(hit.kind) || hit.auto_eligible === false) continue
      if (!Number.isFinite(hit.score) || hit.score < AUTO_RECALL_MIN_SCORE) continue
      if (!Number.isFinite(hit.confidence) || hit.confidence < AUTO_RECALL_MIN_CONFIDENCE) continue
      if (typeof hit.id !== 'string' || !/^[\w-]{1,64}$/.test(hit.id) || emitted.includes(hit.id)) continue
      if (relevant && !relevant(hit)) {
        offTopic = true
        continue
      }
      if (seen.has(hit.id)) {
        alreadyShown = true
        if (bootstrapIds?.has(hit.id)) inBootstrap = true
        continue
      }
      if (typeof hit.snippet !== 'string') continue
      const snippet = memoryPreview(hit.snippet).replaceAll('<', '\\u003c')
      if (!snippet) continue
      const line = `- [${hit.id}] ${snippet}\n`
      if (Buffer.byteLength(block + line + CLOSE) > AUTO_RECALL_BUDGET_BYTES) continue
      block += line
      emitted.push(hit.id)
    }
    // A snapshot that already covered every hit is a successful query. An
    // empty response or a failed call should be retried on a later turn.
    if (!emitted.length && !alreadyShown) return skip(offTopic ? 'filtered_topic' : hits.length ? 'filtered_threshold' : 'empty_hits')
    for (const id of emitted) seen.add(id)
    if (!prompts.has(seen)) prompts.set(seen, new Set())
    const successful = prompts.get(seen)
    successful.add(key)
    if (successful.size > 256) successful.delete(successful.values().next().value)
    if (!emitted.length) return skip(inBootstrap ? 'dedup_bootstrap' : 'dedup_seen')
    metrics.injected_count = emitted.length
    onReason?.('injected')
    return { type: 'text', text: block + CLOSE }
  } catch (error) {
    // An unavailable or malformed result must remain retryable.
    if (timeout.aborted || error?.name === 'TimeoutError') return skip('timeout')
    if (signal?.aborted) return skip('cancelled')
    return skip(error instanceof SyntaxError ? 'invalid_response' : 'tool_error')
  }
}
