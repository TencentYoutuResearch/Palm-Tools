/// REST + WS 客户端 —— 严格按 PROTOCOL.md v1 实现。
///
/// 设计:
/// - 一个 Endpoint 对应一个 ApiClient + 一个 WSClient(独立 channel,客户端
///   可同时连多个 server,虽然 v0.1 UI 只暴露一个)
/// - REST 错误 → 抛 ApiException
/// - WS 断线由调用方决定重连策略(配 Riverpod ref + 协议 §4.4 增量补全)
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:dio/dio.dart';
import 'package:flutter/foundation.dart';
import 'package:web_socket_channel/web_socket_channel.dart';
import 'package:web_socket_channel/io.dart';

import '../protocol/model_quota.dart';
import '../protocol/attachments.dart';
import '../protocol/bot_tasks.dart';
import '../protocol/bot_roster.dart';
import '../protocol/memory.dart';
import '../protocol/pa.dart';
import '../protocol/protocol.dart';
import '../protocol/session_setup.dart';
import 'gateway_session.dart';

/// Names the target desktop on account-relay requests.
const relayDeviceHeader = 'X-Kode-Device';

/// Names the target worker on self-hosted kode-sync-server requests.
const workerIdHeader = 'X-Kode-Worker-Id';

class ApiException implements Exception {
  final int status;
  final String error;
  final String detail;
  ApiException(this.status, this.error, this.detail);
  @override
  String toString() => 'ApiException($status, $error: $detail)';
}

/// What the account state does with a business `401`. A refused token used to
/// stay invisible until the next refresh, up to 55 minutes later; one observer
/// lets both REST clients ask for the same single-flight check. Diagnostics
/// carry the status and error code only, never the request's credentials.
typedef ApiAuthHandler = Future<void> Function(ApiException error);

class ApiAuthObserver {
  ApiAuthObserver._();

  static ApiAuthHandler? _handler;

  /// Registered by the account provider, and only replaced when the provider
  /// container changes. Tests can register their own handler and reset it.
  static void register(ApiAuthHandler? handler) => _handler = handler;

  static void notify(ApiException error) {
    final handler = _handler;
    if (handler != null) unawaited(handler(error));
  }
}

/// One phone pairing of the self-hosted sync server. Never carries a token.
class BindingDto {
  final String bindingId;
  final String deviceId;
  final String mobileName;
  final int createdAt;
  final bool current;

  const BindingDto({
    required this.bindingId,
    required this.deviceId,
    required this.mobileName,
    required this.createdAt,
    this.current = false,
  });

  factory BindingDto.fromJson(Map<String, dynamic> j) => BindingDto(
    bindingId: j['binding_id'] as String,
    deviceId: j['device_id'] as String? ?? '',
    mobileName: j['mobile_name'] as String? ?? 'Kode Mobile',
    createdAt: (j['created_at'] as num?)?.toInt() ?? 0,
    current: j['current'] as bool? ?? false,
  );
}

class InputDispatchReceipt {
  final String? commandId;
  final String status;

  final String? delivery;
  final String? itemId;

  const InputDispatchReceipt({
    required this.commandId,
    required this.status,
    this.delivery,
    this.itemId,
  });

  bool get isConfirmed => commandId == null || status == 'executed';
}

class ApiClient {
  final Endpoint endpoint;
  late final GatewaySession _gateway;
  late final Dio _dio;

  ApiClient(this.endpoint) {
    _gateway = GatewaySession.forServer(endpoint.baseUrl);
    _dio = _gateway.createDio(
      BaseOptions(
        baseUrl: endpoint.baseUrl,
        headers: {
          'Authorization': 'Bearer ${endpoint.token}',
          workerIdHeader: endpoint.activeWorkerId,
          'Content-Type': 'application/json',
          if (endpoint.isRelay) relayDeviceHeader: endpoint.deviceId,
        },
        connectTimeout: const Duration(seconds: 5),
        receiveTimeout: const Duration(seconds: 15),
        // 让我们自己处理状态码,而不是 dio 默认的"非 2xx 就 throw"
        validateStatus: (_) => true,
      ),
    );
  }

  static Future<Endpoint> claimPairing(PairingInvite invite) async {
    final gateway = GatewaySession.forServer(invite.serverUrl);
    final dio = gateway.createDio(
      BaseOptions(
        baseUrl: invite.serverUrl,
        headers: const {'Content-Type': 'application/json'},
        connectTimeout: const Duration(seconds: 8),
        receiveTimeout: const Duration(seconds: 15),
        validateStatus: (_) => true,
      ),
    );
    final path =
        '/api/v1/pairings/${Uri.encodeComponent(invite.pairingId)}/claim';
    final requestBody = {'secret': invite.secret, 'mobile_name': _mobileName()};
    var response = await dio.post(path, data: requestBody);
    if (gateway.isAioForbidden(response)) {
      // AIO may rotate its session cookie on the rejected response. Refresh
      // with the safe health endpoint, then retry this one-time claim once.
      await gateway.ensureReady(refresh: true);
      response = await dio.post(path, data: requestBody);
    }
    final code = response.statusCode ?? 0;
    if (code < 200 || code >= 300) {
      final body = response.data;
      throw ApiException(
        code,
        body is Map<String, dynamic>
            ? body['error'] as String? ?? 'http_$code'
            : 'http_$code',
        body is Map<String, dynamic>
            ? body['detail'] as String? ?? 'pairing rejected'
            : _plainErrorDetail(body, empty: 'pairing rejected'),
      );
    }
    final responseBody = response.data as Map<String, dynamic>;
    // The phone keeps the address it confirmed. Whatever the reply says
    // about its own address, it cannot move the binding to another server.
    return Endpoint(
      serverUrl: invite.serverUrl,
      token: responseBody['access_token'] as String,
      deviceId: responseBody['device_id'] as String,
      deviceName: responseBody['device_name'] as String? ?? 'Kode Desktop',
      serverKind: responseBody['server_kind'] as String? ?? 'kode-sync-server',
    );
  }

  /// The server's health and the features it offers. Null when it is not a
  /// kode sync server or did not answer.
  Future<ServerHealth?> health() async {
    final resp = await _dio.get<Map<String, dynamic>>(
      '/api/v1/healthz',
      options: Options(headers: const {}),
    );
    if (resp.statusCode != 200 || resp.data?['status'] != 'ok') return null;
    return ServerHealth.fromJson(resp.data ?? const {});
  }

  Future<bool> healthz() async => await health() != null;

  /// When this binding's access stops working, or null when it never does.
  Future<int?> bindingExpiry() async {
    final resp = await _dio.get<Map<String, dynamic>>(
      '/api/v1/bindings/current',
    );
    _check(resp);
    return (resp.data?['expires_at'] as num?)?.toInt();
  }

  /// Replaces this binding's secret. The server invalidates the previous one,
  /// so the returned endpoint must replace the current one everywhere.
  Future<Endpoint> rotateToken() async {
    final resp = await _dio.post<Map<String, dynamic>>('/api/v1/auth/token');
    _check(resp);
    final token = resp.data?['access_token'] as String?;
    if (token == null || token.isEmpty) {
      throw ApiException(200, 'bad_response', 'no access token in reply');
    }
    return endpoint.copyWith(token: token);
  }

  Future<List<SessionDto>> listSessions() async {
    final resp = await _get('/api/v1/sessions');
    _check(resp);
    final list = (resp.data['sessions'] as List?) ?? const [];
    if (list.length >= 40) {
      return compute(_parseSessionDtoList, list);
    }
    return _parseSessionDtoList(list);
  }

  Future<List<WorkerDto>> listWorkers() async {
    final resp = await _get('/api/v1/workers');
    _check(resp);
    final list = (resp.data['workers'] as List?) ?? const [];
    return list
        .map((entry) => WorkerDto.fromJson(entry as Map<String, dynamic>))
        .toList(growable: false);
  }

  Future<void> revokeBinding() async {
    final resp = await _dio.delete('/api/v1/bindings/current');
    _check(resp);
  }

  /// Phones paired with the same self-hosted device. Relays and older sync
  /// servers answer 404/405; the screen offers a quiet update hint instead of
  /// pretending the list is empty.
  Future<List<BindingDto>> listBindings() async {
    final resp = await _dio.get('/api/v1/bindings');
    _check(resp);
    return (resp.data['bindings'] as List<dynamic>? ?? const [])
        .whereType<Map<String, dynamic>>()
        .map(BindingDto.fromJson)
        .toList(growable: false);
  }

  Future<void> revokeOtherBinding(String bindingId) async {
    final resp = await _dio.delete(
      '/api/v1/bindings/${Uri.encodeComponent(bindingId)}',
    );
    _check(resp);
  }

  /// Removes an offline host of the sync server. A `409` means it came back
  /// online between the list and the tap, and the screen says so inline.
  Future<void> removeWorker(String workerId) async {
    final resp = await _dio.delete(
      '/api/v1/workers/${Uri.encodeComponent(workerId)}',
    );
    _check(resp);
  }

  Future<SessionDto> getSession(int id) async {
    final resp = await _get('/api/v1/sessions/$id');
    _check(resp);
    return SessionDto.fromJson(resp.data as Map<String, dynamic>);
  }

  static String newRequestId() => _idempotencyKey();

