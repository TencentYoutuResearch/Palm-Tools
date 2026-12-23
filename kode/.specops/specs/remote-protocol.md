---
schema_version: 1
id: remote/protocol
kind: spec
title: kode remote protocol v1 — REST + WebSocket contract
status: active
verifies:
  - rust
  - specops
paths:
  - apps/gui/src-tauri/src/bridge
  - services/kode-server-go
---

# kode 远程协议(v1)

> **L1/L2 权威声明**：本文只规范各自 L3 业务端点与鉴权模型；所有 L1/L2 公共信封（`StreamEnvelope`/`upstream_seq`）、握手（`ProtocolHello`）、流控（`stream.heartbeat` / `stream.missed` / `StreamTracker`）与 `after_seq` 历史补拉，一律以 [`.specops/specs/json-protocol-stack.md`](./json-protocol-stack.md) 与 `crates/kode-protocol` 为唯一权威。本文不重复、不覆盖这些公共契约，也不删改原有业务细节。

> **目标读者**:Rust 桥(`apps/gui/src-tauri/src/bridge/`)与 Go server(`kode-server-go`)的实现者,以及 Flutter App(`kode-mobile`)的调用方。
>
> **本文是契约**。两端独立实现、互为黑盒,但都按本文实现。**任何不一致都是 bug**。
>
> **移动端更新**:本协议的直连鉴权/配对仅保留给 Bridge/SSH transport。Kode Mobile
> 已改用中心化会话镜像与命令路由,以
> [cloud-sync-protocol.md](./cloud-sync-protocol.md) 为准,不再读取桌面 LAN 地址。

## 1. 设计目标

1. **传输无关层语义化** — 不暴露 jsonl 原始字段;手机端拿到的是 message / tool_use / ask_user_question / plan_proposed / task_create-update,而不是 codebuddy/claude 内部 schema。
2. **后端可替换** — Rust 桥(联调)和 Go server(生产)实现同一组 REST + WS 端点;手机 App 切 endpoint 即可换。
3. **手机端原生交互** — `ask_user_question` 用原生 picker;`plan_proposed` 用全屏 markdown viewer;不要把 PTY 文本搬到手机。
4. **安全默认** — bearer token 强制鉴权;HTTPS 由反代(Tailscale / caddy)提供,server 自己只跑 HTTP。
   桌面 Bridge 默认只监听 loopback,跨网段直连必须显式设置 `KODE_BRIDGE_BIND`。

## 2. 版本与兼容

- 顶层版本号 `v1`,反映在 URL 前缀(`/api/v1/`)和事件 envelope 的 `protocol_version` 字段。
- **破坏性变更必须升 v2**;新增字段不算破坏(客户端按 best-effort 解析,未知字段忽略)。
- 事件载荷里 `schema_version: 1`(整数)单独跟踪 payload 演化,REST 层版本独立。

## 3. 鉴权

- HTTP `Authorization: Bearer <token>`;WebSocket 用 query string `?token=<token>` 或 `Authorization` header(看实现)。
- token 类型:**opaque string**(Rust 桥)或 **JWT**(Go server);客户端不解析,原样回传。
- Bridge/SSH 直连首次配对可继续使用持久 bearer;手机配对改为中心服务两分钟一次性 QR,见 `cloud-sync-protocol.md`。
- 错误:鉴权失败一律 `401 Unauthorized`,响应体 `{"error":"unauthorized","detail":"..."}`。

### 3.1 `POST /api/v1/auth/login`

**请求**(JSON):
```json
{ "username": "...", "password": "..." }
```

**响应** 200:
```json
{ "token": "<bearer>", "expires_at": null }
```

- Rust 桥**不实现** `/login`(token 由 GUI 生成,直接 bearer)。
- Go server 实现:配置文件 `username + password_hash` → 校验通过返回 JWT。`expires_at` 为 RFC3339 字符串或 `null`(永不过期)。

### 3.2 SSH 主机记录与共享后端部署

GUI 与 DSH 只是前端，底层共用 `crates/kode-bridge` 的 `remote_hosts` 核心。
远端只有一个权威服务：`~/.config/kode/bin/kode --kode-workbench-server`，
由 `--bootstrap-workbench [--upgrade]` 安装/升级（动态端口，写入远端
`~/.config/kode/workbench-connection.json`）。不再部署旧的 `kode headless`/9870
服务，也不把远端 admin token 交给本地前端。

**统一主机记录**以 `node_id` 为主键，落盘在
`~/.config/kode/unified-hosts.json`（0600、临时文件 + rename 原子写）：
`display_name`、`ssh{host,port,config_file,use_config_port}`、`remote_port`、
`aliases`、`services{dsh_web{remote_port,token},attachment_dir}`。
`node_directory` 的显示名和旧 id 解析都来自这里。凭据按用途分开：link_token
只存 `managed-peers` 文档（节点代理凭据），dsh web token 只存
`services.dsh_web.token`，401 回退用的旧 endpoint token 仅作内部标记且不下发。

一次性、幂等的迁移：GUI `state.json` 的 `endpoints`、dsh 的 `ssh-hosts` 文档
和 hub peer 按 `(host,port)` 合并成一条记录，旧 id 登记为 aliases；迁移状态
写在同一文件里，完成后运行时不再读写旧文档（旧文档保留不删除）。

**管理端 API**（仅 bridge 管理员 bearer；peer link_token 一律 401）：
- `GET /api/v1/hosts`、`POST /api/v1/hosts`、
  `GET|PATCH|DELETE /api/v1/hosts/:node`；
