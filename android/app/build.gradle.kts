import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
    alias(libs.plugins.ksp)
}

/**
 * The tsnet .aar is built by ../../tsnet-android (`make aar`) and is not committed —
 * it is tens of megabytes of per-architecture native code.
 *
 * When it is absent the build falls back to a source stub that compiles but throws at
 * runtime, so the app can be built and run against a direct LAN/tailnet address before
 * anyone has installed an NDK. FerryHttp is an interface precisely so that works.
 */
val tsnetAar = file("libs/tsnetferry.aar")
val haveTsnet = tsnetAar.exists()

/**
 * Release signing.
 *
 * Credentials come from `android/keystore.properties` or the matching environment
 * variables, never from this repo - both the file and the keystore it points at are
 * gitignored. See docs/decisions.md.
 *
 * Absent credentials fall back to an unsigned release rather than failing the build,
 * the same way a missing tsnet `.aar` falls back to a stub: a fresh clone should still
 * be able to run `assembleDebug` and the test suite without being handed a signing key
 * first. `assembleRelease` then produces `app-release-unsigned.apk`, which Android will
 * refuse to install - deliberately obvious rather than silently unsigned.
 */
val keystorePropsFile = rootProject.file("keystore.properties")
val keystoreProps = Properties().apply {
    if (keystorePropsFile.exists()) keystorePropsFile.inputStream().use { load(it) }
}

fun signingSetting(key: String, env: String): String? =
    (keystoreProps.getProperty(key) ?: System.getenv(env))?.takeIf { it.isNotBlank() }

val releaseStoreFile = signingSetting("storeFile", "FERRY_KEYSTORE")
val releaseStorePassword = signingSetting("storePassword", "FERRY_KEYSTORE_PASSWORD")
val releaseKeyAlias = signingSetting("keyAlias", "FERRY_KEY_ALIAS")
val releaseKeyPassword = signingSetting("keyPassword", "FERRY_KEY_PASSWORD")

// Every part has to be present *and* the keystore has to exist: a half-configured
// signing block fails deep inside the packaging task with a far worse error.
val haveSigning = releaseStoreFile != null &&
    file(releaseStoreFile).exists() &&
    releaseStorePassword != null &&
    releaseKeyAlias != null &&
    releaseKeyPassword != null

