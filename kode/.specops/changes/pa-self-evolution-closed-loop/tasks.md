---
schema_version: 2
id: pa-self-evolution-closed-loop
document_class: tasks
status: proposed
---

# 任务（拆分为 3 个可独立合入阶段）

> 注：本任务清单仅包含后端/协议/桥接层工作（交由 Codex 实施）。移动端与桌面端 UI 展示变更见 `design.md` 末节，交由 `gemini-4-neon` 单独实施。

## 阶段 1：单一事实源、离线补发、墓碑、热注入、持久卷与 P0-0 遗留

- [ ] **P0-0 遗留显式路由字段**：在 `kode-bridge/src/messaging/model.rs` 为 `SendRequest` 补充 `relation: Option<String>`，在 `session_tools.rs`、`link.rs`、`mod.rs` 新增 `is_pa_dispatch_message` / `pa_dispatch_kind`，优先识别 `"pa_ask"` / `"pa_task"`，保留 `is_pa_dispatch_title` 仅作旧节点兼容 fallback，并补充单测。
- [ ] **品位/DoD 单一权威源**：修改 `kode-bridge/src/messaging/pa_local.rs` 的 `profile()`、`update_profile()` 与 `merge_profile()`，将 Relay 返回的高版本 `PaCognitiveProfile` 回写至 `pa-local` 与 `kode-memory`，支持离线变更排队与 `expected_version` CAS 同步。
- [ ] **ConfigSync 离线补发**：在 `kode-relay-protocol`、`kode-relay/src/persistence/pa/review.rs`、`kode-relay/src/pa.rs` 与 `kode-bridge/src/cloud_sync.rs` 实现 `config_versions` 上报与重连增量补发 `ServerFrame::ConfigSync`。
- [ ] **Episode 墓碑**：在 `kode-relay/src/persistence/pa/` 新增 `pa_episode_tombstones` 表，在 `pa_local.rs` 增加本地墓碑与清空水位线，确保 `delete_for` / `delete_pa_episodes` 后 `observe()`、`activity_batch()` 与 `merge_profile()` 不再复活已删 Episode。
- [ ] **`<pa-profile-delta>` 跨轮热注入**：在 `pa_local.rs` 记录 `injected_profile_version` 与摘要快照，在 `dispatch()` 复用主会话提交输入前仅注入变更的 `<pa-profile-delta>`。
- [ ] **Relay SQLite 持久卷**：修改 `kode/deploy/Dockerfile.relay` 将 `KODE_RELAY_STATE_DB` 迁至 `/var/lib/kode-relay/state.db` 并声明 `VOLUME`，同步更新部署说明。
- [ ] **阶段 1 验收**：运行 `kode-relay-protocol`、`kode-relay`、`kode-bridge` 相关测试全部通过后独立合入。

## 阶段 2：可执行反思、pa-dod 读取、排除 PA 自观察与提案管道统一

- [ ] **结构化反思补丁与直接生效**：修改 `kode-bridge/src/messaging/ext/mod.rs`（`pa_reflect` / `pa_reflect_rework`）生成带 `payload.config` 的 `verification_dod` 与 `delegation_route_revision` 提案；修改 `ext/proposals.rs` `review()` 在批准时走 `delegation_roles::apply_pa_config`（支持 `pa-dod` merge）并同步 Relay。
- [ ] **打通 `pa-dod` 读取方**：在 `delegation_roles.rs` 新增 `load_pa_dod()`，并在 `pa_local::compile_pa_system_prompt()` 与 `session_tools::preference_brief()` 中按任务类型读取注入。
- [ ] **`observe()` 排除 PA 主会话与排序统一**：在 `pa_local::observe()` 过滤 `pa_main_session_id` / `"PA"` 会话，并在 `merge_profile()` 保持 `episodes` 存储升序。
- [ ] **`team_propose` 补齐防刷机制**：在 `ext/proposals.rs` `team_propose()` 接入 `dedup_key`、冷却窗口与 `check_budget()`。
- [ ] **统一提案可见性与 09:30 巡检接入**：解除 `team_proposals` / Relay 对非 `task-pa-*` 提案的屏蔽；将 `watches.rs` 每日 09:30 巡检（`policy.evolution: true`）产出接入 `proposals::create` 结构化管道。
- [ ] **阶段 2 验收**：运行 `proposals`、`pa_local`、`delegation_roles`、`watches` 相关测试全部通过后独立合入。

## 阶段 3：追加式 Revision、快照回滚与 4 项确定性评估

- [ ] **追加式 Revision 与快照表**：在 `kode-relay-protocol/src/pa.rs` 定义 `PaRevisionLifecycle`、`PaEvalMetrics`、`PaRevisionRecord`；在 `kode-relay/src/persistence/pa.rs` 新增 `pa_config_revision_log`；在 `kode-bridge` 落盘本地 revision 日志与 `prior_value` 快照。
- [ ] **4 项确定性指标采集与计算**：在 `pa_local::observe()` 采集 `SessionDto.tokens`；在 `kode-bridge/src/messaging/ext/role_eval.rs` 实现 `compute_eval_metrics()`（返工率、用户纠偏率、每结案有效 Token、首次初审通过率）。
- [ ] **自动评估状态机与一键回滚**：在 `role_eval.rs` 实现 5 次任务或 7 天窗口判定（改善静默晋升 `Validated`，恶化/空烧 Token 推送 `revert/tune` 提案卡）；在 `ext/proposals.rs` 实现 `revert_revision()` 与 `/api/v1/pa/revisions`、`/api/v1/pa/revisions/:id/revert` 路由。
- [ ] **阶段 3 验收**：运行 `kode-relay-protocol`、`kode-relay`、`role_eval`、`proposals` 测试全部通过后独立合入。
