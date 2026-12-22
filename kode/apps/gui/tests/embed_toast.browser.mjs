import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { chromium } from 'playwright'
import { createServer } from 'vite'

const embedTemplate = readFileSync(new URL('../../../deploy/embed.js', import.meta.url), 'utf8')
const embedScript = embedTemplate.replace(
  '__KODE_EMBED_CONFIG__',
  JSON.stringify({ platform: 'macos', localDsh: false, attributes: {}, drag: null }),
)

// Real 1x1 blue PNG pixel (decodes with naturalWidth=1, naturalHeight=1 in Chromium).
const VALID_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg=='

test('deploy/embed.js renders compact Shadow DOM toasts with avatar, fallback, truncation, MAX_TOASTS=3, and dark/light themes in Chromium', async (t) => {
  const server = await createServer({ server: { host: '127.0.0.1', port: 0 } })
  t.after(() => server.close())
  await server.listen()

  const browser = await chromium.launch()
  t.after(() => browser.close())

  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })

  // Capture closed shadow roots in test harness without weakening embed.js's mode:'closed'.
  await page.addInitScript(() => {
    const origAttachShadow = Element.prototype.attachShadow
    window.__capturedShadowRoots = []
    Element.prototype.attachShadow = function (init) {
      const shadow = origAttachShadow.call(this, init)
      if (this.tagName.toLowerCase() === 'kode-host-layer') {
        window.__capturedShadowRoots.push(shadow)
      }
      return shadow
    }
  })

  const fixtureUrl = new URL('/embed-toast-fixture', server.resolvedUrls.local[0]).href
  await page.route(fixtureUrl, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html><head><title>Embed Toast Fixture</title></head><body><main>DSH view</main></body></html>',
    }),
  )

  await page.goto(fixtureUrl)
  await page.addScriptTag({ content: embedScript })

  const metrics = await page.evaluate(
    async ({ validPng }) => {
      const { buildEmbedToastPayload } = await import('/src/lib/embed_toast.ts')
      const { pushToast, clearToasts, toasts, countToastGraphemes } = await import('/src/lib/toast.ts')
      const readStore = (store) => {
        let current
        const unsub = store.subscribe((value) => {
          current = value
        })
        unsub()
        return current
      }

      const getShadow = () => window.__capturedShadowRoots[0]
      const waitFrame = () =>
        new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const waitImg = (img) =>
        img.complete
          ? Promise.resolve()
          : new Promise((resolve) => {
              img.addEventListener('load', resolve, { once: true })
              img.addEventListener('error', resolve, { once: true })
            })

      // 1) Long 1024-char multi-line Markdown toast forwarded through buildEmbedToastPayload with valid PNG avatar
      clearToasts()
      const longMarkdown = [
        '# 构建与回归验证完成报告 🚀',
        '',
        '已完成 **DSH 沉浸模式内联通知**、*圆形头像渲染*、`deploy/embed.js` 胶囊样式与 [验证用例](https://example.com/run/42)。',
        '',
        ...Array.from(
          { length: 28 },
          (_, i) => `- 检查项 #${i + 1}：确保长段多行 Markdown 不会被原样展开撑爆屏幕内容区域`,
        ),
      ].join('\n')

      const id1 = pushToast({
        severity: 'success',
        format: 'markdown',
        status: 'done',
        title: '小柯 · 任务已完成 — 包含一个超长的标题用于检验单行省略效果不会被撑开',
        detail: longMarkdown,
        sourceKind: 'partner',
        sourceLabel: '小柯',
        botId: 'bot_xiaoke',
        durationMs: 30_000,
      })
      const stored1 = readStore(toasts).find((t) => t.id === id1)
      const payload1 = buildEmbedToastPayload(stored1, {
        theme: 'dark',
        avatarDataUrl: validPng,
      })
      window.__kodeHostReceive(payload1)
      await waitFrame()

      const shadow = getShadow()
      const card1 = shadow.querySelector('[data-toast-id="' + id1 + '"]')
      const img1 = card1.querySelector('img.avatar-img')
      await waitImg(img1)
      const rect1 = card1.getBoundingClientRect()
      const avatarRect1 = card1.querySelector('.avatar-face').getBoundingClientRect()
      const titleEl1 = card1.querySelector('.title')
      const detailEl1 = card1.querySelector('.detail')
      const detailStyle1 = getComputedStyle(detailEl1)
      const card1DarkBg = getComputedStyle(card1).backgroundColor

      const case1 = {
        rawMarkdownGraphemes: countToastGraphemes(longMarkdown),
        forwardedDetailGraphemes: countToastGraphemes(payload1.detail),
        forwardedDetailEndsWithEllipsis: payload1.detail.endsWith('…'),
        forwardedDetailHasNewline: payload1.detail.includes('\n'),
        cardWidth: Math.round(rect1.width),
        cardHeight: Math.round(rect1.height),
        avatarWidth: Math.round(avatarRect1.width),
        avatarHeight: Math.round(avatarRect1.height),
        avatarRadius: getComputedStyle(card1.querySelector('.avatar-face')).borderRadius,
        imgNaturalWidth: img1.naturalWidth,
        detailWhiteSpace: detailStyle1.whiteSpace,
        detailLineClamp: detailStyle1.webkitLineClamp,
        titleOverflowingCard: titleEl1.getBoundingClientRect().right > rect1.right + 1,
        statusDotVisible: !card1.querySelector('.status-dot').hidden,
        darkBg: card1DarkBg,
      }

      // 2) Live theme switch dark -> light updates existing card styling
      window.__kodeHostReceive({ type: 'theme', theme: 'light' })
      await waitFrame()
      const card1LightBg = getComputedStyle(card1).backgroundColor

      // 3) Direct raw 1024-char multi-line Markdown without pre-truncation STILL stays compact in embed.js
      window.__kodeHostReceive({
        type: 'toast',
        id: 200,
        severity: 'warning',
        status: 'awaiting',
        title: '需要确认',
        detail: longMarkdown.slice(0, 1024),
        sourceLabel: '审核助手',
        avatarDataUrl: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
        durationMs: 30_000,
        theme: 'light',
      })
      await waitFrame()
      const cardRaw = shadow.querySelector('[data-toast-id="200"]')
      const rectRaw = cardRaw.getBoundingClientRect()
      const caseRaw = {
        cardWidth: Math.round(rectRaw.width),
        cardHeight: Math.round(rectRaw.height),
        svgImgRejected: cardRaw.querySelector('img') === null,
        fallbackBadgeText: cardRaw.querySelector('.avatar-badge')?.textContent ?? null,
      }

      // 4) Broken PNG data URL triggers onerror fallback, and in-place id update swaps in valid PNG without replacing DOM node
      window.__kodeHostReceive({
        type: 'toast',
        id: 300,
        severity: 'info',
        status: 'running',
        title: '异步头像补齐',
        detail: '等待头像解析',
        sourceLabel: 'Kit',
        avatarDataUrl: 'data:image/png;base64,NOT_A_VALID_PNG',
        durationMs: 30_000,
        theme: 'dark',
      })
      const card300 = shadow.querySelector('[data-toast-id="300"]')
      const brokenImg = card300.querySelector('img.avatar-img')
      if (brokenImg) await waitImg(brokenImg)
      await waitFrame()
      const fallbackAfterBroken = {
        imgRemoved: card300.querySelector('img') === null,
        badgeText: card300.querySelector('.avatar-badge')?.textContent ?? null,
      }

      window.__kodeHostReceive({
        type: 'toast',
        id: 300,
        severity: 'info',
        status: 'running',
        title: '异步头像补齐',
        detail: '等待头像解析',
        sourceLabel: 'Kit',
        avatarDataUrl: validPng,
        durationMs: 30_000,
        theme: 'dark',
      })
      await waitFrame()
      const card300After = shadow.querySelector('[data-toast-id="300"]')
      const patchedImg = card300After.querySelector('img.avatar-img')
      await waitImg(patchedImg)
      const inPlaceUpdate = {
        sameDomNode: card300After === card300,
        imgNaturalWidth: patchedImg.naturalWidth,
      }

      // 5) MAX_TOASTS = 3: pushing 2 more toasts keeps only latest 3 cards
      window.__kodeHostReceive({
        type: 'toast',
        id: 400,
        severity: 'error',
        status: 'failed',
        title: '系统错误',
        detail: '连接中断',
        durationMs: 30_000,
        theme: 'dark',
      })
      window.__kodeHostReceive({
        type: 'toast',
        id: 500,
        severity: 'info',
        status: 'system',
        title: '已复制路径',
        detail: '/tmp/test.txt',
        durationMs: 30_000,
        theme: 'light',
      })
      await waitFrame()
      const visibleIdsAfterCap = [...shadow.querySelectorAll('.toast')].map((el) =>
        el.getAttribute('data-toast-id'),
      )
      const systemCardHasSvgIcon = shadow.querySelector('[data-toast-id="500"] .avatar-face svg') !== null

      // 6) toast-dismiss removes exact id, and clicking × removes card
      window.__kodeHostReceive({ type: 'toast-dismiss', id: 400 })
      await waitFrame()
      const idsAfterDismiss = [...shadow.querySelectorAll('.toast')].map((el) =>
        el.getAttribute('data-toast-id'),
      )

      shadow.querySelector('[data-toast-id="500"] button.close').click()
      await waitFrame()
      const idsAfterCloseClick = [...shadow.querySelectorAll('.toast')].map((el) =>
        el.getAttribute('data-toast-id'),
      )

      clearToasts()
      return {
        case1,
        card1LightBg,
        caseRaw,
        fallbackAfterBroken,
        inPlaceUpdate,
        visibleIdsAfterCap,
        systemCardHasSvgIcon,
        idsAfterDismiss,
        idsAfterCloseClick,
      }
    },
    { validPng: VALID_PNG_DATA_URL },
  )

  console.log('Playwright embed toast metrics:', JSON.stringify(metrics, null, 2))

  // Assertions on case 1 (forwarded 1024+ char Markdown + valid PNG avatar)
  assert.ok(metrics.case1.rawMarkdownGraphemes > 1000)
  assert.equal(metrics.case1.forwardedDetailGraphemes, 100)
  assert.equal(metrics.case1.forwardedDetailEndsWithEllipsis, true)
  assert.equal(metrics.case1.forwardedDetailHasNewline, false)
  assert.ok(metrics.case1.cardWidth <= 320, `cardWidth=${metrics.case1.cardWidth}`)
  assert.ok(metrics.case1.cardHeight <= 80, `cardHeight=${metrics.case1.cardHeight} should be compact`)
  assert.equal(metrics.case1.avatarWidth, 32)
  assert.equal(metrics.case1.avatarHeight, 32)
  assert.equal(metrics.case1.avatarRadius, '50%')
  assert.equal(metrics.case1.imgNaturalWidth, 1)
  assert.notEqual(metrics.case1.detailWhiteSpace, 'pre-wrap')
  assert.equal(metrics.case1.detailLineClamp, '2')
  assert.equal(metrics.case1.titleOverflowingCard, false)
  assert.equal(metrics.case1.statusDotVisible, true)
  assert.notEqual(metrics.case1.darkBg, metrics.card1LightBg, 'theme message should switch toast background color')

  // Assertions on caseRaw (raw 1024-char Markdown + rejected SVG data URL)
  assert.ok(metrics.caseRaw.cardWidth <= 320)
  assert.ok(metrics.caseRaw.cardHeight <= 80, `raw 1024-char cardHeight=${metrics.caseRaw.cardHeight} must remain compact`)
  assert.equal(metrics.caseRaw.svgImgRejected, true)
  assert.equal(metrics.caseRaw.fallbackBadgeText, '审')

  // Assertions on broken image fallback + in-place avatar upgrade
  assert.equal(metrics.fallbackAfterBroken.imgRemoved, true)
  assert.equal(metrics.fallbackAfterBroken.badgeText, 'K')
  assert.equal(metrics.inPlaceUpdate.sameDomNode, true)
  assert.equal(metrics.inPlaceUpdate.imgNaturalWidth, 1)

  // Assertions on MAX_TOASTS=3, system icon fallback, toast-dismiss, and close button
  assert.deepEqual(metrics.visibleIdsAfterCap, ['300', '400', '500'])
  assert.equal(metrics.systemCardHasSvgIcon, true)
  assert.deepEqual(metrics.idsAfterDismiss, ['300', '500'])
  assert.deepEqual(metrics.idsAfterCloseClick, ['300'])
})
