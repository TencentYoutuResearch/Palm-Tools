/**
 * Turn grouping and display helpers for the desktop Monitor transcript.
 *
 * This mirrors the mobile transcript model
 * (`apps/mobile/lib/src/ui/sessions/transcript_turns.dart`): a turn starts at
 * each user message, intermediate tool/task/assistant work folds behind one
 * "Completed in …" row once the turn ends, and a running turn keeps its steps
 * live plus a ticking "Working for …" row. Questions, plans and cross-session
 * cards are pinned and never folded.
 *
 * Everything here is pure so the relay poll (whole-window re-fetch every 2s)
 * cannot make the transcript drift.
 */

import type { TimelineItem } from './device_timeline'

export type TurnInput = TimelineItem & { hidden: boolean }

export type ItemEntry = {
  kind: 'item'
  key: string
  item: TurnInput
  /** Set on a turn's final reply when the turn ended without a fold row. */
  turnDurationMs?: number
}

/** Consecutive tool calls (and task updates) shown as one collapsible row. */
export type ToolGroupEntry = {
  kind: 'group'
  key: string
  items: TurnInput[]
  /** The turn is still running and this is its latest step. */
  live: boolean
}

/** A finished turn's intermediate work, folded behind one row. */
export type TurnFoldEntry = {
  kind: 'fold'
  key: string
  children: TranscriptEntry[]
  durationMs: number
  toolCount: number
  messageCount: number
}

/** "Working for …" at the end of the running turn. */
export type RunningEntry = { kind: 'running'; key: string; startTs: number }

export type TranscriptEntry = ItemEntry | ToolGroupEntry | TurnFoldEntry | RunningEntry

export function isUserMessage(item: TimelineItem | TurnInput): boolean {
  return item.type === 'message' && item.payload.role === 'user'
}

export function isAssistantMessage(item: TimelineItem | TurnInput): boolean {
  return item.type === 'message'
    && item.payload.role !== 'user'
    && !(item as TurnInput).hidden
}

export function isPlainTool(item: TimelineItem | TurnInput): boolean {
  return item.type === 'tool_use' && item.payload.relay_tool == null
}

export function isTask(item: TimelineItem | TurnInput): boolean {
  return item.type === 'task_create' || item.type === 'task_update'
}

export function isRunningTool(payload: Record<string, any>): boolean {
  const status = payload.status ?? 'running'
  return status === 'running' || status === 'pending' || status === 'in_progress'
}

export function isFailedTool(payload: Record<string, any>): boolean {
  return payload.status === 'error' || payload.status === 'failed'
}

export function buildTranscript(
  items: TimelineItem[],
  { running, hiddenKeys }: { running: boolean; hiddenKeys?: ReadonlySet<string> },
): TranscriptEntry[] {
  const inputs: TurnInput[] = items.map((item) => ({
    ...item,
    hidden: hiddenKeys?.has(item.key) ?? false,
  }))
  const entries: TranscriptEntry[] = []
  let start = 0
  while (start < inputs.length) {
    let end = start + 1
    while (end < inputs.length && !isUserMessage(inputs[end])) end++
    const hasStarter = isUserMessage(inputs[start])
    const bodyStart = hasStarter ? start + 1 : start
    if (hasStarter) entries.push({ kind: 'item', key: inputs[start].key, item: inputs[start] })
    const open = end >= inputs.length && running
    appendTurn(entries, inputs, bodyStart, end, open, start)
    start = end
  }
  return entries
}

function appendTurn(
  out: TranscriptEntry[],
  items: TurnInput[],
  from: number,
  to: number,
  open: boolean,
  starterIndex: number,
) {
  const startTs = items[starterIndex]?.ts ?? 0
  if (open) {
    out.push(...steps(items, from, to, { liveTail: true }))
    out.push({ kind: 'running', key: 'running', startTs })
    return
  }
  if (from >= to) return
  let finalReply = -1
  for (let index = to - 1; index >= from; index--) {
    if (isAssistantMessage(items[index])) {
      finalReply = index
      break
    }
  }
  const folded = new Set<number>()
  const pinned: number[] = []
  for (let index = from; index < to; index++) {
    if (index === finalReply || items[index].hidden) continue
    const item = items[index]
    if (isPlainTool(item) || isTask(item) || isAssistantMessage(item)) folded.add(index)
    else pinned.push(index)
  }
  let endTs = startTs
  for (let index = from; index < to; index++) endTs = Math.max(endTs, items[index].ts)
  const duration = endTs - startTs
  if (folded.size > 0) {
    const kept = [...folded]
    out.push({
      kind: 'fold',
      key: `fold-${items[from].key}`,
      children: steps(items, from, to, { only: folded }),
      durationMs: duration,
      toolCount: kept.filter((index) => isPlainTool(items[index])).length,
      messageCount: kept.filter((index) => isAssistantMessage(items[index])).length,
    })
  }
  for (const index of pinned) out.push({ kind: 'item', key: items[index].key, item: items[index] })
  if (finalReply >= 0) {
    out.push({
      kind: 'item',
      key: items[finalReply].key,
      item: items[finalReply],
      turnDurationMs: folded.size === 0 ? duration : undefined,
    })
  }
}

