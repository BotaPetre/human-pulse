package dev.humanpulse.deviceproof.android

import com.sun.net.httpserver.HttpServer
import dev.humanpulse.deviceproof.android.api.InspectController
import dev.humanpulse.deviceproof.android.api.PingController
import dev.humanpulse.deviceproof.android.clients.RevocationListClient
import dev.humanpulse.deviceproof.android.services.InspectService
import java.net.InetSocketAddress
import java.util.concurrent.Executors

// Each inspect call takes about a millisecond, so a few threads are plenty
private const val WORKER_THREADS = 8
// On `docker stop`, give requests in progress this long to finish
private const val SHUTDOWN_GRACE_SECONDS = 2
// A request that hasn't fully arrived by then is dropped, so slow senders can't hold every worker
private const val MAX_REQUEST_SECONDS = "5"

/**
 * One place that reads the config, wires every layer and starts listening, so the layers
 * themselves never read env vars or know about the server.
 */
fun main() {
  val config = loadServerConfig(System.getenv())
  // Read by Java's built-in server when it is created, so it must be set before that
  System.setProperty("sun.net.httpserver.maxReqTime", MAX_REQUEST_SECONDS)

  val revocationList = RevocationListClient()
  revocationList.warmUp()
  val inspectService = InspectService(revocationList)

  val server = HttpServer.create(InetSocketAddress(config.host, config.port), 0)
  server.createContext("/ping", PingController())
  server.createContext("/inspect", InspectController(inspectService))
  server.executor = Executors.newFixedThreadPool(WORKER_THREADS)

  Runtime.getRuntime().addShutdownHook(Thread { server.stop(SHUTDOWN_GRACE_SECONDS) })

  server.start()
  System.err.println("android-device-proof listening on ${config.host}:${config.port}")
}
