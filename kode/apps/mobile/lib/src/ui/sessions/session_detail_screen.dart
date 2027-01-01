/// session 详情屏 — 对话流(message + tool_use)。
///
/// 数据源:
///   1. 启动时 /history?from=0 拉历史回放
///   2. WS eventStreamProvider 增量补 message / tool_use / meta
///
/// 当前实现的 9.2.3 第一刀:
///   - 用户 / 助手对话气泡(MarkdownBody 渲染 GFM)
///   - 按轮次展示(transcript_turns.dart):进行中的轮次把连续工具调用合并成一行,
///     结束的轮次把中间过程折叠成「Completed in …」,只露出最终回复
///   - meta 不渲染为消息(只在 AppBar 显模型 / token / context %)
///   - ask_user_question / plan_proposed:见到事件先弹 SnackBar 提醒用户(占位)
///   - 输入框:发文本 → POST /input
library;

import 'dart:async';
import 'dart:math';

import 'acp_form_card.dart';
import 'session_model_sheet.dart';
import '../../protocol/session_setup.dart';
import 'voice_input_effects.dart';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'session_intent_badge.dart';
import 'package:flutter_markdown_plus/flutter_markdown_plus.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:flutter/services.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../api/api_client.dart';
import '../../l10n/app_strings.dart';
import '../../platform/app_version.dart';
import '../../protocol/attachments.dart';
import '../../protocol/protocol.dart';
import '../../state/pa_providers.dart' show paIdentityProvider;
import '../../state/providers.dart';
import '../theme.dart';
import '../glass.dart';
import '../bots/bot_tasks_screen.dart';
import 'attachment_views.dart';
import 'markdown_image.dart';
import 'session_file_opener.dart';
import 'session_images_view.dart';
import 'backend_identity.dart';
import 'session_appearance.dart';
import 'composer_attachments.dart';
import 'message_link.dart';
import 'message_markdown.dart';
import '../dsh_vector_icon.dart';
import '../appearance.dart';
import '../../state/model_quotas.dart';
import 'speech_dictation.dart';
import 'speech_locale.dart';
import 'session_send_button.dart';
import 'session_status.dart';
import 'visible_clock.dart';
import 'session_glass_layout.dart';
import 'session_relay_cards.dart';
import 'session_subagents_sheet.dart';
import 'transcript_turns.dart';
import 'transcript_widgets.dart';

/// What communication cards need from the screen: names and incoming envelopes.
class _RelayContext {
  final String currentTitle;
  final bool isPaSession;
  final List<SessionDto> sessions;
  final List<String> incomingTexts;
  const _RelayContext({
    required this.currentTitle,
    this.isPaSession = false,
    required this.sessions,
    required this.incomingTexts,
  });
}

/// 一条对话气泡或工具调用卡。
class _Item {
  final String key; // 去重 + ListView key
  final String type; // 'message' | 'tool_use'
  final int ts;
  final Map<String, dynamic> payload;
  _Item({
    required this.key,
    required this.type,
    required this.ts,
    required this.payload,
  });
}

class SessionDetailScreen extends ConsumerStatefulWidget {
  final int sessionId;
  const SessionDetailScreen({super.key, required this.sessionId});

  /// Test hook invoked whenever the composer [TextField] itself rebuilds.
  /// Remains null in production.
  @visibleForTesting
  static VoidCallback? debugOnComposerTextFieldBuild;

  @override
  ConsumerState<SessionDetailScreen> createState() =>
      _SessionDetailScreenState();
}

