# Tasks

> Apply note (2026-12-24): 用户已确认设计。本轮落地范围是**桌面端本机活动提醒 v1**
> 与同绑定移动端的企微草稿能力边界；跨端 Relay/Sync Server、移动端活动提醒页与
> Rust `kode-bridge` extension store 迁移按 design §12.6 留在后续阶段。未勾选项即剩余范围。

## 0. Spec 与设计稿

- [x] 只读检查现有桌面活动/伙伴任务、会话 pending、通知偏好、Task Center 契约与
      Mobile `BotTasksScreen` / `botTasksPendingCountProvider` / `bot.board.updated` 基线。
- [x] 只读核对 `upstream/main` `ffaeddb5` 的 `BotTasksScreen` / `BotTaskDetailScreen`、
      `BotTask.canApproveOnMobile`、`bots-api.sendDraft` 与 `bot-tools.draftOutbound`；
      确认移动端复用既有卡片/详情与 `outbound` 桌面发送边界。
- [x] 完成 `desktop-activity-center` 的 proposal、design、normative spec 与 tasks，
      定义价值/使用场景、命名边界、可扩展投递、操作流畅性与移动端未读同步。
- [x] 整理桌面/窄视口交互稿 `docs/design/activity-center/activity-center.html`
      （activity-centerhtml）与截图；
      提供移动端对齐设计稿 `activity-center-mobile-app.html` / `.png`；全部界面统一为
      「活动提醒」，重新生成桌面、通知、企微详情、needs-review、窄视口与移动端截图。
- [x] 完成企微消息自动回复审批 UI 与详情设计评估：桌面保留完整上下文、可编辑草稿、
      发送/忽略与 `sending / sent / expired / needs-review` 专用详情；移动端直接复用
      `BotTasksScreen` / `BotTaskDetailScreen`，只读上下文并仅拒绝，发送引导桌面；同步
      更新桌面抽屉、移动端卡片/详情设计稿与截图。
- [x] 运行正式 SpecOps 校验（scan/analyze）并记录结果：`analyze` 通过、
      `cross_artifact_gaps=[]`，`scan` 通过。
- [x] 用户确认设计稿、命名「活动提醒」、角标颜色、伙伴行旧未读隐藏、`session_completed`
      后台范围、v1 会话交互、移动端能力边界与首版仅本机 host；2026-12-24 进入 apply。

## 1. 宿主活动读模型与统一角标

- [x] 在 DSH 宿主新增统一 `ActivitySnapshot`（`/api/kode/activity`）：
      `revision`、`summary { badgeCount, actionCount, unreadNoticeCount }`、
      `attentionItems` 与 `notifications`；活动提醒不建立第二套任务/审批表。
      账本使用 `activity-notifications` workbench document，并带本地 fallback 文件。
- [x] 在 `activity-api.js` 聚合 `bot_tasks.status=needs_user`、
      `bot_watch_runs.status=needs_user`（同 `session_uuid` 去重）与会话
      `approval` / `plan-review` / `question` pending interaction，并实现
      `entityKey` / `subjectKey` / `dedupeKey` 去重和统一排序。
- [x] 实现角标 `0` 隐藏、`1..99` 精确数字、`100+` 显示 `99+`、琥珀/红色语义与准确
      无障碍标签；Task Center 入口不挂未读红点；共享记忆角标独立。
- [x] 在 DSH `sidebar.panellist` 的「共享记忆」附近注册唯一 `activity-entry`
      （`kode-activity`）入口
      （order `5.4`，标题「活动提醒」）和 trailing `ActivityBadge`，点击打开专有
      活动提醒主页面，不跳转伙伴设置单伙伴页。
- [x] 启用活动能力后隐藏伙伴侧栏行与折叠头部的旧数字未读徽标，保留会话 pending
      非数字标记；旧宿主或未加载活动能力时保留原数字徽标。
- [ ] 将账本迁入 Rust `kode-bridge` extension store `activity_notifications` 表并补
      索引、旧 `bot_notifications` 兼容迁移；v1 使用 DSH workbench document，待跨端
      同步阶段统一。
- [ ] 发布独立 `activity.updated { revision, summary }` SSE 绝对快照事件；v1 复用既有
      `watches_changed` SSE 唤醒活动快照刷新，待跨端阶段补齐。

## 2. 需要你处理

- [x] 复用 `KanbanCard` / `taskAct` 展示并操作计划、工作区权限、草稿、普通任务与
      关注运行，不新增任务状态机；动作成功后立即重读快照并更新角标。
