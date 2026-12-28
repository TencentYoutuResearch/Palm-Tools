class ModelQuotaSnapshot {
  const ModelQuotaSnapshot(this.fetchedAt, this.backends);

  final DateTime fetchedAt;
  final List<BackendQuota> backends;

  factory ModelQuotaSnapshot.fromJson(Map<String, dynamic> json) =>
      ModelQuotaSnapshot(
        DateTime.fromMillisecondsSinceEpoch(json['fetched_at_ms'] as int),
        (json['backends'] as List)
            .cast<Map<String, dynamic>>()
            .map(BackendQuota.fromJson)
            .toList(growable: false),
      );

  BackendQuota? forBackend(String? key) {
    final canonical = key?.split(':').last;
    return backends.where((quota) => quota.backend == canonical).firstOrNull;
  }
}

class BackendQuota {
  const BackendQuota(this.backend, this.plan, this.windows);
  final String backend;
  final String? plan;
  final List<QuotaWindow> windows;

  double? get remaining => windows.isEmpty
      ? null
      : windows.map((w) => w.remaining).reduce((a, b) => a < b ? a : b);

  /// Only show model-specific quota where the provider identifies its window.
  double? modelRemaining(String model, [String? label]) {
    String normalize(String value) =>
        value.toLowerCase().replaceAll(RegExp('[^a-z0-9]'), '');
    final key = normalize(model);
    final name = normalize(label ?? model);
    final family = const ['opus', 'sonnet'].where(key.contains).firstOrNull;
    final matches = windows
        .where((window) {
          final windowLabel = normalize(window.label);
          if (backend == 'gemini') {
            return windowLabel == key || windowLabel == name;
          }
          if (backend == 'claude' || backend == 'tclaude') {
            return family != null && window.id == 'seven_day_$family';
          }
          return false;
        })
        .map((window) => window.remaining);
    return matches.isEmpty ? null : matches.reduce((a, b) => a < b ? a : b);
  }

  factory BackendQuota.fromJson(Map<String, dynamic> json) => BackendQuota(
    json['backend'] as String,
    json['plan'] as String?,
    (json['windows'] as List)
        .cast<Map<String, dynamic>>()
        .map(QuotaWindow.fromJson)
        .toList(growable: false),
  );
}

class QuotaWindow {
  const QuotaWindow(this.id, this.label, this.remaining, this.resetsAt);
  final String id;
  final String label;
  final double remaining;
  final DateTime? resetsAt;

  factory QuotaWindow.fromJson(Map<String, dynamic> json) {
    final reset = json['resets_at_ms'] as int?;
    return QuotaWindow(
      json['id'] as String,
      json['label'] as String,
      (json['remaining_percent'] as num).toDouble().clamp(0, 100),
      reset == null ? null : DateTime.fromMillisecondsSinceEpoch(reset),
    );
  }
}
