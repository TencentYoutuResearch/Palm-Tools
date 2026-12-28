# 设计说明

> **v2 最终收敛（2026-12-28）**：用户已确认 v2 设计稿（`desktop-activity-v2.html/.png`）
> 并要求 spec first 落地。**第 13 节为最新权威设计**；第 12 节及以前为 v1 探索与
> 已确认决策，保留作历史对照，与第 13 节冲突处以第 13 节为准。
>
> v2 关键变化：顶部只保留「待你处理 N / 已处理」；阻塞会话项置顶且只做导航；异步项只用
> `bot_tasks.status=needs_user`（`watch_run` 暂不纳入）；插件通过版本化 ActivityItem
> 扩展点提供自定义卡片/抽屉内容与 action handler，Kode 删除 WeCom 专用硬编码；新增
> 只读已处理回查（最近 24h/50 条 + 加载更多）；补齐实时刷新、稳定时间戳、快照同步、
> 草稿竞态、发送失败回退、步骤 12 步溢出提示与在途补刷等可靠性要求。

## 1. 产品定位、价值与使用场景

### 1.1 一句话定位

**活动提醒是 Kode 中“有事找你”的统一入口**：它把需要你决策的事项与只需要你阅读的
通知收进一个稳定列表，并提供一个全局聚合角标。

它与 Task Center 的关系可以概括为：

- 活动提醒 = **找我的事**：审批、草稿、工作区权限、关注任务、会话等待、Task Center
  同步提醒与未来只读通知。
- Task Center = **我找的事**：外部平台原始任务池，供用户主动筛选、查看统计、选择给
  Agent 执行；入口不挂未读红点。
- 共享记忆 = **团队记忆审核**：保留自己的待审批队列与角标，不被活动提醒接管。

### 1.2 用户价值

- **一个入口回答“现在有什么在等我”**：不再逐伙伴、逐会话打开设置或看板拼接注意力。
- **审批内容可读完再决定**：计划摘要/步骤、草稿正文、工作区权限、关注摘要、
  会话问答上下文在列表内完整可读，而不是一行摘要。
- **可操作但不造第二套状态机**：所有待处理动作写回原任务/会话，失败保留输入；
  活动提醒只是投影与聚合。
- **提醒不打架**：唯一全局角标由活动提醒拥有；Task Center 只用中性“本轮新增”；
  用户不会在两个入口之间猜“哪个红点才是待办”。
- **跨端一致**：桌面和移动端读取同一宿主活动摘要与全局已读状态；在任一设备处理
  或标读后，另一端角标和列表同步下降。
- **未来可投递**：关注报告、外部 @ 通知、CI 失败、扩展事件等只读消息可通过统一
  `ActivityNotice` 契约投递，不需要各自新增侧栏入口、未读表或红色数字。

### 1.3 核心使用场景

1. **早晚巡检**：用户打开 Kode，侧栏「活动提醒」显示角标 `8`（5 项待处理 + 3 条未读）。
   进入后先处理计划审批、工作区权限、草稿发送和会话问答，再浏览 Task Center 同步提醒。
2. **离开电脑后的新任务**：Task Center 后台轮询发现 TAPD 同一项目新增 3 个任务，
   其中 1 个 @我；宿主合并成一条 `TaskCenterSyncNotice` 投递到活动提醒，活动提醒角标 +1；
   高优先级策略允许时只发一次系统通知。用户点击「查看本轮新增」进入 Task Center 对应
   批次并高亮，Task Center 加载完成后回执 `TaskCenterNoticeAck`，活动提醒角标下降。
3. **多伙伴并行**：伙伴 A 等待批准计划，伙伴 B 起草了外发消息，伙伴 C 申请工作区权限；
   用户无需进入伙伴设置，在活动提醒依次处理并补充意见。
4. **桌面与手机接力**：用户在手机看到「活动提醒」角标并批准一条计划/标读一条通知，回到
   桌面后角标与列表已经反映同一状态；桌面处理另一条后手机端同样下降。
5. **未来扩展投递**：CI 失败、TAPD 新 @、企业微信低风险消息或插件事件只需要向宿主
   投递标准通知；活动提醒自动展示、计数、深链与已读，不再新增顶层入口。

### 1.4 成功标准

- 用户不需要进入伙伴设置即可看到并处理全部跨伙伴待处理事项。
- 任意时刻只有一个全局角标；Task Center 与共享记忆不参与活动提醒角标计算。
- 同一底层事项不被任务、关注运行、通知或同步提醒重复计数。
- 桌面与移动端在正常连接、重连、离线恢复和并发标读下最终得到同一角标与已读状态。
- 从宿主产生变更到桌面/移动端角标更新依靠事件与 revision，不靠高频全量轮询。

## 2. 防误解：心智模型、命名与边界

### 2.1 边界矩阵

| 入口 / 表面 | 回答的问题 | 内容 | 未读 / 角标 | 是否可直接处理 |
|---|---|---|---|---|
| **活动提醒** | 有什么在等我处理或阅读？ | `needs_user` 任务/关注运行/会话等待 + 只读通知 | **唯一全局聚合角标**：待处理 + 未读通知，去重 | 是；复用原对象动作，通知可打开来源/标读 |
| **任务中心 / Task Center** | 外部平台有哪些原始任务可看/可分配？ | 外部原始任务摘要、来源统计、筛选、本轮新增 | **不挂未读红点、不维护未读数**；页面内仅中性「本轮新增 N」 | 不做审批；可打开来源或交给 Agent |
| **伙伴看板 / 伙伴设置** | 某个伙伴自己的任务进展如何？ | 单伙伴 task/plan/outbound/run、全部状态 | 伙伴局部提示；活动能力启用后不与全局角标竞争数字未读 | 是，单伙伴上下文动作 |
| **共享记忆** | 哪些记忆提议待审核/已入库？ | memory pending / facts / audit | **独立角标**，不进入活动提醒角标 | 是，记忆审批独立 |
| **会话侧栏 / 输入区 pending** | 当前会话或上下文里哪一步在等我？ | 会话级 approval / plan-review / question 标记与就地控制 | 非数字上下文定位标记；可被活动提醒聚合展示 | 是，打开来源会话使用原有控制 |
| **系统通知** | 我现在需要被叫醒吗？ | 高优先级活动的 OS 通知/Toast | 不维护计数，只是投递方式 | 点击回到活动提醒对应条目或来源 |
| **企微 / 外部插件未读** | 某个连接器自身有多少未读消息？ | 来源系统自己的游标与未读 | 来源独立；只有显式投递规范通知时才进入活动提醒 | 来源自身处理 |

### 2.2 命名与文案规则

- 侧栏入口、页面标题与可访问名统一为 **「活动提醒」**，不再使用「活动」或
  「活动中心」作为界面名称；技术契约中的 `ActivitySnapshot` / `activity.updated`
  等英文标识保持不变。
- 页面两层固定叫 **「需要你处理」**（actionable）与 **「通知/动态」**（read-only）。
- 不使用“待我审批 / 待审批”作为活动提醒总名：当前与未来内容包含草稿、任务、关注
  运行、会话问答和只读通知，不都是审批。
- 待处理项用“处理 / 批准 / 发送 / 去回答 / 打开会话”，不用“已读”；打开来源不等于
  处理完成，不自动移除。
- 只读通知用“标为已读 / 查看本轮新增 / 打开会话”，不对通知显示“批准/不同意”。
- Task Center 内只使用中性词“本轮新增 / 新同步”，不使用未读、红点、待处理。
- 共享记忆继续使用自己的“待审批”文案与角标，不借用活动提醒。

### 2.3 入口与布局

- 在 DSH 侧栏 `sidebar.panellist` 注册唯一 `kode-activity` 入口，order `5.4`，
  label 为「活动提醒」，位于「共享记忆」（`5.5`）之前；图标使用 Lucide 风格 bell。
- `sidebar.panellist.trailing` 注册 `ActivityBadge`，只消费统一活动快照。
- 页面通过 `main` key `kode-activity` 渲染，不跳转伙伴设置单伙伴页。
- 若 Task Center 入口存在，与活动提醒平级，但不挂未读红点；若旧 GUI `ActivityRail`
  同时存在，不再维护第二个全局聚合数字。

## 3. 角标模型与去重

活动提醒是唯一全局聚合角标 owner，角标由宿主统一快照给出，客户端不自行各算一套：

