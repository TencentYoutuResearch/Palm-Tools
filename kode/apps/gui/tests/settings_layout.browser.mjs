import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chromium, webkit } from 'playwright'
import { preview } from 'vite'

const bots = Array.from({ length: 24 }, (_, index) => ({
  id: `bot-${index}`,
  name: `Fixture partner ${index}`,
  backend_key: 'codex',
  persona: '',
  inferred_workspaces: Array.from({ length: 8 }, (_, workspace) => ({
    path: `/fixture/workspace-${workspace}`,
  })),
}))
const backends = Array.from({ length: 20 }, (_, index) => ({
  key: `fixture-${index}`,
  name: `Fixture backend ${index}`,
  command: 'fixture-cli',
  default_model: null,
  enabled: true,
}))
const extensions = Array.from({ length: 16 }, (_, index) => ({
  id: `fixture.extension-${index}`,
  enabled: true,
}))
const prompt = Array.from({ length: 100 }, () => 'Memory prompt fixture').join('\n') + '\nLast prompt line'

// Exercise the built renderer with deterministic desktop IPC responses.
async function checkBottom(scroller, children, label, mustScroll = false) {
  await scroller.waitFor({ state: 'visible' })
  const result = await scroller.evaluate((container, { children, mustScroll }) => {
    const overflow = container.scrollHeight - container.clientHeight
    const issues = []
    if (mustScroll && overflow <= 1) issues.push('fixture did not overflow')
    if (overflow > 1 && !['auto', 'scroll'].includes(getComputedStyle(container).overflowY)) {
      issues.push('overflow is not user-scrollable')
    }

    container.scrollTop = container.scrollHeight
    if (Math.abs(overflow - container.scrollTop) > 1) issues.push('scroll did not reach the bottom')

    const elements = [...container.querySelectorAll(children)]
      .filter(element => element.getBoundingClientRect().height > 0)
    const last = elements.reduce((bottom, element) =>
      !bottom || element.getBoundingClientRect().bottom >= bottom.getBoundingClientRect().bottom ? element : bottom, null)
    if (!last) return [...issues, 'no rendered bottom element']
    const rect = last.getBoundingClientRect()
    let top = 0
    let bottom = innerHeight
    for (let ancestor = last.parentElement; ancestor; ancestor = ancestor.parentElement) {
      if (getComputedStyle(ancestor).overflowY === 'visible') continue
      const edge = ancestor.getBoundingClientRect().top + ancestor.clientTop
      top = Math.max(top, edge)
      bottom = Math.min(bottom, edge + ancestor.clientHeight)
    }
    if (rect.top < top - 1 || rect.bottom > bottom + 1) issues.push('bottom element is clipped')
    const bounds = container.getBoundingClientRect()
    if (bounds.top < 0 || bounds.bottom > innerHeight) issues.push('scroll region extends beyond viewport')
    return issues
  }, { children, mustScroll })
  assert.deepEqual(result, [], label)
}

