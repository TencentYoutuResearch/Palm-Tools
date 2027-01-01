import 'package:flutter/widgets.dart';

import '../../l10n/pa_strings.dart';
import '../protocol/bot_tasks.dart';
import '../protocol/pa.dart' show defaultPaName;

/// Mobile copy selected from the device language.
///
/// English is the default and Simplified Chinese is used for `zh` systems.
/// The strings introduced by the sign-out / unlinking flows are kept in a
/// per-language dictionary ([localized]) so a missing translation can never
/// silently fall back to the wrong language for some of them. Copy that predates
/// the eight-language dictionary keeps its `zh` / `en` pair: a language without
/// a translation for one of those reads the English one.
class AppStrings {
  const AppStrings._(this.languageCode);

  final String languageCode;

  /// Order of every row in [localized].
  static const languageCodes = <String>[
    'zh',
    'en',
    'ja',
    'es',
    'fr',
    'de',
    'ru',
    'pt',
  ];

  static const english = AppStrings._('en');
  static const chinese = AppStrings._('zh');

  static AppStrings of(BuildContext context) =>
      forLocale(Localizations.maybeLocaleOf(context) ?? const Locale('en'));

  static AppStrings forLocale(Locale locale) =>
      AppStrings._(normalizeLanguage(locale.languageCode));

  /// `pt-BR` and `zh-Hans` name a language, not a new dictionary. Anything
  /// outside [languageCodes] reads English.
  static String normalizeLanguage(String raw) {
    final code = raw.toLowerCase().split(RegExp(r'[-_]')).first;
    return languageCodes.contains(code) ? code : 'en';
  }

  static final _paZh = lookupPaStrings(const Locale('zh'));
  static final _paEn = lookupPaStrings(const Locale('en'));
  PaStrings get alter => _zh ? _paZh : _paEn;

  String get decisionProxy => _zh ? '启用 PA 代决策' : 'Enable PA decisions';
  String get decisionCap => _zh ? '自主级别上限' : 'Autonomy cap';
  String get proactiveTitle => const [
    '主动托管', 'Proactive decisions', 'おまかせ判断', 'Decisiones proactivas',
    'Décisions proactives', 'Proaktive Entscheidungen', 'Автоматические решения',
    'Decisões proativas',
  ][languageCodes.indexOf(languageCode)];
  String get proactiveHint => const [
      '在安全边界内，PA 结合跨项目记忆与上下文代你答复伙伴。每次决定都有回执，你可随时推翻。',
      'Within safety limits, PA uses shared memory and context to answer partners for you. You can override any decision from its receipt.',
      '安全な範囲内で、PA が共有メモリと文脈を基に代理で回答します。記録からいつでも判断を取り消せます。',
      'Dentro de los límites de seguridad, PA responde según la memoria global y el contexto. Puedes revocar cada decisión desde su registro.',
      'Dans les limites de sécurité, PA répond selon la mémoire globale et le contexte. Chaque décision est révocable depuis son reçu.',
      'PA antwortet im sicheren Rahmen anhand von globalem Speicher und Kontext. Jede Entscheidung ist im Protokoll widerrufbar.',
      'В безопасных пределах PA отвечает за вас с учётом общей памяти и контекста. Любое решение можно отменить в журнале.',
      'Dentro dos limites de segurança, o PA responde com base na memória global e no contexto. Você pode reverter cada decisão pelo registro.',
    ][languageCodes.indexOf(languageCode)];
  String decisionCapLabel(String cap) => switch (cap) {
    'alter_ego' => const [
      '主动托管（默认）',
      'Proactive decisions (default)',
      'おまかせ判断（既定）',
      'Decisiones proactivas (predeterminado)',
      'Décisions proactives (par défaut)',
      'Proaktive Entscheidungen (Standard)',
      'Автоматические решения (по умолчанию)',
      'Decisões proativas (padrão)',
    ][languageCodes.indexOf(languageCode)],
    'L1' => _zh ? 'L1 · 命中已授权策略时自动代批' : 'L1 · Auto-approve under authorized policies',
    'L2' => _zh ? 'L2 · PA 预审，由你拍板' : 'L2 · PA reviews, you decide',
    _ => _zh ? '观察模式 · 仅记录' : 'Observe · Record only',
  };
  String get decisionQueue => _zh ? '决策与回执' : 'Decisions and receipts';
  String get decisionEndorse => _zh ? '认可' : 'Endorse';
  String get decisionOverride => _zh ? '推翻' : 'Override';
  String get decisionApproved => _zh ? 'PA 已代批' : 'PA approved';
  String get decisionReview => _zh ? 'L2 预审' : 'L2 review';
  String get decisionWhy => _zh ? '理由：' : 'Why: ';
  String get decisionPolicy => _zh ? '策略' : 'Policy';
  String get decisionNote => _zh ? '补充理由（可选）' : 'Reason (optional)';
  String get decisionPromote => _zh ? '确认晋升至 L1' : 'Promote to L1';
  String get decisionConfirm => _zh ? '确认 L2 策略' : 'Confirm L2 policy';
  String get decisionDismiss => _zh ? '忽略' : 'Dismiss';
  String get decisionRetry => _zh ? '重试' : 'Retry';
  bool get _zh => languageCode == 'zh';

  String get glassSessions => _zh ? '会话' : 'Sessions';
  String get glassRemote => _zh ? '远程' : 'Remote';
  String get glassQuotas => _zh ? '余量' : 'Quotas';
  String get glassSubscriptionQuotas =>
      _zh ? '订阅额度' : 'Subscription Quotas';
  String get glassSettings => _zh ? '设置' : 'Settings';
  String get glassAppearance => _zh ? '外观' : 'Appearance';
  String get glassAppearanceSection => _zh ? '外观与主题色' : 'Appearance';
  String get glassConversationPreferences =>
      _zh ? '对话与输入偏好' : 'Preferences';
  String get glassSpeechSubtitle =>
      _zh ? '长按麦克风可随时快速切换' : 'Long-press mic in chat to switch';
  String get glassLiveSync => _zh ? '实时同步' : 'Refresh';
  String get glassSystem => _zh ? '跟随系统' : 'System';
  String get glassLight => _zh ? '浅色' : 'Light';
  String get glassDark => _zh ? '深色' : 'Dark';
  String get glassMotion => _zh ? '背景流光光点动画' : 'Animated background lights';
  String get glassCustom => _zh ? '自定义主题色' : 'Custom accent';
  String get glassDone => _zh ? '完成' : 'Done';
  String get glassCurrentDevice => _zh ? '当前设备' : 'Current device';
  String get glassCachedDevices => _zh ? '多设备缓存' : 'Cached devices';
  String get glassQuotaEmpty =>
      _zh ? '暂无订阅余量' : 'No subscription quota available';
  String get glassQuotaOffline =>
      _zh ? '无法获取订阅余量' : 'Quota is temporarily unavailable';
  String get glassRefresh => _zh ? '刷新余量' : 'Refresh quotas';
  String get glassLowQuota =>
      _zh ? '订阅余量低于 20%' : 'Subscription quota below 20%';
  String get glassExhausted => _zh ? '订阅余量已用完' : 'Subscription quota exhausted';
  String get glassNewSession => _zh ? '新建会话' : 'New session';
  String get glassNewGreeting =>
      _zh ? '你好，想从哪里开始？' : 'What would you like to work on?';
  String get glassNewHint => _zh
      ? '选择工作区、模型和权限，然后发送第一条消息。'
      : 'Choose a workspace, model and permission mode, then send your first message.';
  String get glassSpeechLanguage => _zh ? '语音听写语言' : 'Dictation language';
  String glassSharedQuota(String percent) =>
      _zh ? '订阅共享余量 $percent%' : 'Shared subscription quota · $percent%';
  String get glassHue => _zh ? '色相' : 'Hue';
  String get glassSaturation => _zh ? '饱和度' : 'Saturation';
  String get glassLightness => _zh ? '亮度' : 'Lightness';

  List<String> get glassPresets => _zh
      ? const ['星云柔蓝', '石墨雾黑', '钛金冷雾', '暮光靛紫', '琥珀暖金', '珊瑚绯红']
      : const [
          'Nebula Blue',
          'Graphite',
          'Titanium',
          'Twilight Indigo',
          'Amber',
          'Coral',
        ];

  String glassCachedAt(String time) => _zh ? '已缓存 · $time' : 'Cached · $time';
  String glassResetIn(String time) => _zh ? '$time 后重置' : 'Resets in $time';

  // ---- Video preview & cache playback ----
  String get videoLoadingCache =>
      _zh ? '正在打开本地缓存视频…' : 'Opening cached video…';
  String get videoStreamingLoading =>
      _zh ? '正在流式加载视频…' : 'Streaming video…';
  String get videoStreamingSlowHint => _zh
      ? '当前网络或中继较慢，仍在流式缓冲中，可继续等待或切换为整包下载播放'
      : 'Network or relay is slow; still buffering. Keep waiting or switch to full download.';
  String get videoSwitchToDownload =>
      _zh ? '切换整包下载' : 'Download full video';
  String get videoFallbackDownloading =>
      _zh ? '流式播放暂不可用，正在回退整包下载…' : 'Streaming unavailable, downloading full video…';
  String get videoTimeoutFallbackDownloading =>
      _zh ? '流式缓冲超时，正在回退整包下载…' : 'Streaming timed out, downloading full video…';
  String get videoManualDownloading =>
      _zh ? '正在下载完整视频到本地缓存…' : 'Downloading full video to cache…';
  String get videoCacheRetryLoading =>
      _zh ? '本地缓存播放异常，已清理并尝试重新加载…' : 'Cached video failed to play; cleared cache and retrying…';
  String get videoUnavailable =>
      _zh ? '视频暂时无法播放或格式不受支持' : 'Video unavailable or format unsupported.';
  String get videoRetry => _zh ? '重试' : 'Retry';
  String get videoDownloadToPlay =>
      _zh ? '下载到本地播放' : 'Download to play';
  String get videoOfflineCacheHint => _zh
      ? '网络较慢或离线，正在播放本地缓存视频'
      : 'Slow network or offline — playing cached video';