  Future<BackendCatalogue> listBackends() async {
    final resp = await _get('/api/v1/backends');
    _check(resp);
    return BackendCatalogue.fromJson(resp.data as Map<String, dynamic>);
  }

  Future<ModelCatalogue> listModels(String backendKey) =>
      listModelsWithHint(backendKey);

  Future<ModelCatalogue> listModelsWithHint(
    String backendKey, {
    String? modelHint,
  }) async {
    final resp = await _get(
      '/api/v1/backends/${Uri.encodeComponent(backendKey)}/models',
      queryParameters: {'model_hint': ?modelHint},
      options: Options(receiveTimeout: const Duration(seconds: 60)),
    );
    _check(resp);
    return ModelCatalogue.fromJson(resp.data as Map<String, dynamic>);
  }

  Future<DirectoryListing> listDirectories({
    String? path,
    bool showHidden = false,
  }) async {
    final resp = await _get(
      '/api/v1/fs/list',
      queryParameters: {
        if (path != null && path.isNotEmpty) 'path': path,
        'show_hidden': showHidden,
      },
    );
    _check(resp);
    return DirectoryListing.fromJson(resp.data as Map<String, dynamic>);
  }

  Future<SessionDto> createSession({
    required String backendKey,
    String? cwd,
    String? model,
    String? reasoningEffort,
    String? resumeSessionUuid,
    String? permissionMode,
    String? requestId,
  }) async {
    final key = requestId ?? _idempotencyKey();
    final effort = reasoningEffort?.trim();
    var legacyRelay = false;
    Future<Response<dynamic>> send() => _dio.post(
      '/api/v1/sessions',
      options: Options(
        receiveTimeout: const Duration(seconds: 60),
        headers: {'Idempotency-Key': key},
      ),
      data: {
        'backend_key': backendKey,
        'cwd': ?cwd,
        'model': ?model,
        if (!legacyRelay && effort != null && effort.isNotEmpty)
          'reasoning_effort': effort,
        'resume_session_uuid': ?resumeSessionUuid,
        'permission_mode': ?permissionMode,
      },
    );
    var resp = await send();
    if (_gateway.isAioForbidden(resp)) {
      await _gateway.ensureReady(refresh: true);
      resp = await send();
    }
    final rejection = resp.data.toString().toLowerCase();
    if (effort != null &&
        effort.isNotEmpty &&
        (resp.statusCode == 400 || resp.statusCode == 422) &&
        rejection.contains('unknown field') &&
        rejection.contains('reasoning_effort')) {
      legacyRelay = true;
      debugPrint('[api] legacy_fallback=relay_create_reasoning_effort');
      resp = await send();
    }
    for (
      var attempt = 0;
      _isMigrationConflict(resp) && attempt < 7;
      attempt++
    ) {
      await Future<void>.delayed(const Duration(milliseconds: 300));
      resp = await send();
    }
    _check(resp);
    if (resp.statusCode == 202) {
      throw ApiException(
        202,
        'creation_unconfirmed',
        resp.data['detail'] as String? ??
            'Creation is still pending. Check again.',
      );
    }
    final session = SessionDto.fromJson(resp.data as Map<String, dynamic>);
    if (legacyRelay) {
      try {
        await setModel(
          session.id,
          model ?? session.model,
          reasoningEffort: effort,
        );
      } catch (error) {
        throw ApiException(
          409,
          'creation_effort_unconfirmed',
          'Session created, but the desktop could not confirm the reasoning effort. Check again to retry the same session. $error',
        );
      }
      return session.copyWith(reasoningEffort: effort);
    }
    return session;
  }

  /// Stop a session on the desktop. A direct bridge returns 204. The sync
  /// server returns 202 with a command receipt and later emits `session.exited`.
  Future<InputDispatchReceipt> deleteSession(int id) async {
    final resp = await _dio.delete(
      '/api/v1/sessions/$id',
      options: Options(headers: {'Idempotency-Key': _idempotencyKey()}),
    );
    _check(resp);
    final body = resp.data;
    if (body is Map) {
      return InputDispatchReceipt(
        commandId: body['command_id'] as String?,
        status: body['status'] as String? ?? 'dispatched',
      );
    }
    return const InputDispatchReceipt(commandId: null, status: 'executed');
  }

  Future<InputDispatchReceipt> renameSession(int id, String title) async {
    final resp = await _dio.patch(
      '/api/v1/sessions/$id',
      data: {'title': title},
      options: Options(headers: {'Idempotency-Key': _idempotencyKey()}),
    );
    _check(resp);
    final body = resp.data;
    if (body is Map) {
      return InputDispatchReceipt(
        commandId: body['command_id'] as String?,
        status: body['status'] as String? ?? 'dispatched',
      );
    }
    return const InputDispatchReceipt(commandId: null, status: 'executed');
  }

  /// Submit one text message. [mode] optionally overrides the desktop's
  /// busy-send policy (`queue` or `steer`); when omitted, the desktop uses
  /// its configured `busyEnter` behavior.
  Future<InputDispatchReceipt> sendInputText(
    int id,
    String text, {
    String? mode,
  }) async {
    assert(mode == null || mode == 'queue' || mode == 'steer');
    final data = <String, dynamic>{'text': text};
    if (mode != null) data['mode'] = mode;
    final key = _idempotencyKey();
    late Response<dynamic> resp;
    for (var attempt = 0; ; attempt++) {
      resp = await _dio.post(
        '/api/v1/sessions/$id/input',
        data: data,
        options: Options(headers: {'Idempotency-Key': key}),
      );
      if (!_isMigrationConflict(resp) || attempt >= 7) break;
      await Future<void>.delayed(const Duration(milliseconds: 300));
    }
    _check(resp);
    final body = resp.data;
    if (body is Map) {
      return InputDispatchReceipt(
        commandId: body['command_id'] as String?,
        status: body['status'] as String? ?? 'dispatched',
        delivery: body['delivery'] as String?,
        itemId: body['item_id'] as String?,
      );
    }
    // A direct kode-bridge returns 204 after writing into the local PTY. It
    // has no cloud command lifecycle, so the HTTP acknowledgement is final.
    return const InputDispatchReceipt(commandId: null, status: 'executed');
  }

  Future<void> editQueuedMessage(int sessionId, String itemId, String text) =>
      _queueAction(sessionId, itemId, 'PATCH', data: {'text': text});

  Future<void> steerQueuedMessage(int sessionId, String itemId) =>
      _queueAction(sessionId, itemId, 'POST', suffix: '/steer');

  Future<void> removeQueuedMessage(int sessionId, String itemId) =>
      _queueAction(sessionId, itemId, 'DELETE');

  Future<void> _queueAction(
    int sessionId,
    String itemId,
    String method, {
    String suffix = '',
    Map<String, dynamic>? data,
  }) async {
    final response = await _dio.request(
      '/api/v1/sessions/$sessionId/queue/${Uri.encodeComponent(itemId)}$suffix',
      data: data,
      options: Options(
        method: method,
        headers: {'Idempotency-Key': _idempotencyKey()},
      ),
    );
    _check(response);
    await _waitForActionExecution(sessionId, response);
  }

  /// Uploads [file] to the desktop's temp directory in ordered chunks and
  /// returns the absolute path a message can reference.
  Future<String> uploadAttachment(
    File file, {
    int? privateId,
    required String name,
    void Function(double progress)? onProgress,
    CancelToken? cancelToken,
  }) async {
    final size = await file.length();
    if (size <= 0) throw ApiException(400, 'empty_file', 'The file is empty.');
    if (size > maxAttachmentBytes) {
      throw ApiException(
        413,
        'too_large',
        'Attachments are limited to ${formatAttachmentSize(maxAttachmentBytes)}.',
      );
    }
    final uploadId = _idempotencyKey();
    final reader = await file.open();
    try {
      var offset = 0;
      while (offset < size) {
        final bytes = await reader.read(attachmentChunkBytes);
        if (bytes.isEmpty) {
          throw ApiException(
            409,
            'file_changed',
            'The file changed while uploading.',
          );
        }
        final resp = await _dio.post(
          privateId == null
              ? '/api/v1/attachments'
              : '/api/v1/pa/incognito/$privateId/attachments',
          data: {
            'upload_id': uploadId,
            'name': name,
            'size': size,
            'offset': offset,
            'data': base64Encode(bytes),
          },
          cancelToken: cancelToken,
          options: Options(
            sendTimeout: const Duration(seconds: 60),
            receiveTimeout: const Duration(seconds: 60),
          ),
        );
        if (resp.statusCode == 404 || resp.statusCode == 405) {
          throw ApiException(
            resp.statusCode!,
            'unsupported',
            'This server does not accept attachments yet. Update it, then retry.',
          );
        }
        if (resp.statusCode == 400 &&
            resp.data is Map &&
            '${resp.data['detail']}'.contains('Unsupported mobile setup')) {
          throw ApiException(
            400,
            'unsupported',
            'Update Kode on the desktop to send attachments.',
          );
        }
        _check(resp);
        offset += bytes.length;
        onProgress?.call(offset / size);
        final body = resp.data;
        if (offset >= size) {
          final path = body is Map ? body['path'] as String? : null;
          if (path == null || path.isEmpty) {
            throw ApiException(
              502,
              'unsupported',
              'The desktop did not accept the attachment. Update Kode on the desktop, then retry.',
            );
          }
          return path;
        }
      }
      throw ApiException(
        409,
        'file_changed',
        'The file changed while uploading.',
      );
    } finally {
      await reader.close();
    }
  }

