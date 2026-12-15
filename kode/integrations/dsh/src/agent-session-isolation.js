/**
 * Unified isolated session storage materializer for external CLI Agents.
 *
 * Keeps Kode-managed sessions out of each external Agent's native desktop/CLI
 * session list by redirecting session storage into a Kode-owned directory while
 * symlinking shared authentication, configuration, skills, and plugins from the
 * user's default config directory.
 */
import { lstatSync, mkdirSync, readlinkSync, symlinkSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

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
      'antigravity-oauth-token',
      'settings.json',
      'mcp',
      'builtin',
      'installation_id',
      'bin',
      'plugin_cli_shims',
    ]),
  }),
})

export function isolationKindFor(profile) {
  if (!profile || typeof profile !== 'object') return null
  if (Object.hasOwn(ISOLATION_SPECS, profile.type)) return profile.type
  if (profile.type === 'custom' && profile.protocol === 'codex') return 'codex'
  return null
}

export function isolationSpecFor(kindOrProfile) {
  const kind = typeof kindOrProfile === 'string' ? kindOrProfile : isolationKindFor(kindOrProfile)
  return kind && Object.hasOwn(ISOLATION_SPECS, kind) ? ISOLATION_SPECS[kind] : null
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

export function defaultSourceHomeFor(kindOrProfile) {
  const spec = isolationSpecFor(kindOrProfile)
  if (!spec) throw new Error('unsupported Agent session isolation type')
  const sourceOverride = process.env[`KODE_${spec.kind.toUpperCase()}_SOURCE_HOME`]?.trim()
  if (sourceOverride) return resolve(sourceOverride)
  if (spec.mode === 'env') {
    const configured = process.env[spec.envVar]?.trim()
    if (configured) return resolve(configured)
  }
  return join(homedir(), spec.defaultSourceSubdir)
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

export function ensureIsolatedAgentHome(kindOrProfile, options = {}) {
  const spec = isolationSpecFor(kindOrProfile)
  if (!spec) throw new Error('unsupported Agent session isolation type')
  const isolatedHome = resolve(options.isolatedHome ?? defaultIsolatedHomeFor(spec.kind))
  const sourceHome = resolve(options.sourceHome ?? defaultSourceHomeFor(spec.kind))
  mkdirSync(isolatedHome, { recursive: true, mode: 0o700 })
  if (sourceHome === isolatedHome) return isolatedHome

  for (const entry of spec.sharedEntries) {
    const sourcePath = join(sourceHome, entry)
    const targetPath = join(isolatedHome, entry)
    const sourceStat = safeLstat(sourcePath)
    const targetStat = safeLstat(targetPath)

    if (!sourceStat) {
      if (targetStat?.isSymbolicLink()) {
        try {
          if (resolve(readlinkSync(targetPath)) === sourcePath) unlinkSync(targetPath)
        } catch {}
      }
      continue
    }

    if (targetStat) {
      if (!targetStat.isSymbolicLink()) continue
      try {
        if (resolve(readlinkSync(targetPath)) === sourcePath) continue
      } catch {}
      unlinkSync(targetPath)
    }

    const linkType = process.platform === 'win32' && sourceStat.isDirectory() ? 'junction' : undefined
    symlinkSync(sourcePath, targetPath, linkType)
  }

  return isolatedHome
}

export function applySessionIsolation(profile, enabled, options = {}) {
  const cloned = structuredClone(profile)
  const spec = isolationSpecFor(cloned)
  if (!enabled || !spec || hasCustomIsolationOverride(cloned)) return cloned
  const isolatedHome = ensureIsolatedAgentHome(spec.kind, options)
  if (spec.mode === 'env') {
    cloned.env = { ...(cloned.env ?? {}), [spec.envVar]: isolatedHome }
  } else if (spec.mode === 'arg') {
    cloned.isolatedAppDataDir = options.appDataDirName ?? spec.appDataDirName
  }
  return cloned
}

export function refreshIsolatedAgentHomeIfActive(profile) {
  const spec = isolationSpecFor(profile)
  if (!spec) return false
  if (spec.mode === 'env') {
    const expected = defaultIsolatedHomeFor(spec.kind)
    if (profile.env?.[spec.envVar] !== expected) return false
    ensureIsolatedAgentHome(spec.kind, { isolatedHome: expected })
    return true
  }
  if (spec.mode === 'arg') {
    if (profile.isolatedAppDataDir !== spec.appDataDirName) return false
    ensureIsolatedAgentHome(spec.kind)
    return true
  }
  return false
}