  // ---- PA & Memory Archive (strictly no "全局" / "Global") ----
  String get paTitle => 'PA';
  String get paTabChat => _zh ? '对话' : 'Chat';
  String get paTabInbox => _zh ? '待拍板' : 'Inbox';
  String get paAttachmentsOffline => _zh
      ? '主设备离线时暂不支持发送附件'
      : 'Attachments are unavailable while the primary device is offline';
  String get paAddAttachments => _zh ? '添加附件' : 'Add attachments';
  String paOfflineQueue(int n) => _zh
      ? '$n 条消息离线排队中，主设备恢复在线后自动派发'
      : '$n messages queued until the primary device reconnects';
  String get paTabTasks => _zh ? '任务' : 'Tasks';
  String get paTabPartners => _zh ? '伙伴' : 'Partners';
  String get paTabStandards => _zh ? '偏好与标准' : 'Preferences & Standards';
  String get paOpenSharedMemory =>
      _zh ? '查看共享记忆库 ↗' : 'Open Shared Memory ↗';
  String get paLegacyMemoryNotice => _zh
      ? 'MEMORY.md 中有历史手写内容，请迁入共享记忆后审核；此处只读。'
      : 'MEMORY.md has handwritten history. Migrate it to Shared Memory for review; read-only here.';
  String get paHubLabel => _zh ? '统一中枢' : 'Hub';
  String paHubPendingCount(int count) => _zh ? '$count 待处理' : '$count pending';
  String get paTasksFilterPending => _zh ? '待拍板' : 'Pending';
  String get paTasksFilterInProgress => _zh ? '进行中' : 'Active';
  String get paTasksFilterWaiting => _zh ? '等待中' : 'Waiting';
  String get paTasksEmptyPending => _zh ? '暂无待拍板任务或提案' : 'No pending tasks or proposals';
  String get paTasksEmptyFiltered => _zh ? '当前筛选下暂无任务' : 'No tasks in this filter';
  String get memoryApprove => _zh ? '批准' : 'Approve';
  String get memoryEdit => _zh ? '编辑' : 'Edit';
  String get memoryReject => _zh ? '拒绝' : 'Reject';
  String get memoryBlacklist => _zh ? '拉黑' : 'Blacklist';
  String get memorySearchHint => _zh ? '搜索共享记忆标题、标签或项目…' : 'Search memories';
  String get memoryNoPending => _zh ? '暂无待审核记忆' : 'No memories waiting for review';
  String get memoryNoRecent => _zh ? '暂无近期记忆' : 'No recent memories';
  String get memoryNoMatch => _zh ? '没有匹配的记忆' : 'No matching memories';
  String get memoryRecentHeading => _zh ? '近期记忆库' : 'Recent memories';
  String get memoryLoadFailed => _zh ? '无法加载记忆' : 'Could not load memories';
  String get memoryReviewFailed => _zh ? '无法审核这条记忆。' : 'Could not review this memory.';
  String get memoryRationale => _zh ? '依据' : 'Rationale';
  String memoryConfidence(int pct) => _zh ? '$pct% 置信度' : '$pct% confidence';
  String get paTasteCards => _zh ? '品位卡' : 'Taste Cards';
  String get paDodRules => _zh ? '验证规则' : 'Verification Rules';
  String get paActiveThreads => _zh ? '活跃主线' : 'Active Threads';
  String get paEpisodes => _zh ? '蒸馏记录' : 'Distilled Episodes';
  String get paIncognito => _zh ? '无痕会话' : 'Incognito chat';
  String get paIncognitoActive => _zh ? '无痕中' : 'Incognito';
  String get paExitIncognito => _zh ? '退出无痕' : 'Exit incognito';
  String get paExitIncognitoHint => _zh
      ? '退出无痕会话并返回主线（临时记录将被清除）'
      : 'Exit incognito and return to the main chat. Temporary history will be cleared.';
  String get paAutoEmpty => _zh
      ? '使用中自动沉淀，无需手动填写'
      : 'Preferences are learned as you work. No setup needed.';
  String get paManualAdd => _zh ? '手动补充偏好' : 'Add preferences manually';
  String paEvent(String kind) => switch (kind) {
    'wake_degradation' => _zh ? '委派劣化' : 'Delegation degraded',
    'wake_patrol' => _zh ? '自动巡检' : 'Automatic patrol',
    'wake_decision' => _zh ? '决策代审' : 'Decision review',
    'wake_delivery_audit' => _zh ? '交付初审' : 'Delivery review',
    'reflection' => _zh ? '每日复盘' : 'Daily reflection',
    _ => _zh ? '系统事件' : 'System event',
  };
  String paEvoKindLabel(String kind) => switch (kind) {
    'tune_delegation_role' => _zh ? '委派路由调优' : 'Delegation route tuning',
    'tune_partner_config' => _zh ? '伙伴权限调优' : 'Partner config tuning',
    'create_partner' => _zh ? '新建全装备伙伴' : 'Create equipped partner',
    'equip_partner' => _zh ? '老伙伴装备升级' : 'Upgrade partner kit',
    'archive_partner' => _zh ? '无损归档伙伴' : 'Lossless partner archival',
    'evolve_pa_dod' => _zh ? 'PA 自我进化 · DoD' : 'PA self-evolution · DoD',
    _ => _zh ? 'PA 自我进化 · SOP' : 'PA self-evolution · SOP',
  };
  String get paEvoL2Badge => _zh ? 'L2 预审拍板' : 'L2 Owner review';
  String get paEvoL3Badge => _zh ? 'L3 本人确认红线' : 'L3 Owner redline';
  String get paEvoTrialBadge => _zh ? '试用监控中' : 'In 7d trial';
  String get paEvoRejectedBadge => _zh ? '已驳回' : 'Rejected';
  String get paEvoCurrentRoute => _zh ? '当前劣化路由' : 'Current route';
  String get paEvoTargetRoute => _zh ? '推荐切换目标' : 'Recommended target';
  String get paEvoRecommended => _zh ? '推荐' : 'Recommended';
  String get paEvoTweakEffort => _zh ? '微调推理档位后再批准' : 'Adjust reasoning effort';
  String get paEvoBeforeConfig => _zh ? '当前权限 / 配置' : 'Current config';
  String get paEvoAfterConfig => _zh ? '变更目标' : 'Target config';
  String get paEvoL3Warning => _zh
      ? 'L3 本人确认红线：涉及高危权限变更，禁止 PA 自动代批'
      : 'L3 redline: high-privilege change requires explicit owner confirmation.';
  String get paEvoL3CheckText => _zh
      ? '我已核实该高危变更并确认本人授权执行，同时接受 7 天试用监控与随时一键回滚。'
      : 'I verify this high-privilege change and accept 7-day trial monitoring with one-tap rollback.';
  String get paEvoApproveTrial => _zh ? '批准并开启 7 天试用' : 'Approve & start 7d trial';
  String get paEvoApproveL3 => _zh ? '本人确认提权' : 'Confirm privilege elevation';
  String get paEvoApproveArchive => _zh ? '确认无损归档' : 'Confirm lossless archive';
  String get paEvoArchivePromise => _zh
      ? '无损归档承诺：仅停用定时巡检 Cron 并从侧栏隐藏；完整保留专属记忆库与伙伴空间目录，随时可一键恢复。'
      : 'Lossless archive: stops scheduled Cron and hides from sidebar while keeping memory & workspace intact for instant restore.';
  String get paEvoWorkspaces => _zh ? '绑定工作区' : 'Workspaces';
  String get paEvoSkills => _zh ? '预装四端技能' : 'Installed skills';
  String get paEvoRuntime => _zh ? '默认引擎与档位' : 'Engine & effort';
  String get paEvoCron => _zh ? '例行巡检 Cron' : 'Scheduled Cron';
  String get paEvoDiffProtected => _zh ? '原子补丁 · 7天试用保护' : 'Atomic patch · 7d trial';
  String get paEvoTrialMonitoring => _zh ? '7 天试用监控中' : '7-day trial monitoring';
  String paEvoTrialDay(int day) => _zh ? '第 $day/7 天' : 'Day $day/7';
  String paEvoTrialRuns(int count) => _zh ? '已跑 $count/5 单' : '$count/5 runs';
  String get paEvoRevert => _zh ? '一键回滚' : 'Revert';
  String paPromoTitle(int count) => _zh
      ? '已连续 $count 次按此偏好处理（零推翻）· 建议升为 L1 自动代办'
      : '$count consecutive approvals with zero overrides · Promote to L1';
  String get paPromoTitleDone => _zh
      ? '已晋升为 L1 自动代办 · 下次同类场景将自动执行并附回执'
      : 'Promoted to L1 auto-execute · Future matches run with receipt';
  String get paPromoAccept => _zh ? '一键升为 L1 自动代办' : 'Promote to L1';
  String get paPromoKeepL2 => _zh ? '保持 L2' : 'Keep L2';
  String get paFleetHealth => _zh ? '舰队健康度' : 'Fleet health';
  String get paFleetInFlight => _zh ? '在途子任务' : 'In-flight tasks';
  String get paFleetAlerts => _zh ? '配额 / 劣化告警' : 'Quota / degradation';
  String get paFleetIdle => _zh ? '闲置伙伴治理' : 'Idle governance';
  String get paFleetAllDevices => _zh ? '全部设备' : 'All devices';
  String get paFleetFilterAll => _zh ? '全部' : 'All';
  String get paFleetFilterBusy => _zh ? '进行中' : 'Busy';
  String get paFleetFilterAlert => _zh ? '告警' : 'Alert';
  String get paFleetFilterReady => _zh ? '待命' : 'Ready';
  String get paFleetFilterOffline => _zh ? '离线' : 'Offline';
  String get paFleetDegraded => _zh ? '已劣化' : 'Degraded';
  String get paFleetQuotaHigh => _zh ? '配额压力偏高' : 'High quota pressure';
  String get paFleetQuotaHealthy => _zh ? '配额健康' : 'Quota healthy';
  String get paIncogSub => _zh
      ? '进行私密、一次性的临时讨论。此空间完全旁路记忆沉淀与跨设备活动轨迹。'
      : 'Private, one-off discussion completely isolated from memory distillation and cross-device activity.';
  String get paIncogPromise1Title => _zh ? '独立临时上下文' : 'Isolated context';
  String get paIncogPromise1Body => _zh
      ? '仅在当前会话窗口存活，不读取也不污染主线上下文与队列。'
      : 'Lives only in this window; never reads or pollutes main context or queues.';
  String get paIncogPromise2Title => _zh ? '记忆复盘旁路' : 'Memory & review bypass';
  String get paIncogPromise2Body => _zh
      ? '不触发每日深度复盘、品位卡蒸馏，也不会记录到统一收件箱。'
      : 'Skips daily reflections, taste distillation, and unified inbox logs.';
  String get paIncogPromise3Title => _zh ? '退出即刻销毁' : 'Cleared on exit';
  String get paIncogPromise3Body => _zh
      ? '退出无痕会话返回主线或关闭页面时，临时记录自动清除。'
      : 'Temporary history is wiped automatically when exiting incognito.';
  String get paLockTitle => _zh
      ? '底层文件直写已封锁 · SOP / DoD 处于受保护只读状态'
      : 'Direct file writes locked · SOP / DoD are read-only';
  String get paLockBody => _zh
      ? 'AGENT.md 与 SOP.md 已启用 0444 只读锁；所有变更经进化提案留痕并受 7 天试用保护。'
      : 'AGENT.md and SOP.md are protected with 0444 read-only locks; changes go through proposals with a 7-day trial.';
  String get paLockReadOnlyBadge => _zh ? '只读受保护 · 仅提案可改' : 'Read-only · Proposal only';
  String get paLockPreviewBtn => _zh ? '只读全屏预览' : 'Read-only preview';
  String get paHabitLedgerTitle => _zh ? '已习得习惯与分层授权规则' : 'Learned habits & autonomy rules';
  String get paHabitEmpty => _zh
      ? '暂无已习得习惯规则，日常审批决策会自动沉淀至此。'
      : 'No learned habit rules yet. Routine owner decisions accumulate here.';
  String get paHabitTierL1 => _zh ? 'L1 自动代办' : 'L1 Auto';
  String get paHabitTierL2 => _zh ? 'L2 预审拍板' : 'L2 Review';
  String get paHabitTierL3 => _zh ? 'L3 本人确认红线' : 'L3 Redline';
  String get paHabitLocked => _zh ? '不可降级保护' : 'Locked redline';
  String get paHabitDemoteL2 => _zh ? '降级为 L2' : 'Demote L2';
  String get paHabitPromoteL1 => _zh ? '升为 L1' : 'Promote L1';
  String get paSysTriggerRule => _zh ? '触发规则' : 'Trigger';
  String paEventReason(String reason) => switch (reason) {
    'stalled' => _zh ? '进度停滞' : 'Stalled',
    'unclosed' => _zh ? '待跟进' : 'Follow-up needed',
    _ => reason,
  };
  String get paSkip => _zh ? '跳过' : 'Skip';
  String paBackgroundCount(int count) => _zh ? '后台任务 · $count' : 'Background tasks · $count';
  String get paBlankContext => _zh ? '无痕会话 · 独立空白上下文' : 'Incognito · Separate, empty context';
  String get paQueue => _zh ? '排队发送' : 'Queue message';
  String get paSteerFallback =>
      _zh ? '不支持插话，已排队' : 'Steering unavailable. Message queued.';
  String get paSteer => _zh ? '插话' : 'Steer';
  String get paRetryRestore => _zh ? '重试重注' : 'Retry restore';
  String paCompact(String phase) => switch (phase) {
    'reinjected' => _zh ? '已恢复上下文' : 'Context restored',
    'degraded' => _zh ? '恢复失败' : 'Restore failed',
    _ => _zh ? '正在整理上下文' : 'Compacting context',
  };
  String paSource(String source) => switch (source) {
    'auto' => _zh ? '自动沉淀' : 'Learned',
    'approved' => _zh ? '审批' : 'Approved',
    _ => _zh ? '手动' : 'Manual',
  };
  String get paPrivateSession => _zh ? '私密会话' : 'Private Session';
  String get paPrivateSessionSubtitle =>
      _zh
      ? '当前为无痕会话 · 不参与记忆提炼与活动记录，退出后自动清除'
      : 'Incognito chat · Excluded from memory and activity logs. History clears on exit.';
  String get paEntryDefaultSubtitle =>
      _zh ? '随时对话、拍板提案或查看伙伴进度' : 'Chat, review proposals, or check partners';
  String paEntryStatusPending(int sopCount, int pendingCount) => _zh
      ? '已沉淀 $sopCount 条 SOP · $pendingCount 项提案待审'
      : '$sopCount SOPs · $pendingCount pending';
  String paEntryStatusReady(int sopCount) =>
      _zh ? '已沉淀 $sopCount 条 SOP · 运行就绪' : '$sopCount SOPs · Ready';
  String paChatEmptyTitleWithName(String name) =>
      _zh ? '随时与 $name 对话' : 'Start a conversation with $name';
  String get paAlterTabIdentity => _zh ? '形象与同步' : 'Identity & Git';
  String get paIdentitySectionTitle => _zh ? '替身形象' : 'Identity';
  String get paIdentityNameLabel => _zh ? '替身名称' : 'Display name';
  String get paIdentityNameHint =>
      _zh ? '留空重置为 $defaultPaName' : 'Leave empty for $defaultPaName';
  String get paIdentityAvatarLabel => _zh ? '头像选择' : 'Avatar';
  String get paIdentityAvatarDefault => _zh ? '默认星芒' : 'Starburst';
  String get paIdentityAvatarCustomHint =>
      _zh ? '输入 gallery/<id> 或留空使用星芒图标' : 'gallery/<id> or leave empty';
  String paIdentitySopCount(int count) =>
      _zh ? '已沉淀 $count 条 SOP' : '$count SOPs distilled';
  String get paGitSectionTitle => _zh ? 'Git 版本同步' : 'Git Version Sync';
  String get paGitBranchLabel => _zh ? '分支' : 'Branch';
  String get paGitHeadLabel => 'HEAD';
  String get paGitStatusSynced => _zh ? '已同步' : 'Synced';
  String get paGitStatusPending => _zh ? '待同步' : 'Sync pending';
  String get paGitStatusDirty => _zh ? '有未提交变更' : 'Uncommitted changes';
  String paGitLastSync(String time) => _zh ? '最近同步 · $time' : 'Synced · $time';
  String get paGitNeverSynced => _zh ? '尚未同步' : 'Not synced yet';
  String get paGitInheritRemote =>
      _zh ? '继承共享记忆远程库' : 'Inherit shared memory remote';
  String get paGitCustomRemote => _zh ? '自定义远程仓库' : 'Custom remote URL';
  String get paGitCustomRemoteHint => 'https://... 或 git@...';
  String get paGitAutoSync => _zh ? '自动同步' : 'Auto sync';
  String get paGitAutoPush => _zh ? '自动推送' : 'Auto push';
  String get paGitSaveSettings => _zh ? '保存设置' : 'Save settings';
  String get paGitSyncNow => _zh ? '立即同步' : 'Sync now';
  String get paGitSyncedNotice => _zh ? '已完成 Git 同步' : 'Git sync completed';
  String get paGitUnsupported =>
      _zh ? '当前服务端暂不支持 PA Git 同步' : 'PA Git sync is unavailable on this server';
  String paDevicesOnlineCount(int count) =>
      _zh ? '$count 台设备在线' : '$count online';
  String paPendingCount(int count) => _zh ? '$count 待拍板' : '$count pending';
  String get paEnter => _zh ? '进入' : 'Open';
  String get paFilterPending => _zh ? '待处理' : 'Pending';
  String get paFilterAll => _zh ? '全部' : 'All';
  String get paActionApproveOnce => _zh ? '仅此一次' : 'Approve Once';
  String get paActionDraftWorktree => _zh ? '草稿试跑' : 'Draft Worktree';
  String get paActionTrustCategory => _zh ? '信任此类' : 'Trust Category';
  String get paActionIgnoreDemote => _zh ? '忽略降权' : 'Ignore';
  String get paActionDiscuss => _zh ? '跟 PA 聊聊' : 'Discuss with PA';
  String get paQuote => _zh ? '引用' : 'Quote';
  String get paQuoteYou => _zh ? '你' : 'You';
  String get paChatPlaceholder => paChatPlaceholderFor('PA');
  String paChatPlaceholderFor(String name) =>
      _zh ? '直接给 $name 发消息，或输入 @ 调度伙伴…' : 'Message $name, or type @ to mention a partner…';
  String get paChatEmptyTitle => _zh ? '随时与 PA 对话' : 'Start a conversation with PA';
  String get paChatEmptyBody => _zh
      ? '消息会自动路由至当前在线主设备；主设备离线时会进入离线队列并在上线后派发。'
      : 'Messages route to your primary online device, or queue offline until it reconnects.';
  String get paNewTopic => _zh ? '新话题' : 'New Topic';
  String get paNewTopicTooltip =>
      _zh ? '归档当前对话并开启新话题' : 'Archive thread & start new topic';
  String get paNewTopicRotated =>
      _zh ? '已归档至记忆，开启新话题' : 'Archived to memory — new topic started';
  String get paNewTopicUnsupported => _zh
      ? '当前服务暂不支持归档轮转，请升级服务端后重试'
      : 'This server does not support thread rotation yet. Update the server and retry.';
  String paNewTopicFailed(String error) =>
      _zh ? '开启新话题失败：$error' : 'Could not start new topic: $error';
  String get paMentionTriggerTooltip => _zh ? '提及伙伴 (@)' : 'Mention partner (@)';
  String get paMentionHeader => _zh ? '提及伙伴' : 'Mention a partner';
  String get paMentionEmpty => _zh ? '暂无可提及的伙伴' : 'No synced partners yet';
  String paPartnerBusyCount(int count) => _zh ? '$count 项进行中' : '$count active';
  String get paPartnerIdle => _zh ? '空闲' : 'Available';
  String get paPartnerTasksHeading => _zh ? '进行中任务' : 'Active tasks';
  List<String> get paQuickPrompts => _zh
      ? const [
          '梳理今天各设备伙伴的进展与阻塞',
          '汇总待拍板事项并给出优先级建议',
          '检查近期遗留待办与潜在风险',
        ]
      : const [
          'Summarize partner progress and blockers across devices',
          'Triage pending proposals with priority recommendations',
          'Review open loops and upcoming risks',
        ];
  String get paStatusSending => _zh ? '发送中…' : 'Sending…';
  String get paStatusDispatched => _zh ? '已派发' : 'Dispatched';
  String get paStatusQueuedOffline => _zh ? '离线排队中' : 'Queued offline';
  String get paStatusQueuedOfflineDetail => _zh
      ? '离线排队中，主设备上线后自动回复'
      : 'Queued offline — replies automatically once primary device is online';
  String get paStatusFailed => _zh ? '发送失败' : 'Failed';
  String get paOpenSessionStream => _zh ? '查看 PA 会话流' : 'Open PA session';
  String get paDefaultModel => _zh ? '默认模型' : 'Default model';
  String get paChooseModelTooltip =>
      _zh ? '切换 PA 模型' : 'Choose PA model';
  String get paRuntimeSheetTitle => _zh ? '运行时与模型' : 'Runtime & Model';
  String get paRuntimeBackendSection =>
      _zh ? '运行时 · Agent' : 'Runtime · Agent';
  String get paRuntimeModelSection => _zh ? '模型' : 'Model';
  String get paRuntimeRotateHint => _zh
      ? '切换运行时将开启新对话线程，保留全部 PA 偏好与标准'
      : 'Switching runtime starts a new thread while keeping all PA preferences and standards';
  String paRuntimeRotated(String backend) => _zh
      ? '已切换至 $backend，开启新对话线程（记忆已保留）'
      : 'Switched to $backend — new thread started with memory preserved';
  String get paRuntimeUnsupported => _zh
      ? '当前服务暂不支持切换 PA 运行时，请升级服务端后重试'
      : 'This server does not support switching PA runtime yet. Update the server and retry.';
  String get paRuntimeLoadBackendsFailed =>
      _zh ? '无法加载可用运行时列表' : 'Could not load available runtimes.';
  String get paRuntimeNoBackends =>
      _zh ? '当前设备暂无可用运行时' : 'No runtimes available on this device.';
  String get paStreamingReply => _zh ? '正在回复…' : 'Replying…';
  String paModelSwitchFailed(String error) =>
      _zh ? '切换失败：$error' : 'Switch failed: $error';
  String paContextProposalLabel(String title) =>
      _zh ? '讨论提案：$title' : 'Proposal: $title';
  String get paInboxEmpty => _zh ? '暂无待拍板提案' : 'No proposals waiting';
  String get paInboxAllEmpty => _zh ? '暂无提案记录' : 'No proposals yet';
  String get paPartnersEmpty => _zh ? '暂无已同步设备与伙伴' : 'No synced devices yet';
  String get paDeviceOnline => _zh ? '在线' : 'Online';
  String get paDeviceOffline => _zh ? '离线' : 'Offline';
  String get paTaskActive => _zh ? '运行中' : 'Active';
  String get paTaskIdle => _zh ? '空闲' : 'Idle';
  String get paConflictRefreshed =>
      _zh ? '状态已更新，已为你自动刷新最新内容' : 'Updated elsewhere — refreshed to latest';
  String get paUnsupportedTitle => _zh ? '当前服务尚未启用 PA' : 'PA is not enabled on this server';
  String get paUnsupportedBody => _zh
      ? '升级桌面端或云端中继服务后即可使用 PA 对话、待拍板和「偏好与标准」。既有会话、伙伴与额度功能不受影响。'
      : 'Upgrade your desktop or relay server to enable PA chat, proposals, and the Preferences & Standards tab. Existing sessions and quotas continue working normally.';
  String get paUnsupportedShort => _zh ? '当前服务未启用 PA' : 'PA unavailable on server';
  String get paSlotEmptyHint => _zh ? '点击补充偏好…' : 'Tap to set preference…';
  String get paEditSlotTitle => _zh ? '编辑品位卡' : 'Edit Taste Card';
  String get paEditSlotHint =>
      _zh ? '用简短一句话描述你的偏好（最多 160 字）' : 'Describe your preference concisely (max 160 chars)';
  String get paSave => _zh ? '保存' : 'Save';
  String get paCancel => _zh ? '取消' : 'Cancel';
  String get paAddDodRule => _zh ? '新增规则' : 'Add rule';
  String get paDodEmpty => _zh ? '暂无自定义验证规则' : 'No verification rules yet';
  String get paDodTaskTypeHint => _zh ? '任务类型（如 ui / backend / test）' : 'Task type (e.g. ui, backend, test)';
  String get paDodRuleHint => _zh ? '验证标准（如 必须附真实渲染截图核验）' : 'Verification rule';
  String get paThreadsEmpty => _zh ? '暂无活跃主线' : 'No active threads yet';
  String get paEpisodesEmpty => _zh ? '暂无蒸馏记录' : 'No distilled episodes yet';
  String get paForgetEpisode => _zh ? '忘掉这条' : 'Forget';
  String get paClearEpisodes => _zh ? '清空' : 'Clear all';
  String get paClearEpisodesConfirm =>
      _zh ? '确认清空全部蒸馏记录？此操作不可撤销。' : 'Clear all distilled episodes? This cannot be undone.';
  String get paPrivateOnHint =>
      _zh ? '已开启私密会话：不参与记忆提炼与 PA 活动记录' : 'Private session enabled. Excluded from memory extraction and PA activity logs';
  String get paPrivateOffHint =>
      _zh ? '已关闭私密会话' : 'Private session disabled';

