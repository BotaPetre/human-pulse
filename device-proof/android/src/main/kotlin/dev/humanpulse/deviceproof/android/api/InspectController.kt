package dev.humanpulse.deviceproof.android.api

import com.google.gson.Gson
import com.google.gson.JsonParseException
import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpHandler
import dev.humanpulse.deviceproof.android.services.Facts
import dev.humanpulse.deviceproof.android.services.Inspection
import dev.humanpulse.deviceproof.android.services.InspectService
import java.io.ByteArrayInputStream
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.util.Base64

// A real chain is 3-5 certificates of about 1 KB each
private const val MAX_BODY_BYTES = 64 * 1024
private const val MAX_CHAIN_LENGTH = 10

// certChain: standard base64 DER, leaf first. challenge: base64url, as made by the api.
private data class InspectRequest(val certChain: List<String>?, val challenge: String?)

private data class InspectResponse(
  val genuine: Boolean,
  val facts: Facts? = null,
  val reason: String? = null,
  val detail: String? = null,
)

/**
 * The api's only way in: `POST /inspect` with a phone's certificate chain and the exam's challenge.
 * A broken request from the api is a 400; a broken chain from the phone is a normal "rejected"
 * answer, because phones (or attackers) can send anything.
 */
class InspectController(private val inspectService: InspectService) : HttpHandler {
  private val gson = Gson()

  override fun handle(exchange: HttpExchange) {
    exchange.use {
      if (!matchesRoute(exchange, "POST", "/inspect")) {
        return
      }

      try {
        respond(exchange)
      } catch (e: Exception) {
        System.err.println("inspect failed: $e")
        sendJson(exchange, 500, mapOf("error" to "internal error"))
      }
    }
  }

  /**
   * Kept apart from [handle] so every unexpected error, such as Google's revocation list being
   * unreachable, ends in one 500 answer instead of a dropped connection.
   */
  private fun respond(exchange: HttpExchange) {
    val body = exchange.requestBody.readNBytes(MAX_BODY_BYTES + 1)
    if (body.size > MAX_BODY_BYTES) {
      sendJson(exchange, 413, mapOf("error" to "body too large"))
      return
    }

    val request = parseRequest(body)
    val challenge = decodeChallenge(request?.challenge)
    val encodedChain = request?.certChain
    if (challenge == null || encodedChain.isNullOrEmpty()) {
      sendJson(exchange, 400, mapOf("error" to "certChain and a base64url challenge are required"))
      return
    }

    val chain = decodeChain(encodedChain)
    if (chain == null) {
      sendJson(exchange, 200, InspectResponse(genuine = false, reason = "unreadable-chain"))
      return
    }

    val inspection = inspectService.inspect(chain, challenge)
    val response =
      when (inspection) {
        is Inspection.Genuine -> InspectResponse(genuine = true, facts = inspection.facts)
        is Inspection.Rejected ->
          InspectResponse(genuine = false, reason = inspection.reason, detail = inspection.detail)
      }
    sendJson(exchange, 200, response)
  }

  /** Bad JSON is the api's mistake, so it becomes "no request" and the caller answers 400. */
  private fun parseRequest(body: ByteArray): InspectRequest? {
    try {
      return gson.fromJson(body.toString(Charsets.UTF_8), InspectRequest::class.java)
    } catch (e: JsonParseException) {
      return null
    }
  }

  /** The challenge comes from the api itself, so anything unreadable is the api's mistake. */
  private fun decodeChallenge(encoded: String?): ByteArray? {
    if (encoded.isNullOrEmpty()) {
      return null
    }
    try {
      return Base64.getUrlDecoder().decode(encoded)
    } catch (e: IllegalArgumentException) {
      return null
    }
  }

  /**
   * The chain comes from the phone, so it may be garbage or oversized; either way the answer is
   * "unreadable", never a crash.
   */
  private fun decodeChain(encodedChain: List<String>): List<X509Certificate>? {
    if (encodedChain.size > MAX_CHAIN_LENGTH) {
      return null
    }
    val factory = CertificateFactory.getInstance("X.509")
    try {
      return encodedChain.map {
        val der = Base64.getDecoder().decode(it)
        factory.generateCertificate(ByteArrayInputStream(der)) as X509Certificate
      }
    } catch (e: Exception) {
      return null
    }
  }
}
