import test from 'node:test'
import assert from 'node:assert/strict'
import { executeNativeTool } from '../src/native-tools.js'

test('batch dispatch retains scoped execution, serialized arguments and tool-owned failures without duplicate logging', async () => {
  const agent = {}, signal = new AbortController().signal
  const result = { isError: true, content: [{ type: 'text', text: 'policy denied' }] }
  let calls = 0
  const tools = { selectExecutor() {}, async execute(input) {
    calls++
    assert.equal(input.agent, agent); assert.equal(input.signal, signal); assert.equal(input.log, undefined)
    assert.deepEqual(input.calls, [{ id: 'native:1', name: 'bash', arguments: JSON.stringify({ command: 'printf "line\\n"', run_in_background: true }) }])
    return { results: [{ callId: 'native:1', result }], additionalContexts: [], concluded: false }
  } }
  assert.equal(await executeNativeTool(tools, { callId: 'native:1', name: 'bash', arguments: { command: 'printf "line\\n"', run_in_background: true }, agent, signal }), result)
  assert.equal(calls, 1)
})

test('missing batch results fail without replaying a potentially executed tool', async () => {
  let calls = 0
  const tools = { selectExecutor() {}, async execute() { calls++; return { results: [] } } }
  await assert.rejects(executeNativeTool(tools, { callId: 'native:1', name: 'bash', arguments: {} }), /no result/)
  assert.equal(calls, 1)
})

test('registry-root hosts capture the scoped tool definition and dispatch the same step', async t => {
  const pipeline = await import('@deepseek-ai/dsh-tools/pipeline')
  if (!pipeline.ToolStep) return t.skip('requires the registry-root tools API')
  const { captureNativeTools } = await import('../src/native-tools.js')
  const definition = { name: 'status', description: 'Read status', parameters: { type: 'object' }, deferLoading: true, execute() {} }
  const agent = {}
  const tools = {
    getAll(scope) { assert.equal(scope, agent); return [definition] },
    async execute(batch) {
      assert.equal(batch.agent, agent)
      assert.equal(batch.toolStep.declares(definition), true)
      assert.equal(batch.toolStep.declares({ ...definition }), false)
      assert.deepEqual(batch.calls, [{ id: 'call-1', name: 'status', arguments: '{}' }])
      return { results: [{ callId: 'call-1', result: { isError: false } }] }
    },
  }
  const { schemas, step } = await captureNativeTools(tools, agent)
  assert.deepEqual(schemas, [{ name: 'status', description: 'Read status', parameters: { type: 'object' }, deferLoading: true }])
  assert.notEqual(schemas[0].parameters, definition.parameters)
  agent.nativeToolStep = step
  assert.deepEqual(await executeNativeTool(tools, { agent, name: 'status', callId: 'call-1', arguments: {} }), { isError: false })
})
