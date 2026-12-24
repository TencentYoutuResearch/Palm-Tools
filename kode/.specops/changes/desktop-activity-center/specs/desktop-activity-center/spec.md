---
schema_version: 2
id: desktop/activity-center
kind: spec
document_class: normative
spec_type: capability
title: 桌面端与移动端统一活动提醒
status: draft
verifies:
  - rust
  - typescript
paths:
  - integrations/dsh/src
  - integrations/dsh/test
  - integrations/dsh/packages/transport
  - crates/kode-bridge/src/messaging/ext
  - crates/kode-bridge/src/cloud_sync.rs
  - crates/kode-relay-protocol/src
  - crates/kode-relay/src
  - crates/kode-sync-server/src
  - apps/mobile/lib/src
  - apps/mobile/test
  - docs/design/activity-center
---

# 桌面端与移动端统一活动提醒

## Requirements

### 入口、命名与边界

- 桌面侧栏 SHALL 在「共享记忆」附近提供一个统一的「活动提醒」入口，页面标题与可访问名
  SHALL 为「活动提醒」；不得跳转伙伴设置单伙伴页。
- 活动提醒 SHALL 是本机桌面唯一拥有“待处理 + 未读通知”全局聚合角标的入口。
- Task Center 入口 MUST NOT 显示未读红点，Task Center 页面 MUST NOT 维护未读数或
  提供「待我处理 / 待审批」页签；其页面内只允许中性「本轮新增 N」与行内「新」标记。
- 「共享记忆」SHALL 保持独立入口、独立审批队列和独立角标；记忆待审 MUST NOT 进入
  活动提醒列表或角标。
- 活动提醒 SHALL 只聚合当前本机桌面 host（以及绑定到该 host 的同一桌面移动端），
  不合并其他 host 的数据。

### 角标与去重

- 活动快照 SHALL 提供唯一 `summary { badgeCount, actionCount, unreadNoticeCount }`
  与单调 `revision`；客户端 MUST NOT 各自维护另一套全局未读数。
- `badgeCount` SHALL 等于规范化后的待处理项数量加上未读且未被同 `subjectKey` 待处理项
  吸收的只读通知数量。
- 角标数值为 0 时 SHALL 隐藏；1 到 99 SHALL 显示精确数字；大于 99 SHALL 显示 `99+`，
  同时无障碍标签保留真实总数。
- 仅存在待处理项时 SHALL 使用琥珀 warning 语义；包含未读通知时 SHALL 使用红色
  danger 语义；颜色不得成为唯一区分手段。
- 同一 `bot_tasks`、同一未覆盖的 `bot_watch_runs`、同一会话 interaction 或同一
  `dedupeKey` 通知 SHALL 只贡献一次计数；一条 Task Center 同步通知即使 `count > 1`
  SHALL 只贡献一个未读计数。

### 需要你处理

- 「需要你处理」SHALL 聚合以下现有事实，不得创建第二套任务或审批状态：
  - `bot_tasks.status=needs_user` 的计划、草稿、工作区权限与普通任务；
  - 未被同 `session_uuid` 任务覆盖的 `bot_watch_runs.status=needs_user`；
  - 会话运行时已有的 `approval`、`plan-review`、`question` pending interaction。
- 计划、草稿、工作区权限与普通任务 SHALL 复用 `KanbanCard` / `taskAct` 的展示语义与
  动作；会话交互 SHALL 打开来源会话并复用现有审批/回答控制。
- 每个条目 SHALL 显示来源、类型、标题、摘要或原因、时间与明确的主要操作。
- 打开来源会话 MUST NOT 自动清除待处理项；只有原对象状态或 pending interaction
  被现有流程改变后，条目与角标才 SHALL 下降。
- 审批、发送、拒绝、继续或完成操作 SHALL 在对应后端确认后更新 UI 与角标；失败时
  SHALL 保留条目、输入和原计数，并给出内联恢复。

### 企微自动回复审批与详情

- 活动提醒 SHALL 将企微外发草稿识别为 `bot_tasks` 的展示变体（不新增任务状态或草稿
  账本），至少覆盖 `kind=outbound` 的企微草稿，以及 `dsh-wecom-chat` 同步的
  `payload.decision_summary` / `payload.decision_support` / `payload.wecom_chat` 自动回复
  草稿；其 `entityKey`、来源去重键和原任务状态 SHALL 保持不变。
