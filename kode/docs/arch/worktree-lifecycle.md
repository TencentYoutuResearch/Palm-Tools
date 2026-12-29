# Worktree 生命周期统一治理（借鉴 Orca）

状态：已实现（2026-12-10）。§3–§9 的设计已落地于 `crates/kode-bridge/src/messaging/worktrees*.rs`
与调用方；§11 补充「完成 → 清理」的会话收尾闭环。参考实现：stablyai/orca（`src/main/git/worktrees/*`、`src/main/workspaces/removal/*`、`src/shared/worktree/*`）。

## 1. 目标与原则

worktree 在 Kode 里是**可选项**：会话可以直接在主 checkout 工作。但**一旦使用 worktree，必须走 Kode 的唯一生命周期**（创建 → 绑定会话/任务 → 状态 → 合回 → 清理），否则会出现无人认领、无法判断能否删除的目录。

不变量（实现必须守住）：

1. **唯一写入口**：Kode 自己的代码里，`git worktree add / remove / prune` 与 worktree 分支删除只允许出现在 `crates/kode-bridge/src/messaging/worktrees*.rs`。DSH、SpecOps、MCP 工具、GUI 一律调 bridge API。由 ratchet 测试强制（见 §8）。
2. **先记意图再动 Git**：创建与删除都先写持久化记录，Git 失败或进程崩溃后可恢复、可重试，不留无主目录。
3. **身份不随路径**：worktree 有不可变 `instance_id`；路径被复用时，旧记录绝不作用到新 checkout。
4. **外部 worktree 可见但不托管**：Maestro / shell / Claude Code 创建的 worktree 照常扫描展示（`is_kode_managed=false`），只有显式 `adopt` 后才进入托管与自动清理。

## 2. 现状（设计时的 2026-12-08 快照）

已有的好基础（保留，不重写）：`worktrees.rs` 的 ledger（`worktree-ledger` 文档）+ worktree 级 git config `kode.*` 双写；四层合并判定（MR → ancestry → `git cherry` → `merge-tree`）；`sync_primary` / `mr_only` 合回策略；`git worktree lock --reason kode:<session>`；`request_id` 幂等；TTL 后台清理与 prune；会话 turn 结束时的合回提醒；`worktreeParents` 侧栏归组。

问题：

| # | 问题 | 位置 |
|---|---|---|
| G1 | 三条各自为政的创建/删除路径 | DSH `integrations/dsh/src/worktree-api.js:162` 直接 `git worktree add`；SpecOps `apps/specops/src/domain/run.ts:425` add、`:1004` `remove --force` + `branch -D` |
| G2 | 创建非事务：`worktree add` 成功后 `lock_for` 失败直接 `?` 返回，留下无 ledger 的目录与分支 | `worktrees.rs` `create()` |
| G3 | 删除无意图记录，`git worktree remove` 中途崩溃留下半删目录；创建侧不知道某路径正在删除 | `worktrees.rs` `remove()` |
| G4 | 身份只有路径；同路径复用时旧 ledger 行/请求记录可能套到新 checkout | ledger 以 path 为 key |
| G5 | 新 worktree 是干净 checkout，没有 `.env`、`node_modules`，agent 进去跑不起来 | 无 |
| G6 | 无父子血缘（编排出的子 worktree）、无创建来源、无人类可读状态 | `Meta` |
| G7 | agent 只能通过 `kode_sessions_create(worktree=…)` 创建，无法列出/查看/写状态/删除 | `ext/session_tools.rs` |
| G8 | worktree 被注册成顶级 workspace（如 `~/.local/share/kode/worktrees/palm-tools/kode-win-ci-*`），侧栏失控 | workspace 注册 |

## 3. 数据模型

### 3.1 Meta 新增字段（ledger 行 + `kode.*` config 双写，均可选以兼容旧数据）

```
instance_id        String   创建/adopt 时生成的 UUID，不可变。config 键 kode.instanceId
parent_path        String?  父 worktree 路径（或主 checkout 路径）；仅用于归组与级联，不影响 Git
parent_instance_id String?  父的 instance_id；父路径被复用后据此判定血缘失效
source             String   desktop | dsh | mcp | bot | specops | adopted
comment            String?  agent/人写的单行状态（checkpoint），≤ 500 字符
status             String?  todo | in_progress | in_review | done
preserve_branch    bool     复用了已存在的本地分支时为 true，删除时不删分支
```

`created_at` / `task_id` / `owner_session_id` / `purpose` / `merge_policy` / `base_*` / `mr_*` 保持原样。

