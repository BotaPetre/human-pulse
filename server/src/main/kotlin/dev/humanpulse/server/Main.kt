package dev.humanpulse.server

import com.android.keyattestation.verifier.AttestationApplicationId
import com.android.keyattestation.verifier.AttestationPackageInfo
import com.android.keyattestation.verifier.GoogleTrustAnchors
import com.android.keyattestation.verifier.SecurityLevel
import com.android.keyattestation.verifier.VerificationResult
import com.android.keyattestation.verifier.VerifiedBootState
import com.android.keyattestation.verifier.Verifier
import com.android.keyattestation.verifier.challengecheckers.ChallengeMatcher
import com.android.keyattestation.verifier.getGoogleRevocationStatusFromWeb
import com.google.gson.Gson
import com.google.gson.GsonBuilder
import com.google.gson.JsonArray
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.google.protobuf.ByteString
import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import java.io.InputStreamReader
import java.math.BigInteger
import java.net.InetSocketAddress
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.nio.file.Path
import java.security.MessageDigest
import java.security.PublicKey
import java.security.SecureRandom
import java.security.Signature
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.time.Instant
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import kotlin.math.acos
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

private const val PACKAGE_NAME = "dev.humanpulse.poc"
private const val DEFAULT_PORT = 8787
private const val CHALLENGE_TTL_MS = 120_000L
private const val REVOCATION_CACHE_MS = 300_000L
private const val BUZZ_STRONG_MIN_STILL_RATIO = 1.5
private const val BUZZ_STRONG_MIN_ON_OFF_CONTRAST = 1.15
private const val BUZZ_COMPENSATED_MIN_STILL_RATIO = 1.3
private const val BUZZ_COMPENSATED_MIN_ON_OFF_CONTRAST = 1.25
private const val BUZZ_COMPENSATED_MIN_DETECTED_FRACTION = 0.6

private val gson = Gson()
private val prettyGson = GsonBuilder().setPrettyPrinting().create()
private val b64 = Base64.getEncoder()
private val b64dec = Base64.getDecoder()

class ChallengeState(
  val id: String,
  val challenge: ByteArray,
  val createdAtMs: Long,
  val expiresAtMs: Long,
  val taskJson: String,
) {
  @Volatile var publicKey: PublicKey? = null
  @Volatile var attestationSummary: JsonObject? = null
  @Volatile var consumed: Boolean = false

  fun expired(now: Long = System.currentTimeMillis()) = now > expiresAtMs
}

class RevocationCache {
  @Volatile private var cachedAtMs = 0L
  @Volatile private var cached: Set<String> = emptySet()

  @Synchronized
  fun get(): Set<String> {
    val now = System.currentTimeMillis()
    if (now - cachedAtMs < REVOCATION_CACHE_MS) return cached
    cached = getGoogleRevocationStatusFromWeb()
    cachedAtMs = now
    return cached
  }
}

class VerifierService {
  private val random = SecureRandom()
  private val challenges = ConcurrentHashMap<String, ChallengeState>()
  private val revocationCache = RevocationCache()
  private val verifier: Verifier
  private val signatureConfigured: Boolean

  init {
    val signatureHex = System.getenv("HP_EXPECTED_SIGNING_CERT_SHA256")
      ?.lowercase()
      ?.replace(":", "")
      ?.filter { it.isLetterOrDigit() }
    signatureConfigured = !signatureHex.isNullOrEmpty()
    val signatures = if (signatureConfigured) {
      setOf(ByteString.copyFrom(hexToBytes(signatureHex!!)))
    } else {
      emptySet()
    }
    val minimumAppVersion = System.getenv("HP_MIN_APP_VERSION")?.toBigIntegerOrNull() ?: BigInteger.ONE
    val expectedAppId = AttestationApplicationId(
      packages = setOf(AttestationPackageInfo(PACKAGE_NAME, minimumAppVersion)),
      signatures = signatures,
    )
    verifier = Verifier(
      GoogleTrustAnchors,
      { revocationCache.get() },
      { Instant.now() },
      expectedAppId,
    )
  }

  fun newChallenge(): JsonObject {
    val challenge = ByteArray(32).also(random::nextBytes)
    val id = ByteArray(12).also(random::nextBytes).joinToString("") { "%02x".format(it) }
    val now = System.currentTimeMillis()
    val task = newTask()
    val taskJson = gson.toJson(task)
    challenges[id] = ChallengeState(id, challenge, now, now + CHALLENGE_TTL_MS, taskJson)
    return JsonObject().apply {
      addProperty("challengeId", id)
      addProperty("challengeBase64", b64.encodeToString(challenge))
      addProperty("expiresAtMs", now + CHALLENGE_TTL_MS)
      addProperty("taskJson", taskJson)
      add("task", task)
    }
  }

