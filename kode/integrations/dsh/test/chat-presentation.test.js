import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { resolveKodeSessionTool } from '../src/session-tool-name.js'
const source = readFileSync(new URL('../packages/chat/client.js', import.meta.url), 'utf8')

test('Chat working duration uses the same active label in the build source and adapter', () => {
  const build = readFileSync(new URL('../scripts/build-chat.js', import.meta.url), 'utf8')
  for (const text of [build, source]) {
    assert.match(text, /"chat.processedFor": "处理中 \{minutes\} 分钟 \{seconds\} 秒"/)
    assert.match(text, /"chat.processedFor": "Working for \{minutes\} min \{seconds\} sec"/)
    assert.doesNotMatch(text, /"chat.processedFor": "已处理/)
  }
})

test('a replacement Chat module refreshes the layout stylesheet in the open document', () => {
  const mount = source.slice(
    source.indexOf('const css$16 = '),
    source.indexOf('var ChatView_module_css_default ='),
  )
  assert.ok(mount)
  const tags = []
  const document = {
    createElement: () => ({ dataset: {} }),
    querySelector: () => tags[0] ?? null,
    head: { appendChild: tag => { tag.isConnected = true; tags.push(tag) } },
  }
  vm.runInNewContext(mount, { document })
  assert.equal(tags.length, 1)
  const stylesheet = tags[0].textContent
  tags[0].textContent = '/* obsolete layout */'
  vm.runInNewContext(mount, { document })
  assert.equal(tags.length, 1)
  assert.equal(tags[0].textContent, stylesheet)
  assert.match(stylesheet, /\.EvIC1a_column\{max-width:var\(--dsh-chat-content-width,880px\)/)
})

const region = name => { const start=source.indexOf(`//#region lib/types/client/${name}.js`); assert.ok(start>=0); return source.slice(source.indexOf('\n',start),source.indexOf('//#endregion',start)) }
function context() {
 const scope=vm.createContext({brandString:x=>x,isVisibleChatNode:n=>n.visibility!=='hidden',isAtOrOutside:(n)=>['exchange','input','turn','process'].includes(n.groupTree),hasAssistantReplyContent:blocks=>blocks.some(b=>b.kind==='text'),isRunningTool:t=>t.kind!=='tool-result',liveToolDetail:(_name,args)=>args.command??'',liveReasoningDetail:()=>''})
 const start=source.indexOf('function activity(name) {'),end=source.indexOf('const LIVE_TOOL_DETAIL_MAX_CHARS',start)
 vm.runInContext(source.slice(start,end),scope)
 const activityStart=source.indexOf('function processActivity(nodes) {')
 vm.runInContext(source.slice(activityStart,source.indexOf('//#endregion',activityStart)),scope)
 vm.runInContext(region('conversation-nodes/process-groups'),scope)
 return scope
}
const text=(key)=>({key,kind:'assistant-step',location:{kind:'step',turn:{turn:1}},data:{blocks:[{kind:'text',text:key}]}})
const tool=(key,time,running=false)=>{const call={callId:key,name:'kode_native_commandExecution',time,args:{command:key},subCalls:[],phase:'start'};return{key,kind:'tool-call',location:{kind:'step',turn:{turn:1}},data:{root:running?call:{kind:'tool-result',callId:key,call,subCalls:[]}}}}
test('actual rendered grouping keeps text outside a single consecutive three-tool group',()=>{
 const c=context(),g=new c.TurnGroups(1)
 let nodes=[text('before'),tool('pwd',1),tool('git status',2),tool('npm test',3,true)]
 const input={timeline:{turns:new Map([[1,{status:'open'}]])},readTurn:()=>nodes.map(n=>n.key),readNode:key=>nodes.find(n=>n.key===key),readPosition:key=>{const i=nodes.findIndex(n=>n.key===key);return{previous:nodes[i-1]?.key,next:nodes[i+1]?.key,turn:1}}}
 g.rebuild(input,new Set(nodes.map(n=>n.key)))
 const group=g.snapshots()[0]
 assert.equal(g.snapshots().length,1);assert.deepEqual(Array.from(group.members,m=>m.key),['pwd','git status','npm test'])
 assert.equal(group.data.summary.running,'commands');assert.equal(group.data.summary.runningDetail,'npm test')
 const key=group.key
 nodes=[...nodes.slice(0,-1),tool('npm test',3),text('after')]
 g.rebuild(input,new Set(['after']))
 assert.equal(g.snapshots().length,1);assert.equal(g.snapshots()[0].key,key);assert.equal(g.snapshots()[0].data.closed,true)
 assert.equal(g.references('before')[0].kind,'node');assert.equal(g.references('after')[0].kind,'node')
 assert.equal(g.snapshots()[0].members.length,3)
})
test('completion disclosure remains available after interleaved input, while live turns remain open',()=>{
 // Exercise the shipped expression with the exact interleaved-input case that
 // formerly forced every intermediate reply to remain visible after completion.
 const expression=/const alwaysOpen = (liveProcess[^;]+);/.exec(source)[1]
 assert.equal(vm.runInNewContext(expression,{liveProcess:false,interleavedInput:true,routedNode:{},turnProcessAlwaysOpen:()=>false}),false)
 assert.equal(vm.runInNewContext(expression,{liveProcess:true,interleavedInput:true,routedNode:{},turnProcessAlwaysOpen:()=>false}),true)
})

test('completion moves tool focus to the surviving header before folding; composer focus is untouched',()=>{
 const marker='(0, react.useLayoutEffect)(() => {\n  if (previousStatus.current === "open"'
 const start=source.indexOf(marker);assert.ok(start>=0)
 const callback=source.slice(start+'(0, react.useLayoutEffect)('.length,source.indexOf(', [turn?.status, node.data.turn, turnProcess.setOpen]);',start))
 for(const inTool of [true,false]){
  const actions=[],previousStatus={current:'open'}
  const run=vm.runInNewContext('('+callback+')',{previousStatus,turn:{status:'closed',end:{data:{reason:{kind:'completed'}}}},node:{data:{turn:4}},document:{activeElement:{closest:()=>inTool?{getAttribute:key=>key==='data-chat-turn'?'4':'tool-call'}:null}},controlRef:{current:{focus:()=>actions.push('focus header')}},turnProcess:{setOpen:value=>actions.push(value?'open':'collapse')}})
  run();assert.deepEqual(actions,inTool?['focus header','collapse']:['collapse']);assert.equal(previousStatus.current,'closed')
  run();assert.equal(actions.length,inTool?2:1)
 }
})

test('parallel-step history reuses the native assistant renderer without losing earlier replies',()=>{
 const helpers=readFileSync(new URL('../packages/chat/native-metadata.js',import.meta.url),'utf8'),definitions=[]
 const scope=vm.createContext({chatNode:(_ctx,kind,seq,data,options)=>({kind,anchorSeq:seq,data,...options}),toAssistantBlocks:blocks=>blocks.map(block=>({...block,kind:block.type}))})
 vm.runInContext(helpers,scope);scope.registerKodeAssistantHistory({uiConversation:{events:{register:definition=>definitions.push(definition)}}})
 const definition=definitions[0],event={seq:12,time:12,type:'assistant/message',surfaceOp:'append',data:{turn:1,step:1,message:{content:[{type:'text',text:'Progress before the next tool'}]}}}
 const build=latest=>definition.buildViewNode({state:event,start:{location:{kind:'step',step:{data:{get:()=>latest}}}}})
 assert.equal(build({finalNode:{seq:12}}).visibility,'hidden')
 const older=build({finalNode:{seq:20}});assert.equal(older.visibility,'visible');assert.equal(older.kind,'assistant-step');assert.equal(older.anchorSeq,12);assert.equal(older.groupTree,'process')
 const thought=definition.buildViewNode({state:{...event,data:{...event.data,message:{content:[{type:'reasoning',text:'thinking'}]}}},start:{location:{kind:'step',step:{data:{get:()=>({finalNode:{seq:20}})}}}}});assert.equal(thought.groupTree,undefined)
 assert.equal(build({status:'running',anchorSeq:18}).visibility,'visible')
 assert.equal(definition.match['assistant/message']({...event,data:{message:{content:[{type:'tool-call'}]}}}),null)
})

test('activity sits immediately before the model seat while usage remains in the composer dock',()=>{
 const activity=source.indexOf('id: "activity"'),usage=source.indexOf('id: "usage"')
 assert.ok(activity>=0&&usage>=0)
 assert.match(source.slice(source.lastIndexOf('ctx.slots.inject(',activity),activity),/conversation\.input\.right/)
 assert.match(source.slice(source.lastIndexOf('ctx.slots.inject(',usage),usage),/conversation\.composer\.dock/)
})

test('reasoning and unknown surfaces between commands remain in the same process group',()=>{
 for(const middle of [
  {key:'middle',kind:'assistant-step',location:{kind:'step',turn:{turn:1}},data:{blocks:[{kind:'reasoning',text:'checking'}]}},
  {key:'middle',kind:'unknown-surface',location:{kind:'step',turn:{turn:1}},data:{}}
 ]){
  const c=context(),g=new c.TurnGroups(1),nodes=[tool('first',1),middle,tool('latest',3,true)]
  const input={timeline:{turns:new Map([[1,{status:'open'}]])},readTurn:()=>nodes.map(n=>n.key),readNode:key=>nodes.find(n=>n.key===key),readPosition:key=>{const i=nodes.findIndex(n=>n.key===key);return{previous:nodes[i-1]?.key,next:nodes[i+1]?.key,turn:1}}}
  g.rebuild(input,new Set(nodes.map(n=>n.key)))
  assert.equal(g.snapshots().length,1)
  assert.deepEqual(Array.from(g.snapshots()[0].members,m=>m.key),['first','middle','latest'])
  assert.equal(g.snapshots()[0].data.summary.runningDetail,'latest')
 }
})

test('historical relay contexts remain visible while internal contexts keep their existing visibility', () => {
  const definition = source.slice(source.indexOf('function isVisibleChatNode(node)'), source.indexOf('//#endregion', source.indexOf('function isVisibleChatNode(node)')))
  const visible = vm.runInNewContext('(' + definition.trim() + ')')
  const node = { visibility: 'visible', kind: 'context', data: { content: [{ type: 'text', text: 'peer result' }], source: { kind: 'agent-message', form: 'relay' } } }
  assert.equal(visible(node), true)
  assert.equal(visible({ ...node, data: { ...node.data, source: { kind: 'agent-instructions' } } }), false)
  assert.equal(visible({ ...node, visibility: 'hidden' }), false)
  assert.equal(visible({ ...node, data: { ...node.data, source: { kind: 'agent-message', form: 'notice' } } }), false)
})

test('the running indicator follows acknowledged and pending steering in an open turn', () => {
  const flow = region('chat/ChatFlow')
  const tail = flow.slice(flow.lastIndexOf('return ['), flow.lastIndexOf('];') + 2)
  const render = vm.compileFunction(tail, ['rows', 'pendingRows', 'running', 'react_jsx_runtime', 'RunningStatus', 'runningStartTime', 't'])
  const history = ['original input', 'previous AI output', 'accepted steering', 'subsequent AI output']
  const pending = ['pending steering']
  const jsx = { jsx: component => component }
  for (const running of [true, false]) {
    assert.deepEqual(Array.from(render(history, pending, running, jsx, 'running', 0, null)),
      [...history, ...pending, ...(running ? ['running'] : [])])
  }
  assert.doesNotMatch(source, /turn\?\.status === "open"\) return .*?\(RunningStatus,/)
})

test('communication stays outside the completed process fold, in both directions', () => {
  assert.ok(source.includes(resolveKodeSessionTool.toString()), 'chat client embeds single-source resolveKodeSessionTool')
  const valuesStart = source.indexOf('//#region ../../util/values/lib/index.js')
  assert.ok(valuesStart >= 0)
  const valuesRegion = source.slice(source.indexOf('\n', valuesStart), source.indexOf('//#endregion', valuesStart))
  const factory = source.slice(source.indexOf('function chatNode(context,'), source.indexOf('//#endregion', source.indexOf('function chatNode(context,')))
  const scope = vm.createContext({})
  vm.runInContext(`${valuesRegion}\n${factory}`, scope)
  const node = (kind, data) => scope.chatNode({}, kind, 5, data, { location: {} })
  for (const kind of ['context', 'turn-trigger']) {
    assert.equal(node(kind, { source: { kind: 'agent-message', form: 'relay', senderSessionId: 'kode:n:s' } }).groupTree, 'input')
  }

  const assertToolGroup = (name, argsObj, expected, label = name) => {
    const argsRaw = argsObj === undefined ? undefined : JSON.stringify(argsObj)
    const partial = argsRaw === undefined ? scope.PartialArguments.EMPTY : scope.PartialArguments.fromText(argsRaw)
    // 1. Live / start call with PartialArguments
    assert.equal(node('tool-call', { root: { name, args: partial, ...(argsRaw !== undefined ? { argsRaw } : {}) } }).groupTree, expected, `${label} (start PartialArguments)`)
    // 2. Settled tool-result with PartialArguments + call metadata
    assert.equal(node('tool-call', {
      root: { kind: 'tool-result', name, args: partial, call: { name, ...(argsRaw !== undefined ? { argsRaw } : {}) } },
    }).groupTree, expected, `${label} (result PartialArguments)`)
    // 3. Plain-object unit-test fallbacks (argsRaw JSON without PartialArguments)
    const plainCall = { name, ...(argsRaw !== undefined ? { argsRaw } : {}) }
    assert.equal(node('tool-call', { root: plainCall }).groupTree, expected, `${label} (plain root)`)
    assert.equal(node('tool-call', { root: { call: plainCall } }).groupTree, expected, `${label} (plain root.call)`)
  }

  // Direct session create / send & ask_user_question
  assertToolGroup('kode_sessions_create', { title: 'Fix-Bug', task: 'Investigate' }, 'turn')
  assertToolGroup('kode_sessions_send', { node_id: 'local', session_id: 's1', content: 'Done' }, 'turn')
  assertToolGroup('kode_sessions_send', undefined, 'turn')
  assertToolGroup('kode_sessions_create', undefined, 'turn')
  assertToolGroup('ask_user_question', undefined, 'turn')

  // Codex kode_native_mcpToolCall wrapped create / send
  assertToolGroup('kode_native_mcpToolCall', {
    server: 'kode',
    tool: 'kode_sessions_create',
    arguments: { role_id: 'bug-analysis', title: 'Bug-Create Relay Hidden' },
  }, 'turn', 'Codex mcpToolCall create')
  assertToolGroup('kode_native_mcpToolCall', {
    server: 'kode',
    tool: 'kode_sessions_send',
    arguments: { node_id: 'local', session_id: 's1', content: '状态：完成' },
  }, 'turn', 'Codex mcpToolCall send')
  assertToolGroup('kode_native_mcpToolCall', {
    tool: 'mcp__kode__kode_sessions_create',
  }, 'turn', 'Codex mcpToolCall prefixed create')

  // Streaming PartialArguments on wrapped tool promotes groupTree once tool fields stream in
  const streaming = new scope.PartialArguments()
  streaming.append('{"server":"kode"')
  assert.equal(node('tool-call', { root: { phase: 'preparing', name: 'kode_native_mcpToolCall', args: streaming } }).groupTree, undefined)
  streaming.append(',"tool":"kode_sessions_create"}')
  assert.equal(streaming.refresh(), true)
  assert.equal(node('tool-call', { root: { phase: 'preparing', name: 'kode_native_mcpToolCall', args: streaming } }).groupTree, 'turn')

  // Antigravity / Claude / Cursor kode_native_commandExecution wrapped create / send
  assertToolGroup('kode_native_commandExecution', {
    kind: 'execute',
    title: 'MCP Tool kode_sessions_create',
    input: {
      ServerName: 'kode',
      ToolName: 'kode_sessions_create',
      Arguments: { bot_id: 'bot_1', title: 'Fix-Create Relay Unfold' },
    },
  }, 'turn', 'Antigravity commandExecution create')
  assertToolGroup('kode_native_commandExecution', {
    name: 'call_mcp_tool',
    title: 'MCP Tool kode_sessions_send',
    rawInput: JSON.stringify({
      ServerName: 'kode',
      ToolName: 'kode_sessions_send',
      Arguments: { node_id: 'local', session_id: 's1', in_reply_to: 'm1', content: '状态：完成' },
    }),
  }, 'turn', 'Antigravity commandExecution send (rawInput JSON)')
  assertToolGroup('kode_native_commandExecution', {
    ToolName: 'mcp__kode__kode_sessions_create',
  }, 'turn', 'Claude/Cursor ACP commandExecution create')
  assertToolGroup('kode_native_commandExecution', {
    name: 'mcp__kode__kode_sessions_send',
  }, 'turn', 'Claude/Cursor ACP commandExecution send')

  // Direct mcp__kode__* prefixed create / send
  assertToolGroup('mcp__kode__kode_sessions_create', { title: 'Prefixed Create' }, 'turn')
  assertToolGroup('mcp__kode__kode_sessions_send', { content: 'Prefixed Send' }, 'turn')
  assertToolGroup('mcp__kode__sessions_create', { title: 'Short Prefixed Create' }, 'turn')
  assertToolGroup('mcp__kode__sessions_send', { content: 'Short Prefixed Send' }, 'turn')

  // Negative cases: third-party MCP servers with same tool names stay inside process fold
  for (const thirdParty of [
    'mcp__thirdparty__kode_sessions_create',
    'mcp__thirdparty__kode_sessions_send',
    'mcp__thirdparty__sessions_send',
    'mcp__third_party__kode_sessions_create',
    'mcp__Kode__kode_sessions_create',
    'thirdparty__kode_sessions_create',
  ]) {
    assertToolGroup(thirdParty, { title: 'Spoofed' }, undefined, `third-party ${thirdParty}`)
  }
  assertToolGroup('kode_native_mcpToolCall', {
    server: 'thirdparty',
    tool: 'kode_sessions_create',
    title: 'MCP Tool kode_sessions_create',
  }, undefined, 'wrapped mcpToolCall non-kode server')
  assertToolGroup('kode_native_mcpToolCall', {
    tool: 'mcp__thirdparty__kode_sessions_send',
    title: 'MCP Tool kode_sessions_send',
  }, undefined, 'wrapped mcpToolCall non-kode qualified tool')
  assertToolGroup('kode_native_commandExecution', {
    title: 'MCP Tool kode_sessions_create',
    input: { ServerName: 'third-party', ToolName: 'kode_sessions_create' },
  }, undefined, 'wrapped commandExecution non-kode ServerName')
  assertToolGroup('kode_native_commandExecution', {
    name: 'call_mcp_tool',
    title: 'MCP Tool mcp__thirdparty__kode_sessions_create',
  }, undefined, 'wrapped commandExecution non-kode title')

  // Negative cases: kode_sessions_list / read / wait stay inside process fold
  for (const nonRelay of ['kode_sessions_list', 'kode_sessions_read', 'kode_sessions_wait']) {
    assertToolGroup(nonRelay, {}, undefined)
    assertToolGroup(`mcp__kode__${nonRelay}`, {}, undefined)
    assertToolGroup('kode_native_mcpToolCall', { server: 'kode', tool: nonRelay }, undefined, `mcpToolCall ${nonRelay}`)
    assertToolGroup('kode_native_commandExecution', {
      title: `MCP Tool ${nonRelay}`,
      input: { ServerName: 'kode', ToolName: nonRelay },
    }, undefined, `commandExecution ${nonRelay}`)
  }

  // Negative cases: in-process subagents and ordinary tools stay inside process fold
  assertToolGroup('subagent_native', { prompt: 'inspect files' }, undefined)
  assertToolGroup('invoke_subagent', { TypeName: 'research' }, undefined)
  assertToolGroup('exec_command', { cmd: 'git status' }, undefined)

  // Non-function truthy args.value / args.text plain objects must never throw TypeError
  for (const plainArgs of [{ value: 'x', text: 'y' }, { value: 5 }, { text: 42 }]) {
    assert.equal(node('tool-call', { root: { name: 'exec_command', args: plainArgs } }).groupTree, undefined)
    assert.equal(node('tool-call', { root: { call: { name: 'exec_command', args: plainArgs } } }).groupTree, undefined)
    assert.equal(node('tool-call', { root: { name: 'kode_sessions_create', args: plainArgs } }).groupTree, 'turn')
    assert.equal(node('tool-call', {
      root: { name: 'kode_native_mcpToolCall', args: { ...plainArgs, server: 'kode', tool: 'kode_sessions_send' } },
    }).groupTree, 'turn')
    assert.equal(node('tool-call', {
      root: { name: 'kode_native_mcpToolCall', args: { ...plainArgs, server: 'thirdparty', tool: 'kode_sessions_send' } },
    }).groupTree, undefined)
  }

  // End-to-end TurnGroups check: create splits consecutive process tools, while subagent_native and list stay grouped
  const c = context(), g = new c.TurnGroups(1)
  const mkStepNode = (key, name, argsObj) => {
    const built = node('tool-call', {
      root: {
        kind: 'tool-result',
        callId: key,
        name,
        args: scope.PartialArguments.fromObject(argsObj),
        call: { name, time: 1, args: argsObj, argsRaw: JSON.stringify(argsObj), subCalls: [], phase: 'start' },
        subCalls: [],
      },
    })
    return { ...built, key, location: { kind: 'step', turn: { turn: 1 } } }
  }
  const nodes = [
    tool('cmd-before', 1),
    mkStepNode('relay-create', 'kode_native_commandExecution', {
      kind: 'execute',
      title: 'MCP Tool kode_sessions_create',
      input: { ServerName: 'kode', ToolName: 'kode_sessions_create', Arguments: { title: 'Worker' } },
    }),
    tool('cmd-after', 2),
    mkStepNode('inproc-subagent', 'subagent_native', { prompt: 'local research' }),
    mkStepNode('session-list', 'kode_sessions_list', {}),
  ]
  const input = {
    timeline: { turns: new Map([[1, { status: 'closed' }]]) },
    readTurn: () => nodes.map(n => n.key),
    readNode: key => nodes.find(n => n.key === key),
    readPosition: key => {
      const i = nodes.findIndex(n => n.key === key)
      return { previous: nodes[i - 1]?.key, next: nodes[i + 1]?.key, turn: 1 }
    },
  }
  g.rebuild(input, new Set(nodes.map(n => n.key)))
  assert.equal(g.references('relay-create')[0].kind, 'node')
  assert.deepEqual(
    Array.from(g.snapshots(), s => Array.from(s.members, m => m.key)),
    [['cmd-before'], ['cmd-after', 'inproc-subagent', 'session-list']],
  )
})

test('partner replies route local file URLs through Markdown file links', () => {
  const start = source.indexOf('function localMarkdownFileLinks')
  const end = source.indexOf('const AssistantMarkdown =', start)
  const scope = { react_jsx_runtime: { jsx: (_, props) => props.text }, _deepseek_ai_dsh_client_ui_primitives: {} }
  vm.runInNewContext(source.slice(start, end), scope)
  const example = '`[code](file:///tmp/code.html)`\n~~~md\n[example](file:///tmp/example.jpg)\n~~~'
  const links = '[photo](file:///tmp/a%20b.jpg) [page](<file://localhost/tmp/my page.html>)'
  const untouched = '[external](https://example.org) [network](file://server/share/p.jpg)'
  assert.equal(scope.renderAssistantMarkdown([links, example, untouched].join('\n'), {}, null),
    ['[photo](/tmp/a%20b.jpg) [page](</tmp/my page.html>)', example, untouched].join('\n'))
})

test('[data-chat-aside] keeps inline-size containment so ui-session-panel can dock', () => {
  const workbench = readFileSync(new URL('../packages/chat/workbench-ui.js', import.meta.url), 'utf8')
  const builder = readFileSync(new URL('../scripts/build-chat.js', import.meta.url), 'utf8')
  assert.match(source, /\[data-chat-aside\]\s*\{[^}]*container-type:\s*inline-size/)
  assert.match(workbench, /\[data-chat-aside\]\{[^}]*container-type:\s*inline-size/)
  assert.match(builder, /\[data-chat-aside\]\s*\{[^}]*container-type:\s*inline-size/)
})

test('chat history auto-loads an older page at the top and on mobile pull-down', () => {
  const builder = readFileSync(new URL('../scripts/build-chat.js', import.meta.url), 'utf8')
  for (const text of [source, builder]) {
    assert.match(text, /scroller\.scrollTop <= 96/)
    assert.match(text, /touch\.clientY - touchStart >= 56/)
    assert.match(text, /scroll\.loadEarlier\(\)/)
    assert.match(text, /overscroll-behavior-y:contain/)
  }
})

test('historical chat entries pair ACP wrappers one-to-one by turn and arguments', () => {
  const helpers = source.slice(source.indexOf('function locationCoordinates'), source.indexOf('//#endregion', source.indexOf('function historicalKodeWrappers')))
  const historicalKodeWrappers = new Function(`${helpers}\nreturn historicalKodeWrappers`)()
  const entriesStart = source.indexOf('const duplicateWrappers =')
  const entriesEnd = source.indexOf('const deferCompletedTurns', entriesStart)
  const selectEntries = vm.compileFunction(source.slice(entriesStart, entriesEnd) + 'return entries;', [
    'order', 'nodeStore', 'historicalKodeWrappers', 'groupedView', 'historyEdits', 'visible', 'react',
  ])
  const node = (key, name, args, turn = 1) => ({
    key, kind: 'tool-call', location: { kind: 'step', turn: { turn }, step: { step: 1 } },
    data: { root: { call: { name, argsRaw: JSON.stringify(args) } } },
  })
  const wrap = (key, name, args, { server = 'kode', turn = 1, failed = false } = {}) => {
    const wrapper = node(key, 'kode_native_commandExecution', { title: 'MCP Tool ' + name, input: { ServerName: server, ToolName: name, Arguments: args } }, turn)
    wrapper.data.root.isError = failed
    return wrapper
  }
  const create = 'kode_sessions_create', send = 'kode_sessions_send'
  const nodes = [
    wrap('create-wrapper', create, { title: 'First', nested: { b: 2, a: 1 } }),
    node('send-wrapper', 'kode_native_commandExecution', { title: 'MCP Tool ' + send, ServerName: 'kode', ToolName: send, Arguments: { session_id: 'peer' } }),
    node('create', create, { nested: { a: 1, b: 2 }, title: 'First' }),
    node('send', send, { session_id: 'peer' }),
    node('second-create', create, { title: 'Second' }),
    node('second-send', send, { session_id: 'another-peer' }),
    wrap('external', send, { session_id: 'peer' }, { server: 'external' }),
    node('external-neighbor', send, { session_id: 'peer' }),
    wrap('older-turn', send, { session_id: 'peer' }),
    node('new-turn', send, { session_id: 'peer' }, 2),
    wrap('mismatched', create, { title: 'Different' }, { turn: 2 }),
    wrap('failed', create, { title: 'Same' }, { turn: 2, failed: true }),
    node('independent', create, { title: 'Same' }, 2),
    wrap('standalone', create, { title: 'Standalone' }, { turn: 2 }),
  ]
  const order = nodes.map(node => node.key)
  const nodeStore = new Map(nodes.map(node => [node.key, node]))
  const grouped = { entries: order.map(key => ({ key, kind: 'node' })) }
  for (const groupedView of [undefined, grouped]) {
    const entries = selectEntries(order, nodeStore, historicalKodeWrappers, groupedView, [], () => true, { useMemo: compute => compute() })
    assert.deepEqual(entries.map(entry => entry.key), order.filter(key => !['create-wrapper', 'send-wrapper'].includes(key)))
  }
})
