# Tasks

> Apply note (2026-12-25): 用户确认按最新桌面设计落地，并要求分支基于原仓
> `upstream/main` 最新。本轮范围为**桌面端活动提醒 v1**；移动端保持
> `upstream/main`，通知页与真实会话内 `sourceAnchor` 内联卡片按后续阶段处理。

## 0. 基线与 Spec

- [x] 拉取原仓 `upstream/main` 最新提交并将工作分支 rebase 到最新 main。
- [x] 按最终设计收敛 `proposal.md`、`design.md`、`spec.md` 与本任务清单：
      桌面单层、角标只计待处理、共享记忆同款两列顶部对齐卡片、整卡导航、按钮右下角、
      企微卡片直接确认发送、移动端不改。
- [x] 产出并确认最新设计稿：
  - `docs/design/activity-center/final/desktop-unified.html/.png`
  - `docs/design/activity-center/final/conversation-unified.html/.png`
  - `docs/design/activity-center/final/task-detail-drawer.html/.png`
- [x] 运行 SpecOps 校验并修正跨文档缺口：`desktop-activity-center` 的
      `cross_artifact_gaps=[]`，本轮文档无诊断；仓库其他历史变更有既有诊断。

## 1. 宿主读模型与角标

- [x] 宿主 `/api/kode/activity` 聚合 `bot_tasks.status=needs_user`、同一
      `session_uuid` 下未覆盖的 `bot_watch_runs.status=needs_user` 与会话
      `approval / plan-review / question` pending interaction，并完成
      `entityKey` / `subjectKey` 去重。
- [x] 活动提醒角标改为只使用 `summary.actionCount`：0 隐藏、1..99 精确、100+ 显示
      `99+`；使用琥珀 warning 语义；未读通知不进入角标。
- [x] 活动快照继续保留通知账本、`ActivityNotice` 与 Task Center ack 能力，但不计入
      v1 角标；补测试锁定该边界。
- [x] 保持原对象动作后的刷新与失败恢复：动作成功由宿主确认后更新，失败保留条目与计数。

## 2. 桌面入口与页面

- [x] 在侧栏共享记忆附近注册「活动提醒」入口与 trailing badge。
- [x] 页面收敛为单层「待你处理」：移除「通知/动态」标签、未读列表、标读与全部标读 UI。
- [x] 页面复用共享记忆卡片体系：两列网格、同一行顶部对齐、`12px` 间距/圆角、左侧
      `3px` 色条、头部胶囊、正文块、底部标签与右下角动作区；窄视口单列。
- [x] 整卡可点击并键盘可达：异步待办打开详情，阻塞会话项打开来源会话；点击按钮不触发
      整卡导航。
- [x] 详情统一为右侧 600px 抽屉：只覆盖活动内容区并保留 Kode 侧栏/列表上下文，头部与
      底部固定、正文独立滚动，窄于 720px 时占满内容区；任务摘要纯文本，按钮统一 28px。
- [x] 加载态显示两列卡片骨架；空态与错误态保持克制并可重试。

## 3. 阻塞项与异步任务

- [x] 会话 `approval / plan-review / question` 使用阻塞项卡片，只提供「去会话处理」，
      不复制原生审批/回答问题按钮。
- [x] 计划、普通任务、工作区权限、outbound 草稿与关注运行复用 `KanbanCard` /
      `taskAct`，直接把动作放卡片右下角。
- [x] 为 `KanbanCard` 增加活动提醒展示变体：头部类型/状态胶囊、共享记忆卡片类名、
      整卡打开详情回调，且不影响伙伴看板原用法。
- [x] 通用事项详情按右侧抽屉落地：头部展示类型眉题、标题、来源/状态/时间、
      「回到原始对话」和关闭；正文展示摘要、支持说明、步骤、工作区申请、outbound 正文
      与完整上下文；底部固定决策动作。
- [x] 异步待办、工作区权限、outbound 与企微回复草稿共用同一抽屉壳；阻塞会话项仍整卡
      跳来源会话，不打开抽屉。

## 4. 企微自动回复草稿

- [x] 识别 `payload.wecom_chat` 并投影为 `wecom_reply_draft`，复用原任务和原 owner。
- [x] 保留完整上下文、可编辑草稿、发送/忽略和
      `pending / sending / sent / ignored / expired / needs-review` 语义详情。
- [x] 列表卡片改为共享记忆同款，展示群名、决定摘要与拟回复；整卡打开共享抽屉详情。
- [x] 卡片右下角直接提供「暂不处理 / 发送到群」；发送复用 `send-draft`，
      忽略复用 `ignore-draft`，逐条 busy、防重复、失败保留正文。
- [x] `sent` 只写“已提交（API 已接受）”，`expired` 禁发，`needs-review` 禁用重试；
      打开群聊或详情不清除待处理项。

## 5. 移动端与后续契约

- [x] 恢复 `apps/mobile` 到 `upstream/main`，确保最终 diff 中移动端代码、测试与
      产品体验均无改动。
- [x] 保留通知账本、`ActivityNotice`、`TaskCenterSyncNotice` 与 ack 的宿主能力与测试。
- [ ] 会话内 `sourceAnchor` 内联审批卡：设计已确认，待生产者写入稳定
      `messageId / turnId / sessionSeq` 后接入；v1 使用来源会话级降级跳转。
- [ ] 通知/动态 v1.1：在确认有真实来源后恢复单层之外的只读通知 UI、未读角标与移动端同步。

## 6. 测试与验证

- [x] 更新 DSH 单测：角标只计待处理、单层页面、共享记忆两列卡片、整卡导航、
      阻塞项只导航、异步直操作、右侧抽屉语义、企微卡片直接发送/忽略、失败保留与
      needs-review。
- [x] 保留并通过通知账本、`ActivityNotice`、Task Center ack、去重和旧伙伴通知测试。
- [x] 运行 `npm run build:client`、`npm run build:kode-extension`、`i18n:check`
      （`3091 rows, 8 languages, 136 unmigrated, no problems`）与完整 DSH 测试
      （`2063 pass / 46 skip / 0 fail`）。
- [x] 运行 `git diff --check`，确认移动端相对 `upstream/main` 零差异。
- [x] 启动隔离进程验证桌面侧栏入口、两列卡片、整卡导航、计划直接批准和企微草稿发送
      失败保留正文。
- [x] 对照 `task-detail-drawer`、`desktop-unified`、`activity-center-wecom-detail`、
      `activity-center-wecom-needs-review` 逐项在隔离 Kode.app 实测并截图，确认抽屉只
      覆盖内容区、保留侧栏、无裁切/重叠/换行错误，阻塞项整卡跳原会话；截图见
      `.agent/activity-drawer-verification/`。
- [ ] 不 push、不合并；完成后汇报 commit、测试证据、隔离进程结果和剩余风险。
