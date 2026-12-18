import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile,mkdtemp,realpath,rm,symlink} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Context,Service} from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import * as Domain from '@deepseek-ai/dsh-storage-domain'
import * as Backend from '../src/workspace-backend.js'
import Registry from '../src/workspace-registry.js'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import {BackendClient} from '../src/backend-client.js'
const url=process.env.KODE_TEST_BACKEND_URL,tokenFile=process.env.KODE_TEST_TOKEN_FILE

test('workspace startup shares one indexed persistence listing with DSH', async t => {
 const root = await mkdtemp(join(tmpdir(), 'kode-workspace-index-'))
 t.after(() => rm(root, { recursive: true, force: true }))
 const cwd = await realpath(root), alias = join(root, 'alias'), missing = join(cwd, 'removed')
 await symlink(cwd, alias)
 const headers = [{ id: 'stored', cwd: alias }, { id: 'unavailable', cwd: missing }, { id: 'no-cwd' }]
 const live = { id: 'live', cwd }
 const state = { initialized: true, workspaceIds: ['workspace'], archivedSessionIds: [], pinnedSessionIds: [] }
 const workspace = { path: cwd, title: 'Fixture', sessionIds: ['unavailable'], createdAt: '2026-01-01T00:00:00.000Z' }
 const table = new Map([['workspace', workspace]])
 let scans = 0, indexes = 0, groups
 const inheritedIndex = WorkspaceRegistry.prototype.indexHeaders
 t.mock.method(WorkspaceRegistry.prototype, 'indexHeaders', function (rows) {
  if (rows.some(header => header.id === 'stored')) indexes++
  return inheritedIndex.call(this, rows)
 })
 const ctx = new Context()
 ctx.provide('sessionPersistence', { list: async () => { scans++; return headers.map(header => ({ header })) } })
 ctx.provide('storageDomain', { open: async () => ({ table: () => table, global: { get: () => state }, close() {} }) })
 ctx.provide('sessions', { list: () => [{ header: live }] })
 ctx.provide(Registry.inject.at(-1), { restoreSessionMembership: async recovered => {
  groups = recovered
  workspace.sessionIds.unshift(...(recovered.get(cwd) ?? []))
 } })
 const registry = new Registry(ctx)
 await registry[Service.init]()
 assert.deepEqual(groups, new Map([[cwd, ['stored']]]))
 assert.deepEqual(registry.get('workspace').getSessionHeaders().map(header => header.id), ['stored', 'unavailable'])
 assert.equal(registry.headers.get('live'), live)
 assert.deepEqual({ scans, indexes }, { scans: 1, indexes: 1 })
 assert.equal(registry.startupHeaders, undefined)
})
test('workspace registry uses only Kode backend, retains ids on reload and never makes a default',{skip:!url||!tokenFile},async()=>{
 const client=new BackendClient(url,(await readFile(tokenFile,'utf8')).trim()),root=await mkdtemp(join(tmpdir(),'kode-workspace-contract-'))
 async function host(){const ctx=new Context(),fibers=[];fibers.push(await ctx.plugin(Storage));ctx.provide('kodeBackend',client);ctx.provide('sessionPersistence',{list:async()=>[]});fibers.push(await ctx.plugin(Backend));fibers.push(await ctx.plugin(Domain,{backend:'kode-workspaces'}));fibers.push(await ctx.plugin(Registry));return{ctx,close:async()=>{for(const fiber of fibers.reverse())await fiber.dispose()}}}
 let h=await host(),ctx=h.ctx
 try{
  assert.equal(await ctx.workspaceRegistry.initializeDefault(()=>{throw Error('must not create a dsh directory')}),undefined)
  const workspace=await ctx.workspaceRegistry.create(root,'Shared project'),id=workspace.id
  assert.ok((await client.call('/api/v1/messaging/workbench/workspaces')).workspaces.some(row=>row.id===id&&row.title==='Shared project'))
  await workspace.setTitle('Renamed in dsh')
  await h.close();h=await host();ctx=h.ctx
  assert.equal(ctx.workspaceRegistry.get(id).title,'Renamed in dsh')
  await ctx.workspaceRegistry.delete(id)
  assert.equal(await ctx.workspaceRegistry.initializeDefault(()=>{throw Error('default must stay disabled')}),undefined)
  assert.ok(!(await client.call('/api/v1/messaging/workbench/workspaces')).workspaces.some(row=>row.id===id))
 }finally{await h.close();await rm(root,{recursive:true,force:true})}
})

test('a running DSH registry publishes Bridge workspace additions and removals with their original IDs', async t => {
 const title = 'Approved checkout'
 const id = 'bridge-project'
 const now = new Date().toISOString()
 const path = await mkdtemp(join(tmpdir(), 'kode-registry-refresh-'))
 t.after(() => rm(path, { recursive: true, force: true }))
 const empty = { version: 2, tables: { workspaces: {} }, global: {
  initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [],
 } }
 let catalog = structuredClone(empty)
 let revision = 1, hits = 0
 const client = { async call(_route, write) {
  if (_route.endsWith('?if_none_match_rev=' + revision)) { hits++; return null }
  assert.equal(write, undefined, 'external catalog changes need no write-back')
  return { value: structuredClone(catalog), revision }
 } }
 const ctx = new Context(), fibers = []
 t.after(async () => { for (const fiber of fibers.reverse()) await fiber.dispose() })
 fibers.push(await ctx.plugin(Storage))
 ctx.provide('kodeBackend', client)
 ctx.provide('sessionPersistence', { list: async () => [] })
 fibers.push(await ctx.plugin(Backend))
 fibers.push(await ctx.plugin(Domain, { backend: 'kode-workspaces' }))
 fibers.push(await ctx.plugin(Registry))
 const events = []
 ctx.on('domain/changed', event => events.push(event))
 catalog.tables.workspaces[id] = { title, path, sessionIds: [], createdAt: now, updatedAt: now }
 catalog.global.workspaceIds = [id]
 revision++
 await ctx.workspaceRegistry.refreshCatalog()
 await ctx.workspaceRegistry.refreshCatalog()
 assert.equal(hits, 1, 'only acknowledge a revision after projecting it')
 assert.equal(ctx.workspaceRegistry.get(id).title, title)
 assert.deepEqual(ctx.workspaceRegistry.list().map(row => row.id), [id])
 assert.ok(events.some(event => event.table === '' && event.value.workspaceIds.includes(id)))
 catalog = structuredClone(empty)
 revision++
 await ctx.workspaceRegistry.refreshCatalog()
 assert.deepEqual(ctx.workspaceRegistry.list(), [])
 assert.ok(events.some(event => event.operation === 'deleted' && event.key === id))
})
