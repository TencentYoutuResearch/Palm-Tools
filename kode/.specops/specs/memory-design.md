---
schema_version: 1
id: memory/design
kind: spec
title: kode-memory design — project-level gotcha & experience pooling
status: active
verifies:
  - rust
  - specops
paths:
  - crates/kode-memory/src
  - apps/gui/src-tauri/src/memory.rs
---

# kode-memory 设计文档(v1)

> **目标读者**:接手 / review / 实现 kode-memory 的人(包括未来的你或 LLM)。
>
> **本文是设计共识**。落地前先 review 这一份,有疑问改这里、不要改散落到各处的代码注释。
>
> 2026-12 的实现覆盖桌面、DSH、Rust bridge 和托管 stdio MCP。早期里程碑与接入记录保留在 §7、§12。当前契约见 §3 至 §6、§8 和 [Git 同步说明](./memory-git-sync.md)。

## 0. TL;DR

记忆池保存可复用的工作约束、排错经验、做法及经确认的偏好。提案按来源分档：用户在真实消息里说出的规范、纠偏和拍板结论直接入库并可一键撤销；Agent 推断的经验先进入 14 天观察池，跨会话再次出现或被确认有用后转正；`shared` 规则、高危动作和要推翻所有者批准的核心规范仍然必须人工审核。正式记忆有独立 ID，替换和废弃保留历史。启动时 DSH 可直接提供已审核的短摘要，其他集成通过提示或 hook 引导 Agent 调用 `memory_context`。摘要仅供参考，不能覆盖用户指令。工作时仍需结合模块、相对路径及报错主动检索。详见 [体验步骤](./memory-quickstart.md)。

## 1. 为什么要做这个

### 1.1 现状问题

1. **跨 agent 知识孤岛**:tab1 的 codebuddy 调出来的 PTY 死锁根因,tab2 的 claude 改 reader.rs 时看不到。kode 既然是 tab 编排器,天然有"统一记忆层"的物理基础。
2. **跨会话遗忘**:用户告诉 codebuddy "别给默认 args 加 positional",一周后开新会话又得说一遍。Claude Code 的 `CLAUDE.md` 解决了一部分,但粒度粗、不可被 LLM 增量更新、不可被结构化检索。
3. **经验流失**:调试中"原来这个不行"的发现,如果不立刻写到代码注释里,过两周就忘了。memory 是无处可写但需要被记住的兜底。

### 1.2 为什么是现在做

kode v0.2 已经把 PTY / session / config 抽到 `kode-core`,从 TUI 切到独立 GUI(见 ROADMAP)。这次重构是把 kode 从"tab 管理器"升级成"agent 编排器+共享大脑"的最佳时机 —— 内置 memory daemon 是这个升级的核心组件。

## 2. 严格的范围圈定

### 2.1 进入 memory 的内容(✅)

- **项目级架构约束**(`scope: project:<slug>`)
  - 例:"PtyHost::kill 必须用 `clone_killer()` 拿独立句柄"
- **项目级踩坑教训**
  - 例:"codebuddy 命令的第一个 positional 是 prompt,不能给默认 args 加"
- **跨项目通用模式 / 经验**(`scope: shared`)
  - 例:"macOS PTY 在某种 fork 模式下会丢 SIGCHLD"
- 与代码 / 注释 / 文档相比"无处可写但需要被记住"的元知识

### 2.2 不进入 memory 的内容(❌)

| 类型 | 应该放哪 |
|---|---|
| 未经用户确认的偏好推断 | 不落盘。明确的长期约定可作为 preference 提审 |
| 当前会话状态 / 上下文 | agent in-context |
| 代码 API 用法 / 库文档 | RAG / docs / 代码本身 |
| TODO / 任务清单 | TaskCreate |
| Agent 思考过程 / 中间结果 | 会话 trace |

### 2.3 LLM 在写之前必须自问的 4 个问题

某条要写入的内容,过不了这 4 个 yes/no 就不应该写:

1. 下次再发生类似情况,我会想知道这个吗?(no → 别写)
2. 这个东西放在代码 / 文档 / 注释里更好吗?(yes → 别写,去那里写)
3. 这是事实还是猜测?(猜测 → 要么不写,要么标 confidence ≤ 0.5)
4. 未来这条会很快被推翻吗?(会 → 加 ttl_days,或干脆别写)

这 4 个问题应该出现在 agent 调用 `memory_propose` 时的 prompt 里。

## 3. 关键设计决策

### 3.1 为什么是 agent 提议 + 用户审核(而不是 agent 直接写)

直觉是"让 agent 自由写,反正可以检索"。错的。低门槛 → 池子很快被低质量内容稀释 → 检索召回率下降 → 用户失去信任 → 系统死亡。

所以写入按**来源**分档,而不是一律等用户点确认(2026-12;此前的提议全部进入待审,实测约 19 条/天、近一半被驳回):

