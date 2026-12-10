/** Use the carrier's authenticated peer. Older carriers authenticate in the route. */
export function admitHostRequest(ctx, request, peer) {
  return peer ? { peer } : ctx.connection.admit(request)
}

/** Check mounted services without probing CLIs or reading the Agent catalog. */
export function registerSessionReadiness(ctx, { agents = false } = {}) {
  return ctx.webServer.register({
    kind: 'exact', path: agents ? '/api/kode/agent-ready' : '/api/kode/session-ready',
    handler(req, res, peer) {
      const admitted = admitHostRequest(ctx, req, peer)
      let status
      if ('rejection' in admitted) status = admitted.rejection
      else if (admitted.peer.principal.kind !== 'owner') status = 403
      else if (req.method !== 'GET') status = 405
      else {
        const runtime = agents ? ctx.get('kodeAgents') : undefined
        const agentReady = !agents || (runtime?.initialSelectionInstalled
          && typeof runtime.ensureInitialSelection === 'function' && ctx.get('kodeNativeFactory'))
        status = agentReady && ctx.get('sessionController') && ctx.get('kodeProjectHosts') ? 204 : 503
      }
      res.writeHead(status, { 'cache-control': 'no-store' })
      res.end()
    },
  })
}
