import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../api/account_client.dart';
import '../../api/api_client.dart';
import '../../l10n/app_strings.dart';
import '../../platform/app_version.dart';
import '../../protocol/protocol.dart';
import '../../state/providers.dart';
import '../dsh_vector_icon.dart';
import '../glass.dart';
import '../glass_tabs.dart';
import '../appearance_settings.dart';
import '../appearance.dart';
import '../sessions/speech_locale.dart';
import '../palm/palm_capture_screen.dart';
import '../theme.dart';

/// Settings and the desktops this phone can use, read top to bottom: the
/// account with the desktops it lists, the desktops added with a QR code,
/// then the preferences. One action sits under all of them: add a desktop.
class DevicesScreen extends ConsumerStatefulWidget {
  const DevicesScreen({super.key, this.asSettings = false});

  final bool asSettings;

  @override
  ConsumerState<DevicesScreen> createState() => _DevicesScreenState();
}

class _DevicesScreenState extends ConsumerState<DevicesScreen> {
  final _accountKey = GlobalKey<_AccountDesktopsState>();
  String? _busyKey;
  String? _error;

  Future<void> _activate(Endpoint endpoint) async {
    if (_busyKey != null || endpoint.storageKey == _activeKey) return;
    setState(() {
      _busyKey = endpoint.storageKey;
      _error = null;
    });
    try {
      final client = ApiClient(endpoint);
      if (!await client.healthz()) throw Exception('health check failed');
      await client.listSessions();
      await ref.read(endpointStorageProvider).activate(endpoint.storageKey);
      ref.read(endpointProvider.notifier).state = endpoint;
      if (mounted) context.go('/sessions');
    } catch (error) {
      if (mounted) {
        setState(() {
          _error = AppStrings.of(
            context,
          ).connectDeviceFailed(endpoint.deviceName, '$error');
        });
      }
    } finally {
      if (mounted) setState(() => _busyKey = null);
    }
  }

  String? get _activeKey => ref.read(endpointProvider)?.storageKey;

