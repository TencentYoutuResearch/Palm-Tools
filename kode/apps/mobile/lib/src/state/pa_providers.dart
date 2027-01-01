/// Riverpod state for PA cockpit, proposals, cognitive profile, and privacy.
library;

import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../api/api_client.dart';
import '../protocol/bot_roster.dart';
import '../protocol/bot_tasks.dart';
import '../protocol/pa.dart';
import '../protocol/protocol.dart' show Envelope, SessionDto, SessionImageRef;
import 'providers.dart';

/// Wraps a PA payload with graceful 404/unsupported degradation.
/// `endpointKey` identifies which desktop produced it, so a host switch never
/// paints the previous desktop's PA identity while the new one is loading.
class PaLoadResult<T> {
  final T? data;
  final bool unsupported;
  final String? endpointKey;

  const PaLoadResult._({
    this.data,
    this.unsupported = false,
    this.endpointKey,
  });

  const PaLoadResult.ready(T value, {String? endpointKey})
    : this._(data: value, endpointKey: endpointKey);
  const PaLoadResult.unsupported({String? endpointKey})
    : this._(unsupported: true, endpointKey: endpointKey);
  const PaLoadResult.empty({String? endpointKey})
    : this._(endpointKey: endpointKey);
}

/// Live PA state (`GET /api/v1/pa/state`).
class PaStateNotifier extends AsyncNotifier<PaLoadResult<PaStateResponse>> {
  @override
  Future<PaLoadResult<PaStateResponse>> build() async {
    final api = ref.watch(apiClientProvider);
    if (api == null) return const PaLoadResult.empty();
    return _fetch(api);
  }

  Future<PaLoadResult<PaStateResponse>> _fetch(ApiClient api) async {
    final endpointKey = api.endpoint.storageKey;
    try {
      final res = await api.getPaState();
      return PaLoadResult.ready(res, endpointKey: endpointKey);
    } catch (error) {
      if (ApiClient.isPaUnsupportedError(error)) {
        return PaLoadResult.unsupported(endpointKey: endpointKey);
      }
      rethrow;
    }
  }

  Future<void> refresh() async {
    final api = ref.read(apiClientProvider);
    if (api == null) {
      if (state.valueOrNull?.data != null ||
          state.valueOrNull?.unsupported == true ||
          !state.hasValue) {
        state = const AsyncData(PaLoadResult.empty());
      }
      return;
    }
    final result = await AsyncValue.guard(() => _fetch(api));
    if (!identical(api, ref.read(apiClientProvider))) return;
    final previous = state.valueOrNull;
    final next = result.valueOrNull;
    if (state.hasValue &&
        result.hasValue &&
        previous != null &&
        next != null &&
        _samePaLoadResult(previous, next)) {
      return;
    }
    state = result;
  }

  /// Updates PA runtime (`PUT /api/v1/pa/runtime`). When the server rotates to
  /// a new PA session, immediately updates `paDiscoveredSessionIdProvider` and
  /// refreshes `paStateProvider` so the chat stream switches seamlessly.
  Future<PaRuntimeUpdateResponse> updateRuntime({
    String? backendKey,
    String? model,
    String? reasoningEffort,
  }) async {
    final api = ref.read(apiClientProvider);
    if (api == null) {
      throw ApiException(0, 'offline', 'No active endpoint');
    }
    final res = await api.updatePaRuntime(
      backendKey: backendKey,
      model: model,
      reasoningEffort: reasoningEffort,
    );
    if (!identical(api, ref.read(apiClientProvider))) return res;
    final effectiveBackend = res.backendKey ?? backendKey;
    final effectiveModel = res.model ?? model ?? '';
    final effectiveEffort = res.reasoningEffort ?? reasoningEffort;
    ref.read(paPreferredModelProvider.notifier).state = (
      backendKey: effectiveBackend,
      model: effectiveModel,
      reasoningEffort: effectiveEffort,
    );
    if (res.sessionId != null) {
      ref.read(paDiscoveredSessionIdProvider.notifier).state = res.sessionId;
    }
    final existing = state.valueOrNull?.data;
    if (existing != null) {
      state = AsyncData(
        PaLoadResult.ready(
          existing.copyWith(
            paState: existing.paState.copyWith(
              backendKey: effectiveBackend,
              model: effectiveModel.isNotEmpty ? effectiveModel : null,
              reasoningEffort: effectiveEffort,
              activeSessionCursor: res.sessionId != null
                  ? '${res.sessionId}'
                  : existing.paState.activeSessionCursor,
            ),
          ),
          endpointKey: state.valueOrNull?.endpointKey,
        ),
      );
    }
    await refresh();
    return res;
  }

  /// Clears the cached `activeSessionCursor` optimistically after a thread
  /// rotation so the chat view immediately returns to the clean welcome state.
  void clearActiveSessionCursor() {
    final existing = state.valueOrNull?.data;
    if (existing == null) return;
    state = AsyncData(
      PaLoadResult.ready(
        existing.copyWith(
          paState: existing.paState.copyWith(clearActiveSessionCursor: true),
        ),
        endpointKey: state.valueOrNull?.endpointKey,
      ),
    );
  }

