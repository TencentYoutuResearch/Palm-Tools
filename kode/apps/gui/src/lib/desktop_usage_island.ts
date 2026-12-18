import * as react from 'preact/compat'
import { h, render } from 'preact'
import { invoke } from './host_bridge.ts'
import { findGalleryAvatar } from './avatars'
import { backendIconProfile } from './backend_icons'
import { ipc, modelUsageIpc, modelMonitorIpc, type BackendQuotaSnapshot, type ModelMonitorPreferences } from './ipc'
import { renderUsageIsland, nativeIslandStyle } from '../../../../integrations/dsh/packages/chat/usage-island.js'
import '../../../../integrations/dsh/packages/chat/usage-island.css'

export { nativeIslandStyle }

export interface WindowControls {
  open: boolean
  present: boolean
  isNotched?: boolean
  setOpen: (open: boolean) => void
  panelRef: (panel: HTMLElement | null) => void
  onPanelAnimationEnd: (event: AnimationEvent) => void
  onMetrics?: (metrics: { width: number; wing: number }) => void
  /** Collapsed HUD needs the native window to grow; `height` is 0 when it closes. */
  onHudHeight?: (metrics: { width: number; height: number }) => void
}

export interface ResolvedDesktopAvatar {
  id?: string | null
  url: string | null
  mask?: boolean
  tint?: string | null
  fallback?: string
}

// Match DSH `builtinAvatarTypes` + `assets/agents/*.png` colorful built-in icons 100%.
const DSH_COLORFUL_AGENT_ICONS: Record<string, string> = {
  codex: '/agent-avatars/codex.png',
  tcodex: '/agent-avatars/codex.png',
  claude: '/agent-avatars/claudecode.png',
  tclaude: '/agent-avatars/claudecode.png',
  'claude-internal': '/agent-avatars/claudecode.png',
  codebuddy: '/agent-avatars/codebuddy.png',
  antigravity: '/agent-avatars/antigravity.png',
  agy: '/agent-avatars/antigravity.png',
  cursor: '/agent-avatars/cursor.png',
  dsh: '/agent-avatars/kode.png',
  kode: '/agent-avatars/kode.png',
}

let avatarCache: { expires: number; map: Record<string, { id: string; url: string }> } | null = null

async function loadCustomDesktopAvatars(force = false): Promise<Record<string, { id: string; url: string }>> {
  if (!force && avatarCache && avatarCache.expires > Date.now()) return avatarCache.map
  try {
    const [library, agentAvatars, roster] = await Promise.all([
      ipc.listAvatarLibrary(),
      modelUsageIpc.agentAvatars().catch(() => ({} as Record<string, string>)),
      ipc.listBots().catch(() => ({ bots: [] })),
    ])
    const map: Record<string, { id: string; url: string }> = {}

    // 1. Authoritative shared Agent Profile avatars (`session-index.value.presentation.agentAvatars`),
    //    matching DSH's `resolveLocalQuotaAvatars` 100%.
    for (const [rawKey, avatarId] of Object.entries(agentAvatars)) {
      if (!avatarId) continue
      const set = findGalleryAvatar(library, avatarId)
      const frame = set?.frames?.[0]
      if (!frame) continue
      const key = rawKey.trim().toLowerCase() === 'agy' ? 'antigravity' : rawKey.trim().toLowerCase()
      map[key] = { id: set.name, url: frame }
    }

    // 2. Bot roster fallback only for backends without an explicit Agent Profile avatar.
    for (const bot of roster.bots ?? []) {
      if (!bot.avatar || !bot.backend_key) continue
      const rawKey = bot.backend_key.trim().toLowerCase()
      const key = rawKey === 'agy' ? 'antigravity' : rawKey
      if (map[key]) continue
      const set = findGalleryAvatar(library, bot.avatar)
      const frame = set?.frames?.[0]
      if (!frame) continue
      map[key] = { id: set.name, url: frame }
    }

    avatarCache = { expires: Date.now() + 30_000, map }
    return map
  } catch {
    return avatarCache?.map ?? {}
  }
}

export function resolveDesktopBackendAvatar(backendKey: string): ResolvedDesktopAvatar {
  const key = String(backendKey ?? '').trim().toLowerCase()
  const colorful = DSH_COLORFUL_AGENT_ICONS[key]
  if (colorful) {
    return {
      url: colorful,
      mask: false,
      tint: null,
      fallback: backendIconProfile(key).fallback,
    }
  }
  const profile = backendIconProfile(key)
  return {
    url: profile.asset ? `/backend-icons/${profile.asset}.png` : null,
    mask: profile.monochrome,
    tint: profile.tint,
    fallback: profile.fallback,
  }
}

