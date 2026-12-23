import { headlessArgs, resolveChrome } from './headless-chrome.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'

const stylesSource = await readFile(new URL('../src/agent-client/styles.js', import.meta.url), 'utf8')

function runtimeCss() {
  let css = ''
  const styleNode = { textContent: '', remove() {} }
  vm.runInNewContext(stylesSource, {
    document: { createElement: () => styleNode, head: { append(node) { css = node.textContent } } },
    ctx: { effect() {} },
    sidebarIconSize: 16,
    automationMask: '',
    pluginMask: '',
  })
  return css
}

// Upstream rail geometry: a 56px column with 10px side padding leaves a 36px
// footer stack. The design tokens below mirror dsh-client-ui-theme's light and
// dark aliases; the Kode style tag is shipped after them.
const themeCss = `
:root{
  --dsw-alias-bg-layer-1:#fff;
  --dsw-alias-bg-layer-2:#f7f8fa;
  --dsw-alias-bg-module-platform:#eeeff2;
  --dsw-alias-label-primary:#1b1d21;
  --dsw-alias-label-tertiary:#7e848d;
  --dsw-alias-interactive-bg-hover:rgba(0,0,0,.06);
  --dsw-alias-border-l2:rgba(0,0,0,.12);
  --dsw-alias-state-business-primary:#3d6ff5;
  --dsw-alias-state-success-primary:#1a7f37;
  --dsw-alias-state-error-primary:#cf222e;
  --dsw-specific-sidebar-fill:#fafbfc;
  --dsw-focus-ring-color:#3d6ff5;
  --dsh-sidebar-paint-inset:3px;
}
body[data-ds-dark-theme]{
  --dsw-alias-bg-layer-1:#14161a;
  --dsw-alias-bg-layer-2:#1c1d20;
  --dsw-alias-bg-module-platform:#26282e;
  --dsw-alias-label-primary:#eef0f2;
  --dsw-alias-label-tertiary:#b0b5bc;
  --dsw-alias-interactive-bg-hover:rgba(255,255,255,.08);
  --dsw-alias-border-l2:rgba(255,255,255,.12);
  --dsw-alias-state-business-primary:#6690ff;
  --dsw-alias-state-success-primary:#3fb950;
  --dsw-alias-state-error-primary:#f85149;
  --dsw-specific-sidebar-fill:#1c1d20;
  --dsw-focus-ring-color:#6690ff;
}
body{margin:0;font:14px -apple-system,BlinkMacSystemFont,sans-serif}
.rail{box-sizing:border-box;display:flex;flex-direction:column;width:56px;padding:18px 10px 6px;background:var(--dsw-specific-sidebar-fill)}
.rail.is-expanded{width:212px;padding:6px 8px}
.footArea{display:flex;flex-direction:column;align-items:center}
.settingsArea{display:flex;justify-content:center;width:auto;min-width:0}
.rail.is-expanded .settingsArea{width:100%}
[data-slot="settings.launcher"]{min-width:0}
.menu-root{position:relative;display:inline-flex}
.kode-account-update>svg{width:14px;height:14px}
`

const states = {
  collapsedIdleLight: { dark: false, expanded: false, update: null },
  collapsedIdleDark: { dark: true, expanded: false, update: null },
  collapsedAvailableLight: { dark: false, expanded: false, update: 'available' },
  collapsedAvailableDark: { dark: true, expanded: false, update: 'available' },
  collapsedReadyDark: { dark: true, expanded: false, update: 'ready' },
  collapsedBusyLight: { dark: false, expanded: false, update: 'busy' },
  expandedAvailableLight: { dark: false, expanded: true, update: 'available' },
  baselineDisabledLight: { dark: false, expanded: false, update: 'available', disableKodeCss: true },
}

