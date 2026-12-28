import 'dart:async';

import 'package:flutter/material.dart';

/// A wall-clock tick only while a route and the app are visible. The elapsed
/// value is derived from timestamps, so resuming never loses elapsed time.
mixin VisibleClock<T extends StatefulWidget>
    on State<T>, WidgetsBindingObserver {
  Timer? _clock;
  bool _foreground = true;
  bool _routeVisible = false;
  bool get wantsClock;
  Duration get clockInterval => const Duration(seconds: 1);

  @override
  void initState() {
    super.initState();
    final state = WidgetsBinding.instance.lifecycleState;
    _foreground = state == null || state == AppLifecycleState.resumed;
    WidgetsBinding.instance.addObserver(this);
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _routeVisible =
        TickerMode.valuesOf(context).enabled &&
        (ModalRoute.isCurrentOf(context) ?? true);
    syncClock();
  }

  @override
  void didUpdateWidget(covariant T oldWidget) {
    super.didUpdateWidget(oldWidget);
    syncClock();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _foreground = state == AppLifecycleState.resumed;
    syncClock();
    if (_foreground && mounted && _routeVisible && wantsClock) setState(() {});
  }

  void syncClock() {
    if (_foreground && _routeVisible && wantsClock) {
      _clock ??= Timer.periodic(clockInterval, (_) {
        if (mounted) setState(() {});
      });
    } else {
      _clock?.cancel();
      _clock = null;
    }
  }

  @override
  void dispose() {
    _clock?.cancel();
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }
}
