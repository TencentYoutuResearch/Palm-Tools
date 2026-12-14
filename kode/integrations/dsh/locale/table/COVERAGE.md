# Client UI 文案本地化走查

本文件由 `npm run i18n:report` 生成。扫描 `src/agent-client.js` 与 `src/agent-client/*.js`
中带中文的字符串字面量（已排除注释），与 `messages.json` 对照。收进字典的文案在渲染时
由 `h` 包装按当前语言翻译；未收录的文案保持原样（即中文）。

- 字典收录源文案：**1982** 条（其中带占位符的模板 key 217 条）
- 尚未收录的 UI 文案：**143** 条（出现 149 次）
- 需人工判断的中文字符串：**132** 条（出现 133 次）
- 其中仍是模板串（`${…}`）：**128** 条（出现 129 次）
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
| src/agent-client/bot-profile.js | 36 / 36 |
| src/agent-client/delegation-settings.js | 24 / 28 |
| src/agent-client/session-panel.js | 16 / 16 |
| src/agent-client/host-settings.js | 13 / 14 |
| src/agent-client/desktop-panels.js | 10 / 10 |
| src/agent-client/mentions.js | 9 / 9 |
| src/agent-client/settings-page.js | 9 / 9 |
| src/agent-client/agy-mcp-terminal.js | 8 / 8 |
| src/agent-client/integration-hub.js | 8 / 8 |
| src/agent-client/composer.js | 6 / 6 |
| src/agent-client/attachment-previews.js | 1 / 2 |
| src/agent-client/cli-access-ui.js | 2 / 2 |
| src/agent-client/workspace-sidebar.js | 1 / 1 |

## 未收录文案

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

- `359` 切换为分区卡片样式
- `359` 切换为置顶头像轨样式
- `579` 取消置顶
- `579` 置顶此伙伴
- `622` 已置顶伙伴快捷轨
- `1006` 身份与人设
- `1006` 个性化设置
- `1006` 运行与权限
- `1006` 自动化与看板
- `1006` 技能与高级
- `1009` 主对话还在用旧的 Agent
- `1010` 主对话还在用旧的模型
- `1011` 主对话的工作区与伙伴设置不一致
- `1012` 主对话还没收到最新的角色与连接器说明
- `1053` 动态背景
- `1053` 静态背景
- `1053` 无配套背景
- `1064` 伙伴头像与配套背景
- `1075` 还没有自定义头像。可以在 Kode 设置 → 个性化 里创建头像、动画和背景，回来就能选。
- `1088` 资料卡横幅（Banner）
- `1089` 只作用于右侧资料卡与悬浮名片的顶部横幅，不改变对话背景。
- `1094` 资料卡横幅风格
- `1096` 无横幅
- `1101` 自定义资料卡横幅颜色
- `1134` 默认工作区已改。主对话仍在旧目录，如需在新目录继续请点「在新工作区重开对话」。
- `1139` 已把最新配置同步到主对话。
- `1153` 名称、语气风格与职责说明
- `1155` 一句话定位
- `1162` 头像与对话背景
- `1163` 点一个头像就立即切换伙伴头像与配套对话背景；对话背景的关闭 / 静态 / 动态三态对所有会话共用。
- `1175` 主对话还没跟上这些设置
- `1178` 一键同步到主对话
- `1179` 这个伙伴还没有主对话，开始一次对话即可。
- `1181` 默认工作区已改
- `1182` 保存后主对话仍留在原目录；要换到新目录请重开对话。
- `1183` 在新工作区重开对话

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

### src/agent-client/delegation-settings.js

- `27` 跟随 Agent 默认
- `28` （不可用）
- `39` 绑定的 Agent 已移除，请重新选择。
- `40` 此 Agent 已不提供所选模型。
- `41` 当前推理强度不可用。
- `46` 职责名称
- `49` 职责描述
- `59` 确认删除
- `60` 取消删除
- `63` 保存职责
- `100` 职责配置读取失败，请重试。
- `115` 读取职责失败，请重试。
- `148` 保存职责失败，请重试。
- `177` 未指定 CLI
- `196` 需修复
- `208` 会话委派
- `210` 委派职责
- `211` 正在读取职责
- `213` 职责配置已更新，请重新加载后编辑。
- `214` 重新加载
- `217` 暂无委派职责
- `221` 添加职责
- `223` 新职责
- `224` 启用新职责

