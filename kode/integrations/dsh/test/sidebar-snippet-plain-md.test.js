/** DSH sidebar partner single-line snippet Markdown-to-plain-text normalization and safe fallback. */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() })
const kodeT = (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => n in params ? String(params[n]) : m) : key
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

const findAll = (node, predicate, out = []) => {
  if (node == null || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const child of node) findAll(child, predicate, out); return out }
  if (predicate(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, predicate, out)
  return out
}

const textOf = node => {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (node.children ?? []).map(textOf).join('')
}

/** Load real @deepseek-ai/dsh-client-ui-primitives extractMarkdownPlainText when node_modules is present. */
function tryLoadHostExtractMarkdownPlainText() {
  try {
    const req = createRequire(import.meta.url)
    const primitivesPath = req.resolve('@deepseek-ai/dsh-client-ui-primitives/client')
    const runtimePath = path.resolve(primitivesPath, '../../../dsh-client-ui-react/lib/client.rolldown-runtime.js')
    const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' }
    const evalBundle = file => {
      let entry
      const sb = {
        window: {
          __ModuleLoader__: { load(m) { entry = m } },
          addEventListener() {},
          removeEventListener() {},
          matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
        },
        document: {
          compatMode: 'CSS1Compat',
          addEventListener() {},
          removeEventListener() {},
          createElement: () => {
            let html = ''
            return {
              style: {},
              set innerHTML(v) { html = String(v) },
              get textContent() {
                const m = /^&([a-zA-Z0-9]+);$/.exec(html)
                return m && m[1] in entities ? entities[m[1]] : html
              },
            }
          },
        },
        navigator: {},
        URL, URLSearchParams, TextEncoder, TextDecoder, console,
        setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
      }
      sb.globalThis = sb
      sb.self = sb.window
      vm.runInNewContext(fs.readFileSync(file, 'utf8'), sb)
      return entry
    }
    const rolldownRuntime = evalBundle(runtimePath).factory(() => ({}))
    const primitives = evalBundle(primitivesPath).factory(id => {
      if (id === './client.rolldown-runtime.js') return rolldownRuntime
      if (id === 'react') {
        return {
          Component: class {},
          PureComponent: class {},
          createContext: () => ({}),
          forwardRef: fn => fn,
          memo: fn => fn,
          createElement: () => null,
        }
      }
      return {}
    })
    return typeof primitives?.extractMarkdownPlainText === 'function' ? primitives.extractMarkdownPlainText : null
  } catch {
    return null
  }
}

const hostExtract = tryLoadHostExtractMarkdownPlainText()

function createSnippetScope(extra = {}) {
  const scope = { kodeT, h, ...extra }
  vm.runInNewContext(
    `${source.slice(source.indexOf('  /** Latest activity across the bot'), source.indexOf('  /** Everything waiting for you across bots'))}
Object.assign(globalThis, { botLastSnippet, plainBotSnippet })`,
    scope,
  )
  return scope
}

