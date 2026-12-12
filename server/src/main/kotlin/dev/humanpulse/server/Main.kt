package dev.humanpulse.server

import com.android.keyattestation.verifier.AttestationApplicationId
import com.android.keyattestation.verifier.AttestationPackageInfo
import com.android.keyattestation.verifier.DeviceIdentity
import com.android.keyattestation.verifier.GoogleTrustAnchors
import com.android.keyattestation.verifier.KeyDescription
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
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import kotlin.system.exitProcess
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.acos
import kotlin.math.cos
import kotlin.math.hypot
import kotlin.math.sin
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

private const val PACKAGE_NAME = "dev.humanpulse.poc"
private const val DEFAULT_PORT = 8787
private const val CHALLENGE_TTL_MS = 180_000L
private const val MAX_RUN_ATTEMPTS = 3
private val DEFAULT_MIN_APP_VERSION: BigInteger = BigInteger.valueOf(8)
private const val HUMAN_TIMING_MIN_REACTION_MS = 150.0
private const val HUMAN_TIMING_SLOW_REACTION_MS = 5_000.0
private const val HUMAN_TIMING_MIN_TAP_OFFSET_PX = 1.0
private const val HUMAN_TIMING_MIN_TOUCH_DURATION_MS = 30.0
private const val HUMAN_TIMING_MIN_TILT_OVERSHOOT_DEG = 0.3
private const val HUMAN_TIMING_TREMOR_LOW_HZ = 8.0
private const val HUMAN_TIMING_TREMOR_HIGH_HZ = 12.0
private const val HUMAN_TIMING_MIN_CARRY_LINEAR_ACC = 0.5
private const val RETRY_SIMILAR_TILT_PEAK_DEG = 0.1
private const val RETRY_SIMILAR_TIMING_MS = 5.0
private const val RETRY_SIMILAR_TAP_PX = 0.5
private const val REVOCATION_CACHE_MS = 300_000L
private const val BUZZ_STRONG_MIN_STILL_RATIO = 1.5
private const val BUZZ_STRONG_MIN_ON_OFF_CONTRAST = 1.15
private const val BUZZ_COMPENSATED_MIN_STILL_RATIO = 1.3
private const val BUZZ_COMPENSATED_MIN_ON_OFF_CONTRAST = 1.25
private const val BUZZ_COMPENSATED_MIN_DETECTED_FRACTION = 0.6
private const val SENSOR_AUTH_REST_START_OFFSET_MS = -650.0
private const val SENSOR_AUTH_REST_END_OFFSET_MS = -50.0
private const val SENSOR_AUTH_MIN_ACCEL_MAX_AXIS_STD = 0.003
private const val SENSOR_AUTH_MIN_GYRO_MAX_AXIS_STD = 0.0003
private const val SENSOR_AUTH_MAX_CONSECUTIVE_IDENTICAL = 20
private const val SENSOR_AUTH_MIN_GRAVITY = 9.60
private const val SENSOR_AUTH_MAX_GRAVITY = 10.00
private const val SENSOR_AUTH_MAX_GAP_MS = 100.0
private const val SENSOR_AUTH_ACCEL_MIN_INTERVAL_MS = 2.0
private const val SENSOR_AUTH_ACCEL_MAX_INTERVAL_MS = 25.0
private const val SENSOR_AUTH_GYRO_MIN_INTERVAL_MS = 2.0
private const val SENSOR_AUTH_GYRO_MAX_INTERVAL_MS = 40.0
private const val SENSOR_AUTH_MATCH_TOLERANCE_MS = 3.0
private const val SENSOR_AUTH_LINEAR_RESIDUAL_MAX = 0.05
private const val SENSOR_AUTH_GYRO_PATH_MIN_NET_RATIO = 0.8
private const val SENSOR_AUTH_GYRO_ERROR_BASE_DEG = 10.0
private const val SENSOR_AUTH_GYRO_ERROR_NET_FRACTION = 0.2
private const val SENSOR_TYPE_ACCELEROMETER = 1
private const val SENSOR_TYPE_GYROSCOPE = 4
private const val SENSOR_TYPE_ROTATION_VECTOR = 11
private const val SENSOR_TYPE_GAME_ROTATION_VECTOR = 15

private val emulatorSensorRegex = Regex(
  "goldfish|ranchu|qemu|emulator|genymotion|vbox|bluestacks|nox|sdk_gphone|generic_x86|aosp",
  RegexOption.IGNORE_CASE,
)
private val emulatorBuildRegex = Regex(
  "goldfish|ranchu|qemu|emulator|genymotion|vbox|bluestacks|nox|sdk_gphone|generic_x86",
  RegexOption.IGNORE_CASE,
)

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
  @Volatile var attestedValues: JsonObject? = null
  private var consumed = false
  private var inFlight = false
  private var attempts = 0
  private val fingerprints = mutableListOf<AttemptFingerprint>()

  fun expired(now: Long = System.currentTimeMillis()) = now > expiresAtMs

  @Synchronized
  fun beginAttempt(): AttemptStart = when {
    consumed -> AttemptStart.Refused(409, "challenge already consumed")
    inFlight -> AttemptStart.Refused(409, "another attempt is being verified")
    attempts >= MAX_RUN_ATTEMPTS -> AttemptStart.Refused(409, "no attempts left; request a new challenge")
    else -> {
      attempts++
      inFlight = true
      AttemptStart.Started(attempts)
    }
  }

  @Synchronized
  fun finishAttempt(success: Boolean) {
    inFlight = false
    if (success) consumed = true
  }

  @Synchronized
  fun attemptsLeft(): Int = if (consumed) 0 else max(0, MAX_RUN_ATTEMPTS - attempts)

  @Synchronized
  fun recordFingerprint(fingerprint: AttemptFingerprint): List<AttemptFingerprint> {
    val previous = fingerprints.toList()
    fingerprints.add(fingerprint)
    return previous
  }
}

sealed interface AttemptStart {
  data class Started(val number: Int) : AttemptStart
  data class Refused(val status: Int, val message: String) : AttemptStart
}

data class ScorePenalty(val name: String, val points: Int, val zero: Boolean, val reason: String)

data class AttemptFingerprint(
  val sensorDataSha256: String,
  val tiltPeakDeg: Double?,
  val tiltDurationMs: Double?,
  val tapRawX: Double?,
  val tapRawY: Double?,
  val reactionMs: Double?,
  val failedChecks: List<String>,
)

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

class VerifierService(env: (String) -> String? = System::getenv) {
  private val random = SecureRandom()
  private val challenges = ConcurrentHashMap<String, ChallengeState>()
  private val revocationCache = RevocationCache()
  private val verifier: Verifier
  private val deviceIdSecret: ByteArray

  init {
    val signatureHex = env("HP_EXPECTED_SIGNING_CERT_SHA256")
      ?.lowercase()
      ?.replace(":", "")
      ?.filter { !it.isWhitespace() }
    check(!signatureHex.isNullOrEmpty()) {
      "HP_EXPECTED_SIGNING_CERT_SHA256 is not set. Set it to the SHA-256 of the app signing certificate; the server refuses to start without it."
    }
    check(signatureHex.length == 64 && signatureHex.all { it in '0'..'9' || it in 'a'..'f' }) {
      "HP_EXPECTED_SIGNING_CERT_SHA256 must be a 32-byte SHA-256 in hex (64 hex characters, colons allowed)"
    }
    val signatures = setOf(ByteString.copyFrom(hexToBytes(signatureHex)))
    val minimumAppVersion = env("HP_MIN_APP_VERSION")?.toBigIntegerOrNull() ?: DEFAULT_MIN_APP_VERSION
    deviceIdSecret = env("HP_DEVICE_ID_SECRET")?.takeIf { it.isNotEmpty() }?.toByteArray(StandardCharsets.UTF_8)
      ?: ByteArray(32).also {
        random.nextBytes(it)
        System.err.println("HP_DEVICE_ID_SECRET is not set; using a random per-process secret, so Android ID hashes change on restart")
      }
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
      logServerError(challengeId, "certificate parsing failed", e)
      return 400 to error("certificate parsing failed")
    }