/** Steps in order with consecutive tools/tasks merged into groups. */
function steps(
  items: TurnInput[],
  from: number,
  to: number,
  { only, liveTail = false }: { only?: ReadonlySet<number>; liveTail?: boolean },
): TranscriptEntry[] {
  const out: TranscriptEntry[] = []
  let group: number[] = []
  const flush = (live: boolean) => {
    if (group.length === 0) return
    out.push({
      kind: 'group',
      key: `group-${items[group[0]].key}`,
      items: group.map((index) => items[index]),
      live,
    })
    group = []
  }
  for (let index = from; index < to; index++) {
    if (only && !only.has(index)) continue
    const item = items[index]
    if (item.hidden) continue
    if (isPlainTool(item) || isTask(item)) {
      group.push(index)
      continue
    }
    flush(false)
    out.push({ kind: 'item', key: item.key, item })
  }
  flush(liveTail)
  return out
}

export type ToolActivity =
  | 'read'
  | 'search'
  | 'edit'
  | 'write'
  | 'commands'
  | 'webSearch'
  | 'webFetch'
  | 'subagents'
  | 'plan'
  | 'questions'
  | 'tools'

const READ_TOOLS = new Set(['read', 'read_file', 'view', 'notebookread', 'ls', 'list'])
const SEARCH_TOOLS = new Set(['grep', 'glob', 'search', 'find', 'codebase_search'])
const EDIT_TOOLS = new Set(['edit', 'multiedit', 'apply_patch', 'notebookedit', 'str_replace'])
const WRITE_TOOLS = new Set(['write', 'write_file', 'create_file'])
const COMMAND_TOOLS = new Set([
  'bash',
  'shell',
  'pwsh',
  'powershell',
  'exec_command',
  'local_shell',
  'write_stdin',
  'bashoutput',
  'killshell',
])
const PLAN_TOOLS = new Set(['todowrite', 'todo_write', 'update_plan', 'exitplanmode'])
const QUESTION_TOOLS = new Set(['askuserquestion', 'request_user_input'])

/** Category of a tool call from its name, matching mobile's `toolActivity`. */
export function toolActivity(rawName: string | null | undefined): ToolActivity {
  let name = (rawName ?? '').toLowerCase()
  if (name.startsWith('mcp__')) name = name.split('__').at(-1) ?? name
  if (READ_TOOLS.has(name)) return 'read'
  if (SEARCH_TOOLS.has(name) || name.endsWith('_inspect')) return 'search'
  if (EDIT_TOOLS.has(name)) return 'edit'
  if (WRITE_TOOLS.has(name)) return 'write'
  if (COMMAND_TOOLS.has(name) || name.startsWith('terminal')) return 'commands'
  if (name === 'websearch' || name === 'web_search') return 'webSearch'
  if (name === 'webfetch' || name === 'web_fetch') return 'webFetch'
  if (name === 'task' || name === 'agent' || name.startsWith('subagent')) return 'subagents'
  if (PLAN_TOOLS.has(name)) return 'plan'
  if (QUESTION_TOOLS.has(name)) return 'questions'
  return 'tools'
}

export function itemActivity(item: TimelineItem | TurnInput): ToolActivity {
  if (isTask(item)) return 'plan'
  return toolActivity((item.payload.tool ?? item.payload.name) as string | undefined)
}

const ACTIVITY_KEY: Record<ToolActivity, string> = {
  read: 'read',
  search: 'search',
  edit: 'edit',
  write: 'write',
  commands: 'commands',
  webSearch: 'web-search',
  webFetch: 'web-fetch',
  subagents: 'subagents',
  plan: 'plan',
  questions: 'questions',
  tools: 'tools',
}