class _SessionDetailScreenState extends ConsumerState<SessionDetailScreen>
    with WidgetsBindingObserver {
  static const double _bottomThreshold = 60;
  static const double _topLoadThreshold = 120;
  static const int _historyInitialLimit = 1000;
  static const int _historyOlderPageSize = 500;

  /// 顺序的事件列表(message / tool_use 按 ts 升序);meta 不进列表只更新 _meta
  final _items = <_Item>[];

  /// 已见 key 去重(message id / tool_use id;同 tool_use 的 running→ok 会更新而非重复)
  final _byKey = <String, int>{};

  /// Opened tool groups and finished-turn folds, by entry key. Kept here so
  /// rows scrolled out of the list keep their state.
  final _expanded = <String>{};

  /// meta 事件累积的字段(model / title 等;tokens / context_pct 不再展示)
  Map<String, dynamic> _meta = const {};

  /// WebSocket 收到的即时状态。优先于列表快照，避免详情页晚一拍。
  String? _liveStatus;

  /// 当前 PermissionMode(server 推 session.mode_changed 事件 → 这里更新)。
  /// null = 还不知道(刚连上 / 子进程还在 init);UI 显灰色 chip。
  String? _mode;
  bool _modelBusy = false;
  bool _modeBusy = false; // POST /mode in flight
  bool _interrupting = false;
  bool _composerMenuOpen = false;

  /// Whether the queue dock lists its rows. One row always shows; a list
  /// starts collapsed so it never covers the turn above the composer.
  bool _queueExpanded = false;
  String? _editingQueueItem;
  List<AttachmentReference> _editingQueueAttachments = const [];
  final Set<String> _pendingQueueActions = {};

  /// 输入框
  final _inputCtrl = TextEditingController();
  final _inputScrollCtrl = ScrollController();
  final _inputFocus = FocusNode();
  final ValueNotifier<int> _composerRevision = ValueNotifier<int>(0);
  late final Widget _isolatedComposer;
  late final _attachments = ComposerAttachments(
    () => ref.read(apiClientProvider),
  );
  late final SpeechDictationController _dictation;

  void _notifyComposer() {
    if (mounted) _composerRevision.value++;
  }

  bool get _listening => _dictation.listening || _dictation.starting;

  bool _historyLoaded = false;
  String? _historyError;
  bool _historyHasMore = false;
  bool _historyLoadingOlder = false;
  int? _historyOldestTs;
  int _lastTs = 0;

  /// 已消费到的最高 kode.json/v1 语义 seq;seen 游标只从这个水位推进,
  /// 不新造毫秒时间戳路径。旧 host 无 seq 时保持 null,不推进。
  int? _latestSeq;
  int _advancedSeq = 0;
  bool _reloadingAfterMiss = false;
  final _resolvedInteractionIds = <String>{};
  int _attentionClearedTs = 0;

  /// ListView 控制器,加载完历史 / 收到新事件时自动滚到底
  final _scrollCtrl = ScrollController();
  bool _showScrollToBottom = false;
  bool _newMessages = false;
  bool _keepBottomPinnedForKeyboard = false;
  int _scrollRequestGeneration = 0;
  late final SessionUnreadCountNotifier _unreadCountNotifier;
  late final SessionDraftNotifier _draftNotifier;
  Timer? _draftSaveTimer;
  static const Duration draftSaveDebounce = Duration(milliseconds: 350);

  ProviderSubscription<AsyncValue<Envelope>>? _wsSub;
  final _pendingEvents = <Envelope>[];
  Timer? _liveFlushTimer;
  int _transcriptRevision = 0;
  int _cachedRevision = -1;
  bool? _cachedRunning;
  List<TranscriptEntry> _cachedEntries = const [];
  ChildIndexGetter? _cachedFindChildIndex;
  List<String> _cachedIncomingTexts = const [];
  Set<String> _cachedRelayAddresses = const {};
  List<SubagentDto> _cachedHistorySubagents = const [];
  final _markdownCache = MessageMarkdownCache();
  bool _liveScrollScheduled = false;
  bool _visible = true;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final visible =
        TickerMode.valuesOf(context).enabled &&
        (ModalRoute.isCurrentOf(context) ?? true);
    if (_visible && !visible && _listening) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted && !_visible && _listening) unawaited(_stopListening());
      });
    }
    _visible = visible;
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state != AppLifecycleState.resumed && _listening) {
      unawaited(_stopListening());
    }
  }

  void _dismissKeyboard() {
    _inputFocus.unfocus();
    FocusManager.instance.primaryFocus?.unfocus();
  }

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _unreadCountNotifier = ref.read(sessionUnreadCountProvider.notifier)
      ..viewSession(widget.sessionId);
    _draftNotifier = ref.read(sessionDraftProvider.notifier);
    _dictation = SpeechDictationController(
      engine: ref.read(speechDictationEngineProvider)(),
      onTranscript: _applySpeechTranscript,
      language: ref.read(appearanceProvider).speech,
    )..addListener(_handleDictationChanged);
    final draft = ref.read(sessionDraftProvider)[widget.sessionId];
    if (draft != null) {
      _inputCtrl.value = TextEditingValue(
        text: draft,
        selection: TextSelection.collapsed(offset: draft.length),
      );
    }
    _inputCtrl.addListener(_saveDraft);
    _scrollCtrl.addListener(_handleScroll);
    _inputFocus.addListener(_handleComposerFocus);
    _isolatedComposer = RepaintBoundary(
      child: _SessionComposerLeaf(
        sessionId: widget.sessionId,
        composerRevision: _composerRevision,
        inputCtrl: _inputCtrl,
        inputScrollCtrl: _inputScrollCtrl,
        inputFocus: _inputFocus,
        attachments: _attachments,
        dictation: _dictation,
        liveStatus: () => _liveStatus,
        metaBackendKey: () => _meta['backend_key'] as String?,
        metaModel: () => _meta['model'] as String? ?? '',
        metaEffort: () => _meta['reasoning_effort'] as String?,
        liveMode: () => _mode,
        modeBusy: () => _modeBusy,
        modelBusy: () => _modelBusy,
        interrupting: () => _interrupting,
        editingQueueItem: () => _editingQueueItem,
        editingQueueAttachments: () => _editingQueueAttachments,
        pendingQueueActions: () => _pendingQueueActions,
        isComposerMenuOpen: () => _composerMenuOpen,
        onDismissKeyboard: _dismissKeyboard,
        onCancelEditingQueue: () {
          setState(() => _editingQueueItem = null);
          _notifyComposer();
        },
        onPickAttachments: _pickAttachments,
        onSwitchMode: (mode) {
          _closeComposerMenu();
          _switchMode(mode);
        },
        onOpenComposerMenu: _openComposerMenu,
        onCloseComposerMenu: _closeComposerMenu,
        onChooseModel: _chooseModel,
        onToggleSpeech: _toggleSpeech,
        onToggleSpeechLanguage: _toggleSpeechLanguage,
        onOpenSpeechSettings: _openSpeechSettings,
        onSend: ({bool complementary = false}) =>
            _send(complementary: complementary),
        onInterrupt: _interrupt,
      ),
    );
    // A route rebuild must not drop messages awaiting the CLI transcript.
    for (final message
        in ref.read(sessionMessageQueueProvider)[widget.sessionId] ??
            <QueuedSessionMessage>[]) {
      if (message.status == SessionMessageQueueStatus.processed) continue;
      _upsert(
        _Item(
          key: 'm-local-${message.id}',
          type: 'message',
          ts: message.queuedAt.millisecondsSinceEpoch,
          payload: {
            'id': message.semanticMessageId,
            'outbound_id': message.id,
            'role': 'user',
            'text': message.text,
            'timestamp_ms': message.queuedAt.millisecondsSinceEpoch,
            'optimistic': true,
          },
        ),
      );
    }
    WidgetsBinding.instance.addPostFrameCallback((_) async {
      // 注意:**不**在这里清 attention。用户只是点开屏幕看一眼,prompt 还卡着,
      // attention 应该继续提示。session.attention_cleared 事件由 server 推过来
      // (scan_loop 检测到 PTY 屏幕上 prompt 已经消失)时才清。
      if (!mounted) return;
      _subscribeLive();
      await _loadHistory(followLatest: true);
    });
  }

  @override
  void activate() {
    super.activate();
    _unreadCountNotifier.viewSession(widget.sessionId);
  }

  @override
  void deactivate() {
    _unreadCountNotifier.leaveSession(widget.sessionId);
    super.deactivate();
  }

  @override
  void didUpdateWidget(covariant SessionDetailScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.sessionId != widget.sessionId) {
      _flushDraft(sessionId: oldWidget.sessionId);
      final nextDraft = ref.read(sessionDraftProvider)[widget.sessionId] ?? '';
      _inputCtrl.value = TextEditingValue(
        text: nextDraft,
        selection: TextSelection.collapsed(offset: nextDraft.length),
      );
    }
  }

  @override
  void dispose() {
    _flushDraft();
    WidgetsBinding.instance.removeObserver(this);
    _wsSub?.close();
    _liveFlushTimer?.cancel();
    _pendingEvents.clear();
    _dictation
      ..removeListener(_handleDictationChanged)
      ..dispose();
    _inputCtrl.removeListener(_saveDraft);
    _inputCtrl.dispose();
    _inputScrollCtrl.dispose();
    _inputFocus.removeListener(_handleComposerFocus);
    _inputFocus.dispose();
    _composerRevision.dispose();
    _attachments.dispose();
    _scrollCtrl
      ..removeListener(_handleScroll)
      ..dispose();
    super.dispose();
  }

  void _saveDraft() {
    final text = _inputCtrl.text;
    _dictation.onUserTextChanged(text);
    _draftSaveTimer?.cancel();
    if (text.isEmpty) {
      _draftSaveTimer = null;
      _draftNotifier.save(widget.sessionId, '');
      return;
    }
    _draftSaveTimer = Timer(draftSaveDebounce, _flushDraft);
  }

  void _flushDraft({int? sessionId}) {
    _draftSaveTimer?.cancel();
    _draftSaveTimer = null;
    _draftNotifier.save(sessionId ?? widget.sessionId, _inputCtrl.text);
  }

  void _applySpeechTranscript(String next) {
    if (!mounted) return;
    _inputCtrl.value = TextEditingValue(
      text: next,
      selection: TextSelection.collapsed(offset: next.length),
      composing: TextRange.empty,
    );
    _scrollComposerToLatest();
  }

  void _scrollComposerToLatest() {
    void jumpToEnd() {
      if (!mounted || !_inputScrollCtrl.hasClients) return;
      final maxExtent = _inputScrollCtrl.position.maxScrollExtent;
      if ((_inputScrollCtrl.offset - maxExtent).abs() > 0.5) {
        _inputScrollCtrl.jumpTo(maxExtent);
      }
    }

    jumpToEnd();
    WidgetsBinding.instance.addPostFrameCallback((_) => jumpToEnd());
  }

  void _handleDictationChanged() {
    if (!mounted) return;
    // The composer already listens directly to dictation. Sound-level samples
    // must not rebuild the whole transcript.
    _scrollComposerToLatest();
  }

  void _handleComposerFocus() {
    if (!_inputFocus.hasFocus) {
      _keepBottomPinnedForKeyboard = false;
    } else {
      _keepBottomPinnedForKeyboard =
          !_scrollCtrl.hasClients ||
          _scrollCtrl.position.extentAfter <= _bottomThreshold;
    }
  }

  @override
  void didChangeMetrics() {
    if (!_inputFocus.hasFocus || !_keepBottomPinnedForKeyboard) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && _inputFocus.hasFocus && _keepBottomPinnedForKeyboard) {
        _scrollToBottom(animate: false);
      }
    });
  }

  Future<void> _loadHistory({bool followLatest = false}) async {
    final api = ref.read(apiClientProvider);
    if (api == null) return;
    if (mounted && (_items.isEmpty || !_historyLoaded)) {
      setState(() {
        _historyLoaded = false;
        _historyError = null;
      });
    }
    String? error;
    try {
      final events = await api.getHistory(
        widget.sessionId,
        fromMs: 0,
        limit: _historyInitialLimit,
      );
      if (!mounted) return;
      int? oldest;
      for (final env in events) {
        if (oldest == null || env.ts < oldest) oldest = env.ts;
        _ingest(env);
      }
      if (_historyOldestTs == null) {
        _historyOldestTs = oldest;
        _historyHasMore =
            oldest != null && events.length >= _historyInitialLimit;
      } else if (oldest != null && oldest < _historyOldestTs!) {
        _historyOldestTs = oldest;
      }
      _reconcileAttentionFromItems();
    } catch (e) {
      debugPrint('[detail session ${widget.sessionId}] history failed: $e');
      error = e.toString();
    }
    if (!mounted) return;
    setState(() {
      _historyLoaded = true;
      _historyError = _items.isEmpty ? error : null;
    });
    if (_meta.isNotEmpty || _mode != null || _liveStatus != null) {
      _notifyComposer();
    }
    if (followLatest && error == null) {
      // 首次打开:历史加载完自动滚到底,看最新一条。
      _scrollToBottom(animate: false);
    }
    // 打开会话:先读权威三游标账本,再用已消费的 seq 水位推进 seen。
    unawaited(
      ref
          .read(sessionCursorProvider.notifier)
          .load(widget.sessionId.toString()),
    );
    unawaited(_advanceSeen());
  }

  /// 用消费到的 highest seq 推进 seen(kode.json/v1 §3.4)。seq 缺失或已推进
  /// 过时直接返回,绝不拿毫秒时间戳去凑游标。
  Future<void> _advanceSeen() async {
    final seq = _latestSeq;
    if (seq == null || seq <= _advancedSeq) return;
    _advancedSeq = seq;
    try {
      // 旧 host 无 cursor ledger(404 / 任意非 2xx):静默降级,不弹错、不破 UI。
      await ref
          .read(sessionCursorProvider.notifier)
          .markSeen(widget.sessionId.toString(), seq);
    } catch (_) {
      // 同上:推进 seen 是后台动作,失败不能打断会话渲染。
    }
  }

  /// `stream.missed` 的 sessionId 是 0,必须在会话过滤前拦下:bus lag 可能吞掉
  /// 正在看的会话的增量消息,靠一次历史补拉把它们找回来。只是重放历史,不动
  /// `_pendingEvents` / `_flushLive` 的批处理时序。
  Future<void> _reconcileAfterMissedStream() async {
    if (_reloadingAfterMiss || !mounted) return;
    _reloadingAfterMiss = true;
    try {
      await _loadHistory();
    } finally {
      _reloadingAfterMiss = false;
    }
  }

  /// 拉到顶部/下拉时向前加载一页更早历史,并保持当前阅读位置不跳动。
  Future<void> _loadOlderHistory() async {
    final api = ref.read(apiClientProvider);
    final cursor = _historyOldestTs;
    if (api == null ||
        _historyLoadingOlder ||
        !_historyHasMore ||
        cursor == null) {
      return;
    }
    _historyLoadingOlder = true;
    try {
      final events = await api.getHistory(
        widget.sessionId,
        fromMs: 0,
        limit: _historyOlderPageSize,
        before: cursor,
      );
      if (!mounted) return;
      final older = events
          .where((event) => event.ts < cursor)
          .toList(growable: false);
      int? oldest;
      for (final event in older) {
        if (oldest == null || event.ts < oldest) oldest = event.ts;
      }
      if (oldest == null || oldest >= cursor) {
        _historyHasMore = false;
        return;
      }
      final beforePixels = _scrollCtrl.hasClients
          ? _scrollCtrl.position.pixels
          : 0.0;
      final beforeMax = _scrollCtrl.hasClients
          ? _scrollCtrl.position.maxScrollExtent
          : 0.0;
      for (final event in older) {
        _ingest(event);
      }
      _historyOldestTs = oldest;
      _historyHasMore = older.length >= _historyOlderPageSize;
      setState(() {});
      await WidgetsBinding.instance.endOfFrame;
      if (!mounted || !_scrollCtrl.hasClients) return;
      final delta = _scrollCtrl.position.maxScrollExtent - beforeMax;
      if (delta.abs() > 0.5) {
        final target = (beforePixels + delta)
            .clamp(0.0, _scrollCtrl.position.maxScrollExtent)
            .toDouble();
        _scrollCtrl.jumpTo(target);
      }
    } catch (e) {
      debugPrint(
        '[detail session ${widget.sessionId}] older history failed: $e',
      );
    } finally {
      _historyLoadingOlder = false;
    }
  }

  Future<void> _handlePullToRefresh() async {
    if (_historyHasMore && _historyOldestTs != null) {
      await _loadOlderHistory();
      return;
    }
    await _loadHistory();
  }

  void _scrollToBottom({bool animate = true}) {
    final request = ++_scrollRequestGeneration;
    unawaited(_convergeToBottom(request, animate: animate));
  }

  Future<void> _convergeToBottom(int request, {required bool animate}) async {
    // ListView.builder 只会 layout 当前视口附近的 item。长会话第一次跳到
    // maxScrollExtent 后会继续构建旧 item，导致真实底部再次变远。
    // 因此每帧重新取边界，直到 extentAfter 真正归零。
    await WidgetsBinding.instance.endOfFrame;
    for (var pass = 0; pass < 20; pass++) {
      if (!mounted ||
          request != _scrollRequestGeneration ||
          !_scrollCtrl.hasClients) {
        return;
      }
      final position = _scrollCtrl.position;
      if (position.extentAfter <= 1) {
        _handleScroll();
        return;
      }
      final target = position.maxScrollExtent;
      if (animate && pass == 0) {
        await _scrollCtrl.animateTo(
          target,
          duration: const Duration(milliseconds: 200),
          curve: Curves.easeOut,
        );
      } else {
        _scrollCtrl.jumpTo(target);
      }
      await WidgetsBinding.instance.endOfFrame;
    }
    _handleScroll();
  }

  void _handleScroll() {
    if (!_scrollCtrl.hasClients) return;
    final position = _scrollCtrl.position;
    final shouldShow = position.extentAfter > _bottomThreshold;
    if (shouldShow != _showScrollToBottom && mounted) {
      setState(() {
        _showScrollToBottom = shouldShow;
        if (!shouldShow) _newMessages = false;
      });
    }
    if (mounted &&
        _historyLoaded &&
        _historyHasMore &&
        !_historyLoadingOlder &&
        position.pixels <= _topLoadThreshold &&
        position.maxScrollExtent > _topLoadThreshold) {
      unawaited(_loadOlderHistory());
    }
  }

  void _jumpToLatestMessage() {
    setState(() => _newMessages = false);
    _scrollToBottom();
  }

  void _subscribeLive() {
    _wsSub = ref.listenManual<AsyncValue<Envelope>>(eventStreamProvider, (
      _,
      ev,
    ) {
      ev.whenData((env) {
        if (!mounted) return;
        // 控制帧 sessionId 为 0;在会话过滤之前处理,否则当前会话丢消息。
        if (env.type == 'connection.hello') {
          if (_historyLoaded &&
              ref.read(sessionAttentionProvider)[widget.sessionId] != null) {
            unawaited(_reconcileAfterMissedStream());
          }
          return;
        }
        if (env.type == 'stream.missed') {
          unawaited(_reconcileAfterMissedStream());
          return;
        }
        if (env.sessionId != widget.sessionId) return;
        // Only semantic events handled by the transcript reducer need a frame.
        const immediate = {
          'session.created',
          'session.updated',
          'session.status',
          'session.exited',
          'session.mode_changed',
          'session.turn_finished',
          'ask_user_question',
          'plan_proposed',
          'interaction.resolved',
          'session.attention_cleared',
        };
        const batched = {
          'message',
          'tool_use',
          'task_create',
          'task_update',
          'meta',
        };
        if (!immediate.contains(env.type) && !batched.contains(env.type)) {
          return;
        }
        _pendingEvents.add(env);
        if (immediate.contains(env.type) || env.payload['role'] == 'user') {
          _flushLive();
        } else {
          _liveFlushTimer ??= Timer(
            const Duration(milliseconds: 66),
            _flushLive,
          );
        }
      });
    });
  }

  void _flushLive() {
    _liveFlushTimer?.cancel();
    _liveFlushTimer = null;
    if (!mounted || _pendingEvents.isEmpty) return;
    final pinned =
        _scrollCtrl.hasClients &&
        _scrollCtrl.position.extentAfter <= _bottomThreshold;
    final revision = _transcriptRevision;
    final before = (
      _meta['title'],
      _meta['model'],
      _meta['reasoning_effort'],
      _meta['backend_key'],
      _liveStatus,
      _mode,
    );
    var message = false;
    var attentionChanged = false;
    for (final env in _pendingEvents) {
      final previous = _transcriptRevision;
      if (env.type == 'ask_user_question' ||
          env.type == 'plan_proposed' ||
          env.type == 'interaction.resolved' ||
          env.type == 'session.attention_cleared') {
        attentionChanged = true;
      }
      _ingest(env, live: true);
      if (env.type == 'message' && previous != _transcriptRevision) {
        message = true;
      }
    }
    _pendingEvents.clear();
    if (attentionChanged) _reconcileAttentionFromItems();
    final changed = revision != _transcriptRevision;
    final composerMetaChanged =
        before.$2 != _meta['model'] ||
        before.$3 != _meta['reasoning_effort'] ||
        before.$4 != _meta['backend_key'] ||
        before.$5 != _liveStatus ||
        before.$6 != _mode;
    if (!changed && before.$1 == _meta['title'] && !composerMetaChanged) {
      return;
    }
    if (composerMetaChanged) _notifyComposer();
    setState(() {
      if (_showScrollToBottom && message) _newMessages = true;
    });
    // 消费到新消息后按最新语义 seq 推进 seen(内部 try/catch 静默降级)。
    unawaited(_advanceSeen());
    if ((changed || before.$5 != _liveStatus) &&
        pinned &&
        _visible &&
        !_liveScrollScheduled) {
      _liveScrollScheduled = true;
      final request = _scrollRequestGeneration;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted ||
            !_visible ||
            request != _scrollRequestGeneration ||
            !_scrollCtrl.hasClients) {
          _liveScrollScheduled = false;
          return;
        }
        // Jump once after layout, then converge only if lazy list estimation
        // moves the end again. A newer batch shares this in-flight request.
        final followRequest = ++_scrollRequestGeneration;
        final position = _scrollCtrl.position;
        if (position.extentAfter > 1) {
          _scrollCtrl.jumpTo(position.maxScrollExtent);
        }
        unawaited(
          _convergeToBottom(
            followRequest,
            animate: false,
          ).whenComplete(() => _liveScrollScheduled = false),
        );
      });
    }
  }

  /// 把一条 envelope 吸收到本地状态。
  void _ingest(Envelope env, {bool live = false}) {
    _lastTs = env.ts > _lastTs ? env.ts : _lastTs;
    final seq = env.seq;
    if (seq != null && (_latestSeq == null || seq > _latestSeq!)) {
      _latestSeq = seq;
    }
    switch (env.type) {
      case 'session.created':
      case 'session.updated':
        _meta = {
          ..._meta,
          'model': env.payload['model'],
          'reasoning_effort': env.payload['reasoning_effort'],
        };
        break;
      case 'meta':
        _meta = {
          ..._meta,
          for (final entry in env.payload.entries)
            if (entry.value != null || entry.key == 'reasoning_effort')
              entry.key: entry.value,
        };
        break;
      case 'message':
        final messageId = env.payload['id'] as String?;
        final messageText = env.payload['text'] as String?;
        if (env.payload['role'] == 'user') {
          ref
              .read(sessionMessageQueueProvider.notifier)
              .markProcessed(
                widget.sessionId,
                semanticMessageId: messageId,
                text: messageText,
              );
        }
        final payload = visibleMessagePayload(env.payload);
        if (payload['hidden'] == true) break;
        final incoming = _Item(
          key: 'm-${env.payload['id'] ?? env.ts}',
          type: 'message',
          ts: env.ts,
          payload: payload,
        );
        if (env.payload['role'] != 'user' ||
            !_replaceOptimisticUserMessage(incoming)) {
          _upsert(incoming);
        }
        break;
      case 'tool_use':
        // 同一 id 的事件 (running → ok/error) 合并
        final id =
            (env.payload['id'] ?? env.payload['tool_use_id']) as String? ??
            'tu-${env.ts}';
        final key = 't-$id';
        final existing = _byKey[key];
        if (existing != null) {
          final old = _items[existing];
          // merge:新事件覆盖空字段
          final merged = <String, dynamic>{...old.payload};
          env.payload.forEach((k, v) {
            if (v != null) merged[k] = v;
          });
          _replaceItem(
            existing,
            _Item(
              key: old.key,
              type: old.type,
              ts: old.ts,
              payload: sessionToolPayload(merged),
            ),
          );
        } else {
          _upsert(
            _Item(
              key: key,
              type: 'tool_use',
              ts: env.ts,
              payload: sessionToolPayload(env.payload),
            ),
          );
        }
        break;
      case 'interaction.resolved':
        final requestId = env.payload['request_id'];
        if (requestId is String) _resolvedInteractionIds.add(requestId);
        for (var i = 0; i < _items.length; i++) {
          final item = _items[i];
          if (item.payload['request_id'] == requestId ||
              item.payload['plan_id'] == requestId) {
            _replaceItem(
              i,
              _Item(
                key: item.key,
                type: item.type,
                ts: item.ts,
                payload: {...item.payload, 'resolved': true},
              ),
            );
          }
        }
        break;
      case 'session.attention_cleared':
        if (env.ts > _attentionClearedTs) _attentionClearedTs = env.ts;
        for (var i = 0; i < _items.length; i++) {
          final item = _items[i];
          if ((item.type == 'ask_user_question' ||
                  item.type == 'plan_proposed') &&
              item.ts <= env.ts &&
              item.payload['resolved'] != true) {
            _replaceItem(
              i,
              _Item(
                key: item.key,
                type: item.type,
                ts: item.ts,
                payload: {...item.payload, 'resolved': true},
              ),
            );
          }
        }
        break;
      case 'ask_user_question':
        // payload.question_id 唯一(bridge 形如 "tooluse_xxx-0",含 question 序号),
        // **不能**用 ts:bridge 一行 jsonl 多事件同毫秒 emit,ts 会冲突
        final requestId = env.payload['request_id'] as String?;
        _upsert(
          _Item(
            key: 'ask-${env.payload['question_id'] ?? env.ts}',
            type: 'ask_user_question',
            ts: env.ts,
            payload: {
              ...env.payload,
              if ((requestId != null &&
                      _resolvedInteractionIds.contains(requestId)) ||
                  env.ts <= _attentionClearedTs)
                'resolved': true,
            },
          ),
        );
        break;
      case 'plan_proposed':
        final planId = env.payload['plan_id'] as String?;
        _upsert(
          _Item(
            key: 'plan-${env.payload['plan_id'] ?? env.ts}',
            type: 'plan_proposed',
            ts: env.ts,
            payload: {
              ...env.payload,
              if ((planId != null &&
                      _resolvedInteractionIds.contains(planId)) ||
                  env.ts <= _attentionClearedTs)
                'resolved': true,
            },
          ),
        );
        break;
      case 'task_create':
        // 用 payload.id;同 ts 多个 task 不会冲突
        _upsert(
          _Item(
            key: 'task-${env.payload['id'] ?? env.ts}',
            type: 'task_create',
            ts: env.ts,
            payload: env.payload,
          ),
        );
        break;
      case 'task_update':
        // task_update 不新建 _Item,而是 patch 已有 task_create 卡的 status。
        // 找不到对应 task_create 时(可能因为只看到 update 没看到 create),
        // 退化成插入一个孤立的 task_update 行,起码不丢信息。
        final tid = env.payload['id'];
        final key = 'task-${tid ?? env.ts}';
        final at = _byKey[key];
        if (at != null) {
          final old = _items[at];
          final merged = <String, dynamic>{...old.payload};
          // 仅 status 是稳定 patch 字段;其它(如 subject)不该被 update 覆盖
          if (env.payload['status'] != null) {
            merged['status'] = env.payload['status'];
          }
          _replaceItem(
            at,
            _Item(key: old.key, type: old.type, ts: old.ts, payload: merged),
          );
        } else {
          _upsert(
            _Item(
              key: 'task-update-${tid ?? env.ts}',
              type: 'task_update',
              ts: env.ts,
              payload: env.payload,
            ),
          );
        }
        break;
      case 'session.exited':
        if (live) _liveStatus = 'exited';
        _upsert(
          _Item(
            key: 'exit-${env.ts}',
            type: 'system',
            ts: env.ts,
            payload: {
              'text': 'session exited (code=${env.payload['exit_code']})',
            },
          ),
        );
        break;
      case 'session.status':
        if (live) {
          final status = env.payload['status'] as String?;
          if (status != null) _liveStatus = status;
        }
        break;
      case 'session.mode_changed':
        // 不进消息流,只更新 AppBar 上的 mode chip
        final m = env.payload['mode'] as String?;
        if (m != null) _mode = m;
        break;
    }
  }

  void _replaceItem(int index, _Item item) {
    final old = _items[index];
    if (old.key == item.key &&
        old.type == item.type &&
        old.ts == item.ts &&
        protocolValuesEqual(old.payload, item.payload)) {
      return;
    }
    _items[index] = item;
    _transcriptRevision++;
  }

  void _upsert(_Item item) {
    final at = _byKey[item.key];
    if (at != null) {
      _replaceItem(at, item);
    } else {
      // 按 ts 顺序插入(简单线性 — message 量级在百级)
      int i = _items.length;
      while (i > 0 && _items[i - 1].ts > item.ts) {
        i--;
      }
      if (i == _items.length) {
        _byKey[item.key] = i;
        _items.add(item);
        _transcriptRevision++;
      } else {
        _items.insert(i, item);
        _reindexItems();
      }
    }
  }

  bool _replaceOptimisticUserMessage(_Item incoming) {
    final incomingText = (incoming.payload['text'] as String? ?? '').trim();
    if (incomingText.isEmpty) return false;
    final optimisticIndex = _items.indexWhere(
      (item) =>
          item.type == 'message' &&
          item.payload['role'] == 'user' &&
          item.payload['optimistic'] == true &&
          (item.payload['text'] as String? ?? '').trim() == incomingText,
    );
    if (optimisticIndex < 0) return false;

    final optimistic = _items[optimisticIndex];
    final outboundId = optimistic.payload['outbound_id'] as String?;
    final reconciled = _Item(
      key: incoming.key,
      type: incoming.type,
      ts: incoming.ts,
      payload: {...incoming.payload, 'outbound_id': ?outboundId},
    );
    final canonicalIndex = _byKey[incoming.key];
    if (canonicalIndex != null && canonicalIndex != optimisticIndex) {
      // Semantic ids are content-derived, so two genuine user messages with
      // identical text share the same canonical key. Keep the optimistic
      // occurrence's outbound id in its key instead of deleting it and
      // overwriting the older canonical message.
      _items[optimisticIndex] = _Item(
        key: '${incoming.key}-outbound-${outboundId ?? optimistic.ts}',
        type: reconciled.type,
        ts: reconciled.ts,
        payload: reconciled.payload,
      );
      _reindexItems();
    } else {
      _items[optimisticIndex] = reconciled;
      _reindexItems();
    }
    return true;
  }

  void _reindexItems() {
    _transcriptRevision++;
    _byKey.clear();
    for (var i = 0; i < _items.length; i++) {
      _byKey[_items[i].key] = i;
    }
  }

  /// Submits the draft. [complementary] is the long-press gesture: it sends
  /// this one message the other way, between queue and steer.
  Future<void> _send({bool complementary = false}) async {
    if (_editingQueueItem case final itemId?) {
      final text = _inputCtrl.text.trim();
      final message = composeAttachmentMessage(
        text,
        _editingQueueAttachments.map((item) => item.path).toList(),
      );
      if (message.isNotEmpty) {
        await _runQueueAction(itemId, 'edit', text: message);
      }
      return;
    }
    if (_modelBusy) return;
    if (_historyLoaded) _reconcileAttentionFromItems();
    if (ref.read(sessionAttentionProvider)[widget.sessionId] != null) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text('Answer the pending question or plan before sending.'),
        ),
      );
      return;
    }
    if (_listening) await _stopListening();
    if (!mounted || _attachments.uploading) return;
    if (_attachments.failed) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text('Retry or remove the attachments that failed.'),
        ),
      );
      return;
    }
    final typed = _inputCtrl.text.trim();
    if (typed.isEmpty && _attachments.isEmpty) return;
    final paths = _attachments.commit(widget.sessionId);
    final text = composeAttachmentMessage(typed, paths);
    if (text.isEmpty) return;

    _flushLive();
    final outbound = ref
        .read(sessionMessageQueueProvider.notifier)
        .enqueue(
          sessionId: widget.sessionId,
          text: text,
          mode: _busySendMode(complementary: complementary),
        );
    if (outbound == null) return;
    final now = DateTime.now().millisecondsSinceEpoch;
    setState(() {
      _upsert(
        _Item(
          key: 'm-local-${outbound.id}',
          type: 'message',
          ts: now,
          payload: {
            'id': outbound.semanticMessageId,
            'outbound_id': outbound.id,
            'role': 'user',
            'text': text,
            'timestamp_ms': now,
            'optimistic': true,
          },
        ),
      );
    });
    _scrollToBottom();

    // Clear before any asynchronous delivery and dismiss the IME immediately.
    // This prevents iOS composing text from being restored after submit.
    _draftSaveTimer?.cancel();
    _draftSaveTimer = null;
    _inputCtrl.clear();
    _draftNotifier.clear(widget.sessionId);
    _dismissKeyboard();
  }

  /// The `mode` sent with a submission. A session that cannot steer now never
  /// asks for `steer`, so the desktop has no reason to fall back to the queue.
  /// Otherwise the phone's own choice wins, a long press takes the opposite of
  /// the effective mode, and following the desktop sends `null` so its live
  /// `busy_send_mode` decides.
  String? _busySendMode({required bool complementary}) {
    final summary = ref
        .read(sessionsProvider)
        .valueOrNull
        ?.where((session) => session.id == widget.sessionId)
        .firstOrNull;
    // The same "working" the composer shows, so the wire never disagrees with
    // the button that sent it.
    final activity = ref
        .read(sessionActivityIndexProvider)
        .of(widget.sessionId, liveStatus: _liveStatus);
    if (activity != SessionActivity.busy || !_steeringAvailable(summary)) {
      return null;
    }
    final mobilePref = ref.read(busySendPreferenceProvider).valueOrNull;
    if (!complementary && mobilePref == null) return null;
    final preferred =
        mobilePref ?? (summary?.busySendMode == 'steer' ? 'steer' : 'queue');
    return complementary
        ? (preferred == 'queue' ? 'steer' : 'queue')
        : preferred;
  }

  Future<_QueueOutcome> _runQueueAction(
    String itemId,
    String action, {
    String? text,
    bool walking = false,
  }) async {
    if (!_pendingQueueActions.add(itemId)) return _QueueOutcome.applied;
    setState(() {});
    _notifyComposer();
    var outcome = _QueueOutcome.applied;
    try {
      final queue = ref.read(sessionMessageQueueProvider.notifier);
      switch (action) {
        case 'edit':
          await queue.edit(widget.sessionId, itemId, text!);
          if (mounted && _editingQueueItem == itemId) {
            _editingQueueItem = null;
            if (_inputCtrl.text.trim() ==
                splitAttachmentMessage(text).text.trim()) {
              _inputCtrl.clear();
            }
            _editingQueueAttachments = const [];
          }
        case 'steer':
          await queue.steer(widget.sessionId, itemId);
        case 'remove':
          await queue.removePending(widget.sessionId, itemId);
      }
    } catch (error) {
      if (!mounted) return _QueueOutcome.failed;
      final s = AppStrings.of(context);
      final consumed =
          error is ApiException &&
          (error.error == 'already_consumed' ||
              error.detail.contains('already_consumed'));
      final editing = action == 'edit' && _editingQueueItem == itemId;
      outcome = consumed ? _QueueOutcome.consumed : _QueueOutcome.failed;
      if (consumed && editing) {
        _editingQueueItem = null;
        _inputCtrl.text = composeAttachmentMessage(
          _inputCtrl.text,
          _editingQueueAttachments.map((item) => item.path).toList(),
        );
        _editingQueueAttachments = const [];
      }
      // A walk skips what the Agent already took and reports its first real
      // failure once; a single tap answers for the row it was aimed at.
      final String? message = switch ((consumed, walking)) {
        (true, true) => null,
        (true, false) =>
          editing ? s.queueEditAlreadySent : s.queueItemAlreadySent,
        (false, _) => _queueFailureMessage(s, error),
      };
      if (message != null) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text(message)));
      }
    } finally {
      _pendingQueueActions.remove(itemId);
      if (mounted) {
        setState(() {});
        _notifyComposer();
      }
    }
    return outcome;
  }

  String _queueFailureMessage(AppStrings s, Object error) {
    if (error is! ApiException) return s.queueActionFailed('$error');
    if (error.status == 404 ||
        error.status == 405 ||
        error.error == 'queue_unsupported' ||
        error.detail.contains('Unsupported dsh session operation: queue_')) {
      return s.queueActionUnsupportedByDesktop;
    }
    if (error.error == 'steer_unsupported' ||
        error.detail.contains('steer_unsupported')) {
      return s.steerUnsupported;
    }
    return s.queueActionFailed('$error');
  }

  /// Inserts every message the desktop holds. One the Agent already took is
  /// skipped; the first real failure ends the walk after a single notice.
  Future<void> _steerAll(List<QueuedInput> items) async {
    for (final item in items) {
      if (!mounted) break;
      if (await _runQueueAction(item.id, 'steer', walking: true) ==
          _QueueOutcome.failed) {
        break;
      }
    }
  }

  /// The queue dock above the composer. One message is the dock itself; more
  /// collapse behind a count header, as they do on the desktop.
  /// Whether the server in use can steer a queued message. A server that
  /// reports no feature list is an older one: it is asked as before.
  bool _serverSteers(WidgetRef ref) =>
      ref.watch(
        serverHealthProvider.select(
          (h) => h?.supports(ServerCapability.queueSteer) ?? true,
        ),
      );

  bool _steeringAvailable(SessionDto? summary) =>
      (summary?.steeringAvailable ?? false) && _serverSteers(ref);

  Widget _serverQueue(
    List<QueuedInput> items,
    List<QueuedSessionMessage> local, {
    required bool canSteerNow,
    required bool steeringAvailable,
    required String steerUnsupportedHint,
    required QueueStalled? stalled,
  }) {
    final total = items.length + local.length;
    // An emptied dock starts collapsed again the next time it fills.
    if (total == 0) {
      _queueExpanded = false;
      return const SizedBox.shrink();
    }
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    // Editing a row or a row that needs repair keeps the list in view.
    final expanded =
        total == 1 ||
        _queueExpanded ||
        _editingQueueItem != null ||
        local.any(
          (message) => message.status == SessionMessageQueueStatus.failed,
        );
    // The desktop reports why it stopped with input queued. While it is still
    // retrying the queue may recover by itself; afterwards it needs a repair.
    final stallNotice = stalled == null
        ? null
        : stalled.retrying
        ? s.queueStalledRetrying(stalled.attempts ?? 0, stalled.error)
        : s.queueStalledStopped(stalled.error);
    final now = DateTime.now().millisecondsSinceEpoch;
    final longestWait = _longestWait(items, now);
    String waitMark(Duration wait) => wait < queuedNoticeAfter
        ? ''
        : ' · ${s.queuedWaitCompact(_compactWait(wait))}';
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: GlassSurface(
        key: const ValueKey('session-queue-dock'),
        radius: 20,
        floating: true,
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            if (stallNotice != null)
              _dockNotice(
                stalled!.retrying
                    ? Icons.hourglass_top_rounded
                    : Icons.error_outline_rounded,
                stallNotice,
                color: stalled.retrying ? null : colors.error,
              ),
            if (total > 1)
              _WaitingTicker(
                active:
                    longestWait >=
                    queuedNoticeAfter - const Duration(milliseconds: _tickMs),
                builder: (context, now) => Semantics(
                  button: true,
                  expanded: expanded,
                  child: InkWell(
                    key: const ValueKey('session-queue-header'),
                    onTap: () => setState(() => _queueExpanded = !expanded),
                    child: ConstrainedBox(
                      constraints: const BoxConstraints(minHeight: 40),
                      child: Padding(
                        padding: const EdgeInsets.fromLTRB(12, 2, 6, 2),
                        // One line while it fits. Large text or a narrow
                        // screen moves "insert all" under the count rather
                        // than squeezing the count out of the header.
                        child: OverflowBar(
                          alignment: MainAxisAlignment.spaceBetween,
                          overflowAlignment: OverflowBarAlignment.end,
                          spacing: 8,
                          children: [
                            Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                DshVectorIcon(
                                  DshGlyph.queueOutline,
                                  color: colors.onSurfaceVariant,
                                ),
                                const SizedBox(width: 10),
                                Text(
                                  '${s.queuedCount(total)}${waitMark(_longestWait(items, now))}',
                                  maxLines: 1,
                                  style: TextStyle(
                                    fontSize: 13,
                                    color: colors.onSurfaceVariant,
                                  ),
                                ),
                              ],
                            ),
                            Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                if (canSteerNow && items.isNotEmpty)
                                  TextButton(
                                    key: const ValueKey(
                                      'session-queue-steer-all',
                                    ),
                                    onPressed: _pendingQueueActions.isNotEmpty
                                        ? null
                                        : () => _steerAll(items),
                                    style: TextButton.styleFrom(
                                      minimumSize: const Size(0, 36),
                                      padding: const EdgeInsets.symmetric(
                                        horizontal: 8,
                                      ),
                                      tapTargetSize:
                                          MaterialTapTargetSize.shrinkWrap,
                                    ),
                                    child: Text(s.steerAllQueued),
                                  ),
                                const SizedBox(width: 2),
                                DshVectorIcon(
                                  expanded
                                      ? DshGlyph.chevronDown
                                      : DshGlyph.chevronUp,
                                  size: 14,
                                  strokeWidth: 1.35,
                                  color: colors.onSurfaceVariant,
                                ),
                                const SizedBox(width: 8),
                              ],
                            ),
                          ],
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            if (expanded)
              ConstrainedBox(
                constraints: BoxConstraints(
                  maxHeight: min(168, MediaQuery.sizeOf(context).height * .24),
                ),
                child: ListView(
                  shrinkWrap: true,
                  padding: EdgeInsets.zero,
                  children: [
                    for (final item in items)
                      _serverQueueRow(
                        item,
                        canSteerNow: canSteerNow,
                        steeringAvailable: steeringAvailable,
                        steerUnsupportedHint: steerUnsupportedHint,
                        showLead: total == 1,
                      ),
                    for (final message in local)
                      _localQueueRow(message, showLead: total == 1),
                  ],
                ),
              ),
          ],
        ),
      ),
    );
  }

  /// A condition of the queue as one line above its rows: an icon and a small
  /// caption. Without a [color] both take the theme's own.
  Widget _dockNotice(IconData icon, String text, {Color? color}) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 8, 12, 2),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Icon(icon, size: 16, color: color),
          const SizedBox(width: 6),
          Expanded(
            child: Text(text, style: TextStyle(fontSize: 12, color: color)),
          ),
        ],
      ),
    );
  }

  static Duration _longestWait(List<QueuedInput> items, int now) => items
      .map((item) => _queuedFor(item, now))
      .fold(Duration.zero, (longest, wait) => wait > longest ? wait : longest);

  Widget _serverQueueRow(
    QueuedInput item, {
    required bool canSteerNow,
    required bool steeringAvailable,
    required String steerUnsupportedHint,
    required bool showLead,
  }) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final pending = _pendingQueueActions.contains(item.id);
    return _WaitingTicker(
      active:
          _queuedFor(item, DateTime.now().millisecondsSinceEpoch) >=
          queuedNoticeAfter - const Duration(milliseconds: _tickMs),
      builder: (context, now) {
        final wait = _queuedFor(item, now);
        return _QueueRow(
          lead: showLead
              ? DshVectorIcon(
                  DshGlyph.queueOutline,
                  color: colors.onSurfaceVariant,
                )
              : null,
          preview: Row(
            children: [
              Flexible(
                child: Text(
                  item.textPreview,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
              if (wait >= queuedNoticeAfter)
                Text(
                  ' · ${s.queuedWaitCompact(_compactWait(wait))}',
                  style: TextStyle(
                    fontSize: 12,
                    color: colors.onSurfaceVariant,
                  ),
                ),
            ],
          ),
          attachment: item.hasAttachments
              ? Icon(
                  Icons.attach_file,
                  size: 14,
                  color: colors.onSurfaceVariant,
                )
              : null,
          actions: [
            _GlyphButton(
              key: ValueKey('session-queue-edit-${item.id}'),
              glyph: DshGlyph.editOutline,
              tooltip: s.editQueuedMessage,
              onPressed: pending
                  ? null
                  : () {
                      final content = splitAttachmentMessage(item.text);
                      setState(() {
                        _editingQueueItem = item.id;
                        _editingQueueAttachments = content.attachments;
                      });
                      _notifyComposer();
                      _inputCtrl.text = content.text;
                      _inputFocus.requestFocus();
                    },
            ),
            _GlyphButton(
              key: ValueKey('session-queue-remove-${item.id}'),
              glyph: DshGlyph.trashOutline,
              tooltip: s.removeQueuedMessage,
              onPressed: pending
                  ? null
                  : () => _runQueueAction(item.id, 'remove'),
            ),
            // The rightmost target never leaves: a turn that just ended must
            // not slide "remove" under a thumb that meant "insert now". When
            // steering is unsupported, keep the button dimmed and explain why
            // on tap via a lightweight SnackBar instead of a persistent banner.
            _GlyphButton(
              key: ValueKey('session-queue-steer-${item.id}'),
              glyph: DshGlyph.sendUpOutline,
              strokeWidth: 1.35,
              tooltip: steeringAvailable
                  ? s.steerMessage
                  : steerUnsupportedHint,
              color: canSteerNow
                  ? colors.primary
                  : colors.onSurfaceVariant.withValues(alpha: 0.38),
              onPressed: pending
                  ? null
                  : canSteerNow
                  ? () => _runQueueAction(item.id, 'steer')
                  : !steeringAvailable
                  ? () {
                      ScaffoldMessenger.of(context)
                        ..hideCurrentSnackBar()
                        ..showSnackBar(
                          SnackBar(content: Text(steerUnsupportedHint)),
                        );
                    }
                  : null,
            ),
          ],
        );
      },
    );
  }

  Widget _localQueueRow(
    QueuedSessionMessage message, {
    required bool showLead,
  }) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final lead = showLead
        ? DshVectorIcon(DshGlyph.queueOutline, color: colors.onSurfaceVariant)
        : null;
    final preview = Text(
      message.text,
      maxLines: 1,
      overflow: TextOverflow.ellipsis,
    );
    // The desktop owns this message only once its queue row arrives.
    if (message.status == SessionMessageQueueStatus.submitting) {
      return _QueueRow(
        lead: lead,
        preview: preview,
        actions: const [
          SizedBox.square(
            dimension: 16,
            child: CircularProgressIndicator(strokeWidth: 2),
          ),
        ],
      );
    }
    Widget action(String label, VoidCallback onPressed) => TextButton(
      onPressed: onPressed,
      style: TextButton.styleFrom(
        minimumSize: const Size(0, 36),
        padding: const EdgeInsets.symmetric(horizontal: 6),
        tapTargetSize: MaterialTapTargetSize.shrinkWrap,
      ),
      child: Text(label),
    );
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _QueueRow(
          lead: Icon(
            Icons.error_outline_rounded,
            size: 16,
            color: colors.error,
          ),
          preview: preview,
        ),
        // Repairs wrap under the preview; in its row they would squeeze the
        // message out on a narrow screen with large text.
        Padding(
          padding: const EdgeInsets.only(left: 26, right: 5, bottom: 2),
          child: Wrap(
            spacing: 4,
            children: [
              action(
                s.retry,
                () => ref
                    .read(sessionMessageQueueProvider.notifier)
                    .retry(widget.sessionId, message.id),
              ),
              action(s.backfillToComposer, () {
                _inputCtrl.text = message.text;
                _inputFocus.requestFocus();
                _discardOutbound('m-local-${message.id}', message);
              }),
              action(
                s.delete,
                () => _discardOutbound('m-local-${message.id}', message),
              ),
            ],
          ),
        ),
      ],
    );
  }

  void _reconcileAttentionFromItems() {
    String? kind;
    for (final item in _items) {
      if (item.type == 'ask_user_question') {
        kind = item.payload['resolved'] == true ? null : 'ask';
      } else if (item.type == 'plan_proposed') {
        kind = item.payload['resolved'] == true ? null : 'plan';
      }
    }
    ref
        .read(sessionAttentionProvider.notifier)
        .reconcile(widget.sessionId, kind);
  }

  Future<void> _interrupt() async {
    if (_interrupting) return;
    final api = ref.read(apiClientProvider);
    if (api == null) return;
    _interrupting = true;
    _notifyComposer();
    try {
      await api.interruptSession(widget.sessionId);
    } catch (error) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Could not stop the agent: $error')),
        );
      }
    } finally {
      if (mounted) {
        _interrupting = false;
        _notifyComposer();
      }
    }
  }

  void _discardOutbound(String itemKey, QueuedSessionMessage message) {
    ref
        .read(sessionMessageQueueProvider.notifier)
        .remove(widget.sessionId, message.id);
    final index = _byKey[itemKey];
    if (index == null) return;
    setState(() {
      _items.removeAt(index);
      _reindexItems();
    });
  }

  Future<void> _toggleSpeech() async {
    if (_listening) {
      await _stopListening();
      return;
    }
    _dismissKeyboard();
    await _dictation.start(_inputCtrl.text);
  }

  Future<void> _stopListening() => _dictation.stop();

  Future<void> _toggleSpeechLanguage() async {
    unawaited(HapticFeedback.selectionClick());
    final next = await _dictation.switchLanguage(_inputCtrl.text);
    if (!mounted) return;
    unawaited(ref.read(appearanceProvider).update(speech: next));
    if (!_listening) {
      ScaffoldMessenger.of(context)
        ..clearSnackBars()
        ..showSnackBar(
          SnackBar(
            content: Text('Voice input: ${next.localeLabel}'),
            duration: const Duration(milliseconds: 1200),
          ),
        );
    }
  }

  Future<void> _openSpeechSettings() async {
    try {
      await appChannel.invokeMethod<bool>('openSettings');
    } on MissingPluginException {
      // Non-iOS platforms may not register kode/app openSettings.
    }
  }

  Future<void> _chooseModel(
    String backendKey,
    String currentModel,
    String? effort,
  ) async {
    if (_modelBusy) return;
    final api = ref.read(apiClientProvider);
    if (api == null) return;
    unawaited(ref.read(modelQuotasProvider.notifier).load(api));
    _modelBusy = true;
    _notifyComposer();
    try {
      final selected = await showModalBottomSheet<SessionModelSelection>(
        context: context,
        isScrollControlled: true,
        useSafeArea: true,
        showDragHandle: false,
        backgroundColor: Colors.transparent,
        builder: (_) => Consumer(
          builder: (context, ref, _) => Padding(
            padding: const EdgeInsets.fromLTRB(8, 0, 8, 8),
            child: GlassSurface(
              radius: 28,
              blur: true,
              floating: true,
              prominent: true,
              child: SessionModelSheet(
                backendKey: backendKey,
                currentModel: currentModel,
                currentReasoningEffort: effort,
                quota: ref.watch(activeQuotaProvider)?.forBackend(backendKey),
                load: () => api.listModels(backendKey),
              ),
            ),
          ),
        ),
      );
      if (!mounted ||
          selected == null ||
          !identical(api, ref.read(apiClientProvider))) {
        return;
      }
      await api.setModel(
        widget.sessionId,
        selected.model,
        reasoningEffort: selected.reasoningEffort,
      );
      if (!mounted || !identical(api, ref.read(apiClientProvider))) return;
      setState(() {
        _meta = {
          ..._meta,
          'model': selected.model,
          'reasoning_effort': selected.reasoningEffort,
        };
      });
      _notifyComposer();
      ref
          .read(sessionsProvider.notifier)
          .confirmModel(
            widget.sessionId,
            selected.model,
            selected.reasoningEffort,
          );
      // The next desktop event reconciles aliases and defaults. An immediate
      // list request can still return the pre-command snapshot.
    } catch (error) {
      if (mounted && identical(api, ref.read(apiClientProvider))) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text('Model switch failed: $error')));
      }
    } finally {
      if (mounted) {
        _modelBusy = false;
        _notifyComposer();
      }
    }
  }

  Future<void> _switchMode(String desired) async {
    if (_modeBusy) return;
    final api = ref.read(apiClientProvider);
    if (api == null) return;
    _modeBusy = true;
    _notifyComposer();
    try {
      final reached = await api.setMode(widget.sessionId, desired);
      if (mounted) {
        _mode = reached;
        _notifyComposer();
      }
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text('mode switch failed: $e')));
      }
    } finally {
      if (mounted) {
        _modeBusy = false;
        _notifyComposer();
      }
    }
  }

  Future<void> _renameSession(String currentTitle) async {
    final controller = TextEditingController(text: currentTitle);
    final title = await showDialog<String>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('Rename session'),
        content: TextField(
          controller: controller,
          autofocus: true,
          maxLength: 200,
          decoration: const InputDecoration(labelText: 'Session name'),
          onSubmitted: (value) => Navigator.of(context).pop(value),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(context).pop(),
            child: const Text('Cancel'),
          ),
          FilledButton(
            onPressed: () => Navigator.of(context).pop(controller.text),
            child: const Text('Save'),
          ),
        ],
      ),
    );
    controller.dispose();
    final normalized = title?.trim() ?? '';
    if (normalized.isEmpty || normalized == currentTitle || !mounted) return;
    try {
      await ref
          .read(sessionsProvider.notifier)
          .rename(widget.sessionId, normalized);
      if (!mounted) return;
      setState(() {
        _meta = {..._meta, 'title': normalized};
      });
    } catch (error) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text('Could not rename this session: $error')),
      );
    }
  }

  Future<void> _sessionActions(
    String title,
    String? cwd,
    SessionActivity activity,
  ) async {
    final s = AppStrings.of(context);
    final statusLabel = s.sessionStatusLabel(activity.key);
    final action = await showModalBottomSheet<String>(
      context: context,
      showDragHandle: true,
      builder: (ctx) => SafeArea(
        child: ListView(
          shrinkWrap: true,
          children: [
            ListTile(title: Text(title), subtitle: Text(statusLabel)),
            if (cwd != null && cwd.isNotEmpty)
              ListTile(
                title: Text(cwd),
                trailing: const Icon(Icons.copy),
                onTap: () => Navigator.pop(ctx, 'copy'),
              ),
            ListTile(
              title: const Text('Rename session'),
              onTap: () => Navigator.pop(ctx, 'rename'),
            ),
            ListTile(
              title: const Text('Refresh history'),
              onTap: () => Navigator.pop(ctx, 'refresh'),
            ),
            if (cwd != null && cwd.isNotEmpty)
              ListTile(
                title: const Text('New session in this folder'),
                onTap: () => Navigator.pop(ctx, 'new'),
              ),
            ListTile(
              title: const Text('Delete session'),
              onTap: () => Navigator.pop(ctx, 'delete'),
            ),
          ],
        ),
      ),
    );
    if (!mounted) return;
    switch (action) {
      case 'copy':
        await Clipboard.setData(ClipboardData(text: cwd!));
      case 'rename':
        await _renameSession(title);
      case 'refresh':
        await _loadHistory();
      case 'new':
        context.push(
          Uri(path: '/sessions/new', queryParameters: {'cwd': cwd!}).toString(),
        );
      case 'delete':
        final confirmed = await showDialog<bool>(
          context: context,
          builder: (ctx) => AlertDialog(
            title: const Text('Delete session?'),
            content: const Text(
              'This session will be stopped on the desktop. This cannot be undone.',
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(ctx, false),
                child: const Text('Cancel'),
              ),
              FilledButton(
                onPressed: () => Navigator.pop(ctx, true),
                child: const Text('Delete'),
              ),
            ],
          ),
        );
        if (confirmed != true || !mounted) return;
        try {
          await ref.read(sessionsProvider.notifier).delete(widget.sessionId);
          if (mounted) context.go('/sessions');
        } catch (e) {
          if (mounted) {
            ScaffoldMessenger.of(
              context,
            ).showSnackBar(SnackBar(content: Text('$e')));
          }
        }
    }
  }

  /// A child session opens as its own conversation, with its own pill.
  void _openChildSession(int id) {
    _dismissKeyboard();
    final sessions = ref.read(sessionsProvider.notifier);
    GoRouter.of(context)
        .push('/sessions/$id')
        .whenComplete(() => sessions.refresh(showLoading: false));
  }

  @override
  Widget build(BuildContext context) {
    ref.listen(steerFallbackProvider(widget.sessionId), (_, _) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(AppStrings.of(context).steerFallbackQueued)),
      );
    });
    final metaModel = _meta['model'] as String? ?? '';
    final metaTitle = _meta['title'] as String? ?? '';
    final related = ref
        .watch(
          sessionsProvider.select(
            (value) => ChatSessionSelection(
              value.valueOrNull ?? const [],
              widget.sessionId,
            ),
          ),
        )
        .sessions;
    final summary = related.where((s) => s.id == widget.sessionId).firstOrNull;
    final backendKey =
        summary?.backendKey ?? (_meta['backend_key'] as String?) ?? 'agent';
    // History can contain an older selection. A live summary also owns
    // explicit effort clears, even when the previous meta had a value.
    final model = summary?.model.isNotEmpty == true
        ? summary!.model
        : metaModel;
    final effort = summary == null
        ? _meta['reasoning_effort'] as String?
        : summary.reasoningEffort;
    final modelLabel = effort == null || effort.isEmpty
        ? model
        : '$model · ${ReasoningEffortOption.displayLabel(effort)}';
    final summaryTitle = summary?.title.trim() ?? '';
    final isPaSession = summary?.paMain == true;
    final paFallbackTitle = isPaSession
        ? ref.watch(paIdentityProvider.select((id) => id.name))
        : null;
    final displayTitle = metaTitle.isNotEmpty
        ? metaTitle
        : (summaryTitle.isNotEmpty
              ? summaryTitle
              : (paFallbackTitle ?? 'Untitled session'));
    final cwd = summary?.cwd?.trim();
    // One semantic state for the header, avatar, composer and list; the live WS
    // status only overrides the reported wire status.
    final activity = ref.watch(
      sessionActivityIndexProvider.select(
        (index) => index.of(widget.sessionId, liveStatus: _liveStatus),
      ),
    );
    final queuedMessages = ref.watch(
      sessionMessageQueueProvider.select(
        (queues) => queues[widget.sessionId] ?? const [],
      ),
    );
    // 当前 session 是否仍需用户操作(prompt 还没解除)
    final attentionKind = ref.watch(
      sessionAttentionProvider.select((m) => m[widget.sessionId]),
    );

    final disconnected = ref.watch(
      eventStreamProvider.select((value) => value.hasError),
    );
    final keyboardInset = MediaQuery.viewInsetsOf(context).bottom;
    final reduceMotion = MediaQuery.disableAnimationsOf(context);
    final running = activity == SessionActivity.busy;
    // Only the desktop knows whether the running Agent can take a message
    // mid-turn; every "insert now" target waits for it to say so. A sync
    // server that reports its features and leaves queue steering out cannot
    // carry the request either.
    final serverSteers = _serverSteers(ref);
    final canSteerNow = running && _steeringAvailable(summary);
    if (_cachedRevision != _transcriptRevision || _cachedRunning != running) {
      _cachedRevision = _transcriptRevision;
      _cachedRunning = running;
      _cachedIncomingTexts = [
        for (final item in _items)
          if (item.type == 'message' && item.payload['relay'] is Map)
            item.payload['text'] as String? ?? '',
      ];
      _cachedRelayAddresses = {
        for (final item in _items)
          if (item.payload['relay'] case final Map relay)
            if (relay['from_session'] case final String address) address,
        for (final item in _items)
          if (item.payload['relay_tool'] case final Map relay)
            if (relay['session_id'] case final String address) address,
      };
      _cachedEntries = buildTranscript([
        for (final item in _items)
          TurnInput(
            key: item.key,
            type: item.type,
            ts: item.ts,
            payload: item.payload,
            hidden:
                item.type == 'message' &&
                item.payload['role'] == 'assistant' &&
                isRelayEcho(
                  item.payload['text'] as String? ?? '',
                  _cachedIncomingTexts,
                ),
          ),
      ], running: running);
      final entryIndex = {
        for (final (i, entry) in _cachedEntries.indexed) entry.key: i,
      };
      _cachedFindChildIndex = (key) =>
          key is ValueKey<String> ? entryIndex[key.value] : null;
      _cachedHistorySubagents = subagentsFromEvents([
        for (final item in _items)
          if (item.type == 'tool_use') (item.type, item.ts, item.payload),
      ]);
    }
    // Only referenced collaborators' names can affect relay cards.
    final addresses = _cachedRelayAddresses;
    ref.watch(
      sessionsProvider.select(
        (value) => [
          for (final address in addresses)
            sessionNameFor(address, value.valueOrNull ?? const []),
        ].join('\u0000'),
      ),
    );
    final sessionList =
        ref.read(sessionsProvider).valueOrNull ?? const <SessionDto>[];
    final relay = _RelayContext(
      currentTitle: displayTitle,
      isPaSession: isPaSession,
      sessions: sessionList,
      incomingTexts: _cachedIncomingTexts,
    );
    final localQueue = summary?.runtimeBackendKey?.startsWith('dsh:') == true
        ? queuedMessages
              .where(
                (item) =>
                    item.status == SessionMessageQueueStatus.submitting ||
                    item.status == SessionMessageQueueStatus.failed,
              )
              .toList(growable: false)
        : const <QueuedSessionMessage>[];
    final serverOwnedOutbounds =
        queuedMessages
            .where((item) => item.serverItemId != null)
            .map((item) => item.id)
            .toSet()
          ..addAll(localQueue.map((item) => item.id));
    final entries = serverOwnedOutbounds.isEmpty
        ? _cachedEntries
        : [
            for (final entry in _cachedEntries)
              if (entry is! ItemEntry ||
                  entry.item.payload['optimistic'] != true ||
                  !serverOwnedOutbounds.contains(
                    entry.item.payload['outbound_id'],
                  ))
                entry,
          ];
    final visibleEntryIndex = serverOwnedOutbounds.isEmpty
        ? null
        : {for (final (index, entry) in entries.indexed) entry.key: index};

    final hasCustomBackdrop =
        summary?.backgroundImage != null || summary?.bannerImage != null;

    return GlassScaffold(
      resizeToAvoidBottomInset: false,
      suppressOrbs: hasCustomBackdrop,
      background: SessionBackgroundLayer(session: summary),
      body: AnimatedPadding(
        padding: EdgeInsets.only(bottom: keyboardInset),
        duration: reduceMotion
            ? Duration.zero
            : const Duration(milliseconds: 180),
        curve: Curves.easeOutCubic,
        child: SessionGlassLayout(
          onComposerResize: () {
            final pinned =
                _scrollCtrl.hasClients &&
                _scrollCtrl.position.extentAfter <= _bottomThreshold;
            if (pinned) {
              WidgetsBinding.instance.addPostFrameCallback((_) {
                if (mounted) _scrollToBottom(animate: false);
              });
            }
          },
          header: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Row(
                children: [
                  GlassSurface(
                    radius: 22,
                    blur: false,
                    floating: true,
                    subtle: true,
                    child: IconButton(
                      constraints: const BoxConstraints.tightFor(
                        width: 40,
                        height: 40,
                      ),
                      padding: EdgeInsets.zero,
                      tooltip: MaterialLocalizations.of(
                        context,
                      ).backButtonTooltip,
                      onPressed: () => Navigator.of(context).maybePop(),
                      icon: const Icon(
                        Icons.arrow_back_ios_new_rounded,
                        size: 18,
                      ),
                    ),
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: InkWell(
                      borderRadius: BorderRadius.circular(12),
                      onTap: () => _sessionActions(displayTitle, cwd, activity),
                      child: _SessionHeaderTitle(
                        session: summary,
                        backendKey: backendKey,
                        title: displayTitle,
                        activity: activity,
                        cwd: cwd,
                        modelLabel: modelLabel,
                      ),
                    ),
                  ),
                  if (summary?.botKind == 'main') ...[
                    const SizedBox(width: 8),
                    GlassSurface(
                      radius: 22,
                      blur: false,
                      floating: true,
                      subtle: true,
                      child: IconButton(
                        constraints: const BoxConstraints.tightFor(
                          width: 40,
                          height: 40,
                        ),
                        padding: EdgeInsets.zero,
                        tooltip: AppStrings.of(context).taskBoard,
                        onPressed: () => showBotTaskBoard(
                          context,
                          botId: summary?.botId,
                          botName: summary?.botName,
                        ),
                        icon: const Icon(
                          Icons.checklist_rtl_outlined,
                          size: 19,
                        ),
                      ),
                    ),
                  ],
                  const SizedBox(width: 8),
                  GlassSurface(
                    radius: 22,
                    blur: false,
                    floating: true,
                    subtle: true,
                    child: IconButton(
                      constraints: const BoxConstraints.tightFor(
                        width: 40,
                        height: 40,
                      ),
                      padding: EdgeInsets.zero,
                      tooltip: summary?.botKind == 'main'
                          ? AppStrings.of(context).currentSessionSettings
                          : 'Session info and actions',
                      onPressed: () =>
                          _sessionActions(displayTitle, cwd, activity),
                      icon: const Icon(Icons.tune_rounded, size: 19),
                    ),
                  ),
                ],
              ),
              if (disconnected)
                const Padding(
                  padding: EdgeInsets.all(4),
                  child: Text("Reconnecting to desktop…"),
                ),
              if (attentionKind != null)
                _AttentionBanner(
                  kind: attentionKind,
                  onTap: _jumpToLatestMessage,
                ),
            ],
          ),
          aboveComposer: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              SessionSubagentsBar(
                items: subagentItemsFor(
                  summary,
                  widget.sessionId,
                  related,
                  fromHistory: _cachedHistorySubagents,
                ),
                onOpenSession: _openChildSession,
              ),
              _serverQueue(
                summary?.queuedInputs ?? const [],
                localQueue,
                canSteerNow: canSteerNow,
                steeringAvailable: _steeringAvailable(summary),
                // The reason is named where it lies: the Agent, or the server.
                steerUnsupportedHint: serverSteers
                    ? AppStrings.of(context).steerUnsupportedHint
                    : AppStrings.of(context).steerUnsupportedServer,
                stalled: summary?.queueStalled,
              ),
            ],
          ),
          composer: _isolatedComposer,
          jumpToLatest: _showScrollToBottom
              ? GlassSurface(
                  radius: 28,
                  blur: false,
                  floating: true,
                  child: _newMessages
                      ? TextButton.icon(
                          onPressed: _jumpToLatestMessage,
                          icon: const Icon(Icons.arrow_downward),
                          label: const Text("New messages"),
                        )
                      : _ScrollToBottomButton(onPressed: _jumpToLatestMessage),
                )
              : null,
          transcriptBuilder: (padding) => !_historyLoaded && _items.isEmpty
              ? const Center(child: CircularProgressIndicator())
              : _historyError != null && _items.isEmpty
              ? Center(
                  child: Padding(
                    padding: const EdgeInsets.all(24),
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        const Text(
                          'Could not load session history.',
                          style: TextStyle(color: KillLaColors.textMuted),
                        ),
                        const SizedBox(height: 8),
                        Text(
                          _historyError!,
                          textAlign: TextAlign.center,
                          style: const TextStyle(
                            color: KillLaColors.textMuted,
                            fontSize: 12,
                          ),
                        ),
                        const SizedBox(height: 12),
                        OutlinedButton(
                          onPressed: () => _loadHistory(followLatest: true),
                          child: const Text('Retry'),
                        ),
                      ],
                    ),
                  ),
                )
              : _items.isEmpty
              ? const Center(
                  child: Text(
                    'No messages yet — type below to send to the session.',
                    style: TextStyle(color: KillLaColors.textMuted),
                  ),
                )
              : NotificationListener<ScrollStartNotification>(
                  onNotification: (notification) {
                    if (notification.dragDetails != null) {
                      _scrollRequestGeneration++;
                    }
                    return false;
                  },
                  child: RefreshIndicator(
                    onRefresh: _handlePullToRefresh,
                    edgeOffset: padding.top,
                    child: ListView.builder(
                      physics: const AlwaysScrollableScrollPhysics(),
                      key: const ValueKey('session-transcript'),
                      controller: _scrollCtrl,
                      keyboardDismissBehavior:
                          ScrollViewKeyboardDismissBehavior.onDrag,
                      padding: padding,
                      itemCount: entries.length,
                      // History/live events can insert before an active answer,
                      // and discarding an outbound message shifts later rows.
                      findChildIndexCallback: visibleEntryIndex == null
                          ? _cachedFindChildIndex
                          : (key) => key is ValueKey<String>
                                ? visibleEntryIndex[key.value]
                                : null,
                      itemBuilder: (_, i) {
                        return KeyedSubtree(
                          key: ValueKey(entries[i].key),
                          child: _buildEntry(
                            entries[i],
                            backendKey: backendKey,
                            outboundMessages: queuedMessages,
                            relay: relay,
                            queueStalled: summary?.queueStalled,
                          ),
                        );
                      },
                    ),
                  ),
                ),
        ),
      ),
    );
  }

  void _toggle(String key) => setState(() {
    if (!_expanded.remove(key)) _expanded.add(key);
  });

  Widget _buildEntry(
    TranscriptEntry entry, {
    required String backendKey,
    required List<QueuedSessionMessage> outboundMessages,
    required _RelayContext relay,
    QueueStalled? queueStalled,
  }) {
    switch (entry) {
      case ItemEntry():
        return _buildItem(
          _items[entry.index],
          backendKey: backendKey,
          outboundMessages: outboundMessages,
          relay: relay,
          turnDurationMs: entry.turnDurationMs,
          queueStalled: queueStalled,
        );
      case ToolGroupEntry():
        return ToolGroupRow(
          group: entry,
          open: _expanded.contains(entry.key),
          onToggle: () => _toggle(entry.key),
        );
      case TurnFoldEntry():
        final open = _expanded.contains(entry.key);
        return TurnFoldRow(
          fold: entry,
          open: open,
          onToggle: () => _toggle(entry.key),
          children: open
              ? [
                  for (final child in entry.children)
                    KeyedSubtree(
                      key: ValueKey(child.key),
                      child: _buildEntry(
                        child,
                        backendKey: backendKey,
                        outboundMessages: outboundMessages,
                        relay: relay,
                      ),
                    ),
                ]
              : const [],
        );
      case RunningEntry():
        return RunningRow(startTs: entry.startTs);
    }
  }

  Future<void> _openMessageLink(String raw) async {
    final id = widget.sessionId;
    try {
      final link = MessageLink.parse(raw);
      if (link is WebsiteLink) {
        try {
          if (await launchUrl(link.uri, mode: LaunchMode.externalApplication)) {
            return;
          }
        } catch (_) {
          // Platform launch failures use the same message as a missing handler.
        }
        throw const FormatException(
          'Could not open the website in your browser.',
        );
      }
      final file = link as WorkspaceFileLink;
      await _openWorkspaceFile(
        id,
        path: file.path,
        name: file.name,
        lines: file.lines,
        isDirectoryHint: file.isDirectoryHint,
      );
    } catch (e) {
      if (mounted) {
        showRemoteFileOpenError(context, e);
      }
    }
  }

  Future<void> _openWorkspaceFile(
    int id, {
    required String path,
    required String name,
    PreviewLines? lines,
    bool isDirectoryHint = false,
  }) async {
    final api = ref.read(apiClientProvider);
    if (api == null) {
      throw const FormatException(
        'Connect to the desktop to preview this file.',
      );
    }
    final factories = ref.read(videoPreviewFactoriesProvider);
    await openSessionRemoteFile(
      context,
      api: api,
      cache: ref.read(sessionArtifactCacheProvider),
      sessionId: id,
      path: path,
      name: name,
      lines: lines,
      isDirectoryHint: isDirectoryHint,
      isStillActive: () =>
          mounted &&
          widget.sessionId == id &&
          identical(ref.read(apiClientProvider), api),
      networkControllerFactory: factories?.network,
      fileControllerFactory: factories?.file,
    );
  }

  Widget _buildItem(
    _Item item, {
    int? turnDurationMs,
    required String backendKey,
    required List<QueuedSessionMessage> outboundMessages,
    required _RelayContext relay,
    QueueStalled? queueStalled,
  }) {
    switch (item.type) {
      case 'message':
        final role = item.payload['role'] as String? ?? '?';
        final text = item.payload['text'] as String? ?? '';
        final incoming = item.payload['relay'];
        final report = incoming is Map ? null : reportOf(item.payload);
        if (report != null) {
          return ReportMessageCard(
            report: report,
            timestamp: (item.payload['timestamp_ms'] as num?)?.toInt(),
          );
        }
        if (role == 'user' && incoming is Map) {
          return RelayMessageCard(
            relay: Map<String, dynamic>.from(incoming),
            currentTitle: relay.currentTitle,
            isPaSession: relay.isPaSession,
            sessions: relay.sessions,
            timestamp: (item.payload['timestamp_ms'] as num?)?.toInt(),
          );
        }
        if (role == 'assistant' && isRelayEcho(text, relay.incomingTexts)) {
          return const SizedBox.shrink();
        }
        final messageId = item.payload['id'] as String?;
        final outboundId = item.payload['outbound_id'] as String?;
        final outbound = role == 'user'
            ? outboundMessages.where((entry) {
                if (outboundId != null) return entry.id == outboundId;
                if (messageId != null && entry.semanticMessageId == messageId) {
                  return true;
                }
                return entry.status == SessionMessageQueueStatus.processed &&
                    entry.text.trim() == text.trim();
              }).firstOrNull
            : null;
        return _MessageBubble(
          sessionId: widget.sessionId,
          openFile: _openMessageLink,
          role: role,
          text: text,
          markdownCache: _markdownCache,
          images: SessionImageRef.listFrom(item.payload['images']),
          backendKey: backendKey,
          turnDurationMs: turnDurationMs,
          timestamp: (item.payload['timestamp_ms'] as num?)?.toInt(),
          deliveryStatus: outbound?.status,
          queueStalled: queueStalled,
          onRetry: outbound?.status == SessionMessageQueueStatus.failed
              ? () => ref
                    .read(sessionMessageQueueProvider.notifier)
                    .retry(widget.sessionId, outbound!.id)
              : null,
          onDiscard: outbound?.status == SessionMessageQueueStatus.failed
              ? () => _discardOutbound(item.key, outbound!)
              : null,
        );
      case 'tool_use':
        if (item.payload['relay_tool'] is Map) {
          return SessionToolCard(
            payload: item.payload,
            currentTitle: relay.currentTitle,
            isPaSession: relay.isPaSession,
            sessions: relay.sessions,
          );
        }
        return ToolStepRow(payload: item.payload);
      case 'ask_user_question':
        if (item.payload['source'] == 'acp_form' ||
            item.payload['source'] == 'acp_questions') {
          return AcpFormCard(
            sessionId: widget.sessionId,
            payload: item.payload,
          );
        }
        final group = _askGroupFor(item);
        // Only the first event renders the grouped card; later members remain
        // in the event list for history/dedup but do not duplicate the UI.
        if (group.first.key != item.key) return const SizedBox.shrink();
        return _AskQuestionsCard(
          key: ValueKey(
            'question-card-${item.payload['request_id'] ?? item.payload['question_id']}',
          ),
          sessionId: widget.sessionId,
          payloads: group.map((entry) => entry.payload).toList(),
        );
      case 'plan_proposed':
        return _PlanCard(sessionId: widget.sessionId, payload: item.payload);
      case 'task_create':
      case 'task_update':
        return TaskStepRow(payload: item.payload);
      case 'system':
        return Container(
          margin: const EdgeInsets.symmetric(vertical: 8),
          alignment: Alignment.center,
          child: Text(
            item.payload['text'] as String? ?? '',
            style: const TextStyle(
              color: KillLaColors.textMuted,
              fontSize: 12,
              fontFamily: 'Menlo',
            ),
          ),
        );
    }
    return const SizedBox.shrink();
  }

  List<_Item> _askGroupFor(_Item item) {
    final id = item.payload['question_id'] as String? ?? item.key;
    final base = askQuestionGroupId(id);
    return _items.where((candidate) {
      if (candidate.type != 'ask_user_question') return false;
      final candidateId =
          candidate.payload['question_id'] as String? ?? candidate.key;
      return askQuestionGroupId(candidateId) == base;
    }).toList();
  }

  Future<void> _pickAttachments() async {
    final remaining = _attachments.remaining;
    if (remaining <= 0) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text('Up to $maxAttachmentsPerMessage files per message.'),
        ),
      );
      return;
    }
    _composerMenuOpen = true;
    List<({String path, String name})> picked;
    try {
      picked = await pickComposerAttachments(context, limit: remaining);
    } catch (error) {
      picked = const [];
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Could not open the picker: $error')),
        );
      }
    } finally {
      _composerMenuOpen = false;
    }
    if (picked.isEmpty) return;
    final skipped = await _attachments.addAll(picked);
    if (skipped != null && mounted) {
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(skipped)));
    }
  }

  void _openComposerMenu() {
    _composerMenuOpen = true;
  }

  void _closeComposerMenu() {
    _composerMenuOpen = false;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _inputFocus.requestFocus();
    });
  }
}

