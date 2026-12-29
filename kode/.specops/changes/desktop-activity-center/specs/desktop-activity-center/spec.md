---
schema_version: 2
id: desktop/activity-center
kind: spec
document_class: normative
spec_type: capability
title: 桌面端活动中心（活动提醒）v2
status: draft
verifies:
  - typescript
paths:
  - integrations/dsh/src
  - integrations/dsh/packages/transport/notifications.js
  - integrations/dsh/test
  - integrations/dsh/locale/table/messages.json
  - docs/design/activity-center
---

# 桌面端活动中心（活动提醒）v2

## Requirements

### 入口、命名、筛选与范围

- 桌面侧栏 SHALL 在「共享记忆」附近提供唯一「活动提醒」入口，页面标题与可访问名
  SHALL 为「活动提醒」；需求文档中的「活动中心」是能力名称，不额外新增第二个入口。
- 活动中心 v2 SHALL 只聚合当前本机桌面 host 的待处理事项；必须不合并其他 host。
- 顶部筛选 SHALL 只有两个 tab：默认选中的「待你处理 N」与「已处理」；MUST NOT 出现
  「全部」，也 MUST NOT 出现 `planned` / `in_progress` / `waiting` 等任务状态 chips。
- 活动中心是收件箱，不是任务管理列表；v2 MUST NOT 显示「通知/动态」页签、未读通知
  列表、逐条标读或全部标读入口。
- 通知账本、`ActivityNotice` 与 Task Center 回执契约 MAY 继续由宿主保存、投递和测试，
  但 MUST NOT 进入活动中心 v2 的角标、待你处理或已处理列表。
- 「共享记忆」SHALL 保持独立入口、独立审批队列和独立角标；记忆待审 MUST NOT 进入
  活动中心列表或角标。
- 侧栏「等待操作 N」入口（独立分支 `228a03b0`）是会话快捷筛选/导航，SHALL 保持独立；
  它 MUST NOT 计入活动中心角标，也不作为本变更的数据源或依赖。
- 移动端 `apps/mobile` 与 TUI MUST 保持 `upstream/main` 现有体验；本变更 MUST NOT
  修改移动端代码、测试或设计。

### 角标与 revision

- 活动快照 SHALL 提供 `summary { badgeCount, actionCount, unreadNoticeCount }` 与单调
  `revision`；`badgeCount` 与 `actionCount` 在 v2 SHALL 均等于待你处理项数量。
- 角标 SHALL 只使用待你处理项数量 `actionCount`：阻塞会话项 + `bot_tasks.status=needs_user`
  异步伙伴任务 + 插件提供的有效 pending 项；已处理项 MUST NOT 计入。
- 角标为 0 时 SHALL 隐藏；1..99 SHALL 显示精确数字；大于 99 SHALL 显示 `99+`，无障碍
  标签保留真实待处理数；视觉 SHALL 使用琥珀 warning 语义。
- 同一 `entityKey` SHALL 只贡献一次计数；跨来源重复项 MUST 去重。
- 任何动作失败、刷新失败或插件异常 MUST NOT 乐观减少角标；以下降后的宿主快照为准。

### 待你处理聚合与分组

- 「待你处理」SHALL 只聚合以下三类来源：
  1. 会话既有 `approval` / `plan-review` / `question` pending interaction；
  2. `bot_tasks.status=needs_user` 的计划、普通任务、工作区权限与 outbound 等异步伙伴
     任务（与移动端使用同一任务数据源）；
  3. 通过版本化 ActivityItem 扩展点提供的有效插件 pending 项。
- `bot_watch_runs.status=needs_user` MUST NOT 纳入活动中心 v2；关注运行继续由原伙伴/
  关注任务入口负责。
- 待处理项 SHALL 是对现有事实的只读投影；活动中心 MUST NOT 创建第二套任务、审批、
  草稿或已处理状态机。
- 阻塞会话项 SHALL 排在待你处理最前并独立成组；异步伙伴任务与插件活动项排在其后，
  按 `updatedAt` 倒序稳定排序。
