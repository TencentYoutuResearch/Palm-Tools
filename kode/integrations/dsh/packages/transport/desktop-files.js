import { zipSync } from 'fflate/browser'

// Only walk entries supplied by Chromium for the current user gesture. Never
// give the renderer an IPC that archives arbitrary filesystem paths.
export async function archiveFolders(entries, active, limitMiB = 32) {
  const files = Object.create(null)
  let count = 0, bytes = 0
  async function visit(entry, prefix) {
    if (!active()) throw new Error('会话已切换，已取消上传。')
    if (++count > 1000) throw new Error('文件夹超过 1000 项，请手动压缩后上传。')
    if (!entry.name || /[/:\\]/.test(entry.name) || ['.', '..'].includes(entry.name)) throw new Error('文件名无效')
    const key = prefix + entry.name + (entry.isDirectory ? '/' : '')
    if (Object.hasOwn(files, key) || key.length > 4096) throw new Error('路径重复或过长，请分别上传。')
    if (entry.isDirectory) {
      files[key] = new Uint8Array()
      const reader = entry.createReader()
      while (true) {
        const children = await new Promise((resolve, reject) => reader.readEntries(resolve, reject))
        if (!children.length) break
        for (const child of children) await visit(child, key)
      }
    } else {
      const file = await new Promise((resolve, reject) => entry.file(resolve, reject))
      bytes += file.size
      if (bytes > limitMiB * 1024 * 1024) throw new Error(`文件夹超过 ${limitMiB} MiB，请手动压缩后上传。`)
      files[key] = new Uint8Array(await file.arrayBuffer())
    }
  }
  for (const entry of entries) await visit(entry, '')
  if (!active()) throw new Error('会话已切换，已取消上传。')
  return new File([zipSync(files, { level: 0 })], entries.length === 1 ? entries[0].name + '.zip' : 'folders.zip', { type: 'application/zip' })
}

export function desktopFiles(env, snapshot) {
  const desktop = env.kodeDesktop
  if (!desktop?.filePath) return {}
  let folders, disposed = false
  const ready = state => !disposed && !state.switching
  const local = () => ready(snapshot()) && snapshot().current === 'local'
  const bridge = { pathFor: file => local() ? desktop.filePath(file) : '' }
  const previous = env.__DSH_HOST_PATHS__
  if (!previous) env.__DSH_HOST_PATHS__ = bridge
  const capture = event => {
    const transfer = event.dataTransfer ?? event.clipboardData
    if (!transfer || local()) return
    const entries = Array.from(transfer.items, item => item.webkitGetAsEntry?.()).filter(entry => entry?.isDirectory)
    folders = entries
    setTimeout(() => { if (folders === entries) folders = undefined })
  }
  for (const type of ['paste', 'drop']) env.addEventListener(type, capture, true)
  return {
    dispose() {
      disposed = true
      for (const type of ['paste', 'drop']) env.removeEventListener(type, capture, true)
      if (env.__DSH_HOST_PATHS__ === bridge) delete env.__DSH_HOST_PATHS__
    },
    async pick() {
      const state = snapshot()
      if (!local()) return null
      const path = await desktop.pickDirectory()
      return local() && snapshot().revision === state.revision ? path : null
    },
    intake(add, files, directories, mounted) {
      const state = snapshot()
      if (!ready(state)) return '正在切换主机，请稍后重试。'
      if (local() || !directories?.size) return add(files, directories)
      const entries = folders
      if (!entries || entries.length !== directories.size ||
          [...directories].some((file, i) => file.name !== entries[i].name)) return '无法读取文件夹，请压缩为 ZIP 后上传。'
      const active = () => mounted() && ready(snapshot()) && snapshot().revision === state.revision && snapshot().current === state.current
      if (!env.confirm('将文件夹（含隐藏文件）打包为 ZIP 并上传到 SSH 主机 ' + state.current + '？')) return null
      void archiveFolders(entries, active).then(zip => {
        if (!active()) return
        const error = add([...files.filter(file => !directories.has(file)), zip])
        if (error) env.alert(error)
      }).catch(error => { if (active()) env.alert(error.message) })
      return null
    },
  }
}
