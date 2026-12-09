/** The bridge owns the default; the UI, live turns and tool directory use the same rule. */
export function delegationTriggerPolicy(settings) {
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

export function delegationTriggerInstruction(settings) {
  const rule = settings?.messaging_enabled && delegationTriggerPolicy(settings)
  if (!rule) return undefined
  return '[Kode delegation rule for this turn]\nApply the current rule below only to the direct user task in this turn. '
    + 'Follow the user\'s explicit routing instructions. Handle peer assignments and replies directly; do not delegate the same work again.\n\n'
    + rule.prompt
}
