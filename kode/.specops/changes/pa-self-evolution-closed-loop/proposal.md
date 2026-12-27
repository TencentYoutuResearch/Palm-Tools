---
schema_version: 2
id: pa-self-evolution-closed-loop
kind: feature
document_class: work_item
work_type: feature
title: PA 自进化闭环（P0-1 单一事实源、P0-2 可执行反思、P0-3 评估与回滚）
status: proposed
verifies:
  - rust
paths:
  - crates/kode-relay-protocol/src/pa.rs
  - crates/kode-relay/src/pa.rs
  - crates/kode-relay/src/persistence/pa.rs
  - crates/kode-relay/src/persistence/pa/profile.rs
  - crates/kode-relay/src/persistence/pa/review.rs
  - crates/kode-bridge/src/cloud_sync.rs
  - crates/kode-bridge/src/messaging/mod.rs
  - crates/kode-bridge/src/messaging/model.rs
  - crates/kode-bridge/src/messaging/link.rs
  - crates/kode-bridge/src/messaging/pa_local.rs
  - crates/kode-bridge/src/messaging/delegation_roles.rs
  - crates/kode-bridge/src/messaging/ext/mod.rs
  - crates/kode-bridge/src/messaging/ext/proposals.rs
  - crates/kode-bridge/src/messaging/ext/role_eval.rs
  - crates/kode-bridge/src/messaging/ext/session_tools.rs
  - crates/kode-bridge/src/messaging/ext/watches.rs
  - deploy/Dockerfile.relay
---

# PA 自进化闭环（P0-1 单一事实源、P0-2 可执行反思、P0-3 评估与回滚）

## Motivation

P0-0 通信底座（主会话寻址自愈、接收端解析 `pa_partner_task` 信封、系统维护 `delegation_chain` 环检测）已合入 `dev/partner-self-evolution`。但 PA 自进化当前仍处于"带审批的建议系统"状态，闭环存在三处核心断点：

1. **P0-1 事实源分裂与状态易失**：品位/DoD 分散在 `pa-local`、`kode-memory`、Relay 表与 `pa-dod` 文档中；远端/移动端经 Relay 的修改在 `pa_local::profile()` 中仅做内存合并而不回写；`ConfigSync` 仅推送在线设备、重连不补发；Episode 删除无墓碑，确定性 ID 会被桌面端重新上传导致"遗忘复活"；画像变更需 rotate 会话才能进入提示词；Relay 默认将 SQLite 写在 `/tmp/kode-relay-state.db`，容器重建即丢失全部账号级 PA 状态。此外，P0-0 遗留了 `PA · ask` / `PA · task` 接收端仅凭消息标题 `is_pa_dispatch_title` 识别的脆弱约定。
2. **P0-2 反思提案不可执行且观察被污染**：`pa_reflect` 与 `pa_reflect_rework` 产出的反思提案审核后只拆成通用 `planned` 子任务，未生成可执行配置补丁；`pa-dod` 只写不读，未进入 PA 系统提示词与调度简报；`pa_local::observe()` 未排除 PA 自身主会话，存在自我反馈污染；`team_propose` 缺少 `dedup_key`/冷却/预算保护；移动端仅可见 `task-pa-*` 提案，每日 09:30 巡检提案也未接入同一结构化管道。
3. **P0-3 缺乏效果评估与可回滚版本链**：`pa_config_revisions` 每类仅保留最新一行覆盖写，`TunePartnerConfig` 覆盖前无快照；规则生效后没有任何效果评估与负收益自动告警/回滚机制。

本变更只定义**服务端、桥接层与协议层的完整闭环设计**，供 Codex 分三个可独立合入的阶段实施；**移动端/桌面端 UI 展示变更单列给 `gemini-4-neon`，不在 Codex 实施范围内**。

## Scope