- `POST /api/v1/hosts/deploy` 创建作业，`GET /api/v1/hosts/deploy/:id` 查进度，
  `POST /api/v1/hosts/deploy/:id/cancel` 取消。作业步骤固定为
  `probe → package → upload → bootstrap → register_peer → save_host`；
  重复部署即 `--upgrade`，不新建记录；
- `POST /api/v1/hosts/:node/exec`（stdin 用 `stdin_base64`）、
  `POST /api/v1/hosts/:node/upload`（`local_path` 或 `content_base64`）、
  `POST /api/v1/hosts/ops/:id/cancel`：只允许管理员、只作用于已登记 node，
  请求体不接受任意 host/port/config，支持超时与取消，日志不带 token；
- `POST /api/v1/hosts/migrate` 供前端推送一次性迁移输入。

SSH 参数（`BatchMode=yes`、`StrictHostKeyChecking=accept-new`、
`ConnectTimeout=8`、`ServerAliveInterval=15`、`ServerAliveCountMax=3`、
`-F config_file`、`-p/-P`、`use_config_port`）只在
`crates/kode-bridge/src/remote_hosts/ssh.rs` 定义一次；隧道、远程执行、上传
都从同一处构造。dsh 专属的「安装远端 dsh web」只通过上面的 exec/upload
原语完成，并把 `services.dsh_web` 写回统一记录。

安装时 `--agent-authority` 在执行节点记录已配对的控制端。节点自报
`agent_configuration_authority: true`；管理员可读取 `/workbench/agent-authority`
核对控制端的 node ID。已登记的执行节点不接受 Agent 配置写入。新会话通过协商的
`agent_configuration_v1` peer 能力读取最新的 Agent ID、默认 Agent 和模型偏好。
投影不含本机环境变量、会话绑定或本机 MCP 安装配置；远端按命令名查找本机安装的 CLI。
控制端不可达时新会话报错；已有会话使用执行节点保存的绑定，不回读旧 Agent 配置。
`/workbench/agent-bindings` 仅供管理员读取或更新执行节点自己的绑定，写入带期望版本。
SSH GUI 创建终端会话时携带 `agent_authority_node_id`，不匹配时返回 409。

`GET /api/v1/messaging/workbench/peers` 返回管理员可见的 `{"peers":[...]}`，
包括重连所需的 peer 配置和 link token。仅管理员 bearer 可读取，普通会话凭据返回 403。
写入仍通过 `POST /api/v1/messaging/workbench/peers`，重复的相同配置保持幂等。
删除主机时 peer、记录与附属信息一起删除。
`GET /api/v1/messaging/workbench/workspaces/hosts` 的 host 行新增 `ssh_port`，
与 `ssh_host` 一起区分 SSH 账号及端口。旧客户端可忽略该字段。

GUI 远端会话统一经本机 bridge 的 `/api/v1/nodes/:node/...` 代理（以及
`/api/v1/nodes/:node/ws` 的 PTY WebSocket 代理），带 `x-kode-node` 与 peer
link_token；401 时回退旧 endpoint 凭据的能力保留到迁移稳定后再评估。

`GET /api/v1/nodes/:node/sessions/:sid/stream` 以 SSE 推送远端单个会话的语义事件
（`{seq, ts, type, session_id, payload}`，不含 `pty_bytes`），取代按秒轮询 history：
direct/SSH 节点读远端 bridge 的 `/ws`（peer link_token），account relay 节点读 relay 的
`/ws?device_id=`（同时打开 viewer gate，桌面在有人观看时才上传）。`:sid` 是该传输下的会话 id
（relay 为 cloud 数字 id）；`stream.missed` 原样转发，客户端据此从 history 补齐。自建 sync-server
节点与本机节点返回 501，客户端退回 history 轮询并打 `legacy_fallback` 标记。

跨设备派发走 `POST /api/v1/messaging/messages`，回执进度由
`GET /api/v1/messaging/messages/:id/progress?wait=<≤25s>&seen=<state>` 在本地存储上长轮询：
`queued → delivered → working → replied`，失败为 `failed`。它从不访问对端。

## 4. REST 端点

所有端点都需要 `Authorization: Bearer`(`/auth/login` 除外)。

### 4.1 `GET /api/v1/sessions`

列出当前所有 session(活跃 + 历史)。

**响应** 200:
```json
{
  "sessions": [
    {
      "id": 1,
      "backend_key": "codebuddy",
      "title": "fix nav bug",
      "model": "claude-opus-4.7-1m",
      "status": "busy",
      "cwd": "/Users/foo/proj",
      "created_at": "2026-05-30T10:11:12Z",
      "session_uuid": "abc-123",
      "tokens": { "input": 1024, "output": 256, "cached": 0, "total": 1280 },
      "context_pct": 12.5,
      "cost_usd": 0.0123
    }
  ]
}
```

`status` ∈ `"starting" | "idle" | "busy" | "exited"`。

### 4.2 `POST /api/v1/sessions`

创建 session。**幂等性**:同 cwd + backend_key + 手机端提供的 client_request_id 视为重复请求(可选实现)。

**请求**:
```json
{
  "backend_key": "codebuddy",
  "cwd": "/Users/foo/proj",
  "resume_session_uuid": null
}
```

- `cwd` 可选;省略时:Rust 桥用桌面 GUI 当前 default cwd;Go server 用容器内默认工作目录。
- `resume_session_uuid` 给定时,走 `--resume`,jsonl 复用,历史立刻可见。

