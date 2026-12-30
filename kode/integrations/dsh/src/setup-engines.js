export function shouldShowSetup(state) {
  return state?.onboardingCompleted === false && state.hasBots === false && state.hasWorkspaces === false
}
export function setupEngines(profiles, states) {
  const setupOrder = ['claude', 'codex', 'gemini', 'cursor', 'codebuddy', 'opencode', 'kimi', 'antigravity']
  return profiles.filter(p => setupOrder.includes(p.type)).map(p => {
    const info = states[p.id]
    return { ...p, info, rank: info?.installed ? (info.login === 'signed-in' ? 0 : 1) : 2 }
  }).sort((a, b) => a.rank - b.rank || setupOrder.indexOf(a.type) - setupOrder.indexOf(b.type))
}
