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
import 'dart:io';

import 'package:path_provider/path_provider.dart';

import 'acp_form_card.dart';
import 'session_model_sheet.dart';
import 'voice_input_effects.dart';

import 'package:flutter/material.dart';
import 'package:flutter_markdown_plus/flutter_markdown_plus.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:flutter/services.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../api/api_client.dart';
import '../../protocol/attachments.dart';
import '../../protocol/protocol.dart';
import '../../state/providers.dart';
import '../theme.dart';
import '../glass.dart';
import 'attachment_views.dart';
import 'session_images_view.dart';
import 'backend_identity.dart';
import 'session_appearance.dart';
import 'composer_attachments.dart';
import 'message_link.dart';
import 'message_markdown.dart';
import 'speech_dictation.dart';
import 'speech_locale.dart';
import 'session_send_button.dart';
import 'session_glass_layout.dart';
import 'session_relay_cards.dart';
import 'session_subagents_sheet.dart';
import 'transcript_turns.dart';
import 'transcript_widgets.dart';

/// What communication cards need from the screen: names and incoming envelopes.
class _RelayContext {
  final String currentTitle;
  final List<SessionDto> sessions;
  final List<String> incomingTexts;
  const _RelayContext({
    required this.currentTitle,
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
  @override
  ConsumerState<SessionDetailScreen> createState() =>
      _SessionDetailScreenState();
}

class _SessionDetailScreenState extends ConsumerState<SessionDetailScreen>
    with WidgetsBindingObserver {
  static const double _bottomThreshold = 60;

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
  bool _permissionMenuOpen = false;

  static const _appChannel = MethodChannel('kode/app');

  /// 输入框
  final _inputCtrl = TextEditingController();
  final _inputScrollCtrl = ScrollController();
  final _inputFocus = FocusNode();
  late final _attachments = ComposerAttachments(
    () => ref.read(apiClientProvider),
  );
  late final SpeechDictationController _dictation;

  bool get _listening => _dictation.listening || _dictation.starting;
  String? get _speechError => _dictation.error;
  SpeechInputLanguage get _speechLanguage => _dictation.language;

  bool _historyLoaded = false;
  String? _historyError;
  int _lastTs = 0;

  /// 已消费到的最高 kode.json/v1 语义 seq;seen 游标只从这个水位推进,
  /// 不新造毫秒时间戳路径。旧 host 无 seq 时保持 null,不推进。
  int? _latestSeq;
  int _advancedSeq = 0;
  bool _reloadingAfterMiss = false;

  /// ListView 控制器,加载完历史 / 收到新事件时自动滚到底
  final _scrollCtrl = ScrollController();
  bool _showScrollToBottom = false;
  bool _newMessages = false;
  bool _keepBottomPinnedForKeyboard = false;
  int _scrollRequestGeneration = 0;
  late final SessionUnreadCountNotifier _unreadCountNotifier;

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
    _dictation = SpeechDictationController(
      engine: ref.read(speechDictationEngineProvider)(),
      onTranscript: _applySpeechTranscript,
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
      await _loadHistory();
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
  void dispose() {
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
    _attachments.dispose();
    _scrollCtrl
      ..removeListener(_handleScroll)
      ..dispose();
    super.dispose();
  }

  void _saveDraft() {
    final text = _inputCtrl.text;
    _dictation.onUserTextChanged(text);
    ref.read(sessionDraftProvider.notifier).save(widget.sessionId, text);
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
    // Focus notifications can arrive while EditableText is applying an input
    // update. Rebuild on the next frame so the draft listener remains
    // synchronous and the two-line transition never races the IME.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) setState(() {});
    });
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

  Future<void> _loadHistory() async {
    final api = ref.read(apiClientProvider);
    if (api == null) return;
    if (mounted) {
      setState(() {
        _historyLoaded = false;
        _historyError = null;
      });
    }
    try {
      final events = await api.getHistory(
        widget.sessionId,
        fromMs: 0,
        limit: 1000,
      );
      if (!mounted) return;
      for (final env in events) {
        _ingest(env);
      }
    } catch (e) {
      debugPrint('[detail session ${widget.sessionId}] history failed: $e');
      _historyError = e.toString();
    }
    if (mounted) {
      setState(() => _historyLoaded = true);
      // 历史加载完,自动 scroll 到底(看最新一条)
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
    final shouldShow = _scrollCtrl.position.extentAfter > _bottomThreshold;
    if (shouldShow == _showScrollToBottom || !mounted) return;
    setState(() {
      _showScrollToBottom = shouldShow;
      if (!shouldShow) _newMessages = false;
    });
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
        if (env.type == 'stream.missed') {
          unawaited(_reconcileAfterMissedStream());
          return;
        }
        if (env.sessionId != widget.sessionId) return;
        // Only semantic events handled by the transcript reducer need a frame.
        const immediate = {
          'session.status',
          'session.exited',
          'session.mode_changed',
          'session.turn_finished',
          'ask_user_question',
          'plan_proposed',
          'interaction.resolved',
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
      _meta['backend_key'],
      _liveStatus,
      _mode,
    );
    var message = false;
    for (final env in _pendingEvents) {
      final previous = _transcriptRevision;
      _ingest(env, live: true);
      if (env.type == 'message' && previous != _transcriptRevision) {
        message = true;
      }
    }
    _pendingEvents.clear();
    final changed = revision != _transcriptRevision;
    if (!changed &&
        before ==
            (
              _meta['title'],
              _meta['model'],
              _meta['backend_key'],
              _liveStatus,
              _mode,
            )) {
      return;
    }
    setState(() {
      if (_showScrollToBottom && message) _newMessages = true;
    });
    // 消费到新消息后按最新语义 seq 推进 seen(内部 try/catch 静默降级)。
    unawaited(_advanceSeen());
    if ((changed || before.$4 != _liveStatus) &&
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
      case 'meta':
        _meta = {
          ..._meta,
          for (final entry in env.payload.entries)
            if (entry.value != null) entry.key: entry.value,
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
        final incoming = _Item(
          key: 'm-${env.payload['id'] ?? env.ts}',
          type: 'message',
          ts: env.ts,
          payload: env.payload,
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
            _Item(key: old.key, type: old.type, ts: old.ts, payload: merged),
          );
        } else {
          _upsert(
            _Item(key: key, type: 'tool_use', ts: env.ts, payload: env.payload),
          );
        }
        break;
      case 'interaction.resolved':
        final requestId = env.payload['request_id'];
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
      case 'ask_user_question':
        // payload.question_id 唯一(bridge 形如 "tooluse_xxx-0",含 question 序号),
        // **不能**用 ts:bridge 一行 jsonl 多事件同毫秒 emit,ts 会冲突
        _upsert(
          _Item(
            key: 'ask-${env.payload['question_id'] ?? env.ts}',
            type: 'ask_user_question',
            ts: env.ts,
            payload: env.payload,
          ),
        );
        break;
      case 'plan_proposed':
        _upsert(
          _Item(
            key: 'plan-${env.payload['plan_id'] ?? env.ts}',
            type: 'plan_proposed',
            ts: env.ts,
            payload: env.payload,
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

  Future<void> _send() async {
    if (_modelBusy) return;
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
        .enqueue(sessionId: widget.sessionId, text: text);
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
    _inputCtrl.clear();
    ref.read(sessionDraftProvider.notifier).clear(widget.sessionId);
    _dismissKeyboard();
  }

  Future<void> _interrupt() async {
    if (_interrupting) return;
    final api = ref.read(apiClientProvider);
    if (api == null) return;
    setState(() => _interrupting = true);
    try {
      await api.interruptSession(widget.sessionId);
    } catch (error) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Could not stop the agent: $error')),
        );
      }
    } finally {
      if (mounted) setState(() => _interrupting = false);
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
      await _appChannel.invokeMethod<bool>('openSettings');
    } on MissingPluginException {
      // Non-iOS platforms may not register kode/app openSettings.
    }
  }

  Future<void> _chooseModel(String backendKey, String currentModel) async {
    if (_modelBusy) return;
    final api = ref.read(apiClientProvider);
    if (api == null) return;
    setState(() => _modelBusy = true);
    try {
      final selected = await showModalBottomSheet<String>(
        context: context,
        isScrollControlled: true,
        showDragHandle: true,
        builder: (_) => SessionModelSheet(
          currentModel: currentModel,
          load: () => api.listModels(backendKey),
        ),
      );
      if (!mounted ||
          selected == null ||
          selected == currentModel ||
          !identical(api, ref.read(apiClientProvider))) {
        return;
      }
      await api.setModel(widget.sessionId, selected);
      if (!mounted || !identical(api, ref.read(apiClientProvider))) return;
      // Model metadata arrives from the desktop; never replace it with an alias.
      ref.invalidate(sessionsProvider);
    } catch (error) {
      if (mounted && identical(api, ref.read(apiClientProvider))) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text('Model switch failed: $error')));
      }
    } finally {
      if (mounted) setState(() => _modelBusy = false);
    }
  }

  Future<void> _switchMode(String desired) async {
    if (_modeBusy) return;
    final api = ref.read(apiClientProvider);
    if (api == null) return;
    setState(() => _modeBusy = true);
    try {
      final reached = await api.setMode(widget.sessionId, desired);
      if (mounted) setState(() => _mode = reached);
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text('mode switch failed: $e')));
      }
    } finally {
      if (mounted) setState(() => _modeBusy = false);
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

  Future<void> _sessionActions(String title, String? cwd, String status) async {
    final action = await showModalBottomSheet<String>(
      context: context,
      showDragHandle: true,
      builder: (ctx) => SafeArea(
        child: ListView(
          shrinkWrap: true,
          children: [
            ListTile(title: Text(title), subtitle: Text(status)),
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
    final model = metaModel.isNotEmpty ? metaModel : summary?.model ?? '';
    final summaryTitle = summary?.title ?? '';
    final displayTitle = metaTitle.isNotEmpty
        ? metaTitle
        : (summaryTitle.isNotEmpty ? summaryTitle : 'Untitled session');
    final cwd = summary?.cwd?.trim();
    final sessionStatus = _liveStatus ?? summary?.status ?? 'starting';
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
    final running = sessionStatus == 'busy';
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
      sessions: sessionList,
      incomingTexts: _cachedIncomingTexts,
    );
    final entries = _cachedEntries;

    return GlassScaffold(
      resizeToAvoidBottomInset: false,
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
                    radius: 28,
                    blur: false,
                    floating: true,
                    subtle: true,
                    child: IconButton(
                      constraints: const BoxConstraints.tightFor(
                        width: 44,
                        height: 44,
                      ),
                      tooltip: MaterialLocalizations.of(
                        context,
                      ).backButtonTooltip,
                      onPressed: () => Navigator.of(context).maybePop(),
                      icon: const Icon(
                        Icons.arrow_back_ios_new_rounded,
                        size: 20,
                      ),
                    ),
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: InkWell(
                      onTap: () =>
                          _sessionActions(displayTitle, cwd, sessionStatus),
                      child: _SessionHeaderTitle(
                        session: summary,
                        backendKey: backendKey,
                        title: displayTitle,
                        status: sessionStatus,
                        cwd: cwd,
                      ),
                    ),
                  ),
                  GlassSurface(
                    radius: 28,
                    blur: false,
                    floating: true,
                    child: IconButton(
                      tooltip: 'Session info and actions',
                      onPressed: () =>
                          _sessionActions(displayTitle, cwd, sessionStatus),
                      icon: const Icon(Icons.more_horiz_rounded),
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
          aboveComposer: SessionSubagentsBar(
            items: subagentItemsFor(
              summary,
              widget.sessionId,
              related,
              fromHistory: _cachedHistorySubagents,
            ),
            onOpenSession: _openChildSession,
          ),
          composer: GlassSurface(
            key: const ValueKey('session-floating-composer'),
            radius: 32,
            blur: false,
            floating: true,
            prominent: true,
            child: _buildInput(
              backendIdentity(backendKey).label,
              permissionModes: summary?.permissionModes,
              permissionMode: summary?.permissionMode,
              working: sessionStatus == 'busy',
              model: model,
              onModelTap: sessionStatus == 'idle' && !_modelBusy
                  ? () => _chooseModel(
                      summary?.runtimeBackendKey ?? backendKey,
                      model,
                    )
                  : null,
            ),
          ),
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
                          onPressed: _loadHistory,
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
                    onRefresh: _loadHistory,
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
                      findChildIndexCallback: _cachedFindChildIndex,
                      itemBuilder: (_, i) {
                        return KeyedSubtree(
                          key: ValueKey(entries[i].key),
                          child: _buildEntry(
                            entries[i],
                            backendKey: backendKey,
                            outboundMessages: queuedMessages,
                            relay: relay,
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
  }) {
    switch (entry) {
      case ItemEntry():
        return _buildItem(
          _items[entry.index],
          backendKey: backendKey,
          outboundMessages: outboundMessages,
          relay: relay,
          turnDurationMs: entry.turnDurationMs,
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
    Directory? directory;
    try {
