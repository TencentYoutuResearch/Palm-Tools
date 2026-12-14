typedef PreviewLines = ({int start, int end});

sealed class MessageLink {
  static MessageLink parse(String raw) {
    final value = raw.trim();
    final windows = RegExp(r'^[A-Za-z]:[\\/]').hasMatch(value);
    final uri = Uri.tryParse(windows ? value.substring(2) : value);
    if (uri == null) throw const FormatException('Invalid link.');
    if (!windows && (uri.scheme == 'http' || uri.scheme == 'https')) {
      if (uri.host.isEmpty) throw const FormatException('Invalid website URL.');
      return WebsiteLink(uri);
    }
    if (!windows && uri.hasScheme && uri.scheme != 'file') {
      throw FormatException('Unsupported link type: ${uri.scheme}.');
    }
    if (uri.hasAuthority &&
        (uri.scheme != 'file' ||
            (uri.authority.isNotEmpty &&
                uri.authority.toLowerCase() != 'localhost'))) {
      throw const FormatException('Only local file links can be previewed.');
    }
    var path = uri.scheme == 'file'
        ? Uri.decodeComponent(uri.path)
        : Uri.decodeComponent(value.split(RegExp(r'[?#]')).first);
    // The session can run on Windows even when the phone runs iOS or Android.
    if (uri.scheme == 'file' && RegExp(r'^/[A-Za-z]:/').hasMatch(path)) {
      path = path.substring(1);
    }
    final name = path.split(RegExp(r'[\\/]')).last;
    if (name.isEmpty ||
        name == '.' ||
        name == '..' ||
        path.contains('\u0000')) {
      throw const FormatException('Invalid file path.');
    }
    final range = RegExp(r'^L([1-9][0-9]*)(?:-L?([1-9][0-9]*))?$')
        .firstMatch(uri.fragment);
    final start = int.tryParse(range?.group(1) ?? '');
    final end = int.tryParse(range?.group(2) ?? '') ?? start;
    return WorkspaceFileLink(
      path,
      name,
      start != null && end != null && end >= start
          ? (start: start, end: end)
          : null,
    );
  }
}

final class WebsiteLink extends MessageLink {
  WebsiteLink(this.uri);
  final Uri uri;
}

final class WorkspaceFileLink extends MessageLink {
  WorkspaceFileLink(this.path, this.name, this.lines);
  final String path;
  final String name;
  final PreviewLines? lines;
}