- `plan-review` SHALL 从 `user-questions/request` 的 `intent.kind === 'plan-review'`
  识别，不能一律归类为普通 `question`；兼容保留 `plan-review/request` 入口。
- pending 的 `createdAt` 与 `updatedAt` SHALL 在首次观测/请求开始时确定并保持稳定；
  每次快照刷新 MUST NOT 用新的 `Date.now()` 覆盖并导致时间戳或排序抖动。
- 打开来源会话 MUST NOT 清除待处理项；只有原始任务、pending interaction 或插件状态
  发生真实变化后，条目与角标才 SHALL 更新。
- 后端或插件动作失败时 SHALL 保留条目、草稿/输入与原计数，并展示可重试错误；MUST NOT
  伪造已完成或提前清除。

### 实时刷新、刷新在途与稳定性

- 阻塞项 pending 的新增与解除 SHALL 通过事件实时唤醒活动快照刷新；MUST NOT 只依赖
  15 秒轮询。宿主 pending 变化 SHALL 触发现有通知流/活动失效事件，客户端订阅并对
  `question` / `approval` / `plan-review` / `resolved` 立即刷新。
- 插件活动项状态变化 SHALL 通过 `kodeActivity.notify` / `watches_changed` 等既有事件
  唤醒刷新；客户端 SHALL 对短时间连续事件去抖。
- 客户端刷新 SHALL 支持「在途补刷」：当一次刷新请求尚未结束时又收到事件/动作触发，
  MUST 记录待补刷标记并在当前请求结束后补发一次，MUST NOT 直接丢弃在途事件。
- 事件流断开或降级时，低频轮询 MAY 作为兜底；恢复连接/窗口 focus/visibility 变化后
  SHALL 立即补刷。
- 客户端 SHALL 优先保留最近快照并在后台对账；首次加载 SHALL 显示两列骨架，不先闪
  空态；刷新 SHALL 保持滚动位置、未提交输入与草稿。
- 每条事项操作 SHALL 独立 busy，MUST NOT 阻塞整页或重复提交。

### 卡片样式与交互

- 桌面活动中心 SHALL 统一套用共享记忆卡片壳：
  - 宽屏两列网格 `grid-template-columns: repeat(2, minmax(0, 1fr))`，`12px` 间距，
    同一行卡片顶部对齐（`align-items: start`）；MUST NOT 使用左右交错瀑布流；
  - 卡片 `12px` 圆角、`1px` 边框、左侧 `3px` 色条；
  - 头部来源/类型/状态胶囊、`14px` 标题、正文块、底部标签与右下角动作区；
  - 容器/视口窄于 `720px` 时回落单列。
- 整卡 SHALL 可点击并具备键盘可达性（`tabIndex=0`，Enter/Space 触发）；异步任务/插件
  项整卡打开右侧抽屉，阻塞会话项整卡打开来源会话；按钮点击 MUST NOT 触发整卡导航。
- 卡片动作 SHALL 统一在右下角，次要在左、主操作在最右；按钮高度统一 `28px`。
- 长标题、路径、步骤、草稿与按钮 SHALL 自动换行且不互相遮挡；交互元素 SHALL 有可见
  `focus-visible` 焦点；禁止用 `line-clamp` 隐藏正文/上下文/错误信息。
- 卡片 SHALL 展示直接决策所需信息：来源、类型、标题、摘要/正文、支持说明与状态；
  详情用于编辑、完整上下文或状态解释，MUST NOT 成为普通批准/拒绝的必经步骤。

### 阻塞会话项

- 会话 `approval` / `plan-review` / `question` SHALL 渲染为阻塞项卡片，放在「待你处理」
  顶部，并显式标注「阻塞当前会话」。
- 阻塞项视觉 SHALL 使用警示色条与胶囊/警示边界突出加急语义；等待类型胶囊分别展示
  「待确认」「计划待审」「待回答」。
- 卡片 SHALL 只展示来源会话/标题/等待类型/摘要等导航信息，并只提供一个「去会话处理」
  动作；MUST NOT 复制批准、拒绝、修改、回答或提交控件。
