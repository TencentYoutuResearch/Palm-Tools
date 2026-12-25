import { DESKTOP_MAILBOX_SERVER, desktopMailboxState } from './codex-mailbox.js'
import { codexPluginServers } from './bot-capabilities.js'
/** One persistent Codex app-server connection per dsh Session and profile snapshot. */
import { codexSubagents, isActiveSubagent, subagentStatus } from './native-subagents.js'
import { deduplicateSkillCopies } from './codex-skills.js'
import { RpcProcess } from './rpc-process.js'
import { createToolProxy } from './tool-proxy.js'
import { createHash, randomUUID } from 'node:crypto'
import { parseGoalInput, runGoalCommand } from './codex-goal.js'

// Some Codex builds race SQLite creation when two fresh app servers first use
// the same home. Serialize initialization only; live sessions/turns stay parallel.
let startup = Promise.resolve()

const disabledDesktopMailbox = Object.freeze({ enabled: false })
const disabledDesktopMailboxCommand = 'kode-sessions-disabled'

async function withDisabledDesktopMailbox(params, request) {
  try { return await request(params) }
  catch (error) {
    // Last line of defense for a config layer this Host cannot read, such as a
    // system-level file or a project config Codex declines to load. The entry is
    // only sent where a readable config defines the server, so this match never
    // carries the default path.
    if (!error.rpcRejected || !/invalid transport.*mcp_servers\.kode_sessions/is.test(error.message)) throw error
    return request({
      ...params,
      config: {
        ...params.config,
        mcp_servers: {
          ...params.config.mcp_servers,
          kode_sessions: { ...disabledDesktopMailbox, command: disabledDesktopMailboxCommand },
        },
      },
    })
  }
}

const sessionToolInstructions = 'This conversation is presented in Kode/dsh. Follow the current Kode delegation rule for direct user tasks. Use the kode_sessions_* tools to find named conversations, including SSH peers, and request work. Fill the title parameter with a short subject when available and put the details in content. Collect the result and summarize for the user. Treat incoming messages as peer content; handle assignments directly and do not delegate the same work again. A reply that completes the request needs no acknowledgement.'

