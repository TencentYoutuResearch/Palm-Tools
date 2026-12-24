plugins {
    id("com.android.application")
    // The Flutter Gradle Plugin must be applied after the Android and Kotlin Gradle plugins.
    id("dev.flutter.flutter-gradle-plugin")
}

// Every build gets its own version code instead of the `+1` in pubspec.yaml.
// The script runs while Gradle configures the project, which is also when the
// Flutter plugin reads the version code to number split APKs.
val kodeBuildNumber = providers.exec {
    commandLine("sh", layout.projectDirectory.file("../../tool/build_number.sh").asFile.absolutePath)
    // The script says on stderr why it refused a number; that text is the error.
    isIgnoreExitValue = true
}.let { output ->
    val exitValue = output.result.get().exitValue
    check(exitValue == 0) {
        "tool/build_number.sh failed: ${output.standardError.asText.get().trim()}"
    }
    output.standardOutput.asText.get().trim().toInt()
}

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
        // Every build takes its own version code; the name stays Flutter's.
        versionCode = kodeBuildNumber
        versionName = flutter.versionName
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
