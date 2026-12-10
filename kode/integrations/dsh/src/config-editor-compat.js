/**
 * Compatibility shim for DSH 0.2.3-alpha.4 ConfigEditor when a later bundle
 * replaces an earlier bundle's entry by inserting the same `id` (e.g. `@kode/dsh-chat`
 * replacing `@deepseek-ai/dsh-client-ui-chat` under `id: "ui-chat"`).
 *
 * `applyPatches` and Cordis Loader resolve duplicate ids as last-wins, while
 * ConfigEditor 0.2.3-alpha.4 uses `.find()` / first-wins when computing inherited
 * config and validating commits, causing writes to replaced entries (such as
 * Desktop onboarding saving `ui-chat`) to fail with a false home-patch error.
 */
import { isDeepStrictEqual } from 'node:util'

const installed = Symbol.for('kode.config-editor-compat.v1')

function collectInsertIds(rows, counts) {
  if (!Array.isArray(rows)) return
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    if (typeof row.id === 'string' && row.id) counts.set(row.id, (counts.get(row.id) ?? 0) + 1)
    if (row.group && Array.isArray(row.config)) collectInsertIds(row.config, counts)
  }
}

export function duplicatedInsertIds(patches) {
  const counts = new Map()
  if (!Array.isArray(patches)) return new Set()
  for (const patch of patches) {
    if (patch && typeof patch === 'object' && Array.isArray(patch.insert)) {
      collectInsertIds(patch.insert, counts)
    }
  }
  const duplicated = new Set()
  for (const [id, count] of counts) if (count > 1) duplicated.add(id)
  return duplicated
}

function stripInsertRowsById(rows, targetId, keepRef) {
  if (!Array.isArray(rows)) return rows
  const out = []
  for (const row of rows) {
    if (!row || typeof row !== 'object') { out.push(row); continue }
    if (row.id === targetId && row !== keepRef) continue
    if (row.group && Array.isArray(row.config)) {
      out.push({ ...row, config: stripInsertRowsById(row.config, targetId, keepRef) })
    } else {
      out.push(row)
    }
  }
  return out
}

function findLastInsertRef(layers, targetId) {
  let count = 0
  let last = null
  const walk = (rows, layerIndex, patchIndex) => {
    if (!Array.isArray(rows)) return
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue
      if (row.id === targetId) {
        count += 1
        last = { row, layerIndex, patchIndex }
      }
      if (row.group && Array.isArray(row.config)) walk(row.config, layerIndex, patchIndex)
    }
  }
  for (let layerIndex = 0; layerIndex < layers.length; layerIndex += 1) {
    const patches = layers[layerIndex]?.patches
    if (!Array.isArray(patches)) continue
    for (let patchIndex = 0; patchIndex < patches.length; patchIndex += 1) {
      const patch = patches[patchIndex]
      if (patch && typeof patch === 'object' && Array.isArray(patch.insert)) {
        walk(patch.insert, layerIndex, patchIndex)
      }
    }
  }
  return { count, last }
}

export function deduplicateLoadedLayers(loaded, targetId) {
  if (!loaded || !Array.isArray(loaded.layers) || !targetId) return loaded
  const { count, last } = findLastInsertRef(loaded.layers, targetId)
  if (count <= 1 || !last) return loaded
  const layers = loaded.layers.map((layer, layerIndex) => {
    if (!layer || !Array.isArray(layer.patches)) return layer
    const patches = []
    for (let patchIndex = 0; patchIndex < layer.patches.length; patchIndex += 1) {
      const patch = layer.patches[patchIndex]
      if (!patch || typeof patch !== 'object') { patches.push(patch); continue }
      const beforeLast = layerIndex < last.layerIndex || (layerIndex === last.layerIndex && patchIndex < last.patchIndex)
      if (Array.isArray(patch.insert)) {
        const nextInsert = stripInsertRowsById(patch.insert, targetId, last.row)
        if (nextInsert.length > 0) patches.push({ ...patch, insert: nextInsert })
        continue
      }
      if (beforeLast && patch.id === targetId) continue
      patches.push(patch)
    }
    return { ...layer, patches }
  })
  return { ...loaded, layers }
}

