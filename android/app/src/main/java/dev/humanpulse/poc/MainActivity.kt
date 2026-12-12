package dev.humanpulse.poc

import android.app.Activity
import android.graphics.Color
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.media.RingtoneManager
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.os.VibrationEffect
import android.provider.Settings
import android.os.Vibrator
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.view.Gravity
import android.view.MotionEvent
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.MessageDigest
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.util.Collections
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit
import kotlin.math.PI
import kotlin.math.acos
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt
import kotlin.random.Random

private const val SERVER_URL = "http://127.0.0.1:8787"
private const val TILT_THRESHOLD_DEG = 20.0
private const val TILT_HOLD_MS = 250L
private const val PLACE_FLAT_MAX_DEG = 10.0
private const val PLACE_STILL_GYRO_DEG_S = 3.0
private const val PLACE_STILL_ACC_DELTA = 0.3
private const val PLACE_HOLD_MS = 700L
private const val POST_BUZZ_RECORD_MS = 1200L
private const val PLACE_INSTRUCTION_VISIBLE_MS = 1500L

data class PreparedAttestation(
  val challengeId: String,
  val keyAlias: String,
  val taskJson: String,
  val attestationResponse: JSONObject,
  val devicePropertiesRequested: Boolean,
)

class ServerException(message: String, val response: JSONObject) : IOException(message)

class MainActivity : Activity(), SensorEventListener {
  private enum class RunState { INTRO, PREPARING, TILT, TAP, PLACE, FINISHING, DONE }

  private lateinit var root: FrameLayout
  private lateinit var sensors: SensorManager
  private val io: ExecutorService = Executors.newSingleThreadExecutor()
  private var prepareFuture: Future<PreparedAttestation>? = null

  @Volatile private var state = RunState.INTRO
  @Volatile private var recording = false
  private val samples = Collections.synchronizedList(mutableListOf<String>())
  private val events = Collections.synchronizedList(mutableListOf<String>())
  private val touchEvents = Collections.synchronizedList(mutableListOf<String>())