| 档位 | 去向 | 内容 | 退出方式 |
|---|---|---|---|
| Tier 0 | 不写入 | 凭据与高熵串、转述的会话消息与通知、一次性 run id / 临时路径 / 未完成工作、单次 PR 或提交摘要、工具自带报错、只以配置或文档为依据的"规范" | `error: excluded`,只记录原因 |
| Tier 1 | `facts/`,`review_mode: auto_committed` | 用户在真实消息里说出的规范、纠偏,以及对伙伴所提决策的结论;项目与伙伴作用域同样适用 | 所有一键 Revert,恢复被它替换的旧条 |
| Tier 2 | `staged/`,14 天 | agent 或自动提炼推断出的经验 | 跨会话二次复现或 `useful=true` 转正;到期未复现归档;`useful=false` 立即淘汰 |
| Tier 3 | `pending/` | `shared` 规则、高危动作(远端主机、删数据、免审合入与发版、对外群发、权限放开、证书密钥)、要推翻所有者批准的核心规范、同题双向矛盾、所有者或 agent 明确要求审核的草稿 | 用户审核:approve / edit-then-approve / reject / blacklist |

- **agent 不能自行决定一条推断进入已审核池**:它的 `memory_propose` 与自动提炼都走 Tier 2。模型输出不能携带来源信号,`trigger_source`、`quote`、`topic_key` 只由宿主填写。
- **用户原话是确认本身**。宿主从真实用户消息中读取规范与决策,话题收敛后才写入,见 §5.3;模型不参与改写。
- **无法判定归属时不写入 `shared`**。作用域按 `project → bot → shared` 解析:没有项目的记忆归入伙伴作用域。用户原话在项目和伙伴作用域里同样直接入库——伙伴的主会话没有项目,用户的规范、纠偏和拍板大多发生在这里;agent 的推断在两种作用域里都只进入观察池。`shared` 永远需要审核。
- 观察池中的记忆可以搜到(排序 ×0.65)但不进入启动快照,也不自动召回;它不占待审名额,不改变待审数量,因此不点亮红点。

### 3.2 为什么用能量预算制(而不是硬限额或 TTL)

要防止 agent 提议泛滥让用户疲劳,有几种方案:

| 方案 | 优 | 劣 |
|---|---|---|
| 硬限额(每会话最多 N 条) | 简单 | 卡死好 agent,养肥差 agent |
| TTL 自动过期 | 用户压力小 | 反馈环断,agent 学不到对错 |
| **能量预算(选)** | 自适应、有反馈环 | 实现复杂一点 |

每个作者共享 15 点，6 小时从零恢复到上限。并发进程通过同一账本锁读取最新值后写回。余额不足 1 点返回 `out_of_energy`。

| 行为 | 能量变化 |
|---|---|
| 预扣(所有提案) | −1 |
| 进入待审(Tier 3) | 再 −2,共 −3 |
| 进入观察池(Tier 2) | 退回 0.5,共 −0.5 |
| 自动入库(Tier 1) | 共 −1 |
| 重复、合并、排除、校验失败或写入失败 | 退回预扣 |
| 通过或编辑后通过 | 退还该草稿的入库成本(手动草稿 1,分档草稿 3) |
| 拒绝 | 额外 −0.5 |
| 拉黑 | 额外 −2 |
| 撤销一条自动入库 | −4,并暂停该作者 24 小时 |

所有 `auto_digest:<会话>` 共用一个能量桶,自动提炼的总速率因此有上限。

### 3.3 项目和会话身份

- 由宿主绑定作者、会话及项目。默认读当前工作区、关联 Bot（若有）和 shared。显式 scope 只能缩小范围。提议默认进入首选作用域。
- 主仓和关联 worktree 按 Git 公共目录归一。独立仓库、子模块和显式 `.kode-memory-scope` 是边界，仓内 Cargo 等工作区文件不另建作用域。项目路径和名称映射仅存入本机 `.kode/projects.sqlite`。
- 路径可验证的旧项目作用域参与读取和查重。提议与替换仍在会话授权的写入范围内。缺少归属证据的旧作用域保留原状。所有者可以通过 `migrate-scopes --dry-run` 检查映射、待审数量和冲突，使用 `--alias` 明确指定项目间的映射。迁移及元数据回填预览均不执行索引恢复。
- 同名工作区首次绑定沿用原名称，后续冲突追加稳定路径摘要。旧库中混在一起的事实须由用户区分。在多台机器上共享同名的多个项目时，应先核对作用域。
- Agent 的详情、关系、反链、反馈和最近列表均校验作用域。stdio 重启后优先复用宿主生成的用量会话 ID，旧入口缺失时使用本次进程的唯一标识。
- Git 同步的 Markdown 对仓库读者可见。`sync_pending` 默认关闭。详细规则见 [Git 同步说明](./memory-git-sync.md)。

### 3.4 为什么是 markdown + frontmatter(而不是 JSON / DB-only)

- **人类可读**:用户在 kode UI 之外用 vim 也能看 / 改
- **git-friendly**:diff / blame / merge 都是文本工具老本行
- **LLM 友好**:agent 直接读到的就是它熟悉的 markdown 格式
- **可审计**:每条 fact 一个文件 → 改动历史清清楚楚

## 4. 数据模型

### 4.1 目录布局

```text
~/.kode-memory/
├── vault/
│   ├── facts/               已入库，按 frontmatter 中的 ID 标识
│   ├── staged/              观察池，二次复现或反馈后转入 facts/
│   └── pending/             提议及理由
└── .kode/
    ├── archive/rejected/    拒绝记录
    ├── index.sqlite         可重建的全文、关系和用量索引
    ├── projects.sqlite      项目绑定，须备份
    ├── budget.json          本机作者账本
    ├── metrics.jsonl        仅追加的本地事件
    └── sync.json            Git 设置
```

