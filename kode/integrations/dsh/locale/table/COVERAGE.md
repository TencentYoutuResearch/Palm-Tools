# Client UI 文案本地化走查

本文件由 `npm run i18n:report` 生成。扫描 `src/agent-client.js` 与 `src/agent-client/*.js`
中带中文的字符串字面量（已排除注释），与 `messages.json` 对照。收进字典的文案在渲染时
由 `h` 包装按当前语言翻译；未收录的文案保持原样（即中文）。

- 字典收录源文案：**1558** 条
- 尚未收录的 UI 文案：**0** 条（出现 0 次）
- 需人工判断的中文字符串：**304** 条（出现 315 次）

## 收录规则

短按钮、标签、状态、标题、设置项与错误消息直接收进 `messages.json`；渲染路径经 `h`
包装自动翻译，注册到 DSH registry 或非渲染路径的文案改用 `kodeT(...)`。带 `{name}`
占位符、模板插值、超过 80 字的说明/提示词、对象 key、比较值、通知与协议文本先列在
"需人工判断" 一节，逐条决定是否属于产品文案，避免自动改写破坏协议值。

## 按文件（未收录 UI 文案）

| 文件 | 未收录（独立 / 出现） |
| --- | --- |

## 未收录文案

## 需人工判断的中文字符串