  private fun newTask(): JsonObject {
    val directions = listOf("left", "right", "forward", "back")
    val buzzPattern = JsonArray()
    val pulseCount = 4 + random.nextInt(2)
    for (pulse in 0 until pulseCount) {
      buzzPattern.add(70 + random.nextInt(101))
      if (pulse != pulseCount - 1) buzzPattern.add(180 + random.nextInt(141))
    }
    return JsonObject().apply {
      addProperty("version", 2)
      addProperty("tiltDirection", directions[random.nextInt(directions.size)])
      addProperty("tiltMinDeg", 22 + random.nextInt(9))
      addProperty("tiltHoldMs", 220 + random.nextInt(131))
      addProperty("placementOrientation", "faceDown")
      add("buzzPatternMs", buzzPattern)
      addProperty("maxRunMs", 30_000)
    }
  }

  fun verifyAttestation(request: JsonObject): Pair<Int, JsonObject> {
    val challengeId = request.get("challengeId")?.asString ?: return 400 to error("missing challengeId")
    val state = challenges[challengeId] ?: return 404 to error("unknown challengeId")
    if (state.expired()) return 410 to error("challenge expired")
    if (state.publicKey != null) return 409 to error("challenge already attested")

    val chainJson = request.getAsJsonArray("certificateChain")
      ?: return 400 to error("missing certificateChain")
    val certificates = try {
      parseCertificates(chainJson.map { it.asString })
    } catch (e: Exception) {
      return 400 to error("certificate parsing failed: ${e.message}")
    }

    val result = try {
      verifier.verify(certificates, ChallengeMatcher(state.challenge))
    } catch (e: Exception) {
      return 500 to error("verifier error: ${e.message}")
    }

    return when (result) {
      is VerificationResult.Success -> {
        val summary = JsonObject().apply {
          addProperty("securityLevel", result.securityLevel.name)
          addProperty("verifiedBootState", result.verifiedBootState.name)
          addProperty("deviceLocked", result.deviceLocked)
          addProperty("challengeBound", true)
          addProperty("signatureCheckConfigured", signatureConfigured)
        }
        if (result.securityLevel == SecurityLevel.SOFTWARE) {
          403 to error("software-backed attestation rejected")
        } else if (!result.deviceLocked) {
          val reason = "bootloader unlocked: deviceLocked=false"
          saveRejection(challengeId, reason, request, summary)
          403 to error(reason)
        } else if (result.verifiedBootState != VerifiedBootState.VERIFIED) {
          val reason = "verified boot state rejected: verifiedBootState=${result.verifiedBootState}"
          saveRejection(challengeId, reason, request, summary)
          403 to error(reason)
        } else {
          state.publicKey = result.publicKey
          state.attestationSummary = summary
          JsonObject().apply {
            addProperty("ok", true)
            add("attestation", summary)
            if (!signatureConfigured) {
              addProperty("warning", "HP_EXPECTED_SIGNING_CERT_SHA256 is not configured; package version is checked but signing-certificate pinning is not")
            }
          }.let { 200 to it }
        }
      }
      VerificationResult.ChallengeMismatch -> 403 to error("challenge mismatch")
      is VerificationResult.PathValidationFailure -> 403 to error("certificate path validation failed: ${result.cause.message}")
      is VerificationResult.ChainParsingFailure -> 400 to error("certificate chain parsing failed: ${result.cause.message}")
      is VerificationResult.ExtensionParsingFailure -> 403 to error("attestation extension parsing failed: ${result.cause.message}")
      is VerificationResult.ConstraintViolation -> 403 to error("attestation constraint failed [${result.constraintLabel}]: ${result.cause}")
      VerificationResult.SoftwareAttestationUnsupported -> 403 to error("software attestation unsupported")
    }
  }

  fun verifyRun(request: JsonObject): Pair<Int, JsonObject> {
    val challengeId = request.get("challengeId")?.asString ?: return 400 to error("missing challengeId")
    val state = challenges[challengeId] ?: return 404 to error("unknown challengeId")
    if (state.expired()) return 410 to error("challenge expired")
    if (state.consumed) return 409 to error("challenge already consumed")
    val publicKey = state.publicKey ?: return 409 to error("attestation not verified yet")

    val payloadJson = request.get("payloadJson")?.asString ?: return 400 to error("missing payloadJson")
    val payloadBytes = payloadJson.toByteArray(StandardCharsets.UTF_8)
    val expectedHash = sha256(payloadBytes)
    val suppliedHash = request.get("payloadSha256")?.asString?.lowercase()
    if (suppliedHash == null || !MessageDigest.isEqual(hexToBytes(suppliedHash), expectedHash)) {
      return 400 to error("payloadSha256 mismatch")
    }

    val signatureBytes = try {
      b64dec.decode(request.get("signatureBase64")?.asString ?: return 400 to error("missing signatureBase64"))
    } catch (e: IllegalArgumentException) {
      return 400 to error("invalid signatureBase64")
    }
    val valid = try {
      Signature.getInstance("SHA256withECDSA").run {
        initVerify(publicKey)
        update(payloadBytes)
        verify(signatureBytes)
      }
    } catch (e: Exception) {
      return 500 to error("signature verification error: ${e.message}")
    }
    if (!valid) {
      saveRejection(challengeId, "signature verification failed", request)
      return 403 to error("signature verification failed")
    }

    val payload = try {
      JsonParser.parseString(payloadJson).asJsonObject
    } catch (e: Exception) {
      return 400 to error("payloadJson is not valid JSON object")
    }
    if (payload.get("challengeId")?.asString != challengeId) {
      return 403 to error("payload challengeId mismatch")
    }
    if (payload.get("taskJson")?.asString != state.taskJson) {
      saveRejection(challengeId, "server task binding mismatch", request)
      return 403 to error("server task binding mismatch")
    }

    val consistency = evaluatePhysicalConsistency(payload, state.taskJson)
    if (!consistency.get("ok").asBoolean) {
      val failures = consistency.getAsJsonArray("failures").joinToString("; ") { it.asString }
      saveRejection(challengeId, "physical consistency failed: $failures", request, consistency)
      return 403 to error("physical consistency failed: $failures")
    }

    state.consumed = true
    val saved = saveRun(challengeId, request, state, consistency)
    return 200 to JsonObject().apply {
      addProperty("ok", true)
      addProperty("outcome", "attested-signature-and-physical-consistency-verified")
      addProperty("saved", saved.toString())
      add("attestation", state.attestationSummary)
      add("physicalConsistency", consistency)
      addProperty("securityNote", "The hardware-backed key signed this payload and the server checked physical consistency; this does not prove sensor provenance or humanity")
    }
  }

