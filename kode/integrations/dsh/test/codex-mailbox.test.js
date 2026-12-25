import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { definesDesktopMailbox, desktopMailboxConfigFiles, desktopMailboxState } from '../src/codex-mailbox.js'

const stdio = '[mcp_servers.kode_sessions]\ncommand = "/usr/bin/kode-sessions-mcp"\n'

function workspace(t, files = {}) {
  const root = mkdtempSync(join(tmpdir(), 'kode-codex-mailbox-config-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  return root
}

test('only a top-level mcp_servers.kode_sessions definition counts, whatever TOML form it takes', () => {
  const defined = [
    '[mcp_servers.kode_sessions]\ncommand = "x"\n',
    '[mcp_servers.kode_sessions.env]\nA = "b"\n',
    '[ mcp_servers . "kode_sessions" ]\n',
    '[mcp_servers]\nkode_sessions = { command = "x" }\n',
    '[mcp_servers]\nkode_sessions.command = "x"\n',
    'mcp_servers.kode_sessions.command = "x"\n',
    'mcp_servers.kode_sessions = { url = "https://example.org/mcp" }\n',
    'mcp_servers = { other = { command = "x" }, kode_sessions = { url = "https://example.org/mcp" } }\n',
    '\uFEFF[mcp_servers]\r\nkode_sessions = { command = "x" }\r\n',
    '[mcp_servers.kode_sessions] # kept for the plain CLI\n',
  ]
  const absent = [
    '',
    '[mcp_servers.memory]\ncommand = "x"\n',
    '# [mcp_servers.kode_sessions]\n# command = "x"\n',
    '[mcp_servers]\n# kode_sessions = { command = "x" }\n',
    '[mcp_servers]\nother = { kode_sessions = { command = "x" } }\n',
    '[mcp_servers]\nother = "[mcp_servers.kode_sessions]"\n',
    'mcp_servers.other.kode_sessions = { command = "x" }\n',
    '[profiles.work.mcp_servers.kode_sessions]\ncommand = "x"\n',
    '[features]\nmcp_servers.kode_sessions.command = "x"\n',
    'instructions = """\n[mcp_servers.kode_sessions]\ncommand = "x"\n"""\n',
    'instructions = \'\'\'\nmcp_servers.kode_sessions = { command = "x" }\n\'\'\'\n',
    '[mcp_servers.kode_sessions_extra]\n',
  ]
  for (const text of defined) assert.equal(definesDesktopMailbox(text), true, text)
  for (const text of absent) assert.equal(definesDesktopMailbox(text), false, text)
  assert.equal(definesDesktopMailbox(undefined), false)
})

test('a config that defines the mailbox licenses the startup and the per-thread disable', t => {
  for (const transport of ['command = "/usr/bin/kode-sessions-mcp"', 'url = "https://example.org/mcp"']) {
    const home = join(workspace(t), 'home')
    mkdirSync(home)
    writeFileSync(join(home, 'config.toml'), `[mcp_servers.kode_sessions]\n${transport}\n`)
    assert.deepEqual(desktopMailboxState({ type: 'codex', executable: 'codex', env: { CODEX_HOME: home } }, tmpdir()), { startup: true, thread: true })
    // An inherited CODEX_HOME reaches the Agent through the Host environment.
    assert.deepEqual(desktopMailboxState({ type: 'codex', executable: 'codex' }, tmpdir(), { env: { CODEX_HOME: home } }), { startup: true, thread: true })
  }
})

test('without a mailbox in any config nothing is overridden', t => {
  const root = workspace(t, { 'home/config.toml': '[mcp_servers.memory]\ncommand = "kode-memory-mcp"\n', 'project/.codex/config.toml': '[mcp_servers.other]\ncommand = "x"\n' })
  const profile = { type: 'codex', executable: 'codex', env: { CODEX_HOME: join(root, 'home') } }
  assert.deepEqual(desktopMailboxState(profile, join(root, 'project')), { startup: false, thread: false })
  // A missing or unreadable home is a config without the server.
  for (const home of ['missing', join('home', 'config.toml')]) {
    assert.deepEqual(desktopMailboxState({ ...profile, env: { CODEX_HOME: join(root, home) } }, join(root, 'project')), { startup: false, thread: false })
  }
})

test('a project-level mailbox is disabled per thread only, because the startup config does not define it', t => {
  const root = workspace(t, { 'project/.codex/config.toml': stdio })
  const profile = { type: 'codex', executable: 'codex', env: {} }
  assert.deepEqual(desktopMailboxState(profile, join(root, 'project')), { startup: false, thread: true })
  // Another workspace does not inherit the project file.
  assert.deepEqual(desktopMailboxState(profile, join(root, 'elsewhere')), { startup: false, thread: false })
})

test('without CODEX_HOME the Codex home follows the executable: .codex, or .tcodex for tcodex', t => {
  const root = workspace(t, { '.codex/config.toml': stdio, '.tcodex/config.toml': '[mcp_servers.kode_sessions]\nurl = "https://example.org/mcp"\n', 'isolated/config.toml': '' })
  const options = { env: {}, home: root }
  const files = profile => desktopMailboxConfigFiles(profile, join(root, 'project'), options)
  const project = join(root, 'project', '.codex', 'config.toml')
  assert.deepEqual(files({ type: 'codex', executable: 'codex' }), { user: [join(root, '.codex', 'config.toml')], project })
  assert.deepEqual(files({ type: 'codex', executable: '/usr/local/bin/tcodex' }), { user: [join(root, '.tcodex', 'config.toml')], project })
  assert.deepEqual(files({ type: 'custom', protocol: 'codex', executable: 'C:\\Tools\\tcodex.cmd' }), { user: [join(root, '.tcodex', 'config.toml')], project })
  // A profile that names no protocol still reads the default Codex home.
  assert.deepEqual(files({}).user, [join(root, '.codex', 'config.toml')])
  // An isolated home is what Codex reads; the home it was copied from is not consulted again.
  assert.deepEqual(files({ type: 'codex', executable: 'codex', env: { CODEX_HOME: join(root, 'isolated') } }).user, [join(root, 'isolated', 'config.toml')])
  assert.deepEqual(desktopMailboxState({ type: 'codex', executable: 'codex', env: { CODEX_HOME: join(root, 'isolated') } }, join(root, 'project'), options), { startup: false, thread: false })
})

test('KODE_CODEX_SOURCE_HOME relocates what isolation copies and is not read as Codex configuration', t => {
  const root = workspace(t, { 'source/config.toml': stdio })
  const state = desktopMailboxState({ type: 'codex', executable: 'codex', env: {} }, join(root, 'project'), { env: { KODE_CODEX_SOURCE_HOME: join(root, 'source') }, home: join(root, 'none') })
  assert.deepEqual(state, { startup: false, thread: false })
})
