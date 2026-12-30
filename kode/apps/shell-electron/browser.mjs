import { startBrowserCdpProxy } from './browser-cdp-proxy.mjs'
import { requestMedia } from './web-policy.mjs'
/** User-facing and agent-controlled embedded Chromium pages.
 * Keeps sandbox: true, contextIsolation: true, nodeIntegration: false and runs
 * only fixed, whitelisted DOM operations inside an isolated world. */
import { WebContentsView, session, dialog } from 'electron'
import { viewBounds } from './views.mjs'

export function browserUrl(raw, forbiddenOrigins = []) {
  let url
  try {
    if (typeof raw === 'string' && raw.length <= 8192) url = new URL(raw)
  } catch {}
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw browserError('INVALID_URL', 'INVALID_URL：侧栏浏览器仅支持不含账号密码的 HTTP(S) 网址。')
  }
  if (forbiddenOrigins.some(origin => matchesBrowserOrigin(url, origin))) {
    throw browserError('FORBIDDEN_ORIGIN', 'FORBIDDEN_ORIGIN：不允许在侧栏浏览器中访问 DSH 应用自身地址。', {
      url: sanitizeUrl(url.href),
    })
  }
  return url.href
}

// WHATWG URL canonicalizes [::ffff:127.0.0.1] to [::ffff:7f00:1].
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '[::ffff:7f00:1]'])

function matchesBrowserOrigin(url, origin) {
  if (url.origin === origin) return true
  if (!LOOPBACK_HOSTS.has(url.hostname.replace(/\.$/, ''))) return false
  let other
  try { other = new URL(origin) } catch { return false }
  if (!LOOPBACK_HOSTS.has(other.hostname.replace(/\.$/, '')) || !['http:', 'https:'].includes(other.protocol)) return false
  const port = value => value.port || (value.protocol === 'https:' ? '443' : '80')
  return port(url) === port(other)
}

const PERSISTENT_PARTITION = 'persist:kode-sidebar-browser'
const AGENT_ISOLATED_WORLD_ID = 1001
const DEFAULT_OFFSCREEN_VIEWPORT = { width: 1280, height: 800 }
const DEFAULT_MAX_OFFSCREEN_PAGES = 6
const DEFAULT_OFFSCREEN_IDLE_MS = 120_000
const DEFAULT_NAV_SETTLE_MS = 1500
const DEFAULT_HTTP_403_FALLBACK_MS = 2500
const MAX_REDIRECT_CHAIN = 20
const MAX_AGENT_SCREENSHOT = Math.ceil(4 * 1024 * 1024 / 3) * 4
const UUID_RE = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i
const SESSION_ID_RE = /^[\w-]{1,160}$/

const AGENT_PAGE_FIELDS = new Map([
  ['snapshot', ['snapshotId']],
  ['click', ['ref']],
  ['type', ['text']],
  ['press', []],
  ['scroll', ['direction']],
])

const AGENT_KEY_CODES = new Set([
  'Enter', 'Escape', 'Tab', 'Backspace', 'Delete',
  'Up', 'Down', 'Left', 'Right',
  'Home', 'End', 'PageUp', 'PageDown', 'Space',
])

const AGENT_PRESS_MAP = {
  Enter: 'Enter',
  Escape: 'Escape',
  Tab: 'Tab',
  Backspace: 'Backspace',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
}

const EXTERNAL_AUTH_SCHEMES = new Set([
  'wxwork:', 'wecom:', 'weixin:', 'wechat:', 'tim:', 'mqq:', 'mqqapi:',
  'feishu:', 'lark:', 'dingtalk:', 'ms-auth:', 'sso:', 'oa:', 'itms-apps:',
])

const SSO_HOST_RE = /(?:^|\.)(?:bcp\.passport|passport|sso|login|auth|oauth|accounts)\./i
const SSO_PATH_RE = /\/(?:login|sso|oauth\d*|authorize|passport)(?:\/|$)/i
const SSO_CALLBACK_PARAMS = [
  'redirect', 'redirect_uri', 'redirect_url', 'return', 'return_to', 'returnurl',
  'next', 'continue', 'callback', 'service', 'goto', 'target', 'url', 'ret', 'ru',
  'state', 'client_id', 'app_id', 'appid', 'referer', 'referrer',
]

function sanitizeUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return ''
  try {
    const parsed = new URL(rawUrl)
    if (['http:', 'https:'].includes(parsed.protocol)) {
      return `${parsed.origin}${parsed.pathname}`
    }
  } catch {}
  return ''
}

function hostOf(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return ''
  try {
    const parsed = new URL(rawUrl)
    if (['http:', 'https:'].includes(parsed.protocol)) return parsed.hostname
  } catch {}
  return ''
}

function browserError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra })
}

function classifyLoadFailure(code, description) {
  const desc = String(description ?? '')
  const num = Number(code)
  if (
    (Number.isInteger(num) && (
      (num <= -200 && num >= -299) ||
      [-107, -113, -117, -126, -148, -150, -153, -156, -159, -164, -166, -167, -171, -177, -179, -180, -181, -183, -184].includes(num)
    )) ||
    /\b(?:ERR_CERT_|ERR_SSL_|ERR_TLS_|CERT_|SSL_)/i.test(desc)
  ) {
    return 'NAV_CERTIFICATE'
  }
  if (num === -7 || num === -118 || /TIMED?_?OUT/i.test(desc)) {
    return 'NAV_TIMEOUT'
  }
  return 'NAV_NETWORK'
}

function exactFields(value, fields) {
  return Boolean(
    value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => fields.includes(key)),
  )
}

function ownerOrigins(owner) {
  const origins = []
  for (const candidate of [owner?.origin, owner?.url]) {
    if (typeof candidate !== 'string' || !candidate) continue
    try {
      const origin = new URL(candidate).origin
      if (origin && origin !== 'null' && !origins.includes(origin)) origins.push(origin)
    } catch {}
  }
  return origins
}

function validateAgentPageTarget(expected, forbiddenOrigins = []) {
  if (
    !exactFields(expected, ['url', 'documentId']) ||
    typeof expected.url !== 'string' ||
    expected.url.length > 8192 ||
    (expected.documentId !== undefined && !(Number.isFinite(expected.documentId) && expected.documentId > 0))
  ) {
    throw browserError('INVALID_TARGET', '侧栏浏览器页面标识无效。')
  }
  browserUrl(expected.url, forbiddenOrigins)
}

function validateAgentPageInput(input, forbiddenOrigins = []) {
  const fields = AGENT_PAGE_FIELDS.get(input?.action)
  if (!fields || !exactFields(input, ['action', 'expected', ...fields])) {
    throw browserError('INVALID_ACTION', '无效的侧栏浏览器操作。')
  }
  validateAgentPageTarget(input.expected, forbiddenOrigins)
  if (input.action === 'snapshot' && (typeof input.snapshotId !== 'string' || !UUID_RE.test(input.snapshotId))) {
    throw browserError('INVALID_SNAPSHOT_ID', '侧栏浏览器快照标识无效。')
  }
  if (
    input.action === 'click' && (
      !exactFields(input.ref, ['index', 'identity', 'snapshotId']) ||
      !Number.isInteger(input.ref.index) ||
      input.ref.index < 0 ||
      input.ref.index > 99 ||
      typeof input.ref.identity !== 'string' ||
      !input.ref.identity ||
      input.ref.identity.length > 1500 ||
      typeof input.ref.snapshotId !== 'string' ||
      !UUID_RE.test(input.ref.snapshotId) ||
      input.expected.documentId === undefined
    )
  ) {
    throw browserError('INVALID_REF', '侧栏浏览器控件标识无效，请重新获取页面快照。')
  }
  if (input.action === 'type' && (typeof input.text !== 'string' || !input.text || input.text.length > 16384)) {
    throw browserError('INVALID_TEXT', '侧栏浏览器输入文本不能为空且不能超过 16,384 个字符。')
  }
  if (input.action === 'scroll' && !['up', 'down'].includes(input.direction)) {
    throw browserError('INVALID_SCROLL', '侧栏浏览器滚动方向仅支持 up 或 down。')
  }
}

