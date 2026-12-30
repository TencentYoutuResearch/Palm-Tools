import 'package:flutter/material.dart';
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

  test(
    'PA DTOs parse a custom portrait, gallery avatar and wallpaper together',
    () {
      const avatarId = 'abcdef0123456789abcdef0123456789';
      final json = <String, dynamic>{
        'name': '智姬',
        'avatar': 'gallery/混元娘',
        'avatar_image': {'id': avatarId, 'mime': 'image/png'},
        'background_display': 'still',
        'background_image': {'id': id, 'mime': 'image/webp'},
        'sop_rules_count': 4,
      };
      final config = PaConfigInfo.fromJson(json);
      expect(config.name, '智姬');
      expect(config.avatar, 'gallery/混元娘');
      expect(config.avatarImage?.id, avatarId);
      expect(config.backgroundImage?.id, id);
      expect(config.backgroundEnabled, isTrue);
      expect(config.sopRulesCount, 4);
      expect(
        paGalleryAsset('gallery/混元娘', scene: true),
        'assets/gallery/混元娘/background.webp',
      );

      final state = PaStateResponse.fromJson({
        ...json,
        'pa_state': {'primary_device_id': 'primary'},
      }).paState;
      expect(state.name, '智姬');
      expect(state.avatarImage?.id, avatarId);
      expect(state.backgroundImage?.id, id);
      expect(state.backgroundEnabled, isTrue);

      // An off toggle and an inline portrait must not resurrect a wallpaper.
      final inline = PaConfigInfo.fromJson({
        'name': '智姬',
        'avatar_image': 'data:image/png;base64,YQ==',
        'background_display': 'off',
      });
      expect(inline.avatar, 'data:image/png;base64,YQ==');
      expect(inline.avatarImage, isNull);
      expect(inline.backgroundEnabled, isFalse);
      expect(paGalleryAsset(inline.avatar), isNull);
    },
  );

  testWidgets('PaScene paints the bundled gallery wallpaper unless disabled', (
    tester,
  ) async {
    const identity = (
      name: '智姬',
      avatar: 'gallery/混元娘' as String?,
      avatarImage: null as SessionImageRef?,
      backgroundImage: null as SessionImageRef?,
      backgroundEnabled: true,
      sopRulesCount: 0,
    );
    await tester.pumpWidget(const MaterialApp(home: PaScene(identity)));
    final image = tester.widget<Image>(find.byType(Image));
    expect(
      (image.image as AssetImage).assetName,
      'assets/gallery/混元娘/background.webp',
    );
    await tester.pumpWidget(
      const MaterialApp(
        home: PaScene((
          name: '智姬',
          avatar: 'gallery/混元娘' as String?,
          avatarImage: null as SessionImageRef?,
          backgroundImage: null as SessionImageRef?,
          backgroundEnabled: false,
          sopRulesCount: 0,
        )),
      ),
    );
    expect(find.byType(Image), findsNothing);
  });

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
