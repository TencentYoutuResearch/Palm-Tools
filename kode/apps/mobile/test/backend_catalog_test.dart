import 'package:flutter_test/flutter_test.dart';
import 'package:kode_mobile/src/protocol/session_setup.dart';

void main() {
  test('one row per backend, with runtime routes kept off the UI', () {
    final catalogue = BackendCatalogue.fromJson({
      'home': '/Users/demo',
      'backends': [
        {
          'key': 'codebuddy',
          'display_name': 'codebuddy',
          'enabled': true,
          'model_flag': '--model',
          'routes': [
            {'runtime': 'dsh', 'key': 'kode-codebuddy'},
            {'runtime': 'gui', 'key': 'codebuddy'},
          ],
        },
        {
          'key': 'tclaude',
          'display_name': 'tclaude',
          'enabled': true,
          'model_flag': '--model',
          'routes': [
            {'runtime': 'gui', 'key': 'tclaude'},
          ],
        },
        {'key': 'disabled', 'display_name': 'disabled', 'enabled': false},
      ],
    });

    expect(catalogue.backends.map((row) => row.key), [
      'codebuddy',
      'tclaude',
    ]);
    for (final backend in catalogue.backends) {
      expect(backend.key.contains(':'), isFalse);
      expect(backend.label.contains('·'), isFalse);
      expect(backend.key.startsWith('builtin-'), isFalse);
      expect(backend.modelFlag, '--model');
    }
    expect(catalogue.home, '/Users/demo');
  });
}
