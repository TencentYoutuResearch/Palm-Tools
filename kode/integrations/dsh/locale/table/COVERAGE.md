# Client UI 文案本地化走查

本文件由 `npm run i18n:report` 生成。扫描 `src/agent-client.js` 与 `src/agent-client/*.js`
中带中文的字符串字面量（已排除注释），与 `messages.json` 对照。收进字典的文案在渲染时
由 `h` 包装按当前语言翻译；未收录的文案保持原样（即中文）。

- 字典收录源文案：**2618** 条（其中带占位符的模板 key 346 条）
- 尚未收录的 UI 文案：**228** 条（出现 250 次）
- 需人工判断的中文字符串：**160** 条（出现 166 次）
- 其中仍是模板串（`${…}`）：**156** 条（出现 162 次）
- 伙伴模板资产展示文案：**43** 条（未入字典 0 条）
- SSH 部署进度/错误文案：**73** 条（未入字典 0 条）

## 收录规则

短按钮、标签、状态、标题、设置项与错误消息直接收进 `messages.json`；渲染路径经 `h`
包装自动翻译，注册到 DSH registry 或非渲染路径的文案改用 `kodeT(...)`。带 `{name}`
占位符、模板插值、超过 80 字的说明/提示词、对象 key、比较值、通知与协议文本先列在
"需人工判断" 一节，逐条决定是否属于产品文案，避免自动改写破坏协议值。

## 按文件（未收录 UI 文案）

| 文件 | 未收录（独立 / 出现） |
| --- | --- |
| src/agent-client/capability-hub.js | 87 / 98 |
| src/agent-client/bot-profile.js | 84 / 85 |
| src/agent-client/session-panel.js | 15 / 15 |
| src/agent-client/desktop-panels.js | 10 / 10 |
| src/agent-client/mentions.js | 9 / 9 |
| src/agent-client/agy-mcp-terminal.js | 8 / 8 |
| src/agent-client/worktrees-page.js | 7 / 8 |
| src/agent-client/composer.js | 6 / 6 |
| src/agent-client/workspace-sidebar.js | 3 / 4 |
| src/agent-client/account-devices.js | 1 / 2 |
| src/agent-client/attachment-previews.js | 1 / 2 |
| src/agent-client/cli-access-ui.js | 2 / 2 |
| src/agent-client/bots-page.js | 1 / 1 |

## 未收录文案

### src/agent-client/account-devices.js

- `760` 关联设备

### src/agent-client/agy-mcp-terminal.js

- `15` 无法加载终端样式。
- `24` 无法连接授权终端。
- `44` Antigravity 授权终端输入
- `87` Antigravity MCP 授权
- `90` 正在打开 agy 授权终端…
- `91` Antigravity 授权终端
- `92` 若授权链接没有自动打开，可点击链接，或复制到本机浏览器。完成后按 agy 提示粘贴授权码。
- `93` 授权终端已结束。

### src/agent-client/attachment-previews.js

- `60` 附件预览

### src/agent-client/bot-profile.js

- `749` 无法开启伙伴主对话
- `755` 伙伴尚未创建主对话，请先编辑设置或发送首条消息
- `1084` 伙伴头像视图
- `1428` 已由插件提供
- `1589` 主对话还在用旧的 Agent
- `1590` 主对话还在用旧的模型
- `1591` 主对话的工作区与伙伴设置不一致
- `1592` 主对话还没收到最新的角色与连接器说明
- `1653` 伙伴头像与配套背景
- `1664` 还没有自定义头像。可以在 Kode 设置 → 个性化 里创建头像、动画和背景，回来就能选。
- `1673` 资料卡与侧栏名片横幅（Banner）
- `1674` 实时作用于本页顶部名片条、侧栏伙伴卡片与悬浮资料卡的横幅底纹，不改变对话区域背景。
- `1676` 资料卡横幅风格
- `1678` 无横幅
- `1683` 自定义资料卡横幅颜色
- `2038` 无法打开主机与服务设置
- `2059` 已更新插件配置。
- `2061` 更新插件配置失败，请重试。
- `2123` 清理重复技能失败
- `2156` 更新插件启停状态失败，请重试。
- `2168` 已重载当前伙伴主对话进程。
- `2178` 本伙伴能力概览
- `2182` 在插件与技能中心管理 →
- `2186` 专属插件
- `2189` 全局继承插件
- `2192` 单体技能
- `2203` 当前 Kode 服务版本较旧，暂不支持分伙伴安装插件；更新 Kode 服务后即可为本伙伴独立启停专属插件。
- `2219` 已安装插件
- `2225` 收起可添加插件
- `2238` 正在读取插件列表
- `2242` 暂无已安装插件
- `2243` 可前往「插件与技能中心」登记 Git 或本地插件来源并分配给本伙伴。
- `2256` 仅限指定伙伴
- `2262` 仅本伙伴独享
- `2266` 子会话 / 定时 Watch 继承：已开启
- `2266` 子会话 / 定时 Watch 继承：默认不继承
- `2276` 确认停用
- `2298` 全局继承
- `2306` 去中心调整 ↗
- `2311` 单体技能（SkillHub & 本机）
- `2312` 与插件包内含技能自动查重；若已被上方插件覆盖将自动提示防重装。
- `2314` 前往 SkillHub 挑技能 ↗
- `2320` 插件详情
- `2408` 默认工作区已改。主对话仍在旧目录，如需在新目录继续请点「在新工作区重开对话」。
- `2410` 已保存伙伴设置。
- `2415` 已把最新配置同步到主对话。
- `2438` 基本身份
- `2442` 必填
- `2443` 在侧栏伙伴分组、对话消息头以及 @ 提及时显示的名称。
- `2449` 显示在侧栏伙伴副标题与悬浮资料卡顶部，概括核心分工。
- `2451` 一句话定位
- `2451` 例如：逐条审 PR，指出风险
- `2455` 决定伙伴日常汇报与对话的表达习惯，不影响其技术判断与工具权限。
- `2460` 角色职责说明
- `2461` 定义伙伴负责什么、按什么标准做事、何时向你请示；摘要会展示在资料卡「关于」区域。
- `2465` 修改保存后将自动写入伙伴人设提示词
- `2470` 头像与对话背景
- `2471` 点选立即切换
- `2472` 点一个头像就立即切换伙伴头像与配套对话背景；对话背景的关闭 / 静态 / 动态三态对所有会话共用。
- `2478` 主对话还没跟上这些设置
- `2481` 一键同步到主对话
- `2482` 这个伙伴还没有主对话，开始一次对话即可。
- `2484` 默认工作区已改
- `2485` 保存后主对话仍留在原目录；要换到新目录请重开对话。
- `2486` 在新工作区重开对话
- `2489` 执行引擎与权限
- `2494` 驱动该伙伴主对话、子任务与定时关注的底层 CLI / Harness。
- `2500` 留空则跟随所选 Agent 的全局默认模型配置。
- `2506` 约束该伙伴在所有会话及后台关注任务中可申请的最高权限。
- `2511` 工作区与代码库范围
- `2516` 新开主对话默认所在的目录；伙伴专属技能仅在伙伴自己的空间自动加载。
- `2539` 对外消息发送策略
- `2544` 伙伴要发出去的消息会先放进看板「待你处理」，你改好、点发送才会发出。
- `2561` 专属记忆范围
- `2562` 该伙伴沉淀的长期偏好与约定隔离在此命名空间下。
- `2565` 管理记忆
- `2569` 存放伙伴专属技能、临时脚本与独立产物。
- `2574` 将过往历史对话重新恢复为该伙伴的当前主对话。
- `2587` 主对话生命周期
- `2588` 重新触发伙伴开场问候，或解绑当前主对话以便下次开启全新上下文。
- `2601` 危险操作
- `2631` ✓ 已是最新配置
- `2633` 同步到主对话
- `2636` 保存更改

