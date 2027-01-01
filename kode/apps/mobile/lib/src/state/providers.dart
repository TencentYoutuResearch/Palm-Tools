// Riverpod providers — 全 app 共享的 endpoint / api / ws 状态。
import 'dart:async';
import 'dart:convert';

import 'package:dio/dio.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../api/account_client.dart';
import '../api/api_client.dart';
import '../protocol/bot_tasks.dart';
import '../protocol/bot_roster.dart';
import '../protocol/protocol.dart';
import '../storage/account_signout_log.dart';
import '../storage/account_storage.dart';
import '../storage/device_name.dart';
import '../storage/install_id.dart';
import '../storage/endpoint_storage.dart';

final endpointStorageProvider = Provider<EndpointStorage>(
  (ref) => EndpointStorage(),
);

/// 当前激活的 endpoint。null = 未配对,App 路由到 /pair。
final endpointProvider = StateProvider<Endpoint?>((ref) => null);
final savedEndpointsProvider = StateProvider<List<Endpoint>>((ref) => const []);

/// Workers registered on the active sync server. Switching one only changes
/// the monitor target; the secure-storage token remains bound to its issuer.
final workersProvider = FutureProvider<List<WorkerDto>>((ref) async {
  final api = ref.watch(apiClientProvider);
  if (api == null) return const [];
  return api.listWorkers();
});

final accountStorageProvider = Provider<AccountStorage>(
  (ref) => AccountStorage(),
);
final accountClientProvider = Provider<AccountClient>(
  (ref) => AccountClient(deviceId: InstallId.load, deviceName: DeviceName.load),
);

/// Whether the app is in the foreground. Account-relay sockets close in the
/// background so the desktop stops uploading while nobody is looking.
final appForegroundProvider = StateProvider<bool>((ref) => true);

/// Set by sign-in so the devices screen offers a name and palm enrolment once.
final accountOnboardingProvider = StateProvider<bool>((ref) => false);

/// How long the account waits before refreshing again after a failed
/// attempt. Tests shorten it.
final accountRetryDelayProvider = Provider<Duration Function(int failures)>(
  (ref) => accountRetryDelay,
);

/// The signed-in Kode account, shared by every account-relay desktop.
///
/// The access token is refreshed shortly before it expires and swapped into
/// relay endpoints in place, so screens keep working across rotations.
///
/// Only the refresh being refused with HTTP 401 ends the session. Any other
/// failure, an unreachable relay or a lost response, keeps it and is retried
/// after a growing delay.
class AccountNotifier extends Notifier<AccountSession?> {
  Timer? _refreshTimer;

  /// The refresh in flight. Screens, app resume and the watch all ask for
  /// a fresh token; relay refresh tokens rotate, so they share one refresh.
  Future<AccountSession?>? _inflight;

  /// The relay answered that it issues no sessions; keep the CloudBase one.
  bool _sessionsUnsupported = false;

  /// After a failed exchange, no new attempt before this time.
  DateTime _upgradeRetryAt = DateTime.fromMillisecondsSinceEpoch(0);

  /// Refresh attempts in a row that failed without the token being refused,
  /// and when the next one may run. Callers are handed the current session
  /// until then.
  int _failures = 0;
  DateTime? _retryAt;

  /// The current session when the secure storage could not take it. It is
  /// in use already; only the next launch depends on the stored copy.
  AccountSession? _unsaved;

  /// Raised by every sign-out, so a refresh still in flight then cannot
  /// bring the session back.
  int _signOuts = 0;

  /// One check in flight for a business 401. Verifying that a token still
  /// works can itself answer 401, so notifications arriving while it runs
  /// are dropped instead of starting a loop of refreshes.
  Future<void>? _authCheck;

  bool _wantsUpgrade(AccountSession session) =>
      !session.relaySession &&
      !_sessionsUnsupported &&
      DateTime.now().isAfter(_upgradeRetryAt);

  @override
  AccountSession? build() {
    ref.onDispose(() {
      _refreshTimer?.cancel();
      ApiAuthObserver.register(null);
    });
    ApiAuthObserver.register(handleBusinessUnauthorized);
    // The phone was locked, or not unlocked yet after a restart, the last
    // time the session was written.
    ref.listen(appForegroundProvider, (_, foreground) {
      if (foreground) unawaited(_persistPending());
    });
    return null;
  }

  /// A business request was refused. While a relay session exists, force one
  /// refresh instead of waiting for the 55-minute timer: a successful refresh
  /// swaps the new token into every relay endpoint, and a refused one ends
  /// the account session in [_refresh] with `refreshRejected`.
  Future<void> handleBusinessUnauthorized(ApiException error) async {
    if (state == null || _authCheck != null) return;
    final check = ensureFresh(force: true);
    _authCheck = check;
    try {
      await check;
    } finally {
      _authCheck = null;
    }
  }

  Future<AccountSession?> restore() async {
    final saved = await ref.read(accountStorageProvider).load();
    if (saved == null) return null;
    state = saved;
    return ensureFresh();
  }

  /// Makes [session] the account of this phone. It is in use from here on;
  /// the stored copy only matters to the next launch.
  Future<void> signIn(AccountSession session) async {
    _apply(session);
    await _persist(session);
  }

  Future<void> setName(String name) async {
    final session = await ensureFresh();
    if (session == null) return;
    final next = await ref.read(accountClientProvider).setName(session, name);
    await signIn(next);
  }

  /// Forgets the account and every account desktop saved on this phone.
  /// [reason] stays on the phone so the sign-out can be explained later;
  /// [refusal] is the answer that ended the session. Returns whether the
  /// relay confirmed the sign-out: a timeout never blocks the local cleanup.
  Future<bool> signOut({
    AccountSignOutReason reason = AccountSignOutReason.user,
    ApiException? refusal,
    bool notifyServer = true,
  }) async {
    _refreshTimer?.cancel();
    _retryAt = null;
    _failures = 0;
    _unsaved = null;
    _signOuts++;
    final session = state;
    var syncedWithServer = false;
    if (session != null && notifyServer) {
      syncedWithServer = await ref
          .read(accountClientProvider)
          .signOut(session);
    }
    state = null;
    try {
      await ref.read(accountStorageProvider).clear();
    } catch (error) {
      // A stored session left behind is refused on the next launch, which
      // signs it out again.
      debugPrint('[account] stored session was not cleared: $error');
    }
    if (session != null) await _recordSignOut(reason, refusal);
    final storage = ref.read(endpointStorageProvider);
    var collection = await storage.loadCollection();
    for (final endpoint in collection.endpoints.where((e) => e.isRelay)) {
      collection = await storage.remove(endpoint.storageKey);
    }
    ref.read(savedEndpointsProvider.notifier).state = collection.endpoints;
    if (ref.read(endpointProvider)?.isRelay ?? false) {
      ref.read(endpointProvider.notifier).state = collection.active;
    }
    return syncedWithServer;
  }

  /// A fresh account token. [force] answers a business 401 with one single-
  /// flight refresh even when the expiry timer says the token is still good.
  Future<AccountSession?> ensureFresh({bool force = false}) {
    final session = state;
    if (session == null) return Future.value(null);
    unawaited(_persistPending());
    if (!force &&
        !session.needsRefresh(DateTime.now()) &&
        !_wantsUpgrade(session)) {
      _schedule(session);
      return Future.value(session);
    }
    // The last refresh failed and is still waiting out its delay.
    final retryAt = _retryAt;
    if (!force &&
        retryAt != null &&
        DateTime.now().isBefore(retryAt)) {
      return Future.value(session);
    }
    return _inflight ??= _refresh(
      session,
      force: force,
    ).whenComplete(() => _inflight = null);
  }

  Future<AccountSession?> _refresh(
    AccountSession session, {
    required bool force,
  }) async {
    final client = ref.read(accountClientProvider);
    final signOuts = _signOuts;
    try {
      var next = force || session.needsRefresh(DateTime.now())
          ? await client.refresh(session)
          : session;
      // A CloudBase session moves to a relay session of this phone, so a
      // sign-in elsewhere no longer revokes it.
      if (_wantsUpgrade(next)) {
        try {
          final upgraded = await client.upgrade(next);
          if (upgraded == null) {
            _sessionsUnsupported = true;
          } else {
            next = upgraded;
          }
        } catch (error) {
          // The CloudBase session still works; try again later.
          debugPrint('[account] relay session exchange failed: $error');
          _upgradeRetryAt = DateTime.now().add(const Duration(minutes: 5));
        }
      }
      // Signed out while the request was away.
      if (signOuts != _signOuts) return null;
      if (identical(next, session)) {
        _schedule(session);
        return session;
      }
      // The relay has already spent the refresh token in [session]. The new
      // pair is in use from here on, so the spent one is never presented
      // again; only then is the new pair stored for the next launch.
      _apply(next);
      await _persist(next);
      return next;
    } on ApiException catch (error) {
      // The refresh itself refused the token: the session is over.
      if (error.status == 401) {
        await signOut(
          reason: AccountSignOutReason.refreshRejected,
          refusal: error,
          notifyServer: false,
        );
        return null;
      }
      return signOuts == _signOuts ? _retryLater(session, error) : null;
    } catch (error) {
      return signOuts == _signOuts ? _retryLater(session, error) : null;
    }
  }

