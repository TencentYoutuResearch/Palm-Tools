import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import {
  buildMentionsCatalog,
  extractRemoteBotsFromSessions,
  extractWorkspacesFromSessions,
  registerMentionsApi,
} from '../src/mentions-api.js'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

function createMentionsClientSandbox() {
  return readFile(new URL('../src/agent-client/mentions.js', import.meta.url), 'utf8').then(code => {
    const scope = {
      kodeT: text => text,
      transport: { current: 'local' },
      botsSnapshot: { data: { bots: [] } },
      fetchHost: async () => ({ ok: false, status: 503, json: async () => ({}) }),
      methodOf: (obj, name) => obj?.[name],
      h: (type, props, ...children) => ({ type, props: props ?? {}, children }),
      useEffect: () => {},
      useSyncExternalStore: (_sub, get) => get(),
      IconUsersOutlineRegular: 'IconUsers',
      IconUserOutlineRegular: 'IconUser',
      IconAgentPresetOutlineRegular: 'IconAgent',
      IconRemoteConnectionOutlineRegular: 'IconSsh',
      IconGlobeOutlineRegular: 'IconCloud',
      IconFolderOpenRegular: 'IconFolder',
      IconMailReadOutlineRegular: 'IconMail',
      Tooltip: null,
    }
    vm.runInNewContext(`${code}\nglobalThis.__mentions = {
      formatKodeRefTag, parseKodeRefTag, matchKodeRef,
      formatMachineDrillPrefix, parseSessionsDrill, parseRemoteDrill,
      foldReferenceCandidates, buildTopLevelMentionCandidates, buildRemoteDrillCandidates,
      wrapReferenceSource, installMentionsEnhancement, mentionsState,
    }`, scope)
    return { api: scope.__mentions, scope }
  })
}

test('extractRemoteBotsFromSessions picks main bot session and deduplicates across sessions', () => {
  const node = { node_id: 'cloud-1', name: 'Mac-Studio', transport: 'cloud', online: true }
  const bots = extractRemoteBotsFromSessions([
    {
      id: 175,
      bot_id: 'bot_gm',
      bot_name: 'GameMaster',
      bot_tagline: '推进游戏研发进度',
      backend_key: 'codex',
      cwd: '/Users/dev/Projects/game',
      owner_alive: true,
    },
    {
      id: 6,
      bot_id: 'bot_gm',
      bot_name: 'GameMaster',
      bot_tagline: '推进游戏研发进度',
      backend_key: 'codex',
      cwd: '/Users/dev/.kode/plugins/bots/bot_gm',
      owner_alive: true,
    },
    {
      id: 88,
      bot_id: 'bot_fish',
      bot_name: '钓鱼全能',
      bot_tagline: '编写文案',
      backend_key: 'claude',
      cwd: '/Users/dev/.kode/plugins/bots/bot_fish',
      owner_alive: true,
    },
  ], node)

  assert.equal(bots.length, 2)
  const gm = bots.find(b => b.id === 'bot_gm')
  assert.equal(gm.main_session_id, '6')
  assert.equal(gm.latest_session_id, '175')
  assert.equal(gm.cwd, '/Users/dev/Projects/game')
  assert.equal(gm.node_name, 'Mac-Studio')
  assert.equal(gm.transport, 'cloud')
})

test('extractWorkspacesFromSessions skips bot internal dirs and ranks by session count', () => {
  const workspaces = extractWorkspacesFromSessions([
    { cwd: '/Users/dev/.kode/pa' },
    { cwd: '/Users/dev/.kode/plugins/bots/bot_1' },
    { cwd: '/Users/dev/Projects/alpha' },
    { cwd: '/Users/dev/Projects/beta' },
    { cwd: '/Users/dev/Projects/beta' },
    { cwd: '/Users/dev/Projects/beta' },
  ])
  assert.deepEqual(workspaces, [
    { name: 'beta', path: '/Users/dev/Projects/beta', session_count: 3 },
    { name: 'alpha', path: '/Users/dev/Projects/alpha', session_count: 1 },
  ])
})

