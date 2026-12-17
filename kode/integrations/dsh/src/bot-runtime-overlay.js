import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { defaultIsolatedHomeFor, defaultSourceHomeFor, ensureIsolatedAgentHome, isolationSpecFor, stripManagedMemoryServer } from './agent-session-isolation.js'
import { permitted, policyFor, targetFor } from './native-extensions.js'

const component = name => typeof name === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.+-]*$/.test(name)
const info = path => lstatSync(path, { throwIfNoEntry: false })
function directory(path) {
  if (info(path)?.isSymbolicLink()) throw new Error(`拒绝通过软链写入伙伴配置：${path}`)
  mkdirSync(path, { recursive: true, mode: 0o700 })
  return path
}
function write(path, text) {
  if (info(path)?.isFile() && readFileSync(path, 'utf8') === text) return
  const temp = `${path}.${randomUUID()}`
  writeFileSync(temp, text, { flag: 'wx', mode: 0o600 })
  renameSync(temp, path)
}
function entries(path) {
  return new Map(existsSync(path) ? readdirSync(path).map(name => [name, join(path, name)]) : [])
}

// Reconcile individual links, not the parent directory. Never replace a real
// file added by the CLI (notably OAuth state and built-in skills).
function mirror(path, desired, prune = true) {
  directory(path)
  for (const [name, link] of entries(path)) {
    if (!info(link)?.isSymbolicLink() || (!prune && !desired.has(name))) continue
    if (readlinkSync(link) !== desired.get(name)) unlinkSync(link)
  }
  for (const [name, to] of desired) {
    if (name === '.' || name === '..' || /[/\\]/.test(name)) throw new Error('无效的插件路径')
    const link = join(path, name)
    if (!info(link)) symlinkSync(to, link)
  }
}

function codex(root, sourceHome, sources, context) {
  const config = join(sourceHome, 'config.toml')
  let text = existsSync(config) ? stripManagedMemoryServer(readFileSync(config, 'utf8'), 'config.toml') : ''
  const plugins = directory(join(root, 'plugins'))
  const cache = directory(join(plugins, 'cache'))
  const shared = entries(join(sourceHome, 'plugins', 'cache'))
  mirror(cache, shared)
  const markets = directory(join(root, 'bot-marketplaces'))
  const active = new Set()
  for (const source of sources) {
    const plugins = source.stagedPlugins?.codex?.filter(row => permitted(source, row, context)) ?? []
    if (!plugins.length || !component(source.id)) continue
    const market = `kode-bot-${source.id}`
    const marketRoot = directory(join(markets, market))
    const index = directory(join(directory(join(marketRoot, '.agents')), 'plugins'))
    const rows = [], paths = new Map()
    text += `\n[marketplaces.${market}]\nsource_type = "local"\nsource = ${JSON.stringify(marketRoot)}\n`
    const marketCache = directory(join(cache, market))
    for (const { name, path } of plugins) {
      const manifest = JSON.parse(readFileSync(join(path, '.codex-plugin/plugin.json'), 'utf8'))
      const version = manifest.version ?? '0.0.0'
      if (!component(name) || !component(version) || paths.has(name)) throw new Error('无效的 Codex 插件标识或版本')
      rows.push({ name, source: { source: 'local', path: `./plugins/${name}` } })
      paths.set(name, path)
      // Codex ignores a symlink at the version level; link its contents instead.
      const versions = directory(join(marketCache, name))
      const folder = join(versions, version)
      active.add(folder)
      mirror(folder, entries(path))
      text += `\n[plugins.${JSON.stringify(`${name}@${market}`)}]\nenabled = true\n`
    }
    mirror(join(marketRoot, 'plugins'), paths)
    write(join(index, 'marketplace.json'), JSON.stringify({ name: market, plugins: rows }))
  }
  // Remove only the links we generated. Do not descend through marketplace
  // symlinks, which point into the user's global Codex cache.
  for (const [market, dir] of entries(markets)) {
    const cached = join(cache, market)
    if (!market.startsWith('kode-bot-') || !info(dir)?.isDirectory() || !info(cached)?.isDirectory()) continue
    let used = false
    for (const [, versions] of entries(cached)) {
      if (!info(versions)?.isDirectory()) continue
      for (const [, version] of entries(versions)) {
        if (active.has(version)) { used = true; continue }
        if (!info(version)?.isDirectory()) continue
        mirror(version, new Map())
        if (!readdirSync(version).length) rmdirSync(version)
      }
    }
    if (!used) mirror(join(dir, 'plugins'), new Map())
  }
  write(join(root, 'config.toml'), text)
}

