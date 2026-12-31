import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import test from 'node:test'
import { chromium } from 'playwright'
import { createServer } from 'vite'

test('Settings and Cmd+P switch the mounted shell and live xterm together', async t => {
  const executablePath = process.env.CHROME_PATH || chromium.executablePath()
  if (!existsSync(executablePath)) return t.skip('Install Playwright Chromium or set CHROME_PATH')
  const server = await createServer({
    logLevel: 'error',
    server: { host: '127.0.0.1', strictPort: false, port: 4189, hmr: false },
    plugins: [{
      name: 'theme-fixture',
      enforce: 'pre',
      load(id) {
        if (id.endsWith('/src/main.ts')) return `
          import { mount } from 'svelte'
          import App from './App.svelte'
          import { tabs, activeId, mountedIds } from './lib/sessions'
          mount(App, { target: document.querySelector('#app') })
          window.seed = () => {
            tabs.set([{ id: 1, backendKey: 'codex', model: 'gpt-6.3', title: 'Review workspace changes', cwd: '/fixture/project' }])
            mountedIds.set([1])
            activeId.set(1)
          }
        `
      },
    }],
  })
  t.after(() => server.close())
  await server.listen()
  const browser = await chromium.launch({ executablePath, args: ['--disable-webgl'] })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1480, height: 890 }, deviceScaleFactor: 1.5, locale: 'zh-CN', colorScheme: 'dark' })
  page.setDefaultTimeout(10000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.addInitScript(() => {
    localStorage.setItem('kode.terminal.themeMode', 'dark')
    localStorage.setItem('kode.shellTerminal.themeMode', 'light')
    const backends = [{ key: 'codex', name: 'Codex', command: 'codex', enabled: true }]
    const replies = {
      get_startup_mode: 'tui', get_locale: 'zh-CN', get_theme: 'dark', get_home_dir: '/fixture',
      list_backends: backends, list_all_backends: backends, extension_list: [], get_session_view: 'tui',
      shared_runtime_sessions: { sessions: [], runtimes: {} }, list_bots: { bots: [] },
      cloud_sync_workers: { workers: [] }, cloud_sync_status: { backends: [] },
      memory_mcp_check: { backends: [] }, memory_prompt_status: { enabled: true, preview_bytes: 0, preview: '' },
    }
    window.kodeShell = {
      async invoke(command, args) {
        if (command === 'integration_action' && args.action === 'activity') {
          return { items: [], summary: { action_count: window.activityCount ?? 16 } }
        }
        if (command === 'set_theme') window.persisted = args.theme
        if (command === 'window.setDarkBackground') window.backgroundDark = args.dark
        if (command === 'integration_action' && args.action === 'bot_tasks') return { tasks: [] }
        if (command === 'subscribe_session_bytes') {
          return [...new TextEncoder().encode('  Kode  /  Codex\r\n\r\n  ~/project\r\n\r\n  $ pnpm test\r\n\r\n  ✓ Settings\r\n  ✓ Terminal\r\n\r\n  › ')]
        }
        return replies[command] ?? []
      },
      onEvent: () => () => {},
      onChannel: () => () => {},
    }
  })
  await page.goto(server.resolvedUrls.local[0])
  await page.waitForSelector('html[data-theme=dark]')
  await page.evaluate(() => window.seed())
  await page.locator('.xterm').first().waitFor()
  await page.locator('.xterm-rows').getByText(/Codex/).first().waitFor()
  const bell = page.locator('.rail-group .rail-btn').nth(1)
  await bell.locator('.activity-badge').waitFor()
  assert.equal(await bell.innerText(), '16')
  assert.equal(await bell.getAttribute('aria-label'), await bell.getAttribute('title'))
  assert.equal(await page.locator('.sidebar .entry').count(), 0)
  await page.evaluate(() => { window.activityCount = 0 })
  await bell.click()
  await page.locator('.main-frame > aside').waitFor()
  await bell.locator('.activity-badge').waitFor({ state: 'detached' })
  assert.equal(await bell.getAttribute('aria-pressed'), 'true')
  await page.keyboard.press('Escape')
  await page.locator('.main-frame > aside').waitFor({ state: 'detached' })
  await page.evaluate(() => document.fonts.ready)
  await page.keyboard.press('Meta+,')
  await page.locator('.nav-item').filter({ hasText: '终端' }).click()
  async function check(mode) {
    await page.waitForFunction(mode => {
      const dark = mode !== 'light'
      return document.documentElement.getAttribute('data-theme') === (mode === 'system' ? null : mode)
        && window.persisted === mode && window.backgroundDark === dark
        && getComputedStyle(document.querySelector('.xterm-viewport')).backgroundColor === (dark ? 'rgb(21, 21, 23)' : 'rgb(255, 255, 255)')
    }, mode)
  }
  for (const mode of ['light', 'dark', 'system']) {
    const button = page.locator('[data-app-theme=' + mode + ']')
    await button.click()
    await check(mode)
    assert.equal(await button.getAttribute('aria-pressed'), 'true')
    if (process.env.THEME_PREVIEW && mode !== 'system') {
      await page.mouse.move(0, 0)
      const prefix = process.env.THEME_PREVIEW + '/' + mode
      await page.evaluate(() => Promise.all(document.getAnimations().filter(a => a.effect.getTiming().iterations !== Infinity).map(a => a.finished.catch(() => {}))))
      await page.screenshot({ path: prefix + '.png', animations: 'disabled' })
      await page.keyboard.press('Escape')
      await button.waitFor({ state: 'detached' })
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      await page.screenshot({ path: prefix + '-cli.png', animations: 'disabled' })
      await page.keyboard.press('Meta+,')
      await page.locator('.nav-item').filter({ hasText: '终端' }).click()
    }
  }
  await page.emulateMedia({ colorScheme: 'light' })
  await page.waitForFunction(() => !window.backgroundDark && getComputedStyle(document.querySelector('.xterm-viewport')).backgroundColor === 'rgb(255, 255, 255)')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Meta+p')
  await page.locator('.cmd').filter({ hasText: '主题：system' }).click()
  await check('light')
  assert.deepEqual(errors, [])
})
