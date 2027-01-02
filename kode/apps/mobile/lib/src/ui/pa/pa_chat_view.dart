/// Real-time streaming chat view for the PA Unified Hub `对话` tab.
///
/// Reuses the existing session history API (`/api/v1/sessions/:id/events`),
/// WebSocket `eventStreamProvider`, turn/tool folding (`transcript_turns.dart`,
/// `transcript_widgets.dart`), Markdown rendering, and frosted glass model
/// selector (`SessionModelSheet`).
library;

import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_markdown_plus/flutter_markdown_plus.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';
import 'package:url_launcher/url_launcher.dart';

import '../../api/api_client.dart';
import '../../protocol/attachments.dart';
import '../../storage/attachment_previews.dart';
import '../sessions/attachment_views.dart';
import '../sessions/composer_attachments.dart';
import '../sessions/markdown_image.dart';
import '../sessions/session_file_opener.dart';
import '../../l10n/app_strings.dart';
import '../../protocol/pa.dart';
import '../../protocol/protocol.dart';
import '../../protocol/session_setup.dart';
import '../../state/model_quotas.dart';
import '../../state/pa_providers.dart';
import '../../state/providers.dart';
import '../glass.dart';
import '../sessions/backend_identity.dart';
import '../sessions/session_glass_layout.dart';
import '../sessions/message_link.dart';
import '../sessions/message_markdown.dart';
import '../sessions/session_detail_screen.dart';
import '../sessions/session_relay_cards.dart';
import '../sessions/session_status.dart';
import '../sessions/speech_dictation.dart';
import '../sessions/speech_locale.dart';
import '../sessions/transcript_turns.dart';
import '../sessions/transcript_widgets.dart';
import '../sessions/voice_input_effects.dart';
import '../theme.dart';

import 'pa_entry_card.dart';
import 'pa_evolution_card.dart';
import 'pa_quote.dart';
import 'pa_system_input.dart';
import 'pa_runtime_sheet.dart';

class _PaTranscriptItem {
  final String key;
  final String type;
  final int ts;
  final Map<String, dynamic> payload;
  final int? sessionId;
  final String? nodeId;

  const _PaTranscriptItem({
    required this.key,
    required this.type,
    required this.ts,
    required this.payload,
    this.sessionId,
    this.nodeId,
  });
}

/// Pending `@partner` draft handed off from the PA Partners tab to Chat.
class PaMentionDraft {
  final int nonce;
  final String partnerName;
  final String deviceId;

  const PaMentionDraft({
    required this.nonce,
    required this.partnerName,
    required this.deviceId,
  });
}

typedef _PaMentionCandidate = ({
  PaPartnerSummary partner,
  PaDeviceSummary device,
});

class PaChatStreamView extends ConsumerStatefulWidget {
  const PaChatStreamView({
    super.key,
    this.contextProposal,
    this.onClearContextProposal,
    this.pendingMention,
    this.activityQuote,
    this.onMentionConsumed,
  });

  final PaProposal? contextProposal;
  final VoidCallback? onClearContextProposal;
  final PaMentionDraft? pendingMention;
  final PaQuote? activityQuote;
  final VoidCallback? onMentionConsumed;

  @override
  ConsumerState<PaChatStreamView> createState() => _PaChatStreamViewState();
}

class _PaChatStreamViewState extends ConsumerState<PaChatStreamView> {
  late final _mainFiles = ComposerAttachments(
    () => ref.read(apiClientProvider),
  );
  ComposerAttachments? _privateFiles;

  bool get _primaryOffline {
    final state = ref.read(paStateProvider).valueOrNull?.data;
    final primary = state?.paState.primaryDeviceId;
    return state != null &&
        state.devices.isNotEmpty &&
        !state.devices.any(
          (device) =>
              device.online && (primary == null || primary == device.deviceId),
        );
  }

