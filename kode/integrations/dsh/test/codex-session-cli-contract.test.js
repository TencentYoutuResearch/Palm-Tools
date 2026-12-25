/**
 * Drives an installed `codex app-server` through CodexSession with a throwaway
 * CODEX_HOME. No turn is started, so the CLI calls no model and needs no
 * credentials. fixture-codex-server.js replays Codex's configuration checks by
 * hand; this file keeps that replay and the adapter true to the real CLI.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { CodexSession } from '../src/codex-session.js'
import { INVALID_MAILBOX_TRANSPORT, INVALID_MAILBOX_TRANSPORT_CODE } from './support/codex-mailbox.js'

/** The Codex binary to drive: an explicit choice, else the first one on PATH. */
function installedCodex(env = process.env) {
  if (env.KODE_TEST_CODEX_EXECUTABLE) return env.KODE_TEST_CODEX_EXECUTABLE
  const names = process.platform === 'win32' ? ['codex.exe', 'codex.cmd', 'codex.bat'] : ['codex']
  for (const directory of (env.PATH ?? '').split(delimiter).filter(Boolean)) {
    for (const name of names) if (existsSync(join(directory, name))) return join(directory, name)
  }
  return undefined
}

const codex = installedCodex()
const skip = codex ? false : 'codex CLI is not installed; set KODE_TEST_CODEX_EXECUTABLE to run this contract'
const timeout = 120000
const signal = () => AbortSignal.timeout(60000)
const managed = { mcp_servers: { kode_sessions: { enabled: false } } }