  /// Keeps [session] and tries again after a growing delay. A refusal is
  /// handled before this; what is left says nothing about the session.
  AccountSession _retryLater(AccountSession session, Object error) {
    final delay = ref.read(accountRetryDelayProvider)(++_failures);
    _retryAt = DateTime.now().add(delay);
    debugPrint(
      '[account] refresh attempt $_failures failed, retrying in '
      '${delay.inSeconds}s: ${_describeFailure(error)}',
    );
    _refreshTimer?.cancel();
    _refreshTimer = Timer(delay, () {
      unawaited(ensureFresh());
    });
    return session;
  }

  /// Stores [session] for the next launch. A failure is logged and retried
  /// when the storage is writable again: the session is in use either way.
  Future<void> _persist(AccountSession session) async {
    try {
      await ref.read(accountStorageProvider).save(session);
      if (identical(_unsaved, session)) _unsaved = null;
    } catch (error) {
      _unsaved = session;
      debugPrint('[account] session was not stored, retrying later: $error');
    }
  }

  Future<void> _persistPending() async {
    final pending = _unsaved;
    if (pending != null) await _persist(pending);
  }

  Future<void> _recordSignOut(
    AccountSignOutReason reason,
    ApiException? refusal,
  ) async {
    final signOut = AccountSignOut(
      at: DateTime.now(),
      reason: reason,
      status: refusal?.status,
      code: refusal?.error,
      deviceName: await DeviceName.load(),
    );
    debugPrint('[account] $signOut');
    try {
      await ref.read(accountSignOutLogProvider).record(signOut);
    } catch (error) {
      debugPrint('[account] sign-out was not recorded: $error');
    }
    ref.invalidate(lastAccountSignOutProvider);
  }

  void _apply(AccountSession session) {
    state = session;
    _schedule(session);
    Endpoint withToken(Endpoint endpoint) =>
        endpoint.isRelay && endpoint.baseUrl == session.serverUrl
        ? endpoint.copyWith(token: session.accessToken)
        : endpoint;
    final current = ref.read(endpointProvider);
    if (current != null && withToken(current).token != current.token) {
      ref.read(endpointProvider.notifier).state = withToken(current);
    }
    ref.read(savedEndpointsProvider.notifier).state = [
      for (final endpoint in ref.read(savedEndpointsProvider))
        withToken(endpoint),
    ];
  }

  /// Schedules the next refresh of a session whose last attempt stands.
  void _schedule(AccountSession session) {
    _failures = 0;
    _retryAt = null;
    _refreshTimer?.cancel();
    final due = DateTime.fromMillisecondsSinceEpoch(
      session.expiresAt,
    ).subtract(accountRefreshMargin).difference(DateTime.now());
    _refreshTimer = Timer(due.isNegative ? Duration.zero : due, () {
      unawaited(ensureFresh());
    });
  }
}

/// A failure for the log, without whatever the request carried.
String _describeFailure(Object error) => switch (error) {
  ApiException() => 'HTTP ${error.status} ${error.error}: ${error.detail}',
  DioException() => '${error.type.name}: ${error.message}',
  _ => '$error',
};

final accountProvider = NotifierProvider<AccountNotifier, AccountSession?>(
  AccountNotifier.new,
);

/// 启动时一次性 bootstrap:
///   1. 优先用 secure storage 里曾经的 endpoint;但**先 probe 一遍** —— 如果不通
///      (端口变了 / token 失效),不要直接拿空白带进 /sessions 屏挂掉
///   2. 已存不通 → 保留绑定，允许进入设备管理切换或重试
/// What the sync server in use says it can do. Null until a server answered.
final serverHealthProvider = StateProvider<ServerHealth?>((ref) => null);

/// A binding is rotated once less than this remains of its lifetime, so a
/// phone opened about once a week never has to pair again.
const bindingRenewWindow = Duration(days: 7);

/// Renews a binding that is close to expiring. Only a server that says it
/// rotates tokens is asked; one that does not keeps the binding as it is.
Future<Endpoint> renewBinding(Endpoint endpoint) async {
  final client = ApiClient(endpoint);
  final health = await client.health();
  if (health == null || !health.supports(ServerCapability.bindingsRotate)) {
    return endpoint;
  }
  final expiresAt = await client.bindingExpiry();
  if (expiresAt == null) return endpoint;
  final remaining = DateTime.fromMillisecondsSinceEpoch(expiresAt)
      .difference(DateTime.now());
  if (remaining > bindingRenewWindow) return endpoint;
  return await client.rotateToken();
}

/// One endpoint's health and session list. Shared by the cold-start probe and
/// the sign-out flow, which looks for a QR binding to switch to afterwards.
/// Null when the address is not one a phone may use, the server did not answer
/// or the session list was refused.
Future<ServerHealth?> probeEndpoint(Endpoint ep) async {
  if (!ep.isRelay && !PairingInvite.allowsServer(ep.baseUrl)) return null;
  try {
    final client = ApiClient(ep);
    final health = await client.health();
    if (health == null) return null;
    await client.listSessions();
    return health;
  } catch (e, st) {
    // ignore: avoid_print
    print('[probe] failed: $e\n$st');
    return null;
  }
}

final endpointBootstrapProvider = FutureProvider<Endpoint?>((ref) async {
  final storage = ref.read(endpointStorageProvider);

  Future<ServerHealth?> probe(Endpoint ep) => probeEndpoint(ep);

  final collection = await storage.loadCollection();
  // Account desktops carry the account's current token; without a session
  // for their relay they cannot be used and are left out.
  final account = await ref.read(accountProvider.notifier).restore();
  final endpoints = [
    for (final endpoint in collection.endpoints)
      if (!endpoint.isRelay)
        endpoint
      else if (account != null && endpoint.baseUrl == account.serverUrl)
        endpoint.copyWith(token: account.accessToken),
  ];
  ref.read(savedEndpointsProvider.notifier).state = endpoints;
  if (endpoints.isEmpty) return null;

  final active = collection.active;
  final preferred =
      endpoints.where((e) => e.storageKey == active?.storageKey).firstOrNull ??
      endpoints.first;
  final candidates = [
    preferred,
    ...endpoints.where(
      (endpoint) => endpoint.storageKey != preferred.storageKey,
    ),
  ];
  final health = await Future.wait(candidates.map(probe));
  for (var index = 0; index < candidates.length; index++) {
    if (health[index] == null) continue;
    ref.read(serverHealthProvider.notifier).state = health[index];
    // A binding near the end of its life gets a new secret before it is
    // relied on; one the server no longer accepts stays as it is.
    final endpoint = await renewBinding(candidates[index]);
    if (endpoint.token != candidates[index].token) {
      await storage.save(endpoint);
      ref.read(savedEndpointsProvider.notifier).state = [
        for (final saved in ref.read(savedEndpointsProvider))
          if (saved.storageKey == endpoint.storageKey) endpoint else saved,
      ];
    }
    await storage.activate(endpoint.storageKey);
    ref.read(endpointProvider.notifier).state = endpoint;
    return endpoint;
  }

  // Keep unreachable bindings available for device management and retry.
  ref.read(endpointProvider.notifier).state = preferred;
  return preferred;
});

/// 当 endpoint 变化时,自动产生匹配的 ApiClient。
final apiClientProvider = Provider<ApiClient?>((ref) {
  final ep = ref.watch(endpointProvider);
  return ep == null ? null : ApiClient(ep);
});

