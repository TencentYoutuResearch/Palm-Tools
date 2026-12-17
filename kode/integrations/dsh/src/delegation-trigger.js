function normalizeTriggerPrompt(value) {
  if (typeof value === 'string') return value.trim() || undefined
  if (value && typeof value === 'object' && typeof value.prompt === 'string') return value.prompt.trim() || undefined
  return undefined
}

/** The bridge owns the default; the UI, live turns and tool directory use the same rule. */
export function delegationTriggerPolicy(settings, catalog) {
  if (catalog?.delegationEnabled === false) return undefined
  const overridePrompt = normalizeTriggerPrompt(catalog?.delegationTrigger)
  if (overridePrompt) return { prompt: overridePrompt }
  if (typeof settings?.delegation_trigger_prompt !== 'string') return undefined
  const prompt = settings.delegation_trigger_prompt.trim() || settings.default_delegation_trigger_prompt
  return prompt ? { prompt } : undefined
}

export function shouldReadDelegationTrigger(session, messages, tools, observing) {
  // Native subagents carry lineage in the header. Kode worker assignments,
  // peer replies and notices instead come through as non-human inbox inputs.
  if (observing || session.header.origin === 'subagent' || session.header.delegationDepth > 0
    || !tools?.some(tool => tool.name === 'kode_sessions_create')) return false
  return messages.some(message => {
    if (!['user', 'human'].includes(message.source?.kind) || message.id?.startsWith('kode-handoff-')) return false
    const text = message.content.filter(part => part.type === 'text').map(part => part.text).join('\n').trim()
    return !/^(?:!|\/[a-z][a-z0-9_:-]*(?:\s|$))/.test(text)
      && (Boolean(text) || message.content.some(part => part.type === 'image' || part.type === 'file'))
  })
}

export function delegationTriggerInput(settings, { codex, steering = false, catalog } = {}) {
  if (catalog?.delegationEnabled === false) return undefined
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
