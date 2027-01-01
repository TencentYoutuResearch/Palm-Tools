/** Partner main-session right-sidebar pending browser authorization queue UI.
 * Reuses DSH sidebar browser theme tokens and primitives so native Electron
 * WebContentsView bounds resize cleanly below this flex sibling. */

const STYLE_TAG_ID = '@kode/dsh-browser/PartnerAuthQueue.css'

const PARTNER_AUTH_QUEUE_CSS = [
  '.kode-browser-auth-queue{flex:none;display:flex;flex-direction:column;gap:6px;padding:8px 10px;border-bottom:1px solid var(--kode-float-border,var(--dsw-alias-border-l3));background:var(--kode-l2-surface,color-mix(in srgb,var(--dsw-alias-bg-layer-1) 76%,transparent));color:var(--dsw-alias-label-primary);max-height:220px;overflow-y:auto;backdrop-filter:none;-webkit-backdrop-filter:none}',
  '.kode-browser-auth-head{display:flex;align-items:center;gap:6px;font:var(--dsw-font-xxs-12);font-weight:500;color:var(--dsw-alias-label-primary)}',
  '.kode-browser-auth-dot{width:6px;height:6px;border-radius:999px;flex:none;background:var(--dsw-alias-state-warn-primary, var(--dsw-alias-state-business-primary))}',
  '.kode-browser-auth-list{display:flex;flex-direction:column;gap:6px}',
  '.kode-browser-auth-item{display:flex;flex-direction:column;gap:5px;padding:7px 8px;border-radius:var(--dsw-radius-sm);background:var(--kode-l2-card-bg,color-mix(in srgb,var(--dsw-alias-bg-base) 82%,transparent));border:1px solid var(--kode-float-border,var(--dsw-alias-border-l2));backdrop-filter:none;-webkit-backdrop-filter:none}',
  '.kode-browser-auth-item[data-opened="1"]{border-color:color-mix(in srgb, var(--dsw-alias-state-business-primary) 45%, var(--kode-float-border,var(--dsw-alias-border-l2)))}',
  '.kode-browser-auth-row{display:flex;align-items:center;gap:6px;min-width:0}',
  '.kode-browser-auth-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:var(--dsw-font-xxs-12);font-weight:500;color:var(--dsw-alias-label-primary)}',
  '.kode-browser-auth-badge{flex:none;font:var(--dsw-font-xxxs-11);padding:1px 6px;border-radius:999px;background:var(--dsw-alias-state-warn-tertiary);color:var(--dsw-alias-label-secondary)}',
  '.kode-browser-auth-dismiss{flex:none;width:20px;height:20px;padding:0;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;display:inline-flex;align-items:center;justify-content:center;font-size:14px;line-height:1}',
  '.kode-browser-auth-dismiss:hover:not(:disabled){color:var(--dsw-alias-label-primary);background:var(--dsw-alias-interactive-bg-hover)}',
  '.kode-browser-auth-target{font:var(--dsw-font-xxxs-11);color:var(--dsw-alias-label-secondary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
  '.kode-browser-auth-actions{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding-top:1px}',
  '.kode-browser-auth-btn{height:24px;padding:0 8px;border-radius:var(--dsw-radius-sm);font:var(--dsw-font-xxxs-11);cursor:pointer;border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}',
  '.kode-browser-auth-btn[data-variant="primary"]{background:var(--dsw-alias-state-business-primary);border-color:transparent;color:#fff}.kode-browser-auth-btn[data-variant="ghost"]{background:transparent;border-color:transparent;color:var(--dsw-alias-label-secondary)}.kode-browser-auth-btn:disabled{opacity:.55;cursor:default}',
  '.kode-browser-auth-error{font:var(--dsw-font-xxxs-11);color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent);padding:4px 6px;border-radius:var(--dsw-radius-sm);overflow-wrap:anywhere}@media(prefers-reduced-transparency:reduce){.kode-browser-auth-queue{background:var(--dsw-alias-bg-layer-1)}.kode-browser-auth-item{background:var(--dsw-alias-bg-base)}}@media(prefers-contrast:more){.kode-browser-auth-queue{background:var(--dsw-alias-bg-layer-1);border-bottom:1px solid var(--kode-a11y-border,var(--dsw-alias-border-l2))}.kode-browser-auth-item{background:var(--dsw-alias-bg-base);border:1px solid var(--kode-a11y-border,var(--dsw-alias-border-l2))}}',
].join('')

function ensurePartnerAuthQueueStyle() {
  if (typeof document === 'undefined' || !document.head) return
  if (document.querySelector(`style[data-plugin-css=${JSON.stringify(STYLE_TAG_ID)}]`) !== null) return
  const tag = document.createElement('style')
  tag.dataset.plugin = '@kode/dsh-browser'
  tag.dataset.pluginCss = STYLE_TAG_ID
  tag.textContent = PARTNER_AUTH_QUEUE_CSS
  document.head.appendChild(tag)
}

function interpolateCopy(template, params) {
  return params
    ? String(template).replace(/\{(\w+)\}/g, (match, key) => (Object.hasOwn(params, key) ? String(params[key]) : match))
    : String(template)
}