### src/agent-client/bots-page.js

- `207` 点击打开伙伴设置

### src/agent-client/capability-hub.js

- `52` 全局生效 · 含普通工作区
- `65` 同名技能冲突：
- `68` ，当前优先加载插件版本（优先级：伙伴插件 > 伙伴独立技能 > 全局技能）。
- `75` 清理重复副本
- `83` 已更新伙伴插件配置
- `89` 正在重载…
- `89` 重载会话进程
- `90` 稍后
- `243` 此主机的 Kode 服务版本较旧，更新 Kode 服务后才能调整插件作用域。
- `267`  && /Unknown operation\|不支持\|404/i.test(String(error?.message \|\|
- `287` 重载失败
- `330` 仅面向指定伙伴安装，普通工作区不加载
- `330` 更新 Kode 服务后支持分伙伴安装插件
- `332` 仅指定伙伴
- `341` 旧版服务仅支持全局启停
- `354` 生效对象
- `355` 普通工作区
- `361` 全局生效中，切为「仅指定伙伴」可单独裁剪
- `366` 对普通工作区及本机所有伙伴生效
- `368` 安装伙伴
- `368` 点选激活
- `402` 当前还没有伙伴，请先到「伙伴」页创建。
- `403` 请点选至少 1 位伙伴以仅面向指定伙伴生效（普通工作区只加载全局能力，不加载伙伴专属插件）。
- `412` 确认停用
- `432` 选择安装作用域
- `435` 安装作用域
- `447` 普通工作区与全部伙伴均可用
- `458` 仅安装给指定伙伴
- `459` 普通工作区不加载，隔离生效
- `478` 当前还没有可安装的伙伴。
- `495` 全局安装
- `504` 能力项（插件包 / 单体技能）
- `505` 含普通工作区
- `511` 子会话 / Watch
- `525` 选择伙伴
- `528` 请点选至少 1 位伙伴以仅面向指定伙伴生效
- `532` 查看详情
- `563` 全局
- `590` 说明：普通工作区只加载全局能力，不加载伙伴专属插件；取消「全局」将自动恢复此前的指定伙伴勾选记录，首次切换可直接点选目标伙伴。
- `634` ✓ 已同步
- `686` 插件与技能中心
- `692` 统一管理团队插件包、SkillHub 市场与伙伴隔离作用域；普通工作区只加载全局能力，不加载伙伴专属插件。
- `698` 打开插件与技能中心 →
- `798` SkillHub 暂不可用
- `805` 无法扫描本机技能
- `816` 主机：此计算机
- `843` 无法打开主机与服务设置
- `904` 更新作用域失败，请重试。
- `939` 清理旧伙伴副本失败
- `978` 安装失败
- `991` 移出失败
- `1036` 此插件尚未分配给任何伙伴，请先点选至少 1 位伙伴。
- `1048` 更新插件启停状态失败，请重试。
- `1072` 清理重复技能失败
- `1088` 同步失败，请重试。
- `1116` SkillHub 搜索失败
- `1159` 读取失败
- `1172` 请在「插件来源」页中打开 agy 授权终端完成登录。
- `1190` 登录失败
- `1210` 统一管理团队插件包与 SkillHub 技能，支持按全局或指定伙伴隔离安装与 MCP 授权
- `1216` 全部同步
- `1218` 插件与技能视图
- `1227` 切换展示视图
- `1228` 卡片
- `1229` 矩阵
- `1233` 当前主机的 Kode 服务尚未启用分伙伴插件作用域（botScopedPlugins），已降级为全局模式；更新 Kode 服务后即可按指定伙伴隔离安装。
- `1245` 已安装与分配
- `1249` 作用域隔离规则：
- `1250` 普通工作区只加载全局能力，不加载伙伴专属插件；「子会话 / 定时 Watch 继承」默认关闭，可按能力单独开启。
- `1254` 单体技能
- `1254` 插件包
- `1258` 搜索插件或技能
- `1258` 搜索插件、技能或来源名称…
- `1260` 按伙伴
- `1262` 仅全局
- `1271` 正在读取插件与技能
- `1308` 当前筛选条件下没有匹配的插件或技能。
- `1308` 还没有已安装的插件或技能；可前往「SkillHub 市场」挑选，或在「插件来源」中添加 Git / 本地仓库。
- `1310` SkillHub 市场
- `1313` 技能来源
- `1314` SkillHub 在线市场
- `1326` 搜索 SkillHub 技能（例如：代码审查、周报、testx-api…）
- `1334` 正在读取技能列表
- `1345` 已装: 全局 ▾
- `1346` 安装给… ▾
- `1397` 插件来源
- `1402` 插件详情

### src/agent-client/cli-access-ui.js

- `253` 授权码或回调链接
- `254` 粘贴一次性码或 Antigravity 回调链接

### src/agent-client/composer.js

- `42` 已排队
- `42` 已送达
- `42` 对方处理中
- `42` 已回复
- `133` 回执读取失败
- `155` 派发失败

### src/agent-client/desktop-panels.js

- `151` 目标会话已有对话，可以打开查看。
- `151` 交接已完成，可以打开目标会话。
- `156` 未完成的交接
- `158` 待恢复：
- `159` 继续交接
- `163` 交接方式
- `164` 迁移
- `167` 目标 Agent 读取已保存的对话，整理后接手。
- `168` 当前 Agent 先运行交接技能，目标 Agent 根据交接稿继续。
- `179` 选择可用模型

### src/agent-client/mentions.js

- `329` 本地伙伴
- `484` 直接提及此远程机器（暂未发现伙伴或工作区）
- `485` 远程机器当前离线 · 仍可直接提及以告知 Agent
- `511` 远程伙伴
- `531` 远程
- `531` 机器
- `539` 远程机器 · 按 Tab 展开伙伴与工作区
- `570`  · 离线
- `570`  · 在线

### src/agent-client/session-panel.js

- `12` 定时自动化
- `12` 执行记录
- `15` 主对话
- `16` 等待确认
- `16` 委派中
- `16` 执行报错
- `61` 刚刚
- `69` 报错
- `547` 按看板状态筛选
- `565` 当前筛选状态下没有条目。
- `565` 看板暂无待办。
- `788` 会话权限
- `790` 会话归档
- `791` 已归档
- `826` 打开共享记忆

### src/agent-client/workspace-sidebar.js

- `125` SSH 远端主机
- `125` 使用已有 SSH 密钥部署、连接与管理远端 Kode 服务。
- `218` 会话生命周期暂不可用

### src/agent-client/worktrees-page.js

- `521` 偏离
- `527` 同步主目录分支
- `549` 在 Worktree 管理页查看
- `593` 进入关联会话
- `600` 安全清理该 Worktree
- `762` 运行中的 Worktree
- `779` 全部 Worktree


## 模板串（需占位字典行）

带 `${…}` 的组合串不会被 `h` 精确命中；把中文原文抽成 `kodeT('…{name}…', params)` 的
占位 key 并写进 `messages.json` 才会翻译。`npm run i18n:check` 会校验源码里每个
`kodeT` key 都有字典行。下表是仍未接入的模板串，按文件统计（完整文本见上一节）。

| 文件 | 未接入 | 示例 |
| --- | --- | --- |
| src/agent-client/capability-hub.js | 44 | 已清理重复技能副本「${conflict.skillSlug}」，统一使用插件版本。 / 已启用「${pkg.displayName \|\| pkg.name \|\| packageKey}」（保持原生效作用域）。 |
| src/agent-client/bot-profile.js | 27 | 打开 ${row.bot.name} 设置 / 已由插件 ${pluginProvider} 提供 |
| src/agent-client/mentions.js | 19 | 更多匹配会话 (+${hiddenCount}) / 展开更多会话 (+${hiddenCount}) |
| src/agent-client/remote-device-conversation.js | 16 | 命令第 ${n} 行 / 信号 ${value} |
| src/agent-client/bots-page.js | 7 | ${plugin.name}（仅限指定伙伴） / ${plugin.name}（全局继承） |
| src/agent-client/cli-access-ui.js | 7 | 重试检查 ${profile.name} 登录状态 / ${intent === 'install' ? '安装' : '登录'} ${profile.name} |
| src/agent-client/agent-appearance-and-model.js | 6 | ${selected?.name ?? '默认图标'}的背景预览 / ${target?.profile?.name ?? 'Agent'} 默认外观 |
| src/agent-client/subagents-pill.js | 6 | ${runningSessions}/${sessionEntries.length} 个子会话运行中 / ${sessionEntries.length} 个子会话 |
| src/agent-client/composer.js | 5 | 派发给 ${who} / 正在派发给 ${who}… |
| src/agent-client/session-panel.js | 4 | ${minutes} 分钟前 / ${hours} 小时前 |
| src/agent-client/helpers.js | 3 | ${nav.entries[nav.index].source === 'draft' ? '已删除草稿' : '历史消 / 主机返回了无效响应（HTTP ${response.status ?? '未知'}），请检查连接后重试。 |
| src/agent-client/workspace-sidebar.js | 3 | ${selector}{font-size:0;visibility:hidden}${selector}::after / ${info?.branch \|\| '分离的 HEAD'} · ${info?.commit?.slice(0,8) ? |
| src/agent-client/agent-controls.js | 2 | : agent ? `Agent：${label}` : `模型：${label}`,  / : `dsh 模式：${label(roster.find(p => p.id === current))}`,  |
| src/agent-client/integration-hub.js | 2 | ${name}：${row.name} ${kodeT(pending ? '登录中' : failure ? '登录失 / ${name}：${row.name} ${kodeT(MCP_TAG_ACTIONS[tag])}，${reading |
| src/agent-client/session-appearance.js | 2 | 伙伴使用的 Agent（${bot.backend_key}）在这台电脑的 dsh 里不可用 / ${bot.name} · ${backgroundOnly ? '生成头像背景' : '生成头像与背景'} |
| src/agent-client/worktrees-page.js | 2 |  · ${wt.dirty_count > 0 ? kodeT('{n} 处未提交', { n: wt.dirty_co / ${shortenWorktreePath(repoPath)}（共 ${item.nonPrimary.length} |
| src/agent-client/account-devices.js | 1 | ${kodeT(error.source === 'account_relay' ? 'Kode 账号' : '同步服务 |
| src/agent-client/attachment-previews.js | 1 | 查看 ${item.name} |
| src/agent-client/input-presentation.js | 1 | 清空会话失败（HTTP ${response.status ?? '未知'}），请重试。 |
| src/agent-client/memory-audit.js | 1 | 审计确认正文重复，保留 ${keep.id} |
| src/agent-client/session-messaging.js | 1 | 未送达：${deliveryStatusLabels[status] ?? '通信未成功'} |
| src/agent-client/shared-conversation.js | 1 |  }, `可选：${(choices.length ? choices.map(choice => choice.lab |
| src/agent-client/wecom-settings.js | 1 | ${row.bot_id} · ${kodeT({ connected: '已连接', connecting: '连接中 |

## 需人工判断的中文字符串

| 文件 | 行 | 文本 |
| --- | --- | --- |
| src/agent-client/bots-page.js | 180 |  ${cronLabel(routine.cron)}${routine.wecom_chat_id ? kodeT(' · 同步到企微 {name}', { name: routine.wecom_chat_id }) : ''} |
| src/agent-client/bots-page.js | 257 |  : ''}。你会通过看板管理任务，清晰简洁地向用户汇报进展，并在遇到重要决策或风险时主动询问用户。 |
| src/agent-client/bot-profile.js | 2197 |  : mcpCount > 0 ? `${mcpCount} 项关联` :  |
| src/agent-client/mentions.js | 569 |  ? (isRemote ? `远程伙伴 · ${data.node}` :  |
| src/agent-client/composer.js | 262 |  ? `${who} 未能接收：${receipt.detail \|\|  |
| src/agent-client/composer.js | 261 |  ? `已派发给 ${who}（${receipt.detail \|\|  |
| src/agent-client/mentions.js | 570 |  ? `远程机器 (${transportLabel(data.transport)}${data.online ===  |
| src/agent-client/shared-conversation.js | 43 |  }, `可选：${(choices.length ? choices.map(choice => choice.label) : spec.items.oneOf.map(choice => choice.title ?? choice.const)).join( |
| src/agent-client/worktrees-page.js | 232 |  · ${wt.dirty_count > 0 ? kodeT('{n} 处未提交', { n: wt.dirty_count }) : kodeT('含未提交改动')} |
| src/agent-client/session-panel.js | 64 | ${Math.floor(hours / 24)} 天前 |
| src/agent-client/remote-device-conversation.js | 442 | ${[labels[0], ...labels.slice(1).map(stripShared)].join('，')}${ranked.length > 3 ? '等' : ''} |
| src/agent-client/remote-device-conversation.js | 805 | ${att.kind === 'image' ? '图片' : '文件'} · ${att.name} |
| src/agent-client/session-appearance.js | 366 | ${bot.name} · ${backgroundOnly ? '生成头像背景' : '生成头像与背景'} |
| src/agent-client/agent-appearance-and-model.js | 343 | ${bot.name} · 伙伴（${base.name}） |
| src/agent-client/capability-hub.js | 384 | ${bot.name} 失败：${syncErr}（点击重试） |
| src/agent-client/mentions.js | 318 | ${botCount} 伙伴 |
| src/agent-client/capability-hub.js | 66 | ${botName(conflict.botId)} 私有目录已有${conflict.existingSource \|\| '本地技能'}  |
| src/agent-client/capability-hub.js | 690 | ${botScopedCount} 项按伙伴隔离 |
| src/agent-client/workspace-sidebar.js | 1634 | ${branch.ref.startsWith('refs/remotes/') ? '远端' : '本地'} · ${branch.commit.slice(0,8)} |
| src/agent-client/subagents-pill.js | 187 | ${cliSubagentEntries.length} 个 Subagent |
| src/agent-client/bots-page.js | 209 | ${conns ? kodeT('已接 {n} 个连接器 · ', { n: conns }) : ''}${open ? kodeT('跟踪 {n} 个任务 · ', { n: open }) : ''}${watches ? kodeT('关注与定时 {n} 项 · ', { n: watches }) : ''}${kodeT('{n} 个会话', { n: bot.sessions?.length ?? 0 })} |
| src/agent-client/remote-device-conversation.js | 187 | ${displayName} · 失败 |
| src/agent-client/remote-device-conversation.js | 187 | ${displayName} · 运行中 |
| src/agent-client/capability-hub.js | 688 | ${enabledPkgs.length} 个启用插件 |
| src/agent-client/remote-device-conversation.js | 420 | ${entry.messageCount} 条消息 |
| src/agent-client/bot-profile.js | 2269 | ${entry.name} 子会话与定时 Watch 继承 |
| src/agent-client/bot-profile.js | 2300 | ${entry.skills.length} Skills · 全局生效（普通工作区与全部伙伴共享）；如需对「${bot.name}」单独控制，请前往插件中心切为「仅指定伙伴」。 |
| src/agent-client/remote-device-conversation.js | 419 | ${entry.toolCount} 次工具调用 |
| src/agent-client/helpers.js | 159 | ${files[0]} 等 ${files.length} 个文件 |
| src/agent-client/cli-access-ui.js | 228 | ${hostName}（${host}） · SSH 主机 |
| src/agent-client/session-panel.js | 64 | ${hours} 小时前 |
| src/agent-client/cli-access-ui.js | 255 | ${info?.acceptsCallbackUrl ? '授权码或回调链接' : '授权码'}只提交到 ${hostName}，不会保存在 Kode 中。 |
| src/agent-client/workspace-sidebar.js | 1633 | ${info?.branch \|\| '分离的 HEAD'} · ${info?.commit?.slice(0,8) ?? ''} |
| src/agent-client/cli-access-ui.js | 102 | ${intent === 'install' ? '安装' : '登录'} ${profile.name} |
| src/agent-client/capability-hub.js | 540 | ${item.name} 全局生效 |
| src/agent-client/capability-hub.js | 584 | ${item.name} 子会话与定时 Watch 继承 |
| src/agent-client/capability-hub.js | 348 | ${item.name} 子会话与定时 Watch 继承开关 |
| src/agent-client/capability-hub.js | 317 | ${item.name} 安装作用域 |
| src/agent-client/account-devices.js | 830 | ${kodeT(error.source === 'account_relay' ? 'Kode 账号' : '同步服务')} · ${kodeT(deviceStateLabel[error.code] \|\| deviceStateLabel.degraded)} |
| src/agent-client/remote-device-conversation.js | 441 | ${labels[0]}并${stripShared(labels[1])} |
| src/agent-client/session-panel.js | 62 | ${minutes} 分钟前 |
| src/agent-client/integration-hub.js | 750 | ${name}：${row.name} ${kodeT(MCP_TAG_ACTIONS[tag])}，${reading ? kodeT('正在刷新状态') : hint} |
| src/agent-client/integration-hub.js | 738 | ${name}：${row.name} ${kodeT(pending ? '登录中' : failure ? '登录失败，重试登录' : '需要登录，点击登录')} |
| src/agent-client/helpers.js | 86 | ${nav.entries[nav.index].source === 'draft' ? '已删除草稿' : '历史消息'} ${nav.index + 1}/${nav.entries.length} |
| src/agent-client/mentions.js | 435 | ${node.name} · 远程伙伴 |
| src/agent-client/mentions.js | 462 | ${node.name} · 远程会话 |
| src/agent-client/mentions.js | 473 | ${node.name} · 远程会话 |
| src/agent-client/mentions.js | 447 | ${node.name} · 远程工作区 |
| src/agent-client/mentions.js | 487 | ${node.name} · 远程机器 |
| src/agent-client/bots-page.js | 153 | ${plugin.name}（仅限指定伙伴） |
| src/agent-client/bots-page.js | 153 | ${plugin.name}（全局继承） |
| src/agent-client/bots-page.js | 383 | ${pluginCount} 插件 |
| src/agent-client/wecom-settings.js | 126 | ${row.bot_id} · ${kodeT({ connected: '已连接', connecting: '连接中', disconnected: '已断开', error: '连接失败', delivery_error: '投递失败' }[row.phase] ?? '未连接')}${row.last_mention ? kodeT(' · 最近收到 {time}', { time: new Date(row.last_mention.at).toLocaleString() }) : ''} |
| src/agent-client/subagents-pill.js | 185 | ${runningSessions}/${sessionEntries.length} 个子会话运行中 |
| src/agent-client/subagents-pill.js | 186 | ${runningSessions}/${sessionEntries.length} 子会话 |
| src/agent-client/subagents-pill.js | 187 | ${runningSubagents}/${cliSubagentEntries.length} 个 Subagent 运行中 |
| src/agent-client/agent-appearance-and-model.js | 1367 | ${sandboxMatchDetail} → ${winnerArtwork?.name ?? kodeT('默认图标')} |
| src/agent-client/agent-appearance-and-model.js | 66 | ${selected?.name ?? '默认图标'}的背景预览 |
| src/agent-client/workspace-sidebar.js | 1059 | ${selector}{font-size:0;visibility:hidden}${selector}::after{content:${cssString(kodeT('已保存'))};font-size:12px;visibility:visible} |
| src/agent-client/subagents-pill.js | 185 | ${sessionEntries.length} 个子会话 |
| src/agent-client/subagents-pill.js | 186 | ${sessionEntries.length} 子会话 |
| src/agent-client/worktrees-page.js | 497 | ${shortenWorktreePath(repoPath)}（共 ${item.nonPrimary.length} 个独立 Worktree） |
| src/agent-client/capability-hub.js | 483 | ${skill.name \|\| skill.slug} 子会话与定时 Watch 继承 |
| src/agent-client/capability-hub.js | 689 | ${sources.length} 个来源 |
| src/agent-client/agent-appearance-and-model.js | 141 | ${target?.profile?.name ?? 'Agent'} 默认外观 |
| src/agent-client/remote-device-conversation.js | 443 | ${title} · ${items.length} 次调用 |
| src/agent-client/session-panel.js | 555 | ${typeLabel} · ${item.status === 'needs_user' ? '待你处理' : item.status === 'in_progress' ? '进行中' : '计划中'} |
| src/agent-client/mentions.js | 319 | ${wsCount} 工作区 |
| src/agent-client/cli-access-ui.js | 231 | ) ? `安装 ${profile.name} CLI` : `登录 ${profile.name}`, className:  |
| src/agent-client/bot-connectors.js | 730 | , { action: 'connector_test', id: conn.id }, kodeT('已向「{name}」发送测试触发事件，请留意看板或主对话。', { name: bot.name })) }, busy ===  |
| src/agent-client/agent-controls.js | 44 | : `dsh 模式：${label(roster.find(p => p.id === current))}`,  |
| src/agent-client/capability-hub.js | 572 | : `为 ${bot.name} ${checked ?  |
| src/agent-client/capability-hub.js | 367 | : `为 ${item.name} 选择安装伙伴`,  |
| src/agent-client/agent-controls.js | 15 | : agent ? `Agent：${label}` : `模型：${label}`,  |
| src/agent-client/bot-profile.js | 2195 | MCP 授权（${agentLabel}） |
| src/agent-client/capability-hub.js | 633 | MCP: ${item.mcp.length} 项待检测 |
| src/agent-client/capability-hub.js | 630 | MCP: ${pendingMcpCount} 项待授权 |
| src/agent-client/capability-hub.js | 1354 | ★ ${skill.stars ?? 0} · 下载 ${(skill.downloads ?? 0).toLocaleString()} · SkillHub |
| src/agent-client/bot-profile.js | 2274 | 「${bot.name}」是最后一个伙伴，移出后将停用「${entry.name}」，确认？ |
| src/agent-client/capability-hub.js | 407 | 「${botName}」操作失败：${msg} |
| src/agent-client/bot-profile.js | 2111 | 「${entry.name}」已关闭子会话 / 定时 Watch 继承（仅主对话生效）。 |
| src/agent-client/bot-profile.js | 2110 | 「${entry.name}」已开启子会话 / 定时 Watch 继承。 |
| src/agent-client/capability-hub.js | 887 | 「${item.name}」已停用（已保留上次伙伴勾选记录）。 |
| src/agent-client/capability-hub.js | 884 | 「${item.name}」已切换为全局生效（普通工作区与全部伙伴共享）。 |
| src/agent-client/capability-hub.js | 886 | 「${item.name}」已更新为仅指定伙伴生效（普通工作区不加载）。 |
| src/agent-client/capability-hub.js | 85 | 「${names}」有运行中的主对话：新会话将立即生效，当前主对话需重载会话进程后加载最新插件。 |
| src/agent-client/bots-page.js | 420 | 专属插件：${plugin.name} |
| src/agent-client/bot-profile.js | 2225 | 为${bot.name}添加插件 |
| src/agent-client/helpers.js | 126 | 主机返回了无效响应（HTTP ${response.status ?? '未知'}），请检查连接后重试。 |
| src/agent-client/capability-hub.js | 816 | 主机：${row.name} |
| src/agent-client/capability-hub.js | 53 | 仅 ${botCount} 位伙伴 · 普通工作区不加载 |
| src/agent-client/bot-profile.js | 2180 | 仅对「${bot.name}」生效；普通工作区只加载全局能力，不加载伙伴专属插件。 |
| src/agent-client/bot-profile.js | 2287 | 从 ${bot.name} 移出 ${entry.name} |
| src/agent-client/mentions.js | 577 | 伙伴: ${data.bots} |
| src/agent-client/session-appearance.js | 352 | 伙伴使用的 Agent（${bot.backend_key}）在这台电脑的 dsh 里不可用 |
| src/agent-client/bots-page.js | 257 | 你是「${cleanName}」${cleanTagline ?  |
| src/agent-client/remote-device-conversation.js | 11 | 信号 ${value} |
| src/agent-client/capability-hub.js | 558 | 全局生效中，点击切换为仅对 ${bot.name} 生效 |
| src/agent-client/capability-hub.js | 557 | 全局生效中，点击切换为仅面向 ${bot.name} 启用 ${item.name} |
| src/agent-client/mentions.js | 471 | 共 ${node.session_count \|\| matchedSessions.length} 个会话 |
| src/agent-client/mentions.js | 156 | 共 ${sessions.length} 个会话 · 按 Tab 或点击查看全部 |
| src/agent-client/bot-profile.js | 2221 | 关闭右侧滑块仅将插件从「${bot.name}」移出，不影响其他伙伴；普通工作区不加载伙伴专属插件。 |
| src/agent-client/bot-profile.js | 2605 | 删除伙伴「${bot.name}」 |
| src/agent-client/capability-hub.js | 621 | 单体技能 · ${item.origin \|\| 'SkillHub'} |
| src/agent-client/remote-device-conversation.js | 946 | 发送到 ${device.name \|\| device.device_id} |
| src/agent-client/capability-hub.js | 410 | 取消最后一个伙伴后将停用「${item.name}」（不删除来源仓库），确认？ |
| src/agent-client/bot-profile.js | 2262 | 同时装于：${others.join('、')} |
| src/agent-client/remote-device-conversation.js | 10 | 命令第 ${n} 行 |
| src/agent-client/cli-access-ui.js | 259 | 在 ${hostName} 上操作；完成后返回此处验证。 |
| src/agent-client/bot-connectors.js | 405 | 在企微后台「智能机器人」里选 API 模式 → 长连接，复制 Bot ID 和 Secret 填到这里。一个企微机器人对应一个伙伴；它所在的单聊和群都会转给这个伙伴，回复也由它发出。 |
| src/agent-client/bot-profile.js | 2234 | 安装给${bot.name} |
| src/agent-client/memory-audit.js | 265 | 审计确认正文重复，保留 ${keep.id} |
| src/agent-client/remote-device-conversation.js | 23 | 展开 ${n} 行 |
| src/agent-client/remote-device-conversation.js | 22 | 展开剩余 ${n} 行 |
| src/agent-client/mentions.js | 155 | 展开更多会话 (+${hiddenCount}) |
| src/agent-client/mentions.js | 470 | 展开更多远程会话 (+${hidden}) |
| src/agent-client/mentions.js | 578 | 工作区: ${data.workspaces} |
| src/agent-client/capability-hub.js | 1103 | 已为「${ok.map(b => b.name).join('、')}」重载会话进程。 |
| src/agent-client/bot-profile.js | 2099 | 已仅面向「${bot.name}」安装插件「${item.name}」（普通工作区不加载）。 |
| src/agent-client/bot-profile.js | 2154 | 已停用「${pkg.displayName \|\| pkg.name \|\| packageKey}」（已保留原生效作用域）。 |
| src/agent-client/capability-hub.js | 1046 | 已停用「${pkg.displayName \|\| pkg.name \|\| packageKey}」（已保留原生效作用域）。 |
| src/agent-client/capability-hub.js | 1002 | 已停用并移除技能「${name \|\| slug}」。 |
| src/agent-client/bot-profile.js | 2089 | 已取消最后一个伙伴并停用「${entry.name}」。 |
| src/agent-client/bot-profile.js | 2153 | 已启用「${pkg.displayName \|\| pkg.name \|\| packageKey}」（保持原生效作用域）。 |
| src/agent-client/capability-hub.js | 1046 | 已启用「${pkg.displayName \|\| pkg.name \|\| packageKey}」（保持原生效作用域）。 |
| src/agent-client/capability-hub.js | 1086 | 已完成 ${sources.length} 个插件来源的同步。 |
| src/agent-client/remote-device-conversation.js | 418 | 已完成，用时 ${formatRemoteDuration(entry.durationMs)} |
| src/agent-client/bot-profile.js | 2078 | 已将「${entry.name}」从「${bot.name}」移出（不影响其他伙伴）。 |
| src/agent-client/capability-hub.js | 1002 | 已更新技能「${name \|\| slug}」的伙伴分配。 |
| src/agent-client/capability-hub.js | 476 | 已有 ${provider} |
| src/agent-client/bot-profile.js | 2121 | 已清理重复技能副本「${conflict.skillSlug}」，统一使用插件版本。 |
| src/agent-client/capability-hub.js | 1070 | 已清理重复技能副本「${conflict.skillSlug}」，统一使用插件版本。 |
| src/agent-client/bot-profile.js | 1412 | 已由插件 ${pluginProvider} 提供 |
| src/agent-client/bot-profile.js | 1412 | 已由插件 ${pluginProvider} 提供 |
| src/agent-client/bot-profile.js | 1425 | 已由插件 ${pluginProvider} 提供，无需重复安装 |
| src/agent-client/capability-hub.js | 1345 | 已装: ${existing.botIds.length} 伙伴 ▾ |
| src/agent-client/bot-profile.js | 2143 | 已重新启用「${pkg.displayName \|\| pkg.name \|\| packageKey}」（保持伙伴级作用域）。 |
| src/agent-client/bot-profile.js | 2235 | 所有已登记插件均已对「${bot.name}」生效。 |
| src/agent-client/bot-profile.js | 1031 | 打开 ${row.bot.name} 设置 |
| src/agent-client/bot-profile.js | 1032 | 打开 ${row.bot.name} 设置 |
| src/agent-client/agent-appearance-and-model.js | 326 | 打开伙伴 ${bot.name} 设置 |
| src/agent-client/capability-hub.js | 950 | 技能「${name \|\| slug}」已切换为全局生效（普通工作区与全部伙伴共享）。 |
| src/agent-client/capability-hub.js | 948 | 技能「${name \|\| slug}」已切换为全局生效，但部分伙伴旧副本清理失败，可单独重试。 |
| src/agent-client/cli-access-ui.js | 232 | 授权目标：${targetDescription}。${host === 'local' ? '只会在此计算机执行。' : '不会改用此计算机执行。'}${target.sessionId ? '当前会话与输入草稿会保留。' : ''} |
| src/agent-client/capability-hub.js | 1352 | 插件 ${providerNames[0]} 已内置 |
| src/agent-client/mentions.js | 154 | 更多匹配会话 (+${hiddenCount}) |
| src/agent-client/session-messaging.js | 214 | 未送达：${deliveryStatusLabels[status] ?? '通信未成功'} |
| src/agent-client/capability-hub.js | 619 | 来源: ${item.sourceId} |
| src/agent-client/attachment-previews.js | 80 | 查看 ${item.name} |
| src/agent-client/composer.js | 259 | 正在派发给 ${who}… |
| src/agent-client/composer.js | 263 | 派发失败：${receipt.error} |
| src/agent-client/composer.js | 255 | 派发给 ${who} |
| src/agent-client/input-presentation.js | 127 | 清空会话失败（HTTP ${response.status ?? '未知'}），请重试。 |
| src/agent-client/capability-hub.js | 387 | 点击仅面向「${bot.name}」安装 ${item.name}（普通工作区不加载） |
| src/agent-client/capability-hub.js | 386 | 点击将 ${item.name} 从「${bot.name}」移出 |
| src/agent-client/capability-hub.js | 495 | 确认安装 (${botIds.length}) |
| src/agent-client/agy-mcp-terminal.js | 89 | 若 agy 询问是否信任目录，可确认这次授权的临时空目录。在 /plugin 的 Installed 列表中展开插件，选择 Sign in。若未进入列表，输入 /plugin。 |
| src/agent-client/agent-appearance-and-model.js | 327 | 设置 ${profile.name} 的头像与背景 |
| src/agent-client/remote-device-conversation.js | 950 | 输入消息发送到 ${device.name \|\| device.device_id}…（Enter 发送，Shift+Enter 换行） |
| src/agent-client/mentions.js | 326 | 远程 · ${bot.node_name} |
| src/agent-client/mentions.js | 572 | 远程会话 · ${data.node} |
| src/agent-client/mentions.js | 571 | 远程工作区 · ${data.node} |
| src/agent-client/remote-device-conversation.js | 12 | 退出码 ${value} |
| src/agent-client/capability-hub.js | 430 | 选择 ${skill.name \|\| skill.slug} 安装范围 |
| src/agent-client/capability-hub.js | 1000 | 部分伙伴更新「${name \|\| slug}」失败，已保留成功项并可单独点击重试。 |
| src/agent-client/cli-access-ui.js | 99 | 重试检查 ${profile.name} 登录状态 |

## 伙伴模板资产

`assets/bot-templates.json` 的 `name` / `tagline` / `glyph` / `skills[].description` / `routines[].name`
是卡片、徽章与下拉里的展示文案，收录在同一张字典里（`glyph` 用短字母或汉字徽章）；
`persona`、`instructions`、`cron` 与 Host 数据不是界面文案。`i18n:check` 会拒绝新增模板时漏配翻译。

| 字段 | 文案 | 状态 |
| --- | --- | --- |
| templates.name | 代码审查员 | 已收录 |
| templates.tagline | 逐条审 PR，指出风险并给出可执行的修改建议 | 已收录 |
| templates.glyph | 审 | 已收录 |
| templates.skills.description | 系统化代码审查：安全、性能、可维护性、正确性与测试 | 已收录 |
| templates.skills.description | 按 Conventional Commits 生成中英文提交信息 | 已收录 |
| templates.name | 项目跟进 | 已收录 |
| templates.tagline | 盯进度、排任务、汇总汇报，有事主动同步你 | 已收录 |
| templates.skills.description | 管理项目、任务和优先级，跟踪进度与截止日期 | 已收录 |
| templates.skills.description | 提取会议要点，生成纪要并识别待办与责任人 | 已收录 |
| templates.name | 周报助手 | 已收录 |
| templates.tagline | 把零散记录整理成结构清晰的周报和复盘 | 已收录 |
| templates.glyph | 周 | 已收录 |
| templates.skills.description | 撰写结构清晰的中文周报与工作复盘 | 已收录 |
| templates.skills.description | 总结会议纪要、追踪待办事项 | 已收录 |
| templates.name | 调研员 | 已收录 |
| templates.tagline | 多源检索与交叉验证，交付带引用的调研报告 | 已收录 |
| templates.glyph | 研 | 已收录 |
| templates.skills.description | 多源深度研究，交付带引用的报告 | 已收录 |
| templates.name | 测试守门员 | 已收录 |
| templates.tagline | 补齐单元与接口测试，守住回归 | 已收录 |
| templates.glyph | 测 | 已收录 |
| templates.skills.name | 单元测试工匠 | 已收录 |
| templates.skills.description | 为已有代码补齐可运行的单元测试 | 已收录 |
| templates.skills.description | REST/GraphQL 接口测试自动化 | 已收录 |
| templates.name | 文档写手 | 已收录 |
| templates.tagline | 按读者写方案、说明和技术文档 | 已收录 |
| templates.glyph | 文 | 已收录 |
| templates.skills.name | 文档写作 | 已收录 |
| templates.skills.description | 按读者与目的写出结构清晰的各类文档 | 已收录 |
| templates.skills.name | 技术表达 | 已收录 |
| templates.skills.description | 把技术内容写给具体的人看并得到回应 | 已收录 |
| routines.name | 每日站会 | 已收录 |
| routines.when | 每个工作日 09:00 | 已收录 |
| routines.summary | 汇总昨天的进展、今天的计划和阻塞 | 已收录 |
| routines.name | 每周项目简报 | 已收录 |
| routines.when | 每周五 17:00 | 已收录 |
| routines.summary | 本周进展、关键变化、风险阻塞和待决策事项 | 已收录 |
| routines.name | 等你回复的事 | 已收录 |
| routines.when | 每个工作日 10:00 和 16:00 | 已收录 |
| routines.summary | 列出在等你回复或决定的事，没有就不打扰 | 已收录 |
| routines.name | 卡点巡检 | 已收录 |
| routines.when | 工作日 11:00–17:00 每两小时 | 已收录 |
| routines.summary | 检查进行中的任务，卡住的主动跟进 | 已收录 |

## SSH 部署进度与错误文案

`src/remote-deploy.js` / `src/remote-install.mjs` / `src/project-hosts.js` 的进度 message 与错误
字符串经事件流到 Client，作为 `job.steps[].message` / `error.message` 在 children 路径显示。
Host 字符串保持原样（协议/日志/测试契约不变），只在字典里精确命中翻译；`i18n:check` 会拒绝漏配。

| 文件 | 文案 | 状态 |
| --- | --- | --- |
| src/remote-deploy.js | 请输入主机名称和有效 SSH 地址。 | 已收录 |
| src/remote-deploy.js | SSH 端口必须在 1–65535 之间。 | 已收录 |
| src/remote-deploy.js | 无效 SSH 配置路径。 | 已收录 |
| src/remote-deploy.js | 部署超时。 | 已收录 |
| src/remote-deploy.js | 部署安装包中包含不支持的符号链接。 | 已收录 |
| src/remote-deploy.js | 安装包校验失败。 | 已收录 |
| src/remote-deploy.js | 远端需要 curl 下载 Node.js。 | 已收录 |
| src/remote-deploy.js | Node.js 校验失败。 | 已收录 |
| src/remote-deploy.js | 请先更新本机 Kode 服务，以支持自动配对 SSH 主机。 | 已收录 |
| src/remote-deploy.js | 连接 SSH 并检查远端系统 | 已收录 |
| src/remote-deploy.js | 远端服务健康检查失败。 | 已收录 |
| src/remote-deploy.js | 远端服务未返回有效的连接信息。 | 已收录 |
| src/remote-deploy.js | 远端服务已就绪 | 已收录 |
| src/remote-deploy.js | 准备与远端系统匹配的服务和插件 | 已收录 |
| src/remote-deploy.js | 上传服务安装包 | 已收录 |
| src/remote-deploy.js | 安装包上传完成 | 已收录 |
| src/remote-deploy.js | 保存主机并检查连接 | 已收录 |
| src/remote-deploy.js | 会话服务已配对 | 已收录 |
| src/remote-deploy.js | 检查 Node.js 运行环境 | 已收录 |
| src/remote-install.mjs | 部署已取消。 | 已收录 |
| src/remote-install.mjs | 远端 Kode 服务健康检查失败。 | 已收录 |
| src/remote-install.mjs | 远端 dsh 认证失败。 | 已收录 |
| src/remote-install.mjs | 远端 dsh 尚未就绪。 | 已收录 |
| src/remote-install.mjs | 远端进程身份不匹配，未停止该进程。 | 已收录 |
| src/remote-install.mjs | 远端服务尚未结束，请稍后重试。 | 已收录 |
| src/remote-install.mjs | 安装官方 dsh 和 Kode 插件依赖 | 已收录 |
| src/remote-install.mjs | 依赖安装失败；详细信息保存在 ~/.local/share/kode/dsh-host/state/install.log。 | 已收录 |
| src/remote-install.mjs | 运行依赖已安装 | 已收录 |
| src/remote-install.mjs | 共享 Kode 后端连接配置缺失。 | 已收录 |
| src/remote-install.mjs | 远端 dsh 启动超时；请查看 ~/.local/share/kode/dsh-host/state/web.log。 | 已收录 |
| src/remote-install.mjs | 此主机已有部署任务，请稍后重试。 | 已收录 |
| src/remote-install.mjs | Node.js 运行环境已就绪 | 已收录 |
| src/remote-install.mjs | 复用已安装的服务 | 已收录 |
| src/remote-install.mjs | 远端服务正在运行 | 已收录 |
| src/remote-install.mjs | 健康检查通过 | 已收录 |
| src/remote-install.mjs | 远端服务无响应，无法确认是否有运行中会话，未覆盖原有服务；请查看 ~/.local/share/kode/dsh-host/state/web.log 与远端进程状态，或结束远端会话后重试部署。 | 已收录 |
| src/remote-install.mjs | 远端有运行中或排队的会话，请在其结束后重试。 | 已收录 |
| src/remote-install.mjs | 远端会话已开始运行，安装包已准备，服务未重启；请在其结束后重试。 | 已收录 |
| src/remote-install.mjs | 连接共享 Kode 后端并启动 dsh | 已收录 |
| src/remote-install.mjs | 服务已启动 | 已收录 |
| src/remote-install.mjs | 检查远端认证、插件和会话接口 | 已收录 |
| src/project-hosts.js | 请更新并重新配对此 SSH 主机，以使用本机 Kode 的 Agent 配置。 | 已收录 |
| src/project-hosts.js | 请粘贴远端 dsh 输出的本机 HTTP 访问链接，连接只通过 SSH。 | 已收录 |
| src/project-hosts.js | 访问链接需要包含 token，请复制远端 dsh 输出的完整链接。 | 已收录 |
| src/project-hosts.js | SSH 连接超时，请检查 SSH 配置及远端 dsh。 | 已收录 |
| src/project-hosts.js | 此计算机 | 已收录 |
| src/project-hosts.js | 连接失败，点击重试 | 已收录 |
| src/project-hosts.js | 已保存的会话 | 已收录 |
| src/project-hosts.js | 找不到此次服务重启，请重新连接。 | 已收录 |
| src/project-hosts.js | 配置过长。 | 已收录 |
| src/project-hosts.js | 主机不存在，请刷新后重试。 | 已收录 |
| src/project-hosts.js | 服务正在准备重启，请稍候。 | 已收录 |
| src/project-hosts.js | 请求已取消，服务未重启。 | 已收录 |
| src/project-hosts.js | 请返回此计算机后添加或部署 SSH 主机。 | 已收录 |
| src/project-hosts.js | 部署任务不存在。 | 已收录 |
| src/project-hosts.js | 历史会话不属于此主机，请刷新列表。 | 已收录 |
| src/project-hosts.js | 请先切换到此计算机，再编辑当前主机。 | 已收录 |
| src/project-hosts.js | 请先切换到此计算机，再移除当前主机。 | 已收录 |
| src/project-hosts.js | 无效会话或项目。 | 已收录 |
| src/project-hosts.js | 未知项目操作。 | 已收录 |
| src/project-hosts.js | 部署任务不存在，请重新连接。 | 已收录 |
| src/project-hosts.js | 已有多个主机正在部署，请稍后重试。 | 已收录 |
| src/project-hosts.js | 主机已连接，可以选择远端项目 | 已收录 |
| src/project-hosts.js | 部署已取消；已下载的资源可在重试时复用。 | 已收录 |
| src/project-hosts.js | 远端主机不存在。 | 已收录 |
| src/project-hosts.js | 远端 dsh 认证失败，服务重启后请更新访问链接。 | 已收录 |
| src/project-hosts.js | 远端 dsh 需要安装同版本 @kode/dsh 插件，请先完成远端配置。 | 已收录 |
| src/project-hosts.js | 请求过大 | 已收录 |
| src/project-hosts.js | SSH 连接已断开，请重新连接。 | 已收录 |
| src/project-hosts.js | 请从本机 dsh 重新连接此主机。 | 已收录 |
| src/project-hosts.js | 请先更新远端 Kode 插件，以支持按职责编排或指定推理强度。 | 已收录 |
| src/project-hosts.js | 远端操作失败。 | 已收录 |
| src/project-hosts.js | 远端目录不可用，请更新 Kode 插件。 | 已收录 |

## 不属于 Client 字典的文案（走查边界）

以下文案不经过 `h` / `kodeT`，因此不随界面语言切换；改动它们属于独立的协议或
Host 侧本地化工作，不应塞进 `messages.json`。

| 位置 | 类别 | 原因 |
| --- | --- | --- |
| `src/native-commands.js`、`src/codex-session.js`、`src/codex-goal.js`、`src/agent-runtime.js`、`src/acp-session.js` | 命令描述、hint、命令结果与错误 | DSH 命令注册表在注册时读取一次文案；切换语言需重新注册或改走渲染期 `t` |
| `src/host.js`、`src/mcp.js`、`src/integration-api.js`、`src/tapd-bridge.js`、`src/wecom-bridge.js` | 工具与参数 `description` | 发给 LLM 的 tool schema，属于协议数据 |
| `src/bot-connectors.js`、`src/bot-voice.js`、`src/bot-tools.js`、`assets/bot-templates.json` | 伙伴提示词、模板、语气预设 | LLM 输入，语言由用户配置而非界面语言决定 |
| `src/wecom-reply-stream.js`、`src/wecom-bridge.js` | 外发消息模板 | 企业微信消息正文，收件人语言不等于界面语言 |
| `src/session-notifications.js`、`src/desktop-shell.js` | 系统通知标题 | Host 侧 OS 通知，不走 Client 字典 |
| `src/*.js` 的 `throw new Error(...)` / `{ error }` | API 错误 | 经 REST 传到 Client，多数显示为 `error.message`，需单独按 API 边界本地化 |
| `packages/chat/client.js`、`packages/browser/client.js`、`packages/directory-browse/client.js` | 上游字典 | DSH 官方包自带多语言资源，不应改写 |
| `test/*.test.js` | 中文断言 | 既有行为契约，不是产品文案 |