// Fixed, whitelisted DOM operation executed strictly inside an isolated world.
// Callers can only supply validated JSON data, never arbitrary code or selectors.
function fixedPageOperation({ action, expected, ref, snapshotId, text, direction }) {
  const url = location.href
  const documentId = performance.timeOrigin
  if (expected && (url !== expected.url || (expected.documentId !== undefined && documentId !== expected.documentId))) {
    return { changed: true }
  }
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
    const label = clean(
      element.getAttribute('aria-label') ||
      [...(element.labels ?? [])].map(item => item.textContent).join(' ') ||
      element.innerText ||
      element.getAttribute('placeholder') ||
      element.getAttribute('title') ||
      element.getAttribute('name'),
      140,
    )
    const idValue = [role, label, element.id, element.getAttribute('name'), element.getAttribute('type'), element.getAttribute('href')]
      .map(value => clean(value, 240))
      .join('\n')
    return { role, label, identity: idValue }
  }
  const registry = Symbol.for('kode.sidebar.browser.snapshot')
  if (action === 'snapshot') {
    const elements = controls()
    Object.defineProperty(window, registry, {
      value: { snapshotId, targets: elements.map(element => new WeakRef(element)) },
      configurable: true,
    })
    return {
      title: clean(document.title, 300),
      text: document.body?.innerText?.slice(0, 14000) ?? '',
      url,
      documentId,
      elements: elements.map(identity),
    }
  }
  if (action === 'scroll') {
    const amount = Math.round(innerHeight * 0.8)
    window.scrollBy(0, direction === 'up' ? -amount : amount)
    return { ok: true }
  }
  if (action === 'press') return { ok: true }
  const snapshot = window[registry]
  const element = ref
    ? (snapshot?.snapshotId === ref.snapshotId ? snapshot.targets[ref.index]?.deref() : undefined)
    : document.activeElement
  if (!(element instanceof HTMLElement) || !element.isConnected || (ref && (!visible(element) || identity(element).identity !== ref.identity))) {
    return { changed: true }
  }
  if (element.matches(':disabled, [aria-disabled=true]')) return { error: '该浏览器控件已禁用，无法操作。' }
  if (action === 'click') {
    if (!ref || element.matches('input[type=file]')) return { error: '所选浏览器控件无法点击（不支持点击文件上传控件或无效控件）。' }
    element.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    element.focus({ preventScroll: true })
    element.click()
    return { ok: true }
  }
  if (!element.matches('textarea:not([readonly]), input:not([readonly]):is([type=text],[type=password],[type=email],[type=search],[type=url],[type=tel],[type=number],:not([type])), [contenteditable=true]')) {
    return { error: '请先选中可编辑的输入框后再输入内容。' }
  }
  element.focus()
  if (!document.execCommand('insertText', false, text)) return { error: '该浏览器控件未能接受输入的文本。' }
  return { ok: true }
}

// Lightweight read-only probe executed in the isolated world to detect login /
// QR-code / CAPTCHA / Turnstile gates without ever interacting with or bypassing them.
function fixedAuthProbe() {
  const isVisible = (element, minSize = 1) => {
    if (!element) return false
    if (element.hidden || element.getAttribute?.('type') === 'hidden') return false
    const style = getComputedStyle(element)
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity ?? 1) === 0) return false
    if (element.closest?.('[inert], [aria-hidden=true], [hidden]')) return false
    const rects = element.getClientRects?.() ?? []
    if (!rects.length) return false
    const rect = element.getBoundingClientRect?.()
    return Boolean(rect && rect.width > minSize && rect.height > minSize)
  }
  const hasVisible = (selector, minSize = 1) => {
    try {
      for (const el of document.querySelectorAll(selector)) {
        if (el.closest?.('.grecaptcha-badge')) continue
        if (isVisible(el, minSize)) return true
      }
    } catch {}
    return false
  }
  const title = String(document.title ?? '').slice(0, 200)
  const pathname = String(location?.pathname ?? '')
  const hostname = String(location?.hostname ?? '')
  const bodyText = String(document.body?.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 3000)

  // Only treat CAPTCHA/Turnstile as blocking when a visible interactive
  // challenge widget is actually rendered (avoid invisible reCAPTCHA v3 / Turnstile).
  const hasVisibleCaptchaWidget = hasVisible(
    'iframe[src*="challenges.cloudflare.com"], iframe[src*="turnstile"], .cf-turnstile, ' +
    'iframe[src*="recaptcha/api2/bframe"], iframe[src*="recaptcha/api2/anchor"], .g-recaptcha, #g-recaptcha, ' +
    'iframe[src*="hcaptcha"], .h-captcha, ' +
    'iframe[src*="turing.captcha"], iframe[src*="captcha"], [id*="tcaptcha" i], .geetest_widget, .geetest_holder',
    10,
  )
  let hasVisibleChallengeTokenContainer = false
  try {
    for (const tokenField of document.querySelectorAll(
      'input[name="cf-turnstile-response"], textarea[name="g-recaptcha-response"], textarea[name="h-captcha-response"]',
    )) {
      if (tokenField.closest?.('.grecaptcha-badge')) continue
      const container = tokenField.closest?.('.cf-turnstile, .g-recaptcha, #g-recaptcha, .h-captcha, [data-sitekey]')
      if (container && isVisible(container, 10)) {
        hasVisibleChallengeTokenContainer = true
        break
      }
    }
  } catch {}

  const captchaTextHit = /just a moment|attention required|verify you are human|checking your browser|人机验证|安全验证|拖动滑块|滑动验证|图形验证码|请完成验证/i.test(`${title} ${bodyText}`)
  if (hasVisibleCaptchaWidget || hasVisibleChallengeTokenContainer || (captchaTextHit && bodyText.length < 1500)) {
    return { kind: 'captcha', title }
  }

  const hasQrIframe = hasVisible(
    'iframe[src*="open.work.weixin.qq.com/wwopen/sso"], iframe[src*="login.work.weixin.qq.com"], ' +
    'iframe[src*="open.weixin.qq.com/connect/qrconnect"], iframe[src*="qrlogin"]',
    10,
  )
  const qrTextHit = /扫码登录|微信扫码|企业微信扫码|扫描二维码登录|手机扫码|请使用.{0,12}扫码|scan.{0,24}qr.{0,24}(?:log\s*in|sign\s*in)/i.test(`${title} ${bodyText}`)
  const hasQrVisual = hasVisible('img[src*="qr" i], img[alt*="二维码"], img[alt*="qr" i], canvas, [class*="qrcode" i], [id*="qrcode" i], [class*="qr-code" i], [class*="wxlogin" i], [class*="wwlogin" i]', 10)
  if (hasQrIframe || (qrTextHit && (hasQrVisual || bodyText.length < 2500))) {
    return { kind: 'qr-login', title }
  }

  // Visible password box requires login-page context so account settings or
  // change-password screens do not false-positive as AUTH_REQUIRED.
  const visiblePasswords = []
  try {
    for (const el of document.querySelectorAll('input[type="password"]:not([disabled])')) {
      if (isVisible(el)) visiblePasswords.push(el)
    }
  } catch {}
  if (visiblePasswords.length > 0) {
    const loginPath = /(?:^|\/)(?:login|signin|sign-in|log-in|sso|oauth\d*|authorize|passport|auth)(?:\/|$)/i.test(pathname)
    const loginHost = /(?:^|\.)(?:passport|sso|login|auth|oauth|accounts)\./i.test(hostname)
    const settingsPath = !loginPath && /\/(?:settings?|account|profile|security|preferences|change[-_]?password|reset[-_]?password|update[-_]?password)(?:\/|$)/i.test(pathname)
    const settingsTitle = /修改密码|更改密码|重置密码|账号设置|安全设置|个人设置|change password|account settings/i.test(title)
    const settingsPathOrTitle = settingsPath || settingsTitle
    const loginTitleOrText = /登录|登陆|统一认证|单点登录|sign\s*in|log\s*in|single sign-on|sso/i.test(title)
    let loginButtonHit = false
    try {
      for (const btn of document.querySelectorAll('button, input[type="submit"], [role="button"]')) {
        if (!isVisible(btn)) continue
        const label = String(btn.innerText || btn.value || btn.getAttribute?.('aria-label') || '')
        if (/^(?:登录|登陆|立即登录|确认登录|sign\s*in|log\s*in|sso|continue)$/i.test(label.trim()) ||
            /登录|sign\s*in|log\s*in/i.test(label)) {
          loginButtonHit = true
          break
        }
      }
    } catch {}
    const isChangePasswordForm = visiblePasswords.length >= 2
    if (!isChangePasswordForm && !settingsPathOrTitle && (loginPath || loginHost || loginTitleOrText || loginButtonHit)) {
      return { kind: 'login-form', title }
    }
  }

  return { kind: null, title }
}

