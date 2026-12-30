import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { shouldShowSetup, setupEngines } from '../src/setup-engines.js'
import { buildTeam } from '../src/onboarding-api.js'
import { providerLogin, sessionKeyEnv, setSessionKey } from '../src/cli-provider-auth.js'
import { agentDefaults, builtinProfiles } from '../src/agent-defaults.js'
import { createCliAccess } from '../src/cli-access.js'

test('only an explicitly empty, unfinished local setup opens on startup', () => {
  const empty = { onboardingCompleted: false, hasBots: false, hasWorkspaces: false }
  assert.equal(shouldShowSetup(empty), true)
  for (const key of Object.keys(empty)) assert.equal(shouldShowSetup({ ...empty, [key]: true }), false)
  assert.equal(shouldShowSetup({}), false)
})
for (const type of ['codebuddy','opencode','kimi','gemini','cursor']) {
  test(type + ' alone is promoted before login and can power every team', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'kode-setup-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const binary = ({ kimi: 'kimi-code', cursor: 'agent' })[type] || type
    await writeFile(join(dir, binary + (process.platform === 'win32' ? '.cmd' : '')), '', { mode: 0o700 })
    const profiles = builtinProfiles(await agentDefaults(dir, { HOME: dir, GROK_HOME: dir }))
    const p = profiles.find(row => row.type === type)
    assert.equal(p.executable.startsWith(dir), true)
    for (const login of ['signed-in','signed-out']) {
      const rows = setupEngines(profiles, { [p.id]: { installed: true, login } })
      assert.equal(rows[0].id, p.id)
      assert.equal(rows[0].rank, login === 'signed-in' ? 0 : 1)
      assert.equal(rows.length, 8)
    }
    for (const mode of ['office','code','game','video']) {
      const members = buildTeam(mode, { backend_key: type, model: 'main' })
      assert.equal(members.length, 3)
      assert.ok(members.every(m => m.backend_key === type && m.model === 'main'))
    }
  })
}
test('Kimi respects the custom home and API keys stay out of profiles and CLI responses', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-setup-auth-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const profile = { type: 'kimi', id: 'fixture', executable: 'kimi-code', env: { KIMI_CODE_HOME: dir } }
  assert.equal(await providerLogin(profile, dir, {}), 'signed-out')
  await mkdir(join(dir, 'credentials'))
  await writeFile(join(dir, 'credentials/kimi-code.json'), '{"refresh_token":"fixture"}')
  assert.equal(await providerLogin(profile, dir, {}), 'signed-in')
  const access = createCliAccess({ home: dir, locate: async name => name })
  t.after(() => access.close())
  const before = JSON.stringify(profile)
  const clear = setSessionKey(profile, 'test-key-123')
  assert.equal(JSON.stringify(profile), before)
  assert.deepEqual(sessionKeyEnv({ ...profile, executable: 'other' }), {})
  assert.deepEqual(sessionKeyEnv(profile), { KIMI_API_KEY: 'test-key-123' })
  const status = await access.run(profile, 'cli-auth-status')
  assert.equal(status.login, 'signed-in')
  assert.ok(!JSON.stringify(status).includes('test-key-123'))
  clear()
  assert.deepEqual(sessionKeyEnv(profile), {})
})
test('fixed vendor recipes and strong/fast bindings', async () => {
  const access = createCliAccess({ locate: async () => undefined })
  for (const executable of ['gemini','opencode','kimi','kimi-code']) {
    const info = await access.run({ executable, type: executable }, 'cli-access')
    assert.equal(info.canInstall, process.platform !== 'win32')
  }
  access.close()
  assert.deepEqual(buildTeam('code', { backend_key: 'kimi' }, { backend_key: 'opencode' }).map(m => m.backend_key), ['kimi','opencode','kimi'])
})

test('owner route selects the canonical desktop binding, rejects guests and sends only the team payload', async t => {
  const { registerOnboarding } = await import('../src/onboarding-api.js')
  const dir = await mkdtemp(join(tmpdir(), 'kode-setup-owner-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  let handler
  const calls = []
  const profile = { origin: 'builtin', type: 'kimi', id: 'kode-kimi', name: 'Kimi', executable: process.execPath, env: { KIMI_CODE_HOME: dir } }
  const service = { hasRuntime: () => true, profiles: { list: () => [profile], sharedState: { desktop_ids: { 'kode-kimi': 'kimi' } } } }
  const backend = { call: async (_, body) => { calls.push(body); return { hasWorkspaces: true } } }
  const dispose = registerOnboarding({ get: () => null, webServer: { register: route => { handler = route.handler; return () => {} } } }, backend, service)
  t.after(dispose)
  async function invoke(data, kind = 'owner') {
    let status, value
    const req = { method: data ? 'POST' : 'GET', headers: { 'content-type': 'application/json' }, async *[Symbol.asyncIterator]() { yield JSON.stringify(data) } }
    await handler(req, { writeHead: code => { status = code }, end: body => { value = JSON.parse(body) } }, { principal: { kind } })
    return { status, value }
  }
  assert.equal((await invoke(null, 'guest')).status, 403)
  assert.equal(calls.length, 0)
  assert.equal((await invoke()).value.profiles[0].env, undefined)
  assert.equal((await invoke({ action: 'key', profileId: profile.id, key: 'fixture-only' })).status, 200)
  assert.equal((await invoke({ mode: 'office', profileId: profile.id, model: 'm' })).status, 200)
  assert.equal(calls.at(-1).action, 'apply_team')
  assert.ok(calls.at(-1).members.every(m => m.backend_key === 'kimi' && m.model === 'm'))
  assert.equal((await invoke({ mode: 'code', profileId: profile.id, model: 'main', fastModel: 'mini' })).status, 200)
  assert.deepEqual(calls.at(-1).members.map(m => m.model), ['main', 'mini', 'main'])
  assert.ok(!JSON.stringify(calls).includes('fixture-only'))
})
