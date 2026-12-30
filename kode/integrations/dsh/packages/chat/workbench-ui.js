/** Chat host bindings for the shared usage island and legacy header jobs. */
const KodeTokenIsland = (...args) => renderUsageIsland(react, react_dom, _deepseek_ai_dsh_client_ui_primitives, ...args)

// Keep reconciliation and commit errors inside this overlay. The outer DSH
// slot boundary can permanently abdicate an entry after a single failure.
let IslandBoundary
function RecoverableIsland(props) {
  IslandBoundary ??= class extends react.Component {
    state = { failed: false }
    delay = 500
    static getDerivedStateFromError() { return { failed: true } }
    componentDidCatch() {
      this.timer = setTimeout(() => this.setState({ failed: false }), this.delay)
      this.delay = Math.min(30000, this.delay * 2)
    }
    componentWillUnmount() { clearTimeout(this.timer) }
    render() { return this.state.failed ? null : react.createElement(KodeTokenIsland, this.props) }
  }
  return react.createElement(IslandBoundary, props)
}

/** The island is inlined beside plain React.createElement, so bind the `kode`
 * dictionaries the Client registers (src/agent-client/locale.js) at this seat.
 * bind() is stable and resolves the active language at call time; the revision
 * subscription also picks up dictionaries registered after this activation. */
function kodeIslandLocale(ctx) {
  const locale = ctx?.locale
  if (!locale || typeof locale.bind !== 'function' || typeof locale.subscribe !== 'function') return null
  return { t: locale.bind('kode'), subscribe: locale.subscribe.bind(locale), revision: () => locale.getSnapshot?.().revision ?? 0 }
}

function placeWorkbenchJobs(ctx) {
  const actions = 'conversation.session.header.actions'
  const targets = new Map()
  const listeners = new Set()
  const subscribe = listener => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  function JobsAnchor({ sessionId }) {
    const ref = react.useCallback(node => {
      const next = node ?? undefined
      if (targets.get(sessionId) === next) return
      if (next) targets.set(sessionId, next)
      else targets.delete(sessionId)
      for (const listener of listeners) listener()
    }, [sessionId])
    return react.createElement('div', { ref, 'data-kode-header-jobs': '' })
  }
  // Older hosts only have the job-list header seat. The modern DSH session
  // panel owns its toggle, indicator, roster, and output streaming.
  ctx.slots.inject(actions, () => ctx.slots.register({ name: actions, id: 'kode-header-jobs', order: -105 }, JobsAnchor))

  ctx.slots.inject(actions, () => {
    let entry, original, wrapper
    const restore = () => { if (entry && entry.component === wrapper) entry.component = original }
    const install = () => {
      const next = ctx.slots.entries(actions).find(candidate => candidate.options.id === 'job-list')
      if (next === entry) return
      restore()
      entry = next
      if (!entry) return
      const native = original = entry.component
      wrapper = props => {
        const getTarget = react.useCallback(() => targets.get(props.sessionId), [props.sessionId])
        const target = react.useSyncExternalStore(subscribe, getTarget)
        const control = react.createElement(native, props)
        return target ? react_dom.createPortal(control, target) : control
      }
      entry.component = wrapper
    }
    const unsubscribe = ctx.slots.subscribe(actions, install)
    install()
    return () => { unsubscribe(); restore() }
  })
}
function installWorkbenchUi(ctx) {
  placeWorkbenchJobs(ctx)
  const islandLocale = kodeIslandLocale(ctx)
  // Tauri has a separate monitor window. Electron leaves this component in
  // DSH, which can host it in a native popup when the platform supports one.
  const embedded = typeof document !== 'undefined' && document.documentElement?.hasAttribute('data-kode-embed')
  if (!embedded || globalThis.kodeDesktop) {
    ctx.inject(['kodeActivity', 'kodeInterface'], scope => scope.slots.inject('shell.overlay', () => scope.slots.register({ name: 'shell.overlay', id: 'kode-token-island', order: 10, inject: () => ({ activity: scope.get('kodeActivity'), appearance: scope.get('kodeInterface'), locale: islandLocale }) }, RecoverableIsland)))
  }
  ctx.effect(() => {
    const style = document.createElement('style')
    style.dataset.kodeWorkbench = ''
    style.textContent = usageIslandStyle + `
.kode-background-tasks{box-sizing:border-box;display:flex;align-items:center;flex:none;min-width:0;width:calc(100% - var(--dsh-composer-side-clearance,16px) - var(--dsh-composer-side-clearance,16px));max-width:var(--dsh-composer-card-max-width,calc(var(--dsh-chat-content-width,748px) + 32px));margin:0 auto;padding:4px 0 8px}
[data-kode-header-jobs]{display:contents}
[data-chat-aside]{position:absolute;inset:0 0 auto;z-index:9;height:0;pointer-events:none;container-type:inline-size;margin-inline-end:calc(-1 * var(--dsh-chat-end-inset,0px));transition:margin-inline-end var(--dsh-chat-end-reserve-transition,0s);--dsh-chat-aside-gutter:calc(var(--dsh-chat-end-inset,0px) + max(0px,(100% - var(--dsh-chat-end-inset,0px) - var(--dsh-chat-content-width,100%)) / 2))}
[data-chat-aside]:has([data-session-panel-moving]){transition:margin-inline-end 160ms cubic-bezier(.4,0,.2,1)}
[data-conversation-scroll] [data-chat-aside]{position:sticky}
@media(prefers-reduced-transparency:reduce){body,html[data-platform='darwin'] body,body[data-ds-dark-theme],html[data-platform='darwin'] body[data-ds-dark-theme]{--dsw-menu-backdrop-filter:none;--dsw-menu-surface-fill:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-base));--dsw-specific-menu:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-base))}}
@media(prefers-contrast:more){body,html[data-platform='darwin'] body,body[data-ds-dark-theme],html[data-platform='darwin'] body[data-ds-dark-theme]{--dsw-menu-backdrop-filter:none;--dsw-menu-surface-fill:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-base));--dsw-specific-menu:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-base))}[data-kode-user-bubble]{border:1px solid var(--dsw-alias-appearance-selected-border,color-mix(in srgb,var(--dsw-alias-label-primary) 46%,var(--dsw-alias-bg-base)))}}
`
    document.head.append(style)
    return () => style.remove()
  }, 'kode.workbench-ui')
}
