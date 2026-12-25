---
schema_version: 2
id: fix-dsh-agent-setup
kind: bug
document_class: work_item
work_type: bugfix
title: 修复 DSH 启动 Windows .cmd Agent 与 tcodex/tclaude 独立存储共享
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

# 修复 Windows 下 DSH 启动 npm `.cmd` Agent CLI 失败

## Motivation

Kode 的 DSH 视图从 Kode workbench 导入 `tcodex` 后端配置为 Codex 协议 Agent。
`@tencent/tcodex` 在 Windows 上通过 npm 安装为 `tcodex.cmd` shim；`tclaude`、npm 版
`claude` / `codex` 等 CLI 同理。

DSH 当前的 Windows 支持存在两处缺口：

- `findExecutable()` 只探测 `.exe` / `.com`，找不到 `.cmd` / `.bat`，导致 Agent
  可用性与登录状态探测失败；
- `RpcProcess` / `spawnAgent` 以 `shell: false` 直接 `spawn("tcodex", ...)`。
  Node 在 Windows 上无法执行 `.cmd`（报 `spawn tcodex ENOENT`，直接传
  `tcodex.cmd` 则报 `EINVAL`），发消息、模型探测和会话恢复全部失败。
- `kode-bridge` 的 `agent_updates::find_in_path()` 不按 `PATHEXT` 探测扩展名，
  裸名 `tcodex` / `tclaude` 的版本探测也会失败。
- 独立会话存储按 `type` 从 `~/.codex` / `~/.claude` 共享配置，而 `tcodex` /
  `tclaude` 的实际配置、插件和技能位于 `~/.tcodex` / `~/.tclaude`。开启隔离后
  tcodex 会丢失 `~/.tcodex` 的 plugins/skills（实测技能从 43 个降到 5 个系统技能）。

## Scope

- Windows 下统一解析 `.exe`、`.com`、`.cmd`、`.bat`，与 `findExecutable()` 保持一致。
- 对 `.cmd` / `.bat` 通过 `%ComSpec% /d /e:on /v:off /s /c` 启动，并按 cmd.exe
  规则转义参数，禁止换行注入。
- 覆盖 DSH 本地 Agent 启动路径：Codex/tcodex RPC、ACP Agent、Claude launcher、
  CLI 登录与可用性探测。
- `kode-bridge` 的 CLI 版本探测在 Windows 上复用 `PATHEXT` 解析。
- `tcodex` / `tclaude` 的隔离共享源分别指向 `~/.tcodex` / `~/.tclaude`，同时保留
  `KODE_*_SOURCE_HOME` 与原生环境变量的覆盖优先级。
- Windows 下结束批处理 shim 时清理整个子进程树，避免关闭会话后残留 Agent 子进程；
  启动 cmd.exe 时隐藏控制台窗口。
- macOS / Linux 的命令解析与 spawn 行为保持不变。

## Acceptance criteria

- [x] Windows 上 `tcodex`（npm `.cmd` shim）可被找到并启动 `app-server`，不再报
  `spawn tcodex ENOENT`。
- [x] `.cmd` shim 位于含空格路径、参数含空格 / 引号 / `&` / `%VAR%` 时参数原样传递。
- [x] `RpcProcess`、`spawnAgent`、Claude launcher 走同一解析逻辑，`tclaude`、
  npm 版 `claude` / `codex` 同步受益。
- [x] 关闭由 `.cmd` 启动的会话时子进程树被清理，不残留后台 Agent 进程。
- [x] macOS / Linux 的非 Windows 解析分支保持原样；Windows 相关 DSH 测试通过。
- [x] `kode-bridge` 版本探测可在 Windows 上按 `PATHEXT` 解析裸名 `.cmd` shim。
- [x] 在 Windows 上用真实 `tcodex.cmd` / `tclaude.cmd` 验证 Codex RPC 与 Claude ACP。
- [x] tcodex / tclaude 开启独立会话存储时从各自 CLI home 共享配置、插件和技能。

## Out of scope

- 修改 Kode Rust bridge / PTY 的 `resolve_spawn_command`（已正确处理 `.cmd`）。
- 改变 Agent 协议、模型目录或用户配置 schema。
- 支持 `.ps1` / `.vbs` 等非 cmd.exe 原生可执行脚本。
- 自动安装或登录 Agent CLI。

## Constitution conflicts

无。不触碰 PTY 生命周期、backend 默认参数或无头运行语义。