**响应** 200:同 4.1 的单条 session 对象。

### 4.3 `GET /api/v1/sessions/:id`

单条 session 详情(同 4.1 单条对象)。

### 4.4 `GET /api/v1/sessions/:id/history?from=<unix_ms>&limit=<n>`

历史消息回放,用于:切到老 session、首次连接补全、断线重连增量拉取。

**Query**:
- `from`:可选,unix 毫秒时间戳;只返回 `ts >= from` 的事件
- `before`:可选,排他 unix 毫秒游标;返回 `ts < before` 的最新一页(仍按 `ts` 升序),用于向上加载更早历史;可与 `from` 组合形成范围
- `limit`:可选,默认 200,最大 1000

**响应** 200:
```json
{
  "events": [<EventEnvelope>, ...],
  "next_from": 1717000000000
}
```

- `events` 数组按 `ts` 升序;`next_from` 是最后一个事件的 `ts + 1`,客户端下次 `from=next_from` 拉增量。
- 传入 `before` 时返回的是 `ts < before` 的最新 `limit` 条;若无更早事件则返回空数组。
- **顺序保证**:同一 session 的事件按 jsonl 物理顺序输出(包括 message / tool_use / ask_user_question / plan_proposed / task_create / task_update / meta)。
- `meta` 事件**只回放最新一条**(语义层去重,避免回放上千条 token 增量),其它事件类型全量回放。

### 4.5 `POST /api/v1/sessions/:id/input`

向 PTY 发字节。

**请求(二选一)**:
```json
{ "text": "hello\n" }
```
或
```json
{ "bytes_b64": "aGVsbG8K" }
```

`text` 形式 server 端按 UTF-8 编码后写 PTY;`bytes_b64` 标准 base64 解码后写 PTY。**同时给 → 优先 bytes_b64,text 忽略**。

运行时 session 还可带可选 `"mode": "queue" | "steer"`。`steer` 仅在 DSH 当前
轮次运行且支持中途插话时生效,否则按 `queue` 处理;省略时沿用桌面
`ui-conversation.busyEnter` 的繁忙发送设置。PTY session 忽略该字段。

**响应** 204(无 body)。

### 4.6 `POST /api/v1/sessions/:id/answer`

回答 `ask_user_question` 事件。

**请求**:
```json
{
  "question_id": "ask-uuid-123",
  "choice_index": 0,
  "free_text": null,
  "submit": false
}
```

- `choice_index`:选中的 option 下标(从 0 开始)。如果用户选 "Other" 或问题允许自由输入,改用 `free_text`,`choice_index` 设为 `-1`。
- 同一次 AskUserQuestion 含多题时,客户端应先本地收集并允许修改全部答案,再按问题顺序发送;仅最后一题传 `submit=true`,让交互式 backend 确认汇总页。
- 每题可同时携带 `free_text` 作为所选 option 的补充说明。无法在原生 AskPanel 内表达补充信息的 PTY backend,应在选项组提交后把整组补充说明作为同 session 的一条后续消息发送。
- 后端把对应回答转写成对应 PTY 字符序列(模拟用户在桌面端按下选项)。**具体 PTY 编码由 server 根据 backend 类型决定**,客户端不需要知道。

**响应** 204。

### 4.7 `POST /api/v1/sessions/:id/plan_response`

回答 `plan_proposed` 事件(ExitPlanMode)。

**请求**:
```json
{ "plan_id": "plan-uuid-456", "accept": true }
```

`accept=true` → server 模拟桌面用户点 "Accept" 的 PTY 序列;`false` → 模拟拒绝。

**响应** 204。

### 4.8 `DELETE /api/v1/sessions/:id`

杀 session(对应桌面 `Cmd+W`)。

**响应** 204。

### 4.9 `POST /api/v1/sessions/:id/resize`

调整 PTY 终端尺寸。GUI 客户端窗口拉伸 / 拆分面板时调用;手机客户端通常不需要。

**请求**:
```json
{ "cols": 120, "rows": 40 }
```

- `cols` / `rows`:正整数,1..=10000。超界返回 400。
- server 端:Rust 走 `Session::resize`,Go 走 `pty.Setsize`。**不持久化新尺寸到 store**(下次回放从 0 开始算,GUI 自己重新发 resize)。
- session 不存在 → 404。session 已退 → 仍返回 204(no-op,避免客户端竞态)。

**响应** 204。

### 4.10 `GET /api/v1/backends`

列出 server 端注册的所有 backend(`codebuddy` / `claude` / 自定义)。客户端用来渲染"新建 tab"选项。

**响应** 200:
```json
{
  "backends": [
    {
      "key": "codebuddy",
      "display_name": "codebuddy",
      "supports_cwd": true,
      "default_cwd": "/home/dev"
    }
  ]
}
```

- `key`:`POST /sessions` 用的 `backend_key`
- `display_name`:UI 展示文案;空时 fallback 到 `key`
- `supports_cwd`:server 是否能给该 backend 设 cwd(本地 PTY 都 true,容器化 backend 可能 false)
- `default_cwd`:server 端建议的默认 cwd(可选;客户端可以忽略走 fs.list 让用户选)

### 4.11 `GET /api/v1/fs/list?path=<abspath>&show_hidden=<bool>`

列举 server 端某目录的子条目。**只用于让客户端选 cwd**,不是通用文件浏览器。

**Query**:
- `path`:必填,绝对路径
- `show_hidden`:可选,默认 `false`,`true` 时返回 `.` 开头的项