  /// Applies updated PA identity fields optimistically after `PUT /api/v1/pa/config`
  /// so entry card, cockpit, chat bubbles, and alter-ego bar update immediately.
  void applyConfigIdentity(PaConfigInfo config) {
    final existing = state.valueOrNull?.data;
    if (existing == null) return;
    state = AsyncData(
      PaLoadResult.ready(
        existing.copyWith(
          paState: existing.paState.copyWith(
            name: config.name,
            avatar: config.avatar,
            clearAvatar: config.avatar == null,
            avatarImage: config.avatarImage,
            clearAvatarImage: config.avatarImage == null,
            backgroundImage: config.backgroundImage,
            clearBackgroundImage: config.backgroundImage == null,
            backgroundEnabled: config.backgroundEnabled,
            sopRulesCount: config.sopRulesCount,
          ),
        ),
        endpointKey: state.valueOrNull?.endpointKey,
      ),
    );
  }

  /// Best-effort runtime sync after an in-place model switch. Ignores 404 on
  /// older servers that do not yet expose `PUT /api/v1/pa/runtime`.
  Future<void> syncRuntimeSilently({
    String? backendKey,
    String? model,
    String? reasoningEffort,
  }) async {
    final api = ref.read(apiClientProvider);
    if (api == null) return;
    try {
      await api.updatePaRuntime(
        backendKey: backendKey,
        model: model,
        reasoningEffort: reasoningEffort,
      );
      await refresh();
    } catch (_) {
      // Optional sync for servers supporting PUT /api/v1/pa/runtime.
    }
  }
}

final paStateProvider =
    AsyncNotifierProvider<PaStateNotifier, PaLoadResult<PaStateResponse>>(
      PaStateNotifier.new,
    );

/// Filter for PA proposals tab (`pending` vs `all`).
enum PaProposalFilter { pending, all }

final paProposalFilterProvider = StateProvider<PaProposalFilter>(
  (ref) => PaProposalFilter.pending,
);

/// PA proposals (`GET /api/v1/pa/proposals?status=...`).
class PaProposalsNotifier extends AsyncNotifier<PaLoadResult<List<PaProposal>>> {
  @override
  Future<PaLoadResult<List<PaProposal>>> build() async {
    final api = ref.watch(apiClientProvider);
    final filter = ref.watch(paProposalFilterProvider);
    if (api == null) return const PaLoadResult.empty();
    return _fetch(api, filter);
  }

  Future<PaLoadResult<List<PaProposal>>> _fetch(
    ApiClient api,
    PaProposalFilter filter,
  ) async {
    try {
      final items = await api.listPaProposals(status: filter.name);
      return PaLoadResult.ready(items);
    } catch (error) {
      if (ApiClient.isPaUnsupportedError(error)) {
        return const PaLoadResult.unsupported();
      }
      rethrow;
    }
  }

  Future<void> refresh() async {
    final api = ref.read(apiClientProvider);
    final filter = ref.read(paProposalFilterProvider);
    if (api == null) {
      state = const AsyncData(PaLoadResult.empty());
      return;
    }
    state = await AsyncValue.guard(() => _fetch(api, filter));
  }

  /// Reviews a proposal. On HTTP 409 conflict, refreshes the list automatically
  /// before rethrowing so the UI can show a calm stale-version notice.
  Future<PaReviewResponse> review(
    PaProposal proposal, {
    required PaReviewAction action,
    String? note,
  }) async {
    final api = ref.read(apiClientProvider);
    if (api == null) {
      throw ApiException(0, 'offline', 'No active endpoint');
    }
    try {
      final response = await api.reviewPaProposal(
        proposal.id,
        action: action,
        expectedVersion: proposal.version,
        note: note,
      );
      if (action == PaReviewAction.discussWithPa && response.sessionId != null) {
        ref.read(paDiscoveredSessionIdProvider.notifier).state =
            response.sessionId;
      }
      await refresh();
      await ref.read(paStateProvider.notifier).refresh();
      return response;
    } on ApiException catch (error) {
      if (error.status == 409) {
        await refresh();
      }
      rethrow;
    }
  }
}

final paProposalsProvider =
    AsyncNotifierProvider<PaProposalsNotifier, PaLoadResult<List<PaProposal>>>(
      PaProposalsNotifier.new,
    );

/// PA cognitive profile (`GET /api/v1/pa/profile` & mutations).
class PaProfileNotifier extends AsyncNotifier<PaLoadResult<PaProfile>> {
  @override
  Future<PaLoadResult<PaProfile>> build() async {
    final api = ref.watch(apiClientProvider);
    if (api == null) return const PaLoadResult.empty();
    return _fetch(api);
  }

