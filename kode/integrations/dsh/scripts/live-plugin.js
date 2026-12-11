/** Inspect and patch the @kode/dsh tree the running Kode app actually loads.
 *
 * kode-extension/bin/start.mjs installs the vendored plugin into
 * `$DSH_HOME/profiles/kode/node_modules/@kode/dsh`. Since #139 DSH_HOME defaults
 * to `~/.dsh`; a leftover `$KODE_EXTENSION_DATA/dsh-home` from older builds is
 * inert. Copying a fix there (or verifying hashes there) makes it look installed
 * while deployRemote() still builds its payload from the live tree, because
 * remote-deploy.js derives pluginRoot from its own module URL.
 *
 * `status` prints the resolved paths and hashes; `sync` copies only the named
 * files and needs --apply to write anything.
 */
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readAgentClientSource } from './build-agent-client.js'

export const DEFAULT_PROFILE = 'kode'
export const WATCH_FILES = [
  'src/project-hosts.js',
  'src/remote-deploy.js',
  'src/remote-install.mjs',
  'src/agent-client/workspace-sidebar.js',
  'lib/agent-client.js',
]
// The vendored package includes a source copy and a separate bundled
// dependency. DSH loads the dependency's client, not the source copy.
export const BROWSER_CLIENT_FILES = [
  'packages/browser/client.js',
  'node_modules/@kode/dsh-browser/client.js',
]
const sourceRoot = fileURLToPath(new URL('..', import.meta.url))

/** Mirrors start.mjs: DSH_HOME, else ~/.dsh. Never guess the extension data dir. */
export function livePluginPaths({ env = process.env, home = homedir(), profile = DEFAULT_PROFILE } = {}) {
  const dshHome = env.DSH_HOME || join(home, '.dsh')
  const staleHomes = []
  if (env.KODE_EXTENSION_DATA) {
    const legacy = join(env.KODE_EXTENSION_DATA, 'dsh-home')
    if (resolve(legacy) !== resolve(dshHome) && existsSync(legacy)) staleHomes.push(legacy)
  }
  return {
    dshHome,
    dshHomeSource: env.DSH_HOME ? 'DSH_HOME' : 'default',
    pluginRoot: join(dshHome, 'profiles', profile, 'node_modules', '@kode', 'dsh'),
    staleHomes,
    extensionRegistry: env.KODE_EXTENSION_DATA
      ? join(dirname(dirname(env.KODE_EXTENSION_DATA)), 'registry.json')
      : undefined,
  }
}

/** Cross-check against the dsh host the app spawned; ps(1) shows its environment. */
export function runningDshHome({ profile = DEFAULT_PROFILE, run = (command, args) => execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) } = {}) {
  if (process.platform === 'win32') return null
  try {
    const rows = run('ps', ['-eo', 'pid=,args=']).split('\n')
    const host = rows.find(line => /dsh(?:\.js)?\b/.test(line) && line.includes(`--profile ${profile}`) && line.includes('--no-open'))
    if (!host) return null
    const pid = host.trim().split(/\s+/)[0]
    if (!/^\d+$/.test(pid)) return null
    const match = /(?:^|\s)DSH_HOME=([^\s]+)/.exec(run('ps', ['eww', '-p', pid]))
    return match?.[1] ?? null
  } catch { return null }
}

export async function hashFile(path) {
  if (!existsSync(path)) return null
  const info = await stat(path)
  return { sha256: createHash('sha256').update(await readFile(path)).digest('hex'), size: info.size, mtime: info.mtime.toISOString() }
}