扫描输出的 `Worktree` 结构对应增加 `instance_id, parent_path, children: Vec<String>, source, comment, status, removal: Option<RemovalState>`。

### 3.2 身份校验

- ledger 行与 `requests[id]` 均记录 `instance_id`。
- 任何按路径命中 ledger 行的操作（scan 合并、cleanup、bind_owner、request 幂等返回）都比对磁盘 `kode.instanceId`；不一致（或磁盘缺失而行有值）视为**路径被复用**：旧行丢弃，新 checkout 按外部 worktree 处理。**设计修正**：仅当 checkout 目录确实存在时才做此判定；`git worktree list` 仍登记但目录已被删掉的 prunable 行必须保留 ledger（双写的意义就在于目录消失后仍有元数据），否则与现有 TTL/prune 行为冲突。另：`is_kode_managed` 改由身份（`kode.*` 元数据）判定，不再因路径位于 `effective_root_dir` 下就自动托管。
- 无 `instance_id` 的旧行：首次被 scan 时为 Kode-managed 的行补发 UUID 并写回 config（一次性迁移）。补充：`reconcile_identities` 在合并扫描结果前统一处理；config 写入失败则不写 row，下次扫描重试，避免出现"row 有身份、磁盘没有"的假身份。

## 4. 创建（事务化）

`create()` 改为分阶段，任何阶段失败都回滚到创建前：

1. 参数校验、幂等命中（命中时校验 instance_id）。
2. 选路径：在 `effective_root_dir/<repo-slug>/` 下取第一个**既不存在、也不在删除表中**的 `<leaf>[-n]`（G3 的冲突检查）。
3. 写 ledger `creating` 意图行（`state: "creating"`, instance_id, path, branch, 是否新建分支）。
4. `git worktree add`。
5. 写 config、lock、materialize（§6）、写 ledger 正式行，清除 `state`。
6. 失败回滚：`git worktree remove --force <path>`（若已登记）→ 若分支是本次新建则 `git branch -D` → 删 ledger 行。回滚本身失败时，行保留 `state: "create_failed"` + 错误信息，scan 展示，后台 `maintain` 重试回滚。

启动后 `maintain` 首轮：发现残留 `creating` 行（进程崩溃）一律按 6 回滚。补充：写 config / lock 失败也视为创建失败（原来只是告警或 `?` 直接返回）；回滚还会清掉"目录已生成但尚无 Git 登记"的半成品，并让 `maintain` 每轮都幂等重试未完成的意图行，而不只首轮。

## 5. 删除（意图表 + rename-aside）

GitHub 仓库（`github` 或 `origin`）优先检查目标主分支远端跟踪引用，缺失时使用本地主分支。直接祖先记为 `git_ancestor`。重写历史的 PR 必须同时满足 MERGED、目标主分支一致、PR HEAD 与本地 HEAD 相同、合入提交可从主分支到达。主检出未同步时保留 `merged_pending_sync`。其他仓库仍沿用原合入判定。

`merge_evidence` 为 null 或含 `source`、`pr_number`、`merge_commit`、`base_ref`、`head_ref_oid` 的对象。PR 来源根据父提交数量和末次提交的 patch-id 推断，单提交 rebase 可能与 squash 无法区分，按 squash 展示。推断不影响清理资格。每个仓库每分钟最多进行一次批量查询（至多 100 个 HEAD，每个最多 5 个关联 PR，超时 4 秒），查询失败或无匹配时仅采信直接祖先证据。

会话锁记录归属。未归档的在线会话以当前 cwd 判定占用，工作中的 execution_cwd 也受保护。idle 会话已有当前 cwd 时忽略旧 execution_cwd。在线运行时尚未发布任何目录时，暂时保护它拥有的工作树。

新增 ledger 区段 `removals`（与 `worktree-ledger` 同文档，由 `LEDGER_GATE` 保护），每条：

```
{ instance_id, path, repo_dir, branch, head, gitdir, trash_path?, force, requested_at, failure? }
```

流程（替换现在的 `remove()` 实现，保留其 dirty/unpushed/not_merged 判定与 `Force` 语义）：