- 阻塞项整卡点击与「去会话处理」按钮 SHALL 都只打开来源会话（优先
  `targetSessionId`，否则 `sessionId`）；MUST NOT 打开活动中心抽屉。
- 阻塞项 SHALL 计入待你处理角标；原会话原生卡片完成交互使其 pending 解除后，条目与
  角标 SHALL 随实时事件刷新下降。
- 打开来源会话只改变当前位置，MUST NOT 清除阻塞项或保证已完成。

### 异步伙伴任务与步骤

- `bot_tasks.status=needs_user` 的计划、普通任务、工作区权限与 outbound 任务 SHALL
  通过统一共享记忆卡片壳渲染；卡片动作 SHALL 复用既有 `taskAct` 动作语义，不得新增
  第二套状态机。
- 计划/工作区权限卡 SHALL 提供「不同意」与「批准」（主操作最右）；outbound 卡 SHALL
  提供「不发」与「发送」；普通任务卡 SHALL 提供「标为完成」/「继续」等既有动作。
- 整卡 SHALL 打开右侧 600px 抽屉；卡内按钮 SHALL 直接执行动作且不打开抽屉；动作失败
  保留原卡片、输入与计数并显示错误。
- 任务抽屉 SHALL 展示完整标题、摘要（纯文本）、支持说明、工作区权限详情、步骤、
  outbound 正文与完整上下文；有来源会话时头部提供「回到原会话」。
- 抽屉步骤 SHALL 最多展示前 `12` 步；当 `steps.length > 12` 时 MUST 明确显示「另有
  N 步未显示」或等价提示，MUST NOT 静默截断而不说明。
- 任务详情 MUST NOT 使用 `payload.wecom_chat`、`wecom_reply_draft`、
  `wecom_outbound_draft` 等插件专用判断；outbound/任务统一按通用任务语义渲染。

### 插件自定义 ActivityItem 扩展点

- Kode 宿主 SHALL 提供版本化 `kodeActivity` 服务，`contractVersion` 为 `1`，向插件提供：
  - `registerProvider(provider)`：注册/替换 provider 并返回幂等 dispose；
  - `notify(providerId?)`：通知活动快照失效并唤醒刷新；
  - 内部 `list` / `listProcessed` / `act` 调度入口。
- Provider SHALL 声明 `{ id, version?, contractVersion: 1, list(context),
  listProcessed?(context), act?(request) }`；`id` 必须非空且在宿主内唯一。
- Kode MUST 支持 provider contractVersion 1；未知/未来 contractVersion 的 provider SHALL
  被安全忽略并记录警告，不得影响内建来源或其他 provider。
- Kode SHALL 统一渲染插件卡片壳、抽屉壳、内容块、状态胶囊、动作位、抽屉 sections 与
  无障碍；插件 SHALL 只填值、状态、内容与 action handler，不得注入任意 HTML/脚本。
- 稳定 item 字段 SHALL 至少支持：
  - `schemaVersion`、`id`、`title`、`summary`、`scopeLabel`/`scope`、`kindLabel`、
    `kindTone`、`status { value, label, tone }`、`tags`、`createdAt`、`updatedAt`、
    `sessionId`、`supersedes`（覆盖内建 pending/processed entityKey 列表）；
  - `card { title?, meta?, blocks?, summary?, rationale?, actions? }`；`meta` 为可选
    弱化锚点行（如目标群），不进入标题；
  - `drawer { eyebrow?, title?, meta?, banner?, sections?, footerNote?, actions? }`；
  - `actions[] { id, label, style, scope, disabled, disabledReason?, busyLabel?,
    confirmLabel?, payload? }`，支持右下角主/次按钮与两段确认。
- 内容块类型 SHALL 至少支持并安全识别：`text`、`field`、`context`、`steps`（最多渲染
  12 步并提示溢出）、`draft`（可编辑/只读草稿）、`notice`。未知内容块类型 MUST 安全
  降级为文本（存在 text/value 时）或被忽略，不得抛出/破坏整页。
- 插件项 `status` 支持至少 `待确认`、`needs-review`、`已过期` 等插件定义状态；
  Kode 按 tone 渲染状态胶囊，不硬编码具体插件枚举。