### 4.2 Fact 文件格式

```markdown
---
id: 01HXYZ7K8M2QABCDEF
author: codebuddy
session: 8f3a-...
scope: project:kode
created: 2026-06-02T10:00:00Z
confidence: 0.9
tags: [pty, deadlock, gotcha]
supersedes: null
ttl_days: null
deprecated: false
---
PtyHost::kill 必须用 clone_killer() 拿独立 kill 句柄。
原因:reaper 和 killer 同时持 Mutex<Child> 会死锁。
验证:cargo test pty::tests::kill_during_wait
```

字段说明:
- `id`:ULID,可排序、文件名安全、26 字符
- `author`:agent 名(`codebuddy` / `claude` / `user`)
- `scope` 可为 `project:<slug>`、`bot:<id>` 或 `shared`。
- `confidence` 范围为 0 到 1。检索结合正文、标题、标签、适用路径、时效与帮助反馈。
- `supersedes` 指向同作用域内仍有效的旧条目。审核通过后原文保留并标记废弃。
- `paths_inferred: true` 表示由正文或证据推断的路径，仅用于排序。显式声明和缺少该标志的历史路径仍限制自动注入。主动搜索可返回范围外条目供检查。
- `evidence`、`contributors`、`applies_to`、`subsystem`、`ttl_days`、`last_verified_at` 都兼容缺失。证据和贡献者可随正式条目进入 Git，需要用户审阅。
- `review_mode` 记录入库方式:`reviewed`(默认,所有者审核)、`auto_committed`(自动入库,可撤销)。观察池中的笔记位于 `staged/`,值为 `staged`。
- `trigger_source`、`topic_key`、`quote`、`observations`、`staged_at`、`auto_committed_at` 由宿主填写,说明一条自动入库的记忆从哪里来、被哪些会话确认过;它们随笔记进入 Git,内容不含用户消息以外的文本。

### 关系闭环与升级迁移（2026-09）

- 文件仍是关系的唯一事实源：`related`、`contradicts`、`supersedes` 写在发起方 fact frontmatter；SQLite `links` 只是可重建索引。
- API 展示语义：`related` / `contradicts` 从任一端读取都返回 `direction=symmetric`；`supersedes` 返回 `outgoing` / `incoming`，避免把替换关系误画成无向边。
- `memory_search` 每个 hit 最多附带 2 条一跳 `relations` 摘要；`memory_read` / GUI detail 返回完整一跳关系。MCP 从搜索关系继续读取时传 `from_id`，GUI 点击关系时自动记录 `relation_followed`。
- 提议阶段无论 `force` 或 `supersedes` 都运行候选关系发现；审核界面允许确认、增删 `related` / `contradicts`。已批准的历史 fact 可在 Browse detail 中直接编辑这两类关系。
- 指标闭环使用 `relation_suggested`、`relation_accepted`、`relation_followed`，用于分别衡量曝光、确认和真实沿边访问。状态卡的 7 天 relation usage = followed / accepted；重复访问会重复计数，因此它是使用强度信号而非唯一用户转化率，允许超过 100%。
- 升级不批量改写 vault：启动 reconcile 会从所有现有 frontmatter 幂等重建 `links`，旧 `links:` 字段按既有兼容逻辑迁到 `related`。无关系的历史 fact 保持原样，由详情 picker 按需补链，避免自动生成错误知识边。
- Kode Memory 的 MCP/hook 仅在 Kode 启动 CLI 时注入的 `KODE_HOST` 运行上下文中启用；用户在外部直接启动相同 CLI 不会隐式启动或写入 Kode Memory。
- `ttl_days` 在查询和读取时计算。新提议从批准时起算，复核后从最近复核时间起算。旧记录缺少验证时间时按创建时间计算。

### 4.3 存储与恢复

`MemoryStore::open` 和拉取后的 reconcile 从 Markdown 更新索引。以 ID 识别内容和文件名变更，刷新全文与关系，保留近 30 天用量。重复 ID 或无法解析的已知事实会中断重建，报告相关文件并保留上次完整索引。普通无 frontmatter 笔记跳过。文件先原子替换，索引统一提交。进程异常退出后依靠持久化记录和 `supersedes` 恢复，避免同一个提议重复审批。

`facts_fts` 用 FTS5 trigram 覆盖正文、标签、标题和适用路径。短词和中文混排有独立候选逻辑。私有表 `recall_seen` 和 `usage_feedback` 负责会话去重。指标流可恢复历史用量，项目绑定和预算独立备份。

### 4.4 观察池与撤销（2026-12）

观察池与已入库笔记共用一个索引表,靠 `review_mode` 区分;`staged/` 中的文件名同样使用 `<id>-<slug>.md`。转正时文件移入 `facts/`,索引随之更新,中断的移动由 reconcile 清理。转正、淘汰和到期都写 metrics 事件(`promote`、`evict`、`stage_expired`),被移出的文件保留在 `.kode/archive/staged/` 并注明原因。观察池不进入 Git 历史:新初始化的仓库把 `/staged/` 写入本机 `.git/info/exclude`,同步器也从不暂存它。

