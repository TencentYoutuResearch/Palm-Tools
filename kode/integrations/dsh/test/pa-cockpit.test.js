import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { headlessArgs, resolveChrome } from './headless-chrome.js'

const source = await readFile(new URL('../src/agent-client/pa-cockpit.js', import.meta.url), 'utf8')
const apiSource = await readFile(new URL('../src/pa-api.js', import.meta.url), 'utf8')
const messagesTable = JSON.parse(await readFile(new URL('../locale/table/messages.json', import.meta.url), 'utf8'))

const moduleSource = source + `
export {
  PA_TASTE_SLOT_META,
  PA_PROPOSAL_ACTIONS,
  PA_STYLES,
  paPendingTotal,
  isSessionPaPrivate,
  buildPrivateScopeUpdate,
  buildTasteSlotUpdate,
  buildDodRulesUpdate,
  paReviewPayload,
  proposalDisplayTitle,
  proposalDisplayDesc,
  paErrorMessage,
  normalizePaSessionId,
  resolvePaSessionId,
  resolvePaOpenSessionTarget,
  buildPaMessageRequest,
  buildPaModelSwitchRequest,
  stripPaProposalPrefix,
  mergePaStreamEvents,
  reconcilePaTimeline,
  resolvePaModelOptions,
}
`
const mod = await import('data:text/javascript;base64,' + Buffer.from(moduleSource).toString('base64'))

test('PA taste profile defines the exact 8 fixed slots and all 5 proposal actions', () => {
  assert.deepEqual(mod.PA_TASTE_SLOT_META.map(slot => slot.key), [
    'ui_visual',
    'layout_alignment',
    'code_style',
    'verification_rigor',
    'communication_tone',
    'tool_preference',
    'safety_boundary',
    'architecture_bias',
  ])
  assert.deepEqual(mod.PA_PROPOSAL_ACTIONS.map(action => action.id), [
    'approve_once',
    'draft_worktree',
    'discuss_with_pa',
    'trust_category_l3',
    'ignore_demote',
  ])
})

test('PA pending badge total, taste slot update, DoD update, and review payloads match contract', () => {
  assert.equal(mod.paPendingTotal({ pending_proposals_count: 3, pending_inbox_count: 2 }), 5)
  assert.equal(mod.paPendingTotal(null), 0)
  assert.deepEqual(mod.buildTasteSlotUpdate({ version: 7 }, 'ui_visual', '  克制极简  '), {
    expected_version: 7,
    taste_slots: { ui_visual: '克制极简' },
  })
  assert.deepEqual(mod.buildDodRulesUpdate({ version: 4 }, [{ id: 'r1', task_type: 'ui', rule: '真实截图核验' }]), {
    expected_version: 4,
    dod_rules: [{ id: 'r1', task_type: 'ui', rule: '真实截图核验' }],
  })
  assert.deepEqual(mod.paReviewPayload('discuss_with_pa', 3), { action: 'discuss_with_pa', expected_version: 3 })
  assert.deepEqual(mod.paReviewPayload('approve_once'), { action: 'approve_once' })
})

test('private session switch reads private_scopes and emits exact expected_version payload', () => {
  const profile = {
    version: 12,
    private_scopes: [
      { scope_kind: 'session', scope_id: 'sess-1', pa_private: true },
      { scope_kind: 'session', scope_id: 'sess-2', pa_private: false },
    ],
  }
  assert.equal(mod.isSessionPaPrivate(profile, 'sess-1'), true)
  assert.equal(mod.isSessionPaPrivate(profile, 'sess-2'), false)
  assert.equal(mod.isSessionPaPrivate(profile, 'sess-3'), false)
  assert.deepEqual(mod.buildPrivateScopeUpdate(profile, 'sess-3', true), {
    expected_version: 12,
    private_scopes: [{ scope_kind: 'session', scope_id: 'sess-3', pa_private: true }],
  })
})

test('PA error messages degrade gracefully on 404 and 409 conflicts', () => {
  assert.match(mod.paErrorMessage({ status: 404 }), /离线展示态/)
  assert.match(mod.paErrorMessage({ status: 409 }), /自动刷新/)
})

