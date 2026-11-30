import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { TimelineItem } from '../src/lib/device_timeline.ts'
import {
  buildTranscript,
  formatDuration,
  isLongRelayContent,
  isRelayEcho,
  normalizeMessageMarkdown,
  rankedActivities,
  toolActivity,
  toolOutputText,
  turnFoldTitle,
} from '../src/lib/device_transcript.ts'

function item(
  key: string,
  type: TimelineItem['type'],
  ts: number,
  payload: Record<string, any>,
): TimelineItem {
  return { key, type, ts, payload, pending: false }
}

const t = (key: string, params: Record<string, string | number> = {}) => {
  const templates: Record<string, string> = {
    'devices.transcript.completedIn': 'Completed in {duration}',
    'devices.transcript.toolCallOne': '{count} tool call',
    'devices.transcript.toolCalls': '{count} tool calls',
    'devices.transcript.messageOne': '{count} message',
    'devices.transcript.messages': '{count} messages',
  }
  return (templates[key] ?? key).replace(/\{(\w+)\}/g, (_, name) => String(params[name] ?? ''))
}

test('a finished turn folds intermediate work and keeps the final reply', () => {
  const entries = buildTranscript([
    item('message-u', 'message', 0, { role: 'user', text: 'Go' }),
    item('tool_use-1', 'tool_use', 1000, { tool: 'Bash', input_summary: 'pnpm test', status: 'ok' }),
    item('message-a1', 'message', 2000, { role: 'assistant', text: 'Running tests' }),
    item('message-a2', 'message', 4000, { role: 'assistant', text: 'All green' }),
  ], { running: false })

  assert.deepEqual(entries.map((entry) => entry.kind), ['item', 'fold', 'item'])
  const fold = entries[1]
  assert.equal(fold.kind, 'fold')
  if (fold.kind !== 'fold') return
  assert.equal(fold.durationMs, 4000)
  assert.equal(fold.toolCount, 1)
  assert.equal(fold.messageCount, 1)
  assert.deepEqual(fold.children.map((entry) => entry.kind), ['group', 'item'])
  const final = entries[2]
  assert.equal(final.kind, 'item')
  if (final.kind === 'item') {
    assert.equal(final.item.key, 'message-a2')
    assert.equal(final.turnDurationMs, undefined)
  }
})

test('a running turn keeps its tool group live and appends the clock row', () => {
  const entries = buildTranscript([
    item('message-u', 'message', 0, { role: 'user', text: 'Go' }),
    item('tool_use-1', 'tool_use', 1000, { tool: 'Read', input_summary: 'src/app.ts', status: 'running' }),
  ], { running: true })

  assert.deepEqual(entries.map((entry) => entry.kind), ['item', 'group', 'running'])
  const group = entries[1]
  assert.equal(group.kind, 'group')
  if (group.kind === 'group') {
    assert.equal(group.live, true)
    assert.equal(group.items[0].key, 'tool_use-1')
  }
  const running = entries[2]
  assert.equal(running.kind, 'running')
  if (running.kind === 'running') assert.equal(running.startTs, 0)
})

test('relay messages start turns and hidden echoes never reach the transcript', () => {
  const relay = item('message-relay', 'message', 0, {
    role: 'user',
    text: 'incoming envelope',
    relay: { from_session: 'kode:claude:u1', content: 'hello' },
  })
  const echo = item('message-echo', 'message', 1000, { role: 'assistant', text: 'incoming envelope' })
  const reply = item('message-reply', 'message', 3000, { role: 'assistant', text: 'Got it' })
  const entries = buildTranscript([relay, echo, reply], {
    running: false,
    hiddenKeys: new Set([echo.key]),
  })

  assert.deepEqual(entries.map((entry) => entry.key), ['message-relay', 'message-reply'])
  const final = entries[1]
  assert.equal(final.kind, 'item')
  if (final.kind === 'item') assert.equal(final.turnDurationMs, 3000)
  assert.equal(isRelayEcho('incoming envelope', ['incoming envelope']), true)
  assert.equal(isRelayEcho('Agent: incoming envelope', ['incoming envelope']), true)
  assert.equal(isRelayEcho('Different reply', ['incoming envelope']), false)
})

