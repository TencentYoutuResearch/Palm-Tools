---
schema_version: 2
id: orchestration/unified-bot
kind: spec
document_class: normative
spec_type: architecture
title: Unified Bot Orchestration (kode.json/v1 × node_directory)
status: active
verifies:
  - rust
  - specops
  - flutter
paths:
  - crates/kode-protocol/src
  - crates/kode-bridge/src/node_directory.rs
  - crates/kode-bridge/src/remote_devices.rs
  - crates/kode-bridge/src/worker_inventory.rs
  - crates/kode-bridge/src/backend_caps.rs
  - crates/kode-bridge/src/messaging
  - crates/kode-bridge/src/messaging/ext
  - apps/mobile/lib
  - apps/gui/src-tauri/src
  - integrations/dsh/src
---

# 伙伴（Bot）统一调度管理：`kode.json/v1` × `node_directory`

> 目标：以**伙伴为总控大脑**、以 `kode.json/v1` + `node_directory` 为**统一调度底座**，把跨端（GUI / Mobile / DSH / Extension）、跨设备（local / direct / ssh / cloud 节点）、跨 Backend CLI（claude / tclaude / codebuddy / codex / tcodex / cursor / kimi / opencode / ACP）的会话、任务、审批与追踪收敛成一条链路。
> 上位权威：[`json-protocol-stack.md`](./json-protocol-stack.md)（L1 信封/握手/control、L2 状态机/游标、Schema 只增不破）；本文只定义 L3 编排域的业务契约。

## 1. 不变量（与 `CODEBUDDY.md` 四条硬规则一致）

1. **只增不破**：所有新增契约类型定义在 `crates/kode-protocol` 并纳入 `ProtocolCatalog`；新增字段一律 `Option<T>` 或 `#[serde(default)]`。`schema/released.schema.json` 基线不改，`current_schema_is_backwards_compatible_with_released_baseline` 与 `tests/protocol_guardrails.rs` 常绿。
2. **不许静默丢帧**：新增任何 `broadcast` / SSE 订阅点必须 `StreamTracker` + `stream.missed`(`MissedPayload`) + `stream.heartbeat`(`HeartbeatPayload`)，控制帧只用 `STREAM_*_EVENT` / `CONNECTION_HELLO_EVENT` 常量；禁止 `RecvError::Lagged(_) => continue`。
3. **消费端序号优先**：远端增量拉取统一 `after_seq` + 游标；旧 host 降级分支带 `legacy_fallback = "..."` 轻量观测标记。
4. **文件可维护性**：单文件尽量 ≤ 2000 行，新职责按模块拆分（`remote_watch.rs` / `scheduler.rs` / `policy.rs` / `backend_caps.rs`）。
5. **零迁移**：Bot 文档、任务 payload、SQLite 表结构只增可选键；旧数据缺键按默认值解析。
6. **权限不升维**：分级策略只能收紧，`permission_ceiling` 永不超过 Bot 全局上限与调用方上限。

## 2. 分层架构

```text
                       ┌──────────────────────────────┐
                       │  伙伴 Bot（总控大脑）          │
                       │  tools / watches / attention  │
                       └───────────────┬──────────────┘
                                       │ kode_dispatch_task / kode_handoff / kode_node_*
   L3 编排域 ┌────────────────────────┴────────────────────────────────────┐
             │ policy.rs（设备×仓库×动作门控） → scheduler.rs（约束选路/DAG/排队）│
             │ tasks.rs（任务板 + trace_id） → remote_watch.rs（远端闭环）      │
             └────────────────────────┬────────────────────────────────────┘
   L2/L1     │ kode_protocol: BackendCapabilities / DispatchConstraints /       │
             │ TaskDispatchState / DevicePolicyRule / TraceMeta / CursorState   │
             └────────────────────────┬────────────────────────────────────┘
   节点底座   │ node_directory.rs: inventory / workspaces / backends / sessions  │
             │ transport = local | direct | ssh | cloud（远端统一代理 + 降级）   │
             └────────────────────────┬────────────────────────────────────┘
   消费端     │ Mobile（任务板/审批/seen） · GUI（seen/noted） · DSH（noted）    │
             └──────────────────────────────────────────────────────────────┘
```

## 3. P0 — 协议契约增量 + 双轨合拢 + 跨端三游标 + 伙伴远端闭环

### 3.1 `crates/kode-protocol` 增量契约

