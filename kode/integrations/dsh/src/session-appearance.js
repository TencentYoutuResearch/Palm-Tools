/** Frontend avatar resources, session appearance, and shared interface preferences. */
import { admitHostRequest } from './host-admission.js'
import { isDeepStrictEqual } from 'node:util'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, stat, realpath, lstat, rename } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { avatarGenerationPrompt } from './avatar-generation.js'
import {
  backgroundVideoVersion,
  buildEntityTag,
  cachedBackgroundVideo,
  ifNoneMatchMatches,
  importBackgroundVideo,
  MAX_BACKGROUND_VIDEO_BYTES,
  mediaCacheControl,
  normalizeTargetWidth,
  prewarmBackgroundVideos,
  resolveOptimizedMedia,
  resolveBackgroundVideo,
  streamBackgroundVideo,
  VIDEO_REMUX_VERSION,
} from './avatar-background.js'
import { BackendDocument, isDocumentConflictError } from './backend-state.js'
import { profilePresentations } from './agent-presentation.js'
import { importedSessionId } from './saved-session-state.js'
import { writePrivateJson } from './agent-profiles.js'

const states = new Set(['idle', 'running', 'awaiting', 'error'])
const tokenPeriods = new Set(['today', 'month', 'all', 'follow'])
const tokenMetrics = new Set(['tokens', 'tokens_cost', 'cost', 'none'])
const quotaModes = new Set(['auto', 'custom'])
const preferenceIds = value => Array.isArray(value) && value.every(id => typeof id === 'string')
const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const validQuotaRings = value => isPlainObject(value) && Object.entries(value).length <= 24 && Object.entries(value).every(([backend, spec]) => {
  if (typeof backend !== 'string' || !backend.trim() || backend.length > 48 || !isPlainObject(spec)) return false
  if (Object.keys(spec).some(k => k !== 'outer' && k !== 'inner')) return false
  if (typeof spec.outer !== 'string' || !spec.outer.trim() || spec.outer.length > 80) return false
  return spec.inner === undefined || spec.inner === null || (typeof spec.inner === 'string' && spec.inner.trim().length > 0 && spec.inner.length <= 80)
})
const normalizeQuotaRings = value => {
  if (!validQuotaRings(value)) return undefined
  const out = {}
  for (const [rawKey, spec] of Object.entries(value)) {
    const k = rawKey.trim().toLowerCase() === 'agy' ? 'antigravity' : rawKey.trim().toLowerCase()
    const inner = typeof spec.inner === 'string' && spec.inner.trim() && spec.inner.trim() !== 'none' ? spec.inner.trim() : null
    out[k] = { outer: spec.outer.trim(), inner }
  }
  return out
}
const interfaceFields = {
  tokenIsland: value => typeof value === 'boolean',
  tokenPeriod: value => tokenPeriods.has(value),
  tokenMetric: value => tokenMetrics.has(value),
  quotaMode: value => quotaModes.has(value),
  autoIncludeNew: value => typeof value === 'boolean',
  excluded: preferenceIds,
  included: preferenceIds,
  quotaRings: validQuotaRings,
  avatarBackground: value => value === 'off' || value === 'still' || value === 'motion',
  readingMask: value => value === 'airy' || value === 'balanced' || value === 'comfort',
}
const MAX_INTERFACE_PREFERENCES_BYTES = 4096
const icons = {
  brand: 'kode-logo.png', 'brand-ink': 'kode-wordmark-ink.png', 'brand-red': 'kode-wordmark-red.png',
  dsh: 'kode.png', kode: 'kode.png', codex: 'codex.png', claude: 'claudecode.png', codebuddy: 'codebuddy.png',
  cursor: 'cursor.png', antigravity: 'antigravity.png', gemini: 'gemini.png', amp: 'amp.png',
  'codex-transparent': 'transparent/codex.png', 'codebuddy-transparent': 'transparent/codebuddy.png',
  'kiro-transparent': 'transparent/kiro.png', 'kode-transparent': 'transparent/kode.png',
  'cursor-mono': 'mono/cursor.png', 'copilot-mono': 'mono/githubcopilot.png', 'kimi-mono': 'mono/kimi.png',
  'opencode-mono': 'mono/opencode.png', 'pi-mono': 'mono/pi.png', 'grok-mono': 'mono/grok.png', 'droid-mono': 'mono/droid.png',
}
const validAvatarId = id => typeof id === 'string' && /^gallery\/[^/\\\x00]+$/.test(id) && !id.includes('..') && id !== 'gallery/.'
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

