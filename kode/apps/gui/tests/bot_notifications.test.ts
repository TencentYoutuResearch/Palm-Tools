import assert from 'node:assert/strict'
import { test } from 'node:test'
import { notificationAvatar } from '../src/lib/bot_notification_avatar.ts'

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