**响应** 200:
```json
{
  "path": "/home/dev",
  "parent": "/home",
  "entries": [
    { "name": "code", "is_dir": true },
    { "name": "data", "is_dir": true }
  ]
}
```

- `entries` 只包含目录(文件不返回 — 客户端选的是 cwd,不是文件)
- `parent`:`path` 的父目录;若已是 `/` 则返回 `null`

**约束**(server 实现必须遵守):
- `path` 必须是绝对路径。
- server 必须 canonicalize 路径后再返回,从而把 `..` 和软链解析成真实路径。
- 只要 canonicalize 后是一个存在的目录即可访问;不要默认限制在 `$HOME` 子树。
- 路径不存在 → 404 `not_found`
- 不是目录 → 400 `bad_request`

### 4.12 `GET /api/v1/sessions/history?backend_key=<key>&cwd=<abspath>`

列出 server 端指定工程目录下可恢复的历史 jsonl sessions。用于桌面 GUI 在 Remote backend 的配置页展示 "Session history in this directory"。

**Query**:
- `backend_key`:必填,如 `codebuddy` / `claude` / `claude-internal`
- `cwd`:必填,server 端绝对路径

**响应** 200:
```json
{
  "sessions": [
    {
      "session_id": "9f1b...",
      "title": "Fix remote session restore",
      "model": "claude-opus-4.7",
      "total_tokens": 12345,
      "last_modified_secs": 1780000000
    }
  ]
}
```

- `sessions` 按 `last_modified_secs` 降序返回。
- 不支持 jsonl 历史的 backend 返回空列表。

### 4.13 `GET /api/v1/memory/pending`

列出远端 kode-memory 的待审提议列表。

- **Rust 桥**:直接调 `kode_memory::MemoryStore::list_pending()`
- **Go server**:通过 exec `kode-memory pending --json` 获取数据

**响应** 200:
```json
{
  "items": [{
    "id": "01HX...",
    "author": "codebuddy",
    "session": null,
    "scope": "project:kode",
    "created": "2026-06-13T00:00:00Z",
    "confidence": 0.8,
    "tags": ["pty"],
    "kind": "gotcha",
    "subsystem": null,
    "supersedes": null,
    "body": "fact body text",
    "rationale": "why this matters",
    "author_energy": 3.5
  }]
}
```

**503** `memory_unavailable` — vault 不可用(Rust 桥:vault 打不开；Go server:CLI 不存在)。

### 4.14 `POST /api/v1/memory/pending/{id}/review`

审核远端 kode-memory 的一条待审提议。

- **Rust 桥**:直接调 `kode_memory::MemoryStore::review()` + `BudgetStore` 联动
- **Go server**:通过 exec `kode-memory review <id> --json` 执行审核

**请求体**(JSON):
```json
{
  "verdict": {
    "kind": "approve"
  }
}
```

`verdict.kind` ∈ `approve` | `reject` | `blacklist` | `edit_then_approve`。

`edit_then_approve` 时可附加可选字段：
```json
{
  "verdict": {
    "kind": "edit_then_approve",
    "body": "revised body",
    "tags": ["new-tag"],
    "scope": "project:kode",
    "confidence": 0.9
  }
}
```

`reject` / `blacklist` 时附带 `reason` 字段：
```json
{
  "verdict": {
    "kind": "reject",
    "reason": "not accurate"
  }
}
```

**响应** 200:
```json
{
  "outcome": "approved",
  "author_energy": 4.5,
  "remaining_pending": 3
}
```

- `outcome` ∈ `approved` | `rejected` | `blacklisted`

**404** `not_found` — pending 不存在(已被审核或 id 错误)。
**503** `memory_unavailable` — vault 不可用。

### 4.15 `GET /api/v1/memory/search?q=<query>&scope=<s>&top_k=<n>`

检索远端 kode-memory 的已审核 fact 池。

- **Rust 桥**:直接调 `kode_memory::MemoryStore::search_with_opts()`
- **Go server**:通过 exec `kode-memory search <query> --json` 获取数据

**Query**:
- `q`:必填,搜索关键词
- `scope`:可选,限定 `project:<slug>` 或 `shared`
- `top_k`:可选,默认 20

**响应** 200:
```json
{
  "items": [{
    "id": "01HX...",
    "author": "codebuddy",
    "scope": "project:kode",
    "kind": "gotcha",
    "subsystem": null,
    "created": "2026-06-13T00:00:00Z",
    "confidence": 0.9,
    "tags": ["pty"],
    "snippet": "fact summary...",
    "score": 1.23
  }]
}
```

**503** `memory_unavailable` — vault 不可用。

## 5. WebSocket

`GET /ws?token=<bearer>` 升级到 WS 连接;鉴权失败直接 4401 关闭。

### 5.1 事件 envelope

```json
{
  "protocol_version": "v1",
  "schema_version": 1,
  "session_id": 1,
  "ts": 1717000000123,
  "type": "message",
  "payload": { ... }
}
```

- 所有事件都套这个外壳;客户端先看 `type` 再解 `payload`。
- `ts`:server 时间,unix 毫秒。
- `session_id`:为 0 表示全局事件(目前仅 `connection.hello`)。

### 5.2 客户端 → server

WS 是**只读的**(server → client)。客户端要写数据走 REST `POST /input`、`/answer`、`/plan_response`;不要复用 WS 通道。

例外:可选的心跳,客户端发 `{"type":"ping"}`,server 回 `{"type":"pong","ts":...}`;空闲 30s 后双向 ping 一次。

