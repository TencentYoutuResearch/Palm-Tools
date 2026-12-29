/**
 * Streams a 伙伴's answer to a WeCom mention instead of one late push.
 *
 * A mention to a connector-owned bot is acknowledged at once with a stream
 * reply on the incoming frame. The turn that takes the mention in (a trusted
 * watch notice bound to one input and turn) is linked to that stream: the assistant text refreshes the
 * stream while it is generated and the turn's last words finish it. A
 * wecom_message_send from the linked session to the same chat finishes it
 * instead. WeCom only keeps a stream open for a few minutes, so a slow run
 * closes it with a note and its answer goes out later as an ordinary message.
 * A 伙伴 whose outbound messages are drafts streams nothing: its answer
 * becomes a draft for the user to confirm.
 */
import { randomUUID } from 'node:crypto'
import { BlockAssembler } from '@deepseek-ai/dsh-llm'

const ACK = '收到，正在处理…'
const WORKING = '\n\n> ⏳ 处理中…'
const DRAFT_NOTE = '收到，回复整理好后需要管理员确认，确认后会发给你。'
// WeCom caps stream content at 20480 bytes and a pushed markdown at 4096.
const STREAM_BYTES = 20000
const SEND_CHARS = 4000
const textOf = content => typeof content === 'string' ? content : (content ?? []).filter(part => part?.type === 'text').map(part => part.text).join('\n')

function clipBytes(text) {
  const buffer = Buffer.from(text)
  if (buffer.length <= STREAM_BYTES) return text
  return buffer.subarray(0, STREAM_BYTES).toString('utf8').replace(/�$/, '') + '\n\n…（内容过长，已截断）'
}

/** The last words of a turn: its latest assistant message with text. */
function finalText(session, turn) {
  const events = session?.snapshotEvents?.() ?? []
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (event.type === 'turn/start' && event.data?.turn === turn) break
    if (event.type !== 'assistant/message' || event.data?.turn !== turn) continue
    const text = textOf(event.data.message?.content).trim()
    if (text) return text
  }
  return ''
}

export class WeComReplyStreams {
  constructor({ now = Date.now, windowMs = 5 * 60_000, keepMs = 60 * 60_000, throttleMs = 800, sweepMs = 15_000, logger } = {}) {
    Object.assign(this, { now, windowMs, keepMs, throttleMs, sweepMs, logger })
    this.records = new Set()
    this.turns = new Map()
    this.sweeper = null
  }

  /** Acknowledge a mention on its own frame; null when the connection cannot stream. */
  open(connection, frame, { bot_id, chat_id, msg_id }) {
    if (typeof connection?.replyStream !== 'function' || !frame?.headers?.req_id) return null
    const record = {
      connection, frame, streamId: `stream_${randomUUID()}`, botId: bot_id, chatId: chat_id, msgId: msg_id,
      openedAt: this.now(), agentId: null, draft: null, text: '', working: false, sent: '', pushedAt: 0, timer: null, live: true,
    }
    this.records.add(record)
    this.push(record, ACK)
    if (!this.sweeper) {
      this.sweeper = setInterval(() => this.sweep(), this.sweepMs)
      this.sweeper.unref?.()
    }
    return record
  }

  // Read only the bridge-generated header on a watch principal, never quoted
  // content in a desktop prompt, peer reply or WeCom message body.
  bindInput(agentId, notice, inputId) {
    if (!inputId || !notice.source?.session_id?.startsWith('kode:notice:watch:') || notice.in_reply_to) return
    const header = /^\[WeCom reply\] (.+)\n/.exec(notice.content)
    if (!header) return
    let route
    try { route = JSON.parse(header[1]) } catch { return }
    if (!route?.msg_id || !route.chat_id || !route.bot_id) return
    const record = [...this.records].find(row => !row.inputId && row.msgId === route.msg_id && row.chatId === route.chat_id && row.botId === route.bot_id)
    if (record) Object.assign(record, { inputId, agentId })
  }

  // A tool may await permissions, media or bot resolution across a turn boundary.
  sendGuard(agentId) {
    const state = this.turns.get(agentId)
    return () => {
      if (state?.mixed || state !== this.turns.get(agentId)) throw new Error('Cannot send a WeCom reply from a mixed or superseded turn')
    }
  }

  active(agentId) {
    const state = this.turns.get(agentId)
    if (state?.ready && !state.mixed && this.records.has(state.record)) return state.record
  }

  progress(record, text, { working = false } = {}) {
    if (!this.records.has(record) || record.draft) return
    if (text?.trim()) record.text = text
    record.working = working
    this.schedule(record)
  }

  async complete(record, text, fallback) {
    if (!this.records.has(record)) return
    const answer = text?.trim() ? text : record.text.trim() ? record.text : ''
    if (record.draft && answer) {
      await record.draft(record.chatId, answer)
      return this.deliver(record, DRAFT_NOTE)
    }
    return this.deliver(record, answer || fallback)
  }

  async answer(agentId, botId, chatId, content) {
    const record = this.active(agentId)
    if (!record || record.botId !== botId || record.chatId !== chatId) return false
    await this.deliver(record, content)
    return true
  }

  async drafted(agentId, chatId) {
    const record = this.active(agentId)
    if (record && record.chatId === chatId) await this.deliver(record, DRAFT_NOTE)
  }

