# Tasks

## 0. Spec 与设计稿

- [x] 只读检查现有桌面活动/伙伴任务、会话 pending、通知偏好、Task Center 契约与
      Mobile `BotTasksScreen` / `botTasksPendingCountProvider` / `bot.board.updated` 基线。
- [x] 只读核对 `upstream/main` `ffaeddb5` 的 `BotTasksScreen` / `BotTaskDetailScreen`、
      `BotTask.canApproveOnMobile`、`bots-api.sendDraft` 与 `bot-tools.draftOutbound`；
      确认移动端复用既有卡片/详情与 `outbound` 桌面发送边界。
- [x] 完成 `desktop-activity-center` 的 proposal、design、normative spec 与 tasks，
      定义价值/使用场景、命名边界、可扩展投递、操作流畅性与移动端未读同步。
- [x] 整理桌面/窄视口交互稿 `docs/design/activity-center/activity-center.html`
      （activity-centerhtml）与截图；提供移动端对齐设计稿
      `activity-center-mobile-app.html` / `.png`。
- [x] 完成企微消息自动回复审批 UI 与详情设计评估：桌面保留完整上下文、可编辑草稿、
      发送/忽略与 `sending / sent / expired / needs-review` 专用详情；移动端直接复用
      `BotTasksScreen` / `BotTaskDetailScreen`，只读上下文并仅拒绝，发送引导桌面；同步
      更新桌面抽屉、移动端卡片/详情设计稿与截图。
- [x] 运行正式 SpecOps 校验（scan/analyze）并记录结果：`analyze` 通过、
      `cross_artifact_gaps=[]`，`scan` 通过。
- [ ] 用户确认设计稿、命名、角标颜色、伙伴行旧未读与移动端落地节奏后再开始产品代码。

## 1. 宿主活动读模型与统一角标

- [ ] 在宿主（Kode bridge + DSH）新增统一 `ActivitySnapshot`：
      `revision`、`summary { badgeCount, actionCount, unreadNoticeCount }`、
      `attentionItems` 与 `notifications`；活动中心不建立第二套任务/审批表。
- [ ] 新增 `activity-center.js` 聚合 `bot_tasks.status=needs_user`、
      `bot_watch_runs.status=needs_user` 与会话 pending interaction，并实现
      `entityKey` / `subjectKey` / `dedupeKey` 去重和统一排序。
- [ ] 实现角标 `0` 隐藏、`1..99` 精确数字、`100+` 显示 `99+`、琥珀/红色语义与准确
      无障碍标签；Task Center 入口不挂未读红点；共享记忆角标独立。
- [ ] 在 DSH `sidebar.panellist` 的「共享记忆」附近注册 `activity-entry`「活动」入口和
      trailing `ActivityBadge`，点击打开「活动中心」主页面。

## 2. 需要你处理

- [ ] 复用 `KanbanCard` / `taskAct` 展示并操作计划、工作区权限、草稿、普通任务与
      关注运行，不新增任务状态机；动作成功后立即重读快照并更新角标。
- [ ] 为会话 `approval`、`plan-review`、`question` 渲染紧凑条目并打开来源会话中的
      现有 `LocalApprovals` / composer，不复制审批或问答执行器。
- [ ] 打开来源会话不清除待处理项；只有原对象状态/pending interaction 被现有运行
      流程清除后才从「需要你处理」移除并减少角标。
- [ ] 操作失败保留条目、补充意见/草稿与原计数，显示内联重试；不提前伪造角标下降。
- [ ] 识别 `dsh-wecom-chat` 同步的草稿任务并投影为 `wecom_reply_draft`，沿用原
      `bot_tasks` entity/状态，不创建第二套草稿或审批状态机。
- [ ] 桌面企微回复草稿列表卡只展示群名、决定摘要/草稿预览、核心命中数与状态，不直接
      外发；点击进入桌面专用详情抽屉，展示完整上下文、可编辑草稿、补充意见与确认发送/
      忽略动作。
- [ ] 桌面确认发送复用原 owner：`dsh-wecom-chat` 自动回复走 `edit-draft` / `send-draft` /
      `ignore-draft`，`kind=outbound` 企微草稿走 `bots-api.sendDraft` / `outbox_send`；
      保留目标群、本人未回复、账号前缀、限频与发送尝试落盘校验。
