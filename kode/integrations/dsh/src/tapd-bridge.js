/**
 * Kode TAPD integration for dsh:
 * - Zero-config auto-discovery of existing local TAPD credentials (environment
 *   variables or local CLI MCP configs such as ~/.claude-internal/.claude.json,
 *   ~/.codebuddy/mcp.json, ~/.cursor/mcp.json) without copying secrets into
 *   shared state.
 * - Self-contained local configuration (`0600` credentials file) when no
 *   internal global config exists: a single Personal Access Token (or OpenAPI
 *   app user/password) lights up TAPD across every Agent backend in Kode.
 * - Dual-channel execution: TAPD Streamable HTTP MCP (`lookup_tapd_tool`,
 *   `lookup_tool_param_schema`, `proxy_execute_tool`) plus TAPD OpenAPI v2
 *   fallback and release version management (`versions_get` / `versions_ensure`).
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { admitHostRequest } from './host-admission.js'
import { BackendDocument, isDocumentConflictError } from './backend-state.js'

const MAX_BODY_BYTES = 32 * 1024
const VALID_WORKSPACE_ID = /^\d{4,20}$/
const VALID_SITES = new Set(['auto', 'woa', 'cn', 'custom'])

export const TAPD_ENDPOINTS = {
  woa: { mcp: 'https://mcp-oa.tapd.woa.com/mcp/', api: 'http://apiv2.tapd.woa.com' },
  cn: { mcp: 'https://mcp.tapd.cn/mcp/', api: 'https://api.tapd.cn' },
}

export const DEFAULT_TAPD_CONFIG = {
  enabled: true,
  site: 'auto',
  default_workspace_id: '',
  default_workspace_name: '',
  mcp_url: '',
  api_base: '',
}

const WORKSPACE_SCOPED_TOOLS = new Set([
  'stories_get', 'stories_count', 'stories_create', 'stories_update',
  'bugs_get', 'bugs_count', 'bugs_create', 'bugs_update',
  'iterations_get', 'iterations_create', 'iterations_update',
  'tasks_get', 'tasks_create', 'tasks_update',
  'comments_get', 'comments_create',
  'tapd_id_get', 'workspace_get', 'sub_workspaces_get',
  'versions_get', 'versions_create', 'versions_ensure',
  'tcases_get', 'tcases_create', 'wikis_get', 'wikis_create', 'wikis_update',
  'tapd_fields_summary_get', 'tapd_file_upload_url_generate',
])

const OPENAPI_TOOL_SCHEMAS = {
  user_participant_workspace_get: {
    description: '获取当前账号参与的 TAPD 项目列表（无需参数）。',
    input_schema: { type: 'object', properties: { nick: { type: 'string', description: '用户名（OpenAPI Basic 模式可选）' } } },
  },
  workspace_get: {
    description: '获取指定 TAPD 项目基本信息。',
    input_schema: { type: 'object', properties: { workspace_id: { type: 'string' } }, required: ['workspace_id'] },
  },
  tapd_id_get: {
    description: '将 7-9 位 TAPD 短 ID 转换为 19 位长 ID。',
    input_schema: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string' },
        id: { type: 'string', description: '短 ID，多个用逗号分隔' },
        entity_type: { type: 'string', enum: ['story', 'bug', 'task', 'iteration'], description: '实体类型（默认 story 或 bug）' },
      },
      required: ['workspace_id', 'id'],
    },
  },
  stories_get: {
    description: '查询 TAPD 需求列表或按 ID 查询需求详情。',
    input_schema: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string' },
        id: { type: 'string', description: '19 位长 ID（或短 ID，将自动补齐）' },
        name: { type: 'string' },
        status: { type: 'string' },
        v_status: { type: 'string' },
        iteration_id: { type: 'string' },
        owner: { type: 'string' },
        label: { type: 'string' },
        fields: { type: 'string' },
        with_v_status: { type: 'string' },
        limit: { type: 'integer' },
        page: { type: 'integer' },
      },
      required: ['workspace_id'],
    },
  },
  stories_create: {
    description: '创建 TAPD 需求。',
    input_schema: {
      type: 'object',
      properties: { workspace_id: { type: 'string' }, name: { type: 'string' }, description: { type: 'string' }, iteration_id: { type: 'string' }, owner: { type: 'string' }, creator: { type: 'string' }, priority: { type: 'string' } },
      required: ['workspace_id', 'name'],
    },
  },
  stories_update: {
    description: '更新 TAPD 需求状态或字段。',
    input_schema: {
      type: 'object',
      properties: { workspace_id: { type: 'string' }, id: { type: 'string' }, name: { type: 'string' }, status: { type: 'string' }, v_status: { type: 'string' }, owner: { type: 'string' }, current_user: { type: 'string' } },
      required: ['workspace_id', 'id'],
    },
  },
  bugs_get: {
    description: '查询 TAPD 缺陷（Bug）列表或按 ID 查询详情。',
    input_schema: {
      type: 'object',
      properties: {
        workspace_id: { type: 'string' },
        id: { type: 'string', description: '19 位长 ID（或短 ID，将自动补齐）' },
        title: { type: 'string' },
        status: { type: 'string' },
        v_status: { type: 'string' },
        severity: { type: 'string' },
        module: { type: 'string' },
        iteration_id: { type: 'string' },
        current_owner: { type: 'string' },
        fixer: { type: 'string' },
        fields: { type: 'string' },
        limit: { type: 'integer' },
        page: { type: 'integer' },
      },
      required: ['workspace_id'],
    },
  },
  bugs_create: {
    description: '创建 TAPD 缺陷（Bug）。',
    input_schema: {
      type: 'object',
      properties: { workspace_id: { type: 'string' }, title: { type: 'string' }, description: { type: 'string' }, severity: { type: 'string' }, priority: { type: 'string' }, module: { type: 'string' }, iteration_id: { type: 'string' }, current_owner: { type: 'string' }, reporter: { type: 'string' } },
      required: ['workspace_id', 'title'],
    },
  },
  bugs_update: {
    description: '更新 TAPD 缺陷（流转状态 v_status、填写合入版本 version_fix、转交处理人 current_owner 等）。',
    input_schema: {
      type: 'object',
      properties: { workspace_id: { type: 'string' }, id: { type: 'string' }, status: { type: 'string' }, v_status: { type: 'string' }, version_fix: { type: 'string' }, resolution: { type: 'string' }, current_owner: { type: 'string' }, fixer: { type: 'string' }, current_user: { type: 'string' } },
      required: ['workspace_id', 'id'],
    },
  },
  iterations_get: {
    description: '查询 TAPD 迭代列表。',
    input_schema: {
      type: 'object',
      properties: { workspace_id: { type: 'string' }, id: { type: 'string' }, name: { type: 'string' }, status: { type: 'string' }, limit: { type: 'integer' }, page: { type: 'integer' } },
      required: ['workspace_id'],
    },
  },
  tasks_get: {
    description: '查询 TAPD 任务列表。',
    input_schema: {
      type: 'object',
      properties: { workspace_id: { type: 'string' }, id: { type: 'string' }, story_id: { type: 'string' }, iteration_id: { type: 'string' }, owner: { type: 'string' }, status: { type: 'string' }, limit: { type: 'integer' } },
      required: ['workspace_id'],
    },
  },
  comments_get: {
    description: '获取需求或缺陷下的评论列表。',
    input_schema: {
      type: 'object',
      properties: { workspace_id: { type: 'string' }, entry_id: { type: 'string' }, entry_type: { type: 'string', enum: ['bug', 'stories', 'story', 'tasks'] }, limit: { type: 'integer' } },
      required: ['workspace_id', 'entry_id'],
    },
  },
  comments_create: {
    description: '向需求或缺陷添加评论。',
    input_schema: {
      type: 'object',
      properties: { workspace_id: { type: 'string' }, entry_id: { type: 'string' }, entry_type: { type: 'string', enum: ['bug', 'stories', 'tasks'] }, author: { type: 'string' }, description: { type: 'string' } },
      required: ['workspace_id', 'entry_id', 'description'],
    },
  },
  versions_get: {
    description: '查询项目发布版本列表（OpenAPI /versions）。',
    input_schema: {
      type: 'object',
      properties: { workspace_id: { type: 'string' }, name: { type: 'string' }, limit: { type: 'integer' } },
      required: ['workspace_id'],
    },
  },
  versions_ensure: {
    description: '幂等创建项目发布版本（若同名版本已存在则直接返回，否则创建；需 OpenAPI 凭证）。',
    input_schema: {
      type: 'object',
      properties: { workspace_id: { type: 'string' }, name: { type: 'string' }, creator: { type: 'string' }, owner: { type: 'string' }, description: { type: 'string' } },
      required: ['workspace_id', 'name', 'creator'],
    },
  },
}

const clean = (value, max = 256) => typeof value === 'string' ? value.trim().slice(0, max) : ''

function cleanHttpUrl(value) {
  const text = clean(value, 512)
  if (!text) return ''
  try {
    const parsed = new URL(text)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : ''
  } catch {
    return ''
  }
}

function expandEnvPlaceholders(value, env = process.env) {
  if (typeof value !== 'string') return ''
  let unresolved = false
  const expanded = value.replace(/\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, key) => {
    const found = env?.[key]
    if (typeof found === 'string' && found.trim()) return found.trim()
    unresolved = true
    return ''
  })
  return unresolved ? '' : expanded.trim()
}

export function defaultDiscoveryFiles(home = homedir()) {
  return [
    { label: '~/.claude-internal/.claude.json', path: join(home, '.claude-internal', '.claude.json') },
    { label: '~/.claude.json', path: join(home, '.claude.json') },
    { label: '~/.tclaude/.claude.json', path: join(home, '.tclaude', '.claude.json') },
    { label: '~/.codebuddy/mcp.json', path: join(home, '.codebuddy', 'mcp.json') },
    { label: '~/.codebuddy.json', path: join(home, '.codebuddy.json') },
    { label: '~/.cursor/mcp.json', path: join(home, '.cursor', 'mcp.json') },
  ]
}

export async function discoverLocalTapdConfig({ env = process.env, files = defaultDiscoveryFiles() } = {}) {
  const envToken = clean(env.TAPD_MCP_ACCESS_TOKEN || env.TAPD_ACCESS_TOKEN || env.TAPD_PERSONAL_ACCESS_TOKEN, 512)
  const envApiUser = clean(env.TAPD_API_USER, 128)
  const envApiPassword = clean(env.TAPD_API_PASSWORD, 256)
  const envWorkspaceId = clean(env.PALM_TAPD_WORKSPACE_ID || env.TAPD_WORKSPACE_ID, 32)

  let fileMcp = null
  for (const item of files) {
    try {
      const parsed = JSON.parse(await readFile(item.path, 'utf8'))
      const servers = parsed?.mcpServers
      if (!servers || typeof servers !== 'object') continue
      for (const [name, spec] of Object.entries(servers)) {
        if (!spec || typeof spec !== 'object') continue
        const url = cleanHttpUrl(expandEnvPlaceholders(spec.url ?? '', env))
        if (!/tapd/i.test(name) && !/tapd/i.test(url)) continue
        let token = ''
        let headerName = 'X-Tapd-Access-Token'
        const headers = spec.headers && typeof spec.headers === 'object' ? spec.headers : {}
        for (const [hk, hv] of Object.entries(headers)) {
          const resolved = expandEnvPlaceholders(String(hv ?? ''), env)
          if (!resolved) continue
          const lower = hk.toLowerCase()
          if (lower === 'x-tapd-access-token') {
            token = resolved
            headerName = hk
            break
          }
          if (lower === 'authorization') {
            token = resolved.replace(/^Bearer\s+/i, '').trim()
            headerName = hk
            break
          }
        }
        if (url && token) {
          fileMcp = { url, token, headerName, label: item.label, serverName: name }
          break
        }
      }
      if (fileMcp) break
    } catch { /* unreadable or absent config is ignored */ }
  }

  return {
    token: envToken || fileMcp?.token || '',
    mcpUrl: fileMcp?.url || '',
    headerName: envToken ? 'X-Tapd-Access-Token' : (fileMcp?.headerName || 'X-Tapd-Access-Token'),
    apiUser: envApiUser,
    apiPassword: envApiPassword,
    workspaceId: VALID_WORKSPACE_ID.test(envWorkspaceId) ? envWorkspaceId : '',
    source: envToken || (envApiUser && envApiPassword) ? 'env' : fileMcp ? 'local_mcp' : 'none',
    sourceLabel: envToken
      ? '环境变量 TAPD_ACCESS_TOKEN'
      : (envApiUser && envApiPassword)
        ? '环境变量 TAPD_API_USER / TAPD_API_PASSWORD'
        : (fileMcp?.label ?? ''),
  }
}