    val result = try {
      verifier.verify(certificates, ChallengeMatcher(state.challenge))
    } catch (e: Exception) {
      logServerError(challengeId, "verifier error", e)
      return 500 to error("verifier error")
    }

    return when (result) {
      is VerificationResult.Success -> {
        val summary = JsonObject().apply {
          addProperty("securityLevel", result.securityLevel.name)
          addProperty("verifiedBootState", result.verifiedBootState.name)
          addProperty("deviceLocked", result.deviceLocked)
          addProperty("challengeBound", true)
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
          state.attestedValues = extractAttestedValues(certificates.first(), result.attestedDeviceIds)
          state.attestationSummary = summary
          state.publicKey = result.publicKey
          JsonObject().apply {
            addProperty("ok", true)
            add("attestation", summary)
          }.let { 200 to it }
        }
      }
      VerificationResult.ChallengeMismatch -> 403 to error("challenge mismatch")
      is VerificationResult.PathValidationFailure -> {
        logServerError(challengeId, "certificate path validation failed", result.cause)
        403 to error("certificate path validation failed")
      }
      is VerificationResult.ChainParsingFailure -> {
        logServerError(challengeId, "certificate chain parsing failed", result.cause)
        400 to error("certificate chain parsing failed")
      }
      is VerificationResult.ExtensionParsingFailure -> {
        logServerError(challengeId, "attestation extension parsing failed", result.cause)
        403 to error("attestation extension parsing failed")
      }
      is VerificationResult.ConstraintViolation -> {
        System.err.println("[$challengeId] attestation constraint failed [${result.constraintLabel}]: ${result.cause}")
        403 to error("attestation constraint failed")
      }
      VerificationResult.SoftwareAttestationUnsupported -> 403 to error("software attestation unsupported")
    }
  }

  fun verifyRun(request: JsonObject): Pair<Int, JsonObject> {
    val challengeId = request.get("challengeId")?.asString ?: return 400 to error("missing challengeId")
    val state = challenges[challengeId] ?: return 404 to error("unknown challengeId")
    if (state.expired()) return 410 to error("challenge expired")
    val publicKey = state.publicKey ?: return 409 to error("attestation not verified yet")
    val attempt = when (val start = state.beginAttempt()) {
      is AttemptStart.Refused -> return start.status to error(start.message)
      is AttemptStart.Started -> start.number
    }
    var success = false
    try {
      val (status, response) = verifyAttempt(challengeId, state, publicKey, attempt, request)
      success = status == 200
      return status to response
    } finally {
      state.finishAttempt(success)
    }
  }

  private fun verifyAttempt(
    challengeId: String,
    state: ChallengeState,
    publicKey: PublicKey,
    attempt: Int,
    request: JsonObject,
  ): Pair<Int, JsonObject> {
    fun attemptError(status: Int, message: String): Pair<Int, JsonObject> {
      val attemptsLeft = state.attemptsLeft()
      return status to error(message).apply {
        addProperty("attempt", attempt)
        addProperty("attemptsLeft", attemptsLeft)
        addProperty("retry", attemptsLeft > 0 && !state.expired())
      }
    }

    val payloadJson = request.get("payloadJson")?.asString ?: return attemptError(400, "missing payloadJson")
    val payloadBytes = payloadJson.toByteArray(StandardCharsets.UTF_8)
    val expectedHash = sha256(payloadBytes)
    val suppliedHash = request.get("payloadSha256")?.asString?.lowercase()
    val suppliedHashBytes = try {
      suppliedHash?.let(::hexToBytes)
    } catch (e: Exception) {
      null
    }
    if (suppliedHashBytes == null || !MessageDigest.isEqual(suppliedHashBytes, expectedHash)) {
      return attemptError(400, "payloadSha256 mismatch")
    }

    val signatureBytes = try {
      b64dec.decode(request.get("signatureBase64")?.asString ?: return attemptError(400, "missing signatureBase64"))
    } catch (e: IllegalArgumentException) {
      return attemptError(400, "invalid signatureBase64")
    }
    val valid = try {
      Signature.getInstance("SHA256withECDSA").run {
        initVerify(publicKey)
        update(payloadBytes)
        verify(signatureBytes)
      }
    } catch (e: Exception) {
      logServerError(challengeId, "signature verification error", e)
      false
    }
    if (!valid) {
      saveRejection(challengeId, "signature verification failed (attempt $attempt)", request)
      return attemptError(403, "verification failed")
    }

    val payload = try {
      JsonParser.parseString(payloadJson).asJsonObject
    } catch (e: Exception) {
      return attemptError(400, "payloadJson is not valid JSON object")
    }
    if (payload.get("challengeId")?.asString != challengeId) {
      return attemptError(403, "payload challengeId mismatch")
    }
    if (payload.get("taskJson")?.asString != state.taskJson) {
      saveRejection(challengeId, "server task binding mismatch (attempt $attempt)", request)
      return attemptError(403, "verification failed")
    }

    val androidIdHash = payload.getAsJsonObject("device")?.get("androidId")
      ?.takeIf { it.isJsonPrimitive }?.asString?.takeIf { it.isNotEmpty() }
      ?.let { hashAndroidId(it) }

    val consistency = evaluatePhysicalConsistency(payload, state.taskJson)
    consistency.addProperty("attempt", attempt)
    if (androidIdHash != null) consistency.addProperty("androidIdHash", androidIdHash)

    val (attestedComparison, attestedPenalties) = compareAttestedValues(state.attestedValues, payload.getAsJsonObject("device"))
    consistency.add("attestedValues", attestedComparison)

    val fingerprint = attemptFingerprint(payload, consistency)
    val previous = state.recordFingerprint(fingerprint)
    val (retrySimilarity, retryPenalties) = compareRetryAttempts(previous, fingerprint)
    consistency.add("retrySimilarity", retrySimilarity)
    applyPenalties(consistency, attestedPenalties + retryPenalties)
    val humanScore = consistency.get("humanScore").asInt

    if (!consistency.get("ok").asBoolean) {
      val failures = consistency.getAsJsonArray("failures").joinToString("; ") { it.asString }
      saveRejection(challengeId, "physical consistency failed (attempt $attempt): $failures", request, consistency, androidIdHash)
      return attemptError(403, "verification failed").apply {
        second.addProperty("message", "Try again")
        second.addProperty("humanScore", humanScore)
      }
    }

    saveRun(challengeId, payload, request, state, consistency, androidIdHash)
    return 200 to JsonObject().apply {
      addProperty("ok", true)
      addProperty("outcome", "attested-signature-and-physical-consistency-verified")
      addProperty("attempt", attempt)
      addProperty("humanScore", humanScore)
      add("attestation", state.attestationSummary)
      addProperty("securityNote", "The hardware-backed key signed this payload and the server checked physical consistency; this does not prove sensor provenance or humanity")
    }
  }

  private fun hashAndroidId(androidId: String): String {
    val mac = Mac.getInstance("HmacSHA256")
    mac.init(SecretKeySpec(deviceIdSecret, "HmacSHA256"))
    return toHex(mac.doFinal(androidId.toByteArray(StandardCharsets.UTF_8)))
  }

  private fun logServerError(challengeId: String, message: String, cause: Throwable?) {
    System.err.println("[$challengeId] $message: ${cause?.javaClass?.simpleName}: ${cause?.message}")
  }

  private fun saveRejection(
    challengeId: String,
    reason: String,
    request: JsonObject,
    details: JsonObject? = null,
    androidIdHash: String? = null,
  ) {
    try {
      val logDir = Path.of("logs")
      Files.createDirectories(logDir)
      val record = JsonObject().apply {
        addProperty("schema", "human-pulse-attestation-rejection/1")
        addProperty("receivedAt", Instant.now().toString())
        addProperty("challengeId", challengeId)
        addProperty("reason", reason)
        if (details != null) add("details", details)
        add("request", redactRequest(request, androidIdHash))
      }
      val timestamp = Instant.now().toString().replace(":", "-")
      Files.writeString(logDir.resolve("$timestamp-$challengeId-rejected.json"), prettyGson.toJson(record), StandardCharsets.UTF_8)
    } catch (_: Exception) {
    }
  }

  private fun saveRun(
    challengeId: String,
    payload: JsonObject,
    request: JsonObject,
    state: ChallengeState,
    consistency: JsonObject,
    androidIdHash: String?,
  ): Path {
    val logDir = Path.of("logs")
    Files.createDirectories(logDir)
    val record = JsonObject().apply {
      addProperty("schema", "human-pulse-attestation-poc/3")
      addProperty("receivedAt", Instant.now().toString())
      addProperty("challengeId", challengeId)
      add("attestation", state.attestationSummary)
      add("attestedValues", state.attestedValues)
      add("physicalConsistency", consistency)
      add("payload", redactPayload(payload, androidIdHash))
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

  var buzzFailedPoints = 0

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
      critical = false,
      buzz.get("detail").asString,
    )
    if (!buzz.get("passed").asBoolean) buzzFailedPoints = 30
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

  val sensorAuthenticity = if (taskReadyT != null && tiltT != null && buzzT != null) {
    evaluateSensorAuthenticity(payload, samples, taskReadyT, tiltT, buzzT)
  } else {
    JsonObject().apply {
      addProperty("passed", false)
      addProperty("detail", "missing task-ready/tilt-reached/buzz event")
    }
  }
  sensorAuthenticity.entrySet().forEach { (key, value) ->
    if (key != "passed" && key != "detail") metrics.add("sensorAuth" + key.replaceFirstChar { it.uppercase() }, value)
  }
  check(
    "sensor-authenticity",
    0,
    sensorAuthenticity.get("passed").asBoolean,
    critical = false,
    sensorAuthenticity.get("detail").asString,
  )

  val (humanTiming, timingPenalties) = evaluateHumanTiming(payload, samples, expectedTiltMinDeg)
  humanTiming.entrySet().forEach { (key, value) -> metrics.add("human" + key.replaceFirstChar { it.uppercase() }, value) }

  failureMessages.forEach { failuresArray.add(it) }
  val ok = failureMessages.isEmpty() && score + buzzFailedPoints >= 80
  result.addProperty("ok", ok)
  result.addProperty("score", score)
  result.addProperty("threshold", 80)
  result.add("checks", checks)
  result.add("metrics", metrics)
  result.add("failures", failuresArray)
  applyPenalties(result, sensorAuthenticityPenalties(sensorAuthenticity) + timingPenalties)
  result.addProperty("interpretation", "physical consistency evidence only; not sensor provenance or human proof")
  return result
}

