import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { parse } from 'svelte/compiler'

import {
  advanceInlineDeleteConfirm,
  cancelInlineDeleteConfirm,
  reconcileInlineDeleteConfirm,
} from '../src/lib/backend_delete_confirm.ts'

const settingsPanelSource = readFileSync(
  new URL('../src/lib/SettingsPanel.svelte', import.meta.url),
  'utf8',
)
const screenshotEditorSource = readFileSync(
  new URL('../src/lib/ScreenshotEditor.svelte', import.meta.url),
  'utf8',
)

const INTERACTIVE_TAGS = new Set(['button', 'a', 'input', 'select', 'textarea'])
const INTERACTIVE_ROLES = new Set(['button', 'link', 'switch', 'checkbox', 'radio', 'menuitem', 'tab'])

type AstNode = {
  type?: string
  name?: string
  attributes?: Array<{
    type?: string
    name?: string
    value?: unknown
  }>
  fragment?: { nodes?: AstNode[] }
  body?: { nodes?: AstNode[] }
  consequent?: { nodes?: AstNode[] }
  alternate?: { nodes?: AstNode[] }
  children?: AstNode[]
}

function getStaticAttr(node: AstNode, attrName: string): string | null {
  for (const attr of node.attributes ?? []) {
    if (attr.type !== 'Attribute' || attr.name !== attrName) continue
    if (Array.isArray(attr.value)) {
      const parts = attr.value
        .map((chunk: { type?: string; data?: string; raw?: string }) =>
          chunk.type === 'Text' ? (chunk.data ?? chunk.raw ?? '') : '',
        )
        .join('')
      return parts
    }
    if (attr.value && typeof attr.value === 'object' && 'data' in attr.value) {
      return String((attr.value as { data: unknown }).data)
    }
  }
  return null
}

function isInteractiveElement(node: AstNode): boolean {
  if (node.type !== 'RegularElement' || !node.name) return false
  if (INTERACTIVE_TAGS.has(node.name)) return true
  const role = getStaticAttr(node, 'role')
  if (role && INTERACTIVE_ROLES.has(role)) return true
  return false
}

function childNodesOf(node: AstNode): AstNode[] {
  const out: AstNode[] = []
  if (node.fragment?.nodes) out.push(...node.fragment.nodes)
  if (node.body?.nodes) out.push(...node.body.nodes)
  if (node.consequent?.nodes) out.push(...node.consequent.nodes)
  if (node.alternate?.nodes) out.push(...node.alternate.nodes)
  if (node.children) out.push(...node.children)
  return out
}

function findNestedInteractiveElements(source: string): Array<{ ancestor: string; descendant: string }> {
  const ast = parse(source, { modern: true }) as unknown as AstNode
  const violations: Array<{ ancestor: string; descendant: string }> = []

  function describe(node: AstNode): string {
    const role = getStaticAttr(node, 'role')
    const cls = getStaticAttr(node, 'class')
    return `<${node.name}${cls ? ` class="${cls}"` : ''}${role ? ` role="${role}"` : ''}>`
  }

  function walk(node: AstNode, interactiveAncestor: string | null) {
    const interactive = isInteractiveElement(node)
    if (interactive && interactiveAncestor) {
      violations.push({ ancestor: interactiveAncestor, descendant: describe(node) })
    }
    const nextAncestor = interactive ? describe(node) : interactiveAncestor
    for (const child of childNodesOf(node)) {
      walk(child, nextAncestor)
    }
  }

  walk(ast, null)
  return violations
}

function findElementsByClass(source: string, className: string): AstNode[] {
  const ast = parse(source, { modern: true }) as unknown as AstNode
  const matches: AstNode[] = []

  function walk(node: AstNode) {
    if (node.type === 'RegularElement') {
      const cls = getStaticAttr(node, 'class') ?? ''
      if (cls.split(/\s+/).includes(className)) {
        matches.push(node)
      }
    }
    for (const child of childNodesOf(node)) {
      walk(child)
    }
  }

  walk(ast)
  return matches
}

test('inline delete confirmation state machine requires two clicks on the same backend key', () => {
  let state: string | null = null

  // First click arms deletion without executing it
  const first = advanceInlineDeleteConfirm(state, 'custom-cli')
  assert.deepEqual(first, { kind: 'arm', next: 'custom-cli' })
  state = first.next
  assert.equal(state, 'custom-cli')

  // Second click on the same key confirms and resets state
  const second = advanceInlineDeleteConfirm(state, 'custom-cli')
  assert.deepEqual(second, { kind: 'confirm', key: 'custom-cli', next: null })
  state = second.next
  assert.equal(state, null)
})

