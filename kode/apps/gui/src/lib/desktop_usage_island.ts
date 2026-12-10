import * as react from 'preact/compat'
import { h, render } from 'preact'
import { findGalleryAvatar } from './avatars'
import { backendIconProfile } from './backend_icons'
import { ipc, modelUsageIpc, type BackendQuotaSnapshot } from './ipc'
import { renderUsageIsland, nativeIslandStyle } from '../../../../integrations/dsh/packages/chat/usage-island.js'
import '../../../../integrations/dsh/packages/chat/usage-island.css'

export { nativeIslandStyle }

interface WindowControls {
  open: boolean
  present: boolean
  setOpen: (open: boolean) => void
  panelRef: (panel: HTMLElement | null) => void
  onPanelAnimationEnd: (event: AnimationEvent) => void
}

interface ResolvedDesktopAvatar {
  id?: string | null
  url: string | null
  mask?: boolean
  tint?: string | null
  fallback?: string
}

let avatarCache: { expires: number; map: Record<string, { id: string; url: string }> } | null = null

async function loadCustomDesktopAvatars(force = false): Promise<Record<string, { id: string; url: string }>> {
  if (!force && avatarCache && avatarCache.expires > Date.now()) return avatarCache.map
  try {
    const [library, roster] = await Promise.all([ipc.listAvatarLibrary(), ipc.listBots()])
    const map: Record<string, { id: string; url: string }> = {}
    for (const bot of roster.bots ?? []) {
      if (!bot.avatar || !bot.backend_key) continue
      const set = findGalleryAvatar(library, bot.avatar)
      const frame = set?.frames?.[0]
      if (!frame) continue
      const rawKey = bot.backend_key.trim().toLowerCase()
      const key = rawKey === 'agy' ? 'antigravity' : rawKey
      if (!map[key] || bot.main_session) {
        map[key] = { id: set.name, url: frame }
      }
    }
    avatarCache = { expires: Date.now() + 60_000, map }
    return map
  } catch {
    return avatarCache?.map ?? {}
  }
}

export function resolveDesktopBackendAvatar(backendKey: string): ResolvedDesktopAvatar {
  const profile = backendIconProfile(backendKey)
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

function strokeIcon(path: string) {
  return ({ size, style }: { size: number, style?: object }) => h('svg', {
    width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    'stroke-width': 1.7, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': true, style,
  }, h('path', { d: path }))
}

const icons = {
  IconCloseOutlineRegular: strokeIcon('M6 6l12 12M18 6L6 18'),
  IconChevronDownOutlineRegular: strokeIcon('m6 9 6 6 6-6'),
}

function DesktopUsageIsland(controls: WindowControls) {
  return renderUsageIsland(react, react, icons, { desktop: {
    ...controls,
    readUsage: modelUsageIpc.snapshot,
    readQuota: readDesktopQuota,
    resolveAvatar: resolveDesktopBackendAvatar,
  } })
}

export function mountUsageIsland(node: HTMLElement, controls: WindowControls | null) {
  render(controls ? h(DesktopUsageIsland, controls) : null, node)
}