test('buildMentionsCatalog aggregates local bots, SSH hosts (with friendly name & portal bots), and Cloud nodes', async () => {
  const admin = {
    async call(path) {
      if (path === '/api/v1/messaging/workbench/bots') {
        return {
          bots: [
            {
              id: 'bot_pm',
              name: '柚子PM',
              persona: '产品经理',
              backend_key: 'tclaude',
              main_session: { runtime: 'dsh', session_id: 's_pm' },
            },
            { id: 'bot_old', name: '已归档', archived: true },
          ],
        }
      }
      if (path === '/api/v1/nodes') {
        return {
          nodes: [
            { node_id: 'local-1', display_name: 'My-Mac', is_local: true, online: true, preferred_transport: 'local' },
            {
              node_id: 'deployed-cvm',
              display_name: 'remote',
              is_local: false,
              online: true,
              preferred_transport: 'ssh',
              transports: { ssh: { host: 'dev@cvm.example.com', port: 36000 } },
            },
            {
              node_id: 'cloud-studio',
              display_name: 'Mac-Studio',
              is_local: false,
              online: true,
              preferred_transport: 'cloud',
            },
          ],
        }
      }
      if (path === '/api/v1/nodes/cloud-studio/sessions') {
        return {
          sessions: [
            {
              id: 12,
              title: '主对话',
              bot_id: 'bot_gm',
              bot_name: 'GameMaster',
              bot_tagline: '游戏主管',
              backend_key: 'codex',
              cwd: '/Users/studio/.kode/plugins/bots/bot_gm',
              owner_alive: true,
            },
            {
              id: 25,
              title: '实现商城系统',
              backend_key: 'codex',
              cwd: '/Users/studio/Projects/merchants',
              owner_alive: true,
            },
          ],
        }
      }
      if (path.endsWith('/workspaces')) return { degraded: true, workspaces: [] }
      if (path.endsWith('/inventory')) return { degraded: true, backends: {} }
      return { sessions: [] }
    },
  }

  const projectHosts = {
    hosts: [{ id: 'ssh-1', name: 'marx-cvm', host: 'dev@cvm.example.com', port: 36000 }],
    portals: new Map([
      ['ssh-1', {
        bots: async () => ({
          bots: [{ id: 'bot_cvm', name: 'CVM构建助手', tagline: '负责远端编译', backend_key: 'claude', main_session_id: 's_cvm' }],
        }),
      }],
    ]),
    directoryCache: new Map([
      ['ssh-1', {
        status: 'online',
        workspaces: [{ id: 'w1', name: 'palm-tools', path: '/data/palm-tools' }],
        sessions: [{ id: 's_cvm_1', title: '修复 OTA 编译', cwd: '/data/palm-tools' }],
      }],
    ]),
  }

  const catalog = await buildMentionsCatalog({ admin, projectHosts })
  assert.equal(catalog.local_node.name, 'My-Mac')
  assert.equal(catalog.local_bots.length, 1)
  assert.equal(catalog.local_bots[0].name, '柚子PM')
  assert.equal(catalog.local_bots[0].main_session_id, 's_pm')
  assert.equal(catalog.local_bots[0].tagline, '产品经理')

  const cvm = catalog.nodes.find(n => n.node_id === 'deployed-cvm')
  assert.equal(cvm.name, 'marx-cvm')
  assert.equal(cvm.transport, 'ssh')
  assert.equal(cvm.bots.length, 1)
  assert.equal(cvm.bots[0].name, 'CVM构建助手')
  assert.equal(cvm.workspaces[0].path, '/data/palm-tools')

  const studio = catalog.nodes.find(n => n.node_id === 'cloud-studio')
  assert.equal(studio.name, 'Mac-Studio')
  assert.equal(studio.bots.length, 1)
  assert.equal(studio.bots[0].name, 'GameMaster')
  assert.equal(studio.workspaces[0].name, 'merchants')
  assert.equal(catalog.remote_bots.length, 2)
})

