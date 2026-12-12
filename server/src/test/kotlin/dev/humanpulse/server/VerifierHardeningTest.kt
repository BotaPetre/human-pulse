package dev.humanpulse.server

import com.google.gson.JsonObject
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class VerifierHardeningTest {
  private fun state() = ChallengeState("id", ByteArray(32), 0L, Long.MAX_VALUE, "{}")

  @Test
  fun `concurrent submissions start only one attempt`() {
    val state = state()
    val threads = 32
    val pool = Executors.newFixedThreadPool(threads)
    val gate = CountDownLatch(1)
    val results = (0 until threads).map { pool.submit<AttemptStart> { gate.await(); state.beginAttempt() } }
    gate.countDown()
    val starts = results.map { it.get(5, TimeUnit.SECONDS) }
    pool.shutdown()
    assertEquals(1, starts.count { it is AttemptStart.Started })
    assertEquals(2, state.attemptsLeft())
  }

  @Test
  fun `three failed attempts then refused`() {
    val state = state()
    repeat(3) { index ->
      val start = state.beginAttempt()
      assertEquals(AttemptStart.Started(index + 1), start)
      state.finishAttempt(success = false)
    }
    assertTrue(state.beginAttempt() is AttemptStart.Refused)
    assertEquals(0, state.attemptsLeft())
  }

  @Test
  fun `successful attempt consumes the challenge`() {
    val state = state()
    state.beginAttempt()
    state.finishAttempt(success = true)
    val refused = state.beginAttempt()
    assertTrue(refused is AttemptStart.Refused)
    assertEquals("challenge already consumed", (refused as AttemptStart.Refused).message)
  }

  @Test
  fun `server refuses to start without signing certificate pin`() {
    assertThrows<IllegalStateException> { VerifierService { null } }
    assertThrows<IllegalStateException> { VerifierService { if (it == "HP_EXPECTED_SIGNING_CERT_SHA256") "" else null } }
    assertThrows<IllegalStateException> { VerifierService { if (it == "HP_EXPECTED_SIGNING_CERT_SHA256") "abc" else null } }
  }

  private fun attested(model: String = "SM-A566B", patch: String = "2025-10") = JsonObject().apply {
    addProperty("osPatchLevel", patch)
    addProperty("osVersion", 150000)
    addProperty("verifiedBootHash", "aa".repeat(32))
    addProperty("brand", "samsung")
    addProperty("device", "a56x")
    addProperty("product", "a56xnaeea")
    addProperty("manufacturer", "samsung")
    addProperty("model", model)
  }

  private fun device() = JsonObject().apply {
    addProperty("securityPatch", "2025-10-01")
    addProperty("release", "15")
    addProperty("brand", "samsung")
    addProperty("device", "a56x")
    addProperty("product", "a56xnaeea")
    addProperty("manufacturer", "samsung")
    addProperty("model", "SM-A566B")
    add("boot", JsonObject().apply {
      addProperty("vbmetaDigest", "AA".repeat(32))
      addProperty("verifiedBootState", "green")
    })
  }

  @Test
  fun `matching attested values add no penalty`() {
    val (_, penalties) = compareAttestedValues(attested(), device())
    assertEquals(emptyList<ScorePenalty>(), penalties)
  }

  @Test
  fun `payload model different from attested model lowers score`() {
    val (comparison, penalties) = compareAttestedValues(attested(model = "Pixel 9"), device())
    assertEquals(listOf("device-properties-mismatch"), penalties.map { it.name })
    assertEquals("model", comparison.get("devicePropertyMismatches").asString)
  }

  @Test
  fun `security patch and boot mismatches lower score`() {
    val device = device().apply {
      getAsJsonObject("boot").addProperty("vbmetaDigest", "bb".repeat(32))
      getAsJsonObject("boot").addProperty("verifiedBootState", "orange")
    }
    val names = compareAttestedValues(attested(patch = "2024-01"), device).second.map { it.name }
    assertEquals(listOf("security-patch-mismatch", "boot-hash-mismatch", "boot-state-mismatch"), names)
  }

  @Test
  fun `missing device properties is a small penalty`() {
    val attested = attested().apply { listOf("brand", "device", "product", "manufacturer", "model").forEach { remove(it) } }
    val penalties = compareAttestedValues(attested, device()).second
    assertEquals(listOf("device-properties-not-attested"), penalties.map { it.name })
    assertEquals(5, penalties.single().points)
  }

  private fun fingerprint(hash: String = "h1", tilt: Double = 30.0, failed: List<String> = emptyList()) =
    AttemptFingerprint(hash, tilt, 1000.0, 500.0, 1800.0, 400.0, failed)

  @Test
  fun `identical sensor data on retry zeroes score`() {
    val (similarity, penalties) = compareRetryAttempts(listOf(fingerprint()), fingerprint())
    assertTrue(similarity.get("identicalSensorData").asBoolean)
    assertTrue(penalties.single().zero)
  }

  @Test
  fun `near identical retry is flagged but not penalised`() {
    val (similarity, penalties) = compareRetryAttempts(listOf(fingerprint("h1")), fingerprint("h2", tilt = 30.05))
    assertTrue(similarity.get("nearIdentical").asBoolean)
    assertTrue(similarity.get("suspicious").asBoolean)
    assertEquals(emptyList<ScorePenalty>(), penalties)
  }

  @Test
  fun `normal human retry variation is not flagged`() {
    val human = AttemptFingerprint("h2", 37.0, 1240.0, 540.0, 1700.0, 610.0, emptyList())
    val (similarity, _) = compareRetryAttempts(listOf(fingerprint("h1")), human)
    assertFalse(similarity.get("suspicious").asBoolean)
  }

  @Test
  fun `same failure on all three attempts is flagged`() {
    val failed = listOf("server-tilt-task")
    val previous = listOf(
      AttemptFingerprint("h1", 30.0, 1000.0, 500.0, 1800.0, 400.0, failed),
      AttemptFingerprint("h2", 35.0, 1300.0, 520.0, 1750.0, 650.0, failed),
    )
    val current = AttemptFingerprint("h3", 40.0, 1600.0, 560.0, 1700.0, 900.0, failed)
    assertTrue(compareRetryAttempts(previous, current).first.get("sameFailureEveryAttempt").asBoolean)
  }

  @Test
  fun `raw android id is removed before logging`() {
    val payload = JsonObject().apply { add("device", JsonObject().apply { addProperty("androidId", "0123456789abcdef") }) }
    val redacted = redactPayload(payload, "hash")
    assertFalse(redacted.getAsJsonObject("device").has("androidId"))
    assertEquals("hash", redacted.getAsJsonObject("device").get("androidIdHash").asString)
    assertTrue(payload.getAsJsonObject("device").has("androidId"))

    val request = JsonObject().apply { addProperty("payloadJson", payload.toString()) }
    val redactedRequest = redactRequest(request, "hash")
    assertFalse(redactedRequest.toString().contains("0123456789abcdef"))
  }
}
