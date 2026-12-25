---
schema_version: 2
id: fix-dsh-agent-setup
kind: bug
document_class: work_item
work_type: bugfix
title: Windows DSH 批处理 Agent CLI 启动与 tcodex/tclaude 隔离共享设计
status: in_progress
verifies: []
paths:
  - integrations/dsh/src/agent-defaults.js
  - integrations/dsh/src/agent-session-isolation.js
  - integrations/dsh/src/spawn-command.js
  - integrations/dsh/src/managed-agent-process.js
  - integrations/dsh/src/rpc-process.js
  - integrations/dsh/src/acp-session.js
  - integrations/dsh/src/cli-access.js
  - crates/kode-bridge/src/messaging/agent_updates.rs
  - integrations/dsh/test/agent-session-isolation.test.js
  - integrations/dsh/test/agent-defaults.test.js
  - integrations/dsh/test/acp-session.test.js
  - integrations/dsh/test/managed-agent-process.test.js
  - integrations/dsh/test/windows-command.test.js
---

# Windows DSH 批处理 Agent CLI 启动设计

## Root cause

`@tencent/tcodex`、`@tencent/tclaude` 等 npm CLI 在 Windows 上生成
`<name>.cmd` shim（由 `cmd.exe` 解释）。Node.js 的 `child_process.spawn()` 在
`shell: false` 时不会按 `PATHEXT` 解析 `.cmd` / `.bat`：

- `spawn('tcodex', ...)` → `ENOENT`；
- `spawn('tcodex.cmd', ...)` → `EINVAL`。

DSH 的 `findExecutable()` 只检查 `.exe` / `.com`，因此既无法发现 shim，也无法在
Agent 目录里把 `tcodex` 标记为可用。`cli-access.js` 还用 `basename(...).replace(/\.exe$/)`
推导 CLI 名称，遇到 `.cmd` 路径时登录探测也会失配。
`kode-bridge/src/messaging/agent_updates.rs` 的 `find_in_path()` 同样只做
`dir.join(name)`，不按 `PATHEXT` 扩展，裸名 Agent 的版本探测会返回缺失。
独立会话存储按 Agent `type` 选择共享源：`codex` 使用 `~/.codex`，`claude` 使用
`~/.claude`。`tcodex` / `tclaude` 虽复用 Codex/Claude 协议并支持 `CODEX_HOME` /
`CLAUDE_CONFIG_DIR`，其用户配置、插件和技能却位于 `~/.tcodex` / `~/.tclaude`；
开启隔离后会丢失原 CLI 的 config/plugins/skills。

## Design

新增 `integrations/dsh/src/spawn-command.js`，作为唯一的 Windows 解析与启动入口：

1. `WINDOWS_EXECUTABLE_SUFFIXES = ['.exe', '.com', '.cmd', '.bat']` 与
   `agent-defaults.js::findExecutable()` 共用，保持探测顺序一致。
2. `resolveSpawnInvocation(command, args, { env, cwd, platform })`：
   - 非 Windows 原样返回 `{ command, args, windowsVerbatimArguments: false }`；
   - Windows 下按 `PATH`（大小写不敏感）把裸命令解析到实际文件；
   - `.exe` / `.com` 直接启动；
   - `.cmd` / `.bat` 使用 `%ComSpec%`（默认 `cmd.exe`）并带
     `/d /e:on /v:off /s /c "<escaped command line>"`，同时设置
     `windowsVerbatimArguments: true`、`shell: false`、`windowsHide: true`。
3. cmd.exe 参数转义沿用 hardened 规则：
   - 拒绝 CR/LF；
   - 批处理参数整体加双引号，内部 `"` 双写，尾部/引号前反斜杠成对；
   - `%` 替换为 `%%cd:~,%`（需 `/e:on`），阻止 `%VAR%` 展开。
4. `RpcProcess` 与 `spawnAgent` 调用 `resolveSpawnInvocation` 后 spawn，不再直接
   spawn 原始字符串；`spawnAgent` 同时按大小写不敏感写入 `PATH`，保证
   `effectiveCliPath()` 在 Windows 上真正生效。
