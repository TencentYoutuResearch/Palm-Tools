# CODEBUDDY.md

给 AI 协作者(CodeBuddy / Codex / Claude / 任意其它模型)的项目速读。**先读完这一页再动代码**。

> 2026-07 当前方向:`kode` 已从 TUI v0.1 切到 **独立 GUI 应用**。TUI 只保留 P0 bugfix,不要在旧 TUI UI 上加新功能。
>
> - 当前主线:`apps/gui` = xterm.js + Svelte 5,可由 Tauri 2 或 Electron shell 承载
> - 共享核心:`crates/kode-core`
> - 远端/手机协议:`crates/kode-bridge` + `apps/mobile`
> - 共享记忆:`crates/kode-memory`
> - SpecOps 控制台:`apps/specops`
> - 路线图先读 [`.specops/specs/roadmap.md`](./.specops/specs/roadmap.md)

## 这是什么

`kode` 是一个管理本地和远端 AI CLI 会话的 workspace。桌面端用 GUI 管多个 tab,每个 tab 仍是一个独立 PTY + vt100 终端模拟,可跑 `codebuddy` / `claude` / `claude-internal` / `codex` 以及配置里的其它 backend。

类比:tmux 的精神,但专门服务于 AI CLI;GUI 负责多 tab、状态栏、backend 管理、memory 审核、远端桥、SpecOps 入口和移动端配对。

## 硬约束

1. **极致性能**:PTY 字节路径要合并/节流,避免高频 IPC 或无意义重绘。
2. **零渲染问题**:不能丢字符、破坏颜色/光标/alt-screen,不能让子 TUI 黑屏。
3. **桌面兼容性**:macOS + Windows 的 Electron 构建/发布与 Tauri 兼容性检查必须通过;平台专属原生功能按系统支持范围实现。
4. **文件可维护性**:单个源码/文档文件尽量保持 2000 行以内;逼近上限时按职责拆分。

## 分支集成与验证流程（`feat → dev → main`）

- `github/dev` 是固定的集成验证分支。从最新 `github/main` 开 `feat/*`、`fix/*` 或 `kode/*` 工作分支，一个方向一个 PR，使用 `gh pr create --base dev`。本地检查通过后用 `gh pr merge --squash` 合入 dev。保留 `pr-checks.yml` 轻量门禁，无需等待重型 CI。
- 带 `do-not-merge` 或 `hold` 标签，或标题含 `[DO NOT MERGE]` 的 PR 必须隔离。#280 属于隔离范围，不进入 dev。#282 已关闭并入 #280。PR 目标为 main 时，只接受本仓库的 `dev` 与 `hotfix/*`。
- 出包前刷新 `github/dev`，记录 `DEV_SHA=$(git rev-parse github/dev)`，从该提交的 detached worktree 出包。只有用户明确确认该包验证 OK，才把精确的 `DEV_SHA` 用 `--ff-only` 晋升 main。晋升前刷新 main 和 dev，检查 `github/main` 是 `DEV_SHA` 的祖先且 `DEV_SHA` 在 dev 历史上。若主线已分叉，先把最新 main 合入 dev 并重新锁定、出包和验收。
- 如果晋升必须走 PR，锁住晋升 PR 的源提交，确认 PR 内容就是已验证的 `DEV_SHA`，使用 `--merge`，合并后立即把 dev fast-forward 到晋升后的 main。期间暂停其他 dev 合入。禁止对 dev → main 使用 squash、rebase 或 cherry-pick，避免相同内容生成不同历史。验证 FAIL 时，在 dev 上用 `git revert` 前进式回退，禁止 `reset --hard` 与强推，main 保持原位。
- `ci.yml` 的 push 构建、00:00 dailybuild、GitHub 连接器 watch 和企微「kode发布姬」仍以 main 为准。`v*` tag 的目标提交必须已在 main 历史上，发布继续调用 `ci.yml` verify。分支与隔离护栏由 CI 和操作检查提供。

### 开发派单模板

> 从最新 `github/main` 开工作分支，一个方向一个 PR，`base=dev`。PR 标题和正文用英文，带 `## Local validation`，记录 base_sha、命令和通过/失败/跳过数。用 `node kode/scripts/verify.mjs --base github/dev` 和任务所需检查自测。通过后 squash merge 到 dev，无需等待重型 CI。不要动 main 或 #280。

