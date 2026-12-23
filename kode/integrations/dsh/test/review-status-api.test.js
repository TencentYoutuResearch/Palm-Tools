import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { ExtensionHub } from '../src/extension-hub.js'
import { lookupReviews, registerReviewStatusApi } from '../src/review-status-api.js'

const githubUrl = 'https://github.com/example/project/pull/86'
const mrUrl = 'https://git.woa.com/example/project/-/merge_requests/119'

test('only owners can refresh supported links; concurrent cards share lookups and preserve the original URL', async () => {
  const calls = []
  const statuses = {
    'https://github.com/example/project/pull/86':'merged',
    'https://github.com/example/project/pull/88':'open',
    'https://git.woa.com/team/project/-/merge_requests/119':'merged',
  }
  const api = registerReviewStatusApi({
    webServer:{ register:route => route },
    connection:{ admit:req => ({peer:{principal:{kind:req.kind}}}) },
  }, { lookup: async urls => { calls.push(urls); return statuses } })
  const request = (urls,kind='owner',peer) => new Promise(resolve => {
    let status
    api.handler({method:'GET',kind,url:'/?'+new URLSearchParams(urls.map(url=>['url',url]))},
      {writeHead:code=>{status=code},end:body=>resolve([status,JSON.parse(body)])},peer)
  })
  const urls=Object.keys(statuses)
  assert.deepEqual(await request(urls,'guest'),[403,{}])
  assert.deepEqual(await request(['https://git.example.org/a/b/pull/1']),[400,{}])
  const results=await Promise.all([request(urls),request(urls)])
  for(const result of results) assert.deepEqual(result,[200,statuses])
  assert.deepEqual(await request(urls,'guest',{principal:{kind:'owner'}}),[200,statuses])
  assert.deepEqual(await request(urls,'owner',{principal:{kind:'guest'}}),[403,{}])
  assert.deepEqual(calls,[urls])
})

function tempHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'kode-review-test-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const put = (path, text, mode) => {
    const file = join(home, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, text, { mode })
  }
  return { home, put }
}

function putCli(put, name, source) {
  const node = "'" + process.execPath.replaceAll("'", "'\\''") + "'"
  put(`.local/bin/${name}`, `#!/bin/sh\nexec ${node} "$0.cjs" "$@"\n`, 0o700)
  put(`.local/bin/${name}.cjs`, source)
}

function setEnv(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key]
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous })
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

