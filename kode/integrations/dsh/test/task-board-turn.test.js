import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AgentProfiles, profileRoute } from '../src/agent-profiles.js'
import { AgentRuntimeAdapter } from '../src/agent-runtime.js'
import { AcpSession } from '../src/acp-session.js'
import { shouldReadTaskBoard, stripTaskBoardInput, taskBoardInput } from '../src/delegation-trigger.js'
import { createTestSession } from './session-fixture.js'
import { isolatedHub } from './support/isolated-hub.js'

const boardTool = { name: 'bot_task_update', description: 'Update a task', parameters: { type: 'object' } }
const delegationTool = { name: 'kode_sessions_create', description: 'Delegate', parameters: { type: 'object' } }
const task = { id: 'task-1', title: 'Review "changes"', status: 'waiting', wait_reason: 'QA results' }
const boardHeader = '[Kode task board rule for this turn]'
const board = { prompt: 'Track work with bot_task_update.', openTasks: [task] }
const message = (id, text, kind = 'user') => ({ id, role: 'user', source: { kind }, content: [{ type: 'text', text }] })

test('task board rules require a fresh direct input and the task update tool', () => {
  const main = { header: {} }
  const human = message('direct', 'Continue the rollout', 'human')
  assert.equal(shouldReadTaskBoard(main, [human], [boardTool]), true)
  assert.equal(shouldReadTaskBoard(main, [{ ...human, content: [{ type: 'file' }] }], [boardTool]), true)
  assert.equal(shouldReadTaskBoard(main, [human], [delegationTool]), false)
  assert.equal(shouldReadTaskBoard(main, [human], [boardTool], true), false)
  for (const header of [{ origin: 'subagent' }, { delegationDepth: 1 }]) {
    assert.equal(shouldReadTaskBoard({ header }, [human], [boardTool]), false)
  }
  for (const input of [
    message('slash', '/compact'), message('bang', '!ls'), message('empty', '  '),
    message('kode-handoff-one', 'Continue'),
    message('peer', 'Continue', 'agent-message'), message('inbox', 'Continue', 'kode-bootstrap'),
  ]) {
    assert.equal(shouldReadTaskBoard(main, [input], [boardTool]), false, input.id)
  }
})

test('task board prompt formats optional entries and can be removed from replayed text', () => {
  assert.equal(taskBoardInput({ catalog: {} }), undefined)
  const empty = taskBoardInput({ codex: true, catalog: { taskBoard: { ...board, openTasks: [] } } })
  assert.match(empty.text, /^\[Kode task board rule for this turn\]\nFor the direct user task/)
  assert.match(empty.text, /refer to tasks by their title\/content instead of raw `task-\.\.\.` IDs/)
  assert.doesNotMatch(empty.text, /Recent open tasks/)
  assert.equal(empty.annotations, undefined)

  const preloaded = taskBoardInput({
    catalog: { taskBoard: { prompt: `${board.prompt} Avoid raw \`task-...\` IDs in user replies.`, openTasks: [] } },
  })
  assert.equal(preloaded.text.match(/raw `task-\.\.\.` IDs/g)?.length, 1)

  const part = taskBoardInput({ steering: true, catalog: { taskBoard: board } })
  assert.deepEqual(part.annotations, { audience: ['assistant'] })
  assert.ok(part.text.includes(`- task-1 [waiting] ${JSON.stringify(task.title)} ("QA results")`))
  const withShortId = taskBoardInput({
    catalog: { taskBoard: { ...board, openTasks: [{ ...task, short_id: '0123456789' }] } },
  })
  assert.match(withShortId.text, /- 0123456789 \[waiting\]/)
  assert.doesNotMatch(withShortId.text, /- task-1 \[waiting\]/)
  assert.match(part.text, /refer to tasks by their title\/content instead of raw `task-\.\.\.` IDs/)
  assert.match(part.text, /direct user message just added/)
  assert.equal(stripTaskBoardInput(`Original message\n${part.text}\nNext message\n${empty.text}`), 'Original message\nNext message')
  assert.equal(stripTaskBoardInput(part.text), '')
  assert.equal(stripTaskBoardInput(`What is ${boardHeader}?`), `What is ${boardHeader}?`)
})