- Provider `act(request)` SHALL 接收
  `{ providerId, itemId, actionId, payload, requestId, signal }` 并返回
  `{ ok: boolean, code?, error?, ... }`；Kode SHALL 只调用 handler，成功/失败后刷新
  快照，不得在 Kode 侧维护插件状态机。
- 插件动作请求 MUST 由宿主 owner-only `/api/kode/activity` 路由进入；Kode 不得在
  客户端直连插件专用 HTTP 路径。插件 action handler 继续复用其原有 owner/发送安全校验。
- `supersedes` SHALL 仅由有效插件项生效：当插件 provider 正常提供对应项时，匹配的
  内建 pending/processed 项被隐藏；当 provider 抛错、超时、返回无效项或未注册时，
  内建 bot task 兜底 SHALL 继续可见。
- 未知字段 MUST 被忽略；未知 `schemaVersion` 或其他类型字段 SHALL 尽可能按已知字段
  降级渲染；缺失 `id`/不可解析的项 SHALL 被跳过并记录诊断，不得影响其他项。
- Provider 调用 SHALL 有界：`list`/`listProcessed` 超时（默认约 5s）与 `act` 超时
  （默认约 15s）必须隔离；单 provider 异常/超时 MUST NOT 阻塞内建项或其他 provider。
- 每个 provider 返回的 items/actions/blocks/tags/文本长度 SHALL 有合理上限并裁剪，
  防止失控 payload；重复 `entityKey` SHALL 去重。

### dsh-wecom-chat 插件迁移

- `dsh-wecom-chat` 插件 SHALL 通过 `kodeActivity.registerProvider` 注册 contractVersion 1
  的 provider，而不是依赖 Kode 识别 `payload.wecom_chat`。
- 插件自定义活动项 SHALL 提供以下内容/状态/动作（具体字段由插件按契约填入）：
  - 内容：标题即问题；目标群通过 `card.meta` 独立展示（长群名自然换行，不拼进标题）；
    正文只放单一「回复草稿」（草稿即建议回复，不单独再给建议回复字段）；草稿支持编辑
    保存；待确认态不显示底部提示语和标签，仅 sending/needs-review 追加简洁状态说明；
  - 状态：`待确认`、`needs-review`、`已过期`（发送中/已发送等可在扩展点内表达）；
  - 动作：`发送到群`、`暂不处理`、`编辑/保存草稿`；
  - 来源会话（有 `draft.sessionId` 时）用于「回到原会话」。
- 插件 action handler SHALL 复用既有 `edit-draft` / `send-draft` / `ignore-draft` 的
  业务校验与防重复语义：
  - `needs-review` 禁止自动重试，发送/编辑按安全策略禁用或由插件拒绝；
  - 已过期禁止发送/编辑；
  - 发送失败保留草稿正文和条目，返回结构化错误；`sent` 只表示 API 已接受，不代表
    已送达/已读，发送后不可撤回；
  - `ignore` 可保留确认语义，动作成功后由插件状态更新并刷新活动快照。
- Kode 侧 MUST 删除以下活动中心硬编码：`payload.wecom_chat`、`wecom_reply_draft`、
  `wecom_outbound_draft`、`WECOM_CHAT_API`、`WECOM_AUTO_API`、`wecomOwnerCall`、
  `ActivityWeComDraftCard`、`ActivityWeComDraftDetail` 以及对应的 WeCom 专用活动中心
  CSS/文案分支；`rg` 检查应无命中。
- 既有插件 bot task 可作为移动端/伙伴任务板及 provider 失败时的通用兜底；provider 正常
  时待处理项通过 `supersedes` 使用插件卡片，已处理项通过插件 `listProcessed` 与内建
  关闭任务去重。

### 插件抽屉、快照同步、草稿竞态与发送回退

- 插件卡片与抽屉的状态、动作、内容块 SHALL 从最新活动快照中的 plugin item 同步渲染；
  MUST NOT 使用只在首次渲染初始化、之后不随快照更新的本地 phase 副本。
