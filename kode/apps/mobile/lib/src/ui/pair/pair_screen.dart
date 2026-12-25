// Centralized pairing: claim a one-time QR for a scoped mobile access token.
import 'package:dio/dio.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_zxing/flutter_zxing.dart';
import 'package:go_router/go_router.dart';
import 'package:image_picker/image_picker.dart';

import '../../api/account_client.dart';
import '../../api/api_client.dart';
import '../../l10n/app_strings.dart';
import '../../protocol/protocol.dart';
import '../../state/providers.dart';
import '../../storage/account_signout_log.dart';
import '../dsh_vector_icon.dart';
import '../glass.dart';
import '../palm/palm_capture_screen.dart';
import '../theme.dart';

/// Picks a photo for QR decoding; injectable so widget tests never touch the
/// platform gallery.
typedef QrPhotoPicker = Future<XFile?> Function();

/// Returns the text of every valid QR code found in [image].
typedef QrPhotoReader = Future<List<String>> Function(XFile image);

/// Exchanges a pairing code for a desktop's endpoint; injectable so widget
/// tests never contact a sync server.
typedef PairingClaimer = Future<Endpoint> Function(PairingInvite invite);

/// The card an action belongs to, so its busy ring and its problem message
/// appear where the person was looking.
enum _Card { scan, account, manual }

/// Connects this phone to one desktop. The screen opens on a single choice,
/// scanning; signing in and entering a code by hand are below it, and the
/// code form stays closed until it is asked for.
class PairScreen extends ConsumerStatefulWidget {
  const PairScreen({
    super.key,
    this.openScanner = false,
    this.pendingLogin,
    @visibleForTesting this.pickQrPhoto,
    @visibleForTesting this.readQrPhoto,
    @visibleForTesting this.claimPairing,
  });

  final bool openScanner;
  final QrLoginHandoff? pendingLogin;
  final QrPhotoPicker? pickQrPhoto;
  final QrPhotoReader? readQrPhoto;
  final PairingClaimer? claimPairing;

  @override
  ConsumerState<PairScreen> createState() => _PairScreenState();
}

class _PairScreenState extends ConsumerState<PairScreen> {
  bool _scanning = false;
  bool _claiming = false;
  bool _pickingPhoto = false;
  bool _manualExpanded = false;
  bool _showSecret = false;
  bool _noticeDismissed = false;

  /// The server field holds a complete link that filled the other two fields.
  bool _linkFilledIn = false;

  /// Null while nothing is wrong; [_problemCard] says which card it belongs to.
  String? _error;
  _Card _problemCard = _Card.scan;

  /// The card whose action is running, and so shows the busy ring.
  _Card _claimingCard = _Card.scan;

  final _serverCtrl = TextEditingController();
  final _pairingIdCtrl = TextEditingController();
  final _secretCtrl = TextEditingController();