```text
waiting = unique(entityKey of active attention items)
unread  = unique(subjectKey of unread notifications
                 whose subjectKey is not absorbed by an active attention item)
badge   = waiting + unread
```

- `0`：隐藏角标。
- `1..99`：精确数字。
- `>=100`：显示 `99+`，无障碍标签仍报告真实总数。
- 仅有待处理项：琥珀 warning 语义；包含未读通知：红色 danger 语义；语义同时有
  `aria-label` / `title` 文本，颜色不是唯一区分。
- 无障碍标签分别说明“`N` 项待处理”和“`M` 条未读通知”。

条目规范化与去重：

1. 伙伴任务：`entityKey = task:<taskId>`，每项只计一次。
2. 关注运行：`entityKey = run:<runId>`；若同一 `session_uuid` 已被非取消任务表示，
   任务优先，关注运行不重复出现。
3. 会话交互：`entityKey = session:<sessionId>:<interactionKind>:<requestKey>`；
   无 requestKey 时退化为 `session:<sessionId>:<kind>`。
4. 只读通知：按 `dedupeKey`；Task Center 一个批次整批只贡献 1 个未读，`count` 是
   批次内外部任务数，不进入角标。
5. 若只读通知的 `subjectKey` 与仍在等待的 attention item 相同，折叠进待处理项；
   该事项处理后可产生一条新的完成通知。
6. 共享记忆待审不进入以上集合；`MemoryPendingBadge` 独立维护。

**即时性**：Task Center 新任务提醒不走“每秒轮询全列表”，而是宿主在增量 diff 后写入
一条同步通知并发布 `activity.updated` 事件；桌面 DSH 通知流与移动端同步通道收到
revision 后只做一次快照对账。首次全量基线只建基线、不提醒。

## 4. 统一活动读模型与宿主契约

### 4.1 单一事实源

活动提醒不建立第二套任务或审批表。桌面宿主（Kode bridge + DSH runtime）将现有事实
投影成一个统一的 `ActivitySnapshot`，桌面和移动端消费同一份摘要、revision 与已读状态：

```json
{
  "revision": 1842,
  "summary": {
    "badgeCount": 8,
    "actionCount": 5,
    "unreadNoticeCount": 3
  },
  "attentionItems": [],
  "notifications": []
}
```

- `revision` 在任一 attention 变化、通知写入、标读、ack 或来源撤回后单调递增。
- 客户端只按 revision 应用事件；收到 `revision <= local.revision` 直接忽略。
- 活动快照不复制 `bot_tasks` / `bot_watch_runs` / session pending 的状态，只引用原对象。
- 共享记忆、外部任务原始池（Task Center）不作为活动快照的数据源。

### 4.2 需要你处理（actionable）

待处理项是投影，不新增状态：

```json
{
  "kind": "plan | draft | workspace_access | task | watch_run | session_interaction",
  "entityKey": "task:task-123",
  "subjectKey": "task:task-123",
  "title": "发布 Kode 0.2.3 测试版本",
  "summary": "完成回归后提交版本，再由用户确认是否提测。",
  "bot": { "id": "kit", "name": "Kit" },
  "createdAt": 1798096400000,
  "updatedAt": 1798096700000,
  "source": {
    "type": "partner_task",
    "taskId": "task-123",
    "taskKind": "plan"
  },
  "actions": ["task_approve", "task_reject", "open_session"]
}
```

来源与动作：

- 计划、工作区权限、草稿、普通任务：`bot_tasks.status=needs_user`；复用 `KanbanCard`
  与 `taskAct`，动作原样写回伙伴任务。
- 关注任务：`bot_watch_runs.status=needs_user` 且未被任务覆盖；复用 `KanbanCard`
  run 分支，打开来源会话。
- 会话交互：现有 `approval` / `plan-review` / `question` pending interaction；
  渲染紧凑会话卡，点击打开来源会话并使用现有 `LocalApprovals` / composer，
  不在活动提醒复制权限或问答执行器。
- 打开来源会话不清除待处理项；只有原对象状态或 pending interaction 真正清除后，
  条目与角标才下降。

#### 4.2.1 企微回复草稿的投影、能力边界与详情

活动提醒同时会遇到两类企微外发草稿，必须复用原 owner，不能在活动提醒造第二套状态机：

1. **`outbound` 企微草稿**：`bot-tools.draftOutbound` 生成
   `kind=outbound`、`payload.channel=wecom`、`payload.chat_id/content/format`；桌面端由
   `bots-api.sendDraft` (`outbox_send`) 发送，`canApproveOnMobile` 为 false，移动端只读
   上下文并拒绝，显示「这条消息草稿请在 Kode 桌面端确认并发送。」
2. **`wecom_reply_draft` 自动回复草稿**：`dsh-wecom-chat` 同步到 `bot_tasks`
   （当前 `kind=plan`、`payload.decision_summary/decision_support`、`payload.wecom_chat`、
   `detail` 背景上下文）。这是活动提醒里的展示变体，不是新状态类型；仍复用原
   `entityKey=task:<taskId>`、任务/草稿状态和 `task_approve/task_reject` 后处理。

**能力分层（v1 推荐）**：

| 能力 | 桌面活动提醒 | 移动端活动提醒 | 依据 |
|---|---|---|---|
| 查看完整上下文 | 是：详情抽屉展示决定摘要、完整草稿、插件返回的上下文/截断说明 | 是：复用 `BotTaskDetailScreen`，`_DecisionPanel` + `_BackgroundSection` 10 行折叠展开 | 原仓 `KanbanCard` / `BotTaskDetailScreen` |
| 编辑草稿 | 是（仅桌面）；自动回复走插件 `edit-draft`，`outbound` 走 `sendDraft` 的 content 参数 | 否；仅可在「建议」中补充或修正建议 | 外部发送安全边界 |
| 确认发送 | 是（仅桌面）；自动回复走插件 `send-draft`，`outbound` 走 `bots-api.sendDraft` | 否；显示 `outboundDesktopOnlyHint`，仅可拒绝/暂不处理 | 对齐 `canApproveOnMobile` 与 `outbound` 能力 |
| 拒绝/暂不处理 | 是；写回原任务或插件 `ignore-draft` | 是；复用 `BotTaskDetailScreen` 底部拒绝 | 现有 `task_reject` / 草稿关闭 |
| 状态展示 | `pending/sending/sent/expired/needs-review` 完整映射 | 只读展示状态和桌面发送引导；不提供移动端发送 | 不新增移动端状态 |

**桌面详情（统一右侧抽屉）**

- 活动提醒列表卡只展示决定摘要/草稿预览、来源群与状态，整卡点击进入详情抽屉；真正的
  编辑与确认发送放在详情抽屉，避免误触外发。列表卡不增加单独的「查看详情」按钮。
- 所有异步待办、工作区权限、outbound 与企微回复草稿共用同一右侧抽屉壳：抽屉宽
  600px，只覆盖活动提醒内容区并保留 Kode 侧栏与左侧待办列表上下文；头部固定、正文
  独立滚动、底部决策区固定，内容区窄于 720px 时改为全宽面板。阻塞会话项仍整卡直接
  跳来源会话，不弹抽屉。
- 抽屉头部展示类型眉题、标题、来源/状态/时间元信息，以及「回到原始对话」（有来源会话
  时）和关闭；任务详情的摘要以纯文本呈现，不使用输入框样式；按钮统一 28px 高，次要在
  左、主操作在最右。
- 详情复用现有 `decision_summary` / `decision_support` 语义，并展示完整草稿正文与插件
  返回的完整上下文。自动回复草稿由 `dsh-wecom-chat` owner-only 的
  `edit-draft` / `send-draft` / `ignore-draft` 处理；`outbound` 草稿由现有桌面
  `bots-api.sendDraft` 处理。活动提醒不绕过目标群、本人未回复、账号前缀、限频或发送
  尝试落盘保护。
- 完整上下文包含主核心问题、同批其他核心命中、插件保留的前后文与附件/截断说明；若
  插件上下文超过 50 条 / 8000 字符或缓存未保留，必须明确显示缺失范围，不能编造。
- 发送成功后仅表示 API 已接受，UI 不得写成“已送达/已读”；以原 owner 同步后的任务
  状态和宿主 revision 更新卡片与角标。失败保留编辑正文和原角标，显示内联错误。

**移动端详情**

