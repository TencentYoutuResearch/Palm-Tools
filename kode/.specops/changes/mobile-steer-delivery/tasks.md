# Tasks

- [x] 在 `crates/kode-relay-protocol` 增加统一的 `InputMode` 解析/校验，拒绝
      `queue` / `steer` 之外的值。
- [x] 在 `kode-sync-server` 和 `kode-relay` 的
      `POST /api/v1/sessions/:id/input` 接收可选 `mode`，省略时保持现有
      payload 形状，非法值返回 400；补测试。
- [x] 在 `kode-bridge` 直接 `/api/v1/sessions/:id/input` 的 Runtime 分支透传
      可选 `mode`；PTY/local 保持 queue；补 payload 测试。
- [x] 在 DSH `runtime-bridge` 读取现有 `ui-conversation.busyEnter`，实现显式
      mode 优先、running + supportsSteering 才 steer、其余回退 queue，并保持
      `bot_report` / `watch` / `subtask` / `system` 为 queue；补测试。
- [x] 在 DSH session DTO 增加 additive 的 `steering_available` /
      `busy_send_mode`，并在设置更新时刷新缓存与发布。
- [x] 在 Mobile `SessionDto` 解析 additive 字段并纳入快照相等判断；旧 host
      缺省为 `false` / `queue`。
- [x] 在 Mobile composer 展开控制栏增加仅 busy 且支持 steer 时显示的
      `Queue / Steer` 切换，默认跟随桌面设置；不要把全局配置复制到新设置页。
- [x] 在 Mobile `QueuedSessionMessage` / `SessionMessageQueueNotifier` 保存并
      透传可选的 `mode`，确保迁移/传输冲突重试保留原选择。
- [x] 更新 `.specops/specs/cloud-sync-protocol.md` 与
      `.specops/specs/remote-protocol.md` 的 `/input` 可选 mode 语义，保持
      L1/L2 信封无变化。
- [x] 运行 Rust / DSH Node / Flutter 定向测试并记录结果；确认 peer
      messaging、desktop `busyEnter`、WeCom/TAPD、session lifecycle 未受影响。
