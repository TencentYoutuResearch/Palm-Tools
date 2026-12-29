# Tasks

> Apply note (2026-12-28): 用户确认 v2 设计稿，并要求「同步 upstream/main 最新，
> 开始 spec first 落地」。本轮先更新 SpecOps 到 v2，再实现 `kode/integrations/dsh`
> 与 `dsh-plugin-wecom-chat` 插件侧；不修改移动端/TUI，不 push、不 merge。
>
> Closure note (2026-12-28): 用户确认完成闭环验证（含 Mobile 模拟器）后提交 Kode PR；
> 插件侧改动已直接合入 `dsh-plugin-wecom-chat` `origin/main`（`c452de1`、`b3d5800`）。
> Kode 分支已合入最新 `upstream/main`（`062345d7`），移动端/TUI 源码保持未改。

## 0. 基线、设计与 Spec

- [x] 保存当前 v2 设计稿改动并提交（`95e1baf8 docs(activity-center): add confirmed v2 design draft`）。
- [x] `git fetch upstream` 并将 `kode/desktop-activity-center-main` rebase 到最新
      `upstream/main` `a86d6c98`（已含 steer 修复 #355）；未动主 checkout 其他脏改动。
- [x] 按已确认 v2 更新 `proposal.md`、`spec.md`、`design.md` 与本任务清单：
  - 顶部仅「待你处理 N / 已处理」，无「全部」/状态 chips；
  - 阻塞项置顶（警示色条/胶囊、只导航、不弹抽屉、不复制执行器、计入角标）；
  - `bot_tasks.status=needs_user` 异步伙伴任务（watch_run 暂不纳入）；
  - 版本化插件 ActivityItem 扩展点 + `dsh-wecom-chat` provider；删除 Kode 侧 WeCom 硬编码；
  - 已处理只读回查（24h/50 + 加载更多），不建第二真相源、不计角标、无撤销；
  - P1/P2 可靠性项纳入 spec。
- [x] 设计基线：`docs/design/activity-center/final/desktop-activity-v2.html/.png`、
      `desktop-activity-v2-processed.png`、`desktop-activity-v2-drawer.png`、
      `desktop-activity-v2-task-drawer.png`、插件状态/窄屏验证图及 `final/README.md`。
- [x] 实现后对照 v2 spec 复核 SpecOps 文档与实现一致；标注被取代/不再适用的 v1 条目。

## 1. 宿主 ActivityItem 扩展点与活动 API

- [x] 新增 `kode/integrations/dsh/src/activity-registry.js`：
  - 稳定 `contractVersion = 1` 的 `kodeActivity` 服务：`registerProvider` /
    `notify` / `list` / `listProcessed` / `act`；幂等 dispose、重复 id 替换语义；
  - Provider 校验、5s/15s 超时、异常隔离、未知 contractVersion 安全忽略与日志抑制；
  - ActivityItem / ProcessedItem / 内容块 / 状态 / 动作 / 抽屉 sections 归一化与上限裁剪；
  - 未知字段忽略、未知块降级为文本/跳过、重复 entityKey 去重；
  - 稳定 action 请求与响应规范，供 Kode->插件 handler 调用。
- [x] `host.js` 提前 `ctx.provide('kodeActivity', registry.service)`；活动失效/插件
      notify 接入 `activityChanged` 广播；activity API 注入 registry 与 processed getter。
- [x] `activity-api.js` v2：
  - 仅聚合阻塞会话项 + `bot_tasks.status=needs_user` + 插件 pending 项；移除
    `watch_run` 聚合与 WeCom 专用 `payload.wecom_chat` / `wecom_reply_draft` /
    `wecom_outbound_draft` 分支；
  - 阻塞项置顶、其余按 updatedAt 稳定排序；稳定 pending/plugin/task 时间戳（不抖动）；
  - 接入 registry.list：应用有效插件项 `supersedes` 隐藏对应内建项；provider 失败时
    内建 bot task 兜底继续可见；memo revision 包含插件内容/状态变化；
  - 移除测试/生产中对 WeCom 专用字段的引用；
  - 新增 `plugin_action` 宿主动作：校验 owner，调用 registry.act，返回最新快照/错误；
    成功或失败都刷新活动快照且不乐观减角标。
- [x] `activity-api.js` 已处理只读投影：
  - 读取主任务板最近 24h 关闭的 `bot_tasks`（done/cancelled）并映射结果标签；
  - 合并当前 host 最近解除的会话阻塞只读记录（有界，不建第二真相源）；
  - 合并插件 provider 可选 `listProcessed` 并用 `supersedes` 去重；
  - 排序 resolvedAt desc，24h/50 上限；新增 `processed` 分页动作（offset/limit +
    hasMore）；不接受撤销动作、不影响角标。
