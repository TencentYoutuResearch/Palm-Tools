  const KODE_IMAGE_MIN_ZOOM = 0.5
  const KODE_IMAGE_MAX_ZOOM = 6
  const KODE_IMAGE_ZOOM_STEP = 0.25
  let kodeImageViewerState = null
  let kodeImageViewerSequence = 0
  const kodeImageViewerListeners = new Set()

  function subscribeKodeImageViewer(listener) {
    kodeImageViewerListeners.add(listener)
    return () => kodeImageViewerListeners.delete(listener)
  }

  function kodeImageViewerSnapshot() {
    return kodeImageViewerState
  }

  function openKodeImageViewer(image) {
    const src = typeof image?.src === 'string' ? image.src : ''
    if (!src) return
    const alt = typeof image.alt === 'string' && image.alt ? image.alt : kodeT('图片')
    const name = typeof image.name === 'string' && image.name ? image.name : alt
    kodeImageViewerState = { id: ++kodeImageViewerSequence, src, alt, name }
    for (const listener of kodeImageViewerListeners) listener()
  }

  function closeKodeImageViewer() {
    if (!kodeImageViewerState) return
    kodeImageViewerState = null
    for (const listener of kodeImageViewerListeners) listener()
  }

  function kodeImageEventElement(target) {
    return typeof Element !== 'undefined' && target instanceof Element ? target : null
  }

  function kodeImageClamp(value, min, max) {
    return Math.min(max, Math.max(min, value))
  }

  function kodeImagePreviewButton(target) {
    const button = target?.closest('button')
    if (!button || button.closest('.kode-image-viewer')) return null
    if (button.closest('[class*="avatar"], [data-avatar], .kode-avatar')) return null
    const images = button.querySelectorAll('img')
    if (images.length !== 1) return null
    const image = images[0]
    if (!(image.currentSrc || image.src)) return null
    if (button.matches('button[data-variant], .kode-attachment-image, .kode-file-media-button')) return image
    const scoped = button.closest('[data-slot="conversation.chat.flow"], .kode-remote-conversation, .kode-conversation-body, .kode-file-preview, .kode-attachment-previews')
    if (scoped && !button.textContent?.trim() && button.hasAttribute('title') && button.hasAttribute('aria-label')
      && image.loading === 'lazy' && image.decoding === 'async') return image
    return null
  }

  function KodeImageLightbox({ image, onClose }) {
    const overlayRef = useRef(null)
    const stageRef = useRef(null)
    const imageRef = useRef(null)
    const closeRef = useRef(null)
    const restoreFocusRef = useRef(null)
    const viewRef = useRef({ zoom: 1, tx: 0, ty: 0, fitWidth: 1, fitHeight: 1 })
    const dragRef = useRef(null)
    const gestureRef = useRef(null)
    const [zoomText, setZoomText] = useState('100%')

    const measure = useCallback(() => {
      const img = imageRef.current
      const stage = stageRef.current
      if (!img || !stage || !img.naturalWidth || !img.naturalHeight) return
      const availableWidth = Math.max(120, stage.clientWidth - 88)
      const availableHeight = Math.max(120, stage.clientHeight - 138)
      const fitScale = Math.min(availableWidth / img.naturalWidth, availableHeight / img.naturalHeight, 1)
      viewRef.current.fitWidth = Math.max(1, img.naturalWidth * fitScale)
      viewRef.current.fitHeight = Math.max(1, img.naturalHeight * fitScale)
      img.style.width = `${viewRef.current.fitWidth}px`
      img.style.height = `${viewRef.current.fitHeight}px`
    }, [])

    const clampPan = useCallback(() => {
      const view = viewRef.current
      if (view.zoom <= 1) {
        view.tx = 0
        view.ty = 0
        return
      }
      const stage = stageRef.current
      const maxX = Math.max(0, (view.fitWidth * view.zoom - (stage?.clientWidth ?? 0)) / 2 + 24)
      const maxY = Math.max(0, (view.fitHeight * view.zoom - (stage?.clientHeight ?? 0)) / 2 + 24)
      view.tx = kodeImageClamp(view.tx, -maxX, maxX)
      view.ty = kodeImageClamp(view.ty, -maxY, maxY)
    }, [])

    const applyTransform = useCallback(() => {
      const img = imageRef.current
      const view = viewRef.current
      if (img) {
        img.style.transform = `translate3d(${view.tx}px, ${view.ty}px, 0) scale(${view.zoom})`
        img.style.cursor = view.zoom > 1 ? (dragRef.current ? 'grabbing' : 'grab') : 'zoom-in'
      }
      setZoomText(`${Math.round(view.zoom * 100)}%`)
    }, [])

    const resetZoom = useCallback(() => {
      viewRef.current.zoom = 1
      viewRef.current.tx = 0
      viewRef.current.ty = 0
      applyTransform()
    }, [applyTransform])

    const zoomTo = useCallback((nextZoom, clientX, clientY) => {
      const view = viewRef.current
      const next = kodeImageClamp(nextZoom, KODE_IMAGE_MIN_ZOOM, KODE_IMAGE_MAX_ZOOM)
      if (Math.abs(next - view.zoom) < 0.0001) return
      const stage = stageRef.current
      const rect = stage?.getBoundingClientRect()
      const originX = clientX ?? (rect ? rect.left + rect.width / 2 : 0)
      const originY = clientY ?? (rect ? rect.top + rect.height / 2 : 0)
      const px = rect ? originX - (rect.left + rect.width / 2) : 0
      const py = rect ? originY - (rect.top + rect.height / 2) : 0
      const ratio = next / view.zoom
      view.tx = px - (px - view.tx) * ratio
      view.ty = py - (py - view.ty) * ratio
      view.zoom = next
      if (next <= 1) {
        view.tx = 0
        view.ty = 0
      } else {
        clampPan()
      }
      applyTransform()
    }, [applyTransform, clampPan])

    useEffect(() => {
      const overlay = overlayRef.current
      const img = imageRef.current
      if (!overlay || !img) return
      restoreFocusRef.current = typeof HTMLElement !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement : null
      const previousBodyOverflow = document.body.style.overflow
      document.body.style.overflow = 'hidden'
      closeRef.current?.focus?.({ preventScroll: true })
      if (img.complete) {
        measure()
        resetZoom()
      }

      const onWheel = event => {
        const target = kodeImageEventElement(event.target)
        if (target?.closest('.kode-image-viewer-toolbar') || target?.closest('.kode-image-viewer-close')) return
        event.preventDefault()
        if (gestureRef.current) return
        if (event.ctrlKey || event.metaKey) {
          const factor = kodeImageClamp(Math.exp(-event.deltaY * 0.008), 0.75, 1.35)
          zoomTo(viewRef.current.zoom * factor, event.clientX, event.clientY)
        } else if (viewRef.current.zoom > 1) {
          viewRef.current.tx -= event.deltaX
          viewRef.current.ty -= event.deltaY
          clampPan()
          applyTransform()
        }
      }
      const onGestureStart = event => {
        event.preventDefault()
        gestureRef.current = {
          startZoom: viewRef.current.zoom,
          clientX: event.clientX,
          clientY: event.clientY,
        }
      }
      const onGestureChange = event => {
        if (!gestureRef.current) return
        event.preventDefault()
        const scale = Number.isFinite(event.scale) && event.scale > 0 ? event.scale : 1
        zoomTo(gestureRef.current.startZoom * scale, gestureRef.current.clientX, gestureRef.current.clientY)
      }
      const onGestureEnd = event => {
        if (!gestureRef.current) return
        event.preventDefault()
        gestureRef.current = null
      }
      const onKeyDown = event => {
        if (event.defaultPrevented) return
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          onClose()
        } else if (event.key === '+' || event.key === '=') {
          event.preventDefault()
          zoomTo(viewRef.current.zoom + KODE_IMAGE_ZOOM_STEP)
        } else if (event.key === '-') {
          event.preventDefault()
          zoomTo(viewRef.current.zoom - KODE_IMAGE_ZOOM_STEP)
        } else if (event.key === '0') {
          event.preventDefault()
          resetZoom()
        } else if (event.key === 'Tab') {
          const controls = [...overlay.querySelectorAll('button:not([disabled])')]
          if (!controls.length) return
          const current = controls.indexOf(document.activeElement)
          const next = event.shiftKey
            ? (current <= 0 ? controls.length - 1 : current - 1)
            : (current === controls.length - 1 ? 0 : current + 1)
          event.preventDefault()
          controls[next]?.focus()
        }
      }
      const onResize = () => {
        measure()
        clampPan()
        applyTransform()
      }

      overlay.addEventListener('wheel', onWheel, { passive: false })
      window.addEventListener('gesturestart', onGestureStart, { passive: false })
      window.addEventListener('gesturechange', onGestureChange, { passive: false })
      window.addEventListener('gestureend', onGestureEnd, { passive: false })
      window.addEventListener('keydown', onKeyDown, true)
      window.addEventListener('resize', onResize)
      return () => {
        overlay.removeEventListener('wheel', onWheel)
        window.removeEventListener('gesturestart', onGestureStart)
        window.removeEventListener('gesturechange', onGestureChange)
        window.removeEventListener('gestureend', onGestureEnd)
        window.removeEventListener('keydown', onKeyDown, true)
        window.removeEventListener('resize', onResize)
        document.body.style.overflow = previousBodyOverflow
        restoreFocusRef.current?.focus?.({ preventScroll: true })
      }
    }, [image.id, measure, resetZoom, applyTransform, clampPan, zoomTo, onClose])

    const onImageLoad = useCallback(() => {
      measure()
      resetZoom()
    }, [measure, resetZoom])

    const onDoubleClick = event => {
      event.preventDefault()
      if (viewRef.current.zoom < 1.5) zoomTo(2, event.clientX, event.clientY)
      else resetZoom()
    }
    const onPointerDown = event => {
      if (viewRef.current.zoom <= 1 || event.button !== 0) return
      dragRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startTx: viewRef.current.tx,
        startTy: viewRef.current.ty,
      }
      event.currentTarget.setPointerCapture?.(event.pointerId)
      event.preventDefault()
      applyTransform()
    }
    const onPointerMove = event => {
      const drag = dragRef.current
      if (!drag || drag.pointerId !== event.pointerId) return
      viewRef.current.tx = drag.startTx + event.clientX - drag.startX
      viewRef.current.ty = drag.startTy + event.clientY - drag.startY
      clampPan()
      applyTransform()
    }
    const endDrag = event => {
      const drag = dragRef.current
      if (!drag || drag.pointerId !== event.pointerId) return
      dragRef.current = null
      event.currentTarget.releasePointerCapture?.(event.pointerId)
      applyTransform()
    }

    return h('div', {
      ref: overlayRef,
      className: 'kode-image-viewer',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': kodeT('图片预览'),
    },
      h('div', { className: 'kode-image-viewer-mask', onClick: onClose }),
      h('div', { className: 'kode-image-viewer-stage', ref: stageRef },
        h('img', {
          ref: imageRef,
          className: 'kode-image-viewer-image',
          src: image.src,
          alt: image.alt,
          draggable: false,
          onLoad: onImageLoad,
          onClick: event => event.stopPropagation(),
          onDoubleClick,
          onPointerDown,
          onPointerMove,
          onPointerUp: endDrag,
          onPointerCancel: endDrag,
        })),
      h('button', {
        ref: closeRef,
        type: 'button',
        className: 'kode-image-viewer-close',
        'aria-label': kodeT('关闭'),
        title: kodeT('关闭'),
        onClick: onClose,
      }, h(IconCloseOutlineRegular, { size: 18 })),
      h('div', { className: 'kode-image-viewer-toolbar', role: 'toolbar', 'aria-label': kodeT('图片预览') },
        h('button', {
          type: 'button',
          'aria-label': kodeT('缩小'),
          title: kodeT('缩小'),
          onClick: () => zoomTo(viewRef.current.zoom - KODE_IMAGE_ZOOM_STEP),
        }, '−'),
        h('button', {
          type: 'button',
          className: 'kode-image-viewer-percent',
          'aria-label': kodeT('适应窗口'),
          title: kodeT('适应窗口'),
          onClick: resetZoom,
        }, zoomText),
        h('button', {
          type: 'button',
          'aria-label': kodeT('放大'),
          title: kodeT('放大'),
          onClick: () => zoomTo(viewRef.current.zoom + KODE_IMAGE_ZOOM_STEP),
        }, h(IconPlusOutlineRegular, { size: 16 })),
        h('button', {
          type: 'button',
          className: 'kode-image-viewer-fit',
          'aria-label': kodeT('适应窗口'),
          title: kodeT('适应窗口'),
          onClick: resetZoom,
        }, h(IconRefreshOutlineRegular, { size: 14 }), h('span', null, kodeT('适应窗口'))))
    )
  }

  function KodeImageViewerHost() {
    const image = useSyncExternalStore(subscribeKodeImageViewer, kodeImageViewerSnapshot, kodeImageViewerSnapshot)
    if (!image) return null
    return createPortal(h(KodeImageLightbox, { key: image.id, image, onClose: closeKodeImageViewer }), document.body)
  }

  function installKodeImageZoom(ctx) {
    ctx.slots.inject('shell.overlay', () => ctx.slots.register({
      name: 'shell.overlay',
      id: 'kode-image-viewer',
    }, KodeImageViewerHost))
    ctx.effect(() => {
      let pointer = null
      const onPointerDown = event => {
        if (event.button !== 0) return
        pointer = { x: event.clientX, y: event.clientY, moved: false }
      }
      const onPointerMove = event => {
        if (!pointer || pointer.moved) return
        if (Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) > 4) pointer.moved = true
      }
      const onPointerCancel = () => { pointer = null }
      const onClick = event => {
        const start = pointer
        pointer = null
        if (event.detail !== 0 && start?.moved) return
        if (event.button !== 0) return
        const image = kodeImagePreviewButton(kodeImageEventElement(event.target))
        if (!image) return
        event.preventDefault()
        event.stopPropagation()
        openKodeImageViewer({ src: image.currentSrc || image.src, alt: image.alt || kodeT('图片'), name: image.alt || 'image' })
      }
      globalThis.window?.addEventListener?.('pointerdown', onPointerDown, true)
      globalThis.window?.addEventListener?.('pointermove', onPointerMove, true)
      globalThis.window?.addEventListener?.('pointercancel', onPointerCancel, true)
      globalThis.window?.addEventListener?.('click', onClick, true)
      return () => {
        globalThis.window?.removeEventListener?.('pointerdown', onPointerDown, true)
        globalThis.window?.removeEventListener?.('pointermove', onPointerMove, true)
        globalThis.window?.removeEventListener?.('pointercancel', onPointerCancel, true)
        globalThis.window?.removeEventListener?.('click', onClick, true)
      }
    }, 'kode.image-viewer-click')
  }