function assertAllMarkdownCases(botLastSnippet) {
  const assistant = text => ({ last_message_preview: { text, role: 'assistant', ts: 1 } })
  const user = text => ({ last_message_preview: { text, role: 'user', ts: 1 } })

  // User `你：` prefix + inline Markdown constructs
  assert.equal(botLastSnippet(user('帮我看看 **加粗** 和 *斜体* 以及 _下划线_'), {}), '你：帮我看看 加粗 和 斜体 以及 下划线')
  assert.equal(botLastSnippet(user('检查 `kode/integrations/dsh/src/agent-client/bot-profile.js`'), {}), '你：检查 kode/integrations/dsh/src/agent-client/bot-profile.js')
  assert.equal(botLastSnippet(user('请看 [设计方案](https://example.com/docs/plan?x=1&y=2)'), {}), '你：请看 设计方案')
  assert.equal(botLastSnippet(user('截图 ![侧栏预览图](https://example.com/sidebar.png) 如下'), {}), '你：截图 侧栏预览图 如下')
  assert.equal(botLastSnippet(user('# 一级标题\n第一段说明'), {}), '你：一级标题 第一段说明')
  assert.equal(botLastSnippet(user('- 第一项\n- 第二项'), {}), '你：第一项 第二项')
  assert.equal(botLastSnippet(user('1. 步骤一\n2. 步骤二'), {}), '你：步骤一 步骤二')
  assert.equal(botLastSnippet(user('> 引用原话\n> 第二行'), {}), '你：引用原话 第二行')
  assert.equal(botLastSnippet(user('去掉 ~~旧逻辑~~ 保留 10~20'), {}), '你：去掉 旧逻辑 保留 10~20')

  // Assistant Markdown constructs: fenced code (multiline, single-line folded by session-message-preview, truncated unclosed, tilde)
  assert.equal(
    botLastSnippet(assistant('```js\nconst a = 1;\nconst b = 2;\n```'), {}),
    'const a = 1; const b = 2;',
  )
  assert.equal(
    botLastSnippet(assistant('```js const a = 1; const b = 2; ```'), {}),
    'const a = 1; const b = 2;',
    'single-line fence folded by session-message-preview strips fence and language tag',
  )
  assert.equal(
    botLastSnippet(assistant('```typescript export function computePreview(input: string): string { return input }'), {}),
    'export function computePreview(input: string): string { return input }',
    '100-char truncated unclosed single-line fence keeps code body instead of collapsing to empty',
  )
  assert.equal(
    botLastSnippet(assistant('~~~python def greet(): return 42 ~~~'), {}),
    'def greet(): return 42',
  )

  // Raw HTML literals & backslash escapes & inline code protecting inner markup
  assert.equal(
    botLastSnippet(assistant('返回 Promise<string> 与 <span>裸标签</span> &amp; \\*转义星号\\* \\[方括号\\]'), {}),
    '返回 Promise<string> 与 <span>裸标签</span> & *转义星号* [方括号]',
  )
  assert.equal(
    botLastSnippet(assistant('执行 `**不解析** [raw](url)` 成功'), {}),
    '执行 **不解析** [raw](url) 成功',
  )

  // Plain text verbatim preservation (identifiers with underscores, arithmetic asterisks, CJK, emoji)
  assert.equal(
    botLastSnippet(assistant('纯文本 foo_bar_baz 2 * 3 * 4 10~20 评审完成 👋'), {}),
    '纯文本 foo_bar_baz 2 * 3 * 4 10~20 评审完成 👋',
  )

  // Speaker prefix already present on legacy fields or assistant quote is preserved without being swallowed
  assert.equal(botLastSnippet({ last_message: '你：# 部署检查清单' }, {}), '你：部署检查清单')
  assert.equal(botLastSnippet({ last_message: '你：**紧急** 修复 `botLastSnippet`' }, {}), '你：紧急 修复 botLastSnippet')
  assert.equal(botLastSnippet(assistant('你：这个前缀不会丢失'), {}), '你：这个前缀不会丢失')

  // Empty / pure-formatting fallback chain: preview -> legacy -> main session title -> tagline -> ''
  assert.equal(
    botLastSnippet({ last_message_preview: { text: '![](https://example.com/no-alt.png)', role: 'user', ts: 1 }, tagline: '伙伴定位' }, {}),
    '伙伴定位',
    'empty-alt image preview never leaves a dangling "你：" when empty after stripping',
  )
  assert.equal(
    botLastSnippet({ last_message_preview: { text: '---', role: 'assistant', ts: 1 }, last_message: '**旧消息**' }, {}),
    '旧消息',
  )
  assert.equal(
    botLastSnippet({ last_message_preview: { text: '   ', role: 'user', ts: 1 }, main_session_id: 'm1' }, { m1: { title: '修复 `sidebar` **摘要**' } }),
    '修复 sidebar 摘要',
  )
  assert.equal(botLastSnippet({ tagline: '专注 `PR` **审查**' }, {}), '专注 PR 审查')
  assert.equal(botLastSnippet({}, {}), '')
  assert.equal(botLastSnippet(null, undefined), '')
}