  String paTasteSlotLabel(String wireKey) => switch (wireKey) {
    'ui_visual' => _zh ? 'UI 视觉' : 'UI Visual',
    'layout_alignment' => _zh ? '布局对齐' : 'Layout Alignment',
    'code_style' => _zh ? '代码风格' : 'Code Style',
    'verification_rigor' => _zh ? '验证严谨度' : 'Verification Rigor',
    'communication_tone' => _zh ? '沟通风格' : 'Communication Tone',
    'tool_preference' => _zh ? '工具偏好' : 'Tool Preference',
    'safety_boundary' => _zh ? '安全边界' : 'Safety Boundary',
    'architecture_bias' => _zh ? '架构偏好' : 'Architecture Bias',
    _ => wireKey,
  };

  String get paAuditGithubPrs => _zh ? '核验 GitHub PR' : 'Verify GitHub PRs';
  String get paApproved => _zh ? '提案已批准' : 'Proposal approved';
  String paReviewError(String detail) =>
      !_zh || !detail.startsWith('L3 requires')
      ? detail
      : detail.contains('policy ceiling')
      ? 'L3 需要已获批的低风险类别，且策略允许编辑'
      : 'L3 需要低风险提案';
  String paProposalStatusLabel(String status, [Object? action]) {
    if (status == 'done' || status == 'cancelled') {
      switch (action) {
        case 'approve_once':
          return _zh ? '已批准' : 'Approved';
        case 'l3_draft':
        case 'draft_worktree':
          return _zh ? '草稿试跑' : 'Drafted';
        case 'trust_category_l3':
          return _zh ? '已信任此类' : 'Trusted';
        case 'ignore_demote':
          return _zh ? '已忽略' : 'Ignored';
        case 'discuss_with_pa':
          return _zh ? '已带入对话' : 'Discussed';
      }
      return status == 'done'
          ? (_zh ? '已完成' : 'Completed')
          : (_zh ? '已取消' : 'Cancelled');
    }
    return switch (status) {
      'pending' => _zh ? '待拍板' : 'Pending',
      'approved' || 'approved_once' => _zh ? '已批准' : 'Approved',
      'drafted' || 'draft_worktree' => _zh ? '草稿试跑' : 'Drafted',
      'trusted' || 'trust_category_l3' => _zh ? '已信任此类' : 'Trusted',
      'ignored' || 'ignore_demote' => _zh ? '已忽略' : 'Ignored',
      'discussed' || 'discuss_with_pa' => _zh ? '已带入对话' : 'Discussed',
      _ => status,
    };
  }

  String paProposalCategoryLabel(String category) => switch (category) {
    'architecture_smell' => alter.architecture,
    'pa-file' => alter.revision,
    'evolve_partner_memory' => _zh ? '伙伴记忆进化' : 'Partner Memory',
    'tune_partner_config' => _zh ? '伙伴配置调优' : 'Partner Config',
    'create_partner' => _zh ? '新建伙伴' : 'New Partner',
    'verification_dod' => _zh ? '验证规范 (DoD)' : 'Verification DoD',
    'delegation_route_revision' => _zh ? '派单路由修正' : 'Delegation Route',
    'partner_delegation' || 'delegation_role' =>
      _zh ? '伙伴委派更新' : 'Partner Delegation',
    'mind_bootstrap' || 'mind_distill' =>
      _zh ? '替身心智沉淀' : 'Alter-Ego Mind Sync',
    'evolution_revert_or_tune' => _zh ? '进化回滚/微调' : 'Evolution Tune',
    'morning_patrol' || 'daily_patrol' || 'patrol' =>
      _zh ? '巡检提案' : 'Patrol Proposal',
    _ => category,
  };

  String get paDelegationAutoApplied =>
      _zh ? '免批自动生效 · 审计记录' : 'Auto-applied · Audit record';
  String get paDelegationBefore => _zh ? '变更前' : 'Before';
  String get paDelegationAfter => _zh ? '变更后' : 'After';
  String get paDelegationEmpty => _zh ? '（未配置）' : '(Not set)';

  String get paConflictTitle =>
      _zh ? '检测到其他设备已更新至新版本' : 'Updated to a newer version on another device';
  String get paConflictRefreshRetry =>
      _zh ? '拉取最新并重试' : 'Refresh & Retry';
  String get paConflictResolvedElsewhere =>
      _zh ? '该条目已在其他设备处理完成' : 'This item was already updated elsewhere';
  String get paConflictDismiss => _zh ? '知道了' : 'Dismiss';
  String paProfileVersionBadge(int version) => 'v$version';

  String get paActiveDispatchesTitle =>
      _zh ? '正在联系的伙伴与在途派单' : 'Active Partner Contacts & Dispatches';
  String get paActiveDispatchesEmpty =>
      _zh ? '当前暂无在途派单或伙伴联络' : 'No active partner dispatches right now';
  String paContactingBanner(String partnerName, String statusLabel, int count) {
    if (_zh) {
      return '正在联系 $partnerName · $statusLabel · $count 项派单';
    }
    return 'Contacting $partnerName · $statusLabel · $count dispatches';
  }

  String get paCollabEvidence => const [
    '原因或核验依据', 'Reason or evidence', '理由または検証根拠', 'Motivo o evidencia',
    'Motif ou preuve', 'Grund oder Nachweis', 'Причина или подтверждение', 'Motivo ou evidência',
  ][languageCodes.indexOf(languageCode)];

  String get activityPaCollab => const [
    'PA 协同与回执', 'PA collaboration & receipts', 'PA 連携と記録',
    'Colaboración y registros PA', 'Collab. PA et reçus', 'PA-Zusammenarbeit & Belege',
    'Сотрудничество PA и квитанции', 'Colaboração PA e recibos',
  ][languageCodes.indexOf(languageCode)];

  String paCollabSummary(int total, int inProgress, int returned) {
    final today = const [
      '今日协同', 'Today', '今日の連携', 'Colaboración hoy', 'Collab. du jour',
      'Heutige Zusammenarbeit', 'Сотрудничество сегодня', 'Colaboração hoje',
    ][languageCodes.indexOf(languageCode)];
    final active = const [
      '进行中', 'In progress', '進行中', 'En curso', 'En cours', 'Läuft',
      'В работе', 'Em andamento',
    ][languageCodes.indexOf(languageCode)];
    final back = const [
      '打回', 'Returned', '差し戻し', 'Devuelto', 'Renvoyé', 'Zurückgegeben',
      'Возвращено', 'Devolvido',
    ][languageCodes.indexOf(languageCode)];
    return [
      '$today $total',
      if (inProgress > 0) '$active $inProgress',
      if (returned > 0) '$back $returned',
    ].join(' · ');
  }

  String get paCollabSectionActive => const [
    '进行中', 'In progress', '進行中', 'En curso', 'En cours', 'Läuft',
    'В работе', 'Em andamento',
  ][languageCodes.indexOf(languageCode)];

  String get paCollabSectionRecent => const [
    '最近 24 小时', 'Last 24 hours', '過去 24 時間', 'Últimas 24 h',
    'Dernières 24 h', 'Letzte 24 Std.', 'Последние 24 ч', 'Últimas 24 h',
  ][languageCodes.indexOf(languageCode)];

  String get paCollabOnlyRecent => const [
    '仅保留最近 24 小时协同轨迹', 'Only the last 24 hours of collaboration is kept',
    '直近 24 時間の連携のみ保持', 'Solo se conservan las últimas 24 h',
    'Seules les dernières 24 h sont conservées', 'Nur die letzten 24 Std. werden gespeichert',
    'Хранятся только последние 24 ч', 'Apenas as últimas 24 h são mantidas',
  ][languageCodes.indexOf(languageCode)];

  String paCollabKindLabel(String kind, {String state = '', String mode = ''}) {
    final index = languageCodes.indexOf(languageCode);
    return switch (kind) {
      'dispatch' => mode == 'ask'
          ? const ['已追问', 'Followed up', '追跡確認', 'Seguimiento', 'Relance', 'Nachgefragt', 'Уточнено', 'Cobrança'][index]
          : const ['已派单', 'Dispatched', '派单済み', 'Enviado', 'Envoyé', 'Beauftragt', 'Отправлено', 'Enviado'][index],
      'return_to_partner' => const ['已打回补证', 'Returned for proof', '差し戻し', 'Devuelto', 'Renvoyé', 'Zurückgegeben', 'Возвращено', 'Devolvido'][index],
      'delivery_review' => state == 'returned'
          ? const ['初审打回', 'Review returned', '初審差し戻し', 'Revisión devuelta', 'Revue renvoyée', 'Prüfung zurückgegeben', 'Проверка возвращена', 'Revisão devolvida'][index]
          : const ['交付初审通过', 'Delivery passed', '納品審査通過', 'Entrega aprobada', 'Livraison validée', 'Lieferung geprüft', 'Поставка принята', 'Entrega aprovada'][index],
      'orchestration_nudge' => mode == 'reassign'
          ? const ['已改派', 'Reassigned', '再割当', 'Reasignado', 'Réassigné', 'Neu zugewiesen', 'Переназначено', 'Reatribuído'][index]
          : const ['催办调度', 'Nudged', '催促', 'Recordatorio', 'Relance', 'Erinnerung', 'Напоминание', 'Lembrete'][index],
      _ => const ['代批', 'Auto-approved', '代理承認', 'Aprobado', 'Approuvé', 'Genehmigt', 'Одобрено', 'Aprovado'][index],
    };
  }

