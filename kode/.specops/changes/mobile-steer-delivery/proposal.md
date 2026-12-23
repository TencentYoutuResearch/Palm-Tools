---
schema_version: 2
id: mobile-steer-delivery
kind: feature
document_class: work_item
work_type: feature
title: 移动端消息投递支持中途纠偏（Steer）
status: in_progress
verifies:
  - rust
paths:
  - apps/mobile/lib/src
  - apps/mobile/test
  - crates/kode-relay-protocol/src
  - crates/kode-relay/src
  - crates/kode-sync-server/src
  - crates/kode-bridge/src
  - integrations/dsh/src
  - integrations/dsh/test
  - .specops/specs/cloud-sync-protocol.md
  - .specops/specs/remote-protocol.md
---

# 移动端消息投递支持中途纠偏（Steer）

## Motivation

Mobile Kode 当前只能通过 `POST /api/v1/sessions/:id/input` 提交文本，桌面 DSH
`runtime-bridge` 固定以 `queue` 提交。即使 Kode 已把现有
`ui-conversation.busyEnter` 设为 `steer`，手机发出的消息也只能等待当前 turn 结束，
不能快速纠偏正在运行的 Agent。

底层能力已经存在：DSH 的 `SessionController.prompt` 接受
`mode: 'queue' | 'steer'`，原生 Agent 也有 steering 与能力判断。缺口仅在
移动端到桌面的可选投递意图、桌面按运行状态与能力做的安全判定，以及手机端在不
新增重复设置前提下的轻量覆盖入口。

## Scope

- 扩展现有 `POST /api/v1/sessions/:id/input`，增加可选
  `mode: "queue" | "steer"`；不新增路由、command kind 或 WebSocket 帧。
- 在 `kode-sync-server`、`kode-relay` 和 `kode-bridge` 入口校验并透传
  `mode`；省略时保持现有 payload 形状。
- DSH `runtime-bridge` 在收到 `input` 时读取现有
  `ui-conversation.busyEnter` 作为默认；显式 `mode` 优先。
- 仅在会话运行且 Agent 支持中途 steering 时真正使用 `steer`；空闲、
  PTY/local、不支持 steering 的 Agent 自动回退 `queue`。
- DSH session DTO 增加可选 `steering_available` / `busy_send_mode`；
  Mobile 解析并对旧 host 使用安全默认值。
- Mobile 会话详情页在会话繁忙且支持 steering 时提供紧凑
  `Queue / Steer` 切换，默认跟随桌面设置；覆盖值随出站消息保存并在重试时保留。
- 更新协议说明，并补 Rust、DSH、Flutter 的定向测试。

## Acceptance criteria

- [x] `POST /api/v1/sessions/:id/input` 接收可选 `mode`，缺省时兼容现有客户端，
      非法值返回 400。
- [x] `mode: "steer"` 在 DSH 会话运行且支持 steering 时调用
      `controller.prompt(mode: 'steer')`，消息进入当前 turn 纠偏路径。
- [x] 未传 `mode` 时，DSH 按 `ui-conversation.busyEnter` 决定默认行为；
      找不到设置时按 `queue`。
- [x] 会话空闲、Agent 不支持 steering、PTY/local 会话、
      `watch` / `subtask` / `system` 和 `bot_report` 始终按 `queue` 处理，
      不破坏现有链路。
- [x] DSH session DTO 携带 `steering_available` 与 `busy_send_mode`；
      旧 host 缺省时 Mobile 仍可正常连接并保持 queue 语义。
- [x] Mobile 仅在会话 `busy` 且支持 steering 时显示 `Queue / Steer` 切换；
      默认跟随桌面设置，用户覆盖后下一次发送生效。
- [x] Mobile 出站消息在失败重试时保留选择的 `mode`，不会从 steer/queue 漂移。
- [x] 既有 desktop composer 的 `busyEnter` / Cmd/Ctrl+Enter 行为、peer 消息
      默认 interrupt 策略、WeCom/TAPD 与 session lifecycle 行为不变。
- [x] Rust、DSH Node 测试和 Flutter 相关测试通过。

## Out of scope

- 新增独立的 `POST /api/v1/sessions/:id/steer` 路由或新的 runtime command
  kind。
- 新增桌面或移动端的全局设置开关；配置入口沿用现有
  `ui-conversation.busyEnter`。
- 修改桌面 DSH 的 `busyEnter` 设置语义、DSH 设置 UI、Cmd/Ctrl+Enter 逻辑或
  `SteeringControls`。
- 为 PTY/headless/GUI runtime 提供原生 steering；这些 session 仍按 queue
  处理。
- 修改 peer/relay messaging 的默认 `interrupt` 规则、WeCom/TAPD、bot report、
  worktree、归档/清理或 session lifecycle。
- 新增持久化的手机全局偏好、账号配置字段、L1/L2 信封字段或新的 WebSocket 帧。
- 引入跨设备共享设置同步或修改服务端鉴权模型。

## Constitution conflicts

无。变更不修改 PTY wait/kill 生命周期、backend 默认参数、session 所有权或
SpecOps run 隔离；仅新增可选输入投递提示和 additive DTO 字段。