  Future<void> _pickFiles(ComposerAttachments files) async {
    final picked = await pickComposerAttachments(
      context,
      limit: files.remaining,
    );
    if (!mounted || files != (_privateFiles ?? _mainFiles)) return;
    final error = await files.addAll(picked);
    if (mounted && error != null) {
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(error)));
    }
  }

  static const double _bottomThreshold = 60;
  static const int _historyLimit = 1000;

  final TextEditingController _chatCtrl = TextEditingController();
  PaQuote? _quote;
  void _attachActivity() {
    final quote = widget.activityQuote;
    if (quote == null) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || ref.read(paIncognitoProvider) != null) return;
      setState(() => _quote = quote);
      _chatFocus.requestFocus();
    });
  }
  final FocusNode _chatFocus = FocusNode();
  final ScrollController _scrollCtrl = ScrollController();
  final MessageMarkdownCache _markdownCache = MessageMarkdownCache();
  late final SpeechDictationController _dictation;

  final List<_PaTranscriptItem> _items = <_PaTranscriptItem>[];
  final Map<String, int> _byKey = <String, int>{};
  final Set<String> _expanded = <String>{};
  final List<Envelope> _pendingEvents = <Envelope>[];

  int? _boundSessionId;
  SessionDto? _fetchedSession;
  Map<String, dynamic> _meta = const {};
  String? _liveStatus;
  String? _defaultBackendKey;
  Map<String, String> _backendLabels = const {};
  bool _loadingDefaultBackend = false;
  bool _historyLoaded = false;
  bool _reloadingAfterMiss = false;
  bool _sending = false;
  bool _running = false;
  String _mainDraft = '';
  double? _savedOffset;
  PaCompactStatus? _compact;
  final _privateEntries = <PaChatEntry>[];
  bool _modelSheetOpen = false;
  bool _modelApplying = false;
  bool _showScrollToBottom = false;
  int _transcriptRevision = 0;
  int _bindGeneration = 0;
  int? _lastConsumedMentionNonce;
  String? _targetDeviceId;
  bool _mentionMenuOpen = false;
  bool _mentionManual = false;
  String _mentionQuery = '';
  int? _mentionStartOffset;
  int? _mentionEndOffset;

  ProviderSubscription<AsyncValue<Envelope>>? _wsSub;
  Timer? _liveFlushTimer;

  bool get _listening => _dictation.listening;
  String? get _speechError => _dictation.error;
  SpeechInputLanguage get _speechLanguage => _dictation.language;

  @override
  void initState() {
    super.initState();
    _attachActivity();
    _dictation = SpeechDictationController(
      engine: ref.read(speechDictationEngineProvider)(),
      onTranscript: _applySpeechTranscript,
    )..addListener(_onDictationChanged);
    _chatCtrl.addListener(_onComposerChanged);
    _scrollCtrl.addListener(_handleScroll);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      _subscribeLive();
      final activeId = ref.read(paVisibleSessionProvider);
      if (activeId != null) {
        _bindSession(activeId);
      } else {
        unawaited(_probeDefaultBackend());
      }
      _consumePendingMentionIfNeeded();
    });
  }

  @override
  void didUpdateWidget(covariant PaChatStreamView oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.activityQuote != widget.activityQuote) _attachActivity();
    if (widget.pendingMention != null &&
        widget.pendingMention!.nonce != _lastConsumedMentionNonce) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) _consumePendingMentionIfNeeded();
      });
    }
  }

  @override
  void dispose() {
    _dictation.removeListener(_onDictationChanged);
    _dictation.dispose();
    _chatCtrl.removeListener(_onComposerChanged);
    _scrollCtrl.removeListener(_handleScroll);
    _wsSub?.close();
    _liveFlushTimer?.cancel();
    _pendingEvents.clear();
    _mainFiles.dispose();
    _privateFiles?.dispose();
    _chatCtrl.dispose();
    _chatFocus.dispose();
    _scrollCtrl.dispose();
    super.dispose();
  }

  void _onDictationChanged() {
    if (mounted) setState(() {});
  }

  void _applySpeechTranscript(String text) {
    if (!mounted) return;
    _chatCtrl.value = TextEditingValue(
      text: text,
      selection: TextSelection.collapsed(offset: text.length),
    );
  }

  Future<void> _toggleSpeech() async {
    unawaited(HapticFeedback.selectionClick());
    await _dictation.toggle(_chatCtrl.text);
  }

  Future<void> _toggleSpeechLanguage() async {
    unawaited(HapticFeedback.selectionClick());
    await _dictation.switchLanguage(_chatCtrl.text);
  }

  void _handleScroll() {
    if (!_scrollCtrl.hasClients) return;
    final shouldShow = _scrollCtrl.position.pixels > _bottomThreshold;
    if (shouldShow != _showScrollToBottom && mounted) {
      setState(() => _showScrollToBottom = shouldShow);
    }
  }

  void _openTargetSession(int sessionId) {
    final router = GoRouter.maybeOf(context);
    if (router != null) {
      unawaited(router.push('/sessions/$sessionId'));
      return;
    }
    unawaited(
      Navigator.of(context).push(
        MaterialPageRoute<void>(
          builder: (_) => SessionDetailScreen(sessionId: sessionId),
        ),
      ),
    );
  }

  void _consumePendingMentionIfNeeded() {
    final draft = widget.pendingMention;
    if (draft == null || draft.nonce == _lastConsumedMentionNonce) return;
    _lastConsumedMentionNonce = draft.nonce;
    final token = '@${draft.partnerName} ';
    final current = _chatCtrl.text;
    final nextText = current.trim().isEmpty
        ? token
        : (current.startsWith(token) ? current : '$token${current.trimLeft()}');
    setState(() {
      _targetDeviceId = draft.deviceId;
      _mentionMenuOpen = false;
      _mentionManual = false;
      _mentionQuery = '';
      _mentionStartOffset = null;
      _mentionEndOffset = null;
      _chatCtrl.value = TextEditingValue(
        text: nextText,
        selection: TextSelection.collapsed(offset: nextText.length),
      );
    });
    _chatFocus.requestFocus();
    widget.onMentionConsumed?.call();
  }

  void _onComposerChanged() {
    final text = _chatCtrl.text;
    _dictation.onUserTextChanged(text);
    final selection = _chatCtrl.selection;
    final cursor = selection.isValid && selection.isCollapsed
        ? selection.baseOffset
        : text.length;
    final safeCursor = cursor.clamp(0, text.length);
    final beforeCursor = text.substring(0, safeCursor);
    final atIndex = beforeCursor.lastIndexOf('@');
    if (atIndex >= 0) {
      final validPrefix =
          atIndex == 0 || RegExp(r'\s').hasMatch(beforeCursor[atIndex - 1]);
      final query = beforeCursor.substring(atIndex + 1);
      final hasWhitespace = RegExp(r'\s').hasMatch(query);
      if (validPrefix && !hasWhitespace) {
        if (!_mentionMenuOpen ||
            _mentionQuery != query ||
            _mentionStartOffset != atIndex ||
            _mentionEndOffset != safeCursor) {
          setState(() {
            _mentionMenuOpen = true;
            _mentionManual = false;
            _mentionQuery = query;
            _mentionStartOffset = atIndex;
            _mentionEndOffset = safeCursor;
          });
        }
        return;
      }
    }
    if (_mentionMenuOpen && !_mentionManual) {
      setState(() {
        _mentionMenuOpen = false;
        _mentionQuery = '';
        _mentionStartOffset = null;
        _mentionEndOffset = null;
      });
    }
  }

  void _toggleMentionPicker() {
    setState(() {
      if (_mentionMenuOpen) {
        _mentionMenuOpen = false;
        _mentionManual = false;
        _mentionQuery = '';
        _mentionStartOffset = null;
        _mentionEndOffset = null;
      } else {
        _mentionMenuOpen = true;
        _mentionManual = true;
        _mentionQuery = '';
        _mentionStartOffset = null;
        _mentionEndOffset = null;
      }
    });
    if (_mentionMenuOpen) {
      _chatFocus.requestFocus();
    }
  }

  void _insertMention(_PaMentionCandidate candidate) {
    final insert = '@${candidate.partner.name} ';
    final text = _chatCtrl.text;
    late final String nextText;
    late final int nextCursor;
    if (_mentionStartOffset != null &&
        _mentionEndOffset != null &&
        _mentionStartOffset! >= 0 &&
        _mentionEndOffset! <= text.length &&
        _mentionStartOffset! <= _mentionEndOffset!) {
      nextText = text.replaceRange(
        _mentionStartOffset!,
        _mentionEndOffset!,
        insert,
      );
      nextCursor = _mentionStartOffset! + insert.length;
    } else {
      final sel = _chatCtrl.selection;
      final start = sel.isValid ? sel.start.clamp(0, text.length) : text.length;
      final end = sel.isValid ? sel.end.clamp(0, text.length) : text.length;
      final needsLeadingSpace =
          start > 0 && !RegExp(r'\s').hasMatch(text[start - 1]);
      final replacement = needsLeadingSpace ? ' $insert' : insert;
      nextText = text.replaceRange(start, end, replacement);
      nextCursor = start + replacement.length;
    }
    setState(() {
      _targetDeviceId = candidate.device.deviceId;
      _mentionMenuOpen = false;
      _mentionManual = false;
      _mentionQuery = '';
      _mentionStartOffset = null;
      _mentionEndOffset = null;
      _chatCtrl.value = TextEditingValue(
        text: nextText,
        selection: TextSelection.collapsed(offset: nextCursor),
      );
    });
    _chatFocus.requestFocus();
  }

  List<_PaMentionCandidate> _filteredMentionCandidates(
    List<PaDeviceSummary> devices,
  ) {
    final all = <_PaMentionCandidate>[];
    final sortedDevices = [...devices]
      ..sort((a, b) => (b.online ? 1 : 0).compareTo(a.online ? 1 : 0));
    for (final device in sortedDevices) {
      for (final partner in device.partners) {
        all.add((partner: partner, device: device));
      }
    }
    final query = _mentionQuery.trim().toLowerCase();
    if (query.isEmpty) return all;
    return all
        .where(
          (item) =>
              item.partner.name.toLowerCase().contains(query) ||
              item.partner.botId.toLowerCase().contains(query) ||
              (item.partner.tagline?.toLowerCase().contains(query) ?? false) ||
              item.device.displayName.toLowerCase().contains(query),
        )
        .toList(growable: false);
  }

  Future<void> _probeDefaultBackend() async {
    if (_loadingDefaultBackend || _defaultBackendKey != null) return;
    final api = ref.read(apiClientProvider);
    if (api == null) return;
    _loadingDefaultBackend = true;
    try {
      final catalogue = await api.listBackends();
      if (!mounted || !identical(api, ref.read(apiClientProvider))) return;
      final resolved = catalogue.backends.isNotEmpty
          ? catalogue.backends.first.key
          : null;
      final labels = <String, String>{
        for (final backend in catalogue.backends)
          if (backend.label.trim().isNotEmpty && backend.label != backend.key)
            backend.key: backend.label.trim(),
      };
      if ((resolved != null && resolved.isNotEmpty) || labels.isNotEmpty) {
        setState(() {
          if (resolved != null && resolved.isNotEmpty) {
            _defaultBackendKey = resolved;
          }
          if (labels.isNotEmpty) _backendLabels = labels;
        });
      }
    } catch (_) {
      // Optional best-effort probe for pre-session model selection.
    } finally {
      _loadingDefaultBackend = false;
    }
  }

  void _bindSession(int? sessionId) {
    if (_boundSessionId == sessionId) return;
    _bindGeneration++;
    _liveFlushTimer?.cancel();
    _liveFlushTimer = null;
    _pendingEvents.clear();
    setState(() {
      _quote = null;
      _boundSessionId = sessionId;
      _compact = null;
      _items.clear();
      _byKey.clear();
      _expanded.clear();
      _meta = const {};
      _liveStatus = null;
      _fetchedSession = null;
      _historyLoaded = false;
      _transcriptRevision++;
    });
    if (sessionId == null) {
      unawaited(_probeDefaultBackend());
      return;
    }
    unawaited(_loadSessionData(sessionId, _bindGeneration, followLatest: true));
  }

  Future<void> _loadSessionData(
    int sessionId,
    int generation, {
    bool followLatest = false,
  }) async {
    final api = ref.read(apiClientProvider);
    if (api == null) return;

    Future<void> loadMeta() async {
      try {
        final dto = await api.getSession(sessionId);
        if (!mounted || generation != _bindGeneration) return;
        setState(() {
          _fetchedSession = dto;
          if (dto.model.isNotEmpty) {
            _meta = {
              ..._meta,
              'model': dto.model,
              if (dto.reasoningEffort != null)
                'reasoning_effort': dto.reasoningEffort,
              'backend_key': dto.runtimeBackendKey ?? dto.backendKey,
            };
          }
        });
      } catch (_) {
        // Best effort: sessionsProvider or live meta events may supply it.
      }
    }

    Future<void> loadHistory() async {
      try {
        final events = await api.getHistory(
          sessionId,
          fromMs: 0,
          limit: _historyLimit,
        );
        if (!mounted || generation != _bindGeneration) return;
        for (final env in events) {
          _ingest(env);
        }
      } catch (_) {
        // Keep streaming live even if history fetch fails transiently.
      }
      if (!mounted || generation != _bindGeneration) return;
      setState(() {
        _historyLoaded = true;
      });
      if (_savedOffset != null && ref.read(paIncognitoProvider) == null) {
        final offset = _savedOffset!;
        _savedOffset = null;
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (mounted && _scrollCtrl.hasClients) {
            _scrollCtrl.jumpTo(
              offset.clamp(0.0, _scrollCtrl.position.maxScrollExtent),
            );
          }
        });
      } else if (followLatest) {
        _scrollToBottom(animate: false);
      }
    }

    await Future.wait([loadMeta(), loadHistory()]);
  }

  void _subscribeLive() {
    _wsSub?.close();
    _wsSub = ref.listenManual<AsyncValue<Envelope>>(eventStreamProvider, (
      _,
      ev,
    ) {
      ev.whenData((env) {
        if (!mounted) return;
        final sessionId = _boundSessionId;
        if (sessionId == null) return;
        if (env.type == 'stream.missed') {
          unawaited(_reconcileAfterMissedStream(sessionId));
          return;
        }
        if (env.sessionId != sessionId) return;
        if (env.type == 'pa.compact_status') {
          setState(() => _compact = PaCompactStatus.fromJson(env.payload));
          return;
        }
        if (env.type == 'session.updated' ||
            env.type == 'session.turn_finished') {
          unawaited(_refreshQueue(sessionId));
        }
        const immediate = {
          'session.created',
          'session.updated',
          'session.status',
          'session.exited',
          'session.turn_finished',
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

  Future<void> _reconcileAfterMissedStream(int sessionId) async {
    if (_reloadingAfterMiss || !mounted) return;
    _reloadingAfterMiss = true;
    try {
      await _loadSessionData(sessionId, _bindGeneration);
    } finally {
      _reloadingAfterMiss = false;
    }
  }

  void _flushLive() {
    _liveFlushTimer?.cancel();
    _liveFlushTimer = null;
    if (!mounted || _pendingEvents.isEmpty) return;
    final pinned =
        !_scrollCtrl.hasClients ||
        _scrollCtrl.position.pixels <= _bottomThreshold;
    final revisionBefore = _transcriptRevision;
    final statusBefore = _liveStatus;
    final modelBefore = (_meta['model'], _meta['reasoning_effort']);
    for (final env in _pendingEvents) {
      _ingest(env, live: true);
    }
    _pendingEvents.clear();
    if (revisionBefore == _transcriptRevision &&
        statusBefore == _liveStatus &&
        modelBefore == (_meta['model'], _meta['reasoning_effort'])) {
      return;
    }
    setState(() {});
    if (pinned) {
      _scrollToBottom(animate: false);
    }
  }

  void _ingest(Envelope env, {bool live = false}) {
    switch (env.type) {
      case 'pa.compact_status':
        _compact = PaCompactStatus.fromJson(env.payload);
        return;
      case 'session.created':
      case 'session.updated':
        _meta = {
          ..._meta,
          if (env.payload['model'] != null) 'model': env.payload['model'],
          if (env.payload.containsKey('reasoning_effort'))
            'reasoning_effort': env.payload['reasoning_effort'],
          if (env.payload['backend_key'] != null)
            'backend_key': env.payload['backend_key'],
        };
        break;
      case 'meta':
        _meta = {
          ..._meta,
          if (env.nodeId != null && env.nodeId!.trim().isNotEmpty)
            'node_id': env.nodeId!.trim(),
          for (final entry in env.payload.entries)
            if (entry.value != null || entry.key == 'reasoning_effort')
              entry.key: entry.value,
        };
        break;
      case 'message':
        final rawRole = env.payload['role'];
        final rawText = env.payload['text'] as String? ?? '';
        final event = rawRole == 'user'
            ? parsePaSystemInput(rawText, env.payload)
            : null;
        final prevWasReview = _items.isNotEmpty &&
            _items.last.type == 'message' &&
            _items.last.payload['pa_event'] != null;
        final diagReply = rawRole != 'user' &&
            env.payload['streaming'] != true &&
            isPaBackgroundDiagnosticReply(
              rawText,
              prevWasReview: prevWasReview,
            );
        final incoming = _PaTranscriptItem(
          key: 'm-${env.payload['id'] ?? env.ts}',
          type: 'message',
          ts: env.ts,
          payload: event?.kind != null
              ? {'role': 'user', 'pa_event': event}
              : diagReply
              ? {
                  'role': 'assistant',
                  'pa_event': (
                    text: summarizePaBackgroundDiagnostic(rawText),
                    kind: 'background_diagnostic',
                    partner: '',
                    reason: '',
                    raw: rawText.trim(),
                  ),
                }
              : visibleMessagePayload({
                  ...env.payload,
                  if (event != null) 'text': event.text,
                }),
          sessionId: env.sessionId,
          nodeId: env.nodeId,
        );
        if (incoming.payload['role'] == 'user' &&
            incoming.payload['text'] == '' &&
            incoming.payload['relay'] == null) {
          break;
        }
        _upsert(incoming);
        break;
      case 'tool_use':
        final id =
            (env.payload['id'] ?? env.payload['tool_use_id']) as String? ??
            'tu-${env.ts}';
        final key = 't-$id';
        final existing = _byKey[key];
        if (existing != null) {
          final old = _items[existing];
          final merged = <String, dynamic>{...old.payload};
          env.payload.forEach((k, v) {
            if (v != null) merged[k] = v;
          });
          _replaceItem(
            existing,
            _PaTranscriptItem(
              key: old.key,
              type: old.type,
              ts: old.ts,
              payload: sessionToolPayload(merged),
            ),
          );
        } else {
          _upsert(
            _PaTranscriptItem(
              key: key,
              type: 'tool_use',
              ts: env.ts,
              payload: sessionToolPayload(env.payload),
            ),
          );
        }
        break;
      case 'task_create':
        _upsert(
          _PaTranscriptItem(
            key: 'task-${env.payload['id'] ?? env.ts}',
            type: 'task_create',
            ts: env.ts,
            payload: Map<String, dynamic>.from(env.payload),
          ),
        );
        break;
      case 'task_update':
        final tid = env.payload['id'];
        final key = 'task-${tid ?? env.ts}';
        final at = _byKey[key];
        if (at != null) {
          final old = _items[at];
          final merged = <String, dynamic>{...old.payload};
          if (env.payload['status'] != null) {
            merged['status'] = env.payload['status'];
          }
          _replaceItem(
            at,
            _PaTranscriptItem(
              key: old.key,
              type: old.type,
              ts: old.ts,
              payload: merged,
            ),
          );
        } else {
          _upsert(
            _PaTranscriptItem(
              key: 'task-update-${tid ?? env.ts}',
              type: 'task_update',
              ts: env.ts,
              payload: Map<String, dynamic>.from(env.payload),
            ),
          );
        }
        break;
      case 'session.status':
        if (live) {
          final status = env.payload['status'] as String?;
          if (status != null) _liveStatus = status;
        }
        break;
      case 'session.exited':
        if (live) _liveStatus = 'exited';
        break;
    }
  }

  void _replaceItem(int index, _PaTranscriptItem item) {
    final old = _items[index];
    if (old.key == item.key &&
        old.type == item.type &&
        old.ts == item.ts &&
        old.sessionId == item.sessionId &&
        old.nodeId == item.nodeId &&
        protocolValuesEqual(old.payload, item.payload)) {
      return;
    }
    _items[index] = item;
    _transcriptRevision++;
  }

  void _upsert(_PaTranscriptItem item) {
    final at = _byKey[item.key];
    if (at != null) {
      _replaceItem(at, item);
      return;
    }
    var i = _items.length;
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

  void _reindexItems() {
    _transcriptRevision++;
    _byKey.clear();
    for (var i = 0; i < _items.length; i++) {
      _byKey[_items[i].key] = i;
    }
  }

  void _scrollToBottom({bool animate = true}) {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !_scrollCtrl.hasClients) return;
      const target = 0.0;
      if (animate) {
        unawaited(
          _scrollCtrl.animateTo(
            target,
            duration: const Duration(milliseconds: 180),
            curve: Curves.easeOut,
          ),
        );
      } else {
        _scrollCtrl.jumpTo(target);
      }
    });
  }

  Future<void> _refreshQueue(int id) async {
    try {
      final dto = await ref.read(apiClientProvider)?.getSession(id);
      if (mounted && id == _boundSessionId && dto != null) {
        setState(() => _fetchedSession = dto);
      }
    } catch (_) {}
  }

  Future<void> _queueAction(int id, QueuedInput item, String action) async {
    final api = ref.read(apiClientProvider);
    if (api == null) return;
    try {
      if (action == 'remove') {
        await api.removeQueuedMessage(id, item.id);
      } else if (action == 'steer') {
        await api.steerQueuedMessage(id, item.id);
      } else {
        var value = parsePaQueueItem(item).text;
        final text = await showDialog<String>(
          context: context,
          builder: (ctx) => AlertDialog(
            content: TextFormField(
              initialValue: value,
              onChanged: (v) => value = v,
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(ctx, value),
                child: Text(MaterialLocalizations.of(ctx).okButtonLabel),
              ),
            ],
          ),
        );
        if (text == null || text.trim().isEmpty) return;
        await api.editQueuedMessage(id, item.id, text);
      }
      if (mounted) await _refreshQueue(id);
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text('$e')));
      }
    }
  }

  Future<void> _sendMessage({bool steer = false}) async {
    if (_listening) {
      await _dictation.stop();
    }
    if (!mounted) return;
    final draft = _chatCtrl.text.trim();
    final quote = _quote;
    final generation = _bindGeneration;
    final text = quote?.prepend(draft) ?? draft;
    final privateId = ref.read(paIncognitoProvider);
    final files = privateId == null ? _mainFiles : _privateFiles;
    if (files != null &&
        !files.isEmpty &&
        privateId == null &&
        _primaryOffline) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(AppStrings.of(context).paAttachmentsOffline)),
      );
      return;
    }
    if (files == null ||
        (draft.isEmpty && files.isEmpty) ||
        _sending ||
        files.uploading ||
        files.failed) {
      return;
    }
    final attachments = files.references;
    final mode = _running ? (steer ? 'steer' : 'queue') : null;
    final contextProposal = widget.contextProposal;
    final targetDeviceId = _targetDeviceId;
    final preferred = ref.read(paPreferredModelProvider);
    setState(() {
      _sending = true;
      _targetDeviceId = null;
      _mentionMenuOpen = false;
      _mentionManual = false;
      _mentionQuery = '';
      _mentionStartOffset = null;
      _mentionEndOffset = null;
      _quote = null;
      _chatCtrl.clear();
    });
    if (privateId == null) widget.onClearContextProposal?.call();
    _scrollToBottom();
    void restoreDraft() {
      if (!mounted || generation != _bindGeneration ||
          ref.read(paIncognitoProvider) != privateId || _chatCtrl.text.isNotEmpty || _quote != null) {
        return;
      }
      _chatCtrl.text = draft;
      _quote = quote;
    }
    try {
      if (privateId != null) {
        await ref
            .read(apiClientProvider)!
            .sendIncognito(privateId, text, mode, attachments: attachments);
        if (mounted && ref.read(paIncognitoProvider) == privateId) {
          files.commit(privateId);
          setState(
            () => _privateEntries.add(
              PaChatEntry(
                clientMsgId: ApiClient.newRequestId(),
                text: [
                  text,
                  for (final file in attachments)
                    'Attached file: ${file["path"]}',
                ].where((v) => v != '').join('\n'),
                status: 'dispatched',
                createdAt: DateTime.now(),
                sessionId: privateId,
              ),
            ),
          );
        }
        return;
      }
      final receipt = await ref
          .read(paChatProvider.notifier)
          .send(
            attachments: attachments,
            mode: mode,
            text: text,
            sessionId: _boundSessionId,
            contextProposal: contextProposal,
            targetDeviceId: targetDeviceId,
            backendKey: _boundSessionId == null ? preferred?.backendKey : null,
            model: _boundSessionId == null ? preferred?.model : null,
            reasoningEffort: _boundSessionId == null
                ? preferred?.reasoningEffort
                : null,
          );
      if (receipt == null) restoreDraft();
      if (mounted && receipt != null && attachments.isNotEmpty) {
        files.commit(receipt.sessionId ?? 0);
      }
      if (mounted && receipt?.sessionId != null) {
        if (ref.read(paIncognitoProvider) == null) {
          _bindSession(receipt!.sessionId);
        }
        if (receipt!.steerFallback) {
          ScaffoldMessenger.of(context).showSnackBar(
            SnackBar(content: Text(AppStrings.of(context).paSteerFallback)),
          );
        }
        if (mode != null) unawaited(_refreshQueue(receipt.sessionId!));
      }
    } on ApiException catch (error) {
      restoreDraft();
      if (!mounted) return;
      final s = AppStrings.of(context);
      final message = ApiClient.isPaUnsupportedError(error)
          ? s.paUnsupportedShort
          : error.detail.isNotEmpty
          ? error.detail
          : error.error;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(message)));
    } catch (error) {
      restoreDraft();
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text('$error')));
    } finally {
      if (mounted) setState(() => _sending = false);
    }
  }

  String? _displayBackendLabel(String? backendKey) {
    final trimmed = backendKey?.trim() ?? '';
    if (trimmed.isEmpty) return null;
    final fromCatalogue = _backendLabels[trimmed];
    if (fromCatalogue != null && fromCatalogue.isNotEmpty) {
      return fromCatalogue;
    }
    return backendIdentity(trimmed).label;
  }

  Future<void> _chooseRuntime({
    bool showBackends = false,
    required int? activeSessionId,
    required String? resolvedBackendKey,
    required String currentModel,
    required String? currentEffort,
  }) async {
    if (_modelSheetOpen || _modelApplying) return;
    final api = ref.read(apiClientProvider);
    if (api == null) return;
    unawaited(ref.read(modelQuotasProvider.notifier).load(api));
    _modelSheetOpen = true;
    try {
      Future<BackendCatalogue> loadBackendsAndCache() async {
        final catalogue = await api.listBackends();
        if (mounted && identical(api, ref.read(apiClientProvider))) {
          final labels = <String, String>{
            for (final backend in catalogue.backends)
              if (backend.label.trim().isNotEmpty &&
                  backend.label != backend.key)
                backend.key: backend.label.trim(),
          };
          if (labels.isNotEmpty) {
            setState(() => _backendLabels = {..._backendLabels, ...labels});
          }
        }
        return catalogue;
      }

      if (!mounted || !identical(api, ref.read(apiClientProvider))) return;
      final selected = await showModalBottomSheet<PaRuntimeSelection>(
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
              child: PaRuntimeSheet(
                showBackends: showBackends,
                initialBackendKey: resolvedBackendKey,
                initialModel: currentModel,
                initialReasoningEffort: currentEffort,
                loadBackends: loadBackendsAndCache,
                loadModels: (backendKey) => api.listModels(backendKey),
                quotaForBackend: (backendKey) =>
                    ref.watch(activeQuotaProvider)?.forBackend(backendKey),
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

      if (selected.backendChanged) {
        setState(() => _modelApplying = true);
        final res = await ref
            .read(paStateProvider.notifier)
            .updateRuntime(
              backendKey: selected.backendKey,
              model: selected.model,
              reasoningEffort: selected.reasoningEffort,
            );
        if (!mounted || !identical(api, ref.read(apiClientProvider))) return;
        final nextBackend = res.backendKey ?? selected.backendKey;
        final nextModel = res.model ?? selected.model ?? '';
        setState(() {
          _defaultBackendKey = nextBackend;
          _meta = {
            ..._meta,
            'backend_key': nextBackend,
            if (nextModel.isNotEmpty) 'model': nextModel,
            'reasoning_effort': selected.reasoningEffort,
          };
        });
        if (res.sessionId != null) {
          _bindSession(res.sessionId);
        }
        if (res.rotated) {
          final s = AppStrings.of(context);
          final label = _displayBackendLabel(nextBackend) ?? nextBackend;
          ScaffoldMessenger.of(
            context,
          ).showSnackBar(SnackBar(content: Text(s.paRuntimeRotated(label))));
        }
      } else if (activeSessionId != null &&
          selected.model != null &&
          selected.model!.isNotEmpty) {
        setState(() => _modelApplying = true);
        await api.setModel(
          activeSessionId,
          selected.model!,
          reasoningEffort: selected.reasoningEffort,
        );
        if (!mounted || !identical(api, ref.read(apiClientProvider))) return;
        setState(() {
          _meta = {
            ..._meta,
            'model': selected.model!,
            'reasoning_effort': selected.reasoningEffort,
          };
          if (_fetchedSession != null) {
            _fetchedSession = _fetchedSession!.copyWith(
              model: selected.model!,
              reasoningEffort: selected.reasoningEffort,
              clearReasoningEffort: selected.reasoningEffort == null,
            );
          }
        });
        ref
            .read(sessionsProvider.notifier)
            .confirmModel(
              activeSessionId,
              selected.model!,
              selected.reasoningEffort,
            );
        ref.read(paPreferredModelProvider.notifier).state = (
          backendKey: selected.backendKey,
          model: selected.model!,
          reasoningEffort: selected.reasoningEffort,
        );
        unawaited(
          ref
              .read(paStateProvider.notifier)
              .syncRuntimeSilently(
                backendKey: selected.backendKey,
                model: selected.model,
                reasoningEffort: selected.reasoningEffort,
              ),
        );
      } else {
        ref.read(paPreferredModelProvider.notifier).state = (
          backendKey: selected.backendKey,
          model: selected.model ?? '',
          reasoningEffort: selected.reasoningEffort,
        );
        setState(() => _defaultBackendKey = selected.backendKey);
      }
    } catch (error) {
      if (mounted && identical(api, ref.read(apiClientProvider))) {
        final s = AppStrings.of(context);
        final message = ApiClient.isPaUnsupportedError(error)
            ? s.paRuntimeUnsupported
            : s.paModelSwitchFailed('$error');
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text(message)));
      }
    } finally {
      _modelSheetOpen = false;
      if (mounted && _modelApplying) setState(() => _modelApplying = false);
    }
  }

  /// Merges live session transcript items with local `PaChatEntry` items while
  /// preventing duplicate user bubbles when the live stream echoes a sent text.
  List<_PaTranscriptItem> _mergedItems(List<PaChatEntry> localEntries) {
    if (localEntries.isEmpty) return _items;
    final echoedUserCounts = <String, int>{};
    for (final item in _items) {
      if (item.type == 'message' && item.payload['role'] == 'user') {
        final normalized = (item.payload['text'] as String? ?? '').trim();
        if (normalized.isNotEmpty) {
          echoedUserCounts[normalized] =
              (echoedUserCounts[normalized] ?? 0) + 1;
        }
      }
    }
    final remaining = Map<String, int>.from(echoedUserCounts);
    final pendingLocal = <_PaTranscriptItem>[];
    for (final entry in localEntries) {
      final normalized = entry.text.trim();
      final echoedCount = remaining[normalized] ?? 0;
      if (echoedCount > 0 &&
          entry.status != 'queued_offline' &&
          entry.status != 'failed') {
        remaining[normalized] = echoedCount - 1;
        continue;
      }
      pendingLocal.add(
        _PaTranscriptItem(
          key: 'pa-local-${entry.clientMsgId}',
          type: 'message',
          ts: entry.createdAt.millisecondsSinceEpoch,
          sessionId: entry.sessionId,
          payload: {
            'role': 'user',
            'text': entry.text,
            'timestamp_ms': entry.createdAt.millisecondsSinceEpoch,
            'pa_local_status': entry.status,
            if (entry.contextProposalTitle != null)
              'pa_context_proposal_title': entry.contextProposalTitle,
            if (entry.errorText != null) 'pa_error_text': entry.errorText,
          },
        ),
      );
    }
    if (pendingLocal.isEmpty) return _items;
    return [..._items, ...pendingLocal];
  }

  void _toggleExpanded(String key) {
    setState(() {
      if (!_expanded.remove(key)) _expanded.add(key);
    });
  }

  String? _targetSessionNodeId(int sessionId) {
    final metaNode = (_meta['node_id'] as String?)?.trim();
    if (metaNode != null && metaNode.isNotEmpty) return metaNode;
    final state = ref.read(paStateProvider).valueOrNull?.data;
    if (state != null) {
      final key = '$sessionId';
      for (final device in state.devices) {
        for (final partner in device.partners) {
          if (partner.mainSessionId == key) {
            final node = partner.messagingNodeId?.trim();
            if (node != null && node.isNotEmpty) return node;
          }
        }
      }
    }
    return null;
  }

  Future<void> _openRemoteWorkspaceFile({
    required int? originSessionId,
    String? originNodeId,
    required String path,
    required String name,
    PreviewLines? lines,
    bool isDirectoryHint = false,
  }) async {
    final activeSessionId =
        _boundSessionId ?? ref.read(paVisibleSessionProvider);
    if (originSessionId == null || activeSessionId == null) {
      throw const FormatException(
        'Connect to the desktop to preview this file.',
      );
    }
    // Fail-closed: never silently open an attachment against a different
    // visible session than the message's originating session.
    if (originSessionId != activeSessionId) {
      throw const FormatException(
        'This attachment belongs to a different session and cannot be opened here.',
      );
    }
    final normalizedOriginNode = originNodeId?.trim();
    if (normalizedOriginNode != null && normalizedOriginNode.isNotEmpty) {
      final targetNode = _targetSessionNodeId(originSessionId);
      if (targetNode == null ||
          targetNode.isEmpty ||
          normalizedOriginNode != targetNode) {
        throw const FormatException(
          'This attachment belongs to a different device and cannot be opened here.',
        );
      }
    }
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
      sessionId: originSessionId,
      path: path,
      name: name,
      lines: lines,
      isDirectoryHint: isDirectoryHint,
      isStillActive: () =>
          mounted &&
          (_boundSessionId ?? ref.read(paVisibleSessionProvider)) ==
              originSessionId &&
          identical(ref.read(apiClientProvider), api),
      networkControllerFactory: factories?.network,
      fileControllerFactory: factories?.file,
    );
  }

  Future<void> _openRemoteAttachment(
    String path, {
    required int? originSessionId,
    String? originNodeId,
  }) async {
    final name = path.split(RegExp(r'[\\/]')).last;
    try {
      await _openRemoteWorkspaceFile(
        originSessionId: originSessionId,
        originNodeId: originNodeId,
        path: path,
        name: name.isEmpty ? path : name,
      );
    } catch (e) {
      if (mounted) showRemoteFileOpenError(context, e);
    }
  }

  Future<void> _openLink(
    String raw, {
    required int? originSessionId,
    String? originNodeId,
  }) async {
    try {
      final link = MessageLink.parse(raw);
      if (link is WebsiteLink) {
        await launchUrl(link.uri, mode: LaunchMode.externalApplication);
        return;
      }
      final file = link as WorkspaceFileLink;
      if (originSessionId == null ||
          (_boundSessionId ?? ref.read(paVisibleSessionProvider)) == null) {
        return;
      }
      await _openRemoteWorkspaceFile(
        originSessionId: originSessionId,
        originNodeId: originNodeId,
        path: file.path,
        name: file.name,
        lines: file.lines,
        isDirectoryHint: file.isDirectoryHint,
      );
    } catch (e) {
      if (mounted && (e is ApiException || e is FormatException)) {
        showRemoteFileOpenError(context, e);
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    ref.listen<int?>(paVisibleSessionProvider, (_, next) {
      if (next != _boundSessionId) {
        _bindSession(next);
      }
    });

    ref.listen<int?>(paIncognitoProvider, (old, next) {
      _quote = null;
      _privateFiles?.dispose();
      _privateFiles = null;
      if (next != null) {
        _mainDraft = _chatCtrl.text;
        _savedOffset = _scrollCtrl.hasClients ? _scrollCtrl.offset : 0;
        _chatCtrl.clear();
      } else {
        _privateEntries.clear();
        _chatCtrl.text = _mainDraft;
      }
    });
    final privateId = ref.watch(paIncognitoProvider);
    final files = privateId == null
        ? _mainFiles
        : (_privateFiles ??= ComposerAttachments(
            () => ref.read(apiClientProvider),
            privateId: privateId,
          ));
    final offlineCount = ref.watch(
      paStateProvider.select(
        (v) => v.valueOrNull?.data?.pendingInboxCount ?? 0,
      ),
    );
    final compact = privateId == null
        ? (_compact ??
              ref.watch(
                paStateProvider.select(
                  (v) => v.valueOrNull?.data?.compactStatus,
                ),
              ))
        : null;
    final activeSessionId = ref.watch(paVisibleSessionProvider);
    final localEntries = privateId == null
        ? ref.watch(paChatProvider)
        : _privateEntries;
    final preferred = ref.watch(paPreferredModelProvider);
    final paStateMeta = ref.watch(
      paStateProvider.select(
        (v) => (
          model: v.valueOrNull?.data?.paState.model ?? '',
          backendKey: v.valueOrNull?.data?.paState.backendKey,
        ),
      ),
    );
    final mentionCandidates = _mentionMenuOpen
        ? _filteredMentionCandidates(
            ref.watch(
              paStateProvider.select(
                (v) =>
                    v.valueOrNull?.data?.devices ?? const <PaDeviceSummary>[],
              ),
            ),
          )
        : const <_PaMentionCandidate>[];

    final summary = activeSessionId == null
        ? null
        : ref.watch(
            sessionsProvider.select((asyncValue) {
              final rows = asyncValue.valueOrNull;
              if (rows == null) return null;
              for (final item in rows) {
                if (item.id == activeSessionId) {
                  return (
                    model: item.model,
                    reasoningEffort: item.reasoningEffort,
                    runtimeBackendKey: item.runtimeBackendKey,
                    backendKey: item.backendKey,
                    status: item.status,
                  );
                }
              }
              return null;
            }),
          );
    final fetched = _fetchedSession;

    final activity = activeSessionId == null
        ? SessionActivity.idle
        : ref.watch(
            sessionActivityIndexProvider.select(
              (index) => index.of(activeSessionId, liveStatus: _liveStatus),
            ),
          );
    final hasStreamingAssistant = _items.any(
      (item) =>
          item.type == 'message' &&
          item.payload['role'] != 'user' &&
          item.payload['streaming'] == true,
    );
    final running =
        activity == SessionActivity.busy ||
        hasStreamingAssistant ||
        (_liveStatus ?? fetched?.status) == 'busy';
    _running = running;

    final metaModel = _meta['model'] as String? ?? '';
    final sessionModel = summary?.model ?? fetched?.model ?? '';
    final stateModel = paStateMeta.model;
    final model = activeSessionId != null
        ? (sessionModel.isNotEmpty
              ? sessionModel
              : (metaModel.isNotEmpty
                    ? metaModel
                    : (stateModel.isNotEmpty
                          ? stateModel
                          : (preferred?.model ?? ''))))
        : ((preferred?.model ?? '').isNotEmpty ? preferred!.model : stateModel);
    final effort = activeSessionId != null
        ? (summary?.reasoningEffort ??
              fetched?.reasoningEffort ??
              _meta['reasoning_effort'] as String? ??
              preferred?.reasoningEffort)
        : preferred?.reasoningEffort;
    final modelLabel = model.isEmpty
        ? s.paDefaultModel
        : (effort == null || effort.isEmpty
              ? model
              : '$model · ${ReasoningEffortOption.displayLabel(effort)}');
    final resolvedBackendKey = activeSessionId != null
        ? (summary?.runtimeBackendKey ??
              summary?.backendKey ??
              fetched?.runtimeBackendKey ??
              fetched?.backendKey ??
              _meta['backend_key'] as String? ??
              paStateMeta.backendKey ??
              preferred?.backendKey ??
              _defaultBackendKey)
        : (preferred?.backendKey ??
              paStateMeta.backendKey ??
              _defaultBackendKey);
    final backendLabel = _displayBackendLabel(resolvedBackendKey);
    final runtimeTooltip = backendLabel != null
        ? '$backendLabel · $modelLabel'
        : (model.isEmpty ? s.paChooseModelTooltip : modelLabel);

    final incoming = <List<String>>[];
    final merged = <_PaTranscriptItem>[];
    for (final item in _mergedItems(localEntries)) {
      if (item.type == 'message') {
        final data = item.payload;
        if (data['relay'] case final Map relay) {
          final text = data['text'];
          incoming.add([text, relay['content']].whereType<String>().toList());
        } else {
          final pure =
              data['role'] == 'assistant' &&
              data['streaming'] != true &&
              data['content'] is! List &&
              ![
                'tool_use',
                'tools',
                'attachments',
                'thinking',
                'reasoning',
              ].any(
                (key) =>
                    data[key] != null &&
                    data[key] != '' &&
                    data[key] != false &&
                    !(data[key] is List && (data[key] as List).isEmpty),
              );
          if (pure) {
            final index = incoming.indexWhere(
              (raw) => isRelayEcho(data['text'] as String? ?? '', raw),
            );
            if (index >= 0) {
              incoming.removeAt(index);
              continue;
            }
          }
          incoming.clear();
        }
      } else {
        incoming.clear();
      }
      merged.add(item);
    }
    final transcriptEntries = buildTranscript([
      for (final item in merged)
        TurnInput(
          key: item.key,
          type: item.type,
          ts: item.ts,
          payload: item.payload,
        ),
    ], running: running);

    final showInitialLoader =
        activeSessionId != null && !_historyLoaded && merged.isEmpty;

    return SessionGlassLayout(
      embedded: true,
      header: Column(mainAxisSize: MainAxisSize.min, children: [
        if (privateId != null)
          Container(
            key: const ValueKey('pa-incognito-banner'),
            color: colors.surfaceContainerHighest,
            padding: const EdgeInsets.all(8),
            width: double.infinity,
            child: Text(
              merged.isEmpty
                  ? '${s.paBlankContext}\n${s.paPrivateSessionSubtitle}'
                  : s.paPrivateSessionSubtitle,
              textAlign: TextAlign.center,
              style: Theme.of(context).textTheme.bodySmall,
            ),
          ),
        if (compact != null)
          ExpansionTile(
            dense: true,
            title: Text(s.paCompact(compact.phase)),
            children: [
              Text(compact.summary),
              if (compact.phase == 'degraded')
                TextButton(
                  onPressed: () async {
                    await ref.read(apiClientProvider)?.reconcilePa();
                    if (mounted) {
                      await ref.read(paStateProvider.notifier).refresh();
                    }
                  },
                  child: Text(s.paRetryRestore),
                ),
            ],
          ),
      ]),
      transcriptBuilder: (padding) => showInitialLoader
              ? const Center(child: CircularProgressIndicator())
              : transcriptEntries.isEmpty
              ? ListView(
                  key: const ValueKey('pa-chat-welcome'),
                  padding: padding,
                  children: [
                    if (privateId != null)
                      PaIncognitoEmptyState(
                        paName: ref.watch(paIdentityProvider).name,
                      )
                    else
                      GlassSurface(
                        radius: 18,
                        blur: false,
                        padding: const EdgeInsets.all(16),
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Builder(
                              builder: (context) {
                                final identity = ref.watch(paIdentityProvider);
                                return Row(
                                  children: [
                                    PaOrbBadge(
                                      size: 28,
                                      radius: 9,
                                      avatarImage: identity.avatarImage,
                                      retryToken: identity.avatar,
                                    ),
                                    const SizedBox(width: 10),
                                    Expanded(
                                      child: Text(
                                        s.paChatEmptyTitleWithName(identity.name),
                                        maxLines: 1,
                                        overflow: TextOverflow.ellipsis,
                                        style: TextStyle(
                                          fontSize: 15,
                                          fontWeight: FontWeight.w700,
                                          color: colors.onSurface,
                                        ),
                                      ),
                                    ),
                                  ],
                                );
                              },
                            ),
                            const SizedBox(height: 8),
                            Text(
                              s.paChatEmptyBody,
                              style: TextStyle(
                                fontSize: 12.5,
                                height: 1.45,
                                color: colors.onSurfaceVariant,
                              ),
                            ),
                          ],
                        ),
                      ),
                    const SizedBox(height: 10),
                    if (privateId == null)
                      for (var i = 0; i < s.paQuickPrompts.length; i++) ...[
                        if (i > 0) const SizedBox(height: 7),
                        _QuickPromptTile(
                          key: ValueKey('pa-quick-prompt-$i'),
                          icon: switch (i) {
                            0 => Icons.groups_outlined,
                            1 => Icons.fact_check_outlined,
                            _ => Icons.radar_rounded,
                          },
                          prompt: s.paQuickPrompts[i],
                          onTap: _sending
                              ? null
                              : () {
                                  _chatCtrl.text = s.paQuickPrompts[i];
                                  unawaited(_sendMessage());
                                },
                        ),
                      ],
                  ],
                )
              : Stack(
                  children: [
                    ListView.builder(
                      key: const ValueKey('pa-chat-transcript'),
                      controller: _scrollCtrl,
                      reverse: true,
                      keyboardDismissBehavior:
                          ScrollViewKeyboardDismissBehavior.onDrag,
                      padding: padding,
                      itemCount: transcriptEntries.length,
                      itemBuilder: (context, index) {
                        final entry =
                            transcriptEntries[transcriptEntries.length -
                                1 -
                                index];
                        return KeyedSubtree(
                          key: ValueKey(entry.key),
                          child: _buildEntry(entry, merged),
                        );
                      },
                    ),
                    if (_showScrollToBottom)
                      Positioned(
                        right: 16,
                        bottom: padding.bottom,
                        child: GlassSurface(
                          key: const ValueKey('pa-chat-jump-bottom'),
                          radius: 999,
                          blur: false,
                          floating: true,
                          child: InkWell(
                            borderRadius: BorderRadius.circular(999),
                            onTap: () => _scrollToBottom(animate: true),
                            child: Padding(
                              padding: const EdgeInsets.symmetric(
                                horizontal: 11,
                                vertical: 6,
                              ),
                              child: Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  Icon(
                                    Icons.arrow_downward_rounded,
                                    size: 14,
                                    color: colors.primary,
                                  ),
                                  const SizedBox(width: 4),
                                  Text(
                                    s.paJumpToLatest,
                                    style: TextStyle(
                                      fontSize: 11.5,
                                      fontWeight: FontWeight.w600,
                                      color: colors.onSurface,
                                    ),
                                  ),
                                ],
                              ),
                            ),
                          ),
                        ),
                      ),
                  ],
                ),
      composer: Column(mainAxisSize: MainAxisSize.min, children: [
        if (activeSessionId != null)
          PaQueueTray(
            key: ValueKey(activeSessionId),
            items: fetched?.queuedInputs ?? const [],
            onAction: (item, action) => _queueAction(activeSessionId, item, action),
          ),
        if (privateId == null && offlineCount > 0)
          Text(
            s.paOfflineQueue(offlineCount),
            style: Theme.of(context).textTheme.bodySmall,
          ),
        if (privateId == null && _mentionMenuOpen)
          Padding(
            padding: const EdgeInsets.fromLTRB(14, 0, 14, 8),
            child: _PaMentionPickerPanel(
              candidates: mentionCandidates,
              onSelect: _insertMention,
              onClose: () => setState(() {
                _mentionMenuOpen = false;
                _mentionManual = false;
                _mentionQuery = '';
                _mentionStartOffset = null;
                _mentionEndOffset = null;
              }),
            ),
          ),
        // Frameless minimalist glass composer bar with frameless model trigger
        Padding(
          padding: const EdgeInsets.fromLTRB(14, 0, 14, 10),
          child: GlassSurface(
            key: const ValueKey('pa-chat-composer'),
            radius: 22,
            blur: true,
            floating: true,
            prominent: true,
            padding: const EdgeInsets.fromLTRB(10, 6, 8, 6),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                if (_quote case final quote?)
                  PaQuoteCard(
                    key: const ValueKey('pa-quote-preview'),
                    text: quote.text,
                    author: quote.author,
                    onRemove: () => setState(() => _quote = null),
                  ),
                ListenableBuilder(
                  listenable: files,
                  builder: (_, _) =>
                      ComposerAttachmentStrip(attachments: files),
                ),
                VoiceFeedbackTransition(
                  listening: _listening,
                  hasError: _speechError != null,
                  child: _PaVoiceInputRail(
                    listening: _listening,
                    error: _speechError,
                    soundLevel: _dictation.soundLevel,
                    languageLabel: _speechLanguage.localeLabel,
                    nextLanguageLabel: _speechLanguage.next.compactLabel,
                    onSwitchLanguage: _toggleSpeechLanguage,
                    onDismissError: _dictation.dismissError,
                  ),
                ),
                Row(
                  children: [
                    SizedBox.square(
                      dimension: 32,
                      child: PopupMenuButton<String>(
                        key: const ValueKey('pa-plus'),
                        padding: EdgeInsets.zero,
                        icon: const Icon(Icons.add, size: 20),
                        onSelected: (value) {
                          switch (value) {
                            case 'attach':
                              if (privateId == null && _primaryOffline) {
                                ScaffoldMessenger.of(context).showSnackBar(
                                  SnackBar(
                                    content: Text(s.paAttachmentsOffline),
                                  ),
                                );
                                return;
                              }
                              _pickFiles(files);

                              break;
                            case 'mention':
                              _toggleMentionPicker();
                              break;
                            case 'cli':
                              _chooseRuntime(
                                showBackends: true,
                                activeSessionId: activeSessionId,
                                resolvedBackendKey: resolvedBackendKey,
                                currentModel: model,
                                currentEffort: effort,
                              );
                              break;
                          }
                        },
                        itemBuilder: (_) => [
                          PopupMenuItem(
                            key: const ValueKey('pa-attach'),
                            value: 'attach',
                            enabled: !_sending,
                            child: Text(s.paAddAttachments),
                          ),
                          if (privateId == null)
                            PopupMenuItem(
                              key: const ValueKey('pa-chat-mention-button'),
                              value: 'mention',
                              child: Text('@ ${s.paMentionTriggerTooltip}'),
                            ),
                          PopupMenuItem(
                            key: const ValueKey('pa-cli'),
                            value: 'cli',
                            enabled: !_modelApplying,
                            child: Text('CLI · ${s.paRuntimeBackendSection}'),
                          ),
                        ],
                      ),
                    ),
                    const SizedBox(width: 8),
                    Expanded(
                      child: _PaComposerTextFieldLeaf(
                        controller: _chatCtrl,
                        focusNode: _chatFocus,
                        maxLines: _listening ? 5 : 3,
                        hintText: _listening
                            ? s.paVoiceListening
                            : s.paChatPlaceholderFor(
                                ref.watch(
                                  paIdentityProvider.select((id) => id.name),
                                ),
                              ),
                        onSubmitted: (_) => _sendMessage(),
                      ),
                    ),
                    const SizedBox(width: 4),
                    _PaVoiceButton(
                      listening: _listening,
                      badge: _speechLanguage.compactLabel,
                      tooltip: _listening
                          ? s.paVoiceStopTooltip
                          : s.paVoiceStartTooltip,
                      onPressed: _toggleSpeech,
                      onLongPress: _toggleSpeechLanguage,
                    ),
                    const SizedBox(width: 6),
                    if (running && activeSessionId != null)
                      IconButton(
                        key: const ValueKey('pa-stop'),
                        icon: const Icon(Icons.stop_rounded),
                        onPressed: () => ref
                            .read(apiClientProvider)
                            ?.interruptSession(activeSessionId),
                      ),
                    SizedBox(
                      width: 32,
                      height: 32,
                      child: FilledButton(
                        key: const ValueKey('pa-chat-send'),
                        onLongPress: running && !_sending
                            ? () => _sendMessage(steer: true)
                            : null,
                        style: FilledButton.styleFrom(
                          padding: EdgeInsets.zero,
                          shape: const CircleBorder(),
                        ),
                        onPressed: _sending ? null : _sendMessage,
                        child: _sending
                            ? SizedBox(
                                width: 14,
                                height: 14,
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                  color: colors.onPrimary,
                                ),
                              )
                            : Icon(
                                running
                                    ? Icons.playlist_add
                                    : Icons.arrow_upward_rounded,
                                semanticLabel: running ? s.paQueue : null,
                                size: 17,
                              ),
                      ),
                    ),
                  ],
                ),
                Padding(
                  padding: const EdgeInsets.only(top: 2, right: 6),
                  child: Row(
                    children: [
                      Flexible(
                        child: Tooltip(
                          message: runtimeTooltip,
                          child: InkWell(
                            key: const ValueKey('pa-chat-model-button'),
                            borderRadius: BorderRadius.circular(8),
                            onTap: _modelApplying
                                ? null
                                : () => _chooseRuntime(
                                    activeSessionId: activeSessionId,
                                    resolvedBackendKey: resolvedBackendKey,
                                    currentModel: model,
                                    currentEffort: effort,
                                  ),
                            child: Padding(
                              padding: const EdgeInsets.symmetric(
                                horizontal: 2,
                                vertical: 3,
                              ),
                              child: Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  if (backendLabel != null) ...[
                                    ConstrainedBox(
                                      constraints: const BoxConstraints(
                                        maxWidth: 90,
                                      ),
                                      child: Text(
                                        backendLabel,
                                        maxLines: 1,
                                        overflow: TextOverflow.ellipsis,
                                        style: TextStyle(
                                          fontSize: 12,
                                          fontWeight: FontWeight.w600,
                                          color: colors.onSurface.withValues(
                                            alpha: .82,
                                          ),
                                        ),
                                      ),
                                    ),
                                    Text(
                                      ' · ',
                                      style: TextStyle(
                                        fontSize: 12,
                                        color: colors.onSurfaceVariant
                                            .withValues(alpha: .72),
                                      ),
                                    ),
                                  ],
                                  Flexible(
                                    child: Text(
                                      modelLabel,
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                      style: TextStyle(
                                        fontSize: 12,
                                        fontWeight: FontWeight.w500,
                                        color: colors.onSurfaceVariant,
                                      ),
                                    ),
                                  ),
                                  const SizedBox(width: 2),
                                  if (_modelApplying)
                                    SizedBox(
                                      width: 12,
                                      height: 12,
                                      child: CircularProgressIndicator(
                                        strokeWidth: 1.6,
                                        color: colors.primary,
                                      ),
                                    )
                                  else
                                    Icon(
                                      Icons.expand_more_rounded,
                                      size: 15,
                                      color: colors.onSurfaceVariant,
                                    ),
                                ],
                              ),
                            ),
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
        ),
      ]),
    );
  }

  Widget _buildEntry(TranscriptEntry entry, List<_PaTranscriptItem> merged) {
    switch (entry) {
      case ItemEntry():
        final item = merged[entry.index];
        return _buildItem(item, turnDurationMs: entry.turnDurationMs);
      case ToolGroupEntry():
        return Padding(
          padding: const EdgeInsets.symmetric(vertical: 4),
          child: ToolGroupRow(
            group: entry,
            open: _expanded.contains(entry.key),
            onToggle: () => _toggleExpanded(entry.key),
          ),
        );
      case TurnFoldEntry():
        final open = _expanded.contains(entry.key);
        return Padding(
          padding: const EdgeInsets.symmetric(vertical: 4),
          child: TurnFoldRow(
            fold: entry,
            open: open,
            onToggle: () => _toggleExpanded(entry.key),
            children: open
                ? [
                    for (final child in entry.children)
                      KeyedSubtree(
                        key: ValueKey(child.key),
                        child: _buildEntry(child, merged),
                      ),
                  ]
                : const [],
          ),
        );
      case RunningEntry():
        final steps = merged.where((item) => item.type == 'tool_use').toList();
        return Consumer(
          builder: (context, ref, _) {
            final boundId = _boundSessionId;
            final boundTitle = boundId == null
                ? null
                : ref.watch(
                    sessionsProvider.select((asyncValue) {
                      for (final item in asyncValue.valueOrNull ?? const []) {
                        if (item.id == boundId) return item.title.trim();
                      }
                      return null;
                    }),
                  );
            return _PaLiveStep(
              start: entry.startTs,
              steps: steps,
              fallbackLabel: _currentPaTitle(ref, boundTitle: boundTitle),
            );
          },
        );
    }
  }

  String _currentPaTitle(WidgetRef ref, {String? boundTitle}) {
    final paStateName = ref.watch(
      paStateProvider.select((v) => v.valueOrNull?.data?.paState.name.trim()),
    );
    if (paStateName != null && paStateName.isNotEmpty) {
      return paStateName;
    }
    if (boundTitle != null && boundTitle.isNotEmpty) {
      return boundTitle;
    }
    final fetchedTitle = _fetchedSession?.title.trim();
    if (fetchedTitle != null && fetchedTitle.isNotEmpty) {
      return fetchedTitle;
    }
    final metaTitle = (_meta['title'] as String?)?.trim();
    if (metaTitle != null && metaTitle.isNotEmpty) {
      return metaTitle;
    }
    return ref.watch(paIdentityProvider.select((id) => id.name));
  }

  Widget _buildItem(_PaTranscriptItem item, {int? turnDurationMs}) {
    switch (item.type) {
      case 'message':
        if (item.payload['pa_event'] case final PaInput event) {
          return PaSystemEventCard(event);
        }
        if (item.payload['relay'] case final Map relay) {
          return Consumer(
            builder: (context, ref, _) {
              final address = relay['from_session'] as String?;
              final boundId = _boundSessionId;
              final key = ref.watch(
                sessionsProvider.select((asyncValue) {
                  final rows = asyncValue.valueOrNull ?? const <SessionDto>[];
                  String? boundTitle;
                  if (boundId != null) {
                    for (final row in rows) {
                      if (row.id == boundId) {
                        boundTitle = row.title.trim();
                        break;
                      }
                    }
                  }
                  final target = relaySession(address, rows);
                  return (
                    boundTitle,
                    target?.id,
                    sessionNameFor(address ?? '', rows),
                  );
                }),
              );
              final sessions =
                  ref.read(sessionsProvider).valueOrNull ??
                  const <SessionDto>[];
              final currentTitle = _currentPaTitle(ref, boundTitle: key.$1);
              final targetId = key.$2;
              return GestureDetector(
                onTap: targetId == null
                    ? null
                    : () => _openTargetSession(targetId),
                child: RelayMessageCard(
                  relay: Map<String, dynamic>.from(relay),
                  currentTitle: currentTitle,
                  isPaSession: true,
                  sessions: sessions,
                  timestamp: item.ts,
                ),
              );
            },
          );
        }
        final originSessionId = item.sessionId;
        final originNodeId = item.nodeId;
        return _PaMessageBubble(
          onQuote: (text) {
            final author = item.payload['role'] == 'user'
                ? AppStrings.of(context).paQuoteYou
                : ref.read(paIdentityProvider).name;
            setState(() => _quote = PaQuote(author, text));
            _chatFocus.requestFocus();
          },
          privatePreviews: _privateFiles?.privatePreviews,
          role: item.payload['role'] as String? ?? 'assistant',
          text: item.payload['text'] as String? ?? '',
          streaming: item.payload['streaming'] == true,
          timestamp: (item.payload['timestamp_ms'] as num?)?.toInt() ?? item.ts,
          turnDurationMs: turnDurationMs,
          localStatus: item.payload['pa_local_status'] as String?,
          contextProposalTitle:
              item.payload['pa_context_proposal_title'] as String?,
          markdownCache: _markdownCache,
          onOpenLink: (raw) => _openLink(
            raw,
            originSessionId: originSessionId,
            originNodeId: originNodeId,
          ),
          onOpenRemote: originSessionId == null
              ? null
              : (path) => _openRemoteAttachment(
                  path,
                  originSessionId: originSessionId,
                  originNodeId: originNodeId,
                ),
        );
      case 'tool_use':
        if (item.payload['relay_tool'] case final Map relayTool) {
          return Consumer(
            builder: (context, ref, _) {
              final address = relayTool['session_id'] as String?;
              final boundId = _boundSessionId;
              final key = ref.watch(
                sessionsProvider.select((asyncValue) {
                  final rows = asyncValue.valueOrNull ?? const <SessionDto>[];
                  String? boundTitle;
                  if (boundId != null) {
                    for (final row in rows) {
                      if (row.id == boundId) {
                        boundTitle = row.title.trim();
                        break;
                      }
                    }
                  }
                  return (boundTitle, sessionNameFor(address ?? '', rows));
                }),
              );
              final sessions =
                  ref.read(sessionsProvider).valueOrNull ??
                  const <SessionDto>[];
              return SessionToolCard(
                payload: item.payload,
                currentTitle: _currentPaTitle(ref, boundTitle: key.$1),
                isPaSession: true,
                sessions: sessions,
              );
            },
          );
        }
        return ToolStepRow(payload: item.payload);
      case 'task_create':
      case 'task_update':
        return Card.outlined(child: TaskStepRow(payload: item.payload));
      default:
        return const SizedBox.shrink();
    }
  }
}

class _PaMessageBubble extends StatelessWidget {
  const _PaMessageBubble({
    required this.onQuote,
    required this.role,
    required this.text,
    required this.streaming,
    required this.timestamp,
    required this.markdownCache,
    this.turnDurationMs,
    this.localStatus,
    this.contextProposalTitle,
    this.privatePreviews,
    this.onOpenLink,
    this.onOpenRemote,
  });

  final ValueChanged<String> onQuote;
  final String role;
  final String text;
  final bool streaming;
  final int? timestamp;
  final int? turnDurationMs;
  final String? localStatus;
  final String? contextProposalTitle;
  final Map<String, AttachmentPreview>? privatePreviews;
  final MessageMarkdownCache markdownCache;
  final ValueChanged<String>? onOpenLink;
  final ValueChanged<String>? onOpenRemote;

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
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;

    if (role == 'user') {
      final message = splitAttachmentMessage(
        text,
        privatePaths: privatePreviews?.keys.toSet() ?? const {},
      );
      final parts = splitPaQuote(message.text);
      final isQueuedOffline = localStatus == 'queued_offline';
      final isFailed = localStatus == 'failed';
      final statusLabel = switch (localStatus) {
        'return' ||
        'pass' ||
        'decision' => s.paContactStatusLabel(localStatus!),
        'sending' => s.paStatusSending,
        'dispatched' => s.paStatusDispatched,
        'queued_offline' => s.paStatusQueuedOfflineDetail,
        'failed' => s.paStatusFailed,
        _ => null,
      };
      final dotColor = switch (localStatus) {
        'dispatched' => colors.primary,
        'queued_offline' =>
          dark ? KillLaColors.warning : KillLaColors.lightWarning,
        'failed' => colors.error,
        _ => colors.onSurfaceVariant,
      };
      return Padding(
        padding: const EdgeInsets.only(top: 10, bottom: 4),
        child: Align(
          alignment: Alignment.centerRight,
          child: ConstrainedBox(
            constraints: BoxConstraints(
              maxWidth: MediaQuery.sizeOf(context).width * 0.84,
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.end,
              children: [
                Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 14,
                    vertical: 10,
                  ),
                  decoration: BoxDecoration(
                    color: isFailed
                        ? colors.error.withValues(alpha: 0.12)
                        : (dark
                              ? const Color(0xFF1B2436).withValues(alpha: .88)
                              : const Color(0xFFEAF0FA).withValues(alpha: .94)),
                    borderRadius: const BorderRadius.only(
                      topLeft: Radius.circular(18),
                      topRight: Radius.circular(18),
                      bottomLeft: Radius.circular(18),
                      bottomRight: Radius.circular(6),
                    ),
                    border: Border.all(
                      color: isFailed
                          ? colors.error
                          : (dark
                                ? Colors.white.withValues(alpha: .09)
                                : Colors.white.withValues(alpha: .85)),
                      width: .8,
                    ),
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      if (contextProposalTitle != null) ...[
                        Text(
                          s.paContextProposalLabel(contextProposalTitle!),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 11,
                            fontWeight: FontWeight.w600,
                            color: colors.primary,
                          ),
                        ),
                        const SizedBox(height: 4),
                      ],
                      if (message.attachments.isNotEmpty)
                        MessageAttachments(
                          attachments: message.attachments,
                          privatePreviews: privatePreviews,
                          openRemote: onOpenRemote,
                        ),
                      if (message.text.isNotEmpty)
                        PaSelectableText(
                          onQuote: onQuote,
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              if (parts.excerpt.isNotEmpty)
                                PaQuoteCard(text: parts.excerpt),
                              if (parts.body.isNotEmpty)
                                _CachedPaMarkdownBody(
                                  data: markdownCache.normalize(parts.body),
                                  compactUserStyle: true,
                                  onOpenLink: onOpenLink,
                                ),
                            ],
                          ),
                        ),
                    ],
                  ),
                ),
                if (message.text.isNotEmpty)
                  Row(mainAxisSize: MainAxisSize.min, children: [
                    CopyFeedbackButton(text: message.text, tooltip: MaterialLocalizations.of(context).copyButtonLabel),
                    PaQuoteButton(onPressed: () => onQuote(message.text)),
                  ]),
                if (statusLabel != null) ...[
                  const SizedBox(height: 4),
                  Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Container(
                        width: 5.5,
                        height: 5.5,
                        decoration: BoxDecoration(
                          shape: BoxShape.circle,
                          color: dotColor,
                        ),
                      ),
                      const SizedBox(width: 5),
                      Flexible(
                        child: Text(
                          statusLabel,
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 11,
                            color: isQueuedOffline
                                ? (dark
                                      ? KillLaColors.warning
                                      : KillLaColors.lightWarning)
                                : colors.onSurfaceVariant,
                          ),
                        ),
                      ),
                    ],
                  ),
                ],
              ],
            ),
          ),
        ),
      );
    }

    if (role == 'system') {
      return Padding(
        padding: const EdgeInsets.symmetric(vertical: 6),
        child: Center(
          child: Text(
            text,
            textAlign: TextAlign.center,
            style: TextStyle(color: colors.onSurfaceVariant, fontSize: 12),
          ),
        ),
      );
    }

    // Assistant reply (full-width glass-friendly Markdown)
    final time = _time(context);
    final tail = [
      if (streaming) s.paStreamingReply,
      if (!streaming && time.isNotEmpty) time,
      if (!streaming && turnDurationMs != null)
        'Completed in ${formatDuration(turnDurationMs!)}',
    ].join(' · ');

    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 8),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Padding(
            padding: const EdgeInsets.only(bottom: 6),
            child: Consumer(
              builder: (context, ref, _) {
                final identity = ref.watch(paIdentityProvider);
                return Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    PaOrbBadge(
                      size: 18,
                      radius: 5,
                      avatarImage: identity.avatarImage,
                      retryToken: identity.avatar,
                    ),
                    const SizedBox(width: 6),
                    Flexible(
                      child: Text(
                        identity.name,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 12.5,
                          fontWeight: FontWeight.w600,
                          color: colors.onSurfaceVariant,
                        ),
                      ),
                    ),
                    if (streaming) ...[
                      const SizedBox(width: 6),
                      Container(
                        width: 6,
                        height: 6,
                        decoration: BoxDecoration(
                          shape: BoxShape.circle,
                          color: colors.primary,
                        ),
                      ),
                    ],
                  ],
                );
              },
            ),
          ),
          if (text.isNotEmpty)
            PaSelectableText(
              onQuote: onQuote,
              child: _CachedPaMarkdownBody(
                data: markdownCache.normalize(text),
                onOpenLink: onOpenLink,
              ),
            ),
          Row(
            children: [
              if (tail.isNotEmpty)
                Flexible(
                  child: Text(
                    tail,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      color: streaming
                          ? colors.primary
                          : colors.onSurfaceVariant,
                      fontSize: 11.5,
                      fontWeight: streaming ? FontWeight.w600 : FontWeight.w400,
                    ),
                  ),
                ),
              if (!streaming && text.isNotEmpty)
                CopyFeedbackButton(text: text, tooltip: 'Copy reply'),
              if (!streaming && text.isNotEmpty)
                PaQuoteButton(onPressed: () => onQuote(text)),
            ],
          ),
        ],
      ),
    );
  }
}