  Uri mediaUri(int sessionId, String path) => Uri.parse(
    '${endpoint.baseUrl}/api/v1/sessions/$sessionId/media',
  ).replace(queryParameters: {'path': path});

  Uri fsDownloadUri(int sessionId, String path) => Uri.parse(
    '${endpoint.baseUrl}/api/v1/sessions/$sessionId/fs-download',
  ).replace(queryParameters: {'path': path});

  Future<Map<String, String>> mediaHeaders() async => {
    ...await _gateway.websocketHeaders(endpoint.token, endpoint.activeWorkerId),
    if (endpoint.isRelay) relayDeviceHeader: endpoint.deviceId,
  };

  Future<SessionFsEntry> statSessionFile(int sessionId, String path) async {
    final response = await _get(
      '/api/v1/sessions/$sessionId/fs-stat',
      queryParameters: {'path': path},
    );
    _checkFsResponse(response, fallbackError: 'fs_stat');
    final body = response.data;
    if (body is! Map) {
      throw ApiException(502, 'fs_stat', 'Invalid file metadata response.');
    }
    return SessionFsEntry.fromJson(Map<String, dynamic>.from(body));
  }

  Future<SessionFsListing> listSessionFiles(int sessionId, String path) async {
    final response = await _get(
      '/api/v1/sessions/$sessionId/fs-list',
      queryParameters: {'path': path},
    );
    _checkFsResponse(response, fallbackError: 'fs_list');
    final body = response.data;
    if (body is! Map) {
      throw ApiException(502, 'fs_list', 'Invalid directory listing response.');
    }
    return SessionFsListing.fromJson(Map<String, dynamic>.from(body));
  }

  Future<int> downloadSessionFile(
    int sessionId,
    String path,
    IOSink sink, {
    void Function(int received, int? total)? onProgress,
    CancelToken? cancelToken,
  }) async {
    final route = '/api/v1/sessions/$sessionId/fs-download';
    Future<Response<ResponseBody>> request() => _dio.get<ResponseBody>(
      route,
      queryParameters: {'path': path},
      cancelToken: cancelToken,
      options: Options(
        responseType: ResponseType.stream,
        receiveTimeout: const Duration(minutes: 5),
      ),
    );
    var response = await request();
    if (_gateway.isAioForbidden(response)) {
      await response.data?.stream.drain<void>().catchError((_) {});
      await _gateway.ensureReady(refresh: true);
      response = await request();
    }
    final status = response.statusCode ?? 0;
    final body = response.data;
    if (status < 200 || status >= 300) {
      final errorBody = await _readBoundedStreamText(body);
      _throwFsStreamError(status, errorBody);
    }
    if (body == null) {
      throw ApiException(502, 'fs_download', 'Empty download stream.');
    }
    final total = int.tryParse(
      response.headers.value(HttpHeaders.contentLengthHeader) ?? '',
    );
    var received = 0;
    await for (final chunk in body.stream) {
      if (chunk.isEmpty) continue;
      sink.add(chunk);
      received += chunk.length;
      onProgress?.call(received, total);
    }
    return received;
  }

  void _checkFsResponse(
    Response<dynamic> response, {
    required String fallbackError,
  }) {
    final status = response.statusCode ?? 0;
    if (status >= 200 && status < 300) return;
    final body = response.data;
    final bodyDetail = body is Map
        ? (body['detail'] as String? ?? '')
        : _plainErrorDetail(body, empty: '');
    if (status == 405 ||
        (status == 404 && bodyDetail.isEmpty) ||
        (status == 400 && bodyDetail.contains('Unsupported mobile setup'))) {
      throw ApiException(
        status,
        'unsupported',
        'Update Kode on the desktop and server to access workspace files.',
      );
    }
    final friendly = switch (status) {
      403 =>
        bodyDetail.isNotEmpty
            ? bodyDetail
            : 'This file is outside the allowed workspace or access was denied.',
      404 =>
        bodyDetail.isNotEmpty
            ? bodyDetail
            : 'This file or directory could not be found on the desktop.',
      413 =>
        bodyDetail.isNotEmpty
            ? bodyDetail
            : 'This file or directory exceeds the transfer limit.',
      415 =>
        bodyDetail.isNotEmpty
            ? bodyDetail
            : 'This file format cannot be previewed directly.',
      _ => null,
    };
    if (friendly != null) {
      final errorCode = body is Map && body['error'] is String
          ? body['error'] as String
          : fallbackError;
      throw ApiException(status, errorCode, friendly);
    }
    _check(response);
  }

  Future<String> _readBoundedStreamText(ResponseBody? body) async {
    if (body == null) return '';
    final bytes = <int>[];
    try {
      await for (final chunk in body.stream) {
        if (bytes.length < 4096) {
          final remaining = 4096 - bytes.length;
          bytes.addAll(
            chunk.length <= remaining ? chunk : chunk.sublist(0, remaining),
          );
        }
        if (bytes.length >= 4096) break;
      }
    } catch (_) {}
    if (bytes.isEmpty) return '';
    return utf8.decode(bytes, allowMalformed: true).trim();
  }

  Never _throwFsStreamError(int status, String rawBody) {
    String? errorCode;
    var detail = rawBody;
    if (rawBody.startsWith('{')) {
      try {
        final decoded = jsonDecode(rawBody);
        if (decoded is Map) {
          if (decoded['error'] is String) {
            errorCode = decoded['error'] as String;
          }
          if (decoded['detail'] is String) {
            detail = decoded['detail'] as String;
          }
        }
      } catch (_) {}
    }
    if (status == 405 ||
        (status == 404 && detail.isEmpty) ||
        (status == 400 && detail.contains('Unsupported mobile setup'))) {
      throw ApiException(
        status,
        'unsupported',
        'Update Kode on the desktop and server to download this file.',
      );
    }
    final friendly = switch (status) {
      403 =>
        detail.isNotEmpty
            ? detail
            : 'This file is outside the allowed workspace or access was denied.',
      404 =>
        detail.isNotEmpty
            ? detail
            : 'This file or session could not be found on the desktop.',
      413 =>
        detail.isNotEmpty
            ? detail
            : 'This file exceeds the download size limit.',
      415 =>
        detail.isNotEmpty ? detail : 'This file format cannot be downloaded.',
      _ =>
        detail.isNotEmpty
            ? detail
            : 'Could not download this file (HTTP $status).',
    };
    throw ApiException(status, errorCode ?? 'fs_download', friendly);
  }

  Future<void> downloadPreview(
    int sessionId,
    String path,
    IOSink sink, {
    bool media = false,
  }) async {
    var offset = 0;
    int? expectedSize;
    while (true) {
      final response = await _get(
        '/api/v1/sessions/$sessionId/file-preview',
        queryParameters: {
          'path': path,
          'offset': offset,
          if (media) 'media': '1',
        },
      );
      final failure = switch (response.statusCode) {
        403 =>
          'This file is outside the allowed workspace or access was denied.',
        404 => 'This file or session could not be found on the desktop.',
        413 => 'Document exceeds the 4 MB preview limit.',
        415 => 'This file format or encoding cannot be previewed.',
        _ => null,
      };
      if (failure != null) {
        throw ApiException(response.statusCode!, 'file_preview', failure);
      }
      _check(response);
      final body = response.data;
      if (body is! Map ||
          body['size'] is! int ||
          body['offset'] != offset ||
          body['data'] is! String) {
        throw const FormatException('Invalid file preview response.');
      }
      final size = body['size'] as int;
      expectedSize ??= size;
      if (size != expectedSize || size < 0 || size > maxAttachmentBytes) {
        throw const FormatException(
          'File size changed or exceeds the preview limit.',
        );
      }
      final bytes = base64Decode(body['data'] as String);
      offset += bytes.length;
      if (offset > size || (body['complete'] == true) != (offset == size)) {
        throw const FormatException('Incomplete file preview.');
      }
      sink.add(bytes);
      if (offset == size) return;
      if (bytes.isEmpty) throw const FormatException('Empty file chunk.');
    }
  }

  /// Reads a transcript image the desktop cached under [id] into [sink], in
  /// the chunks the desktop returns. Returns the image's MIME type.
  Future<String> downloadImage(
    String id,
    IOSink sink, {
    String? deviceId,
  }) async {
    var offset = 0;
    final trimmedDevice = deviceId?.trim();
    String? sourceDevice = (trimmedDevice != null && trimmedDevice.isNotEmpty)
        ? trimmedDevice
        : null;
    final defaultTarget = endpoint.isRelay
        ? endpoint.deviceId
        : endpoint.activeWorkerId;
    while (true) {
      final resp = await _get(
        '/api/v1/images/$id',
        queryParameters: {'offset': offset},
        options: Options(
          receiveTimeout: const Duration(seconds: 60),
          headers: {
            if (sourceDevice != null)
              if (endpoint.isRelay)
                relayDeviceHeader: sourceDevice
              else
                workerIdHeader: sourceDevice,
          },
        ),
      );
      if (offset == 0 &&
          sourceDevice != null &&
          sourceDevice != defaultTarget &&
          ((resp.statusCode ?? 500) >= 400)) {
        sourceDevice = null;
        continue;
      }
      if (resp.statusCode == 405 ||
          (resp.statusCode == 404 &&
              !(resp.data is Map && resp.data['error'] == 'not_found')) ||
          (resp.statusCode == 400 &&
              resp.data is Map &&
              '${resp.data['detail']}'.contains('Unsupported mobile setup'))) {
        throw ApiException(
          resp.statusCode!,
          'unsupported',
          'Update Kode on the desktop and the sync server to see images.',
        );
      }
      _check(resp);
      final body = resp.data;
      final data = body is Map ? body['data'] : null;
      if (data is! String || body['offset'] != offset) {
        throw ApiException(502, 'bad_image', 'The desktop sent a bad image.');
      }
      final bytes = base64Decode(data);
      sink.add(bytes);
      offset += bytes.length;
      if (body['complete'] == true) {
        return body['mime'] as String? ?? 'image/png';
      }
      if (bytes.isEmpty) {
        throw ApiException(502, 'bad_image', 'The desktop sent a bad image.');
      }
    }
  }

