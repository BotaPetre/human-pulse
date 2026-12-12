package dev.humanpulse.server

import com.google.gson.JsonArray
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.google.gson.JsonPrimitive
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import kotlin.math.sqrt

class SensorAuthenticityTest {
  private val fixtureNames = listOf("bc0c14aa", "d5867c44", "ca429d18")

  @Test
  fun `real run fixtures pass sensor authenticity sub-checks`() {
    fixtureNames.forEach { name ->
      val payload = authenticFixture(name)
      val result = evaluatePhysicalConsistency(payload)
      val auth = sensorAuthenticityCheck(result)
      val metrics = result.getAsJsonObject("metrics")

      assertTrue(auth.get("passed").asBoolean, "$name: ${auth.get("detail").asString}")
      assertTrue(metrics.get("sensorAuthInventoryPassed").asBoolean, name)
      assertTrue(metrics.get("sensorAuthRestNoisePassed").asBoolean, name)
      assertTrue(metrics.get("sensorAuthGravityPlausibilityPassed").asBoolean, name)
      assertTrue(metrics.get("sensorAuthStreamIntegrityPassed").asBoolean, name)
      assertTrue(metrics.get("sensorAuthLinearConsistencyPassed").asBoolean, name)
      assertTrue(metrics.get("sensorAuthGyroRotationPassed").asBoolean, name)
    }
  }

  @Test
  fun `zero noise rest window fails noise floor check`() {
    val payload = authenticFixture("ca429d18")
    val buzzT = eventTime(payload, "buzz")
    forEachRow(payload, "accelerometer") { row ->
      if (time(row) in buzzT - 650.0..buzzT - 50.0) {
        setValues(row, 0.0, 0.0, 9.81)
      }
    }
    forEachRow(payload, "gyroscope") { row ->
      if (time(row) in buzzT - 650.0..buzzT - 50.0) setValues(row, 0.0, 0.0, 0.0)
    }

    val result = evaluatePhysicalConsistency(payload)
    assertFalse(result.getAsJsonObject("metrics").get("sensorAuthRestNoisePassed").asBoolean)
    assertFalse(sensorAuthenticityCheck(result).get("passed").asBoolean)
  }

  @Test
  fun `constant repeated sensor value fails consecutive identical check`() {
    val payload = authenticFixture("ca429d18")
    var changed = 0
    forEachRow(payload, "accelerometer") { row ->
      if (changed < 30) {
        row.set(2, JsonPrimitive(1.234567))
        changed++
      }
    }

    val result = evaluatePhysicalConsistency(payload)
    assertFalse(result.getAsJsonObject("metrics").get("sensorAuthConsecutiveIdenticalPassed").asBoolean)
    assertFalse(result.getAsJsonObject("metrics").get("sensorAuthRestNoisePassed").asBoolean)
  }

  @Test
  fun `implausible resting gravity magnitude fails gravity check`() {
    val payload = authenticFixture("ca429d18")
    val buzzT = eventTime(payload, "buzz")
    forEachRow(payload, "accelerometer") { row ->
      if (time(row) in buzzT - 650.0..buzzT - 50.0) {
        val x = row[2].asDouble
        val y = row[3].asDouble
        val z = row[4].asDouble
        val magnitude = sqrt(x * x + y * y + z * z)
        val scale = 9.0 / magnitude
        setValues(row, x * scale, y * scale, z * scale)
      }
    }

    val result = evaluatePhysicalConsistency(payload)
    assertFalse(result.getAsJsonObject("metrics").get("sensorAuthGravityPlausibilityPassed").asBoolean)
  }

  @Test
  fun `duplicate timestamp fails stream integrity check`() {
    val payload = authenticFixture("ca429d18")
    val rows = rowsOfType(payload, "accelerometer")
    rows[1].set(0, JsonPrimitive(rows[0][0].asDouble))

    val result = evaluatePhysicalConsistency(payload)
    assertFalse(result.getAsJsonObject("metrics").get("sensorAuthStreamIntegrityPassed").asBoolean)
    assertFalse(result.getAsJsonObject("metrics").get("sensorAuthStreamAccelerometerPassed").asBoolean)
  }