test('collapsed account launcher is a centered 36px footer stack in every update state', async t => {
  const css = runtimeCss()
  const chrome = resolveChrome()
  if (!chrome) { t.skip('headless Chrome is not installed'); return }

  const dir = await mkdtemp(join(tmpdir(), 'kode-collapsed-rail-'))
  const browser = spawn(chrome, [
    ...headlessArgs, '--disable-gpu', '--no-sandbox', '--remote-debugging-port=0',
    `--user-data-dir=${join(dir, 'chrome-profile')}`, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] })
  let ws
  try {
    const debuggerUrl = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Chrome DevTools startup timed out')), 15000)
      const finish = (error, url) => {
        clearTimeout(timer)
        if (error) reject(error)
        else resolve(url)
      }
      let stderr = ''
      browser.stderr.on('data', chunk => {
        stderr += chunk
        const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/)
        if (match) finish(null, match[1])
      })
      browser.once('error', finish)
      browser.once('exit', code => finish(new Error(`Chrome exited (${code}): ${stderr}`)))
    })
    const port = new URL(debuggerUrl).port
    const targets = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(10000) }).then(response => response.json())
    const page = targets.find(target => target.type === 'page')
    assert.ok(page, 'Chrome opened a page target')
    ws = new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Chrome DevTools connection timed out')), 10000)
      ws.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('Chrome DevTools connection failed')) }, { once: true })
    })
    let nextId = 0
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++nextId
      const finish = message => {
        clearTimeout(timer)
        ws.removeEventListener('message', receive)
        if (message.error) reject(new Error(message.error.message))
        else resolve(message.result)
      }
      const receive = event => {
        const message = JSON.parse(event.data)
        if (message.id === id) finish(message)
      }
      const timer = setTimeout(() => finish({ error: { message: `Chrome DevTools timed out on ${method}` } }), 10000)
      ws.addEventListener('message', receive)
      ws.send(JSON.stringify({ id, method, params }))
    })
    const emulateMotion = value => cdp('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value }],
    })
    const evaluate = async expression => {
      const response = await cdp('Runtime.evaluate', { expression, returnByValue: true })
      assert.equal(response.exceptionDetails, undefined, expression)
      return response.result.value
    }
    await emulateMotion('no-preference')
    const { frameTree } = await cdp('Page.getFrameTree')
    const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style id="theme">${themeCss}</style>
<style id="kode-css">${css}</style>
</head>
<body>
<div class="rail" id="rail">
  <div class="footArea">
    <div class="settingsArea">
      <div data-slot="settings.launcher">
        <div class="kode-account-launcher" data-collapsed="true">
          <span class="menu-root">
            <button type="button" class="kode-account-trigger" data-collapsed="true" title="Kode account: M">
              <span class="kode-account-avatar">M<span class="kode-account-dot kode-dot-online"></span></span>
            </button>
          </span>
          <button type="button" class="kode-account-update" data-update-state="available"><svg></svg></button>
        </div>
      </div>
    </div>
  </div>
</div>
<pre id="out"></pre>
<script>
  const rail = document.getElementById('rail')
  const launcher = document.querySelector('.kode-account-launcher')
  const trigger = document.querySelector('.kode-account-trigger')
  const avatar = document.querySelector('.kode-account-avatar')
  const dot = document.querySelector('.kode-account-dot')
  const slot = document.querySelector('[data-slot="settings.launcher"]')
  const original = document.querySelector('.kode-account-update')
  const rect = el => {
    const r = el.getBoundingClientRect()
    return { x:+r.x.toFixed(2), y:+r.y.toFixed(2), width:+r.width.toFixed(2), height:+r.height.toFixed(2),
      right:+r.right.toFixed(2), bottom:+r.bottom.toFixed(2), top:+r.top.toFixed(2),
      cx:+(r.x + r.width/2).toFixed(2), cy:+(r.y + r.height/2).toFixed(2) }
  }
  const cs = (el, pseudo) => getComputedStyle(el, pseudo)
  function read() {
    const update = document.querySelector('.kode-account-update')
    const s = cs(launcher)
    return {
      rail: rect(rail), railPadLeft: cs(rail).paddingLeft, railPadRight: cs(rail).paddingRight,
      slot: rect(slot),
      launcher: rect(launcher),
      launcherDirection: s.flexDirection, launcherGap: s.rowGap,
      launcherMarginStart: s.marginInlineStart, launcherMarginEnd: s.marginInlineEnd,
      launcherPaddingStart: s.paddingInlineStart,
      trigger: rect(trigger), triggerTitle: trigger.title,
      avatar: rect(avatar), avatarBackground: cs(avatar).backgroundColor, avatarShadow: cs(avatar).boxShadow,
      dot: rect(dot), dotShadow: cs(dot).boxShadow, dotZIndex: cs(dot).zIndex, dotBorder: cs(dot).borderTopWidth,
      update: update ? rect(update) : null,
      updateColor: update ? cs(update).color : null,
      updateVar: update ? cs(update).getPropertyValue('--kode-upd-color').trim() : null,
      updateBackground: update ? cs(update).backgroundColor : null,
      updateBorderWidth: update ? cs(update).borderTopWidth : null,
      updateBorderColor: update ? cs(update).borderTopColor : null,
      updateSize: update ? [cs(update).width, cs(update).height] : null,
      updateProgress: update ? cs(update, '::after').width : null,
      updateProgressContent: update ? cs(update, '::after').content : null,
      updateAnimation: update ? cs(update.querySelector('svg')).animationName : null,
    }
  }
  function setState(opts) {
    document.body.toggleAttribute('data-ds-dark-theme', !!opts.dark)
    rail.classList.toggle('is-expanded', !!opts.expanded)
    launcher.setAttribute('data-collapsed', opts.expanded ? 'false' : 'true')
    trigger.setAttribute('data-collapsed', opts.expanded ? 'false' : 'true')
    document.getElementById('kode-css').sheet.disabled = !!opts.disableKodeCss
    let update = document.querySelector('.kode-account-update')
    if (!opts.update) { if (update) update.remove() }
    else {
      if (!update) launcher.append(original)
      update = document.querySelector('.kode-account-update')
      update.setAttribute('data-update-state', opts.update)
      // The 120ms color transition would return the previous state's color
      // immediately after an attribute change; geometry must read settled CSS.
      update.style.transition = 'none'
      if (opts.update === 'busy') update.style.setProperty('--kode-update-progress', '25%')
      else update.style.removeProperty('--kode-update-progress')
    }
  }
  const result = {}
  for (const [name, opts] of Object.entries(${JSON.stringify(states)})) {
    setState(opts)
    result[name] = read()
  }
  document.getElementById('out').textContent = JSON.stringify(result)