const FIXED_PAGE_OPERATION_SOURCE = fixedPageOperation.toString()
const FIXED_AUTH_PROBE_SOURCE = fixedAuthProbe.toString()

function detectExternalAuthScheme(rawUrl) {
  if (typeof rawUrl !== 'string') return null
  const match = rawUrl.match(/^([a-zA-Z][a-zA-Z\d+.-]*):/)
  if (!match) return null
  const scheme = `${match[1].toLowerCase()}:`
  if (['http:', 'https:', 'about:', 'data:', 'blob:', 'javascript:', 'mailto:', 'tel:'].includes(scheme)) {
    return null
  }
  if (EXTERNAL_AUTH_SCHEMES.has(scheme) || /auth|sso|login|wecom|wxwork/i.test(scheme)) return scheme
  return scheme
}

function hasSsoCallbackParams(url) {
  for (const key of url.searchParams.keys()) {
    if (SSO_CALLBACK_PARAMS.includes(key.toLowerCase())) return true
  }
  return false
}

export function detectAuthUrlSignal(initialUrl, finalUrl, redirectChain = []) {
  let finalParsed, initialParsed
  try { finalParsed = new URL(finalUrl) } catch { return null }
  try { initialParsed = initialUrl ? new URL(initialUrl) : null } catch {}
  const redirected = Boolean(
    redirectChain.length > 0 ||
    (initialParsed && (initialParsed.hostname !== finalParsed.hostname || initialParsed.pathname !== finalParsed.pathname)),
  )
  const crossHost = Boolean(initialParsed && initialParsed.hostname.toLowerCase() !== finalParsed.hostname.toLowerCase())
  const isSsoHost = SSO_HOST_RE.test(finalParsed.hostname)
  const isSsoPathWithCallback = SSO_PATH_RE.test(finalParsed.pathname) && hasSsoCallbackParams(finalParsed)

  if ((crossHost && isSsoHost) || (redirected && isSsoPathWithCallback) || (isSsoHost && isSsoPathWithCallback)) {
    const cleanUrl = `${finalParsed.origin}${finalParsed.pathname}`
    return {
      code: 'AUTH_REQUIRED',
      reason: 'sso-redirect',
      url: cleanUrl,
      loginHost: finalParsed.hostname,
      message: `AUTH_REQUIRED：页面已重定向至统一认证/SSO 登录页（${cleanUrl}），请先在桌面侧栏手动完成登录后重试。`,
    }
  }
  return null
}

function createEmptyNavState(initialUrl = null, generation = 1) {
  return {
    generation,
    statusCode: null,
    initialUrl,
    finalUrl: initialUrl,
    redirectChain: [],
    domReady: false,
    settled: false,
    authSignal: null,
  }
}

function snapshotNavState(navState) {
  const current = navState ?? createEmptyNavState()
  return {
    statusCode: current.statusCode,
    initialUrl: current.initialUrl,
    finalUrl: current.finalUrl,
    redirectChain: [...current.redirectChain],
    domReady: current.domReady,
    settled: current.settled,
    authSignal: current.authSignal ? { ...current.authSignal } : null,
  }
}

function extractPngBase64(image) {
  if (typeof image?.isEmpty === 'function' && image.isEmpty()) return ''
  if (typeof image?.toPNG === 'function') {
    const buffer = image.toPNG()
    return Buffer.isBuffer(buffer) ? buffer.toString('base64') : Buffer.from(buffer).toString('base64')
  }
  if (typeof image?.toDataURL === 'function') {
    const prefix = 'data:image/png;base64,'
    const uri = image.toDataURL()
    return uri.startsWith(prefix) ? uri.slice(prefix.length) : ''
  }
  return ''
}

export class SidebarBrowser {
  constructor(window, options = {}) {
    this.window = window
    this.pages = new Map()
    this.offscreen = new Map()
    this.offscreenQueues = new Map()
    this.offscreenPoolLock = Promise.resolve()
    this.configuredSessions = new WeakSet()
    this.navSeq = 0
    this.ephemeralSeq = 0
    this.maxOffscreenPages = Number.isInteger(options.maxOffscreenPages) && options.maxOffscreenPages > 0
      ? options.maxOffscreenPages : DEFAULT_MAX_OFFSCREEN_PAGES
    this.offscreenIdleMs = Number.isFinite(options.offscreenIdleMs) && options.offscreenIdleMs >= 0
      ? options.offscreenIdleMs : DEFAULT_OFFSCREEN_IDLE_MS
    this.navSettleMs = Number.isFinite(options.navSettleMs) && options.navSettleMs >= 0
      ? options.navSettleMs : DEFAULT_NAV_SETTLE_MS
    this.http403FallbackMs = Number.isFinite(options.http403FallbackMs) && options.http403FallbackMs >= 0
      ? options.http403FallbackMs : Math.max(this.navSettleMs + 50, Math.min(DEFAULT_HTTP_403_FALLBACK_MS, this.navSettleMs + 1000))

    const isolated = session.fromPartition(PERSISTENT_PARTITION)
    this.configureSession(isolated, { allowMediaPrompt: true })
  }

  configureSession(targetSession, { allowMediaPrompt = false } = {}) {
    if (!targetSession || this.configuredSessions.has(targetSession)) return
    this.configuredSessions.add(targetSession)
    if (typeof targetSession.setPermissionRequestHandler === 'function') {
      targetSession.setPermissionRequestHandler((wc, permission, callback, details) => {
        if (!allowMediaPrompt) {
          callback(false)
          return
        }
        const page = [...this.pages.values()].find(item => item.view.webContents === wc)
        if (!page) {
          callback(false)
          return
        }
        requestMedia(page, wc, permission, details, options => dialog.showMessageBox(this.window, options))
          .then(callback, () => callback(false))
      })
    }
    if (typeof targetSession.setPermissionCheckHandler === 'function') {
      targetSession.setPermissionCheckHandler(() => false)
    }
    if (typeof targetSession.webRequest?.onHeadersReceived === 'function') {
      targetSession.webRequest.onHeadersReceived((details, callback) => {
        try {
          if (details?.resourceType === 'mainFrame') {
            const page = this.findPageByWebContents(details.webContentsId, details.webContents)
            if (page) {
              if (Number.isInteger(details.statusCode)) page.navState.statusCode = details.statusCode
              if (typeof details.url === 'string' && details.url) page.navState.finalUrl = details.url
              const cleanUrl = sanitizeUrl(details.url || page.navState.finalUrl || page.navState.initialUrl)
              const loginHost = hostOf(details.url || page.navState.finalUrl || page.navState.initialUrl)
              if (details.statusCode === 401 || details.statusCode === 407) {
                this.markAuthSignal(page, {
                  code: 'AUTH_REQUIRED',
                  reason: 'http-status',
                  statusCode: details.statusCode,
                  ...(cleanUrl ? { url: cleanUrl } : {}),
                  ...(loginHost ? { loginHost } : {}),
                  message: `AUTH_REQUIRED：目标页面需要登录认证（HTTP ${details.statusCode}${cleanUrl ? `，当前地址：${cleanUrl}` : ''}），请先在桌面侧栏手动完成登录后重试。`,
                })
              } else if (details.statusCode === 403) {
                this.scheduleHttp403Fallback(page, page.navState.generation)
              }
            }
          }
        } catch {}
        callback?.({})
      })
    }
  }

