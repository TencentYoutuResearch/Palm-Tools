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
  - crates/kode-bridge/src/runtime.rs
  - crates/kode-cli/src/sessions.rs
  - apps/gui/src-tauri/src/backend_runtime.rs
  - apps/gui/src/lib/IntegrationSettings.svelte
  - apps/gui/src/lib/SessionLifecyclePanel.svelte
  - integrations/dsh/src/integration-api.js
  - integrations/dsh/src/agent-client/host-settings.js
  - integrations/dsh/src/agent-client/workspace-sidebar.js
---

# 会话生命周期管理

GUI、dsh 与远端节点共用 `crates/kode-bridge/src/messaging/session_lifecycle.rs` 的纯决策层；
客户端只消费结果，不各自实现回收规则。

## 状态机

`active → idle → done → archived → purged`。`idle → active` 可恢复（transcript 保留），
`archived → active` 可恢复，`archived → purged` 只允许在显式 purge 时发生。
`ReleaseProcess`（停 agent 进程）与 `Purge`（清理记录）是两类不同动作，不能相互推断。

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
  dry-run 不改数据、purge 显式参数、树折叠与重启去重。
- GUI `pnpm test` / `svelte-check`，dsh `npm test`，`git diff --check`。