/// WSClient 跟着 endpoint 变化重新创建。
/// dispose 时主动关闭 socket — 避免泄漏 timer。
final wsClientProvider = Provider<WSClient?>((ref) {
  final ep = ref.watch(endpointProvider);
  if (ep == null) return null;
  // An open socket keeps an account desktop uploading; drop it in background.
  if (ep.isRelay && !ref.watch(appForegroundProvider)) return null;
  final ws = WSClient(ep);
  // A revocation frame is a reason to check this phone's own binding once,
  // not to reconnect forever against a server that now answers 401.
  ws.onRevocation = (type, payload) =>
      unawaited(verifyRevocation(ref, ep, ws, type, payload));
  ws.connect();
  ref.onDispose(() {
    ws.onRevocation = null;
    ws.dispose();
  });
  return ws;
});

/// The name of a QR-paired device whose binding was revoked, for the quiet
/// banner on the screen the phone lands on. Cleared once the user dismisses it.
final bindingRevokedProvider = StateProvider<String?>((ref) => null);

/// A `binding.revoked` frame is broadcast to every phone of the device, and
/// the phone does not know its own binding id. One list request decides whether
/// this phone is the one that lost its binding. A `worker.removed` naming the
/// host in use is checked the same way before the socket is given up.
Future<void> verifyRevocation(
  Ref ref,
  Endpoint endpoint,
  WSClient ws,
  String type,
  Map<String, dynamic> payload,
) async {
  if (endpoint.isRelay || ws.revoked) return;
  final removedHost =
      type == 'worker.removed' &&
      (payload['worker_id'] == endpoint.deviceId ||
          payload['worker_id'] == endpoint.activeWorkerId);
  if (type != 'binding.revoked' && !removedHost) return;
  try {
    await ApiClient(endpoint).listSessions();
    return;
  } on ApiException catch (error) {
    if (error.status != 401) return;
  } catch (_) {
    return;
  }
  ws.markRevoked();
  final storage = ref.read(endpointStorageProvider);
  final collection = await storage.remove(endpoint.storageKey);
  ref.read(savedEndpointsProvider.notifier).state = collection.endpoints;
  ref.read(endpointProvider.notifier).state = collection.active;
  ref.read(bindingRevokedProvider.notifier).state = endpoint.deviceName;
}

/// 把 server 推过来的 envelope 转成 stream(给 UI 订阅)。
final eventStreamProvider = StreamProvider<Envelope>((ref) {
  final ws = ref.watch(wsClientProvider);
  if (ws == null) return const Stream.empty();
  return ws.events;
});

final memoryPendingCountProvider =
    NotifierProvider.autoDispose<MemoryPendingCount, int>(
      MemoryPendingCount.new,
    );

class MemoryPendingCount extends AutoDisposeNotifier<int> {
  int _revision = 0;

  @override
  int build() {
    final api = ref.watch(apiClientProvider);
    final revision = ++_revision;
    ref.onDispose(() => _revision++);
    ref.listen(eventStreamProvider, (_, event) {
      final envelope = event.valueOrNull;
      final count = envelope?.payload['count'];
      if (envelope?.type == 'memory.pending' && count is num) {
        update(count.toInt());
      }
    });
    if (api != null) {
      unawaited(_load(api, revision));
    }
    return 0;
  }

  Future<void> _load(ApiClient api, int revision) async {
    try {
      final pending = await api.listPendingMemories();
      if (revision == _revision) state = pending.length;
    } catch (_) {
      // Memory is optional on older endpoints.
    }
  }

  void update(int count) {
    _revision++;
    state = count < 0 ? 0 : count;
  }
}

/// "需要用户操作"的 session id 集合。
///
/// 触发:WS 推 ask_user_question / plan_proposed → 加进集合(对应卡片在 _ingest 里
/// 已经塞到详情屏的消息流里;这里只负责"是否在 session list / 详情屏的 AppBar 上闪烁")。
///
/// 清除:server 推 `session.attention_cleared`,或详情屏在历史回放/重连后
/// 发现 transcript 里最新的 ask/plan 已经解决。**用户单纯打开详情屏不会清** —
/// 否则用户切过去看一眼就误认为已处理,实际还卡着等回应。
class SessionAttentionNotifier extends Notifier<Map<int, String>> {
  @override
  Map<int, String> build() {
    ref.listen(endpointProvider, (_, _) => state = const {});
    // 监听 ws 事件,自动更新
    ref.listen<AsyncValue<Envelope>>(eventStreamProvider, (_, ev) {
      ev.whenData((env) {
        switch (env.type) {
          case 'ask_user_question':
            if (state[env.sessionId] != 'ask') {
              state = {...state, env.sessionId: 'ask'};
            }
            break;
          case 'plan_proposed':
            if (state[env.sessionId] != 'plan') {
              state = {...state, env.sessionId: 'plan'};
            }
            break;
          case 'session.attention_cleared':
            // server 检测到 prompt 已解除 → 清掉对应 session 的 attention
            if (state.containsKey(env.sessionId)) {
              final next = Map<int, String>.from(state)..remove(env.sessionId);
              state = next;
            }
            break;
        }
      });
    });
    return const {};
  }

  /// **谨慎用**:仅用户已确实回答完(例如点 Submit 后 server 短暂还没 emit clear,
  /// 前端先乐观清掉)时调用。普通的"打开详情屏"不应调用 — 让 server 的
  /// session.attention_cleared 事件来主导。
  void clearOptimistic(int sessionId) {
    reconcile(sessionId, null);
  }

  /// 用详情屏已加载的 transcript 校正内存状态。实时事件会在 App 后台或
  /// WS 断线期间丢失，只靠事件驱动会让旧 attention 永久卡住输入框。
  void reconcile(int sessionId, String? kind) {
    final current = state[sessionId];
    if (current == kind) return;
    final next = Map<int, String>.from(state);
    if (kind == null) {
      next.remove(sessionId);
    } else {
      next[sessionId] = kind;
    }
    state = next;
  }
}

final sessionAttentionProvider =
    NotifierProvider<SessionAttentionNotifier, Map<int, String>>(
      SessionAttentionNotifier.new,
    );

/// 每个 session 的未读助手消息数。
///
/// 只统计非 user 的 message 事件，避免用户自己发出的消息在回流后被误标未读。
/// 正在查看的 session 不累计；进入详情时清零。内部最多保留 100，UI 将其显示为 99+。
class SessionUnreadCountNotifier extends Notifier<Map<int, int>> {
  int? _viewedSessionId;

  @override
  Map<int, int> build() {
    ref.listen(endpointProvider, (_, _) {
      _viewedSessionId = null;
      state = const {};
    });
    ref.listen<AsyncValue<Envelope>>(eventStreamProvider, (_, event) {
      event.whenData((envelope) {
        if (envelope.type == 'session.exited') {
          _remove(envelope.sessionId);
          return;
        }
        if (envelope.type != 'message' ||
            envelope.payload['streaming'] == true ||
            envelope.payload['role'] == 'user' ||
            envelope.sessionId == _viewedSessionId) {
          return;
        }
        final current = state[envelope.sessionId] ?? 0;
        if (current >= 100) return;
        state = {
          ...state,
          envelope.sessionId: current >= 99 ? 100 : current + 1,
        };
      });
    });
    return const {};
  }

  void viewSession(int sessionId) {
    _viewedSessionId = sessionId;
    _remove(sessionId);
  }

  void leaveSession(int sessionId) {
    if (_viewedSessionId == sessionId) _viewedSessionId = null;
  }

  void _remove(int sessionId) {
    if (!state.containsKey(sessionId)) return;
    state = Map<int, int>.unmodifiable(
      Map<int, int>.from(state)..remove(sessionId),
    );
  }
}

final sessionUnreadCountProvider =
    NotifierProvider<SessionUnreadCountNotifier, Map<int, int>>(
      SessionUnreadCountNotifier.new,
    );

/// kode.json/v1 三游标账本 —— 按 messaging session id 缓存 `CursorState`。
///
/// `sessionUnreadProvider` 只由 `news - seen` 推导；已有基于 message 事件的
/// `sessionUnreadCountProvider` 保持不动。旧 host 没有 cursor ledger(404)时
/// 整表为空,UI 自然退回既有未读计数,不弹错、不破 UI。
class SessionCursorNotifier extends Notifier<Map<String, CursorState>> {
  /// 只有 `connection.hello` 广播了 `cursor_ledger` 的新 host 才有账本端点;
  /// 旧 host 直接不发 REST,避免每次开会话都吃 404。
  bool _ledgerAdvertised = false;
  final _pendingLoads = <String>{};
  final _pendingSeen = <String, int>{};