export function sanitizeTapdConfig(input = {}, current = DEFAULT_TAPD_CONFIG) {
  const next = { ...current }
  if (typeof input.enabled === 'boolean') next.enabled = input.enabled
  if (typeof input.site === 'string' && VALID_SITES.has(input.site)) next.site = input.site
  if ('default_workspace_id' in input) {
    const id = clean(String(input.default_workspace_id ?? ''), 32)
    if (id && !VALID_WORKSPACE_ID.test(id)) throw new Error('默认项目 ID（workspace_id）应为纯数字，例如 70139249')
    next.default_workspace_id = id
  }
  if ('default_workspace_name' in input) {
    next.default_workspace_name = clean(input.default_workspace_name, 120)
  }
  if ('mcp_url' in input) {
    const raw = clean(input.mcp_url, 512)
    if (raw && !cleanHttpUrl(raw)) throw new Error('自定义 MCP 地址必须是有效的 http(s) URL')
    next.mcp_url = raw ? cleanHttpUrl(raw) : ''
  }
  if ('api_base' in input) {
    const raw = clean(input.api_base, 512).replace(/\/+$/, '')
    if (raw && !cleanHttpUrl(raw)) throw new Error('自定义 OpenAPI 地址必须是有效的 http(s) URL')
    next.api_base = raw
  }
  return next
}

