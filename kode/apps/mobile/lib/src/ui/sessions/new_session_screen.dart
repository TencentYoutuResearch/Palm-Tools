import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../l10n/app_strings.dart';
import '../../state/model_quotas.dart';
import '../../api/api_client.dart';
import '../../protocol/protocol.dart';
import '../../protocol/session_setup.dart';
import '../../state/providers.dart';
import '../glass.dart';
import '../theme.dart';
import 'backend_identity.dart';
import 'directory_picker_screen.dart';
import 'project_path_tile.dart';
import 'model_option_tile.dart';
import 'reasoning_effort_picker.dart';

Iterable<String> recentSessionPaths(List<SessionDto> sessions) => sessions
    .where((session) => !session.paMain)
    .map((session) => session.cwd)
    .whereType<String>()
    .where(
      (path) =>
          path.isNotEmpty &&
          !RegExp(r'/\.kode/pa(?:/|$)').hasMatch(path.replaceAll('\\', '/')),
    )
    .toSet()
    .take(6);

class NewSessionScreen extends ConsumerStatefulWidget {
  const NewSessionScreen({super.key, this.initialCwd});
  final String? initialCwd;
  @override
  ConsumerState<NewSessionScreen> createState() => _NewSessionScreenState();
}

class _NewSessionScreenState extends ConsumerState<NewSessionScreen> {
  final _form = GlobalKey<FormState>();
  final _cwd = TextEditingController();
  final _customModel = TextEditingController();
  final _cwdFocus = FocusNode();
  final _modelFocus = FocusNode();
  ApiClient? _api;
  BackendCatalogue? _catalogue;
  BackendOption? _backend;
  ModelCatalogue? _models;
  String _model = '';
  String? _effort;

  ModelOption? get _selectedModel =>
      _models?.models.where((model) => model.id == _model).firstOrNull;
  bool _custom = false;
  bool _bypass = false;
  bool _loading = true;
  bool _loadingModels = false;
  bool _submitting = false;
  bool _uncertain = false;
  bool _dirty = false;
  bool _allowPop = false;
  String? _loadError;
  String? _modelError;
  String? _submitError;
  String? _requestId;
  int _modelGeneration = 0;

