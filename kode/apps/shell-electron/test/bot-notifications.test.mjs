import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { createBotNotifications } from '../bot-notifications.mjs'

test('live partner notices queue clicks and do not treat unread snapshots as toasts', () => {
  const native = [], wakes = []
  const inbox = createBotNotifications(options => {
    const notice = new EventEmitter()
    notice.show = () => native.push({ notice, options })
    return notice
  }, route => wakes.push(route))
  const message = { extension: 'kode', type: 'notify', bot: 'kit', notification_id: 'notice-1',
    session_id: 'old-session', title: 'Kit', body: 'Done' }
  inbox.show({ ...message, extension: 'third-party' })
  inbox.show({ ...message, type: 'bot-notifications-snapshot' })
  inbox.show({ ...message, session_id: 42 })
  inbox.show(message)
  inbox.show(message)
  assert.equal(native.length, 1)
  assert.deepEqual(native[0].options, { title: 'Kit', body: 'Done' })

  native[0].notice.emit('click')
  const route = { bot: 'kit', session_id: 'old-session', notification_id: 'notice-1' }
  assert.deepEqual(wakes, [route])
  assert.deepEqual(inbox.takeClicks(), [route])
  assert.deepEqual(inbox.takeClicks(), [])
})
