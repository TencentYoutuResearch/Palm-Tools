import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const sphere = readFileSync(new URL('../src/agent-client/memory-sphere.js', import.meta.url), 'utf8')
const makeNodes = size => Array.from({ length: size }, (_, index) => ({ id: 'fact-' + index, index, kind: 'gotcha', label: 'Memory ' + index }))

test('spherical slots are stable, distinct and finite even at the owner query limit', () => {
  const layout = runInNewContext(sphere + '\nmemorySphereLayout')
  for (const n of [0, 1, 2, 9, 1000]) {
    const nodes = makeNodes(n)
    const edges = nodes.slice(1).map(({ index }) => ({ source: Math.floor((index-1)/2), target: index }))
    const points = layout(nodes, edges)
    assert.equal(points.length, n)
    assert.equal(new Set(points.map(p => p.x + ',' + p.y)).size, n)
    for (const p of points) assert.ok(Math.abs(Math.hypot(p.x,p.y,p.z) - 1) < 1e-8)
    assert.deepEqual(layout(nodes, edges), points)
  }
})

function chart({ reduced = true, dark = false, nodes = makeNodes(3), links } = {}) {
  const fills = [], outlines = []
  const draws = [], paths = [], frames = new Map(), picked = [], labels = []
  const noop = () => {}
  let serial = 0, disconnected = 0
  class Observer {
    observe() {}
    disconnect() { disconnected++ }
  }
  class MockPath {
    moveTo(x, y) { this.source = [x,y] }
    lineTo(x, y) { paths.push([...this.source, x, y]) }
  }
  const context = new Proxy({
    arc(x, y, r) { draws.push({x, y, r}) },
    createRadialGradient() { return { addColorStop: noop } },
    fill() { fills.push({ ...draws.at(-1), ink: this.fillStyle }) },
    stroke(path) { if (!path) outlines.push({ ...draws.at(-1), ink: this.strokeStyle, width: this.lineWidth }) },
    clearRect() { fills.length = outlines.length = draws.length = paths.length = labels.length = 0 },
    measureText(text) { return { width: text.length * 7 } },
    fillText(text) { labels.push(text) },
    ellipse() { assert.fail('no globe outline or guide rings') },
  }, { get: (target, key) => target[key] ?? noop })
  const canvas = Object.assign(new EventTarget(), {
    clientWidth: 600, clientHeight: 450,
    getBoundingClientRect: () => ({ left:0, top:0 }),
    style: { removeProperty: noop }, getContext: () => context, setPointerCapture: noop,
    getAttribute: () => 'Memory', setAttribute: noop,
  })
  const { mountMemorySphere, memorySphereCamera } = runInNewContext(sphere + '\n({ mountMemorySphere, memorySphereCamera })', {
    AbortController, Path2D: MockPath,
    document:new EventTarget(), window:{ devicePixelRatio: 2, matchMedia: () => ({ matches: reduced }) },
    getComputedStyle: () => ({ getPropertyValue: key => key === '--memory-dark' ? String(+dark) : '' }),
    MutationObserver:Observer, ResizeObserver:Observer,
    requestAnimationFrame(fn) { frames.set(++serial, fn); return serial },
    cancelAnimationFrame(id) { frames.delete(id) },
  })
  const camera = memorySphereCamera()
  const edges = [{ source:0, target:1, kind:'related' }, { source:1, target:2, kind:'tag' }]
  const api = mountMemorySphere(canvas, { nodes, edges: links ?? edges }, camera, id => picked.push(id))
  function draw(now = 0, allowMotion = false) {
    assert.equal(frames.size, 1)
    const callback = [...frames.values()][0]
    frames.clear()
    callback(now)
    if (!allowMotion) assert.equal(frames.size, 0, 'a stationary canvas must go idle')
  }
  const send = (type, x, y, { at = 0, ...props } = {}) => {
    const event = Object.assign(new Event(type, { cancelable:true }), {
      clientX:x, clientY:y, pointerId:1, button:0, ...props,
    })
    Object.defineProperty(event, 'timeStamp', { value:at })
    return canvas.dispatchEvent(event)
  }
  return { canvas, api, fills, outlines, paths, frames, camera, picked, draws, labels, draw, send, disconnected:() => disconnected }
}

