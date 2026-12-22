<script lang="ts">
  import { onMount } from 'svelte'
  import {
    TOAST_DETAIL_MAX_LENGTH,
    TOAST_TITLE_MAX_LENGTH,
    formatToastSingleLine,
    toasts,
    removeToast,
    pauseToast,
    resumeToast,
    isToastClickable,
    toastProgressPercent,
    type Toast,
    type ToastSeverity,
    type ToastStatus,
  } from './toast'
  import {
    avatarLibrary,
    findGalleryAvatar,
    loadAvatarLibrary,
    resolveGalleryAvatarFallback,
    type AvatarStatus,
  } from './avatars'
  import { currentLocale } from './i18n'
  import { renderToastInlineMarkdown, toastMarkdownToPlainText } from './toast_markdown'
  import AvatarSprite from './AvatarSprite.svelte'
  import BackendIcon from './BackendIcon.svelte'
  import Icon, { type IconName } from './Icon.svelte'
  import type { AvatarLibrary } from './ipc'

  type Props = {
    /** Optional fallback activation handler when a clickable toast has no explicit `onClick`. */
    onActivate?: (toast: Toast) => void
  }

  let { onActivate }: Props = $props()

  let now = $state(Date.now())
  let failedImageUrls = $state<Record<string, true>>({})
  let resolvedAvatarUrls = $state<Record<string, string | null>>({})
  const pendingGalleryFallbacks = new Set<string>()

  let isZh = $derived($currentLocale === 'zh-CN')

  onMount(() => {
    now = Date.now()
  })

  // Load avatar library lazily whenever a toast carries an avatarId, and fall back
  // to `resolve_bot_notification_avatar` when a gallery avatar exceeds the 16 MiB budget.
  $effect(() => {
    const list = $toasts
    const library = $avatarLibrary
    if (list.some((item) => Boolean(item.avatar?.avatarId?.trim()))) {
      void loadAvatarLibrary()
    }
    for (const item of list) {
      const avatarId = item.avatar?.avatarId?.trim()
      if (!avatarId) continue
      if (hasSpriteMatch(library, avatarId, item.status)) continue
      if (Object.prototype.hasOwnProperty.call(resolvedAvatarUrls, avatarId)) continue
      if (pendingGalleryFallbacks.has(avatarId)) continue
      pendingGalleryFallbacks.add(avatarId)
      void resolveGalleryAvatarFallback(avatarId).then((url) => {
        pendingGalleryFallbacks.delete(avatarId)
        resolvedAvatarUrls = { ...resolvedAvatarUrls, [avatarId]: url }
      })
    }
  })

  // Drive progress hairline + relative time only while active toasts exist.
  $effect(() => {
    const list = $toasts
    if (list.length === 0) return
    now = Date.now()
    const hasRunningCountdown = list.some((item) => !item.paused && item.durationMs > 0)
    const intervalMs = hasRunningCountdown ? 80 : 1000
    const timer = window.setInterval(() => {
      now = Date.now()
    }, intervalMs)
    return () => window.clearInterval(timer)
  })

  function toAvatarStatus(status: ToastStatus): AvatarStatus {
    switch (status) {
      case 'running':
        return 'running'
      case 'awaiting':
        return 'awaiting'
      case 'failed':
        return 'error'
      case 'done':
      case 'system':
      default:
        return 'idle'
    }
  }

  function hasSpriteMatch(library: AvatarLibrary, avatarId: string | null | undefined, status: ToastStatus): boolean {
    const id = avatarId?.trim()
    if (!id) return false
    if (findGalleryAvatar(library, id)) return true
    const avatarStatus = toAvatarStatus(status)
    return (library[avatarStatus] ?? []).some(
      (set) => set.name === id || set.name.startsWith(id + '/'),
    )
  }

  type AvatarTier = 'sprite' | 'image' | 'cli' | 'system'

  function resolveToastImageUrl(
    toast: Toast,
    resolvedFallbacks: Record<string, string | null>,
  ): string | null {
    const direct = toast.avatar?.imageUrl?.trim()
    if (direct && !failedImageUrls[direct]) return direct
    const avatarId = toast.avatar?.avatarId?.trim()
    if (avatarId) {
      const fallback = resolvedFallbacks[avatarId]
      if (fallback && !failedImageUrls[fallback]) return fallback
    }
    return null
  }

  function resolveAvatarTier(
    toast: Toast,
    library: AvatarLibrary,
    resolvedFallbacks: Record<string, string | null>,
  ): AvatarTier {
    const av = toast.avatar
    if (av?.avatarId?.trim() && hasSpriteMatch(library, av.avatarId, toast.status)) {
      return 'sprite'
    }
    if (resolveToastImageUrl(toast, resolvedFallbacks)) {
      return 'image'
    }
    if (av?.backendKey?.trim()) {
      return 'cli'
    }
    return 'system'
  }

  function systemIconName(status: ToastStatus, severity: ToastSeverity): IconName {
    if (status === 'done' || severity === 'success') return 'check'
    if (status === 'awaiting' || severity === 'warning') return 'alert-triangle'
    if (status === 'failed' || severity === 'error') return 'octagon-x'
    if (status === 'running') return 'info'
    return 'terminal'
  }

  function relativeTimeLabel(createdAt: number, currentNow: number, zh: boolean): string {
    const elapsedSec = Math.max(0, Math.floor((currentNow - createdAt) / 1000))
    if (elapsedSec < 45) return zh ? '刚刚' : 'now'
    if (elapsedSec < 3600) return `${Math.max(1, Math.floor(elapsedSec / 60))}m`
    return `${Math.floor(elapsedSec / 3600)}h`
  }

  function openActionLabel(toast: Toast, zh: boolean): string {
    const targetsMain = toast.sourceKind === 'subagent' || toast.parentSessionId != null || Boolean(toast.botId)
    if (targetsMain) return zh ? '回主会话' : 'Main'
    return zh ? '打开' : 'Open'
  }

  function dismissActionLabel(zh: boolean): string {
    return zh ? '忽略' : 'Dismiss'
  }

  function cardAriaLabel(toast: Toast, displayTitle: string, zh: boolean): string {
    const action = openActionLabel(toast, zh)
    const parentTitle = toast.parentSessionTitle
      ? formatToastSingleLine(toast.parentSessionTitle, TOAST_TITLE_MAX_LENGTH)
      : ''
    if (parentTitle) {
      return zh
        ? `${displayTitle}，${action}「${parentTitle}」`
        : `${displayTitle}, open ${parentTitle}`
    }
    return `${displayTitle} (${action})`
  }

  function subagentPrefix(toast: Toast, zh: boolean): string {
    return toast.sourceLabel?.trim()
      || (toast.childSessionTitle ? (zh ? `子会话 · ${toast.childSessionTitle}` : `Subagent · ${toast.childSessionTitle}`) : (zh ? '子会话' : 'Subagent'))
  }

  function subagentTarget(parentTitle: string, zh: boolean): string {
    return zh ? `回主会话「${parentTitle}」` : `Main "${parentTitle}"`
  }

  function handleActivate(toast: Toast) {
    if (!isToastClickable(toast)) return
    if (toast.onClick) {
      toast.onClick()
    } else {
      onActivate?.(toast)
    }
    removeToast(toast.id)
  }

  function onOpenClick(e: MouseEvent, toast: Toast) {
    e.stopPropagation()
    handleActivate(toast)
  }

  function onClose(e: MouseEvent, toast: Toast) {
    e.stopPropagation()
    removeToast(toast.id)
  }

  function handleMouseEnter(toast: Toast) {
    if (toast.pauseOnHover) pauseToast(toast.id)
  }

  function handleMouseLeave(toast: Toast) {
    if (toast.paused) resumeToast(toast.id)
  }

  function handleFocusIn(toast: Toast) {
    if (toast.pauseOnHover) pauseToast(toast.id)
  }

  function handleFocusOut(e: FocusEvent, toast: Toast) {
    const current = e.currentTarget as HTMLElement | null
    const next = e.relatedTarget as Node | null
    if (current && next && current.contains(next)) return
    if (toast.paused) resumeToast(toast.id)
  }

  function markImageFailed(url: string) {
    failedImageUrls = { ...failedImageUrls, [url]: true }
  }
