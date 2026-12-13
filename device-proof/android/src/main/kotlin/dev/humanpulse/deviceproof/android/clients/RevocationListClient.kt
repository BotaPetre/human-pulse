package dev.humanpulse.deviceproof.android.clients

import com.android.keyattestation.verifier.getRevocationStatusFromWeb
import java.net.HttpURLConnection
import java.net.URI

private const val REVOCATION_LIST_URL = "https://android.googleapis.com/attestation/status"
private const val DOWNLOAD_TIMEOUT_MS = 5_000
private const val REFRESH_INTERVAL_MS = 12 * 60 * 60 * 1000L
// After a failed download, try again sooner than the normal 12 hours
private const val RETRY_INTERVAL_MS = 5 * 60 * 1000L

/**
 * Google publishes the serial numbers of revoked chips (leaked or broken keys) as one public file.
 * Downloading it on every request would be slow and hammer Google, so we keep a copy for 12 hours.
 * If a refresh fails, the previous copy is kept: slightly stale is better than refusing every phone.
 */
class RevocationListClient(
  private val download: () -> Set<String> = ::downloadRevocationList
) {
  @Volatile private var revokedSerials: Set<String>? = null
  @Volatile private var nextRefreshAtMs = 0L

  /**
   * The first download takes a moment; doing it at startup keeps that delay off the first phone. A
   * failure here is only logged, because the next request tries again.
   */
  fun warmUp() {
    try {
      current()
    } catch (e: Exception) {
      System.err.println("revocation list download failed at startup: ${e.message}")
    }
  }

  /**
   * Called by Google's library on every inspection. Throws only if no copy was ever downloaded, so
   * the inspection fails instead of skipping the revocation check.
   */
  @Synchronized
  fun current(): Set<String> {
    val now = System.currentTimeMillis()
    val cached = revokedSerials
    if (cached != null && now < nextRefreshAtMs) {
      return cached
    }

    try {
      val downloaded = download()
      revokedSerials = downloaded
      nextRefreshAtMs = now + REFRESH_INTERVAL_MS
      return downloaded
    } catch (e: Exception) {
      if (cached == null) {
        throw e
      }
      System.err.println("revocation list refresh failed, keeping the previous copy: ${e.message}")
      nextRefreshAtMs = now + RETRY_INTERVAL_MS
      return cached
    }
  }
}

/**
 * Same download as the library's own, plus timeouts: without them a stalled connection would hold
 * the lock in [RevocationListClient.current] and block every inspection.
 */
private fun downloadRevocationList(): Set<String> {
  val url = URI.create(REVOCATION_LIST_URL).toURL()

  return getRevocationStatusFromWeb(url) {
    val connection = it.openConnection() as HttpURLConnection
    connection.connectTimeout = DOWNLOAD_TIMEOUT_MS
    connection.readTimeout = DOWNLOAD_TIMEOUT_MS
    connection
  }
}