  Future<PaLoadResult<PaProfile>> _fetch(ApiClient api) async {
    try {
      final profile = await api.getPaProfile();
      return PaLoadResult.ready(profile);
    } catch (error) {
      if (ApiClient.isPaUnsupportedError(error)) {
        return const PaLoadResult.unsupported();
      }
      rethrow;
    }
  }

  Future<void> refresh() async {
    final api = ref.read(apiClientProvider);
    if (api == null) {
      state = const AsyncData(PaLoadResult.empty());
      return;
    }
    state = await AsyncValue.guard(() => _fetch(api));
  }

  Future<PaProfile> saveTasteSlot(
    PaTasteSlot slot,
    String value, {
    PaRuleMeta? meta,
  }) async {
    final api = ref.read(apiClientProvider);
    if (api == null) throw ApiException(0, 'offline', 'No active endpoint');
    final current = state.valueOrNull?.data ?? PaProfile.empty();
    final nextSlots = <String, String>{}..[slot.wireKey] = value.trim();
    try {
      final updated = await api.updatePaProfile(
        expectedVersion: current.version,
        tasteSlots: nextSlots,
        tasteMeta: meta == null ? null : {slot.wireKey: meta},
      );
      state = AsyncData(PaLoadResult.ready(updated));
      return updated;
    } on ApiException catch (error) {
      if (error.status == 409) await refresh();
      rethrow;
    }
  }

  Future<PaProfile> saveDodRules(List<PaDodRule> rules) async {
    final api = ref.read(apiClientProvider);
    if (api == null) throw ApiException(0, 'offline', 'No active endpoint');
    final current = state.valueOrNull?.data ?? PaProfile.empty();
    try {
      final updated = await api.updatePaProfile(
        expectedVersion: current.version,
        dodRules: rules,
      );
      state = AsyncData(PaLoadResult.ready(updated));
      return updated;
    } on ApiException catch (error) {
      if (error.status == 409) await refresh();
      rethrow;
    }
  }

  Future<PaProfile> setSessionPrivate(
    String sessionId, {
    required bool isPrivate,
  }) async {
    final api = ref.read(apiClientProvider);
    if (api == null) throw ApiException(0, 'offline', 'No active endpoint');
    var current = state.valueOrNull?.data;
    if (current == null) {
      final loaded = await _fetch(api);
      if (loaded.unsupported) {
        state = AsyncData(loaded);
        throw ApiException(404, 'unsupported', 'PA profile unavailable');
      }
      current = loaded.data ?? PaProfile.empty();
    }
    final nextScopes = [
      for (final scope in current.privateScopes)
        if (!(scope.scopeKind == 'session' && scope.scopeId == sessionId))
          scope,
      PaPrivateScope(
        scopeKind: 'session',
        scopeId: sessionId,
        paPrivate: isPrivate,
      ),
    ];
    try {
      final updated = await api.updatePaProfile(
        expectedVersion: current.version,
        privateScopes: nextScopes,
      );
      state = AsyncData(PaLoadResult.ready(updated));
      return updated;
    } on ApiException catch (error) {
      if (error.status == 409) await refresh();
      rethrow;
    }
  }

  Future<int> deleteEpisode(String id) async {
    final api = ref.read(apiClientProvider);
    if (api == null) throw ApiException(0, 'offline', 'No active endpoint');
    final deleted = await api.deletePaEpisode(id);
    await refresh();
    return deleted;
  }

  Future<int> clearEpisodes() async {
    final api = ref.read(apiClientProvider);
    if (api == null) throw ApiException(0, 'offline', 'No active endpoint');
    final deleted = await api.deleteAllPaEpisodes();
    await refresh();
    return deleted;
  }
}

final paProfileProvider =
    AsyncNotifierProvider<PaProfileNotifier, PaLoadResult<PaProfile>>(
      PaProfileNotifier.new,
    );

/// PA evolution revisions (`GET /api/v1/pa/revisions` & `POST .../revert`).
class PaRevisionsNotifier
    extends AsyncNotifier<PaLoadResult<List<PaRevisionRecord>>> {
  @override
  Future<PaLoadResult<List<PaRevisionRecord>>> build() async {
    final api = ref.watch(apiClientProvider);
    if (api == null) return const PaLoadResult.empty();
    return _fetch(api);
  }

  Future<PaLoadResult<List<PaRevisionRecord>>> _fetch(ApiClient api) async {
    try {
      final items = await api.listPaRevisions();
      return PaLoadResult.ready(items);
    } catch (error) {
      if (ApiClient.isPaUnsupportedError(error)) {
        return const PaLoadResult.unsupported();
      }
      rethrow;
    }
  }

  Future<void> refresh() async {
    final api = ref.read(apiClientProvider);
    if (api == null) {
      state = const AsyncData(PaLoadResult.empty());
      return;
    }
    state = await AsyncValue.guard(() => _fetch(api));
  }

  Future<PaRevisionRecord> revert(String revisionId) async {
    final api = ref.read(apiClientProvider);
    if (api == null) {
      throw ApiException(0, 'offline', 'No active endpoint');
    }
    final reverted = await api.revertPaRevision(revisionId);
    final existing = state.valueOrNull?.data;
    if (existing != null) {
      state = AsyncData(
        PaLoadResult.ready([
          for (final item in existing)
            if (item.revisionId == reverted.revisionId) reverted else item,
        ]),
      );
    }
    await Future.wait([
      refresh(),
      ref.read(paProfileProvider.notifier).refresh(),
      ref.read(paStateProvider.notifier).refresh(),
    ]);
    return reverted;
  }
}

