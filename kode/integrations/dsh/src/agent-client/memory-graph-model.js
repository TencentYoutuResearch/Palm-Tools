  // The graph is a projection of the current owner-visible result set. Never
  // create placeholder nodes for IDs mentioned by a relation or a tag.
  function memoryGraphModel(facts, edges) {
    const nodes = [], byId = new Map(), links = []
    const array = value => Array.isArray(value) ? value : []
    function labelFor(fact) {
      for (const text of [fact.title, fact.body, fact.snippet]) {
        if (typeof text !== 'string') continue
        for (const raw of text.slice(0, 1024).split(/\r?\n/)) {
          if (/^\s*(?:```|~~~)/.test(raw)) continue
          const line = raw.trim()
            .replace(/^(?:(?:#{1,6}|>|[-*+]|\d+[.)])\s+)+/, '')
            .replace(/^\[[ xX]\]\s+/, '')
            .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
            .replace(/\*\*|~~|`/g, '')
            .replace(/(^|\s)([*_]{1,2})(.+?)\2(?=\s|$)/g, '$1$3')
            .trim()
          const chars = Array.from(line)
          if (chars.length) return chars.length > 32 ? chars.slice(0, 31).join('') + '…' : line
        }
      }
      return fact.id
    }
    for (const fact of array(facts)) {
      const id = fact?.id
      if (typeof id !== 'string' || !id.trim() || byId.has(id)) continue
      const recallCount = Math.max(0, Number(fact.recall_count ?? fact.recallCount ?? 0) || 0)
      const node = { id, fact, recallCount, label: labelFor(fact), kind: fact.kind || 'gotcha', index: nodes.length }
      nodes.push(node)
      byId.set(id, node)
    }

    const seen = new Set(), direct = new Set()
    const pair = (a, b) => a < b ? a + ':' + b : b + ':' + a
    function connect(from, to, kind) {
      if (kind !== 'related' && kind !== 'contradicts' && kind !== 'supersedes') return
      let source = byId.get(from)?.index, target = byId.get(to)?.index
      if (source == null || target == null || source === target) return
      if (kind !== 'supersedes' && source > target) [source, target] = [target, source]
      const key = kind + ':' + source + ':' + target
      if (seen.has(key)) return
      seen.add(key)
      direct.add(pair(source, target))
      links.push({ source, target, kind })
    }
    // An empty array is an authoritative answer. Only older hosts need
    // reconstruction from the one-hop summaries and inline metadata.
    if (edges != null) {
      for (const edge of array(edges)) connect(edge?.source, edge?.target, edge?.kind)
    } else {
      for (const { id, fact } of nodes) {
        for (const relation of array(fact.relations)) {
          if (relation?.direction === 'incoming') connect(relation.id, id, relation.kind)
          else connect(id, relation?.id, relation?.kind)
        }
        for (const kind of ['related', 'contradicts']) {
          for (const peer of array(fact[kind])) connect(id, peer, kind)
        }
        connect(id, fact.supersedes, 'supersedes')
      }
    }

    // Only small, same-scope tag buckets can suggest a link. Keep one extra
    // member as an overflow marker, so generic tags never expand into cliques.
    const maxGroup = 12, maxLinks = 4
    const scopes = new Map()
    for (const { index, fact } of nodes) {
      if (typeof fact.scope !== 'string' || !fact.scope.trim()) continue
      if (!scopes.has(fact.scope)) scopes.set(fact.scope, new Map())
      const buckets = scopes.get(fact.scope)
      for (const raw of array(fact.tags)) {
        const tag = typeof raw === 'string' && raw.trim()
        if (!tag) continue
        if (!buckets.has(tag)) buckets.set(tag, new Set())
        const group = buckets.get(tag)
        if (group.size <= maxGroup) group.add(index)
      }
    }
    const candidates = new Map()
    for (const buckets of scopes.values()) {
      for (const [tag, group] of buckets) {
        if (group.size < 2 || group.size > maxGroup) continue
        const members = [...group]
        for (let i = 0; i < members.length; i++) {
          for (let j = i + 1; j < members.length; j++) {
            const source = members[i], target = members[j], key = pair(source, target)
            if (direct.has(key)) continue
            // Tie-break by distance around the group to spread links across
            // all members instead of filling the first four nodes first.
            const distance = Math.min(j - i, members.length - (j - i))
            if (!candidates.has(key)) candidates.set(key, { source, target, tags: [], distance })
            const candidate = candidates.get(key)
            candidate.tags.push(tag)
            candidate.distance = Math.min(candidate.distance, distance)
          }
        }
      }
    }
    const ranked = [...candidates.values()].sort((a, b) =>
      b.tags.length - a.tags.length || a.distance - b.distance || a.source - b.source || a.target - b.target)
    const degree = new Uint8Array(nodes.length)
    for (const { source, target, tags } of ranked) {
      if (degree[source] >= maxLinks || degree[target] >= maxLinks) continue
      degree[source]++
      degree[target]++
      links.push({ source, target, kind: 'tag', tags: tags.sort() })
    }
    return { nodes, edges: links, byId }
  }
