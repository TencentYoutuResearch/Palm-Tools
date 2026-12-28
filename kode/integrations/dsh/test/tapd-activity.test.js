import test from 'node:test'
import assert from 'node:assert/strict'
import { initialTapd, reduceTapd, tapdKey, tapdView } from '../src/tapd-activity.js'

const story = 'https://tapd.woa.com/tapd_fe/70139249/story/detail/166985719'
const bug = 'https://www.tapd.cn/70139249/bugtrace/bugs/view?bug_id=167745959'
const featureStory = 'https://tapd.woa.com/tapd_fe/70139249/story/detail/1070139249141243861'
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
  assert.equal(tapdKey(bug), '70139249/bug/167745959')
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

test('full-width punctuation terminates TAPD URLs without swallowing the sentence', () => {
  let state = reduceTapd(initialTapd(), user(`（TAPD: ${featureStory}），仅负责实现。`))
  assert.deepEqual(tapdView(state), [{ url: featureStory, devices: [] }])
  assert.equal(tapdKey(state.links[0].url), '70139249/story/141243861')

  state = reduceTapd(state, user(`关联《${featureStory}》。`))
  assert.deepEqual(tapdView(state), [{ url: featureStory, devices: [] }])
})

test('DSH native MCP results automatically add TAPD links with canonical metadata', () => {
  const native = {
    type: 'mcpToolCall',
    server: 'tapd_mcp_http',
    tool: 'proxy_execute_tool',
    status: 'completed',
    arguments: {
      tool_name: 'stories_get',
      tool_args: { workspace_id: '70139249', id: '1070139249141243861' },
    },
    result: {
      content: [block(JSON.stringify({
        data: [{
          id: '1070139249141243861',
          name: 'Feature Model V4',
          v_status: '新需求',
          detail_link: featureStory,
        }],
      }))],
    },
  }
  let state = reduceTapd(initialTapd(), tool(native))
  assert.deepEqual(tapdView(state), [{
    url: featureStory,
    title: 'Feature Model V4',
    status: '新需求',
    devices: [],
  }])
  assert.equal(tapdKey(state.links[0].url), '70139249/story/141243861')

  const withoutDetailLink = structuredClone(native)
  withoutDetailLink.result = {
    structuredContent: {
      data: [{
        id: '1070139249141243861',
        name: '结构化标题',
        v_status: '开发中',
      }],
    },
  }
  state = reduceTapd(initialTapd(), tool(withoutDetailLink))
  assert.deepEqual(tapdView(state), [{
    url: featureStory,
    title: '结构化标题',
    status: '开发中',
    devices: [],
  }])
})

test('tapd_execute status-only results create links and reveal dormant status metadata', () => {
  let state = reduceTapd(initialTapd(), {
    type: 'tool/call',
    data: {
      callId: 'story-status',
      name: 'tapd_execute',
      arguments: JSON.stringify({
        tool_name: 'stories_get',
        tool_args: { workspace_id: '70139249', id: '1070139249141243861' },
      }),
    },
  })
  state = reduceTapd(state, tool({
    data: [{ id: '1070139249141243861', v_status: '新需求' }],
  }, 'story-status'))
  assert.deepEqual(tapdView(state), [{
    url: featureStory,
    status: '新需求',
    devices: [],
  }])
  assert.equal(state.pending, undefined)
})

test('short-ID-only sessions discover TAPD links from assistant tool-call arguments', () => {
  let state = reduceTapd(initialTapd(), user('实现需求：141243861'))
  assert.deepEqual(state.links, [])
  state = reduceTapd(state, {
    type: 'assistant/message',
    data: {
      message: {
        content: [{
          type: 'tool-call',
          id: 'create-child',
          name: 'kode_sessions_create',
          arguments: JSON.stringify({
            content: `（TAPD: ${featureStory}），仅负责需求实现。`,
          }),
        }],
      },
    },
  })
  assert.deepEqual(tapdView(state), [{ url: featureStory, devices: [] }])
  assert.equal(tapdKey(state.links[0].url), '70139249/story/141243861')
})

