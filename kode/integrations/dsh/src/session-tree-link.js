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