### src/agent-client/desktop-panels.js

- `139` 目标会话已有对话，可以打开查看。
- `139` 交接已完成，可以打开目标会话。
- `144` 未完成的交接
- `146` 待恢复：
- `147` 继续交接
- `151` 交接方式
- `152` 迁移
- `155` 目标 Agent 读取已保存的对话，整理后接手。
- `156` 当前 Agent 先运行交接技能，目标 Agent 根据交接稿继续。
- `167` 选择可用模型

### src/agent-client/host-settings.js

- `235` 空闲释放时长
- `235` 分钟
- `235` 空闲超过此时长后停止 Agent 进程，保留会话记录。
- `236` 归档保留期
- `236` 超过保留期后仍需显式执行清理才会删除记录。
- `237` 并发子会话上限
- `237` 个
- `237` 达到上限后新的子任务进入队列。
- `238` 天
- `238` 最近会话窗口
- `238` 默认列表只显示在线和该窗口内的会话。
- `259` 会话生命周期
- `260` 按空闲时长释放进程、归档旧会话；默认只归档，不删除记录。

### src/agent-client/integration-hub.js

- `176` 更新目标主机的 Kode 插件后即可打开 agy 授权终端。
- `377` 同步失败
- `383` 在 agy 原生面板中查看授权状态或登录
- `385` 打开中…
- `385` 在 agy 中授权
- `421` 启用此插件后可读取授权状态。
- `440` 同步后即可查看这些 Agent 的授权状态。
- `441` 更新并同步

### src/agent-client/mentions.js

- `327` 本地伙伴
- `450` 直接提及此远程机器（暂未发现伙伴或工作区）
- `451` 远程机器当前离线 · 仍可直接提及以告知 Agent
- `477` 远程伙伴
- `497` 远程
- `497` 机器
- `505` 远程机器 · 按 Tab 展开伙伴与工作区
- `536`  · 离线
- `536`  · 在线

### src/agent-client/session-panel.js

- `12` 定时自动化
- `12` 执行记录
- `15` 主对话
- `16` 等待确认
- `16` 委派中
- `16` 执行报错
- `60` 刚刚
- `68` 报错
- `466` 按看板状态筛选
- `488` 当前筛选状态下没有条目。
- `488` 看板暂无待办。
- `577` 回跳
- `588` 会话权限
- `590` 会话归档
- `591` 已归档
- `626` 打开共享记忆

### src/agent-client/settings-page.js

- `259` 新会话保存在 ~/.kode/codex-home，不在 Codex 桌面端显示，共享登录与配置。
- `260` 新会话保存在 ~/.kode/codebuddy-home，不在 CodeBuddy 中显示，共享登录与配置。
- `261` 新会话保存在 ~/.kode/claude-home，与 Claude Code 原生历史隔离（macOS 首次可能需重新登录）。
- `262` 新会话保存在 ~/.kode/cursor-home，与 cursor-agent CLI 历史隔离，共享配置。
- `263` 新会话保存在 ~/.gemini/kode-antigravity，与 agy CLI 历史隔离，共享登录与配置。
- `283` 独立会话存储
- `319` Agent 配置由连接此主机的 Kode 管理。
- `319` 本机 Kode 的 Agent 配置用于本机和已配对的 SSH 主机。
- `321` 检查 CLI 的主机

### src/agent-client/workspace-sidebar.js

- `208` 会话生命周期暂不可用


## 模板串（需占位字典行）

带 `${…}` 的组合串不会被 `h` 精确命中；把中文原文抽成 `kodeT('…{name}…', params)` 的
占位 key 并写进 `messages.json` 才会翻译。`npm run i18n:check` 会校验源码里每个
`kodeT` key 都有字典行。下表是仍未接入的模板串，按文件统计（完整文本见上一节）。

