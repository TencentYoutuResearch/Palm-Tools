import { randomUUID } from 'node:crypto'
import semver from 'semver'

export const repository = 'TencentYoutuResearch/Palm-Tools'
export const releaseBase = (repo, tag) => `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}`
export const releaseAsset = (repo, tag, asset) =>
  `${releaseBase(repo, tag)}/${encodeURIComponent(asset)}`
export const macFeedName = arch => `electron-mac-${arch}.json`
// Dedicated electron-updater channel: never the retired Tauri latest.json.
export const winChannel = 'electron-win-x64'
export const winFeedName = `${winChannel}.yml`
export const winInstallerName = version => `kode_${version}_x64-setup.exe`
export const winPortableName = version => `kode_${version}_x64-windows.zip`

export function selectRelease(releases, { beta, ignoreVersion, currentVersion }) {
  const candidates = releases.flatMap(release => {
    const version = typeof release.tag_name === 'string' ? semver.valid(release.tag_name) : null
    if (release.draft || !version || !/^v?[0-9A-Za-z.+-]+$/.test(release.tag_name) || (!beta && (release.prerelease || semver.prerelease(version)))) return []
    if (!ignoreVersion && !semver.gt(version, currentVersion)) return []
    return [{ release, version: release.tag_name.replace(/^v/, '') }]
  })
  return candidates.sort((a, b) => semver.rcompare(a.version, b.version))[0]
}

async function releasePage(fetchRelease, url) {
  const response = await fetchRelease(url, { signal: AbortSignal.timeout(15_000) })
  if (!response.ok) throw new Error(`GitHub release check failed (HTTP ${response.status})`)
  return response.text()
}

export async function listReleaseTags(fetchRelease, { beta }) {
  if (!beta) {
    const latest = `https://github.com/${repository}/releases/latest`
    const response = await fetchRelease(latest, {
      method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(15_000),
    })
    if (response.status === 404) return []
    let destination
    if ([301, 302, 307, 308].includes(response.status)) {
      destination = response.headers.get('location')
    } else if (response.status === 200) {
      destination = response.url
    } else {
      throw new Error(`GitHub release check failed (HTTP ${response.status})`)
    }
    const location = destination && URL.parse(destination, latest)
    const prefix = `/${repository}/releases/tag/`
    if (!location || location.origin !== 'https://github.com' ||
        !location.pathname.startsWith(prefix) || location.pathname === prefix) {
      throw new Error('Invalid GitHub latest release redirect')
    }
    return [{ tag_name: decodeURIComponent(location.pathname.slice(prefix.length)) }]
  }
  const atom = await releasePage(fetchRelease, `https://github.com/${repository}/releases.atom`)
  if (!/<feed[\s>]/.test(atom)) throw new Error('Invalid GitHub release feed')
  return Array.from(atom.matchAll(/<id>tag:github\.com,2008:Repository\/\d+\/(v?[0-9A-Za-z.+-]+)<\/id>/g),
    ([, tag_name]) => ({ tag_name }))
}

export async function listReleaseAssets(fetchRelease, release) {
  const html = await releasePage(fetchRelease,
    `https://github.com/${repository}/releases/expanded_assets/${encodeURIComponent(release.tag_name)}`)
  const prefix = new URL(releaseBase(repository, release.tag_name)).pathname + '/'
  return [...html.matchAll(/href="([^"]+)"/g)]
    .map(([, href]) => href)
    .filter(href => href.startsWith(prefix))
    .map(href => decodeURIComponent(href.slice(prefix.length)))
}

export function createUpdater({ platform, arch, version, packaged, signed, native, openExternal, fetchRelease = fetch, listTags = listReleaseTags, listAssets = listReleaseAssets }) {
  let latestCheck = 0
  let candidate
  let downloading = false
  let ready = false
  if (platform === 'darwin') native.on('error', error => console.warn('macOS updater:', error.message))

  async function check({ beta, ignoreVersion }) {
    const empty = { update: null, pendingVersion: null }
    const macArch = { arm64: 'aarch64', x64: 'x86_64' }[arch]
    const win = platform === 'win32' && arch === 'x64'
    if (!packaged) return { ...empty, unavailable: true }
    if (!(platform === 'darwin' && macArch) && !win) {
      return { ...empty, unavailable: true }
    }
    if (downloading || ready) return empty
    const request = ++latestCheck
    candidate = undefined
    const releases = await listTags(fetchRelease, { beta })
    if (request !== latestCheck) return empty
    const selected = selectRelease(releases, { beta, ignoreVersion, currentVersion: version })
    if (!selected) return empty
    const { release, version: next } = selected
    const assets = await listAssets(fetchRelease, release)
    if (request !== latestCheck) return empty
    const has = name => assets.includes(name)
    const file = win ? winInstallerName(next) : `kode_${next}_${macArch}.app.zip`
    const feed = win ? winFeedName : macFeedName(macArch)
    // Releases predating the NSIS installer only shipped a portable ZIP. Such a
    // release can still be downloaded manually, but is never treated as native.
    const nativeAvailable = signed && has(feed) && has(file)
    let asset
    if (nativeAvailable) asset = feed
    else if (has(file)) asset = file
    else if (win && has(winPortableName(next))) asset = winPortableName(next)
    else return { ...empty, pendingVersion: next }
    const update = { id: randomUUID(), version: next, manual: !nativeAvailable, body: release.body, manualReason: nativeAvailable ? undefined : !signed ? 'unsigned-installation' : 'missing-feed' }
    candidate = {
      ...update, url: releaseAsset(repository, release.tag_name, asset),
      ...(win && nativeAvailable ? { feed: { provider: 'generic', url: releaseBase(repository, release.tag_name), channel: winChannel } } : {}),
    }
    return { ...empty, update }
  }

  async function download({ id }, progress = () => {}) {
    if (!candidate || candidate.id !== id || downloading || ready) throw new Error('Check for updates again before downloading')
    if (candidate.manual) return openExternal(candidate.url)
    downloading = true
    try {
      await new Promise((resolve, reject) => {
        const done = (error) => {
          native.removeListener('download-progress', progress)
          native.removeListener('update-downloaded', downloaded)
          native.removeListener('update-not-available', unavailable)
          native.removeListener('update-available', available)
          native.removeListener('error', done)
          if (error) reject(error)
          else resolve()
        }
        const downloaded = () => done()
        const unavailable = () => done(new Error('The selected release is no longer available'))
        const available = (info) => {
          if (info?.version && info.version !== candidate.version) {
            done(new Error(`Update feed advertises ${info.version}, expected ${candidate.version}`))
          }
        }
        native.on('download-progress', progress)
        native.once('update-downloaded', downloaded)
        native.once('update-not-available', unavailable)
        native.once('update-available', available)
        native.once('error', done)
        try {
          // macOS uses Squirrel.Mac's JSON feed. Windows uses electron-updater's
          // generic provider: it appends electron-win-x64.yml to the tagged
          // release's download URL and verifies the installer's sha512.
          native.setFeedURL(candidate.feed ?? { url: candidate.url })
          // electron-updater returns a promise and can reject on top of emitting
          // an error event; Electron's Squirrel autoUpdater returns undefined.
          Promise.resolve(native.checkForUpdates()).catch(done)
        } catch (error) { done(error) }
      })
      ready = true
    } finally {
      downloading = false
    }
  }

  return {
    check, download,
    close({ id }) { if (candidate?.id === id && !downloading) candidate = undefined },
    ready: () => ready,
    install() {
      if (!ready) throw new Error('No update has been downloaded')
      native.quitAndInstall()
    },
  }
}
