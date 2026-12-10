import test from 'node:test'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { deduplicateLoadedLayers, duplicatedInsertIds, installConfigEditorCompat } from '../src/config-editor-compat.js'

function createFakeEditor({ rows, applyOverride = null }) {
  const state = {
    rows: structuredClone(rows),
    writtenDoc: null,
    reconcileCalls: [],
  }
  class FakeConfigEditor {
    entries() {
      return state.rows.map(row => ({ options: row }))
    }
    configuration() {
      return this.entries().map(entry => ({
        entry,
        inherited: entry.options.id === 'ui-chat' ? {} : structuredClone(entry.options.config ?? {}),
        override: {},
        inserted: false,
      }))
    }
    inherited(entry, loaded) {
      // Simulate DSH 0.2.3-alpha.4's first-wins `.find()` bug on composed rows.
      const flat = loaded.layers.flatMap(layer => layer.patches.flatMap(p => p.insert ?? []))
      const first = flat.find(row => row.id === entry.options.id)
      return structuredClone(first?.config ?? {})
    }
    async reconcile(patches, requiredIds = []) {
      state.reconcileCalls.push({ patches, requiredIds })
      const lastChat = patches.filter(p => !p.insert && p.id === 'ui-chat').at(-1)
      if (lastChat) {
        const target = state.rows.find(r => r.id === 'ui-chat')
        if (target) target.config = structuredClone(applyOverride ? applyOverride(lastChat.config) : lastChat.config)
      }
    }
    async commit(beforePatches, expected, rewrite) {
      const nextPatches = structuredClone(beforePatches)
      rewrite?.(nextPatches)
      // Simulate DSH 0.2.3-alpha.4's first-wins validation against duplicate `ui-chat`.
      const flat = nextPatches.flatMap(p => p.insert ?? [])
      for (const [id, config] of expected) {
        const first = flat.find(row => row.id === id)
        if (!isDeepStrictEqual(first?.config ?? {}, config)) {
          throw new Error(`Configuration for "${id}" is overridden by a home patch or command-line overlay`)
        }
      }
      const prevDoc = state.writtenDoc
      state.writtenDoc = structuredClone(nextPatches)
      try {
        await this.reconcile(nextPatches, [...expected.keys()])
      } catch (error) {
        state.writtenDoc = prevDoc
        await this.reconcile(beforePatches)
        throw error
      }
    }
  }
  return { editor: new FakeConfigEditor(), state }
}

test('duplicatedInsertIds detects ids inserted across multiple layers', () => {
  const patches = [
    { insert: [{ id: 'ui-chat', name: '@deepseek-ai/dsh-client-ui-chat' }, { id: 'ui-settings', name: 's' }] },
    { insert: [{ id: 'ui-chat', name: '@kode/dsh-chat', config: { transcriptView: 'standard' } }] },
  ]
  assert.deepEqual([...duplicatedInsertIds(patches)], ['ui-chat'])
})

test('deduplicateLoadedLayers keeps only the final replacement insert row and later overrides', () => {
  const loaded = {
    layers: [
      { patches: [{ insert: [{ id: 'ui-chat', name: '@deepseek-ai/dsh-client-ui-chat' }] }, { id: 'ui-chat', config: { transcriptView: 'detailed' } }] },
      { patches: [{ insert: [{ id: 'ui-chat', name: '@kode/dsh-chat', config: { transcriptView: 'standard', collapseTiming: 'completion' } }] }] },
    ],
    patches: [],
  }
  const deduped = deduplicateLoadedLayers(loaded, 'ui-chat')
  assert.deepEqual(deduped.layers[0].patches, [])
  assert.equal(deduped.layers[1].patches[0].insert.length, 1)
  assert.equal(deduped.layers[1].patches[0].insert[0].name, '@kode/dsh-chat')
})

test('installConfigEditorCompat fixes inherited, configuration, and commit for replaced ui-chat', async () => {
  const beforePatches = [
    { insert: [{ id: 'ui-chat', name: '@deepseek-ai/dsh-client-ui-chat' }] },
    { insert: [{ id: 'ui-chat', name: '@kode/dsh-chat', config: { transcriptView: 'standard', collapseTiming: 'completion' } }] },
  ]
  const { editor, state } = createFakeEditor({
    rows: [{ id: 'ui-chat', name: '@kode/dsh-chat', config: { transcriptView: 'standard', collapseTiming: 'completion' } }],
  })
  const dispose = installConfigEditorCompat(editor)
  try {
    const inherited = editor.inherited({ options: { id: 'ui-chat', name: '@kode/dsh-chat' } }, {
      layers: [{ patches: [beforePatches[0]] }, { patches: [beforePatches[1]] }],
      patches: [],
    })
    assert.deepEqual(inherited, { transcriptView: 'standard', collapseTiming: 'completion' })

    const configItems = editor.configuration()
    assert.deepEqual(configItems[0].inherited, { transcriptView: 'standard', collapseTiming: 'completion' })

    const nextConfig = { transcriptView: 'standard', collapseTiming: 'completion', performanceUsage: 'detailed' }
    await editor.commit(beforePatches, new Map([['ui-chat', nextConfig]]), patches => {
      patches.push({ id: 'ui-chat', name: '@kode/dsh-chat', config: nextConfig })
    })
    assert.deepEqual(state.rows[0].config, nextConfig)
    assert.deepEqual(state.reconcileCalls.at(-1).requiredIds, ['ui-chat'])
  } finally {
    dispose()
  }
  // Restoring removes own overrides cleanly.
  assert.equal(Object.hasOwn(editor, 'commit'), false)
  assert.equal(Object.hasOwn(editor, 'inherited'), false)
  assert.equal(Object.hasOwn(editor, 'configuration'), false)
})

test('installConfigEditorCompat still rejects and rolls back when a genuine higher layer overrides ui-chat', async () => {
  const beforePatches = [
    { insert: [{ id: 'ui-chat', name: '@deepseek-ai/dsh-client-ui-chat' }] },
    { insert: [{ id: 'ui-chat', name: '@kode/dsh-chat', config: { transcriptView: 'standard' } }] },
  ]
  const { editor, state } = createFakeEditor({
    rows: [{ id: 'ui-chat', name: '@kode/dsh-chat', config: { transcriptView: 'standard' } }],
    applyOverride: () => ({ transcriptView: 'verbose' }),
  })
  const dispose = installConfigEditorCompat(editor)
  try {
    const nextConfig = { transcriptView: 'compact', performanceUsage: 'detailed' }
    await assert.rejects(
      () => editor.commit(beforePatches, new Map([['ui-chat', nextConfig]]), patches => {
        patches.push({ id: 'ui-chat', name: '@kode/dsh-chat', config: nextConfig })
      }),
      /overridden by a home patch or command-line overlay/,
    )
    // Original commit rollback restored writtenDoc to null and ran rollback reconcile.
    assert.equal(state.writtenDoc, null)
    assert.equal(state.reconcileCalls.length, 2)
  } finally {
    dispose()
  }
})
