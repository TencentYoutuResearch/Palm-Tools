/** Read only the intended local session while DSH reconnects its event stream. */
export async function readLocalReturnSession(sessionId, fetchHost, signal) {
  const query = new URLSearchParams({ summary: sessionId })
  try {
    const response = await fetchHost(`/api/kode/native-sessions?${query}`, {
      cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
    }, 'local')
    if (!response.ok) return
    const data = await response.json()
    if (!signal.aborted && data.summary?.sessionId === sessionId && !data.archived) return data.summary
  } catch {
    // A missing session, old Host, or interrupted read uses normal native navigation.
  }
}

/** Reacquire Host-scoped services after a generation switch; resume also restores archive membership. */
export async function openSessionTarget(ctx, target, signal, fetchHost) {
  signal.throwIfAborted()
  if (target.resume) {
    await ctx.get('workspaces').unarchiveSession(target.sessionId)
    signal.throwIfAborted()
  }
  // Kode's workbench directory and the native client catalog are published
  // independently. retain(id) only accepts identities admitted on this Host.
  const sessions = ctx.get('sessions')
  const missing = () => sessions?.list && !sessions.list.getSnapshot().byId[target.sessionId]
    && !sessions.subagentAddress?.(target.sessionId)
  const checkHost = () => {
    signal.throwIfAborted()
    if (ctx.get('sessions') !== sessions) throw new Error('会话主机已切换，请重新打开。')
  }
  // For an ordinary cold row only its identity is needed. A full refresh is
  // still authoritative for older Hosts and subagents absent from the owner route.
  if (target.resume) {
    await sessions.refresh()
    checkHost()
  }
  if (missing()) {
    let lookupError
    if (fetchHost && sessions.handleSessionAdded) {
      const query = new URLSearchParams({ summary: target.sessionId })
      try {
        const response = await fetchHost(`/api/kode/native-sessions?${query}`, { cache: 'no-store', signal })
        const data = await response.json()
        checkHost()
        if (response.ok && data.summary?.sessionId === target.sessionId) {
          if (missing()) sessions.handleSessionAdded(data.summary)
        } else lookupError = data.error
      } catch (error) {
        checkHost()
        lookupError = error.message
      }
    }
    if (missing() && !target.resume) {
      await sessions.refresh()
      checkHost()
    }
    if (missing()) throw new Error(lookupError || '当前主机的 DSH 目录中找不到此会话。')
  }
  checkHost()
  const ui = ctx.get('uiWorkspace'), layout = ctx.get('layout')
  if (!ui || !layout) throw new Error('会话视图尚未就绪，请重试。')
  layout.beginNavigation()
  await ui.openSession(target.sessionId)
}

/** The Kode directory can publish workspaces before DSH's client catalog sees them. */
export async function openWorkspaceTarget(ctx, target, signal) {
  signal.throwIfAborted()
  const workspaces = ctx.get('workspaces')
  let { workspaceId } = target
  if (!workspaces.list.getSnapshot().items.some(row => row.workspaceId === workspaceId) && target.workspacePath) {
    // DSH resolves existing paths on the selected Host and admits the result
    // to its client catalog before returning.
    const workspace = await workspaces.create({ path: target.workspacePath })
    signal.throwIfAborted()
    workspaceId = workspace.workspaceId
  }
  const ui = ctx.get('uiWorkspace')
  // DSH's workspace picker passes { clearPreviousDraft: false } for a normal
  // blank. Only request native draft initialization when it has work to do.
  const options = target.startSession ? target.options : undefined
  const replaceDraft = options?.whenDraftExists === undefined
    ? options?.clearPreviousDraft === true : options.whenDraftExists === 'replace'
  if (options?.prompt !== undefined || replaceDraft) {
    return ui.startSession(workspaceId, options)
  }
  return ui.openWorkspace(workspaceId, undefined, options?.agentPreset === undefined ? undefined : { agentPreset: options.agentPreset })
}

// DSH retains phase=ready and the previous Host's rows during reconnect.
// A full baseline installs a fresh items array, including for an empty Host.
export function waitForWorkspaceBaseline(list, previousItems, signal) {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const finish = error => {
      unsubscribe(); clearTimeout(timer); signal.removeEventListener('abort', abort)
      if (error) reject(error)
      else resolve()
    }
    const check = () => {
      const snapshot = list.getSnapshot()
      if (snapshot.state === 'error') finish(new Error(snapshot.error?.message || '无法读取目标主机工作区。'))
      else if (snapshot.phase === 'ready' && snapshot.state !== 'loading' && snapshot.items !== previousItems) finish()
    }
    const abort = () => finish(signal.reason)
    const timer = setTimeout(() => finish(new Error('工作区目录读取超时。')), 15000)
    const unsubscribe = list.subscribe(check)
    signal.addEventListener('abort', abort, { once: true })
    check()
  })
}