test('task board cleanup keeps unmatched markers and surrounding text', () => {
  const begin = boardHeader + '\n'
  const end = '\n[/Kode task board rule for this turn]'
  const prompt = taskBoardInput({ catalog: { taskBoard: board } }).text
  const orphan = `Quoted marker:\n${begin}Keep this user text  `
  assert.equal(stripTaskBoardInput(`${orphan}\n${prompt}\nContinue\n${prompt}\n${begin}Unclosed`),
    `${orphan}\nContinue\n${begin}Unclosed`)
  assert.equal(stripTaskBoardInput(begin + prompt), begin)
  assert.equal(stripTaskBoardInput(orphan), orphan)
  assert.equal(stripTaskBoardInput(`${orphan}\n${boardHeader}${end}`), orphan)
  assert.equal(stripTaskBoardInput(end), end)
})

test('ACP history removes a task board block across chunks without dropping preceding user text', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-task-board-replay-'))
  const fixture = fileURLToPath(new URL('./fixture-acp-server.js', import.meta.url))
  const prompt = taskBoardInput({ catalog: { taskBoard: board } }).text
  const user = `Quoted marker:\n${boardHeader}\nContinue the review`
  const rows = [
    ['user', 'user-1', user + '\n'],
    ['user', 'user-1', prompt.slice(0, 10)],
    ['user', 'user-1', prompt.slice(10)],
  ]
  const runtime = new AcpSession({
    id: 'board-replay', type: 'antigravity', name: 'Fixture', executable: process.execPath, args: [fixture],
    env: { KODE_ACP_REPLAY_ROWS: JSON.stringify(rows) },
  }, root)
  try {
    const history = await runtime.readHistory('original-thread', AbortSignal.timeout(5000))
    assert.deepEqual(history.timeline.filter(row => row.role === 'user'), [
      { kind: 'text', role: 'user', text: user },
    ])
  } finally {
    await runtime.close()
    await rm(root, { recursive: true, force: true })
  }
})

