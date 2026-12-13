package dev.humanpulse.deviceproof.android.utils

/**
 * Env vars are always strings; this turns one into a number once, at startup, and fails loudly on
 * typos like "8o88" rather than letting them reach the server.
 */
fun readPositiveInteger(env: Map<String, String>, name: String, fallback: Int): Int {
  val rawValue = env[name]
  if (rawValue.isNullOrEmpty()) {
    return fallback
  }

  val parsedValue = rawValue.toIntOrNull()
  val isPositiveInteger = parsedValue != null && parsedValue > 0
  require(isPositiveInteger) { "$name must be a positive integer, got \"$rawValue\"" }

  return parsedValue!!
}
