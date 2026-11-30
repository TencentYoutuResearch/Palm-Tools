# Tasks

- [x] 新增 `apps/gui/src/lib/device_transcript.ts`：移植 mobile `buildTranscript` 的 turn 分组/折叠、`toolActivity`、`processTitle`、`formatDuration`、`turnFoldTitle` 纯函数
- [x] 新增 `apps/gui/src/lib/device_message_markdown.ts`：移植 `normalizeMessageMarkdown` 显示级规范化，并复用 `marked`/`highlight.js`/`DOMPurify` 渲染消息与计划文本
- [x] 新增 `ToolOutputBlock.svelte`(等宽、超过 24 行折叠、复制按钮)，工具输出统一改走该组件
- [x] 在 `DeviceSession.svelte` 对齐 `relay`/`relay_tool` 卡片：长内容展开、时间戳、送达状态枚举、created session 列表、`isRelayEcho` 回声隐藏
- [x] 将 `DeviceSession.svelte` 改为消费 `device_transcript.ts` 的 entry 树，消息/工具/问题/计划/跨会话分支对齐 mobile 信息层级
- [x] 保证 `ask_user_question`(含 `request_id`/`option_id` 的 ACP 选项问答)与 `plan_proposed` 的现有交互不被 turn 折叠吞掉
- [x] 新增 `apps/gui/tests/device_transcript.test.ts`，覆盖 fold 分组、活动分类、标题、时长格式化、Markdown 规范化、relay 送达标签与回声抑制
- [x] 在 `apps/gui/package.json` 扩展 `test:devices` 以包含新单测；在 `specops.toml` 增加 `[verify.typescript]`(命令 `pnpm check`, `cwd = "apps/gui"`)，并将 proposal `verifies` 更新为 `[typescript]`
- [x] 运行 `pnpm check`(含新单测)与 `pnpm build`，并用临时 Vite 预览 + 模拟语义事件完成桌面渲染冒烟(折叠/展开、Markdown、工具输出、relay、问题/计划)
- [x] 真实 Worker 同会话对照：以调试版 kode 连同一 sync server、Monitor 当前 kode 会话验证桌面端格式化；mobile 侧按源码契约对照
