  /**
   * Lexical appends a zero-width composition sentinel to the node being
   * composed. A pasted draft can keep literal newlines in that node; when it
   * ends with `\n`, the sentinel becomes a real extra line box until
   * composition ends, so the composer jumps by one line. Cancel only that
   * transient line against the composer's last stable height while preserving
   * genuine wrapped-content growth.
   */
  var composerHeightGuard = (() => {
    const TRAILING_SENTINEL_RE = /\n[\u00a0\u200b]$/
    const SCROLL_SELECTOR = '[data-input-scroll]'
    const OFFSET_ATTRIBUTE = 'data-kode-composer-trailing-sentinel'
    const OFFSET_VARIABLE = '--kode-composer-sentinel-offset'

    /** The final rendered text node, or null when a line break/decorator follows it. */
    function lastTextNode(root) {
      let node = root?.lastChild ?? null
      while (node) {
        if (node.nodeType === 3) {
          if (node.nodeValue) return node
        } else if (node.nodeType === 1) {
          if (String(node.nodeName).toUpperCase() === 'BR' || node.hasAttribute?.('data-lexical-decorator')) return null
          if (node.lastChild) { node = node.lastChild; continue }
        }
        while (node && !node.previousSibling) {
          if (node === root) return null
          node = node.parentNode
        }
        if (!node || node === root) return null
        node = node.previousSibling
      }
      return null
    }

    function hasTrailingSentinel(root) {
      const last = lastTextNode(root)
      return Boolean(last && typeof last.nodeValue === 'string' && TRAILING_SENTINEL_RE.test(last.nodeValue))
    }

    function trailingSentinelOffset(stableHeight, currentHeight, lineHeight) {
      if (![stableHeight, currentHeight, lineHeight].every(Number.isFinite) || lineHeight <= 0) return 0
      return Math.min(lineHeight, Math.max(0, currentHeight - stableHeight))
    }

    function install(editor) {
      if (!editor || typeof MutationObserver !== 'function') return undefined
      let root = null
      let observer = null
      let resizeObserver = null
      let observedScroll = null
      let stableHeight = null
      let adjustedScroll = null

      const heightOf = scroll => {
        const height = scroll?.getBoundingClientRect?.().height
        return Number.isFinite(height) ? height : null
      }
      const clear = () => {
        const scroll = adjustedScroll
        adjustedScroll = null
        if (!scroll) return
        scroll.removeAttribute?.(OFFSET_ATTRIBUTE)
        scroll.style?.removeProperty?.(OFFSET_VARIABLE)
      }
      const scrollOf = () => root?.closest?.(SCROLL_SELECTOR) ?? null
      const bindScroll = scroll => {
        if (scroll === observedScroll) return
        resizeObserver?.disconnect?.()
        resizeObserver = null
        observedScroll = scroll
        stableHeight = heightOf(scroll)
        if (scroll && typeof ResizeObserver === 'function') {
          resizeObserver = new ResizeObserver(() => {
            if (root?.hasAttribute?.('data-composer-composing')) sync()
            else stableHeight = heightOf(scroll)
          })
          resizeObserver.observe(scroll)
        }
      }
      const sync = () => {
        const scroll = scrollOf()
        if (adjustedScroll && adjustedScroll !== scroll) clear()
        if (!root?.isConnected || !scroll) { clear(); return }
        bindScroll(scroll)
        if (!root.hasAttribute('data-composer-composing')) {
          clear()
          stableHeight = heightOf(scroll)
          return
        }
        if (!hasTrailingSentinel(root)) { clear(); return }
        const view = root.ownerDocument?.defaultView
        const lineHeight = parseFloat(view?.getComputedStyle?.(root)?.lineHeight ?? '')
        const offset = trailingSentinelOffset(stableHeight, heightOf(scroll), lineHeight)
        if (!(offset > 0)) { clear(); return }
        adjustedScroll = scroll
        if (!scroll.hasAttribute(OFFSET_ATTRIBUTE)) scroll.setAttribute(OFFSET_ATTRIBUTE, '')
        const value = `-${offset}px`
        if (scroll.style?.getPropertyValue?.(OFFSET_VARIABLE) !== value) scroll.style?.setProperty?.(OFFSET_VARIABLE, value)
      }
      const bind = next => {
        if (root === next) return
        observer?.disconnect()
        clear()
        resizeObserver?.disconnect?.()
        resizeObserver = null
        observedScroll = null
        stableHeight = null
        root = next ?? null
        if (!root) return
        observer = new MutationObserver(sync)
        observer.observe(root, {
          subtree: true, childList: true, characterData: true,
          attributes: true, attributeFilter: ['data-composer-composing'],
        })
        sync()
      }
      const unregister = typeof editor.registerRootListener === 'function'
        ? editor.registerRootListener(bind)
        : (bind(editor.getRootElement?.()), undefined)
      if (!root) bind(editor.getRootElement?.())
      return () => {
        unregister?.()
        bind(null)
      }
    }

    return { install, lastTextNode, hasTrailingSentinel, trailingSentinelOffset }
  })()
