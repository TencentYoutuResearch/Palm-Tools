/** Own deferred terminal work and settle layout waits when the owner closes. */
export function terminalTasks() {
  const frames = new Map<number, (() => void) | undefined>()
  const timers = new Set<number>()
  let closed = false

  function frame(callback: FrameRequestCallback, onCancel?: () => void) {
    if (closed) {
      onCancel?.()
      return 0
    }
    const id = window.requestAnimationFrame((time) => {
      frames.delete(id)
      if (!closed) callback(time)
    })
    frames.set(id, onCancel)
    return id
  }

  function cancelFrame(id: number) {
    window.cancelAnimationFrame(id)
    const onCancel = frames.get(id)
    frames.delete(id)
    onCancel?.()
  }

  function timeout(callback: () => void, delay: number) {
    if (closed) return 0
    const id = window.setTimeout(() => {
      timers.delete(id)
      if (!closed) callback()
    }, delay)
    timers.add(id)
    return id
  }

  function cancelTimeout(id: number) {
    window.clearTimeout(id)
    timers.delete(id)
  }

  function dispose() {
    closed = true
    for (const id of frames.keys()) cancelFrame(id)
    for (const id of timers) cancelTimeout(id)
  }

  return { frame, timeout, cancelFrame, cancelTimeout, dispose }
}

type ViewportTerminal = {
  _core?: {
    viewport?: { syncScrollArea(immediate?: boolean): void }
  }
}

/** xterm also schedules viewport callbacks internally, including during open(). */
export function guardViewport(terminal: unknown, canSync: () => boolean) {
  const viewport = (terminal as ViewportTerminal)._core?.viewport
  if (!viewport) return
  const sync = viewport.syncScrollArea.bind(viewport)
  viewport.syncScrollArea = (immediate) => {
    if (canSync()) sync(immediate)
  }
}
