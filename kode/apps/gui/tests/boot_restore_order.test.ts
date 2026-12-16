import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { initialMode, prepareWorkspace } from '../src/lib/startup_mode.ts'

const source = await readFile(new URL('../src/App.svelte', import.meta.url), 'utf8')
const start = source.indexOf('onMount(async () => {')
const boot = source.slice(start, source.lastIndexOf('  } catch (e) {'))

test('shared prerequisites run before the mode choice and runtime-specific work', () => {
  const ready = boot.indexOf('await prepareWorkspace(')
  const choice = boot.indexOf('if (needsSetup) await runSetup()')
  assert.ok(ready > 0 && choice > ready)
  const shared = boot.slice(ready, choice)
  for (const step of ['loadUiMode()', 'startEventSubscriptions', 'await ipc.listBackends()', 'startExtensionWatch(onExtensionViewAction)']) {
    assert.ok(shared.includes(step), step)
  }
  const restore = boot.indexOf('launchingView ? startInitialView() : null')
  const services = boot.indexOf('void loadOptionalServices()')
  assert.ok(choice < restore && restore < services && services < boot.indexOf('await viewRestore'))
  for (const work of ['ipc.getPersistedTabs()', 'startSharedSessionPolling()']) assert.ok(boot.indexOf(work) > choice, work)
  assert.doesNotMatch(boot, /extensionIpc\.start\(|autostartRuntimeHosts/)
})

test('retry only repeats the failed prerequisite and waits for the extension registry', async () => {
  const calls: string[] = []
  const registry = Promise.withResolvers<void>()
  const waiting = Promise.withResolvers<void>()
  let failed = false
  const prepared = prepareWorkspace({
    preferences: async () => { calls.push('preferences') },
    events: async () => { calls.push('events') },
    backends: async () => {
      calls.push('backends')
      if (!failed) { failed = true; throw new Error('offline') }
    },
    extensions: async () => { calls.push('extensions'); waiting.resolve(); await registry.promise },
  }, () => {}, async (step, error) => {
    assert.equal(step, 'backends')
    assert.match(String(error), /offline/)
    calls.push('retry')
  }).then(() => calls.push('choose'))
  await waiting.promise
  assert.deepEqual(calls, ['preferences', 'events', 'backends', 'retry', 'backends', 'extensions'])
  registry.resolve()
  await prepared
  assert.equal(calls.at(-1), 'choose')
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

test('only an unconfigured fresh profile enters setup', () => {
  assert.equal(initialMode('choose', null), null)
  assert.equal(initialMode('choose', 'invalid'), null)
  assert.equal(initialMode('legacy', null), 'tui')
  assert.equal(initialMode('legacy', 'view'), 'view')
  assert.equal(initialMode('choose', 'view'), 'view')
  assert.equal(initialMode('choose', 'tui'), 'tui')
})

test('an explicit choice survives a conflicting localStorage value', () => {
  assert.equal(initialMode('tui', 'view'), 'tui')
  assert.equal(initialMode('view', 'tui'), 'view')
})