- 桌面活动提醒 SHALL 提供企微回复草稿专用列表摘要与详情抽屉：列表展示来源群、决定摘要/
  草稿预览与状态，不直接外发；详情展示完整 `decision_summary` / `decision_support`、完整
  草稿正文、插件返回的主核心问题、其他核心命中、有界上下文、附件/截断说明、补充意见或
  可编辑草稿，以及现有拒绝与确认发送动作。
- 桌面确认发送 SHALL 复用原 owner：
  - `dsh-wecom-chat` 自动回复草稿使用既有 owner-only `edit-draft` / `send-draft` /
    `ignore-draft`；
  - `kind=outbound` 且 `payload.channel=wecom` 的草稿使用既有桌面 `bots-api.sendDraft`
    (`outbox_send`)。
  活动提醒 MUST NOT 绕过目标群、本人未回复、账号前缀、限频或发送尝试落盘保护，也
  MUST NOT 另建第二套审批状态机。
- 上下文 MUST 来自原 owner 或现有 `task.detail` 字段，MUST NOT 编造未保留消息；插件
  50 条 / 8000 字符上限、附件未保留或来源不可用时 SHALL 明确显示省略/截断或不可用说明。
  桌面详情加载失败 SHALL 保留条目/角标、显示可重试错误，且禁止在无法确认任务与目标群
  有效性时发送。
- 移动端 MUST 复用 `upstream/main` 的 `BotTasksScreen` / `BotTaskDetailScreen` 组件与交互：
  `GlassSurface` 卡片、`BotAvatar` / `BotIdentityLabel`、`_StatusBadge`、
  `_DecisionPanel`、`_BackgroundSection`（默认 10 行折叠、可展开全部）、`建议` 输入与
  `_DetailActionBar`；MUST NOT 新增另一套移动端草稿详情或编辑发送界面。
- 移动端自动回复草稿的 `decision_summary` 已包含问题与回复，MUST NOT 再显示独立的
  「待发送消息」区段；完整回复与上下文由 `decision_summary` 和 `_BackgroundSection`
  （`task.detail`）承担，避免重复内容。仅 `kind=outbound` 草稿保留原仓
  `BotTaskDetailScreen` 的「待发送消息」区段（`payload.content`）。
- 移动端对企微外发草稿 SHALL 保持桌面发送边界：展示完整上下文与只读草稿，显示
  `outboundDesktopOnlyHint`（“这条消息草稿请在 Kode 桌面端确认并发送。”），底部只提供
  「拒绝 / 暂不处理」，MUST NOT 提供移动端编辑、`send-draft` 或 `outbox_send` 发送动作。
  桌面限定草稿的 `decision_support` 文案 MUST NOT 暗示移动端可直接同意；移动端 SHALL
  呈现为“桌面端确认后发送至『群名』”等等价说明，底层 `decision_support` 语义不变。
  对当前以 `kind=plan` 同步的 `dsh-wecom-chat` 自动回复草稿，活动提醒在实施阶段 SHALL
  通过共享能力规则（如 `canApproveOnMobile` 同时排除 `payload.wecom_chat`）或将任务同步为
  `outbound` 来对齐该边界；若产品选择保留现有 plan 同意路径，则仍复用
  `BotTaskDetailScreen` 的「同意 / 拒绝」与背景折叠，不提供移动端编辑或直接发送。
- 通用 `kind=outbound` 草稿 MUST 保持 `canApproveOnMobile=false` 及
  `outboundDesktopOnlyHint`，移动端只可拒绝；不得因活动提醒接入而回归该边界。
- 企微外发状态 SHALL 复用原 owner 语义，不新增状态值：
  - `pending`：桌面可编辑/确认发送/忽略；移动端只读上下文和草稿、仅拒绝；列表保持待处理。
  - `sending`：桌面锁定发送与忽略并显示 busy，禁止重复发送；移动端只读且不提供发送。
  - `sent`：只表示下游 API 已接受，MUST NOT 宣称已送达或已读；待原任务同步完成和宿主
    revision 后移除并更新角标。
  - `ignored`：不发送；原任务取消后移除并更新角标。
  - `expired`：因本人已回复或任务/目标群失效而禁止发送；桌面禁用编辑/发送，移动端只读，
    随原任务取消移除。
  - `needs-review`：表示发送结果未知，MUST 禁用发送/MUST NOT 自动重试；桌面详情和移动端
    详情 SHALL 显示风险说明并保持待处理计数，直到原 owner 人工确认或关闭任务。