/// What a finished queue action means for a walk over the queue.
enum _QueueOutcome { applied, consumed, failed }

/// One message in the queue dock: an optional lead, a one-line preview and the
/// row's fixed-width actions on the right.
class _QueueRow extends StatelessWidget {
  const _QueueRow({
    required this.preview,
    this.actions = const [],
    this.lead,
    this.attachment,
  });

  final Widget? lead;
  final Widget preview;
  final Widget? attachment;
  final List<Widget> actions;

  @override
  Widget build(BuildContext context) {
    return ConstrainedBox(
      constraints: const BoxConstraints(minHeight: 36),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(12, 2, 5, 2),
        child: Row(
          children: [
            ?lead,
            if (lead != null) const SizedBox(width: 10),
            Expanded(child: preview),
            ?attachment,
            const SizedBox(width: 4),
            ...actions,
          ],
        ),
      ),
    );
  }
}

/// A square icon action whose size does not depend on whether it is enabled.
/// A disabled action keeps its place and dims, so the targets around it never
/// slide under a thumb between frames.
class _GlyphButton extends StatelessWidget {
  const _GlyphButton({
    super.key,
    required this.glyph,
    required this.tooltip,
    required this.onPressed,
    this.color,
    this.strokeWidth = 1.25,
    this.iconSize = 16,
    this.boxSize = 36,
  });

