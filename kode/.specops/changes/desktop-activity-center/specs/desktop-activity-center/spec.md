---
schema_version: 2
id: desktop/activity-center
kind: spec
document_class: normative
spec_type: capability
title: 桌面端与移动端统一活动中心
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

# 桌面端与移动端统一活动中心

## Requirements

### 入口、命名与边界

- 桌面侧栏 SHALL 在「共享记忆」附近提供一个统一的「活动」入口，页面标题与可访问名
  SHALL 为「活动中心」；不得跳转伙伴设置单伙伴页。
- 活动中心 SHALL 是本机桌面唯一拥有“待处理 + 未读通知”全局聚合角标的入口。
- Task Center 入口 MUST NOT 显示未读红点，Task Center 页面 MUST NOT 维护未读数或
  提供「待我处理 / 待审批」页签；其页面内只允许中性「本轮新增 N」与行内「新」标记。
- 「共享记忆」SHALL 保持独立入口、独立审批队列和独立角标；记忆待审 MUST NOT 进入
  活动中心列表或角标。
- 活动中心 SHALL 只聚合当前本机桌面 host（以及绑定到该 host 的同一桌面移动端），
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

- 活动中心 SHALL 接受标准化 `ActivityNotice` v1 信封；生产者 MUST 提供稳定的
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

- Task Center SHALL 通过 `TaskCenterSyncNotice` 向活动中心投递新增同步批次；首次全量
  基线 MUST NOT 产生通知。
- `TaskCenterSyncNotice` SHALL 按 `noticeId` 和 `dedupeKey` 幂等；同一同步窗口、同一
  来源与项目的新增 SHALL 合并为一条通知。
- 活动中心 SHALL 展示批次 `count` 与最多 5 条 `highlights`，但整批只占一个未读计数。
- 只有 `systemNotification.eligible=true` 才有资格请求系统通知；一个批次 MUST NOT
  产生多条系统通知，并且必须遵守免打扰与用户偏好。
- 打开同步通知 SHALL 深链到 Task Center「本轮新增」的 `batchId`、来源和项目筛选，
  并高亮 `highlightTaskKeys`。
- 活动中心 MUST NOT 在打开时立即标读；Task Center 加载对应列表后发送
  `TaskCenterNoticeAck`，活动中心 SHALL 在首次有效回执后标读并减少角标。
- `TaskCenterNoticeAck` SHALL 按 `(noticeId, ackId)` 幂等；手动先标读后仍保留深链，
  迟到回执 MUST NOT 再次减少角标。
- Task Center MUST NOT 读取或写入活动中心未读状态；活动中心 MUST NOT 修改外部任务
  业务状态。

### 移动端对齐与未读数同步

- 桌面与移动端 SHALL 消费同一宿主 `ActivitySnapshot` 的 `revision`、`summary`、
  `attentionItems` 与 `notifications`；移动端 MUST NOT 为活动中心维护独立的全局未读账本。
- 启用活动能力后，移动端首页/活动入口的角标 SHALL 使用 `summary.badgeCount`，其数值
  与桌面角标一致；共享记忆角标保持独立。
- 移动端活动页 SHALL 与桌面使用同一信息架构与文案：入口「活动」、页面「活动中心」、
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
- 宿主 SHALL 通过 capability 声明活动中心支持；旧版移动端或旧宿主 MUST 保留原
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

- 待处理项始终是对现有事实的只读投影；活动中心不拥有任务、关注运行或会话交互状态。
- 活动中心是唯一全局角标 owner；Task Center 只有中性批次新标记；共享记忆独立。
- 宿主是跨端活动摘要、revision 与已读状态的唯一事实源；客户端不能各自宣告未读数。
- 所有修改动作、标读与 ack 必须幂等，并以宿主确认/revision 作为 UI 状态变化依据。
- 角标数字、未读通知与待处理项集合必须可相互解释，不能靠客户端本地减数猜测。
- 可投递通知不得绕过宿主账本，也不得为未来来源新增独立全局入口或未读数字。

## Scenarios

### Scenario: 角标按条目去重

- **GIVEN** 伙伴任务 `needs_user`、同一 `session_uuid` 的关注运行和由该任务派生的
  一条提醒同时存在
- **WHEN** 活动中心计算角标
- **THEN** 该底层事项只计一次
- **AND** 提醒不重复出现在「通知/动态」

### Scenario: 计划批准后角标下降

- **GIVEN** 活动中心有 1 项待批准计划和 2 条未读通知
- **WHEN** 用户在计划卡点击「批准并开始」
- **THEN** UI 通过现有 `taskAct` 写入原任务
- **AND** 后端确认计划进入完成状态后，计划卡从「需要你处理」移除
- **AND** 宿主发布新 revision，合并角标从 3 变为 2

### Scenario: 共享记忆保持独立

- **GIVEN** 共享记忆有 2 条待审记忆，活动中心有 1 项待处理与 1 条未读通知
- **WHEN** 用户查看侧栏
- **THEN** 「共享记忆」显示其独立角标 2
- **AND** 「活动」显示 2，且活动中心列表不出现记忆待审

### Scenario: 通知逐条标读

- **GIVEN** 「通知/动态」有两条未读通知
- **WHEN** 用户只标记其中一条为已读
- **THEN** 宿主只更新该通知的 `readAt` 并递增 revision
- **AND** 该通知保留在时间线中并降低强调
- **AND** 所有客户端角标只减少一次

### Scenario: 打开来源不等同于处理

- **GIVEN** 一条会话 `question` 正在等待回答
- **WHEN** 用户点击「去回答」打开来源会话
- **THEN** 活动中心不立即移除该待处理项
- **AND** 只有现有会话交互完成后，该条目与角标才下降

### Scenario: Task Center 合并同步通知与回执

- **GIVEN** Task Center 完成首次基线后的后续增量同步，同一来源和项目新增 3 个事项，
  其中 1 个 @我
- **WHEN** 活动中心接收 `TaskCenterSyncNotice`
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

- **GIVEN** 桌面与同一绑定桌面的移动端都显示活动角标 5（3 项待处理 + 2 条未读通知）
- **WHEN** 用户在移动端标读其中 1 条通知
- **THEN** 宿主写入 `readAt` 并发布 `activity.updated { revision, summary }`
- **AND** 桌面活动入口与页面收到 revision 后刷新为角标 4、未读 1
- **AND** 移动端自身角标也由宿主确认后变为 4
- **WHEN** 两设备并发 ack/标读同一通知
- **THEN** 宿主幂等处理，最终两端角标一致且不会重复减数

### Scenario: 操作失败不伪造下降

- **GIVEN** 一条计划待批准，提交时宿主返回错误
- **WHEN** `taskAct` 失败
- **THEN** 计划卡保留、补充意见保留、角标不变
- **AND** 行内展示可重试错误

### Scenario: 旧宿主/旧移动端降级

- **GIVEN** 当前宿主或移动端没有 activity capability
- **WHEN** 桌面侧栏和移动端首页渲染
- **THEN** 现有伙伴通知与 `bot.board.updated`/`bot_tasks` 行为保持可用
- **AND** 不显示半可用的活动中心入口或伪造的统一角标
