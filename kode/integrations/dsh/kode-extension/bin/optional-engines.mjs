import { lstat, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// npm --omit=optional also drops platform packages required by the core
// runtime. Only trim verified optional engines from a fresh private install.
export async function trimOptionalEngines(runtime, log) {
  const modules = join(runtime, 'node_modules')
  const removed = []
  for (const owner of ['@deepseek-ai/libreoffice-kit', 'sherpa-onnx-node']) {
    const manifest = await readFile(join(modules, owner, 'package.json'), 'utf8')
      .catch(error => { if (error.code !== 'ENOENT') throw error })
    if (!manifest) continue
    for (const name of Object.keys(JSON.parse(manifest).optionalDependencies ?? {})) {
      if (!/^(?:@deepseek-ai\/libreoffice-kit|sherpa-onnx)-(?:darwin|linux|win32|win)-(?:arm64|x64|ia32)(?:-glibc)?$/.test(name)) continue
      const directory = join(modules, name)
      const stats = await lstat(directory).catch(error => { if (error.code !== 'ENOENT') throw error })
      if (!stats?.isDirectory()) continue
      await rm(directory, { recursive: true })
      removed.push(name)
    }
  }
  if (removed.length) {
    await writeFile(join(runtime, 'optional-engines.omitted'), removed.join('\n') + '\n')
    log('Office conversion and SenseVoice engines omitted. Restart with KODE_DSH_FULL_RUNTIME=1 to install them.')
  }
}