- 任何客户端 MUST NOT 在 API 未确认或原任务未同步前提前移除条目或减少角标；桌面失败
  SHALL 保留当前草稿正文、条目与原角标并显示内联错误；移动端失败 SHALL 保留条目和计数。
  打开来源群聊 MUST NOT 清除待处理项或减少角标。
- 桌面详情抽屉 SHALL 使用对话框语义并管理焦点/`Escape`/遮罩关闭与返回原卡片；移动端
  SHALL 复用 `BotTaskDetailScreen` 的返回导航、滚动位置保持与固定底部动作栏；窄窗口和
  键盘弹出时上下文、草稿、按钮与状态提示均不得溢出或互相遮挡。

### 通知/动态与持久化账本

- 「通知/动态」SHALL 展示只读通知，至少支持会话完成、关注报告、任务完成和
  Task Center 同步通知。
- 每条通知 SHALL 包含稳定 `id`、`kind`、`source`、`subjectKey`、`dedupeKey`、
  `createdAt`、`readAt`、`severity` 与 typed deep link；正文与来源标题必须安全显示，
  不执行外部内容。
- 通知 SHALL 在宿主持久化账本中保存逐条已读状态；同一 `dedupeKey` 重放 MUST NOT
  产生新条目或增加角标。
- 与当前待处理项同 `subjectKey` 的派生通知 SHALL 折叠进待处理项，不重复计数。
- 打开来源或在通知项执行「标为已读」并得到宿主确认后，该通知 SHALL 只减少一次未读。
- 「全部标为已读」SHALL 只作用于只读通知，MUST NOT 清除或处理待处理项。
- 已读通知 SHALL 保留在时间线中并降低强调；来源不可用时 SHALL 保留手动标读入口。
- 通知账本 SHALL 有界保留；清理已读旧记录 MUST NOT 改变未知或尚未确认的未读状态。

### 可扩展性与可投递性

- 活动提醒 SHALL 接受标准化 `ActivityNotice` v1 信封；生产者 MUST 提供稳定的
  `schemaVersion`、`kind`、`source`、`subjectKey`、`dedupeKey`、`title`、`createdAt`
  与 typed `deepLink`。
- 宿主 SHALL 负责通知去重、有界存储、已读状态、角标、事件发布与系统通知门控；
  生产者 MUST NOT 直接写 UI、维护独立未读数或新增侧栏入口。
- 未来扩展 SHALL 能通过宿主声明的投递能力或内部桥接投递只读通知；未知 `kind` SHALL
  以通用通知卡降级展示，失效深链 SHALL 显示来源不可用并保留手动标读。
- 生产者 SHALL 可声明 `expiresAt` 或撤回同一 `dedupeKey` 的通知；过期/撤回后 MUST NOT
  继续计入角标。
- 通知 MUST NOT 包含原始 HTML/脚本、凭据或大附件；宿主 SHALL 裁剪并转义展示。
- 原始外部任务 MUST 走 Task Center；需要用户批准/决定的事项 MUST 走
  `bot_tasks.status=needs_user`；只有只读动态走 `ActivityNotice`，三条路径不得互相复制状态。

### Task Center 交接

- Task Center SHALL 通过 `TaskCenterSyncNotice` 向活动提醒投递新增同步批次；首次全量
  基线 MUST NOT 产生通知。
- `TaskCenterSyncNotice` SHALL 按 `noticeId` 和 `dedupeKey` 幂等；同一同步窗口、同一
  来源与项目的新增 SHALL 合并为一条通知。
- 活动提醒 SHALL 展示批次 `count` 与最多 5 条 `highlights`，但整批只占一个未读计数。
- 只有 `systemNotification.eligible=true` 才有资格请求系统通知；一个批次 MUST NOT
  产生多条系统通知，并且必须遵守免打扰与用户偏好。
- 打开同步通知 SHALL 深链到 Task Center「本轮新增」的 `batchId`、来源和项目筛选，
  并高亮 `highlightTaskKeys`。
- 活动提醒 MUST NOT 在打开时立即标读；Task Center 加载对应列表后发送
  `TaskCenterNoticeAck`，活动提醒 SHALL 在首次有效回执后标读并减少角标。
- `TaskCenterNoticeAck` SHALL 按 `(noticeId, ackId)` 幂等；手动先标读后仍保留深链，
  迟到回执 MUST NOT 再次减少角标。
- Task Center MUST NOT 读取或写入活动提醒未读状态；活动提醒 MUST NOT 修改外部任务
  业务状态。

### 移动端对齐与未读数同步

