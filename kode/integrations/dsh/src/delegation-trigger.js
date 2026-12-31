function normalizeTriggerPrompt(value) {
  if (typeof value === 'string') return value.trim() || undefined
  if (value && typeof value === 'object' && typeof value.prompt === 'string') return value.prompt.trim() || undefined
  return undefined
}

/** The bridge owns the default; the UI, live turns and tool directory use the same rule. */
export function delegationTriggerPolicy(settings, catalog) {
  if (catalog?.delegationEnabled === false || catalog?.delegationAutoTrigger === false) return undefined
  if (catalog?.delegationAutoTrigger !== true) {
    const scope = catalog?.delegationAutoScope ?? settings?.delegation_auto_scope
    if (scope === 'explicit') return undefined
    if (scope === 'partners' && !catalog?.botId) return undefined
  }
  const overridePrompt = normalizeTriggerPrompt(catalog?.delegationTrigger)
  if (overridePrompt) return { prompt: overridePrompt }
  if (typeof settings?.delegation_trigger_prompt !== 'string') return undefined
  const prompt = settings.delegation_trigger_prompt.trim() || settings.default_delegation_trigger_prompt
  return prompt ? { prompt } : undefined
}

function shouldReadTurnRule(session, messages, tools, observing, toolName) {
  // Native subagents carry lineage in the header. Kode worker assignments,
  // peer replies and notices instead come through as non-human inbox inputs.
  if (observing || session.header.parentSession || session.header.origin === 'subagent' || session.header.delegationDepth > 0
    || !tools?.some(tool => tool.name === toolName)) return false
  return messages.some(message => {
    if (!['user', 'human'].includes(message.source?.kind) || message.id?.startsWith('kode-handoff-')) return false
    const text = message.content.filter(part => part.type === 'text').map(part => part.text).join('\n').trim()
    return !/^(?:!|\/[a-z][a-z0-9_:-]*(?:\s|$))/.test(text)
      && (Boolean(text) || message.content.some(part => part.type === 'image' || part.type === 'file'))
  })
}

export function shouldReadDelegationTrigger(session, messages, tools, observing) {
  return shouldReadTurnRule(session, messages, tools, observing, 'kode_sessions_create')
}

export function shouldReadTaskBoard(session, messages, tools, observing) {
  return shouldReadTurnRule(session, messages, tools, observing, 'bot_task_update')
}

const taskBoardHeader = '[Kode task board rule for this turn]\n'
const taskBoardEnd = '\n[/Kode task board rule for this turn]'
const taskBoardReplyRule = 'When talking to the user, refer to tasks by their title/content instead of raw `task-...` IDs (keep `task_id` strictly for tool calls unless the user asks for it).'

export function taskBoardInput({ codex, steering = false, catalog } = {}) {
  const board = catalog?.taskBoard
  if (!board?.prompt) return undefined
  const scope = steering ? 'For the direct user message just added to this turn.' : 'For the direct user task in this turn.'
  const lines = [scope, board.prompt]
  if (!board.prompt.includes('raw `task-...` IDs')) lines.push(taskBoardReplyRule)
  if (board.openTasks?.length) {
    lines.push('Recent open tasks (board data):')
    for (const { id, short_id, title, status, wait_reason } of board.openTasks) {
      lines.push(`- ${short_id ?? id} [${status}] ${JSON.stringify(title)}${wait_reason ? ` (${JSON.stringify(wait_reason)})` : ''}`)
    }
  }
  const text = taskBoardHeader + lines.join('\n') + taskBoardEnd
  return { type: 'text', text, ...(!codex ? { annotations: { audience: ['assistant'] } } : {}) }
}

const botSkillHeader = '[Kode partner skills]\n'
const botSkillEnd = '\n[/Kode partner skills]'

function botSkillBlock(text, codex) {
  return {
    type: 'text',
    text: botSkillHeader + text + botSkillEnd,
    ...(!codex ? { annotations: { audience: ['assistant'] } } : {}),
  }
}

export function botSkillInput(skills, codex) {
  if (!skills?.size) return
  const index = [...skills].slice(0, 100).map(([name, { description }]) => `- ${name}: ${JSON.stringify(description.replaceAll('[', '(').replaceAll(']', ')'))}`)
  return botSkillBlock('Use kode_skill_read to read a skill before applying it.\n' + index.join('\n'), codex)
}

export function botSkillCommandInput(name, codex) {
  return botSkillBlock(`Apply the partner skill "${name}" to the user's request. Read it with kode_skill_read first.`, codex)
}

export function stripTaskBoardInput(text) {
  return stripContextBlock(stripContextBlock(text, taskBoardHeader, taskBoardEnd), botSkillHeader, botSkillEnd)
}

function stripContextBlock(text, taskBoardHeader, taskBoardEnd) {
  let rest = text, clean = ''
  for (let first; (first = rest.indexOf(taskBoardHeader)) !== -1;) {
    const end = rest.indexOf(taskBoardEnd, first + taskBoardHeader.length - 1)
    if (end === -1) break
    // A later BEGIN supersedes an unmatched one. Keep the preceding user text.
    const start = rest.lastIndexOf(taskBoardHeader, end + 1 - taskBoardHeader.length)
    const before = rest.slice(0, start)
    clean += before.endsWith('\n') && !before.endsWith(taskBoardHeader) ? before.slice(0, -1) : before
    rest = rest.slice(end + taskBoardEnd.length)
  }
  return clean + rest
}

export function delegationTriggerInput(settings, { codex, steering = false, catalog } = {}) {
  if (catalog?.delegationEnabled === false || catalog?.delegationAutoTrigger === false) return undefined
  if (Array.isArray(catalog?.delegationRoles) && !catalog.delegationRoles.length) return undefined
  const enabled = catalog?.delegationEnabled === true
    ? settings?.messaging_enabled !== false
    : Boolean(settings?.messaging_enabled)
  const rule = enabled && delegationTriggerPolicy(settings, catalog)
  if (!rule) return undefined
  const scope = steering
    ? 'Apply the current rule to the direct user message just added to this active turn.'
    : 'Apply the current rule only to the direct user task in this turn.'
  const text = '[Kode delegation rule for this turn]\n' + scope
    + ' Follow the latest direct user routing instructions over earlier peer routing. '
    + 'When the user explicitly asks to hand work to another session or a suitable Agent, use kode_sessions_list to find the match, then kode_sessions_create with role_id for a new session or kode_sessions_send for a named existing session. '
    + 'A native CLI subagent does not fulfill a Kode handoff. Report any dispatch failure. Do not automatically re-delegate peer assignments or replies.\n\n'
    + rule.prompt
  return { type: 'text', text, ...(!codex ? { annotations: { audience: ['assistant'] } } : {}) }
}
