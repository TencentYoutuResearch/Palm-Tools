# 移动端 Steer 链路设计

## 现状与约束

- Mobile Kode 的 `sendInputText` 只向 `/api/v1/sessions/:id/input` 发送 `text`。
- `kode-sync-server`、`kode-relay` 把命令原样转发给桌面 Worker；远端 DSH
  `runtime-bridge` 的 `prompt()` 固定使用 `mode: 'queue'`。
- DSH 已支持 `SessionController.prompt(mode: 'queue' | 'steer')`，并由
  `NativeAgentDriver` / `AgentRuntimeAdapter` 判断 Agent 能力和运行状态。
- 项目已有“繁忙时的发送行为”设置 `ui-conversation.busyEnter`，不应再新增
  一个语义重复的全局开关。

## 决策 1：复用现有 `/input` 与 `kind: "input"`

不增加新的 `/steer` 路由或 command kind。`POST /api/v1/sessions/:id/input`
增加可选字段：

```json
{"text": "...", "mode": "steer"}
```

- `mode` 仅允许 `queue` / `steer`；省略时保持旧 payload 形状。
- 非法值在 sync-server、relay 和 bridge 入口返回 `400`，不进入命令队列。
- 继续复用现有幂等键、`command_id`、迁移冲突重试与
  `dispatched → accepted → executed` 回执链路。
- `kode-bridge` 直接 `/input` 的 Runtime 分支同样携带可选 `mode`；Local/PTY
  分支不解释该字段。

共享的 `InputMode` 解析放在 `crates/kode-relay-protocol`，让
`kode-sync-server`、`kode-relay` 和 `kode-bridge` 使用同一组值与错误语义。

## 决策 2：复用现有 `ui-conversation.busyEnter` 作为默认

DSH `runtime-bridge` 作为 Host 侧权威：

- 显式 `payload.mode` 优先。
- 未传 `mode` 时，通过 `settings.describe()` 读取
  `namespace = "ui-conversation"` 的 `value.busyEnter`；读不到时按 `queue`。
- 缓存读取结果，监听 `settings/document-updated`，仅在 `ui-conversation`
  变化时失效并触发发布刷新，避免每个 session 发布都扫描设置。
- 不在 Mobile 新增独立全局设置，也不把桌面 `busyEnter` 改成服务端命令策略。

## 决策 3：DSH 侧安全门控与回退

只有同时满足以下条件才真正走 `steer`：

1. 会话对应的 live Agent 存在且 `status === 'running'`；
2. `AgentRuntimeAdapter.supportsSteering(agent)`（或会话级能力查询）为真。

否则把同一文本按 `queue` 提交，不丢弃消息、不让发送失败。显式
`mode: "queue"` 可覆盖 `busyEnter: steer`；显式 `mode: "steer"` 可在
`busyEnter: queue` 时用于临时纠偏。

以下路径固定 `queue`：

- `watch` / `subtask` / `system` 类型的 Kode 报告；
- `bot_report`；
- `only_if_blank` 恢复路径。

## 决策 4：Additive session 能力字段

DSH `runtime-bridge` 的 session DTO 增加两个可选字段：

- `steering_available`：当前会话 Agent/运行配置是否支持 steering；
- `busy_send_mode`：Host 当前解析出的默认繁忙发送模式。

Mobile `SessionDto` 解析时提供安全默认值（`false` / `queue`），并纳入快照相等
比较，确保后台发布或设置变化能刷新前端。旧 host 不返回这两个字段时，Mobile
行为与现有 queue 逻辑兼容。

## 决策 5：Mobile 局部覆盖与重试保持

- 仅当会话 `status == 'busy'` 且 `steering_available == true` 时，在展开态
  composer 控制栏显示紧凑的 `Queue / Steer` 切换；收起态不增加控件。
- 默认值跟随 `busy_send_mode`；用户选择作为当前会话屏幕的 override 保存，
  不落新的全局配置。
