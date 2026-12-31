package com.opencord.desktop

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import android.view.ViewTreeObserver
import android.webkit.JavascriptInterface
import android.webkit.WebView
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.content.Context
import android.content.Intent
import android.app.Activity
import android.media.projection.MediaProjectionManager
import android.app.NotificationChannel
import android.app.NotificationManager
import com.google.firebase.messaging.FirebaseMessaging
import androidx.activity.OnBackPressedCallback
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  private var webView: WebView? = null

  // Some Android WebViews report zero CSS safe-area values even when their
  // content overlaps the system bars. Read only the actual overlapping
  // drawing insets, in dp (CSS px at the app's initial scale), never IME
  // insets. Keep native dispatch intact: observing pre-draw avoids replacing
  // the platform/WebView insets listener and consuming its IME resize events.
  @Volatile private var nativeInsetsJson = """{"top":0,"right":0,"bottom":0,"left":0}"""
  private val insetViewLocation = IntArray(2)
  private val insetDecorLocation = IntArray(2)
  private var lastInsetTop = 0
  private var lastInsetRight = 0
  private var lastInsetBottom = 0
  private var lastInsetLeft = 0
  private val nativeInsetsObserver = ViewTreeObserver.OnPreDrawListener {
    refreshNativeInsets()
    true
  }
  private class InsetsBridge(private val activity: MainActivity) {
    @JavascriptInterface fun getInsets(): String = activity.nativeInsetsJson
  }
  private fun refreshNativeInsets() {
    val view = webView ?: return
    if (!view.isAttachedToWindow || view.width <= 0 || view.height <= 0) return
    val decor = window.decorView
    if (decor.width <= 0 || decor.height <= 0) return
    val windowInsets = ViewCompat.getRootWindowInsets(view) ?: return
    val bars = windowInsets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
    view.getLocationInWindow(insetViewLocation)
    decor.getLocationInWindow(insetDecorLocation)
    val x = insetViewLocation[0] - insetDecorLocation[0]
    val y = insetViewLocation[1] - insetDecorLocation[1]
    val density = view.resources.displayMetrics.density
    fun dp(overlap: Int, limit: Int): Int =
      kotlin.math.ceil(overlap.coerceIn(0, limit) / density.coerceAtLeast(.1f)).toInt()
    val top = dp(bars.top - y, view.height)
    val left = dp(bars.left - x, view.width)
    val right = dp(x + view.width - (decor.width - bars.right), view.width)
    val bottom = dp(y + view.height - (decor.height - bars.bottom), view.height)
    if (top == lastInsetTop && right == lastInsetRight && bottom == lastInsetBottom && left == lastInsetLeft) return
    lastInsetTop = top
    lastInsetRight = right
    lastInsetBottom = bottom
    lastInsetLeft = left
    nativeInsetsJson = """{"top":$top,"right":$right,"bottom":$bottom,"left":$left}"""
    view.evaluateJavascript("window.dispatchEvent(new Event('opencord-native-insets'))", null)
  }
  // Handle Android system Back only while the foreground web UI can go back.
  // At the root screen it stays disabled, preserving normal OS navigation.
  private var backDispatchPending = false
  private var backDispatchGeneration = 0L
  private val appBackCallback = object : OnBackPressedCallback(false) {
    override fun handleOnBackPressed() {
      if (backDispatchPending) return
      val view = webView
      if (view == null) {
        isEnabled = false
        onBackPressedDispatcher.onBackPressed()
        return
      }
      backDispatchPending = true
      val generation = ++backDispatchGeneration
      android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({
        if (backDispatchPending && backDispatchGeneration == generation) {
          backDispatchPending = false
          isEnabled = false
          onBackPressedDispatcher.onBackPressed()
        }
      }, 750)
      try { view.evaluateJavascript("window.dispatchEvent(new Event('opencord-native-back',{cancelable:true}))") { result ->
        if (!backDispatchPending || backDispatchGeneration != generation) return@evaluateJavascript
        backDispatchPending = false
        // dispatchEvent returns true only when nobody handled the event.
        if (result != "false") {
          isEnabled = false
          onBackPressedDispatcher.onBackPressed()
        }
      } } catch (_: Exception) {
        backDispatchPending = false
        isEnabled = false
        onBackPressedDispatcher.onBackPressed()
      }
    }
  }

  private class NavigationBridge(private val activity: MainActivity) {
    @JavascriptInterface fun setCanGoBack(enabled: Boolean) {
      activity.runOnUiThread { activity.appBackCallback.isEnabled = enabled }
    }
  }
  // Keep the real OS permission dialog associated with its original attempt,
  // even if the call hangs up while that dialog is still open.
  private var pendingCaptureId: String? = null
  @Volatile private var ownedCaptureId: String? = null
  @Volatile private var captureBridgeClosed = false
  private val screenWakePending = java.util.concurrent.atomic.AtomicBoolean(false)
  private val screenWakeDirty = java.util.concurrent.atomic.AtomicBoolean(false)
  private val screenWakeHandler = android.os.Handler(android.os.Looper.getMainLooper())
  private val screenWakeListener: () -> Unit = {
    screenWakeDirty.set(true)
    postScreenWake()
  }

  private fun postScreenWake() {
    if (!screenWakePending.compareAndSet(false, true)) return
    screenWakeHandler.post {
      screenWakeDirty.set(false)
      val view = webView
      if (view == null) {
        screenWakePending.set(false)
        return@post
      }
      try {
        // This is a fixed, payload-free event; JPEG data is only pulled
        // through the scoped bridge. Coalesce frames if the renderer is busy.
        view.evaluateJavascript("window.dispatchEvent(new Event('opencord-screen-frame'))") {
          screenWakePending.set(false)
          if (screenWakeDirty.get()) postScreenWake()
        }
      } catch (_: Exception) { screenWakePending.set(false) }
    }
  }

  private fun requestCapture(id: String) {
    if (ScreenCaptureService.status(id) != "pending") return
    if (captureBridgeClosed) { ScreenCaptureService.finish(id, "idle"); return }
    if (pendingCaptureId != null) {
      ScreenCaptureService.finish(id, "error")
      return
    }
    pendingCaptureId = id
    try {
      val manager = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
      startActivityForResult(manager.createScreenCaptureIntent(), 7402)
    } catch (_: Exception) {
      pendingCaptureId = null
      ScreenCaptureService.finish(id, "error")
    }
  }

  override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
    super.onActivityResult(requestCode, resultCode, data)
    if (requestCode != 7402) return
    val id = pendingCaptureId ?: return
    pendingCaptureId = null
    if (ScreenCaptureService.status(id) != "pending") return
    if (captureBridgeClosed) { ScreenCaptureService.finish(id, "idle"); return }
    if (resultCode == Activity.RESULT_OK && data != null) {
      if (!ScreenCaptureService.transition(id, "pending", "starting")) return
      try {
        val intent = Intent(this, ScreenCaptureService::class.java)
          .putExtra(ScreenCaptureService.REQUEST_ID, id)
          .putExtra(ScreenCaptureService.RESULT_DATA, data)
        ContextCompat.startForegroundService(this, intent)
      } catch (_: Exception) { ScreenCaptureService.finish(id, "error") }
    } else ScreenCaptureService.finish(id, "denied")
  }

  private fun stopCapture(id: String) {
    val previous = ScreenCaptureService.cancel(id)
    if (previous == "starting" || previous == "active") {
      // State remains 'stopping' until Android releases the service. A retry
      // cannot race with teardown, and an old stop cannot close a new share.
      try {
        if (!stopService(Intent(this, ScreenCaptureService::class.java))) ScreenCaptureService.finish(id, "idle")
      } catch (_: Exception) { ScreenCaptureService.finish(id, "error") }
    }
  }

  private class ScreenCaptureBridge(private val activity: MainActivity) {
    @JavascriptInterface fun request(id: String): Boolean {
      if (activity.captureBridgeClosed || !ScreenCaptureService.begin(id)) return false
      activity.ownedCaptureId = id
      activity.runOnUiThread { activity.requestCapture(id) }
      return true
    }
    @JavascriptInterface fun status(id: String): String = ScreenCaptureService.status(id)
    @JavascriptInterface fun takeFrame(id: String): String = ScreenCaptureService.takeFrame(id)
    @JavascriptInterface fun stop(id: String) { activity.runOnUiThread { activity.stopCapture(id) } }
  }

  private val audioManager by lazy { getSystemService(Context.AUDIO_SERVICE) as AudioManager }
  private var previousAudioMode: Int? = null
  private var previousSpeakerphone = false

  @Suppress("DEPRECATION")
  private fun routeCallAudio(route: String): Boolean {
    if (route !in setOf("auto", "speaker", "earpiece", "headset")) return false
    return try {
      if (previousAudioMode == null) {
        previousAudioMode = audioManager.mode
        previousSpeakerphone = audioManager.isSpeakerphoneOn
      }
      audioManager.mode = AudioManager.MODE_IN_COMMUNICATION
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        val devices = audioManager.availableCommunicationDevices
        val target = when (route) {
          "speaker" -> devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }
          "earpiece" -> devices.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE }
          "headset" -> devices.firstOrNull { it.type in setOf(AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES, AudioDeviceInfo.TYPE_USB_HEADSET, AudioDeviceInfo.TYPE_BLUETOOTH_SCO, AudioDeviceInfo.TYPE_BLE_HEADSET) }
          else -> null
        }
        if (route == "auto") { audioManager.clearCommunicationDevice(); true }
        else target != null && audioManager.setCommunicationDevice(target)
      } else {
        val headset = audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS).firstOrNull {
          it.type in setOf(AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES, AudioDeviceInfo.TYPE_USB_HEADSET, AudioDeviceInfo.TYPE_BLUETOOTH_SCO)
        }
        if (route == "headset" && headset == null) false
        else {
          if (route == "headset" && headset?.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO) audioManager.startBluetoothSco()
          else audioManager.stopBluetoothSco()
          audioManager.isSpeakerphoneOn = route == "speaker"
          true
        }
      }
    } catch (error: SecurityException) { false }
  }

  @Suppress("DEPRECATION")
  private fun releaseCallAudio() {
    val oldMode = previousAudioMode ?: return
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) audioManager.clearCommunicationDevice()
      else { audioManager.stopBluetoothSco(); audioManager.isSpeakerphoneOn = previousSpeakerphone }
      audioManager.mode = oldMode
    } finally { previousAudioMode = null }
  }

  private class AudioRouteBridge(private val activity: MainActivity) {
    @JavascriptInterface @Synchronized
    fun select(route: String): Boolean = activity.routeCallAudio(route)
    @JavascriptInterface @Synchronized
    fun release() { activity.releaseCallAudio() }
  }

  override fun onResume() {
    super.onResume()
    isForeground = true
    notifyWebViewPushTokenAvailable()
    screenWakeListener()
    webView?.post { refreshNativeInsets() }
  }

  override fun onPause() {
    isForeground = false
    super.onPause()
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    storePendingConversation(intent)
    super.onCreate(savedInstanceState)
    onBackPressedDispatcher.addCallback(this, appBackCallback)
    // The WebView is resized by the system when the IME opens; the web shell follows
    // visualViewport so the header stays fixed and only the chat area shrinks.
    window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
    ensureNotificationChannel()
    requestPushToken()
  }

  private fun requestPushToken() {
    FirebaseMessaging.getInstance().token
    .addOnSuccessListener { token ->
        saveFcmToken(token)
        notifyWebViewPushTokenAvailable()
    }
    .addOnFailureListener { error ->
        android.util.Log.e("OpenCordPush", "FCM token retrieval failed", error)
    }
  }

  override fun onNewIntent(intent: Intent) {
    setIntent(intent)
    storePendingConversation(intent)
    super.onNewIntent(intent)
  }

  private fun storePendingConversation(intent: Intent?) {
    val conversationId = (intent?.getStringExtra(EXTRA_CONVERSATION_ID)
      ?: intent?.getStringExtra("conversationId")
      ?: intent?.getStringExtra("conversation_id"))?.trim().orEmpty()
    if (conversationId.isNotEmpty()) {
      getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        .edit().putString(KEY_PENDING_CONVERSATION_ID, conversationId).apply()
    }
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    this.webView?.let { previous ->
      if (previous.viewTreeObserver.isAlive) previous.viewTreeObserver.removeOnPreDrawListener(nativeInsetsObserver)
      previous.removeJavascriptInterface("OpenCordInsets")
    }
    this.webView = webView
    webView.addJavascriptInterface(InsetsBridge(this), "OpenCordInsets")
    webView.viewTreeObserver.addOnPreDrawListener(nativeInsetsObserver)
    webView.post { refreshNativeInsets() }
    webView.addJavascriptInterface(NavigationBridge(this), "OpenCordNavigation")
    webView.addJavascriptInterface(PushTokenBridge(this), "OpenCordPush")
    webView.addJavascriptInterface(AudioRouteBridge(this), "OpenCordAudio")
    webView.addJavascriptInterface(ScreenCaptureBridge(this), "OpenCordScreen")
    ScreenCaptureService.setWakeListener(screenWakeListener)
  }

  override fun onDestroy() {
    ScreenCaptureService.clearWakeListener(screenWakeListener)
    captureBridgeClosed = true
    ownedCaptureId?.let { stopCapture(it) }
    screenWakeHandler.removeCallbacksAndMessages(null)
    releaseCallAudio()
    backDispatchPending = false
    backDispatchGeneration += 1
    appBackCallback.isEnabled = false
    webView?.let { view ->
      if (view.viewTreeObserver.isAlive) view.viewTreeObserver.removeOnPreDrawListener(nativeInsetsObserver)
      view.removeJavascriptInterface("OpenCordInsets")
    }
    webView?.removeJavascriptInterface("OpenCordNavigation")
    webView?.removeJavascriptInterface("OpenCordScreen")
    webView?.removeJavascriptInterface("OpenCordAudio")
    webView = null
    super.onDestroy()
  }

  private class PushTokenBridge(private val activity: MainActivity) {
    @JavascriptInterface
    fun requestNotificationPermission() {
      activity.runOnUiThread { activity.requestNotificationPermissionIfNeeded() }
    }

    @JavascriptInterface
    fun getDeviceLabel(): String = "${Build.MANUFACTURER} ${Build.MODEL}".trim()

    @JavascriptInterface
    fun clearConversationNotifications(conversationId: String) {
      if (conversationId.isBlank()) return
      val manager = activity.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      manager.cancel(conversationId.hashCode())
    }

    @JavascriptInterface
    fun getToken(): String = activity.getSharedPreferences(
      OpenCordFirebaseMessagingService.PREFS, Context.MODE_PRIVATE
    ).getString(OpenCordFirebaseMessagingService.KEY_FCM_TOKEN, "") ?: ""

    @JavascriptInterface
    fun getPendingConversationId(): String = activity.getSharedPreferences(
      PREFS, Context.MODE_PRIVATE
    ).getString(KEY_PENDING_CONVERSATION_ID, "") ?: ""

    @JavascriptInterface
    fun clearPendingConversationId() {
      activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        .edit().remove(KEY_PENDING_CONVERSATION_ID).apply()
    }
  }

  companion object {
    @Volatile
    var isForeground: Boolean = false
    private const val PREFS = "opencord_push"
    private const val KEY_PENDING_CONVERSATION_ID = "pending_conversation_id"
    private const val EXTRA_CONVERSATION_ID = "opencord_conversation_id"
  }

  private fun requestNotificationPermissionIfNeeded() {
    if (Build.VERSION.SDK_INT >= 33 &&
      ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
    ) {
      ActivityCompat.requestPermissions(this, arrayOf(Manifest.permission.POST_NOTIFICATIONS), 7401)
    }
  }

  private fun saveFcmToken(token: String) {
    if (token.isBlank()) return

    getSharedPreferences(
        OpenCordFirebaseMessagingService.PREFS,
        Context.MODE_PRIVATE
    ).edit()
        .putString(OpenCordFirebaseMessagingService.KEY_FCM_TOKEN, token)
        .apply()
  }

  private fun ensureNotificationChannel() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      val channel = NotificationChannel(
        OpenCordFirebaseMessagingService.CHANNEL_ID,
        "Сообщения",
        NotificationManager.IMPORTANCE_HIGH
      ).apply { description = "Новые личные сообщения OpenCord" }
      manager.createNotificationChannel(channel)
    }
  }

  private fun notifyWebViewPushTokenAvailable() {
    webView?.post {
      webView?.evaluateJavascript(
        "window.dispatchEvent(new Event('opencord-push-token'))",
        null
      )
    }
  }
}
