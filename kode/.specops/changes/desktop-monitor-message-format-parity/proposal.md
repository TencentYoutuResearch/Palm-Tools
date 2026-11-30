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

# 对齐桌面 Monitor 与移动端的会话格式化展示

> 用户原始请求(逐字引用):
> "桌面版monitor另一个worker时，会话内容没有完美格式化， 应该无法对齐worker里的CLI输出，毕竟同步的内容是精简过的。 但是呢，最起码要对齐mobile的格式化展示吧"

## Motivation

桌面版在 Monitor 另一个 Worker 时会话打开在 `DeviceSession.svelte`，它消费
`device_timeline.ts` 的 `buildTimeline`，把语义事件平铺渲染为四类原始条目：
`message`(原文 `pre-wrap`，无 Markdown、无代码高亮、无复制、无时间戳)、
`tool_use`(裸 `<details>` + `input_summary` + `output_preview`)、
`ask_user_question`、`plan_proposed`(裸 `plan_md`)。

移动端 `apps/mobile` 对同一份语义事件已经有一套完整的格式化契约
(`transcript_turns.dart` / `transcript_widgets.dart` / `message_markdown.dart` /
`session_relay_cards.dart`)：

- 按 turn 分组，已结束 turn 的中间工作折叠为 "Completed in … · N tool calls ·
  M messages"，运行中 turn 显示 "Working for …" 计时行；
- 连续工具调用合并为活动分组，按 `toolActivity` 归类并配图标，标题来自
  `processTitle`(按次数排序的活动)；单工具输出走 `OutputBlock`(等宽字体、
  24 行折叠、复制按钮)，任务步骤走 `TaskStepRow`(状态图标 + 完成划线)；
- 消息经 `normalizeMessageMarkdown` 做显示级规范化(把 Codex 传输哨兵
  `>>>> APPROVAL REQUEST START` 之类改写为粗体标记)后走 `MarkdownBody`，并带
  时间戳、turn 耗时、复制按钮；
- `relay` / `relay_tool` 卡片具备长内容展开、时间戳、送达状态枚举、
  created session 列表与回声抑制(`isRelayEcho`)；
- 问题、计划、跨会话卡片永不折叠，保持可交互。

同步到桌面的内容是精简后的语义事件(`remote-protocol.md`)，确实无法还原
Worker 的 CLI/PTY 原始 ANSI 输出，但把桌面 Monitor 提升到移动端的格式化
层级是当前合理的最低目标。这也符合 `device_timeline.ts` 顶部注释自述的
"mirroring the mobile cards" 意图，只是目前实现远未对齐。

## Scope

仅改 `apps/gui`，不动同步/服务端语义：

1. 在 `apps/gui/src/lib` 新增纯函数渲染模型 `device_transcript.ts`，移植
   mobile `buildTranscript` 的 turn 分组/折叠语义、`toolActivity`、
   `processTitle`、`formatDuration`、`turnFoldTitle`，并保留
   `device_timeline.ts` 现有 `buildTimeline` 对语义事件的折叠/去重结果作为输入。
2. 新增显示级 Markdown 规范化函数(移植 `normalizeMessageMarkdown`)，复用
   GUI 既有的 `marked` + `highlight.js` + `DOMPurify` 管线渲染消息与计划。
3. 新增 `ToolOutputBlock` / `TaskStepRow` 等价组件，工具输出统一走等宽、
   折叠、复制路径；工具卡片按活动分类展示图标与状态。
4. 对齐 `relay` / `relay_tool` 卡片：长内容展开、时间戳、送达状态枚举、
   created session 列表、回声抑制。
5. `DeviceSession.svelte` 改为消费新 transcript 模型，消息/工具/问题/计划/
   跨会话各分支对齐 mobile 的信息层级；问题(含 ACP 选项问答)与计划保持可交互、
   不被折叠。

## Acceptance criteria

- 同一 Worker 会话，桌面 Monitor 与 mobile 渲染同一组语义事件类型
  (`message` / `tool_use` / `ask_user_question` / `plan_proposed` /
  `relay` / `relay_tool` / `task_create` / `task_update`)时，信息层级一致：
  已结束 turn 折叠、运行中 turn 计时、工具按活动分组、问题/计划/跨会话卡片
  不折叠。
- assistant / user 消息经 Markdown 渲染，且先过
  `normalizeMessageMarkdown`(Codex 传输哨兵改写)；代码块有语法高亮与复制。
- 连续工具调用折叠为活动分组，标题按 mobile `processTitle` 语义；运行中显示
  活动标签 + `input_summary`；输出块等宽字体、超过 24 行折叠、可复制。
- 已结束 turn 折叠行文案与 mobile 等价("Completed in … · N tool calls ·
  M messages")，运行中显示 "Working for …" 且随时间刷新。
- `relay` / `relay_tool` 卡片具备长内容展开、时间戳、送达状态、created
  session 列表；纯回声消息隐藏。
- `ask_user_question`(含 `request_id` / `option_id` 的 ACP 选项问答)与
  `plan_proposed` 的现有回答/接受/拒绝交互不回归。
- 不改变 sync payload 或 Worker 同步语义；纯函数单测(沿用
  `node --experimental-strip-types --test` 模式)覆盖 fold、活动分类、标题、
  Markdown 规范化、relay 送达标签。

## Out of scope

- 还原 Worker 的 CLI/PTY 原始 ANSI/终端输出或屏幕快照。
- 修改 `remote-protocol.md` 语义事件定义、sync server / bridge 协议或同步负载。
- 移动端样式/布局重构；只对齐信息层级与格式化，不追求像素级一致。
- 桌面主聊天(本地 `Terminal`)的渲染改造。
- ACP JSON-schema 表单(`source: acp_form`)的完整字段/自定义输入渲染；
  桌面现有 ACP 选项问答能力保持不变即可。
- 新增跨端共享渲染库；本变更先落在 `apps/gui`，避免一次改动牵动
  mobile / bridge。

## Constitution conflicts

无。逐条核对 `.specops/constitution.md`：

- 不涉及 PTY child lifecycle，不改 `wait/kill` 句柄。
- 不改 backend default args。
- 不创建 SpecOps Run / 不改变 Run 隔离模型。
- "GUI terminal rendering is independent from SpecOps console rendering"
  原则不受影响：本变更只改桌面 Monitor 的语义事件展示，不触碰本地终端或
  SpecOps console 渲染。
