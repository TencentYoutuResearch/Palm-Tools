import assert from 'node:assert/strict'
import test from 'node:test'
import { headlessArgs, resolveChrome } from './headless-chrome.js'

test('headless browser honors the executable override and avoids native credential prompts', () => {
  assert.equal(resolveChrome({ CHROME_PATH: process.execPath }), process.execPath)
  for (const flag of ['--use-mock-keychain', '--password-store=basic', '--no-first-run', '--no-default-browser-check']) {
    assert.ok(headlessArgs.includes(flag), flag)
  }
})

test('browser tests use the shared launcher settings instead of hardcoded Chrome paths or flags', async () => {
  const { readdir, readFile } = await import('node:fs/promises')
  const dir = new URL('.', import.meta.url)
  for (const file of await readdir(dir)) {
    if (!file.endsWith('.test.js') || file === 'headless-chrome.test.js') continue
    const source = await readFile(new URL(file, dir), 'utf8')
    assert.doesNotMatch(source, /\/Applications\/(?:Google Chrome|Chromium)\.app|['"]--headless(?:=new)?['"]/, file)
  }
})
