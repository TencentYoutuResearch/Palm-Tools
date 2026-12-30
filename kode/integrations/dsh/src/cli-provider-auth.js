// Session keys never enter a profile, binding, command line or persisted document.
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
const keys = new Map()
const variables = { gemini: 'GEMINI_API_KEY', opencode: 'OPENCODE_API_KEY', kimi: 'KIMI_API_KEY', claude: 'ANTHROPIC_API_KEY' }
export function setSessionKey(profile, value) {
  if (!Object.hasOwn(variables, profile.type) || typeof value !== 'string' || !/^[^\s\x00-\x1f]{8,4096}$/u.test(value)) throw new Error('Invalid API key')
  const item = { executable: profile.executable, type: profile.type, value }
  keys.set(profile.id, item)
  return () => { if (keys.get(profile.id) === item) keys.delete(profile.id) }
}
export function sessionKeyEnv(profile) {
  const item = keys.get(profile.id)
  return item && item.type === profile.type && item.executable === profile.executable ? { [variables[item.type]]: item.value } : {}
}
async function json(path) {
  try { return JSON.parse(await readFile(path, 'utf8')) ?? {} } catch { return {} }
}
export async function providerLogin(profile, home, env = process.env) {
  const vars = { ...env, ...profile.env, ...sessionKeyEnv(profile) }
  if (Object.hasOwn(variables, profile.type) && vars[variables[profile.type]]) return 'signed-in'
  const root = profile.env?.HOME || home
  if (profile.type === 'gemini') {
    const auth = await json(join(root, '.gemini', 'oauth_creds.json'))
    return auth.refresh_token || (auth.access_token && auth.expiry_date > Date.now()) || vars.GOOGLE_API_KEY ? 'signed-in' : 'signed-out'
  }
  if (profile.type === 'opencode') {
    const auth = await json(join(vars.XDG_DATA_HOME || join(root, '.local/share'), 'opencode/auth.json'))
    return Object.values(auth).some(v => v?.key || v?.refresh || v?.access) || vars.OPENAI_API_KEY || vars.ANTHROPIC_API_KEY ? 'signed-in' : 'signed-out'
  }
  if (profile.type === 'kimi') {
    const dir = vars.KIMI_CODE_HOME || join(root, '.kimi-code')
    const config = await readFile(join(dir, 'config.toml'), 'utf8').catch(() => '')
    const auth = await json(join(dir, 'credentials/kimi-code.json'))
    return auth.access_token || auth.refresh_token || /^\s*api_key\s*=\s*["'][^"']+["']/m.test(config) ? 'signed-in' : 'signed-out'
  }
}