  private fun saveRejection(challengeId: String, reason: String, request: JsonObject, details: JsonObject? = null) {
    try {
      val logDir = Path.of("logs")
      Files.createDirectories(logDir)
      val record = JsonObject().apply {
        addProperty("schema", "human-pulse-attestation-rejection/1")
        addProperty("receivedAt", Instant.now().toString())
        addProperty("challengeId", challengeId)
        addProperty("reason", reason)
        if (details != null) add("details", details)
        add("request", request)
      }
      val timestamp = Instant.now().toString().replace(":", "-")
      Files.writeString(logDir.resolve("$timestamp-$challengeId-rejected.json"), prettyGson.toJson(record), StandardCharsets.UTF_8)
    } catch (_: Exception) {
    }
  }

  private fun saveRun(challengeId: String, request: JsonObject, state: ChallengeState, consistency: JsonObject): Path {
    val logDir = Path.of("logs")
    Files.createDirectories(logDir)
    val record = JsonObject().apply {
      addProperty("schema", "human-pulse-attestation-poc/3")
      addProperty("receivedAt", Instant.now().toString())
      addProperty("challengeId", challengeId)
      add("attestation", state.attestationSummary)
      add("physicalConsistency", consistency)
      add("payload", JsonParser.parseString(request.get("payloadJson").asString).asJsonObject)
      addProperty("payloadSha256", request.get("payloadSha256").asString)
      addProperty("signatureBase64", request.get("signatureBase64").asString)
    }
    val timestamp = Instant.now().toString().replace(":", "-")
    val path = logDir.resolve("$timestamp-$challengeId-verified.json")
    Files.writeString(path, prettyGson.toJson(record), StandardCharsets.UTF_8)
    return path
  }
}

private data class SensorSample(
  val tMs: Double,
  val type: String,
  val x: Double,
  val y: Double,
  val z: Double,
  val w: Double?,
)

