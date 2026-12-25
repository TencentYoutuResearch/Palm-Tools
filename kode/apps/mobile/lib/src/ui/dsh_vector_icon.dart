/// Glyphs drawn from the desktop's `16×16` outline artwork, so the phone and
/// DSH read as one icon set: the composer and queue, and the devices, pairing
/// and settings screens.
///
/// Each glyph is stroked SVG path data on a `16×16` box. The painter scales
/// the geometry with [DshVectorIcon.size] but keeps the stroke at its given
/// physical width, which is what `vector-effect="non-scaling-stroke"` does on
/// the desktop.
library;

import 'package:flutter/material.dart';

enum DshGlyph {
  queueOutline,
  sendUpOutline,
  steerSend,
  editOutline,
  trashOutline,
  checkOutline,
  closeOutline,
  chevronUp,
  chevronDown,
  chevronRight,

  /// The desktop's account computer: a screen on a stand.
  desktopOutline,
  userOutline,
  infoOutline,

  /// Three dots of a row's action menu.
  ellipsisOutline,

  /// A pairing code inside the corners of a scanner's frame.
  qrScanOutline,

  /// The desktop's `warning-outline`: a ring with an exclamation mark.
  warningOutline,

  /// An arrow leaving a doorway: signing out of an account or device.
  logOutOutline,

  /// A phone, paired with [desktopOutline] in signed-in device lists.
  smartphoneOutline,

  /// Two arrows in a ring: refreshing the desktops or hosts of a list.
  refreshOutline,
}

/// A stroked glyph whose line weight does not change with its render size.
class DshVectorIcon extends StatelessWidget {
  const DshVectorIcon(
    this.glyph, {
    super.key,
    this.size = 16,
    this.strokeWidth = 1.25,
    this.color,
    this.semanticLabel,
  });

  final DshGlyph glyph;
  final double size;
  final double strokeWidth;
  final Color? color;

  /// Screen-reader name for a glyph that stands alone. An unlabeled glyph is
  /// decorative: the text or control beside it carries the semantics.
  final String? semanticLabel;

  @override
  Widget build(BuildContext context) {
    final icon = CustomPaint(
      size: Size.square(size),
      painter: _GlyphPainter(
        glyph,
        color ??
            IconTheme.of(context).color ??
            Theme.of(context).colorScheme.onSurfaceVariant,
        strokeWidth,
      ),
    );
    if (semanticLabel == null) return ExcludeSemantics(child: icon);
    return Semantics(image: true, label: semanticLabel, child: icon);
  }
}

class _GlyphPainter extends CustomPainter {
  const _GlyphPainter(this.glyph, this.color, this.strokeWidth);

  final DshGlyph glyph;
  final Color color;
  final double strokeWidth;

  @override
  void paint(Canvas canvas, Size size) {
    final scale = size.width / 16;
    canvas.scale(scale, scale);
    final stroke = Paint()
      ..color = color
      ..style = PaintingStyle.stroke
      // Undo the geometry scale so the line keeps its physical width.
      ..strokeWidth = strokeWidth / scale
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round;
    canvas.drawPath(_pathFor(glyph), stroke);
  }

  @override
  bool shouldRepaint(_GlyphPainter oldDelegate) =>
      oldDelegate.glyph != glyph ||
      oldDelegate.color != color ||
      oldDelegate.strokeWidth != strokeWidth;
}

