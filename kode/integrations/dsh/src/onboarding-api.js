import templates from './onboarding-teams.json' with { type: 'json' }
import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { admitHostRequest } from './host-admission.js'
import { createCliAccess } from './cli-access.js'
import { setSessionKey } from './cli-provider-auth.js'

const bots = '/api/v1/messaging/workbench/bots'

export function buildTeam(mode, strong, fast = strong) {
  if (!Object.hasOwn(templates, mode)) throw new Error('Invalid team')
  return templates[mode].map(({ name, persona, tier }) => {
    const engine = tier === 'fast' ? fast : strong
    return { name, persona, backend_key: engine.backend_key, model: engine.model || null }
  })
}
export function registerOnboarding(ctx, backend, service) {
  const access = createCliAccess()
  const clearKeys = new Map()
  const dispose = ctx.webServer.register({ kind: 'exact', path: '/api/kode/onboarding/apply-team', handler: async (req, res, peer) => {
    const reply = (code, data) => {
      res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify(data))
    }
    const admission = admitHostRequest(ctx, req, peer)
    if ('rejection' in admission || admission.peer.principal.kind !== 'owner') return reply(403, {})
    try {
      const state = await backend.call(bots, { action: 'onboarding_status' })
      await service.profiles.reload?.()
      const profiles = (service.appearance?.profilesView() ?? service.profiles.list()).filter(p => p.origin === 'builtin' && p.executable && service.hasRuntime(p.type))
        .map(p => ({ ...p, backend_key: service.profiles.sharedState?.desktop_ids?.[p.id] || p.type }))
      if (req.method === 'GET') return reply(200, { ...state, profiles: profiles.map(({ id, name, type, executable, backend_key }) => ({ id, name, type, executable, backend_key })) })
      if (req.method !== 'POST' || !req.headers['content-type']?.startsWith('application/json')) return reply(415, {})
      let raw = ''
      for await (const chunk of req) { raw += chunk; if (raw.length > 16384) return reply(413, {}) }
      let input
      try { input = JSON.parse(raw) } catch { return reply(400, {}) }
      const profile = profiles.find(p => p.id === input.profileId)
      if (input.action === 'key') {
        if (!profile || !(await access.run(profile, 'cli-access')).installed) return reply(400, {})
        clearKeys.set(profile.id, setSessionKey(profile, input.key))
        return reply(200, { ok: true })
      }
      const change = { action: 'apply_team', mode: input.mode }
      if (input.mode !== 'skip') {
        if (!profile || (await access.run(profile, 'cli-auth-status')).login !== 'signed-in') return reply(409, { error: 'Check CLI login' })
        change.members = buildTeam(input.mode, { ...profile, model: input.model }, { ...profile, model: input.fastModel || profile.defaultModel || input.model })
        if (!state.hasWorkspaces) {
          change.fallback = join(homedir(), 'Documents', 'Kode')
          await mkdir(change.fallback, { recursive: true })
        }
      }
      const result = await backend.call(bots, change)
      // Registration is already committed. A delayed feed must not replay setup.
      if (input.mode !== 'skip') await ctx.get('workspaceRegistry')?.refreshCatalog?.().catch(() => {})
      reply(200, result)
    } catch (error) { reply(400, { error: error.message }) }
  } })
  return () => {
    for (const clear of clearKeys.values()) clear()
    access.close()
    dispose()
  }
}