private fun evaluatePhysicalConsistency(payload: JsonObject, taskJson: String): JsonObject {
  val result = JsonObject()
  val checks = JsonObject()
  val metrics = JsonObject()
  val failuresArray = JsonArray()
  val failureMessages = mutableListOf<String>()
  var score = 0

  fun addMetric(name: String, value: Number) {
    metrics.addProperty(name, value)
  }

  fun check(name: String, points: Int, passed: Boolean, critical: Boolean, detail: String) {
    checks.add(name, JsonObject().apply {
      addProperty("passed", passed)
      addProperty("points", points)
      addProperty("detail", detail)
    })
    if (passed) {
      score += points
    } else if (critical) {
      failureMessages.add("$name: $detail")
    }
  }

  val task = try {
    JsonParser.parseString(taskJson).asJsonObject
  } catch (e: Exception) {
    JsonObject()
  }
  val expectedDirection = task.get("tiltDirection")?.asString.orEmpty()
  val expectedTiltMinDeg = task.get("tiltMinDeg")?.asDouble ?: 0.0
  val expectedBuzzPattern = task.getAsJsonArray("buzzPatternMs")?.map { it.asLong } ?: emptyList()
  val expectedPlacementOrientation = task.get("placementOrientation")?.asString ?: "faceUp"

  val events = payload.getAsJsonArray("events")?.mapNotNull {
    if (it.isJsonObject) it.asJsonObject else null
  } ?: emptyList()
  fun eventTime(name: String): Double? =
    events.firstOrNull { it.get("name")?.asString == name }?.get("tMs")?.asDouble

  val taskReadyT = eventTime("task-ready")
  val tiltT = eventTime("tilt-reached")
  val tapT = eventTime("tap")
  val placedT = eventTime("placed")
  val buzzT = eventTime("buzz")
  val timingDetail = "tilt=$tiltT tap=$tapT placed=$placedT buzz=$buzzT"
  val eventsPresent = tiltT != null && tapT != null && placedT != null && buzzT != null
  val timingOk = eventsPresent &&
    tiltT!! >= 0.0 &&
    tapT!! > tiltT &&
    placedT!! > tapT &&
    buzzT!! >= placedT &&
    placedT - tapT >= 250.0 &&
    buzzT - placedT <= 500.0 &&
    buzzT <= (task.get("maxRunMs")?.asDouble ?: 30_000.0)
  check("event-order-and-timing", 10, timingOk, critical = true, timingDetail)

  val samples = parseSamples(payload)
  val runObj = payload.getAsJsonObject("run")
  val actualDirection = runObj?.get("tiltDirection")?.asString.orEmpty()
  val tiltPeak = runObj?.get("tiltPeakDeg")?.asDouble ?: 0.0
  val tiltMotion = if (tiltT != null) {
    evaluateTiltMotion(samples, taskReadyT ?: 0.0, tiltT, expectedDirection, expectedTiltMinDeg)
  } else {
    JsonObject().apply {
      addProperty("passed", false)
      addProperty("measuredTiltDeg", 0.0)
      addProperty("detail", "missing tilt-reached event")
    }
  }
  tiltMotion.entrySet().forEach { (key, value) ->
    if (key != "passed" && key != "detail") metrics.add(key, value)
  }
  addMetric("reportedTiltPeakDeg", tiltPeak)
  check(
    "server-tilt-task",
    15,
    actualDirection == expectedDirection &&
      tiltPeak >= expectedTiltMinDeg - 2.0 &&
      tiltMotion.get("passed").asBoolean,
    critical = true,
    "expected=$expectedDirection/$expectedTiltMinDeg reported=$actualDirection/$tiltPeak measured=${tiltMotion.get("detail").asString}",
  )

  val actualBuzzPattern = try {
    runObj?.getAsJsonArray("buzzPatternMs")?.map { it.asLong } ?: emptyList()
  } catch (e: Exception) {
    emptyList()
  }
  check(
    "server-buzz-pattern",
    5,
    actualBuzzPattern == expectedBuzzPattern,
    critical = true,
    "expected=$expectedBuzzPattern actual=$actualBuzzPattern",
  )

  val sampleTypes = samples.map { it.type }.toSet()
  val sampleDuration = if (samples.isEmpty()) 0.0 else samples.maxOf { it.tMs } - samples.minOf { it.tMs }
  addMetric("sampleCount", samples.size)
  addMetric("sampleDurationMs", sampleDuration)
  check(
    "sensor-coverage",
    5,
    samples.size >= 400 &&
      sampleDuration >= 1500.0 &&
      "accelerometer" in sampleTypes &&
      "gyroscope" in sampleTypes &&
      ("gravity" in sampleTypes || "rotation" in sampleTypes || "gameRotation" in sampleTypes),
    critical = false,
    "count=${samples.size} durationMs=$sampleDuration types=$sampleTypes",
  )

  if (placedT != null) {
    val placement = evaluatePlacement(samples, placedT, expectedPlacementOrientation)
    placement.entrySet().forEach { (key, value) -> metrics.add(key, value) }
    check(
      "physical-placement",
      20,
      placement.get("passed").asBoolean,
      critical = true,
      placement.get("detail").asString,
    )
  } else {
    check("physical-placement", 20, false, critical = true, "missing placed event")
  }

  if (buzzT != null && expectedBuzzPattern.size >= 3) {
    val buzz = evaluateBuzzResponse(samples, buzzT, expectedBuzzPattern)
    buzz.entrySet().forEach { (key, value) -> metrics.add(key, value) }
    check(
      "vibration-coupling",
      30,
      buzz.get("passed").asBoolean,
      critical = true,
      buzz.get("detail").asString,
    )
  } else {
    check("vibration-coupling", 30, false, critical = true, "missing buzz event or invalid pattern")
  }

  if (placedT != null && expectedPlacementOrientation == "faceDown") {
    val environment = evaluateFaceDownEnvironment(samples, placedT)
    environment.entrySet().forEach { (key, value) ->
      if (key != "passed" && key != "detail") metrics.add("faceDown" + key.replaceFirstChar { it.uppercase() }, value)
    }
    check(
      "face-down-environment",
      5,
      environment.get("passed").asBoolean,
      critical = false,
      environment.get("detail").asString,
    )
  } else {
    check("face-down-environment", 5, false, critical = false, "face-down placement not requested or missing placed event")
  }

  val touchDownT = payload.getAsJsonArray("touchEvents")?.mapNotNull {
    if (it.isJsonObject) it.asJsonObject else null
  }?.firstOrNull { it.get("name")?.asString == "down" }?.get("tMs")?.asDouble
  val tapMotionCenterT = touchDownT ?: tapT
  if (tapMotionCenterT != null) {
    val tapMotion = evaluateTapMotion(samples, tapMotionCenterT)
    tapMotion.entrySet().forEach { (key, value) ->
      if (key != "passed" && key != "detail") metrics.add("tap" + key.replaceFirstChar { it.uppercase() }, value)
    }
    check(
      "tap-physical-transient",
      0,
      tapMotion.get("passed").asBoolean,
      critical = false,
      tapMotion.get("detail").asString,
    )
  } else {
    check("tap-physical-transient", 0, false, critical = false, "missing tap/down event")
  }

  val touch = evaluateTouchEvents(payload)
  touch.entrySet().forEach { (key, value) ->
    if (key != "passed" && key != "detail") metrics.add("touch" + key.replaceFirstChar { it.uppercase() }, value)
  }
  check(
    "touch-contact-metadata",
    5,
    touch.get("passed").asBoolean,
    critical = false,
    touch.get("detail").asString,
  )

  failureMessages.forEach { failuresArray.add(it) }
  val ok = failureMessages.isEmpty() && score >= 80
  result.addProperty("ok", ok)
  result.addProperty("score", score)
  result.addProperty("threshold", 80)
  result.add("checks", checks)
  result.add("metrics", metrics)
  result.add("failures", failuresArray)
  result.addProperty("interpretation", "physical consistency evidence only; not sensor provenance or human proof")
  return result
}

