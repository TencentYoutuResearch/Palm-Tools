import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { test } from 'node:test'
import { createBotAttachments } from '../bot-attachments.mjs'

test('overlapping partners use stable ids and isolated files and click handlers', () => {
  let receive
  const files = [], clicked = []
  const carrier = createBotAttachments({
    configure(callback) { receive = callback },
    show(id, _title, _body, path, _subtitle, _group, _silent, token) { files.push({ id, path, token }); return true },
  })
  for (const bot of ['kit', 'rex']) {
    assert.ok(carrier.submit({ id: bot, title: bot, body: '' }, Buffer.from(bot), () => clicked.push(bot), assert.fail))
  }
  assert.deepEqual(files.map(file => file.id), ['kode-bot-kit', 'kode-bot-rex'])
  assert.notEqual(files[0].path, files[1].path)
  for (const { id, path, token } of files.reverse()) {
    assert.equal(basename(path), 'avatar.png')
    receive(id, 'submitted', token)
    receive(id, 'click', token)
  }
  assert.deepEqual(clicked, ['rex', 'kit'])
})

test('writes PNG for native delivery, cleans it on submission and routes clicks', () => {
  let receive, file, id, token
  let clicks = 0
  const png = Buffer.from('89504e470d0a1a0a', 'hex')
  const carrier = createBotAttachments({
    configure(callback) { receive = callback },
    show(identifier, title, body, path, subtitle, group, silent, attempt) {
      id = identifier
      token = attempt
      file = path
      assert.equal(title, 'Title')
      assert.equal(body, 'Body')
      assert.equal(subtitle, 'Subtitle')
      assert.equal(group, 'thread')
      assert.equal(silent, true)
      assert.deepEqual(readFileSync(path), png)
      return true
    },
  })
  carrier.submit({ id: 'stable', title: 'Title', body: 'Body', subtitle: 'Subtitle',
    threadIdentifier: 'thread', silent: true }, png, () => clicks++, assert.fail)
  receive(id, 'submitted', token)
  assert.equal(existsSync(file), false)
  receive(id, 'click', token)
  assert.equal(clicks, 1)
})

test('falls back on rejected delivery and cleans failed attachments', async () => {
  let receive, id, file, token
  let accept = false, failures = 0
  const carrier = createBotAttachments({
    configure(callback) { receive = callback },
    show(identifier, _title, _body, path, _subtitle, _group, _silent, attempt) {
      id = identifier; file = path; token = attempt; return accept
    },
  })
  const show = () => carrier.submit({ id: 'stable', title: 'Title', body: '' },
    Buffer.from('png'), assert.fail, () => failures++)
  show()
  await Promise.resolve()
  assert.equal(existsSync(file), false)
  accept = true
  show()
  receive(id, 'failed', token)
  assert.equal(failures, 2)
  assert.equal(existsSync(file), false)
})

test('replacement waits for old native submission and ignores stale clicks and completions', () => {
  let receive
  const shown = [], removed = [], groups = [], clicks = []
  const carrier = createBotAttachments({
    configure(callback) { receive = callback },
    show(id, title, _body, path, _subtitle, group, silent, token) {
      shown.push({ id, title, path, group, silent, token })
      return true
    },
    close: id => removed.push(id),
    closeGroup: group => groups.push(group),
  })
  const show = title => carrier.submit({ id: 'notice', title, body: '', threadIdentifier: 'group' },
    undefined, () => clicks.push(title), assert.fail)
  show('Old')
  show('Latest')
  const [old] = shown
  assert.equal(shown.length, 1)
  assert.equal(old.path, '')
  assert.equal(old.silent, false)
  receive(old.id, 'submitted', old.token)
  const [, latest] = shown
  assert.equal(old.id, latest.id)
  assert.notEqual(old.token, latest.token)
  receive(old.id, 'click', old.token)
  receive(latest.id, 'submitted', latest.token)
  carrier.close({ group: 'group' })
  receive(latest.id, 'click', latest.token)
  carrier.close({ id: 'outside-cache' })
  assert.deepEqual(clicks, [])
  assert.deepEqual(groups, ['group'])
  assert.deepEqual(removed, [old.id, old.id, latest.id, 'kode-bot-outside-cache'])
})
