import assert from 'node:assert/strict'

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
  await until(async () => ['true', 'false'].includes(await digestEnabled()), 'Auto Digest integration switch')
  const initiallyEnabled = await digestEnabled() === 'true'
  const toggleDigest = () => inShell(`document.querySelector(${JSON.stringify(digestSwitch)}).click()`)
  try {
    if (!initiallyEnabled) {
      assert.equal(await inShell("!!document.querySelector('.digest-options')"), false, 'disabled digest collapses options')
      await toggleDigest()
    }
    await until(() => inShell(`(() => {
      const options = document.querySelector('.digest-options')
      if (!options || !options.querySelector('button[aria-labelledby="digest-child-report"]:not(:disabled)')) return false
      const labels = id => [...options.querySelectorAll('[role=group][aria-labelledby="' + id + '"] button')].map(button => button.textContent.trim()).join(',')
      return labels('digest-idle_minutes') === '5m,10m,15m,30m' && labels('digest-max_daily_proposals') === '2,4,8,12'
        && !options.querySelector('input[type=checkbox], select')
    })()`), 'Auto Digest integration controls')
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
