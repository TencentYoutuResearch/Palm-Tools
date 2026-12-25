---
schema_version: 2
id: fix-dsh-agent-setup
document_class: tasks
status: in_progress
---

# Tasks

- [x] 新增 `src/spawn-command.js`：Windows `.cmd`/`.bat` 解析、cmd.exe 转义、进程树清理。
- [x] `findExecutable()` 在 Windows 上探测 `.exe` / `.com` / `.cmd` / `.bat`。
- [x] `spawnAgent` 与 `RpcProcess` 接入统一 spawn 解析并隐藏 cmd.exe 窗口。
- [x] Claude launcher 与 CLI 登录探测兼容 `.cmd` / `.bat`。
- [x] `kode-bridge` 的 `agent_updates::find_in_path()` 在 Windows 上按 `PATHEXT`
  解析 `.cmd` / `.bat`，修复裸名 Agent 版本探测。
- [x] tcodex / tclaude 会话隔离分别从 `~/.tcodex` / `~/.tclaude` 共享配置、插件和
  技能，并保留环境变量覆盖优先级。
- [x] 增加 Windows 真实 `.cmd` 启动、参数保真、CodexSession 握手和进程树回收测试。
- [x] 运行相关 DSH 测试（`windows-command`、`agent-defaults`、`managed-agent-process`、
  `codex-session`、`cli-access`、`workbench-import`；`acp-session`、
  `agent-session-isolation`、`native-session-title` 单独运行通过）。
- [x] 运行 `cargo test -p kode-bridge --lib messaging::agent_updates::tests`。
- [x] 用真实裸名 `tcodex` / `tclaude`（解析到 `.cmd` shim）验证 Codex RPC 与
  Claude ACP 会话和模型发现。
- [x] 修复本机 `~/.kode/codex-home` 的共享链接并验证 tcodex `skills/list` 恢复
  用户插件和技能。
- [ ] 重新打包并部署修复版 `@kode/dsh` 到本机 Kode 安装（当前运行版本使用原生
  `.exe` 路径作为临时配置）。
