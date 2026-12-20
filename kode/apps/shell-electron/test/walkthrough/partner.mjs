import assert from 'node:assert/strict'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

export async function botWorkspacePicker({ inDsh, until, seedPartner, profile, setPartnerFixture, usingTarget, evaluate, dsh }) {
  const agent = {
    id: 'kode-walkthrough-acp', name: 'Walkthrough ACP', type: 'custom', protocol: 'acp',
    executable: process.execPath, env: { KODE_ACP_FIXTURE_UNIQUE_SESSION: '1' },
    args: [fileURLToPath(new URL('../../../../integrations/dsh/test/fixture-acp-server.js', import.meta.url))],
  }
  await inDsh(`(async () => {
    const response = await fetch('/api/kode/agents', {
      method: 'POST', headers: {'Content-Type':'application/json'},
      body: JSON.stringify({ action:'save', profile:${JSON.stringify(agent)} }),
    })
    if (!response.ok) throw new Error('Saving the Fake ACP profile returned HTTP ' + response.status)
  })()`)
  const backendKey = await until(() => inDsh(`(async () => {
    const response = await fetch('/api/kode/bots')
    return (await response.json()).agents?.find(agent => agent.profile_id === 'kode-walkthrough-acp')?.backend_key
  })()`), 'Fake ACP backend published to the partner catalog')
  const partnerFixture = await seedPartner(profile, backendKey)
  setPartnerFixture(partnerFixture)
  const { paths, read } = partnerFixture
  const pickButton = (selector, text) => inDsh(`(() => {
    const button = [...document.querySelectorAll(${JSON.stringify(selector)})]
      .find(item => item.textContent.trim() === ${JSON.stringify(text)} || item.title === ${JSON.stringify(text)})
    if (!button || button.disabled) return false
    button.click()
    return true
  })()`)
  // Refresh the client roster after the fixture was created through the Host API.
  const beforeReload = await inDsh('performance.timeOrigin')
  await usingTarget(dsh, send => send('Page.reload'))
  await until(async () => {
    try {
      return await inDsh(`performance.timeOrigin !== ${beforeReload} && !!window.kodeDesktop && document.readyState === 'complete'`)
    } catch (error) {
      if (!/context|navigat/i.test(error.message)) throw error
      return false
    }
  }, 'partner roster reloaded')
  await inDsh(`window.addEventListener('error', event => {
    if (event.message) window.__walkthroughLastError = event.message
  })`)
  await until(() => pickButton('button', '全部伙伴'), 'partner roster navigation')
  await until(() => inDsh(`(() => {
    const button = [...document.querySelectorAll('.kode-bots-page button')]
      .find(item => item.textContent.trim().startsWith('我的伙伴'))
    button?.click()
    return Boolean(button)
  })()`), 'partner roster tab')
  assert.equal((await read()).main_session ?? null, null, 'partner already has a main session')
  await inDsh(`(() => {
    const fetch = window.fetch
    window.__walkthroughGreetingRequests = 0
    window.fetch = function (input, init) {
      if (String(input).includes('/api/kode/bots') && typeof init?.body === 'string' &&
          JSON.parse(init.body).action === 'greet') window.__walkthroughGreetingRequests++
      return fetch.call(window, input, init)
    }
    window.__walkthroughRestoreFetch = () => { window.fetch = fetch }
  })()`)
  await until(() => inDsh(`(() => {
    const card = [...document.querySelectorAll('.kode-bot-directory-card')].find(item =>
      item.textContent.includes('Walkthrough Partner'))
    const buttons = [...(card?.querySelectorAll('button') ?? [])]
    const chat = buttons.find(button => button.textContent.trim() === '发消息')
    const settings = buttons.find(button => button.textContent.trim() === '设置')
    if (!chat || !settings || chat.disabled || settings.disabled) return false
    chat.click()
    settings.click()
    return true
  })()`), 'first greeting and settings requested together')
  const boundSession = await until(async () => (await read())?.main_session?.session_id, 'main session bound')
  await until(() => pickButton('.kode-bot-settings-nav button', '模型与运行'), 'runtime and permissions tab')
  const runtimeAgent = () => inDsh("document.querySelector('.kode-bot-settings-pane')?.textContent.includes('Walkthrough ACP')")
  await until(runtimeAgent, 'Fake ACP selected in runtime settings')
  await until(() => pickButton('.kode-bot-settings-nav button', '外观'), 'appearance tab')
  await until(() => inDsh("document.querySelector('.kode-bot-settings-pane')?.getAttribute('aria-label') === '外观'"), 'appearance pane mounted')
  await until(() => pickButton('.kode-bot-settings-nav button', '模型与运行'), 'return to runtime settings')
  await until(runtimeAgent, 'Fake ACP remains selected after leaving runtime settings')
  const candidates = () => inDsh("[...document.querySelectorAll('.kode-bot-workspace-option')].map(row => row.title)")
  await until(async () => (await candidates()).includes(paths[0]), 'workspace catalog synchronized')
  const rows = await candidates()
  assert.ok(rows.includes(paths[1]))
  for (const path of paths.slice(2)) assert.ok(!rows.includes(path), 'Excluded workspace appeared: ' + path)
  assert.ok(await pickButton('.kode-bot-workspaces-path-toggle', '输入路径'))
  const field = '.kode-bot-workspaces-path input'
  await until(() => inDsh(`!!document.querySelector(${JSON.stringify(field)})`), 'manual workspace path')
  await usingTarget(dsh, async send => {
    const geometry = `(() => {
      const panel = document.querySelector('.kode-bot-workspaces-field')
      const input = document.querySelector(${JSON.stringify(field)})
      const rect = input.getBoundingClientRect()
      return panel.scrollWidth <= panel.clientWidth + 1 && rect.left >= 0 && rect.right <= innerWidth + 1
    })()`
    assert.equal(await evaluate(send, geometry), true, 'Workspace picker overflows the regular viewport')
    try {
      await send('Emulation.setDeviceMetricsOverride', { width: 740, height: 820, deviceScaleFactor: 0, mobile: false })
      await delay(150)
      assert.equal(await evaluate(send, geometry), true, 'Workspace picker overflows the narrow viewport')
    } finally {
      await send('Emulation.clearDeviceMetricsOverride')
    }
    await evaluate(send, `document.querySelector(${JSON.stringify(field)}).focus()`)
    await send('Input.insertText', { text: paths[1] })
  })
  assert.ok(await pickButton('.kode-bot-workspaces-path button', '添加'))
  await until(() => pickButton('.kode-bot-settings button', '保存更改'), 'enabled partner save')
  await until(async () => (await read())?.workspaces?.includes(paths[1]), 'persisted partner workspace')
  const associationToggle = `[...document.querySelectorAll('.kode-bot-settings-pane label')]
    .find(label => label.textContent.includes('自动关联工作区与项目记忆'))?.querySelector('input')`
  await until(() => inDsh(`Boolean(${associationToggle})`), 'automatic workspace association control')
  assert.equal(await inDsh(`(${associationToggle}).checked`), true)
  await inDsh(`(${associationToggle}).click()`)
  await until(() => pickButton('.kode-bot-settings button', '保存更改'), 'save workspace association preference')
  await until(async () => (await read())?.auto_workspace_binding === false, 'automatic workspace association disabled')
  await until(() => pickButton('.kode-bot-settings-nav button', '插件与技能'), 'skills tab')
  assert.equal(await inDsh("!!document.querySelector('.kode-bot-settings-pane .kode-error')"), false)
  assert.equal(await inDsh('window.__walkthroughLastError ?? null'), null)
  assert.equal((await read()).main_session?.session_id, boundSession)
  assert.equal(await inDsh('window.__walkthroughGreetingRequests'), 1)
  await inDsh('window.__walkthroughRestoreFetch()')
}