function normalizeLongId(workspaceId, id, entity = 'story') {
  const text = String(id ?? '').trim()
  if (!text || !workspaceId) return text
  return text.split(',').map(part => {
    const item = part.trim()
    if (!/^\d+$/.test(item) || item.length >= 15) return item
    const prefix = entity === 'bug' ? '10' : '11'
    return `${prefix}${workspaceId}${item}`
  }).join(',')
}

function parseMcpToolPayload(result) {
  const text = (result?.content ?? [])
    .filter(item => item?.type === 'text' && typeof item.text === 'string')
    .map(item => item.text)
    .join('\n')
    .trim()
  if (result?.isError) throw new Error(text || 'TAPD MCP 调用返回错误')
  if (!text) return result ?? {}
  try { return JSON.parse(text) } catch { return { text } }
}

function normalizeWorkspaces(raw) {
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(raw?.data)
      ? raw.data
      : Array.isArray(raw?.workspaces)
        ? raw.workspaces
        : []
  const rows = []
  for (const entry of list) {
    const item = entry?.Workspace ?? entry?.workspace ?? entry
    const id = String(item?.id ?? item?.workspace_id ?? '').trim()
    if (!id) continue
    rows.push({
      id,
      name: String(item?.name ?? item?.pretty_name ?? id).trim(),
      pretty_name: item?.pretty_name ? String(item.pretty_name).trim() : '',
      status: item?.status ? String(item.status) : 'normal',
    })
  }
  return rows
}

export class TapdBridge {
  constructor(backend, {
    logger,
    storageFile,
    env = process.env,
    discoveryFiles,
    fetcher = globalThis.fetch,
    createMcpClient,
  } = {}) {
    this.backend = backend
    this.logger = logger ?? console
    this.env = env
    this.discoveryFiles = discoveryFiles
    this.fetcher = fetcher
    this.createMcpClient = createMcpClient ?? ((url, headers, options) => this.defaultMcpClient(url, headers, options))
    const fallbackFile = storageFile === undefined ? join(homedir(), '.config', 'kode', 'dsh-tapd-bridge.json') : storageFile
    this.document = backend ? new BackendDocument(backend, 'tapd-bridge', { fallbackFile, migrateFallback: storageFile !== undefined }) : null
    const baseFile = fallbackFile || join(homedir(), '.config', 'kode', 'dsh-tapd-bridge.json')
    this.credentialsFile = baseFile + '.credentials'
    this.config = { ...DEFAULT_TAPD_CONFIG }
    this.resolvedMcpUrl = null
    this.resolvedApiBase = null
  }