final paRevisionsProvider =
    AsyncNotifierProvider<
      PaRevisionsNotifier,
      PaLoadResult<List<PaRevisionRecord>>
    >(PaRevisionsNotifier.new);

/// Local log item for messages sent through the PA Cockpit `对话` tab.
class PaChatEntry {
  final String clientMsgId;
  final String text;
  final String status; // 'sending' | 'dispatched' | 'queued_offline' | 'failed'
  final String? messageId;
  final String? contextProposalId;
  final String? contextProposalTitle;
  final int? sessionId;
  final String? sessionTitle;
  final String? errorText;
  final DateTime createdAt;

  const PaChatEntry({
    required this.clientMsgId,
    required this.text,
    required this.status,
    this.messageId,
    this.contextProposalId,
    this.contextProposalTitle,
    this.sessionId,
    this.sessionTitle,
    this.errorText,
    required this.createdAt,
  });

  PaChatEntry copyWith({
    String? status,
    String? messageId,
    int? sessionId,
    String? sessionTitle,
    String? errorText,
  }) => PaChatEntry(
    clientMsgId: clientMsgId,
    text: text,
    status: status ?? this.status,
    messageId: messageId ?? this.messageId,
    contextProposalId: contextProposalId,
    contextProposalTitle: contextProposalTitle,
    sessionId: sessionId ?? this.sessionId,
    sessionTitle: sessionTitle ?? this.sessionTitle,
    errorText: errorText ?? this.errorText,
    createdAt: createdAt,
  );
}

/// Preferred PA model chosen before the persistent PA session exists or
/// persisted after a runtime update.
typedef PaModelPreference = ({
  String? backendKey,
  String model,
  String? reasoningEffort,
});

/// Effective PA runtime selection (`backendKey` + `model`).
typedef PaRuntimeState = ({String? backendKey, String? model});

final paPreferredModelProvider = StateProvider<PaModelPreference?>((ref) {
  ref.watch(endpointProvider);
  return null;
});

/// Current PA runtime backend & model, combining local preference with
/// authoritative `GET /api/v1/pa/state`.
final paRuntimeStateProvider = Provider<PaRuntimeState>((ref) {
  final paState = ref.watch(
    paStateProvider.select((v) => v.valueOrNull?.data?.paState),
  );
  final preferred = ref.watch(paPreferredModelProvider);
  return (
    backendKey: preferred?.backendKey ?? paState?.backendKey,
    model: (preferred != null && preferred.model.isNotEmpty)
        ? preferred.model
        : paState?.model,
  );
});

/// Session ID discovered immediately from `POST /api/v1/pa/messages` before
/// `GET /api/v1/pa/state` refreshes.
final paDiscoveredSessionIdProvider = StateProvider<int?>((ref) {
  ref.watch(endpointProvider);
  return null;
});

/// Active persistent PA session ID, preferring authoritative `pa_state`
/// cursor and falling back to the fast-path ID returned by `POST /pa/messages`.
class PaIncognitoNotifier extends AutoDisposeNotifier<int?> {
  @override
  int? build() {
    final api = ref.watch(apiClientProvider);
    int? current;
    listenSelf((previous, next) => current = next);
    ref.onDispose(() {
      final id = current;
      if (id != null && api != null) {
        unawaited(api.endPaIncognito(id).catchError((_) {}));
      }
    });
    return null;
  }

  void setSession(int? id) => state = id;
}

final paIncognitoProvider =
    NotifierProvider.autoDispose<PaIncognitoNotifier, int?>(
      PaIncognitoNotifier.new,
    );

final paVisibleSessionProvider = Provider.autoDispose<int?>(
  (ref) =>
      ref.watch(paIncognitoProvider) ?? ref.watch(paActiveSessionIdProvider),
);

final paActiveSessionIdProvider = Provider<int?>((ref) {
  final fromState = ref.watch(
    paStateProvider.select((v) => v.valueOrNull?.data?.activeSessionId),
  );
  if (fromState != null) return fromState;
  return ref.watch(paDiscoveredSessionIdProvider);
});

class PaChatNotifier extends Notifier<List<PaChatEntry>> {
  /// Interval between background `GET /api/v1/pa/state` polls while a first
  /// message is actively in flight / waiting for ACK.
  static Duration sessionPollInterval = const Duration(seconds: 1);

  /// Slower backoff interval when polling in an idle state so background polls
  /// do not churn the UI thread.
  static Duration idleSessionPollInterval = const Duration(seconds: 5);
  static const int maxSessionPollAttempts = 5;

