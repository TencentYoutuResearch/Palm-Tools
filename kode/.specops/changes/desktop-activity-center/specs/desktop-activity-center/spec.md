---
schema_version: 2
id: desktop/activity-center
kind: spec
document_class: normative
spec_type: capability
title: 桌面端活动提醒
status: draft
verifies:
  - typescript
paths:
  - integrations/dsh/src
  - integrations/dsh/test
  - integrations/dsh/locale/table/messages.json
  - docs/design/activity-center
---

# 桌面端活动提醒

## Requirements

### 入口、命名与范围

- 桌面侧栏 SHALL 在「共享记忆」附近提供唯一「活动提醒」入口，页面标题与可访问名
  SHALL 为「活动提醒」；不得跳转伙伴设置单伙伴页。
- 活动提醒 v1 SHALL 只聚合当前本机桌面 host 的待处理事项；不得合并其他 host。
- 活动提醒 v1 页面 SHALL 只有单层「待你处理」，MUST NOT 显示「通知/动态」页签、
  未读通知列表、逐条标读或全部标读入口。
- 通知账本、`ActivityNotice` 与 Task Center 回执契约 MAY 继续由宿主保存和测试，但在
  v1 MUST NOT 进入桌面活动提醒角标或页面。
- 「共享记忆」SHALL 保持独立入口、独立审批队列和独立角标；记忆待审 MUST NOT 进入
  活动提醒列表或角标。
- 移动端 `apps/mobile` MUST 保持 `upstream/main` 现有体验，本变更 MUST NOT 修改移动端
  代码、测试或设计。

### 角标

- 活动快照 SHALL 提供 `summary { badgeCount, actionCount, unreadNoticeCount }` 与单调
  `revision`。
- 桌面「活动提醒」角标 SHALL 只使用待处理项计数，即 `actionCount`；未读通知 MUST NOT
  增加角标，也不得触发红色 danger 语义。
- 角标为 0 时 SHALL 隐藏；1..99 SHALL 显示精确数字；大于 99 SHALL 显示 `99+`，
  无障碍标签保留真实待处理数。
- 活动提醒角标 SHALL 使用琥珀 warning 语义，并提供“`N` 项待处理”的文本标签。
- 同一 `bot_tasks`、同一未覆盖的 `bot_watch_runs` 或同一会话 pending interaction
  SHALL 只贡献一次计数。

### 待你处理聚合

- 「待你处理」SHALL 聚合：
  - `bot_tasks.status=needs_user` 的计划、普通任务、工作区权限、outbound 草稿和
    企微自动回复草稿；
  - 未被同 `session_uuid` 非取消任务覆盖的 `bot_watch_runs.status=needs_user`；
  - 会话既有 `approval` / `plan-review` / `question` pending interaction。
- 待处理项是对现有事实的只读投影；活动提醒 MUST NOT 创建第二套任务、审批或草稿状态。
- 打开来源会话 MUST NOT 自动清除待处理项；只有原对象状态或 pending interaction 被现有
  流程改变后，条目与角标才 SHALL 下降。
- 后端动作失败时 SHALL 保留条目、输入和原计数，并展示可重试错误；MUST NOT 乐观伪造
  角标下降或状态完成。

### 卡片样式与交互

- 桌面活动提醒页面 SHALL 复用共享记忆卡片体系：
  - 宽屏两列网格，同一行卡片顶部对齐；MUST NOT 使用左右交错的瀑布流排布；
  - 卡片 `12px` 圆角、`12px` 间距、`1px` 边框、左侧 `3px` 色条；
  - 头部来源/类型/状态胶囊、`14px` 标题、内嵌正文块和底部标签/动作区；
  - 窄视口回落单列。
- 整卡 SHALL 可点击并具备键盘可达性：异步待办整卡打开详情，阻塞会话项整卡打开来源
  会话。
- 卡片动作 SHALL 位于右下角，次要在左、主操作在最右；点击按钮 MUST NOT 触发整卡导航。
- 卡片 SHALL 展示直接决策所需信息：来源、类型、标题、摘要/完整草稿、支持说明与状态；
  详情用于编辑、完整上下文或状态解释，MUST NOT 成为普通批准/拒绝的必经步骤。
- 长标题、路径、步骤、草稿与按钮 SHALL 自动换行且不互相遮挡；交互元素 SHALL 有可见焦点。

### 详情抽屉

