import { fileURLToPath } from 'node:url'
import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { permitted, policyFor } from './native-extensions.js'

const id = value => typeof value === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.+-]*$/.test(value)
const manifests = ['plugin.json', ...['codex', 'claude', 'cursor', 'codebuddy'].map(kind => `.${kind}-plugin/plugin.json`)]
const configs = ['mcp.json', '.mcp.json', 'mcp_config.json']

function contained(root, path) {
  const real = realpathSync(path)
  const rel = relative(root, real)
  if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) throw new Error('Path escapes capability directory')
  return real
}

function readInside(root, path, limit = 256 * 1024) {
  if (typeof path !== 'string' || isAbsolute(path) || path.split(/[/\\]/).includes('..')) throw new Error('Invalid capability path')
  const file = contained(root, resolve(root, path))
  const stat = statSync(file)
  if (!stat.isFile() || stat.size > limit) throw new Error('Invalid capability file')
  return readFileSync(file, 'utf8')
}

// The target may be created later by the MCP server. Existing components,
// including dangling links, must still resolve inside the release.
function pluginPath(root, value) {
  if (value.split(/[/\\]/).includes('..')) throw new Error('Invalid plugin path')
  const path = resolve(root, value)
  for (let parent = path; ; parent = dirname(parent)) {
    if (lstatSync(parent, { throwIfNoEntry: false })) {
      contained(root, parent)
      return path
    }
  }
}