  String paDispatchesSummaryBanner(int activeCount, int totalCount) {
    if (_zh) {
      return activeCount > 0
          ? '$activeCount 项在途派单 · 共 $totalCount 项'
          : '$totalCount 项近期派单与子会话';
    }
    return activeCount > 0
        ? '$activeCount active · $totalCount dispatches'
        : '$totalCount recent dispatches';
  }

  String paContactStatusLabel(String status) => switch (status.toLowerCase()) {
    'return' => _zh ? '初审退回' : 'Review returned',
    'pass' => _zh ? '初审通过' : 'Review passed',
    'decision' => _zh ? '初审待拍板' : 'Review needs a decision',
    'contacting' => _zh ? '联络中' : 'Contacting',
    'queued_offline' => _zh ? '离线排队' : 'Queued offline',
    'in_progress' || 'running' || 'working' || 'busy' =>
      _zh ? '运行中' : 'Running',
    'waiting' => _zh ? '等待中' : 'Waiting',
    'replied' => _zh ? '已回复' : 'Replied',
    'completed' => _zh ? '已完成' : 'Completed',
    'rejected' => _zh ? '已拒绝' : 'Rejected',
    'expired' => _zh ? '已过期' : 'Expired',
    'failed' => _zh ? '失败' : 'Failed',
    _ => status,
  };

  String paDispatchKindLabel(String kind) => switch (kind.toLowerCase()) {
    'ask' || 'pa_ask' => _zh ? '向伙伴询问' : 'Ask',
    'task' || 'pa_task' => _zh ? '派单任务' : 'Task',
    'child_session' => _zh ? '子会话' : 'Child session',
    'partner_task' => _zh ? '伙伴任务' : 'Partner task',
    'subagent' => 'Subagent',
    _ => kind,
  };

  String get paOpenTargetSession => _zh ? '查看实时会话' : 'Open live session';

  String get paRevisionsTitle =>
      _zh ? '进化版本与效果评估' : 'Evolution Revisions & Evaluation';
  String get paRevisionsEmpty =>
      _zh ? '暂无进化版本记录' : 'No evolution revisions yet';
  String paRevisionLifecycleLabel(String lifecycle) =>
      switch (lifecycle.toLowerCase()) {
        'trial' => _zh ? '试跑中' : 'Trial',
        'validated' => _zh ? '已验证有效' : 'Validated',
        'reverted' => _zh ? '已回滚' : 'Reverted',
        _ => lifecycle,
      };
  String get paRevisionRevert => _zh ? '一键回滚' : 'Revert';
  String get paRevisionRevertedToast =>
      _zh ? '已回滚该进化版本' : 'Revision reverted';
  String paRevisionRevertFailed(String error) =>
      _zh ? '回滚失败：$error' : 'Revert failed: $error';
  String get paMetricReworkRate => _zh ? '返工率' : 'Rework';
  String get paMetricFirstPass => _zh ? '首次通过率' : 'First-Pass';
  String get paMetricCorrectionRate => _zh ? '纠偏率' : 'Corrections';
  String get paMetricEffectiveTokens => _zh ? '有效 Token' : 'Eff. Tokens';
  String paMetricSamples(int baseline, int observed) => _zh
      ? '样本 $baseline → $observed'
      : 'Samples $baseline → $observed';
  String get paVoiceStartTooltip => _zh ? '开始语音输入' : 'Start voice input';
  String get paVoiceStopTooltip => _zh ? '停止语音输入' : 'Stop voice input';
  String get paVoiceListening => _zh ? '正在听写…' : 'Listening…';
  String get paJumpToLatest => _zh ? '回到底部' : 'Jump to latest';

  int get _index {
    final index = languageCodes.indexOf(languageCode);
    return index < 0 ? languageCodes.indexOf('en') : index;
  }

  /// One row of the eight-language dictionary, with its `{name}`-style
  /// placeholders filled in. English is the answer for an unknown code.
  String _s(String key, [Map<String, String> args = const {}]) {
    final values = localized[key];
    assert(
      values != null && values.length == languageCodes.length,
      'every localized string needs ${languageCodes.length} languages: $key',
    );
    var text = values![_index];
    args.forEach((name, value) {
      text = text.replaceAll('{$name}', value);
    });
    return text;
  }

  // Partner task board
  String get botTasksTitle => _zh ? '伙伴任务' : 'Bot tasks';

  String botTasksSubtitle(int awaiting) {
    if (awaiting > 0) {
      return _zh ? '$awaiting 条待你处理' : '$awaiting waiting for your decision';
    }
    return _zh ? '全部任务与执行状态' : 'All tasks and progress';
  }

  String get allFilter => _zh ? '全部' : 'All';

  String statusLabel(String status) => switch (status) {
    BotTaskStatus.planned => _zh ? '计划中' : 'Planned',
    BotTaskStatus.inProgress => _zh ? '进行中' : 'In progress',
    BotTaskStatus.waiting => _zh ? '等待中' : 'Waiting',
    BotTaskStatus.needsUser => _zh ? '待你处理' : 'Needs you',
    BotTaskStatus.done => _zh ? '已完成' : 'Done',
    BotTaskStatus.cancelled => _zh ? '已取消' : 'Cancelled',
    _ => status.isEmpty ? (_zh ? '未知' : 'Unknown') : status,
  };

  String get reject => _zh ? '拒绝' : 'Reject';
  String get approve => _zh ? '同意' : 'Approve';
  String get start => _zh ? '开始' : 'Start';
  String get continueTask => _zh ? '继续' : 'Continue';
  String get complete => _zh ? '完成' : 'Complete';

  String get untitledTask => _zh ? '未命名任务' : 'Untitled task';
  String get loadingBotTasks => _zh ? '正在加载伙伴任务' : 'Loading bot tasks';
  String get pullToRefresh =>
      _zh ? '随时下拉刷新。' : 'Pull down to refresh at any time.';
  String get loadTasksFailed => _zh ? '无法加载任务' : 'Could not load tasks';
  String get retry => _s('retry');
  String get noBotTasks => _zh ? '暂无伙伴任务' : 'No bot tasks yet';
  String get noTasksWithStatus =>
      _zh ? '没有这个状态的任务' : 'No tasks with this status';
  String get noBotTasksHint => _zh
      ? '伙伴的审批和执行任务会显示在这里。'
      : 'Approvals and tasks from your bots will appear here.';
  String get tryAnotherFilter =>
      _zh ? '换个状态筛选查看更多任务。' : 'Try another status filter to see more tasks.';
  String get reviewFailed => _zh ? '无法处理这个任务。' : 'Could not review this task.';
  String get updateFailed => _zh ? '无法更新这个任务。' : 'Could not update this task.';

  // Task details
  String get taskDetails => _zh ? '任务详情' : 'Task details';
  String get moreActions => _zh ? '更多操作' : 'More actions';
  String get loadingTask => _zh ? '正在加载任务' : 'Loading task';
  String get taskUnavailable => _zh ? '任务不可用' : 'Task not available';
  String get fetchingLatestBoard =>
      _zh ? '正在获取最新任务板状态。' : 'Fetching the latest board state.';
  String get taskNotOnBoard =>
      _zh ? '这个任务已不在任务板上。' : 'This task is no longer on the board.';
  String get outboundDesktopOnlyHint => _zh
      ? '这条消息草稿请在 Kode 桌面端确认并发送。'
      : 'Send this draft from the Kode desktop app.';
  String get outboundMessageSection => _zh ? '待发送消息' : 'Message to send';
  String reasonPrefix(String reason) => _zh ? '原因：$reason' : 'Reason: $reason';
  String get suggestedSteps => _zh ? '建议步骤' : 'Suggested steps';
  String get pendingActionSection => _zh ? '待放行操作' : 'Pending action';
  String get suggestion => _zh ? '建议' : 'Suggestion';
  String get suggestionHint =>
      _zh ? '补充或修正建议（可选）' : 'Add or revise a suggestion (optional)';
  String get backgroundInfo => _zh ? '背景信息' : 'Background';
  String get showMore => _zh ? '展开全部' : 'Show all';
  String get showLess => _zh ? '收起' : 'Show less';

  // Task edit sheet and delete dialog
  String get updateTask => _zh ? '更新任务' : 'Update task';
  String get reasonOptional => _zh ? '原因（可选）' : 'Reason (optional)';
  String get deleteTask => _zh ? '删除任务' : 'Delete task';
  String get deleteTaskQuestion => _zh ? '删除任务？' : 'Delete task?';
  String get deleteTaskBody =>
      _zh ? '这个任务将从任务板移除。' : 'This task will be removed from the board.';
  String removeTaskQuestion(String title) =>
      _zh ? '从任务板移除“$title”？' : 'Remove “$title” from the board?';
  String get cancel => _s('cancel');
  String get delete => _zh ? '删除' : 'Delete';

  String get rejectedReason => _zh ? '已拒绝' : 'Rejected';
  String get waitingReason => _zh ? '等待中' : 'Waiting';
  String get needsUserInputReason => _zh ? '待用户处理' : 'Needs user input';
  String get cancelledReason => _zh ? '已取消' : 'Cancelled';

  String taskBoardCount(int count) =>
      _zh ? '任务板 ($count)' : 'Task board ($count)';
  String get taskBoard => _zh ? '任务板' : 'Task board';
  String get taskBoardPending => _zh ? '待确认' : 'Awaiting approval';
  String partnerPending(int count) =>
      _zh ? '$count 项待确认' : '$count awaiting approval';
  String partnerRunning(int count) =>
      _zh ? '$count 个子任务运行中' : '$count child sessions running';
  String partnerUnread(int count) => _zh ? '$count 条未读' : '$count unread';
  String get sessionSearchHint =>
      _zh ? '搜索伙伴、会话或工作区…' : 'Search sessions, bots, workspaces…';
  String get currentSessionSettings =>
      _zh ? '当前会话设置' : 'Current session settings';
  String get activityJustNow => _zh ? '刚刚' : 'Now';

  // Home / sessions navigation
  String get botTasksEntry => _zh ? '伙伴任务' : 'Bot tasks';
  String botTasksMenuLabel(int pending) => pending > 0
      ? (_zh ? '伙伴任务（$pending）' : 'Bot tasks ($pending)')
      : botTasksEntry;
  String botTasksTooltip(int pending) => pending > 0
      ? (_zh ? '伙伴任务（$pending 条待处理）' : 'Bot tasks ($pending pending)')
      : botTasksEntry;
  String get partnersSection => _zh ? '伙伴' : 'Bots';
  String get workspacesSection => _zh ? '工作区' : 'Workspaces';

  // Bot identity fallback
  String get partnerFallbackName => _zh ? '伙伴' : 'Partner';
  String botAvatarSemantics(String name) => _zh ? '$name 头像' : '$name avatar';

  // Session activity (matches DSH panelStateLabels)
  String sessionStatusLabel(String state) => switch (state) {
    'starting' => _zh ? '启动中' : 'Starting',
    'idle' => _zh ? '空闲' : 'Idle',
    'busy' => _zh ? '运行中' : 'Running',
    'delegating' => _zh ? '委派中' : 'Delegating',
    'awaiting' => _zh ? '等待确认' : 'Awaiting input',
    'done' => _zh ? '已完成' : 'Done',
    'failed' => _zh ? '执行报错' : 'Failed',
    'exited' => _zh ? '已结束' : 'Exited',
    _ => statusLabel(state),
  };

  String sessionStatusSemantics(String label) =>
      _zh ? '会话状态：$label' : 'Session status: $label';

  String agentStatusSemantics(String agent, String? label) => label == null
      ? (_zh ? '$agent 智能体' : '$agent agent')
      : (_zh ? '$agent 智能体，$label' : '$agent agent, $label');

  // Session composer: what the primary button does with the current draft.
  String get sendMessage => _zh ? '发送消息' : 'Send message';
  String get queueMessage => _zh ? '排队发送' : 'Queue message';
  String get steerMessage => _zh ? '直接插入当前轮' : 'Insert into current turn';
  String get longPressToSteerHint =>
      _zh ? '长按直接插入当前轮' : 'Long press to insert into current turn';
  String get longPressToQueueHint =>
      _zh ? '长按改为排队发送' : 'Long press to queue instead';
  String get saveQueuedMessage => _zh ? '保存排队消息' : 'Save queued message';
  String get stopAgent => _zh ? '停止生成' : 'Stop agent';
  String get stoppingAgent => _zh ? '正在停止' : 'Stopping agent';
  String get waitingForAttachments =>
      _zh ? '等待附件上传完成' : 'Waiting for attachments to upload';

  // Queue dock above the composer
  String queuedCount(int count) => _zh ? '$count 条排队消息' : '$count queued';
  String queuedWaitCompact(String wait) => _zh ? '已等待 $wait' : 'waited $wait';
  String get steerAllQueued => _zh ? '全部插入' : 'Insert all';
  String get editQueuedMessage => _zh ? '编辑排队消息' : 'Edit queued message';
  String get removeQueuedMessage => _zh ? '撤回排队消息' : 'Remove queued message';
  String get editingQueuedBanner => _zh ? '正在编辑排队消息' : 'Editing queued message';
  String get cancelEditing => _zh ? '取消编辑' : 'Cancel editing';
  String get backfillToComposer => _zh ? '回填' : 'Restore';

  // Queue stalls and failed queue actions
  String queueStalledRetrying(int attempts, String error) => _zh
      ? '队列暂时无法启动，桌面端正在重试（已 $attempts 次）：$error'
      : "The queue can't start yet. The desktop is retrying ($attempts attempts): $error";
  String queueStalledStopped(String error) => _zh
      ? '队列已停止重试：$error。修复原因或发送新消息后会继续处理。'
      : 'The desktop stopped retrying the queue: $error. Fix the cause or send a new message to continue.';
  String get steerFallbackQueued =>
      _zh ? '当前无法直接插入，已加入待发送队列' : "Couldn't insert now — added to queue.";
  String get steerUnsupported => _zh
      ? '当前会话不支持直接插入，消息保留在队列中'
      : "This session doesn't support steering — kept in queue.";
  String get steerUnsupportedServer => _zh
      ? '这台同步服务器版本太旧，无法在运行中插入消息。请升级服务器后重试。'
      : 'This sync server is too old to insert messages mid-turn. Update it and try again.';
  String get steerUnsupportedHint =>
      _zh ? '此会话不支持直接插入' : "This session doesn't support steering";
  String get queueItemAlreadySent =>
      _zh ? '这条消息已开始处理' : 'This message is already being processed.';
  String get queueEditAlreadySent => _zh
      ? '消息已开始处理，修改内容已保留在输入框'
      : 'Message already sent — your edits remain in the composer.';
  String get queueActionUnsupportedByDesktop => _zh
      ? '当前桌面端或中继版本较旧，暂不支持操作待发送队列'
      : 'Update Kode desktop or relay to manage queued messages.';
  String queueActionFailed(String error) =>
      _zh ? '队列操作失败：$error' : 'Queue action failed: $error';

