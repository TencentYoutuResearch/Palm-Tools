/** Record a local helper relationship after its assignment is accepted. */
export async function linkCreatedSession({ admin, prefix, nodeId, callerId, created, signal } = {}) {
  const address = created?.address
  if (!address || address.node_id !== nodeId) return false
  await admin.call(`${prefix}session-tools/call`, {
    caller_session: String(callerId),
    name: 'kode_sessions_link',
    arguments: {
      node_id: address.node_id,
      session_id: address.session_id,
      kind: 'helper',
      ...(created.title ? { title: created.title } : {}),
      ...(created.agent ? { agent: created.agent } : {}),
      ...(created.model ? { model: created.model } : {}),
    },
  }, signal)
  return true
}

/** Publish the relationship only after the assignment is durably accepted.
 * A failed link can be retried with the same send key and session address.
 */
export async function assignCreatedSession({ send, archive, attach, ...link }) {
  let assignment
  try {
    assignment = await send()
  } catch (error) {
    if (link.created.address.node_id === link.nodeId) {
      try {
        // The caller's signal may already be aborted. Archive admission
        // still checks for input that arrived before the response was lost.
        await archive(link.created.address.session_id)
      } catch (archiveError) {
        throw new AggregateError([error, archiveError],
          `Assignment failed: ${error.message}. Session cleanup failed: ${archiveError.message}`)
      }
    }
    throw error
  }
  await attach?.()
  await linkCreatedSession(link)
  return assignment
}

/** Only fall back to a public ID if it does not contradict a stable identity. */
export function matchesPublicSessionId(key, id, identities) {
  return key === String(id) || !identities.some(identity => identity && !/^\d+$/.test(identity))
}
