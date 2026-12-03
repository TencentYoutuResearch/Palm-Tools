/** Read one visible row without activating the session or replaying its history. */
export async function readNativeSessionSummary(ctx, sessionId, signal) {
  signal?.throwIfAborted()
  const controller = ctx.get?.('sessionController') ?? ctx.sessionController
  if (!controller) throw new Error('会话服务暂不可用，请稍后重试。')
  // alpha.3's list RPC has no ID filter. Reuse its row builders when present
  // so live hints and cold cache watermarks match the native directory.
  const rows = controller.listState
  const access = ctx.get?.('remoteAccess')
  const sessions = ctx.get?.('sessions')
  if (typeof access?.allows === 'function' && typeof sessions?.get === 'function'
      && typeof rows?.summaryFor === 'function' && typeof rows.summarizeCold === 'function') {
    if (!access.allows({ kind: 'session', id: sessionId })) return
    const live = sessions.get(sessionId)
    if (live) return rows.summaryFor(live)
    const persistence = ctx.get('sessionPersistence')
    if (typeof persistence?.stat === 'function') {
      const record = await persistence.stat(sessionId, { signal })
      signal?.throwIfAborted()
      const attached = sessions.get(sessionId)
      if (attached) return rows.summaryFor(attached)
      if (record?.header.id === sessionId && record.header.cwd !== undefined) return rows.summarizeCold(record)
      return
    }
  }
  const result = await controller.list?.({}, signal)
  signal?.throwIfAborted()
  return result?.items.find(row => row.sessionId === sessionId)
}
