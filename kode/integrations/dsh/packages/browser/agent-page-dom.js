// Only this fixed function runs in the page. Command data is passed as JSON; the agent cannot provide a script or selector.
export function pageOperation({ action, expected, ref, snapshotId, text, direction }) {
  const url = location.href
  const documentId = performance.timeOrigin
  if (expected && (url !== expected.url || expected.documentId !== undefined && documentId !== expected.documentId)) return { changed: true }
  const clean = (value, limit) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit)
  const selector = 'a[href], button, input:not([type=hidden]), select, textarea, summary, [contenteditable=true], [role=button], [role=link], [role=checkbox], [role=menuitem], [role=tab], [role=textbox]'
  const visible = element => element.getClientRects().length &&
    getComputedStyle(element).visibility === 'visible' && !element.closest('[inert], [aria-hidden=true]')
  const controls = () => {
    const root = document.body ?? document.documentElement
    if (!root) return []
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT)
    const elements = []
    for (let visited = 0; visited < 10000 && elements.length < 100; visited++) {
      const element = walker.nextNode()
      if (!element) break
      if (element.matches(selector) && visible(element)) elements.push(element)
    }
    return elements
  }
  const identity = element => {
    const role = clean(element.getAttribute('role') || element.localName, 30)
    const label = clean(element.getAttribute('aria-label') || [...(element.labels ?? [])].map(item => item.textContent).join(' ') || element.innerText || element.getAttribute('placeholder') || element.getAttribute('title') || element.getAttribute('name'), 140)
    const identity = [role, label, element.id, element.getAttribute('name'), element.getAttribute('type'), element.getAttribute('href')].map(value => clean(value, 240)).join('\n')
    return { role, label, identity }
  }
  const registry = Symbol.for('kode.sidebar.browser.snapshot')
  if (action === 'snapshot') {
    const elements = controls()
    Object.defineProperty(window, registry, { value: { snapshotId, targets: elements.map(element => new WeakRef(element)) }, configurable: true })
    return {
      title: clean(document.title, 300), text: document.body?.innerText?.slice(0, 14000) ?? '',
      url, documentId, elements: elements.map(identity),
    }
  }
  if (action === 'scroll') {
    const amount = Math.round(innerHeight * .8)
    window.scrollBy(0, direction === 'up' ? -amount : amount)
    return { ok: true }
  }
  if (action === 'press') return { ok: true }
  const snapshot = window[registry]
  const element = ref
    ? (snapshot?.snapshotId === ref.snapshotId ? snapshot.targets[ref.index]?.deref() : undefined)
    : document.activeElement
  if (!(element instanceof HTMLElement) || !element.isConnected || ref && (!visible(element) || identity(element).identity !== ref.identity)) return { changed: true }
  if (element.matches(':disabled, [aria-disabled=true]')) return { error: 'The browser control is disabled.' }
  if (action === 'click') {
    if (!ref || element.matches('input[type=file]')) return { error: 'The selected browser control cannot be clicked.' }
    element.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    element.focus({ preventScroll: true })
    element.click()
    return { ok: true }
  }
  if (!element.matches('textarea:not([readonly]), input:not([readonly]):is([type=text],[type=password],[type=email],[type=search],[type=url],[type=tel],[type=number],:not([type])), [contenteditable=true]')) {
    return { error: 'Select an editable browser control before typing.' }
  }
  element.focus()
  if (!document.execCommand('insertText', false, text)) return { error: 'The browser control did not accept the text.' }
  return { ok: true }
}