- [ ] 移动端活动页直接复用 `BotTasksScreen` 的 `_TaskCard`（`GlassSurface`、状态 badge、
      `_DecisionPanel`）与 `BotTaskDetailScreen`（`_BackgroundSection` 10 行折叠展开、
      `建议`、底部动作栏）；展示 `decision_summary` / `decision_support` 与完整上下文，
      自动回复草稿不重复显示「待发送消息」，仅 `outbound` 草稿保留该既有区段；只保留
      「拒绝」，显示 `outboundDesktopOnlyHint` 并引导回桌面，不新增编辑或发送界面。
      桌面限定草稿的 `decision_support` 文案适配为“桌面端确认后发送至『群名』”，避免
      暗示移动端可直接同意。
- [ ] 在共享能力规则中让 `wecom_reply_draft` 与通用 `outbound` 一致：移动端
      `canApproveOnMobile=false`（识别 `payload.wecom_chat` 或同步为 `outbound`），保留
      普通 plan 的移动端同意/拒绝行为；`needs-review`/`expired` 禁用发送且不自动重试。
- [ ] 正确映射 `pending / sending / sent / ignored / expired / needs-review`：桌面逐条
      busy、防重复发送、`sent` 只写“API 已接受”、失败保留正文与原角标；移动端只读展示
      状态并仅拒绝；成功后等原 owner 同步与宿主 revision 再移除并减角标。
- [ ] 桌面详情抽屉实现焦点进入/返回、`Escape`/遮罩关闭；移动端复用
      `BotTaskDetailScreen` 的返回导航与滚动保持；固定底部动作栏在窄窗口/键盘弹出时不
      遮挡正文或输入区；打开来源不清除待处理项。

## 3. 通知账本与「通知/动态」

- [ ] 在 `kode-bridge` extension store 新增 `activity_notifications` 表、索引和旧
      `bot_notifications` 兼容迁移；实现 30 天/1000 条有界保留与来源撤回/过期。
- [ ] 实现通知写入幂等、逐条标读、全部标读、旧 `mark_notifications_read` 兼容和
      `activity.updated { revision, summary }` 绝对快照事件；旧 SSE 保留兼容窗口。
- [ ] 接入 `session_completed`、`watch_report`、`task_completed`、`task_center_sync`
      与未来 `extension` 通知；同 `subjectKey` 的待处理项与派生通知不重复计数。
- [ ] 实现「通知/动态」列表：未读点、来源标签、摘要、打开来源、逐条标读、全部标读、
      已读降强调、来源不可用时保留手动标读。

## 4. 可扩展性与可投递性

- [ ] 定义并实现通用 `ActivityNotice` v1 信封校验：`schemaVersion`、`kind`、
      `source`、`subjectKey`、`dedupeKey`、`severity`、`deepLink`、`expiresAt`、
      `systemNotification` 与有界 `payload`。
- [ ] 新增宿主投递能力（如 `activity.deliver`）和内部桥接 API，使未来扩展/内置 source
      可投递只读通知；不得新增独立侧栏入口或生产者自己的未读数字。
- [ ] 实现未知 `kind` 的通用通知卡降级、失效深链提示、来源撤回/过期、内容裁剪与
      HTML 转义；禁止原始脚本、凭据和大附件。
- [ ] 明确三条路径：外部原始任务走 Task Center、需决策事项走 `bot_tasks.needs_user`、
      只读动态走 `ActivityNotice`，不互相复制状态。

## 5. Task Center 交接

- [ ] 定义并实现 `ActivityCenter.IngestTaskCenterSyncNotice` 与
      `ActivityCenter.AcknowledgeTaskCenterNotice`。
- [ ] 校验 `TaskCenterSyncNotice` 的 `noticeId` / `dedupeKey` 幂等、同来源/项目批次
      合并、首次基线不提醒、`count` 不进入角标和 `highlights` 最多 5 条。
- [ ] 实现 Task Center「本轮新增」typed deep link 与打开状态；等待
      `TaskCenterNoticeAck` 后再标读并减计数；`(noticeId, ackId)` 幂等，迟到 ack 不重复减数。