撤销(`kode-memory revert <id>` 或 `POST /api/v1/messaging/memory/facts/{id}/revert`)把一条自动入库的记忆标记为 reverted,清空它的 `supersedes`,并恢复被它替换的旧条,旧条不再被 reconcile 重新废弃。观察池中的笔记不适用撤销,它们通过反馈淘汰。

### 4.5 与 backend 本地记忆的双写（2026-12）

backend 自己的文件记忆(例如 Claude 的 `MEMORY.md`)与共享记忆池**并存**,不做单一真源,也不冻结或清空任何一方。分工:跨会话、跨 Agent 的经验走记忆池;backend 的索引保留它自己的工作规则。同一条用户规范应当两边都有、措辞一致,`prompt.rs` 与 DSH 的记忆提示都要求双写。`kode-memory parity-check --index <MEMORY.md>` 把索引中的每一行与记忆库里的规范按覆盖度比对,输出三组结果:一致、仅索引(需要补提给记忆池)、仅记忆库(需要在本地索引补一行)。它是只读检查,不合并两套存储。

### 4.6 DSH 共享记忆图谱

有待审批提议时先显示审核队列。已入库页支持图谱和列表切换，共用搜索结果、作用域和选中项。只把展示方式保存在本地。图谱沿用页面底色，默认只绘制节点和连线。拖动可自由旋转，滚轮或双指捏合缩放。悬停或用方向键聚焦时，当前节点放大并显示标题，与它直接相连的节点和连线高亮。空间允许时会显示相邻标题，移开后隐藏。点击或回车打开详情。系统开启减少动态效果时关闭旋转惯性和渐变。

仅主机所有者可以访问 `/api/kode/memory?view=facts&graph=1&limit=1000`。同一 SQLite 快照返回最多 1000 条可见事实及两端均在结果内的关系，`truncated` 提示缩小搜索范围。待审批和已废弃项不进入图谱，替代关系的旧端已废弃时不绘制箭头。实线表示关联，红色虚线表示冲突，箭头从新事实指向旧事实。同一作用域下相同标签可生成可关闭的辅助虚线，仅在页面内计算，不写入事实或参与召回。

## 5. MCP 工具集

托管 stdio 和会话 bridge 共用 `mcp_server::agent_tool`。外部独立启动的 CLI 不挂载托管工具。审核、废弃、复核与 Git 操作由用户在管理端执行，Agent 无法按名称直接调用。

| 工具 | 行为 |
|---|---|
| `memory_context` | 默认 6 条，最多 8 条。优先保留任务与文件命中。按摘要、ID、类型和范围预留 2400 字节预算，不含完整 JSON 编码开销。支持 query 与 current_path |
| `memory_search` | 主动检索可选项目相对路径，默认 10 条，最多 100 条。建议先用 `compact=true, top_k=5` 取摘要。精简视图按需标记 `needs_review` 和 `outside_path`，完整关系通过详情查看 |
| `memory_read` | 按 ID 读正文及可见关系，支持从 from_id 跟进 |
| `memory_list_recent` | 可见范围的最近条目 |
| `memory_propose` | 新建待审提议，先校验权限与预算 |
| `memory_feedback` | useful 为真表示有用，为假请求复核。每个会话对同一条只记首次反馈 |
| `memory_budget_status` | 获取当前作者的可用能量、默认范围和允许的范围 |

### 5.1 提议与查重

```json
{
  "body": "终端输出应保留每个会话的字节顺序。",
  "kind": "invariant",
  "tags": ["pty"],
  "applies_to": ["crates/kode-core/src/pty/**"],
  "evidence": ["PTY 输出顺序回归测试"],
  "rationale": "避免后台切换后覆盖新字节"
}
```

正文最多 1000 字符。在同作用域、同一组规范化适用路径内，比较规范化正文。相同待审内容且替换目标相同则保留原作者、措辞和理由，合并新证据和贡献者。重复调用返回 `duplicate`，待审正文不对外泄露。近似度由文本重叠计算，阈值为 0.75，`force` 只允许绕过近似查重。审批时再次检查替换目标、重复内容与关系，失败保留待审项。`supersedes` 可以指向仍在待审的草稿;新版本通过后,旧草稿离开队列。

查重范围是会话可见的全部作用域(`project`、`bot`、`shared`),不限于写入作用域。近似度取三个视图中的最高值:字符二元组 Dice、同语言词元 Dice、以及跨语言的工程概念 Dice——"工作树 / worktree"、"测试 / test" 这类概念按英文名归一后比较,因此中文规则可以和英文的同一规则对上。相似度达到 0.75 视为同一规则:交互式调用方(Agent 或所有者)收到 `duplicate` 与候选后自行决定 `supersedes` 或 `force`,自动写入方只向已有条目追加证据(`merged`)。0.45 到 0.75 之间是同题不同规则:自动提炼进入观察池并与那条记忆建立 `related`;用户的纠偏则替换它所纠正的规则,若那条规则是所有者批准的核心规范,替换稿进入待审。最接近的候选之间已有 `contradicts` 关系时,新提案进入待审,由所有者二选一。

`applies_to` 与 `evidence` 中的绝对路径(以 `/`、`~` 或盘符开头)在宿主给出工作区时改写为相对路径,否则拒绝;工作区以外的路径无法改写,一律拒绝。

### 5.2 用户原话、纠偏与决策信号（2026-12）

