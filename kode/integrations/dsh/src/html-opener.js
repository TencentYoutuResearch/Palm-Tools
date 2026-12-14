import { execFile } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)

async function macBrowserBundle(run, signal) {
  const { stdout } = await run('defaults', ['read', 'com.apple.LaunchServices/com.apple.launchservices.secure'], { signal })
  // The nested version dictionary has its own LSHandlerRoleAll, not a bundle ID.
  const handlers = stdout.replace(/LSHandlerPreferredVersions\s*=\s*\{[^}]*\};/g, '')
  const https = /\{[^{}]*LSHandlerURLScheme\s*=\s*"?https"?;[^{}]*\}/.exec(handlers)?.[0]
  return /LSHandlerRoleAll\s*=\s*"?([\w.-]+)"?;/.exec(https)?.[1]
}

/** Open an already authorized local HTML file, including on standalone Hosts. */
export async function openHtmlInBrowser(path, {
  platform = process.platform, run = exec,
  loadNative = () => import('@deepseek-ai/dsh-native-command'),
} = {}) {
  const native = await loadNative().catch(() => null)
  const signal = AbortSignal.timeout(15_000)
  if (typeof native?.openNativePath === 'function') {
    try {
      return await native.openNativePath(path, signal)
    } catch (error) {
      // The native macOS opener can reject if the registered browser was removed.
      if (platform !== 'darwin' || signal.aborted) throw error
      return run('open', [path], { signal })
    }
  }
  if (platform === 'darwin') {
    try {
      const bundle = await macBrowserBundle(run, signal)
      if (bundle) return await run('open', ['-b', bundle, path], { signal })
    } catch { signal.throwIfAborted() }
    return run('open', [path], { signal })
  }
  if (platform === 'linux') return run('xdg-open', [path], { signal })
  if (platform === 'win32') {
    // Explorer splits raw commas and equals, but expects literal non-ASCII characters.
    const target = pathToFileURL(path, { windows: true }).href
      .replace(/(?:%[89A-F][0-9A-F])+/gi, part => decodeURIComponent(part))
      .replaceAll(',', '%2C').replaceAll('=', '%3D')
    try {
      await run('explorer.exe', [target], { signal })
    } catch (error) {
      // Exit 1 also means an existing Explorer instance accepted the handoff.
      if (error.code !== 1 || signal.aborted) throw error
    }
    return
  }
  throw new Error(`Unsupported platform: ${platform}`)
}
