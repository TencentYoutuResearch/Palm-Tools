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
import '../../protocol/protocol.dart';
import '../../state/providers.dart';
import '../../storage/account_signout_log.dart';
import '../theme.dart';
import '../glass.dart';
import '../palm/palm_capture_screen.dart';

/// Picks a photo for QR decoding; injectable so widget tests never touch the
/// platform gallery.
typedef QrPhotoPicker = Future<XFile?> Function();

/// Returns the text of every valid QR code found in [image].
typedef QrPhotoReader = Future<List<String>> Function(XFile image);

class PairScreen extends ConsumerStatefulWidget {
  const PairScreen({
    super.key,
    this.openScanner = false,
    this.pendingLogin,
    @visibleForTesting this.pickQrPhoto,
    @visibleForTesting this.readQrPhoto,
  });

  final bool openScanner;
  final QrLoginHandoff? pendingLogin;
  final QrPhotoPicker? pickQrPhoto;
  final QrPhotoReader? readQrPhoto;

  @override
  ConsumerState<PairScreen> createState() => _PairScreenState();
}

class _PairScreenState extends ConsumerState<PairScreen> {
  static const _noQrError = 'No QR code found in the selected photo.';
  static const _notKodeQrError = 'Scan a Kode pairing or sign-in QR code.';
  static const _photoReadError =
      'Could not read a QR code from that photo. Try another image.';

  bool _scanning = false;
  bool _claiming = false;
  bool _pickingPhoto = false;
  bool _showSecret = false;
  String? _error;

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

  Future<void> _approveQrLogin(QrLoginHandoff handoff) async {
    if (_claiming) return;
    final account = ref.read(accountProvider);
    if (account == null ||
        AccountClient.normalizeServerUrl(account.serverUrl) !=
            handoff.relayUrl) {
      context.push('/login', extra: handoff);
      return;
    }
    setState(() {
      _claiming = true;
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
                  'Approve sign-in for "${handoff.deviceName ?? 'Kode CLI'}"?',
                  style: Theme.of(context).textTheme.titleLarge,
                ),
                const SizedBox(height: 8),
                Text(handoff.relayUrl),
                const SizedBox(height: 16),
                Wrap(
                  children: [
                    TextButton(
                      onPressed: () => Navigator.pop(context),
                      child: const Text('Cancel'),
                    ),
                    FilledButton(
                      onPressed: () => Navigator.pop(context, true),
                      child: const Text('Approve sign-in'),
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
        throw const FormatException(
          'Your account session changed. Sign in and scan again.',
        );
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
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(
            content: Text(
              'Sign-in approved. Select your host when it appears in Devices.',
            ),
          ),
        );
        context.go('/devices');
      }
    } on ApiException catch (error) {
      if (mounted) setState(() => _error = error.detail);
    } catch (_) {
      if (mounted) {
        setState(
          () => _error =
              'Could not complete CLI sign-in. Check the relay and host.',
        );
      }
    } finally {
      if (mounted) setState(() => _claiming = false);
    }
  }

  Widget _buildSignOutNotice(ColorScheme colors, AccountSignOut signOut) {
    final localizations = MaterialLocalizations.of(context);
    final at = localizations.formatTimeOfDay(
      TimeOfDay.fromDateTime(signOut.at),
    );
    final answer = [
      if (signOut.status != null) 'HTTP ${signOut.status}',
      ?signOut.code,
    ].join(', ');
    return Text(
      'Kode signed this phone out at $at because the account session ended'
      '${answer.isEmpty ? '' : ' ($answer)'}. Sign in to see your desktops '
      'again.',
      key: const ValueKey('account-sign-out-notice'),
      style: TextStyle(color: colors.onSurfaceVariant),
    );
  }

  bool _handleQr(String raw) {
    final login = QrLoginHandoff.tryParseUri(raw);
    final palm = PalmHandoff.tryParse(raw);
    final pair = PairingInvite.tryParseUri(raw);
    if (login == null && palm == null && pair == null) return false;
    setState(() => _scanning = false);
    if (login != null) {
      _approveQrLogin(login);
    } else if (palm != null) {
      _approvePalmHandoff(palm);
    } else {
      _claim(pair!);
    }
    return true;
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
      setState(() => _error = texts.isEmpty ? _noQrError : _notKodeQrError);
    } catch (_) {
      if (mounted) setState(() => _error = _photoReadError);
    } finally {
      if (mounted) setState(() => _pickingPhoto = false);
    }
  }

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

  Future<void> _claim(PairingInvite invite) async {
    if (_claiming) return;
    setState(() {
      _claiming = true;
      _scanning = false;
      _error = null;
      _serverCtrl.text = invite.serverUrl;
      _pairingIdCtrl.text = invite.pairingId;
      _secretCtrl.text = invite.secret;
    });
    try {
      final endpoint = await ApiClient.claimPairing(invite);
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
      if (mounted) {
        setState(() => _error = _friendlyApiError(error));
      }
    } on DioException catch (error) {
      if (mounted) {
        setState(() => _error = _friendlyNetworkError(error));
      }
    } catch (error) {
      if (mounted) {
        setState(() => _error = 'Could not pair with the sync server.\n$error');
      }
    } finally {
      if (mounted) setState(() => _claiming = false);
    }
  }

