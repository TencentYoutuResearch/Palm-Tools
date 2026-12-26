/// Riverpod state for PA cockpit, proposals, cognitive profile, and privacy.
library;

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../api/api_client.dart';
import '../protocol/pa.dart';
import 'providers.dart';

/// Wraps a PA payload with graceful 404/unsupported degradation.
class PaLoadResult<T> {
  final T? data;
  final bool unsupported;

  const PaLoadResult._({this.data, this.unsupported = false});

  const PaLoadResult.ready(T value) : this._(data: value);
  const PaLoadResult.unsupported() : this._(unsupported: true);
  const PaLoadResult.empty() : this._();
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
    try {
      final res = await api.getPaState();
      return PaLoadResult.ready(res);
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

  Future<PaProfile> saveTasteSlot(PaTasteSlot slot, String value) async {
    final api = ref.read(apiClientProvider);
    if (api == null) throw ApiException(0, 'offline', 'No active endpoint');
    final current = state.valueOrNull?.data ?? PaProfile.empty();
    final nextSlots = Map<String, String>.from(current.tasteSlots)
      ..[slot.wireKey] = value.trim();
    try {
      final updated = await api.updatePaProfile(
        expectedVersion: current.version,
        tasteSlots: nextSlots,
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

class PaChatNotifier extends Notifier<List<PaChatEntry>> {
  @override
  List<PaChatEntry> build() {
    ref.watch(endpointProvider);
    return const [];
  }

  Future<PaMessageReceipt?> send({
    required String text,
    PaProposal? contextProposal,
    String? targetDeviceId,
  }) async {
    final trimmed = text.trim();
    if (trimmed.isEmpty) return null;
    final api = ref.read(apiClientProvider);
    if (api == null) return null;
    final clientMsgId = ApiClient.newRequestId();
    final pending = PaChatEntry(
      clientMsgId: clientMsgId,
      text: trimmed,
      status: 'sending',
      contextProposalId: contextProposal?.id,
      contextProposalTitle: contextProposal?.title,
      createdAt: DateTime.now(),
    );
    state = [...state, pending];
    try {
      final receipt = await api.sendPaMessage(
        text: trimmed,
        clientMsgId: clientMsgId,
        contextProposalId: contextProposal?.id,
        targetDeviceId: targetDeviceId,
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
}

final paChatProvider = NotifierProvider<PaChatNotifier, List<PaChatEntry>>(
  PaChatNotifier.new,
);