function pluginServers(root) {
  const result = new Map()
  const read = path => {
    try { return JSON.parse(readInside(root, path)) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  const load = config => {
    if (typeof config === 'string') config = read(config)
    if (Array.isArray(config)) { for (const row of config) load(row); return }
    for (const [name, row] of Object.entries(config?.mcpServers ?? config?.mcp_servers ?? config ?? {})) {
      if (!id(name) || name === 'kode' || !row || row.enabled === false) continue
      const expand = value => String(value).replace(/\$\{(?:CLAUDE_|CODEX_|CURSOR_|CODEBUDDY_)?PLUGIN_ROOT\}/g, root)
      const pathValue = value => {
        const flag = /^(--[\w-]+=)(.*)$/s.exec(value)
        const path = flag?.[2] ?? value
        const expanded = expand(path)
        if (expanded !== path || /^\.\.?[/\\]/.test(path)) return (flag?.[1] ?? '') + pluginPath(root, expanded)
        return value
      }
      if (typeof row.command === 'string') {
        const command = row.command.includes('/') && !isAbsolute(row.command) && !row.command.startsWith('${')
          ? contained(root, resolve(root, row.command)) : pathValue(row.command)
        const args = (row.args ?? []).map(pathValue)
        const env = Object.fromEntries(Object.entries(row.env ?? {}).map(([key, value]) => [key, expand(value)]))
        result.set(name, { name, command, args, env, cwd: row.cwd ? contained(root, resolve(root, expand(row.cwd))) : root })
      } else if (typeof (row.url ?? row.serverUrl ?? row.httpUrl) === 'string') {
        const url = expand(row.url ?? row.serverUrl ?? row.httpUrl)
        if (!['http:', 'https:'].includes(new URL(url).protocol)) continue
        const headers = Object.fromEntries(Object.entries(row.headers ?? row.http_headers ?? {}).map(([key, value]) => [key, expand(value)]))
        result.set(name, { name, type: row.type === 'sse' || row.transport === 'sse' ? 'sse' : 'http', url, headers })
      }
    }
  }
  for (const file of configs) load(file)
  for (const file of manifests) load(read(file)?.mcpServers)
  return result
}

export function botCapabilities(hub, context) {
  const skills = new Map(), servers = new Map(), skillRoots = new Set(), pluginRoots = new Set()
  if (!context?.botId) return { skills, servers }
  const addSkill = (name, root) => {
    if (!id(name) || skills.has(name) || skillRoots.has(root)) return
    const text = readInside(root, 'SKILL.md')
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1]
    const description = frontmatter?.match(/^description:\s*([^\r\n]+)/m)?.[1]?.trim().slice(0, 240) ?? ''
    skills.set(name, { root, description })
    skillRoots.add(root)
  }
  if (context.home) {
    try {
      const home = realpathSync(context.home)
      const directory = contained(home, join(home, '.kode/skills'))
      const entries = new Set([...(context.skills ?? []).map(skill => skill.slug), ...readdirSync(directory)])
      for (const name of entries) {
        if (!id(name)) continue
        try { addSkill(name, contained(directory, join(directory, name))) } catch {}
      }
    } catch {}
  }
  for (const source of hub.sources ?? []) {
    let releaseRoot
    if (source.releaseRoot) {
      try { releaseRoot = realpathSync(source.releaseRoot) } catch { continue }
    }
    const releasePath = path => releaseRoot ? contained(releaseRoot, path) : realpathSync(path)
    for (const row of source.stagedSkills ?? []) {
      if (!permitted(source, row, context) || !id(source.id)) continue
      try { addSkill(`${source.id}--${row.name}`, releasePath(row.path)) } catch {}
    }
    const packages = releaseRoot ? (source.packages ?? []).filter(pkg => {
      const key = pkg.key ?? pkg.path
      return typeof key === 'string' && !isAbsolute(key) && !key.split(/[/\\]/).includes('..')
        && pkg.mcp?.length && policyFor(source, key).mode === 'selected'
    }).map(pkg => ({ ...pkg, path: join(releaseRoot, pkg.key ?? pkg.path) })) : []
    for (const row of [...Object.values(source.stagedPlugins ?? {}).flat(), ...packages]) {
      if (!permitted(source, row, context)) continue
      try {
        const root = releasePath(row.path)
        if (pluginRoots.has(root)) continue
        pluginRoots.add(root)
        for (const [name, server] of pluginServers(root)) if (!servers.has(name)) servers.set(name, server)
      } catch {}
    }
  }
  return { skills, servers }
}

export const botSkillTool = {
  name: 'kode_skill_read',
  description: 'Read an authorized partner skill or a text file within its directory.',
  parameters: {
    type: 'object',
    properties: { skill: { type: 'string' }, path: { type: 'string', default: 'SKILL.md' } },
    required: ['skill'],
    additionalProperties: false,
  },
}

export function readBotSkill(skills, { skill, path = 'SKILL.md' } = {}) {
  const entry = skills?.get(skill)
  if (!entry) throw new Error('Unknown or unauthorized partner skill')
  if (realpathSync(entry.root) !== entry.root) throw new Error('Skill directory has changed')
  return readInside(entry.root, path)
}

const pairs = values => Object.entries(values).map(([name, value]) => ({ name, value }))

const relayEnvironment = () => process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}
const relay = fileURLToPath(new URL('./plugin-mcp-relay.js', import.meta.url))

function remoteEnvironment(server) {
  return { ...relayEnvironment(), KODE_PLUGIN_MCP_REMOTE: JSON.stringify({ type: server.type, url: server.url, headers: server.headers }) }
}

export function acpPluginServers(profile, transports) {
  return [...(profile.botCapabilities?.servers.values() ?? [])].map(server => {
    const { name, url, type, headers, command, args, env, cwd } = server
    if (url) return transports?.[type] ? { name, type, url, headers: pairs(headers) }
      : { name, command: process.execPath, args: [relay], env: pairs(remoteEnvironment(server)) }
    return {
      name,
      command: process.execPath,
      args: [relay, command, cwd, ...args],
      env: pairs({ ...env, ...relayEnvironment() }),
    }
  })
}

export function codexPluginServers(profile) {
  return Object.fromEntries([...(profile.botCapabilities?.servers ?? [])].map(([name, server]) => {
    const { url, headers, command, args, env, cwd } = server
    return [name, server.type === 'sse' ? { command: process.execPath, args: [relay], env: remoteEnvironment(server) }
      : url ? { url, http_headers: headers } : { command, args, env, cwd }]
  }))
}

export function botSkillCommands(profile) {
  return [...(profile.botCapabilities?.skills ?? [])].map(([name, { description }]) =>
    ({ name, description, kind: 'skill', partner: true, input: { hint: '技能参数或任务' } }))
}
