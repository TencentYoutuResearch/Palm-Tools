import { readSection } from '../scripts/client-section.js'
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

test('standalone sidebar inbox entry is removed and consolidated into PA cockpit', async () => {
  const sidebarSource = await readFile(new URL('../src/agent-client/workspace-sidebar.js', import.meta.url), 'utf8')
  const paSource = readSection('pa-cockpit.js')
  assert.equal(/h\(ProposalInbox\b/.test(sidebarSource), false, 'workspace-sidebar.js must not render standalone ProposalInbox')
  assert.equal(/kode-inbox-trigger/.test(source), false, 'proposal-inbox.js must not inject a duplicate sidebar button')
  assert.match(paSource, /waitingInboxTasks/, 'pa-cockpit.js must absorb local waiting inbox tasks')
  assert.match(paSource, /UnifiedActivityFeed, { embedded: true/, 'PA reviews must share the activity dispatcher')
})

const chrome = resolveChrome()
test('inbox decision deck fits light, dark, and narrow viewports', { skip: !chrome }, async () => {
  const css = source.match(/style\.textContent = `([\s\S]*?)`/)[1]
  const dir = await mkdtemp(join(tmpdir(), 'kode-inbox-layout-'))
  try {
    const page = join(dir, 'inbox.html')
    await writeFile(page, `<!doctype html><meta charset="utf-8">
      <iframe width="920" height="520"></iframe><iframe width="320" height="360"></iframe><output></output>
      <script>
        const markup = '<dialog class="kode-inbox-drawer"><header class="drawer-c-top">Review desk<button>×</button></header>'
          + '<div class="drawer-c-split"><div class="deck-queue"><button class="deck-item active">First item</button></div>'
          + '<article class="deck-detail"><div class="deck-detail-scroll"><div class="evidence-item"><code>'
          + 'longword'.repeat(50) + '</code></div></div><footer class="deck-footer"><button class="aui-btn aui-btn-primary">Approve once</button><button class="aui-btn aui-btn-outline">Create draft</button></footer></article></div></dialog>'
        const state = [...document.querySelectorAll('iframe')].flatMap(frame => {
          const doc = frame.contentDocument
          const win = frame.contentWindow
          doc.body.innerHTML = '<style>' + ${JSON.stringify(css)} + '</style>' + markup
          const dialog = doc.querySelector('dialog')
          const split = doc.querySelector('.drawer-c-split')
          const detail = doc.querySelector('.deck-detail-scroll')
          dialog.showModal()
          return [false, true].map(dark => {
            doc.body.toggleAttribute('data-ds-dark-theme', dark)
            const bounds = dialog.getBoundingClientRect()
            return [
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
      [true, true, 2, 'rgba(250, 252, 255, 0.84)', 'rgb(17, 19, 24)'],
      [true, true, 2, 'rgba(18, 22, 34, 0.8)', 'rgb(242, 244, 248)'],
      [true, true, 1, 'rgba(250, 252, 255, 0.84)', 'rgb(17, 19, 24)'],
      [true, true, 1, 'rgba(18, 22, 34, 0.8)', 'rgb(242, 244, 248)'],
    ])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
