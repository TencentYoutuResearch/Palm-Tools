import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../l10n/app_strings.dart';
import '../platform/app_version.dart';
import '../state/providers.dart';
import 'appearance.dart';
import 'appearance_settings.dart';
import 'glass.dart';
import 'glass_picker.dart';
import 'glass_tabs.dart';
import 'model_quotas_screen.dart';
import 'sessions/speech_locale.dart';

/// Pure Settings tab:
/// 1. Subscription Quotas (pinned at top)
/// 2. Appearance & Accent
/// 3. Conversation & Input Preferences (using Apple GlassPicker)
/// 4. App Version
class SettingsScreen extends ConsumerStatefulWidget {
  const SettingsScreen({super.key});

  @override
  ConsumerState<SettingsScreen> createState() => _SettingsScreenState();
}

class _SettingsScreenState extends ConsumerState<SettingsScreen> {
  final _quotasKey = GlobalKey<ModelQuotasSectionState>();

  Widget _sectionHeading(BuildContext context, String text) {
    final colors = Theme.of(context).colorScheme;
    return Padding(
      padding: const EdgeInsets.fromLTRB(4, 0, 4, 8),
      child: Text(
        text,
        style: TextStyle(
          fontSize: 12.5,
          fontWeight: FontWeight.w600,
          color: colors.onSurfaceVariant,
        ),
      ),
    );
  }