### 打包与晋升派单模板

> 刷新并锁定 `DEV_SHA=$(git rev-parse github/dev)`，在该 SHA 的 detached worktree 出包。打包进程脱离会话并确认 PPID 为 1。交付时逐项记录 ① 源 SHA 与构建指纹 ② 构建退出码 ③ 产物存在且非空 ④ 产物校验和 ⑤ 包内版本与架构 ⑥ 隔离环境启动及本次变更的冒烟验证 ⑦ 用户对该产物的验收结论。FAIL 在 dev 上用 revert 回退。PASS 且用户针对该 SHA 明确放行后，才按上述规则用 ff-only 晋升精确 DEV_SHA。Release Note 用英文。

## 当前结构

```text
kode/
├── crates/
│   ├── kode-core/       PTY、Session、Config、cost、model alias、CoreEvent
│   ├── kode-engine/     与桌面 shell 无关的服务、扩展宿主、本地 desktop RPC
│   ├── kode-protocol/   kode.json/v1 唯一协议源码:L1 信封/握手/control、L2 状态机/游标、Schema 基线守卫
│   ├── kode-bridge/     纯 axum HTTP/WS bridge、协议路由、语义事件解析、headless bridge bin
│   ├── kode-sync-server/中心化 session 镜像、一次性绑定、在线命令路由
│   ├── kode-relay/      多账号内存中继:账号 token 鉴权、按租户隔离、手机在看才同步
│   ├── kode-relay-protocol/ 桌面 agent ↔ 中心的共享帧类型
│   ├── kode-memory/     shared memory store、MCP server、CLI、hooks、git sync
│   └── kode-tui/        legacy TUI,已冻结,只修 P0
├── apps/
│   ├── gui/             共用 Svelte 5/xterm.js 前端 + Tauri 原生适配层
│   ├── shell-electron/  Electron 原生适配层(Chromium / WebContentsView)
│   ├── mobile/          Flutter 手机/桌面伴侣
│   └── specops/         TypeScript/Bun SpecOps sidecar + Web console
├── packages/
│   └── extension-sdk/   @kode/extension-sdk:hello()/schema()/events() 的 TS 消费端契约
├── docs/                DESIGN、UX contract、smoke 脚本等文档
├── deploy/              remote memory bridge 构建/部署脚本
└── .specops/specs/      roadmap、协议、memory、SpecOps 规范
```

Cargo workspace 只包含 Rust crate 和 `apps/gui/src-tauri`。Electron shell 通过 `kode desktop-engine` 连接同一 Rust engine；[架构和运行方式](docs/arch/desktop-shell.md)。`apps/mobile`、`apps/specops` 是独立 Flutter / pnpm 项目。

## JSON 协议栈规范(`kode.json/v1`)

唯一权威:[`.specops/specs/json-protocol-stack.md`](./.specops/specs/json-protocol-stack.md) + `crates/kode-protocol`;已发布 Schema 基线 `crates/kode-protocol/schema/released.schema.json`。所有 L3 业务端点(`remote-protocol.md` / `cloud-sync-protocol.md` / `account-relay-protocol.md`)只描述自己的业务与鉴权模型,L1/L2 公共契约一律以协议栈 spec 为准。**四条硬规则**:

1. **只增不破、单一源码**:新增/变更任何 JSON 实时流、握手、控制帧、领域状态枚举必须定义在 `crates/kode-protocol` 并纳入 `ProtocolCatalog`(新增字段只能可选/`#[serde(default)]`),`cargo test -p kode-protocol` 的 `current_schema_is_backwards_compatible_with_released_baseline` 必须通过;禁止在业务 crate 私造信封、私抄 `CloudEnvelope`/`AgentEnvelope` 或手拼 `connection.hello`(统一用 `ProtocolHello` builder 与 `into_value_with`/`merge_hello_into_value`,控制帧用 `STREAM_*_EVENT`/`CONNECTION_HELLO_EVENT` 常量)。
2. **不许静默丢帧**:所有 `tokio::sync::broadcast` / SSE 订阅点严禁 `RecvError::Lagged(_) => continue`;必须走 `kode_protocol::StreamTracker` + `stream.missed`(`MissedPayload`,带 `snapshot_seq` 与可用快照)+ 周期 `stream.heartbeat`(`HeartbeatPayload`),消费端按 `snapshot_floor` 丢弃过期帧。代码级守卫见 `crates/kode-protocol/tests/protocol_guardrails.rs`。
3. **消费端序号优先**:GUI / Mobile / DSH / Extension 必须优先用 `after_seq` + `StreamTracker` 做水位与历史补拉;不得新增仅靠毫秒 `from` 或忽略 `seq` 的新路径。旧 host 降级分支必须带 `legacy_fallback = "..."` 的轻量 `tracing` 观测标记,便于观测清零后退役。
4. **豁免边界**:仅 PTY 二进制热路径(`pty_bytes` / `shell.pty_bytes`,不消耗语义 `seq`、不进 JSON 协议栈)与第三方外部协议适配层(企业微信 AI Bot 官方长连接、MCP JSON-RPC 2.0 over stdio 等,外部 wire 不变)豁免;豁免仅限外部边界,进入/离开 `kode-bridge` 的内部协议面仍按上述规则。

