import { lstatSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, extname, join, resolve } from 'node:path'
import { isolationSpecFor } from './agent-session-isolation.js'
import { permitted, policyFor } from './native-extensions.js'

const component = value => typeof value === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.+-]*$/.test(value)
const threadKey = value => typeof value === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(value) && !value.includes('..')
const lstat = path => lstatSync(path, { throwIfNoEntry: false })
const isRealDir = path => {
  const stat = lstat(path)
  return Boolean(stat && !stat.isSymbolicLink() && stat.isDirectory())
}
const isRealFile = path => {
  const stat = lstat(path)
  return Boolean(stat && !stat.isSymbolicLink() && stat.isFile())
}

function executableStem(profile) {
  const leaf = typeof profile.executable === 'string' ? profile.executable.replace(/[/\\]+$/, '').split(/[/\\]/).pop() : ''
  return leaf ? basename(leaf, extname(leaf)).toLowerCase() : ''
}

function hasJsonlInProjects(root, threadId) {
  const projects = join(root, 'projects')
  if (!isRealDir(projects)) return false
  let entries
  try { entries = readdirSync(projects, { withFileTypes: true }) } catch { return false }
  const filename = `${threadId}.jsonl`
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    if (isRealFile(join(projects, entry.name, filename))) return true
  }
  return false
}

function hasCodexRollout(root, threadId) {
  const suffix = `-${threadId}.jsonl`
  const exact = `${threadId}.jsonl`
  const scan = (dir, depth) => {
    if (!isRealDir(dir)) return false
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return false }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      if (entry.isFile() && (entry.name.endsWith(suffix) || entry.name === exact)) return true
      if (depth > 0 && entry.isDirectory() && scan(join(dir, entry.name), depth - 1)) return true
    }
    return false
  }
  return scan(join(root, 'sessions'), 4) || scan(join(root, 'archived_sessions'), 1)
}

function hasLegacyThread(kind, root, threadId) {
  if (kind === 'antigravity') {
    return isRealFile(join(root, '.gemini', 'antigravity-cli', 'conversations', `${threadId}.db`))
  }
  if (kind === 'codex') return hasCodexRollout(root, threadId)
  if (kind === 'claude') return hasJsonlInProjects(root, threadId)
  if (kind === 'cursor') {
    return Boolean(lstat(join(root, 'acp-sessions', threadId)) || lstat(join(root, 'chats', threadId)))
  }
  if (kind === 'codebuddy') return hasJsonlInProjects(root, threadId)
  return false
}

function hasCurrentThread(kind, profile, home, threadId) {
  const stem = executableStem(profile)
  if (kind === 'antigravity') {
    const gemini = resolve(profile.geminiDir || join(home, '.gemini'))
    const appData = profile.isolatedAppDataDir || 'antigravity-cli'
    return isRealFile(join(gemini, appData, 'conversations', `${threadId}.db`))
  }
  if (kind === 'codex') {
    const root = resolve(profile.env?.CODEX_HOME || join(home, stem === 'tcodex' ? '.tcodex' : '.codex'))
    return hasCodexRollout(root, threadId)
  }
  if (kind === 'claude') {
    const root = resolve(profile.env?.CLAUDE_CONFIG_DIR || join(home, stem === 'tclaude' ? '.tclaude' : '.claude'))
    return hasJsonlInProjects(root, threadId)
  }
  if (kind === 'cursor') {
    const root = resolve(profile.env?.CURSOR_CONFIG_DIR || join(home, '.cursor'))
    return Boolean(lstat(join(root, 'acp-sessions', threadId)) || lstat(join(root, 'chats', threadId)))
  }
  if (kind === 'codebuddy') {
    const root = resolve(profile.env?.CODEBUDDY_CONFIG_DIR || join(home, '.codebuddy'))
    return hasJsonlInProjects(root, threadId)
  }
  return true
}

function legacyTargetsFor(kind, profile) {
  const stem = executableStem(profile)
  if (kind === 'codex') return stem === 'tcodex' ? ['tcodex', 'codex'] : ['codex', 'tcodex']
  if (kind === 'claude') return stem === 'tclaude' ? ['tclaude', 'claude'] : ['claude', 'tclaude']
  return [kind]
}

// Read-only fallback for bot conversations created before protocol-boundary
// isolation (commit 35e0385b) whose native threads still live under
// ~/.kode/bots-runtime/<botId>/<main|child>/<target>. Never creates files.
export function withLegacyBotRuntime(profile, context, threadId, home = homedir()) {
  if (!context?.botId || !component(context.botId) || !threadKey(threadId)) return profile
  const spec = isolationSpecFor(profile)
  if (!spec) return profile
  const kodeDir = join(home, '.kode')
  const baseDir = join(kodeDir, 'bots-runtime')
  const botDir = join(baseDir, context.botId)
  if (!isRealDir(kodeDir) || !isRealDir(baseDir) || !isRealDir(botDir)) return profile
  if (hasCurrentThread(spec.kind, profile, home, threadId)) return profile
  const slots = context.child ? ['child', 'main'] : ['main', 'child']
  const targets = legacyTargetsFor(spec.kind, profile)
  for (const slot of slots) {
    const slotDir = join(botDir, slot)
    if (!isRealDir(slotDir)) continue
    for (const target of targets) {
      const overlay = join(slotDir, target)
      if (!isRealDir(overlay) || !hasLegacyThread(spec.kind, overlay, threadId)) continue
      if (spec.kind === 'antigravity') {
        const result = { ...profile, geminiDir: join(overlay, '.gemini') }
        delete result.isolatedAppDataDir
        return result
      }
      return { ...profile, env: { ...profile.env, [spec.envVar]: overlay } }
    }
  }
  return profile
}

export function botPluginView(hub, bot, profile) {
  const target = hub?.profileTargets?.[profile?.id] ?? profile?.type
  const plugins = []
  for (const source of hub?.sources ?? []) {
    if (!source.release) continue
    const nativeTarget = (source.syncedTargets ?? source.targets)?.includes(target)
    const packages = source.packages?.length ? source.packages : [{ name: source.id, skills: source.skills }]
    for (const pkg of packages) {
      const key = pkg.key ?? pkg.path
      const installScope = policyFor(source, key)
      if (!permitted(source, { ...pkg, key }, { botId: bot.id })) continue
      if (installScope.mode === 'selected') {
        if (!pkg.skills?.length && !pkg.mcp?.length) continue
        plugins.push({ ...pkg, hooks: [], commands: [], agents: [], rules: [], sourceId: source.id, packageKey: key, installScope, target })
      } else if (nativeTarget) {
        plugins.push({ ...pkg, sourceId: source.id, packageKey: key, installScope, target })
      }
    }
  }
  const counts = Object.fromEntries(['skills', 'mcp', 'hooks', 'commands', 'agents', 'rules'].map(key =>
    [key, plugins.reduce((n, row) => n + (row[key]?.length ?? 0), 0)]))
  counts.plugins = plugins.length
  counts.skills += bot.skills?.length ?? 0
  return { effectivePlugins: plugins, capabilityCounts: counts }
}
