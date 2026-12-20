import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export async function coldStart({ targets, until, usingTarget, evaluate, signal, setDsh }) {
  const dsh = await until(async () => (await targets()).find(target =>
    target.url.startsWith('http://127.0.0.1:') && /DeepSeek Harness/.test(target.title)), 'built-in DSH', 480000, signal)
  setDsh(dsh)
  await until(() => usingTarget(dsh, send => evaluate(send, `(() => {
    const root = document.querySelector('#app') || document.body
    const bounds = root?.getBoundingClientRect()
    return !!window.kodeDesktop && !!window.kodeHost &&
      document.documentElement.dataset.kodeEmbed === '1' &&
      root?.childElementCount > 0 && bounds?.width > 0 && bounds.height > 0
  })()`)), 'built-in DSH viewport attached', 30000, signal)
}

export async function viewRestack({ shell, dsh, usingTarget, evaluate, targets, until, diag }) {
  await usingTarget(shell, send => evaluate(send, `(async () => {
    const port = document.querySelector('.ext-port')
    if (!port) throw new Error('ExtensionViewPort is missing')
    const {x,y,width,height} = port.getBoundingClientRect()
    if (!(width > 0 && height > 0)) throw new Error('ExtensionViewPort has no bounds')
    await window.kodeShell.invoke('extension_view_show', {
      extension:'kode.new-ui',view:'dsh',rect:{x,y,width,height},restack:true
    })
  })()`))
  assert.ok((await targets()).some(target => target.id === dsh.id), 'Restack replaced DSH')
  await until(async () => (await diag()).includes('"event":"restack"'), 'restack diagnostics')
}

export async function sidebarIsolation({ fixture, dsh, usingTarget, evaluate, until, targets }) {
  const url = 'http://127.0.0.1:' + fixture.address().port
  await usingTarget(dsh, send => evaluate(send, `(async () => {
    await window.kodeDesktop.browser.request('create', {id:'walkthrough',url:${JSON.stringify(url)}})
    await window.kodeDesktop.browser.request('bounds', {id:'walkthrough',rect:{x:420,y:100,width:420,height:500}})
  })()`))
  const sidebar = await until(async () => (await targets()).find(target => target.title === 'Walkthrough sidebar'), 'sidebar')
  assert.equal(await usingTarget(sidebar, send => evaluate(send, `(() => {
    const checkbox = document.querySelector('input')
    const before = document.hasFocus()
    checkbox.click()
    return !before && !document.hasFocus() && checkbox.checked && !window.kodeShell && !window.kodeDesktop
  })()`)), true)
}

export async function usageIsland({ until, targets, dsh, usingTarget, evaluate }) {
  const island = await until(async () => (await targets()).find(target =>
    target.url === 'about:blank' && /Kode/.test(target.title)), 'native usage island')
  const pages = await targets()
  assert.ok(pages.some(target => target.url.startsWith('kode-app://gui/')))
  assert.ok(pages.some(target => target.id === dsh.id))
  assert.ok(pages.some(target => target.title === 'Walkthrough sidebar'))
  assert.equal(await usingTarget(island, send => evaluate(send,
    '!document.hasFocus() && !window.kodeShell && !window.kodeDesktop')), true)
}