internal fun applyPenalties(consistency: JsonObject, penalties: List<ScorePenalty>) {
  val array = consistency.getAsJsonArray("penalties") ?: JsonArray().also { consistency.add("penalties", it) }
  penalties.forEach { penalty ->
    array.add(JsonObject().apply {
      addProperty("name", penalty.name)
      addProperty("points", penalty.points)
      addProperty("zero", penalty.zero)
      addProperty("reason", penalty.reason)
    })
  }
  val all = array.map { it.asJsonObject }
  val base = consistency.get("score").asInt
  val humanScore = if (all.any { it.get("zero").asBoolean }) 0 else max(0, base - all.sumOf { it.get("points").asInt })
  consistency.addProperty("humanScore", humanScore)
}

private fun sensorAuthenticityPenalties(auth: JsonObject): List<ScorePenalty> {
  if (!auth.has("inventoryPassed")) {
    return listOf(ScorePenalty("sensor-authenticity-unavailable", 20, false, auth.get("detail")?.asString ?: "missing events"))
  }
  val penalties = mutableListOf<ScorePenalty>()
  fun string(key: String) = auth.get(key)?.asString.orEmpty()
  fun double(key: String) = auth.get(key)?.asDouble ?: 0.0
  fun bool(key: String) = auth.get(key)?.asBoolean ?: false

  val emulatorMatches = listOf(string("sensorInventoryEmulatorSensorMatches"), string("sensorInventoryEmulatorBuildMatches"))
    .filter { it.isNotEmpty() }
  if (emulatorMatches.isNotEmpty()) {
    penalties.add(ScorePenalty("emulator-identifiers", 0, true, emulatorMatches.joinToString("; ")))
  }
  if (string("sensorInventoryMissingRequired").isNotEmpty()) {
    penalties.add(ScorePenalty("missing-required-sensors", 30, false, string("sensorInventoryMissingRequired")))
  }

  val enoughRestSamples = (auth.get("restAccelSampleCount")?.asInt ?: 0) >= 10 && (auth.get("restGyroSampleCount")?.asInt ?: 0) >= 5
  if (!enoughRestSamples) {
    penalties.add(ScorePenalty("resting-samples-missing", 15, false, "not enough resting accelerometer/gyroscope samples"))
  } else if (double("restAccelMaxAxisStd") < SENSOR_AUTH_MIN_ACCEL_MAX_AXIS_STD || double("restGyroMaxAxisStd") < SENSOR_AUTH_MIN_GYRO_MAX_AXIS_STD) {
    penalties.add(ScorePenalty("zero-sensor-noise", 0, true, "accelStd=${double("restAccelMaxAxisStd")} gyroStd=${double("restGyroMaxAxisStd")}"))
  }
  if (!bool("consecutiveIdenticalPassed")) {
    penalties.add(ScorePenalty("repeated-identical-samples", 0, true, "accel=${string("accelMaxConsecutiveIdentical")} gyro=${string("gyroMaxConsecutiveIdentical")}"))
  }
  if (!bool("gravityPlausibilityPassed")) {
    penalties.add(ScorePenalty("implausible-gravity", 40, false, "meanMagnitude=${double("restAccelerometerMeanMagnitude")}"))
  }
  if (!bool("gyroRotationPassed")) {
    penalties.add(ScorePenalty("gyro-rotation-mismatch", 40, false, "gyroscope integration disagrees with rotation vector"))
  }
  if (!bool("linearConsistencyPassed")) {
    penalties.add(ScorePenalty("linear-acceleration-mismatch", 20, false, "linear acceleration disagrees with accelerometer minus gravity"))
  }
  if (!bool("streamIntegrityPassed")) {
    penalties.add(ScorePenalty("sensor-stream-anomaly", 15, false, "timestamps out of order, gaps or unusual intervals"))
  }
  return penalties
}

