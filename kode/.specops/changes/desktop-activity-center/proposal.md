---
schema_version: 2
id: desktop-activity-center
kind: feature
document_class: work_item
work_type: feature
title: 桌面端统一活动中心与提醒角标
status: proposed
verifies:
  - rust
  - typescript
targets:
  - desktop/activity-center
  - mobile/activity-center
  - task-center/activity-handoff
paths:
  - integrations/dsh/src/agent-client.js
  - integrations/dsh/src/agent-client/activity-center.js
  - integrations/dsh/src/agent-client/activity-center-styles.js
  - integrations/dsh/src/agent-client/bot-board.js
  - integrations/dsh/src/agent-client/bot-status.js
  - integrations/dsh/src/session-notifications.js
  - integrations/dsh/packages/transport
  - integrations/dsh/test
  - crates/kode-bridge/src/messaging/ext
  - crates/kode-bridge/src/cloud_sync.rs
  - crates/kode-relay-protocol/src
  - crates/kode-relay/src
  - crates/kode-sync-server/src
  - apps/mobile/lib/src
  - apps/mobile/test
  - docs/design/activity-center
---

# 桌面端统一活动中心与提醒角标

## Motivation

桌面端当前把需要用户处理的事项和只读通知拆在多个位置：伙伴看板的 `needs_user`
任务、关注任务、会话侧栏的 pending interaction、伙伴通知数字和系统通知各自表达
一部分注意力。用户无法从一个稳定入口回答“现在有什么在等我”，也无法确定看到
的数字是否重复计数。

同时，Task Center 已确定不维护未读红点。后续外部任务同步需要把同一批次合并成
一条同步通知交给活动中心，并在用户打开 Task Center「本轮新增」后通过幂等回执
下降角标。共享记忆仍拥有自己的审批队列和角标，不能被活动中心接管或重复计数。

活动中心的价值是回答桌面端和移动端用户同一个问题：**“现在有什么在等我？”**
它把需要决策的事项和只需要阅读的通知收进一个稳定入口，避免用户逐个进入伙伴设置、
会话侧栏或 Task Center 才能拼出全貌；同时把“找我的事”与“我找外部任务”分开，
避免两套红色未读数字让用户误解。Task Center 的新增任务、未来的关注报告、外部
@ 通知和扩展只读消息都有一个统一投递面，而不需要各自再造入口、未读表和角标。

本变更定义桌面端唯一的活动中心入口、聚合角标、两层列表、逐条操作与通知持久化
契约，并定义移动端对齐与未读数同步、可扩展通知投递以及操作流畅性约束，产出
可交互的视觉设计稿供确认；确认前不修改产品代码。

## Scope

- 在桌面侧栏「共享记忆」附近增加 `activity-entry`，页面默认标题为「活动中心」。
- 实现唯一汇总 `badge`：需要你处理的事项 + 未读通知，按规范去重，0 隐藏，
  超过 99 显示 `99+`，侧栏使用琥珀/红色语义。
- 页面分为「需要你处理」与「通知/动态」两层。
- 「需要你处理」复用现有 `KanbanCard` / `taskAct` 与伙伴任务 `needs_user`，
  覆盖计划审批、草稿、工作区权限、关注任务、普通任务和等待回答，不新增任务状态机。
- 接入企微消息回复草稿审批：桌面端复用 `dsh-wecom-chat` / `bots-api.sendDraft` 既有
  owner-only 草稿能力，在活动中心提供专用列表卡和详情（完整上下文、可编辑草稿、
  确认发送/忽略、失效与结果待确认状态），不复制草稿或审批状态机。移动端对齐
  `upstream/main` 的 `BotTasksScreen` / `BotTaskDetailScreen` 与 `outbound` 能力边界：
  可查看完整上下文并拒绝，不提供移动端编辑或直接发送，发送入口明确引导回桌面。
- 「通知/动态」展示只读通知，支持打开来源与逐条标为已读；通知写入持久化
  `activity notifications` 账本，旧瞬时通知和按伙伴整批标读保持兼容。
- 定义 `TaskCenterSyncNotice` 与 `TaskCenterNoticeAck` 的本地宿主契约、按
  `source + externalId` 的批次合并、首次基线不提醒、深链到 Task Center「本轮新增」、
  高优先级才系统通知以及幂等已读回执；首版不实现 Task Center 产品代码。
- 把只读通知收敛到可投递的 `ActivityNotice` v1 信封：生产者必须给出稳定
  `dedupeKey` / `subjectKey`、来源、严重度、typed deep link 与过期/撤回语义；
  未知 kind 与失效深链可安全降级，未来内置 source 与扩展通过宿主投递，不新增
  独立侧栏入口或第二套全局角标。
- 桌面端与移动端共享宿主统一活动摘要与全局已读状态：同一 `ActivitySnapshot`
  revision、`activity.updated` 事件和 `activity_read` / `activity_ack` 回执经现有
  relay / sync-server 通路同步；任一端处理或标读后另一端角标与列表一致下降，
  旧客户端按 capability 保留兼容回退，不在两端维护独立未读账本。
- 保持「共享记忆」独立：记忆待审不进入活动中心列表和角标，活动中心不提供记忆审批。
- 提供可离线打开的 `activity-center.html` 交互稿，包含真实示例、逐条操作入口、
  计划/工作区权限/草稿/关注/问答详情、空态、加载态、错误态和角标状态。
