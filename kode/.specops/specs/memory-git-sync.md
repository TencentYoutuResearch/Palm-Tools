---
schema_version: 1
id: memory/git-sync
kind: spec
title: kode-memory git synchronization — decentralized cross-machine vault sync
status: active
verifies:
  - rust
paths:
  - crates/kode-memory/src/git_sync.rs
  - crates/kode-memory/src/store/persistence.rs
  - crates/kode-engine/src/memory.rs
  - apps/gui/src/lib/MemorySyncPanel.svelte
---

# Kode Memory 的 Git 同步

**默认只提交已审核的事实。** 启用同步的机器用系统 Git 管理 `vault/`，每台机器有独立的配置和本地索引。审核成功即在本机生效。远端不可达、合并冲突或推送失败时，审核结论依然保留。

## 1. 同步范围与信任边界

| 内容 | 默认行为 |
|---|---|
| `vault/facts/` | 作为已审核记忆整目录提交，包含正文、元数据、引用及已废弃事实。只应放置可以进入 Git 历史的文件。 |
| `vault/pending/` | 保留在本机。开启 `sync_pending` 后才主动收录，包含待审正文、提议理由和证据。 |
| `vault/staged/` | 始终保留在本机。观察池中的记忆尚未确认，同步器从不暂存它；转正后随 `facts/` 同步。 |
| `vault/.gitattributes`、`vault/.gitignore` | 初始化仓库时提交。 |
| `.kode/` | 位于仓库外。索引、能量账本、指标、拒绝归档、锁和配置均在本机。 |

Git 仓库会汇集各项目的记忆。项目作用域控制检索，无法限制仓库读者。仅连接自己信任的私有仓库。其他有写权限的机器提交的 `facts/` 会被视为已审核，拉取后无需再次确认。已在远端版本中的待审文件仍可能随 Git 合并下载，它们仍需审核才能被检索。

## 2. 首次设置与开关

桌面端在启动约 2 秒后执行首次检查，此后每次同步结束后等待 5 分钟。若从未配置，检测到 Git 后会自动初始化本地仓库，写入 `.kode/sync.json`。空仓库默认开启 `auto_sync` 和 `auto_push`，关闭 `sync_pending`，分支为 `main`。**未指定远端且仓库没有 origin 时只在本地提交。** 已有的 `origin` 可自动识别。

| 设置 | 影响 |
|---|---|
| `auto_sync=false` | 暂停定时任务及审核后自动提交和推送。仍可手动同步一次。 |
| `auto_sync=true`、`auto_push=false` | 批准后仅提交到本地。定时同步会提交本地变更并拉取远端内容。 |
| 两者均为 `true` | 批准后提交，拉取并尝试推送。定时同步也会重试尚未推送的提交。 |
| `sync_pending=true` | 明确允许将未审核草稿纳入本机的 Git 提交和推送历史。这个选项与两个自动开关独立。 |

桌面端的 Memory 同步设置支持保存远端和三个开关。清空远端地址并保存会移除本地仓库的 `origin`，不会删除远端仓库或历史。手动“立即同步”可绕过自动开关，仍遵守待审稿选项。关闭自动同步不会中断已经开始的 Git 命令。

## 3. CLI 操作

以下例子使用保留域名。所有命令操作当前 `KODE_MEMORY_ROOT`，默认值为 `~/.kode-memory`。初始化和修改选项只保存配置，另执行一次 `sync` 才开始手动传输。

```sh
kode-memory sync --init --remote git@example.com:team/kode-memory.git --branch main
kode-memory sync
kode-memory sync --no-push
kode-memory sync --disable
kode-memory sync --enable
kode-memory sync --sync-pending true
kode-memory sync --sync-pending false
```

- `sync --init` 默认启用自动同步及自动推送，待审稿默认关闭。可一起指定 `--sync-pending true`。已有本地仓库须使用当前分支，程序不会切换分支。
- `sync` 会提交本地变更并同步一次，即使自动同步或自动推送已关闭。手动同步不永久改变两个自动开关。
- `sync --no-push` 仅拉取和重建索引。它不提交本地修改，也不推送。
- `--enable` 和 `--disable` 只切换自动同步总开关。自动推送可在桌面设置中单独配置。
- `--sync-pending true|false` 独立使用只保存选项。关闭后在下次有提交步骤的同步中停止跟踪旧草稿。

## 4. 旧版本迁移与待审稿保护

旧配置缺少 `sync_pending` 时按关闭处理。新初始化的仓库将 `/pending/` 和 `/staged/` 放进本机的 `.git/info/exclude`。开启选项时同步器显式加入待审目录。关闭时通过 `git rm --cached` 取消已有跟踪，保留本机文件。取消跟踪会产生删除记录，其他旧客户端执行普通 Git 拉取时可能移除对应的已跟踪副本，因此升级前应备份重要待审稿。

**取消跟踪不会抹掉历史。** 已推送过的草稿仍可通过旧提交查看。请检查仓库权限，需要清理时单独管理远端历史。同步器不会自动改写历史或强制推送。

