import { performance } from 'node:perf_hooks'

export function explore(model, mutation) {
  const start = performance.now()
  const queue = [{ state: model.initial, depth: 0, parent: null, action: 'Init' }]
  const visited = new Set([JSON.stringify(model.initial)])
  const violations = new Map()
  let transitions = 0
  let maxDepth = 0
  function check(entry) {
    for (const [name, holds] of Object.entries(model.invariants)) {
      if (holds(entry.state, entry.parent?.state, entry.action) || violations.has(name)) continue
      const trace = []
      for (let step = entry; step; step = step.parent) {
        trace.push({ action: step.action, state: step.state })
      }
      violations.set(name, { invariant: name, trace: trace.reverse() })
    }
  }
  check(queue[0])
  for (const entry of queue) {
    maxDepth = entry.depth
    for (const [action, changes] of model.next(entry.state, mutation)) {
      transitions++
      const state = { ...entry.state, ...changes }
      const child = { state, depth: entry.depth + 1, parent: entry, action }
      check(child)
      const key = JSON.stringify(state)
      if (visited.has(key)) continue
      visited.add(key)
      queue.push(child)
    }
  }
  return {
    states_explored: visited.size, transitions_explored: transitions, max_depth: maxDepth,
    invariants_checked: Object.keys(model.invariants), violations: [...violations.values()],
    elapsed_ms: Math.round((performance.now() - start) * 100) / 100,
  }
}

export function replay(model, actions) {
  let state = model.initial
  return [{ action: 'Init', state }, ...actions.map(action => {
    const edge = [...model.next(state)].find(([name]) => action === name)
    if (!edge) throw new Error(`Disabled action: ${action}`)
    state = { ...state, ...edge[1] }
    return { action, state }
  })]
}