test('both dismiss events survive replay and suppress subsequent references', () => {
  for (const namespace of ['kode', 'palm-device']) {
    let state = reduceTapd(initialTapd(), user(bug))
    state = reduceTapd(state, { type: 'plugin:' + namespace + '/tapd-dismiss', data: { url: bug } })
    state = reduceTapd(state, user('https://tapd.woa.com/70139249/bug_view?id=167745959'))
    assert.deepEqual(state.links, [])
    assert.deepEqual(state.dismissed, ['70139249/bug/167745959'])
  }
})

test('same-number bug and story in the same workspace stay isolated for names, statuses, and dismiss while honoring legacy workspace/id dismiss', () => {
  const bug123 = 'https://tapd.woa.com/70139249/bug/detail/123'
  const story123 = 'https://tapd.woa.com/70139249/story/detail/123'
  assert.equal(tapdKey(bug123), '70139249/bug/123')
  assert.equal(tapdKey(story123), '70139249/story/123')

  let state = reduceTapd(initialTapd(), user(bug123 + '\n' + story123))
  // Derive type from Bug / Story response wrappers without detail_link
  state = reduceTapd(state, {
    type: 'tool/call',
    data: { callId: 'b1', name: 'tapd_execute', arguments: JSON.stringify({ tool_name: 'bugs_get', tool_args: { workspace_id: '70139249' } }) },
  })
  state = reduceTapd(state, tool({ data: [{ Bug: { id: '1070139249000000123', title: '缺陷123标题', status: 'in_progress' } }] }, 'b1'))

  state = reduceTapd(state, {
    type: 'tool/call',
    data: { callId: 's1', name: 'tapd_execute', arguments: JSON.stringify({ tool_name: 'stories_get', tool_args: { workspace_id: '70139249' } }) },
  })
  state = reduceTapd(state, tool({ data: [{ id: '1170139249000000123', name: '需求123标题', v_status: '规划中' }] }, 's1'))

  assert.deepEqual(tapdView(state), [
    { url: bug123, title: '缺陷123标题', status: 'in_progress', devices: [] },
    { url: story123, title: '需求123标题', status: '规划中', devices: [] },
  ])

  // Dismissing bug 123 must NOT hide story 123
  state = reduceTapd(state, { type: 'plugin:kode/tapd-dismiss', data: { url: bug123 } })
  assert.deepEqual(tapdView(state), [
    { url: story123, title: '需求123标题', status: '规划中', devices: [] },
  ])
  // Subsequent bug 123 alias stays suppressed, story 123 stays visible
  state = reduceTapd(state, user('https://www.tapd.cn/70139249/bugtrace/bugs/view?bug_id=1070139249000000123'))
  assert.deepEqual(tapdView(state).map(r => r.url), [story123])

  // Legacy workspace/id historical palm-device dismiss record still suppresses matching workspace/id
  let legacy = reduceTapd(initialTapd(), user(bug123 + '\n' + story123))
  legacy = reduceTapd(legacy, { type: 'plugin:palm-device/tapd-dismiss', data: { key: '70139249/123' } })
  assert.deepEqual(legacy.links, [])
  legacy = reduceTapd(legacy, user(story123))
  assert.deepEqual(legacy.links, [])
})

test('short ID 123 never mis-matches ...0099123 in activity projection or inline table cells', () => {
  const bug123 = 'https://tapd.woa.com/70139249/bug_view?id=123'
  let state = reduceTapd(initialTapd(), user('| #99123 别的单据 | ' + bug123 + ' |'))
  assert.equal(tapdView(state)[0].title, undefined)

  state = reduceTapd(state, {
    type: 'tool/call',
    data: { callId: 'c-99123', name: 'tapd_execute', arguments: JSON.stringify({ tool_name: 'bugs_get', tool_args: { workspace_id: '70139249' } }) },
  })
  state = reduceTapd(state, tool({ data: [{ Bug: { id: '10701392490099123', title: '99123 的标题', status: 'closed' } }] }, 'c-99123'))
  assert.deepEqual(tapdView(state), [
    { url: bug123, devices: [] },
    {
      url: 'https://tapd.woa.com/tapd_fe/70139249/bug/detail/10701392490099123',
      title: '99123 的标题',
      status: 'closed',
      devices: [],
    },
  ])
})

