---
schema_version: 1
id: memory/quickstart
kind: spec
title: kode-memory quickstart — 5-minute hands-on guide
status: active
verifies:
  - rust
paths:
  - crates/kode-memory/src/bin/cli.rs
  - crates/kode-memory/src/bin/mcp_server.rs
---

# kode-memory 快速上手

## 在桌面体验

1. 打开新版 Kode，已有 DSH 实例可在「设置 → 扩展」重启。新建项目会话，旧标签页保留原启动参数。
2. 请 Agent「先查看 memory_budget_status 和 memory_context，再查一下终端输出的约束」。确认作用域只含会话所属项目、关联伙伴（若有）及 shared。
3. 找一条确实需要保留的项目规则。请 Agent 先查重，再用 `memory_propose` 提议，附依据和适用路径。在审核前，其他会话搜不到新内容。
4. 在记忆管理页打开待审项，检查来源、依据、适用范围及被替换的旧内容。可编辑后通过，也可以拒绝。
5. 在同一项目新建会话，用一般问题和项目相对路径各查一次。路径专用规则只在匹配的启动或任务上下文出现。主动搜索仍可找到其他路径的规则。
6. 可请 Agent 对确实使用过的条目调用 `memory_feedback`。同一会话对每条只记一次。存疑项在详情页提示复核，确认后可重新进入启动上下文。

只有 Kode 管理的进程启用记忆工具。独立启动的外部 CLI 可能看到已注册的 MCP 服务和空工具列表。优先使用桌面的后端设置，不需要手改各 CLI 的配置。

## 用临时库验证提议和审核

在仓库 `kode/` 目录执行。以下命令仅让当前终端使用临时库。

```bash
cargo build --locked -p kode-memory
export KODE_MEMORY_ROOT="$(mktemp -d)"
export PATH="$PWD/target/debug:$PATH"
kode-memory init
kode-memory propose --rule "终端输出必须保留字节顺序" --why "解析器依赖原始顺序" --scope project:demo \
    --kind invariant --tags terminal --rationale "回归测试可验证"
kode-memory pending
kode-memory search "终端输出" --scope project:demo
```

此时搜索为空。把下方 `ID` 改为上一步待审列表中的实际值，再执行。

```bash
ID='替换为待审 ID'
kode-memory review "$ID" --verdict approve
kode-memory search "终端输出" --scope project:demo
kode-memory read "$ID"
kode-memory budget user
```

再提交同一句话会提示重复。关闭此终端即可结束临时配置。命令行检索以用户身份运行，可查看明确过期、需要复核的条目。

## 数据与同步

默认目录为 `~/.kode-memory`。正式条目在 `vault/facts/`，待审稿在 `vault/pending/`。可用 Obsidian 打开 `vault/`。保留 frontmatter 的唯一 ID，外部修改会在重新打开库或同步后重新索引。备份要包含 `.kode/`，其中有未同步的审核记录、用量、项目映射及配置。

Git 默认只同步已审核的记忆及必要仓库配置。启用待审同步会把草稿和理由写入 Git 历史。关闭开关不会擦除已有提交。切换前请阅读 [Git 同步说明](./memory-git-sync.md)。

## 本地回归

```bash
cargo test --locked -p kode-memory -- --test-threads=1
cargo test --locked -p kode-memory --test baseline_recall -- --include-ignored --nocapture --test-threads=1
```

检索基准使用独立样本库。验收口径见 [设计文档](./memory-design.md)。