- 桌面与移动端 SHALL 消费同一宿主 `ActivitySnapshot` 的 `revision`、`summary`、
  `attentionItems` 与 `notifications`；移动端 MUST NOT 为活动提醒维护独立的全局未读账本。
- 启用活动能力后，移动端首页/活动提醒入口的角标 SHALL 使用 `summary.badgeCount`，其数值
  与桌面角标一致；共享记忆角标保持独立。
- 移动端活动提醒页 SHALL 与桌面使用同一信息架构与文案：入口「活动提醒」、页面「活动提醒」、
  两层「需要你处理 / 通知/动态」、同样的未读点/打开来源/标读/深链和 0 隐藏、99+ 规则；
  视觉可沿用移动端 glass 主题，但状态与操作语义 MUST 一致。
- 宿主 SHALL 通过既有 relay / sync-server 绑定通道提供活动快照及 read/ack 能力，并
  转发 `activity.updated { revision, summary }` 事件；事件 MUST 复用现有重连补偿与
  鉴权边界，不得新增无鉴权的第二套推送路径。
- 在任一客户端标读、全部标读、ack 或处理待处理项后，宿主 SHALL 递增 revision 并发布
  事件；其他客户端 SHALL 按 revision 刷新并收敛到同一角标与列表状态。
- 活动待处理项动作 SHALL 继续写入原 `bot_tasks` / watch / session 对象；宿主在动作
  成功后重算 summary 并发布事件，客户端 MUST NOT 自行扣减 actionCount。
- 离线移动端 SHALL 可缓存最近快照并保留幂等 read/ack 重试；重连后 SHALL 重新拉取快照
  对账，不得以本地缓存永久覆盖宿主已读状态。
- 宿主 SHALL 通过 capability 声明活动提醒支持；旧版移动端或旧宿主 MUST 保留原
  `bot_tasks`/`bot.board.updated` 行为，不显示伪造的统一角标或双计。
- 手机系统推送（APNs/FCM）不在本规范 v1 范围；移动端 SHALL 至少通过应用内角标/
  事件与桌面保持未读数同步。

### 操作流畅性、性能与错误恢复

- 客户端 SHALL 优先渲染最近活动快照并后台对账；首次无缓存 SHALL 显示几何稳定的
  骨架，不得先闪空态。
- 宿主 SHALL 通过 revision 事件通知变更；客户端 SHALL 对短时间连续事件做去抖/合并，
  按 revision 拉取快照，不得高频轮询全量外部任务列表。
- 事件流不可用时 SHALL 降级为低频安全刷新与 focus/重连刷新。
- 每条待处理项/通知操作 SHALL 独立 busy，不得阻塞整页；刷新后 SHALL 保留已选分层、
  展开状态、滚动位置与未提交输入。
- 角标与任务状态 SHALL 以宿主确认后的结果为准；操作失败 SHALL 保留输入与条目、
  显示内联错误与重试，不得乐观伪造状态或重复减数。
- 深链到 Task Center SHALL 显示加载进度，并在对应列表加载完成后才发 ack/标读；
  来源不可用时 SHALL 保留未读与手动标读。
- 界面 SHALL 在桌面和窄窗口下支持换行且不得互相遮挡；所有交互 SHALL 可键盘到达、
  有可见焦点；未读/状态 SHALL 有文本或无障碍名称；`prefers-reduced-motion` 下 SHALL
  移除非必要动画。

## Invariants

- 待处理项始终是对现有事实的只读投影；活动提醒不拥有任务、关注运行或会话交互状态。
- 企微回复草稿由 `dsh-wecom-chat` 持有草稿与发送状态；活动提醒只投影和编排，不复制
  状态机，不把普通计划审批语义套到外部群发送上。
- 移动端始终复用 `BotTasksScreen` / `BotTaskDetailScreen` 的既有组件与能力边界；企微
  外发草稿在移动端不提供编辑或直接发送，桌面才是唯一确认发送入口。
- 企微 `sent` 仅表示下游 API 已接受，不表示已送达或已读；`needs-review` 的结果未知，
  不能被自动重试或谎报为失败/成功。
- 活动提醒是唯一全局角标 owner；Task Center 只有中性批次新标记；共享记忆独立。
- 宿主是跨端活动摘要、revision 与已读状态的唯一事实源；客户端不能各自宣告未读数。
- 所有修改动作、标读与 ack 必须幂等，并以宿主确认/revision 作为 UI 状态变化依据。
- 角标数字、未读通知与待处理项集合必须可相互解释，不能靠客户端本地减数猜测。
- 可投递通知不得绕过宿主账本，也不得为未来来源新增独立全局入口或未读数字。

