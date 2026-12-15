// Tauri 刘海窗口的前端契约:收起态悬停 HUD 走 `model_monitor_set_hit_size` 扩窗/归零,
// macOS 收起只认原生 `model-monitor-dismiss-requested` 而不再被失焦误触发。
// 组件依赖 Tauri IPC,Node 测试不挂载组件,只断言源码调用形状与纯函数行为。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { isMacPlatform } from '../src/lib/platform.ts'

const island = readFileSync(new URL('../src/lib/ModelUsageIsland.svelte', import.meta.url), 'utf8')
const bridge = readFileSync(new URL('../src/lib/desktop_usage_island.ts', import.meta.url), 'utf8')

test('collapsed HUD room is requested through setHitSize and restored with zero', () => {
  assert.match(bridge, /onHudHeight\?: \(metrics: \{ width: number; height: number \}\) => void/)
  assert.match(island, /onHudHeight,\s*\n\s*\}\)/, 'the island forwards the HUD callback into the shared renderer')
  assert.match(
    island,
    /void modelMonitorIpc\.setHitSize\(nextWidth, nextHeight\)/,
    'extra HUD room goes through the setHitSize contract',
  )
  assert.match(
    island,
    /const nextHeight = Math\.max\(0, Math\.ceil\(height\)\)/,
    'a closed HUD collapses back to zero rather than a negative or fractional height',
  )
  assert.match(island, /if \(nextHeight === lastReportedHudHeight\) return/, 'unchanged HUD height is not re-sent')
  assert.match(island, /lastReportedHudHeight = -1/, 'a failed request retries instead of staying suppressed')
})

test('macOS collapses through the native dismiss event instead of focus loss', () => {
  assert.match(
    island,
    /getCurrentWebviewWindow\(\)\.listen<null>\('model-monitor-dismiss-requested', \(\) => \{\s*\n\s*dismiss\(\)/,
    'the island subscribes to the native dismiss request on its own webview window',
  )
  assert.match(
    island,
    /if \(!isMacPlatform\(navigator\.userAgent\)\) \{\s*\n\s*void getCurrentWindow\(\)\.onFocusChanged[\s\S]*?\n\s*\}/,
    'focus-loss collapse stays available off macOS only',
  )
  assert.equal(
    [...island.matchAll(/onFocusChanged/g)].length,
    1,
    'macOS must not install a second, unguarded blur collapse that native popups trip',
  )
  assert.match(island, /event\.key === 'Escape'/, 'Escape still collapses from the frontend')
  assert.match(island, /dismissUnlisten\?\.\(\)/, 'the dismiss subscription is released on destroy')

  assert.equal(isMacPlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'), true)
  assert.equal(isMacPlatform('Mozilla/5.0 (Windows NT 10.0; Win64; x64)'), false)
  assert.equal(isMacPlatform('Mozilla/5.0 (X11; Linux x86_64)'), false)
  assert.equal(isMacPlatform('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)'), false)
})

test('non-camera notch metrics allow compact widths below 250px and forward isNotched state', () => {
  assert.doesNotMatch(island, /Math\.max\(250,/, 'ModelUsageIsland no longer clamps collapsed width to a 250px floor')
  assert.match(island, /const nextWidth = Math\.max\(96, Math\.round\(width\)\)/, 'collapsed width floor matches the compact non-camera pill')
  assert.match(island, /isNotched:\s*monitorLayout\.isNotched/, 'physical notch layout state is forwarded into mountUsageIsland')
  assert.match(bridge, /isNotched\?: boolean/, 'WindowControls declares optional isNotched for camera-split gating')
})