- [x] `session-notifications.js` / `packages/transport/notifications.js`：
  - `user-questions/request` 的 `intent.kind === 'plan-review'` 正确分类为
    `plan-review`（同时兼容 `plan-review/request`）；补 `sessionNoticeSubtitle`；
  - pending 事件带稳定 `createdAt/updatedAt`（请求开始时确定），并附带可选活动摘要；
  - pending 新增/解除触发 `onPendingChange`，驱动宿主/客户端实时刷新；
  - 捕获 `next()` 结果，维护最近解除只读 ring（24h/50），映射已批准/已拒绝/已回答/
    已忽略；暴露 `activityProcessed` 给活动 API；不持久化、不驱动 pending；
  - 客户端 notifications 服务支持 `plan-review` 与 `onPendingChanged`（或等价事件），
    供活动中心即时刷新；
  - 刷新在途补刷、pending 时间戳稳定、provider phase 从快照同步纳入测试。

## 2. 桌面端活动中心 UI v2

- [x] `activity-center.js` 重构：
  - 顶部只保留「待你处理 N / 已处理」两个 tab；无「全部」/状态 chips；已处理视图
    懒加载/分页「加载更多」与空态/骨架/错误态；
  - 待你处理分组：阻塞项置顶（`kode-activity-section is-blocking` + 卡片警示色条 +
    「阻塞当前会话」胶囊 + 仅「去会话处理」；整卡与按钮跳来源会话，不弹抽屉）；
  - 异步任务卡统一共享记忆卡片壳：source/kind/异步/时间胶囊、标题、正文、支持/背景、
    tags、右下角动作；整卡打开 600px 抽屉；卡内动作复用 `taskAct` 且不冒泡；
  - 步骤抽屉：最多 12 步并展示「另有 N 步未显示」，其他上下文/outbound 不截断；
  - 插件卡片/抽屉通用渲染器：
    - 状态从最新 item 快照同步；统一卡片壳/抽屉壳/内容块/状态胶囊/动作位/sections；
    - 渲染 text/field/context/steps/draft/notice；未知块安全降级；
    - 支持主/次/危险/ghost 按钮、两段确认、disabled/disabledReason、busy、错误；
    - 可编辑草稿块 + 保存草稿按钮；每 item 独立草稿/dirty/epoch，串行保存、忽略陈旧
      响应、未保存输入不被快照覆盖；
    - 动作失败/发送失败保留草稿并刷新权威快照；整个流程不引用 WeCom 专用接口/字段；
  - 已处理视图：只读列表、结果胶囊、时间、「回到原会话」（无会话时禁用说明）、
    不分页重复、无撤销；说明审批反悔回原会话/已发送不可撤回；
  - 客户端刷新：在途补刷、事件去抖、pending 事件即时刷新、focus/visibility/reconnect
    补刷；独立 item busy、错误内联、刷新保持滚动/输入。
- [x] `activity-center-styles.js` v2：
  - 顶部 tabs、分组标题（阻塞警示带）、阻塞卡片警示色条/胶囊、插件卡片/状态胶囊、
    抽屉 banner/sections/draft/notice、已处理列表/结果胶囊/加载更多；
  - 保留两列网格、同行顶部对齐、12px 间距/圆角、3px 色条、28px 按钮、窄屏单列；
  - 删除 `.kode-activity-wecom-*` 专用样式与引用；补 focus-visible/aria 相关样式。
- [x] 删除 Kode 侧活动中心 WeCom 硬编码：`payload.wecom_chat`、`wecom_reply_draft`、
      `wecom_outbound_draft`、`WECOM_CHAT_API`、`WECOM_AUTO_API`、`wecomOwnerCall`、
      `ActivityWeComDraftCard`、`ActivityWeComDraftDetail` 及对应分支/文案/CSS；
      新文案进入 `messages.json` 并补 8 语言翻译。
- [x] 旧 `KanbanCard` activityMeta 特殊 WeCom/run 渲染不再被活动中心使用；不影响伙伴看板
      其他用法。

## 3. dsh-wecom-chat 插件侧

- [x] 在独立 worktree/分支（基于插件仓最新 `origin/main`）实现：
  - 新增 `activity-provider.js`（或等价模块）：contractVersion 1 provider，
    `id`/`version`/`list`/`listProcessed`/`act`；
  - `list` 投影 pending / sending / needs-review 草稿为 ActivityItem：
    标题即问题、`card.meta` 目标群、单一回复草稿（草稿即建议回复），仅异常态追加状态
    说明；状态待确认 / 发送中 / needs-review；动作发送到群 / 暂不处理 / 编辑；
    `supersedes` 对应 bot task；
  - `listProcessed` 投影 sent/ignored/expired 草稿为只读已处理项（结果标签/时间/会话）；
  - `act` 支持 edit / send / ignore，复用 autoManager 校验与防重复，失败返回结构化错误，
    成功后 `syncDraftTask` 与 `kodeActivity.notify`；
  - `ctx.inject(['kodeActivity'], ...)` 注册 provider；旧 Kode 无该服务时仍保留通用
    bot task 兜底；
  - 插件测试覆盖 list/listProcessed/act、三种状态、失败/禁用、supersedes、无
    kodeActivity 兼容；更新 `package.json` files 与 README/必要文档。