  // Devices preferences: Send action while the Agent is running
  String get preferencesSection => _zh ? '偏好设置' : 'Preferences';
  String get busySendSettingTitle =>
      _zh ? '运行中默认发送动作' : 'Send action while running';
  String get busySendSettingSubtitle => _zh
      ? '智能体运行中点击发送的默认行为；已排队消息仍可随时单条直接插入'
      : 'Default Send button action while running. Queued messages can still be inserted anytime.';
  String get busySendFollowDesktop => _zh ? '跟随桌面端' : 'Follow desktop';
  String get busySendQueue => _zh ? '排队发送' : 'Queue';
  String get busySendSteer => _zh ? '直接插入' : 'Insert now';

  // Devices preferences: the version of the installed package
  String get appVersionTitle => _zh ? '版本' : 'Version';
  String appVersionLabel(String name, String build) =>
      _zh ? '$name（构建 $build）' : '$name (build $build)';
  String appVersionSemantics(String name, String build) =>
      _zh ? '版本 $name，构建 $build' : 'Version $name, build $build';
  String appBuiltAt(String time) => _zh ? '构建于 $time' : 'Built $time';

  // Devices & settings
  String get devicesScreenTitle => _s('devicesScreenTitle');
  String get accountSectionTitle => _s('accountSectionTitle');
  String get refreshDesktops => _s('refreshDesktops');
  String get accountActions => _s('accountActions');
  String get accountPalmMethod => _s('accountPalmMethod');
  String get accountEmailMethod => _s('accountEmailMethod');
  String get palmEnrolled => _zh ? '已录入掌纹' : 'palm enrolled';
  String get loadDesktopsFailed => _s('loadDesktopsFailed');
  String get noDesktops => _s('noDesktops');
  String get noDesktopsHint => _zh
      ? '请先在电脑上用这个账号登录 Kode。'
      : 'Sign in to this account in Kode on your computer.';
  String get online => _s('online');
  String get offline => _s('offline');
  String get currentDevice => _s('currentDevice');
  String get rename => _zh ? '重命名' : 'Rename';
  String get deletePalm => _zh ? '删除掌纹' : 'Delete palm';
  String get enrolPalm => _zh ? '录入掌纹' : 'Enrol palm';
  String get signOut => _s('signOut');
  String get palmEnrolledMessage => _zh
      ? '掌纹已录入，下次可以用掌纹登录。'
      : 'Palm enrolled. You can now sign in with your palm.';
  String get palmNotSaved =>
      _zh ? '掌纹没有保存成功，请重试。' : 'The palm was not saved. Try again.';
  String get palmNextTimeTitle =>
      _zh ? '下次用掌纹登录？' : 'Sign in with your palm next time?';
  String get palmNextTimeBody => _zh
      ? '在这台手机上录入一次掌纹，之后在这里或电脑上扫一下掌纹即可登录。'
      : 'Enrol your palm once on this phone. Then sign in here, or on your computer, with just a palm scan.';
  String get notNow => _zh ? '暂时不用' : 'Not now';
  String get deletePalmTitle => _zh ? '删除掌纹？' : 'Delete your palm?';
  String get deletePalmNoEmailBody => _zh
      ? '这个账号没有绑定邮箱。掌纹删除后，任何设备都无法再登录这个账号。'
      : 'This account has no email. Once your palm is deleted nobody can sign in to it again, on any device.';
  String get deletePalmWithEmailBody => _zh
      ? '你的掌纹信息会从腾讯掌纹识别中删除，在重新录入前无法再用掌纹登录。邮箱登录不受影响。'
      : 'Your palm features are deleted from Tencent Palm and you can no longer sign in with your palm until you enrol again. Email sign-in keeps working.';
  String get palmDeleted => _zh ? '掌纹已删除。' : 'Palm deleted.';
  String get accountNameFirstTitle =>
      _zh ? 'Kode 该怎么称呼你？' : 'What should Kode call you?';
  String get renameAccount => _zh ? '重命名账号' : 'Rename account';
  String get nameLabel => _zh ? '名字' : 'Name';
  String get skip => _zh ? '跳过' : 'Skip';
  String get save => _zh ? '保存' : 'Save';

  // Devices: the sign-in card of a phone without an account
  String get signInWithAccount => _s('signInWithAccount');
  String get signInWithAccountHint => _zh
      ? '登录后无需扫码，同一账号的桌面端会自动出现在这里。'
      : 'No QR code needed: the desktops of your account appear here once you sign in.';

  // Devices: the list of desktops added with a pairing QR code
  String get pairedDevicesSection => _s('pairedDevicesSection');
  String get noPairedDevices => _zh ? '还没有已配对的设备' : 'No paired devices yet';
  String get noPairedDevicesHint => _zh
      ? '在桌面端打开「显示配对二维码」，再用下方按钮扫码添加。'
      : 'Open "Show Pairing QR…" on your desktop, then scan it with the button below.';
  String get noPairedDevicesCompact =>
      _zh ? '还没有通过二维码添加的设备。' : 'No devices added with a QR code yet.';
  String get deviceActions => _s('deviceActions');
  String get switchToDevice => _s('switchToDevice');
  String get removeDevice => _s('removeDevice');
  String removeDeviceQuestion(String name) =>
      _s('removeDeviceQuestion', {'name': name});
  String get removeDeviceBody => _s('removeDeviceBody');
  String get dismissError => _s('dismissError');
  String connectDeviceFailed(String name, String error) =>
      _zh ? '无法连接到 $name。$error' : 'Could not connect to $name. $error';
  String get addDeviceWithQr => _s('addDeviceWithQr');

  // Pairing: the screen a phone without a desktop lands on
  String get connectTitle => _zh ? '连接 Kode' : 'Connect to Kode';
  String get connectSubtitle => _zh
      ? '扫码或粘贴桌面端显示的配对链接，把这台手机连接到你的 Kode 桌面端。'
      : 'Scan, or paste the pairing link your desktop shows, to connect this phone to it.';
  String get scanCardTitle => _zh ? '扫码连接桌面端' : 'Scan to connect your desktop';
  String get scanCardHint => _zh
      ? '在桌面端打开命令面板（⌘P）→「显示配对二维码」，然后在这里扫码。二维码 2 分钟内有效，只能使用一次。'
      : 'On the desktop, open Command Palette (⌘P) → "Show Pairing QR…", then scan the code here. It expires after two minutes and can be used once.';
  String get scanQrCode => _zh ? '扫描二维码' : 'Scan QR code';
  String get scanFromPhotos => _zh ? '从相册识别' : 'Scan from photos';
  String get readingPhoto => _zh ? '正在识别…' : 'Reading photo…';
  String get pasteLink => _zh ? '粘贴链接' : 'Paste link';
  String get eitherOr => _zh ? '或' : 'or';
  String get signInForDesktops =>
      _zh ? '使用 Kode 账号登录' : 'Sign in with a Kode account';
  String get signInForDesktopsHint => _zh
      ? '登录后，同一账号的桌面端会自动出现在设备列表里，无需逐个扫码。'
      : 'Once signed in, the desktops of your account appear in Devices on their own.';
  String get manualEntryTitle => _zh ? '手动输入配对码' : 'Enter a pairing code';
  String get manualEntryHint => _zh
      ? '不方便扫码时，输入桌面端显示的服务器地址、配对 ID 和一次性密钥。'
      : 'When scanning is not an option, enter the server address, pairing ID and one-time secret the desktop shows.';
  String get serverUrlField =>
      _zh ? '服务器地址或 Kode 链接' : 'Server URL or Kode link';
  String get pairingIdField => _zh ? '配对 ID' : 'Pairing ID';
  String get secretField => _zh ? '一次性密钥' : 'One-time secret';
  String get showSecret => _zh ? '显示密钥' : 'Show secret';
  String get hideSecret => _zh ? '隐藏密钥' : 'Hide secret';
  String get connectDevice => _zh ? '连接设备' : 'Connect device';
  String get linkFilledIn => _zh
      ? '已填入配对链接里的信息，确认无误后点「连接设备」。'
      : 'The details of your link are filled in. Check them, then tap "Connect device".';
  String get pairingNote => _zh
      ? '此配对可读取已同步的会话并发送消息；桌面端仍是唯一执行方，离线消息不会排队。'
      : 'This binding can read synced sessions and send messages to them. The desktop remains the only executor, and offline messages are not queued.';

  // Pairing: the camera
  String get alignQrCode =>
      _zh ? '将 Kode 二维码对准取景框' : 'Align the Kode QR code inside the frame';
  String get enterManually => _zh ? '手动输入' : 'Enter manually';
  String get fromPhotos => _zh ? '从相册识别' : 'From photos';
  String get closeScanner => _zh ? '关闭扫码' : 'Close scanner';

  // Pairing: what went wrong, said where the person was looking
  String get pairErrorNoQr =>
      _zh ? '所选图片里没有二维码。' : 'No QR code found in the selected photo.';
  String get pairErrorNotKode =>
      _zh ? '请扫描 Kode 配对二维码或登录二维码。' : 'Scan a Kode pairing or sign-in QR code.';
  String get pairErrorPhotoRead => _zh
      ? '无法从这张图片识别二维码，请换一张试试。'
      : 'Could not read a QR code from that photo. Try another image.';
  String get pairErrorNoLink => _zh
      ? '剪贴板里没有 Kode 配对链接，请先在桌面端复制配对链接。'
      : 'No Kode pairing link on the clipboard. Copy one from the desktop first.';
  String get pairErrorIncomplete => _zh
      ? '请粘贴配对链接，或填写服务器地址、配对 ID 和一次性密钥。'
      : 'Paste a pairing link, or enter the server URL, pairing ID, and one-time secret.';
  String get pairErrorExpired => _zh
      ? '这个配对码已过期。请在桌面端生成新的配对码后重试。'
      : 'This pairing code has expired. Create a new code on the desktop and scan again.';
  String get pairErrorClaimed => _zh
      ? '这个配对码已被使用。请在桌面端生成新的配对码后重试。'
      : 'This pairing code has already been used. Create a new code on the desktop.';
  String get pairErrorSecret => _zh
      ? '一次性密钥无效。请扫描桌面端最新显示的配对码。'
      : 'The one-time secret is invalid. Scan the latest code shown on the desktop.';
  String pairErrorRejected(int status, String detail) => _zh
      ? '配对请求被拒绝（$status）。\n$detail'
      : 'Pairing was rejected ($status).\n$detail';
  String get pairErrorTimeout => _zh
      ? '连接同步服务器超时。请检查服务器地址和 TLS 配置。'
      : 'The sync server timed out. Check its public URL and TLS configuration.';
  String get pairErrorUnreachable => _zh
      ? '无法连接同步服务器。请确认它的 HTTPS 地址可公网访问，且服务正在运行。'
      : 'Cannot reach the sync server. Check that its HTTPS URL is public and the deployment is running.';
  String get pairErrorInsecure => _zh
      ? '这个配对码使用的是不安全的 http 地址。请用 https 服务器地址重新生成配对码。'
      : 'This pairing code uses an insecure http address. Create a new code with an https server address.';

  /// Asked before a scanned code is claimed. [host] is the server the code names.
  String connectConfirmQuestion(String host) =>
      _zh ? '连接到 $host？' : 'Connect to $host?';
  String get connectConfirmBody => _zh
      ? '这台手机将通过该服务器连接一台桌面端，并读取会话、发送消息。请先核对地址。'
      : 'This phone will connect to a desktop through that server, read its sessions and send messages to them. Check the address first.';
  String get connectConfirmAction => _zh ? '连接' : 'Connect';
  String pairErrorFailed(String error) => _zh
      ? '无法与同步服务器完成配对。\n$error'
      : 'Could not pair with the sync server.\n$error';

  // Pairing: approving a desktop's sign-in with this phone's account
  String approveSignInQuestion(String name) =>
      _zh ? '批准「$name」登录？' : 'Approve sign-in for "$name"?';
  String get approveSignIn => _zh ? '批准登录' : 'Approve sign-in';
  String get accountSessionChanged => _zh
      ? '账号会话已变化，请重新登录后再扫码。'
      : 'Your account session changed. Sign in and scan again.';
  String get cliSignInFailed => _zh
      ? '无法完成命令行登录。请检查中继服务和主机。'
      : 'Could not complete CLI sign-in. Check the relay and host.';
  String get signInApprovedChooseHost => _zh
      ? '已批准登录。桌面端出现在设备列表后，请选择要使用的那一台。'
      : 'Sign-in approved. Select your host when it appears in Devices.';
  String get computerSigningIn =>
      _zh ? '你的电脑正在登录。' : 'Your computer is signing in.';
  String get palmNeedsNewerIos => _zh
      ? '掌纹扫码需要 iOS 16.4 或更高版本。'
      : 'Palm scanning needs iOS 16.4 or later on this phone.';
  String get accountRelayUnreachable => _zh
      ? '无法连接账号中继服务，请检查网络。'
      : 'Cannot reach the account relay. Check your network.';
  String signOutNotice(String time, String answer) => _zh
      ? 'Kode 已于 $time 将这台手机退出登录，原因是账号会话已结束${answer.isEmpty ? '' : '（$answer）'}。重新登录后即可再次查看你的桌面端。'
      : 'Kode signed this phone out at $time because the account session ended'
            '${answer.isEmpty ? '' : ' ($answer)'}. Sign in to see your desktops again.';

