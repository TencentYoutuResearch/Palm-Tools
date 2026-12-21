import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { get } from 'svelte/store'
import { avatarLibrary, loadAvatarLibrary } from '../src/lib/avatars.ts'
import { notificationAvatar } from '../src/lib/bot_notification_avatar.ts'
import { notifyBotOnDesktop } from '../src/lib/bot_report_notification.ts'
import { ipc } from '../src/lib/ipc.ts'
import {
  applyBotNotificationUi,
  botMainSessionTab,
  isBotNotificationUiMessage,
  notificationBot,
  startBotNotificationClicks,
  type BotNotificationClick,
} from '../src/lib/bot_notifications.ts'

const click = (bot: string, sessionId: string | null, id = `n_${bot}`): BotNotificationClick => ({
  bot,
  session_id: sessionId,
  notification_id: id,
})

test('the queue is drained after the listener is registered, and again on every event', async () => {
  const order: string[] = []
  let queued: BotNotificationClick[] = [click('bot_kit', 'session-old')]
  let wake: (() => void) | null = null
  const stop = await startBotNotificationClicks({
    listen: async (cb) => {
      order.push('listen')
      wake = () => cb(click('bot_kit', 'session-old'))
      return () => order.push('unlisten')
    },
    takeClicks: async () => {
      order.push('take')
      const batch = queued
      queued = []
      return batch
    },
    open: async (c) => {
      order.push(`open:${c.bot}`)
      return true
    },
    markRead: async (bot) => {
      order.push(`read:${bot}`)
    },
  })
  assert.deepEqual(order, ['listen', 'take', 'open:bot_kit', 'read:bot_kit'])
  // The event only wakes the drain; its payload is not routed.
  queued = [click('bot_rex', 'session-x')]
  wake?.()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(order.slice(4), ['take', 'open:bot_rex', 'read:bot_rex'])
  stop()
  assert.equal(order.at(-1), 'unlisten')
})

test('a click before the webview loaded is not lost and the stale session id is ignored', async () => {
  const opened: string[] = []
  await startBotNotificationClicks({
    listen: async () => {},
    takeClicks: async () => [click('bot_kit', 'session-that-no-longer-exists')],
    open: async (c) => {
      opened.push(`${c.bot}:${c.session_id}`)
      return true
    },
    markRead: async () => {},
  })
  assert.deepEqual(opened, ['bot_kit:session-that-no-longer-exists'])
})

test('unread is only cleared once the target main session really opened', async () => {
  const read: string[] = []
  await startBotNotificationClicks({
    listen: async () => {},
    takeClicks: async () => [click('bot_kit', null), click('bot_rex', null)],
    open: async (c) => c.bot === 'bot_kit',
    markRead: async (bot) => {
      read.push(bot)
    },
  })
  assert.deepEqual(read, ['bot_kit'])
})

test('a failing drain or open reports the error and keeps draining', async () => {
  const errors: unknown[] = []
  const read: string[] = []
  let first = true
  await startBotNotificationClicks({
    listen: async () => {},
    takeClicks: async () => {
      if (first) {
        first = false
        throw new Error('main webview required')
      }
      return [click('bot_kit', null)]
    },
    open: async () => {
      throw new Error('cannot open')
    },
    markRead: async (bot) => {
      read.push(bot)
    },
    onError: (error) => errors.push(error),
  })
  assert.equal(errors.length, 1)
  assert.deepEqual(read, [])
})

test('the bot id resolves the current main session, not the queued hint', () => {
  const bots = [{ id: 'bot_kit' }, { id: 'bot_rex' }]
  assert.equal(notificationBot(bots, click('bot_rex', 'session-old'))?.id, 'bot_rex')
  assert.equal(notificationBot(bots, click('bot_gone', null)), null)
  const tabs = [
    { id: 1, sessionId: 'session-old' },
    { id: 2, dshSessionId: 'session-current' },
  ]
  assert.equal(botMainSessionTab(tabs, ['session-current'])?.id, 2)
  assert.equal(botMainSessionTab(tabs, ['session-missing']), null)
  assert.equal(botMainSessionTab(tabs, []), null)
})

