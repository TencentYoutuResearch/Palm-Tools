---
schema_version: 2
id: session/lifecycle
kind: spec
document_class: normative
spec_type: capability
title: 会话生命周期管理（共享策略、树视图与历史清理）
status: active
verifies:
  - rust
  - svelte
  - specops
paths:
  - crates/kode-bridge/src/messaging/session_lifecycle.rs
  - crates/kode-bridge/src/messaging/integrations.rs
  - crates/kode-bridge/src/messaging/api.rs
  - crates/kode-bridge/src/messaging/session_tree.rs
  - crates/kode-bridge/src/messaging/ext/projector.rs
  - crates/kode-bridge/src/messaging/ext/watch_spec.rs
  - crates/kode-bridge/src/runtime.rs
  - crates/kode-cli/src/sessions.rs
  - apps/gui/src-tauri/src/backend_runtime.rs
  - apps/gui/src/lib/IntegrationSettings.svelte
  - apps/gui/src/lib/SessionLifecyclePanel.svelte
  - integrations/dsh/src/integration-api.js
  - integrations/dsh/src/agent-client/host-settings.js
  - integrations/dsh/src/agent-client/workspace-sidebar.js
  - integrations/dsh/src/agent-client/subagents-pill.js
  - integrations/dsh/src/messaging-api.js
  - integrations/dsh/src/session-tree-link.js
  - apps/gui/src/lib/subagents.ts
  - apps/gui/src/lib/DeviceSubagentsPill.svelte
  - apps/mobile/lib/src/ui/sessions/session_subagents_sheet.dart
---

# 会话生命周期管理

GUI、dsh 与远端节点共用 `crates/kode-bridge/src/messaging/session_lifecycle.rs` 的纯决策层；
客户端只消费结果，不各自实现回收规则。

## 状态机

`active → idle → done → archived → purged`。`idle → active` 可恢复（transcript 保留），
`archived → active` 可恢复，`archived → purged` 只允许在显式 purge 时发生。
`ReleaseProcess`（停 agent 进程）与 `Purge`（清理记录）是两类不同动作，不能相互推断。
`Done` 现在会被显式写入 `session-lifecycle` 文档（`StateRow`），不再只是从「离线」推导出来的默认值。

## 配置（现有 integrations 文档，`/api/v1/messaging/integrations`）

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `session_lifecycle_enabled` | `true` | 总开关；关闭后不做任何自动回收，只读树仍可用 |
| `session_idle_minutes` | `1440`（1 天） | 空闲停进程，单位分钟（1..10080，最长 7 天） |
| `session_archive_retention_days` | `30` | 归档保留期，到期后才可 purge（1..3650） |
| `session_max_children` | `10` | 每个父会话/bot 同时在线子会话数（1..64） |
| `session_recent_days` | `7` | 列表「最近」窗口（1..3650） |

旧文档缺字段时按默认值反序列化；`integrations::change` 会先校验再写盘，
非法 patch 不产生写入。GUI 设置页与 dsh 设置页都编辑同一份文档。

## 树视图

`tree()` 只输出在线及「最近」窗口内的根会话，子会话折叠在父节点下，`archived` 单独一栏且仍可查询。
`GET /api/v1/messaging/session-lifecycle` 返回 `{settings, policy, plan, tree}`，其中 `plan` 恒为 dry-run
（含 `counts` 分类计数与 `actions` 明细），请求不写任何数据。

## 跟随父会话和任务

- 绑定的看板任务变为 `done` / `cancelled`，或父会话归档时，子会话级联归档。
- 有待回答问题、待审批 plan，或 worktree 存在未提交/未推送改动时，既不关闭也不归档，只发 `Remind`。
- 有 worktree 的子会话只在合入后通过现有 worktree 清理 API 处理（默认只列出建议动作）。
- 超过并发上限的新子会话写成 `kode_dispatch_task` 同形的 queued 信封，交给既有 bot 任务板与
  `scheduler::tick` 重试；`scheduler::run_queued` 在父会话腾出槽位前继续顺延。

## 完成信号与收尾闭环

完成不再只等进程退出或一天空闲超时，三个来源都写同一份 `session-lifecycle` 文档，
再交给既有的 `plan` 级联、`execute` 与 `release_processes`：

| 信号 | 落点 | 效果 |
| --- | --- | --- |
| 子会话 `kode_sessions_send` 回报首行「状态：完成」 | `api.rs::send` → `mark_done_on_completion` | 校验 `session-tree` 链接与 `in_reply_to` 的派单方，再写 `Done` |
| 看板任务变 `done`/`cancelled` | `ext/tasks.rs::upsert` → `note_task_finished` | 绑定会话立即 `Done`，同一次 `plan` 里按 `cascade` 归档 |
| 父会话归档 | `save_workbench_document("workspaces")` + `execute` → `note_archived` | 所有子链接立即 `Done`，级联归档到稳定 |

