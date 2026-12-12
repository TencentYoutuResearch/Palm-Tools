  // Consume the shared kode-bridge TreeView (messaging/session_lifecycle.rs):
  // roots are online/recent conversations, children are already folded under
  // their parent, and archived sessions live in a separate column. Pure by
  // design: a preview or a stale tree must never mutate the Client catalog.
  const LIFECYCLE_ARCHIVED_GROUP = 'kode-lifecycle-archived'
  function lifecycleCatalogId(node, catalog) {
    const id = typeof node === 'string' ? node : node?.id
    if (typeof id !== 'string' || !id) return null
    if (catalog.byId?.[id] || catalog.ids?.includes(id)) return id
    // Runtime principals look like kode:runtime:gui:42; the Client uses 42.
    const local = id.slice(id.lastIndexOf(':') + 1)
    if (local && local !== id && (catalog.byId?.[local] || catalog.ids?.includes(local))) return local
    return null
  }
  function lifecycleLocalId(node) {
    const id = typeof node === 'string' ? node : node?.id
    return typeof id === 'string' ? id.slice(id.lastIndexOf(':') + 1) : ''
  }
  function applyLifecycleTree(catalog, tree) {
    const source = catalog ?? {}, view = tree?.tree ?? tree ?? {}
    const sessions = { ...source, ids: [...(source.ids ?? [])], byId: { ...(source.byId ?? {}) } }
    const roots = Array.isArray(view.roots) ? view.roots : []
    const archivedNodes = Array.isArray(view.archived) ? view.archived : []
    const result = {
      sessions, archivedIds: [], archivedGroup: null, foldedChildren: [],
      hiddenIds: [], visibleIds: [...sessions.ids], foldedChildrenCount: Number(view.folded_children) || 0,
      enabled: false,
    }
    if (!roots.length && !archivedNodes.length) return result
    result.enabled = true
    const annotations = new Map(), visible = new Set()
    const walk = (nodes, parent = null) => {
      for (const node of nodes ?? []) {
        if (!node || typeof node !== 'object') continue
        const id = lifecycleCatalogId(node, sessions)
        const parentId = parent ? lifecycleCatalogId(parent, sessions) ?? parent.id : null
        const patch = {
          lifecycle_state: node.state ?? 'active',
          lifecycle_online: node.online === true,
          lifecycle_updated_at: Number(node.updated_at) || 0,
        }
        if (id) {
          visible.add(id)
          if (parent) {
            const folded = {
              id, parent_session_id: parentId,
              child_kind: sessions.byId[id]?.child_kind ?? 'child',
              title: node.title ?? '',
            }
            result.foldedChildren.push(folded)
            Object.assign(patch, folded, { lifecycle_folded: true })
          }
          annotations.set(id, patch)
        }
        walk(node.children, node)
      }
    }
    walk(roots)
    for (const [id, patch] of annotations) sessions.byId[id] = { ...(sessions.byId[id] ?? {}), ...patch }
    for (const node of archivedNodes) {
      if (!node || typeof node !== 'object') continue
      const id = lifecycleCatalogId(node, sessions) ?? lifecycleLocalId(node)
      if (!id || result.archivedIds.includes(id)) continue
      result.archivedIds.push(id)
      const existing = sessions.byId[id]
      sessions.byId[id] = {
        ...(existing ?? {
          id, displayTitle: node.title ?? '', title: node.title ?? '', updatedAt: Number(node.updated_at) || 0,
          blank: false, retainedBy: {}, projectionValues: {},
        }),
        lifecycle_archived: true, lifecycle_state: node.state ?? 'archived',
        displayTitle: existing?.displayTitle || node.title || '',
      }
    }
    // Only apply the default (online/recent) list when the tree actually
    // describes this catalog: host-qualified ids, saved aliases and live rows
    // the backend has not observed yet always stay visible.
    const archived = new Set(result.archivedIds)
    const namespaced = id => typeof id !== 'string' || id.startsWith('kode-host:') || id.startsWith('saved:')
    const live = id => {
      const row = sessions.byId[id] ?? {}
      return Boolean(row.running || row.pendingInteraction || row.completionUnread || row.retainedBy?.mainView)
    }
    const overlap = [...visible].some(id => source.byId?.[id] || source.ids?.includes(id))
    const keep = id => namespaced(id) || live(id) || (visible.has(id) && !archived.has(id))
    const defaultIds = overlap ? sessions.ids.filter(keep) : sessions.ids
    const kept = new Set(defaultIds)
    result.hiddenIds = overlap ? sessions.ids.filter(id => !kept.has(id)) : []
    sessions.ids = defaultIds
    result.visibleIds = [...defaultIds]
    result.foldedChildrenCount = Number.isFinite(view.folded_children) ? view.folded_children : result.foldedChildren.length
    result.archivedGroup = result.archivedIds.length ? {
      workspaceId: LIFECYCLE_ARCHIVED_GROUP, title: '已归档会话', path: '',
      sessionIds: [...result.archivedIds], createdAt: 0, updatedAt: 0,
    } : null
    return result
  }

  function workspaceChildSessions(catalog, children) {
    const groups = new Map()
    const visibleParents = new Set(catalog.ids)
    const parents = new Map(children.map(row => [row.id, row.parent_session_id]))
    for (const row of children) {
      let parent = row.parent_session_id
      const seen = new Set([row.id])
      while (parents.has(parent) && !seen.has(parent)) {
        seen.add(parent)
        parent = parents.get(parent)
      }
      if (seen.has(parent) || !visibleParents.has(parent)) continue
      if (!groups.has(parent)) groups.set(parent, [])
      groups.get(parent).push(row)
    }
    return groups
  }