export async function statusReport(paths, { files = [...WATCH_FILES, ...BROWSER_CLIENT_FILES], running = runningDshHome, stampPath } = {}) {
  const manifest = existsSync(join(paths.pluginRoot, 'package.json'))
  const hashes = {}
  for (const file of files) hashes[file] = await hashFile(join(paths.pluginRoot, file))
  const runningHome = running === undefined ? null : running()
  let stamp = null
  if (stampPath && existsSync(stampPath)) stamp = (await readFile(stampPath, 'utf8')).trim() || null
  let extension = null
  if (paths.extensionRegistry) {
    try {
      const registry = JSON.parse(await readFile(paths.extensionRegistry, 'utf8'))
      const entry = registry.extensions?.['kode.new-ui']
      if (entry?.source?.kind === 'link') {
        const archive = await hashFile(join(entry.source.path, 'vendor/kode-dsh.tgz'))
        extension = { linked: entry.source.path, archive: archive?.sha256 ?? null }
      }
    } catch { /* Registry may not exist outside Kode. */ }
  }
  return {
    dshHome: paths.dshHome,
    dshHomeSource: paths.dshHomeSource,
    runningDshHome: runningHome,
    mismatch: Boolean(runningHome && resolve(runningHome) !== resolve(paths.dshHome)),
    pluginRoot: paths.pluginRoot,
    manifest,
    staleHomes: paths.staleHomes,
    stamp,
    extension,
    files: hashes,
  }
}

/** Only relative paths inside the plugin tree may be copied. */
export function normalizeFiles(list) {
  const unique = []
  for (const entry of list ?? []) {
    const file = entry.trim()
    if (!file || isAbsolute(file) || file.split(/[\\/]/).includes('..')) throw new Error(`无效的相对路径：${entry}`)
    if (!unique.includes(file)) unique.push(file)
  }
  return unique
}

export async function syncPlan({ source = sourceRoot, pluginRoot, files, bundle }) {
  if (!existsSync(join(pluginRoot, 'package.json'))) throw new Error(`插件目录不存在或不是已安装的 @kode/dsh：${pluginRoot}`)
  const names = normalizeFiles(files)
  const plan = []
  for (const file of names) {
    const sourceFile = file === BROWSER_CLIENT_FILES[1] ? BROWSER_CLIENT_FILES[0] : file
    const from = bundle && file === 'lib/agent-client.js' ? bundle : join(source, sourceFile)
    const after = await hashFile(from)
    if (!after) throw new Error(`缺少源文件：${from}`)
    plan.push({ file, from, before: await hashFile(join(pluginRoot, file)), after })
  }
  return plan
}

export async function applyPlan(plan, pluginRoot) {
  const applied = []
  for (const entry of plan) {
    if (entry.before?.sha256 === entry.after.sha256) continue
    const destination = join(pluginRoot, entry.file)
    await mkdir(dirname(destination), { recursive: true })
    // Atomic replacement avoids partial reads by client-hmr and does not
    // overwrite a package-manager hardlink's underlying shared inode.
    const staged = destination + '.' + randomUUID() + '.tmp'
    try {
      await copyFile(entry.from, staged)
      await rename(staged, destination)
    } finally { await rm(staged, { force: true }) }
    applied.push(entry.file)
  }
  return applied
}

/** Client bundles hot-reload; server modules are cached until the host restarts. */
export function reloadHint(plan) {
  const serverSide = plan.filter(entry => entry.before?.sha256 !== entry.after.sha256 && entry.file.startsWith('src/') && !entry.file.startsWith('src/agent-client/')).map(entry => entry.file)
  const hotReload = plan.some(entry => entry.before?.sha256 !== entry.after.sha256 && (entry.file === 'lib/agent-client.js' || BROWSER_CLIENT_FILES.includes(entry.file)))
  return { serverSide, hotReload, restartRequired: serverSide.length > 0 }
}

function options(argv) {
  const parsed = { command: argv[0] ?? 'status', files: [], apply: false, json: false, buildClient: false }
  for (let i = 1; i < argv.length; i++) {
    const flag = argv[i]
    if (flag === '--apply') parsed.apply = true
    else if (flag === '--json') parsed.json = true
    else if (flag === '--build-client') parsed.buildClient = true
    else if (['--home', '--profile', '--source', '--files', '--bundle', '--stamp'].includes(flag)) {
      if (!argv[i + 1]) throw new Error(`${flag} 需要一个参数`)
      parsed[flag.slice(2)] = argv[++i]
    } else throw new Error(`未知参数：${flag}`)
  }
  if (!['status', 'sync'].includes(parsed.command)) throw new Error(`未知命令：${parsed.command}`)
  return parsed
}

