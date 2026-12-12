// Squirrel.Mac's default feed points to a signed ZIP on the same release.
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const [out, version, arch] = process.argv.slice(2)
const tag = process.env.KODE_RELEASE_TAG
const repository = process.env.GITHUB_REPOSITORY ?? 'TencentYoutuResearch/Palm-Tools'
if (!['aarch64', 'x86_64'].includes(arch) || tag?.replace(/^v/, '') !== version) {
  throw new Error('Expected a matching release tag, version and macOS architecture')
}
const url = `https://github.com/${repository}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(`kode_${version}_${arch}.app.zip`)}`
await writeFile(join(out, `electron-mac-${arch}.json`), JSON.stringify({ url, name: version }) + '\n')