- 桌面活动提醒详情 SHALL 统一使用右侧 600px 抽屉：只覆盖活动提醒内容区并保留 Kode
  侧栏与左侧列表上下文；MUST NOT 使用居中弹框或覆盖侧栏的全屏遮罩。
- 抽屉 SHALL 固定头部与底部动作区，正文独立滚动；内容区窄于 720px 时抽屉占满内容区
  宽度。头部包含类型眉题、标题、来源/状态/时间元信息、「回到原始对话」（有来源会话时）
  与关闭按钮；按 Escape、点击遮罩或关闭按钮 SHALL 关闭并恢复原卡片焦点。
- 任务摘要 SHALL 为纯文本，不使用输入框样式；完整上下文、步骤、工作区申请与 outbound
  正文 MUST NOT 被高度或 line-clamp 截断。
- 抽屉内按钮 SHALL 统一 28px 高，次要在左、主操作在最右；阻塞会话项整卡 SHALL 直接
  跳来源会话且 MUST NOT 打开抽屉。
- 异步待办、工作区权限、outbound 与企微回复草稿 SHALL 共用上述抽屉壳。

### 阻塞会话项

- 会话 `approval` / `plan-review` / `question` SHALL 渲染为阻塞项卡片，标注「阻塞
  当前会话」。
- 活动提醒 MUST NOT 复制批准、拒绝、回答等执行器；阻塞项只提供「去会话处理」/「打开
  会话」导航，沿用来源会话中的原生控制。
- 阻塞项整卡点击与唯一主按钮 SHALL 打开来源会话；打开只改变当前位置，不清除待处理项。

### 异步任务与详情

- 计划、普通任务、工作区权限、outbound 草稿和关注运行 SHALL 复用现有
  `KanbanCard` / `taskAct` 的动作语义，不得新增状态机。
- 卡片右下角 SHALL 提供对应现有动作（批准、不同意、继续、发送、拒绝、去处理等）；
  动作在宿主确认后刷新快照，刷新失败保留原卡片并显示错误。
- 整卡 SHALL 打开右侧抽屉详情：展示完整标题、摘要/原因、`decision_summary`、
  `decision_support`、步骤、工作区申请或 outbound 草稿正文，并在有来源会话时于抽屉
  头部提供「回到原始对话」。
- 详情不替代卡片直接操作；关闭详情 SHALL 返回原列表和原卡片位置。

### 企微自动回复草稿

- 活动提醒 SHALL 将 `dsh-wecom-chat` 同步的 `payload.wecom_chat` 任务识别为
  `wecom_reply_draft`，沿用原任务 `id`、`entityKey` 和状态，不创建第二套草稿账本。
- 桌面草稿卡 SHALL 展示来源群、决定摘要/问题、拟回复、发送去向与当前状态，并提供：
  - 「暂不处理」：复用 `ignore-draft`；
  - 「发送到群」：复用 `send-draft`，作为明确的卡片内确认；
  - 整卡打开共享抽屉详情：查看完整上下文、编辑草稿、恢复失败状态和关闭。
- 卡片发送前 SHALL 显示拟发送正文；MUST NOT 静默发送。发送请求本身即一次明确确认，
  MUST NOT 增加无必要的二次跳转。
- 桌面发送 SHALL 继续复用 owner-only `/api/palm-device/wecom-chat/unread-auto` 的
  `edit-draft` / `send-draft` / `ignore-draft`，不得绕过目标群、本人未回复、账号前缀、
  限频或发送尝试落盘保护。
- 草稿状态 SHALL 映射：
  - `pending`：可发送、可暂不处理、可进详情编辑；
  - `sending`：锁定发送/忽略并显示 busy，禁止重复点击；
  - `sent`：只写“已提交（API 已接受）”，MUST NOT 宣称已送达或已读；待原任务同步后移除；
  - `ignored`：不发送，待原任务关闭后移除；
  - `expired`：禁用发送/编辑并说明已失效；
  - `needs-review`：禁用发送且 MUST NOT 自动重试；保留正文并要求人工核实。
- 发送失败 SHALL 保留草稿正文、卡片与原角标，显示内联错误；API 未确认前 MUST NOT
  提前移除条目或减角标。

### 会话内原文锚点（后续接线契约）

- 生产者若提供稳定 `sourceAnchor { messageId, turnId, sessionSeq }`，活动提醒 SHALL
  能够定位到来源会话中的原文位置；无锚点时 SHALL 降级打开来源会话。
