---
schema_version: 2
id: pa-self-evolution-closed-loop
kind: feature
document_class: work_item
work_type: feature
title: PA 自进化闭环技术设计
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

# PA 自进化闭环技术设计

本文档面向 Codex 实施，拆分为三个可独立合入的阶段。每阶段均明确数据结构/协议字段、改动文件与函数、迁移/兼容策略、测试点与验收命令。UI 展示层需求单列于文末，交由 `gemini-4-neon` 实施。

---

## 阶段 1：单一事实源、离线补发、墓碑、热注入、持久卷与 P0-0 显式路由

### 1.1 品位/DoD 单一权威源与 Revision 模型

**现状问题**：`pa_local::profile()` 在 GET 时从 Relay 拉取 `cloud` 后仅在内存调用 `merge_profile()`，未回写 `pa-local` 与 `kode-memory`；本地 `update_profile()` 也未向 Relay 同步，导致手机端修改不进入 PA 提示词。

**数据结构/协议字段**：
- `kode-relay-protocol/src/pa.rs`：
  - `PaCognitiveProfile` 沿用 `version: i64` 作为账号级单调递增版本号（每次 `update_pa_profile` / `delete_pa_episodes` 原子 `+1`）。
  - 新增 `PaConfigVersionCursor { pub kind: String, pub version: i64 }`，用于设备端在重连或心跳时上报本地已应用的最新版本号。
- `kode-bridge/src/messaging/pa_local.rs`：
  - `LocalState`（存储于 `pa-local` 文档）增加：
    - `injected_profile_version: i64`（当前 PA 主会话已注入提示词的 profile version）
    - `injected_config_versions: BTreeMap<String, i64>`（如 `"pa-dod"`, `"delegation-roles"`）
    - `episode_tombstones: Vec<PaEpisodeTombstone>`（见 1.3）

**改动文件与函数**：
- `crates/kode-bridge/src/messaging/pa_local.rs`：
  - `profile()`：从 `CloudSyncManager::pa_view::<PaCognitiveProfile>(&ctx, "profile")` 获取远端权威 Profile 后，若 `cloud.version > local.profile.version`，在 `WRITES` 锁内调用 `apply_cloud_profile(&mut state, cloud)` 覆写/合并权威字段（`taste_slots`、`dod_rules`、`private_scopes`、`version`），并同步写入 `kode-memory`（`save_pa_taste` / `save_pa_dod`）与 `pa-local` 持久化存储。
  - `update_profile()`：本地修改时先尝试通过 `CloudSyncManager` 提交 Relay `PUT /api/v1/pa/profile`（携带 `expected_version`）；若离线则在本地暂存并标记 `dirty_profile_ops`，待重连后按 CAS 重放；成功返回后用 Relay 返回的权威 `PaCognitiveProfile`（含新 `version`）刷新本地 `pa-local` 与 `kode-memory`。
  - `merge_profile()`：严格遵循"权威版本覆盖规则字段，Episode 按墓碑过滤并保持时间升序"。

**迁移/兼容策略**：
- 首次升级时若本地 `state.profile.version == 0` 且 Relay 有数据，直接以 Relay `version` 为准初始化本地缓存；若 Relay `version == 0` 而本地有旧规则，由桌面主设备在首次同步时上传一次初始化补丁。

### 1.2 ConfigSync 离线补发

**现状问题**：`kode-relay/src/pa.rs:473` 在提案审批后仅向当前在线且具备 `FEATURE_DEVICE_SUMMARY` 的设备发送 `ServerFrame::ConfigSync(patch)`，离线设备重连后无法收到变更。

**数据结构/协议字段**：
- `kode-relay-protocol/src/lib.rs`：
  - `AgentFrame::PaConfigSyncAck` 或在 `AgentFrame::Register` / `AgentFrame::PaSummary` 中增加可选字段 `#[serde(default)] pub config_versions: BTreeMap<String, i64>`（兼容旧客户端缺省为空）。
- `kode-relay/src/persistence/pa/review.rs`：
  - 新增 `StateDb::pending_pa_configs(&self, user: &str, client_versions: &BTreeMap<String, i64>) -> Result<Vec<PaConfigSyncPatch>>`，查询 `pa_config_revisions` 中 `version > client_versions.get(kind).copied().unwrap_or(0)` 的全部记录。