  @override
  Map<String, CursorState> build() {
    ref.listen(endpointProvider, (_, _) {
      _ledgerAdvertised = false;
      _pendingLoads.clear();
      _pendingSeen.clear();
      state = const {};
    });
    ref.listen<AsyncValue<Envelope>>(eventStreamProvider, (_, event) {
      event.whenData((env) {
        if (env.type == connectionHelloEvent) {
          _onHello(env);
          return;
        }
        final seq = env.seq;
        if (seq == null || env.sessionId == 0) return;
        final id = env.sessionId.toString();
        final current = state[id];
        // 没拉过 ledger 的会话不臆造 news:news 是该会话的最高语义 seq,
        // 而不是全局 event_cursor。
        if (current == null) return;
        final next = current.withNews(seq);
        if (!identical(next, current)) state = {...state, id: next};
      });
    });
    return const {};
  }

  /// 合并服务端权威状态(也用于测试注入)。
  void apply(CursorState cursor) {
    if (cursor.sessionId.isEmpty) return;
    final current = state[cursor.sessionId];
    if (current != null &&
        current.news == cursor.news &&
        current.seen == cursor.seen &&
        current.noted == cursor.noted) {
      return;
    }
    state = {...state, cursor.sessionId: cursor};
  }

  void _onHello(Envelope env) {
    final payload = env.payload;
    final advertised =
        [
          payload['features'],
          payload['protocol_features'],
          payload['capabilities'],
        ].any((raw) => raw is List && raw.contains(cursorLedgerFeature)) ||
        payload[cursorLedgerFeature] == true;
    _ledgerAdvertised = advertised;
    if (!advertised) {
      // 旧 host 无 cursor ledger:保持本地账本(空),不发请求。
      return;
    }
    // 重连 / 服务端重启后重新对账已跟踪会话,并补发连接前排队的动作。
    final ids = {..._pendingLoads, ...state.keys};
    _pendingLoads.clear();
    for (final id in ids) {
      unawaited(load(id));
    }
    final pendingSeen = Map<String, int>.from(_pendingSeen);
    _pendingSeen.clear();
    for (final entry in pendingSeen.entries) {
      unawaited(markSeen(entry.key, entry.value));
    }
  }

  Future<void> load(String sessionId) async {
    if (!_ledgerAdvertised) {
      _pendingLoads.add(sessionId);
      return;
    }
    final api = ref.read(apiClientProvider);
    if (api == null) return;
    try {
      apply(
        (await api.getSessionCursor(sessionId)).copyWith(sessionId: sessionId),
      );
    } catch (_) {
      // 旧 host 无 cursor ledger:404 / 非 2xx 静默降级。
    }
  }

  /// 推进 seen(单调),并把服务端返回的权威账本写回本地。
  Future<void> markSeen(String sessionId, int seq) async {
    if (!_ledgerAdvertised) {
      final previous = _pendingSeen[sessionId] ?? 0;
      if (seq > previous) _pendingSeen[sessionId] = seq;
      // 旧 host 无 cursor ledger:静默降级,不发请求。
      final current = state[sessionId];
      if (current != null) {
        apply(current.advanceSeen(seq).copyWith(sessionId: sessionId));
      }
      return;
    }
    final api = ref.read(apiClientProvider);
    if (api == null) return;
    try {
      apply(
        (await api.advanceSessionCursor(
          sessionId,
          seen: seq,
        )).copyWith(sessionId: sessionId),
      );
    } catch (_) {
      // 旧 host 无 cursor ledger:404 / 非 2xx 静默降级,只推进本地账本。
      final current = state[sessionId];
      if (current != null) {
        apply(current.advanceSeen(seq).copyWith(sessionId: sessionId));
      }
    }
  }
}

final sessionCursorProvider =
    NotifierProvider<SessionCursorNotifier, Map<String, CursorState>>(
      SessionCursorNotifier.new,
    );

/// 未读态 = `CursorState.news - seen`。key 为 messaging session id(String),
/// 与既有按云端数字 id 计数的 sessionUnreadCountProvider 互补。
final sessionUnreadProvider = Provider<Map<String, int>>((ref) {
  final cursors = ref.watch(sessionCursorProvider);
  return {for (final entry in cursors.entries) entry.key: entry.value.unread};
});

/// 手动刷新或重连 host 时自增,通知处于失败占位的 [SyncedImage] 立即重试。
final syncedImageRetryEpochProvider = StateProvider<int>((ref) => 0);

/// 伙伴名册:随 endpoint 变化重取一次,只用于任务板的名字 / 头像展示。
/// 失败或空名册由 UI 回退到「伙伴」,不参与 `bot.board.updated` 刷新链路。
final botRosterProvider = FutureProvider<BotRoster>((ref) async {
  final api = ref.watch(apiClientProvider);
  if (api == null) return BotRoster.empty;
  return api.getBotRoster();
});

/// bot id → 桌面同步的头像图引用。
///
/// 优先收集名册(`botRosterProvider`)中各伙伴自带的 `avatar_image`,确保无
/// 在线会话时任务板及所有 `BotAvatar` 场景也能展示真实头像;再用在线会话
/// (`sessionsProvider`)里的 `avatar_image` 补充/覆盖(含旧 host 仅带
/// `avatar_id` 时的 gallery id 回退),名册失败也不影响在线会话索引。
final botAvatarImagesProvider = Provider<Map<String, SessionImageRef>>((ref) {
  final roster = ref.watch(botRosterProvider).valueOrNull;
  final sessions =
      ref.watch(sessionsProvider).valueOrNull ?? const <SessionDto>[];
  final images = <String, SessionImageRef>{};
  final galleryIds = <String, List<String>>{};
  for (final bot in roster?.bots ?? const <BotRosterEntry>[]) {
    if (bot.id.isEmpty) continue;
    if (bot.avatarImage != null) {
      images[bot.id] = bot.avatarImage!;
    }
    if (bot.avatar.isNotEmpty) {
      galleryIds.putIfAbsent(bot.avatar, () => <String>[]).add(bot.id);
    }
  }
  final mainMatchedBots = <String>{};
  final sessionMatchedBots = <String>{};
  for (final session in sessions) {
    final image = session.avatarImage;
    if (image == null) continue;
    final botId = session.botId?.trim() ?? '';
    if (botId.isNotEmpty) {
      if (session.botKind == 'main' && mainMatchedBots.add(botId)) {
        sessionMatchedBots.add(botId);
        images[botId] = image;
      } else if (sessionMatchedBots.add(botId)) {
        images[botId] = image;
      }
    }
    final matchedBots = galleryIds[session.avatarId?.trim() ?? ''];
    if (matchedBots != null) {
      for (final id in matchedBots) {
        images.putIfAbsent(id, () => image);
      }
    }
  }
  return images;
});

/// 伙伴任务板:首屏读 watches 视图(含 tasks + revision),之后只靠
/// `bot.board.updated` 的 revision 触发去抖增量刷新,不引入毫秒时间戳轮询。
final botTasksProvider = AsyncNotifierProvider<BotTasksNotifier, List<BotTask>>(
  BotTasksNotifier.new,
);

/// 首页「待办」入口的待我处理总数红点；与 BotTasksScreen 的待我处理视图一致。
final botTasksPendingCountProvider = Provider<int>((ref) {
  final tasks = ref.watch(botTasksProvider).valueOrNull ?? const <BotTask>[];
  return tasks.where((task) => task.status == BotTaskStatus.needsUser).length;
});

class BotTasksNotifier extends AsyncNotifier<List<BotTask>> {
  static const _debounce = Duration(milliseconds: 120);

  Timer? _debounceTimer;
  int _generation = 0;
  int _revision = 0;

  @override
  Future<List<BotTask>> build() async {
    final api = ref.watch(apiClientProvider);
    final generation = ++_generation;
    ref.onDispose(() {
      _debounceTimer?.cancel();
      _debounceTimer = null;
      ++_generation;
    });
    ref.listen<AsyncValue<Envelope>>(eventStreamProvider, (_, event) {
      event.whenData((env) {
        if (env.type == connectionHelloEvent) {
          ref.read(syncedImageRetryEpochProvider.notifier).state++;
          return;
        }
        if (env.type != botBoardUpdatedEvent) return;
        final revision = env.payload['revision'];
        if (revision is num && revision.toInt() <= _revision) return;
        _scheduleRefresh();
      });
    });
    if (api == null) return const <BotTask>[];
    final board = await api.getBotBoard();
    if (generation == _generation) _observe(board);
    return board.tasks;
  }

  void _observe(BotBoard board) {
    if (board.revision > _revision) _revision = board.revision;
  }