- 定义操作流畅性约束：快照先行、事件驱动 revision 去重、逐条 busy、失败保留输入与
  原计数、切换层/展开/滚动稳定、首屏骨架、错误重试和可访问焦点；不提前伪造角标下降。
- 为去重、角标、通知标读、深链回执、Task Center 幂等和旧客户端兼容补测试。

## Acceptance criteria

- [ ] 侧栏在「共享记忆」附近显示「活动」入口；存在待处理或未读通知时显示角标，
      数值按条目去重，0 不显示，超过 99 显示 `99+`，并提供准确的无障碍标签。
- [ ] 活动中心是唯一全局聚合角标所有者；Task Center 入口不显示未读红点，
      「共享记忆」角标独立存在且不参与活动中心计算。
- [ ] 「需要你处理」聚合 `bot_tasks.status=needs_user`、未被任务覆盖的
      `bot_watch_runs.status=needs_user` 和会话 pending interaction，同一底层事项只出现一次。
- [ ] 计划、工作区权限、草稿、普通任务、关注任务与会话问答均显示来源、上下文和明确操作；
      审批/发送/拒绝/继续/完成写入原对象后，待处理项与角标同步下降。
- [ ] 企微消息回复草稿 SHALL 作为单个待处理项进入活动中心，桌面与移动端能力明确分层：
      桌面列表展示核心摘要/草稿预览，点击打开完整上下文详情并可编辑草稿、确认发送或
      忽略；移动端复用原仓 `BotTasksScreen` / `BotTaskDetailScreen` 的卡片、决策块、
      背景折叠展开与建议输入，只查看完整上下文并拒绝/暂不处理，不提供移动端编辑或
      直接发送，发送引导回桌面。`outbound` 草稿继续遵守现有 `canApproveOnMobile=false`
      边界；`sending` 防重复、`sent` 仅表示 API 已接受（不代表送达或已读）、
      `expired` 禁发、`needs-review` 禁用自动重试。详情失败不得假装上下文完整或继续发送；
      失败保留正文与原角标，成功后待宿主确认再移除并下降角标。
- [ ] 「通知/动态」展示会话完成、关注报告、任务完成与 Task Center 同步通知；
      未读有可见标记，打开来源或「标为已读」后端确认后只下降一次。
- [ ] 同一待处理事项派生的提醒不会在通知层重复计数；同一 `dedupeKey` 重放不产生重复通知。
- [ ] `TaskCenterSyncNotice` 按 `noticeId` / `dedupeKey` 幂等入库；首次基线不生成通知；
      同一同步窗口按来源与项目合并为一条；点击后深链到 Task Center「本轮新增」，
      `TaskCenterNoticeAck` 按 `(noticeId, ackId)` 幂等标读。
- [ ] Task Center 同步通知只在 `systemNotification.eligible=true` 时请求系统通知，
      遵守免打扰和用户偏好，同一批次只发一次。
- [ ] `ActivityNotice` v1 契约可被未来扩展/内置 source 投递：去重、过期、撤回、未知
      kind 与失效深链安全降级；投递方不需要新增侧栏或自己的全局未读数字。
- [ ] 桌面端与移动端读取同一宿主活动摘要与 revision；任一端处理、标读、全部标读或
      深链回执后，另一端通过事件刷新并得到相同角标；离线重连后按 revision 对账，
      不出现双计、少计或本地永久分叉；旧移动端保留 capability 回退。
- [ ] 页面具备正常、空态、加载态、错误态、窄窗口与键盘焦点；长标题、路径、草稿和
      审批详情不会溢出或遮挡操作。
- [ ] 操作过程流畅且诚实：已有快照不被刷新清空，操作逐条 busy 且保留滚动/输入/展开
      状态，失败可重试且不提前伪造角标或任务状态变化；首屏骨架不闪空态。
- [ ] 旧宿主没有 activity capability 时，桌面保留现有伙伴通知回退路径；
      新宿主启用活动中心后不显示第二套全局未读数字。
- [ ] `activity-center.html` 可离线交互，并通过桌面与窄视口截图检查；
      移动端对齐稿同步提供；Rust、TypeScript、DSH、Relay/Sync 与 Flutter 定向测试通过。

## Out of scope

- 实现 Task Center 产品代码、筛选页、外部任务同步或 Provider 插件。
- 把共享记忆待审搬入活动中心，或改变记忆审批状态与角标计算。
- 新增任务、关注运行或会话交互状态机；所有处理动作继续写回原对象。
- 手机系统推送（APNs/FCM）与跨账号/跨租户通知同步；本变更只覆盖同一已绑定桌面
  host 的桌面端与移动端应用内活动中心和未读数同步。
- 跨 host 聚合或云端通知存储；首版以本机桌面 host 为事实源，经现有 relay /
  sync-server 绑定通道同步给同一桌面的移动端。
- 重做系统通知权限设置；仅复用现有偏好、免静默规则和高优先级判断。
- 合并或修改旧原型分支 `kode/desktop-needs-you-entry-65f8d4`。

## Constitution conflicts

无冲突。本变更不改变 PTY 生命周期、backend 默认参数或 SpecOps run 隔离；
活动中心仅组合现有状态和操作，不建立第二套任务或审批生命周期；跨端同步复用
现有绑定与事件转发通道，不改变外部 Provider 权限边界。