  Timer? _sessionPollTimer;
  int _sessionPollAttempts = 0;

  @override
  List<PaChatEntry> build() {
    ref.watch(endpointProvider);
    ref.listen<AsyncValue<Envelope>>(eventStreamProvider, (_, ev) {
      if (_sessionPollTimer == null) return;
      ev.whenData((env) {
        if (env.type == 'pa.updated' || env.type == 'session.created') {
          final api = ref.read(apiClientProvider);
          if (api != null) unawaited(_pollForActiveSession(api));
        }
      });
    });
    ref.onDispose(_stopSessionPolling);
    _stopSessionPolling();
    return const [];
  }

  void _stopSessionPolling() {
    _sessionPollTimer?.cancel();
    _sessionPollTimer = null;
    _sessionPollAttempts = 0;
  }

  bool _hasInFlightSessionWork() {
    if (state.any((entry) => entry.status == 'sending')) {
      return true;
    }
    final activeId = ref.read(paActiveSessionIdProvider);
    if (activeId == null) return false;
    final sessions = ref.read(sessionsProvider).valueOrNull;
    if (sessions == null) return false;
    for (final s in sessions) {
      if (s.id == activeId && s.status == 'busy') return true;
    }
    return false;
  }

  Duration _nextPollDelay() {
    // Preserve fast sub-second intervals configured by unit tests.
    if (sessionPollInterval < const Duration(seconds: 1)) {
      return sessionPollInterval;
    }
    if (_sessionPollAttempts == 0 || _hasInFlightSessionWork()) {
      return sessionPollInterval;
    }
    return idleSessionPollInterval;
  }

  void _scheduleNextPoll(ApiClient api) {
    _sessionPollTimer?.cancel();
    _sessionPollTimer = Timer(_nextPollDelay(), () {
      unawaited(_pollForActiveSession(api));
    });
  }

  void _startSessionPolling(ApiClient api) {
    _stopSessionPolling();
    _scheduleNextPoll(api);
  }

  Future<void> _pollForActiveSession(ApiClient api) async {
    if (!identical(ref.read(apiClientProvider), api)) {
      _stopSessionPolling();
      return;
    }
    if (ref.read(paActiveSessionIdProvider) != null) {
      _stopSessionPolling();
      return;
    }
    _sessionPollAttempts++;
    try {
      await ref.read(paStateProvider.notifier).refresh();
      final discovered =
          ref.read(paStateProvider).valueOrNull?.data?.activeSessionId;
      if (discovered != null) {
        ref.read(paDiscoveredSessionIdProvider.notifier).state = discovered;
        _stopSessionPolling();
        return;
      }
    } catch (_) {
      // Transient polling errors should not disrupt the chat UI.
    }
    if (_sessionPollAttempts >= maxSessionPollAttempts) {
      _stopSessionPolling();
      return;
    }
    _scheduleNextPoll(api);
  }

  Future<PaMessageReceipt?> send({
    List<Map<String, dynamic>> attachments = const [],
    String? mode,
    required String text,
    int? sessionId,
    PaProposal? contextProposal,
    String? targetDeviceId,
    String? backendKey,
    String? model,
    String? reasoningEffort,
  }) async {
    final trimmed = text.trim();
    if (trimmed.isEmpty && attachments.isEmpty) return null;
    final api = ref.read(apiClientProvider);
    if (api == null) return null;
    final preferred = ref.read(paPreferredModelProvider);
    final effectiveBackendKey = backendKey ?? preferred?.backendKey;
    final effectiveModel = model ?? preferred?.model;
    final effectiveEffort = reasoningEffort ?? preferred?.reasoningEffort;
    final boundSessionId = sessionId ?? ref.read(paVisibleSessionProvider);
    final clientMsgId = ApiClient.newRequestId();
    final pending = PaChatEntry(
      clientMsgId: clientMsgId,
      text: [
        if (trimmed.isNotEmpty) trimmed,
        for (final file in attachments) 'Attached file: ${file["path"]}',
      ].join('\n'),
      status: 'sending',
      sessionId: boundSessionId,
      contextProposalId: contextProposal?.id,
      contextProposalTitle: contextProposal?.title,
      createdAt: DateTime.now(),
    );
    state = [...state, pending];
    try {
      final receipt = await api.sendPaMessage(
        attachments: attachments,
        mode: mode,
        text: trimmed,
        clientMsgId: clientMsgId,
        contextProposalId: contextProposal?.id,
        targetDeviceId: targetDeviceId,
        backendKey: effectiveBackendKey,
        model: effectiveModel,
        reasoningEffort: effectiveEffort,
      );
      state = [
        for (final entry in state)
          if (entry.clientMsgId == clientMsgId)
            entry.copyWith(
              status: receipt.status,
              messageId: receipt.messageId,
              sessionId: receipt.sessionId,
              sessionTitle: receipt.sessionTitle,
            )
          else
            entry,
      ];
      if (receipt.sessionId != null) {
        _stopSessionPolling();
        ref.read(paDiscoveredSessionIdProvider.notifier).state =
            receipt.sessionId;
        unawaited(ref.read(paStateProvider.notifier).refresh());
      } else if (receipt.isDispatched &&
          ref.read(paActiveSessionIdProvider) == null) {
        _startSessionPolling(api);
      }
      return receipt;
    } catch (error) {
      state = [
        for (final entry in state)
          if (entry.clientMsgId == clientMsgId)
            entry.copyWith(status: 'failed', errorText: '$error')
          else
            entry,
      ];
      rethrow;
    }
  }