for (const type of ['codex', 'antigravity']) test(`${type} injects fresh board data on user turns and steering without adding chat messages`, { timeout: 20000 }, async () => {
  const codex = type === 'codex'
  const root = await mkdtemp(join(tmpdir(), 'kode-task-board-turn-'))
  const log = join(root, 'wire.jsonl')
  const fixture = fileURLToPath(new URL(codex ? './fixture-codex-server.js' : './fixture-acp-server.js', import.meta.url))
  let adapter, hub
  try {
    const profiles = await new AgentProfiles(join(root, 'profiles.json')).open([{
      id: 'board-fixture', name: 'Fixture', type, executable: process.execPath, args: [fixture],
      env: { KODE_FIXTURE_RPC_LOG: log, KODE_FIXTURE_USER_ECHO: '1', KODE_ACP_FIXTURE_LOG: log, KODE_ACP_STEERING: '1' },
    }])
    const session = createTestSession('board-session', [], { ...createTestSession('board-session').header, cwd: root, title: 'Board session' })
    const agent = { id: session.id, session, ctx: { get: () => undefined, parallel: async () => {}, sessions: { flush: async () => {} } } }
    let turn = 0
    let reads = 0
    let catalog = { taskBoard: { ...board, openTasks: [] }, delegationEnabled: false }
    let readCatalog = async () => catalog
    let addTask = async () => { catalog = { ...catalog, taskBoard: board }; return task.id }
    if (process.env.KODE_TEST_BACKEND_URL) {
      hub = await isolatedHub(`board-turn-${type}`)
      const prefix = '/api/v1/messaging/'
      const registration = await hub.client.call(prefix + 'sessions', { session_id: agent.id, runtime: 'dsh', title: 'Board session' })
      const saved = await hub.client.call(prefix + 'workbench/bots', {
        action: 'upsert', bot: { name: 'Fixture board', backend_key: 'claude', delegation: { enabled: false } },
      })
      await hub.client.call(prefix + 'workbench/bots', { action: 'adopt', id: saved.saved_id, session: agent.id })
      const client = hub.client.forSession(registration.owner_token)
      readCatalog = signal => client.call(prefix + 'session-tools/catalog', undefined, signal)
      addTask = async () => (await client.call(prefix + 'session-tools/call', {
        name: 'bot_task_update', arguments: { title: task.title, status: task.status, reason: task.wait_reason },
      })).task_id
    }
    const before = await readCatalog()
    adapter = new AgentRuntimeAdapter({
      agents: { get: () => agent },
      sessionProjections: { stateOf: (_session, key) => key === 'kodeTurnBoundary' ? { lastTurn: turn, lastStepBoundary: { kind: 'start', step: 1 } } : undefined },
      logger: console,
    }, profiles, { sessionToolsCatalog: async (_agent, signal) => { reads++; return readCatalog(signal) } })
    const persist = input => session.append('user/message', input, { surfaceOp: 'append' })
    const run = async (input, { tools = [boardTool], onNativeTurnReady } = {}) => {
      session.append('turn/start', { turn: ++turn })
      session.append('step/start', { turn, step: 1 })
      persist(input)
      for await (const _chunk of adapter.stream({
        sessionId: agent.id, messages: [input], tools, provider: profileRoute('board-fixture'),
        model: codex ? 'fixture' : 'fixture-fast', signal: AbortSignal.timeout(5000), onNativeTurnReady,
      })) {}
      session.append('step/end', { turn, step: 1 })
      session.append('turn/end', { turn, reason: { kind: 'completed' } })
    }
    const first = message('first', 'Single question')
    const second = message('second', 'Continue the review')
    const pending = message('pending', 'WAIT', 'agent-message')
    const correction = message('correction', 'Follow up with QA', 'human')
    await run(first, { tools: [] })
    assert.equal(reads, 0)
    await run(second)
    assert.equal(reads, 1)

    const ready = Promise.withResolvers()
    const active = run(pending, { onNativeTurnReady: ready.resolve })
    let taskId
    try {
      await Promise.race([ready.promise, active.then(() => assert.fail('Turn completed before steering'))])
      taskId = await addTask()
      const outcome = await adapter.steer(agent, correction, AbortSignal.timeout(3000), {
        admit: () => true, accepted: () => persist(correction),
      })
      assert.equal(outcome.status, 'accepted', outcome.error?.message)
    } finally { await active }
    assert.equal(reads, 2)

    const wire = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse)
    const inputOf = row => row.params.input ?? row.params.prompt
    const turns = wire.filter(row => ['turn/start', 'session/prompt'].includes(row.method)).map(inputOf)
    const steers = wire.filter(row => ['turn/steer', '_session/steering'].includes(row.method)).map(inputOf)
    assert.equal(turns.length, 3)
    assert.deepEqual(turns[0], first.content)
    assert.deepEqual(before.taskBoard.openTasks, [])
    assert.deepEqual(turns[1], [...second.content, taskBoardInput({ codex, catalog: before })])
    assert.deepEqual(turns[2], pending.content)
    const after = await readCatalog()
    assert.deepEqual(after.taskBoard.openTasks, [{ ...task, id: taskId }])
    assert.deepEqual(steers, [[...correction.content, taskBoardInput({ codex, steering: true, catalog: after })]])
    const events = session.snapshotEvents()
    assert.deepEqual(events.filter(event => event.type === 'user/message').map(event => event.data.content),
      [first, second, pending, correction].map(input => input.content))
    assert.ok(!JSON.stringify(events).includes(boardHeader))
  } finally {
    await adapter?.close()
    await hub?.close()
    await rm(root, { recursive: true, force: true })
  }
})