  /// The phone's default Send action while the Agent runs. Following the
  /// desktop is the default and is stored as no value at all. The Preferences
  /// section it opens closes with the version of the installed package.
  Widget _busySendPreference(BuildContext context, {bool showHeader = true}) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    // PopupMenuButton reports a null value as a dismissed menu, so "follow
    // the desktop" travels under a sentinel.
    const follow = '_follow';
    final preference = ref.watch(busySendPreferenceProvider).valueOrNull;
    String labelFor(String value) => switch (value) {
      'queue' => s.busySendQueue,
      'steer' => s.busySendSteer,
      _ => s.busySendFollowDesktop,
    };
    final label = labelFor(preference ?? follow);
    final picker = PopupMenuButton<String>(
      tooltip: s.busySendSettingTitle,
      initialValue: preference ?? follow,
      onSelected: (value) => ref
          .read(busySendPreferenceProvider.notifier)
          .setMode(value == follow ? null : value),
      itemBuilder: (_) => [
        for (final value in const [follow, 'queue', 'steer'])
          PopupMenuItem(
            value: value,
            child: Row(
              children: [
                SizedBox(
                  width: 24,
                  child: value == (preference ?? follow)
                      ? Icon(
                          Icons.check_rounded,
                          size: 18,
                          color: colors.primary,
                        )
                      : null,
                ),
                Expanded(
                  child: Text(
                    labelFor(value),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(color: colors.onSurface),
                  ),
                ),
              ],
            ),
          ),
      ],
      icon: _SettingPicker(label),
    );
    final text = Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          s.busySendSettingTitle,
          style: TextStyle(
            color: colors.onSurface,
            fontWeight: FontWeight.w600,
          ),
        ),
        const SizedBox(height: 2),
        Text(
          s.busySendSettingSubtitle,
          style: TextStyle(fontSize: 12, color: colors.onSurfaceVariant),
        ),
      ],
    );
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (showHeader) ...[
          Text(
            s.preferencesSection,
            style: Theme.of(context).textTheme.titleMedium,
          ),
          const SizedBox(height: 8),
        ],
        GlassSurface(
          key: const ValueKey('devices-busy-send-preference'),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(16, 12, 8, 12),
            // The picker sits beside the text while both fit. Large text or a
            // narrow screen moves it below instead of squeezing either.
            child: LayoutBuilder(
              builder: (context, constraints) =>
                  _SettingPicker.widthOf(context, label) + 12 + 120 <=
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
        ),
        const SizedBox(height: 8),
        _appVersion(context),
      ],
    );
  }

  /// The version of the installed package. Two packages of the same version
  /// name differ by their build number, so a phone can say which one it has.
  Widget _appVersion(BuildContext context) {
    final version = ref.watch(appVersionProvider).valueOrNull;
    if (version == null) return const SizedBox.shrink();
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final builtAt = version.builtAt;
    return GlassSurface(
      key: const ValueKey('devices-app-version'),
      // One stop for a screen reader, apart from the settings above it.
      child: Semantics(
        container: true,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(16, 12, 16, 12),
          // Each line wraps on its own, so large text on a narrow screen
          // moves the build time under the version instead of clipping it.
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

  /// `2026-12-24 20:14`, in the phone's own time zone.
  static String _clockTime(DateTime time) {
    String two(int value) => value.toString().padLeft(2, '0');
    return '${time.year}-${two(time.month)}-${two(time.day)} '
        '${two(time.hour)}:${two(time.minute)}';
  }

  Future<void> _remove(Endpoint endpoint) async {
    if (_busyKey != null) return;
    final s = AppStrings.of(context);
    final messenger = ScaffoldMessenger.of(context);
    final onlyConnection =
        ref
            .read(savedEndpointsProvider)
            .where((saved) => !saved.isRelay)
            .length ==
        1;
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: Text(s.removeDeviceQuestion(endpoint.deviceName)),
        content: Text(
          onlyConnection
              ? '${s.removeDeviceBody}\n\n${s.lastConnectionWarning}'
              : s.removeDeviceBody,
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(dialogContext, false),
            child: Text(s.cancel),
          ),
          FilledButton.tonal(
            onPressed: () => Navigator.pop(dialogContext, true),
            style: FilledButton.styleFrom(
              backgroundColor: Theme.of(
                dialogContext,
              ).colorScheme.errorContainer,
              foregroundColor: Theme.of(
                dialogContext,
              ).colorScheme.onErrorContainer,
            ),
            child: Text(s.removeDevice),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    final removingActive = endpoint.storageKey == _activeKey;

    setState(() {
      _busyKey = endpoint.storageKey;
      _error = null;
    });
    var serverUnreachable = false;
    try {
      try {
        await ApiClient(endpoint).revokeBinding();
      } catch (_) {
        // The server may be on an office network the phone is not on. The
        // pairing still leaves this phone; say where its record remains.
        serverUnreachable = true;
      }
      final collection = await ref
          .read(endpointStorageProvider)
          .remove(endpoint.storageKey);
      ref.read(savedEndpointsProvider.notifier).state = collection.endpoints;
      if (removingActive) {
        ref.read(endpointProvider.notifier).state = collection.active;
      }
      if (serverUnreachable) {
        messenger.showSnackBar(
          SnackBar(content: Text(s.removedOfflineToast(endpoint.deviceName))),
        );
      }
      if (!mounted) return;
      if (removingActive) {
        context.go(collection.active == null ? '/pair' : '/sessions');
      }
    } finally {
      if (mounted) setState(() => _busyKey = null);
    }
  }

  /// A phone without an account signs in from the first card of the list,
  /// where the desktops of that account will then appear.
  Widget _accountBanner(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    return GlassSurface(
      key: const ValueKey('devices-account-banner'),
      child: InkWell(
        onTap: _busyKey == null ? () => context.push('/login') : null,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(16, 12, 12, 12),
          child: Row(
            children: [
              DshVectorIcon(DshGlyph.userOutline, color: colors.primary),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      s.signInWithAccount,
                      style: TextStyle(
                        color: colors.onSurface,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      s.signInWithAccountHint,
                      style: TextStyle(
                        fontSize: 12,
                        color: colors.onSurfaceVariant,
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 8),
              DshVectorIcon(
                DshGlyph.chevronRight,
                color: colors.onSurfaceVariant,
              ),
            ],
          ),
        ),
      ),
    );
  }

  /// Nothing was added with a QR code yet. A signed-in phone already lists
  /// its desktops above, so only a phone with nothing at all reads the steps.
  Widget _emptyPaired(BuildContext context, {required bool signedIn}) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final hint = TextStyle(fontSize: 12, color: colors.onSurfaceVariant);
    if (signedIn) {
      return Padding(
        padding: const EdgeInsets.fromLTRB(4, 0, 4, 4),
        child: Text(s.noPairedDevicesCompact, style: hint),
      );
    }
    return GlassSurface(
      key: const ValueKey('devices-paired-empty'),
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Padding(
              padding: const EdgeInsets.only(top: 2),
              child: DshVectorIcon(
                DshGlyph.infoOutline,
                color: colors.onSurfaceVariant,
              ),
            ),
            const SizedBox(width: 12),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    s.noPairedDevices,
                    style: TextStyle(
                      color: colors.onSurface,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  const SizedBox(height: 2),
                  Text(s.noPairedDevicesHint, style: hint),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }

  /// One desktop added with a QR code. A long name gives way; the "Current"
  /// pill does not, since which desktop the phone uses is what the row is for.
  Widget _pairedDevice(
    BuildContext context,
    Endpoint endpoint, {
    required bool active,
    required bool busy,
  }) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final uri = Uri.tryParse(endpoint.baseUrl);
    final host = uri?.host.isNotEmpty == true ? uri!.host : endpoint.baseUrl;
    return GlassSurface(
      key: ValueKey('devices-paired-${endpoint.storageKey}'),
      child: InkWell(
        onTap: active || _busyKey != null ? null : () => _activate(endpoint),
        child: Padding(
          padding: const EdgeInsets.fromLTRB(12, 10, 4, 10),
          child: Row(
            children: [
              _DesktopGlyph(active: active),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Flexible(
                          child: Text(
                            endpoint.deviceName,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                        ),
                        if (active) ...[
                          const SizedBox(width: 6),
                          const _CurrentPill(),
                        ],
                      ],
                    ),
                    const SizedBox(height: 2),
                    Text(
                      host,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 12,
                        color: colors.onSurfaceVariant,
                      ),
                    ),
                  ],
                ),
              ),
              if (busy)
                const Padding(
                  padding: EdgeInsets.all(14),
                  child: SizedBox.square(
                    dimension: 20,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  ),
                )
              else
                PopupMenuButton<String>(
                  tooltip: s.deviceActions,
                  icon: DshVectorIcon(
                    DshGlyph.ellipsisOutline,
                    size: 20,
                    color: colors.onSurfaceVariant,
                  ),
                  onSelected: (action) {
                    if (action == 'switch') {
                      _activate(endpoint);
                    } else if (action == 'remove') {
                      _remove(endpoint);
                    } else if (action == 'bindings') {
                      context.push('/devices/bindings');
                    }
                  },
                  itemBuilder: (_) => [
                    if (!active) _menuItem(s.switchToDevice, 'switch'),
                    if (endpoint.serverKind == 'kode-sync-server')
                      _menuItem(s.manageBindings, 'bindings'),
                    _menuItem(s.removeDevice, 'remove', danger: true),
                  ],
                ),
            ],
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    // Account desktops are listed by the account section, not as bindings.
    final endpoints = ref
        .watch(savedEndpointsProvider)
        .where((endpoint) => !endpoint.isRelay)
        .toList(growable: false);
    final activeKey = ref.watch(endpointProvider)?.storageKey;
    final signedIn = ref.watch(accountProvider) != null;
    final revokedName = ref.watch(bindingRevokedProvider);
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final zh = Localizations.localeOf(context).languageCode == 'zh';
    final bottomClearance = GlassTabs.bottomClearance(context);
    final pairedCount = endpoints.length;

    final addDeviceButton = Padding(
      padding: EdgeInsets.fromLTRB(
        16,
        8,
        16,
        widget.asSettings ? bottomClearance + 14 : 12,
      ),
      child: GlassSurface(
        radius: 24,
        blur: true,
        floating: true,
        child: ConstrainedBox(
          constraints: const BoxConstraints(minHeight: 48),
          child: SizedBox(
            width: double.infinity,
            child: FilledButton.icon(
              key: const ValueKey('devices-add-device'),
              onPressed: _busyKey == null
                  ? () => context.push('/pair?add=1&scan=1')
                  : null,
              style: FilledButton.styleFrom(
                minimumSize: const Size.fromHeight(48),
                shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(24),
                ),
              ),
              icon: const DshVectorIcon(DshGlyph.qrScanOutline, size: 20),
              label: Text(s.addDeviceWithQr),
            ),
          ),
        ),
      ),
    );

    final speechCard = GlassSurface(
      radius: 22,
      child: ListTile(
        contentPadding: const EdgeInsets.symmetric(horizontal: 16, vertical: 2),
        title: Text(
          s.glassSpeechLanguage,
          style: const TextStyle(fontWeight: FontWeight.w600, fontSize: 14.5),
        ),
        subtitle: Text(
          zh ? '长按麦克风可随时快速切换' : 'Long-press mic in chat to switch',
          style: TextStyle(fontSize: 12, color: colors.onSurfaceVariant),
        ),
        trailing: DropdownButtonHideUnderline(
          child: DropdownButton<SpeechInputLanguage>(
            value: ref.watch(appearanceProvider).speech,
            onChanged: (speech) =>
                ref.read(appearanceProvider).update(speech: speech),
            items: [
              for (final language in SpeechInputLanguage.values)
                DropdownMenuItem(
                  value: language,
                  child: Text(
                    language.localeLabel,
                    style: const TextStyle(
                      fontSize: 13.5,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
            ],
          ),
        ),
      ),
    );

    return GlassScaffold(
      appBar: widget.asSettings
          ? null
          : GlassAppBar(title: Text(s.devicesScreenTitle)),
      body: SafeArea(
        bottom: !widget.asSettings,
        child: Column(
          children: [
            if (widget.asSettings)
              Padding(
                padding: const EdgeInsets.fromLTRB(20, 10, 16, 6),
                child: Row(
                  children: [
                    Text(
                      s.glassSettings,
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
                      padding: const EdgeInsets.symmetric(
                        horizontal: 12,
                        vertical: 7,
                      ),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          DshVectorIcon(
                            DshGlyph.desktopOutline,
                            size: 14,
                            color: colors.onSurfaceVariant,
                          ),
                          const SizedBox(width: 6),
                          Text(
                            zh
                                ? '已配对 $pairedCount 台'
                                : '$pairedCount paired',
                            style: TextStyle(
                              fontSize: 12.5,
                              fontWeight: FontWeight.w600,
                              color: colors.onSurface,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
            if (_error != null)
              Semantics(
                liveRegion: true,
                child: Container(
                  width: double.infinity,
                  margin: const EdgeInsets.fromLTRB(12, 10, 12, 0),
                  padding: const EdgeInsets.all(12),
                  decoration: BoxDecoration(
                    color: colors.errorContainer,
                    borderRadius: BorderRadius.circular(12),
                  ),
                  child: Row(
                    children: [
                      Expanded(
                        child: Text(
                          _error!,
                          style: TextStyle(color: colors.onErrorContainer),
                        ),
                      ),
                      IconButton(
                        tooltip: s.dismissError,
                        onPressed: () => setState(() => _error = null),
                        icon: const Icon(Icons.close),
                      ),
                    ],
                  ),
                ),
              ),
            if (revokedName != null)
              Semantics(
                liveRegion: true,
                child: Container(
                  key: const ValueKey('devices-revoked-banner'),
                  width: double.infinity,
                  margin: const EdgeInsets.fromLTRB(12, 10, 12, 0),
                  padding: const EdgeInsets.fromLTRB(12, 10, 4, 10),
                  decoration: BoxDecoration(
                    color: KillLaColors.warning.withValues(alpha: .14),
                    borderRadius: BorderRadius.circular(12),
                  ),
                  child: Row(
                    children: [
                      Padding(
                        padding: const EdgeInsets.only(top: 2),
                        child: DshVectorIcon(
                          DshGlyph.infoOutline,
                          color: KillLaColors.warning,
                        ),
                      ),
                      const SizedBox(width: 10),
                      Expanded(
                        child: Text(
                          s.bindingRevokedBanner(revokedName),
                          style: TextStyle(color: KillLaColors.warning),
                        ),
                      ),
                      IconButton(
                        tooltip: s.closeNotice,
                        onPressed: () =>
                            ref.read(bindingRevokedProvider.notifier).state =
                                null,
                        icon: const Icon(Icons.close, size: 18),
                      ),
                    ],
                  ),
                ),
              ),
            Expanded(
              child: RefreshIndicator(
                onRefresh: () async {
                  await _accountKey.currentState?.refresh();
                  final collection = await ref
                      .read(endpointStorageProvider)
                      .loadCollection();
                  if (mounted) {
                    ref.read(savedEndpointsProvider.notifier).state =
                        collection.endpoints;
                  }
                },
                child: ListView(
                  physics: const AlwaysScrollableScrollPhysics(),
                  padding: EdgeInsets.fromLTRB(
                    16,
                    10,
                    16,
                    widget.asSettings ? bottomClearance + 24 : 16,
                  ),
                  children: [
                    if (widget.asSettings) ...[
                      Padding(
                        padding: const EdgeInsets.fromLTRB(4, 0, 4, 8),
                        child: Text(
                          zh ? '外观与主题色' : s.glassAppearance,
                          style: TextStyle(
                            fontSize: 12.5,
                            fontWeight: FontWeight.w600,
                            color: colors.onSurfaceVariant,
                          ),
                        ),
                      ),
                      const AppearanceSettings(),
                      const SizedBox(height: 20),
                      Padding(
                        padding: const EdgeInsets.fromLTRB(4, 0, 4, 8),
                        child: Text(
                          zh ? '对话与输入偏好' : s.preferencesSection,
                          style: TextStyle(
                            fontSize: 12.5,
                            fontWeight: FontWeight.w600,
                            color: colors.onSurfaceVariant,
                          ),
                        ),
                      ),
                      speechCard,
                      const SizedBox(height: 12),
                      _busySendPreference(context, showHeader: false),
                      const SizedBox(height: 20),
                      if (signedIn)
                        _AccountDesktops(
                          key: _accountKey,
                          busy: _busyKey != null,
                          onActivate: _activate,
                          onboard: ref.read(accountOnboardingProvider),
                        )
                      else
                        _accountBanner(context),
                      const SizedBox(height: 20),
                      Padding(
                        padding: const EdgeInsets.fromLTRB(4, 0, 4, 8),
                        child: Text(
                          s.pairedDevicesSection,
                          style: TextStyle(
                            fontSize: 12.5,
                            fontWeight: FontWeight.w600,
                            color: colors.onSurfaceVariant,
                          ),
                        ),
                      ),
                      if (endpoints.isEmpty)
                        _emptyPaired(context, signedIn: signedIn)
                      else
                        for (final endpoint in endpoints) ...[
                          _pairedDevice(
                            context,
                            endpoint,
                            active: endpoint.storageKey == activeKey,
                            busy: endpoint.storageKey == _busyKey,
                          ),
                          if (endpoint != endpoints.last)
                            const SizedBox(height: 8),
                        ],
                      const SizedBox(height: 12),
                      GlassSurface(
                        radius: 24,
                        blur: true,
                        floating: true,
                        child: SizedBox(
                          width: double.infinity,
                          child: FilledButton.icon(
                            key: const ValueKey('devices-add-device'),
                            onPressed: _busyKey == null
                                ? () => context.push('/pair?add=1&scan=1')
                                : null,
                            style: FilledButton.styleFrom(
                              minimumSize: const Size.fromHeight(48),
                              shape: RoundedRectangleBorder(
                                borderRadius: BorderRadius.circular(24),
                              ),
                            ),
                            icon: const DshVectorIcon(
                              DshGlyph.qrScanOutline,
                              size: 20,
                            ),
                            label: Text(s.addDeviceWithQr),
                          ),
                        ),
                      ),
                    ] else ...[
                      if (signedIn)
                        _AccountDesktops(
                          key: _accountKey,
                          busy: _busyKey != null,
                          onActivate: _activate,
                          onboard: ref.read(accountOnboardingProvider),
                        )
                      else
                        _accountBanner(context),
                      const SizedBox(height: 20),
                      Text(
                        s.pairedDevicesSection,
                        style: Theme.of(context).textTheme.titleMedium,
                      ),
                      const SizedBox(height: 8),
                      if (endpoints.isEmpty)
                        _emptyPaired(context, signedIn: signedIn)
                      else
                        for (final endpoint in endpoints) ...[
                          _pairedDevice(
                            context,
                            endpoint,
                            active: endpoint.storageKey == activeKey,
                            busy: endpoint.storageKey == _busyKey,
                          ),
                          if (endpoint != endpoints.last)
                            const SizedBox(height: 8),
                        ],
                      const SizedBox(height: 16),
                      _busySendPreference(context),
                      const SizedBox(height: 16),
                      const AppearanceSettings(),
                      const SizedBox(height: 12),
                      speechCard,
                    ],
                  ],
                ),
              ),
            ),
            // The one action under everything: add a desktop (standalone route).
            if (!widget.asSettings) addDeviceButton,
          ],
        ),
      ),
    );
  }
}

/// The tile before a desktop's name: the desktop glyph on a round surface,
/// in the accent while this phone uses that desktop.
class _DesktopGlyph extends StatelessWidget {
  const _DesktopGlyph({required this.active});

  final bool active;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Container(
      width: 36,
      height: 36,
      decoration: BoxDecoration(
        shape: BoxShape.circle,
        color: active
            ? colors.primary.withValues(alpha: .12)
            : colors.onSurface.withValues(alpha: .05),
      ),
      child: Center(
        child: DshVectorIcon(
          DshGlyph.desktopOutline,
          size: 18,
          color: active ? colors.primary : colors.onSurfaceVariant,
        ),
      ),
    );
  }
}

/// Says which desktop this phone uses now. Sized by its own text, so a long
/// name or address beside it can only give way, never crowd it out.
class _CurrentPill extends StatelessWidget {
  const _CurrentPill();

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return ExcludeSemantics(
      child: Container(
        key: const ValueKey('devices-current-pill'),
        padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
        decoration: BoxDecoration(
          color: colors.primary.withValues(alpha: .14),
          borderRadius: BorderRadius.circular(999),
        ),
        child: Text(
          AppStrings.of(context).currentDevice,
          maxLines: 1,
          style: TextStyle(
            fontSize: 11,
            height: 1.3,
            fontWeight: FontWeight.w600,
            color: colors.primary,
          ),
        ),
      ),
    );
  }
}

/// The pill that shows a setting's current value and opens its choices.
class _SettingPicker extends StatelessWidget {
  const _SettingPicker(this.label);

  final String label;

  static const _padding = EdgeInsets.fromLTRB(12, 6, 8, 6);
  static const _labelGap = 4.0;
  static const _chevronSize = 18.0;

  /// The pill's width for [label] at the current text scale, so a row can
  /// tell whether its text still fits beside it.
  static double widthOf(BuildContext context, String label) {
    final painter = TextPainter(
      text: TextSpan(text: label, style: _labelStyle(context)),
      textDirection: Directionality.of(context),
      textScaler: MediaQuery.textScalerOf(context),
      maxLines: 1,
    )..layout();
    final width =
        painter.width + _padding.horizontal + _labelGap + _chevronSize;
    painter.dispose();
    return width;
  }

  static TextStyle _labelStyle(BuildContext context) =>
      DefaultTextStyle.of(context).style.merge(
        TextStyle(
          color: Theme.of(context).colorScheme.onSurface,
          fontWeight: FontWeight.w600,
        ),
      );

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return Container(
      padding: _padding,
      decoration: BoxDecoration(
        color: colors.surfaceContainerHighest,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: colors.outline),
      ),
      // Sized to its label, yet able to give the label up with an ellipsis
      // when the screen leaves it no other choice.
      child: IntrinsicWidth(
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Flexible(
              child: Text(
                label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: _labelStyle(context),
              ),
            ),
            const SizedBox(width: _labelGap),
            Icon(
              Icons.expand_more_rounded,
              size: _chevronSize,
              color: colors.onSurfaceVariant,
            ),
          ],
        ),
      ),
    );
  }
}

/// Desktops signed in to the same Kode account. Opening one starts its live
/// stream; nothing is uploaded for desktops the phone is not viewing.
class _AccountDesktops extends ConsumerStatefulWidget {
  const _AccountDesktops({
    super.key,
    required this.busy,
    required this.onActivate,
    this.onboard = false,
  });

  /// Just signed in: offer to set a name and enrol a palm.
  final bool onboard;

  final bool busy;
  final Future<void> Function(Endpoint endpoint) onActivate;

  @override
  ConsumerState<_AccountDesktops> createState() => _AccountDesktopsState();
}

class _AccountDesktopsState extends ConsumerState<_AccountDesktops> {
  Future<List<AccountDevice>>? _devices;
  Future<List<AccountSessionInfo>>? _sessions;

  /// Null until known, or when the relay or this device can't do palm.
  PalmConfig? _palm;
  bool _palmEnrolled = false;
  bool _palmBusy = false;

  /// A pending sign-out or desktop removal. The account menu is disabled so a
  /// second tap cannot start another server request against the same token.
  bool _busySignOut = false;
  String? _pendingDeviceKey;

  /// A failed cross-device action, shown inline under the card's own rows.
  String? _cardError;

  @override
  void initState() {
    super.initState();
    _reload();
    _loadPalm();
  }

  Future<void> _loadPalm() async {
    final notifier = ref.read(accountProvider.notifier);
    final client = ref.read(accountClientProvider);
    try {
      if (!await palmCaptureSupported()) return;
      final session = await notifier.ensureFresh();
      if (session == null) return;
      final config = await client.palmConfig(session.serverUrl);
      final enrolled = await client.palmEnrolled(session);
      if (!mounted) return;
      setState(() {
        _palm = config;
        _palmEnrolled = enrolled;
      });
    } catch (_) {
      // Palm is optional; the menu simply omits it.
    }
    if (widget.onboard && ref.read(accountOnboardingProvider)) {
      ref.read(accountOnboardingProvider.notifier).state = false;
      await _onboard();
    }
  }

  Future<void> _palmAction(Future<String?> Function() action) async {
    if (_palmBusy) return;
    setState(() => _palmBusy = true);
    String? message;
    try {
      message = await action();
    } on ApiException catch (error) {
      message = error.detail;
    } catch (error) {
      message = '$error';
    } finally {
      if (mounted) setState(() => _palmBusy = false);
    }
    if (message != null && mounted) {
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(message)));
    }
  }

  Future<void> _enrolPalm() {
    final s = AppStrings.of(context);
    return _palmAction(() async {
      final palm = _palm;
      final client = ref.read(accountClientProvider);
      final session = await ref.read(accountProvider.notifier).ensureFresh();
      if (palm == null || session == null) return null;
      final token = await client.palmEnrollToken(session);
      if (!mounted) return null;
      final result = await capturePalm(
        context,
        palm.captureUri(
          mode: 'registration',
          token: token,
          userId: session.userId,
        ),
        enrol: true,
      );
      if (result == null || result.code == 10002) return null;
      if (result.code != 0) return result.friendly;
      final enrolled = await client.palmEnrolled(session);
      if (mounted) setState(() => _palmEnrolled = enrolled);
      return enrolled ? s.palmEnrolledMessage : s.palmNotSaved;
    });
  }

  Future<void> _rename() => _palmAction(() async {
    final session = ref.read(accountProvider);
    final name = await askAccountName(context, initial: session?.name ?? '');
    if (name == null) return null;
    await ref.read(accountProvider.notifier).setName(name);
    return null;
  });

  /// After a sign-in, asks once for what the account is missing: a name,
  /// then (where palm sign-in works) an enrolled palm.
  Future<void> _onboard() async {
    final session = ref.read(accountProvider);
    if (session == null || !mounted) return;
    if (session.name.trim().isEmpty) {
      final name = await askAccountName(context, initial: '', first: true);
      if (name != null) {
        await _palmAction(() async {
          await ref.read(accountProvider.notifier).setName(name);
          return null;
        });
      }
    }
    if (!mounted || _palm == null || _palmEnrolled) return;
    final s = AppStrings.of(context);
    final enrol = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text(s.palmNextTimeTitle),
        content: Text(s.palmNextTimeBody),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context, false),
            child: Text(s.notNow),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(context, true),
            child: Text(s.enrolPalm),
          ),
        ],
      ),
    );
    if (enrol == true) await _enrolPalm();
  }

  Future<void> _forgetPalm() {
    final s = AppStrings.of(context);
    return _palmAction(() async {
      final confirmed = await showDialog<bool>(
        context: context,
        builder: (context) => AlertDialog(
          title: Text(s.deletePalmTitle),
          content: Text(
            ref.read(accountProvider)?.email.isEmpty ?? true
                ? s.deletePalmNoEmailBody
                : s.deletePalmWithEmailBody,
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(context, false),
              child: Text(s.cancel),
            ),
            FilledButton(
              onPressed: () => Navigator.pop(context, true),
              child: Text(s.delete),
            ),
          ],
        ),
      );
      if (confirmed != true) return null;
      final session = await ref.read(accountProvider.notifier).ensureFresh();
      if (session == null) return null;
      await ref.read(accountClientProvider).forgetPalm(session);
      if (mounted) setState(() => _palmEnrolled = false);
      return s.palmDeleted;
    });
  }

  Future<void> refresh() async {
    _reload();
    try {
      await _devices;
    } catch (_) {}
  }

  void _reload() {
    final session = ref.read(accountProvider);
    if (session == null) return;
    setState(() {
      _cardError = null;
      _devices = ref.read(accountClientProvider).devices(session);
      _sessions = ref.read(accountClientProvider).accountSessions(session);
    });
  }

  /// Errors of an action that changes another device: 404/405 means the relay
  /// predates its route, and no token or session id ever reaches the banner.
  String _actionError(Object error, AppStrings s) {
    if (error is ApiException && (error.status == 404 || error.status == 405)) {
      return s.updateServerRequired;
    }
    if (error is ApiException && error.detail.isNotEmpty) return error.detail;
    return s.updateServerRequired;
  }

  Future<void> _open(AccountSession session, AccountDevice device) async {
    final endpoint = session.endpointFor(device);
    // Save first: activation navigates away and unmounts this widget. The
    // next launch reopens the desktop; bootstrap probes it before use.
    final storage = ref.read(endpointStorageProvider);
    await storage.save(endpoint);
    ref.read(savedEndpointsProvider.notifier).state =
        (await storage.loadCollection()).endpoints;
    await widget.onActivate(endpoint);
  }

  /// A dangerous confirmation shared by the account and desktop menus. The
  /// tonal button takes the theme's semantic error colors, not fixed red.
  Future<bool> _confirmDanger({
    required String title,
    required String body,
    required String action,
  }) async {
    final s = AppStrings.of(context);
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: Text(title),
        content: Text(body),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(dialogContext, false),
            child: Text(s.cancel),
          ),
          FilledButton.tonal(
            onPressed: () => Navigator.pop(dialogContext, true),
            style: FilledButton.styleFrom(
              backgroundColor: Theme.of(
                dialogContext,
              ).colorScheme.errorContainer,
              foregroundColor: Theme.of(
                dialogContext,
              ).colorScheme.onErrorContainer,
            ),
            child: Text(action),
          ),
        ],
      ),
    );
    return confirmed == true;
  }

  /// Signs this phone out of the account. The relay gets one short request;
  /// offline or timed out, the local credentials are still cleared. A QR
  /// pairing left on the phone is probed before it becomes the active one.
  Future<void> _signOut() async {
    final session = ref.read(accountProvider);
    if (session == null || _busySignOut) return;
    final s = AppStrings.of(context);
    final noRecovery =
        session.email.isEmpty && (_palm == null || !_palmEnrolled);
    final confirmed = await _confirmDanger(
      title: s.signOutQuestion(session.label),
      body: noRecovery ? s.signOutNoRecoveryBody : s.signOutBody,
      action: s.signOut,
    );
    if (!confirmed || !mounted) return;
    setState(() => _busySignOut = true);
    final synced = await ref.read(accountProvider.notifier).signOut();
    if (!mounted) return;
    setState(() => _busySignOut = false);
    final messenger = ScaffoldMessenger.of(context);
    final storage = ref.read(endpointStorageProvider);
    final collection = await storage.loadCollection();
    if (!mounted) return;
    final paired = collection.endpoints
        .where((endpoint) => !endpoint.isRelay)
        .toList(growable: false);
    if (paired.isEmpty) {
      if (!synced) {
        messenger.showSnackBar(SnackBar(content: Text(s.signOutOfflineToast)));
      }
      context.go('/pair');
      return;
    }
    // The same probe as cold start, on the first QR pairing that could take
    // over: an unreachable one leaves the account banner for manual picking.
    final preferred = collection.active?.isRelay == false
        ? collection.active!
        : paired.first;
    if (await probeEndpoint(preferred) != null) {
      await storage.activate(preferred.storageKey);
      ref.read(endpointProvider.notifier).state = preferred;
      messenger.showSnackBar(
        SnackBar(content: Text(s.signedOutSwitchedToast(preferred.deviceName))),
      );
      if (mounted) context.go('/sessions');
      return;
    }
    // No candidate reachable: stay on Devices with the account banner.
    if (!synced) {
      messenger.showSnackBar(SnackBar(content: Text(s.signOutOfflineToast)));
    }
  }

  /// "Disconnect on this phone": drop the cached account endpoint only. The
  /// desktop keeps its cloud sync and its cross-device links, so no dialog.
  Future<void> _disconnect(AccountSession session, AccountDevice device) async {
    final endpoint = session.endpointFor(device);
    final storage = ref.read(endpointStorageProvider);
    final collection = await storage.remove(endpoint.storageKey);
    ref.read(savedEndpointsProvider.notifier).state = collection.endpoints;
    if (ref.read(endpointProvider)?.storageKey == endpoint.storageKey) {
      ref.read(endpointProvider.notifier).state = collection.active;
    }
    if (!mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text(AppStrings.of(context).disconnectedToast(device.name)),
      ),
    );
  }

  /// A cross-device removal. Never removes the row locally unless the relay
  /// accepted it; a failure is said inline under the card where it happened.
  Future<void> _removeDesktop(
    AccountSession session,
    AccountDevice device, {
    required bool offline,
  }) async {
    if (_pendingDeviceKey != null) return;
    final s = AppStrings.of(context);
    final confirmed = await _confirmDanger(
      title: offline
          ? s.removeOfflineDesktopQuestion(device.name)
          : s.signOutDesktopQuestion(device.name),
      body: offline
          ? s.removeOfflineDesktopBody
          : s.signOutDesktopBody(device.name),
      action: offline ? s.removeDevice : s.signOutDesktopConfirm,
    );
    if (!confirmed || !mounted) return;
    setState(() {
      _pendingDeviceKey = device.deviceId;
      _cardError = null;
    });
    try {
      await ref
          .read(accountClientProvider)
          .removeAccountDevice(session, device.deviceId);
      final endpoint = session.endpointFor(device);
      final storage = ref.read(endpointStorageProvider);
      final collection = await storage.remove(endpoint.storageKey);
      ref.read(savedEndpointsProvider.notifier).state = collection.endpoints;
      if (ref.read(endpointProvider)?.storageKey == endpoint.storageKey) {
        ref.read(endpointProvider.notifier).state = collection.active;
      }
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(s.deviceRemovedToast(device.name))),
      );
      _reload();
    } catch (error) {
      if (mounted) setState(() => _cardError = _actionError(error, s));
    } finally {
      if (mounted) setState(() => _pendingDeviceKey = null);
    }
  }

  Widget _inlineError(AppStrings s, ColorScheme colors) => Semantics(
    liveRegion: true,
    child: Container(
      key: const ValueKey('devices-account-inline-error'),
      width: double.infinity,
      margin: const EdgeInsets.fromLTRB(12, 0, 12, 8),
      padding: const EdgeInsets.fromLTRB(12, 8, 4, 8),
      decoration: BoxDecoration(
        color: colors.errorContainer,
        borderRadius: BorderRadius.circular(12),
      ),
      child: Row(
        children: [
          Padding(
            padding: const EdgeInsets.only(top: 2),
            child: DshVectorIcon(
              DshGlyph.warningOutline,
              color: colors.onErrorContainer,
            ),
          ),
          const SizedBox(width: 10),
          Expanded(
            child: Text(
              _cardError!,
              style: TextStyle(color: colors.onErrorContainer),
            ),
          ),
          IconButton(
            tooltip: s.dismissError,
            onPressed: () => setState(() => _cardError = null),
            icon: const Icon(Icons.close, size: 18),
          ),
        ],
      ),
    ),
  );

  /// The collapsed entry to the page that lists every signed-in device.
  Widget _sessionsEntry(AppStrings s, ColorScheme colors) => InkWell(
    key: const ValueKey('devices-sessions-entry'),
    onTap: () => context.push('/devices/sessions'),
    child: Padding(
      padding: const EdgeInsets.fromLTRB(16, 10, 12, 6),
      child: Row(
        children: [
          DshVectorIcon(DshGlyph.smartphoneOutline, color: colors.primary),
          const SizedBox(width: 12),
          Expanded(
            child: FutureBuilder<List<AccountSessionInfo>>(
              future: _sessions,
              builder: (context, snapshot) => Text(
                snapshot.hasData
                    ? s.signedInDevicesEntry(snapshot.data!.length)
                    : s.accountSessionsTitle,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(color: colors.onSurface),
              ),
            ),
          ),
          DshVectorIcon(DshGlyph.chevronRight, color: colors.onSurfaceVariant),
        ],
      ),
    ),
  );

  /// One account desktop. Offline rows cannot open a session but their menu
  /// stays live, so a retired computer can still be removed from the account.
  Widget _desktopRow(
    AccountSession session,
    AccountDevice device,
    AppStrings s,
    ColorScheme colors, {
    required String? activeKey,
  }) {
    final isActive = session.endpointFor(device).storageKey == activeKey;
    final status = device.online ? s.online : s.offline;
    final rowLabel =
        '${s.deviceRowSemantics(device.name, s.kindDesktop, status)}'
        '${isActive ? ', ${s.semanticsCurrent}' : ''}';
    return ListTile(
      leading: _DesktopGlyph(active: isActive),
      title: Semantics(
        container: true,
        excludeSemantics: true,
        label: rowLabel,
        child: Text(device.name, maxLines: 1, overflow: TextOverflow.ellipsis),
      ),
      subtitle: ExcludeSemantics(child: Text(status)),
      trailing: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          isActive ? const _CurrentPill() : _StatusDot(online: device.online),
          if (_pendingDeviceKey == device.deviceId)
            const Padding(
              padding: EdgeInsets.all(14),
              child: SizedBox.square(
                dimension: 20,
                child: CircularProgressIndicator(strokeWidth: 2),
              ),
            )
          else
            PopupMenuButton<String>(
              tooltip: s.deviceActionsFor(device.name),
              enabled: !widget.busy && _pendingDeviceKey == null,
              icon: DshVectorIcon(
                DshGlyph.ellipsisOutline,
                size: 20,
                color: colors.onSurfaceVariant,
              ),
              onSelected: (action) {
                if (action == 'open') _open(session, device);
                if (action == 'disconnect') _disconnect(session, device);
                if (action == 'remove_desktop') {
                  _removeDesktop(session, device, offline: !device.online);
                }
              },
              itemBuilder: (_) => [
                if (device.online && !isActive)
                  _menuItem(s.switchToDevice, 'open'),
                if (isActive) _menuItem(s.disconnectFromPhone, 'disconnect'),
                _menuItem(
                  device.online
                      ? s.signOutDesktopAction
                      : s.removeOfflineDesktop,
                  'remove_desktop',
                  danger: true,
                ),
              ],
            ),
        ],
      ),
      onTap: device.online && !widget.busy && _pendingDeviceKey == null
          ? () => _open(session, device)
          : null,
    );
  }

  @override
  Widget build(BuildContext context) {
    final session = ref.watch(accountProvider);
    final activeKey = ref.watch(endpointProvider)?.storageKey;
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    if (session == null) return const SizedBox.shrink();
    return GlassSurface(
      key: const ValueKey('devices-account-desktops'),
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 8),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 4, 8, 0),
              child: Row(
                children: [
                  Expanded(
                    child: Text(
                      s.accountSectionTitle,
                      style: TextStyle(
                        color: colors.onSurface,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ),
                  if (_busySignOut)
                    const Padding(
                      padding: EdgeInsets.all(12),
                      child: SizedBox.square(
                        dimension: 20,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      ),
                    )
                  else
                    IconButton(
                      tooltip: s.refreshDesktops,
                      onPressed: _reload,
                      icon: const DshVectorIcon(
                        DshGlyph.refreshOutline,
                        size: 20,
                      ),
                    ),
                ],
              ),
            ),
            ListTile(
              leading: CircleAvatar(
                backgroundColor: colors.primary,
                foregroundColor: colors.onPrimary,
                foregroundImage: session.picture.isEmpty
                    ? null
                    : NetworkImage(session.picture),
                child: Text(
                  session.label.substring(0, 1).toUpperCase(),
                  style: const TextStyle(fontWeight: FontWeight.w700),
                ),
              ),
              title: Text(
                session.label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
              subtitle: Text(
                [
                  switch (session.method) {
                    LoginMethod.palm => s.accountPalmMethod,
                    LoginMethod.email => s.accountEmailMethod,
                  },
                  if (_palm != null && _palmEnrolled) s.palmEnrolled,
                ].join(' · '),
              ),
              trailing: PopupMenuButton<String>(
                tooltip: s.accountActions,
                enabled: !_palmBusy && !_busySignOut,
                onSelected: (action) {
                  if (action == 'refresh') _reload();
                  if (action == 'rename') _rename();
                  if (action == 'palm_enrol') _enrolPalm();
                  if (action == 'palm_forget') _forgetPalm();
                  if (action == 'sign_out') _signOut();
                },
                itemBuilder: (_) => [
                  _menuItem(s.refreshDesktops, 'refresh'),
                  _menuItem(s.rename, 'rename'),
                  if (_palm != null)
                    _palmEnrolled
                        ? _menuItem(s.deletePalm, 'palm_forget')
                        : _menuItem(s.enrolPalm, 'palm_enrol'),
                  _menuItem('${s.signOut}…', 'sign_out', danger: true),
                ],
              ),
            ),
            if (_cardError != null) _inlineError(s, colors),
            FutureBuilder<List<AccountDevice>>(
              future: _devices,
              builder: (context, snapshot) {
                if (snapshot.connectionState != ConnectionState.done) {
                  return const Padding(
                    padding: EdgeInsets.all(16),
                    child: Center(
                      child: SizedBox.square(
                        dimension: 22,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      ),
                    ),
                  );
                }
                if (snapshot.hasError) {
                  return ListTile(
                    title: Text(s.loadDesktopsFailed),
                    subtitle: Text('${snapshot.error}'),
                    trailing: IconButton(
                      tooltip: s.retry,
                      icon: const Icon(Icons.refresh_rounded),
                      onPressed: _reload,
                    ),
                  );
                }
                final devices = snapshot.data ?? const [];
                if (devices.isEmpty) {
                  return ListTile(
                    title: Text(s.noDesktops),
                    subtitle: Text(s.noDesktopsHint),
                  );
                }
                return Column(
                  children: [
                    for (final device in devices)
                      _desktopRow(
                        session,
                        device,
                        s,
                        colors,
                        activeKey: activeKey,
                      ),
                  ],
                );
              },
            ),
            _sessionsEntry(s, colors),
          ],
        ),
      ),
    );
  }
}

