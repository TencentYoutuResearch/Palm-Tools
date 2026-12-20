const roles = ['helper', 'subtask', 'watch']
const scopes = ['registered', 'dismissed', 'temp', 'unregistered', 'bot_demo']
const depthCap = 2
const fanOutCap = 1
const root = { parent: -1, kind: 'main', depth: 0, active: true }
const activeChildren = (nodes, parent, kind) => nodes.filter(node =>
  node.parent === parent && node.kind === kind && node.active).length

export default {
  initial: { nodes: [root], workspace: 'registered', authorized_scopes: [] },
  *next(s, mutation) {
    for (const workspace of scopes) {
      yield [`workspace:${workspace}`, { workspace, authorized_scopes: workspace === 'registered' ? ['project:registered'] : [] }]
    }
    for (const [id, node] of s.nodes.entries()) {
      if (node.kind === 'watch' && node.active) {
        yield [`complete:${id}`, { nodes: s.nodes.map((n, i) => i === id ? { ...n, active: false } : n) }]
      }
      if (!node.active || node.depth >= depthCap || s.nodes.length >= 4) continue
      for (const kind of roles) {
        if (activeChildren(s.nodes, id, kind) < fanOutCap) {
          yield [`spawn:${id}:${kind}`, { nodes: [...s.nodes, { parent: id, kind, depth: node.depth + 1, active: true }] }]
        }
      }
    }
    if (mutation === 'downgrade-main') {
      yield ['reparent-main', { nodes: [{ ...s.nodes[0], kind: 'helper' }, ...s.nodes.slice(1)] }]
    }
  },
  invariants: {
    MainNeverDowngraded: s => s.nodes[0].kind === 'main',
    AcyclicLineage: s => s.nodes[0].parent === -1 && s.nodes.slice(1).every((node, i) => node.parent >= 0 && node.parent <= i),
    DepthWithinRoleCap: s => s.nodes.every(node => node.depth <= depthCap && (node.parent < 0 || node.depth === s.nodes[node.parent].depth + 1)),
    FanOutWithinRoleCap: s => s.nodes.every((_, id) => roles.every(kind => activeChildren(s.nodes, id, kind) <= fanOutCap)),
    NoUnauthorizedScope: s => s.authorized_scopes.every(scope => scope === 'project:registered' && s.workspace === 'registered'),
  },
}