## 关键模块

- `crates/kode-core/src/config.rs`:数据驱动 backend 默认配置。新增内置 backend 先看这里。
- `crates/kode-core/src/session/`:PTY session 内核、状态机、jsonl tail。
- `crates/kode-core/src/pty/`:portable-pty spawn/read/kill。
- `crates/kode-bridge/src/lib.rs`:headless HTTP/WS bridge 的共享 router/context。
- `crates/kode-bridge/src/semantic.rs`:codebuddy/claude jsonl → message/tool_use/ask/plan 等语义事件。Codex 语义解析目前仍是空实现。
- `apps/gui/src-tauri/src/lib.rs`:Tauri 原生窗口、命令转发和 engine 初始化。
- `crates/kode-engine/src/state.rs`:GUI AppState、CoreEvent 路由、PTY 字节 coalesce、transport 注册。
- `crates/kode-engine/src/transport/`:local/remote session transport。
- `crates/kode-engine/src/backend_admin.rs`:Manage backends 写盘,用 `toml_edit` 保留用户注释。
- `crates/kode-engine/src/memory*.rs`:GUI memory 审核/搜索/MCP setup。
- `apps/gui/src/lib/`:Svelte 组件和 IPC glue(`host_bridge.ts` 是唯一 shell 抽象)。
- `docs/DESIGN.md` / `docs/UX-CONTRACT.md`:GUI 视觉意图与行为契约。
- [docs/arch/mobile-emulator-tunnel.md](./docs/arch/mobile-emulator-tunnel.md):Android 模拟器经
  `adb reverse` 直连本机 Kode workbench bridge 的配对流程，避免 IOA/WOA 拦截域名访问。

## Backend 规则

- Backend 是数据驱动的。默认值在 `crates/kode-core/src/config.rs::Config::default()`,用户可在 `~/.config/kode/config.toml` 的 `[backends.<key>]` 增删改。
- 内置默认包含 `codebuddy`、`claude-internal`、`claude`、`codex` 以及一批常见 AI CLI 预设。
- `mcp_setup` 描述怎么把 memory MCP 接进 backend: `codebuddy` / `claude` / `codex` / `json-merge`。
- 不要把硬编码 backend 名塞进 `memory_mcp` 或其它业务逻辑;能从 config 读就从 config 读。
- GUI 的 BackendChooser 使用启动时的冷快照。Manage backends 写盘后会 emit refresh,但新 backend 要重启 GUI 才能完整参与 spawn 选择。
- `backend_admin::KNOWN_CANDIDATES` 只负责 PATH 自动探测候选;新增候选要改数组并发版。
- Settings → Backends 列表 = 已配置 backend ∪ `KNOWN_CANDIDATES`,全部展示;打开开关时已装的走 `backend_configure`,未装的确认后走 `backend_install`。Add 选择器同样走 `backend_install.rs`:先探测,已装一键启用 + 接 memory MCP;未装则在 GUI 确认后按平台配方安装再配置。配方按 `unix_recipes` (macOS/Linux,登录 shell) / `windows_recipes` (PowerShell) 分开维护,只写官方安装方式;没有官方方式的 key(如 claude-internal / tcodex / tclaude)留空,UI 提示手动安装。
- `codebuddy`、`claude`、`codex` 默认 args 不能加 positional。positional 很可能被 CLI 当作初始 prompt 发给 LLM;相关回归测试已覆盖。
- Codex 权限映射不同:没有 codebuddy/claude 的 `--permission-mode`;spawn 层会把 bypass 映射成 `--ask-for-approval never --sandbox danger-full-access`。