| 文件 | 未接入 | 示例 |
| --- | --- | --- |
| src/agent-client/integration-hub.js | 25 | 读取超时：CLI 未在 ${MCP_STATUS_TIMEOUT / 1000} 秒内返回 MCP 状态 / ${unavailable.join('、')} 暂不可选。${targetHelp} |
| src/agent-client/mentions.js | 19 | 更多匹配会话 (+${hiddenCount}) / 展开更多会话 (+${hiddenCount}) |
| src/agent-client/remote-device-conversation.js | 16 | 命令第 ${n} 行 / 信号 ${value} |
| src/agent-client/settings-page.js | 13 | : `已安装 ${current}` }, `v${current}`) : h( / : `可更新到 ${latest}` }, `↑ ${latest}`) : current && issue && h |
| src/agent-client/cli-access-ui.js | 7 | 重试检查 ${profile.name} 登录状态 / ${intent === 'install' ? '安装' : '登录'} ${profile.name} |
| src/agent-client/wecom-settings.js | 7 | 已获取 ${(res.sessions ?? []).length} 个企微会话 / 检查完成：扫描 ${res.checked_chats ?? 0} 个会话，发现 ${res.published ??  |
| src/agent-client/subagents-pill.js | 6 | ${runningSessions}/${sessionEntries.length} 个子会话运行中 / ${sessionEntries.length} 个子会话 |
| src/agent-client/agent-appearance-and-model.js | 5 | ${selected?.name ?? '默认图标'}的背景预览 / ${target?.profile?.name ?? 'Agent'} 默认外观 |
| src/agent-client/composer.js | 5 | 派发给 ${who} / 正在派发给 ${who}… |
| src/agent-client/session-panel.js | 4 | ${minutes} 分钟前 / ${hours} 小时前 |
| src/agent-client/bots-page.js | 3 |  ${cronLabel(routine.cron)}${routine.wecom_chat_id ? kodeT(' / ${conns ? kodeT('已接 {n} 个连接器 · ', { n: conns }) : ''}${open  |
| src/agent-client/helpers.js | 3 | ${nav.entries[nav.index].source === 'draft' ? '已删除草稿' : '历史消 / 主机返回了无效响应（HTTP ${response.status ?? '未知'}），请检查连接后重试。 |
| src/agent-client/workspace-sidebar.js | 3 | ${selector}{font-size:0;visibility:hidden}${selector}::after / ${info?.branch \|\| '分离的 HEAD'} · ${info?.commit?.slice(0,8) ? |
| src/agent-client/agent-controls.js | 2 | : agent ? `Agent：${label}` : `模型：${label}`,  / : `dsh 模式：${label(roster.find(p => p.id === current))}`,  |
| src/agent-client/session-appearance.js | 2 | 伙伴使用的 Agent（${bot.backend_key}）在这台电脑的 dsh 里不可用 / ${bot.name} · ${backgroundOnly ? '生成头像背景' : '生成头像与背景'} |
| src/agent-client/tapd-settings.js | 2 | 已保存并通过 ${res.verified.channel === 'mcp' ? 'TAPD MCP' : 'TAPD / 连接正常（${res.channel === 'mcp' ? 'MCP' : 'OpenAPI'}），共读取到 ${li |
| src/agent-client/account-devices.js | 1 | ${kodeT(error.source === 'account_relay' ? 'Kode 账号' : '同步服务 |
| src/agent-client/attachment-previews.js | 1 | 查看 ${item.name} |
| src/agent-client/host-settings.js | 1 | 将中断 ${warning.length} 个运行中的会话；已保存的对话和排队消息会保留。 |
| src/agent-client/input-presentation.js | 1 | 清空会话失败（HTTP ${response.status ?? '未知'}），请重试。 |
| src/agent-client/session-messaging.js | 1 | 未送达：${deliveryStatusLabels[status] ?? '通信未成功'} |
| src/agent-client/shared-conversation.js | 1 |  }, `可选：${(choices.length ? choices.map(choice => choice.lab |
| src/agent-client/worktrees-page.js | 1 |  · ${wt.dirty_count > 0 ? kodeT('{n} 处未提交', { n: wt.dirty_co |

## 需人工判断的中文字符串

| 文件 | 行 | 文本 |
| --- | --- | --- |
| src/agent-client/bots-page.js | 151 |  ${cronLabel(routine.cron)}${routine.wecom_chat_id ? kodeT(' · 同步到企微 {name}', { name: routine.wecom_chat_id }) : ''} |
| src/agent-client/bots-page.js | 238 |  : ''}。你会通过看板管理任务，清晰简洁地向用户汇报进展，并在遇到重要决策或风险时主动询问用户。 |
| src/agent-client/mentions.js | 535 |  ? (isRemote ? `远程伙伴 · ${data.node}` :  |
| src/agent-client/composer.js | 261 |  ? `${who} 未能接收：${receipt.detail \|\|  |
| src/agent-client/composer.js | 260 |  ? `已派发给 ${who}（${receipt.detail \|\|  |
| src/agent-client/mentions.js | 536 |  ? `远程机器 (${transportLabel(data.transport)}${data.online ===  |
| src/agent-client/shared-conversation.js | 39 |  }, `可选：${(choices.length ? choices.map(choice => choice.label) : spec.items.oneOf.map(choice => choice.title ?? choice.const)).join( |
| src/agent-client/wecom-settings.js | 116 |  }, `最近一次收到（${connection.last_mention.chat_type ===  |
| src/agent-client/worktrees-page.js | 127 |  · ${wt.dirty_count > 0 ? kodeT('{n} 处未提交', { n: wt.dirty_count }) : kodeT('含未提交改动')} |
| src/agent-client/session-panel.js | 63 | ${Math.floor(hours / 24)} 天前 |
| src/agent-client/remote-device-conversation.js | 433 | ${[labels[0], ...labels.slice(1).map(stripShared)].join('，')}${ranked.length > 3 ? '等' : ''} |
| src/agent-client/remote-device-conversation.js | 688 | ${att.kind === 'image' ? '图片' : '文件'} · ${att.name} |
| src/agent-client/session-appearance.js | 168 | ${bot.name} · ${backgroundOnly ? '生成头像背景' : '生成头像与背景'} |
| src/agent-client/agent-appearance-and-model.js | 180 | ${bot.name} · 伙伴（${base.name}） |
| src/agent-client/mentions.js | 316 | ${botCount} 伙伴 |
| src/agent-client/workspace-sidebar.js | 1020 | ${branch.ref.startsWith('refs/remotes/') ? '远端' : '本地'} · ${branch.commit.slice(0,8)} |
| src/agent-client/subagents-pill.js | 97 | ${cliSubagentEntries.length} 个 Subagent |
| src/agent-client/bots-page.js | 190 | ${conns ? kodeT('已接 {n} 个连接器 · ', { n: conns }) : ''}${open ? kodeT('跟踪 {n} 个任务 · ', { n: open }) : ''}${watches ? kodeT('关注与定时 {n} 项 · ', { n: watches }) : ''}${kodeT('{n} 个会话', { n: bot.sessions?.length ?? 0 })} |
| src/agent-client/remote-device-conversation.js | 178 | ${displayName} · 失败 |
| src/agent-client/remote-device-conversation.js | 178 | ${displayName} · 运行中 |
| src/agent-client/integration-hub.js | 499 | ${enabled ? '停用' : '启用'} ${name} |
| src/agent-client/remote-device-conversation.js | 411 | ${entry.messageCount} 条消息 |
| src/agent-client/remote-device-conversation.js | 410 | ${entry.toolCount} 次工具调用 |
| src/agent-client/helpers.js | 159 | ${files[0]} 等 ${files.length} 个文件 |
| src/agent-client/integration-hub.js | 398 | ${hostName ?? host ?? '本机'} 的 ${name} |
| src/agent-client/cli-access-ui.js | 228 | ${hostName}（${host}） · SSH 主机 |
| src/agent-client/session-panel.js | 63 | ${hours} 小时前 |
| src/agent-client/cli-access-ui.js | 255 | ${info?.acceptsCallbackUrl ? '授权码或回调链接' : '授权码'}只提交到 ${hostName}，不会保存在 Kode 中。 |
| src/agent-client/workspace-sidebar.js | 1019 | ${info?.branch \|\| '分离的 HEAD'} · ${info?.commit?.slice(0,8) ?? ''} |
| src/agent-client/cli-access-ui.js | 102 | ${intent === 'install' ? '安装' : '登录'} ${profile.name} |
| src/agent-client/account-devices.js | 755 | ${kodeT(error.source === 'account_relay' ? 'Kode 账号' : '同步服务')} · ${kodeT(deviceStateLabel[error.code] \|\| deviceStateLabel.degraded)} |
| src/agent-client/remote-device-conversation.js | 432 | ${labels[0]}并${stripShared(labels[1])} |
| src/agent-client/session-panel.js | 61 | ${minutes} 分钟前 |
| src/agent-client/integration-hub.js | 450 | ${name} 在各 Agent 的授权状态 |
| src/agent-client/integration-hub.js | 401 | ${name}：${row.name} ${MCP_TAG_ACTIONS[tag]}，${reading ? '正在刷新状态' : hint} |
| src/agent-client/integration-hub.js | 389 | ${name}：${row.name} ${pending ? '登录中' : failure ? '登录失败，重试登录' : '需要登录，点击登录'} |
| src/agent-client/integration-hub.js | 383 | ${name}：在 agy 中授权 ${row.name} |
| src/agent-client/integration-hub.js | 394 | ${name}：状态读取失败，重试读取 |
| src/agent-client/helpers.js | 86 | ${nav.entries[nav.index].source === 'draft' ? '已删除草稿' : '历史消息'} ${nav.index + 1}/${nav.entries.length} |
| src/agent-client/mentions.js | 401 | ${node.name} · 远程伙伴 |
| src/agent-client/mentions.js | 428 | ${node.name} · 远程会话 |
| src/agent-client/mentions.js | 439 | ${node.name} · 远程会话 |
| src/agent-client/mentions.js | 413 | ${node.name} · 远程工作区 |
| src/agent-client/mentions.js | 453 | ${node.name} · 远程机器 |
| src/agent-client/integration-hub.js | 309 | ${packages.length} 个插件 |
| src/agent-client/integration-hub.js | 453 | ${pair.profile.name} 状态读取失败：${pair.state.error} |
| src/agent-client/integration-hub.js | 452 | ${pair.profile.name} 登录失败：${pair.failure} |
| src/agent-client/settings-page.js | 288 | ${profile.name} 独立会话存储 |
| src/agent-client/wecom-settings.js | 121 | ${row.bot_id} · ${{ connected: '已连接', connecting: '连接中', disconnected: '已断开', error: '连接失败', delivery_error: '投递失败' }[row.phase] ?? '未连接'}${row.last_mention ?  |
| src/agent-client/integration-hub.js | 410 | ${row.profile} 状态读取 |
| src/agent-client/subagents-pill.js | 95 | ${runningSessions}/${sessionEntries.length} 个子会话运行中 |
| src/agent-client/subagents-pill.js | 96 | ${runningSessions}/${sessionEntries.length} 子会话 |
| src/agent-client/subagents-pill.js | 97 | ${runningSubagents}/${cliSubagentEntries.length} 个 Subagent 运行中 |
| src/agent-client/agent-appearance-and-model.js | 65 | ${selected?.name ?? '默认图标'}的背景预览 |
| src/agent-client/workspace-sidebar.js | 853 | ${selector}{font-size:0;visibility:hidden}${selector}::after{content:${cssString(kodeT('已保存'))};font-size:12px;visibility:visible} |
| src/agent-client/subagents-pill.js | 95 | ${sessionEntries.length} 个子会话 |
| src/agent-client/subagents-pill.js | 96 | ${sessionEntries.length} 子会话 |
| src/agent-client/agent-appearance-and-model.js | 100 | ${target?.profile?.name ?? 'Agent'} 默认外观 |
| src/agent-client/remote-device-conversation.js | 434 | ${title} · ${items.length} 次调用 |
| src/agent-client/session-panel.js | 478 | ${typeLabel} · ${item.status === 'needs_user' ? '待你处理' : item.status === 'in_progress' ? '进行中' : '计划中'} |
| src/agent-client/integration-hub.js | 281 | ${unavailable.join('、')} 暂不可选。${targetHelp} |
| src/agent-client/integration-hub.js | 399 | ${where} 报告了未识别的 ${row.name} 状态，点击刷新状态 |
| src/agent-client/mentions.js | 317 | ${wsCount} 工作区 |
| src/agent-client/cli-access-ui.js | 231 | ) ? `安装 ${profile.name} CLI` : `登录 ${profile.name}`, className:  |
| src/agent-client/bot-connectors.js | 719 | , { action: 'connector_test', id: conn.id }, kodeT('已向「{name}」发送测试触发事件，请留意看板或主对话。', { name: bot.name })) }, busy ===  |
| src/agent-client/agent-controls.js | 43 | : `dsh 模式：${label(roster.find(p => p.id === current))}`,  |
| src/agent-client/settings-page.js | 199 | : `可更新到 ${latest}` }, `↑ ${latest}`) : current && issue && h( |
| src/agent-client/settings-page.js | 198 | : `已安装 ${current}` }, `v${current}`) : h( |
| src/agent-client/integration-hub.js | 323 | : `更新并同步 ${source.id}`, onClick: () => void operate({ action:  |
| src/agent-client/integration-hub.js | 320 | : `查看 ${source.id} 详情`, onClick: () => openPreview(source.id) },  |
| src/agent-client/settings-page.js | 353 | : `编辑 ${p.name}`,  |
| src/agent-client/integration-hub.js | 321 | : `编辑 ${source.id}`,  |
| src/agent-client/settings-page.js | 253 | : `设置 ${profile.name} 默认模型`,  |
| src/agent-client/agent-controls.js | 15 | : agent ? `Agent：${label}` : `模型：${label}`,  |
| src/agent-client/integration-hub.js | 437 | 一键授权 ${loginable.length} 项 |
| src/agent-client/integration-hub.js | 412 | 一键授权完成：成功 ${ok.length} 项 |
| src/agent-client/helpers.js | 126 | 主机返回了无效响应（HTTP ${response.status ?? '未知'}），请检查连接后重试。 |
| src/agent-client/mentions.js | 543 | 伙伴: ${data.bots} |
| src/agent-client/session-appearance.js | 154 | 伙伴使用的 Agent（${bot.backend_key}）在这台电脑的 dsh 里不可用 |
| src/agent-client/wecom-settings.js | 119 | 伙伴绑定的机器人（${state.bots.length}） |
| src/agent-client/bots-page.js | 238 | 你是「${cleanName}」${cleanTagline ?  |
| src/agent-client/remote-device-conversation.js | 5 | 信号 ${value} |
| src/agent-client/mentions.js | 437 | 共 ${node.session_count \|\| matchedSessions.length} 个会话 |
| src/agent-client/mentions.js | 156 | 共 ${sessions.length} 个会话 · 按 Tab 或点击查看全部 |
| src/agent-client/settings-page.js | 359 | 删除 ${draft.name}？ |
| src/agent-client/settings-page.js | 210 | 到 ${outcome.to} |
| src/agent-client/remote-device-conversation.js | 820 | 发送到 ${device.name \|\| device.device_id} |
| src/agent-client/settings-page.js | 211 | 可更新到 ${outcome.latest} |
| src/agent-client/remote-device-conversation.js | 4 | 命令第 ${n} 行 |
| src/agent-client/cli-access-ui.js | 259 | 在 ${hostName} 上操作；完成后返回此处验证。 |
| src/agent-client/integration-hub.js | 389 | 在 ${name} 中登录 ${row.name} |
| src/agent-client/bot-connectors.js | 405 | 在企微后台「智能机器人」里选 API 模式 → 长连接，复制 Bot ID 和 Secret 填到这里。一个企微机器人对应一个伙伴；它所在的单聊和群都会转给这个伙伴，回复也由它发出。 |
| src/agent-client/integration-hub.js | 412 | 失败 ${failed.length} 项（${failed.map(label).join('、')}），可单独点击重试 |
| src/agent-client/host-settings.js | 118 | 将中断 ${warning.length} 个运行中的会话；已保存的对话和排队消息会保留。 |
| src/agent-client/remote-device-conversation.js | 17 | 展开 ${n} 行 |
| src/agent-client/remote-device-conversation.js | 16 | 展开剩余 ${n} 行 |
| src/agent-client/mentions.js | 155 | 展开更多会话 (+${hiddenCount}) |
| src/agent-client/mentions.js | 436 | 展开更多远程会话 (+${hidden}) |
| src/agent-client/mentions.js | 544 | 工作区: ${data.workspaces} |
| src/agent-client/tapd-settings.js | 76 | 已保存并通过 ${res.verified.channel === 'mcp' ? 'TAPD MCP' : 'TAPD OpenAPI'} 验证（可访问 ${res.verified.workspace_count ?? 0} 个项目） |
| src/agent-client/settings-page.js | 273 | 已在启动参数中自定义 ${spec.argFlag}，此开关不生效。 |
| src/agent-client/settings-page.js | 273 | 已在环境变量中自定义 ${spec.envVar}，此开关不生效。 |
| src/agent-client/remote-device-conversation.js | 409 | 已完成，用时 ${formatRemoteDuration(entry.durationMs)} |
| src/agent-client/settings-page.js | 210 | 已更新${outcome.from ?  |
| src/agent-client/wecom-settings.js | 48 | 已获取 ${(res.sessions ?? []).length} 个企微会话 |
| src/agent-client/cli-access-ui.js | 232 | 授权目标：${targetDescription}。${host === 'local' ? '只会在此计算机执行。' : '不会改用此计算机执行。'}${target.sessionId ? '当前会话与输入草稿会保留。' : ''} |
| src/agent-client/mentions.js | 154 | 更多匹配会话 (+${hiddenCount}) |
| src/agent-client/session-messaging.js | 87 | 未送达：${deliveryStatusLabels[status] ?? '通信未成功'} |
| src/agent-client/attachment-previews.js | 76 | 查看 ${item.name} |
| src/agent-client/wecom-settings.js | 58 | 检查完成：扫描 ${res.checked_chats ?? 0} 个会话，发现 ${res.published ?? 0} 条新消息 |
| src/agent-client/composer.js | 259 | 正在派发给 ${who}… |
| src/agent-client/integration-hub.js | 443 | 正在登录 ${bulk.current ?? '…'} |
| src/agent-client/wecom-settings.js | 129 | 每 ${config.poll_interval_secs ?? 30} 秒 |
| src/agent-client/composer.js | 262 | 派发失败：${receipt.error} |
| src/agent-client/composer.js | 255 | 派发给 ${who} |
| src/agent-client/input-presentation.js | 127 | 清空会话失败（HTTP ${response.status ?? '未知'}），请重试。 |
| src/agent-client/wecom-settings.js | 140 | 监听会话列表（${watched.length}） |
| src/agent-client/integration-hub.js | 324 | 移除 ${source.id} |
| src/agent-client/agent-appearance-and-model.js | 169 | 编辑伙伴 ${bot.name} |
| src/agent-client/agy-mcp-terminal.js | 89 | 若 agy 询问是否信任目录，可确认这次授权的临时空目录。在 /plugin 的 Installed 列表中展开插件，选择 Sign in。若未进入列表，输入 /plugin。 |
| src/agent-client/settings-page.js | 351 | 设置 ${p.name} 默认头像 |
| src/agent-client/agent-appearance-and-model.js | 169 | 设置 ${profile.name} 的头像与背景 |
| src/agent-client/settings-page.js | 339 | 设置 ${profile.name} 默认头像 |
| src/agent-client/integration-hub.js | 399 | 请在 ${where} 配置中完成 ${row.name} 授权，完成后点击刷新状态 |
| src/agent-client/integration-hub.js | 152 | 读取超时：CLI 未在 ${MCP_STATUS_TIMEOUT / 1000} 秒内返回 MCP 状态 |
| src/agent-client/integration-hub.js | 413 | 跳过 ${skipped.length} 项（正在登录） |
| src/agent-client/remote-device-conversation.js | 824 | 输入消息发送到 ${device.name \|\| device.device_id}…（Enter 发送，Shift+Enter 换行） |
| src/agent-client/mentions.js | 324 | 远程 · ${bot.node_name} |
| src/agent-client/mentions.js | 538 | 远程会话 · ${data.node} |
| src/agent-client/mentions.js | 537 | 远程工作区 · ${data.node} |
| src/agent-client/tapd-settings.js | 91 | 连接正常（${res.channel === 'mcp' ? 'MCP' : 'OpenAPI'}），共读取到 ${list.length} 个参与项目 |
| src/agent-client/remote-device-conversation.js | 6 | 退出码 ${value} |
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
