package dev.humanpulse.deviceproof

import com.sun.net.httpserver.HttpServer
import dev.humanpulse.deviceproof.api.InspectController
import dev.humanpulse.deviceproof.api.PingController
import dev.humanpulse.deviceproof.clients.RevocationListClient
import dev.humanpulse.deviceproof.services.InspectService
import java.net.InetSocketAddress
import java.util.concurrent.Executors

// Each inspect call takes about a millisecond, so a few threads are plenty
private const val WORKER_THREADS = 8
// On `docker stop`, give requests in progress this long to finish
private const val SHUTDOWN_GRACE_SECONDS = 2

/**
 * One place that reads the config, wires every layer and starts listening, so the layers
 * themselves never read env vars or know about the server.
 */
fun main() {
  val config = loadServerConfig(System.getenv())

  val revocationList = RevocationListClient()
  revocationList.warmUp()
  val inspectService = InspectService(revocationList)

  val server = HttpServer.create(InetSocketAddress(config.port), 0)
  server.createContext("/ping", PingController())
  server.createContext("/inspect", InspectController(inspectService))
  server.executor = Executors.newFixedThreadPool(WORKER_THREADS)

  Runtime.getRuntime().addShutdownHook(Thread { server.stop(SHUTDOWN_GRACE_SECONDS) })

  server.start()
  System.err.println("device-proof listening on port ${config.port}")
}
