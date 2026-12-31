/** Tools a bot ("伙伴") uses to track work for the user: its task board,
 *  plans the user approves, a progress snapshot and its own schedules. */
const PREFIX = '/api/v1/messaging/'
const TASKS = `${PREFIX}workbench/bot-tasks`
const WATCHES = `${PREFIX}workbench/watches`
const BOTS = `${PREFIX}workbench/bots`
const STATUSES = ['planned', 'in_progress', 'waiting', 'needs_user', 'done', 'cancelled']
const inside = (path, folder) => Boolean(path && folder) && (path === folder || path.startsWith(`${folder.replace(/\/$/, '')}/`))

export async function ownerOf(admin, sessionId, cwd, signal, extraAliases = []) {
  const [roster, owner] = await Promise.all([
    admin.call(BOTS, undefined, signal),
    admin.call(`${BOTS}/owner?session_id=${encodeURIComponent(sessionId)}`, undefined, signal).catch(error => {
      if (error?.status !== 404) throw error
      return null // Older Bridge.
    }),
  ])
  if (owner !== null) return { roster, bot: roster.bots.find(row => row.id === owner.bot_id) }

  // Keep the previous resolution only when the Bridge predates the owner route.
  const keys = Array.from(new Set([String(sessionId), ...extraAliases.filter(Boolean).map(String)]))
  const adoptedMap = { ...(roster.adopted ?? {}), ...(roster.adopted_aliases ?? {}) }
  let bot = roster.bots.find(row => {
    const mainAliases = new Set([
      ...(roster.main_aliases?.[row.id] ?? []),
      ...(row.main_session?.session_id ? [row.main_session.session_id] : []),
    ])
    return keys.some(k => mainAliases.has(k))
  })
    ?? roster.bots.find(row => keys.some(k => adoptedMap[k] === row.id))
  if (!bot) {
    const runs = (await admin.call(WATCHES, undefined, signal).catch(() => null))?.runs ?? []
    const run = runs.find(row => keys.includes(row.session_uuid))
    bot = run && roster.bots.find(row => row.id === run.bot)
  }
  bot ??= roster.bots.find(row => inside(cwd, roster.homes?.[row.id]))
  return { roster, bot }
}

function agentAliases(agent) {
  const threadId = agent?.ctx?.get?.('kodeAgents')?.bindings?.get?.(agent.id)?.threadId
  return threadId ? [threadId] : []
}

async function mine(admin, agent, signal) {
  const { bot } = await ownerOf(admin, agent.id, agent.session?.header?.cwd, signal, agentAliases(agent))
  if (!bot) throw new Error('这个会话不属于任何伙伴：任务板、计划和定时只在伙伴自己的会话里可用。')
  return bot
}

const compact = task => ({ task_id: task.id, ...(task.short_id ? { short_id: task.short_id } : {}), title: task.title, status: task.status, ...(task.reason ? { reason: task.reason } : {}), ...(task.detail ? { detail: task.detail.slice(0, 400) } : {}), ...(task.due ? { due: new Date(task.due).toISOString() } : {}), ...(task.session_uuid ? { session_id: task.session_uuid } : {}), kind: task.kind, updated: new Date(task.updated).toISOString() })

export function scheduleSpec(args) {
  if (typeof args.name !== 'string' || !args.name.trim()) throw new Error('定时任务需要名字')
  if (typeof args.instructions !== 'string' || !args.instructions.trim()) throw new Error('写清楚每次到点要做什么')
  return {
    name: args.name.trim().slice(0, 80),
    on: { topic: 'schedule', match: { cron: String(args.cron ?? '').trim() } },
    do: args.instructions.trim(),
    policy: {
      coalesce_secs: 0, max_runs_per_hour: 2, permission: args.permission ?? 'plan', workspace: args.workspace || null,
      carry_last_summary: true, notify: args.notify ?? 'attention', report_to_main: true,
      ...(args.evolution ? { evolution: true } : {}),
      ...(args.wecom_chat_id ? { post_to_wecom: String(args.wecom_chat_id) } : {}),
    },
  }
}

