/// Desktop-owned catalogues used when creating a mobile session.
class BackendOption {
  const BackendOption({
    required this.key,
    required this.label,
    this.modelFlag,
    this.bypassLabel,
  });
  final String key;
  final String label;
  final String? modelFlag;

  /// Name of the launch mode that skips every approval; null when unsupported.
  final String? bypassLabel;
  factory BackendOption.fromJson(Map<String, dynamic> json) => BackendOption(
    key: json['key'] as String,
    label: json['display_name'] as String? ?? json['key'] as String,
    modelFlag: json['model_flag'] as String?,
    bypassLabel: json['bypass_label'] as String?,
  );
}

class BackendCatalogue {
  const BackendCatalogue(this.backends, this.home);
  final List<BackendOption> backends;
  final String? home;
  factory BackendCatalogue.fromJson(Map<String, dynamic> json) =>
      BackendCatalogue(
        (json['backends'] as List? ?? [])
            .cast<Map<String, dynamic>>()
            .where((item) => item['enabled'] != false)
            .map(BackendOption.fromJson)
            .toList(),
        json['home'] as String?,
      );
}

class ReasoningEffortOption {
  const ReasoningEffortOption(this.id, this.label, [this.description]);
  final String id;
  final String label;
  final String? description;

  static String displayLabel(String id) => switch (id) {
    'xhigh' => 'Extra High',
    '' => '',
    _ => id[0].toUpperCase() + id.substring(1),
  };

  static ReasoningEffortOption? tryParse(Object? value) => switch (value) {
    String id when id.isNotEmpty => ReasoningEffortOption(id, displayLabel(id)),
    {'id': String id} when id.isNotEmpty => ReasoningEffortOption(
      id,
      switch (value['label'] ?? value['name']) {
        String label when label.isNotEmpty && label != id => label,
        _ => displayLabel(id),
      },
      value['description'] as String?,
    ),
    _ => null,
  };
}

class ModelOption {
  const ModelOption({
    required this.id,
    required this.label,
    this.reasoningEfforts = const [],
    this.defaultReasoningEffort,
    this.isDefault = false,
  });
  final String id;
  final String label;
  final List<ReasoningEffortOption> reasoningEfforts;
  final String? defaultReasoningEffort;
  final bool isDefault;

  factory ModelOption.fromJson(Map<String, dynamic> json) => ModelOption(
    id: json['id'] as String,
    label: json['label'] as String? ?? json['id'] as String,
    reasoningEfforts:
        ((json['reasoning_efforts'] ?? json['reasoningEfforts']) as List? ??
                const [])
            .map(ReasoningEffortOption.tryParse)
            .nonNulls
            .toList(),
    defaultReasoningEffort:
        (json['default_reasoning_effort'] ?? json['defaultReasoningEffort'])
            as String?,
    isDefault: json['is_default'] == true,
  );

  ReasoningEffortOption? effort(String? id) =>
      reasoningEfforts.where((option) => option.id == id).firstOrNull;

  String? resolveEffort(String? previous) =>
      effort(previous)?.id ?? effort(defaultReasoningEffort)?.id;
}

class ModelCatalogue {
  const ModelCatalogue(this.models, {this.customAllowed = true, this.warning});
  final List<ModelOption> models;
  final bool customAllowed;
  final String? warning;
  factory ModelCatalogue.fromJson(Map<String, dynamic> json) => ModelCatalogue(
    (json['models'] as List? ?? [])
        .cast<Map<String, dynamic>>()
        .map(ModelOption.fromJson)
        .toList(),
    customAllowed: json['custom_allowed'] as bool? ?? true,
    warning: json['warning'] as String?,
  );
}

class DirectoryListing {
  const DirectoryListing({
    required this.path,
    this.parent,
    required this.entries,
    this.truncated = false,
  });
  final String path;
  final String? parent;
  final List<DirectoryOption> entries;
  final bool truncated;
  factory DirectoryListing.fromJson(Map<String, dynamic> json) =>
      DirectoryListing(
        path: json['path'] as String,
        parent: json['parent'] as String?,
        truncated: json['truncated'] as bool? ?? false,
        entries: (json['entries'] as List? ?? [])
            .where((item) => item['is_dir'] == true)
            .map(
              (item) => DirectoryOption(
                item['name'] as String,
                item['path'] as String,
              ),
            )
            .toList(),
      );
}

class DirectoryOption {
  const DirectoryOption(this.name, this.path);
  final String name;
  final String path;
}
