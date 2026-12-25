---
schema_version: 2
id: desktop-activity-center
kind: feature
document_class: work_item
work_type: feature
title: 桌面端活动提醒与统一角标
status: in_progress
verifies:
  - typescript
targets:
  - desktop/activity-center
  - task-center/activity-handoff
paths:
  - integrations/dsh/src/activity-api.js
  - integrations/dsh/src/agent-client.js
  - integrations/dsh/src/agent-client/activity-center.js
  - integrations/dsh/src/agent-client/activity-center-styles.js
  - integrations/dsh/src/agent-client/bot-board.js
  - integrations/dsh/src/host.js
  - integrations/dsh/src/session-notifications.js
  - integrations/dsh/locale/table/messages.json
  - integrations/dsh/test
  - docs/design/activity-center
---

# 桌面端活动提醒与统一角标

## Motivation

桌面端当前把需要用户处理的事项拆在多个位置：伙伴看板、关注任务、会话 pending
interaction 和企微自动回复草稿各自表达一部分注意力。用户无法从一个稳定入口回答
“现在有什么在等我”，也不容易判断某个提醒处理完后应该在哪里下降。

活动提醒 v1 提供一个桌面端稳定入口，聚合现有 `needs_user` 任务、关注运行、会话
pending interaction 与企微自动回复草稿。它只做投影和动作编排，不建立第二套任务或审批
状态机；待处理完成后，条目和角标随原对象状态一起下降。

本轮优先交付**桌面端入口与功能**。移动端保持 `upstream/main` 线上版本，不修改产品代码、
不新增移动端活动提醒页。通知/动态层保留宿主账本与可投递协议作为后续扩展基础，但 v1
桌面页面只展示单层「待你处理」，未读通知不进入角标。

## Scope

- 在桌面侧栏「共享记忆」附近增加唯一「活动提醒」入口与琥珀色角标；0 隐藏，
  `1..99` 精确显示，超过 99 显示 `99+`，无障碍标签保留真实待处理数。
- v1 桌面页面只保留单层「待你处理」，聚合：
  - `bot_tasks.status=needs_user` 的计划、普通任务、工作区权限、outbound 草稿与企微
    自动回复草稿；
  - 未被同 `session_uuid` 任务覆盖的 `bot_watch_runs.status=needs_user`；
  - 会话既有 `approval` / `plan-review` / `question` pending interaction。
- 卡片视觉直接复用共享记忆组件体系：宽屏两列网格、同一行顶部对齐、`12px` 间距与
  圆角、左侧 `3px` 色条、头部胶囊、内嵌正文块和底部动作区；窄视口回落单列。
- 详情统一使用右侧 600px 抽屉：只覆盖活动内容区并保留 Kode 侧栏与列表上下文，固定
  头部与底部动作区、正文独立滚动、任务摘要纯文本、按钮统一 28px；异步待办、工作区
  权限、outbound 与企微回复草稿共用抽屉壳，阻塞会话项仍整卡跳来源会话且不弹抽屉。
- 整卡可进入详情或来源会话；动作统一放卡片右下角，次要在左、主操作在最右；按钮点击
  不触发整卡导航。
- 会话阻塞项只提供「去会话处理」导航，不复制批准/回答按钮；只有原会话中的原生交互完成
  后才从活动提醒移除。
- 异步待办复用现有 `KanbanCard` / `taskAct`，不新增状态机；卡面直接提供批准、拒绝、
  继续、发送等现有动作，失败保留原条目与计数。
- 企微自动回复草稿卡展示来源群、决定摘要与拟回复，可在卡片右下角直接确认发送或暂不
  处理；整卡进入详情查看完整上下文、编辑草稿与恢复状态。桌面发送继续复用
  `dsh-wecom-chat` owner-only `edit-draft` / `send-draft` / `ignore-draft`，不绕过目标群、
  本人未回复、限频或落盘校验。
- 企微草稿正确映射 `pending / sending / sent / ignored / expired / needs-review`：
  防重复发送、失败保留正文、`sent` 仅表示 API 已接受、`needs-review` 禁止自动重试。
- 活动提醒跳回来源会话时优先打开原会话；会话内异步待办按原文锚点展示的设计已确认，
  但内联锚点卡片的实际接入依赖生产者补齐稳定 `sourceAnchor`（`messageId` /
  `turnId` / `sessionSeq`），v1 先提供会话级降级入口，后续在不改宿主架构的前提下接入。
- 保持「共享记忆」独立入口、独立审批队列和独立角标，不进入活动提醒计算。

## Acceptance criteria

- [x] 侧栏只有一个「活动提醒」入口；角标只计算待处理项，0 隐藏、1..99 精确、100+ 显示
      `99+`；Task Center 不挂未读红点，共享记忆角标独立。
- [x] 桌面页面只有单层「待你处理」，不再渲染「通知/动态」页签和未读通知列表。
- [x] 页面直接复用共享记忆两列卡片样式，同一行顶部对齐；窄视口回落单列；长标题、路径、
      草稿和按钮不溢出或互相遮挡。
- [x] 详情统一为右侧 600px 抽屉，只覆盖活动内容区并保留 Kode 侧栏；固定头部/底部、
      正文独立滚动、任务摘要纯文本、完整上下文不截断、按钮统一 28px；阻塞会话项不弹抽屉。
- [x] 阻塞会话项只展示「去会话处理」，整卡和按钮都打开来源会话；不会在活动提醒复制
      批准或回答动作，也不会提前清除条目。
- [x] 异步任务卡复用 `KanbanCard` / `taskAct`，整卡打开详情，右下角直接执行现有动作；
      操作失败保留条目、输入和原角标。
- [x] 企微回复草稿卡直接展示摘要与拟回复，卡片右下角可确认发送或暂不处理；整卡进入
      详情，详情支持编辑、完整上下文、失败恢复和关闭。
- [x] 企微发送复用原 owner，逐条 busy，防重复；`sent` 只写“API 已接受”，
      `expired` 禁发，`needs-review` 禁止自动重试并保留正文。
- [x] 通知账本与 `ActivityNotice` / `TaskCenterNoticeAck` 宿主契约继续保留并测试，
      但 v1 不出现在桌面活动提醒页面，也不计入活动提醒角标。
- [x] 移动端代码与体验保持 `upstream/main`，本轮无移动端改动。
- [x] DSH 定向测试、完整测试与客户端构建通过；隔离进程完成桌面入口、卡片操作和企微
      草稿确认流程验证。

## Out of scope

- 修改移动端 `apps/mobile`，或新增移动端活动提醒页面/未读数同步。
- 重做 Task Center 产品代码或外部任务同步。
- 在 v1 桌面页面展示「通知/动态」；通知账本、Task Center 交接和扩展投递契约留作后续阶段。
- 实际渲染会话内 `sourceAnchor` 锚点卡片；需要生产者先提交稳定锚点字段，设计稿已确认。
- 合并共享记忆审批，或改变记忆审批状态与角标计算。
- 合并/重写旧原型分支；本变更在独立工作分支内完成。

## Constitution conflicts

无冲突。活动提醒只组合现有状态并复用原 owner 动作，不改变 PTY、backend 默认参数、
外部 Provider 权限或消息发送安全边界。