test('an unread update is absolute for one bot and a snapshot zeroes the rest', () => {
  const bots = [{ id: 'bot_kit', notification_unread: 5 }, { id: 'bot_rex', notification_unread: 2 }]
  const updated = applyBotNotificationUi(bots, {
    type: 'bot-notifications-updated',
    extension: 'kode',
    bot: 'bot_kit',
    notification_unread: 1,
  })
  assert.deepEqual(updated.map((bot) => bot.notification_unread), [1, 2])
  const snapshot = applyBotNotificationUi(updated, {
    type: 'bot-notifications-snapshot',
    extension: 'kode',
    unread_by_bot: { bot_rex: 4 },
  })
  assert.deepEqual(snapshot.map((bot) => bot.notification_unread), [0, 4])
  // The source roster is never mutated in place.
  assert.equal(bots[0].notification_unread, 5)
  const negative = applyBotNotificationUi(bots, {
    type: 'bot-notifications-updated',
    extension: 'kode',
    bot: 'bot_kit',
    notification_unread: -3,
  })
  assert.equal(negative[0].notification_unread, 0)
})

test('only kode unread events are recognised', () => {
  assert.equal(isBotNotificationUiMessage({ type: 'bot-notifications-updated', extension: 'kode' }), true)
  assert.equal(isBotNotificationUiMessage({ type: 'bot-notifications-snapshot', extension: 'kode' }), true)
  assert.equal(isBotNotificationUiMessage({ type: 'notify', extension: 'kode' }), false)
  assert.equal(isBotNotificationUiMessage({ type: 'bot-notifications-updated', extension: 'dsh' }), false)
  assert.equal(isBotNotificationUiMessage(null), false)
})

test('the frontend contract no longer carries the removed default bot', () => {
  const ipc = readFileSync(new URL('../src/lib/ipc.ts', import.meta.url), 'utf8')
  const app = readFileSync(new URL('../src/App.svelte', import.meta.url), 'utf8')
  const roster = readFileSync(new URL('../src/lib/BotRosterSection.svelte', import.meta.url), 'utf8')
  for (const source of [ipc, app, roster]) {
    assert.equal(/default_bot/.test(source), false)
    assert.equal(/\bbot\.default\b/.test(source), false)
  }
  assert.match(ipc, /pinned\?: boolean/)
  assert.match(ipc, /pinned_at\?: number \| null/)
  assert.match(ipc, /notification_unread\?: number/)
  assert.match(ipc, /action: 'set_pinned'; id: string; pinned: boolean/)
  assert.match(ipc, /action: 'mark_notifications_read'; id: string/)
  // The click listener must be registered before the queue is drained.
  assert.match(app, /startBotNotificationClicks\(\{[\s\S]*?listen:[\s\S]*?takeClicks:/)
  assert.match(app, /mark_read|markBotNotificationsRead/)
})

test('rasterizes agent icons and custom SVGs with a rounded clip', async () => {
  const sources: string[] = []
  let clipped = false
  class TestImage {
    src = ''
    naturalWidth = 128
    naturalHeight = 128
    async decode() {
      sources.push(this.src)
      if (this.src === 'missing.svg') throw new Error('missing artwork')
    }
  }
  const globals = globalThis as unknown as Record<string, unknown>
  globals.Image = TestImage
  globals.document = {
    createElement: () => ({
      getContext: () => ({
        roundRect: () => { clipped = true },
        clip() {},
        drawImage() {},
      }),
      toDataURL: () => 'data:image/png;base64,encoded',
    }),
  }
  try {
    const png = 'data:image/png;base64,encoded'
    assert.equal(await notificationAvatar(null, 'codex', async () => undefined), png)
    assert.equal(await notificationAvatar('icon:antigravity', 'codex', async () => undefined), png)
    assert.equal(await notificationAvatar('gallery/example', 'codex', async () => 'missing.svg'), png)
    assert.equal(await notificationAvatar('gallery/example', 'codex', async () => 'avatars/media?frame=1'), png)
    assert.equal(await notificationAvatar('data:image/png;base64,original', 'codex', async () => undefined), png)
    assert.equal(await notificationAvatar('/tmp/picture.svg', 'codex', async () => undefined, async () => 'data:image/svg+xml;base64,svg'), png)
    assert.deepEqual(sources, ['/backend-icons/codex.png', '/backend-icons/antigravity.png', 'missing.svg', '/backend-icons/codex.png', 'avatars/media?frame=1', 'data:image/png;base64,original', 'data:image/svg+xml;base64,svg'])
    assert.equal(clipped, true)
  } finally {
    delete globals.Image
    delete globals.document
  }
})

type InvokeHandler = (command: string, args?: Record<string, unknown>) => Promise<unknown>
let activeInvokeHandler: InvokeHandler = async () => null
const testKodeShell = {
  invoke: (command: string, args?: Record<string, unknown>) => activeInvokeHandler(command, args),
  onEvent: () => () => {},
  onChannel: () => () => {},
  filePath: () => '',
}

async function withMockHost<T>(handler: InvokeHandler, run: () => Promise<T>): Promise<T> {
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  activeInvokeHandler = handler
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { kodeShell: testKodeShell },
  })
  try {
    return await run()
  } finally {
    activeInvokeHandler = async () => null
    if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow)
    else Reflect.deleteProperty(globalThis, 'window')
  }
}