  /// `hub.ext.watches.changed` 会在一次审批里连发多帧,沿用 live flush 的
  /// 短去抖风格,只做一次 REST 对账。
  void _scheduleRefresh() {
    _debounceTimer?.cancel();
    _debounceTimer = Timer(_debounce, () {
      _debounceTimer = null;
      unawaited(refresh());
    });
  }

  Future<void> refresh() async {
    final api = ref.read(apiClientProvider);
    if (api == null) {
      state = const AsyncData(<BotTask>[]);
      return;
    }
    final generation = ++_generation;
    final previous = state.valueOrNull;
    try {
      final board = await api.getBotBoard();
      if (generation != _generation) return;
      _observe(board);
      state = AsyncData(board.tasks);
    } catch (e, st) {
      if (generation == _generation && previous == null) {
        state = AsyncError(e, st);
      }
    }
  }

  /// 一键批准 / 拒绝;服务端 `Change::{Approve,Reject}` 返回更新后的 task,
  /// 先乐观合并,再由 board 事件(revision 去重)做权威对账。
  Future<void> review(String id, {required bool approve, String? note}) async {
    final api = ref.read(apiClientProvider);
    if (api == null) throw StateError('Desktop connection unavailable');
    final task = await api.changeBotTask(id, approve: approve, note: note);
    _replaceTask(id, task);
    unawaited(refresh());
  }

  Future<void> reviewProposal(String id, String action) async {
    final api = ref.read(apiClientProvider);
    if (api == null) throw StateError('Desktop connection unavailable');
    final task = await api.reviewBotProposal(id, action);
    _replaceTask(id, task);
    unawaited(refresh());
  }

  /// Update a generic task's status or reason.
  Future<void> updateStatus(
    String id,
    String status, {
    String? reason,
    String? note,
  }) async {
    final api = ref.read(apiClientProvider);
    if (api == null) throw StateError('Desktop connection unavailable');
    final trimmedReason = reason?.trim();
    final task = await api.updateBotTask(
      id,
      status: status,
      note: note,
      reason: trimmedReason == null || trimmedReason.isEmpty
          ? null
          : trimmedReason,
    );
    _replaceTask(id, task);
    unawaited(refresh());
  }

  /// Remove a task from the board.
  Future<void> deleteTask(String id) async {
    final api = ref.read(apiClientProvider);
    if (api == null) throw StateError('Desktop connection unavailable');
    await api.deleteBotTask(id);
    final current = state.valueOrNull;
    if (current != null) {
      state = AsyncData(
        current.where((item) => item.id != id).toList(growable: false),
      );
    }
    unawaited(refresh());
  }

  void _replaceTask(String id, BotTask? task) {
    final current = state.valueOrNull;
    if (task == null || current == null) return;
    state = AsyncData(
      current
          .map((item) => item.id == id ? task : item)
          .toList(growable: false),
    );
  }
}

/// Unsubmitted composer text, isolated per session for the current app process.
///
/// Navigating away from a detail route must not discard work. Drafts are
/// cleared only after the text has entered the outbound queue, when its
/// session exits, or when the active endpoint changes.
class SessionDraftNotifier extends Notifier<Map<int, String>> {
  @override
  Map<int, String> build() {
    ref.listen(endpointProvider, (_, _) => state = const {});
    ref.listen<AsyncValue<Envelope>>(eventStreamProvider, (_, event) {
      event.whenData((envelope) {
        if (envelope.type == 'session.exited') clear(envelope.sessionId);
      });
    });
    return const {};
  }

  void save(int sessionId, String text) {
    if ((state[sessionId] ?? '') == text) return;
    if (text.isEmpty) {
      clear(sessionId);
      return;
    }
    state = Map.unmodifiable({...state, sessionId: text});
  }

  void clear(int sessionId) {
    if (!state.containsKey(sessionId)) return;
    state = Map<int, String>.unmodifiable(
      Map<int, String>.from(state)..remove(sessionId),
    );
  }
}

final sessionDraftProvider =
    NotifierProvider<SessionDraftNotifier, Map<int, String>>(
      SessionDraftNotifier.new,
    );

/// session 列表 — 启动时拉一次 /sessions,WS 事件来了增量更新。
final sessionsProvider =
    AsyncNotifierProvider<SessionsNotifier, List<SessionDto>>(
      SessionsNotifier.new,
    );

// Protocol payloads contain nested maps/lists. Compare values, not JSON
// allocation identity, so retransmitted snapshots do not dirty subscribers.
bool protocolValuesEqual(Object? a, Object? b) {
  if (identical(a, b)) return true;
  if (a is Map && b is Map) {
    return a.length == b.length &&
        a.keys.every(
          (key) => b.containsKey(key) && protocolValuesEqual(a[key], b[key]),
        );
  }
  if (a is List && b is List) {
    if (a.length != b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (!protocolValuesEqual(a[i], b[i])) return false;
    }
    return true;
  }
  return a == b;
}

Object _subagentFields(SubagentDto s) => (
  s.id,
  s.title,
  s.status,
  s.kind,
  s.model,
  s.startedAt,
  s.updatedAt,
  s.prompt,
  s.output,
  s.childSessionId,
);

Object _sessionFields(SessionDto s) => (
  s.id,
  s.backendKey,
  s.title,
  s.model,
  s.reasoningEffort,
  s.status,
  s.cwd,
  s.sessionUuid,
  s.runtimeBackendKey,
  s.permissionMode,
  s.steeringAvailable,
  s.busySendMode,
  Object.hashAll(
    s.queuedInputs.map(
      (item) =>
          Object.hash(item.id, item.text, item.hasAttachments, item.createdAt),
    ),
  ),
  s.queueStalled,
  s.botId,
  s.botName,
  s.botTagline,
  s.botKind,
  s.avatarId,
  s.banner,
  s.avatarImage,
  s.backgroundImage,
  s.bannerImage,
  s.parentSessionId,
  s.childKind,
  s.childArchived,
  s.childStartedAt,
  s.childLastActiveAt,
  s.childRecentFloor,
  s.recentTurnFloor,
);

bool sameSessionPresentation(SessionDto a, SessionDto b) =>
    identical(a, b) ||
    (_sessionFields(a) == _sessionFields(b) &&
        protocolValuesEqual(a.permissionModes, b.permissionModes) &&
        protocolValuesEqual(a.attention, b.attention) &&
        protocolValuesEqual(
          a.subagents.map(_subagentFields).toList(),
          b.subagents.map(_subagentFields).toList(),
        ));

bool sameSessionSnapshot(SessionDto a, SessionDto b) =>
    sameSessionPresentation(a, b) &&
    (
          a.tokens.input,
          a.tokens.output,
          a.tokens.cached,
          a.tokens.total,
          a.contextPct,
          a.costUsd,
        ) ==
        (
          b.tokens.input,
          b.tokens.output,
          b.tokens.cached,
          b.tokens.total,
          b.contextPct,
          b.costUsd,
        );

List<SessionDto> _retainUnchangedSessions(
  List<SessionDto> previous,
  List<SessionDto> next,
) {
  if (identical(previous, next)) return previous;
  if (previous.length == next.length) {
    var allSameInOrder = true;
    for (var i = 0; i < previous.length; i++) {
      if (!sameSessionSnapshot(previous[i], next[i])) {
        allSameInOrder = false;
        break;
      }
    }
    if (allSameInOrder) return previous;
  }
  final byId = {for (final s in previous) s.id: s};
  var changed = previous.length != next.length;
  final stable = List<SessionDto>.generate(next.length, (i) {
    final incoming = next[i];
    final old = byId[incoming.id];
    final resolved =
        (old != null && sameSessionSnapshot(old, incoming)) ? old : incoming;
    if (!changed && !identical(previous[i], resolved)) {
      changed = true;
    }
    return resolved;
  }, growable: false);
  return changed ? stable : previous;
}

List<SessionDto> _parseRawSessionSnapshotList(List<dynamic> rawList) {
  final rows = <SessionDto>[];
  for (final raw in rawList) {
    if (raw is! Map) continue;
    try {
      rows.add(SessionDto.fromJson(Map<String, dynamic>.from(raw)));
    } catch (_) {}
  }
  return rows;
}

/// A value-based selection of the current chat and its direct children.
class ChatSessionSelection {
  final List<SessionDto> sessions;
  ChatSessionSelection(List<SessionDto> all, [int? id])
    : sessions = [
        for (final s in all)
          if (id == null || s.id == id || s.parentSessionId == id) s,
      ];

