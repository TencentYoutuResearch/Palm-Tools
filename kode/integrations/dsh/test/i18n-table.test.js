import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readAgentClientSource } from '../scripts/build-agent-client.js'
import { check, checkArtifacts, coverage, deployDisplayTexts, dictionaries, isUiCopy, readTable, renderArtifacts, scanChinese, templateDisplayTexts } from '../scripts/i18n-table.js'

const table = await readTable()
const source = await readAgentClientSource()

/** Minimal LocaleRuntime stand-in: the real one is provided by dsh-client-locale. */
function localeRuntime(dicts) {
  const registered = {}, listeners = new Set()
  let active = 'zh', revision = 0
  return {
    register(ns, id, dict) { assert.equal(ns, 'kode'); registered[id] = dict; revision++; return () => { delete registered[id] } },
    bind(ns) {
      assert.equal(ns, 'kode')
      return (key, params) => {
        const template = registered[active]?.[key] ?? registered.en?.[key] ?? key
        return params ? template.replace(/\{(\w+)\}/g, (match, name) => name in params ? String(params[name]) : match) : template
      }
    },
    getSnapshot: () => ({ active, revision }),
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    setActive(id) { active = id; revision++; for (const fn of listeners) fn() },
    registered,
  }
}

/** Run the include file plus the h wrapper in a sandbox with a fake React. */
function clientLocale(globals = {}) {
  const start = source.indexOf('  const KODE_LOCALE_NS')
  const after = source.indexOf('  const React = require')
  const end = source.indexOf('\n', source.indexOf('\n', after) + 1)
  assert.ok(start >= 0 && after > start)
  const react = { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }) }
  const scope = { React: react, require: () => react, useSyncExternalStore: (_subscribe, get) => get(), ...globals }
  vm.runInNewContext(source.slice(start, end) + '\nglobalThis.__kode = { installKodeLocale, normalizeKodeLocale, h, kodeT, useKodeLocale, kodeDictionaries }', scope)
  return scope.__kode
}

test('the copy table carries complete zh/en baselines and balanced placeholders', () => {
  assert.deepEqual(check(table), [])
  assert.equal(table.$namespace, 'kode')
  assert.ok(table.$languages.includes('en') && table.$languages.includes('zh'))
  const dicts = dictionaries(table)
  assert.equal(dicts.zh['取消'], '取消', 'the source language is an identity dictionary')
  for (const [language, dict] of Object.entries(dicts)) {
    assert.ok(table.$languages.includes(language))
    for (const [key, text] of Object.entries(dict)) {
      assert.ok(key in dicts.zh, `${language}.${key} has no source text`)
      assert.equal(typeof text, 'string')
      assert.ok(!/​|﻿/.test(text))
    }
  }
  assert.equal(Object.keys(dicts.en).length, Object.keys(table.messages).length, 'English covers every source string')
})

test('the checker rejects broken rows and unlisted languages', () => {
  const broken = structuredClone(table)
  broken.messages['取消'].en = ''
  assert.match(check(broken).join('\n'), /missing the required en baseline/)
  const missing = structuredClone(table)
  delete missing.messages['取消'].en
  assert.match(check(missing).join('\n'), /missing the required en baseline/)
  const placeholders = structuredClone(table)
  placeholders.messages['已处理 {name}'] = { en: 'Working for {other}' }
  assert.match(check(placeholders).join('\n'), /changes placeholders/)
  const unknown = structuredClone(table)
  unknown.messages['取消'].it = 'Annulla'
  assert.match(check(unknown).join('\n'), /unlisted language "it"/)
  const invisible = structuredClone(table)
  invisible.messages['取消'].en = 'Can​cel'
  assert.match(check(invisible).join('\n'), /zero-width space or BOM/)
})