除了在会话空闲后由模型提炼,DSH 每完成一轮还把这一轮的结构化窗口交给宿主(`memory/auto-digest/run` 的 `norm` 字段):用户消息的原文、Agent 的提问、提问工具的参数、本轮是否审核了记忆提案、是否有成功的编辑。宿主用 `signals.rs` 识别其中的规则,**不经过模型**:

- 只有真实用户消息才算用户发言。`Kode session message`、任务通知、`kode:notice:*`、定时提醒和 harness 注入的 reminder 在判断前被剔除,写入前再作为 Tier 0 检查一次。
- **显式规范**:出现"记住、以后都、这是规范、一律、原则就是、remember、always、never"等提示词的用户消息。
- **纠偏**:用户否定 Agent 的做法并给出替代("不要用 X,应该用 Y")。记录用户的原话与被纠正的做法。
- **决策**:伙伴提出的方案对比、拍板项、多选项问题或提问工具,与随后真实用户输入的结论配对。结论按原话保存,正文带 `**Why:**`(用户给出的理由;没有时写明所回答的请求)和 `**How to apply:**`,`evidence` 引用会话 id、消息 id 和项目 slug。所有者对记忆提案的 approve / reject / edit-then-approve / blacklist,以及讨论记忆审核本身的问答,一律不作为偏好学习。
- **话题收敛**:讨论过程中同一话题的后续说法只更新会话内的草稿槽位,不送审;方案落地执行、用户转到别的话题或会话空闲后,只保留最终版本。多轮翻转只记最终版和翻转次数。

这些记忆按 §3.1 分档:项目或伙伴作用域里的用户原话直接入库,并写入 `trigger_source`(`user_norm`、`correction`、`decision`)。

### 5.3 上下文与复核
无关键词时优先选取约束与偏好。给出路径时增加匹配的路径规则，给出任务关键词时优先返回相关条目。待复核时暂停自动注入，主动搜索仍可找到并降低排序。`recipe` 90 天、`dead_end` 60 天、`gotcha` 180 天触发提醒。明确设置的 `ttl_days` 到期后 Agent 不再读取该条。以上策略保留 Markdown 历史。

用户在详情页确认有效后更新 `last_verified_at`，重算有效期并解除当时的争议。有用和存疑次数保留，之后的新质疑可再次触发复核。最后使用时间取最近一次明确的正反馈。

## 6. 质量度量(必须 v1 就有)

不能度量的系统会死,这是 v1 的最重要保险。

### 6.1 metrics.jsonl 事件流

每个事件一行 JSON。新增的搜索和召回事件只保存必要元数据，不记录查询文本、原始路径和报错。历史文件保持原样。反馈及复核分别使用 `useful`、`disputed`、`verified`。

自动入库使用独立事件:`auto_commit`、`stage`、`promote`、`merge`、`stage_expired`、`evict`、`revert`、`excluded`,它们不计入接受率,也不占待审名额。入库类事件(`propose`、`auto_commit`、`stage`、`excluded`)带 `tier`、`trigger_source`、`confidence`、`fact_kind` 和 `top_dup_similarity`。

### 6.1.1 召回命中计数口径(2026-12)

`facts.recall_count_30d` 给设置页「命中 N 次」用,统计的是**近 30 天被 agent
真实召回的次数**,不是历史累计:

- **入口**为托管 MCP 的 Agent 主动搜索与读取。管理端浏览、查重、启动上下文及最近列表均不增加命中。`memory_search` 另记录独立搜索事件。
- **去重**:同一 `session × fact` 只计一次,由私有索引表 `recall_seen` 保证;
  一次调用里重复的 hit id 也只算一次。
- **排除启动预加载**。新入口调用 `memory_context`。兼容旧版 `preload=true` 以及 `query == scope && top_k == 20`。候选预取附带 `auto_eligible`，不计主动搜索与召回。DSH 按原生线程跳过已展示的快照 ID，终端 hook 对实际注入的 ID 计数。自动块含标签最多 900 个 UTF-8 字节，最多 3 条。
- **30 天窗口**:写路径同事务批量 `+1` 并更新 `last_recalled_at`,同时 append
  一条 `{"kind":"recall","session_id":...,"hit_ids":[...]}` 事件;
  `aggregate_recall_30d()`(GUI 启动 + 每小时)把两个 30 天计数列清 0 后从
  metrics 重算,并清掉 `recall_seen` 的窗口外行。`SearchHit.recall_count`
  由 `search_with_opts` / 短 query 兜底 / `list_recent` 查出,`/memory/facts`
  透出,前端只在字段是数字时渲染。
- **不破坏已有值**:`insert_into_index` 用 UPSERT 且不带召回反馈列,
  `commit_to_facts` / `reconcile` 重写同 id 不再把计数清零。
- **历史不回填**:2026-12 之前的 `metrics.jsonl` 只有 `search` 事件(query /
  scope / 返回数),没有 `hit_ids`,无法判断哪条 fact 被命中,因此不回填;
  计数从本变更生效后的召回开始累计。

升级后重启 Kode 和 DSH 扩展，再开启新会话。已有标签页继续使用原有提示和工具注册。

### 6.1.2 近期自动入库审计流（2026-12）