1. 前置判定不变（`cleanable` / `Force`）。
2. 读取 `<path>/.git` 文件中的 gitdir、当前 HEAD，**写入 removals 记录**（先落盘）。
3. 重新核对会话占用、HEAD 和未提交改动，再执行 `git worktree unlock`（默认仅 `kode:` 锁）。解锁失败时停止。
4. 同卷 rename：`<path>` → `<parent>/.kode-trash-<uuid>`，记录 `trash_path`。rename 失败则退回直接 `git worktree remove`。
5. `git worktree prune`（登记项因目录消失被清掉），再校验 `worktree list` 不再含 `<path>`。
6. 递归删除 `trash_path`；始终保留分支（包括恢复旧删除意图时）；删除 ledger 行与 removals 记录。
7. 任一步失败：removals 记录写 `failure {message, failed_at}`，scan 中该 worktree 显示 `removal.failed`；**不自动无限重试**，`maintain` 只重试 4–6（目录已移走的部分），用户可经 cleanup 显式重试。

恢复时的安全校验（防止误删新 checkout）：只删除 `trash_path`；若原 `path` 又出现了 checkout，读取其 `.git` 的 gitdir，与记录的 `gitdir` 不同 → 视为新 checkout，绝不触碰。**设计修正**：`git worktree prune` 后在同一路径重新 `add`，Git 会复用同一个 `<common>/worktrees/<leaf>` 管理目录，gitdir 完全相同；因此还必须比对磁盘 `kode.instanceId` 与 removals 记录的 `instance_id`（缺失或不一致都算新 checkout）。

`create()` 选路径时跳过 removals 中的 `path`；`maintain` 启动时清扫 `effective_root_dir` 下**有 removals 记录对应**的 `.kode-trash-*`（无记录的不删，只告警）。补充：`removals` 以 `path` 为 key、记录内保存 `instance_id`，便于按路径查意图且不丢失身份；仅 `trash_path` 已写入（目录确实已挪走）的记录会被 `maintain` 自动重试，且每个记录最多 3 次，其余必须经 `cleanup` 显式重试。其它工具的锁只在 `confirm_discard` 时解锁；检测到新 checkout 时既不动原 `path`、也不删分支、不删该路径的 ledger 行（交给身份校验处理）。

## 6. 新 worktree 的物化（G5）

在 §4 第 5 步执行，读取**主 checkout** 的配置：

- `.worktreeinclude`（仓库根，与 Orca / Claude Code 同格式）：每行一个字面相对路径，`#` 注释、空行忽略；glob/取反跳过并告警。仅当该路径存在且被 gitignore（`git check-ignore -q`）时**复制**到新 worktree。预算：合计 2 GiB / 50,000 个条目，超出的条目跳过并告警。macOS 优先 `clonefile`（APFS），失败退回普通复制。
- `.kode/worktree.json` 的 `shared_directories: [..]`（≤100 条）：仅已存在且 gitignored 的目录，在新 worktree 创建**符号链接**指向主 checkout（Windows 先 junction）。适用于 `node_modules`、`.cache` 等可重建大目录。补充：还要求该相对路径在**新 worktree 侧**也被 gitignore，`node_modules/` 这种只忽略目录的模式不会忽略同名符号链接，此时跳过（`link_not_ignored`）以免把新 checkout 弄脏；链接不计入复制预算。
- 物化失败不导致创建失败，结果放进返回值 `materialize: {copied:[], linked:[], skipped:[{path,reason}]}`。
- 不在本期执行 setup 脚本（涉及命令信任，后续单独设计）。

## 7. 血缘、来源与状态（G6）

- `CreateInput` 新增 `parent_path?`、`source?`；`kode_sessions_create` 的 worktree 选项新增 `parent: "current" | "none"`，默认：调用者 cwd 位于某个 Kode-managed worktree 内时取该 worktree 为父，否则父为主 checkout。补充：`parent_path` 省略＝主 checkout，`"none"`＝无血缘；父若是 linked worktree 必须有 `instance_id`，否则拒绝（无法判定断链）。`source` 不设默认值以免给旧数据凭空加来源；`kode_sessions_create` 传 `mcp`，`adopt` 写 `adopted`，`adopt` 还置 `preserve_branch=true`（分支不是 Kode 建的，绝不删）。
- scan 计算 `children`；父的 `parent_instance_id` 不匹配时视为断链（不归组、不级联）。
- 清理：`cleanup` 对带子孙的 worktree 默认拒绝（`skipped: has_children`），传 `include_descendants: true` 时先子后父逐个按 §5 删除；自动 TTL 清理永远跳过仍有子孙的父。补充：级联用后序遍历并带路径去重/环保护，重复候选只删一次；`include_descendants` 对单路径与批量都可用，但 `confirm_discard` 仍只允许单路径。
- `worktreeParents`（session-index）继续负责会话归组；新 worktree 不再注册为顶级 workspace（G8）：DSH/GUI 创建后只写 `worktreeParents`，并提供一次性迁移把已注册为 workspace 且 `linked_root` 命中 Kode-managed worktree 的条目折叠到其主项目下。

