  /** Phone attachments arrive as `Attached file: <path>` lines; show the media instead of the host path. */
  const attachmentReferenceLine = /^\s*Attached file:\s*(.+kode-attachments[\\/][^\\/\r\n]+[\\/][^\\/\r\n]+)\s*$/
  const attachmentUploadId = /^[A-Za-z0-9_-]{8,64}$/
  const attachmentImageExt = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'heif', 'bmp', 'avif'])
  const attachmentVideoExt = new Set(['mov', 'mp4', 'm4v', 'avi', 'mkv', 'webm', '3gp'])
  const attachmentNamePattern = /^[A-Za-z0-9._-]{1,180}$/

  function attachmentKind(name) {
    const dot = name.lastIndexOf('.')
    const ext = dot < 0 ? '' : name.slice(dot + 1).toLowerCase()
    return attachmentImageExt.has(ext) ? 'image' : attachmentVideoExt.has(ext) ? 'video' : 'file'
  }
  function attachmentUrl(uploadId, name) {
    return '/api/kode/attachment?upload_id=' + encodeURIComponent(uploadId) + '&name=' + encodeURIComponent(name)
  }
  /** Split one text block into its visible text and previewable references. */
  function splitAttachmentText(text) {
    if (typeof text !== 'string' || !text.includes('Attached file:')) return { text, attachments: [] }
    const kept = [], attachments = []
    for (const line of text.split('\n')) {
      const match = attachmentReferenceLine.exec(line.trimRight())
      if (!match) { kept.push(line); continue }
      const parts = match[1].split(/[\\/]/).filter(Boolean)
      const name = parts.at(-1), uploadId = parts.at(-2)
      if (!attachmentUploadId.test(uploadId) || !attachmentNamePattern.test(name) || name.includes('..')) {
        kept.push(line)
        continue
      }
      attachments.push({ uploadId, name, path: match[1], kind: attachmentKind(name), src: attachmentUrl(uploadId, name) })
    }
    return { text: kept.join('\n').trimRight(), attachments }
  }
  function openAttachmentPreview(item) {
    if (item.kind === 'image') {
      openKodeImageViewer({ src: item.src, alt: item.name, name: item.name })
      return
    }
    const dialog = document.createElement('dialog')
    dialog.setAttribute('aria-label', '附件预览')
    Object.assign(dialog.style, { width: '100vw', height: '100vh', maxWidth: 'none', maxHeight: 'none', margin: 0, background: 'rgba(0,0,0,.9)', color: 'white', border: 0, textAlign: 'center' })
    const preview = document.createElement(item.kind === 'video' ? 'video' : 'img')
    preview.src = item.src
    if (item.kind === 'video') { preview.controls = true; preview.autoplay = true; preview.playsInline = true }
    else preview.alt = item.name
    Object.assign(preview.style, { maxWidth: '95vw', maxHeight: '86vh', display: 'block', margin: 'auto', objectFit: 'contain' })
    const download = document.createElement('a')
    download.href = item.src
    download.download = item.name
    download.textContent = '下载原文件'
    download.style.color = 'white'
    const close = document.createElement('button')
    close.type = 'button'
    close.textContent = '关闭'
    close.onclick = () => dialog.close()
    dialog.append(close, download, preview)
    dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close() })
    dialog.addEventListener('close', () => dialog.remove(), { once: true })
    document.body.append(dialog)
    dialog.showModal()
  }
  function AttachmentPreviews({ attachments, side, sessionId, renderFileIcon }) {
    if (!attachments?.length) return null
    // A human message keeps the previews on its own side of the conversation.
    return h('div', { className: 'kode-attachment-previews', 'aria-label': '附件预览', ...(side ? { 'data-side': side } : {}) },
      ...attachments.map(item => {
        const file = sessionId && item.path ? { ...item, sessionId, host: transport?.current ?? 'local' } : null
        const preview = item.open ?? (file ? () => openConversationPreview(file) : undefined)
        const trigger = item.trigger ?? (file ? remoteMediaTrigger(file, preview) : undefined)
        const key = `${item.uploadId}/${item.name}`
        if (item.kind === 'file' || item.kind === 'directory') {
          const onClick = preview ? event => {
            if (file && typeof maybeOpenLocalHtmlExternally === 'function' && maybeOpenLocalHtmlExternally(file, { event })) return
            return preview(event)
          } : undefined
          return h(onClick ? 'button' : 'span', { ...trigger, key, className: 'kode-attachment-chip', title: item.name, ...(onClick ? { type: 'button', onClick } : {}) },
            renderFileIcon ? renderFileIcon(item) : renderFileIcon ? renderFileIcon(item) : h('span', { 'aria-hidden': true }, '📎'), h('span', null, item.name))
        }
        if (item.kind === 'video') {
          return h('div', { ...trigger, key, className: 'kode-video-card' },
            h('video', { className: 'kode-attachment-video', src: item.src, controls: true, playsInline: true,
              preload: 'metadata', 'aria-label': item.name, title: item.name, width: 220 }),
            h('button', { ...trigger, type: 'button', onClick: preview ?? (() => openAttachmentPreview(item)), title: item.name }, item.name))
        }
        return h('button', { ...trigger, key, type: 'button', className: 'kode-attachment-image', 'aria-label': `查看 ${item.name}`,
          onClick: () => openKodeImageViewer({ src: item.src, alt: item.name, name: item.name }) },
          h('img', { src: item.src, alt: item.name, loading: 'lazy', width: 112, height: 80,
            style: { objectFit: 'cover' } }))
      }))
  }
