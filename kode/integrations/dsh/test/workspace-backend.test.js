import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile,mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Context} from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import * as Domain from '@deepseek-ai/dsh-storage-domain'
import * as Backend from '../src/workspace-backend.js'
import Registry from '../src/workspace-registry.js'
import {BackendClient} from '../src/backend-client.js'
const url=process.env.KODE_TEST_BACKEND_URL,tokenFile=process.env.KODE_TEST_TOKEN_FILE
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
 let revision = 1
 const client = { async call(_route, write) {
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
 assert.equal(ctx.workspaceRegistry.get(id).title, title)
 assert.deepEqual(ctx.workspaceRegistry.list().map(row => row.id), [id])
 assert.ok(events.some(event => event.table === '' && event.value.workspaceIds.includes(id)))
 catalog = structuredClone(empty)
 revision++
 await ctx.workspaceRegistry.refreshCatalog()
 assert.deepEqual(ctx.workspaceRegistry.list(), [])
 assert.ok(events.some(event => event.operation === 'deleted' && event.key === id))
})