- 不新造移动端全屏草稿编辑器。移动端活动提醒页直接复用 `upstream/main` 的
  `BotTasksScreen` / `BotTaskDetailScreen`：`GlassSurface`、`BotAvatar`、
  `BotIdentityLabel`、`_StatusBadge`、`_DecisionPanel`、`_BackgroundSection` 与底部
  `_DetailActionBar` 保持原样式。
- 对 `outbound` / 企微外发草稿，卡片与详情都遵守 `canApproveOnMobile=false`：
  显示 `outboundDesktopOnlyHint`（“这条消息草稿请在 Kode 桌面端确认并发送。”），详情
  只读展示 `decision_summary` / `decision_support`、10 行折叠的「背景信息」（可展开
  全部）和「建议」输入；底部只保留「拒绝」。`kind=outbound` 草稿沿用原仓
  `outboundMessageSection`「待发送消息」展示 `payload.content`；`dsh-wecom-chat`
  自动回复草稿（`kind=plan`、`decision_summary` 已含问题与回复）MUST NOT 再显示独立
  「待发送消息」区段，避免重复内容，完整回复与上下文由 `decision_summary` 和
  `_BackgroundSection` 承担。移动端可将桌面限定草稿的 `decision_support` 呈现为
  「桌面端确认后发送至『群名』」，避免出现移动端不存在的「同意」动词，底层语义不变。
- 若 `dsh-wecom-chat` 自动回复草稿在同步时仍为 `kind=plan`，实施阶段需为其补一条
  共享能力规则（例如 `canApproveOnMobile` 同时排除 `payload.wecom_chat`，或同步为
  `outbound`），才能让移动端也遵守同一桌面发送边界；这是产品代码改动，不在本次
  spec/设计提交中直接修改。若产品最终选择保留移动端 `同意`（现有 plan 路径），则仍复用
  `BotTaskDetailScreen` 的 `同意/拒绝` 与背景折叠，不提供移动端编辑或直接 `send-draft`。

状态语义统一如下（不新增任务状态）：

| 状态 | 桌面详情 | 移动端 | 列表/角标 |
|---|---|---|---|
| `pending` | 可编辑、确认发送、忽略；显示发送前校验说明 | 只读上下文与草稿，仅拒绝并引导桌面发送 | 保持待处理 |
| `sending` | 锁定发送/忽略，显示发送中，不重复发送 | 只读，不提供发送 | 保持待处理并显示 busy |
| `sent` | 仅显示“已提交（API 已接受）”，不代表送达/已读 | 只读，原任务同步后变为完成 | 原任务完成并更新 revision 后移除 |
| `ignored` | 不发送；按原 owner 关闭 | 只读 | 原任务取消后移除 |
| `expired` | 禁用编辑/发送；说明本人已回复或任务失效 | 禁用动作，状态随任务取消 | 随原任务取消移除 |
| `needs-review` | 禁用发送并提示“结果待确认，禁止自动重试” | 只读提示，不允许发送；可按原能力拒绝 | 保持待处理，提醒人工核实 |

### 4.3 通知/动态（read-only）

只读通知有独立 `read_at`，由宿主持久化账本管理。首版在 `kode-bridge` 的 extension
store 中新增 `activity_notifications` 表，并兼容迁移现有 `bot_notifications`：

```text
activity_notifications
  id TEXT PRIMARY KEY
  kind TEXT NOT NULL
  source_key TEXT NOT NULL
  subject_key TEXT NOT NULL
  dedupe_key TEXT NOT NULL UNIQUE
  title TEXT NOT NULL
  body TEXT NOT NULL
  severity TEXT NOT NULL
  payload TEXT NOT NULL
  created_at INTEGER NOT NULL
  read_at INTEGER
  expires_at INTEGER
```

v1 内置通知类型：

| kind | 产生者 | 默认去重键 | 打开行为 |
|---|---|---|---|
| `session_completed` | DSH session notifications | `session:<sessionId>:turn:<turnSeq>` | 打开会话 |
| `watch_report` | watch 完成/失败事件 | `watch:<runId>:finished` | 打开关注会话或来源任务 |
| `task_completed` | `bot_tasks` 完成转换 | `task:<taskId>:done:<updatedAt>` | 打开任务/会话 |
| `task_center_sync` | Task Center 批次交接 | 生产者给出的 `dedupeKey` | Task Center「本轮新增」深链 |
| `extension` | 未来可投递来源 | 来源定义的稳定键 | 声明 typed deep link |

写入、已读与保留规则：

- 所有写入按 `dedupe_key` 幂等；重复投递不增加未读、不重发系统通知。
- 产生待处理项的事件不再额外创建同 `subjectKey` 的可见通知。
- `attention::notify` 保留旧 `bot_notifications` 兼容写入，供不支持活动能力的旧端使用；
  新端只展示统一账本，启用活动能力后伙伴行不再显示第二套数字未读徽标。
- 逐条标读写 `read_at`，幂等；旧 `mark_notifications_read` 仍按伙伴整批标读并落到
  同一状态；批量“全部标为已读”只作用于只读通知，不影响待处理项。
- 有界保留：最近 1000 条或 30 天内（以先到者为准），优先保留未读；过期或来源撤回
  后不再计入角标，历史详情可由来源深链回查。

## 5. 可扩展性与可投递性（Activity Notice Protocol）

### 5.1 通用 `ActivityNotice` v1 信封

活动提醒接受任意内置 source 或未来扩展投递的标准化只读通知；生产者不拥有未读/角标，
不直接操作数据库或 UI：

```json
{
  "schemaVersion": 1,
  "kind": "extension.ci.failure",
  "source": {
    "type": "extension",
    "id": "kode.ci-watch",
    "label": "CI Watch"
  },
  "subjectKey": "ci:repo:palm-device:run:42",
  "dedupeKey": "ci:palm-device:run:42:failed",
  "title": "主分支 CI 失败",
  "body": "3 个失败用例，已附来源链接。",
  "severity": "warning",
  "createdAt": 1798096400000,
  "expiresAt": 1798182800000,
  "deepLink": { "type": "url", "url": "https://ci.example/run/42" },
  "systemNotification": { "eligible": false, "reason": "" },
  "payload": { "runId": "42" }
}
```

协议约束：

- 必填：`schemaVersion`、`kind`、`source`、`subjectKey`、`dedupeKey`、`title`、
  `createdAt`、`deepLink`；`body` 可空，`severity` 默认 `info`。
- `schemaVersion` 只增不破；未知 `kind` 以通用通知卡渲染（来源 + 标题 + 正文 +
  可用的深链按钮），不崩溃、不进入待处理。
- `dedupeKey` 必须稳定；相同 key 重放幂等，不增加未读、不发系统通知。
- `subjectKey` 用于与待处理项折叠：同一底层事项正在等待处理时不重复显示只读通知。
- `deepLink` 使用 typed 变体（`session` / `task-center` / `host-panel` / `url`）；
  未知或失效类型显示“来源已不可用”，保留手动标读。
- `systemNotification.eligible` 只是请求资格；是否真正发系统通知由宿主结合用户偏好、
  免打扰时段、来源策略和权限决定，每个 dedupeKey 至多一次。
- 生产方只能提供摘要与引用，不提交原始 HTML、脚本、凭据或大附件；宿主裁剪长度并
  转义展示。来源可撤回（同一 dedupeKey 发送 `retract` 或 `expiresAt` 到期），撤回后
  不再计数。
- 未来扩展通过宿主声明的 `activity.deliver` 能力或内部桥接投递；不新增自己的侧栏入口
  或未读数字。待处理/审批仍走 `bot_tasks`，外部原始任务仍走 Task Center。

### 5.2 产生者边界

- **内置 source**：session 完成、watch 报告、任务完成、Task Center 同步通知。
- **未来扩展**：TAPD/企微 @、CI 结果、定时报告、团队提及等只读动态。
- **兜底选择**：原始外部任务 -> Task Center；需要用户批准/决定 -> `bot_tasks.status=needs_user`；
  只需阅读 -> ActivityNotice。三条路径不互相复制状态。

## 6. Task Center 交接契约

Task Center 不实现活动提醒 UI、未读数或审批状态；它向活动提醒投递同步通知并接收回执。
首版在活动提醒宿主定义并测试契约，Task Center 产品代码不在本变更实现范围。

### 6.1 `TaskCenterSyncNotice`