  // Sign-out and unlinking flows. Every row of [localized] has one string per
  // [languageCodes] entry, in that order, and the placeholders of every
  // language match the English one.
  String signOutQuestion(String name) => _s('signOutQuestion', {'name': name});
  String get signOutBody => _s('signOutBody');
  String get signOutNoRecoveryBody => _s('signOutNoRecoveryBody');
  String get signOutOfflineToast => _s('signOutOfflineToast');
  String signedOutSwitchedToast(String name) =>
      _s('signedOutSwitchedToast', {'name': name});
  String signedInDevicesEntry(int count) =>
      _s('signedInDevicesEntry', {'count': '$count'});
  String get thisPhoneBadge => _s('thisPhoneBadge');
  String get disconnectFromPhone => _s('disconnectFromPhone');
  String get removeOfflineDesktop => _s('removeOfflineDesktop');
  String removeOfflineDesktopQuestion(String name) =>
      _s('removeOfflineDesktopQuestion', {'name': name});
  String get removeOfflineDesktopBody => _s('removeOfflineDesktopBody');
  String get signOutDesktopAction => _s('signOutDesktopAction');
  String signOutDesktopQuestion(String name) =>
      _s('signOutDesktopQuestion', {'name': name});
  String signOutDesktopBody(String name) =>
      _s('signOutDesktopBody', {'name': name});
  String get signOutDesktopConfirm => _s('signOutDesktopConfirm');
  String deviceRemovedToast(String name) => _s('deviceRemovedToast', {'name': name});
  String disconnectedToast(String name) => _s('disconnectedToast', {'name': name});
  String get accountSessionsTitle => _s('accountSessionsTitle');
  String get accountSessionsHint => _s('accountSessionsHint');
  String get loadSessionsFailed => _s('loadSessionsFailed');
  String get noOtherSessions => _s('noOtherSessions');
  String get methodPalm => _s('methodPalm');
  String get methodEmail => _s('methodEmail');
  String get currentlyOnline => _s('currentlyOnline');
  String lastActiveAt(String time) => _s('lastActiveAt', {'time': time});
  String signOutOtherDeviceQuestion(String name) =>
      _s('signOutOtherDeviceQuestion', {'name': name});
  String get signOutOtherDeviceBody => _s('signOutOtherDeviceBody');
  String deviceSignedOutToast(String name) =>
      _s('deviceSignedOutToast', {'name': name});
  String get updateServerRequired => _s('updateServerRequired');
  String get manageBindings => _s('manageBindings');
  String get bindingsTitle => _s('bindingsTitle');
  String get bindingsHint => _s('bindingsHint');
  String get loadBindingsFailed => _s('loadBindingsFailed');
  String get noOtherPhones => _s('noOtherPhones');
  String unbindPhoneQuestion(String name) =>
      _s('unbindPhoneQuestion', {'name': name});
  String get unbindPhoneBody => _s('unbindPhoneBody');
  String get unbindAction => _s('unbindAction');
  String unpairedToast(String name) => _s('unpairedToast', {'name': name});
  String get lastConnectionWarning => _s('lastConnectionWarning');
  String removedOfflineToast(String name) =>
      _s('removedOfflineToast', {'name': name});
  String get workersTitle => _s('workersTitle');
  String get refreshWorkers => _s('refreshWorkers');
  String switchWorkerFailed(String error) =>
      _s('switchWorkerFailed', {'error': error});
  String get noWorkers => _s('noWorkers');
  String get manageDevices => _s('manageDevices');
  String get removeOfflineWorker => _s('removeOfflineWorker');
  String removeOfflineWorkerQuestion(String name) =>
      _s('removeOfflineWorkerQuestion', {'name': name});
  String get removeOfflineWorkerBody => _s('removeOfflineWorkerBody');
  String get removeOfflineWorkerConflict => _s('removeOfflineWorkerConflict');
  String workerRemovedToast(String name) => _s('workerRemovedToast', {'name': name});
  String bindingRevokedBanner(String name) =>
      _s('bindingRevokedBanner', {'name': name});
  String signOutReplayedNotice(String time) =>
      _s('signOutReplayedNotice', {'time': time});
  String signOutRevokedNotice(String time) =>
      _s('signOutRevokedNotice', {'time': time});
  String get closeNotice => _s('closeNotice');
  String deviceActionsFor(String name) => _s('deviceActionsFor', {'name': name});
  String deviceRowSemantics(String name, String kind, String status) =>
      _s('deviceRowSemantics', {'name': name, 'kind': kind, 'status': status});
  String get semanticsCurrent => _s('semanticsCurrent');
  String get kindDesktop => _s('kindDesktop');
  String get kindPhone => _s('kindPhone');
  String get kindPaired => _s('kindPaired');

  // Cross-session relay cards. A missing title is a display fallback, not the
  // "partner session" name in `alter.unknown`; notices are written by Kode.
  String get sessionNameUnavailable => _s('sessionNameUnavailable');
  String get kodeNotice => _s('kodeNotice');
  String get worktreeNotice => _s('worktreeNotice');
  String get watchNoticePrefix => _s('watchNoticePrefix');
  String get sessionShortLabel => _s('sessionShortLabel');