test('botLastSnippet strips Markdown cleanly with host extractMarkdownPlainText and fallback parity', () => {
  // 1. Safe fallback (when extractMarkdownPlainText is absent in VM scope)
  const fallbackScope = createSnippetScope()
  assertAllMarkdownCases(fallbackScope.botLastSnippet)

  // 2. Host extractMarkdownPlainText from @deepseek-ai/dsh-client-ui-primitives (when resolvable)
  if (fs.existsSync(new URL('../node_modules/@deepseek-ai/dsh-client-ui-primitives', import.meta.url))) {
    assert.equal(typeof hostExtract, 'function', 'loads real host extractMarkdownPlainText when node_modules exists')
  }
  if (hostExtract) {
    const hostScope = createSnippetScope({ extractMarkdownPlainText: hostExtract })
    assertAllMarkdownCases(hostScope.botLastSnippet)
  }
})

test('botLastSnippet degrades safely when extractMarkdownPlainText is missing, non-callable Proxy stub, or throws', () => {
  for (const stub of [
    undefined,
    'extractMarkdownPlainText',
    {},
    () => { throw new Error('DOM unavailable in stubbed environment') },
  ]) {
    const scope = createSnippetScope({ extractMarkdownPlainText: stub })
    assert.equal(
      scope.botLastSnippet({
        last_message_preview: {
          text: '请检查 **粗体**、`代码`、[链接](https://example.com) 与 ![图标](https://example.com/i.png)',
          role: 'user',
          ts: 1,
        },
      }, {}),
      '你：请检查 粗体、代码、链接 与 图标',
    )
  }
})

test('botLastSnippet preserves CJK and emoji code points without splitting UTF-16 surrogate pairs on truncation', () => {
  const scope = createSnippetScope(hostExtract ? { extractMarkdownPlainText: hostExtract } : {})

  // 1. Input boundary landing directly on a high surrogate at UTF-16 unit 1024 (1023 ASCII + 2-unit emoji 👋)
  const oddBoundarySource = '**' + '测'.repeat(509) + 'a' + '👋🚀𠮷**' + '尾'.repeat(100)
  // 2 ('**') + 509 + 1 + 1 (half of 👋 at index 1023!) -> clipBotSnippetUtf16 must back off before 👋 rather than emit lone 0xD83D
  const exactEdge = 'a'.repeat(1023) + '👋'.repeat(30)
  const clippedEdge = scope.botLastSnippet({ last_message_preview: { text: exactEdge, role: 'assistant', ts: 1 } }, {})
  assert.equal(LONE_SURROGATE.test(clippedEdge), false, '1024 UTF-16 source boundary never leaves a lone high surrogate')
  assert.equal(LONE_SURROGATE.test(scope.botLastSnippet({ last_message_preview: { text: oddBoundarySource, role: 'user', ts: 1 } }, {})), false)

  // 2. Output code-point cap (200 code points) across mixed CJK + astral emoji + CJK Extension B (𠮷)
  const mixed = '**' + '中文👋𠮷🚀'.repeat(60) + '**'
  const userOut = scope.botLastSnippet({ last_message_preview: { text: mixed, role: 'user', ts: 1 } }, {})
  assert.equal(LONE_SURROGATE.test(userOut), false, 'code-point output cap never splits astral emoji or CJK Ext-B surrogate pairs')
  assert.ok(userOut.startsWith('你：中文👋𠮷🚀'))
  assert.equal([...userOut.slice('你：'.length)].length, 200, 'normalized body caps cleanly at 200 Unicode code points')

  // 3. Standard 100-emoji preview from session-message-preview (200 UTF-16 code units = 100 code points) stays intact
  const hundredEmoji = '👋'.repeat(100)
  assert.equal(
    scope.botLastSnippet({ last_message_preview: { text: hundredEmoji, role: 'assistant', ts: 1 } }, {}),
    hundredEmoji,
  )
})

test('botLastSnippet skips Markdown parser on plain text and caches repeated Markdown inputs', () => {
  let calls = 0
  const extractor = text => {
    calls++
    return (hostExtract ? hostExtract(text) : text.replace(/\*\*([^*]+)\*\*/g, '$1'))
  }
  const scope = createSnippetScope({ extractMarkdownPlainText: extractor })

  // Pure plain text fast-path: zero AST parse invocations
  assert.equal(scope.botLastSnippet({ last_message_preview: { text: '下午三点同步进度 👋', role: 'user', ts: 1 } }, {}), '你：下午三点同步进度 👋')
  assert.equal(calls, 0, 'pure plain text bypasses extractMarkdownPlainText')

  // Markdown text invokes extractor once, then hits LRU cache on subsequent sidebar re-renders
  const bot = { last_message_preview: { text: '已完成 **侧栏摘要** 改造', role: 'assistant', ts: 2 } }
  assert.equal(scope.botLastSnippet(bot, {}), '已完成 侧栏摘要 改造')
  assert.equal(scope.botLastSnippet(bot, {}), '已完成 侧栏摘要 改造')
  assert.equal(scope.botLastSnippet(bot, {}), '已完成 侧栏摘要 改造')
  assert.equal(calls, 1, 'repeated renders reuse cached plain snippet')
})

