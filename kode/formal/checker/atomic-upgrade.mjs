const advance = {
  idle: 'staged', staged: 'stopping', stopping: 'swapped', swapped: 'restarted', restarted: 'verified',
}
const terminal = phase => ['verified', 'rollback'].includes(phase)

const model = {
  initial: { phase: 'idle', busy: false, crashed: false, restarts: 0, swapWhileBusy: false, sha: 'old' },
  *next(s, mutation) {
    if (terminal(s.phase)) return
    if (s.crashed) {
      yield ['wake', { crashed: false, restarts: Math.min(2, s.restarts + Number(mutation === 'restart-twice' && s.phase === 'restarted')) }]
      return
    }
    yield ['sibling-busy', { busy: true }]
    yield ['sibling-idle', { busy: false }]
    if (s.phase !== 'idle') {
      yield ['crash', { crashed: true }]
      yield ['rollback', { phase: 'rollback', sha: 'old' }]
    }
    if (['staged', 'stopping'].includes(s.phase) && s.busy) return
    const phase = advance[s.phase]
    yield [phase, {
      phase,
      restarts: s.restarts + Number(phase === 'restarted'),
      swapWhileBusy: s.swapWhileBusy || (phase === 'swapped' && s.busy),
      sha: phase === 'swapped' ? 'target' : s.sha,
    }]
  },
  invariants: {
    NeverRestartTwice: s => s.restarts <= 1,
    NoSwapWhileSiblingBusy: s => !s.swapWhileBusy,
    CrashAlwaysRecoverable: s => !s.crashed || [...model.next(s)].some(([action, next]) => action === 'wake' && !next.crashed),
    VerifiedMatchesTargetSha: s => s.phase !== 'verified' || s.sha === 'target',
  },
}

export default model