private fun evaluateHumanTiming(
  payload: JsonObject,
  samples: List<SensorSample>,
  expectedTiltMinDeg: Double,
): Pair<JsonObject, List<ScorePenalty>> {
  val metrics = JsonObject()
  val penalties = mutableListOf<ScorePenalty>()
  val events = payload.getAsJsonArray("events")?.mapNotNull { if (it.isJsonObject) it.asJsonObject else null } ?: emptyList()
  fun eventTime(name: String): Double? = events.firstOrNull { it.get("name")?.asString == name }?.get("tMs")?.asDouble
  val touches = payload.getAsJsonArray("touchEvents")?.mapNotNull { if (it.isJsonObject) it.asJsonObject else null } ?: emptyList()
  val down = touches.firstOrNull { it.get("name")?.asString == "down" }
  val downT = down?.get("tMs")?.asDouble
  val up = touches.firstOrNull { it.get("name")?.asString == "up" && (downT == null || it.get("tMs").asDouble >= downT) }
  val upT = up?.get("tMs")?.asDouble
  val run = payload.getAsJsonObject("run")
  val taskReadyT = eventTime("task-ready")
  val tiltT = eventTime("tilt-reached")
  val tapT = eventTime("tap")
  val placedT = eventTime("placed")

  val berryShownT = eventTime("berry-shown")
  val shownT = berryShownT ?: tiltT
  if (downT != null && shownT != null) {
    val reactionMs = downT - shownT
    metrics.addProperty("reactionMs", reactionMs)
    metrics.addProperty("reactionSource", if (berryShownT != null) "berry-shown" else "tilt-reached")
    if (reactionMs < HUMAN_TIMING_MIN_REACTION_MS) {
      penalties.add(ScorePenalty("reaction-too-fast", 40, false, "strawberry shown to touch down in ${"%.1f".format(reactionMs)} ms"))
    } else if (reactionMs > HUMAN_TIMING_SLOW_REACTION_MS) {
      penalties.add(ScorePenalty("reaction-slow", 5, false, "strawberry shown to touch down in ${"%.0f".format(reactionMs)} ms"))
    }
  }

  down?.get("rawX")?.asDouble?.let { metrics.addProperty("tapRawX", it) }
  down?.get("rawY")?.asDouble?.let { metrics.addProperty("tapRawY", it) }
  val target = run?.getAsJsonObject("tapTarget")
  val targetWidth = target?.get("width")?.asDouble
  val targetHeight = target?.get("height")?.asDouble
  val touchX = down?.get("x")?.asDouble
  val touchY = down?.get("y")?.asDouble
  if (targetWidth != null && targetHeight != null && targetWidth > 0 && targetHeight > 0 && touchX != null && touchY != null) {
    val offset = hypot(touchX - targetWidth / 2.0, touchY - targetHeight / 2.0)
    metrics.addProperty("tapOffsetPx", offset)
    metrics.addProperty("tapOffsetNormalized", offset / (min(targetWidth, targetHeight) / 2.0))
    if (offset < HUMAN_TIMING_MIN_TAP_OFFSET_PX) {
      penalties.add(ScorePenalty("tap-exact-center", 40, false, "tap ${"%.2f".format(offset)} px from the strawberry center"))
    }
  }

  if (downT != null && upT != null) {
    val durationMs = upT - downT
    metrics.addProperty("touchDurationMs", durationMs)
    if (durationMs < HUMAN_TIMING_MIN_TOUCH_DURATION_MS) {
      penalties.add(ScorePenalty("touch-too-short", 15, false, "touch lasted ${"%.1f".format(durationMs)} ms"))
    }
  }
  if (touches.size >= 3) {
    fun distinct(key: String) = touches.mapNotNull { it.get(key)?.asDouble }.distinct().size
    val constant = distinct("pressure") <= 1 && distinct("size") <= 1 && distinct("touchMajor") <= 1
    metrics.addProperty("touchMetadataConstant", constant)
  }

  val tiltPeak = run?.get("tiltPeakDeg")?.asDouble
  if (tiltPeak != null && expectedTiltMinDeg > 0.0) {
    val overshoot = tiltPeak - expectedTiltMinDeg
    metrics.addProperty("tiltOvershootDeg", overshoot)
    if (overshoot >= 0.0 && overshoot < HUMAN_TIMING_MIN_TILT_OVERSHOOT_DEG) {
      penalties.add(ScorePenalty("tilt-exactly-on-target", 10, false, "tilt peak ${"%.2f".format(overshoot)} deg over the target"))
    }
  }

  if (taskReadyT != null && tiltT != null) {
    metrics.addProperty("tiltDurationMs", tiltT - taskReadyT)
    val gyroDuringTilt = samples.filter { it.type == "gyroscope" && it.tMs in taskReadyT..tiltT }
    val speeds = gyroDuringTilt.map { sqrt(it.x * it.x + it.y * it.y + it.z * it.z) }.filter { it > 0.05 }
    if (speeds.size >= 10) {
      val mean = speeds.average()
      val cv = sqrt(speeds.map { (it - mean) * (it - mean) }.average()) / mean
      metrics.addProperty("tiltSpeedCv", cv)
      if (cv < 0.1) penalties.add(ScorePenalty("tilt-constant-speed", 25, false, "angular speed varied only ${"%.3f".format(cv)} (coefficient of variation)"))
    }
  }

  val heldEndT = downT ?: tapT
  if (taskReadyT != null && heldEndT != null) {
    val tremor = gyroBandRms(samples.filter { it.type == "gyroscope" && it.tMs in taskReadyT..heldEndT })
    if (tremor != null) {
      metrics.addProperty("tremorBandRms", tremor.first)
      metrics.addProperty("tremorBandFraction", tremor.second)
    }
  }

  if (placedT != null) {
    val carryStart = upT ?: tapT
    val carryEnd = placedT - 600.0
    if (carryStart != null && carryEnd > carryStart) {
      val linear = samples.filter { it.type == "linearAcceleration" && it.tMs in carryStart..carryEnd }
      if (linear.size >= 5) {
        val peak = linear.maxOf { sqrt(it.x * it.x + it.y * it.y + it.z * it.z) }
        metrics.addProperty("carryPeakLinearAcc", peak)
        metrics.addProperty("carryDurationMs", carryEnd - carryStart)
        if (peak < HUMAN_TIMING_MIN_CARRY_LINEAR_ACC) {
          penalties.add(ScorePenalty("no-carry-motion", 15, false, "peak linear acceleration ${"%.2f".format(peak)} m/s2 between tap and placement"))
        }
      }
    }
  }

  return metrics to penalties
}

private fun gyroBandRms(rows: List<SensorSample>): Pair<Double, Double>? {
  if (rows.size < 30) return null
  val t0 = rows.first().tMs
  val times = rows.map { (it.tMs - t0) / 1000.0 }
  var band = 0.0
  var total = 0.0
  listOf<(SensorSample) -> Double>({ it.x }, { it.y }, { it.z }).forEach { axis ->
    val values = rows.map(axis)
    val mean = values.average()
    var frequency = 1.0
    while (frequency <= 20.0) {
      var re = 0.0
      var im = 0.0
      for (index in values.indices) {
        val angle = 2.0 * PI * frequency * times[index]
        val value = values[index] - mean
        re += value * cos(angle)
        im -= value * sin(angle)
      }
      val power = (re * re + im * im) / (values.size.toDouble() * values.size)
      total += power
      if (frequency >= HUMAN_TIMING_TREMOR_LOW_HZ && frequency <= HUMAN_TIMING_TREMOR_HIGH_HZ) band += power
      frequency += 0.5
    }
  }
  return sqrt(2.0 * band) to (if (total > 0.0) band / total else 0.0)
}

