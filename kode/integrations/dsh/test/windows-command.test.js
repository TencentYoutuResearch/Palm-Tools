import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { findExecutable } from '../src/agent-defaults.js'
import { CodexSession } from '../src/codex-session.js'
import { spawnAgent } from '../src/managed-agent-process.js'
import {
  executableName,
  resolveSpawnInvocation,
  windowsBatchCommandLine,
} from '../src/spawn-command.js'

const win = process.platform === 'win32'

const processAlive = pid => {
  try { process.kill(pid, 0); return true } catch { return false }
}

async function waitForDead(pid, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!processAlive(pid)) return true
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  return false
}

async function waitForFile(file, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(file)) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`Timed out waiting for ${file}`)
}

test('non-Windows execution keeps the original command and arguments', () => {
  const args = ['app-server', '--listen', 'stdio://']
  assert.deepEqual(resolveSpawnInvocation('tcodex', args, { platform: 'darwin', env: { PATH: '/usr/bin' } }), {
    command: 'tcodex',
    args,
    windowsVerbatimArguments: false,
    batch: false,
  })
})

test('Windows batch command lines quote special arguments and reject line breaks', () => {
  const line = windowsBatchCommandLine('C:\\Program Files\\Kode\\tcodex.cmd', [
    'app-server',
    'arg with space',
    'a&b',
    'q"uote',
    '%PATH%',
    'tail\\',
  ])
  assert.ok(line.startsWith('"C:\\Program Files\\Kode\\tcodex.cmd"'))
  assert.ok(line.includes('"arg with space"'))
  assert.ok(line.includes('"a&b"'))
  assert.ok(line.includes('"q""uote"'))
  assert.ok(line.includes('"%%cd:~,%PATH%%cd:~,%"'))
  assert.ok(line.endsWith('"tail\\\\"'))
  assert.throws(() => windowsBatchCommandLine('tcodex.cmd', ['ok', 'bad\narg']), /line breaks/)
  assert.throws(() => windowsBatchCommandLine('tcodex.cmd\r', []), /line breaks/)
})

test('Windows resolves npm .cmd shims through cmd.exe and keeps executable names clean', { skip: !win }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode cmd resolve '))
  try {
    const shim = join(root, 'tcodex.cmd')
    await writeFile(shim, '@echo off\r\n')
    const invocation = resolveSpawnInvocation('tcodex', ['app-server', '--listen', 'stdio://'], {
      platform: 'win32',
      env: { PATH: `"${root}";${process.env.PATH ?? ''}`, ComSpec: process.env.ComSpec ?? 'cmd.exe' },
      cwd: tmpdir(),
    })
    assert.equal(invocation.batch, true)
    assert.equal(invocation.command, process.env.ComSpec ?? 'cmd.exe')
    assert.deepEqual(invocation.args.slice(0, 5), ['/d', '/e:on', '/v:off', '/s', '/c'])
    assert.equal(invocation.windowsVerbatimArguments, true)
    assert.ok(invocation.args[5].includes(shim))
    assert.equal(await findExecutable('tcodex', root), shim)
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

test('executableName strips Windows shim extensions', () => {
  assert.equal(executableName('C:\\Users\\dev\\AppData\\Roaming\\npm\\tcodex.cmd'), 'tcodex')
  assert.equal(executableName('/usr/local/bin/tclaude.exe'), 'tclaude')
  assert.equal(executableName('tcodex'), 'tcodex')
})

test('Windows runs .cmd Agent shims with spaces in paths and arguments and reaps the tree', { skip: !win }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode cmd agent '))
  const previousState = process.env.KODE_STATE_HOME
  process.env.KODE_STATE_HOME = root
  try {
    const script = join(root, 'capture.mjs')
    const output = join(root, 'captured.json')
    const shim = join(root, 'capture shim.cmd')
    await writeFile(script, `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(output)}, JSON.stringify({ pid: process.pid, args: process.argv.slice(2) }))\nprocess.stdin.resume()\n`)
    await writeFile(shim, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`)
    const args = ['app-server', 'arg with space', 'a&b', 'q"uote', '%PATH%']
    const state = spawnAgent('capture shim', args, root, { PATH: `${root};${process.env.PATH ?? ''}` })
    try {
      await waitForFile(output)
      const captured = JSON.parse(await readFile(output, 'utf8'))
      assert.deepEqual(captured.args, args)
      assert.equal(processAlive(captured.pid), true)
      await state.close()
      assert.equal(await waitForDead(captured.pid), true, 'closing a batch shim must terminate its Agent process tree')
    } finally { await state.close().catch(() => {}) }
  } finally {
    if (previousState === undefined) delete process.env.KODE_STATE_HOME
    else process.env.KODE_STATE_HOME = previousState
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('Windows Codex protocol starts npm-style .cmd shims and completes a turn', { skip: !win }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode cmd codex '))
  const shim = join(root, 'tcodex.cmd')
  const wrapper = join(root, 'fixture-wrapper.mjs')
  const pidFile = join(root, 'fixture.pid')
  await writeFile(wrapper, `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid))\nawait import(${JSON.stringify(new URL('./fixture-codex-server.js', import.meta.url).href)})\n`)
  await writeFile(shim, `@echo off\r\n"${process.execPath}" "${wrapper}" %*\r\n`)
  const session = new CodexSession({
    executable: 'tcodex',
    env: { PATH: `${root};${process.env.PATH ?? ''}` },
  }, root)
  try {
    const threadId = await session.open({}, [])
    assert.ok(threadId)
    const events = []
    for await (const event of session.turn([{ type: 'text', text: 'hello over cmd' }])) events.push(event)
    assert.ok(events.some(event => event.method === 'item/agentMessage/delta'))
    const fixturePid = Number(readFileSync(pidFile, 'utf8'))
    assert.equal(processAlive(fixturePid), true)
    await session.close()
    assert.equal(await waitForDead(fixturePid), true, 'closing the Codex session must reap the shim child process')
  } finally { await session.close().catch(() => {}) ; await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})
