plugins {
    id("com.android.application")
    // The Flutter Gradle Plugin must be applied after the Android and Kotlin Gradle plugins.
    id("dev.flutter.flutter-gradle-plugin")
}

// Every build gets its own version code and the name of its release, instead of
// the `+0` and the name in pubspec.yaml. The scripts run while Gradle configures
// the project, which is also when the Flutter plugin reads the version code to
// number split APKs.
//
// A script says on stderr why it refused a value; that text is the error.
fun tool(name: String): String {
    val output = providers.exec {
        commandLine("sh", layout.projectDirectory.file("../../tool/$name").asFile.absolutePath)
        isIgnoreExitValue = true
    }
    check(output.result.get().exitValue == 0) {
        "tool/$name failed: ${output.standardError.asText.get().trim()}"
    }
    return output.standardOutput.asText.get().trim()
}

val kodeBuildNumber = tool("build_number.sh").toInt()
val kodeVersionName = tool("version_name.sh")

android {
    namespace = "dev.kode.kode_mobile"
    compileSdk = flutter.compileSdkVersion
    ndkVersion = flutter.ndkVersion

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    defaultConfig {
        // TODO: Specify your own unique Application ID (https://developer.android.com/studio/build/application-id.html).
        applicationId = "dev.kode.kode_mobile"
        // You can update the following values to match your application needs.
        // For more information, see: https://flutter.dev/to/review-gradle-config.
        minSdk = flutter.minSdkVersion
        targetSdk = flutter.targetSdkVersion
        // Every build takes its own version code and the name of its release.
        versionCode = kodeBuildNumber
        versionName = kodeVersionName
    }

    buildTypes {
        release {
            // TODO: Add your own signing config for the release build.
            // Signing with the debug keys for now, so `flutter run --release` works.
            signingConfig = signingConfigs.getByName("debug")
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17
    }
}

flutter {
    source = "../.."
}
