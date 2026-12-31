<script lang="ts">
  import SessionImages from "./SessionImages.svelte"
  /**
   * Conversation with a session running on another desktop of the account.
   *
   * Reads the relay's `/history` window every 2 s while mounted (each read also
   * keeps that desktop streaming) and sends input, interrupts and answers as
   * relay commands, the same ones the mobile app uses. The remote PTY screen
   * is never transferred; this is the semantic timeline only.
   */
  import { onMount, tick } from 'svelte'
  import { open } from './host_bridge.ts'
  import {
    ipc,
    workspaceFiles,
    type AccountDevice,
    type AccountDeviceEvent,
    type AccountDeviceSession,
    type DiscoveredModel,
  } from './ipc'
  import Icon, { type IconName } from './Icon.svelte'
  import AvatarSprite from './AvatarSprite.svelte'
  import ToolOutputBlock from './ToolOutputBlock.svelte'
  import DeviceSubagentsPill from './DeviceSubagentsPill.svelte'
  import { reportOf } from './subagents'
  import LinkedText from './LinkedText.svelte'
  import ConfirmDialog from './ConfirmDialog.svelte'
  import { avatarLibrary, resolveBackgroundMedia } from './avatars'
  import { currentLocale, t } from './i18n'
  import {
    buildTimeline,
    commandFailure,
    liveStatus,
    relayDelivery,
    relayToolTitleKey,
    sessionNameFor,
  } from './device_timeline'
  import {
    buildTranscript,
    doneActivityKey,
    formatDuration,
    isFailedTool,
    isLongRelayContent,
    isPlainTool,
    isRelayEcho,
    isRunningTool,
    isTask,
    itemActivity,
    liveActivityKey,
    rankedActivities,
    relayResult,
    toolOutputText,
    turnFoldTitle,
    type ItemEntry,
    type ToolActivity,
    type ToolGroupEntry,
    type TranscriptEntry,
    type TurnInput,
  } from './device_transcript'
  import { renderMessageMarkdown } from './device_message_markdown'
  import {
    MAX_MONITOR_ATTACHMENTS,
    composeMonitorMessage,
    insertMonitorNewline,
    monitorAttachmentName,
    normalizeMonitorMessage,
  } from './monitor_attachments'

  type Props = {
    device: AccountDevice
    session: AccountDeviceSession
    sessions: AccountDeviceSession[]
    workerScoped?: boolean
    onClose: () => void
    onChanged?: () => void
    /** Opens another session of this device in place (a child from the subagent pill). */
    onOpenSession?: (session: AccountDeviceSession) => void
  }
  let { device, session, sessions, workerScoped = false, onClose, onChanged, onOpenSession }: Props = $props()
  let tr = $derived.by(() => {
    void $currentLocale
    return t
  })

  const POLL_MS = 2000
  const HISTORY_PAGE = 500
  let events = $state<AccountDeviceEvent[]>([])
  let loaded = $state(false)
  let draft = $state('')
  let attachments = $state<string[]>([])
  let uploadingAttachments = $state(false)
  let sending = $state(false)
  let stopRequested = $state(false)
  let error = $state('')
  let localTitle = $state('')
  let renameOpen = $state(false)
  let renameDraft = $state('')
  let deleteOpen = $state(false)
  let deleting = $state(false)
  let modelCatalogue = $state<DiscoveredModel[]>([])
  let modelLoading = $state(false)
  let modelChanging = $state(false)
  let modelSelection = $state('')
  let sentCommands: string[] = []
  let transcript: HTMLDivElement | undefined = $state()
  let composer: HTMLTextAreaElement | undefined = $state()
  let pinnedToBottom = true
  let historyHasMore = $state(false)
  let historyOldestTs: number | null = null
  let historyOlderBusy = false
  let historyTouchStart: number | null = null

  let items = $derived(buildTimeline(events))
  let status = $derived(liveStatus(events, session.status))
  let busy = $derived(status === 'busy')
  let exited = $derived(status === 'exited')
  let now = $state(Date.now())
  let expanded = $state<Record<string, boolean>>({})
  let incomingTexts = $derived(
    items
      .filter((item) => item.type === 'message' && item.payload.role === 'user' && item.payload.relay)
      .map((item) => String(item.payload.text ?? '')),
  )
  let hiddenKeys = $derived(new Set(
    items
      .filter((item) => item.type === 'message'
        && item.payload.role === 'assistant'
        && isRelayEcho(String(item.payload.text ?? ''), incomingTexts))
      .map((item) => item.key),
  ))
  let entries = $derived(buildTranscript(items, { running: busy, hiddenKeys }))
  let agentName = $derived(session.bot_name?.trim() || session.backend_key)
  let sessionTitle = $derived(
    localTitle ||
      (session.bot_kind === 'main' && session.bot_name?.trim() ? session.bot_name.trim() : '') ||
      session.title?.trim() ||
      session.backend_key,
  )
  let remoteSceneBg = $derived(resolveBackgroundMedia($avatarLibrary, session.avatar_id ?? null, session.banner ?? null))
  let currentModel = $derived.by(() => {
    for (let index = events.length - 1; index >= 0; index--) {
      const event = events[index]
      if (event.type === 'meta' && typeof event.payload.model === 'string' && event.payload.model) {
        return event.payload.model
      }
    }
    return session.model ?? ''
  })
  let modelOptions = $derived.by(() => {
    const options = [...modelCatalogue]
    if (currentModel && !options.some((model) => model.id === currentModel)) {
      options.unshift({ id: currentModel, label: currentModel, is_default: false })
    }
    return options
  })
  $effect(() => {
    if (!modelChanging) modelSelection = currentModel
  })
  $effect(() => {
    if (!busy) stopRequested = false
  })

  function eventIdentity(event: AccountDeviceEvent): string {
    const payload = event.payload as Record<string, any>
    const id = payload.id ?? payload.tool_use_id ?? payload.question_id ?? payload.request_id ?? payload.plan_id
    return id == null
      ? `${event.type}:${event.ts}:${JSON.stringify(payload)}`
      : `${event.type}:${String(id)}`
  }

  function mergeHistory(prior: AccountDeviceEvent[], incoming: AccountDeviceEvent[]): AccountDeviceEvent[] {
    const byKey = new Map<string, AccountDeviceEvent>()
    for (const event of [...prior, ...incoming]) {
      const key = eventIdentity(event)
      const previous = byKey.get(key)
      if (!previous || event.ts >= previous.ts) byKey.set(key, event)
    }
    return [...byKey.values()].sort((a, b) => a.ts - b.ts)
  }

  function loadHistory(limit = HISTORY_PAGE, before?: number) {
    return workerScoped
      ? ipc.cloudSyncWorkerHistory(device.device_id, session.id, limit, 0, before)
      : ipc.accountDeviceHistory(device.device_id, session.id, limit, before)
  }

  function sendCommand(
    op: 'input' | 'interrupt' | 'answer' | 'plan_response' | 'delete' | 'rename' | 'model',
    body: Record<string, unknown> = {},
  ) {
    if (workerScoped) return ipc.cloudSyncWorkerCommand(device.device_id, session.id, op, body)
    if (op === 'model') return Promise.reject(new Error('Model switching requires a Worker'))
    if (op === 'delete' || op === 'rename') {
      return Promise.reject(new Error('Session management requires a self-hosted Worker'))
    }
    return ipc.accountDeviceCommand(device.device_id, session.id, op, body)
  }

  async function loadModels() {
    if (!workerScoped || modelLoading) return
    modelLoading = true
    error = ''
    try {
      const catalogue = await ipc.cloudSyncWorkerModels(device.device_id, session.backend_key)
      modelCatalogue = catalogue.models
      modelSelection = currentModel
    } catch (reason) {
      error = t('devices.modelLoadFailed', { error: String(reason) })
    } finally {
      modelLoading = false
    }
  }

  async function refresh() {
    try {
      const reply = await loadHistory()
      const stick = pinnedToBottom
      const incoming = reply.events
      events = mergeHistory(events, incoming)
      const oldest = incoming.length ? Math.min(...incoming.map((event) => event.ts)) : null
      if (historyOldestTs === null) {
        historyOldestTs = oldest
        historyHasMore = incoming.length >= HISTORY_PAGE
      } else if (oldest != null && oldest < historyOldestTs) {
        historyOldestTs = oldest
      }
      loaded = true
      const failure = commandFailure(events, sentCommands)
      if (failure) error = t('devices.commandFailed', { error: failure })
      if (stick) {
        await tick()
        transcript?.scrollTo({ top: transcript.scrollHeight })
      }
    } catch (e) {
      error = String(e)
    }
  }

  onMount(() => {
    void loadModels()
    const clock = setInterval(() => { now = Date.now() }, 1000)
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    // Chain polls so a slow relay round-trip never stacks requests.
    const loop = async () => {
      if (stopped) return
      if (!document.hidden) await refresh()
      if (!stopped) timer = setTimeout(loop, POLL_MS)
    }
    void loop()
    return () => {
      stopped = true
      clearTimeout(timer)
      clearInterval(clock)
    }
  })

  async function loadOlderHistory() {
    const cursor = historyOldestTs
    if (historyOlderBusy || !historyHasMore || cursor == null) return
    historyOlderBusy = true
    const element = transcript
    const anchor = element ? { top: element.scrollTop, height: element.scrollHeight } : null
    try {
      const reply = await loadHistory(HISTORY_PAGE, cursor)
      const older = reply.events.filter((event) => event.ts < cursor)
      const oldest = older.length ? Math.min(...older.map((event) => event.ts)) : null
      if (oldest == null || oldest >= cursor) {
        historyHasMore = false
        return
      }
      historyOldestTs = oldest
      historyHasMore = older.length >= HISTORY_PAGE
      events = mergeHistory(events, older)
      await tick()
      if (transcript && anchor) {
        const delta = transcript.scrollHeight - anchor.height
        if (delta > 0) transcript.scrollTop = anchor.top + delta
      }
    } catch (reason) {
      error = String(reason)
    } finally {
      historyOlderBusy = false
    }
  }

  function onScroll() {
    if (!transcript) return
    pinnedToBottom = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 40
    if (transcript.scrollTop <= 96 && historyHasMore && !historyOlderBusy) {
      void loadOlderHistory()
    }
  }

  function onTouchStart(event: TouchEvent) {
    historyTouchStart = event.touches[0]?.clientY ?? null
  }

  function onTouchMove(event: TouchEvent) {
    if (!transcript || historyTouchStart === null || transcript.scrollTop > 0) return
    const y = event.touches[0]?.clientY
    if (typeof y === 'number' && y - historyTouchStart >= 56) {
      historyTouchStart = null
      if (historyHasMore && !historyOlderBusy) void loadOlderHistory()
    }
  }

  function onTouchEnd() {
    historyTouchStart = null
  }

  async function command(
    op: 'input' | 'interrupt' | 'answer' | 'plan_response' | 'delete' | 'rename' | 'model',
    body: Record<string, unknown> = {},
  ) {
    if (sending) return false
    sending = true
    error = ''
    try {
      const receipt = await sendCommand(op, body)
      if (receipt.command_id) sentCommands = [...sentCommands.slice(-19), receipt.command_id]
      void refresh()
      return true
    } catch (e) {
      error = String(e)
      return false
    } finally {
      sending = false
    }
  }

  async function send() {
    const typed = draft.trim()
    if ((!typed && attachments.length === 0) || uploadingAttachments) return
    const text = normalizeMonitorMessage(composeMonitorMessage(typed, attachments))
    if (!text) return
    pinnedToBottom = true
    if (await command('input', { text })) {
      draft = ''
      attachments = []
    }
  }

  async function stop() {
    if (!busy || sending || stopRequested) return
    stopRequested = true
    if (!(await command('interrupt'))) stopRequested = false
  }

  async function attachFiles() {
    if (!workerScoped || uploadingAttachments) return
    const remaining = MAX_MONITOR_ATTACHMENTS - attachments.length
    if (remaining <= 0) return
    const picked = await open({
      multiple: true,
      directory: false,
      title: tr('devices.attachFiles'),
    })
    const paths = (Array.isArray(picked) ? picked : picked ? [picked] : []).slice(0, remaining)
    if (paths.length === 0) return
    error = Array.isArray(picked) && picked.length > remaining
      ? tr('devices.attachmentLimit')
      : ''
    uploadingAttachments = true
    try {
      const uploaded = await ipc.cloudSyncWorkerAttachments(device.device_id, paths)
      attachments = [...attachments, ...uploaded]
    } catch (reason) {
      error = t('devices.attachmentUploadFailed', { error: String(reason) })
    } finally {
      uploadingAttachments = false
    }
  }

  async function changeModel() {
    const target = modelSelection
    if (
      !target ||
      target === currentModel ||
      sending ||
      modelLoading ||
      status !== 'idle' ||
      exited
    ) {
      modelSelection = currentModel
      return
    }
    sending = true
    modelChanging = true
    error = ''
    try {
      const receipt = await sendCommand('model', { model: target })
      if (receipt.command_id) {
        sentCommands = [...sentCommands.slice(-19), receipt.command_id]
        if (receipt.status !== 'executed') await executed(receipt.command_id)
      }
      await refresh()
      onChanged?.()
    } catch (reason) {
      error = String(reason)
      modelSelection = currentModel
    } finally {
      sending = false
      modelChanging = false
    }
  }

  function onComposerKey(event: KeyboardEvent) {
    if (event.key !== 'Enter' || event.isComposing) return
    if (event.altKey) {
      event.preventDefault()
      const target = event.currentTarget as HTMLTextAreaElement
      const start = target.selectionStart ?? draft.length
      const end = target.selectionEnd ?? start
      const inserted = insertMonitorNewline(draft, start, end)
      draft = inserted.text
      void tick().then(() => composer?.setSelectionRange(inserted.cursor, inserted.cursor))
      return
    }
    if (!event.shiftKey) {
      event.preventDefault()
      void send()
    }
  }

  /** Choice per AskUserQuestion `question_id`, until the group is submitted. */
  let selections = $state<Record<string, number>>({})

  /** Waits for the desktop's receipt so grouped answers land in order. */
  async function executed(commandId: string) {
    const deadline = Date.now() + 35_000
    while (Date.now() < deadline) {
      const { events: window } = await loadHistory(2000)
      const receipt = window.findLast((e) => e.type === 'command.status' && e.payload.command_id === commandId)
      if (receipt?.payload.status === 'executed') return
      if (receipt?.payload.status === 'failed' || receipt?.payload.status === 'expired') {
        throw new Error(String(receipt.payload.error ?? receipt.payload.status))
      }
      await new Promise((resolve) => setTimeout(resolve, 400))
    }
    throw new Error(t('devices.unconfirmed'))
  }

  async function submitAnswers(questions: Record<string, any>[]) {
    if (sending) return
    sending = true
    error = ''
    try {
      for (const [index, q] of questions.entries()) {
        const receipt = await sendCommand('answer', {
          question_id: q.question_id,
          choice_index: selections[q.question_id],
          submit: index === questions.length - 1,
        })
        if (receipt.command_id && receipt.status !== 'executed') await executed(receipt.command_id)
      }
      void refresh()
    } catch (e) {
      error = String(e)
    } finally {
      sending = false
    }
  }

  function openRename() {
    renameDraft = sessionTitle
    renameOpen = true
  }

  async function rename() {
    const title = renameDraft.trim()
    if (!title || title === sessionTitle) {
      renameOpen = false
      return
    }
    sending = true
    error = ''
    try {
      const receipt = await sendCommand('rename', { title })
      if (receipt.command_id && receipt.status !== 'executed') {
        await executed(receipt.command_id)
      }
      localTitle = title
      renameOpen = false
      onChanged?.()
    } catch (e) {
      error = String(e)
    } finally {
      sending = false
    }
  }

  async function remove() {
    if (deleting) return
    deleting = true
    error = ''
    try {
      const receipt = await sendCommand('delete')
      if (receipt.command_id && receipt.status !== 'executed') {
        await executed(receipt.command_id)
      }
      deleteOpen = false
      onChanged?.()
      onClose()
    } catch (e) {
      error = String(e)
      deleting = false
    }
  }

  function relaySender(relay: Record<string, any>): string {
    return sessionNameFor(relay.from_session, sessions, tr('devices.relay.kodeNotice')) ?? tr('devices.relay.unknownSession')
  }
  function relayTarget(relay: Record<string, any>): string {
    return sessionNameFor(relay.session_id, sessions, tr('devices.relay.kodeNotice')) ?? tr('devices.relay.unknownSession')
  }
  const DELIVERY_KEYS: Record<string, string> = {
    queued: 'devices.delivery.queued',
    received: 'devices.delivery.received',
    delivering: 'devices.delivery.delivering',
    accepted: 'devices.delivery.accepted',
    uncertain: 'devices.delivery.uncertain',
    rejected: 'devices.delivery.rejected',
    expired: 'devices.delivery.expired',
  }
  function deliveryLabel(payload: Record<string, any>): string {
    if (payload.status === 'error') return tr('devices.tool.failed')
    if (!payload.status || ['running', 'pending', 'in_progress'].includes(payload.status)) return tr('devices.tool.running')
    const delivery = relayDelivery(payload)
    if (!delivery) {
      return relayResult(payload)?.timed_out === true
        ? tr('devices.tool.noNewMessages')
        : tr('devices.tool.returned')
    }
    return t('devices.tool.delivery', { status: DELIVERY_KEYS[delivery] ? tr(DELIVERY_KEYS[delivery]) : delivery })
  }

  function toggle(key: string) {
    expanded = { ...expanded, [key]: !expanded[key] }
  }

  function externalLinks(node: HTMLElement) {
    const onClick = (event: MouseEvent) => {
      const anchor = (event.target as HTMLElement | null)?.closest('a[href]') as HTMLAnchorElement | null
      if (!anchor || !node.contains(anchor)) return
      event.preventDefault()
      event.stopPropagation()
      const href = anchor.getAttribute('href') ?? ''
      if (href) void ipc.openPath(href).catch((error) => console.warn('[monitor] open URL failed:', error))
    }
    node.addEventListener('click', onClick)
    return { destroy() { node.removeEventListener('click', onClick) } }
  }

  function formatTime(ts: unknown): string {
    if (typeof ts !== 'number' || ts <= 0) return ''
    try {
      return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    } catch {
      return ''
    }
  }

  function messageTail(ts: unknown, turnDurationMs?: number): string {
    const parts: string[] = []
    const time = formatTime(ts)
    if (time) parts.push(time)
    if (turnDurationMs != null) {
      parts.push(t('devices.transcript.completedIn', { duration: formatDuration(turnDurationMs) }))
    }
    return parts.join(' · ')
  }

  function activityIcon(activity: ToolActivity): IconName {
    switch (activity) {
      case 'read': return 'file-text'
      case 'search': return 'search'
      case 'edit':
      case 'write': return 'pencil'
      case 'commands': return 'terminal'
      case 'webSearch': return 'search'
      case 'webFetch': return 'link'
      case 'subagents': return 'users'
      case 'plan': return 'list-checks'
      case 'questions': return 'message-square'
      default: return 'zap'
    }
  }

  function runningStep(group: ToolGroupEntry): TurnInput | undefined {
    if (!group.live) return undefined
    for (let index = group.items.length - 1; index >= 0; index--) {
      const item = group.items[index]
      if (isPlainTool(item) && isRunningTool(item.payload)) return item
    }
    return undefined
  }

  function groupTitle(group: ToolGroupEntry): string {
    const running = runningStep(group)
    if (running) {
      const activity = itemActivity(running)
      const detail = String(running.payload.input_summary ?? '').trim()
      return detail ? `${tr(liveActivityKey(activity))} · ${detail}` : tr(liveActivityKey(activity))
    }
    const ranked = rankedActivities(group.items)
    if (ranked.length === 0) return tr('devices.transcript.analysisCompleted')
    const labels = ranked.slice(0, 3).map((activity) => tr(doneActivityKey(activity)))
    const title = labels.length === 1
      ? t('devices.transcript.process1', { a: labels[0] })
      : labels.length === 2
        ? t('devices.transcript.process2', { a: labels[0], b: labels[1] })
        : t('devices.transcript.process3', { a: labels[0], b: labels[1], c: labels[2] })
    return ranked.length > 3 ? t('devices.transcript.processMore', { title }) : title
  }

  function groupIcon(group: ToolGroupEntry): IconName {
    const failed = group.items.some((item) => isPlainTool(item) && isFailedTool(item.payload))
    if (failed && !runningStep(group)) return 'x'
    const activity = runningStep(group)
      ? itemActivity(runningStep(group)!)
      : rankedActivities(group.items)[0] ?? 'tools'
    return activityIcon(activity)
  }

  function toolCountLabel(group: ToolGroupEntry): string {
    const count = group.items.filter(isPlainTool).length
    if (count === 0) return ''
    return t(count === 1 ? 'devices.transcript.toolCallOne' : 'devices.transcript.toolCalls', { count })
  }

  function toolLabel(item: TurnInput): string {
    const summary = String(item.payload.input_summary ?? '').trim()
    if (summary) return summary
    return String(item.payload.tool ?? item.payload.name ?? '').trim() || tr('devices.tool.generic')
  }

  function runningLabel(startTs: number, current: number): string {
    const elapsed = current - startTs
    if (startTs <= 0 || elapsed < 0) return tr('devices.transcript.working')
    return t('devices.transcript.workingFor', { duration: formatDuration(elapsed) })
  }

  function relayCreatedLabel(relay: Record<string, any>, payload: Record<string, any>): string {
    if (relay.op !== 'create') return ''
    const title = String(relayResult(payload)?.title ?? relay.title ?? '').trim()
    return title || tr('devices.relay.collaborator')
  }

  function relayFoundSessions(payload: Record<string, any>): string[] {
    const found = relayResult(payload)?.sessions
    if (!Array.isArray(found)) return []
    return found
      .filter((row) => row && typeof row === 'object')
      .map((row) => String((row as Record<string, any>).title ?? '').trim() || tr('devices.relay.unknownSession'))
  }