test('hover and keyboard show the focused node and its direct neighbors only, without pinning titles', () => {
  const ui = chart()
  ui.draw()
  assert.deepEqual(ui.labels, [])
  assert.equal(ui.draws.length, 3)
  assert.ok(ui.draws.every(dot => dot.r < 25))
  const [x,y] = ui.paths[0]
  ui.send('pointermove',x,y)
  ui.draw()
  assert.deepEqual(ui.labels, ['Memory 0','Memory 1'])
  ui.api.configure(0,true)
  ui.send('pointerleave',x,y)
  ui.draw()
  assert.deepEqual(ui.labels, [])
  ui.send('keydown',0,0,{ key:'ArrowRight' })
  ui.draw()
  assert.equal(ui.labels[0], 'Memory 1')
  assert.deepEqual(ui.labels.slice(1).sort(), ['Memory 0','Memory 2'])
  ui.api.configure(0,false)
  ui.draw()
  assert.deepEqual(ui.labels, ['Memory 1','Memory 0'])
  ui.send('blur',0,0)
  ui.draw()
  assert.deepEqual(ui.labels, [])
  ui.api.destroy()
})

test('hover animation grows the node, settles, and stops painting after pointer exit', () => {
  const ui = chart({reduced:false})
  ui.draw()
  const [x,y] = ui.paths[0]
  const radius = () => ui.draws.find(p => p.x === x && p.y === y).r
  const before = radius()
  ui.send('pointermove',x,y)
  ui.draw(16,true)
  const during = radius()
  assert.ok(during > before)
  for (let t=32; t<=192 && ui.frames.size; t+=16) ui.draw(t,true)
  assert.ok(radius() > during)
  assert.equal(ui.frames.size,0)
  ui.send('pointerleave',x,y)
  for (let t=208; t<=400 && ui.frames.size; t+=16) ui.draw(t,true)
  assert.deepEqual(ui.labels,[])
  assert.equal(radius(),before)
  assert.equal(ui.frames.size,0)
  ui.api.destroy()
})

test('trackball rolls at the rim, coasts briefly and stops, except on reduced motion or hold', () => {
  for (const [reduced, held] of [[false,false],[true,false],[false,true]]) {
    const ui = chart({reduced})
    ui.draw()
    ui.send('pointerdown',300,45)
    ui.send('pointermove',385,45,{ at:25 })
    const start = ui.camera.rotation
    assert.ok(Math.abs(start[2]) > 0.05, 'edge drags roll the graph')
    ui.send('pointerup',385,45,{ at:held ? 200 : 30 })
    ui.draw(46,true)
    if (!reduced && !held) {
      assert.notDeepEqual(ui.camera.rotation, start)
      assert.equal(ui.frames.size, 1)
      for (let now = 62; ui.frames.size && now < 1300; now += 16) ui.draw(now,true)
      assert.ok(Math.abs(Math.hypot(...ui.camera.rotation) - 1) < 1e-9)
    } else assert.deepEqual(ui.camera.rotation, start)
    assert.equal(ui.frames.size, 0)
    ui.api.aim(0)
    ui.draw()
    assert.ok(Math.hypot(ui.paths[0][0]-300,ui.paths[0][1]-225) < 1e-6, 'aim centers the node')
    ui.api.destroy()
  }
})

