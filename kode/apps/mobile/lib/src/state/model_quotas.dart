import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../api/api_client.dart';
import '../protocol/model_quota.dart';
import '../protocol/protocol.dart';
import 'providers.dart';

typedef QuotaEntry = ({
  ModelQuotaSnapshot? snapshot,
  bool offline,
  bool unsupported,
  bool loading,
});

String quotaDeviceKey(Endpoint endpoint) =>
    '${endpoint.storageKey}::${endpoint.activeWorkerId}';

final modelQuotasProvider =
    NotifierProvider<ModelQuotas, Map<String, QuotaEntry>>(ModelQuotas.new);

class ModelQuotas extends Notifier<Map<String, QuotaEntry>> {
  final _attempts = <String, DateTime>{};

  @override
  Map<String, QuotaEntry> build() => {};

  Future<void> load(ApiClient api, {bool force = false}) async {
    final key = quotaDeviceKey(api.endpoint);
    final previous = state[key];
    if (previous?.loading == true) return;
    final now = DateTime.now();
    final last = _attempts[key];
    if (last != null &&
        now.difference(last) < Duration(seconds: force ? 15 : 120)) {
      return;
    }
    _attempts[key] = now;
    state = {
      ...state,
      key: (
        snapshot: previous?.snapshot,
        offline: previous?.offline ?? false,
        unsupported: previous?.unsupported ?? false,
        loading: true,
      ),
    };
    ModelQuotaSnapshot? snapshot;
    var offline = false;
    try {
      snapshot = await api.modelQuota(force: force);
    } catch (_) {
      offline = true;
      snapshot = previous?.snapshot;
    }
    state = {
      ...state,
      key: (
        snapshot: snapshot,
        offline: offline,
        unsupported: !offline && snapshot == null,
        loading: false,
      ),
    };
  }
}

final activeQuotaProvider = Provider<ModelQuotaSnapshot?>((ref) {
  final endpoint = ref.watch(endpointProvider);
  final quotas = ref.watch(modelQuotasProvider);
  return endpoint == null ? null : quotas[quotaDeviceKey(endpoint)]?.snapshot;
});