test('agent-client wires extractMarkdownPlainText from @deepseek-ai/dsh-client-ui-primitives into .kode-bot-sub and rail title tooltips', () => {
  let loaded
  let extractCalls = 0
  const storage = new Map()
  const bots = [
    {
      id: 'b1',
      name: '小奏',
      main_session_id: 's-1',
      last_active_at: 1000,
      last_message_preview: {
        text: '请看 **核心结论** 与 `bot-profile.js` 的 [PR 链接](https://example.com/pr/1)',
        role: 'user',
        ts: 1000,
      },
    },
  ]

  const nativeWorkspaceEntry = { options: { name: 'sidebar.workspaces' }, component: props => h('native-ws', props), store: {} }
  const registered = new Map()
  const slots = {
    inject(_name, register) { return register() },
    register(options, component) {
      const list = registered.get(options.name) ?? []
      const entry = { options, component }
      list.push(entry)
      registered.set(options.name, list)
      return () => {}
    },
    entries(name) {
      if (name === 'sidebar.workspaces') return [nativeWorkspaceEntry, ...(registered.get(name) ?? [])]
      return registered.get(name) ?? []
    },
    subscribe() { return () => {} },
  }

  let stateMap = new Map()
  let stateCursor = 0
  let refMap = new Map()
  let refCursor = 0
  const beginRender = () => { stateCursor = 0; refCursor = 0 }
  const React = {
    Fragment: 'fragment',
    createElement: h,
    useState(initial) {
      const key = stateCursor++
      if (!stateMap.has(key)) stateMap.set(key, typeof initial === 'function' ? initial() : initial)
      return [stateMap.get(key), next => stateMap.set(key, typeof next === 'function' ? next(stateMap.get(key)) : next)]
    },
    useEffect() {},
    useMemo(fn) { return fn() },
    useRef(initial) {
      const key = refCursor++
      if (!refMap.has(key)) refMap.set(key, { current: initial })
      return refMap.get(key)
    },
    useCallback(fn) { return fn },
    useSyncExternalStore(_sub, get) { return get() },
  }

  const primitives = new Proxy({
    extractMarkdownPlainText(md) {
      extractCalls++
      return hostExtract
        ? hostExtract(md)
        : md.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    },
  }, {
    get(target, prop) {
      return prop in target ? target[prop] : String(prop)
    },
  })

  const services = {
    slots,
    locale: { bind: () => kodeT, register() {}, subscribe: () => () => {}, getSnapshot: () => ({ language: 'zh' }), t: kodeT },
    sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ ids: ['s-1'], byId: { 's-1': { id: 's-1', title: 'Main' } }, projectionsBySession: {}, phase: 'ready' }) } },
    remote: { agentPresets: {} },
    kodeNotifications: {},
    uiSession: { sessionStatus: { subscribe: () => () => {}, getSnapshot: () => new Map() } },
    workspaces: { list: { subscribe: () => () => {}, getSnapshot: () => ({ items: [], archivedSessionIds: [], pinnedSessionIds: [], phase: 'ready', state: 'idle' }) } },
    uiWorkspace: { openSession: async () => {} },
    layout: { selectPanel() {}, panelInfo: { subscribe: () => () => {}, getSnapshot: () => ({ activePanelId: null }) } },
  }
  const ctx = {
    ...services,
    get: name => services[name],
    provide(name, value) { services[name] = value },
    effect(fn) { return fn() },
    inject(deps, fn) {
      const s = { ...ctx }
      for (const dep of deps) s[dep] = services[dep]
      fn(s)
    },
  }

  const sandbox = {
    window: {
      __ModuleLoader__: { load(entry) { loaded = entry } },
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {},
      location: { hash: '', pathname: '/', search: '' },
      history: { replaceState() {} },
    },
    document: {
      hidden: false,
      head: { append() {} },
      body: { append() {} },
      documentElement: { classList: { toggle() {}, remove() {} } },
      createElement: tag => ({ tagName: tag, className: '', parentNode: null, setAttribute() {}, remove() {}, style: {} }),
      addEventListener() {},
      removeEventListener() {},
    },
    MutationObserver: class { observe() {} disconnect() {} },
    localStorage: {
      getItem: key => storage.has(key) ? storage.get(key) : null,
      setItem: (key, value) => storage.set(key, String(value)),
    },
    fetch: async () => ({ ok: true, headers: { get: () => 'application/json' }, json: async () => ({ bots }) }),
    setInterval: () => 0,
    clearInterval() {},
    setTimeout: () => 0,
    clearTimeout() {},
    requestAnimationFrame: fn => { fn(); return 1 },
    cancelAnimationFrame() {},
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail } },
    EventTarget,
    console,
  }

  vm.runInNewContext(source, sandbox)
  const plugin = loaded.factory(id => {
    if (id === 'react') return React
    if (id === 'react-dom') return { createPortal: child => child }
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitives
    throw new Error(`unexpected require: ${id}`)
  })
  plugin.apply(ctx)

  const renderBotsNestFromBrowser = () => {
    beginRender()
    const wrapper = slots.entries('sidebar.workspaces')[0].component({
      wide: true,
      useSessions: sel => sel({ ids: [], byId: {}, projectionsBySession: {}, phase: 'ready' }),
      useWorkspaces: sel => sel({ items: [], archivedSessionIds: [], pinnedSessionIds: [], phase: 'ready', state: 'idle' }),
      useStore: sel => sel({ archivedFilter: 'default', groupExpansion: {}, sessionOrderByAccount: {} }),
      useSectionScroller: () => ({ bindScrollerRef() {} }),
      actions: {},
      open() {},
      startSession() {},
      renderSlot: () => null,
      requestSessionRename() {},
      renameWorkspace() {},
      deleteWorkspace() {},
      insertWorkspaceBefore() {},
      unarchiveSession() {},
    })
    const browserTree = wrapper.type(wrapper.props)
    const sectionNode = browserTree.children.find(c => c?.type?.name === 'BotsSidebarSection')
    const sectionTree = sectionNode.type(sectionNode.props)
    const nestNode = findAll(sectionTree, n => n?.type?.name === 'BotsNest')[0]
    return {
      sectionTree,
      nestTree: nestNode.type({ ...nestNode.props, data: { bots } }),
    }
  }

  // 1. Default sections card mode: .kode-bot-sub text and title tooltip are both clean plain text
  const expected = '你：请看 核心结论 与 bot-profile.js 的 PR 链接'
  const { sectionTree, nestTree: sectionsNest } = renderBotsNestFromBrowser()
  assert.ok(extractCalls >= 1, 'agent-client invokes extractMarkdownPlainText from @deepseek-ai/dsh-client-ui-primitives')
  const subSpan = findAll(sectionsNest, n => n.props?.className === 'kode-bot-sub')[0]
  assert.ok(subSpan)
  assert.equal(textOf(subSpan), expected)
  assert.equal(subSpan.props.title, expected)
  assert.doesNotMatch(textOf(subSpan), /\*\*|`|\[.*\]\(/)

  // 2. Switch to rail mode: .kode-bot-rail-item title tooltip also uses clean plain text
  const headerActions = findAll(sectionTree, n => n.props?.className === 'kode-bots-header-actions')[0]
  headerActions.children[0].props.onClick({ stopPropagation() {} })
  stateMap = new Map()
  const { nestTree: railNest } = renderBotsNestFromBrowser()
  const railItem = findAll(railNest, n => n.props?.className?.includes?.('kode-bot-rail-item'))[0]
  assert.ok(railItem)
  assert.ok(railItem.props.title.includes(expected), `rail tooltip includes clean snippet: ${railItem.props.title}`)
  assert.doesNotMatch(railItem.props.title, /\*\*|`|\[.*\]\(/)
})