  Future<void> _claimManual() async {
    if (_handleQr(_serverCtrl.text.trim())) return;
    final serverUrl = _serverCtrl.text.trim().replaceAll(RegExp(r'/+$'), '');
    final pairingId = _pairingIdCtrl.text.trim();
    final secret = _secretCtrl.text.trim();
    final parsed = Uri.tryParse(serverUrl);
    if (parsed == null ||
        (parsed.scheme != 'http' && parsed.scheme != 'https') ||
        parsed.host.isEmpty ||
        pairingId.isEmpty ||
        secret.isEmpty) {
      setState(() {
        _error =
            'Paste a pairing link, or enter the server URL, pairing ID, and one-time secret.';
      });
      return;
    }
    await _claim(
      PairingInvite(serverUrl: serverUrl, pairingId: pairingId, secret: secret),
    );
  }

  String _friendlyApiError(ApiException error) {
    if (error.status == 409 && error.detail.contains('expired')) {
      return 'This pairing code has expired. Create a new code on the desktop and scan again.';
    }
    if (error.status == 409 && error.detail.contains('claimed')) {
      return 'This pairing code has already been used. Create a new code on the desktop.';
    }
    if (error.status == 401) {
      return 'The one-time secret is invalid. Scan the latest code shown on the desktop.';
    }
    return 'Pairing was rejected (${error.status}).\n${error.detail}';
  }

  String _friendlyNetworkError(DioException error) {
    if (error.type == DioExceptionType.connectionTimeout ||
        error.type == DioExceptionType.receiveTimeout) {
      return 'The sync server timed out. Check its public URL and TLS configuration.';
    }
    return 'Cannot reach the sync server. Check that its HTTPS URL is public and the deployment is running.';
  }

  @override
  Widget build(BuildContext context) {
    final colors = Theme.of(context).colorScheme;
    // A sign-out nobody asked for lands here; say what ended the session.
    final signOut = ref.watch(lastAccountSignOutProvider).valueOrNull;
    return GlassScaffold(
      appBar: GlassAppBar(title: const Text('Pair with kode')),
      body: SafeArea(
        child: ListView(
          padding: const EdgeInsets.all(16),
          children: [
            if (_scanning) _buildScanner() else _buildScanCard(colors),
            const SizedBox(height: 8),
            TextButton.icon(
              onPressed: _claiming ? null : () => context.push('/login'),
              icon: const Icon(Icons.account_circle_outlined),
              label: const Text('Sign in with a Kode account instead'),
            ),
            if (signOut?.reason == AccountSignOutReason.refreshRejected) ...[
              const SizedBox(height: 8),
              _buildSignOutNotice(colors, signOut!),
            ],
            const SizedBox(height: 8),
            TextButton.icon(
              onPressed: _claiming
                  ? null
                  : () async {
                      final data = await Clipboard.getData(
                        Clipboard.kTextPlain,
                      );
                      if (!mounted) return;
                      final invite = PairingInvite.tryParseUri(
                        data?.text?.trim() ?? '',
                      );
                      setState(() {
                        if (invite == null) {
                          _error = 'Copy a Kode pairing link first.';
                          return;
                        }
                        _serverCtrl.text = invite.serverUrl;
                        _pairingIdCtrl.text = invite.pairingId;
                        _secretCtrl.text = invite.secret;
                        _error = null;
                      });
                    },
              icon: const Icon(Icons.content_paste),
              label: const Text('Paste link'),
            ),
            const SizedBox(height: 20),
            Text(
              'Paste a Kode link or enter a pairing code',
              style: TextStyle(
                color: colors.primary,
                fontWeight: FontWeight.w700,
                fontSize: 16,
              ),
            ),
            const SizedBox(height: 8),
            GlassSurface(
              padding: const EdgeInsets.all(12),
              child: Column(
                children: [
                  _input(
                    label: 'Server URL or Kode link',
                    controller: _serverCtrl,
                    hint: 'https://sync.example.com',
                    keyboardType: TextInputType.url,
                    onChanged: (value) {
                      final invite = PairingInvite.tryParseUri(value.trim());
                      if (invite == null) return;
                      setState(() {
                        _serverCtrl.text = invite.serverUrl;
                        _pairingIdCtrl.text = invite.pairingId;
                        _secretCtrl.text = invite.secret;
                        _error = null;
                      });
                    },
                  ),
                  _input(
                    label: 'Pairing ID',
                    controller: _pairingIdCtrl,
                    hint: 'pair_…',
                  ),
                  Padding(
                    padding: const EdgeInsets.symmetric(vertical: 6),
                    child: TextField(
                      controller: _secretCtrl,
                      obscureText: !_showSecret,
                      enableSuggestions: false,
                      autocorrect: false,
                      decoration: InputDecoration(
                        labelText: 'One-time secret',
                        hintText: 'kp_…',
                        border: const OutlineInputBorder(),
                        isDense: true,
                        suffixIcon: IconButton(
                          tooltip: _showSecret ? 'Hide secret' : 'Show secret',
                          onPressed: () =>
                              setState(() => _showSecret = !_showSecret),
                          icon: Icon(
                            _showSecret
                                ? Icons.visibility_off
                                : Icons.visibility,
                          ),
                        ),
                      ),
                    ),
                  ),
                ],
              ),
            ),
            if (_error != null && !_scanning) ...[
              const SizedBox(height: 10),
              Container(
                padding: const EdgeInsets.all(12),
                decoration: BoxDecoration(
                  color: KillLaColors.danger.withValues(alpha: 0.12),
                  border: const Border(
                    left: BorderSide(color: KillLaColors.danger, width: 4),
                  ),
                ),
                child: Text(
                  _error!,
                  style: const TextStyle(
                    color: KillLaColors.danger,
                    fontWeight: FontWeight.w700,
                    height: 1.4,
                  ),
                ),
              ),
            ],
            const SizedBox(height: 14),
            FilledButton.icon(
              onPressed: _claiming ? null : _claimManual,
              icon: _claiming
                  ? const SizedBox(
                      width: 16,
                      height: 16,
                      child: CircularProgressIndicator(
                        strokeWidth: 2,
                        color: Color(0xFF07100B),
                      ),
                    )
                  : const Icon(Icons.link, size: 18),
              label: Text(_claiming ? 'Pairing…' : 'Pair device'),
            ),
            _buildPermissionCard(colors),
          ],
        ),
      ),
    );
  }

