import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/pa.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/state/pa_providers.dart';
import 'package:kode_mobile/src/state/providers.dart';
import 'package:kode_mobile/src/ui/pa/pa_entry_card.dart';

const id = '0123456789abcdef0123456789abcdef';

class _Relay extends ApiClient {
  _Relay()
    : super(
        Endpoint(
          serverUrl: 'https://relay.example',
          token: 'fixture',
          deviceId: 'secondary',
          deviceName: 'Secondary',
          serverKind: Endpoint.relayKind,
        ),
      );

  @override
  Future<PaStateResponse> getPaState() async => PaStateResponse.fromJson({
    'pa_state': {'primary_device_id': 'primary', 'name': 'PA'},
  });

  @override
  Future<PaConfigInfo> getPaConfig() async => PaConfigInfo.fromJson({
    'name': 'Nova',
    'avatar': 'gallery/Kode娘',
    'avatar_image': 'https://desktop.invalid/api/v1/images/$id',
    'background_image': {'id': id, 'mime': 'image/webp'},
  });
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  test(
    'relay config restores identity and routes artwork to the primary',
    () async {
      final container = ProviderContainer(
        overrides: [apiClientProvider.overrideWithValue(_Relay())],
      );
      addTearDown(container.dispose);
      await container.read(paStateProvider.future);
      final sub = container.listen(paIdentityProvider, (_, _) {});
      addTearDown(sub.close);
      await container.read(paConfigProvider.future);
      final identity = sub.read();
      expect(identity.name, 'Nova');
      expect(identity.avatarImage?.id, id);
      expect(identity.avatarImage?.deviceId, 'primary');
      expect(identity.backgroundImage?.deviceId, 'primary');
    },
  );

  test(
    'direct state keeps scene policy and inline artwork through runtime changes',
    () {
      final state = PaStateResponse.fromJson({
        'name': 'Nova',
        'avatar_image': 'data:image/png;base64,YQ==',
        'background_display': 'off',
        'pa_state': {'model': 'a'},
      }).paState.copyWith(model: 'b');
      expect(state.name, 'Nova');
      expect(state.avatar, 'data:image/png;base64,YQ==');
      expect(state.backgroundEnabled, isFalse);
      expect(paGalleryAsset('gallery/../bad'), isNull);
    },
  );

  test('packaged PA stills match the desktop gallery', () async {
    for (final name in [
      'Claude',
      'DeepSeek',
      'GLM',
      'GPT',
      'Gemini',
      'Grok',
      'Kimi',
      'Kode',
      'MiniMax',
      'Qwen',
      '混元',
      '豆包',
    ]) {
      for (final scene in [false, true]) {
        final asset = paGalleryAsset('gallery/$name娘', scene: scene)!;
        expect((await rootBundle.load(asset)).lengthInBytes, greaterThan(100));
      }
    }
  });
}