5. Claude 专用 launcher（`acp-session.js`）改为在运行时调用
   `resolveSpawnInvocation`，因此 Claude 为 `.cmd` shim 时也能通过 cmd.exe 启动。
6. 批处理 shim 的进程树清理：Windows 下 `child.kill()` 只结束直接子进程
   （cmd.exe），会遗留 node / tcodex 子进程。`terminateProcessTree()` 使用系统
   `taskkill /pid <pid> /T /F`（`windowsHide: true`）在 `spawnAgent.close()` 与
   `RpcProcess.fail()` / `close()` 中结束整棵进程树；非 Windows 不调用。
7. `cli-access.js` 使用 `executableName()`（剥离 `.exe/.cmd/.bat`）识别
   `tcodex` / `tclaude` / `claude` 等 CLI 配方，保证登录探测与可用性判断一致。
8. Rust 侧 `agent_updates::find_in_path()` 改为复用
   `backend_probe::which_in()`，在 Windows 上按 `PATHEXT` 解析 `.cmd` / `.bat`，
   同时保留仅搜索绝对 PATH 目录的约束。
9. `agent-session-isolation.js` 增加 `sourceSubdirFor()`：按可执行文件名（去除
   `.exe/.cmd/.bat`）识别 `tcodex` / `tclaude`，隔离时分别从 `~/.tcodex` /
   `~/.tclaude` 共享 config、plugins、skills 等条目；`KODE_*_SOURCE_HOME` 与
   `CODEX_HOME` / `CLAUDE_CONFIG_DIR` 覆盖优先级不变。`applySessionIsolation()`、
    `ensureIsolatedAgentHome()`、`refreshIsolatedAgentHomeIfActive()` 均传入完整
    profile，避免按类型降级丢失可执行文件信息。

## Process boundary

```text
DSH Host (node)
  -> resolveSpawnInvocation(profile.executable, args)
     -> Windows + .cmd/.bat: comspec /d /e:on /v:off /s /c "<escaped>"
     -> otherwise:           resolved executable + args
  -> child_process.spawn(..., { shell: false })
  -> close(): taskkill /T /F on Windows batch shims; direct kill otherwise
```

保持 stdin/stdout/stderr 管道与环境变量清理（`HOST_ONLY_ENV`）不变；不改变 Agent
协议和参数顺序。

## Verification

- `node --test test/windows-command.test.js`（Windows 下真实执行 `.cmd` shim：
  含空格目录、特殊参数、`CodexSession` 握手、进程树回收）。
- 相关 DSH 测试：`agent-defaults`、`managed-agent-process`、`cli-access`、
  `codex-session`、`workbench-import`，以及单独运行的 `acp-session`、
  `native-session-title` 均通过。
- 真实 `.cmd` 端到端验证：裸名 `tcodex` 经 `RpcProcess` 完成 `initialize` +
  `model/list`（20 个模型）；裸名 `tclaude` 经 Claude ACP launcher 完成
  `session/new` 与模型列表（23 个模型）。
- 登录探测：`tcodex.exe` / `tcodex.cmd` / `tclaude.exe` / `tclaude.cmd`
  均返回 `signed-in`。
- `cargo test -p kode-bridge --lib messaging::agent_updates::tests`（含 Windows
  `find_in_path_resolves_windows_cmd_shims`）通过。
- `node --test test/agent-session-isolation.test.js` 通过，覆盖 tcodex/tclaude
  分别从 `~/.tcodex` / `~/.tclaude` 物化共享链接。
- 真实 `~/.tcodex` 物化验证：隔离目录链接 config（过滤 MCP 后的副本）、plugins、
  rules、skills、models_cache.json、installation_id、hooks.json；tcodex
  `skills/list` 恢复为 43 个技能（37 个用户技能、31 个插件技能）。
- 重新打包并部署修复版 `@kode/dsh` 到本机 Kode 安装待后续发布流程完成。