  final DshGlyph glyph;
  final String tooltip;
  final VoidCallback? onPressed;

  /// Line color while enabled; a disabled action uses the muted text color.
  final Color? color;
  final double strokeWidth;
  final double iconSize;
  final double boxSize;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final enabled = onPressed != null;
    return Semantics(
      button: true,
      enabled: enabled,
      label: tooltip,
      onTap: onPressed,
      excludeSemantics: true,
      child: Tooltip(
        message: tooltip,
        child: SizedBox(
          width: boxSize,
          height: boxSize,
          child: Opacity(
            opacity: enabled ? 1 : .38,
            child: InkResponse(
              onTap: onPressed,
              radius: boxSize / 2,
              child: Center(
                child: DshVectorIcon(
                  glyph,
                  size: iconSize,
                  strokeWidth: strokeWidth,
                  color: enabled
                      ? (color ?? colors.onSurfaceVariant)
                      : colors.onSurfaceVariant,
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class SessionComposerIconButton extends StatelessWidget {
  final IconData icon;
  final String label;
  final String? hint;
  final String badge;
  final bool active;
  final VoidCallback onPressed;
  final VoidCallback? onLongPress;

  const SessionComposerIconButton({
    super.key,
    required this.icon,
    required this.label,
    this.hint,
    this.badge = '',
    this.active = false,
    required this.onPressed,
    this.onLongPress,
  });

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Semantics(
      button: true,
      label: label,
      hint: hint,
      child: SizedBox(
        width: 44,
        height: 46,
        child: Stack(
          alignment: Alignment.center,
          clipBehavior: Clip.none,
          children: [
            if (active)
              Positioned.fill(
                child: VoicePulse(color: colors.error, ring: true),
              ),
            Positioned.fill(
              child: Material(
                color: active ? colors.errorContainer : Colors.transparent,
                shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(13),
                  side: BorderSide(
                    color: active ? colors.error : Colors.transparent,
                  ),
                ),
                clipBehavior: Clip.antiAlias,
                child: InkWell(
                  onTap: onPressed,
                  onLongPress: onLongPress,
                  child: Stack(
                    alignment: Alignment.center,
                    children: [
                      Icon(
                        icon,
                        size: 22,
                        color: active
                            ? colors.onErrorContainer
                            : colors.onSurfaceVariant,
                      ),
                      if (badge.isNotEmpty)
                        Positioned(
                          right: 4,
                          bottom: 3,
                          child: Text(
                            badge,
                            style: TextStyle(
                              color: active
                                  ? colors.onErrorContainer
                                  : colors.primary,
                              fontSize: 8,
                              fontWeight: FontWeight.w900,
                              letterSpacing: -0.2,
                            ),
                          ),
                        ),
                    ],
                  ),
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _VoiceInputRail extends StatelessWidget {
  final bool listening;
  final String? error;
  final bool permissionDenied;
  final double soundLevel;
  final String languageLabel;
  final String nextLanguageLabel;
  final VoidCallback onSwitchLanguage;
  final VoidCallback onOpenSettings;
  final VoidCallback onDismissError;

  const _VoiceInputRail({
    required this.listening,
    required this.error,
    required this.permissionDenied,
    required this.soundLevel,
    required this.languageLabel,
    required this.nextLanguageLabel,
    required this.onSwitchLanguage,
    required this.onOpenSettings,
    required this.onDismissError,
  });

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final hasError = error != null;
    final accent = hasError ? colors.error : colors.primary;
    return AnimatedContainer(
      duration: const Duration(milliseconds: 160),
      key: const ValueKey('session-voice-rail'),
      margin: const EdgeInsets.only(bottom: 7),
      padding: const EdgeInsets.fromLTRB(10, 6, 6, 6),
      decoration: BoxDecoration(
        color: accent.withValues(alpha: 0.09),
        borderRadius: BorderRadius.circular(11),
        border: Border.all(color: accent.withValues(alpha: 0.28)),
      ),
      child: Row(
        children: [
          if (hasError)
            Icon(Icons.mic_off_outlined, size: 18, color: accent)
          else ...[
            VoicePulse(color: accent),
            const SizedBox(width: 6),
            VoiceActivityMeter(level: soundLevel, color: accent),
            const SizedBox(width: 6),
            const VoiceElapsedTime(),
          ],
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              error ?? 'Listening in $languageLabel',
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                color: hasError ? colors.onSurface : colors.primary,
                fontSize: 12,
                fontWeight: FontWeight.w700,
              ),
            ),
          ),
          if (!hasError && listening)
            Padding(
              padding: const EdgeInsets.only(left: 6, right: 2),
              child: Material(
                color: accent.withValues(alpha: 0.14),
                borderRadius: BorderRadius.circular(8),
                clipBehavior: Clip.antiAlias,
                child: InkWell(
                  key: const ValueKey('voice-rail-language-toggle'),
                  onTap: onSwitchLanguage,
                  child: Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 8,
                      vertical: 4,
                    ),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Icon(Icons.translate_rounded, size: 13, color: accent),
                        const SizedBox(width: 4),
                        Text(
                          nextLanguageLabel,
                          style: TextStyle(
                            color: accent,
                            fontSize: 11,
                            fontWeight: FontWeight.w800,
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
              ),
            ),
          if (hasError && permissionDenied)
            TextButton(
              key: const ValueKey('voice-rail-open-settings'),
              onPressed: onOpenSettings,
              style: TextButton.styleFrom(
                visualDensity: VisualDensity.compact,
                minimumSize: const Size(0, 30),
                padding: const EdgeInsets.symmetric(horizontal: 8),
              ),
              child: const Text('Settings'),
            ),
          if (hasError)
            IconButton(
              onPressed: onDismissError,
              tooltip: 'Dismiss',
              visualDensity: VisualDensity.compact,
              icon: const Icon(Icons.close_rounded, size: 18),
            ),
        ],
      ),
    );
  }
}

class _SessionHeaderTitle extends StatelessWidget {
  final SessionDto? session;
  final String backendKey;
  final String title;
  final SessionActivity activity;
  final String? cwd;
  final String? modelLabel;

  const _SessionHeaderTitle({
    this.session,
    required this.backendKey,
    required this.title,
    required this.activity,
    required this.cwd,
    this.modelLabel,
  });

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final botLabel = session?.botName?.trim();
    final botTagline = session?.botTagline?.trim();
    final isBotMain =
        botLabel != null && botLabel.isNotEmpty && session?.botKind == 'main';
    final headerTitle = isBotMain ? botLabel : title;
    final metaSubtitle = [
      backendIdentity(backendKey).label,
      if (modelLabel != null && modelLabel!.trim().isNotEmpty)
        modelLabel!.trim(),
    ].join(' · ');
    final subtitle = (botTagline != null && botTagline.isNotEmpty)
        ? botTagline
        : (metaSubtitle.isNotEmpty ? metaSubtitle : cwd);
    return Row(
      children: [
        SessionStatusAvatar(
          session: session,
          backendKey: backendKey,
          activity: activity,
          size: 30,
        ),
        const SizedBox(width: 7),
        Expanded(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              SessionIntentTitle(
                headerTitle,
                intent: session?.title == title ? session?.intent : null,
                partnerMain: isBotMain,
                showBadge: MediaQuery.sizeOf(context).width >= 340,
                style: TextStyle(
                  color: colors.onSurface,
                  fontSize: 15.5,
                  fontWeight: FontWeight.w700,
                  letterSpacing: -0.2,
                ),
              ),
              if (subtitle != null && subtitle.isNotEmpty) ...[
                const SizedBox(height: 2),
                Tooltip(
                  message: cwd ?? subtitle,
                  child: Text(
                    subtitle,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      color: colors.onSurfaceVariant,
                      fontSize: 11.5,
                      fontWeight: FontWeight.w500,
                    ),
                  ),
                ),
              ],
            ],
          ),
        ),
      ],
    );
  }
}

class _ScrollToBottomButton extends StatelessWidget {
  const _ScrollToBottomButton({required this.onPressed});

  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Material(
      type: MaterialType.transparency,
      shape: const CircleBorder(),
      child: IconButton(
        key: const ValueKey('scroll-to-bottom'),
        tooltip: 'Jump to latest message',
        onPressed: onPressed,
        icon: const Icon(Icons.keyboard_arrow_down_rounded),
        color: colors.onSurface,
        iconSize: 26,
        constraints: const BoxConstraints.tightFor(width: 44, height: 44),
      ),
    );
  }
}

/// How long the desktop may hold an accepted message before its label shows
/// the wait. A busy Agent can legitimately keep input queued for longer.
const queuedNoticeAfter = Duration(minutes: 2);

String _compactWait(Duration wait) {
  final minutes = wait.inMinutes;
  return minutes < 60 ? '${minutes}m' : '${minutes ~/ 60}h ${minutes % 60}m';
}

/// Label under an outbound user bubble. `queued` and `sent` are different
/// states: a queued message has not reached the Agent yet, a sent one has.
/// [waiting] is how long the desktop has held the message without the
/// transcript showing it; [stalled] is the desktop's own report of a queue it
/// could not start.
({IconData icon, String label, bool alert})? deliveryLabel(
  SessionMessageQueueStatus? status, {
  required Duration waiting,
  QueueStalled? stalled,
}) {
  final overdue = waiting < queuedNoticeAfter
      ? ''
      : ' ${_compactWait(waiting)}';
  final stalledQueue =
      stalled != null && status == SessionMessageQueueStatus.queued;
  return switch (status) {
    null => null,
    SessionMessageQueueStatus.submitting => (
      icon: Icons.schedule_rounded,
      label: 'Sending$overdue',
      alert: false,
    ),
    SessionMessageQueueStatus.queued when stalledQueue && !stalled.retrying => (
      icon: Icons.error_outline_rounded,
      label: 'Queued · stalled$overdue',
      alert: true,
    ),
    SessionMessageQueueStatus.queued => (
      icon: Icons.schedule_rounded,
      label: stalledQueue ? 'Queued · retrying$overdue' : 'Queued$overdue',
      alert: false,
    ),
    SessionMessageQueueStatus.sent => (
      icon: Icons.done_rounded,
      label: 'Sent$overdue',
      alert: false,
    ),
    SessionMessageQueueStatus.processed => (
      icon: Icons.done_all_rounded,
      label: 'Processed',
      alert: false,
    ),
    SessionMessageQueueStatus.failed => (
      icon: Icons.error_outline_rounded,
      label: 'Not sent',
      alert: true,
    ),
  };
}

/// dsh-style message rows: the user's text in a soft right-aligned bubble,
/// the agent's reply as full-width markdown with a quiet tail (time, turn
/// duration, copy). No avatars or role labels.
class _MessageBubble extends StatelessWidget {
  final int sessionId;
  final ValueChanged<String>? openFile;
  final MessageMarkdownCache markdownCache;
  final String role;
  final String text;
  final List<SessionImageRef> images;
  final String backendKey;
  final int? timestamp;
  final int? turnDurationMs;
  final SessionMessageQueueStatus? deliveryStatus;
  final QueueStalled? queueStalled;
  final VoidCallback? onRetry;
  final VoidCallback? onDiscard;

  const _MessageBubble({
    required this.sessionId,
    this.openFile,
    required this.markdownCache,
    required this.role,
    required this.text,
    this.images = const [],
    required this.backendKey,
    required this.timestamp,
    this.turnDurationMs,
    this.deliveryStatus,
    this.queueStalled,
    this.onRetry,
    this.onDiscard,
  });

  String _time(BuildContext context) => timestamp == null || timestamp! <= 0
      ? ''
      : MaterialLocalizations.of(context).formatTimeOfDay(
          TimeOfDay.fromDateTime(
            DateTime.fromMillisecondsSinceEpoch(timestamp!),
          ),
          alwaysUse24HourFormat: MediaQuery.alwaysUse24HourFormatOf(context),
        );

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    if (role == 'user') return _user(context, colors);
    if (role == 'system') {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: 8),
        child: Center(
          child: Text(
            text,
            textAlign: TextAlign.center,
            style: TextStyle(color: colors.onSurfaceVariant, fontSize: 12),
          ),
        ),
      );
    }
    final identity = backendIdentity(backendKey);
    final muted = TextStyle(color: colors.onSurfaceVariant, fontSize: 12);
    final time = _time(context);
    final tail = [
      if (time.isNotEmpty) time,
      if (turnDurationMs != null)
        'Completed in ${formatDuration(turnDurationMs!)}',
    ].join(' · ');
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 8),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Padding(
            padding: const EdgeInsets.only(bottom: 6),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Icon(
                  Icons.auto_awesome_rounded,
                  size: 14,
                  color: colors.primary,
                ),
                const SizedBox(width: 6),
                Text(
                  identity.label,
                  style: TextStyle(
                    fontSize: 12.5,
                    fontWeight: FontWeight.w600,
                    color: colors.onSurfaceVariant,
                  ),
                ),
              ],
            ),
          ),
          // MarkdownBody(不是 Markdown):后者自带滚动容器,在 ListView 里会冲突。
          if (text.isNotEmpty)
            _CachedMarkdownBody(
              data: markdownCache.normalize(text),
              sessionId: sessionId,
              accent: identity.accent,
              onOpenFile: openFile,
              copyText: text,
            ),
          if (images.isNotEmpty)
            Padding(
              padding: EdgeInsets.only(top: text.isEmpty ? 0 : 8),
              child: SessionImages(images: images),
            ),
          Row(
            children: [
              if (tail.isNotEmpty) Text(tail, style: muted),
              if (text.isNotEmpty)
                CopyFeedbackButton(text: text, tooltip: 'Copy reply'),
            ],
          ),
        ],
      ),
    );
  }

  Widget _user(BuildContext context, ColorScheme colors) {
    final message = splitAttachmentMessage(text);
    final failed = deliveryStatus == SessionMessageQueueStatus.failed;
    final dark = colors.brightness == Brightness.dark;
    final maxWidth = MediaQuery.sizeOf(context).width * 0.82;
    final muted = TextStyle(color: colors.onSurfaceVariant, fontSize: 11);
    final time = _time(context);
    return Padding(
      padding: const EdgeInsets.only(top: 14, bottom: 6),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.end,
        children: [
          if (message.text.isNotEmpty)
            ConstrainedBox(
              constraints: BoxConstraints(maxWidth: maxWidth),
              child: Container(
                padding: const EdgeInsets.symmetric(
                  horizontal: 15,
                  vertical: 11,
                ),
                decoration: BoxDecoration(
                  color: failed
                      ? colors.error.withValues(alpha: 0.10)
                      : (dark
                            ? const Color(0xFF1B2436).withValues(alpha: .88)
                            : const Color(0xFFEAF0FA).withValues(alpha: .92)),
                  borderRadius: const BorderRadius.only(
                    topLeft: Radius.circular(20),
                    topRight: Radius.circular(20),
                    bottomLeft: Radius.circular(20),
                    bottomRight: Radius.circular(6),
                  ),
                  border: Border.all(
                    color: failed
                        ? colors.error
                        : (dark
                              ? Colors.white.withValues(alpha: .09)
                              : Colors.white.withValues(alpha: .85)),
                    width: .8,
                  ),
                ),
                child: _CachedMarkdownBody(
                  data: markdownCache.normalize(message.text),
                  sessionId: sessionId,
                  accent: colors.primary,
                  onOpenFile: openFile,
                  copyText: message.text,
                ),
              ),
            ),
          if (message.attachments.isNotEmpty)
            ConstrainedBox(
              constraints: BoxConstraints(maxWidth: maxWidth),
              child: Padding(
                padding: EdgeInsets.only(top: message.text.isEmpty ? 0 : 6),
                child: MessageAttachments(
                  attachments: message.attachments,
                  openRemote: openFile,
                ),
              ),
            ),
          if (images.isNotEmpty)
            ConstrainedBox(
              constraints: BoxConstraints(maxWidth: maxWidth),
              child: Padding(
                padding: EdgeInsets.only(
                  top: message.text.isEmpty && message.attachments.isEmpty
                      ? 0
                      : 6,
                ),
                child: SessionImages(
                  images: images,
                  alignment: WrapAlignment.end,
                ),
              ),
            ),
          if (deliveryStatus != null || time.isNotEmpty)
            _DeliveryStatus(
              time: time,
              timestamp: timestamp,
              status: deliveryStatus,
              stalled: queueStalled,
              muted: muted,
            ),
          if (failed && onRetry != null && onDiscard != null)
            Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                TextButton(
                  onPressed: onDiscard,
                  style: TextButton.styleFrom(
                    foregroundColor: colors.onSurfaceVariant,
                    visualDensity: VisualDensity.compact,
                  ),
                  child: const Text('Discard'),
                ),
                const SizedBox(width: 3),
                OutlinedButton.icon(
                  onPressed: onRetry,
                  style: OutlinedButton.styleFrom(
                    foregroundColor: colors.error,
                    side: BorderSide(color: colors.error),
                    visualDensity: VisualDensity.compact,
                  ),
                  icon: const Icon(Icons.refresh_rounded, size: 15),
                  label: const Text('Retry'),
                ),
              ],
            ),
        ],
      ),
    );
  }
}