async function withMockDesktopDom<T>(
  run: (observed: {
    decodedSources: string[]
    canvasSizes: Array<{ width: number; height: number }>
    toDataUrlTypes: string[]
  }) => Promise<T>,
): Promise<T> {
  const observed = {
    decodedSources: [] as string[],
    canvasSizes: [] as Array<{ width: number; height: number }>,
    toDataUrlTypes: [] as string[],
  }
  const globals = globalThis as unknown as Record<string, unknown>
  const prevImage = Object.getOwnPropertyDescriptor(globalThis, 'Image')
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')

  class MockImage {
    src = ''
    naturalWidth = 256
    naturalHeight = 256
    async decode() {
      observed.decodedSources.push(this.src)
    }
  }

  globals.Image = MockImage
  globals.document = {
    hasFocus: () => false,
    createElement: (tag: string) => {
      if (tag === 'template') {
        let html = ''
        return {
          set innerHTML(value: string) { html = value },
          get innerHTML() { return html },
          content: {
            querySelectorAll: () => [],
            get textContent() { return html.replace(/<[^>]+>/g, ' ') },
          },
        }
      }
      let drawnSource = ''
      const canvas = {
        width: 0,
        height: 0,
        getContext: () => ({
          roundRect() {},
          clip() {},
          drawImage(image: { src: string }) { drawnSource = image.src },
        }),
        toDataURL(type: string) {
          observed.canvasSizes.push({ width: canvas.width, height: canvas.height })
          observed.toDataUrlTypes.push(type)
          return `data:image/png;base64,rasterized(${drawnSource})`
        },
      }
      return canvas
    },
  }
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { platform: 'MacIntel' },
  })

  try {
    return await run(observed)
  } finally {
    if (prevImage) Object.defineProperty(globalThis, 'Image', prevImage)
    else delete globals.Image
    if (prevDocument) Object.defineProperty(globalThis, 'document', prevDocument)
    else delete globals.document
    if (prevNavigator) Object.defineProperty(globalThis, 'navigator', prevNavigator)
    else Reflect.deleteProperty(globalThis, 'navigator')
  }
}