test('questions and plans stay pinned while tool work folds', () => {
  const entries = buildTranscript([
    item('message-u', 'message', 0, { role: 'user', text: 'Go' }),
    item('tool_use-1', 'tool_use', 1000, { tool: 'Bash', status: 'ok' }),
    item('ask-1', 'ask_user_question', 2000, { question_id: 'q', question: 'Which?', options: [] }),
    item('plan-1', 'plan_proposed', 3000, { plan_id: 'p', plan_md: '## Plan' }),
    item('message-a', 'message', 4000, { role: 'assistant', text: 'Done' }),
  ], { running: false })

  assert.deepEqual(entries.map((entry) => entry.kind), ['item', 'fold', 'item', 'item', 'item'])
  assert.deepEqual(
    entries.filter((entry) => entry.kind === 'item').map((entry) => entry.key),
    ['message-u', 'ask-1', 'plan-1', 'message-a'],
  )
})

test('tool activity mirrors mobile categories', () => {
  assert.equal(toolActivity('Read'), 'read')
  assert.equal(toolActivity('read_file'), 'read')
  assert.equal(toolActivity('Grep'), 'search')
  assert.equal(toolActivity('mcp__srv__codebase_search'), 'search')
  assert.equal(toolActivity('apply_patch'), 'edit')
  assert.equal(toolActivity('write_file'), 'write')
  assert.equal(toolActivity('Bash'), 'commands')
  assert.equal(toolActivity('pwsh'), 'commands')
  assert.equal(toolActivity('web_search'), 'webSearch')
  assert.equal(toolActivity('WebFetch'), 'webFetch')
  assert.equal(toolActivity('task'), 'subagents')
  assert.equal(toolActivity('update_plan'), 'plan')
  assert.equal(toolActivity('askuserquestion'), 'questions')
  assert.equal(toolActivity('mystery'), 'tools')
})

test('ranked activities order by count and keep first-seen ties', () => {
  const ranked = rankedActivities([
    item('tool_use-1', 'tool_use', 1, { tool: 'Bash' }),
    item('tool_use-2', 'tool_use', 2, { tool: 'Read' }),
    item('tool_use-3', 'tool_use', 3, { tool: 'Bash' }),
  ])
  assert.deepEqual(ranked, ['commands', 'read'])
})

test('duration and fold titles match mobile wording', () => {
  assert.equal(formatDuration(999), '<1s')
  assert.equal(formatDuration(1000), '1s')
  assert.equal(formatDuration(65_000), '1m 5s')
  assert.equal(formatDuration(3_665_000), '1h 1m')
  assert.equal(
    turnFoldTitle({ kind: 'fold', key: 'f', children: [], durationMs: 65_000, toolCount: 5, messageCount: 2 }, t),
    'Completed in 1m 5s · 5 tool calls · 2 messages',
  )
  assert.equal(
    turnFoldTitle({ kind: 'fold', key: 'f', children: [], durationMs: 12_000, toolCount: 1, messageCount: 0 }, t),
    'Completed in 12s · 1 tool call',
  )
})

test('Codex transport sentinels are normalised outside fences', () => {
  assert.equal(
    normalizeMessageMarkdown('>>>> APPROVAL REQUEST START\nbody\n>>>> APPROVAL REQUEST END'),
    '**APPROVAL REQUEST START**\nbody\n**APPROVAL REQUEST END**',
  )
  assert.equal(
    normalizeMessageMarkdown('```\n>>>> TRANSCRIPT DELTA START\n```'),
    '```\n>>>> TRANSCRIPT DELTA START\n```',
  )
  assert.equal(normalizeMessageMarkdown('>> ordinary quote'), '>> ordinary quote')
})

test('relay content helpers match the mobile thresholds', () => {
  assert.equal(isLongRelayContent('x'.repeat(180)), false)
  assert.equal(isLongRelayContent('x'.repeat(181)), true)
  assert.equal(isLongRelayContent('a\nb\nc'), false)
  assert.equal(isLongRelayContent('a\nb\nc\nd'), true)
})

test('tool output prefers preview and falls back to structured fields', () => {
  assert.equal(toolOutputText({ output_preview: 'done' }), 'done')
  assert.equal(toolOutputText({ output_preview: { ok: true } }), '{\n  "ok": true\n}')
  assert.equal(toolOutputText({ input: 'ls', output: 'a\nb' }), 'ls\n\na\nb')
  assert.equal(toolOutputText({}), '')
})
