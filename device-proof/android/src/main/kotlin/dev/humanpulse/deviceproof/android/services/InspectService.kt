package dev.humanpulse.deviceproof.android.services

import com.android.keyattestation.verifier.GoogleTrustAnchors
import com.android.keyattestation.verifier.KeyDescription
import com.android.keyattestation.verifier.VerificationResult
import com.android.keyattestation.verifier.Verifier
import com.android.keyattestation.verifier.challengecheckers.ChallengeMatcher
import dev.humanpulse.deviceproof.android.clients.RevocationListClient
import java.security.cert.X509Certificate
import java.time.Instant
import java.util.Base64
import java.util.HexFormat

data class AppFact(val name: String, val version: Long)

/** What the chip vouched for. Only facts: the api decides which values it accepts. */
data class Facts(
  val securityLevel: String,
  val deviceLocked: Boolean,
  val verifiedBootState: String,
  val verifiedBootKey: String?,
  val verifiedBootHash: String?,
  val apps: List<AppFact>,
  val appSigningCertSha256: List<String>,
  val brand: String?,
  val device: String?,
  val product: String?,
  val manufacturer: String?,
  val model: String?,
  val osVersion: Long?,
  val osPatchLevel: String?,
  val vendorPatchLevel: String?,
  val bootPatchLevel: String?,
  // The key the chip made for this exam (X.509 SubjectPublicKeyInfo, base64); checks the run's signature
  val publicKey: String,
)

sealed interface Inspection {
  data class Genuine(val facts: Facts) : Inspection

  data class Rejected(val reason: String, val detail: String?) : Inspection
}

/**
 * The api has to know whether a phone's chip proof is genuine, but Google's library for checking it
 * exists only for the JVM. This is the one place that calls it: it does the crypto (chain up to
 * Google's root, not revoked, contains our challenge) and reports what the chip said.
 */
class InspectService(revocationList: RevocationListClient) {
  private val verifier = Verifier(GoogleTrustAnchors, { revocationList.current() }, { Instant.now() })

  /**
   * Turns the library's many result types into a short verdict the api can act on. Google's library
   * itself also refuses software-only keys, since those don't come from a chip at all.
   */
  fun inspect(chain: List<X509Certificate>, challenge: ByteArray): Inspection {
    val result = verifier.verify(chain, ChallengeMatcher(challenge))

    return when (result) {
      is VerificationResult.Success -> Inspection.Genuine(readFacts(chain.first(), result))
      is VerificationResult.ChallengeMismatch -> Inspection.Rejected("challenge-mismatch", null)
      is VerificationResult.PathValidationFailure ->
        Inspection.Rejected("untrusted-chain", result.cause.message)
      is VerificationResult.ChainParsingFailure ->
        Inspection.Rejected("unreadable-chain", result.cause.message)
      is VerificationResult.ExtensionParsingFailure ->
        Inspection.Rejected("unreadable-attestation", result.cause.message)
      is VerificationResult.ConstraintViolation ->
        Inspection.Rejected("constraint-violation", "${result.constraintLabel}: ${result.cause}")
      is VerificationResult.SoftwareAttestationUnsupported ->
        Inspection.Rejected("software-attestation", null)
    }
  }

  /**
   * The library's success result has the main verdict fields but not the app identity, OS version
   * or patch levels, so those are read from the chip's description on the first certificate.
   */
  private fun readFacts(leaf: X509Certificate, result: VerificationResult.Success): Facts {
    val description = KeyDescription.parseFrom(leaf)
    val hardware = description?.hardwareEnforced
    val software = description?.softwareEnforced
    val hex = HexFormat.of()

    // Android puts the app identity in the software list, and everything else in the hardware list
    val appId = software?.attestationApplicationId ?: hardware?.attestationApplicationId
    val apps = appId?.packages.orEmpty().map { AppFact(it.name, it.version.toLong()) }
    val appSigningCertSha256 =
      appId?.signatures.orEmpty().map { hex.formatHex(it.toByteArray()) }

    val osVersion = hardware?.osVersion ?: software?.osVersion
    val osPatchLevel = hardware?.osPatchLevel ?: software?.osPatchLevel
    val verifiedBootKey = hardware?.rootOfTrust?.verifiedBootKey?.toByteArray()
    // Older chips send an empty hash instead of leaving it out
    val rawBootHash = hardware?.rootOfTrust?.verifiedBootHash?.toByteArray()
    val verifiedBootHash = rawBootHash?.takeIf { it.isNotEmpty() }

    return Facts(
      securityLevel = result.securityLevel.name,
      deviceLocked = result.deviceLocked,
      verifiedBootState = result.verifiedBootState.name,
      verifiedBootKey = verifiedBootKey?.let { hex.formatHex(it) },
      verifiedBootHash = verifiedBootHash?.let { hex.formatHex(it) },
      apps = apps,
      appSigningCertSha256 = appSigningCertSha256,
      brand = result.attestedDeviceIds.brand,
      device = result.attestedDeviceIds.device,
      product = result.attestedDeviceIds.product,
      manufacturer = result.attestedDeviceIds.manufacturer,
      model = result.attestedDeviceIds.model,
      osVersion = osVersion?.toLong(),
      osPatchLevel = osPatchLevel?.toString(),
      vendorPatchLevel = hardware?.vendorPatchLevel?.toString(),
      bootPatchLevel = hardware?.bootPatchLevel?.toString(),
      publicKey = Base64.getEncoder().encodeToString(result.publicKey.encoded),
    )
  }
}