**改动文件与函数**：
- `crates/kode-bridge/src/cloud_sync.rs`：
  - 构造连接/心跳帧时从 `hub.store` 读取 `pa-config-version:{device_id}:{kind}` 填入 `config_versions`；收到 `ServerFrame::ConfigSync(patch)` 后调用 `delegation_roles::apply_pa_config` 并在 ACK/下次 Summary 中更新版本号。
- `crates/kode-relay/src/pa.rs` & `crates/kode-relay/src/ws.rs`：
  - 在设备完成鉴权注册或上报 `config_versions` 时，调用 `db.pending_pa_configs(&user_id, &versions)` 并逐条发送 `ServerFrame::ConfigSync(patch)`。

### 1.3 Episode 墓碑（Tombstone）

**现状问题**：`delete_pa_episodes` 直接 `DELETE FROM pa_episodes`（Relay）和 `retain`（`pa-local`），但 `MicroDistiller::distill` 生成确定性 `episode.id`，桌面端下次 `activity_batch` 会把已删除 Episode 重新上传。

**数据结构/协议字段**：
- `kode-relay-protocol/src/pa.rs`：
  - 新增 `pub struct PaEpisodeTombstone { pub episode_id: String, pub deleted_at_ms: i64 }`。
  - `PaCognitiveProfile` 增加 `#[serde(default)] pub episode_tombstones: Vec<PaEpisodeTombstone>`（保留 30 天自动清理过期墓碑）。
- `kode-relay/src/persistence/pa.rs`：
  - 新增表 `pa_episode_tombstones (user_id TEXT NOT NULL, episode_id TEXT NOT NULL, deleted_at_ms INTEGER NOT NULL, PRIMARY KEY (user_id, episode_id))`。

**改动文件与函数**：
- `crates/kode-relay/src/persistence/pa/profile.rs`：
  - `delete_pa_episodes()`：删除 `pa_episodes` 时向 `pa_episode_tombstones` 写入墓碑（若 `id` 为 `None` 即全量清空，则对当前所有 `pa_episodes.id` 批量写墓碑，或记录全局 `episodes_cleared_before_ms` 水位线）。
  - `read()`：读取 `pa_episode_tombstones` 填充 `profile.episode_tombstones`；`merge_pa_activity`（或 Relay 写入 episode 前）检查墓碑表与水位线，命中则跳过插入。
- `crates/kode-bridge/src/messaging/pa_local.rs`：
  - `delete_for()`：本地记录 `episode_tombstones`（全量删除记录 `episodes_cleared_before_ms`），并递增 `version`。
  - `observe()`、`merge_profile()`、`activity_batch()`：入库/合并/上报前均过滤掉命中 `episode_tombstones` 或 `timestamp_ms <= episodes_cleared_before_ms` 的 Episode。

### 1.4 `<pa-profile-delta>` 跨轮热注入

**现状问题**：`compile_pa_system_prompt()` 仅在新建或 `rotate` 会话时执行，已有 PA 主会话在用户修改品位/DoD 后无法感知最新规则。

**数据结构/协议字段**：
- 无新增外部协议字段；在 `pa_local::LocalState` 维护 `injected_profile_version: i64` 与 `injected_profile_snapshot: Option<PaProfilePromptSlice>`（仅含 `taste_slots`、`dod_rules`、`private_scopes` 的轻量摘要）。

**改动文件与函数**：
- `crates/kode-bridge/src/messaging/pa_local.rs`：
  - 新增 `build_profile_delta(prev: &PaProfilePromptSlice, curr: &PaCognitiveProfile, dod_doc: &[PaDodRule]) -> Option<String>`：仅对比发生变更的 `taste_slots`、新增/修改/删除的 `dod_rules` 与 `private_scopes`，生成紧凑文本：
    ```xml
    <pa-profile-delta version="12">
    taste.code_style: 优先早返回，避免深层嵌套
    dod.rust.upsert[dod-1]: 修改 Rust 代码后必须运行 cargo test -p <crate>
    dod.ui.removed[dod-old]
    </pa-profile-delta>
    ```
  - `dispatch()`：在复用现有 `pa_main_session_id` 调用 `hosted::post_input_route` 前，检查 `state.profile.version > state.injected_profile_version`（或 `pa-dod` 文档修订号变化），若有 delta 则前置拼接到 `prompt`；发送成功后原子更新 `state.injected_profile_version` 与 `injected_profile_snapshot`。
  - 新建/rotate 会话时在 `compile_pa_system_prompt()` 后同步将 `injected_profile_version` 置为当前 `state.profile.version`。