  /// `fromMs` 是旧版毫秒游标,`afterSeq` 是 kode.json/v1 的排他 seq 游标;
  /// `before` 是向上翻页的排他毫秒游标。三者可组合,服务端会各自按语义过滤。
  Future<List<Envelope>> getHistory(
    int id, {
    int? fromMs,
    int? limit,
    int? afterSeq,
    int? before,
  }) async {
    final qp = <String, dynamic>{};
    if (fromMs != null) qp['from'] = fromMs;
    if (limit != null) qp['limit'] = limit;
    if (afterSeq != null) qp['after_seq'] = afterSeq;
    if (before != null) qp['before'] = before;
    final resp = await _get(
      '/api/v1/sessions/$id/history',
      queryParameters: qp.isEmpty ? null : qp,
    );
    _check(resp);
    final list = (resp.data['events'] as List?) ?? const [];
    if (list.length >= 80) {
      return compute(_parseHistoryEnvelopeList, list);
    }
    return _parseHistoryEnvelopeList(list);
  }

  Future<List<MemoryItem>> listPendingMemories() =>
      _memoryList('pending', 'pending');

  Future<List<MemoryItem>> searchMemories(
    String query, {
    String? scope,
    int? topK,
  }) => _memoryList('search', 'hits', {
    'q': query,
    'scope': ?scope,
    'top_k': ?topK,
  });

  Future<List<MemoryItem>> listRecentMemories({
    int? limit,
    int? sinceHours,
    String? scope,
  }) => _memoryList('recent', 'hits', {
    'limit': ?limit,
    'since_hours': ?sinceHours,
    'scope': ?scope,
  });

  Future<List<MemoryItem>> _memoryList(
    String route,
    String key, [
    Map<String, dynamic>? query,
  ]) async {
    final response = await _get(
      '/api/v1/memory/$route',
      queryParameters: query,
      options: _memoryRouting,
    );
    _check(response);
    final data = response.data as Map<String, dynamic>;
    final items = data[key] ?? data['items'];
    return items is List
        ? items
              .whereType<Map<String, dynamic>>()
              .map(MemoryItem.fromJson)
              .toList()
        : const [];
  }

  Future<ModelQuotaSnapshot?> modelQuota({bool force = false}) async {
    final response = await _get(
      '/api/v1/model-quota',
      queryParameters: {if (force) 'force': 1},
    );
    if (response.statusCode == 404) return null;
    _check(response);
    return ModelQuotaSnapshot.fromJson(response.data as Map<String, dynamic>);
  }

  Options get _memoryRouting =>
      Options(headers: {'X-Kode-Device-Id': endpoint.deviceId});

  Future<MemoryReviewResult> reviewMemory(
    String id,
    MemoryVerdict verdict, {
    String? reason,
    String? title,
    String? body,
    String? scope,
    List<String>? tags,
  }) async {
    final trimmedReason = reason?.trim() ?? '';
    final data = {
      'verdict': switch (verdict) {
        MemoryVerdict.approve => {'kind': 'approve'},
        MemoryVerdict.reject => {
          'kind': 'reject',
          'reason': trimmedReason.isEmpty
              ? 'Rejected from Kode Mobile'
              : trimmedReason,
        },
        MemoryVerdict.blacklist => {
          'kind': 'blacklist',
          'reason': trimmedReason.isEmpty
              ? 'Blacklisted from Kode Mobile'
              : trimmedReason,
        },
        MemoryVerdict.editThenApprove => {
          'kind': 'edit_then_approve',
          'title': ?title,
          'body': ?body,
          'scope': ?scope,
          'tags': ?tags,
        },
      },
    };
    final path = '/api/v1/memory/pending/${Uri.encodeComponent(id)}/review';
    var response = await _dio.post(path, data: data, options: _memoryRouting);
    if (_gateway.isAioForbidden(response)) {
      await _gateway.ensureReady(refresh: true);
      response = await _dio.post(path, data: data, options: _memoryRouting);
    }
    _check(response);
    return MemoryReviewResult.fromJson(response.data as Map<String, dynamic>);
  }

  /// kode.json/v1 §3.4 三游标账本。旧 host 没有 cursor ledger → 404,
  /// 调用点必须静默降级(不要换成毫秒时间戳游标)。
  Future<CursorState> getSessionCursor(String sessionId) async {
    final resp = await _get(
      '/api/v1/messaging/sessions/${Uri.encodeComponent(sessionId)}/cursor',
    );
    _checkQuiet(resp);
    return CursorState.fromJson(resp.data as Map<String, dynamic>);
  }

  /// body 只带非空字段:服务端 `AdvanceCursorRequest` 用 deny_unknown_fields。
  Future<CursorState> advanceSessionCursor(
    String sessionId, {
    int? seen,
    int? noted,
  }) async {
    final resp = await _dio.post(
      '/api/v1/messaging/sessions/${Uri.encodeComponent(sessionId)}/cursor',
      data: {'seen': ?seen, 'noted': ?noted},
    );
    _checkQuiet(resp);
    return CursorState.fromJson(resp.data as Map<String, dynamic>);
  }

  /// 伙伴看版:`/api/v1/messaging/workbench/watches` 的完整视图,
  /// `tasks` 是 TaskRecord 列表,revision / event_cursor 用于事件去重。
  Future<BotBoard> getBotBoard() async {
    final resp = await _get('/api/v1/messaging/workbench/watches');
    _check(resp);
    return BotBoard.fromJson(resp.data as Map<String, dynamic>);
  }

  /// 伙伴名册:`GET /api/v1/messaging/workbench/bots`。响应里除 `bots` 外还有
  /// 桌面侧扩展键,只解析名字 / 头像 / tagline 等展示所需的字段。
  Future<BotRoster> getBotRoster() async {
    final resp = await _get('/api/v1/messaging/workbench/bots');
    _check(resp);
    return BotRoster.fromJson(
      resp.data is Map
          ? Map<String, dynamic>.from(resp.data as Map)
          : const <String, dynamic>{},
    );
  }

  /// 只取任务列表的轻量端点 `GET /api/v1/messaging/workbench/bot-tasks`。
  Future<List<BotTask>> listBotTasks({String? bot}) async {
    final resp = await _get(
      '/api/v1/messaging/workbench/bot-tasks',
      queryParameters: {if (bot != null && bot.isNotEmpty) 'bot': bot},
    );
    _check(resp);
    return BotTask.listFrom(resp.data['tasks']).toList(growable: false);
  }

  /// POST `tasks::Change` tagged enum:批准计划 / 拒绝计划或起草消息。
  /// `note` 为空时省略(服务端 `#[serde(default)] note: String` 不接受 null)。
  Future<BotTask?> changeBotTask(
    String id, {
    required bool approve,
    String? note,
  }) => _submitBotTaskReview(id, approve ? 'approve' : 'reject', note);

  Future<BotTask?> reviewBotProposal(String id, String action) =>
      _submitBotTaskReview(id, action, null);

  Future<BotTask?> _submitBotTaskReview(
    String id,
    String action,
    String? note,
  ) async {
    final noteText = note?.trim() ?? '';
    final resp = await _dio.post(
      '/api/v1/messaging/workbench/bot-tasks',
      data: {
        'action': action,
        'id': id,
        if (noteText.isNotEmpty) 'note': noteText,
      },
    );
    _check(resp);
    final task = resp.data is Map ? resp.data['task'] : null;
    return task is Map
        ? BotTask.fromJson(Map<String, dynamic>.from(task))
        : null;
  }

  /// Update the mutable fields of an existing board task.
  Future<BotTask?> updateBotTask(
    String id, {
    String? status,
    String? reason,
    String? note,
  }) async {
    final update = <String, dynamic>{'id': id};
    if (status != null) update['status'] = status;
    if (reason != null) update['reason'] = reason;
    if (note != null) update['note'] = note;
    final resp = await _dio.post(
      '/api/v1/messaging/workbench/bot-tasks',
      data: {'action': 'upsert', 'task': update},
    );
    _check(resp);
    final task = resp.data is Map ? resp.data['task'] : null;
    return task is Map
        ? BotTask.fromJson(Map<String, dynamic>.from(task))
        : null;
  }

  /// Delete a board task.
  Future<void> deleteBotTask(String id) async {
    final resp = await _dio.post(
      '/api/v1/messaging/workbench/bot-tasks',
      data: {'action': 'delete', 'id': id},
    );
    _check(resp);
  }

