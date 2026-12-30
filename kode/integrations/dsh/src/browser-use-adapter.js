import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'

export function browserUseName(sessionId) {
  return 'kode-' + createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 32)
}

export function sidebarWsUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\s\\#]/.test(value)) return undefined
  const match = /^ws:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/(.+)$/.exec(value)
  if (match && Number(match[1]) <= 65535 && URL.canParse(value)) return value
}

async function findBinary(env) {
  const names = process.platform === 'win32' ? ['browser-use.exe'] : ['browser-use']
  const search = (env.PATH ?? env.Path ?? '').split(delimiter).filter(isAbsolute)
  const candidates = env.KODE_BROWSER_USE_BIN ? [env.KODE_BROWSER_USE_BIN]
    : [...search, join(homedir(), '.local', 'bin')].flatMap(dir => names.map(name => join(dir, name)))
  for (const path of candidates) {
    if (!isAbsolute(path)) continue
    try {
      await access(path, constants.X_OK)
      return path
    } catch {}
  }
}

const operations = new Map([
  ['type', 'type_text(args["text"])'],
  ['press', 'press_key(args["key"])'],
  ['scroll', `info = page_info()
scroll(info["w"] // 2, info["h"] // 2, dy=-300 if args["direction"] == "up" else 300)`],
  ['screenshot', `path = capture_screenshot("shot.png")
with open(path, "rb") as image:
    result = {"data": base64.b64encode(image.read(4 * 1024 * 1024 + 1)).decode("ascii"), "mimeType": "image/png"}`],
])

export function supportsBrowserUse(action) { return operations.has(action) }

const marker = 'KODE_BROWSER_USE:'
function program(operation, request, targetId) {
  // Encode data separately from the fixed Python program, including quotes and newlines.
  const payload = Buffer.from(JSON.stringify({ ...request, targetId })).toString('base64')
  const body = operation.split('\n').map(line => '    ' + line).join('\n')
  return `import base64, json
args = json.loads(base64.b64decode("${payload}"))
result = {"ok": True}
try:
    switch_tab(args["targetId"])
${body}
except Exception as error:
    prefix = str(error).strip().split(":", 1)[0]
    code = prefix if prefix in ("AUTH_REQUIRED", "CAPTCHA_REQUIRED") else "BROWSER_USE_FAILED"
    result = {"error": code}
print("${marker}" + json.dumps(result))
`
}

function invoke(bin, args, input, options) {
  return new Promise((resolve, reject) => {
    const child = execFile(bin, args, { ...options, killSignal: 'SIGKILL', maxBuffer: 6 * 1024 * 1024, windowsHide: true },
      (error, stdout) => error ? reject(error) : resolve(stdout))
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

function failure(code) {
  const messages = {
    AUTH_REQUIRED: '页面需要登录，请在浏览器中完成登录后重试。',
    CAPTCHA_REQUIRED: '页面需要人工完成验证码，请验证后重试。',
    BROWSER_USE_FAILED: 'Browser Use 操作失败，请检查当前页面后重试。',
  }
  return Object.assign(new Error(messages[code]), { code })
}

/** Undefined means the caller can use its original browser path without replaying a CLI action. */
export async function runBrowserUse(sessionId, request, { ephemeral, wsUrl, targetId, signal, timeoutMs = 24000, env = process.env } = {}) {
  const operation = operations.get(request.action)
  if (ephemeral !== false || !operation || !sidebarWsUrl(wsUrl) || typeof targetId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(targetId)) return undefined
  signal?.throwIfAborted()
  const bin = await findBinary(env)
  if (!bin) return undefined
  // A private workspace excludes user configuration, helpers, IPC and stored cloud credentials.
  // /tmp keeps the daemon's Unix socket below macOS's path-length limit.
  const cwd = await mkdtemp(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'kb-'))
  const childEnv = {
    HOME: cwd, USERPROFILE: cwd, BH_HOME: cwd, BH_RUNTIME_DIR: cwd, BH_TMP_DIR: cwd,
    BU_NAME: browserUseName(sessionId), BU_CDP_WS: wsUrl, BH_TELEMETRY: 'off',
    BROWSER_USE_OFFLINE: '1', BROWSER_USE_NO_UPDATE_CHECK: '1', BU_CAPTCHA_SOLVER: 'off',
    BH_IDLE_TIMEOUT: '35', BH_TAB_MARKER: '0', PATH: process.platform === 'win32' ? (env.SystemRoot ? join(env.SystemRoot, 'System32') : '') : '/usr/bin:/bin',
    ...(process.platform === 'win32' && env.SystemRoot ? { SystemRoot: env.SystemRoot } : {}),
  }
  const options = { cwd, env: childEnv }
  let started = false
  const deadline = AbortSignal.timeout(timeoutMs)
  const operationSignal = signal ? AbortSignal.any([signal, deadline]) : deadline
  try {
    try {
      const version = await invoke(bin, ['--version'], undefined, { ...options, signal: operationSignal, timeout: 2000 })
      if (!/^browser-use 1\.0\.12(?:\s|$)/.test(version)) return undefined
    } catch {
      signal?.throwIfAborted()
      return undefined
    }
    operationSignal.throwIfAborted()
    started = true
    const output = await invoke(bin, [], program(operation, request, targetId), { ...options, signal: operationSignal })
    const line = output.split('\n').findLast(line => line.startsWith(marker))
    const result = JSON.parse(line?.slice(marker.length))
    if (result?.error === 'AUTH_REQUIRED' || result?.error === 'CAPTCHA_REQUIRED') throw failure(result.error)
    if (!result || typeof result !== 'object' || Array.isArray(result) || result.error) throw failure('BROWSER_USE_FAILED')
    if (request.action === 'screenshot') {
      if (result.mimeType !== 'image/png' || typeof result.data !== 'string') throw failure('BROWSER_USE_FAILED')
      return { mimeType: result.mimeType, data: result.data }
    }
    if (result.ok !== true) throw failure('BROWSER_USE_FAILED')
    return { ok: true }
  } catch (error) {
    signal?.throwIfAborted()
    if (deadline.aborted) throw Object.assign(new Error('Browser Use 操作超时。'), { code: 'OP_TIMEOUT' })
    if (error.code === 'AUTH_REQUIRED' || error.code === 'CAPTCHA_REQUIRED') throw error
    throw failure('BROWSER_USE_FAILED')
  } finally {
    // Browser Use starts its daemon in a separate process group. Use its own shutdown command.
    if (started) await invoke(bin, ['--reload'], undefined, { ...options, timeout: 2500 }).catch(() => {})
    await rm(cwd, { recursive: true, force: true }).catch(() => {})
  }
}
