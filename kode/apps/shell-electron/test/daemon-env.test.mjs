import test from 'node:test'
import assert from 'node:assert/strict'
import { daemonEnvironment } from '../daemon-env.mjs'

test('daemon drops inherited terminal and Claude child-session pollution on both platforms', () => {
  const polluted = {
    KODE_WORKBENCH_CONNECTION: '', TERM: 'DUMB', COLORTERM: '', NO_COLOR: '1', CI: '1', CODEX_CI: '1',
    AI_AGENT: 'claude-code', CODEX_SESSION_ID: 'fixture', CODEX_THREAD_ID: 'fixture',
    ANTIGRAVITY_AGENT: '1', FORCE_COLOR: 'false',
    CLAUDE_CODE_CHILD_SESSION: '1', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'fixture',
    CLAUDE_CODE_ENTRYPOINT: 'sdk-ts', CLAUDE_CODE_SESSION_ATTENDED: '0',
    CLAUDE_CODE_MESSAGING_SOCKET: 'fixture', CLAUDE_CODE_MESSAGING_TOKEN: 'fixture',
    CLAUDE_PID: '123', CLAUDE_AGENT_SDK_VERSION: 'fixture',
    CLAUDE_CONFIG_DIR: 'custom', CLAUDE_CODE_AUTO_MODE_MODEL: 'custom', PATH: 'custom',
  }
  for (const platform of ['darwin', 'linux', 'win32']) {
    assert.deepEqual(daemonEnvironment(polluted, platform), {
      CLAUDE_CONFIG_DIR: 'custom', CLAUDE_CODE_AUTO_MODE_MODEL: 'custom', PATH: 'custom',
    })
  }
  assert.equal(polluted.NO_COLOR, '1')
  assert.deepEqual(daemonEnvironment({ term: 'dumb', No_Color: '1', force_color: '0' }, 'win32'), {})
})

test('valid terminal color capabilities and intentional preferences survive daemon launch', () => {
  const valid = { KODE_WORKBENCH_CONNECTION: '/custom/connection.json', TERM: 'xterm-256color', COLORTERM: 'truecolor', FORCE_COLOR: '3', CLAUDE_CONFIG_DIR: 'custom' }
  assert.deepEqual(daemonEnvironment(valid), valid)
  for (const value of ['', '0', 'FALSE']) assert.deepEqual(daemonEnvironment({ FORCE_COLOR: value }), {})
})
