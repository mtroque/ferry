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
    }

    sourceSets {
        getByName("main") {
            // Only compiled when the real .aar is missing.
            if (!haveTsnet) java.srcDir("src/tsnetStub/java")
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
        debug {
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