```json
{
  "schemaVersion": 1,
  "noticeId": "tc_notice_01J...",
  "providerId": "tapd",
  "installationId": "inst_01J...",
  "sourceName": "TAPD",
  "project": { "key": "70139249", "label": "支付平台" },
  "batchId": "batch_01J...",
  "count": 3,
  "highlights": [
    {
      "taskKey": "tc_01J...",
      "externalId": "bug:167826924",
      "title": "修复 Windows TCodex 回复同步",
      "cause": "mention",
      "severity": "high"
    }
  ],
  "deepLink": {
    "entry": "task-center",
    "filter": {
      "view": "new",
      "batchId": "batch_01J...",
      "source": "tapd",
      "projectKey": "70139249"
    },
    "highlightTaskKeys": ["tc_01J..."]
  },
  "systemNotification": { "eligible": true, "reason": "mention" },
  "dedupeKey": "tapd:inst_01J...:70139249:batch_01J...",
  "createdAt": 1798096400000
}
```

规则：

1. 首次全量基线不发送通知；之后按 `source + externalId` 增量 diff。
2. `noticeId` / `dedupeKey` 幂等；同批次重试不重复入库、不加角标、不重发系统通知。
3. 同同步窗口、同来源与项目的新增合并为一条通知；`count` 是新增任务数，整条通知
   只贡献 1 个未读；`highlights` 最多 5 条。
4. 只读通知层展示来源、项目、批次数量、高优先级摘要和「查看本轮新增」按钮。
5. 仅 `systemNotification.eligible=true` 可以请求系统通知（@我、直接指派、明确负责人
   变更等），并遵守免打扰和 Provider 策略。

### 6.2 打开与 `TaskCenterNoticeAck`

1. 用户点击同步通知：宿主打开 Task Center，并携带 `deepLink.filter` 与
   `highlightTaskKeys`；此时不立即标读。
2. Task Center 加载对应「本轮新增」列表后发送：

```json
{
  "schemaVersion": 1,
  "ackId": "ack_01J...",
  "noticeId": "tc_notice_01J...",
  "batchId": "batch_01J...",
  "viewedTaskKeys": ["tc_01J..."],
  "viewedAt": 1798096430000
}
```

3. 按 `(noticeId, ackId)` 幂等；首次有效回执写入 `read_at` 并让角标下降一次。
4. 用户先手动标读时仍保留深链；迟到 ack 只确认幂等，不再减计数。
5. Task Center 页面内始终只使用中性「本轮新增」筛选与行内「新」标记，不显示红色未读；
   若条目已生成待处理事项，只显示“活动提醒有待处理”链接，不复制审批按钮或计数。

## 7. 操作流畅性、性能与错误恢复

活动提醒既要“打开快、操作跟手”，又要保持状态诚实：

### 7.1 快照先行与事件驱动

- 客户端缓存最近一份 `ActivitySnapshot`；再次打开/切换回来立即渲染缓存，再在后台
  按 revision 对账，不闪空态。
- 首次无缓存时显示与真实列表几何一致的骨架，并保留加载文案；不能先闪“暂无事项”。
- 宿主通过 `activity.updated { revision }`（桌面经 `kodeNotifications` / DSH 通知流，
  移动端经 relay/sync-server）通知变更；客户端收到事件后做短去抖（约 120ms）合并
  连续写入，再按 revision 拉取一次快照。
- 事件流不可用时降级到 30 秒安全刷新 + focus/重连刷新；不轮询全量外部任务列表。
- 宿主按索引聚合 summary，活动列表只返回当前窗口/区间；通知有界保留，不把整库读入
  客户端。

### 7.2 逐条操作与失败恢复

- 每个待处理项/通知有独立 `busy`，只禁用该条目；不阻塞整个页面，不弹阻塞式确认框
  （删除等破坏性动作沿用现有内联确认）。
- 通用任务审批/拒绝继续沿用 `taskAct`；桌面企微外发草稿使用对应 owner 的
  `send-draft` / `sendDraft`（移动端仅拒绝），等待后端确认后更新原对象并立即重读活动
  快照；不提前伪造任务状态或角标下降。
- 标读/ack 使用稳定幂等键；按钮立即进入 pending 视觉，但角标以宿主确认后的 revision
  为准；失败时回滚视觉状态、保留条目/草稿/补充意见，并显示行内错误和重试。
- 打开来源会话不改变角标；深链到 Task Center 时按钮显示“正在载入本轮新增…”，
  Task Center 加载完成并回执后才标读；来源不可用时显示内联说明，保留手动标读。
- 切换「需要你处理 / 通知/动态」、展开步骤、滚动位置、输入框内容在事件刷新后保持；
  条目操作期间不重排；角标/按钮/图标使用稳定尺寸，避免布局跳动。
- 桌面打开企微详情时先渲染列表快照中的群名、决定摘要与草稿摘要，再在后台加载完整
  上下文；加载期间保留真实标题与关闭入口，失败时保留卡片/角标和可重试提示，不能退化
  成空详情或把截断的 `bot_tasks.detail` 当作完整上下文。移动端直接进入现有
  `BotTaskDetailScreen`，以 `_DecisionPanel` + `_BackgroundSection`（10 行折叠、可展开
  全部）展示完整上下文，不引入第二套详情组件。
- 企微草稿编辑只在桌面详情开放，采用失焦/短防抖保存并显示“保存中 / 已保存 / 保存失败”；
  发送动作始终携带当前正文。移动端不提供编辑或发送，只读展示草稿/上下文并保留拒绝；
  发送中锁定桌面端的发送与忽略，完成后以原 owner 状态和宿主 revision 更新列表与角标。
- 桌面详情抽屉使用对话框语义：焦点进入关闭按钮，`Escape` 与遮罩可关闭，关闭后焦点回到
  原卡片；移动端复用 `BotTaskDetailScreen` 的返回导航与列表滚动保持。抽屉只覆盖活动
  内容区并保留 Kode 侧栏，头部与底部固定，正文独立滚动且不遮挡正文或输入区。

### 7.3 可访问性与动效

- 键盘可遍历 tabs、卡片操作、输入、深链；`:focus-visible` 使用现有 focus ring。
- 未读点有 `aria-label`/文本语义；角标 `aria-label` 报告真实总数（99+ 时也报告真实值）。
- 过渡 120–180ms；`prefers-reduced-motion` 移除动画；加载/错误状态有 `aria-busy` /
  `role=status` / `role=alert`。

## 8. 移动端对齐与未读数同步

### 8.1 现有移动端基线

- Mobile `BotTasksScreen` 读取 `/api/v1/messaging/workbench/watches`（tasks + revision），
  默认筛选 `needs_user`，复用伙伴任务卡片批准/拒绝/状态动作；`bot.board.updated`
  事件通过 relay / sync-server 转发后去抖刷新。
- 现有移动端已细调过 `GlassSurface` 卡片、`_DecisionPanel` 决策摘要、状态 badge、
  `BotTaskDetailScreen` 的 10 行 `_BackgroundSection` 折叠展开、`建议` 输入与底部
  `拒绝/同意` 动作栏；`BotTask.canApproveOnMobile` 仅对 `plan` 为 true，`outbound`
  企微草稿显示 `outboundDesktopOnlyHint` 且移动端只可拒绝，实际发送由桌面 `sendDraft`
  完成。活动提醒不得重造这些组件或越过该能力边界。
- Mobile 首页 AppBar 的 bot tasks 图标使用 `botTasksPendingCountProvider`，当前只统计
  `bot_tasks.status=needs_user` 数量；共享记忆使用独立 `memoryPendingCountProvider`。
- 该口径与桌面活动提醒不一致：没有 watch run、会话待处理、通知未读和全局已读；
  若两端各算一套，角标会分叉。

### 8.2 对齐原则与信息架构

- **同一事实源**：移动端不再维护独立的“活动未读数”；首页活动提醒入口和活动提醒页读取同一
  宿主 `ActivitySnapshot.summary` 与 revision。
- **同一命名与分层**：侧栏/首页入口统一叫「活动提醒」，页面标题「活动提醒」，两层统一
  「需要你处理」「通知/动态」，角标 0 隐藏、99+、琥珀/红色语义一致。
- **直接复用现有移动端任务体验**：活动提醒页的任务卡直接使用 `BotTasksScreen` 的
  `_TaskCard`（`GlassSurface`、`BotAvatar`/`BotIdentityLabel`、`_StatusBadge`、
  `_DecisionPanel`、`_ApprovalActions`），点击卡片进入 `BotTaskDetailScreen`
  （`GlassScaffold`/`GlassAppBar`、`_DetailSection`、`_BackgroundSection`、`建议`、
  `_DetailActionBar`）。完整任务板（全部状态）保留为活动提醒页「需要你处理」的深链或伙伴
  内入口，不删除原有状态筛选。