class _QuickPromptTile extends StatelessWidget {
  const _QuickPromptTile({
    super.key,
    required this.icon,
    required this.prompt,
    required this.onTap,
  });

  final IconData icon;
  final String prompt;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    return GlassSurface(
      radius: 15,
      blur: false,
      subtle: true,
      child: InkWell(
        borderRadius: BorderRadius.circular(15),
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 13, vertical: 11),
          child: Row(
            children: [
              Container(
                width: 26,
                height: 26,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  color: colors.primary.withValues(alpha: dark ? .16 : .10),
                ),
                child: Icon(icon, size: 14, color: colors.primary),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Text(
                  prompt,
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 13,
                    fontWeight: FontWeight.w500,
                    color: colors.onSurface,
                    height: 1.35,
                  ),
                ),
              ),
              const SizedBox(width: 8),
              Icon(
                Icons.arrow_forward_rounded,
                size: 15,
                color: colors.onSurfaceVariant.withValues(alpha: .72),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _PaMentionPickerPanel extends StatelessWidget {
  const _PaMentionPickerPanel({
    required this.candidates,
    required this.onSelect,
    required this.onClose,
  });

  final List<_PaMentionCandidate> candidates;
  final ValueChanged<_PaMentionCandidate> onSelect;
  final VoidCallback onClose;

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    return GlassSurface(
      key: const ValueKey('pa-mention-picker'),
      radius: 18,
      blur: false,
      prominent: true,
      borderColor: colors.primary.withValues(alpha: dark ? .26 : .18),
      padding: const EdgeInsets.fromLTRB(12, 8, 12, 8),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Text(
                '@',
                style: TextStyle(
                  fontSize: 13,
                  fontWeight: FontWeight.w700,
                  color: colors.primary,
                ),
              ),
              const SizedBox(width: 5),
              Expanded(
                child: Text(
                  s.paMentionHeader,
                  style: TextStyle(
                    fontSize: 12,
                    fontWeight: FontWeight.w600,
                    color: colors.onSurfaceVariant,
                  ),
                ),
              ),
              InkWell(
                key: const ValueKey('pa-mention-close'),
                borderRadius: BorderRadius.circular(12),
                onTap: onClose,
                child: Padding(
                  padding: const EdgeInsets.all(2),
                  child: Icon(
                    Icons.close_rounded,
                    size: 15,
                    color: colors.onSurfaceVariant,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 6),
          if (candidates.isEmpty)
            Padding(
              padding: const EdgeInsets.symmetric(vertical: 8),
              child: Text(
                s.paMentionEmpty,
                style: TextStyle(
                  fontSize: 12.5,
                  color: colors.onSurfaceVariant,
                ),
              ),
            )
          else
            ConstrainedBox(
              constraints: const BoxConstraints(maxHeight: 196),
              child: ListView.separated(
                shrinkWrap: true,
                padding: EdgeInsets.zero,
                itemCount: candidates.length,
                separatorBuilder: (_, _) => Divider(
                  height: 1,
                  thickness: 0.5,
                  color: dark
                      ? Colors.white.withValues(alpha: .06)
                      : Colors.black.withValues(alpha: .05),
                ),
                itemBuilder: (context, index) {
                  final item = candidates[index];
                  final partner = item.partner;
                  final device = item.device;
                  final detail = partner.subtitle;
                  return InkWell(
                    key: ValueKey('pa-mention-item-${partner.botId}'),
                    borderRadius: BorderRadius.circular(10),
                    onTap: () => onSelect(item),
                    child: Padding(
                      padding: const EdgeInsets.symmetric(
                        horizontal: 4,
                        vertical: 7,
                      ),
                      child: Row(
                        children: [
                          Container(
                            width: 28,
                            height: 28,
                            alignment: Alignment.center,
                            decoration: BoxDecoration(
                              shape: BoxShape.circle,
                              color: colors.primary.withValues(
                                alpha: dark ? .20 : .12,
                              ),
                              border: Border.all(
                                color: colors.primary.withValues(
                                  alpha: dark ? .30 : .20,
                                ),
                                width: .6,
                              ),
                            ),
                            child: Text(
                              partner.initial,
                              style: TextStyle(
                                fontSize: 12,
                                fontWeight: FontWeight.w700,
                                color: colors.primary,
                              ),
                            ),
                          ),
                          const SizedBox(width: 9),
                          Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                Text(
                                  partner.name,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(
                                    fontSize: 13,
                                    fontWeight: FontWeight.w600,
                                    color: colors.onSurface,
                                  ),
                                ),
                                if (detail != null)
                                  Text(
                                    detail,
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: TextStyle(
                                      fontSize: 11.5,
                                      color: colors.onSurfaceVariant,
                                    ),
                                  ),
                              ],
                            ),
                          ),
                          const SizedBox(width: 8),
                          Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Container(
                                width: 5.5,
                                height: 5.5,
                                decoration: BoxDecoration(
                                  shape: BoxShape.circle,
                                  color: device.online
                                      ? (partner.isBusy
                                            ? colors.primary
                                            : colors.primary.withValues(
                                                alpha: .55,
                                              ))
                                      : colors.onSurfaceVariant.withValues(
                                          alpha: .40,
                                        ),
                                ),
                              ),
                              const SizedBox(width: 5),
                              ConstrainedBox(
                                constraints: const BoxConstraints(maxWidth: 92),
                                child: Text(
                                  device.displayName,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(
                                    fontSize: 11,
                                    color: colors.onSurfaceVariant,
                                  ),
                                ),
                              ),
                            ],
                          ),
                        ],
                      ),
                    ),
                  );
                },
              ),
            ),
        ],
      ),
    );
  }
}