## Scenarios

### Scenario: 角标按条目去重

- **GIVEN** 伙伴任务 `needs_user`、同一 `session_uuid` 的关注运行和由该任务派生的
  一条提醒同时存在
- **WHEN** 活动提醒计算角标
- **THEN** 该底层事项只计一次
- **AND** 提醒不重复出现在「通知/动态」

### Scenario: 计划批准后角标下降

- **GIVEN** 活动提醒有 1 项待批准计划和 2 条未读通知
- **WHEN** 用户在计划卡点击「批准并开始」
- **THEN** UI 通过现有 `taskAct` 写入原任务
- **AND** 后端确认计划进入完成状态后，计划卡从「需要你处理」移除
- **AND** 宿主发布新 revision，合并角标从 3 变为 2

### Scenario: 共享记忆保持独立

- **GIVEN** 共享记忆有 2 条待审记忆，活动提醒有 1 项待处理与 1 条未读通知
- **WHEN** 用户查看侧栏
- **THEN** 「共享记忆」显示其独立角标 2
- **AND** 「活动提醒」显示 2，且活动提醒列表不出现记忆待审

### Scenario: 通知逐条标读

- **GIVEN** 「通知/动态」有两条未读通知
- **WHEN** 用户只标记其中一条为已读
- **THEN** 宿主只更新该通知的 `readAt` 并递增 revision
- **AND** 该通知保留在时间线中并降低强调
- **AND** 所有客户端角标只减少一次

### Scenario: 打开来源不等同于处理

- **GIVEN** 一条会话 `question` 正在等待回答
- **WHEN** 用户点击「去回答」打开来源会话
- **THEN** 活动提醒不立即移除该待处理项
- **AND** 只有现有会话交互完成后，该条目与角标才下降

### Scenario: Task Center 合并同步通知与回执

- **GIVEN** Task Center 完成首次基线后的后续增量同步，同一来源和项目新增 3 个事项，
  其中 1 个 @我
- **WHEN** 活动提醒接收 `TaskCenterSyncNotice`
- **THEN** 宿主只新增一条未读通知且 `badgeCount` 增加 1
- **AND** 详情展示新增 3 个事项与最多 5 条高优先级摘要
- **AND** 只有高优先级策略允许时请求一次系统通知
- **WHEN** 用户点击通知并在 Task Center 加载对应「本轮新增」后收到首个有效 ack
- **THEN** 通知标记为已读且角标减少 1
- **AND** 重复 ack 或迟到 ack 不再次减少角标

### Scenario: 可扩展通知投递

- **GIVEN** 一个未来扩展通过宿主 `activity.deliver` 投递 `ActivityNotice`
- **WHEN** 宿主接收通知
- **THEN** 通知进入「通知/动态」，未读角标增加 1
- **AND** 扩展没有新增侧栏入口或自己的未读数
- **WHEN** 同一 `dedupeKey` 重放或来源撤回通知
- **THEN** 不重复计数；撤回后角标下降且来源深链按不可用/已撤回展示

### Scenario: 桌面与移动端未读数同步

- **GIVEN** 桌面与同一绑定桌面的移动端都显示活动提醒角标 5（3 项待处理 + 2 条未读通知）
- **WHEN** 用户在移动端标读其中 1 条通知
- **THEN** 宿主写入 `readAt` 并发布 `activity.updated { revision, summary }`
- **AND** 桌面活动提醒入口与页面收到 revision 后刷新为角标 4、未读 1
- **AND** 移动端自身角标也由宿主确认后变为 4
- **WHEN** 两设备并发 ack/标读同一通知
- **THEN** 宿主幂等处理，最终两端角标一致且不会重复减数

### Scenario: 操作失败不伪造下降

- **GIVEN** 一条计划待批准，提交时宿主返回错误
- **WHEN** `taskAct` 失败
- **THEN** 计划卡保留、补充意见保留、角标不变
- **AND** 行内展示可重试错误

### Scenario: 企微回复草稿桌面可操作、移动端只读拒绝

- **GIVEN** 活动提醒有一条企微回复草稿，带有 `decision_summary`、`decision_support`、
  完整草稿内容、`task.detail` 背景上下文和可用的 owner 服务
- **WHEN** 用户在桌面活动提醒查看「需要你处理」
- **THEN** 列表展示决定摘要、草稿预览、来源群与状态，不直接发送
- **WHEN** 用户打开桌面详情
- **THEN** 详情展示完整上下文、草稿编辑区、补充意见与确认发送/忽略动作
- **AND** 确认发送复用对应 owner（`dsh-wecom-chat` 的 `send-draft` 或 `outbound` 的
  `bots-api.sendDraft`），不创建第二套审批状态机