private fun parseSamples(payload: JsonObject): List<SensorSample> {
  val array = payload.getAsJsonArray("sensorSamples") ?: return emptyList()
  return array.mapNotNull { element ->
    try {
      val row = element.asJsonArray
      SensorSample(
        tMs = row[0].asDouble,
        type = row[1].asString,
        x = row[2].asDouble,
        y = row[3].asDouble,
        z = row[4].asDouble,
        w = if (row.size() > 5) row[5].asDouble else null,
      )
    } catch (e: Exception) {
      null
    }
  }
}

private fun evaluateTiltMotion(
  samples: List<SensorSample>,
  taskReadyT: Double,
  tiltT: Double,
  direction: String,
  minimumDeg: Double,
): JsonObject {
  val rotationSamples = samples.filter {
    (it.type == "gameRotation" || it.type == "rotation") && it.tMs >= taskReadyT && it.tMs <= tiltT
  }.sortedBy { it.tMs }
  if (rotationSamples.size < 5) {
    return JsonObject().apply {
      addProperty("passed", false)
      addProperty("measuredTiltDeg", 0.0)
      addProperty("detail", "insufficient rotation samples=${rotationSamples.size}")
    }
  }

  var baseline = rotationMatrixFromVector(rotationSamples.first())
  var measuredPeak = 0.0
  for (sample in rotationSamples.drop(1)) {
    val current = rotationMatrixFromVector(sample)
    val rv = relativeRotation(baseline, current)
    var progress = when (direction) {
      "forward" -> -rv[0]
      "back" -> rv[0]
      "left" -> -rv[1]
      else -> rv[1]
    }
    if (progress < 0.0) {
      baseline = current
      progress = 0.0
    }
    measuredPeak = max(measuredPeak, progress)
  }

  return JsonObject().apply {
    addProperty("passed", measuredPeak >= minimumDeg - 2.0)
    addProperty("measuredTiltDeg", measuredPeak)
    addProperty("rotationSampleCount", rotationSamples.size)
    addProperty("detail", "direction=$direction measuredPeakDeg=$measuredPeak rotationSamples=${rotationSamples.size}")
  }
}

private fun rotationMatrixFromVector(sample: SensorSample): DoubleArray {
  val x = sample.x
  val y = sample.y
  val z = sample.z
  val w = sample.w ?: sqrt(max(0.0, 1.0 - x * x - y * y - z * z))
  return doubleArrayOf(
    1.0 - 2.0 * (y * y + z * z),
    2.0 * (x * y - w * z),
    2.0 * (x * z + w * y),
    2.0 * (x * y + w * z),
    1.0 - 2.0 * (x * x + z * z),
    2.0 * (y * z - w * x),
    2.0 * (x * z - w * y),
    2.0 * (y * z + w * x),
    1.0 - 2.0 * (x * x + y * y),
  )
}

private fun relativeRotation(from: DoubleArray, to: DoubleArray): DoubleArray {
  fun m(i: Int, j: Int) =
    from[0 * 3 + i] * to[0 * 3 + j] +
      from[1 * 3 + i] * to[1 * 3 + j] +
      from[2 * 3 + i] * to[2 * 3 + j]
  val trace = m(0, 0) + m(1, 1) + m(2, 2)
  val theta = acos(max(-1.0, min(1.0, (trace - 1.0) / 2.0)))
  if (theta < 1e-6) return doubleArrayOf(0.0, 0.0, 0.0)
  val k = theta * 180.0 / Math.PI / (2.0 * kotlin.math.sin(theta))
  return doubleArrayOf(
    (m(2, 1) - m(1, 2)) * k,
    (m(0, 2) - m(2, 0)) * k,
    (m(1, 0) - m(0, 1)) * k,
  )
}

