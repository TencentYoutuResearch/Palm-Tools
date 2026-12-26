import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../l10n/app_strings.dart';
import '../protocol/model_quota.dart';
import '../state/model_quotas.dart';
import '../state/providers.dart';
import 'glass.dart';
import 'glass_tabs.dart';
import 'theme.dart';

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
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final zh = Localizations.localeOf(context).languageCode == 'zh';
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
    final bottomClearance = GlassTabs.bottomClearance(context) + 24;

    return GlassScaffold(
      body: Column(
        children: [
          SafeArea(
            bottom: false,
            child: Padding(
              padding: const EdgeInsets.fromLTRB(20, 10, 16, 6),
              child: Row(
                children: [
                  Text(
                    zh ? '订阅余量' : s.glassQuotas,
                    style: Theme.of(context).textTheme.displayLarge?.copyWith(
                      fontSize: 28,
                      fontWeight: FontWeight.w700,
                      letterSpacing: -0.6,
                    ),
                  ),
                  const Spacer(),
                  GlassSurface(
                    radius: 20,
                    blur: true,
                    floating: true,
                    subtle: true,
                    child: InkWell(
                      borderRadius: BorderRadius.circular(20),
                      onTap: current?.loading == true
                          ? null
                          : () => _refresh(force: true),
                      child: Padding(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 12,
                          vertical: 7,
                        ),
                        child: Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            if (current?.loading == true)
                              SizedBox.square(
                                dimension: 12,
                                child: CircularProgressIndicator(
                                  strokeWidth: 1.8,
                                  color: colors.primary,
                                ),
                              )
                            else
                              Container(
                                width: 7,
                                height: 7,
                                decoration: BoxDecoration(
                                  shape: BoxShape.circle,
                                  color: current?.offline == true
                                      ? KillLaColors.warning
                                      : const Color(0xFF22C55E),
                                ),
                              ),
                            const SizedBox(width: 7),
                            Text(
                              zh ? '实时同步' : s.glassRefresh,
                              style: TextStyle(
                                fontSize: 12.5,
                                fontWeight: FontWeight.w600,
                                color: colors.onSurface,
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
          ),
          Expanded(
            child: RefreshIndicator(
              onRefresh: () => _refresh(force: true),
              child: ListView(
                padding: EdgeInsets.fromLTRB(16, 10, 16, bottomClearance),
                physics: const AlwaysScrollableScrollPhysics(),
                children: [
                  GlassSegmentedControl<bool>(
                    segments: [
                      (value: false, label: s.glassCurrentDevice, key: null),
                      (value: true, label: s.glassCachedDevices, key: null),
                    ],
                    selected: _allDevices,
                    onChanged: (value) => setState(() => _allDevices = value),
                  ),
                  const SizedBox(height: 16),
                  for (final entry in entries) ...[
                    if (entry.name.isNotEmpty)
                      Padding(
                        padding: const EdgeInsets.fromLTRB(4, 0, 4, 8),
                        child: Row(
                          children: [
                            Expanded(
                              child: Text(
                                entry.name,
                                style: TextStyle(
                                  fontSize: 13,
                                  fontWeight: FontWeight.w600,
                                  color: colors.onSurfaceVariant,
                                ),
                              ),
                            ),
                            if (entry.quota?.snapshot case final snapshot?)
                              if (entry.quota!.offline ||
                                  (_allDevices &&
                                      entry.name != active?.activeWorkerName))
                                Text(
                                  s.glassCachedAt(
                                    MaterialLocalizations.of(context)
                                        .formatTimeOfDay(
                                          TimeOfDay.fromDateTime(
                                            snapshot.fetchedAt,
                                          ),
                                        ),
                                  ),
                                  style: TextStyle(
                                    fontSize: 11.5,
                                    color: colors.onSurfaceVariant,
                                  ),
                                ),
                          ],
                        ),
                      ),
                    if (entry.quota?.loading == true)
                      Padding(
                        padding: const EdgeInsets.only(bottom: 10),
                        child: ClipRRect(
                          borderRadius: BorderRadius.circular(999),
                          child: const LinearProgressIndicator(minHeight: 2.5),
                        ),
                      ),
                    if (entry.quota?.snapshot case final snapshot?) ...[
                      for (final quota in snapshot.backends)
                        if (quota.remaining != null)
                          Padding(
                            padding: const EdgeInsets.only(bottom: 10),
                            child: _QuotaCard(quota: quota, dark: dark),
                          ),
                    ],
                    if (entry.quota?.loading != true &&
                        entry.quota?.snapshot == null)
                      GlassSurface(
                        radius: 20,
                        padding: const EdgeInsets.all(20),
                        child: Text(
                          entry.quota?.offline == true
                              ? s.glassQuotaOffline
                              : s.glassQuotaEmpty,
                          style: TextStyle(
                            fontSize: 13.5,
                            color: colors.onSurfaceVariant,
                          ),
                        ),
                      ),
                    const SizedBox(height: 8),
                  ],
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _QuotaCard extends StatelessWidget {
  const _QuotaCard({required this.quota, required this.dark});
  final BackendQuota quota;
  final bool dark;

  @override
  Widget build(BuildContext context) {
    final remaining = quota.remaining!;
    final theme = Theme.of(context);
    final colors = theme.colorScheme;
    final s = AppStrings.of(context);
    final low = remaining > 0 && remaining < 20;
    final barColor = remaining == 0
        ? colors.error
        : low
        ? (dark ? KillLaColors.warning : KillLaColors.lightWarning)
        : colors.primary;
    final trackColor = colors.onSurface.withValues(alpha: dark ? .09 : .07);

    return GlassSurface(
      radius: 20,
      child: Theme(
        data: theme.copyWith(dividerColor: Colors.transparent),
        child: ExpansionTile(
          tilePadding: const EdgeInsets.fromLTRB(16, 10, 14, 10),
          childrenPadding: const EdgeInsets.fromLTRB(16, 0, 16, 12),
          iconColor: colors.onSurfaceVariant,
          collapsedIconColor: colors.onSurfaceVariant,
          title: Row(
            children: [
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      quota.backend,
                      style: TextStyle(
                        fontSize: 15.5,
                        fontWeight: FontWeight.w600,
                        color: colors.onSurface,
                      ),
                    ),
                    if (quota.plan case final plan?)
                      Padding(
                        padding: const EdgeInsets.only(top: 2),
                        child: Text(
                          plan,
                          style: TextStyle(
                            fontSize: 12,
                            color: colors.onSurfaceVariant,
                          ),
                        ),
                      ),
                  ],
                ),
              ),
              Text(
                '${remaining.toStringAsFixed(0)}%',
                style: TextStyle(
                  fontSize: 17,
                  fontWeight: FontWeight.w700,
                  color: barColor,
                  fontFeatures: const [FontFeature.tabularFigures()],
                ),
              ),
            ],
          ),
          subtitle: Padding(
            padding: const EdgeInsets.only(top: 10),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                ClipRRect(
                  borderRadius: BorderRadius.circular(999),
                  child: LinearProgressIndicator(
                    value: (remaining / 100).clamp(0.0, 1.0),
                    minHeight: 4,
                    backgroundColor: trackColor,
                    color: barColor,
                  ),
                ),
                if (remaining < 20)
                  Padding(
                    padding: const EdgeInsets.only(top: 6),
                    child: Text(
                      remaining == 0 ? s.glassExhausted : s.glassLowQuota,
                      style: TextStyle(
                        fontSize: 11.5,
                        fontWeight: FontWeight.w500,
                        color: barColor,
                      ),
                    ),
                  ),
              ],
            ),
          ),
          children: [
            if (quota.windows.isNotEmpty)
              Divider(
                height: 12,
                thickness: .5,
                color: colors.outlineVariant.withValues(alpha: .35),
              ),
            for (final window in quota.windows)
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 5),
                child: Row(
                  children: [
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            window.label,
                            style: TextStyle(
                              fontSize: 13,
                              fontWeight: FontWeight.w500,
                              color: colors.onSurface,
                            ),
                          ),
                          if (window.resetsAt != null)
                            Padding(
                              padding: const EdgeInsets.only(top: 2),
                              child: _ResetClock(window.resetsAt!),
                            ),
                        ],
                      ),
                    ),
                    Text(
                      '${window.remaining.toStringAsFixed(0)}%',
                      style: TextStyle(
                        fontSize: 13.5,
                        fontWeight: FontWeight.w600,
                        color: colors.onSurfaceVariant,
                        fontFeatures: const [FontFeature.tabularFigures()],
                      ),
                    ),
                  ],
                ),
              ),
          ],
        ),
      ),
    );
  }
}

class _ResetClock extends StatelessWidget {
  const _ResetClock(this.reset);
  final DateTime reset;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return StreamBuilder<int>(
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
          style: TextStyle(
            fontSize: 11.5,
            color: colors.onSurfaceVariant,
            fontFeatures: const [FontFeature.tabularFigures()],
          ),
        );
      },
    );
  }
}