  /// Archives the current PA thread to memory and resets local chat stream
  /// state so the user starts a clean new topic.
  Future<PaThreadRotateResponse> rotateThread({String? summaryHint}) async {
    final api = ref.read(apiClientProvider);
    if (api == null) {
      throw ApiException(0, 'offline', 'No active endpoint');
    }
    final response = await api.rotatePaThread(summaryHint: summaryHint);
    _stopSessionPolling();
    state = const [];
    ref.read(paDiscoveredSessionIdProvider.notifier).state = null;
    ref.read(paStateProvider.notifier).clearActiveSessionCursor();
    await Future.wait([
      ref.read(paStateProvider.notifier).refresh(),
      ref.read(paProfileProvider.notifier).refresh(),
    ]);
    return response;
  }
}

final paChatProvider = NotifierProvider<PaChatNotifier, List<PaChatEntry>>(
  PaChatNotifier.new,
);

final paConfigProvider = FutureProvider.autoDispose(
  (ref) {
    // Re-fetch on identity changes or handoff, not on every lease heartbeat.
    ref.watch(paStateProvider.select((value) {
      final state = value.valueOrNull?.data?.paState;
      return (
        state?.primaryDeviceId,
        state?.name,
        state?.avatar,
        state?.avatarImage,
        state?.backgroundImage,
        state?.backgroundEnabled,
      );
    }));
    return ref.watch(apiClientProvider)!.getPaConfig();
  },
);
final paGitConfigProvider = FutureProvider.autoDispose<PaGitSyncInfo>(
  (ref) => ref.watch(apiClientProvider)!.getPaGitConfig(),
);
final paFileProvider = FutureProvider.autoDispose
    .family<PaFileDocument, String>(
      (ref, name) => ref.watch(apiClientProvider)!.getPaFile(name),
    );
final paDecisionsProvider = FutureProvider.autoDispose<PaDecisionQueue?>(
  (ref) async {
    final api = ref.watch(apiClientProvider);
    if (api == null) return null;
    try {
      return await api.getPaDecisions();
    } catch (_) {
      return null;
    }
  },
);
final paReflectionsProvider = FutureProvider.autoDispose(
  (ref) => ref.watch(apiClientProvider)!.listPaReflections(),
);
final paReflectionProvider = FutureProvider.autoDispose
    .family<PaReflectionDetail, String>(
      (ref, date) => ref.watch(apiClientProvider)!.getPaReflection(date),
    );

/// Live PA identity snapshot derived from `paStateProvider`.
typedef PaIdentity = ({
  String name,
  String? avatar,
  SessionImageRef? avatarImage,
  SessionImageRef? backgroundImage,
  bool backgroundEnabled,
  int sopRulesCount,
});

final paIdentityProvider = Provider<PaIdentity>((ref) {
  final result = ref.watch(paStateProvider.select((v) => v.valueOrNull));
  // Relay state can carry stale/default identity. Its config route targets
  // the primary, which may differ from the currently selected device.
  final api = ref.watch(apiClientProvider);
  // AsyncLoading retains the previous AsyncValue. Only use identity that was
  // fetched for the currently selected desktop.
  final paState = result?.endpointKey == api?.endpoint.storageKey
      ? result?.data?.paState
      : null;
  final useConfig = api != null && paState != null &&
      (api.endpoint.isRelay ||
          (paState.name == 'PA' && paState.avatar == null &&
              paState.avatarImage == null));
  final config = useConfig ? ref.watch(paConfigProvider).asData?.value : null;
  SessionImageRef? routed(SessionImageRef? image) {
    if (image == null || image.deviceId != null || api?.endpoint.isRelay != true) return image;
    return SessionImageRef(id: image.id, mime: image.mime, size: image.size,
        deviceId: paState?.primaryDeviceId);
  }
  final name = (config?.name ?? paState?.name)?.trim() ?? '';
  return (
    name: name.isNotEmpty ? name : defaultPaName,
    avatar: config != null ? config.avatar : paState?.avatar,
    avatarImage: routed(config != null ? config.avatarImage : paState?.avatarImage),
    backgroundImage: routed(config != null ? config.backgroundImage : paState?.backgroundImage),
    backgroundEnabled: config?.backgroundEnabled ?? paState?.backgroundEnabled ?? true,
    sopRulesCount: config?.sopRulesCount ?? paState?.sopRulesCount ?? 0,
  );
});

