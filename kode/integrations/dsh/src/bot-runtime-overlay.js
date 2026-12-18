import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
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

const originFile = '.kode-overlay-origin'
function copyOrigin(path) {
  const origin = join(path, originFile)
  if (info(path)?.isDirectory() && info(origin)?.isFile()) return readFileSync(origin, 'utf8')
}

function removePluginCopy(path) {
  if (!info(path)?.isDirectory()) return
  // Pre-copy overlays owned the version directory but only put links inside it.
  if (copyOrigin(path) || [...entries(path).values()].every(entry => info(entry)?.isSymbolicLink())) {
    rmSync(path, { recursive: true })
  }
}

function copyPlugin(path, source) {
  // Staged release paths are immutable. A new release can keep the same
  // plugin version, so the origin, rather than the version, identifies a copy.
  if (copyOrigin(path) === source) return
  const root = realpathSync(source)
  const temp = mkdtempSync(join(dirname(path), '.kode-plugin-'))
  function copyTree(from, to) {
    for (const [name, entry] of entries(from)) {
      const dest = join(to, name)
      const meta = info(entry)
      if (meta?.isDirectory()) copyTree(entry, directory(dest))
      else if (meta?.isFile()) copyFileSync(entry, dest)
      else if (meta?.isSymbolicLink()) {
        if (name === 'node_modules') {
          // The backend installer may mount dependencies from its shared npm
          // store. Keep the mount without walking or duplicating that store.
          symlinkSync(resolve(dirname(entry), readlinkSync(entry)), dest, 'junction')
          continue
        }
        const target = realpathSync(entry)
        const within = relative(root, target)
        if (within === '..' || within.startsWith('..' + sep) || isAbsolute(within)) throw new Error('Codex plugin link escapes its package')
        const rebased = relative(dirname(dest), join(temp, within)) || '.'
        symlinkSync(rebased, dest, statSync(target).isDirectory() ? 'dir' : 'file')
      } else throw new Error('Unsupported entry in Codex plugin package')
    }
  }
  try {
    copyTree(root, temp)
    writeFileSync(join(temp, originFile), source, { flag: 'wx', mode: 0o600 })
    if (info(path)?.isSymbolicLink()) unlinkSync(path)
    removePluginCopy(path)
    renameSync(temp, path)
  } finally { rmSync(temp, { recursive: true, force: true }) }
}

function pruneEmpty(path) {
  if (info(path)?.isDirectory() && !readdirSync(path).length) rmdirSync(path)
}