  findPageByWebContents(webContentsId, webContents) {
    for (const map of [this.pages, this.offscreen]) {
      for (const page of map.values()) {
        const wc = page.view?.webContents
        if (!wc) continue
        if (webContents && wc === webContents) return page
        if (webContentsId != null && wc.id === webContentsId) return page
      }
    }
    return undefined
  }

  ownerPages(owner) { return [...this.pages.values()].filter(page => page.owner === owner) }
  ownerOffscreenPages(owner) { return [...this.offscreen.values()].filter(page => page.owner === owner) }

  state(page, error) {
    const wc = page.view.webContents
    const value = {
      id: page.id,
      url: wc.getURL(),
      title: wc.getTitle(),
      loading: wc.isLoading(),
      canGoBack: Boolean(wc.navigationHistory?.canGoBack?.()),
      canGoForward: Boolean(wc.navigationHistory?.canGoForward?.()),
      navState: snapshotNavState(page.navState),
      error,
    }
    if (!page.offscreen && !page.owner.view.webContents.isDestroyed()) {
      page.owner.view.webContents.send('kode-browser:state', value)
    }
    return value
  }

  clearSettleTimer(page) {
    if (page.settleTimer) {
      clearTimeout(page.settleTimer)
      page.settleTimer = undefined
    }
  }

  clearHttp403Timer(page) {
    if (page.http403Timer) {
      clearTimeout(page.http403Timer)
      page.http403Timer = undefined
    }
  }

  resetNavState(page, initialUrl) {
    this.clearSettleTimer(page)
    this.clearHttp403Timer(page)
    page.navState = createEmptyNavState(initialUrl, ++this.navSeq)
    page.navPendingUrl = initialUrl
    page.navError = undefined
    page.navErrorCode = undefined
    page.navErrorUrl = undefined
  }

  notifyNavWaiters(page) {
    if (!page.navWaiters?.size) return
    for (const wake of [...page.navWaiters]) {
      try { wake() } catch {}
    }
  }

  markNavError(page, code, message, url = '') {
    this.clearSettleTimer(page)
    this.clearHttp403Timer(page)
    page.navError = message
    page.navErrorCode = code
    page.navErrorUrl = sanitizeUrl(url)
    page.navState.settled = true
    if (!page.offscreen) this.state(page, message)
    this.notifyNavWaiters(page)
  }

  markAuthSignal(page, signal) {
    if (page.navState.authSignal) return
    this.clearSettleTimer(page)
    this.clearHttp403Timer(page)
    page.navState.authSignal = signal
    page.navState.settled = true
    if (!page.offscreen) this.state(page)
    this.notifyNavWaiters(page)
  }

  scheduleHttp403Fallback(page, generation) {
    this.clearHttp403Timer(page)
    const timer = setTimeout(() => {
      if (page.http403Timer === timer) page.http403Timer = undefined
      if (page.closed || page.navState.generation !== generation) return
      if (page.navState.domReady || page.navState.settled || page.navState.authSignal || page.navError) return
      void this.evaluateNavSettle(page, generation)
    }, this.http403FallbackMs)
    timer.unref?.()
    page.http403Timer = timer
  }

  scheduleSettleCheck(page) {
    this.clearSettleTimer(page)
    const generation = page.navState.generation
    const timer = setTimeout(() => {
      if (page.settleTimer === timer) page.settleTimer = undefined
      void this.evaluateNavSettle(page, generation)
    }, this.navSettleMs)
    timer.unref?.()
    page.settleTimer = timer
  }

  async evaluateNavSettle(page, generation) {
    if (page.closed || page.navState.generation !== generation) return
    this.clearHttp403Timer(page)
    const wc = page.view.webContents
    if (wc.isDestroyed?.()) return
    const currentUrl = wc.getURL?.() || page.navState.finalUrl || page.navState.initialUrl || ''
    if (currentUrl) page.navState.finalUrl = currentUrl
    const cleanUrl = sanitizeUrl(currentUrl)
    const loginHost = hostOf(currentUrl)

    if (page.navState.authSignal) {
      page.navState.settled = true
      if (!page.offscreen) this.state(page)
      this.notifyNavWaiters(page)
      return
    }

    // 1. Lightweight read-only DOM probe (detects visible Turnstile/CAPTCHA even on HTTP 403, plus QR/login gates)
    let probe = null
    try {
      if (typeof wc.executeJavaScriptInIsolatedWorld === 'function') {
        probe = await wc.executeJavaScriptInIsolatedWorld(
          AGENT_ISOLATED_WORLD_ID,
          [{ code: `(${FIXED_AUTH_PROBE_SOURCE})()` }],
          false,
        )
      }
    } catch {}
    if (page.closed || page.navState.generation !== generation) return

    if (probe?.kind === 'captcha') {
      this.markAuthSignal(page, {
        code: 'CAPTCHA_REQUIRED',
        reason: 'captcha',
        ...(cleanUrl ? { url: cleanUrl } : {}),
        ...(loginHost ? { loginHost } : {}),
        ...(page.navState.statusCode ? { statusCode: page.navState.statusCode } : {}),
        message: `CAPTCHA_REQUIRED：目标页面触发了人机验证/验证码（当前地址：${cleanUrl || '未知'}），请先在桌面侧栏手动完成验证后重试。`,
      })
      return
    }

    // 2. HTTP 401/407 status code check (defensive; also triggered immediately on header receive)
    if (page.navState.statusCode === 401 || page.navState.statusCode === 407) {
      this.markAuthSignal(page, {
        code: 'AUTH_REQUIRED',
        reason: 'http-status',
        statusCode: page.navState.statusCode,
        ...(cleanUrl ? { url: cleanUrl } : {}),
        ...(loginHost ? { loginHost } : {}),
        message: `AUTH_REQUIRED：目标页面需要登录认证（HTTP ${page.navState.statusCode}，当前地址：${cleanUrl || '未知'}），请先在桌面侧栏手动完成登录后重试。`,
      })
      return
    }

    // 3. Cross-host / SSO redirect URL check
    const urlSignal = detectAuthUrlSignal(page.navState.initialUrl, currentUrl, page.navState.redirectChain)
    if (urlSignal) {
      this.markAuthSignal(page, urlSignal)
      return
    }

    // 4. Visible QR login / login-context password form check
    if (probe?.kind === 'qr-login') {
      this.markAuthSignal(page, {
        code: 'AUTH_REQUIRED',
        reason: 'qr-login',
        ...(cleanUrl ? { url: cleanUrl } : {}),
        ...(loginHost ? { loginHost } : {}),
        message: `AUTH_REQUIRED：目标页面需要扫码登录（当前地址：${cleanUrl || '未知'}），请先在桌面侧栏手动扫码登录后重试。`,
      })
      return
    }
    if (probe?.kind === 'login-form') {
      this.markAuthSignal(page, {
        code: 'AUTH_REQUIRED',
        reason: 'login-form',
        ...(cleanUrl ? { url: cleanUrl } : {}),
        ...(loginHost ? { loginHost } : {}),
        message: `AUTH_REQUIRED：目标页面出现账号密码登录表单（当前地址：${cleanUrl || '未知'}），请先在桌面侧栏手动完成登录后重试。`,
      })
      return
    }

    // 5. Plain HTTP 403 without SSO / login / CAPTCHA features: report clear NAV_FORBIDDEN, NOT AUTH_REQUIRED
    if (page.navState.statusCode === 403) {
      this.markNavError(
        page,
        'NAV_FORBIDDEN',
        `NAV_FORBIDDEN：目标页面拒绝访问（HTTP 403${cleanUrl ? `，当前地址：${cleanUrl}` : ''}）。`,
        currentUrl,
      )
      return
    }

    page.navState.settled = true
    if (!page.offscreen) this.state(page)
    this.notifyNavWaiters(page)
  }

