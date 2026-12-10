import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installPluginMetaCache } from '../src/plugin-meta-cache.js'

test('installPluginMetaCache deduplicates by package dir, persists across restarts, and invalidates on resolution change', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-plugin-meta-cache-'))
  const cacheFile = join(root, 'plugin-meta-cache.json')
  try {
    const resolutionA = {
      profileDir: '/profiles/kode',
      localPackageNames: ['@kode/dsh'],
      entries: [
        { name: '@deepseek-ai/dsh-web-app', scope: 'installation', dir: '/runtime/node_modules/@deepseek-ai/dsh-web-app', version: '0.2.3-alpha.4' },
        { name: '@kode/dsh', scope: 'profile', dir: '/profiles/kode/node_modules/@kode/dsh', version: '0.1.0' },
      ],
      bundlePlugins: [],
      linkedRoots: [],
    }
    const makePackages = (resolution, onRead) => ({
      resolution,
      packageOf(specifier) {
        if (specifier.startsWith('@deepseek-ai/dsh-web-app')) return { dir: '/runtime/node_modules/@deepseek-ai/dsh-web-app' }
        if (specifier.startsWith('@kode/dsh')) return { dir: '/profiles/kode/node_modules/@kode/dsh' }
        return undefined
      },
      metaOf(specifier, parentURL) { return onRead(specifier, parentURL) },
      replace(next) { this.resolution = next },
    })

    let calls1 = 0
    const pkg1 = makePackages(resolutionA, specifier => {
      calls1++
      if (specifier === '@deepseek-ai/dsh-web-app') return { title: { en: 'Web App' } }
      if (specifier === '@kode/dsh') return { title: { en: 'Kode' } }
      if (specifier === '@deepseek-ai/dsh-web-app/empty') return undefined
      if (specifier === '@kode/dsh/broken') return { error: 'transient failure' }
      return undefined
    })
    const dispose1 = installPluginMetaCache(pkg1, { cacheFile })
    assert.deepEqual(pkg1.metaOf('@deepseek-ai/dsh-web-app', 'file:///bundle-a/package.json'), { title: { en: 'Web App' } })
    assert.deepEqual(pkg1.metaOf('@deepseek-ai/dsh-web-app', 'file:///bundle-b/package.json'), { title: { en: 'Web App' } })
    assert.deepEqual(pkg1.metaOf('@kode/dsh', 'file:///profiles/kode/package.json'), { title: { en: 'Kode' } })
    assert.equal(pkg1.metaOf('@deepseek-ai/dsh-web-app/empty', 'file:///bundle-a/package.json'), undefined)
    assert.equal(pkg1.metaOf('@deepseek-ai/dsh-web-app/empty', 'file:///bundle-b/package.json'), undefined)
    assert.deepEqual(pkg1.metaOf('@kode/dsh/broken', 'file:///profiles/kode/package.json'), { error: 'transient failure' })
    assert.deepEqual(pkg1.metaOf('@kode/dsh/broken', 'file:///profiles/kode/package.json'), { error: 'transient failure' })
    assert.equal(calls1, 5, 'same package dir deduplicates across bundles while errors are never cached')
    dispose1()
    await new Promise(resolve => setTimeout(resolve, 40))

    // Restart with updated profile (@kode/dsh changed), but unchanged DSH installation:
    // installation entries still hit disk cache while profile entries re-read cleanly.
    const resolutionB = {
      ...resolutionA,
      entries: [
        resolutionA.entries[0],
        { name: '@kode/dsh', scope: 'profile', dir: '/profiles/kode/node_modules/@kode/dsh', version: '0.1.1' },
      ],
    }
    const readIn2 = []
    const pkg2 = makePackages(resolutionB, specifier => {
      readIn2.push(specifier)
      return { title: { en: 'Kode 0.1.1' } }
    })
    const dispose2 = installPluginMetaCache(pkg2, { cacheFile })
    try {
      assert.deepEqual(pkg2.metaOf('@deepseek-ai/dsh-web-app', 'file:///bundle-c/package.json'), { title: { en: 'Web App' } })
      assert.equal(pkg2.metaOf('@deepseek-ai/dsh-web-app/empty', 'file:///bundle-c/package.json'), undefined)
      assert.deepEqual(pkg2.metaOf('@kode/dsh', 'file:///profiles/kode/package.json'), { title: { en: 'Kode 0.1.1' } })
      assert.deepEqual(readIn2, ['@kode/dsh'], 'unchanged installation packages hit disk cache across restarts')

      // Replacing the runtime resolution with a new DSH installation invalidates installation bucket.
      const resolutionC = {
        ...resolutionB,
        entries: [
          { ...resolutionA.entries[0], version: '0.2.4' },
          resolutionB.entries[1],
        ],
      }
      pkg2.replace(resolutionC)
      assert.deepEqual(pkg2.metaOf('@deepseek-ai/dsh-web-app', 'file:///bundle-c/package.json'), { title: { en: 'Kode 0.1.1' } })
      assert.deepEqual(readIn2, ['@kode/dsh', '@deepseek-ai/dsh-web-app'])
    } finally {
      dispose2()
    }
  } finally {
    await new Promise(resolve => setTimeout(resolve, 40))
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  }
})