/// A local proposal is also exposed as a bot task with the same ID.
int paReviewCount(PaStateResponse? state, List<BotTask> tasks) {
  final ids = state?.snapshot.pendingProposals.toSet() ?? <String>{};
  return (state?.pendingProposalsCount ?? 0) +
      tasks.where((t) => t.status == BotTaskStatus.needsUser && !ids.contains(t.id)).length;
}

final activityPageProvider = FutureProvider.autoDispose
    .family<Map<String, dynamic>, bool>((ref, completed) async {
      final api = ref.watch(apiClientProvider);
      ref.listen(eventStreamProvider, (_, next) {
        next.whenData((env) {
          if (const {
            'activity.updated',
            'pa.updated',
            'bot.board.updated',
            'connection.hello',
          }.contains(env.type)) {
            ref.invalidateSelf();
          }
        });
      });
      return api == null
          ? {
              'items': [],
              'summary': {'action_count': 0},
            }
          : await api.getActivity(completed: completed);
    });
final activityProvider = activityPageProvider(false);

/// Lightweight in-memory title cache for sessions, archived sub-sessions,
/// partner main sessions, and tasks. Keeps resolved titles available even after
/// a child session finishes and leaves the live `sessionsProvider` list.
class SessionTitleCacheNotifier extends Notifier<Map<String, String>> {
  static const int _maxEntries = 500;

  @override
  Map<String, String> build() {
    ref.watch(endpointProvider);
    final initial = <String, String>{};
    _absorbSessionsInto(initial, ref.read(sessionsProvider).valueOrNull);
    _absorbPaStateInto(initial, ref.read(paStateProvider).valueOrNull?.data);
    _absorbBotTasksInto(initial, ref.read(botTasksProvider).valueOrNull);
    _absorbBotRosterInto(initial, ref.read(botRosterProvider).valueOrNull);

    ref.listen<AsyncValue<List<SessionDto>>>(sessionsProvider, (_, next) {
      final list = next.valueOrNull;
      if (list != null) recordSessions(list);
    });
    ref.listen<AsyncValue<PaLoadResult<PaStateResponse>>>(paStateProvider, (
      _,
      next,
    ) {
      final data = next.valueOrNull?.data;
      if (data != null) recordPaState(data);
    });
    ref.listen<AsyncValue<List<BotTask>>>(botTasksProvider, (_, next) {
      final list = next.valueOrNull;
      if (list != null) recordBotTasks(list);
    });
    ref.listen<AsyncValue<BotRoster>>(botRosterProvider, (_, next) {
      final roster = next.valueOrNull;
      if (roster != null) recordBotRoster(roster);
    });
    return Map<String, String>.unmodifiable(initial);
  }

  void recordSessions(List<SessionDto> sessions) {
    final updates = <String, String>{};
    _absorbSessionsInto(updates, sessions);
    recordAll(updates);
  }

  void recordPaState(PaStateResponse data) {
    final updates = <String, String>{};
    _absorbPaStateInto(updates, data);
    recordAll(updates);
  }

  void recordBotTasks(List<BotTask> tasks) {
    final updates = <String, String>{};
    _absorbBotTasksInto(updates, tasks);
    recordAll(updates);
  }

  void recordBotRoster(BotRoster roster) {
    final updates = <String, String>{};
    _absorbBotRosterInto(updates, roster);
    recordAll(updates);
  }

  void recordAll(Map<String, String> updates) {
    if (updates.isEmpty) return;
    var changed = false;
    for (final entry in updates.entries) {
      final key = entry.key.trim();
      final value = entry.value.trim();
      if (key.isEmpty || value.isEmpty) continue;
      if (state[key] != value) {
        changed = true;
        break;
      }
    }
    if (!changed) return;
    final next = Map<String, String>.of(state);
    for (final entry in updates.entries) {
      final key = entry.key.trim();
      final value = entry.value.trim();
      if (key.isEmpty || value.isEmpty) continue;
      next.remove(key);
      next[key] = value;
    }
    while (next.length > _maxEntries) {
      next.remove(next.keys.first);
    }
    state = Map<String, String>.unmodifiable(next);
  }

  static void _put(Map<String, String> out, String? key, String? title) {
    final k = key?.trim();
    final t = title?.trim();
    if (k == null || k.isEmpty || t == null || t.isEmpty) return;
    out[k] = t;
  }

  static void _absorbSessionsInto(
    Map<String, String> out,
    List<SessionDto>? sessions,
  ) {
    if (sessions == null) return;
    for (final s in sessions) {
      final title = s.title.trim();
      if (title.isEmpty) continue;
      _put(out, '${s.id}', title);
      final uuid = s.sessionUuid?.trim();
      if (uuid != null && uuid.isNotEmpty) {
        _put(out, uuid, title);
        if (s.backendKey.isNotEmpty) {
          _put(out, 'kode:${s.backendKey}:$uuid', title);
        }
        final runtime = s.runtimeBackendKey?.trim();
        if (runtime != null && runtime.isNotEmpty) {
          _put(out, 'kode:$runtime:$uuid', title);
        }
      }
    }
  }

