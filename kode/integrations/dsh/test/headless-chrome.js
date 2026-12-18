import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, join } from 'node:path'

function executable(path) {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch { return false }
}

export function resolveChrome(env = process.env) {
  const dirs = (env.PATH ?? '').split(delimiter).filter(Boolean)
  const shell = process.platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell'
  return [
    env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ...dirs.map(dir => join(dir, shell)),
  ].find(path => path && executable(path))
}

// An isolated HOME has no login keychain. Keep Chrome Safe Storage out of
// SecurityAgent even when the test runner falls back to the installed browser.
export const headlessArgs = Object.freeze([
  '--headless=new', '--use-mock-keychain', '--password-store=basic',
  '--no-first-run', '--no-default-browser-check',
])