新增 API：

```
POST /api/v1/messaging/worktrees/set     {worktree_path, comment?, status?, parent_path?|null}
POST /api/v1/messaging/worktrees/adopt   {worktree_path, purpose?, merge_policy?}   外部 → 托管（写 instance_id、source=adopted）
```

`set` 只改显式传入的字段；comment 必须是无控制字符的单行且 ≤500 字符，status 只允许 `todo|in_progress|in_review|done`；`parent_path: null` 或 `"none"` 清除血缘。主 checkout 不可 `set`/`adopt`。

## 8. Agent 工具（G7）与强制

MCP（`ext/session_tools.rs`，与 `kode_sessions_*` 同权限模型）：

| 工具 | 说明 |
|---|---|
| `kode_worktrees_list` | 当前仓库（默认取调用者 cwd）的 worktree 列表，精简字段 |
| `kode_worktree_show` | `worktree: "current" \| <path>` 详情：lifecycle、merge_evidence、dirty、children、comment/status |
| `kode_worktree_set` | 写 comment/status（checkpoint 模式；工具描述里写明"先读再写，保留仍有效的人写内容"） |
| `kode_worktree_cleanup` | 删除单个或可清理集合；破坏性参数（`confirm_discard`）仍只允许单个路径 |

`kode_sessions_create` 注入给子会话的提示词补一句：完成阶段性工作后用 `kode_worktree_set` 更新 comment/status。补充：`kode_worktree_set` 工具只暴露 comment/status（reparenting 走 HTTP `set`）；`kode_worktree_cleanup` 暴露 `worktree` 单路径、`repo`、`confirm_discard`、`discard_ignored`、`include_descendants`、`prune_only`。

强制（不变量 1）：在 `worktrees_tests.rs` 增加 ratchet 测试，扫描 `crates/`、`apps/`、`integrations/` 下的 `.rs/.ts/.js/.svelte` 源码（排除测试文件与 `worktrees*.rs`），出现 `worktree add|remove|prune`（含 `'worktree', 'add'` 这类参数数组写法）即失败。补充：白名单是 `crates/kode-bridge/src/messaging/worktrees.rs` 与 `worktrees/*.rs` 子模块，以及两个离线 fallback 文件 `integrations/dsh/src/worktree-local.js`、`apps/specops/src/domain/worktree-local.ts`；`dist/`、`node_modules/`、`public/`、`target/` 与测试目录不扫描。

## 9. 调用方改造（G1）

- **DSH**：`worktree-api.js` 的创建改为调用 `/api/v1/messaging/worktrees/create`（已有 `backendClient`），删除本地 `git worktree add` 与 `prune`；保留 inspect（只读）。`session-create.js` 传 `source: "dsh"`。**设计修正**：DSH 的 404/离线回退与 `prune` 回退现有测试仍要覆盖，因此移到 `src/worktree-local.js` 并加入 ratchet 白名单（与 SpecOps 同策略），`worktree-api.js` 本身只剩 bridge 调用；`createWithFallback` 也显式传 `source: "dsh"`。
- **SpecOps**：`run.ts` 的 add/remove 改走 `KodeClient`（`KODE_BRIDGE_URL`/`KODE_BRIDGE_TOKEN` 已存在）：创建传 `branch=specops/run-<id8>`、`base_ref=<baseCommit>`、`merge_policy=mr_only`、`source=specops`、`purpose=<run title>`；`cleanupRun` 改调 cleanup（单路径、`confirm_discard: true`）。`worktree_path` 采用 bridge 返回值，不再自己拼平台缓存路径。无 bridge 环境（独立运行/测试）保留现有本地 git 实现作为 fallback，放在单独文件并加入 ratchet 白名单。
- **GUI 设置页**：`IntegrationSettings.svelte` 不变；扫描页（若有）显示新字段即可。
- **workspace 折叠迁移**：`fold_registered_workspaces` 遍历 `workspaces` 表，对 `linked_root` 命中带 `instance_id` 的 Kode-managed worktree 的条目，按 ledger 的 `primary_path` 找到主项目 workspace，写 `session-index.worktreeParents[child] = parent`；一次性由 `maintain` 首轮触发（ledger 的 `migrations.worktree_workspaces` 标记），并提供 `POST /api/v1/messaging/worktrees/migrate-workspaces` 显式重试。找不到主项目 workspace 时跳过，绝不删除任何 workspace 条目。

## 10. 分期与验收