const _tickMs = 15000;

Duration _queuedFor(QueuedInput item, int now) =>
    item.createdAt is num && (item.createdAt as num) > 0
    ? Duration(milliseconds: now - (item.createdAt as num).toInt())
    : Duration.zero;

/// Re-reads the clock while [active], so a wait that outgrows its notice
/// period is shown without a new event from the desktop.
class _WaitingTicker extends StatefulWidget {
  final bool active;
  final Widget Function(BuildContext context, int now) builder;

  const _WaitingTicker({required this.active, required this.builder});

  @override
  State<_WaitingTicker> createState() => _WaitingTickerState();
}

class _WaitingTickerState extends State<_WaitingTicker>
    with WidgetsBindingObserver, VisibleClock<_WaitingTicker> {
  @override
  bool get wantsClock => widget.active;

  @override
  Duration get clockInterval => const Duration(milliseconds: _tickMs);

  @override
  Widget build(BuildContext context) =>
      widget.builder(context, DateTime.now().millisecondsSinceEpoch);
}

/// The time and delivery line under a user bubble. While a message is still
/// waiting it re-reads the clock, so a long wait surfaces without a new event.
class _DeliveryStatus extends StatefulWidget {
  final String time;
  final int? timestamp;
  final SessionMessageQueueStatus? status;
  final QueueStalled? stalled;
  final TextStyle muted;