## Metadata / Jsonl

状态栏的 model / title / tokens 不靠解析 PTY 输出,靠 CLI 自己的 jsonl / rollout 文件:

- codebuddy:`~/.codebuddy/projects/<slug>/<session-id>.jsonl`
- claude / claude-internal:`~/.claude/projects/<slug>/<session-id>.jsonl`
- tclaude:`~/.tclaude/projects/<slug>/<session-id>.jsonl`（与 Claude 独立）
- codex:`~/.codex/sessions/**/rollout-*.jsonl`
- kimi:`$KIMI_CODE_HOME`(默认 `~/.kimi-code`)`/sessions/<ws>/<session-id>/state.json`(title)+ `agents/main/wire.jsonl`(model / `usage.record` 用量 / `token_counting.*` 上下文),见 `session/kimi_tail.rs`

Codex 的会话展示名优先读取 `~/.codex/state_5.sqlite` 中对应 `threads.name`，并在运行时同步改名；rollout 首条有效 user prompt 只作为兜底。Cursor 优先 `~/.cursor/chats/**/meta.json` 的 title，未生成时从 agent transcript 取首条有效 prompt。

Token 用量历史由 `crates/kode-bridge/src/usage_ledger.rs` 记进按年分档的账本(近 30 天按小时、更早按天，幂等水位，不重复计):存储策略、水位、归并与空间实测见 [docs/arch/usage-ledger.md](./docs/arch/usage-ledger.md)。Codex 会把闲置 rollout 压成 `.jsonl.zst`,用量扫描流式解压读取;rollout 已不存在的线程回退读 `state_5.sqlite` 的 `threads.tokens_used`。

`crates/kode-core/src/session/jsonl_tail.rs` 负责:

- codebuddy/claude:已知 session id 时直接 tail;resume 时可全局扫描回退。
- codex:CLI 不支持外部指定 `--session-id`,启动后按 cwd + mtime 认领最新 rollout,或按 session uuid 查找。
- title:用户手动改名后 `title_pinned=true`,不要被 AI title 覆盖。
- semantic bridge:目前 `kode-bridge::semantic` 只把 codebuddy/claude 解析成 message/tool_use/ask/plan,Codex 还没接。

## Memory 规则

- 共享 memory root 默认 `~/.kode-memory`,可用 `KODE_MEMORY_ROOT` 覆盖。
- 模型侧通过 MCP server:`kode-memory-mcp`;GUI/CLI 也读同一套 SQLite + markdown fact 文件。
- memory 是“提议 + 审核”模型。agent 应 `memory_propose`,由用户/GUI review 后才正式进入可检索池。
- 不要重新引入直接写入 fact 的捷径;`memory_write` 这类接口违反审核模型。
- 改 memory 相关代码前先看 [`.specops/specs/memory-design.md`](./.specops/specs/memory-design.md) 和 [`.specops/specs/memory-git-sync.md`](./.specops/specs/memory-git-sync.md)。
- 在 kode 内工作时,改模块前先搜 MCP memory:模块名、错误文本、设计关键词都要搜一次。

## TUI 冻结边界

`crates/kode-tui` 是 v0.1 legacy fallback:

- 可以修 P0:崩溃、子进程僵死、数据丢失、看不到输出。
- 不加新 UI/UX 功能,不继续演进 ratatui 布局。
- 外层 kode TUI 绝不能 `EnterAlternateScreen`,子进程自己会用 alt-screen。
- `PtyHost::kill` 必须用 `clone_killer()` 的独立 kill 句柄,不要回到 `Arc<Mutex<Child>>` wait/kill 共用的死锁设计。
- vt100 resize 用 `screen_mut().set_size(rows, cols)`,不是不存在的 `parser.set_size`。
- `Ctrl-b Ctrl-b` 要能向子进程发送真实 Ctrl-b。

## GUI 性能约束

