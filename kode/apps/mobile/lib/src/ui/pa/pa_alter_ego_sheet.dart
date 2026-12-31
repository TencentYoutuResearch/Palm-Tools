import 'package:flutter/material.dart';
import 'package:flutter_markdown_plus/flutter_markdown_plus.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../api/api_client.dart';
import '../../l10n/app_strings.dart';
import '../../protocol/pa.dart';
import '../../protocol/protocol.dart' show SessionImageRef;
import '../../state/pa_providers.dart';
import '../../state/providers.dart';
import '../glass.dart';
import 'pa_entry_card.dart';

enum _AlterTab { rules, daily, identity }

typedef _GalleryAvatarOption = ({
  String id,
  String label,
  SessionImageRef? image,
});

class PaAlterEgoScreen extends ConsumerStatefulWidget {
  const PaAlterEgoScreen({super.key});
  @override
  ConsumerState<PaAlterEgoScreen> createState() => _AlterState();
}

class _AlterState extends ConsumerState<PaAlterEgoScreen> {
  static const names = ['AGENT.md', 'SOP.md'];
  // The backend still serves MEMORY.md read-only for compatibility. Its
  // editing entry is retired: only handwritten legacy content gets a notice.
  static const _legacyMemoryFile = 'MEMORY.md';
  static const _legacyMemoryHeading = '# 长期经验与决策偏好索引';

  /// True when the user wrote anything beyond the generated title / whitespace.
  static bool hasLegacyMemoryContent(String content) {
    final lines = content.split(RegExp(r'\r?\n'));
    final body = lines.isNotEmpty && lines.first.trim() == _legacyMemoryHeading
        ? lines.skip(1).join('\n')
        : content;
    return body.trim().isNotEmpty;
  }

  String file = names.first;
  _AlterTab tab = _AlterTab.rules;
  bool busy = false;
  final drafts = <String, ({PaFileDocument base, String text})>{};
  final conflicts = <String>{};

  // Daily reflection policy draft state.
  PaConfigInfo? base;
  String? cron, threshold, expanded;
  bool? auditGithubPrs;
  bool? proxy;
  String? cap;
  bool? autoAudit;
  bool? enabled;

  // Identity draft state.
  PaConfigInfo? identityBase;
  String? draftName;
  String? draftAvatar;
  bool draftAvatarEdited = false;

  // Git sync draft state.
  PaGitSyncInfo? gitBase;
  bool? draftInheritRemote;
  String? draftRemote;
  String? draftBranch;
  bool? draftAutoSync;
  bool? draftAutoPush;

  String get section => switch (tab) {
    _AlterTab.rules => file,
    _AlterTab.daily => 'config',
    _AlterTab.identity => 'identity',
  };

  AppStrings get strings => AppStrings.of(context);

  void notify(String text) => ScaffoldMessenger.of(context)
    ..hideCurrentSnackBar()
    ..showSnackBar(
      SnackBar(
        behavior: SnackBarBehavior.floating,
        margin: const EdgeInsets.fromLTRB(16, 0, 16, 80),
        duration: const Duration(seconds: 2),
        content: Text(text),
      ),
    );

  void resetPolicy() {
    base = null;
    cron = threshold = null;
    auditGithubPrs = null;
    proxy = null;
    cap = null;
    autoAudit = null;
    enabled = null;
  }

  void resetIdentity() {
    identityBase = null;
    draftName = null;
    draftAvatar = null;
    draftAvatarEdited = false;
  }

  void resetGit() {
    gitBase = null;
    draftInheritRemote = null;
    draftRemote = null;
    draftBranch = null;
    draftAutoSync = null;
    draftAutoPush = null;
  }