### 5.3 事件类型

#### `connection.hello`(session_id=0,连接建立时一次性发)
```json
{
  "server_kind": "rust-bridge" | "go-server",
  "server_version": "0.2.0",
  "active_sessions": [1, 2],
  "protocol_features": ["resize", "backends", "fs.list", "sessions.history", "pty_bytes", "memory"]
}
```

`protocol_features` 是新端点的能力探测数组。客户端用来决定是否启用对应 UI。空数组 / 字段缺失视为只支持 v1 基础端点。`"sessions.history"` 表示 server 支持 §4.12 的历史 session 列表端点;`"memory"` 表示 server 支持 §4.13-4.15 的 memory 审核端点;统一
`--kode-workbench-server` 与旧 headless 路由集合相同(都由
`build_router_with_pairings` 组装),dsh 的 `/api/v1/messaging/memory/*` 工具
端点也由同一服务提供。

#### `session.created` / `session.updated` / `session.exited`
payload 同 4.1 的 session 对象。`session.exited` 多带 `exit_code: number | null`。

#### `message`
```json
{
  "id": "msg-uuid",
  "role": "user" | "assistant" | "system",
  "text": "...",
  "tool_calls": [{ "tool_use_id": "..." }]
}
```
- `tool_calls` 列出本 message 触发的 tool_use 引用,详情走独立的 `tool_use` 事件。
- assistant 的纯文本回复按段落聚合:同一 turn 内连续的 text 块拼成一条 `message`,不要每 token 一条。
- 可选 `relay`(仅 `role=user`):这条输入是另一个会话发来的会话消息时附带,`{message_id, from_node, from_session, reply_to, content}`。`content` 已去掉协议头和给模型的指令;`text` 保持原样。客户端据此渲染「发送方 → 当前会话」卡片,不展示地址和消息 ID。旧客户端忽略该字段即可。

#### `tool_use`
```json
{
  "id": "tool-uuid",
  "tool": "Read",
  "input_summary": "Read /path/to/file.rs",
  "output_preview": "...",
  "status": "running" | "ok" | "error"
}
```
- `input_summary`:server 端把 tool input 摘要成一行(< 120 字符);手机端展开看详情走 `output_preview`。
- `output_preview`:截断到 4KB;完整内容不在协议里(手机端不需要)。
- 多次 `tool_use` 事件可对同一 id 推送(`status` 从 running 变 ok/error 时再推一次)。
- 可选 `relay_tool`:工具是 `kode_sessions_{list,send,read,wait,create}`(任意 MCP 前缀)时附带,`{op, node_id?, session_id?, in_reply_to?, title?, host?, query?, content?}`,取自工具 input。投递状态从结果 `output_preview` 的 `message.status` 读取,表示发送时的状态而非任务完成。

#### `ask_user_question`
```json
{
  "question_id": "ask-uuid",
  "question": "Which approach?",
  "header": "Auth method",
  "multi_select": false,
  "options": [
    { "label": "OAuth", "description": "..." },
    { "label": "JWT",   "description": "..." }
  ]
}
```
对应桌面端 AskUserQuestion;手机端 `ListPicker` / `RadioGroup` 渲染,选定 → POST `/answer`。

#### `plan_proposed`(ExitPlanMode)
```json
{ "plan_id": "plan-uuid", "plan_md": "## Plan\n..." }
```

#### `task_create` / `task_update`
```json
{
  "id": "task-uuid",
  "subject": "Run tests",
  "description": "...",
  "status": "pending" | "in_progress" | "completed",
  "blocks": ["other-task-id"],
  "blocked_by": []
}
```

#### `meta`
增量元数据(模型、tokens、cost、context %)。语义对应 `CoreEvent::JsonlMeta`。
```json
{
  "model": "claude-opus-4.7-1m",
  "title": "fix nav bug",
  "tokens": { "input": 1024, "output": 256, "cached": 0, "total": 1280 },
  "context_pct": 12.5,
  "cost_usd": 0.0123
}
```
任意字段可能为 null(语义:无变化)。

#### `pty_bytes`(可选,`protocol_features` 含 `"pty_bytes"` 时启用)

PTY 原始字节流。**面向终端渲染客户端**(kode GUI、kode TUI),手机客户端可忽略。

```json
{
  "bytes_b64": "G1tIG1syShtbODg7MUg..."
}
```

- payload 只有 `bytes_b64` 一个字段,base64 标准编码
- server 端实现:每 session 8ms coalescing 把多个小 read 合并成一帧,单帧上限 256 KB(超限切多帧,顺序保证)
- **不持久化进 history**:`pty_bytes` 只走 WS 实时推送,`GET /history` 不回放(避免 sqlite 暴涨,且客户端重连后自己重画 cwd / 重发命令更可靠)
- `bus.HistoryFor` 类内存 ring 也跳过 pty_bytes(`store` 与 `bus` 双侧过滤)

## 6. 错误响应

REST 一律 JSON:
```json
{ "error": "<code>", "detail": "<human-readable>" }
```

错误码集合:
- `unauthorized`(401)
- `not_found`(404,session id 不存在)
- `bad_request`(400,参数缺失 / 格式错)
- `conflict`(409,例如 question_id 已被别的设备回答)
- `internal`(500)

## 7. 部署假设