- PTY 高频字节不要用 Tauri `emit`;当前设计是前端订阅 IPC `Channel`,后端约 8ms coalesce 一次发送。
- `CoreEvent::PtyBytes` 走高频 byte channel;`PtyExited` / `JsonlMeta` 等低频事件才 emit / bus。
- xterm.js 每个已打开的 tab 保留一个实例和 scrollback,不可因隐藏而卸载。后台 tab 的 PTY 字节按原顺序暂存;达到 256 KiB 上限批量 feed,切回时先追平再处理新字节,避免后台每个 8ms 包都唤醒 xterm。高输出后台会持续按上限批量追平,不能丢字符或无限积压。
- macOS `.app` 启动时 PATH 会很小,`apps/gui/src-tauri/src/lib.rs` 已用 `fix_path_env::fix()` 修正。不要移到 Builder 之后。
- macOS 终端类体验需要关闭 `ApplePressAndHoldEnabled`,否则长按不 repeat、快打会吞字符。

## 远端 / 手机协议

- 协议文档:[`.specops/specs/remote-protocol.md`](./.specops/specs/remote-protocol.md)
- 手机中心同步协议:[`.specops/specs/cloud-sync-protocol.md`](./.specops/specs/cloud-sync-protocol.md)
- 多账号中继协议:[`.specops/specs/account-relay-protocol.md`](./.specops/specs/account-relay-protocol.md)。租户只能由 token 的 `sub` 决定;新增设备路由必须加入跨租户测试。
- `crates/kode-bridge` 是可独立运行的 headless bridge,默认端口 `47870`。
- GUI 内也启动同协议 bridge,共享 sessions/bus/token。
- `apps/mobile` 通过中心服务看 session、历史、输入、状态,不再发现 LAN bridge 或读取桌面永久 token。
- `crates/kode-engine/src/cloud_sync.rs` 只建立出站 WSS;未扫码绑定时中心服务不接受 session 上传。
- Phase 11 已有 remote endpoint / SSH tunnel / remote workspace 支持;优先走 `crates/kode-engine/src/transport/remote.rs` 和 `endpoints.rs`。

## SpecOps

- 入口:`apps/specops`
- GUI 通过 `crates/kode-engine/src/specops.rs` 管理 sidecar。
- 相关规范在 `.specops/specs/specops-*.md`。
- SpecOps Run 的隔离原则:在平台缓存目录独立 git worktree 执行,绑定 immutable base commit,不要直接污染用户主工作区。

## 常用命令

优先用根目录 `./run.sh`。它会自动回到仓库根目录执行,并统一处理 Node 版本、pnpm 依赖、SpecOps sidecar 构建、Electron/Tauri resource、macOS 签名降级等细节。直接手敲 `cargo` / `pnpm tauri` 只适合排查脚本本身。

```bash
# 查看脚本支持的全部入口
./run.sh help

# GUI 调试:启动 vite + tauri dev。cwd 默认是调用 run.sh 时的目录。
./run.sh dev
./run.sh dev /path/to/project
KODE_CWD=/path/to/project ./run.sh dev

# 只重打前端 dist;已运行 .app 需要 quit + 重启或 ./run.sh open
./run.sh fe

# 默认 Electron release .app + DMG/ZIP，无 Developer ID 时 ad-hoc 签名。
./run.sh app
# 快速本地测试或显式 Tauri 打包
KODE_ELECTRON_PACKAGE_PROFILE=dev ./run.sh electron-package
./run.sh tauri-app

# 打开已打好的 bundle,会先 kill 旧实例
./run.sh open

# Rust 全量测试。PTY 相关测试必须单线程。
./run.sh test

# 全套检查: cargo check + svelte-check + cargo test
./run.sh check

# Rust build / fmt / clippy
./run.sh build
./run.sh build-release
./run.sh fmt
./run.sh clippy

# 单独跑核心 crate
cargo test -p kode-core -- --test-threads=1
cargo test -p kode-bridge -- --test-threads=1
cargo test -p kode-memory -- --test-threads=1
cargo test -p kode-tui -- --test-threads=1

# Legacy TUI fallback
./run.sh tui
./run.sh install-tui

# SpecOps
cd apps/specops
pnpm install
pnpm test
pnpm build

# Mobile
cd apps/mobile
flutter analyze
flutter test
```

打包注意事项:

- `./run.sh app` 默认 Electron，产物位于 `target/electron-app/Kode-darwin-{arm64,x64}/Kode.app` 和 `target/electron-release/`；`./run.sh tauri-app` 保留原 Tauri 打包入口。Windows 默认 `./run-windows.ps1` 为 Electron，`-Command tauri-package` 明确选择 Tauri。
- 自助 SSH 云同步与远端桥接部署仍复用 `deploy/resources/kode-remote-memory-bridge-linux-musl.tar.gz`（内含统一 `bin/kode`）；`./run.sh app` 和正式 Release 包含该资源。缺少资源时 GUI 仍可连接已有服务，但不能执行自动部署；快速 `electron-package` 可只打本地 App。
- 远端 CI 的桌面安装产物全部由 Electron 出包，Release 支持 macOS arm64/x64 与 Windows x64。Tauri 仅保留本地可切换构建和 macOS/Windows 兼容性检查。
- macOS Release 在配置 Developer ID 和完整 notarization credentials 时签名、公证，否则明确生成 ad-hoc 本地使用包。macOS 应用内更新走 Squirrel.Mac `electron-mac-<arch>.json`；Windows NSIS 安装包走 `electron-updater` 的 `electron-win-x64.yml`，详见 [desktop-shell.md](docs/arch/desktop-shell.md) 与 [windows-installer-updates.md](docs/arch/windows-installer-updates.md)。新 Release 不发布 Tauri 的 `latest.json` 或签名更新包。
- 显式 `./run.sh tauri-app` 优先使用 `TAURI_SIGNING_PRIVATE_KEY`，未设置时读取 `.tauri/kode-updater.key`；加密私钥还需 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。该签名路径仅用于 Tauri，不是 Electron Release 的前置条件。
- 推送 `v*` tag 时，Release workflow 统一更新 Cargo、GUI、Tauri、Electron package 与 lockfile 版本。详细说明见 [desktop-shell.md](docs/arch/desktop-shell.md)。
- `./run.sh dev` 会先构建 `apps/specops` 开发产物,确保 GUI 内嵌 SpecOps sidecar 可用。

## 修改前检查

1. 先看工作区是否已有用户改动:`git status --short`。不要回滚不是你改的东西。
2. 改模块前读对应文件顶部 `//!` / 注释;这个项目把很多“为什么”写在那里。
3. 改默认配置、启动参数、backend 行为必须加回归测试。
4. 改 GUI 交互要跑 `pnpm check`,有条件就用真实 GUI 目视验证。
5. 改 bridge / remote / mobile 协议先以 [`.specops/specs/json-protocol-stack.md`](./.specops/specs/json-protocol-stack.md) 为 L1/L2 唯一权威(信封、`ProtocolHello`、`StreamTracker`、`after_seq`、Schema 兼容),L3 业务端点再对照各自 spec(`remote-protocol.md` / `cloud-sync-protocol.md` / `account-relay-protocol.md`),并补 REST/WS 测试与 `cargo test -p kode-protocol` 守卫。
6. 改 memory 要保持 append-only + review queue 模型,不要绕过审核。
7. SSH/网络测试 fixture 只用 `example.com` / `.example` 保留域名、RFC 5737 测试网段和虚构用户/路径;不要把个人主机名、内网域名、真实 IP 或本机用户目录带入测试。

## 不要做的事

- 不要在 `crates/kode-tui/src/ui/` 上加新功能。
- 不要给旧 TUI 外层加 `EnterAlternateScreen`。
- 不要给内置 AI CLI 默认 args 加 positional。
- 不要把 backend 行为重新写死成 `if key == "codebuddy"` 这类分支;优先走 config / `McpSetupSpec` / `Backend` 枚举。
- 不要用普通 `tracing::info!` 往 stderr 打会污染 PTY 的日志路径;需要日志时确认 GUI/TUI 的日志策略。
- 不要让 PTY 字节逐字节穿 Tauri emit。
- 不要在业务 crate 私造 JSON 信封/控制帧字面量或手拼 `connection.hello`;统一走 `crates/kode-protocol`(见「JSON 协议栈规范」)。
- 不要写 `RecvError::Lagged(_) => continue` 或新增仅靠 `from` 毫秒游标、忽略 `seq` 的消费端路径。

## 同步说明

`AGENTS.md` 和 `CLAUDE.md` 都是指向本文件的相对软链。只维护 `CODEBUDDY.md` 这一份内容,避免多个 agent 入口漂移。