test('the build injects dictionaries and the Client registers them through ctx.locale', () => {
  assert.match(source, /const kodeDictionaries = \{"zh":\{/)
  assert.ok(!source.includes('/* @localeTable */ null'))
  const { installKodeLocale, kodeDictionaries } = clientLocale()
  const locale = localeRuntime(kodeDictionaries)
  const effects = []
  installKodeLocale({ locale, effect: (callback, name) => { effects.push(name); return callback() } })
  assert.equal(locale.registered.zh['取消'], '取消')
  assert.ok(effects.length >= 2, 'each language is registered as an owned effect')
  assert.equal(locale.bind('kode')('取消'), '取消')
})

test('active locale normalizes to valid BCP-47, syncs to local memory API with dedupe, tolerates failures, and unsubscribes on dispose', async () => {
  const calls = []
  let mode = 'ok'
  const mockFetch = (url, init) => {
    calls.push({ url, init })
    if (mode === 'sync-throw') throw new Error('offline sync')
    if (mode === 'reject') return Promise.reject(new Error('network down'))
    if (mode === 'old-backend') return Promise.resolve({ ok: false, status: 400, json: async () => ({ code: 'KODE_MEMORY_UNKNOWN_ACTION' }) })
    return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true }) })
  }
  const { installKodeLocale, normalizeKodeLocale, kodeT, kodeDictionaries } = clientLocale({ fetch: mockFetch })

  // Normalization aligns with backend valid_locale rules.
  for (const [input, expected] of [
    ['zh', 'zh'], ['zh-CN', 'zh-CN'], ['zh_cn', 'zh-CN'], ['ZH-hans-cn', 'zh-Hans-CN'],
    ['en', 'en'], ['en_us', 'en-US'], ['ja', 'ja'], ['pt-br', 'pt-BR'], ['es-419', 'es-419'],
    ['', ''], ['   ', ''], [null, ''], [undefined, ''], ['x', ''], ['english', ''],
    ['zh--CN', ''], ['en-u-ca-gregory', ''], ['zh/CN', ''], ['a'.repeat(40), ''],
  ]) {
    assert.equal(normalizeKodeLocale(input), expected, `normalizeKodeLocale(${JSON.stringify(input)})`)
  }

  const flush = () => new Promise(resolve => setTimeout(resolve, 0))
  const locale = localeRuntime(kodeDictionaries)
  locale.setActive('zh-CN')
  const disposers = []
  installKodeLocale({ locale, effect: callback => { const dispose = callback(); if (typeof dispose === 'function') disposers.push(dispose) } })

  // Initial sync posts directly to local /api/kode/memory.
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, '/api/kode/memory')
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.credentials, 'same-origin')
  assert.equal(calls[0].init.headers['content-type'], 'application/json')
  assert.deepEqual(JSON.parse(calls[0].init.body), { action: 'locale', locale: 'zh-CN' })
  await flush()

  // Dedupe: same normalized locale or non-active revision bump sends no duplicate request.
  locale.setActive('zh_cn')
  locale.setActive('ZH-CN')
  locale.register('kode', 'zh', kodeDictionaries.zh)
  await flush()
  assert.equal(calls.length, 1)

  // Invalid active values are ignored without crashing.
  locale.setActive('')
  locale.setActive('invalid/locale')
  await flush()
  assert.equal(calls.length, 1)

  // Switching zh-CN -> en -> zh-CN syncs each change accurately.
  locale.setActive('en')
  assert.equal(calls.length, 2)
  assert.deepEqual(JSON.parse(calls[1].init.body), { action: 'locale', locale: 'en' })
  assert.equal(kodeT('复制'), table.messages['复制'].en)
  await flush()

  locale.setActive('zh-CN')
  assert.equal(calls.length, 3)
  assert.deepEqual(JSON.parse(calls[2].init.body), { action: 'locale', locale: 'zh-CN' })
  await flush()

  // Rejected promise, synchronous throw, and old backend 400 are all swallowed silently,
  // and deterministic old-backend 400 stops further retries for the session.
  mode = 'reject'
  assert.doesNotThrow(() => locale.setActive('fr'))
  await flush()
  mode = 'sync-throw'
  assert.doesNotThrow(() => locale.setActive('de'))
  await flush()
  mode = 'old-backend'
  assert.doesNotThrow(() => locale.setActive('ja'))
  await flush()
  assert.equal(calls.length, 6)
  locale.setActive('ru')
  await flush()
  assert.equal(calls.length, 6, 'old backend 400 disables further retries for this session')
  assert.equal(kodeT('复制'), table.messages['复制'].ru, 'language switching is never blocked by sync failure')

  // Cleanup unsubscribes listener; further locale changes send no requests.
  for (const dispose of disposers) dispose()
  mode = 'ok'
  locale.setActive('es')
  await flush()
  assert.equal(calls.length, 6)
})

