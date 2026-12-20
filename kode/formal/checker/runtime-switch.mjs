const history = ['foreground', 'background-a', 'background-b']

export default {
  initial: { mode: 'dsh', history, pty: [], cold: [], backoff: [], alerts: [] },
  *next(s, mutation) {
    if (s.mode === 'dsh') {
      yield ['switch', { mode: 'tui', pty: mutation === 'eager-pty' ? history : history.slice(0, 1),
        cold: mutation === 'eager-pty' ? [] : history.slice(1) }]
      return
    }
    for (const id of s.cold) {
      if (!s.backoff.includes(id)) {
        yield [`select:${id}`, { pty: history.filter(item => item === id || s.pty.includes(item)), cold: s.cold.filter(item => item !== id) }]
      }
    }
    for (const id of s.pty) {
      const pty = s.pty.filter(item => item !== id)
      yield [`exit:2999ms:0:${id}`, { pty, backoff: history.filter(item => item === id || s.backoff.includes(item)) }]
      yield [`exit:3000ms:0:${id}`, { pty }]
      yield [`exit:2999ms:1:${id}`, { pty, alerts: history.filter(item => item === id || s.alerts.includes(item)) }]
    }
  },
  invariants: {
    AtMostOnePtyOnSwitch: (s, _, action) => action !== 'switch' || s.pty.length <= 1,
    NoSpawnStormAfterFastExit: s => s.backoff.every(id => !s.pty.includes(id)),
    ZeroTurnExitNoWatchAlert: (s, previous, action) => !action.startsWith('exit:') ||
      action.split(':')[2] !== '0' || s.alerts.length === previous.alerts.length,
  },
}
