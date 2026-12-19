import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile, mkdtemp, realpath, rmdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { checkpoints } from './walkthrough/registry.mjs'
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
    const scan = async (name, context) => {
      const action = () => checkpoints[name](context)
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
    const setDsh = value => { dsh = value }
    const getDirectoryVersion = () => directoryVersion
    await scan('cold-start', { targets, until, usingTarget, evaluate, signal, setDsh })
    const shell = (await targets()).find(target => target.url.startsWith('kode-app://gui/'))
    assert.ok(shell, 'Svelte shell is missing')
    const inShell = expression => usingTarget(shell, send => evaluate(send, expression))
    const inDsh = expression => usingTarget(dsh, send => evaluate(send, expression))
    await scan('view-restack', { shell, dsh, usingTarget, evaluate, targets, until, diag })
    await scan('sidebar-isolation', { fixture, dsh, usingTarget, evaluate, until, targets })
    if (process.platform === 'darwin') {
      await scan('usage-island', { until, targets, dsh, usingTarget, evaluate })
    }
    await scan('modal-occlusion', { inShell, inDsh, until })

    await scan('shared-memory-panel', { inShell, inDsh, until })
    await inDsh(`(() => {
      const notice = [...document.querySelectorAll('[role=dialog]')].find(dialog => dialog.textContent.includes('预览版说明'))
      const dismiss = [...(notice?.querySelectorAll('button') ?? [])].find(button => button.textContent.trim() === '继续')
      dismiss?.click()
    })()`)
    const businessChecks = []
    const remoteCheck = scan('remote-device-resilience', { fixture, withRemoteFixture, dsh, until, getDirectoryVersion, signal, scan, inShell })
    await remoteCheck.catch(error => businessChecks.push(error))
    let partnerFixture
    const setPartnerFixture = value => { partnerFixture = value }
    await scan('bot-workspace-picker', { inDsh, until, seedPartner, profile, setPartnerFixture, usingTarget, evaluate, dsh }).catch(error => businessChecks.push(error))
    if (partnerFixture) await scan('file-preview-permissions', { partnerFixture, inDsh, until }).catch(error => businessChecks.push(error))
    await scan('desktop-tui', { inShell, until, profile }).catch(error => businessChecks.push(error))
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
