---
schema_version: 2
id: desktop-activity-center
kind: feature
document_class: work_item
work_type: feature
title: 桌面端活动中心（活动提醒）v2
status: in_progress
verifies:
  - typescript
targets:
  - desktop/activity-center
  - task-center/activity-handoff
  - plugin/activity-item
paths:
  - integrations/dsh/src/activity-registry.js
  - integrations/dsh/src/activity-api.js
  - integrations/dsh/src/agent-client.js
  - integrations/dsh/src/agent-client/activity-center.js
  - integrations/dsh/src/agent-client/activity-center-styles.js
  - integrations/dsh/src/host.js
  - integrations/dsh/src/session-notifications.js
  - integrations/dsh/packages/transport/notifications.js
  - integrations/dsh/locale/table/messages.json
  - integrations/dsh/test
  - docs/design/activity-center
---

# 桌面端活动中心（活动提醒）v2

## Motivation

v1 已经把桌面端待处理事项收进一个入口，但复核后仍有四类问题需要收敛：

- 页面只有单层「待你处理」，没有只读的「已处理」回查；用户处理完事项后无处确认结果。
- 阻塞当前会话的审批/计划审阅/提问与异步任务混排，缺少置顶和加急语义。
- Kode 侧直接识别 `payload.wecom_chat` 并渲染 WeCom 专用卡片/抽屉/接口调用，活动中心
  感知了具体插件；这会持续耦合插件与 Kode，也不利于其他插件复用。
- 复核发现阻塞项 pending 变更只靠轮询、pending 时间戳抖动、卡片/抽屉 phase 与快照
  不同步、草稿保存竞态、发送失败回退、步骤 12 步静默截断、刷新在途事件丢失等可靠性问题。

v2 把活动中心收敛为收件箱式待办中心：顶部只有「待你处理 N / 已处理」；阻塞项置顶并
只做导航；异步伙伴任务复用共享记忆卡片与 600px 抽屉；插件活动项通过稳定、版本化的
ActivityItem 扩展点由插件提供内容与 action handler；已处理只做最近窗口的只读回查。

## Scope

- 仅改桌面端 `kode/integrations/dsh` 与 `dsh-plugin-wecom-chat` 插件侧；移动端与 TUI
  保持线上/既有体验，不修改代码、测试或视觉。
- 顶部筛选只保留两个：默认「待你处理 N」+「已处理」；MUST NOT 出现「全部」或
  `planned` / `in_progress` / `waiting` 等任务状态 chips。
- 待你处理聚合三类来源：
  1. **阻塞会话项**（`approval` / `plan-review` / `question`）置顶展示，警示色条 +
     「阻塞当前会话」胶囊；卡内只给「去会话处理」，整卡与按钮都跳来源会话原生卡片，
     不复制批准/回答按钮、不弹抽屉；计入角标。
  2. **`bot_tasks.status=needs_user` 异步伙伴任务**（计划、普通任务、工作区权限、
     outbound 等；数据源与移动端一致，`bot_watch_runs` 暂不纳入 v2）：共享记忆同款
     两列卡片，整卡进 600px 右侧抽屉，卡内右下角直接执行既有 `taskAct` 动作。
  3. **插件自定义活动项**：Kode 定义稳定且版本化的 ActivityItem 定制参数/扩展点，
     统一渲染卡片壳/抽屉壳/内容块/状态胶囊/动作位/抽屉 sections 与无障碍；插件填值 +
     action handler，Kode 只调 handler 并刷新。`dsh-wecom-chat` 插件通过该扩展点提供
     插件自定义活动项（标题即问题、独立目标群锚点、单一回复草稿；异常态提示；待确认 /
     needs-review / 已过期；发送到群 / 暂不处理 / 编辑），Kode 侧删除 `payload.wecom_chat`、
     `wecom_reply_draft` / `wecom_outbound_draft`、`WECOM_CHAT_API`、`wecomOwnerCall`、
     `ActivityWeComDraftCard/Detail` 等硬编码。
- 已处理：只读回查，最近 24 小时或最近 50 条 + 「加载更多」；结果标签（已批准 /
  已拒绝 / 已回答 / 已发送 / 已忽略 / 已过期 / 已完成等）+ 时间 +「回到原会话」；
  不参与角标、不提供撤销；最近解除事件只做只读记录，不建第二真相源。
- 角标只统计待你处理（阻塞会话项 + `bot_tasks.status=needs_user` + 插件 pending 项），
  0 隐藏、1..99 精确、100+ 显示 `99+`、琥珀色；已处理不计入。