/** A throwaway home and workspace. `config` and `projectConfig` may depend on the workspace path. */
function workspace(t, config = '', projectConfig = undefined) {
  const root = mkdtempSync(join(tmpdir(), 'kode-codex-cli-contract-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home'), cwd = join(root, 'project')
  mkdirSync(home); mkdirSync(cwd)
  writeFileSync(join(home, 'config.toml'), typeof config === 'function' ? config(cwd) : config)
  if (projectConfig !== undefined) {
    mkdirSync(join(cwd, '.codex'))
    writeFileSync(join(cwd, '.codex', 'config.toml'), projectConfig)
  }
  // Codex resumes a thread from its rollout. A thread that never ran a turn has
  // none, so the session metadata is written by hand.
  const threadId = randomUUID(), version = spawnSync(codex, ['--version'], { encoding: 'utf8' }).stdout.trim().split(' ').pop()
  mkdirSync(join(home, 'sessions', '2026', '01', '01'), { recursive: true })
  writeFileSync(join(home, 'sessions', '2026', '01', '01', `rollout-2026-01-01T00-00-00-${threadId}.jsonl`), `${JSON.stringify({
    timestamp: '2026-01-01T00:00:00.000Z', type: 'session_meta',
    payload: { id: threadId, timestamp: '2026-01-01T00:00:00.000Z', cwd, originator: 'codex_cli_rs', cli_version: version, instructions: 'You are Codex.', source: 'cli' },
  })}\n`)
  return { home, cwd, threadId }
}

const profileOf = (home, args = []) => ({ type: 'codex', executable: codex, args, env: { CODEX_HOME: home } })

/** Records every request a connected session sends, with the rejection it got. */
async function record(session) {
  await session.initialize(signal())
  const calls = []
  const request = session.rpc.request.bind(session.rpc)
  session.rpc.request = (method, params, options) => {
    const call = { method, error: undefined }
    calls.push(call)
    return request(method, params, options).catch(error => { call.error = error.message; throw error })
  }
  return calls
}

const mailboxOverrides = session => session.rpc.child.spawnargs.filter(arg => arg.startsWith('mcp_servers.kode_sessions'))

test('a managed session disables the mailbox in one request each for start, resume and fork', { skip, timeout }, async t => {
  const configurations = [
    ['absent', '', undefined],
    ['stdio', '[mcp_servers.kode_sessions]\ncommand = "/nonexistent/kode-sessions-mcp"\n', { command: '/nonexistent/kode-sessions-mcp' }],
    ['http', '[mcp_servers.kode_sessions]\nurl = "https://example.org/mcp"\n', { url: 'https://example.org/mcp' }],
  ]
  for (const [kind, mailbox, transport] of configurations) {
    await t.test(kind, async t => {
      // A neighbouring setting proves the disable leaves the rest of the config in place.
      const { home, cwd, threadId } = workspace(t, `model_reasoning_effort = "high"\n${mailbox}`)
      const start = new CodexSession(profileOf(home), cwd), resumed = new CodexSession(profileOf(home), cwd), forked = new CodexSession(profileOf(home), cwd)
      try {
        const started = await record(start)
        await start.open({}, [], signal())
        assert.deepEqual(mailboxOverrides(start), transport ? ['mcp_servers.kode_sessions.enabled=false'] : [])
        const read = await start.rpc.request('config/read', {}, { signal: signal() }).catch(error => {
          if (error.rpcCode === -32601) return undefined
          throw error
        })
        if (read) {
          const { config } = read
          assert.equal(config.model_reasoning_effort, 'high', 'the disable must not cost the user its configuration')
          if (!transport) assert.equal(config.mcp_servers?.kode_sessions, undefined)
          else {
            assert.equal(config.mcp_servers.kode_sessions.enabled, false)
            for (const [key, value] of Object.entries(transport)) assert.equal(config.mcp_servers.kode_sessions[key], value)
          }
        }

        const resumedCalls = await record(resumed)
        assert.equal(await resumed.open({ threadId }, [], signal()), threadId)
        const forkedCalls = await record(forked)
        assert.ok(await forked.forkThread(threadId, { canUseLatest: true }, [], signal()))
        for (const [calls, method] of [[started, 'thread/start'], [resumedCalls, 'thread/resume'], [forkedCalls, 'thread/fork']]) {
          assert.deepEqual(calls.filter(call => call.method === method).map(call => call.error), [undefined], `${method} is accepted on its first attempt`)
          assert.ok(calls.every(call => call.error === undefined), 'no request is rejected or retried')
        }
      } finally { await Promise.all([start.close(), resumed.close(), forked.close()]) }
    })
  }
})

test('a mailbox that only a project config defines gets no startup override and is disabled per thread', { skip, timeout }, async t => {
  const mailbox = '[mcp_servers.kode_sessions]\ncommand = "/nonexistent/kode-sessions-mcp"\n'
  const projects = [
    // Codex loads the project config of a trusted project, so the entry merges with its transport.
    ['trusted', cwd => `[projects."${cwd}"]\ntrust_level = "trusted"\n`, 1],
    // An untrusted project config stays unloaded: the entry is refused once, then the fallback supplies a transport.
    ['untrusted', () => '', 2],
  ]
  for (const [kind, config, attempts] of projects) {
    await t.test(kind, async t => {
      const { home, cwd } = workspace(t, config, mailbox)
      const session = new CodexSession(profileOf(home), cwd)
      try {
        const calls = await record(session)
        assert.ok(await session.open({}, [], signal()))
        assert.deepEqual(mailboxOverrides(session), [])
        const starts = calls.filter(call => call.method === 'thread/start')
        assert.equal(starts.length, attempts)
        for (const refused of starts.slice(0, -1)) assert.equal(refused.error, `Agent RPC thread/start: ${INVALID_MAILBOX_TRANSPORT}`)
        assert.equal(starts.at(-1).error, undefined)
      } finally { await session.close() }
    })
  }
})

test('Codex refuses a disabled mailbox entry without a transport with the reply the fixture replays', { skip, timeout }, async t => {
  const { home, cwd, threadId } = workspace(t)
  const session = new CodexSession(profileOf(home), cwd)
  try {
    await session.initialize(signal())
    const threads = {
      'thread/start': { cwd, sandbox: 'read-only', approvalPolicy: 'on-request', dynamicTools: [] },
      'thread/resume': { threadId, excludeTurns: true },
      'thread/fork': { threadId, excludeTurns: true },
    }
    for (const [method, params] of Object.entries(threads)) {
      await assert.rejects(session.rpc.request(method, { ...params, config: managed }, { signal: signal() }), error => {
        assert.equal(error.rpcCode, INVALID_MAILBOX_TRANSPORT_CODE)
        assert.equal(error.message, `Agent RPC ${method}: ${INVALID_MAILBOX_TRANSPORT}`)
        return true
      })
    }
  } finally { await session.close() }
  // An override for a server the startup config does not define stops the app-server before it answers.
  const refused = new CodexSession(profileOf(home, ['-c', 'mcp_servers.kode_sessions.enabled=false']), cwd)
  try {
    await assert.rejects(refused.initialize(signal()), /Agent process exited/)
    assert.match(refused.rpc.stderr, /invalid transport/)
  } finally { await refused.close() }
})