class _PaVoiceButton extends StatelessWidget {
  const _PaVoiceButton({
    required this.listening,
    required this.badge,
    required this.tooltip,
    required this.onPressed,
    required this.onLongPress,
  });

  final bool listening;
  final String badge;
  final String tooltip;
  final VoidCallback onPressed;
  final VoidCallback onLongPress;

  @override
  Widget build(BuildContext context) {
    return Tooltip(
      message: tooltip,
      child: SessionComposerIconButton(
        key: const ValueKey('pa-chat-voice-button'),
        icon: listening ? Icons.stop_rounded : Icons.mic_none_rounded,
        label: tooltip,
        badge: badge,
        active: listening,
        onPressed: onPressed,
        onLongPress: onLongPress,
      ),
    );
  }
}

class _PaVoiceInputRail extends StatelessWidget {
  const _PaVoiceInputRail({
    required this.listening,
    required this.error,
    required this.soundLevel,
    required this.languageLabel,
    required this.nextLanguageLabel,
    required this.onSwitchLanguage,
    required this.onDismissError,
  });

  final bool listening;
  final String? error;
  final double soundLevel;
  final String languageLabel;
  final String nextLanguageLabel;
  final VoidCallback onSwitchLanguage;
  final VoidCallback onDismissError;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final hasError = error != null;
    final accent = hasError ? colors.error : colors.primary;
    return Container(
      key: const ValueKey('pa-voice-rail'),
      margin: const EdgeInsets.only(bottom: 6),
      padding: const EdgeInsets.fromLTRB(10, 5, 6, 5),
      decoration: BoxDecoration(
        color: accent.withValues(alpha: 0.09),
        borderRadius: BorderRadius.circular(11),
        border: Border.all(color: accent.withValues(alpha: 0.25)),
      ),
      child: Row(
        children: [
          if (hasError)
            Icon(Icons.mic_off_outlined, size: 17, color: accent)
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
              error ?? languageLabel,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                color: hasError ? colors.onSurface : colors.primary,
                fontSize: 12,
                fontWeight: FontWeight.w600,
              ),
            ),
          ),
          if (!hasError && listening)
            InkWell(
              key: const ValueKey('pa-voice-language-toggle'),
              borderRadius: BorderRadius.circular(7),
              onTap: onSwitchLanguage,
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Icon(Icons.translate_rounded, size: 13, color: accent),
                    const SizedBox(width: 3),
                    Text(
                      nextLanguageLabel,
                      style: TextStyle(
                        fontSize: 11,
                        fontWeight: FontWeight.w700,
                        color: accent,
                      ),
                    ),
                  ],
                ),
              ),
            ),
          if (hasError)
            IconButton(
              visualDensity: VisualDensity.compact,
              constraints: const BoxConstraints.tightFor(width: 28, height: 28),
              padding: EdgeInsets.zero,
              onPressed: onDismissError,
              icon: Icon(Icons.close_rounded, size: 15, color: accent),
            ),
        ],
      ),
    );
  }
}