test('registerMentionsApi enforces host owner admission and serves cached JSON', async () => {
  let registered
  const ctx = {
    connection: {
      admit: req => req.headers['x-role'] === 'owner'
        ? { peer: { principal: { kind: 'owner' } } }
        : { peer: { principal: { kind: 'guest' } } },
    },
    webServer: {
      register: route => { registered = route; return () => {} },
    },
    get: () => null,
  }
  let calls = 0
  const admin = {
    async call(path) {
      calls++
      if (path.includes('bots')) return { bots: [] }
      if (path.includes('nodes')) return { nodes: [] }
      return {}
    },
  }
  registerMentionsApi(ctx, admin)
  assert.equal(registered.path, '/api/kode/mentions')

  const invoke = async (url, role = 'owner') => {
    const req = Object.assign(new EventEmitter(), { method: 'GET', url, headers: { 'x-role': role } })
    let status, body = ''
    const res = {
      writeHead(code) { status = code },
      end(chunk) { body += chunk ?? '' },
    }
    await registered.handler(req, res, undefined)
    return { status, json: JSON.parse(body) }
  }

  const forbidden = await invoke('/api/kode/mentions', 'guest')
  assert.equal(forbidden.status, 403)

  const first = await invoke('/api/kode/mentions', 'owner')
  assert.equal(first.status, 200)
  assert.ok(Array.isArray(first.json.local_bots))
  const callsAfterFirst = calls

  const cached = await invoke('/api/kode/mentions', 'owner')
  assert.equal(cached.status, 200)
  assert.equal(calls, callsAfterFirst, 'second call within TTL hits memory cache')
})

test('kode-ref tag serialization and UserText matching round-trip cleanly', async () => {
  const { api } = await createMentionsClientSandbox()
  const tag = api.formatKodeRefTag({
    kind: 'bot',
    name: 'GameMaster & "Boss"',
    id: 'bot_6b245656',
    node: 'Mac-Studio',
    node_id: '7f9056bb',
    transport: 'cloud',
    session: '6',
    backend: 'codex',
  })
  assert.match(tag, /^<kode-ref /)
  assert.match(tag, /\/>$/)

  const message = `请让 ${tag} 帮我核对一下构建状态`
  const matched = api.matchKodeRef(message, 0)
  assert.ok(matched)
  assert.equal(matched.id, 'kode-ref')
  assert.equal(matched.data.kind, 'bot')
  assert.equal(matched.data.name, 'GameMaster & "Boss"')
  assert.equal(matched.data.node, 'Mac-Studio')
  assert.equal(matched.data.node_id, '7f9056bb')
  assert.equal(matched.data.session, '6')
  assert.equal(matched.data.backend, 'codex')
  assert.equal(api.matchKodeRef(message, matched.end), undefined)
})

test('foldReferenceCandidates keeps files first and folds excess sessions behind @sessions/', async () => {
  const { api } = await createMentionsClientSandbox()
  const fileRow = name => ({ name, icon: 'file', section: '文件', value: JSON.stringify({ kind: 'file', label: name, mention: `@${name}` }) })
  const sessionRow = i => ({ name: `会话 ${i}`, icon: 'session', section: '会话', value: JSON.stringify({ kind: 'session', label: `会话 ${i}`, mention: `@session-${i}` }) })

  const mixed = [
    sessionRow(1),
    fileRow('README.md'),
    sessionRow(2),
    fileRow('src/index.js'),
    sessionRow(3),
    sessionRow(4),
    sessionRow(5),
  ]

  const topLevel = api.foldReferenceCandidates(mixed, { query: '' })
  // 2 files + 3 folded sessions + 1 expand row = 6 items
  assert.equal(topLevel.length, 6)
  assert.equal(topLevel[0].name, 'README.md')
  assert.equal(topLevel[1].name, 'src/index.js')
  assert.equal(topLevel[2].name, '会话 1')
  assert.equal(topLevel[4].name, '会话 3')
  assert.equal(topLevel[5].drill, true)
  assert.match(topLevel[5].label, /\+2/)
  assert.equal(JSON.parse(topLevel[5].value).kind, 'kode-sessions-more')

  // Searching allows up to 6 sessions without folding a 5-session match list
  const searched = api.foldReferenceCandidates(mixed, { query: '会话' })
  assert.equal(searched.length, 7)
  assert.equal(searched.some(row => row.value.includes('kode-sessions-more')), false)
})

