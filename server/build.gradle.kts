plugins {
  kotlin("jvm")
  application
}

dependencies {
  implementation("com.android.keyattestation:keyattestation:0.4")
  implementation("com.google.code.gson:gson:2.11.0")
  testImplementation("org.junit.jupiter:junit-jupiter:5.10.2")
  testRuntimeOnly("org.junit.platform:junit-platform-launcher")
}

tasks.withType<Test>().configureEach {
  useJUnitPlatform()
}

java {
  toolchain { languageVersion = JavaLanguageVersion.of(21) }
}

application {
  mainClass.set("dev.humanpulse.server.MainKt")
}