async function readDesktopQuota(force = false): Promise<BackendQuotaSnapshot & { avatars?: Record<string, { id: string; url: string }> }> {
  const [snapshot, avatars] = await Promise.all([
    modelUsageIpc.quota(force),
    loadCustomDesktopAvatars(force),
  ])
  return Object.keys(avatars).length > 0 ? { ...snapshot, avatars } : snapshot
}

// Live global session activity store matching DSH `kodeActivity` (`ongoing` | `awaiting` | `idle`).
type ActivityState = { state: 'idle' | 'ongoing' | 'awaiting' | 'done'; label: string }
let activitySnapshot: ActivityState = { state: 'idle', label: '全局：所有会话空闲' }
const activityListeners = new Set<() => void>()
let activityTimer: number | null = null

async function pollDesktopActivity() {
  try {
    const snap = await invoke<{ sessions?: Array<{ status?: string; attention?: boolean }> }>('shared_runtime_sessions', { liveOnly: true })
    const live = (snap?.sessions ?? []).filter((s) => s.status && s.status !== 'exited')
    let awaiting = 0
    let running = 0
    for (const row of live) {
      if (row.attention || row.status === 'awaiting' || row.status === 'waiting') awaiting += 1
      else if (row.status === 'running' || row.status === 'busy' || row.status === 'starting') running += 1
    }
    const next: ActivityState = awaiting > 0
      ? { state: 'awaiting', label: `全局：${awaiting} 个会话等待确认` }
      : running > 0
        ? { state: 'ongoing', label: `全局：${running} 个会话运行中` }
        : { state: 'idle', label: '全局：所有会话空闲' }
    if (next.state !== activitySnapshot.state || next.label !== activitySnapshot.label) {
      activitySnapshot = next
      for (const fn of activityListeners) fn()
    }
  } catch {
    // Keep last known activity state when workbench is temporarily unreachable.
  }
}

const desktopActivityStore = {
  getSnapshot: () => activitySnapshot,
  subscribe: (listener: () => void) => {
    activityListeners.add(listener)
    if (activityListeners.size === 1 && typeof window !== 'undefined') {
      void pollDesktopActivity()
      activityTimer = window.setInterval(() => void pollDesktopActivity(), 4000)
    }
    return () => {
      activityListeners.delete(listener)
      if (activityListeners.size === 0 && activityTimer != null) {
        window.clearInterval(activityTimer)
        activityTimer = null
      }
    }
  },
}

// Shared notch visibility + statistics period, mirrored from the DSH workbench
// `session-index` so kode.app and DSH always agree.
let appearanceSnapshot: ModelMonitorPreferences = { tokenIsland: true, tokenPeriod: 'today' }
const appearanceListeners = new Set<() => void>()
let appearanceUnlisten: (() => void) | null = null
let appearanceGeneration = 0

function publishAppearance(next: ModelMonitorPreferences) {
  if (next.tokenIsland === appearanceSnapshot.tokenIsland && next.tokenPeriod === appearanceSnapshot.tokenPeriod) return
  appearanceSnapshot = next
  for (const fn of appearanceListeners) fn()
}

function startAppearanceSync() {
  const generation = ++appearanceGeneration
  void modelMonitorIpc.getPreferences().then(publishAppearance).catch(() => {})
  void modelMonitorIpc.onPreferencesChanged(publishAppearance)
    .then((unlisten) => { if (generation === appearanceGeneration) appearanceUnlisten = unlisten; else unlisten() })
    .catch(() => {})
}

export const desktopAppearanceStore = {
  getSnapshot: () => appearanceSnapshot,
  subscribe: (listener: () => void) => {
    appearanceListeners.add(listener)
    if (appearanceListeners.size === 1) startAppearanceSync()
    return () => {
      appearanceListeners.delete(listener)
      if (appearanceListeners.size === 0) {
        appearanceGeneration++
        appearanceUnlisten?.()
        appearanceUnlisten = null
      }
    }
  },
}

function strokeIcon(path: string) {
  return ({ size, style }: { size: number; style?: object }) => h('svg', {
    width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    'stroke-width': 1.7, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': true, style,
  }, h('path', { d: path }))
}

const icons = {
  IconCloseOutlineRegular: strokeIcon('M6 6l12 12M18 6L6 18'),
  IconChevronDownOutlineRegular: strokeIcon('m6 9 6 6 6-6'),
}

function DesktopUsageIsland(controls: WindowControls) {
  return renderUsageIsland(react, react, icons, {
    activity: desktopActivityStore,
    appearance: desktopAppearanceStore,
    desktop: {
      ...controls,
      readUsage: modelUsageIpc.snapshot,
      readQuota: readDesktopQuota,
      resolveAvatar: resolveDesktopBackendAvatar,
    },
  })
}

export function mountUsageIsland(node: HTMLElement, controls: WindowControls | null) {
  render(controls ? h(DesktopUsageIsland, controls) : null, node)
}
