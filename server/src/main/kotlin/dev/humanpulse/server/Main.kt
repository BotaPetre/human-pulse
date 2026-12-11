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

private const val PACKAGE_NAME = "dev.humanpulse.poc"
private const val DEFAULT_PORT = 8787
private const val CHALLENGE_TTL_MS = 120_000L
private const val REVOCATION_CACHE_MS = 300_000L

private val gson = Gson()
private val prettyGson = GsonBuilder().setPrettyPrinting().create()
private val b64 = Base64.getEncoder()
private val b64dec = Base64.getDecoder()

class ChallengeState(
  val id: String,
  val challenge: ByteArray,
  val createdAtMs: Long,
  val expiresAtMs: Long,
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
    val expectedAppId = AttestationApplicationId(
      packages = setOf(AttestationPackageInfo(PACKAGE_NAME, BigInteger.ONE)),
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
    challenges[id] = ChallengeState(id, challenge, now, now + CHALLENGE_TTL_MS)
    return JsonObject().apply {
      addProperty("challengeId", id)
      addProperty("challengeBase64", b64.encodeToString(challenge))
      addProperty("expiresAtMs", now + CHALLENGE_TTL_MS)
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
        } else {
          state.publicKey = result.publicKey
          state.attestationSummary = summary
          JsonObject().apply {
            addProperty("ok", true)
            add("attestation", summary)
            if (!signatureConfigured) {
              addProperty("warning", "HP_EXPECTED_SIGNING_CERT_SHA256 is not configured; package version is checked but signing-certificate pinning is not")
            }
            if (result.verifiedBootState != VerifiedBootState.VERIFIED || !result.deviceLocked) {
              addProperty("bootWarning", "device is not reporting VERIFIED boot with a locked device; recorded but not enforced in this POC")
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
    if (!valid) return 403 to error("signature verification failed")

    state.consumed = true
    val saved = saveRun(challengeId, request, state)
    return 200 to JsonObject().apply {
      addProperty("ok", true)
      addProperty("outcome", "attested-signature-verified")
      addProperty("saved", saved.toString())
      add("attestation", state.attestationSummary)
      addProperty("securityNote", "The hardware-backed key signed this payload; this does not prove the sensor values themselves or humanity")
    }
  }

  private fun saveRun(challengeId: String, request: JsonObject, state: ChallengeState): Path {
    val logDir = Path.of("logs")
    Files.createDirectories(logDir)
    val record = JsonObject().apply {
      addProperty("schema", "human-pulse-attestation-poc/1")
      addProperty("receivedAt", Instant.now().toString())
      addProperty("challengeId", challengeId)
      add("attestation", state.attestationSummary)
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
