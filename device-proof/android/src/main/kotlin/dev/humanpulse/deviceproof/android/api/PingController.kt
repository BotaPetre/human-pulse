package dev.humanpulse.deviceproof.android.api

import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpHandler

/**
 * Docker needs a cheap way to tell whether the service is up, without touching Google's library.
 */
class PingController : HttpHandler {
  override fun handle(exchange: HttpExchange) {
    exchange.use {
      if (!matchesRoute(exchange, "GET", "/ping")) {
        return
      }
      sendJson(exchange, 200, mapOf("status" to "ok"))
    }
  }
}
