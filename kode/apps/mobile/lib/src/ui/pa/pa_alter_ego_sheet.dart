import 'package:flutter/material.dart';
import 'package:flutter_markdown_plus/flutter_markdown_plus.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../api/api_client.dart';
import '../../l10n/app_strings.dart';
import '../../protocol/pa.dart';
import '../../state/pa_providers.dart';
import '../../state/providers.dart';
import '../glass.dart';

class PaAlterEgoScreen extends ConsumerStatefulWidget {
  const PaAlterEgoScreen({super.key});
  @override
  ConsumerState<PaAlterEgoScreen> createState() => _AlterState();
}

class _AlterState extends ConsumerState<PaAlterEgoScreen> {
  static const names = ['AGENT.md', 'SOP.md', 'MEMORY.md'];
  String file = names.first;
  bool daily = false, busy = false;
  final drafts = <String, ({PaFileDocument base, String text})>{};
  final conflicts = <String>{};
  PaConfigInfo? base;
  String? cron, level, threshold, expanded;
  bool? enabled;
  String get section => daily ? 'config' : file;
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
    cron = level = threshold = null;
    enabled = null;
  }

  Future<void> perform(
    Future<void> Function(ApiClient) action, {
    bool saving = true,
  }) async {
    if (busy) return;
    FocusScope.of(context).unfocus();
    setState(() => busy = true);
    try {
      await action(ref.read(apiClientProvider)!);
      if (mounted && saving) {
        conflicts.remove(section);
        notify(strings.alter.saved);
      }
    } catch (error) {
      if (!mounted) return;
      if (saving && ApiClient.isPaConflict(error)) {
        conflicts.add(section);
      } else {
        notify(strings.alter.failed);
      }
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final s = strings.alter;
    final config = ref.watch(paConfigProvider);
    return GlassScaffold(
      appBar: GlassAppBar(title: Text('PA · ${s.ego}')),
      body: SafeArea(
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 16),
          child: AbsorbPointer(
            absorbing: busy,
            child: Column(
              children: [
                GlassSegmentedControl<bool>(
                  segments: [
                    (value: false, label: s.rules, key: null),
                    (value: true, label: s.daily, key: null),
                  ],
                  selected: daily,
                  onChanged: (v) => setState(() => daily = v),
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
                          if (daily) {
                            resetPolicy();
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
                    data: (c) => daily ? policy(base ?? c) : editor(c),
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
    return Column(
      children: [
        GlassSegmentedControl<String>(
          segments: [
            for (final name in names) (value: name, label: name, key: null),
          ],
          selected: file,
          onChanged: (v) => setState(() => file = v),
        ),
        Expanded(
          child: doc.when(
            skipLoadingOnRefresh: false,
            loading: spinner,
            error: (_, _) => retry(() => ref.invalidate(paFileProvider(file))),
            data: (remote) {
              final draft = drafts[file];
              final current = draft?.base ?? remote;
              return Column(
                children: [
                  Padding(
                    padding: const EdgeInsets.symmetric(vertical: 12),
                    child: Row(
                      children: [
                        Icon(
                          Icons.folder_open_rounded,
                          size: 17,
                          color: Theme.of(context).colorScheme.primary,
                        ),
                        const SizedBox(width: 7),
                        Expanded(
                          child: Text(
                            c.homeDir,
                            style: Theme.of(context).textTheme.bodySmall,
                          ),
                        ),
                        Text('v${current.version}'),
                      ],
                    ),
                  ),
                  Expanded(
                    child: GlassSurface(
                      blur: false,
                      padding: const EdgeInsets.all(16),
                      child: TextFormField(
                        key: ValueKey((file, current.sha256, current.version)),
                        initialValue: draft?.text ?? current.content,
                        readOnly: busy,
                        expands: true,
                        maxLines: null,
                        textAlignVertical: TextAlignVertical.top,
                        style: const TextStyle(fontSize: 15, height: 1.65),
                        decoration: const InputDecoration(
                          enabledBorder: InputBorder.none,
                          focusedBorder: InputBorder.none,
                          contentPadding: EdgeInsets.zero,
                          filled: false,
                          hintText: 'Markdown',
                        ),
                        onChanged: (text) =>
                            drafts[current.name] = (base: current, text: text),
                      ),
                    ),
                  ),
                  Padding(
                    padding: const EdgeInsets.symmetric(vertical: 14),
                    child: SizedBox(
                      width: double.infinity,
                      child: FilledButton.icon(
                        icon: const Icon(Icons.check_rounded),
                        label: Text(strings.alter.save),
                        onPressed: () => perform((api) async {
                          final saved = await api.updatePaFile(
                            file,
                            content: drafts[file]?.text ?? current.content,
                            expectedSha256: current.sha256,
                            expectedVersion: current.version,
                          );
                          if (!mounted) return;
                          drafts[file] = (base: saved, text: saved.content);
                          ref.invalidate(paRevisionsProvider);
                        }),
                      ),
                    ),
                  ),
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
    final mode = level ?? c.autoDriveLevel;
    return ListView(
      padding: const EdgeInsets.only(bottom: 24),
      children: [
        GlassSurface(
          key: ValueKey(c.version),
          blur: false,
          padding: const EdgeInsets.fromLTRB(16, 8, 16, 12),
          child: Column(
            children: [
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
              Row(
                children: [
                  const Expanded(child: Text('Cron')),
                  SizedBox(
                    width: 146,
                    child: TextFormField(
                      initialValue: cron ?? c.reflectionCron,
                      decoration: const InputDecoration(isDense: true),
                      readOnly: busy,
                      textAlign: TextAlign.end,
                      onChanged: (v) {
                        base = c;
                        cron = v;
                      },
                    ),
                  ),
                ],
              ),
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
              DropdownButton<String>(
                isExpanded: true,
                underline: const SizedBox.shrink(),
                value: mode,
                items: [
                  DropdownMenuItem(value: 'l1_safe', child: Text(s.safe)),
                  DropdownMenuItem(
                    value: 'observe_only',
                    child: Text(s.observe),
                  ),
                ],
                onChanged: (v) => setState(() {
                  base = c;
                  level = v;
                }),
              ),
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
                            enabled: enabled ?? c.reflectionEnabled,
                            cron: schedule,
                            level: mode,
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