test('native tapd_execute tasks_get omitting workspace_id resolves title and status from real nameless tool/result', () => {
  const taskUrl = 'https://www.tapd.cn/70139249/task_view?id=88001'
  let state = reduceTapd(initialTapd(), user(taskUrl))

  // Case 1: MCP tasks_get row carries row.workspace_id, tool/call omitted workspace_id, real tool/result has no name
  state = reduceTapd(state, {
    type: 'tool/call',
    data: { callId: 'kode:call:1', name: 'tapd_execute', arguments: JSON.stringify({ tool_name: 'tasks_get', tool_args: { id: '88001' } }) },
  })
  state = reduceTapd(state, {
    type: 'tool/result',
    data: {
      message: {
        role: 'tool',
        source: { kind: 'tool', callId: 'kode:call:1' },
        toolCallId: 'kode:call:1',
        content: [block(JSON.stringify({ data: [{ Task: { id: '1170139249000088001', workspace_id: '70139249', name: '补齐回归测试', status: 'progressing' } }] }))],
        isError: false,
      },
    },
  })
  assert.deepEqual(tapdView(state), [{ url: taskUrl, title: '补齐回归测试', status: 'progressing', devices: [] }])

  // Case 2: OpenAPI tasks_get response with detail_link and no workspace_id in tool/call
  state = reduceTapd(state, {
    type: 'tool/call',
    data: { callId: 'kode:call:2', name: 'tapd_execute', arguments: JSON.stringify({ tool_name: 'tasks_get', tool_args: { id: '88001' } }) },
  })
  state = reduceTapd(state, {
    type: 'tool/result',
    data: {
      message: {
        role: 'tool',
        source: { kind: 'tool', callId: 'kode:call:2' },
        toolCallId: 'kode:call:2',
        content: [block(JSON.stringify({ tasks: [{ id: '88001', name: 'OpenAPI 任务标题', status: 'done', detail_link: taskUrl }] }))],
        isError: false,
      },
    },
  })
  assert.deepEqual(tapdView(state), [{ url: taskUrl, title: 'OpenAPI 任务标题', status: 'done', devices: [] }])
})

test('Markdown table rows extract reasonable title column for generic action links or bare URLs without grabbing progress summaries', () => {
  const storyA = 'https://tapd.woa.com/tapd_fe/70139249/story/detail/166985719'
  const storyB = 'https://tapd.woa.com/tapd_fe/70139249/story/detail/166985720'
  const bugC = 'https://www.tapd.cn/70139249/bugtrace/bugs/view?bug_id=167745959'
  const bugD = 'https://www.tapd.cn/70139249/bugtrace/bugs/view?bug_id=167745960'

  let state = reduceTapd(initialTapd(), user([
    `| 166985719 | 发布调整 | [查看](${storyA}) |`,
    `| 166985720 | 发布调整 | ${storyB} |`,
    `| 167745959 | 已上线 | 2026-12-23 | 含 M4 双次启动实测，已完成两轮冷启动和热启动压测验证... | [打开](${bugC}) |`,
    `| 167745960 | 处理中 | [Open](${bugD}) | 含 M4 双次启动实测... |`,
  ].join('\n')))

  assert.deepEqual(tapdView(state), [
    { url: storyA, title: '发布调整', devices: [] },
    { url: storyB, title: '发布调整', devices: [] },
    { url: bugC, devices: [] },
    { url: bugD, devices: [] },
  ])
})

test('guards null or non-object content elements in messages and tool/result events', () => {
  let state = initialTapd()
  assert.doesNotThrow(() => {
    state = reduceTapd(state, {
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [null, undefined, 'raw', block(story)] },
    })
    state = reduceTapd(state, {
      type: 'assistant/message',
      data: { message: { content: [null] } },
    })
    state = reduceTapd(state, {
      type: 'tool/result',
      data: { message: { content: [null, undefined, { type: 'image' }] } },
    })
  })
  assert.deepEqual(tapdView(state), [{ url: story, devices: [] }])
})