- [x] Kode 侧不直接调用插件 `unread-auto` 路径；保留插件自身 WeCom 聊天 UI 的既有功能。

## 4. 测试与隔离验证

- [x] DSH 单测：
  - `activity-registry.test.js`：版本/异常/超时/未知类型/未知版本/裁剪/去重/supersedes/
    action 校验；
  - `activity-api.test.js`：阻塞项置顶、无 watch_run、bot_tasks 通用渲染、插件项/supersedes/
    fallback、稳定时间戳、plugin_action、已处理窗口/分页/标签/无撤销/不计角标、WeCom
    硬编码移除；
  - `session-notifications.test.js`：plan-review 分类、稳定时间戳、pending 实时回调、
    recent resolved 结果映射、refreshed/in-flight 等；
  - `client-presentation.test.js`：两个 tab、阻塞项只导航/不弹抽屉、异步卡+抽屉、
    步骤 12 溢出提示、插件卡片/抽屉渲染、status 快照同步、草稿保存竞态、发送失败回退、
    已处理列表/加载更多、空态/骨架、窄屏 CSS 几何；
  - 清理/替换 v1 WeCom 专用测试断言。
- [x] 运行 `npm test`（DSH 全量）、`build:client`、`build:kode-extension`、`i18n:check`、
      `git diff --check`；插件仓库运行 `npm test` 与必要 `npm pack --dry-run`。
- [x] 隔离 Kode.app 重启实测并截图：
  - 待你处理：阻塞项置顶（警示色条/胶囊/仅去会话处理）+ 异步伙伴任务 + 插件自定义
    活动项；
  - 插件抽屉（待确认/needs-review）、编辑保存、发送成功与失败回退；
  - 已处理视图（24h/50 + 加载更多、结果标签/时间/回到原会话、无撤销）；
  - 空态、窄屏单列；确认无截断/重叠。
- [x] `rg` 证明 Kode 侧活动中心已无 WeCom 专用硬编码；确认移动端/TUI 无改动。
- [x] `git diff` 复核、提交本地 commit；不 push、不 merge。
- [x] 更新 `task-870d08d95c874d53b81f39f0f4585899` 并向父会话汇报。

## 5. 验证记录

- DSH 全量：`npm test` 2102 通过 / 0 失败 / 45 skipped；`build:client`、
  `build:kode-extension`、`i18n:check`（3130 行、8 语言）、`git diff --check` 通过。
- 插件：新增 `activity-provider` 与 host 集成测试全部通过；`npm pack --dry-run` 通过。
  插件全量 `npm test` 为 295/303，余下 8 项在未修改的 `main`（`17e5c39`）上同样失败
  （media 404、unread-auto 计数、5 个 partner auto 超时、draft summary 断言），非本轮引入。
- 隔离 Kode.app：使用独立 temp userData / DSH_HOME / workbench 与 DSH 端口（不影响线上
  Kode）；CDP 实测通过 5 项待处理、2 个阻塞项、通用插件卡/抽屉、草稿保存、needs-review 快照同步、
  发送到已处理、阻塞项回源会话、空态、窄屏单列；DOM 断言无横向溢出、无卡片重叠、同行顶部
  对齐、按钮 28px、文字无裁切。截图位于
  `.agent/activity-center-v2-verification/`。
- Mobile 隔离进程：在 `/tmp` 复制 `apps/mobile`（不改仓库 mobile 源码），改独立
  applicationId `dev.kode.kode_mobile.isolated` 构建 debug APK，装到本地 Android 模拟器
  `emulator-5554`，通过 `adb reverse tcp:18789 -> 隔离 Kode workbench` 直连配对；真实
  Flutter App 的 Bot tasks 列表与详情均正常显示 WeCom 草稿任务（问题、回复、目标群、
  Reject/Approve、背景折叠），无截断/溢出。实测移动端拒绝后桌面活动角标从 6 降为 5，
  桌面端拒绝任务后移动端通过 `bot.board.updated` 实时刷新。截图：
  `.agent/activity-center-v2-verification/09-mobile-tasks.png`、
  `10-mobile-wecom-detail.png`、`11-mobile-after-desktop-sync.png`。
  相关 Flutter 测试 `bot_tasks_board_ui_test` / `bot_tasks_screen_test` /
  `bot_tasks_api_test` / `bot_main_session_kind_test` 23/23 通过。
- 插件侧已推送 `origin/main`（`b3d5800`）；全量测试 `295/303`，8 项失败与 `17e5c39`
  基线一致。Kode 合入最新 `upstream/main` 后全量 `npm test` 2139 通过 / 0 失败 / 45 skipped，
  `i18n:check` 3241 行 8 语言通过。
