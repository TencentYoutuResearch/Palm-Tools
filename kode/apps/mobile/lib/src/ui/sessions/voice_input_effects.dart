import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';

class VoiceActivityMeter extends StatefulWidget {
  const VoiceActivityMeter({
    super.key,
    required this.level,
    required this.color,
  });

  final double level;
  final Color color;

  @override
  State<VoiceActivityMeter> createState() => _VoiceActivityMeterState();
}

class _VoiceActivityMeterState extends State<VoiceActivityMeter> {
  Timer? _timer;
  double _phase = 0;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _timer?.cancel();
    if (!MediaQuery.disableAnimationsOf(context)) {
      _timer = Timer.periodic(const Duration(milliseconds: 50), (timer) {
        setState(() => _phase = timer.tick * 0.24);
      });
    }
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    const weights = [0.44, 0.74, 1.0, 0.82, 0.55, 0.68, 0.34];
    final amplitude = math.sqrt(widget.level.clamp(0.0, 1.0));
    final reducedMotion = MediaQuery.disableAnimationsOf(context);
    return ExcludeSemantics(
      child: SizedBox(
        width: 30,
        height: 20,
        child: Row(
          mainAxisAlignment: MainAxisAlignment.spaceBetween,
          children: [
            for (final (index, weight) in weights.indexed)
              Transform.scale(
                scaleY: reducedMotion
                    ? 1
                    : 1 -
                          (0.08 + amplitude * 0.14) *
                              (1 +
                                  math.sin(
                                    _phase * (1 + index * 0.08) + index,
                                  )),
                child: AnimatedContainer(
                  key: ValueKey('voice-wave-bar-$index'),
                  duration: Duration(
                    milliseconds: reducedMotion ? 0 : 75 + index * 12,
                  ),
                  curve: Curves.easeOutCubic,
                  width: 3,
                  height: 3 + weight * (2 + amplitude * 15),
                  decoration: BoxDecoration(
                    color: widget.color.withValues(alpha: 0.5 + weight * 0.5),
                    borderRadius: BorderRadius.circular(2),
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }
}

class VoiceElapsedTime extends StatefulWidget {
  const VoiceElapsedTime({super.key});

  @override
  State<VoiceElapsedTime> createState() => _VoiceElapsedTimeState();
}

class _VoiceElapsedTimeState extends State<VoiceElapsedTime> {
  late final Timer _timer;
  int _seconds = 0;

  @override
  void initState() {
    super.initState();
    _timer = Timer.periodic(const Duration(seconds: 1), (timer) {
      setState(() => _seconds = timer.tick);
    });
  }

  @override
  void dispose() {
    _timer.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final minutes = (_seconds ~/ 60).toString().padLeft(2, '0');
    final seconds = (_seconds % 60).toString().padLeft(2, '0');
    return Text(
      '$minutes:$seconds',
      key: const ValueKey('voice-elapsed'),
      style: const TextStyle(
        fontSize: 11,
        fontFeatures: [FontFeature.tabularFigures()],
      ),
    );
  }
}

class VoicePulse extends StatefulWidget {
  const VoicePulse({super.key, required this.color, this.ring = false});

  final Color color;
  final bool ring;

  @override
  State<VoicePulse> createState() => _VoicePulseState();
}

class _VoicePulseState extends State<VoicePulse> {
  Timer? _timer;
  double _strength = 0.5;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _timer?.cancel();
    if (!MediaQuery.disableAnimationsOf(context)) {
      _timer = Timer.periodic(const Duration(milliseconds: 50), (timer) {
        setState(
          () => _strength = (1 - math.cos(timer.tick * math.pi / 16)) / 2,
        );
      });
    }
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final color = widget.color;
    if (widget.ring) {
      return IgnorePointer(
        child: DecoratedBox(
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(13),
            boxShadow: [
              BoxShadow(
                color: color.withValues(alpha: 0.3 * (1 - _strength)),
                spreadRadius: 1 + 4 * _strength,
              ),
            ],
          ),
        ),
      );
    }
    return Container(
      width: 7,
      height: 7,
      decoration: BoxDecoration(
        shape: BoxShape.circle,
        color: color.withValues(alpha: 0.55 + _strength * 0.45),
      ),
    );
  }
}

class VoiceFeedbackTransition extends StatefulWidget {
  const VoiceFeedbackTransition({
    super.key,
    required this.listening,
    required this.hasError,
    required this.child,
  });

  final bool listening;
  final bool hasError;
  final Widget child;

  @override
  State<VoiceFeedbackTransition> createState() =>
      _VoiceFeedbackTransitionState();
}

class _VoiceFeedbackTransitionState extends State<VoiceFeedbackTransition> {
  Timer? _dismiss;
  bool _complete = false;

  @override
  void didUpdateWidget(VoiceFeedbackTransition oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.listening || widget.hasError) {
      _dismiss?.cancel();
      _complete = false;
    } else if (oldWidget.listening) {
      _complete = true;
      _dismiss = Timer(const Duration(milliseconds: 1600), () {
        setState(() => _complete = false);
      });
    }
  }

  @override
  void dispose() {
    _dismiss?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return AnimatedSwitcher(
      duration: Duration(
        milliseconds: MediaQuery.disableAnimationsOf(context) ? 0 : 160,
      ),
      child: widget.listening || widget.hasError
          ? KeyedSubtree(key: ValueKey(widget.hasError), child: widget.child)
          : _complete
          ? const Padding(
              padding: EdgeInsets.only(bottom: 7),
              child: Text('Dictation ended', style: TextStyle(fontSize: 12)),
            )
          : const SizedBox.shrink(),
    );
  }
}