test('end-to-end @ source prioritizes partners & remote machines, drills into remote machine & sessions, and serializes structured refs', async () => {
  const { api, scope } = await createMentionsClientSandbox()
  const mockCatalog = {
    local_node: { node_id: 'local-1', name: 'My-Mac' },
    local_bots: [
      { id: 'bot_pm', name: '柚子PM', tagline: '产品助手', backend_key: 'tclaude', main_session_id: 's_pm', node_id: 'local-1', node_name: 'My-Mac', transport: 'local', online: true },
    ],
    nodes: [
      {
        node_id: 'cloud-studio',
        name: 'Mac-Studio',
        transport: 'cloud',
        online: true,
        backends: ['codex'],
        bots: [
          { id: 'bot_gm', name: 'GameMaster', tagline: '游戏研发主管', backend_key: 'codex', main_session_id: '6', node_id: 'cloud-studio', node_name: 'Mac-Studio', transport: 'cloud', online: true },
        ],
        workspaces: [{ name: 'merchants', path: '/Users/studio/Projects/merchants' }],
        sessions: [
          { id: '175', title: 'Bug-Verify', cwd: '/Users/studio/Projects/merchants', backend_key: 'codex', bot_name: 'GameMaster' },
          { id: '174', title: 'Outline', cwd: '/Users/studio/Projects/merchants', backend_key: 'codex' },
          { id: '173', title: 'Mask', cwd: '/Users/studio/Projects/merchants', backend_key: 'codex' },
          { id: '172', title: 'Thin', cwd: '/Users/studio/Projects/merchants', backend_key: 'codex' },
        ],
        session_count: 4,
      },
    ],
    remote_bots: [
      { id: 'bot_gm', name: 'GameMaster', tagline: '游戏研发主管', backend_key: 'codex', main_session_id: '6', node_id: 'cloud-studio', node_name: 'Mac-Studio', transport: 'cloud', online: true },
    ],
    fetched_at: Date.now(),
  }
  scope.fetchHost = async url => ({
    ok: true,
    status: 200,
    json: async () => url.includes('node=') ? { node: mockCatalog.nodes[0] } : mockCatalog,
  })

  const upstreamReference = {
    trigger: '@',
    name: 'reference',
    order: 0,
    async candidates(_session, req) {
      const files = [{ name: 'README.md', icon: 'file', section: '文件', value: JSON.stringify({ kind: 'file', label: 'README.md', mention: '@README.md' }) }]
      const sessions = [1, 2, 3, 4, 5].map(i => ({
        name: `本地会话 ${i}`,
        icon: 'session',
        section: '会话',
        value: JSON.stringify({ kind: 'session', label: `本地会话 ${i}`, mention: `@s-${i}` }),
      })).filter(row => !req.query || row.name.includes(req.query))
      return [...files, ...sessions]
    },
    onPick: () => ({ insert: { source: 'reference', ref: '@ok', label: 'ok', appearance: 'session', clipboardText: '@ok' } }),
  }

  const sources = [upstreamReference]
  const registeredUserTextRules = []
  const registeredSlots = []
  const fakeCtx = {
    inject(deps, fn) {
      fn({
        inputTriggers: {
          live: { sources },
          registerSource(src) { sources.push(src); return () => {} },
        },
        uiConversation: {
          userText: { register: rule => { registeredUserTextRules.push(rule); return () => {} } },
        },
        slots: {
          inject: (_seat, factory) => factory(),
          register: (opts, comp) => { registeredSlots.push({ opts, comp }); return () => {} },
        },
        effect: fn => fn(),
        get: () => null,
      })
    },
  }

  api.installMentionsEnhancement(fakeCtx)
  const kodeSource = sources.find(s => s.name === 'kode-mentions')
  assert.ok(kodeSource)
  assert.ok(kodeSource.order < upstreamReference.order, 'partners & remote machines rank ahead of upstream reference')
  assert.equal(registeredUserTextRules[0]?.id, 'kode-ref')
  assert.ok(registeredSlots.some(s => s.opts.name === 'conversation.user.text.node' && s.opts.key === 'kode-ref'))
  assert.ok(!registeredSlots.some(s => s.opts.name === 'conversation.input.left'), 'no @ mention button in the composer bar')
  assert.ok(sources.some(s => s.name === 'kode-mentions'), 'typing @ still opens the full menu')

  // Top-level `@`
  const topKode = await kodeSource.candidates({ sessionId: 's1' }, { query: '' })
  const localBotRow = topKode.find(r => r.name === '柚子PM' && r.section === '伙伴')
  const topRemoteBotRow = topKode.find(r => r.label === 'GameMaster' && r.name === 'Mac-Studio')
  assert.ok(localBotRow)
  assert.ok(topRemoteBotRow)
  assert.equal(localBotRow.icon, 'IconUser', 'local bot without avatar falls back to IconUserOutlineRegular')
  assert.equal(topRemoteBotRow.icon, 'IconUser', 'remote bot without avatar falls back to IconUserOutlineRegular instead of IconAgentPresetOutlineRegular')
  const studioRow = topKode.find(r => r.name === 'Mac-Studio' && r.drill === true)
  assert.ok(studioRow)

  const topRef = await upstreamReference.candidates({ sessionId: 's1' }, { query: '' })
  assert.equal(topRef[0].name, 'README.md')
  assert.equal(topRef.filter(r => r.icon === 'session').length, 4, '3 sessions + 1 expand row')

  // Clicking expand sessions drills into `@sessions/`
  const moreRow = topRef.at(-1)
  assert.deepEqual({ ...upstreamReference.onPick({ candidate: moreRow, action: 'pick' }) }, { text: '@sessions/', continue: true })
  const expandedSessions = await upstreamReference.candidates({ sessionId: 's1' }, { query: 'sessions/' })
  assert.equal(expandedSessions.length, 5, 'all 5 sessions shown when drilled into @sessions/')
  assert.equal((await kodeSource.candidates({ sessionId: 's1' }, { query: 'sessions/' })).length, 0)

  // Drilling into remote machine `@Mac-Studio/`
  assert.deepEqual({ ...kodeSource.onPick({ candidate: studioRow, action: 'drill' }) }, { text: '@Mac-Studio/', continue: true })
  const drilled = await kodeSource.candidates({ sessionId: 's1' }, { query: 'Mac-Studio/' })
  assert.ok(drilled.some(r => r.label === 'GameMaster' && r.section.includes('远程伙伴')))
  assert.ok(drilled.some(r => r.label === 'merchants' && r.section.includes('远程工作区')))
  assert.ok(drilled.some(r => r.label?.includes('展开更多远程会话 (+1)')))
  assert.equal((await upstreamReference.candidates({ sessionId: 's1' }, { query: 'Mac-Studio/' })).length, 0, 'local files suppressed during remote machine drill')

  // Picking remote bot inserts chip and serializes into `<kode-ref ... />`
  const remoteBotRow = drilled.find(r => r.label === 'GameMaster')
  const picked = kodeSource.onPick({ candidate: remoteBotRow, action: 'pick' })
  assert.equal(picked.insert.source, 'kode-mentions')
  assert.equal(picked.insert.label, 'Mac-Studio / GameMaster')
  const serialized = await kodeSource.codec.serialize(picked.insert.ref)
  assert.match(serialized, /<kode-ref kind="bot" name="GameMaster" id="bot_gm" node="Mac-Studio" node_id="cloud-studio" transport="cloud" session="6" backend="codex" \/>/)
})