/** `[name, description, parameters, execute(args, signal)]` for one session. */
export function botTools(admin, agent, client, linkNativeLineage) {
  return [
    ['bot_workspaces_propose', 'Request human approval to add, remove, or set associated workspaces. An approved add can clone a Git repository and register it as a global workspace.', {
      action: { type: 'string', enum: ['add', 'remove', 'set'], required: true },
      workspaces: { type: 'array', items: { type: 'string' }, maxItems: 32, required: true },
      git_url: { type: 'string', description: 'Remote Git URL to clone after approval, for a single add destination' },
      name: { type: 'string', description: 'Global workspace display name' },
      register_workspace: { type: 'boolean', default: true },
      reason: { type: 'string' },
    }, async (args, signal) => {
      await linkNativeLineage(signal)
      return client.call(PREFIX + 'session-tools/call', {
        name: 'bot_workspaces_propose', arguments: args,
      }, signal)
    }],
    ['bot_proposal_create', 'Submit an evidence-backed partner proposal for review.', {
      title: { type: 'string', required: true },
      proposal: { type: 'object', required: true, description: 'Include category, evidence [{kind, ref, summary}], impact, plan [{title, detail}], risk low/medium/high, cost {tokens_est, duration_min, needs_worktree}, dedup_key and optional cooldown_ms.' },
    }, async (args, signal) => {
      await linkNativeLineage(signal)
      return client.call(PREFIX + 'session-tools/call', {
        name: 'bot_proposal_create', arguments: args,
      }, signal)
    }],
    ['bot_tasks_list', 'List the tasks on your (the bot\'s) task board: what you track for the user, with status and the conversation doing each one. Copy short_id (10 characters) into task_id in tool calls. Use before reporting progress or planning next steps; when talking to the user, refer to tasks by their title/content instead of raw task-... IDs.', {
      include_closed: { type: 'boolean', description: 'Also list tasks finished or cancelled in the last 7 days.' },
    }, async (args, signal) => {
      const bot = await mine(admin, agent, signal)
      const { tasks } = await admin.call(`${TASKS}?bot=${encodeURIComponent(bot.id)}`, undefined, signal)
      return { bot: bot.name, tasks: tasks.filter(task => args.include_closed || !task.closed).map(compact) }
    }],
    ['bot_task_update', 'Create or update a board task and return its 10-character short_id to pass as task_id in tool calls such as kode_sessions_create (when talking to the user, refer to tasks by title/content rather than raw task-... IDs). Give a reason for waiting or needs_user. Use link_session to bind an existing conversation.', {
      task_id: { type: 'string', description: 'Existing task short_id (10 characters) or full task ID; omit to add a new task.' },
      id: { type: 'string', description: 'Alias for task_id.' },
      title: { type: 'string', description: 'Short task title (required for a new task).' },
      detail: { type: 'string' },
      status: { type: 'string', enum: STATUSES },
      reason: { type: 'string', description: 'Why it waits or needs the user.' },
      due: { type: 'string', description: 'Due date YYYY-MM-DD or ISO time; "none" clears it.' },
      due_hours: { type: 'number', minimum: 0 },
      link_session: { type: 'string', description: 'Session id of the conversation doing this task.' },
      link_node_id: { type: 'string', description: 'Node id when link_session lives on another device.' },
      depends_on: { type: 'array', items: { type: 'string' }, description: 'Other task ids that must be done first (DAG; cycles rejected).' },
      trace_id: { type: 'string', description: 'Inherit an existing end-to-end trace id.' },
      parent_task_id: { type: 'string' },
      unlink_session: { type: 'boolean' },
    }, async (args, signal) => {
      await linkNativeLineage?.(signal)
      const res = await client.call(PREFIX + 'session-tools/call', {
        name: 'bot_task_update', arguments: args,
      }, signal)
      return res?.task ? compact(res.task) : res
    }],
    ['bot_plan_propose', 'Propose a multi-step plan for the user to approve before you dispatch work. The plan waits in the user\'s inbox; when approved, Kode creates one task per step and tells you to start (refer to plans and steps by title/content when talking to the user, not raw task-... IDs). Do not dispatch the steps before that message arrives.', {
      title: { type: 'string', required: true },
      summary: { type: 'string', description: 'Goal, approach and risks in a few lines.' },
      steps: { type: 'array', required: true, description: 'Ordered steps, at most 20.', items: { type: 'object', additionalProperties: false, properties: { title: { type: 'string' }, detail: { type: 'string' } }, required: ['title'] } },
    }, async (args, signal) => {
      const bot = await mine(admin, agent, signal)
      const steps = (Array.isArray(args.steps) ? args.steps : []).filter(step => typeof step?.title === 'string' && step.title.trim()).slice(0, 20).map(step => ({ title: step.title.trim().slice(0, 200), ...(step.detail ? { detail: String(step.detail).slice(0, 8000) } : {}) }))
      if (!steps.length) throw new Error('计划至少要有一个步骤')
      const { task } = await admin.call(TASKS, { action: 'upsert', task: { bot: bot.id, kind: 'plan', title: args.title, detail: args.summary ?? '', status: 'needs_user', payload: { steps } } }, signal)
      return { plan_id: task.id, status: 'waiting_for_user', note: '计划已交给用户批准。批准后你会收到一条「计划已批准」的消息，那时再开始派发。' }
    }],
    ['kode_progress_snapshot', 'Read what moved recently on this computer: conversations with their latest conclusions, conversations waiting for someone, Git commits in those folders, and your open tasks. Use it for standups, reports and progress checks; when reporting to the user, refer to tasks by their title/content instead of raw task-... IDs.', {
      since_hours: { type: 'number', description: 'Look back this many hours (default 24, at most 336).' },
      workspace: { type: 'string', description: 'Only this folder and below.' },
    }, async (args, signal) => {
      const { bot } = await ownerOf(admin, agent.id, agent.session?.header?.cwd, signal, agentAliases(agent))
      const hours = Math.min(336, Math.max(0.25, Number(args.since_hours) || 24))
      const query = new URLSearchParams({ since: String(Date.now() - hours * 3_600_000) })
      if (args.workspace) query.set('workspace', String(args.workspace))
      if (bot) query.set('bot', bot.id)
      return admin.call(`${PREFIX}workbench/progress?${query}`, undefined, signal)
    }],
    ['bot_schedules_list', 'List your scheduled routines (time-triggered runs such as a daily standup).', {}, async (_args, signal) => {
      const bot = await mine(admin, agent, signal)
      const { watches } = await admin.call(`${WATCHES}?bot=${encodeURIComponent(bot.id)}`, undefined, signal)
      return { schedules: watches.filter(row => row.spec?.on?.topic === 'schedule').map(row => ({ schedule_id: row.id, name: row.spec.name, cron: row.spec.on.match?.cron, enabled: row.enabled, instructions: row.spec.do, wecom_chat_id: row.spec.policy?.post_to_wecom ?? null })) }
    }],
    ['bot_schedule_upsert', 'Create or change one of your scheduled routines. Each time it fires you run in your own routine conversation with these instructions, and the result is posted back to your main conversation. cron is five fields in local time: minute hour day month weekday (e.g. "0 9 * * 1-5" = every workday 09:00, "0 17 * * 5" = Fridays 17:00).', {
      evolution: { type: 'boolean', description: 'Apply proposal-budget prefilter before starting this scheduled inspection.' },
      schedule_id: { type: 'string', description: 'Existing routine to change; omit to create.' },
      name: { type: 'string', required: true },
      cron: { type: 'string', required: true },
      instructions: { type: 'string', required: true, description: 'What to do each time, e.g. call kode_progress_snapshot and write a standup.' },
      permission: { type: 'string', enum: ['plan', 'default', 'acceptEdits'], description: 'Default plan (read-only); never above your ceiling.' },
      notify: { type: 'string', enum: ['always', 'attention', 'never'] },
      wecom_chat_id: { type: 'string', description: 'Also post each report to this WeCom chat.' },
      enabled: { type: 'boolean' },
    }, async (args, signal) => {
      const bot = await mine(admin, agent, signal)
      if (args.schedule_id) {
        const { watches } = await admin.call(`${WATCHES}?bot=${encodeURIComponent(bot.id)}`, undefined, signal)
        if (!watches.some(row => row.id === args.schedule_id && row.spec?.on?.topic === 'schedule')) throw new Error('找不到你的这个定时任务')
      }
      const view = await admin.call(WATCHES, { action: 'upsert', ...(args.schedule_id ? { id: args.schedule_id } : {}), bot: bot.id, enabled: args.enabled !== false, spec: scheduleSpec(args) }, signal)
      return { schedule_id: view.saved ?? args.schedule_id, name: args.name, cron: args.cron, enabled: args.enabled !== false }
    }],
    ['bot_schedule_delete', 'Delete one of your scheduled routines.', { schedule_id: { type: 'string', required: true } }, async (args, signal) => {
      const bot = await mine(admin, agent, signal)
      const { watches } = await admin.call(`${WATCHES}?bot=${encodeURIComponent(bot.id)}`, undefined, signal)
      if (!watches.some(row => row.id === args.schedule_id && row.spec?.on?.topic === 'schedule')) throw new Error('找不到你的这个定时任务')
      await admin.call(WATCHES, { action: 'delete', id: args.schedule_id }, signal)
      return { deleted: args.schedule_id }
    }],
  ]
}