- [x] 为会话 `approval`、`plan-review`、`question` 渲染紧凑条目并打开来源会话中的
      现有 `LocalApprovals` / composer，不复制审批或问答执行器。
- [x] 打开来源会话不清除待处理项；只有原对象状态/pending interaction 被现有运行
      流程清除后才从「需要你处理」移除并减少角标。
- [x] 操作失败保留条目、补充意见/草稿与原计数，显示内联错误与重试；不提前伪造角标下降。
- [x] 识别 `dsh-wecom-chat` 同步的草稿任务（`payload.wecom_chat`）并投影为
      `wecom_reply_draft`，沿用原 `bot_tasks` entity/状态，不创建第二套草稿或审批状态机。
- [x] 桌面企微回复草稿列表卡只展示群名、决定摘要/草稿预览、核心命中与状态，不直接
      外发；点击进入桌面专用详情语义对话框，展示完整摘要、`decision_support`、`steps`、
      `task.detail` 完整上下文、可编辑草稿、字符计数与发送/忽略动作。
- [x] 桌面确认发送复用原 owner：`dsh-wecom-chat` 自动回复走 owner-only
      `/api/palm-device/wecom-chat/unread-auto` 的 `edit-draft` / `send-draft` /
      `ignore-draft`，`kind=outbound` 企微草稿走 `bots-api.sendDraft` / `outbox_send`；
      保留目标群、本人未回复、账号前缀、限频与发送尝试落盘校验。
- [x] 在共享能力规则中让 `wecom_reply_draft` 与通用 `outbound` 一致：移动端
      `canApproveOnMobile=false`（识别 `payload.wecom_chat`），普通 plan 的移动端
      同意/拒绝不回归；桌面限定草稿在移动端展示「桌面端确认后发送至『群名』」。
- [x] 桌面详情正确映射 `pending / sending / sent / ignored / expired / needs-review`：
      逐条 busy、防重复发送、`sent` 只写「API 已接受」、`needs-review` 禁用发送且不自动
      重试、失败保留正文与原角标；成功后等原 owner 同步与宿主刷新再移除并减角标。
- [x] 桌面详情使用 `Modal` 对话框语义，支持焦点进入/返回、`Escape`/遮罩关闭；窄窗口
      不溢出，禁用态与状态横幅不是唯一信息。
- [ ] 移动端新增独立「活动提醒」页并复用 `BotTasksScreen` / `BotTaskDetailScreen`；
      按 v1 决策该页面留在后续阶段，本轮移动端只做能力边界与文案对齐。

## 3. 通知账本与「通知/动态」

- [x] 在 DSH `activity-notifications` workbench document 持久化通知、已读状态与
      Task Center ack；实现 30 天/1000 条有界保留、来源撤回、过期与未读优先保留。
- [x] 实现通知写入幂等、逐条标读、全部标读、owner-only `deliver` / `retract` /
      `ack_task_center`；已读/重复操作幂等，失败不提前减少角标。
- [x] 接入后台 `session_completed`（当前查看会话不记录）、`ActivityNotice` 通用
      deliver（用于 watch_report / 扩展通知）与 `task_center_sync` 批次通知；
      `session_completed` 只在非当前查看会话写入。
- [ ] 接入自动 `task_completed` 与内置 `watch_report` 生产者；v1 已提供通用投递
      能力，具体来源可按需投递，后续再统一接线。
- [x] 实现「通知/动态」列表：未读点、来源标签、摘要、打开来源、逐条标读、全部标读、
      已读降强调、Task Center 最多 5 条 highlights 与「查看本轮新增」事件。
- [ ] 独立的 `activity.updated` 事件、旧 `mark_notifications_read` 兼容桥接与
      `systemNotification` 门控/免打扰/偏好策略；v1 会话与等待系统通知继续复用现有
      `kodeNotifications` 通路。

## 4. 可扩展性与可投递性

- [x] 实现通用 `ActivityNotice` v1 信封校验：`schemaVersion`、`kind`、`source`、
      `subjectKey`、`dedupeKey`、`severity`、`deepLink`、`expiresAt`、
      `systemNotification` 与有界 `payload`（64KB）。
- [x] 新增宿主投递能力 `/api/kode/activity` `deliver` 与内部读取/标读 API，使未来扩展
      可投递只读通知；不新增独立侧栏入口或生产者自己的未读数字。
- [x] 实现未知 `kind` 的通用通知卡降级、失效深链保留手动标读、来源撤回/过期、正文
      裁剪（2000 字符）与 React 文本转义；禁止原始脚本、凭据和大附件。