`kode-memory auto-committed [--hours 168] [--scope S] --json`、`GET /api/v1/messaging/memory/auto-committed?hours=168` 与 DSH 的 `/api/kode/memory?view=auto-committed` 返回同一份数据:近期自动入库的条目(含观察池转正),每条带 ULID、`revert_id`、种类、作用域、来源信号、入库时间、摘要和是否已撤销;同时附带观察池中的笔记和剩余天数。它只读、静默,不发送消息,也不改变待审数量,供每日摘要任务读取。一键撤销使用同一 id:`POST /api/v1/messaging/memory/facts/{id}/revert` 或 `kode-memory revert <id>`。按项目聚合的经验用 `kode-memory experiences [--scope project:<slug>]` 或 `GET /api/v1/messaging/memory/experiences` 读取。

### 6.2 质量指标

用 `kode-memory dashboard` 查看近期提议和处置。使用率、搜索命中和审批结果分别计量。用户打开详情与 Agent 明确反馈有用是两种不同信号，不能用命中次数推断事实一定正确。

### 6.3 老化追踪

按 §5.3 的规则显示复核提醒，由用户确认条目是否仍然有效。到期和存疑不删除源文件。

### 6.4 跨 Agent 对比

评估作者贡献时同时看提议量、通过、编辑后通过、拒绝等数据。多个 Agent 对相同待审条目合并证据时只保留一条提议，预算归首位作者。

### 6.5 召回质量基准

`tests/baseline/` 有 51 条种子、119 个正例和 20 个无答案问题。含跨项目干扰项，另有增加 1000 条干扰项的可选测试。断言 Top-1 ≥ 80%、Top-5 ≥ 90%、无答案正确返回空结果 ≥ 90%。P95 目标小于 50 ms，计时覆盖已打开库的 `agent_search`，不含 MCP 传输、进程启动或模型推理。执行命令见 [快速上手](./memory-quickstart.md)。真实问法持续低于目标时再评估语义重排。

## 7. v1 落地里程碑

| Phase | 内容 | 工时 | 完成判据 | 状态 |
|---|---|---|---|---|
| **M1: 数据层** | facts/ + pending/ + SQLite + reconcile() | 4 天 | 启动后能从 facts/ 重建 SQLite;并发写不丢 | ✅ `0f187a4` |
| **M2: MCP 工具** | search / read / propose / list_recent | 2 天 | stdio 端到端跑通;每个工具有集成测试 | ✅ `0f187a4` |
| **M3: 能量预算** | budget.json + propose 拦截 + 回血 | 1 天 | 0 能量时 propose 返回 out_of_energy;approve 后能量恢复 | ✅ `0f187a4` |
| **M4: 审核 UI** | `Cmd+Shift+M` 待审队列 + 一键操作 | 3 天 | 在 kode 里完整跑一遍 propose → review → approve 流程 | ✅ 2026-06-06 |
| **M4.1: MCP setup 自动检测** | banner + 一键 `codebuddy mcp add` | 0.5 天 | 启动 800ms 探测 → 未配 emit 事件 → 一键写配置 | ✅ 2026-06-06 |
| **M4.2: prompt-only 注入** | `--append-system-prompt` 教 agent 调 MCP | 0.5 天 | codebuddy / claude / claude-internal 通过 MCP 共享同一池子 | ✅ 2026-06-06 |
| **M5: 仪表盘** | metrics.jsonl + 视图 | 2 天 | 能看到 7 天接受率;按 agent 分组 | ⏳ v1.1 |
| **M6: Baseline 数据** | 50 条种子 fact + 30 个 query | 1 天 | tests/baseline 套件能跑;Top-5 准确率 >= 70% | ✅ `0f187a4`(实测 73.3%) |
| **M7: 老化追踪** | 月度抽样 + 用户复审 prompt | 1 天 | feedback.jsonl 有数据;30 天后能算存活率 | ⏳ v1.1+ |

**v1 = M1 + M2 + M3 + M4(含 M4.1 / M4.2) + M6**;M5 / M7 是 v1.1。
**v1 已落地里程碑**:M1 / M2 / M3 / M4 / M4.1 / M4.2 / M6 ✅

**M6 必须在 v1 启动前做**(否则没度量基准)。M6 可以与 M1 并行。

## 8. 不变量(改代码前必读)