export async function modalOcclusion({ inShell, inDsh, until }) {
  const snapshot = () => inShell("window.kodeShell.invoke('walkthrough_view_snapshot')")
  const visible = async (expected) => {
    const state = await snapshot()
    return state.dsh?.visible === expected &&
      state.sidebar.find(page => page.id === 'walkthrough')?.visible === expected
  }
  await until(() => visible(true), 'visible native views before Settings')
  const before = (await snapshot()).dsh.bounds
  await inShell("window.dispatchEvent(new KeyboardEvent('keydown', { key: ',', metaKey: true, ctrlKey: true }))")
  await until(() => inShell("!!document.querySelector('[role=dialog][aria-modal=true] .nav-close')"), 'Settings dialog')
  await until(() => visible(false), 'native views hidden behind Settings')
  await inShell("document.querySelector('#settings-nav-integrations').click()")
  const digestSwitch = 'button[aria-labelledby="digest"]'
  const digestEnabled = () => inShell(`document.querySelector(${JSON.stringify(digestSwitch)})?.getAttribute('aria-checked')`)
  await until(() => inShell(`!!document.querySelector(${JSON.stringify(digestSwitch + ':not(:disabled)')})`), 'Auto Digest integration switch')
  const initiallyEnabled = await digestEnabled() === 'true'
  const toggleDigest = () => inShell(`document.querySelector(${JSON.stringify(digestSwitch)}).click()`)
  try {
    if (!initiallyEnabled) {
      assert.equal(await inShell("!!document.querySelector('.digest-options')"), false, 'disabled digest collapses options')
      await toggleDigest()
    }
    const digestOptions = () => inShell(`(() => {
      const options = document.querySelector('.digest-options')
      const labels = id => [...(options?.querySelectorAll('[role=group][aria-labelledby="' + id + '"] button') ?? [])]
        .map(button => button.textContent.replace(/\\s/g, ''))
      return {
        childReportReady: !!options?.querySelector('button[aria-labelledby="digest-child-report"]:not(:disabled)'),
        idle: labels('digest-idle_minutes'),
        quota: Array.from(options?.querySelectorAll('#digest-max_daily_proposals option') ?? [], option => option.value),
        legacyControls: !!options?.querySelector('input[type=checkbox], select:not(#digest-max_daily_proposals)'),
      }
    })()`)
    await until(async () => (await digestOptions()).childReportReady, 'enabled Auto Digest child-report switch')
    assert.deepEqual(await digestOptions(), {
      childReportReady: true, idle: ['5m', '10m', '15m', '30m'], quota: Array.from({ length: 50 }, (_, index) => String(index + 1)), legacyControls: false,
    })
    const idleChoice = '[role=group][aria-labelledby="digest-idle_minutes"] button'
    const selectIdle = value => inShell(`[...document.querySelectorAll(${JSON.stringify(idleChoice)})]
      .find(button => button.textContent.trim() === ${JSON.stringify(value)}).click()`)
    const selectedIdle = () => inShell(`document.querySelector(${JSON.stringify(idleChoice + '[aria-pressed=true]')})?.textContent.trim()`)
    const initialIdle = await selectedIdle()
    const changedIdle = initialIdle === '15m' ? '10m' : '15m'
    await selectIdle(changedIdle)
    await until(async () => await selectedIdle() === changedIdle, 'saved Auto Digest idle delay')
    await selectIdle(initialIdle)
    await until(async () => await selectedIdle() === initialIdle, 'restored Auto Digest idle delay')
    const quotaSelector = '#digest-max_daily_proposals'
    const selectedQuota = () => inShell(`document.querySelector(${JSON.stringify(quotaSelector)})?.value`)
    const selectQuota = value => inShell(`(() => {
      const select = document.querySelector(${JSON.stringify(quotaSelector)})
      select.value = ${JSON.stringify(value)}
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })()`)
    const initialQuota = await selectedQuota()
    const changedQuota = initialQuota === '50' ? '1' : '50'
    try {
      await selectQuota(changedQuota)
      await until(() => inShell(`(async () => (await window.kodeShell.invoke('integration_action', {
        action: 'auto_digest'
      })).max_daily_proposals === Number(${JSON.stringify(changedQuota)}))()`), 'saved Auto Digest quota')
    } finally {
      await selectQuota(initialQuota)
      await until(() => inShell(`(async () => (await window.kodeShell.invoke('integration_action', {
        action: 'auto_digest'
      })).max_daily_proposals === Number(${JSON.stringify(initialQuota)}))()`), 'restored Auto Digest quota')
    }
  } finally {
    if (!initiallyEnabled && await digestEnabled() === 'true') {
      await toggleDigest()
      await until(async () => await digestEnabled() === 'false', 'restored Auto Digest setting')
    }
  }
  await inShell("document.querySelector('[role=dialog] .nav-close').click()")
  await until(() => visible(true), 'native views restored after Settings')
  assert.deepEqual((await snapshot()).dsh.bounds, before, 'Settings changed restored DSH bounds')
  await inDsh("window.kodeDesktop.browser.request('close', { id: 'walkthrough' })")
}

