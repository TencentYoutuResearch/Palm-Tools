# Kode 会话与集成

`@kode/dsh` 把 Kode 的会话管理接入 DeepSeek Harness：本机与 SSH Host 的工作区、原生 CLI 会话、Agent 配置、伙伴与连接器、共享记忆、Worktree 以及手机配对，都在同一个界面里使用。

## 界面语言

界面语言由 DSH 自带的「Settings → General → Language」控制，支持中文、English、日本語、Español、Français、Deutsch、Русский 和 Português (Brasil)。Kode 自己的界面文案存放在 `locale/table/messages.json`：每一行是一条中文原文，每一列是一种语言。缺少译文时按 DSH 的回退链显示英文，不会显示字典键。

新增语言只需在 `messages.json` 的 `$languages` 与 `$labels` 中加入语言 id 和显示名，按需补齐各行的该语言列，然后运行：

```bash
npm run i18n:check
npm run i18n:table
npm run i18n:report
npm run build:client
```

`i18n:table` 会生成可读的 `TABLE.md` 对照表，`i18n:report` 会生成 `COVERAGE.md` 走查报告。命令描述、工具 schema、伙伴提示词与外发消息属于 Host 或协议侧文本，不随界面语言切换。

## 验证

```bash
npm test
```