  /// Eight languages per key, in [languageCodes] order. Exposed so a unit test
  /// can prove that no key is left half-translated.
  String get activityDone => _s('activityDone');
  String get activityComplete => _s('activityComplete');
  String get activityUndo => _s('activityUndo');
  String get activityPa => _s('activityPa');
  static const localized = <String, List<String>>{
    // Cross-session relay cards.
    'sessionNameUnavailable': [
      '会话名称不可用', 'Session name unavailable', 'セッション名を取得できません',
      'Nombre de sesión no disponible', 'Nom de session indisponible',
      'Sitzungsname nicht verfügbar', 'Название сеанса недоступно',
      'Nome da sessão indisponível',
    ],
    'kodeNotice': [
      'Kode 通知', 'Kode Notice', 'Kode 通知',
      'Aviso de Kode', 'Avis Kode', 'Kode-Hinweis',
      'Уведомление Kode', 'Aviso do Kode',
    ],
    'worktreeNotice': [
      'Worktree 提醒', 'Worktree Notice', 'Worktree 通知',
      'Aviso de Worktree', 'Avis Worktree', 'Worktree-Hinweis',
      'Уведомление Worktree', 'Aviso de Worktree',
    ],
    'watchNoticePrefix': [
      '关注', 'Watch', 'ウォッチ',
      'Seguimiento', 'Suivi', 'Beobachtung',
      'Наблюдение', 'Acompanhamento',
    ],
    'sessionShortLabel': [
      '会话', 'Session', 'セッション',
      'Sesión', 'Session', 'Sitzung',
      'Сеанс', 'Sessão',
    ],
    'activityPa': ['仅 PA', 'PA only', 'PA のみ', 'Solo PA', 'PA uniquement', 'Nur PA', 'Только PA', 'Somente PA'],
    'activityUndo': ['撤销', 'Undo', '元に戻す', 'Deshacer', 'Annuler', 'Rückgängig', 'Отменить', 'Desfazer'],
    'activityComplete': ['标记完成', 'Mark completed', '完了にする', 'Marcar como completado', 'Marquer comme terminé', 'Als erledigt markieren', 'Отметить выполненным', 'Marcar como concluído'],
    'activityDone': ['已完成', 'Completed', '完了', 'Completado', 'Terminé', 'Erledigt', 'Завершено', 'Concluído'],
    // Existing copy used by the changed screens, now complete in eight languages.
    'devicesScreenTitle': [
      '设置与设备', 'Devices & Settings', '設定とデバイス', 'Ajustes y dispositivos',
      'Réglages et appareils', 'Einstellungen & Geräte', 'Настройки и устройства',
      'Configurações e dispositivos',
    ],
    'accountSectionTitle': [
      '账号与云端桌面', 'Account & cloud desktops', 'アカウントとクラウドデスクトップ',
      'Cuenta y escritorios en la nube', 'Compte et ordinateurs cloud',
      'Konto & Cloud-Desktops', 'Аккаунт и облачные компьютеры',
      'Conta e computadores na nuvem',
    ],
    'refreshDesktops': [
      '刷新桌面端', 'Refresh desktops', 'デスクトップを更新',
      'Actualizar escritorios', 'Actualiser les ordinateurs', 'Desktops aktualisieren',
      'Обновить компьютеры', 'Atualizar computadores',
    ],
    'accountActions': [
      '账号操作', 'Account actions', 'アカウント操作', 'Acciones de la cuenta',
      'Actions du compte', 'Kontoaktionen', 'Действия с аккаунтом',
      'Ações da conta',
    ],
    'accountPalmMethod': [
      'Kode 账号 · 掌纹', 'Kode account · palm', 'Kode アカウント · 手のひら',
      'Cuenta Kode · palma', 'Compte Kode · paume', 'Kode-Konto · Handfläche',
      'Аккаунт Kode · ладонь', 'Conta Kode · palma',
    ],
    'accountEmailMethod': [
      'Kode 账号 · 邮箱', 'Kode account · email', 'Kode アカウント · メール',
      'Cuenta Kode · correo', 'Compte Kode · e-mail', 'Kode-Konto · E-Mail',
      'Аккаунт Kode · почта', 'Conta Kode · e-mail',
    ],
    'loadDesktopsFailed': [
      '无法加载桌面端', 'Could not load desktops', 'デスクトップを読み込めません',
      'No se pudieron cargar los escritorios', 'Impossible de charger les ordinateurs',
      'Desktops konnten nicht geladen werden', 'Не удалось загрузить компьютеры',
      'Não foi possível carregar os computadores',
    ],
    'noDesktops': [
      '还没有桌面端', 'No desktops yet', 'デスクトップはまだありません',
      'Aún no hay escritorios', 'Aucun ordinateur pour le moment',
      'Noch keine Desktops', 'Компьютеров пока нет',
      'Ainda não há computadores',
    ],
    'online': [
      '在线', 'Online', 'オンライン', 'En línea', 'En ligne', 'Online', 'В сети', 'Online',
    ],
    'offline': [
      '离线', 'Offline', 'オフライン', 'Sin conexión', 'Hors ligne', 'Offline',
      'Не в сети', 'Offline',
    ],
    'currentDevice': [
      '当前', 'Current', '現在', 'Actual', 'Actuel', 'Aktuell', 'Текущий', 'Atual',
    ],
    'signOut': [
      '退出登录', 'Sign out', 'サインアウト', 'Cerrar sesión', 'Se déconnecter',
      'Abmelden', 'Выйти', 'Sair',
    ],
    'signInWithAccount': [
      '登录 Kode 账号', 'Sign in with a Kode account', 'Kode アカウントでサインイン',
      'Iniciar sesión con una cuenta Kode', 'Se connecter avec un compte Kode',
      'Mit einem Kode-Konto anmelden', 'Войти в аккаунт Kode',
      'Entrar com uma conta Kode',
    ],
    'pairedDevicesSection': [
      '已配对设备', 'Paired devices', 'ペアリング済みデバイス',
      'Dispositivos vinculados', 'Appareils jumelés', 'Gekoppelte Geräte',
      'Привязанные устройства', 'Dispositivos pareados',
    ],
    'deviceActions': [
      '设备操作', 'Device actions', 'デバイス操作', 'Acciones del dispositivo',
      'Actions de l’appareil', 'Geräteaktionen', 'Действия с устройством',
      'Ações do dispositivo',
    ],
    'switchToDevice': [
      '切换到此设备', 'Switch to device', 'このデバイスに切り替え',
      'Cambiar a este dispositivo', 'Passer à cet appareil', 'Zu diesem Gerät wechseln',
      'Переключиться на это устройство', 'Alternar para este dispositivo',
    ],
    'removeDevice': [
      '移除设备', 'Remove device', 'デバイスを削除', 'Quitar dispositivo',
      'Retirer l’appareil', 'Gerät entfernen', 'Удалить устройство', 'Remover dispositivo',
    ],
    'removeDeviceQuestion': [
      '移除「{name}」？', 'Remove {name}?', '「{name}」を削除しますか？',
      '¿Quitar {name}?', 'Retirer {name} ?', '{name} entfernen?',
      'Удалить {name}?', 'Remover {name}?',
    ],
    'removeDeviceBody': [
      '这会作废此手机保存的配对凭证，不会影响电脑端或其他已配对手机。',
      'This revokes the pairing saved on this phone. The computer and other paired phones are unaffected.',
      'このスマートフォンに保存されたペアリングを無効にします。PC や他のペアリング済みスマートフォンには影響しません。',
      'Esto revoca la vinculación guardada en este teléfono. El equipo y los demás teléfonos vinculados no se ven afectados.',
      'Cela révoque le jumelage enregistré sur ce téléphone. L’ordinateur et les autres téléphones jumelés ne sont pas affectés.',
      'Dadurch wird die auf diesem Telefon gespeicherte Kopplung widerrufen. Der Computer und andere gekoppelte Telefone bleiben unberührt.',
      'Это отзывает привязку, сохранённую на этом телефоне. Компьютер и другие привязанные телефоны не затрагиваются.',
      'Isso revoga o pareamento salvo neste celular. O computador e os outros celulares pareados não são afetados.',
    ],
    'dismissError': [
      '关闭错误提示', 'Dismiss error', 'エラーを閉じる', 'Cerrar el error',
      'Masquer l’erreur', 'Fehler schließen', 'Закрыть ошибку', 'Fechar erro',
    ],
    'addDeviceWithQr': [
      '扫码添加设备', 'Add device with QR code', 'QR コードでデバイスを追加',
      'Añadir dispositivo con código QR', 'Ajouter un appareil avec un code QR',
      'Gerät per QR-Code hinzufügen', 'Добавить устройство по QR-коду',
      'Adicionar dispositivo com QR code',
    ],
    'cancel': [
      '取消', 'Cancel', 'キャンセル', 'Cancelar', 'Annuler', 'Abbrechen', 'Отмена', 'Cancelar',
    ],
    'retry': [
      '重试', 'Retry', '再試行', 'Reintentar', 'Réessayer', 'Erneut versuchen',
      'Повторить', 'Tentar novamente',
    ],
    // Account sign-out confirmation and weak-network answers.
    'signOutQuestion': [
      '退出「{name}」？', 'Sign out of {name}?', '「{name}」からサインアウトしますか？',
      '¿Cerrar sesión en {name}?', 'Se déconnecter de {name} ?',
      'Von {name} abmelden?', 'Выйти из аккаунта {name}?', 'Sair de {name}?',
    ],
    'signOutBody': [
      '退出后，这台手机将无法查看该账号下的云端桌面；电脑上正在运行的会话与跨设备互联不会中断。已通过二维码配对的设备会保留。',
      'This phone will stop showing the cloud desktops of this account. Running desktop sessions and cross-device links keep working. QR-paired devices stay on this phone.',
      'このスマートフォンではアカウントのクラウドデスクトップが表示されなくなります。PC 上で実行中のセッションやデバイス間リンクは維持され、QR ペアリング済みデバイスは残ります。',
      'Este teléfono dejará de mostrar los escritorios en la nube de esta cuenta. Las sesiones activas y los enlaces entre dispositivos seguirán funcionando. Los dispositivos vinculados por QR se conservarán.',
      'Ce téléphone n’affichera plus les ordinateurs cloud de ce compte. Les sessions en cours et les liens inter-appareils restent actifs. Les appareils jumelés par QR sont conservés.',
      'Dieses Telefon zeigt die Cloud-Desktops dieses Kontos nicht mehr an. Laufende Sitzungen und Geräteverbindungen bleiben aktiv. Per QR gekoppelte Geräte bleiben erhalten.',
      'Этот телефон перестанет показывать облачные компьютеры аккаунта. Запущенные сессии и связь между устройствами продолжат работать. Привязанные по QR устройства сохранятся.',
      'Este celular deixará de exibir os computadores na nuvem desta conta. Sessões em execução e links entre dispositivos continuarão ativos. Dispositivos pareados por QR serão mantidos.',
    ],
    'signOutNoRecoveryBody': [
      '此账号未绑定邮箱且已删除掌纹，退出后将无法在任何设备上重新找回该账号。',
      'This account has no email and no enrolled palm. Once you sign out, it cannot be recovered on any device.',
      'このアカウントにはメールアドレスが登録されておらず、手のひらも削除されています。サインアウトすると、どのデバイスでも復元できません。',
      'Esta cuenta no tiene correo ni palma registrada. Al cerrar sesión no podrás recuperarla en ningún dispositivo.',
      'Ce compte n’a ni e-mail ni paume enregistrée. Après la déconnexion, vous ne pourrez le récupérer sur aucun appareil.',
      'Dieses Konto hat weder E-Mail noch registrierte Handfläche. Nach dem Abmelden kann es auf keinem Gerät wiederhergestellt werden.',
      'У этого аккаунта нет почты и зарегистрированной ладони. После выхода его нельзя восстановить ни на одном устройстве.',
      'Esta conta não tem e-mail nem palma cadastrada. Depois de sair, não será possível recuperá-la em nenhum dispositivo.',
    ],
    'signOutOfflineToast': [
      '已在此手机退出登录；旧云端会话将在过期后自动失效',
      'Signed out on this phone. The old cloud session expires on its own.',
      'このスマートフォンでサインアウトしました。以前のクラウドセッションは期限切れ後に自動的に無効になります。',
      'Sesión cerrada en este teléfono. La sesión anterior en la nube caducará automáticamente.',
      'Déconnecté sur ce téléphone. L’ancienne session cloud expirera d’elle-même.',
      'Auf diesem Telefon abgemeldet. Die alte Cloud-Sitzung läuft von selbst ab.',
      'Выполнен выход на этом телефоне. Старая облачная сессия истечёт автоматически.',
      'Sessão encerrada neste celular. A sessão antiga na nuvem expirará automaticamente.',
    ],
    'signedOutSwitchedToast': [
      '已退出账号，已切换至 {name}', 'Signed out of the account. Switched to {name}.',
      'アカウントからサインアウトし、{name} に切り替えました。',
      'Sesión de la cuenta cerrada. Cambiado a {name}.',
      'Compte déconnecté. Passage à {name}.', 'Konto abgemeldet. Zu {name} gewechselt.',
      'Выход из аккаунта выполнен. Переключено на {name}.',
      'Saiu da conta. Alternado para {name}.',
    ],
    // The collapsed entry to /devices/sessions and the desktop row menus.
    'signedInDevicesEntry': [
      '已登录设备（{count}）', 'Signed-in devices ({count})',
      'サインイン中のデバイス（{count}）', 'Dispositivos con sesión ({count})',
      'Appareils connectés ({count})', 'Angemeldete Geräte ({count})',
      'Устройства со входом ({count})', 'Dispositivos conectados ({count})',
    ],
    'thisPhoneBadge': [
      '此手机', 'This phone', 'このスマートフォン', 'Este teléfono', 'Ce téléphone',
      'Dieses Telefon', 'Этот телефон', 'Este celular',
    ],
    'disconnectFromPhone': [
      '断开本机连接', 'Disconnect on this phone', 'この端末での接続を解除',
      'Desconectar en este teléfono', 'Déconnecter sur ce téléphone',
      'Verbindung auf diesem Telefon trennen', 'Отключить на этом телефоне',
      'Desconectar neste celular',
    ],
    'removeOfflineDesktop': [
      '从列表移除', 'Remove from list', '一覧から削除', 'Quitar de la lista',
      'Retirer de la liste', 'Aus Liste entfernen', 'Удалить из списка',
      'Remover da lista',
    ],
    'removeOfflineDesktopQuestion': [
      '从账号移除「{name}」？', 'Remove {name} from your account?',
      'アカウントから「{name}」を削除しますか？',
      '¿Quitar {name} de tu cuenta?', 'Retirer {name} du compte ?',
      '{name} aus dem Konto entfernen?', 'Удалить {name} из аккаунта?',
      'Remover {name} da conta?',
    ],
    'removeOfflineDesktopBody': [
      '这会将该离线电脑从设备列表中移除，并作废它保存的登录凭证。若它之后重新联网，需在电脑上重新登录 Kode 账号才能恢复云端同步与跨设备互联。',
      'This removes the offline computer from your device list and invalidates its saved sign-in. If it comes back online, sign in to Kode on that computer again to restore cloud sync and cross-device links.',
      'このオフラインの PC をデバイス一覧から削除し、保存されたサインインを無効にします。再度オンラインになった場合、クラウド同期とデバイス間リンクを復元するにはその PC で再度サインインが必要です。',
      'Esto quita el equipo sin conexión de la lista de dispositivos e invalida su inicio de sesión guardado. Si vuelve a conectarse, inicia sesión en Kode en ese equipo para restaurar la sincronización y los enlaces entre dispositivos.',
      'Cela retire l’ordinateur hors ligne de la liste et invalide sa connexion enregistrée. S’il se reconnecte, reconnectez-vous à Kode sur cet ordinateur pour rétablir la synchronisation cloud et les liens inter-appareils.',
      'Dadurch wird der Offline-Computer aus der Geräteliste entfernt und seine gespeicherte Anmeldung ungültig. Kehrt er online zurück, melden Sie sich dort erneut bei Kode an, um Cloud-Sync und Geräteverbindungen wiederherzustellen.',
      'Это удалит компьютер не в сети из списка устройств и сделает недействительным сохранённый вход. При повторном подключении войдите в Kode на этом компьютере, чтобы восстановить облачную синхронизацию и связь между устройствами.',
      'Isso remove o computador offline da lista de dispositivos e invalida o login salvo. Se ele voltar a ficar online, entre novamente no Kode nesse computador para restaurar a sincronização na nuvem e os links entre dispositivos.',
    ],
    'signOutDesktopAction': [
      '将此电脑退出账号', 'Sign out this computer', 'この PC をサインアウト',
      'Cerrar sesión en este equipo', 'Déconnecter cet ordinateur',
      'Diesen Computer abmelden', 'Выйти на этом компьютере',
      'Desconectar este computador',
    ],
    'signOutDesktopQuestion': [
      '将「{name}」退出账号？', 'Sign out {name}?', '「{name}」をサインアウトしますか？',
      '¿Cerrar sesión en {name}?', 'Déconnecter {name} ?', '{name} abmelden?',
      'Выйти на устройстве {name}?', 'Sair em {name}?',
    ],
    'signOutDesktopBody': [
      '「{name}」将断开云端同步与跨设备互联，需在该电脑上重新登录 Kode 才能恢复。本地正在运行的终端会话不会被关闭。',
      '{name} will disconnect from cloud sync and cross-device links until you sign in again on that computer. Local terminal sessions keep running.',
      '「{name}」はクラウド同期とデバイス間リンクから切断され、再開にはその PC で再サインインが必要です。ローカルの端末セッションは終了しません。',
      '{name} se desconectará de la sincronización y de los enlaces entre dispositivos hasta que vuelvas a iniciar sesión en ese equipo. Las sesiones locales seguirán activas.',
      '{name} sera déconnecté de la synchronisation cloud et des liens inter-appareils jusqu’à une nouvelle connexion sur cet ordinateur. Les sessions locales continuent.',
      '{name} wird von Cloud-Sync und Geräteverbindungen getrennt, bis Sie sich dort erneut anmelden. Lokale Terminalsitzungen laufen weiter.',
      '{name} отключится от облачной синхронизации и межсетевых связей до повторного входа на этом компьютере. Локальные сессии продолжат работу.',
      '{name} será desconectado da sincronização na nuvem e dos links entre dispositivos até fazer login novamente nesse computador. As sessões locais continuam ativas.',
    ],
    'signOutDesktopConfirm': [
      '退出该电脑', 'Sign out computer', 'この PC をサインアウト',
      'Cerrar sesión en el equipo', 'Déconnecter l’ordinateur', 'Computer abmelden',
      'Выйти на компьютере', 'Desconectar computador',
    ],
    'deviceRemovedToast': [
      '已从账号移除 {name}', 'Removed {name} from your account',
      'アカウントから {name} を削除しました', 'Se quitó {name} de tu cuenta',
      '{name} a été retiré du compte', '{name} wurde aus dem Konto entfernt',
      '{name} удалён из аккаунта', '{name} foi removido da conta',
    ],
    'disconnectedToast': [
      '已断开与 {name} 的连接', 'Disconnected from {name}',
      '{name} との接続を解除しました', 'Desconectado de {name}',
      'Déconnecté de {name}', 'Verbindung zu {name} getrennt',
      'Отключено от {name}', 'Desconectado de {name}',
    ],
    // The /devices/sessions secondary page.
    'accountSessionsTitle': [
      '已登录设备', 'Signed-in devices', 'サインイン中のデバイス',
      'Dispositivos con sesión', 'Appareils connectés', 'Angemeldete Geräte',
      'Устройства со входом', 'Dispositivos conectados',
    ],
    'accountSessionsHint': [
      '此账号登录过的手机与电脑。此手机无法在此退出。',
      'Phones and computers signed in to this account. This phone cannot sign itself out here.',
      'このアカウントにサインインしているスマートフォンと PC。このスマートフォン自体はここでサインアウトできません。',
      'Teléfonos y equipos con sesión en esta cuenta. Este teléfono no puede cerrar su propia sesión aquí.',
      'Téléphones et ordinateurs connectés à ce compte. Ce téléphone ne peut pas se déconnecter ici.',
      'Telefone und Computer, die bei diesem Konto angemeldet sind. Dieses Telefon kann sich hier nicht selbst abmelden.',
      'Телефоны и компьютеры, вошедшие в этот аккаунт. Этот телефон не может выйти здесь.',
      'Celulares e computadores conectados a esta conta. Este celular não pode sair aqui.',
    ],
    'loadSessionsFailed': [
      '无法加载已登录设备', 'Could not load signed-in devices',
      'サインイン中のデバイスを読み込めません',
      'No se pudieron cargar los dispositivos con sesión',
      'Impossible de charger les appareils connectés',
      'Angemeldete Geräte konnten nicht geladen werden',
      'Не удалось загрузить устройства со входом',
      'Não foi possível carregar os dispositivos conectados',
    ],
    'noOtherSessions': [
      '没有其他已登录的设备。', 'No other devices are signed in.',
      '他のサインイン中のデバイスはありません。',
      'No hay otros dispositivos con sesión.', 'Aucun autre appareil connecté.',
      'Keine anderen Geräte angemeldet.', 'Других устройств со входом нет.',
      'Não há outros dispositivos conectados.',
    ],
    'methodPalm': [
      '掌纹登录', 'Palm sign-in', '手のひらでサインイン', 'Inicio con palma',
      'Connexion par paume', 'Anmeldung per Handfläche', 'Вход по ладони',
      'Login por palma',
    ],
    'methodEmail': [
      '邮箱登录', 'Email sign-in', 'メールでサインイン', 'Inicio con correo',
      'Connexion par e-mail', 'Anmeldung per E-Mail', 'Вход по почте',
      'Login por e-mail',
    ],
    'currentlyOnline': [
      '当前在线', 'Online now', '現在オンライン', 'En línea ahora',
      'En ligne maintenant', 'Jetzt online', 'Сейчас в сети', 'Online agora',
    ],
    'lastActiveAt': [
      '最近活跃 {time}', 'Last active {time}', '最終利用 {time}',
      'Última actividad {time}', 'Dernière activité {time}',
      'Zuletzt aktiv {time}', 'Последняя активность {time}',
      'Última atividade {time}',
    ],
    'signOutOtherDeviceQuestion': [
      '将「{name}」退出登录？', 'Sign out {name}?', '「{name}」をサインアウトしますか？',
      '¿Cerrar sesión en {name}?', 'Déconnecter {name} ?', '{name} abmelden?',
      'Выйти на устройстве {name}?', 'Sair em {name}?',
    ],
    'signOutOtherDeviceBody': [
      '退出后，该设备将无法继续访问此 Kode 账号下的桌面与会话；若是电脑，其跨设备互联也会断开，需重新登录。',
      'That device will lose access to this Kode account’s desktops and sessions. For a computer, cross-device links also disconnect until it signs in again.',
      'そのデバイスはこの Kode アカウントのデスクトップとセッションにアクセスできなくなります。PC の場合、デバイス間リンクも切断され、再サインインが必要です。',
      'Ese dispositivo perderá el acceso a los escritorios y sesiones de esta cuenta Kode. Si es un equipo, también se cortarán los enlaces entre dispositivos hasta que vuelva a iniciar sesión.',
      'Cet appareil perdra l’accès aux ordinateurs et sessions de ce compte Kode. Pour un ordinateur, les liens inter-appareils seront également coupés jusqu’à une nouvelle connexion.',
      'Dieses Gerät verliert den Zugriff auf die Desktops und Sitzungen dieses Kode-Kontos. Bei einem Computer werden auch die Geräteverbindungen bis zur erneuten Anmeldung getrennt.',
      'Это устройство потеряет доступ к компьютерам и сессиям этого аккаунта Kode. Для компьютера также будет разорвана связь между устройствами до повторного входа.',
      'Esse dispositivo perderá o acesso aos computadores e sessões desta conta Kode. Em um computador, os links entre dispositivos também serão cortados até um novo login.',
    ],
    'deviceSignedOutToast': [
      '已将「{name}」退出登录', 'Signed out {name}', '「{name}」をサインアウトしました',
      'Se cerró la sesión en {name}', '{name} a été déconnecté',
      '{name} wurde abgemeldet', 'Выполнен выход на {name}',
      'Sessão encerrada em {name}',
    ],
    'updateServerRequired': [
      '需更新服务端：当前版本不支持此操作。',
      'Update the server to use this action.',
      'この操作にはサーバーのアップデートが必要です。',
      'Actualiza el servidor para usar esta acción.',
      'Mettez à jour le serveur pour utiliser cette action.',
      'Aktualisieren Sie den Server, um diese Aktion zu nutzen.',
      'Обновите сервер, чтобы использовать это действие.',
      'Atualize o servidor para usar esta ação.',
    ],
    // /devices/bindings: phones paired to one self-hosted host and its workers.
    'manageBindings': [
      '关联手机与主机管理…', 'Manage paired phones & hosts…',
      'ペアリング済みスマートフォンとホストの管理…',
      'Gestionar teléfonos y equipos vinculados…',
      'Gérer les téléphones et hôtes jumelés…',
      'Gekoppelte Telefone & Hosts verwalten…',
      'Управление привязанными телефонами и хостами…',
      'Gerenciar celulares e hosts pareados…',
    ],
    'bindingsTitle': [
      '关联手机与主机', 'Paired phones & hosts',
      'ペアリング済みスマートフォンとホスト',
      'Teléfonos y equipos vinculados', 'Téléphones et hôtes jumelés',
      'Gekoppelte Telefone & Hosts', 'Привязанные телефоны и хосты',
      'Celulares e hosts pareados',
    ],
    'bindingsHint': [
      '同一台同步服务器上的手机配对与离线主机。',
      'Phone pairings and offline hosts on the same sync server.',
      '同じ同期サーバー上のスマートフォンのペアリングとオフラインのホスト。',
      'Vinculaciones de teléfonos y equipos sin conexión en el mismo servidor.',
      'Jumelages de téléphones et hôtes hors ligne sur le même serveur.',
      'Telefon-Kopplungen und Offline-Hosts auf demselben Server.',
      'Привязки телефонов и хосты не в сети на одном сервере.',
      'Pareamentos de celulares e hosts offline no mesmo servidor.',
    ],
    'loadBindingsFailed': [
      '无法加载关联手机', 'Could not load paired phones',
      'ペアリング済みスマートフォンを読み込めません',
      'No se pudieron cargar los teléfonos vinculados',
      'Impossible de charger les téléphones jumelés',
      'Gekoppelte Telefone konnten nicht geladen werden',
      'Не удалось загрузить привязанные телефоны',
      'Não foi possível carregar os celulares pareados',
    ],
    'noOtherPhones': [
      '没有其他已配对的手机。', 'No other phones are paired.',
      '他のペアリング済みスマートフォンはありません。',
      'No hay otros teléfonos vinculados.', 'Aucun autre téléphone jumelé.',
      'Keine anderen Telefone gekoppelt.', 'Других привязанных телефонов нет.',
      'Não há outros celulares pareados.',
    ],
    'unbindPhoneQuestion': [
      '解除与「{name}」的配对？', 'Unpair {name}?', '「{name}」とのペアリングを解除しますか？',
      '¿Desvincular {name}?', 'Déjumeler {name} ?', '{name} entkoppeln?',
      'Отвязать {name}?', 'Desparear {name}?',
    ],
    'unbindPhoneBody': [
      '解除后该手机将无法再连接这台主机，需重新扫码配对。',
      'That phone can no longer reach this host until it scans a new QR code.',
      '解除後、そのスマートフォンは新しい QR コードを読み取るまでこのホストに接続できません。',
      'Ese teléfono ya no podrá conectarse a este equipo hasta escanear un nuevo código QR.',
      'Ce téléphone ne pourra plus rejoindre cet hôte sans scanner un nouveau code QR.',
      'Dieses Telefon erreicht diesen Host erst nach einem neuen QR-Code wieder.',
      'Этот телефон не сможет подключаться к этому хосту до сканирования нового QR-кода.',
      'Esse celular não poderá mais acessar este host até escanear um novo QR code.',
    ],
    'unbindAction': [
      '解除配对', 'Unpair', 'ペアリング解除', 'Desvincular', 'Déjumeler',
      'Entkoppeln', 'Отвязать', 'Desparear',
    ],
    'unpairedToast': [
      '已解除与 {name} 的配对', 'Unpaired {name}', '{name} とのペアリングを解除しました',
      'Se desvinculó {name}', '{name} a été déjumelé', '{name} wurde entkoppelt',
      '{name} отвязан', '{name} foi despareado',
    ],
    'lastConnectionWarning': [
      '移除后此手机将立即断开并返回扫码页；若当前不在电脑旁或不在公司内网，你将无法远程恢复连接。',
      'Removing this disconnects the phone and returns to the pairing screen. Away from the computer or the office network you cannot reconnect remotely.',
      '削除するとこのスマートフォンは切断され、ペアリング画面に戻ります。PC や社内ネットワークから離れている場合、リモートで再接続できません。',
      'Al quitarlo, el teléfono se desconecta y vuelve a la pantalla de vinculación. Lejos del equipo o de la red de la oficina no podrás reconectarte en remoto.',
      'Le retrait déconnecte le téléphone et renvoie à l’écran de jumelage. Loin de l’ordinateur ou du réseau du bureau, vous ne pourrez pas vous reconnecter à distance.',
      'Nach dem Entfernen wird das Telefon getrennt und kehrt zur Kopplung zurück. Ohne Zugriff auf den Computer oder das Firmennetz ist keine Fernverbindung möglich.',
      'После удаления телефон отключится и вернётся на экран привязки. Вдали от компьютера или корпоративной сети восстановить подключение удалённо не получится.',
      'Ao remover, o celular será desconectado e voltará à tela de pareamento. Longe do computador ou da rede da empresa, não será possível reconectar remotamente.',
    ],
    'removedOfflineToast': [
      '已从此手机移除 {name}；因服务器当前不可达，服务端配对记录需回内网后在电脑端清理。',
      'Removed {name} from this phone. The server was unreachable, so its pairing record must be cleaned up on the computer from the office network.',
      'このスマートフォンから {name} を削除しました。サーバーに到達できないため、サーバー側のペアリング記録は社内ネットワークから PC で削除してください。',
      'Se quitó {name} de este teléfono. El servidor no estaba disponible; limpia su registro de vinculación desde el equipo en la red de la oficina.',
      '{name} a été retiré de ce téléphone. Le serveur étant inaccessible, nettoyez son enregistrement depuis l’ordinateur sur le réseau du bureau.',
      '{name} wurde von diesem Telefon entfernt. Der Server war nicht erreichbar; bereinigen Sie den Eintrag am Computer im Firmennetz.',
      '{name} удалён с этого телефона. Сервер был недоступен, поэтому запись о привязке нужно удалить на компьютере в корпоративной сети.',
      '{name} foi removido deste celular. O servidor estava inacessível; limpe o registro de pareamento no computador, na rede da empresa.',
    ],
    // Workers screen.
    'workersTitle': [
      '主机', 'Workers', 'ホスト', 'Equipos', 'Hôtes', 'Hosts', 'Хосты', 'Hosts',
    ],
    'refreshWorkers': [
      '刷新主机', 'Refresh Workers', 'ホストを更新', 'Actualizar equipos',
      'Actualiser les hôtes', 'Hosts aktualisieren', 'Обновить хосты',
      'Atualizar hosts',
    ],
    'switchWorkerFailed': [
      '无法切换主机。{error}', 'Could not switch Worker. {error}',
      'ホストを切り替えられません。{error}', 'No se pudo cambiar de equipo. {error}',
      'Impossible de changer d’hôte. {error}', 'Host konnte nicht gewechselt werden. {error}',
      'Не удалось переключить хост. {error}', 'Não foi possível alternar o host. {error}',
    ],
    'noWorkers': [
      '没有找到主机', 'No Workers found', 'ホストが見つかりません',
      'No se encontraron equipos', 'Aucun hôte trouvé', 'Keine Hosts gefunden',
      'Хосты не найдены', 'Nenhum host encontrado',
    ],
    'manageDevices': [
      '管理设备', 'Manage devices', 'デバイスを管理', 'Gestionar dispositivos',
      'Gérer les appareils', 'Geräte verwalten', 'Управление устройствами',
      'Gerenciar dispositivos',
    ],
    'removeOfflineWorker': [
      '移除离线主机…', 'Remove offline host…', 'オフラインのホストを削除…',
      'Quitar equipo sin conexión…', 'Retirer l’hôte hors ligne…',
      'Offline-Host entfernen…', 'Удалить хост не в сети…',
      'Remover host offline…',
    ],
    'removeOfflineWorkerQuestion': [
      '从同步服务器移除「{name}」？', 'Remove {name} from sync server?',
      '同期サーバーから「{name}」を削除しますか？',
      '¿Quitar {name} del servidor de sincronización?',
      'Retirer {name} du serveur de synchronisation ?',
      '{name} vom Sync-Server entfernen?',
      'Удалить {name} с сервера синхронизации?',
      'Remover {name} do servidor de sincronização?',
    ],
    'removeOfflineWorkerBody': [
      '移除后，该主机的历史会话镜像及所有手机配对都将作废；该电脑再次连接前需重置云同步配置。',
      'Its mirrored session history and every phone pairing are invalidated. The computer must reset its cloud sync configuration before connecting again.',
      'そのホストの履歴セッションのミラーとすべてのスマートフォンのペアリングが無効になります。再接続する前に PC 側でクラウド同期の設定をリセットしてください。',
      'Su historial de sesiones replicado y todas las vinculaciones de teléfonos quedarán invalidadas. El equipo deberá restablecer la configuración de sincronización antes de volver a conectarse.',
      'Son historique de sessions et tous les jumelages de téléphones seront invalidés. L’ordinateur devra réinitialiser la configuration de synchronisation avant de se reconnecter.',
      'Der gespiegelte Sitzungsverlauf und alle Telefon-Kopplungen werden ungültig. Der Computer muss die Cloud-Sync-Konfiguration zurücksetzen, bevor er sich erneut verbindet.',
      'Зеркало истории сессий и все привязки телефонов станут недействительными. Перед повторным подключением компьютеру нужно сбросить настройки облачной синхронизации.',
      'O histórico de sessões espelhado e todos os pareamentos de celulares serão invalidados. O computador precisa redefinir a configuração de sincronização antes de reconectar.',
    ],
    'removeOfflineWorkerConflict': [
      '该主机当前在线，请先在电脑端停止云同步后再移除。',
      'This host is online now. Stop cloud sync on the computer before removing it.',
      'このホストは現在オンラインです。PC 側でクラウド同期を停止してから削除してください。',
      'Este equipo está en línea. Detén la sincronización en el equipo antes de quitarlo.',
      'Cet hôte est en ligne. Arrêtez la synchronisation sur l’ordinateur avant de le retirer.',
      'Dieser Host ist jetzt online. Stoppen Sie die Cloud-Sync am Computer, bevor Sie ihn entfernen.',
      'Этот хост сейчас в сети. Остановите облачную синхронизацию на компьютере перед удалением.',
      'Este host está online agora. Pare a sincronização no computador antes de removê-lo.',
    ],
    'workerRemovedToast': [
      '已移除离线主机 {name}', 'Removed offline host {name}',
      'オフラインのホスト {name} を削除しました', 'Se quitó el equipo sin conexión {name}',
      'Hôte hors ligne {name} retiré', 'Offline-Host {name} entfernt',
      'Хост не в сети {name} удалён', 'Host offline {name} removido',
    ],
    // Kicked / failed states and the /pair notice.
    'bindingRevokedBanner': [
      '此手机与「{name}」的配对已被解除，请重新扫码连接。',
      'This phone was unpaired from {name}. Scan a new QR code to reconnect.',
      'このスマートフォンと「{name}」のペアリングが解除されました。再接続するには新しい QR コードを読み取ってください。',
      'Se anuló la vinculación de este teléfono con {name}. Escanea un nuevo código QR para reconectar.',
      'Le jumelage avec {name} a été révoqué. Scannez un nouveau code QR pour vous reconnecter.',
      'Die Kopplung mit {name} wurde aufgehoben. Scannen Sie zum Verbinden einen neuen QR-Code.',
      'Привязка к {name} отменена. Отсканируйте новый QR-код для повторного подключения.',
      'O pareamento com {name} foi removido. Escaneie um novo QR code para reconectar.',
    ],
    'signOutReplayedNotice': [
      '账号登录凭证在离线后已失效（{time} · 凭证重放保护），请重新登录。',
      'Your sign-in expired while offline ({time} · token replay protection). Sign in again.',
      'オフライン中に認証情報が失効しました（{time}・リプレイ保護）。再サインインしてください。',
      'Tu sesión caducó sin conexión ({time} · protección contra repetición). Inicia sesión de nuevo.',
      'Votre session a expiré hors ligne ({time} · protection anti-rejeu). Reconnectez-vous.',
      'Ihre Sitzung ist offline abgelaufen ({time} · Replay-Schutz). Bitte erneut anmelden.',
      'Сессия истекла офлайн ({time} · защита от повтора). Войдите снова.',
      'Sua sessão expirou offline ({time} · proteção contra repetição). Faça login novamente.',
    ],
    'signOutRevokedNotice': [
      '此手机的登录已在其他设备上退出或已过期（{time}），重新登录后即可查看你的桌面端。',
      'This phone was signed out on another device, or its session expired ({time}). Sign in to see your desktops again.',
      'このスマートフォンは他のデバイスでサインアウトされたか、セッションが期限切れです（{time}）。再サインインするとデスクトップを表示できます。',
      'Este teléfono se cerró en otro dispositivo o su sesión caducó ({time}). Inicia sesión para ver tus escritorios.',
      'Ce téléphone a été déconnecté depuis un autre appareil ou sa session a expiré ({time}). Reconnectez-vous pour revoir vos ordinateurs.',
      'Dieses Telefon wurde auf einem anderen Gerät abgemeldet oder die Sitzung ist abgelaufen ({time}). Melden Sie sich erneut an.',
      'На этом телефоне выполнен выход с другого устройства или сессия истекла ({time}). Войдите снова, чтобы увидеть компьютеры.',
      'Este celular foi desconectado em outro dispositivo ou a sessão expirou ({time}). Entre novamente para ver os computadores.',
    ],
    'closeNotice': [
      '关闭提示', 'Dismiss notice', '通知を閉じる', 'Cerrar aviso',
      'Masquer l’avis', 'Hinweis schließen', 'Закрыть уведомление', 'Fechar aviso',
    ],
    // One stop per row for a screen reader.
    'deviceActionsFor': [
      '{name} 的操作', 'Actions for {name}', '{name} の操作',
      'Acciones de {name}', 'Actions de {name}', 'Aktionen für {name}',
      'Действия для {name}', 'Ações de {name}',
    ],
    'deviceRowSemantics': [
      '{name}，{kind}，{status}', '{name}, {kind}, {status}',
      '{name}、{kind}、{status}', '{name}, {kind}, {status}',
      '{name}, {kind}, {status}', '{name}, {kind}, {status}',
      '{name}, {kind}, {status}', '{name}, {kind}, {status}',
    ],
    'semanticsCurrent': [
      '当前正在使用', 'currently in use', '現在使用中', 'en uso actual',
      'en cours d’utilisation', 'derzeit in Verwendung', 'используется сейчас',
      'em uso agora',
    ],
    'kindDesktop': [
      '云端桌面', 'cloud desktop', 'クラウドデスクトップ', 'escritorio en la nube',
      'ordinateur cloud', 'Cloud-Desktop', 'облачный компьютер',
      'computador na nuvem',
    ],
    'kindPhone': [
      '手机', 'phone', 'スマートフォン', 'teléfono', 'téléphone', 'Telefon',
      'телефон', 'celular',
    ],
    'kindPaired': [
      '已配对设备', 'paired device', 'ペアリング済みデバイス',
      'dispositivo vinculado', 'appareil jumelé', 'gekoppeltes Gerät',
      'привязанное устройство', 'dispositivo pareado',
    ],
  };
}