export async function desktopTui({ inShell, until, profile }) {
  const name = 'Walkthrough TUI Partner'
  const backend = 'walkthrough-pty'
  await inShell(`(async () => {
    window.__tuiErrors = []
    window.addEventListener('error', event => window.__tuiErrors.push(event.message))
    window.addEventListener('unhandledrejection', event => window.__tuiErrors.push(String(event.reason)))
    await window.kodeShell.invoke('mutate_bots', {
      change: { action: 'upsert', bot: { name: ${JSON.stringify(name)}, backend_key: ${JSON.stringify(backend)} } }
    })
  })()`)
  const switchMode = async () => {
    await inShell("window.dispatchEvent(new KeyboardEvent('keydown', { key: ',', metaKey: true, ctrlKey: true }))")
    await until(() => inShell("!!document.querySelector('.mode-tab')"), 'desktop work mode settings')
    await inShell("document.querySelector('.mode-tab').click()")
    await until(() => inShell(`(() => {
      const button = document.querySelector('button.mode-switch:not(:disabled)')
      if (!button) return false
      button.click()
      return true
    })()`), 'work mode switch')
    await until(() => inShell("!document.querySelector('.mode-tab')"), 'work mode settings closed')
  }
  const dshVisible = () => inShell("(async () => (await window.kodeShell.invoke('walkthrough_view_snapshot')).dsh?.visible)()")
  await switchMode()
  await until(async () => (await dshVisible()) === false, 'DSH hidden on return to the shell')
  await until(() => inShell(`[...document.querySelectorAll('.bot-card')].some(card => card.title === ${JSON.stringify(name)})`), 'TUI partner card')
  await inShell(`[...document.querySelectorAll('.bot-card')].find(card => card.title === ${JSON.stringify(name)}).click()`)
  await until(() => inShell("!!document.querySelector('.term-wrapper.visible .xterm')"), 'partner PTY')
  await until(() => inShell(`(async () => {
    const roster = await window.kodeShell.invoke('list_bots')
    return roster.bots.some(bot => bot.name === ${JSON.stringify(name)} && bot.main_session?.runtime === 'gui')
  })()`), 'partner PTY bound as the main conversation')
  // Exercise the renderer handoff again with an xterm already mounted.
  await switchMode()
  await until(dshVisible, 'DSH shown over a live PTY')
  await switchMode()
  await until(async () => (await dshVisible()) === false, 'DSH hidden with a live PTY')
  await until(() => inShell("!!document.querySelector('.term-wrapper.visible .xterm')"), 'partner PTY visible again')
  for (const directory of ['.builder', 'bot_deadbeef']) {
    const cwd = join(dirname(profile), '.kode', 'plugins', 'bots', directory)
    await mkdir(cwd, { recursive: true })
    await inShell(`window.kodeShell.invoke('spawn_session', {
      backendKey: ${JSON.stringify(backend)}, transportKind: 'pty', cwd: ${JSON.stringify(cwd)}
    })`)
  }
  await inShell("document.querySelector('.bot-nest-manage').click()")
  await until(() => inShell("!!document.querySelector('dialog[open] #bot-manager-title')"), 'native partner management')
  const state = await inShell(`({
    errors: window.__tuiErrors,
    fatal: document.body.textContent.includes('[kode-gui boot fatal]'),
    internal: /bot_[a-f0-9]+|[.]builder/.test(document.querySelector('.sidebar').innerText),
  })`)
  assert.deepEqual(state, { errors: [], fatal: false, internal: false })
}
