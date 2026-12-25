/** Deterministic app-server protocol fixture; never runs an external model. */
import readline from 'node:readline'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { appendFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { INVALID_MAILBOX_TRANSPORT, INVALID_MAILBOX_TRANSPORT_CODE } from './support/codex-mailbox.js'
const send = message => process.stdout.write(JSON.stringify(message) + '\n')
const result = (id, value) => send({ id, result: value })
const notify = (method, params) => send({ method, params })
let turn = 0, goal = null, archived = process.env.KODE_FIXTURE_ARCHIVED_THREAD === '1', compactActive = false
function* overrides() {
  for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i]
    yield arg === '-c' || arg === '--config' ? process.argv[++i] : arg.startsWith('--config=') ? arg.slice('--config='.length) : arg.startsWith('-c=') ? arg.slice('-c='.length) : null
  }
}
// Match Codex app-server: thread/goal/* reads process-start config, not thread config.
// Default to disabled so tests prove CodexSession enables goals even for user configs that disable them.
const goalsEnabled = (() => {
  let enabled = false
  for (const config of overrides()) {
    if (config === 'features.goals=true') enabled = true
    else if (config === 'features.goals=false') enabled = false
  }
  return enabled
})()
// Match Codex's config checks, which merge thread configuration over config.toml:
// an MCP server entry needs a transport even when it is disabled, so an entry for
// a server that config does not define is refused.
const mailboxConfig = () => {
  try { return readFileSync(join(process.env.CODEX_HOME?.trim() || join(homedir(), '.codex'), 'config.toml'), 'utf8') } catch { return '' }
}
const mailboxOnDisk = /^[ \t]*\[mcp_servers\.kode_sessions[\].]|^[ \t]*mcp_servers\.kode_sessions[. \t=]/m
// Overrides apply in order: an inline table with a transport defines the server
// by itself, while any other override needs the server to exist already.
const mailboxTransport = /=\s*\{[^}]*\b(?:command|url)\s*=/
let mailboxDefined = mailboxOnDisk.test(mailboxConfig())
for (const config of overrides()) {
  if (!config?.startsWith('mcp_servers.kode_sessions')) continue
  if (mailboxTransport.test(config)) mailboxDefined = true
  else if (!mailboxDefined) {
    process.stderr.write(`Error: ${INVALID_MAILBOX_TRANSPORT}`)
    process.exit(1)
  }
}
const dynamic = new Map()
const input = readline.createInterface({ input: process.stdin })
input.on('line', line => { void receive(JSON.parse(line)).catch(error => send({ id: null, error: { message: error.message } })) })
async function receive(message) {
  const { id, method, params } = message
  const record = data => appendFile(process.env.KODE_FIXTURE_RPC_LOG, JSON.stringify({ ...data, label: process.env.KODE_FIXTURE_AGENT_LABEL, hostCredentialPresent: Boolean(process.env.KODE_BRIDGE_TOKEN || process.env.KODE_MESSAGING_ADMIN_TOKEN_FILE || process.env.KODE_SESSION_ID) }) + '\n')
  if (process.env.KODE_FIXTURE_RPC_LOG && method) await record({ method, params, managedSession: process.env.KODE_MANAGED_SESSION })
  if (method === 'initialize') return result(id, { userAgent: 'fixture' })
  if (method === 'initialized') return
  if (method === 'model/list') return result(id, { data: [{ id: 'fixture', model: 'fixture', displayName: 'Fixture', supportedReasoningEfforts:[{reasoningEffort:'medium',description:'Balanced'},{reasoningEffort:'high',description:'Deep'}],defaultReasoningEffort:'medium',serviceTiers:[{id:'priority',name:'Fast',description:'2x speed'}],additionalSpeedTiers:['fast'],defaultServiceTier:null }], nextCursor: null })
  if (method === 'collaborationMode/list') return result(id,{data:[{name:'Default',mode:'default'},{name:'Plan',mode:'plan'}]})
  if (method === 'thread/settings/update') return result(id, {})
  if (method?.startsWith('thread/goal/') && !goalsEnabled) return send({ id, error: { code: -32600, message: 'goals feature is disabled' } })
  if (method === 'thread/goal/get') return result(id, {goal})
  if (method === 'thread/goal/clear') { const cleared=!!goal;goal=null;notify('thread/goal/cleared',{threadId:params.threadId});return result(id,{cleared}) }
  if (method === 'thread/goal/set') {
    if (params.origin !== 'user') return send({id,error:{code:-32602,message:'user origin required'}})
    if (!goal && !params.objective) return send({id,error:{code:-32602,message:'no goal'}})
    goal={threadId:params.threadId,objective:params.objective??goal.objective,status:params.status??'active',tokensUsed:goal?.tokensUsed??0,timeUsedSeconds:0,tokenBudget:null}
    result(id,{goal});notify('thread/goal/updated',{threadId:params.threadId,goal})
    if(goal.status==='active' && process.env.KODE_FIXTURE_GOAL_AUTO==='1') {
      const nativeTurn=()=>{const turnId='goal-'+ ++turn,threadId=params.threadId;notify('turn/started',{threadId,turn:{id:turnId}});notify('item/agentMessage/delta',{threadId,turnId,itemId:turnId,delta:'Native goal '+turn});notify('turn/completed',{threadId,turn:{id:turnId,status:'completed'}})}
      setTimeout(()=>{nativeTurn();setTimeout(()=>{nativeTurn();goal={...goal,status:'complete'};notify('thread/goal/updated',{threadId:params.threadId,goal})},40)},10)
    }
    return
  }
  if (method === 'thread/sample') return result(id, { sourceTurnId: params.expectedTurnId, text: 'Bug-Workspace Selection' })
  if (method === 'thread/name/set') return result(id,{})
  if (method === 'thread/resume' && process.env.KODE_FIXTURE_REQUIRE_ROLLOUT &&
      !existsSync(join(process.env.CODEX_HOME, params.threadId))) {
    return send({ id, error: { code: -32600, message: process.env.KODE_FIXTURE_RESUME_ERROR ?? `no rollout found for thread id ${params.threadId}` } })
  }
  // KODE_FIXTURE_REQUIRE_DISABLED_MAILBOX_TRANSPORT stands in for a config layer
  // the Host cannot read: the entry is refused although config.toml defines the server.
  const mailbox = params?.config?.mcp_servers?.kode_sessions
  if (['thread/start', 'thread/resume', 'thread/fork'].includes(method) && mailbox && !mailbox.command && !mailbox.url
      && (process.env.KODE_FIXTURE_REQUIRE_DISABLED_MAILBOX_TRANSPORT === '1' || !mailboxOnDisk.test(mailboxConfig()))) {
    return send({ id, error: { code: INVALID_MAILBOX_TRANSPORT_CODE, message: INVALID_MAILBOX_TRANSPORT } })
  }
  if (method === 'thread/start' && process.env.KODE_FIXTURE_START_ERROR) {
    return send({ id, error: { code: -32600, message: process.env.KODE_FIXTURE_START_ERROR } })
  }
  if (method === 'thread/resume' && archived) return send({id,error:{code:-32600,message:`session ${params.threadId} is archived. Run codex unarchive ${params.threadId} to unarchive it first.`}})
  if (method === 'thread/fork' && archived) return send({id,error:{code:-32600,message:`session ${params.threadId} is archived. Run codex unarchive ${params.threadId} to unarchive it first.`}})
  if (method === 'thread/unarchive') { archived=false;return result(id,{thread:{id:params.threadId}}) }
  if (method === 'thread/fork') {
    if (process.env.KODE_FIXTURE_FORK_MODE === 'unsupported') return send({ id, error: { code: -32601, message: 'Method not found: thread/fork' } })
    if (process.env.KODE_FIXTURE_FORK_MODE === 'no-last-turn-id' && params.lastTurnId) return send({ id, error: { code: -32602, message: 'unknown field `lastTurnId`' } })
    const forkedId = process.env.KODE_FIXTURE_FORK_ID ?? `forked-${params.threadId}-${process.pid}`
    return result(id, { thread: { id: forkedId, ...(process.env.KODE_FIXTURE_HISTORY_REVERT === 'legacy' ? { historyMode: 'legacy' } : {}) } })
  }
  if (method === 'thread/resume' && process.env.KODE_FIXTURE_LARGE_RESUME === '1' && params.excludeTurns !== true) return result(id, { thread: { id: params.threadId, turns: [{ text: 'x'.repeat(9 * 1024 * 1024) }] } })
  if (method === 'thread/list') {
    const threadId = params.archived ? 'archived-thread' : params.cursor ? 'older-thread' : 'desktop-thread'
    return result(id, { data: [{ id: threadId, name: 'Native title', preview: 'Old preview', cwd: '/srv/project', updatedAt: 1767225600 }],
      nextCursor: !params.archived && !params.cursor ? 'next-page' : null })
  }
  const historyEdit = process.env.KODE_FIXTURE_HISTORY_REVERT
  if (method === 'thread/revert' && historyEdit === 'current') return result(id, { thread: { id: params.threadId, turns: [] } })
  if (method === 'thread/read' && historyEdit === 'legacy') return result(id, { thread: { id: params.threadId, turns: ['prior', 'original-turn', 'future'].map(id => ({ id })) } })
  if (method === 'thread/rollback' && historyEdit === 'legacy') return result(id, { thread: { id: params.threadId, turns: [{ id: 'prior' }] } })
  if (method === 'thread/start' || method === 'thread/resume') return result(id, { thread: { id: params.threadId ?? (process.env.KODE_FIXTURE_UNIQUE_THREAD === '1' ? `fixture-${process.pid}` : 'same-native-id') } })
  if (method === 'turn/steer') {
    const turnId = `turn-${turn}`, threadId = params.threadId
    if (process.env.KODE_FIXTURE_STEER_DROP === '1') return process.exit(1)
    if (process.env.KODE_FIXTURE_STEER_REJECT === '1') {
      send({ id, error: { code: -32602, message: 'turn already completed' } })
      notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } }); return
    }
    if (params.expectedTurnId !== turnId) return send({ id, error: { code: -32602, message: 'wrong active turn' } })
    result(id, { turnId })
    const text = process.env.KODE_FIXTURE_USER_ECHO === '1'
      ? `steered: ${params.input[0]?.text ?? ''}`
      : `steered: ${params.input.filter(part => part.type === 'text').map(part => part.text).join(' ')}`
    if (process.env.KODE_FIXTURE_USER_ECHO === '1') {
      notify('item/completed', { threadId, turnId, item: { type: 'userMessage', id: 'steering-input', content: params.input } })
    }
    notify('item/agentMessage/delta', { threadId, turnId, itemId: 'steered-answer', delta: text })
    notify('item/completed', { threadId, turnId, item: { type: 'agentMessage', id: 'steered-answer', text } })
    notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } }); return
  }
  if (method === 'turn/interrupt') { result(id, {}); return }
  if (method === 'skills/list') return result(id,{data:[{cwd:params.cwds[0],skills:process.env.KODE_FIXTURE_SKILLS ? JSON.parse(process.env.KODE_FIXTURE_SKILLS) : [{name:'fixture-skill',description:'Example workspace skill',path:params.cwds[0]+'/.agents/skills/fixture-skill/SKILL.md',enabled:true}],errors:[]}]})
  if (method === 'mcpServerStatus/list') return result(id,{data:[{name:'fixture-mcp',authStatus:'notLoggedIn',tools:{example:{}}}],nextCursor:null})
  if (method === 'thread/compact/start') {
    const turnId='compact-'+ ++turn,threadId=params.threadId
    compactActive=true;result(id,{});notify('turn/started',{threadId,turn:{id:turnId}})
    notify('item/completed',{threadId,turnId,item:{id:'compact',type:'contextCompaction'}})
    setTimeout(()=>{
      compactActive=false
      const failed=process.env.KODE_FIXTURE_COMPACT_FAIL==='1'
      notify('turn/completed',{threadId,turn:{id:turnId,status:failed?'failed':'completed',...(failed?{error:{message:'compaction finalization failed'}}:{})}})
    },Number(process.env.KODE_FIXTURE_COMPACT_DELAY_MS??0))
    return
  }
  if (method === 'review/start') { const turnId='review-'+ ++turn,threadId=params.threadId;result(id,{reviewThreadId:threadId,turn:{id:turnId,status:'inProgress'}});notify('item/agentMessage/delta',{threadId,turnId,itemId:'review',delta:'Native review result'});notify('turn/completed',{threadId,turn:{id:turnId,status:'completed'}});return }
  if (method === 'turn/start') {
    if(compactActive)return send({id,error:{code:-32600,message:'ActiveTurnNotSteerable: Compact'}})
    const turnId = 'turn-' + ++turn, threadId = params.threadId
    result(id, { turn: { id: turnId, status: 'inProgress' } })
    notify('turn/started', { threadId, turn: { id: turnId } })
    if (process.env.KODE_FIXTURE_USER_ECHO === '1') {
      notify('item/completed', { threadId, turnId, item: { type: 'userMessage', id: 'input', content: params.input } })
    }
    const text = params.input[0]?.text ?? ''
    const complete = () => {
      notify('item/agentMessage/delta', { threadId, turnId, itemId: 'answer', delta: `${process.env.KODE_FIXTURE_AGENT_LABEL ?? 'fixture'}: ${text}` })
      notify('item/completed', { threadId, turnId, item: { type: 'agentMessage', id: 'answer', text: `${process.env.KODE_FIXTURE_AGENT_LABEL ?? 'fixture'}: ${text}` } })
      notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } })
    }
    if (process.env.KODE_FIXTURE_DELEGATE === '1' && text === '分析这个 Bug'
      && params.input.some(part => part.text?.startsWith('[Kode delegation rule for this turn]'))) {
      const tool = (id, name, args) => send({ id, method: 'item/tool/call', params: { threadId, turnId, callId: id, tool: name, arguments: args } })
      dynamic.set('delegation-directory', reply => {
        const content = reply.result?.contentItems?.[0]?.text
        const role = content && JSON.parse(content).delegationRoles.find(row => row.id === 'bug-analysis-fix')
        if (!role) return complete()
        dynamic.set('delegation-create', complete)
        tool('delegation-create', 'kode_sessions_create', { role_id: role.id, title: 'Bug-Fixture Diagnosis', task: text, idempotency_key: 'fixture-bug-diagnosis' })
      })
      return tool('delegation-directory', 'kode_sessions_list', {})
    }
    if (text === 'ASYNC_QUESTION') {
      const item = {type:'agentMessage',id:'call_q',text:'选择环境\n- 本机\n- 远端',delivery:'async',questions:[{title:'选择环境',options:['本机','远端']},{title:'补充说明',options:null}]}
      notify('item/started',{threadId,turnId,item})
      notify('item/agentMessage/delta',{threadId,turnId,itemId:item.id,delta:item.text})
      notify('item/completed',{threadId,turnId,item})
      notify('item/completed',{threadId,turnId,item})
      complete()
      return
    }
    if (text.includes('NATIVE_SUBAGENTS')) {
      const item = { type: 'collabAgentToolCall', id: 'spawn-child', tool: 'spawnAgent', senderThreadId: threadId, receiverThreadIds: ['codex-child'], prompt: 'Verify native children', status: 'completed', agentsStates: { 'codex-child': { status: 'running' } } }
      notify('item/started', { threadId, turnId, item })
      notify('item/agentMessage/delta', { threadId: 'codex-child', turnId: 'child-turn', delta: 'Child live output' })
      notify('item/agentMessage/delta', { threadId: 'foreign-child', turnId: 'foreign-turn', delta: 'Foreign output' })
      notify('item/completed', { threadId, turnId, item: { ...item, agentsStates: { 'codex-child': { status: 'completed', message: 'Child verification complete' } } } })
    }
    if (text.includes('WAIT')) return
    if (text.includes('OVERLAPPING_NATIVE')) {
      const start=(id)=>notify('item/started',{threadId,turnId,item:{type:'commandExecution',id,command:id,status:'inProgress'}})
      const finish=(id)=>notify('item/completed',{threadId,turnId,item:{type:'commandExecution',id,command:id,status:'completed',aggregatedOutput:id+' done',exitCode:0}})
      start('long-command')
      notify('item/reasoning/textDelta',{threadId,turnId,itemId:'thinking',delta:'Thinking while the command is still running.'})
      start('parallel-command');finish('parallel-command')
      notify('item/agentMessage/delta',{threadId,turnId,itemId:'progress',delta:'The long command is still running.'})
      notify('item/completed',{threadId,turnId,item:{type:'agentMessage',id:'progress',text:'The long command is still running.'}})
      finish('long-command');complete();return
    }
    if (text.includes('TOOL_SEQUENCE')) {
      const say = (id, text) => { notify('item/agentMessage/delta', { threadId, turnId, itemId: id, delta: text }); notify('item/completed', { threadId, turnId, item: { type: 'agentMessage', id, text } }) }
      const start = (id, command) => notify('item/started', { threadId, turnId, item: { type: 'commandExecution', id, command, status: 'inProgress' } })
      const finish = (id, command) => notify('item/completed', { threadId, turnId, item: { type: 'commandExecution', id, command, status: 'completed', aggregatedOutput: 'fixture result', exitCode: 0 } })
      say('sequence-before', '先检查目录，再查看状态，最后运行测试。')
      start('sequence-1', 'pwd'); finish('sequence-1', 'pwd')
      start('sequence-2', 'git status --short'); finish('sequence-2', 'git status --short')
      start('sequence-3', 'npm test')
      setTimeout(() => {
        finish('sequence-3', 'npm test')
        say('sequence-after', '三项检查已完成，这是最后的文字回复。')
        setTimeout(() => notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } }), 5000)
      }, Number(process.env.KODE_FIXTURE_NATIVE_DELAY_MS ?? 30000))
      return
    }
    if (text.includes('MULTI_MESSAGE')) {
      notify('item/agentMessage/delta', { threadId, turnId, itemId: 'commentary', delta: 'Inspecting the workspace.' })
      notify('item/completed', { threadId, turnId, item: { type: 'agentMessage', id: 'commentary', text: 'Inspecting the workspace.', phase: 'commentary' } })
      notify('item/started', { threadId, turnId, item: { type: 'commandExecution', id: 'check', command: 'pwd', status: 'inProgress' } })
      setTimeout(() => {
        notify('item/completed', { threadId, turnId, item: { type: 'commandExecution', id: 'check', command: 'pwd', status: 'completed', aggregatedOutput: '/srv/project', exitCode: 0 } })
        notify('item/agentMessage/delta', { threadId, turnId, itemId: 'final', delta: 'Final answer.' })
        notify('item/completed', { threadId, turnId, item: { type: 'agentMessage', id: 'final', text: 'Final answer.', phase: 'final_answer' } })
        notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } })
      }, Number(process.env.KODE_FIXTURE_NATIVE_DELAY_MS ?? 0))
      return
    }
    if (text.includes('NATIVE_TRACE')) {
      notify('item/reasoning/textDelta',{threadId,turnId,itemId:'reasoning',delta:'Inspecting the workspace.'})
      notify('item/reasoning/summaryTextDelta',{threadId,turnId,itemId:'reasoning',delta:'Duplicate summary must not repeat.'})
      notify('item/started',{threadId,turnId,item:{type:'commandExecution',id:'native-command',command:'pwd',status:'inProgress'}})
      const delay=Number(process.env.KODE_FIXTURE_NATIVE_DELAY_MS??25)
      setTimeout(()=>{notify('item/completed',{threadId,turnId,item:{type:'commandExecution',id:'native-command',command:'pwd',status:'completed',aggregatedOutput:'/srv/project',exitCode:0}});complete()},delay)
      return
    }
    const target = text.match(/KODE_TEST_SEND ([A-Za-z0-9_.:-]+)\/([A-Za-z0-9_.:-]+)/)
    if (text.includes('TOOL') || target) {
      dynamic.set('tool-1', complete)
      const action = text.includes('BROWSER_TOOL') ? { tool: 'kode_browser', arguments: { action: 'screenshot' } }
        : target ? { tool: 'kode_sessions_send', arguments: { node_id: target[1], session_id: target[2], content: 'KODE_TEST_REQUEST Confirm this native Codex message.', idempotency_key: 'native-fixture-' + createHash('sha256').update(text).digest('hex').slice(0, 32) } } : { tool: 'kode_sessions_list', arguments: {} }
      return send({ id: 'tool-1', method: 'item/tool/call', params: { threadId, turnId, callId: 'call-1', ...action } })
    }
    complete(); return
  }
  if (dynamic.has(id)) {
    if (process.env.KODE_FIXTURE_RPC_LOG) await record({ method: 'tool/response', result: message.result, error: message.error })
    dynamic.get(id)(message); dynamic.delete(id); return
  }
  if (id !== undefined) send({ id, error: { code: -32601, message: 'unknown fixture method' } })
}