  async defaultMcpClient(url, headers, { signal } = {}) {
    signal?.throwIfAborted()
    const client = new Client({ name: 'kode-tapd-bridge', version: '0.1.0' })
    const baseFetch = this.fetcher ?? globalThis.fetch
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers },
      ...(baseFetch ? {
        fetch: (input, init) => {
          const combined = signal && init?.signal
            ? AbortSignal.any([signal, init.signal])
            : (signal ?? init?.signal)
          return baseFetch(input, combined ? { ...init, signal: combined } : init)
        },
      } : {}),
    })
    const onAbort = () => {
      void transport.close().catch(() => {})
      void client.close().catch(() => {})
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      await client.connect(transport, signal ? { signal } : undefined)
    } catch (error) {
      signal?.removeEventListener('abort', onAbort)
      await transport.close().catch(() => {})
      await client.close().catch(() => {})
      throw error
    }
    return {
      listTools: (opts) => {
        const activeSignal = opts?.signal ?? signal
        return client.listTools(undefined, activeSignal ? { signal: activeSignal } : undefined)
      },
      callTool: (params, opts) => {
        const activeSignal = opts?.signal ?? signal
        return client.callTool(params, undefined, activeSignal ? { signal: activeSignal } : undefined)
      },
      close: async () => {
        signal?.removeEventListener('abort', onAbort)
        await transport.close().catch(() => {})
        await client.close().catch(() => {})
      },
    }
  }

  async start() {
    await this.loadConfig()
  }

  stop() {}

  async loadConfig() {
    if (!this.document) return this.config
    try {
      const saved = await this.document.read()
      if (saved && typeof saved === 'object') {
        this.config = sanitizeTapdConfig(saved, DEFAULT_TAPD_CONFIG)
      }
    } catch (error) {
      this.logger?.warn?.('Failed to read TAPD bridge config: %s', error.message)
    }
    return this.config
  }

  async readSavedCredentials() {
    try {
      const parsed = JSON.parse(await readFile(this.credentialsFile, 'utf8'))
      return parsed && typeof parsed === 'object' ? parsed : {}
    } catch (error) {
      if (error.code === 'ENOENT') return {}
      throw error
    }
  }

  async saveCredentials(input = {}) {
    if (input.clear) {
      await rm(this.credentialsFile, { force: true })
      this.resolvedMcpUrl = null
      this.resolvedApiBase = null
      return
    }
    const prev = await this.readSavedCredentials().catch(() => ({}))
    const next = { ...prev }
    if ('token' in input) {
      const token = clean(input.token, 512)
      if (/\s/.test(token)) throw new Error('TAPD Token 不能包含空白字符')
      if (input.clear_token) delete next.token
      else if (token) next.token = token
    }
    if ('api_user' in input) {
      const user = clean(input.api_user, 128)
      if (input.clear_openapi) { delete next.api_user; delete next.api_password }
      else next.api_user = user
    }
    if ('api_password' in input) {
      const pwd = clean(input.api_password, 256)
      if (pwd) next.api_password = pwd
    }
    if (!next.token && !(next.api_user && next.api_password)) {
      if (input.clear_token || input.clear_openapi) await rm(this.credentialsFile, { force: true })
      return
    }
    await mkdir(dirname(this.credentialsFile), { recursive: true, mode: 0o700 })
    const temporary = `${this.credentialsFile}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, JSON.stringify(next), { mode: 0o600, flag: 'wx' })
      await rename(temporary, this.credentialsFile)
    } finally {
      await rm(temporary, { force: true })
    }
    this.resolvedMcpUrl = null
    this.resolvedApiBase = null
  }

  async resolveAuth() {
    const [saved, discovered] = await Promise.all([
      this.readSavedCredentials().catch(() => ({})),
      discoverLocalTapdConfig({ env: this.env, ...(this.discoveryFiles ? { files: this.discoveryFiles } : {}) }),
    ])
    const savedToken = clean(saved.token, 512)
    const savedOpenApi = Boolean(clean(saved.api_user, 128) && clean(saved.api_password, 256))
    const token = savedToken || discovered.token || ''
    const apiUser = savedOpenApi ? clean(saved.api_user, 128) : (discovered.apiUser || clean(saved.api_user, 128))
    const apiPassword = savedOpenApi ? clean(saved.api_password, 256) : (discovered.apiPassword || '')
    const hasOpenApi = Boolean(apiUser && apiPassword)
    const source = (savedToken || savedOpenApi) ? 'kode' : discovered.source
    const sourceLabel = source === 'kode'
      ? 'Kode 本机私有配置'
      : (discovered.sourceLabel || '')
    return {
      token,
      headerName: savedToken ? 'X-Tapd-Access-Token' : (discovered.headerName || 'X-Tapd-Access-Token'),
      discoveredMcpUrl: discovered.mcpUrl || '',
      apiUser,
      apiPassword,
      hasToken: Boolean(token),
      hasOpenApi,
      hasSavedKodeCredentials: Boolean(savedToken || savedOpenApi),
      ready: this.config.enabled !== false && Boolean(token || hasOpenApi),
      configured: Boolean(token || hasOpenApi),
      source,
      sourceLabel,
      defaultWorkspaceId: this.config.default_workspace_id || discovered.workspaceId || '',
      defaultWorkspaceName: this.config.default_workspace_name || '',
    }
  }

  async status() {
    const auth = await this.resolveAuth()
    return {
      enabled: this.config.enabled !== false,
      configured: auth.configured,
      ready: auth.ready,
      source: auth.source,
      source_label: auth.sourceLabel,
      has_token: auth.hasToken,
      has_openapi: auth.hasOpenApi,
      has_saved_credentials: auth.hasSavedKodeCredentials,
      api_user: auth.apiUser || '',
      site: this.config.site,
      default_workspace_id: auth.defaultWorkspaceId,
      default_workspace_name: auth.defaultWorkspaceName,
    }
  }

  async configure(patch = {}, credentials = null) {
    if (credentials && typeof credentials === 'object') {
      await this.saveCredentials(credentials)
    }
    const write = async base => {
      const next = sanitizeTapdConfig(patch, base)
      if (this.document) await this.document.write(next)
      return next
    }
    try {
      this.config = await write(this.config)
    } catch (error) {
      if (!this.document || !isDocumentConflictError(error)) throw error
      const latest = await this.document.read()
      this.config = await write(sanitizeTapdConfig(latest ?? {}, DEFAULT_TAPD_CONFIG))
    }
    this.resolvedMcpUrl = null
    this.resolvedApiBase = null
    return { config: this.config, status: await this.status() }
  }

  mcpCandidates(auth) {
    const site = this.config.site
    if (site === 'custom') return this.config.mcp_url ? [this.config.mcp_url] : []
    if (site === 'woa') return [TAPD_ENDPOINTS.woa.mcp]
    if (site === 'cn') return [TAPD_ENDPOINTS.cn.mcp]
    const list = [
      ...(this.resolvedMcpUrl ? [this.resolvedMcpUrl] : []),
      ...(this.config.mcp_url ? [this.config.mcp_url] : []),
      ...(auth.discoveredMcpUrl ? [auth.discoveredMcpUrl] : []),
      TAPD_ENDPOINTS.woa.mcp,
      TAPD_ENDPOINTS.cn.mcp,
    ]
    return [...new Set(list.filter(Boolean))]
  }

  apiBaseCandidates() {
    const site = this.config.site
    if (site === 'custom') return this.config.api_base ? [this.config.api_base] : []
    if (site === 'woa') return [TAPD_ENDPOINTS.woa.api]
    if (site === 'cn') return [TAPD_ENDPOINTS.cn.api]
    const preferCn = this.resolvedMcpUrl?.includes('.tapd.cn')
    const list = [
      ...(this.resolvedApiBase ? [this.resolvedApiBase] : []),
      ...(this.config.api_base ? [this.config.api_base] : []),
      ...(preferCn ? [TAPD_ENDPOINTS.cn.api, TAPD_ENDPOINTS.woa.api] : [TAPD_ENDPOINTS.woa.api, TAPD_ENDPOINTS.cn.api]),
    ]
    return [...new Set(list.filter(Boolean))]
  }

  async withMcp(auth, fn, signal) {
    signal?.throwIfAborted()
    if (!auth.hasToken) throw new Error('尚未配置 TAPD Token')
    const candidates = this.mcpCandidates(auth)
    if (!candidates.length) throw new Error('请填写有效的自定义 TAPD MCP 地址')
    let lastError = null
    for (const url of candidates) {
      signal?.throwIfAborted()
      const headerSets = auth.headerName.toLowerCase() === 'authorization'
        ? [{ Authorization: `Bearer ${auth.token}` }, { 'X-Tapd-Access-Token': auth.token }]
        : [{ [auth.headerName]: auth.token }, { Authorization: `Bearer ${auth.token}` }]
      for (let i = 0; i < headerSets.length; i++) {
        signal?.throwIfAborted()
        let client
        let closed = false
        const closeClient = async () => {
          if (closed) return
          closed = true
          await client?.close?.()
        }
        let onAbort
        try {
          const attempt = async () => {
            client = await this.createMcpClient(url, headerSets[i], { signal })
            if (signal?.aborted) {
              await closeClient()
              signal.throwIfAborted()
            }
            return await fn(client, url, signal)
          }
          const result = signal
            ? await Promise.race([
                attempt(),
                new Promise((_, reject) => {
                  if (signal.aborted) {
                    void closeClient()
                    reject(signal.reason)
                    return
                  }
                  onAbort = () => {
                    void closeClient()
                    reject(signal.reason)
                  }
                  signal.addEventListener('abort', onAbort, { once: true })
                }),
              ])
            : await attempt()
          this.resolvedMcpUrl = url
          return result
        } catch (error) {
          if (signal?.aborted) {
            await closeClient()
            throw signal.reason ?? error
          }
          lastError = error
          const msg = String(error?.message ?? '')
          const authFail = /401|403|unauthorized|forbidden/i.test(msg)
          if (!authFail) break
        } finally {
          if (onAbort) signal?.removeEventListener('abort', onAbort)
          await closeClient()
        }
      }
    }
    throw new Error(`TAPD MCP 连接失败：${lastError?.message ?? '无法连接服务器'}`)
  }

  async requestOpenApi(auth, method, path, { params = null, form = null, signal } = {}) {
    signal?.throwIfAborted()
    if (!auth.hasOpenApi && !auth.hasToken) {
      throw new Error('未检测到 TAPD 凭证，请在 Kode 设置或伙伴连接器中填写 TAPD Token 或 OpenAPI 密钥')
    }
    const authHeader = auth.hasOpenApi
      ? `Basic ${Buffer.from(`${auth.apiUser}:${auth.apiPassword}`).toString('base64')}`
      : `Bearer ${auth.token}`
    const bases = this.apiBaseCandidates()
    if (!bases.length) throw new Error('请填写有效的自定义 TAPD OpenAPI 地址')
    let lastError = null
    for (const base of bases) {
      signal?.throwIfAborted()
      let url = `${base.replace(/\/+$/, '')}${path}`
      if (params) {
        const search = new URLSearchParams()
        for (const [k, v] of Object.entries(params)) {
          if (v !== undefined && v !== null && v !== '') search.set(k, String(v))
        }
        const qs = search.toString()
        if (qs) url += `${url.includes('?') ? '&' : '?'}${qs}`
      }
      const headers = { Authorization: authHeader, Accept: 'application/json' }
      let body
      if (form) {
        const encoded = new URLSearchParams()
        for (const [k, v] of Object.entries(form)) {
          if (v !== undefined && v !== null && v !== '') encoded.set(k, String(v))
        }
        body = encoded.toString()
        headers['Content-Type'] = 'application/x-www-form-urlencoded'
      }
      try {
        const res = await this.fetcher(url, { method, headers, body, signal })
        const text = await res.text()
        if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`)
        const parsed = JSON.parse(text)
        if (parsed && typeof parsed === 'object' && 'status' in parsed && Number(parsed.status) !== 1) {
          throw new Error(parsed.info || `status=${parsed.status}`)
        }
        this.resolvedApiBase = base
        return parsed
      } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error
        lastError = error
        if (/HTTP 4\d\d|status=0/i.test(String(error?.message ?? ''))) break
      }
    }
    throw new Error(`TAPD OpenAPI 调用失败（${method} ${path}）：${lastError?.message ?? '网络错误'}`)
  }

  async resolveWorkspaceId(explicitWorkspaceId, ownerBotId = null, auth = null) {
    const direct = clean(String(explicitWorkspaceId ?? ''), 32)
    if (direct) return direct
    if (ownerBotId && this.workspaceForOwner) {
      const bound = await this.workspaceForOwner(ownerBotId)
      if (bound) return String(bound).trim()
    }
    const resolved = auth ?? await this.resolveAuth()
    return resolved.defaultWorkspaceId || ''
  }

  async listWorkspaces({ query = '', nick = '' } = {}, signal) {
    const auth = await this.resolveAuth()
    if (!auth.ready) {
      throw new Error('TAPD 尚未启用或未配置凭证。请在「Kode 设置 → 插件与集成」或「伙伴 → 连接器 → TAPD」中填入 Token。')
    }
    let rows = []
    let channel = 'openapi'
    let mcpError = null
    if (auth.hasToken) {
      try {
        const raw = await this.withMcp(auth, async client => {
          const res = await client.callTool({ name: 'proxy_execute_tool', arguments: { tool_name: 'user_participant_workspace_get', tool_args: {} } }, { signal })
          return parseMcpToolPayload(res)
        }, signal)
        rows = normalizeWorkspaces(raw)
        channel = 'mcp'
      } catch (error) {
        signal?.throwIfAborted()
        mcpError = error
        if (!auth.hasOpenApi) throw error
      }
    }
    if (!rows.length && (auth.hasOpenApi || mcpError)) {
      const params = nick ? { nick } : (auth.apiUser ? { nick: auth.apiUser } : {})
      const res = await this.requestOpenApi(auth, 'GET', '/workspaces/projects', { params, signal })
      rows = normalizeWorkspaces(res?.data ?? res)
      channel = 'openapi'
    }
    const needle = clean(query, 120).toLowerCase()
    const filtered = needle
      ? rows.filter(w => w.id.includes(needle) || w.name.toLowerCase().includes(needle) || w.pretty_name.toLowerCase().includes(needle))
      : rows
    return { ok: true, channel, count: filtered.length, workspaces: filtered.slice(0, 200) }
  }

  async verify(signal) {
    const auth = await this.resolveAuth()
    if (!auth.configured) throw new Error('请先填写 TAPD 个人访问令牌（Token）或 OpenAPI 账号密钥')
    if (auth.hasToken) {
      try {
        const out = await this.listWorkspaces({}, signal)
        return { ok: true, channel: out.channel, source: auth.source, workspace_count: out.count, workspaces: out.workspaces }
      } catch (error) {
        signal?.throwIfAborted()
        if (!auth.hasOpenApi) throw error
      }
    }
    if (auth.defaultWorkspaceId) {
      const res = await this.requestOpenApi(auth, 'GET', '/versions', { params: { workspace_id: auth.defaultWorkspaceId, limit: 1 }, signal })
      return { ok: true, channel: 'openapi', source: auth.source, workspace_count: Array.isArray(res?.data) ? res.data.length : 0, workspaces: [] }
    }
    // OpenAPI app credentials without a workspace_id: probe /Iteration or /workspaces/projects cleanly.
    const res = await this.requestOpenApi(auth, 'GET', '/workspaces/projects', { params: { nick: auth.apiUser }, signal })
    const workspaces = normalizeWorkspaces(res?.data ?? res)
    return { ok: true, channel: 'openapi', source: auth.source, workspace_count: workspaces.length, workspaces }
  }

  async lookupTool({ task_description = '', tool_name = '', top_k } = {}, signal) {
    signal?.throwIfAborted()
    const auth = await this.resolveAuth()
    if (!auth.ready) throw new Error('TAPD 尚未配置凭证，请先在 Kode 设置或连接器中配置 TAPD Token')
    const targetName = clean(tool_name, 128)
    const query = clean(task_description, 300)
    if (auth.hasToken && !['versions_get', 'versions_create', 'versions_ensure'].includes(targetName)) {
      try {
        return await this.withMcp(auth, async client => {
          if (targetName) {
            const res = await client.callTool({ name: 'lookup_tool_param_schema', arguments: { tool_name: targetName } }, { signal })
            return parseMcpToolPayload(res)
          }
          const res = await client.callTool({
            name: 'lookup_tapd_tool',
            arguments: { task_description: query || '查询项目需求与缺陷列表', ...(top_k ? { top_k } : {}) },
          }, { signal })
          return parseMcpToolPayload(res)
        }, signal)
      } catch (error) {
        signal?.throwIfAborted()
        if (!auth.hasOpenApi) throw error
      }
    }
    if (targetName) {
      const schema = OPENAPI_TOOL_SCHEMAS[targetName]
      if (!schema) return { status: 'not_found', available_tools: Object.keys(OPENAPI_TOOL_SCHEMAS) }
      return { status: 'success', tool_name: targetName, ...schema }
    }
    const matched = Object.entries(OPENAPI_TOOL_SCHEMAS)
      .filter(([name, spec]) => !query || name.includes(query.toLowerCase()) || spec.description.includes(query))
      .map(([name, spec]) => ({ name, description: spec.description }))
    return { status: 'success', channel: 'openapi', matched_tools: matched.length ? matched : Object.entries(OPENAPI_TOOL_SCHEMAS).map(([name, spec]) => ({ name, description: spec.description })) }
  }

  async executeTool({ tool_name, tool_args = {}, owner_bot_id = null } = {}, signal) {
    signal?.throwIfAborted()
    const name = clean(tool_name, 128)
    if (!name) throw new Error('请提供要执行的 TAPD tool_name（例如 stories_get、bugs_get、bugs_update）')
    if (typeof tool_args === 'string') {
      try { tool_args = JSON.parse(tool_args) } catch { throw new Error('tool_args 必须是 JSON 对象') }
    }
    const args = tool_args && typeof tool_args === 'object' ? { ...tool_args } : {}
    const auth = await this.resolveAuth()
    signal?.throwIfAborted()
    if (!auth.ready) throw new Error('TAPD 尚未配置凭证，请在「Kode 设置 → 插件与集成」或「伙伴 → 连接器 → TAPD」中填入 Token')

    if (WORKSPACE_SCOPED_TOOLS.has(name) && !args.workspace_id) {
      const inferred = await this.resolveWorkspaceId(null, owner_bot_id, auth)
      signal?.throwIfAborted()
      if (inferred) args.workspace_id = inferred
    }

    const isVersionTool = name === 'versions_get' || name === 'versions_create' || name === 'versions_ensure'
    if (auth.hasToken && !isVersionTool) {
      try {
        return await this.withMcp(auth, async client => {
          const res = await client.callTool({ name: 'proxy_execute_tool', arguments: { tool_name: name, tool_args: args } }, { signal })
          return parseMcpToolPayload(res)
        }, signal)
      } catch (error) {
        signal?.throwIfAborted()
        if (!auth.hasOpenApi) throw error
      }
    }
    return this.executeOpenApiTool(auth, name, args, signal)
  }

  async executeOpenApiTool(auth, name, args, signal) {
    const ws = String(args.workspace_id ?? '').trim()
    const requireWs = () => {
      if (!ws) throw new Error(`TAPD 工具 ${name} 需要 workspace_id（可在参数中传入，或在 TAPD 设置中指定默认项目 ID）`)
      return ws
    }
    const unwrapList = (parsed, wrapperKey) => {
      const items = Array.isArray(parsed?.data) ? parsed.data : (parsed?.data ? [parsed.data] : [])
      return items.map(entry => (entry && typeof entry === 'object' && wrapperKey in entry) ? entry[wrapperKey] : entry)
    }
    switch (name) {
      case 'user_participant_workspace_get': {
        const res = await this.requestOpenApi(auth, 'GET', '/workspaces/projects', { params: { nick: args.nick || auth.apiUser }, signal })
        return normalizeWorkspaces(res?.data ?? res)
      }
      case 'workspace_get': {
        const res = await this.requestOpenApi(auth, 'GET', '/workspaces/get_workspace_info', { params: { workspace_id: requireWs() }, signal })
        return res?.data?.Workspace ?? res?.data ?? res
      }
      case 'tapd_id_get': {
        const workspaceId = requireWs()
        const kind = args.entity_type === 'bug' ? 'bug' : 'story'
        const ids = String(args.id ?? '').split(',').map(s => s.trim()).filter(Boolean)
        const map = Object.fromEntries(ids.map(shortId => [shortId, normalizeLongId(workspaceId, shortId, kind)]))
        return { workspace_id: workspaceId, ids: map }
      }
      case 'stories_get': {
        const workspaceId = requireWs()
        const params = { ...args, workspace_id: workspaceId, ...(args.id ? { id: normalizeLongId(workspaceId, String(args.id).replaceAll('|', ','), 'story') } : {}) }
        const res = await this.requestOpenApi(auth, 'GET', '/stories', { params, signal })
        const list = unwrapList(res, 'Story').map(item => ({
          ...item,
          detail_link: item?.detail_link || (item?.id ? `https://www.tapd.cn/${workspaceId}/prong/stories/view/${item.id}` : undefined),
        }))
        return { count: list.length, stories: list }
      }
      case 'stories_count': {
        const workspaceId = requireWs()
        const res = await this.requestOpenApi(auth, 'GET', '/stories/count', { params: { ...args, workspace_id: workspaceId }, signal })
        return res?.data ?? res
      }
      case 'stories_create':
      case 'stories_update': {
        const workspaceId = requireWs()
        const form = { ...args, workspace_id: workspaceId, ...(args.id ? { id: normalizeLongId(workspaceId, args.id, 'story') } : {}) }
        const res = await this.requestOpenApi(auth, 'POST', '/stories', { form, signal })
        return res?.data?.Story ?? res?.data ?? res
      }
      case 'bugs_get': {
        const workspaceId = requireWs()
        const params = { ...args, workspace_id: workspaceId, ...(args.id ? { id: normalizeLongId(workspaceId, String(args.id).replaceAll('|', ','), 'bug') } : {}) }
        const res = await this.requestOpenApi(auth, 'GET', '/bugs', { params, signal })
        const list = unwrapList(res, 'Bug').map(item => ({
          ...item,
          detail_link: item?.detail_link || (item?.id ? `https://www.tapd.cn/${workspaceId}/bugtrace/bugs/view?bug_id=${item.id}` : undefined),
        }))
        return { count: list.length, bugs: list }
      }
      case 'bugs_count': {
        const workspaceId = requireWs()
        const res = await this.requestOpenApi(auth, 'GET', '/bugs/count', { params: { ...args, workspace_id: workspaceId }, signal })
        return res?.data ?? res
      }
      case 'bugs_create':
      case 'bugs_update': {
        const workspaceId = requireWs()
        const form = { ...args, workspace_id: workspaceId, ...(args.id ? { id: normalizeLongId(workspaceId, args.id, 'bug') } : {}) }
        const res = await this.requestOpenApi(auth, 'POST', '/bugs', { form, signal })
        return res?.data?.Bug ?? res?.data ?? res
      }
      case 'iterations_get': {
        const workspaceId = requireWs()
        const res = await this.requestOpenApi(auth, 'GET', '/iterations', { params: { ...args, workspace_id: workspaceId }, signal })
        return { iterations: unwrapList(res, 'Iteration') }
      }
      case 'iterations_create':
      case 'iterations_update': {
        const workspaceId = requireWs()
        const res = await this.requestOpenApi(auth, 'POST', '/iterations', { form: { ...args, workspace_id: workspaceId }, signal })
        return res?.data?.Iteration ?? res?.data ?? res
      }
      case 'tasks_get': {
        const workspaceId = requireWs()
        const params = { ...args, workspace_id: workspaceId, ...(args.id ? { id: String(args.id).replaceAll('|', ',') } : {}) }
        const res = await this.requestOpenApi(auth, 'GET', '/tasks', { params, signal })
        const list = unwrapList(res, 'Task').map(item => ({
          ...item,
          ...(item && typeof item === 'object' && !item.workspace_id ? { workspace_id: workspaceId } : {}),
          detail_link: item?.detail_link || (item?.id ? `https://www.tapd.cn/${workspaceId}/task_view?id=${item.id}` : undefined),
        }))
        return { tasks: list }
      }
      case 'comments_get': {
        const workspaceId = requireWs()
        const entryType = args.entry_type === 'story' ? 'stories' : (args.entry_type || 'bug')
        const entryId = normalizeLongId(workspaceId, args.entry_id, entryType === 'bug' ? 'bug' : 'story')
        const res = await this.requestOpenApi(auth, 'GET', '/comments', { params: { ...args, workspace_id: workspaceId, entry_type: entryType, entry_id: entryId }, signal })
        return { comments: unwrapList(res, 'Comment') }
      }
      case 'comments_create': {
        const workspaceId = requireWs()
        const entryType = args.entry_type === 'story' ? 'stories' : (args.entry_type || 'bug')
        const entryId = normalizeLongId(workspaceId, args.entry_id, entryType === 'bug' ? 'bug' : 'story')
        const res = await this.requestOpenApi(auth, 'POST', '/comments', { form: { ...args, workspace_id: workspaceId, entry_type: entryType, entry_id: entryId }, signal })
        return res?.data?.Comment ?? res?.data ?? res
      }
      case 'versions_get': {
        const workspaceId = requireWs()
        const res = await this.requestOpenApi(auth, 'GET', '/versions', { params: { workspace_id: workspaceId, name: args.name, limit: args.limit ?? 50 }, signal })
        return { versions: unwrapList(res, 'Version') }
      }
      case 'versions_create': {
        const workspaceId = requireWs()
        const res = await this.requestOpenApi(auth, 'POST', '/versions', {
          form: { workspace_id: workspaceId, name: args.name, creator: args.creator, owner: args.owner, description: args.description },
          signal,
        })
        return { created: true, version: res?.data?.Version ?? res?.data ?? res }
      }
      case 'versions_ensure': {
        const workspaceId = requireWs()
        const target = clean(args.name, 128)
        if (!target) throw new Error('versions_ensure 需要提供版本名称 name')
        const existingRes = await this.requestOpenApi(auth, 'GET', '/versions', { params: { workspace_id: workspaceId, name: target, limit: 100 }, signal })
        const existing = unwrapList(existingRes, 'Version').find(v => v?.name === target)
        if (existing) return { created: false, version: existing }
        const createdRes = await this.requestOpenApi(auth, 'POST', '/versions', {
          form: { workspace_id: workspaceId, name: target, creator: args.creator, owner: args.owner, description: args.description },
          signal,
        })
        return { created: true, version: createdRes?.data?.Version ?? createdRes?.data ?? createdRes }
      }
      default:
        throw new Error(`当前仅配置了 TAPD OpenAPI 通道，不支持工具 ${name}；如需完整 ~70 个 TAPD 工具，请补充 TAPD 个人访问令牌（Token）`)
    }
  }
}

