/**
 * The Kode UI copy table. locale/table/messages.json is the single source of truth:
 * one row per Chinese source string, one column per language. Dictionaries for
 * the Client locale service, the readable markdown table and the localization
 * coverage walk are all derived from it.
 *
 *   node scripts/i18n-table.js check   verify keys, placeholders and columns
 *   node scripts/i18n-table.js table   regenerate locale/table/TABLE.md (release/manual snapshot)
 *   node scripts/i18n-table.js report  regenerate locale/table/COVERAGE.md (release/manual snapshot)
 *   node scripts/i18n-table.js scan    print unmigrated Chinese UI copy
 */
import { readFile, writeFile } from 'node:fs/promises'
import { readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const tablePath = new URL('../locale/table/messages.json', import.meta.url)
const docPath = new URL('../locale/table/TABLE.md', import.meta.url)
const coveragePath = new URL('../locale/table/COVERAGE.md', import.meta.url)
const clientFiles = ['src/agent-client.js', ...readdirSync(new URL('../src/agent-client/', import.meta.url)).map(name => `src/agent-client/${name}`)]
// Sources inlined into the Chat bundle by scripts/read-workbench-ui.js. Their
// `h` is not the Client's locale wrapper, so their copy is checked here too:
// exact Chinese sources are dictionary keys and composite copy uses kodeT.
const inlineClientFiles = ['packages/chat/usage-island.js', 'packages/browser/partner-auth-queue.js']
const copyFiles = [...clientFiles, ...inlineClientFiles]
const LOCALE_ID = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/u
const PLACEHOLDER = /\{(\w+)\}/g
const BASELINE = ['en']

export async function readTable() {
  return JSON.parse(await readFile(tablePath, 'utf8'))
}

/** Transpose the row/column table into locale.register() dictionaries. */
export function dictionaries(table) {
  const dicts = { [table.$source ?? 'zh']: {} }
  for (const [key, row] of Object.entries(table.messages)) {
    dicts[table.$source ?? 'zh'][key] = key
    for (const [language, text] of Object.entries(row)) {
      ;(dicts[language] ??= {})[key] = text
    }
  }
  return dicts
}

const placeholders = text => [...text.matchAll(PLACEHOLDER)].map(match => match[1]).sort().join(',')

/** Fail on anything that would ship an unbalanced or untranslatable dictionary. */
export function check(table) {
  const problems = []
  const fail = message => problems.push(message)
  const languages = table.$languages
  if (!Array.isArray(languages) || !languages.length) fail('missing $languages')
  else {
    if (!languages.includes('zh') || !languages.includes('en')) fail('$languages must contain the built-in zh and en locales')
    for (const language of languages) if (!LOCALE_ID.test(language) || language !== language.toLowerCase()) fail(`invalid language id "${language}" (lowercase BCP 47 style required)`)
    if (new Set(languages).size !== languages.length) fail('duplicate language id in $languages')
    for (const language of Object.keys(table.$labels ?? {})) if (!languages.includes(language)) fail(`$labels has unknown language "${language}"`)
    for (const language of languages) if (!table.$labels?.[language]) fail(`$labels is missing "${language}"`)
  }
  const source = table.$source ?? 'zh'
  if (!languages?.includes(source)) fail(`$source "${source}" is not in $languages`)
  if (table.$namespace !== 'kode') fail('$namespace must be "kode" (the Client locale namespace)')
  for (const [key, row] of Object.entries(table.messages ?? {})) {
    if (!/[一-鿿]/u.test(key)) fail(`key "${key}" has no Chinese source text; keys are the source copy`)
    if (/​|﻿/.test(key)) fail(`key "${key}" contains a zero-width space or BOM`)
    if (!row || typeof row !== 'object' || Array.isArray(row)) { fail(`row "${key}" is not an object`); continue }
    if (row[source] !== undefined) fail(`row "${key}" repeats the ${source} source column (it is the key)`)
    for (const language of BASELINE) if (typeof row[language] !== 'string' || !row[language].trim()) fail(`row "${key}" is missing the required ${language} baseline`)
    for (const [language, text] of Object.entries(row)) {
      if (!languages?.includes(language)) fail(`row "${key}" has unlisted language "${language}"`)
      if (typeof text !== 'string' || !text.trim()) fail(`row "${key}" has an empty ${language} value`)
      else if (/​|﻿/.test(text)) fail(`row "${key}" ${language} contains a zero-width space or BOM`)
      else if (text.includes('\n')) fail(`row "${key}" ${language} contains a newline (use {name} placeholders instead)`)
    }
    const expected = placeholders(key)
    for (const [language, text] of Object.entries(row)) {
      if (typeof text === 'string' && placeholders(text) !== expected) fail(`row "${key}" ${language} changes placeholders (${expected})`)
    }
  }
  return problems
}

/** Strip comments so only string literals are walked (keeps the report honest). */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, match => match.replace(/[^\n]/g, ' '))
    .replace(/\/\/[^\n]*/g, match => match.replace(/./g, ' '))
}

