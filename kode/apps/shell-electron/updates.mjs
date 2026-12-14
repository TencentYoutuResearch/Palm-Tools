import { randomUUID } from 'node:crypto'
import semver from 'semver'

export const repository = 'TencentYoutuResearch/Palm-Tools'
export const releaseAsset = (repo, tag, asset) =>
  `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(asset)}`
export const macFeedName = arch => `electron-mac-${arch}.json`

export function selectRelease(releases, { beta, ignoreVersion, currentVersion }) {
  const candidates = releases.flatMap(release => {
    const version = typeof release.tag_name === 'string' ? semver.valid(release.tag_name) : null
    if (release.draft || !version || !/^v?[0-9A-Za-z.+-]+$/.test(release.tag_name) || (!beta && (release.prerelease || semver.prerelease(version)))) return []
    if (!ignoreVersion && !semver.gt(version, currentVersion)) return []
    return [{ release, version: release.tag_name.replace(/^v/, '') }]
  })
  return candidates.sort((a, b) => semver.rcompare(a.version, b.version))[0]
}

export function createUpdater({ platform, arch, version, packaged, signed, native, openExternal, fetchRelease = fetch }) {
  let latestCheck = 0
  let candidate
  let downloading = false
  let ready = false
  if (platform === 'darwin') native.on('error', error => console.warn('macOS updater:', error.message))

  async function check({ beta, ignoreVersion }) {
    const empty = { update: null, pendingVersion: null }
    const macArch = { arm64: 'aarch64', x64: 'x86_64' }[arch]
    if (!packaged) return { ...empty, unavailable: true }
    if (!(platform === 'darwin' && macArch) && !(platform === 'win32' && arch === 'x64')) {
      return { ...empty, unavailable: true }
    }
    if (downloading || ready) return empty
    const request = ++latestCheck
    candidate = undefined
    const releases = []
    for (let page = 1; page <= 10; page++) {
      const response = await fetchRelease(`https://api.github.com/repos/${repository}/releases?per_page=100&page=${page}`, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'kode-updater' },
        signal: AbortSignal.timeout(15_000),
      })
      if (request !== latestCheck) return empty
      if (!response.ok) throw new Error(`GitHub release check failed (HTTP ${response.status})`)
      const batch = await response.json()
      releases.push(...batch)
      if (batch.length < 100) break
      if (page === 10) throw new Error('Too many releases to select an update safely')
    }
    if (request !== latestCheck) return empty
    const selected = selectRelease(releases, { beta, ignoreVersion, currentVersion: version })
    if (!selected) return empty
    const { release, version: next } = selected
    const has = name => release.assets.some(asset => asset.name === name && asset.state === 'uploaded' && asset.size > 0)
    const file = platform === 'darwin' ? `kode_${next}_${macArch}.app.zip` : `kode_${next}_x64-windows.zip`
    if (!has(file)) return { ...empty, pendingVersion: next }
    const feed = platform === 'darwin' ? macFeedName(macArch) : null
    const manual = !signed || !feed || !has(feed)
    const asset = manual ? file : feed
    const update = { id: randomUUID(), version: next, manual, body: release.body }
    candidate = { ...update, url: releaseAsset(repository, release.tag_name, asset) }
    return { ...empty, update }
  }

  async function download({ id }) {
    if (!candidate || candidate.id !== id || downloading || ready) throw new Error('Check for updates again before downloading')
    if (candidate.manual) return openExternal(candidate.url)
    downloading = true
    try {
      await new Promise((resolve, reject) => {
        const done = (error) => {
          native.removeListener('update-downloaded', downloaded)
          native.removeListener('update-not-available', unavailable)
          native.removeListener('error', done)
          if (error) reject(error)
          else resolve()
        }
        const downloaded = () => done()
        const unavailable = () => done(new Error('The selected release is no longer available'))
        native.once('update-downloaded', downloaded)
        native.once('update-not-available', unavailable)
        native.once('error', done)
        try {
          native.setFeedURL({ url: candidate.url })
          native.checkForUpdates()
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