export const tapdTools = [
  {
    name: 'tapd_workspaces_list',
    description: 'List TAPD projects (workspaces) accessible to the current user. Call this first when workspace_id is unknown.',
    parameters: {
      query: { type: 'string', description: 'Optional project name or workspace_id keyword filter.' },
    },
  },
  {
    name: 'tapd_lookup_tool',
    description: 'Discover TAPD tools by task_description or fetch the exact parameter input_schema for a specific TAPD tool_name (e.g. stories_get, bugs_get, bugs_update, iterations_get, comments_create, tapd_id_get, versions_ensure).',
    parameters: {
      task_description: { type: 'string', description: 'Short Chinese action + object phrase (e.g. "查询项目未解决缺陷列表") when searching for tools.' },
      tool_name: { type: 'string', description: 'Exact TAPD tool name when fetching its parameter input_schema.' },
      top_k: { type: 'integer', description: 'Number of candidate tools to return (1-10, default 5).' },
    },
  },
  {
    name: 'tapd_execute',
    description: 'Execute a TAPD tool (compatible with TAPD MCP proxy_execute_tool plus OpenAPI versions_get / versions_ensure). If workspace_id is omitted, Kode automatically injects the owning bot connector workspace_id or default workspace_id.',
    parameters: {
      tool_name: { type: 'string', required: true, description: 'Target TAPD tool name (e.g. stories_get, bugs_get, bugs_update, stories_create, comments_create, iterations_get, tapd_id_get, versions_ensure).' },
      tool_args: { type: 'object', description: 'Arguments object passed to the target TAPD tool (must be a JSON object, not a string).' },
    },
  },
]