test('notifyBotOnDesktop resolves gallery avatars via resolve_bot_notification_avatar without list_avatar_library', async () => {
  avatarLibrary.set({ running: [], awaiting: [], idle: [], error: [], gallery: [] })
  const calls: Array<{ command: string; args?: Record<string, unknown> }> = []
  const webpDataUrl = 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4'
  const pngDataUrl = 'data:image/png;base64,iVBORw0KGgo='

  await withMockHost(async (command, args) => {
    calls.push({ command, args })
    if (command === 'resolve_bot_notification_avatar') {
      if (args?.avatar === 'gallery/kit') return webpDataUrl
      if (args?.avatar === 'gallery/rex') return pngDataUrl
      return null
    }
    return null
  }, async () => {
    await withMockDesktopDom(async (observed) => {
      await notifyBotOnDesktop({
        type: 'notify',
        extension: 'kode',
        title: 'Kit',
        body: 'Task finished',
        avatar: 'gallery/kit',
        bot_id: 'bot_kit',
        bot_name: 'Kit',
        bot_agent_type: 'codex',
        session_id: 42,
      })

      await notifyBotOnDesktop({
        type: 'notify',
        extension: 'kode',
        title: 'Rex',
        body: 'Report ready',
        avatar: 'gallery/rex',
        bot_id: 'bot_rex',
        bot_name: 'Rex',
        bot_agent_type: 'claude',
        session_id: 43,
      })

      assert.equal(calls.some((c) => c.command === 'list_avatar_library'), false)
      assert.deepEqual(
        calls.filter((c) => c.command === 'resolve_bot_notification_avatar'),
        [
          { command: 'resolve_bot_notification_avatar', args: { avatar: 'gallery/kit' } },
          { command: 'resolve_bot_notification_avatar', args: { avatar: 'gallery/rex' } },
        ],
      )
      assert.deepEqual(observed.decodedSources, [webpDataUrl, pngDataUrl])
      assert.deepEqual(observed.canvasSizes, [
        { width: 128, height: 128 },
        { width: 128, height: 128 },
      ])
      assert.deepEqual(observed.toDataUrlTypes, ['image/png', 'image/png'])
      assert.deepEqual(
        calls.filter((c) => c.command === 'bot_notification').map((c) => c.args?.avatar),
        [
          `data:image/png;base64,rasterized(${webpDataUrl})`,
          `data:image/png;base64,rasterized(${pngDataUrl})`,
        ],
      )

      // Typed IPC wrapper uses the exact same RPC command and argument shape.
      assert.equal(await ipc.resolveBotNotificationAvatar('gallery/kit'), webpDataUrl)
      assert.equal(await ipc.resolveBotNotificationAvatar('gallery/missing'), null)
    })
  })
})

test('only the focused, visible target suppresses a report, including after avatar resolution', async () => {
  const calls: string[] = []
  const message = {
    type: 'notify', extension: 'kode', title: 'Kit', body: 'Done', session_id: 42,
    severity: 'success', panel: null,
  } as const
  let visible: number | undefined = 42
  let focus = true
  await withMockHost(async command => {
    calls.push(command)
    if (command === 'resolve_bot_notification_avatar') {
      visible = 42
      return 'data:image/png;base64,fixture'
    }
    return null
  }, async () => {
    await withMockDesktopDom(async () => {
      document.hasFocus = () => focus
      const targetVisible = (id: number | string) => id === visible
      await notifyBotOnDesktop(message, targetVisible)
      assert.deepEqual(calls, [])
      await notifyBotOnDesktop(message)
      await notifyBotOnDesktop({ ...message, session_id: 43 }, targetVisible)
      focus = false
      await notifyBotOnDesktop(message, targetVisible)
      assert.deepEqual(calls, Array(3).fill('bot_notification'))
      visible = 43
      focus = true
      await notifyBotOnDesktop({ ...message, avatar: 'gallery/kit' }, targetVisible)
      assert.deepEqual(calls, [...Array(3).fill('bot_notification'), 'resolve_bot_notification_avatar'])
    })
  })
})

