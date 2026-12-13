package dev.humanpulse.deviceproof.android

import dev.humanpulse.deviceproof.android.utils.readPositiveInteger

data class ServerConfig(val host: String, val port: Int)

// Only this machine by default; the Docker image sets 0.0.0.0 so the api container can reach it
private const val DEFAULT_HOST = "127.0.0.1"
private const val DEFAULT_PORT = 8788

/**
 * Same idea as the api: settings come from env vars so one Docker image serves both the hosted and
 * the self-hosted setup, and a bad value stops startup instead of running with a surprise default.
 */
fun loadServerConfig(env: Map<String, String>): ServerConfig {
  val host = env["HP_HOST"].orEmpty().ifEmpty { DEFAULT_HOST }
  val port = readPositiveInteger(env, "HP_PORT", DEFAULT_PORT)

  return ServerConfig(host, port)
}