test('PA session resolution, message payload, and model switch payloads match contract', () => {
  assert.equal(mod.normalizePaSessionId('42'), '42')
  assert.equal(mod.normalizePaSessionId(42), '42')
  assert.equal(mod.normalizePaSessionId('0'), null)
  assert.equal(mod.normalizePaSessionId('abc'), null)

  assert.equal(mod.resolvePaSessionId({ pa_state: { active_session_cursor: '99' } }, null), '99')
  assert.equal(mod.resolvePaSessionId({ pa_state: { active_session_cursor: '99' } }, { session_id: '108' }), '108')
  assert.equal(mod.resolvePaSessionId({ pa_state: { active_session_cursor: null } }, { session: { id: 77 } }), '77')
  assert.equal(mod.resolvePaOpenSessionTarget({ id: 77, session_uuid: 'uuid-77' }, '77'), 'uuid-77')
  assert.equal(mod.resolvePaOpenSessionTarget(null, '77'), '77')

  assert.deepEqual(mod.buildPaMessageRequest({
    text: '  hello PA  ',
    clientMsgId: 'msg-1',
    contextProposalId: 'prop-9',
    targetDeviceId: 'mac-studio',
    model: 'gemini-neon',
    backendKey: 'dsh:antigravity',
  }), {
    text: 'hello PA',
    client_msg_id: 'msg-1',
    context_proposal_id: 'prop-9',
    target_device_id: 'mac-studio',
    model: 'gemini-neon',
    backend_key: 'dsh:antigravity',
  })

  assert.deepEqual(mod.buildPaModelSwitchRequest('42', 'claude-sonnet-4-6'), {
    session_id: 42,
    kind: 'model',
    payload: { model: 'claude-sonnet-4-6' },
  })
})

