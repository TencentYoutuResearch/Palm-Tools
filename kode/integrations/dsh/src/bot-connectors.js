/**
 * Per-bot Connectors & Apps ("连接器") for DSH & Kode bots.
 *
 * Mirrors Orca Bot's 3-tier connector system (`stablyai/orca`):
 * 1. Direct channel connectors (WeCom, GitHub, Slack, Discord, Linear, Google, Kode Team)
 * 2. Official direct MCP apps catalog (Vercel, Sentry, Datadog, PostHog, Cloudflare,
 *    Supabase, Neon, Netlify, GitLab, Context7, Atlassian, Notion, Stripe, ClickUp,
 *    Airtable, Todoist, Zapier, Granola, Intercom) + custom MCP server by URL
 * 3. Custom local HTTP Webhooks (`POST /api/kode/bot-webhooks/<connector_id>`)
 *
 * Persists in the owner-only `bot-connectors` workbench document (compatible with
 * existing `kode-bridge` binaries without changing Rust `Bot` schema) and binds
 * Kode watches automatically for event-driven connectors.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { execFile as execFileCb } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { BackendDocument, isDocumentConflictError } from './backend-state.js'
import { desktopHostDeadline } from './desktop-runtime.js'

const execFileAsync = promisify(execFileCb)
const WATCHES = '/api/v1/messaging/workbench/watches'
const EVENTS = '/api/v1/messaging/workbench/events'
const MAX_CONNECTORS_PER_BOT = 24
const MAX_WEBHOOK_BODY_BYTES = 32 * 1024
const MAX_WECOM_SENDERS = 50
const MAX_WECOM_PENDING = 10
const WECOM_NOTIFY_MS = 10 * 60_000
// The admin (first allowed member) can manage members by messaging the bot: 「允许 T123」「移除 T123」.
const WECOM_MEMBER_COMMAND = /^(?:@\S+\s+)*(允许|授权|移除|取消授权)\s*([\w.@-]{1,128})\s*$/
const WECOM_ID = /^[\w.@-]{1,128}$/
// Policy knobs users tune on the 关注 page; a connector save must not reset them.
const WATCH_TUNED_POLICY = ['max_runs_per_hour', 'notify', 'report_to_main', 'carry_last_summary', 'workspace']

export const CONNECTOR_CATALOG = [
  {
    type: 'wecom',
    name: '企业微信',
    badge: '企微',
    category: 'chat',
    summary: '给伙伴绑定一个企微智能机器人：单聊或群里 @ 它即可呼叫，回复也由它发出',
    delivery: '智能机器人长连接',
    needs_webhook: false,
  },
  {
    type: 'github',
    name: 'GitHub',
    badge: 'GH',
    category: 'coding',
    summary: '通过本机 gh 账号操作 PR/Issue，并监听仓库提交、分支变更或 Webhook',
    delivery: '本机 gh + Git/Webhook',
    needs_webhook: true,
  },
  {
    type: 'slack',
    name: 'Slack',
    badge: 'Slack',
    category: 'chat',
    summary: '在 Slack 频道和私信里呼叫伙伴，通过专属 Webhook 接收事件',
    delivery: 'Webhook + 本机 MCP',
    needs_webhook: true,
  },
  {
    type: 'discord',
    name: 'Discord',
    badge: 'Discord',
    category: 'chat',
    summary: '在 Discord 频道、子区与私信中触发伙伴并同步回复',
    delivery: 'Webhook + Bot',
    needs_webhook: true,
  },
  {
    type: 'linear',
    name: 'Linear',
    badge: 'Linear',
    category: 'docs',
    summary: '通过 @提及、指派或标签把 Linear Issue 交给伙伴自动跟进',
    delivery: 'Webhook + 本机 MCP',
    needs_webhook: true,
  },
  {
    type: 'tapd',
    name: 'TAPD',
    badge: 'TAPD',
    category: 'docs',
    summary: '绑定 TAPD 项目查询和流转需求/缺陷，或通过专属 Webhook 自动响应工单变更',
    delivery: '内置 TAPD 桥接 + Webhook',
    needs_webhook: true,
  },
  {
    type: 'google',
    name: 'Google',
    badge: 'Google',
    category: 'mail',
    summary: '让伙伴访问你的 Gmail、Calendar 与 Drive，支持定时巡检或 Webhook',
    delivery: '本机直连 / Webhook',
    needs_webhook: true,
  },
  {
    type: 'team',
    name: '团队频道',
    badge: 'Team',
    category: 'chat',
    summary: '在 Kode 团队频道中被 @ 提及或监听指定频道消息时自动响应',
    delivery: 'Kode 团队事件',
    needs_webhook: false,
  },
  {
    type: 'webhook',
    name: 'Webhook',
    badge: 'Hook',
    category: 'custom',
    summary: '生成专属本机回调地址与密钥，CI、脚本或外部服务调用即可触发',
    delivery: '本机 Host 回调',
    needs_webhook: true,
  },
  {
    type: 'mcp',
    name: 'MCP 应用',
    badge: 'MCP',
    category: 'custom',
    summary: '接入官方或自定义 MCP 服务器（Notion、Sentry、Vercel、Jira 等）',
    delivery: 'MCP 服务器',
    needs_webhook: false,
  },
]

/** Official direct MCP apps synced from Orca (`src/shared/bots/bot-mcp-apps.ts`). */
export const MCP_APP_CATALOG = [
  { id: 'vercel', name: 'Vercel', badge: 'VC', category: 'coding', summary: '查看部署状态并读取构建与运行日志', url: 'https://mcp.vercel.com' },
  { id: 'cloudflare', name: 'Cloudflare', badge: 'CF', category: 'coding', summary: '管理 Workers、DNS 与账户资源', url: 'https://mcp.cloudflare.com/mcp' },
  { id: 'supabase', name: 'Supabase', badge: 'SB', category: 'coding', summary: '查询数据库并管理 Supabase 项目', url: 'https://mcp.supabase.com/mcp' },
  { id: 'neon', name: 'Neon', badge: 'NE', category: 'coding', summary: '执行 SQL 并管理 Postgres 分支', url: 'https://mcp.neon.tech/mcp' },
  { id: 'netlify', name: 'Netlify', badge: 'NL', category: 'coding', summary: '部署站点并检查构建结果', url: 'https://mcp.netlify.com/mcp' },
  {
    id: 'gitlab',
    name: 'GitLab',
    badge: 'GL',
    category: 'coding',
    summary: '读取并更新 GitLab Issue 与 Merge Request',
    url: 'https://{host}/api/v4/mcp',
    variable: { key: 'host', label: 'GitLab 域名（留空默认 gitlab.com）', default: 'gitlab.com', placeholder: 'gitlab.example.com' },
  },
  { id: 'context7', name: 'Context7', badge: 'C7', category: 'coding', summary: '查询开源库的最新官方文档与示例', url: 'https://mcp.context7.com/mcp' },
  { id: 'sentry', name: 'Sentry', badge: 'ST', category: 'monitoring', summary: '排查线上报错及关联事件栈', url: 'https://mcp.sentry.dev/mcp' },
  {
    id: 'datadog',
    name: 'Datadog',
    badge: 'DD',
    category: 'monitoring',
    summary: '检索日志、指标与告警监控',
    url: 'https://mcp.{site}/v1/mcp',
    variable: {
      key: 'site',
      label: 'Datadog 区域',
      default: 'datadoghq.com',
      choices: [
        { name: 'US1', value: 'datadoghq.com' },
        { name: 'US3', value: 'us3.datadoghq.com' },
        { name: 'US5', value: 'us5.datadoghq.com' },
        { name: 'EU', value: 'datadoghq.eu' },
        { name: 'AP1', value: 'ap1.datadoghq.com' },
        { name: 'AP2', value: 'ap2.datadoghq.com' },
        { name: 'UK1', value: 'uk1.datadoghq.com' },
      ],
    },
  },
  { id: 'posthog', name: 'PostHog', badge: 'PH', category: 'monitoring', summary: '查询产品数据分析与 Feature Flags', url: 'https://mcp.posthog.com/mcp' },
  { id: 'atlassian', name: 'Atlassian', badge: 'AT', category: 'docs', summary: '读写 Jira Issue 与 Confluence 文档', url: 'https://mcp.atlassian.com/v2/mcp' },
  { id: 'notion', name: 'Notion', badge: 'NT', category: 'docs', summary: '搜索、阅读并编辑 Notion 页面', url: 'https://mcp.notion.com/mcp' },
  { id: 'clickup', name: 'ClickUp', badge: 'CU', category: 'docs', summary: '管理任务、清单与文档', url: 'https://mcp.clickup.com/mcp' },
  { id: 'airtable', name: 'Airtable', badge: 'AB', category: 'docs', summary: '查询并编辑多维表格记录', url: 'https://mcp.airtable.com/mcp' },
  { id: 'todoist', name: 'Todoist', badge: 'TD', category: 'docs', summary: '新增、整理并完成待办任务', url: 'https://ai.todoist.net/mcp' },
  { id: 'zapier', name: 'Zapier', badge: 'ZP', category: 'docs', summary: '调用你在 Zapier 中编排的自动化动作', url: 'https://mcp.zapier.com/api/v1/connect' },
  { id: 'granola', name: 'Granola', badge: 'GR', category: 'mail', summary: '检索会议纪要与转写记录', url: 'https://mcp.granola.ai/mcp' },
  { id: 'stripe', name: 'Stripe', badge: 'SP', category: 'sales', summary: '查询支付订单、客户与订阅状态', url: 'https://mcp.stripe.com' },
  {
    id: 'intercom',
    name: 'Intercom',
    badge: 'IC',
    category: 'sales',
    summary: '搜索客服对话、联系人与帮助中心文章',
    url: 'https://mcp.{site}/mcp',
    variable: {
      key: 'site',
      label: 'Intercom 区域',
      default: 'intercom.com',
      choices: [
        { name: 'US', value: 'intercom.com' },
        { name: 'EU', value: 'eu.intercom.com' },
      ],
    },
  },
]