export async function runTapdTool(bridge, name, args = {}, signal) {
  switch (name) {
    case 'tapd_workspaces_list':
      return bridge.listWorkspaces(args, signal)
    case 'tapd_lookup_tool':
      return bridge.lookupTool(args, signal)
    case 'tapd_execute':
      return bridge.executeTool(args, signal)
    default:
      throw new Error(`Unknown TAPD tool: ${name}`)
  }
}

async function readJson(req) {
  let body = ''
  for await (const chunk of req) {
    body += chunk
    if (Buffer.byteLength(body) > MAX_BODY_BYTES) {
      const error = new Error('Request body too large')
      error.statusCode = 413
      throw error
    }
  }
  return body ? JSON.parse(body) : {}
}

export function registerTapdApi(ctx, bridge) {
  const send = (res, status, value) => {
    res.statusCode = status
    res.setHeader('content-type', 'application/json')
    res.setHeader('cache-control', 'no-store')
    res.end(JSON.stringify(value))
  }
  return ctx.webServer.register({ kind: 'exact', path: '/api/kode/tapd', handler: async (req, res, peer) => {
    const admitted = admitHostRequest(ctx, req, peer)
    if ('rejection' in admitted || admitted.peer.principal.kind !== 'owner') return send(res, 403, { error: 'Host owner required' })
    try {
      if (req.method === 'GET') {
        await bridge.loadConfig()
        return send(res, 200, { status: await bridge.status(), config: bridge.config })
      }
      if (req.method === 'POST') {
        const input = await readJson(req)
        if (input?.action === 'configure') {
          const updated = await bridge.configure(input.config ?? {}, input.credentials ?? null)
          if (input.verify) {
            const verified = await bridge.verify()
            return send(res, 200, { ...updated, verified })
          }
          return send(res, 200, updated)
        }
        if (input?.action === 'verify' || input?.action === 'workspaces') {
          return send(res, 200, await bridge.verify())
        }
        return send(res, 400, { error: 'Unknown action' })
      }
      res.setHeader('allow', 'GET, POST')
      return send(res, 405, { error: 'Method Not Allowed' })
    } catch (error) {
      return send(res, error.statusCode ?? 400, { error: error.message })
    }
  } })
}