async function main(argv) {
  const opts = options(argv)
  const paths = livePluginPaths({
    env: { ...process.env, ...(opts.home ? { DSH_HOME: opts.home } : {}) },
    profile: opts.profile ?? DEFAULT_PROFILE,
  })
  const stampPath = opts.stamp ?? (process.env.KODE_EXTENSION_DATA ? join(process.env.KODE_EXTENSION_DATA, 'plugin.stamp') : undefined)
  if (opts.command === 'status') {
    const report = await statusReport(paths, { stampPath, running: () => runningDshHome({ profile: opts.profile ?? DEFAULT_PROFILE }) })
    process.stdout.write(opts.json ? JSON.stringify(report, null, 2) + '\n' : formatStatus(report))
    return
  }
  const files = normalizeFiles(opts.files ? opts.files.split(',') : WATCH_FILES)
  let bundle = opts.bundle, temporary
  if (opts.buildClient) {
    temporary = await mkdtemp(join(tmpdir(), 'kode-live-client-'))
    bundle = join(temporary, 'agent-client.js')
    await writeFile(bundle, await readAgentClientSource())
  }
  try {
    const plan = await syncPlan({ source: opts.source, pluginRoot: paths.pluginRoot, files, bundle })
    const hint = reloadHint(plan)
    const changes = plan.filter(entry => entry.before?.sha256 !== entry.after.sha256)
    const applied = opts.apply ? await applyPlan(plan, paths.pluginRoot) : []
    const result = {
      pluginRoot: paths.pluginRoot, dshHome: paths.dshHome, staleHomes: paths.staleHomes,
      changes: changes.map(entry => ({ file: entry.file, before: entry.before?.sha256 ?? null, after: entry.after.sha256 })),
      applied, ...hint,
    }
    process.stdout.write(opts.json ? JSON.stringify(result, null, 2) + '\n' : formatSync(result))
  } finally { if (temporary) await rm(temporary, { recursive: true, force: true }) }
}

function formatStatus(report) {
  const lines = [
    `DSH_HOME:        ${report.dshHome} (${report.dshHomeSource})`,
    `运行中的 DSH_HOME: ${report.runningDshHome ?? '未检测到'}${report.mismatch ? '  ⚠ 与解析结果不一致' : ''}`,
    `插件目录:        ${report.pluginRoot}${report.manifest ? '' : '  ⚠ 未安装'}`,
    `plugin.stamp:    ${report.stamp ?? '无'}`,
  ]
  if (report.extension?.linked) {
    lines.push(`开发链接（优先于 App 内置扩展）: ${report.extension.linked}`)
    lines.push(`链接 tarball SHA256: ${report.extension.archive ?? '缺失'}`)
  }
  for (const home of report.staleHomes) lines.push(`旧版残留目录（不会加载）: ${home}`)
  for (const [file, hash] of Object.entries(report.files)) lines.push(`${file}: ${hash?.sha256.slice(0, 16) ?? '缺失'}${hash ? ` ${hash.mtime}` : ''}`)
  return lines.join('\n') + '\n'
}

function formatSync(result) {
  const lines = [`插件目录: ${result.pluginRoot}`]
  for (const home of result.staleHomes) lines.push(`旧版残留目录（不会加载）: ${home}`)
  if (!result.changes.length) lines.push('没有需要同步的文件。')
  for (const change of result.changes) lines.push(`${result.applied.includes(change.file) ? '已同步' : '待同步'} ${change.file}: ${change.before?.slice(0, 16) ?? '缺失'} -> ${change.after.slice(0, 16)}`)
  if (result.hotReload) lines.push('客户端 bundle 会由 client-hmr 热加载（必要时按 Cmd+R）。')
  if (result.restartRequired) lines.push(`以下服务端文件需要重启 dsh host 才会生效: ${result.serverSide.join(', ')}`)
  if (!result.applied.length && result.changes.length) lines.push('这是预览；加 --apply 才写入。')
  return lines.join('\n') + '\n'
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2))