  attachPageListeners(page, { forbiddenOrigins = [] } = {}) {
    const contents = page.view.webContents
    const guardUrl = (event, candidate, isRedirect = false) => {
      if (event?.isMainFrame === false) return
      const target = event?.url ?? candidate
      const extScheme = detectExternalAuthScheme(target)
      if (extScheme) {
        event?.preventDefault?.()
        this.markAuthSignal(page, {
          code: 'AUTH_REQUIRED',
          reason: 'external-auth-scheme',
          scheme: extScheme,
          message: `AUTH_REQUIRED：页面尝试拉起外部登录客户端协议（${extScheme}），已自动拦截以避免抢占焦点；请先在桌面侧栏手动完成登录后重试。`,
        })
        return
      }
      try {
        const safeUrl = browserUrl(target, forbiddenOrigins)
        if (isRedirect) {
          this.clearSettleTimer(page)
          this.clearHttp403Timer(page)
          page.navState.settled = false
          page.navState.domReady = false
          page.navState.finalUrl = safeUrl
          if (page.navState.redirectChain.length < MAX_REDIRECT_CHAIN) {
            page.navState.redirectChain.push(safeUrl)
          }
          // Immediate fast-fail on cross-host SSO IdP redirect (do not wait for dom-ready).
          const ssoSignal = detectAuthUrlSignal(page.navState.initialUrl, safeUrl, page.navState.redirectChain)
          if (ssoSignal) {
            if (page.offscreen) event?.preventDefault?.()
            this.markAuthSignal(page, ssoSignal)
          }
        }
      } catch (error) {
        event?.preventDefault?.()
        const code = error?.code === 'FORBIDDEN_ORIGIN' ? 'FORBIDDEN_ORIGIN' : 'INVALID_URL'
        const message = typeof error?.message === 'string' && error.message
          ? error.message
          : `${code}：已拦截不合法的页面跳转。`
        this.markNavError(page, code, message, target)
      }
    }

    contents.on('will-navigate', (event, candidate) => guardUrl(event, candidate, false))
    contents.on('will-redirect', (event, candidate) => guardUrl(event, candidate, true))

    contents.on('login', (event, details, _authInfo, callback) => {
      event?.preventDefault?.()
      try { callback?.() } catch {}
      const rawUrl = details?.url || contents.getURL?.() || page.navState.finalUrl || page.navState.initialUrl || ''
      const cleanUrl = sanitizeUrl(rawUrl)
      const loginHost = hostOf(rawUrl)
      this.markAuthSignal(page, {
        code: 'AUTH_REQUIRED',
        reason: 'http-auth',
        ...(cleanUrl ? { url: cleanUrl } : {}),
        ...(loginHost ? { loginHost } : {}),
        message: `AUTH_REQUIRED：目标页面要求 HTTP Basic/NTLM 认证（当前地址：${cleanUrl || '未知'}），已自动取消弹窗；请先在桌面侧栏手动完成登录后重试。`,
      })
    })

    contents.on('select-client-certificate', (event, targetUrl, _certificateList, callback) => {
      event?.preventDefault?.()
      try { callback?.() } catch {}
      const rawUrl = targetUrl || contents.getURL?.() || page.navState.finalUrl || page.navState.initialUrl || ''
      const cleanUrl = sanitizeUrl(rawUrl)
      const loginHost = hostOf(rawUrl)
      this.markAuthSignal(page, {
        code: 'AUTH_REQUIRED',
        reason: 'client-cert',
        ...(cleanUrl ? { url: cleanUrl } : {}),
        ...(loginHost ? { loginHost } : {}),
        message: `AUTH_REQUIRED：目标页面要求客户端证书认证（当前地址：${cleanUrl || '未知'}），已自动取消弹窗；请先在桌面侧栏手动完成认证后重试。`,
      })
    })

    contents.on('did-start-navigation', (_event, candidateUrl, isInPlace, isMainFrame) => {
      if (isMainFrame === false || isInPlace) return
      if (typeof candidateUrl === 'string' && candidateUrl) {
        if (page.navPendingUrl === candidateUrl) {
          page.navPendingUrl = undefined
          return
        }
        // Page-initiated redirect (e.g. JS/meta refresh) before or after dom-ready
        this.clearSettleTimer(page)
        this.clearHttp403Timer(page)
        page.navState.statusCode = null
        page.navState.settled = false
        page.navState.domReady = false
        if (!page.navState.initialUrl) page.navState.initialUrl = candidateUrl
        if (candidateUrl !== page.navState.finalUrl && page.navState.redirectChain.length < MAX_REDIRECT_CHAIN) {
          page.navState.redirectChain.push(candidateUrl)
        }
        page.navState.finalUrl = candidateUrl
      }
    })

    contents.on('dom-ready', () => {
      if (page.closed) return
      this.clearHttp403Timer(page)
      page.navState.domReady = true
      const currentUrl = contents.getURL?.()
      if (currentUrl) page.navState.finalUrl = currentUrl
      if (page.navState.authSignal || page.navError) {
        page.navState.settled = true
        if (!page.offscreen) this.state(page, page.navError)
        this.notifyNavWaiters(page)
        return
      }
      if (!page.offscreen) this.state(page)
      this.scheduleSettleCheck(page)
    })

    contents.on('did-fail-load', (_event, code, description, failedUrl, main) => {
      if (!main || code === -3) return
      if (page.navState.authSignal || page.navError) {
        this.notifyNavWaiters(page)
        return
      }
      const navCode = classifyLoadFailure(code, description)
      const urlText = sanitizeUrl(failedUrl || page.navState.finalUrl || page.navState.initialUrl || '')
      const message = `${navCode}：页面加载失败（${description || `错误码 ${code}`}${urlText ? `，地址：${urlText}` : ''}）。`
      this.markNavError(page, navCode, message, failedUrl || page.navState.finalUrl || '')
    })

    if (page.offscreen) {
      contents.setWindowOpenHandler?.(() => ({ action: 'deny' }))
      return
    }

    contents.setWindowOpenHandler?.(({ url }) => {
      try {
        const nextUrl = browserUrl(url, forbiddenOrigins)
        this.resetNavState(page, nextUrl)
        void contents.loadURL(nextUrl).catch(error => this.state(page, `页面加载失败：${error.message}`))
      } catch (error) {
        const code = error?.code === 'FORBIDDEN_ORIGIN' ? 'FORBIDDEN_ORIGIN' : 'INVALID_URL'
        this.markNavError(page, code, error?.message || `${code}：已拦截不合法的窗口打开请求。`, url)
      }
      return { action: 'deny' }
    })

    for (const eventName of ['did-start-loading', 'did-stop-loading', 'did-navigate', 'did-navigate-in-page', 'page-title-updated']) {
      contents.on(eventName, () => this.state(page))
    }

    contents.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && (input.key === 'Escape' || ((input.meta || input.control) && input.key.toLowerCase() === 'l'))) {
        event.preventDefault()
        page.owner.view.webContents.focus()
        page.owner.view.webContents.send('kode-browser:state', { id: page.id, focusAddress: true })
      }
    })
  }

  async runIsolatedPageOperation(page, input, forbiddenOrigins = []) {
    const wc = page.view.webContents
    if (wc.isDestroyed?.()) throw browserError('PAGE_CLOSED', '侧栏浏览器页面已关闭。')
    if (page.navState?.authSignal) {
      throw browserError(page.navState.authSignal.code, page.navState.authSignal.message, {
        url: page.navState.authSignal.url,
        loginHost: page.navState.authSignal.loginHost,
      })
    }
    const currentUrl = wc.getURL?.()
    browserUrl(currentUrl, forbiddenOrigins)
    if (typeof wc.executeJavaScriptInIsolatedWorld !== 'function') {
      throw browserError('ISOLATED_WORLD_UNAVAILABLE', '当前浏览器视图不支持隔离世界执行。')
    }
    const result = await wc.executeJavaScriptInIsolatedWorld(
      AGENT_ISOLATED_WORLD_ID,
      [{ code: `(${FIXED_PAGE_OPERATION_SOURCE})(${JSON.stringify(input)})` }],
      false,
    )
    if (!exactFields(result, ['ok', 'changed', 'error', 'title', 'text', 'url', 'documentId', 'elements'])) {
      throw browserError('AGENT_OP_FAILED', '侧栏浏览器无法执行此操作。')
    }
    return result
  }

  async runAgentAction(page, data, forbiddenOrigins = []) {
    const wc = page.view.webContents
    if (wc.isDestroyed?.()) throw browserError('PAGE_CLOSED', '侧栏浏览器页面已关闭。')
    if (page.navState?.authSignal) {
      throw browserError(page.navState.authSignal.code, page.navState.authSignal.message, {
        url: page.navState.authSignal.url,
        loginHost: page.navState.authSignal.loginHost,
      })
    }

    if (data.kind === 'page' && exactFields(data, ['id', 'kind', 'input'])) {
      validateAgentPageInput(data.input, forbiddenOrigins)
      return this.runIsolatedPageOperation(page, data.input, forbiddenOrigins)
    }

    const isScreenshot = data.kind === 'screenshot' && exactFields(data, ['id', 'kind', 'expected'])
    const isKey = data.kind === 'key' &&
      exactFields(data, ['id', 'kind', 'expected', 'keyCode', 'phase']) &&
      AGENT_KEY_CODES.has(data.keyCode) &&
      ['keyDown', 'keyUp'].includes(data.phase)

    if (!isScreenshot && !isKey) {
      throw browserError('INVALID_ACTION', '无效的侧栏浏览器受限操作。')
    }

    validateAgentPageTarget(data.expected, forbiddenOrigins)
    const before = await this.runIsolatedPageOperation(page, { action: 'press', expected: data.expected }, forbiddenOrigins)
    if (!before.ok) {
      return isKey && data.phase === 'keyUp' && before.changed ? { ok: true } : before
    }

    if (isScreenshot) {
      if (typeof wc.capturePage !== 'function') {
        throw browserError('SCREENSHOT_UNAVAILABLE', '当前浏览器视图不支持截图。')
      }
      const image = await wc.capturePage()
      const after = await this.runIsolatedPageOperation(page, { action: 'press', expected: data.expected }, forbiddenOrigins)
      if (!after.ok) return after
      const encoded = extractPngBase64(image)
      if (!encoded || encoded.length > MAX_AGENT_SCREENSHOT) {
        throw browserError('SCREENSHOT_INVALID', '侧栏浏览器截图为空或超过大小限制。')
      }
      return { data: encoded, mimeType: 'image/png' }
    }

    if (typeof wc.sendInputEvent !== 'function') {
      throw browserError('INPUT_UNAVAILABLE', '当前浏览器视图不支持按键输入。')
    }
    wc.sendInputEvent({ type: data.phase, keyCode: data.keyCode })
    return { ok: true }
  }

  touchOffscreen(entry) {
    entry.touched = Date.now()
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer)
      entry.idleTimer = undefined
    }
    if (entry.inFlight > 0 || entry.closed) return
    const timer = setTimeout(() => {
      if (entry.idleTimer === timer) entry.idleTimer = undefined
      if (entry.inFlight === 0 && !entry.closed) void this.closeOffscreen(entry)
    }, this.offscreenIdleMs)
    timer.unref?.()
    entry.idleTimer = timer
  }

  runOffscreenPoolLocked(task) {
    const run = this.offscreenPoolLock.catch(() => {}).then(task)
    this.offscreenPoolLock = run.catch(() => {})
    return run
  }

  evictIdleOffscreenIfNeeded() {
    if (this.offscreen.size < this.maxOffscreenPages) return
    let oldest
    for (const candidate of this.offscreen.values()) {
      if (candidate.inFlight > 0) continue
      if (!oldest || candidate.touched < oldest.touched) oldest = candidate
    }
    if (!oldest) {
      throw browserError('OFFSCREEN_POOL_FULL', `后台离屏浏览器已达上限（最多 ${this.maxOffscreenPages} 页），请稍后重试。`)
    }
    return this.closeOffscreen(oldest)
  }

  async createOffscreenEntry(owner, sessionId, ephemeral, { initialInFlight = 0 } = {}) {
    return this.runOffscreenPoolLocked(async () => {
      const existing = this.offscreen.get(sessionId)
      if (existing && !existing.closed) {
        if (existing.owner !== owner) {
          throw browserError('FORBIDDEN_OWNER', '该会话的后台浏览器属于其他视图，无法访问。')
        }
        if (existing.ephemeral === Boolean(ephemeral)) {
          existing.inFlight += initialInFlight
          if (existing.idleTimer) {
            clearTimeout(existing.idleTimer)
            existing.idleTimer = undefined
          }
          return existing
        }
        await this.closeOffscreen(existing)
      }
      await this.evictIdleOffscreenIfNeeded()
      const partition = ephemeral
        ? `kode-sidebar-ephemeral-${sessionId}-${++this.ephemeralSeq}-${crypto.randomUUID()}`
        : PERSISTENT_PARTITION
      const targetSession = session.fromPartition(partition)
      this.configureSession(targetSession, { allowMediaPrompt: false })

      const view = new WebContentsView({
        webPreferences: {
          partition,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
        },
      })
      view.setVisible?.(false)
      view.setBounds?.({ x: 0, y: 0, ...DEFAULT_OFFSCREEN_VIEWPORT })

      const entry = {
        id: `offscreen:${sessionId}`,
        sessionId,
        owner,
        view,
        ephemeral: Boolean(ephemeral),
        partition,
        sessionRef: ephemeral ? targetSession : null,
        offscreen: true,
        closed: false,
        inFlight: initialInFlight,
        touched: Date.now(),
        idleTimer: undefined,
        settleTimer: undefined,
        http403Timer: undefined,
        navState: createEmptyNavState(null, ++this.navSeq),
        navWaiters: new Set(),
        snapshot: undefined,
      }
      this.attachPageListeners(entry, { forbiddenOrigins: ownerOrigins(owner) })
      this.offscreen.set(sessionId, entry)
      return entry
    })
  }

  closeOffscreen(entry) {
    if (!entry || entry.closed) return entry?.closing ?? Promise.resolve()
    entry.closed = true
    this.clearSettleTimer(entry)
    this.clearHttp403Timer(entry)
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer)
      entry.idleTimer = undefined
    }
    if (this.offscreen.get(entry.sessionId) === entry) {
      this.offscreen.delete(entry.sessionId)
    }
    this.notifyNavWaiters(entry)
    const cleanup = (async () => {
      if (entry.ephemeral && entry.sessionRef) {
        try { entry.sessionRef.setPermissionRequestHandler?.(null) } catch {}
        try { entry.sessionRef.setPermissionCheckHandler?.(null) } catch {}
        try { entry.sessionRef.webRequest?.onHeadersReceived?.(null) } catch {}
        const tasks = []
        if (typeof entry.sessionRef.clearStorageData === 'function') {
          tasks.push(Promise.resolve().then(() => entry.sessionRef.clearStorageData()))
        }
        if (typeof entry.sessionRef.clearCache === 'function') {
          tasks.push(Promise.resolve().then(() => entry.sessionRef.clearCache()))
        }
        if (tasks.length) await Promise.allSettled(tasks)
      }
      try {
        if (!entry.view.webContents.isDestroyed?.()) entry.view.webContents.close?.()
      } catch {}
    })().catch(() => {})
    entry.closing = cleanup
    return cleanup
  }

  waitForOffscreenSettle(entry, generation, timeoutMs) {
    return new Promise((resolve, reject) => {
      const check = () => {
        if (entry.closed) {
          cleanup()
          reject(browserError('PAGE_CLOSED', '后台离屏浏览器页面已关闭。'))
          return true
        }
        if (entry.navState.generation !== generation) {
          cleanup()
          reject(browserError('NAV_ABORTED', '页面导航已被新的跳转替换，请重试。'))
          return true
        }
        if (entry.navState.authSignal) {
          cleanup()
          reject(browserError(entry.navState.authSignal.code, entry.navState.authSignal.message, {
            url: entry.navState.authSignal.url,
            loginHost: entry.navState.authSignal.loginHost,
          }))
          return true
        }
        if (entry.navError) {
          cleanup()
          reject(browserError(entry.navErrorCode || 'NAV_NETWORK', entry.navError, {
            ...(entry.navErrorUrl ? { url: entry.navErrorUrl } : {}),
          }))
          return true
        }
        if (entry.navState.settled) {
          cleanup()
          resolve()
          return true
        }
        return false
      }
      const wake = () => { check() }
      const timer = setTimeout(() => {
        cleanup()
        const rawUrl = entry.view.webContents.getURL?.() || entry.navState.finalUrl || entry.navState.initialUrl || ''
        const urlText = sanitizeUrl(rawUrl)
        const stage = entry.navState.domReady ? '等待页面稳定与安全检测' : '页面加载'
        reject(browserError('NAV_TIMEOUT', `NAV_TIMEOUT：${stage}超时（当前地址：${urlText || '未知'}），请检查网络或手动访问确认。`, {
          ...(urlText ? { url: urlText } : {}),
        }))
      }, Math.max(50, timeoutMs))
      timer.unref?.()
      const cleanup = () => {
        clearTimeout(timer)
        entry.navWaiters.delete(wake)
      }
      entry.navWaiters.add(wake)
      check()
    })
  }

  runOffscreenSerialized(sessionId, task) {
    const previous = this.offscreenQueues.get(sessionId) ?? Promise.resolve()
    const run = previous.catch(() => {}).then(task)
    const tail = run.catch(() => {}).finally(() => {
      if (this.offscreenQueues.get(sessionId) === tail) {
        this.offscreenQueues.delete(sessionId)
      }
    })
    this.offscreenQueues.set(sessionId, tail)
    return run
  }

  async backgroundCommand(owner, data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw browserError('INVALID_REQUEST', '后台浏览器请求参数无效。')
    }
    const { sessionId, op } = data
    if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
      throw browserError('INVALID_SESSION', '后台浏览器会话标识无效。')
    }
    const ephemeral = Boolean(data.ephemeral)
    const timeoutMs = Number.isFinite(data.timeoutMs) ? Math.min(20000, Math.max(50, Math.round(data.timeoutMs))) : 20000
    const forbiddenOrigins = ownerOrigins(owner)

    return this.runOffscreenSerialized(sessionId, async () => {
      if (op === 'close') {
        const existing = this.offscreen.get(sessionId)
        if (existing && existing.owner === owner) await this.closeOffscreen(existing)
        return { ok: true }
      }

      let entry = this.offscreen.get(sessionId)
      if (entry && entry.owner !== owner) {
        throw browserError('FORBIDDEN_OWNER', '该会话的后台浏览器属于其他视图，无法访问。')
      }

      if (op === 'navigate') {
        const url = browserUrl(data.url, forbiddenOrigins)
        entry = await this.createOffscreenEntry(owner, sessionId, ephemeral, { initialInFlight: 1 })
        try {
          entry.snapshot = undefined
          this.resetNavState(entry, url)
          const generation = entry.navState.generation
          const wc = entry.view.webContents
          const loadPromise = Promise.resolve(wc.loadURL(url)).catch(error => {
            if (!entry.navState.authSignal && !entry.navError && !/ERR_ABORTED|-3/.test(String(error?.message ?? ''))) {
              const navCode = classifyLoadFailure(error?.errno ?? error?.code, error?.message)
              const cleanUrl = sanitizeUrl(url)
              this.markNavError(entry, navCode, `${navCode}：页面加载失败（${error?.message || '未知错误'}${cleanUrl ? `，地址：${cleanUrl}` : ''}）。`, url)
            }
          })
          await this.waitForOffscreenSettle(entry, generation, timeoutMs)
          void loadPromise
          const finalUrl = browserUrl(wc.getURL?.() || entry.navState.finalUrl || url, forbiddenOrigins)
          const title = String(wc.getTitle?.() || new URL(finalUrl).hostname)
          return { url: finalUrl, title, navState: snapshotNavState(entry.navState) }
        } finally {
          entry.inFlight = Math.max(0, entry.inFlight - 1)
          this.touchOffscreen(entry)
        }
      }

      if (!['snapshot', 'click', 'type', 'press', 'scroll', 'screenshot'].includes(op)) {
        throw browserError('INVALID_ACTION', '不支持的后台浏览器操作。')
      }
      if (!entry || entry.closed) {
        throw browserError('NO_TAB', 'NO_TAB：当前会话尚未打开浏览器页面，请先调用 navigate 访问目标网址。')
      }
      if (entry.ephemeral !== ephemeral) {
        throw browserError('ISOLATION_MISMATCH', '当前会话的浏览器隔离模式已变更，请先重新调用 navigate 访问目标网址。')
      }

      entry.inFlight += 1
      if (entry.idleTimer) {
        clearTimeout(entry.idleTimer)
        entry.idleTimer = undefined
      }
      try {
        if (entry.navState.authSignal) {
          throw browserError(entry.navState.authSignal.code, entry.navState.authSignal.message, {
            url: entry.navState.authSignal.url,
            loginHost: entry.navState.authSignal.loginHost,
          })
        }
        const wc = entry.view.webContents
        const currentUrl = browserUrl(wc.getURL?.() || entry.navState.finalUrl, forbiddenOrigins)

        if (op === 'screenshot') {
          const result = await this.runAgentAction(entry, { id: entry.id, kind: 'screenshot', expected: { url: currentUrl } }, forbiddenOrigins)
          if (result?.changed) throw browserError('PAGE_CHANGED', '浏览器页面已发生变化，请重新截图。')
          return result
        }

        if (op === 'snapshot') {
          const snapshotId = crypto.randomUUID()
          const result = await this.runIsolatedPageOperation(entry, {
            action: 'snapshot',
            expected: { url: currentUrl },
            snapshotId,
          }, forbiddenOrigins)
          if (result?.changed) throw browserError('PAGE_CHANGED', '浏览器页面已发生变化，请重新获取快照。')
          if (result?.error) throw browserError('AGENT_OP_FAILED', result.error)
          if (result?.url !== currentUrl || !Number.isFinite(result.documentId) || !Array.isArray(result.elements)) {
            throw browserError('PAGE_CHANGED', '浏览器页面已发生变化，请重新获取快照。')
          }
          const refs = new Map()
          const elements = result.elements.map(({ identity, label, role }, index) => {
            const ref = crypto.randomUUID()
            refs.set(ref, { index, identity, snapshotId })
            return { ref, label, role }
          })
          entry.snapshot = { refs, documentId: result.documentId, url: currentUrl }
          return { url: currentUrl, title: result.title, text: result.text, elements }
        }

        if (op === 'click') {
          const snapshot = entry.snapshot
          const reference = snapshot?.refs.get(data.ref)
          if (!reference || snapshot.url !== currentUrl) {
            throw browserError('STALE_REF', '请先重新获取浏览器页面快照后再点击该控件。')
          }
          const result = await this.runIsolatedPageOperation(entry, {
            action: 'click',
            expected: { url: currentUrl, documentId: snapshot.documentId },
            ref: reference,
          }, forbiddenOrigins)
          if (result?.changed) throw browserError('STALE_REF', '浏览器控件已变化，请重新获取页面快照。')
          if (result?.error) throw browserError('AGENT_OP_FAILED', result.error)
          return { ok: true }
        }

        if (op === 'type') {
          if (typeof data.text !== 'string' || !data.text || data.text.length > 16384) {
            throw browserError('INVALID_TEXT', '侧栏浏览器输入文本不能为空且不能超过 16,384 个字符。')
          }
          const result = await this.runIsolatedPageOperation(entry, {
            action: 'type',
            expected: { url: currentUrl },
            text: data.text,
          }, forbiddenOrigins)
          if (result?.changed) throw browserError('PAGE_CHANGED', '浏览器页面或焦点控件已变化，请重新获取快照。')
          if (result?.error) throw browserError('AGENT_OP_FAILED', result.error)
          return { ok: true }
        }

        if (op === 'scroll') {
          if (!['up', 'down'].includes(data.direction)) {
            throw browserError('INVALID_SCROLL', '侧栏浏览器滚动方向仅支持 up 或 down。')
          }
          const result = await this.runIsolatedPageOperation(entry, {
            action: 'scroll',
            expected: { url: currentUrl },
            direction: data.direction,
          }, forbiddenOrigins)
          if (result?.changed) throw browserError('PAGE_CHANGED', '浏览器页面已发生变化，请重试。')
          if (result?.error) throw browserError('AGENT_OP_FAILED', result.error)
          return { ok: true }
        }

        if (op === 'press') {
          if (!Object.hasOwn(AGENT_PRESS_MAP, data.key)) {
            throw browserError('INVALID_KEY', '侧栏浏览器不支持该按键。')
          }
          const keyCode = AGENT_PRESS_MAP[data.key]
          const expected = { url: currentUrl }
          const down = await this.runAgentAction(entry, { id: entry.id, kind: 'key', keyCode, phase: 'keyDown', expected }, forbiddenOrigins)
          if (down?.changed) throw browserError('PAGE_CHANGED', '浏览器页面已发生变化，请重试。')
          if (!entry.closed && !wc.isDestroyed?.()) {
            await this.runAgentAction(entry, { id: entry.id, kind: 'key', keyCode, phase: 'keyUp', expected }, forbiddenOrigins).catch(() => {})
          }
          return { ok: true }
        }

        throw browserError('INVALID_ACTION', '不支持的后台浏览器操作。')
      } finally {
        entry.inFlight = Math.max(0, entry.inFlight - 1)
        this.touchOffscreen(entry)
      }
    })
  }

  async command(owner, action, data = {}) {
    if (owner.extension !== 'kode.new-ui' || owner.name !== 'dsh') {
      throw browserError('FORBIDDEN_OWNER', '侧栏浏览器仅限 DSH 主视图使用。')
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw browserError('INVALID_REQUEST', '侧栏浏览器请求参数无效。')
    }
    if (action === 'background') {
      return this.backgroundCommand(owner, data)
    }
    if (typeof data.id !== 'string' || !data.id || data.id.length > 100) {
      throw browserError('INVALID_PAGE_ID', '浏览器页面标识无效。')
    }
    let page = this.pages.get(data.id)
    if (page && page.owner !== owner) {
      throw browserError('FORBIDDEN_OWNER', '浏览器页面属于其他视图，无法访问。')
    }
    const forbiddenOrigins = ownerOrigins(owner)
    if (action === 'create') {
      if (data.sessionId !== undefined && (typeof data.sessionId !== 'string' || !SESSION_ID_RE.test(data.sessionId))) {
        throw browserError('INVALID_REQUEST', '浏览器会话标识无效。')
      }
      if (page) {
        if (page.sessionId !== data.sessionId) {
          throw browserError('FORBIDDEN_OWNER', '浏览器页面属于其他会话。')
        }
        return this.state(page)
      }
      if (this.pages.size >= 32) {
        throw browserError('TOO_MANY_PAGES', '侧栏浏览器打开的页面数量已达上限（32 页），请先关闭不需要的页面。')
      }
      const url = browserUrl(data.url, forbiddenOrigins)
      const view = new WebContentsView({
        webPreferences: {
          partition: PERSISTENT_PARTITION,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
        },
      })
      page = {
        id: data.id,
        sessionId: data.sessionId,
        owner,
        view,
        rect: null,
        offscreen: false,
        closed: false,
        settleTimer: undefined,
        http403Timer: undefined,
        navState: createEmptyNavState(url, ++this.navSeq),
        navPendingUrl: url,
        navWaiters: new Set(),
      }
      this.pages.set(page.id, page)
      this.window.contentView.addChildView(view)
      view.setVisible(false)
      this.attachPageListeners(page, { forbiddenOrigins })
      void view.webContents.loadURL(url).catch(error => {
        if (!page.navState.authSignal && !page.navError) this.state(page, `页面加载失败：${error.message}`)
      })
      return this.state(page)
    }
    if (!page || page.closed) throw browserError('PAGE_CLOSED', '浏览器页面已关闭。')
    const wc = page.view.webContents
    switch (action) {
      case 'cdp-start':
      case 'cdp-get':
      case 'cdp-stop': {
        if (typeof data.sessionId !== 'string' || !SESSION_ID_RE.test(data.sessionId)) {
          throw browserError('INVALID_REQUEST', 'CDP 请求需要有效的会话标识。')
        }
        // For legacy tabs without a session ID, the authenticated DSH renderer
        // is trusted to supply the Owner session when it starts a binding.
        if ((page.sessionId !== undefined && page.sessionId !== data.sessionId) ||
            (page.cdp && page.cdp.sessionId !== data.sessionId)) {
          throw browserError('FORBIDDEN_OWNER', 'CDP 绑定属于其他会话。')
        }
        if (action === 'cdp-stop') {
          if (page.cdp) (await page.cdp.ready).stop()
          return {}
        }
        if (!page.cdp && action === 'cdp-start') {
          const binding = { sessionId: data.sessionId }
          page.cdp = binding
          binding.ready = startBrowserCdpProxy(wc, {
            validateUrl: url => browserUrl(url, forbiddenOrigins),
            onStop: () => { if (page.cdp === binding) delete page.cdp },
          })
        }
        return page.cdp ? (await page.cdp.ready).endpoint : null
      }
      case 'agent':
        return this.runAgentAction(page, data, forbiddenOrigins)
      case 'bounds':
        page.rect = data.rect
        this.restack(owner)
        break
      case 'hide':
        page.rect = null
        page.view.setVisible(false)
        break
      case 'navigate': {
        const nextUrl = browserUrl(data.url, forbiddenOrigins)
        this.resetNavState(page, nextUrl)
        void wc.loadURL(nextUrl).catch(error => {
          if (!page.navState.authSignal && !page.navError) this.state(page, `页面加载失败：${error.message}`)
        })
        break
      }
      case 'back':
        if (wc.navigationHistory?.canGoBack?.()) wc.navigationHistory.goBack()
        break
      case 'forward':
        if (wc.navigationHistory?.canGoForward?.()) wc.navigationHistory.goForward()
        break
      case 'reload':
        this.resetNavState(page, wc.getURL?.() || page.navState.finalUrl)
        wc.reload()
        break
      case 'close':
        this.close(page)
        return {}
      default:
        throw browserError('UNSUPPORTED_ACTION', '不支持的侧栏浏览器操作。')
    }
    return this.state(page)
  }

  restack(owner) {
    for (const page of this.ownerPages(owner)) {
      if (!owner.visible || owner.blocked || !page.rect) { page.view.setVisible(false); continue }
      const outer = owner.view.getBounds()
      // DOM rects are CSS pixels; native view bounds are DIP.
      const zoom = owner.view.webContents.getZoomFactor()
      const bounds = viewBounds({
        x: page.rect.x * zoom,
        y: page.rect.y * zoom,
        width: page.rect.width * zoom,
        height: page.rect.height * zoom,
      }, outer)
      const left = Math.max(outer.x, bounds.x), top = Math.max(outer.y, bounds.y)
      const width = Math.min(outer.x + outer.width, bounds.x + bounds.width) - left
      const height = Math.min(outer.y + outer.height, bounds.y + bounds.height) - top
      if (width <= 0 || height <= 0) { page.view.setVisible(false); continue }
      page.view.setBounds({ x: left, y: top, width, height })
      this.window.contentView.addChildView(page.view)
      page.view.setVisible(true)
    }
  }

  hideOwner(owner) {
    for (const page of this.ownerPages(owner)) page.view.setVisible(false)
  }

  closeOwner(owner) {
    for (const page of this.ownerPages(owner)) this.close(page)
    for (const entry of this.ownerOffscreenPages(owner)) void this.closeOffscreen(entry)
  }

  close(page) {
    page.closed = true
    if (page.cdp) void page.cdp.ready.then(proxy => proxy.stop(), () => {})
    this.clearSettleTimer(page)
    this.clearHttp403Timer(page)
    this.pages.delete(page.id)
    this.window.contentView.removeChildView(page.view)
    page.view.webContents.close()
  }
}