  static bool isPaConflict(Object error) =>
      error is ApiException && error.status == 409;
  Future<Map<String, dynamic>> _paJson(Future<Response> request) async {
    final response = await request;
    _check(response);
    return Map<String, dynamic>.from(response.data as Map);
  }

  Future<Map<String, dynamic>> getActivity({bool completed = false}) async {
    try {
      return await _paJson(
        _get(
          '/api/v1/activity',
          queryParameters: {
            'status': completed ? 'completed' : 'pending',
            'limit': 50,
          },
        ),
      );
    } catch (e) {
      if (!isPaUnsupportedError(e)) rethrow;
    }
    return legacyActivity(completed: completed);
  }

  Future<Map<String, dynamic>> legacyActivity({required bool completed}) async {
    Future<T> optional<T>(Future<T> future, T empty) async {
      try {
        return await future;
      } catch (e) {
        if (!isPaUnsupportedError(e)) rethrow;
        return empty;
      }
    }

    final proposals = await optional(
      listPaProposals(status: 'all'),
      <PaProposal>[],
    );
    final tasks = await optional(listBotTasks(), <BotTask>[]);
    final queue = await optional(
      getPaDecisions(),
      PaDecisionQueue.fromJson({}),
    );
    final items = <Map<String, dynamic>>[];
    final seen = <String>{};
    void add(
      String kind,
      String id,
      String title,
      String excerpt,
      List<String> actions,
      Map data, {
      bool done = false,
      String? key,
    }) {
      key ??= '$kind:$id';
      if (done != completed || !seen.add(key)) return;
      items.add({
        'entity_key': key,
        'id': id,
        'kind': kind,
        'title': title,
        'excerpt': excerpt,
        'data': data,
        'actions': done ? [] : actions,
        'legacy': true,
      });
    }

    for (final p in proposals) {
      add(
        'proposal',
        p.id,
        p.title,
        p.evidence,
        [
          'approve',
          'reject',
          'draft_worktree',
          'trust_category_l3',
          'ignore_demote',
        ],
        {'version': p.version, 'category': p.category, 'payload': p.payload},
        done: !p.isPending,
        key: p.payload['entity_key'] as String?,
      );
    }
    for (final t in tasks) {
      if (proposals.any((p) => p.id == t.id) ||
          !['needs_user', 'done', 'cancelled'].contains(t.status)) {
        continue;
      }
      final kind = t.isWorkspaceAccess ? 'workspace' : t.kind;
      add(
        kind,
        t.id,
        t.title,
        t.reason.isEmpty ? t.detail : t.reason,
        switch (kind) {
          'task' => ['complete'],
          'outbound' => ['reject'],
          'proposal' => ['approve_once', 'ignore_demote'],
          _ => ['approve', 'reject'],
        },
        {
          'bot': t.bot,
          'session_id': t.sessionId,
          if (t.sessionUuid != null) 'session_uuid': t.sessionUuid,
          if (t.requestedCwd != null) 'requested_cwd': t.requestedCwd,
          'payload': t.payload,
          'local': true,
        },
        done: t.status != 'needs_user',
      );
    }
    for (final r in queue.requests) {
      add(
        'request',
        r['request_id'],
        r['review']['question'],
        r['review']['reason'] ?? '',
        ['choose'],
        r,
      );
    }
    for (final r in queue.receipts) {
      add(
        'receipt',
        r.id,
        r.title,
        r.reason,
        ['override', 'complete'],
        {
          'policy_id': r.policyId,
          'answer': r.answer,
          'basis': r.basis,
          'partner_id': r.partner,
          'memory_ids': r.memoryIds,
        },
      );
    }
    for (final row in queue.policies) {
      final p = row['policy'];
      add(
        'policy',
        p['policy_id'],
        p['trigger_condition'],
        p['decision_rule'],
        row['promotable'] == true ? ['promote'] : ['confirm', 'dismiss'],
        p,
      );
    }
    return {
      'items': items,
      'summary': {'action_count': items.length},
    };
  }

  Future<void> actActivity(Map item, String action, {String? choice}) async {
    if (item['legacy'] != true) {
      await _paJson(
        _dio.post(
          '/api/v1/activity/act',
          data: {
            'action': action,
            'entity_key': item['entity_key'],
            'expected_version': ?item['updated_at'],
            'choice': ?choice,
          },
        ),
      );
      return;
    }
    final id = item['id'] as String;
    final kind = item['kind'];
    if (item['data']['local'] == true &&
        (action == 'approve' || action == 'reject')) {
      await changeBotTask(id, approve: action == 'approve');
    } else if (item['data']['local'] == true) {
      await _paJson(
        _dio.post(
          '/api/v1/messaging/workbench/bot-tasks',
          data: action == 'complete'
              ? {
                  'action': 'upsert',
                  'task': {'id': id, 'status': 'done'},
                }
              : {'action': action, 'id': id},
        ),
      );
    } else if (kind == 'proposal') {
      await reviewPaProposal(
        id,
        action: PaReviewAction.values.firstWhere(
          (a) =>
              a.wireValue ==
              switch (action) {
                'approve' => 'approve_once',
                'reject' => 'ignore_demote',
                _ => action,
              },
        ),
        expectedVersion: item['data']['version'],
      );
    } else {
      await decidePa({
        'action': action == 'complete' ? 'endorse' : action,
        '${kind}_id': id,
        'choice': ?choice,
      });
    }
  }

  Future<PaDecisionQueue> getPaDecisions() async =>
      PaDecisionQueue.fromJson(await _paJson(_get('/api/v1/pa/decisions')));
  Future<void> decidePa(Map<String, dynamic> body) async {
    await _paJson(_dio.post('/api/v1/pa/decisions', data: body));
  }
  Future<PaConfigInfo> getPaConfig() async =>
      PaConfigInfo.fromJson(await _paJson(_get('/api/v1/pa/config')));
  Future<PaConfigInfo> updatePaConfig({
    required int expectedVersion,
    bool? enabled,
    bool? auditGithubPrs,
    bool? proxyEnabled,
    String? defaultAutonomyCap,
    bool? autoAuditOnDelivery,
    String? cron,
    String? level,
    int? threshold,
    String? name,
    String? avatar,
    bool clearAvatar = false,
  }) async => PaConfigInfo.fromJson(
    await _paJson(
      _dio.put(
        '/api/v1/pa/config',
        data: {
          'expected_version': expectedVersion,
          'reflection_enabled': ?enabled,
          'audit_github_prs': ?auditGithubPrs,
          'proxy_enabled': ?proxyEnabled,
          'default_autonomy_cap': ?defaultAutonomyCap,
          'auto_audit_on_delivery': ?autoAuditOnDelivery,
          'reflection_cron': ?cron,
          'auto_drive_level': ?level,
          'architecture_smell_fix_threshold': ?threshold,
          'name': ?name,
          if (clearAvatar) 'avatar': null else 'avatar': ?avatar,
        },
      ),
    ),
  );
  Future<PaGitSyncInfo> getPaGitConfig() async =>
      PaGitSyncInfo.fromJson(await _paJson(_get('/api/v1/pa/git')));
  Future<PaGitSyncInfo> updatePaGitConfig({
    bool? inheritMemoryRemote,
    String? remote,
    bool clearRemote = false,
    String? branch,
    bool? autoSync,
    bool? autoPush,
  }) async => PaGitSyncInfo.fromJson(
    await _paJson(
      _dio.put(
        '/api/v1/pa/git',
        data: {
          'inherit_memory_remote': ?inheritMemoryRemote,
          if (clearRemote) 'remote': null else 'remote': ?remote,
          'branch': ?branch,
          'auto_sync': ?autoSync,
          'auto_push': ?autoPush,
        },
      ),
    ),
  );
  Future<PaGitSyncInfo> runPaGitSync() async => PaGitSyncInfo.fromJson(
    await _paJson(_dio.post('/api/v1/pa/git/sync', data: const {})),
  );
  String _paFilePath(String name) {
    if (!const ['AGENT.md', 'SOP.md', 'MEMORY.md'].contains(name)) {
      throw ArgumentError.value(name);
    }
    return '/api/v1/pa/files/$name';
  }

  Future<PaFileDocument> getPaFile(String name) async =>
      PaFileDocument.fromJson(await _paJson(_get(_paFilePath(name))));
  Future<PaFileDocument> updatePaFile(
    String name, {
    required String content,
    required String expectedSha256,
    required int expectedVersion,
  }) async => PaFileDocument.fromJson(
    await _paJson(
      _dio.put(
        _paFilePath(name),
        data: {
          'content': content,
          'expected_sha256': expectedSha256,
          'expected_version': expectedVersion,
        },
      ),
    ),
  );
  Future<List<PaReflectionSummary>> listPaReflections() async {
    final data = await _paJson(_get('/api/v1/pa/reflections'));
    return (data['items'] as List)
        .cast<Map<String, dynamic>>()
        .map(PaReflectionSummary.fromJson)
        .toList();
  }

  Future<PaReflectionDetail> getPaReflection(String date) async =>
      PaReflectionDetail.fromJson(
        await _paJson(
          _get('/api/v1/pa/reflections/${Uri.encodeComponent(date)}'),
        ),
      );
  Future<PaReflectionDetail> runPaReflection({
    bool? dryRun,
    bool? dispatchActions,
  }) async => PaReflectionDetail.fromJson(
    await _paJson(
      _dio.post(
        '/api/v1/pa/reflections/run',
        data: {'dry_run': ?dryRun, 'dispatch_actions': ?dispatchActions},
      ),
    ),
  );

