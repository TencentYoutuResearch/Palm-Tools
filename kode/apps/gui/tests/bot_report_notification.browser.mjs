import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chromium } from 'playwright'
import { createServer } from 'vite'

test('report summaries preserve Markdown content and truncate plain graphemes', async t => {
  const server = await createServer({ server: { host: '127.0.0.1', port: 0 } })
  t.after(() => server.close())
  await server.listen()
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage()
  const fixture = new URL('/report-fixture', server.resolvedUrls.local[0]).href
  await page.route(fixture, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Report fixture</title>' }))
  await page.goto(fixture)
  const result = await page.evaluate(async () => {
    const { reportNotificationSummary: summary } = await import('/src/lib/bot_report_notification.ts')
    const emoji = '👩🏽‍💻'
    return [
      summary('【Envelope】\n\n# Head\n\n> **bold** and ~~old~~\n\n- [anchor](https://example.com)\n- ![alt](example.png)\n\n```js\nconst   value = 1;\n```\n\nInline `code`.\n\n<script>discard()</script>\n\n<style>discard</style>'),
      summary('<pre><code>line 1\nline 2</code></pre>'),
      summary('**' + emoji.repeat(220) + '**'),
      summary('**' + emoji.repeat(221) + '**'),
    ]
  })
  const emoji = '👩🏽‍💻'
  assert.deepEqual(result, [
    'Head bold and old • anchor • alt const value = 1; Inline code.',
    'line 1 line 2',
    emoji.repeat(220),
    emoji.repeat(219) + '…',
  ])
})