  @Test
  fun `two hundred millisecond gap fails stream integrity check`() {
    val payload = authenticFixture("ca429d18")
    val rows = rowsOfType(payload, "accelerometer")
    val midpoint = rows[rows.size / 2][0].asDouble
    rows.forEach { row ->
      if (row[0].asDouble > midpoint) row.set(0, JsonPrimitive(row[0].asDouble + 200.0))
    }

    val result = evaluatePhysicalConsistency(payload)
    assertFalse(result.getAsJsonObject("metrics").get("sensorAuthStreamIntegrityPassed").asBoolean)
    assertFalse(result.getAsJsonObject("metrics").get("sensorAuthStreamAccelerometerPassed").asBoolean)
  }

  @Test
  fun `linear acceleration inconsistent with accel minus gravity fails consistency check`() {
    val payload = authenticFixture("ca429d18")
    forEachRow(payload, "linearAcceleration") { row ->
      row.set(2, JsonPrimitive(row[2].asDouble + 0.5))
    }

    val result = evaluatePhysicalConsistency(payload)
    assertFalse(result.getAsJsonObject("metrics").get("sensorAuthLinearConsistencyMeasuredPass").asBoolean)
    assertFalse(result.getAsJsonObject("metrics").get("sensorAuthLinearConsistencyPassed").asBoolean)
  }

  @Test
  fun `zero gyro rotation during real rotation vector change fails gyro consistency check`() {
    val payload = authenticFixture("ca429d18")
    forEachRow(payload, "gyroscope") { row -> setValues(row, 0.0, 0.0, 0.0) }

    val result = evaluatePhysicalConsistency(payload)
    assertFalse(result.getAsJsonObject("metrics").get("sensorAuthGyroRotationPassed").asBoolean)
  }

  @Test
  fun `goldfish sensor name fails inventory check`() {
    val payload = authenticFixture("ca429d18")
    val sensors = payload.getAsJsonObject("device").getAsJsonArray("sensors")
    sensors[0].asJsonObject.addProperty("name", "Goldfish 3-axis Accelerometer")

    val result = evaluatePhysicalConsistency(payload)
    assertFalse(result.getAsJsonObject("metrics").get("sensorAuthInventoryPassed").asBoolean)
    assertFalse(sensorAuthenticityCheck(result).get("passed").asBoolean)
  }

  @Test
  fun `real run fixtures keep a full human score`() {
    fixtureNames.forEach { name ->
      val result = evaluatePhysicalConsistency(authenticFixture(name))
      assertTrue(result.get("ok").asBoolean, name)
      assertEquals(0, result.getAsJsonArray("penalties").size(), "$name: ${result.getAsJsonArray("penalties")}")
      assertEquals(result.get("score").asInt, result.get("humanScore").asInt, name)
    }
  }

  @Test
  fun `zero gyro lowers human score without rejecting`() {
    val payload = authenticFixture("ca429d18")
    forEachRow(payload, "gyroscope") { row -> setValues(row, 0.0, 0.0, 0.0) }

    val result = evaluatePhysicalConsistency(payload)
    assertTrue(result.get("ok").asBoolean)
    assertEquals(0, result.get("humanScore").asInt)
    assertTrue(penaltyNames(result).containsAll(listOf("zero-sensor-noise", "gyro-rotation-mismatch")), penaltyNames(result).toString())
  }

  @Test
  fun `exact center tap ten milliseconds after strawberry appears lowers human score`() {
    val payload = authenticFixture("ca429d18")
    val down = payload.getAsJsonArray("touchEvents").map { it.asJsonObject }.first { it.get("name").asString == "down" }
    payload.getAsJsonArray("events").add(JsonObject().apply {
      addProperty("name", "berry-shown")
      addProperty("tMs", down.get("tMs").asDouble - 10.0)
    })
    payload.getAsJsonObject("run").add("tapTarget", JsonObject().apply {
      addProperty("x", 100.0)
      addProperty("y", 600.0)
      addProperty("width", down.get("x").asDouble * 2.0)
      addProperty("height", down.get("y").asDouble * 2.0)
    })

    val result = evaluatePhysicalConsistency(payload)
    assertTrue(result.get("ok").asBoolean)
    assertTrue(penaltyNames(result).containsAll(listOf("reaction-too-fast", "tap-exact-center")), penaltyNames(result).toString())
    assertEquals(result.get("score").asInt - 80, result.get("humanScore").asInt)
  }