test('PA stream event merger and timeline reconciliation support streaming assistant replies and dedupe user turns', () => {
  const merged = mod.mergePaStreamEvents([
    { seq: 1, ts: 1000, type: 'message', payload: { id: 'u1', role: 'user', text: 'Proposal context: prop-1\n\n检查流式回复' } },
    { seq: 2, ts: 1010, type: 'status', payload: { status: 'running', model: 'gemini-neon' } },
    { seq: 3, ts: 1020, type: 'thinking', payload: { id: 't1', text: '分析当前状态…', streaming: true } },
    { seq: 4, ts: 1030, type: 'tool_use', payload: { tool_use_id: 'tool-1', name: 'kode_sessions_list', status: 'running' } },
    { seq: 5, ts: 1040, type: 'tool_use', payload: { tool_use_id: 'tool-1', name: 'kode_sessions_list', output: 'ok' } },
    { seq: 6, ts: 1050, type: 'message', payload: { id: 'a1', role: 'assistant', text: '正在整理', streaming: true } },
    { seq: 7, ts: 1060, type: 'message', payload: { id: 'a1', role: 'assistant', text: '正在整理 **完整回复**', streaming: true } },
  ])
  assert.equal(merged.running, true)
  assert.equal(merged.streaming, true)
  assert.equal(merged.latestModel, 'gemini-neon')
  assert.equal(merged.rows.length, 4)
  assert.equal(merged.rows[2].kind, 'tool')
  assert.equal(merged.rows[2].status, 'done')
  assert.equal(merged.rows[3].text, '正在整理 **完整回复**')
  assert.equal(merged.rows[3].streaming, true)

  const timeline = mod.reconcilePaTimeline(merged.rows, [
    { id: 'local-u1', kind: 'message', role: 'user', text: '检查流式回复' },
    { id: 'local-q1', kind: 'notice', role: 'pa', status: 'queued_offline', text: '离线排队' },
  ])
  assert.equal(timeline.filter(row => row.role === 'user').length, 1)
  assert.equal(timeline[0].text, '检查流式回复')
  assert.equal(timeline[0].proposalId, 'prop-1')
  assert.equal(timeline.at(-1).status, 'queued_offline')

  const modelOpts = mod.resolvePaModelOptions({
    selection: { model: 'gemini-neon' },
    models: [
      { id: 'gemini-neon', name: 'Gemini Neon', isDefault: true },
      { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
    ],
  }, 'custom-model')
  assert.equal(modelOpts.current, 'custom-model')
  assert.equal(modelOpts.defaultModel, 'gemini-neon')
  assert.deepEqual(modelOpts.options.map(item => item.id), ['custom-model', 'gemini-neon', 'claude-sonnet-4-6'])
})

test('PA UI source and PA i18n entries contain zero "全局" or "Global" wording', () => {
  assert.equal(/全局/.test(source), false, 'pa-cockpit.js must not contain 全局')
  assert.equal(/\bglobal\b/i.test(source), false, 'pa-cockpit.js must not contain Global')
  assert.equal(/全局/.test(apiSource), false, 'pa-api.js must not contain 全局')
  assert.equal(/\bglobal\b/i.test(apiSource), false, 'pa-api.js must not contain Global')
  const paKeys = [
    'PA 驾驶舱', '待拍板', '品位卡', '验证规则', '记忆档案',
    '活跃主线', '蒸馏记录', '私密会话', '跟 PA 聊聊', '仅此一次',
    '草稿试跑', '信任此类', '忽略降权',
    '持久会话 #{id}', 'PA 会话', '正在回复…', '切换模型', '思考过程',
  ]
  for (const key of paKeys) {
    const row = messagesTable.messages[key]
    assert.ok(row && row.en, `missing i18n row for ${key}`)
    assert.equal(/全局/.test(key), false)
    assert.equal(/\bglobal\b/i.test(row.en), false, `i18n en for ${key} must not contain Global`)
  }
})

const chrome = resolveChrome()
test('PA cockpit and memory drawer fit light, dark, and narrow viewports without overflow', { skip: !chrome }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-pa-layout-'))
  try {
    const page = join(dir, 'pa.html')
    await writeFile(page, `<!doctype html><meta charset="utf-8">
      <iframe width="1180" height="720"></iframe><iframe width="680" height="720"></iframe><output></output>
      <script>
        const markup = '<div class="kode-pa-page" style="height:100vh">'
          + '<header class="kode-pa-strip"><div class="kode-pa-strip-left"><h2 class="kode-pa-title">PA 驾驶舱</h2>'
          + '<span class="kode-pa-dev-node"><span class="kode-pa-dot"></span>Mac-Studio</span></div>'
          + '<div class="kode-pa-strip-right"><button class="kode-pa-ghost-btn">记忆档案</button></div></header>'
          + '<div class="kode-pa-split">'
          + '<section class="kode-pa-chat-pane"><div class="kode-pa-stream"><div class="kode-pa-msg-pa"><div class="kode-pa-msg-body">' + 'longtoken'.repeat(30) + '</div></div></div></section>'
          + '<aside class="kode-pa-right-pane"><article class="kode-pa-prop-card"><div class="kode-pa-prop-title">提案标题</div>'
          + '<div class="kode-pa-prop-actions"><button class="kode-pa-btn-pri">仅此一次</button><button class="kode-pa-btn-sec">草稿试跑</button><button class="kode-pa-btn-accent">跟 PA 聊聊</button></div></article></aside>'
          + '</div></div>'
        const state = [...document.querySelectorAll('iframe')].flatMap(frame => {
          const doc = frame.contentDocument
          const win = frame.contentWindow
          doc.body.style.margin = '0'
          doc.body.innerHTML = '<style>' + ${JSON.stringify(mod.PA_STYLES)} + '</style>' + markup
          const root = doc.querySelector('.kode-pa-page')
          const split = doc.querySelector('.kode-pa-split')
          return [false, true].map(dark => {
            doc.body.toggleAttribute('data-ds-dark-theme', dark)
            return [
              root.scrollWidth <= root.clientWidth,
              win.getComputedStyle(split).gridTemplateColumns.split(' ').length,
              win.getComputedStyle(root).backgroundColor,
              win.getComputedStyle(root).color,
            ]
          })
        })
        document.querySelector('output').textContent = JSON.stringify(state)
      </script>`)
    const { stdout } = await promisify(execFile)(chrome, [...headlessArgs, '--dump-dom', `--user-data-dir=${dir}`, `file://${page}`], { timeout: 15000 })
    assert.deepEqual(JSON.parse(stdout.match(/<output>(.*?)<\/output>/)?.[1] ?? 'null'), [
      [true, 2, 'rgb(245, 246, 248)', 'rgb(17, 19, 24)'],
      [true, 2, 'rgb(11, 13, 17)', 'rgb(242, 244, 248)'],
      [true, 1, 'rgb(245, 246, 248)', 'rgb(17, 19, 24)'],
      [true, 1, 'rgb(11, 13, 17)', 'rgb(242, 244, 248)'],
    ])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