test('built agent-client bundle includes mentions enhancement cleanly', async () => {
  const source = await readAgentClientSource()
  assert.match(source, /function installMentionsEnhancement\(ctx\)/)
  assert.doesNotMatch(source, /kode-mention-trigger|MentionQuickButton/)
  assert.match(source, /name: 'kode-mentions'/)
  assert.match(source, /kode-ref-chip/)
})

test('an explicit main session outranks a subtask in the bot workspace', () => {
  const node = { node_id: 'cloud-1', name: 'Mac-Studio', transport: 'cloud', online: true }
  const rows = [
    { id: 182, bot_id: 'bot_gm', bot_name: 'GameMaster', bot_kind: 'subtask', cwd: '/Users/dev/Projects/game' },
    { id: 10, bot_id: 'bot_gm', bot_name: 'GameMaster', bot_kind: 'subtask', cwd: '/Users/dev/.kode/plugins/bots/bot_gm' },
    { id: 7, bot_id: 'bot_gm', bot_name: 'GameMaster', bot_kind: 'main', cwd: '/Users/dev/.kode/plugins/bots/bot_gm' },
  ]
  const gm = extractRemoteBotsFromSessions(rows, node).find(bot => bot.id === 'bot_gm')
  assert.equal(gm.main_session_id, '7', 'bot_kind=main wins over the path hint')
  assert.equal(gm.latest_session_id, '182', 'latest stays the most recent session')
  assert.equal(Object.hasOwn(gm, 'main_rank'), false, 'internal ranking does not leak into the catalog')
  const noMain = extractRemoteBotsFromSessions([
    { id: 10, bot_id: 'bot_gm', bot_name: 'GameMaster', bot_kind: 'subtask', cwd: '/Users/dev/Projects/game' },
  ], node)[0]
  assert.equal(noMain.main_session_id, '', 'no main candidate must not invent one')
})