- 操作进行中 MAY 使用本地 busy/确认/错误状态；当新快照到达时，插件状态/动作/内容
  SHALL 被最新快照覆盖，并在失败或状态变化（如 needs-review / expired）时即时反映。
- 可编辑草稿块 SHALL 为每个 item 维护独立本地草稿与 dirty 状态；保存 SHALL 串行或带
  epoch/version，陈旧保存响应 MUST 被忽略，不能覆盖更新的用户输入；未保存输入 MUST
  NOT 被后台快照刷新静默覆盖。
- 发送动作若草稿有未保存修改，SHALL 携带当前草稿内容或先完成保存，确保发送的是用户
  看到的正文；保存/发送竞态 MUST NOT 造成旧内容覆盖新内容或重复发送。
- 发送/插件动作失败时 SHALL：
  - 清除 busy，保留草稿正文与未提交输入；
  - 显示内联错误并允许重试；
  - 从快照同步权威状态（如回到待确认、needs-review 或已过期）；
  - MUST NOT 乐观移除条目或减少角标。
- 草稿保存失败 SHALL 保留 dirty 输入并显示可重试错误；成功后才标记 saved 并以最新
  快照确认。

### 已处理只读回查

- 「已处理」SHALL 只做只读回查，按处理时间 `resolvedAt` 倒序，窗口为最近 24 小时或
  最近 50 条（取先达到者），并提供「加载更多」分页。
- 已处理数据 SHALL 由以下只读投影合并、去重、排序：
  - 主任务板中最近 24 小时关闭的 `bot_tasks`（`done` / `cancelled`）；
  - 当前 host 进程内最近解除的会话阻塞事件只读记录（有界、仅 24h/50 条，不作为
    pending 的第二真相源，不持久化为独立状态机）；
  - 插件 provider 可选的 `listProcessed` 只读投影（`supersedes` 可隐藏对应关闭任务）。
- 每行 SHALL 包含：结果标签、标题、来源/摘要、处理时间与「回到原会话」入口；来源没有
  可关联会话时该入口 SHALL 禁用并说明原因。
- 结果标签 SHALL 支持：已批准、已拒绝、已回答、已发送、已忽略、已过期、已完成等；
  映射以主对象事实和只读解除记录为准，未知结果值安全降级为中性「已处理」。
- 已处理 MUST NOT 参与角标、MUST NOT 改变待你处理列表、MUST NOT 提供撤销/回滚动作，
  且 API MUST NOT 接受撤销类动作。
- 已处理说明 SHALL 明确：审批反悔需回到原会话停止或继续提修改；已发送消息不可撤回。
- 已处理列表刷新 SHALL NOT 影响待你处理角标；加载更多 SHALL 只追加分页并保持
  滚动位置。

### 详情抽屉（统一壳）

- 桌面活动中心详情 SHALL 统一使用右侧 600px 抽屉：只覆盖活动内容区并保留 Kode 侧栏
  与左侧列表上下文；MUST NOT 使用居中弹框或覆盖侧栏的全屏遮罩。
- 抽屉 SHALL 固定头部与底部动作区，正文独立滚动；内容区窄于 720px 时抽屉占满内容区
  宽度。头部包含类型眉题、标题、来源/状态/时间元信息、「回到原会话」（有来源会话时）
  与关闭按钮。
- Escape、点击遮罩或关闭按钮 SHALL 关闭抽屉并恢复原触发元素焦点；打开时 SHALL 将
  背景列表设为 inert/不可交互，并实现 Tab 焦点约束。
- 摘要、支持说明与字段 SHALL 为纯文本，不使用输入框样式；完整上下文、步骤与 outbound
  正文 MUST NOT 被高度或 line-clamp 截断；只有草稿块是受控 textarea。
- 抽屉内按钮 SHALL 统一 28px 高，次要在左、主操作在最右；阻塞会话项 MUST NOT 打开
  抽屉，整卡直接跳来源会话。
- 异步伙伴任务抽屉与插件自定义抽屉 SHALL 共用上述抽屉壳与焦点/滚动/关闭语义。

### 无障碍、国际化与性能

