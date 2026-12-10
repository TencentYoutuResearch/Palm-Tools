import assert from 'node:assert/strict'
import test from 'node:test'
import type { ModelDiscoveryResult, WorkerSessionDto } from '../src/lib/ipc.ts'
import {
  CUSTOM_MODEL_VALUE,
  isAbsoluteWorkerPath,
  monitorModelChoices,
  monitorRecentDirectories,
  normalizeWorkerPath,
  workerPathBasename,
} from '../src/lib/monitor_new_session.ts'

function discovery(
  models: ModelDiscoveryResult['models'],
  customAllowed = true,
): ModelDiscoveryResult {
  return {
    backend: 'tcodex',
    source: 'test',
    custom_allowed: customAllowed,
    models,
  }
}

function session(id: number, cwd: string | null): WorkerSessionDto {
  return { id, title: `session ${id}`, backend_key: 'tcodex', cwd }
}

test('monitor model choices follow discovery order with one default and custom row', () => {
  const choices = monitorModelChoices(
    discovery([
      { id: 'gpt-5.2-codex', label: 'GPT-5.2 Codex', is_default: true },
      { id: 'gpt-5.2-codex', label: 'duplicate', is_default: false },
      { id: 'gpt-5.2', label: '', is_default: false },
      { id: CUSTOM_MODEL_VALUE, label: 'reserved', is_default: false },
    ]),
    false,
  )
  assert.deepEqual(
    choices.map((choice) => [choice.kind, choice.value, choice.label]),
    [
      ['default', '', ''],
      ['model', 'gpt-5.2-codex', 'GPT-5.2 Codex'],
      ['model', 'gpt-5.2', 'gpt-5.2'],
      ['custom', CUSTOM_MODEL_VALUE, ''],
    ],
  )
})

test('monitor model choices hide custom discovery while loading or disallowed', () => {
  assert.equal(
    monitorModelChoices(discovery([]), true).some((choice) => choice.kind === 'custom'),
    false,
  )
  assert.equal(
    monitorModelChoices(discovery([], false), false).some((choice) => choice.kind === 'custom'),
    false,
  )
  assert.equal(
    monitorModelChoices(discovery([]), false).some((choice) => choice.kind === 'custom'),
    true,
  )
})

test('worker paths accept POSIX, Windows drive and UNC roots', () => {
  for (const path of [
    '/workspace/kode',
    'D:\\work\\kode',
    'd:/work/kode',
    '\\\\server\\share',
    '\\\\?\\C:\\work\\kode',
    '\\\\?\\UNC\\server\\share',
  ]) {
    assert.equal(isAbsoluteWorkerPath(path), true, path)
  }
  for (const path of ['relative/path', 'C:relative', '\\\\server']) {
    assert.equal(isAbsoluteWorkerPath(path), false, path)
  }
})

test('Windows verbatim paths are normalized for display and submission', () => {
  assert.equal(normalizeWorkerPath('\\\\?\\C:\\work\\kode'), 'C:\\work\\kode')
  assert.equal(normalizeWorkerPath('\\\\?\\UNC\\server\\share\\kode'), '\\\\server\\share\\kode')
  assert.equal(normalizeWorkerPath('  D:\\work  '), 'D:\\work')
  assert.equal(normalizeWorkerPath('"C:\\Program Files\\kode"'), 'C:\\Program Files\\kode')
})

test('worker basename handles both path separators', () => {
  assert.equal(workerPathBasename('/data/work/kode/'), 'kode')
  assert.equal(workerPathBasename('D:\\work\\kode\\'), 'kode')
  assert.equal(workerPathBasename('D:\\'), 'D:\\')
  assert.equal(workerPathBasename('/'), '/')
})

test('recent directories keep first Worker session order without duplicates', () => {
  assert.deepEqual(
    monitorRecentDirectories([
      session(1, '/data/b'),
      session(2, '/data/a'),
      session(3, '/data/b'),
      session(4, ''),
      session(5, null),
      session(6, '\\\\?\\D:\\work\\c'),
    ]),
    ['/data/b', '/data/a', 'D:\\work\\c'],
  )
  assert.deepEqual(
    monitorRecentDirectories(
      [session(1, '/one'), session(2, '/two'), session(3, '/three')],
      2,
    ),
    ['/one', '/two'],
  )
})
