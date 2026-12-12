package dev.humanpulse.server

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class PhysicalConsistencyReplayTest {
  @Test
  fun `historical physical runs pass with expected vibration paths`() {
    val cases = listOf(
      ReplayCase("bc0c14aa", "strong"),
      ReplayCase("d5867c44", "strong"),
      ReplayCase("ca429d18", "compensated"),
    )

    for (case in cases) {
      val payload = loadFixture(case.name)
      val result = evaluatePhysicalConsistency(payload, payload.get("taskJson").asString)
      val vibration = result.getAsJsonObject("checks").getAsJsonObject("vibration-coupling")
      val detail = vibration.get("detail").asString

      assertTrue(result.get("ok").asBoolean, "${case.name} should pass: $detail")
      assertTrue(vibration.get("passed").asBoolean, "${case.name} vibration should pass: $detail")
      assertEquals(case.expectedBuzzPath, result.getAsJsonObject("metrics").get("buzzPassPath").asString, case.name)
    }
  }

  private data class ReplayCase(val name: String, val expectedBuzzPath: String)

  private fun loadFixture(name: String): JsonObject {
    val resource = javaClass.getResourceAsStream("/physical-consistency/$name.json")
      ?: error("missing test fixture $name")
    return resource.bufferedReader().use { JsonParser.parseString(it.readText()).asJsonObject }
  }

  private fun evaluatePhysicalConsistency(payload: JsonObject, taskJson: String): JsonObject {
    val method = Class.forName("dev.humanpulse.server.MainKt")
      .getDeclaredMethod("evaluatePhysicalConsistency", JsonObject::class.java, String::class.java)
    method.isAccessible = true
    return method.invoke(null, payload, taskJson) as JsonObject
  }
}