  @override
  bool operator ==(Object other) =>
      other is ChatSessionSelection &&
      sessions.length == other.sessions.length &&
      sessions.asMap().entries.every(
        (e) => sameSessionPresentation(e.value, other.sessions[e.key]),
      );

  @override
  int get hashCode => Object.hashAll(sessions.map((s) => s.id));
}

/// Merge one authoritative full session snapshot without duplicating rows.
/// `session.created` and `session.updated` intentionally share this reducer.
///
/// Rows are keyed by cloud id. A row with the same native conversation id
/// (`session_uuid`) under another cloud id is the same conversation
/// republished by the desktop, so it is replaced rather than duplicated.
List<SessionDto> mergeSessionSnapshot(
  List<SessionDto> current,
  SessionDto incoming,
) {
  final uuid = incoming.sessionUuid;
  bool same(SessionDto session) =>
      session.id == incoming.id ||
      (uuid != null &&
          uuid.isNotEmpty &&
          session.sessionUuid == uuid &&
          session.backendKey == incoming.backendKey);
  if (incoming.status == 'exited') {
    if (!current.any((session) => session.id == incoming.id)) return current;
    return current
        .where((session) => session.id != incoming.id)
        .toList(growable: false);
  }
  final matching = current.where(same).toList(growable: false);
  if (matching.length == 1 && sameSessionSnapshot(matching.single, incoming)) {
    return current;
  }
  var replaced = false;
  final merged = <SessionDto>[];
  for (final session in current) {
    if (!same(session)) {
      merged.add(session);
    } else if (!replaced) {
      replaced = true;
      merged.add(incoming);
    }
  }
  if (!replaced) merged.add(incoming);
  return List<SessionDto>.unmodifiable(merged);
}

class SessionsNotifier extends AsyncNotifier<List<SessionDto>> {
  /// Minimum interval between `connection.hello`-triggered full `/sessions`
  /// refreshes so reconnect storms do not flood the UI with redundant fetches.
  static Duration helloRefreshMinInterval = const Duration(seconds: 5);

  int _refreshGeneration = 0;
  DateTime? _lastHelloRefreshAt;
  Future<void>? _inFlightBackgroundRefresh;

  /// Highest kode.json/v1 seq accounted for (hello cursor, snapshot or a
  /// delivered event). Heartbeats only reconcile when the producer outruns it.
  int? _streamWatermark;
  int? _reconciledAtSeq;

  void _observeSeq(int? seq) {
    if (seq == null) return;
    if (_streamWatermark == null || seq > _streamWatermark!) {
      _streamWatermark = seq;
    }
  }

  void _publish(List<SessionDto> next) {
    if (!identical(state.valueOrNull, next)) state = AsyncData(next);
  }

  void _patchSession(int id, SessionDto Function(SessionDto) patch) {
    final previous = state.valueOrNull;
    if (previous == null) return;
    final index = previous.indexWhere((session) => session.id == id);
    if (index < 0) return;
    final old = previous[index];
    final next = patch(old);
    if (next.status == 'exited') {
      _publish([...previous]..removeAt(index));
    } else if (!sameSessionSnapshot(old, next)) {
      _publish([...previous]..[index] = next);
    }
  }

  @override
  Future<List<SessionDto>> build() async {
    final api = ref.watch(apiClientProvider);
    // A refresh from the previous desktop can finish after switching devices.
    // Invalidate it on every rebuild/disposal, including switching to no device.
    _refreshGeneration++;
    _lastHelloRefreshAt = null;
    _inFlightBackgroundRefresh = null;
    ref.onDispose(() {
      _refreshGeneration++;
      _inFlightBackgroundRefresh = null;
    });
    if (api == null) return const [];

    // WS 事件来了时增量更新本地缓存
    final wsSub = ref.listen<AsyncValue<Envelope>>(eventStreamProvider, (
      _,
      ev,
    ) {
      ev.whenData((env) async {
        if (env.type != 'connection.hello' &&
            env.type != 'stream.missed' &&
            env.type != 'stream.heartbeat') {
          _observeSeq(env.seq);
        }
        switch (env.type) {
          case 'session.created':
          case 'session.updated':
            try {
              // The envelope carries the cloud id; an older relay may leave a
              // desktop-local id in the payload, which would add a ghost row.
              final s = SessionDto.fromJson({
                ...env.payload,
                'id': env.sessionId,
              });
              _publish(mergeSessionSnapshot(state.value ?? const [], s));
            } catch (_) {}
            break;
          case 'connection.hello':
            // The WS stream is incremental and can miss metadata while iOS is
            // suspended. Every fresh/reconnected socket revalidates the full
            // authoritative list while keeping stale content visible, subject
            // to a minimum throttle window so rapid reconnects coalesce.
            final cursor =
                env.payload['event_cursor'] ?? env.payload['event_seq'];
            _streamWatermark = cursor is num ? cursor.toInt() : null;
            _reconciledAtSeq = null;
            ref.read(syncedImageRetryEpochProvider.notifier).state++;
            final now = DateTime.now();
            final lastHello = _lastHelloRefreshAt;
            if (lastHello != null &&
                state.hasValue &&
                now.difference(lastHello) < helloRefreshMinInterval) {
              break;
            }
            await refresh(showLoading: false, fromHello: true);
            break;
          case 'stream.missed':
            // bus lag: the producer already raised its snapshot floor, so any
            // queued old frame gets filtered by WSClient. Apply the attached
            // session snapshot (or refetch when an older host sends none).
            final missed = MissedPayload.fromJson(env.payload);
            _observeSeq(missed.snapshotSeq > 0 ? missed.snapshotSeq : env.seq);
            final sessions = missed.snapshotSessions;
            if (sessions != null) {
              final rows = sessions.length > 64
                  ? await compute(_parseRawSessionSnapshotList, sessions)
                  : _parseRawSessionSnapshotList(sessions);
              _publish(
                _retainUnchangedSessions(
                  state.valueOrNull ?? const <SessionDto>[],
                  rows,
                ),
              );
            } else {
              await refresh(showLoading: false);
            }
            break;
          case 'stream.heartbeat':
            // Every 15s heartbeat is NOT a full refresh. Only a silent gap
            // (producer seq ahead of every seq we actually saw) triggers one
            // reconciliation, once per watermark.
            final heartbeat = HeartbeatPayload.fromJson(env.payload);
            final seq = heartbeat.seq ?? env.seq;
            if (seq != null &&
                seq > (_streamWatermark ?? 0) &&
                seq != _reconciledAtSeq) {
              _reconciledAtSeq = seq;
              _observeSeq(seq);
              await refresh(showLoading: false);
            }
            break;
          case 'session.exited':
            removeLocal(env.sessionId);
            break;
          case 'session.status':
            final status = env.payload['status'] as String?;
            if (status == null) break;
            _patchSession(
              env.sessionId,
              (session) => session.status == status
                  ? session
                  : session.copyWith(status: status),
            );
            break;
          case 'meta':
            final p = env.payload;
            _patchSession(
              env.sessionId,
              (s) => s.copyWith(
                title: (p['title'] as String?) ?? s.title,
                model: (p['model'] as String?) ?? s.model,
                reasoningEffort: p['reasoning_effort'] as String?,
                clearReasoningEffort:
                    p.containsKey('reasoning_effort') &&
                    p['reasoning_effort'] == null,
                tokens: TokensDto(
                  input: (p['input_tokens'] as num?)?.toInt() ?? s.tokens.input,
                  output:
                      (p['output_tokens'] as num?)?.toInt() ?? s.tokens.output,
                  cached:
                      (p['cached_tokens'] as num?)?.toInt() ?? s.tokens.cached,
                  total: (p['tokens'] as num?)?.toInt() ?? s.tokens.total,
                ),
                contextPct: (p['context_pct'] as num?)?.toDouble(),
                costUsd: (p['cost_usd'] as num?)?.toDouble(),
              ),
            );
            break;
        }
      });
    });
    ref.onDispose(wsSub.close);

    return await api.listSessions();
  }

