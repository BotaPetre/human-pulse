pluginManagement {
  repositories {
    gradlePluginPortal()
    mavenCentral()
  }
}

dependencyResolutionManagement {
  repositories {
    // Google's key-attestation library is published on Google's Maven, not Maven Central
    google()
    mavenCentral()
  }
}

rootProject.name = "android-device-proof"