/// Stroke data for each glyph: absolute SVG path commands in the `16×16` box.
const _glyphPaths = <DshGlyph, List<String>>{
  DshGlyph.queueOutline: [
    'M5 6.75H11',
    'M5 9H8',
    'M2.37067 11.2497C1.5872 9.89252 1.32042 8.29798 1.61945 6.7597'
        'C1.91847 5.22141 2.76317 3.84293 3.99801 2.87809'
        'C5.23285 1.91325 6.7747 1.427 8.33964 1.50888'
        'C9.90458 1.59076 11.3873 2.23526 12.5147 3.32369'
        'C13.6422 4.41232 14.3384 5.8717 14.4751 7.43304'
        'C14.6118 8.99438 14.1797 10.5525 13.2585 11.8205'
        'C12.3372 13.0885 10.9889 13.9809 9.4617 14.3334'
        'C8.18666 14.6277 6.8587 14.529 5.64964 14.0601'
        'C5.17095 13.8745 4.76937 13.4929 4.26509 13.3963'
        'C3.67389 13.2832 2.95232 13.5595 2.0377 14.3334',
  ],
  DshGlyph.sendUpOutline: ['M3.5 7.25L8 2.75L12.5 7.25', 'M8 3V13.5'],
  // A second pair of wings marks the turn this message cuts into.
  DshGlyph.steerSend: [
    'M3.75 6.5L8 2.25L12.25 6.5',
    'M4.75 10L8 6.75L11.25 10',
    'M8 2.5V13.75',
  ],
  DshGlyph.editOutline: [
    'M8.86 2.2H4.2A2 2 0 0 0 2.2 4.2V11.8A2 2 0 0 0 4.2 13.8'
        'H11.8A2 2 0 0 0 13.8 11.8V7.9',
    'M7.78 8.24L13.89 2.14',
  ],
  DshGlyph.trashOutline: [
    'M2 3.9H14',
    'M5.5 3.9V2.5C5.5 2 6 1.8 6.5 1.8H9.5C10 1.8 10.5 2 10.5 2.5V3.9',
    'M3 3.9L3.5 13.2A1.1 1.1 0 0 0 4.6 14.2H11.4A1.1 1.1 0 0 0 12.5 13.2L13 3.9',
    'M6.5 7V11',
    'M9.5 7V11',
  ],
  DshGlyph.checkOutline: ['M2.5 8.5L6.2 12.2L13.5 4'],
  DshGlyph.closeOutline: ['M3.5 3.5L12.5 12.5', 'M12.5 3.5L3.5 12.5'],
  DshGlyph.chevronUp: ['M4.5 9.75L8 6.25L11.5 9.75'],
  DshGlyph.chevronDown: ['M4.5 6.25L8 9.75L11.5 6.25'],
  DshGlyph.chevronRight: ['M6.25 4.5L9.75 8L6.25 11.5'],
  DshGlyph.desktopOutline: [
    'M2.75 2.5H13.25A1 1 0 0 1 14.25 3.5V10A1 1 0 0 1 13.25 11H2.75'
        'A1 1 0 0 1 1.75 10V3.5A1 1 0 0 1 2.75 2.5Z',
    'M5.5 13.5H10.5',
    'M8 11V13.5',
  ],
  DshGlyph.userOutline: [
    'M5.25 4.5A2.75 2.75 0 1 0 10.75 4.5A2.75 2.75 0 1 0 5.25 4.5Z',
    'M1.5 14C1.5 10.75 4.75 9.5 8 9.5C11.25 9.5 14.5 10.75 14.5 14',
  ],
  DshGlyph.infoOutline: [
    'M1.5 8A6.5 6.5 0 1 0 14.5 8A6.5 6.5 0 1 0 1.5 8Z',
    'M8 7V11',
    'M8 4.5V5.5',
  ],
  DshGlyph.ellipsisOutline: [
    'M2 8A1 1 0 1 0 4 8A1 1 0 1 0 2 8Z',
    'M7 8A1 1 0 1 0 9 8A1 1 0 1 0 7 8Z',
    'M12 8A1 1 0 1 0 14 8A1 1 0 1 0 12 8Z',
  ],
  DshGlyph.qrScanOutline: [
    'M2.5 5.5V3.5C2.5 2.94772 2.94772 2.5 3.5 2.5H5.5',
    'M10.5 2.5H12.5C13.0523 2.5 13.5 2.94772 13.5 3.5V5.5',
    'M13.5 10.5V12.5C13.5 13.0523 13.0523 13.5 12.5 13.5H10.5',
    'M5.5 13.5H3.5C2.94772 13.5 2.5 13.0523 2.5 12.5V10.5',
    'M5.5 5.5H7.5V7.5H5.5Z',
    'M10.5 5.5V7.5',
    'M5.5 10.5H7.5',
    'M8.5 8.5H10.5V10.5H8.5Z',
  ],
  DshGlyph.warningOutline: [
    'M8 14.5C11.5899 14.5 14.5 11.5899 14.5 8C14.5 4.41015 11.5899 1.5 8 1.5'
        'C4.41015 1.5 1.5 4.41015 1.5 8C1.5 11.5899 4.41015 14.5 8 14.5Z',
    'M8 4.29199V9.79199',
    'M8 10.708V11.708',
  ],
  DshGlyph.logOutOutline: [
    'M6 2.5H3.5A1.5 1.5 0 0 0 2 4V12A1.5 1.5 0 0 0 3.5 13.5H6',
    'M10.5 11.25L14 8L10.5 4.75',
    'M13.75 8H6.25',
  ],
  DshGlyph.smartphoneOutline: [
    'M5.25 1.75H10.75A1.25 1.25 0 0 1 12 3V13A1.25 1.25 0 0 1 10.75 14.25'
        'H5.25A1.25 1.25 0 0 1 4 13V3A1.25 1.25 0 0 1 5.25 1.75Z',
    'M7.5 12.25H8.5',
  ],
  DshGlyph.refreshOutline: [
    'M2.5 8A5.5 5.5 0 0 1 12.1 4.35L13.5 5.75',
    'M13.5 2.75V5.75H10.5',
    'M13.5 8A5.5 5.5 0 0 1 3.9 11.65L2.5 10.25',
    'M2.5 13.25V10.25H5.5',
  ],
};