test('rendered display copy follows the active locale while protocol values stay verbatim', () => {
  const { installKodeLocale, h, kodeT, useKodeLocale, kodeDictionaries } = clientLocale()
  const locale = localeRuntime(kodeDictionaries)
  installKodeLocale({ locale, effect: callback => callback() })
  const render = () => ({
    modal: h('Modal', { closeLabel: '关闭', description: '已有会话不受影响。' }),
    select: h('SelectField', { options: [{ value: 'today', label: '今日 Token' }, { value: 'month', label: '本月 Token' }] }),
    menu: h('Menu', { items: [{ id: 'kode-settings', label: 'Kode 设置' }], submenuBackLabel: '模型与参数' }),
    button: h('button', { title: '取消', 'data-action': '取消' }, '保存', ['复制', '关闭']),
    nested: h('div', { children: '编辑' }),
    workMode: h('div', {}, '工作模式', '当前为 DSH 对话模式', '切换到 TUI'),
    aria: h('div', { 'aria-label': '刷新', placeholder: '查找会话' }),
    t: kodeT('复制'),
  })
  const chinese = render()
  assert.deepEqual(chinese.workMode.children, ['工作模式', '当前为 DSH 对话模式', '切换到 TUI'])
  assert.equal(chinese.button.children[0], '保存')
  assert.equal(chinese.button.children[1][0], '复制')
  assert.deepEqual(chinese.button.props, { title: '取消', 'data-action': '取消' })
  assert.equal(chinese.nested.props.children, '编辑')
  assert.equal(chinese.t, '复制')
  assert.equal(chinese.modal.props.closeLabel, '关闭')
  assert.equal(chinese.select.props.options[0].label, '今日 Token')
  assert.equal(chinese.menu.props.items[0].label, 'Kode 设置')
  const before = useKodeLocale()
  locale.setActive('en')
  const english = render()
  assert.deepEqual(english.workMode.children, ['Work mode', 'Currently using DSH chat', 'Switch to TUI'])
  assert.equal(english.button.children[0], table.messages['保存'].en)
  assert.equal(english.button.props.title, table.messages['取消'].en)
  assert.equal(english.button.props['data-action'], '取消', 'non-display props are never translated')
  assert.equal(english.button.children[1][0], table.messages['复制'].en)
  assert.equal(english.nested.props.children, table.messages['编辑'].en)
  assert.equal(english.aria.props['aria-label'], table.messages['刷新'].en)
  assert.equal(english.aria.props.placeholder, table.messages['查找会话'].en)
  assert.equal(english.t, table.messages['复制'].en)
  assert.ok(useKodeLocale() > before, 'the hook observes locale revisions')
  assert.equal(h('span', {}, '未收录的文案').children[0], '未收录的文案')
  const modal = english.modal
  assert.equal(modal.props.closeLabel, table.messages['关闭'].en)
  assert.equal(modal.props.description, table.messages['已有会话不受影响。'].en)
  assert.equal(english.select.props.options[0].label, table.messages['今日 Token'].en)
  assert.equal(english.select.props.options[0].value, 'today', 'option ids are protocol values')
  assert.equal(english.menu.props.items[0].label, table.messages['Kode 设置'].en)
  assert.equal(english.menu.props.items[0].id, 'kode-settings')
  assert.equal(english.menu.props.submenuBackLabel, table.messages['模型与参数'].en)
})

test('partner template display copy is part of the same language table', async () => {
  const assets = await templateDisplayTexts()
  assert.ok(assets.length >= 27, 'template names, taglines, skill descriptions and routine names are walked')
  for (const row of assets) {
    assert.ok(table.messages[row.text], `${row.field} "${row.text}" is missing`)
    assert.ok(table.messages[row.text].en)
  }
  assert.equal(table.messages['代码审查员'].en, 'Code Reviewer')
  assert.equal(table.messages['每日站会'].en, 'Daily standup')
  assert.doesNotMatch(JSON.stringify(assets), /persona|instructions|cron/, 'LLM prompts and protocol fields stay out of the UI table')
  const glyphs = assets.filter(row => row.field === 'templates.glyph')
  assert.equal(glyphs.length, 5, 'template monograms are display copy too')
  for (const row of glyphs) assert.match(table.messages[row.text].en, /^[A-Z]{2}$/, `${row.text} has a Latin monogram`)
  assert.equal(table.messages['审'].en, 'CR')
  assert.equal(table.messages['审'].ja, '審')
})

test('SSH deploy progress and error copy is translated at the display boundary', async () => {
  const rows = await deployDisplayTexts()
  assert.ok(rows.length >= 70, 'deploy progress messages and errors are walked in the Host sources')
  for (const row of rows) {
    assert.ok(table.messages[row.text], `${row.file}: "${row.text}" is missing`)
    assert.ok(table.messages[row.text].en)
  }
  assert.doesNotMatch(JSON.stringify(rows), /\{"step"/, 'wire JSON payloads are not dictionary keys')
  assert.equal(table.messages['SSH 连接正常'].en, 'SSH connection OK')
  assert.equal(table.messages['安装包已准备'].en, 'Installation package ready')
  assert.equal(table.messages['健康检查通过'].en, 'Health check passed')
  assert.equal(table.messages['保存主机并检查连接'].en, 'Saving host and checking the connection')
  assert.match(table.messages['远端 dsh 需要安装同版本 @kode/dsh 插件，请先完成远端配置。'].en, /@kode\/dsh/)
})

test('the package ships localized plugin metadata for every declared language', async () => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(manifest.exports['./locale/*.json'], './locale/*.json')
  assert.ok(manifest.files.includes('locale/*.json'))
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-locale'))
  for (const language of table.$languages) {
    const meta = JSON.parse(await readFile(new URL(`../locale/${language}.json`, import.meta.url), 'utf8'))
    assert.ok(meta.meta.title && meta.meta.description, `${language} needs a title and description`)
  }
  const zh = JSON.parse(await readFile(new URL('../locale/zh.json', import.meta.url), 'utf8'))
  assert.equal(zh.meta.detail, 'locale/table/DETAIL.zh.md')
  assert.match(await readFile(new URL(`../${zh.meta.detail}`, import.meta.url), 'utf8'), /界面语言/)
  const en = JSON.parse(await readFile(new URL('../locale/en.json', import.meta.url), 'utf8'))
  assert.equal(en.meta.detail, 'README.md')
})

