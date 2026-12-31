package com.opencord.desktop

import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.SystemClock
import android.util.DisplayMetrics
import android.view.WindowManager
import android.content.pm.ServiceInfo
import kotlin.math.max
import kotlin.math.roundToInt

/** A user-consented, visibly foreground MediaProjection. Frames remain in memory. */
class ScreenCaptureService : Service() {
  companion object {
    private val session = ScreenCaptureState()
    @Volatile private var wakeListener: (() -> Unit)? = null
    @Synchronized fun setWakeListener(listener: () -> Unit) { wakeListener = listener }
    @Synchronized fun clearWakeListener(listener: () -> Unit) { if (wakeListener === listener) wakeListener = null }
    private fun wake() { runCatching { wakeListener?.invoke() } }
    fun begin(id: String): Boolean = session.begin(id).also { if (it) wake() }
    fun status(id: String): String = session.status(id)
    fun takeFrame(id: String): String = session.takeFrame(id)
    fun transition(id: String, expected: String, next: String): Boolean =
      session.transition(id, expected, next).also { if (it) wake() }
    fun cancel(id: String): String? = session.cancel(id).also { if (it != null) wake() }
    fun finish(id: String, state: String) { if (session.finish(id, state)) wake() }
    fun currentId(): String? = session.currentId()
    const val RESULT_DATA = "projection_data"
    const val REQUEST_ID = "projection_request_id"
    const val STOP = "com.opencord.desktop.STOP_SCREEN_CAPTURE"
    private const val CHANNEL = "opencord_screen"
    private const val NOTIFICATION_ID = 7402
  }

  private var createdForId: String? = null
  private var captureId: String? = null
  private var projection: MediaProjection? = null
  private var display: VirtualDisplay? = null
  private var reader: ImageReader? = null
  private var worker: HandlerThread? = null
  private var frameHandler: Handler? = null
  private var encoder: ProjectionFrameEncoder? = null
  private var width = 0
  private var height = 0
  private var density = 0
  private var captureStartId = 0
  private val main = Handler(android.os.Looper.getMainLooper())
  private val heartbeat = object : Runnable {
    override fun run() {
      val id = captureId ?: return
      if (status(id) != "active") return
      // A static screen may deliver just one ImageReader frame. Wake the
      // WebView so the cached frame reaches a newly attached RTP sender.
      wake()
      main.postDelayed(this, 1000)
    }
  }

