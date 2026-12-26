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
test('inbox dialog fits a narrow viewport with readable light and dark colors', { skip: !chrome }, async () => {
  const css = source.split('\n').filter(line => line.startsWith('.kode-inbox')).join('\n')
  const dir = await mkdtemp(join(tmpdir(), 'kode-inbox-layout-'))
  try {
    const page = join(dir, 'inbox.html')
    await writeFile(page, `<!doctype html><meta charset="utf-8"><style>${css}</style>
      <iframe width="320" height="240"></iframe><output></output>
      <script>
        const doc = document.querySelector('iframe').contentDocument
        doc.body.innerHTML = '<style>${css.replaceAll('\n', ' ')}</style><dialog class="kode-inbox-drawer"><header>Inbox<button>×</button></header>'
          + '<article><h3>' + 'longword'.repeat(50) + '</h3><div class="kode-inbox-actions"><button>Approve once</button><button>Trust this category automatically</button></div></article>'.repeat(10) + '</dialog>'
        const dialog = doc.querySelector('dialog')
        dialog.showModal()
        const state = [[ '#fff', '#222' ], [ '#222', '#fff' ]].map(([bg, fg]) => {
          doc.body.style.setProperty('--dsw-alias-bg-layer-1', bg)
          doc.body.style.setProperty('--dsw-alias-label-primary', fg)
          const bounds = dialog.getBoundingClientRect()
          const computed = doc.defaultView.getComputedStyle(dialog)
          return [bounds.right <= 320, bounds.bottom <= 240, dialog.scrollWidth <= dialog.clientWidth,
            dialog.scrollHeight > dialog.clientHeight, computed.backgroundColor, computed.color]
        })
        document.querySelector('output').textContent = JSON.stringify(state)
      </script>`)
    const { stdout } = await promisify(execFile)(chrome, [...headlessArgs, '--dump-dom', `--user-data-dir=${dir}`, `file://${page}`], { timeout: 15000 })
    assert.deepEqual(JSON.parse(stdout.match(/<output>(.*?)<\/output>/)?.[1] ?? 'null'), [
      [true, true, true, true, 'rgb(255, 255, 255)', 'rgb(34, 34, 34)'],
      [true, true, true, true, 'rgb(34, 34, 34)', 'rgb(255, 255, 255)'],
    ])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