internal fun extractAttestedValues(leaf: X509Certificate, deviceIds: DeviceIdentity?): JsonObject {
  val description = try {
    KeyDescription.parseFrom(leaf)
  } catch (e: Exception) {
    null
  }
  val hardware = description?.hardwareEnforced
  val software = description?.softwareEnforced
  val rootOfTrust = hardware?.rootOfTrust
  return JsonObject().apply {
    addProperty("osPatchLevel", (hardware?.osPatchLevel ?: software?.osPatchLevel)?.yearMonth?.toString())
    addProperty("osVersion", (hardware?.osVersion ?: software?.osVersion)?.toLong())
    addProperty("vendorPatchLevel", hardware?.vendorPatchLevel?.toString())
    addProperty("bootPatchLevel", hardware?.bootPatchLevel?.toString())
    addProperty("verifiedBootKey", rootOfTrust?.verifiedBootKey?.toByteArray()?.let(::toHex))
    addProperty("verifiedBootHash", rootOfTrust?.verifiedBootHash?.toByteArray()?.takeIf { it.isNotEmpty() }?.let(::toHex))
    addProperty("brand", deviceIds?.brand)
    addProperty("device", deviceIds?.device)
    addProperty("product", deviceIds?.product)
    addProperty("manufacturer", deviceIds?.manufacturer)
    addProperty("model", deviceIds?.model)
  }
}

internal fun compareAttestedValues(attested: JsonObject?, device: JsonObject?): Pair<JsonObject, List<ScorePenalty>> {
  val result = JsonObject()
  val penalties = mutableListOf<ScorePenalty>()
  fun attestedString(key: String) = attested?.get(key)?.takeIf { !it.isJsonNull }?.asString
  fun payloadString(key: String) = device?.get(key)?.takeIf { it.isJsonPrimitive }?.asString?.takeIf { it.isNotEmpty() }
  if (attested == null) {
    result.addProperty("available", false)
    return result to listOf(ScorePenalty("attested-values-missing", 20, false, "no attested values stored for this challenge"))
  }
  result.addProperty("available", true)

  val attestedPatch = attestedString("osPatchLevel")
  val payloadPatch = payloadString("securityPatch")?.take(7)
  result.addProperty("securityPatch", "attested=$attestedPatch payload=$payloadPatch")
  if (attestedPatch != null && payloadPatch != null && attestedPatch != payloadPatch) {
    penalties.add(ScorePenalty("security-patch-mismatch", 40, false, "attested=$attestedPatch payload=$payloadPatch"))
  }

  val attestedOsMajor = attested.get("osVersion")?.takeIf { !it.isJsonNull }?.asLong?.takeIf { it > 0 }?.div(10_000)
  val payloadOsMajor = payloadString("release")?.substringBefore('.')?.toLongOrNull()
  result.addProperty("osVersion", "attested=$attestedOsMajor payload=$payloadOsMajor")
  if (attestedOsMajor != null && payloadOsMajor != null && attestedOsMajor != payloadOsMajor) {
    penalties.add(ScorePenalty("os-version-mismatch", 30, false, "attested=$attestedOsMajor payload=$payloadOsMajor"))
  }

  val boot = device?.getAsJsonObject("boot")
  val payloadBootHash = boot?.get("vbmetaDigest")?.takeIf { it.isJsonPrimitive }?.asString?.lowercase()?.takeIf { it.isNotEmpty() }
  val attestedBootHash = attestedString("verifiedBootHash")
  result.addProperty("verifiedBootHash", "attested=$attestedBootHash payload=$payloadBootHash")
  if (attestedBootHash != null && payloadBootHash != null && attestedBootHash != payloadBootHash) {
    penalties.add(ScorePenalty("boot-hash-mismatch", 40, false, "attested verifiedBootHash differs from ro.boot.vbmeta.digest"))
  }
  val payloadBootState = boot?.get("verifiedBootState")?.takeIf { it.isJsonPrimitive }?.asString?.takeIf { it.isNotEmpty() }
  result.addProperty("verifiedBootState", "attested=VERIFIED payload=$payloadBootState")
  if (payloadBootState != null && !payloadBootState.equals("green", ignoreCase = true)) {
    penalties.add(ScorePenalty("boot-state-mismatch", 30, false, "attested VERIFIED but payload reports $payloadBootState"))
  }

  val fields = listOf("brand", "device", "product", "manufacturer", "model")
  val attestedFields = fields.filter { attestedString(it) != null }
  result.addProperty("devicePropertiesAttested", attestedFields.isNotEmpty())
  if (attestedFields.isEmpty()) {
    penalties.add(ScorePenalty("device-properties-not-attested", 5, false, "attestation has no brand/device/product/manufacturer/model"))
  } else {
    val mismatches = attestedFields.filter { field ->
      !attestedString(field).equals(payloadString(field), ignoreCase = true)
    }
    result.addProperty("devicePropertyMismatches", mismatches.joinToString(","))
    if (mismatches.isNotEmpty()) {
      val detail = mismatches.joinToString("; ") { "$it attested=${attestedString(it)} payload=${payloadString(it)}" }
      penalties.add(ScorePenalty("device-properties-mismatch", 60, false, detail))
    }
  }
  return result to penalties
}

internal fun attemptFingerprint(payload: JsonObject, consistency: JsonObject): AttemptFingerprint {
  val metrics = consistency.getAsJsonObject("metrics")
  fun metric(name: String) = metrics?.get(name)?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isNumber }?.asDouble
  val checks = consistency.getAsJsonObject("checks")
  val failed = checks?.entrySet()?.filter { (_, value) -> !value.asJsonObject.get("passed").asBoolean }?.map { it.key }?.sorted() ?: emptyList()
  val sensorJson = gson.toJson(payload.get("sensorSamples") ?: JsonArray())
  return AttemptFingerprint(
    sensorDataSha256 = toHex(sha256(sensorJson.toByteArray(StandardCharsets.UTF_8))),
    tiltPeakDeg = metric("reportedTiltPeakDeg"),
    tiltDurationMs = metric("humanTiltDurationMs"),
    tapRawX = metric("humanTapRawX"),
    tapRawY = metric("humanTapRawY"),
    reactionMs = metric("humanReactionMs"),
    failedChecks = failed,
  )
}

internal fun compareRetryAttempts(previous: List<AttemptFingerprint>, current: AttemptFingerprint): Pair<JsonObject, List<ScorePenalty>> {
  val result = JsonObject()
  result.addProperty("previousAttempts", previous.size)
  if (previous.isEmpty()) return result to emptyList()
  fun close(a: Double?, b: Double?, tolerance: Double) = a != null && b != null && abs(a - b) <= tolerance

  val identicalSensorData = previous.any { it.sensorDataSha256 == current.sensorDataSha256 }
  val similarSignals = previous.map { earlier ->
    listOfNotNull(
      "tiltPeak".takeIf { close(earlier.tiltPeakDeg, current.tiltPeakDeg, RETRY_SIMILAR_TILT_PEAK_DEG) },
      "tiltDuration".takeIf { close(earlier.tiltDurationMs, current.tiltDurationMs, RETRY_SIMILAR_TIMING_MS) },
      "tapPixel".takeIf {
        close(earlier.tapRawX, current.tapRawX, RETRY_SIMILAR_TAP_PX) && close(earlier.tapRawY, current.tapRawY, RETRY_SIMILAR_TAP_PX)
      },
      "reaction".takeIf { close(earlier.reactionMs, current.reactionMs, RETRY_SIMILAR_TIMING_MS) },
    )
  }.maxByOrNull { it.size } ?: emptyList()
  val sameFailureEveryTime = current.failedChecks.isNotEmpty() && previous.size + 1 >= MAX_RUN_ATTEMPTS &&
    previous.all { it.failedChecks == current.failedChecks }

  result.addProperty("identicalSensorData", identicalSensorData)
  result.addProperty("similarSignals", similarSignals.joinToString(","))
  result.addProperty("nearIdentical", similarSignals.size >= 2)
  result.addProperty("sameFailureEveryAttempt", sameFailureEveryTime)
  result.addProperty("suspicious", identicalSensorData || similarSignals.size >= 2 || sameFailureEveryTime)

  val penalties = if (identicalSensorData) {
    listOf(ScorePenalty("retry-replayed-sensor-data", 0, true, "sensor data identical to an earlier attempt"))
  } else {
    emptyList()
  }
  return result to penalties
}