export function liveActivityKey(activity: ToolActivity): string {
  return `devices.activity.${ACTIVITY_KEY[activity]}.live`
}

export function doneActivityKey(activity: ToolActivity): string {
  return `devices.activity.${ACTIVITY_KEY[activity]}.done`
}

/** Activities ranked by count, ties in first-seen order. */
export function rankedActivities(items: readonly (TimelineItem | TurnInput)[]): ToolActivity[] {
  const counts = new Map<ToolActivity, number>()
  for (const item of items) {
    if (!isPlainTool(item) && !isTask(item)) continue
    const activity = itemActivity(item)
    counts.set(activity, (counts.get(activity) ?? 0) + 1)
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([activity]) => activity)
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return '<1s'
  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

/** "Completed in 1m 23s · 5 tool calls · 2 messages". */
export function turnFoldTitle(
  fold: TurnFoldEntry,
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  const parts = [t('devices.transcript.completedIn', { duration: formatDuration(fold.durationMs) })]
  if (fold.toolCount > 0) {
    parts.push(t(
      fold.toolCount === 1 ? 'devices.transcript.toolCallOne' : 'devices.transcript.toolCalls',
      { count: fold.toolCount },
    ))
  }
  if (fold.messageCount > 0) {
    parts.push(t(
      fold.messageCount === 1 ? 'devices.transcript.messageOne' : 'devices.transcript.messages',
      { count: fold.messageCount },
    ))
  }
  return parts.join(' · ')
}

const PROTOCOL_MARKER = /^[ \t]*(?:>[ \t]*){2,}(TRANSCRIPT[ \t]+DELTA|APPROVAL[ \t]+REQUEST)[ \t]+(START|END)[ \t]*$/i
const FENCE_MARKER = /^[ \t]{0,3}(`{3,}|~{3,})/

/**
 * Prevents Codex transport sentinels such as `>>>> APPROVAL REQUEST START`
 * from being rendered as four nested blockquotes. Display-only: source events
 * stay untouched.
 */
export function normalizeMessageMarkdown(source: string): string {
  const normalized = source.replaceAll('\r\n', '\n').replaceAll('\r', '\n')
  const lines = normalized.split('\n')
  let fenceCharacter: string | null = null
  let fenceLength = 0
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    const fence = FENCE_MARKER.exec(line)?.[1]
    if (fence) {
      const character = fence[0]
      if (fenceCharacter == null) {
        fenceCharacter = character
        fenceLength = fence.length
      } else if (character === fenceCharacter && fence.length >= fenceLength) {
        fenceCharacter = null
        fenceLength = 0
      }
      continue
    }
    if (fenceCharacter != null) continue
    const match = PROTOCOL_MARKER.exec(line)
    if (!match) continue
    const family = match[1].replaceAll(/[ \t]+/g, ' ')
    lines[index] = `**${family.toUpperCase()} ${match[2].toUpperCase()}**`
  }
  return lines.join('\n')
}

const PREVIEW_CHARS = 180
const PREVIEW_LINES = 3

export function isLongRelayContent(content: string): boolean {
  return content.length > PREVIEW_CHARS || (content.match(/\n/g)?.length ?? 0) >= PREVIEW_LINES
}

/** An assistant reply that only repeats an incoming relay envelope adds nothing. */
export function isRelayEcho(assistantText: string, incomingTexts: Iterable<string>): boolean {
  const text = assistantText.trim()
  for (const raw of incomingTexts) {
    const envelope = raw.trim()
    if (!envelope) continue
    if (text === envelope) return true
    if (text.endsWith(envelope)) {
      const label = text.slice(0, text.length - envelope.length)
      if (/^[^\r\n:]{1,80}: ?$/.test(label)) return true
    }
  }
  return false
}

/** Structured tool result, when the relay has not truncated it. */
export function relayResult(payload: Record<string, any>): Record<string, any> | null {
  for (const key of ['output_preview', 'output']) {
    const raw = payload[key]
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, any>
    if (typeof raw !== 'string' || raw.length === 0) continue
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, any>
    } catch {
      // Truncated or plain text output carries no structured result.
    }
  }
  return null
}

function encodeOutput(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2)
}

/** Output text for a tool step, matching mobile's `_output` fallback order. */
export function toolOutputText(payload: Record<string, any>): string {
  if (payload.output_preview != null) return encodeOutput(payload.output_preview)
  return [payload.input, payload.output, payload.content]
    .filter((value) => value != null)
    .map(encodeOutput)
    .join('\n\n')
}