// Keep the same vocabulary and normalization as kode-bridge/session_visibility.rs.
const modelArtwork = {
  claude: 'Claude娘', gpt: 'GPT娘', deepseek: 'DeepSeek娘', gemini: 'Gemini娘',
  glm: 'GLM娘', grok: 'Grok娘', kimi: 'Kimi娘', minimax: 'MiniMax娘',
  qwen: 'Qwen娘', hunyuan: '混元娘', doubao: '豆包娘',
}
const modelIds = new Set(Object.values(modelArtwork).map(name => `gallery/${name}`))
// Bundled non-model artwork (never seeded as an LLM model-family avatar rule).
const bundledExtraArtwork = ['Kode娘']
const bundledIds = new Set([...modelIds, ...bundledExtraArtwork.map(name => `gallery/${name}`)])
const expandHome = path => path?.startsWith('~/') ? join(homedir(), path.slice(2)) : path
function bundledAvatarRoot() {
  const env = process.env
  if (env.KODE_BUNDLED_AVATAR_DIR?.trim()) return env.KODE_BUNDLED_AVATAR_DIR.trim()
  // The installed DSH plugin runs outside the app. The engine passes its
  // resource root through the extension launcher, including in development.
  return [
    env.KODE_ENGINE_RESOURCES && join(env.KODE_ENGINE_RESOURCES, 'resources/avatars'),
    env.KODE_EXTENSION_DIR && join(env.KODE_EXTENSION_DIR, '../../avatars'),
    fileURLToPath(new URL('../../../deploy/resources/avatars', import.meta.url)),
  ].find(root => root && existsSync(join(root, 'gallery')))
}
const subfamilies = {
  claude: ['opus', 'sonnet', 'haiku'], gpt: ['astra', 'sol', 'codex'],
  deepseek: ['flash'], gemini: ['neon', 'hydrogen'],
}
const families = new Set(['all', ...Object.keys(modelArtwork),
  ...Object.entries(subfamilies).flatMap(([name, variants]) => variants.map(variant => `${name}-${variant}`))])
const text = value => typeof value === 'string' && value.trim().length > 0
// v1 did not distinguish an empty gallery from an intentional "save []".
// Keep both authoritative until an explicit reset, just like the bridge.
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
    if (!valid(preferences?.[key])) continue
    result[key] = key === 'quotaRings' ? normalizeQuotaRings(preferences[key]) : preferences[key]
  }
  return result
}
function resolveGalleryId(id, catalog) {
  const seen = new Set()
  while (catalog.renamed?.[id]) { if (seen.has(id) || seen.size >= 32) return; seen.add(id); id = catalog.renamed[id] }
  return validAvatarId(id) ? id : undefined
}
const DEFAULT_AVATAR_THUMB_WIDTH = 160
const DEFAULT_BANNER_THUMB_WIDTH = 480
const DEFAULT_BACKGROUND_THUMB_WIDTH = 640
const BACKGROUND_PREWARM_WIDTHS = [1280, 960]
const THUMB_PREWARM_IDLE_MS = 5000
const COMPACT_BUNDLED_BACKGROUND_BYTES = 160 * 1024

function imageMime(path) {
  return /\.svg$/i.test(path) ? 'image/svg+xml' : /\.jpe?g$/i.test(path) ? 'image/jpeg'
    : /\.webp$/i.test(path) ? 'image/webp' : /\.png$/i.test(path) ? 'image/png' : null
}

function mediaVersion(info) {
  return `${info.mtimeNs}${info.ctimeNs}${info.ino}-${info.size}`
}

function statToken(info) {
  return info ? `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}` : 'ENOENT'
}

async function mapConcurrent(items, limit, worker) {
  if (!items.length) return []
  const results = new Array(items.length)
  let next = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await worker(items[index], index)
    }
  })
  await Promise.all(runners)
  return results
}

function isPathInside(boundary, candidate) {
  if (!boundary || !candidate) return false
  const entry = relative(boundary, candidate)
  return Boolean(entry && entry !== '..' && !entry.startsWith(`..${sep}`) && !isAbsolute(entry))
}

function canonicalIdleFrameUrl(id, version) {
  const encoded = encodeURIComponent(id)
  return version
    ? `/api/kode/avatars/media?avatar=${encoded}&state=idle&frame=1&v=${version}`
    : `/api/kode/avatars/media?avatar=${encoded}&state=idle`
}

