/** Native queue transfer must validate admission before removing the pending input. */
export function installQueueSteering(ctx, controller) {
  // The gateway registers the decorated controller method during its startup.
  // Hook its command so remote queue updates use the same admission path even
  // after the gateway captured the decorated method.
  const commands = controller.commands ?? controller
  const original = commands.updateQueue
  if (typeof original !== 'function') return
  const wrapper = async function(request) {
    const agent = ctx.agents.get(request.sessionId)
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
