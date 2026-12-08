# Client UI 文案本地化走查

本文件由 `npm run i18n:report` 生成。扫描 `src/agent-client.js` 与 `src/agent-client/*.js`
中带中文的字符串字面量（已排除注释），与 `messages.json` 对照。收进字典的文案在渲染时
由 `h` 包装按当前语言翻译；未收录的文案保持原样（即中文）。

- 字典收录源文案：**1794** 条（其中带占位符的模板 key 183 条）
- 尚未收录的 UI 文案：**0** 条（出现 0 次）
- 需人工判断的中文字符串：**119** 条（出现 119 次）
- 其中仍是模板串（`${…}`）：**116** 条（出现 116 次）
- 伙伴模板资产展示文案：**38** 条（未入字典 0 条）

## 收录规则

短按钮、标签、状态、标题、设置项与错误消息直接收进 `messages.json`；渲染路径经 `h`
包装自动翻译，注册到 DSH registry 或非渲染路径的文案改用 `kodeT(...)`。带 `{name}`
占位符、模板插值、超过 80 字的说明/提示词、对象 key、比较值、通知与协议文本先列在
"需人工判断" 一节，逐条决定是否属于产品文案，避免自动改写破坏协议值。

## 按文件（未收录 UI 文案）

| 文件 | 未收录（独立 / 出现） |
| --- | --- |

## 未收录文案


## 模板串（需占位字典行）

带 `${…}` 的组合串不会被 `h` 精确命中；把中文原文抽成 `kodeT('…{name}…', params)` 的
占位 key 并写进 `messages.json` 才会翻译。`npm run i18n:check` 会校验源码里每个
`kodeT` key 都有字典行。下表是仍未接入的模板串，按文件统计（完整文本见上一节）。

