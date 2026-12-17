  // Preference is local UI state. Never persist a host, query, fact or link.
  const MEMORY_DISPLAY_KEY = 'kode.memory.display:v1'
  function memoryInitialDisplay() {
    try { return localStorage.getItem(MEMORY_DISPLAY_KEY) === 'list' ? 'list' : 'graph' }
    catch { return 'graph' }
  }

  function memoryGraphIcon(name, size = 16) {
    const paths = {
      graph: 'M11 5a3 3 0 1 0 6 0 3 3 0 1 0-6 0M2 15a3 3 0 1 0 6 0 3 3 0 1 0-6 0M16 18a3 3 0 1 0 6 0 3 3 0 1 0-6 0M7 12.8l5-5.6M15 8l3 7M8 15.6l8 1.8',
      list: 'M4 5h1m4 0h11M4 12h1m4 0h11M4 19h1m4 0h11',
      plus: 'M5 12h14M12 5v14', minus: 'M5 12h14',
      reset: 'M3 11a9 9 0 1 1 2 7M3 4v7h7',
      expand: 'M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5',
      restore: 'M9 4v5H4M20 9h-5V4M15 20v-5h5M4 15h5v5',
      close: 'M5 5l14 14M19 5 5 19',
      next: 'M9 5l7 7-7 7',
    }
    return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
      stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
      h('path', { d: paths[name] }))
  }

  function MemoryDisplaySwitch({ value, change }) {
    return h('div', { className: 'kode-memory-modes', role: 'group', 'aria-label': '记忆展示方式' },
      ...[['graph', '图谱'], ['list', '列表']].map(([mode, label]) =>
        h('button', { key: mode, type: 'button', 'aria-pressed': value === mode, onClick: () => change(mode) },
          memoryGraphIcon(mode), label)))
  }

  function MemoryGraph({ model, selectedId, choose, renderFact, truncated, legacy, camera, showList }) {
    const canvas = useRef(null), controls = useRef(null), detail = useRef(null)
    const [expanded, setExpanded] = useState(false)
    const [withTags, setWithTags] = useState(true)
    const [unsupported, setUnsupported] = useState(false)
    const { nodes, edges, byId } = model
    const selected = byId.get(selectedId)
    const kinds = new Set(nodes.map(n => n.kind))
    const types = new Set(edges.map(e => e.kind))
    const visible = withTags ? edges : edges.filter(e => e.kind !== 'tag')
    const neighbors = !selected ? [] : visible.filter(e => e.source === selected.index || e.target === selected.index)
    const pick = useRef(choose)
    pick.current = choose
    const names = { related: '关联', contradicts: '冲突', supersedes: '替代', tag: '同标签' }
    useEffect(() => {
      if (!canvas.current) return
      const control = mountMemorySphere(canvas.current, model, camera.current, id => pick.current(id))
      if (!control) { setUnsupported(true); return }
      controls.current = control
      if (selected) control.aim(selected.index)
      return () => { control.destroy(); controls.current = null }
    }, [model])
    useEffect(() => {
      controls.current?.configure(selected?.index ?? -1, withTags)
    }, [model, selected, withTags])
    useEffect(() => {
      if (detail.current) detail.current.scrollTop = 0
    }, [selectedId])
    useEffect(() => {
      if (!expanded) return
      const close = e => {
        if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); setExpanded(false) }
      }
      window.addEventListener('keydown', close)
      return () => window.removeEventListener('keydown', close)
    }, [expanded])
    if (unsupported) return h('button', { type: 'button', onClick: showList }, '图谱暂不可用，切换到列表')
    const iconButton = (icon, label, click) =>
      h('button', { type: 'button', 'aria-label': label, title: label, onClick: click }, memoryGraphIcon(icon))
    const linkMark = kind => h('i', { className: 'kode-memory-link-mark', 'data-link': kind, 'aria-hidden': true })
    return h('div', { className: 'kode-memory-orbit', 'data-expanded': expanded || undefined,
        'data-detail': selected ? 'open' : undefined, 'aria-label': '记忆图谱', role: 'region' },
      h('div', { className: 'kode-memory-stage' },
        h('div', { className: 'kode-memory-map-top' },
          h('div', { className: 'kode-memory-map-stat' },
            h('span', null, kodeT('{n} 条记忆', { n: nodes.length })),
            h('span', { 'aria-hidden': true }, '·'),
            h('span', null, kodeT('{n} 条连线', { n: visible.length }))),
          h('div', { className: 'kode-memory-tools' },
            iconButton('minus', '缩小', () => controls.current?.zoom(0.8)),
            iconButton('plus', '放大', () => controls.current?.zoom(1.25)),
            iconButton('reset', '重置视角', () => controls.current?.reset()),
            iconButton(expanded ? 'restore' : 'expand', expanded ? '退出大图' : '放大查看', () => setExpanded(v => !v)))),
        h('canvas', {
          ref: canvas, className: 'kode-memory-sphere', tabIndex: 0,
          'aria-label': '记忆图谱，方向键切换节点，回车查看详情，按 0 重置',
          'aria-keyshortcuts': 'ArrowUp ArrowDown ArrowLeft ArrowRight Enter 0',
        }),
        h('div', { className: 'kode-memory-map-bottom' },
          h('div', { className: 'kode-memory-kind-key' },
            ...Object.entries(MEMORY_KIND_LABELS).filter(([kind]) => kinds.has(kind)).map(([kind,name]) =>
              h('span', { key:kind }, h('i', { 'data-kind': kind, 'aria-hidden': true }), name))),
          h('div', { className: 'kode-memory-edge-key' },
            ...Object.keys(names).filter(kind => types.has(kind) && kind !== 'tag').map(kind =>
              h('span', { key:kind }, linkMark(kind), names[kind])),
            types.has('tag') && h('label', { title: '同一作用域的共同标签，仅用于图谱预览' },
              h('input', { type: 'checkbox', checked: withTags, onChange: e => setWithTags(e.target.checked) }),
              linkMark('tag'), names.tag))),
        h('div', { className: 'kode-memory-map-caption' },
          h('span', null, '拖动旋转 · 滚轮缩放 · 点击查看'),
          (truncated || legacy || !visible.length) && h('span', null,
            truncated ? '仅显示部分记忆，可缩小搜索范围' : legacy ? '主机版本较旧，关联可能不完整' : '当前范围内没有连线'))),
      selected && h('aside', { className: 'kode-memory-inspector', ref: detail, 'aria-label': '记忆详情' },
        h('div', { className: 'kode-memory-inspector-heading' },
          h('strong', null, '记忆详情'), iconButton('close', '关闭详情', () => choose(null))),
        renderFact(selected.fact, true),
        h('div', { className: 'kode-memory-neighbors' },
          h('strong', null, kodeT('关联记忆 ({n})', { n: neighbors.length })),
          neighbors.length === 0 && h('span', { className: 'kode-memory-neighbors-empty' }, '当前过滤条件下无关联连线'),
          ...neighbors.map(e => {
            const from = e.source === selected.index
            const other = nodes[from ? e.target : e.source]
            const label = e.kind === 'supersedes' && !from ? '被替代' : names[e.kind]
            return h('button', { type:'button', key: e.kind + ':' + e.source + ':' + e.target,
              title: e.tags?.length ? e.tags.map(t => '#' + t).join(' ') : other.label,
              onClick: () => { choose(other.id); controls.current?.aim(other.index) } },
              linkMark(e.kind), h('small', null, label),
              h('span', null, other.label), memoryGraphIcon('next',13))
          }))))
  }