internal fun redactPayload(payload: JsonObject, androidIdHash: String?): JsonObject {
  val copy = payload.deepCopy()
  val device = copy.getAsJsonObject("device") ?: return copy
  if (device.has("androidId")) {
    device.remove("androidId")
    device.addProperty("androidIdHash", androidIdHash)
  }
  return copy
}

internal fun redactRequest(request: JsonObject, androidIdHash: String?): JsonObject {
  val payloadJson = request.get("payloadJson")?.takeIf { it.isJsonPrimitive }?.asString ?: return request
  val payload = try {
    JsonParser.parseString(payloadJson).asJsonObject
  } catch (e: Exception) {
    return request.deepCopy().apply { remove("payloadJson"); addProperty("payloadRedacted", "unparseable payload dropped") }
  }
  return request.deepCopy().apply {
    remove("payloadJson")
    add("payload", redactPayload(payload, androidIdHash))
    addProperty("payloadRedacted", "raw Android ID removed; payloadJson is no longer byte-identical to the signed payload")
  }
}

private fun toHex(bytes: ByteArray): String = bytes.joinToString("") { "%02x".format(it) }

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

private fun evaluateSensorAuthenticity(
  payload: JsonObject,
  samples: List<SensorSample>,
  taskReadyT: Double,
  tiltT: Double,
  buzzT: Double,
): JsonObject {
  val inventory = evaluateSensorInventory(payload)
  val restNoise = evaluateRestingNoiseFloor(samples, buzzT)
  val gravity = evaluateGravityPlausibility(samples, buzzT)
  val stream = evaluateSensorStreamIntegrity(samples)
  val linear = evaluateLinearAccelerationConsistency(payload, samples)
  val gyroRotation = evaluateGyroRotationConsistency(samples, taskReadyT, tiltT)
  val sections = listOf(inventory, restNoise, gravity, stream, linear, gyroRotation)
  val passed = sections.all { it.get("sectionPassed").asBoolean }

  return JsonObject().apply {
    addProperty("passed", passed)
    sections.forEach { section ->
      section.entrySet().forEach { (key, value) ->
        if (key != "sectionPassed" && key != "sectionDetail") add(key, value)
      }
    }
    addProperty("inventoryPassed", inventory.get("sectionPassed").asBoolean)
    addProperty("restNoisePassed", restNoise.get("sectionPassed").asBoolean)
    addProperty("gravityPlausibilityPassed", gravity.get("sectionPassed").asBoolean)
    addProperty("streamIntegrityPassed", stream.get("sectionPassed").asBoolean)
    addProperty("linearConsistencyPassed", linear.get("sectionPassed").asBoolean)
    addProperty("gyroRotationPassed", gyroRotation.get("sectionPassed").asBoolean)
    addProperty("detail", sections.joinToString(" | ") { it.get("sectionDetail").asString })
  }
}

private fun evaluateSensorInventory(payload: JsonObject): JsonObject {
  val device = payload.getAsJsonObject("device")
  val sensors = device?.getAsJsonArray("sensors")?.mapNotNull {
    if (it.isJsonObject) it.asJsonObject else null
  } ?: emptyList()
  val sensorTypes = sensors.mapNotNull { it.get("type")?.asInt }.toSet()
  val missing = mutableListOf<String>()
  if (SENSOR_TYPE_ACCELEROMETER !in sensorTypes) missing.add("accelerometer")
  if (SENSOR_TYPE_GYROSCOPE !in sensorTypes) missing.add("gyroscope")
  if (SENSOR_TYPE_GAME_ROTATION_VECTOR !in sensorTypes && SENSOR_TYPE_ROTATION_VECTOR !in sensorTypes) missing.add("rotationVector")

  val sensorMatches = sensors.flatMap { sensor ->
    listOfNotNull(sensor.get("name")?.asString, sensor.get("vendor")?.asString)
  }.filter { emulatorSensorRegex.containsMatchIn(it) }
  val buildFields = listOf("manufacturer", "model", "device", "hardware", "product", "fingerprint", "board")
  val buildMatches = buildFields.mapNotNull { field ->
    val value = device?.get(field)?.asString
    if (value != null && emulatorBuildRegex.containsMatchIn(value)) "$field=$value" else null
  }
  val passed = sensors.isNotEmpty() && missing.isEmpty() && sensorMatches.isEmpty() && buildMatches.isEmpty()

  return JsonObject().apply {
    addProperty("sectionPassed", passed)
    addProperty("sensorInventoryCount", sensors.size)
    addProperty("sensorInventoryMissingRequired", missing.joinToString(","))
    addProperty("sensorInventoryEmulatorSensorMatches", sensorMatches.joinToString(","))
    addProperty("sensorInventoryEmulatorBuildMatches", buildMatches.joinToString(","))
    addProperty("sectionDetail", "inventory=$passed sensors=${sensors.size} missing=${missing.joinToString(",")} sensorMatches=${sensorMatches.size} buildMatches=${buildMatches.size}")
  }
}

private fun evaluateRestingNoiseFloor(samples: List<SensorSample>, buzzT: Double): JsonObject {
  val accelRest = samples.filter {
    it.type == "accelerometer" && it.tMs >= buzzT + SENSOR_AUTH_REST_START_OFFSET_MS && it.tMs <= buzzT + SENSOR_AUTH_REST_END_OFFSET_MS
  }
  val gyroRest = samples.filter {
    it.type == "gyroscope" && it.tMs >= buzzT + SENSOR_AUTH_REST_START_OFFSET_MS && it.tMs <= buzzT + SENSOR_AUTH_REST_END_OFFSET_MS
  }

  fun std(rows: List<SensorSample>, selector: (SensorSample) -> Double): Double {
    if (rows.isEmpty()) return 0.0
    val mean = rows.map(selector).average()
    return sqrt(rows.map { val d = selector(it) - mean; d * d }.average())
  }

  fun maxConsecutiveIdentical(type: String, selector: (SensorSample) -> Double): Int {
    val rows = samples.filter { it.type == type }
    if (rows.isEmpty()) return 0
    var best = 1
    var current = 1
    for (index in 1 until rows.size) {
      if (selector(rows[index]) == selector(rows[index - 1])) {
        current++
        best = max(best, current)
      } else {
        current = 1
      }
    }
    return best
  }

  val accelStds = listOf(std(accelRest) { it.x }, std(accelRest) { it.y }, std(accelRest) { it.z })
  val gyroStds = listOf(std(gyroRest) { it.x }, std(gyroRest) { it.y }, std(gyroRest) { it.z })
  val accelMaxStd = accelStds.maxOrNull() ?: 0.0
  val accelMinStd = accelStds.minOrNull() ?: 0.0
  val gyroMaxStd = gyroStds.maxOrNull() ?: 0.0
  val gyroMinStd = gyroStds.minOrNull() ?: 0.0
  val accelIdentical = listOf(
    maxConsecutiveIdentical("accelerometer") { it.x },
    maxConsecutiveIdentical("accelerometer") { it.y },
    maxConsecutiveIdentical("accelerometer") { it.z },
  ).maxOrNull() ?: 0
  val gyroIdentical = listOf(
    maxConsecutiveIdentical("gyroscope") { it.x },
    maxConsecutiveIdentical("gyroscope") { it.y },
    maxConsecutiveIdentical("gyroscope") { it.z },
  ).maxOrNull() ?: 0
  val noisePassed = accelRest.size >= 10 && gyroRest.size >= 5 &&
    accelMaxStd >= SENSOR_AUTH_MIN_ACCEL_MAX_AXIS_STD &&
    gyroMaxStd >= SENSOR_AUTH_MIN_GYRO_MAX_AXIS_STD
  val identicalPassed = accelIdentical <= SENSOR_AUTH_MAX_CONSECUTIVE_IDENTICAL &&
    gyroIdentical <= SENSOR_AUTH_MAX_CONSECUTIVE_IDENTICAL
  val passed = noisePassed && identicalPassed

  return JsonObject().apply {
    addProperty("sectionPassed", passed)
    addProperty("restAccelMaxAxisStd", accelMaxStd)
    addProperty("restAccelMinAxisStd", accelMinStd)
    addProperty("restGyroMaxAxisStd", gyroMaxStd)
    addProperty("restGyroMinAxisStd", gyroMinStd)
    addProperty("restAccelAxisStdX", accelStds[0])
    addProperty("restAccelAxisStdY", accelStds[1])
    addProperty("restAccelAxisStdZ", accelStds[2])
    addProperty("restGyroAxisStdX", gyroStds[0])
    addProperty("restGyroAxisStdY", gyroStds[1])
    addProperty("restGyroAxisStdZ", gyroStds[2])
    addProperty("accelMaxConsecutiveIdentical", accelIdentical)
    addProperty("gyroMaxConsecutiveIdentical", gyroIdentical)
    addProperty("consecutiveIdenticalPassed", identicalPassed)
    addProperty("restAccelSampleCount", accelRest.size)
    addProperty("restGyroSampleCount", gyroRest.size)
    addProperty("sectionDetail", "restNoise=$passed accelStdMax=$accelMaxStd gyroStdMax=$gyroMaxStd identical=$accelIdentical/$gyroIdentical")
  }
}