test('settings surfaces carry every interface language and no untranslated static copy', async () => {
  const files = ['settings-page.js', 'host-settings.js', 'capability-hub.js', 'integration-hub.js', 'workspace-sidebar.js', 'memory-page.js']
    .map(name => `src/agent-client/${name}`)
  const languages = table.$languages.filter(language => language !== table.$source)
  for (const file of files) {
    const source = await readFile(new URL(`../${file}`, import.meta.url), 'utf8')
    for (const [, key] of source.matchAll(/\bkodeT\('([^']+)'/g)) {
      assert.ok(table.messages[key], `${file}: kodeT("${key}") has no row`)
      for (const language of languages) assert.ok(table.messages[key][language], `${file}: "${key}" has no ${language}`)
    }
  }
  // The code fragment below is a regex literal, not display copy.
  const leftovers = (await scanChinese()).filter(entry => files.includes(entry.file) && isUiCopy(entry.text)
    && !(entry.text in table.messages) && !entry.text.includes('Unknown operation'))
  assert.deepEqual(leftovers.map(entry => `${entry.file}:${entry.line} ${entry.text}`), [])
  for (const key of ['SSH 远端主机', '每日提议上限', '审批通过会释放配额，拒绝冷却单独计算。', '{name} 安装作用域', '{name} 的 {target}：{action}']) {
    for (const language of languages) assert.ok(table.messages[key]?.[language], `${key}/${language}`)
  }
  assert.equal(table.messages['SSH 远端主机'].en, 'Remote SSH hosts')
  assert.equal(table.messages['{name} 安装作用域'].en, '{name} install scope')
})

test('i18n:check gates the dictionary matrix and only advises on both readable snapshots', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-i18n-artifacts-'))
  try {
    const paths = { table: join(dir, 'TABLE.md'), coverage: join(dir, 'COVERAGE.md') }
    const data = coverage(table, await scanChinese(), await templateDisplayTexts(), await deployDisplayTexts())
    // Fixtures come from the generators, not the checked-in snapshots: a stale
    // TABLE.md or COVERAGE.md in the worktree must never make this test fail.
    const { table: freshTable, coverage: freshCoverage } = renderArtifacts(table, data)
    await writeFile(paths.table, freshTable)
    await writeFile(paths.coverage, freshCoverage)
    assert.deepEqual(await checkArtifacts(table, data, paths), [])
    assert.equal(table.$languages.length, 8, 'all eight built-in languages stay declared')
    assert.deepEqual(check(table), [], 'messages.json validation is unchanged')

    // A line number moves on any unrelated Client source edit. This is the
    // churn that used to force every parallel PR to regenerate COVERAGE.md.
    await writeFile(paths.coverage, `${freshCoverage}- \`99999\` shifted line\n`)
    const shifted = await checkArtifacts(table, data, paths)
    assert.equal(shifted.length, 1, 'a stale COVERAGE.md is one advisory and never a failure')
    assert.match(shifted[0], /COVERAGE\.md.*npm run i18n:report/)

    // Two PRs that each add copy rows regenerated TABLE.md and then conflicted
    // on it (#312 against #313). messages.json is what i18n:check validates, so
    // a stale matrix is advisory in the same way.
    await writeFile(paths.table, `${freshTable}\nstale matrix\n`)
    const stale = await checkArtifacts(table, data, paths)
    assert.deepEqual(stale.map(row => /(?:TABLE|COVERAGE)\.md/.exec(row)[0]).sort(), ['COVERAGE.md', 'TABLE.md'])
    assert.match(stale.find(row => /TABLE\.md/.test(row)), /TABLE\.md.*npm run i18n:table/)
    assert.ok(stale.every(row => /regenerated at release/.test(row)), 'each advisory names the release as the place the snapshot is refreshed')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
