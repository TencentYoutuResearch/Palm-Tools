// Tauri 刘海窗口的前端契约:收起态悬停 HUD 走 `model_monitor_set_hit_size` 扩窗/归零,
// macOS 收起只认原生 `model-monitor-dismiss-requested` 而不再被失焦误触发。
// 组件依赖 Tauri IPC,Node 测试不挂载组件,只断言源码调用形状与纯函数行为。
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import test from 'node:test'
import vm from 'node:vm'
import { backendIconProfile } from '../src/lib/backend_icons.ts'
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

test('non-camera notch metrics allow compact widths below 250px and physical notch allows compact wings down to 48px', () => {
  assert.doesNotMatch(island, /Math\.max\(250,/, 'ModelUsageIsland no longer clamps collapsed width to a 250px floor')
  assert.doesNotMatch(island, /nextWing = Math\.max\(96,/, 'ModelUsageIsland no longer clamps physical notch wings to a 96px floor')
  assert.match(island, /const nextWidth = Math\.max\(96, Math\.round\(width\)\)/, 'collapsed width floor matches the compact non-camera pill')
  assert.match(island, /const nextWing = Math\.max\(48, Math\.round\(wing\)\)/, 'physical notch wing floor allows compact measured wings down to 48px')
  assert.match(island, /isNotched:\s*monitorLayout\.isNotched/, 'physical notch layout state is forwarded into mountUsageIsland')
  assert.match(bridge, /isNotched\?: boolean/, 'WindowControls declares optional isNotched for camera-split gating')
})

test('desktop notch activity ignores child sessions while preserving main-session delegating state', () => {
  const start = bridge.indexOf('function runtimeRowParentId(')
  const end = bridge.indexOf('async function pollDesktopActivity(')
  assert.ok(start >= 0 && end > start, 'summarizeDesktopActivity block exists in desktop_usage_island.ts')
  const js = stripTypeScriptTypes(
    bridge.slice(start, end).replace('export function summarizeDesktopActivity', 'function summarizeDesktopActivity'),
    { mode: 'transform' },
  )
  const { summarizeDesktopActivity: rawSummarize } = vm.runInNewContext(`${js}\n({ summarizeDesktopActivity })`)
  const summarizeDesktopActivity = (rows: unknown[]) => ({ ...rawSummarize(rows) })

  // Child sessions (parent_session_id, parentSessionId, child_kind, origin:subagent) never count directly as awaiting or ongoing.
  assert.deepEqual(
    summarizeDesktopActivity([
      { id: 1, status: 'idle' },
      { id: 2, status: 'busy', origin: 'subagent' },
      { id: 3, status: 'awaiting', attention: true, child_kind: 'helper' },
      { id: 4, status: 'running', parent_session_id: 999 },
      { id: 5, status: 'awaiting', parentSessionId: 'missing-parent' },
    ]),
    { state: 'idle', label: '全局：所有会话空闲' },
  )

  // Idle main session with a working child (running or awaiting) shows delegating, never child awaiting/ongoing.
  assert.deepEqual(
    summarizeDesktopActivity([
      { id: 7, status: 'idle' },
      { id: 9, status: 'busy', parent_session_id: 7, child_kind: 'subtask' },
    ]),
    { state: 'delegating', label: '全局：1 个会话委派中' },
  )
  assert.deepEqual(
    summarizeDesktopActivity([
      { id: 7, status: 'idle' },
      { id: 9, status: 'awaiting', attention: true, parentSessionId: 7 },
    ]),
    { state: 'delegating', label: '全局：1 个会话委派中' },
  )

  // Multi-hop descendant (main -> child -> grandchild): idle child + running grandchild delegates to top-level main.
  assert.deepEqual(
    summarizeDesktopActivity([
      { id: 7, status: 'idle' },
      { id: 8, status: 'idle', parent_session_id: 7 },
      { id: 9, status: 'running', parent_session_id: 8 },
    ]),
    { state: 'delegating', label: '全局：1 个会话委派中' },
  )

  // Main session direct awaiting/ongoing still takes priority over delegating.
  assert.deepEqual(
    summarizeDesktopActivity([
      { id: 7, status: 'busy' },
      { id: 9, status: 'awaiting', attention: true, parent_session_id: 7 },
    ]),
    { state: 'ongoing', label: '全局：1 个会话运行中' },
  )
  assert.deepEqual(
    summarizeDesktopActivity([
      { id: 7, status: 'awaiting', attention: true },
      { id: 9, status: 'busy', parent_session_id: 7 },
    ]),
    { state: 'awaiting', label: '全局：1 个会话等待确认' },
  )
})

test('desktop notch preserves transparent colorful marks, de-boxes boxed tiles, and masks only the 7 monochrome icons', () => {
  const start = bridge.indexOf('const NOTCH_TRANSPARENT_COLORFUL_ASSETS')
  const end = bridge.indexOf('async function readDesktopQuota(')
  assert.ok(start >= 0 && end > start, 'resolveDesktopBackendAvatar block exists in desktop_usage_island.ts')
  const js = stripTypeScriptTypes(
    bridge.slice(start, end).replace('export function resolveDesktopBackendAvatar', 'function resolveDesktopBackendAvatar'),
    { mode: 'transform' },
  )
  const { resolveDesktopBackendAvatar } = vm.runInNewContext(`${js}\n({ resolveDesktopBackendAvatar })`, { backendIconProfile })

  // 4 native transparent colorful icons -> direct /backend-icons/<asset>.png, mask=false
  const nativeColorful: Array<[string, string]> = [
    ['claude', 'claudecode'],
    ['tclaude', 'claudecode'],
    ['claude-internal', 'claudecode'],
    ['antigravity', 'antigravity'],
    ['agy', 'antigravity'],
    ['gemini', 'gemini'],
    ['amp', 'amp'],
  ]
  for (const [key, asset] of nativeColorful) {
    const resolved = resolveDesktopBackendAvatar(key)
    assert.equal(resolved.url, `/backend-icons/${asset}.png`, `${key} keeps native transparent colorful mark`)
    assert.equal(resolved.mask, false, `${key} does not wash out color with CSS mask`)
    assert.equal(resolved.tint, null)
    const guiPath = new URL(`../public/backend-icons/${asset}.png`, import.meta.url)
    const dshPath = new URL(`../../../integrations/dsh/assets/agents/${asset}.png`, import.meta.url)
    assert.equal(existsSync(guiPath), true, `GUI native asset exists: ${asset}.png`)
    assert.equal(existsSync(dshPath), true, `DSH native asset exists: ${asset}.png`)
    assert.deepEqual(readFileSync(guiPath), readFileSync(dshPath), `GUI/DSH native asset byte-identical: ${asset}.png`)
  }

  // 4 originally boxed icons -> /backend-icons/transparent/<asset>.png, mask=false (full-color, transparent bg)
  const deboxedColorful: Array<[string, string]> = [
    ['codex', 'codex'],
    ['tcodex', 'codex'],
    ['codebuddy', 'codebuddy'],
    ['tcodebuddy', 'codebuddy'],
    ['kiro', 'kiro'],
    ['kiro-cli', 'kiro'],
    ['dsh', 'kode'],
    ['kode', 'kode'],
  ]
  for (const [key, asset] of deboxedColorful) {
    const resolved = resolveDesktopBackendAvatar(key)
    assert.equal(resolved.url, `/backend-icons/transparent/${asset}.png`, `${key} resolves to de-boxed transparent colorful mark`)
    assert.equal(resolved.mask, false, `${key} preserves brand color`)
    assert.equal(resolved.tint, null)
    const guiPath = new URL(`../public/backend-icons/transparent/${asset}.png`, import.meta.url)
    const dshPath = new URL(`../../../integrations/dsh/assets/agents/transparent/${asset}.png`, import.meta.url)
    assert.equal(existsSync(guiPath), true, `GUI transparent asset exists: ${asset}.png`)
    assert.equal(existsSync(dshPath), true, `DSH transparent asset exists: ${asset}.png`)
    assert.deepEqual(readFileSync(guiPath), readFileSync(dshPath), `GUI/DSH transparent asset byte-identical: ${asset}.png`)
    assert.equal(existsSync(new URL(`../public/backend-icons/mono/${asset}.png`, import.meta.url)), false, `no dead mono asset for colorful ${asset}`)
  }

  // 7 originally pure-white monochrome icons -> /backend-icons/mono/<asset>.png, mask=true, tint=null (theme-adaptive ink)
  const monochromeIcons: Array<[string, string]> = [
    ['cursor', 'cursor'],
    ['cursor-agent', 'cursor'],
    ['copilot', 'githubcopilot'],
    ['github-copilot', 'githubcopilot'],
    ['kimi', 'kimi'],
    ['opencode', 'opencode'],
    ['pi', 'pi'],
    ['grok', 'grok'],
    ['droid', 'droid'],
  ]
  for (const [key, asset] of monochromeIcons) {
    const resolved = resolveDesktopBackendAvatar(key)
    assert.equal(resolved.url, `/backend-icons/mono/${asset}.png`, `${key} resolves to monochrome mask asset`)
    assert.equal(resolved.mask, true, `${key} renders via theme-adaptive CSS mask`)
    assert.equal(resolved.tint, null, `${key} defers tint color to --nb-icon-ink`)
    const guiPath = new URL(`../public/backend-icons/mono/${asset}.png`, import.meta.url)
    const dshPath = new URL(`../../../integrations/dsh/assets/agents/mono/${asset}.png`, import.meta.url)
    assert.equal(existsSync(guiPath), true, `GUI mono asset exists: ${asset}.png`)
    assert.equal(existsSync(dshPath), true, `DSH mono asset exists: ${asset}.png`)
    assert.deepEqual(readFileSync(guiPath), readFileSync(dshPath), `GUI/DSH mono asset byte-identical: ${asset}.png`)
  }

  const unknown = resolveDesktopBackendAvatar('my-custom-cli')
  assert.equal(unknown.url, null)
  assert.equal(unknown.mask, false)
  assert.equal(unknown.fallback, 'MC')
})