| 文件 | 行 | 文本 |
| --- | --- | --- |
| src/agent-client/bots-page.js | 236 |  : ''}。你会通过看板管理任务，清晰简洁地向用户汇报进展，并在遇到重要决策或风险时主动询问用户。 |
| src/agent-client/memory-page.js | 185 |  ? `，能量余额 ${res.author_energy.toFixed(1)} / ${(res.max_energy ?? maxEnergy).toFixed(0)}` :  |
| src/agent-client/bots-page.js | 150 |  }, ` ${cronLabel(routine.cron)}${routine.wecom_chat_id ? ` · 同步到企微 ${routine.wecom_chat_id}` :  |
| src/agent-client/session-panel.js | 540 |  }, `From ${nameOf(undefined, sessionId)}（当前） To ${nameOf(args?.text( |
| src/agent-client/bot-board.js | 165 |  }, `伙伴看板${totalOpen ? ` · ${totalOpen} 进行/待办` :  |
| src/agent-client/bot-profile.js | 688 |  }, `伙伴空间 ${bot.home ??  |
| src/agent-client/shared-conversation.js | 26 |  }, `可选：${(choices.length ? choices.map(choice => choice.label) : spec.items.oneOf.map(choice => choice.title ?? choice.const)).join( |
| src/agent-client/bots-page.js | 123 |  }, `对话里选的 Agent 在这台电脑不可用，改用 ${agent?.name ??  |
| src/agent-client/bot-board.js | 42 |  }, `待发送 · ${task.payload?.chat_id \|\|  |
| src/agent-client/bot-profile.js | 588 |  }, `待发送 · 企业微信 ${task.payload?.chat_id ??  |
| src/agent-client/bot-connectors.js | 587 |  }, `待授权：${item.sender} 在${item.chat_type ===  |
| src/agent-client/bots-page.js | 495 |  }, `我的伙伴${data.bots.length ? ` · ${data.bots.length}` :  |
| src/agent-client/session-panel.js | 541 |  }, `新会话：${result?.title ?? args?.text( |
| src/agent-client/bots-page.js | 356 |  }, `日常节奏：${template.routines.map(id => routines.find(row => row.id === id)?.name).filter(Boolean).join( |
| src/agent-client/wecom-settings.js | 116 |  }, `最近一次收到（${connection.last_mention.chat_type ===  |
| src/agent-client/bot-profile.js | 518 |  }, `这个伙伴默认在 ${bot.default_cwd} 工作。技能只装在伙伴自己的空间（${bot.home ??  |
| src/agent-client/remote-device-conversation.js | 708 |  }, `远端设备：${device.name \|\| device.device_id}${session.model ? ` · ${session.model}` :  |
| src/agent-client/worktrees-page.js | 288 |  }, driftedOnlyCount > 0 ? `${driftedOnlyCount} 个主目录待同步` :  |
| src/agent-client/account-devices.js | 270 |  }, dshSignedIn ? `已登录：${dshLabel}` :  |
| src/agent-client/account-devices.js | 253 |  · ${onlineOthers} 台设备在线 |
| src/agent-client/remote-device-conversation.js | 427 | ${[labels[0], ...labels.slice(1).map(stripShared)].join('，')}${ranked.length > 3 ? '等' : ''} |
| src/agent-client/session-panel.js | 424 | ${active.length} 个活跃 Subagent${state === 'awaiting' ? '，有任务等待操作' : ''} |
| src/agent-client/remote-device-conversation.js | 652 | ${att.kind === 'image' ? '图片' : '文件'} · ${att.name} |
| src/agent-client/worktrees-page.js | 408 | ${attentionCount} 个项目主目录待同步 |
| src/agent-client/bots-page.js | 142 | ${bot.backend_key} 不可用 |
| src/agent-client/session-appearance.js | 137 | ${bot.name} · ${backgroundOnly ? '生成头像背景' : '生成头像与背景'} |
| src/agent-client/agent-appearance-and-model.js | 180 | ${bot.name} · 伙伴（${base.name}） |
| src/agent-client/bots-page.js | 183 | ${bot.name} 的资料 |
| src/agent-client/workspace-sidebar.js | 819 | ${branch.ref.startsWith('refs/remotes/') ? '远端' : '本地'} · ${branch.commit.slice(0,8)} |
| src/agent-client/subagents-pill.js | 93 | ${cliSubagentEntries.length} 个 Subagent |
| src/agent-client/bot-connectors.js | 578 | ${conn.config.bot_id} · ${WECOM_PHASES[conn.wecom.phase] ?? '未连接'} |
| src/agent-client/workspace-sidebar.js | 225 | ${counts.awaiting} 个会话等待操作 |
| src/agent-client/worktrees-page.js | 434 | ${count} 个已同步的工作树因含有被忽略的文件（如 node_modules、target 等构建产物）未清理。强制清理会连同这些文件一并删除，不影响未提交或未推送的工作。确认强制清理？ |
| src/agent-client/bot-watches.js | 110 | ${cronLabel(draft.cron)}。Kode 关着时错过的时间点，重新打开后 12 小时内会补跑一次。 |
| src/agent-client/account-devices.js | 706 | ${d.name \|\| d.device_id}${d.online ? '' : '（离线）'} |
| src/agent-client/bots-page.js | 190 | ${data.default_bot === bot.id ? '默认伙伴 · ' : ''}${conns ?  |
| src/agent-client/bot-watches.js | 67 | ${days} ${step[1]}–${step[2]} 点每 ${step[3]} 小时 |
| src/agent-client/bot-watches.js | 63 | ${days}每小时第 ${minute} 分 |
| src/agent-client/remote-device-conversation.js | 178 | ${displayName} · 失败 |
| src/agent-client/remote-device-conversation.js | 178 | ${displayName} · 运行中 |
| src/agent-client/bot-profile.js | 654 | ${draft.backend_key}（此电脑不可用） |
| src/agent-client/worktrees-page.js | 352 | ${driftedOnlyCount} 个主目录偏离 |
| src/agent-client/integration-hub.js | 465 | ${enabled ? '停用' : '启用'} ${name} |
| src/agent-client/remote-device-conversation.js | 405 | ${entry.messageCount} 条消息 |
| src/agent-client/remote-device-conversation.js | 404 | ${entry.toolCount} 次工具调用 |
| src/agent-client/memory-page.js | 420 | ${fact.author ?? 'unknown'} · 命中 ${fact.recall_count ?? 0} 次 |
| src/agent-client/helpers.js | 128 | ${files[0]} 等 ${files.length} 个文件 |
| src/agent-client/git-changes.js | 586 | ${git.branch ?? '游离 HEAD'} · 未提交改动 |
| src/agent-client/integration-hub.js | 371 | ${hostName ?? host ?? '本机'} 的 ${name} |
| src/agent-client/cli-access-ui.js | 228 | ${hostName}（${host}） · SSH 主机 |
| src/agent-client/bot-connectors.js | 583 | ${id}（管理员） |
| src/agent-client/workspace-sidebar.js | 818 | ${info?.branch \|\| '分离的 HEAD'} · ${info?.commit?.slice(0,8) ?? ''} |
| src/agent-client/cli-access-ui.js | 102 | ${intent === 'install' ? '安装' : '登录'} ${profile.name} |
| src/agent-client/memory-page.js | 322 | ${item.author} · 能量 ${(item.author_energy ?? itemMax).toFixed(1)}/${itemMax.toFixed(0)} · 置信度 ${(item.confidence ?? 0.8).toFixed(2)} |
| src/agent-client/workspace-sidebar.js | 331 | ${item.awaiting} 个会话等待审核 |
| src/agent-client/remote-device-conversation.js | 426 | ${labels[0]}并${stripShared(labels[1])} |
| src/agent-client/worktrees-page.js | 55 | ${label} ${count} 个 |
| src/agent-client/integration-hub.js | 417 | ${name} 在各 Agent 的授权状态 |
| src/agent-client/integration-hub.js | 374 | ${name}：${row.name} ${MCP_TAG_ACTIONS[tag]}，${reading ? '正在刷新状态' : hint} |
| src/agent-client/integration-hub.js | 362 | ${name}：${row.name} ${pending ? '登录中' : failure ? '登录失败，重试登录' : '需要登录，点击登录'} |
| src/agent-client/integration-hub.js | 367 | ${name}：状态读取失败，重试读取 |
| src/agent-client/helpers.js | 83 | ${nav.entries[nav.index].source === 'draft' ? '已删除草稿' : '历史消息'} ${nav.index + 1}/${nav.entries.length} |
| src/agent-client/integration-hub.js | 294 | ${packages.length} 个插件 |
| src/agent-client/integration-hub.js | 420 | ${pair.profile.name} 状态读取失败：${pair.state.error} |
| src/agent-client/integration-hub.js | 419 | ${pair.profile.name} 登录失败：${pair.failure} |
| src/agent-client/host-settings.js | 187 | ${pending} 条待审 |
| src/agent-client/bot-connectors.js | 540 | ${resolvedApp.name} 官方 MCP 服务器：${resolvedApp.summary}。接入后伙伴在会话与自我介绍中都会知道可使用此应用。 |
| src/agent-client/wecom-settings.js | 121 | ${row.bot_id} · ${{ connected: '已连接', connecting: '连接中', disconnected: '已断开', error: '连接失败', delivery_error: '投递失败' }[row.phase] ?? '未连接'}${row.last_mention ?  |
| src/agent-client/integration-hub.js | 383 | ${row.profile} 状态读取 |
| src/agent-client/session-panel.js | 271 | ${row.repo} 的 ${row.kind} #${row.number} |
| src/agent-client/subagents-pill.js | 91 | ${runningSessions}/${sessionEntries.length} 个子会话运行中 |
| src/agent-client/subagents-pill.js | 92 | ${runningSessions}/${sessionEntries.length} 子会话 |
| src/agent-client/subagents-pill.js | 93 | ${runningSubagents}/${cliSubagentEntries.length} 个 Subagent 运行中 |
| src/agent-client/agent-appearance-and-model.js | 65 | ${selected?.name ?? '默认图标'}的背景预览 |
| src/agent-client/workspace-sidebar.js | 666 | ${selector}{font-size:0;visibility:hidden}${selector}::after{content:${cssString(kodeT('已保存'))};font-size:12px;visibility:visible} |
| src/agent-client/subagents-pill.js | 91 | ${sessionEntries.length} 个子会话 |
| src/agent-client/subagents-pill.js | 92 | ${sessionEntries.length} 子会话 |
| src/agent-client/worktrees-page.js | 72 | ${summary}；跳过 ${skipped.length} 个：${summarizeWorktreeSkips(skipped)} |
| src/agent-client/agent-appearance-and-model.js | 100 | ${target?.profile?.name ?? 'Agent'} 默认外观 |
| src/agent-client/worktrees-page.js | 569 | ${title} Worktree 状态 |
| src/agent-client/remote-device-conversation.js | 428 | ${title} · ${items.length} 次调用 |
| src/agent-client/worktrees-page.js | 536 | ${title} 主目录分支状态 |
| src/agent-client/worktrees-page.js | 351 | ${totalCleanable} 项可清理 |
| src/agent-client/git-changes.js | 585 | ${totalCount} 处变更 |
| src/agent-client/worktrees-page.js | 405 | ${totalWorktrees} 个 Worktree，其中 ${attentionCount} 项待同步或可清理 |
| src/agent-client/host-settings.js | 258 | ${ttlValue} 小时 |
| src/agent-client/integration-hub.js | 266 | ${unavailable.join('、')} 暂不可选。${targetHelp} |
| src/agent-client/session-panel.js | 577 | ${unsynced} 个已合入待同步 |
| src/agent-client/bots-page.js | 192 | ${waiting} 件事等你处理 |
| src/agent-client/integration-hub.js | 372 | ${where} 报告了未识别的 ${row.name} 状态，点击刷新状态 |
| src/agent-client/worktrees-page.js | 127 | ${wt.dirty_count} 处未提交 |
| src/agent-client/cli-access-ui.js | 231 | ) ? `安装 ${profile.name} CLI` : `登录 ${profile.name}`, className:  |
| src/agent-client/tapd-settings.js | 14 | ) return `已自动复用本机全局配置（${status.source_label \|\|  |
| src/agent-client/tapd-settings.js | 15 | ) return `已自动识别本机环境变量（${status.source_label \|\|  |
| src/agent-client/bot-connectors.js | 638 | ).length}/${wecomBots.length} 个伙伴机器人已连接` : env.wecom?.authorized ? (env.wecom.receive_mode ===  |
| src/agent-client/bot-profile.js | 515 | , `已安装 ${installed.size}`], [ |
| src/agent-client/workspace-sidebar.js | 225 | , counts.done ? `${counts.done} 个会话完成未读` :  |
| src/agent-client/workspace-sidebar.js | 225 | , counts.ongoing ? `${counts.ongoing} 个会话正在运行` :  |
| src/agent-client/bot-connectors.js | 697 | , disabled: Boolean(busy), onClick: async () => { if (confirm(`移除连接器「${conn.name}」？`)) { const deleted = await act(`del:${conn.id}`, { action:  |
| src/agent-client/bot-profile.js | 513 | , disabled: Boolean(working), onClick: () => { if (confirm(`从「${bot.name}」移除技能「${row.name}」？`)) void act(row.slug, { action:  |
| src/agent-client/bot-connectors.js | 588 | , disabled: busy, onClick: () => void members({ allow: [item.sender] }, `已允许 ${item.sender}，下次呼叫会直接处理。`) },  |
| src/agent-client/bot-profile.js | 701 | , disabled: busy, onClick: async () => { if (confirm(`删除「${bot.name}」？`) && await run({ action:  |
| src/agent-client/bots-page.js | 192 | , fresh ? `${fresh} 条新的关注动态` :  |
| src/agent-client/bot-connectors.js | 695 | , id: conn.id }, `已向「${bot.name}」发送测试触发事件，请留意看板或主对话。`) }, busy === `test:${conn.id}` ?  |
| src/agent-client/workspace-sidebar.js | 331 | , item.done ? `${item.done} 个会话已完成` :  |
| src/agent-client/workspace-sidebar.js | 331 | , item.ongoing ? `${item.ongoing} 个会话进行中` :  |
| src/agent-client/account-devices.js | 210 | , label: `DSH 账号（二级管理 · ${dshSignedIn ? dshLabel :  |
| src/agent-client/workspace-sidebar.js | 933 | , label: `未合入 +${wt.ahead_of_base}`, tone:  |
| src/agent-client/bot-connectors.js | 473 | , label: `被 @${bot.name} 提及时响应（推荐）` }, { value:  |
| src/agent-client/account-devices.js | 208 | , label: onlineOthers > 0 ? `多设备切换（${onlineOthers} 台在线）` :  |
| src/agent-client/account-devices.js | 703 | , label: selfDevice?.name ? `此设备 · ${selfDevice.name}` :  |
| src/agent-client/account-devices.js | 207 | , label: signedIn ? `Kode 账号 · ${displayName}` :  |
| src/agent-client/workspace-sidebar.js | 937 | , label: wt.dirty_count > 0 ? `未提交 ${wt.dirty_count}` :  |
| src/agent-client/bots-page.js | 514 | , null, `对 ${starting.bot.name} 说`), h( |
| src/agent-client/bots-page.js | 274 | , null, initialTemplate ? `基于「${initialTemplate.name}」配置伙伴` :  |
| src/agent-client/workspace-sidebar.js | 813 | , null, selected?.name ?? (info ? `当前提交 · ${info.branch \|\|  |
| src/agent-client/bot-connectors.js | 590 | , onSubmit: event => { event.preventDefault(); const id = adding.trim(); if (id) void members({ allow: [id] }, `已允许 ${id}。`).then(ok => { if (ok) setAdding( |
| src/agent-client/bot-connectors.js | 638 | , size: 16, compact: true }), `企业微信：${wecomBots.length ? `${wecomBots.filter(row => row.phase ===  |
| src/agent-client/bot-profile.js | 176 | , title: `${totalUnseen} 个会话有新回复` }, totalUnseen > 99 ?  |
| src/agent-client/bot-profile.js | 181 | , title: `${totalUnseen} 个会话有新回复` }, totalUnseen > 99 ?  |
| src/agent-client/bot-profile.js | 368 | , title: `${unread.length} 个会话有新回复`, onClick: event => { event.stopPropagation(); clearHoverTimers(); setHovered(null); openSession(unread[0]) } }, unread.length > 99 ?  |
| src/agent-client/memory-page.js | 70 | : `${count} 条待审批记忆`, title: `${count} 条待审批记忆` }, count > 99 ?  |
| src/agent-client/agent-controls.js | 43 | : `dsh 模式：${label(roster.find(p => p.id === current))}`,  |
| src/agent-client/settings-page.js | 203 | : `可更新到 ${latest}` }, `↑ ${latest}`) : current && issue && h( |
| src/agent-client/settings-page.js | 202 | : `已安装 ${current}` }, `v${current}`) : h( |
| src/agent-client/workspace-sidebar.js | 792 | : `执行位置：${label}`,  |
| src/agent-client/integration-hub.js | 308 | : `更新并同步 ${source.id}`, onClick: () => void operate({ action:  |
| src/agent-client/integration-hub.js | 305 | : `查看 ${source.id} 详情`, onClick: () => openPreview(source.id) },  |
| src/agent-client/settings-page.js | 308 | : `编辑 ${p.name}`,  |
| src/agent-client/integration-hub.js | 306 | : `编辑 ${source.id}`,  |
| src/agent-client/settings-page.js | 252 | : `设置 ${profile.name} 默认模型`,  |
| src/agent-client/agent-controls.js | 15 | : agent ? `Agent：${label}` : `模型：${label}`,  |
| src/agent-client/account-devices.js | 239 | : signedIn ? `Kode 账号：${displayName}` :  |
| src/agent-client/bot-connectors.js | 687 | Bearer 密钥：${conn.secret.slice(0, 6)}••••••${conn.secret.slice(-4)} |
| src/agent-client/bot-connectors.js | 640 | GitHub gh：${env.github?.authenticated ? (env.github.account \|\| '已登录') : env.github?.installed ? '未登录' : '未安装'} |
| src/agent-client/host-settings.js | 144 | Kode 服务版本 ${version} |
| src/agent-client/bot-connectors.js | 553 | MCP 地址：${resolvedApp.url} |
| src/agent-client/bot-connectors.js | 639 | TAPD：${env.tapd?.ready ? (env.tapd.source === 'kode' ? '本机已配置' : '已自动就绪') : '待配置'} |
| src/agent-client/worktrees-page.js | 582 | } 个分支 |
| src/agent-client/bots-page.js | 190 | }${open ? `跟踪 ${open} 个任务 · ` :  |
| src/agent-client/bots-page.js | 190 | }${watches ? `关注与定时 ${watches} 项 · ` :  |
| src/agent-client/bot-connectors.js | 499 | }）。绑定项目后，这个伙伴调 tapd_* 工具会自动默认使用该项目。 |
| src/agent-client/bot-profile.js | 510 | ★ ${row.stars} · 下载 ${row.downloads.toLocaleString()} |
| src/agent-client/host-settings.js | 363 | 一次性 · 至 ${expiry} |
| src/agent-client/integration-hub.js | 407 | 一键授权 ${loginable.length} 项 |
| src/agent-client/integration-hub.js | 385 | 一键授权完成：成功 ${ok.length} 项 |
| src/agent-client/worktrees-page.js | 822 | 一键清理 (${cleanableTotal}) |
| src/agent-client/helpers.js | 95 | 主机返回了无效响应（HTTP ${response.status ?? '未知'}），请检查连接后重试。 |
| src/agent-client/worktrees-page.js | 586 | 主目录: ${primaryBranch} |
| src/agent-client/worktrees-page.js | 543 | 主目录偏离 ${expectedBranch} |
| src/agent-client/worktrees-page.js | 585 | 主目录偏离 ${expectedBranch}（当前 ${primaryBranch}） |
| src/agent-client/session-panel.js | 576 | 主目录偏离 ${expected} |
| src/agent-client/worktrees-page.js | 478 | 主目录已同步至 ${expectedBranch} |
| src/agent-client/worktrees-page.js | 585 | 主目录当前分支：${primaryBranch} |
| src/agent-client/worktrees-page.js | 586 | 主目录当前分支：${primaryBranch} |
| src/agent-client/worktrees-page.js | 802 | 主目录状态 (${primaryAttentionModels.length}) |
| src/agent-client/session-panel.js | 219 | 仅从此会话移除，不会修改${noun}本身 |
| src/agent-client/session-panel.js | 219 | 从此会话移除 ${name} |
| src/agent-client/bot-watches.js | 96 | 企微会话 ${match.chat_id} |
| src/agent-client/session-appearance.js | 123 | 伙伴使用的 Agent（${bot.backend_key}）在这台电脑的 dsh 里不可用 |
| src/agent-client/bots-page.js | 458 | 伙伴已创建。${routines.map(row => row.name).join('、')} 已建好但先暂停，到伙伴设置 → 关注与定时里打开。 |
| src/agent-client/bots-page.js | 422 | 伙伴已创建，这些没设置成功，可以在伙伴设置里重试：${result.failed.join('、')} |
| src/agent-client/bots-page.js | 457 | 伙伴已创建，这些没设置成功，可以在伙伴设置里重试：${result.failed.join('、')} |
| src/agent-client/wecom-settings.js | 119 | 伙伴绑定的机器人（${state.bots.length}） |
| src/agent-client/bot-profile.js | 655 | 伙伴自己的空间（${bot.home ??  |
| src/agent-client/bots-page.js | 513 | 伙伴自己的空间（${starting.bot.workspace}） |
| src/agent-client/bots-page.js | 236 | 你是「${cleanName}」${cleanTagline ?  |
| src/agent-client/remote-device-conversation.js | 5 | 信号 ${value} |
| src/agent-client/session-panel.js | 492 | 信号 ${value} |
| src/agent-client/workspace-sidebar.js | 226 | 全局：${label} |
| src/agent-client/memory-page.js | 290 | 全选 (${pending.length}) |
| src/agent-client/worktrees-page.js | 796 | 全部 (${totalWorktrees}) |
| src/agent-client/worktrees-page.js | 405 | 共 ${totalWorktrees} 个独立 Worktree |
| src/agent-client/bot-watches.js | 94 | 分支 ${match.branch} |
| src/agent-client/account-devices.js | 732 | 切换设备，当前：${label} |
| src/agent-client/worktrees-page.js | 676 | 删除 ${branchLabel} |
| src/agent-client/settings-page.js | 314 | 删除 ${draft.name}？ |
| src/agent-client/bot-board.js | 22 | 删除任务「${task.title}」？ |
| src/agent-client/bot-profile.js | 559 | 删除任务「${task.title}」？ |
| src/agent-client/bot-watches.js | 198 | 删除关注「${watch.spec.name}」？已有的动态会保留。 |
| src/agent-client/bot-watches.js | 198 | 删除此关注会同时移除连接器「${linkedConnector.name}」，确定删除？ |
| src/agent-client/settings-page.js | 214 | 到 ${outcome.to} |
| src/agent-client/remote-device-conversation.js | 744 | 发送到 ${device.name \|\| device.device_id} |
| src/agent-client/settings-page.js | 215 | 可更新到 ${outcome.latest} |
| src/agent-client/worktrees-page.js | 800 | 可清理 (${cleanableTotal}) |
| src/agent-client/bot-watches.js | 90 | 同时发到企微 ${spec.policy.post_to_wecom} |
| src/agent-client/remote-device-conversation.js | 4 | 命令第 ${n} 行 |
| src/agent-client/session-panel.js | 492 | 命令第 ${n} 行 |
| src/agent-client/cli-access-ui.js | 259 | 在 ${hostName} 上操作；完成后返回此处验证。 |
| src/agent-client/bot-watches.js | 92 | 在 ${match.workspace ?? match.cwd} |
| src/agent-client/integration-hub.js | 362 | 在 ${name} 中登录 ${row.name} |
| src/agent-client/workspace-sidebar.js | 766 | 在 ${row.name} 上添加文件夹 |
| src/agent-client/settings-page.js | 28 | 在“系统设置 → 通知”中找到 DeepSeek Harness（开发模式为“DeepSeek Harness 开发版”），打开“允许通知”，并把提醒样式设为“横幅”或“提醒”。镜像或共享屏幕时系统可能隐藏横幅。 |
| src/agent-client/bot-connectors.js | 405 | 在企微后台「智能机器人」里选 API 模式 → 长连接，复制 Bot ID 和 Secret 填到这里。一个企微机器人对应一个伙伴；它所在的单聊和群都会转给这个伙伴，回复也由它发出。 |
| src/agent-client/worktrees-page.js | 178 | 基于 ${wt.base_branch \|\| '默认分支'}，暂无新增提交 |
| src/agent-client/integration-hub.js | 385 | 失败 ${failed.length} 项（${failed.map(label).join('、')}），可单独点击重试 |
| src/agent-client/worktrees-page.js | 521 | 安全移除未通过：${worktreeSkipLabel(skipped.reason)}，确认无误可强制删除。 |
| src/agent-client/bot-connectors.js | 731 | 官方 MCP 应用 · ${mcpCatalog.length} |
| src/agent-client/bot-connectors.js | 642 | 官方 MCP 目录：${mcpApps.length} 款 |
| src/agent-client/bot-watches.js | 56 | 定时「${expr ?? ''}」 |
| src/agent-client/bot-watches.js | 58 | 定时「${parts.join(' ')}」 |
| src/agent-client/host-settings.js | 118 | 将中断 ${warning.length} 个运行中的会话；已保存的对话和排队消息会保留。 |
| src/agent-client/memory-page.js | 325 | 将替代旧记忆：${item.supersedes} |
| src/agent-client/remote-device-conversation.js | 17 | 展开 ${n} 行 |
| src/agent-client/session-panel.js | 492 | 展开 ${n} 行 |
| src/agent-client/remote-device-conversation.js | 16 | 展开剩余 ${n} 行 |
| src/agent-client/session-panel.js | 492 | 展开剩余 ${n} 行 |
| src/agent-client/worktrees-page.js | 146 | 工作区有 ${wt.dirty_count} 个未提交文件 |
| src/agent-client/tapd-settings.js | 76 | 已保存并通过 ${res.verified.channel === 'mcp' ? 'TAPD MCP' : 'TAPD OpenAPI'} 验证（可访问 ${res.verified.workspace_count ?? 0} 个项目） |
| src/agent-client/memory-page.js | 263 | 已入库 (${stats.facts ?? 0}) |
| src/agent-client/bot-connectors.js | 727 | 已加 ${count} |
| src/agent-client/workspace-sidebar.js | 604 | 已加载最近 ${imported.historyWindow.count} 条消息 |
| src/agent-client/bot-connectors.js | 506 | 已发现 ${tapdWorkspaces.length} 个参与项目 |
| src/agent-client/bot-connectors.js | 425 | 已发现 ${wecomSessions.length} 个会话 |
| src/agent-client/account-devices.js | 521 | 已发送到 ${email.trim()} |
| src/agent-client/bot-profile.js | 501 | 已安装；${value.skipped.join('、')} 里已有同名文件夹，保留了原来的。 |
| src/agent-client/memory-page.js | 210 | 已完成 ${okCount}/${items.length} 条：${error.message} |
| src/agent-client/remote-device-conversation.js | 403 | 已完成，用时 ${formatRemoteDuration(entry.durationMs)} |
| src/agent-client/worktrees-page.js | 68 | 已强制清理 ${done} 个已同步的工作树（连同其中被忽略的文件） |
| src/agent-client/memory-page.js | 207 | 已批量${kind === 'approve' ? '批准' : '拒绝'} ${okCount} 条提议 |
| src/agent-client/bot-connectors.js | 661 | 已接入的连接器与应用 · ${connectors.length} |
| src/agent-client/settings-page.js | 214 | 已更新${outcome.from ?  |
| src/agent-client/worktrees-page.js | 69 | 已清理 ${done} 个已同步或失效的工作树 |
| src/agent-client/bot-connectors.js | 584 | 已移除 ${id}。 |
| src/agent-client/worktrees-page.js | 523 | 已移除分支工作树 ${worktreeBranchLabel(wt)} |
| src/agent-client/wecom-settings.js | 48 | 已获取 ${(res.sessions ?? []).length} 个企微会话 |
| src/agent-client/bot-connectors.js | 693 | 已触发 ${conn.event_count} 次${conn.last_event_at ?  |
| src/agent-client/worktrees-page.js | 437 | 强制清理 (${count}) |
| src/agent-client/session-panel.js | 49 | 当前分支：${branch}（基线：${baseBranch}） |
| src/agent-client/session-panel.js | 49 | 当前分支：${git.branch} |
| src/agent-client/bot-profile.js | 610 | 待你处理 · ${items.length} |
| src/agent-client/worktrees-page.js | 544 | 待同步 ${unsyncedCount} |
| src/agent-client/worktrees-page.js | 587 | 待同步 ${unsyncedCount} |
| src/agent-client/session-panel.js | 319 | 待处理 ${count(needs.length)} |
| src/agent-client/memory-page.js | 261 | 待审批 (${stats.pending ?? pending.length}) |
| src/agent-client/bot-board.js | 70 | 截止 ${shortTime(task.due)} |
| src/agent-client/bot-profile.js | 563 | 截止 ${shortTime(task.due)} |
| src/agent-client/session-panel.js | 269 | 打开 ${row.repo} 的 ${row.kind} #${row.number}，${labels[row.status] ?? '状态未知'} |
| src/agent-client/session-panel.js | 369 | 打开${kind}「${row.title}」 |
| src/agent-client/worktrees-page.js | 660 | 打开会话 ${branchLabel} |
| src/agent-client/worktrees-page.js | 325 | 打开会话 ${branch} |
| src/agent-client/memory-page.js | 292 | 批量批准 (${selectedIds.size}) |
| src/agent-client/memory-page.js | 300 | 批量拒绝 ${selectedIds.size} 条提议的理由（可选） |
| src/agent-client/memory-page.js | 293 | 批量拒绝 (${selectedIds.size}) |
| src/agent-client/cli-access-ui.js | 232 | 授权目标：${targetDescription}。${host === 'local' ? '只会在此计算机执行。' : '不会改用此计算机执行。'}${target.sessionId ? '当前会话与输入草稿会保留。' : ''} |
| src/agent-client/cli-access-ui.js | 255 | 授权码只提交到 ${hostName}，不会保存。它不是账号密码或访问令牌。 |
| src/agent-client/git-changes.js | 625 | 改动 ${detail.files?.length ?? 0} 个文件 |
| src/agent-client/bot-watches.js | 93 | 文件 ${match.paths} |
| src/agent-client/session-panel.js | 114 | 显示另外 ${rows.length - limit} 项 |
| src/agent-client/bot-profile.js | 565 | 更新于 ${shortTime(task.updated)} |
| src/agent-client/worktrees-page.js | 130 | 未合入 +${ahead} |
| src/agent-client/worktrees-page.js | 139 | 未提交 ${wt.dirty_count} |
| src/agent-client/session-messaging.js | 87 | 未送达：${deliveryStatusLabels[status] ?? '通信未成功'} |
| src/agent-client/bot-connectors.js | 499 | 本机 TAPD 已就绪（${data.connector_env.tapd.source === 'kode' ? 'Kode 本机私有配置' :  |
| src/agent-client/bot-connectors.js | 445 | 本机 gh 已登录账号：${data.connector_env.github.account ?? '已认证'}。伙伴可直接通过本机 gh 读写 PR 与 Issue。 |
| src/agent-client/worktrees-page.js | 325 | 查看 Worktree ${branch} |
| src/agent-client/worktrees-page.js | 341 | 查看全部 ${item.nonPrimary.length} 个分支… |
| src/agent-client/wecom-settings.js | 58 | 检查完成：扫描 ${res.checked_chats ?? 0} 个会话，发现 ${res.published ?? 0} 条新消息 |
| src/agent-client/bots-page.js | 60 | 正在安装技能 ${index + 1}/${skills.length}：${skill.name} |
| src/agent-client/bots-page.js | 71 | 正在接入连接器 ${index + 1}/${connectors.length}：${label} |
| src/agent-client/account-devices.js | 731 | 正在查看远端设备：${activeRemote.name} |
| src/agent-client/account-devices.js | 922 | 正在查看远端设备：${device.name \|\| device.device_id} |
| src/agent-client/integration-hub.js | 410 | 正在登录 ${bulk.current ?? '…'} |
| src/agent-client/bots-page.js | 77 | 正在让 ${created.name} 准备向你打招呼… |
| src/agent-client/bots-page.js | 65 | 正在设置日常节奏 ${index + 1}/${routines.length}：${routine.name} |
| src/agent-client/account-devices.js | 701 | 此设备 · ${selfDevice.name} |
| src/agent-client/wecom-settings.js | 129 | 每 ${config.poll_interval_secs ?? 30} 秒 |
| src/agent-client/wecom-settings.js | 107 | 每个伙伴可以在「伙伴 → 连接器 → 企业微信」里绑定自己的机器人，填 Bot ID 和 Secret 即可，不需要在这里配置。这里只给旧版按会话绑定的连接器使用。 |
| src/agent-client/bot-watches.js | 61 | 每周${weekday.split(',').map(d => names[d]).join('、')} |
| src/agent-client/bot-watches.js | 63 | 每小时第 ${minute} 分 |
| src/agent-client/bot-connectors.js | 593 | 没授权的人呼叫机器人时，管理员 ${allowed[0]} 会在企微单聊里收到提醒，直接回复「允许 <ID>」或「移除 <ID>」即可。 |
| src/agent-client/bot-connectors.js | 400 | 添加 ${meta.name} |
| src/agent-client/input-presentation.js | 127 | 清空会话失败（HTTP ${response.status ?? '未知'}），请重试。 |
| src/agent-client/session-panel.js | 42 | 游离 HEAD · ${git.commit.slice(0, 8)} |
| src/agent-client/host-settings.js | 203 | 用于 Agent 创建的会话 · 最多 ${maxWords} 词 |
| src/agent-client/wecom-settings.js | 140 | 监听会话列表（${watched.length}） |
| src/agent-client/git-changes.js | 255 | 确定删除未跟踪文件「${item.path}」？此操作无法撤销。 |
| src/agent-client/git-changes.js | 255 | 确定放弃「${item.path}」的未暂存修改？此操作无法撤销。 |
| src/agent-client/worktrees-page.js | 667 | 移除 ${branchLabel} |
| src/agent-client/integration-hub.js | 309 | 移除 ${source.id} |
| src/agent-client/session-panel.js | 206 | 移除${noun}失败，请重试。 |
| src/agent-client/bot-connectors.js | 584 | 移除成员 ${id}？ |
| src/agent-client/git-changes.js | 563 | 筛选 ${totalCount} 个变更文件… |
| src/agent-client/bot-profile.js | 568 | 给 ${bot.name} 加一个要跟踪的任务 |
| src/agent-client/session-panel.js | 335 | 给 ${bot.name} 加一条任务… |
| src/agent-client/bot-board.js | 191 | 给 ${botsById.get(newBotId)?.name ?? '伙伴'} 添加一项任务… |
| src/agent-client/bot-board.js | 191 | 给 ${singleBot.name} 添加一项待办或跟踪任务… |
| src/agent-client/bot-connectors.js | 400 | 编辑 ${meta.name} |
| src/agent-client/agent-appearance-and-model.js | 169 | 编辑伙伴 ${bot.name} |
| src/agent-client/bots-page.js | 83 | 自动打招呼（${failure.message}） |
| src/agent-client/session-panel.js | 321 | 计划 ${count(waiting.length)} |
| src/agent-client/bot-profile.js | 687 | 记忆范围 bot:${bot.id} |
| src/agent-client/settings-page.js | 306 | 设置 ${p.name} 默认头像 |
| src/agent-client/agent-appearance-and-model.js | 169 | 设置 ${profile.name} 的头像与背景 |
| src/agent-client/settings-page.js | 294 | 设置 ${profile.name} 默认头像 |
| src/agent-client/worktrees-page.js | 686 | 该分支尚未合入默认分支，确认强制移除工作树 ${branchLabel}？ |
| src/agent-client/worktrees-page.js | 685 | 该工作树已合入并同步，但含有被忽略的文件，强制删除会连同这些文件一并删除，确认删除 ${branchLabel}？ |
| src/agent-client/worktrees-page.js | 683 | 该工作树有未提交改动，强制删除后不可恢复，确认删除 ${branchLabel}？ |
| src/agent-client/bots-page.js | 144 | 语气 · ${toneMeta(bot.tone).label} |
| src/agent-client/integration-hub.js | 372 | 请在 ${where} 配置中完成 ${row.name} 授权，完成后点击刷新状态 |
| src/agent-client/integration-hub.js | 147 | 读取超时：CLI 未在 ${MCP_STATUS_TIMEOUT / 1000} 秒内返回 MCP 状态 |
| src/agent-client/integration-hub.js | 386 | 跳过 ${skipped.length} 项（正在登录） |
| src/agent-client/remote-device-conversation.js | 748 | 输入消息发送到 ${device.name \|\| device.device_id}…（Enter 发送，Shift+Enter 换行） |
| src/agent-client/bots-page.js | 125 | 这些没设置成功，可以在伙伴设置里重试：${state.failed.join('、')} |
| src/agent-client/session-panel.js | 320 | 进行中 ${count(working.length)} |
| src/agent-client/worktrees-page.js | 798 | 进行中 (${activeTotal}) |
| src/agent-client/bots-page.js | 73 | 连接器 ${label}（${failure.message}） |
| src/agent-client/tapd-settings.js | 91 | 连接正常（${res.channel === 'mcp' ? 'MCP' : 'OpenAPI'}），共读取到 ${list.length} 个参与项目 |
| src/agent-client/remote-device-conversation.js | 6 | 退出码 ${value} |
| src/agent-client/session-panel.js | 492 | 退出码 ${value} |
| src/agent-client/memory-page.js | 317 | 选择 ${item.title \|\| item.id} |
| src/agent-client/cli-access-ui.js | 99 | 重试检查 ${profile.name} 登录状态 |
| src/agent-client/worktrees-page.js | 134 | 领先 ${base} ${ahead} 个提交${dirtyText} |
| src/agent-client/bot-watches.js | 95 | 频道 ${match.room} |
| src/agent-client/worktrees-page.js | 561 | （默认分支为 ${expectedBranch}）。如需切回默认分支并快进更新，可点击「同步主目录」。 |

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
