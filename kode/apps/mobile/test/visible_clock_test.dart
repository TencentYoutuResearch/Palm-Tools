import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/ui/sessions/visible_clock.dart';

class _Probe extends StatefulWidget {
  final VoidCallback onBuild;
  const _Probe(this.onBuild);
  @override
  State<_Probe> createState() => _ProbeState();
}

class _ProbeState extends State<_Probe>
    with WidgetsBindingObserver, VisibleClock<_Probe> {
  @override
  bool get wantsClock => true;

  @override
  Widget build(BuildContext context) {
    widget.onBuild();
    return const Text('clock');
  }
}

void main() {
  testWidgets('clock only ticks on the visible foreground route', (
    tester,
  ) async {
    final navigator = GlobalKey<NavigatorState>();
    var builds = 0;
    await tester.pumpWidget(
      MaterialApp(
        navigatorKey: navigator,
        home: Scaffold(body: _Probe(() => builds++)),
      ),
    );
    await tester.pumpAndSettle();
    final initial = builds;
    await tester.pump(const Duration(seconds: 1));
    expect(builds, initial + 1);

    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    await tester.pump();
    final paused = builds;
    await tester.pump(const Duration(seconds: 2));
    expect(builds, paused);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.pump();
    final resumed = builds;
    await tester.pump(const Duration(seconds: 1));
    expect(builds, resumed + 1);

    unawaited(
      navigator.currentState!.push(
        MaterialPageRoute<void>(
          builder: (_) => const Scaffold(body: Text('covered')),
        ),
      ),
    );
    await tester.pumpAndSettle();
    final covered = builds;
    await tester.pump(const Duration(seconds: 3));
    expect(builds, covered);
    navigator.currentState!.pop();
    await tester.pumpAndSettle();
    final visible = builds;
    await tester.pump(const Duration(seconds: 1));
    expect(builds, visible + 1);
    await tester.pumpWidget(const SizedBox.shrink());
  });
}
