import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { notificationAvatar } from '../src/lib/bot_notification_avatar.ts'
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