  private var runStartNs = 0L
  private var runStartWallMs = 0L
  private var sessionId = ""
  private var direction = "right"
  private var rotationSensor: Sensor? = null
  private var proximitySensor: Sensor? = null
  private var registeredSensors: List<Sensor> = emptyList()
  private var savedScreenBrightness: Float? = null
  private var baselineRot: FloatArray? = null
  private var tiltAboveSinceNs: Long? = null
  private var tiltPeakDeg = 0.0
  private var tiltProgress: ProgressBar? = null
  private var placeProgress: ProgressBar? = null
  private var latestFlatDeg: Double? = null
  private var latestGyroDegS: Double? = null
  private var latestAccDelta: Double? = null
  private var prevAccel: FloatArray? = null
  private var stillSinceNs: Long? = null
  private var tapAtNs = 0L
  private var tapTarget: JSONObject? = null
  private var attempt = 1
  @Volatile private var taskJson: String? = null
  @Volatile private var tiltMinDeg = TILT_THRESHOLD_DEG
  @Volatile private var tiltHoldMs = TILT_HOLD_MS
  @Volatile private var buzzPatternMs = longArrayOf(450, 300, 450)
  @Volatile private var placementOrientation = "faceUp"

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    sensors = getSystemService(SENSOR_SERVICE) as SensorManager
    root = FrameLayout(this)
    root.setBackgroundColor(Color.rgb(17, 19, 24))
    setContentView(root)
    showIntro()
  }

  override fun onDestroy() {
    restoreScreenBrightness()
    sensors.unregisterListener(this)
    io.shutdownNow()
    super.onDestroy()
  }

  private fun column(): LinearLayout = LinearLayout(this).apply {
    orientation = LinearLayout.VERTICAL
    gravity = Gravity.CENTER
    setPadding(48, 48, 48, 48)
    layoutParams = FrameLayout.LayoutParams(
      FrameLayout.LayoutParams.MATCH_PARENT,
      FrameLayout.LayoutParams.MATCH_PARENT,
    )
  }

  private fun text(value: String, size: Float, color: Int = Color.WHITE): TextView = TextView(this).apply {
    text = value
    textSize = size
    setTextColor(color)
    gravity = Gravity.CENTER
    setPadding(0, 12, 0, 12)
  }

  private fun muted(value: String, size: Float = 16f) = text(value, size, Color.rgb(154, 160, 170))

  private fun packageVersionName(): String =
    packageManager.getPackageInfo(packageName, 0).versionName ?: "unknown"

  private fun packageVersionCode(): Long =
    if (Build.VERSION.SDK_INT >= 28) {
      packageManager.getPackageInfo(packageName, 0).longVersionCode
    } else {
      @Suppress("DEPRECATION") packageManager.getPackageInfo(packageName, 0).versionCode.toLong()
    }

  private fun versionLabel(): String = "v${packageVersionName()} (${packageVersionCode()})"

  private fun button(value: String, onClick: () -> Unit): Button = Button(this).apply {
    text = value
    textSize = 18f
    setOnClickListener { onClick() }
  }

  private fun dimScreenForPlacement() {
    if (savedScreenBrightness == null) savedScreenBrightness = window.attributes.screenBrightness
    val attributes = window.attributes
    attributes.screenBrightness = 0.01f
    window.attributes = attributes
    root.setBackgroundColor(Color.BLACK)
  }

  private fun restoreScreenBrightness() {
    savedScreenBrightness?.let {
      val attributes = window.attributes
      attributes.screenBrightness = it
      window.attributes = attributes
    }
    savedScreenBrightness = null
    root.setBackgroundColor(Color.rgb(17, 19, 24))
  }

  private fun showIntro() {
    restoreScreenBrightness()
    state = RunState.INTRO
    root.removeAllViews()
    val layout = column()
    layout.addView(text("🍓", 64f))
    layout.addView(text("HumanPulse attestation POC", 24f))
    layout.addView(muted("Tilt, tap, then put the phone face down. Attestation starts in the background when you press Start."))
    layout.addView(button("Start") { startRun() })
    layout.addView(muted("App version: ${versionLabel()}", 12f))
    layout.addView(muted("Local verifier: $SERVER_URL", 12f))
    root.addView(layout)
  }

  private fun resetAttemptState() {
    samples.clear()
    events.clear()
    touchEvents.clear()
    baselineRot = null
    tiltAboveSinceNs = null
    tiltPeakDeg = 0.0
    latestFlatDeg = null
    latestGyroDegS = null
    latestAccDelta = null
    prevAccel = null
    stillSinceNs = null
    tapTarget = null
    sessionId = UUID.randomUUID().toString()
  }

  private fun startRun() {
    resetAttemptState()
    attempt = 1
    taskJson = null
    tiltMinDeg = TILT_THRESHOLD_DEG
    tiltHoldMs = TILT_HOLD_MS
    buzzPatternMs = longArrayOf(450, 300, 450)
    placementOrientation = "faceUp"
    runStartNs = SystemClock.elapsedRealtimeNanos()
    runStartWallMs = System.currentTimeMillis()
    recording = true
    logEvent("start")
    registerSensors()

    prepareFuture = io.submit(Callable { prepareAttestation() })
    showPreparing()
  }

  private fun retryRun(prepared: PreparedAttestation) {
    resetAttemptState()
    attempt++
    runStartNs = SystemClock.elapsedRealtimeNanos()
    runStartWallMs = System.currentTimeMillis()
    recording = true
    logEvent("start")
    registerSensors()
    showPreparing()
    applyServerTask(prepared.taskJson)
  }

  private fun showPreparing() {
    state = RunState.PREPARING
    root.removeAllViews()
    val layout = column()
    layout.addView(text("Preparing server challenge…", 22f))
    layout.addView(muted("The verifier is choosing this run's tilt direction and vibration pattern."))
    layout.addView(muted("App version: ${versionLabel()}", 12f))
    root.addView(layout)
  }

  private fun registerSensors() {
    rotationSensor = sensors.getDefaultSensor(Sensor.TYPE_GAME_ROTATION_VECTOR)
      ?: sensors.getDefaultSensor(Sensor.TYPE_ROTATION_VECTOR)
    proximitySensor = sensors.getDefaultSensor(Sensor.TYPE_PROXIMITY)
    registeredSensors = listOfNotNull(
      rotationSensor,
      sensors.getDefaultSensor(Sensor.TYPE_GRAVITY),
      sensors.getDefaultSensor(Sensor.TYPE_GYROSCOPE),
      sensors.getDefaultSensor(Sensor.TYPE_ACCELEROMETER),
      sensors.getDefaultSensor(Sensor.TYPE_LINEAR_ACCELERATION),
      sensors.getDefaultSensor(Sensor.TYPE_LIGHT),
      proximitySensor,
    ).distinct()
    registeredSensors.forEach {
      sensors.registerListener(this, it, SensorManager.SENSOR_DELAY_GAME)
    }
  }

  private fun showTilt() {
    state = RunState.TILT
    logEvent("task-ready")
    val (arrow, instruction) = when (direction) {
      "left" -> "⬅️" to "Tilt your phone to the left"
      "right" -> "➡️" to "Tilt your phone to the right"
      "forward" -> "⬆️" to "Tilt the top of your phone away from you"
      else -> "⬇️" to "Tilt the top of your phone toward you"
    }
    root.removeAllViews()
    val layout = column()
    layout.addView(muted("Step 1 of 3", 13f))
    layout.addView(text(arrow, 80f))
    layout.addView(text(instruction, 22f))
    val progress = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
      max = 100
      progress = 0
    }
    tiltProgress = progress
    layout.addView(progress)
    layout.addView(button("No tilt sensor / skip") { finishTilt(skipped = true) })
    root.addView(layout)
  }

  private fun finishTilt(skipped: Boolean = false) {
    if (state != RunState.TILT) return
    logEvent(if (skipped) "tilt-skipped" else "tilt-reached")
    vibrate(longArrayOf(30))
    showTap()
  }

  private fun showTap() {
    state = RunState.TAP
    root.removeAllViews()
    val frame = FrameLayout(this)
    val header = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_HORIZONTAL
      setPadding(48, 80, 48, 0)
      addView(muted("Step 2 of 3", 13f))
      addView(text("Tap the strawberry", 24f))
    }
    frame.addView(header)
    val berry = Button(this).apply {
      text = "🍓"
      textSize = 56f
      setBackgroundColor(Color.TRANSPARENT)
      setOnTouchListener { _, motionEvent ->
        when (motionEvent.actionMasked) {
          MotionEvent.ACTION_DOWN -> recordTouchEvent("down", motionEvent)
          MotionEvent.ACTION_MOVE -> recordTouchEvent("move", motionEvent)
          MotionEvent.ACTION_UP -> recordTouchEvent("up", motionEvent)
          MotionEvent.ACTION_CANCEL -> recordTouchEvent("cancel", motionEvent)
        }
        false
      }
      setOnClickListener {
        if (state == RunState.TAP) {
          tapAtNs = SystemClock.elapsedRealtimeNanos()
          logEvent("tap")
          showPlace()
        }
      }
    }
    frame.addView(berry, FrameLayout.LayoutParams(FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT))
    frame.post {
      val marginX = (frame.width * 0.12).toInt()
      val marginTop = (frame.height * 0.28).toInt()
      val marginBottom = (frame.height * 0.10).toInt()
      val maxX = max(0, frame.width - berry.width - marginX)
      val maxY = max(0, frame.height - berry.height - marginBottom)
      berry.x = Random.nextInt(marginX, max(marginX + 1, maxX)).toFloat()
      berry.y = Random.nextInt(marginTop, max(marginTop + 1, maxY)).toFloat()
      berry.post {
        if (state != RunState.TAP) return@post
        val location = IntArray(2)
        berry.getLocationOnScreen(location)
        val metrics = resources.displayMetrics
        tapTarget = JSONObject()
          .put("x", berry.x.toDouble())
          .put("y", berry.y.toDouble())
          .put("screenX", location[0])
          .put("screenY", location[1])
          .put("width", berry.width)
          .put("height", berry.height)
          .put("frameWidth", frame.width)
          .put("frameHeight", frame.height)
          .put("screenWidthPx", metrics.widthPixels)
          .put("screenHeightPx", metrics.heightPixels)
          .put("xdpi", metrics.xdpi.toDouble())
          .put("ydpi", metrics.ydpi.toDouble())
        logEvent("berry-shown")
      }
    }
    root.addView(frame)
  }

  private fun showPlace() {
    state = RunState.PLACE
    root.removeAllViews()
    val layout = column()
    layout.addView(muted("Step 3 of 3", 13f))
    layout.addView(text("📱", 80f))
    layout.addView(text(if (placementOrientation == "faceDown") "Put your phone face down on a table" else "Put your phone flat on a table", 22f))
    val progress = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
      max = 100
      progress = 0
    }
    placeProgress = progress
    layout.addView(progress)
    layout.addView(muted(if (placementOrientation == "faceDown") "Screen facing the table. Leave it there until it finishes." else "Leave it there until it finishes."))
    root.addView(layout)
    root.postDelayed({
      if (state == RunState.PLACE) {
        dimScreenForPlacement()
        root.removeAllViews()
      }
    }, PLACE_INSTRUCTION_VISIBLE_MS)
  }

  private fun finishPlace() {
    if (state != RunState.PLACE) return
    state = RunState.FINISHING
    logEvent("placed")
    dimScreenForPlacement()
    root.removeAllViews()

    val pattern = buzzPatternMs.copyOf()
    logEvent("buzz")
    vibrate(pattern)
    io.execute {
      Thread.sleep(pattern.sum() + POST_BUZZ_RECORD_MS)
      finishAndSubmit(pattern)
    }
  }

  private fun finishAndSubmit(pattern: LongArray) {
    recording = false
    sensors.unregisterListener(this)
    try {
      val prepared = prepareFuture?.get(20, TimeUnit.SECONDS)
        ?: throw IOException("attestation preparation did not start")
      val payload = buildPayload(prepared, pattern)
      val payloadString = payload.toString()
      val payloadBytes = payloadString.toByteArray(Charsets.UTF_8)
      val digest = MessageDigest.getInstance("SHA-256").digest(payloadBytes)
      val signature = signPayload(prepared.keyAlias, payloadBytes)
      val request = JSONObject()
        .put("challengeId", prepared.challengeId)
        .put("payloadJson", payloadString)
        .put("payloadSha256", hex(digest))
        .put("signatureBase64", Base64.encodeToString(signature, Base64.NO_WRAP))
      val response = postJson("/api/run", request)
      deleteKey(prepared.keyAlias)
      logEvent("submitted")
      runOnUiThread { showDone(true, "Human score: ${response.optInt("humanScore")}") }
    } catch (e: ServerException) {
      val prepared = prepareFuture?.takeIf { it.isDone }?.get()
      val attemptsLeft = e.response.optInt("attemptsLeft", 0)
      if (prepared != null && e.response.optBoolean("retry", false) && attemptsLeft > 0) {
        runOnUiThread { showRetry(prepared, attemptsLeft) }
      } else {
        prepared?.let { deleteKey(it.keyAlias) }
        runOnUiThread { showDone(false, e.message ?: "Verification failed") }
      }
    } catch (e: Exception) {
      runOnUiThread { showDone(false, e.toString()) }
    }
  }

  private fun showRetry(prepared: PreparedAttestation, attemptsLeft: Int) {
    restoreScreenBrightness()
    state = RunState.DONE
    root.removeAllViews()
    val layout = column()
    layout.addView(text("Not verified", 28f, Color.rgb(255, 77, 109)))
    layout.addView(muted("Try again. Attempts left: $attemptsLeft", 16f))
    layout.addView(button("Retry") { retryRun(prepared) })
    layout.addView(button("New challenge") { showIntro() })
    root.addView(layout)
  }

  private fun buildPayload(prepared: PreparedAttestation, pattern: LongArray): JSONObject {
    val sampleJson = if (samples.isEmpty()) JSONArray() else JSONArray(samples.joinToString(",", "[", "]"))
    val eventJson = if (events.isEmpty()) JSONArray() else JSONArray(events.joinToString(",", "[", "]"))
    val touchJson = if (touchEvents.isEmpty()) JSONArray() else JSONArray(touchEvents.joinToString(",", "[", "]"))
    return JSONObject()
      .put("schema", "human-pulse-android-poc/3")
      .put("attempt", attempt)
      .put("sessionId", sessionId)
      .put("startedAtMs", runStartWallMs)
      .put("challengeId", prepared.challengeId)
      .put("taskJson", prepared.taskJson)
      .put("app", JSONObject()
        .put("packageName", packageName)
        .put("versionName", packageVersionName())
        .put("versionCode", packageVersionCode()))
      .put("device", JSONObject()
        .put("manufacturer", Build.MANUFACTURER)
        .put("brand", Build.BRAND)
        .put("model", Build.MODEL)
        .put("device", Build.DEVICE)
        .put("sdk", Build.VERSION.SDK_INT)
        .put("release", Build.VERSION.RELEASE)
        .put("securityPatch", Build.VERSION.SECURITY_PATCH)
        .put("androidId", Settings.Secure.getString(contentResolver, Settings.Secure.ANDROID_ID) ?: JSONObject.NULL)
        .put("devicePropertiesRequested", prepared.devicePropertiesRequested)
        .put("boot", JSONObject()
          .put("verifiedBootState", systemProperty("ro.boot.verifiedbootstate") ?: JSONObject.NULL)
          .put("vbmetaDigest", systemProperty("ro.boot.vbmeta.digest") ?: JSONObject.NULL))
        .put("hardware", Build.HARDWARE)
        .put("product", Build.PRODUCT)
        .put("fingerprint", Build.FINGERPRINT)
        .put("board", Build.BOARD)
        .put("sensors", JSONArray().apply {
          registeredSensors.forEach { sensor ->
            put(JSONObject()
              .put("type", sensor.type)
              .put("name", sensor.name)
              .put("vendor", sensor.vendor)
              .put("version", sensor.version)
              .put("resolution", sensor.resolution.toDouble())
              .put("maximumRange", sensor.maximumRange.toDouble())
              .put("minDelay", sensor.minDelay)
              .put("reportingMode", sensor.reportingMode))
          }
        })
        .put("proximitySensor", proximitySensor?.let { sensor ->
          JSONObject()
            .put("name", sensor.name)
            .put("vendor", sensor.vendor)
            .put("maximumRange", sensor.maximumRange.toDouble())
            .put("reportingMode", sensor.reportingMode)
        } ?: JSONObject.NULL))
      .put("events", eventJson)
      .put("touchEvents", touchJson)
      .put("run", JSONObject()
        .put("tiltDirection", direction)
        .put("tiltPeakDeg", tiltPeakDeg)
        .put("placementOrientation", placementOrientation)
        .put("tapTarget", tapTarget ?: JSONObject.NULL)
        .put("buzzPatternMs", JSONArray(pattern.toList())))
      .put("sensorSamples", sampleJson)
      .put("attestationResponse", prepared.attestationResponse)
  }

  private fun prepareAttestation(): PreparedAttestation {
    try {
      val challengeResponse = postJson("/api/challenge", JSONObject())
      val challengeId = challengeResponse.getString("challengeId")
      val challenge = Base64.decode(challengeResponse.getString("challengeBase64"), Base64.NO_WRAP)
      val serverTaskJson = challengeResponse.getString("taskJson")
      applyServerTask(serverTaskJson)
      val alias = "hp_" + UUID.randomUUID().toString().replace("-", "")

      val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
      val existing = Collections.list(keyStore.aliases())
      for (old in existing) {
        if (old.startsWith("hp_")) keyStore.deleteEntry(old)
      }

      val devicePropertiesRequested = generateAttestedKey(alias, challenge)

      val chain = JSONArray()
      keyStore.getCertificateChain(alias).forEach { cert ->
        chain.put(Base64.encodeToString(cert.encoded, Base64.NO_WRAP))
      }
      val attestationResponse = postJson("/api/attestation", JSONObject()
        .put("challengeId", challengeId)
        .put("certificateChain", chain))
      return PreparedAttestation(challengeId, alias, serverTaskJson, attestationResponse, devicePropertiesRequested)
    } catch (e: Exception) {
      runOnUiThread { showDone(false, e.toString()) }
      throw e
    }
  }

  private fun generateAttestedKey(alias: String, challenge: ByteArray): Boolean {
    fun generate(includeDeviceProperties: Boolean) {
      val builder = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY)
        .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
        .setDigests(KeyProperties.DIGEST_SHA256)
        .setAttestationChallenge(challenge)
      if (includeDeviceProperties && Build.VERSION.SDK_INT >= 31) builder.setDevicePropertiesAttestationIncluded(true)
      val generator = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore")
      generator.initialize(builder.build())
      generator.generateKeyPair()
    }
    if (Build.VERSION.SDK_INT >= 31) {
      try {
        generate(includeDeviceProperties = true)
        return true
      } catch (_: Exception) {
        deleteKey(alias)
      }
    }
    generate(includeDeviceProperties = false)
    return false
  }

  private fun systemProperty(name: String): String? = try {
    val process = ProcessBuilder("getprop", name).redirectErrorStream(true).start()
    val value = process.inputStream.bufferedReader().use { it.readText() }.trim()
    process.waitFor(1, TimeUnit.SECONDS)
    value.ifEmpty { null }
  } catch (_: Exception) {
    null
  }

  private fun applyServerTask(serverTaskJson: String) {
    val task = JSONObject(serverTaskJson)
    taskJson = serverTaskJson
    direction = task.getString("tiltDirection")
    tiltMinDeg = task.getDouble("tiltMinDeg")
    tiltHoldMs = task.getLong("tiltHoldMs")
    placementOrientation = task.optString("placementOrientation", "faceUp")
    val patternJson = task.getJSONArray("buzzPatternMs")
    buzzPatternMs = LongArray(patternJson.length()) { patternJson.getLong(it) }
    runOnUiThread {
      if (state == RunState.PREPARING) showTilt()
    }
  }

  private fun signPayload(alias: String, bytes: ByteArray): ByteArray {
    val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    val privateKey = keyStore.getKey(alias, null)
    return Signature.getInstance("SHA256withECDSA").run {
      initSign(privateKey as java.security.PrivateKey)
      update(bytes)
      sign()
    }
  }

  private fun deleteKey(alias: String) {
    try {
      val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
      keyStore.deleteEntry(alias)
    } catch (_: Exception) {
    }
  }

  private fun postJson(path: String, body: JSONObject): JSONObject {
    val connection = (URL(SERVER_URL + path).openConnection() as HttpURLConnection).apply {
      requestMethod = "POST"
      connectTimeout = 5000
      readTimeout = 15000
      doOutput = true
      setRequestProperty("Content-Type", "application/json; charset=utf-8")
    }
    connection.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
    val code = connection.responseCode
    val stream = if (code in 200..299) connection.inputStream else connection.errorStream
    val text = stream?.bufferedReader()?.use { it.readText() }.orEmpty()
    connection.disconnect()
    val json = if (text.isBlank()) JSONObject() else JSONObject(text)
    if (code !in 200..299) throw ServerException(json.optString("error", "HTTP $code"), json)
    return json
  }

  override fun onSensorChanged(event: SensorEvent) {
    if (!recording) return
    recordSample(event)
    when (event.sensor.type) {
      Sensor.TYPE_GAME_ROTATION_VECTOR, Sensor.TYPE_ROTATION_VECTOR -> handleRotation(event)
      Sensor.TYPE_GRAVITY -> handleGravity(event)
      Sensor.TYPE_GYROSCOPE -> latestGyroDegS = sqrt(
        event.values[0] * event.values[0] + event.values[1] * event.values[1] + event.values[2] * event.values[2]
      ) * 180.0 / PI
      Sensor.TYPE_ACCELEROMETER -> {
        val current = floatArrayOf(event.values[0], event.values[1], event.values[2])
        latestAccDelta = prevAccel?.let {
          val dx = current[0] - it[0]
          val dy = current[1] - it[1]
          val dz = current[2] - it[2]
          sqrt(dx * dx + dy * dy + dz * dz).toDouble()
        } ?: Double.POSITIVE_INFINITY
        prevAccel = current
      }
    }
    if (state == RunState.PLACE) checkPlace(event.timestamp)
  }

  private fun recordSample(event: SensorEvent) {
    val arr = JSONArray()
    arr.put((event.timestamp - runStartNs) / 1_000_000.0)
    arr.put(sensorName(event.sensor.type))
    arr.put(event.values[0].toDouble())
    arr.put(event.values.getOrNull(1)?.toDouble() ?: 0.0)
    arr.put(event.values.getOrNull(2)?.toDouble() ?: 0.0)
    if (event.sensor.type == Sensor.TYPE_GAME_ROTATION_VECTOR || event.sensor.type == Sensor.TYPE_ROTATION_VECTOR) {
      arr.put(event.values.getOrNull(3)?.toDouble() ?: 0.0)
    }
    samples.add(arr.toString())
  }

  private fun sensorName(type: Int) = when (type) {
    Sensor.TYPE_GAME_ROTATION_VECTOR -> "gameRotation"
    Sensor.TYPE_ROTATION_VECTOR -> "rotation"
    Sensor.TYPE_GRAVITY -> "gravity"
    Sensor.TYPE_GYROSCOPE -> "gyroscope"
    Sensor.TYPE_ACCELEROMETER -> "accelerometer"
    Sensor.TYPE_LINEAR_ACCELERATION -> "linearAcceleration"
    Sensor.TYPE_LIGHT -> "light"
    Sensor.TYPE_PROXIMITY -> "proximity"
    else -> "type$type"
  }

  private fun handleRotation(event: SensorEvent) {
    if (state != RunState.TILT) return
    val rot = FloatArray(9)
    SensorManager.getRotationMatrixFromVector(rot, event.values)
    val baseline = baselineRot
    if (baseline == null) {
      baselineRot = rot.copyOf()
      return
    }
    val rv = relativeRotation(baseline, rot)
    var progress = when (direction) {
      "forward" -> -rv[0]
      "back" -> rv[0]
      "left" -> -rv[1]
      else -> rv[1]
    }
    if (progress < 0) {
      baselineRot = rot.copyOf()
      progress = 0.0
    }
    tiltPeakDeg = max(tiltPeakDeg, progress)
    tiltProgress?.progress = min(100, ((progress / tiltMinDeg) * 100).toInt())
    if (progress >= tiltMinDeg) {
      if (tiltAboveSinceNs == null) tiltAboveSinceNs = event.timestamp
      if ((event.timestamp - tiltAboveSinceNs!!) / 1_000_000 >= tiltHoldMs) finishTilt()
    } else {
      tiltAboveSinceNs = null
    }
  }

  private fun relativeRotation(from: FloatArray, to: FloatArray): DoubleArray {
    fun m(i: Int, j: Int) =
      from[0 * 3 + i] * to[0 * 3 + j] +
        from[1 * 3 + i] * to[1 * 3 + j] +
        from[2 * 3 + i] * to[2 * 3 + j]
    val trace = m(0, 0) + m(1, 1) + m(2, 2)
    val theta = acos(max(-1f, min(1f, (trace - 1) / 2)).toDouble())
    if (theta < 1e-6) return doubleArrayOf(0.0, 0.0, 0.0)
    val k = theta * 180.0 / PI / (2 * kotlin.math.sin(theta))
    return doubleArrayOf(
      (m(2, 1) - m(1, 2)) * k,
      (m(0, 2) - m(2, 0)) * k,
      (m(1, 0) - m(0, 1)) * k,
    )
  }

  private fun handleGravity(event: SensorEvent) {
    val x = event.values[0]
    val y = event.values[1]
    val z = event.values[2]
    val norm = sqrt(x * x + y * y + z * z)
    if (norm > 0) {
      val screenUpAngle = acos(max(-1f, min(1f, z / norm))).toDouble() * 180.0 / PI
      latestFlatDeg = if (placementOrientation == "faceDown") 180.0 - screenUpAngle else screenUpAngle
    }
  }

  private fun checkPlace(timestampNs: Long) {
    val flat = latestFlatDeg ?: return
    val gyro = latestGyroDegS
    val delta = latestAccDelta ?: Double.POSITIVE_INFINITY
    val still = flat <= PLACE_FLAT_MAX_DEG &&
      (gyro == null || gyro <= PLACE_STILL_GYRO_DEG_S) &&
      delta <= PLACE_STILL_ACC_DELTA
    if (still) {
      if (stillSinceNs == null) stillSinceNs = timestampNs
      val progress = (timestampNs - stillSinceNs!!) / 1_000_000.0 / PLACE_HOLD_MS
      placeProgress?.progress = min(100, (progress * 100).toInt())
      if (progress >= 1.0) finishPlace()
    } else {
      stillSinceNs = null
      placeProgress?.progress = 0
    }
  }

  private fun vibrate(pattern: LongArray) {
    val vibrator = getSystemService(VIBRATOR_SERVICE) as Vibrator
    if (Build.VERSION.SDK_INT >= 26) {
      vibrator.vibrate(VibrationEffect.createWaveform(longArrayOf(0L) + pattern, -1))
    } else {
      @Suppress("DEPRECATION") vibrator.vibrate(pattern, -1)
    }
  }

  private fun playCompletionChime() {
    try {
      val uri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
      RingtoneManager.getRingtone(this, uri)?.play()
    } catch (_: Exception) {
    }
  }

  private fun recordTouchEvent(name: String, event: MotionEvent) {
    if (touchEvents.size > 200) return
    val obj = JSONObject()
      .put("name", name)
      .put("tMs", (SystemClock.elapsedRealtimeNanos() - runStartNs) / 1_000_000.0)
      .put("x", event.x.toDouble())
      .put("y", event.y.toDouble())
      .put("rawX", event.rawX.toDouble())
      .put("rawY", event.rawY.toDouble())
      .put("pressure", event.pressure.toDouble())
      .put("size", event.size.toDouble())
      .put("touchMajor", event.touchMajor.toDouble())
      .put("touchMinor", event.touchMinor.toDouble())
      .put("toolMajor", event.toolMajor.toDouble())
      .put("toolMinor", event.toolMinor.toDouble())
      .put("toolType", event.getToolType(0))
    touchEvents.add(obj.toString())
  }

  private fun showDone(ok: Boolean, detail: String) {
    restoreScreenBrightness()
    if (ok) playCompletionChime()
    state = RunState.DONE
    root.removeAllViews()
    val layout = column()
    layout.addView(text(if (ok) "✓ Verified locally" else "✗ Verification failed", 28f, if (ok) Color.rgb(46, 204, 113) else Color.rgb(255, 77, 109)))
    layout.addView(muted(if (ok) "Server accepted the hardware-attested signature." else detail, 14f))
    layout.addView(button("Run again") { showIntro() })
    root.addView(layout)
  }

  override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) = Unit

  private fun logEvent(name: String) {
    val obj = JSONObject()
      .put("name", name)
      .put("tMs", (SystemClock.elapsedRealtimeNanos() - runStartNs) / 1_000_000.0)
    events.add(obj.toString())
  }

  private fun hex(bytes: ByteArray) = bytes.joinToString("") { "%02x".format(it) }
}