- [x] 明确三条路径：外部原始任务走 Task Center、需决策事项走 `bot_tasks.needs_user`、
      只读动态走 `ActivityNotice`，不互相复制状态。

## 5. Task Center 交接

- [x] 实现 `ingest_task_center` 与 `ack_task_center`；校验 `noticeId` / `dedupeKey`
      幂等、同来源/项目批次合并、首次基线不提醒、`count` 不进入角标、`highlights` 最多 5 条。
- [x] 实现 Task Center typed deep link：客户端派发
      `kode-activity-open-deeplink` 事件，等待 Task Center 加载后发送
      `TaskCenterNoticeAck`；`(noticeId, ackId)` 幂等，迟到 ack 不重复减数；手动先标读
      仍保留深链。
- [ ] Task Center 接收 `kode-activity-open-deeplink` 并打开「本轮新增」筛选的 UI 接线由
      Task Center 会话负责；本轮不改 Task Center 产品代码。
- [ ] `systemNotification.eligible` 的系统通知请求、免打扰与 Provider 策略；v1 只保留
      可投递元数据，不重复触发系统通知。

## 6. 移动端对齐与未读数同步

- [ ] 宿主经既有 `kode-relay` / `kode-sync-server` 提供 `activity_snapshot`、
      `activity_read`、`activity_ack` setup 通路，并在全局事件白名单转发活动事件。
- [ ] 移动端新增宿主活动快照 provider；启用 activity capability 后以
      `summary.badgeCount` 替换 `botTasksPendingCountProvider` 的首页全局角标。
- [ ] 移动端新增「活动提醒」入口与活动提醒页；按 design §12.6 留待后续阶段。
- [ ] 桌面与移动端之间同步标读、全部标读、ack 与动作后的角标/列表更新；实现离线
      幂等 read/ack 重试、重连 revision 对账与并发操作收敛。
- [x] 旧移动端/旧宿主无 activity capability 时保留原 `bot_tasks` / `bot.board.updated`
      行为；不显示伪造的统一角标或双计。
- [x] 移动端企微回复草稿能力边界：`canApproveOnMobile=false`、保留拒绝、显示
      `outboundDesktopOnlyHint`、`decision_support` 适配「桌面端确认后发送至『群名』」，
      自动回复不重复显示「待发送消息」且普通 plan 同意不回归；补 Flutter 定向测试。
- [x] 产出移动端对齐设计稿（`activity-center-mobile-app.html` / `.png` /
      `activity-center-mobile-app-detail.png`）并重新生成。
- [ ] Relay / Sync Server / Flutter 跨端未读同步测试（后续阶段）。

## 7. 操作流畅性与交互质量

- [ ] 跨刷新持久化最近 `ActivitySnapshot` 缓存（v1 仅内存保留最近快照，刷新时保留
      旧数据并显示刷新态；首次无缓存显示几何稳定骨架）。
- [x] 事件按短去抖刷新，监听 watches / 伙伴通知 / 流重连 / focus / visibility，
      断开时降级 15s 本地刷新；不轮询外部任务列表。
- [x] 每条待处理项独立 busy；展开/折叠与未提交草稿在刷新后保持；角标与任务状态只按
      宿主确认结果更新，失败显示内联错误并可重试。
- [x] 桌面/窄视口/企微详情响应式、焦点可见、`prefers-reduced-motion`；长标题、路径、
      步骤、草稿与按钮允许断行且不遮挡。

## 8. 测试与验证

- [x] DSH 单测：活动聚合与去重、角标 0/1/99/100 语义、ActivityNotice 幂等/折叠/标读/
      过期/撤回、Task Center 批次与 ack、viewing 与后台 `session_completed`、企微回复
      草稿卡/详情编辑/发送/失败保留/needs-review/API 已接受、伙伴旧未读隐藏。
- [x] 移动端 Flutter 定向测试：企微自动回复草稿移动端只读+拒绝、桌面引导文案、
      不出现重复「待发送消息」、普通 plan 仍可同意、`outbound` 边界不回归。
- [x] 运行 `npm run build:client --prefix kode/integrations/dsh`、完整 DSH 测试套件、
      `flutter test test/bot_tasks_board_ui_test.dart`、`git diff --check`。
- [x] 重新生成活动提醒桌面、通知、企微详情、needs-review、窄视口与移动端设计稿截图。
- [ ] Rust `cargo test -- --test-threads=1`、`pnpm check` 与真实桌面/手机运行时验证；
      本轮未改 Rust，真实桌面交互与手机端仍待运行时验收。