  @Test
  fun `constant speed tilt lowers human score`() {
    val payload = authenticFixture("ca429d18")
    val taskReadyT = eventTime(payload, "task-ready")
    val tiltT = eventTime(payload, "tilt-reached")
    forEachRow(payload, "gyroscope") { row ->
      if (time(row) in taskReadyT..tiltT) setValues(row, 0.8, 0.0, 0.0)
    }

    val result = evaluatePhysicalConsistency(payload)
    assertTrue("tilt-constant-speed" in penaltyNames(result), penaltyNames(result).toString())
    assertTrue(result.get("humanScore").asInt < result.get("score").asInt)
  }

  private fun penaltyNames(result: JsonObject): List<String> =
    result.getAsJsonArray("penalties").map { it.asJsonObject.get("name").asString }

  private fun authenticFixture(name: String): JsonObject {
    val resource = javaClass.getResourceAsStream("/physical-consistency/$name.json")
      ?: error("missing test fixture $name")
    val payload = resource.bufferedReader().use { JsonParser.parseString(it.readText()).asJsonObject }
    payload.add("device", authenticDevice())
    return payload
  }

  private fun authenticDevice(): JsonObject {
    fun sensor(type: Int, name: String, vendor: String): JsonObject = JsonObject().apply {
      addProperty("type", type)
      addProperty("name", name)
      addProperty("vendor", vendor)
      addProperty("version", 1)
      addProperty("resolution", 0.001)
      addProperty("maximumRange", 20.0)
      addProperty("minDelay", 5000)
      addProperty("reportingMode", 0)
    }
    return JsonObject().apply {
      addProperty("manufacturer", "samsung")
      addProperty("model", "SM-A566B")
      addProperty("device", "a56x")
      addProperty("hardware", "mt6878")
      addProperty("product", "a56xnaeea")
      addProperty("fingerprint", "samsung/a56xnaeea/a56x:15/AP3A.240905.015.A2/A566BXXU5AYJ1:user/release-keys")
      addProperty("board", "a56x")
      add("sensors", JsonArray().apply {
        add(sensor(1, "STMicroelectronics LSM6DSO Accelerometer", "STMicroelectronics"))
        add(sensor(4, "STMicroelectronics LSM6DSO Gyroscope", "STMicroelectronics"))
        add(sensor(15, "Samsung Game Rotation Vector", "Samsung"))
        add(sensor(9, "Samsung Gravity Sensor", "Samsung"))
        add(sensor(10, "Samsung Linear Acceleration", "Samsung"))
        add(sensor(5, "Samsung Light Sensor", "Samsung"))
        add(sensor(8, "Samsung Proximity Sensor", "Samsung"))
      })
    }
  }

  private fun evaluatePhysicalConsistency(payload: JsonObject): JsonObject {
    val method = Class.forName("dev.humanpulse.server.MainKt")
      .getDeclaredMethod("evaluatePhysicalConsistency", JsonObject::class.java, String::class.java)
    method.isAccessible = true
    return method.invoke(null, payload, payload.get("taskJson").asString) as JsonObject
  }

  private fun sensorAuthenticityCheck(result: JsonObject): JsonObject =
    result.getAsJsonObject("checks").getAsJsonObject("sensor-authenticity")

  private fun eventTime(payload: JsonObject, name: String): Double =
    payload.getAsJsonArray("events").first { it.asJsonObject.get("name").asString == name }
      .asJsonObject.get("tMs").asDouble

  private fun rowsOfType(payload: JsonObject, type: String): List<JsonArray> =
    payload.getAsJsonArray("sensorSamples").map { it.asJsonArray }.filter { it[1].asString == type }

  private fun forEachRow(payload: JsonObject, type: String, block: (JsonArray) -> Unit) =
    rowsOfType(payload, type).forEach(block)

  private fun time(row: JsonArray): Double = row[0].asDouble

  private fun setValues(row: JsonArray, x: Double, y: Double, z: Double) {
    row.set(2, JsonPrimitive(x))
    row.set(3, JsonPrimitive(y))
    row.set(4, JsonPrimitive(z))
  }
}