| 期 | 内容 | 验收 |
|---|---|---|
| P1 | §3 数据模型 + instance_id 迁移；§4 事务创建；§5 删除意图表 | Rust 测试：创建中途失败无残留；删除在 rename 后"崩溃"再 maintain 能收尾；路径复用不误删新 checkout |
| P2 | §6 物化 | 测试：gitignored 文件被复制、tracked/缺失跳过、预算生效、shared 目录为 symlink |
| P3 | §7 血缘/来源/状态 + set/adopt API；§8 MCP 工具 | 测试：有子孙时默认拒删、级联顺序先子后父、断链不归组 |
| P4 | §9 DSH/SpecOps 改道 + §8 ratchet + §7 workspace 折叠迁移 | ratchet 测试通过；DSH 现有 `worktree-lifecycle.test.js`、SpecOps 测试通过 |

约束：遵守仓库规则——不跑 `cargo fmt --all`，只格式化改动文件；commit message 用英文；不加 AI co-author。

## 11. 完成 → 清理（会话收尾闭环）

§1–§10 描述了 worktree 自身的生命周期；本节描述它如何与会话生命周期接上。
实现分布在 `session_lifecycle.rs`、`worktrees.rs` 与 `worktrees/removal.rs`，两边的后台维护各自运行，
共享 `workbench.sqlite` 的 `session-lifecycle`、`workspaces`、`session-tree`、`worktree-ledger` 文档。

### 11.1 完成信号

- 子会话回报「状态：完成」、看板任务 `done`/`cancelled`、父会话归档，都会把绑定会话显式写成
  `session-lifecycle` 的 `Done`（`mark_done` / `note_task_finished` / `note_archived`，revision CAS + 别名展开）。
- 同一次 `settle_after_completion` 调用 `maintain` → `plan` → `apply` → `release_processes`：
  `Done` 且仍在线的会话得到 `done_release`（停进程、保留 transcript），`cascade` 把子会话归档，
  归档 id 追加到 `workspaces.global.archivedSessionIds`。
- 释放命令带 `reason: "lifecycle"`，总线的 `session.exited` 被 `ext/projector` 标记为 suppressed；
  watch 侧 `is_lifecycle_exit` 也会跳过。归档不再刷「会话「x」结束了」通知，自然退出仍会通知。

### 11.2 已合入判定

`session_lifecycle::Worktree` 用 `WorktreeState` 区分三种状态，不再用一个 bool 混着表达：

| `WorktreeState` | 来源 | 会话决策 |
| --- | --- | --- |
| `Merged` | `synced` / `clean` / `merged` / `merged_pending_sync` / `cleanable`，且无未提交、未推送改动 | `safe_to_close()` 通过；产生 `CleanupWorktree` 建议动作 |
| `Dirty` | `dirty` / `dirty_count` / `unpushed_count` 非 0 | 只 `Remind`，既不关闭也不归档 |
| `Unmerged` | `active` / `pushed` / `mr_open` 等 | 只 `Remind` |

`worktree_from_scan_row` 是唯一的映射入口，单机两个 win-ci 会话之所以卡住，正是因为最彻底的 `synced`
与「本来就没改动」的 `clean` 没被算作已合入。

### 11.3 自动清理的力度与等待期

- `worktrees::maintain` 只对 `cleanable`、`is_kode_managed`、无子孙的 worktree 用 `Force::Ignored`
  调用 `removal::remove`。`target/`、`node_modules` 这类 gitignored 构建产物随 rename-aside 的
  `.kode-trash-<uuid>` 一并删除；`Force::None` 仍用于显式 `cleanup`，`Force::All` 只留给 `confirm_discard`。
- `finished_owners` 从 `session-lifecycle`、`workspaces.archivedSessionIds`、已关闭的看板任务与
  `session-index` 别名判定主人会话已完成。已合入且有已完成 owner 的 worktree 立即回收，不等 72 小时；
  `worktree_cleanup_ttl_hours`（默认 72，1..720）只留给无人认领的 worktree。
- 有未提交或未推送改动时 `cleanable=false`，自动清理仍然拒绝；只有显式 `confirm_discard` 才能丢真实工作。

### 11.4 验收

`cargo test -p kode-bridge -- --test-threads=1` 覆盖四种以上 lifecycle 取值、带 `target/` 的自动清理、
有未提交/未推送改动仍拒绝、完成信号的立即级联/归档、归档不产生结束通知；
`docs/arch/worktree-lifecycle.md` 的 §5 `Force` 语义与 §10 TTL 策略以本节为准。