/** A WeCom message from a bot that drafts outbound messages waits for the user. */
/** The 伙伴 that owns this session, or null. */
export async function sessionBot(admin, agent, signal) {
  return (await ownerOf(admin, agent.id, agent.session?.header?.cwd, signal, agentAliases(agent))).bot ?? null
}

export async function draftOutbound(admin, agent, args, signal, owner) {
  const bot = owner !== undefined ? owner : await sessionBot(admin, agent, signal)
  if (bot?.outbound !== 'draft') return null
  const content = String(args.content ?? '')
  const attachments = Array.isArray(args.attachments) ? args.attachments.filter(Boolean).slice(0, 10) : []
  const attachmentPaths = attachments
    .map(item => typeof item === 'string' ? item : item?.path ?? item?.file_path ?? item?.filePath)
    .map(value => String(value ?? '').trim())
    .filter(Boolean)
  const label = content.replace(/\s+/g, ' ').trim().slice(0, 40)
    || (attachments.length ? `${attachments.length} 个附件` : '')
  const detail = content.slice(0, 8000) || attachmentPaths.join('\n').slice(0, 8000)
  const { task } = await admin.call(TASKS, { action: 'upsert', task: {
    bot: bot.id, kind: 'outbound', status: 'needs_user',
    title: `发到企业微信 ${args.chat_id}：${label}`,
    detail,
    payload: {
      channel: 'wecom',
      chat_id: String(args.chat_id),
      content: content.slice(0, 8000),
      format: args.format === 'text' ? 'text' : 'markdown',
      ...(attachments.length ? { attachments } : {}),
    },
  } }, signal)
  return { sent: false, drafted: true, draft_id: task.id, note: '这个伙伴的对外消息需要用户确认：已作为草稿放进用户的待处理，用户确认后才会发送。告诉用户你起草了什么。' }
}