class _PaLiveStep extends StatefulWidget {
  const _PaLiveStep({
    required this.start,
    required this.steps,
    this.fallbackLabel = defaultPaName,
  });
  final int start;
  final List<_PaTranscriptItem> steps;
  final String fallbackLabel;
  @override
  State<_PaLiveStep> createState() => _PaLiveStepState();
}

class _PaLiveStepState extends State<_PaLiveStep>
    with SingleTickerProviderStateMixin {
  late final AnimationController pulse = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 900),
    lowerBound: .4,
    upperBound: 1,
  );
  Timer? clock;
  bool open = false;
  @override
  void initState() {
    super.initState();
    clock = Timer.periodic(const Duration(seconds: 1), (_) {
      if (mounted) setState(() {});
    });
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (MediaQuery.disableAnimationsOf(context)) {
      pulse.stop();
      pulse.value = 1;
    } else {
      pulse.repeat(reverse: true);
    }
  }

  @override
  void dispose() {
    clock?.cancel();
    pulse.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final steps = widget.steps;
    final elapsed =
        ((DateTime.now().millisecondsSinceEpoch - widget.start) ~/ 1000).clamp(
          0,
          86400,
        );
    final lastStepName = steps.isEmpty
        ? null
        : steps.last.payload['name']?.toString().trim();
    final stage = (lastStepName != null && lastStepName.isNotEmpty)
        ? lastStepName
        : widget.fallbackLabel;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        InkWell(
          onTap: () => setState(() => open = !open),
          borderRadius: BorderRadius.circular(15),
          child: Container(
            height: 30,
            padding: const EdgeInsets.symmetric(horizontal: 10),
            decoration: BoxDecoration(
              color: Theme.of(context).colorScheme.surfaceContainerHigh,
              borderRadius: BorderRadius.circular(15),
            ),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                FadeTransition(
                  opacity: pulse,
                  child: const Icon(Icons.auto_awesome, size: 14),
                ),
                Flexible(
                  child: Text(
                    '  $stage · ${steps.length + 1} · ${elapsed}s',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
                Icon(open ? Icons.expand_less : Icons.expand_more, size: 16),
              ],
            ),
          ),
        ),
        if (open)
          for (final step in steps)
            Container(
              padding: const EdgeInsets.all(6),
              decoration: BoxDecoration(
                border: Border(
                  left: BorderSide(color: Theme.of(context).dividerColor),
                ),
              ),
              child: Text(
                (step.payload['name']?.toString().trim().isNotEmpty == true)
                    ? step.payload['name']!.toString().trim()
                    : widget.fallbackLabel,
              ),
            ),
      ],
    );
  }
}