- 未覆盖时请求不传 `mode`，让桌面在执行时按最新 `busyEnter` 决定；显式覆盖时
  才发送 `mode`。
- `QueuedSessionMessage` 保存 `mode`，失败重试沿用同一个 mode，避免用户选择在
  网络/迁移重试时漂移。

## 影响范围

计划触及：

- `crates/kode-relay-protocol/src/lib.rs`（共享输入模式解析）；
- `crates/kode-sync-server/src/lib.rs`、`crates/kode-relay/src/mobile.rs`
  （接收并校验可选 `mode`）；
- `crates/kode-bridge/src/hosted_sessions.rs` / `lib.rs`
  （直接 bridge runtime 路由透传）；
- `integrations/dsh/src/runtime-bridge.js`、`agent-runtime.js`
  （Host 默认读取、能力判断、DTO 字段）；
- `apps/mobile/lib/src/{api,protocol,state,ui}`（DTO 解析、composer 控制、重试）；
- 协议文档 `cloud-sync-protocol.md`、`remote-protocol.md` 和定向测试。

明确不改：

- 不新增 `/steer` 路由、command kind、WebSocket frame 或 L1/L2 schema 字段；
- 不改 DSH/desktop 设置 UI、`SteeringControls` 或 `busyEnter` / Cmd+Enter 行为；
- 不改 peer/relay messaging 的 `interrupt` 默认值、bot report 策略、WeCom/TAPD、
  worktree、session lifecycle、归档或鉴权模型；
- 不为 PTY/headless/GUI runtime 新增 steering 能力。

## 兼容性与回退

- 旧 Mobile 省略 `mode`：新 DSH 按现有 `ui-conversation.busyEnter` 处理；
  默认 `queue` 时行为不变。
- 旧 Desktop 不认识 `mode`：按现有 input payload 处理并排队，不丢消息。
- 新 Mobile 连接旧 Desktop：DTO 缺少新字段，按 `false` / `queue` 处理，不显示
  不可用的控件。
- 回退仅需移除 additive 字段与可选 `mode` 处理，不涉及数据迁移或存储格式变化。

## Verification

- Rust：`cargo test -p kode-relay-protocol`、`cargo test -p kode-relay`、
  `cargo test -p kode-sync-server`；
  `env -u KODE_GUI_RUNTIME cargo test -p kode-bridge --lib hosted_input_payload_carries_the_optional_delivery_mode -- --test-threads=1`。
- DSH Node：`cd integrations/dsh && npm test`，重点覆盖
  `runtime-bridge.test.js` 中默认/覆盖/回退/通知路径。
- Flutter：`cd apps/mobile && flutter test test/protocol_test.dart
  test/session_setup_api_test.dart test/session_message_queue_test.dart
  test/speech_dictation_test.dart`。
- 额外确认：peer messaging 默认 interrupt、desktop `busyEnter` 与 Cmd+Enter、
  WeCom/TAPD、session lifecycle 无行为变化。

## Verification evidence

基于 `upstream/main@2c69e3a7` 的隔离分支：

- Rust：`kode-relay-protocol`、`kode-relay`、`kode-sync-server` 全量测试通过；
  `kode-bridge` 新增 payload 用例及受影响输入用例通过。
- DSH Node：`npm test` 全量 1818 passed、0 failed；隔离 DSH Host 集成验证
  覆盖显式 `mode=steer`、省略 `mode` 跟随 `ui-conversation.busyEnter=steer`、
  显式 `mode=queue` 覆盖，以及 fixture 原生 `turn/steer` RPC 计数为 2。
- Flutter：相关 58 个测试通过，覆盖 DTO 解析、composer 覆盖、重试保留
  `mode`、消息队列状态与语音输入。
- 说明：`kode-bridge` 全量套件在当前 Kode shell 继承的
  `KODE_GUI_RUNTIME=1` 下会触发真实 Host 租约冲突；去掉该变量后受影响用例
  通过。`flutter analyze` 仅剩既有 `synced_image.dart` unnecessary_import。