- 所有筛选 tab、卡片、按钮、关闭/返回动作 SHALL 有准确可访问名与可见焦点；图标按钮
  有 `aria-label`/tooltip；选中态/展开态使用 `aria-selected` / `aria-expanded`。
- 界面 SHALL 支持 `prefers-reduced-motion`；加载/错误状态 SHALL 使用 `role=status` /
  `role=alert` 与 `aria-busy`；不依赖颜色单独传达状态。
- 所有新增用户可见文案 SHALL 进入 `locale/table/messages.json` 并覆盖 8 种界面语言；
  协议值（如 `needs-review`）保持原样不翻译。
- 首次加载 SHALL 显示骨架；失败可重试；动作/刷新 MUST NOT 造成整页闪烁或丢失输入。

### 会话内原文锚点（后续接线契约，不进入本轮）

- 生产者若提供稳定 `sourceAnchor { messageId, turnId, sessionSeq }`，后续可在来源
  会话中定位原文；本轮阻塞项只做来源会话级跳转，MUST NOT 伪造锚点或插入错误位置。
- 会话内锚点卡片若后续接入，仍须复用共享记忆卡片壳，不 sticky、不塞输入区、不改
  TAPD/MR 面板。

### v1 被取代或不再适用的条目

- v1 单层「待你处理」被 v2 双 tab「待你处理 N / 已处理」取代。
- v1 聚合 `bot_watch_runs.status=needs_user` 在 v2 不再适用；关注运行不计入活动中心。
- v1 Kode 侧 `wecom_reply_draft` / `wecom_outbound_draft` 专用卡片、专用抽屉、直接
  `WECOM_CHAT_API` 调用与本地 phase 状态机被删除，由通用 ActivityItem 扩展点 +
  `dsh-wecom-chat` provider 与快照同步取代。
- v1 本地 WeCom phase（pending/sending/sent/ignored/expired/needs-review）不再由
  Kode 拥有；状态由插件 provider 通过快照提供，Kode 只渲染与转发动作。
- v1 仅在抽屉静默 `slice(0, 12)` 截断步骤的做法被显式溢出提示取代。
- v1 仅靠 15 秒轮询感知 pending 的做法被事件实时刷新 + 在途补刷取代。
- 通知账本/`ActivityNotice`/Task Center ack 仍保留为宿主能力，但 v2 页面不展示、
  不计角标。

## Invariants

- 活动中心只投影现有事实，不拥有任务、会话交互、插件草稿或已处理的状态机。
- 角标、待处理列表、已处理记录和原对象状态必须可相互解释；客户端不得自行猜测减数。
- 阻塞会话项只在来源会话处理；插件动作只经 provider handler；Kode 不感知具体插件。
- 未知类型、未知版本与插件异常必须安全降级；任何 provider 失败不得影响内建来源或
  其他 provider；插件失败时对应内建 bot task 兜底仍可见。
- 所有动作复用原 owner 权限与校验；失败保留状态与输入，成功以宿主确认和 revision 为准。
- 已处理只读、无撤销、不计角标、不成为第二真相源；共享记忆与移动端保持独立。

## Scenarios

### Scenario: 顶部筛选只保留待你处理与已处理

- **GIVEN** 活动中心有 2 个阻塞项、2 个异步任务和 1 个插件活动项
- **WHEN** 用户打开活动中心
- **THEN** 顶部只显示「待你处理 5」与「已处理」两个 tab，默认选中「待你处理 5」
- **AND** 页面不出现「全部」或任何任务状态过滤 chips

### Scenario: 阻塞项置顶且只导航

- **GIVEN** 一个会话 `plan-review` 正在等待处理
- **WHEN** 用户查看待你处理
- **THEN** 该阻塞项位于列表顶部，带警示色条与「阻塞当前会话」胶囊
- **AND** 卡片只有「去会话处理」，整卡与按钮都打开来源会话，不打开抽屉
- **AND** 卡片不出现批准/拒绝/回答按钮

### Scenario: 阻塞项 pending 实时刷新与稳定时间戳

