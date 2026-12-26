import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { headlessArgs, resolveChrome } from './headless-chrome.js'

const source = await readFile(new URL('../src/agent-client/proposal-inbox.js', import.meta.url), 'utf8')
const moduleSource = source + '\nexport { waitingInboxTasks, inboxReviewRequest }'
const { waitingInboxTasks, inboxReviewRequest } = await import(
  'data:text/javascript;base64,' + Buffer.from(moduleSource).toString('base64')
)

test('inbox aggregates pending proposals, plans and tasks in updated order', () => {
  const rows = [
    { kind: 'proposal', status: 'needs_user', bot: 'a', updated: 10 },
    { kind: 'plan', status: 'needs_user', bot: 'b', updated: 30 },
    { kind: 'proposal', status: 'done', bot: 'a', updated: 40 },
    { kind: 'task', status: 'needs_user', bot: 'c', updated: 20 },
  ]
  assert.deepEqual(Array.from(waitingInboxTasks(rows), row => row.bot), ['b', 'c', 'a'])
  assert.equal(waitingInboxTasks().length, 0)
  assert.equal(rows[0].bot, 'a')
})

test('inbox preserves proposal review verbs and routes ordinary task approval through upsert', () => {
  for (const verb of ['approve_once', 'draft_worktree', 'trust_category_l3', 'ignore_demote', 'approve']) {
    assert.equal(inboxReviewRequest({ id: 'x' }, verb).action, 'task_' + verb)
    assert.equal(inboxReviewRequest({ id: 'x' }, verb).id, 'x')
  }
  assert.equal(inboxReviewRequest({ id: 'x' }, 'upsert').task.status, 'in_progress')
})

const chrome = resolveChrome()
test('inbox rail and decision deck fit light, dark, and narrow viewports', { skip: !chrome }, async () => {
  const css = source.match(/style\.textContent = `([\s\S]*?)`/)[1]
  const dir = await mkdtemp(join(tmpdir(), 'kode-inbox-layout-'))
  try {
    const page = join(dir, 'inbox.html')
    await writeFile(page, `<!doctype html><meta charset="utf-8">
      <iframe width="920" height="520"></iframe><iframe width="320" height="360"></iframe><output></output>
      <script>
        const markup = '<div class="kode-inbox"><button class="kode-inbox-trigger"><svg width="18" height="18"></svg>Inbox</button></div>'
          + '<dialog class="kode-inbox-drawer"><header class="drawer-c-top">Review desk<button>×</button></header>'
          + '<div class="drawer-c-split"><div class="deck-queue"><button class="deck-item active">First item</button></div>'
          + '<article class="deck-detail"><div class="deck-detail-scroll"><div class="evidence-item"><code>'
          + 'longword'.repeat(50) + '</code></div></div><footer class="deck-footer"><button class="aui-btn aui-btn-primary">Approve once</button><button class="aui-btn aui-btn-outline">Create draft</button></footer></article></div></dialog>'
        const state = [...document.querySelectorAll('iframe')].flatMap(frame => {
          const doc = frame.contentDocument
          const win = frame.contentWindow
          doc.body.innerHTML = '<style>' + ${JSON.stringify(css)} + '</style>' + markup
          const trigger = doc.querySelector('.kode-inbox-trigger')
          const glyph = trigger.querySelector('svg').getBoundingClientRect()
          const dialog = doc.querySelector('dialog')
          const split = doc.querySelector('.drawer-c-split')
          const detail = doc.querySelector('.deck-detail-scroll')
          dialog.showModal()
          return [false, true].map(dark => {
            doc.body.toggleAttribute('data-ds-dark-theme', dark)
            const bounds = dialog.getBoundingClientRect()
            return [win.getComputedStyle(trigger).borderTopWidth, glyph.width, glyph.height,
              bounds.left >= 0 && bounds.right <= win.innerWidth && bounds.bottom <= win.innerHeight,
              dialog.scrollWidth <= dialog.clientWidth && detail.scrollWidth <= detail.clientWidth,
              win.getComputedStyle(split).gridTemplateColumns.split(' ').length,
              win.getComputedStyle(dialog).backgroundColor, win.getComputedStyle(dialog).color]
          })
        })
        document.querySelector('output').textContent = JSON.stringify(state)
      </script>`)
    const { stdout } = await promisify(execFile)(chrome, [...headlessArgs, '--dump-dom', `--user-data-dir=${dir}`, `file://${page}`], { timeout: 15000 })
    assert.deepEqual(JSON.parse(stdout.match(/<output>(.*?)<\/output>/)?.[1] ?? 'null'), [
      ['0px', 18, 18, true, true, 2, 'rgb(255, 255, 255)', 'rgb(17, 19, 24)'],
      ['0px', 18, 18, true, true, 2, 'rgb(22, 25, 32)', 'rgb(242, 244, 248)'],
      ['0px', 18, 18, true, true, 1, 'rgb(255, 255, 255)', 'rgb(17, 19, 24)'],
      ['0px', 18, 18, true, true, 1, 'rgb(22, 25, 32)', 'rgb(242, 244, 248)'],
    ])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
