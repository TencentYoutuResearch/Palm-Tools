import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, chmod, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, delimiter } from 'node:path'
import { AgentProfiles } from '../src/agent-profiles.js'
import { agentDefaults, builtinProfiles, defaultCliSearchDirs, effectiveCliPath } from '../src/agent-defaults.js'

test('Host defaults resolve installed CLIs and stay separate from custom configuration CRUD', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-default-agents-'))
  try {
    const executable = name => process.platform === 'win32' ? `${name}.cmd` : name
    for (const name of ['codex', 'claude', 'codebuddy', 'cursor-agent', 'agy']) {
      const file = join(root, executable(name)); await writeFile(file, '#!/bin/sh\nexit 0\n'); await chmod(file, 0o700)
    }
    const types = await agentDefaults(root)
    assert.equal(types.cursor.executable, join(root, executable('cursor-agent')), 'never use the Cursor GUI launcher')
    assert.equal(types.codex.executable, join(root, executable('codex')))
    assert.equal(types.codebuddy.executable, join(root, executable('codebuddy')))
    assert.equal(types.antigravity.executable, join(root, executable('agy')))
    const profiles = await new AgentProfiles(join(root, 'profiles.json')).open()
    await profiles.ensureBuiltins(builtinProfiles(types))
    assert.equal(profiles.list().filter(p => p.origin === 'builtin').length, 6)
    assert.equal(profiles.list().filter(p => p.origin === 'custom').length, 0)
    const custom = await profiles.save({ name: 'Company Codex', type: 'codex', executable: 'tcodex', origin: 'builtin' })
    assert.equal(custom.origin, 'custom', 'API inputs cannot grant built-in status')
    await profiles.bind('active', custom.id)
    await profiles.ensureBuiltins(builtinProfiles(await agentDefaults(`${root}${delimiter}/missing`)))
    assert.equal(profiles.get(custom.id).executable, 'tcodex')
    await assert.rejects(profiles.remove('builtin-codex'), /不能删除/)
    await assert.rejects(profiles.save({ ...profiles.get('builtin-codex'), executable: 'replacement' }), /不能修改/)
    await profiles.remove(custom.id)
    assert.equal(profiles.binding('active').profile.executable, 'tcodex')
    const reopened = await new AgentProfiles(profiles.path).open()
    assert.equal(reopened.get('builtin-codex').origin, 'builtin')
    assert.equal(reopened.list().filter(p => p.origin === 'custom').length, 0)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('effectiveCliPath preserves user PATH order and appends managed, Homebrew and nvm bins', { skip: process.platform === 'win32' }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'kode-cli-home-'))
  try {
    const legacyBin = process.platform === 'darwin'
      ? join(home, 'Library', 'Application Support', 'kode', 'extensions', 'data', 'kode.new-ui', 'node-runtime', 'v24.22.3', 'bin')
      : join(home, '.local', 'share', 'kode', 'extensions', 'data', 'kode.new-ui', 'node-runtime', 'v24.22.3', 'bin')
    await mkdir(legacyBin, { recursive: true })
    const nvmRoot = join(home, '.nvm')
    const nvmBin = join(nvmRoot, 'versions/node/v24.22.2/bin')
    await mkdir(nvmBin, { recursive: true })
    const prevXdg = process.env.XDG_DATA_HOME
    const prevPrefix = process.env.KODE_CLI_PREFIX
    const prevPath = process.env.PATH
    const prevNvm = process.env.NVM_DIR
    try {
      delete process.env.XDG_DATA_HOME
      delete process.env.KODE_CLI_PREFIX
      process.env.PATH = '/user/first:/usr/bin'
      process.env.NVM_DIR = nvmRoot
      const dirs = defaultCliSearchDirs(home)
      assert.equal(dirs[0], join(home, '.local', 'bin'))
      assert.ok(dirs.includes(legacyBin))
      const parts = effectiveCliPath(undefined, { home }).split(delimiter)
      assert.equal(parts[0], '/user/first')
      assert.ok(parts.indexOf('/user/first') < parts.indexOf(join(home, '.local', 'bin')))
      assert.ok(parts.indexOf(join(home, '.local', 'bin')) < parts.indexOf(legacyBin))
      assert.ok(parts.indexOf(nvmBin) > parts.indexOf(legacyBin))
      if (process.platform === 'darwin') {
        for (const bin of ['/opt/homebrew/bin', '/usr/local/bin']) assert.ok(parts.indexOf(bin) > parts.indexOf(legacyBin))
      }
      // Explicit PATH stays isolated without host fallbacks.
      assert.equal(effectiveCliPath('/explicit/only', { home }), '/explicit/only')
    } finally {
      if (prevXdg === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = prevXdg
      if (prevPrefix === undefined) delete process.env.KODE_CLI_PREFIX; else process.env.KODE_CLI_PREFIX = prevPrefix
      process.env.PATH = prevPath
      if (prevNvm === undefined) delete process.env.NVM_DIR; else process.env.NVM_DIR = prevNvm
    }
  } finally { await rm(home, { recursive: true, force: true }) }
})
