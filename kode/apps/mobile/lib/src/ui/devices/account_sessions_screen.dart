import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../api/account_client.dart';
import '../../api/api_client.dart';
import '../../l10n/app_strings.dart';
import '../../state/providers.dart';
import '../dsh_vector_icon.dart';
import '../glass.dart';

/// Every device signed in to the same Kode account, from
/// `GET /api/v1/account/sessions`. This phone is pinned to the top with no
/// action of its own, so a session list can never sign it out by mistake.
class AccountSessionsScreen extends ConsumerStatefulWidget {
  const AccountSessionsScreen({super.key});

  @override
  ConsumerState<AccountSessionsScreen> createState() =>
      _AccountSessionsScreenState();
}

class _AccountSessionsScreenState extends ConsumerState<AccountSessionsScreen> {
  List<AccountSessionInfo>? _sessions;
  String? _pageError;
  String? _pendingId;
  final _rowErrors = <String, String>{};

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load() async {
    final session = ref.read(accountProvider);
    if (session == null) {
      setState(() => _pageError = AppStrings.of(context).loadSessionsFailed);
      return;
    }
    try {
      final fresh = await ref
          .read(accountClientProvider)
          .accountSessions(session);
      if (!mounted) return;
      setState(() {
        _sessions = _ordered(fresh);
        _pageError = null;
      });
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _sessions = const [];
        _pageError = _friendly(error);
      });
    }
  }

  List<AccountSessionInfo> _ordered(List<AccountSessionInfo> rows) {
    final sorted = [...rows]
      ..sort((a, b) => b.lastUsedAt.compareTo(a.lastUsedAt));
    return [
      ...sorted.where((row) => row.current),
      ...sorted.where((row) => !row.current),
    ];
  }

  String _friendly(Object error) {
    final s = AppStrings.of(context);
    if (error is ApiException && (error.status == 404 || error.status == 405)) {
      return s.updateServerRequired;
    }
    return s.loadSessionsFailed;
  }

  Future<void> _signOut(AccountSessionInfo item) async {
    final session = ref.read(accountProvider);
    if (session == null || _pendingId != null) return;
    final s = AppStrings.of(context);
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: Text(s.signOutOtherDeviceQuestion(item.deviceName)),
        content: Text(s.signOutOtherDeviceBody),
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
            child: Text(s.signOut),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    setState(() {
      _pendingId = item.sessionId;
      _rowErrors.remove(item.sessionId);
    });
    try {
      await ref
          .read(accountClientProvider)
          .revokeAccountSession(session, item.sessionId);
      if (!mounted) return;
      setState(() {
        _sessions = _sessions
            ?.where((row) => row.sessionId != item.sessionId)
            .toList();
      });
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(s.deviceSignedOutToast(item.deviceName))),
      );
    } catch (error) {
      if (mounted) {
        setState(() => _rowErrors[item.sessionId] = _friendly(error));
      }
    } finally {
      if (mounted) setState(() => _pendingId = null);
    }
  }

  /// The relay's clock time, in the phone's time zone. No session id or token
  /// is ever rendered: a device name is what this list is for.
  static String _clockTime(int millis) {
    if (millis <= 0) return '';
    final time = DateTime.fromMillisecondsSinceEpoch(millis);
    String two(int value) => value.toString().padLeft(2, '0');
    return '${time.year}-${two(time.month)}-${two(time.day)} '
        '${two(time.hour)}:${two(time.minute)}';
  }

  Widget _row(AccountSessionInfo item, AppStrings s, ColorScheme colors) {
    final method = item.method == 'palm' ? s.methodPalm : s.methodEmail;
    final when = _clockTime(item.lastUsedAt);
    final subtitle = item.current
        ? '$method · ${s.currentlyOnline}'
        : when.isEmpty
        ? method
        : '$method · ${s.lastActiveAt(when)}';
    final rowLabel = item.current
        ? '${s.deviceRowSemantics(item.deviceName, s.kindPhone, s.currentlyOnline)}, ${s.thisPhoneBadge}'
        : s.deviceRowSemantics(
            item.deviceName,
            item.isDesktop ? s.kindDesktop : s.kindPhone,
            s.offline,
          );
    final error = _rowErrors[item.sessionId];
    return GlassSurface(
      key: ValueKey('account-session-${item.deviceId}'),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          ListTile(
            leading: Container(
              width: 36,
              height: 36,
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                color: item.current
                    ? colors.primary.withValues(alpha: .12)
                    : colors.onSurface.withValues(alpha: .05),
              ),
              child: Center(
                child: DshVectorIcon(
                  item.isDesktop
                      ? DshGlyph.desktopOutline
                      : DshGlyph.smartphoneOutline,
                  size: 18,
                  color: item.current
                      ? colors.primary
                      : colors.onSurfaceVariant,
                ),
              ),
            ),
            title: Semantics(
              container: true,
              excludeSemantics: true,
              label: rowLabel,
              child: Text(
                item.deviceName,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
            ),
            subtitle: ExcludeSemantics(child: Text(subtitle)),
            trailing: item.current
                ? ExcludeSemantics(
                    child: _Badge(label: s.thisPhoneBadge, colors: colors),
                  )
                : _pendingId == item.sessionId
                ? const Padding(
                    padding: EdgeInsets.all(14),
                    child: SizedBox.square(
                      dimension: 20,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    ),
                  )
                : TextButton.icon(
                    key: ValueKey('account-session-sign-out-${item.deviceId}'),
                    onPressed: () => _signOut(item),
                    icon: DshVectorIcon(
                      DshGlyph.logOutOutline,
                      size: 16,
                      color: colors.error,
                    ),
                    label: Text('${s.signOut}…'),
                  ),
          ),
          if (error != null)
            Semantics(
              liveRegion: true,
              child: Container(
                key: ValueKey('account-session-error-${item.deviceId}'),
                width: double.infinity,
                margin: const EdgeInsets.fromLTRB(12, 0, 12, 12),
                padding: const EdgeInsets.all(10),
                decoration: BoxDecoration(
                  color: colors.errorContainer,
                  borderRadius: BorderRadius.circular(12),
                ),
                child: Row(
                  children: [
                    DshVectorIcon(
                      DshGlyph.warningOutline,
                      color: colors.onErrorContainer,
                    ),
                    const SizedBox(width: 10),
                    Expanded(
                      child: Text(
                        error,
                        style: TextStyle(color: colors.onErrorContainer),
                      ),
                    ),
                  ],
                ),
              ),
            ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final sessions = _sessions;
    return GlassScaffold(
      appBar: GlassAppBar(
        title: Text(s.accountSessionsTitle),
        actions: [
          IconButton(
            tooltip: s.refreshDesktops,
            onPressed: _load,
            icon: const DshVectorIcon(DshGlyph.refreshOutline, size: 20),
          ),
        ],
      ),
      body: SafeArea(
        child: Column(
          children: [
            if (_pageError != null)
              Semantics(
                liveRegion: true,
                child: Container(
                  key: const ValueKey('account-sessions-error'),
                  width: double.infinity,
                  margin: const EdgeInsets.fromLTRB(12, 10, 12, 0),
                  padding: const EdgeInsets.all(12),
                  decoration: BoxDecoration(
                    color: colors.errorContainer,
                    borderRadius: BorderRadius.circular(12),
                  ),
                  child: Text(
                    _pageError!,
                    style: TextStyle(color: colors.onErrorContainer),
                  ),
                ),
              ),
            Expanded(
              child: RefreshIndicator(
                onRefresh: _load,
                child: ListView(
                  physics: const AlwaysScrollableScrollPhysics(),
                  padding: const EdgeInsets.all(12),
                  children: [
                    Padding(
                      padding: const EdgeInsets.fromLTRB(4, 0, 4, 10),
                      child: Text(
                        s.accountSessionsHint,
                        style: TextStyle(
                          fontSize: 12,
                          color: colors.onSurfaceVariant,
                        ),
                      ),
                    ),
                    if (sessions == null)
                      const Padding(
                        padding: EdgeInsets.all(16),
                        child: Center(child: CircularProgressIndicator()),
                      )
                    else if (sessions.isEmpty && _pageError == null)
                      Center(child: Text(s.noOtherSessions))
                    else
                      for (final item in sessions) ...[
                        _row(item, s, colors),
                        const SizedBox(height: 8),
                      ],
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

class _Badge extends StatelessWidget {
  const _Badge({required this.label, required this.colors});

  final String label;
  final ColorScheme colors;

  @override
  Widget build(BuildContext context) => Container(
    padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 2),
    decoration: BoxDecoration(
      color: colors.primary.withValues(alpha: .14),
      borderRadius: BorderRadius.circular(999),
    ),
    child: Text(
      label,
      maxLines: 1,
      style: TextStyle(
        fontSize: 11,
        height: 1.3,
        fontWeight: FontWeight.w600,
        color: colors.primary,
      ),
    ),
  );
}
