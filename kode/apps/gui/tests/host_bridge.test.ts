import assert from 'node:assert/strict'
import test from 'node:test'
import { hostBridge, invoke, Channel, listen } from '../src/lib/host_bridge.ts'

test('Electron host uses opaque channel IDs and target-specific listeners', async () => {
  const commands: unknown[] = []
  const channels = new Map<number, (payload: unknown) => void>()
  const events = new Map<string, (payload: unknown) => void>()
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    kodeShell: {
      async invoke(command: string, args?: Record<string, unknown>) { commands.push([command, args]); return 7 },
      onEvent(name: string, cb: (payload: unknown) => void) { events.set(name, cb); return () => events.delete(name) },
      onChannel(id: number, cb: (payload: unknown) => void) { channels.set(id, cb); return () => channels.delete(id) },
      filePath() { return '/example/file.txt' },
    },
  } })
  try {
    assert.equal(hostBridge().kind, 'electron')
    const ch = new Channel<Uint8Array>()
    let received: Uint8Array | undefined
    ch.onmessage = value => { received = value }
    assert.equal(await invoke('subscribe_session_bytes', { id: 1, onBytes: ch }), 7)
    const channelId = Number(ch.binding.wire)
    assert.deepEqual(commands[0], ['subscribe_session_bytes', { id: 1, onBytes: channelId }])
    const bytes = new Uint8Array([0, 1, 255])
    channels.get(channelId)?.(bytes)
    assert.deepEqual(received, bytes)
    ch.dispose()
    assert.equal(channels.has(channelId), false)
    let payload: unknown
    const stop = await listen('session-meta', event => { payload = event.payload })
    events.get('session-meta')?.({ id: 4 })
    assert.deepEqual(payload, { id: 4 })
    stop()
    assert.equal(events.size, 0)
    const update = hostBridge().createUpdate({ id: 'release', version: '2.0.0', manual: false })
    const progress: string[] = []
    await update.downloadAndInstall(event => progress.push(event.event))
    await update.close()
    assert.deepEqual(progress, ['Started', 'Finished'])
    assert.deepEqual(commands.slice(-2), [
      ['updates.download', { id: 'release' }],
      ['updates.close', { id: 'release' }],
    ])
  } finally {
    if (previous) Object.defineProperty(globalThis, 'window', previous)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})