private fun evaluatePlacement(samples: List<SensorSample>, placedT: Double, orientation: String): JsonObject {
  val gravityRows = samples.filter {
    it.type == "gravity" && it.tMs >= placedT && it.tMs <= placedT + 500.0
  }
  val flatnessValues = gravityRows.mapNotNull {
    val norm = sqrt(it.x * it.x + it.y * it.y + it.z * it.z)
    if (norm > 0.0) {
      val screenUpAngle = acos(max(-1.0, min(1.0, it.z / norm))) * 180.0 / Math.PI
      if (orientation == "faceDown") 180.0 - screenUpAngle else screenUpAngle
    } else null
  }
  val averageFlatness = if (flatnessValues.isEmpty()) 180.0 else flatnessValues.average()

  val gyroRows = samples.filter {
    it.type == "gyroscope" && it.tMs >= placedT - 600.0 && it.tMs <= placedT - 100.0
  }
  val gyroRms = if (gyroRows.isEmpty()) {
    Double.POSITIVE_INFINITY
  } else {
    sqrt(gyroRows.map {
      val magnitude = sqrt(it.x * it.x + it.y * it.y + it.z * it.z) * 180.0 / Math.PI
      magnitude * magnitude
    }.average())
  }

  val passed = flatnessValues.size >= 5 && gyroRows.size >= 5 && averageFlatness <= 12.0 && gyroRms <= 6.0
  return JsonObject().apply {
    addProperty("passed", passed)
    addProperty("placementOrientation", orientation)
    addProperty("averagePostPlacementFlatnessDeg", averageFlatness)
    addProperty("prePlacementGyroRmsDegS", gyroRms)
    addProperty("detail", "orientation=$orientation flatnessDeg=$averageFlatness gyroRmsDegS=$gyroRms gravitySamples=${flatnessValues.size} gyroSamples=${gyroRows.size}")
  }
}

private fun evaluateFaceDownEnvironment(samples: List<SensorSample>, placedT: Double): JsonObject {
  val lightRows = samples.filter { it.type == "light" }.sortedBy { it.tMs }
  val preLightRows = lightRows.filter { it.tMs <= placedT - 100.0 }
  val postLightRows = lightRows.filter { it.tMs >= placedT + 100.0 }
  val preLuxValues = preLightRows.map { it.x }
  val preLux = if (preLuxValues.isEmpty()) Double.NaN else preLuxValues.average()
  val finalLux = when {
    postLightRows.isNotEmpty() -> postLightRows.map { it.x }.average()
    lightRows.isNotEmpty() -> lightRows.last().x
    else -> Double.NaN
  }
  val lightDropped = !preLux.isNaN() && !finalLux.isNaN() && preLux >= 4.0 &&
    finalLux <= max(1.0, preLux * 0.3)

  val allProximityRows = samples.filter { it.type == "proximity" }.sortedBy { it.tMs }
  val proximityWindowRows = allProximityRows.filter { it.tMs >= placedT && it.tMs <= placedT + 1000.0 }
  val carriedProximity = allProximityRows.lastOrNull { it.tMs <= placedT + 1000.0 }
  val proximityChanged = allProximityRows.map { it.x }.distinct().size > 1
  val proximityAvailable = proximityChanged
  val proximityNearFraction = if (proximityWindowRows.isEmpty()) 0.0 else proximityWindowRows.count { it.x <= 1.0 }.toDouble() / proximityWindowRows.size
  val proximityNear = proximityAvailable && carriedProximity != null && carriedProximity.x <= 1.0
  val passed = proximityNear || lightDropped

  return JsonObject().apply {
    addProperty("passed", passed)
    addProperty("preLux", preLux)
    addProperty("postLux", finalLux)
    addProperty("lightDropped", lightDropped)
    addProperty("proximityAvailable", proximityAvailable)
    addProperty("proximityNear", proximityNear)
    addProperty("proximityNearFraction", proximityNearFraction)
    addProperty("proximityCarriedValue", carriedProximity?.x ?: Double.NaN)
    addProperty("lightSampleCount", lightRows.size)
    addProperty("detail", "preLux=$preLux finalLux=$finalLux lightDropped=$lightDropped proximityAvailable=$proximityAvailable proximityNear=$proximityNear proximityValue=${carriedProximity?.x} proximityFraction=$proximityNearFraction lightSamples=${lightRows.size} proximitySamples=${allProximityRows.size}")
  }
}

private fun evaluateTapMotion(samples: List<SensorSample>, tapT: Double): JsonObject {
  val linear = samples.filter { it.type == "linearAcceleration" }
  val source = if (linear.isNotEmpty()) linear else samples.filter { it.type == "accelerometer" }

  fun sampleDeltas(startOffset: Double, endOffset: Double): Pair<List<Double>, Int> {
    val rows = source.filter { it.tMs >= tapT + startOffset && it.tMs <= tapT + endOffset }.sortedBy { it.tMs }
    if (rows.size < 3) return emptyList<Double>() to rows.size
    val deltas = mutableListOf<Double>()
    for (index in 1 until rows.size) {
      val previous = rows[index - 1]
      val current = rows[index]
      val dx = current.x - previous.x
      val dy = current.y - previous.y
      val dz = current.z - previous.z
      deltas.add(sqrt(dx * dx + dy * dy + dz * dz))
    }
    return deltas to rows.size
  }

  fun median(values: List<Double>): Double {
    if (values.isEmpty()) return 0.0
    val sorted = values.sorted()
    val middle = sorted.size / 2
    return if (sorted.size % 2 == 0) (sorted[middle - 1] + sorted[middle]) / 2.0 else sorted[middle]
  }

  val pre = sampleDeltas(-500.0, -120.0)
  val transient = sampleDeltas(-100.0, 180.0)
  val preMax = pre.first.maxOrNull() ?: 0.0
  val preMedian = median(pre.first)
  val transientMax = transient.first.maxOrNull() ?: 0.0
  val maxRatio = transientMax / max(preMax, 0.05)
  val medianRatio = transientMax / max(preMedian, 0.05)
  val passed = pre.second >= 5 && transient.second >= 5 && medianRatio >= 1.5 && transientMax >= 0.2
  return JsonObject().apply {
    addProperty("passed", passed)
    addProperty("preTapMaxDelta", preMax)
    addProperty("preTapMedianDelta", preMedian)
    addProperty("tapTransientMaxDelta", transientMax)
    addProperty("tapTransientRatio", maxRatio)
    addProperty("tapTransientToMedianRatio", medianRatio)
    addProperty("detail", "maxDeltaRatio=$maxRatio medianRatio=$medianRatio preMaxDelta=$preMax preMedianDelta=$preMedian transientMaxDelta=$transientMax samples=${pre.second}/${transient.second}")
  }
}

