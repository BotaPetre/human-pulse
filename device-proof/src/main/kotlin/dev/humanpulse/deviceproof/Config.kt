package dev.humanpulse.deviceproof

import dev.humanpulse.deviceproof.utils.readPositiveInteger

data class ServerConfig(val port: Int)

private const val DEFAULT_PORT = 8788

/**
 * Same idea as the api: settings come from env vars so one Docker image serves both the hosted and
 * the self-hosted setup, and a bad value stops startup instead of running with a surprise default.
 */
fun loadServerConfig(env: Map<String, String>): ServerConfig {
  val port = readPositiveInteger(env, "HP_PORT", DEFAULT_PORT)

  return ServerConfig(port)
}
