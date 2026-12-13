package dev.humanpulse.deviceproof.android.api

import com.google.gson.Gson
import com.sun.net.httpserver.HttpExchange

private val gson = Gson()

/**
 * Every controller answers in JSON; doing it in one place keeps the headers and encoding the same
 * everywhere.
 */
fun sendJson(exchange: HttpExchange, status: Int, body: Any) {
  val bytes = gson.toJson(body).toByteArray(Charsets.UTF_8)
  exchange.responseHeaders.set("Content-Type", "application/json")
  exchange.sendResponseHeaders(status, bytes.size.toLong())
  exchange.responseBody.use { it.write(bytes) }
}

/**
 * Java's built-in server routes by prefix, so "/pingxyz" would reach the "/ping" controller; this
 * lets each controller accept only its exact address and method.
 */
fun matchesRoute(exchange: HttpExchange, method: String, path: String): Boolean {
  val isSamePath = exchange.requestURI.path == path
  if (!isSamePath) {
    sendJson(exchange, 404, mapOf("error" to "not found"))
    return false
  }

  val isSameMethod = exchange.requestMethod == method
  if (!isSameMethod) {
    sendJson(exchange, 405, mapOf("error" to "method not allowed"))
    return false
  }

  return true
}