private fun evaluateGravityPlausibility(samples: List<SensorSample>, buzzT: Double): JsonObject {
  val rows = samples.filter {
    it.type == "accelerometer" && it.tMs >= buzzT + SENSOR_AUTH_REST_START_OFFSET_MS && it.tMs <= buzzT + SENSOR_AUTH_REST_END_OFFSET_MS
  }
  val meanMagnitude = if (rows.isEmpty()) 0.0 else rows.map { sqrt(it.x * it.x + it.y * it.y + it.z * it.z) }.average()
  val passed = rows.size >= 10 && meanMagnitude >= SENSOR_AUTH_MIN_GRAVITY && meanMagnitude <= SENSOR_AUTH_MAX_GRAVITY
  return JsonObject().apply {
    addProperty("sectionPassed", passed)
    addProperty("restAccelerometerMeanMagnitude", meanMagnitude)
    addProperty("restAccelerometerMagnitudeSamples", rows.size)
    addProperty("sectionDetail", "gravity=$passed meanMagnitude=$meanMagnitude samples=${rows.size}")
  }
}

private fun evaluateSensorStreamIntegrity(samples: List<SensorSample>): JsonObject {
  val rotationType = when {
    samples.any { it.type == "gameRotation" } -> "gameRotation"
    else -> "rotation"
  }
  val specs = listOf(
    Triple("accelerometer", SENSOR_AUTH_ACCEL_MIN_INTERVAL_MS, SENSOR_AUTH_ACCEL_MAX_INTERVAL_MS),
    Triple("gyroscope", SENSOR_AUTH_GYRO_MIN_INTERVAL_MS, SENSOR_AUTH_GYRO_MAX_INTERVAL_MS),
    Triple(rotationType, SENSOR_AUTH_ACCEL_MIN_INTERVAL_MS, SENSOR_AUTH_ACCEL_MAX_INTERVAL_MS),
  )
  var allPassed = true
  val details = mutableListOf<String>()
  val result = JsonObject()
  specs.forEach { (type, minimumInterval, maximumInterval) ->
    val rows = samples.filter { it.type == type }
    val intervals = rows.zipWithNext().map { (previous, current) -> current.tMs - previous.tMs }
    val nonIncreasing = intervals.count { it <= 0.0 }
    val maxGap = intervals.maxOrNull() ?: 0.0
    val medianInterval = median(intervals)
    val enoughSamples = rows.size >= 10
    val passed = enoughSamples && nonIncreasing == 0 &&
      maxGap <= SENSOR_AUTH_MAX_GAP_MS &&
      medianInterval >= minimumInterval && medianInterval <= maximumInterval
    allPassed = allPassed && passed
    val label = type.replaceFirstChar { it.uppercase() }
    result.addProperty("stream${label}Passed", passed)
    result.addProperty("stream${label}MedianIntervalMs", medianInterval)
    result.addProperty("stream${label}MaxGapMs", maxGap)
    result.addProperty("stream${label}NonIncreasingCount", nonIncreasing)
    result.addProperty("stream${label}SampleCount", rows.size)
    details.add("$type=$passed/med=$medianInterval/gap=$maxGap/nonIncreasing=$nonIncreasing")
  }
  result.addProperty("sectionPassed", allPassed)
  result.addProperty("sectionDetail", "stream=$allPassed ${details.joinToString(" ")}")
  return result
}

private fun evaluateLinearAccelerationConsistency(payload: JsonObject, samples: List<SensorSample>): JsonObject {
  val accel = samples.filter { it.type == "accelerometer" }.sortedBy { it.tMs }
  val gravity = samples.filter { it.type == "gravity" }.sortedBy { it.tMs }
  val linear = samples.filter { it.type == "linearAcceleration" }.sortedBy { it.tMs }
  val residuals = mutableListOf<Double>()
  accel.forEach { accelSample ->
    val gravitySample = nearestSample(gravity, accelSample.tMs)
    val linearSample = nearestSample(linear, accelSample.tMs)
    if (gravitySample != null && linearSample != null &&
      kotlin.math.abs(gravitySample.tMs - accelSample.tMs) <= SENSOR_AUTH_MATCH_TOLERANCE_MS &&
      kotlin.math.abs(linearSample.tMs - accelSample.tMs) <= SENSOR_AUTH_MATCH_TOLERANCE_MS
    ) {
      val dx = accelSample.x - gravitySample.x - linearSample.x
      val dy = accelSample.y - gravitySample.y - linearSample.y
      val dz = accelSample.z - gravitySample.z - linearSample.z
      residuals.add(sqrt(dx * dx + dy * dy + dz * dz))
    }
  }
  val medianResidual = median(residuals)
  val p95Residual = percentile(residuals, 0.95)
  val manufacturer = payload.getAsJsonObject("device")?.get("manufacturer")?.asString.orEmpty()
  val enforce = manufacturer.equals("samsung", ignoreCase = true)
  val measuredPass = residuals.size >= 10 && medianResidual <= SENSOR_AUTH_LINEAR_RESIDUAL_MAX
  val passed = if (enforce) measuredPass else true
  return JsonObject().apply {
    addProperty("sectionPassed", passed)
    addProperty("linearResidualMedian", medianResidual)
    addProperty("linearResidualP95", p95Residual)
    addProperty("linearResidualMatches", residuals.size)
    addProperty("linearConsistencyEnforced", enforce)
    addProperty("linearConsistencyMeasuredPass", measuredPass)
    addProperty("sectionDetail", "linear=$passed enforced=$enforce measured=$measuredPass median=$medianResidual p95=$p95Residual matches=${residuals.size}")
  }
}

