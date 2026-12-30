import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/api/api_client.dart';
import 'package:kode_mobile/src/protocol/pa.dart';
import 'package:kode_mobile/src/protocol/protocol.dart';
import 'package:kode_mobile/src/state/pa_providers.dart';
import 'package:kode_mobile/src/state/providers.dart';

/// Direct-state desktop whose PA identity (name/avatar/wallpaper) is stable.
class _HostApi extends ApiClient {
  _HostApi(String host)
    : _host = host,
      super(
        Endpoint(
          serverUrl: 'https://$host.example',
          token: 'fixture',
          deviceId: host,
          deviceName: host,
        ),
      );

  final String _host;

  @override
  Future<PaStateResponse> getPaState() async => PaStateResponse.fromJson({
    'name': 'PA of $_host',
    'avatar': 'gallery/混元娘',
    'background_display': 'still',
    'pa_state': {'primary_device_id': _host},
  });

  @override
  Future<PaConfigInfo> getPaConfig() async => PaConfigInfo.fromJson({
    'name': 'PA of $_host',
    'avatar': 'gallery/混元娘',
    'background_display': 'still',
  });
}

void main() {
  test(
    'switching desktop host drops the previous PA identity immediately',
    () async {
      final current = StateProvider<ApiClient>((ref) => _HostApi('host-a'));
      final container = ProviderContainer(
        overrides: [
          apiClientProvider.overrideWith((ref) => ref.watch(current)),
        ],
      );
      addTearDown(container.dispose);
      final identity = container.listen(paIdentityProvider, (_, _) {});
      addTearDown(identity.close);

      await container.read(paStateProvider.future);
      expect(identity.read().name, 'PA of host-a');
      expect(identity.read().avatar, 'gallery/混元娘');

      final notifier = container.read(paStateProvider.notifier);
      notifier.clearActiveSessionCursor();
      expect(identity.read().name, 'PA of host-a');
      notifier.applyConfigIdentity(PaConfigInfo.fromJson({'name': 'Updated'}));
      expect(identity.read().name, 'Updated');

      container.read(current.notifier).state = _HostApi('host-b');
      // AsyncLoading retains the previous AsyncValue, but identity must not.
      expect(identity.read().name, defaultPaName);
      expect(identity.read().avatar, isNull);
      expect(identity.read().backgroundImage, isNull);

      await container.read(paStateProvider.future);
      expect(identity.read().name, 'PA of host-b');
      expect(identity.read().avatar, 'gallery/混元娘');
      expect(identity.read().backgroundEnabled, isTrue);
    },
  );
}