test('graph batches frames, filters tag hints, separates click and drag and releases resources', () => {
  const ui = chart()
  ui.draw()
  assert.equal(ui.canvas.width, 1200)
  assert.equal(ui.paths.length, 2)
  ui.api.configure(-1, false)
  ui.draw()
  assert.equal(ui.paths.length, 1)
  const [x,y] = ui.paths[0]
  ui.send('pointerdown', x, y)
  ui.send('pointerup', x, y)
  assert.deepEqual(ui.picked, ['fact-0'])
  ui.send('pointerdown', x, y)
  for (let i=1; i<=50; ++i) ui.send('pointermove', x+i, y+i)
  ui.send('pointerup', x+50, y+50)
  assert.equal(ui.picked.length, 1)
  assert.notEqual(ui.camera.rotation[0], 0)
  assert.notEqual(ui.camera.rotation[1], 0)
  ui.draw()
  assert.notEqual(ui.paths[0][0], x)
  ui.send('wheel', 250, 280, { deltaY: -110 })
  assert.ok(ui.camera.zoom > 1)
  ui.api.reset()
  assert.equal(ui.camera.zoom, 1)
  ui.api.destroy()
  assert.equal(ui.disconnected(), 2)
  assert.equal(ui.frames.size, 0)
  ui.send('wheel', 100, 100, { deltaY: -100 })
  assert.equal(ui.camera.zoom, 1)
})

test('direction keys and enter reach every memory; pinch has no click side effect', () => {
  const ui = chart()
  ui.draw()
  for (let i=0; i<3; ++i) {
    ui.send('keydown',0,0,{ key:'ArrowRight' })
    ui.send('keydown',0,0,{ key:'Enter' })
    assert.equal(ui.picked[i], 'fact-'+i)
  }
  ui.send('pointerdown', 180, 100)
  ui.send('pointerdown', 280, 100, { pointerId:2 })
  ui.send('pointermove', 380, 100, { pointerId:2 })
  ui.send('pointerup', 380, 100, { pointerId:2 })
  ui.send('pointerup', 180, 100)
  assert.equal(ui.camera.zoom, 2)
  assert.equal(ui.picked.length, 3)
  ui.api.destroy()
})

test('tag hints change both endpoint weights without moving nodes or changing explicit links', () => {
  const ui = chart()
  ui.draw()
  const before = [...ui.fills]
  ui.api.configure(-1, false)
  ui.draw()
  const ratios = ui.fills.map(({ x, y, r }, i) => {
    assert.deepEqual([x, y], [before[i].x, before[i].y])
    return before[i].r / r
  }).sort((a, b) => a - b)
  const expected = [1, (0.8 + Math.sqrt(1.3) * 0.31) / 1.11, (0.8 + Math.sqrt(0.3) * 0.31) / 0.8]
  ratios.forEach((value, i) => assert.ok(Math.abs(value - expected[i]) < 1e-9))
  ui.api.configure(-1, true)
  ui.draw()
  assert.deepEqual(ui.fills, before)
})

test('recall boosts saturate at 64, with distinct gold rings and highlighted hubs in both themes', () => {
  for (const dark of [false, true]) {
    function render(recallCount, degree) {
      const nodes = makeNodes(26)
      nodes[0].kind = 'recipe'
      nodes[0].recallCount = recallCount
      const links = nodes.slice(1, degree + 1).map(({ index }) => ({ source: 0, target: index, kind: 'related' }))
      const ui = chart({ nodes, links, dark })
      ui.draw()
      const core = ui.fills.find(p => p.ink === (dark ? '#4dd9bd' : '#008978'))
      return { ...ui, radius: core.r }
    }
    const cold = render(undefined, 0)
    assert.equal(cold.radius, render(0, 0).radius)
    assert.equal(render(34, 0).outlines.length, 0)
    const warm = render(35, 0)
    assert.equal(warm.outlines[0].ink, dark ? '#ffd479' : '#ac6505')
    assert.ok(warm.radius > cold.radius)
    assert.equal(warm.fills.some(p => p.ink === '#fff9e6'), false)
    const hub = render(64, 25)
    assert.equal(hub.radius, render(10000, 25).radius)
    assert.ok(Math.abs(hub.radius / render(0, 25).radius - 2.63 / 2.25) < 1e-9)
    assert.ok(hub.outlines.some(p => p.width === 1.15 && p.ink === (dark ? '#151515' : '#fff')))
    assert.ok(hub.fills.some(p => p.ink === '#fff9e6'))
  }
})
