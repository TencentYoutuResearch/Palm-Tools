# 活动提醒最终设计稿

## 最终方案

- 桌面端 v1 只展示单层「待你处理」；不显示「通知/动态」页签，未读通知不进入活动提醒角标。
- 侧栏入口与页面标题统一为「活动提醒」；角标只计算待处理项，0 隐藏、1..99 精确、100+
  显示 `99+`，使用琥珀色。
- 卡片直接复用共享记忆组件体系：两列网格、同一行顶部对齐、`12px` 间距与圆角、
  左侧 `3px` 色条、头部胶囊、内嵌正文块和底部动作区；不做左右交错的瀑布流。
- 整卡可点击：异步待办打开上下文详情，阻塞会话项打开来源会话；操作按钮统一在右下角，
  次要在左、主操作在最右。
- 详情统一使用右侧 600px 抽屉：只覆盖活动提醒内容区并保留 Kode 侧栏与左侧列表上下文；
  头部和底部固定、正文独立滚动，窄于 720px 时占满内容区；任务摘要纯文本、完整上下文
  不截断、按钮统一 28px。阻塞会话项仍整卡直接回来源会话，不弹抽屉。
- 阻塞会话项 `approval / plan-review / question` 只在活动提醒提供导航，不复制批准或回答
  按钮；原会话中的原生卡片完成交互后才清除条目并下降角标。
- 异步任务复用现有 `KanbanCard` / `taskAct`；详情用于完整摘要、支持说明、步骤、工作区
  申请或 outbound 正文，不是普通审批的必经步骤。
- 企微自动回复草稿卡展示来源群、决定摘要与拟回复，可直接在卡片内确认发送或暂不处理；
  整卡进入详情查看完整上下文、编辑草稿并恢复失败状态。`sent` 只表示 API 已接受，
  `needs-review` 禁止自动重试。
- 会话内异步待办最终定位为原文审批锚点：放在产生它的对话轮次里，同轮多条聚合为一张，
  既可供活动提醒定位，也可在会话内直接审批；不做 sticky、不塞输入区、不改 TAPD/MR 面板。
  v1 先实现会话级跳转，实际内联卡片待生产者补齐稳定 `sourceAnchor` 后接入。
- 移动端保持 `upstream/main` 线上体验，不修改产品代码、测试或视觉。

## 文件

- `desktop-unified.png` / `desktop-unified.html`：桌面端最终设计稿；同步为
  `../activity-center.png` / `../activity-center.html`。
- `task-detail-drawer.png` / `task-detail-drawer.html`：待办详情右侧抽屉最终稿。
- `conversation-unified.png` / `conversation-unified.html`：会话内异步待办审批锚点设计稿；
  同步为 `../activity-center-conversation.png` / `../activity-center-conversation.html`。
- `../activity-center-wecom-detail.png`：企微回复草稿桌面详情（完整上下文、编辑、发送）。
- `../activity-center-wecom-needs-review.png`：企微回复草稿 `needs-review` 状态。

`final/` 下其余未被以上清单引用的文件属于历史探索稿，不属于最终交付。