- `mark_done` 用 `session-index` / runtime 投影把 id 展开成同一组别名，走 `save_document` 的 revision CAS（最多 4 次），
  已 `Archived`/`Purged` 的记录不会被复活；重复回报不写文档。
- `plan` 对 `online && Done` 产生 `done_release`（`ReleaseProcess`），`apply` 不会把 `Done` 倒退回 `Idle`；
  `settle_after_completion` 在信号当次跑一遍 `maintain` 并消费 release effects，不用等下一个小时自检。
- 生命周期释放的命令带 `reason: "lifecycle"`，`delete_session_with_reason` 把它带到总线的 `session.exited`；
  `ext/projector` 的 `suppress_exit` 与 `watch_spec::is_lifecycle_exit` 双重保证不派生、不消费该事件，
  `关注` 只对自然退出/用户结束发通知。
- worktree 的 `synced` / `clean` 与其它 `merged*` 值统一映射成 `WorktreeState::Merged`；有未提交/未推送改动是
  `Dirty`，工作只在这里是 `Unmerged`。`safe_to_close` 只看 `Worktree::merged()`，见
  [`docs/arch/worktree-lifecycle.md`](../../docs/arch/worktree-lifecycle.md) 的「完成 → 清理」。

## 子会话关系与胶囊

- dsh 自己创建的会话（包括无 `task_id` 的 helper）通过 `session-tools/call` 的 `kode_sessions_link` 动作写入
  唯一的 `workbench.sqlite` 的 `session-tree` 文档；动作复用 `session_tree::link` 的 CAS/重试/`MAX_LINKS`，
  参数形状是 `node_id + session_id`，不检查子会话是否已注册，重复调用不写文档。
  写入顺序固定为「先 link、再 `bot-tasks` upsert」：subtask 能升级 helper，反过来会被静默丢弃。
- `session_tree::project` 从 `runtime_events` 投影 `child_started_at` / `child_last_active_at` /
  `child_recent_floor` / `child_archived`；dsh `/api/kode/session-tree`、GUI `AccountDeviceSession`、
  Flutter `SessionDto` 消费同一份字段。
- 三端胶囊统一行为：按最近两轮（`child_recent_floor`）过滤，运行中不受窗口限制，归档子会话隐藏；
  耗时用真实开始与最后活动时间，缺失显示「—」而不是 `0s`。dsh 的状态行与分组标题都走同一套中文源串 key
  （`kodeT`），GUI 分组改用 `devices.subagents.status.completed`，与状态行同一个 key。

## 后台自检

总开关打开时，bridge 在启动 5 分钟后做第一次自检，之后每小时一次，效果等同
`kode sessions prune --apply --release`：按策略归档、停止空闲超时的进程。
受保护的会话（待回答问题、待审批 plan、未合入 worktree）只提醒。自检**不 purge、
不清理 worktree**（worktree 由现有的 worktree 维护负责），没有待处理动作时不写数据。

## 管理员 CLI

```
kode sessions prune                 # dry-run：先输出分类与数量清单，不写数据
kode sessions prune --apply         # 默认只归档，不删除
kode sessions prune --apply --purge # 显式 purge，仅处理过保留期且无未完成子会话的记录
kode --node <id> sessions prune     # 通过 node 代理调用远端节点上的同一套逻辑
```

`--release` / `--cleanup-worktrees` 是额外的显式副作用开关；默认执行不停止进程、不删 worktree。
重复 GUI 登记按标题、backend、cwd、原生 id 分组，保留最新一条，其余归档并登记 `alias_of`。
状态与归档分别落在 `session-lifecycle` 与 `workspaces` 文档，沿用 revision CAS。

## 重启去重

GUI 恢复标签页时以 `gui:<backend>:<session_uuid>` 作稳定 native id，MCP 预约的
`gui:<pid>:<id>` 作为 alias 由 `runtime::publish` 归并，因此跨重启复用同一个 public id，
不再产生新的 `kode:runtime:gui:<id>` 登记。

## 验收

- `cargo test -p kode-bridge`、`cargo test -p kode-cli` 覆盖状态机、级联、例外、并发排队、
  dry-run 不改数据、purge 显式参数、树折叠与重启去重，以及完成信号、`synced`/`clean` 判定、
  helper link 幂等性、归档不产生结束通知、共享胶囊投影。
- GUI `pnpm test` / `svelte-check`、dsh `npm test`、Flutter `flutter test`、`git diff --check`。