function antigravity(root, sourceHome, sources, context, skills) {
  const gemini = directory(join(root, '.gemini'))
  const config = directory(join(gemini, 'config'))
  const global = join(dirname(sourceHome), 'config')
  const shared = entries(global)
  for (const key of ['skills', 'plugins', 'config.json', 'projects']) shared.delete(key)
  mirror(config, shared, false)
  const settings = join(global, 'config.json')
  if (existsSync(settings)) write(join(config, 'config.json'), readFileSync(settings, 'utf8'))
  const plugins = entries(join(global, 'plugins'))
  for (const source of sources) {
    for (const row of source.stagedAntigravity ?? []) {
      if (row.target === context.target && permitted(source, row, context)) plugins.set(row.name, row.path)
    }
  }
  mirror(join(config, 'plugins'), plugins)
  mirror(join(config, 'skills'), skills)
  return gemini
}

export function materializeBotOverlay(profile, hub, context, home = homedir()) {
  if (!context?.botId) return profile
  const target = targetFor(profile, hub.profileTargets, hub.targets)
  // Built-in DSH becomes a custom ACP profile after native resolution.
  const spec = target === 'dsh' ? { kind: 'dsh', envVar: 'DSH_AGENTS_HOME', defaultSourceSubdir: '.agents' } : isolationSpecFor(profile)
  if (!spec || !target) return profile
  if (!component(context.botId)) throw new Error('无效的伙伴标识')
  const base = directory(join(directory(join(home, '.kode')), 'bots-runtime'))
  const bot = directory(join(base, context.botId))
  const root = directory(join(directory(join(bot, context.child ? 'child' : 'main')), target))
  const agy = spec.kind === 'antigravity'
  const explicit = profile.env?.[spec.envVar]
  const original = profile.env?.HOME ?? home
  const sourceHome = spec.kind === 'dsh' ? resolve(explicit ?? process.env.DSH_AGENTS_HOME ?? join(original, '.agents'))
    : explicit && explicit !== defaultIsolatedHomeFor(spec.kind) ? resolve(explicit)
    : ['tclaude', 'tcodex'].includes(target) ? join(original, `.${target}`)
      : original !== homedir() ? join(original, spec.defaultSourceSubdir) : defaultSourceHomeFor(spec.kind)
  const sources = (hub.sources ?? []).filter(source => (source.syncedTargets ?? source.targets)?.includes(target))
  const skills = entries(agy ? join(dirname(sourceHome), 'config', 'skills') : profile.env?.KODE_SKILLS_DIR ?? join(sourceHome, 'skills'))
  for (const source of sources) {
    for (const row of source.stagedSkills ?? []) {
      if (!permitted(source, row, context)) continue
      if (agy && source.stagedAntigravity?.some(p => p.target === target && p.packageKey === row.packageKey)) continue
      skills.set(`${source.id}--${row.name}`, row.path)
    }
  }
  for (const { slug } of context.skills ?? []) {
    if (!context.home || !component(slug)) continue
    const path = join(context.home, '.kode/skills', slug)
    if (existsSync(join(path, 'SKILL.md')) && !skills.has(slug)) skills.set(slug, path)
  }
  const isolatedHome = agy ? directory(join(directory(join(root, '.gemini')), 'antigravity-cli')) : root
  if (spec.kind !== 'dsh') ensureIsolatedAgentHome(spec.kind, {
    isolatedHome, sourceHome, aggregateMemoryMcp: true,
    privateEntries: spec.kind === 'codex' ? ['skills', 'plugins', 'config.toml'] : ['skills'],
  })
  const result = { ...profile, botRuntime: { botId: context.botId, child: !!context.child, target }, env: { ...profile.env } }
  if (agy) {
    result.geminiDir = antigravity(root, sourceHome, sources, { ...context, target }, skills)
    delete result.isolatedAppDataDir
  } else {
    mirror(join(root, 'skills'), skills)
    if (spec.kind === 'codex') codex(root, sourceHome, sources, context)
    result.env[spec.envVar] = root
    if (result.env.KODE_SKILLS_DIR) result.env.KODE_SKILLS_DIR = join(root, 'skills')
  }
  return result
}

export function botPluginView(hub, bot, profile) {
  const target = hub?.profileTargets?.[profile?.id] ?? profile?.type
  const plugins = []
  for (const source of hub?.sources ?? []) {
    if (!source.release || !(source.syncedTargets ?? source.targets)?.includes(target)) continue
    const packages = source.packages?.length ? source.packages : [{ name: source.id, skills: source.skills }]
    for (const pkg of packages) {
      const key = pkg.key ?? pkg.path
      const installScope = policyFor(source, key)
      if (!permitted(source, { ...pkg, key }, { botId: bot.id })) continue
      plugins.push({ ...pkg, sourceId: source.id, packageKey: key, installScope, target })
    }
  }
  const counts = Object.fromEntries(['skills', 'mcp', 'hooks', 'commands', 'agents', 'rules'].map(key =>
    [key, plugins.reduce((n, row) => n + (row[key]?.length ?? 0), 0)]))
  counts.plugins = plugins.length
  counts.skills += bot.skills?.length ?? 0
  return { effectivePlugins: plugins, capabilityCounts: counts }
}
