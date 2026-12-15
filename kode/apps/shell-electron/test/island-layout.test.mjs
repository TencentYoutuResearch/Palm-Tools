import assert from 'node:assert/strict'
import test from 'node:test'
import { islandLayout } from '../island-layout.mjs'

const notched = { internal: true, bounds: { x: 0, y: 0, width: 1512, height: 982 }, workArea: { x: 0, y: 32, width: 1512, height: 950 } }
const cutout = { left: 663, right: 848, height: 32 }

test('expanded token panel retains its physical 32px menu rail, not the entire panel height', () => {
  const collapsed = islandLayout(notched, cutout, { width: 96, height: 28, wing: 116 })
  assert.equal(collapsed.camera, true)
  assert.equal(collapsed.gap, 185)
  assert.equal(collapsed.rect.height, 32)
  assert.equal(collapsed.rect.width, 417)
  const expanded = islandLayout(notched, cutout, { width: 640, height: 820, wing: 116 })
  assert.equal(expanded.rect.height, 820)
  assert.equal(expanded.rect.width, 640)
  assert.equal(expanded.menuHeight, collapsed.menuHeight)
  assert.equal(expanded.menuHeight, 32)
  assert.ok(Math.abs(expanded.cameraCenter - 320) <= 1)
  assert.deepEqual(islandLayout(notched, cutout, { width: 96, height: 28, wing: 116 }), collapsed)
})

test('a tall menu bar alone does not reserve a camera gap on a built-in display', () => {
  for (const inset of [30, 33]) {
    const display = { ...notched, workArea: { ...notched.workArea, y: inset, height: notched.bounds.height - inset } }
    for (const width of [96, 160]) {
      const layout = islandLayout(display, undefined, { width, height: 28, wing: 116 })
      assert.equal(layout.camera, false)
      assert.equal(layout.gap, 0)
      assert.equal(layout.cameraCenter, width / 2)
      assert.deepEqual(layout.rect, { x: (display.bounds.width - width) / 2, y: 0, width, height: inset })
    }
  }
})

test('plain and offset displays constrain the panel to their screen and preserve menu geometry', () => {
  const display = { internal: false, bounds: { x: -600, y: 80, width: 600, height: 500 }, workArea: { x: -600, y: 104, width: 600, height: 476 } }
  const expanded = islandLayout(display, undefined, { width: 640, height: 820, wing: 116 })
  assert.deepEqual(expanded.rect, { x: -600, y: 80, width: 600, height: 476 })
  assert.equal(expanded.camera, false)
  assert.equal(expanded.gap, 0)
  assert.equal(expanded.menuHeight, 24)
})

test('a compact HUD can extend below the menu rail without stretching it', () => {
  const collapsed = { width: 96, height: 28, wing: 116 }
  const hud = islandLayout(notched, cutout, { ...collapsed, hudHeight: 90 })
  assert.equal(hud.rect.height, 90)
  assert.equal(hud.rect.width, 417)
  assert.equal(hud.menuHeight, 32)
  assert.equal(islandLayout(notched, cutout, collapsed).rect.height, 32)
})
