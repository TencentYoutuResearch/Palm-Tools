import test from 'node:test'
import assert from 'node:assert/strict'
import { initialTapd, reduceTapd, tapdKey, tapdView } from '../src/tapd-activity.js'

const story = 'https://tapd.woa.com/tapd_fe/70139249/story/detail/166985719'
const bug = 'https://www.tapd.cn/70139249/bugtrace/bugs/view?bug_id=167745959'
const block = text => ({ type: 'text', text })
const user = text => ({ type: 'user/message', data: { source: { kind: 'user' }, content: [block(text)] } })
const tool = (value, callId) => ({ type: 'tool/result', data: {
  message: { source: { callId }, content: [block(JSON.stringify(value))] },
} })

test('static TAPD references retain only meaningful titles and include agent messages', () => {
  let state = reduceTapd(initialTapd(), user('[`166985719`](' + story + ') | 非标题，单据的长进展摘要 |'))
  state = reduceTapd(state, user('[**TAPD 167745959**](' + bug + ')'))
  assert.deepEqual(tapdView(state), [{ url: story, devices: [] }, { url: bug, devices: [] }])
  state = reduceTapd(state, { type: 'user/message', data: {
    source: { kind: 'agent-message' }, content: [block('【发布调整】\n' + story)],
  } })
  assert.equal(tapdView(state)[0].title, '发布调整')
  assert.equal(tapdKey(bug), '70139249/167745959')
})

test('Codex, ACP and native TAPD results resolve titles and human-readable status', () => {
  const args = { tool_name: 'stories_get', tool_args: { workspace_id: '70139249' } }
  const row = { Story: { id: '1070139249166985719', name: '发布日期', status: 'status_4', v_status: '已上线' } }
  let state = reduceTapd(initialTapd(), user(story + '\n' + bug))
  state = reduceTapd(state, tool({
    type: 'mcpToolCall', server: 'kode-bot-abc_tapd_taihu', status: 'completed', arguments: args,
    result: { content: [block(JSON.stringify({ data: [row] }))] },
  }))
  assert.deepEqual(tapdView(state)[0], { url: story, title: '发布日期', status: '已上线', devices: [] })
  state = reduceTapd(state, tool({
    type: 'commandExecution', title: 'MCP Tool proxy_execute_tool',
    input: { ServerName: 'palm-device-toolkit_tapd_taihu', ToolName: 'proxy_execute_tool', Arguments: args },
    aggregatedOutput: JSON.stringify({ result: { content: [block(JSON.stringify({ data: [{ ...row.Story, name: 'ACP 标题' }] }))] } }),
  }))
  assert.equal(tapdView(state)[0].title, 'ACP 标题')
  state = reduceTapd(state, { type: 'tool/call', data: { callId: 'native', name: 'tapd_execute', arguments: JSON.stringify(args) } })
  state = reduceTapd(state, tool({ data: [{ ...row.Story, name: 'Kode 标题' }] }, 'native'))
  assert.equal(tapdView(state)[0].title, 'Kode 标题')
  assert.equal(state.pending, undefined)
  state = reduceTapd(state, tool({ data: [{ detail_link: bug, name: '显示异常', status_label: '已修复' }] }))
  assert.deepEqual(tapdView(state)[1], { url: bug, title: '显示异常', status: '已修复', devices: [] })
})

test('both dismiss events survive replay and suppress subsequent references', () => {
  for (const namespace of ['kode', 'palm-device']) {
    let state = reduceTapd(initialTapd(), user(bug))
    state = reduceTapd(state, { type: 'plugin:' + namespace + '/tapd-dismiss', data: { url: bug } })
    state = reduceTapd(state, user('https://tapd.woa.com/70139249/bug_view?id=167745959'))
    assert.deepEqual(state.links, [])
    assert.deepEqual(state.dismissed, ['70139249/167745959'])
  }
})