private fun evaluateTouchEvents(payload: JsonObject): JsonObject {
  val touches = payload.getAsJsonArray("touchEvents")?.mapNotNull {
    if (it.isJsonObject) it.asJsonObject else null
  } ?: emptyList()
  val down = touches.firstOrNull { it.get("name")?.asString == "down" }
  val up = touches.firstOrNull { it.get("name")?.asString == "up" && (down == null || it.get("tMs").asDouble >= down.get("tMs").asDouble) }
  val duration = if (down != null && up != null) up.get("tMs").asDouble - down.get("tMs").asDouble else -1.0
  val maxSize = touches.mapNotNull { it.get("size")?.asDouble }.maxOrNull() ?: 0.0
  val maxTouchMajor = touches.mapNotNull { it.get("touchMajor")?.asDouble }.maxOrNull() ?: 0.0
  val pressures = touches.mapNotNull { it.get("pressure")?.asDouble }
  val maxPressure = pressures.maxOrNull() ?: 0.0
  val moveCount = touches.count { it.get("name")?.asString == "move" }
  val toolType = down?.get("toolType")?.asInt ?: -1
  val contactAreaPresent = maxSize > 0.0 || maxTouchMajor > 0.0
  val passed = down != null && up != null && duration >= 20.0 && duration <= 900.0 && contactAreaPresent && toolType == 1

  return JsonObject().apply {
    addProperty("passed", passed)
    addProperty("touchDurationMs", duration)
    addProperty("maxTouchSize", maxSize)
    addProperty("maxTouchMajor", maxTouchMajor)
    addProperty("maxTouchPressure", maxPressure)
    addProperty("touchMoveCount", moveCount)
    addProperty("touchToolType", toolType)
    addProperty("detail", "durationMs=$duration maxSize=$maxSize touchMajor=$maxTouchMajor pressure=$maxPressure moves=$moveCount toolType=$toolType events=${touches.size}")
  }
}

private fun evaluateBuzzResponse(samples: List<SensorSample>, buzzT: Double, pattern: List<Long>): JsonObject {
  val accelerometer = samples.filter { it.type == "accelerometer" }
  val source = if (accelerometer.isNotEmpty()) accelerometer else samples.filter { it.type == "linearAcceleration" }

  fun axisDeviation(offsetStartMs: Double, offsetEndMs: Double): Pair<Double, Int> {
    val rows = source.filter { it.tMs >= buzzT + offsetStartMs && it.tMs <= buzzT + offsetEndMs }
    if (rows.size < 3) return 0.0 to rows.size
    val meanX = rows.map { it.x }.average()
    val meanY = rows.map { it.y }.average()
    val meanZ = rows.map { it.z }.average()
    fun deviation(selector: (SensorSample) -> Double, mean: Double) =
      sqrt(rows.map { val d = selector(it) - mean; d * d }.average())
    return ((deviation({ it.x }, meanX) + deviation({ it.y }, meanY) + deviation({ it.z }, meanZ)) / 3.0) to rows.size
  }

  val pre = axisDeviation(-700.0, -80.0)
  val onDeviations = mutableListOf<Double>()
  val offDeviations = mutableListOf<Double>()
  val segmentJson = JsonArray()
  var cursor = 0.0
  var sparseSegments = 0
  pattern.forEachIndexed { index, duration ->
    val edge = min(20.0, duration * 0.25)
    val start = cursor + edge
    val end = cursor + duration - edge
    val deviation = if (end > start) axisDeviation(start, end) else 0.0 to 0
    if (deviation.second < 3) sparseSegments++
    if (index % 2 == 0) onDeviations.add(deviation.first) else offDeviations.add(deviation.first)
    segmentJson.add(JsonObject().apply {
      addProperty("index", index)
      addProperty("kind", if (index % 2 == 0) "on" else "off")
      addProperty("durationMs", duration)
      addProperty("axisDeviation", deviation.first)
      addProperty("sampleCount", deviation.second)
    })
    cursor += duration
  }

  val meanOn = if (onDeviations.isEmpty()) 0.0 else onDeviations.average()
  val meanOff = if (offDeviations.isEmpty()) 0.005 else offDeviations.average()
  val baseline = max(pre.first, 0.005)
  val ratio = meanOn / baseline
  val contrast = meanOn / max(meanOff, 0.005)
  val detectedPulses = onDeviations.count { it >= max(baseline * 1.4, 0.04) }
  val requiredDetections = max(2, (onDeviations.size + 1) / 2)
  val enoughSamples = pre.second >= 8 && sparseSegments <= max(1, pattern.size / 3)
  val onCount = onDeviations.size
  val detectedFraction = if (onCount == 0) 0.0 else detectedPulses.toDouble() / onCount
  val strongPass = ratio >= BUZZ_STRONG_MIN_STILL_RATIO &&
    contrast >= BUZZ_STRONG_MIN_ON_OFF_CONTRAST &&
    detectedPulses >= requiredDetections
  val compensatedPass = ratio >= BUZZ_COMPENSATED_MIN_STILL_RATIO &&
    contrast >= BUZZ_COMPENSATED_MIN_ON_OFF_CONTRAST &&
    detectedFraction >= BUZZ_COMPENSATED_MIN_DETECTED_FRACTION
  val passPath = when {
    strongPass -> "strong"
    compensatedPass -> "compensated"
    else -> "none"
  }
  val passed = enoughSamples && passPath != "none"

  return JsonObject().apply {
    addProperty("passed", passed)
    addProperty("buzzPreAxisDeviation", pre.first)
    addProperty("buzzMeanOnAxisDeviation", meanOn)
    addProperty("buzzMeanOffAxisDeviation", meanOff)
    addProperty("buzzStillRatio", ratio)
    addProperty("buzzOnOffContrast", contrast)
    addProperty("detectedPulses", detectedPulses)
    addProperty("requiredDetections", requiredDetections)
    addProperty("buzzPassPath", passPath)
    addProperty("buzzDetectedFraction", detectedFraction)
    addProperty("buzzOnPulseCount", onCount)
    add("buzzSegments", segmentJson)
    addProperty("detail", "ratio=$ratio contrast=$contrast detected=$detectedPulses/$onCount required=$requiredDetections path=$passPath pre=${pre.first} meanOn=$meanOn meanOff=$meanOff sparseSegments=$sparseSegments")
  }
}