- **企微草稿按能力分层**：`wecom_reply_draft` 在移动端只读展示 `decision_summary` /
  `decision_support` 与 `_BackgroundSection` 中的完整上下文；不再额外显示「待发送消息」
  区段，避免和决定摘要中的回复重复。底部只保留「拒绝」，并显示「这条消息草稿请在
  Kode 桌面端确认并发送。」的桌面引导；不提供移动端编辑、直接 `send-draft` 或发送到群。
  桌面活动提醒才提供编辑草稿与确认发送。`kind=outbound` 草稿继续沿用同一桌面发送边界，
  并按原仓 `BotTaskDetailScreen` 显示既有的「待发送消息」区段。
- **通知对齐**：移动端活动提醒页新增通知列表，复用与桌面相同的通知摘要字段、Task Center
  同步通知卡、深链和标读交互；移动端视觉沿用 glass 主题与 16/22px 圆角，但信息层级、
  按钮文案与状态规则与桌面一致。
- **共享记忆独立**：移动端记忆入口与角标保持独立，不进入活动提醒角标。
- **旧端兼容**：宿主用 capability（如 `activity_center_v1`）声明新读模型；旧移动端
  继续使用现有 bot task 计数与 `bot.board.updated`，不展示伪造的“已同步”数字。
  新版移动端在启用 activity capability 后隐藏旧的 bot tasks 独立计数，改为活动统一角标。

### 8.3 未读数同步协议

**全局已读、不是每设备各自维护**（与企微全局未读口径一致）：

1. 宿主 activity ledger 保存每条通知的 `read_at`，并维护单调 `revision` 与
   `summary { badgeCount, actionCount, unreadNoticeCount }`。
2. 桌面 DSH 客户端通过宿主 `/api/kode/activity`（或等价本地代理）读取快照/订阅
   `activity.updated`；移动端经既有 `kode-relay` / `kode-sync-server` 隧道访问
   `GET /api/v1/messaging/workbench/activity` 及对应 read/ack 动作。
3. 现有 sync-server / relay 的 setup 分发需新增 additive kind：
   `activity_snapshot`、`activity_read`、`activity_ack`（以及必要的 `activity_read_all`）；
   全局 WS 事件白名单新增 `activity.updated { revision, summary }`，沿用
   `bot.board.updated` / `memory.pending` 的转发与重连补偿机制。
4. 在桌面标读/全部标读/ack 或处理待处理项后，宿主写 ledger 或原任务、递增 revision、
   发布 `activity.updated`；移动端收到后按 revision 拉取快照，角标与列表一致下降。
   反向在移动端标读/ack/审批后，桌面收到同一事件并收敛。
5. 动作状态仍由原 owner 决定：伙伴任务动作通过现有 `bot-tasks` API 写回，成功后再由
   宿主重算 summary 并发布 `activity.updated`；活动提醒不自行扣减 actionCount。
6. 并发/重放：read/ack 幂等，同一 notice 的重复 ack/标读不重复减计数；两个设备同时
   操作时由宿主 revision 串行化，后到客户端拉取最新快照收敛。
7. 离线与重连：移动端缓存最后快照；标读/ack 可携带客户端幂等键在重连后重试，随后
   重新拉取快照对账；审批/发送等外部动作仍要求在线，沿用现有失败提示。
8. 系统推送：当前移动端没有 APNs/FCM 基础设施，v1 不新增手机系统推送；移动端通过
   应用内角标与事件获得实时感知。未来若接入推送，复用同一 `systemNotification`
   资格、Provider 策略和静默时段。

### 8.4 移动端设计稿

设计稿文件：

- `docs/design/activity-center/activity-center.html`、`activity-center.png`、
  `activity-center-notifications.png`、`activity-center-wecom-detail.png`、
  `activity-center-wecom-needs-review.png`：桌面活动提醒交互稿、两层截图与企微回复
  草稿详情/结果待确认截图；
- `docs/design/activity-center/activity-center-mobile.png`：桌面窄视口（430px）响应式截图；
- `docs/design/activity-center/activity-center-mobile-app.html` 与
  `activity-center-mobile-app.png`：移动端 App 对齐稿，展示「活动提醒」AppBar 角标、
  `需要你处理 / 通知/动态` 两层、复用 `BotTasksScreen` 的 `_TaskCard` 与 Task Center
  同步通知卡，以及桌面/手机同步状态与未读数变化说明；同一组设计稿还包含
  `BotTaskDetailScreen` 风格的企微回复草稿只读详情
  `activity-center-mobile-app-detail.png`（完整上下文、背景折叠、建议输入、仅拒绝和
  桌面发送引导，不含移动端编辑/发送）。

## 9. 页面结构与交互

### 9.1 顶部

- 图标 + 标题「活动提醒」；状态行 `5 项待处理 · 3 条未读`，不写说明性段落。
- 两层切换：`需要你处理 · 5`、`通知/动态 · 3`；切换保留选择状态与滚动位置。
- 通知层提供「未读优先」和「全部标为已读」；全部标读只作用于只读通知。

### 9.2 需要你处理

- 类型概览：计划、草稿、工作区权限、关注任务、普通任务、会话问答。
- 按最近更新倒序；首项在宽度足够时展开完整详情。
- 每条显示来源伙伴/会话、类型、标题、决定摘要/原因、时间、主要与次要动作。
- 计划卡：`decision_summary`、`decision_support`、步骤、背景、补充意见、批准/不同意/
  打开来源会话；长内容支持折叠/展开。
- 工作区权限卡：动作、`git_url`、理由、申请/现有/变更后工作区、批准/不同意。
- 普通消息草稿卡：接收会话、正文摘要、发送/不发；失败保留编辑内容。
- 企微回复草稿卡：桌面专用卡展示来源群、主核心命中摘要、拟回复预览、其他核心命中数、
  「查看详情并确认 / 打开群聊」与 `needs-review` 等状态，不直接外发；移动端直接复用
  `BotTasksScreen` 的 `_TaskCard`（`decision_summary` / `decision_support` / 状态 badge），
  点击整卡进入 `BotTaskDetailScreen`，不新增另一套卡片样式。
- 关注运行卡：运行摘要、触发原因、去处理/打开会话。
- 普通任务卡：原因/到期时间、会话入口、允许的现有状态动作。
- 会话交互卡：审批/计划待审/待回答标签、摘要、去回答；打开来源会话中的现有控制。

#### 9.2.1 企微回复草稿详情（为什么必要）

企微自动回复需要点击详情，原因不是“列表放不下”，而是这类事项具有外部发送后果，
且决策依赖完整上下文：

1. **避免误发**：桌面列表卡直接发送容易把“浏览”变成“对外发消息”；真正的发送应放在
   用户已经看到目标群、上下文和完整正文的桌面详情主按钮；移动端不提供发送。
2. **上下文决定是否该回**：主核心消息之外，本批其他核心命中、关键上文、后续澄清和
   附件经常改变结论；只看一行摘要无法安全判断。
3. **草稿需要完整审阅与修改**：完整正文可能接近 4096 字，列表 textarea 既难读又容易
   误触 Enter；桌面详情提供完整编辑区、字符计数和保存状态，移动端只读并可提交建议。
4. **状态会异步变化**：`sending`、`sent`、`expired`、`needs-review` 各有不同安全含义，
   尤其是“API 已接受不等于送达/已读”和“结果未知禁止自动重试”，必须有稳定位置说明。
5. **保留来源与可追溯**：详情内可明确显示来源群、核心消息时间/发送人、附件和
   `打开群聊`，同时保持待处理项直到真实发送/忽略/失效同步。

**桌面布局：统一右侧详情抽屉（600px）**

- 头部：`企业微信 · 自动回复审批` 眉题、目标群名、生成/更新时间、「回到原始对话」
  与关闭按钮；状态由抽屉内状态横幅承担。抽屉只覆盖活动提醒内容区并压暗列表背景，
  保留 Kode 侧栏与左侧列表上下文。
- 状态横幅：按状态显示“确认后发送”“发送中”“API 已接受”“已失效”“发送结果待确认”
  及安全说明；颜色不是唯一信息，必须有完整文案。
