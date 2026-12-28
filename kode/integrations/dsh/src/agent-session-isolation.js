/**
 * Unified isolated session storage materializer for external CLI Agents.
 *
 * Keeps Kode-managed sessions out of each external Agent's native desktop/CLI
 * session list by redirecting session storage into a Kode-owned directory while
 * symlinking shared authentication, configuration, skills, and plugins from the
 * user's default config directory.
 */
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { isGrokExecutable } from './spawn-command.js'
import { join, resolve } from 'node:path'

/// Set on DSH/ACP managed agent processes: the `kode` aggregate MCP already
/// provides all memory_* tools, so the legacy global `memory` sidecar must not
/// start. TUI/PTY sessions never set this and keep their global MCP/Hook config.
export const AGGREGATED_MEMORY_ENV = 'KODE_AGGREGATED_MEMORY_MCP'

/// Per-profile MCP config entries that may declare a legacy `memory` server.
/// In an isolated DSH home these become filtered copies instead of symlinks;
/// the user's global configuration is never modified.
const MCP_CONFIG_ENTRIES = Object.freeze({
  codex: Object.freeze(['config.toml']),
  grok: Object.freeze(['config.toml']),
  codebuddy: Object.freeze(['.codebuddy.json', 'mcp.json']),
  claude: Object.freeze(['.claude.json', 'mcp.json']),
  cursor: Object.freeze(['mcp.json']),
  antigravity: Object.freeze(['mcp_config.json']),
})

export const ISOLATION_SPECS = Object.freeze({
  codex: Object.freeze({
    kind: 'codex',
    mode: 'env',
    envVar: 'CODEX_HOME',
    overrideEnvVar: 'KODE_CODEX_HOME',
    defaultSourceSubdir: '.codex',
    defaultIsolatedSubdir: join('.kode', 'codex-home'),
    sharedEntries: Object.freeze([
      'auth.json',
      'config.toml',
      'AGENTS.md',
      'hooks.json',
      'skills',
      'rules',
      'plugins',
      'vendor_imports',
      'models_cache.json',
      'installation_id',
    ]),
  }),
  codebuddy: Object.freeze({
    kind: 'codebuddy',
    mode: 'env',
    envVar: 'CODEBUDDY_CONFIG_DIR',
    overrideEnvVar: 'KODE_CODEBUDDY_HOME',
    defaultSourceSubdir: '.codebuddy',
    defaultIsolatedSubdir: join('.kode', 'codebuddy-home'),
    sharedEntries: Object.freeze([
      '.codebuddy.json',
      '.credentials.json',
      'settings.json',
      'mcp.json',
      'skills',
      'plugins',
      'hooks',
      'enterprise-plugin-suites',
      'marketplace',
      'skills-marketplace',
      'channels',
      'chat-model-preferences.json',
      'chat-model-preferences-v2.json',
      'ide-memory-settings.json',
      'manual-agents-project',
      'bin',
      'harness',
    ]),
  }),
  claude: Object.freeze({
    kind: 'claude',
    mode: 'env',
    envVar: 'CLAUDE_CONFIG_DIR',
    overrideEnvVar: 'KODE_CLAUDE_HOME',
    defaultSourceSubdir: '.claude',
    defaultIsolatedSubdir: join('.kode', 'claude-home'),
    sharedEntries: Object.freeze([
      '.claude.json',
      '.credentials.json',
      'settings.json',
      'settings.local.json',
      'CLAUDE.md',
      'mcp.json',
      'plugins',
      'skills',
      'agents',
      'commands',
      'hooks',
      'rules',
    ]),
  }),
  grok: Object.freeze({
    kind: 'grok',
    mode: 'env',
    envVar: 'GROK_HOME',
    overrideEnvVar: 'KODE_GROK_ISOLATED_HOME',
    defaultSourceSubdir: '.grok',
    defaultIsolatedSubdir: join('.kode', 'grok-home'),
    sharedEntries: ['auth.json', 'mcp_credentials.json', 'config.toml', 'skills'],
  }),
  cursor: Object.freeze({
    kind: 'cursor',
    mode: 'env',
    envVar: 'CURSOR_CONFIG_DIR',
    overrideEnvVar: 'KODE_CURSOR_HOME',
    defaultSourceSubdir: '.cursor',
    defaultIsolatedSubdir: join('.kode', 'cursor-home'),
    sharedEntries: Object.freeze([
      'auth.json',
      'statsig-cache.json',
      'agent-cli-state.json',
      'cli-config.json',
      'argv.json',
      'hooks.json',
      'mcp.json',
      'plugins',
      'skills',
      'skills-cursor',
      'agents',
      'extensions',
      'sandbox-policies',
    ]),
  }),
  antigravity: Object.freeze({
    kind: 'antigravity',
    mode: 'arg',
    argName: '--app-data-dir',
    appDataDirName: 'kode-antigravity',
    overrideEnvVar: 'KODE_ANTIGRAVITY_HOME',
    defaultSourceSubdir: join('.gemini', 'antigravity-cli'),
    defaultIsolatedSubdir: join('.gemini', 'kode-antigravity'),
    sharedEntries: Object.freeze([
      'mcp_config.json',
      'antigravity-oauth-token',
      'settings.json',
      'builtin',
      'installation_id',
      'bin',
      'plugin_cli_shims',
    ]),
  }),
})