test('notifyBotOnDesktop falls back to in-memory cache or agentIcon when resolve_bot_notification_avatar returns null or throws', async () => {
  const calls: Array<{ command: string; args?: Record<string, unknown> }> = []
  let shouldThrow = false

  await withMockHost(async (command, args) => {
    calls.push({ command, args })
    if (command === 'resolve_bot_notification_avatar') {
      if (shouldThrow) throw new Error('rpc failed')
      return null
    }
    return null
  }, async () => {
    await withMockDesktopDom(async (observed) => {
      // 1. Empty in-memory library + null RPC response -> falls back to agentIcon without calling list_avatar_library.
      avatarLibrary.set({ running: [], awaiting: [], idle: [], error: [], gallery: [] })
      await notifyBotOnDesktop({
        type: 'notify',
        extension: 'kode',
        title: 'Kit',
        body: 'Fallback to agent icon',
        avatar: 'gallery/missing',
        bot_id: 'bot_kit',
        bot_name: 'Kit',
        bot_agent_type: 'codex',
        session_id: 1,
      })

      // 2. Empty in-memory library + RPC rejection -> still falls back cleanly to agentIcon.
      shouldThrow = true
      await notifyBotOnDesktop({
        type: 'notify',
        extension: 'kode',
        title: 'Kit',
        body: 'Fallback on error',
        avatar: 'gallery/missing',
        bot_id: 'bot_kit',
        bot_name: 'Kit',
        bot_agent_type: 'claude',
        session_id: 2,
      })

      // 3. Populated in-memory library + null RPC response -> uses cached gallery frame without calling list_avatar_library.
      shouldThrow = false
      const cachedFrame = 'data:image/webp;base64,cached-memory-frame'
      avatarLibrary.set({
        running: [],
        awaiting: [],
        idle: [],
        error: [],
        gallery: [{ name: 'gallery/cached', frames: [cachedFrame] }],
      })
      await notifyBotOnDesktop({
        type: 'notify',
        extension: 'kode',
        title: 'Cached',
        body: 'From memory',
        avatar: 'gallery/cached',
        bot_id: 'bot_cached',
        bot_name: 'Cached',
        bot_agent_type: 'codex',
        session_id: 3,
      })

      assert.equal(calls.some((c) => c.command === 'list_avatar_library'), false)
      assert.deepEqual(observed.decodedSources, [
        '/backend-icons/codex.png',
        '/backend-icons/claudecode.png',
        cachedFrame,
      ])
      assert.deepEqual(
        calls.filter((c) => c.command === 'bot_notification').map((c) => c.args?.avatar),
        [
          'data:image/png;base64,rasterized(/backend-icons/codex.png)',
          'data:image/png;base64,rasterized(/backend-icons/claudecode.png)',
          `data:image/png;base64,rasterized(${cachedFrame})`,
        ],
      )
    })
  })
  avatarLibrary.set({ running: [], awaiting: [], idle: [], error: [], gallery: [] })
})

test('loadAvatarLibrary retries after failure instead of permanently caching the failed promise', async () => {
  avatarLibrary.set({ running: [], awaiting: [], idle: [], error: [], gallery: [] })
  let attempts = 0
  const warnings: unknown[] = []
  const origWarn = console.warn
  console.warn = (...args: unknown[]) => { warnings.push(args) }

  try {
    await withMockHost(async (command) => {
      if (command !== 'list_avatar_library') return null
      attempts += 1
      if (attempts === 1) throw new Error('temporary rpc failure')
      return {
        running: [],
        awaiting: [],
        idle: [],
        error: [],
        gallery: [{ name: 'gallery/recovered', frames: ['data:image/webp;base64,ok'] }],
      }
    }, async () => {
      // First attempt fails (force=true ensures clean start regardless of prior tests).
      await loadAvatarLibrary(true)
      assert.equal(attempts, 1)
      assert.equal(warnings.length, 1)
      assert.deepEqual(get(avatarLibrary).gallery, [])

      // Next normal call (force=false) must re-invoke list_avatar_library and recover.
      await loadAvatarLibrary()
      assert.equal(attempts, 2)
      assert.equal(get(avatarLibrary).gallery.length, 1)
      assert.equal(get(avatarLibrary).gallery[0].name, 'gallery/recovered')

      // Subsequent normal call reuses the successful cached promise.
      await loadAvatarLibrary()
      assert.equal(attempts, 2)
    })
  } finally {
    console.warn = origWarn
    avatarLibrary.set({ running: [], awaiting: [], idle: [], error: [], gallery: [] })
  }
})