</script>

{#snippet taskStep(item: TurnInput)}
  {@const status = String(item.payload.status ?? 'pending')}
  <div class="task-step">
    <Icon
      name={status === 'completed' ? 'check' : status === 'in_progress' ? 'refresh-cw' : 'circle'}
      size={14}
      class={status === 'in_progress' ? 'task-spin' : ''}
    />
    <span class:task-done={status === 'completed'}>{String(item.payload.subject ?? '').trim() || tr('devices.task')}</span>
  </div>
{/snippet}

{#snippet toolStep(item: TurnInput)}
  {@const output = toolOutputText(item.payload)}
  {@const running = isRunningTool(item.payload)}
  {@const failed = isFailedTool(item.payload)}
  {@const activity = itemActivity(item)}
  <div class="tool-step">
    <button
      type="button"
      class="tool-step-head"
      disabled={!output}
      aria-expanded={output ? !!expanded[item.key] : undefined}
      onclick={() => toggle(item.key)}
    >
      <Icon name={activityIcon(activity)} size={14} />
      <span class="tool-label">{toolLabel(item)}</span>
      {#if running}
        <span class="tool-state running"><Icon name="refresh-cw" size={12} /></span>
      {:else if failed}
        <span class="tool-state failed"><Icon name="x" size={12} /></span>
      {:else}
        <span class="tool-state"><Icon name="check" size={12} /></span>
      {/if}
      {#if output}<Icon name={expanded[item.key] ? 'chevron-down' : 'chevron-right'} size={13} />{/if}
    </button>
    {#if output && expanded[item.key]}
      <ToolOutputBlock
        text={output}
        label={activity === 'commands' ? toolLabel(item) : ''}
      />
    {/if}
    {#if Array.isArray(item.payload.images)}<SessionImages images={item.payload.images} deviceId={device.device_id} />{/if}
  </div>
{/snippet}

{#snippet renderItem(entry: ItemEntry)}
  {@const p = entry.item.payload}
  {#if entry.item.type === 'message' && reportOf(p)}
    {@const report = reportOf(p)!}
    <details class="report">
      <summary>
        <Icon name="bell" size={12} />
        <strong>{report.title || tr('devices.report.system')}</strong>
        {#if formatTime(p.timestamp_ms)}<span class="muted small">{formatTime(p.timestamp_ms)}</span>{/if}
      </summary>
      <div class="markdown" use:externalLinks>{@html renderMessageMarkdown(report.body)}</div>
    </details>
  {:else if entry.item.type === 'message' && p.relay}
    {@const content = String(p.relay.content ?? '')}
    {@const long = isLongRelayContent(content)}
    <article class="relay">
      <div class="relay-head">
        <span><strong>{relaySender(p.relay)}</strong> → {sessionTitle}</span>
        <span class="head-actions">
          {#if formatTime(p.timestamp_ms)}<span class="muted small">{formatTime(p.timestamp_ms)}</span>{/if}
          <button class="icon message-copy" title={tr('devices.copyMessage')} aria-label={tr('devices.copyMessage')} onclick={() => void workspaceFiles.copyText(content)}>
            <Icon name="copy" size={12} />
          </button>
        </span>
      </div>
      <span class="muted small">{p.relay.reply_to ? tr('devices.relay.replied') : tr('devices.relay.sent')}</span>
      <div class="content" class:relay-clamped={long && !expanded[entry.key]}>
        <LinkedText text={content} />
      </div>
      {#if long}
        <button type="button" class="link-button" onclick={() => toggle(entry.key)}>
          {expanded[entry.key] ? tr('devices.showLess') : tr('devices.showFullMessage')}
        </button>
      {/if}
    </article>
  {:else if entry.item.type === 'message' && p.role === 'system'}
    <p class="system-message">{String(p.text ?? '')}</p>
  {:else if entry.item.type === 'message'}
    {@const tail = messageTail(p.timestamp_ms, entry.turnDurationMs)}
    <article class:user={p.role === 'user'}>
      <div class="message-head">
        <strong>{p.role === 'user' ? tr('devices.you') : agentName}</strong>
        <span class="head-actions">
          {#if tail}<span class="muted small">{tail}</span>{/if}
          <button class="icon message-copy" title={tr('devices.copyMessage')} aria-label={tr('devices.copyMessage')} onclick={() => void workspaceFiles.copyText(String(p.text ?? ''))}>
            <Icon name="copy" size={12} />
          </button>
        </span>
      </div>
      <div class="markdown" use:externalLinks>{@html renderMessageMarkdown(String(p.text ?? ''))}</div>
    </article>
  {:else if entry.item.type === 'tool_use' && p.relay_tool}
    {@const relay = p.relay_tool}
    {@const created = relayCreatedLabel(relay, p)}
    {@const found = relayFoundSessions(p)}
    {@const content = String(relay.content ?? '')}
    {@const long = isLongRelayContent(content)}
    <article class="relay">
      <div class="relay-head">
        <button type="button" class="relay-title" onclick={() => toggle(entry.key)} aria-expanded={!!expanded[entry.key]}>
          <strong>{tr(relayToolTitleKey(relay))}</strong>
          {#if relay.session_id} → {relayTarget(relay)}{/if}
        </button>
        <span class="head-actions">
          <span class="muted small" class:error-text={p.status === 'error'}>{deliveryLabel(p)}</span>
          {#if content}
            <button class="icon message-copy" title={tr('devices.copyMessage')} aria-label={tr('devices.copyMessage')} onclick={() => void workspaceFiles.copyText(content)}>
              <Icon name="copy" size={12} />
            </button>
          {/if}
          <button
            type="button"
            class="icon"
            title={expanded[entry.key] ? tr('devices.hideDetails') : tr('devices.toggleDetails')}
            aria-label={expanded[entry.key] ? tr('devices.hideDetails') : tr('devices.toggleDetails')}
            aria-expanded={!!expanded[entry.key]}
            onclick={() => toggle(entry.key)}
          >
            <Icon name={expanded[entry.key] ? 'chevron-down' : 'chevron-right'} size={13} />
          </button>
        </span>
      </div>
      {#if created}
        <span class="muted small">{tr('devices.relay.created')}: {created}{#if relay.host} · {String(relay.host)}{/if}</span>
      {/if}
      {#if content}
        <div class="content" class:relay-clamped={long && !expanded[entry.key]}>
          <LinkedText text={content} />
        </div>
      {/if}
      {#if long}
        <button type="button" class="link-button" onclick={() => toggle(entry.key)}>
          {expanded[entry.key] ? tr('devices.showLess') : tr('devices.showFullMessage')}
        </button>
      {/if}
      {#if expanded[entry.key]}
        {#if relay.op === 'send'}<p class="muted small">{tr('devices.relay.sendHint')}</p>{/if}
        {#if p.status === 'error'}<p class="error-text small">{tr('devices.relay.failedHint')}</p>{/if}
        {#if found.length > 0}
          <ul class="found-sessions">
            {#each found as title, index (`${entry.key}-found-${index}`)}<li>{title}</li>{/each}
          </ul>
        {/if}
      {/if}
    </article>
  {:else if entry.item.type === 'tool_use'}
    {@render toolStep(entry.item)}
  {:else if entry.item.type === 'task_create' || entry.item.type === 'task_update'}
    {@render taskStep(entry.item)}
  {:else if entry.item.type === 'ask_user_question'}
    {@const questions = entry.item.questions ?? [p]}
    {@const answerable = questions.every((q) => q.question_id && !q.multi_select && q.options?.length)}
    <article class="ask">
      {#each questions as q (q.question_id ?? q.request_id)}
        <strong>{q.header ?? tr('devices.question')}</strong>
        <p>{q.question}</p>
        {#if entry.item.pending && !exited}
          {#if q.request_id && q.options?.some((o: any) => o.option_id)}
            <div class="actions">
              {#each q.options as option}
                <button disabled={sending} onclick={() => command('answer', { request_id: q.request_id, response: { optionId: option.option_id } })}>{option.label}</button>
              {/each}
            </div>
          {:else if answerable}
            <div class="actions" role="radiogroup" aria-label={q.question}>
              {#each q.options as option, index}
                <button
                  role="radio"
                  aria-checked={selections[q.question_id] === index}
                  class:selected={selections[q.question_id] === index}
                  disabled={sending}
                  title={option.description ?? ''}
                  onclick={() => (selections[q.question_id] = index)}
                >{option.label}</button>
              {/each}
            </div>
          {/if}
        {/if}
      {/each}
      {#if !entry.item.pending || exited}
        <p class="muted small">{tr('devices.answered')}</p>
      {:else if answerable}
        <div class="actions">
          <button
            class="primary"
            disabled={sending || questions.some((q) => selections[q.question_id] === undefined)}
            onclick={() => submitAnswers(questions)}
          >{questions.length > 1 ? tr('devices.submitAll') : tr('devices.submit')}</button>
        </div>
      {:else if !questions.some((q) => q.request_id)}
        <p class="muted small">{tr('devices.answerOnDevice')}</p>
      {/if}
    </article>
  {:else if entry.item.type === 'plan_proposed'}
    <article class="ask">
      <strong>{tr('devices.plan')}</strong>
      <div class="markdown" use:externalLinks>{@html renderMessageMarkdown(String(p.plan_md ?? ''))}</div>
      {#if entry.item.pending && !exited}
        <div class="actions">
          <button disabled={sending} onclick={() => command('plan_response', { plan_id: p.plan_id, accept: true })}>{tr('devices.accept')}</button>
          <button disabled={sending} onclick={() => command('plan_response', { plan_id: p.plan_id, accept: false })}>{tr('devices.reject')}</button>
        </div>
      {/if}
    </article>
  {/if}
{/snippet}

{#snippet renderEntries(list: TranscriptEntry[])}
  {#each list as entry (entry.key)}
    {#if entry.kind === 'item'}
      {@render renderItem(entry)}
      {#if entry.item.type !== "tool_use" && Array.isArray(entry.item.payload.images)}<SessionImages images={entry.item.payload.images} deviceId={device.device_id} />{/if}
    {:else if entry.kind === 'group'}
      <div class="tool-group">
        <button type="button" class="disclosure" aria-expanded={!!expanded[entry.key]} onclick={() => toggle(entry.key)}>
          <Icon name={groupIcon(entry)} size={15} />
          <span class="disclosure-title" class:live-text={entry.live}>{groupTitle(entry)}</span>
          <span class="muted small">{toolCountLabel(entry)}</span>
          <Icon name={expanded[entry.key] ? 'chevron-down' : 'chevron-right'} size={14} />
        </button>
        {#if expanded[entry.key]}
          <div class="group-body">
            {#each entry.items as child (child.key)}
              {#if isTask(child)}{@render taskStep(child)}{:else}{@render toolStep(child)}{/if}
            {/each}
          </div>
        {/if}
      </div>
    {:else if entry.kind === 'fold'}
      <button type="button" class="disclosure fold" aria-expanded={!!expanded[entry.key]} onclick={() => toggle(entry.key)}>
        <Icon name="check" size={15} />
        <span class="disclosure-title">{turnFoldTitle(entry, tr)}</span>
        <Icon name={expanded[entry.key] ? 'chevron-down' : 'chevron-right'} size={14} />
      </button>
      {#if expanded[entry.key]}
        <div class="group-body">{@render renderEntries(entry.children)}</div>
      {/if}
    {:else if entry.kind === 'running'}
      <div class="running">
        <span class="running-spin"><Icon name="refresh-cw" size={14} /></span>
        <span>{runningLabel(entry.startTs, now)}</span>
      </div>
    {/if}
  {/each}
{/snippet}

<section class="device-session" class:has-scene={!!remoteSceneBg} aria-label={t('devices.sessionLabel', { device: device.name, session: sessionTitle })}>
  {#if remoteSceneBg}
    <div
      class="device-scene-bg"
      style={remoteSceneBg.image ? `background-image: url("${remoteSceneBg.image}")` : `background: ${remoteSceneBg.background}`}
      aria-hidden="true"
    ></div>
    <div class="device-scene-scrim" aria-hidden="true"></div>
  {/if}
  <header>
    {#if session.avatar_id || session.bot_id}
      <AvatarSprite
        label={sessionTitle}
        compact={true}
        status={busy ? 'running' : exited ? 'error' : 'idle'}
        avatarId={session.avatar_id ?? null}
        backendKey={session.backend_key}
      />
    {:else}
      <Icon name="monitor" size={14} />
    {/if}
    <div class="heading">
      {#if renameOpen}
        <form
          class="rename"
          onsubmit={(event) => {
            event.preventDefault()
            void rename()
          }}
        >
          <input bind:value={renameDraft} maxlength="200" aria-label={tr('devices.renameLabel')} />
          <button type="submit" disabled={sending} title={tr('devices.renameSave')} aria-label={tr('devices.renameSave')}>
            <Icon name="check" size={13} />
          </button>
          <button type="button" disabled={sending} title={tr('devices.cancel')} aria-label={tr('devices.cancel')} onclick={() => (renameOpen = false)}>
            <Icon name="x" size={13} />
          </button>
        </form>
      {:else}
        <strong>{sessionTitle}</strong>
      {/if}
      <span>{device.name}{session.bot_tagline ? ` · ${session.bot_tagline}` : ''} · {session.cwd}</span>
    </div>
    <span class="status {status}">{tr(`devices.status.${['busy', 'idle', 'starting', 'exited'].includes(status) ? status : 'idle'}`)}</span>
    {#if workerScoped && !exited}
      <label class="model" title={tr('devices.switchModel')}>
        <span class="sr-only">{tr('devices.model')}</span>
        <select
          bind:value={modelSelection}
          disabled={sending || modelLoading || modelChanging || status !== 'idle'}
          aria-label={tr('devices.switchModel')}
          onchange={() => void changeModel()}
        >
          {#each modelOptions as model (model.id)}
            <option value={model.id}>{model.label}</option>
          {/each}
        </select>
      </label>
      <button
        class="icon model-refresh"
        title={tr('devices.refreshModels')}
        aria-label={tr('devices.refreshModels')}
        disabled={modelLoading || modelChanging || status !== 'idle'}
        onclick={() => void loadModels()}
      >
        <Icon name="refresh-cw" size={13} />
      </button>
    {/if}
    <button class="icon" title={tr('devices.rename')} aria-label={tr('devices.rename')} onclick={openRename}>
      <Icon name="pencil" size={14} />
    </button>
    <button class="icon danger" title={tr('devices.delete')} aria-label={tr('devices.delete')} onclick={() => (deleteOpen = true)}>
      <Icon name="trash-2" size={14} />
    </button>
    <button class="icon" title={tr('devices.close')} aria-label={tr('devices.close')} onclick={onClose}>
      <Icon name="x" size={14} />
    </button>
  </header>

  <div
    class="transcript"
    role="log"
    bind:this={transcript}
    onscroll={onScroll}
    ontouchstart={onTouchStart}
    ontouchmove={onTouchMove}
    ontouchend={onTouchEnd}
    ontouchcancel={onTouchEnd}
  >
    {#if !loaded}
      <p class="muted center">{tr('devices.loading')}</p>
    {:else if entries.length === 0}
      <p class="muted center">{tr('devices.emptyHistory')}</p>
    {/if}
    {@render renderEntries(entries)}
  </div>

  <DeviceSubagentsPill
    {session}
    {sessions}
    onOpenSession={(id) => {
      const child = sessions.find((row) => row.id === id)
      if (child) onOpenSession?.(child)
    }}
  />
  {#if error}<p class="error" role="alert">{error}</p>{/if}
  <form class="composer" onsubmit={(e) => { e.preventDefault(); void send() }}>
    {#if attachments.length > 0}
      <div class="attachment-strip">
        {#each attachments as path (path)}
          <span class="attachment-chip" title={path}>
            <Icon name="file-text" size={12} />
            <span>{monitorAttachmentName(path)}</span>
            <button
              type="button"
              class="attachment-remove"
              title={tr('devices.removeAttachment')}
              aria-label={tr('devices.removeAttachment')}
              onclick={() => (attachments = attachments.filter((item) => item !== path))}
            ><Icon name="x" size={11} /></button>
          </span>
        {/each}
      </div>
    {/if}
    <div class="composer-row">
      {#if workerScoped}
        <button
          type="button"
          class="icon attach-files"
          title={tr('devices.attachFiles')}
          aria-label={tr('devices.attachFiles')}
          disabled={sending || uploadingAttachments || exited || attachments.length >= MAX_MONITOR_ATTACHMENTS}
          onclick={() => void attachFiles()}
        >
          <Icon name={uploadingAttachments ? 'refresh-cw' : 'paperclip'} size={15} class={uploadingAttachments ? 'spin' : ''} />
        </button>
      {/if}
      <textarea
        bind:this={composer}
        bind:value={draft}
        onkeydown={onComposerKey}
        disabled={exited}
        placeholder={exited ? tr('devices.exited') : t('devices.placeholder', { device: device.name })}
        aria-label={t('devices.placeholder', { device: device.name })}
      ></textarea>
      {#if busy}
        <button
          type="button"
          disabled={sending || stopRequested}
          aria-busy={stopRequested}
          onclick={() => void stop()}
        >{stopRequested ? tr('devices.stopping') : tr('devices.stop')}</button>
      {/if}
      <button type="submit" class="primary" disabled={sending || uploadingAttachments || exited || (!draft.trim() && attachments.length === 0)}>{tr('devices.send')}</button>
    </div>
  </form>
</section>

{#if deleteOpen}
  <ConfirmDialog
    title={tr('devices.deleteTitle')}
    message={tr('devices.deleteMessage', { title: sessionTitle })}
    confirmLabel={tr('devices.deleteConfirm')}
    cancelLabel={tr('devices.cancel')}
    danger
    onConfirm={remove}
    onClose={() => { if (!deleting) deleteOpen = false }}
  />
{/if}

<style>
  .device-session { position: absolute; inset: 0; bottom: var(--bottom-terminal-h, 0px); z-index: 2; display: flex; flex-direction: column; padding-top: 44px; color: var(--fg-primary); background: var(--bg-base); font: var(--fs-md) var(--font-ui); isolation: isolate; }
  .device-scene-bg { position: absolute; inset: 0; z-index: -2; background-size: cover; background-position: center; opacity: 0.22; pointer-events: none; }
  .device-scene-scrim { position: absolute; inset: 0; z-index: -1; background: linear-gradient(180deg, color-mix(in srgb, var(--bg-base) 76%, transparent) 0%, color-mix(in srgb, var(--bg-base) 90%, transparent) 100%); pointer-events: none; }
  .device-session.has-scene article { background: color-mix(in srgb, var(--bg-card) 86%, transparent); backdrop-filter: blur(8px); }
  header { display: flex; align-items: center; gap: 10px; padding: 8px 20px; border-bottom: 1px solid var(--bd-default); color: var(--fg-secondary); }
  .heading { display: grid; flex: 1; min-width: 0; }
  .heading strong { overflow: hidden; color: var(--fg-primary); text-overflow: ellipsis; white-space: nowrap; }
  .heading span { overflow: hidden; color: var(--fg-tertiary); font-size: var(--fs-xs); text-overflow: ellipsis; white-space: nowrap; }
  .rename { display: flex; align-items: center; gap: 2px; min-width: 0; }
  .rename input { flex: 1; min-width: 0; height: 26px; padding: 0 7px; border: 1px solid var(--bd-focus); border-radius: var(--rad-sm); background: var(--bg-input); color: var(--fg-primary); font: var(--fs-sm) var(--font-ui); outline: none; }
  .status { padding: 2px 8px; border-radius: 999px; background: var(--bg-chip); font-size: var(--fs-xs); }
  .model { display: flex; min-width: 0; max-width: min(220px, 24vw); }
  .model select { width: 100%; height: 28px; min-width: 0; padding: 0 26px 0 8px; border: 1px solid var(--bd-default); border-radius: var(--rad-sm); background: var(--bg-input); color: var(--fg-primary); font: var(--fs-xs) var(--font-mono); text-overflow: ellipsis; }
  .model select:disabled { opacity: .65; }
  .model-refresh:disabled { opacity: .5; cursor: default; }
  .sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
  .status.busy { color: var(--st-busy); }
  .status.idle { color: var(--st-ok); }
  .status.exited { color: var(--fg-tertiary); }
  .transcript { flex: 1; min-height: 0; overflow: auto; padding: 20px; overscroll-behavior-y: contain; }
  article { max-width: 860px; margin: 0 auto 12px; padding: 12px 16px; border: 1px solid var(--bd-default); border-radius: var(--rad-lg); background: var(--bg-card); }
  article.user { background: var(--bg-base); }
  article.relay { border-color: var(--acc-soft); background: var(--bg-base); }
  details.report { max-width: 860px; margin: 0 auto 12px; padding: 8px 14px; border: 1px dashed var(--bd-default); border-radius: var(--rad-lg); background: var(--bg-base); color: var(--fg-secondary); }
  details.report summary { display: flex; align-items: center; gap: 6px; cursor: pointer; font-size: var(--fs-sm); }
  details.report summary .muted { margin-left: auto; }
  details.report .markdown { margin-top: 6px; color: var(--fg-primary); }
  article.ask { border-color: var(--st-warn); }
  .relay-head, .message-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 2px; }
  .relay-head > span:first-child { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .message-copy { flex-shrink: 0; color: var(--fg-tertiary); opacity: 0; }
  article:hover .message-copy, article:focus-within .message-copy { opacity: 1; }
  .content { margin-top: 8px; line-height: 1.6; white-space: pre-wrap; overflow-wrap: anywhere; }
  .relay-clamped { display: -webkit-box; overflow: hidden; -webkit-line-clamp: 3; line-clamp: 3; -webkit-box-orient: vertical; }
  .markdown { margin-top: 8px; line-height: 1.6; overflow-wrap: anywhere; }
  .markdown :global(p) { margin: 0 0 8px; }
  .markdown :global(p:last-child) { margin-bottom: 0; }
  .markdown :global(pre) { max-height: 420px; overflow: auto; margin: 8px 0; padding: 10px; border-radius: var(--rad-sm); background: var(--bg-pre); font: var(--fs-xs) var(--font-mono); white-space: pre; }
  .markdown :global(code) { font-family: var(--font-mono); font-size: var(--fs-xs); }
  .markdown :global(:not(pre) > code) { padding: 1px 4px; border-radius: 4px; background: var(--bg-pre); }
  .markdown :global(a) { color: var(--acc); text-decoration: underline; text-underline-offset: 2px; }
  .markdown :global(ul), .markdown :global(ol) { margin: 6px 0; padding-left: 22px; }
  .markdown :global(blockquote) { margin: 8px 0; padding-left: 10px; border-left: 3px solid var(--bd-default); color: var(--fg-secondary); }
  .markdown :global(table) { border-collapse: collapse; }
  .markdown :global(th), .markdown :global(td) { padding: 4px 8px; border: 1px solid var(--bd-default); }
  .disclosure { display: flex; align-items: center; gap: 8px; width: 100%; max-width: 860px; margin: 2px auto; padding: 6px 2px; border: 0; border-radius: var(--rad-sm); background: transparent; color: var(--fg-secondary); text-align: left; }
  .disclosure:hover:not(:disabled) { background: var(--bg-hover); }
  .disclosure-title { flex: 1; min-width: 0; overflow: hidden; color: var(--fg-secondary); font-size: var(--fs-sm); font-weight: 500; text-overflow: ellipsis; white-space: nowrap; }
  .live-text { color: var(--acc); }
  .group-body { max-width: 846px; margin: 0 auto 6px; padding-left: 13px; border-left: 1px solid var(--bd-default); }
  .tool-step { margin: 1px 0; }
  .tool-step-head { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 32px; padding: 4px 2px; border: 0; background: transparent; color: var(--fg-secondary); text-align: left; }
  .tool-step-head:hover:not(:disabled) { background: var(--bg-hover); }
  .tool-step-head:disabled { opacity: 1; cursor: default; }
  .tool-label { flex: 1; min-width: 0; overflow: hidden; color: var(--fg-primary); font: var(--fs-xs) var(--font-mono); text-overflow: ellipsis; white-space: nowrap; }
  .tool-state { flex-shrink: 0; display: grid; place-items: center; color: var(--fg-tertiary); }
  .tool-state.running { color: var(--acc); animation: spin 1s linear infinite; }
  .tool-state.failed { color: var(--st-err); }
  .task-step { display: flex; align-items: center; gap: 8px; min-height: 32px; padding: 4px 2px; color: var(--fg-primary); font-size: var(--fs-sm); }
  .task-step :global(.task-spin) { animation: spin 1s linear infinite; }
  .task-done { text-decoration: line-through; opacity: .7; }
  .running { display: flex; align-items: center; gap: 10px; max-width: 860px; margin: 4px auto; padding: 10px 2px; color: var(--acc); font-size: var(--fs-sm); font-weight: 600; }
  .running-spin { display: grid; place-items: center; animation: spin 1s linear infinite; }
  .link-button { padding: 2px 0; border: 0; background: transparent; color: var(--acc); font: inherit; font-size: var(--fs-xs); text-align: left; }
  .link-button:hover:not(:disabled) { background: transparent; text-decoration: underline; }
  .relay-title { flex: 1; min-width: 0; padding: 0; border: 0; background: transparent; color: var(--fg-primary); font: inherit; text-align: left; }
  .relay-title:hover:not(:disabled) { background: transparent; }
  .head-actions { display: inline-flex; align-items: center; gap: 6px; flex-shrink: 0; }
  .found-sessions { margin: 8px 0 0; padding-left: 20px; color: var(--fg-secondary); font-size: var(--fs-sm); }
  .system-message { max-width: 860px; margin: 8px auto; color: var(--fg-tertiary); font-size: var(--fs-xs); text-align: center; }
  .muted { color: var(--fg-tertiary); }
  .small { font-size: var(--fs-xs); }
  .center { text-align: center; }
  .error-text { color: var(--st-err); }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
  button { padding: 6px 14px; border: 1px solid var(--bd-default); border-radius: var(--rad-md); background: var(--bg-card); color: var(--fg-primary); font: inherit; font-size: var(--fs-sm); cursor: pointer; }
  button:hover:not(:disabled) { background: var(--bg-hover); }
  button:disabled { opacity: .5; cursor: default; }
  button.icon { display: grid; place-items: center; width: 28px; height: 28px; padding: 0; border: 0; background: transparent; }
  button.icon.danger:hover:not(:disabled) { color: var(--st-err); }
  button.selected { border-color: var(--acc); background: var(--acc-soft); }
  button.primary { border-color: var(--acc); background: var(--action); color: var(--fg-on-accent); }
  button:focus-visible, textarea:focus-visible { outline: 2px solid var(--bd-focus); outline-offset: 2px; }
  .error { margin: 0; padding: 6px 20px; color: var(--st-err); font-size: var(--fs-sm); }
  .composer { display: flex; flex-direction: column; gap: 8px; padding: 12px 20px; border-top: 1px solid var(--bd-default); }
  .composer-row { display: flex; align-items: flex-end; gap: 8px; min-width: 0; }
  .attachment-strip { display: flex; flex-wrap: wrap; gap: 6px; }
  .attachment-chip { display: inline-flex; align-items: center; gap: 5px; min-width: 0; max-width: 260px; height: 26px; padding: 0 4px 0 8px; border: 1px solid var(--bd-default); border-radius: var(--rad-sm); background: var(--bg-chip); color: var(--fg-secondary); font-size: var(--fs-xs); }
  .attachment-chip > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .attachment-remove { display: grid; place-items: center; width: 20px; height: 20px; padding: 0; border: 0; background: transparent; color: var(--fg-tertiary); }
  .attachment-remove:hover { color: var(--fg-primary); }
  .attach-files { flex-shrink: 0; }
  .attach-files :global(.spin) { animation: spin 1s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  textarea { flex: 1; min-height: 44px; max-height: 200px; padding: 10px 12px; border: 1px solid var(--bd-default); border-radius: var(--rad-md); background: var(--bg-input); color: inherit; font: inherit; resize: vertical; }
</style>