  const _DeliveryStatus({
    required this.time,
    required this.timestamp,
    required this.status,
    required this.stalled,
    required this.muted,
  });

  @override
  State<_DeliveryStatus> createState() => _DeliveryStatusState();
}

class _DeliveryStatusState extends State<_DeliveryStatus> {
  static const _tick = Duration(seconds: 15);
  Timer? _clock;

  @override
  void initState() {
    super.initState();
    _syncClock();
  }

  @override
  void didUpdateWidget(_DeliveryStatus oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.status != widget.status) _syncClock();
  }

  @override
  void dispose() {
    _clock?.cancel();
    super.dispose();
  }

  void _syncClock() {
    final waiting = switch (widget.status) {
      SessionMessageQueueStatus.submitting ||
      SessionMessageQueueStatus.queued ||
      SessionMessageQueueStatus.sent => true,
      _ => false,
    };
    if (waiting == (_clock != null)) return;
    if (waiting) {
      _clock = Timer.periodic(_tick, (_) {
        if (mounted) setState(() {});
      });
    } else {
      _clock?.cancel();
      _clock = null;
    }
  }

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final delivery = deliveryLabel(
      widget.status,
      waiting: widget.timestamp == null || widget.timestamp! <= 0
          ? Duration.zero
          : DateTime.now().difference(
              DateTime.fromMillisecondsSinceEpoch(widget.timestamp!),
            ),
      stalled: widget.stalled,
    );
    final failed = widget.status == SessionMessageQueueStatus.failed;
    if (delivery == null && widget.time.isEmpty) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.only(top: 4, right: 4),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (widget.time.isNotEmpty) Text(widget.time, style: widget.muted),
          if (delivery != null) ...[
            if (widget.time.isNotEmpty) const SizedBox(width: 6),
            Icon(
              delivery.icon,
              size: 12,
              color: failed || delivery.alert
                  ? colors.error
                  : colors.onSurfaceVariant,
            ),
            const SizedBox(width: 3),
            Text(
              delivery.label,
              style: failed || delivery.alert
                  ? widget.muted.copyWith(color: colors.error)
                  : widget.muted,
            ),
          ],
        ],
      ),
    );
  }
}

class _AskQuestionsCard extends ConsumerStatefulWidget {
  final int sessionId;
  final List<Map<String, dynamic>> payloads;
  const _AskQuestionsCard({
    super.key,
    required this.sessionId,
    required this.payloads,
  });
  @override
  ConsumerState<_AskQuestionsCard> createState() => _AskQuestionsCardState();
}

class _AskQuestionsCardState extends ConsumerState<_AskQuestionsCard> {
  final Map<String, int> _selections = {};
  bool _submitted = false;
  bool _submitting = false;
  String? _error;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final reduceMotion = MediaQuery.disableAnimationsOf(context);
    final multiple = widget.payloads.length > 1;
    final header = widget.payloads.isEmpty
        ? null
        : widget.payloads.first['header'] as String?;
    final complete = widget.payloads.every((payload) {
      final id = payload['question_id'] as String? ?? '';
      return _selections.containsKey(id);
    });

    return GlassSurface(
      subtle: true,
      margin: const EdgeInsets.symmetric(vertical: 8),
      padding: const EdgeInsets.all(16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(
                _submitted ? Icons.check_circle_outline : Icons.help_outline,
                color: colors.primary,
                size: 22,
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Text(
                  header ?? 'Questions',
                  style: TextStyle(
                    color: colors.onSurface,
                    fontWeight: FontWeight.w700,
                    fontSize: 15,
                  ),
                ),
              ),
              if (multiple)
                Text(
                  '${widget.payloads.length} questions',
                  style: TextStyle(
                    color: colors.onSurfaceVariant,
                    fontSize: 12,
                  ),
                ),
            ],
          ),
          const SizedBox(height: 20),
          ...widget.payloads.indexed.map((entry) {
            final (questionIndex, payload) = entry;
            final id = payload['question_id'] as String? ?? 'q_$questionIndex';
            final question = payload['question'] as String? ?? '';
            final actionContext = (payload['context'] as String?)?.trim();
            final options = (payload['options'] as List?) ?? const [];
            return Padding(
              key: ValueKey(id),
              padding: const EdgeInsets.only(bottom: 20),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    multiple ? '${questionIndex + 1}. $question' : question,
                    style: TextStyle(
                      color: colors.onSurface,
                      fontSize: 16,
                      height: 1.4,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  const SizedBox(height: 12),
                  if (actionContext != null && actionContext.isNotEmpty)
                    Container(
                      width: double.infinity,
                      margin: const EdgeInsets.only(bottom: 12),
                      padding: const EdgeInsets.all(12),
                      decoration: BoxDecoration(
                        color: colors.surfaceContainer,
                        borderRadius: BorderRadius.circular(12),
                        border: Border.all(color: colors.outlineVariant),
                      ),
                      child: Text(
                        actionContext,
                        style: TextStyle(
                          color: colors.onSurface,
                          fontFamily: 'Menlo',
                          fontSize: 12,
                          height: 1.5,
                        ),
                      ),
                    )
                  else if (payload['source'] == 'pty_prompt')
                    Padding(
                      padding: const EdgeInsets.only(bottom: 12),
                      child: Text(
                        'Action details were not included in this approval.',
                        style: TextStyle(color: colors.onSurfaceVariant),
                      ),
                    ),
                  ...List.generate(options.length, (i) {
                    final opt = options[i] as Map<String, dynamic>;
                    final label = opt['label'] as String? ?? '?';
                    final desc = opt['description'] as String?;
                    final selected = _selections[id] == i;
                    return Padding(
                      padding: const EdgeInsets.only(bottom: 8),
                      child: Semantics(
                        checked: selected,
                        child: InkWell(
                          borderRadius: BorderRadius.circular(14),
                          onTap:
                              _submitted ||
                                  _submitting ||
                                  widget.payloads.any(
                                    (p) => p['resolved'] == true,
                                  )
                              ? null
                              : () => setState(() => _selections[id] = i),
                          child: AnimatedContainer(
                            duration: reduceMotion
                                ? Duration.zero
                                : const Duration(milliseconds: 120),
                            width: double.infinity,
                            padding: const EdgeInsets.symmetric(
                              horizontal: 14,
                              vertical: 13,
                            ),
                            decoration: BoxDecoration(
                              color: selected
                                  ? colors.primary.withValues(alpha: .10)
                                  : colors.surfaceContainer,
                              borderRadius: BorderRadius.circular(14),
                              border: Border.all(
                                color: selected
                                    ? colors.primary
                                    : colors.outlineVariant,
                              ),
                            ),
                            child: Row(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Icon(
                                  selected
                                      ? Icons.check_circle_rounded
                                      : Icons.radio_button_off,
                                  size: 22,
                                  color: selected
                                      ? colors.primary
                                      : colors.onSurfaceVariant,
                                ),
                                const SizedBox(width: 12),
                                Expanded(
                                  child: Column(
                                    crossAxisAlignment:
                                        CrossAxisAlignment.start,
                                    children: [
                                      Text(
                                        label,
                                        style: TextStyle(
                                          color: colors.onSurface,
                                          fontSize: 14,
                                          height: 1.45,
                                          fontWeight: FontWeight.w600,
                                        ),
                                      ),
                                      if (desc != null)
                                        Text(
                                          desc,
                                          style: TextStyle(
                                            fontSize: 12,
                                            height: 1.4,
                                            color: colors.onSurfaceVariant,
                                          ),
                                        ),
                                    ],
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ),
                      ),
                    );
                  }),
                ],
              ),
            );
          }),
          if (_error != null)
            Padding(
              padding: const EdgeInsets.only(top: 4),
              child: Text(_error!, style: TextStyle(color: colors.error)),
            ),
          const SizedBox(height: 6),
          SizedBox(
            width: double.infinity,
            child: FilledButton(
              onPressed:
                  (!complete ||
                      _submitted ||
                      _submitting ||
                      widget.payloads.any((p) => p['resolved'] == true))
                  ? null
                  : _submit,
              child: Text(
                _submitted || widget.payloads.any((p) => p['resolved'] == true)
                    ? 'Submitted'
                    : _submitting
                    ? 'Submitting…'
                    : multiple
                    ? 'Submit all answers'
                    : 'Submit answer',
              ),
            ),
          ),
        ],
      ),
    );
  }

  Future<void> _submit() async {
    if (_submitting ||
        _submitted ||
        widget.payloads.any((p) => p['resolved'] == true)) {
      return;
    }
    final api = ref.read(apiClientProvider);
    if (api == null) return;
    setState(() {
      _submitting = true;
      _error = null;
    });
    try {
      for (final entry in widget.payloads.indexed) {
        final (index, payload) = entry;
        final qid = payload['question_id'] as String? ?? 'q_$index';
        final selected = _selections[qid];
        if (selected == null) return;
        if (payload['source'] == 'acp_permission') {
          final options = payload['options'] as List;
          final option = options[selected] as Map;
          await api.postStructuredResponse(
            widget.sessionId,
            payload['request_id'] as String,
            {'optionId': option['option_id']},
          );
        } else {
          await api.postAnswer(
            widget.sessionId,
            qid,
            selected,
            submit: index == widget.payloads.length - 1,
          );
        }
      }
      if (!widget.payloads.any((p) => '${p['source']}'.startsWith('acp'))) {
        ref
            .read(sessionAttentionProvider.notifier)
            .clearOptimistic(widget.sessionId);
      }
      if (mounted) setState(() => _submitted = true);
    } catch (e) {
      if (mounted) setState(() => _error = '$e');
    } finally {
      if (mounted) setState(() => _submitting = false);
    }
  }
}

