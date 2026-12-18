// Keep the terminal and shell event subscriptions alive under native views.
export function visiblePoll(poll: () => void, ms: number, immediate = true) {
  let timer: number | undefined
  const sync = () => {
    if (document.hidden || document.documentElement.hasAttribute('data-kode-covered')) {
      window.clearInterval(timer)
      timer = undefined
    } else if (timer === undefined) {
      timer = window.setInterval(poll, ms)
      if (immediate) poll()
    }
    immediate = true
  }
  document.addEventListener('visibilitychange', sync)
  window.addEventListener('kode-coverage', sync)
  sync()
  return () => {
    document.removeEventListener('visibilitychange', sync)
    window.removeEventListener('kode-coverage', sync)
    window.clearInterval(timer)
  }
}
