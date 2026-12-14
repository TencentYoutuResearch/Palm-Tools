  function SessionImages({ images, deviceId }) {
    const refs = Array.isArray(images) ? images.filter(image => /^[0-9a-f]{32}$/.test(image?.id)) : []
    if (!refs.length) return null
    return h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, marginBlock: 6 } },
      ...refs.map(image => {
        const query = new URLSearchParams({ id: image.id })
        const source = image.device_id || deviceId
        if (source) query.set('device_id', source)
        const url = '/api/kode/devices/image?' + query
        return h('button', {
          ...remoteMediaTrigger({ kind: 'image', url, name: image.id }),
          key: query.toString(), type: 'button', 'aria-label': '查看原图',
          onClick: () => {
            const dialog = document.createElement('dialog')
            dialog.setAttribute('aria-label', '图片预览')
            Object.assign(dialog.style, { width: '100vw', height: '100vh', maxWidth: 'none', maxHeight: 'none', margin: 0, background: 'rgba(0,0,0,.9)', color: 'white', border: 0, textAlign: 'center' })
            const preview = document.createElement('img')
            preview.src = url
            preview.alt = '会话图片'
            Object.assign(preview.style, { maxWidth: '95vw', maxHeight: '86vh', display: 'block', margin: 'auto', objectFit: 'contain' })
            const download = document.createElement('a')
            download.href = url
            download.download = image.id
            download.textContent = '下载原图'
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
          },
        }, h('img', { src: url, alt: '会话图片', loading: 'lazy', width: 112, height: 80, style: { objectFit: 'contain' } }))
      }),
    )
  }