- 视觉以 `docs/design/activity-center/final/desktop-activity-v2.html/.png` 为准：两列
  网格、同行顶部对齐、`12px` 间距/圆角、左侧 `3px` 色条、28px 按钮、窄屏单列，
  文字不裁切不重叠。旧 `desktop-unified.*` 为 v1 历史稿。
- 可靠性项：阻塞项 pending 变更实时刷新（不能只靠 15s 轮询）、pending 时间戳稳定不抖、
  卡片/抽屉 phase 从快照同步、草稿保存竞态、发送失败回退、步骤 12 步截断显式提示、
  刷新在途事件补刷；不再适用的 v1 项在 spec 说明。
- 侧栏「等待操作 N」入口（独立分支 `228a03b0`）保留为快捷筛选，不并入活动中心
  计数，也不作为本变更的依赖。

## Acceptance criteria

- [ ] 顶部筛选仅「待你处理 N / 已处理」，无「全部」与任务状态 chips；加载骨架、空态、
      错误态可用。
- [ ] 阻塞会话项置顶，带警示色条与「阻塞当前会话」胶囊；只保留「去会话处理」，整卡与
      按钮都跳来源会话，不复制执行器、不弹抽屉；计入角标。
- [ ] 阻塞项 pending 增删实时刷新（事件驱动，不依赖 15s 轮询）；pending 的
      createdAt/updatedAt 稳定不抖；`plan-review` 从 user-questions intent 正确分类。
- [ ] `bot_tasks.status=needs_user` 异步伙伴任务使用共享记忆同款两列卡片与右侧 600px
      抽屉；卡内直接动作复用 `taskAct`；失败保留条目/输入/计数；`watch_run` 不进入
      活动中心 v2。
- [ ] 定义并实现版本化 ActivityItem 扩展点（provider contractVersion 1、item schema
      校验与安全降级、超时/异常隔离、未知类型/未知版本兼容）；Kode 只渲染壳并调用
      provider action handler 后刷新。
- [ ] `dsh-wecom-chat` 通过扩展点提供插件自定义活动项：问题标题、独立目标群锚点、
      单一回复草稿（草稿即建议回复）、仅异常态显示状态说明；待确认 / needs-review /
      已过期；发送到群 / 暂不处理 / 编辑；其 action
      handler 复用既有 owner 校验、防重复、状态回写与失败保留。
- [ ] Kode 侧不再包含 `payload.wecom_chat`、`wecom_reply_draft`、
      `wecom_outbound_draft`、`WECOM_CHAT_API`、`wecomOwnerCall`、
      `ActivityWeComDraftCard/Detail` 等硬编码；可用 `rg` 证明。
- [ ] 插件卡片/抽屉的状态、动作与内容从最新活动快照同步；草稿保存串行/epoch 防竞态；
      发送失败回退保留草稿与条目并显示错误。
- [ ] 已处理视图只读回查：最近 24h 或最近 50 条、按处理时间倒序、「加载更多」、结果
      标签 + 时间 +「回到原会话」；不计角标、无撤销；不建立第二真相源。
- [ ] 角标规则、两列顶部对齐、12px 间距/圆角、3px 色条、28px 按钮、窄屏单列、无截断
      重叠；无障碍焦点/键盘/Escape/焦点恢复/reduced motion 符合规范。
- [ ] 步骤超过 12 步时显式提示另有 N 步未显示；刷新在途事件触发尾部补刷；每条动作
      独立 busy，失败不乐观减角标。
- [ ] DSH 定向与全量测试、`build:client`、`build:kode-extension`、`i18n:check`、
      `git diff --check` 通过；插件仓库相关测试通过。
- [ ] 隔离 Kode.app 实测并截图：待你处理（阻塞项置顶 + 异步伙伴任务 + 插件自定义
      活动项）、已处理、抽屉、空态、窄屏；并验证插件状态变化与失败回退。
- [ ] 不 push、不 merge；完成后汇报 SpecOps 改动、commit/分支、测试与截图证据、剩余风险。

## Out of scope

- 修改移动端 `apps/mobile` 或新增移动端活动中心；移动端保持 `upstream/main`。
- 在活动中心聚合 `bot_watch_runs.status=needs_user`；关注运行继续由原入口负责。
- 重做 Task Center、共享记忆审批或改变其角标/状态机。
- 在会话内实际渲染 `sourceAnchor` 内联卡片；阻塞项仍只做会话级跳转。
- 为已处理建立独立数据库/第二真相源、撤销/回滚动作或跨端已处理同步。
- 合并或重写旧原型分支；侧栏「等待操作 N」入口保持独立分支，不并入活动中心计数。

## Constitution conflicts

无冲突。活动中心只投影现有事实并复用原 owner/action handler，不改变 PTY、backend 默认
参数、外部 Provider 权限或消息发送安全边界。