- [ ] 仅 `systemNotification.eligible=true` 时请求一次系统通知，并遵守免打扰、用户
      偏好与 Provider 策略；不在首版实现 Task Center UI。

## 6. 移动端对齐与未读数同步

- [ ] 宿主经既有 `kode-relay` / `kode-sync-server` 提供 `activity_snapshot`、
      `activity_read`、`activity_ack` setup 通路，并在全局事件白名单转发
      `activity.updated { revision, summary }`；复用既有鉴权与重连补偿。
- [ ] 移动端新增宿主活动快照 provider，启用 activity capability 后以
      `summary.badgeCount` 替换 `botTasksPendingCountProvider` 的首页全局角标；共享记忆
      仍使用独立计数。
- [ ] 移动端新增「活动」入口与活动页，统一「需要你处理 / 通知/动态」两层、复用现有
      伙伴任务卡/详情动作和通知卡；完整伙伴任务板入口保留。
- [ ] 在桌面 ↔ 移动端之间同步标读、全部标读、ack 与动作后的角标/列表更新；实现离线
      幂等 read/ack 重试、重连 revision 对账与并发操作收敛。
- [ ] 旧移动端/旧宿主无 activity capability 时保留原 `bot_tasks` / `bot.board.updated`
      行为，不显示伪造的统一角标或双计。
- [ ] 产出移动端对齐设计稿（`activity-center-mobile-app.html` / `.png`），并补
      Flutter / relay / sync-server 定向测试；v1 不新增 APNs/FCM 手机推送。

## 7. 操作流畅性与交互质量

- [ ] 客户端缓存最近 `ActivitySnapshot`，再次打开先渲染缓存再后台对账；首次无缓存
      显示几何稳定骨架，不闪空态。
- [ ] 事件按 revision 去重并短去抖，事件流断开时降级低频刷新 + focus/重连刷新；
      不轮询全量外部任务列表。
- [ ] 每条待处理项/通知独立 busy，切换层、展开、滚动与未提交输入在刷新后保持；
      角标与任务状态只按宿主确认结果更新，失败可重试。
- [ ] 完成桌面/窄视口/移动端响应式、键盘焦点、无障碍名称与 `prefers-reduced-motion`
      验证，确保长标题、路径、步骤、草稿与按钮不溢出或互相遮挡。

## 8. 测试与验证

- [ ] 为去重、角标 0/1/99/100、共享记忆隔离、待处理清除、通知标读/全部标读与失败恢复
      补 DSH / Rust 单测。
- [ ] 为 `activity_notifications` 迁移、幂等写入、过期/撤回、`TaskCenterSyncNotice`/
      `TaskCenterNoticeAck`、旧 API 兼容与并发标读补 Rust 测试。
- [ ] 为 `ActivityNotice` 通用契约、未知 kind、扩展投递、失效深链与系统通知门控补测试。
- [ ] 为桌面企微回复草稿专用卡、详情上下文/截断、编辑保存、发送中防重、API 接受文案、
      失败保留正文、`expired`/`needs-review` 禁发与角标更新补定向测试；在桌面抽屉验证
      焦点/键盘/窄视口和状态切换。
- [ ] 为移动端复用 `BotTasksScreen` / `BotTaskDetailScreen` 的 `_TaskCard`、
      `outboundDesktopOnlyHint`、10 行背景折叠展开、建议输入、仅拒绝动作与不出现编辑/
      发送按钮补 Flutter/视觉回归测试；验证自动回复草稿不显示重复的「待发送消息」、
      `outbound` 草稿保留该区段，以及 `wecom_reply_draft` 共享能力门控不回归普通 plan
      与 `outbound`。
- [ ] 为桌面 ↔ 移动端未读数同步、revision 去重、离线重试、并发标读与旧端回退补
      Relay / Sync Server / Flutter 测试。
- [ ] 运行 `cargo test -- --test-threads=1`、`pnpm check`、DSH 定向测试与 Flutter 测试；
      在真实桌面与移动端验证活动入口、角标、审批、草稿、通知与深链回执。