class _PlanCard extends ConsumerStatefulWidget {
  final int sessionId;
  final Map<String, dynamic> payload;
  const _PlanCard({required this.sessionId, required this.payload});
  @override
  ConsumerState<_PlanCard> createState() => _PlanCardState();
}

class _PlanCardState extends ConsumerState<_PlanCard> {
  bool? _accepted;
  bool _submitting = false;
  String? _error;

  @override
  Widget build(BuildContext context) {
    final planMd = widget.payload['plan_md'] as String? ?? '';
    final colors = Theme.of(context).colorScheme;
    final decided = _accepted != null || widget.payload['resolved'] == true;
    return Container(
      margin: const EdgeInsets.symmetric(vertical: 8),
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: colors.surface,
        borderRadius: BorderRadius.circular(18),
        border: Border.all(color: colors.outlineVariant),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Icon(Icons.checklist_rounded, color: colors.primary, size: 20),
              const SizedBox(width: 8),
              Text(
                decided ? 'Plan' : 'Review the plan',
                style: TextStyle(
                  color: colors.onSurface,
                  fontWeight: FontWeight.w700,
                  fontSize: 15,
                ),
              ),
            ],
          ),
          const SizedBox(height: 10),
          _CachedMarkdownBody(
            data: planMd,
            sessionId: widget.sessionId,
            accent: colors.primary,
            planStyle: true,
            copyText: planMd,
          ),
          if (_error != null)
            Padding(
              padding: const EdgeInsets.only(top: 6),
              child: Text(_error!, style: TextStyle(color: colors.error)),
            ),
          const SizedBox(height: 12),
          Row(
            children: [
              FilledButton(
                onPressed:
                    _accepted != null ||
                        _submitting ||
                        widget.payload['resolved'] == true
                    ? null
                    : () => _respond(true),
                child: Text(_accepted == true ? 'Accepted' : 'Accept'),
              ),
              const SizedBox(width: 8),
              OutlinedButton(
                onPressed:
                    _accepted != null ||
                        _submitting ||
                        widget.payload['resolved'] == true
                    ? null
                    : () => _respond(false),
                child: Text(_accepted == false ? 'Rejected' : 'Reject'),
              ),
            ],
          ),
        ],
      ),
    );
  }

  Future<void> _respond(bool accept) async {
    if (_submitting ||
        _accepted != null ||
        widget.payload['resolved'] == true) {
      return;
    }
    final api = ref.read(apiClientProvider);
    if (api == null) return;
    setState(() {
      _submitting = true;
      _error = null;
    });
    try {
      final pid = widget.payload['plan_id'] as String? ?? '?';
      await api.postPlanResponse(widget.sessionId, pid, accept);
      if (widget.payload['source'] != 'acp') {
        ref
            .read(sessionAttentionProvider.notifier)
            .clearOptimistic(widget.sessionId);
      }
      if (mounted) setState(() => _accepted = accept);
    } catch (e) {
      if (mounted) setState(() => _error = '$e');
    } finally {
      if (mounted) setState(() => _submitting = false);
    }
  }
}

/// Composer permission-mode control. The collapsed trigger stays icon-only;
/// the opened menu carries the icon, label, and explanation.
class _ModeChip extends StatelessWidget {
  static const _menuItemHeight = 48.0;
  static const _menuVerticalPadding = 4.0;
  static const _menuGap = 8.0;
  static const _menuHeight = 4 * _menuItemHeight + 2 * _menuVerticalPadding;

  final String? mode;
  final List<Map<String, dynamic>>? options;
  final bool busy;
  final ValueChanged<String> onPick;
  final VoidCallback onOpened;
  final VoidCallback onCanceled;
  const _ModeChip({
    required this.mode,
    this.options,
    required this.busy,
    required this.onPick,
    required this.onOpened,
    required this.onCanceled,
  });

  @override
  Widget build(BuildContext context) {
    final (color, label) = _styleFor(mode);
    return PopupMenuButton<String>(
      tooltip: 'Permission mode: $label',
      initialValue: mode,
      // Keep the menu above the composer while the software keyboard is open.
      position: PopupMenuPosition.under,
      offset: Offset(
        0,
        -((options == null
                    ? _menuHeight
                    : options!.length * _menuItemHeight +
                          2 * _menuVerticalPadding)
                .clamp(56, 320) +
            40 +
            _menuGap),
      ),
      constraints: const BoxConstraints.tightFor(width: 224),
      menuPadding: const EdgeInsets.symmetric(vertical: _menuVerticalPadding),
      elevation: 16,
      shadowColor: Colors.black.withValues(
        alpha: Theme.of(context).brightness == Brightness.dark ? .58 : .32,
      ),
      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(14)),
      borderRadius: BorderRadius.circular(8),
      enabled: !busy && (options == null || options!.isNotEmpty),
      requestFocus: false,
      onOpened: onOpened,
      onCanceled: onCanceled,
      onSelected: onPick,
      itemBuilder: (_) => options != null
          ? options!
                .map(
                  (option) => PopupMenuItem<String>(
                    value: option['id'] as String,
                    height: _menuItemHeight,
                    child: _ModeMenuItem(
                      icon: _iconFor(option['id'] as String?),
                      label:
                          option['label'] as String? ?? option['id'] as String,
                      sub: option['description'] as String? ?? '',
                    ),
                  ),
                )
                .toList()
          : const [
              PopupMenuItem(
                value: 'default',
                height: _menuItemHeight,
                child: _ModeMenuItem(
                  icon: Icons.shield_outlined,
                  label: 'Default',
                  sub: '每个工具调用都要批准',
                ),
              ),
              PopupMenuItem(
                value: 'acceptEdits',
                height: _menuItemHeight,
                child: _ModeMenuItem(
                  icon: Icons.edit_note_rounded,
                  label: 'Auto-accept edits',
                  sub: '自动批准 file/edit',
                ),
              ),
              PopupMenuItem(
                value: 'plan',
                height: _menuItemHeight,
                child: _ModeMenuItem(
                  icon: Icons.account_tree_outlined,
                  label: 'Plan',
                  sub: '只规划不执行',
                ),
              ),
              PopupMenuItem(
                value: 'bypassPermissions',
                height: _menuItemHeight,
                child: _ModeMenuItem(
                  icon: Icons.lock_open_rounded,
                  label: 'Bypass permissions',
                  sub: '⚠️ 全部跳过批准',
                ),
              ),
            ],
      child: Container(
        key: const ValueKey('session-permission-menu'),
        width: 40,
        height: 40,
        margin: EdgeInsets.zero,
        decoration: BoxDecoration(
          color: Colors.transparent,
          borderRadius: BorderRadius.circular(9),
        ),
        child: Center(
          child: busy
              ? SizedBox(
                  width: 10,
                  height: 10,
                  child: CircularProgressIndicator(
                    strokeWidth: 1.5,
                    color: color,
                  ),
                )
              : Icon(_iconFor(mode), size: 20, color: color),
        ),
      ),
    );
  }

  (Color, String) _styleFor(String? m) {
    final c = KillLaColors.modeColor(m);
    final published =
        options?.where((option) => option['id'] == m).firstOrNull?['label']
            as String?;
    return (
      c,
      published ??
          switch (m) {
            'default' => 'Default',
            'acceptEdits' => 'Auto',
            'plan' => 'Plan',
            'bypassPermissions' => 'Bypass',
            _ => m ?? '—',
          },
    );
  }

  IconData _iconFor(String? mode) => switch (mode) {
    'default' => Icons.shield_outlined,
    'acceptEdits' => Icons.edit_note_rounded,
    'plan' => Icons.account_tree_outlined,
    'bypassPermissions' => Icons.lock_open_rounded,
    _ => Icons.shield_outlined,
  };
}

class _ModeMenuItem extends StatelessWidget {
  final IconData icon;
  final String label;
  final String sub;
  const _ModeMenuItem({
    required this.icon,
    required this.label,
    required this.sub,
  });
  @override
  Widget build(BuildContext context) {
    // Menu rows follow the active theme: the palette's dark text colors are
    // invisible on the light menu surface.
    final colors = Theme.of(context).colorScheme;
    return Row(
      children: [
        Icon(icon, size: 19, color: colors.onSurfaceVariant),
        const SizedBox(width: 10),
        Expanded(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                  fontWeight: FontWeight.w700,
                  color: colors.onSurface,
                ),
              ),
              Text(
                sub,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(fontSize: 11, color: colors.onSurfaceVariant),
              ),
            ],
          ),
        ),
      ],
    );
  }
}

/// 详情屏顶部 attention banner — 当前 session prompt 还卡着没解除时显示。
/// 点 Submit 后 _submit / _respond 已乐观清掉,server scan_loop 兜底确认。
/// 用户被引导滚到下面找 ask/plan 卡片回答。
class _AttentionBanner extends StatelessWidget {
  const _AttentionBanner({required this.kind, required this.onTap});
  final String kind;
  final VoidCallback onTap;
  @override
  Widget build(BuildContext context) => GlassSurface(
    radius: 20,
    child: ListTile(
      onTap: onTap,
      leading: Icon(
        Icons.notifications_active_outlined,
        color: KillLaColors.attention(kind),
      ),
      title: Text(
        kind == 'plan' ? 'Plan awaiting decision' : 'Waiting for your response',
      ),
      subtitle: const Text('Jump to the request'),
      trailing: const Icon(Icons.arrow_downward),
    ),
  );
}

/// Value-equal slice of [SessionDto] containing only the fields that affect the
/// floating composer. Updates to any other session or to non-composer fields of
/// this session return an equal slice and do not rebuild [_SessionComposerLeaf].
class _ComposerSessionSlice {
  final String? backendKey;
  final String? runtimeBackendKey;
  final String model;
  final String? reasoningEffort;
  final String? permissionMode;
  final List<Map<String, dynamic>>? permissionModes;
  final String? busySendMode;
  final bool steeringAvailable;

  const _ComposerSessionSlice({
    required this.backendKey,
    required this.runtimeBackendKey,
    required this.model,
    required this.reasoningEffort,
    required this.permissionMode,
    required this.permissionModes,
    required this.busySendMode,
    required this.steeringAvailable,
  });

  static _ComposerSessionSlice? fromList(List<SessionDto>? rows, int id) {
    if (rows == null) return null;
    for (final s in rows) {
      if (s.id == id) {
        return _ComposerSessionSlice(
          backendKey: s.backendKey,
          runtimeBackendKey: s.runtimeBackendKey,
          model: s.model,
          reasoningEffort: s.reasoningEffort,
          permissionMode: s.permissionMode,
          permissionModes: s.permissionModes,
          busySendMode: s.busySendMode,
          steeringAvailable: s.steeringAvailable,
        );
      }
    }
    return null;
  }

  @override
  bool operator ==(Object other) =>
      other is _ComposerSessionSlice &&
      backendKey == other.backendKey &&
      runtimeBackendKey == other.runtimeBackendKey &&
      model == other.model &&
      reasoningEffort == other.reasoningEffort &&
      permissionMode == other.permissionMode &&
      busySendMode == other.busySendMode &&
      steeringAvailable == other.steeringAvailable &&
      protocolValuesEqual(permissionModes, other.permissionModes);

  @override
  int get hashCode => Object.hash(
    backendKey,
    runtimeBackendKey,
    model,
    reasoningEffort,
    permissionMode,
    busySendMode,
    steeringAvailable,
  );
}

/// Isolated leaf widget for the composer [TextField]. Caches the [TextField]
/// instance across parent rebuilds so unrelated state updates or typing
/// notifications never rebuild the text field or disturb iOS IME composing.
class _ComposerTextFieldLeaf extends StatefulWidget {
  const _ComposerTextFieldLeaf({
    required this.controller,
    required this.scrollController,
    required this.focusNode,
    required this.hintText,
    required this.maxLines,
    required this.expanded,
    required this.onTapOutside,
  });

  final TextEditingController controller;
  final ScrollController scrollController;
  final FocusNode focusNode;
  final String hintText;
  final int maxLines;
  final bool expanded;
  final TapRegionCallback onTapOutside;

  @override
  State<_ComposerTextFieldLeaf> createState() => _ComposerTextFieldLeafState();
}

class _ComposerTextFieldLeafState extends State<_ComposerTextFieldLeaf> {
  Widget? _cached;
  TextEditingController? _controller;
  ScrollController? _scrollController;
  FocusNode? _focusNode;
  String? _hintText;
  int? _maxLines;
  bool? _expanded;

  @override
  Widget build(BuildContext context) {
    if (_cached == null ||
        !identical(_controller, widget.controller) ||
        !identical(_scrollController, widget.scrollController) ||
        !identical(_focusNode, widget.focusNode) ||
        _hintText != widget.hintText ||
        _maxLines != widget.maxLines ||
        _expanded != widget.expanded) {
      _controller = widget.controller;
      _scrollController = widget.scrollController;
      _focusNode = widget.focusNode;
      _hintText = widget.hintText;
      _maxLines = widget.maxLines;
      _expanded = widget.expanded;
      SessionDetailScreen.debugOnComposerTextFieldBuild?.call();
      _cached = TextField(
        key: const ValueKey('session-composer-input'),
        controller: widget.controller,
        scrollController: widget.scrollController,
        focusNode: widget.focusNode,
        onTapOutside: widget.onTapOutside,
        minLines: 1,
        maxLines: widget.maxLines,
        keyboardType: TextInputType.multiline,
        textInputAction: TextInputAction.newline,
        decoration: InputDecoration(
          hintText: widget.hintText,
          hintMaxLines: 1,
          filled: false,
          border: InputBorder.none,
          enabledBorder: InputBorder.none,
          focusedBorder: InputBorder.none,
          isDense: true,
          contentPadding: EdgeInsets.symmetric(
            horizontal: widget.expanded ? 12 : 6,
            vertical: 12,
          ),
        ),
      );
    }
    return RepaintBoundary(child: _cached!);
  }
}

/// Isolated floating composer for [SessionDetailScreen]. Watches only narrowed
/// scalar fields for this session so incoming messages, other sessions' updates,
/// and delivery-status timers never rebuild the composer or interrupt IME.
class _SessionComposerLeaf extends ConsumerStatefulWidget {
  const _SessionComposerLeaf({
    required this.sessionId,
    required this.composerRevision,
    required this.inputCtrl,
    required this.inputScrollCtrl,
    required this.inputFocus,
    required this.attachments,
    required this.dictation,
    required this.liveStatus,
    required this.metaBackendKey,
    required this.metaModel,
    required this.metaEffort,
    required this.liveMode,
    required this.modeBusy,
    required this.modelBusy,
    required this.interrupting,
    required this.editingQueueItem,
    required this.editingQueueAttachments,
    required this.pendingQueueActions,
    required this.isComposerMenuOpen,
    required this.onDismissKeyboard,
    required this.onCancelEditingQueue,
    required this.onPickAttachments,
    required this.onSwitchMode,
    required this.onOpenComposerMenu,
    required this.onCloseComposerMenu,
    required this.onChooseModel,
    required this.onToggleSpeech,
    required this.onToggleSpeechLanguage,
    required this.onOpenSpeechSettings,
    required this.onSend,
    required this.onInterrupt,
  });

  final int sessionId;
  final ValueListenable<int> composerRevision;
  final TextEditingController inputCtrl;
  final ScrollController inputScrollCtrl;
  final FocusNode inputFocus;
  final ComposerAttachments attachments;
  final SpeechDictationController dictation;
  final String? Function() liveStatus;
  final String? Function() metaBackendKey;
  final String Function() metaModel;
  final String? Function() metaEffort;
  final String? Function() liveMode;
  final bool Function() modeBusy;
  final bool Function() modelBusy;
  final bool Function() interrupting;
  final String? Function() editingQueueItem;
  final List<AttachmentReference> Function() editingQueueAttachments;
  final Set<String> Function() pendingQueueActions;
  final bool Function() isComposerMenuOpen;
  final VoidCallback onDismissKeyboard;
  final VoidCallback onCancelEditingQueue;
  final Future<void> Function() onPickAttachments;
  final ValueChanged<String> onSwitchMode;
  final VoidCallback onOpenComposerMenu;
  final VoidCallback onCloseComposerMenu;
  final Future<void> Function(
    String backendKey,
    String currentModel,
    String? effort,
  )
  onChooseModel;
  final Future<void> Function() onToggleSpeech;
  final Future<void> Function() onToggleSpeechLanguage;
  final Future<void> Function() onOpenSpeechSettings;
  final Future<void> Function({bool complementary}) onSend;
  final Future<void> Function() onInterrupt;

