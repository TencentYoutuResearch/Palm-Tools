# Kode 会话与集成

`@kode/dsh` 把 Kode 的会话管理接入 DeepSeek Harness：本机与 SSH Host 的工作区、原生 CLI 会话、Agent 配置、伙伴与连接器、共享记忆、Worktree 以及手机配对，都在同一个界面里使用。

## 界面语言

界面语言由 DSH 自带的「Settings → General → Language」控制，支持中文、English、日本語、Español、Français、Deutsch、Русский 和 Português (Brasil)。Kode 自己的界面文案存放在 `locale/table/messages.json`：每一行是一条中文原文，每一列是一种语言。缺少译文时按 DSH 的回退链显示英文，不会显示字典键。

新增语言只需在 `messages.json` 的 `$languages` 与 `$labels` 中加入语言 id 和显示名，按需补齐各行的该语言列，然后运行：

```bash
npm run i18n:check
npm run build:client
```

`TABLE.md`（`npm run i18n:table` 生成的对照表）和 `COVERAGE.md`（`npm run i18n:report` 生成的走查报告）是发布时重生成的快照：日常 PR 以 `messages.json` 为准，不需要同步重生成，`i18n:check` 发现快照过期时只提示、不失败。命令描述、工具 schema、伙伴提示词与外发消息属于 Host 或协议侧文本，不随界面语言切换。

## 验证

```bash
npm test
```