### 1.5 Relay SQLite 持久化路径

**改动文件与函数**：
- `deploy/Dockerfile.relay`：
  - 创建持久目录 `/var/lib/kode-relay` 并授权给 `kode` 用户：`RUN mkdir -p /var/lib/kode-relay && chown -R kode:kode /var/lib/kode-relay`。
  - 将 `ENV KODE_RELAY_STATE_DB=/tmp/kode-relay-state.db` 改为 `ENV KODE_RELAY_STATE_DB=/var/lib/kode-relay/state.db`，并声明 `VOLUME ["/var/lib/kode-relay"]`。
- `deploy/README-relay.md`（若存在）与 `scripts/verify.md`：更新挂载说明，提示生产环境将 `/var/lib/kode-relay` 绑定宿主机持久卷。

### 1.6 P0-0 遗留：PA ask/task 改用显式 `relation` 字段

**现状问题**：`session_tools.rs:899` 的 `is_pa_dispatch_title` 依赖消息标题 `"PA · task"` / `"PA · ask"` 判断是否为 PA 调度（见 `link.rs:316,448`、`mod.rs:647`），标题文本易与展示层耦合且脆弱。

**数据结构/协议字段**：
- `crates/kode-bridge/src/messaging/model.rs`：
  - `Message.relation` 字段已存在（`Option<String>`），`SendRequest` 补充 `#[serde(default, skip_serializing_if = "Option::is_none")] pub relation: Option<String>`。
  - 约定 PA 调度显式 `relation` 值：`pub const RELATION_PA_ASK: &str = "pa_ask";` 与 `pub const RELATION_PA_TASK: &str = "pa_task";`。

**改动文件与函数**：
- `crates/kode-bridge/src/messaging/ext/session_tools.rs`：
  - 发送 `pa_partner_dispatch` 时在 `SendRequest` 显式设置 `relation: Some("pa_ask")` 或 `Some("pa_task")`（标题仍可保留可读展示，不再作为协议判断唯一依据）。
  - 新增 `is_pa_dispatch_message(relation: Option<&str>, title: Option<&str>) -> bool` 与 `pa_dispatch_kind(relation: Option<&str>, title: Option<&str>) -> Option<PaDispatchKind>`：优先匹配 `relation`（`"pa_ask"` / `"pa_task"`），仅当 `relation.is_none()` 时兼容回退 `is_pa_dispatch_title(title)`。
- `crates/kode-bridge/src/messaging/link.rs` & `crates/kode-bridge/src/messaging/mod.rs`：
  - 将 `link.rs:316,448`、`mod.rs:647` 的 `is_pa_dispatch_title` 调用替换为 `is_pa_dispatch_message(message.relation.as_deref(), message.title.as_deref())` 与 `pa_dispatch_kind(...)`。

### 阶段 1 测试点与验收命令

- **测试点**：
  1. `pa_local::profile()` 拉取高版本远端 Profile 后回写本地 `pa-local` 与 `kode-memory`，重启后不丢失。
  2. `StateDb::pending_pa_configs` 对低版本客户端补发缺失 `ConfigSync`，版本已对齐时不重复发送。
  3. 删除单条/全部 Episode 后写入墓碑，模拟 `observe()` 与 `merge_profile()` 重放相同 `episode_id`，确认不会复活。
  4. `dispatch()` 复用主会话时，仅在 `version` 变化轮次注入 `<pa-profile-delta>`，连续无变化轮次不重复注入。
  5. `Message.relation = Some("pa_ask" | "pa_task")` 在自定义标题下仍被正确识别为 PA 调度；旧节点仅传 `"PA · task"` 标题时仍兼容。
- **验收命令**：
  ```bash
  cargo test -p kode-relay-protocol
  cargo test -p kode-relay persistence::pa
  cargo test -p kode-bridge pa_local
  cargo test -p kode-bridge session_tools
  ```

---

## 阶段 2：可执行反思、pa-dod 读取、排除 PA 自观察与提案管道统一

### 2.1 反思提案的结构化补丁格式与直接生效