- **统一服务**:远端 `~/.config/kode/bin/kode --kode-workbench-server`,
  监听 `127.0.0.1` 的动态端口(由 `--bootstrap-workbench` 写入
  `workbench-connection.json`),只做 loopback;跨节点访问一律经本机 bridge
  的 `/api/v1/nodes/:node/...` 代理。旧的 `kode headless`/9870/systemd
  `kode-bridge.service` 已停用,`9870` 不再是部署目标。
- **本机 bridge**:默认 `127.0.0.1:47870`,`KODE_BRIDGE_PORT` / `KODE_BRIDGE_BIND`
  覆盖;`/api/v1/hosts*` 管理面只接受管理员 bearer。
- **Go server**(历史实现):`0.0.0.0:9870` + caddy 的假设仅适用于旧协议文档
  描述的联调环境;新部署流程不依赖它。
- 统一服务启动时把 `KODE_MEMORY_ROOT` 固定为 `~/.kode-memory`(或继承显式
  配置),vault 在启动时打开,因此 §4.13-4.15 的 memory 审核接口、
  `memory.pending` 事件与 `/api/v1/host/status` 计数都由它提供;
  部署作业在 `--bootstrap-workbench` 之后调用 `--kode-setup-memory-mcp`
  刷新远端 Agent 的 `memory_propose` 通道。

## 8. 未决事项

1. **plan_proposed 信号源**:codebuddy / claude 的 jsonl 中 ExitPlanMode 是否有结构化字段?目前只见过 prompt 文本里出现 "plan mode";9.1.4 实现时需要实测决定。fallback:正则识别 assistant message 中的 `## Plan\n` 段。
2. **多设备并发回答**:同一 question_id 被两台手机抢答 → 谁先到谁赢,后到的 409。或乐观:都接受,各自把字符序列写 PTY(可能产生多余输入)。**v1 暂定 409**。
3. **远程 AI 箱**:Go server 自己跑 codebuddy/claude(不只是反代桌面)— 协议层等价,只是 server 端 spawn 自己的 PTY 而不是观察桌面 jsonl。

## 9. 实现路标

| 阶段 | 实现方 | 文件 |
|---|---|---|
| 9.0 | 协议本身 | 本文 |
| 9.1 | Rust 桥 | `apps/gui/src-tauri/src/bridge/` |
| 9.3 | Go server | 独立仓 `kode-server-go` |
| 9.2 | Flutter 客户端 | 独立仓 `kode-mobile` |

每方实现都需带:
1. 单元测试覆盖事件 schema 序列化往返
2. 一份 `wscat` + `curl` 端到端验收脚本(`docs/protocol-smoke.sh` 之类)


## Kode workbench Agent hub

The shared Kode backend owns these additive administration endpoints. They use
its existing administrator bearer; session-scoped agent credentials receive 403.

- `POST /api/v1/messaging/workbench/native-title` accepts
  `{backend_key, session_id, cwd, title}` and synchronizes Claude-compatible
  transcript title records and the atomic `custom-title.json` sidecar. Backend
  protocol selection includes TClaude. A running DSH Claude session first uses
  ACP `_session/rename` so its in-memory title agrees with the persisted title.
  The response contains `{supported, updated}`. Unsupported protocols return
  `supported: false`, and a missing transcript returns `updated: false`.
  Title updates require an administrator bearer, an absolute cwd, a valid
  native session ID and a nonempty title of at most 512 characters.
- `GET/POST /api/v1/messaging/workbench/documents/:key` accepts bodies up to
  8 MiB for durable session indexes and bindings. Other bridge routes retain
  their existing limits.

- `GET /api/v1/messaging/workbench/agent-hub`: extension sources, native target
  status, managed plugin paths, portable skill targets and backend power state.
- `POST /api/v1/messaging/workbench/agent-hub`: JSON action `save-source`
  (`source: {id, kind: git|local, location, subdir, targets}`), `sync-source`
  (`id`), `remove-source` (`id`), or `power` (`enabled`). These mutations are
  serialized by the backend and persist to its SQLite document. Sync conflicts
  preserve foreign files and restore prior managed links on a failed commit.
- `POST /api/v1/messaging/workbench/handoff`: JSON
  `{source_session_id, source_runtime, profile_id, target_runtime, request_id}`.
  Runtime values are `gui` or `dsh`; IDs belong to this backend/Host. The backend
  freezes a bounded readable transcript from its published history, dispatches
  `create_session` and `input` using separate durable runtime mailbox identities,
  and returns `{sessionId, runtime, id, sourceId}`. Repeat the identical request
  ID after a timeout. A conflicting reuse fails; an uncertain claimed runtime
  operation is never automatically re-executed with another identity. Source
  history is preserved. Tools, hidden reasoning and peer-originated input are
  excluded; attachments are not transferred.
- `POST /api/v1/messaging/workbench/handoff/history` accepts the same identity
  fields and `history: {cwd, title, transcript, truncated}` for DSH to DSH
  handoffs. The authenticated Host reads the source conversation without
  resuming its Agent, then sends up to 48,000 UTF-8 bytes of recent user and
  assistant text, reserving room for the latest user request. The target drafts
  a brief and continues in the same workspace.
  Both transcript routes share a request identity and keep the first snapshot
  on retries. A legacy DSH creation receipt can be recovered from its published
  session when the deterministic ID, workspace and Agent match. The response
  includes `existingConversation: true` if that session already has activity
  and did not need a new prompt.
- `GET /api/v1/messaging/workbench/handoff/pending?source_session_id=…&cwd=…`
  lists pending DSH handoff identities and target names for the source. `POST`
  to `/api/v1/messaging/workbench/handoff/retry` with
  `{source:{source_session_id,cwd},request_id}` retries the stored request using
  the same target, model, context and input identity. The Host can do this
  without starting the source Agent or reading its history again.
