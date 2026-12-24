import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../api/account_client.dart';
import '../../api/api_client.dart';
import '../../l10n/app_strings.dart';
import '../../platform/app_version.dart';
import '../../protocol/protocol.dart';
import '../../state/providers.dart';
import '../glass.dart';
import '../palm/palm_capture_screen.dart';

class DevicesScreen extends ConsumerStatefulWidget {
  const DevicesScreen({super.key});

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
        setState(
          () => _error = 'Could not connect to ${endpoint.deviceName}. $error',
        );
      }
    } finally {
      if (mounted) setState(() => _busyKey = null);
    }
  }

  String? get _activeKey => ref.read(endpointProvider)?.storageKey;

  /// The phone's default Send action while the Agent runs. Following the
  /// desktop is the default and is stored as no value at all. The Preferences
  /// section it opens closes with the version of the installed package.
  Widget _busySendPreference(BuildContext context) {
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
        Text(
          s.preferencesSection,
          style: Theme.of(context).textTheme.titleMedium,
        ),
        const SizedBox(height: 8),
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
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: Text('Remove ${endpoint.deviceName}?'),
        content: const Text(
          'This removes the saved binding from this phone. You can add the device again with a new QR code.',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(dialogContext, false),
            child: const Text('Cancel'),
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
            child: const Text('Remove device'),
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
    try {
      try {
        await ApiClient(endpoint).revokeBinding();
      } catch (error) {
        debugPrint('[devices] server revoke failed: $error');
      }
      final collection = await ref
          .read(endpointStorageProvider)
          .remove(endpoint.storageKey);
      ref.read(savedEndpointsProvider.notifier).state = collection.endpoints;
      if (removingActive) {
        ref.read(endpointProvider.notifier).state = collection.active;
      }
      if (!mounted) return;
      if (removingActive) {
        context.go(collection.active == null ? '/pair' : '/sessions');
      }
    } finally {
      if (mounted) setState(() => _busyKey = null);
    }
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
    final colors = Theme.of(context).colorScheme;

    return GlassScaffold(
      appBar: GlassAppBar(title: const Text('Devices')),
      body: SafeArea(
        child: Column(
          children: [
            if (_error != null)
              Container(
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
                      tooltip: "Dismiss error",
                      onPressed: () => setState(() => _error = null),
                      icon: const Icon(Icons.close),
                    ),
                  ],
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
                child: ListView.separated(
                  physics: const AlwaysScrollableScrollPhysics(),
                  padding: const EdgeInsets.all(12),
                  itemCount: endpoints.length + (signedIn ? 1 : 0) + 2,
                  separatorBuilder: (_, _) => const SizedBox(height: 8),
                  itemBuilder: (context, index) {
                    if (signedIn && index == 0) {
                      return _AccountDesktops(
                        key: _accountKey,
                        busy: _busyKey != null,
                        onActivate: _activate,
                        onboard: ref.read(accountOnboardingProvider),
                      );
                    }
                    final firstEndpoint = signedIn ? 2 : 1;
                    if (index == firstEndpoint - 1) {
                      return Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            'Paired devices',
                            style: Theme.of(context).textTheme.titleMedium,
                          ),
                          if (endpoints.isEmpty)
                            const Padding(
                              padding: EdgeInsets.symmetric(vertical: 16),
                              child: Text(
                                '1. Open Show Pairing QR on your desktop.\n2. Scan the code with this phone.',
                              ),
                            ),
                        ],
                      );
                    }
                    // Preferences close the list, right after the paired devices.
                    if (index == firstEndpoint + endpoints.length) {
                      return _busySendPreference(context);
                    }
                    final endpoint = endpoints[index - firstEndpoint];
                    final active = endpoint.storageKey == activeKey;
                    final busy = endpoint.storageKey == _busyKey;
                    final uri = Uri.tryParse(endpoint.baseUrl);
                    return GlassSurface(
                      child: ListTile(
                        minVerticalPadding: 12,
                        leading: CircleAvatar(
                          backgroundColor: active
                              ? colors.primary.withValues(alpha: .12)
                              : colors.onSurface.withValues(alpha: .04),
                          child: Icon(
                            Icons.computer_rounded,
                            color: active
                                ? colors.primary
                                : colors.onSurfaceVariant,
                          ),
                        ),
                        title: Text(
                          endpoint.deviceName,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                        subtitle: Text(
                          '${uri?.host.isNotEmpty == true ? uri!.host : endpoint.baseUrl}${active ? ' · Current' : ''}',
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                        trailing: busy
                            ? const SizedBox.square(
                                dimension: 22,
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                ),
                              )
                            : PopupMenuButton<String>(
                                tooltip: 'Device actions',
                                onSelected: (action) {
                                  if (action == 'switch') {
                                    _activate(endpoint);
                                  } else if (action == 'remove') {
                                    _remove(endpoint);
                                  }
                                },
                                itemBuilder: (_) => [
                                  if (!active)
                                    const PopupMenuItem(
                                      value: 'switch',
                                      child: Text('Switch to device'),
                                    ),
                                  const PopupMenuItem(
                                    value: 'remove',
                                    child: Text('Remove device'),
                                  ),
                                ],
                              ),
                        selected: active,
                        selectedTileColor: colors.primaryContainer.withValues(
                          alpha: 0.22,
                        ),
                        onTap: active || _busyKey != null
                            ? null
                            : () => _activate(endpoint),
                      ),
                    );
                  },
                ),
              ),
            ),
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 8, 16, 12),
              child: GlassSurface(
                radius: 28,
                blur: true,
                floating: true,
                child: SizedBox(
                  width: double.infinity,
                  height: 52,
                  child: FilledButton.icon(
                    onPressed: _busyKey == null
                        ? () => context.push('/pair?add=1&scan=1')
                        : null,
                    icon: const Icon(Icons.qr_code_scanner_rounded),
                    label: const Text('Add device with QR code'),
                  ),
                ),
              ),
            ),
            if (!signedIn)
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 0, 16, 12),
                child: TextButton.icon(
                  onPressed: _busyKey == null
                      ? () => context.push('/login')
                      : null,
                  icon: const Icon(Icons.account_circle_outlined),
                  label: const Text('Sign in with a Kode account'),
                ),
              ),
          ],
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

  /// Null until known, or when the relay or this device can't do palm.
  PalmConfig? _palm;
  bool _palmEnrolled = false;
  bool _palmBusy = false;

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

  Future<void> _enrolPalm() => _palmAction(() async {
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
    return enrolled
        ? 'Palm enrolled. You can now sign in with your palm.'
        : 'The palm was not saved. Try again.';
  });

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
    final enrol = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('Sign in with your palm next time?'),
        content: const Text(
          'Enrol your palm once on this phone. Then sign in here, or on '
          'your computer, with just a palm scan.',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context, false),
            child: const Text('Not now'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(context, true),
            child: const Text('Enrol palm'),
          ),
        ],
      ),
    );
    if (enrol == true) await _enrolPalm();
  }

  Future<void> _forgetPalm() => _palmAction(() async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('Delete your palm?'),
        content: Text(
          ref.read(accountProvider)?.email.isEmpty ?? true
              ? 'This account has no email. Once your palm is deleted '
                    'nobody can sign in to it again, on any device.'
              : 'Your palm features are deleted from Tencent Palm and you '
                    'can no longer sign in with your palm until you enrol '
                    'again. Email sign-in keeps working.',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context, false),
            child: const Text('Cancel'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(context, true),
            child: const Text('Delete'),
          ),
        ],
      ),
    );
    if (confirmed != true) return null;
    final session = await ref.read(accountProvider.notifier).ensureFresh();
    if (session == null) return null;
    await ref.read(accountClientProvider).forgetPalm(session);
    if (mounted) setState(() => _palmEnrolled = false);
    return 'Palm deleted.';
  });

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
      _devices = ref.read(accountClientProvider).devices(session);
    });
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

  Future<void> _signOut() async {
    await ref.read(accountProvider.notifier).signOut();
    if (!mounted) return;
    if (ref.read(endpointProvider) == null) context.go('/pair');
  }

  @override
  Widget build(BuildContext context) {
    final session = ref.watch(accountProvider);
    final activeKey = ref.watch(endpointProvider)?.storageKey;
    final colors = Theme.of(context).colorScheme;
    if (session == null) return const SizedBox.shrink();
    return GlassSurface(
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 8),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            ListTile(
              title: const Text('Account desktops'),
              trailing: IconButton(
                tooltip: 'Refresh desktops',
                onPressed: _reload,
                icon: const Icon(Icons.refresh),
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
                    LoginMethod.palm => 'Kode account · palm',
                    LoginMethod.email => 'Kode account · email',
                  },
                  if (_palm != null && _palmEnrolled) 'palm enrolled',
                ].join(' · '),
              ),
              trailing: PopupMenuButton<String>(
                tooltip: 'Account actions',
                enabled: !_palmBusy,
                onSelected: (action) {
                  if (action == 'refresh') _reload();
                  if (action == 'rename') _rename();
                  if (action == 'palm_enrol') _enrolPalm();
                  if (action == 'palm_forget') _forgetPalm();
                  if (action == 'sign_out') _signOut();
                },
                itemBuilder: (_) => [
                  const PopupMenuItem(
                    value: 'refresh',
                    child: Text('Refresh desktops'),
                  ),
                  const PopupMenuItem(value: 'rename', child: Text('Rename')),
                  if (_palm != null)
                    _palmEnrolled
                        ? const PopupMenuItem(
                            value: 'palm_forget',
                            child: Text('Delete palm'),
                          )
                        : const PopupMenuItem(
                            value: 'palm_enrol',
                            child: Text('Enrol palm'),
                          ),
                  const PopupMenuItem(
                    value: 'sign_out',
                    child: Text('Sign out'),
                  ),
                ],
              ),
            ),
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
                    title: const Text('Could not load desktops'),
                    subtitle: Text('${snapshot.error}'),
                    trailing: IconButton(
                      tooltip: 'Retry',
                      icon: const Icon(Icons.refresh_rounded),
                      onPressed: _reload,
                    ),
                  );
                }
                final devices = snapshot.data ?? const [];
                if (devices.isEmpty) {
                  return const ListTile(
                    title: Text('No desktops yet'),
                    subtitle: Text(
                      'Sign in to this account in Kode on your computer.',
                    ),
                  );
                }
                return Column(
                  children: [
                    for (final device in devices)
                      ListTile(
                        leading: Icon(
                          Icons.computer_rounded,
                          color: device.online
                              ? colors.primary
                              : colors.onSurfaceVariant,
                        ),
                        title: Text(
                          device.name,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                        subtitle: Text(
                          [
                            device.online ? 'Online' : 'Offline',
                            if (session.endpointFor(device).storageKey ==
                                activeKey)
                              'Current',
                          ].join(' · '),
                        ),
                        trailing: Icon(
                          session.endpointFor(device).storageKey == activeKey
                              ? Icons.check_circle_rounded
                              : Icons.circle,
                          size: 14,
                          color: device.online
                              ? colors.primary
                              : colors.onSurfaceVariant,
                        ),
                        enabled: device.online && !widget.busy,
                        onTap: () => _open(session, device),
                      ),
                  ],
                );
              },
            ),
          ],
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
    builder: (context) => AlertDialog(
      title: Text(first ? 'What should Kode call you?' : 'Rename account'),
      content: TextField(
        controller: controller,
        autofocus: true,
        maxLength: 32,
        textInputAction: TextInputAction.done,
        decoration: const InputDecoration(labelText: 'Name'),
        onSubmitted: (value) => Navigator.pop(context, value),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.pop(context),
          child: Text(first ? 'Skip' : 'Cancel'),
        ),
        FilledButton(
          onPressed: () => Navigator.pop(context, controller.text),
          child: const Text('Save'),
        ),
      ],
    ),
  );
  controller.dispose();
  final trimmed = name?.trim() ?? '';
  return trimmed.isEmpty ? null : trimmed;
}