- 已确认的会话内异步待办视觉 SHALL 复用共享记忆卡片：放在产生它的原文位置、同轮多条
  聚合为一张、可整卡查看详情、可在卡片右下角直接审批；MUST NOT sticky、不得新增看板
  浮层或修改 TAPD/MR 会话面板。
- v1 本轮先完成桌面活动提醒页与会话级跳转；实际内联锚点卡片需要生产者先写入
  `sourceAnchor`，不在本轮伪造锚点或插入错误位置。

### 操作流畅性

- 客户端 SHALL 优先保留最近快照并在后台对账；首次加载 SHALL 显示两列骨架，不先闪空态。
- 宿主变更通过既有 `watches_changed` / 通知流 / focus / visibility 唤醒刷新；客户端
  SHALL 对短时间连续事件去抖，断开时降级低频刷新。
- 每条事项操作 SHALL 独立 busy，不得阻塞整页；刷新 SHALL 保持滚动位置和未提交输入。
- 界面 SHALL 支持键盘操作、可见焦点、`prefers-reduced-motion` 和准确的无障碍标签。

## Invariants

- 活动提醒只投影现有事实，不拥有任务、关注运行、会话交互或企微草稿的状态机。
- 活动提醒角标、页面条目和原对象状态必须可相互解释；客户端不得自行猜测减数。
- 阻塞会话项只在来源会话处理；企微外发只由桌面确认，且明确展示发送目标与正文。
- 共享记忆保持独立；移动端保持 `upstream/main` 不变。
- 所有动作复用原 owner 权限与校验；失败保留状态，成功以宿主确认和 revision 为准。

## Scenarios

### Scenario: 待处理角标随原对象下降

- **GIVEN** 活动提醒有 1 项待批准计划和 1 条未读通知
- **WHEN** 用户查看侧栏
- **THEN** 「活动提醒」角标显示 `1`，使用琥珀色
- **WHEN** 用户在卡片批准计划且宿主确认成功
- **THEN** 计划卡与角标同步移除，未读通知仍不进入 v1 角标

### Scenario: 阻塞项只导航

- **GIVEN** 一个会话 `plan-review` 正在等待处理
- **WHEN** 用户查看活动提醒
- **THEN** 卡片只提供「去会话处理」，整卡与按钮都打开来源会话
- **AND** 打开会话不会清除该条目；原会话完成审阅后才下降

### Scenario: 企微草稿在卡片内确认发送

- **GIVEN** 一条 `wecom_reply_draft` 带有群名、决定摘要和拟回复正文
- **WHEN** 用户在桌面活动提醒卡片点击「发送到群」
- **THEN** 复用 `send-draft` 且按钮进入 busy，禁止重复发送
- **THEN** 成功后只显示“已提交（API 已接受）”，原任务完成并刷新后才移除
- **WHEN** 发送结果未知进入 `needs-review`
- **THEN** 卡片和详情保留正文，禁止自动重试，并保留待处理计数

### Scenario: 整卡打开上下文，不成为操作前置

- **GIVEN** 一张普通异步任务卡直接提供「批准 / 拒绝」按钮
- **WHEN** 用户点击按钮
- **THEN** 直接执行现有 `taskAct`，不打开详情
- **WHEN** 用户点击卡片空白区域
- **THEN** 打开右侧抽屉详情，并可从抽屉头部回到原始对话

### Scenario: 异步待办详情按右侧抽屉打开

- **GIVEN** 活动提醒列表有异步待办卡
- **WHEN** 用户点击卡片空白区域
- **THEN** 右侧 600px 抽屉打开，只覆盖活动内容区，Kode 侧栏与左侧列表上下文保持可见
- **AND** 头部与底部动作区固定、正文独立滚动，摘要为纯文本、完整上下文不截断
- **WHEN** 用户按 Escape、点击遮罩或关闭按钮
- **THEN** 抽屉关闭，焦点回到原卡片
- **AND** 阻塞会话项不打开抽屉，整卡直接打开来源会话

### Scenario: 共享记忆保持独立

- **GIVEN** 共享记忆有 2 条待审记忆，活动提醒有 1 项待处理
- **WHEN** 用户查看侧栏
- **THEN** 共享记忆显示独立角标 `2`，活动提醒显示 `1`
- **AND** 活动提醒列表不出现记忆待审

### Scenario: 移动端不参与本轮

- **GIVEN** 桌面分支基于最新 `upstream/main`
- **WHEN** 比较最终 diff
- **THEN** `apps/mobile` 无产品代码、测试或体验改动