fun main() {
  val service = VerifierService()
  val port = System.getenv("HP_PORT")?.toIntOrNull() ?: DEFAULT_PORT
  val server = HttpServer.create(InetSocketAddress("127.0.0.1", port), 0)
  server.executor = Executors.newCachedThreadPool()
  server.createContext("/api/challenge") { exchange -> handle(exchange) { service.newChallenge() } }
  server.createContext("/api/attestation") { exchange ->
    handle(exchange) {
      val (status, response) = service.verifyAttestation(readJson(exchange))
      send(exchange, status, response)
      null
    }
  }
  server.createContext("/api/run") { exchange ->
    handle(exchange) {
      val (status, response) = service.verifyRun(readJson(exchange))
      send(exchange, status, response)
      null
    }
  }
  server.start()
  println("HumanPulse local verifier listening on http://127.0.0.1:$port")
  println("For USB testing run: adb reverse tcp:$port tcp:$port")
}

private fun handle(exchange: HttpExchange, block: () -> JsonObject?) {
  try {
    addCommonHeaders(exchange)
    if (exchange.requestMethod == "OPTIONS") {
      exchange.sendResponseHeaders(204, -1)
      return
    }
    if (exchange.requestMethod != "POST") {
      send(exchange, 405, error("method not allowed"))
      return
    }
    val direct = block()
    if (direct != null) send(exchange, 200, direct)
  } catch (e: Exception) {
    send(exchange, 500, error("server error: ${e.message}"))
  } finally {
    exchange.close()
  }
}

private fun addCommonHeaders(exchange: HttpExchange) {
  exchange.responseHeaders.add("Access-Control-Allow-Origin", "*")
  exchange.responseHeaders.add("Access-Control-Allow-Headers", "content-type")
  exchange.responseHeaders.add("Access-Control-Allow-Methods", "POST, OPTIONS")
}

private fun readJson(exchange: HttpExchange): JsonObject =
  InputStreamReader(exchange.requestBody, StandardCharsets.UTF_8).use {
    JsonParser.parseReader(it).asJsonObject
  }

private fun send(exchange: HttpExchange, status: Int, body: JsonObject) {
  val bytes = gson.toJson(body).toByteArray(StandardCharsets.UTF_8)
  exchange.responseHeaders.add("Content-Type", "application/json; charset=utf-8")
  exchange.sendResponseHeaders(status, bytes.size.toLong())
  exchange.responseBody.use { it.write(bytes) }
}

private fun error(message: String) = JsonObject().apply {
  addProperty("ok", false)
  addProperty("error", message)
}

private fun parseCertificates(encodedChain: List<String>): List<X509Certificate> {
  val factory = CertificateFactory.getInstance("X.509")
  return encodedChain.map {
    factory.generateCertificate(b64dec.decode(it).inputStream()) as X509Certificate
  }
}

private fun sha256(bytes: ByteArray): ByteArray = MessageDigest.getInstance("SHA-256").digest(bytes)

private fun hexToBytes(hex: String): ByteArray {
  require(hex.length % 2 == 0) { "hex string must have even length" }
  return ByteArray(hex.length / 2) { i -> hex.substring(i * 2, i * 2 + 2).toInt(16).toByte() }
}