| 文件 | 未接入 | 示例 |
| --- | --- | --- |
| src/agent-client/integration-hub.js | 24 | 读取超时：CLI 未在 ${MCP_STATUS_TIMEOUT / 1000} 秒内返回 MCP 状态 / ${unavailable.join('、')} 暂不可选。${targetHelp} |
| src/agent-client/remote-device-conversation.js | 17 | 命令第 ${n} 行 / 信号 ${value} |
| src/agent-client/memory-page.js | 14 | : `${count} 条待审批记忆`, title: `${count} 条待审批记忆` }, count > 99  /  ? `，能量余额 ${res.author_energy.toFixed(1)} / ${(res.max_energ |
| src/agent-client/settings-page.js | 10 | : `已安装 ${current}` }, `v${current}`) : h( / : `可更新到 ${latest}` }, `↑ ${latest}`) : current && issue && h |
| src/agent-client/cli-access-ui.js | 7 | 重试检查 ${profile.name} 登录状态 / ${intent === 'install' ? '安装' : '登录'} ${profile.name} |
| src/agent-client/wecom-settings.js | 7 | 已获取 ${(res.sessions ?? []).length} 个企微会话 / 检查完成：扫描 ${res.checked_chats ?? 0} 个会话，发现 ${res.published ??  |
| src/agent-client/git-changes.js | 6 | 确定删除未跟踪文件「${item.path}」？此操作无法撤销。 / 确定放弃「${item.path}」的未暂存修改？此操作无法撤销。 |
| src/agent-client/subagents-pill.js | 6 | ${runningSessions}/${sessionEntries.length} 个子会话运行中 / ${sessionEntries.length} 个子会话 |
| src/agent-client/agent-appearance-and-model.js | 5 | ${selected?.name ?? '默认图标'}的背景预览 / ${target?.profile?.name ?? 'Agent'} 默认外观 |
| src/agent-client/bots-page.js | 3 |  ${cronLabel(routine.cron)}${routine.wecom_chat_id ? kodeT(' / ${data.default_bot === bot.id ? kodeT('默认伙伴 · ') : ''}${conn |
| src/agent-client/helpers.js | 3 | ${nav.entries[nav.index].source === 'draft' ? '已删除草稿' : '历史消 / 主机返回了无效响应（HTTP ${response.status ?? '未知'}），请检查连接后重试。 |
| src/agent-client/workspace-sidebar.js | 3 | ${selector}{font-size:0;visibility:hidden}${selector}::after / ${info?.branch \|\| '分离的 HEAD'} · ${info?.commit?.slice(0,8) ? |
| src/agent-client/agent-controls.js | 2 | : agent ? `Agent：${label}` : `模型：${label}`,  / : `dsh 模式：${label(roster.find(p => p.id === current))}`,  |
| src/agent-client/session-appearance.js | 2 | 伙伴使用的 Agent（${bot.backend_key}）在这台电脑的 dsh 里不可用 / ${bot.name} · ${backgroundOnly ? '生成头像背景' : '生成头像与背景'} |
| src/agent-client/tapd-settings.js | 2 | 已保存并通过 ${res.verified.channel === 'mcp' ? 'TAPD MCP' : 'TAPD / 连接正常（${res.channel === 'mcp' ? 'MCP' : 'OpenAPI'}），共读取到 ${li |
| src/agent-client/host-settings.js | 1 | 将中断 ${warning.length} 个运行中的会话；已保存的对话和排队消息会保留。 |
| src/agent-client/input-presentation.js | 1 | 清空会话失败（HTTP ${response.status ?? '未知'}），请重试。 |
| src/agent-client/session-messaging.js | 1 | 未送达：${deliveryStatusLabels[status] ?? '通信未成功'} |
| src/agent-client/shared-conversation.js | 1 |  }, `可选：${(choices.length ? choices.map(choice => choice.lab |
| src/agent-client/worktrees-page.js | 1 |  · ${wt.dirty_count > 0 ? kodeT('{n} 处未提交', { n: wt.dirty_co |

## 需人工判断的中文字符串

| 文件 | 行 | 文本 |
| --- | --- | --- |
| src/agent-client/bots-page.js | 150 |  ${cronLabel(routine.cron)}${routine.wecom_chat_id ? kodeT(' · 同步到企微 {name}', { name: routine.wecom_chat_id }) : ''} |
| src/agent-client/bots-page.js | 236 |  : ''}。你会通过看板管理任务，清晰简洁地向用户汇报进展，并在遇到重要决策或风险时主动询问用户。 |
| src/agent-client/memory-page.js | 185 |  ? `，能量余额 ${res.author_energy.toFixed(1)} / ${(res.max_energy ?? maxEnergy).toFixed(0)}` :  |
| src/agent-client/shared-conversation.js | 26 |  }, `可选：${(choices.length ? choices.map(choice => choice.label) : spec.items.oneOf.map(choice => choice.title ?? choice.const)).join( |
| src/agent-client/wecom-settings.js | 116 |  }, `最近一次收到（${connection.last_mention.chat_type ===  |
| src/agent-client/remote-device-conversation.js | 708 |  }, `远端设备：${device.name \|\| device.device_id}${session.model ? ` · ${session.model}` :  |
| src/agent-client/worktrees-page.js | 127 |  · ${wt.dirty_count > 0 ? kodeT('{n} 处未提交', { n: wt.dirty_count }) : kodeT('含未提交改动')} |
| src/agent-client/remote-device-conversation.js | 427 | ${[labels[0], ...labels.slice(1).map(stripShared)].join('，')}${ranked.length > 3 ? '等' : ''} |
| src/agent-client/remote-device-conversation.js | 652 | ${att.kind === 'image' ? '图片' : '文件'} · ${att.name} |
| src/agent-client/session-appearance.js | 137 | ${bot.name} · ${backgroundOnly ? '生成头像背景' : '生成头像与背景'} |
| src/agent-client/agent-appearance-and-model.js | 180 | ${bot.name} · 伙伴（${base.name}） |
| src/agent-client/workspace-sidebar.js | 819 | ${branch.ref.startsWith('refs/remotes/') ? '远端' : '本地'} · ${branch.commit.slice(0,8)} |
| src/agent-client/subagents-pill.js | 119 | ${cliSubagentEntries.length} 个 Subagent |
| src/agent-client/bots-page.js | 190 | ${data.default_bot === bot.id ? kodeT('默认伙伴 · ') : ''}${conns ? kodeT('已接 {n} 个连接器 · ', { n: conns }) : ''}${open ? kodeT('跟踪 {n} 个任务 · ', { n: open }) : ''}${watches ? kodeT('关注与定时 {n} 项 · ', { n: watches }) : ''}${kodeT('{n} 个会话', { n: bot.sessions?.length ?? 0 })} |
| src/agent-client/remote-device-conversation.js | 178 | ${displayName} · 失败 |
| src/agent-client/remote-device-conversation.js | 178 | ${displayName} · 运行中 |
| src/agent-client/integration-hub.js | 465 | ${enabled ? '停用' : '启用'} ${name} |
| src/agent-client/remote-device-conversation.js | 405 | ${entry.messageCount} 条消息 |
| src/agent-client/remote-device-conversation.js | 404 | ${entry.toolCount} 次工具调用 |
| src/agent-client/memory-page.js | 420 | ${fact.author ?? 'unknown'} · 命中 ${fact.recall_count ?? 0} 次 |
| src/agent-client/helpers.js | 128 | ${files[0]} 等 ${files.length} 个文件 |
| src/agent-client/git-changes.js | 586 | ${git.branch ?? '游离 HEAD'} · 未提交改动 |
| src/agent-client/integration-hub.js | 371 | ${hostName ?? host ?? '本机'} 的 ${name} |
| src/agent-client/cli-access-ui.js | 228 | ${hostName}（${host}） · SSH 主机 |
| src/agent-client/workspace-sidebar.js | 818 | ${info?.branch \|\| '分离的 HEAD'} · ${info?.commit?.slice(0,8) ?? ''} |
| src/agent-client/cli-access-ui.js | 102 | ${intent === 'install' ? '安装' : '登录'} ${profile.name} |
| src/agent-client/memory-page.js | 322 | ${item.author} · 能量 ${(item.author_energy ?? itemMax).toFixed(1)}/${itemMax.toFixed(0)} · 置信度 ${(item.confidence ?? 0.8).toFixed(2)} |
| src/agent-client/remote-device-conversation.js | 426 | ${labels[0]}并${stripShared(labels[1])} |
| src/agent-client/integration-hub.js | 417 | ${name} 在各 Agent 的授权状态 |
| src/agent-client/integration-hub.js | 374 | ${name}：${row.name} ${MCP_TAG_ACTIONS[tag]}，${reading ? '正在刷新状态' : hint} |
| src/agent-client/integration-hub.js | 362 | ${name}：${row.name} ${pending ? '登录中' : failure ? '登录失败，重试登录' : '需要登录，点击登录'} |
| src/agent-client/integration-hub.js | 367 | ${name}：状态读取失败，重试读取 |
| src/agent-client/helpers.js | 83 | ${nav.entries[nav.index].source === 'draft' ? '已删除草稿' : '历史消息'} ${nav.index + 1}/${nav.entries.length} |
| src/agent-client/integration-hub.js | 294 | ${packages.length} 个插件 |
| src/agent-client/integration-hub.js | 420 | ${pair.profile.name} 状态读取失败：${pair.state.error} |
| src/agent-client/integration-hub.js | 419 | ${pair.profile.name} 登录失败：${pair.failure} |
| src/agent-client/wecom-settings.js | 121 | ${row.bot_id} · ${{ connected: '已连接', connecting: '连接中', disconnected: '已断开', error: '连接失败', delivery_error: '投递失败' }[row.phase] ?? '未连接'}${row.last_mention ?  |
| src/agent-client/integration-hub.js | 383 | ${row.profile} 状态读取 |
| src/agent-client/subagents-pill.js | 117 | ${runningSessions}/${sessionEntries.length} 个子会话运行中 |
| src/agent-client/subagents-pill.js | 118 | ${runningSessions}/${sessionEntries.length} 子会话 |
| src/agent-client/subagents-pill.js | 119 | ${runningSubagents}/${cliSubagentEntries.length} 个 Subagent 运行中 |
| src/agent-client/agent-appearance-and-model.js | 65 | ${selected?.name ?? '默认图标'}的背景预览 |
| src/agent-client/workspace-sidebar.js | 666 | ${selector}{font-size:0;visibility:hidden}${selector}::after{content:${cssString(kodeT('已保存'))};font-size:12px;visibility:visible} |
| src/agent-client/subagents-pill.js | 117 | ${sessionEntries.length} 个子会话 |
| src/agent-client/subagents-pill.js | 118 | ${sessionEntries.length} 子会话 |
| src/agent-client/agent-appearance-and-model.js | 100 | ${target?.profile?.name ?? 'Agent'} 默认外观 |
| src/agent-client/remote-device-conversation.js | 428 | ${title} · ${items.length} 次调用 |
| src/agent-client/git-changes.js | 585 | ${totalCount} 处变更 |
| src/agent-client/integration-hub.js | 266 | ${unavailable.join('、')} 暂不可选。${targetHelp} |
| src/agent-client/integration-hub.js | 372 | ${where} 报告了未识别的 ${row.name} 状态，点击刷新状态 |
| src/agent-client/cli-access-ui.js | 231 | ) ? `安装 ${profile.name} CLI` : `登录 ${profile.name}`, className:  |
| src/agent-client/bot-connectors.js | 719 | , { action: 'connector_test', id: conn.id }, kodeT('已向「{name}」发送测试触发事件，请留意看板或主对话。', { name: bot.name })) }, busy ===  |
| src/agent-client/memory-page.js | 70 | : `${count} 条待审批记忆`, title: `${count} 条待审批记忆` }, count > 99 ?  |
| src/agent-client/agent-controls.js | 43 | : `dsh 模式：${label(roster.find(p => p.id === current))}`,  |
| src/agent-client/settings-page.js | 203 | : `可更新到 ${latest}` }, `↑ ${latest}`) : current && issue && h( |
| src/agent-client/settings-page.js | 202 | : `已安装 ${current}` }, `v${current}`) : h( |
| src/agent-client/integration-hub.js | 308 | : `更新并同步 ${source.id}`, onClick: () => void operate({ action:  |
| src/agent-client/integration-hub.js | 305 | : `查看 ${source.id} 详情`, onClick: () => openPreview(source.id) },  |
| src/agent-client/settings-page.js | 308 | : `编辑 ${p.name}`,  |
| src/agent-client/integration-hub.js | 306 | : `编辑 ${source.id}`,  |
| src/agent-client/settings-page.js | 252 | : `设置 ${profile.name} 默认模型`,  |
| src/agent-client/agent-controls.js | 15 | : agent ? `Agent：${label}` : `模型：${label}`,  |
| src/agent-client/integration-hub.js | 407 | 一键授权 ${loginable.length} 项 |
| src/agent-client/integration-hub.js | 385 | 一键授权完成：成功 ${ok.length} 项 |
| src/agent-client/helpers.js | 95 | 主机返回了无效响应（HTTP ${response.status ?? '未知'}），请检查连接后重试。 |
| src/agent-client/session-appearance.js | 123 | 伙伴使用的 Agent（${bot.backend_key}）在这台电脑的 dsh 里不可用 |
| src/agent-client/wecom-settings.js | 119 | 伙伴绑定的机器人（${state.bots.length}） |
| src/agent-client/bots-page.js | 236 | 你是「${cleanName}」${cleanTagline ?  |
| src/agent-client/remote-device-conversation.js | 5 | 信号 ${value} |
| src/agent-client/memory-page.js | 290 | 全选 (${pending.length}) |
| src/agent-client/settings-page.js | 314 | 删除 ${draft.name}？ |
| src/agent-client/settings-page.js | 214 | 到 ${outcome.to} |
| src/agent-client/remote-device-conversation.js | 744 | 发送到 ${device.name \|\| device.device_id} |
| src/agent-client/settings-page.js | 215 | 可更新到 ${outcome.latest} |
| src/agent-client/remote-device-conversation.js | 4 | 命令第 ${n} 行 |
| src/agent-client/cli-access-ui.js | 259 | 在 ${hostName} 上操作；完成后返回此处验证。 |
| src/agent-client/integration-hub.js | 362 | 在 ${name} 中登录 ${row.name} |
| src/agent-client/bot-connectors.js | 405 | 在企微后台「智能机器人」里选 API 模式 → 长连接，复制 Bot ID 和 Secret 填到这里。一个企微机器人对应一个伙伴；它所在的单聊和群都会转给这个伙伴，回复也由它发出。 |
| src/agent-client/integration-hub.js | 385 | 失败 ${failed.length} 项（${failed.map(label).join('、')}），可单独点击重试 |
| src/agent-client/host-settings.js | 118 | 将中断 ${warning.length} 个运行中的会话；已保存的对话和排队消息会保留。 |
| src/agent-client/memory-page.js | 325 | 将替代旧记忆：${item.supersedes} |
| src/agent-client/remote-device-conversation.js | 17 | 展开 ${n} 行 |
| src/agent-client/remote-device-conversation.js | 16 | 展开剩余 ${n} 行 |
| src/agent-client/tapd-settings.js | 76 | 已保存并通过 ${res.verified.channel === 'mcp' ? 'TAPD MCP' : 'TAPD OpenAPI'} 验证（可访问 ${res.verified.workspace_count ?? 0} 个项目） |
| src/agent-client/memory-page.js | 263 | 已入库 (${stats.facts ?? 0}) |
| src/agent-client/memory-page.js | 210 | 已完成 ${okCount}/${items.length} 条：${error.message} |
| src/agent-client/remote-device-conversation.js | 403 | 已完成，用时 ${formatRemoteDuration(entry.durationMs)} |
| src/agent-client/memory-page.js | 207 | 已批量${kind === 'approve' ? '批准' : '拒绝'} ${okCount} 条提议 |
| src/agent-client/settings-page.js | 214 | 已更新${outcome.from ?  |
| src/agent-client/wecom-settings.js | 48 | 已获取 ${(res.sessions ?? []).length} 个企微会话 |
| src/agent-client/memory-page.js | 261 | 待审批 (${stats.pending ?? pending.length}) |
| src/agent-client/memory-page.js | 292 | 批量批准 (${selectedIds.size}) |
| src/agent-client/memory-page.js | 300 | 批量拒绝 ${selectedIds.size} 条提议的理由（可选） |
| src/agent-client/memory-page.js | 293 | 批量拒绝 (${selectedIds.size}) |
| src/agent-client/cli-access-ui.js | 232 | 授权目标：${targetDescription}。${host === 'local' ? '只会在此计算机执行。' : '不会改用此计算机执行。'}${target.sessionId ? '当前会话与输入草稿会保留。' : ''} |
| src/agent-client/cli-access-ui.js | 255 | 授权码只提交到 ${hostName}，不会保存。它不是账号密码或访问令牌。 |
| src/agent-client/git-changes.js | 625 | 改动 ${detail.files?.length ?? 0} 个文件 |
| src/agent-client/session-messaging.js | 87 | 未送达：${deliveryStatusLabels[status] ?? '通信未成功'} |
| src/agent-client/wecom-settings.js | 58 | 检查完成：扫描 ${res.checked_chats ?? 0} 个会话，发现 ${res.published ?? 0} 条新消息 |
| src/agent-client/integration-hub.js | 410 | 正在登录 ${bulk.current ?? '…'} |
| src/agent-client/wecom-settings.js | 129 | 每 ${config.poll_interval_secs ?? 30} 秒 |
| src/agent-client/input-presentation.js | 127 | 清空会话失败（HTTP ${response.status ?? '未知'}），请重试。 |
| src/agent-client/wecom-settings.js | 140 | 监听会话列表（${watched.length}） |
| src/agent-client/git-changes.js | 255 | 确定删除未跟踪文件「${item.path}」？此操作无法撤销。 |
| src/agent-client/git-changes.js | 255 | 确定放弃「${item.path}」的未暂存修改？此操作无法撤销。 |
| src/agent-client/integration-hub.js | 309 | 移除 ${source.id} |
| src/agent-client/git-changes.js | 563 | 筛选 ${totalCount} 个变更文件… |
| src/agent-client/agent-appearance-and-model.js | 169 | 编辑伙伴 ${bot.name} |
| src/agent-client/settings-page.js | 306 | 设置 ${p.name} 默认头像 |
| src/agent-client/agent-appearance-and-model.js | 169 | 设置 ${profile.name} 的头像与背景 |
| src/agent-client/settings-page.js | 294 | 设置 ${profile.name} 默认头像 |
| src/agent-client/integration-hub.js | 372 | 请在 ${where} 配置中完成 ${row.name} 授权，完成后点击刷新状态 |
| src/agent-client/integration-hub.js | 147 | 读取超时：CLI 未在 ${MCP_STATUS_TIMEOUT / 1000} 秒内返回 MCP 状态 |
| src/agent-client/integration-hub.js | 386 | 跳过 ${skipped.length} 项（正在登录） |
| src/agent-client/remote-device-conversation.js | 748 | 输入消息发送到 ${device.name \|\| device.device_id}…（Enter 发送，Shift+Enter 换行） |
| src/agent-client/tapd-settings.js | 91 | 连接正常（${res.channel === 'mcp' ? 'MCP' : 'OpenAPI'}），共读取到 ${list.length} 个参与项目 |
| src/agent-client/remote-device-conversation.js | 6 | 退出码 ${value} |
| src/agent-client/memory-page.js | 317 | 选择 ${item.title \|\| item.id} |
| src/agent-client/cli-access-ui.js | 99 | 重试检查 ${profile.name} 登录状态 |

## 伙伴模板资产

`assets/bot-templates.json` 的 `name` / `tagline` / `skills[].description` / `routines[].name`
是卡片与下拉里的展示文案，收录在同一张字典里；`persona`、`instructions`、`cron`、
`glyph` 与 Host 数据不是界面文案。`i18n:check` 会拒绝新增模板时漏配翻译。

| 字段 | 文案 | 状态 |
| --- | --- | --- |
| templates.name | 代码审查员 | 已收录 |
| templates.tagline | 逐条审 PR，指出风险并给出可执行的修改建议 | 已收录 |
| templates.skills.description | 系统化代码审查：安全、性能、可维护性、正确性与测试 | 已收录 |
| templates.skills.description | 按 Conventional Commits 生成中英文提交信息 | 已收录 |
| templates.name | 项目跟进 | 已收录 |
| templates.tagline | 盯进度、排任务、汇总汇报，有事主动同步你 | 已收录 |
| templates.skills.description | 管理项目、任务和优先级，跟踪进度与截止日期 | 已收录 |
| templates.skills.description | 提取会议要点，生成纪要并识别待办与责任人 | 已收录 |
| templates.name | 周报助手 | 已收录 |
| templates.tagline | 把零散记录整理成结构清晰的周报和复盘 | 已收录 |
| templates.skills.description | 撰写结构清晰的中文周报与工作复盘 | 已收录 |
| templates.skills.description | 总结会议纪要、追踪待办事项 | 已收录 |
| templates.name | 调研员 | 已收录 |
| templates.tagline | 多源检索与交叉验证，交付带引用的调研报告 | 已收录 |
| templates.skills.description | 多源深度研究，交付带引用的报告 | 已收录 |
| templates.name | 测试守门员 | 已收录 |
| templates.tagline | 补齐单元与接口测试，守住回归 | 已收录 |
| templates.skills.name | 单元测试工匠 | 已收录 |
| templates.skills.description | 为已有代码补齐可运行的单元测试 | 已收录 |
| templates.skills.description | REST/GraphQL 接口测试自动化 | 已收录 |
| templates.name | 文档写手 | 已收录 |
| templates.tagline | 按读者写方案、说明和技术文档 | 已收录 |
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
