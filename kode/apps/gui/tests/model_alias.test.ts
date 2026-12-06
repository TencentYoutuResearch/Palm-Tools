import assert from 'node:assert/strict'
import test from 'node:test'

import { compactModelName } from '../src/lib/model_alias.ts'

test('compacts Cursor Grok model names to family and version', () => {
  assert.equal(compactModelName('grok-4.6'), 'Grok 4.6')
})

test('keeps unknown routed model labels within the compact chip width', () => {
  assert.equal(compactModelName('cursor-provider/deployment-model-very-long'), 'cursor-provider/d…')
})

test('compacts tclaude response model without inventing a version or context size', () => {
  assert.equal(compactModelName('deepseek/deepseek-flash'), 'DS Flash')
  assert.equal(compactModelName('deepseek/deepseek-v4.1-flash'), 'DS v4.1f')
  assert.equal(compactModelName('claude-deepseek-v4.1-flash[1m]'), 'DS v4.1f')
})

test('distinguishes antigravity gemini codename variants', () => {
  assert.equal(compactModelName('gemini-pro-orchestrator'), 'Gem Pro Orchestrator')
  assert.equal(compactModelName('gemini-flash-worker-agy'), 'Gem Flash Worker AGY')
  assert.equal(compactModelName('gemini-4-hydrogen-tiered-high'), 'Gem 4 Hydrogen Tiered-H')
  assert.equal(compactModelName('gemini-4-hydrogen-high'), 'Gem 4 Hydrogen-H')
  assert.equal(compactModelName('gemini-4-carbon-medium'), 'Gem 4 Carbon-M')
  assert.equal(compactModelName('gemini-4-carbon-low'), 'Gem 4 Carbon-L')
  assert.equal(compactModelName('gemini-2.5-flash'), 'Gem 2.5f')
  assert.equal(compactModelName('gemini-2.5-pro-preview-06-05'), 'Gem 2.5p preview-06-05')
  assert.equal(compactModelName('gemini-3.1-pro'), 'Gem 3.1p')
  assert.equal(compactModelName('gemini-4-neon-high'), 'Gem 4 Neon-H')
  assert.equal(compactModelName('gemini-4-carbon-high'), 'Gem 4 Carbon-H')
  assert.equal(compactModelName('gemini-4-hydrogen-medium'), 'Gem 4 Hydrogen-M')
})