  bool get _locked => _submitting || _uncertain;
  bool get _current => mounted && identical(_api, ref.read(apiClientProvider));

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      final api = ref.read(apiClientProvider);
      if (api != null) {
        unawaited(ref.read(modelQuotasProvider.notifier).load(api));
      }
    });
    _cwd.text = widget.initialCwd ?? "";
    _api = ref.read(apiClientProvider);
    unawaited(_load());
  }

  @override
  void dispose() {
    _cwd.dispose();
    _customModel.dispose();
    _cwdFocus.dispose();
    _modelFocus.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _loadError = null;
    });
    try {
      final api = _api;
      if (api == null) throw StateError('No desktop selected');
      final catalogue = await api.listBackends();
      if (!_current) return;
      setState(() {
        _catalogue = catalogue;
        _backend = catalogue.backends.firstOrNull;
        if (_cwd.text.isEmpty) _cwd.text = catalogue.home ?? '';
      });
      if (_backend != null) unawaited(_loadModels());
    } catch (error) {
      if (!_current) return;
      setState(
        () => _loadError = _errorText(
          error,
          'Could not load backends. Check the desktop connection and retry.',
        ),
      );
    } finally {
      if (_current) setState(() => _loading = false);
    }
  }

  Future<void> _loadModels() async {
    final generation = ++_modelGeneration;
    final backend = _backend;
    final previousModel = _model;
    final previousEffort = _effort;
    setState(() {
      _effort = null;
      _models = null;
      _model = '';
      _custom = false;
      _customModel.clear();
      _modelError = null;
      _loadingModels = backend?.modelFlag != null;
    });
    if (backend == null || backend.modelFlag == null) return;
    try {
      final result = await _api!.listModels(backend.key);
      if (!_current || generation != _modelGeneration) return;
      setState(() {
        _models = result;
        if (previousModel.isNotEmpty &&
            result.models.any((model) => model.id == previousModel)) {
          _model = previousModel;
        } else if (previousEffort != null) {
          _model =
              result.models.where((model) => model.isDefault).firstOrNull?.id ??
              '';
        }
        _effort = _selectedModel?.resolveEffort(previousEffort);
      });
    } catch (error) {
      if (!_current || generation != _modelGeneration) return;
      setState(
        () => _modelError = _errorText(
          error,
          'Could not load models. Use the backend default or enter a model ID.',
        ),
      );
    } finally {
      if (_current && generation == _modelGeneration) {
        setState(() => _loadingModels = false);
      }
    }
  }

  String _errorText(Object error, String fallback) {
    if (error is ApiException) {
      if (error.status == 404 || error.status == 405) {
        return 'Update the desktop app and sync server to enable session creation.';
      }
      if (error.detail.isNotEmpty) return error.detail;
    }
    return fallback;
  }

  Future<void> _browse() async {
    final path = await Navigator.of(context).push<String>(
      MaterialPageRoute(
        builder: (_) =>
            DirectoryPickerScreen(api: _api!, initialPath: _cwd.text.trim()),
      ),
    );
    if (!_current || path == null) return;
    setState(() {
      _cwd.text = path;
      _dirty = true;
    });
  }

  Future<void> _create() async {
    if (_submitting || _backend == null || !_current) return;
    if (!_form.currentState!.validate()) {
      (_custom && _customModel.text.trim().isEmpty ? _modelFocus : _cwdFocus)
          .requestFocus();
      return;
    }
    FocusScope.of(context).unfocus();
    setState(() {
      _submitting = true;
      _submitError = null;
    });
    _requestId ??= ApiClient.newRequestId();
    try {
      final model = _custom ? _customModel.text.trim() : _model;
      final session = await _api!.createSession(
        backendKey: _backend!.key,
        cwd: _cwd.text.trim(),
        model: model.isEmpty ? null : model,
        reasoningEffort: _effort,
        permissionMode: _bypass && _backend!.bypassLabel != null
            ? 'bypass'
            : null,
        requestId: _requestId,
      );
      if (!_current) return;
      unawaited(
        ref.read(sessionsProvider.notifier).refresh(showLoading: false),
      );
      setState(() => _allowPop = true);
      if (mounted) context.go('/sessions/${session.id}');
    } catch (error) {
      if (!_current) return;
      // Transport failure does not prove the desktop failed to create it.
      // A migration conflict is likewise recoverable: retrying with the same
      // request id must not turn into a second session.
      final uncertain =
          error is! ApiException ||
          error.error == 'creation_unconfirmed' ||
          error.status == 409 ||
          error.detail.contains('session is migrating between runtimes') ||
          error.status >= 500;
      setState(() {
        _uncertain = uncertain;
        _submitError =
            error is ApiException &&
                error.error == 'creation_effort_unconfirmed'
            ? error.detail
            : uncertain
            ? 'Creation result is not confirmed. Check again to retrieve the same request, or check the session list before creating another.'
            : _errorText(
                error,
                'Could not create this session. Check your selections and retry.',
              );
        if (!uncertain) _requestId = null;
      });
    } finally {
      if (_current) setState(() => _submitting = false);
    }
  }

  Future<void> _confirmLeave() async {
    if (_submitting) return;
    final leave = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: Text(
          _uncertain ? 'Check the session list?' : 'Discard session setup?',
        ),
        content: Text(
          _uncertain
              ? 'The desktop may have created this session. Check the list before starting another.'
              : 'Your backend, model and path selections will be discarded.',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context, false),
            child: const Text('Keep editing'),
          ),
          TextButton(
            onPressed: () => Navigator.pop(context, true),
            child: Text(_uncertain ? 'Check sessions' : 'Discard'),
          ),
        ],
      ),
    );
    if (!mounted || leave != true) return;
    setState(() => _allowPop = true);
    if (_uncertain) {
      unawaited(
        ref.read(sessionsProvider.notifier).refresh(showLoading: false),
      );
    }
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) context.pop();
    });
  }

  Future<void> _chooseModel() async {
    final generation = _modelGeneration;
    final value = await showModalBottomSheet<String>(
      context: context,
      showDragHandle: true,
      isScrollControlled: true,
      builder: (context) => SafeArea(
        child: ConstrainedBox(
          constraints: BoxConstraints(
            maxHeight: MediaQuery.sizeOf(context).height * .82,
          ),
          child: ListView(
            shrinkWrap: true,
            padding: const EdgeInsets.fromLTRB(16, 0, 16, 12),
            children: [
              ModelOptionTile(
                label: 'Backend default',
                selected: !_custom && _model.isEmpty,
                onTap: () => Navigator.pop(context, ''),
              ),
              for (final model in {
                for (final m in _models?.models ?? <ModelOption>[])
                  if (m.id.isNotEmpty && m.id != '__custom__') m.id: m,
              }.values)
                ModelOptionTile(
                  label: model.label,
                  id: model.id,
                  selected: model.id == _model,
                  onTap: () => Navigator.pop(context, model.id),
                ),
              if (_models?.customAllowed ?? true)
                ModelOptionTile(
                  label: 'Custom model…',
                  selected: _custom,
                  onTap: () => Navigator.pop(context, '__custom__'),
                ),
            ],
          ),
        ),
      ),
    );
    if (!_current ||
        _locked ||
        generation != _modelGeneration ||
        value == null) {
      return;
    }
    setState(() {
      _custom = value == '__custom__';
      _model = _custom ? '' : value;
      _effort = _custom ? null : _selectedModel?.resolveEffort(_effort);
      _dirty = true;
    });
  }

  @override
  Widget build(BuildContext context) {
    final strings = AppStrings.of(context);
    final remaining = ref
        .watch(activeQuotaProvider)
        ?.forBackend(_backend?.key)
        ?.remaining;
    ref.listen(endpointProvider, (previous, next) {
      if (previous != next) context.go('/sessions');
    });
    final colors = Theme.of(context).colorScheme;
    final recentPaths = recentSessionPaths(
      ref.watch(sessionsProvider).value ?? [],
    );
    return PopScope(
      canPop: _allowPop || (!_dirty && !_locked),
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop) unawaited(_confirmLeave());
      },
      child: GlassScaffold(
        appBar: GlassAppBar(title: Text(strings.glassNewSession)),
        body: SafeArea(
          child: _loading
              ? const Center(child: CircularProgressIndicator())
              : Column(
                  children: [
                    Expanded(
                      child: ListView(
                        padding: const EdgeInsets.all(16),
                        children: [
                          Center(
                            child: Container(
                              width: 40,
                              height: 40,
                              decoration: BoxDecoration(
                                borderRadius: BorderRadius.circular(14),
                                gradient: LinearGradient(
                                  begin: Alignment.topLeft,
                                  end: Alignment.bottomRight,
                                  colors: [
                                    colors.primary.withValues(
                                      alpha:
                                          colors.brightness == Brightness.dark
                                          ? .26
                                          : .16,
                                    ),
                                    colors.primary.withValues(
                                      alpha:
                                          colors.brightness == Brightness.dark
                                          ? .10
                                          : .06,
                                    ),
                                  ],
                                ),
                                border: Border.all(
                                  color: colors.primary.withValues(alpha: .28),
                                  width: .8,
                                ),
                              ),
                              child: Icon(
                                Icons.auto_awesome_rounded,
                                color: colors.primary,
                                size: 22,
                              ),
                            ),
                          ),
                          const SizedBox(height: 8),
                          Text(
                            strings.glassNewGreeting,
                            textAlign: TextAlign.center,
                            style: Theme.of(context).textTheme.headlineSmall
                                ?.copyWith(
                                  fontSize: 19,
                                  fontWeight: FontWeight.w700,
                                  letterSpacing: -.4,
                                ),
                          ),
                          const SizedBox(height: 2),
                          Text(
                            strings.glassNewHint,
                            textAlign: TextAlign.center,
                            style: TextStyle(
                              fontSize: 12.5,
                              color: colors.onSurfaceVariant,
                            ),
                          ),
                          const SizedBox(height: 10),
                          if (remaining != null && remaining < 20) ...[
                            GlassSurface(
                              radius: 16,
                              tint: remaining == 0
                                  ? colors.error
                                  : KillLaColors.warning,
                              borderColor:
                                  (remaining == 0
                                          ? colors.error
                                          : KillLaColors.warning)
                                      .withValues(alpha: .35),
                              padding: const EdgeInsets.symmetric(
                                horizontal: 14,
                                vertical: 11,
                              ),
                              child: Row(
                                children: [
                                  Icon(
                                    Icons.info_outline_rounded,
                                    size: 18,
                                    color: remaining == 0
                                        ? colors.error
                                        : (colors.brightness == Brightness.dark
                                              ? KillLaColors.warning
                                              : KillLaColors.lightWarning),
                                  ),
                                  const SizedBox(width: 10),
                                  Expanded(
                                    child: Text(
                                      remaining == 0
                                          ? strings.glassExhausted
                                          : strings.glassLowQuota,
                                      style: TextStyle(
                                        fontSize: 13,
                                        fontWeight: FontWeight.w500,
                                        color: remaining == 0
                                            ? colors.error
                                            : (colors.brightness ==
                                                      Brightness.dark
                                                  ? KillLaColors.warning
                                                  : KillLaColors.lightWarning),
                                      ),
                                    ),
                                  ),
                                ],
                              ),
                            ),
                            const SizedBox(height: 14),
                          ],
                          if (_loadError != null) ...[
                            Text(
                              _loadError!,
                              style: TextStyle(color: colors.error),
                            ),
                            TextButton(
                              onPressed: _load,
                              child: const Text('Retry'),
                            ),
                          ] else if (_catalogue?.backends.isEmpty ?? true) ...[
                            const Text(
                              'No available backends. Install and enable a backend on the desktop, then refresh.',
                            ),
                            TextButton(
                              onPressed: _load,
                              child: const Text('Refresh'),
                            ),
                          ] else
                            Form(
                              key: _form,
                              child: GlassSurface(
                                padding: const EdgeInsets.all(16),
                                child: Column(
                                  crossAxisAlignment:
                                      CrossAxisAlignment.stretch,
                                  children: [
                                    TextFormField(
                                      controller: _cwd,
                                      focusNode: _cwdFocus,
                                      enabled: !_locked,
                                      autocorrect: false,
                                      enableSuggestions: false,
                                      decoration: InputDecoration(
                                        labelText: 'Working directory',
                                        helperText:
                                            'Absolute path on the selected desktop',
                                        helperMaxLines: 2,
                                        suffixIcon: IconButton(
                                          tooltip: 'Browse desktop directories',
                                          onPressed: _locked ? null : _browse,
                                          icon: const Icon(Icons.folder_open),
                                        ),
                                      ),
                                      onChanged: (_) =>
                                          setState(() => _dirty = true),
                                      validator: (value) {
                                        final path = value?.trim() ?? '';
                                        if (!path.startsWith('/') &&
                                            !RegExp(
                                              r'^[A-Za-z]:[\\/]',
                                            ).hasMatch(path)) {
                                          return 'Choose or enter an absolute desktop path.';
                                        }
                                        return null;
                                      },
                                    ),
                                    if (recentPaths.isNotEmpty) ...[
                                      const SizedBox(height: 12),
                                      Text(
                                        'Existing projects',
                                        style: Theme.of(
                                          context,
                                        ).textTheme.titleSmall,
                                      ),
                                      const SizedBox(height: 8),
                                      GlassSurface(
                                        radius: 16,
                                        child: Column(
                                          children: [
                                            for (final path in recentPaths)
                                              ProjectPathTile(
                                                path: path,
                                                selected:
                                                    _cwd.text.trim() == path,
                                                onTap: _locked
                                                    ? null
                                                    : () => setState(() {
                                                        _cwd.text = path;
                                                        _dirty = true;
                                                      }),
                                              ),
                                          ],
                                        ),
                                      ),
                                    ],
                                    const SizedBox(height: 20),
                                    Text(
                                      'Backend',
                                      style: Theme.of(
                                        context,
                                      ).textTheme.titleSmall,
                                    ),
                                    Wrap(
                                      spacing: 8,
                                      runSpacing: 8,
                                      children: [
                                        for (final backend
                                            in _catalogue!.backends)
                                          ChoiceChip(
                                            key: ValueKey(
                                              'new-session-backend-${backend.key}',
                                            ),
                                            avatar: BackendAvatar(
                                              backendKey: backend.key,
                                              size: 24,
                                            ),
                                            label: Text(
                                              backendIdentity(
                                                backend.key,
                                              ).label,
                                            ),
                                            selected:
                                                _backend?.key == backend.key,
                                            onSelected: _locked
                                                ? null
                                                : (selected) {
                                                    if (!selected) return;
                                                    HapticFeedback.selectionClick();
                                                    setState(() {
                                                      _backend = backend;
                                                      _dirty = true;
                                                    });
                                                    unawaited(_loadModels());
                                                  },
                                          ),
                                      ],
                                    ),
                                    const SizedBox(height: 20),
                                    if (_backend?.modelFlag != null) ...[
                                      ListTile(
                                        key: const ValueKey(
                                          'new-session-model-selector',
                                        ),
                                        contentPadding: EdgeInsets.zero,
                                        title: const Text('Model'),
                                        subtitle: Text(
                                          _loadingModels
                                              ? 'Loading models…'
                                              : _custom
                                              ? 'Custom model…'
                                              : _models?.models
                                                        .where(
                                                          (m) => m.id == _model,
                                                        )
                                                        .firstOrNull
                                                        ?.label ??
                                                    'Backend default',
                                        ),
                                        trailing: const Icon(Icons.expand_more),
                                        onTap: _locked || _loadingModels
                                            ? null
                                            : _chooseModel,
                                      ),
                                      if (_custom)
                                        Padding(
                                          padding: const EdgeInsets.only(
                                            top: 12,
                                          ),
                                          child: TextFormField(
                                            controller: _customModel,
                                            focusNode: _modelFocus,
                                            enabled: !_locked,
                                            autocorrect: false,
                                            decoration: const InputDecoration(
                                              labelText: 'Model ID',
                                            ),
                                            onChanged: (_) =>
                                                setState(() => _dirty = true),
                                            validator: (value) =>
                                                _custom &&
                                                    (value?.trim().isEmpty ??
                                                        true)
                                                ? 'Enter a model ID.'
                                                : null,
                                          ),
                                        ),
                                      if (_modelError != null) ...[
                                        Text(
                                          _modelError!,
                                          style: TextStyle(color: colors.error),
                                        ),
                                        TextButton(
                                          onPressed: _locked
                                              ? null
                                              : _loadModels,
                                          child: const Text('Reload models'),
                                        ),
                                      ],
                                      if (_models?.warning != null)
                                        Text(_models!.warning!),
                                      const SizedBox(height: 20),
                                    ],
                                    AnimatedSize(
                                      duration: const Duration(
                                        milliseconds: 200,
                                      ),
                                      alignment: Alignment.topCenter,
                                      child: switch (_selectedModel) {
                                        final model?
                                            when model
                                                .reasoningEfforts
                                                .isNotEmpty =>
                                          Padding(
                                            padding: const EdgeInsets.only(
                                              bottom: 12,
                                            ),
                                            child: ReasoningEffortPicker(
                                              model: model,
                                              value: _effort,
                                              onChanged: _locked
                                                  ? null
                                                  : (value) => setState(() {
                                                      _effort = value;
                                                      _dirty = true;
                                                    }),
                                            ),
                                          ),
                                        _ => const SizedBox.shrink(),
                                      },
                                    ),
                                    if (_backend?.bypassLabel != null) ...[
                                      SwitchListTile(
                                        key: const ValueKey(
                                          'new-session-bypass',
                                        ),
                                        contentPadding: EdgeInsets.zero,
                                        value: _bypass,
                                        title: Text(_backend!.bypassLabel!),
                                        subtitle: const Text(
                                          'Skip permission prompts. You can change this later in the session.',
                                        ),
                                        onChanged: _locked
                                            ? null
                                            : (value) => setState(() {
                                                _bypass = value;
                                                _dirty = true;
                                              }),
                                      ),
                                      const SizedBox(height: 12),
                                    ],
                                    const SizedBox(height: 20),
                                    if (_submitError != null)
                                      Padding(
                                        padding: const EdgeInsets.only(
                                          bottom: 12,
                                        ),
                                        child: Semantics(
                                          liveRegion: true,
                                          child: Text(
                                            _submitError!,
                                            style: TextStyle(
                                              color: colors.error,
                                            ),
                                          ),
                                        ),
                                      ),
                                  ],
                                ),
                              ),
                            ),
                        ],
                      ),
                    ),
                    if (_backend != null && _loadError == null)
                      Padding(
                        padding: const EdgeInsets.fromLTRB(16, 4, 16, 12),
                        child: GlassSurface(
                          radius: 24,
                          blur: true,
                          floating: true,
                          prominent: true,
                          padding: const EdgeInsets.fromLTRB(14, 10, 14, 12),
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.stretch,
                            children: [
                              Text(
                                '${backendIdentity(_backend!.key).label} · ${_custom
                                    ? _customModel.text
                                    : _model.isEmpty
                                    ? 'Backend default'
                                    : _model}${_effort == null ? '' : ' · ${_selectedModel?.effort(_effort)?.label ?? _effort}'} · ${directoryName(_cwd.text)}',
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(
                                  fontSize: 12.5,
                                  color: colors.onSurfaceVariant,
                                ),
                              ),
                              const SizedBox(height: 8),
                              FilledButton.icon(
                                onPressed: _submitting ? null : _create,
                                style: FilledButton.styleFrom(
                                  minimumSize: const Size.fromHeight(46),
                                  shape: RoundedRectangleBorder(
                                    borderRadius: BorderRadius.circular(16),
                                  ),
                                ),
                                icon: _submitting
                                    ? const SizedBox(
                                        width: 18,
                                        height: 18,
                                        child: CircularProgressIndicator(
                                          strokeWidth: 2,
                                        ),
                                      )
                                    : const Icon(Icons.add_rounded),
                                label: Text(
                                  _uncertain
                                      ? 'Check creation result'
                                      : 'Create session',
                                ),
                              ),
                            ],
                          ),
                        ),
                      ),
                  ],
                ),
        ),
      ),
    );
  }
}
