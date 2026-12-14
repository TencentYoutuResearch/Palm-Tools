import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, utimes, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentProfiles, profileRoute } from '../src/agent-profiles.js'
import { AgentRuntimeAdapter } from '../src/agent-runtime.js'

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'kode-model-hint-'))
  const profiles = await new AgentProfiles(join(root, 'agents.json')).open([
    { id: 'claude', name: 'Claude', type: 'claude', executable: process.execPath, args: [] },
    { id: 'cursor', name: 'Cursor', type: 'cursor', executable: process.execPath, args: [] },
  ])
  const cacheFile = join(root, 'dsh-model-catalog-cache.json')
  const made = []
  const adapter = (extra = {}) => { const value = new AgentRuntimeAdapter({}, profiles, { modelCatalogCacheFile: cacheFile, ...extra }); made.push(value); return value }
  return { root, profiles, cacheFile, adapter, cleanup: async () => { await Promise.all(made.map(row => row.diskCatalogSaving)); await rm(root, { recursive: true, force: true }) } }
}
const provider = profiles => profileRoute('claude')
const keyFor = (adapter, profiles, hint) => adapter.catalogKey(provider(profiles), profiles.get('claude'), 0, hint)

test('a cached catalog for hint A is warm for hint B without probing', async () => {
  const f = await fixture()
  try {
    const seed = f.adapter()
    seed.saveDiskCatalogEntry(keyFor(seed, f.profiles, 'hint-A'), { models: [{ id: 'model-1' }], modes: [] })
    await seed.diskCatalogSaving
    const fresh = f.adapter()
    let probes = 0
    fresh.probeCatalog = () => { probes++; return { models: Promise.resolve({ models: [], modes: [] }) } }
    const warm = await fresh.warmModels(provider(f.profiles), f.profiles.get('claude'), 'hint-B')
    assert.deepEqual(warm.map(row => row.id), ['model-1'])
    assert.equal(probes, 0, 'no native CLI probe for a hint-only cache miss')
    const models = await fresh.capabilities(provider(f.profiles), f.profiles.get('claude'), f.root, 'hint-B', false)
    assert.deepEqual(models.models.map(row => row.id), ['model-1'])
    assert.equal(probes, 0, 'capabilities is seeded from the same catalog family')
  } finally { await f.cleanup() }
})

test('hint variants do not fill or split the disk catalog', async () => {
  const f = await fixture()
  try {
    const seed = f.adapter()
    for (const hint of ['a', 'b', 'c']) seed.saveDiskCatalogEntry(keyFor(seed, f.profiles, hint), { models: [{ id: 'model-1' }], modes: [] })
    assert.equal(seed.diskCatalog.size, 1, 'one entry per provider family')
    await seed.diskCatalogSaving
    const fresh = f.adapter()
    await fresh.loadDiskCatalog()
    assert.equal(fresh.diskCatalog.size, 1)
    const cursorKey = fresh.catalogKey(profileRoute('cursor'), f.profiles.get('cursor'), 0, 'hint-x')
    fresh.saveDiskCatalogEntry(cursorKey, { models: [{ id: 'cursor-model' }], modes: [] })
    assert.equal(fresh.diskCatalog.size, 2, 'a different provider keeps its own entry')
  } finally { await f.cleanup() }
})

test('a warm lookup never waits for an in-flight native discovery', async () => {
  const f = await fixture()
  try {
    const adapter = f.adapter()
    const profile = f.profiles.get('cursor'), provider = profileRoute(profile.id)
    const key = adapter.catalogKey(provider, profile, 0, 'cursor-model')
    adapter.catalogs.set(key, { models: new Promise(() => {}) })
    assert.equal(await adapter.warmModels(provider, profile, 'cursor-model'), null)
    assert.equal(await adapter.warmModels(provider, profile, 'other-model'), null)
  } finally { await f.cleanup() }
})

test('a leftover pid tmp catalog is merged and retired on load', async () => {
  const f = await fixture()
  try {
    const seed = f.adapter()
    const key = keyFor(seed, f.profiles, 'hint-from-tmp')
    const tmp = `${f.cacheFile}.99999.tmp`
    await writeFile(tmp, JSON.stringify({ version: 1, entries: { [key]: { models: [{ id: 'model-tmp' }], modes: [], savedAt: Date.now() } } }))
    const old = (Date.now() - 120_000) / 1000
    await utimes(tmp, old, old)
    const fresh = f.adapter()
    await fresh.loadDiskCatalog()
    assert.deepEqual((await fresh.warmModels(provider(f.profiles), f.profiles.get('claude'), 'any-hint')).map(row => row.id), ['model-tmp'])
    await assert.rejects(stat(tmp), /ENOENT/, 'the stale tmp file is cleaned up')
  } finally { await f.cleanup() }
})