- 核心命中：最后一条核心命中作为主问题置顶完整展示（发送人、时间、类型、正文、附件
  元数据）；同批其他核心命中可展开查看，并显示数量，不把较早核心命中合并成一句摘要。
- 群聊上下文：按“上文 / 后续”时间线展示插件返回的有界上下文，默认展示决定所需的关键
  几条，可展开/内部滚动查看本批已保留的更多消息；超出 50 条 / 8000 字符或缓存未保留
  的内容必须显示“另有 N 条未显示/已截断”，不能伪造。
- 回复草稿：完整可编辑 textarea（上限 4096 字）、格式标签、字符计数、保存状态；下方
  说明“发送时会按当前账号规则添加前缀，并再次校验本人未回复、任务有效性与限频”。
- 底部固定动作：`忽略 / 暂不处理`、`打开群聊` 与主按钮 `发送到群`；`sending` 时主按钮
  变为 `发送中…` 并禁用，`expired` 禁用为 `已失效`，`needs-review` 禁用为 `禁止重试`，
  `sent` 只读显示 `已提交（API 已接受）`。失败在草稿下方内联报错并保留当前正文。

**移动端：复用 `BotTaskDetailScreen` 的只读拒绝详情**

- 顶部复用 `GlassScaffold` / `GlassAppBar`「任务详情」与返回按钮，不另造“回复草稿”头部。
- 首张 `GlassSurface` 复用 `BotAvatar` + `BotIdentityLabel` + `_StatusBadge`「待你处理」、
  19px 标题与 `_DecisionPanel`（`decision_summary` + `decision_support`），并在企微外发
  草稿上显示 `outboundDesktopOnlyHint`：「这条消息草稿请在 Kode 桌面端确认并发送。」
  桌面限定草稿的 support 文案可适配为「桌面端确认后发送至『群名』」，避免暗示移动端有
  「同意」动作。
- 后续使用现有 `_DetailSection` / `_BackgroundSection`：
  - `kind=outbound` 草稿沿用原仓「待发送消息」`_DetailSection` 只读展示 `payload.content`；
  - `wecom_reply_draft` 自动回复草稿不显示独立「待发送消息」区段：`_DecisionPanel`
    已经展示问题与完整回复，`_BackgroundSection` 展示完整上下文，避免重复内容；
  - 「背景信息」展示 `task.detail` 中的完整问题、其他核心命中与有界上下文，默认 10 行
    折叠，右上角「展开全部 / 收起」保留原仓交互；
  - 「建议」复用原 TextField「补充或修正建议（可选）」，不提供移动端草稿编辑。
- 底部复用 `_DetailActionBar` 的「拒绝」OutlinedButton，不显示「同意」或「发送到群」；
  键盘/安全区处理保持现有实现。`needs-review` 时显示“结果待确认，禁止自动重试”的
  内联说明；`expired/cancelled` 时沿用 quiet 状态且不显示动作栏。
- 移动端的 `outbound` 草稿继续遵循 `canApproveOnMobile=false`；`dsh-wecom-chat` 自动回复
  草稿推荐在实施阶段通过共享能力规则同样映射到该边界（见 4.2.1），不在移动端维护第二
  套发送或编辑逻辑。

异步待办、工作区权限、outbound 与企微回复草稿统一复用桌面右侧详情抽屉；阻塞会话项
仍整卡跳来源会话，不弹抽屉。移动端统一复用 `BotTaskDetailScreen` 的只读/拒绝体验。

### 9.3 通知/动态

- 每条显示未读点、来源标签、标题、摘要、时间、打开来源、标为已读。
- Task Center 同步通知显示项目、数量、最多 5 条高优先级摘要、高优先级/系统通知去重
  说明和「查看本轮新增」；点击打开 Task Center 并等待 ack 后下降角标。
- 已读通知继续留在时间线但降低强调；来源不可用时保留手动标读。
- 未读通知来源折叠规则：同 `subjectKey` 仍有待处理项时不重复展示。

### 9.4 状态与响应式

- 首次读取：几何稳定的骨架；不闪空态。
- 空态：无待处理且无未读通知时显示明确文案；筛选为空与实际无数据区分。
- 错误：显示错误和重试，保留已有快照，不把失败误报为空。
- 视觉：沿用 Kode 深色、克制、高信任工作台风格；主内容最大宽度约 920px；
  **重复条目使用分隔线/表面层级而非每项大卡片嵌套**，结构化卡片圆角 ≤8px；
  无渐变球、营销标题、装饰性大指标卡。
- 窄窗口：操作换行、文本区增高、标题/路径/步骤任意断行、不遮挡；键盘焦点可见；
  颜色不是唯一状态表达。
- 详情：桌面统一使用右侧 600px 抽屉，只覆盖活动内容区并保留 Kode 侧栏；头部与底部
  固定、正文独立滚动，低于 720px 时抽屉占满内容区宽度；移动端复用
  `BotTaskDetailScreen` 的全屏详情；长群名、消息、附件名、草稿和禁用原因均不得溢出。

## 10. 兼容与迁移

- 活动能力通过宿主 capability/API 检测启用；旧宿主保留现有伙伴通知徽标与通知偏好，
  不显示半可用的活动提醒入口或伪造角标。
- 新宿主启用活动提醒后，伙伴行不再显示第二套数字未读徽标；会话侧栏的 pending
  非数字定位标记可以保留。共享记忆角标保持独立。
- `activity_notifications` 迁移 `bot_notifications` 中仍有价值的历史记录；旧批量
  `mark_notifications_read` 仍可用并更新同一状态；旧 SSE 帧保留兼容窗口。
- `bot_tasks`、`bot_watch_runs`、session status 与 Agent permission 状态机不变。
- 企微自动回复仍由 `dsh-wecom-chat` 拥有草稿与发送状态机；`outbound` 草稿继续由
  `bots-api.sendDraft` 在桌面发送。没有专用适配的旧端继续显示插件原草稿条或通用任务；
  新桌面活动提醒用 `payload.wecom_chat` / 来源元数据识别专用详情，动作回到 owner 服务；
  移动端直接复用 `BotTasksScreen` / `BotTaskDetailScreen`，保持只读上下文与拒绝能力，
  不把桌面专用编辑/发送能力带到移动端。
- 移动端通过能力协商切换统一活动摘要；未升级的移动端继续旧口径，不假装已同步。

## 11. 分阶段落地与验证

### 阶段 0：Spec 与设计稿（本次，待用户确认）

- 完成 proposal/design/spec/tasks、桌面与移动端对齐设计稿；运行 SpecOps 校验；
  **不改产品代码、不 push、不合并**。

### 阶段 1：宿主活动核心与桌面活动提醒

- `activity_notifications` 表、迁移、幂等写入、标读、ack、revision、summary、SSE；
- 统一活动读模型聚合伙伴任务/关注运行/会话交互；
- 识别 `dsh-wecom-chat` 同步的回复草稿并投影为 `wecom_reply_draft`，接入专用列表卡、
  完整上下文详情和 owner-only 编辑/发送/忽略动作，不复制草稿状态机；
- 桌面侧栏入口、角标、两层页面、复用的 KanbanCard/会话交互卡、通知卡；
- TaskCenterSyncNotice/ack、深链、高优先级系统通知门控；旧伙伴通知回退。

### 阶段 2：移动端对齐与未读数同步

- relay/sync-server 增加活动 setup 端点与 `activity.updated` 转发；
- 移动端 `activitySummaryProvider` 替换本地 bot task 计数（capability 启用时）；
- 移动端活动提醒页两层列表、复用任务卡/详情、通知卡、深链和标读；
- 移动端企微回复草稿复用 `BotTasksScreen` / `BotTaskDetailScreen`：只读展示完整
  `decision_summary` / `decision_support` 与 10 行可展开 `背景信息`，不重复显示
  「待发送消息」；`kind=outbound` 才沿用原仓 `outboundMessageSection`。底部仅保留拒绝，
  发送引导桌面；实施时补齐 `wecom_reply_draft` 在共享 `canApproveOnMobile` 规则中的桌面
  限定，不新增移动端编辑/发送路径；
- 离线重连、并发标读、桌面↔移动端角标一致性测试。

### 阶段 3：可扩展投递与更多来源

- `ActivityNotice` v1 `activity.deliver` 扩展能力与未知 kind 降级；
- 接入 TAPD/企微 @、CI、团队提及等只读通知；
- 后续跨 host、手机系统推送与保存视图另立 spec。