private fun evaluateGyroRotationConsistency(samples: List<SensorSample>, taskReadyT: Double, tiltT: Double): JsonObject {
  val gyro = samples.filter { it.type == "gyroscope" && it.tMs >= taskReadyT && it.tMs <= tiltT }.sortedBy { it.tMs }
  val rotation = samples.filter {
    (it.type == "gameRotation" || it.type == "rotation") && it.tMs >= taskReadyT && it.tMs <= tiltT
  }.sortedBy { it.tMs }
  if (gyro.size < 5 || rotation.size < 5) {
    return JsonObject().apply {
      addProperty("sectionPassed", false)
      addProperty("gyroRotationErrorDeg", Double.NaN)
      addProperty("gyroRotationNetDeg", 0.0)
      addProperty("gyroRotationPathDeg", 0.0)
      addProperty("sectionDetail", "gyroRotation=false insufficient samples gyro=${gyro.size} rotation=${rotation.size}")
    }
  }

  val initialRotation = rotationVectorQuaternion(rotation.first())
  val finalRotation = rotationVectorQuaternion(rotation.last())
  val rotationNet = quaternionAngleDeg(quaternionMultiply(quaternionConjugate(initialRotation), finalRotation))
  var integrated = initialRotation.copyOf()
  var pathDeg = 0.0
  for (index in 0 until gyro.size - 1) {
    val current = gyro[index]
    val next = gyro[index + 1]
    val dtSeconds = (next.tMs - current.tMs) / 1000.0
    if (dtSeconds <= 0.0) continue
    val omega = doubleArrayOf(0.0, current.x, current.y, current.z)
    val derivative = quaternionMultiply(integrated, omega)
    integrated = quaternionNormalize(DoubleArray(4) { integrated[it] + 0.5 * dtSeconds * derivative[it] })
    pathDeg += sqrt(current.x * current.x + current.y * current.y + current.z * current.z) * dtSeconds * 180.0 / kotlin.math.PI
  }
  val error = quaternionAngleDeg(quaternionMultiply(quaternionConjugate(integrated), finalRotation))
  val allowedError = SENSOR_AUTH_GYRO_ERROR_BASE_DEG + SENSOR_AUTH_GYRO_ERROR_NET_FRACTION * rotationNet
  val pathPassed = pathDeg >= SENSOR_AUTH_GYRO_PATH_MIN_NET_RATIO * rotationNet
  val errorPassed = error <= allowedError
  val passed = pathPassed && errorPassed
  return JsonObject().apply {
    addProperty("sectionPassed", passed)
    addProperty("gyroRotationErrorDeg", error)
    addProperty("gyroRotationAllowedErrorDeg", allowedError)
    addProperty("gyroRotationNetDeg", rotationNet)
    addProperty("gyroRotationPathDeg", pathDeg)
    addProperty("gyroRotationPathPassed", pathPassed)
    addProperty("gyroRotationErrorPassed", errorPassed)
    addProperty("sectionDetail", "gyroRotation=$passed errorDeg=$error allowed=$allowedError pathDeg=$pathDeg netDeg=$rotationNet")
  }
}

private fun nearestSample(rows: List<SensorSample>, targetMs: Double): SensorSample? {
  if (rows.isEmpty()) return null
  var low = 0
  var high = rows.size - 1
  while (low < high) {
    val middle = (low + high) / 2
    if (rows[middle].tMs < targetMs) low = middle + 1 else high = middle
  }
  val after = rows[low]
  val before = if (low > 0) rows[low - 1] else after
  return if (kotlin.math.abs(after.tMs - targetMs) < kotlin.math.abs(before.tMs - targetMs)) after else before
}

private fun median(values: List<Double>): Double {
  if (values.isEmpty()) return 0.0
  val sorted = values.sorted()
  val middle = sorted.size / 2
  return if (sorted.size % 2 == 0) (sorted[middle - 1] + sorted[middle]) / 2.0 else sorted[middle]
}

private fun percentile(values: List<Double>, fraction: Double): Double {
  if (values.isEmpty()) return 0.0
  val sorted = values.sorted()
  val index = min(sorted.size - 1, max(0, ((sorted.size - 1) * fraction).toInt()))
  return sorted[index]
}

private fun rotationVectorQuaternion(sample: SensorSample): DoubleArray {
  val x = sample.x
  val y = sample.y
  val z = sample.z
  val w = sample.w ?: sqrt(max(0.0, 1.0 - x * x - y * y - z * z))
  return quaternionNormalize(doubleArrayOf(w, x, y, z))
}

private fun quaternionMultiply(a: DoubleArray, b: DoubleArray): DoubleArray {
  val aw = a[0]
  val ax = a[1]
  val ay = a[2]
  val az = a[3]
  val bw = b[0]
  val bx = b[1]
  val by = b[2]
  val bz = b[3]
  return doubleArrayOf(
    aw * bw - ax * bx - ay * by - az * bz,
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw,
  )
}

private fun quaternionConjugate(q: DoubleArray) = doubleArrayOf(q[0], -q[1], -q[2], -q[3])

private fun quaternionNormalize(q: DoubleArray): DoubleArray {
  val magnitude = sqrt(q.sumOf { it * it })
  return if (magnitude > 0.0) DoubleArray(4) { q[it] / magnitude } else doubleArrayOf(1.0, 0.0, 0.0, 0.0)
}

private fun quaternionAngleDeg(q: DoubleArray): Double {
  val normalized = quaternionNormalize(q)
  val w = max(-1.0, min(1.0, kotlin.math.abs(normalized[0])))
  return 2.0 * acos(w) * 180.0 / kotlin.math.PI
}

private data class BuzzLagEvaluation(
  val lagMs: Double,
  val onDeviations: List<Double>,
  val offDeviations: List<Double>,
  val sparseSegments: Int,
  val segmentJson: JsonArray,
)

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
  fun evaluateAtLag(lagMs: Double): BuzzLagEvaluation {
    val onDeviations = mutableListOf<Double>()
    val offDeviations = mutableListOf<Double>()
    val segmentJson = JsonArray()
    var cursor = 0.0
    var sparseSegments = 0
    pattern.forEachIndexed { index, duration ->
      val edge = min(20.0, duration * 0.25)
      val start = cursor + edge + lagMs
      val end = cursor + duration - edge + lagMs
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
    return BuzzLagEvaluation(lagMs, onDeviations, offDeviations, sparseSegments, segmentJson)
  }

  val chosen = (0..110 step 10)
    .map { evaluateAtLag(it.toDouble()) }
    .reduce { best, candidate ->
      fun contrast(evaluation: BuzzLagEvaluation): Double {
        val meanOn = if (evaluation.onDeviations.isEmpty()) 0.0 else evaluation.onDeviations.average()
        val meanOff = if (evaluation.offDeviations.isEmpty()) 0.005 else evaluation.offDeviations.average()
        return meanOn / max(meanOff, 0.005)
      }
      val bestContrast = contrast(best)
      val candidateContrast = contrast(candidate)
      if (candidateContrast > bestContrast) candidate else best
    }
  val onDeviations = chosen.onDeviations
  val offDeviations = chosen.offDeviations
  val sparseSegments = chosen.sparseSegments
  val segmentJson = chosen.segmentJson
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
    addProperty("buzzLagMs", chosen.lagMs)
    add("buzzSegments", segmentJson)
    addProperty("detail", "ratio=$ratio contrast=$contrast detected=$detectedPulses/$onCount required=$requiredDetections path=$passPath pre=${pre.first} meanOn=$meanOn meanOff=$meanOff sparseSegments=$sparseSegments lag=${chosen.lagMs}")
  }
}

fun main() {
  val service = try {
    VerifierService()
  } catch (e: IllegalStateException) {
    System.err.println("HumanPulse verifier not started: ${e.message}")
    exitProcess(1)
  }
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
    System.err.println("server error on ${exchange.requestURI}: ${e.javaClass.simpleName}: ${e.message}")
    send(exchange, 500, error("server error"))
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