  Future<void> perform(
    Future<void> Function(ApiClient) action, {
    bool saving = true,
    String? successMessage,
  }) async {
    if (busy) return;
    FocusScope.of(context).unfocus();
    setState(() => busy = true);
    try {
      await action(ref.read(apiClientProvider)!);
      if (mounted && (saving || successMessage != null)) {
        if (saving) conflicts.remove(section);
        notify(successMessage ?? strings.alter.saved);
      }
    } catch (error) {
      if (!mounted) return;
      if (saving && ApiClient.isPaConflict(error)) {
        conflicts.add(section);
      } else {
        notify(
          error is ApiException && error.detail.trim().isNotEmpty
              ? error.detail
              : strings.alter.failed,
        );
      }
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  List<_GalleryAvatarOption> _collectGalleryOptions(PaConfigInfo c) {
    final roster = ref.watch(botRosterProvider).valueOrNull;
    final avatarImages = ref.watch(botAvatarImagesProvider);
    final seen = <String>{};
    final options = <_GalleryAvatarOption>[];

    void addOption(String rawId, SessionImageRef? image) {
      final id = rawId.trim();
      if (id.isEmpty || !id.startsWith('gallery/') || !seen.add(id)) return;
      final label = id.substring('gallery/'.length);
      options.add((id: id, label: label.isEmpty ? id : label, image: image));
    }

    if (c.avatar != null) {
      addOption(c.avatar!, c.avatarImage);
    }
    if (roster != null) {
      for (final bot in roster.bots) {
        if (bot.avatar.startsWith('gallery/')) {
          addOption(bot.avatar, avatarImages[bot.id] ?? bot.avatarImage);
        }
      }
    }
    addOption('gallery/Kode娘', null);
    return options;
  }

  @override
  Widget build(BuildContext context) {
    final s = strings.alter;
    final config = ref.watch(paConfigProvider);
    final identity = ref.watch(paIdentityProvider);
    final titleName = config.valueOrNull?.name ?? identity.name;

    return GlassScaffold(
      appBar: GlassAppBar(
        title: Text(
          '$titleName · ${s.ego}',
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
        ),
      ),
      body: SafeArea(
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 16),
          child: AbsorbPointer(
            absorbing: busy,
            child: Column(
              children: [
                GlassSegmentedControl<_AlterTab>(
                  segments: [
                    (
                      value: _AlterTab.rules,
                      label: s.rules,
                      key: const ValueKey('pa-alter-tab-rules'),
                    ),
                    (
                      value: _AlterTab.daily,
                      label: s.daily,
                      key: const ValueKey('pa-alter-tab-daily'),
                    ),
                    (
                      value: _AlterTab.identity,
                      label: strings.paAlterTabIdentity,
                      key: const ValueKey('pa-alter-tab-identity'),
                    ),
                  ],
                  selected: tab,
                  onChanged: (v) => setState(() => tab = v),
                ),
                const SizedBox(height: 12),
                if (busy) const LinearProgressIndicator(minHeight: 2),
                if (conflicts.contains(section))
                  Wrap(
                    crossAxisAlignment: WrapCrossAlignment.center,
                    children: [
                      Text(strings.paConflictTitle),
                      TextButton(
                        onPressed: () => setState(() {
                          conflicts.remove(section);
                          if (tab == _AlterTab.daily) {
                            resetPolicy();
                            ref.invalidate(paConfigProvider);
                          } else if (tab == _AlterTab.identity) {
                            resetIdentity();
                            ref.invalidate(paConfigProvider);
                          } else {
                            drafts.remove(file);
                            ref.invalidate(paFileProvider(file));
                          }
                        }),
                        child: Text(s.reload),
                      ),
                    ],
                  ),
                Expanded(
                  child: config.when(
                    data: (c) => switch (tab) {
                      _AlterTab.rules => editor(c),
                      _AlterTab.daily => policy(base ?? c),
                      _AlterTab.identity => identityAndGit(identityBase ?? c),
                    },
                    loading: spinner,
                    error: (_, _) =>
                        retry(() => ref.invalidate(paConfigProvider)),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget spinner() => const Center(child: CircularProgressIndicator.adaptive());
  Widget retry(VoidCallback reload) => Center(
    child: TextButton(onPressed: reload, child: Text(strings.alter.reload)),
  );

  Widget editor(PaConfigInfo c) {
    final doc = ref.watch(paFileProvider(file));
    // A missing/404 MEMORY.md is silently ignored (AsyncError/AsyncLoading).
    final legacy = ref.watch(paFileProvider(_legacyMemoryFile)).valueOrNull;
    final showLegacyNotice =
        legacy != null && hasLegacyMemoryContent(legacy.content);
    return Column(
      children: [
        GlassSegmentedControl<String>(
          segments: [
            for (final name in names)
              (value: name, label: name, key: ValueKey('pa-alter-file-$name')),
          ],
          selected: file,
          onChanged: (v) => setState(() => file = v),
        ),
        if (showLegacyNotice)
          Padding(
            padding: const EdgeInsets.fromLTRB(2, 10, 2, 0),
            child: GlassSurface(
              key: const ValueKey('pa-legacy-memory-notice'),
              blur: false,
              padding: const EdgeInsets.fromLTRB(12, 10, 12, 10),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Icon(
                    Icons.info_outline_rounded,
                    size: 17,
                    color: Theme.of(context).colorScheme.primary,
                  ),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      strings.paLegacyMemoryNotice,
                      style: TextStyle(
                        fontSize: 12,
                        height: 1.45,
                        color: Theme.of(context).colorScheme.onSurfaceVariant,
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ),
        Expanded(
          child: doc.when(
            skipLoadingOnRefresh: false,
            loading: spinner,
            error: (_, _) => retry(() => ref.invalidate(paFileProvider(file))),
            data: (remote) {
              final colors = Theme.of(context).colorScheme;
              return Column(
                children: [
                  Padding(
                    padding: const EdgeInsets.only(top: 10, bottom: 8),
                    child: GlassSurface(
                      key: const ValueKey('pa-protected-file-lock-banner'),
                      radius: 14,
                      blur: false,
                      borderColor: colors.primary.withValues(alpha: 0.34),
                      padding: const EdgeInsets.all(12),
                      child: Row(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Container(
                            width: 32,
                            height: 32,
                            decoration: BoxDecoration(
                              borderRadius: BorderRadius.circular(9),
                              color: colors.primary.withValues(alpha: 0.14),
                            ),
                            child: Icon(
                              Icons.lock_outline_rounded,
                              size: 16,
                              color: colors.primary,
                            ),
                          ),
                          const SizedBox(width: 10),
                          Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  strings.paLockTitle,
                                  style: const TextStyle(
                                    fontSize: 12.5,
                                    fontWeight: FontWeight.w600,
                                  ),
                                ),
                                const SizedBox(height: 2),
                                Text(
                                  strings.paLockBody,
                                  style: TextStyle(
                                    fontSize: 11.5,
                                    height: 1.45,
                                    color: colors.onSurfaceVariant,
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                  Padding(
                    padding: const EdgeInsets.symmetric(vertical: 6),
                    child: Row(
                      children: [
                        Icon(
                          Icons.folder_open_rounded,
                          size: 16,
                          color: colors.primary,
                        ),
                        const SizedBox(width: 6),
                        Expanded(
                          child: Text(
                            c.homeDir,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: Theme.of(context).textTheme.bodySmall,
                          ),
                        ),
                        const SizedBox(width: 8),
                        Text('v${remote.version}'),
                        const SizedBox(width: 8),
                        OutlinedButton(
                          key: const ValueKey('pa-readonly-preview-btn'),
                          onPressed: () => showModalBottomSheet<void>(
                            context: context,
                            isScrollControlled: true,
                            useSafeArea: true,
                            builder: (_) => FractionallySizedBox(
                              heightFactor: 0.85,
                              child: Scaffold(
                                appBar: AppBar(
                                  title: Text('$file · ${strings.paLockReadOnlyBadge}'),
                                ),
                                body: SingleChildScrollView(
                                  padding: const EdgeInsets.all(16),
                                  child: SelectableText(
                                    remote.content,
                                    style: const TextStyle(
                                      fontFamily: 'monospace',
                                      fontSize: 12.5,
                                      height: 1.6,
                                    ),
                                  ),
                                ),
                              ),
                            ),
                          ),
                          style: OutlinedButton.styleFrom(
                            visualDensity: VisualDensity.compact,
                            padding: const EdgeInsets.symmetric(horizontal: 10),
                          ),
                          child: Text(
                            strings.paLockPreviewBtn,
                            style: const TextStyle(fontSize: 11.5),
                          ),
                        ),
                      ],
                    ),
                  ),
                  Expanded(
                    child: GlassSurface(
                      blur: false,
                      padding: const EdgeInsets.all(14),
                      child: SingleChildScrollView(
                        child: SizedBox(
                          width: double.infinity,
                          child: SelectableText(
                            remote.content,
                            key: ValueKey(('readonly', file, remote.sha256, remote.version)),
                            style: const TextStyle(
                              fontFamily: 'monospace',
                              fontSize: 13,
                              height: 1.6,
                            ),
                          ),
                        ),
                      ),
                    ),
                  ),
                  const SizedBox(height: 12),
                ],
              );
            },
          ),
        ),
      ],
    );
  }

  Widget policy(PaConfigInfo c) {
    final s = strings.alter;
    final theme = Theme.of(context);
    final history = ref.watch(paReflectionsProvider);
    final autonomy = cap ?? c.defaultAutonomyCap;
    return ListView(
      padding: const EdgeInsets.only(bottom: 24),
      children: [
        GlassSurface(
          key: ValueKey(c.version),
          blur: false,
          padding: const EdgeInsets.fromLTRB(16, 8, 16, 12),
          child: Column(
            children: [
              SwitchListTile(
                contentPadding: EdgeInsets.zero,
                title: Text(strings.decisionProxy),
                value: proxy ?? c.proxyEnabled,
                onChanged: busy ? null : (v) => setState(() {base=c; proxy=v;}),
              ),
              Align(
                alignment: Alignment.centerLeft,
                child: Text(strings.decisionCap, style: theme.textTheme.titleMedium),
              ),
              DropdownButton<String>(
                isExpanded: true,
                itemHeight: null,
                value: autonomy,
                items: [
                  for (final v in ['observe', 'L2', 'L1', 'alter_ego'])
                    DropdownMenuItem(
                      value: v,
                      child: Text(strings.decisionCapLabel(v)),
                    ),
                ],
                onChanged: busy ? null : (v) => setState(() {
                  base = c;
                  cap = v;
                }),
              ),
              if (autonomy == 'alter_ego')
                Text(strings.proactiveHint, style: theme.textTheme.bodySmall),
              Row(
                children: [
                  Expanded(
                    child: Text(s.auto, style: theme.textTheme.titleMedium),
                  ),
                  Switch(
                    activeThumbColor: theme.colorScheme.onPrimary,
                    activeTrackColor: theme.colorScheme.primary,
                    value: enabled ?? c.reflectionEnabled,
                    onChanged: (v) => setState(() {
                      base = c;
                      enabled = v;
                    }),
                  ),
                ],
              ),
              SwitchListTile(
                contentPadding: EdgeInsets.zero,
                title: Text(
                  Localizations.localeOf(context).languageCode == 'zh'
                      ? '伙伴交付后自动初审'
                      : 'Review partner deliveries automatically',
                ),
                value: autoAudit ?? c.autoAuditOnDelivery,
                onChanged: (v) => setState(() {
                  base = c;
                  autoAudit = v;
                }),
              ),
              SwitchListTile(
                contentPadding: EdgeInsets.zero,
                title: Text(strings.paAuditGithubPrs),
                value: auditGithubPrs ?? c.auditGithubPrs,
                onChanged: busy
                    ? null
                    : (v) => setState(() {
                        base = c;
                        auditGithubPrs = v;
                      }),
              ),
              Row(
                children: [
                  const Expanded(child: Text('Cron')),
                  SizedBox(
                    width: 112,
                    child: TextFormField(
                      initialValue: cron ?? c.reflectionCron,
                      decoration: const InputDecoration(isDense: true),
                      readOnly: busy,
                      textAlign: TextAlign.start,
                      onChanged: (v) {
                        base = c;
                        cron = v;
                      },
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 8),
              Row(
                children: [
                  Expanded(child: Text(s.threshold)),
                  const Text('≥ '),
                  SizedBox(
                    width: 58,
                    child: TextFormField(
                      initialValue:
                          threshold ??
                          c.architectureSmellFixThreshold.toString(),
                      readOnly: busy,
                      textAlign: TextAlign.center,
                      keyboardType: TextInputType.number,
                      decoration: const InputDecoration(isDense: true),
                      onChanged: (v) {
                        base = c;
                        threshold = v;
                      },
                    ),
                  ),
                  Text(' ${s.count}'),
                ],
              ),
              const SizedBox(height: 8),
              Row(
                children: [
                  Expanded(
                    child: OutlinedButton(
                      onPressed: () {
                        final count = int.tryParse(
                          threshold ??
                              c.architectureSmellFixThreshold.toString(),
                        );
                        final schedule = (cron ?? c.reflectionCron).trim();
                        if (count == null ||
                            count < 1 ||
                            schedule.split(RegExp(r'\s+')).length != 5) {
                          notify(s.invalid);
                          return;
                        }
                        perform((api) async {
                          await api.updatePaConfig(
                            expectedVersion: c.version,
                            auditGithubPrs: auditGithubPrs,
                            proxyEnabled: proxy,
                            defaultAutonomyCap: autonomy,
                            autoAuditOnDelivery: autoAudit,
                            enabled: enabled ?? c.reflectionEnabled,
                            cron: schedule,
                            level: autonomy == 'observe'
                                ? 'observe_only'
                                : 'l1_safe',
                            threshold: count,
                          );
                          if (!mounted) return;
                          resetPolicy();
                          ref.invalidate(paConfigProvider);
                        });
                      },
                      child: Text(s.save),
                    ),
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: FilledButton(
                      onPressed: () => perform((api) async {
                        final result = await api.runPaReflection();
                        if (!mounted) return;
                        expanded = result.date;
                        ref.invalidate(paReflectionsProvider);
                        ref.invalidate(paReflectionProvider(result.date));
                        ref.invalidate(paConfigProvider);
                        ref.invalidate(paProposalsProvider);
                      }, saving: false),
                      child: Text(s.run),
                    ),
                  ),
                ],
              ),
            ],
          ),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(4, 18, 0, 10),
          child: Text(s.archive, style: theme.textTheme.titleMedium),
        ),
        ...history.when<List<Widget>>(
          loading: () => [spinner()],
          error: (_, _) => [retry(() => ref.invalidate(paReflectionsProvider))],
          data: (items) => [
            if (items.isEmpty) Center(child: Text(s.empty)),
            for (final item in items) report(item),
          ],
        ),
      ],
    );
  }

  Widget identityAndGit(PaConfigInfo c) {
    final theme = Theme.of(context);
    final colors = theme.colorScheme;
    final dark = colors.brightness == Brightness.dark;
    final gitAsync = ref.watch(paGitConfigProvider);

    final options = _collectGalleryOptions(c);
    final effectiveName = (draftName ?? c.name).trim();
    final previewName = effectiveName.isEmpty ? defaultPaName : effectiveName;
    final selectedAvatar = draftAvatarEdited ? draftAvatar : c.avatar;
    SessionImageRef? previewImage;
    if (selectedAvatar == null || selectedAvatar.isEmpty) {
      previewImage = null;
    } else if (selectedAvatar == c.avatar && c.avatarImage != null) {
      final identity = ref.watch(paIdentityProvider);
      previewImage = identity.avatar == selectedAvatar
          ? identity.avatarImage ?? c.avatarImage
          : c.avatarImage;
    } else {
      for (final opt in options) {
        if (opt.id == selectedAvatar) {
          previewImage = opt.image;
          break;
        }
      }
    }

    return ListView(
      padding: const EdgeInsets.only(bottom: 28),
      children: [
        // Card 1: PA Identity (name + avatar)
        GlassSurface(
          key: ValueKey(('identity', c.version)),
          blur: false,
          padding: const EdgeInsets.all(16),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                strings.paIdentitySectionTitle,
                style: theme.textTheme.titleMedium?.copyWith(
                  fontWeight: FontWeight.w700,
                ),
              ),
              const SizedBox(height: 12),
              Row(
                children: [
                  PaOrbBadge(
                    size: 44,
                    radius: 14,
                    avatarImage: previewImage,
                    retryToken: selectedAvatar,
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Text(
                          previewName,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 16,
                            fontWeight: FontWeight.w700,
                            color: colors.onSurface,
                          ),
                        ),
                        const SizedBox(height: 2),
                        Text(
                          strings.paIdentitySopCount(c.sopRulesCount),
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
                ],
              ),
              const SizedBox(height: 14),
              Text(
                strings.paIdentityNameLabel,
                style: theme.textTheme.labelMedium?.copyWith(
                  color: colors.onSurfaceVariant,
                ),
              ),
              const SizedBox(height: 6),
              TextFormField(
                key: ValueKey(('pa-identity-name', c.version)),
                initialValue: draftName ?? c.name,
                readOnly: busy,
                maxLength: 80,
                decoration: InputDecoration(
                  isDense: true,
                  counterText: '',
                  hintText: strings.paIdentityNameHint,
                ),
                onChanged: (v) => setState(() {
                  identityBase = c;
                  draftName = v;
                }),
              ),
              const SizedBox(height: 14),
              Text(
                strings.paIdentityAvatarLabel,
                style: theme.textTheme.labelMedium?.copyWith(
                  color: colors.onSurfaceVariant,
                ),
              ),
              const SizedBox(height: 8),
              Wrap(
                spacing: 10,
                runSpacing: 10,
                children: [
                  _AvatarChoiceTile(
                    key: const ValueKey('pa-avatar-option-default'),
                    selected: selectedAvatar == null || selectedAvatar.isEmpty,
                    label: strings.paIdentityAvatarDefault,
                    onTap: () => setState(() {
                      identityBase = c;
                      draftAvatarEdited = true;
                      draftAvatar = 'gallery/Kode娘';
                    }),
                    child: const PaOrbBadge(size: 38, radius: 11),
                  ),
                  for (final opt in options)
                    _AvatarChoiceTile(
                      key: ValueKey('pa-avatar-option-${opt.id}'),
                      selected: selectedAvatar == opt.id,
                      label: opt.label,
                      onTap: () => setState(() {
                        identityBase = c;
                        draftAvatarEdited = true;
                        draftAvatar = opt.id;
                      }),
                      child: PaOrbBadge(
                        size: 38,
                        radius: 11,
                        avatarImage: opt.image,
                        retryToken: opt.id,
                      ),
                    ),
                ],
              ),
              const SizedBox(height: 12),
              TextFormField(
                key: ValueKey((
                  'pa-identity-avatar',
                  c.version,
                  selectedAvatar,
                )),
                initialValue: selectedAvatar ?? '',
                readOnly: busy,
                decoration: InputDecoration(
                  isDense: true,
                  hintText: strings.paIdentityAvatarCustomHint,
                ),
                onChanged: (v) {
                  identityBase = c;
                  draftAvatarEdited = true;
                  final trimmed = v.trim();
                  draftAvatar = trimmed.isEmpty ? null : trimmed;
                },
              ),
              const SizedBox(height: 14),
              SizedBox(
                width: double.infinity,
                child: FilledButton(
                  key: const ValueKey('pa-identity-save-button'),
                  onPressed: () {
                    final rawName = (draftName ?? c.name).trim();
                    final rawAvatar = (selectedAvatar ?? '').trim();
                    perform((api) async {
                      final updated = await api.updatePaConfig(
                        expectedVersion: c.version,
                        name: rawName,
                        avatar: rawAvatar.isEmpty ? null : rawAvatar,
                        clearAvatar: rawAvatar.isEmpty,
                      );
                      if (!mounted) return;
                      resetIdentity();
                      ref.invalidate(paConfigProvider);
                      ref
                          .read(paStateProvider.notifier)
                          .applyConfigIdentity(updated);
                      await ref.read(paStateProvider.notifier).refresh();
                    });
                  },
                  child: Text(strings.alter.save),
                ),
              ),
            ],
          ),
        ),
        const SizedBox(height: 14),

        // Card 2: PA Git Version Sync
        gitAsync.when(
          loading: () => GlassSurface(
            blur: false,
            padding: const EdgeInsets.all(20),
            child: spinner(),
          ),
          error: (error, _) => GlassSurface(
            blur: false,
            padding: const EdgeInsets.all(16),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  strings.paGitSectionTitle,
                  style: theme.textTheme.titleMedium?.copyWith(
                    fontWeight: FontWeight.w700,
                  ),
                ),
                const SizedBox(height: 8),
                Text(
                  ApiClient.isPaUnsupportedError(error)
                      ? strings.paGitUnsupported
                      : strings.alter.failed,
                  style: TextStyle(
                    fontSize: 13,
                    color: colors.onSurfaceVariant,
                  ),
                ),
                if (!ApiClient.isPaUnsupportedError(error)) ...[
                  const SizedBox(height: 6),
                  TextButton(
                    onPressed: () => ref.invalidate(paGitConfigProvider),
                    child: Text(strings.alter.reload),
                  ),
                ],
              ],
            ),
          ),
          data: (remoteGit) =>
              _gitSyncCard(gitBase ?? remoteGit, colors: colors, dark: dark),
        ),
      ],
    );
  }

  Widget _gitSyncCard(
    PaGitSyncInfo git, {
    required ColorScheme colors,
    required bool dark,
  }) {
    final theme = Theme.of(context);
    final inherit = draftInheritRemote ?? git.inheritMemoryRemote;
    final remoteText = draftRemote ?? git.remote ?? '';
    final branchText = draftBranch ?? git.branch;
    final autoSync = draftAutoSync ?? git.autoSync;
    final autoPush = draftAutoPush ?? git.autoPush;

    final statusLabel = git.dirty
        ? strings.paGitStatusDirty
        : (git.syncPending
              ? strings.paGitStatusPending
              : strings.paGitStatusSynced);
    final lastSyncLabel = git.lastSyncAtMs != null
        ? strings.paGitLastSync(_formatTime(context, git.lastSyncAtMs!))
        : strings.paGitNeverSynced;

    return GlassSurface(
      key: const ValueKey('pa-git-sync-card'),
      blur: false,
      padding: const EdgeInsets.all(16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Expanded(
                child: Text(
                  strings.paGitSectionTitle,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: theme.textTheme.titleMedium?.copyWith(
                    fontWeight: FontWeight.w700,
                  ),
                ),
              ),
              Container(
                width: 6,
                height: 6,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  color: git.lastError != null
                      ? colors.error
                      : (git.syncPending || git.dirty
                            ? colors.primary.withValues(alpha: .55)
                            : colors.primary),
                ),
              ),
              const SizedBox(width: 6),
              Text(
                statusLabel,
                style: TextStyle(
                  fontSize: 12,
                  fontWeight: FontWeight.w600,
                  color: colors.onSurfaceVariant,
                ),
              ),
            ],
          ),
          const SizedBox(height: 8),
          Wrap(
            spacing: 12,
            runSpacing: 4,
            children: [
              Text(
                '${strings.paGitBranchLabel}: ${git.branch}',
                style: TextStyle(fontSize: 12, color: colors.onSurfaceVariant),
              ),
              Text(
                '${strings.paGitHeadLabel}: ${git.shortHeadSha ?? '—'}',
                style: TextStyle(
                  fontSize: 12,
                  fontFamily: 'Menlo',
                  color: colors.onSurfaceVariant,
                ),
              ),
              Text(
                lastSyncLabel,
                style: TextStyle(fontSize: 12, color: colors.onSurfaceVariant),
              ),
            ],
          ),
          if (git.lastError != null) ...[
            const SizedBox(height: 10),
            Container(
              key: const ValueKey('pa-git-last-error'),
              width: double.infinity,
              padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
              decoration: BoxDecoration(
                color: colors.error.withValues(alpha: dark ? .14 : .08),
                borderRadius: BorderRadius.circular(10),
                border: Border.all(
                  color: colors.error.withValues(alpha: .28),
                  width: 0.7,
                ),
              ),
              child: Text(
                git.lastError!,
                style: TextStyle(fontSize: 12, color: colors.error),
              ),
            ),
          ],
          const SizedBox(height: 12),
          Row(
            children: [
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      strings.paGitInheritRemote,
                      style: theme.textTheme.bodyMedium,
                    ),
                    if (inherit && git.effectiveRemote != null)
                      Text(
                        git.effectiveRemote!,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontSize: 11.5,
                          color: colors.onSurfaceVariant,
                        ),
                      ),
                  ],
                ),
              ),
              Switch(
                key: const ValueKey('pa-git-inherit-switch'),
                activeThumbColor: colors.onPrimary,
                activeTrackColor: colors.primary,
                value: inherit,
                onChanged: (v) => setState(() {
                  gitBase = git;
                  draftInheritRemote = v;
                }),
              ),
            ],
          ),
          if (!inherit) ...[
            const SizedBox(height: 8),
            Text(
              strings.paGitCustomRemote,
              style: theme.textTheme.labelMedium?.copyWith(
                color: colors.onSurfaceVariant,
              ),
            ),
            const SizedBox(height: 4),
            TextFormField(
              key: ValueKey(('pa-git-remote', git.remote)),
              initialValue: remoteText,
              readOnly: busy,
              decoration: InputDecoration(
                isDense: true,
                hintText: strings.paGitCustomRemoteHint,
              ),
              onChanged: (v) {
                gitBase = git;
                draftRemote = v;
              },
            ),
          ],
          const SizedBox(height: 8),
          Row(
            children: [
              Expanded(
                child: Text(
                  strings.paGitBranchLabel,
                  style: theme.textTheme.bodyMedium,
                ),
              ),
              SizedBox(
                width: 156,
                child: TextFormField(
                  key: ValueKey(('pa-git-branch', git.branch)),
                  initialValue: branchText,
                  readOnly: busy,
                  textAlign: TextAlign.end,
                  decoration: const InputDecoration(isDense: true),
                  onChanged: (v) {
                    gitBase = git;
                    draftBranch = v;
                  },
                ),
              ),
            ],
          ),
          Row(
            children: [
              Expanded(
                child: Text(
                  strings.paGitAutoSync,
                  style: theme.textTheme.bodyMedium,
                ),
              ),
              Switch(
                key: const ValueKey('pa-git-autosync-switch'),
                activeThumbColor: colors.onPrimary,
                activeTrackColor: colors.primary,
                value: autoSync,
                onChanged: (v) => setState(() {
                  gitBase = git;
                  draftAutoSync = v;
                }),
              ),
            ],
          ),
          Row(
            children: [
              Expanded(
                child: Text(
                  strings.paGitAutoPush,
                  style: theme.textTheme.bodyMedium,
                ),
              ),
              Switch(
                key: const ValueKey('pa-git-autopush-switch'),
                activeThumbColor: colors.onPrimary,
                activeTrackColor: colors.primary,
                value: autoPush,
                onChanged: (v) => setState(() {
                  gitBase = git;
                  draftAutoPush = v;
                }),
              ),
            ],
          ),
          const SizedBox(height: 12),
          Row(
            children: [
              Expanded(
                child: OutlinedButton(
                  key: const ValueKey('pa-git-save-button'),
                  onPressed: () {
                    final nextBranch = branchText.trim();
                    final nextRemote = remoteText.trim();
                    perform((api) async {
                      await api.updatePaGitConfig(
                        inheritMemoryRemote: inherit,
                        remote: (!inherit && nextRemote.isNotEmpty)
                            ? nextRemote
                            : null,
                        clearRemote: !inherit && nextRemote.isEmpty,
                        branch: nextBranch.isEmpty ? 'kode-pa' : nextBranch,
                        autoSync: autoSync,
                        autoPush: autoPush,
                      );
                      if (!mounted) return;
                      resetGit();
                      ref.invalidate(paGitConfigProvider);
                    });
                  },
                  child: Text(strings.paGitSaveSettings),
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: FilledButton(
                  key: const ValueKey('pa-git-sync-button'),
                  onPressed: () => perform(
                    (api) async {
                      await api.runPaGitSync();
                      if (!mounted) return;
                      resetGit();
                      ref.invalidate(paGitConfigProvider);
                    },
                    saving: false,
                    successMessage: strings.paGitSyncedNotice,
                  ),
                  child: Text(strings.paGitSyncNow),
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }

  String _formatTime(BuildContext context, int ms) {
    final dt = DateTime.fromMillisecondsSinceEpoch(ms).toLocal();
    return MaterialLocalizations.of(context).formatTimeOfDay(
      TimeOfDay.fromDateTime(dt),
      alwaysUse24HourFormat: MediaQuery.alwaysUse24HourFormatOf(context),
    );
  }

  Widget report(PaReflectionSummary item) {
    final s = strings.alter;
    final theme = Theme.of(context);
    final open = item.date == expanded;
    final provider = paReflectionProvider(item.date);
    return GlassSurface(
      blur: false,
      margin: const EdgeInsets.only(bottom: 10),
      padding: const EdgeInsets.all(16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          InkWell(
            onTap: () => setState(() => expanded = open ? null : item.date),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    Expanded(
                      child: Text(
                        item.date,
                        style: theme.textTheme.titleMedium,
                      ),
                    ),
                    Icon(open ? Icons.expand_less : Icons.expand_more),
                  ],
                ),
                const SizedBox(height: 6),
                Text(item.summary),
                const SizedBox(height: 6),
                Text(
                  '${s.smell} ${item.architectureSmellsCount} · SOP +${item.sopUpdatesCount}\n${s.tokens}   ${item.totalEffectiveTokens} / ${item.reworkWastedTokens}',
                  style: theme.textTheme.bodySmall?.copyWith(
                    height: 1.6,
                    color: theme.colorScheme.onSurfaceVariant,
                  ),
                ),
              ],
            ),
          ),
          if (open) ...[
            const Divider(height: 26),
            ref
                .watch(provider)
                .when(
                  loading: spinner,
                  error: (_, _) => retry(() => ref.invalidate(provider)),
                  data: (detail) => MarkdownBody(
                    data: detail.markdown.replaceAll(
                      'architecture_smell',
                      s.smell,
                    ),
                    imageBuilder: (uri, title, alt) =>
                        Text(alt ?? title ?? uri.host),
                    selectable: true,
                    styleSheet: MarkdownStyleSheet(
                      h1: theme.textTheme.titleMedium,
                      h2: theme.textTheme.titleSmall,
                    ),
                  ),
                ),
          ],
        ],
      ),
    );
  }
}

class _AvatarChoiceTile extends StatelessWidget {
  const _AvatarChoiceTile({
    super.key,
    required this.selected,
    required this.label,
    required this.onTap,
    required this.child,
  });

  final bool selected;
  final String label;
  final VoidCallback onTap;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final dark = colors.brightness == Brightness.dark;
    return InkWell(
      borderRadius: BorderRadius.circular(14),
      onTap: onTap,
      child: Container(
        width: 72,
        padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 8),
        decoration: BoxDecoration(
          borderRadius: BorderRadius.circular(14),
          color: selected
              ? colors.primary.withValues(alpha: dark ? .16 : .09)
              : Colors.transparent,
          border: Border.all(
            color: selected
                ? colors.primary.withValues(alpha: .72)
                : colors.outlineVariant.withValues(alpha: .32),
            width: selected ? 1.2 : 0.7,
          ),
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            child,
            const SizedBox(height: 5),
            Text(
              label,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                fontSize: 11,
                fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
                color: selected ? colors.primary : colors.onSurfaceVariant,
              ),
            ),
          ],
        ),
      ),
    );
  }
}