export async function filePreviewPermissions({ partnerFixture, inDsh, until }) {
  const workspace = partnerFixture.paths[0]
  const external = join(dirname(workspace), 'outside', 'outside.txt')
  const files = {
    'Fixture code': join(workspace, 'src', 'example.js'),
    'Fixture image': join(workspace, 'pixel.png'),
    'Fixture directory': workspace + sep,
    'Fixture outside': external,
  }
  const task = Object.entries(files).map(([label, path]) => `[${label}](${path.replaceAll('\\', '/')})`).join('\n\n')
  const ordinary = await inDsh(`(async () => {
    const response = await fetch('/api/kode/session-create', {
      method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify(${JSON.stringify({
        title: 'Walkthrough File Preview', workspace, task,
        agent: 'kode-walkthrough-acp', idempotency_key: 'walkthrough-file-preview',
      })}),
    })
    if (!response.ok) throw new Error('Creating the Fake ACP preview session returned HTTP ' + response.status)
    return (await response.json()).address.session_id
  })()`)
  const fsStatus = (sessionId, path) => inDsh(`(async () => {
    const query = new URLSearchParams(${JSON.stringify({ path, session_id: sessionId })})
    return (await fetch('/api/kode/fs/download?' + query)).status
  })()`)
  const partner = (await partnerFixture.read())?.main_session?.session_id
  assert.ok(partner, 'Sample partner has no session')
  assert.equal(await fsStatus(partner, external), 200)
  assert.equal(await fsStatus(ordinary, external), 403)
  await inDsh(`location.hash = 'kode-open-session=' + encodeURIComponent(${JSON.stringify(ordinary)})`)
  const open = label => until(() => inDsh(`(() => {
    const link = [...document.querySelectorAll('a, button, [role=link], [data-kode-kind]')].find(item =>
      item.textContent.trim() === ${JSON.stringify(label)})
    link?.click()
    return Boolean(link)
  })()`), label + ' message reference')
  await open('Fixture code')
  await until(() => inDsh("document.querySelector('.kode-file-code')?.textContent.includes('export const walkthrough = true')"), 'code preview')
  await open('Fixture image')
  await until(() => inDsh("document.querySelector('img.kode-file-media')?.naturalWidth === 1"), 'decoded PNG preview')
  await open('Fixture directory')
  await until(() => inDsh("document.querySelector('.kode-dir-list .kode-dir-row')?.title === 'src'"), 'directory-first order')
  assert.equal(await inDsh(`!!document.querySelector('.kode-dir-row[title=".hidden"]')`), false)
  await inDsh("document.querySelector('.kode-dir-filter input').click()")
  await until(() => inDsh(`!!document.querySelector('.kode-dir-row[title=".hidden"]')`), 'hidden file toggle')
  await inDsh("document.querySelector('.kode-dir-row[title=src]').click()")
  await until(() => inDsh("!!document.querySelector('.kode-preview-trail button[title]')"), 'parent breadcrumb')
  await open('Fixture outside')
  await until(() => inDsh("!!document.querySelector('.kode-file-preview [role=alert]')"), 'controlled forbidden preview')
}
