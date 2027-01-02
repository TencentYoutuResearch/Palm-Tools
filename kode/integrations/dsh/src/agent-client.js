// @include helpers.js
// @include model-selection-memory.js
window.__ModuleLoader__.load({ id: '@kode/dsh', factory(require) {
  // @include locale.js
  const React = require('react'), nativeCreateElement = React.createElement
  const h = (type, props, ...children) => nativeCreateElement(type, kodeTextProps(props, children.length > 0), ...children.map(kodeText))
  const { createPortal } = require('react-dom')
  const { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback, useSyncExternalStore } = React
  const CARD_SECTIONS = 'conversation.session.panel.section'
  const CARD_ENVIRONMENT = 'conversation.session.panel.environment.row'
  const { QuotePreview, UserMessageBubble, DisclosureRow, TextShimmer, FileTypeIcon, IconEyeOffOutlineRegular, IconCopyOutlineRegular, IconPaperclipOutlineRegular, ReferenceChip, UserTextRun, IconMicrophoneOutlineRegular, Menu, Modal, Button, Toast, Tooltip, useModalLayer, Switch, Checkbox, Input, InlineEditor, SegmentedControl, SegmentedTabs, Pill, Tag, HoverCard, RiskConfirmation, MenuSurface, MenuGroup, ShortcutKeys, ImageLightbox, ZoomControls, MarkdownDelegateProvider, useMarkdownDelegate, MarkdownText, extractMarkdownPlainText, TerminalBlock, FishLogo, BrandWordmark, StateDot, IconApiOutlineRegular, IconEditOutlineRegular, IconChevronDownOutlineRegular, IconChevronLeftOutlineRegular, IconAgentPresetOutlineRegular, IconAgentPresetOutlineMedium, IconSparkleRegular, IconSparkleMedium, IconShieldOutlineRegular, IconShieldOutlineMedium, IconNewChatOutlineMedium, IconHubOutlineMedium, MenuItemButton, IconFolderCloseRegular, IconFolderOpenRegular, IconPlusOutlineRegular, IconGlobeOutlineRegular, IconPaperPlaneOutlineRegular, IconMailReadOutlineRegular, IconPauseOutlineRegular, IconPlayOutlineRegular, IconCloseOutlineRegular, IconGoalOutlineRegular, IconCheckOutlineRegular, IconClockOutlineRegular, IconSearchOutlineRegular, IconLoadingOutlineRegular, IconUsersOutlineRegular, IconWarningOutlineRegular, IconBranchOutlineRegular, IconBranchOutlineMedium, IconChevronRightOutlineRegular, IconDatabaseOutlineRegular, IconDataOutlineMedium, IconSkillOutlineRegular, IconLinkOutlineRegular, IconGaugeOutlineRegular, IconInfoOutlineRegular, IconRemoteConnectionOutlineRegular, IconRemoteConnectionOutlineMedium, IconPersonalizationOutlineRegular, IconPersonalizationOutlineMedium, IconArchiveOutlineMedium, IconPluginPinwheelOutlineRegular, IconUserOutlineRegular, IconUserOutlineMedium, IconRefreshOutlineRegular, IconDownloadOutlineRegular, IconSettingsOutlineRegular, IconSettingsOutlineMedium, IconCheckCircleOutlineRegular, IconTrashOutlineRegular, IconSlidersTwoOutlineRegular, IconChecklistOutlineRegular, IconHubOutlineRegular } = require('@deepseek-ai/dsh-client-ui-primitives')
  // Centralized DSH primitive registry so every included section shares the
  // same upstream controls without unused-binding lint drift.
  const kodeDshPrimitives = Object.freeze({ Switch, Checkbox, Input, InlineEditor, SegmentedControl, SegmentedTabs, Pill, Tag, HoverCard, RiskConfirmation, MenuSurface, MenuGroup, ShortcutKeys, ImageLightbox, ZoomControls })
  void kodeDshPrimitives
  // MarkdownDelegateProvider reads these lazily; getters keep the object identity stable
  // while every read observes the active locale instead of the boot-time language.
  const markdownToolbarLabels = { get codeLabel() { return kodeT('代码') }, get wrapLabel() { return kodeT('自动换行') }, get unwrapLabel() { return kodeT('取消自动换行') } }
  const markdownLabels = { code: { get copyLabel() { return kodeT('复制') }, get copiedLabel() { return kodeT('已复制') }, toolbarLabels: markdownToolbarLabels }, get footnotes() { return kodeT('脚注') } }
  const parseSessionIntentTitle = /* @parseSessionIntentTitle */ null
  // @include session-intent-badge.js
  // @include agent-directory.js
  // @include composer-height-guard.js
  // @include composer.js
  // @include quote-reply.js
  /* @localMarkdownFileLinks */
  // @include html-external-open.js
  // @include media-references.js
  // @include composer-arrow-guard.js
  // @include session-appearance.js
  // @include ui-primitives.js
  // @include agent-controls.js
  // @include host-settings.js
  // @include integration-hub.js
  // @include agy-mcp-terminal.js
  // @include cli-access-ui.js
  // @include goal.js
  // @include desktop-navigation.js
  // @include bot-status.js
  // @include bot-profile.js
  // @include partner-topbar.js
  // @include bot-watches.js
  // @include bot-connectors.js
  // @include bot-board.js
  // @include proposal-inbox.js
  const PaConversationBoundary = React.Component ? class extends React.Component {
    state = { failed: false }
    static getDerivedStateFromError() { return { failed: true } }
    render() { return this.state.failed ? this.props.fallback : this.props.children }
  } : ({ children }) => children
  // @include composer-attachments.js
  // @include pa-decision-receipts.js
  // @include pa-quote.js
  // @include pa-evolution-cards.js
  // @include pa-cockpit.js
  // @include pa-partner.js
  // @include onboarding-style.js
  // @include onboarding.js
  // @include activity-center.js
  let openHubPage
  // @include bots-page.js
  // @include capability-hub.js
  // @include wecom-settings.js
  // @include tapd-settings.js
  // @include memory-graph-model.js
  // @include memory-sphere.js
  // @include memory-graph.js
  // @include memory-git.js
  // @include memory-audit.js
  // @include memory-page.js
  // @include desktop-panels.js
  // @include delegation-settings.js
  // @include delegation-roles-card.js
  // @include settings-page.js
  // @include agent-appearance-and-model.js
  // @include session-lifecycle-tree.js
  // @include workspace-sidebar.js
  // @include worktrees-page.js
  // @include input-presentation.js
  // @include mentions.js
  // @include image-lightbox.js
  // @include shared-conversation.js
  // @include account-devices.js
  // @include attachment-previews.js
  // @include internal-messages.js
  // @include session-images-view.js
  // @include session-messaging.js
  // @include session-panel.js
  // @include window-title.js
  // @include subagents-pill.js
  // @include remote-device-conversation.js
  // @include git-changes.js
  function parseFloatingSidebarExpandedWidth(frame) {
    if (!frame || frame.hasAttribute('data-sidebar-collapsed') || frame.hasAttribute('data-sidebar-drawer')) return null
    const match = /^\s*([0-9]+(?:\.[0-9]+)?)px\b/.exec(frame.style?.gridTemplateColumns || '')
    if (!match) return null
    const track = Number(match[1])
    if (!Number.isFinite(track) || track <= 0) return null
    return `${Math.max(200, Math.round(track - 44))}px`
  }
  function parseFloatingRightbarInset(frame) {
    if (!frame
      || frame.hasAttribute('data-sidebar-drawer')
      || frame.hasAttribute('data-rightbar-collapsed')
      || frame.hasAttribute('data-rightbar-fullscreen')) {
      return '0px'
    }
    let panel = null
    if (typeof frame.querySelectorAll === 'function') {
      for (const candidate of frame.querySelectorAll('[data-sidebar-right-panel="push"][data-sidebar-right-open]')) {
        if (!candidate.closest?.('[hidden]')) {
          panel = candidate
          break
        }
      }
    } else if (typeof frame.querySelector === 'function') {
      const candidate = frame.querySelector('[data-sidebar-right-panel="push"][data-sidebar-right-open]')
      if (candidate && !candidate.closest?.('[hidden]')) panel = candidate
    }
    let track = 0
    if (panel) {
      const rectW = panel.getBoundingClientRect?.().width ?? 0
      if (Number.isFinite(rectW) && rectW > 0) {
        track = rectW
      } else {
        const panelW = panel.style?.getPropertyValue?.('--dsh-sidebar-right-panel-width')
          || (typeof getComputedStyle === 'function' ? getComputedStyle(panel).width : '')
        const m = /^([0-9]+(?:\.[0-9]+)?)px$/i.exec(String(panelW || '').trim())
        if (m) track = Number(m[1])
      }
    }
    if (!Number.isFinite(track) || track <= 0) {
      const cols = String(frame.style?.gridTemplateColumns || '').trim()
      const minmaxMatch = /minmax\(\s*0(?:px)?\s*,\s*([0-9]+(?:\.[0-9]+)?)px\s*\)\s*$/i.exec(cols)
      if (minmaxMatch) {
        track = Number(minmaxMatch[1])
        const frameW = frame.getBoundingClientRect?.().width || frame.clientWidth || 0
        if (Number.isFinite(frameW) && frameW > 0) {
          const sbMatch = /^\s*([0-9]+(?:\.[0-9]+)?)px\b/.exec(cols)
          const centerMatch = /minmax\(\s*([0-9]+(?:\.[0-9]+)?)(?:px)?\s*,\s*1fr\s*\)/i.exec(cols)
          const sbTrack = sbMatch ? Number(sbMatch[1]) : 0
          const centerMin = centerMatch ? Number(centerMatch[1]) : 0
          track = Math.min(track, Math.max(0, frameW - sbTrack - centerMin))
        }
      } else if (cols) {
        const parts = cols.split(/\s+/)
        if (parts.length >= 3) {
          const plainMatch = /^([0-9]+(?:\.[0-9]+)?)px$/i.exec(parts[parts.length - 1])
          if (plainMatch) track = Number(plainMatch[1])
        }
      }
    }
    if (!Number.isFinite(track) || track <= 0) return '0px'
    return `calc(${Math.round(track)}px + 8px)`
  }
  function installFloatingSidebarWidthSync(ctx) {
    if (typeof document === 'undefined' || typeof document.querySelector !== 'function' || typeof MutationObserver === 'undefined') return
    ctx.effect(() => {
      if (document.documentElement?.hasAttribute?.('data-windows-titlebar')) return
      const SLOT_ROOT_SELECTOR = '[data-slot="root"]'
      const FRAME_SELECTOR = '[data-slot="root"] > [class$="_frame"]'
      const SIDEBAR_TOGGLING_ATTR = 'data-kode-sidebar-toggling'
      let slotRoot = null, frame = null, frameObserver = null, rightbarObserver = null, frameResizeObserver = null, rootObserver = null, mountObserver = null, syncRafId = 0
      let lastCollapsed = false, lastRightbarCollapsed = false
      const cancelScheduledSync = () => {
        if (!syncRafId) return
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(syncRafId)
        syncRafId = 0
      }
      const syncSidebarTogglingAttr = () => {
        if (!frame) return
        const collapsed = frame.hasAttribute('data-sidebar-collapsed')
        const rightbarCollapsed = frame.hasAttribute('data-rightbar-collapsed')
        const animating = frame.hasAttribute('data-animating')
        const collapsedChanged = collapsed !== lastCollapsed
        const rightbarChanged = rightbarCollapsed !== lastRightbarCollapsed
        lastCollapsed = collapsed
        lastRightbarCollapsed = rightbarCollapsed
        if ((collapsedChanged || rightbarChanged) && animating) {
          frame.setAttribute?.(SIDEBAR_TOGGLING_ATTR, '')
        } else if (!animating && frame.hasAttribute(SIDEBAR_TOGGLING_ATTR)) {
          frame.removeAttribute?.(SIDEBAR_TOGGLING_ATTR)
        }
      }
      const sync = () => {
        if (!frame) return
        const next = parseFloatingSidebarExpandedWidth(frame)
        if (next && frame.style.getPropertyValue('--kode-float-sidebar-expanded-width') !== next) {
          frame.style.setProperty('--kode-float-sidebar-expanded-width', next)
        }
        const rightInset = parseFloatingRightbarInset(frame)
        if (frame.style.getPropertyValue('--kode-float-right-inset') !== rightInset) {
          frame.style.setProperty('--kode-float-right-inset', rightInset)
        }
      }
      const scheduleSync = () => {
        syncSidebarTogglingAttr()
        if (typeof requestAnimationFrame !== 'function') {
          sync()
          return
        }
        if (syncRafId) return
        syncRafId = requestAnimationFrame(() => {
          syncRafId = 0
          sync()
        })
      }
      const attachFrame = target => {
        if (target === frame) return
        cancelScheduledSync()
        if (frame?.hasAttribute?.(SIDEBAR_TOGGLING_ATTR)) frame.removeAttribute?.(SIDEBAR_TOGGLING_ATTR)
        frameObserver?.disconnect()
        frameObserver = null
        rightbarObserver?.disconnect()
        rightbarObserver = null
        frameResizeObserver?.disconnect()
        frameResizeObserver = null
        frame = target || null
        if (!frame) return
        lastCollapsed = frame.hasAttribute('data-sidebar-collapsed')
        lastRightbarCollapsed = frame.hasAttribute('data-rightbar-collapsed')
        sync()
        const rightbarHost = typeof frame.querySelector === 'function'
          ? frame.querySelector('[data-rightbar-col], [class$="_rightbarCol"]')
          : null
        if (rightbarHost) {
          rightbarObserver = new MutationObserver(scheduleSync)
          rightbarObserver.observe(rightbarHost, {
            attributes: true,
            childList: true,
            subtree: true,
            attributeFilter: ['style', 'data-sidebar-right-open', 'data-sidebar-right-panel', 'hidden'],
          })
        }
        if (typeof ResizeObserver === 'function' && typeof frame.getBoundingClientRect === 'function') {
          frameResizeObserver = new ResizeObserver(scheduleSync)
          frameResizeObserver.observe(frame)
        }
        frameObserver = new MutationObserver(scheduleSync)
        frameObserver.observe(frame, {
          attributes: true,
          attributeFilter: ['style', 'data-sidebar-collapsed', 'data-sidebar-drawer', 'data-rightbar-collapsed', 'data-rightbar-fullscreen', 'data-animating'],
        })
      }
      const syncFromRoot = () => {
        attachFrame(document.querySelector(FRAME_SELECTOR))
      }
      const attachRoot = root => {
        if (!root || root === slotRoot) return
        rootObserver?.disconnect()
        slotRoot = root
        rootObserver = new MutationObserver(syncFromRoot)
        rootObserver.observe(slotRoot, { childList: true })
        syncFromRoot()
      }
      const probe = () => {
        const root = document.querySelector(SLOT_ROOT_SELECTOR)
        if (!root) return
        attachRoot(root)
        mountObserver?.disconnect()
        mountObserver = null
      }
      probe()
      if (!slotRoot && (document.body || document.documentElement)) {
        mountObserver = new MutationObserver(probe)
        mountObserver.observe(document.body || document.documentElement, { childList: true, subtree: true })
      }
      return () => {
        cancelScheduledSync()
        if (frame?.hasAttribute?.(SIDEBAR_TOGGLING_ATTR)) frame.removeAttribute?.(SIDEBAR_TOGGLING_ATTR)
        frameObserver?.disconnect()
        rightbarObserver?.disconnect()
        frameResizeObserver?.disconnect()
        rootObserver?.disconnect()
        mountObserver?.disconnect()
      }
    }, 'kode.float-sidebar-width')
  }
  return { inject: ['slots', 'locale', 'sessions', 'remote', 'remote.agentPresets', 'kodeNotifications', 'kodeInterface', 'uiSession', 'uiSession.sessionStatus'], apply(ctx) {
    installKodeLocale(ctx)
    installSessionListAdapter(ctx)
    composerArrowGuard.install(ctx)
    installCmdClickTracker(ctx)
    installFloatingSidebarWidthSync(ctx)
    ctx.provide('kodeActivity', globalActivity)
    installGlobalActivitySubscriptions(ctx)
    avatarContext = ctx
    installReadingMaskSync(ctx)
    ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: 'kode-media-preview' }, FloatingMediaPreview))
    ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: 'kode-setup' }, OnboardingRoot))
    ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: 'kode-external-open-notice' }, ExternalOpenNotice))
    installKodeImageZoom(ctx)
    ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: 'kode-avatar-dialog' }, AvatarDialog))
    ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: 'kode-window-title', inject: () => ({ slots: ctx.slots }) }, WindowTitleSync))
    ctx.inject(['kodeTransport'], scope => {
      if (!scope.kodeTransport) return
      transport = scope.kodeTransport
      scope.effect(() => {
        const onRuntimeChange = host => {
          for (const [key, store] of stores) if (key.startsWith(`${host}:`)) store.refreshIfObserved()
        }
        const notifications = ctx.get?.('kodeNotifications') ?? ctx.kodeNotifications
        let events, stopRuntimes
        const connect = () => {
          events?.close(); events = undefined
          if (stopRuntimes) return
          if (typeof notifications?.onRuntimesChanged === 'function') {
            stopRuntimes = notifications.onRuntimesChanged(host => { if (host === transport?.current) onRuntimeChange(host) })
            return
          }
          if (typeof EventSource === 'undefined') return
          const host = transport.current
          events = new EventSource(transport.path(`${API}/runtimes`))
          events.onmessage = () => onRuntimeChange(host)
        }
        let current = transport.current
        const unsubscribe = transport.subscribe(() => {
          if (current === transport.current) return
          current = transport.current; stagedAgent = undefined; connect()
          resetMentionsCache(current)
          if (current === 'local' && !botsSnapshot.data && !botsPending) void refreshBots()
          void refreshWorkspaceDirectory(); refreshProjectHostReaders()
          if (nameListeners.size && !document.hidden) void refreshNames()
        })
        connect()
        // The local Host relays directory changes from its SSH portals too.
        // Prefer the notification stream the window already holds; a separate
        // `/api/kode/runtimes` EventSource would take another of the page's six
        // HTTP/1.1 connections from media and API reads.
        const DIRECTORY_CHANGED_DEBOUNCE_MS = 200
        const DIRECTORY_CHANGED_MAX_WAIT_MS = 600
        let revision = 0
        let alignTimer, alignBurstStart = 0, pendingNamesRefresh = false
        const cancelAlignTimer = () => {
          if (alignTimer !== undefined) {
            clearTimeout(alignTimer)
            alignTimer = undefined
          }
          alignBurstStart = 0
        }
        const disposeAlignTimer = () => {
          cancelAlignTimer()
          pendingNamesRefresh = false
        }
        const runAlign = () => {
          const shouldRefreshNames = pendingNamesRefresh
          cancelAlignTimer()
          pendingNamesRefresh = false
          void refreshWorkspaceDirectory({ invalidated: true })
          void refreshSessionTree({ force: true, invalidated: true })
          if (shouldRefreshNames && typeof nameListeners !== 'undefined' && nameListeners.size && !globalThis.document?.hidden) {
            void refreshNames({ minIntervalMs: NAMES_EVENT_THROTTLE_MS })
          }
        }
        const align = () => { runAlign() }
        const scheduleAlign = ({ names = false } = {}) => {
          if (names) pendingNamesRefresh = true
          const now = Date.now()
          if (!alignBurstStart) alignBurstStart = now
          const remaining = DIRECTORY_CHANGED_MAX_WAIT_MS - (now - alignBurstStart)
          if (alignTimer !== undefined) {
            clearTimeout(alignTimer)
            alignTimer = undefined
          }
          if (remaining <= 0) {
            runAlign()
            return
          }
          alignTimer = setTimeout(runAlign, Math.min(DIRECTORY_CHANGED_DEBOUNCE_MS, remaining))
        }
        const visible = () => { if (!document.hidden) align() }
        const wakeEvents = ['focus', 'online', 'kode-system-resume']
        for (const event of wakeEvents) globalThis.window?.addEventListener?.(event, align)
        globalThis.document?.addEventListener?.('visibilitychange', visible)
        const changed = (next, options) => {
          if (!Number.isSafeInteger(next) || next <= revision) return false
          revision = next
          scheduleAlign(options)
          return true
        }
        let directory, stopDirectory, deadline, reconnect, heartbeatTimeouts = 0
        const openDirectory = () => {
          directory = new EventSource(transport.path('/api/kode/runtimes', 'local'))
          const source = directory
          const expectHeartbeat = () => {
            clearTimeout(deadline)
            deadline = setTimeout(() => {
              source.close()
              console.warn('Kode directory SSE heartbeat timeouts', ++heartbeatTimeouts)
              reconnect = setTimeout(openDirectory, 1000)
            }, 45000)
          }
          source.onopen = () => { revision = 0; expectHeartbeat(); align() }
          source.addEventListener('heartbeat', expectHeartbeat)
          source.addEventListener('directory_changed', event => {
            expectHeartbeat()
            const next = JSON.parse(event.data).revision
            changed(next, { names: true })
          })
          expectHeartbeat()
        }
        if (typeof notifications?.onDirectoryChanged === 'function') {
          stopDirectory = notifications.onDirectoryChanged((host, data) => {
            if (host !== 'local') return
            // Revision 0 is sent on every (re)connection, like `onopen` below.
            if (data?.revision === 0) { revision = 0; align(); return }
            changed(data?.revision)
          })
        } else if (typeof EventSource !== 'undefined') {
          openDirectory()
        }
        return () => {
          disposeAlignTimer()
          if (deadline !== undefined) clearTimeout(deadline)
          if (reconnect !== undefined) clearTimeout(reconnect)
          for (const event of wakeEvents) globalThis.window?.removeEventListener?.(event, align)
          globalThis.document?.removeEventListener?.('visibilitychange', visible)
          directory?.close(); stopDirectory?.(); events?.close(); stopRuntimes?.(); unsubscribe(); transport = undefined
        }
      }, 'kode.transport-binding')
    })
    ctx.slots.inject('conversation.input.activity', () => {
      const seat = 'conversation.input.activity', adapted = new Map()
      const install = () => {
        for (const entry of ctx.slots.entries(seat)) {
          if (adapted.has(entry)) continue
          const native = entry.component
          const wrapper = props => props.useSpeechReadiness
            ? h(VoiceProviderChoice, { ...props, native }) : h(native, props)
          adapted.set(entry, { native, wrapper }); entry.component = wrapper
        }
      }
      const unsubscribe = ctx.slots.subscribe(seat, install); install()
      return () => { unsubscribe(); for (const [entry, { native, wrapper }] of adapted) if (entry.component === wrapper) entry.component = native }
    })
    installInputPresentation(ctx)
    installMentionsEnhancement(ctx)
    installQuoteReply(ctx)
    for (const seat of ['conversation.input.dock', 'conversation.composer.bar']) ctx.slots.inject(seat, () => {
      const adapted = new Map()
      const install = () => {
        for (const entry of ctx.slots.entries(seat)) {
          if (seat === 'conversation.input.dock' && entry.options.id !== 'queue' || adapted.has(entry)) continue
          const native = entry.component, steering = props => h(SteeringControls, { ...props, native, seat, queueSessions: ctx.sessions, slots: ctx.slots })
          const wrapper = seat === 'conversation.composer.bar' ? props => h(ComposerRecall, { ...props, native: steering }) : steering
          adapted.set(entry, { native, wrapper }); entry.component = wrapper
        }
      }
      const unsubscribe = ctx.slots.subscribe(seat, install); install()
      return () => { unsubscribe(); for (const [entry, { native, wrapper }] of adapted) if (entry.component === wrapper) entry.component = native }
    })
    if (document.addEventListener && document.documentElement) ctx.effect(() => {
      const update = () => document.documentElement.classList.toggle('kode-motion-paused', document.hidden)
      update(); document.addEventListener('visibilitychange', update)
      return () => { document.removeEventListener('visibilitychange', update); document.documentElement.classList.remove('kode-motion-paused') }
    }, 'kode.connection-motion')
    ctx.inject(['sidebarRightTabs'], scope => {
      if (!scope.sidebarRightTabs) return
      scope.effect(() => scope.sidebarRightTabs.register({ id: filePreviewTab, kind: filePreviewTab, multiple: false, priority: 'builtin', title: () => kodeT('文件预览') }), 'kode-file-preview-tab')
      scope.effect(() => scope.slots.inject('sidebar.right.pane.tab', () => scope.slots.register({ name: 'sidebar.right.pane.tab', key: filePreviewTab }, ConversationPreviewTab)), 'kode-file-preview-body')
      scope.effect(() => scope.slots.inject('sidebar.right.pane.tab.title', () => scope.slots.register({ name: 'sidebar.right.pane.tab.title', key: filePreviewTab }, ConversationPreviewTitle)), 'kode-file-preview-title')
      for (const id of [directoryPreviewTab, videoPreviewTab]) {
        scope.effect(() => scope.sidebarRightTabs.register({ id, kind: id, multiple: false, priority: 'builtin', title: () => id === directoryPreviewTab ? kodeT('文件夹预览') : kodeT('视频预览') }), id)
        scope.effect(() => scope.slots.inject('sidebar.right.pane.tab', () => scope.slots.register({ name: 'sidebar.right.pane.tab', key: id }, ConversationPreviewTab)), id + '-body')
        scope.effect(() => scope.slots.inject('sidebar.right.pane.tab.title', () => scope.slots.register({ name: 'sidebar.right.pane.tab.title', key: id }, ConversationPreviewTitle)), id + '-title')
      }
      scope.effect(() => scope.sidebarRightTabs.register({ id: 'kode-goal', kind: 'kode-goal', priority: 'builtin', title: () => 'Goal' }), 'kode-goal-tab')
    })
    loadNativeGoalUi()
    ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({ name: 'conversation.input.dock', id: 'kode-pending-approvals', order: 10, inject: sessionId => ({ sessionId }) }, props => h(LocalApprovals, { ...props, key: props.sessionId })))
    // Above every other input dock strip on the y axis: todo=0, goal=10, queue=20, approvals=10.
    ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({ name: 'conversation.input.dock', id: 'kode-subagents-pill', order: -10, inject: sessionId => ({ sessionId, sessions: ctx.sessions }) }, props => h(LocalSubagentsPill, { ...props, key: props.sessionId })))
    ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({ name: 'conversation.input.dock', id: 'kode-goal-bar', order: 100, locale: 'goal', inject: sessionId => ({ sessionId, sessions: ctx.sessions }) }, GoalBar))
    ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({ name: 'conversation.input.dock', id: 'kode-cli-authorization', order: 1000, inject: sessionId => ({ sessionId, sessions: ctx.sessions }) }, props => h(CliLoginRequiredDock, { ...props, key: props.sessionId })))
    ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name: 'sidebar.right.pane.tab', key: 'kode-goal', inject: sessionId => ({ sessionId, sessions: ctx.sessions }) }, GoalSidebar))
    ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: 'kode-goal' }, () => h(React.Fragment, null, h(IconGoalOutlineRegular, { size: 16 }), 'Goal')))
    installGitChangesSidebar(ctx)
    installSessionPanel(ctx)
    // Kode hosts the web layout as it is: dsh's own desktop layout (data-platform)
    // needs its Electron bridge, so it is not used here. The window drags over the
    // chrome rows that carry data-window-drag (deploy/embed.js).
    ctx.inject(['contextMenus', 'conversation'], scope => { if (scope.contextMenus && scope.conversation) registerMediaMenus(scope) })
    wrapSlot(ctx, 'conversation.user.text.node', entry => entry.options.key === 'folder',
      () => props => h(NativeMediaReference, { ...props, kind: 'directory' }))
    wrapSlot(ctx, 'conversation.user.text.node', entry => entry.options.key === 'file', native => props => {
      const kind = attachmentKind(props.node.data.path)
      return kind === 'file' && (transport?.current ?? 'local') !== 'local'
        ? h(NativeFileReference, { ...props, native }) : h(NativeMediaReference, { ...props, kind })
    })
    wrapSlot(ctx, 'shell.leading', entry => typeof entry.component === 'function', native => props => {
      const snap = useSyncExternalStore(devicesStore.subscribe, devicesStore.getSnapshot)
      const hostState = useTransportHostState()
      return isRemoteDeviceScope(snap, hostState) ? h('div', { className: 'kode-remote-shell-leading' }, h(native, props), h(DeviceSwitcherBar, { wide: false })) : h(native, props)
    })
    wrapSlot(ctx, 'rightbar', entry => typeof entry.component === 'function', native => props => {
      const snap = useSyncExternalStore(devicesStore.subscribe, devicesStore.getSnapshot)
      useEffect(() => { if (snap.activeDeviceId) ctx.get('layout')?.closeRightbar?.() }, [Boolean(snap.activeDeviceId)])
      return snap.activeDeviceId ? null : h(native, props)
    })
    wrapSlot(ctx, 'main.conversation', entry => typeof entry.component === 'function', native => props => h(ConversationNavigation, { ...props, native }))
    wrapSlot(ctx, 'sidebar.settings', entry => typeof entry.component === 'function', native => props => h(KodeSettingsShell, { ...props, native, ctx }))
    wrapSlot(ctx, 'settings.launcher', entry => typeof entry.component === 'function', native => props => h(KodeAccountLauncher, { ...props, native, slots: ctx.slots }))
    ctx.slots.inject('sidebar.session.action', () => ctx.slots.register(
      { name: 'sidebar.session.action', id: 'kode-device-switcher' }, SidebarSessionActions))
    wrapSlot(ctx, 'shell.overlay', entry => entry.options.id === 'workspace.session-rename', native => props => h(RoutedRenameDialog, { ...props, native }))
    wrapSlot(ctx, 'conversation.session.header.actions', entry => entry.options.id === 'subagent-catalog', native => props => h(FilteredSubagentCatalog, { ...props, native }))
    const fallbackHeaderLineage = props => h(HeaderChildParentLineage, { ...props, sessions: ctx.sessions })
    wrapSlot(ctx, 'conversation.session.header.lineage',
      entry => typeof entry.component === 'function' && entry.component !== fallbackHeaderLineage,
      native => props => h(HeaderChildParentLineage, { ...props, sessions: ctx.sessions, native }))
    ctx.slots.inject('conversation.session.header.lineage', () => {
      let dispose, syncing = false
      const sync = () => {
        if (syncing) return
        syncing = true
        try {
          const hasNative = ctx.slots.entries('conversation.session.header.lineage')
            .some(entry => typeof entry.component === 'function' && entry.component !== fallbackHeaderLineage)
          if (hasNative) {
            dispose?.(); dispose = undefined
          } else if (!dispose) {
            dispose = ctx.slots.register({ name: 'conversation.session.header.lineage', priority: 100 }, fallbackHeaderLineage)
          }
        } finally {
          syncing = false
        }
      }
      const unsubscribe = ctx.slots.subscribe('conversation.session.header.lineage', sync)
      sync()
      return () => { unsubscribe(); dispose?.(); dispose = undefined }
    })
    ctx.slots.inject('sidebar.session.row.hover', () => ctx.slots.register({ name: 'sidebar.session.row.hover', id: 'kode-saved-time' }, SavedSessionHover))
    ctx.slots.inject('sidebar.session.row.leading', () => ctx.slots.register({ name: 'sidebar.session.row.leading', id: 'kode-agent-avatar' }, SidebarAgentAvatar))
    ctx.slots.inject('sidebar.session.row.trailing', () => ctx.slots.register({ name: 'sidebar.session.row.trailing', id: 'kode-pending-badge' }, SessionPendingBadge))
    ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({ name: 'sidebar.workspaces.session.menu.item', id: 'kode-avatar', order: 350 }, SessionAvatarMenuItem))
    ctx.slots.inject('conversation.view',()=>{
      let source,original,wrapper
      const restore=()=>{if(source&&source.component===wrapper)source.component=original}
      const install=()=>{
        const entry=ctx.slots.entries('conversation.view').find(entry=>entry.options.id==='chat'&&entry.store)
        if(!entry||entry===source)return
        restore();source=entry;original=entry.component
        const native=original;wrapper=props=>h(InlineFileChat,{...props,native});entry.component=wrapper
      }
      const unsubscribe=ctx.slots.subscribe('conversation.view',install);install()
      return()=>{unsubscribe();restore()}
    })
    // Slot registration is global. Keep the settings slot stable across session
    // swaps so DSH does not restore views on conversation bindings being retired.
    ctx.slots.inject('conversation.view', () => ctx.slots.register({
      name: 'conversation.view', id: 'kode-bot-settings', order: 20, label: () => kodeT('设置'),
      inject: sessionId => ({ sessionId, sessions: ctx.sessions }),
    }, BotSessionSettingsView))
    ctx.effect(() => {
      if (botsSnapshot.data || botsPending || (transport?.current ?? 'local') !== 'local') return
      void refreshBots()
    }, 'kode: load partner roster for an open conversation')
    wrapSlot(ctx, 'conversation.session.header', entry => typeof entry.component === 'function',
      native => props => h(BotSettingsHeader, { ...props, native }))
    wrapSlot(ctx, 'conversation.session', entry => typeof entry.component === 'function', native => props => h(ConversationSessionHost, { ...props, native, sessions: ctx.sessions }))
    // Keep each native seat's injections, locale, reasoning/image children and
    // actions. This also upgrades already imported history without rewriting it.
    ctx.slots.inject('conversation.chat.node', () => {
      const adapted=new Map(), kinds=new Set(['user','steering','context','turn-trigger','assistant-step'])
      const install=()=>{
        for(const entry of ctx.slots.entries('conversation.chat.node')) {
          if(!kinds.has(entry.options.key) || entry.component===RelayTrigger || adapted.has(entry))continue
          const original=entry.component
          const media = props => h(AssistantMediaReferences, { ...props, native: original })
          const wrapper=props=>h(InternalMessageAdapter,{...props,native:entry.options.key === 'assistant-step' ? media : original,kodeSessions:ctx.sessions})
          adapted.set(entry,{original,wrapper});entry.component=wrapper
        }
      }
      const unsubscribe=ctx.slots.subscribe('conversation.chat.node',install);install()
      return()=>{unsubscribe();for(const [entry,{original,wrapper}] of adapted)if(entry.component===wrapper)entry.component=original}
    })
    ctx.slots.inject('sidebar.workspaces', () => {
      let source, original, wrapper
      const restore = () => { if (source && source.component === wrapper) source.component = original }
      const install = () => {
        const native = ctx.slots.entries('sidebar.workspaces').find(entry => entry.store)
        if (!native || native === source) return
        restore(); source = native; original = native.component
        const component = original
        wrapper = props => {
          const snap = useSyncExternalStore(devicesStore.subscribe, devicesStore.getSnapshot)
          return snap.activeDeviceId
            ? remoteWorkspaceSidebar(snap, props.wide)
            : h(FederatedWorkspaceBrowser, { ...props, slots: ctx.slots, native: component })
        }
        native.component = wrapper
      }
      const unsubscribe = ctx.slots.subscribe('sidebar.workspaces', install)
      install()
      return () => { unsubscribe(); restore() }
    })
      ctx.effect(() => {
        const wake = () => {
          if (workspaceListeners.size && !document.hidden) void refreshWorkspaceDirectory({ invalidated: true })
        }
        window.addEventListener?.('focus', wake)
        window.addEventListener?.('online', wake)
        window.addEventListener?.('kode-system-resume', wake)
        document.addEventListener?.('visibilitychange', wake)
        return () => {
          window.removeEventListener?.('focus', wake)
          window.removeEventListener?.('online', wake)
          window.removeEventListener?.('kode-system-resume', wake)
          document.removeEventListener?.('visibilitychange', wake)
        }
      }, 'kode.workspace-directory')
      ctx.effect(() => {
        const WORKTREE_FALLBACK_POLL_MS = 120_000
        const WORKTREE_WAKE_THROTTLE_MS = 30_000
        const poll = (minIntervalMs = 0) => {
          if (isWorktreeLedgerPollingActive()) void refreshWorktreeLedger(undefined, { minIntervalMs })
        }
        const wake = () => poll(WORKTREE_WAKE_THROTTLE_MS)
        const timer = setInterval(() => poll(WORKTREE_FALLBACK_POLL_MS - 5000), WORKTREE_FALLBACK_POLL_MS)
        window.addEventListener?.('focus', wake)
        document.addEventListener?.('visibilitychange', wake)
        return () => {
          clearInterval(timer)
          window.removeEventListener?.('focus', wake)
          document.removeEventListener?.('visibilitychange', wake)
        }
      }, 'kode.worktree-ledger')
    ctx.slots.inject('shell.overlay', () => ctx.slots.register({ name: 'shell.overlay', id: 'kode-project-host-appearance' }, ProjectHostAppearance))
    // Optional glyph face. Font family and size remain entirely user settings.
    if (typeof FontFace !== 'undefined') ctx.effect(() => {
      let active = true
      const face = new FontFace('Kode Terminal Symbols', 'url("/api/kode/terminal-font.ttf")')
      void face.load().then(loaded => { if (active) document.fonts.add(loaded) }).catch(() => {})
      return () => { active = false; document.fonts.delete(face) }
    }, 'kode.terminal-font')
    ctx.inject(['uiConversation', 'slots'], scope => {
      if (!scope.uiConversation?.events?.register) return
      scope.effect(() => scope.uiConversation.events.register(digestConversationNode), 'kode.auto-digest-node')
      scope.slots.inject('conversation.chat.node', () => scope.slots.register({
        name: 'conversation.chat.node', key: 'kode-auto-digest',
      }, DigestCapsule))
    })
    ctx.inject(['sessions', 'uiWorkspace'], scope => {
      scope.effect(() => installForkGuard(scope.sessions, scope.uiWorkspace), 'kode.fork-guard')
      scope.effect(() => installNativeNewSessionDefault(scope.uiWorkspace), 'kode.native-new-session')
    })
    ctx.inject(['workspaces', 'uiWorkspace', 'layout'], scope => {
      scope.slots.inject('conversation.hero.workspace', () => scope.slots.register({ name: 'conversation.hero.workspace', priority: -10, inject: sessionId => ({ sessionId, workspaces: scope.workspaces, slots: scope.slots, remote: scope.remote, uiWorkspace: scope.uiWorkspace }) }, WorkspacePicker))
      scope.slots.inject('sidebar.workspaces.directoryFlow', () => scope.slots.register({ name: 'sidebar.workspaces.directoryFlow', priority: -10, inject: () => ({ slots: scope.slots, workspaces: scope.workspaces }) }, ProjectFlow))
      scope.slots.inject('shell.overlay', () => scope.slots.register({ name: 'shell.overlay', id: 'kode-workspace-arrival', inject: () => ({ uiWorkspace: scope.uiWorkspace, workspaces: scope.workspaces, sessions: scope.sessions, layout: scope.layout }) }, WorkspaceArrival))
      scope.slots.inject('shell.overlay', () => scope.slots.register({ name: 'shell.overlay', id: 'kode-project-arrival', inject: () => ({ slots: scope.slots, workspaces: scope.workspaces, uiWorkspace: scope.uiWorkspace }) }, ProjectArrival))
      scope.slots.inject('conversation.chat.node', () => scope.slots.register({ name: 'conversation.chat.node', key: 'turn-trigger', priority: -10, locale: 'conversation', inject: sessionId => ({ slots: scope.slots, sessions: scope.sessions, sessionId }) }, RelayTrigger))
    })
    ctx.slots.inject('tool.call.toolview', function* () {
      for (const key of ['kode_sessions_list', 'kode_sessions_create', 'kode_sessions_send', 'kode_sessions_read', 'kode_sessions_wait']) yield ctx.slots.register({ name: 'tool.call.toolview', key, inject: sessionId => ({ sessions: ctx.sessions, sessionId }) }, MessagingTool)
      // Official renderers may already own these keys. Shadow them at a
      // separate priority so either activation order and hot reload are valid.
      yield ctx.slots.register({ name: 'tool.call.toolview', key: 'subagent_native', priority: -10 }, NativeSubagentTool)
      for (const key of [
        'exec_command', 'apply_patch', 'kode_native_commandExecution', 'kode_native_mcpToolCall', 'kode_native_fileChange', 'kode_native_operation',
        'mcp__kode__kode_sessions_list', 'mcp__kode__kode_sessions_create', 'mcp__kode__kode_sessions_send', 'mcp__kode__kode_sessions_read', 'mcp__kode__kode_sessions_wait',
        'mcp__kode__sessions_list', 'mcp__kode__sessions_create', 'mcp__kode__sessions_send', 'mcp__kode__sessions_read', 'mcp__kode__sessions_wait',
      ]) {
        yield ctx.slots.register({ name: 'tool.call.toolview', key, priority: -10, inject: sessionId => ({ sessions: ctx.sessions, sessionId }) }, NativeOperationTool)
      }
    })
    ctx.effect(() => {
      const NAMES_FALLBACK_POLL_MS = 120_000
      const NAMES_WAKE_THROTTLE_MS = 30_000
      const EVENT_THROTTLE_MS = typeof NAMES_EVENT_THROTTLE_MS === 'number' ? NAMES_EVENT_THROTTLE_MS : 800
      let eventRefreshQueued = false
      let disposed = false
      const poll = (minIntervalMs = 0) => {
        if (!disposed && nameListeners.size && !document.hidden) void refreshNames({ minIntervalMs })
      }
      const wake = () => poll(NAMES_WAKE_THROTTLE_MS)
      const refreshOnEvent = () => {
        if (disposed || eventRefreshQueued || !nameListeners.size || document.hidden) return
        eventRefreshQueued = true
        const run = () => {
          eventRefreshQueued = false
          poll(EVENT_THROTTLE_MS)
        }
        if (typeof queueMicrotask === 'function') queueMicrotask(run)
        else Promise.resolve().then(run)
      }
      const timer = setInterval(() => poll(NAMES_FALLBACK_POLL_MS - 5000), NAMES_FALLBACK_POLL_MS)
      const notifications = ctx.get?.('kodeNotifications') ?? ctx.kodeNotifications
      const lastDirectoryRevision = new Map()
      const stopDirectory = typeof notifications?.onDirectoryChanged === 'function'
        ? notifications.onDirectoryChanged((host, data) => {
          const activeHost = transport?.current ?? 'local'
          const targetHost = host || 'local'
          if (targetHost !== activeHost) return
          const rev = data?.revision
          if (Number.isSafeInteger(rev) && rev > 0) {
            const prev = lastDirectoryRevision.get(targetHost) ?? 0
            if (rev <= prev) return
            lastDirectoryRevision.set(targetHost, rev)
          } else if (rev === 0) {
            lastDirectoryRevision.set(targetHost, 0)
          }
          refreshOnEvent()
        })
        : undefined
      const onTreeChanged = () => refreshOnEvent()
      sessionTreeStore.listeners.add(onTreeChanged)
      let prevSessionIds = new Set(Object.keys(ctx.sessions?.list?.getSnapshot?.()?.byId ?? {}))
      const stopSessions = ctx.sessions?.list?.subscribe?.(() => {
        const nextById = ctx.sessions?.list?.getSnapshot?.()?.byId ?? {}
        const nextIds = Object.keys(nextById)
        let added = false
        for (const id of nextIds) {
          if (!prevSessionIds.has(id)) { added = true; break }
        }
        prevSessionIds = new Set(nextIds)
        if (added) refreshOnEvent()
      })
      window.addEventListener?.('focus', wake)
      window.addEventListener?.('online', refreshOnEvent)
      window.addEventListener?.('kode-system-resume', refreshOnEvent)
      document.addEventListener?.('visibilitychange', wake)
      return () => {
        disposed = true
        clearInterval(timer)
        stopDirectory?.()
        sessionTreeStore.listeners.delete(onTreeChanged)
        stopSessions?.()
        window.removeEventListener?.('focus', wake)
        window.removeEventListener?.('online', refreshOnEvent)
        window.removeEventListener?.('kode-system-resume', refreshOnEvent)
        document.removeEventListener?.('visibilitychange', wake)
      }
    }, 'kode.session-names')
    // @include styles.js
    installProposalInboxStyles(ctx)
    installPaCockpitStyles(ctx)
    installPaEvolutionStyles(ctx)
    // @include memory-graph-styles.js
    // @include activity-center-styles.js
    ctx.slots.inject('conversation.hero.agentPreset', () => ctx.slots.register({ name: 'conversation.hero.agentPreset', id: 'kode-agent', inject: sessionId => ({ sessionId, sessions: ctx.sessions, remote: ctx.remote, slots: ctx.slots }) }, AgentControl))
    ctx.slots.inject('conversation.hero.brand.mark', () => ctx.slots.register({ name: 'conversation.hero.brand.mark' }, HeroBrandMark))
    ctx.slots.inject('sidebar.brand.mark', () => ctx.slots.register({ name: 'sidebar.brand.mark' }, SidebarBrandMark))
    ctx.slots.inject('sidebar.brand.name', () => ctx.slots.register({ name: 'sidebar.brand.name' }, KodeBrandName))
    for (const section of kodeSettingsSections) {
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: section.id,
        order: section.order,
        label: () => resolveSettingsLabel(section.label, section.labelKey),
        inject: () => ({ sessions: ctx.sessions, slots: ctx.slots }),
      }, section.component))
      ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
        name: 'settings.section.icon',
        id: section.id,
      }, section.icon))
    }
    ctx.slots.inject('settings.general.group.notifications.item', () => ctx.slots.register({
      name: 'settings.general.group.notifications.item',
      id: 'kode-notifications',
      order: 10,
    }, GeneralNotificationSettings))
    ctx.inject(['layout'], scope => {
      if (!scope.layout?.selectPanel) return
      scope.slots.inject('main', () => scope.slots.register({ name: 'main', key: 'kode-bots' }, ({ renderFactorySlot, useSessions } = {}) => h(KodeBotsPage, { slots: scope.slots, renderFactorySlot, useSessions, ui: () => scope.get('uiWorkspace'), leave: () => scope.layout.selectPanel(null) })))
      // A 创建伙伴 conversation ends with a kode-bot block: show it as a card to confirm.
      scope.slots.inject('conversation.chat.markdown.fence', () => scope.slots.register({ name: 'conversation.chat.markdown.fence', key: 'kode-bot', id: 'kode-bot-proposal' }, BotProposalCard))
      // A delegation-roles edit/create proposal ends with a kode-delegation-roles block: show R1 ledger card to confirm.
      scope.slots.inject('conversation.chat.markdown.fence', () => scope.slots.register({ name: 'conversation.chat.markdown.fence', key: 'kode-delegation-roles', id: 'kode-delegation-roles-proposal' }, DelegationRolesProposalCard))
      const openBotSession = async id => {
        // The bridge owns temporary PTYs. Never persist them as DSH workspaces.
        if (id === paSummarySnap.incognitoRuntimeSessionId && id?.startsWith?.('kode:runtime:gui:')) {
          requestedPaTab = 'chat'
          scope.layout.selectPanel('kode-pa')
          return
        }
        scope.layout.selectPanel(null)
        if ((transport?.current ?? 'local') !== 'local') {
          await switchHost('local', { sessionId: id })
          return
        }
        await scope.get('uiWorkspace')?.openSession(id)
      }
      openBotChat = openBotSession
      scope.slots.inject('main', () => {
        const KodePaMainPage = () => h(KodePaPage, { sessions: scope.sessions })
        return scope.slots.register({ name: 'main', key: 'kode-pa' }, KodePaMainPage)
      })
      scope.slots.inject('main', () => {
        const KodeMemoryMainPage = () => h('div', { className: 'kode-settings-main' }, h(KodeMemoryPage, { slots: scope.slots, openSession: openBotSession }))
        return scope.slots.register({ name: 'main', key: 'kode-memory' }, KodeMemoryMainPage)
      })
      scope.slots.inject('main', () => {
        const KodeActivityMainPage = () => h('div', { className: 'kode-settings-main kode-activity-main' }, h(ActivityPage, { slots: scope.slots, openSession: openBotSession }))
        return scope.slots.register({ name: 'main', key: 'kode-activity' }, KodeActivityMainPage)
      })
      scope.slots.inject('main', () => {
        const KodeHubMainPage = () => h('div', { className: 'kode-settings-main' }, h(KodeHubPage, {
          slots: scope.slots,
          sessions: scope.sessions,
          openBot: (bot, tab = 'skills') => { void openBotSettings(bot, tab) },
        }))
        return scope.slots.register({ name: 'main', key: 'kode-hub' }, KodeHubMainPage)
      })
      scope.slots.inject('main', () => {
        const KodeWorktreesMainPage = () => h('div', { className: 'kode-settings-main' }, h(KodeWorktreesPage, {
          slots: scope.slots,
          workspaces: scope.get('workspaces'),
          sessions: scope.sessions,
          openSession: openBotSession,
        }))
        return scope.slots.register({ name: 'main', key: 'kode-worktrees' }, KodeWorktreesMainPage)
      })
      scope.slots.inject('sidebar.panellist.trailing', () => scope.slots.register({ name: 'sidebar.panellist.trailing', id: 'schedules' }, () => h('span', { className: 'kode-schedules-marker', hidden: true })))
      scope.slots.inject('sidebar.panellist.trailing', () => scope.slots.register({ name: 'sidebar.panellist.trailing', id: 'plugins' }, () => h('span', { className: 'kode-plugins-marker', hidden: true })))
      scope.slots.inject('sidebar.panellist.trailing', () => scope.slots.register({ name: 'sidebar.panellist.trailing', id: 'kode-memory' }, MemoryPendingBadge))
      scope.slots.inject('sidebar.panellist.trailing', () => scope.slots.register({ name: 'sidebar.panellist.trailing', id: 'kode-activity' }, ActivityBadge))
      scope.slots.inject('sidebar.panellist', () => scope.slots.register({ name: 'sidebar.panellist', id: 'kode-activity', order: 5.4, label: () => kodeT('活动提醒') }, ActivityNavIcon))
      scope.slots.inject('sidebar.panellist', () => scope.slots.register({ name: 'sidebar.panellist', id: 'kode-memory', order: 5.5, label: () => kodeT('共享记忆') }, MemoryNavIcon))
      scope.slots.inject('sidebar.panellist', () => scope.slots.register({ name: 'sidebar.panellist', id: 'kode-hub', order: 5.7, label: () => kodeT('插件与技能') }, HubNavIcon))
      scope.slots.inject('sidebar.panellist', () => scope.slots.register({ name: 'sidebar.panellist', id: 'kode-resume', order: 5.9, label: () => kodeT('导入会话') }, ImportNavIcon))
      scope.slots.inject('main', () => scope.slots.register({ name: 'main', key: 'kode-resume' }, () => h(KodeResumePage, { layout: scope.layout })))
      scope.effect(() => interceptKodeResumeSelectPanel(scope.layout), 'kode.resume-panel-intercept')
      if (kodeEmbedded()) {
        // Kode's extension panels follow the installed extensions and their badges.
        let panelSlots = []
        const showPanels = panels => {
          for (const dispose of panelSlots) dispose()
          panelSlots = panels.flatMap((panel, index) => {
            const key = `kode-panel:${panel.extension}:${panel.id}`
            const label = panel.badge > 0 ? `${panel.title} (${panel.badge > 99 ? '99+' : panel.badge})` : panel.title
            return [
              scope.slots.register({ name: 'main', key }, () => h(KodePanelPage, { panel })),
              scope.slots.register({ name: 'sidebar.panellist', id: key, order: 20 + index, label }, ({ size = sidebarIconSize } = {}) => panel.extension === 'kode.team' && panel.id === 'team' ? teamIcon(size) : glyph(PANEL_GLYPH, size)),
            ]
          })
        }
        const onHost = event => {
          const message = event.detail
          if (message?.type === 'kode-panels' && Array.isArray(message.panels)) showPanels(message.panels)
          if (message?.type === 'kode-panel-closed') scope.layout.selectPanel(null)
          if (!isRemoteDeviceScope() && message?.type === 'kode-open-panel' && typeof message.panel === 'string') {
            scope.layout.selectPanel(message.panel)
            if (message.panel === 'kode-pa' && message.detail?.quote) discussActivity(message.detail.quote)
          }
          if (!isRemoteDeviceScope() && message?.type === 'kode-open-bot' && typeof message.botId === 'string') {
            void botsCall({
              action: 'greet',
              id: message.botId,
              idempotency_key: `bot-greet-${message.botId}-${Date.now()}`,
            }).then(res => {
              if (res?.sessionId) void openBotSession(res.sessionId)
              else if (!res?.guiSessionId) openBotStart(message.botId)
            }).catch(error => openBotStart(message.botId, { error: error.message }))
          }
        }
        window.addEventListener('kode-host', onHost)
        window.kodeHost.request('panels')
        scope.effect(() => () => {
          window.removeEventListener('kode-host', onHost)
          for (const dispose of panelSlots) dispose()
        }, 'kode.extension-panels')
      }
      const enforceDevicePanel = () => {
        if (isRemoteDeviceScope() && scope.layout.panelInfo?.getSnapshot()?.activePanelId) {
          scope.layout.selectPanel(null)
        }
      }
      scope.effect(() => {
        const offPanel = scope.layout.panelInfo?.subscribe(enforceDevicePanel)
        const offDevices = devicesStore.subscribe(enforceDevicePanel)
        const offTransport = transport?.subscribe?.(enforceDevicePanel)
        enforceDevicePanel()
        return () => { offPanel?.(); offDevices?.(); offTransport?.() }
      }, 'kode.device-panel-scope')
      closeKodePanel = () => { scope.layout.selectPanel(null) }
      const discuss = event => discussActivity(event.detail.quote)
      window.addEventListener('kode-pa-discuss-item', discuss)
      openPaPage = () => { scope.layout.selectPanel('kode-pa') }
      openBotsPage = () => { scope.layout.selectPanel('kode-bots') }
      openMemoryPage = target => {
        if (target && typeof requestMemoryPageTarget === 'function') requestMemoryPageTarget(target)
        scope.layout.selectPanel('kode-memory')
      }
      openHubPage = target => {
        if (target && typeof requestHubPageTarget === 'function') requestHubPageTarget(target)
        scope.layout.selectPanel('kode-hub')
      }
      openWorktreesPage = () => { scope.layout.selectPanel('kode-worktrees') }
      const onMemoryShortcut = event => {
        if (!isRemoteDeviceScope() && (event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && String(event.key).toLowerCase() === 'm') {
          event.preventDefault()
          scope.layout.selectPanel('kode-memory')
        }
      }
      window.addEventListener?.('keydown', onMemoryShortcut)
      scope.effect(() => () => {
        closeKodePanel = undefined
        window.removeEventListener('kode-pa-discuss-item', discuss)
        openPaPage = undefined
        openBotsPage = undefined
        openMemoryPage = undefined
        openHubPage = undefined
        openWorktreesPage = undefined
        window.removeEventListener?.('keydown', onMemoryShortcut)
      }, 'kode.settings-panel')
    })
    ctx.slots.inject('conversation.input.model', () => ctx.slots.register({ name: 'conversation.input.model', inject: sessionId => ({ sessionId, sessions: ctx.sessions }) }, ModelControl))
  } }
} })