/// One row of the account or a device's menu. The label takes the rest of
/// the row, so large text gives way inside it instead of running past the
/// menu. Dangerous entries use the semantic error color, never a fixed red.
PopupMenuItem<String> _menuItem(
  String label,
  String value, {
  bool danger = false,
}) => PopupMenuItem(
  value: value,
  child: Row(
    children: [
      Expanded(
        child: Builder(
          builder: (context) => Text(
            label,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: danger
                ? TextStyle(color: Theme.of(context).colorScheme.error)
                : null,
          ),
        ),
      ),
    ],
  ),
);

/// Whether an account desktop is online, for one that is not in use.
class _StatusDot extends StatelessWidget {
  const _StatusDot({required this.online});

  final bool online;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    return ExcludeSemantics(
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Icon(
          Icons.circle,
          size: 10,
          color: online ? colors.primary : colors.onSurfaceVariant,
        ),
      ),
    );
  }
}

/// Asks for the account's display name; null when cancelled.
Future<String?> askAccountName(
  BuildContext context, {
  required String initial,
  bool first = false,
}) async {
  final controller = TextEditingController(text: initial);
  final name = await showDialog<String>(
    context: context,
    builder: (context) {
      final s = AppStrings.of(context);
      return AlertDialog(
        title: Text(first ? s.accountNameFirstTitle : s.renameAccount),
        content: TextField(
          controller: controller,
          autofocus: true,
          maxLength: 32,
          textInputAction: TextInputAction.done,
          decoration: InputDecoration(labelText: s.nameLabel),
          onSubmitted: (value) => Navigator.pop(context, value),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context),
            child: Text(first ? s.skip : s.cancel),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(context, controller.text),
            child: Text(s.save),
          ),
        ],
      );
    },
  );
  controller.dispose();
  final trimmed = name?.trim() ?? '';
  return trimmed.isEmpty ? null : trimmed;
}
