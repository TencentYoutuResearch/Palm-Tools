// The opaque preview sandbox still permits navigation of the frame itself.
export function guardSubframeNavigation(contents, origin) {
  const guard = event => {
    if (event.isMainFrame !== false) return
    let url
    try { url = new URL(event.url) } catch { event.preventDefault(); return }
    if (url.protocol === 'data:' || url.protocol === 'blob:') return
    if (url.protocol === 'about:' && ['blank', 'srcdoc'].includes(url.pathname)) return
    if (url.protocol === 'kode-app:' && url.host === 'gui' && !url.username && !url.password) return
    if (['http:', 'https:'].includes(url.protocol) && url.origin === (typeof origin === 'function' ? origin() : origin) && !url.username && !url.password) return
    event.preventDefault()
  }
  contents.on('will-frame-navigate', guard)
  contents.on('will-redirect', guard)
}

// A preview shares the DSH login but never the privileged view preload.
export function previewAllowed(owner, raw) {
  if (owner.extension !== 'kode.new-ui' || owner.name !== 'dsh' || !owner.visible || owner.blocked) return false
  try {
    const url = new URL(raw)
    return ['http:', 'https:', 'blob:'].includes(url.protocol) && url.origin === owner.origin &&
      !url.username && !url.password
  } catch { return false }
}

export async function requestMedia(page, wc, permission, details, prompt) {
  const types = details.mediaTypes
  if (!page || permission !== 'media' || !details.isMainFrame || !Array.isArray(types) ||
      !types.length || types.some(type => !['audio', 'video'].includes(type))) return false
  const url = new URL(details.requestingUrl)
  if (url.protocol !== 'https:') return false
  const active = () => !wc.isDestroyed() && page.view.isVisible() && page.owner.visible && !page.owner.blocked &&
    wc.isFocused() && new URL(wc.getURL()).origin === url.origin
  if (!active() || page.prompting) return false
  page.prompting = true
  let navigated = false
  const invalidate = () => { navigated = true }
  wc.on('did-start-navigation', invalidate)
  try {
    const devices = types.map(type => type === 'audio' ? '麦克风' : '摄像头').join('和')
    const answer = await prompt({ type: 'question', message: url.origin + ' 请求使用' + devices,
      buttons: ['拒绝', '允许本次请求'], defaultId: 0, cancelId: 0, noLink: true })
    return answer.response === 1 && !navigated && active()
  } finally {
    page.prompting = false
    wc.removeListener('did-start-navigation', invalidate)
  }
}