class _PaComposerTextFieldLeaf extends StatefulWidget {
  const _PaComposerTextFieldLeaf({
    required this.controller,
    required this.focusNode,
    required this.maxLines,
    required this.hintText,
    required this.onSubmitted,
  });

  final TextEditingController controller;
  final FocusNode focusNode;
  final int maxLines;
  final String hintText;
  final ValueChanged<String> onSubmitted;

  @override
  State<_PaComposerTextFieldLeaf> createState() =>
      _PaComposerTextFieldLeafState();
}

class _PaComposerTextFieldLeafState extends State<_PaComposerTextFieldLeaf> {
  Widget? _cached;
  TextEditingController? _controller;
  FocusNode? _focusNode;
  int? _maxLines;
  String? _hintText;
  Color? _onSurface;
  Color? _onSurfaceVariant;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    if (_cached == null ||
        !identical(_controller, widget.controller) ||
        !identical(_focusNode, widget.focusNode) ||
        _maxLines != widget.maxLines ||
        _hintText != widget.hintText ||
        _onSurface != colors.onSurface ||
        _onSurfaceVariant != colors.onSurfaceVariant) {
      _controller = widget.controller;
      _focusNode = widget.focusNode;
      _maxLines = widget.maxLines;
      _hintText = widget.hintText;
      _onSurface = colors.onSurface;
      _onSurfaceVariant = colors.onSurfaceVariant;
      _cached = TextField(
        key: const ValueKey('pa-chat-input'),
        controller: widget.controller,
        focusNode: widget.focusNode,
        maxLines: widget.maxLines,
        minLines: 1,
        textInputAction: TextInputAction.send,
        onSubmitted: widget.onSubmitted,
        style: TextStyle(fontSize: 14, color: colors.onSurface),
        decoration: InputDecoration(
          hintText: widget.hintText,
          hintStyle: TextStyle(
            fontSize: 13.5,
            color: colors.onSurfaceVariant.withValues(alpha: .75),
          ),
          isDense: true,
          contentPadding: const EdgeInsets.symmetric(vertical: 8),
          filled: false,
          border: InputBorder.none,
          enabledBorder: InputBorder.none,
          focusedBorder: InputBorder.none,
        ),
      );
    }
    return RepaintBoundary(child: _cached!);
  }
}

