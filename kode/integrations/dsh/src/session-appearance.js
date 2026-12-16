/** Frontend avatar resources, session appearance, and shared interface preferences. */
import { admitHostRequest } from './host-admission.js'
import { isDeepStrictEqual } from 'node:util'
import { readdir, readFile, stat, realpath, lstat, rename } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { avatarGenerationPrompt } from './avatar-generation.js'
import { importBackgroundVideo, MAX_BACKGROUND_VIDEO_BYTES, streamBackgroundVideo } from './avatar-background.js'
import { BackendDocument, isDocumentConflictError } from './backend-state.js'
import { profilePresentations } from './agent-presentation.js'
import { importedSessionId } from './saved-session-state.js'
import { writePrivateJson } from './agent-profiles.js'

const states = new Set(['idle', 'running', 'awaiting', 'error'])
const tokenPeriods = new Set(['today', 'month', 'all', 'follow'])
const tokenMetrics = new Set(['tokens', 'tokens_cost', 'cost', 'none'])
const quotaModes = new Set(['auto', 'custom'])
const preferenceIds = value => Array.isArray(value) && value.every(id => typeof id === 'string')
const interfaceFields = {
  tokenIsland: value => typeof value === 'boolean',
  tokenPeriod: value => tokenPeriods.has(value),
  tokenMetric: value => tokenMetrics.has(value),
  quotaMode: value => quotaModes.has(value),
  autoIncludeNew: value => typeof value === 'boolean',
  excluded: preferenceIds,
  included: preferenceIds,
}
const MAX_INTERFACE_PREFERENCES_BYTES = 4096
const icons = { brand: 'kode-logo.png', 'brand-ink': 'kode-wordmark-ink.png', 'brand-red': 'kode-wordmark-red.png', dsh: 'kode.png', kode: 'kode.png', codex: 'codex.png', claude: 'claudecode.png', codebuddy: 'codebuddy.png', cursor: 'cursor.png', antigravity: 'antigravity.png' }
const validAvatarId = id => typeof id === 'string' && /^gallery\/[^/\\\x00]+$/.test(id) && !id.includes('..') && id !== 'gallery/.'
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

// Keep the same vocabulary and normalization as kode-bridge/session_visibility.rs.
const modelArtwork = {
  claude: 'Claude娘', gpt: 'GPT娘', deepseek: 'DeepSeek娘', gemini: 'Gemini娘',
  glm: 'GLM娘', grok: 'Grok娘', kimi: 'Kimi娘', minimax: 'MiniMax娘',
  qwen: 'Qwen娘', hunyuan: '混元娘', doubao: '豆包娘',
}
const subfamilies = {
  claude: ['opus', 'sonnet', 'haiku'], gpt: ['astra', 'sol', 'codex'],
  deepseek: ['flash'], gemini: ['neon', 'hydrogen'],
}
const families = new Set(['all', ...Object.keys(modelArtwork),
  ...Object.entries(subfamilies).flatMap(([name, variants]) => variants.map(variant => `${name}-${variant}`))])
const text = value => typeof value === 'string' && value.trim().length > 0
const initialized = presentation => Array.isArray(presentation?.avatarRules) || Boolean(presentation?.avatarRulesVersion)
const canonicalAgent = name => {
  switch (name) {
    case 'tclaude': return 'claude'
    case 'tcodex': return 'codex'
    case 'agy': return 'antigravity'
    default: return name
  }
}

export function normalizeAvatarModel(model) {
  let value = model.trim().toLowerCase()
  const route = /^(?:(?:us|eu|ap|global|anthropic)\.|(?:anthropic|openai|google|deepseek|azure|bedrock|vertex|tencent|claude-code)\/|t(?:claude|codex)[/-])/
  while (route.test(value)) value = value.replace(route, '').trimStart()
  const suffix = /(?:\[[^\[\]]*\]|\([^()]*\)|-v\d+:\d+|:\d+|@\d{8}|-\d{8}|-thinking|-preview|-latest)$/
  while (suffix.test(value)) value = value.replace(suffix, '').trimEnd()
  return value.replace(/[._\s/-]+/g, '-').replace(/^-|-$/g, '')
}