test('built TUI settings at desktop and short window sizes', async t => {
  const server = await preview({ preview: { host: '127.0.0.1', port: 0 } })
  t.after(() => server.close())

  for (const engine of [chromium, webkit]) {
    await t.test(engine.name(), async t => {
      const browser = await engine.launch()
      t.after(() => browser.close())
      for (const installed of [false, true]) {
        await t.test(`first terminal launch, CLI installed: ${installed}`, async t => {
          const page = await browser.newPage({ locale: 'en-US' })
          t.after(() => page.close())
          page.setDefaultTimeout(5000)
          await page.addInitScript(installed => {
            const backend = { key: 'codex', command: 'codex', name: 'Codex', enabled: true }
            const replies = {
              get_startup_mode: 'choose', get_locale: 'en', get_theme: 'dark',
              list_backends: [backend], list_all_backends: [backend],
              backend_catalog: [{ ...backend, command_path: installed ? '/fixture/codex' : null }],
              cloud_sync_status: { backends: [] }, cloud_sync_workers: { workers: [] },
              list_bots: { bots: [] }, shared_runtime_sessions: { sessions: [], runtimes: {} },
              memory_mcp_check: { backends: {} }, get_home_dir: '/fixture',
            }
            window.kodeShell = {
              invoke: async (command, args) => {
                if (command === 'set_session_view') window.chosen = args.mode
                if (command === 'integration_action') return { tasks: [] }
                return replies[command] ?? []
              },
              onEvent: () => () => {}, onChannel: () => () => {},
            }
          }, installed)
          await page.goto(server.resolvedUrls.local[0])
          await page.locator('.choices button').last().click()
          await page.locator('.startup-overlay, .first-run').first().waitFor({ state: 'hidden' })
          assert.equal(await page.evaluate(() => window.chosen), 'tui')
          assert.equal(await page.locator('.nav-close').count(), installed ? 0 : 1)
        })
      }
      for (const [width, height] of [[1280, 820], [900, 600], [900, 420]]) {
        await t.test(`${width}x${height}`, async t => {
          const page = await browser.newPage({ viewport: { width, height }, locale: 'en-US' })
          t.after(() => page.close())
          page.setDefaultTimeout(5000)
          await page.addInitScript(({ bots, backends, extensions, prompt }) => {
            const replies = {
              get_startup_mode: 'tui',
              cloud_sync_status: { backends: [] },
              get_locale: 'en',
              get_theme: 'dark',
              get_home_dir: '/fixture',
              list_backends: backends,
              list_all_backends: backends,
              extension_list: extensions,
              list_avatar_library: { running: [], awaiting: [], idle: [], error: [], gallery: [] },
              cloud_sync_workers: { workers: [] },
              shared_runtime_sessions: { sessions: [], runtimes: {} },

              get_session_view: 'tui',
              list_bots: { bots },
              memory_mcp_check: { backends: [] },
              memory_prompt_status: { enabled: true, preview_bytes: prompt.length, preview: prompt },
              'app.getVersion': '0.2.2',
            }
            window.kodeShell = {
              invoke: async (command, args) => {
                if (command === 'integration_action') {
                  if (args.action === 'bot_tasks') return { tasks: [] }
                  return args.action === 'auto_digest'
                    ? { enabled: true, bot_overrides: {}, idle_minutes: 15, max_daily_proposals: 4, ...args.payload }
                    : { settings: { messaging_enabled: true, memory_enabled: true, session_lifecycle_enabled: true } }
                }
                return replies[command] ?? []
              },
              onEvent: () => () => {},
              onChannel: () => () => {},
            }
          }, { bots, backends, extensions, prompt })

          await page.goto(server.resolvedUrls.local[0])

          await page.getByRole('button', { name: /^(open )?settings$/i }).click()
          const settings = page.locator('.dialog').filter({ has: page.locator('.nav-close') })
          const nav = settings.locator('.nav')
          const tabs = nav.locator('.nav-item')
          await tabs.first().waitFor()
          assert.deepEqual(await nav.locator('.nav-group').allTextContents(), ['Basics', 'Workflow', 'Extensions'])
          assert.equal(await tabs.count(), 15)
          for (const tab of await tabs.all()) {
            const label = (await tab.locator('span').first().innerText()).trim()
            await t.test(label, async () => {
              await tab.click()
              assert.ok(await tab.evaluate(button => button.classList.contains('active')))
              const content = settings.locator('.content').first()
              const longList = ['Backends', 'Extensions'].includes(label)
              if (label === 'Backends') await content.getByText(backends.at(-1).name, { exact: true }).waitFor()
              if (label === 'Extensions') await content.getByText(extensions.at(-1).id, { exact: true }).first().waitFor()
              await checkBottom(content, 'button, input:not([type=hidden]), select, textarea, p, li, small, h2', label, longList)
              if (label === 'Integrations') {
                const quota = content.getByRole('combobox', { name: 'Rolling 24-hour quota' })
                assert.deepEqual(await quota.locator('option').evaluateAll(options => options.map(option => option.value)),
                  Array.from({ length: 50 }, (_, index) => String(index + 1)))
                assert.equal(await quota.inputValue(), '4')
                await quota.selectOption('50')
                assert.equal(await quota.inputValue(), '50')
                assert.deepEqual((await content.locator('.digest-group h4').allInnerTexts()).map(text => text.trim()),
                  ['Triggers', 'Quota & cooldown'])
                assert.equal(await quota.getAttribute('class'), 'digest-select')
                assert.match(await content.locator('.digest-row-copy .row-desc').innerText(), /Approvals free up quota; rejection cooldown/)
                const language = content.getByRole('combobox', { name: 'Memory content language' })
                assert.equal(await language.inputValue(), '')
                await language.selectOption('ja')
                await language.locator('option:checked').filter({ hasText: /Japanese/ }).waitFor()
                assert.equal(await quota.inputValue(), '50')
                await language.selectOption('')
                assert.equal(await language.inputValue(), '')
              }
            })
          }
          await checkBottom(nav, '.nav-close', 'Settings close', height < 600)
          await nav.locator('.nav-close').click()
          await settings.waitFor({ state: 'hidden' })

          await page.getByRole('button', { name: '管理伙伴' }).click()
          const manager = page.locator('dialog[aria-labelledby="bot-manager-title"]')
          const lastBot = manager.getByRole('button', { name: bots.at(-1).name, exact: true })
          await lastBot.waitFor()
          await checkBottom(manager, 'nav button', 'Partner list', true)
          await lastBot.click()
          await checkBottom(manager, 'footer button', 'Partner edit form', true)
          await manager.locator('header button').click()
          await manager.waitFor({ state: 'hidden' })

          await page.getByRole('button', { name: 'Show workspace inspector' }).click()
          const inspector = page.getByRole('complementary', { name: 'Workspace inspector' })
          await inspector.getByRole('button', { name: 'Hide workspace inspector' }).click()
          await inspector.waitFor({ state: 'hidden' })

          await page.keyboard.press('Control+p')
          const palette = page.getByRole('dialog', { name: /command palette/i })
          const search = palette.getByRole('textbox')
          const promptCommand = /preview.*prompt|prompt.*preview/i
          await search.fill('prompt')
          const command = palette.getByRole('option', { name: promptCommand })
          await command.waitFor()
          await search.fill((await command.innerText()).split('\n')[0])
          await palette.getByRole('option', { selected: true, name: promptCommand }).waitFor()
          await search.press('Enter')
          const preview = page.locator('.prompt-preview-dialog pre')
          await preview.waitFor()
          assert.match(await preview.innerText(), /Last prompt line$/)
          const clipped = await preview.evaluate(element => {
            const line = new Range()
            line.setStart(element.lastChild, element.textContent.lastIndexOf('\n') + 1)
            line.setEndAfter(element.lastChild)
            if (element.scrollHeight <= element.clientHeight) return true
            element.scrollTop = element.scrollHeight
            const last = line.getBoundingClientRect()
            const bounds = element.getBoundingClientRect()
            return last.top < bounds.top || last.bottom > Math.min(bounds.bottom, innerHeight)
          })
          assert.equal(clipped, false, 'Last prompt line is fully visible')
        })
      }
    })
  }
})
