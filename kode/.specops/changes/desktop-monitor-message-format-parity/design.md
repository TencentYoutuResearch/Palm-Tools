---
schema_version: 2
id: desktop-monitor-message-format-parity
kind: bug
document_class: work_item
work_type: bugfix
title: 对齐桌面 Monitor 与移动端的会话格式化展示
status: completed
verifies:
  - typescript
paths:
  - apps/gui/src/lib/DeviceSession.svelte
  - apps/gui/src/lib/Icon.svelte
  - apps/gui/src/lib/device_timeline.ts
  - apps/gui/src/lib/device_transcript.ts
  - apps/gui/src/lib/device_message_markdown.ts
  - apps/gui/src/lib/ToolOutputBlock.svelte
  - apps/gui/tests
  - apps/gui/package.json
  - packages/kode-i18n/locales/en.json
  - packages/kode-i18n/locales/zh-CN.json
  - specops.toml
---

# 技术设计：桌面 Monitor 对齐移动端格式化

## 现状与差距

桌面 `DeviceSession.svelte` 目前对 `buildTimeline(events)` 的四种
`TimelineItem` 平铺渲染；移动端 `session_detail_screen.dart` 先构造
`TurnInput`，再经 `buildTranscript` 产出 `TranscriptEntry` 树并递归渲染。
两者的关键差距：

| 维度 | 桌面现状 | 移动端目标 |
|---|---|---|
| turn 折叠 | 无，全部平铺 | 已结束 turn 折为 "Completed in …"，运行中 "Working for …" |
| 工具分组 | 每个 `tool_use` 一个 `<details>` | 连续工具合并，标题按活动分类 `processTitle` |
| 工具分类/图标 | 无 | `toolActivity` + `activityIcon` |
| 工具输出 | 裸 `<pre>` 全部展开 | `OutputBlock` 等宽、24 行折叠、复制 |
| 任务步骤 | 不展示 `task_create`/`task_update` | `TaskStepRow` 状态图标 + 完成划线 |
| 消息 Markdown | 原文 `pre-wrap` | `normalizeMessageMarkdown` + `MarkdownBody` + 复制/时间戳 |
| relay 卡片 | 基本卡片，无展开/时间戳/回声抑制 | `RelayMessageCard` / `SessionToolCard` 完整形态 |

## 目标渲染模型

保留 `device_timeline.ts` 的 `buildTimeline` 作为第一层(语义事件 → 去重后的
事件条目)，新增纯函数层 `device_transcript.ts` 作为第二层(条目 → 可渲染
entry 树)，与 mobile 的 `transcript_turns.dart` 对齐：

- `buildTranscript(items, { running })`：按 user message 分 turn；运行中 turn
  产出 `RunningEntry`，已结束 turn 把中间工具/任务/assistant 消息折进
  `TurnFoldEntry`，最终回复单独保留并带 `turnDurationMs`。
- 连续 plain tool / task 合并为 `ToolGroupEntry`，`toolActivity` /
  `processTitle` / `formatDuration` / `turnFoldTitle` 均为纯函数，便于单测。
- 问题、计划、relay 卡片、系统消息永不折叠。

## 关键技术决策

1. **分层而不重写**：`device_timeline.ts` 保持现有折叠/去重责任不变；
   `device_transcript.ts` 只在其输出之上做展示分组。这样不触碰同步轮询与
   事件去重逻辑，回归面最小。
2. **Markdown 复用 GUI 既有管线**：`workspace_markdown.ts` 已引入
   `marked` + `highlight.js` + `DOMPurify`。新增一个面向会话消息的轻量入口
   (如 `renderDeviceMessageMarkdown`)，先做 `normalizeMessageMarkdown`
   显示级规范化，再走与 workspace 相同的 sanitize 约束。**规范化只作用于
   显示文本，不修改源事件 `payload.text`**，与 mobile 的
   `message_markdown.dart` 语义一致。
3. **工具输出块**：新增 `ToolOutputBlock.svelte`(等宽、`>24` 行折叠、复制)，
   `tool_use` 分支统一改走它，取代裸 `<pre>`。
4. **relay 卡片补齐**：在现有 `DeviceSession.svelte` 的 relay/relay_tool 分支
   上补齐长内容展开(阈值对齐 mobile 的 180 字符/3 行)、时间戳、送达状态
   枚举(queued/received/delivering/accepted/uncertain/rejected/expired)、
   created session 列表，并移植 `isRelayEcho` 隐藏纯回声消息。
5. **交互保持**：`ask_user_question`(含 `request_id` / `option_id` 的 ACP
   选项问答)与 `plan_proposed` 的命令流(`answer` / `plan_response`)不动；
   仅调整其展示为与 mobile 一致的层级，且不被 turn 折叠吞掉。ACP
   JSON-schema 表单不在本变更范围。
6. **不引入新运行时依赖**：`marked` / `highlight.js` / `DOMPurify` 已在
   `apps/gui` 依赖中。

## 风险与权衡

- **字段缺失降级**：语义事件可能缺 `timestamp_ms` / `outbound_id` /
  `input_summary`。缺字段时退回现有文本展示，不阻塞渲染。
- **轮询重放抖动**：每 2s 整窗重取，entry key 必须稳定
  (`type-id` 与 mobile 一致的 key 规则)，折叠/展开状态按 key 记忆，
  避免每次轮询重置。
- **非像素级一致**：桌面与 mobile 字体、间距、主题不同，只对齐信息层级与
  文案语义，不复制移动端尺寸。
- **范围收窄**：先落在 `apps/gui`，不建跨端共享渲染库，避免把 mobile /
  bridge 一起拉进变更。

## 验证策略

- 纯函数单测沿用 `node --experimental-strip-types --test`，新增
  `tests/device_transcript.test.ts` 覆盖 fold 分组、`toolActivity`、
  `processTitle`、`formatDuration`、`normalizeMessageMarkdown`、relay 送达
  标签与回声抑制。
- 在 `apps/gui/package.json` 增加 `test:device-transcript` 并挂入 `check`；
  同时在 `specops.toml` 增加 `[verify.typescript]`(命令
  `["pnpm", "check"]`, `cwd = "apps/gui"`)，并把本 proposal 的
  `verifies` 更新为 `[typescript]`。
- 手工对照：同一 Worker 会话分别在桌面 Monitor 与 mobile 打开，核对 turn
  折叠、工具分组、代码块、relay 卡片与问题/计划交互。