若本机旧提交曾收录草稿且尚未推送，即使当前工作树已经干净，推送这些提交仍可能泄露草稿。关闭待审稿同步时，程序会检查即将发布的提交并暂停这样的推送。可以在 `vault/` 运行以下只读检查。远端尚未创建分支时，将 `origin/main..HEAD` 换成 `HEAD`。

```sh
git status --short
git log --oneline --full-history origin/main..HEAD -- pending/
```

可根据希望分享的范围选择处理方式。

- 希望保留私密草稿时，保持选项关闭。备份原库，在独立的新记忆根目录只复制已经核对的 `vault/facts/`，用新的空私有仓库初始化并同步。不要复制原 `.git/` 或 `pending/`。也可以请仓库维护者处理尚未发布的历史，再重试。
- 确认可共享历史和当前所有草稿时，显式开启待审稿同步并执行手动同步。之后关闭该选项可以停止后续草稿上传，已经分享的历史仍然存在。

## 5. 执行顺序与故障恢复

1. 每个记忆根目录用 `.kode/sync.lock` 串行执行本机 Git 操作。检查未解决的合并，无法安全继续时返回错误。
2. 有提交步骤时短暂持有 `.kode/vault.lock`，提交事实和允许的待审变更。已有无关暂存内容时停止，避免夹带其他文件。
3. 在记忆写锁外执行 `git fetch`。需要合并时写入 `.kode/sync-needs-reconcile` 标记，持有记忆写锁合并，并在同一进程调用 `reconcile_locked()`。审核引发的后台推送也走这一流程。
4. 以 Markdown 为准更新 SQLite。已存在 ID 的正文、标题、标签、路径、作用域、验证时间和废弃状态也会更新。事实、全文索引及关系在同一事务内提交，保留本地召回统计。索引完成后清除标记。若中途退出，下次同步即使分支没有新的远端提交，也会重试索引恢复。
5. 推送在记忆写锁外运行。检查实际远端分支和本地提交差异，工作树干净也会重试以前未成功推送的提交。启用保护时先检查待审稿历史。

不同 ID 的文件可独立合并。仓库默认对 Markdown 使用 Git 的 `merge=union` 驱动。同一事实的并发修改仍需留意语义冲突和元数据格式。Git 报告合并冲突时，处理 `vault/` 里的冲突后再同步。程序不会自动选边或覆盖冲突。

## 6. 结果与诊断

`SyncReport` 的 `committed` 表示本次提交了本地变更，`pulled` 表示合入了远端更新，`pushed` 只在远端推送命令成功时为真。`reconciled` 统计新增、更新或移除的事实索引行。`initialized` 表示本次进行了仓库初始化或远端设置，`skipped_reason` 给出跳过原因。

手动同步失败会向调用者返回错误。后台失败保留简短的本机错误类别，重新打开同步设置可以看到上次失败提示。状态文件不存原始 Git 错误输出。网络恢复后可点击“立即同步”或等待下次自动重试。

## 7. 存储一致性

- 写入方跨 GUI、CLI、MCP、bridge 共享 `.kode/vault.lock`。只有一个审核者可对同一份待审稿写入最终结论。
- 审核后的事实、拒绝归档和已有事实更新采用临时文件、刷新和原子替换。Markdown 与 SQLite 无法跨介质处于同一事务，启动时通过重建索引恢复。若审核结果已落盘但待审文件未清理，恢复时移除剩余的同 ID 待审项。
- 预算账本使用独立的 `.kode/budget.lock`。写操作持锁重读最新值并原子替换，不会用旧进程的缓存覆盖其他进程的扣款。账本损坏会报错。
- 桌面端和 bridge 将 Git 任务交给阻塞工作线程，网络等待不持有 GUI 的 `MemoryStore` 互斥锁。

## 8. 验证

```sh
cargo test -p kode-memory --lib git_sync::tests -- --test-threads=1
cargo test -p kode-memory --lib store::persistence::tests -- --test-threads=1
cargo test -p kode-memory --lib budget::tests -- --test-threads=1
```

Git 测试使用本地临时裸仓库，覆盖离线提交后的重试、从审核路径合入远端变更并刷新索引、待审稿开关和旧历史保护。存储测试覆盖独立句柄争用、审核中断恢复、原子替换失败、旧索引迁移及保留召回统计。

<a id="11-远端-memory-审核remote-review协议侧-设计完成待实现"></a>

## 11. 远端 Memory 审核

远端审核和 Git 同步是独立操作。桌面端经本地 bridge 的节点代理调用远端 Rust bridge，在远端运行同一套 `MemoryStore::review`。远端审核无需先用 Git 传输待审稿。

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/api/v1/memory/pending` | 查询远端待审队列 |
| POST | `/api/v1/memory/pending/{id}/review` | 在远端执行审核 |
| GET | `/api/v1/memory/search` | 搜索远端事实 |
| GET | `/api/v1/memory/recent` | 浏览远端近期事实 |

审核成功后根据远端机器的同步配置决定是否尝试提交和推送。本机要在本地检索这些结果，还需从对应仓库合入事实。实现见 `crates/kode-engine/src/memory.rs` 的 `memory_*_remote` 和 `crates/kode-bridge/src/lib.rs` 的路由。
