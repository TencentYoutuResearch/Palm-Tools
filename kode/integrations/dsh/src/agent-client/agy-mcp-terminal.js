  function AgyMcpTerminal({ target, onClose }) {
    const { id, host, plugin, name, hostName } = target
    const element = useRef(null)
    const [error, setError] = useState(''), [ready, setReady] = useState(false), [ended, setEnded] = useState(false)
    useEffect(() => {
      const stop = new AbortController(), key = { terminalId: id }
      let term, timer, observer, input, resizeRaf = 0, resizeDebounce = 0, closed = false, writes = Promise.resolve()
      const asset = kind => {
        const path = `/api/kode/agent-hub?terminal_asset=${kind}`
        return transport ? transport.path(path, host) : path
      }
      const css = document.createElement('link')
      const styles = new Promise((resolve, reject) => {
        css.onload = resolve
        css.onerror = () => reject(new Error('无法加载终端样式。'))
        stop.signal.addEventListener('abort', () => resolve(), { once: true })
      })
      css.rel = 'stylesheet'; css.href = asset('css'); document.head.append(css)
      const call = (action, fields = {}) => hubCall({ action, ...key, ...fields }, host, undefined, stop.signal)
      const release = () => hubCall({ action: 'mcp-terminal-close', ...key }, host).catch(() => {})
      const cancelPendingResize = () => {
        if (resizeRaf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(resizeRaf)
        resizeRaf = 0
        clearTimeout(resizeDebounce)
        resizeDebounce = 0
      }
      const fail = err => {
        if (stop.signal.aborted) return
        closed = true; stop.abort(); clearTimeout(timer); cancelPendingResize()
        setError(err.message || '无法连接授权终端。')
        void release()
      }
      const readTermTheme = () => {
        const dark = document.body?.hasAttribute?.('data-ds-dark-theme')
        const style = element.current && typeof getComputedStyle === 'function' ? getComputedStyle(element.current) : null
        const background = style?.getPropertyValue?.('--kode-term-bg')?.trim() || (dark ? '#0e121b' : '#f6f8fc')
        const foreground = style?.getPropertyValue?.('--kode-term-fg')?.trim() || (dark ? '#e2e8f0' : '#1e293b')
        return { background, foreground, cursor: foreground }
      }
      const load = async () => {
        const [{ Terminal }, { FitAddon }] = await Promise.all([import(asset('js')), import(asset('fit')), styles])
        if (stop.signal.aborted || !element.current) return
        term = new Terminal({
          cols: 90, rows: 24, fontSize: 13, scrollback: 150, cursorBlink: true,
          theme: readTermTheme(),
          linkHandler: { activate(_event, href) {
            try {
              const url = new URL(href)
              if (url.protocol === 'https:' && !url.username && !url.password) window.open(url.href, '_blank', 'noopener,noreferrer')
            } catch { /* Only open HTTPS authorization links. */ }
          } },
        })
        const fit = new FitAddon()
        term.loadAddon(fit)
        term.open(element.current)
        // Let agy consume its menu keys. The dialog still has separate close buttons.
        term.textarea?.setAttribute('aria-label', 'Antigravity 授权终端输入')
        term.attachCustomKeyEventHandler(event => !(event.key === 'Tab' && event.shiftKey))
        const terminalKey = event => {
          if (event.key === 'Escape' || (event.key === 'Tab' && !event.shiftKey)) event.stopPropagation()
        }
        term.textarea?.addEventListener('keydown', terminalKey)
        input = term.onData(text => {
          if (closed || stop.signal.aborted) return
          writes = writes.then(() => stop.signal.aborted ? undefined : call('mcp-terminal-write', { text })).catch(fail)
        })
        let sentCols = term.cols, sentRows = term.rows
        const applyFit = () => {
          resizeRaf = 0
          if (closed || stop.signal.aborted) return
          const size = fit.proposeDimensions()
          if (!size) return
          const cols = Math.max(20, Math.min(250, size.cols)), rows = Math.max(8, Math.min(80, size.rows))
          if (cols !== term.cols || rows !== term.rows) term.resize(cols, rows)
          clearTimeout(resizeDebounce)
          if (cols === sentCols && rows === sentRows) { resizeDebounce = 0; return }
          // subsecond-timer: event debounce - coalesce xterm ResizeObserver bursts before sending mcp-terminal-resize
          resizeDebounce = setTimeout(() => {
            resizeDebounce = 0
            if (closed || stop.signal.aborted) return
            if (cols === sentCols && rows === sentRows) return
            sentCols = cols; sentRows = rows
            void call('mcp-terminal-resize', { cols, rows }).catch(fail)
          }, 100)
        }
        const scheduleResize = () => {
          if (closed || stop.signal.aborted) return
          if (typeof requestAnimationFrame !== 'function') { applyFit(); return }
          if (resizeRaf) return
          resizeRaf = requestAnimationFrame(applyFit)
        }
        applyFit()
        if (typeof ResizeObserver !== 'undefined') {
          observer = new ResizeObserver(scheduleResize)
          observer.observe(element.current)
        }
        let offset = 0
        const read = async () => {
          const result = await call('mcp-terminal-read', { offset })
          if (stop.signal.aborted) return
          if (result.reset) term.reset()
          if (result.output) term.write(result.output)
          offset = result.offset
          if (result.done) { closed = true; setEnded(true) }
          else timer = setTimeout(() => void read().catch(fail), 200)
        }
        setReady(true); term.focus()
        await read()
      }
      void load().catch(fail)
      return () => {
        stop.abort(); clearTimeout(timer); cancelPendingResize(); observer?.disconnect(); input?.dispose(); term?.dispose(); css.remove()
        void release()
      }
    }, [host, id])
    const stateTone = error ? 'error' : ended ? 'idle' : ready ? 'ok' : 'syncing'
    const stateTagTone = error ? 'danger' : ended ? 'neutral' : ready ? 'success' : 'info'
    const stateLabel = error ? '连接异常' : ended ? '已结束' : ready ? '终端运行中' : '正在连接…'
    const statusBadge = typeof KodeTag === 'function'
      ? h(KodeTag, { tone: stateTagTone, size: 'xs' }, stateLabel)
      : h('strong', null, stateLabel)
    const targetBadge = typeof KodeTag === 'function'
      ? h(KodeTag, { tone: 'neutral', size: 'xs', mono: true }, `${plugin} / ${name}`)
      : h('span', { className: 'kode-hub-mono-pill is-muted' }, `${plugin} / ${name}`)
    const tipText = '若授权链接没有自动打开，可点击链接，或复制到本机浏览器。完成后按 agy 提示粘贴授权码。'
    return h(Modal, {
      open: true,
      title: 'Antigravity MCP 授权',
      description: `${hostName} · ${plugin} · ${name}`,
      className: 'kode-agy-mcp-dialog',
      closeLabel: '关闭',
      onClose,
      footer: h('div', { className: 'kode-hub-dialog-footer' },
        h('span', { className: 'kode-config-note kode-agy-mcp-foot-note', role: ended ? 'status' : undefined },
          ended ? '授权终端已结束，关闭后将自动刷新状态。' : '完成授权后关闭窗口，系统将自动刷新 MCP 状态。'),
        h(Button, { type: 'button', size: 'sm', variant: ended ? 'primary' : 'outline', onClick: onClose }, '关闭')),
    },
      h('div', { className: 'kode-agy-mcp-banner', 'data-state': stateTone },
        h('div', { className: 'kode-agy-mcp-status-row' },
          h('span', { className: 'kode-memory-status-dot', 'data-tone': stateTone, 'aria-hidden': true }),
          statusBadge,
          targetBadge),
        h('p', { className: 'kode-config-note' }, '若 agy 询问是否信任目录，可确认这次授权的临时空目录。在 /plugin 的 Installed 列表中展开插件，选择 Sign in。若未进入列表，输入 /plugin。')),
      !ready && !error && h(LoadingStatus, { label: '正在打开 agy 授权终端…' }),
      h('div', { className: 'kode-agy-mcp-terminal-frame' },
        h('div', { className: 'kode-agy-mcp-terminal', ref: element, 'aria-label': 'Antigravity 授权终端' })),
      typeof KodeInlineAlert === 'function'
        ? h(KodeInlineAlert, { tone: 'info', text: tipText, className: 'kode-agy-mcp-tip' })
        : h('p', { className: 'kode-config-note kode-agy-mcp-tip' }, tipText),
      typeof KodeInlineAlert === 'function'
        ? h(KodeInlineAlert, { tone: 'error', text: error })
        : h(Failure, { text: error }))
  }