  @override
  void initState() {
    super.initState();
    _scanning = widget.openScanner;
    final pending = widget.pendingLogin;
    if (pending != null &&
        ref.read(accountProvider)?.serverUrl == pending.relayUrl) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted) return;
        _approveQrLogin(pending);
      });
    }
  }

  void _fail(String message, _Card card) => setState(() {
    _error = message;
    _problemCard = card;
  });

  Future<void> _approveQrLogin(QrLoginHandoff handoff) async {
    if (_claiming) return;
    final s = AppStrings.of(context);
    final account = ref.read(accountProvider);
    if (account == null ||
        AccountClient.normalizeServerUrl(account.serverUrl) !=
            handoff.relayUrl) {
      context.push('/login', extra: handoff);
      return;
    }
    setState(() {
      _claiming = true;
      _claimingCard = _Card.account;
      _scanning = false;
      _error = null;
    });
    try {
      final confirmed = await showDialog<bool>(
        context: context,
        builder: (context) => Dialog(
          backgroundColor: Colors.transparent,
          child: GlassSurface(
            padding: const EdgeInsets.all(20),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  s.approveSignInQuestion(handoff.deviceName ?? 'Kode CLI'),
                  style: Theme.of(context).textTheme.titleLarge,
                ),
                const SizedBox(height: 8),
                Text(handoff.relayUrl),
                const SizedBox(height: 16),
                Wrap(
                  children: [
                    TextButton(
                      onPressed: () => Navigator.pop(context),
                      child: Text(s.cancel),
                    ),
                    FilledButton(
                      onPressed: () => Navigator.pop(context, true),
                      child: Text(s.approveSignIn),
                    ),
                  ],
                ),
              ],
            ),
          ),
        ),
      );
      if (confirmed != true || !mounted) return;
      final notifier = ref.read(accountProvider.notifier);
      final session = await notifier.ensureFresh();
      if (!mounted) return;
      if (session == null || session.userId != account.userId) {
        throw FormatException(s.accountSessionChanged);
      }
      final client = ref.read(accountClientProvider);
      final before = {
        for (final device in await client.devices(session))
          device.deviceId: device.online,
      };
      if (!mounted) return;
      final approvedDeviceId = await client.approveQrLogin(session, handoff);
      for (var attempt = 0; attempt < 16 && mounted; attempt++) {
        if (attempt > 0) {
          await Future<void>.delayed(const Duration(milliseconds: 500));
        }
        if (!mounted) return;
        final devices = await client.devices(session);
        if (!mounted) return;
        final candidates = devices
            .where(
              (device) =>
                  device.online &&
                  (approvedDeviceId != null
                      ? device.deviceId == approvedDeviceId
                      : before[device.deviceId] != true &&
                            (handoff.deviceName == null ||
                                device.name == handoff.deviceName)),
            )
            .toList();
        if (candidates.length != 1) continue;
        final endpoint = session.endpointFor(candidates.single);
        final storage = ref.read(endpointStorageProvider);
        await storage.save(endpoint);
        final collection = await storage.loadCollection();
        if (!mounted) return;
        ref.read(savedEndpointsProvider.notifier).state = collection.endpoints;
        ref.read(endpointProvider.notifier).state = endpoint;
        context.go('/sessions');
        return;
      }
      if (mounted) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text(s.signInApprovedChooseHost)));
        context.go('/devices');
      }
    } on ApiException catch (error) {
      if (mounted) _fail(error.detail, _Card.account);
    } catch (_) {
      if (mounted) _fail(s.cliSignInFailed, _Card.account);
    } finally {
      if (mounted) setState(() => _claiming = false);
    }
  }

  /// What ended the session, said in the phone's language. Only the status
  /// and the relay's error code are shown: no credential ever reaches this
  /// card, the log or the watch context.
  Widget _buildSignOutNotice(ColorScheme colors, AccountSignOut signOut) {
    final s = AppStrings.of(context);
    final localizations = MaterialLocalizations.of(context);
    final at = localizations.formatTimeOfDay(
      TimeOfDay.fromDateTime(signOut.at),
    );
    final answer = [
      if (signOut.status != null) 'HTTP ${signOut.status}',
      ?signOut.code,
    ].join(', ');
    final code = signOut.code ?? '';
    final message = switch (code) {
      'refresh_replayed' => s.signOutReplayedNotice(at),
      'session_revoked' || 'unauthorized' || 'invalid_grant' =>
        s.signOutRevokedNotice(at),
      _ => s.signOutNotice(at, answer),
    };
    final explainCode =
        code == 'refresh_replayed' ||
        code == 'session_revoked' ||
        code == 'unauthorized' ||
        code == 'invalid_grant';
    return Semantics(
      liveRegion: true,
      child: GlassSurface(
        key: const ValueKey('account-sign-out-notice'),
        subtle: true,
        radius: 16,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(12, 10, 4, 10),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Padding(
                padding: const EdgeInsets.only(top: 2),
                child: DshVectorIcon(
                  DshGlyph.infoOutline,
                  color: colors.primary,
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      message,
                      style: TextStyle(color: colors.onSurface, height: 1.4),
                    ),
                    if (explainCode && answer.isNotEmpty) ...[
                      const SizedBox(height: 2),
                      Text(
                        answer,
                        style: TextStyle(
                          fontSize: 12,
                          color: colors.onSurfaceVariant,
                        ),
                      ),
                    ],
                  ],
                ),
              ),
              IconButton(
                tooltip: s.closeNotice,
                onPressed: () => setState(() => _noticeDismissed = true),
                icon: const Icon(Icons.close, size: 18),
              ),
            ],
          ),
        ),
      ),
    );
  }

  /// A QR binding revoked remotely lands here with the same quiet card.
  Widget _buildRevokedNotice(AppStrings s, ColorScheme colors, String name) => Semantics(
    liveRegion: true,
    child: GlassSurface(
      key: const ValueKey('pair-binding-revoked-notice'),
      subtle: true,
      radius: 16,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(12, 10, 4, 10),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Padding(
              padding: const EdgeInsets.only(top: 2),
              child: DshVectorIcon(
                DshGlyph.infoOutline,
                color: KillLaColors.warning,
              ),
            ),
            const SizedBox(width: 10),
            Expanded(
              child: Text(
                s.bindingRevokedBanner(name),
                style: TextStyle(color: colors.onSurface, height: 1.4),
              ),
            ),
            IconButton(
              tooltip: s.closeNotice,
              onPressed: () => ref
                  .read(bindingRevokedProvider.notifier)
                  .state = null,
              icon: const Icon(Icons.close, size: 18),
            ),
          ],
        ),
      ),
    ),
  );

  bool _handleQr(String raw) {
    final login = QrLoginHandoff.tryParseUri(raw);
    final palm = PalmHandoff.tryParse(raw);
    // Read the pairing code without the address rule, so a code that points
    // at an insecure address can be named instead of read as "not a code".
    final pair = PairingInvite.tryParseUri(raw, allowInsecure: true);
    if (login == null && palm == null && pair == null) return false;
    setState(() {
      _scanning = false;
      _error = null;
    });
    if (login != null) {
      _approveQrLogin(login);
    } else if (palm != null) {
      _approvePalmHandoff(palm);
    } else if (!PairingInvite.allowsServer(pair!.serverUrl)) {
      _fail(AppStrings.of(context).pairErrorInsecure, _Card.scan);
    } else {
      _confirmAndClaim(pair, from: _Card.scan);
    }
    return true;
  }

  /// A scanned code names the server that will carry everything this phone
  /// sends from then on. The person confirms that address first; nothing is
  /// sent until they do.
  Future<void> _confirmAndClaim(
    PairingInvite invite, {
    required _Card from,
  }) async {
    if (_claiming) return;
    final s = AppStrings.of(context);
    final host = Uri.tryParse(invite.serverUrl)?.host ?? invite.serverUrl;
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) => Dialog(
        backgroundColor: Colors.transparent,
        child: GlassSurface(
          key: const ValueKey('pair-confirm-dialog'),
          padding: const EdgeInsets.all(20),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                s.connectConfirmQuestion(host),
                style: Theme.of(context).textTheme.titleLarge,
              ),
              const SizedBox(height: 8),
              Text(s.connectConfirmBody),
              const SizedBox(height: 16),
              Wrap(
                children: [
                  TextButton(
                    key: const ValueKey('pair-confirm-cancel'),
                    onPressed: () => Navigator.pop(context),
                    child: Text(s.cancel),
                  ),
                  FilledButton(
                    key: const ValueKey('pair-confirm-connect'),
                    onPressed: () => Navigator.pop(context, true),
                    child: Text(s.connectConfirmAction),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
    if (confirmed != true || !mounted) return;
    await _claim(invite, from: from);
  }

  /// Decode a QR code from a photo in the library, for phones without a usable
  /// camera (or when the desktop QR was saved as a screenshot).
  Future<void> _scanQrPhoto() async {
    if (_claiming || _pickingPhoto) return;
    setState(() {
      _pickingPhoto = true;
      _error = null;
    });
    try {
      final image = await (widget.pickQrPhoto ?? _pickQrPhoto)();
      if (image == null || !mounted) return; // User cancelled the picker.
      final texts = await (widget.readQrPhoto ?? _readQrPhoto)(image);
      if (!mounted || _claiming) return;
      // A photo can hold several codes: prefer the first Kode handoff, which
      // also stops us from submitting more than one claim.
      for (final text in texts) {
        if (_handleQr(text)) return;
      }
      final s = AppStrings.of(context);
      _fail(texts.isEmpty ? s.pairErrorNoQr : s.pairErrorNotKode, _Card.scan);
    } catch (_) {
      if (mounted) _fail(AppStrings.of(context).pairErrorPhotoRead, _Card.scan);
    } finally {
      if (mounted) setState(() => _pickingPhoto = false);
    }
  }

  /// Fill the form from a pairing link on the clipboard. The person still
  /// sends it: the form opens with the three fields ready to be checked.
  Future<void> _pasteLink() async {
    if (_claiming || _pickingPhoto) return;
    final data = await Clipboard.getData(Clipboard.kTextPlain);
    if (!mounted) return;
    final s = AppStrings.of(context);
    final invite = PairingInvite.tryParseUri(data?.text?.trim() ?? '');
    if (invite == null) {
      // Nothing to connect to yet is a nudge, not a problem with anything.
      setState(() => _error = null);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(s.pairErrorNoLink)));
      return;
    }
    setState(() {
      _serverCtrl.text = invite.serverUrl;
      _pairingIdCtrl.text = invite.pairingId;
      _secretCtrl.text = invite.secret;
      _manualExpanded = true;
      _linkFilledIn = true;
      _error = null;
    });
  }

  void _toggleManual() => setState(() {
    _manualExpanded = !_manualExpanded;
    _error = null;
  });

  // Downscale to JPEG: the ZXing reader only decodes standard image formats
  // (not HEIC), and it resizes to 768px anyway before reading the QR code.
  Future<XFile?> _pickQrPhoto() => ImagePicker().pickImage(
    source: ImageSource.gallery,
    maxWidth: 2048,
    maxHeight: 2048,
    imageQuality: 85,
  );

  Future<List<String>> _readQrPhoto(XFile image) async {
    final result = await zx.readBarcodesImagePath(
      image,
      DecodeParams(
        imageFormat: ImageFormat.rgb,
        format: Format.qrCode,
        tryHarder: true,
        tryInverted: true,
        isMultiScan: true,
      ),
    );
    return [
      for (final code in result.codes)
        if (code.isValid && code.text != null && code.text!.isNotEmpty)
          code.text!,
    ];
  }

  @override
  void dispose() {
    _serverCtrl.dispose();
    _pairingIdCtrl.dispose();
    _secretCtrl.dispose();
    super.dispose();
  }

  Future<void> _claim(PairingInvite invite, {required _Card from}) async {
    if (_claiming) return;
    setState(() {
      _claiming = true;
      _claimingCard = from;
      _scanning = false;
      _error = null;
      _serverCtrl.text = invite.serverUrl;
      _pairingIdCtrl.text = invite.pairingId;
      _secretCtrl.text = invite.secret;
    });
    final s = AppStrings.of(context);
    try {
      final endpoint = await (widget.claimPairing ?? ApiClient.claimPairing)(
        invite,
      );
      final client = ApiClient(endpoint);
      if (!await client.healthz()) {
        throw const FormatException('sync server health check failed');
      }
      await client.listSessions();
      try {
        final storage = ref.read(endpointStorageProvider);
        await storage.save(endpoint).timeout(const Duration(seconds: 2));
        ref.read(savedEndpointsProvider.notifier).state =
            (await storage.loadCollection()).endpoints;
      } catch (error) {
        debugPrint(
          '[pair] secure storage failed; using in-memory binding: $error',
        );
      }
      ref.read(endpointProvider.notifier).state = endpoint;
      if (mounted) context.go('/sessions');
    } on ApiException catch (error) {
      if (mounted) _fail(_friendlyApiError(error, s), from);
    } on DioException catch (error) {
      debugPrint('[pair] claim failed: $error');
      if (mounted) _fail(_friendlyNetworkError(error, s), from);
    } catch (error) {
      debugPrint('[pair] claim failed: $error');
      if (mounted) _fail(s.pairErrorFailed('$error'), from);
    } finally {
      if (mounted) setState(() => _claiming = false);
    }
  }

  /// The server field can hold a complete Kode link of any kind, which needs
  /// nothing else; otherwise the three fields all have to be filled.
  bool get _manualReady {
    final server = _serverCtrl.text.trim();
    final fields =
        PairingInvite.allowsServer(server) &&
        _pairingIdCtrl.text.trim().isNotEmpty &&
        _secretCtrl.text.trim().isNotEmpty;
    return fields ||
        PairingInvite.tryParseUri(server) != null ||
        QrLoginHandoff.tryParseUri(server) != null ||
        PalmHandoff.tryParse(server) != null;
  }

  Future<void> _claimManual() async {
    if (_claiming) return;
    if (_handleQr(_serverCtrl.text.trim())) return;
    final serverUrl = _serverCtrl.text.trim().replaceAll(RegExp(r'/+$'), '');
    final pairingId = _pairingIdCtrl.text.trim();
    final secret = _secretCtrl.text.trim();
    if (!PairingInvite.allowsServer(serverUrl)) {
      // Connect stays off until the fields are complete, so this is only for
      // a submit that got past it.
      _fail(
        AppStrings.of(context).pairErrorInsecure,
        _Card.manual,
      );
      return;
    }
    if (serverUrl.isEmpty || pairingId.isEmpty || secret.isEmpty) {
      _fail(AppStrings.of(context).pairErrorIncomplete, _Card.manual);
      return;
    }
    await _claim(
      PairingInvite(serverUrl: serverUrl, pairingId: pairingId, secret: secret),
      from: _Card.manual,
    );
  }

  String _friendlyApiError(ApiException error, AppStrings s) {
    if (error.status == 409 && error.detail.contains('expired')) {
      return s.pairErrorExpired;
    }
    if (error.status == 409 && error.detail.contains('claimed')) {
      return s.pairErrorClaimed;
    }
    if (error.status == 401) return s.pairErrorSecret;
    return s.pairErrorRejected(error.status, error.detail);
  }

  String _friendlyNetworkError(DioException error, AppStrings s) {
    if (error.type == DioExceptionType.connectionTimeout ||
        error.type == DioExceptionType.receiveTimeout) {
      return s.pairErrorTimeout;
    }
    return s.pairErrorUnreachable;
  }

  @override
  Widget build(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final signedIn = ref.watch(accountProvider) != null;
    // A sign-out nobody asked for lands here; say what ended the session.
    final signOut = ref.watch(lastAccountSignOutProvider).valueOrNull;
    final revokedName = ref.watch(bindingRevokedProvider);
    // A sign-in problem goes under the sign-in card. Without that card, since
    // the phone is signed in, it goes under the scan that started the sign-in.
    final accountProblem = _problemCard == _Card.account;
    final besideScan =
        _error != null &&
        !_scanning &&
        (_problemCard == _Card.scan || (accountProblem && signedIn));
    return GlassScaffold(
      appBar: GlassAppBar(title: Text(s.connectTitle)),
      body: SafeArea(
        child: ListView(
          padding: const EdgeInsets.fromLTRB(16, 0, 16, 16),
          children: [
            Text(
              s.connectSubtitle,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(color: colors.onSurfaceVariant),
            ),
            if (signOut?.reason == AccountSignOutReason.refreshRejected &&
                !_noticeDismissed) ...[
              const SizedBox(height: 8),
              _buildSignOutNotice(colors, signOut!),
            ],
            if (revokedName != null) ...[
              const SizedBox(height: 8),
              _buildRevokedNotice(s, colors, revokedName),
            ],
            const SizedBox(height: 12),
            if (_scanning) _buildScanner() else _buildScanCard(context),
            if (besideScan) ...[
              const SizedBox(height: 8),
              _buildProblem(context),
            ],
            const SizedBox(height: 12),
            if (!signedIn) ...[
              _buildAccountCard(context),
              if (_error != null && accountProblem && !_scanning) ...[
                const SizedBox(height: 8),
                _buildProblem(context),
              ],
              _buildEitherOr(context),
            ],
            _buildManualCard(context),
            if (_error != null && _problemCard == _Card.manual) ...[
              const SizedBox(height: 8),
              _buildProblem(context),
            ],
            const SizedBox(height: 16),
            _buildPairingNote(context),
          ],
        ),
      ),
    );
  }

  Widget _buildScanCard(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final busy = _claiming || _pickingPhoto;
    return GlassSurface(
      key: const ValueKey('pair-scan-card'),
      prominent: true,
      radius: 24,
      padding: const EdgeInsets.all(16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(
            s.scanCardTitle,
            style: TextStyle(
              color: colors.onSurface,
              fontSize: 16,
              fontWeight: FontWeight.w700,
            ),
          ),
          const SizedBox(height: 6),
          Text(
            s.scanCardHint,
            style: TextStyle(color: colors.onSurfaceVariant, height: 1.45),
          ),
          const SizedBox(height: 16),
          // The one filled button of the screen.
          FilledButton.icon(
            key: const ValueKey('pair-scan-button'),
            onPressed: busy
                ? null
                : () => setState(() {
                    _scanning = true;
                    _error = null;
                  }),
            style: FilledButton.styleFrom(
              minimumSize: const Size.fromHeight(48),
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(24),
              ),
            ),
            icon: _claiming && _claimingCard == _Card.scan
                ? const SizedBox.square(
                    dimension: 16,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                : const DshVectorIcon(DshGlyph.qrScanOutline, size: 20),
            label: Text(s.scanQrCode),
          ),
          const SizedBox(height: 8),
          // Quiet alternatives to the camera, one under the other when large
          // text leaves no room beside.
          Wrap(
            alignment: WrapAlignment.center,
            spacing: 4,
            children: [
              TextButton.icon(
                key: const ValueKey('pair-photo-action'),
                onPressed: busy ? null : _scanQrPhoto,
                icon: const Icon(Icons.photo_library_outlined, size: 18),
                label: Text(_pickingPhoto ? s.readingPhoto : s.scanFromPhotos),
              ),
              TextButton.icon(
                key: const ValueKey('pair-paste-action'),
                onPressed: busy ? null : _pasteLink,
                icon: const Icon(Icons.content_paste, size: 18),
                label: Text(s.pasteLink),
              ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _buildAccountCard(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    return GlassSurface(
      key: const ValueKey('pair-account-card'),
      child: InkWell(
        onTap: _claiming ? null : () => context.push('/login'),
        child: Padding(
          padding: const EdgeInsets.fromLTRB(16, 12, 12, 12),
          child: Row(
            children: [
              DshVectorIcon(DshGlyph.userOutline, color: colors.primary),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      s.signInForDesktops,
                      style: TextStyle(
                        color: colors.onSurface,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    const SizedBox(height: 2),
                    Text(
                      s.signInForDesktopsHint,
                      style: TextStyle(
                        fontSize: 12,
                        color: colors.onSurfaceVariant,
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(width: 8),
              DshVectorIcon(
                DshGlyph.chevronRight,
                color: colors.onSurfaceVariant,
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildEitherOr(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final line = Expanded(
      child: Divider(color: colors.outline.withValues(alpha: .5)),
    );
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 12),
      child: Row(
        children: [
          line,
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 10),
            child: Text(
              AppStrings.of(context).eitherOr,
              style: TextStyle(fontSize: 12, color: colors.onSurfaceVariant),
            ),
          ),
          line,
        ],
      ),
    );
  }

  Widget _buildManualCard(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    return GlassSurface(
      key: const ValueKey('pair-manual-card'),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          InkWell(
            key: const ValueKey('pair-manual-toggle'),
            onTap: _claiming ? null : _toggleManual,
            child: Padding(
              padding: const EdgeInsets.fromLTRB(16, 12, 12, 12),
              child: Row(
                children: [
                  DshVectorIcon(
                    DshGlyph.editOutline,
                    color: colors.onSurfaceVariant,
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          s.manualEntryTitle,
                          style: TextStyle(
                            color: colors.onSurface,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                        if (!_manualExpanded) ...[
                          const SizedBox(height: 2),
                          Text(
                            s.manualEntryHint,
                            style: TextStyle(
                              fontSize: 12,
                              color: colors.onSurfaceVariant,
                            ),
                          ),
                        ],
                      ],
                    ),
                  ),
                  const SizedBox(width: 8),
                  DshVectorIcon(
                    _manualExpanded ? DshGlyph.chevronUp : DshGlyph.chevronDown,
                    color: colors.onSurfaceVariant,
                  ),
                ],
              ),
            ),
          ),
          // Opens in one motion; with animations off it is simply there.
          AnimatedSize(
            duration: MediaQuery.disableAnimationsOf(context)
                ? const Duration(microseconds: 1)
                : const Duration(milliseconds: 220),
            curve: Curves.easeOutCubic,
            alignment: Alignment.topCenter,
            child: _manualExpanded
                ? _buildManualForm(context)
                : const SizedBox(width: double.infinity),
          ),
        ],
      ),
    );
  }

  Widget _buildManualForm(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    final ready = _manualReady && !_claiming;
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 4, 16, 16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          _input(
            label: s.serverUrlField,
            controller: _serverCtrl,
            hint: 'https://sync.example.com',
            keyboardType: TextInputType.url,
            onChanged: _serverChanged,
          ),
          if (_insecureServer)
            Padding(
              padding: const EdgeInsets.only(bottom: 6),
              child: Text(
                s.pairErrorInsecure,
                key: const ValueKey('pair-insecure-note'),
                style: TextStyle(fontSize: 12, color: colors.error),
              ),
            ),
          _input(
            label: s.pairingIdField,
            controller: _pairingIdCtrl,
            hint: 'pair_…',
            onChanged: (_) => _edited(),
          ),
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 6),
            child: TextField(
              controller: _secretCtrl,
              obscureText: !_showSecret,
              enableSuggestions: false,
              autocorrect: false,
              decoration: InputDecoration(
                labelText: s.secretField,
                hintText: 'kp_…',
                border: const OutlineInputBorder(),
                isDense: true,
                suffixIcon: IconButton(
                  tooltip: _showSecret ? s.hideSecret : s.showSecret,
                  onPressed: () => setState(() => _showSecret = !_showSecret),
                  icon: Icon(
                    _showSecret ? Icons.visibility_off : Icons.visibility,
                  ),
                ),
              ),
              onChanged: (_) => _edited(),
            ),
          ),
          if (_linkFilledIn) ...[
            const SizedBox(height: 4),
            Text(
              s.linkFilledIn,
              style: TextStyle(fontSize: 12, color: colors.onSurfaceVariant),
            ),
          ],
          const SizedBox(height: 8),
          // Tonal: the filled button of the screen stays the scanner's. The
          // colors are named here because the app's FilledButton theme would
          // otherwise paint every tonal button in the accent as well.
          FilledButton.tonal(
            key: const ValueKey('pair-connect-button'),
            style: FilledButton.styleFrom(
              backgroundColor: colors.secondaryContainer,
              foregroundColor: colors.onSecondaryContainer,
            ),
            onPressed: ready ? _claimManual : null,
            child: _claiming && _claimingCard == _Card.manual
                ? const SizedBox.square(
                    dimension: 16,
                    child: CircularProgressIndicator(strokeWidth: 2),
                  )
                : Text(s.connectDevice),
          ),
        ],
      ),
    );
  }

  /// A problem, right under the card whose action raised it.
  Widget _buildProblem(BuildContext context) {
    final s = AppStrings.of(context);
    final colors = Theme.of(context).colorScheme;
    return Container(
      key: const ValueKey('pair-problem'),
      width: double.infinity,
      padding: const EdgeInsets.fromLTRB(12, 6, 4, 6),
      decoration: BoxDecoration(
        color: colors.errorContainer,
        borderRadius: BorderRadius.circular(14),
      ),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Padding(
            padding: const EdgeInsets.only(top: 2),
            child: DshVectorIcon(
              DshGlyph.warningOutline,
              color: colors.onErrorContainer,
            ),
          ),
          const SizedBox(width: 10),
          Expanded(
            child: Text(
              _error!,
              style: TextStyle(color: colors.onErrorContainer, height: 1.4),
            ),
          ),
          IconButton(
            tooltip: s.dismissError,
            onPressed: () => setState(() => _error = null),
            icon: const Icon(Icons.close, size: 18),
          ),
        ],
      ),
    );
  }

  /// What the binding will be able to do, in one quiet line.
  Widget _buildPairingNote(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    final note = TextStyle(
      fontSize: 12,
      color: colors.onSurfaceVariant,
      height: 1.45,
    );
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Padding(
          padding: const EdgeInsets.only(top: 2),
          child: DshVectorIcon(
            DshGlyph.infoOutline,
            color: colors.onSurfaceVariant,
          ),
        ),
        const SizedBox(width: 10),
        Expanded(child: Text(AppStrings.of(context).pairingNote, style: note)),
      ],
    );
  }

  /// A desktop's "sign in with your phone's palm" QR: scan the palm here
  /// and the waiting desktop signs in to the matched account.
  Future<void> _approvePalmHandoff(PalmHandoff handoff) async {
    if (_claiming) return;
    final s = AppStrings.of(context);
    setState(() {
      _claiming = true;
      _claimingCard = _Card.scan;
      _error = null;
    });
    String? error;
    var approved = false;
    try {
      if (!await palmCaptureSupported()) {
        error = s.palmNeedsNewerIos;
        return;
      }
      final client = ref.read(accountClientProvider);
      final config = await client.palmConfig(handoff.relay);
      if (!mounted) return;
      final result = await capturePalm(
        context,
        config.captureUri(),
        enrol: false,
      );
      if (result == null || result.code == 10002) return;
      final sessionId = result.sessionId;
      if (!result.ok || sessionId == null) {
        error = result.friendly;
        return;
      }
      await client.approveHandoff(handoff, sessionId);
      approved = true;
    } on ApiException catch (e) {
      error = e.detail;
    } on DioException catch (_) {
      error = s.accountRelayUnreachable;
    } catch (e) {
      error = '$e';
    } finally {
      if (mounted) {
        setState(() {
          _claiming = false;
          _error = error;
          _problemCard = _Card.scan;
        });
        if (approved) {
          ScaffoldMessenger.of(
            context,
          ).showSnackBar(SnackBar(content: Text(s.computerSigningIn)));
        }
      }
    }
  }

  Widget _buildScanner() {
    final s = AppStrings.of(context);
    return SizedBox(
      height: 400,
      child: ClipRRect(
        borderRadius: BorderRadius.circular(20),
        child: Stack(
          children: [
            ReaderWidget(
              onScan: (result) {
                if (!_scanning || _claiming) return;
                final raw = result.text;
                if (raw == null || raw.isEmpty) return;
                if (!_handleQr(raw)) _fail(s.pairErrorNotKode, _Card.scan);
              },
            ),
            Positioned(
              left: 16,
              right: 16,
              bottom: 12,
              child: GlassSurface(
                padding: const EdgeInsets.all(8),
                child: Column(
                  children: [
                    Text(_error ?? s.alignQrCode, textAlign: TextAlign.center),
                    Wrap(
                      alignment: WrapAlignment.center,
                      spacing: 4,
                      children: [
                        TextButton(
                          // Handing over to the keyboard closes the camera
                          // and opens the form in one step.
                          onPressed: () => setState(() {
                            _scanning = false;
                            _manualExpanded = true;
                            _error = null;
                          }),
                          child: Text(s.enterManually),
                        ),
                        TextButton.icon(
                          onPressed: (_claiming || _pickingPhoto)
                              ? null
                              : _scanQrPhoto,
                          icon: const Icon(
                            Icons.photo_library_outlined,
                            size: 18,
                          ),
                          label: Text(
                            _pickingPhoto ? s.readingPhoto : s.fromPhotos,
                          ),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
            ),
            Positioned(
              top: 8,
              right: 8,
              child: IconButton.filledTonal(
                tooltip: s.closeScanner,
                onPressed: () => setState(() => _scanning = false),
                icon: const Icon(Icons.close),
              ),
            ),
          ],
        ),
      ),
    );
  }

  /// The server field holds an address this phone will not connect to.
  bool get _insecureServer {
    final Uri? parsed;
    try {
      parsed = Uri.tryParse(_serverCtrl.text.trim());
    } catch (_) {
      return false;
    }
    return parsed != null &&
        parsed.scheme == 'http' &&
        parsed.host.isNotEmpty &&
        !PairingInvite.allowInsecurePairing;
  }

  /// Editing a field is the start of fixing what the message was about.
  void _edited() => setState(() => _error = null);

  /// A complete pairing link in the server field fills the other two fields.
  /// It does not send anything: the person still taps Connect.
  void _serverChanged(String value) {
    final invite = PairingInvite.tryParseUri(value.trim());
    setState(() {
      _error = null;
      if (invite == null) {
        _linkFilledIn = false;
        return;
      }
      _serverCtrl.text = invite.serverUrl;
      _pairingIdCtrl.text = invite.pairingId;
      _secretCtrl.text = invite.secret;
      _linkFilledIn = true;
    });
  }

  Widget _input({
    required String label,
    required TextEditingController controller,
    required String hint,
    TextInputType? keyboardType,
    ValueChanged<String>? onChanged,
  }) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 6),
      child: TextField(
        controller: controller,
        keyboardType: keyboardType,
        onChanged: onChanged,
        autocorrect: false,
        decoration: InputDecoration(
          labelText: label,
          hintText: hint,
          border: const OutlineInputBorder(),
          isDense: true,
        ),
      ),
    );
  }
}