const VALID_TYPES = new Set(CONNECTOR_CATALOG.map(row => row.type))
const clean = (value, max = 200) => typeof value === 'string' ? value.trim().slice(0, max) : ''
const newId = () => `conn_${randomBytes(8).toString('hex')}`
const newSecret = () => randomBytes(24).toString('hex')

const PROMPT_SENSITIVE_QUERY_RE = /^(?:token|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|session[-_]?token|api[-_]?token|security[-_]?token|api[-_]?key|apikey|access[-_]?key|accesskey|secret[-_]?key|secretkey|private[-_]?key|privatekey|client[-_]?secret|key|secret|password|passwd|pwd|auth|authorization|bearer|credential|credentials|cookie|session[-_]?id|sessionid|sig|signature)$/i
const PROMPT_SENSITIVE_QUERY_SUFFIX_RE = /(?:[-_](?:token|key|secret|password|sig|signature|credential))$/i
const PROMPT_ENV_REF_RE = /^(?:(?:Bearer|Basic|Token)\s+)?(?:\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*)$/i
const PROMPT_SECRET_VALUE_RE = /^(?:(?:Bearer|Basic|Token)\s+\S+|(?:sk|pk|rk|glpat)-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,})/i

function isSensitivePromptQueryParam(key, value) {
  const text = String(value ?? '').trim()
  if (!text || text === '[REDACTED]' || PROMPT_ENV_REF_RE.test(text)) return false
  const normalizedKey = String(key ?? '').trim()
  return PROMPT_SENSITIVE_QUERY_RE.test(normalizedKey)
    || PROMPT_SENSITIVE_QUERY_SUFFIX_RE.test(normalizedKey)
    || PROMPT_SECRET_VALUE_RE.test(text)
}

/**
 * Sanitize an MCP URL before embedding it in prompts or `botHome/AGENTS.md`:
 * strips `user:pass@` userinfo, `#fragment`, and sensitive query parameters,
 * and rejects invalid or non-HTTP(S) URLs so raw malformed values never leak.
 * Kept byte-for-byte identical to `sanitize_mcp_prompt_url` in `bot_prompt.rs`.
 */
export function sanitizeMcpPromptUrl(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  let parsed
  try { parsed = new URL(trimmed) } catch { return null }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) return null
  let changed = false
  if (parsed.username || parsed.password) {
    parsed.username = ''
    parsed.password = ''
    changed = true
  }
  if (parsed.hash) {
    parsed.hash = ''
    changed = true
  }
  if (parsed.search) {
    let queryChanged = false
    const kept = []
    for (const [k, v] of parsed.searchParams.entries()) {
      if (isSensitivePromptQueryParam(k, v)) {
        queryChanged = true
        changed = true
      } else {
        kept.push([k, v])
      }
    }
    if (queryChanged) {
      parsed.search = ''
      for (const [k, v] of kept) parsed.searchParams.append(k, v)
    }
  }
  return changed ? parsed.toString() : trimmed
}