  @override
  ConsumerState<_SessionComposerLeaf> createState() =>
      _SessionComposerLeafState();
}

class _SessionComposerLeafState extends ConsumerState<_SessionComposerLeaf> {
  bool _hasFocus = false;

  @override
  void initState() {
    super.initState();
    _hasFocus = widget.inputFocus.hasFocus;
    widget.inputFocus.addListener(_onFocusChanged);
    widget.composerRevision.addListener(_onLocalChanged);
    widget.dictation.addListener(_onLocalChanged);
    widget.attachments.addListener(_onLocalChanged);
  }

  @override
  void dispose() {
    widget.inputFocus.removeListener(_onFocusChanged);
    widget.composerRevision.removeListener(_onLocalChanged);
    widget.dictation.removeListener(_onLocalChanged);
    widget.attachments.removeListener(_onLocalChanged);
    super.dispose();
  }

  void _onFocusChanged() {
    final focused = widget.inputFocus.hasFocus;
    if (focused == _hasFocus) return;
    _hasFocus = focused;
    if (mounted) setState(() {});
  }

  void _onLocalChanged() {
    if (mounted) setState(() {});
  }

  Widget _attachButton() => SessionComposerIconButton(
    key: const ValueKey('session-composer-attach'),
    icon: Icons.add_rounded,
    label: 'Add photos, videos or files',
    onPressed: widget.onPickAttachments,
  );

  Widget _voiceButton() {
    final listening = widget.dictation.listening || widget.dictation.starting;
    final speechLanguage = widget.dictation.language;
    return SessionComposerIconButton(
      key: const ValueKey('session-composer-voice'),
      icon: listening ? Icons.stop_rounded : Icons.mic_none_rounded,
      label: listening
          ? 'Stop ${speechLanguage.localeLabel} voice input'
          : 'Start ${speechLanguage.localeLabel} voice input',
      hint: 'Long press to switch language',
      badge: speechLanguage.compactLabel,
      active: listening,
      onPressed: widget.onToggleSpeech,
      onLongPress: widget.onToggleSpeechLanguage,
    );
  }

  Widget _commitButton({
    required bool working,
    required SessionCommitKind commitKind,
    required bool canSteerNow,
    required bool stopping,
    required bool modelBusy,
  }) => ValueListenableBuilder<TextEditingValue>(
    valueListenable: widget.inputCtrl,
    builder: (context, value, _) => SessionSendButton(
      circular: true,
      working: working,
      stopping: stopping,
      modelBusy: modelBusy,
      commitKind: commitKind,
      // The long press is this submission's opposite; it never becomes the
      // session's default.
      onComplementarySend:
          canSteerNow && commitKind != SessionCommitKind.saveEdit
          ? () {
              unawaited(HapticFeedback.mediumImpact());
              unawaited(widget.onSend(complementary: true));
            }
          : null,
      text: value.text,
      hasAttachments: !widget.attachments.isEmpty,
      attachmentsPending: widget.attachments.uploading,
      onSend: () => widget.onSend(),
      onStop: widget.onInterrupt,
    ),
  );

  @override
  Widget build(BuildContext context) {
    final slice = ref.watch(
      sessionsProvider.select(
        (v) => _ComposerSessionSlice.fromList(v.valueOrNull, widget.sessionId),
      ),
    );
    final liveStatus = widget.liveStatus();
    final activity = ref.watch(
      sessionActivityIndexProvider.select(
        (index) => index.of(widget.sessionId, liveStatus: liveStatus),
      ),
    );
    final mobilePref = ref.watch(
      busySendPreferenceProvider.select((v) => v.valueOrNull),
    );
    final serverSteers = ref.watch(
      serverHealthProvider.select(
        (h) => h?.supports(ServerCapability.queueSteer) ?? true,
      ),
    );

    final backendKey = slice?.backendKey ?? widget.metaBackendKey() ?? 'agent';
    final backendLabel = backendIdentity(backendKey).label;
    final model = slice?.model.isNotEmpty == true
        ? slice!.model
        : widget.metaModel();
    final effort = slice == null ? widget.metaEffort() : slice.reasoningEffort;
    final modelLabel = effort == null || effort.isEmpty
        ? model
        : '$model · ${ReasoningEffortOption.displayLabel(effort)}';
    final running = activity == SessionActivity.busy;
    final canSteerNow =
        running && (slice?.steeringAvailable ?? false) && serverSteers;
    final steerByDefault = (mobilePref ?? slice?.busySendMode) == 'steer';
    final modelBusy = widget.modelBusy();
    final modeBusy = widget.modeBusy();
    final stopping = widget.interrupting();
    final editingQueueItem = widget.editingQueueItem();
    final editingQueueAttachments = widget.editingQueueAttachments();
    final pendingQueueActions = widget.pendingQueueActions();
    final listening = widget.dictation.listening || widget.dictation.starting;
    final speechError = widget.dictation.error;
    final speechLanguage = widget.dictation.language;
    final expanded = widget.inputFocus.hasFocus;
    final onModelTap =
        (activity == SessionActivity.idle ||
                activity == SessionActivity.done) &&
            !modelBusy
        ? () => widget.onChooseModel(
            slice?.runtimeBackendKey ?? backendKey,
            model,
            effort,
          )
        : null;

    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final commitKind = editingQueueItem != null
        ? SessionCommitKind.saveEdit
        : !canSteerNow
        ? SessionCommitKind.send
        : steerByDefault
        ? SessionCommitKind.steer
        : SessionCommitKind.queue;

    return GlassSurface(
      key: const ValueKey('session-floating-composer'),
      radius: 28,
      blur: false,
      floating: true,
      prominent: true,
      child: TextFieldTapRegion(
        child: AnimatedSize(
          // A zero duration would finish inside AnimatedSize's own layout;
          // one microsecond settles on the next frame instead.
          duration: MediaQuery.disableAnimationsOf(context)
              ? const Duration(microseconds: 1)
              : const Duration(milliseconds: 160),
          curve: Curves.easeOutCubic,
          child: Padding(
            padding: const EdgeInsets.fromLTRB(10, 7, 10, 8),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                VoiceFeedbackTransition(
                  listening: listening,
                  hasError: speechError != null,
                  child: _VoiceInputRail(
                    listening: listening,
                    error: speechError,
                    permissionDenied: widget.dictation.permissionDenied,
                    soundLevel: widget.dictation.soundLevel,
                    languageLabel: speechLanguage.localeLabel,
                    nextLanguageLabel: speechLanguage.next.compactLabel,
                    onSwitchLanguage: widget.onToggleSpeechLanguage,
                    onOpenSettings: widget.onOpenSpeechSettings,
                    onDismissError: widget.dictation.dismissError,
                  ),
                ),
                if (editingQueueItem != null)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 4),
                    child: Row(
                      key: const ValueKey('session-queue-edit-banner'),
                      children: [
                        DshVectorIcon(
                          DshGlyph.editOutline,
                          color: colors.onSurfaceVariant,
                        ),
                        const SizedBox(width: 8),
                        Expanded(
                          child: Text(
                            s.editingQueuedBanner,
                            style: TextStyle(
                              fontSize: 12,
                              color: colors.onSurfaceVariant,
                            ),
                          ),
                        ),
                        _GlyphButton(
                          key: const ValueKey('session-queue-edit-cancel'),
                          glyph: DshGlyph.closeOutline,
                          tooltip: s.cancelEditing,
                          strokeWidth: 1.35,
                          iconSize: 14,
                          boxSize: 32,
                          onPressed:
                              pendingQueueActions.contains(editingQueueItem)
                              ? null
                              : widget.onCancelEditingQueue,
                        ),
                      ],
                    ),
                  ),
                if (editingQueueItem != null &&
                    editingQueueAttachments.isNotEmpty)
                  Wrap(
                    spacing: 4,
                    children: [
                      for (final attachment in editingQueueAttachments)
                        Chip(
                          label: Text(attachment.name),
                          avatar: const Icon(Icons.attach_file, size: 16),
                        ),
                    ],
                  ),
                ComposerAttachmentStrip(attachments: widget.attachments),
                Row(
                  crossAxisAlignment: CrossAxisAlignment.end,
                  children: [
                    if (!expanded) ...[
                      _attachButton(),
                      const SizedBox(width: 4),
                    ],
                    Expanded(
                      key: const ValueKey('session-composer-input-slot'),
                      child: _ComposerTextFieldLeaf(
                        controller: widget.inputCtrl,
                        scrollController: widget.inputScrollCtrl,
                        focusNode: widget.inputFocus,
                        hintText: listening
                            ? 'Listening…'
                            : 'Message $backendLabel…',
                        maxLines: listening ? 6 : 4,
                        expanded: expanded,
                        onTapOutside: (_) {
                          if (!widget.isComposerMenuOpen()) {
                            widget.onDismissKeyboard();
                          }
                        },
                      ),
                    ),
                    if (!expanded) ...[
                      const SizedBox(width: 2),
                      _voiceButton(),
                      const SizedBox(width: 5),
                      _commitButton(
                        working: running,
                        commitKind: commitKind,
                        canSteerNow: canSteerNow,
                        stopping: stopping,
                        modelBusy: modelBusy,
                      ),
                    ],
                  ],
                ),
                KeyedSubtree(
                  key: const ValueKey("composer-controls-slot"),
                  child: expanded
                      ? Padding(
                          key: const ValueKey('session-composer-controls'),
                          padding: const EdgeInsets.only(top: 6),
                          child: Row(
                            children: [
                              _attachButton(),
                              _ModeChip(
                                // Live mode events are newer than the
                                // published snapshot.
                                mode: widget.liveMode() ?? slice?.permissionMode,
                                options: slice?.permissionModes,
                                busy: modeBusy,
                                onPick: widget.onSwitchMode,
                                onOpened: widget.onOpenComposerMenu,
                                onCanceled: widget.onCloseComposerMenu,
                              ),
                              const SizedBox(width: 4),
                              Expanded(
                                child: Tooltip(
                                  message: modelLabel.isEmpty
                                      ? 'Choose model'
                                      : modelLabel,
                                  child: TextButton(
                                    key: const ValueKey(
                                      'session-composer-model',
                                    ),
                                    onPressed: onModelTap,
                                    style: TextButton.styleFrom(
                                      minimumSize: const Size(0, 40),
                                      padding: const EdgeInsets.symmetric(
                                        horizontal: 6,
                                      ),
                                      backgroundColor: Colors.transparent,
                                      foregroundColor: colors.onSurface,
                                      side: BorderSide.none,
                                      shape: RoundedRectangleBorder(
                                        borderRadius: BorderRadius.circular(10),
                                      ),
                                    ),
                                    child: Row(
                                      children: [
                                        Flexible(
                                          child: Text(
                                            modelLabel.isEmpty
                                                ? 'Model'
                                                : modelLabel,
                                            maxLines: 1,
                                            overflow: TextOverflow.ellipsis,
                                            style: TextStyle(
                                              fontSize: 13.5,
                                              fontWeight: FontWeight.w500,
                                              color: colors.onSurface,
                                            ),
                                          ),
                                        ),
                                        const SizedBox(width: 3),
                                        if (modelBusy)
                                          const SizedBox(
                                            width: 14,
                                            height: 14,
                                            child: CircularProgressIndicator(
                                              strokeWidth: 2,
                                            ),
                                          )
                                        else
                                          Icon(
                                            Icons.expand_more_rounded,
                                            size: 16,
                                            color: colors.onSurfaceVariant,
                                          ),
                                      ],
                                    ),
                                  ),
                                ),
                              ),
                              _voiceButton(),
                              const SizedBox(width: 7),
                              _commitButton(
                                working: running,
                                commitKind: commitKind,
                                canSteerNow: canSteerNow,
                                stopping: stopping,
                                modelBusy: modelBusy,
                              ),
                            ],
                          ),
                        )
                      : const SizedBox.shrink(
                          key: ValueKey('session-composer-single-line'),
                        ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// Cached, non-selectable [MarkdownBody] wrapped in a [RepaintBoundary].
/// Avoids creating per-message [SelectionArea]/[SelectableRegion]/[FocusScopeNode]
/// trees and short-circuits Markdown re-parsing when render inputs are unchanged.
class _CachedMarkdownBody extends StatefulWidget {
  const _CachedMarkdownBody({
    required this.data,
    required this.sessionId,
    required this.accent,
    this.onOpenFile,
    this.planStyle = false,
    this.copyText,
  });

  final String data;
  final int sessionId;
  final Color accent;
  final ValueChanged<String>? onOpenFile;
  final bool planStyle;
  final String? copyText;

  @override
  State<_CachedMarkdownBody> createState() => _CachedMarkdownBodyState();
}

class _CachedMarkdownBodyState extends State<_CachedMarkdownBody> {
  Widget? _cached;
  String? _cachedData;
  int? _cachedSessionId;
  Brightness? _cachedBrightness;
  TextScaler? _cachedTextScaler;
  Color? _cachedAccent;
  Color? _cachedOnSurface;
  Color? _cachedSurfaceContainerHighest;
  bool? _cachedPlanStyle;

  MarkdownStyleSheet _styleSheet(ColorScheme colors) {
    if (widget.planStyle) {
      return MarkdownStyleSheet(
        p: TextStyle(fontSize: 14, color: colors.onSurface, height: 1.5),
        code: TextStyle(
          fontFamily: 'Menlo',
          fontSize: 12,
          color: colors.onSurface,
          backgroundColor: colors.onSurface.withValues(alpha: 0.08),
        ),
        codeblockDecoration: BoxDecoration(
          color: colors.surfaceContainerHighest,
          borderRadius: BorderRadius.circular(10),
        ),
        listBullet: TextStyle(fontSize: 14, color: colors.onSurface),
        checkbox: TextStyle(fontSize: 14, color: colors.onSurface),
      );
    }
    final dark = colors.brightness == Brightness.dark;
    final textColor = colors.onSurface;
    return MarkdownStyleSheet(
      p: TextStyle(fontSize: 15.5, color: textColor, height: 1.58),
      code: TextStyle(
        fontFamily: 'Menlo',
        fontSize: 12.5,
        color: textColor,
        backgroundColor: colors.onSurface.withValues(alpha: dark ? 0.10 : 0.06),
      ),
      codeblockDecoration: BoxDecoration(
        color: colors.surfaceContainerHighest.withValues(
          alpha: dark ? .78 : .72,
        ),
        borderRadius: BorderRadius.circular(14),
        border: Border.all(
          color: dark
              ? Colors.white.withValues(alpha: .08)
              : Colors.black.withValues(alpha: .06),
          width: .6,
        ),
      ),
      codeblockPadding: const EdgeInsets.all(14),
      blockquotePadding: const EdgeInsets.only(left: 12),
      blockquoteDecoration: BoxDecoration(
        border: Border(
          left: BorderSide(
            color: widget.accent.withValues(alpha: 0.55),
            width: 2.5,
          ),
        ),
      ),
      blockquote: TextStyle(color: colors.onSurfaceVariant, height: 1.55),
      strong: TextStyle(color: textColor, fontWeight: FontWeight.w700),
      em: TextStyle(color: textColor),
      listBullet: TextStyle(color: textColor, fontSize: 15.5),
      h1: TextStyle(
        color: textColor,
        fontSize: 20,
        fontWeight: FontWeight.w700,
      ),
      h2: TextStyle(
        color: textColor,
        fontSize: 18,
        fontWeight: FontWeight.w700,
      ),
      h3: TextStyle(
        color: textColor,
        fontSize: 16,
        fontWeight: FontWeight.w700,
      ),
      a: TextStyle(
        color: colors.primary,
        decoration: TextDecoration.underline,
        decorationColor: colors.primary,
      ),
    );
  }

  Future<void> _copyMessage() async {
    final text = widget.copyText;
    if (text == null || text.isEmpty) return;
    await Clipboard.setData(ClipboardData(text: text));
    unawaited(HapticFeedback.selectionClick());
    if (!mounted) return;
    ScaffoldMessenger.of(context)
      ..clearSnackBars()
      ..showSnackBar(
        const SnackBar(
          content: Text('Copied to clipboard'),
          duration: Duration(milliseconds: 1200),
        ),
      );
  }

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final textScaler = MediaQuery.textScalerOf(context);
    if (_cached == null ||
        _cachedData != widget.data ||
        _cachedSessionId != widget.sessionId ||
        _cachedBrightness != colors.brightness ||
        _cachedTextScaler != textScaler ||
        _cachedAccent != widget.accent ||
        _cachedOnSurface != colors.onSurface ||
        _cachedSurfaceContainerHighest != colors.surfaceContainerHighest ||
        _cachedPlanStyle != widget.planStyle) {
      _cachedData = widget.data;
      _cachedSessionId = widget.sessionId;
      _cachedBrightness = colors.brightness;
      _cachedTextScaler = textScaler;
      _cachedAccent = widget.accent;
      _cachedOnSurface = colors.onSurface;
      _cachedSurfaceContainerHighest = colors.surfaceContainerHighest;
      _cachedPlanStyle = widget.planStyle;
      _cached = MarkdownBody(
        data: widget.data,
        onTapLink: widget.onOpenFile == null
            ? null
            : (_, href, _) {
                if (href != null) widget.onOpenFile?.call(href);
              },
        imageBuilder: (uri, title, alt) => SessionMarkdownImage(
          uri: uri,
          sessionId: widget.sessionId,
          title: title,
          alt: alt,
        ),
        selectable: false,
        styleSheet: _styleSheet(colors),
      );
    }
    final child = widget.copyText == null || widget.copyText!.isEmpty
        ? _cached!
        : GestureDetector(
            behavior: HitTestBehavior.translucent,
            onLongPress: _copyMessage,
            child: _cached!,
          );
    return RepaintBoundary(child: child);
  }
}
