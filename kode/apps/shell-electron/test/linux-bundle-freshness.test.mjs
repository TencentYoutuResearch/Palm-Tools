import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

test('packaging verifies the embedded Linux bundle against these sources before staging it', async () => {
  const source = await readFile(new URL('../package.mjs', import.meta.url), 'utf8')
  const guard = source.indexOf('await enforceBundleFreshness(join(resources, ')
  const staged = source.indexOf("await cp(resources, join(stage, 'resources')")
  assert.ok(guard > 0, 'package.mjs checks the Linux bundle')
  assert.ok(guard < staged, 'the check runs before deploy/resources is copied into the app')
  assert.match(source, /kode-remote-memory-bridge-linux-musl\.tar\.gz/)
  // The bundle is never rebuilt by packaging; it is only accepted or refused.
  assert.doesNotMatch(source, /build-remote-memory-bridge/)
})