  static void _absorbPaStateInto(
    Map<String, String> out,
    PaStateResponse? data,
  ) {
    if (data == null) return;
    for (final device in data.devices) {
      for (final partner in device.partners) {
        final name = partner.name.trim();
        if (name.isEmpty) continue;
        _put(out, partner.botId, name);
        _put(out, partner.mainSessionId, name);
      }
      for (final task in device.partnerTasks) {
        final label = task.label.trim().isNotEmpty
            ? task.label.trim()
            : (task.botName?.trim() ?? '');
        if (label.isEmpty) continue;
        _put(out, task.sessionUuid, label);
        _put(out, task.sessionId, label);
        _put(out, task.messagingSessionId, label);
      }
      for (final contact in device.activeContacts) {
        final name = contact.botName.trim().isNotEmpty
            ? contact.botName.trim()
            : contact.summary.trim();
        if (name.isEmpty) continue;
        _put(out, contact.targetSessionUuid, name);
        _put(out, contact.targetSessionId, name);
        _put(out, contact.messagingSessionId, name);
      }
    }
    for (final collab in data.recentCollabs) {
      final name = collab.botName.trim().isNotEmpty
          ? collab.botName.trim()
          : collab.summary.trim();
      if (name.isEmpty) continue;
      _put(out, collab.targetSessionUuid, name);
      _put(out, collab.targetSessionId, name);
    }
  }

  static void _absorbBotTasksInto(
    Map<String, String> out,
    List<BotTask>? tasks,
  ) {
    if (tasks == null) return;
    for (final task in tasks) {
      final title = task.title.trim();
      if (title.isEmpty) continue;
      _put(out, task.sessionUuid, title);
      if (task.sessionId != null) {
        _put(out, '${task.sessionId}', title);
      }
    }
  }

  static void _absorbBotRosterInto(
    Map<String, String> out,
    BotRoster? roster,
  ) {
    if (roster == null) return;
    for (final bot in roster.bots) {
      final name = bot.name.trim();
      if (name.isEmpty) continue;
      _put(out, bot.id, name);
      for (final alias in roster.mainAliases[bot.id] ?? const <String>[]) {
        _put(out, alias, name);
      }
    }
  }
}

final sessionTitleCacheProvider =
    NotifierProvider<SessionTitleCacheNotifier, Map<String, String>>(
      SessionTitleCacheNotifier.new,
    );

bool _samePaLoadResult(
  PaLoadResult<PaStateResponse> a,
  PaLoadResult<PaStateResponse> b,
) {
  if (identical(a, b)) return true;
  if (a.unsupported != b.unsupported || a.endpointKey != b.endpointKey) {
    return false;
  }
  final da = a.data;
  final db = b.data;
  if (identical(da, db)) return true;
  if (da == null || db == null) return false;
  return _paStateSignature(da) == _paStateSignature(db);
}

String _paStateSignature(PaStateResponse r) {
  final s = r.paState;
  final buf = StringBuffer()
    ..write(s.name)
    ..write('|')
    ..write(s.avatar)
    ..write('|')
    ..write(s.avatarImage?.id)
    ..write('|')
    ..write(s.backgroundImage?.id)
    ..write('|')
    ..write(s.backgroundEnabled)
    ..write('|')
    ..write(s.sopRulesCount)
    ..write('|')
    ..write(s.primaryDeviceId)
    ..write('|')
    ..write(s.activeSessionCursor)
    ..write('|')
    ..write(s.backendKey)
    ..write('|')
    ..write(s.model)
    ..write('|')
    ..write(s.reasoningEffort)
    ..write('|')
    ..write(r.compactStatus?.phase)
    ..write('|')
    ..write(r.compactStatus?.summary)
    ..write('|')
    ..write(r.compactStatus?.atMs)
    ..write('|')
    ..write(r.pendingProposalsCount)
    ..write('|')
    ..write(r.pendingInboxCount)
    ..write('|')
    ..write(r.devices.length)
    ..write('|')
    ..write(r.recentCollabs.length);
  for (final d in r.devices) {
    buf
      ..write(';')
      ..write(d.deviceId)
      ..write(':')
      ..write(d.online)
      ..write(':')
      ..write(d.partners.length)
      ..write(':')
      ..write(d.partnerTasks.length)
      ..write(':')
      ..write(d.activeContacts.length);
    for (final t in d.partnerTasks) {
      buf
        ..write(',')
        ..write(t.taskId)
        ..write(':')
        ..write(t.status)
        ..write(':')
        ..write(t.updatedAtMs);
    }
    for (final c in d.activeContacts) {
      buf
        ..write(',')
        ..write(c.dispatchId)
        ..write(':')
        ..write(c.status)
        ..write(':')
        ..write(c.updatedAtMs);
    }
  }
  for (final c in r.recentCollabs) {
    buf
      ..write(';')
      ..write(c.id)
      ..write(':')
      ..write(c.state)
      ..write(':')
      ..write(c.updatedAtMs);
  }
  return buf.toString();
}
