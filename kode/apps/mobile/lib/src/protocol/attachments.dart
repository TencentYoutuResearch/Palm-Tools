/// Phone attachments: limits shared with `kode-relay-protocol` and the text
/// form a message uses to reference uploaded files.
///
/// The desktop writes each upload to `<temp>/kode-attachments/<id>/<name>`
/// and the message carries that absolute path, one line per file, so the CLI
/// can read it and the transcript can show it again later.
library;

/// Mirrors `MAX_ATTACHMENT_BYTES`.
const maxAttachmentBytes = 50 * 1024 * 1024;

/// Mirrors `MAX_ATTACHMENT_CHUNK_BYTES`.
const attachmentChunkBytes = 2 * 1024 * 1024;

/// Files one message may carry.
const maxAttachmentsPerMessage = 6;

const _referencePrefix = 'Attached file: ';
final _referenceLine = RegExp(
  r'^Attached file: (.+kode-attachments[\\/][^\\/]+[\\/][^\\/]+)$',
);

enum AttachmentKind { image, video, archive, file }

const previewableTextExtensions = {
  'TXT',
  'LOG',
  'RS',
  'DART',
  'TS',
  'TSX',
  'JS',
  'JSX',
  'MJS',
  'CJS',
  'PY',
  'RB',
  'GO',
  'JAVA',
  'KT',
  'SWIFT',
  'C',
  'H',
  'CPP',
  'HPP',
  'CS',
  'SH',
  'BASH',
  'ZSH',
  'PS1',
  'SQL',
  'CSS',
  'SCSS',
  'XML',
  'JSON',
  'JSONL',
  'YAML',
  'YML',
  'TOML',
  'INI',
  'CFG',
  'CONF',
  'CSV',
  'TSV',
  'PROPERTIES',
  'SVELTE',
  'VUE',
};

String fileExtensionUpper(String name) {
  final dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.substring(dot + 1).toUpperCase();
}

bool isHtmlFileName(String name) {
  final ext = fileExtensionUpper(name);
  return ext == 'HTML' || ext == 'HTM';
}

bool isMarkdownFileName(String name) {
  final ext = fileExtensionUpper(name);
  return ext == 'MD' || ext == 'MARKDOWN';
}

/// Whether the desktop `/file-preview` text endpoint accepts [name].
bool isPreviewableDocumentName(String name) {
  final ext = fileExtensionUpper(name);
  return isHtmlFileName(name) ||
      isMarkdownFileName(name) ||
      previewableTextExtensions.contains(ext) ||
      name == 'Makefile' ||
      name == 'Dockerfile';
}

/// Metadata returned by `GET /api/v1/sessions/:id/fs-stat` and each item in
/// `GET /api/v1/sessions/:id/fs-list`.
class SessionFsEntry {
  final String name;
  final String kind;
  final String? mime;
  final int size;
  final String? absolutePath;
  final String? mtime;
  final String? etag;

  const SessionFsEntry({
    required this.name,
    required this.kind,
    this.mime,
    required this.size,
    this.absolutePath,
    this.mtime,
    this.etag,
  });

  bool get isDirectory => kind == 'directory';
  bool get isImage => kind == 'image';
  bool get isVideo => kind == 'video';

  static String? _metadataToken(Object? raw) {
    if (raw == null) return null;
    if (raw is String) {
      final trimmed = raw.trim();
      return trimmed.isEmpty ? null : trimmed;
    }
    if (raw is int) return raw.toString();
    if (raw is num) {
      return raw == raw.truncateToDouble()
          ? raw.toInt().toString()
          : raw.toString();
    }
    return null;
  }

  factory SessionFsEntry.fromJson(Map<String, dynamic> json) => SessionFsEntry(
    name: json['name'] as String? ?? '',
    kind: json['kind'] as String? ?? 'file',
    mime: json['mime'] as String?,
    size: (json['size'] as num?)?.toInt() ?? 0,
    absolutePath: json['absolutePath'] as String?,
    mtime: _metadataToken(
      json['mtime'] ??
          json['mtimeMs'] ??
          json['mtime_ms'] ??
          json['modifiedMs'] ??
          json['modified_ms'] ??
          json['modifiedSecs'] ??
          json['modified_secs'],
    ),
    etag: _metadataToken(json['etag'] ?? json['eTag']),
  );
}

/// Directory listing returned by `GET /api/v1/sessions/:id/fs-list`.
class SessionFsListing {
  final List<SessionFsEntry> entries;
  final bool atRoot;

  const SessionFsListing({required this.entries, required this.atRoot});

  factory SessionFsListing.fromJson(Map<String, dynamic> json) =>
      SessionFsListing(
        entries: (json['entries'] as List? ?? const [])
            .whereType<Map>()
            .map(
              (entry) =>
                  SessionFsEntry.fromJson(Map<String, dynamic>.from(entry)),
            )
            .toList(growable: false),
        atRoot: json['atRoot'] == true,
      );
}

AttachmentKind attachmentKindOf(String name) {
  final dot = name.lastIndexOf('.');
  final ext = dot < 0 ? '' : name.substring(dot + 1).toLowerCase();
  return switch (ext) {
    'jpg' ||
    'jpeg' ||
    'png' ||
    'gif' ||
    'webp' ||
    'heic' ||
    'heif' ||
    'bmp' => AttachmentKind.image,
    'mov' ||
    'mp4' ||
    'm4v' ||
    'avi' ||
    'mkv' ||
    'webm' ||
    '3gp' => AttachmentKind.video,
    'zip' || 'tar' || 'gz' || 'tgz' || 'rar' || '7z' => AttachmentKind.archive,
    _ => AttachmentKind.file,
  };
}

String formatAttachmentSize(int bytes) {
  if (bytes < 1024) return '$bytes B';
  if (bytes < 1024 * 1024) return '${(bytes / 1024).toStringAsFixed(0)} KB';
  return '${(bytes / 1024 / 1024).toStringAsFixed(1)} MB';
}

/// A desktop path named by a message.
class AttachmentReference {
  final String path;
  const AttachmentReference(this.path);

  String get name => path.split(RegExp(r'[\\/]')).last;
  AttachmentKind get kind => attachmentKindOf(name);
}

/// Appends one reference line per uploaded path after the typed text.
String composeAttachmentMessage(String text, List<String> paths) {
  final body = text.trim();
  if (paths.isEmpty) return body;
  final lines = paths.map((path) => '$_referencePrefix$path').join('\n');
  return body.isEmpty ? lines : '$body\n\n$lines';
}

/// Splits a message into its typed text and attachment references.
({String text, List<AttachmentReference> attachments}) splitAttachmentMessage(
  String message, {
  Set<String> privatePaths = const {},
}) {
  if (!message.contains(_referencePrefix)) {
    return (text: message, attachments: const []);
  }
  final kept = <String>[];
  final refs = <AttachmentReference>[];
  for (final line in message.split('\n')) {
    if (line.startsWith(_referencePrefix) &&
        privatePaths.contains(line.substring(_referencePrefix.length))) {
      refs.add(AttachmentReference(line.substring(_referencePrefix.length)));
      continue;
    }
    final match = _referenceLine.firstMatch(line.trimRight());
    if (match != null) {
      refs.add(AttachmentReference(match.group(1)!));
    } else {
      kept.add(line);
    }
  }
  return (text: kept.join('\n').trimRight(), attachments: refs);
}