- **GIVEN** 活动中心打开且一个计划待审正在 pending
- **WHEN** 原会话中该计划完成审阅
- **THEN** 客户端通过 pending/resolved 事件立即刷新，不等待 15 秒轮询
- **AND** 刷新期间 pending 的 createdAt/updatedAt 不抖动、排序不跳动

### Scenario: 共享记忆同款异步任务与步骤溢出

- **GIVEN** 一个 `needs_user` 计划有 15 个步骤
- **WHEN** 用户点击卡片空白区域
- **THEN** 右侧 600px 抽屉打开，摘要为纯文本、头部/底部固定、正文独立滚动
- **THEN** 抽屉展示前 12 步，并明确提示另有 3 步未显示
- **WHEN** 用户关闭抽屉
- **THEN** 焦点回到原卡片，列表和未提交输入保持不变

### Scenario: 插件自定义活动项经扩展点提供

- **GIVEN** `dsh-wecom-chat` 以 contractVersion 1 注册了活动 provider
- **WHEN** 插件返回一条待确认草稿项
- **THEN** Kode 用统一卡片/抽屉壳渲染问题标题、目标群锚点、单一回复草稿与状态胶囊，
  不重复建议回复/当前草稿/问题/目标群，待确认态不显示底部提示语和标签
- **AND** Kode 点击「发送到群」只调用 provider action handler 并刷新快照，不直接请求插件 HTTP 路径
- **AND** 该行为不依赖任何 Kode 侧 WeCom 专用代码

### Scenario: 插件 needs-review 与已过期安全降级

- **GIVEN** 插件草稿处于 `needs-review` 或 `已过期`
- **WHEN** 快照刷新
- **THEN** 卡片与抽屉同步显示最新状态胶囊，并按插件动作参数禁用发送/编辑等不安全动作
- **WHEN** 发送结果未知
- **THEN** 插件标记 needs-review，禁止自动重试；草稿正文保留，角标不提前下降

### Scenario: 草稿保存竞态与发送失败回退

- **GIVEN** 用户在插件抽屉快速编辑草稿并多次保存/发送
- **WHEN** 较早的保存响应晚于较新的输入返回
- **THEN** 较旧响应被忽略，最新草稿内容不被覆盖
- **WHEN** 发送失败
- **THEN** busy 清除、错误内联显示、草稿正文与待处理条目保留，并从快照同步权威状态

### Scenario: 未知插件类型/版本/异常安全降级

- **GIVEN** 一个 provider 声明了未知 contractVersion，或返回未知内容块、畸形项或抛出异常
- **WHEN** 活动快照刷新
- **THEN** 不支持的 provider 被忽略并记录警告，畸形项被跳过，未知内容块降级为文本或被忽略
- **AND** 其他 provider 与内建阻塞项/任务仍正常展示
- **AND** 若该 provider 本应 supersede 一个 bot task，则兜底 bot task 仍可见

### Scenario: 已处理只读回查

- **GIVEN** 最近 24 小时内有计划已批准、提问已回答、插件草稿已发送、任务已完成
- **WHEN** 用户切换到「已处理」
- **THEN** 列表按处理时间倒序展示 4 条，每条有结果标签、时间与「回到原会话」
- **AND** 列表不提供撤销动作，不影响待你处理角标
- **WHEN** 记录超过一页
- **THEN** 点击「加载更多」追加下一页，最多覆盖最近 24h/50 条

### Scenario: 内建兜底与插件失败

- **GIVEN** `dsh-wecom-chat` provider 暂时抛错/超时，同时存在一个 needs_user 的对应 bot task
- **WHEN** 活动快照刷新
- **THEN** 插件项不显示且不影响其他项，内建通用 bot task 兜底继续显示在异步待办中
- **AND** 角标仍反映该 pending 任务，不因插件异常丢失待办

### Scenario: 共享记忆与移动端保持独立

- **GIVEN** 共享记忆有 2 条待审记忆，移动端运行 `upstream/main`
- **WHEN** 检查最终 diff 与桌面侧栏
- **THEN** 共享记忆显示独立角标且不进入活动中心
- **AND** `apps/mobile` 无产品代码、测试或设计改动