  Widget _speechPreference(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final speech = ref.watch(appearanceProvider).speech;
    final label = speech.localeLabel;
    final picker = GlassPicker<SpeechInputLanguage>(
      key: const ValueKey('settings-speech-picker'),
      menuKey: const ValueKey('settings-speech-picker-menu'),
      tooltip: s.glassSpeechLanguage,
      value: speech,
      options: [
        for (final language in SpeechInputLanguage.values)
          GlassPickerOption(value: language, label: language.localeLabel),
      ],
      onSelected: (next) => ref.read(appearanceProvider).update(speech: next),
    );
    final text = Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          s.glassSpeechLanguage,
          style: TextStyle(
            color: colors.onSurface,
            fontWeight: FontWeight.w600,
            fontSize: 14.5,
          ),
        ),
        const SizedBox(height: 2),
        Text(
          s.glassSpeechSubtitle,
          style: TextStyle(fontSize: 12, color: colors.onSurfaceVariant),
        ),
      ],
    );
    return GlassSurface(
      key: const ValueKey('settings-speech-preference'),
      radius: 22,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 12, 12, 12),
        child: LayoutBuilder(
          builder: (context, constraints) =>
              GlassPicker.widthOf(context, label) + 12 + 120 <=
                  constraints.maxWidth
              ? Row(
                  children: [
                    Expanded(child: text),
                    const SizedBox(width: 12),
                    picker,
                  ],
                )
              : Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    text,
                    const SizedBox(height: 10),
                    ConstrainedBox(
                      constraints: BoxConstraints(
                        maxWidth: constraints.maxWidth,
                      ),
                      child: picker,
                    ),
                  ],
                ),
        ),
      ),
    );
  }

  Widget _busySendPreference(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    const follow = '_follow';
    final preference = ref.watch(busySendPreferenceProvider).valueOrNull;
    String labelFor(String value) => switch (value) {
      'queue' => s.busySendQueue,
      'steer' => s.busySendSteer,
      _ => s.busySendFollowDesktop,
    };
    final current = preference ?? follow;
    final label = labelFor(current);
    final picker = GlassPicker<String>(
      key: const ValueKey('settings-busy-send-picker'),
      menuKey: const ValueKey('settings-busy-send-picker-menu'),
      tooltip: s.busySendSettingTitle,
      value: current,
      options: [
        for (final value in const [follow, 'queue', 'steer'])
          GlassPickerOption(value: value, label: labelFor(value)),
      ],
      onSelected: (value) => ref
          .read(busySendPreferenceProvider.notifier)
          .setMode(value == follow ? null : value),
    );
    final text = Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          s.busySendSettingTitle,
          style: TextStyle(
            color: colors.onSurface,
            fontWeight: FontWeight.w600,
            fontSize: 14.5,
          ),
        ),
        const SizedBox(height: 2),
        Text(
          s.busySendSettingSubtitle,
          style: TextStyle(fontSize: 12, color: colors.onSurfaceVariant),
        ),
      ],
    );
    return GlassSurface(
      key: const ValueKey('devices-busy-send-preference'),
      radius: 22,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 12, 12, 12),
        child: LayoutBuilder(
          builder: (context, constraints) =>
              GlassPicker.widthOf(context, label) + 12 + 120 <=
                  constraints.maxWidth
              ? Row(
                  children: [
                    Expanded(child: text),
                    const SizedBox(width: 12),
                    picker,
                  ],
                )
              : Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    text,
                    const SizedBox(height: 10),
                    ConstrainedBox(
                      constraints: BoxConstraints(
                        maxWidth: constraints.maxWidth,
                      ),
                      child: picker,
                    ),
                  ],
                ),
        ),
      ),
    );
  }

  Widget _appVersion(BuildContext context) {
    final version = ref.watch(appVersionProvider).valueOrNull;
    if (version == null) return const SizedBox.shrink();
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final builtAt = version.builtAt;
    return GlassSurface(
      key: const ValueKey('devices-app-version'),
      radius: 22,
      child: Semantics(
        container: true,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(16, 12, 16, 12),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                s.appVersionTitle,
                style: TextStyle(
                  color: colors.onSurface,
                  fontWeight: FontWeight.w600,
                ),
              ),
              const SizedBox(height: 2),
              Semantics(
                label: s.appVersionSemantics(version.name, version.build),
                excludeSemantics: true,
                child: Text(
                  s.appVersionLabel(version.name, version.build),
                  style: TextStyle(color: colors.onSurface),
                ),
              ),
              if (builtAt != null) ...[
                const SizedBox(height: 2),
                Text(
                  s.appBuiltAt(_clockTime(builtAt)),
                  style: TextStyle(
                    fontSize: 12,
                    color: colors.onSurfaceVariant,
                  ),
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }

  static String _clockTime(DateTime time) {
    String two(int value) => value.toString().padLeft(2, '0');
    return '${time.year}-${two(time.month)}-${two(time.day)} '
        '${two(time.hour)}:${two(time.minute)}';
  }

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final bottomClearance = GlassTabs.bottomClearance(context) + 24;

    return GlassScaffold(
      body: SafeArea(
        bottom: false,
        child: Column(
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(20, 10, 16, 6),
              child: Row(
                children: [
                  Expanded(
                    child: Text(
                      s.glassSettings,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: Theme.of(context).textTheme.displayLarge?.copyWith(
                        fontSize: 28,
                        fontWeight: FontWeight.w700,
                        letterSpacing: -0.6,
                      ),
                    ),
                  ),
                ],
              ),
            ),
            Expanded(
              child: RefreshIndicator(
                onRefresh: () =>
                    _quotasKey.currentState?.refresh(force: true) ??
                    Future.value(),
                child: ListView(
                  physics: const AlwaysScrollableScrollPhysics(),
                  padding: EdgeInsets.fromLTRB(16, 10, 16, bottomClearance),
                  children: [
                    ModelQuotasSection(
                      key: _quotasKey,
                    ),
                    const SizedBox(height: 20),
                    _sectionHeading(context, s.glassAppearanceSection),
                    const AppearanceSettings(),
                    const SizedBox(height: 20),
                    _sectionHeading(context, s.glassConversationPreferences),
                    _speechPreference(context),
                    const SizedBox(height: 12),
                    _busySendPreference(context),
                    const SizedBox(height: 12),
                    _appVersion(context),
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
