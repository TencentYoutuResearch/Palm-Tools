import test from 'node:test'
import assert from 'node:assert/strict'
import { KodeWorkspaceBackend } from '../src/workspace-backend.js'

test('workspace writes retry CAS conflicts without losing concurrent membership or metadata',async()=>{
  let value={version:2,tables:{workspaces:{project:{path:'/srv/project',title:'Project',sessionIds:[]}}},global:{initialized:true,workspaceIds:['project'],archivedSessionIds:[],pinnedSessionIds:[]}},revision=1,conflict=true
  const initial=structuredClone(value)
  const client={call:async(_path,update)=>{
    if(update){
      if(conflict){conflict=false;value.tables.workspaces.project.title='Renamed elsewhere';value.tables.workspaces.project.sessionIds.push('remote-session');value.global.pinnedSessionIds.push('remote-session');revision++;throw new Error('configuration changed; reload before saving')}
      assert.equal(update.expected_revision,revision);value=structuredClone(update.value);revision++
    }
    return{value:structuredClone(value),revision}
  }}
  const backend=new KodeWorkspaceBackend(client),unit=await backend.kv.open({name:'workspace',version:2,tables:['workspaces']})
  await unit.putRecord('workspaces','project',{...initial.tables.workspaces.project,sessionIds:['local-session']})
  assert.equal(value.tables.workspaces.project.title,'Renamed elsewhere')
  assert.deepEqual(new Set(value.tables.workspaces.project.sessionIds),new Set(['local-session','remote-session']))
  await Promise.all([
    unit.putRecord('workspaces','project',{...initial.tables.workspaces.project,sessionIds:['second-local','local-session']}),
    unit.setGlobal({...initial.global,pinnedSessionIds:['local-session']}),
  ])
  assert.deepEqual(new Set(value.tables.workspaces.project.sessionIds),new Set(['second-local','local-session','remote-session']))
  assert.deepEqual(new Set(value.global.pinnedSessionIds),new Set(['local-session','remote-session']))
  await backend.close()
})

test('startup accounts stored sessions in one write without moving existing or archived memberships', async () => {
  let writes = 0
  let value = { version: 2, tables: { workspaces: {
    a: { path: '/a', sessionIds: ['stays'] },
    b: { path: '/b', sessionIds: ['other'] },
    pending: { path: '/pending', sessionIds: [] },
  } }, global: { archivedSessionIds: ['retired'], pendingMutation: { workspaceId: 'pending' } } }
  const backend = new KodeWorkspaceBackend({ call: async (_path, update) => {
    if (update) { assert.equal(update.expected_revision, writes); writes++; value = structuredClone(update.value) }
    return { value: structuredClone(value), revision: writes }
  } })
  const groups = new Map([['/a', ['new', 'new', 'newer', 'other', 'retired']], ['/b', ['another']],
    ['/pending', ['pending-session']], ['/missing', ['unassigned']]])
  await backend.restoreSessionMembership(groups)
  await backend.restoreSessionMembership(groups)
  assert.equal(writes, 1)
  assert.deepEqual(value.tables.workspaces.a.sessionIds, ['newer', 'new', 'stays'])
  assert.deepEqual(value.tables.workspaces.b.sessionIds, ['another', 'other'])
  assert.deepEqual(value.tables.workspaces.pending.sessionIds, [])
  assert.deepEqual(value.global.archivedSessionIds, ['retired'])
})

test('startup accounting retries with the latest workspace revision and archive policy', async () => {
  let attempts = 0, revision = 3
  let value = { version: 2, tables: { workspaces: { a: { path: '/a', title: 'Original', sessionIds: [] } } },
    global: { archivedSessionIds: [] } }
  const backend = new KodeWorkspaceBackend({ call: async (_path, update) => {
    if (update) {
      assert.equal(update.expected_revision, revision++)
      if (++attempts === 1) {
        value.tables.workspaces.a = { ...value.tables.workspaces.a, title: 'Renamed', sessionIds: ['concurrent'] }
        value.global.archivedSessionIds.push('archived-during-write')
        throw Object.assign(new Error('Conflict'), { status: 409 })
      }
      value = structuredClone(update.value)
    }
    return { value: structuredClone(value), revision }
  } })
  await backend.restoreSessionMembership(new Map([['/a', ['migrated', 'archived-during-write']]]))
  assert.equal(attempts, 2)
  assert.equal(value.tables.workspaces.a.title, 'Renamed')
  assert.deepEqual(value.tables.workspaces.a.sessionIds, ['migrated', 'concurrent'])
})
