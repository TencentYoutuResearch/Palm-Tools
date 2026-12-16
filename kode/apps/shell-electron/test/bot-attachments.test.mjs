import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { test } from 'node:test'
import { createBotAttachments } from '../bot-attachments.mjs'

test('overlapping partners have distinct attachment names and independent click handlers', () => {
  let receive
  const files = [], clicked = []
  const carrier = createBotAttachments({
    configure(callback) { receive = callback },
    show(id, _title, _body, path) { files.push({ id, path }); return true },
  })
  for (const bot of ['kit', 'rex']) {
    assert.ok(carrier.show(bot, '', Buffer.from(bot), () => clicked.push(bot), assert.fail))
  }
  assert.notEqual(files[0].id, files[1].id)
  for (const { id, path } of files.reverse()) {
    assert.equal(basename(path), `${id}.png`)
    receive(id, 'submitted')
    receive(id, 'click')
  }
  assert.deepEqual(clicked, ['rex', 'kit'])
})

test('writes PNG for native delivery, cleans it on submission and routes clicks', () => {
  let receive, file, id
  let clicks = 0
  const png = Buffer.from('89504e470d0a1a0a', 'hex')
  const carrier = createBotAttachments({
    configure(callback) { receive = callback },
    show(identifier, title, body, path) {
      id = identifier
      file = path
      assert.equal(title, 'Title')
      assert.equal(body, 'Body')
      assert.deepEqual(readFileSync(path), png)
      return true
    },
  })
  assert.equal(carrier.show('Title', 'Body', png, () => clicks++, assert.fail), true)
  receive(id, 'submitted')
  assert.equal(existsSync(file), false)
  receive(id, 'click')
  assert.equal(clicks, 1)
})

test('falls back on rejected delivery and cleans failed attachments', () => {
  let receive, id, file
  let accept = false, failures = 0
  const carrier = createBotAttachments({
    configure(callback) { receive = callback },
    show(identifier, _title, _body, path) { id = identifier; file = path; return accept },
  })
  const show = () => carrier.show('Title', '', Buffer.from('png'), assert.fail, () => failures++)
  assert.equal(show(), false)
  assert.equal(existsSync(file), false)
  accept = true
  assert.equal(show(), true)
  receive(id, 'failed')
  assert.equal(failures, 1)
  assert.equal(existsSync(file), false)
})
