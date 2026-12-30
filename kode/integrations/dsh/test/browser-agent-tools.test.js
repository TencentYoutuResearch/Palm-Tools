import assert from 'node:assert/strict'
import test from 'node:test'
import { registerBrowserAgentTools } from '../src/browser-agent-tools.js'

function register(call, attachments) {
  const dispose = () => {}
  let tool
  const agent = { ctx: { tools: { register(definition) { tool = definition; return dispose } }, get: name => name === 'attachments' ? attachments : undefined } }
  assert.deepEqual(registerBrowserAgentTools(agent, { call }), [dispose])
  return { agent, tool }
}

test('sidebar browser tool only sends typed operations to the broker for the calling conversation', async () => {
  const calls = []
  const { agent, tool } = register(async (...args) => { calls.push(args); return { ok: true } })
  const signal = new AbortController().signal
  const exec = { agent, signal }
  assert.equal(tool.name, 'kode_browser')
  assert.equal(tool.parameters.additionalProperties, false)
  const operations = [
    { action: 'navigate', url: 'https://example.com' }, { action: 'snapshot' }, { action: 'click', ref: 'e1' },
    { action: 'type', text: 'hello' }, { action: 'press', key: 'Enter' }, { action: 'scroll', direction: 'down' },
  ]
  for (const args of operations) {
    const result = await tool.execute(args, exec)
    assert.deepEqual(tool.output.render(args, result), [{ type: 'text', text: '{"ok":true}' }])
  }
  assert.deepEqual(calls, operations.map(args => [agent, args.url ? { ...args, url: 'https://example.com/' } : args, signal]))
  await assert.rejects(tool.execute({ action: 'snapshot' }, { agent: {}, signal }), /无法操作其他会话/)
  assert.equal(calls.length, operations.length)
})

test('sidebar browser tool rejects arbitrary actions, destinations, and unexpected fields', async () => {
  const { agent, tool } = register(() => assert.fail('invalid argument reached broker'))
  for (const args of [
    { action: 'eval', script: '1' }, { action: 'snapshot', sessionId: 'different-session' }, { action: 'snapshot', tabId: 'different-tab' },
    { action: 'navigate', url: 'file:///example' }, { action: 'navigate', url: 'https://user:secret@example.com' },
    { action: 'navigate', url: 'javascript:history.back()' }, { action: 'navigate', url: 'example.com' },
    { action: 'click' }, { action: 'click', ref: 'button > span' }, { action: 'press', key: 'F12' },
    { action: 'scroll', direction: 'left' }, { action: 'type', text: 'x'.repeat(16385) },
  ]) await assert.rejects(tool.execute(args, { agent }))
})

test('sidebar screenshots are stored as native image attachments, with no image bytes in the JSON result', async () => {
  const attachment = { id: 'image-1', width: 1, height: 1, mediaType: 'image/png' }
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+Y3ioAAAAASUVORK5CYII='
  const saved = []
  const { agent, tool } = register(async (_, request) => request.action === 'screenshot' && { data, mimeType: 'image/png' }, {
    async saveImage(image) { saved.push(image); return attachment },
  })
  const args = { action: 'screenshot' }
  const result = await tool.execute(args, { agent })
  assert.deepEqual(saved, [{ data: Buffer.from(data, 'base64'), mediaType: 'image/png', name: 'sidebar-browser.png' }])
  assert.deepEqual(result, { attachment })
  assert.deepEqual(tool.output.render(args, result), [{ type: 'image', attachment }])

  const unavailable = register(() => assert.fail('requested an image without an attachment store'))
  await assert.rejects(unavailable.tool.execute(args, { agent: unavailable.agent }), /截图附件存储/)
  const invalid = register(() => ({ data: Buffer.from('text').toString('base64'), mimeType: 'image/png' }), { saveImage: () => assert.fail('stored invalid image') })
  await assert.rejects(invalid.tool.execute(args, { agent: invalid.agent }), /截图无效/)
})