function sanitizeUrlsInPromptText(text) {
  if (typeof text !== 'string' || !text) return ''
  return text.replace(/https?:\/\/[^\s"'<>）)，；;]+/gi, match => sanitizeMcpPromptUrl(match) ?? '[redacted-invalid-url]')
}

function canonicalWorkspacePath(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed) return ''
  const stripped = trimmed.length > 1 ? trimmed.replace(/[/\\]+$/, '') : trimmed
  try { return realpathSync(stripped) } catch { return resolve(stripped) }
}

function resolveDefaultGithubWorkspace(cfg, bot, options = {}) {
  if ('workspace' in cfg && cfg.workspace !== undefined && cfg.workspace !== null) {
    return clean(cfg.workspace, 512)
  }
  const existingWs = options?.existing?.config?.workspace
  if (existingWs !== undefined && existingWs !== null) {
    return clean(existingWs, 512)
  }
  const rawHome = bot?.home ?? options?.botHome ?? (options?.root && bot?.id ? join(options.root, bot.id) : '')
  const normHome = rawHome ? canonicalWorkspacePath(rawHome) : ''
  const pickNonHome = candidate => {
    const cleaned = clean(candidate, 512)
    if (!cleaned || !cleaned.startsWith('/')) return ''
    const trimmed = cleaned.length > 1 ? cleaned.replace(/\/+$/, '') : cleaned
    if (normHome && canonicalWorkspacePath(trimmed) === normHome) return ''
    return trimmed
  }
  for (const ws of Array.isArray(bot?.workspaces) ? bot.workspaces : []) {
    const picked = pickNonHome(ws)
    if (picked) return picked
  }
  const legacyPicked = pickNonHome(bot?.default_cwd)
  if (legacyPicked) return legacyPicked
  for (const row of Array.isArray(options?.workspaces) ? options.workspaces : []) {
    const picked = pickNonHome(typeof row === 'string' ? row : row?.path)
    if (picked) return picked
  }
  return ''
}

function validHttpUrl(text) {
  try {
    const parsed = new URL(text)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : ''
  } catch {
    return ''
  }
}

export function resolveMcpAppUrl(appOrId, raw = {}) {
  const id = typeof appOrId === 'string' ? appOrId : appOrId?.id
  const app = MCP_APP_CATALOG.find(item => item.id === id)
  if (!app) return validHttpUrl(clean(raw.url, 512))
  if (!app.variable) return app.url
  const val = clean(raw[app.variable.key], 160).replace(/^https?:\/\//i, '').replace(/\/.*$/, '') || app.variable.default
  return validHttpUrl(app.url.replace(`{${app.variable.key}}`, val)) || app.url.replace(`{${app.variable.key}}`, app.variable.default)
}

export function connectorUsesWebhookWatch(connector) {
  return buildWatchSpecForConnector(connector)?.on?.topic === 'webhook/event'
}

export function connectorHowToAsk(connector, botName = '伙伴') {
  const cfg = connector.config ?? {}
  switch (connector.type) {
    case 'wecom':
      if (cfg.bot_id) {
        return cfg.allowed_senders?.length
          ? `在企微里单聊机器人，或在它所在的群里 @ 它（已允许 ${cfg.allowed_senders.length} 位成员）`
          : '在企微里单聊机器人或在群里 @ 它；第一个发消息的人会自动成为允许的成员'
      }
      return cfg.inbound_chat_id ? '在绑定的企微单聊或群内 @ 机器人即可触发' : cfg.chat_id ? `在企业微信会话 ${cfg.chat_id} 中发送消息即可触发` : '在已监听的企业微信会话中发送消息即可触发'
    case 'webhook':
      return `POST ${webhookPathFor(connector.id)}（携带 Bearer 密钥）`
    case 'github':
      if (cfg.watch_commits && cfg.workspace) {
        return cfg.repo
          ? `监听工作区 ${cfg.workspace}${cfg.branch ? `（${cfg.branch} 分支）` : ''} 的本地提交，并用本机 gh 访问 ${cfg.repo}`
          : `监听工作区 ${cfg.workspace}${cfg.branch ? `（${cfg.branch} 分支）` : ''} 的本地提交，并用本机 gh 操作仓库`
      }
      return cfg.repo
        ? `使用本机 gh 访问 ${cfg.repo}，或通过专属 Webhook 接收 GitHub 事件`
        : '使用本机 gh 账号操作仓库，或通过专属 Webhook 触发'
    case 'team':
      return cfg.mode === 'all'
        ? `监听团队频道${cfg.room ? ` #${cfg.room}` : '（全部频道）'}的新消息`
        : `在团队频道${cfg.room ? ` #${cfg.room}` : ''}中 @${botName}`
    case 'slack':
      return `在 Slack ${cfg.channel ? `#${cfg.channel} ` : ''}提及 @${cfg.mention_handle || botName}（转发至专属 Webhook）`
    case 'discord':
      return `在 Discord ${cfg.channel ? `#${cfg.channel} ` : ''}频道/子区提及 @${cfg.mention_handle || botName}（转发至专属 Webhook）`
    case 'linear':
      return `在 Linear ${cfg.team ? `${cfg.team} ` : ''}添加标签 ${cfg.label || `bot:${botName}`} 或转发 Webhook`
    case 'tapd':
      return cfg.workspace_id
        ? `默认关联 TAPD 项目 ${cfg.workspace_name ? `${cfg.workspace_name} (${cfg.workspace_id})` : cfg.workspace_id}，可直接调用 tapd_* 工具${cfg.watch_webhook === false ? '' : '，或通过专属 Webhook 接收工单变更'}`
        : `可直接调用本机 tapd_* 工具读写需求与缺陷${cfg.watch_webhook === false ? '' : '，或通过专属 Webhook 触发'}`
    case 'google':
      return cfg.schedule_cron
        ? `按定时（${cfg.schedule_cron}）自动检查 ${(cfg.services ?? ['gmail', 'calendar']).join(' / ')}`
        : `通过本机 MCP 或专属 Webhook 触发 ${(cfg.services ?? ['gmail', 'calendar']).join(' / ')}`
    case 'mcp': {
      const safeUrl = sanitizeMcpPromptUrl(cfg.url)
      return safeUrl ? `直接通过 MCP 地址 ${safeUrl} 调用 ${connector.name} 工具` : `通过已配置的 MCP 服务器调用 ${connector.name}`
    }
    default:
      return ''
  }
}

export function connectorsPrompt(connectors = [], botName = '伙伴') {
  const active = connectors.filter(row => row && row.enabled !== false)
  if (!active.length) return ''
  const lines = ['你当前已启用的连接器与外部应用（需要时主动使用或按以下入口协同）：']
  for (const conn of active) {
    const rawHow = conn.how_to_ask || connectorHowToAsk(conn, botName)
    const how = conn.type === 'mcp' ? sanitizeUrlsInPromptText(rawHow) : rawHow
    const note = conn.type === 'mcp' && conn.config?.notes ? `；备注：${sanitizeUrlsInPromptText(conn.config.notes.trim())}` : ''
    lines.push(`- ${conn.name}（${conn.type}）：${how}${note}`)
  }
  return lines.join('\n')
}

function cleanGithubRepo(value) {
  const raw = clean(value, 240)
  const match = /^https?:\/\/github\.com\/([^/\s]+\/[^/\s#?]+?)(?:\.git)?\/?$/i.exec(raw)
  return match ? match[1] : clean(raw, 160)
}

function sameConnectorTarget(existing, type, config) {
  if (existing.type !== type) return false
  const prev = existing.config ?? {}
  switch (type) {
    case 'wecom':
      if (config.bot_id || prev.bot_id) return prev.bot_id === config.bot_id
      return (prev.chat_id ?? '') === (config.chat_id ?? '') && (prev.inbound_chat_id ?? '') === (config.inbound_chat_id ?? '') && (prev.sender_id ?? '') === (config.sender_id ?? '')
    case 'github':
      return cleanGithubRepo(prev.repo) === config.repo
        && (prev.workspace ?? '') === (config.workspace ?? '')
        && (prev.branch ?? '') === (config.branch ?? '')
        && Boolean(prev.watch_commits) === Boolean(config.watch_commits)
    case 'team':
      return (prev.room ?? '') === (config.room ?? '') && (prev.mode ?? 'mention') === (config.mode ?? 'mention')
    case 'mcp':
      return config.app_id && config.app_id !== 'custom'
        ? prev.app_id === config.app_id
        : (prev.url ?? '') === (config.url ?? '')
    case 'slack':
      return (prev.workspace ?? '') === (config.workspace ?? '') && (prev.channel ?? '') === (config.channel ?? '')
    case 'discord':
      return (prev.server ?? '') === (config.server ?? '') && (prev.channel ?? '') === (config.channel ?? '')
    case 'linear':
      return (prev.team ?? '') === (config.team ?? '') && (prev.label ?? '') === (config.label ?? '')
    case 'tapd':
      return (prev.workspace_id ?? '') === (config.workspace_id ?? '')
    case 'google':
      return (prev.account ?? '') === (config.account ?? '') && (prev.schedule_cron ?? '') === (config.schedule_cron ?? '')
    default:
      return false
  }
}

export function webhookPathFor(connectorId) {
  return `/api/kode/bot-webhooks/${encodeURIComponent(connectorId)}`
}

export function normalizeConnectorConfig(type, raw = {}, bot = null, options = {}) {
  const cfg = raw && typeof raw === 'object' ? raw : {}
  if (type === 'wecom' && clean(cfg.bot_id, 128)) {
    // One WeCom AI bot per 伙伴: routing needs only the bot; senders are an allow-list.
    const botId = clean(cfg.bot_id, 128)
    if (!/^aib[\w-]+$/.test(botId)) throw new Error('Bot ID 应以 aib 开头，在企微后台「智能机器人 → API 模式」里复制')
    const raw = Array.isArray(cfg.allowed_senders) ? cfg.allowed_senders : String(cfg.allowed_senders ?? '').split(/[\s,，;；]+/)
    const senders = [...new Set(raw.map(id => clean(id, 128)).filter(Boolean))]
    if (senders.some(id => !WECOM_ID.test(id))) throw new Error('允许的成员 ID 只能包含字母、数字和 . _ @ -')
    if (senders.length > MAX_WECOM_SENDERS) throw new Error(`允许的成员最多 ${MAX_WECOM_SENDERS} 位`)
    return {
      bot_id: botId,
      allowed_senders: senders,
      instructions: clean(cfg.instructions, 4000) || '处理企微单聊或群里 @ 你的消息，给出简短结论。需要用户决定的事项单独列出。',
      permission: ['plan', 'default', 'acceptEdits'].includes(cfg.permission) ? cfg.permission : 'default',
    }
  }
  if (type === 'wecom') {
    const chatId = clean(cfg.chat_id, 128)
    const inboundChatId = clean(cfg.inbound_chat_id, 128)
    const senderId = clean(cfg.sender_id, 128)
    if (inboundChatId && (!chatId || !senderId || ![chatId, inboundChatId, senderId].every(id => /^[\w.@-]+$/.test(id)))) {
      throw new Error('长连接绑定需要填写会话回调 ID、允许发指令的成员 ID 和群发 chat_id')
    }
    return {
      chat_id: chatId,
      ...(inboundChatId ? { inbound_chat_id: inboundChatId, sender_id: senderId } : {}),
      chat_name: clean(cfg.chat_name, 120),
      instructions: clean(cfg.instructions, 4000) || (inboundChatId
        ? '处理企微单聊或群里的 @ 消息，给出简短结论。需要用户决定的事项单独列出。'
        : '阅读企业微信收到的消息，必要时调用 wecom_messages_list 补充上下文，并用 wecom_message_send 回复对方；完成后把处理结论汇报到主对话。'),
      permission: ['plan', 'default', 'acceptEdits'].includes(cfg.permission) ? cfg.permission : 'default',
    }
  }
  if (type === 'webhook') {
    return {
      events_hint: clean(cfg.events_hint, 200),
      instructions: clean(cfg.instructions, 4000) || '收到外部 Webhook 事件，请分析载荷内容并按你的职责处理，把结论汇报到主对话。',
      permission: ['plan', 'default', 'acceptEdits'].includes(cfg.permission) ? cfg.permission : 'plan',
    }
  }
  if (type === 'github') {
    // Unified priority: existing -> bot.workspaces[0] -> legacy default_cwd
    // (normalized & excluding botHome) -> data.workspaces[0].
    const workspace = resolveDefaultGithubWorkspace(cfg, bot, options)
    return {
      repo: cleanGithubRepo(cfg.repo),
      workspace: workspace.startsWith('/') ? workspace : '',
      branch: clean(cfg.branch, 120),
      watch_commits: cfg.watch_commits !== false,
      instructions: clean(cfg.instructions, 4000) || '检查这次仓库变更或 GitHub 事件（必要时用本机 gh 查看 PR/Issue/CI 状态），指出风险和待办并汇报到主对话。',
      permission: ['plan', 'default', 'acceptEdits'].includes(cfg.permission) ? cfg.permission : 'plan',
    }
  }
  if (type === 'team') {
    return {
      room: clean(cfg.room, 120),
      mode: cfg.mode === 'all' ? 'all' : 'mention',
      instructions: clean(cfg.instructions, 4000) || '查看团队频道里的最新消息或 @ 你的请求，按你的职责及时回应并同步结论。',
      permission: ['plan', 'default', 'acceptEdits'].includes(cfg.permission) ? cfg.permission : 'plan',
    }
  }
  if (type === 'slack') {
    return {
      workspace: clean(cfg.workspace, 120),
      channel: clean(cfg.channel, 120).replace(/^#/, ''),
      mention_handle: clean(cfg.mention_handle, 80),
      instructions: clean(cfg.instructions, 4000) || '收到来自 Slack 的请求，请分析上下文、完成处理，并将回复内容同步给用户或通过已配置的 Slack MCP 回复。',
      permission: ['plan', 'default', 'acceptEdits'].includes(cfg.permission) ? cfg.permission : 'plan',
    }
  }
  if (type === 'discord') {
    return {
      server: clean(cfg.server, 120),
      channel: clean(cfg.channel, 120).replace(/^#/, ''),
      mention_handle: clean(cfg.mention_handle, 80),
      instructions: clean(cfg.instructions, 4000) || '收到来自 Discord 的请求，请分析上下文并给出答复，把关键进展同步到主对话。',
      permission: ['plan', 'default', 'acceptEdits'].includes(cfg.permission) ? cfg.permission : 'plan',
    }
  }
  if (type === 'linear') {
    return {
      team: clean(cfg.team, 120),
      label: clean(cfg.label, 80),
      instructions: clean(cfg.instructions, 4000) || '收到 Linear Issue 更新或标签触发，请评估需求/问题、更新看板，并在主对话向用户汇报进展。',
      permission: ['plan', 'default', 'acceptEdits'].includes(cfg.permission) ? cfg.permission : 'plan',
    }
  }
  if (type === 'tapd') {
    const workspaceId = clean(String(cfg.workspace_id ?? ''), 32)
    if (workspaceId && !/^\d{4,20}$/.test(workspaceId)) {
      throw new Error('TAPD 项目 ID（workspace_id）应为纯数字，例如 70139249')
    }
    return {
      workspace_id: workspaceId,
      workspace_name: clean(cfg.workspace_name, 120),
      watch_webhook: cfg.watch_webhook !== false,
      instructions: clean(cfg.instructions, 4000) || '收到 TAPD 需求或缺陷事件，请用 tapd_execute 查询工单详情与上下文，按职责分析处理并在主对话同步结论。',
      permission: ['plan', 'default', 'acceptEdits'].includes(cfg.permission) ? cfg.permission : 'default',
    }
  }
  if (type === 'google') {
    const services = Array.isArray(cfg.services)
      ? cfg.services.filter(item => ['gmail', 'calendar', 'drive'].includes(item))
      : ['gmail', 'calendar']
    const cron = clean(cfg.schedule_cron, 64)
    if (cron && !/^\S+( \S+){4}$/.test(cron)) {
      throw new Error('定时 Cron 格式应为 5 段（分 时 日 月 周），例如 0 9 * * 1-5')
    }
    return {
      account: clean(cfg.account, 160),
      services: services.length ? services : ['gmail', 'calendar'],
      schedule_cron: cron,
      instructions: clean(cfg.instructions, 4000) || '检查近期重要邮件、即将开始的日程或共享文档变动，提炼需要用户关注的事项并汇报。',
      permission: ['plan', 'default', 'acceptEdits'].includes(cfg.permission) ? cfg.permission : 'plan',
    }
  }
  if (type === 'mcp') {
    const appId = clean(cfg.app_id, 64) || 'custom'
    const app = MCP_APP_CATALOG.find(item => item.id === appId)
    const url = resolveMcpAppUrl(appId, cfg)
    if (!url) throw new Error('请输入有效的 http(s) MCP 服务器地址')
    return {
      app_id: app ? app.id : 'custom',
      category: app?.category ?? (clean(cfg.category, 32) || 'custom'),
      url,
      ...(cfg.site ? { site: clean(cfg.site, 120) } : {}),
      ...(cfg.host ? { host: clean(cfg.host, 160) } : {}),
      notes: clean(cfg.notes, 400),
    }
  }
  return {}
}

export function buildWatchSpecForConnector(connector) {
  if (connector.type === 'mcp') return null
  const cfg = connector.config ?? {}
  if (connector.type === 'tapd' && cfg.watch_webhook === false) return null
  const name = `连接器 · ${connector.name}`.slice(0, 80)
  const permission = ['plan', 'default', 'acceptEdits'].includes(cfg.permission) ? cfg.permission : 'plan'
  const basePolicy = {
    coalesce_secs: 10,
    max_runs_per_hour: 12,
    permission,
    workspace: null,
    carry_last_summary: true,
    notify: 'attention',
    report_to_main: true,
  }
  if (connector.type === 'wecom' && cfg.bot_id) {
    return {
      name,
      on: { topic: 'wecom/mention', match: { bot_id: cfg.bot_id } },
      do: `这条消息来自允许的成员：在企微单聊了你绑定的机器人，或在群里 @ 了它。仅回答当前企微消息，不要夹带主会话的其他任务、进度或通知。把给对方的回复直接写成本轮的最终回答，它会边写边流式显示在企微里，不用再调用 wecom_message_send 发同一条内容。不要读取群历史。\n\n${cfg.instructions}`,
      policy: { ...basePolicy, carry_last_summary: false, coalesce_secs: 0 },
    }
  }
  if (connector.type === 'wecom') {
    return {
      name,
      on: cfg.inbound_chat_id
        ? { topic: 'wecom/mention', match: { chat_id: cfg.inbound_chat_id, sender: cfg.sender_id } }
        : { topic: 'wecom/message', match: cfg.chat_id ? { chat_id: cfg.chat_id } : {} },
      do: cfg.inbound_chat_id
        ? `这条企微消息来自已绑定的群成员。仅处理本伙伴职责范围内的查询；涉及 GitHub 合入、推送、部署等写操作，只在主对话列为待用户决定。不要读取群历史或自行重复群发。\n\n${cfg.instructions}`
        : cfg.instructions,
      policy: { ...basePolicy, ...(cfg.inbound_chat_id ? { coalesce_secs: 0 } : {}), ...(cfg.chat_id ? { post_to_wecom: cfg.chat_id } : {}) },
    }
  }
  if (connector.type === 'team') {
    return {
      name,
      on: { topic: cfg.mode === 'all' ? 'kode.team/message' : 'kode.team/mention', match: cfg.room ? { room: cfg.room } : {} },
      do: cfg.instructions,
      policy: basePolicy,
    }
  }
  if (connector.type === 'github' && cfg.watch_commits && cfg.workspace) {
    return {
      name,
      on: { topic: 'git.commit', match: { workspace: cfg.workspace, ...(cfg.branch ? { branch: cfg.branch } : {}) } },
      do: cfg.instructions,
      policy: basePolicy,
    }
  }
  if (connector.type === 'google' && cfg.schedule_cron) {
    return {
      name,
      on: { topic: 'schedule', match: { cron: cfg.schedule_cron } },
      do: cfg.instructions,
      policy: { ...basePolicy, coalesce_secs: 0, max_runs_per_hour: 2 },
    }
  }
  // Webhook-backed connectors: webhook, slack, discord, linear, github (without local git watch), google (without schedule)
  return {
    name,
    on: { topic: 'webhook/event', match: { connector_id: connector.id } },
    do: cfg.instructions,
    policy: { ...basePolicy, coalesce_secs: 5 },
  }
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false
  const left = Buffer.from(a), right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

export class BotConnectors {
  constructor(backend, { wecom = null, tapd = null, execFile = execFileAsync, storageFile, readTimeoutMs = 1200, onPromptChange = null } = {}) {
    this.backend = backend
    this.wecom = wecom
    this.tapd = tapd
    this.execFile = execFile
    this.onPromptChange = typeof onPromptChange === 'function' ? onPromptChange : null
    const fallbackFile = storageFile === undefined ? join(homedir(), '.config', 'kode', 'dsh-bot-connectors.json') : storageFile
    this.readTimeoutMs = readTimeoutMs
    this.reads = new Map()
    // Bound document reads, never abandon a write halfway through a commit.
    const client = backend?.call ? { call: (path, body) => body === undefined
      ? this.boundedRead(signal => backend.call(path, undefined, signal))
      : backend.call(path, body) } : backend
    const options = { fallbackFile, migrateFallback: storageFile !== undefined }
    this.doc = new BackendDocument(client, 'bot-connectors', options)
    // Background UI reads must not advance the revision used by serial writes.
    this.viewDoc = new BackendDocument(client, 'bot-connectors', options)
    this.chain = Promise.resolve()
  }

  serial(task) {
    const run = this.chain.then(task)
    this.chain = run.catch(() => {})
    return run
  }

  boundedRead(read) {
    const signal = AbortSignal.timeout(this.readTimeoutMs)
    return desktopHostDeadline(Promise.resolve().then(() => read(signal)), this.readTimeoutMs, () => new Error('Connector read timed out'))
  }

  async snapshot(key, read, ttl = 0) {
    let state = this.reads.get(key)
    if (!state) this.reads.set(key, state = {})
    if (state.at && Date.now() - state.at < ttl) return { value: state.value }
    state.pending ??= this.boundedRead(read).then(value => {
      state.value = value
      state.at = Date.now()
      return { value }
    }, () => ({ value: state.value, partial: true, stale: Boolean(state.at) }))
      .finally(() => { state.pending = null })
    if (!state.at) return state.pending
    // Give fast reads a chance to reflect a recent settings change. A slow
    // provider keeps refreshing independently of the owner's response.
    return desktopHostDeadline(state.pending, 50, () => new Error('Slow connector refresh'))
      .catch(() => ({ value: state.value, stale: true, partial: true }))
  }

  async readAll() {
    const { value, stale } = await this.snapshot('connectors', async () => {
      const raw = await this.viewDoc.read()
      return Array.isArray(raw?.connectors) ? structuredClone(raw.connectors) : []
    })
    const rows = structuredClone(value ?? [])
    if (stale) for (const row of rows) Object.assign(row, { stale: true, partial: true })
    return rows
  }

  // Never use an old membership, secret or enabled flag for admission,
  // routing, or read-modify-write operations.
  async readCurrent() {
    const raw = await this.doc.read()
    return Array.isArray(raw?.connectors) ? raw.connectors : []
  }

  async notifyPromptChange(botId) {
    if (!botId || !this.onPromptChange) return
    try {
      await this.onPromptChange(botId)
    } catch {}
  }

  async acceptsWeComMention({ bot_id, chat_id, chat_type, sender, content }) {
    const connectors = await this.readCurrent()
    const owner = bot_id && connectors.find(row => row.type === 'wecom' && row.config?.bot_id === bot_id)
    if (owner) return this.admitWeComSender(owner.id, { chat_id, chat_type, sender, content })
    return connectors.some(row => row.type === 'wecom' && row.enabled && row.watch_id && !row.config?.bot_id
      && row.config?.inbound_chat_id === chat_id && row.config?.sender_id === sender)
  }

  /**
   * Allow-listed senders pass; an empty list adopts the first sender. Anyone
   * else waits in `pending_senders` until the admin allows them, either on the
   * connector card or by replying 「允许 <ID>」 to the bot in WeCom.
   */
  async admitWeComSender(id, { chat_id, chat_type, sender, content = '' }) {
    let notice = null
    let promptChangedBotId = null
    const accepted = await this.serial(async () => {
      const all = await this.readCurrent()
      const row = all.find(item => item.id === id)
      if (!row || row.enabled === false || !row.watch_id || !sender) return false
      const allowed = row.config.allowed_senders ?? []
      const pending = row.pending_senders ?? []
      const now = Date.now()
      const command = allowed[0] === sender ? WECOM_MEMBER_COMMAND.exec(String(content).trim()) : null
      if (command) {
        const [, verb, target] = command
        const allow = verb === '允许' || verb === '授权'
        if (!allow && target === sender) {
          notice = { kind: 'reply', chat_id, text: '不能移除管理员自己。' }
          return false
        }
        const nextAllowed = allow ? [...new Set([...allowed, target])] : allowed.filter(item => item !== target)
        const membersChanged = nextAllowed.length !== allowed.length || nextAllowed.some((item, index) => item !== allowed[index])
        row.config = { ...row.config, allowed_senders: nextAllowed }
        row.pending_senders = pending.filter(item => item.sender !== target)
        row.updated_at = now
        await this.writeAll(all)
        if (membersChanged) promptChangedBotId = row.bot_id
        notice = { kind: 'reply', chat_id, text: allow ? `已允许 ${target}，TA 现在可以呼叫我了。` : `已移除 ${target}。` }
        return false
      }
      if (allowed.includes(sender) || !allowed.length) {
        if (!allowed.length) {
          row.config = { ...row.config, allowed_senders: [sender] }
          promptChangedBotId = row.bot_id
        }
        row.pending_senders = pending.filter(item => item.sender !== sender)
        row.last_event_at = now
        row.event_count = (row.event_count ?? 0) + 1
        await this.writeAll(all)
        return true
      }
      const previous = pending.find(item => item.sender === sender)
      if (previous && now - previous.at < 60_000) return false
      const notify = !previous || now - (previous.notified_at ?? 0) > WECOM_NOTIFY_MS
      const entry = {
        sender, chat_id, chat_type: chat_type === 'single' ? 'single' : 'group',
        preview: String(content).replace(/\s+/g, ' ').slice(0, 80), at: now,
        count: (previous?.count ?? 0) + 1, notified_at: notify ? now : previous?.notified_at ?? 0,
      }
      row.pending_senders = [entry, ...pending.filter(item => item.sender !== sender)].slice(0, MAX_WECOM_PENDING)
      await this.writeAll(all)
      if (notify) notice = { kind: 'pending', admin: allowed[0], ...entry }
      return false
    })
    if (promptChangedBotId) {
      await this.notifyPromptChange(promptChangedBotId)
    }
    if (notice) {
      const botId = (await this.readCurrent()).find(item => item.id === id)?.config?.bot_id
      void Promise.resolve(this.wecom?.notifyMembers?.(botId, notice)).catch(() => {})
    }
    return accepted
  }

  /** Card actions: allow or remove members, or dismiss a pending request. */
  async updateWeComMembers(id, { allow = [], remove = [], dismiss = [] } = {}) {
    return this.serial(async () => {
      const all = await this.readCurrent()
      const row = all.find(item => item.id === id)
      if (!row || row.type !== 'wecom' || !row.config?.bot_id) throw new Error('找不到这个企业微信连接器')
      const ids = list => (Array.isArray(list) ? list : []).map(item => clean(item, 128)).filter(Boolean)
      const adding = ids(allow), removing = new Set(ids(remove)), dropping = new Set([...ids(dismiss), ...adding])
      if (adding.some(item => !WECOM_ID.test(item))) throw new Error('成员 ID 只能包含字母、数字和 . _ @ -')
      const allowed = [...new Set([...(row.config.allowed_senders ?? []), ...adding])].filter(item => !removing.has(item))
      if (!allowed.length) throw new Error('至少保留一位允许成员，否则下一个呼叫机器人的人会自动获得权限')
      if (allowed.length > MAX_WECOM_SENDERS) throw new Error(`允许的成员最多 ${MAX_WECOM_SENDERS} 位`)
      row.config = { ...row.config, allowed_senders: allowed }
      row.pending_senders = (row.pending_senders ?? []).filter(item => !dropping.has(item.sender))
      row.updated_at = Date.now()
      await this.writeAll(all)
      return row
    })
  }

  /** Keep one long connection per enabled bot-bound WeCom connector. */
  async syncWeComBots(connectors) {
    if (!this.wecom?.syncBots) return
    await this.wecom.syncBots(connectors.filter(row => row.type === 'wecom' && row.enabled !== false && row.config?.bot_id).map(row => row.config.bot_id))
  }

  /** Connect connector bots at startup, once the backend document is readable. */
  async startWeComBots({ attempts = 20, delayMs = 3000 } = {}) {
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        const raw = await this.doc.read()
        return await this.syncWeComBots(Array.isArray(raw?.connectors) ? raw.connectors : [])
      } catch {
        await new Promise(resolve => setTimeout(resolve, delayMs).unref?.())
      }
    }
  }

  /** The WeCom bot a 伙伴 speaks as, if its connector binds one. */
  async wecomBotFor(botId) {
    const row = (await this.readCurrent()).find(item => item.type === 'wecom' && item.bot_id === botId && item.enabled !== false && item.config?.bot_id)
    return row?.config.bot_id ?? null
  }

  async writeAll(connectors) {
    try {
      await this.doc.write({ version: 1, connectors })
    } catch (error) {
      if (isDocumentConflictError(error)) {
        await this.doc.read().catch(() => null)
        await this.doc.write({ version: 1, connectors })
      } else {
        throw error
      }
    }
    this.reads.delete('connectors')
    return connectors
  }

  async ghStatus(signal) {
    try {
      const { stdout, stderr } = await this.execFile('gh', ['auth', 'status'], { timeout: this.readTimeoutMs, signal })
      const text = `${stdout ?? ''}\n${stderr ?? ''}`
      const match = /Logged in to [^\s]+ account ([^\s(]+)/i.exec(text) || /account ([^\s(]+)/i.exec(text)
      return { installed: true, authenticated: true, account: match?.[1] ?? null }
    } catch (error) {
      if (signal?.aborted || error?.killed || error?.code === 'ETIMEDOUT') throw error
      const missing = error?.code === 'ENOENT'
      return { installed: !missing, authenticated: false, account: null }
    }
  }

  async environment() {
    const parts = await Promise.all([
      this.snapshot('wecom', signal => this.wecom?.status?.(signal), 3000),
      this.snapshot('tapd', () => this.tapd?.status?.(), 3000),
      this.snapshot('github', signal => this.ghStatus(signal), 60_000),
    ])
    const [wecomStatus, tapdStatus, gh] = parts.map(part => part.value)
    return {
      ...(parts.some(part => part.partial) && { partial: true }),
      ...(parts.some(part => part.stale) && { stale: true }),
      wecom: wecomStatus ? {
        installed: Boolean(wecomStatus.installed),
        authorized: Boolean(wecomStatus.authorized),
        bot_id: wecomStatus.bot_id ?? null,
        enabled: Boolean(this.wecom?.config?.enabled),
        receive_mode: this.wecom?.config?.receive_mode,
        long_connection: this.wecom?.longConnection?.state.phase,
        bots: this.wecom?.botStates?.() ?? [],
      } : { installed: false, authorized: false, bot_id: null, enabled: false, bots: this.wecom?.botStates?.() ?? [] },
      tapd: tapdStatus ?? { enabled: false, configured: false, ready: false, source: 'none', source_label: '', default_workspace_id: '' },
      github: gh ?? { installed: false, authenticated: false, account: null },
    }
  }

  /** The default TAPD workspace_id a 伙伴 is bound to, if any. */
  async tapdWorkspaceFor(botId) {
    const row = (await this.readCurrent()).find(item => item.type === 'tapd' && item.bot_id === botId && item.enabled !== false && item.config?.workspace_id)
    return row?.config.workspace_id ?? null
  }

  publicView(connector, botName) {
    const hasWebhook = Boolean(connectorUsesWebhookWatch(connector) && connector.secret)
    return {
      id: connector.id,
      ...(connector.stale && { stale: true, partial: true }),
      bot_id: connector.bot_id,
      type: connector.type,
      name: connector.name,
      enabled: connector.enabled !== false,
      config: connector.config ?? {},
      watch_id: connector.watch_id ?? null,
      ...(hasWebhook ? { webhook_path: webhookPathFor(connector.id), secret: connector.secret } : {}),
      how_to_ask: connectorHowToAsk(connector, botName),
      ...(connector.type === 'wecom' && connector.config?.bot_id ? {
        wecom: { phase: this.wecom?.botState?.(connector.config.bot_id)?.phase ?? 'disabled', pending: (connector.pending_senders ?? []).map(({ notified_at, ...item }) => item) },
      } : {}),
      last_event_at: connector.last_event_at ?? null,
      event_count: connector.event_count ?? 0,
      created_at: connector.created_at ?? 0,
      updated_at: connector.updated_at ?? 0,
    }
  }

  async upsert(bot, input, options = {}) {
    return this.serial(async () => {
      const type = clean(input?.type, 32)
      if (!VALID_TYPES.has(type)) throw new Error('不支持的连接器类型')
      const catalog = CONNECTOR_CATALOG.find(item => item.type === type)
      const all = await this.readCurrent()
      const explicitExisting = input.id ? all.find(row => row.id === input.id && row.bot_id === bot.id) : null
      if (input.id && !explicitExisting) throw new Error('找不到这个连接器')
      const config = normalizeConnectorConfig(type, input.config ?? explicitExisting?.config ?? {}, bot, { ...options, existing: explicitExisting })
      const existing = explicitExisting ?? all.find(row => row.bot_id === bot.id && sameConnectorTarget(row, type, config)) ?? null
      if (!existing && all.filter(row => row.bot_id === bot.id).length >= MAX_CONNECTORS_PER_BOT) {
        throw new Error(`一个伙伴最多配置 ${MAX_CONNECTORS_PER_BOT} 个连接器`)
      }
      if (type === 'wecom' && config.bot_id) {
        if (all.some(row => row.id !== existing?.id && row.type === 'wecom' && row.config?.bot_id === config.bot_id)) {
          throw new Error('这个企微机器人已经绑定了别的伙伴；一个企微机器人只能对应一个伙伴')
        }
        if (existing?.config?.allowed_senders?.length && !config.allowed_senders.length) {
          throw new Error('至少保留一位允许成员，否则下一个呼叫机器人的人会自动获得权限')
        }
        if (!this.wecom?.ensureBotSecret) throw new Error('企业微信机器人桥接尚未就绪')
        await this.wecom.ensureBotSecret(config.bot_id, clean(input.config?.secret, 256))
      }
      if (type === 'tapd' && this.tapd) {
        const inlineToken = clean(input.config?.token, 512)
        const inlineUser = clean(input.config?.api_user, 128)
        const inlinePassword = clean(input.config?.api_password, 256)
        if (inlineToken || (inlineUser && inlinePassword)) {
          const patch = { enabled: true }
          if (config.workspace_id && !this.tapd.config?.default_workspace_id) {
            patch.default_workspace_id = config.workspace_id
            if (config.workspace_name) patch.default_workspace_name = config.workspace_name
          }
          await this.tapd.configure(patch, {
            ...(inlineToken ? { token: inlineToken } : {}),
            ...(inlineUser ? { api_user: inlineUser } : {}),
            ...(inlinePassword ? { api_password: inlinePassword } : {}),
          })
        } else {
          const st = await this.tapd.status()
          if (!st.configured) {
            throw new Error('未检测到本机 TAPD 凭证，请在表单中填写 TAPD 个人访问令牌（Token）')
          }
        }
      }
      const now = Date.now()
      const mcpApp = type === 'mcp' ? MCP_APP_CATALOG.find(item => item.id === config.app_id) : null
      const record = {
        id: existing?.id ?? newId(),
        bot_id: bot.id,
        type,
        name: clean(input.name, 64) || existing?.name || mcpApp?.name || catalog.name,
        enabled: input.enabled !== undefined ? Boolean(input.enabled) : (existing?.enabled ?? true),
        config,
        secret: catalog.needs_webhook ? (existing?.secret ?? newSecret()) : undefined,
        watch_id: existing?.watch_id ?? null,
        last_event_at: existing?.last_event_at ?? null,
        event_count: existing?.event_count ?? 0,
        ...(existing?.pending_senders?.length ? { pending_senders: existing.pending_senders.filter(item => !config.allowed_senders?.includes(item.sender)) } : {}),
        created_at: existing?.created_at ?? now,
        updated_at: now,
      }
      // Sync WeCom global watched_chats and ensure polling is enabled when an active WeCom connector is added.
      const saveWecom = this.wecom?.saveConfig
        ? patch => this.wecom.saveConfig(patch)
        : this.wecom?.configure
          ? patch => this.wecom.configure(patch)
          : null
      if (type === 'wecom' && !config.bot_id && !config.inbound_chat_id && this.wecom?.config?.receive_mode !== 'long_connection' && saveWecom) {
        const patch = {}
        const watched = this.wecom.config?.watched_chats ?? []
        if (config.chat_id && !watched.some(row => row.chat_id === config.chat_id)) {
          patch.watched_chats = [...watched, { chat_id: config.chat_id, name: config.chat_name || config.chat_id }]
        }
        if (record.enabled && !this.wecom.config?.enabled) {
          patch.enabled = true
        }
        if (Object.keys(patch).length > 0) {
          await saveWecom(patch).catch(() => {})
        }
      }
      // Bind or update the backing Kode watch (MCP apps are tool endpoints and need no watch).
      const spec = buildWatchSpecForConnector(record)
      let createdWatchId = null
      if (spec && record.watch_id) {
        const current = (await this.backend.call(WATCHES).catch(() => null))?.watches?.find(row => row.id === record.watch_id)
        for (const key of WATCH_TUNED_POLICY) {
          if (current?.spec?.policy?.[key] !== undefined) spec.policy[key] = current.spec.policy[key]
        }
      }
      if (spec) {
        const upsertWatch = async watchId => this.backend.call(WATCHES, {
          action: 'upsert',
          ...(watchId ? { id: watchId } : {}),
          bot: bot.id,
          enabled: record.enabled,
          spec,
        })
        try {
          let result
          try {
            result = await upsertWatch(record.watch_id)
          } catch (error) {
            if (record.watch_id && error?.status === 404) {
              // The backing watch may have been manually deleted; recreate it cleanly.
              record.watch_id = null
              result = await upsertWatch(null)
            } else {
              throw error
            }
          }
          if (result?.saved) {
            if (!record.watch_id) createdWatchId = result.saved
            record.watch_id = result.saved
          } else if (!record.watch_id && Array.isArray(result?.watches)) {
            const matched = result.watches.find(row => row.bot === bot.id && row.spec?.name === spec.name)
            if (matched) {
              createdWatchId = matched.id
              record.watch_id = matched.id
            }
          }
        } catch (error) {
          if (error?.status !== 404) throw error
        }
      }
      const next = existing ? all.map(row => row.id === record.id ? record : row) : [...all, record]
      try {
        await this.writeAll(next)
      } catch (error) {
        if (createdWatchId) {
          await this.backend.call(WATCHES, { action: 'delete', id: createdWatchId }).catch(() => {})
        }
        throw error
      }
      if (type === 'wecom') await this.syncWeComBots(next)
      return this.publicView(record, bot.name)
    })
  }

  async toggle(id, enabled) {
    return this.serial(async () => {
      const all = await this.readCurrent()
      const target = all.find(row => row.id === id)
      if (!target) throw new Error('找不到这个连接器')
      target.enabled = Boolean(enabled)
      target.updated_at = Date.now()
      if (target.watch_id) {
        await this.backend.call(WATCHES, { action: 'toggle', id: target.watch_id, enabled: target.enabled }).catch(error => {
          if (error?.status !== 404 && !/unknown|not found|不存在/i.test(error?.message ?? '')) throw error
        })
      }
      await this.writeAll(all)
      if (target.type === 'wecom') await this.syncWeComBots(all)
      return target
    })
  }

  async remove(id) {
    return this.serial(async () => {
      const all = await this.readCurrent()
      const target = all.find(row => row.id === id)
      if (!target) throw new Error('找不到这个连接器')
      if (target.watch_id) {
        await this.backend.call(WATCHES, { action: 'delete', id: target.watch_id }).catch(() => {})
      }
      const keep = all.filter(row => row.id !== id)
      await this.writeAll(keep)
      if (target.type === 'wecom') await this.syncWeComBots(keep)
      return { deleted: id, bot_id: target.bot_id }
    })
  }

  async removeForBot(botId) {
    return this.serial(async () => {
      const all = await this.readCurrent()
      const removed = all.filter(row => row.bot_id === botId)
      const keep = all.filter(row => row.bot_id !== botId)
      for (const row of removed) {
        if (row.watch_id) {
          await this.backend.call(WATCHES, { action: 'delete', id: row.watch_id }).catch(() => {})
        }
      }
      if (keep.length !== all.length) {
        await this.writeAll(keep)
        await this.syncWeComBots(keep)
      }
    })
  }

  async syncByWatchToggle(watchId, enabled) {
    if (!watchId) return false
    let changedBotId = null
    const synced = await this.serial(async () => {
      const all = await this.readCurrent()
      const target = all.find(row => row.watch_id === watchId)
      if (!target) return false
      target.enabled = Boolean(enabled)
      target.updated_at = Date.now()
      await this.writeAll(all)
      if (target.type === 'wecom') await this.syncWeComBots(all)
      changedBotId = target.bot_id
      return true
    })
    if (changedBotId) await this.notifyPromptChange(changedBotId)
    return synced
  }

  async removeByWatchId(watchId) {
    if (!watchId) return false
    let affectedBotIds = []
    const removed = await this.serial(async () => {
      const all = await this.readCurrent()
      const dropped = all.filter(row => row.watch_id === watchId)
      if (!dropped.length) return false
      affectedBotIds = [...new Set(dropped.map(row => row.bot_id).filter(Boolean))]
      const keep = all.filter(row => row.watch_id !== watchId)
      await this.writeAll(keep)
      await this.syncWeComBots(keep)
      return true
    })
    for (const botId of affectedBotIds) await this.notifyPromptChange(botId)
    return removed
  }

  /** Clean up orphaned `连接器 · ...` watches left behind by earlier failed writes. */
  async pruneOrphanWatches(watches) {
    if (!Array.isArray(watches) || !watches.length) return []
    if (!watches.some(w => w?.id && typeof w.spec?.name === 'string' && w.spec.name.startsWith('连接器 · '))) return []
    return this.serial(async () => {
      let raw
      try { raw = await this.doc.read() } catch { return [] }
      const list = Array.isArray(raw?.connectors) ? raw.connectors : []
      const activeWatchIds = new Set(list.map(row => row.watch_id).filter(Boolean))
      const orphans = watches.filter(w =>
        w?.id
        && !activeWatchIds.has(w.id)
        && typeof w.spec?.name === 'string'
        && w.spec.name.startsWith('连接器 · '))
      if (!orphans.length) return []
      const removed = []
      for (const orphan of orphans) {
        await this.backend.call(WATCHES, { action: 'delete', id: orphan.id }).then(() => { removed.push(orphan.id) }).catch(() => {})
      }
      return removed
    })
  }

  async rotateSecret(id) {
    return this.serial(async () => {
      const all = await this.readCurrent()
      const target = all.find(row => row.id === id)
      if (!target) throw new Error('找不到这个连接器')
      if (!connectorUsesWebhookWatch(target)) throw new Error('该连接器当前不使用 Webhook 密钥')
      target.secret = newSecret()
      target.updated_at = Date.now()
      await this.writeAll(all)
      return target
    })
  }

  async recordEvent(connectorId) {
    await this.serial(async () => {
      const all = await this.readCurrent()
      const row = all.find(item => item.id === connectorId)
      if (!row) return
      row.last_event_at = Date.now()
      row.event_count = (row.event_count ?? 0) + 1
      await this.writeAll(all)
    }).catch(() => {})
  }

  async test(id) {
    const all = await this.readCurrent()
    const target = all.find(row => row.id === id)
    if (!target) throw new Error('找不到这个连接器')
    if (target.enabled === false) throw new Error('连接器当前已暂停，请先启用后再测试')
    if (connectorUsesWebhookWatch(target)) {
      await this.publishWebhookEvent(target, { test: true, message: `来自「${target.name}」的测试触发事件`, source: target.type })
      return { ok: true, mode: 'webhook_event' }
    }
    if (target.watch_id) {
      await this.backend.call(WATCHES, { action: 'run', id: target.watch_id })
      await this.recordEvent(target.id)
      return { ok: true, mode: 'watch_run' }
    }
    if (target.type === 'mcp' && target.config?.url) {
      return { ok: true, mode: 'mcp_configured', url: target.config.url }
    }
    if (target.type === 'tapd') {
      if (this.tapd?.verify) return { ok: true, mode: 'tapd_verified', ...(await this.tapd.verify()) }
      return { ok: true, mode: 'tapd_configured', workspace_id: target.config?.workspace_id ?? '' }
    }
    throw new Error('该连接器尚未绑定触发规则')
  }

  async publishWebhookEvent(connector, data) {
    const payload = {
      connector_id: connector.id,
      bot_id: connector.bot_id,
      connector_name: connector.name,
      source: connector.type,
      received_at: new Date().toISOString(),
      data: data && typeof data === 'object' ? data : { text: String(data ?? '') },
    }
    await this.backend.call(EVENTS, { topic: 'webhook/event', payload })
    await this.recordEvent(connector.id)
    return payload
  }

  async handleWebhook(req, res) {
    const send = (status, value) => {
      res.statusCode = status
      res.setHeader('content-type', 'application/json')
      res.setHeader('cache-control', 'no-store')
      res.end(JSON.stringify(value))
    }
    if (req.method !== 'POST') return send(405, { error: 'POST required' })
    const url = new URL(req.url ?? '/', 'http://host')
    const id = decodeURIComponent(url.pathname.replace(/^\/api\/kode\/bot-webhooks\/?/, '').split('/')[0] ?? '')
    if (!id) return send(404, { error: 'Connector not found' })
    const all = await this.readCurrent().catch(() => [])
    const connector = all.find(row => row.id === id)
    if (!connector || !connector.secret || !connectorUsesWebhookWatch(connector)) return send(404, { error: 'Connector not found' })
    const auth = String(req.headers?.authorization ?? '')
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
    const headerSecret = String(req.headers?.['x-kode-webhook-secret'] ?? '').trim()
    const provided = bearer || headerSecret
    if (!safeEqual(provided, connector.secret)) return send(401, { error: 'Invalid webhook secret' })
    if (connector.enabled === false) return send(409, { error: 'Connector is paused' })
    let body = ''
    for await (const chunk of req) {
      body += chunk
      if (Buffer.byteLength(body) > MAX_WEBHOOK_BODY_BYTES) return send(413, { error: 'Webhook payload too large' })
    }
    let data = {}
    if (body.trim()) {
      try { data = JSON.parse(body) } catch { data = { raw: body.trim() } }
    }
    try {
      await this.publishWebhookEvent(connector, data)
      return send(202, { accepted: true, connector_id: connector.id })
    } catch (error) {
      return send(502, { error: error.message })
    }
  }
}