  Future<void> refresh({
    bool showLoading = true,
    bool fromHello = false,
  }) async {
    final api = ref.read(apiClientProvider);
    if (api == null) {
      state = const AsyncData([]);
      return;
    }
    if (!showLoading && _inFlightBackgroundRefresh != null) {
      return _inFlightBackgroundRefresh!;
    }
    final generation = ++_refreshGeneration;
    final previous = state.valueOrNull;
    if (showLoading || previous == null) state = const AsyncLoading();
    Future<void> run() async {
      try {
        final sessions = await api.listSessions();
        if (generation == _refreshGeneration) {
          if (fromHello) {
            _lastHelloRefreshAt = DateTime.now();
          }
          final stable = previous == null
              ? sessions
              : _retainUnchangedSessions(previous, sessions);
          if (showLoading || !identical(state.valueOrNull, stable)) {
            state = AsyncData(stable);
          }
        }
      } catch (e, st) {
        if (generation != _refreshGeneration) return;
        if (showLoading || previous == null) {
          state = AsyncError(e, st);
        }
      }
    }

    if (!showLoading) {
      final pending = run();
      _inFlightBackgroundRefresh = pending;
      try {
        await pending;
      } finally {
        if (identical(_inFlightBackgroundRefresh, pending)) {
          _inFlightBackgroundRefresh = null;
        }
      }
      return;
    }
    await run();
  }

  void confirmModel(int id, String model, String? effort) {
    _patchSession(
      id,
      (session) => session.copyWith(
        model: model,
        reasoningEffort: effort,
        clearReasoningEffort: effort == null,
      ),
    );
  }

  void removeLocal(int id) {
    final current = state.valueOrNull;
    if (current == null || current.every((session) => session.id != id)) {
      return;
    }
    state = AsyncData(
      current.where((session) => session.id != id).toList(growable: false),
    );
  }

  void restore(SessionDto session) {
    final current = state.valueOrNull ?? const <SessionDto>[];
    if (current.any((item) => item.id == session.id)) return;
    state = AsyncData([...current, session]);
  }

  Future<void> rename(int id, String title) async {
    final api = ref.read(apiClientProvider);
    if (api == null) throw StateError('Desktop connection unavailable');
    final normalized = title.trim();
    if (normalized.isEmpty) throw ArgumentError.value(title, 'title');
    await api.renameSession(id, normalized);
    final current = state.valueOrNull;
    if (current == null) return;
    state = AsyncData(
      current
          .map(
            (session) => session.id == id
                ? session.copyWith(title: normalized)
                : session,
          )
          .toList(growable: false),
    );
  }

  /// Ask the desktop to stop [id]. A 204 or `executed` receipt is final. A
  /// 202 waits for `session.exited` or the matching command receipt.
  Future<void> delete(int id) async {
    final api = ref.read(apiClientProvider);
    if (api == null) {
      throw StateError('Desktop connection unavailable');
    }
    final events = ref.read(wsClientProvider)?.events;
    final done = Completer<void>();
    String? commandId;
    final pending = <Envelope>[];

    void consider(Envelope envelope) {
      if (done.isCompleted || envelope.sessionId != id) return;
      if (envelope.type == 'session.exited') {
        done.complete();
        return;
      }
      if (envelope.type != 'command.status') return;
      if (commandId != null && envelope.payload['command_id'] != commandId) {
        return;
      }
      final status = envelope.payload['status'];
      if (status == 'executed') {
        done.complete();
      } else if (status == 'failed' || status == 'expired') {
        done.completeError(
          ApiException(
            409,
            'delete_failed',
            envelope.payload['error'] as String? ??
                'Could not delete this session.',
          ),
        );
      }
    }

    final subscription = events?.listen((envelope) {
      if (commandId == null && envelope.type == 'command.status') {
        pending.add(envelope);
        return;
      }
      consider(envelope);
    });
    try {
      final receipt = await api.deleteSession(id);
      commandId = receipt.commandId;
      for (final envelope in pending) {
        consider(envelope);
      }
      final confirmed = receipt.isConfirmed || receipt.commandId == null;
      if (!confirmed) {
        if (subscription == null) {
          throw ApiException(
            409,
            'delete_unconfirmed',
            'Desktop did not confirm deletion.',
          );
        }
        await done.future.timeout(const Duration(seconds: 20));
      }
      removeLocal(id);
      ref.read(sessionDraftProvider.notifier).clear(id);
    } on ApiException catch (error) {
      if (error.status == 404) {
        removeLocal(id);
        ref.read(sessionDraftProvider.notifier).clear(id);
        return;
      }
      rethrow;
    } on TimeoutException {
      throw ApiException(
        408,
        'delete_unconfirmed',
        'The desktop did not confirm deletion.',
      );
    } finally {
      await subscription?.cancel();
    }
  }
}

enum SessionMessageQueueStatus { submitting, queued, sent, processed, failed }

/// Mirrors `kode-bridge::semantic::fnv_hash` so an optimistic mobile message
/// owns the same semantic id as the later CLI transcript event.
String sessionSemanticMessageId(int sessionId, String text) {
  var hash = 0x811c9dc5;
  for (final byte in utf8.encode(text.trim())) {
    hash = ((hash ^ byte) * 0x01000193) & 0xffffffff;
  }
  return '$sessionId-$hash';
}

/// One outbound composer submission and its cloud command acknowledgement.
class QueuedSessionMessage {
  final String id;
  final String semanticMessageId;
  final String text;

  /// Explicit `queue`/`steer` override; null follows the desktop busy-send policy.
  final String? mode;
  final DateTime queuedAt;
  final SessionMessageQueueStatus status;
  final String? commandId;
  final String? serverItemId;
  final String? error;

  const QueuedSessionMessage({
    required this.id,
    required this.semanticMessageId,
    required this.text,
    this.mode,
    required this.queuedAt,
    this.status = SessionMessageQueueStatus.submitting,
    this.commandId,
    this.serverItemId,
    this.error,
  });

  QueuedSessionMessage copyWith({
    SessionMessageQueueStatus? status,
    String? commandId,
    String? serverItemId,
    String? error,
    bool clearCommandId = false,
    bool clearError = false,
  }) => QueuedSessionMessage(
    id: id,
    semanticMessageId: semanticMessageId,
    text: text,
    mode: mode,
    queuedAt: queuedAt,
    status: status ?? this.status,
    commandId: clearCommandId ? null : commandId ?? this.commandId,
    serverItemId: serverItemId ?? this.serverItemId,
    error: clearError ? null : error ?? this.error,
  );
}

