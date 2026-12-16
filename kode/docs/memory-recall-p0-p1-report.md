# kode-memory（mem）P0 + P1 修复前后使用状态对比报告

日期：2026-12-16 · 分支：`kode/fix-kode-memory-p0-p1-7470ef`
所有对比在 `~/.kode-memory` 的**只读复制到 `/tmp` 的副本**上完成；线上 `~/.kode-memory` 未被写入。
修复前二进制由 `git archive HEAD` 导出并单独编译（`/tmp/kode-memory-head-target/debug/kode-memory`），
修复后二进制为当前 worktree 编译产物；数据副本分别为 `/tmp/mem-before`（原样）与 `/tmp/mem-after`（已应用新迁移/回填）。

## 1. palm-tools 可见记忆数量与 Scope 分布

| 指标 | 修复前 | 修复后 |
|---|---|---|
| `project:palm-tools` 活跃事实 | 74 | **180**（+106，+143%） |
| `project:kode`（Cargo workspace 分裂 Scope）活跃事实 | 106 | **0**（全部归并） |
| 孤儿 worktree 命名 Scope 中残留事实 | 5 | 3（2 个歧义 Scope 需显式 `--alias`，见 §6） |
| `projects.sqlite` 绑定行 | 39 | **16** |
| 其中 worktree 路径绑定（孤儿 Scope 来源） | 22 | **0** |
| 前三大 Scope（活跃） | maestro 270 / kode 106 / x 77 | maestro 271 / **palm-tools 180** / x 77 |

自动执行：`migrate-scopes --dry-run` 预览 25 条别名、120 条事实迁移、23 条注册表清理；
`migrate-scopes --with-metadata` 应用后再次 `--dry-run` 返回 0 条，幂等性由
`tests/recall_regressions.rs::scope_migration_merges_worktree_and_subdirectory_scopes_idempotently` 锁定。
代码层面：`project_identity.rs` 现在以 Git Common Root（`gitdir:` + `commondir`）为默认 Scope，
只有 `.kode-memory-scope` 标记文件才产生独立子项目；标准/Kode 托管 worktree（含 `.git` 已清理、
子目录、失效绑定）统一归一到主仓 Scope，不再生成 `project:kode-*` 孤儿绑定。

## 2. applies_to / subsystem 覆盖率

| 指标（活跃 632 条） | 修复前 | 修复后 |
|---|---|---|
| `applies_to` 非空 | 0（0.0%） | **56（8.9%）** |
| `subsystem` 非空 | 0（0.0%） | **56（8.9%）** |
| `backfill-metadata --dry-run` 剩余待回填 | — | **0**（幂等） |

新提议走 `propose_with_details` 的自动派生（evidence 与正文反引号路径 → glob + subsystem），
存量走 `backfill-metadata`；路径加权因此从「完全未激活」变为可参与 BM25(1.5) / `path_match` / `subsystem_hit` / 启动快照 `subsystem_bonus`。
覆盖率上限受「正文里确实存在路径引用」约束，不会凭空造元数据。

## 3. 真实历史查询回放：零命中率

`metrics.jsonl` 按设计**不存 query 文本**（只有 `scope/top_k/ts`），因此无法逐条重放原始 query；
这里用近 30 天真实会话日志抽取 240 条用户 prompt 作为可复现查询集，并按 `metrics.jsonl` 的真实 scope 分布回放。

| 回放口径 | 修复前 | 修复后 | 变化 |
|---|---|---|---|
| 原始 `metrics.jsonl` 近 30d（231 次 search）零命中 | **79 / 231 = 34.2%** | — | 基线 |
| 240 条真实 prompt，`--scope project:palm-tools`，Top-3 | 75 / 240 = **31.2%** | 49 / 240 = **20.4%** | **-10.8pp（相对 -34.6%）** |
| 同上，仅换新版检索代码（旧数据） | 31.2% | 28.3% | 代码贡献 -2.9pp |
| 同上，新版代码 + 新数据 | 31.2% | 20.4% | Scope 合并贡献其余 -7.9pp |
| 按 231 个真实 metrics 事件的 scope 分布加权 | 45.5% | **42.4%** | -3.1pp |
| 240 条真实 prompt、不限 scope | 6.7% | 6.7% | 无回归（0 条退化为零命中） |