function codex(root, sourceHome, sources, context) {
  const config = join(sourceHome, 'config.toml')
  let text = existsSync(config) ? stripManagedMemoryServer(readFileSync(config, 'utf8'), 'config.toml') : ''
  const plugins = directory(join(root, 'plugins'))
  const cache = directory(join(plugins, 'cache'))
  const shared = entries(join(sourceHome, 'plugins', 'cache'))
  for (const name of shared.keys()) if (name.startsWith('kode-bot-')) shared.delete(name)
  mirror(cache, shared)
  const markets = directory(join(root, 'bot-marketplaces'))
  const active = new Set()
  for (const source of sources) {
    const plugins = source.stagedPlugins?.codex?.filter(row => permitted(source, row, context)) ?? []
    if (!plugins.length || !component(source.id)) continue
    const market = `kode-bot-${source.id}`
    const marketRoot = directory(join(markets, market))
    const index = directory(join(directory(join(marketRoot, '.agents')), 'plugins'))
    const rows = [], names = new Set()
    const marketPlugins = directory(join(marketRoot, 'plugins'))
    text += `\n[marketplaces.${market}]\nsource_type = "local"\nsource = ${JSON.stringify(marketRoot)}\n`
    const marketCache = directory(join(cache, market))
    for (const { name, path } of plugins) {
      const manifest = JSON.parse(readFileSync(join(path, '.codex-plugin/plugin.json'), 'utf8'))
      const version = manifest.version ?? '0.0.0'
      if (!component(name) || !component(version) || names.has(name)) throw new Error('无效的 Codex 插件标识或版本')
      rows.push({ name, source: { source: 'local', path: `./plugins/${name}` } })
      names.add(name)
      const marketPlugin = join(marketPlugins, name)
      const versions = directory(join(marketCache, name))
      const folder = join(versions, version)
      // Both the registry and the loader require manifests rooted in the install.
      active.add(marketPlugin)
      active.add(folder)
      copyPlugin(marketPlugin, path)
      copyPlugin(folder, path)
      text += `\n[plugins.${JSON.stringify(`${name}@${market}`)}]\nenabled = true\n`
    }
    write(join(index, 'marketplace.json'), JSON.stringify({ name: market, plugins: rows }))
  }
  // Shared cache entries are symlinks. Reconcile only Kode's generated markets.
  for (const [market, dir] of entries(markets)) {
    const cached = join(cache, market)
    if (!market.startsWith('kode-bot-') || !info(dir)?.isDirectory()) continue
    if (info(cached)?.isDirectory()) {
      for (const versions of entries(cached).values()) {
        if (!info(versions)?.isDirectory()) continue
        for (const version of entries(versions).values()) {
          if (!active.has(version)) removePluginCopy(version)
        }
        pruneEmpty(versions)
      }
      pruneEmpty(cached)
    }
    const local = join(dir, 'plugins')
    if (!info(local)?.isDirectory()) continue
    let used = false
    for (const plugin of entries(local).values()) {
      if (active.has(plugin)) used = true
      else if (info(plugin)?.isSymbolicLink()) unlinkSync(plugin)
      else if (copyOrigin(plugin)) removePluginCopy(plugin)
    }
    if (!used) {
      const agents = join(dir, '.agents')
      const index = join(agents, 'plugins')
      const manifest = join(index, 'marketplace.json')
      if (info(agents)?.isDirectory() && info(index)?.isDirectory() && info(manifest)?.isFile()) {
        const catalog = JSON.parse(readFileSync(manifest, 'utf8'))
        if (catalog.name === basename(dir)) unlinkSync(manifest)
        pruneEmpty(index)
        pruneEmpty(agents)
      }
      pruneEmpty(local)
      pruneEmpty(dir)
    }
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
  const leaf = typeof profile.executable === 'string' ? profile.executable.replace(/[/\\]+$/, '').split(/[/\\]/).pop() : ''
  const stem = leaf ? basename(leaf, extname(leaf)) : ''
  const tclaude = target === 'tclaude' || (spec.kind === 'claude' && stem === 'tclaude')
  const sourceHome = spec.kind === 'dsh' ? resolve(explicit ?? process.env.DSH_AGENTS_HOME ?? join(original, '.agents'))
    : explicit && explicit !== defaultIsolatedHomeFor(spec.kind) ? resolve(explicit)
    : tclaude ? join(original, '.tclaude')
    : target === 'tcodex' ? join(original, '.tcodex')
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
  if (spec.kind !== 'dsh') {
    const overlayKind = target === 'tcodex' || (spec.kind === 'codex' && stem === 'tcodex') ? 'tcodex'
      : tclaude ? 'tclaude'
        : spec.kind
    write(join(root, '.kode-overlay-kind'), overlayKind)
    ensureIsolatedAgentHome(spec.kind, {
      isolatedHome, sourceHome, aggregateMemoryMcp: true,
      privateEntries: spec.kind === 'codex' ? ['skills', 'plugins', 'config.toml'] : ['skills'],
    })
  }
  const result = { ...profile, botRuntime: { botId: context.botId, child: !!context.child, target }, env: { ...profile.env } }
  if (spec.kind === 'claude') result.botRuntime.claudeSource = sourceHome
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

// Match Claude Agent SDK's project name, including its long-path suffix.
function projectName(cwd) {
  const slug = cwd.replace(/[^a-zA-Z0-9]/g, '-')
  if (slug.length <= 200) return slug
  let hash = 0
  for (let i = 0; i < cwd.length; i++) hash = (31 * hash + cwd.charCodeAt(i)) | 0
  return slug.slice(0, 200) + '-' + Math.abs(hash).toString(36)
}

function linkHistory(source, target, dir) {
  const existing = info(target)
  if (existing && (!existing.isSymbolicLink() || statSync(target, { throwIfNoEntry: false }))) return
  const entry = info(source)
  if (!(dir ? entry?.isDirectory() : entry?.isFile())) return
  if (existing) unlinkSync(target)
  try {
    symlinkSync(source, target, dir ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file')
  } catch (error) {
    // Windows without Developer Mode may disallow file symlinks.
    if (!dir && process.platform === 'win32' && error.code === 'EPERM') {
      copyFileSync(source, target, constants.COPYFILE_EXCL)
    } else if (error.code !== 'EEXIST') throw error
  }
}

// Import only the bound thread, even when several bots share a workspace.
export function prepareClaudeResume(profile, cwd, id) {
  const source = profile.botRuntime?.claudeSource
  if (!source) return true
  if (!component(id)) return false
  const root = profile.env.CLAUDE_CONFIG_DIR
  const names = new Set([projectName(resolve(cwd)), projectName(realpathSync(cwd))])
  for (const slug of names) {
    const dest = directory(join(directory(join(root, 'projects')), slug))
    const src = join(source, 'projects', slug)
    const file = id + '.jsonl'
    if (info(src)?.isDirectory()) {
      linkHistory(join(src, file), join(dest, file), false)
      if (info(join(src, file))?.isFile()) linkHistory(join(src, id), join(dest, id), true)
    }
    if (statSync(join(dest, file), { throwIfNoEntry: false })?.isFile()) return true
  }
  return false
}
