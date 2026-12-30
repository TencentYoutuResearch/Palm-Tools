import test from 'node:test'
import assert from 'node:assert/strict'
import { askAcpForm } from '../src/acp-questions.js'
import { questionSchema } from '../src/runtime-interactions.js'
test('ACP forms preserve enum choices, multiple choices, typed values and Claude custom-answer companions', async () => {
  const request = { mode: 'form', message: 'Choose settings', requestedSchema: { type: 'object', required: ['count', 'enabled'], properties: {
    question_0: { type: 'string', oneOf: [{ const: 'one', title: 'First' }, { const: 'two', title: 'Second' }] }, question_0_custom: { type: 'string' },
    many: { type: 'array', items: { anyOf: [{ const: 'a' }, { const: 'b' }] } }, count: { type: 'integer', minimum: 1 }, enabled: { type: 'boolean' },
  } } }
  const result = await askAcpForm(request, async questions => {
    assert.equal(questions.questions.length, 4)
    assert.equal(questions.questions.find(q => q.id === 'many').multiSelect, true)
    return { answers: { question_0: { answers: ['First', 'additional note'], selected: ['First'], custom: 'additional note' }, many: { answers: ['a', 'b'] }, count: { answers: ['2'] }, enabled: { answers: ['true'] } } }
  })
  assert.equal(result.action, 'accept')
  assert.deepEqual({ ...result.content }, { question_0: 'one', question_0_custom: 'additional note', many: ['a', 'b'], count: 2, enabled: true })
})
test('Antigravity _other companion folds into one question and accepts both preset and custom answers', async () => {
  const request = {
    mode: 'form',
    message: 'Please answer the following question(s):',
    requestedSchema: {
      type: 'object',
      properties: {
        q1: { type: 'string', description: 'Which branch should we target?', enum: ['(Recommended) main', 'develop'] },
        q1_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Which branch should we target?' },
      },
    },
  }
  const preset = await askAcpForm(request, async ({ questions }) => {
    assert.deepEqual(questions.map(q => q.id), ['q1'])
    assert.deepEqual(questionSchema(questions).required, ['q1'])
    return { answers: { q1: { answers: ['(Recommended) main'] } } }
  })
  assert.equal(preset.action, 'accept')
  assert.deepEqual({ ...preset.content }, { q1: '(Recommended) main' })

  const custom = await askAcpForm(request, async ({ questions }) => {
    assert.equal(questions.length, 1)
    return { answers: { q1: { answers: ['release/1.2'], selected: [], custom: 'release/1.2' } } }
  })
  assert.equal(custom.action, 'accept')
  assert.deepEqual({ ...custom.content }, { q1_other: 'release/1.2' })
})
test('multi-question Antigravity q1/q1_other + q2/q2_other form displays only two questions', async () => {
  const request = {
    mode: 'form',
    message: 'Answer all questions',
    requestedSchema: {
      type: 'object',
      properties: {
        q1: { type: 'string', description: 'Environment?', enum: ['staging', 'prod'] },
        q1_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Environment?' },
        q2: { type: 'string', description: 'Region?', enum: ['us-east', 'eu-west'] },
        q2_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Region?' },
      },
    },
  }
  const result = await askAcpForm(request, async ({ questions }) => {
    assert.deepEqual(questions.map(q => q.id), ['q1', 'q2'])
    return { answers: { q1: { answers: ['staging'] }, q2: { answers: ['ap-east-1'] } } }
  })
  assert.equal(result.action, 'accept')
  assert.deepEqual({ ...result.content }, { q1: 'staging', q2_other: 'ap-east-1' })
})
test('companion folding skips non-option hosts, required or enum-bearing _other fields, and duplicate companions', async () => {
  const hostWithoutOptions = {
    mode: 'form',
    message: 'Text fields',
    requestedSchema: { type: 'object', properties: { foo: { type: 'string' }, foo_other: { type: 'string' } } },
  }
  await askAcpForm(hostWithoutOptions, async ({ questions }) => {
    assert.deepEqual(questions.map(q => q.id), ['foo', 'foo_other'])
    return null
  })

  const requiredCompanion = {
    mode: 'form',
    message: 'Required other field',
    requestedSchema: {
      type: 'object',
      required: ['foo_other'],
      properties: { foo: { type: 'string', enum: ['a', 'b'] }, foo_other: { type: 'string' } },
    },
  }
  const requiredResult = await askAcpForm(requiredCompanion, async ({ questions }) => {
    assert.deepEqual(questions.map(q => q.id), ['foo', 'foo_other'])
    return { answers: { foo: { answers: ['a'] }, foo_other: { answers: ['explicit'] } } }
  })
  assert.equal(requiredResult.action, 'accept')
  assert.deepEqual({ ...requiredResult.content }, { foo: 'a', foo_other: 'explicit' })

  const enumCompanion = {
    mode: 'form',
    message: 'Enum other field',
    requestedSchema: {
      type: 'object',
      properties: { foo: { type: 'string', enum: ['a', 'b'] }, foo_other: { type: 'string', enum: ['x', 'y'] } },
    },
  }
  await askAcpForm(enumCompanion, async ({ questions }) => {
    assert.deepEqual(questions.map(q => q.id), ['foo', 'foo_other'])
    return null
  })

  const duplicateCompanion = {
    mode: 'form',
    message: 'Duplicate companion',
    requestedSchema: {
      type: 'object',
      properties: {
        foo: { type: 'string', enum: ['a', 'b'] },
        foo_custom: { type: 'string' },
        foo_other: { type: 'string' },
      },
    },
  }
  const duplicateResult = await askAcpForm(duplicateCompanion, async ({ questions }) => {
    assert.deepEqual(questions.map(q => q.id), ['foo', 'foo_other'])
    return { answers: { foo: { answers: ['custom-only'] }, foo_other: { answers: ['standalone'] } } }
  })
  assert.equal(duplicateResult.action, 'accept')
  assert.deepEqual({ ...duplicateResult.content }, { foo_custom: 'custom-only', foo_other: 'standalone' })
})
test('multi-select question with custom-only answer omits empty array so minItems does not reject it', async () => {
  const request = {
    mode: 'form',
    message: 'Pick modules',
    requestedSchema: {
      type: 'object',
      properties: {
        q1: { type: 'array', minItems: 1, items: { type: 'string', enum: ['auth', 'billing'] } },
        q1_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Pick modules' },
      },
    },
  }
  const customOnly = await askAcpForm(request, async ({ questions }) => {
    assert.deepEqual(questions.map(q => q.id), ['q1'])
    assert.equal(questions[0].multiSelect, true)
    return { answers: { q1: { answers: ['analytics'], selected: [], custom: 'analytics' } } }
  })
  assert.equal(customOnly.action, 'accept')
  assert.equal(Object.hasOwn(customOnly.content, 'q1'), false)
  assert.deepEqual({ ...customOnly.content }, { q1_other: 'analytics' })

  const mixed = await askAcpForm(request, async () => ({
    answers: { q1: { answers: ['auth', 'analytics'], selected: ['auth'], custom: 'analytics' } },
  }))
  assert.equal(mixed.action, 'accept')
  assert.deepEqual({ ...mixed.content }, { q1: ['auth'], q1_other: 'analytics' })
})
test('invalid form answers and unsupported URL elicitation never become accepted input', async () => {
  const request = { mode: 'form', message: 'Count', requestedSchema: { type: 'object', properties: { count: { type: 'integer', minimum: 1 } }, required: ['count'] } }
  assert.equal((await askAcpForm(request, async () => ({ answers: { count: { answers: ['invalid'] } } }))).action, 'cancel')
  assert.equal((await askAcpForm({ mode: 'url' }, async () => { throw new Error('must not open a URL') })).action, 'cancel')
})
