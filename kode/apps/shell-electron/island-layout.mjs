/** Native panel bounds and the physical menu-bar geometry are independent.
 * Changing the expanded panel height must never stretch its compact rail. */
export function islandLayout(display, cutout, { width, height, wing, hudHeight = 0 }) {
  const { bounds, workArea } = display
  const inset = workArea.y - bounds.y
  // Plain built-in displays can also have a 30px or taller menu bar.
  const camera = Boolean(cutout)
  const collapsed = height <= 40
  const gap = cutout ? cutout.right - cutout.left : 0
  const menuHeight = Math.round(Math.max(22, Math.min(40, cutout?.height || inset || 28)))
  const panelWidth = Math.min(bounds.width, collapsed && camera ? wing * 2 + gap : width)
  const panelHeight = collapsed
    ? Math.max(menuHeight, Math.min(hudHeight, workArea.height))
    : Math.min(height, workArea.height)
  const center = bounds.x + (cutout ? (cutout.left + cutout.right) / 2 : bounds.width / 2)
  const rect = {
    x: Math.round(Math.max(bounds.x, Math.min(center - panelWidth / 2, bounds.x + bounds.width - panelWidth))),
    y: bounds.y,
    width: Math.round(panelWidth),
    height: Math.round(panelHeight),
  }
  return { rect, camera, gap, wing, menuHeight, cameraCenter: center - rect.x }
}
