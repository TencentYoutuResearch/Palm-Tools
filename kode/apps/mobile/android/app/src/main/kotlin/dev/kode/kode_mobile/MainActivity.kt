package dev.kode.kode_mobile

import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel

class MainActivity : FlutterActivity() {
    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        // Answers the same questions about the app as the iOS AppDelegate.
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "kode/app")
            .setMethodCallHandler { call, result ->
                when (call.method) {
                    "appVersion" -> result.success(appVersion())
                    else -> result.notImplemented()
                }
            }
    }

    // What this package carries, as the build stamped it into the manifest.
    @Suppress("DEPRECATION")
    private fun appVersion(): Map<String, String> {
        val info = packageManager.getPackageInfo(packageName, 0)
        return mapOf(
            "version" to info.versionName.orEmpty(),
            "build" to info.versionCode.toString()
        )
    }
}
