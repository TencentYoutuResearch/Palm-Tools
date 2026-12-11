import test from 'node:test'
import assert from 'node:assert/strict'
import { BotVoiceStore, DEFAULT_TONE, TONE_PRESETS, normalizeTone, tonePrompt } from '../src/bot-voice.js'

test('tone presets and tonePrompt produce natural anti-robotic instructions', () => {
  assert.ok(TONE_PRESETS.length >= 6)
  assert.deepEqual(normalizeTone('unknown-tone', '  叫我老王  '), { tone: DEFAULT_TONE, tone_note: '叫我老王' })
  assert.deepEqual(normalizeTone('humorous', '少用感叹号'), { tone: 'humorous', tone_note: '少用感叹号' })

  const prompt = tonePrompt('humorous', '叫我老王，别用感叹号')
  assert.match(prompt, /轻松风趣/)
  assert.match(prompt, /去人机味底线/)
  assert.match(prompt, /严禁使用典型 AI 客服套话/)
  assert.match(prompt, /叫我老王，别用感叹号/)
})

test('BotVoiceStore persists per-bot tone in workbench documents with CAS retry and cleanup', async () => {
  let doc = null
  let revision = 0
  let conflictOnce = true
  const backend = {
    call: async (path, body) => {
      assert.equal(path, '/api/v1/messaging/workbench/documents/bot-voice')
      if (!body) return doc ? { revision, value: doc } : { revision: 0, value: null }
      if (conflictOnce) {
        conflictOnce = false
        doc = { version: 1, voices: { b2: { tone: 'warm', tone_note: '' } } }
        revision++
        const err = new Error('conflict')
        err.status = 409
        throw err
      }
      assert.equal(body.expected_revision, revision)
      revision += 1
      doc = body.value
      return { revision, value: doc }
    },
  }
  const store = new BotVoiceStore(backend)
  assert.deepEqual(await store.get('b1'), { tone: DEFAULT_TONE, tone_note: '' })

  const saved = await store.set('b1', { tone: 'direct', tone_note: '直接给结论' })
  assert.deepEqual(saved, { tone: 'direct', tone_note: '直接给结论' })
  assert.deepEqual(await store.get('b1'), { tone: 'direct', tone_note: '直接给结论' })
  assert.deepEqual(await store.get('b2'), { tone: 'warm', tone_note: '' })

  await store.set('b1', { tone_note: '' })
  assert.deepEqual(await store.get('b1'), { tone: 'direct', tone_note: '' })
  await store.remove('b1')
  assert.deepEqual(await store.get('b1'), { tone: DEFAULT_TONE, tone_note: '' })
  assert.deepEqual(Object.keys(doc.voices), ['b2'])
})

test('a rejected voice write is reported and never becomes a phantom saved value', async () => {
  const saved = { tone: 'warm', tone_note: 'original' }
  const backend = { call: async (_path, body) => {
    if (body) throw new Error('voice persistence failed')
    return { revision: 1, value: { voices: { b1: saved } } }
  } }
  const store = new BotVoiceStore(backend)
  await assert.rejects(store.set('b1', { tone: 'custom' }), /voice persistence failed/)
  assert.deepEqual(await store.get('b1'), saved)
})

test('legacy local voice data is migrated even when its settings are saved unchanged', async t => {
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = await mkdtemp(join(tmpdir(), 'kode-voice-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const storageFile = join(dir, 'voice.json')
  const saved = { version: 1, voices: { b1: { tone: 'warm', tone_note: '' } } }
  await writeFile(storageFile, JSON.stringify(saved))
  let written
  const store = new BotVoiceStore({ call: async (_path, body) => {
    if (body) return { revision: 1, value: written = body.value }
    return { revision: 0, value: null }
  } }, { storageFile })
  await store.set('b1', { tone: 'warm' })
  assert.deepEqual(written, saved)
})