主 Scope 回放中 **26 条**由零命中变为 Top-3 命中，**0 条**由命中退化为零命中。改善样例：

| 真实 prompt（截断） | 新 Top-3 fact / score |
|---|---|
| 加一个配置，开启后走远端查询…部署这个版本测试远端 | `01M5GSVPTW…` 0.436 / `01KXSTV2…` 0.428 / `01KVMDBY…` 0.400 |
| 伙伴 skill 的 UI 优化 padding 和展示效果 | `01KY6T8G…` 0.434 / `01KWVPCJ…` 0.395 / `01KVX2BP…` 0.383 |
| cmd+w 不要直接把应用退出…跟 VSCode 一样 | `01KVD9SD…` 0.362 / `01KWM55Z…` 0.331 / `01M88XTE…` 0.281 |
| 加个入口配置，让别人也能处理 | `01KWKEMC…` 0.429 / `01KVX8S0…` 0.320 / `01M4FAYD…` 0.282 |

修复后用 `baseline_recall` 重放 190 条事实、119 条正样本和 20 条负样本。正样本零命中 0 条，负样本「部署 Kubernetes ingress 需要哪些配置」已正确返回空结果。

| 指标 | `0ca6472e` | 修复后 |
|---|---:|---:|
| Top-1 | 104/119（87.4%） | 113/119（95.0%） |
| Top-5 | 117/119（98.3%） | 119/119（100.0%） |
| 负样本正确返回空结果 | 19/20（95.0%） | 20/20（100.0%） |

`tests/baseline/real_world_queries.jsonl` 的 20 条长句、中英混用和同义词问题实测 **Top-1 20/20、Top-5 20/20、零命中 0**。

## 4. 启动快照与静默自动推送（TUI + DSH）

通过真实 `kode-memory-mcp` stdio 调用 `memory_context` 测量（同一份副本、同一会话身份）：

| 路径 | 修复前 | 修复后 |
|---|---|---|
| 启动快照条数 / 字节 / kind 分布 | 6 条 / 1216B / invariant×6（同质化，无完整 title） | 6 条 / 1139B / invariant×2 + preference×4，完整 `title：首句` |
| 启动快照预算上限 | 1400B、160 字节硬截断 | **2400B**、完整首句/句子边界截断、单行 ≤420B |
| 任务感知（`query` + `current_path`）快照 | 5 条 / 1106B | **6 条 / 1453B**（invariant×2 + gotcha×4） |
| TUI PTY 启动上下文 | `memory_context(scopes, None, None, 6)` | 追加 launch hint（`system_prompt` 前 256 字）+ `active_paths(cwd)` 首个 git 改动文件作为 `current_path` |
| DSH 首条任务消息 | `.trim().slice(0,160)`，relay 包装前缀吃掉预算 | `extractTaskKeywords`：去停用词/模板噪声、中英混排非重叠短语；示例输出 `worktree kode-memory applies_to 独立 完整落地 召回修复 补齐 路径加权` |
| DSH `current_path` | 未传 | `inferCurrentPath(messages,cwd)` 从本轮消息抽取工作区相对路径并传给 `memory_context` / `memory_search` |
| TUI 自动推送（`UserPromptSubmit` hooks，60 条真实 prompt） | 无 | **27/60（45%）** 触发，平均 587B、≤3 条 gotcha/invariant，`score≥0.42` + `confidence≥0.75`；同一会话同一 prompt 第二次 **静默** |
| DSH 自动推送 | 无 | 每轮 `maybeAutoRecall`（1.5s 超时、会话级 seen Set、阈值/种类过滤、≤3 行、失败静默）；单测覆盖去重与阈值 |

阈值说明：词法打分在本库实际饱和于 ~0.5，字面 `score>=0.60` 会让几乎所有相关规则失效；
因此采用经离线基准校准的 `0.42` + 置信度下限 `0.75`，保持「零噪音」而非字面 0.60。

## 5. 运行态配置自愈 dry-run 核验清单

`kode-memory heal-runtime --dry-run`（只读）在本机检出 14 项；以下为会被通用逻辑自动修复的类别
（实际 GUI 启动时 `install_managed_hooks` → `heal_hook_commands()`，
`spawn_startup_probe` → `migrate_existing_runtime_config()` 执行；Codex 正常当前路径不做命令刷新，保持 `trusted_hash`）：