</script>

<div class="toast-host" role="region" aria-live="polite" aria-label={isZh ? '应用内通知' : 'Notifications'}>
  {#each $toasts as t (t.id)}
    {@const clickable = isToastClickable(t)}
    {@const imageUrl = resolveToastImageUrl(t, resolvedAvatarUrls)}
    {@const tier = resolveAvatarTier(t, $avatarLibrary, resolvedAvatarUrls)}
    {@const isSystemPill = t.sourceKind === 'system' && tier === 'system'}
    {@const displayTitle = formatToastSingleLine(t.title, TOAST_TITLE_MAX_LENGTH)}
    {@const showLineage = t.sourceKind === 'subagent' && Boolean(t.parentSessionTitle?.trim())}
    {@const rawDetail = !showLineage ? (t.detail?.trim() || '') : ''}
    {@const useMarkdownDetail = Boolean(rawDetail) && t.format === 'markdown'}
    {@const markdownHtml = useMarkdownDetail ? renderToastInlineMarkdown(rawDetail) : ''}
    {@const plainSubtitle = !showLineage
      ? formatToastSingleLine(rawDetail || (t.sourceKind !== 'system' ? (t.sourceLabel?.trim() || '') : ''), TOAST_DETAIL_MAX_LENGTH)
      : ''}
    {@const subtitleTooltip = useMarkdownDetail ? toastMarkdownToPlainText(rawDetail) : plainSubtitle}
    {@const pct = toastProgressPercent(t, now)}

    <div
      class="toast toast-{t.severity}"
      class:clickable
      class:is-system={isSystemPill}
      class:toast-paused={t.paused}
      data-status={t.status}
      data-source-kind={t.sourceKind}
      data-avatar-tier={tier}
      data-toast-id={t.id}
      role={t.severity === 'error' ? 'alert' : 'status'}
      onmouseenter={() => handleMouseEnter(t)}
      onmouseleave={() => handleMouseLeave(t)}
      onfocusin={() => handleFocusIn(t)}
      onfocusout={(e) => handleFocusOut(e, t)}
    >
      {#if clickable}
        <button
          type="button"
          class="toast-card-hit"
          aria-label={cardAriaLabel(t, displayTitle, isZh)}
          onclick={() => handleActivate(t)}
        ></button>
      {/if}

      <div class="toast-avatar-slot" aria-hidden="true">
        {#if tier === 'system'}
          <div class="toast-avatar-wrap is-system" data-status={t.status}>
            <div class="toast-avatar-face is-system" data-status={t.status}>
              <Icon name={systemIconName(t.status, t.severity)} size={14} stroke={2} />
            </div>
          </div>
        {:else}
          <div class="toast-avatar-wrap" data-status={t.status}>
            <span class="toast-avatar-ring"></span>
            {#if tier === 'sprite'}
              <div class="toast-avatar-face is-sprite">
                <AvatarSprite
                  avatarId={t.avatar?.avatarId ?? null}
                  backendKey={t.avatar?.backendKey ?? ''}
                  status={toAvatarStatus(t.status)}
                  size={32}
                  shape="circle"
                  showStatusDot={false}
                  label={t.sourceLabel ?? t.title}
                />
              </div>
            {:else if tier === 'image' && imageUrl}
              <div class="toast-avatar-face">
                <img
                  class="toast-avatar-img"
                  src={imageUrl}
                  alt=""
                  draggable="false"
                  onerror={() => markImageFailed(imageUrl)}
                />
              </div>
            {:else}
              <div class="toast-avatar-face is-cli">
                <BackendIcon backendKey={t.avatar?.backendKey ?? ''} size={18} />
              </div>
            {/if}
            {#if t.status !== 'system'}
              <span class="toast-status-dot" data-status={t.status}></span>
            {/if}
          </div>
        {/if}
      </div>

      <div class="toast-body">
        <div class="toast-top">
          <strong class="toast-title">{displayTitle}</strong>
        </div>
        {#if showLineage && t.parentSessionTitle}
          {@const lineagePrefix = formatToastSingleLine(subagentPrefix(t, isZh), TOAST_TITLE_MAX_LENGTH)}
          {@const lineageTarget = subagentTarget(formatToastSingleLine(t.parentSessionTitle, TOAST_TITLE_MAX_LENGTH), isZh)}
          <div class="toast-sub toast-lineage">
            <span class="toast-lineage-prefix">{lineagePrefix}</span><span class="toast-arrow">→</span><span class="toast-lineage-target">{lineageTarget}</span>
          </div>
        {:else if useMarkdownDetail}
          {#if markdownHtml}
            <div class="toast-sub" title={subtitleTooltip || undefined}>{@html markdownHtml}</div>
          {/if}
        {:else if plainSubtitle}
          <div class="toast-sub" title={subtitleTooltip || undefined}>{plainSubtitle}</div>
        {/if}
      </div>

      <div class="toast-right">
        <div class="toast-idle-meta">
          {#if t.paused && !clickable}
            <span class="toast-pause-tag">{isZh ? '暂停' : 'Paused'}</span>
          {:else if !isSystemPill}
            <span class="toast-time">{relativeTimeLabel(t.createdAt, now, isZh)}</span>
          {/if}
          <button
            type="button"
            class="toast-close"
            title={isZh ? '关闭通知' : 'Dismiss'}
            aria-label={isZh ? '关闭通知' : 'Dismiss notification'}
            onclick={(e) => onClose(e, t)}
          >
            <Icon name="x" size={12} />
          </button>
        </div>

        {#if clickable}
          <div class="toast-hover-actions">
            <button
              type="button"
              class="toast-act primary"
              onclick={(e) => onOpenClick(e, t)}
            >
              {openActionLabel(t, isZh)}
            </button>
            <button
              type="button"
              class="toast-act"
              onclick={(e) => onClose(e, t)}
            >
              {dismissActionLabel(isZh)}
            </button>
          </div>
        {/if}
      </div>

      {#if t.durationMs > 0}
        <div class="toast-progress-track" aria-hidden="true">
          <div class="toast-progress-fill" style:width={`${pct.toFixed(1)}%`}></div>
        </div>
      {/if}
    </div>
  {/each}
</div>

<style>
  /* ── Theme Tokens (Dark default, Light via [data-theme="light"] or system preference) ── */
  .toast-host {
    --toast-glass: rgba(24, 29, 41, 0.86);
    --toast-glass-hover: rgba(30, 37, 52, 0.94);
    --toast-actions-bg: #1e2534;
    --toast-border: rgba(255, 255, 255, 0.12);
    --toast-border-strong: rgba(255, 255, 255, 0.18);
    --toast-highlight: rgba(255, 255, 255, 0.07);
    --toast-surface-3: #202737;
    --toast-hover: rgba(255, 255, 255, 0.075);
    --toast-text: var(--fg-primary, #eef2f8);
    --toast-text-2: var(--fg-secondary, #a0aac0);
    --toast-text-3: var(--fg-tertiary, #6e7991);
    --toast-dot-seam: #181d29;
    --toast-shadow: 0 8px 26px rgba(0, 0, 0, 0.44), 0 1px 4px rgba(0, 0, 0, 0.25);

    --toast-running: #5596ff;
    --toast-running-tx: #7cb0ff;
    --toast-running-soft: rgba(85, 150, 255, 0.16);

    --toast-done: #4ed17e;
    --toast-done-tx: #5ee08e;
    --toast-done-soft: rgba(78, 209, 126, 0.15);

    --toast-awaiting: #f7ad31;
    --toast-awaiting-tx: #fbbf24;
    --toast-awaiting-soft: rgba(247, 173, 49, 0.17);

    --toast-failed: #ef4444;
    --toast-failed-tx: #f87171;
    --toast-failed-soft: rgba(239, 68, 68, 0.16);

    --toast-system: #8a95ab;
    --toast-system-tx: #a9b3c7;
    --toast-system-soft: rgba(138, 149, 171, 0.15);

    position: fixed;
    bottom: 16px;
    right: 16px;
    z-index: 100;
    display: flex;
    flex-direction: column-reverse;
    align-items: flex-end;
    gap: 9px;
    max-width: calc(100vw - 32px);
    pointer-events: none;
  }

  @media (prefers-color-scheme: light) {
    :global(:root:not([data-theme="dark"])) .toast-host {
      --toast-glass: rgba(255, 255, 255, 0.90);
      --toast-glass-hover: rgba(255, 255, 255, 0.98);
      --toast-actions-bg: #ffffff;
      --toast-border: rgba(15, 23, 42, 0.11);
      --toast-border-strong: rgba(15, 23, 42, 0.18);
      --toast-highlight: rgba(255, 255, 255, 0.92);
      --toast-surface-3: #e7ecf5;
      --toast-hover: rgba(15, 23, 42, 0.055);
      --toast-text: var(--fg-primary, #141926);
      --toast-text-2: var(--fg-secondary, #4e5970);
      --toast-text-3: var(--fg-tertiary, #7c879e);
      --toast-dot-seam: #ffffff;
      --toast-shadow: 0 8px 24px rgba(15, 23, 42, 0.12), 0 1px 4px rgba(15, 23, 42, 0.06);

      --toast-running: #3b71e8;
      --toast-running-tx: #1d4ed8;
      --toast-running-soft: rgba(59, 113, 232, 0.11);

      --toast-done: #16a34a;
      --toast-done-tx: #15803d;
      --toast-done-soft: rgba(22, 163, 74, 0.11);

      --toast-awaiting: #d97706;
      --toast-awaiting-tx: #b45309;
      --toast-awaiting-soft: rgba(217, 119, 6, 0.12);

      --toast-failed: #dc2626;
      --toast-failed-tx: #b91c1c;
      --toast-failed-soft: rgba(220, 38, 38, 0.11);

      --toast-system: #64748b;
      --toast-system-tx: #475569;
      --toast-system-soft: rgba(100, 116, 139, 0.11);
    }
  }

  :global(:root[data-theme="light"]) .toast-host {
    --toast-glass: rgba(255, 255, 255, 0.90);
    --toast-glass-hover: rgba(255, 255, 255, 0.98);
    --toast-actions-bg: #ffffff;
    --toast-border: rgba(15, 23, 42, 0.11);
    --toast-border-strong: rgba(15, 23, 42, 0.18);
    --toast-highlight: rgba(255, 255, 255, 0.92);
    --toast-surface-3: #e7ecf5;
    --toast-hover: rgba(15, 23, 42, 0.055);
    --toast-text: var(--fg-primary, #141926);
    --toast-text-2: var(--fg-secondary, #4e5970);
    --toast-text-3: var(--fg-tertiary, #7c879e);
    --toast-dot-seam: #ffffff;
    --toast-shadow: 0 8px 24px rgba(15, 23, 42, 0.12), 0 1px 4px rgba(15, 23, 42, 0.06);

    --toast-running: #3b71e8;
    --toast-running-tx: #1d4ed8;
    --toast-running-soft: rgba(59, 113, 232, 0.11);

    --toast-done: #16a34a;
    --toast-done-tx: #15803d;
    --toast-done-soft: rgba(22, 163, 74, 0.11);

    --toast-awaiting: #d97706;
    --toast-awaiting-tx: #b45309;
    --toast-awaiting-soft: rgba(217, 119, 6, 0.12);

    --toast-failed: #dc2626;
    --toast-failed-tx: #b91c1c;
    --toast-failed-soft: rgba(220, 38, 38, 0.11);

    --toast-system: #64748b;
    --toast-system-tx: #475569;
    --toast-system-soft: rgba(100, 116, 139, 0.11);
  }

  .toast-host,
  .toast-host * {
    box-sizing: border-box;
  }

  /* ── Proposal B: Compact Dynamic Pill (Notch / SubagentsPill Family) ── */
  .toast {
    --accent-color: var(--toast-system);
    --accent-tx: var(--toast-system-tx);

    position: relative;
    pointer-events: auto;
    width: min(320px, calc(100vw - 32px));
    max-width: 100%;
    padding: 8px 10px 8px 9px;
    border-radius: 22px;
    corner-shape: round;
    border: 1px solid color-mix(in srgb, var(--accent-color) 36%, var(--toast-border));
    background: var(--toast-glass);
    backdrop-filter: blur(20px) saturate(1.5);
    -webkit-backdrop-filter: blur(20px) saturate(1.5);
    box-shadow:
      var(--toast-shadow),
      0 0 18px color-mix(in srgb, var(--accent-color) 14%, transparent),
      inset 0 1px 0 var(--toast-highlight);
    color: var(--toast-text);
    display: flex;
    align-items: center;
    gap: 10px;
    overflow: hidden;
    animation: toast-enter 200ms cubic-bezier(0.2, 0.9, 0.2, 1);
    transition: border-color 150ms ease, background 150ms ease, transform 150ms ease, box-shadow 150ms ease;
  }

  .toast[data-status="running"] {
    --accent-color: var(--toast-running);
    --accent-tx: var(--toast-running-tx);
  }
  .toast[data-status="done"] {
    --accent-color: var(--toast-done);
    --accent-tx: var(--toast-done-tx);
  }
  .toast[data-status="awaiting"] {
    --accent-color: var(--toast-awaiting);
    --accent-tx: var(--toast-awaiting-tx);
  }
  .toast[data-status="failed"] {
    --accent-color: var(--toast-failed);
    --accent-tx: var(--toast-failed-tx);
  }
  .toast[data-status="system"] {
    --accent-color: var(--toast-system);
    --accent-tx: var(--toast-system-tx);
  }

  .toast.is-system {
    width: auto;
    min-width: min(248px, calc(100vw - 32px));
    max-width: min(320px, calc(100vw - 32px));
    padding: 7px 11px 7px 9px;
    border-radius: 999px;
    corner-shape: round;
  }

  .toast.clickable:hover,
  .toast.clickable:focus-within {
    transform: translateY(-1.5px);
    background: var(--toast-glass-hover);
    border-color: color-mix(in srgb, var(--accent-color) 62%, var(--toast-border));
  }

  .toast:has(.toast-card-hit:focus-visible) {
    outline: 2px solid color-mix(in srgb, var(--accent-color) 75%, transparent);
    outline-offset: 2px;
  }

  /* Full-card hit layer (sibling of action buttons, zero nested interactives) */
  .toast-card-hit {
    position: absolute;
    inset: 0;
    z-index: 1;
    border: 0;
    padding: 0;
    margin: 0;
    background: transparent;
    cursor: pointer;
    border-radius: inherit;
    corner-shape: round;
  }
  .toast-card-hit:focus {
    outline: none;
  }

  /* ── Left Avatar & 4-Level Fallback Chain ── */
  .toast-avatar-slot {
    position: relative;
    z-index: 1;
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    pointer-events: none;
  }

  .toast-avatar-wrap {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border-radius: 50%;
    corner-shape: round;
  }

  .toast-avatar-face {
    position: relative;
    width: 32px;
    height: 32px;
    border-radius: 50%;
    corner-shape: round;
    overflow: hidden;
    display: grid;
    place-items: center;
    background: var(--toast-surface-3);
    box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.12);
  }
  :global(:root[data-theme="light"]) .toast-avatar-face {
    box-shadow: inset 0 0 0 1px rgba(15, 23, 42, 0.10);
  }

  .toast-avatar-face.is-sprite {
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }

  .toast-avatar-face.is-cli {
    background: color-mix(in srgb, var(--toast-surface-3) 82%, var(--toast-glass));
  }

  .toast-avatar-img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }

  .toast-avatar-face.is-system {
    width: 28px;
    height: 28px;
    border-radius: 50%;
    corner-shape: round;
    box-shadow: none;
  }
  .toast-avatar-face.is-system[data-status="running"] {
    background: var(--toast-running-soft);
    color: var(--toast-running-tx);
  }
  .toast-avatar-face.is-system[data-status="done"] {
    background: var(--toast-done-soft);
    color: var(--toast-done-tx);
  }
  .toast-avatar-face.is-system[data-status="awaiting"] {
    background: var(--toast-awaiting-soft);
    color: var(--toast-awaiting-tx);
  }
  .toast-avatar-face.is-system[data-status="failed"] {
    background: var(--toast-failed-soft);
    color: var(--toast-failed-tx);
  }
  .toast-avatar-face.is-system[data-status="system"] {
    background: var(--toast-system-soft);
    color: var(--toast-system-tx);
  }

  /* Subtle outer semantic aura ring */
  .toast-avatar-ring {
    position: absolute;
    inset: -2px;
    border-radius: 50%;
    corner-shape: round;
    pointer-events: none;
    border: 1.5px solid transparent;
  }
  .toast-avatar-wrap[data-status="running"] .toast-avatar-ring {
    border-color: color-mix(in srgb, var(--toast-running) 72%, transparent);
    box-shadow: 0 0 10px color-mix(in srgb, var(--toast-running) 34%, transparent);
    animation: ring-breathe 2.2s ease-in-out infinite;
  }
  .toast-avatar-wrap[data-status="awaiting"] .toast-avatar-ring {
    border-color: color-mix(in srgb, var(--toast-awaiting) 82%, transparent);
    box-shadow: 0 0 11px color-mix(in srgb, var(--toast-awaiting) 38%, transparent);
    animation: ring-breathe 1.7s ease-in-out infinite;
  }
  .toast-avatar-wrap[data-status="done"] .toast-avatar-ring {
    border-color: color-mix(in srgb, var(--toast-done) 64%, transparent);
  }
  .toast-avatar-wrap[data-status="failed"] .toast-avatar-ring {
    border-color: color-mix(in srgb, var(--toast-failed) 72%, transparent);
  }

  /* Bottom-right 10px status micro-dot */
  .toast-status-dot {
    position: absolute;
    right: -1.5px;
    bottom: -1.5px;
    width: 10px;
    height: 10px;
    border-radius: 50%;
    corner-shape: round;
    border: 2px solid var(--toast-dot-seam);
    z-index: 3;
    box-sizing: border-box;
  }
  .toast-status-dot[data-status="running"] {
    background: var(--toast-running);
    animation: breathe-dot 1.9s ease-in-out infinite;
  }
  .toast-status-dot[data-status="done"] {
    background: var(--toast-done);
  }
  .toast-status-dot[data-status="awaiting"] {
    background: var(--toast-awaiting);
    animation: breathe-dot-amber 1.5s ease-in-out infinite;
  }
  .toast-status-dot[data-status="failed"] {
    background: var(--toast-failed);
  }

  /* ── Middle Body: Compact 1-line title + max 1-line subtitle ── */
  .toast-body {
    position: relative;
    z-index: 1;
    min-width: 0;
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 1px;
    pointer-events: none;
  }
  .toast:not(.clickable) .toast-body {
    pointer-events: auto;
  }
  .toast-top {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .toast-title {
    min-width: 0;
    font-size: 12.5px;
    font-weight: 640;
    line-height: 1.32;
    color: var(--toast-text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .toast-sub {
    display: block;
    font-size: 11px;
    line-height: 1.35;
    color: var(--toast-text-2);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .toast-sub.toast-lineage {
    display: flex;
    align-items: center;
    min-width: 0;
  }
  .toast-lineage-prefix {
    flex: none;
    max-width: 50%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .toast-lineage-target {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .toast-sub :global(strong) {
    font-weight: 650;
    color: var(--toast-text);
  }
  .toast-sub :global(em) {
    font-style: italic;
  }
  .toast-sub :global(del) {
    text-decoration: line-through;
    opacity: 0.72;
  }
  .toast-sub :global(code) {
    font-family: var(--font-mono, ui-monospace, monospace);
    font-size: 10.5px;
    padding: 0 4px;
    border-radius: 4px;
    background: color-mix(in srgb, var(--toast-text) 9%, transparent);
    color: var(--toast-text);
  }
  .toast-arrow {
    flex: none;
    color: var(--accent-tx);
    font-weight: 700;
    margin: 0 3px;
  }

  /* ── Right Meta & Floating Hover/Focus-Within Actions ── */
  .toast-right {
    position: relative;
    z-index: 2;
    flex: none;
    display: flex;
    align-items: center;
    gap: 4px;
  }
  .toast-idle-meta {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    transition: opacity 130ms ease;
  }
  .toast-time {
    font-size: 10.5px;
    color: var(--toast-text-3);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .toast-pause-tag {
    font-size: 9.5px;
    font-weight: 650;
    padding: 0.5px 5px;
    border-radius: 999px;
    corner-shape: round;
    background: var(--toast-running-soft);
    color: var(--toast-running-tx);
    white-space: nowrap;
  }

  .toast-close {
    width: 22px;
    height: 22px;
    flex: none;
    border-radius: 6px;
    corner-shape: round;
    border: 1px solid transparent;
    background: transparent;
    color: var(--toast-text-3);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition: background 120ms ease, color 120ms ease, border-color 120ms ease;
  }
  .toast-close:hover {
    background: var(--toast-hover);
    border-color: var(--toast-border);
    color: var(--toast-text);
  }
  .toast-close:focus-visible {
    outline: 2px solid color-mix(in srgb, var(--accent-color) 75%, transparent);
    outline-offset: 1px;
  }

  .toast-hover-actions {
    position: absolute;
    right: 0;
    top: 50%;
    transform: translateY(-50%);
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 3px 4px;
    border-radius: 999px;
    corner-shape: round;
    background: var(--toast-actions-bg);
    border: 1px solid var(--toast-border-strong);
    box-shadow:
      -10px 0 14px var(--toast-actions-bg),
      0 4px 14px rgba(0, 0, 0, 0.24);
    opacity: 0;
    pointer-events: none;
    transition: opacity 140ms ease;
  }
  .toast.clickable:hover .toast-hover-actions,
  .toast.clickable:focus-within .toast-hover-actions {
    opacity: 1;
    pointer-events: auto;
  }
  .toast.clickable:hover .toast-idle-meta,
  .toast.clickable:focus-within .toast-idle-meta {
    opacity: 0;
    pointer-events: none;
  }

  .toast-act {
    border: 0;
    border-radius: 999px;
    corner-shape: round;
    padding: 3.5px 9px;
    font-size: 11px;
    font-weight: 600;
    line-height: 1.25;
    white-space: nowrap;
    background: transparent;
    color: var(--toast-text-2);
    cursor: pointer;
    transition: background 120ms ease, color 120ms ease;
  }
  .toast-act:hover {
    background: var(--toast-hover);
    color: var(--toast-text);
  }
  .toast-act.primary {
    background: color-mix(in srgb, var(--accent-color) 18%, transparent);
    color: var(--accent-tx);
  }
  .toast-act.primary:hover {
    background: color-mix(in srgb, var(--accent-color) 28%, transparent);
  }
  .toast-act:focus-visible {
    outline: 2px solid color-mix(in srgb, var(--accent-color) 75%, transparent);
    outline-offset: 1px;
  }

  /* ── Bottom Hairline Progress Indicator ── */
  .toast-progress-track {
    position: absolute;
    left: 18px;
    right: 18px;
    bottom: 0;
    height: 2px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--toast-border) 55%, transparent);
    overflow: hidden;
    pointer-events: none;
  }
  .toast-progress-fill {
    height: 100%;
    background: var(--accent-color);
    opacity: 0.72;
    transform-origin: left center;
    transition: width 80ms linear, opacity 140ms ease;
  }
  .toast.toast-paused .toast-progress-fill {
    opacity: 0.95;
  }

  /* ── Animations ── */
  @keyframes toast-enter {
    from {
      transform: translateY(10px) scale(0.985);
      opacity: 0;
    }
    to {
      transform: translateY(0) scale(1);
      opacity: 1;
    }
  }
  @keyframes breathe-dot {
    0%, 100% {
      transform: scale(1);
      opacity: 1;
    }
    50% {
      transform: scale(1.18);
      opacity: 0.72;
    }
  }
  @keyframes breathe-dot-amber {
    0%, 100% {
      box-shadow: 0 0 0 0 color-mix(in srgb, var(--toast-awaiting) 60%, transparent);
      transform: scale(1);
    }
    50% {
      box-shadow: 0 0 0 4px color-mix(in srgb, var(--toast-awaiting) 0%, transparent);
      transform: scale(1.14);
    }
  }
  @keyframes ring-breathe {
    0%, 100% {
      opacity: 0.95;
      transform: scale(1);
    }
    50% {
      opacity: 0.45;
      transform: scale(1.03);
    }
  }

  /* ── Reduced Motion Degradation ── */
  @media (prefers-reduced-motion: reduce) {
    .toast,
    .toast-status-dot,
    .toast-avatar-ring {
      animation: none !important;
      transition: none !important;
    }
    .toast.clickable:hover,
    .toast.clickable:focus-within {
      transform: none;
    }
    .toast-idle-meta,
    .toast-hover-actions,
    .toast-progress-fill {
      transition: none !important;
    }
  }
</style>