**现状问题**：`pa_reflect` 与 `pa_reflect_rework`（`ext/mod.rs:1089-1139`）只生成通用 `plan` 文本，审核后 `proposals::review` 仅创建 `planned` 子任务；而 `delegation_roles::apply_pa_config` 与 `persistence/pa/review.rs` 已支持 `"verification_dod"` -> `"pa-dod"` 与 `"delegation_route_revision"` -> `"delegation-roles"` 的 `payload.config`。

**数据结构/协议字段**：
- `verification_dod` 提案的 `payload` 格式：
  ```json
  {
    "category": "verification_dod",
    "risk": "low",
    "config": [
      { "id": "dod-...", "task_type": "rust", "rule": "..." }
    ],
    "config_mode": "merge",
    "dedup_key": "pa-verification-...",
    "evidence": [...],
    "impact": "...",
    "plan": [...]
  }
  ```
  - 说明：`config` 为 `Vec<PaDodRule>`（与 `apply_pa_config` 及 `persistence/pa/review.rs` 现有反序列化格式完全一致），新增可选 `config_mode: "merge" | "replace"`（默认 `"merge"` 按 `rule.id` upsert 到现有 `pa-dod` 规则集，避免覆盖用户手写规则）。
- `delegation_route_revision` 提案的 `payload` 格式：
  ```json
  {
    "category": "delegation_route_revision",
    "risk": "medium",
    "config": [
      { "role_id": "...", "bot_id": "...", "enabled": true, "task_types": ["..."] }
    ],
    "dedup_key": "pa-route-...",
    "evidence": [...],
    "impact": "...",
    "plan": [...]
  }
  ```
  - `config` 对齐 `delegation_roles::validate()` 所需的角色数组结构。

**改动文件与函数**：
- `crates/kode-bridge/src/messaging/ext/mod.rs`：
  - `pa_reflect()`：从 `evidence` 对应的 Episode 提取 `workspace` / `task_type` 与缺失的验收信号，生成带 `config: Vec<PaDodRule>`（`config_mode: "merge"`）的 `verification_dod` 提案。
  - `pa_reflect_rework()`：从 `role_eval::pa_task_rework` 提取当前角色/bot 信息，生成带 `config` 候选路由调整的 `delegation_route_revision` 提案。
- `crates/kode-bridge/src/messaging/ext/proposals.rs`：
  - `review()`：当 `action` 为 `Review::Approve` 或 `Review::Trust`，且 `proposal` 的 `category` 为 `"verification_dod"` / `"delegation_route_revision"` 并包含 `proposal["config"]` 时：
    1. 构造 `PaConfigSyncPatch { kind, version, payload }`；
    2. 若 `config_mode == "merge"` 且 `kind == "pa-dod"`，先与当前 `pa-dod` 文档按 `id` 合并后写入；
    3. 调用 `delegation_roles::apply_pa_config(hub, hub.node_id(), patch)` 立即生效，不再仅生成 `planned` 子任务；
    4. 若连接了 AccountRelay，同步推送提案状态/配置变更到 Relay。

### 2.2 打通 `pa-dod` 读取方

**现状问题**：`delegation_roles::apply_pa_config` 将 `pa-dod` 写入 `hub.store` 的 `"pa-dod"` 文档，但没有任何代码读取该文档。

**改动文件与函数**：
- `crates/kode-bridge/src/messaging/delegation_roles.rs`：
  - 新增 `pub(crate) fn load_pa_dod(hub: &Hub) -> Vec<PaDodRule>`：从 `hub.store.document("pa-dod")` 安全反序列化规则列表（解析失败返回空并打 warn）。
- `crates/kode-bridge/src/messaging/pa_local.rs`：
  - `compile_pa_system_prompt()`：同时读取 `profile.dod_rules` 与 `delegation_roles::load_pa_dod(&hub)`，按 `id` 去重合并（`pa-dod` 权威覆盖同 `id` 项）后注入 `"DoD"` 段，并参与 `<pa-profile-delta>` diff 计算。
- `crates/kode-bridge/src/messaging/ext/session_tools.rs`：
  - `preference_brief()`（及 `pa_partner_dispatch` 简报构造）：读取 `delegation_roles::load_pa_dod(hub)` 与 `pa-local` DoD，按当前委派任务类型过滤相关 DoD 条目注入简报（避免无差别全量注入浪费 Token）。

### 2.3 `observe()` 排除 PA 主会话与排序约定

