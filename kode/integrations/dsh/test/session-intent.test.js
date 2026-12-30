import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeSessionTitle, parseSessionIntentTitle, displayWidth } from '../src/session-intent.js'
import { sessionNamingPolicy } from '../src/session-create.js'
import { validate } from '../../../contracts/validate.mjs'

test('session naming is additive and keeps legacy catalog fields', () => {
  const sessionNaming = sessionNamingPolicy()
  assert.equal(validate('sessions-list-catalog', { hosts: [], workspaces: [], agentConfigurations: [], delegationRoles: [], sessionNaming }).ok, true)
  assert.deepEqual(sessionNaming.preferredWidth, [20, 32])
  assert.equal(sessionNaming.maxDisplayWidth, 48)
  assert.equal(sessionNaming.maxWords, 8)
})

test('intent is opt-in, single pass and independent of display width', () => {
  for (const title of ['Claude-Code Hook', 'UTF-8 Parser', 'Node-20', 'iOS-Build', 'Feat-', '帮我看看今天构建为什么慢', 'iOS/Android']) {
    assert.deepEqual(parseSessionIntentTitle(title), { intent: null, cleanTitle: title })
  }
  for (const [raw, expected] of [['[fix] Memory Graph Node Size', 'Bug-Memory Graph Node Size'], ['需求：登录', 'Feat-登录'], ['PR—review', 'MR-review'], ['ci – deploy', 'Ops-deploy'], ['ux: UI/UX', 'Spec-UI/UX'], ['调研-性能', 'Audit-性能']]) {
    assert.equal(normalizeSessionTitle(raw), expected)
  }
  assert.equal(normalizeSessionTitle('\n\t[fix] Bug-  one\nignore', 'pr'), 'MR-Bug- one')
  assert.equal(displayWidth('👩‍💻é中あ한！'), 11)
  assert.equal(normalizeSessionTitle('Bug-' + '中'.repeat(24)), 'Bug-' + '中'.repeat(24))
  assert.equal(normalizeSessionTitle('a'.repeat(35) + ' extra-long-string'), 'a'.repeat(35) + ' extra-long…')
  assert.equal(normalizeSessionTitle('👩‍💻'.repeat(25)), '👩‍💻'.repeat(23) + '…')
})
