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
          onClick: () => openKodeImageViewer({ src: url, alt: '会话图片', name: image.id }),
        }, h('img', { src: url, alt: '会话图片', loading: 'lazy', width: 112, height: 80, style: { objectFit: 'contain' } }))
      }),
    )
  }
