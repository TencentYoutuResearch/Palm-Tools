import 'package:flutter/cupertino.dart'
    show CupertinoTextSelectionToolbarButton;
import 'package:flutter/material.dart';

import '../../l10n/app_strings.dart';

class PaQuote {
  const PaQuote(this.author, this.text, {this.itemRef});
  final Map<String, String>? itemRef;
  final String author;
  final String text;

  String prepend(String body) => [
    for (final line in text.trim().split('\n')) '> $line',
    if (body.isNotEmpty) ...['', body],
  ].join('\n');
}

/// Keep quoted text inert: a quoted link or attachment directive must not
/// open a file or become a new attachment.
({String excerpt, String body}) splitPaQuote(String text) {
  final lines = text.split('\n');
  final quoted = lines
      .takeWhile((line) => line.startsWith('> ') || line == '>')
      .toList();
  if (quoted.isEmpty ||
      (quoted.length < lines.length &&
          lines[quoted.length].trim().isNotEmpty)) {
    return (excerpt: '', body: text);
  }
  return (
    excerpt: quoted
        .map((line) => line.length > 1 ? line.substring(2) : '')
        .join('\n'),
    body: lines.skip(quoted.length).join('\n').trimLeft(),
  );
}

class PaQuoteCard extends StatelessWidget {
  const PaQuoteCard({
    super.key,
    required this.text,
    this.author,
    this.onRemove,
  });
  final String text;
  final String? author;
  final VoidCallback? onRemove;

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final preview = onRemove != null;
    return Container(
      margin: const EdgeInsets.only(bottom: 6),
      padding: const EdgeInsets.fromLTRB(10, 6, 6, 6),
      decoration: BoxDecoration(
        color: colors.primary.withValues(alpha: .065),
        border: Border(left: BorderSide(color: colors.primary, width: 3)),
        borderRadius: BorderRadius.circular(8),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Flexible(
            fit: preview ? FlexFit.tight : FlexFit.loose,
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                if (author != null)
                  Text(
                    author!,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      color: colors.primary,
                      fontSize: 12,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                Text(
                  preview ? text.replaceAll(RegExp(r'\s+'), ' ') : text,
                  maxLines: preview ? 2 : null,
                  overflow: preview ? TextOverflow.ellipsis : null,
                  style: TextStyle(
                    color: colors.onSurfaceVariant,
                    fontSize: 13,
                    height: 1.4,
                  ),
                ),
              ],
            ),
          ),
          if (preview)
            IconButton(
              key: const ValueKey('pa-quote-remove'),
              tooltip: MaterialLocalizations.of(context).closeButtonTooltip,
              visualDensity: VisualDensity.compact,
              icon: const Icon(Icons.close_rounded, size: 17),
              onPressed: onRemove,
            ),
        ],
      ),
    );
  }
}

/// One native selection per message, spanning all Markdown paragraphs.
class PaSelectableText extends StatefulWidget {
  const PaSelectableText({
    super.key,
    required this.child,
    required this.onQuote,
  });
  final Widget child;
  final ValueChanged<String> onQuote;

  @override
  State<PaSelectableText> createState() => _PaSelectableTextState();
}

class _PaSelectableTextState extends State<PaSelectableText> {
  String selected = '';

  @override
  Widget build(BuildContext context) => SelectionArea(
    onSelectionChanged: (content) => selected = content?.plainText ?? '',
    contextMenuBuilder: (context, region) {
      final actions = [...region.contextMenuButtonItems];
      if (selected.trim().isNotEmpty) {
        final copy = actions.indexWhere(
          (item) => item.type == ContextMenuButtonType.copy,
        );
        actions.insert(
          copy + 1,
          ContextMenuButtonItem(
            label: AppStrings.of(context).paQuote,
            onPressed: () {
              final excerpt = selected.trim();
              region.hideToolbar();
              region.clearSelection();
              if (excerpt.isNotEmpty) widget.onQuote(excerpt);
            },
          ),
        );
      }
      if (Theme.of(context).platform == TargetPlatform.iOS) {
        return AdaptiveTextSelectionToolbar(
          anchors: region.contextMenuAnchors,
          children: [
            for (final action in actions)
              CupertinoTextSelectionToolbarButton(
                onPressed: action.onPressed,
                child: Text(
                  CupertinoTextSelectionToolbarButton.getButtonLabel(
                    context,
                    action,
                  ),
                  style: Theme.of(
                    context,
                  ).textTheme.bodyMedium?.copyWith(fontSize: 15),
                ),
              ),
          ],
        );
      }
      return AdaptiveTextSelectionToolbar.buttonItems(
        anchors: region.contextMenuAnchors,
        buttonItems: actions,
      );
    },
    child: widget.child,
  );
}

class PaQuoteButton extends StatelessWidget {
  const PaQuoteButton({super.key, required this.onPressed});
  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context) => IconButton(
    tooltip: AppStrings.of(context).paQuote,
    iconSize: 18,
    visualDensity: VisualDensity.compact,
    icon: const Icon(Icons.format_quote_rounded),
    onPressed: onPressed,
  );
}
