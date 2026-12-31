/** Tools a bot ("伙伴") uses to track work for the user: its task board,
 *  plans the user approves, a progress snapshot and its own schedules. */
const PREFIX = '/api/v1/messaging/'
const BOTS = `${PREFIX}workbench/bots`
const STATUSES = ['planned', 'in_progress', 'waiting', 'needs_user', 'done', 'cancelled']
export async function ownerOf(admin, sessionId, _cwd, signal) {
  const [roster, owner] = await Promise.all([
    admin.call(BOTS, undefined, signal),
    admin.call(`${BOTS}/owner?session_id=${encodeURIComponent(sessionId)}`, undefined, signal),
  ])
  return { roster, bot: roster.bots.find(row => row.id === owner.bot_id) }
}

const compact = task => ({ task_id: task.id, ...(task.short_id ? { short_id: task.short_id } : {}), title: task.title, status: task.status, ...(task.reason ? { reason: task.reason } : {}), ...(task.detail ? { detail: task.detail.slice(0, 400) } : {}), ...(task.due ? { due: new Date(task.due).toISOString() } : {}), ...(task.session_uuid ? { session_id: task.session_uuid } : {}), kind: task.kind, updated: new Date(task.updated).toISOString() })

/** `[name, description, parameters, execute(args, signal)]` for one session. */
export function botTools(_admin, _agent, client, linkNativeLineage) {
  return [
    ['bot_workspaces_propose', 'Request human approval to add, remove, or set associated workspaces. An approved add can clone a Git repository and register it as a global workspace.', {
      action: { type: 'string', enum: ['add', 'remove', 'set'], required: true },
      workspaces: { type: 'array', items: { type: 'string' }, maxItems: 32, required: true },
      git_url: { type: 'string', description: 'Remote Git URL to clone after approval, for a single add destination' },
      name: { type: 'string', description: 'Global workspace display name' },
      register_workspace: { type: 'boolean', default: true },
      reason: { type: 'string' },
    }],
    ['bot_proposal_create', 'Submit an evidence-backed partner proposal for review.', {
      title: { type: 'string', required: true },
      proposal: { type: 'object', required: true, description: 'Include category, evidence [{kind, ref, summary}], impact, plan [{title, detail}], risk low/medium/high, cost {tokens_est, duration_min, needs_worktree}, dedup_key and optional cooldown_ms.' },
    }],
    ['bot_tasks_list', 'List the tasks on your (the bot\'s) task board: what you track for the user, with status and the conversation doing each one. Copy short_id (10 characters) into task_id in tool calls. Use before reporting progress or planning next steps; when talking to the user, refer to tasks by their title/content instead of raw task-... IDs.', {
      include_closed: { type: 'boolean', description: 'Also list tasks finished or cancelled in the last 7 days.' },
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
    }],
    ['bot_plan_propose', 'Propose a multi-step plan for the user to approve before you dispatch work. The plan waits in the user\'s inbox; when approved, Kode creates one task per step and tells you to start (refer to plans and steps by title/content when talking to the user, not raw task-... IDs). Do not dispatch the steps before that message arrives.', {
      title: { type: 'string', required: true },
      summary: { type: 'string', description: 'Goal, approach and risks in a few lines.' },
      steps: { type: 'array', required: true, description: 'Ordered steps, at most 20.', items: { type: 'object', additionalProperties: false, properties: { title: { type: 'string' }, detail: { type: 'string' } }, required: ['title'] } },
    }],
    ['kode_progress_snapshot', 'Read what moved recently on this computer: conversations with their latest conclusions, conversations waiting for someone, Git commits in those folders, and your open tasks. Use it for standups, reports and progress checks; when reporting to the user, refer to tasks by their title/content instead of raw task-... IDs.', {
      since_hours: { type: 'number', description: 'Look back this many hours (default 24, at most 336).' },
      workspace: { type: 'string', description: 'Only this folder and below.' },
    }],
    ['bot_schedules_list', 'List your scheduled routines (time-triggered runs such as a daily standup).', {}],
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
    }],
    ['bot_schedule_delete', 'Delete one of your scheduled routines.', { schedule_id: { type: 'string', required: true } }],
  ].map(([name, description, parameters]) => [name, description, parameters, async (args, signal) => {
    await linkNativeLineage?.(signal)
    const result = await client.call(PREFIX + 'session-tools/call', { name, arguments: args }, signal)
    if (name === 'bot_task_update' && result?.task) return compact(result.task)
    if (name === 'bot_tasks_list') return { ...result, tasks: result.tasks.map(compact) }
    return result
  }])
}

/** The 伙伴 that owns this session, or null. */
export async function sessionBot(admin, agent, signal) {
  return (await ownerOf(admin, agent.id, agent.session?.header?.cwd, signal)).bot ?? null
}

export async function draftOutbound(client, args, signal, bot) {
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
  const { task } = await client.call(PREFIX + 'session-tools/call', { name: 'bot_outbound_draft', arguments: {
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