test('inline delete confirmation resets when switching to another entry or cancelling', () => {
  let state: string | null = null

  state = advanceInlineDeleteConfirm(state, 'backend-a').next
  assert.equal(state, 'backend-a')

  // Clicking delete on a different backend switches the armed target instead of deleting
  const switched = advanceInlineDeleteConfirm(state, 'backend-b')
  assert.deepEqual(switched, { kind: 'arm', next: 'backend-b' })
  state = switched.next
  assert.equal(state, 'backend-b')

  // Cancelling clears armed state
  state = cancelInlineDeleteConfirm()
  assert.equal(state, null)

  // After cancelling, clicking backend-b again must re-arm rather than delete immediately
  const rearmed = advanceInlineDeleteConfirm(state, 'backend-b')
  assert.deepEqual(rearmed, { kind: 'arm', next: 'backend-b' })
})

test('inline delete confirmation reconciles stale keys after backend list refresh', () => {
  assert.equal(reconcileInlineDeleteConfirm(null, ['a', 'b']), null)
  assert.equal(reconcileInlineDeleteConfirm('a', ['a', 'b']), 'a')
  assert.equal(reconcileInlineDeleteConfirm('removed', ['a', 'b']), null)
})

test('SettingsPanel removes native confirm() and wires inline two-click backend deletion', () => {
  // Strip comments before checking for native confirm( calls
  const withoutComments = settingsPanelSource
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
  assert.doesNotMatch(
    withoutComments,
    /\b(?:window\.)?confirm\s*\(/,
    'SettingsPanel must never call native browser confirm() (no-op in Tauri WKWebView)',
  )

  assert.match(settingsPanelSource, /let confirmDeleteKey:\s*string \| null = \$state\(null\)/)
  assert.match(settingsPanelSource, /advanceInlineDeleteConfirm\(confirmDeleteKey,\s*key\)/)
  assert.match(settingsPanelSource, /if \(step\.kind === 'arm'\)/)
  assert.match(settingsPanelSource, /await backendAdminIpc\.delete\(step\.key\)/)
  assert.match(settingsPanelSource, /\{#if confirmDeleteKey === b\.key\}/)
  assert.match(settingsPanelSource, /onclick=\{cancelDeleteBackend\}/)
  assert.match(settingsPanelSource, /else if \(confirmDeleteKey\) cancelDeleteBackend\(\)/)
  assert.deepEqual(
    findNestedInteractiveElements(settingsPanelSource),
    [],
    'SettingsPanel should not nest interactive elements',
  )
})

test('ScreenshotEditor has no nested interactive elements and keeps selection body and handles as siblings', () => {
  const violations = findNestedInteractiveElements(screenshotEditorSource)
  assert.deepEqual(
    violations,
    [],
    `ScreenshotEditor must not nest interactive descendants inside <button> or [role="button"]: ${JSON.stringify(violations)}`,
  )

  const selections = findElementsByClass(screenshotEditorSource, 'selection')
  assert.equal(selections.length, 1, 'expected exactly one .selection container')
  const selection = selections[0]
  assert.notEqual(
    getStaticAttr(selection, 'role'),
    'button',
    '.selection container must not have role="button"',
  )
  assert.equal(
    getStaticAttr(selection, 'role'),
    'group',
    '.selection container should be a non-interactive group',
  )
  assert.equal(
    getStaticAttr(selection, 'tabindex'),
    null,
    '.selection container should not be focusable directly',
  )

  const selectionChildren = childNodesOf(selection)
  const moveButtons = selectionChildren.filter(
    (n) => n.type === 'RegularElement' && n.name === 'button' && (getStaticAttr(n, 'class') ?? '').includes('selection-body'),
  )
  assert.equal(moveButtons.length, 1, 'drag selection body must be a direct <button class="selection-body"> child of .selection')

  const eachBlocks = selectionChildren.filter((n) => n.type === 'EachBlock')
  assert.equal(eachBlocks.length, 1, 'handles {#each} block must be a sibling of .selection-body under .selection')

  const handleButtons = childNodesOf(eachBlocks[0]).filter(
    (n) => n.type === 'RegularElement' && n.name === 'button' && (getStaticAttr(n, 'class') ?? '').includes('handle'),
  )
  assert.equal(handleButtons.length, 1, 'each handle must be rendered as a sibling <button class="handle">')

  // Verify pointer drag and resize handlers remain intact
  assert.match(screenshotEditorSource, /beginDrag\(event,\s*'move'\)/)
  assert.match(screenshotEditorSource, /beginDrag\(event,\s*handle\)/)
  assert.match(screenshotEditorSource, /nudge\(event,\s*'move'\)/)
  assert.match(screenshotEditorSource, /nudge\(event,\s*handle\)/)
})
