import * as react from 'preact/compat'
import { h, render } from 'preact'
import { modelUsageIpc } from './ipc'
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
    ...controls, readUsage: modelUsageIpc.snapshot, readQuota: modelUsageIpc.quota,
  } })
}

export function mountUsageIsland(node: HTMLElement, controls: WindowControls | null) {
  render(controls ? h(DesktopUsageIsland, controls) : null, node)
}