  /// Whether an error means the connected server predates `/api/v1/pa/*`.
  static bool isPaUnsupportedError(Object error) =>
      error is ApiException &&
      (error.status == 404 || error.status == 405 || error.status == 501);

  /// `GET /api/v1/pa/state` — PA lease state, devices, and pending counts.
  Future<PaStateResponse> getPaState() async {
    final resp = await _get('/api/v1/pa/state');
    _check(resp);
    final raw = resp.data is Map
        ? Map<String, dynamic>.from(resp.data as Map)
        : const <String, dynamic>{};
    final devices = raw['devices'];
    final collabs = raw['recent_collabs'];
    final tasks = raw['partner_tasks'];
    final isLarge =
        (devices is List && devices.length >= 3) ||
        (collabs is List && collabs.length >= 20) ||
        (tasks is List && tasks.length >= 20);
    if (isLarge) {
      return compute(_parsePaStateResponse, raw);
    }
    return _parsePaStateResponse(raw);
  }

  /// `PUT /api/v1/pa/runtime` — update PA runtime backend, model and reasoning
  /// effort.
  ///
  /// When `backend_key` changes, the server rotates to a new PA main session
  /// (`rotated: true` + new `session_id`) while preserving all PA memory.
  Future<PaRuntimeUpdateResponse> updatePaRuntime({
    String? backendKey,
    String? model,
    String? reasoningEffort,
  }) async {
    final trimmedBackend = backendKey?.trim();
    final trimmedModel = model?.trim();
    final trimmedEffort = reasoningEffort?.trim();
    final resp = await _dio.put(
      '/api/v1/pa/runtime',
      data: {
        if (trimmedBackend != null && trimmedBackend.isNotEmpty)
          'backend_key': trimmedBackend,
        if (trimmedModel != null && trimmedModel.isNotEmpty)
          'model': trimmedModel,
        if (trimmedEffort != null && trimmedEffort.isNotEmpty)
          'reasoning_effort': trimmedEffort,
      },
    );
    _check(resp);
    return PaRuntimeUpdateResponse.fromJson(
      resp.data is Map
          ? Map<String, dynamic>.from(resp.data as Map)
          : const <String, dynamic>{},
    );
  }

  /// `POST /api/v1/pa/threads/rotate` — archives the current PA thread to
  /// memory and resets the active session cursor for a fresh topic.
  Future<int> startPaIncognito() async {
    final r = await _dio.post('/api/v1/pa/incognito');
    _check(r);
    return int.parse(r.data['incognito_session_id'].toString());
  }

  Future<void> endPaIncognito(int id) async {
    final r = await _dio.delete('/api/v1/pa/incognito/$id');
    _check(r);
  }

  Future<PaMessageReceipt> sendIncognito(
    int id,
    String text,
    String? mode, {
    List<Map<String, dynamic>> attachments = const [],
  }) async {
    final r = await _dio.post(
      '/api/v1/pa/incognito/$id/messages',
      data: {
        'text': text,
        'mode': ?mode,
        if (attachments.isNotEmpty) 'attachments': attachments,
      },
    );
    _check(r);
    return PaMessageReceipt.fromJson(Map<String, dynamic>.from(r.data));
  }

  Future<void> reconcilePa() async {
    final r = await _dio.post('/api/v1/pa/reconcile');
    _check(r);
  }

  Future<PaThreadRotateResponse> rotatePaThread({String? summaryHint}) async {
    final trimmed = summaryHint?.trim();
    final resp = await _dio.post(
      '/api/v1/pa/threads/rotate',
      data: {
        if (trimmed != null && trimmed.isNotEmpty) 'summary_hint': trimmed,
      },
    );
    _check(resp);
    return PaThreadRotateResponse.fromJson(
      resp.data is Map
          ? Map<String, dynamic>.from(resp.data as Map)
          : const <String, dynamic>{},
    );
  }

  /// `POST /api/v1/pa/messages` — accepts 200 (dispatched) or 202 (queued_offline).
  Future<PaMessageReceipt> sendPaMessage({
    List<Map<String, dynamic>> attachments = const [],
    String? mode,
    required String text,
    required String clientMsgId,
    String? contextProposalId,
    String? targetDeviceId,
    String? backendKey,
    String? model,
    String? reasoningEffort,
  }) async {
    final resp = await _dio.post(
      '/api/v1/pa/messages',
      data: {
        if (attachments.isNotEmpty) 'attachments': attachments,
        'text': text,
        'client_msg_id': clientMsgId,
        'mode': ?mode,
        if (contextProposalId != null && contextProposalId.isNotEmpty)
          'context_proposal_id': contextProposalId,
        if (targetDeviceId != null && targetDeviceId.isNotEmpty)
          'target_device_id': targetDeviceId,
        if (backendKey != null && backendKey.isNotEmpty)
          'backend_key': backendKey,
        if (model != null && model.isNotEmpty) 'model': model,
        if (reasoningEffort != null && reasoningEffort.isNotEmpty)
          'reasoning_effort': reasoningEffort,
      },
    );
    _check(resp);
    return PaMessageReceipt.fromJson(
      resp.data is Map
          ? Map<String, dynamic>.from(resp.data as Map)
          : const <String, dynamic>{},
    );
  }

  /// `GET /api/v1/pa/proposals?status=pending|all`.
  Future<List<PaProposal>> listPaProposals({String status = 'pending'}) async {
    final resp = await _get(
      '/api/v1/pa/proposals',
      queryParameters: {'status': status},
    );
    _check(resp);
    final raw = resp.data is Map ? resp.data['proposals'] : null;
    if (raw is! List) return const [];
    return raw
        .whereType<Map>()
        .map((e) => PaProposal.fromJson(Map<String, dynamic>.from(e)))
        .toList(growable: false);
  }

  /// `POST /api/v1/pa/proposals/:id/review`.
  Future<PaReviewResponse> reviewPaProposal(
    String id, {
    required PaReviewAction action,
    int? expectedVersion,
    String? note,
  }) async {
    final noteText = note?.trim() ?? '';
    final resp = await _dio.post(
      '/api/v1/pa/proposals/${Uri.encodeComponent(id)}/review',
      data: {
        'action': action.wireValue,
        'expected_version': ?expectedVersion,
        if (noteText.isNotEmpty) 'note': noteText,
      },
    );
    _check(resp);
    return PaReviewResponse.fromJson(
      resp.data is Map
          ? Map<String, dynamic>.from(resp.data as Map)
          : const <String, dynamic>{},
    );
  }

  /// `GET /api/v1/pa/profile`.
  Future<PaProfile> getPaProfile() async {
    final resp = await _get('/api/v1/pa/profile');
    _check(resp);
    return PaProfile.fromJson(
      resp.data is Map
          ? Map<String, dynamic>.from(resp.data as Map)
          : const <String, dynamic>{},
    );
  }

  /// `PUT /api/v1/pa/profile`.
  Future<PaProfile> updatePaProfile({
    Map<String, PaRuleMeta>? tasteMeta,
    int? expectedVersion,
    Map<String, String>? tasteSlots,
    List<PaDodRule>? dodRules,
    List<PaPrivateScope>? privateScopes,
  }) async {
    final resp = await _dio.put(
      '/api/v1/pa/profile',
      data: {
        'expected_version': ?expectedVersion,
        'taste_slots': ?tasteSlots,
        if (tasteMeta != null)
          'taste_meta': tasteMeta.map((k, v) => MapEntry(k, v.toJson())),
        if (dodRules != null) 'replace_dod': true,
        if (dodRules != null)
          'dod_rules': [for (final rule in dodRules) rule.toJson()],
        if (privateScopes != null)
          'private_scopes': [for (final scope in privateScopes) scope.toJson()],
      },
    );
    _check(resp);
    return PaProfile.fromJson(
      resp.data is Map
          ? Map<String, dynamic>.from(resp.data as Map)
          : const <String, dynamic>{},
    );
  }

  /// `DELETE /api/v1/pa/profile/episodes/:id`.
  Future<int> deletePaEpisode(String id) async {
    final resp = await _dio.delete(
      '/api/v1/pa/profile/episodes/${Uri.encodeComponent(id)}',
    );
    _check(resp);
    return (resp.data is Map ? (resp.data['deleted'] as num?)?.toInt() : null) ??
        0;
  }

  /// `DELETE /api/v1/pa/profile/episodes`.
  Future<int> deleteAllPaEpisodes() async {
    final resp = await _dio.delete('/api/v1/pa/profile/episodes');
    _check(resp);
    return (resp.data is Map ? (resp.data['deleted'] as num?)?.toInt() : null) ??
        0;
  }

  /// `GET /api/v1/pa/revisions` — evolution revisions & evaluation metrics.
  Future<List<PaRevisionRecord>> listPaRevisions() async {
    final resp = await _get('/api/v1/pa/revisions');
    _check(resp);
    final raw = resp.data is Map ? resp.data['revisions'] : null;
    if (raw is! List) return const [];
    return raw
        .whereType<Map>()
        .map((e) => PaRevisionRecord.fromJson(Map<String, dynamic>.from(e)))
        .where((r) => r.revisionId.isNotEmpty)
        .toList(growable: false);
  }