function getMethod(target, key) {
  for (let owner = target; owner; owner = Object.getPrototypeOf(owner)) {
    const descriptor = Object.getOwnPropertyDescriptor(owner, key)
    if (descriptor) return typeof descriptor.value === 'function' ? descriptor.value : undefined
  }
  return undefined
}

export function installConfigEditorCompat(editor) {
  if (!editor || editor[installed]) return () => {}
  const originalInherited = getMethod(editor, 'inherited')
  const originalConfiguration = getMethod(editor, 'configuration')
  const originalCommit = getMethod(editor, 'commit')
  const originalReconcile = getMethod(editor, 'reconcile')
  if (!originalInherited || !originalConfiguration || !originalCommit || !originalReconcile) return () => {}

  const ownBefore = new Map()
  for (const key of ['inherited', 'configuration', 'commit']) {
    ownBefore.set(key, Object.getOwnPropertyDescriptor(editor, key))
  }

  editor.inherited = function (entry, loaded) {
    const id = entry?.options?.id
    const nextLoaded = id ? deduplicateLoadedLayers(loaded, id) : loaded
    return originalInherited.call(this, entry, nextLoaded)
  }

  editor.configuration = function () {
    const items = originalConfiguration.call(this)
    if (!Array.isArray(items)) return items
    return items.map(item => {
      const name = item?.entry?.options?.name
      const liveConfig = item?.entry?.options?.config
      if (
        typeof name === 'string' && name.startsWith('@kode/')
        && item.override && Object.keys(item.override).length === 0
        && item.inherited && Object.keys(item.inherited).length === 0
        && liveConfig && typeof liveConfig === 'object' && Object.keys(liveConfig).length > 0
      ) {
        return { ...item, inherited: structuredClone(liveConfig) }
      }
      return item
    })
  }

  editor.commit = async function (beforePatches, expected, rewrite) {
    if (!(expected instanceof Map) || expected.size === 0) {
      return originalCommit.call(this, beforePatches, expected, rewrite)
    }
    const duplicated = duplicatedInsertIds(beforePatches)
    const shadowed = new Map()
    const filtered = new Map()
    for (const [id, config] of expected) {
      if (duplicated.has(id)) shadowed.set(id, config)
      else filtered.set(id, config)
    }
    if (shadowed.size === 0) {
      return originalCommit.call(this, beforePatches, expected, rewrite)
    }

    const ownReconcileBefore = Object.getOwnPropertyDescriptor(this, 'reconcile')
    let restored = false
    const restoreReconcile = () => {
      if (restored) return
      restored = true
      if (ownReconcileBefore) Object.defineProperty(this, 'reconcile', ownReconcileBefore)
      else delete this.reconcile
    }
    const allRequired = [...expected.keys()]
    this.reconcile = async function (patches, requiredIds = []) {
      restoreReconcile()
      const merged = [...new Set([...requiredIds, ...allRequired])]
      await originalReconcile.call(this, patches, merged)
      const activeEntries = typeof this.entries === 'function' ? this.entries() : []
      for (const [id, expectedConfig] of shadowed) {
        const live = activeEntries.find(row => row?.options?.id === id)
        if (!live || !isDeepStrictEqual(live.options?.config ?? {}, expectedConfig)) {
          throw new Error(`Configuration for "${id}" is overridden by a home patch or command-line overlay`)
        }
      }
    }
    try {
      return await originalCommit.call(this, beforePatches, filtered, rewrite)
    } finally {
      restoreReconcile()
    }
  }

  editor[installed] = true
  return () => {
    if (!editor[installed]) return
    for (const [key, descriptor] of ownBefore) {
      if (descriptor) Object.defineProperty(editor, key, descriptor)
      else delete editor[key]
    }
    delete editor[installed]
  }
}