**改动文件与函数**：
- `crates/kode-bridge/src/messaging/pa_local.rs`：
  - `observe()`：在 `private(&local.profile, ...)` 检查之前/同时，判定当前 `event.session_id` 是否为 PA 主会话：
    - `local.pa_main_session_id.as_deref() == Some(event.session_id.to_string().as_str())` 或 `session.title == "PA"`（或会话元数据标记 `is_pa_main`）。
    - 命中则 `pending.remove(&event.session_id); continue;`，彻底阻断 PA 自我反馈环。
  - **排序约定**：`observe()` 按事件时间升序 `push` 至 `local.profile.episodes`；`merge_profile()` 合并后**保持存储层按 `timestamp_ms` 升序**（移除原有 `std::cmp::Reverse` 降序排序），仅在 API 展示层/前端按需倒序，保证 `correction_evidence()` 的 `.rev()` 语义始终正确。

### 2.4 `team_propose` 补齐 Dedup / 冷却 / 预算

**现状问题**：`ext/proposals.rs:296` `team_propose()` 仅校验 `idempotency_key`，无 `dedup_key`、冷却与预算限制。

**改动文件与函数**：
- `crates/kode-bridge/src/messaging/ext/proposals.rs`：
  - `team_propose()`：
    - 解析可选 `dedup_key`（若未传，则按 `evolution_action` + `bot_id`/`name` 生成确定性 `team-{action}-{target}`）；
    - 在 `approval_gate` 锁内复用 `proposals::create` 的历史冷却校验逻辑（同 `dedup_key` 或近期被 `ignore_demote` 的同类提案在冷却期内返回 `rate_limited`）与 `check_budget(&history, &target_bot, now)`；
    - 将 `dedup_key`、`cooldown_ms` 写入 `payload["proposal"]`。

### 2.5 移动端可见全部待审提案 & 09:30 巡检提案接入同一管道

**改动文件与函数**：
- `crates/kode-bridge/src/messaging/pa_local.rs`：
  - `team_proposals()`（及 `mobile_setup.rs` 调用处）：保留 `team_proposals` 路由兼容的同时，新增或放开过滤条件——`/api/v1/pa/proposals` 与 WS `pa.proposals.list` 返回全部 `kind == "proposal"` 待审提案（含 `task-pa-*`、`pa_reflect`、`pa_reflect_rework`、巡检提案），不再硬编码 `filter(|p| p.id.starts_with("task-pa-"))`。
- `crates/kode-relay/src/pa.rs`：
  - `review()`：对于非 `task-pa-*` 但属于桌面本地生成并同步上来的提案（如 `pa_reflect` / 巡检提案），若 Relay 本地 `global_proposals` 未命中，转发给在线主设备的 `pa.proposals.review`（或统一由桌面同步 `global_proposals` 到 Relay）。
- `crates/kode-bridge/src/messaging/ext/watches.rs`：
  - 每日 09:30 巡检 watch（`policy.evolution == true` 且 `on.topic == "schedule"`）：在巡检提示词与结果回调中要求通过 `proposals::create` 提交结构化提案（支持可选 `config` 补丁），使其进入统一的 `needs_user` 队列、移动端审阅与阶段 3 评估管道，而非仅发纯文本通知。

### 阶段 2 测试点与验收命令

- **测试点**：
  1. `pa_reflect` / `pa_reflect_rework` 生成带 `config` 补丁的提案，调用 `pa_review(..., "approve_once")` 后 `"pa-dod"` / `"delegation-roles"` 文档立即更新，且不生成无意义 `planned` 子任务。
  2. `compile_pa_system_prompt()` 与 `preference_brief()` 能正确读取 `"pa-dod"` 中的规则。
  3. `observe()` 收到 PA 主会话的 `message` 与 `session.turn_finished` 时直接跳过，不生成 Episode。
  4. `team_propose()` 连续提交相同 `dedup_key` 或超出每日预算时被 `429` 拦截。
  5. `team_proposals` / `pa_proposals` 返回非 `task-pa-*` 的反思与巡检提案；`merge_profile()` 后 `episodes` 仍保持时间升序。
- **验收命令**：
  ```bash
  cargo test -p kode-bridge proposals
  cargo test -p kode-bridge pa_local
  cargo test -p kode-bridge delegation_roles
  cargo test -p kode-bridge watches
  ```

---

## 阶段 3：追加式 Revision、快照回滚与 4 项确定性效果评估