test('bot mention candidates render AgentAvatar when avatar exists and IconUserOutlineRegular otherwise', async () => {
  const { api, scope } = await createMentionsClientSandbox()
  scope.AgentAvatar = 'AgentAvatar'
  scope.botProfile = bot => ({ type: bot.agent_type ?? 'custom', avatar: bot.avatar ? { id: bot.avatar, url: `/api/kode/avatars/media?avatar=${bot.avatar}` } : null })
  scope.panelMonogram = name => String(name ?? '').slice(0, 2).toUpperCase()
  scope.botsSnapshot = {
    data: {
      bots: [
        { id: 'bot_pm', name: '柚子PM', avatar: 'gallery/yuzu', agent_type: 'claude' },
        { id: 'bot_plain', name: 'PlainBot' },
      ],
    },
  }
  const rows = api.buildTopLevelMentionCandidates({
    local_bots: [
      { id: 'bot_pm', name: '柚子PM', tagline: '产品', backend_key: 'tclaude', node_id: 'local', node_name: 'My-Mac', transport: 'local', online: true },
      { id: 'bot_plain', name: 'PlainBot', tagline: '无头像', backend_key: 'codex', node_id: 'local', node_name: 'My-Mac', transport: 'local', online: true },
    ],
    remote_bots: [
      { id: 'bot_remote_av', name: 'RemoteArt', avatar: 'preset:codex', agent_type: 'codex', node_id: 'cloud-1', node_name: 'Mac-Studio', transport: 'cloud', online: true },
      { id: 'bot_remote_plain', name: 'RemotePlain', node_id: 'cloud-1', node_name: 'Mac-Studio', transport: 'cloud', online: true },
    ],
    nodes: [],
  }, '')
  const yuzu = rows.find(r => r.name === '柚子PM')
  assert.equal(typeof yuzu.icon, 'function', 'avatar-backed mention icon is a React component compatible with ui-input-trigger')
  const renderedYuzu = yuzu.icon({ size: 14 })
  assert.equal(renderedYuzu.type, 'AgentAvatar')
  assert.equal(renderedYuzu.props.size, 14)
  assert.equal(renderedYuzu.props.profile.avatar.id, 'gallery/yuzu')

  const plain = rows.find(r => r.name === 'PlainBot')
  assert.equal(plain.icon, 'IconUser')

  const remoteArt = rows.find(r => r.label === 'RemoteArt')
  assert.equal(typeof remoteArt.icon, 'function')
  assert.equal(remoteArt.icon({ size: 14 }).type, 'AgentAvatar')

  const remotePlain = rows.find(r => r.label === 'RemotePlain')
  assert.equal(remotePlain.icon, 'IconUser')
})
