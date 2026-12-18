#!/usr/bin/env node
// Dry run by default. --rehearse simulates the old catalog in a temporary HOME.
// Drain sessions, deploy the matching bridge and DSH Host, then run --apply.
// Restart the Host before --verify (includes real agy and Codex registry probes).
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { BackendClient } from '../src/backend-client.js'
import { effectiveCliPath } from '../src/agent-defaults.js'
import { HUB_PATH } from '../src/extension-hub.js'
import { materializeBotOverlay } from '../src/bot-runtime-overlay.js'
import { withNativePlugins } from '../src/native-extensions.js'

export const botIds = ['bot_33eb8a3c9ddb49b7', 'bot_eeff39c26eeb41d7']
const names = ['palm-device-toolkit', 'testx-api']
const installScope = { mode: 'selected', botIds, inheritToChildren: false, includeNonBot: false }
const dirs = ['.agents', '.claude', '.codex', '.codebuddy', '.cursor', '.tcodex', '.tclaude', '.gemini/config']
const stat = path => lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error })
const exec = promisify(execFile)

// Remove just this selector. The palm-device-team marketplace and unrelated
// plugins (including workflow-builder) are not owned by Kode.
export function withoutManualPlugin(text) {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? []
  let skip = false
  return lines.filter(line => {
    if (/^\s*\[/.test(line)) skip = /^\s*\[\s*plugins\s*\.\s*(["'])palm-device-toolkit@palm-device-team\1\s*\]\s*(?:#.*)?$/.test(line.trim())
    return !skip
  }).join('')
}

function select(hub) {
  return names.map(id => {
    const source = hub.sources.find(row => row.id === id)
    assert.ok(source?.release, `Missing synced source ${id}; refusing a partial migration`)
    return source
  })
}

async function inventory(home) {
  const paths = []
  for (const dir of dirs) {
    const root = join(home, dir, 'skills')
    if (!await stat(root)) continue
    for (const name of await readdir(root)) {
      const source = names.find(id => name.startsWith(`${id}--`))
      if (!source) continue
      const path = join(root, name)
      if (!(await stat(path))?.isSymbolicLink()) throw new Error(`Foreign skill left untouched: ${path}`)
      const to = resolve(root, await readlink(path))
      if (!to.includes(`.agent-hub/sources/${source}/releases/`)) throw new Error(`Foreign link left untouched: ${path}`)
      paths.push(path)
    }
  }
  const plugins = join(home, '.gemini/config/plugins')
  for (const name of await stat(plugins) ? await readdir(plugins) : []) {
    const path = join(plugins, name)
    const file = join(path, '.kode-managed-plugin.json')
    if ((await stat(path))?.isDirectory() && (await stat(file))?.isFile()) {
      const marker = JSON.parse(await readFile(file, 'utf8'))
      if (names.includes(marker.source)) { paths.push(path); continue }
    }
    assert.ok(!names.includes(name), `Foreign agy plugin: ${path}`)
  }
  return paths
}

async function verify(home, hub, roster, config, probe = false) {
  const sources = select(hub)
  assert.deepEqual(await inventory(home), [], 'Global skill links or agy installs remain')
  assert.equal(withoutManualPlugin(config) === config, true, 'Manual plugin still enabled')
  const managed = /^\s*\[(?:marketplaces\.["']?kode-(?:palm-device-toolkit|testx-api)|plugins\..*@kode-(?:palm-device-toolkit|testx-api))["']?\s*\]/m
  assert.ok(!managed.test(config), 'Global Codex selector remains')
  const tcodex = join(home, '.tcodex/config.toml')
  if (await stat(tcodex)) assert.ok(!managed.test(await readFile(tcodex, 'utf8')), 'Global TCodex selector remains')
  for (const source of sources) {
    assert.deepEqual(source.installScope, installScope)
    assert.ok(!source.error && !source.links?.length && !source.codexInstalled?.length && !source.codexMarketplace)
    assert.ok(!source.tcodexNative?.codexInstalled?.length && !source.tcodexNative?.codexMarketplace)
    for (const pkg of source.packages ?? []) assert.deepEqual(pkg.installScope, installScope)
    assert.ok(Object.values(source.plugins ?? {}).every(rows => !rows.length))
    assert.ok(source.stagedSkills?.length || Object.values(source.stagedPlugins ?? {}).some(rows => rows.length))
  }
  const targets = new Set(sources.flatMap(s => s.syncedTargets ?? s.targets))
  const rows = []
  for (const bot of [...roster.bots, null]) {
    for (const child of bot ? [false, true] : [false]) {
      const context = bot && { botId: bot.id, child, skills: bot.skills, home: roster.homes[bot.id] }
      const expected = !child && botIds.includes(bot?.id)
      const observed = new Set(), checked = new Set()
      for (const [id, target] of Object.entries(hub.profileTargets)) {
        if (!targets.has(target) || !dirs.includes(`.${target}`) && !['antigravity', 'dsh'].includes(target)) continue
        const type = target === 'tcodex' ? 'codex' : target === 'tclaude' ? 'claude' : target
        const native = withNativePlugins({ id, type }, hub.sources, hub.profileTargets, hub.targets, context)
        const profile = materializeBotOverlay(native, hub, context, home)
        const root = profile.geminiDir ? join(profile.geminiDir, 'config') :
          profile.env?.CODEX_HOME ?? profile.env?.CLAUDE_CONFIG_DIR ?? profile.env?.CODEBUDDY_CONFIG_DIR ?? profile.env?.CURSOR_CONFIG_DIR ?? profile.env?.DSH_AGENTS_HOME
        if (probe && !checked.has(target) && ['codex', 'antigravity'].includes(target)) {
          const agy = type === 'antigravity'
          const env = { PATH: effectiveCliPath(), HOME: agy && root ? resolve(root, '../..') : home, CODEX_HOME: profile.env?.CODEX_HOME ?? join(home, '.codex') }
          const cliOptions = { env, cwd: home, timeout: 20000 }
          const { stdout } = await exec(agy ? 'agy' : 'codex', ['plugin', 'list', '--json'], cliOptions)
          const list = JSON.parse(stdout)
          assert.equal((agy ? list : list.installed).some(p => p.name === names[0] && p.enabled), expected, `${bot?.id ?? 'ordinary'} ${target}`)
          if (!agy) {
            const label = `${bot?.id ?? 'ordinary'} ${target}`
            const mcp = await exec('codex', ['mcp', 'list', '--json'], cliOptions).catch(() => {
              throw new Error(`${label}: Codex MCP registry probe failed`)
            })
            const servers = JSON.parse(mcp.stdout)
            for (const name of ['gongfeng', 'tapd_taihu']) {
              assert.equal(servers.some(server => server.name === name && server.enabled), expected, `${label}: ${name} MCP loaded`)
            }
          }
          checked.add(target)
        }
        for (const source of sources) {
          if (!(source.syncedTargets ?? source.targets).includes(target)) continue
          for (const skill of source.stagedSkills ?? []) {
            const agy = type === 'antigravity' && source.stagedAntigravity?.find(p => p.target === target && p.packageKey === skill.packageKey)
            const path = agy ? join(root ?? join(home, '.gemini/config'), 'plugins', agy.name)
              : join(root ?? join(home, type === 'antigravity' ? '.gemini/config' : type === 'dsh' ? '.agents' : `.${target}`), 'skills', `${source.id}--${skill.name}`)
            assert.equal(Boolean(await stat(path)), expected, path)
            if (expected) observed.add(source.id)
          }
          for (const plugin of source.stagedPlugins?.[type] ?? []) {
            if (type === 'antigravity') continue
            const present = type === 'codex'
              ? (root ? await readFile(join(root, 'config.toml'), 'utf8') : config).includes(`${plugin.name}@kode-bot-${source.id}`)
              : Boolean(profile.args?.includes(plugin.path))
            assert.equal(present, expected, `${id} ${plugin.name}`)
            if (expected) observed.add(source.id)
          }
        }
      }
      assert.deepEqual([...observed].sort(), expected ? names : [])
      if (probe) assert.equal(checked.size, 2, 'Missing Codex or Antigravity profile')
      rows.push({ bot: bot?.id ?? 'ordinary', child, plugins: [...observed] })
    }
  }
  return rows
}

// Rehearse against the installed, pre-scope catalog. The two CLI list commands
// run only inside a disposable HOME: no login, chat, real uninstall or edit.
async function rehearse(home, current, roster) {
  const sandbox = await mkdtemp(join(tmpdir(), 'kode-scope-rehearsal-'))
  try {
    const sources = structuredClone(select(current))
    for (const source of sources) {
      source.installScope = installScope
      source.packageScopes = {}
      for (const pkg of source.packages ?? []) pkg.installScope = installScope
      source.stagedPlugins = source.plugins
      source.plugins = {}
      source.stagedAntigravity = []
      for (const p of [...source.stagedPlugins.antigravity ?? [], ...source.stagedPlugins.claude ?? []]) {
        const path = join(home, '.gemini/config/plugins', p.name)
        if (!await stat(path) || source.stagedAntigravity.some(row => row.path === path)) continue
        const marker = JSON.parse(await readFile(join(path, '.kode-managed-plugin.json'), 'utf8'))
        assert.equal(marker.source, source.id)
        source.stagedAntigravity.push({ name: p.name, path, target: 'antigravity', packageKey: marker.package })
      }
      source.stagedSkills = (source.skills ?? []).map(name => {
        const link = source.links.find(row => row.path.endsWith(`/${source.id}--${name}`))
        assert.ok(link, `Missing legacy link for ${name}`)
        const owner = source.stagedAntigravity.find(row => name.startsWith(`${row.packageKey.replaceAll('/', '--')}--`))
        return { name, path: link.to, packageKey: owner?.packageKey }
      })
      source.links = []
      for (const key of ['codexInstalled', 'codexMarketplace', 'tcodexNative']) delete source[key]
    }
    await mkdir(join(sandbox, '.codex'))
    return await verify(sandbox, { ...current, sources }, roster, '', true)
  } finally { await rm(sandbox, { recursive: true, force: true }) }
}

export async function converge(backend, home, mode = 'dry-run') {
  let hub = await backend.call(HUB_PATH)
  const roster = await backend.call('/api/v1/messaging/workbench/bots')
  for (const id of botIds) assert.ok(roster.bots.some(bot => bot.id === id), `Missing bot ${id}`)
  const sources = select(hub)
  const path = join(home, '.codex/config.toml')
  const config = await readFile(path, 'utf8')
  const managed = await inventory(home)
  const summary = { mode, supported: hub.capabilities?.botScopedPlugins === true, bots: roster.bots.length,
    sources: sources.map(s => ({ id: s.id, targets: s.syncedTargets ?? s.targets,
      packages: s.packages?.map(pkg => ({ key: pkg.path, enabled: pkg.enabled })),
      registered: [s.codexMarketplace, s.tcodexNative?.codexMarketplace].filter(Boolean) })),
    copies: roster.bots.map(bot => ({ id: bot.id, backend: bot.backend_key,
      count: bot.skills?.filter(row => names.some(id => row.slug.startsWith(`${id}--`))).length ?? 0 })),
    managed: managed.length, manual: withoutManualPlugin(config) !== config }
  if (mode === 'dry-run') return summary
  if (mode === 'rehearse') return { ...summary, matrix: await rehearse(home, hub, roster) }
  assert.ok(summary.supported && hub.capabilities.inheritToChildrenToggle, 'Deploy the new kode-session-server first')
  if (mode === 'apply') {
    assert.ok((await stat(path)).isFile(), 'Refuse to replace symlinked config')
    const backups = join(home, '.kode/backups')
    await mkdir(backups, { recursive: true, mode: 0o700 })
    const backup = await mkdtemp(join(backups, 'plugin-scope-'))
    summary.backup = backup
    console.error(`Backup: ${backup}`)
    const skills = roster.bots.map(({ id, skills }) => ({ id, skills }))
    await writeFile(join(backup, 'state.json'), JSON.stringify({ sources, managed, botIds, skills }, null, 2), { mode: 0o600 })
    for (const item of [...managed, path, join(home, '.tcodex/config.toml'), join(home, '.gemini/config/config.json'),
      ...['.codex', '.tcodex'].flatMap(dir => names.map(id => join(home, dir, 'plugins/cache', `kode-${id}`)))]) {
      if (await stat(item)) await cp(item, join(backup, item.slice(home.length + 1)), { recursive: true, verbatimSymlinks: true })
    }
    for (const source of sources) {
      const { id, release } = source
      hub = await backend.call(HUB_PATH, { action: 'set-source-scope', id, release, installScope })
      for (const packageKey of Object.keys(source.packageScopes ?? {})) {
        hub = await backend.call(HUB_PATH, { action: 'set-package-scope', id, release, packageKey, installScope: null })
      }
      const updated = hub.sources.find(row => row.id === id)
      for (const conflict of updated.conflicts ?? []) {
        if (botIds.includes(conflict.botId) && conflict.skillSlug.startsWith(`${id}--`)) {
          hub = await backend.call(HUB_PATH, { ...conflict, action: 'resolve-skill-conflict', strategy: 'prefer-plugin' })
        }
      }
    }
    const current = await readFile(path, 'utf8')
    const next = withoutManualPlugin(current)
    if (next !== current) {
      const tmp = `${path}.${randomUUID()}`
      await writeFile(tmp, next, { mode: 0o600, flag: 'wx' })
      assert.ok(current === await readFile(path, 'utf8'), 'Concurrent Codex edit; rerun migration')
      await rename(tmp, path)
    }
    hub = await backend.call(HUB_PATH)
  }
  const fresh = await backend.call('/api/v1/messaging/workbench/bots')
  summary.matrix = await verify(home, hub, fresh, await readFile(path, 'utf8'), mode === 'verify')
  return summary
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const home = homedir()
  const mode = (process.argv[2] ?? '--dry-run').replace(/^--/, '')
  assert.ok(['dry-run', 'rehearse', 'apply', 'verify'].includes(mode))
  const file = process.env.KODE_WORKBENCH_CONNECTION ?? join(home, process.platform === 'darwin'
    ? 'Library/Application Support/kode/workbench-connection.json' : '.config/kode/workbench-connection.json')
  const connection = JSON.parse(await readFile(file, 'utf8'))
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(new URL(connection.url).hostname), 'Local Host required')
  const backend = new BackendClient(connection.url, (await readFile(connection.token_file, 'utf8')).trim())
  console.log(JSON.stringify(await converge(backend, home, mode), null, 2))
}
