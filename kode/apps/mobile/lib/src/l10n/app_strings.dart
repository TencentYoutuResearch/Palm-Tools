import 'package:flutter/widgets.dart';

import '../protocol/bot_tasks.dart';

/// Mobile copy selected from the device language.
///
/// English is the default and Simplified Chinese is used for `zh` systems.
/// Keep user-facing strings here so screens can follow the system language
/// incrementally instead of hard-coding one language in widgets.
class AppStrings {
  const AppStrings._(this.languageCode);

  final String languageCode;

  static const english = AppStrings._('en');
  static const chinese = AppStrings._('zh');

  static AppStrings of(BuildContext context) =>
      forLocale(Localizations.maybeLocaleOf(context) ?? const Locale('en'));

  static AppStrings forLocale(Locale locale) =>
      locale.languageCode.toLowerCase() == 'zh' ? chinese : english;

  bool get _zh => languageCode == 'zh';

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
  String get retry => _zh ? '重试' : 'Retry';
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
  String get cancel => _zh ? '取消' : 'Cancel';
  String get delete => _zh ? '删除' : 'Delete';

  String get rejectedReason => _zh ? '已拒绝' : 'Rejected';
  String get waitingReason => _zh ? '等待中' : 'Waiting';
  String get needsUserInputReason => _zh ? '待用户处理' : 'Needs user input';
  String get cancelledReason => _zh ? '已取消' : 'Cancelled';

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
  String get devicesScreenTitle => _zh ? '设置与设备' : 'Devices & Settings';
  String get accountSectionTitle =>
      _zh ? '账号与云端桌面' : 'Account & cloud desktops';
  String get refreshDesktops => _zh ? '刷新桌面端' : 'Refresh desktops';
  String get accountActions => _zh ? '账号操作' : 'Account actions';
  String get accountPalmMethod => _zh ? 'Kode 账号 · 掌纹' : 'Kode account · palm';
  String get accountEmailMethod =>
      _zh ? 'Kode 账号 · 邮箱' : 'Kode account · email';
  String get palmEnrolled => _zh ? '已录入掌纹' : 'palm enrolled';
  String get loadDesktopsFailed => _zh ? '无法加载桌面端' : 'Could not load desktops';
  String get noDesktops => _zh ? '还没有桌面端' : 'No desktops yet';
  String get noDesktopsHint => _zh
      ? '请先在电脑上用这个账号登录 Kode。'
      : 'Sign in to this account in Kode on your computer.';
  String get online => _zh ? '在线' : 'Online';
  String get offline => _zh ? '离线' : 'Offline';
  String get currentDevice => _zh ? '当前' : 'Current';
  String get rename => _zh ? '重命名' : 'Rename';
  String get deletePalm => _zh ? '删除掌纹' : 'Delete palm';
  String get enrolPalm => _zh ? '录入掌纹' : 'Enrol palm';
  String get signOut => _zh ? '退出登录' : 'Sign out';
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
  String get signInWithAccount =>
      _zh ? '登录 Kode 账号' : 'Sign in with a Kode account';
  String get signInWithAccountHint => _zh
      ? '登录后无需扫码，同一账号的桌面端会自动出现在这里。'
      : 'No QR code needed: the desktops of your account appear here once you sign in.';

  // Devices: the list of desktops added with a pairing QR code
  String get pairedDevicesSection => _zh ? '已配对设备' : 'Paired devices';
  String get noPairedDevices => _zh ? '还没有已配对的设备' : 'No paired devices yet';
  String get noPairedDevicesHint => _zh
      ? '在桌面端打开「显示配对二维码」，再用下方按钮扫码添加。'
      : 'Open "Show Pairing QR…" on your desktop, then scan it with the button below.';
  String get noPairedDevicesCompact =>
      _zh ? '还没有通过二维码添加的设备。' : 'No devices added with a QR code yet.';
  String get deviceActions => _zh ? '设备操作' : 'Device actions';
  String get switchToDevice => _zh ? '切换到此设备' : 'Switch to device';
  String get removeDevice => _zh ? '移除设备' : 'Remove device';
  String removeDeviceQuestion(String name) =>
      _zh ? '移除「$name」？' : 'Remove $name?';
  String get removeDeviceBody => _zh
      ? '这会从这台手机上删除已保存的绑定。之后可以用新的二维码重新添加这台设备。'
      : 'This removes the saved binding from this phone. You can add the device again with a new QR code.';
  String get dismissError => _zh ? '关闭错误提示' : 'Dismiss error';
  String connectDeviceFailed(String name, String error) =>
      _zh ? '无法连接到 $name。$error' : 'Could not connect to $name. $error';
  String get addDeviceWithQr => _zh ? '扫码添加设备' : 'Add device with QR code';
}