### 测试/验收

- 去重、角标 0/1/99/100、共享记忆隔离、待处理清除、通知标读/全部标读、失败恢复；
- `TaskCenterSyncNotice`/`TaskCenterNoticeAck` 幂等、首次基线不提醒、深链与系统通知门控；
- `ActivityNotice` 通用契约、未知 kind、过期/撤回、扩展投递；
- 桌面企微回复草稿专用卡/详情、编辑保存、发送中防重复、API 接受文案、失败保留正文、
  `needs-review` 禁止自动重试、`expired` 禁发与角标更新；
- 移动端复用 `BotTasksScreen` / `BotTaskDetailScreen` 的卡片/详情样式、`outbound` 桌面
  提示、10 行背景折叠展开、建议输入与仅拒绝动作；自动回复草稿不显示重复的「待发送
  消息」，不出现移动端编辑或直接发送；
- 桌面快照缓存/SSE/焦点刷新、移动端 setup/事件/revision/离线重试/跨端一致性；
- 窄视口、详情抽屉/全屏滚动与键盘、reduced motion、i18n；各端定向测试与真实桌面/
  手机验证。

## 12. v1 用户已确认的实现决策（历史，与第 13 节冲突处以第 13 节为准）

1. **基线**：分支必须基于原仓 `upstream/main` 最新提交，不基于旧 main。
2. **命名**：侧栏入口、页面标题与可访问名统一为「活动提醒」。
3. **范围**：v1 只交付桌面入口与功能；移动端保持 `upstream/main` 线上体验，不改代码、
   测试或设计，也不做跨端未读同步。
4. **单层页面**：v1 只展示「待你处理」，不显示「通知/动态」页签。通知账本、
   `ActivityNotice` 与 Task Center 交接契约保留为后续能力，但不计入角标。
5. **角标**：只计算待处理项，始终使用琥珀色；0 隐藏、1..99 精确、100+ 显示 `99+`。
   共享记忆角标独立；Task Center 不挂未读红点；伙伴旧数字徽标保持原行为。
6. **桌面卡片**：直接复用共享记忆样式——两列网格、同一行顶部对齐、`12px` 间距与圆角、
   左侧 `3px` 色条、头部胶囊、正文块和底部动作区；不做左右交错的瀑布流，窄视口单列。
7. **整卡与按钮**：整卡可点击，异步项打开上下文详情，阻塞会话项打开原会话；按钮统一
   右下角，次要在左、主操作最右，按钮不触发整卡导航。详情不是批准/拒绝的必经步骤。
8. **阻塞项**：`approval` / `plan-review` / `question` 保留来源会话原生卡片；活动提醒
   只做导航，不复制审批/回答按钮，不提前清除条目。阻塞期间插话模式强制降级为 queue。
9. **异步任务与企微草稿**：异步任务复用 `KanbanCard` / `taskAct`；企微回复草稿卡片直接
   展示问题与拟回复，提供「暂不处理 / 发送到群」，整卡进入详情编辑和查看完整上下文。
   发送复用原 owner 保护；`sent` 只表示 API 已接受，`needs-review` 禁止自动重试。
10. **会话内原文锚点**：最终视觉已确认——复用共享记忆卡片，放在产生它的原文位置，
    同轮多条聚合为一张，作为活动提醒跳转锚点，用户看到时可直接审批；不 sticky、不塞
    输入区、不加看板、不改 TAPD/MR 面板。v1 先做会话级跳转降级，实际内联卡片待生产者
    补齐稳定 `sourceAnchor` 后接入，不伪造锚点。
11. **详情容器**：所有异步待办、工作区权限、outbound 与企微回复草稿统一使用右侧
    600px 抽屉；只覆盖活动内容区并保留 Kode 侧栏与列表上下文，固定头部/底部，正文独立
    滚动，任务摘要纯文本，按钮统一 28px。阻塞会话项仍整卡跳来源会话，不弹抽屉。

## 13. v2 最新设计（2026-12-28，权威）

### 13.1 信息架构与筛选

- 侧栏入口、页面标题与可访问名继续统一为「活动提醒」；需求中的「活动中心」是能力名。
- 页面顶部只放两个 tab：默认选中的「待你处理 N」+「已处理」。不再放「全部」，也不把
  `planned` / `in_progress` / `waiting` 等任务状态做成筛选 chips。
- 活动中心是收件箱：待你处理负责决策与导航，已处理负责只读回查；通知账本、
  `ActivityNotice` 与 Task Center ack 仍由宿主保留，但不进入 v2 页面与角标。
- 移动端与 TUI 保持现有 `upstream/main` 体验，本轮不改。
- 侧栏独立分支的「等待操作 N」入口保留为快捷筛选，不并入活动中心计数或数据源。

### 13.2 待你处理：来源与分组

- 只聚合三类来源：
  1. 会话 pending interaction：`approval` / `plan-review` / `question`；
  2. `bot_tasks.status=needs_user` 的异步伙伴任务（计划、普通任务、工作区权限、outbound
     等），与移动端使用同一任务数据源；`bot_watch_runs.status=needs_user` 暂不纳入；
  3. 通过 `kodeActivity` 扩展点注册的有效插件 pending 项。
- 阻塞会话项独立成组并置顶；异步伙伴任务与插件活动项在后，按 `updatedAt` 倒序稳定
  排序。角标数始终等于待处理项总数。
- 所有条目是原事实的只读投影，不在活动中心创建第二套任务/审批/草稿状态。
- `plan-review` 从 `user-questions/request` 的 `intent.kind === 'plan-review'` 识别，
  不能一律归到普通 `question`；同时兼容 `plan-review/request`。

### 13.3 阻塞会话项

- 展示：警示边界/色条 + 「阻塞当前会话」胶囊 + 等待类型胶囊（待确认/计划待审/待回答）
  + 来源会话标题/摘要 + 时间。
- 卡内只保留「去会话处理」；整卡与按钮都只打开来源会话（优先 `targetSessionId`），
  MUST NOT 复制批准/拒绝/修改/回答按钮，MUST NOT 打开抽屉。
- 计入待你处理角标；只有原会话原生卡片完成交互使 pending 解除后，条目与角标才下降。
- pending 的 createdAt/updatedAt 在请求开始时确定并保持稳定，刷新不抖动、排序不跳动。

### 13.4 异步伙伴任务

- 卡片统一使用共享记忆卡片壳：两列网格、同行顶部对齐、12px 间距/圆角、左侧 3px 色条、
  头部来源/类型/异步/时间胶囊、标题、正文块、支持/背景与右下角动作区。
- 卡内直接动作复用 `taskAct`：计划/工作区权限为「不同意 / 批准」；outbound 为
  「不发 / 发送」；普通任务为「标为完成 / 继续」等。按钮不触发整卡导航。
- 整卡打开右侧 600px 抽屉：固定头尾、正文独立滚动；摘要纯文本，支持说明、工作区详情、
  步骤、outbound 正文、完整上下文不截断；有来源会话时头部提供「回到原会话」。
- 步骤最多展示前 12 步；超过时明确显示「另有 N 步未显示」，不静默截断。
- 动作失败保留条目、输入与角标并显示错误；不以本地乐观状态减数。

### 13.5 插件自定义 ActivityItem 扩展点

#### 13.5.1 宿主服务

- Kode 宿主提供 `kodeActivity` 服务（`contractVersion = 1`）：
  - `registerProvider(provider)`：校验并注册/替换 provider，返回幂等 dispose；
  - `notify(providerId?)`：通知活动快照失效，接入既有 `activityChanged` /
    `watches_changed` 事件唤醒刷新；
  - 内部 `list` / `listProcessed` / `act` 调度。
- Provider 形态：
  `{ id, version?, contractVersion: 1, list(context), listProcessed?(context), act?(request) }`。
  未知 contractVersion 的 provider 被安全忽略并记录警告，不影响内建来源或其他 provider。
- `list` / `listProcessed` 默认 5s 超时，`act` 默认 15s 超时；每个 provider 的异常/超时
  互相隔离；错误日志按 provider/消息去重，避免轮询刷屏。

#### 13.5.2 ActivityItem 契约