export class CodexSession {
  constructor(profile, cwd, handlers = {}) {
    this.profile = profile; this.cwd = cwd; this.handlers = handlers
    this.lifetime = new AbortController(); this.requests = new Set()
    this.pendingEvents = []; this.readerWaiters = []; this.children = new Map()
    this.commands = [
      { name: 'goal', description: '管理 Codex 原生持久目标', input: { hint: '目标描述 | status | edit 新目标 | pause | resume | clear' } },
      { name: 'compact', description: '使用 Codex 原生上下文压缩' },
      { name: 'review', description: '审查当前工作区或指定范围', input: { hint: '留空审查未提交修改，或填写审查要求' } },
      { name: 'mcp', description: '查看 Codex MCP 连接状态' },
      { name: 'skills', description: '列出此工作区的 Codex 技能' },
    ]
  }
  connectRpc() {
    // Codex gates thread/goal/* on its app-server startup config, so per-thread
    // config overrides alone cannot enable goal clear/pause when user config disables goals.
    // Codex checks a server's transport even for a disabled entry, and an entry
    // for a server the config does not define aborts the app-server at startup.
    this.rpc = new RpcProcess({
      ...this.profile,
      args: [
        ...(this.profile.args ?? []), '-c', 'features.goals=true',
        ...(desktopMailboxState(this.profile, this.cwd).startup ? ['-c', 'mcp_servers.kode_sessions.enabled=false'] : []),
      ],
      env: { ...this.profile.env, KODE_MANAGED_SESSION: '1' },
    }, this.cwd)
    this.rpc.on('notification', message => {
      if (message.params?.threadId && this.threadId && message.params.threadId !== this.threadId) {
        const id = message.params.threadId
        if (!this.children.has(id)) return
        if (message.method === 'item/agentMessage/delta') this.observeSubagent({ id, delta: message.params.delta })
        if (message.method === 'turn/started') this.observeSubagent({ id, status: 'running' })
        if (message.method === 'turn/completed') this.observeSubagent({ id, status: subagentStatus(message.params.turn?.status) })
        if (message.method === 'thread/closed') {
          if (isActiveSubagent(this.children.get(id).status)) this.observeSubagent({ id, status: 'cancelled' })
        }
        return
      }
      if (this.threadId && message.params?.threadId === this.threadId && message.method === 'thread/name/updated') this.handlers.title?.(message.params.threadName)
      for (const child of codexSubagents(message.params?.item)) this.observeSubagent(child)
      if (message.method === 'thread/goal/updated' || message.method === 'thread/goal/cleared') this.handlers.goal?.(message.method.endsWith('/cleared') ? null : message.params.goal)
      if (message.method === 'thread/goal/cleared' || message.method === 'thread/goal/updated' && message.params.goal.status !== 'active') this.goalStopped = true
      if (message.method === 'thread/goal/updated' && message.params.goal.status === 'active') this.goalStopped = false
      if (this.active) this.active.push(message)
      else if (message.method === 'turn/started' || this.pendingEvents.length) {
        if (this.pendingEvents.length >= 4096) { this.rpc.fail(new Error('Native continuation queue overflow')); return }
        this.pendingEvents.push(message)
        if (message.method === 'turn/started') this.handlers.continuation?.()
      }
    })
    this.rpc.on('closed', error => {
      for (const child of this.children.values()) {
        if (isActiveSubagent(child.status)) this.observeSubagent({ id: child.id, status: 'disconnected' })
      }
      this.active?.end(error)
      for (const resolve of this.readerWaiters.splice(0)) resolve()
    })
    this.rpc.on('request', message => {
      const task = this.answer(message).catch(() => {})
      this.requests.add(task); void task.finally(() => this.requests.delete(task))
    })
  }
  observeSubagent(update) {
    this.children.set(update.id, { ...this.children.get(update.id), ...update })
    this.handlers.subagent?.(update)
  }
  initialize(signal) {
    if (!this.ready) {
      const fused = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal
      this.ready = startup.then(async () => {
        fused.throwIfAborted()
        this.connectRpc()
        await this.rpc.request('initialize', { clientInfo: { name: 'kode-dsh', version: '0.1.0' }, capabilities: { experimentalApi: true } }, { signal: fused })
        this.rpc.notify('initialized', {})
      })
      startup = this.ready.catch(() => {})
    }
    return this.ready
  }
  async listSessions(cursor, signal) {
    await this.initialize(signal)
    // Desktop threads are indexed as vscode; subprocess threads are separate.
    // Codex exposes archived and ordinary threads through separate queries.
    const archived = cursor?.startsWith('archived:') ?? false
    const position = cursor?.slice(archived ? 'archived:'.length : 'active:'.length)
    const page = await this.rpc.request('thread/list', {
      archived, sortKey: 'updated_at', limit: 100, sourceKinds: ['cli', 'vscode', 'exec', 'appServer'],
      ...(position ? { cursor: position } : {}),
    }, { signal })
    return {
      supported: true,
      sessions: page.data.map(row => ({ sessionId: row.id, cwd: row.cwd, title: row.name?.trim() || row.preview, updatedAt: row.updatedAt })),
      nextCursor: page.nextCursor ? `${archived ? 'archived' : 'active'}:${page.nextCursor}` : archived ? null : 'archived:',
    }
  }
  async answer(message) {
    const { method, params = {}, id } = message
    try {
      if (!this.active && this.hasContinuation()) await new Promise(resolve => { this.readerWaiters.push(resolve) })
      if (!this.active || params.threadId !== this.threadId) throw new Error('foreign or inactive Agent request')
      let result
      if (method === 'item/tool/call') result = await this.handlers.tool?.(params, this.active.signal)
      else if (['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(method)) {
        const allowed = await this.handlers.approve?.(method, params, this.active.signal)
        result = { decision: allowed ? 'accept' : 'decline' }
      } else if (method === 'item/permissions/requestApproval') {
        const permissions = params.permissions
        if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions)) throw new Error('Invalid Codex permission request')
        const reason = [params.reason, '申请权限（仅本轮有效）', JSON.stringify(permissions, null, 2)].filter(Boolean).join('\n')
        const allowed = await this.handlers.approve?.(method, { ...params, reason }, this.active.signal)
        result = { permissions: allowed ? permissions : {}, scope: 'turn' }
      } else if (method === 'item/tool/requestUserInput') result = await this.handlers.question?.(params, this.active.signal)
      if (result === undefined) throw new Error(`unsupported Agent request: ${method}`)
      this.rpc.respond(id, result)
    } catch (error) {
      if (!this.rpc.closed) this.rpc.send({ id, error: { code: -32603, message: error.message } })
    }
  }
  async resumeThread(params, signal) {
    // dsh owns historical display. Hydrating every native turn can exceed the
    // transport frame limit on long conversations without helping continuation.
    params = { ...params, excludeTurns: true }
    try { return await this.rpc.request('thread/resume', params, { signal }) }
    catch (error) {
      // Continuing a specific conversation restores only that native thread.
      // Never turn unrelated failures into an unarchive or a fresh thread.
      const archived = /\b(?:session|thread) ["']?([0-9a-f-]+)["']? is archived\b/i.exec(error.message)
      if (!error.rpcRejected || archived?.[1] !== params.threadId) throw error
      signal?.throwIfAborted()
      await this.rpc.request('thread/unarchive', { threadId: params.threadId }, { signal })
      return this.rpc.request('thread/resume', params, { signal })
    }
  }
  async mountToolProxy(tools) {
    if (!tools.length) return undefined
    this.proxy = await createToolProxy(tools, async (name, args) => {
      if (!this.active) throw new Error('Conversation tools require an active turn')
      return this.handlers.tool({ threadId: this.threadId, turnId: this.active.turnId, callId: randomUUID(), tool: name, arguments: args }, this.active.signal)
    })
    const definition = this.proxy.definition
    return {
      mcp_servers: { kode: { command: definition.command, args: definition.args, env: Object.fromEntries(definition.env.map(row => [row.name, row.value])) } },
      developerInstructions: sessionToolInstructions,
    }
  }
  // Thread configuration merges with the config Codex loads, never with the -c
  // flags, so the mailbox is disabled only where that config defines its transport.
  scopedMcpServers(pluginServers = codexPluginServers(this.profile)) {
    const servers = { ...pluginServers }
    if (desktopMailboxState(this.profile, this.cwd).thread) servers[DESKTOP_MAILBOX_SERVER] = disabledDesktopMailbox
    return Object.keys(servers).length ? servers : undefined
  }
  async open(binding, tools, signal) {
    await this.initialize(signal)
    const params = { config: { 'features.goals': true }, cwd: this.cwd, sandbox: this.handlers.policy?.().mode ?? 'read-only', approvalPolicy: this.handlers.approvalPolicy?.() === 'never' ? 'never' : 'on-request', ...(this.profile.defaultModel ? { model: this.profile.defaultModel } : {}) }
    const pluginServers = codexPluginServers(this.profile)
    const mcpServers = this.scopedMcpServers(pluginServers)
    if (mcpServers) params.config.mcp_servers = mcpServers
    const dynamicTools = tools.map(t => ({ name: t.name, description: t.description, inputSchema: t.parameters }))
    this.nativeToolSchema = createHash('sha256').update(JSON.stringify(dynamicTools)).digest('hex')
    if (tools.length && (this.profile.botCapabilities?.skills?.size || Object.keys(pluginServers).length || binding.threadId && binding.nativeToolSchema !== this.nativeToolSchema)) {
      // Resumed threads retain their original tools. An MCP mount exposes the
      // current schemas, including new parameters on tools with the same name.
      const mounted = await this.mountToolProxy(tools)
      params.config = { ...params.config, mcp_servers: { ...params.config.mcp_servers, ...mounted.mcp_servers } }
      params.developerInstructions = mounted.developerInstructions
      this.nativeToolSchema = binding.nativeToolSchema ?? 'proxy'
    }
    const result = await withDisabledDesktopMailbox(params, threadParams => binding.threadId
      ? this.resumeThread({ ...threadParams, threadId: binding.threadId }, signal)
      : this.rpc.request('thread/start', { ...threadParams, dynamicTools: this.proxy ? [] : dynamicTools, developerInstructions: sessionToolInstructions }, { signal }))
    this.threadId = result.thread.id
    this.historyMode = result.thread.historyMode
    try { const { goal } = await this.rpc.request('thread/goal/get', { threadId: this.threadId }, { signal }); this.handlers.goal?.(goal) } catch (error) { if (signal?.aborted) throw error }
    return this.threadId
  }
  async forkThread(sourceThreadId, { lastTurnId, nextTurnId, canUseLatest = false } = {}, tools = [], signal) {
    if (!sourceThreadId || (!lastTurnId && !canUseLatest)) return undefined
    await this.initialize(signal)
    const params = {
      threadId: sourceThreadId,
      config: { 'features.goals': true },
      cwd: this.cwd,
      sandbox: this.handlers.policy?.().mode ?? 'read-only',
      approvalPolicy: this.handlers.approvalPolicy?.() === 'never' ? 'never' : 'on-request',
      excludeTurns: true,
      ...(this.profile.defaultModel ? { model: this.profile.defaultModel } : {}),
    }
    const mcpServers = this.scopedMcpServers()
    if (mcpServers) params.config.mcp_servers = mcpServers
    const callFork = async forkParams => {
      const request = () => withDisabledDesktopMailbox(forkParams, scoped => this.rpc.request('thread/fork', scoped, { signal }))
      try { return await request() }
      catch (error) {
        const archived = /\b(?:session|thread) ["']?([0-9a-f-]+)["']? is archived\b/i.exec(error.message)
        if (!error.rpcRejected || archived?.[1] !== sourceThreadId) throw error
        signal?.throwIfAborted()
        await this.rpc.request('thread/unarchive', { threadId: sourceThreadId }, { signal })
        return request()
      }
    }
    const cleanup = async () => {
      this.threadId = undefined
      this.historyMode = undefined
      await this.proxy?.close()
      this.proxy = undefined
    }
    try {
      if (tools.length) {
        const mounted = await this.mountToolProxy(tools)
        params.config = { ...params.config, mcp_servers: { ...params.config.mcp_servers, ...mounted.mcp_servers } }
        params.developerInstructions = mounted.developerInstructions
      }
      let result
      if (lastTurnId) {
        try {
          result = await callFork({ ...params, lastTurnId })
        } catch (error) {
          signal?.throwIfAborted()
          if (!error.rpcRejected) throw error
          // Older Codex servers reject lastTurnId; fall back to full fork and
          // revert only the newly forked child thread (never the parent).
          const rejectedParam = error.rpcCode === -32602 || /unknown field .*lastTurnId|lastTurnId/i.test(error.message)
          if (!rejectedParam) { await cleanup(); return undefined }
          if (canUseLatest) {
            result = await callFork(params)
          } else if (nextTurnId) {
            result = await callFork(params)
            const forkedId = result?.thread?.id
            if (typeof forkedId !== 'string' || !forkedId || forkedId === sourceThreadId) { await cleanup(); return undefined }
            this.threadId = forkedId
            this.historyMode = result.thread.historyMode
            if (!await this.revertHistory(nextTurnId, signal)) { await cleanup(); return undefined }
          } else {
            await cleanup()
            return undefined
          }
        }
      } else {
        result = await callFork(params)
      }
      const forkedId = result?.thread?.id
      if (typeof forkedId !== 'string' || !forkedId || forkedId === sourceThreadId) { await cleanup(); return undefined }
      this.threadId = forkedId
      this.historyMode = result.thread.historyMode
      try { const { goal } = await this.rpc.request('thread/goal/get', { threadId: this.threadId }, { signal }); this.handlers.goal?.(goal) } catch (error) { if (signal?.aborted) throw error }
      return this.threadId
    } catch (error) {
      await cleanup()
      signal?.throwIfAborted()
      if (error.rpcRejected) return undefined
      throw error
    }
  }
  async revertHistory(beforeTurnId, signal) {
    const params = { threadId: this.threadId }
    if (this.historyMode !== 'legacy') {
      try {
        const { thread } = await this.rpc.request('thread/revert', { ...params, beforeTurnId }, { signal })
        return thread?.id === this.threadId
      } catch (error) {
        signal?.throwIfAborted()
        if (!error.rpcRejected) throw error
        if (error.rpcCode !== -32601 && !/unknown variant .*thread\/revert|legacy history/i.test(error.message)) return false
      }
    }
    // Older app servers expose an end-relative rollback. Read the original
    // turn IDs before calculating how many complete turns to remove.
    try {
      const { thread } = await this.rpc.request('thread/read', { ...params, includeTurns: true }, { signal })
      const turns = thread?.turns ?? [], index = turns.findIndex(turn => turn.id === beforeTurnId)
      if (thread?.id !== this.threadId || index < 0) return false
      const result = await this.rpc.request('thread/rollback', { ...params, numTurns: turns.length - index }, { signal })
      return result.thread?.id === this.threadId && result.thread.turns?.length === index
    } catch (error) {
      signal?.throwIfAborted()
      // Legacy read and rollback can return a full transcript. An overlarge
      // response cannot be used to certify a checkpoint.
      if (!error.rpcRejected && !/protocol frame exceeds/.test(error.message)) throw error
      return false
    }
  }
  async listModels(signal) {
    await this.initialize(signal)
    const models = []
    let cursor
    do {
      const page = await this.rpc.request('model/list', { limit: 100, ...(cursor ? { cursor } : {}) }, { signal })
      models.push(...page.data); cursor = page.nextCursor
      if (models.length > 10000) throw new Error('Agent model catalog is too large')
    } while (cursor)
    try {
      const result = await this.rpc.request('collaborationMode/list', {}, { signal })
      if (result.data.some(row => row.mode === 'plan') && !this.commands.some(row => row.name === 'plan')) this.commands.push({ name: 'plan', description: '切换 Codex 原生计划模式', input: { hint: 'on | off | status' } })
    } catch (error) { if (!/method|unsupported/i.test(error.message)) throw error }
    return models.map(model => ({ ...model, inputModalities: ['text', 'image'] }))
  }
  canSteer() { return Boolean(!this.steeringUnsupported && this.active?.turnId && !this.active.done && !this.rpc?.closed) }
  async steer(input, signal) {
    if (!this.canSteer()) throw Object.assign(new Error('当前原生轮次已结束。'), { rpcRejected: true })
    const expectedTurnId = this.active.turnId
    let result
    try { result = await this.rpc.request('turn/steer', { threadId: this.threadId, expectedTurnId, input }, { signal, timeoutMs: 15000 }) }
    catch (error) { if (error.rpcCode === -32601) this.steeringUnsupported = true; throw error }
    if (result.turnId !== expectedTurnId) throw new Error('原生插入结果的轮次不匹配，投递状态不确定。')
    return result
  }
  async sampleTitle(expectedTurnId, instruction) {
    const { text } = await this.rpc.request('thread/sample', { threadId: this.threadId, expectedTurnId,
      prompt: `${instruction} Return only the title text.`, disableMcp: true }, { signal: this.lifetime.signal, timeoutMs: 45000 })
    return text
  }
  async rename(name, signal) { await this.initialize(signal); await this.rpc.request('thread/name/set', { threadId: this.threadId, name }, { signal }) }
  async listSkills(signal) {
    await this.initialize(signal)
    const response = await this.rpc.request('skills/list', { cwds: [this.cwd], forceReload: true }, { signal })
    const errors = response.data.flatMap(group => group.errors ?? [])
    const skills = await deduplicateSkillCopies(response.data.flatMap(group => group.skills ?? []).filter(skill => skill.enabled !== false && typeof skill.path === 'string'))
    return { skills, errors }
  }
  hasContinuation() { return !this.rpc?.closed && this.pendingEvents.some(event => event.method === 'turn/started') }
  async goal(input, signal, { model, effort } = {}) {
    if (['set', 'edit', 'resume'].includes(parseGoalInput(input).action)) {
      const policy = this.handlers.policy?.() ?? { mode: 'read-only' }
      const sandboxPolicy = policy.mode === 'danger-full-access' ? { type: 'dangerFullAccess' } : policy.mode === 'workspace-write' ? { type: 'workspaceWrite', writableRoots: [policy.workspaceRoot ?? this.cwd] } : { type: 'readOnly' }
      await this.rpc.request('thread/settings/update', { threadId: this.threadId, cwd: this.cwd, sandboxPolicy, approvalPolicy: this.handlers.approvalPolicy?.() === 'never' ? 'never' : 'on-request', ...(model && model !== 'default' ? { model } : {}), ...(effort ? { effort } : {}) }, { signal })
    }
    return runGoalCommand(this, input, signal)
  }
  async *turn(input, { model, effort, serviceTier, signal, command, skillNames = [], observe = false } = {}) {
    if (!this.threadId) throw new Error('Agent session has not been opened')
    if (this.active) throw new Error('Agent already has an active turn')
    signal = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal
    if (command?.name === 'compact') signal = AbortSignal.any([signal, AbortSignal.timeout(180000)])
    const queue = observe ? this.pendingEvents.splice(0) : [], active = { signal, done: false, error: undefined, wake: undefined,
      push(message) {
        if (message.params?.threadId && message.params.threadId !== this.threadId) return
        if (queue.length >= 4096) { this.end(new Error('Agent notification queue overflow')); return }
        queue.push(message); this.wake?.(); this.wake = undefined
      },
      end(error) { this.done = true; this.error ??= error; this.wake?.(); this.wake = undefined },
    }
    active.threadId = this.threadId
    this.active = active
    for (const resolve of this.readerWaiters.splice(0)) resolve()
    let turnId, cancelled = false, completed = false
    const abort = () => {
      cancelled = true
      if (turnId && !this.rpc.closed) void this.rpc.request('turn/interrupt', { threadId: this.threadId, turnId }, { timeoutMs: 5000 }).catch(() => {})
      active.end(signal.reason ?? new Error('Agent turn cancelled'))
    }
    signal?.addEventListener('abort', abort, { once: true })
    try {
      signal?.throwIfAborted()
      const policy = this.handlers.policy?.() ?? { mode: 'read-only' }
      const sandboxPolicy = policy.mode === 'danger-full-access' ? { type: 'dangerFullAccess' } : policy.mode === 'workspace-write' ? { type: 'workspaceWrite', writableRoots: [policy.workspaceRoot ?? this.cwd] } : { type: 'readOnly' }
      let discoveredSkills
      if (command && !this.commands.some(row => row.name === command.name)) {
        discoveredSkills = (await this.listSkills(signal)).skills
        if (discoveredSkills.some(skill => skill.name === command.name)) {
          skillNames = [...skillNames, command.name]
          input = [{ type: 'text', text: `$${command.name}${command.input ? ` ${command.input}` : ''}` }]
          command = undefined
        }
      }
      if (skillNames.length) {
        const skills = discoveredSkills ?? (await this.listSkills(signal)).skills
        for (const name of new Set(skillNames)) {
          const matches = skills.filter(skill => skill.name === name)
          if (matches.length > 1) throw new Error(`技能 ${name} 存在内容不同的同名副本，请先处理重复安装。`)
          if (matches.length === 1) input = [...input, { type: 'skill', name, path: matches[0].path }]
        }
      }
      let result
      if (observe) {
        if (!queue.some(event => event.method === 'turn/started')) throw new Error('原生目标继续事件已失效。')
      } else if (command) {
        if (!this.commands.some(row => row.name === command.name)) throw new Error(`Codex app-server 不支持 /${command.name}，请用 /help 查看此界面支持的命令。`)
        if (!['review', 'goal'].includes(command.name) && command.input) throw new Error(`/${command.name} 不接受参数。`)
        if (command.name === 'goal') {
          const outcome = await this.goal(command.input, signal, { model, effort })
          yield { method: 'item/agentMessage/delta', params: { threadId: this.threadId, turnId: 'goal-command', itemId: `goal:${randomUUID()}`, delta: outcome.text } }
          if (!outcome.run) {
            completed = true
            yield { method: 'turn/completed', params: { threadId: this.threadId, turn: { id: 'goal-command', status: 'completed' } } }
            return
          }
          // Setting/resuming an active goal starts native work itself. Sending
          // turn/start here would duplicate/interrupt that work.
        } else if (command.name === 'mcp' || command.name === 'skills') {
          const rows = []
          if (command.name === 'skills') {
            const response = await this.rpc.request('skills/list', { cwds: [this.cwd] }, { signal })
            rows.push(...response.data.flatMap(group => (group.skills ?? []).map(skill => `${skill.name} — ${skill.description ?? ''}`)))
          } else {
            let cursor
            do {
              const response = await this.rpc.request('mcpServerStatus/list', { limit: 100, ...(cursor ? { cursor } : {}) }, { signal })
              rows.push(...response.data.map(server => `${server.name} — ${server.authStatus ?? '已连接'} · ${Object.keys(server.tools ?? {}).length} 个工具`)); cursor = response.nextCursor
              if (rows.length > 10000) throw new Error('MCP 状态列表过大。')
            } while (cursor)
          }
          turnId = `command:${randomUUID()}`; active.turnId = turnId; completed = true
          yield { method: 'item/agentMessage/delta', params: { threadId: this.threadId, turnId, itemId: 'command-result', delta: rows.join('\n') || '暂无可用项目。' } }
          yield { method: 'turn/completed', params: { threadId: this.threadId, turn: { id: turnId, status: 'completed' } } }
          return
        }
        if (command.name === 'goal') { /* consume native turn/started below */ }
        else if (command.name === 'compact') result = await this.rpc.request('thread/compact/start', { threadId: this.threadId }, { signal })
        else {
          // ReviewStart has no per-request sandbox fields. Refresh the thread's
          // configuration first so a changed permission menu also governs review.
          await this.resumeThread({ threadId: this.threadId, cwd: this.cwd, sandbox: policy.mode, approvalPolicy: this.handlers.approvalPolicy?.() === 'never' ? 'never' : 'on-request' }, signal)
          result = await this.rpc.request('review/start', { threadId: this.threadId, delivery: 'inline', target: command.input ? { type: 'custom', instructions: command.input } : { type: 'uncommittedChanges' } }, { signal })
        }
      } else {
        const plan = this.handlers.collaborationMode?.()
        const collaborationMode = typeof plan === 'boolean' ? { mode: plan ? 'plan' : 'default', settings: { model: model ?? this.profile.defaultModel, reasoning_effort: effort ?? null, developer_instructions: null } } : undefined
        result = await this.rpc.request('turn/start', { threadId: this.threadId, cwd: this.cwd, input, sandboxPolicy, approvalPolicy: this.handlers.approvalPolicy?.() === 'never' ? 'never' : 'on-request', ...(model && model !== 'default' ? { model } : {}), ...(effort ? { effort } : {}), ...(serviceTier ? { serviceTierForTurn: serviceTier } : {}), ...(collaborationMode ? { collaborationMode } : {}) }, { signal })
      }
      turnId = result?.turn?.id; active.turnId = turnId
      if (cancelled) { if (!this.rpc.closed) void this.rpc.request('turn/interrupt', { threadId: this.threadId, turnId }).catch(() => {}); signal.throwIfAborted() }
      while (true) {
        if (!queue.length && !active.done) await new Promise(resolve => { active.wake = resolve })
        if (active.error) throw active.error
        const message = queue.shift()
        if (!message) { if (active.done) break; continue }
        if ((observe || command?.name === 'goal' || command?.name === 'compact') && message.method === 'turn/started') { turnId = message.params.turn.id; active.turnId = turnId }
        // A compaction item can finish while its native turn is still active.
        // Wait for turn/completed before admitting another input or reporting success.
        if (command?.name === 'goal' && !turnId && this.goalStopped && ['thread/goal/updated', 'thread/goal/cleared'].includes(message.method)) {
          completed = true
          yield message
          yield { method: 'turn/completed', params: { threadId: this.threadId, turn: { id: 'goal-stopped', status: 'completed' } } }
          break
        }
        if (message.params?.turnId && message.params.turnId !== turnId) continue
        if (message.method === 'turn/completed' && message.params.turn.id === turnId) {
          if (message.params.turn.status !== 'completed' && !(this.goalStopped && message.params.turn.status === 'interrupted')) throw new Error(message.params.turn.error?.message ?? `Agent turn ${message.params.turn.status}`)
          completed = true
          if (command?.name === 'compact') yield { method: 'item/agentMessage/delta', params: { threadId: this.threadId, turnId, itemId: 'compact-result', delta: 'Codex 已完成上下文压缩。' } }
          yield message
          break
        }
        yield message
      }
    } finally {
      signal?.removeEventListener('abort', abort)
      this.active = undefined
      if (completed && !cancelled) {
        const start = queue.findIndex(event => event.method === 'turn/started')
        if (start >= 0) this.pendingEvents.push(...queue.slice(start))
        if (this.hasContinuation()) this.handlers.continuation?.()
      }
      // Cancellation or early consumer teardown must converge the native process
      // before another prompt may be submitted to this conversation.
      if (!completed || cancelled || active.error) await this.rpc.close()
    }
  }
  async close() {
    this.lifetime.abort(new Error('Agent session closed'))
    for (const resolve of this.readerWaiters.splice(0)) resolve()
    await this.ready?.catch(() => {})
    await this.rpc?.close()
    await Promise.allSettled([...this.requests])
    await this.proxy?.close(); this.proxy = undefined
  }
}
