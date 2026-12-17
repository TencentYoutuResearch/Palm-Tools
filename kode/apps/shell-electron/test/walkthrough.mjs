import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile, mkdtemp } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import WebSocket from 'ws'

async function usingTarget(target, callback) {
  const url = new URL(target.webSocketDebuggerUrl)
  assert.equal(url.hostname, '127.0.0.1')
  const socket = new WebSocket(url, { handshakeTimeout: 5000 })
  const pending = new Map()
  let id = 0
  socket.on('message', data => {
    const result = JSON.parse(data)
    pending.get(result.id)?.(result)
  })
  try {
    await new Promise((done, fail) => {
      socket.once('open', done)
      socket.on('error', fail)
    })
    return await callback((method, params = {}) => new Promise((done, fail) => {
      const request = ++id
      const timer = setTimeout(() => {
        pending.delete(request)
        fail(new Error('CDP timeout: ' + method))
      }, 10000)
      pending.set(request, message => {
        clearTimeout(timer)
        pending.delete(request)
        if (message.error) fail(new Error(message.error.message))
        else done(message.result)
      })
      socket.send(JSON.stringify({ id: request, method, params }))
    }))
  } finally {
    socket.terminate()
  }
}

async function evaluate(send, expression) {
  const response = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text)
  return response.result.value
}

async function until(probe, description, timeout = 15000, signal) {
  const deadline = Date.now() + timeout
  do {
    signal?.throwIfAborted()
    const result = await probe()
    if (result) return result
    await delay(150, undefined, { signal })
  } while (Date.now() < deadline)
  throw new Error('Timed out waiting for ' + description)
}

