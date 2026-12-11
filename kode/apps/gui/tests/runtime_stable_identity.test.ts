// GUI 重启重复登记的回归守卫:发布层必须用跨重启稳定的 native id,
// 并把进程内的 MCP 预约 key 作为 alias 归并,而不是按 pid 新建 principal。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const runtime = readFileSync(new URL('../../../crates/kode-engine/src/backend_runtime.rs', import.meta.url), 'utf8')
const reserve = readFileSync(new URL('../../../crates/kode-bridge/src/session_mcp.rs', import.meta.url), 'utf8')

test('GUI publish derives a stable key from backend + session_uuid', () => {
  assert.match(runtime, /stable_gui_key\(backend, uuid\)/)
  assert.match(runtime, /let \(key, aliases\) = publish_identity\(&dto, id\)/)
  assert.match(runtime, /"aliases":aliases/)
  assert.doesNotMatch(runtime, /let key = format!\("gui:\{\}:\{id\}", std::process::id\(\)\)/)
})

test('MCP reservation adopts the same stable key for restored tabs', () => {
  assert.match(reserve, /resume_session_uuid: Option<&str>/)
  assert.match(reserve, /stable_gui_key\(backend_key, uuid\)/)
  assert.match(reserve, /"aliases":aliases/)
})