- `POST /api/v1/messaging/workbench/handoff/skill` accepts the same fields
  and a required nonblank Markdown `brief` of up to 12,000 UTF-8 bytes.
  DSH runs the bundled handoff skill in the source session before calling this
  endpoint. The backend stages only the brief and uses the same durable mailbox
  commands as the transcript route. Retries with the same identity and brief
  reuse the original target. The authenticated backend checks that the source
  and target Agent belong to the current Host.

Both GUI IPC and dsh owner HTTP routes are adapters to these same APIs. Native
CLI execution remains owned by its attached runtime. A disconnected target
runtime reports unavailable rather than spawning an unowned Agent process.
`workbench/agents` additionally publishes `extension_args` keyed by backend;
these arguments are applied at launch and do not rewrite editable Agent defaults.

`runtime/sessions` applies `workspaces.global.archivedSessionIds` to dsh runtime
identities, including offline records. Archiving changes directory visibility,
while runtime identity and history remain available for unarchive. Clients must
reconcile removals after a successful full directory refresh; a failed request
must preserve the last successful list. GUI adapters apply the same backend
archive index when connecting to an older standalone service during an upgrade.

Empty composer placeholders are excluded from shared runtime and federated saved
session catalogs. A cold summary without a projection cache is unknown: adapters
may hide it only after a successful read confirms zero inherited events and only
permission/sandbox/approval initialization events. Read failures, unknown events,
inbox work, inherited history and real messages remain visible. GUI snapshots
preserve `dsh_session_id` separately from the native CLI `session_id`, so later
archive and unarchive operations retain the original runtime identity.

### Dsh 工作台 CLI token 统计

`GET /api/v1/messaging/model-usage?period=today|month|all&timezone_offset_minutes=<minutes>&since_ms=<optional-ms>&until_ms=<optional-ms>` 供独立 session server 的管理端使用，要求 bridge 管理员 bearer，session-scoped token 返回 `403`。复用 `/api/v1/model-usage` 的 collector 和响应格式（`period`、`rows`、`totals`、`daily`、`timeline`、`warnings`）。时区为 UTC 以东分钟数，`since_ms` 可指定查看者日历的今日/月初边界；`all` 不传该边界。可选 `until_ms` 指定闭区间结束时间（含边界），与 `since_ms` 同时限制总量、timeline、daily 及明细；起点晚于终点或负时间返回 `400`。响应 `until_ms` 是实际使用的截止时间，默认服务端采样时刻。此接口只读，未知 period 或时区超出 ±1439 返回 `400`。Dsh 浏览器通过 owner-only `/api/kode/model-usage?scope=devices` 查看本机与 SSH 设备的合计。Dsh Host 从管理员专用的 `/api/v1/messaging/workbench/catalog?view=endpoints` 读取 Kode GUI 的连接配置（只返回 endpoints，不枚举会话），通过 SSH 查询已有 bridge 的 `/api/v1/model-usage`，并通过已配置的 Dsh SSH 主机查询其本机用量。省略 `scope=devices` 时只读取收到请求的主机，避免递归聚合。聚合响应在 `devices` 中返回设备 ID 与显示名，`rows` 和 `timeline[].rows` 的 `source` 指向该 ID。同一 SSH 连接重复注册时只计一次，单台设备失败时返回其余设备数据和 `warnings`。连接凭据留在服务端。CLI 历史统计与当前对话上下文占用独立。


`timeline` 为按查看者时区聚合的 `{date, rows}` 数组，rows 保留 backend/model 及输入、输出、缓存、总量。today 按小时（YYYY-MM-DDTHH:00）、month 按日、all 按月，从相应范围起点截至现在；缺失桶由客户端补零。daily 同样仅包含所选范围，不固定截断为 84 天。Agent/model 多选在客户端按 rows 的对应维度聚合，同时过滤图、活跃度及明细；不把未知时间的记录猜配到某一天。

`GET/POST /api/v1/messaging/integrations` 新增持久化布尔项 `auto_resume_interrupted`，默认 true，旧配置缺失字段时采用默认值。修改仍要求 owner/admin 身份。DSH Host 独立保存上次运行中的会话 ID（非打开的 tab），启动时以冷查询核对最后一轮是否未闭合或因 disposed 中断，忽略已完成、用户停止、错误、归档及已有活动的会话，使用 SessionController 恢复原 Agent/模型/权限并排入一个续接输入。已有待处理输入直接恢复而不重复插入。主动停止用 ignorable plugin record 标识，关闭开关会清除此前候选；不自动接受权限请求。

`GET/POST /api/v1/messaging/integrations` 支持 `delegation_trigger_prompt` 与 `delegation_auto_scope`（`explicit` | `partners` | `all`，默认 `partners`）：`delegation_trigger_prompt` 缺省或空白采用内置规则，自定义规则最多 2000 个 Unicode 码点；`delegation_auto_scope` 持久化在独立的 `"delegation-policy"` 工作台文档中（不向 `"integrations"` 写入新字段，以保持旧版 `#[serde(deny_unknown_fields)]` 回滚兼容），两项写入均需 owner/admin。GET 返回 `default_delegation_trigger_prompt` 与 `delegation_auto_scope`，供设置页显示默认文案与自动委派范围。`session-tools/catalog` 与 `kode_sessions_list` 返回 `delegationAutoScope` 与 `delegationAutoTrigger`：仅当当前会话命中自动委派策略（非子会话，且满足全局范围或伙伴独立开启，且未被伙伴停用）时，才返回 `delegationTrigger.prompt` 并在 DSH 新一轮直接用户任务或运行中插入的用户指令中注入；普通会话在默认 `partners` 范围下不自动注入规则，但仍保留 `delegationRoles` 与手动委派能力。
登记了 Agent 配置控制端的 SSH Host 通过已协商的 `delegation_configuration_v1` 从控制端实时读取此规则、`auto_scope` 和 `delegation-roles`；职责按 revision 分页，不接受在 SSH Host 上改写三项设置。控制端不可达时不使用执行节点的旧规则或职责，其余主机集成设置仍可读取。