| Backend | 检出问题 | 通用修复动作 |
|---|---|---|
| Codex | `~/.codex/hooks.json` 4 条命令指向 `/Applications/.kode-update.0QB9Jt/previous.app/...` | 升级残留识别 → 原地刷新为当前 bundle 的 `kode-memory codex-hook` |
| TCodex | `~/.tcodex/hooks.json` 同上 4 条；`~/.tcodex/config.toml` 旧 checkout target/debug 路径、缺 `env_vars` | 刷新命令 + 官方 CLI 重配 + 7 个隔离变量补齐 |
| Claude/TClaude | `~/.tclaude/.claude.json` 指向旧 `.app` 的 `kode-memory-mcp` | stale MCP 命令刷新（非托管同名 server 不碰） |
| CodeBuddy / Cursor / Antigravity | JSON 配置过期 sidecar 路径；Antigravity 缺 4 个 `${env:KODE_*}` 透传 | `merge_into_json_config` 命令刷新 + 隔离环境变量补齐 |
| 全局 | `headless_mcp.rs` 原缺 `KODE_GUI_PROCESS_ID` 与 antigravity 注册 | 与 `hook_setup::ISOLATED_MCP_ENV` 单一常量表统一，headless 也覆盖 antigravity |

其他 P0 断层修复：`install_managed_hooks` 去掉对 `~/.tcodex/hooks.json` 的重复注入；
`codex_hook` 的 `Stop` 补 `relay_to_kode`，守门员识别 `mcp__kode__*` 聚合工具名；
`prompt.rs` 补 antigravity；`cursor_hook` 补 `KODE_MEMORY_ENABLED=0`；
`kode-bridge` headless 挂载 `aggregate_recall_30d()`（含 `recall_seen` 清理）周期任务。

## 6. 需要用户确认才执行的线上命令

以下命令**尚未**对真实 `~/.kode-memory` 执行；仅 `/tmp` 副本实测通过：

```bash
# 只读预览
kode-memory migrate-scopes --dry-run --json
kode-memory backfill-metadata --dry-run
kode-memory heal-runtime --dry-run

# 应用（两个歧义孤儿 Scope 需按实际仓库确认后显式映射）
kode-memory migrate-scopes --with-metadata \
  --alias project:kode-cloud-relay-messaging-fe0214=project:palm-tools \
  --alias project:kode-dsh-cold-startup-392527=project:palm-tools

# 幂等复核：应返回 0 条变化
kode-memory migrate-scopes --dry-run
kode-memory backfill-metadata --dry-run
```

歧义原因：注册表里 `palm-tools`、`x`、`yt-aikit` 三个仓都使用 `kode-<用途>-<hex>` worktree 命名，
代码拒绝在没有证据时把这两条事实猜测归并，而是列为 `ambiguous_scopes` 交由 `--alias` 显式确认。

## 7. 验收与已知环境问题

- `cargo test -p kode-memory`：233 单测 + 8 context_policy + 8 e2e + 4 proposal_paths + 5 recall_regressions + 2 baseline（1 ignored）+ 2 concurrent，全绿。
- `cargo test -p kode-engine memory -- --test-threads=1`：25 passed（含新增 config/prompt/hook 一致性用例）。
- `cargo test -p kode-bridge -- --test-threads=1`（`env -u KODE_GUI_RUNTIME`）：634 passed / 1 个并发锁竞争用例，单独复跑通过；未加 `env -u` 时 6 个用例因 Kode GUI 会话继承 `KODE_GUI_RUNTIME=1` 触发已知的 runtime lease 冲突（仓库测试注释已记录此环境泄漏）。
- DSH `node --test` memory 套件：28 项（26 pass / 2 skip）；全量 1421 项中 3 项失败：2 项因测试机缺可选依赖 `@deepseek-ai/dsh-session-persistence-jsonl`，1 项为未改动 CSS 断言（`:has([data-device-scope="remote"])…footArea`），与本次改动无关。
- 编译无新增 warning（`kode-bridge` 既有 2 条 dead_code warning 保持不变），未运行 `cargo fmt --all` / `./run.sh fmt`，未添加任何 AI co-author trailer。