export class SessionAppearance {
  constructor(client, profiles, config = {}) {
    this.client = client; this.profiles = profiles
    const configDir = process.platform === 'darwin' ? join(homedir(), 'Library/Application Support')
      : process.platform === 'win32' ? process.env.APPDATA ?? join(homedir(), 'AppData/Roaming')
      : process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config')
    this.root = expandHome(config.avatarDirectory ?? (process.env.KODE_AVATAR_DIR?.trim() || join(configDir, 'kode/avatars')))
    this.bundled = expandHome(config.bundledAvatarDirectory ?? bundledAvatarRoot())
    this.thumbCacheDirectory = config.thumbCacheDirectory ? expandHome(config.thumbCacheDirectory) : null
    this.thumbTools = config.thumbTools ?? null
    this.thumbConcurrency = config.thumbConcurrency
    this.galleryWrites = Promise.resolve()
    this._galleryCache = null
    this._galleryInflight = null
    this._galleryGeneration = 0
    this._galleryScanCount = 0
    this._idleUrlById = new Map()
  }
  invalidateGallery() {
    this._idleUrlById = new Map()
    this._galleryGeneration += 1
    this._galleryCache = null
    this._galleryInflight = null
  }
  galleryStats() {
    return {
      scans: this._galleryScanCount,
      generation: this._galleryGeneration,
      cached: Boolean(this._galleryCache),
      cachedAvatars: this._galleryCache?.avatars?.length ?? 0,
    }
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
      const idlePaths = await this.animationPaths(avatarId, 'idle', catalog)
      if (!idlePaths.length) return
      if (!this._idleUrlById.has(avatarId)) {
        const info = await stat(idlePaths[0], { bigint: true }).catch(() => null)
        if (info) {
          const url = canonicalIdleFrameUrl(avatarId, mediaVersion(info))
          this._idleUrlById.set(avatarId, url)
          const rawId = `gallery/${name}`
          if (rawId !== avatarId) this._idleUrlById.set(rawId, url)
        }
      }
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
    const url = id
      ? (this._idleUrlById.get(id) ?? canonicalIdleFrameUrl(id))
      : `/api/kode/avatars/media?type=${encodeURIComponent(type)}&state=idle`
    return { id, url }
  }
  profileView(profile, sessionId, index, model) {
    const defaultModel = this.profiles.defaultModelFor?.(profile.id)?.model ?? profile.defaultModel
    return { ...(profilePresentations([profile], this.profiles.sharedState)[0] ?? profile), avatar: this.avatarForSession(sessionId, profile.type, index, profile.id, model, { defaultModel }) }
  }
  async _fingerprintPaths(paths, captured = null) {
    const tokens = await mapConcurrent(paths, 16, path => captured?.has(path)
      ? statToken(captured.get(path))
      : stat(path, { bigint: true }).then(statToken, () => 'ENOENT'))
    return tokens.join('|')
  }
  async gallerySnapshot({ force = false } = {}) {
    const cached = this._galleryCache
    if (!force && cached) {
      const currentFingerprint = await this._fingerprintPaths(cached.watchedPaths)
      if (this._galleryCache === cached && currentFingerprint === cached.fingerprint) {
        return cached
      }
    }
    const inflight = this._galleryInflight
    if (inflight && inflight.generation === this._galleryGeneration && (!force || inflight.force)) {
      return inflight.promise
    }
    const generation = this._galleryGeneration
    const promise = this._scanGallery().then(snapshot => {
      if (this._galleryGeneration !== generation) return this.gallerySnapshot()
      if (this._galleryInflight?.promise === promise) {
        this._galleryCache = snapshot
        this._idleUrlById = snapshot.idleUrls
      }
      return snapshot
    }).finally(() => {
      if (this._galleryInflight?.promise === promise) this._galleryInflight = null
    })
    this._galleryInflight = { generation, force, promise }
    return promise
  }
  async gallery(options) {
    const snapshot = await this.gallerySnapshot(options)
    return snapshot.avatars
  }
  async _scanGallery() {
    this._galleryScanCount += 1
    // Picker visibility is entry-frontend metadata. Keep media IDs stable so
    // existing conversations can retain artwork removed from the picker.
    const watched = new Set([this.root, join(this.root, '.dsh-gallery.json'), join(this.root, 'gallery')])
    if (this.bundled) {
      watched.add(this.bundled)
      watched.add(join(this.bundled, 'gallery'))
    }
    const statCache = new Map()
    const mediaIndex = new Map()
    const [rootReal, bundledReal, catalog] = await Promise.all([
      realpath(this.root).catch(() => undefined),
      this.bundled ? realpath(this.bundled).catch(() => undefined) : undefined,
      this.galleryCatalog(),
    ])
    const hidden = Array.isArray(catalog.hidden) ? catalog.hidden : []
    const boundaries = { root: rootReal, bundled: bundledReal, statCache, watched }
    let entries
    try { entries = await readdir(join(this.root, 'gallery'), { withFileTypes: true }) } catch (error) { if (error.code !== 'ENOENT') throw error; entries = [] }
    const userDirNames = entries
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') && !entry.name.includes('.backup-'))
      .map(entry => entry.name)
      .sort((a, b) => a.localeCompare(b))
      .slice(0, 256)
    for (const name of userDirNames) watched.add(join(this.root, 'gallery', name))
    const ids = new Set(userDirNames.map(name => `gallery/${name}`))
    if (this.bundled) for (const id of bundledIds) if (!catalog.renamed?.[id]) ids.add(id)

    const sortedIds = [...ids].sort((a, b) => a.localeCompare(b))
    const rows = await mapConcurrent(sortedIds, 6, async id => {
      if (hidden.includes(id) || resolveGalleryId(id, catalog) !== id) return null
      const userIdle = await this.userFrames(id, 'idle', boundaries)
      const idlePaths = userIdle.length ? userIdle : await this.bundledFrames(id, 'idle', boundaries)
      if (!idlePaths.length) return null
      const prefix = `/api/kode/avatars/media?avatar=${encodeURIComponent(id)}`
      const version = async path => {
        const cachedInfo = statCache.get(path)
        if (cachedInfo) return mediaVersion(cachedInfo)
        try {
          const info = await stat(path, { bigint: true })
          statCache.set(path, info)
          return mediaVersion(info)
        } catch {
          return '0'
        }
      }
      const framePaths = {}
      const animations = Object.fromEntries(await Promise.all([...states].map(async state => {
        const statePaths = state === 'idle' ? idlePaths : await this.animationPaths(id, state, catalog, boundaries)
        framePaths[state] = statePaths
        for (const path of statePaths) watched.add(path)
        const urls = await Promise.all(statePaths.map(async (path, index) => `${prefix}&state=${state}&frame=${index + 1}&v=${await version(path)}`))
        return [state, urls]
      })))
      const [still, video, bannerFile] = await Promise.all([
        this.backgroundPath(id, catalog, boundaries),
        this.backgroundVideoPath(id, catalog, boundaries),
        this.bannerPath(id, catalog, boundaries),
      ])
      for (const path of [still, video, bannerFile]) if (path) watched.add(path)
      const media = { states: framePaths, background: still, backgroundVideo: video, banner: bannerFile }
      mediaIndex.set(id, media)
      const [background, backgroundVideo, banner] = await Promise.all([
        this.backgroundUrl(id, still, '', statCache),
        this.backgroundVideoUrl(id, video, boundaries),
        this.backgroundUrl(id, bannerFile, '&variant=banner', statCache),
      ])
      const readOnly = !userIdle.length
      const aliases = Object.keys(catalog.renamed ?? {}).filter(alias => resolveGalleryId(alias, catalog) === id)
      for (const alias of aliases) mediaIndex.set(alias, media)
      const canonicalUrl = animations.idle[0]
      return {
        id,
        name: id.slice(8).replace(/^\d+-/, ''),
        aliases,
        url: canonicalUrl,
        animations,
        ...(readOnly ? { readOnly: true } : {}),
        ...(background ? { background } : {}),
        ...(backgroundVideo ? { backgroundVideo } : {}),
        ...(banner ? { banner } : {}),
      }
    })
    const avatars = rows.filter(Boolean)
    const nextIdleUrls = new Map()
    for (const row of avatars) {
      nextIdleUrls.set(row.id, row.url)
      for (const alias of row.aliases ?? []) nextIdleUrls.set(alias, row.url)
    }
    const watchedPaths = [...watched]
    const fingerprint = await this._fingerprintPaths(watchedPaths, statCache)
    const payload = JSON.stringify({ avatars, canRename: true })
    const etag = buildEntityTag(`gallery:${payload}`)
    return { avatars, payload, etag, watchedPaths, fingerprint, mediaIndex, rootReal, bundledReal, idleUrls: nextIdleUrls }
  }
  async galleryCatalog() {
    try { return JSON.parse(await readFile(join(this.root, '.dsh-gallery.json'), 'utf8')) }
    catch (error) { if (error.code === 'ENOENT') return { version: 1 }; throw error }
  }
  async checkWritableGallery() {
    if (!this.bundled) return
    const bundle = await realpath(this.bundled).catch(() => undefined)
    if (bundle && await realpath(this.root).catch(() => undefined) === bundle) {
      throw new Error('内置头像库只读，请为用户头像选择单独的目录。')
    }
  }
  renameAvatar(avatarId, inputName) {
    const task = this.galleryWrites.then(async () => {
      const name = typeof inputName === 'string' ? inputName.trim() : ''
      if (!name || name.length > 80 || Buffer.byteLength(name) > 240 || /^[.]/.test(name) || /[\/\\\x00-\x1f<>:"|?*]/.test(name) || name.includes('..') || /[. ]$/.test(name) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) throw new Error('名称不能包含路径或特殊字符，长度须为 1–80 字。')
      if (!validAvatarId(avatarId)) throw new Error('无效头像标识。')
      await this.checkWritableGallery()
      const before = await this.galleryCatalog(), oldId = resolveGalleryId(avatarId, before), newId = `gallery/${name}`
      const row = oldId && (await this.gallery()).find(row => row.id === oldId)
      if (!row) throw new Error('头像不存在，请刷新头像库。')
      if (row.readOnly) throw new Error('内置头像不能重命名。')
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
      this.invalidateGallery()
      try {
        // Old URLs (including SSH session references) continue resolving while
        // all local native/GUI/default appearance records adopt the new folder.
        await writePrivateJson(catalogPath, next)
        this.invalidateGallery()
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
        this.invalidateGallery()
        throw error
      }
    })
    this.galleryWrites = task.catch(() => {})
    return task
  }
  async safeMedia(candidate, limit = 4 * 1024 * 1024, root = this.root, context = null) {
    try {
      const boundary = context
        ? (root === this.root ? context.root : root === this.bundled ? context.bundled : await realpath(root))
        : await realpath(root)
      if (!boundary) return
      const file = await realpath(candidate)
      if (!isPathInside(boundary, file)) return
      const info = await stat(file, { bigint: true })
      if (info.isFile() && info.size > 0n && info.size <= BigInt(limit)) {
        context?.statCache?.set(file, info)
        if (candidate !== file) context?.watched?.add(candidate)
        return file
      }
    } catch { /* Missing or incomplete artwork is optional. */ }
  }
  async animationPaths(id, state, catalog, context = null) {
    id = resolveGalleryId(id, catalog ?? await this.galleryCatalog())
    if (!id || !states.has(state)) return []
    const user = await this.userFrames(id, state, context)
    if (user.length) return user
    const frames = await this.bundledFrames(id, state, context)
    return frames.length || state === 'idle' ? frames : this.animationPaths(id, 'idle', catalog, context)
  }
  bundledFrames(id, state, context = null) {
    if (!this.bundled || !bundledIds.has(id)) return []
    return this.framesIn(this.bundled, id, [join(this.bundled, id, state)], context, false)
  }
  async userFrames(id, state, context = null) {
    const root = join(this.root, id)
    if (!(await lstat(root).catch(() => null))?.isDirectory()) return []
    return this.framesIn(this.root, id, state === 'idle' ? [join(root, 'idle'), root] : [join(root, state)], context, true)
  }
  async framesIn(base, id, directories, context = null, trackWatched = false) {
    const root = join(base, id)
    for (const directory of directories) {
      let entries
      try { entries = await readdir(directory, { withFileTypes: true }) } catch { continue }
      if (trackWatched) context?.watched?.add(directory)
      const rootNames = new Set(entries.map(entry => entry.name))
      const subfolders = entries
        .filter(row => row.isDirectory() && !row.name.startsWith('.') && (directory !== root || !states.has(row.name)))
        .map(row => join(directory, row.name))
        .sort()
      const folders = [directory, ...subfolders]
      const frames = []
      for (const folder of folders) {
        let names = rootNames
        if (folder !== directory) {
          let subEntries
          try { subEntries = await readdir(folder, { withFileTypes: true }) } catch { continue }
          if (trackWatched) context?.watched?.add(folder)
          names = new Set(subEntries.map(entry => entry.name))
        }
        for (let frame = 1; frame <= 4; frame++) {
          const stem = `frame-0${frame}`
          for (const ext of ['png', 'svg', 'webp']) {
            const name = `${stem}.${ext}`
            if (!names.has(name)) continue
            const path = await this.safeMedia(join(folder, name), undefined, base, context)
            if (path) { frames.push(path); break }
          }
        }
        if (frames.length >= 24) break
      }
      if (frames.length) return frames.slice(0, 24)
    }
    return []
  }
  async indexedMedia(path) {
    // Revalidate the canonical path so a symlink swap cannot escape the media roots.
    return path && await realpath(path).catch(() => null) === path ? path : undefined
  }
  async imagePath(id, state, frame = 1) {
    return await this.indexedMedia(this._galleryCache?.mediaIndex.get(id)?.states[state]?.[frame - 1])
      ?? (await this.animationPaths(id, state))[frame - 1]
  }
  async galleryMedia(id, catalog, names, limit, context = null) {
    id = resolveGalleryId(id, catalog ?? await this.galleryCatalog())
    if (!id) return
    for (const root of this.bundled && bundledIds.has(id) ? [this.root, this.bundled] : [this.root]) {
      for (const name of names) {
        const path = await this.safeMedia(join(root, id, name), limit, root, context)
        if (path) return path
      }
    }
  }
  async backgroundPath(id, catalog, context = null) {
    return (context || catalog ? undefined : await this.indexedMedia(this._galleryCache?.mediaIndex.get(id)?.background))
      ?? this.galleryMedia(id, catalog, ['background.png', 'background.jpg', 'background.jpeg', 'background.webp'], 16 * 1024 * 1024, context)
  }
  async bannerPath(id, catalog, context = null) {
    return (context || catalog ? undefined : await this.indexedMedia(this._galleryCache?.mediaIndex.get(id)?.banner))
      ?? this.galleryMedia(id, catalog, ['banner.png', 'banner.jpg', 'banner.jpeg', 'banner.webp'], 8 * 1024 * 1024, context)
  }
  async backgroundVideoPath(id, catalog, context = null) {
    return (context || catalog ? undefined : await this.indexedMedia(this._galleryCache?.mediaIndex.get(id)?.backgroundVideo))
      ?? this.galleryMedia(id, catalog, ['background.mp4'], MAX_BACKGROUND_VIDEO_BYTES, context)
  }
  async backgroundUrl(id, path, variant = '', statCache = null) {
    if (!path) return
    const revision = statCache?.get(path) ?? await stat(path, { bigint: true }).catch(error => { if (error.code !== 'ENOENT') throw error })
    if (revision) return `/api/kode/avatars/background?avatar=${encodeURIComponent(id)}${variant}&v=${mediaVersion(revision)}`
  }
  async backgroundVideoUrl(id, path, { root, bundled, statCache, watched }) {
    if (!path) return
    const info = statCache.get(path) ?? await stat(path, { bigint: true }).catch(() => null)
    if (!info) return
    const { cacheDir, underRoot, underBundled } = this.mediaCacheLocationForRoots(path, root, bundled)
    let version = backgroundVideoVersion(info)
    if (underRoot && !underBundled && cacheDir) {
      const cached = await cachedBackgroundVideo(path, cacheDir, info)
      watched.add(cached.path)
      statCache.set(cached.path, cached.info)
      version = cached.version ?? version
    }
    return `/api/kode/avatars/background?avatar=${encodeURIComponent(id)}&variant=video&v=${version}`
  }
  async mediaCacheLocation(sourcePath) {
    const [rootReal, bundledReal] = this._galleryCache
      ? [this._galleryCache.rootReal, this._galleryCache.bundledReal]
      : await Promise.all([
        realpath(this.root).catch(() => undefined),
        this.bundled ? realpath(this.bundled).catch(() => undefined) : undefined,
      ])
    return this.mediaCacheLocationForRoots(sourcePath, rootReal, bundledReal)
  }
  mediaCacheLocationForRoots(sourcePath, rootReal, bundledReal) {
    const underRoot = Boolean(rootReal && isPathInside(rootReal, sourcePath))
    const underBundled = Boolean(bundledReal && isPathInside(bundledReal, sourcePath) && bundledReal !== rootReal)
    const cacheDir = this.thumbCacheDirectory
      ?? (underRoot ? join(this.root, '.cache', 'media-thumbs')
        : underBundled ? join(tmpdir(), 'kode-bundled-media-thumbs')
        : null)
    return { cacheDir, underRoot, underBundled }
  }
  async resolveMediaDelivery(sourcePath, mime, { defaultWidth = null, requestedWidth = null, orig = false, allowDownsample = true, firstFrame = false, limit = 4 * 1024 * 1024, warmSignal } = {}) {
    warmSignal?.throwIfAborted()
    const info = await stat(sourcePath)
    if (!info.isFile() || info.size <= 0 || info.size > limit) throw new Error('Invalid media file')
    if (!allowDownsample || orig) {
      return resolveOptimizedMedia({ sourcePath, sourceInfo: info, mime, orig: true })
    }
    const targetWidth = requestedWidth ?? defaultWidth
    if (!targetWidth) {
      return resolveOptimizedMedia({ sourcePath, sourceInfo: info, mime, orig: true })
    }
    const { cacheDir, underBundled } = await this.mediaCacheLocation(sourcePath)
    const compactBundledBackground = underBundled && targetWidth === 960
      && /(?:^|\/)background\.webp$/i.test(sourcePath) && info.size <= COMPACT_BUNDLED_BACKGROUND_BYTES
    return resolveOptimizedMedia({
      sourcePath,
      sourceInfo: info,
      mime,
      targetWidth,
      orig: compactBundledBackground,
      cacheDir,
      firstFrame,
      skipCompactWebp: underBundled && !requestedWidth,
      tools: this.thumbTools,
      maxConcurrency: this.thumbConcurrency,
      warmSignal,
    })
  }
  importBackground(id, request) {
    const task = this.galleryWrites.then(async () => {
      await this.checkWritableGallery()
      const resolved = resolveGalleryId(id, await this.galleryCatalog())
      if (!resolved || !await this.imagePath(resolved, 'idle')) throw new Error('请先选择一个可用的自定义头像。')
      // An explicit upload creates just a user override, never a copy of the bundle.
      if (bundledIds.has(resolved)) {
        const gallery = join(this.root, 'gallery')
        await mkdir(gallery, { recursive: true })
        if ((await realpath(gallery)) !== join(await realpath(this.root), 'gallery')) throw new Error('无效头像目录。')
        await mkdir(join(this.root, resolved), { recursive: true })
      }
      const expected = join(await realpath(this.root), resolved)
      const directory = await realpath(expected)
      if (directory !== expected || !(await lstat(directory)).isDirectory()) throw new Error('无效头像目录。')
      await importBackgroundVideo(directory, request)
      this.invalidateGallery()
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

export function registerAvatarApi(ctx, appearance, { thumbIdleMs = THUMB_PREWARM_IDLE_MS } = {}) {
  const prewarmStop = new AbortController()
  let thumbSnapshot, thumbRun, thumbJob
  let thumbPass = Promise.resolve()
  let foregroundMedia = 0
  let lastForegroundAt = 0

  function scheduleThumbnailPrewarm(snapshot) {
    if (prewarmStop.signal.aborted || thumbSnapshot === snapshot || !snapshot.mediaIndex) return
    thumbSnapshot = snapshot
    thumbRun?.abort()
    thumbRun = new AbortController()
    const signal = AbortSignal.any([prewarmStop.signal, thumbRun.signal])
    // An aborted sharp operation can still be finishing its native encode.
    thumbPass = thumbPass.then(() => prewarmThumbnails(snapshot, signal)).catch(() => {})
  }

  async function prewarmThumbnails(snapshot, signal) {
    await delay(thumbIdleMs, undefined, { signal, ref: false })
    const seen = new Set()
    async function warm(path, requestedWidth, firstFrame, limit) {
      if (!path) return
      const key = JSON.stringify([path, requestedWidth])
      if (seen.has(key)) return
      seen.add(key)
      const mime = imageMime(path)
      if (!mime || mime === 'image/svg+xml') return
      do {
        while (foregroundMedia || Date.now() - lastForegroundAt < thumbIdleMs) {
          await delay(thumbIdleMs, undefined, { signal, ref: false })
        }
        signal.throwIfAborted()
        const job = thumbJob = new AbortController()
        try {
          if (await appearance.indexedMedia(path)) {
            await appearance.resolveMediaDelivery(path, mime, {
              requestedWidth, firstFrame, limit, warmSignal: AbortSignal.any([signal, job.signal]),
            })
          }
        } catch {
          // A file may disappear between the gallery scan and the idle pass.
        } finally {
          if (thumbJob === job) thumbJob = undefined
        }
        if (!job.signal.aborted) return
      } while (!signal.aborted)
    }
    for (const { id } of snapshot.avatars) {
      const media = snapshot.mediaIndex.get(id)
      for (const width of BACKGROUND_PREWARM_WIDTHS) {
        await warm(media.background, width, false, 16 * 1024 * 1024)
      }
      for (const state of states) {
        await warm(media.states[state]?.[0], DEFAULT_AVATAR_THUMB_WIDTH, true)
      }
    }
  }

  let warmedSnapshot, timer, currentPrewarm
  function scheduleVideoPrewarm(snapshot) {
    if (prewarmStop.signal.aborted || warmedSnapshot === snapshot || !snapshot.mediaIndex) return
    warmedSnapshot = snapshot
    clearTimeout(timer)
    currentPrewarm?.abort()
    currentPrewarm = new AbortController()
    const signal = AbortSignal.any([prewarmStop.signal, currentPrewarm.signal])
    timer = setTimeout(() => {
      void prewarmBackgroundVideos(videoCandidates(snapshot), signal).catch(() => {})
    }, 30_000)
    timer.unref()
  }
  async function* videoCandidates(snapshot) {
    const paths = new Set([...snapshot.mediaIndex.values()].map(media => media.backgroundVideo).filter(Boolean))
    for (const path of paths) {
      if (prewarmStop.signal.aborted || warmedSnapshot !== snapshot) return
      const { cacheDir, underRoot, underBundled } = await appearance.mediaCacheLocation(path)
      if (underRoot && !underBundled && cacheDir && await appearance.indexedMedia(path)) yield { path, cacheDir }
    }
  }
  const unregister = ctx.webServer.register({ kind: 'prefix', path: '/api/kode/avatars', handler: async (req, res, peer) => {
    const admitted = admitHostRequest(ctx, req, peer), send = (status, value) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)) }
    if ('rejection' in admitted || admitted.peer.principal.kind !== 'owner') return send(403, { error: 'Host owner required' })
    let foreground = false
    try {
      const url = new URL(req.url, 'http://localhost')
      foreground = url.pathname === '/api/kode/avatars/media' || url.pathname === '/api/kode/avatars/background'
      if (foreground) {
        foregroundMedia += 1
        thumbJob?.abort()
      }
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
          const { cacheDir, underRoot, underBundled } = await appearance.mediaCacheLocation(path)
          const info = await stat(path, { bigint: true })
          const version = url.searchParams.get('v')
          const sourceVersion = backgroundVideoVersion(info)
          const canRemux = underRoot && !underBundled && cacheDir
          if (version?.startsWith(`${VIDEO_REMUX_VERSION}-`)) {
            const cached = canRemux && await cachedBackgroundVideo(path, cacheDir, info)
            if (cached && cached.version === version) {
              try {
                return await streamBackgroundVideo(req, res, cached.path, { version, remux: true })
              } catch (error) {
                // The cache may be pruned between lookup and open.
                if (error.code !== 'ENOENT') throw error
              }
            }
            res.writeHead(307, {
              'cache-control': 'no-store',
              location: `/api/kode/avatars/background?avatar=${encodeURIComponent(id)}&variant=video&v=${sourceVersion}`,
            })
            return res.end()
          }
          if (version?.startsWith('source-') && version !== sourceVersion) {
            return send(404, { error: 'Background unavailable' })
          }
          if (canRemux) await resolveBackgroundVideo(path, cacheDir, { source: info })
          return await streamBackgroundVideo(req, res, path, {
            version: sourceVersion,
            immutable: version === sourceVersion,
          })
        }
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, { error: 'GET required' })
      if (url.pathname === '/api/kode/avatars') {
        if (req.method !== 'GET') return send(405, { error: 'GET required' })
        const force = url.searchParams.get('force') === '1'
        const snapshot = await appearance.gallerySnapshot({ force })
        scheduleVideoPrewarm(snapshot)
        scheduleThumbnailPrewarm(snapshot)
        const headers = { 'content-type': 'application/json', 'cache-control': 'private, no-cache', etag: snapshot.etag }
        if (ifNoneMatchMatches(req.headers?.['if-none-match'], snapshot.etag)) {
          res.writeHead(304, { 'cache-control': 'private, no-cache', etag: snapshot.etag })
          res.end()
          return
        }
        res.writeHead(200, headers)
        res.end(snapshot.payload)
        return
      }
      if (url.pathname === '/api/kode/avatars/generation-prompt') {
        if (req.method !== 'GET') return send(405, { error: 'GET required' })
        return send(200, await avatarGenerationPrompt(appearance, { avatarId: url.searchParams.get('avatar'), backgroundOnly: url.searchParams.get('mode') === 'background', botName: url.searchParams.get('bot_name') ?? '', botPersona: url.searchParams.get('bot_persona') ?? '' }))
      }
      const hasVersion = Boolean(url.searchParams.get('v')?.trim())
      const cacheControl = mediaCacheControl(hasVersion)
      const orig = url.searchParams.get('orig') === '1' || url.searchParams.get('orig') === 'true'
      const requestedWidth = normalizeTargetWidth(url.searchParams.get('w'))
      if (url.pathname === '/api/kode/avatars/background') {
        const variant = url.searchParams.get('variant')
        const id = url.searchParams.get('avatar') ?? ''
        const bannerPath = variant === 'banner' ? await appearance.bannerPath(id) : undefined
        const path = bannerPath ?? await appearance.backgroundPath(id)
        if (!path) return send(404, { error: 'Background unavailable' })
        const mime = imageMime(path) ?? 'image/png'
        const delivery = await appearance.resolveMediaDelivery(path, mime, {
          limit: path === bannerPath ? 8 * 1024 * 1024 : 16 * 1024 * 1024,
          defaultWidth: variant === 'banner' ? DEFAULT_BANNER_THUMB_WIDTH : DEFAULT_BACKGROUND_THUMB_WIDTH,
          requestedWidth,
          orig,
          allowDownsample: true,
        })
        const commonHeaders = { 'cache-control': cacheControl, etag: delivery.etag, 'x-content-type-options': 'nosniff' }
        if (ifNoneMatchMatches(req.headers?.['if-none-match'], delivery.etag)) {
          res.writeHead(304, commonHeaders)
          res.end()
          return
        }
        const body = req.method === 'HEAD' ? undefined : delivery.buffer ?? await readFile(delivery.path)
        res.writeHead(200, { ...commonHeaders, 'content-type': delivery.mime, 'content-length': delivery.size })
        if (req.method === 'HEAD') { res.end(); return }
        res.end(body)
        return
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
      const mime = imageMime(path)
      if (!mime) return send(404, { error: 'Avatar unavailable' })
      const delivery = await appearance.resolveMediaDelivery(path, mime, {
        defaultWidth: DEFAULT_AVATAR_THUMB_WIDTH,
        firstFrame: frame === 1,
        requestedWidth,
        orig,
        allowDownsample: !icon && mime !== 'image/svg+xml',
      })
      const commonHeaders = {
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        'cache-control': cacheControl,
        etag: delivery.etag,
        'x-content-type-options': 'nosniff',
      }
      if (ifNoneMatchMatches(req.headers?.['if-none-match'], delivery.etag)) {
        res.writeHead(304, commonHeaders)
        res.end()
        return
      }
      res.writeHead(200, { ...commonHeaders, 'content-type': delivery.mime, 'content-length': delivery.size })
      if (req.method === 'HEAD') { res.end(); return }
      res.end(delivery.buffer ?? await readFile(delivery.path))
    } catch (error) { send(req.method === 'POST' ? error.status ?? 400 : 404, { error: req.method === 'POST' ? error.message : 'Avatar unavailable' }) } finally {
      if (foreground) {
        foregroundMedia -= 1
        lastForegroundAt = Date.now()
      }
    }
  } })
  return () => {
    clearTimeout(timer)
    prewarmStop.abort()
    unregister()
  }
}