/// Tracks the actual server/desktop command lifecycle for mobile messages.
///
/// `POST /input` always happens immediately, even while the session is busy.
/// A 202 response means the cloud server queued/dispatched the command; only
/// `command.status=executed` confirms that the desktop wrote it to the PTY.
class SessionMessageQueueNotifier
    extends Notifier<Map<int, List<QueuedSessionMessage>>> {
  final Map<
    String,
    ({String status, String? error, String? delivery, String? itemId})
  >
  _earlyStatuses = {};
  int _sequence = 0;

  @override
  Map<int, List<QueuedSessionMessage>> build() {
    ref.listen(endpointProvider, (_, _) {
      _earlyStatuses.clear();
      state = const {};
    });
    ref.listen<AsyncValue<Envelope>>(eventStreamProvider, (_, event) {
      event.whenData((envelope) {
        if (envelope.type == 'message' && envelope.payload['role'] == 'user') {
          final semanticId = envelope.payload['id'] as String?;
          final text = envelope.payload['text'] as String?;
          if (semanticId != null || text != null) {
            markProcessed(
              envelope.sessionId,
              semanticMessageId: semanticId,
              text: text,
            );
          }
          return;
        }
        if (envelope.type != 'command.status') return;
        final commandId = envelope.payload['command_id'] as String?;
        final status = envelope.payload['status'] as String?;
        if (commandId == null || status == null) return;
        final error = envelope.payload['error'] as String?;
        final delivery = envelope.payload['delivery'] as String?;
        final itemId = envelope.payload['item_id'] as String?;
        if (!_applyCommandStatus(
          envelope.sessionId,
          commandId,
          status,
          error,
          delivery,
          itemId,
        )) {
          // The WebSocket can outrun the HTTP 202 response that reveals the
          // command id. Keep the newest receipt and reconcile after POST.
          _earlyStatuses[commandId] = (
            status: status,
            error: error,
            delivery: delivery,
            itemId: itemId,
          );
        }
      });
    });
    return const {};
  }

  QueuedSessionMessage? enqueue({
    required int sessionId,
    required String text,
    String? mode,
  }) {
    assert(mode == null || mode == 'queue' || mode == 'steer');
    final normalized = text.trim();
    if (normalized.isEmpty) return null;
    final entry = QueuedSessionMessage(
      id: '${DateTime.now().microsecondsSinceEpoch}-${_sequence++}',
      semanticMessageId: sessionSemanticMessageId(sessionId, normalized),
      text: normalized,
      mode: mode,
      queuedAt: DateTime.now(),
    );
    _replace(sessionId, [...(state[sessionId] ?? const []), entry]);
    unawaited(_submit(sessionId, entry.id));
    return entry;
  }

  void remove(int sessionId, String messageId) {
    final messages = state[sessionId] ?? const [];
    final target = messages.where((item) => item.id == messageId).firstOrNull;
    if (target?.status == SessionMessageQueueStatus.submitting) return;
    _replace(
      sessionId,
      messages.where((item) => item.id != messageId).toList(growable: false),
    );
  }

  void retry(int sessionId, String messageId) {
    final messages = state[sessionId] ?? const [];
    _replace(
      sessionId,
      messages
          .map(
            (item) => item.id == messageId
                ? item.copyWith(
                    status: SessionMessageQueueStatus.submitting,
                    clearCommandId: true,
                    clearError: true,
                  )
                : item,
          )
          .toList(growable: false),
    );
    unawaited(_submit(sessionId, messageId));
  }

  Future<void> _submit(int sessionId, String messageId) async {
    final messages = state[sessionId] ?? const [];
    final message = messages.where((item) => item.id == messageId).firstOrNull;
    if (message == null) return;
    try {
      final api = ref.read(apiClientProvider);
      if (api == null) throw StateError('Desktop connection unavailable');
      var payload = message.text
          .replaceAll('\r\n', '\n')
          .replaceAll('\r', '\n');
      if (!payload.endsWith('\n')) payload = '$payload\n';
      final receipt = await api.sendInputText(
        sessionId,
        payload,
        mode: message.mode,
      );
      if (message.mode == 'steer' && receipt.delivery == 'queued') {
        _reportSteerFallback(sessionId);
      }
      final nextStatus = receipt.delivery == 'queued'
          ? SessionMessageQueueStatus.queued
          : receipt.isConfirmed
          ? SessionMessageQueueStatus.sent
          : SessionMessageQueueStatus.queued;
      _update(
        sessionId,
        messageId,
        (item) => item.status == SessionMessageQueueStatus.processed
            ? item
            : item.copyWith(
                status: nextStatus,
                commandId: receipt.commandId,
                serverItemId: receipt.itemId,
                clearError: true,
              ),
      );
      if (receipt.commandId case final commandId?) {
        final early = _earlyStatuses.remove(commandId);
        if (early != null) {
          _applyCommandStatus(
            sessionId,
            commandId,
            early.status,
            early.error,
            early.delivery,
            early.itemId,
          );
        }
      }
    } catch (error) {
      _update(
        sessionId,
        messageId,
        (item) => item.status == SessionMessageQueueStatus.processed
            ? item
            : item.copyWith(
                status: SessionMessageQueueStatus.failed,
                error: error.toString(),
              ),
      );
    }
  }

  bool _applyCommandStatus(
    int sessionId,
    String commandId,
    String status,
    String? error,
    String? delivery,
    String? itemId,
  ) {
    final messages = state[sessionId] ?? const [];
    final message = messages
        .where((item) => item.commandId == commandId)
        .firstOrNull;
    if (message == null) return false;
    if (message.status == SessionMessageQueueStatus.processed) return true;
    switch (status) {
      case 'dispatched':
      case 'accepted':
        _update(
          sessionId,
          message.id,
          (item) => item.copyWith(
            status: SessionMessageQueueStatus.queued,
            clearError: true,
          ),
        );
        break;
      case 'executed':
        if (message.mode == 'steer' && delivery == 'queued') {
          _reportSteerFallback(sessionId);
        }
        _update(
          sessionId,
          message.id,
          (item) => item.copyWith(
            status: delivery == 'queued'
                ? SessionMessageQueueStatus.queued
                : SessionMessageQueueStatus.sent,
            serverItemId: itemId,
            clearError: true,
          ),
        );
        break;
      case 'failed':
      case 'expired':
        _update(
          sessionId,
          message.id,
          (item) => item.copyWith(
            status: SessionMessageQueueStatus.failed,
            error: error ?? 'Desktop did not accept the message',
          ),
        );
        break;
    }
    return true;
  }

  void _reportSteerFallback(int sessionId) {
    ref.read(steerFallbackProvider(sessionId).notifier).state++;
  }

  ApiClient _desktop() {
    return ref.read(apiClientProvider) ??
        (throw StateError('Desktop connection unavailable'));
  }

  Future<void> edit(int sessionId, String itemId, String text) =>
      _desktop().editQueuedMessage(sessionId, itemId, text);

  Future<void> steer(int sessionId, String itemId) =>
      _desktop().steerQueuedMessage(sessionId, itemId);

  Future<void> removePending(int sessionId, String itemId) =>
      _desktop().removeQueuedMessage(sessionId, itemId);

  void markProcessed(int sessionId, {String? semanticMessageId, String? text}) {
    final messages = state[sessionId] ?? const [];
    final normalizedText = text?.trim();
    final message = messages.where((item) {
      if (item.status == SessionMessageQueueStatus.processed) return false;
      if (semanticMessageId != null &&
          item.semanticMessageId == semanticMessageId) {
        return true;
      }
      return normalizedText != null && item.text.trim() == normalizedText;
    }).firstOrNull;
    if (message == null) return;
    _update(
      sessionId,
      message.id,
      (item) => item.copyWith(
        status: SessionMessageQueueStatus.processed,
        clearError: true,
      ),
    );
  }

  void _update(
    int sessionId,
    String messageId,
    QueuedSessionMessage Function(QueuedSessionMessage) update,
  ) {
    final messages = state[sessionId] ?? const [];
    _replace(
      sessionId,
      messages
          .map((item) => item.id == messageId ? update(item) : item)
          .toList(growable: false),
    );
  }

  void _replace(int sessionId, List<QueuedSessionMessage> messages) {
    var processedToDrop = messages.length - 100;
    final retained = processedToDrop > 0
        ? messages
              .where((message) {
                if (processedToDrop > 0 &&
                    message.status == SessionMessageQueueStatus.processed) {
                  processedToDrop--;
                  return false;
                }
                return true;
              })
              .toList(growable: false)
        : messages;
    final next = Map<int, List<QueuedSessionMessage>>.from(state);
    if (retained.isEmpty) {
      next.remove(sessionId);
    } else {
      next[sessionId] = List.unmodifiable(retained);
    }
    state = Map.unmodifiable(next);
  }
}

final sessionMessageQueueProvider =
    NotifierProvider<
      SessionMessageQueueNotifier,
      Map<int, List<QueuedSessionMessage>>
    >(SessionMessageQueueNotifier.new);

final busySendPreferenceProvider =
    AsyncNotifierProvider<BusySendPreference, String?>(BusySendPreference.new);

/// The phone's default Send action while the Agent runs. `null` follows the
/// desktop's `busy_send_mode`, which stays authoritative on every submission.
class BusySendPreference extends AsyncNotifier<String?> {
  static const _key = 'busy_send_mode';

  /// Set once this phone has dropped the busy-send choice that a build before
  /// #332 stored, so that a choice made since is kept.
  static const _legacyChoiceDroppedKey = 'busy_send_mode_legacy_choice_dropped';

  @override
  Future<String?> build() async {
    final preferences = await SharedPreferences.getInstance();
    await _dropLegacyChoice(preferences);
    final raw = preferences.getString(_key);
    return raw == 'steer' || raw == 'queue' ? raw : null;
  }

  /// Builds before #332 offered only queue and insert now, and stored the one
  /// the person picked. #332 made a stored value an override of the desktop's
  /// own setting, so such a pick would keep the phone from following the
  /// desktop for good. The first launch of a build that knows the third choice
  /// drops it. A choice made after that is kept.
  ///
  /// The marker is written whether or not a value was stored: a phone that
  /// made its first choice before the marker existed would lose it next time.
  static Future<void> _dropLegacyChoice(SharedPreferences preferences) async {
    if (preferences.getBool(_legacyChoiceDroppedKey) ?? false) return;
    await preferences.remove(_key);
    await preferences.setBool(_legacyChoiceDroppedKey, true);
  }

  Future<void> setMode(String? mode) async {
    state = AsyncData(mode);
    final preferences = await SharedPreferences.getInstance();
    if (mode == null) {
      await preferences.remove(_key);
    } else {
      await preferences.setString(_key, mode);
    }
  }
}

final steerFallbackProvider = StateProvider.autoDispose.family<int, int>(
  (ref, id) => 0,
);
