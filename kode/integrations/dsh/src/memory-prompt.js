import { basename, dirname, join, resolve } from 'node:path'
import { readFileSync, statSync } from 'node:fs'

export function memoryScope(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) return 'shared'
  let path = resolve(cwd.trim())
  for (let ancestor = path; dirname(ancestor) !== ancestor; ancestor = dirname(ancestor)) {
    const dotGit = join(ancestor, '.git')
    try {
      if (statSync(dotGit).isFile()) {
        const gitdir = /^gitdir: (.+)$/m.exec(readFileSync(dotGit, 'utf8'))?.[1]?.trim()
        if (gitdir) {
          const admin = resolve(ancestor, gitdir)
          const common = readFileSync(join(admin, 'commondir'), 'utf8').trim()
          const commonDir = resolve(admin, common)
          if (basename(commonDir) === '.git') path = dirname(commonDir)
        }
      }
      break
    } catch {
      // An inaccessible or removed checkout can still use its recorded path.
    }
  }
  for (let ancestor = path; dirname(ancestor) !== ancestor; ancestor = dirname(ancestor)) {
    const name = basename(ancestor)
    if (name.startsWith('bot_') && name.length > 4) return `bot:${name}`
  }
  const name = basename(path)
  return name ? `project:${name}` : 'shared'
}

export function memoryPromptInput({ cwd, scope = memoryScope(cwd), backend = 'dsh', codex = false } = {}) {
  const projectPath = typeof cwd === 'string' && cwd.trim() ? cwd.trim() : process.cwd()

  const text = [
    '<kode-memory>',
    `你在 \`kode\` 内运行,backend=\`${backend}\`。所有 tab 共用一个 memory 池(MCP \`memory\`),`,
    `scope=\`${scope}\`,项目路径=\`${projectPath}\`。`,
    '',
    '## session 启动时立即执行(强制)',
    '',
    '**处理当前会话首个任务前**,先跑:',
    '```',
    `memory_search(query="${scope}", scope="${scope}", top_k=20, preload=true)`,
    '```',
    '把返回的 facts 静默加载进上下文 —— 不需要向用户汇报"我在搜记忆"。',
    '这次是启动预加载,不计入召回命中次数。',
    '如果返回空,继续正常响应;如果 MCP 不可用,告知用户后继续。',
    '',
    '## 何时调 memory MCP',
    '',
    '**先搜后答**(任一命中):',
    '',
    '0. **用户问"有哪些 memory""记了什么""recall"等查阅类问题时，先 `memory_search` 再读 file-based `MEMORY.md`，合并展示**',
    '1. 用户问偏好/规范类问题:「能不能 X / 禁不禁止 X / 这项目的风格是 / 用 X 还是 Y」',
    '2. 用户显式指令:「记住 / 以后都这样 / 这个规范 / 别再 X / 总结一下」',
    '3. 改某模块前(搜模块名)、调试前(搜报错文本)、回答「为什么这样」前',
    '4. 用户对架构 / 工具链 / UI 风格 / 配置做了拍板决策',
    '',
    '**不触发**:明确的一次性指令(「这次先 X」)、能从代码或 git log 直接看出来的事实。',
    '',
    '## 跟 backend file-based auto-memory 的分工',
    '',
    '- 用户显式说「记住」→ MCP `memory`(本规则)',
    '- **用户查阅"有哪些 memory"时 → 先搜 MCP，再读 file-based，合并展示**',
    '',
    '## 调用要点',
    '',
    `- **search**:\`memory_search(query=用户原话关键词, scope="${scope}")\``,
    `- **propose**:\`memory_propose(scope="${scope}", title=短英文标题, body=结论+why, tags=[...], confidence≈0.8)\``,
    '- 直接调用 memory_search / memory_propose MCP tools，不需要 ToolSearch',
    '- 遇 duplicate:看返回的 candidates → 同名跳过 / 过时 supersede / 词汇撞车 force=true / 不确定问用户',
    '- 遇 `out_of_energy`:告诉用户,别硬塞',
    '- 发现矛盾:`memory_propose(supersedes=<id>)` 提议替换,别瞒报',
    '</kode-memory>',
  ].join('\n')

  return { type: 'text', text, ...(!codex ? { annotations: { audience: ['assistant'] } } : {}) }
}