export async function runWalkthrough(profile, signal) {
  const output = process.env.KODE_WALKTHROUGH_REPORT_DIR
    ? resolve(process.env.KODE_WALKTHROUGH_REPORT_DIR)
    : await mkdtemp(join(tmpdir(), 'kode-walkthrough-report-'))
  await mkdir(output, { recursive: true })
  const started = performance.now()
  const report = { checkpoints: [] }
  const diagnosticsPath = join(profile, 'view-diagnostics.jsonl')
  const diag = () => readFile(diagnosticsPath, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error
    return ''
  })
  const fixture = createServer((_request, response) => {
    response.setHeader('Content-Type', 'text/html')
    response.end('<!doctype html><title>Walkthrough sidebar</title><main><label><input type="checkbox">Sidebar fixture</label></main>')
  })
  await new Promise((done, fail) => {
    fixture.once('error', fail)
    fixture.listen(0, '127.0.0.1', done)
  })
  try {
    const port = await until(async () => {
      const contents = await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error
        return ''
      })
      return Number(contents.split('\n')[0])
    }, 'loopback CDP', 30000, signal)
    const targets = async () => (await (await fetch('http://127.0.0.1:' + port + '/json/list', {
      signal: AbortSignal.timeout(3000),
    })).json()).filter(item => item.type === 'page')
    const scan = async (name, action) => {
      const entry = { name, status: 'failed', targets: [] }
      report.checkpoints.push(entry)
      const start = performance.now()
      try {
        const actionError = await action().then(() => null, error => error)
        const results = await Promise.allSettled((await targets()).map((target, index) =>
          usingTarget(target, async send => {
            const [dom, ax] = await Promise.all([
              evaluate(send, `(() => {
                const root = document.querySelector('#app') || document.body
                const bounds = root?.getBoundingClientRect()
                return {
                  width: bounds?.width, height: bounds?.height, children: root?.childElementCount,
                  focused: document.hasFocus(), hidden: document.hidden,
                  shell: !!window.kodeShell, desktop: !!window.kodeDesktop,
                  overflow: document.documentElement.scrollWidth - innerWidth,
                  portError: Boolean(document.querySelector('.ext-state.error')),
                  missingStyles: [...document.querySelectorAll('link[rel=stylesheet]')].filter(link => !link.sheet).length
                }
              })()`),
              send('Accessibility.getFullAXTree'),
            ])
            const image = await send('Page.captureScreenshot', { format: 'png' })
            const filename = name + '-' + index + '.png'
            await writeFile(join(output, filename), Buffer.from(image.data, 'base64'))
            entry.targets.push({ title: target.title, dom, axNodes: ax.nodes.length, screenshot: filename })
            assert.ok(dom.children && dom.width > 0 && dom.height > 0, target.title + ' has an empty viewport')
            assert.equal(dom.portError, false, target.title + ' shows a view error')
            assert.equal(dom.missingStyles, 0, target.title + ' has missing styles')
            assert.ok(dom.overflow <= 1, target.title + ' has horizontal overflow')
            assert.ok(ax.nodes.length, target.title + ' has no accessibility tree')
          })))
        if (actionError) throw actionError
        const failures = results.filter(result => result.status === 'rejected').map(result => result.reason)
        if (failures.length) throw new Error(failures.map(error => error.message).join('\n'))
        const events = (await diag()).trim().split('\n').filter(Boolean).map(JSON.parse)
        assert.ok(events.length, 'Native view diagnostics were not recorded')
        assert.ok(!events.some(event => ['render-process-gone', 'did-fail-load', 'js-error', 'unhandledrejection', 'blank-page', 'stylesheet-load-failed', 'load-rejected'].includes(event.event)), 'Native view failure in diagnostics')
        entry.status = 'passed'
      } catch (error) {
        entry.error = error.message
        throw error
      } finally {
        entry.ms = Math.round(performance.now() - start)
        console.log(entry.status, name, entry.ms + 'ms', entry.targets.length + ' targets')
      }
    }
    let dsh
    await scan('cold-start', async () => {
      dsh = await until(async () => (await targets()).find(target =>
        target.url.startsWith('http://127.0.0.1:') && /DeepSeek Harness/.test(target.title)), 'built-in DSH', 480000, signal)
      assert.equal(await usingTarget(dsh, send => evaluate(send,
        "!!window.kodeDesktop && !!window.kodeHost && document.documentElement.dataset.kodeEmbed === '1'")), true)
    })
    const shell = (await targets()).find(target => target.url.startsWith('kode-app://gui/'))
    assert.ok(shell, 'Svelte shell is missing')
    const inShell = expression => usingTarget(shell, send => evaluate(send, expression))
    const inDsh = expression => usingTarget(dsh, send => evaluate(send, expression))
    await scan('view-restack', async () => {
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
    })
    await scan('sidebar-isolation', async () => {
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
    })
    if (process.platform === 'darwin') {
      await scan('usage-island', async () => {
        const island = await until(async () => (await targets()).find(target =>
          target.url === 'about:blank' && /Kode/.test(target.title)), 'native usage island')
        const pages = await targets()
        assert.ok(pages.some(target => target.url.startsWith('kode-app://gui/')))
        assert.ok(pages.some(target => target.id === dsh.id))
        assert.ok(pages.some(target => target.title === 'Walkthrough sidebar'))
        assert.equal(await usingTarget(island, send => evaluate(send,
          '!document.hasFocus() && !window.kodeShell && !window.kodeDesktop')), true)
      })
    }
    await scan('modal-occlusion', async () => {
      const snapshot = () => inShell("window.kodeShell.invoke('walkthrough_view_snapshot')")
      const visible = async (expected) => {
        const state = await snapshot()
        return state.dsh?.visible === expected &&
          state.sidebar.find(page => page.id === 'walkthrough')?.visible === expected
      }
      await until(() => visible(true), 'visible native views before Settings')
      await inShell("window.dispatchEvent(new KeyboardEvent('keydown', { key: ',', metaKey: true, ctrlKey: true }))")
      await until(() => inShell("!!document.querySelector('[role=dialog][aria-modal=true] .nav-close')"), 'Settings dialog')
      await until(() => visible(false), 'native views hidden behind Settings')
      await inShell("document.querySelector('[role=dialog] .nav-close').click()")
      await until(() => visible(true), 'native views restored after Settings')
      await inDsh("window.kodeDesktop.browser.request('close', { id: 'walkthrough' })")
    })

    await scan('shared-memory-panel', async () => {
      const body = 'The walkthrough memory fixture is visible in the shared memory panel.'
      await inShell(`window.kodeShell.invoke('memory_propose', { args: { scope: 'shared', body: ${JSON.stringify(body)} } })`)
      const fact = 'The approved fixture documents Kode renderer diagnostics.'
      await inShell(`(async () => {
        const id = await window.kodeShell.invoke('memory_propose', { args: { scope: 'shared', body: ${JSON.stringify(fact)} } })
        await window.kodeShell.invoke('memory_review', { id, verdict: { kind: 'approve' } })
      })()`)
      await inDsh("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', ctrlKey: true, shiftKey: true }))")
      await until(() => inDsh(`document.querySelector('#kode-memory-pending')?.textContent.includes(${JSON.stringify(body)})`), 'pending memory fixture')
      await inDsh("document.querySelector('#kode-memory-tab-facts').click()")
      await until(() => inDsh("!!document.querySelector('#kode-memory-facts')"), 'approved memory tab')
      for (const label of ['列表', '图谱']) {
        assert.ok(await inDsh(`(() => {
          const mode = [...document.querySelectorAll('.kode-memory-modes button')]
            .find(button => button.textContent.trim() === ${JSON.stringify(label)})
          mode?.click()
          return Boolean(mode)
        })()`), label + ' control is missing')
        await until(() => inDsh(`document.querySelector('.kode-memory-modes [aria-pressed=true]')?.textContent.trim() === ${JSON.stringify(label)}`), label + ' memory mode')
        const rendered = label === '列表'
          ? `document.querySelector('#kode-memory-facts .kode-agent-rows')?.textContent.includes(${JSON.stringify(fact)})`
          : "!!document.querySelector('#kode-memory-facts canvas.kode-memory-sphere')"
        await until(() => inDsh(rendered), label + ' memory content')
      }
    })
  } finally {
    fixture.closeAllConnections()
    await new Promise(done => fixture.close(done))
    report.ms = Math.round(performance.now() - started)
    await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n')
    await writeFile(join(output, 'view-diagnostics.jsonl'), await diag())
    console.log('Walkthrough artifacts:', output)
  }
}