function modelFamilies(model) {
  const matches = new Set(['all'])
  const tokens = model.split('-')
  const first = tokens[0]
  for (const family of Object.keys(modelArtwork)) {
    const variants = subfamilies[family] ?? []
    const named = first === family || first.startsWith(family) && /^\d/.test(first.slice(family.length))
    const alias = variants.includes(first) && family !== 'deepseek'
      || family === 'gpt' && ['o1', 'o3', 'o4', 'chatgpt'].includes(first)
      || family === 'hunyuan' && /^hy\d/.test(first)
    if (!named && !alias) continue
    matches.add(family)
    for (const variant of variants) if (tokens.includes(variant)) matches.add(`${family}-${variant}`)
  }
  return matches
}

function customMatches(entry, raw, normalized) {
  const value = typeof entry === 'string' ? entry : entry?.value
  if (!raw || !text(value)) return false
  const matches = (haystack, needle) => {
    if (!needle) return false
    switch (entry.mode ?? 'contains') {
      case 'contains': return haystack.includes(needle)
      case 'prefix': return haystack.startsWith(needle)
      case 'exact': return haystack === needle
      default: return false
    }
  }
  return matches(raw, value.trim().toLowerCase()) || matches(normalized, normalizeAvatarModel(value))
}

function ruleAvatar(rules, profileId, type, model, backend) {
  const raw = text(model) ? model.trim().toLowerCase() : ''
  const normalized = normalizeAvatarModel(raw), matches = modelFamilies(normalized)
  const agents = new Set(['all', canonicalAgent(profileId), canonicalAgent(type), canonicalAgent(backend)])
  for (const rule of rules) {
    if (!rule?.enabled || !Array.isArray(rule.agents) || !rule.agents.some(agent => text(agent) && agents.has(canonicalAgent(agent)))) continue
    const { families, custom } = rule.models ?? {}
    if (Array.isArray(families) && families.some(family => matches.has(family))
      || Array.isArray(custom) && custom.some(entry => customMatches(entry, raw, normalized))) {
      return validAvatarId(rule.avatarId) ? rule.avatarId : null
    }
  }
  return null
}

function validateRules(rules) {
  if (!Array.isArray(rules)) throw new Error('头像规则必须是数组。')
  const ids = new Set()
  return rules.map(rule => {
    const { id, enabled, agents, models, avatarId } = rule ?? {}
    if (!text(id) || ids.has(id.trim()) || typeof enabled !== 'boolean') throw new Error('头像规则标识或启用状态无效。')
    ids.add(id.trim())
    if (avatarId !== null && !validAvatarId(avatarId)) throw new Error('无效头像标识。')
    if (!Array.isArray(agents) || !agents.length || !agents.every(text)) throw new Error('请选择有效的 Agent。')
    const normalizedAgents = [...new Set(agents.map(agent => agent.trim() === '*' ? 'all' : agent.trim()))]
    const normalizedFamilies = Array.isArray(models?.families)
      ? [...new Set(models.families.map(name => typeof name === 'string' && name.trim() === '*' ? 'all' : name))]
      : []
    if (!Array.isArray(models?.families) || !normalizedFamilies.every(name => families.has(name))
      || !Array.isArray(models.custom) || !(normalizedFamilies.length || models.custom.length)) throw new Error('请选择有效的模型家族或自定义模型。')
    const custom = models.custom.map(entry => {
      if (text(entry)) return entry.trim()
      if (!isObject(entry) || !['contains', 'prefix', 'exact'].includes(entry.mode) || !text(entry.value)) throw new Error('无效的自定义模型匹配条件。')
      return { mode: entry.mode, value: entry.value.trim() }
    })
    return { id: id.trim(), enabled, agents: normalizedAgents, models: { families: normalizedFamilies, custom }, avatarId }
  })
}

function agentFallback(id, avatarId) {
  return { id: `rule-agent-${id}`, enabled: true, agents: [id], models: { families: ['all'], custom: [] }, avatarId }
}

function agentFallbacks(presentation) {
  return Object.entries(presentation?.agentAvatars ?? {}).filter(([id, avatar]) => text(id) && validAvatarId(avatar))
    .map(([id, avatarId]) => agentFallback(id, avatarId))
}