- **WHEN** 同一事项在移动端活动提醒展示
- **THEN** 列表复用 `BotTasksScreen` 的 `_TaskCard`，详情复用
  `BotTaskDetailScreen` 的 `_DecisionPanel` / `_BackgroundSection` / `建议` / 底部动作栏
- **AND** 移动端只读展示完整上下文与草稿，显示“请在 Kode 桌面端确认并发送”，底部只
  提供「拒绝」，不显示编辑、同意或发送到群
- **AND** 自动回复草稿不在 `_DecisionPanel` 之外重复显示「待发送消息」区段；仅
  `kind=outbound` 草稿保留现有「待发送消息」区段

### Scenario: 桌面企微发送中防重复与 API 接受语义

- **GIVEN** 桌面详情中有一条 `pending` 企微回复草稿，且活动提醒角标包含该待处理项
- **WHEN** 用户编辑正文并点击确认发送
- **THEN** 只调用一次对应 owner 发送动作，该条进入 `sending` busy 状态
- **AND** 发送与忽略按钮被锁定，重复点击不产生第二次请求
- **WHEN** owner 返回 API 已接受
- **THEN** UI 只显示“已提交发送（API 已接受）”，不得宣称已送达或已读
- **WHEN** 原任务同步为完成且宿主发布新 revision
- **THEN** 该卡片从桌面与移动端「需要你处理」移除，两端角标只下降一次

### Scenario: 桌面企微发送失败保留正文与状态

- **GIVEN** 用户在桌面企微详情中编辑回复正文并点击确认发送
- **WHEN** owner 发送动作返回错误或网络中断
- **THEN** 条目保留在「需要你处理」，桌面和移动端角标不变
- **AND** 当前编辑正文不丢失，详情内显示可重试的内联错误
- **AND** 未收到 API 接受确认前不得伪造 `sent` 状态；移动端仍不能直接发送

### Scenario: 企微草稿失效与发送结果待确认

- **GIVEN** 用户打开一条 `pending` 企微回复草稿
- **WHEN** 本人已在来源群回复，插件随后将草稿同步为 `expired`
- **THEN** 桌面详情说明“本人已回复或任务已失效，不能再发送”，禁用编辑与发送
- **AND** 移动端详情保持只读，仍不提供发送；原任务取消后卡片移除、角标下降
- **GIVEN** 插件已发起一次发送尝试但结果未知并同步为 `needs-review`
- **THEN** 桌面详情与移动端详情明确说明“发送结果待确认，禁止自动重试”，禁用发送
- **AND** 该条保持待处理与角标计数，直到原 owner 人工确认或关闭任务

### Scenario: 移动端 outbound 草稿保持桌面发送边界

- **GIVEN** 一条 `kind=outbound` 企微草稿或按共享规则归为桌面发送的企微外发草稿
- **WHEN** 用户在移动端查看列表或详情
- **THEN** 显示 `outboundDesktopOnlyHint`，底部只显示「拒绝」
- **AND** 不显示编辑或发送按钮；桌面端仍可查看完整上下文、编辑并确认发送
- **WHEN** 为 `dsh-wecom-chat` 自动回复草稿补充共享 `canApproveOnMobile` 规则或同步为
  `outbound`
- **THEN** 移动端与通用 `outbound` 草稿保持同一桌面发送边界，不回归现有行为

### Scenario: 企微详情上下文缺失或来源不可用

- **GIVEN** 企微插件本机缓存未保留更早消息，或桌面详情加载接口暂时不可用
- **WHEN** 用户打开企微回复草稿详情
- **THEN** 对已省略消息显示明确数量/截断说明，桌面加载失败显示可重试错误
- **AND** 不补造上下文，不在无法确认任务与目标群有效性时允许桌面发送
- **AND** 保留原待处理项与角标，不把详情失败误报为已处理；移动端仍复用 `task.detail`
  展示现有背景，不新增第二套上下文接口

### Scenario: 旧宿主/旧移动端降级

- **GIVEN** 当前宿主或移动端没有 activity capability
- **WHEN** 桌面侧栏和移动端首页渲染
- **THEN** 现有伙伴通知与 `bot.board.updated`/`bot_tasks` 行为保持可用
- **AND** 不显示半可用的活动提醒入口或伪造的统一角标
