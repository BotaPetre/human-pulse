plugins {
  id("com.android.application")
  kotlin("android")
}

android {
  namespace = "dev.humanpulse.poc"
  compileSdk = 35

  defaultConfig {
    applicationId = "dev.humanpulse.poc"
    minSdk = 26
    targetSdk = 35
    versionCode = 6
    versionName = "0.3.2"
  }

  buildTypes {
    debug {
      isMinifyEnabled = false
    }
  }

  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
  }
}

kotlin {
  compilerOptions {
    jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
  }
}