### Session 通信的有界模型读取

支持消息标题的 Hub 在 `GET /api/v1/messaging/node` 返回 `message_titles: true`。新客户端的 `kode_sessions_send` 提示 Agent 为请求和回复撰写单行短标题，并将完整描述放入原有 `content`。REST 请求、持久化消息、事件和续读页均可携带可选 `title`，最多 80 个 Unicode 码点。省略标题的旧请求继续有效。重试同一幂等键需使用相同标题。回复以 `in_reply_to` 关联原消息，投递回执不代表已回复。支持标题的 Hub 上，`kode_sessions_create` 用新会话名称作为首条任务消息的标题，按消息长度上限截取。升级前已发送的无标题创建任务继续使用原记录和投递状态。

v2 链路双端通告 `message_title_v1` 时转发标题。v1 或缺少该能力的节点仍接收原正文。接收方跨版本重连时，相同消息 ID 因协商变化遗漏标题会沿用首次持久化的记录及投递状态。历史回放中的 relay 保留原有首行和模型指令，可在正文第一行附加 `[Kode message title: <JSON 字符串>]`，续读偏移仍只统计正文。

现有消息持久化格式和参与者鉴权沿用 `/api/v1/messaging/messages/:id`。
DSH Host、独立 JavaScript MCP 和桌面 Rust MCP 的 `kode_sessions_read` / `kode_sessions_wait`
将事件投影为最多 16 条、序列化 JSON 不超过 8192 UTF-8 字节的页面。
`token_budget.accounting=serialized_utf8_bytes` 是保守估算，不是模型实测 token 用量。
页面 `cursor` 仅推进到实际返回的最后一个事件，持续读取直到空页，空页保持传入 cursor。

长消息预览包含 `content_truncated`、Unicode 码点数 `content_length` 和 `continuation`。
通过 `kode_sessions_message_read({message_id, offset})` 续读全文，`offset` 和 `next`
均以 Unicode 码点计数，`next=null` 表示结束。全文工具只允许消息的发送方和接收方访问。
自动注入接收会话的 relay 输入也遵循 8192 字节预算，并提供相同续读指令。
预览不会被当作完整回复已读而移除尚未注入的自动回复。

接收方 DSH Host 默认优先把消息插入正在运行且支持中途插入的原生 Agent。空闲、不支持插入或等待用户操作时按下一轮投递。正在调用 `kode_sessions_wait` 的会话优先由该调用取回回复。原生接口明确拒绝插入时回到队列，结果不确定时不重发。投递继续使用原消息 ID 和持久化输入绑定，各节点无需新增协议字段。

原始 HTTP 事件接口继续返回完整消息，每批最多 200 条并限制累计消息数据为 256 KiB。
首条合法大消息仍会返回，以保证游标可前进。收件箱和定时轮询使用状态索引，
跨节点重连仍查询收到的终态消息以重发收据，事件查询同时覆盖发送方和接收方并去重自发自收事件。

### 会话输入控制与跨主机协议协商

Hub 的 node 响应通过 `delivery_tracking` 和 `input_cancellation` 声明输入控制能力。DSH、独立 JavaScript MCP 和桌面 Rust MCP 暴露 `kode_sessions_delivery_status`、`kode_sessions_cancel_input`、`kode_sessions_cancellation_status`。取消工具根据连接 Hub 的能力声明动态展示。

输入状态通过 `messages/:id/delivery` 记录 prepared、queued、consumed，绑定固定 message/session/input ID。Host 先持久化绑定，再提交输入，落盘后才报告排队或消费证据。重启恢复核对已有日志。取消由原消息发送者请求，执行端按已绑定输入处理，并通过 `messages/:id/cancellation/result` 持久化结果。消息参与者可查询状态。

原生执行器支持撤回指定排队输入，返回 queued_removed。指定输入独占当前轮次时请求中止，并持久化 cancel_unconfirmed/stop_requested。共享轮次返回 cancel_unconfirmed/shared_turn。重复请求重放原处置，旧请求不会中止之后的轮次。持久化失败时不确认处置结果。Host 的取消轮询独立于普通投递循环。

跨主机连接使用 `x-kode-messaging-version: 2` 协商，连接方等待服务端 Hello 后采用版本。v2 双方在业务帧前交换 Capabilities，分别协商 delivery_observations_v1 与 input_cancellation_v1。v1 保留既有帧格式。新输入控制帧仅在对应能力协商成功后发送和接收。

v2 使用 DeliveryBatch/DeliveryAck 持久化同步输入证据，通过 InputCancellation 同步取消请求与处置。离线请求及未确认观察保留到重连，回执游标持久化后推进。取消请求、queued 或 consumed 状态均不作为任务完成或外部进程已终止的凭据。
