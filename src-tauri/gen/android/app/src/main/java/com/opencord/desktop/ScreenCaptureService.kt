package com.opencord.desktop

import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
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
import android.util.Base64
import android.content.pm.ServiceInfo
import java.io.ByteArrayOutputStream
import kotlin.math.max
import kotlin.math.roundToInt

/** A user-consented, visibly foreground MediaProjection. Frames remain in memory. */
class ScreenCaptureService : Service() {
  companion object {
    @Volatile var state: String = "idle"
    @Volatile private var frame: String = ""
    @Synchronized fun takeFrame(): String = frame.also { frame = "" }
    @Synchronized private fun publishFrame(value: String) { if (state == "active") frame = value }
    @Synchronized fun reset() { state = "idle"; frame = "" }
    const val RESULT_DATA = "projection_data"
    const val STOP = "com.opencord.desktop.STOP_SCREEN_CAPTURE"
    private const val CHANNEL = "opencord_screen"
    private const val NOTIFICATION_ID = 7402
  }

  private var projection: MediaProjection? = null
  private var display: VirtualDisplay? = null
  private var reader: ImageReader? = null
  private var worker: HandlerThread? = null
  private var width = 0
  private var height = 0
  private var density = 0
  private var lastFrameTime = 0L
  private val main = Handler(android.os.Looper.getMainLooper())
  private var stopped = false

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent?.action == STOP) { stopCapture(); return START_NOT_STICKY }
    if (projection != null || state != "starting") { stopSelf(); return START_NOT_STICKY }
    val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      manager.createNotificationChannel(NotificationChannel(CHANNEL, getString(R.string.screen_capture_title), NotificationManager.IMPORTANCE_LOW))
    }
    val stop = PendingIntent.getService(this, 1, Intent(this, ScreenCaptureService::class.java).setAction(STOP),
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    val builder = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, CHANNEL) else Notification.Builder(this)
    val notification = builder.setSmallIcon(R.drawable.ic_notification)
      .setContentTitle(getString(R.string.screen_capture_title)).setContentText(getString(R.string.screen_capture_text))
      .setOngoing(true).setOnlyAlertOnce(true).addAction(0, getString(R.string.screen_capture_stop), stop).build()
    if (Build.VERSION.SDK_INT >= 29) startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
    else startForeground(NOTIFICATION_ID, notification)
    val data = if (Build.VERSION.SDK_INT >= 33) intent?.getParcelableExtra(RESULT_DATA, Intent::class.java)
               else @Suppress("DEPRECATION") intent?.getParcelableExtra<Intent>(RESULT_DATA)
    if (data == null) { stopCapture("error"); return START_NOT_STICKY }
    try {
      val manager = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
      projection = manager.getMediaProjection(Activity.RESULT_OK, data)
      projection?.registerCallback(object : MediaProjection.Callback() {
        override fun onStop() { stopCapture() }
        override fun onCapturedContentResize(newWidth: Int, newHeight: Int) {
          if (newWidth > 0 && newHeight > 0 && !stopped) updateSize(newWidth, newHeight)
        }
      }, main)
      worker = HandlerThread("OpenCordScreenCapture").apply { start() }
      val metrics = resources.displayMetrics
      density = metrics.densityDpi
      updateSize(metrics.widthPixels, metrics.heightPixels)
      state = "active"
    } catch (error: Exception) { stopCapture("error") }
    return START_NOT_STICKY
  }

  private fun updateSize(sourceWidth: Int, sourceHeight: Int) {
    val scale = minOf(1.0, 1280.0 / max(sourceWidth, sourceHeight))
    val newWidth = max(2, (sourceWidth * scale).roundToInt())
    val newHeight = max(2, (sourceHeight * scale).roundToInt())
    if (newWidth == width && newHeight == height && reader != null) return
    width = newWidth; height = newHeight
    val current = ImageReader.newInstance(newWidth, newHeight, PixelFormat.RGBA_8888, 2)
    val old = reader
    reader = current
    current.setOnImageAvailableListener({ source ->
      try {
        source.acquireLatestImage()?.use { image ->
          if (state != "active") return@use
          val now = SystemClock.elapsedRealtime()
          if (now - lastFrameTime < 100) return@use
          lastFrameTime = now
          val plane = image.planes[0]
          val paddedWidth = plane.rowStride / plane.pixelStride
          val padded = Bitmap.createBitmap(paddedWidth, image.height, Bitmap.Config.ARGB_8888)
          val cropped: Bitmap
          try {
            padded.copyPixelsFromBuffer(plane.buffer)
            cropped = Bitmap.createBitmap(padded, 0, 0, image.width, image.height)
            try {
              val bytes = ByteArrayOutputStream()
              cropped.compress(Bitmap.CompressFormat.JPEG, 70, bytes)
              publishFrame(Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP))
            } finally { if (cropped !== padded) cropped.recycle() }
          } finally { padded.recycle() }
        }
      } catch (_: IllegalStateException) { /* reader was closed during resize or stop */ }
    }, worker?.looper?.let { Handler(it) })
    if (display == null) {
      display = projection?.createVirtualDisplay("OpenCordScreen", width, height, density,
          DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, current.surface, null, main)
    } else {
      display?.resize(width, height, density)
      display?.surface = current.surface
    }
    old?.close()
  }

  private fun stopCapture(finalState: String = "idle") {
    if (stopped) return
    stopped = true
    reset(); state = finalState
    display?.release(); display = null
    reader?.close(); reader = null
    worker?.quitSafely(); worker = null
    projection?.stop(); projection = null
    stopForeground(STOP_FOREGROUND_REMOVE)
    stopSelf()
  }

  override fun onDestroy() { stopCapture(); super.onDestroy() }
}