1. **`facts/*.md` 是 source of truth**。任何路径不允许"只更新 SQLite 不更新文件"。
2. 单文件原子写。跨文件与 SQLite 的中断由 reconcile 修复。
3. 审核、提议和修改共用跨进程 vault 锁，网络请求不持该锁。
4. Agent 只能提议或反馈,它的推断在项目与伙伴作用域里最多进入观察池。只有用户在真实消息里说出的规范、纠偏与决策可以不经审核入库(项目与伙伴作用域同样适用),且必须可一键撤销;审核、废弃、撤销和复核仍由用户执行。宿主写入的来源信号不接受模型输出。
5. **FTS5 必须用 trigram tokenizer**。unicode61 不分词中文,用了就废。
6. **能量点变化必须事件驱动**,即每次 propose / approve / reject 都立刻更新 budget.json,不要批量 / 异步。
7. **metrics.jsonl 永远 append-only**。任何代码路径不允许 truncate / overwrite。
8. 驳回时先原子保存归档，再清理待审文件。
9. **(M4.2 新,2026-06-06)** prompt 注入路径必须**尊重用户**:已显式 `--append-system-prompt` / `--system-prompt` / `--system-prompt-file` 时短路不覆盖;`PersistedState::kode_memory_prompt_enabled = Some(false)` 时短路;**只对新 spawn 的 tab 生效**,不重写现存子进程 args。
10. **(M4.1 新,2026-06-06)** codebuddy MCP 配置只能通过 `codebuddy mcp add` CLI 写,**不直接 mutate `~/.codebuddy.json`**(schema 真源在 codebuddy 自己手里;字段加减我们不跟)。检查时反向直读 JSON(`mcp list` 会真去连每个 server,慢且污染输出)。
11. **(M4.1 新,2026-06-06)** `codebuddy mcp add` 参数顺序:`mcp add -s user <name> <command> -e KEY=val` —— positional **必须**在 `-e <env...>` 之前(commander.js 的 variadic flag 会吞 token)。锁定测试 `setup_args_put_positional_before_dash_e`。
12. **(10.17 新,2026-06-13)** **`.kode/` 永不进 git** — git repo 根 = `vault/`,`.kode/`(sqlite / budget / metrics / archive / sync.json)物理在仓库外。`init_repo` 不在 `.kode/` 里 git init。
13. **(10.17 新,2026-06-13)** **每次成功 pull 后必须 reconcile** — 固化在 `git_sync::sync()` 内,不暴露「只 pull 不 reconcile」公共路径;sync 失败绝不破坏本地 vault;**agent 不能触发 push**(git_sync 不进 MCP 工具列表)。
14. 远端审核使用 Rust bridge 的管理端鉴权与同一套存储逻辑，详见 [远端审核](./memory-git-sync.md#11-远端-memory-审核)。

## 9. 不要做的事

- ❌ 把"agent 思考过程"塞进 memory(那是 trace 的事)
- 不主动推断或记录未确认的偏好。
- ❌ 让 Agent 的推断绕过观察池("先写进来再说")—— 池子会被淹没
- ❌ 把无法归属的记忆默认写进 `shared`,或让模型输出声称"用户说过" —— 用户原话只由宿主从真实用户消息中读取
- ❌ 在话题仍在讨论时就送审或入库 —— 只沉淀收敛后的最终版本
- ❌ 在 SQLite 里存只在数据库存在、文件里没有的字段 —— reconcile 一跑就丢
- ❌ 给 memory 加"知识库"功能(导入大段文档) —— 那是 RAG 的活,不要混

## 10. 未解决的问题(v2 再想)

- 同名项目在多台设备之间的显式绑定与历史分拆。
- 多用户共享仓库的信任边界。
- 对真实查询失败样例做持续评估，再决定是否需要语义重排。

## 11. 参考实现

- `crates/kode-memory/src/` 下的 `store/persistence.rs`、`proposals.rs`、`context.rs`、`retrieval.rs` 分别负责存储恢复、提议、自动上下文与检索。
- `mcp_server.rs` 统一工具定义与调用，`runtime_context.rs`、`project_identity.rs` 和 bridge 的 `messaging/memory_routing.rs` 提供会话身份。
- `crates/kode-engine/src/memory.rs`、桌面 Svelte 组件和 DSH 记忆页提供用户管理入口。

## 12. 跨 backend 接入历史记录（2026-06）

以下内容保留初版设计背景。当前桌面服务实现在 `crates/kode-engine`，工具和审核入口以 §5 为准。

### 12.1 M4 — kode GUI review queue(数据落地的最后一公里)

代码:`apps/gui/src-tauri/src/memory.rs` + 前端 `App.svelte`

- `apps/gui/src-tauri/Cargo.toml` 直接依赖 `kode-memory` lib(零 IPC 开销,不走 CLI)
- 启动时 `try_open()` 打开 `~/.kode-memory/`(env `KODE_MEMORY_ROOT` 可覆盖),与 CLI / MCP 子进程同一份数据
- Tauri commands:`memory_list_pending` / `memory_stats` / `memory_review` / `memory_read_fact` / `memory_propose`
- 前端 `Cmd+Shift+M` 打开 review dialog;状态栏 pending 数字徽章;`memory-pending` 事件实时刷新
- 用户用判决 verdict:`approve` / `edit_then_approve` / `reject` / `blacklist` 走 `MemoryStore::review()`

### 12.2 M4.1 — codebuddy MCP setup 自动检测

代码:`apps/gui/src-tauri/src/memory_mcp.rs`(~450 行)

**stdio MCP 模型下"生命周期一起"的真实含义**:server 由调用方(codebuddy)spawn 子进程,kode 进程层面 spawn 一个 server 给所有 tab 用 = 不可行(stdin/stdout 已被独占)。所以"生命周期一起" = kode 退 → tab 退 → codebuddy 退 → 它各自的 `kode-memory-mcp` child 自然退;不需要 kode 层主动 spawn / kill。

**数据共享**:所有 child 都指 `KODE_MEMORY_ROOT=~/.kode-memory`(由 `memory::resolve_memory_root` 统一)。
宿主根据会话和私有注册表校验工程范围，Agent 默认省略 `scope`。

**自动检测流程**:
1. 启动后 800ms `spawn_startup_probe` 探测:
   - `kode-memory-mcp` 二进制在哪(同 GUI 目录 → PATH → workspace target/ 三级 fallback)
   - `codebuddy` CLI 是否可用(PATH `which`)
   - `~/.codebuddy.json::mcpServers.memory` 是否已配
2. 未配 + `state.json::mcp_prompt_dismissed_at == None` → emit `memory-mcp-setup-required` 事件
3. 前端 banner 显示"启用"按钮,点击调 `memory_mcp_setup_codebuddy`:
   ```bash
   codebuddy mcp add -s user memory <bin> -e KODE_MEMORY_ROOT=<root>
   ```
4. 写入成功 → emit `memory-mcp-changed` → banner 自行重新拉状态消失

**踩坑**:commander.js `-e <env...>` 是 variadic,会吞后续 token 直到下一个 `-` 开头的 flag。
- ❌ 老代码 `... -s user -e KEY=val <name> <command>` → "missing required argument 'name'"
- ✅ 修正 `... -s user <name> <command> -e KEY=val`
- 回归测试 `setup_args_put_positional_before_dash_e` 锁住

**banner z-index 修复**:`<MemoryMcpBanner>` 必须包在 `.memory-mcp-floating { position: absolute; z-index: 5 }`,否则被 `.term-wrapper { position: absolute; inset: 0 }` 覆盖,看得见但点不到。

### 12.3 M4.2 — prompt-only 注入

代码:
- `crates/kode-memory/src/prompt.rs` — `PROMPT_TEMPLATE` 常量 + `build()`
- `crates/kode-core/src/session/mod.rs::inject_kode_memory_prompt`

**原理**:子进程 spawn 时通过 `--append-system-prompt <text>` 给 codebuddy / claude / claude-internal 末尾追加一段 ~80 行中文 markdown,教 agent 调 `memory_search` / `memory_propose` 工具。三家原本各有自家 auto-memory 指令,本指令在它后面 → agent 看到的最新指令是用 kode-memory(LLM 一般偏向更具体、更晚出现的指令)。

**PROMPT_TEMPLATE 结构**:
- `<kode-memory>` XML 标签包裹(给 agent 视觉锚点)
- 3 条 trigger(何时记):跨 30+ 分钟坑 / 项目级架构约束 / 用户偏好或决策
- 4 条 anti-trigger(何时不要记):中间结果 / 通用编程知识 / 思考过程 / 不确定猜测
- 调用形式 + 字段语义(scope / tags / confidence / rationale)
- 能量预算说明 + `out_of_energy` 申诉路径
- 查询场景:改代码前 search、用户问"为什么"先 search
- supersedes 申诉路径(不直接覆盖,走 propose 让用户审)

**`inject_kode_memory_prompt` 行为**(`crates/kode-core/src/session/mod.rs`):
```rust
fn inject_kode_memory_prompt(args: &[String], backend_key: &str, cwd: &Path, enabled: bool) -> Vec<String> {
    if !enabled { return args.to_vec(); }                      // kill switch
    if args.iter().any(|a| matches!(a.as_str(),                // 用户已显式 → 尊重不覆盖
        "--append-system-prompt" | "--system-prompt" | "--system-prompt-file"
    )) { return args.to_vec(); }
    let prompt = kode_memory::prompt::build(cwd, backend_key);
    if prompt.is_empty() { return args.to_vec(); }
    let mut new_args = args.to_vec();
    new_args.push("--append-system-prompt".into());
    new_args.push(prompt);
    new_args
}
```

挂在 `Session::new` 调用链最末(`inject_session_id` → `inject_model` → `inject_permission_mode_flag` → `inject_kode_memory_prompt`)。

**持久化 kill switch**(`apps/gui/src-tauri/src/persistence.rs`):
```rust
pub struct PersistedState {
    // ...
    #[serde(default)]
    pub kode_memory_prompt_enabled: Option<bool>,    // None / Some(true) = 启用(默认),Some(false) = 关
}
```
关掉后子进程 spawn 不再 `--append-system-prompt`,行为与 vanilla codebuddy/claude 一致。

**GUI 入口**:命令面板 ⌘P 搜 "Memory Prompt":
- "预览注入内容…" → dialog 显示完整文本(调 `memory_prompt_status`)
- "启用 / 禁用" → toggle(调 `memory_prompt_set_enabled`,只对**新 spawn** tab 生效)

### 12.4 闭环测试路径

1. codebuddy tab1 干活 → agent 学到 X → 调 `memory_propose` → pending +1
2. 状态栏徽章亮 → ⌘⇧M → approve → fact 进 `~/.kode-memory/vault/facts/`
3. 关掉 tab1
4. 新开 claude-internal tab → 问"本项目用啥 db?" → agent 主动 `memory_search` → 召回 X → 回答

数据流:**agent → MCP `memory_propose` → pending → 用户审核 → facts/ → 跨 tab `memory_search` 召回**。
零 file watcher / 零 LLM 调用 / 零镜像 / 审核闸门完整保留 / 跨 backend 透明共享。

### 12.5 测试覆盖

| crate | baseline | 新加 | total |
|---|---|---|---|
| kode-core | 81 | +5(`inject_kode_memory_prompt` 5 case) | 86 |
| kode-gui | 67 | +1(`persistence` 兼容性) | 68 |
| kode-memory | 25 | +4(`prompt::tests`) | 29 |

总计 **183 / 183 全绿**,`pnpm build`(vite) + `pnpm check`(svelte-check)零新警告。
