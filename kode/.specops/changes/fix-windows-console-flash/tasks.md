---
schema_version: 2
id: fix-windows-console-flash
document_class: tasks
status: in_progress
---

# Tasks

- [x] 增加跨平台 `HideConsole` helper，并在 Windows 设置 `CREATE_NO_WINDOW`。
- [x] 为 `kode-memory` 增加不依赖 `kode-core` 的非 PTY command 构造器。
- [x] 迁移 GUI 启动、git、MCP、插件、extension backend/view、SpecOps、SSH、工作台 sidecar 创建点。
- [x] 迁移 bridge 的模型发现、inventory、ACP、SSH、messaging bootstrap 和 extension 创建点。
- [x] 迁移 core 的 Codex helper 探测和 memory git/hook 探测。
- [x] 增加 Windows `GetConsoleWindow()==0` 运行时测试，并保持 stdout/stderr 管道验证。
- [x] 审计剩余 `Command::new`，确认只保留 PTY、Unix-only 和测试路径。
- [x] 运行 macOS GUI/core/bridge/memory 编译和相关测试。
- [x] 在远端 Windows 构建当前分支并以隔离配置启动真实 GUI，程序化观察无 console host。
- [ ] 在远端 Windows 触发 MCP、模型/插件、git、SpecOps、SSH 路径，验证不闪窗。
- [x] 在远端 Windows 运行 PTY 回归测试，确认终端路径未回退。
- [x] 在 Windows 安装版环境完成冷启动人工确认，用户确认不再闪控制台。
- [x] 回归审计 worktree、bot progress、extension auth 等 Kode 非 PTY 后台子进程。
- [x] 在 worktree git helper 以及 progress/auth 上补齐无窗口标志。
- [x] 确认 DSH 不在 Windows TCodex 运行链路内，移除无关的 DSH JavaScript 改动。
- [x] 重新构建 Windows GUI，连续触发 worktree 扫描并确认无新增 console host。
