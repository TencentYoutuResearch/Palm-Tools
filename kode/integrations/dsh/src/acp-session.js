import { sessionKeyEnv } from './cli-provider-auth.js'
import { grokProfileEnv } from './agent-session-isolation.js'
import { isGrokExecutable } from './spawn-command.js'
/** ACP v1 native conversations using the official SDK, shared by Cursor, Claude and custom Agents. */
import { z } from 'zod'
import { acpSubagents, acpTaskSubagents, isActiveSubagent, subagentStatus } from './native-subagents.js'
import { acpPluginServers, canonicalMcpServerName, formatAcpMcpServer, isReservedMcpServerName, matchesMcpServerName, mintBrokerMcpServers, resolveAllowedMcpServers } from './bot-capabilities.js'
import { client, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import { Readable, Writable } from 'node:stream'
import { randomUUID } from 'node:crypto'
import { chmod, symlink, writeFile, mkdtemp, readdir, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { resolve, join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { spawnAgent } from './managed-agent-process.js'
import { DEFAULT_ACP_STARTUP_TIMEOUT_MS } from './agent-profiles.js'
import { createToolProxy } from './tool-proxy.js'
import { askAcpForm } from './acp-questions.js'
import { acpToolItem } from './native-tools.js'
import { cursorModelVariant, resolveAdvertisedModel, resolveModelIntent } from './model-alias.js'
import { modeAllowed } from './native-commands.js'
import { cursorConfigDir, ensureCursorAcpSession, ensureCursorCliChat } from './cursor-storage.js'
import { findExecutable } from './agent-defaults.js'
import { stripTaskBoardInput } from './delegation-trigger.js'

const startupMethods = new Set(['initialize', 'session/new', 'session/resume', 'session/load', 'session/fork'])
async function pruneAntigravityMcpCache(profile, cwd, servers) {
  const geminiDir = profile.geminiDir || join(profile.env?.HOME || profile.env?.USERPROFILE || homedir(), '.gemini')
  const cacheRoot = resolve(cwd, geminiDir, profile.isolatedAppDataDir || 'antigravity-cli', 'mcp')
  const activeNames = new Set(servers.map(server => server.name))
  // Cache maintenance is best effort. Missing or inaccessible caches must not prevent startup.
  const entries = await readdir(cacheRoot, { withFileTypes: true }).catch(() => [])
  await Promise.all(entries.filter(entry =>
    entry.isDirectory() && /^kode-pa-.+$/.test(entry.name) && !activeNames.has(entry.name)
  ).map(entry => rm(join(cacheRoot, entry.name), { recursive: true, force: true }).catch(() => {})))
}

const taskBoardReplayAllowance = 65536
const flattenOptions = options => (options ?? []).flatMap(o => o.options ?? [o])
const isEffortOption = option => option.type === 'select' && (
  option.category === 'thought_level' || /(?:^|[_-])effort(?:$|[_-])/i.test(option.id)
  || (['thinking_level', 'thought', 'reasoning'].some(key => key === option.category || key === option.id)
    && Array.isArray(option.options) && flattenOptions(option.options).some(row => typeof row?.value === 'string' && row.value.trim()))
)
const isFastOption = option => /^(?:fast|fast[_-]mode)$/i.test(option.id)
const effortOption = state => state?.configOptions?.find(isEffortOption)
const fastOption = state => state?.configOptions?.find(isFastOption)
const modelOption = state => state?.configOptions?.find(option => option.category === 'model' || option.id === 'model')
const isModelConfigOption = option => option.category === 'model_config' && option.type === 'select' && !isEffortOption(option) && !isFastOption(option)
const optionAllows = (option, value) => option && flattenOptions(option.options).some(row => row.value === value)
const fastValue = value => [true, 'true', 'on', 'fast', 'enabled'].includes(value) ? true : [false, 'false', 'off', 'standard', 'disabled'].includes(value) ? false : undefined
function requestedFastValue(option, fast) {
  if (option.type === 'boolean') return fast
  const rows = flattenOptions(option.options)
  return rows.find(row => fastValue(row.value) === fast)?.value
}
function modelCapabilities(state, includeModelConfig) {
  const effort = effortOption(state), fast = fastOption(state)
  const modelConfigOptions = includeModelConfig ? state.configOptions?.filter(isModelConfigOption).flatMap(option => {
    const options = flattenOptions(option.options).filter(row => typeof row.value === 'string').map(({ value, name, description }) => ({ value, name, ...(description ? { description } : {}) }))
    return options.length ? [{
      id: option.id, name: option.name, ...(option.description ? { description: option.description } : {}),
      ...(options.some(row => row.value === option.currentValue) ? { defaultValue: option.currentValue } : {}),
      options,
    }] : []
  }) : undefined
  return {
    ...(effort ? { reasoningEfforts: flattenOptions(effort.options).map(value => ({ id: value.value, name: value.name, description: value.description })), defaultReasoningEffort: effort.currentValue } : {}),
    ...(fast ? { fastCapability: { transport: 'config-option', defaultEnabled: fastValue(fast.currentValue) ?? false } } : {}),
    ...(modelConfigOptions?.length ? { modelConfigOptions } : {}),
  }
}
function abortable(task, signal) {
  signal.throwIfAborted()
  let abort
  const cancelled = new Promise((_, reject) => { abort = () => reject(signal.reason ?? new Error('ACP request cancelled')); signal.addEventListener('abort', abort, { once: true }) })
  return Promise.race([task, cancelled]).finally(() => signal.removeEventListener('abort', abort))
}
export class AcpTurnCancelledError extends Error {
  constructor() { super('ACP turn cancelled'); this.name = 'AcpTurnCancelledError' }
}
export class AcpSession {
  constructor(profile, cwd, handlers = {}) {
    this.profile = profile; this.cwd = cwd; this.handlers = handlers
    this.lifetime = new AbortController(); this.rpc = { closed: false }; this.requests = new Set()
    this.children = new Map(); this.members = new Map()
    this.cancelledTools = new Set()
    this.commands = []; this.setupUpdates = []; this.commandsReady = Promise.withResolvers()
  }
  async launch() {
    if (this.profile.type === 'claude') {
      if (!await findExecutable(this.profile.executable, this.profile.env?.PATH ?? process.env.PATH ?? '', this.cwd)) {
        throw new Error(`Executable not found: ${this.profile.executable}`)
      }
      this.launchRoot = await mkdtemp(join(tmpdir(), 'kode-claude-launch-'))
      const launcher = join(this.launchRoot, 'cli.mjs')
      // The upstream bridge accepts a configurable Claude executable. This tiny
      // launcher preserves argument arrays and custom wrappers without a shell.
      // Kernels split shebangs on whitespace, including macOS Application Support.
      let node = process.execPath
      if (process.platform !== 'win32' && (/\s/.test(node) || Buffer.byteLength(node) > 120)) {
        node = join(this.launchRoot, 'node')
        await symlink(process.execPath, node)
      }
      const spawnHelper = new URL('./spawn-command.js', import.meta.url).href
      await writeFile(launcher, `#!${node}\nimport {spawn} from 'node:child_process';\nimport {resolveSpawnInvocation} from ${JSON.stringify(spawnHelper)};\nconst env={...process.env};delete env.CLAUDE_CODE_EXECUTABLE;\nconst invocation=resolveSpawnInvocation(${JSON.stringify(this.profile.executable)},[...${JSON.stringify(this.profile.args ?? [])},...process.argv.slice(2)],{env});\nconst child=spawn(invocation.command,invocation.args,{env,stdio:'inherit',shell:false,windowsHide:invocation.batch,windowsVerbatimArguments:invocation.windowsVerbatimArguments});\nfor(const signal of ['SIGINT','SIGTERM','SIGHUP'])process.on(signal,()=>child.kill(signal));\nchild.on('error',()=>process.exit(1));child.on('exit',code=>process.exit(code??1));\n`, { mode: 0o700 })
      if (process.platform !== 'win32') await chmod(launcher, 0o700)
      this.lifetime.signal.throwIfAborted()
      this.process = spawnAgent(process.execPath, [fileURLToPath(import.meta.resolve('@agentclientprotocol/claude-agent-acp/dist/index.js'))], this.cwd, { ...this.profile.env, ...sessionKeyEnv(this.profile), CLAUDE_CODE_EXECUTABLE: launcher })
    } else {
      const resolveExecutable = ['kimi', 'opencode', 'gemini'].includes(this.profile.type) ||
        (this.profile.type === 'cursor' && ['grok', 'agent'].includes(this.profile.executable))
      const executable = resolveExecutable
        ? await findExecutable(this.profile.executable, this.profile.env?.PATH, this.cwd, { ...process.env, ...this.profile.env })
        : this.profile.executable
      const subcommandArgs = ['kimi', 'opencode', 'gemini'].includes(this.profile.type)
        ? (this.profile.args?.some(arg => ['--acp', 'acp'].includes(arg)) ? [] : [this.profile.type === 'gemini' ? '--acp' : 'acp'])
        : this.profile.type === 'antigravity'
        ? ['acp', ...(this.profile.geminiDir ? ['--gemini-dir', this.profile.geminiDir] : []),
          ...(this.profile.isolatedAppDataDir ? ['--app-data-dir', this.profile.isolatedAppDataDir] : [])]
        : this.profile.type === 'cursor'
          ? (isGrokExecutable(executable, this.profile.env) ? ['--no-auto-update', 'agent', 'stdio'] : ['acp'])
          : this.profile.type === 'codebuddy'
            ? ['--acp']
            : []
      if (!executable) throw new Error(`Executable not found: ${this.profile.executable}`)
      this.process = spawnAgent(executable, [...(this.profile.args ?? []), ...subcommandArgs], this.cwd, { ...grokProfileEnv({ ...this.profile, executable }), ...sessionKeyEnv(this.profile) })
    }
    const app = client({ name: 'kode-dsh' })
    // Preserve native extension updates alongside the standard ACP updates.
    app.onNotification('session/update', ({ params }) => this.update(params))
    app.onNotification('cursor/task', z.object({ toolCallId: z.string() }).passthrough(), ({ params }) => {
      const id = params.agentId ?? params.toolCallId
      const status = params.status ? subagentStatus(params.status) : Number.isFinite(params.durationMs) ? 'completed' : this.children.has(id) ? undefined : 'running'
      this.observeSubagent({ id, name: params.description, task: params.prompt, model: params.model, ...(status ? { status } : {}) })
    })
    app.onRequest('session/request_permission', ({ params, signal }) => this.permission(params, signal))
    app.onRequest('elicitation/create', ({ params, signal }) => {
      if (!this.active || (params.sessionId && params.sessionId !== this.threadId && !this.children.has(params.sessionId))) return { action: 'cancel' }
      return askAcpForm(params, (request, signal) => this.handlers.question?.(request, signal), AbortSignal.any([signal, this.active.promptSignal ?? this.active.signal]))
    })
    app.onRequest('*', context => this.extension(context))
    const agentProcess = this.process
    const stream = ndJsonStream(Writable.toWeb(agentProcess.child.stdin), Readable.toWeb(agentProcess.child.stdout))
    // The released SDK validates its session router before custom handlers.
    // Consume negotiated native extensions before that stable schema boundary.
    const readable = stream.readable.pipeThrough(new TransformStream({ transform: (message, controller) => {
      const params = message.params
      if (message.method === 'session/update' && typeof params?.sessionId === 'string' &&
          ['subagent_spawned', 'subagent_state_update', 'subagent_update'].includes(params.update?.sessionUpdate)) {
        this.update(params)
      } else controller.enqueue(message)
    } }))
    const connection = this.connection = app.connect({ ...stream, readable })
    connection.closed.then(() => {
      if (this.connection !== connection) return
      this.rpc.closed = true
      for (const child of this.children.values()) if (isActiveSubagent(child.status)) this.observeSubagent({ id: child.id, status: 'disconnected' })
      if (!this.active?.restarting) this.active?.end(agentProcess.error ?? new Error('ACP connection closed'))
    })
    agentProcess.child.on('error', error => connection.close(error))
    agentProcess.child.on('exit', () => connection.close(agentProcess.error))
  }
  async request(method, params, signal = this.lifetime.signal, timeoutMs) {
    timeoutMs ??= startupMethods.has(method) ? this.profile.startupTimeoutMs ?? DEFAULT_ACP_STARTUP_TIMEOUT_MS : 30_000
    const fused = AbortSignal.any([this.lifetime.signal, signal, ...(timeoutMs ? [AbortSignal.timeout(timeoutMs)] : [])])
    try {
      fused.throwIfAborted()
      if (this.profile.type === 'antigravity' && startupMethods.has(method) && Array.isArray(params?.mcpServers)) {
        await abortable(pruneAntigravityMcpCache(this.profile, this.cwd, params.mcpServers), fused)
        fused.throwIfAborted()
      }
      return await abortable(this.connection.agent.request(method, params, { cancellationSignal: fused }), fused)
    } catch (error) {
      if (error?.name === 'TimeoutError' || fused.reason?.name === 'TimeoutError') {
        this.timedOut = true
        const stderr = this.process?.stderr?.trim().slice(-1024) ?? ''
        const detail = stderr ? `; stderr: ${stderr}` : ''
        throw Object.assign(new Error(`ACP ${method} timed out (timeoutMs=${timeoutMs})${detail}`, { cause: error }),
          { name: 'TimeoutError', method, timeoutMs, stderr })
      }
      const detail = typeof error?.data?.message === 'string' ? error.data.message.trim() : ''
      if (detail && typeof error.message === 'string' && !error.message.includes(detail)) {
        error.message = `${error.message}: ${detail}`
      }
      throw error
    }
  }
  initialize(signal) {
    return this.initialized ??= (async () => {
      this.lifetime.signal.throwIfAborted(); signal?.throwIfAborted()
      await this.launch()
      const clientCapabilities = { elicitation: { form: {} } }
      if (this.profile.type === 'claude') clientCapabilities._meta = { jetbrains: { air: { version: 1, capabilities: ['sessionIndex', 'nativeSubagentSessions'] } } }
      if (this.profile.type === 'cursor') clientCapabilities._meta = { parameterizedModelPicker: true }
      this.info = await this.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientInfo: { name: 'kode-dsh', version: '0.1.0' }, clientCapabilities }, signal)
      if (this.info.protocolVersion !== 1) throw new Error('Agent did not negotiate ACP v1')
    })()
  }
  async resolveMcpServers(signal) {
    this.resolvedMcpServersTask ??= (async () => {
      const capabilities = this.info?.agentCapabilities?.mcpCapabilities
      let effectiveProfile = this.profile
      if (!Array.isArray(this.profile?.brokerMcpServers)
        && !Array.isArray(this.profile?.mcpProxyServers)
        && this.profile?.brokerBackend?.call) {
        const minted = await mintBrokerMcpServers({
          backend: this.profile.brokerBackend,
          hub: this.profile.brokerHub,
          profile: this.profile,
          context: this.profile.botContext,
          readOnly: Boolean(this.profile.readOnly || this.profile.botContext?.readOnly),
          readOnlyAllowlist: this.profile.readOnlyAllowlist ?? this.profile.botContext?.readOnlyAllowlist,
          signal,
        })
        this.lazyBrokerRevoke = minted.revoke
        this.lazyBrokerGrantIds = minted.grantIds
        if (minted.brokerMcpServers.length || minted.blockedServers.size) {
          effectiveProfile = {
            ...this.profile,
            brokerMcpServers: minted.brokerMcpServers,
            ...(minted.blockedServers.size ? { blockedBrokerMcpServers: minted.blockedServers } : {}),
          }
        }
      }
      const base = acpPluginServers(effectiveProfile, capabilities)
      if (typeof this.handlers.resolveMcpServers !== 'function') return base
      const hooked = await this.handlers.resolveMcpServers(base, capabilities, effectiveProfile, signal)
      if (!Array.isArray(hooked)) return base
      const allowedList = resolveAllowedMcpServers(effectiveProfile)
      const merged = new Map()
      for (const entry of hooked) {
        if (!entry || typeof entry !== 'object') continue
        if (isReservedMcpServerName(entry.name)) continue
        const canonical = canonicalMcpServerName(entry.name, entry.sourceId)
        if (!canonical || isReservedMcpServerName(canonical)) continue
        if (allowedList !== null && !allowedList.some(allowed => matchesMcpServerName(allowed, canonical, entry))) continue
        const formatted = formatAcpMcpServer({ brokerProxy: true, ...entry }, capabilities)
        if (formatted) {
          const key = entry.preserveName === true ? formatted.name : canonical
          merged.set(key, formatted)
        }
      }
      return [...merged.values()]
    })()
    return [...(await this.resolvedMcpServersTask)]
  }
  async listSessions(cursor, signal) {
    await this.initialize(signal)
    const capabilities = this.info.agentCapabilities
    if (!capabilities?.sessionCapabilities?.list || !(capabilities.loadSession || capabilities.sessionCapabilities.resume)) {
      return { supported: false, sessions: [] }
    }
    const page = await this.request('session/list', cursor ? { cursor } : {}, signal)
    return { supported: true, sessions: page.sessions, nextCursor: page.nextCursor }
  }
  /** A provider can generate a title in its directory without pushing an update. */
  async readCurrentTitle() {
    if (!this.threadId || !this.info?.agentCapabilities?.sessionCapabilities?.list) return
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(6000)])
    const visited = new Set()
    let cursor
    do {
      const page = await this.request('session/list', { cwd: this.cwd, ...(cursor ? { cursor } : {}) }, signal)
      const current = page.sessions?.find(session => session.sessionId === this.threadId)
      if (current) return current.title
      visited.add(cursor)
      cursor = page.nextCursor
    } while (cursor && !visited.has(cursor))
  }
  /** Some ACP Agents can replay messages but do not expose a local transcript. */
  async readHistory(threadId, signal) {
    await this.initialize(signal)
    if (!this.info.agentCapabilities?.loadSession) return
    const messages = []
    let characters = 0, truncated = false
    this.replay = { threadId, add: update => {
      const role = update.sessionUpdate === 'user_message_chunk' ? 'user' : update.sessionUpdate === 'agent_message_chunk' ? 'agent' : null
      if (!role || update.content?.type !== 'text' || !update.content.text) return
      const text = update.content.text.slice(-128_000), last = messages.at(-1)
      if (text.length !== update.content.text.length) truncated = true
      if (last?.role === role && last.text.length + text.length <= 128_000) last.text += text
      else messages.push({ kind: 'text', role, text })
      characters += text.length
      while (characters > 512_000 || messages.length > 1000) {
        characters -= messages.shift().text.length
        truncated = true
      }
    } }
    try {
      if (this.profile.type === 'cursor' && !isGrokExecutable(this.profile.executable, this.profile.env)) await ensureCursorAcpSession(threadId, this.cwd, { ...process.env, ...this.profile.env })
      await this.request('session/load', { sessionId: threadId, cwd: this.cwd, mcpServers: await this.resolveMcpServers(signal) }, signal)
      const timeline = messages.map(row => row.role === 'user' ? { ...row, text: stripTaskBoardInput(row.text) } : row).filter(row => row.text)
      return { available: true, timeline, history_window: { count: timeline.length, truncated } }
    } finally { this.replay = undefined }
  }
  async forkHistory(threadId, boundary, signal) {
    await this.initialize(signal)
    const capabilities = this.info.agentCapabilities
    if (!capabilities?.loadSession || !capabilities.sessionCapabilities?.fork) return
    const { previousText, targetText } = boundary
    let row, previous, found, matches = 0
    const settle = () => {
      if (row?.role === 'user' && row.text) {
        row.text = stripTaskBoardInput(row.text)
        if (!row.text) { row = undefined; return }
      }
      if (row?.role === 'user' && row.text === targetText && previous?.role === 'agent' && previous.text === previousText) {
        found = previous.id
        matches++
      }
      previous = row
      row = undefined
    }
    this.replay = { threadId, add: update => {
      const role = update.sessionUpdate === 'user_message_chunk' ? 'user' : update.sessionUpdate === 'agent_message_chunk' ? 'agent' : undefined
      if (!role) {
        if (['tool_call', 'tool_call_update', 'plan'].includes(update.sessionUpdate)) { settle(); previous = undefined }
        return
      }
      const id = update.messageId
      if (!id) { settle(); previous = undefined; return }
      if (id !== row?.id || role !== row.role) { settle(); row = { id, role, text: '' } }
      const limit = role === 'user' ? targetText.length + taskBoardReplayAllowance : previousText.length
      if (update.content?.type !== 'text' || row.text === null || row.text.length + update.content.text.length > limit) row.text = null
      else row.text += update.content.text
    } }
    try {
      await this.request('session/load', { sessionId: threadId, cwd: this.cwd, mcpServers: await this.resolveMcpServers(signal) }, signal)
      settle()
      if (matches !== 1 || !found) return
      // The pinned Claude adapter resolves this ACP message ID to an
      // inclusive native checkpoint. Generic ACP fork copies the entire log.
      const { sessionId } = await this.request('session/fork', { sessionId: threadId, cwd: this.cwd, mcpServers: await this.resolveMcpServers(signal),
        _meta: { jetbrains: { air: { fork: { version: 1, messageId: found } } } } }, signal)
      if (typeof sessionId === 'string' && sessionId && sessionId !== threadId) return sessionId
    } catch (error) {
      if (error.name === 'TimeoutError') throw error
      signal?.throwIfAborted()
      if (this.rpc.closed) throw error
    } finally { this.replay = undefined }
  }
  async forkBranch(sourceThreadId, { claudeBoundary, canUseLatest = false } = {}, tools = [], signal = this.lifetime.signal) {
    if (!sourceThreadId) return undefined
    signal.throwIfAborted()
    await this.initialize(signal)
    const capabilities = this.info.agentCapabilities
    if (!capabilities?.sessionCapabilities?.fork) return undefined
    let forkMeta
    if (!canUseLatest) {
      if (!claudeBoundary?.lastAssistantText || !capabilities.loadSession) return undefined
      const { lastAssistantText, nextUserText, occurrence = 1, fingerprint } = claudeBoundary
      const maxLen = Math.max(lastAssistantText.length, nextUserText?.length ?? 0)
      const entries = []
      let row
      const settle = () => {
        if (row?.role === 'user' && row.text) {
          row.text = stripTaskBoardInput(row.text)
          if (!row.text) { row = undefined; return }
        }
        if (row) entries.push(row)
        row = undefined
      }
      this.replay = { threadId: sourceThreadId, add: update => {
        const role = update.sessionUpdate === 'user_message_chunk' ? 'user' : update.sessionUpdate === 'agent_message_chunk' ? 'agent' : undefined
        if (!role) {
          if (['tool_call', 'tool_call_update', 'plan'].includes(update.sessionUpdate)) { settle(); entries.push({ role: 'tool' }) }
          return
        }
        const id = update.messageId
        if (!id) { settle(); entries.push({ role: 'unknown' }); return }
        if (id !== row?.id || role !== row.role) { settle(); row = { id, role, text: '' } }
        const limit = role === 'user' ? maxLen + taskBoardReplayAllowance : maxLen
        if (update.content?.type !== 'text' || row.text === null || row.text.length + update.content.text.length > limit) row.text = null
        else row.text += update.content.text
      } }
      try {
        await this.request('session/load', { sessionId: sourceThreadId, cwd: this.cwd, mcpServers: await this.resolveMcpServers(signal) }, signal)
        settle()
      } catch (error) {
        if (error.name === 'TimeoutError') throw error
        signal?.throwIfAborted()
        if (this.rpc.closed) throw error
        return undefined
      } finally { this.replay = undefined }
      let found
      if (nextUserText) {
        const paired = []
        for (let i = 0; i < entries.length - 1; i++) {
          if (entries[i].role === 'agent' && entries[i].text === lastAssistantText && entries[i + 1].role === 'user' && entries[i + 1].text === nextUserText) {
            paired.push(entries[i].id)
          }
        }
        if (paired.length === 1) found = paired[0]
      }
      if (!found) {
        const matching = entries.filter(entry => entry.role === 'agent' && entry.text === lastAssistantText)
        if (occurrence >= 1 && matching.length >= occurrence) found = matching[occurrence - 1].id
      }
      if (!found) return undefined
      forkMeta = {
        jetbrains: {
          air: {
            fork: {
              version: 1,
              messageId: found,
              ...(fingerprint ? { messageFingerprint: fingerprint } : {}),
              ...(occurrence ? { messageOccurrence: occurrence } : {}),
            },
          },
        },
      }
    }
    let mcpServers = await this.resolveMcpServers(signal)
    if (tools.length) {
      this.proxy = await createToolProxy(tools, async (name, args) => {
        if (!this.active) throw new Error('Agent tools require an active conversation turn')
        return this.handlers.tool({ threadId: this.threadId, turnId: this.active.turnId, callId: randomUUID(), tool: name, arguments: args }, this.active.promptSignal ?? this.active.signal)
      }, { backend: this.profile.type })
      mcpServers = [
        ...mcpServers.filter(server => server.name !== 'kode' && !server.name?.startsWith('kode-pa-')),
        this.proxy.definition,
      ]
    }
    const claudeMeta = typeof this.profile.autoCompactEnabled === 'boolean'
      ? { claudeCode: { options: { settings: { autoCompactEnabled: this.profile.autoCompactEnabled } } } }
      : {}
    const meta = { ...claudeMeta, ...(forkMeta ?? {}) }
    this.opening = true
    try {
      const result = await this.request('session/fork', {
        sessionId: sourceThreadId,
        cwd: this.cwd,
        mcpServers,
        ...(Object.keys(meta).length ? { _meta: meta } : {}),
      }, signal)
      const forkedId = result?.sessionId
      if (typeof forkedId !== 'string' || !forkedId || forkedId === sourceThreadId) {
        this.setupUpdates.length = 0
        await this.proxy?.close(); this.proxy = undefined
        return undefined
      }
      if (result.modes || result.configOptions || result.models) {
        this.tools = tools
        this.threadId = forkedId
        this.state = result
        for (const update of this.setupUpdates.splice(0)) this.update(update)
        return { sessionId: forkedId, opened: true }
      }
      this.setupUpdates.length = 0
      await this.proxy?.close(); this.proxy = undefined
      return { sessionId: forkedId, opened: false }
    } catch (error) {
      this.setupUpdates.length = 0
      await this.proxy?.close(); this.proxy = undefined
      if (error.name === 'TimeoutError') throw error
      signal?.throwIfAborted()
      if (this.rpc.closed) throw error
      return undefined
    } finally { this.opening = false }
  }
  async open(binding, tools, signal = this.lifetime.signal) {
    signal.throwIfAborted()
    await this.initialize(signal)
    this.tools = tools
    let mcpServers = await this.resolveMcpServers(signal)
    if (tools.length) {
      this.proxy = await createToolProxy(tools, async (name, args) => {
        if (!this.active) throw new Error('Agent tools require an active conversation turn')
        return this.handlers.tool({ threadId: this.threadId, turnId: this.active.turnId, callId: randomUUID(), tool: name, arguments: args }, this.active.promptSignal ?? this.active.signal)
      }, { backend: this.profile.type })
      mcpServers = [
        ...mcpServers.filter(server => server.name !== 'kode' && !server.name?.startsWith('kode-pa-')),
        this.proxy.definition,
      ]
    }
    this.opening = true
    const settings = typeof this.profile.autoCompactEnabled === 'boolean' ? { _meta: { claudeCode: { options: { settings: { autoCompactEnabled: this.profile.autoCompactEnabled } } } } } : {}
    try { if (binding.threadId) {
      const resume = this.info.agentCapabilities?.sessionCapabilities?.resume
      if (!this.info.agentCapabilities?.loadSession && !resume) throw new Error('This ACP Agent cannot restore saved conversations; it will not silently start a new one')
      this.threadId = binding.threadId
      if (this.profile.type === 'cursor' && !isGrokExecutable(this.profile.executable, this.profile.env)) await ensureCursorAcpSession(this.threadId, this.cwd, { ...process.env, ...this.profile.env })
      const params = { sessionId: this.threadId, cwd: this.cwd, mcpServers, ...settings }
      try {
        this.state = await this.request(resume ? 'session/resume' : 'session/load', params, signal) ?? {}
      } catch (error) {
        // Antigravity can reject lightweight resume and explicitly request full replay.
        if (!resume || !this.info.agentCapabilities.loadSession || this.profile.type !== 'antigravity'
          || !/Failed to read session .*load it with session\/load/i.test(error.message)) throw error
        signal.throwIfAborted()
        this.setupUpdates.length = 0
        this.state = await this.request('session/load', params, signal) ?? {}
      }
    } else {
      this.state = await this.request('session/new', { cwd: this.cwd, mcpServers, ...settings }, signal)
      this.threadId = this.state.sessionId
    } } finally { this.opening = false }
    if (!this.threadId) throw new Error('ACP Agent returned no session ID')
    for (const update of this.setupUpdates.splice(0)) this.update(update)
    return this.threadId
  }
  async rename(title, signal) {
    if (!this.threadId) throw new Error('Native session is not ready for renaming')
    await this.request('_session/rename', { sessionId: this.threadId, title }, signal)
  }
  async listModels(signal, { model, modelHint } = {}) {
    const requestedModel = modelHint ?? model
    const cursor = this.profile.type === 'cursor'
    let cursorModels
    if (cursor) {
      await this.initialize(signal)
      try {
        const result = await this.request('cursor/list_available_models', {}, signal)
        cursorModels = result?.models
        if (!Array.isArray(cursorModels) || !cursorModels.length || !cursorModels.every(row => typeof row?.value === 'string' && row.value && Array.isArray(row.configOptions))) {
          throw new Error('Invalid cursor/list_available_models response')
        }
      } catch (error) {
        if (error.code !== -32601 || this.rpc.closed) throw error
        signal?.throwIfAborted()
        this.lifetime.signal.throwIfAborted()
      }
    }
    if (!cursorModels) {
      if (!this.threadId) {
        // Legacy Cursor needs a temporary session. Only retire the returned ID
        // if it wasn't already present; never sweep concurrent conversations.
        const root = cursor && !isGrokExecutable(this.profile.executable, this.profile.env) && join(cursorConfigDir({ ...process.env, ...this.profile.env }), 'acp-sessions')
        const existing = root && await readdir(root).catch(error => error.code === 'ENOENT' ? [] : null)
        await this.open({}, [], signal)
        if (existing && /^[\w-]+$/.test(this.threadId) && !existing.includes(this.threadId)) {
          this.probeDirectory = join(root, this.threadId)
        }
      }
      await this.waitForCommands(signal)
    }
    const inputModalities = this.info.agentCapabilities?.promptCapabilities?.image || this.profile.type === 'claude' ? ['text', 'image'] : ['text']
    const currentModel = () => modelOption(this.state)?.currentValue ?? this.state?.models?.currentModelId
    if (cursorModels?.length) {
      const current = currentModel() ?? this.profile.defaultModel
      const currentId = cursorModelVariant(current)?.model ?? current ?? cursorModels.find(row => row.isDefault)?.value ?? cursorModels[0].value
      return cursorModels.map(row => ({ id: row.value, model: row.value, displayName: row.name ?? row.value, isDefault: row.value === currentId, inputModalities, controlsProbed: true, ...modelCapabilities(row, true) }))
    }
    const sessionModels = () => {
      const option = modelOption(this.state)
      return option ? flattenOptions(option.options).map(row => ({ id: row.value, displayName: row.name }))
        : (this.state.models?.availableModels ?? []).map(row => ({ id: row.modelId, displayName: row.name }))
    }
    const defaultModel = currentModel()
    if (requestedModel && requestedModel !== 'default' && requestedModel !== defaultModel) {
      const requested = cursor ? resolveModelIntent(sessionModels(), requestedModel, { cursor }).model : requestedModel
      await this.selectModel(requested, signal)
    }
    const current = currentModel(), listed = sessionModels()
    const defaultId = modelHint !== undefined && listed.some(row => row.id === defaultModel && row.id !== 'default') ? defaultModel : current
    return listed.map(row => ({
      ...row, model: row.id, isDefault: row.id === defaultId, inputModalities, controlsProbed: row.id === current,
      ...(row.id === current ? { ...modelCapabilities(this.state, cursor), ...(requestedModel && row.id !== requestedModel ? { aliases: [requestedModel] } : {}) } : {}),
    }))
  }
  async waitForCommands(signal = this.lifetime.signal) {
    // Claude sends its authoritative commands after the setup response.
    let timer
    try { await abortable(Promise.race([this.commandsReady.promise, new Promise(resolve => { timer = setTimeout(resolve, 1500) })]), signal ?? this.lifetime.signal) }
    finally { clearTimeout(timer) }
  }
  async configure(model, signal, effort, fast, modelConfig) {
    const policy = this.handlers.policy?.() ?? { mode: 'read-only' }
    if (this.profile.fixedPolicy && (policy.mode !== this.profile.fixedPolicy.mode || (this.handlers.approvalPolicy?.() ?? 'ask') !== this.profile.fixedPolicy.approval)) throw new Error('此 dsh ACP 版本不支持运行中修改权限，请新建会话应用新的权限。')
    const available = this.state.modes?.availableModes ?? []
    const preferred = policy.mode === 'read-only' ? ['plan', 'ask', 'read-only'] : policy.mode==='danger-full-access'?['bypassPermissions','fullAccess','yolo','auto','default','agent','code']:['acceptEdits','accept-edits','default','agent','code']
    const requestedMode = this.handlers.mode?.()
    const mode = requestedMode && modeAllowed(requestedMode, policy.mode) ? available.find(mode => mode.id === requestedMode) : preferred.map(id => available.find(m => m.id === id)).find(Boolean)
    if (policy.mode === 'read-only' && !mode && !this.profile.policyManagedByHost) throw new Error('This ACP Agent advertises no read-only mode; choose an Agent with one or explicitly change the session file policy')
    if (mode && this.state.modes.currentModeId !== mode.id) {
      await this.request('session/set_mode', { sessionId: this.threadId, modeId: mode.id }, signal)
      this.state.modes.currentModeId = mode.id
    }
    let legacy
    if (this.profile.type === 'cursor') {
      const variant = cursorModelVariant(model)
      const option = modelOption(this.state)
      const models = option ? flattenOptions(option.options).map(row => row.value) : this.state.models?.availableModels?.map(row => row.modelId)
      if (variant && models?.includes(variant.model) && !models.includes(model)) {
        legacy = variant
        model = variant.model
      }
    }
    const requestedModel = await this.selectModel(model, signal)
    this.assertModelApplied(requestedModel)
    const setConfig = async (option, value) => {
      const result = await this.request('session/set_config_option', { sessionId: this.threadId, configId: option.id, value }, signal)
      if (result.configOptions) this.state.configOptions = result.configOptions
      else option.currentValue = value
    }
    const getOption = id => this.state.configOptions?.find(option => option.id === id && isModelConfigOption(option))
    const inherited = Object.entries(legacy?.modelConfig ?? {}).filter(([id, value]) => optionAllows(getOption(id), value))
    for (const [id, value] of Object.entries({ ...Object.fromEntries(inherited), ...modelConfig })) {
      const option = getOption(id)
      if (!optionAllows(option, value)) throw new Error(`当前 Agent 未公布参数 ${id} 的值，请刷新模型列表。`)
      if (option.currentValue !== value) await setConfig(option, value)
    }
    const thought = effortOption(this.state)
    const legacyEffort = legacy?.parameters[thought?.id] ?? legacy?.reasoningEffort
    // Selecting the model can replace the entire config. Trust the live
    // options over a stale catalog, retaining the advertised default on miss.
    if (!optionAllows(thought, effort)) {
      effort = optionAllows(thought, legacyEffort) ? legacyEffort : undefined
    }
    if (effort) {
      if (this.profile.type !== 'cursor' || thought.currentValue !== effort) await setConfig(thought, effort)
    }
    if (fast === undefined && legacy && fastOption(this.state)) fast = legacy.fast
    if (fast !== undefined) {
      const option = fastOption(this.state), value = option && requestedFastValue(option, fast)
      if (!option || value === undefined) throw new Error('当前 Agent 未公布此 Fast 模式，请刷新模型列表。')
      if (fastValue(option.currentValue) !== fast) await setConfig(option, value)
    }
  }
  /** Apply one advertised model and return the id that must be reported back. */
  async selectModel(model, signal) {
    if (model && model !== 'default') {
      const option = modelOption(this.state)
      if (option) {
        // Claude's bridge resolves native aliases, including provider models and context suffixes.
        const claudeAlias = this.profile.type === 'claude' && !optionAllows(option, model) && model !== option.currentValue
        if (this.profile.type !== 'claude' && model !== option.currentValue) model = resolveAdvertisedModel(flattenOptions(option.options), model)
        if (this.profile.type === 'cursor' && model === option.currentValue) return model
        const result = await this.request('session/set_config_option', { sessionId: this.threadId, configId: option.id, value: model }, signal)
        if (result.configOptions) this.state.configOptions = result.configOptions
        else option.currentValue = model
        if (claudeAlias) {
          const updated = modelOption(this.state), applied = updated?.currentValue
          if (applied && optionAllows(updated, applied)) return applied
        }
      } else if (this.state.models?.availableModels?.length) {
        model = resolveAdvertisedModel(this.state.models.availableModels, model)
        await this.request('session/set_model', { sessionId: this.threadId, modelId: model }, signal)
        this.state.models.currentModelId = model
      } else throw new Error('This ACP Agent does not advertise model selection')
    }
    return model
  }
  /** An Agent that echoes its config options must report the route it was just
   *  asked to run. One that accepts the switch and then reports another model
   *  would answer with that model while the picker shows the requested one, so
   *  the turn stops here, before any prompt is sent. */
  assertModelApplied(requested) {
    if (!requested || requested === 'default') return
    const applied = modelOption(this.state)?.currentValue ?? this.state.models?.currentModelId
    if (applied && applied !== requested) throw new Error(`Agent reported model "${applied}" after being asked to switch to "${requested}". The turn was not sent; reselect the model or refresh the model list.`)
  }
  observeSubagent(update) {
    if (typeof update.id !== 'string' || !update.id || update.id.length > 512) return
    if (update.member) this.members.set(update.member, update.id)
    this.children.set(update.id, { ...this.children.get(update.id), ...update })
    this.handlers.subagent?.({ ...update, replay: this.opening === true })
  }
  childContent(id, update) {
    if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') this.observeSubagent({ id, delta: update.content.text })
    if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate) && update.title) this.observeSubagent({ id, delta: '\n' + update.title + '\n' })
  }
  rememberCancelledTools(tools) {
    if (!tools) return
    for (const id of tools.keys()) this.cancelledTools.add(id)
    while (this.cancelledTools.size > 4096) this.cancelledTools.delete(this.cancelledTools.values().next().value)
  }
  update({ sessionId, update }) {
    if (this.replay?.threadId === sessionId) { this.replay.add(update); return }
    if (sessionId !== this.threadId && this.children.has(sessionId)) { this.childContent(sessionId, update); return }

    const metadata = ['available_commands_update', 'config_option_update', 'current_mode_update'].includes(update.sessionUpdate)
    if (!this.state && this.opening && metadata && this.setupUpdates.length < 32) { this.setupUpdates.push({ sessionId, update }); return }
    if (sessionId !== this.threadId) return
    if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate) && this.cancelledTools.has(update.toolCallId)) return
    const member = update._meta?.['codebuddy.ai/memberEvent']
    if (typeof member === 'string') {
      const id = this.members.get(member) ?? `member:${member}`
      if (!this.children.has(id)) this.observeSubagent({ id, member, name: member })
      this.childContent(id, update)
      return
    }
    for (const child of [...acpSubagents(update), ...acpTaskSubagents(update, this.taskCalls ??= new Set())]) this.observeSubagent(child)
    if (update.sessionUpdate === 'session_info_update' && update.title) this.handlers.title?.(update.title)
    if (update.sessionUpdate === 'available_commands_update') { this.commands = update.availableCommands ?? []; this.commandsReady.resolve(); this.handlers.commands?.(this.commands) }
    if (update.sessionUpdate === 'config_option_update' && this.state) this.state.configOptions = update.configOptions
    if (update.sessionUpdate === 'current_mode_update' && this.state?.modes) this.state.modes.currentModeId = update.currentModeId
    if (!this.active || this.active.done || this.opening) return // replay is owned by the persisted dsh log
    const active = this.active, base = { threadId: this.threadId, turnId: active.turnId }
    if (update.sessionUpdate === 'compaction_update' && update.status === 'completed')
      active.push({ method: 'thread/compacted', params: base })
    if (update.sessionUpdate === 'usage_update') active.push({ method: 'session/update', params: { ...base, update } })
    if (update.sessionUpdate === 'agent_thought_chunk' && update.content?.type === 'text') active.push({ method: 'item/reasoning/summaryTextDelta', params: { ...base, itemId: 'reasoning', delta: update.content.text } })
    if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') active.push({ method: 'item/agentMessage/delta', params: { ...base, itemId: 'answer', delta: update.content.text } })
    if (['tool_call', 'tool_call_update'].includes(update.sessionUpdate)) {
      const old = active.tools.get(update.toolCallId) ?? { id: update.toolCallId, type: 'commandExecution' }
      const item = acpToolItem(old, update)
      active.tools.set(update.toolCallId, item)
      if (!old.started) { item.started = true; active.push({ method: 'item/started', params: { ...base, item } }) }
      if (old.started && item.type === 'commandExecution' && item.status === 'in_progress'
          && item.aggregatedOutput && item.aggregatedOutput !== old.aggregatedOutput) {
        active.push({ method: 'item/commandExecution/outputDelta', params: { ...base, itemId: item.id, delta: item.aggregatedOutput } })
      }
      if (['completed', 'failed'].includes(item.status)) { active.push({ method: 'item/completed', params: { ...base, item } }); active.tools.delete(update.toolCallId) }
    }
  }
  async permission(params, requestSignal) {
    if (!this.active || params.sessionId !== this.threadId && !this.children.has(params.sessionId)) return { outcome: { outcome: 'cancelled' } }
    const call = params.toolCall
    const raw = call.rawInput
    const qualified = [call.tool, call.name, raw?.ToolName, raw?.tool, call.title]
      .find(value => typeof value === 'string' && /^mcp__kode__[a-z0-9_]+$/.test(value))
    const server = call.server ?? raw?.ServerName ?? raw?.server
    const name = qualified?.slice('mcp__kode__'.length) ??
      (server === 'kode' ? /^MCP Tool ([a-z0-9_]+)$/.exec(call.title)?.[1] : undefined)
    const safe = name && /^(?:kode_sessions_(?:list|read|message_read|send)|kode_progress_snapshot|kode_worktrees_list|bot_tasks_list|bot_task_update|bot_ask_decision|bot_workspaces_propose|bot_plan_propose|memory_[a-z0-9_]+)$/.test(name)
    if (safe && (!server || server === 'kode') && call.kind !== 'edit'
        && !raw?.command && !raw?.cmd && this.proxy?.definition.name === 'kode'
        && this.tools?.some(tool => tool.name === name)) {
      const option = params.options.find(option => option.kind === 'allow_once')
      if (option) return { outcome: { outcome: 'selected', optionId: option.optionId } }
    }
    const request = { threadId: this.threadId, turnId: this.active.turnId, itemId: params.toolCall.toolCallId, reason: params.toolCall.title ?? 'ACP Agent requests permission', command: JSON.stringify(params.toolCall.rawInput ?? {}) }
    const turnSignal = this.active.promptSignal ?? this.active.signal
    const signal = requestSignal ? AbortSignal.any([requestSignal, turnSignal]) : turnSignal
    const allowed = await this.handlers.approve?.(params.toolCall.kind === 'edit' ? 'item/fileChange/requestApproval' : 'item/commandExecution/requestApproval', request, signal)
    const option = params.options.find(o => o.kind === (allowed ? 'allow_once' : 'reject_once'))
    return { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } }
  }
  async extension({ method, params, signal: requestSignal }) {
    if (!this.active) throw new Error('ACP interaction has no active turn')
    const turnSignal = this.active.promptSignal ?? this.active.signal
    const signal = requestSignal ? AbortSignal.any([requestSignal, turnSignal]) : turnSignal
    if (method === 'cursor/create_plan') {
      const allowed = await this.handlers.approve?.(method, { threadId: this.threadId, turnId: this.active.turnId, itemId: params.toolCallId, reason: params.plan }, signal)
      return { outcome: { outcome: allowed ? 'accepted' : 'rejected' } }
    }
    if (method === 'cursor/ask_question') {
      const result = await this.handlers.question?.({ structured: true, questions: params.questions.map(q => ({ id: q.id, question: q.prompt, ...(q.allowMultiple ? { multiSelect: true } : {}), options: q.options.map(o => ({ label: o.label })) })) }, signal)
      if (!result) return { outcome: { outcome: 'cancelled' } }
      const answers = params.questions.map(q => {
        const answer = result.answers[q.id]
        const selected = answer?.selected ?? answer?.answers ?? []
        const selectedOptionIds = q.options.filter(o => selected.includes(o.label)).map(o => o.id)
        const freeformText = answer?.custom ?? selected.filter(text => !q.options.some(o => o.label === text)).join('\n')
        // Older Cursor ACP adapters forward only selectedOptionIds.
        if (freeformText) selectedOptionIds.push(freeformText)
        return { questionId: q.id, selectedOptionIds, ...(freeformText ? { freeformText } : {}) }
      })
      return { outcome: { outcome: 'answered', answers } }
    }
    throw new Error(`Unsupported ACP interaction: ${method}`)
  }
  supportsSteering() { return this.info?._meta?.steering?.supported === true || ['claude', 'cursor', 'codebuddy', 'antigravity'].includes(this.profile.type) }
  canSteer() { return Boolean(this.supportsSteering() && this.active?.ready && !this.active.done && !this.active.restarting && !this.rpc.closed) }
  validateInput(input) {
    if (input.some(part => part.type === 'image') && !this.info.agentCapabilities?.promptCapabilities?.image && this.profile.type !== 'claude') throw Object.assign(new Error('此 Agent 未声明支持图片输入，请选择支持图片的 Agent。'), { rpcRejected: true })
  }
  startPrompt(active, input) {
    const prompt = {}
    active.prompt = prompt
    active.promptAbort = new AbortController()
    active.promptSignal = AbortSignal.any([active.signal, active.promptAbort.signal])
    active.promptTask = this.request('session/prompt', { sessionId: this.threadId, prompt: input }, active.signal, 0)
    active.ready = true
    const task = active.promptTask.then(result => {
      if (active.restarting || active.prompt !== prompt) return
      if (result.stopReason === 'cancelled') active.end(new AcpTurnCancelledError())
      else if (result.stopReason !== 'end_turn') active.end(new Error(`ACP turn stopped: ${result.stopReason}`))
      else active.end()
    }, error => { if (!active.restarting && active.prompt === prompt) active.end(error) })
    this.requests.add(task); void task.finally(() => this.requests.delete(task))
  }
  async reconnectThread(active, signal) {
    const connection = this.connection
    const agentProcess = this.process
    const proxy = this.proxy
    const launchRoot = this.launchRoot
    try { connection?.close() } catch {}
    await Promise.allSettled([agentProcess?.close(), proxy?.close()])
    if (launchRoot) await rm(launchRoot, { recursive: true, force: true })

    this.lifetime = new AbortController()
    this.rpc = { closed: false }
    this.requests = new Set()
    this.initialized = undefined
    this.info = undefined
    this.state = undefined
    this.commands = []
    this.setupUpdates = []
    this.commandsReady = Promise.withResolvers()
    this.resolvedMcpServersTask = undefined
    this.proxy = undefined
    this.process = undefined
    this.launchRoot = undefined
    this.connection = undefined
    this.opening = false

    const threadId = this.threadId
    await this.open({ threadId }, this.tools ?? [], signal)
    const rebound = AbortSignal.any([active.turnSignal, this.lifetime.signal])
    active.rebind(rebound)
    rebound.throwIfAborted()
  }
  async steer(input, signal = this.lifetime.signal) {
    if (!this.canSteer()) throw Object.assign(new Error('当前原生轮次已结束。'), { rpcRejected: true })
    this.validateInput(input)
    const active = this.active
    if (this.info?._meta?.steering?.supported === true) {
      let result
      try {
        result = await this.request('_session/steering', { sessionId: this.threadId, prompt: input, _meta: { steering: { idleBehavior: 'promptRequired' } } }, signal)
      } catch (error) {
        // Protocol errors reject admission; transport failures remain uncertain.
        if (typeof error.code === 'number' && [-32601, -32602, -32600].includes(error.code)) error.rpcRejected = true
        throw error
      }
      if (result?.outcome === 'promptRequired') throw Object.assign(new Error('原生轮次已结束，输入将排队发送。'), { rpcRejected: true })
      if (result?.outcome !== 'injected') throw new Error(`ACP steering outcome is uncertain: ${result?.outcome}`)
      return { turnId: active.turnId }
    }
    // ACP v1 has no standard injection request. Stop the owning prompt, wait for
    // its terminal response, then continue in the same native session.
    active.restarting = true; active.ready = false
    try {
      // Quarantine pending tools before the cancel request can race their updates.
      this.rememberCancelledTools(active.tools)
      active.promptAbort.abort(new Error('ACP prompt interrupted by new input'))
      await this.connection.agent.notify('session/cancel', { sessionId: this.threadId })
      await abortable(active.promptTask, AbortSignal.any([active.signal, signal, AbortSignal.timeout(30_000)]))
      active.signal.throwIfAborted(); signal.throwIfAborted()
      // CodeBuddy reuses the cancelled prompt's terminal response for the next
      // prompt in the same process, so reconnect and resume the native thread.
      if (this.profile.type === 'codebuddy') await this.reconnectThread(active, signal)
      const base = { threadId: this.threadId, turnId: active.turnId }
      this.rememberCancelledTools(active.tools)
      for (const item of active.tools.values()) active.push({ method: 'item/completed', params: { ...base, item: { ...item, status: 'failed', aggregatedOutput: 'Operation interrupted by new input; its outcome may be uncertain.' } } })
      active.tools.clear()
      active.push({ method: 'item/completed', params: { ...base, item: { id: 'answer', type: 'agentMessage' } } })
      active.turnId = randomUUID()
      active.restarting = false
      this.startPrompt(active, input)
      active.push({ method: 'turn/started', params: { threadId: this.threadId, turn: { id: active.turnId } } })
      return { turnId: active.turnId }
    } catch (error) {
      if (error.name === 'TimeoutError') this.timedOut = true
      active.end(error)
      throw error
    }
    finally { active.restarting = false }
  }
  async *turn(input, { model, signal = this.lifetime.signal, command, effort, fast, modelConfig } = {}) {
    if (this.active) throw new Error('ACP conversation already has an active turn')
    this.probeDirectory = undefined
    const fused = AbortSignal.any([signal, this.lifetime.signal]), queue = []
    const active = { turnId: randomUUID(), turnSignal: signal, signal: fused, tools: new Map(), done: false, error: undefined,
      push: event => { if (queue.length >= 4096) { active.end(new Error('ACP update queue overflow')); return } queue.push(event); active.wake?.(); active.wake = undefined },
      end: error => {
        if (error) this.rememberCancelledTools(active.tools)
        active.done = true; active.error ??= error; active.wake?.(); active.wake = undefined
      },
    }
    this.active = active
    let completed = false
    let abortSignal = fused
    const abort = () => {
      if (active.restarting) return
      void this.connection?.agent.notify('session/cancel', { sessionId: this.threadId }).catch(() => {})
      active.end(active.signal.reason ?? new Error('ACP turn cancelled'))
    }
    active.rebind = next => {
      abortSignal.removeEventListener('abort', abort)
      abortSignal = next
      active.signal = next
      next.addEventListener('abort', abort, { once: true })
    }
    active.rebind(fused)
    try {
      this.validateInput(input)
      const selected = model === 'default' ? this.profile.defaultModel : model
      // A failed Antigravity model fetch can leave a valid thread with only modes.
      // Retry the handshake once, before sending any prompt. Never switch to a default.
      const missingModels = () => !modelOption(this.state) && !this.state.models?.availableModels?.length
      if (this.profile.type === 'antigravity' && selected && selected !== 'default' && missingModels()
        && (this.info.agentCapabilities?.loadSession || this.info.agentCapabilities?.sessionCapabilities?.resume)) {
        fused.throwIfAborted()
        active.restarting = true
        try { await this.reconnectThread(active, fused) }
        finally { active.restarting = false }
        if (missingModels()) throw new Error('Antigravity 重连后仍未返回模型列表，请检查网络和登录状态后重试。本轮尚未发送。')
      }
      await this.configure(selected, active.signal, effort, fast, modelConfig)
      if (command) await this.waitForCommands(active.signal)
      if (command && !this.commands.some(row => row.name === command.name)) throw new Error(`此 Agent 未公布 /${command.name}，请使用 /help 查看可用命令。`)
      this.startPrompt(active, input)
      yield { method: 'turn/started', params: { threadId: this.threadId, turn: { id: active.turnId } } }
      while (!active.done || queue.length) {
        if (!queue.length && !active.done) await new Promise(resolve => { active.wake = resolve })
        if (active.error) throw active.error
        if (queue.length) yield queue.shift()
      }
      if (active.error) throw active.error
      completed = true
      yield { method: 'turn/completed', params: { threadId: this.threadId, turn: { id: active.turnId, status: 'completed' } } }
    } finally {
      abortSignal.removeEventListener('abort', abort)
      if (this.profile.type === 'cursor' && !isGrokExecutable(this.profile.executable, this.profile.env) && this.threadId) {
        await ensureCursorCliChat(this.threadId, this.cwd, { ...process.env, ...this.profile.env }).catch(() => {})
      }
      if (!completed) await this.close()
      this.active = undefined
    }
  }
  async close() {
    this.lifetime.abort(new Error('ACP session closed')); this.rpc.closed = true
    const lazyRevoke = this.lazyBrokerRevoke
    const lazyGrantIds = this.lazyBrokerGrantIds ?? []
    this.lazyBrokerRevoke = undefined
    this.lazyBrokerGrantIds = undefined
    this.resolvedMcpServersTask = undefined
    const revokeTasks = [
      lazyRevoke?.(),
      this.profile?.revokeBrokerMcpGrants?.(),
      this.handlers?.revokeMcpGrants?.([...(this.profile?.brokerGrantIds ?? []), ...lazyGrantIds]),
    ].filter(Boolean)
    if (revokeTasks.length) {
      void Promise.allSettled(revokeTasks.map(task => Promise.resolve(task))).catch(() => {})
    }
    await this.initialized?.catch(() => {})
    this.connection?.close()
    await this.process?.close(this.timedOut ? 250 : undefined)
    if (this.probeDirectory) {
      const directory = this.probeDirectory
      this.probeDirectory = undefined
      await rm(directory, { recursive: true, force: true })
    }
    await Promise.allSettled([...this.requests])
    await this.proxy?.close(); this.proxy = undefined
    if (this.launchRoot) await rm(this.launchRoot, { recursive: true, force: true })
  }
}