function createCopyTranslator(locale) {
  return (key, params) => {
    if (typeof locale?.t === 'function') {
      try {
        const translated = locale.t(key, params)
        if (typeof translated === 'string' && translated) return translated
      } catch {}
    }
    return interpolateCopy(key, params)
  }
}

function formatTargetLabel(item) {
  const host = typeof item.loginHost === 'string' ? item.loginHost.trim() : ''
  const url = typeof item.displayUrl === 'string' ? item.displayUrl.trim() : ''
  if (host && url) {
    try {
      const parsed = new URL(url)
      if (parsed.hostname === host) return url
    } catch {}
    return `${host} · ${url}`
  }
  return host || url
}

function emptySubscribe() {
  return () => {}
}

function zeroRevision() {
  return 0
}

export function createPartnerAuthQueueComponent(React, defaultPrimitives) {
  const h = React.createElement

  return function PartnerAuthQueue({ controller, sessionId, primitives = defaultPrimitives }) {
    const Button = primitives?.Button
    const renderActionButton = ({ variant, disabled, action, onClick, label }) => {
      if (typeof Button === 'function') {
        return h(Button, {
          type: 'button',
          size: 'sm',
          variant,
          disabled,
          'data-kode-partner-auth-action': action,
          onClick,
        }, label)
      }
      return h('button', {
        type: 'button',
        className: 'kode-browser-auth-btn',
        'data-variant': variant,
        'data-kode-partner-auth-action': action,
        disabled,
        onClick,
      }, label)
    }
    ensurePartnerAuthQueueStyle()
    React.useSyncExternalStore(
      controller?.subscribe ?? emptySubscribe,
      controller?.getSnapshot ?? zeroRevision,
      controller?.getSnapshot ?? zeroRevision,
    )
    React.useSyncExternalStore(
      controller?.locale?.subscribe ?? emptySubscribe,
      controller?.locale?.revision ?? zeroRevision,
      controller?.locale?.revision ?? zeroRevision,
    )
    const items = typeof controller?.getItems === 'function' ? controller.getItems(sessionId) : []
    if (!items.length) return null
    const t = createCopyTranslator(controller?.locale)
    return h('section', {
      className: 'kode-browser-auth-queue',
      role: 'region',
      'aria-label': t('子会话浏览器待授权队列'),
      'data-kode-partner-auth-queue': '',
      'data-count': String(items.length),
    },
    h('div', { className: 'kode-browser-auth-head' },
      h('span', { className: 'kode-browser-auth-dot', 'aria-hidden': true }),
      h('span', null, t('子会话待授权（{count}）', { count: items.length }))),
    h('div', { className: 'kode-browser-auth-list' },
      items.map(item => {
        const title = item.sourceTitle || t('未命名会话')
        const targetLabel = formatTargetLabel(item)
        const busy = Boolean(item.resuming || item.openingSession)
        return h('div', {
          key: item.key,
          className: 'kode-browser-auth-item',
          'data-kode-partner-auth-item': item.sourceSessionId,
          'data-opened': item.opened ? '1' : '0',
        },
        h('div', { className: 'kode-browser-auth-row' },
          h('span', { className: 'kode-browser-auth-title', title }, title),
          h('span', { className: 'kode-browser-auth-badge' },
            item.code === 'CAPTCHA_REQUIRED' ? t('需完成验证') : t('需登录授权')),
          h('button', {
            type: 'button',
            className: 'kode-browser-auth-dismiss',
            'aria-label': t('忽略'),
            title: t('忽略'),
            'data-kode-partner-auth-action': 'dismiss',
            disabled: busy,
            onClick: () => controller.dismiss(item.key),
          }, '×')),
        targetLabel && h('div', {
          className: 'kode-browser-auth-target',
          title: item.displayUrl || targetLabel,
        }, targetLabel),
        h('div', { className: 'kode-browser-auth-actions' },
          renderActionButton({
            variant: item.opened ? 'outline' : 'primary',
            disabled: busy,
            action: 'login',
            onClick: () => { void controller.openLogin(item.key) },
            label: t('去登录/授权'),
          }),
          renderActionButton({
            variant: item.opened ? 'primary' : 'outline',
            disabled: busy,
            action: 'resume',
            onClick: () => { void controller.resumeSession(item.key) },
            label: item.resuming ? t('正在通知继续…') : t('我已授权，继续'),
          }),
          renderActionButton({
            variant: 'ghost',
            disabled: busy,
            action: 'open-session',
            onClick: () => { void controller.openSourceSession(item.key) },
            label: t('打开原任务会话'),
          })),
        item.error && h('div', {
          className: 'kode-browser-auth-error',
          role: 'alert',
          'data-kode-partner-auth-error': '',
        }, item.error))
      })))
  }
}

const componentCache = new WeakMap()

export function renderPartnerAuthQueue(React, primitives, controller, sessionId) {
  if (!React || !controller || !sessionId) return null
  let Component = componentCache.get(React)
  if (!Component) {
    Component = createPartnerAuthQueueComponent(React, primitives)
    componentCache.set(React, Component)
  }
  return React.createElement(Component, { controller, sessionId, primitives })
}
