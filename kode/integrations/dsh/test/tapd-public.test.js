import test from 'node:test'
import assert from 'node:assert/strict'
import { createKodeTapdBridge, extractTapdTitles } from '../src/tapd-public.js'

test('extracts titles from MCP and OpenAPI response shapes', () => {
  assert.deepEqual([...extractTapdTitles({ data: [{ id: '1001', title: '修复群聊发送' }] })], [['1001', '修复群聊发送']])
  assert.deepEqual([...extractTapdTitles({ stories: [{ Story: { id: '1002', name: '增加会话关联' } }] })], [['1002', '增加会话关联']])
  assert.deepEqual([...extractTapdTitles({ data: [{ Task: { id: '1003', name: '补测试' } }] })], [['1003', '补测试']])
  assert.equal(extractTapdTitles({ text: '未找到匹配记录' }).size, 0)
})

test('lookupTitles groups by type, caches results, misses and shares in-flight calls', async () => {
  const calls = []
  const tapd = {
    async executeTool(request) {
      calls.push(request)
      const args = request.tool_args
      const ids = args.id.split('|')
      return {
        data: ids.map(id => ({
          id,
          ...(request.tool_name === 'bugs_get' ? { title: `Bug ${id}` } : { name: `Story ${id}` }),
        })),
      }
    },
  }
  let clock = 1_000
  const bridge = createKodeTapdBridge(tapd, { now: () => clock, ttlMs: 60_000, missTtlMs: 10_000 })
  assert.deepEqual(bridge.capabilities(), { available: true, resolveTitles: true })
  const refs = [
    { workspace: '70139249', type: 'bug', id: '1001' },
    { workspace: '70139249', type: 'bug', id: '1002' },
    { workspace: '70139249', type: 'story', id: '2001' },
    { workspace: '70139249', type: 'bug', id: '1001' },
  ]
  const [first, second] = await Promise.all([bridge.lookupTitles(refs), bridge.lookupTitles(refs)])
  assert.equal(calls.length, 2)
  assert.deepEqual(first.titles, {
    '70139249/bug/1001': 'Bug 1001',
    '70139249/bug/1002': 'Bug 1002',
    '70139249/story/2001': 'Story 2001',
  })
  assert.deepEqual(second.titles, first.titles)
  const callsAfterFirst = calls.length
  const cached = await bridge.lookupTitles(refs)
  assert.equal(calls.length, callsAfterFirst)
  assert.deepEqual(cached.titles, first.titles)
  clock += 11_000
  await bridge.lookupTitles([{ workspace: '70139249', type: 'bug', id: '1001' }])
  assert.equal(calls.length, callsAfterFirst)
})

test('lookupTitles ignores invalid refs, batches at 30 ids and degrades on error', async () => {
  const calls = []
  const tapd = {
    async executeTool(request) {
      calls.push(request)
      if (request.tool_args.workspace_id === '9999') throw new Error('TAPD unavailable')
      const ids = request.tool_args.id.split('|')
      return { data: ids.map(id => ({ id, title: `Bug ${id}` })) }
    },
  }
  const bridge = createKodeTapdBridge(tapd)
  const refs = Array.from({ length: 32 }, (_, index) => ({
    workspace: index === 31 ? '9999' : '70139249',
    type: 'bug',
    id: String(1000 + index),
  }))
  refs.push({ workspace: 'bad', type: 'bug', id: '1000' })
  const result = await bridge.lookupTitles(refs)
  assert.equal(calls.filter(call => call.tool_args.workspace_id === '70139249').length, 2)
  assert.equal(result.titles['70139249/bug/1000'], 'Bug 1000')
  assert.match(result.error, /TAPD unavailable/)
  assert.equal(Object.keys(result.titles).filter(key => key.startsWith('9999/')).length, 0)
  assert.ok(calls.every(call => call.tool_args.id.split('|').length <= 30))
})

test('lookupMetadata validates workspace_id, entity type, canonical long IDs, and misses on ambiguity', async () => {
  let rowsToReturn = []
  const bridge = createKodeTapdBridge({
    status: async () => ({ ready: true }),
    async executeTool() {
      return { data: rowsToReturn }
    },
  }, { codex: null })

  // 1) 123 must NOT mis-match ...0099123
  rowsToReturn = [{ Bug: { id: '10701392490099123', workspace_id: '70139249', title: 'Wrong 99123', status: 'new' } }]
  assert.deepEqual(
    (await bridge.lookupMetadata([{ workspace: '70139249', type: 'bug', id: '123' }], undefined, { refresh: true })).metadata,
    {},
  )

  // 2) Coexisting ...0000123 and ...0099123 match only their respective short IDs
  rowsToReturn = [
    { Bug: { id: '10701392490000123', workspace_id: '70139249', title: 'Bug 123', status: 'in_progress' } },
    { Bug: { id: '10701392490099123', workspace_id: '70139249', title: 'Bug 99123', status: 'resolved' } },
  ]
  assert.deepEqual(
    (await bridge.lookupMetadata([
      { workspace: '70139249', type: 'bug', id: '123' },
      { workspace: '70139249', type: 'bug', id: '99123' },
    ], undefined, { refresh: true })).metadata,
    {
      '70139249/bug/123': { title: 'Bug 123', status: 'in_progress' },
      '70139249/bug/99123': { title: 'Bug 99123', status: 'resolved' },
    },
  )

  // 3) Mismatched workspace_id or mismatched entity type (Story wrapper for bug query) is rejected
  rowsToReturn = [
    { Story: { id: '10701392490000456', workspace_id: '70139249', name: 'Wrong type story', v_status: '规划中' } },
    { Bug: { id: '10888888880000456', workspace_id: '88888888', title: 'Wrong workspace bug', status: 'new' } },
  ]
  assert.deepEqual(
    (await bridge.lookupMetadata([{ workspace: '70139249', type: 'bug', id: '456' }], undefined, { refresh: true })).metadata,
    {},
  )

  // 4) Ambiguous multiple candidates for the same canonical ID miss rather than mis-match
  rowsToReturn = [
    { Bug: { id: '10701392490000777', workspace_id: '70139249', title: 'Dup A', status: 'new' } },
    { Bug: { id: '11701392490000777', workspace_id: '70139249', title: 'Dup B', status: 'closed' } },
  ]
  assert.deepEqual(
    (await bridge.lookupMetadata([{ workspace: '70139249', type: 'bug', id: '777' }], undefined, { refresh: true })).metadata,
    {},
  )
})