  /// `POST /api/v1/pa/revisions/:id/revert` — one-click rollback of a revision.
  Future<PaRevisionRecord> revertPaRevision(String revisionId) async {
    final resp = await _dio.post(
      '/api/v1/pa/revisions/${Uri.encodeComponent(revisionId)}/revert',
    );
    _check(resp);
    final raw = resp.data is Map ? resp.data['revision'] : null;
    return PaRevisionRecord.fromJson(
      raw is Map
          ? Map<String, dynamic>.from(raw)
          : (resp.data is Map
                ? Map<String, dynamic>.from(resp.data as Map)
                : const <String, dynamic>{}),
    );
  }

  Future<Response<dynamic>> _get(
    String path, {
    Map<String, dynamic>? queryParameters,
    Options? options,
  }) async {
    var response = await _dio.get(
      path,
      queryParameters: queryParameters,
      options: options,
    );
    if (_gateway.isAioForbidden(response)) {
      await _gateway.ensureReady(refresh: true);
      response = await _dio.get(
        path,
        queryParameters: queryParameters,
        options: options,
      );
    }
    return response;
  }

  /// 协议 §4.6 — 回答 AskUserQuestion。
  /// Wait for the desktop receipt before advancing to the next question.
  Future<void> postAnswer(
    int id,
    String questionId,
    int choiceIndex, {
    String? freeText,
    bool submit = false,
  }) async {
    final resp = await _dio.post(
      '/api/v1/sessions/$id/answer',
      options: Options(headers: {'Idempotency-Key': _idempotencyKey()}),
      data: {
        'question_id': questionId,
        'choice_index': choiceIndex,
        'free_text': ?freeText,
        if (submit) 'submit': true,
      },
    );
    _check(resp);
    await _waitForActionExecution(id, resp);
  }

  Future<void> postStructuredResponse(
    int id,
    String requestId,
    Map<String, dynamic> response,
  ) async {
    final resp = await _dio.post(
      '/api/v1/sessions/$id/answer',
      options: Options(headers: {'Idempotency-Key': _idempotencyKey()}),
      data: {'request_id': requestId, 'response': response},
    );
    _check(resp);
    await _waitForActionExecution(id, resp);
  }

  /// 协议 §4.7 — 回应 ExitPlanMode 提议(Accept/Reject)。
  Future<void> postPlanResponse(int id, String planId, bool accept) async {
    final resp = await _dio.post(
      '/api/v1/sessions/$id/plan_response',
      options: Options(headers: {'Idempotency-Key': _idempotencyKey()}),
      data: {'plan_id': planId, 'accept': accept},
    );
    _check(resp);
    await _waitForActionExecution(id, resp);
  }

  Future<void> _waitForActionExecution(
    int id,
    Response<dynamic> response,
  ) async {
    final body = response.data;
    if (body is! Map || body['command_id'] is! String) return;
    final commandId = body['command_id'] as String;
    if (body['status'] == 'executed') return;
    final deadline = DateTime.now().add(const Duration(seconds: 35));
    while (DateTime.now().isBefore(deadline)) {
      // History also catches receipts received before the HTTP response or
      // during a WebSocket reconnect. This only runs while an action is pending.
      final events = await getHistory(id, fromMs: 0, limit: 2000);
      for (final event in events.reversed) {
        if (event.type != 'command.status' ||
            event.payload['command_id'] != commandId) {
          continue;
        }
        final status = event.payload['status'];
        if (status == 'executed') return;
        if (status == 'failed' || status == 'expired') {
          throw ApiException(
            409,
            'action_failed',
            event.payload['error'] as String? ?? 'Action was not executed.',
          );
        }
        break;
      }
      await Future<void>.delayed(const Duration(milliseconds: 400));
    }
    throw ApiException(
      408,
      'action_unconfirmed',
      'No execution receipt received. Refresh the session before retrying.',
    );
  }

  /// Change this session model and wait for the desktop execution receipt.
  Future<void> setModel(int id, String model, {String? reasoningEffort}) async {
    final resp = await _dio.post(
      '/api/v1/sessions/$id/model',
      options: Options(headers: {'Idempotency-Key': _idempotencyKey()}),
      data: {
        'model': model,
        if (reasoningEffort != null && reasoningEffort.trim().isNotEmpty)
          'reasoning_effort': reasoningEffort.trim(),
      },
    );
    _check(resp);
    await _waitForActionExecution(id, resp);
  }

  /// 切换 codebuddy/claude 的 PermissionMode。
  /// mode ∈ {default, acceptEdits, bypassPermissions, plan}。
  /// bridge 通过发 Shift+Tab(`\x1b[Z`)字节给 PTY 触发 cycle,直到屏幕识别到目标 mode。
  /// 返回 server 实际到达的 mode(理论上跟入参一致;cycle 失败会抛 500)。
  Future<String> setMode(int id, String mode) async {
    final resp = await _dio.post(
      '/api/v1/sessions/$id/mode',
      options: Options(headers: {'Idempotency-Key': _idempotencyKey()}),
      data: {'mode': mode},
    );
    _check(resp);
    await _waitForActionExecution(id, resp);
    return resp.data['mode'] as String;
  }

  /// Interrupt the active agent turn. This is deliberately separate from text
  /// input so an empty composer cannot accidentally send a control character.
  Future<void> interruptSession(int id) async {
    final resp = await _dio.post(
      '/api/v1/sessions/$id/interrupt',
      options: Options(headers: {'Idempotency-Key': _idempotencyKey()}),
    );
    _check(resp);
  }

  /// 创建 session。permission_mode 可选,会被 bridge 注入 `--permission-mode <m>`。
  Future<SessionDto> createSessionWithMode({
    required String backendKey,
    String? cwd,
    String? resumeSessionUuid,
    String? permissionMode,
    String? model,
  }) => createSession(
    backendKey: backendKey,
    cwd: cwd,
    resumeSessionUuid: resumeSessionUuid,
    permissionMode: permissionMode,
    model: model,
  );

  /// 用户名密码换 JWT。Rust bridge 不实现 /login,此方法保留给未来 auth 扩展。
  Future<String> login(String username, String password) async {
    final resp = await _dio.post(
      '/api/v1/auth/login',
      // /login 不该带 bearer
      options: Options(headers: const {'Content-Type': 'application/json'}),
      data: {'username': username, 'password': password},
    );
    _check(resp);
    return resp.data['token'] as String;
  }

  /// A `tui <-> dsh` mode switch leaves a short window where the old session
  /// id is still being forwarded to its successor. Match the CLI's bounded
  /// 409 retry so a creation or first message in that window is not reported
  /// as a definitive failure.
  bool _isMigrationConflict(Response resp) {
    if (resp.statusCode != 409) return false;
    final body = resp.data;
    if (body is! Map) return false;
    final detail = body['detail'] as String? ?? body['error'] as String? ?? '';
    return detail.contains('session is migrating between runtimes');
  }

  /// 与 `_check` 相同的 ApiException,但不打日志:游标是可选的后台推进,
  /// 旧 host 的 404 属于预期降级,不该在 stderr / UI 上制造噪音。
  void _checkQuiet(Response resp) {
    final code = resp.statusCode ?? 0;
    if (code >= 200 && code < 300) return;
    final body = resp.data;
    final error = body is Map && body['error'] is String
        ? body['error'] as String
        : 'http_$code';
    final detail = body is Map && body['detail'] is String
        ? body['detail'] as String
        : (body is Map ? '' : _plainErrorDetail(body));
    throw ApiException(code, error, detail);
  }

  void _check(Response resp) {
    final code = resp.statusCode ?? 0;
    if (code < 200 || code >= 300) {
      String name = 'http_$code';
      String detail = '';
      if (resp.data is Map<String, dynamic>) {
        name = resp.data['error'] as String? ?? name;
        detail = resp.data['detail'] as String? ?? '';
      } else {
        detail = _plainErrorDetail(resp.data);
      }
      final err = ApiException(code, name, detail);
      // ignore: avoid_print
      print(
        '[api] ${resp.requestOptions.method} ${resp.requestOptions.path} -> $err',
      );
      if (code == 401) ApiAuthObserver.notify(err);
      throw err;
    }
  }
}

String _plainErrorDetail(dynamic body, {String empty = 'request failed'}) {
  final text = body?.toString().trim() ?? '';
  if (text.isEmpty) return empty;
  return text.length <= 300 ? text : '${text.substring(0, 300)}…';
}

String _mobileName() {
  try {
    final host = Platform.localHostname.trim();
    if (host.isNotEmpty) return host;
  } catch (_) {}
  return 'Kode Mobile (${Platform.operatingSystem})';
}

String _idempotencyKey() {
  final random = Random.secure();
  final entropy = List<int>.generate(16, (_) => random.nextInt(256));
  final encoded = base64Url.encode(entropy).replaceAll('=', '');
  return '${DateTime.now().microsecondsSinceEpoch}-$encoded';
}

