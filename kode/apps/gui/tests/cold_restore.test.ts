import test from 'node:test'
import assert from 'node:assert/strict'
import {
  allocateColdId,
  coldTabFromStep,
  coldLaunchOptions,
  clearColdFields,
  coldFallbackTab,
  coldTabReady,
} from '../src/lib/cold_restore.ts'
import { planRestoreTabs, type RestoreTabInput } from '../src/lib/restore_plan.ts'

const persisted: RestoreTabInput = {
  backend_key: 'cursor',
  title: ' palm 设备排查 ',
  cwd: '/tmp/example-workspace',
  session_id: '04fd7398-8f16-4759-940c-395721823aae',
  dsh_session_id: 'session-c45c4bef',
  transport_kind: 'pty',
  title_pinned: true,
  workspace_title: 'palm-tools',
  model: 'gpt-5',
  permission_mode: 'bypass',
  avatar_id: 'gallery-3',
  endpoint_id: { kind: 'local' },
}

const options = {
  cwd: persisted.cwd,
  transportKind: 'pty' as const,
  resumeSessionId: persisted.session_id!,
  permissionMode: 'bypass' as const,
  model: 'gpt-5',
  endpointId: { kind: 'local' },
}

test('a cold tab keeps every parameter needed to resume its native thread', () => {
  const tab = coldTabFromStep(persisted, options, -7)
  assert.equal(tab.id, -7)
  assert.equal(tab.cold, true)
  assert.equal(tab.status, 'idle')
  assert.equal(tab.sessionId, persisted.session_id, 'must never fall back to a fresh sid')
  assert.equal(tab.coldLaunch.options.resumeSessionId, persisted.session_id)
  assert.equal(tab.coldLaunch.persisted.session_id, persisted.session_id)
  assert.equal(tab.dshSessionId, persisted.dsh_session_id)
  assert.equal(tab.transportKind, 'pty')
  assert.equal(tab.cwd, persisted.cwd)
  assert.equal(tab.model, 'gpt-5')
  assert.equal(tab.permissionMode, 'bypass')
  assert.equal(tab.titlePinned, true)
  assert.equal(tab.title, persisted.title)
  assert.equal(tab.avatarId, 'gallery-3')
  assert.equal(tab.workspaceTitle, 'palm-tools')
  assert.equal(tab.coldLaunch.importInView, false)
})

test('cold ids are negative and never collide with the shared runtime namespace', () => {
  const ids = Array.from({ length: 5 }, () => allocateColdId())
  assert.ok(ids.every(id => id < 0))
  assert.equal(new Set(ids).size, 5)
  assert.ok(ids.every(id => id < 2 ** 40))
})

test('coldLaunchOptions carries the same resume id plus the dsh identity', () => {
  const launch = coldTabFromStep(persisted, options, -1).coldLaunch
  assert.deepEqual(coldLaunchOptions(launch, persisted.dsh_session_id), {
    ...options,
    dshSessionId: persisted.dsh_session_id,
  })
})

test('clearColdFields swaps the placeholder id and drops cold-only fields', () => {
  const cold = coldTabFromStep(persisted, options, -3)
  const live = clearColdFields(cold, 42, { status: 'starting' } as never)
  assert.equal(live.id, 42)
  assert.equal('cold' in live, false)
  assert.equal('coldLaunch' in live, false)
  assert.equal(live.sessionId, persisted.session_id)
  assert.equal((live as { status?: string }).status, 'starting')
})

test('a periodic refresh prefers live tabs and never auto-selects a cold one', () => {
  const cold = { id: -1, cold: true }
  const live = { id: 9 }
  assert.equal(coldFallbackTab([cold, live])?.id, 9)
  assert.equal(coldFallbackTab([cold])?.id, -1)
  assert.equal(coldFallbackTab([]), undefined)
})

test('cold tabs are boot-ready without waiting for a Rust session-status', () => {
  assert.equal(coldTabReady({ cold: true, status: 'idle' }), true)
  assert.equal(coldTabReady({ status: 'busy' }), true)
  assert.equal(coldTabReady({ status: 'exited' }), true)
  assert.equal(coldTabReady({ status: 'starting' }), false)
})

test('planRestoreTabs steps convert to cold tabs without losing resume ids', () => {
  const steps = planRestoreTabs([persisted], [], {
    sanitizeModelName: raw => raw,
    localEndpoint: { kind: 'local' },
  })
  assert.equal(steps.length, 1)
  const step = steps[0]
  assert.ok(step.kind === 'spawn' || step.kind === 'import')
  if (step.kind !== 'spawn' && step.kind !== 'import') return
  const cold = coldTabFromStep(step.input, step.options, allocateColdId(), step.kind === 'import')
  assert.equal(cold.coldLaunch.options.resumeSessionId, persisted.session_id)
  assert.equal(cold.sessionId, persisted.session_id)
  assert.equal(cold.coldLaunch.importInView, step.kind === 'import')
})