- **阶段 1（P0-1 单一事实源 + P0-0 遗留显式路由字段）**：
  - 确立 Relay 数据库为品位/DoD/私密域权威源与单调 revision 模型，本地 `pa-local` 与 `kode-memory` 作为缓存并落盘远端变更。
  - 重连时按 `pa_config_versions` 补发错过的 `ServerFrame::ConfigSync`。
  - 增加 Episode 墓碑机制，防止已删除 Episode 被 `MicroDistiller` 重新上传复活。
  - 在 `pa_local::dispatch` 中实现 `<pa-profile-delta>` 跨轮热注入，免 rotate 生效。
  - 将 `deploy/Dockerfile.relay` 的 `KODE_RELAY_STATE_DB` 迁出 `/tmp` 至持久卷路径。
  - P0-0 遗留：`Message` / `SendRequest` 增加显式 `relation` 字段区分 `pa_ask` / `pa_task`，`is_pa_dispatch_title` 仅作旧节点兼容 fallback。
- **阶段 2（P0-2 可执行反思）**：
  - `pa_reflect` / `pa_reflect_rework` 生成带 `payload.config` 的 `verification_dod` 与 `delegation_route_revision` 结构化提案，审核通过直接走 `apply_pa_config`。
  - 打通 `pa-dod` 读取方（`compile_pa_system_prompt` 与 `session_tools::preference_brief`）。
  - `pa_local::observe()` 排除 PA 主会话，并约定存储升序、展示倒序。
  - `team_propose` 补齐 `dedup_key`、冷却窗口与预算检查。
  - 解除移动端只看 `task-pa-*` 的限制，并将每日 09:30 巡检提案接入同一结构化提案管道。
- **阶段 3（P0-3 评估 + 回滚）**：
  - 将 `pa_config_revisions` 升级为追加式 `pa_config_revision_log`（含 `lifecycle: Trial/Validated/Reverted`、`prior_value`、`baseline_metrics`、`observed_metrics`），并支持 `TunePartnerConfig` / `EvolvePartnerMemory` 快照与一键回滚。
  - 在 `kode-bridge`（`role_eval.rs` + `pa_local.rs`）实现 4 项确定性指标采集与评估（返工率、用户纠偏率、每结案有效 Token、首次初审通过率），满 5 次任务或 7 天自动判定晋升或推送 `revert/tune` 提案卡。
- **Non-Goals**：
  - 不在本变更中由 Codex 修改移动端（Flutter）或桌面端（DSH JS）UI 代码（相关需求已在 `design.md` 单列给 `gemini-4-neon`）。
  - 不引入额外 LLM 评委做效果打分（严格采用 4 项确定性指标）。

## Acceptance criteria

- [ ] **阶段 1**：远端修改品位/DoD 后，本地 `pa-local` 缓存与下一轮 `<pa-profile-delta>` 自动同步生效；离线重连后缺失的 `ConfigSync` 自动补发；删除 Episode 后不会在重启或重连后复活；`PA · ask` / `PA · task` 优先通过显式 `relation` 字段识别。
- [ ] **阶段 2**：`pa_reflect` 与 `pa_reflect_rework` 产出的提案包含结构化 `config` 补丁，审核通过后更新 `pa-dod` 或 `delegation-roles` 并注入 PA 提示词与调度简报；`observe()` 不再记录 PA 主会话消息；`team_propose` 受 dedup/冷却/预算约束；每日 09:30 巡检提案与反思提案均可在统一提案列表审阅。
- [ ] **阶段 3**：每次配置/参数/记忆变更均生成追加式 revision 记录（`Trial`），保存 `prior_value` 与 `baseline_metrics`；满足 5 次任务或 7 天窗口后在 `kode-bridge` 完成 4 项指标计算，正向静默晋升 `Validated`，负向生成回滚/调优提案并支持按 `prior_value` 一键 `Reverted`。
- [ ] 三个阶段的 Rust 单元测试与集成测试全部通过，无回归。
