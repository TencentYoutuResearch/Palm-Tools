  // Stable 3-D positions. Assign each connected component to nearby slots on
  // a sphere. The initial projection also spreads small libraries across the
  // disk. No force simulation, layout requests or continuous animation loop.
  function memorySphereLayout(nodes, edges) {
    const count = nodes.length
    const slots = nodes.map((_, i) => {
      const a = i * Math.PI * (3 - Math.sqrt(5)) + 0.65
      // Alternate front and back, with a little more space between the
      // nearest nodes. Keep small graphs clear of each other on first paint.
      const t = (i + 0.42) / count
      const z = count === 1 ? 1 : count === 2 ? 0.82 :
        count < 7 ? Math.sqrt(1 - t) : (i % 2 ? -1 : 1) * (1 - t * 0.85)
      const r = Math.sqrt(1 - z * z)
      return { x: Math.cos(count === 2 ? i * Math.PI : a) * r, y: Math.sin(count === 2 ? i * Math.PI : a) * r, z }
    })
    const neighbors = nodes.map(() => [])
    for (const { source, target } of edges) {
      neighbors[source].push(target)
      neighbors[target].push(source)
    }
    const priority = (a, b) => neighbors[b].length - neighbors[a].length || a - b
    const positions = new Array(count)
    for (const start of nodes.map(n => n.index).sort(priority)) {
      if (positions[start]) continue
      const stack = [start]
      for (let i = 0; i < stack.length; ++i) {
        const index = stack[i]
        if (positions[index]) continue
        const placed = neighbors[index].map(j => positions[j]).filter(Boolean)
        // The centroid is enough for the nearest-slot ranking. All candidates
        // are on the unit sphere, so distance and dot product agree.
        let x = 0, y = 0, z = 0
        for (const p of placed) { x += p.x; y += p.y; z += p.z }
        let best = 0, score = -Infinity
        if (placed.length) {
          for (let j = 0; j < slots.length; ++j) {
            const p = slots[j]
            const s = x * p.x + y * p.y + z * p.z
            if (s > score) { best = j; score = s }
          }
        }
        positions[index] = slots.splice(best, 1)[0]
        for (const j of neighbors[index].sort(priority)) if (!positions[j]) stack.push(j)
      }
    }
    return positions
  }

  function memorySphereCamera() {
    return { rotation: [0, 0, 0, 1], zoom: 1, dx: 0, dy: 0 }
  }

  // Compose a screen-space turn with a unit quaternion. Unlike Euler angles,
  // this stays continuous across the poles and allows rolling along the rim.
  function memorySphereTurn(camera, axis, angle) {
    const [x,y,z,w] = camera.rotation
    const s = Math.sin(angle/2), c = Math.cos(angle/2)
    const a = axis.x*s, b = axis.y*s, d = axis.z*s
    const q = [c*x + a*w + b*z - d*y, c*y + b*w + d*x - a*z,
               c*z + d*w + a*y - b*x, c*w - a*x - b*y - d*z]
    const norm = Math.hypot(...q)
    camera.rotation = q.map(n => n / norm)
  }

  function memorySphereRotate([x,y,z,w], v, out) {
    const a = 2 * (y*v.z - z*v.y), b = 2 * (z*v.x - x*v.z), c = 2 * (x*v.y - y*v.x)
    out.x = v.x + w*a + y*c - z*b
    out.y = v.y + w*b + z*a - x*c
    out.z = v.z + w*c + x*b - y*a
  }

  // Canvas owns pointer tracking and drawing. React owns the selected fact,
  // filters and actions. One animation frame coalesces all invalidations.
  function mountMemorySphere(canvas, graph, camera, select) {
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    const { nodes, edges } = graph
    const positions = memorySphereLayout(nodes, edges)
    const count = nodes.length
    const maxScale = Math.max(3, Math.min(9, Math.sqrt(count) / 3))
    // Count both endpoints once. Toggling hints changes size, never layout.
    const points = nodes.map(({ index, kind, label, recallCount = 0 }) => ({
      index, kind, label, recallCount, explicit: 0, tags: 0,
      heat: Math.min(1, Math.log1p(recallCount) / Math.log1p(64)),
    }))
    for (const edge of edges) {
      const field = edge.kind === 'tag' ? 'tags' : 'explicit'
      points[edge.source][field]++
      points[edge.target][field]++
    }
    const pointers = new Map()
    let width = 0, height = 0, ratio = 1, frame = 0, selected = -1, hovered = -1
    let visibleEdges = [], active = true, drag = null, pinch = 0
    let dark = false, sorted = [], focused = -1
    let spin = null, emphasis = 0, lastPaint = 0, paper = ''
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')
    const font = '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
    const ink = {
      invariant: ['#6557d3', '#ab9aff'], recipe: ['#008978', '#4dd9bd'],
      gotcha: ['#cc7919', '#ffb859'], preference: ['#327ad5', '#70b6ff'],
      dead_end: ['#c5516d', '#ff809a'],
    }
    const color = p => (ink[p.kind] || ink.preference)[+dark]
    const clamp = (v, min, max) => Math.max(min, Math.min(v, max))
    function invalidate() {
      if (!frame && active && !document.hidden) frame = requestAnimationFrame(draw)
    }
    function resize() {
      const w = canvas.clientWidth, h = canvas.clientHeight
      const dpr = Math.min(2, window.devicePixelRatio || 1)
      if (!w || !h || (width === w && height === h && ratio === dpr)) return
      width = w; height = h; ratio = dpr
      hover(-1)
      canvas.width = Math.round(width * ratio)
      canvas.height = Math.round(height * ratio)
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
      invalidate()
    }
    function theme() {
      const style = getComputedStyle(canvas)
      dark = style.getPropertyValue('--memory-dark').trim() === '1'
      paper = style.getPropertyValue('--dsw-alias-bg-base').trim() || (dark ? '#151515' : '#fff')
      invalidate()
    }
    function updateEdges(withTags) {
      visibleEdges = withTags ? edges : edges.filter(e => e.kind !== 'tag')
      for (const p of points) {
        p.weight = p.explicit + (withTags ? 0.30 * p.tags : 0)
        p.multiplier = 0.80 + Math.min(1.45, Math.sqrt(p.weight) * 0.31) + 0.38 * p.heat
      }
      invalidate()
    }
    function drawPoint(p, alpha) {
      const hot = p.recallCount >= 35
      const intensity = clamp((p.recallCount - 30) / 45, 0, 1)
      const gold = dark ? '#ffd479' : '#ac6505'
      if (hot) {
        const glow = ctx.createRadialGradient(p.x, p.y, p.r * 0.85, p.x, p.y, p.r * 1.78)
        glow.addColorStop(0, gold)
        glow.addColorStop(1, gold + '00')
        ctx.globalAlpha = 0.24 * intensity * alpha
        ctx.fillStyle = glow
        ctx.beginPath(); ctx.arc(p.x, p.y, p.r * 1.78, 0, Math.PI * 2); ctx.fill()
      }
      ctx.fillStyle = color(p)
      ctx.globalAlpha = alpha
      ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2); ctx.fill()
      if (p.multiplier >= 1.75) {
        ctx.globalAlpha = 0.65 * alpha
        ctx.strokeStyle = paper
        ctx.lineWidth = 1.15
        ctx.beginPath(); ctx.arc(p.x, p.y, p.r + 0.4, 0, Math.PI * 2); ctx.stroke()
      }
      if (!hot) return
      ctx.globalAlpha = (0.42 + 0.42 * intensity) * alpha
      ctx.strokeStyle = gold
      ctx.lineWidth = 1.25
      ctx.beginPath(); ctx.arc(p.x, p.y, p.r + 2.6, 0, Math.PI * 2); ctx.stroke()
      if (p.weight >= 8 && p.recallCount >= 40) {
        ctx.globalAlpha = 0.40 * intensity * alpha
        ctx.fillStyle = '#fff9e6'
        ctx.beginPath(); ctx.arc(p.x - p.r * 0.2, p.y - p.r * 0.2, Math.max(1.5, p.r * 0.26), 0, Math.PI * 2); ctx.fill()
      }
    }
    function screenRadius() {
      return Math.max(30, Math.min(width - 52, height - 56) * 0.485) * camera.zoom
    }
    function draw(now) {
      frame = 0
      if (!width || !height || !active || document.hidden) return
      if (spin) {
        // Integrate exponential damping in real time, independent of refresh rate.
        const dt = clamp(now - spin.time, 0, 64)
        const decay = Math.exp(-dt / 145)
        memorySphereTurn(camera, spin.axis, spin.speed * 145 * (1 - decay))
        spin.time = now
        spin.speed *= decay
        if (spin.speed > 0.000045 && !reduced?.matches) invalidate()
        else spin = null
      }
      ctx.clearRect(0, 0, width, height)
      const cx = width * (0.5 + camera.dx), cy = height * (0.5 + camera.dy)
      const radius = screenRadius()
      // Perspective projection with a constant apparent sphere radius.
      const distance = 4, focal = Math.sqrt(distance * distance - 1)
      const base = clamp(48 / Math.sqrt(count + 19), 2.6, 9.6) * Math.min(1, radius / 217) * Math.sqrt(camera.zoom)
      const focus = hovered >= 0 ? hovered : focused >= 0 ? focused : selected
      // Short fade on entry and exit. In a dense graph moving from one node
      // to its neighbor keeps the background dimmed throughout.
      const target = focus >= 0 ? 1 : 0
      const step = reduced?.matches || drag || spin ? 1 : clamp(now - lastPaint, 1, 32) / 120
      lastPaint = now
      emphasis += clamp(target - emphasis, -step, step)
      if (emphasis !== target) invalidate()
      for (const p of points) {
        memorySphereRotate(camera.rotation, positions[p.index], p)
        const scale = focal / (distance - p.z)
        p.x = cx + p.x * radius * scale
        p.y = cy + p.y * radius * scale
        p.r = (0.86 + p.z * 0.12) * scale * base * p.multiplier
        p.near = p.index === focus
        if (p.near) p.r += Math.max(2, p.r * 0.24) * emphasis
      }
      // Batch strokes by style. Avoid drawing a dense mesh of indistinguishable
      // background links at overview scale; focused links always take priority.
      const fade = Math.min(1, 320 / Math.max(1, visibleEdges.length))
      const strokes = new Map()
      for (const edge of visibleEdges) {
        const a = points[edge.source], b = points[edge.target]
        const hot = a.index === focus || b.index === focus
        if (hot) a.near = b.near = true
        if (Math.max(a.x,b.x) < 0 || Math.min(a.x,b.x) > width || Math.max(a.y,b.y) < 0 || Math.min(a.y,b.y) > height) continue
        const depth = hot ? 0 : Math.round(a.z + b.z)
        const key = edge.kind + (hot ? '+' : depth)
        if (!strokes.has(key)) strokes.set(key, { path: new Path2D(), hot, kind: edge.kind, depth })
        const { path } = strokes.get(key)
        path.moveTo(a.x,a.y); path.lineTo(b.x,b.y)
        if (edge.kind === 'supersedes') {
          const theta = Math.atan2(b.y - a.y, b.x - a.x)
          const x = b.x - (b.r + 3) * Math.cos(theta), y = b.y - (b.r + 3) * Math.sin(theta)
          for (const turn of [-0.49, 0.49]) {
            path.moveTo(x,y); path.lineTo(x - 6 * Math.cos(theta + turn), y - 6 * Math.sin(theta + turn))
          }
        }
      }
      for (const { path, hot, kind, depth } of [...strokes.values()].sort((a,b) => +a.hot - +b.hot || a.depth - b.depth)) {
        ctx.setLineDash(kind === 'tag' ? [3,4] : kind === 'contradicts' ? [7,3] : [])
        ctx.strokeStyle = kind === 'contradicts' ? (dark ? '#ff8a99' : '#d14e66')
          : kind === 'supersedes' ? (dark ? '#58d2ba' : '#098276')
          : hot ? color(points[focus]) : (dark ? '#a4b8e4' : '#6079b3')
        ctx.lineWidth = hot ? 1.4 + 0.6 * emphasis : 1.25
        const normal = (kind === 'tag' ? 0.31 : 0.5) * (1 + depth * 0.26) * Math.max(0.15, fade)
        ctx.globalAlpha = hot ? 0.96 : normal * (1 - 0.85 * emphasis)
        ctx.stroke(path)
      }
      ctx.setLineDash([])
      sorted = [...points].sort((a,b) =>
        +(a.index === focus) - +(b.index === focus) || +a.near - +b.near || a.z - b.z)
      const inFrame = p => p.x >= -p.r && p.x <= width + p.r && p.y >= -p.r && p.y <= height + p.r
      for (const p of sorted) {
        if (!inFrame(p)) continue
        const opacity = Math.min(1, 0.76 + p.z * 0.33)
        drawPoint(p, p.near ? 1 : opacity * (1 - 0.78 * emphasis))
      }
      ctx.globalAlpha = 1
      // A click opens the inspector, but should never pin canvas labels.
      const preview = points[hovered >= 0 ? hovered : focused]
      if (preview && inFrame(preview) && !drag) drawNeighborhood(preview, inFrame)
    }

    function fitTitle(p, limit) {
      const chars = Array.from(p.label)
      let text = chars.length > 80 ? chars.slice(0, 80).join('') + '…' : p.label
      if (ctx.measureText(text).width > limit) {
        let lo = 0, hi = Math.min(chars.length, 80)
        while (lo + 1 < hi) {
          const mid = (lo + hi) >> 1
          if (ctx.measureText(chars.slice(0, mid).join('') + '…').width <= limit) lo = mid
          else hi = mid
        }
        text = chars.slice(0, lo).join('') + '…'
      }
      return text
    }

    function drawNeighborhood(center, inFrame) {
      if (width < 56 || height < 36) return
      const peers = sorted.filter(p => p !== center && p.near && inFrame(p)).reverse()
      const boxes = []
      const budget = clamp(Math.floor(width * height / 27000), 2, 10)
      // Center wins. Try alternate positions for neighbors, skipping labels
      // that would overlap a highlighted dot, another title or the viewport.
      const overlaps = (a,b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
      const occupied = [center,...peers].map(p => ({
        left:p.x-p.r-3, right:p.x+p.r+3, top:p.y-p.r-3, bottom:p.y+p.r+3,
      }))
      ctx.lineJoin = 'round'
      ctx.textBaseline = 'middle'
      ctx.strokeStyle = paper
      for (const p of [center,...peers.slice(0, budget * 3)]) {
        if (boxes.length >= budget) break
        const main = p === center
        ctx.font = (main ? '600 15px ' : '500 12px ') + font
        const text = fitTitle(p, Math.min(width - 28, main ? 326 : 156))
        const w = ctx.measureText(text).width
        const x = clamp(p.x - w/2, 12, width - w - 12)
        const gap = p.r + (main ? 21 : 15)
        const options = [[x,p.y + gap], [x,p.y - gap], [p.x + gap,p.y], [p.x - gap - w,p.y]]
        for (const [left,y] of options) {
          const box = { left:left-5, right:left+w+5, top:y-11, bottom:y+11 }
          if (box.left < 0 || box.right > width || box.top < 1 || box.bottom > height-1) continue
          if (boxes.some(b => overlaps(box,b)) || (!main && occupied.some(b => overlaps(box,b)))) continue
          boxes.push(box)
          ctx.fillStyle = main ? (dark ? '#fff' : '#15151b') : (dark ? '#d7d8df' : '#41424c')
          ctx.lineWidth = main ? 5 : 4
          ctx.strokeText(text, left, y)
          ctx.fillText(text, left, y)
          break
        }
      }
    }

    function local(e) {
      const rect = canvas.getBoundingClientRect()
      return { x: e.clientX - rect.left, y: e.clientY - rect.top }
    }
    function pick(pos, touch = false) {
      let best = -1, score = Infinity
      for (let i = sorted.length - 1; i >= 0; --i) {
        const p = sorted[i], d = Math.hypot(p.x - pos.x, p.y - pos.y)
        if (d <= Math.max(touch ? 19 : 10, p.r + 4) && d < score) { best = p.index; score = d }
      }
      return best
    }
    function hover(index) {
      if (index === hovered) return
      if (index >= 0) spin = null
      hovered = index
      canvas.style.cursor = index >= 0 ? 'pointer' : 'grab'
      invalidate()
    }
    function pinchSpan() {
      const [p, q] = pointers.values()
      return Math.max(1, Math.hypot(p.x - q.x, p.y - q.y))
    }
    function zoom(factor, x = width / 2, y = height / 2) {
      spin = null
      hover(-1)
      const prior = camera.zoom
      camera.zoom = clamp(prior * factor, 0.52, maxScale)
      const scale = camera.zoom / prior
      const bound = Math.max(0, (camera.zoom - 0.6) / 2)
      camera.dx = clamp(camera.dx * scale + (x/width - 0.5) * (1-scale), -bound, bound)
      camera.dy = clamp(camera.dy * scale + (y/height - 0.5) * (1-scale), -bound, bound)
      invalidate()
    }
    // Virtual trackball: join the sphere to a hyperbolic sheet at 45°.
    // A drag outside the silhouette still turns it smoothly.
    function trackball(pos) {
      const radius = screenRadius()
      const x = (pos.x - width * (0.5 + camera.dx)) / radius
      const y = (pos.y - height * (0.5 + camera.dy)) / radius
      const r2 = x*x + y*y
      return { x, y, z: r2 < 0.5 ? Math.sqrt(1 - r2) : 0.5 / Math.sqrt(r2) }
    }
    function rotate(from, to, time) {
      const a = trackball(from), b = trackball(to)
      const x = a.y*b.z - a.z*b.y, y = a.z*b.x - a.x*b.z, z = a.x*b.y - a.y*b.x
      const length = Math.hypot(x, y, z)
      if (length < 1e-9) return
      const axis = { x:x/length, y:y/length, z:z/length }
      const angle = Math.atan2(length, a.x*b.x + a.y*b.y + a.z*b.z)
      memorySphereTurn(camera, axis, angle)
      const speed = Math.min(0.004, angle / Math.max(6, time - drag.time))
      drag.motion = { axis, speed, time }
    }
    function down(e) {
      if (e.button !== 0) return
      spin = null
      const pos = local(e)
      canvas.setPointerCapture(e.pointerId)
      pointers.set(e.pointerId, pos)
      focused = -1
      if (pointers.size > 1) { pinch = pinchSpan(); drag = null; hover(-1); return }
      drag = { start: pos, index: pick(pos, e.pointerType === 'touch'), moved: false, time: e.timeStamp }
    }
    function move(e) {
      const pos = local(e), prior = pointers.get(e.pointerId)
      if (!prior) {
        if (!drag && e.pointerType !== 'touch') {
          if (focused >= 0) { focused = -1; canvas.setAttribute('aria-label', initialLabel); invalidate() }
          hover(pick(pos))
        }
        return
      }
      pointers.set(e.pointerId, pos)
      if (pointers.size >= 2) {
        const span = pinchSpan()
        const [p,q] = pointers.values()
        zoom(span / pinch, (p.x+q.x)/2, (p.y+q.y)/2)
        pinch = span
        return
      }
      if (!drag) return
      if (!drag.moved && Math.hypot(pos.x-drag.start.x, pos.y-drag.start.y) < 4) return
      const from = drag.moved ? prior : drag.start
      drag.moved = true
      hover(-1)
      canvas.style.cursor = 'grabbing'
      if (e.shiftKey) {
        drag.motion = null
        camera.dx = clamp(camera.dx + (pos.x-from.x) / width, -camera.zoom/2, camera.zoom/2)
        camera.dy = clamp(camera.dy + (pos.y-from.y) / height, -camera.zoom/2, camera.zoom/2)
      } else {
        rotate(from, pos, e.timeStamp)
      }
      drag.time = e.timeStamp
      invalidate()
    }
    function up(e) {
      if (!pointers.delete(e.pointerId)) return
      if (drag && !drag.moved && e.type === 'pointerup') {
        hover(-1)
        select(nodes[drag.index]?.id ?? null)
      } else if (drag?.motion && e.type === 'pointerup' && !reduced?.matches &&
                 e.timeStamp - drag.time < 65 && drag.motion.speed > 0.0002) {
        spin = { ...drag.motion, time: e.timeStamp }
      }
      drag = null
      canvas.style.cursor = 'grab'
      invalidate()
    }
    function wheel(e) {
      if (e.deltaY === 0) return
      e.preventDefault()
      const pos = local(e)
      hover(-1)
      zoom(Math.exp(-clamp(e.deltaY * (e.deltaMode ? 16 : 1), -130, 130) * (e.ctrlKey ? 0.011 : 0.002)), pos.x, pos.y)
    }
    function reset() {
      spin = null
      Object.assign(camera, memorySphereCamera())
      hover(-1); focused = -1; invalidate()
    }
    function aim(index) {
      if (!positions[index]) return
      spin = null
      const p = {}
      memorySphereRotate(camera.rotation, positions[index], p)
      const length = Math.hypot(p.x, p.y)
      const axis = length > 1e-9 ? { x:p.y/length, y:-p.x/length, z:0 } : { x:1, y:0, z:0 }
      memorySphereTurn(camera, axis, Math.atan2(length, p.z))
      camera.dx = camera.dy = 0
      hover(-1); invalidate()
    }
    function keydown(e) {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      if (e.key.startsWith('Arrow') && count) {
        const step = ['ArrowLeft','ArrowUp'].includes(e.key) ? -1 : 1
        const current = focused >= 0 ? focused : selected
        focused = current < 0 ? 0 : (current + count + step) % count
        aim(focused)
        canvas.setAttribute('aria-label', nodes[focused].label)
      } else if (e.key === 'Enter' || e.key === ' ') {
        select(nodes[focused >= 0 ? focused : Math.max(0,selected)]?.id ?? null)
      } else if (e.key === 'Escape' && (selected >= 0 || focused >= 0)) {
        focused = -1; hover(-1); select(null); invalidate()
      } else if (e.key === '=' || e.key === '+') zoom(1.25)
      else if (e.key === '-') zoom(0.8)
      else if (e.key === '0') reset()
      else return
      e.preventDefault()
      e.stopPropagation()
    }
    const initialLabel = canvas.getAttribute('aria-label')
    const controller = new AbortController()
    const on = (target, name, fn, opts) => target.addEventListener(name, fn, { ...opts, signal:controller.signal })
    on(canvas, 'pointerdown', down)
    on(canvas, 'pointermove', move)
    for (const name of ['pointerup','pointercancel','lostpointercapture']) on(canvas, name, up)
    on(canvas, 'pointerleave', () => hover(-1))
    on(canvas, 'wheel', wheel, { passive:false })
    on(canvas, 'keydown', keydown)
    on(canvas, 'blur', () => { focused = -1; canvas.setAttribute('aria-label',initialLabel); invalidate() })
    on(document, 'visibilitychange', () => { spin = null; hover(-1); invalidate() })
    const size = new ResizeObserver(resize)
    size.observe(canvas)
    const palette = new MutationObserver(theme)
    for (const el of [document.documentElement, document.body]) {
      palette.observe(el, { attributes:true, attributeFilter:['class','data-theme','data-ds-dark-theme','style'] })
    }
    resize()
    theme()
    updateEdges(true)
    return {
      reset, zoom, aim,
      configure(index, withTags) {
        selected = index
        updateEdges(withTags)
      },
      destroy() {
        active = false
        controller.abort()
        if (frame) cancelAnimationFrame(frame)
        size.disconnect()
        palette.disconnect()
        canvas.style.removeProperty('cursor')
        canvas.setAttribute('aria-label',initialLabel)
      },
    }
  }
