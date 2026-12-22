import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { compileFunction } from 'node:vm'

const source = await readFile(new URL('../browser.mjs', import.meta.url), 'utf8')
const viewsSource = await readFile(new URL('../views.mjs', import.meta.url), 'utf8')
const body = source
  .slice(source.indexOf('export function browserUrl('))
  .replace(/\bexport\s+(?=function|class)/g, '')
const viewBoundsSource = viewsSource.match(/export function viewBounds[\s\S]*?\n\}/)[0]
const viewBounds = compileFunction(`${viewBoundsSource.replace('export ', '')}\nreturn viewBounds`, [])()

function createHarness() {
  const extensionSession = {
    setPermissionRequestHandler() {},
    setPermissionCheckHandler() {},
  }
  const mocks = {
    requestMedia: async () => {},
    WebContentsView: class {},
    session: { fromPartition: () => extensionSession },
    dialog: { showMessageBox: async () => ({ response: 0 }) },
    viewBounds,
  }
  const { SidebarBrowser } = compileFunction(
    `${body}\nreturn { SidebarBrowser }`,
    Object.keys(mocks),
  )(...Object.values(mocks))
  const window = {
    contentView: {
      addChildView() {},
      removeChildView() {},
    },
  }
  const browser = new SidebarBrowser(window)
  let zoom = 1
  const owner = {
    extension: 'kode.new-ui',
    name: 'dsh',
    visible: true,
    blocked: false,
    view: {
      getBounds: () => ({ x: 100, y: 50, width: 1200, height: 800 }),
      webContents: {
        getZoomFactor: () => zoom,
        isDestroyed: () => false,
        send() {},
      },
    },
  }
  const pageView = {
    bounds: null,
    visible: false,
    webContents: {
      getURL: () => 'https://example.com/',
      getTitle: () => 'Example',
      isLoading: () => false,
      navigationHistory: { canGoBack: () => false, canGoForward: () => false },
    },
    setBounds(rect) { this.bounds = rect },
    setVisible(flag) { this.visible = flag },
  }
  const page = { id: 'page', owner, view: pageView, rect: null }
  browser.pages.set(page.id, page)
  return {
    browser,
    owner,
    page,
    setZoom: value => { zoom = value },
  }
}

test('sidebar browser converts CSS bounds to DIP using the owner zoom factor', async () => {
  const h = createHarness()

  h.setZoom(1.2)
  await h.browser.command(h.owner, 'bounds', {
    id: h.page.id,
    rect: { x: 100, y: 80, width: 400, height: 600 },
  })
  assert.deepEqual(h.page.view.bounds, { x: 220, y: 146, width: 480, height: 704 })
  assert.equal(h.page.view.visible, true)

  h.setZoom(1)
  await h.browser.command(h.owner, 'bounds', {
    id: h.page.id,
    rect: { x: 100, y: 80, width: 400, height: 600 },
  })
  assert.deepEqual(h.page.view.bounds, { x: 200, y: 130, width: 400, height: 600 })

  h.setZoom(0.8)
  await h.browser.command(h.owner, 'bounds', {
    id: h.page.id,
    rect: { x: 100, y: 80, width: 400, height: 600 },
  })
  assert.deepEqual(h.page.view.bounds, { x: 180, y: 114, width: 320, height: 480 })
})

test('sidebar browser hides a page whose scaled bounds fall outside its owner', async () => {
  const h = createHarness()
  h.setZoom(1.2)

  await h.browser.command(h.owner, 'bounds', {
    id: h.page.id,
    rect: { x: 100, y: 80, width: 400, height: 600 },
  })
  assert.equal(h.page.view.visible, true)

  await h.browser.command(h.owner, 'bounds', {
    id: h.page.id,
    rect: { x: 1200, y: 80, width: 400, height: 600 },
  })

  assert.equal(h.page.view.visible, false)
})