| 类型 | 定义域 | 要点 |
|---|---|---|
| `BackendCapabilities` | `state.rs` | 10 个 `bool` 能力位：`structured_acp`, `headless`, `ask_user_question`, `plan_approval`, `model_switch`, `permission_switch`, `resume`, `worktree`, `semantic_stream`, `control_mode`；全部 `#[serde(default)]` |
| `TaskSessionTarget` | `state.rs` | `{ node_id: Option<String>, runtime, session_id }` |
| `DispatchConstraints` | `state.rs` | `{ preferred_node, os, arch, backend, requires_adb, workspace, max_load_1m }` 全可选 |
| `TaskDispatchState` | `state.rs` | `Immediate / Queued / Dispatched / Blocked` + `ALL` / `as_str` / `from_str` |
| `DevicePolicyRule` | `state.rs` | `{ node_pattern, workspace_pattern, permission_ceiling, require_approval_ops, step_up }` |
| `TraceMeta` | `state.rs` | `{ trace_id, task_id, parent_task_id }` |

`ProtocolCatalog` 增量为**可选 definitions**（不影响已有 definitions 的 required / type / enum），`lib.rs` 统一 `pub use`。

### 3.2 `node_directory` 统一端点

| 端点 | 本机 | 远端 |
|---|---|---|
| `GET /api/v1/nodes/:node/inventory` | `worker_inventory::collect` | 按传输路径透传，失败按可用字段降级 |
| `GET /api/v1/nodes/:node/workspaces` | 注册 workspaces | 代理获取 |
| `GET /api/v1/nodes/:node/backends` | `backend_caps` 能力矩阵 | 代理 + 本机能力兜底 |

内部调用函数：`get_node_inventory`、`list_node_workspaces`、`answer_node_session`、`plan_response_node_session`、`set_node_session_mode`、`set_node_session_model`、`read_node_session_history`（`after_seq`）。
`remote_devices::Request::History` 增量 `after_seq: Option<u64>`，透传到 `/api/v1/sessions/:id/history`；旧调用不传则完全兼容。

### 3.3 三游标跨端接入

- Mobile：`getSessionCursor` / `advanceSessionCursor`；打开 `session_detail_screen` 或消费新消息时静默推进 `seen`（旧服务端 404 静默容错）；`providers` 维护未读态。
- GUI / DSH：统一 `getSessionCursor` / `advanceSessionCursor` 封装，GUI 切 tab 推 `seen`，Agent 推 `noted`。
- 三游标服务端语义遵循 `json-protocol-stack.md` §3.4：`news / seen / noted` 单调、`unread = news - seen`、`retention_floor = min(seen, noted)`。

### 3.4 伙伴远端闭环

- `SessionRef` 增 `node_id: Option<String>`，落 `task.payload["session_node_id"]`。
- `ext/remote_watch.rs`：后台 tick 对 `in_progress` / `waiting` 且带 `session_node_id` 的任务增量拉远端状态 + `after_seq` 历史（游标在 `payload["remote_cursor_seq"]`）；识别 `ask_user_question` / `plan_proposed` / `session.turn_finished` / `exited`，复用统一文案更新任务状态并 `attention::post_to_main` 唤醒伙伴。
- 新工具：`kode_node_inventory`（`node_id?` 空则并发汇总在线节点）、`kode_node_workspaces`、`kode_node_session_respond`（`kind: answer|plan_response`）、`kode_node_session_control`（`op: mode|model`）。
- `kode_sessions_create` 传 `node_id` 时：`task_id` 自动绑定远端会话 + 写 `session_node_id` / `trace_id`；`workspace` 名称/ID 通过 `list_node_workspaces` 解析远端绝对 `cwd`。
- `bot_prompt` 与工具 schema 同步说明。

## 4. P1 — 能力矩阵 + 声明式调度 / 离线排队 / DAG + Mobile 任务板

### 4.1 Backend 能力矩阵

`backend_caps.rs` 基于 `BackendCapabilities` 为内置与 ACP 配置后端提供精确能力；`/api/v1/nodes/:node/backends` 与 `worker_inventory` 增量暴露，保持旧字段不变。

### 4.2 声明式调度器（`ext/scheduler.rs`）