  override fun onCreate() {
    super.onCreate()
    createdForId = currentId()
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    captureStartId = startId
    val id = intent?.getStringExtra(REQUEST_ID)
    if (intent?.action == STOP) {
      if (id != null && id == captureId) {
        stopCapture()
      } else if (captureId == null) stopSelf(startId)
      return START_NOT_STICKY
    }
    if (captureId != null) return START_NOT_STICKY
    if (id == null || status(id) != "starting") {
      if (id != null && status(id) == "stopping") finish(id, "idle")
      stopSelf(startId)
      return START_NOT_STICKY
    }

    captureId = id
    createdForId = id
    try {
      val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        manager.createNotificationChannel(NotificationChannel(CHANNEL, getString(R.string.screen_capture_title), NotificationManager.IMPORTANCE_LOW))
      }
      val stopIntent = Intent(this, ScreenCaptureService::class.java).setAction(STOP)
        .setData(android.net.Uri.parse("opencord://screen-capture/$id")).putExtra(REQUEST_ID, id)
      val stop = PendingIntent.getService(this, 1, stopIntent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
      val builder = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, CHANNEL) else Notification.Builder(this)
      val notification = builder.setSmallIcon(R.drawable.ic_notification)
        .setContentTitle(getString(R.string.screen_capture_title)).setContentText(getString(R.string.screen_capture_text))
        .setOngoing(true).setOnlyAlertOnce(true).addAction(0, getString(R.string.screen_capture_stop), stop).build()
      if (Build.VERSION.SDK_INT >= 29) startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
      else startForeground(NOTIFICATION_ID, notification)
      val data = if (Build.VERSION.SDK_INT >= 33) intent?.getParcelableExtra(RESULT_DATA, Intent::class.java)
                 else @Suppress("DEPRECATION") intent?.getParcelableExtra<Intent>(RESULT_DATA)
      if (data == null) throw IllegalStateException("MediaProjection result missing")
      val projectionManager = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
      projection = projectionManager.getMediaProjection(Activity.RESULT_OK, data)
        ?: throw IllegalStateException("MediaProjection unavailable")
      projection?.registerCallback(object : MediaProjection.Callback() {
        override fun onStop() { if (captureId == id) stopCapture() }
        override fun onCapturedContentResize(newWidth: Int, newHeight: Int) {
          if (newWidth <= 0 || newHeight <= 0 || captureId != id) return
          try { updateSize(id, newWidth, newHeight) } catch (_: RuntimeException) { stopCapture("error") }
        }
      }, main)
      worker = HandlerThread("OpenCordScreenCapture").apply { start() }
      frameHandler = Handler(worker?.looper ?: throw IllegalStateException("MediaProjection worker unavailable"))
      density = resources.displayMetrics.densityDpi
      val (sourceWidth, sourceHeight) = displaySize()
      updateSize(id, sourceWidth, sourceHeight)
      if (!transition(id, "starting", "active")) stopCapture()
      else main.postDelayed(heartbeat, 1000)
    } catch (_: Exception) { stopCapture("error") }
    return START_NOT_STICKY
  }

  /** Display metrics exclude system bars on some devices; use full display bounds. */
  @Suppress("DEPRECATION")
  private fun displaySize(): Pair<Int, Int> {
    val windows = getSystemService(Context.WINDOW_SERVICE) as WindowManager
    return if (Build.VERSION.SDK_INT >= 30) {
      val bounds = windows.maximumWindowMetrics.bounds
      bounds.width() to bounds.height()
    } else {
      val metrics = DisplayMetrics()
      windows.defaultDisplay.getRealMetrics(metrics)
      metrics.widthPixels to metrics.heightPixels
    }
  }

  override fun onConfigurationChanged(config: Configuration) {
    super.onConfigurationChanged(config)
    // Android 14+ reports the actual captured app/display bounds via its
    // projection callback. Older Android needs an explicit rotation resize.
    val id = captureId ?: return
    if (Build.VERSION.SDK_INT >= 34) return
    try {
      density = resources.displayMetrics.densityDpi
      val (sourceWidth, sourceHeight) = displaySize()
      updateSize(id, sourceWidth, sourceHeight)
    } catch (_: RuntimeException) { stopCapture("error") }
  }

  private fun updateSize(id: String, sourceWidth: Int, sourceHeight: Int) {
    val scale = minOf(1.0, 1280.0 / max(sourceWidth, sourceHeight))
    val newWidth = max(2, (sourceWidth * scale).roundToInt() / 2 * 2)
    val newHeight = max(2, (sourceHeight * scale).roundToInt() / 2 * 2)
    if (newWidth == width && newHeight == height && reader != null) return
    val generation = session.resize(id) ?: return
    width = newWidth; height = newHeight
    val current = ImageReader.newInstance(newWidth, newHeight, PixelFormat.RGBA_8888, 2)
    val old = reader
    val oldEncoder = encoder
    val currentEncoder = ProjectionFrameEncoder()
    reader = current
    encoder = currentEncoder
    var lastFrameTime = 0L
    current.setOnImageAvailableListener({ source ->
      try {
        source.acquireLatestImage()?.use { image ->
          val now = SystemClock.elapsedRealtime()
          // 20 FPS target, bounded to one latest frame. When the WebView
          // falls behind, avoid encoding frames it cannot display.
          if (now - lastFrameTime < 50 || !session.shouldEncode(id, generation, now)) return@use
          lastFrameTime = now
          val frame = currentEncoder.encode(image)
          if (session.publish(id, generation, frame, SystemClock.elapsedRealtime())) wake()
        }
      } catch (_: RuntimeException) { /* closed reader or damaged frame: next frame can recover */ }
    }, frameHandler)
    try {
      if (display == null) {
        display = projection?.createVirtualDisplay("OpenCordScreen", width, height, density,
          DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, current.surface, null, main)
          ?: throw IllegalStateException("MediaProjection display unavailable")
      } else {
        display?.resize(width, height, density)
        display?.surface = current.surface
      }
    } finally { closeReader(old, oldEncoder) }
  }

  private fun closeReader(source: ImageReader?, sourceEncoder: ProjectionFrameEncoder?) {
    runCatching { source?.setOnImageAvailableListener(null, null) }
    runCatching { source?.close() }
    // Pixel buffers must not be recycled while a worker is still compressing.
    if (sourceEncoder != null && frameHandler?.post { sourceEncoder.close() } != true) sourceEncoder.close()
  }
  private fun stopCapture(finalState: String = "idle") {
    val id = captureId ?: return
    captureId = null // projection.onStop may be triggered by stopping ourselves
    main.removeCallbacks(heartbeat)
    cancel(id)      // invalidate queued worker frames before releasing resources
    val oldProjection = projection
    projection = null
    try {
      runCatching { display?.release() }; display = null
      closeReader(reader, encoder); reader = null; encoder = null
      runCatching { worker?.quitSafely() }; worker = null; frameHandler = null
      runCatching { oldProjection?.stop() }
    } finally {
      width = 0; height = 0
      stopForeground(STOP_FOREGROUND_REMOVE)
      stopSelf(captureStartId)
      finish(id, finalState)
    }
  }

  override fun onDestroy() {
    stopCapture()
    // An OS stop may arrive before onStartCommand assigned its capture ID.
    createdForId?.let { if (status(it) == "stopping") finish(it, "idle") }
    super.onDestroy()
  }
}