export function isolationKindFor(profile) {
  if (!profile || typeof profile !== 'object') return null
  if (profile.type === 'cursor' && isGrokExecutable(profile.executable, { ...process.env, ...profile.env })) return 'grok'
  if (Object.hasOwn(ISOLATION_SPECS, profile.type)) return profile.type
  if (profile.type === 'custom' && profile.protocol === 'codex') return 'codex'
  return null
}

export function isolationSpecFor(kindOrProfile) {
  const kind = typeof kindOrProfile === 'string' ? kindOrProfile : isolationKindFor(kindOrProfile)
  return kind && Object.hasOwn(ISOLATION_SPECS, kind) ? ISOLATION_SPECS[kind] : null
}

function executableProfileName(profile) {
  const raw = typeof profile?.executable === 'string'
    ? profile.executable.trim().replace(/^["']|["']$/g, '')
    : ''
  return raw ? raw.split(/[\\/]/).pop().replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase() : ''
}

function sourceSubdirFor(kindOrProfile, spec) {
  // tcodex speaks Codex's app-server protocol and honors CODEX_HOME for session
  // state, but its config, skills and plugins live in ~/.tcodex rather than ~/.codex.
  const kind = isolationKindFor(kindOrProfile)
  const name = executableProfileName(kindOrProfile)
  if (kind === 'codex' && name === 'tcodex') return '.tcodex'
  if (kind === 'claude' && name === 'tclaude') return '.tclaude'
  return spec.defaultSourceSubdir
}

export function supportsSessionIsolation(profile) {
  return Boolean(isolationSpecFor(profile))
}

export function hasCustomIsolationOverride(profile) {
  const spec = isolationSpecFor(profile)
  if (!spec) return false
  if (spec.mode === 'env') return Boolean(profile.env?.[spec.envVar]?.trim?.())
  if (spec.mode === 'arg') {
    const args = Array.isArray(profile.args) ? profile.args : []
    return args.some(arg => typeof arg === 'string' && /^--app[-_]data[-_]dir(?:=|$)/.test(arg))
  }
  return false
}

export function defaultSourceHomeFor(kindOrProfile, { home = homedir(), env = process.env } = {}) {
  const spec = isolationSpecFor(kindOrProfile)
  if (!spec) throw new Error('unsupported Agent session isolation type')
  const sourceOverride = env[`KODE_${spec.kind.toUpperCase()}_SOURCE_HOME`]?.trim()
  if (sourceOverride) return resolve(sourceOverride)
  if (spec.mode === 'env') {
    const configured = env[spec.envVar]?.trim()
    if (configured) return resolve(configured)
  }
  return join(home, sourceSubdirFor(kindOrProfile, spec))
}

export function defaultIsolatedHomeFor(kindOrProfile) {
  const spec = isolationSpecFor(kindOrProfile)
  if (!spec) throw new Error('unsupported Agent session isolation type')
  const configured = process.env[spec.overrideEnvVar]?.trim()
  return configured ? resolve(configured) : join(homedir(), spec.defaultIsolatedSubdir)
}

function safeLstat(target) {
  try {
    return lstatSync(target)
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

function filteredMarker(isolatedHome) {
  return join(isolatedHome, '.kode-aggregated-mcp')
}

/// Kode-managed servers that a managed Agent session must not start: the legacy
/// `memory` sidecar, the shared-services bridge and the static desktop mailbox
/// that `kode/integrations/dsh/src/mcp.js` serves to a plain CLI.
const MANAGED_SERVER_NAMES = Object.freeze(['memory', 'kode-shared-services', 'kode_sessions'])

/// Remove only Kode's own MCP servers; foreign same-name servers and all user
/// settings are preserved verbatim.
export function stripManagedMemoryServer(text, entry) {
  function managed(name, command, args = []) {
    if (typeof command !== 'string') return false
    const binary = command.split(/[/\\]/).pop().replace(/\.exe$/i, '').toLowerCase()
    if (name === 'memory') return binary === 'kode-memory-mcp' || (binary === 'kode' && args[0] === '--kode-memory-mcp')
    if (name === 'kode_sessions') {
      return ['kode', 'kode-engine', 'kode-gui'].includes(binary) && args[0] === '--kode-session-mcp'
        || ['node', 'nodejs'].includes(binary) && args.some(arg => /[\\/]dsh[\\/]src[\\/]mcp\.js$/.test(arg))
    }
    return binary === 'shared-session-mcp' || (['kode', 'kode-engine', 'kode-gui'].includes(binary) && args[0] === '--kode-session-mcp')
  }
  if (entry.endsWith('.toml')) {
    const sections = text.split(/(?=^[ \t]*\[)/m)
    const server = section => section.match(/^[ \t]*\[mcp_servers\.(memory|kode-shared-services|kode_sessions)(\.|\])/)
    const owned = new Set()
    for (const section of sections) {
      const header = server(section)
      if (!header || header[2] !== ']') continue
      const command = section.match(/^[ \t]*command\s*=\s*["']([^"'\r\n]+)["']\s*(?:#.*)?$/m)?.[1]
      const arg = section.match(/^[ \t]*args\s*=\s*\[\s*["']([^"']+)["']/m)?.[1]
      if (managed(header[1], command, [arg])) owned.add(header[1])
    }
    return sections.filter(section => !owned.has(server(section)?.[1])).join('')
  }
  let doc
  try { doc = JSON.parse(text) } catch { return text }
  let changed = false
  for (const key of ['mcpServers', 'mcp_servers', 'servers']) {
    const servers = doc?.[key]
    for (const name of MANAGED_SERVER_NAMES) {
      const entry = servers?.[name]
      if (!managed(name, entry?.command, entry?.args ?? [])) continue
      delete servers[name]
      changed = true
    }
  }
  return changed ? `${JSON.stringify(doc, null, 2)}\n` : text
}

function restoreSymlink(sourcePath, targetPath, targetStat, sourceStat) {
  // A real file in the isolated home belongs to the user: never overwrite it.
  if (targetStat && !targetStat.isSymbolicLink()) return
  if (targetStat?.isSymbolicLink()) {
    try { if (resolve(readlinkSync(targetPath)) === sourcePath) return } catch {}
    unlinkSync(targetPath)
  }
  const linkType = process.platform === 'win32' && sourceStat.isDirectory() ? 'junction' : undefined
  symlinkSync(sourcePath, targetPath, linkType)
}

export function ensureIsolatedAgentHome(kindOrProfile, options = {}) {
  const spec = isolationSpecFor(kindOrProfile)
  if (!spec) throw new Error('unsupported Agent session isolation type')
  const isolatedHome = resolve(options.isolatedHome ?? defaultIsolatedHomeFor(spec.kind))
  const sourceHome = resolve(options.sourceHome ?? defaultSourceHomeFor(kindOrProfile))
  mkdirSync(isolatedHome, { recursive: true, mode: 0o700 })
  if (sourceHome === isolatedHome) return isolatedHome

  // Keep kode schemas and root locks private. Other servers may supply
  // pre-generated schemas outside mcp_config.json, so link them individually.
  if (spec.kind === 'antigravity') {
    const cache = join(isolatedHome, 'mcp')
    const shared = join(sourceHome, 'mcp')
    if (safeLstat(cache)?.isSymbolicLink() && resolve(isolatedHome, readlinkSync(cache)) === shared) {
      unlinkSync(cache)
    }
    mkdirSync(cache, { recursive: true, mode: 0o700 })
    if (safeLstat(cache)?.isDirectory() && safeLstat(shared)?.isDirectory()) {
      for (const entry of readdirSync(shared, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || entry.name.toLowerCase() === 'kode' || !entry.isDirectory()) continue
        const target = join(cache, entry.name)
        if (!safeLstat(target)) restoreSymlink(join(shared, entry.name), target, null, entry)
      }
    }
  }
  const aggregate = options.aggregateMemoryMcp === true
  const filteredEntries = MCP_CONFIG_ENTRIES[spec.kind] ?? []
  const marker = filteredMarker(isolatedHome)
  const digest = text => createHash('sha256').update(text).digest('hex')
  let previous = {}
  if (safeLstat(marker)?.isFile()) {
    try { previous = JSON.parse(readFileSync(marker, 'utf8')) ?? {} } catch {}
  }

  const generated = { ...previous }
  for (const entry of filteredEntries) delete generated[entry]
  for (const entry of spec.sharedEntries) {
    // Overlay mounts are real directories (or a private config copy). Never
    // create a symlink to a global directory and then write through it.
    if (options.privateEntries?.includes(entry)) continue
    const external = { '.claude.json': join(homedir(), entry), '.codebuddy.json': join(homedir(), entry),
      'mcp_config.json': join(homedir(), '.gemini', 'config', entry) }[entry]
    const sourcePath = !options.sourceHome && external && !safeLstat(join(sourceHome, entry))
      ? external : join(sourceHome, entry)
    const targetPath = join(isolatedHome, entry)
    const sourceStat = safeLstat(sourcePath)
    const targetStat = safeLstat(targetPath)

    if (filteredEntries.includes(entry) && targetStat?.isFile()) {
      // Only refresh or remove files whose bytes still match our generated copy.
      const current = readFileSync(targetPath, 'utf8')
      if (previous[entry] !== digest(current)) continue
      if (!aggregate || !sourceStat) {
        unlinkSync(targetPath)
        if (sourceStat) restoreSymlink(sourcePath, targetPath, null, sourceStat)
        continue
      }
    }
    if (!sourceStat) {
      if (targetStat?.isSymbolicLink()) {
        try {
          if (resolve(readlinkSync(targetPath)) === sourcePath) unlinkSync(targetPath)
        } catch {}
      }
      continue
    }

    if (aggregate && filteredEntries.includes(entry) && sourceStat.isFile()) {
      const source = readFileSync(sourcePath, 'utf8')
      const filtered = stripManagedMemoryServer(source, entry)
      if (filtered === source) {
        if (targetStat?.isFile()) unlinkSync(targetPath)
        restoreSymlink(sourcePath, targetPath, targetStat?.isSymbolicLink() ? targetStat : null, sourceStat)
        continue
      }
      if (targetStat?.isSymbolicLink()) unlinkSync(targetPath)
      const current = targetStat?.isFile() ? readFileSync(targetPath, 'utf8') : null
      generated[entry] = digest(filtered)
      if (current !== filtered) writeFileSync(targetPath, filtered, { mode: 0o600 })
      continue
    }

    restoreSymlink(sourcePath, targetPath, targetStat, sourceStat)
  }

  if (safeLstat(marker)?.isSymbolicLink()) unlinkSync(marker)
  if (Object.keys(generated).length) writeFileSync(marker, JSON.stringify(generated), { mode: 0o600 })
  else if (safeLstat(marker)?.isFile()) unlinkSync(marker)
  return isolatedHome
}

export function applySessionIsolation(profile, enabled, options = {}) {
  const cloned = structuredClone(profile)
  const spec = isolationSpecFor(cloned)
  const aggregate = options.aggregateMemoryMcp === true
  if (aggregate) cloned.env = { ...(cloned.env ?? {}), [AGGREGATED_MEMORY_ENV]: '1' }
  // Preserve an explicit user choice to disable session isolation; the env
  // signal still prevents the legacy sidecar from activating.
  if (!enabled || !spec) return cloned
  const custom = hasCustomIsolationOverride(cloned)
  if (custom && spec.kind !== 'grok') return cloned
  const isolatedHome = custom ? cloned.env.GROK_HOME : ensureIsolatedAgentHome(cloned, { ...options, aggregateMemoryMcp: aggregate })
  if (spec.mode === 'env') {
    cloned.env = { ...(cloned.env ?? {}), [spec.envVar]: isolatedHome }
    if (spec.kind === 'grok') cloned.env.GROK_AGENT_HOST_RUNTIME_DIR ||= join(isolatedHome, 'runtime')
  } else if (spec.mode === 'arg') {
    cloned.isolatedAppDataDir = options.appDataDirName ?? spec.appDataDirName
  }
  return cloned
}

export function refreshIsolatedAgentHomeIfActive(profile, options = {}) {
  const spec = isolationSpecFor(profile)
  if (!spec) return false
  if (spec.mode === 'env') {
    const expected = defaultIsolatedHomeFor(spec.kind)
    if (profile.env?.[spec.envVar] !== expected) return false
    ensureIsolatedAgentHome(profile, { isolatedHome: expected, ...options })
    return true
  }
  if (spec.mode === 'arg') {
    if (profile.isolatedAppDataDir !== spec.appDataDirName) return false
    ensureIsolatedAgentHome(profile, options)
    return true
  }
  return false
}

export function grokProfileEnv(profile) {
  if (profile.type !== 'cursor' || !isGrokExecutable(profile.executable, { ...process.env, ...profile.env })) return profile.env
  const env = profile.env ?? {}
  const home = env.GROK_HOME || process.env.GROK_HOME || join(env.HOME || homedir(), '.grok')
  return { ...env, GROK_HOME: home, GROK_AGENT_HOST_RUNTIME_DIR: env.GROK_AGENT_HOST_RUNTIME_DIR || (env.GROK_HOME ? undefined : process.env.GROK_AGENT_HOST_RUNTIME_DIR) || join(home, 'runtime') }
}
