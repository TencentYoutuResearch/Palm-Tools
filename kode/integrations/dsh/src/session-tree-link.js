/** Remember a locally created conversation in the one workbench session tree.
 *
 * dsh's `kode_sessions_create` does not go through the Rust session tool, so
 * it writes the parent/child metadata itself. The link must precede the board
 * task upsert: `session_tree::link` allows a subtask to upgrade a helper, but
 * never lets a helper overwrite a more specific kind for the same parent.
 * `node_id` + `session_id` keep the argument shape valid across nodes.
 */
export async function linkCreatedSession({ admin, prefix, nodeId, callerId, created, taskId, signal } = {}) {
  const address = created?.address
  if (!address || address.node_id !== nodeId) return false
  await admin.call(`${prefix}session-tools/call`, {
    caller_session: String(callerId),
    name: 'kode_sessions_link',
    arguments: {
      node_id: address.node_id,
      session_id: address.session_id,
      kind: taskId ? 'subtask' : 'helper',
      ...(created.title ? { title: created.title } : {}),
      ...(created.agent ? { agent: created.agent } : {}),
      ...(created.model ? { model: created.model } : {}),
    },
  }, signal)
  if (taskId) {
    await admin.call(`${prefix}workbench/bot-tasks`, {
      action: 'upsert',
      task: { id: taskId, session: { runtime: 'dsh', session_id: address.session_id } },
    }, signal)
  }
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