test('sidebar browser cancellation stops new work and discards late replies', async () => {
  const controller = new AbortController()
  let calls = 0
  const { agent, tool } = register(async (_agent, _request, signal) => {
    calls++
    assert.equal(signal, controller.signal)
    controller.abort()
    return { text: 'late result' }
  })
  const exec = { agent, signal: controller.signal }
  await assert.rejects(tool.execute({ action: 'snapshot' }, exec), { name: 'AbortError' })
  await assert.rejects(tool.execute({ action: 'snapshot' }, exec), { name: 'AbortError' })
  assert.equal(calls, 1)
})

test('structured login failures are rendered as text even for screenshot requests', async () => {
  let tool
  const agent = { ctx: { tools: { register(value) { tool = value } }, get: () => ({ saveImage() { assert.fail('unexpected attachment') } }) } }
  registerBrowserAgentTools(agent, {
    async call() {
      throw Object.assign(new Error('页面需要登录。'), {
        code: 'AUTH_REQUIRED', url: 'https://app.example/', loginHost: 'bcp.passport.woa.com',
      })
    },
  })
  const args = { action: 'screenshot' }
  const result = await tool.execute(args, { agent })
  assert.deepEqual(result, {
    error: '页面需要登录。', code: 'AUTH_REQUIRED', url: 'https://app.example/', loginHost: 'bcp.passport.woa.com',
  })
  assert.equal(tool.output.render(args, result)[0].type, 'text')
})

test('background challenge output accurately distinguishes ephemeral, partner-routed, and self-session prompts', async () => {
  // 1. Ephemeral / untrusted session must NEVER claim a desktop sidebar prompt was sent
  for (const ephemeral of [true, undefined]) {
    const authRequired = { sessionId: 'ext-1', code: 'CAPTCHA_REQUIRED', ephemeral, url: 'https://app.example/' }
    const { agent, tool } = register(() => {
      throw Object.assign(new Error('页面需要人工完成验证码。'), {
        code: authRequired.code, visibility: 'background', authRequired,
      })
    })
    const result = await tool.execute({ action: 'navigate', url: authRequired.url }, { agent })
    assert.equal(result.visibility, 'background')
    assert.deepEqual(result.authRequired, authRequired)
    assert.doesNotMatch(result.error, /已发送侧栏验证提示|点击「去登录」/)
    assert.match(result.error, /隔离.*临时浏览器/)
  }

  // 2. Trusted partner child session routed to partner main session explains partner main authorization
  {
    const authRequired = {
      sessionId: 'child-1', sourceSessionId: 'child-1', targetSessionId: 'partner-main',
      partnerRoute: true, botId: 'bot-kit', code: 'AUTH_REQUIRED', ephemeral: false, url: 'https://app.example/',
    }
    const { agent, tool } = register(() => {
      throw Object.assign(new Error('页面需要登录。'), {
        code: authRequired.code, visibility: 'background', authRequired,
      })
    })
    const result = await tool.execute({ action: 'navigate', url: authRequired.url }, { agent })
    assert.match(result.error, /伙伴主会话.*右侧浏览器栏.*我已授权，继续/)
  }

  // 3. Trusted non-partner / self-session accurately describes auto-opening the sidebar browser
  {
    const authRequired = { sessionId: 'owner-1', code: 'AUTH_REQUIRED', ephemeral: false, url: 'https://app.example/' }
    const { agent, tool } = register(() => {
      throw Object.assign(new Error('页面需要登录。'), {
        code: authRequired.code, visibility: 'background', authRequired,
      })
    })
    const result = await tool.execute({ action: 'navigate', url: authRequired.url }, { agent })
    assert.doesNotMatch(result.error, /点击「去登录」/)
    assert.match(result.error, /已自动在当前会话右侧浏览器栏打开.*重试/)
  }
})