  Widget _buildScanCard(ColorScheme colors) {
    return GlassSurface(
      padding: const EdgeInsets.all(16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(
            'Scan a Kode QR code',
            style: TextStyle(
              color: colors.primary,
              fontSize: 16,
              fontWeight: FontWeight.w700,
            ),
          ),
          const SizedBox(height: 6),
          Text(
            'On the desktop, open Command Palette (⌘P) → “Show Pairing QR…”. The code expires after two minutes and can be used once.',
            style: TextStyle(color: colors.onSurfaceVariant, height: 1.45),
          ),
          const SizedBox(height: 12),
          FilledButton.icon(
            onPressed: (_claiming || _pickingPhoto)
                ? null
                : () => setState(() => _scanning = true),
            icon: const Icon(Icons.qr_code_scanner),
            label: const Text('Open camera'),
          ),
          const SizedBox(height: 6),
          OutlinedButton.icon(
            onPressed: (_claiming || _pickingPhoto) ? null : _scanQrPhoto,
            icon: const Icon(Icons.photo_library_outlined),
            label: Text(
              _pickingPhoto ? 'Reading photo…' : 'Choose from photos',
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildPermissionCard(ColorScheme colors) {
    return Padding(
      padding: const EdgeInsets.all(12),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Icon(Icons.lock_outline, size: 20, color: colors.onSurfaceVariant),
          const SizedBox(width: 10),
          Expanded(
            child: Text(
              'This binding can read synced sessions and send messages to them. The desktop remains the only executor, and offline messages are not queued.',
              style: TextStyle(color: colors.onSurfaceVariant, height: 1.45),
            ),
          ),
        ],
      ),
    );
  }

  /// A desktop's "sign in with your phone's palm" QR: scan the palm here
  /// and the waiting desktop signs in to the matched account.
  Future<void> _approvePalmHandoff(PalmHandoff handoff) async {
    if (_claiming) return;
    setState(() {
      _claiming = true;
      _error = null;
    });
    String? error;
    var approved = false;
    try {
      if (!await palmCaptureSupported()) {
        error = 'Palm scanning needs iOS 16.4 or later on this phone.';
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
      error = 'Cannot reach the account relay. Check your network.';
    } catch (e) {
      error = '$e';
    } finally {
      if (mounted) {
        setState(() {
          _claiming = false;
          _error = error;
        });
        if (approved) {
          ScaffoldMessenger.of(context).showSnackBar(
            const SnackBar(content: Text('Your computer is signing in.')),
          );
        }
      }
    }
  }

  Widget _buildScanner() {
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
                if (!_handleQr(raw)) {
                  setState(() => _error = _notKodeQrError);
                }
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
                    Text(
                      _error ?? 'Align the Kode QR code inside the frame',
                      textAlign: TextAlign.center,
                    ),
                    Row(
                      mainAxisAlignment: MainAxisAlignment.spaceEvenly,
                      children: [
                        TextButton(
                          onPressed: () => setState(() => _scanning = false),
                          child: const Text('Enter manually'),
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
                            _pickingPhoto ? 'Reading photo…' : 'From photos',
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
                tooltip: 'Close scanner',
                onPressed: () => setState(() => _scanning = false),
                icon: const Icon(Icons.close),
              ),
            ),
          ],
        ),
      ),
    );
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