test('mounts an authorized Gongfeng server with the unchanged Codex home and finds codex and gh outside the desktop PATH', { skip: process.platform === 'win32' }, async t => {
  const { home, put } = tempHome(t)
  put('.codex/config.toml', '# No Gongfeng plugin in the global home\n')
  const packageKey = 'plugins/palm-device-toolkit'
  const release = `release/${packageKey}`
  put(`${release}/.codex-plugin/plugin.json`, JSON.stringify({ name: 'palm-device-toolkit', version: '1.0.0' }))
  put(`${release}/.mcp.json`, JSON.stringify({ mcpServers: {
    gongfeng: { url: 'https://example.org/mcp' },
    tapd_taihu: { url: 'https://example.org/tapd' },
  } }))
  const hub = new ExtensionHub({
    async call(path) {
      if (path.endsWith('/bots')) return { bots: [{ id: 'revoked' }, { id: 'allowed' }] }
      return { sources: [{
        id: 'palm-device-toolkit', targets: ['codex'],
        installScope: { mode: 'selected', botIds: ['revoked'] },
        packageScopes: { [packageKey]: { mode: 'selected', botIds: ['deleted', 'missing', 'allowed'] } },
        packages: [{ key: packageKey, mcp: [{ name: 'gongfeng' }, { name: 'tapd_taihu' }] }],
        stagedPlugins: { codex: [{ name: 'palm-device-toolkit', packageKey, path: join(home, release) }] },
      }] }
    },
  })
  assert.deepEqual(await Array.fromAsync(hub.reviewCodexServers({ server: 'tapd_taihu' })),
    [{ tapd_taihu: { url: 'https://example.org/tapd', http_headers: {} } }])
  const allowed = join(home, '.codex')
  const codexBin = join(home, '.local/bin')
  const verifyEnv = `
    const assert = require('node:assert/strict')
    assert.ok(process.env.PATH.split(require('node:path').delimiter).includes(${JSON.stringify(codexBin)}))
  `
  // The fake CLIs are only on the Host's unified fallback path. Keep the
  // desktop PATH within the fixture so a runner's installed gh cannot win.
  putCli(put, 'gh', `${verifyEnv}
    assert.deepEqual(process.argv.slice(2), ['auth', 'token', '--hostname', 'github.com'])
    console.log('fixture-token')
  `)
  putCli(put, 'codex', `${verifyEnv}
    const fs = require('node:fs')
    assert.equal(process.env.CODEX_HOME, ${JSON.stringify(allowed)})
    assert.ok(fs.readFileSync(process.env.CODEX_HOME + '/config.toml', 'utf8').includes('No Gongfeng plugin'))
    assert.deepEqual(process.argv.slice(2), ['app-server', '--listen', 'stdio://'])
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {id,method,params} = JSON.parse(line)
      if (id === undefined) return
      let result = {}
      if (method === 'thread/start') {
        assert.equal(params.sandbox, 'read-only')
        assert.equal(params.ephemeral, true)
        assert.equal(params.config.mcp_servers.gongfeng.url, 'https://example.org/mcp')
        result = {thread:{id:'fixture'}}
      }
      if (method === 'mcpServer/tool/call') {
        assert.equal(params.server, 'gongfeng')
        assert.equal(params.tool, 'search_merge_request')
        assert.deepEqual(params.arguments, {project_id:'example/project',iid:119,per_page:1})
        result = {structuredContent:{result:[{iid:119,state:'merged'}]}}
      }
      console.log(JSON.stringify({id,result}))
    })
  `)
  setEnv(t, { PATH: join(home, 'desktop-bin'), CODEX_HOME: join(home, 'unrelated'), GH_TOKEN: undefined, GITHUB_TOKEN: undefined, KODE_CLI_PREFIX: undefined })
  const fetch = t.mock.method(globalThis, 'fetch', async (url, { headers }) => {
    assert.equal(url, 'https://api.github.com/repos/example/project/pulls/86')
    assert.equal(headers.Authorization, 'Bearer fixture-token')
    return { ok: true, json: async () => ({ number: 86, state: 'open' }) }
  })
  assert.deepEqual(await lookupReviews([githubUrl, mrUrl], { home, hub }), { [githubUrl]: 'open', [mrUrl]: 'merged' })
  assert.equal(fetch.mock.callCount(), 1)
})

test('Gongfeng failures are throttled, redact provider data, and preserve successful rows', { skip: process.platform === 'win32' }, async t => {
  const { home, put } = tempHome(t)
  putCli(put, 'codex', `
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {id,method,params} = JSON.parse(line)
      if (id === undefined) return
      let result = method === 'thread/start' ? {thread:{id:'fixture'}} : {}
      if (method === 'mcpServer/tool/call') {
        result = params.arguments.iid === 119
          ? {isError:true,content:[{type:'text',text:'fixture-secret-token'}]}
          : {structuredContent:[{iid:120,state:'opened',draft:true}]}
      }
      console.log(JSON.stringify({id,result}))
    })
  `)
  setEnv(t, { PATH: join(home, 'desktop-bin'), KODE_CLI_PREFIX: undefined })
  const warn = t.mock.method(console, 'warn', () => {})
  const other = mrUrl.replace('/119', '/120')
  for (let i = 0; i < 2; i++) assert.deepEqual(await lookupReviews([mrUrl, other], { home }), { [other]: 'draft' })
  assert.deepEqual(warn.mock.calls.map(row => row.arguments), [
    ['[kode.review-status] Gongfeng: search_merge_request returned an MCP error'],
  ])
  assert.deepEqual(await lookupReviews([mrUrl], {
    home, hub: { async *reviewCodexServers() { throw new Error('fixture-secret-token') } },
  }), {})
  assert.deepEqual(warn.mock.calls.at(-1).arguments, ['[kode.review-status] Gongfeng: could not resolve authorized Gongfeng servers'])
})
