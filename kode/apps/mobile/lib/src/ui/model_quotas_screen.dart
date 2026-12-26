import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../l10n/app_strings.dart';
import '../protocol/model_quota.dart';
import '../state/model_quotas.dart';
import '../state/providers.dart';
import 'glass.dart';

class ModelQuotasScreen extends ConsumerStatefulWidget {
  const ModelQuotasScreen({super.key});

  @override
  ConsumerState<ModelQuotasScreen> createState() => _ModelQuotasScreenState();
}

class _ModelQuotasScreenState extends ConsumerState<ModelQuotasScreen> {
  bool _allDevices = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) unawaited(_refresh());
    });
  }

  Future<void> _refresh({bool force = false}) async {
    final api = ref.read(apiClientProvider);
    if (api != null) {
      await ref.read(modelQuotasProvider.notifier).load(api, force: force);
    }
  }

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final active = ref.watch(endpointProvider);
    final endpoints = ref.watch(savedEndpointsProvider);
    final cache = ref.watch(modelQuotasProvider);
    final current = active == null ? null : cache[quotaDeviceKey(active)];
    final entries = _allDevices
        ? <({String name, QuotaEntry? quota})>[
            for (final endpoint in endpoints)
              if (cache[quotaDeviceKey(endpoint)]?.snapshot != null &&
                  (active == null ||
                      quotaDeviceKey(endpoint) != quotaDeviceKey(active)))
                (
                  name: endpoint.activeWorkerName,
                  quota: cache[quotaDeviceKey(endpoint)],
                ),
            if (active != null) (name: active.activeWorkerName, quota: current),
          ]
        : [(name: active?.activeWorkerName ?? '', quota: current)];
    return GlassScaffold(
      appBar: GlassAppBar(
        showBackButton: false,
        title: Text(s.glassQuotas),
        actions: [
          IconButton(
            tooltip: s.glassRefresh,
            onPressed: current?.loading == true
                ? null
                : () => _refresh(force: true),
            icon: const Icon(Icons.refresh_rounded),
          ),
        ],
      ),
      body: RefreshIndicator(
        onRefresh: () => _refresh(force: true),
        child: ListView(
          padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
          physics: const AlwaysScrollableScrollPhysics(),
          children: [
            SegmentedButton<bool>(
              segments: [
                ButtonSegment(value: false, label: Text(s.glassCurrentDevice)),
                ButtonSegment(value: true, label: Text(s.glassCachedDevices)),
              ],
              selected: {_allDevices},
              showSelectedIcon: false,
              onSelectionChanged: (values) =>
                  setState(() => _allDevices = values.single),
            ),
            const SizedBox(height: 16),
            for (final entry in entries) ...[
              if (entry.name.isNotEmpty)
                Text(
                  entry.name,
                  style: Theme.of(context).textTheme.titleMedium,
                ),
              const SizedBox(height: 8),
              if (entry.quota?.loading == true)
                const LinearProgressIndicator(minHeight: 2),
              if (entry.quota?.snapshot case final snapshot?) ...[
                if (entry.quota!.offline ||
                    (_allDevices && entry.name != active?.activeWorkerName))
                  Text(
                    s.glassCachedAt(
                      MaterialLocalizations.of(context).formatTimeOfDay(
                        TimeOfDay.fromDateTime(snapshot.fetchedAt),
                      ),
                    ),
                  ),
                for (final quota in snapshot.backends)
                  if (quota.remaining != null)
                    Padding(
                      padding: const EdgeInsets.only(top: 8),
                      child: _QuotaCard(quota: quota),
                    ),
              ],
              if (entry.quota?.loading != true && entry.quota?.snapshot == null)
                Text(
                  entry.quota?.offline == true
                      ? s.glassQuotaOffline
                      : s.glassQuotaEmpty,
                ),
              const SizedBox(height: 12),
            ],
          ],
        ),
      ),
    );
  }
}

class _QuotaCard extends StatelessWidget {
  const _QuotaCard({required this.quota});
  final BackendQuota quota;

  @override
  Widget build(BuildContext context) {
    final remaining = quota.remaining!;
    final theme = Theme.of(context);
    final s = AppStrings.of(context);
    final attention = remaining == 0
        ? theme.colorScheme.error
        : theme.colorScheme.primary;
    return GlassSurface(
      radius: 18,
      child: ExpansionTile(
        title: Row(
          children: [
            Expanded(child: Text(quota.backend)),
            Text(
              '${remaining.toStringAsFixed(0)}%',
              style: TextStyle(
                color: attention,
                fontFeatures: const [FontFeature.tabularFigures()],
              ),
            ),
          ],
        ),
        subtitle: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            if (quota.plan case final plan?) Text(plan),
            const SizedBox(height: 6),
            LinearProgressIndicator(
              value: remaining / 100,
              minHeight: 3,
              color: attention,
              borderRadius: BorderRadius.circular(4),
            ),
            if (remaining < 20)
              Padding(
                padding: const EdgeInsets.only(top: 5),
                child: Text(
                  remaining == 0 ? s.glassExhausted : s.glassLowQuota,
                  style: theme.textTheme.labelSmall?.copyWith(color: attention),
                ),
              ),
          ],
        ),
        children: [
          for (final window in quota.windows)
            ListTile(
              dense: true,
              title: Text(window.label),
              subtitle: window.resetsAt == null
                  ? null
                  : _ResetClock(window.resetsAt!),
              trailing: Text('${window.remaining.toStringAsFixed(0)}%'),
            ),
        ],
      ),
    );
  }
}

class _ResetClock extends StatelessWidget {
  const _ResetClock(this.reset);
  final DateTime reset;

  @override
  Widget build(BuildContext context) => StreamBuilder<int>(
    stream: Stream.periodic(const Duration(seconds: 1), (n) => n),
    builder: (context, _) {
      final seconds = reset
          .difference(DateTime.now())
          .inSeconds
          .clamp(0, 1 << 30);
      final hours = seconds ~/ 3600;
      final minutes = (seconds ~/ 60 % 60).toString().padLeft(2, '0');
      final remainder = (seconds % 60).toString().padLeft(2, '0');
      return Text(
        AppStrings.of(context).glassResetIn('$hours:$minutes:$remainder'),
      );
    },
  );
}