class _CachedPaMarkdownBody extends StatefulWidget {
  const _CachedPaMarkdownBody({
    required this.data,
    this.compactUserStyle = false,
    this.onOpenLink,
  });

  final String data;
  final bool compactUserStyle;
  final ValueChanged<String>? onOpenLink;

  @override
  State<_CachedPaMarkdownBody> createState() => _CachedPaMarkdownBodyState();
}

class _CachedPaMarkdownBodyState extends State<_CachedPaMarkdownBody> {
  Widget? _cached;
  String? _cachedData;
  bool? _cachedCompact;
  Brightness? _cachedBrightness;
  TextScaler? _cachedTextScaler;
  Color? _cachedOnSurface;
  Color? _cachedPrimary;
  Color? _cachedSurfaceContainerHighest;

  MarkdownStyleSheet _styleSheet(ColorScheme colors) {
    final textColor = colors.onSurface;
    final dark = colors.brightness == Brightness.dark;
    final base = MarkdownStyleSheet(
      p: TextStyle(fontSize: 14.5, color: textColor, height: 1.54),
      code: TextStyle(
        fontFamily: 'Menlo',
        fontSize: 12,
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
      codeblockPadding: const EdgeInsets.all(12),
      blockquotePadding: const EdgeInsets.only(left: 12),
      blockquoteDecoration: BoxDecoration(
        border: Border(
          left: BorderSide(
            color: colors.primary.withValues(alpha: 0.55),
            width: 2.5,
          ),
        ),
      ),
      blockquote: TextStyle(color: colors.onSurfaceVariant, height: 1.5),
      strong: TextStyle(color: textColor, fontWeight: FontWeight.w700),
      em: TextStyle(color: textColor),
      listBullet: TextStyle(color: textColor, fontSize: 14.5),
      h1: TextStyle(
        color: textColor,
        fontSize: 18,
        fontWeight: FontWeight.w700,
      ),
      h2: TextStyle(
        color: textColor,
        fontSize: 16.5,
        fontWeight: FontWeight.w700,
      ),
      h3: TextStyle(
        color: textColor,
        fontSize: 15,
        fontWeight: FontWeight.w700,
      ),
      a: TextStyle(
        color: colors.primary,
        decoration: TextDecoration.underline,
        decorationColor: colors.primary,
      ),
    );
    if (!widget.compactUserStyle) return base;
    return base.copyWith(
      p: TextStyle(fontSize: 14, height: 1.45, color: colors.onSurface),
    );
  }

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final textScaler = MediaQuery.textScalerOf(context);
    if (_cached == null ||
        _cachedData != widget.data ||
        _cachedCompact != widget.compactUserStyle ||
        _cachedBrightness != colors.brightness ||
        _cachedTextScaler != textScaler ||
        _cachedOnSurface != colors.onSurface ||
        _cachedPrimary != colors.primary ||
        _cachedSurfaceContainerHighest != colors.surfaceContainerHighest) {
      _cachedData = widget.data;
      _cachedCompact = widget.compactUserStyle;
      _cachedBrightness = colors.brightness;
      _cachedTextScaler = textScaler;
      _cachedOnSurface = colors.onSurface;
      _cachedPrimary = colors.primary;
      _cachedSurfaceContainerHighest = colors.surfaceContainerHighest;
      _cached = MarkdownBody(
        data: widget.data,
        selectable: false,
        styleSheet: _styleSheet(colors),
        onTapLink: widget.onOpenLink == null
            ? null
            : (_, href, _) {
                if (href != null) widget.onOpenLink?.call(href);
              },
      );
    }
    return RepaintBoundary(child: _cached!);
  }
}
