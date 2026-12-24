import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
}

// The Play upload key, from the gitignored keystore.properties at the repo root.
val uploadKey = rootProject.file("keystore.properties").takeIf { it.exists() }
    ?.let { f -> Properties().apply { f.inputStream().use(::load) } }

// Version stamped by android-app-dev's build (scripts/build-gradle.sh, or tools/warm-builder.sh, writes
// app/version.properties, gitignored): PowApps compares versionCode with the store's <project>.ver sidecar to offer
// updates. It reaches the manifest only (androidComponents at the end), never BuildConfig.

android {
    namespace = "dev.omalauncher"
    compileSdk = 37

    defaultConfig {
        // PowOS: our own app id, so it installs next to Omalauncher from the Play Store.
        applicationId = "com.powos.app"
        // minSdk 30: the engine's native code needs API 30 (memfd_create).
        minSdk = 30
        // targetSdk 28: Android lets only apps targeting <= 28 execute files from their own data dir (W^X),
        // which running the PowOS rootfs without proot needs (the engine's lotfix-run). Consequence:
        // side-loaded, not on the Play Store. (Omalauncher targets 37 and runs proot from its APK instead.)
        targetSdk = 28
        // The real version is set per variant output from version.properties (androidComponents at the end, read lazily
        // so a new stamp doesn't invalidate the configuration cache).
        versionCode = 1
        versionName = "dev"
        ndk { abiFilters += "arm64-v8a" }
    }

    // aidl: SystemUI's recents provider interfaces (src/main/aidl: ILauncherProxy, ISystemUiProxy).
    buildFeatures {
        // No BuildConfig: AGP writes each build's versionCode into it, and a new one per build recompiled what reads it.
        // The app reads its version and debuggability at runtime (AppVersion.kt).
        buildConfig = false
        aidl = true
    }

    externalNativeBuild {
        cmake { path = file("src/main/cpp/CMakeLists.txt") }
    }

    packaging {
        jniLibs {
            // Extract .so files to nativeLibraryDir: proot is exec'd from there.
            useLegacyPackaging = true
            keepDebugSymbols += listOf("**/libproot.so", "**/libproot-loader.so")
        }
    }

    // android.util.Log and friends are no-ops in JVM tests instead of throwing.
    testOptions { unitTests.isReturnDefaultValues = true }

    // No lint inside the APK build: it runs for every build that isn't debuggable, and its one error is the targetSdk 28
    // chosen above (side-loaded, never on the Play Store).
    lint { checkReleaseBuilds = false }

    signingConfigs {
        create("release") {
            uploadKey?.let {
                storeFile = rootProject.file(it.getProperty("storeFile"))
                storePassword = it.getProperty("storePassword")
                keyAlias = it.getProperty("keyAlias")
                keyPassword = it.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        // The build every device gets (assembleDebug: the debug key, not minified) - but never a debuggable app: Android
        // compiles no code of one ("verify" whatever is asked) and checks each JNI call, so all of PowOS's Kotlin ran
        // interpreted on every phone until 12-24. What that flag gave: page devtools (ShellHost turns them on), run-as.
        debug {
            isDebuggable = false
        }
        release {
            // Shrinks the APK and drops what the app doesn't use, like the owl module's unused parts.
            isMinifyEnabled = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = signingConfigs.getByName(if (uploadKey != null) "release" else "debug")
        }
    }
}

// The launcher's web UI (the repo's shell/, see shell/DESIGN.md), shipped as assets/shell: the copy the app falls back
// to under the user's own files. Plain files, copied as they are, and beside them (js-built/) each module compiled ahead
// by prep-app.sh (shell/dev/compile.mjs), served only for exactly the source it was made from (ShellCompiled.kt).
val shellAssets = layout.buildDirectory.dir("generated/shell-assets").get().asFile
val copyShell by tasks.registering(Sync::class) {
    from(rootProject.file("../../../shell")) { exclude("DESIGN.md", "dev/**", "push.sh", "node_modules/**", "package.json", "package-lock.json", "tsconfig.json", ".gitignore") }
    // Its build commit ("<commit time> <sha>", written by build-app.sh): the app serves this shell or the shipped
    // layer, whichever is newer (shell/ShellHost.kt ShellSource).
    from(rootProject.file("app/shell-build.txt"))
    from(rootProject.file("app/shell-js")) { into("js-built") }
    into(shellAssets.resolve("shell"))
}
android.sourceSets.getByName("main").assets.srcDir(shellAssets)
tasks.named("preBuild") { dependsOn(copyShell) }

// PowTerm's terminal glue, built from PowTerm's own repo (android-app-dev/projects/powterm), not copied here: its
// RemoteSessionBridge lets Termux's TerminalView draw a byte stream that isn't its own pty (the shell's terminals,
// shell/ShellTermViews.kt). Termux's view and emulator come at PowTerm's version (libs termux-terminal). The APK is
// built by android-app-dev's builder (build-app.sh), which mounts that repo beside this one; POWTERM_SRC overrides.
val powtermJava: File =
    System.getenv("POWTERM_SRC")?.let(::File)
        ?: sequenceOf(rootDir, rootDir.canonicalFile)
            .flatMap { generateSequence(it) { d -> d.parentFile } }
            .flatMap { sequenceOf(File(it, "android-app-dev/projects/powterm"), File(it, "Projects/android-app-dev/projects/powterm")) }
            .map { File(it, "app/src/main/java") }
            .firstOrNull { File(it, "com/termux/terminal/RemoteSessionBridge.java").isFile }
        ?: error("PowTerm's source (android-app-dev/projects/powterm) not found above $rootDir: set POWTERM_SRC")
android.sourceSets.getByName("main").java.srcDir(powtermJava)

// PowOS apps the APK ships (the repo's apps/bundled.list) and the no-root services' starter, staged by build-app.sh in
// bundled-apps/ (apps/build.sh just before): assets/apps/<app id>/{powos-app.json, ui/, module.wasm} - the launcher's
// own apps on a phone without root, where no `powos app install` runs (shell/LocalApps.kt), versioned with the APK -
// and assets/powos-noroot-services (lib/apps, run in the PowOS image by linux/EngineServices.kt). Inside this project,
// not the repo's apps/: the warm builder mirrors only app/ and shell/ (tools/warm-builder.sh), and from there the APK
// shipped none of them (11-10). build-app.sh checks the APK has each.
val appsAssets = layout.buildDirectory.dir("generated/apps-assets").get().asFile
val copyApps by tasks.registering(Sync::class) {
    from(file("bundled-apps"))
    into(appsAssets)
}
android.sourceSets.getByName("main").assets.srcDir(appsAssets)
tasks.named("preBuild") { dependsOn(copyApps) }

composeCompiler {
    stabilityConfigurationFiles.add(rootProject.layout.projectDirectory.file("app/compose-stability.conf"))
}

dependencies {
    implementation(libs.androidx.activity.compose)
    // Web message listeners: the shell page's native objects, to its own top frame only (shell/ShellOrigin.kt).
    implementation(libs.androidx.webkit)
    // Health Connect: the health central (shell/HealthConnectBridge.kt, apps/health) reads what the wearables' apps wrote.
    implementation(libs.androidx.health.connect)
    implementation(libs.compose.runtime)
    implementation(libs.compose.foundation)
    implementation(libs.compose.ui)
    implementation(libs.commons.compress)
    implementation(libs.androidsvg)
    // Live Text's on-device reader: ML Kit's bundled Latin model (offline, no Play Services; docs/research/live-text.md).
    implementation(libs.mlkit.text.recognition)
    // The on-device wake word (wake/WakeWord.kt): microWakeWord's streaming TFLite models, CPU, one thread.
    implementation(libs.litert)
    implementation(libs.termux.terminal.view)
    implementation(project(":owl"))
    // PowOS: Andromarchy's engine (display, session, rootfs install), GPL-3.0; the app is GPL-3.0 as a whole.
    implementation(project(":engine"))
    // The system slots' hidden framework calls (system/HiddenApi.kt), Apache-2.0.
    implementation(libs.hiddenapibypass)
    // The hidden framework classes the gesture input and the recents animation name (InputEventReceiver, ...):
    // stand-ins to compile against, the phone's own at run time (hidden-stubs/build.gradle.kts says why).
    compileOnly(project(":hidden-stubs"))
    testImplementation(libs.junit)
    // android.jar only has stubs of org.json.
    testImplementation(libs.org.json)
}

// The stamped version (version.properties) into each variant's manifest only - PowApps and the installer see it,
// BuildConfig stays constant (defaultConfig above).
// Read lazily (a provider of the file's text, not at configuration): a new stamp each build then doesn't invalidate the
// configuration cache either.
val stamped = providers.fileContents(rootProject.layout.projectDirectory.file("app/version.properties")).asText
    .map { text -> Properties().apply { load(text.reader()) } }
androidComponents {
    onVariants { variant ->
        variant.outputs.forEach { out ->
            out.versionCode.set(stamped.map { it.getProperty("versionCode")?.toInt() ?: 1 }.orElse(1))
            out.versionName.set(stamped.map { it.getProperty("versionName") ?: "0.1.0-dev" }.orElse("0.1.0-dev"))
        }
    }
}
