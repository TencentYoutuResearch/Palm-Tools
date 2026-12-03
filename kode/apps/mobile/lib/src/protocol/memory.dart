class MemoryItem {
  final String id;
  final String title;
  final String body;
  final String rationale;
  final String kind;
  final String scope;
  final String author;
  final String created;
  final num? confidence;
  final List<String> tags;

  MemoryItem.fromJson(Map<String, dynamic> json)
    : id = _text(json['id']),
      title = _text(json['title']),
      body = _text(json['body']).isEmpty
          ? _text(json['snippet'])
          : _text(json['body']),
      rationale = _text(json['rationale']),
      kind = _text(json['kind']),
      scope = _text(json['scope']),
      author = _text(json['author']),
      created = _text(json['created']),
      confidence = json['confidence'] is num ? json['confidence'] as num : null,
      tags = switch (json['tags']) {
        final List tags => tags.whereType<String>().toList(),
        _ => const [],
      };

  String get headline {
    if (title.trim().isNotEmpty) return title;
    final line = body
        .trim()
        .split('\n')
        .first
        .replaceFirst(RegExp(r'^#+\s*'), '');
    return line.isEmpty ? 'Untitled memory' : line;
  }

  static String _text(Object? value) => value is String ? value : '';
}

class MemoryReviewResult {
  final String? outcome;
  final num? authorEnergy;
  final int? remainingPending;

  MemoryReviewResult.fromJson(Map<String, dynamic> json)
    : outcome = json['outcome'] is String ? json['outcome'] as String : null,
      authorEnergy = json['author_energy'] is num
          ? json['author_energy'] as num
          : null,
      remainingPending = json['remaining_pending'] is num
          ? (json['remaining_pending'] as num).toInt()
          : null;
}

enum MemoryVerdict { approve, reject, blacklist, editThenApprove }
