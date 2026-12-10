import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const source = await readFile(new URL('../src/App.svelte', import.meta.url), 'utf8')
const start = source.indexOf('onMount(async () => {')
const boot = source.slice(start, source.lastIndexOf('  } catch (e) {'))

test('the extension runtime starts with the first boot steps, not after them', () => {
  const watch = boot.indexOf('await startExtensionWatch(onExtensionViewAction)')
  const restore = boot.indexOf('prepareViewRestore(')
  const events = boot.indexOf('await startEventSubscriptions()')
  const lastStep = boot.indexOf('advanceBoot(6)')
  assert.ok(watch > 0 && events > 0 && lastStep > 0)
  assert.ok(watch < events, 'the view target exists before the long boot subscriptions')
  assert.ok(restore > watch && restore < lastStep, 'the runtime backend is started early')
  assert.ok(boot.indexOf('await loadUiMode()') < watch, 'view mode is known before starting the extension')
})

test('saved conversation restore is background work behind the view page', () => {
  const background = boot.indexOf('void (async () => {')
  const restore = boot.indexOf('await restoreTabs(')
  const viewGate = boot.indexOf("extPhase === 'starting'")
  assert.ok(background > 0 && restore > background, 'restoreTabs is not awaited on the boot critical path')
  assert.ok(viewGate > background && viewGate < restore, 'restoration waits for the view page to be up')
  const finallyBlock = boot.slice(boot.lastIndexOf('} finally {'))
  assert.match(finallyBlock, /bootLoading = false/, 'the boot screen closes without waiting for restore')
  assert.ok(!/await\s+restoreTabs\(/.test(boot.slice(0, background)), 'no awaited restore ahead of the background task')
})