### 3.1 追加式 Revision 与参数/记忆快照

**现状问题**：`pa_config_revisions` 为覆盖写；`TunePartnerConfig` 与 `EvolvePartnerMemory` 修改前无 `prior_value`，无法回滚。

**数据结构/协议字段**：
- `kode-relay-protocol/src/pa.rs`：
  - 新增枚举：
    ```rust
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum PaRevisionLifecycle {
        Trial,
        Validated,
        Reverted,
    }
    ```
  - 新增结构：
    ```rust
    #[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
    pub struct PaEvalMetrics {
        pub sample_count: u32,
        pub rework_rate: f64,
        pub user_correction_rate: f64,
        pub effective_tokens_per_resolved: f64,
        pub first_pass_approval_rate: f64,
        pub window_start_ms: i64,
        pub window_end_ms: i64,
    }

    #[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
    pub struct PaRevisionRecord {
        pub revision_id: String,
        pub kind: String, // "pa-dod" | "delegation-roles" | "tune_partner_config" | "evolve_partner_memory"
        pub version: i64,
        pub proposal_id: Option<String>,
        pub scope_key: String, // task_type 或 bot_id
        pub lifecycle: PaRevisionLifecycle,
        pub payload: Value,
        pub prior_value: Option<Value>,
        pub baseline_metrics: Option<PaEvalMetrics>,
        pub observed_metrics: Option<PaEvalMetrics>,
        pub created_at_ms: i64,
        pub evaluated_at_ms: Option<i64>,
    }
    ```
- `kode-relay/src/persistence/pa.rs`：
  - 新增追加式表 `pa_config_revision_log`（主键 `(user_id, revision_id)`，索引 `(user_id, kind, version)` 与 `(user_id, lifecycle)`），保留 `pa_config_revisions` 作为当前生效版本快捷指针。
- `kode-bridge`（`ext/store.rs` 或 `pa-local`）：
  - 本地存储对应的 `pa_revision_log`，保存完整 `prior_value` 与本地采集的 `baseline_metrics` / `observed_metrics`（原始会话明细不出本机，仅状态机摘要与指标汇总同步 Relay）。

**改动文件与函数**：
- `crates/kode-bridge/src/messaging/ext/proposals.rs`：
  - `apply_evolution()`：执行 `TunePartnerConfig` 前保存变更前 `{ model, backend_key, tagline }` 为 `prior_value`；执行 `EvolvePartnerMemory` 前保存 `MEMORY.md` 原文或追加前内容哈希/行范围作为 `prior_value`。写入 `Trial` 状态 revision 并记录当前基线指标 `baseline_metrics`。
  - `review()`（含 `apply_pa_config` 路径）：写入 `Trial` revision 与 `prior_value`。
  - 新增 `revert_revision(hub: &Hub, revision_id: &str) -> Result<PaRevisionRecord>`：读取 `prior_value` 恢复 `pa-dod` / `delegation-roles` / `BotConfig` / `MEMORY.md`，并将该 revision 标记为 `PaRevisionLifecycle::Reverted`。

### 3.2 4 项确定性指标采集口径（`kode-bridge`）

所有指标在 `kode-bridge` 本地计算（`role_eval.rs` + `pa_local.rs`），严禁将原始对话/Episode 明细上传至 Relay：

1. **返工率（`rework_rate`）**：
   - 口径：`rework_tasks / total_tasks`。同一 `task_id` 在 `session_tree` 中出现 `>= 2` 次委派尝试，或收到 PA 初审打回标记（`pa_review_rejected`），计为返工任务。
2. **用户纠偏率（`user_correction_rate`）**：
   - 口径：`corrected_turns / total_turns`。命中 `MicroDistiller` 显式纠偏信号或用户撤回/重做信号的 turn 数除以窗口内总用户交互 turn 数。
3. **每结案有效 Token（`effective_tokens_per_resolved`）**：
   - 口径：`sum(uncached_input_tokens + output_tokens) / resolved_tasks`。从 `SessionDto.tokens`（在 `observe()` / `role_eval` 中采集）读取，剔除 `cached_input_tokens`，仅统计状态为 `completed` / `done` 的结案任务（若 `resolved_tasks == 0` 记为 `0.0` 并在样本判定中视为未达标）。
4. **首次初审通过率（`first_pass_approval_rate`）**：
   - 口径：`first_pass_resolved / resolved_tasks`。`rework_count == 0` 即结案的任务数除以总结案任务数。

