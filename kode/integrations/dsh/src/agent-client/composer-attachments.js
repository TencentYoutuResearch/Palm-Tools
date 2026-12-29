  function releaseComposerAttachment(item) {
    item.controller.abort()
    if (item.previewUrl) URL.revokeObjectURL(item.previewUrl)
  }

  async function uploadComposerFile(item, scope, refresh) {
    const { signal } = item.controller
    const path = scope ? '/incognito/' + scope + '/attachments' : '/attachments'
    try {
      if (item.directory) item.file = await transport.archiveFolders([item.directory], () => !signal.aborted, 50)
      const file = item.file
      if (!file.size || file.size > 50 * 1024 * 1024) throw new Error(kodeT('附件上传失败'))
      const uploadId = crypto.randomUUID()
      for (let offset = 0; offset < file.size;) {
        const bytes = new Uint8Array(await file.slice(offset, offset + 512 * 1024).arrayBuffer())
        signal.throwIfAborted()
        let raw = ''
        for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192))
        const { data } = await paRequest(path, { method: 'POST', signal, body: {
          upload_id: uploadId, offset, name: file.name, size: file.size, data: btoa(raw),
        } })
        signal.throwIfAborted()
        offset += bytes.length
        if (data.received !== offset || (offset === file.size && !data.path)) throw new Error(kodeT('附件上传失败'))
        item.loaded = offset
        if (offset === file.size) {
          item.ref = { path: data.path, name: data.name, size: file.size, mime: file.type || 'application/octet-stream' }
          item.status = 'ready'
        }
        refresh()
      }
    } catch {
      if (!signal.aborted) { item.status = 'error'; refresh() }
    }
  }

  function useComposerAttachments(scope, active, setDraft, textareaRef) {
    const queues = useRef(new Map())
    const directories = useRef(new Map())
    const privateMedia = useRef(new Map())
    const dropPreviews = () => {
      for (const item of privateMedia.current.values()) if (item.src) URL.revokeObjectURL(item.src)
      privateMedia.current.clear()
    }
    const commit = () => {
      if (scope) for (const item of items) {
        const { path, name } = item.ref
        const kind = attachmentKind(name)
        privateMedia.current.set(path, {
          kind, name, uploadId: item.id,
          src: kind === 'file' ? undefined : URL.createObjectURL(item.file),
        })
      }
      clear()
    }
    const [, bump] = useState(0)
    const refresh = () => bump(value => value + 1)
    if (!queues.current.has(scope)) queues.current.set(scope, [])
    const items = queues.current.get(scope)
    const clear = () => {
      for (const item of items.splice(0)) releaseComposerAttachment(item)
      refresh()
    }
    useEffect(() => () => {
      for (const queue of queues.current.values()) queue.splice(0).forEach(releaseComposerAttachment)
      queues.current.clear()
    }, [])
    useEffect(() => () => {
      if (scope) {
        items.splice(0).forEach(releaseComposerAttachment)
        queues.current.delete(scope)
        dropPreviews()
      }
    }, [scope])
    const add = (files, folders = new Set(), dropped = false) => {
      for (const file of files) {
        const directory = folders.has(file)
        const path = dropped && !scope && !file.type.startsWith('image/') && window.__DSH_HOST_PATHS__?.pathFor(file)
        if (path && !/[\r\n"]/.test(path)) {
          const mention = directory || /\s/.test(path) ? '@"' + path + (directory ? '/' : '') + '"' : '@' + path
          setDraft(value => value + (value ? ' ' : '') + mention + ' ')
          continue
        }
        const item = {
          file, id: crypto.randomUUID(), controller: new AbortController(), status: 'uploading', loaded: 0,
          directory: directory ? directories.current.get(file.name) : null,
          kind: file.type.startsWith('image/') ? 'image' : 'file',
          previewUrl: file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined,
        }
        items.push(item)
        void uploadComposerFile(item, scope, refresh)
      }
      directories.current.clear()
      refresh()
    }
    useEffect(() => {
      if (!active) return
      const paste = event => {
        if (event.defaultPrevented || (event.target !== textareaRef.current && event.target?.closest?.('input,textarea,[contenteditable=true]'))) return
        const files = Array.from(event.clipboardData?.files ?? []).filter(file => /^(image|video)\//.test(file.type))
        if (files.length) { event.preventDefault(); add(files) }
      }
      const drop = event => {
        directories.current.clear()
        for (const item of event.dataTransfer?.items ?? []) {
          const entry = item.webkitGetAsEntry?.()
          if (entry?.isDirectory) directories.current.set(entry.name, entry)
        }
      }
      document.addEventListener('paste', paste, true)
      document.addEventListener('drop', drop, true)
      return () => {
        document.removeEventListener('paste', paste, true)
        document.removeEventListener('drop', drop, true)
        directories.current.clear()
      }
    }, [scope, active])
    return { items, add, clear, commit, privateMedia: privateMedia.current, blocked: items.some(item => !item.ref), slot: {
      attachments: [...items], canAcceptDrop: active,
      onAddFiles: (files, folders) => add(files, folders, true),
      onRemoveAttachment(id) {
        const index = items.findIndex(item => item.id === id)
        if (index >= 0) releaseComposerAttachment(items.splice(index, 1)[0])
        refresh()
      },
      onRetryFile(id) {
        const item = items.find(row => row.id === id)
        if (!item || item.status !== 'error') return
        item.status = 'uploading'
        item.loaded = 0
        refresh()
        void uploadComposerFile(item, scope, refresh)
      },
      uploadFailureText: () => kodeT('附件上传失败'),
    } }
  }

  // DSH's input bar exclusively owns conversation.input.attachments.
  function ComposerShell({ files: { slot }, children }) {
    const accepts = event => slot.canAcceptDrop && Array.from(event.dataTransfer.types).includes('Files')
    return h('div', {
      className: 'kode-pa-composer-shell', 'data-composer-card': '',
      onDragOver(event) { if (accepts(event)) event.preventDefault() },
      onDrop(event) {
        if (!accepts(event)) return
        event.preventDefault()
        event.stopPropagation()
        const files = [], folders = new Set()
        for (const item of event.dataTransfer.items) {
          const file = item.getAsFile()
          if (!file) continue
          files.push(file)
          if (item.webkitGetAsEntry?.()?.isDirectory) folders.add(file)
        }
        slot.onAddFiles(files, folders)
      },
    }, slot.attachments.map(item => h('div', {
      key: item.id, style: { display: 'flex', alignItems: 'center', gap: 8 },
    },
    item.previewUrl && h('img', { src: item.previewUrl, alt: '', width: 32, height: 32 }),
    h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, item.file.name),
    item.status === 'uploading' && h('progress', { value: item.loaded, max: item.file.size }),
    item.status === 'error' && h('button', {
      type: 'button', title: slot.uploadFailureText(), onClick: () => slot.onRetryFile(item.id),
    }, kodeT('重试')),
    h('button', { type: 'button', 'aria-label': kodeT('删除'), onClick: () => slot.onRemoveAttachment(item.id) }, '×'))),
    children)
  }

  function splitPaUserMessage(text, privateMedia) {
    if (!privateMedia) return splitAttachmentText(text)
    const kept = [], attachments = []
    for (const line of text.split('\n')) {
      const file = line.startsWith('Attached file: ') && privateMedia.get(line.slice(15))
      if (file) attachments.push(file)
      else kept.push(line)
    }
    return { text: kept.join('\n').trimEnd(), attachments }
  }
