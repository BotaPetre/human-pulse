package dev.humanpulse.server

import com.google.gson.JsonArray
import com.google.gson.JsonObject
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class BuzzResponseTest {
  private val buzzT = 1000.0
  private val pattern = listOf(100L, 100L, 100L, 100L, 100L, 100L, 100L, 100L, 100L)
  private val baselineAmplitude = 0.04

  @Test
  fun `strong vibration response passes through strong path`() {
    val result = evaluateBuzz(syntheticPayload(highOnIndexes = onIndexes(), highAmplitude = 0.07))

    assertTrue(result.get("passed").asBoolean)
    assertEquals("strong", result.get("buzzPassPath").asString)
    assertEquals(5, result.get("detectedPulses").asInt)
  }

  @Test
  fun `slightly noisy baseline can pass through compensated path`() {
    val result = evaluateBuzz(syntheticPayload(highOnIndexes = onIndexes(), highAmplitude = 0.058))

    assertTrue(result.get("passed").asBoolean)
    assertEquals("compensated", result.get("buzzPassPath").asString)
    assertTrue(result.get("buzzStillRatio").asDouble >= 1.3)
    assertTrue(result.get("buzzStillRatio").asDouble < 1.5)
    assertTrue(result.get("buzzOnOffContrast").asDouble >= 1.25)
    assertEquals(1.0, result.get("buzzDetectedFraction").asDouble, 0.0001)
  }

  @Test
  fun `pre buzz level noise during vibration pattern fails`() {
    val result = evaluateBuzz(syntheticPayload(highOnIndexes = onIndexes(), highAmplitude = baselineAmplitude))

    assertFalse(result.get("passed").asBoolean)
    assertEquals("none", result.get("buzzPassPath").asString)
  }

  @Test
  fun `borderline ratio with too few detected pulses fails`() {
    val result = evaluateBuzz(
      syntheticPayload(
        highOnIndexes = setOf(0, 2),
        highAmplitude = 0.07,
        lowOnAmplitude = baselineAmplitude,
      ),
    )

    assertFalse(result.get("passed").asBoolean)
    assertEquals("none", result.get("buzzPassPath").asString)
    assertEquals(2, result.get("detectedPulses").asInt)
    assertEquals(0.4, result.get("buzzDetectedFraction").asDouble, 0.0001)
  }

  private fun onIndexes() = setOf(0, 2, 4, 6, 8)

  private fun syntheticPayload(
    highOnIndexes: Set<Int>,
    highAmplitude: Double,
    lowOnAmplitude: Double = baselineAmplitude,
  ): JsonObject {
    val rows = JsonArray()
    for (slot in 0 until 100) {
      val tMs = 300.0 + slot * 20.0
      val amplitude = amplitudeAt(tMs, highOnIndexes, highAmplitude, lowOnAmplitude)
      val signed = if (slot % 2 == 0) amplitude else -amplitude
      rows.add(JsonArray().apply {
        add(tMs)
        add("accelerometer")
        add(signed)
        add(signed)
        add(signed)
      })
    }
    return JsonObject().apply { add("sensorSamples", rows) }
  }

  private fun amplitudeAt(
    tMs: Double,
    highOnIndexes: Set<Int>,
    highAmplitude: Double,
    lowOnAmplitude: Double,
  ): Double {
    val relative = tMs - buzzT
    if (relative < 0.0 || relative >= pattern.sum().toDouble()) return baselineAmplitude
    val segmentIndex = (relative / 100.0).toInt()
    if (segmentIndex % 2 != 0) return baselineAmplitude
    return if (segmentIndex in highOnIndexes) highAmplitude else lowOnAmplitude
  }

  private fun evaluateBuzz(payload: JsonObject): JsonObject {
    val mainClass = Class.forName("dev.humanpulse.server.MainKt")
    val parseSamples = mainClass.getDeclaredMethod("parseSamples", JsonObject::class.java)
    parseSamples.isAccessible = true
    val samples = parseSamples.invoke(null, payload)
    val evaluate = mainClass.getDeclaredMethod(
      "evaluateBuzzResponse",
      List::class.java,
      java.lang.Double.TYPE,
      List::class.java,
    )
    evaluate.isAccessible = true
    return evaluate.invoke(null, samples, buzzT, pattern) as JsonObject
  }
}
