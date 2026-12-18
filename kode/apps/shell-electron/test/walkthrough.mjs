import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile, mkdtemp, realpath, rmdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import WebSocket from 'ws'

async function usingTarget(target, callback, onEvent) {
  const url = new URL(target.webSocketDebuggerUrl)
  assert.equal(url.hostname, '127.0.0.1')
  const socket = new WebSocket(url, { handshakeTimeout: 5000 })
  const pending = new Map()
  let id = 0
  socket.on('message', data => {
    const result = JSON.parse(data)
    if (result.id == null) onEvent?.(result)
    else pending.get(result.id)?.(result)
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

async function withRemoteFixture(target, fixtureUrl, action) {
  let dispatch
  let interceptionError
  const requests = new Set()
  const onEvent = ({ method, params }) => {
    if (method !== 'Fetch.requestPaused') return
    const request = (async () => {
      const url = new URL(params.request.url)
      const response = await fetch(new URL(url.pathname + url.search, fixtureUrl), {
        signal: AbortSignal.timeout(3000),
      })
      await dispatch('Fetch.fulfillRequest', {
        requestId: params.requestId,
        responseCode: response.status,
        responseHeaders: [{ name: 'Content-Type', value: response.headers.get('content-type') }],
        body: Buffer.from(await response.arrayBuffer()).toString('base64'),
      })
    })().catch(async error => {
      interceptionError ??= error
      await dispatch('Fetch.failRequest', { requestId: params.requestId, errorReason: 'Failed' }).catch(() => {})
    })
    requests.add(request)
    void request.finally(() => requests.delete(request))
  }
  await usingTarget(target, async send => {
    dispatch = send
    const paths = ['/api/kode/nodes', '/api/kode/nodes/walkthrough-remote/*']
    await send('Fetch.enable', { patterns: paths.map(path => ({ urlPattern: new URL(path, target.url).href })) })
    try {
      // Catch the initial directory read even when Chromium reports the view hidden.
      await send('Page.reload')
      await action(expression => evaluate(send, expression))
      if (interceptionError) throw interceptionError
    } finally {
      await send('Fetch.disable')
      await Promise.all(requests)
    }
  }, onEvent)
}

async function seedPartner(profile, backendKey) {
  const root = await realpath(dirname(profile))
  const doc = JSON.parse(await readFile(join(root, 'workbench-connection.json'), 'utf8'))
  const base = new URL(doc.url)
  assert.equal(base.hostname, '127.0.0.1')
  assert.ok((await realpath(doc.token_file)).startsWith(root + sep))
  const token = (await readFile(doc.token_file, 'utf8')).trim()
  const call = async (path, body) => {
    const response = await fetch(new URL('/api/v1/messaging/workbench/' + path, base), {
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(5000),
    })
    assert.equal(response.ok, true, path + ' fixture returned HTTP ' + response.status)
    return response.json()
  }
  const partner = await call('bots', { action: 'upsert', bot: { name: 'Walkthrough Partner', backend_key: backendKey } })
  const roster = await call('bots')
  const internal = roster.root
  assert.ok([root, resolve(dirname(profile))].some(path => resolve(internal).startsWith(path + sep)))
  const paths = [
    join(root, 'workspace'), join(root, 'project-two'),
    join(internal, '.builder'), join(internal, 'bot_walkthrough'),
    join(root, 'deleted-worktree'),
  ]
  for (const path of paths) {
    await mkdir(path, { recursive: true })
    await call('workspaces', { action: 'create', path })
  }
  await rmdir(paths[4])
  const canonicalPaths = await Promise.all(paths.slice(0, 4).map(path => realpath(path)))
  canonicalPaths.push(paths[4])
  return { paths: canonicalPaths, read: async () => (await call('bots')).bots.find(bot => bot.id === partner.saved_id) }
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
  let directoryVersion = 0
  const fixture = createServer((request, response) => {
    const { pathname } = new URL(request.url, 'http://127.0.0.1')
    const remote = '/api/kode/nodes/walkthrough-remote'
    const json = value => {
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify(value))
    }
    if (pathname === '/api/kode/nodes') return json({
      version: ++directoryVersion,
      nodes: [
        { node_id: 'walkthrough-local', display_name: 'Walkthrough Local', online: true, is_local: true },
        { node_id: 'walkthrough-remote', display_name: 'Walkthrough Remote', online: true,
          preferred_transport: 'cloud', transports: { cloud: { kind: 'sync_server', device_id: 'walkthrough-remote' } } },
      ],
    })
    if (pathname === remote + '/sessions') return json({ sessions: [
      { id: 5, title: 'Walkthrough remote conversation', bot_name: 'Walkthrough Partner', backend_key: 'codex',
        status: 'idle', recent_turn_floor: 2000, subagents: { malformed: true } },
      { id: 6, parent_session_id: 5, title: 'Walkthrough historical child', status: 'completed', child_started_at: 1000 },
      { id: 7, parent_session_id: 5, title: 'Walkthrough recent child', status: 'completed', child_started_at: 2500 },
      { id: 8, parent_session_id: 5, title: 'Walkthrough running child', status: 'running', child_started_at: 1500 },
    ] })
    if (pathname === remote + '/sessions/5/history') return json({ events: [
      ...[1000, 2000, 3000].map((ts, index) => ({ ts, type: 'message',
        payload: { id: 'fixture-user-' + index, role: 'user', text: 'Walkthrough question ' + (index + 1) } })),
      { ts: 3500, type: 'message', payload: { id: 'fixture-message', role: 'assistant',
        text: 'Walkthrough remote reply with [Docs](https://example.com/docs).' } },
    ] })
    if (pathname.startsWith(remote + '/')) {
      response.statusCode = 404
      return json({ error: 'No such fixture route' })
    }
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
                  errorBoundary: Boolean(document.querySelector('[data-slot-error], [data-factory-error]')),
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
            assert.equal(dom.errorBoundary, false, target.title + ' shows an ErrorBoundary fallback')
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
      await until(() => usingTarget(dsh, send => evaluate(send, `(() => {
        const root = document.querySelector('#app') || document.body
        const bounds = root?.getBoundingClientRect()
        return !!window.kodeDesktop && !!window.kodeHost &&
          document.documentElement.dataset.kodeEmbed === '1' &&
          root?.childElementCount > 0 && bounds?.width > 0 && bounds.height > 0
      })()`)), 'built-in DSH viewport attached', 30000, signal)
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
      const gitSettings = '.kode-memory-git button[aria-controls="kode-memory-git-options"]'
      await until(() => inDsh(`document.querySelector('${gitSettings}')?.disabled === false`), 'Git sync status loaded')
      await inDsh(`document.querySelector('${gitSettings}').click()`)
      await until(() => inDsh(`(() => {
        const form = document.querySelector('#kode-memory-git-options')
        return form?.querySelector('input[required]')?.value &&
          form.querySelectorAll('input[type=checkbox]').length === 3 &&
          !document.querySelector('.kode-memory-git [role=alert]')
      })()`), 'Git sync configuration without errors')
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
    await inDsh(`(() => {
      const notice = [...document.querySelectorAll('[role=dialog]')].find(dialog => dialog.textContent.includes('预览版说明'))
      const dismiss = [...(notice?.querySelectorAll('button') ?? [])].find(button => button.textContent.trim() === '继续')
      dismiss?.click()
    })()`)
    const businessChecks = []
    const remoteCheck = scan('remote-device-resilience', async () => {
      const url = 'http://127.0.0.1:' + fixture.address().port
      await withRemoteFixture(dsh, url, async run => {
        assert.equal(await run('document.hasFocus()'), false)
        const switcher = '.kode-device-switcher-btn'
        await until(() => directoryVersion > 0 && run(`!!document.querySelector(${JSON.stringify(switcher)})`), 'remote switcher and directory', 30000, signal)
        const selectDevice = async (label) => {
          await run(`document.querySelector(${JSON.stringify(switcher)}).click()`)
          await until(() => run(`(() => {
            const label = [...document.querySelectorAll('[role=menuitem], [role=menuitemradio], button, .kode-device-switcher-item')]
              .find(element => element.textContent.trim().startsWith(${JSON.stringify(label)}) &&
                !element.closest('.kode-device-switcher-btn'))
            label?.click()
            return Boolean(label)
          })()`), 'device menu entry ' + label)
        }
        await selectDevice('Walkthrough Remote')
        await until(() => run("!!document.querySelector('.kode-remote-session-row')"), 'remote conversation row')
        await run(`[...document.querySelectorAll('.kode-remote-session-row')]
          .find(row => row.textContent.includes('Walkthrough remote conversation')).click()`)
        const link = `[...document.querySelectorAll('a[href="https://example.com/docs"]')].some(link => link.textContent === 'Docs')`
        await until(() => run(link), 'plain Markdown link in remote conversation')
        const before = directoryVersion
        await until(async () => directoryVersion > before &&
          await run(`!document.hasFocus() && (${link})`), 'unfocused remote directory refresh preserving selection', 30000, signal)
        await scan('remote-conversation-subagents-pill', async () => {
          await until(() => run("!!document.querySelector('.kode-subagents-pill')"), 'remote subagents pill')
          await run("document.querySelector('.kode-subagents-pill').click()")
          const rows = await run(`[...document.querySelectorAll('.kode-subagents-panel .kode-subagents-row')].map(row => row.textContent)`)
          assert.equal(rows.length, 2)
          assert.ok(rows[0].includes('Walkthrough running child'))
          assert.ok(rows[1].includes('Walkthrough recent child'))
          assert.ok(await run("document.querySelector('.kode-remote-conversation').textContent.includes('Walkthrough question 3')"))
        })
        await run(`[...document.querySelectorAll('.kode-remote-conversation header button')]
          .find(button => button.textContent.trim() === '切回此设备').click()`)
        await until(() => run("document.querySelector('.kode-device-switcher')?.dataset.remote === 'false'"), 'local device restored')
        assert.equal(await run(link), false)
      })
    })
    await remoteCheck.catch(error => businessChecks.push(error))
    let partnerFixture
    await scan('bot-workspace-picker', async () => {
      const agent = {
        id: 'kode-walkthrough-acp', name: 'Walkthrough ACP', type: 'custom', protocol: 'acp',
        executable: process.execPath, env: { KODE_ACP_FIXTURE_UNIQUE_SESSION: '1' },
        args: [fileURLToPath(new URL('../../../integrations/dsh/test/fixture-acp-server.js', import.meta.url))],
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
      partnerFixture = await seedPartner(profile, backendKey)
      const { paths, read } = partnerFixture
      const { id: botId } = await read()
      // Wait for the Fake ACP greeting to reach the session directory before
      // opening Settings, which binds to that conversation immediately.
      const sessionId = await inDsh(`(async () => {
        const response = await fetch('/api/kode/bots', {
          method: 'POST', headers: {'Content-Type':'application/json'},
          body: JSON.stringify({ action: 'greet', id: ${JSON.stringify(botId)}, idempotency_key: 'walkthrough-partner-greeting' }),
        })
        const result = await response.json()
        if (!response.ok) throw new Error(result.error || 'Fake ACP greeting failed')
        return result.sessionId
      })()`)
      assert.ok(sessionId, 'Fake ACP greeting returned no conversation')
      await until(() => inDsh(`(async () => {
        const response = await fetch('/api/kode/bots')
        const bot = (await response.json()).bots?.find(item => item.id === ${JSON.stringify(botId)})
        return bot?.main_session_id === ${JSON.stringify(sessionId)} && Boolean(bot.last_message_preview)
      })()`), 'partner conversation published')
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
      await inDsh(`location.hash = 'kode-open-session=' + encodeURIComponent(${JSON.stringify(sessionId)})`)
      await until(() => inDsh("document.body.innerText.includes('acp:')"), 'partner greeting rendered')
      await until(() => pickButton('button, [role=tab]', '设置'), 'partner conversation settings tab')
      await until(() => pickButton('.kode-bot-settings-nav button', '模型与运行'), 'runtime and permissions tab')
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
      await until(() => pickButton('.kode-bot-settings-nav button', '插件与技能'), 'skills tab')
      assert.equal(await inDsh("!!document.querySelector('.kode-bot-settings-pane .kode-error')"), false)
      assert.equal(await inDsh('window.__walkthroughLastError ?? null'), null)
    }).catch(error => businessChecks.push(error))
    if (partnerFixture) await scan('file-preview-permissions', async () => {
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
    }).catch(error => businessChecks.push(error))
    if (businessChecks.length) throw new AggregateError(businessChecks, 'Business walkthrough checkpoints failed')
  } finally {
    fixture.closeAllConnections()
    await new Promise(done => fixture.close(done))
    report.ms = Math.round(performance.now() - started)
    await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n')
    await writeFile(join(output, 'view-diagnostics.jsonl'), await diag())
    console.log('Walkthrough artifacts:', output)
  }
}