**评估窗口与判定规则**：
- **触发窗口**：针对某个 `Trial` revision 对应的 `scope_key`（`task_type` 或 `bot_id`），自 `created_at_ms` 起累计命中 **5 次结案任务** 或经过 **7 天（`7 * 86_400_000 ms`）**，取先到者触发一次评估。
- **判定状态机**：
  - **改善（Promote）**：`rework_rate` 与 `user_correction_rate` 均未恶化且至少一项改善（或 `first_pass_approval_rate` 提升），且 `effective_tokens_per_resolved` 未出现无收益暴涨（如涨幅 `< 20%` 或伴随返工率明显下降）→ 静默将 `lifecycle` 晋升为 `Validated`。
  - **恶化或空烧 Token（Regress / Negative ROI）**：`rework_rate` 上升，或 `effective_tokens_per_resolved` 显著上升（`>= 20%`）但 `rework_rate` 未下降 → 保持 `Trial` 并通过收件箱/提案管道生成一条 `category: "evolution_revert_or_tune"` 提案卡（`evidence` 附 `baseline_metrics` vs `observed_metrics` 对比与 `revision_id`）；用户批准后调用 `revert_revision()` 回滚并置 `Reverted`。

**改动文件与函数**：
- `crates/kode-bridge/src/messaging/pa_local.rs`：
  - `observe()`：在 `session.turn_finished` / `session.exited` 时提取 `SessionDto.tokens`（`uncached_input` + `output`）写入本地轻量账本 `TokenLedgerEntry`，供 `role_eval` 聚合。
- `crates/kode-bridge/src/messaging/ext/role_eval.rs`：
  - 新增 `compute_eval_metrics(hub: &Hub, scope_key: &str, since_ms: i64, until_ms: i64) -> Result<PaEvalMetrics>` 与 `evaluate_trial_revisions(hub: &Hub, now_ms: i64) -> Result<()>`，在 `observe()` 任务结案或定时巡检时触发检查。
- `crates/kode-bridge/src/messaging/ext/mod.rs` & `crates/kode-relay/src/pa.rs`：
  - 新增 `GET /api/v1/pa/revisions` 与 `POST /api/v1/pa/revisions/:id/revert` 路由（仅暴露状态机摘要与指标对比）。

### 阶段 3 测试点与验收命令

- **测试点**：
  1. `TunePartnerConfig` 与 `apply_pa_config` 执行后写入 `Trial` revision 且 `prior_value` 完整；调用 `revert_revision` 后配置精确恢复为 `prior_value`，状态变为 `Reverted`。
  2. `compute_eval_metrics` 正确计算 4 项指标（含剔除 `cached_input_tokens` 与除零保护）。
  3. 模拟 5 次结案任务：改善场景自动静默晋升 `Validated`；Token 增加 30% 且返工率未降场景自动生成附带前后对比的 `revert/tune` 提案。
  4. 7 天超时窗口在不足 5 次任务时仍可按时间触发评估。
- **验收命令**：
  ```bash
  cargo test -p kode-relay-protocol
  cargo test -p kode-relay persistence::pa
  cargo test -p kode-bridge role_eval
  cargo test -p kode-bridge proposals
  ```

---

## UI 展示层需求（交由 `gemini-4-neon` 实施，Codex 勿动）

以下移动端（Flutter：`apps/mobile/`）与桌面端（DSH：`integrations/dsh/`）展示变更**不属于 Codex 本次实施范围**，待阶段 1-3 后端契约就绪后交由 `gemini-4-neon` 负责：

1. **统一提案收件箱视图**：展示全部待审提案（不再仅限 `task-pa-*`），区分 `verification_dod`、`delegation_route_revision`、团队进化与 09:30 巡检提案，渲染结构化 `config` 补丁预览与 `DiscussWithPa` / `ApproveOnce` / `IgnoreDemote` 操作。
2. **Evolution Revision 时间线与一键回滚卡**：展示 `Trial / Validated / Reverted` 状态徽标、`baseline_metrics` vs `observed_metrics` 4 项指标对比卡片，以及负收益提案卡片上的一键回滚按钮（调用 `POST /api/v1/pa/revisions/:id/revert`）。
3. **Profile 同步与热更新状态提示**：在品位/DoD 编辑页展示权威 `version` 与离线待同步状态。