android {
    namespace = "dev.ferry.app"
    compileSdk = 36

    defaultConfig {
        applicationId = "dev.ferry.app"
        // libmpv 1.1.0 declares minSdk 26.
        minSdk = 26
        targetSdk = 36
        versionCode = 1
        versionName = "0.1.0"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"

        buildConfigField("boolean", "HAVE_TSNET", haveTsnet.toString())

        /**
         * Ship one ABI.
         *
         * libmpv and `libgojni.so` together are ~55 MB *per architecture*, so carrying
         * all four put both APKs at ~145 MB when only one slice of it can ever execute
         * on a given device. arm64-v8a covers every Android device worth installing
         * this on; armeabi-v7a is 32-bit hardware that predates the phone and the
         * tablet, and x86/x86_64 is emulators.
         *
         * Overridable rather than hardcoded, because an emulator build is otherwise a
         * code edit:
         *
         *     ./gradlew assembleDebug -PferryAbis=x86_64
         *     ./gradlew assembleDebug -PferryAbis=arm64-v8a,x86_64
         */
        ndk {
            abiFilters.addAll(
                ((findProperty("ferryAbis") as String?) ?: "arm64-v8a")
                    .split(",")
                    .map { it.trim() }
                    .filter { it.isNotEmpty() },
            )
        }
    }

    sourceSets {
        getByName("main") {
            // Only compiled when the real .aar is missing.
            if (!haveTsnet) java.srcDir("src/tsnetStub/java")
        }
    }

    signingConfigs {
        if (haveSigning) {
            create("release") {
                storeFile = file(releaseStoreFile!!)
                storePassword = releaseStorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
                // Both signature schemes: v2 is what modern Android verifies, v1 is
                // what minSdk 26 still needs for some installers.
                enableV1Signing = true
                enableV2Signing = true
            }
        }
    }

    buildTypes {
        release {
            signingConfig = if (haveSigning) signingConfigs.getByName("release") else null
            isMinifyEnabled = false
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
        debug {
            // A separate application id, so a debug build can sit beside a release one
            // on the same device without either replacing the other.
            applicationIdSuffix = ".debug"
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlin {
        compilerOptions {
            jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
        }
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    packaging {
        resources.excludes += setOf("/META-INF/{AL2.0,LGPL2.1}")
    }

    testOptions {
        unitTests {
            isIncludeAndroidResources = true
        }
    }

    sourceSets.getByName("test") {
        resources.srcDir(layout.buildDirectory.dir("generated/testResources"))
    }
}

/**
 * The episode-ID test vectors are the single source of truth for both implementations.
 * Copying them into the unit-test resources means the Kotlin and TypeScript tests can
 * never drift onto different vector sets.
 */
val copyEpisodeIdVectors by tasks.registering(Copy::class) {
    from(rootProject.file("../packages/shared/testdata/vectors.json"))
    into(layout.buildDirectory.dir("generated/testResources/ferry"))
}

// Every task that consumes the unit-test resources must wait for the copy, not just
// the test task itself.
tasks.matching { it.name.startsWith("process") && it.name.contains("UnitTestJavaRes") }
    .configureEach { dependsOn(copyEpisodeIdVectors) }

tasks.withType<Test>().configureEach {
    dependsOn(copyEpisodeIdVectors)
}

/**
 * Ship every assembled APK to Google Drive, named with its version.
 *
 *   gdrive:APKs/ferry/ferry-0.1.0-debug.apk
 *   gdrive:APKs/ferry/ferry-0.1.0-release.apk
 *
 * Wired with `finalizedBy`, so it happens on every `assembleDebug` / `assembleRelease`
 * rather than being a step to remember. Each variant uploads only its own APK.
 *
 * Three deliberate choices:
 *
 *   * **`copyto --checksum`.** A rebuild that produced identical bytes transfers
 *     nothing; without `--checksum` rclone compares size and mtime, and a rebuilt APK
 *     always has a new mtime, so every build would re-upload ~145 MB.
 *   * **A failed upload warns, it does not fail the build.** Being offline is not a
 *     compilation error, and an APK that exists locally is still a usable APK.
 *   * **Opt-out.** `-PskipApkSync` or `FERRY_SKIP_APK_SYNC=1` for when you are
 *     iterating and do not want to push 145 MB each time. `-PferryApkRemote=...`
 *     points it somewhere else.
 */
val apkRemote = (findProperty("ferryApkRemote") as String?) ?: "gdrive:APKs/ferry"
val skipApkSync = hasProperty("skipApkSync") || !System.getenv("FERRY_SKIP_APK_SYNC").isNullOrBlank()

fun registerApkSync(variant: String) {
    val taskName = "sync${variant.replaceFirstChar { it.uppercase() }}ApkToDrive"
    val apk = layout.buildDirectory.file("outputs/apk/$variant/app-$variant.apk")
    val versionName = android.defaultConfig.versionName

    val sync = tasks.register(taskName) {
        group = "publishing"
        description = "Upload the $variant APK to $apkRemote, named with its version."

        // Declared so Gradle knows the task reads the APK, rather than racing it.
        inputs.file(apk).withPropertyName("apk")
        outputs.upToDateWhen { false }

        onlyIf {
            when {
                skipApkSync -> {
                    logger.lifecycle("[apk-sync] skipped ($variant): opted out")
                    false
                }
                !apk.get().asFile.exists() -> false
                else -> true
            }
        }

        doLast {
            val source = apk.get().asFile
            val target = "$apkRemote/ferry-$versionName-$variant.apk"
            logger.lifecycle("[apk-sync] $source -> $target")

            val process = ProcessBuilder(
                // -vv, not -v: "Unchanged skipping" is a DEBUG line, and it is the only
                // reliable way to tell a real transfer from a checksum match. Reporting
                // "uploaded" for a skipped file would hide a build that produced no new
                // bytes.
                "rclone", "copyto", "--checksum", "-vv", "--stats-one-line", "--stats=10s",
                source.absolutePath, target,
            ).redirectErrorStream(true).start()
            val output = process.inputStream.bufferedReader().readText().trim()
            val code = process.waitFor()

            if (code == 0) {
                val skipped = output.contains("Unchanged skipping")
                logger.lifecycle(
                    if (skipped) "[apk-sync] already up to date: ferry-$versionName-$variant.apk"
                    else "[apk-sync] uploaded ferry-$versionName-$variant.apk",
                )
            } else {
                // Deliberately not a build failure: see the comment above.
                logger.warn(
                    "[apk-sync] WARNING: upload of $variant failed (rclone exit $code).\n" +
                        output.prependIndent("  ") +
                        "\n  The APK is still at $source",
                )
            }
        }
    }

    // `matching`, not `named`: AGP registers assemble<Variant> lazily, so it does not
    // exist yet at the point this file is evaluated.
    val assembleName = "assemble${variant.replaceFirstChar { it.uppercase() }}"
    tasks.matching { it.name == assembleName }.configureEach { finalizedBy(sync) }
}

registerApkSync("debug")
registerApkSync("release")

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation(libs.androidx.lifecycle.viewmodel.compose)
    implementation(libs.androidx.lifecycle.process)
    implementation(libs.androidx.lifecycle.runtime.compose)

    implementation(platform(libs.compose.bom))
    implementation(libs.compose.ui)
    implementation(libs.compose.ui.graphics)
    implementation(libs.compose.ui.tooling.preview)
    implementation(libs.compose.material3)

    implementation(libs.room.runtime)
    implementation(libs.room.ktx)
    ksp(libs.room.compiler)

    implementation(libs.work.runtime.ktx)
    implementation(libs.okhttp)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.datastore.preferences)

    // Styled ASS subtitles are the reason this app does not use ExoPlayer.
    implementation(libs.libmpv)

    if (haveTsnet) implementation(files("libs/tsnetferry.aar"))

    testImplementation(libs.junit)
    testImplementation(libs.robolectric)
    testImplementation(libs.androidx.test.core)
    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(libs.room.testing)
}
