export function queueOrigin(row) {
  const source = row?.source
  if (source?.kind === 'user' || source?.kind === 'retry') return 'user'
  if (source?.reportKind || source?.senderSessionId?.includes(':kode:notice:')) return 'notice'
  if (source?.kind === 'agent-message' && source.form === 'relay') return 'relay'
  return 'other'
}

/** Native queue transfer must validate admission before removing the pending input. */
export function installQueueSteering(ctx, controller) {
  // The gateway registers the decorated controller method during its startup.
  // Hook its command so remote queue updates use the same admission path even
  // after the gateway captured the decorated method.
  const commands = controller.commands ?? controller
  const original = commands.updateQueue
  if (typeof original !== 'function') return
  const wrapper = async function(request) {
    const resolved = ctx.agents.get(request.sessionId) ?? await commands.resolveAgent?.(request.sessionId)
    const agent = resolved?.agent ?? resolved
    const row = agent?.inbox?.nextTurn?.find(item => item.id === request.itemId)
      ?? agent?.inbox?.nextStep?.find(item => item.id === request.itemId)
    const origin = queueOrigin(row)
    if (['relay', 'notice'].includes(origin)) {
      if (request.action.kind === 'edit') throw new Error('会话通信消息不支持编辑')
      if (request.action.kind === 'remove') return original.call(this, request)
      if (request.action.kind === 'steer') {
        if (typeof agent?.canSteerRelay === 'function' && !agent.canSteerRelay()) {
          throw new Error('当前 Agent 不支持原生中途插入，请选择排队发送。')
        }
        if (typeof agent?.assertSteeringAvailable !== 'function') return original.call(this, request)
        const index = agent.inbox.nextTurn.findIndex(item => item.id === request.itemId)
        const message = agent.inbox.nextTurn[index]
        if (!message || agent.status !== 'running') return original.call(this, request)
        if (agent.runtime?.adapter?.supportsSteering && !agent.runtime.adapter.supportsSteering(agent)) {
          throw new Error('当前 Agent 不支持原生中途插入，请选择排队发送。')
        }
        agent.assertSteeringAvailable(message)
        agent.inbox.splice('next-turn', index, 1, [], true)
        try { agent.steer(message) }
        catch (error) { agent.inbox.splice('next-turn', index, 0, [message]); throw error }
        return { accepted: true }
      }
    }
    if (request.action.kind !== 'steer' || typeof agent?.assertSteeringAvailable !== 'function') return original.call(this, request)
    const index = agent.inbox.nextTurn.findIndex(row => row.id === request.itemId)
    const message = agent.inbox.nextTurn[index]
    if (!message || agent.status !== 'running') return original.call(this, request)
    agent.assertSteeringAvailable(message)
    // Every persisted prefix must have unique pending IDs across both queues.
    // Validation happens before removal; a synchronous admission failure restores it.
    // Mark the removal canceled so DSH's inbox projection does not record it as a turn claim.
    agent.inbox.splice('next-turn', index, 1, [], true)
    try { agent.steer(message) }
    catch (error) { agent.inbox.splice('next-turn', index, 0, [message]); throw error }
    return { accepted: true }
  }
  commands.updateQueue = wrapper
  return () => { if (commands.updateQueue === wrapper) commands.updateQueue = original }
}