- **选路打分**：`DispatchConstraints` × 节点在线状态 × `inventory`（load/资源/ADB）× `backends` 能力 × `quota_usage` × 单节点活跃任务并发数；决策理由写 `payload["dispatch"]["decision"]`。
- **离线排队 / 上线认领**：`queue_if_offline = true` 且无满足约束的在线节点或并发满载时，任务 `status = planned` + `payload["dispatch"] = { state: "queued", constraints, request, attempts, next_retry_at }`；`watches` 循环检测节点上线/负载释放，自动拉起会话、绑定 `SessionRef`、切 `in_progress` 并汇报。
- **DAG `depends_on`**：`tasks.rs` 与 `bot_plan_propose` 步骤增量可选 `depends_on: Vec<String>`（存 `payload["depends_on"]`，校验环）；前置未全 `done` → `dispatch.state = "blocked"`，全完成自动解除阻塞并触发排队派单或唤醒伙伴；任一 `cancelled` 记录阻塞原因并通知。
- 工具 `kode_dispatch_task` 串联约束选路 → DAG → 离线排队 → 幂等建会话 → 任务板绑定。

### 4.3 Mobile 伙伴任务板

`api_client.dart` 读 `/api/v1/workbench/watches` 或 `/api/v1/workbench/tasks`，审批走 `POST /api/v1/workbench/tasks`（`approve` / `reject`）；`providers` 订阅 `bot.board.updated` 增量刷新；新增 `bot_tasks_screen.dart`（状态、待审批 Plan/Outbound 详情、一键批准/拒绝）+ widget/provider 单测。

## 5. P2 — 跨设备接力 + 分级安全 + 全链路追踪

### 5.1 结构化接力

`handoff::Request` 增可选 `source_node_id` / `target_node_id` / `target_backend` / `target_cwd` / `include_git_context` / `task_id` / `trace_id`，本机 `gui <-> dsh` 旧调用零变化。`include_git_context` 采集有界 Git 上下文（branch、HEAD、dirty、`git diff --stat`、截断 patch 摘要，严格字节上限）；经 `node_directory` 在目标节点创建目标 Backend 会话并注入 `<handoff_context>`；返回新会话标识、传输方式、`trace_id`，可选更新任务板。伙伴工具 `kode_handoff`。

### 5.2 分级权限策略（`ext/policy.rs`）

`Bot` 增 `#[serde(default, skip_serializing_if = "Vec::is_empty")] policies: Vec<DevicePolicyRule>`。在 `kode_sessions_create` / `kode_dispatch_task` / `kode_node_session_send` / `kode_node_session_control` / `kode_handoff` 前按 `(node_id, workspace/cwd, op, requested_permission)` 评估；命中 `require_approval_ops` 自动创建 `kind = plan`、`status = needs_user` 审批单（`payload["pending_action"]` + 可选 `step_up`，如 `palmx`），桌面 / Mobile / 企微同步可见；`tasks::review` 通过后安全放行或回推伙伴执行。附完整单测。

### 5.3 `trace_id` 全景

`tasks.rs` 创建任务生成/继承 `trace_id`（`payload["trace_id"]`），贯穿 `kode_sessions_create`、`kode_dispatch_task`、`kode_handoff` 与 `ext/progress.rs::kode_progress_snapshot`（任务链路、目标节点、传输方式、调度状态、Backend、耗时）。

## 6. 验收矩阵

| 层 | 命令 |
|---|---|
| 协议 + relay | `env -u KODE_GUI_RUNTIME cargo test --manifest-path kode/Cargo.toml -p kode-protocol -p kode-relay-protocol -p kode-relay -p kode-sync-server` |
| Bridge | `env -u KODE_GUI_RUNTIME cargo test --manifest-path kode/Cargo.toml -p kode-bridge -- --test-threads=1` |
| GUI | `env -u KODE_GUI_RUNTIME cargo test --manifest-path kode/apps/gui/src-tauri/Cargo.toml -- --skip is_configured_for_spec_claude_uses_effective_user_config` |
| Mobile | `cd kode/apps/mobile && flutter test` |
| DSH | `cd kode/integrations/dsh && node --test test/shared-session-api.test.js test/shared-conversation-seq.test.js test/bots-api.test.js test/bot-tools.test.js` |
| 卫生 | `git diff --check`；禁 `cargo fmt --all` / `./run.sh fmt` |

新增能力必须带单测/集成测试：协议类型（序列化 + catalog 兼容 + `as_str`/`from_str`）、节点代理（local/remote 四种传输降级）、游标封装（404 容错）、`remote_watch` 事件识别、能力矩阵、调度器打分/排队/DAG 环校验、策略评估与审批门控、`trace_id` 继承、Mobile widget/provider、DSH 封装。

## 7. 明确边界

- 不触碰并行会话的 macOS CI/DMG 文件与 `deploy/__pycache__/`；本次不 commit。
- 不改 `released.schema.json` 基线、不改 PTY 字节热路径、不改 TUI。
- 新增设备路由若涉及租户隔离，沿用 `account-relay-protocol.md` 的 `sub` 归属约束并补跨租户测试。