  async deliver(record, text) {
    if (!this.records.delete(record)) return
    clearTimeout(record.timer)
    if (record.live) {
      record.live = false
      try {
        await record.connection.replyStream(record.frame, record.streamId, clipBytes(text), true)
        return
      } catch (error) {
        this.logger?.warn?.('WeCom stream reply failed, sending instead: %s', error.message)
      }
    }
    const content = text.length > SEND_CHARS ? `${text.slice(0, SEND_CHARS)}\n\n…（内容过长，已截断）` : text
    await record.connection.send(record.chatId, content)
  }

  schedule(record) {
    if (record.timer || !record.live) return
    record.timer = setTimeout(() => {
      record.timer = null
      if (!record.live) return
      const content = record.text ? clipBytes(record.text + (record.working ? WORKING : '')) : ACK
      if (content !== record.sent) this.push(record, content)
    }, Math.max(0, record.pushedAt + this.throttleMs - this.now()))
    record.timer.unref?.()
  }

  push(record, content) {
    record.sent = content
    record.pushedAt = this.now()
    // A lost refresh is superseded by the next one; finishing retries the stream.
    Promise.resolve().then(() => record.connection.replyStream(record.frame, record.streamId, content, false)).catch(() => {})
  }

  /** Close streams WeCom is about to expire; forget answers that never came. */
  sweep() {
    const now = this.now()
    for (const record of this.records) {
      if (record.live && now - record.openedAt >= this.windowMs) {
        record.live = false
        clearTimeout(record.timer)
        // No 伙伴 claimed the mention: say so instead of promising an answer
        // from a queue that has no consumer (the run never started).
        const note = record.claimed ? '内容还在生成，完成后会单独发给你。' : '已收到，但暂时没有伙伴接手；请检查机器人的关注任务或主对话绑定。'
        const content = record.text && !record.draft ? `${record.text}\n\n> ${note}` : note
        Promise.resolve().then(() => record.connection.replyStream(record.frame, record.streamId, clipBytes(content), true)).catch(() => {})
      }
      if (now - record.openedAt >= this.keepMs) this.records.delete(record)
    }
    if (!this.records.size) this.stopSweeper()
  }

  stopSweeper() {
    clearInterval(this.sweeper)
    this.sweeper = null
  }

  stop() {
    this.stopSweeper()
    for (const record of this.records) clearTimeout(record.timer)
    this.records.clear()
    this.turns.clear()
  }
}

/**
 * Follow dsh sessions for the streams: a claimed run input links them, the
 * assistant stream refreshes them and the end of the turn finishes them.
 * `owner(agent)` resolves `{ bot, wecomBot }` for the session.
 */
export function installWeComReplyStreams(ctx, streams, { owner, draft, logger }) {
  const turns = streams.turns
  const warn = error => logger?.warn?.('WeCom reply failed: %s', error.message)
  const cancel = record => {
    if (record) void streams.deliver(record, '本轮有其他消息插入，已停止自动回复。').catch(warn)
  }
  const disposers = [
    ctx.on('agent/inbox/claimed', ({ agent, message, turn }) => {
      const state = turns.get(agent.id)
      if (!state || state.turn !== turn) return
      const record = message.id && [...streams.records].find(row => row.agentId === agent.id && row.inputId === message.id)
      // Claims can arrive together at step one or later as steering. Count
      // even non-mentions, including those claimed before the watch input.
      state.claims++
      if (state.claims > 1 && (record || state.record)) {
        state.mixed = true
        cancel(state.record)
        cancel(record)
        return
      }
      if (!record) return
      state.record = record
      record.claimed = true
      state.pending = Promise.resolve().then(() => owner(agent)).then(found => {
        if (state.mixed || !streams.records.has(record) || found?.wecomBot !== record.botId) return
        if (found.bot?.outbound === 'draft') record.draft = (chatId, content) => draft(agent, found.bot, chatId, content)
        state.ready = true
        if (state.early && !state.ended) streams.progress(record, state.early, { working: true })
      }).catch(warn)
    }, { global: true }),
    ctx.on('agent/assistant-stream', ({ agent, frame }) => {
      const state = turns.get(agent.id)
      if (!state?.record || state.mixed) return
      if (frame.type === 'start') {
        if (frame.turn === state.turn) state.step = { id: frame.attemptId, assembler: new BlockAssembler() }
        return
      }
      const step = state.step
      if (!step || step.id !== frame.attemptId) return
      if (frame.type === 'end') {
        state.step = null
        if (state.ready) streams.progress(state.record, '', { working: true })
        return
      }
      if (frame.type !== 'chunk') return
      try { step.assembler.push(frame.chunk) } catch { return }
      const text = textOf(step.assembler.blocks())
      if (state.ready) streams.progress(state.record, text)
      else if (text.trim()) state.early = text
    }, { global: true }),
    ctx.on('session/event', (session, event) => {
      const state = turns.get(session.id)
      const turn = event.data?.turn
      if (event.type === 'turn/start' && Number.isInteger(turn)) {
        if (state) { state.mixed = true; cancel(state.record) }
        turns.set(session.id, { turn, claims: 0 })
        return
      }
      if (event.type !== 'turn/end' || !state || state.turn !== turn) return
      turns.delete(session.id)
      if (!state.record || state.mixed) return
      state.ended = true
      const failed = event.data?.reason?.kind && event.data.reason.kind !== 'completed'
      const fallback = failed ? '这次没能处理完，请稍后再试一次。' : '处理完了，没有需要回复的文字。'
      const text = finalText(session, turn)
      void state.pending.then(() => {
        if (state.ready) return streams.complete(state.record, text, fallback)
      }).catch(warn)
    }),
  ]
  return () => { for (const dispose of disposers) dispose?.() }
}