</script>
</body>
</html>`
    await cdp('Page.setDocumentContent', { frameId: frameTree.frame.id, html })
    assert.equal(await evaluate("matchMedia('(prefers-reduced-motion: no-preference)').matches"), true)
    const result = JSON.parse(await evaluate("document.getElementById('out').textContent"))
    await emulateMotion('reduce')
    assert.equal(await evaluate("matchMedia('(prefers-reduced-motion: reduce)').matches"), true)
    const reduced = await evaluate("setState({ update: 'busy' }); read()")
    assert.equal(reduced.updateAnimation, 'none', 'busy respects reduced motion')

    const alpha = color => {
      const slash = color.match(/\/\s*([\d.]+)\)/)
      if (slash) return Number(slash[1])
      const m = color.match(/rgba?\([^)]*?,\s*([\d.]+)\)/)
      return m ? Number(m[1]) : 1
    }
    const neutral = color => /^rgba?\(255,\s*255,\s*255/.test(color) || /^rgba?\(0,\s*0,\s*0/.test(color)
    const intersects = (a, b) => a.x < b.right && b.x < a.right && a.top < b.bottom && b.top < a.bottom

    for (const [name, opts] of Object.entries(states)) {
      const s = result[name]
      assert.ok(s, `${name} was measured`)
      if (opts.disableKodeCss) continue
      const padLeft = parseFloat(s.railPadLeft)
      const padRight = parseFloat(s.railPadRight)
      if (!opts.expanded) {
        assert.ok(s.launcher.width <= 36.01, `${name}: launcher fits the 36px rail (${s.launcher.width})`)
        assert.equal(s.launcherDirection, 'column-reverse', `${name}: vertical footer stack`)
        assert.equal(s.launcherGap, '4px', `${name}: 4px rhythm`)
        assert.ok(s.launcher.x >= s.rail.x + padLeft - 0.01 && s.launcher.right <= s.rail.right - padRight + 0.01,
          `${name}: no negative overflow (${s.launcher.x}..${s.launcher.right} in ${s.rail.x + padLeft}..${s.rail.right - padRight})`)
        assert.ok(parseFloat(s.launcherMarginStart) >= 0 && parseFloat(s.launcherMarginEnd) >= 0,
          `${name}: no negative inline margins`)
        assert.equal(s.launcherPaddingStart, '0px', `${name}: no inline padding`)
        assert.equal(s.trigger.width, 36, `${name}: trigger is 36px wide`)
        assert.equal(s.trigger.height, 36, `${name}: trigger is 36px high`)
        assert.equal(s.triggerTitle, 'Kode account: M', `${name}: collapsed avatar has a native title`)
      } else {
        assert.equal(s.launcherDirection, 'row', `${name}: expanded launcher stays horizontal`)
        assert.deepEqual(s.updateSize, ['28px', '28px'], `${name}: expanded control is 28x28`)
        assert.ok(s.update.x >= s.trigger.right - 0.01, `${name}: update follows the trigger to the right`)
        assert.ok(Math.abs(s.update.cy - s.trigger.cy) <= 1, `${name}: expanded row shares a center axis`)
      }
      assert.notEqual(s.avatarBackground, 'rgba(0, 0, 0, 0)', `${name}: avatar has a real background`)
      assert.ok(alpha(s.avatarBackground) > 0, `${name}: avatar background is not transparent`)
      assert.match(s.avatarShadow, /inset/, `${name}: avatar has a hairline inset edge`)
      assert.equal(s.dotZIndex, '2', `${name}: sync dot sits above the avatar`)
      assert.equal(s.dotBorder, '0px', `${name}: sync dot uses a box-shadow ring instead of a border`)
      assert.match(s.dotShadow, /1\.5px/, `${name}: sync dot ring matches the bots rail pending dot`)

      if (!opts.update) {
        assert.equal(s.update, null, `${name}: idle state renders no control`)
        continue
      }
      assert.deepEqual(s.updateSize, opts.expanded ? ['28px', '28px'] : ['32px', '32px'], `${name}: control size`)
      if (!opts.expanded) {
        assert.ok(Math.abs(s.update.cx - s.trigger.cx) <= 1,
          `${name}: update and trigger share the horizontal center axis (${s.update.cx} vs ${s.trigger.cx})`)
        assert.ok(s.update.bottom <= s.trigger.top, `${name}: update stacks above the avatar`)
        assert.ok(s.trigger.top - s.update.bottom >= 4 - 0.01,
          `${name}: stack gap is at least 4px (${s.trigger.top - s.update.bottom})`)
      }
      assert.ok(!intersects(s.dot, s.update), `${name}: sync dot and update control never overlap`)
      assert.ok(alpha(s.updateBackground) > 0 && alpha(s.updateBackground) < 1,
        `${name}: non-idle background is a translucent tint`)
      assert.ok(parseFloat(s.updateBorderWidth) > 0 && parseFloat(s.updateBorderWidth) <= 1,
        `${name}: non-idle hairline border (${s.updateBorderWidth})`)
      assert.ok(!neutral(s.updateColor), `${name}: state color is not neutral white/black`)
      if (opts.update === 'available') {
        assert.equal(s.updateVar, opts.dark ? '#6690ff' : '#3d6ff5', `${name}: business primary state color`)
        assert.equal(s.updateColor, opts.dark ? 'rgb(102, 144, 255)' : 'rgb(61, 111, 245)',
          `${name}: available uses the business primary token`)
      }
      if (opts.update === 'ready') {
        assert.equal(s.updateVar, '#3fb950', `${name}: dark success state color`)
        assert.notEqual(s.updateColor, s.updateBorderColor, `${name}: ready tints border and fill differently`)
        assert.equal(s.updateColor, 'rgb(63, 185, 80)', `${name}: ready uses the dark success color`)
      }
      if (opts.update === 'busy') {
        assert.equal(s.updateVar, '#7e848d', `${name}: busy keeps the tertiary idle color`)
        assert.equal(s.updateProgressContent, '""', `${name}: busy paints the progress slot`)
        assert.ok(parseFloat(s.updateProgress) > 7 && parseFloat(s.updateProgress) <= 8,
          `${name}: busy consumes --kode-update-progress (25% of 32px -> ${s.updateProgress})`)
        assert.equal(s.updateAnimation, 'kode-loading-spin', `${name}: busy spins when motion is allowed`)
      } else {
        assert.equal(s.updateProgressContent, 'none', `${name}: no progress slot outside busy`)
      }
    }

    // With the Kode style tag disabled the upstream rail alone has no footer
    // stack: this is the baseline the override must not leak into.
    const baseline = result.baselineDisabledLight
    assert.equal(baseline.launcherDirection, 'row', 'baseline is unstyled block layout')
    assert.notDeepEqual(baseline.updateSize, ['32px', '32px'], 'baseline has no 32px collapsed control')
    assert.equal(baseline.avatarBackground, 'rgba(0, 0, 0, 0)', 'baseline avatar has no tinted circle')
    assert.equal(baseline.dotZIndex, 'auto', 'baseline sync dot has no stacking context')
  } finally {
    ws?.close()
    if (browser.pid && browser.exitCode === null && browser.signalCode === null) {
      await new Promise(resolve => { browser.once('exit', resolve); browser.kill() })
    }
    await rm(dir, { recursive: true, force: true })
  }
})
