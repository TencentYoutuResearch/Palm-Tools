/** Read one DSH conversation without resuming its Agent or publishing the directory. */
import { sessionInspector } from './empty-session.js'
import { historyEditProjection } from './history-edit.js'

const MAX_TRANSCRIPT_BYTES = 48_000
const MIN_USER_BUDGET = 16_000

function messageText(event) {
  const user = event.type === 'user/message'
  if (!user && event.type !== 'assistant/message') return ''
  const message = user ? event.data : event.data?.message
  if (!Array.isArray(message?.content)) return ''
  if (user && message.source?.kind && !['user', 'human'].includes(message.source.kind)) return ''
  if (user && message.id?.startsWith('kode-handoff-')) return ''
  return message.content.filter(part => part.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n').trim()
}

function utf8Tail(text, budget) {
  let offset = Math.max(0, text.length - budget)
  if (offset > 0 && text.charCodeAt(offset) >= 0xdc00 && text.charCodeAt(offset) <= 0xdfff) offset++
  const tail = Buffer.from(text.slice(offset))
  let start = Math.max(0, tail.length - budget)
  while (start < tail.length && (tail[start] & 0xc0) === 0x80) start++
  return { text: tail.subarray(start).toString('utf8'), bytes: tail.length - start, truncated: start > 0 || offset > 0 }
}

function recentTranscript(events) {
  const { ranges } = events.reduce(historyEditProjection.apply, historyEditProjection.init())
  const latestUser = events.findLast(event => event.type === 'user/message'
    && !ranges.some(range => event.seq >= range.from && event.seq <= range.through) && messageText(event))
  const reserved = latestUser ? Math.min(MIN_USER_BUDGET, Buffer.byteLength(messageText(latestUser)) + 8) : 0
  const messages = []
  let range = ranges.length - 1
  let remaining = MAX_TRANSCRIPT_BYTES
  let truncated = false
  let keepLatestUser = Boolean(latestUser)
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    while (range >= 0 && event.seq < ranges[range].from) range--
    if (range >= 0 && event.seq <= ranges[range].through) continue
    const text = messageText(event)
    if (!text) continue
    if (event === latestUser) keepLatestUser = false
    const label = event.type === 'user/message' ? 'USER: ' : 'ASSISTANT: '
    const overhead = label.length + (messages.length ? 2 : 0)
    const available = remaining - overhead - (keepLatestUser ? reserved : 0)
    if (available <= 0) {
      truncated = true
      if (!keepLatestUser) break
      continue
    }
    const tail = utf8Tail(text, available)
    truncated ||= tail.truncated
    if (tail.bytes) {
      messages.push(label + tail.text)
      remaining -= overhead + tail.bytes
    }
    if (tail.truncated && !keepLatestUser) break
  }
  return { transcript: messages.reverse().join('\n\n'), truncated }
}

export async function readHandoffHistory(ctx, controller, row) {
  const live = ctx.get('sessions')?.get(row.sessionId) ?? ctx.agents.get(row.sessionId)?.session
  const source = live ? { header: live.header, events: live.snapshotEvents() }
    : await sessionInspector(controller, ctx.get('sessionQuery'))?.(row.sessionId, undefined, { priority: true })
  if (!Array.isArray(source?.events)) throw new Error('无法读取源会话历史。')
  const history = recentTranscript(source.events)
  if (!history.transcript) throw new Error('源会话没有可迁移的文字记录。')
  return {
    cwd: source.header?.cwd ?? row.cwd,
    title: Array.from(row.projections?.values?.title ?? row.title ?? '共享会话').slice(0, 120).join(''),
    ...history,
  }
}