- 稳定字段：
  - 标识：`schemaVersion`、`id`（provider 内稳定）、`title`、`summary`；
  - 展示：`scopeLabel`/`scope`、`kindLabel`、`kindTone`、`status { value, label, tone }`、
    `tags`、`createdAt`、`updatedAt`、`sessionId`；
  - 覆盖关系：`supersedes`（内建 pending/processed entityKey 列表）；
  - 卡片：`card { title?, meta?, blocks?, summary?, rationale?, actions? }`；`meta`
    用作标题下的单行弱化锚点（例如目标群），长内容自然换行，不放进标题；
  - 抽屉：`drawer { eyebrow?, title?, meta?, banner?, sections?, footerNote?, actions? }`；
  - 动作：`actions[] { id, label, style, scope, disabled, disabledReason?, busyLabel?,
    confirmLabel?, payload? }`，支持 primary/outline/danger/blue/ghost、右下角主次顺序与
    两段确认。
- 内容块类型：
  - `text`（label? + text）；
  - `field`（label + value）；
  - `context`（label? + text，内容框）；
  - `steps`（steps[]，渲染最多 12 步并显示溢出说明）；
  - `draft`（value、editable、maxLength、format、saveActionId、saveLabel、ariaLabel、
    footNote）；
  - `notice`（tone、title?、text）。
  - 未知类型有 text/value 时降级为文本，否则忽略；缺失 id/无法解析的项跳过并记诊断。
- 归一化上限：单 provider items/actions/blocks/tags/文本长度均有裁剪上限；重复
  entityKey 去重；未知字段忽略；未知 schemaVersion 尽可能按已知字段降级。
- `supersedes` 仅由有效插件项生效：provider 正常时隐藏匹配的内建 bot task（pending）
  或关闭任务（processed）；provider 失败/超时/未注册时内建 bot task 兜底继续可见。

#### 13.5.3 Action 调用与刷新

- 客户端不直连插件专用 HTTP；插件动作用 owner-only `/api/kode/activity` 的
  `plugin_action` 进入宿主，调用 `registry.act({ providerId, itemId, actionId, payload,
  requestId, signal })`。
- 成功/失败后宿主返回最新活动快照并广播失效；插件 handler 自己维护其业务状态机
  （校验、防重复、状态回写），Kode 只负责调用与刷新。
- 插件动作失败返回结构化 `{ ok:false, code, error }`，保留条目/草稿/角标并显示错误。

### 13.6 dsh-wecom-chat 插件迁移与 Kode 去硬编码

- `dsh-wecom-chat` 在独立 worktree/分支实现 contractVersion 1 provider：
  - `list`：把 pending/sending/needs-review 草稿投影为插件活动项，卡片标题只放问题，
    目标群填 `card.meta`（不放进标题），正文只放单一「回复草稿」（草稿即建议回复，
    不另设 suggestedContent / 建议回复块），不填待确认态的底部提示语与标签；状态胶囊
    （待确认 / 发送中 / needs-review）、动作（发送到群 / 暂不处理 / 编辑），仅
    sending/needs-review 追加简洁状态说明；并用 `supersedes` 覆盖对应创建出的 bot task；
  - `listProcessed`：把 sent/ignored/expired 草稿投影为只读已处理项（结果标签/时间/
    会话），用于和已关闭 bot task 去重；
  - `act`：支持 `edit`（保存草稿）、`send`（发送到群）、`ignore`（暂不处理），复用
    `editDraft` / `sendDraft` / `ignoreDraft` 的校验和防重复；`needs-review` 禁止自动
    重试/编辑，已过期禁止发送/编辑；发送失败保留正文并返回结构化错误。
- 插件通过 `ctx.inject(['kodeActivity'], ...)` 注册；旧 Kode 无 `kodeActivity` 时仍保留
  通用 bot task 作为移动端/伙伴看板兜底。
- Kode 侧删除：`payload.wecom_chat`、`wecom_reply_draft`、`wecom_outbound_draft`、
  `WECOM_CHAT_API`、`WECOM_AUTO_API`、`wecomOwnerCall`、`ActivityWeComDraftCard`、
  `ActivityWeComDraftDetail` 以及活动中心 WeCom 专用 CSS/文案分支；用 `rg` 检查证明
  无残留。通用 outbound 任务不再按 WeCom 特判。

### 13.7 已处理只读回查

- 窗口：最近 24 小时或最近 50 条（先到者为准），按 `resolvedAt` 倒序；分页返回
  `processedItems` / `processedTotal` / `processedHasMore`，前端「加载更多」追加下一页。
- 只读来源：
  - 主任务板最近 24h 关闭的 `bot_tasks`（done/cancelled）及 outcome/reason；
  - 当前 host 进程内最近解除的会话阻塞只读记录（有界 24h/50，不持久化为独立状态机，
    不驱动 pending/角标）；
  - 插件 provider 可选 `listProcessed` 只读投影。
- 每行：结果胶囊（已批准/已拒绝/已回答/已发送/已忽略/已过期/已完成等）+ 标题 + 来源/
  摘要 + 处理时间 +「回到原会话」（无来源会话时禁用并说明）。
- 不参与角标、不改变待你处理、不提供撤销、API 不接受撤销类动作。说明明确：审批反悔
  回到原会话停止或继续提修改；已发送消息不可撤回。

### 13.8 可靠性项（P1/P2 纳入）

1. **阻塞项 pending 实时刷新**：宿主在 pending 新增/解除时触发 `onPendingChange` 广播；
   客户端 notifications 服务暴露 pending/resolved 事件，活动中心立即刷新，不再只靠 15s
   轮询。`plan-review` 分类修正，`sessionNoticeSubtitle` 补齐。
2. **pending 时间戳稳定不抖**：请求开始时记录 `createdAt/updatedAt` 并随 pending 事件
   透传；活动 API 另有按 entityKey 的首次观测兜底表，绝不在每次快照用新的 `Date.now()`。
3. **卡片/抽屉 phase 从快照同步**：插件项的状态/动作/内容在每次渲染直接取最新快照 item；
   本地只保留 busy/确认/草稿/错误等瞬时状态；快照变化（needs-review/expired 等）时
   卡片与抽屉同步更新，不再冻结首次 phase。
4. **草稿保存竞态**：抽屉草稿块按 item 维护独立本地草稿/dirty/epoch；保存串行/带 epoch，
   陈旧响应忽略；未保存输入不被后台快照覆盖；发送时携带当前草稿或先完成保存。
5. **发送失败回退**：发送失败清除 busy、保留草稿与条目、内联报错，并以刷新后的权威
   快照回退（pending/needs-review/expired）；不乐观移除/减角标。
6. **步骤 12 步截断**：任务抽屉与插件 `steps` 块最多渲染 12 步，超出明确提示「另有 N
   步未显示」，不静默丢弃。
7. **刷新在途事件补刷**：`refreshActivity` 在请求进行中收到事件/动作触发时记录补刷标记，
   当前请求结束后补发一次；避免事件丢失导致旧快照停留。
8. **已不适用/被取代的 v1 项**：单层待你处理被双 tab 取代；`watch_run` 不再进入活动
   中心；Kode 本地的 WeCom phase/专用卡片/专用抽屉/直接插件 HTTP 调用被删除，由
   ActivityItem + provider 快照 + 通用 action handler 取代；`sourceAnchor` 内联卡片仍
   属后续契约，不在本轮伪造。

### 13.9 样式、无障碍与验证

- 视觉基线：`desktop-activity-v2.html/.png`（待你处理）、
  `desktop-activity-v2-processed.png`（已处理）、`desktop-activity-v2-drawer.png`（插件抽屉）、
  `desktop-activity-v2-task-drawer.png`（任务抽屉）、插件状态图与 `narrow.png`。
- 两列网格、同行顶部对齐、12px 间距/圆角、3px 色条、28px 按钮、窄屏单列；无截断/重叠。
- 顶部仅两个 tab；阻塞项警示条/胶囊/仅导航；异步与插件项共享抽屉壳；摘要纯文本；
  focus-visible、键盘 Enter/Space、Escape/遮罩关闭与焦点恢复、reduced motion、8 语言文案。
- 测试：registry 契约/异常/超时/兼容、activity API 聚合/processed/plugin_action/去重、
  session-notifications 实时与稳定时间戳、client-presentation UI 行为与几何、插件侧
  provider 单测；DSH 全量测试/build/i18n/diff 检查；隔离 Kode.app 实测待你处理、已处理、
  抽屉、空态、窄屏、插件失败回退与 `rg` 去硬编码证明。