final _paths = <DshGlyph, Path>{};

Path _pathFor(DshGlyph glyph) => _paths[glyph] ??= _glyphPaths[glyph]!
    .map(_parsePath)
    .reduce((path, part) => path..addPath(part, Offset.zero));

final _pathToken = RegExp(r'[A-Za-z]|-?(?:\d+\.?\d*|\.\d+)');

/// Reads the absolute `M L H V C A Z` commands the glyph data uses. A `move`
/// is followed by implicit line-tos, as in SVG.
Path _parsePath(String data) {
  final tokens = _pathToken
      .allMatches(data)
      .map((match) => match[0]!)
      .toList(growable: false);
  final path = Path();
  var point = Offset.zero;
  var subpathStart = Offset.zero;
  var index = 0;
  String? command;
  double number() => double.parse(tokens[index++]);
  Offset pointAt() => Offset(number(), number());
  while (index < tokens.length) {
    final token = tokens[index];
    if (token.startsWith(RegExp(r'[A-Za-z]'))) {
      command = token;
      index++;
    }
    switch (command) {
      case 'M':
        point = pointAt();
        subpathStart = point;
        path.moveTo(point.dx, point.dy);
        command = 'L';
      case 'L':
        point = pointAt();
        path.lineTo(point.dx, point.dy);
      case 'H':
        point = Offset(number(), point.dy);
        path.lineTo(point.dx, point.dy);
      case 'V':
        point = Offset(point.dx, number());
        path.lineTo(point.dx, point.dy);
      case 'C':
        final control1 = pointAt();
        final control2 = pointAt();
        point = pointAt();
        path.cubicTo(
          control1.dx,
          control1.dy,
          control2.dx,
          control2.dy,
          point.dx,
          point.dy,
        );
      case 'A':
        final radius = Radius.elliptical(number(), number());
        final rotation = number();
        final largeArc = number() != 0;
        final clockwise = number() != 0;
        point = pointAt();
        path.arcToPoint(
          point,
          radius: radius,
          rotation: rotation,
          largeArc: largeArc,
          clockwise: clockwise,
        );
      case 'Z':
        path.close();
        point = subpathStart;
      default:
        throw FormatException('Unsupported glyph path command', data);
    }
  }
  return path;
}