/// WebSocket 客户端 —— 单向接事件。
///
/// 协议 §5.2:WS 是只读的;手机端写入用 REST。本类只暴露 onEvent stream,
/// 不支持发自定义消息(除了协议允许的可选 ping)。
///
/// kode.json/v1 的 seq 水位在 socket 入口统一处理:控制帧广播给下游,业务帧
/// 按 `StreamTracker.shouldDeliver` 丢掉快照之前的过期帧。
class WSClient {
  final Endpoint endpoint;
  late final GatewaySession _gateway = GatewaySession.forServer(
    endpoint.baseUrl,
  );
  WebSocketChannel? _channel;
  StreamSubscription? _sub;
  final _events = StreamController<Envelope>.broadcast();
  final _connState = StreamController<WSConnState>.broadcast();
  final StreamTracker _tracker = StreamTracker();
  DateTime? _lastHeartbeatAt;
  int? _lastHeartbeatSeq;
  Timer? _reconnectTimer;
  Timer? _pingTimer;
  bool _disposed = false;
  bool _connecting = false;
  Duration _backoff = const Duration(seconds: 1);

  /// Set once the server confirms this binding or its host is gone. A revoked
  /// socket never schedules another reconnect, which used to spin a 30-second
  /// backoff loop against a server answering every retry with 401.
  bool _revoked = false;

  /// Called for `binding.revoked` and `worker.removed`. The observer checks
  /// whether this phone's own binding still works before it gives up on it.
  void Function(String type, Map<String, dynamic> payload)? onRevocation;

  WSClient(this.endpoint);

  Stream<Envelope> get events => _events.stream;
  Stream<WSConnState> get connState => _connState.stream;
  bool get revoked => _revoked;

  /// Whether a reconnect is queued. Exposed so a test can prove that a
  /// revocation stops the backoff loop without waiting for a real socket.
  @visibleForTesting
  bool get hasReconnectTimer => _reconnectTimer?.isActive ?? false;

  /// 当前 seq 水位与最近一次心跳,便于 UI/测试做静默 gap 对账。
  StreamTracker get streamTracker => _tracker;
  DateTime? get lastHeartbeatAt => _lastHeartbeatAt;
  int? get lastHeartbeatSeq => _lastHeartbeatSeq;

  /// Inject one frame in tests. Production traffic only comes from the socket.
  void debugAddEvent(Envelope envelope) => _events.add(envelope);

  /// Test-only injection that goes through the same control-frame handling as
  /// a real socket frame (unlike [debugAddEvent], which bypasses filtering).
  void debugHandleFrame(Map<String, dynamic> frame) => _handleFrame(frame);

  /// 单帧解码后的统一入口:控制帧总是广播,业务帧按水位过滤。
  void _handleFrame(Map<String, dynamic> j) {
    // ping/pong 心跳:type:pong 自己消化,不抛
    if (j['type'] == 'pong') return;
    final env = Envelope.fromJson(j);
    _connState.add(WSConnState.connected);
    _backoff = const Duration(seconds: 1); // 健康收包就重置 backoff
    switch (env.type) {
      case 'connection.hello':
        // 新 host 在 hello 里给出当前 seq 水位,旧别名为 event_seq。
        // 每次新连接/服务端重启后 seq 可能归零,必须 reset 而非单调抬高。
        final cursor = env.payload['event_cursor'] ?? env.payload['event_seq'];
        _tracker.reset(cursor is num ? cursor.toInt() : 0);
        _lastHeartbeatSeq = null;
        _events.add(env);
        break;
      case 'stream.missed':
        final missed = MissedPayload.fromJson(env.payload);
        _tracker.onSnapshot(
          missed.snapshotSeq > 0 ? missed.snapshotSeq : env.seq ?? 0,
        );
        // 控制帧必须送达下游,由 provider/正在看的会话做对账。
        _events.add(env);
        break;
      case 'stream.heartbeat':
        final heartbeat = HeartbeatPayload.fromJson(env.payload);
        final seq = heartbeat.seq ?? env.seq;
        if (seq != null) _tracker.observeSeq(seq);
        _lastHeartbeatSeq = seq;
        _lastHeartbeatAt = DateTime.now();
        _events.add(env);
        break;
      case 'binding.revoked':
      case 'worker.removed':
        // Revocation is a control frame: a stale seq must not hide it.
        _events.add(env);
        onRevocation?.call(env.type, env.payload);
        break;
      default:
        // seq == null 时 shouldDeliver 返回 true —— 旧服务端继续可用。
        if (!_tracker.shouldDeliver(env.seq)) return;
        _events.add(env);
    }
  }

  void connect() {
    if (_revoked) return;
    unawaited(_connect());
  }

  Future<void> _connect() async {
    if (_disposed || _revoked || _connecting) return;
    _connecting = true;
    _connState.add(WSConnState.connecting);
    try {
      final headers = await _gateway.websocketHeaders(
        endpoint.token,
        endpoint.activeWorkerId,
      );
      if (_disposed) return;
      _channel = IOWebSocketChannel.connect(
        Uri.parse(endpoint.wsUrl),
        headers: headers,
        connectTimeout: const Duration(seconds: 8),
      );
    } catch (e) {
      // ignore: avoid_print
      print('[ws] connect failed: $e');
      _scheduleReconnect();
      return;
    } finally {
      _connecting = false;
    }
    _sub = _channel!.stream.listen(
      (raw) {
        if (raw is String) {
          _enqueueRawFrame(raw);
        }
      },
      onError: (e) {
        // ignore: avoid_print
        print('[ws] error: $e');
        _connState.add(WSConnState.disconnected);
        _scheduleReconnect();
      },
      onDone: () {
        _connState.add(WSConnState.disconnected);
        _scheduleReconnect();
      },
      cancelOnError: true,
    );
    _startPingTimer();
  }

  void _startPingTimer() {
    _pingTimer?.cancel();
    _pingTimer = Timer.periodic(const Duration(seconds: 25), (_) {
      try {
        _channel?.sink.add('{"type":"ping"}');
      } catch (_) {}
    });
  }

  void _scheduleReconnect() {
    if (_disposed || _revoked) return;
    _pingTimer?.cancel();
    _sub?.cancel();
    _sub = null;
    _reconnectTimer?.cancel();
    final delay = _backoff;
    _backoff = Duration(
      milliseconds: (_backoff.inMilliseconds * 2).clamp(1000, 30000),
    );
    _reconnectTimer = Timer(delay, connect);
  }

  /// Stops the backoff loop for good and drops the socket. Called once the
  /// observer has confirmed that this phone's own binding was revoked.
  void markRevoked() {
    if (_revoked || _disposed) return;
    _revoked = true;
    _reconnectTimer?.cancel();
    _pingTimer?.cancel();
    _sub?.cancel();
    _sub = null;
    _channel?.sink.close();
    _connState.add(WSConnState.disconnected);
  }

  Future<void> _frameDecodeQueue = Future<void>.value();
  int _pendingLargeFrames = 0;

  @visibleForTesting
  int get debugPendingLargeFrames => _pendingLargeFrames;

  @visibleForTesting
  int debugInlineFrameCount = 0;

  @visibleForTesting
  int debugQueuedFrameCount = 0;

  @visibleForTesting
  Future<void> debugEnqueueRawFrame(String raw) {
    _enqueueRawFrame(raw);
    return _frameDecodeQueue;
  }

  void _enqueueRawFrame(String raw) {
    if (_pendingLargeFrames == 0 && raw.length <= 32768) {
      debugInlineFrameCount++;
      _decodeAndHandleInline(raw);
      return;
    }
    _pendingLargeFrames++;
    debugQueuedFrameCount++;
    _frameDecodeQueue = _frameDecodeQueue.then((_) async {
      try {
        if (_disposed || _revoked) return;
        final j = raw.length > 32768
            ? await compute(_decodeWsFrameMap, raw)
            : jsonDecode(raw) as Map<String, dynamic>;
        if (!_disposed && !_revoked) {
          _handleFrame(j);
        }
      } catch (e) {
        // 不抛,只 log
        // ignore: avoid_print
        print(
          '[ws] bad frame: $e -- ${raw.substring(0, raw.length.clamp(0, 200))}',
        );
      } finally {
        if (_pendingLargeFrames > 0) {
          _pendingLargeFrames--;
        }
      }
    });
  }

  void _decodeAndHandleInline(String raw) {
    try {
      final j = jsonDecode(raw) as Map<String, dynamic>;
      _handleFrame(j);
    } catch (e) {
      // 不抛,只 log
      // ignore: avoid_print
      print(
        '[ws] bad frame: $e -- ${raw.substring(0, raw.length.clamp(0, 200))}',
      );
    }
  }

  void dispose() {
    _disposed = true;
    _reconnectTimer?.cancel();
    _pingTimer?.cancel();
    _sub?.cancel();
    _channel?.sink.close();
    _events.close();
    _connState.close();
  }
}

enum WSConnState { connecting, connected, disconnected }

List<SessionDto> _parseSessionDtoList(List<dynamic> list) => list
    .map((e) => SessionDto.fromJson(e as Map<String, dynamic>))
    .where((session) => session.status != 'exited')
    .toList(growable: false);

List<Envelope> _parseHistoryEnvelopeList(List<dynamic> list) => list
    .map((e) => Envelope.fromJson(e as Map<String, dynamic>))
    .toList(growable: false);

PaStateResponse _parsePaStateResponse(Map<String, dynamic> raw) =>
    PaStateResponse.fromJson(raw);

Map<String, dynamic> _decodeWsFrameMap(String raw) =>
    jsonDecode(raw) as Map<String, dynamic>;