function interfacePreferences(value) {
  const preferences = value?.presentation?.interface
  const result = { tokenIsland: true, tokenPeriod: 'today' }
  for (const [key, valid] of Object.entries(interfaceFields)) {
    if (valid(preferences?.[key])) result[key] = preferences[key]
  }
  return result
}
function resolveGalleryId(id, catalog) {
  const seen = new Set()
  while (catalog.renamed?.[id]) { if (seen.has(id) || seen.size >= 32) return; seen.add(id); id = catalog.renamed[id] }
  return validAvatarId(id) ? id : undefined
}
export class SessionAppearance {
  constructor(client, profiles, config = {}) {
    this.client = client; this.profiles = profiles
    this.root = config.avatarDirectory ?? process.env.KODE_AVATAR_DIR ?? join(process.platform === 'darwin' ? join(homedir(), 'Library/Application Support') : process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'kode/avatars')
    if (this.root.startsWith('~/')) this.root = join(homedir(), this.root.slice(2))
    this.galleryWrites = Promise.resolve()
  }
  profilesView() {
    return profilePresentations(this.profiles.list(), this.profiles.sharedState).map(profile => ({
      ...profile, avatar: this.avatarForSession(undefined, profile.type, this.index, profile.id, this.profiles.defaultModelFor?.(profile.id)?.model ?? profile.defaultModel),
    }))
  }
  async modelSeed() {
    // Only inspect the eleven candidate idle sets, not every animation/video in the picker.
    const catalog = await this.galleryCatalog()
    const rules = await Promise.all(Object.entries(modelArtwork).map(async ([family, name]) => {
      const avatarId = resolveGalleryId(`gallery/${name}`, catalog)
      if (!avatarId || catalog.hidden?.includes(avatarId)) return
      const info = await lstat(join(this.root, avatarId)).catch(error => { if (error.code !== 'ENOENT') throw error })
      if (!info?.isDirectory() || !(await this.animationPaths(avatarId, 'idle', catalog)).length) return
      return { id: `rule-default-${family}`, enabled: true, agents: ['all'], models: { families: [family], custom: [] }, avatarId }
    }))
    return rules.filter(Boolean)
  }
  async projectionIndex(index) {
    // A directory read may precede load(). Never write from this read-only path.
    if (initialized(index?.presentation)) return index
    const seed = await this.modelSeed()
    return { ...index, presentation: { ...index?.presentation, avatarRules: [...seed, ...agentFallbacks(index?.presentation)] } }
  }
  load() { return this.updateRules('initialize') }
  saveRules(rules) { return this.updateRules('save', validateRules(rules)) }
  resetRules(preserveAgentFallback = true) {
    if (typeof preserveAgentFallback !== 'boolean') throw new Error('无效的 Agent 头像保留选项。')
    return this.updateRules('reset', undefined, preserveAgentFallback)
  }
  updateRules(action, rules, preserveAgentFallback = true) {
    // Serialize with gallery renames. Other hosts can still win the CAS, so
    // recheck initialization and rebuild legacy fallbacks on every retry.
    const task = this.galleryWrites.then(async () => {
      const document = new BackendDocument(this.client, 'session-index')
      let seed, previousRules
      for (let attempt = 0; attempt < 6; attempt++) {
        const value = await document.read() ?? { version: 1 }
        if (action === 'initialize' && initialized(value.presentation)) return this.index = value
        if (!isObject(value.presentation)) value.presentation = {}
        if (attempt && !isDeepStrictEqual(previousRules, value.presentation.avatarRules)) {
          throw new Error('头像规则已被其他客户端修改，请刷新后重试。')
        }
        previousRules = value.presentation.avatarRules
        if (!rules) seed ??= await this.modelSeed()
        value.presentation.avatarRules = rules ?? [...seed, ...(preserveAgentFallback ? agentFallbacks(value.presentation) : [])]
        value.presentation.avatarRulesVersion = 1
        if (!this.client?.call && action === 'initialize') return this.index = value
        try { return this.index = await document.write(value) }
        catch (error) { if (attempt === 5 || !isDocumentConflictError(error)) throw error }
      }
    })
    this.galleryWrites = task.catch(() => {})
    return task
  }
  async getInterfacePreferences() {
    return interfacePreferences(await new BackendDocument(this.client, 'session-index').read())
  }
  async setInterfacePreferences(patch) {
    if (!Object.keys(patch).length) return this.getInterfacePreferences()
    const document = new BackendDocument(this.client, 'session-index')
    for (let attempt = 0; attempt < 6; attempt++) {
      const current = await document.read()
      const preferences = { ...interfacePreferences(current), ...patch }
      const value = isObject(current) ? current : { version: 1 }
      if (!isObject(value.presentation)) value.presentation = {}
      const previous = value.presentation.interface
      if (Object.entries(preferences).every(([key, value]) => isDeepStrictEqual(previous?.[key], value))) return preferences
      value.presentation.interface = { ...(isObject(previous) ? previous : {}), ...preferences }
      try {
        return interfacePreferences(await document.write(value))
      } catch (error) {
        if (attempt === 5 || !isDocumentConflictError(error)) throw error
      }
    }
  }
  avatarForSession(sessionId, type, index = this.index, profileId, model, { defaultModel, partnerAvatarId } = {}) {
    const local = row => !row.endpoint_id || row.endpoint_id.kind === 'local'
    // Ordinary directory ids never need a hash for every saved tab.
    const imported = sessionId?.startsWith('session-kode-')
    const matches = row => row.dsh_session_id === sessionId || imported && importedSessionId(row) === sessionId
    const native = sessionId && index?.native_sessions?.find(row => local(row) && matches(row))
    const gui = sessionId && index?.gui?.tabs?.find(row => local(row) && (matches(row) || native && row.backend_key === native.backend_key && row.session_id === native.session_id))
    const presentation = index?.presentation, pending = presentation?.sessionAvatars
    // GUI snapshots serialize an unset optional avatar as null. It is not an
    // explicit reset of the Agent default; only the per-session choice map
    // records that intent. Non-null native/GUI artwork remains authoritative.
    const fallback = () => {
      if (sessionId && Object.hasOwn(pending ?? {}, sessionId)) return pending[sessionId]
      const source = initialized(presentation) ? presentation : this.index?.presentation
      if (!initialized(source)) return presentation?.agentAvatars?.[profileId] ?? null
      const selected = [model, gui?.model, native?.model, defaultModel].find(text)
      const backend = gui?.backend_key ?? native?.backend_key ?? this.profiles.sharedState?.desktop_ids?.[profileId]
      return ruleAvatar(Array.isArray(source.avatarRules) ? source.avatarRules : [], profileId, type, selected, backend)
    }
    const id = validAvatarId(partnerAvatarId) ? partnerAvatarId : gui?.avatar_id ?? native?.avatar_id ?? fallback()
    return { id, url: `/api/kode/avatars/media?${id ? `avatar=${encodeURIComponent(id)}` : `type=${encodeURIComponent(type)}`}&state=idle` }
  }
  profileView(profile, sessionId, index, model) {
    const defaultModel = this.profiles.defaultModelFor?.(profile.id)?.model ?? profile.defaultModel
    return { ...(profilePresentations([profile], this.profiles.sharedState)[0] ?? profile), avatar: this.avatarForSession(sessionId, profile.type, index, profile.id, model, { defaultModel }) }
  }
  async gallery() {
    // Picker visibility is entry-frontend metadata. Keep media IDs stable so
    // existing conversations can retain artwork removed from the picker.
    const catalog = await this.galleryCatalog(), hidden = Array.isArray(catalog.hidden) ? catalog.hidden : []
    let entries
    try { entries = await readdir(join(this.root, 'gallery'), { withFileTypes: true }) } catch (error) { if (error.code === 'ENOENT') return []; throw error }
    const result = []
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name)).slice(0, 256)) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name.includes('.backup-')) continue
      const id = `gallery/${entry.name}`
      if (hidden.includes(id)) continue
      const idlePaths = await this.animationPaths(id, 'idle', catalog)
      if (idlePaths.length) {
        const prefix = `/api/kode/avatars/media?avatar=${encodeURIComponent(id)}`
        // Reuse the verified idle paths and the catalog already read above.
        const version = async path => { try { const info = await stat(path); return `${Math.trunc(info.mtimeMs)}-${info.size}` } catch { return '0' } }
        const animations = Object.fromEntries(await Promise.all([...states].map(async state => [state, await Promise.all((state === 'idle' ? idlePaths : await this.animationPaths(id, state, catalog)).map(async (path, index) => `${prefix}&state=${state}&frame=${index + 1}&v=${await version(path)}`))])))
        const idle = idlePaths[0]
        const [still, video, bannerFile] = await Promise.all([
          this.backgroundPath(id, catalog),
          this.backgroundVideoPath(id, catalog),
          this.bannerPath(id, catalog),
        ])
        const [background, backgroundVideo, banner] = await Promise.all([
          this.backgroundUrl(id, still),
          this.backgroundUrl(id, video, '&variant=video'),
          this.backgroundUrl(id, bannerFile, '&variant=banner'),
        ])
        result.push({ id, name: entry.name.replace(/^\d+-/, ''), aliases: Object.keys(catalog.renamed ?? {}).filter(alias => resolveGalleryId(alias, catalog) === id), url: `${prefix}&state=idle&v=${await version(idle)}`, animations, ...(background ? { background } : {}), ...(backgroundVideo ? { backgroundVideo } : {}), ...(banner ? { banner } : {}) })
      }
    }
    return result
  }
  async galleryCatalog() {
    try { return JSON.parse(await readFile(join(this.root, '.dsh-gallery.json'), 'utf8')) }
    catch (error) { if (error.code === 'ENOENT') return { version: 1 }; throw error }
  }
  renameAvatar(avatarId, inputName) {
    const task = this.galleryWrites.then(async () => {
      const name = typeof inputName === 'string' ? inputName.trim() : ''
      if (!name || name.length > 80 || Buffer.byteLength(name) > 240 || /^[.]/.test(name) || /[\/\\\x00-\x1f<>:"|?*]/.test(name) || name.includes('..') || /[. ]$/.test(name) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) throw new Error('名称不能包含路径或特殊字符，长度须为 1–80 字。')
      if (!validAvatarId(avatarId)) throw new Error('无效头像标识。')
      const before = await this.galleryCatalog(), oldId = resolveGalleryId(avatarId, before), newId = `gallery/${name}`
      if (!oldId || !(await this.gallery()).some(row => row.id === oldId)) throw new Error('头像不存在，请刷新头像库。')
      if (oldId === newId) return { id: newId, name }
      const source = join(this.root, oldId), destination = join(this.root, newId)
      const sourceInfo = await lstat(source)
      if (!sourceInfo.isDirectory()) throw new Error('只能重命名头像文件夹。')
      const parent = await realpath(join(this.root, 'gallery'))
      if (relative(await realpath(this.root), parent) !== 'gallery' || relative(parent, await realpath(source)) !== oldId.slice(8)) throw new Error('无效头像目录。')
      try { const existing = await lstat(destination); if (existing.ino !== sourceInfo.ino || existing.dev !== sourceInfo.dev) throw new Error('已有同名头像，请换一个名称。') } catch (error) { if (error.code !== 'ENOENT') throw error }
      const document = new BackendDocument(this.client, 'session-index')
      await document.read() // Validate metadata access before moving any artwork.
      const catalogPath = join(this.root, '.dsh-gallery.json'), next = structuredClone(before)
      next.renamed ??= {}
      for (const alias of Object.keys(next.renamed)) if (resolveGalleryId(alias, before) === oldId) next.renamed[alias] = newId
      delete next.renamed[newId]; next.renamed[oldId] = newId
      if (Array.isArray(next.hidden)) next.hidden = next.hidden.map(id => id === oldId ? newId : id)
      await rename(source, destination)
      try {
        // Old URLs (including SSH session references) continue resolving while
        // all local native/GUI/default appearance records adopt the new folder.
        await writePrivateJson(catalogPath, next)
        for (let attempt = 0; attempt < 6; attempt++) {
          const value = await document.read() ?? { version: 1 }
          for (const row of [...(value.native_sessions ?? []), ...(value.gui?.tabs ?? [])]) if (row.avatar_id === oldId) row.avatar_id = newId
          for (const key of ['agentAvatars', 'sessionAvatars']) for (const id of Object.keys(value.presentation?.[key] ?? {})) if (value.presentation[key][id] === oldId) value.presentation[key][id] = newId
          if (Array.isArray(value.presentation?.avatarRules)) {
            for (const rule of value.presentation.avatarRules) if (resolveGalleryId(rule?.avatarId, before) === oldId) rule.avatarId = newId
          }
          try { this.index = await document.write(value); return { id: newId, name } }
          catch (error) { if (attempt === 5 || !isDocumentConflictError(error)) throw error }
        }
      } catch (error) {
        await rename(destination, source)
        await writePrivateJson(catalogPath, before)
        throw error
      }
    })
    this.galleryWrites = task.catch(() => {})
    return task
  }
  async safeMedia(candidate, limit = 4 * 1024 * 1024) {
    try {
      const file = await realpath(candidate), boundary = await realpath(this.root)
      const entry = relative(boundary, file)
      if (!entry || entry === '..' || entry.startsWith(`..${sep}`) || isAbsolute(entry)) return
      const info = await stat(file)
      if (info.isFile() && info.size > 0 && info.size <= limit) return file
    } catch { /* Missing or incomplete artwork is optional. */ }
  }
  async animationPaths(id, state, catalog) {
    id = resolveGalleryId(id, catalog ?? await this.galleryCatalog())
    if (!/^gallery\/[^/\\\x00]+$/.test(id) || id.includes('..') || !states.has(state)) return []
    const root = join(this.root, id), directories = [join(root, state), ...(state === 'idle' ? [] : [join(root, 'idle')]), root]
    for (const directory of directories) {
      let entries
      try { entries = await readdir(directory, { withFileTypes: true }) } catch { continue }
      const folders = [directory, ...entries.filter(row => row.isDirectory() && !row.name.startsWith('.') && (directory !== root || !states.has(row.name))).map(row => join(directory, row.name)).sort()]
      const frames = []
      for (const folder of folders) {
        for (let frame = 1; frame <= 4; frame++) {
          const stem = join(folder, `frame-${String(frame).padStart(2, '0')}`)
          const path = await this.safeMedia(stem + '.png') ?? await this.safeMedia(stem + '.svg')
          if (path) frames.push(path)
        }
        if (frames.length >= 24) break
      }
      if (frames.length) return frames.slice(0, 24)
    }
    return []
  }
  async imagePath(id, state, frame = 1) { return (await this.animationPaths(id, state))[frame - 1] }
  async backgroundPath(id, catalog) {
    id = resolveGalleryId(id, catalog ?? await this.galleryCatalog())
    if (!id) return
    for (const name of ['background.png', 'background.jpg', 'background.jpeg', 'background.webp']) {
      const path = await this.safeMedia(join(this.root, id, name), 16 * 1024 * 1024)
      if (path) return path
    }
  }
  async bannerPath(id, catalog) {
    id = resolveGalleryId(id, catalog ?? await this.galleryCatalog())
    if (!id) return
    for (const name of ['banner.png', 'banner.jpg', 'banner.jpeg', 'banner.webp']) {
      const path = await this.safeMedia(join(this.root, id, name), 8 * 1024 * 1024)
      if (path) return path
    }
  }
  async backgroundVideoPath(id, catalog) {
    id = resolveGalleryId(id, catalog ?? await this.galleryCatalog())
    if (id) return this.safeMedia(join(this.root, id, 'background.mp4'), MAX_BACKGROUND_VIDEO_BYTES)
  }
  async backgroundUrl(id, path, variant = '') {
    if (!path) return
    const revision = await stat(path).catch(error => { if (error.code !== 'ENOENT') throw error })
    if (revision) return `/api/kode/avatars/background?avatar=${encodeURIComponent(id)}${variant}&v=${revision.mtimeMs}-${revision.size}`
  }
  importBackground(id, request) {
    const task = this.galleryWrites.then(async () => {
      const resolved = resolveGalleryId(id, await this.galleryCatalog())
      if (!resolved || !await this.imagePath(resolved, 'idle')) throw new Error('请先选择一个可用的自定义头像。')
      const expected = join(await realpath(this.root), resolved)
      const directory = await realpath(expected)
      if (directory !== expected || !(await lstat(directory)).isDirectory()) throw new Error('无效头像目录。')
      await importBackgroundVideo(directory, request)
    })
    this.galleryWrites = task.catch(() => {})
    return task
  }
  async setAgent(profileId, avatarId) {
    if (!this.profiles.list().some(profile => profile.id === profileId)) throw new Error('Agent 不存在，请刷新列表。')
    if (avatarId !== null && !validAvatarId(avatarId)) throw new Error('无效头像标识。')
    const document = new BackendDocument(this.client, 'session-index')
    for (let attempt = 0; attempt < 6; attempt++) {
      const value = await document.read() ?? { version: 1 }
      value.presentation ??= {}; value.presentation.agentAvatars ??= {}
      value.presentation.agentAvatars[profileId] = avatarId
      // Older pickers still edit an Agent default. Only maintain its generated
      // fallback; never replace a model rule or a user-edited selector.
      if (initialized(value.presentation)) {
        const rules = value.presentation.avatarRules ??= []
        const fallback = agentFallback(profileId, avatarId)
        const pos = rules.findIndex(rule => rule.id === fallback.id)
        if (pos < 0) {
          if (avatarId) rules.push(fallback)
        } else if (isDeepStrictEqual(rules[pos].agents, fallback.agents) && isDeepStrictEqual(rules[pos].models, fallback.models)) {
          if (avatarId) rules[pos].avatarId = avatarId
          else rules.splice(pos, 1)
        } else throw new Error('此 Agent 的头像规则已自定义，请在头像规则中修改。')
        value.presentation.avatarRulesVersion = 1
      }
      try { this.index = await document.write(value); return } catch (error) { if (attempt === 5 || !isDocumentConflictError(error)) throw error }
    }
  }
  async setSession(sessionId, avatarId) {
    if (typeof sessionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(sessionId)) throw new Error('无效会话。')
    // The entry frontend owns the artwork (also while executing on SSH).
    // Persist its safe gallery identity without requiring a second asset copy.
    if (avatarId !== null && (!/^gallery\/[^/\\\x00]+$/.test(avatarId) || avatarId.includes('..'))) throw new Error('无效头像标识。')
    const document = new BackendDocument(this.client, 'session-index')
    for (let attempt = 0; attempt < 6; attempt++) {
      const value = await document.read() ?? { version: 1 }, local = row => !row.endpoint_id || row.endpoint_id.kind === 'local'
      const native = (value.native_sessions ?? []).filter(row => local(row) && (row.dsh_session_id === sessionId || importedSessionId(row) === sessionId))
      const gui = (value.gui?.tabs ?? []).filter(row => local(row) && (row.dsh_session_id === sessionId || importedSessionId(row) === sessionId || native.some(tab => tab.backend_key === row.backend_key && tab.session_id === row.session_id)))
      value.presentation ??= {}; value.presentation.sessionAvatars ??= {}
      if (native.length || gui.length) {
        for (const row of [...native, ...gui]) row.avatar_id = avatarId
        if (avatarId === null) value.presentation.sessionAvatars[sessionId] = null
        else delete value.presentation.sessionAvatars[sessionId]
      }
      else value.presentation.sessionAvatars[sessionId] = avatarId
      try { this.index = await document.write(value); return } catch (error) { if (attempt === 5 || !/configuration changed/.test(error.message)) throw error }
    }
  }
}

export function registerInterfacePreferencesApi(ctx, appearance) {
  return ctx.webServer.register({
    kind: 'exact',
    path: '/api/kode/interface-preferences',
    async handler(req, res, peer) {
      const send = (status, value) => {
        res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        res.end(JSON.stringify(value))
      }
      const admitted = admitHostRequest(ctx, req, peer)
      if ('rejection' in admitted || admitted.peer.principal.kind !== 'owner') return send(403, { error: 'Host owner required' })
      let patch
      if (req.method === 'PUT' || req.method === 'POST') {
        if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) return send(400, { error: 'JSON body required' })
        if (Number(req.headers['content-length']) > MAX_INTERFACE_PREFERENCES_BYTES) return send(413, { error: 'Request too large' })
        try {
          const chunks = []
          let bytes = 0
          for await (const chunk of req.iterator({ destroyOnReturn: false })) {
            bytes += chunk.length
            if (bytes > MAX_INTERFACE_PREFERENCES_BYTES) {
              req.resume()
              return send(413, { error: 'Request too large' })
            }
            chunks.push(chunk)
          }
          patch = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch {
          return send(400, { error: 'Invalid JSON body' })
        }
        if (!isObject(patch) || Object.entries(patch).some(([key, value]) => !Object.hasOwn(interfaceFields, key) || !interfaceFields[key](value))) {
          return send(400, { error: 'Invalid interface preferences' })
        }
      } else if (req.method !== 'GET') {
        return send(405, { error: 'GET, PUT or POST required' })
      }
      try {
        return send(200, patch
          ? await appearance.setInterfacePreferences(patch)
          : await appearance.getInterfacePreferences())
      } catch (error) {
        if (isDocumentConflictError(error)) return send(409, { error: 'Interface preferences changed; retry the update' })
        return send(503, { error: 'Workbench interface preferences unavailable' })
      }
    },
  })
}

export function registerAvatarApi(ctx, appearance) {
  return ctx.webServer.register({ kind: 'prefix', path: '/api/kode/avatars', handler: async (req, res, peer) => {
    const admitted = admitHostRequest(ctx, req, peer), send = (status, value) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)) }
    if ('rejection' in admitted || admitted.peer.principal.kind !== 'owner') return send(403, { error: 'Host owner required' })
    try {
      const url = new URL(req.url, 'http://localhost')
      if (req.method === 'POST' && url.pathname === '/api/kode/avatars/rename') {
        if (!(req.headers['content-type'] ?? '').startsWith('application/json')) return send(415, { error: 'JSON body required' })
        let body = ''
        for await (const chunk of req) { body += chunk; if (Buffer.byteLength(body) > 4096) return send(413, { error: '名称请求过大。' }) }
        const input = JSON.parse(body)
        return send(200, await appearance.renameAvatar(input.avatarId, input.name))
      }
      if (url.pathname === '/api/kode/avatars/background') {
        const id = url.searchParams.get('avatar') ?? ''
        if (req.method === 'POST') {
          await appearance.importBackground(id, req)
          return send(200, { ok: true })
        }
        if (['GET', 'HEAD'].includes(req.method) && url.searchParams.get('variant') === 'video') {
          const path = await appearance.backgroundVideoPath(id)
          if (!path) return send(404, { error: 'Background unavailable' })
          return await streamBackgroundVideo(req, res, path)
        }
      }
      if (req.method !== 'GET') return send(405, { error: 'GET required' })
      if (url.pathname === '/api/kode/avatars') return send(200, { avatars: await appearance.gallery(), canRename: true })
      if (url.pathname === '/api/kode/avatars/generation-prompt') return send(200, await avatarGenerationPrompt(appearance, { avatarId: url.searchParams.get('avatar'), backgroundOnly: url.searchParams.get('mode') === 'background', botName: url.searchParams.get('bot_name') ?? '', botPersona: url.searchParams.get('bot_persona') ?? '' }))
      if (url.pathname === '/api/kode/avatars/background') {
        const variant = url.searchParams.get('variant')
        const id = url.searchParams.get('avatar') ?? ''
        const path = variant === 'banner' ? (await appearance.bannerPath(id)) ?? (await appearance.backgroundPath(id)) : await appearance.backgroundPath(id)
        if (!path) return send(404, { error: 'Background unavailable' })
        const mime = path.endsWith('.webp') ? 'image/webp' : /\.jpe?g$/.test(path) ? 'image/jpeg' : 'image/png'
        res.writeHead(200, { 'content-type': mime, 'cache-control': 'private, max-age=60', 'x-content-type-options': 'nosniff' }); res.end(await readFile(path)); return
      }
      if (url.pathname !== '/api/kode/avatars/media') return send(404, { error: 'Unknown image' })
      const state = url.searchParams.get('state') ?? 'idle'
      if (!states.has(state)) return send(400, { error: 'Invalid avatar state' })
      const type = url.searchParams.get('type')
      const icon = Object.hasOwn(icons, type) ? icons[type] : undefined
      const frame = Number(url.searchParams.get('frame') ?? 1)
      if (!Number.isInteger(frame) || frame < 1 || frame > 24) return send(400, { error: 'Invalid avatar frame' })
      const avatar = url.searchParams.get('avatar') ?? ''
      const path = icon ? fileURLToPath(new URL(`../assets/agents/${icon}`, import.meta.url))
        : await appearance.imagePath(avatar, state, frame) ?? (/\.(png|svg|jpe?g|webp)$/i.test(avatar)
          ? await appearance.safeMedia(isAbsolute(avatar) ? avatar : join(appearance.root, avatar))
          : undefined)
      if (!path) return send(404, { error: 'Avatar unavailable' })
      const bytes = await readFile(path)
      const mime = /\.svg$/i.test(path) ? 'image/svg+xml' : /\.jpe?g$/i.test(path) ? 'image/jpeg' : /\.webp$/i.test(path) ? 'image/webp' : /\.png$/i.test(path) ? 'image/png' : null
      if (!mime) return send(404, { error: 'Avatar unavailable' })
      res.writeHead(200, { 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox", 'content-type': mime, 'cache-control': 'private, max-age=60', 'x-content-type-options': 'nosniff' }); res.end(bytes)
    } catch (error) { send(req.method === 'POST' ? error.status ?? 400 : 404, { error: req.method === 'POST' ? error.message : 'Avatar unavailable' }) }
  } })
}
