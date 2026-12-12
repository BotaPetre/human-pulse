package dev.humanpulse.server

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.google.gson.JsonArray
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class PhysicalConsistencyReplayTest {
  @Test
  fun `historical physical runs pass with expected vibration paths`() {
    val cases = listOf(
      ReplayCase("bc0c14aa", "strong"),
      ReplayCase("d5867c44", "strong"),
      ReplayCase("ca429d18", "strong"),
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

  @Test
  fun `delayed real buzz runs pass with a measured lag`() {
    for (name in listOf("84106324-a1", "84106324-a2", "84106324-a3", "5031185f-a1")) {
      val payload = loadFixture(name)
      val result = evaluatePhysicalConsistency(payload, payload.get("taskJson").asString)
      val vibration = result.getAsJsonObject("checks").getAsJsonObject("vibration-coupling")
      val lag = result.getAsJsonObject("metrics").get("buzzLagMs").asDouble

      assertTrue(result.get("ok").asBoolean, "$name should pass")
      assertTrue(vibration.get("passed").asBoolean, "$name vibration should pass: ${vibration.get("detail").asString}")
      assertTrue(lag in 40.0..100.0, "$name should measure a delayed buzz, got $lag ms")
    }
  }

  @Test
  fun `undetected buzz lowers score without rejecting the run`() {
    val payload = loadFixture("84106324-a1")
    addSensorInventory(payload)
    val task = JsonParser.parseString(payload.get("taskJson").asString).asJsonObject
    val pattern = task.getAsJsonArray("buzzPatternMs").map { it.asLong }
    val buzzT = payload.getAsJsonArray("events")
      .first { it.asJsonObject.get("name").asString == "buzz" }
      .asJsonObject.get("tMs").asDouble
    val unmodified = evaluatePhysicalConsistency(payload, payload.get("taskJson").asString)

    val baseline = payload.getAsJsonArray("sensorSamples").map { it.asJsonArray }
      .filter {
        it[1].asString == "accelerometer" &&
          it[0].asDouble in (buzzT - 700.0)..(buzzT - 80.0)
      }
    assertTrue(baseline.isNotEmpty())
    var baselineIndex = 0
    payload.getAsJsonArray("sensorSamples").forEach { element ->
      val row = element.asJsonArray
      if (row[1].asString == "accelerometer" && row[0].asDouble in buzzT..(buzzT + pattern.sum() + 200.0)) {
        val source = baseline[baselineIndex % baseline.size]
        for (axis in 2..4) row.set(axis, source[axis].deepCopy())
        baselineIndex++
      }
    }

    val result = evaluatePhysicalConsistency(payload, payload.get("taskJson").asString)
    val vibration = result.getAsJsonObject("checks").getAsJsonObject("vibration-coupling")

    assertTrue(unmodified.get("ok").asBoolean)
    assertTrue(vibration.get("passed").asBoolean.not(), vibration.get("detail").asString)
    assertTrue(result.get("ok").asBoolean)
    assertEquals(unmodified.get("score").asInt - 30, result.get("score").asInt)
    assertEquals(result.get("score").asInt, result.get("humanScore").asInt)
    assertTrue(result.getAsJsonArray("penalties").isEmpty)
  }

  @Test
  fun `buzz response fails when evaluated after the real vibration`() {
    val payload = loadFixture("84106324-a1")
    val task = JsonParser.parseString(payload.get("taskJson").asString).asJsonObject
    val pattern = task.getAsJsonArray("buzzPatternMs").map { it.asLong }
    val buzzT = payload.getAsJsonArray("events")
      .first { it.asJsonObject.get("name").asString == "buzz" }
      .asJsonObject.get("tMs").asDouble
    val mainClass = Class.forName("dev.humanpulse.server.MainKt")
    val parseSamples = mainClass.getDeclaredMethod("parseSamples", JsonObject::class.java)
    parseSamples.isAccessible = true
    val samples = parseSamples.invoke(null, payload)
    val evaluateBuzz = mainClass.getDeclaredMethod(
      "evaluateBuzzResponse",
      List::class.java,
      java.lang.Double.TYPE,
      List::class.java,
    )
    evaluateBuzz.isAccessible = true
    val movedBuzzT = buzzT + pattern.sum() + 800.0

    val result = evaluateBuzz.invoke(null, samples, movedBuzzT, pattern) as JsonObject

    assertFalse(result.get("passed").asBoolean)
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

  private fun addSensorInventory(payload: JsonObject) {
    payload.add("device", JsonObject().apply {
      add("sensors", JsonArray().apply {
        listOf(1, 4, 15).forEach { sensorType ->
          add(JsonObject().apply {
            addProperty("type", sensorType)
            addProperty("name", "Samsung Sensor")
            addProperty("vendor", "Samsung")
          })
        }
      })
    })
  }
}