const STRING = /'([^'\\\n]*[一-鿿][^'\\\n]*)'|"([^"\\\n]*[一-鿿][^"\\\n]*)"|`([^`\\\n]*[一-鿿][^`\\\n]*)`/g

/** Chinese string literals still present in the Client source, with their file and line. */
export async function scanChinese() {
  const found = []
  for (const file of copyFiles) {
    const source = stripComments(await readFile(new URL(`../${file}`, import.meta.url), 'utf8'))
    for (const match of source.matchAll(STRING)) {
      const text = match.slice(1).find(value => value !== undefined)
      const line = source.slice(0, match.index).split('\n').length
      found.push({ file, line, text })
    }
  }
  return found
}

/** Classify a literal as a UI copy candidate versus protocol/log/identifier text. */
export function isUiCopy(text) {
  return /[一-鿿]/u.test(text) && !/[{}]|\$\{|\n/.test(text) && text.length <= 80
    && !/^[\s,.:;·—\-]+$/.test(text)
}

/** Display-only fields of the partner template catalog; persona, instructions,
 * cron and Host data are deliberately not UI copy. */
export async function templateDisplayTexts() {
  const catalog = JSON.parse(await readFile(new URL('../assets/bot-templates.json', import.meta.url), 'utf8'))
  const rows = []
  for (const template of catalog.templates ?? []) {
    for (const [field, value] of [['name', template.name], ['tagline', template.tagline], ['glyph', template.glyph]]) {
      if (typeof value === 'string' && value.trim() && /[一-鿿]/u.test(value)) rows.push({ field: `templates.${field}`, text: value })
    }
    for (const skill of template.skills ?? []) {
      for (const [field, value] of [['name', skill?.name], ['description', skill?.description]]) {
        if (typeof value === 'string' && value.trim() && /[一-鿿]/u.test(value)) rows.push({ field: `templates.skills.${field}`, text: value })
      }
    }
  }
  for (const routine of catalog.routines ?? []) {
    for (const field of ['name', 'when', 'summary']) {
      const value = routine?.[field]
      if (typeof value === 'string' && value.trim() && /[一-鿿]/u.test(value)) rows.push({ field: `routines.${field}`, text: value })
    }
  }
  return rows
}

const DEPLOY_FILES = ['src/remote-deploy.js', 'src/remote-install.mjs', 'src/project-hosts.js']
/** Host-side SSH deploy progress messages and errors reach the Client as job
 * steps / error.message; the h wrapper translates them by exact dictionary key,
 * so the source strings stay untouched and the table owns the translations. */
export async function deployDisplayTexts() {
  const rows = []
  const seen = new Set()
  for (const file of DEPLOY_FILES) {
    const source = (await readFile(new URL(`../${file}`, import.meta.url), 'utf8'))
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    for (const match of source.matchAll(/'([^'\\\n]*[一-鿿][^'\\\n]*)'|"([^"\\\n]*[一-鿿][^"\\\n]*)"/g)) {
      const text = match[1] ?? match[2]
      if (!text || text.includes('${') || text.length > 120 || text.includes('{"step"') || seen.has(text)) continue
      seen.add(text); rows.push({ file, text })
    }
    // Progress messages embedded in printf('{"step":...,"message":"…"}') output.
    for (const match of source.matchAll(/"message":"([^"]*[一-鿿][^"]*)"/g)) {
      if (!seen.has(match[1])) { seen.add(match[1]); rows.push({ file, text: match[1] }) }
    }
  }
  return rows
}

export function coverage(table, entries, assets = [], deploy = []) {
  const keys = new Set(Object.keys(table.messages))
  const missingAssets = assets.filter(row => !keys.has(row.text))
  const remaining = new Map(), excluded = new Map()
  for (const entry of entries) {
    if (keys.has(entry.text)) continue
    const bucket = isUiCopy(entry.text) ? remaining : excluded
    const rows = bucket.get(entry.text) ?? []
    rows.push(entry)
    bucket.set(entry.text, rows)
  }
  const missingDeploy = deploy.filter(row => !keys.has(row.text))
  return { remaining, excluded, keys, assets, missingAssets, deploy, missingDeploy }
}

function cell(text) {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

function tableDoc(table, coverageData) {
  const languages = table.$languages
  const keys = Object.keys(table.messages)
  const lines = [
    '# Kode UI 多语言文案表',
    '',
    '本文件由 `npm run i18n:table` 从 [`messages.json`](messages.json) 生成，请勿手工编辑。',
    '它是发布时重生成的快照，可能落后于 `messages.json`；以 `messages.json` 为准，PR 不需要同步重生成。',
    '每行是一条中文源文案（同时是 Client locale 字典的 key），每列是一种语言。',
    '',
    '适配新语言：在 `messages.json` 的 `$languages` / `$labels` 中加入语言 id 与显示名，',
    '按需补各行的该语言列（缺列的行自动回退到 `en`，不会显示字典 key），',
    '然后运行 `npm run i18n:check && npm run build:client`；`npm run i18n:table` 只在发布或需要刷新快照时运行。',
    '字典由 `scripts/build-agent-client.js` 注入 `lib/agent-client.js`，运行时通过',
    "`ctx.locale.register('kode', …)` 注册；切换语言时 slot 组件与 `useKodeLocale()` 订阅者即时刷新。",
    '',
    '## 语言覆盖度',
    '',
    '| 语言 | 显示名 | 已译 / 源文案 | 覆盖 |',
    '| --- | --- | --- | --- |',
  ]
  for (const language of languages) {
    const count = language === (table.$source ?? 'zh') ? keys.length : keys.filter(key => table.messages[key][language]).length
    const percent = (count / keys.length * 100).toFixed(1)
    lines.push(`| ${language} | ${table.$labels[language]} | ${count} / ${keys.length} | ${percent}% |`)
  }
  lines.push('', `源文案 ${keys.length} 条；Client 源码中尚未收录的中文文案 ${coverageData.remaining.size} 条，逐项见 [COVERAGE.md](COVERAGE.md)。`,
    '', '## 文案对照表', '', `| 源文案（zh / key） | ${languages.filter(l => l !== (table.$source ?? 'zh')).join(' | ')} |`,
    `| --- | ${languages.filter(l => l !== (table.$source ?? 'zh')).map(() => '---').join(' | ')} |`)
  for (const key of keys) {
    const row = table.messages[key]
    lines.push(`| ${cell(key)} | ${languages.filter(l => l !== (table.$source ?? 'zh')).map(l => row[l] ? cell(row[l]) : '—').join(' | ')} |`)
  }
  return lines.join('\n') + '\n'
}

function coverageDoc(table, data) {
  const byFile = bucket => {
    const files = new Map()
    for (const [text, rows] of bucket) for (const row of rows) {
      const entries = files.get(row.file) ?? []
      entries.push({ ...row, text })
      files.set(row.file, entries)
    }
    return files
  }
  const files = byFile(data.remaining), excludedFiles = byFile(data.excluded)
  const occurrences = map => [...map.values()].reduce((n, rows) => n + rows.length, 0)
  const templates = [...data.excluded].filter(([text]) => text.includes('${'))
  const templateKeys = [...data.keys].filter(key => key.includes('{'))
  const templateFiles = new Map()
  for (const [text, rows] of templates) for (const row of rows) {
    const entries = templateFiles.get(row.file) ?? []
    entries.push(text)
    templateFiles.set(row.file, entries)
  }
  const lines = [
    '# Client UI 文案本地化走查',
    '',
    '本文件由 `npm run i18n:report` 生成。扫描 `src/agent-client.js` 与 `src/agent-client/*.js`',
    '中带中文的字符串字面量（已排除注释），与 `messages.json` 对照。收进字典的文案在渲染时',
    '由 `h` 包装按当前语言翻译；未收录的文案保持原样（即中文）。',
    '',
    `- 字典收录源文案：**${data.keys.size}** 条（其中带占位符的模板 key ${templateKeys.length} 条）`,
    `- 尚未收录的 UI 文案：**${data.remaining.size}** 条（出现 ${occurrences(files)} 次）`,
    `- 需人工判断的中文字符串：**${data.excluded.size}** 条（出现 ${occurrences(excludedFiles)} 次）`,
    `- 其中仍是模板串（\`\${…}\`）：**${templates.length}** 条（出现 ${[...templateFiles.values()].reduce((n, rows) => n + rows.length, 0)} 次）`,
    `- 伙伴模板资产展示文案：**${data.assets.length}** 条（未入字典 ${data.missingAssets.length} 条）`,
    `- SSH 部署进度/错误文案：**${data.deploy.length}** 条（未入字典 ${data.missingDeploy.length} 条）`,
    '',
    '## 收录规则',
    '',
    '短按钮、标签、状态、标题、设置项与错误消息直接收进 `messages.json`；渲染路径经 `h`',
    '包装自动翻译，注册到 DSH registry 或非渲染路径的文案改用 `kodeT(...)`。带 `{name}`',
    '占位符、模板插值、超过 80 字的说明/提示词、对象 key、比较值、通知与协议文本先列在',
    '"需人工判断" 一节，逐条决定是否属于产品文案，避免自动改写破坏协议值。',
    '',
    '## 按文件（未收录 UI 文案）',
    '',
    '| 文件 | 未收录（独立 / 出现） |',
    '| --- | --- |',
  ]
  for (const [file, rows] of [...files].sort((a, b) => b[1].length - a[1].length)) {
    lines.push(`| ${file} | ${new Set(rows.map(row => row.text)).size} / ${rows.length} |`)
  }
  lines.push('', '## 未收录文案', '')
  for (const [file, rows] of [...files].sort()) {
    lines.push(`### ${file}`, '')
    for (const row of [...new Map(rows.map(item => [item.text, item])).values()].sort((a, b) => a.line - b.line)) {
      lines.push(`- \`${row.line}\` ${cell(row.text).trimEnd()}`)
    }
    lines.push('')
  }
  lines.push('', '## 模板串（需占位字典行）', '',
    '带 `${…}` 的组合串不会被 `h` 精确命中；把中文原文抽成 `kodeT(\'…{name}…\', params)` 的',
    '占位 key 并写进 `messages.json` 才会翻译。`npm run i18n:check` 会校验源码里每个',
    '`kodeT` key 都有字典行。下表是仍未接入的模板串，按文件统计（完整文本见上一节）。',
    '', '| 文件 | 未接入 | 示例 |', '| --- | --- | --- |')
  for (const [file, texts] of [...templateFiles].sort((a, b) => b[1].length - a[1].length)) {
    lines.push(`| ${file} | ${texts.length} | ${[...new Set(texts)].slice(0, 2).map(text => cell(text.slice(0, 60))).join(' / ')} |`)
  }
  lines.push('', '## 需人工判断的中文字符串', '', '| 文件 | 行 | 文本 |', '| --- | --- | --- |')
  for (const [text, rows] of [...data.excluded].sort()) {
    for (const row of rows) lines.push(`| ${row.file} | ${row.line} | ${cell(text)} |`)
  }
  lines.push('', '## 伙伴模板资产', '',
    '`assets/bot-templates.json` 的 `name` / `tagline` / `glyph` / `skills[].description` / `routines[].name`',
    '是卡片、徽章与下拉里的展示文案，收录在同一张字典里（`glyph` 用短字母或汉字徽章）；',
    '`persona`、`instructions`、`cron` 与 Host 数据不是界面文案。`i18n:check` 会拒绝新增模板时漏配翻译。',
    '', '| 字段 | 文案 | 状态 |', '| --- | --- | --- |')
  for (const row of data.assets) lines.push(`| ${row.field} | ${cell(row.text)} | ${data.keys.has(row.text) ? '已收录' : '**未收录**'} |`)
  lines.push('', '## SSH 部署进度与错误文案', '',
    '`src/remote-deploy.js` / `src/remote-install.mjs` / `src/project-hosts.js` 的进度 message 与错误',
    '字符串经事件流到 Client，作为 `job.steps[].message` / `error.message` 在 children 路径显示。',
    'Host 字符串保持原样（协议/日志/测试契约不变），只在字典里精确命中翻译；`i18n:check` 会拒绝漏配。',
    '', '| 文件 | 文案 | 状态 |', '| --- | --- | --- |')
  for (const row of data.deploy) lines.push(`| ${row.file} | ${cell(row.text)} | ${data.keys.has(row.text) ? '已收录' : '**未收录**'} |`)
  lines.push('', '## 不属于 Client 字典的文案（走查边界）', '',
    '以下文案不经过 `h` / `kodeT`，因此不随界面语言切换；改动它们属于独立的协议或',
    'Host 侧本地化工作，不应塞进 `messages.json`。',
    '',
    '| 位置 | 类别 | 原因 |',
    '| --- | --- | --- |',
    '| `src/native-commands.js`、`src/codex-session.js`、`src/codex-goal.js`、`src/agent-runtime.js`、`src/acp-session.js` | 命令描述、hint、命令结果与错误 | DSH 命令注册表在注册时读取一次文案；切换语言需重新注册或改走渲染期 `t` |',
    '| `src/host.js`、`src/mcp.js`、`src/integration-api.js`、`src/tapd-bridge.js`、`src/wecom-bridge.js` | 工具与参数 `description` | 发给 LLM 的 tool schema，属于协议数据 |',
    '| `src/bot-connectors.js`、`src/bot-voice.js`、`src/bot-tools.js`、`assets/bot-templates.json` | 伙伴提示词、模板、语气预设 | LLM 输入，语言由用户配置而非界面语言决定 |',
    '| `src/wecom-reply-stream.js`、`src/wecom-bridge.js` | 外发消息模板 | 企业微信消息正文，收件人语言不等于界面语言 |',
    '| `src/session-notifications.js`、`src/desktop-shell.js` | 系统通知标题 | Host 侧 OS 通知，不走 Client 字典 |',
    '| `src/*.js` 的 `throw new Error(...)` / `{ error }` | API 错误 | 经 REST 传到 Client，多数显示为 `error.message`，需单独按 API 边界本地化 |',
    '| `packages/chat/client.js`、`packages/browser/client.js`、`packages/directory-browse/client.js` | 上游字典 | DSH 官方包自带多语言资源，不应改写 |',
    '| `test/*.test.js` | 中文断言 | 既有行为契约，不是产品文案 |',
  )
  return lines.join('\n') + '\n'
}

/** Content each generator would write for the current table and sources. */
export function renderArtifacts(table, data) {
  return { table: tableDoc(table, data), coverage: coverageDoc(table, data) }
}

/**
 * Compare the readable artifacts with what their generators would emit.
 *
 * Neither is a PR artifact. TABLE.md only mirrors `messages.json`, which
 * `i18n:check` validates directly, and COVERAGE.md embeds Client source line
 * numbers, so an unrelated source edit makes it stale. Both are release/manual
 * snapshots (see kode/scripts/verify.md): a stale copy is an advisory, never a
 * failure, so parallel PRs never have to regenerate the same generated file.
 *
 * Returns one advisory per stale artifact. `paths` accepts plain paths or file
 * URLs, which lets tests pass fixtures.
 */
export async function checkArtifacts(table, data, paths = {}) {
  const rendered = renderArtifacts(table, data)
  const advisories = []
  for (const [path, expected, regenerate] of [
    [paths.table ?? docPath, rendered.table, 'npm run i18n:table'],
    [paths.coverage ?? coveragePath, rendered.coverage, 'npm run i18n:report'],
  ]) {
    const label = typeof path === 'string' ? path : fileURLToPath(path)
    const actual = await readFile(path, 'utf8').catch(() => null)
    if (actual !== expected) advisories.push(`${label} is stale; it is regenerated at release, run ${regenerate} to refresh the snapshot`)
  }
  return advisories
}

if (import.meta.main) {
  const command = process.argv[2] ?? 'check'
  const table = await readTable()
  const entries = command === 'dictionaries' ? [] : await scanChinese()
  const data = coverage(table, entries, await templateDisplayTexts(), await deployDisplayTexts())
  const problems = check(table)
  if (command === 'check') {
    // Only the dictionary matrix is a PR artifact. The readable table and the
    // coverage walk are release/manual snapshots: their staleness is advisory.
    for (const advisory of await checkArtifacts(table, data)) console.warn(`i18n: note: ${advisory} (advisory only)`)
    for (const row of data.missingAssets) problems.push(`assets/bot-templates.json ${row.field}: "${row.text}" has no dictionary row`)
    for (const row of data.missingDeploy) problems.push(`${row.file}: deploy copy "${row.text}" has no dictionary row`)
    // Every explicit kodeT key must have a row, otherwise it silently falls
    // back to the Chinese source string instead of translating. Chat sources
    // are inlined outside the Client factory, so they are checked as well.
    for (const file of copyFiles) {
      const source = await readFile(new URL(`../${file}`, import.meta.url), 'utf8')
      for (const match of source.matchAll(/\bkodeT\('([^']+)'/g)) {
        if (!(match[1] in table.messages)) problems.push(`${file}: kodeT("${match[1]}") has no dictionary row`)
      }
    }
    // The island's display copy is translated through exact dictionary keys
    // (islandH) or kodeT templates. A new bare Chinese literal in these files
    // would ship as untranslated copy in every non-Chinese UI.
    const languages = table.$languages.filter(language => language !== table.$source)
    for (const entry of entries) {
      if (!inlineClientFiles.includes(entry.file) || !isUiCopy(entry.text)) continue
      const row = table.messages[entry.text]
      if (!row) { problems.push(`${entry.file}:${entry.line}: "${entry.text}" has no dictionary row`); continue }
      for (const language of languages) {
        if (!row[language]) problems.push(`${entry.file}:${entry.line}: "${entry.text}" has no ${language} translation`)
      }
    }
    if (problems.length) { for (const problem of problems) console.error(`i18n: ${problem}`); process.exitCode = 1 }
    else console.log(`i18n: ${Object.keys(table.messages).length} rows, ${table.$languages.length} languages, ${data.remaining.size} unmigrated, no problems`)
  } else if (command === 'dictionaries') {
    console.log(JSON.stringify(dictionaries(table), null, 2))
  } else if (command === 'table') {
    await writeFile(docPath, tableDoc(table, data))
    console.log(`i18n: wrote ${fileURLToPath(docPath)}`)
  } else if (command === 'report') {
    await writeFile(coveragePath, coverageDoc(table, data))
    console.log(`i18n: wrote ${fileURLToPath(coveragePath)} (${data.remaining.size} remaining)`)
  } else if (command === 'scan') {
    for (const [text] of data.remaining) console.log(text)
  } else {
    console.error(`i18n: unknown command "${command}"`)
    process.exitCode = 1
  }
  if (problems.length && command !== 'check') { for (const problem of problems) console.error(`i18n: ${problem}`); process.exitCode = 1 }
}
