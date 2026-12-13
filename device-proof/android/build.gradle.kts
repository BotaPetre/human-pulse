plugins {
  kotlin("jvm") version "2.2.0"
  application
}

dependencies {
  implementation("com.android.keyattestation:keyattestation:0.4")
  implementation("com.google.code.gson:gson:2.11.0")
}

kotlin {
  jvmToolchain(21)
}

application {
  applicationName = "android-device-proof"
  mainClass.set("dev.humanpulse.deviceproof.android.MainKt")
}
